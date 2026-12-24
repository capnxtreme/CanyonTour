import React, { useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { RouteOption } from '../types';
import { routeToGpx, gpxFilename } from '../utils/gpxExport';
import { copyTextToClipboard } from '../utils/clipboard';

export interface WazeSegment {
  url: string;
  description: string;
  segment: number;
}

interface SharePanelProps {
  routeUrl: string;
  wazeUrl: string;
  wazeSegments: WazeSegment[];
  selectedRoute: RouteOption | null;
  onSave: () => void;
}

const SharePanel: React.FC<SharePanelProps> = ({ routeUrl, wazeUrl, wazeSegments, selectedRoute, onSave }) => {
  const [copied, setCopied] = useState(false);

  if (!routeUrl) return null;

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(routeUrl);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 3000);
    }
  };

  const handleDownloadGpx = () => {
    if (!selectedRoute) return;
    const gpx = routeToGpx(selectedRoute);
    const blob = new Blob([gpx], { type: 'application/gpx+xml' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = gpxFilename(selectedRoute);
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="panel">
      <div className="flex items-center justify-between gap-3 mb-1">
        <h2 className="text-lg font-semibold text-slate-900 m-0">Share & save</h2>
        <button
          type="button"
          onClick={onSave}
          className="px-3 py-1.5 bg-amber-500 text-white text-sm font-medium rounded-md hover:bg-amber-600 transition-colors"
        >
          Save Route
        </button>
      </div>

      <div className="mb-3">
        <div className="flex items-center justify-between mb-1 gap-2">
          <h3 className="text-sm font-medium text-slate-700 m-0">Google Maps</h3>
          <div className="flex items-center gap-2">
            <a
              href={routeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="px-3 py-1 bg-blue-600 text-white text-xs font-semibold rounded-md hover:bg-blue-700"
            >
              Open
            </a>
            <button
              type="button"
              onClick={handleCopy}
              className="px-3 py-1 bg-slate-700 text-white text-xs font-medium rounded-md hover:bg-slate-800"
            >
              {copied ? 'Copied!' : 'Copy Link'}
            </button>
            {selectedRoute && (
              <button
                type="button"
                onClick={handleDownloadGpx}
                className="px-3 py-1 bg-teal-600 text-white text-xs font-medium rounded-md hover:bg-teal-700"
              >
                GPX
              </button>
            )}
          </div>
        </div>
        <div className="bg-slate-50 border border-slate-200 p-2.5 rounded-md">
          <a href={routeUrl} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:text-blue-800 break-all text-xs">
            {routeUrl}
          </a>
        </div>
      </div>

      {wazeUrl && (
        <div className="mb-3">
          <h3 className="text-sm font-medium text-slate-700 mb-1">Waze</h3>
          <div className="bg-violet-50 border border-violet-100 p-2.5 rounded-md mb-2">
            <a href={wazeUrl} target="_blank" rel="noopener noreferrer" className="text-violet-700 hover:text-violet-900 break-all text-xs">
              {wazeUrl}
            </a>
          </div>

          {wazeSegments.length > 1 && (
            <div className="bg-violet-50 border border-violet-100 p-2.5 rounded-md">
              <div className="text-xs font-medium text-violet-900 mb-2">Multi-segment route</div>
              <div className="space-y-2">
                {wazeSegments.map((segment) => (
                  <div key={segment.segment} className="flex items-center justify-between bg-white p-2 rounded border border-violet-100 gap-2">
                    <span className="text-xs text-slate-700">
                      Segment {segment.segment}: {segment.description}
                    </span>
                    <button
                      type="button"
                      onClick={() => window.open(segment.url, '_blank')}
                      className="px-2 py-1 bg-violet-600 text-white text-xs rounded hover:bg-violet-700 shrink-0"
                    >
                      Open
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="mt-2 flex items-start gap-3">
        <div className="w-28 h-28 p-1.5 border border-slate-200 rounded-md bg-white shrink-0">
          <QRCodeSVG value={routeUrl} size={100} />
        </div>
        <p className="text-xs text-slate-600 m-0 pt-1">
          Scan to open the selected route in Google Maps on your phone.
        </p>
      </div>
    </section>
  );
};

export default SharePanel;
