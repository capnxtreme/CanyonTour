import React, { useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { RouteOption } from '../types';
import { formatRouteStats } from '../utils/formatRouteCopy';
import { copyTextToClipboard } from '../utils/clipboard';

interface RouteOptionsPanelProps {
  routeOptions: RouteOption[];
  selectedRouteIndex: number | null;
  isLoading: boolean;
  loadingStatus?: string | null;
  /** Precomputed Google Maps Universal URLs, one per option. */
  routeUrls?: string[];
  onSelectRoute: (index: number) => void;
  onToggleWaypoint: (id: string) => void;
}

const RouteOptionsPanel: React.FC<RouteOptionsPanelProps> = ({
  routeOptions,
  selectedRouteIndex,
  isLoading,
  loadingStatus,
  routeUrls = [],
  onSelectRoute,
  onToggleWaypoint,
}) => {
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [qrIndex, setQrIndex] = useState<number | null>(null);

  if (routeOptions.length === 0 && !isLoading) {
    return null;
  }

  const selectedRoute = selectedRouteIndex !== null ? routeOptions[selectedRouteIndex] : null;

  const handleCopy = async (index: number, url: string, event: React.MouseEvent) => {
    event.stopPropagation();
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setCopiedIndex(index);
      window.setTimeout(() => setCopiedIndex((current) => (current === index ? null : current)), 2000);
    }
  };

  return (
    <div className="rounded-lg border border-sky-200 bg-sky-50/80 p-4">
      <h3 className="mb-3 text-lg font-semibold text-sky-900">Scenic route options</h3>

      {isLoading ? (
        <div className="flex items-center space-x-3 py-4">
          <div className="h-6 w-6 animate-spin rounded-full border-b-2 border-sky-600" />
          <div className="font-medium text-sky-700">
            {loadingStatus || 'Finding twisty canyon corridors…'}
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {routeOptions.map((option, index) => {
            const url = routeUrls[index] || '';
            const selected = selectedRouteIndex === index;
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

                {url && (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <a
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      className="inline-flex items-center rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
                    >
                      Open in Google Maps
                    </a>
                    <button
                      type="button"
                      onClick={(e) => handleCopy(index, url, e)}
                      className="inline-flex items-center rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      {copiedIndex === index ? 'Copied!' : 'Copy Link'}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setQrIndex((current) => (current === index ? null : index));
                      }}
                      className="inline-flex items-center rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      {qrIndex === index ? 'Hide QR' : 'QR Code'}
                    </button>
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
              </div>
            );
          })}

          {selectedRoute && selectedRoute.waypoints.length > 0 && (
            <div className="waypoint-list">
              <h4 className="mb-2 mt-2 text-sm font-semibold text-slate-800">
                Waypoints for {selectedRoute.name}
              </h4>
              {selectedRoute.waypoints.map((suggestion) => (
                <div key={suggestion.id} className="waypoint-item">
                  <div className="flex-1 min-w-0">
                    <div className="waypoint-location">{suggestion.location}</div>
                    <p className="waypoint-description">{suggestion.description}</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={suggestion.checked}
                    onChange={() => onToggleWaypoint(suggestion.id)}
                    onClick={(e) => e.stopPropagation()}
                    className="waypoint-checkbox"
                    aria-label={`Include waypoint ${suggestion.location}`}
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
