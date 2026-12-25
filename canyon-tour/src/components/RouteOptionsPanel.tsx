import React, { useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { RouteOption } from '../types';
import { formatRouteStats } from '../utils/formatRouteCopy';
import { copyTextToClipboard } from '../utils/clipboard';
import { normalizeAvoidRoadKey } from '../utils/routing/avoidRoads';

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
  onSelectRoute: (index: number) => void;
  onToggleWaypoint: (id: string) => void;
  onAvoidRoad?: (road: string) => void;
  onRecalculateLive?: () => void;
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
  onSelectRoute,
  onToggleWaypoint,
  onAvoidRoad,
  onRecalculateLive,
}) => {
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [copiedDebugIndex, setCopiedDebugIndex] = useState<number | null>(null);
  const [qrIndex, setQrIndex] = useState<number | null>(null);

  if (routeOptions.length === 0 && !isLoading) {
    return null;
  }

  const selectedRoute = selectedRouteIndex !== null ? routeOptions[selectedRouteIndex] : null;
  const avoidedKeys = new Set(avoidRoads.map(normalizeAvoidRoadKey));

  const handleCopy = async (index: number, url: string, event: React.MouseEvent) => {
    event.stopPropagation();
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setCopiedIndex(index);
      window.setTimeout(() => setCopiedIndex((current) => (current === index ? null : current)), 2000);
    }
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
            const showActions = Boolean(url || debugUrl);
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
                <div className="font-semibold text-base text-slate-900">{option.name}</div>
                <div className="mt-0.5 text-sm text-slate-600">
                  {formatRouteStats({
                    waypointCount: option.waypoints.length,
                    distanceKm: option.distance,
                    durationMinutes: option.duration,
                  })}
                </div>
                {option.description && (
                  <div className="mt-1 text-xs text-slate-500">{option.description}</div>
                )}

                {showActions && (
                  <div className="mt-3 flex flex-wrap items-center gap-2 route-card-actions">
                    {url && (
                      <a
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="route-action-btn route-action-primary"
                      >
                        Open in Google Maps
                      </a>
                    )}
                    {url && (
                      <button
                        type="button"
                        onClick={(e) => handleCopy(index, url, e)}
                        className="route-action-btn"
                      >
                        {copiedIndex === index ? 'Copied!' : 'Copy Link'}
                      </button>
                    )}
                    {url && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setQrIndex((current) => (current === index ? null : index));
                        }}
                        className="route-action-btn"
                      >
                        {qrIndex === index ? 'Hide QR' : 'QR Code'}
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

                {qrIndex === index && url && (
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

          {selectedRoute && selectedRoute.waypoints.length > 0 && (
            <div className="waypoint-list">
              <h4 className="mb-2 mt-2 text-sm font-semibold text-slate-800">
                Waypoints for {selectedRoute.name}
              </h4>
              {selectedRoute.waypoints.map((suggestion, wpIndex) => (
                <div key={suggestion.id} className="waypoint-item">
                  <div className="flex-1 min-w-0">
                    <div className="waypoint-location">{suggestion.location}</div>
                    <p className="waypoint-description">
                      {suggestion.pinReason
                        ? `#${wpIndex + 1} · ${suggestion.pinReason}${
                            suggestion.description ? ` · ${suggestion.description}` : ''
                          }`
                        : suggestion.description}
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={suggestion.checked}
                    onChange={() => onToggleWaypoint(suggestion.id)}
                    onClick={(e) => e.stopPropagation()}
                    className="waypoint-checkbox"
                    aria-label={`Include waypoint ${suggestion.location}`}
                    disabled={suggestion.type === 'via_stop'}
                  />
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default RouteOptionsPanel;
