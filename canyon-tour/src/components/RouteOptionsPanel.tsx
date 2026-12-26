import React, { useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { RouteOption } from '../types';
import { formatRouteStats, formatMiles } from '../utils/formatRouteCopy';
import { copyTextToClipboard } from '../utils/clipboard';
import { normalizeAvoidRoadKey } from '../utils/routing/avoidRoads';
import { downloadRouteGpx } from '../utils/gpxExport';

interface RouteOptionsPanelProps {
  routeOptions: RouteOption[];
  selectedRouteIndex: number | null;
  isLoading: boolean;
  loadingStatus?: string | null;
  /** Precomputed Google Maps Universal URLs, one per option. */
  routeUrls?: string[];
  /** Precomputed CanyonTour Copy Debug URLs, one per option. */
  debugUrls?: string[];
  avoidRoads?: string[];
  /** Shown when viewing a `#route=CT1....` shared debug payload. */
  debugReplayBanner?: { sha: string } | null;
  /** Readable start name for GPX filenames. */
  startName?: string;
  /** Readable end name for GPX filenames. */
  endName?: string;
  /**
   * Meetup-only discovery: how many additional distinct drives are available
   * beyond the currently visible batch (Show 3 more).
   */
  discoveryRemaining?: number;
  /** True while the selected option's deferred Google Maps pins are computing. */
  pinsPreparing?: boolean;
  onSelectRoute: (index: number) => void;
  onAvoidRoad?: (road: string) => void;
  onRecalculateLive?: () => void;
  onShowMoreDiscovery?: () => void;
  /** Await lazy pin placement for an option (Open / Copy / GPX before ready). */
  onEnsurePins?: (index: number) => Promise<RouteOption | null>;
  /** Build a Google Maps URL from a (possibly just-pinned) option. */
  buildOptionUrl?: (option: RouteOption | null | undefined) => string;
}

const RouteOptionsPanel: React.FC<RouteOptionsPanelProps> = ({
  routeOptions,
  selectedRouteIndex,
  isLoading,
  loadingStatus,
  routeUrls = [],
  debugUrls = [],
  avoidRoads = [],
  debugReplayBanner = null,
  startName,
  endName,
  discoveryRemaining = 0,
  pinsPreparing = false,
  onSelectRoute,
  onAvoidRoad,
  onRecalculateLive,
  onShowMoreDiscovery,
  onEnsurePins,
  buildOptionUrl,
}) => {
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [copiedDebugIndex, setCopiedDebugIndex] = useState<number | null>(null);
  const [copiedLegKey, setCopiedLegKey] = useState<string | null>(null);
  const [qrIndex, setQrIndex] = useState<number | null>(null);
  const [qrLegKey, setQrLegKey] = useState<string | null>(null);
  const [awaitingPinsIndex, setAwaitingPinsIndex] = useState<number | null>(null);

  const withPinsReady = async (
    index: number,
    action: (option: RouteOption, url: string) => void | Promise<void>
  ) => {
    let option = routeOptions[index];
    if (!option) return;
    if (option.pinsStatus === 'pending' && onEnsurePins) {
      setAwaitingPinsIndex(index);
      try {
        const ready = await onEnsurePins(index);
        if (!ready) return;
        option = ready;
      } finally {
        setAwaitingPinsIndex(current => (current === index ? null : current));
      }
    }
    const url = buildOptionUrl?.(option) || routeUrls[index] || '';
    await action(option, url);
  };

  if (routeOptions.length === 0 && !isLoading) {
    return null;
  }

  const avoidedKeys = new Set(avoidRoads.map(normalizeAvoidRoadKey));

  const handleCopy = async (index: number, event: React.MouseEvent) => {
    event.stopPropagation();
    await withPinsReady(index, async (_option, url) => {
      if (!url) return;
      const ok = await copyTextToClipboard(url);
      if (ok) {
        setCopiedIndex(index);
        window.setTimeout(() => setCopiedIndex((current) => (current === index ? null : current)), 2000);
      }
    });
  };

  const handleCopyDebug = async (index: number, url: string, event: React.MouseEvent) => {
    event.stopPropagation();
    if (!url) return;
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setCopiedDebugIndex(index);
      window.setTimeout(
        () => setCopiedDebugIndex((current) => (current === index ? null : current)),
        2000
      );
    }
  };

  const handleCopyLeg = async (key: string, url: string, event: React.MouseEvent) => {
    event.stopPropagation();
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setCopiedLegKey(key);
      window.setTimeout(() => setCopiedLegKey((current) => (current === key ? null : current)), 2000);
    }
  };

  const handleDownloadGpx = (index: number, event: React.MouseEvent) => {
    event.stopPropagation();
    void withPinsReady(index, option => {
      downloadRouteGpx(option, {
        startName,
        endName: option.destinationName || endName,
        optionIndex: index + 1,
      });
    });
  };

  const handleOpenMaps = (index: number, event: React.MouseEvent) => {
    event.stopPropagation();
    void withPinsReady(index, (_option, url) => {
      if (!url) return;
      window.open(url, '_blank', 'noopener,noreferrer');
    });
  };

  return (
    <div className="route-options-panel rounded-lg border border-sky-200 bg-sky-50/80 p-4">
      <h3 className="mb-3 text-lg font-semibold text-sky-900">Scenic route options</h3>

      {debugReplayBanner && (
        <div
          className="debug-replay-banner mb-3 flex flex-wrap items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950"
          role="status"
        >
          <span>
            Viewing shared debug route (build {debugReplayBanner.sha})
          </span>
          {onRecalculateLive && (
            <button
              type="button"
              className="route-action-btn"
              onClick={onRecalculateLive}
            >
              Recalculate live
            </button>
          )}
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center space-x-3 py-4">
          <div className="h-6 w-6 animate-spin rounded-full border-b-2 border-sky-600" />
          <div className="font-medium text-sky-700">
            {loadingStatus || 'Finding canyon routes…'}
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {routeOptions.map((option, index) => {
            const url = routeUrls[index] || '';
            const debugUrl = debugUrls[index] || '';
            const selected = selectedRouteIndex === index;
            const roads = (option.prominentRoads || []).slice(0, 5);
            const legs = option.googleMapsLegs;
            const hasTwoLegs = Boolean(legs && legs.length === 2);
            const pinsPending = option.pinsStatus === 'pending';
            const preparingThis =
              pinsPending &&
              (awaitingPinsIndex === index || (selected && pinsPreparing));
            const canGpx = Boolean(
              (option.pathGeometry && option.pathGeometry.length >= 2) ||
                option.waypoints.some(wp => wp.coordinates) ||
                pinsPending
            );
            const showActions = Boolean(url || debugUrl || canGpx || hasTwoLegs || pinsPending);
            return (
              <div
                key={`${option.name}-${index}`}
                className={`route-option-card ${selected ? 'selected' : ''}`}
                onClick={() => onSelectRoute(index)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectRoute(index);
                  }
                }}
              >
                {option.destinationBadge && (
                  <div className="destination-badge">{option.destinationBadge}</div>
                )}
                <div className="font-semibold text-base text-slate-900">{option.name}</div>
                <div className="mt-0.5 text-sm text-slate-600">
                  {formatRouteStats({
                    waypointCount: pinsPending ? undefined : option.waypoints.length,
                    distanceKm: option.distance,
                    durationMinutes: option.duration,
                    twistiness: option.totalTwistiness,
                  })}
                </div>
                {preparingThis && (
                  <div className="mt-1 text-xs text-slate-500" role="status">
                    Preparing Google Maps pins…
                  </div>
                )}
                {option.description && (
                  <div className="mt-1 text-xs text-slate-500">{option.description}</div>
                )}

                {hasTwoLegs && legs && (
                  <div
                    className="route-legs-handoff mt-3 rounded-md border border-amber-200 bg-amber-50/90 p-2.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <p className="text-xs text-amber-950 m-0 mb-2">
                      Long route — split into 2 legs for exact Google Maps routing
                      {legs[0].midpointName ? ` (midpoint: ${legs[0].midpointName})` : ''}
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      {legs.map(leg => {
                        const legKey = `${index}-${leg.legIndex}`;
                        const miles =
                          formatMiles(leg.distanceKm) ||
                          `${leg.distanceMiles.toFixed(0)} mi`;
                        return (
                          <React.Fragment key={legKey}>
                            <a
                              href={leg.googleMapsUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="route-action-btn route-action-primary"
                            >
                              {leg.label} ({miles})
                            </a>
                            <button
                              type="button"
                              onClick={(e) => handleCopyLeg(legKey, leg.googleMapsUrl, e)}
                              className="route-action-btn"
                            >
                              {copiedLegKey === legKey ? 'Copied!' : 'Copy'}
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setQrLegKey((current) => (current === legKey ? null : legKey));
                                setQrIndex(null);
                              }}
                              className="route-action-btn"
                            >
                              {qrLegKey === legKey ? 'Hide QR' : 'QR'}
                            </button>
                          </React.Fragment>
                        );
                      })}
                    </div>
                    {legs.map(leg => {
                      const legKey = `${index}-${leg.legIndex}`;
                      if (qrLegKey !== legKey) return null;
                      return (
                        <div
                          key={`qr-${legKey}`}
                          className="mt-2 flex items-start gap-3 rounded-md border border-slate-200 bg-white p-3"
                        >
                          <div className="rounded border border-slate-100 bg-white p-1">
                            <QRCodeSVG value={leg.googleMapsUrl} size={112} />
                          </div>
                          <p className="text-xs text-slate-600 m-0">
                            Scan to open {leg.label} in Google Maps on your phone.
                          </p>
                        </div>
                      );
                    })}
                    {url && (
                      <a
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="mt-2 inline-block text-xs text-slate-600 underline hover:text-slate-900"
                      >
                        Full route (single link)
                      </a>
                    )}
                  </div>
                )}

                {showActions && (
                  <div className="mt-3 flex flex-wrap items-center gap-2 route-card-actions">
                    {!hasTwoLegs && (url || pinsPending) && (
                      url && !pinsPending ? (
                        <a
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          className="route-action-btn route-action-primary"
                        >
                          Open in Google Maps
                        </a>
                      ) : (
                        <button
                          type="button"
                          onClick={(e) => handleOpenMaps(index, e)}
                          className="route-action-btn route-action-primary"
                          disabled={preparingThis && awaitingPinsIndex === index}
                        >
                          {preparingThis ? 'Preparing pins…' : 'Open in Google Maps'}
                        </button>
                      )
                    )}
                    {!hasTwoLegs && (url || pinsPending) && (
                      <button
                        type="button"
                        onClick={(e) => handleCopy(index, e)}
                        className="route-action-btn"
                      >
                        {copiedIndex === index
                          ? 'Copied!'
                          : preparingThis
                            ? 'Preparing…'
                            : 'Copy Link'}
                      </button>
                    )}
                    {url && !hasTwoLegs && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setQrIndex((current) => (current === index ? null : index));
                          setQrLegKey(null);
                        }}
                        className="route-action-btn"
                      >
                        {qrIndex === index ? 'Hide QR' : 'QR Code'}
                      </button>
                    )}
                    {canGpx && (
                      <button
                        type="button"
                        onClick={(e) => handleDownloadGpx(index, e)}
                        className="route-action-btn"
                        title="Download GPX 1.1 with full-resolution route geometry"
                      >
                        GPX
                      </button>
                    )}
                    {debugUrl && (
                      <button
                        type="button"
                        onClick={(e) => handleCopyDebug(index, debugUrl, e)}
                        className="route-action-btn"
                        title="Copy a self-contained debug URL with the intended OSM path"
                      >
                        {copiedDebugIndex === index ? 'Copied!' : 'Copy Debug'}
                      </button>
                    )}
                  </div>
                )}

                {qrIndex === index && url && !hasTwoLegs && (
                  <div
                    className="mt-3 flex items-start gap-3 rounded-md border border-slate-200 bg-white p-3"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="rounded border border-slate-100 bg-white p-1">
                      <QRCodeSVG value={url} size={112} />
                    </div>
                    <p className="text-xs text-slate-600">
                      Scan to open this corridor in Google Maps on your phone.
                    </p>
                  </div>
                )}

                {selected && roads.length > 0 && onAvoidRoad && (
                  <div
                    className="road-avoid-row"
                    onClick={(e) => e.stopPropagation()}
                    aria-label="Avoid roads on this route"
                  >
                    <span className="road-avoid-hint">Tap to avoid:</span>
                    <div className="road-avoid-chips">
                      {roads.map(road => {
                        const already = avoidedKeys.has(normalizeAvoidRoadKey(road));
                        return (
                          <button
                            key={road}
                            type="button"
                            className={`road-avoid-chip ${already ? 'is-avoided' : ''}`}
                            disabled={already}
                            onClick={() => onAvoidRoad(road)}
                            title={already ? `Already avoiding ${road}` : `Avoid ${road}`}
                          >
                            {road}
                            {!already && <span aria-hidden="true"> ×</span>}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {discoveryRemaining > 0 && onShowMoreDiscovery && (
            <button
              type="button"
              className="show-more-discovery"
              onClick={onShowMoreDiscovery}
            >
              Show 3 more
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default RouteOptionsPanel;
