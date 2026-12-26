import React, { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Coordinates, RouteOption } from '../types';
import { formatRouteStats } from '../utils/formatRouteCopy';
import { escapeHtml, plainTextContent } from '../utils/leafletSafeContent';
import { shouldMergeLoopEndpoints } from './routePreviewGeometry';

const OSM_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

const SELECTED_COLOR = '#e63946';
const GHOST_COLOR = '#64748b';
const DEFAULT_CENTER: L.LatLngExpression = [32.7157, -117.1611];

interface RoutePreviewProps {
  routeOptions?: RouteOption[];
  selectedRouteIndex?: number | null;
  selectedRoute?: RouteOption | null;
  start?: Coordinates | null;
  end?: Coordinates | null;
  onSelectRoute?: (index: number) => void;
}

function toLatLngs(geometry: Coordinates[] | undefined): L.LatLngExpression[] {
  if (!geometry || geometry.length === 0) return [];
  return geometry.map((p) => [p.lat, p.lon] as L.LatLngExpression);
}

function endpointIcon(label: string, color: string): L.DivIcon {
  return L.divIcon({
    className: 'canyon-map-marker',
    html: `<div style="
      background:${color};
      color:#fff;
      font:600 11px/1 Inter,system-ui,sans-serif;
      padding:4px 8px;
      border-radius:999px;
      border:2px solid #fff;
      box-shadow:0 1px 4px rgba(0,0,0,.35);
      white-space:nowrap;
    ">${escapeHtml(label)}</div>`,
    iconSize: [52, 24],
    iconAnchor: [26, 12],
  });
}

function waypointIcon(index: number): L.DivIcon {
  return L.divIcon({
    className: 'canyon-map-marker',
    html: `<div style="
      width:22px;height:22px;border-radius:50%;
      background:#f97316;color:#fff;
      font:700 11px/22px Inter,system-ui,sans-serif;
      text-align:center;
      border:2px solid #fff;
      box-shadow:0 1px 3px rgba(0,0,0,.35);
    ">${escapeHtml(String(index))}</div>`,
    iconSize: [22, 22],
    iconAnchor: [11, 11],
  });
}

/**
 * Interactive Leaflet map used in keyless mode.
 * Shows all corridor options (ghost + selected), waypoints, and start/end.
 */
const RoutePreview: React.FC<RoutePreviewProps> = ({
  routeOptions = [],
  selectedRouteIndex = null,
  selectedRoute = null,
  start = null,
  end = null,
  onSelectRoute,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layersRef = useRef<L.LayerGroup | null>(null);
  const onSelectRef = useRef(onSelectRoute);

  useEffect(() => {
    onSelectRef.current = onSelectRoute;
  }, [onSelectRoute]);

  const activeRoute =
    selectedRoute ??
    (selectedRouteIndex != null ? routeOptions[selectedRouteIndex] ?? null : null);

  // Create the map once.
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: DEFAULT_CENTER,
      zoom: 9,
      // Default topleft zoom sits under the route-title pill; place it top-right.
      zoomControl: false,
      attributionControl: true,
    });
    L.control.zoom({ position: 'topright' }).addTo(map);

    L.tileLayer(OSM_TILES, {
      attribution:
        '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 19,
    }).addTo(map);

    layersRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    // Leaflet needs a size pass once the flex layout settles.
    const resizeTimer = window.setTimeout(() => map.invalidateSize(), 50);

    return () => {
      window.clearTimeout(resizeTimer);
      map.remove();
      mapRef.current = null;
      layersRef.current = null;
    };
  }, []);

  // Draw routes / markers whenever selection or options change.
  useEffect(() => {
    const map = mapRef.current;
    const layers = layersRef.current;
    if (!map || !layers) return;

    layers.clearLayers();
    const bounds = L.latLngBounds([]);

    const optionsToDraw =
      routeOptions.length > 0
        ? routeOptions
        : activeRoute
          ? [activeRoute]
          : [];

    optionsToDraw.forEach((option, index) => {
      const isSelected =
        selectedRouteIndex != null
          ? index === selectedRouteIndex
          : option === activeRoute;
      const latlngs = toLatLngs(option.pathGeometry);
      if (latlngs.length < 2) return;

      latlngs.forEach((ll) => bounds.extend(ll));

      const polyline = L.polyline(latlngs, {
        color: isSelected ? SELECTED_COLOR : GHOST_COLOR,
        weight: isSelected ? 6 : 4,
        opacity: isSelected ? 0.95 : 0.4,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: !isSelected,
        className: isSelected ? 'route-line-selected' : 'route-line-ghost',
      });

      if (!isSelected) {
        polyline.on('click', () => onSelectRef.current?.(index));
        polyline.bindTooltip(plainTextContent(option.name), {
          sticky: true,
          direction: 'top',
        });
      }

      polyline.addTo(layers);

      // Selected route on top for visibility.
      if (isSelected) {
        polyline.bringToFront();
      }
    });

    if (activeRoute) {
      activeRoute.waypoints
        .filter((wp) => wp.checked && wp.coordinates)
        .forEach((wp, i) => {
          const { lat, lon } = wp.coordinates!;
          bounds.extend([lat, lon]);
          const tipParts = [`#${i + 1}`];
          if (wp.pinReason) tipParts.push(wp.pinReason);
          if (wp.location) tipParts.push(wp.location);
          const tip = tipParts.join(' · ');
          L.marker([lat, lon], { icon: waypointIcon(i + 1), title: tip })
            .bindTooltip(plainTextContent(tip), {
              direction: 'top',
              offset: [0, -10],
            })
            .addTo(layers);
        });
    }

    if (shouldMergeLoopEndpoints(start, end) && start) {
      bounds.extend([start.lat, start.lon]);
      L.marker([start.lat, start.lon], {
        icon: endpointIcon('LOOP', '#2a9d8f'),
        title: 'Scenic loop start / end',
      }).addTo(layers);
    } else {
      if (start) {
        bounds.extend([start.lat, start.lon]);
        L.marker([start.lat, start.lon], {
          icon: endpointIcon('START', '#2a9d8f'),
          title: 'Start',
        }).addTo(layers);
      }
      if (end) {
        bounds.extend([end.lat, end.lon]);
        L.marker([end.lat, end.lon], {
          icon: endpointIcon('END', '#264653'),
          title: 'End',
        }).addTo(layers);
      }
    }

    if (bounds.isValid()) {
      map.fitBounds(bounds, { padding: [48, 48], maxZoom: 13 });
    } else if (start) {
      map.setView([start.lat, start.lon], 11);
    }

    window.setTimeout(() => map.invalidateSize(), 0);
  }, [routeOptions, selectedRouteIndex, activeRoute, start, end]);

  const empty = routeOptions.length === 0 && !activeRoute && !start && !end;

  return (
    <div className="relative h-full w-full bg-slate-100">
      <div ref={containerRef} className="h-full w-full" data-testid="leaflet-map" />

      {empty && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-8">
          <div className="max-w-sm rounded-lg border border-slate-200 bg-white/95 px-5 py-4 text-center shadow-sm">
            <h3 className="text-base font-semibold text-slate-800">Map preview</h3>
            <p className="mt-1 text-sm text-slate-600">
              Enter a start and end, then find scenic routes to compare corridors on the map.
            </p>
          </div>
        </div>
      )}

      {activeRoute && (
        <div className="route-map-pill absolute top-3 left-3 z-[500] max-w-[min(18rem,calc(100%-5.5rem))] rounded-md border border-slate-200 bg-white/95 px-3 py-2 shadow-sm backdrop-blur-sm">
          <div className="text-sm font-semibold text-slate-800 truncate">{activeRoute.name}</div>
          <div className="mt-0.5 text-xs text-slate-500">
            {formatRouteStats({
              waypointCount: activeRoute.waypoints.filter((wp) => wp.checked).length,
              distanceKm: activeRoute.distance,
              durationMinutes: activeRoute.duration,
            })}
          </div>
        </div>
      )}
    </div>
  );
};

export default RoutePreview;
