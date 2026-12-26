import React, { useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { RouteOption } from '../types';
import { downloadRouteGpx } from '../utils/gpxExport';
import { copyTextToClipboard } from '../utils/clipboard';

interface SharePanelProps {
  routeUrl: string;
  selectedRoute: RouteOption | null;
  onSave: () => void;
  /** True while Google Maps pins are still being computed for the selected route. */
  pinsPreparing?: boolean;
}

const SharePanel: React.FC<SharePanelProps> = ({
  routeUrl,
  selectedRoute,
  onSave,
  pinsPreparing = false,
}) => {
  const [copied, setCopied] = useState(false);

  if (!routeUrl && !pinsPreparing) return null;

  const handleCopy = async () => {
    if (!routeUrl) return;
    const ok = await copyTextToClipboard(routeUrl);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 3000);
    }
  };

  const handleDownloadGpx = () => {
    if (!selectedRoute) return;
    downloadRouteGpx(selectedRoute);
  };

  return (
    <section className="panel">
      <div className="flex items-center justify-between gap-3 mb-1">
        <h2 className="text-lg font-semibold text-slate-900 m-0">Share & save</h2>
        <button
          type="button"
          onClick={onSave}
          disabled={!routeUrl || pinsPreparing}
          className="px-3 py-1.5 bg-amber-500 text-white text-sm font-medium rounded-md hover:bg-amber-600 transition-colors disabled:opacity-50"
        >
          Save Route
        </button>
      </div>

      <div className="mb-3">
        <div className="flex items-center justify-between mb-1 gap-2">
          <h3 className="text-sm font-medium text-slate-700 m-0">Google Maps</h3>
          <div className="flex items-center gap-2">
            {routeUrl ? (
              <a
                href={routeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-3 py-1 bg-blue-600 text-white text-xs font-semibold rounded-md hover:bg-blue-700"
              >
                Open
              </a>
            ) : (
              <span className="px-3 py-1 bg-slate-300 text-slate-600 text-xs font-semibold rounded-md">
                Open
              </span>
            )}
            <button
              type="button"
              onClick={handleCopy}
              disabled={!routeUrl || pinsPreparing}
              className="px-3 py-1 bg-slate-700 text-white text-xs font-medium rounded-md hover:bg-slate-800 disabled:opacity-50"
            >
              {copied ? 'Copied!' : 'Copy Link'}
            </button>
            {selectedRoute && (
              <button
                type="button"
                onClick={handleDownloadGpx}
                disabled={pinsPreparing}
                className="px-3 py-1 bg-teal-600 text-white text-xs font-medium rounded-md hover:bg-teal-700 disabled:opacity-50"
              >
                GPX
              </button>
            )}
          </div>
        </div>
        {pinsPreparing && !routeUrl ? (
          <div
            className="bg-slate-50 border border-slate-200 p-2.5 rounded-md text-xs text-slate-600"
            role="status"
          >
            Preparing Google Maps pins…
          </div>
        ) : (
          <div className="bg-slate-50 border border-slate-200 p-2.5 rounded-md">
            <a href={routeUrl} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:text-blue-800 break-all text-xs">
              {routeUrl}
            </a>
          </div>
        )}
      </div>

      {routeUrl && (
        <div className="mt-2 flex items-start gap-3">
          <div className="w-28 h-28 p-1.5 border border-slate-200 rounded-md bg-white shrink-0">
            <QRCodeSVG value={routeUrl} size={100} />
          </div>
          <p className="text-xs text-slate-600 m-0 pt-1">
            Scan to open the selected route in Google Maps on your phone.
          </p>
        </div>
      )}
    </section>
  );
};

export default SharePanel;
