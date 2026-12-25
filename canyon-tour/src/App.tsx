import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import './App.css';
import InteractiveMap from './InteractiveMap';
import RouteForm from './components/RouteForm';
import RouteOptionsPanel from './components/RouteOptionsPanel';
import RoadOverridesBar from './components/RoadOverridesBar';
import SharePanel, { WazeSegment } from './components/SharePanel';
import SavedRoutesPanel from './components/SavedRoutesPanel';
import { Route, RouteOption, Coordinates } from './types';
import { geocodeLocation } from './services/googleMapsService';
import { fetchOsmRoadData } from './services/osm';
import { runScenicRouting } from './utils/routingUtils';
import { Logger } from './utils/logger';
import { buildGoogleMapsDirUrl } from './utils/googleMapsUrl';
import { SavedRoute, getSavedRoutes, saveRoute, deleteSavedRoute, renameSavedRoute } from './utils/savedRoutes';
import type { LocationSuggestion } from './components/LocationAutocomplete';
import { normalizeAvoidRoadKey } from './utils/routing/avoidRoads';
import type { ViaLocation } from './utils/routing/graphRouteGenerator';
import {
  buildDebugShareUrl,
  buildRouteDebugPayload,
  parseDebugFromUrlHash,
  routeOptionFromDebugPayload,
  type RouteDebugPayloadV1,
} from './utils/routeDebugEncoding';

interface StatusMessage {
  type: 'error' | 'info' | 'success';
  text: string;
}

interface ViaStop {
  id: string;
  label: string;
  coordinates: Coordinates;
}

function shortPlaceLabel(value: string): string {
  const primary = value.split(',')[0]?.trim();
  return primary || value;
}

function App() {
  const [route, setRoute] = useState<Route>({
    start: '',
    end: '',
    waypoints: []
  });

  /** Share URLs from a loaded saved route (when no live options are selected). */
  const [savedShare, setSavedShare] = useState<{ routeUrl: string; wazeUrl: string } | null>(null);
  const [routeOptions, setRouteOptions] = useState<RouteOption[]>([]);
  const [selectedRouteIndex, setSelectedRouteIndex] = useState<number | null>(null);
  const [isLoadingSuggestions, setIsLoadingSuggestions] = useState(false);
  const [loadingStatus, setLoadingStatus] = useState<string | null>(null);
  const [startCoords, setStartCoords] = useState<Coordinates | null>(null);
  const [endCoords, setEndCoords] = useState<Coordinates | null>(null);
  const [statusMessage, setStatusMessage] = useState<StatusMessage | null>(null);
  const [savedRoutes, setSavedRoutes] = useState<SavedRoute[]>(() => getSavedRoutes());
  const [avoidRoads, setAvoidRoads] = useState<string[]>([]);
  const [viaStops, setViaStops] = useState<ViaStop[]>([]);
  const [showViaForm, setShowViaForm] = useState(false);
  const [viaDraft, setViaDraft] = useState('');
  const [formCollapsed, setFormCollapsed] = useState(false);
  const [debugReplay, setDebugReplay] = useState<RouteDebugPayloadV1 | null>(null);
  const [debugHashError, setDebugHashError] = useState<string | null>(null);
  const osmCacheRef = useRef<{
    start: Coordinates;
    end: Coordinates;
    data: { elements: unknown[] };
  } | null>(null);
  const mapRef = useRef<google.maps.Map | null>(null);
  const directionsRendererRef = useRef<google.maps.DirectionsRenderer | null>(null);
  const markersRef = useRef<google.maps.Marker[]>([]);
  const searchGenRef = useRef(0);
  const appliedDebugHashRef = useRef<string | null>(null);

  const onMapLoad = useCallback((map: google.maps.Map) => {
    mapRef.current = map;
    directionsRendererRef.current = new google.maps.DirectionsRenderer({
      map,
      suppressMarkers: true,
    });
  }, []);

  const viaLocations: ViaLocation[] = useMemo(
    () =>
      viaStops.map(stop => ({
        coordinates: stop.coordinates,
        label: stop.label,
      })),
    [viaStops]
  );

  const buildOptionUrl = useCallback((option: RouteOption | null | undefined) => {
    if (!route.start || !route.end || !option) return '';
    const waypoints = option.waypoints
      .filter(wp => wp.checked && wp.coordinates)
      .map(wp => ({ lat: wp.coordinates!.lat, lon: wp.coordinates!.lon }));
    return buildGoogleMapsDirUrl({
      origin: route.start,
      destination: route.end,
      waypoints,
      travelmode: 'driving',
      // Per-option: pure canyon paths keep avoid=highways; motorway bridges omit it.
      avoidHighways: option.avoidHighways !== false,
      avoidTolls: true,
    });
  }, [route.start, route.end]);

  const routeUrls = useMemo(
    () => routeOptions.map(option => buildOptionUrl(option)),
    [routeOptions, buildOptionUrl]
  );

  const debugUrls = useMemo(() => {
    if (!route.start || !route.end || !startCoords || !endCoords) {
      return routeOptions.map(() => '');
    }
    return routeOptions.map((option, index) => {
      if (!option.pathGeometry || option.pathGeometry.length < 2) return '';
      try {
        const payload = buildRouteDebugPayload({
          option,
          optionIndex: index,
          originName: route.start,
          origin: startCoords,
          destinationName: route.end,
          destination: endCoords,
          avoidRoads,
          viaStops: viaStops.map(s => ({
            label: s.label,
            coordinates: s.coordinates,
          })),
        });
        return buildDebugShareUrl(payload);
      } catch (err) {
        Logger.error('Failed to build debug share URL', err);
        return '';
      }
    });
  }, [
    routeOptions,
    route.start,
    route.end,
    startCoords,
    endCoords,
    avoidRoads,
    viaStops,
  ]);

  const applyDebugPayload = useCallback((payload: RouteDebugPayloadV1) => {
    const option = routeOptionFromDebugPayload(payload);
    const origin: Coordinates = { lat: payload.o.lat, lon: payload.o.lng };
    const destination: Coordinates = { lat: payload.d.lat, lon: payload.d.lng };

    setRoute({ start: payload.o.n, end: payload.d.n, waypoints: [] });
    setStartCoords(origin);
    setEndCoords(destination);
    setAvoidRoads(payload.av?.slice() ?? []);
    setViaStops(
      (payload.via ?? []).map((v, i) => ({
        id: `debug-via-${i}`,
        label: v.n,
        coordinates: { lat: v.lat, lon: v.lng },
      }))
    );
    setRouteOptions([option]);
    setSelectedRouteIndex(0);
    setSavedShare(null);
    setFormCollapsed(true);
    setIsLoadingSuggestions(false);
    setLoadingStatus(null);
    setDebugReplay(payload);
    setDebugHashError(null);
    setStatusMessage(null);
    osmCacheRef.current = null;
  }, []);

  const clearDebugHash = useCallback(() => {
    if (typeof window === 'undefined') return;
    const { pathname, search } = window.location;
    window.history.replaceState(null, '', `${pathname}${search}`);
    appliedDebugHashRef.current = null;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const consumeHash = () => {
      const hash = window.location.hash || '';
      if (!hash.includes('route=')) {
        if (appliedDebugHashRef.current) {
          appliedDebugHashRef.current = null;
        }
        return;
      }
      if (appliedDebugHashRef.current === hash) return;

      const payload = parseDebugFromUrlHash(hash);
      if (!payload) {
        appliedDebugHashRef.current = hash;
        setDebugHashError(
          'Could not read this shared debug route (malformed or unsupported). The rest of the app still works.'
        );
        setDebugReplay(null);
        return;
      }

      appliedDebugHashRef.current = hash;
      applyDebugPayload(payload);
    };

    consumeHash();
    window.addEventListener('hashchange', consumeHash);
    return () => window.removeEventListener('hashchange', consumeHash);
  }, [applyDebugPayload]);

  const runRouting = useCallback(async (
    resolvedStart: Coordinates,
    resolvedEnd: Coordinates,
    roadData: { elements: unknown[] },
    roadsToAvoid: string[],
    vias: ViaLocation[],
    generation: number
  ) => {
    const options = await runScenicRouting(
      roadData as { elements: any[] },
      resolvedStart,
      resolvedEnd,
      {
        avoidHighways: true,
        avoidTolls: true,
        avoidRoads: roadsToAvoid,
        viaLocations: vias,
        onProgress: stage => {
          if (generation === searchGenRef.current) {
            setLoadingStatus(stage);
          }
        },
      }
    );
    if (generation !== searchGenRef.current) return;
    Logger.success(`Generated ${options.length} route options`);
    if (options.length === 0) {
      setStatusMessage({
        type: 'error',
        text: 'No suitable scenic roads found between these locations. Try locations that are closer together or in a less urban area.',
      });
      setRouteOptions([]);
      setSelectedRouteIndex(null);
    } else {
      setRouteOptions(options);
      setSelectedRouteIndex(0);
      setFormCollapsed(true);
    }
  }, []);

  const handleSearch = async (overrideAvoid?: string[], overrideVias?: ViaLocation[]) => {
    if (!route.start || !route.end) {
      return;
    }
    // Block duplicate primary searches; allow avoid/via overrides to preempt.
    const isOverride = overrideAvoid !== undefined || overrideVias !== undefined;
    if (isLoadingSuggestions && !isOverride) {
      return;
    }

    const generation = ++searchGenRef.current;
    const roadsToAvoid = overrideAvoid ?? avoidRoads;
    const vias = overrideVias ?? viaLocations;

    setDebugReplay(null);
    setDebugHashError(null);
    clearDebugHash();
    setIsLoadingSuggestions(true);
    setLoadingStatus('Geocoding…');
    setRouteOptions([]);
    setSelectedRouteIndex(null);
    setSavedShare(null);
    setStatusMessage(null);
    Logger.info(`Finding scenic routes: "${route.start}" → "${route.end}"`);
    Logger.time('Route Discovery');

    try {
      // Reuse coords from autocomplete when available; otherwise geocode the text.
      let resolvedStart = startCoords;
      let resolvedEnd = endCoords;

      if (!resolvedStart) {
        resolvedStart = await geocodeLocation(route.start);
      }
      if (!resolvedStart) {
        setStatusMessage({ type: 'error', text: `Couldn't find "${route.start}". Try a more specific address or add a city/state.` });
        return;
      }

      if (!resolvedEnd) {
        resolvedEnd = await geocodeLocation(route.end);
      }
      if (!resolvedEnd) {
        setStatusMessage({ type: 'error', text: `Couldn't find "${route.end}". Try a more specific address or add a city/state.` });
        return;
      }

      if (generation !== searchGenRef.current) return;

      setStartCoords(resolvedStart);
      setEndCoords(resolvedEnd);

      // Reuse cached OSM when the corridor endpoints are unchanged (avoid/via re-route).
      const cached = osmCacheRef.current;
      const cacheHit =
        cached &&
        Math.abs(cached.start.lat - resolvedStart.lat) < 1e-7 &&
        Math.abs(cached.start.lon - resolvedStart.lon) < 1e-7 &&
        Math.abs(cached.end.lat - resolvedEnd.lat) < 1e-7 &&
        Math.abs(cached.end.lon - resolvedEnd.lon) < 1e-7;

      let roadData = cacheHit ? cached!.data : null;
      if (!roadData) {
        setLoadingStatus('Fetching road network…');
        roadData = await fetchOsmRoadData(resolvedStart, resolvedEnd);
        if (roadData) {
          osmCacheRef.current = {
            start: resolvedStart,
            end: resolvedEnd,
            data: roadData,
          };
        }
      } else {
        setLoadingStatus('Re-routing with overrides…');
      }

      if (generation !== searchGenRef.current) return;

      if (!roadData) {
        setStatusMessage({ type: 'error', text: 'Could not load road data for this area. The OpenStreetMap service may be busy — try again in a minute.' });
      } else {
        await runRouting(
          resolvedStart,
          resolvedEnd,
          roadData,
          roadsToAvoid,
          vias,
          generation
        );
      }
    } catch (error) {
      if (generation === searchGenRef.current) {
        Logger.error('Route discovery failed', error);
        setStatusMessage({ type: 'error', text: 'Something went wrong during route discovery. Check the browser console for details.' });
      }
    } finally {
      if (generation === searchGenRef.current) {
        Logger.timeEnd('Route Discovery');
        setIsLoadingSuggestions(false);
        setLoadingStatus(null);
      }
    }
  };

  const handleRecalculateLive = () => {
    setDebugReplay(null);
    setDebugHashError(null);
    clearDebugHash();
    void handleSearch();
  };

  const selectedRoute = useMemo(() => {
    return selectedRouteIndex !== null ? routeOptions[selectedRouteIndex] : null;
  }, [selectedRouteIndex, routeOptions]);

  const liveRouteUrl = useMemo(
    () => buildOptionUrl(selectedRoute),
    [selectedRoute, buildOptionUrl]
  );
  const liveWazeUrl = useMemo(() => {
    if (!selectedRoute || !route.end) return '';
    return `https://waze.com/ul?q=${encodeURIComponent(route.end)}&navigate=yes`;
  }, [selectedRoute, route.end]);

  const routeUrl = liveRouteUrl || savedShare?.routeUrl || '';
  const wazeUrl = liveWazeUrl || savedShare?.wazeUrl || '';

  useEffect(() => {
    if (!directionsRendererRef.current) {
      return;
    }

    markersRef.current.forEach(marker => marker.setMap(null));
    markersRef.current = [];

    if (selectedRoute && selectedRoute.directions) {
      directionsRendererRef.current.setDirections(selectedRoute.directions);

      selectedRoute.waypoints.forEach((wp, index) => {
        if (!wp.coordinates) return;
        const waypointMarker = new google.maps.Marker({
          position: new google.maps.LatLng(wp.coordinates.lat, wp.coordinates.lon),
          map: mapRef.current,
          title: wp.location,
          label: {
            text: (index + 1).toString(),
            color: '#FFFFFF'
          },
          icon: {
            path: google.maps.SymbolPath.CIRCLE,
            scale: 8,
            fillColor: '#FF9800',
            fillOpacity: 1,
            strokeColor: '#FFFFFF',
            strokeWeight: 2
          }
        });
        markersRef.current.push(waypointMarker);
      });
    } else {
      directionsRendererRef.current.setDirections(null);
    }
  }, [selectedRoute]);

  const toggleSuggestedWaypoint = (id: string) => {
    if (selectedRouteIndex === null) return;

    setRouteOptions(prev =>
      prev.map((option, index) => {
        if (index !== selectedRouteIndex) {
          return option;
        }
        return {
          ...option,
          waypoints: option.waypoints.map(wp =>
            wp.id === id && wp.type !== 'via_stop' ? { ...wp, checked: !wp.checked } : wp
          ),
        };
      })
    );
  };

  const wazeSegments = useMemo<WazeSegment[]>(() => {
    const allWaypoints = [
      ...(selectedRoute?.waypoints.filter(wp => wp.checked && wp.location).map(wp => wp.location) || [])
    ];
    if (allWaypoints.length === 0) return [];

    const segments: WazeSegment[] = [];
    let currentStart = route.start;
    allWaypoints.forEach((waypoint, index) => {
      segments.push({
        url: `https://waze.com/ul?q=${encodeURIComponent(waypoint)}&navigate=yes`,
        description: `${currentStart.split(',')[0]} → ${waypoint.split(',')[0]}`,
        segment: index + 1
      });
      currentStart = waypoint;
    });
    segments.push({
      url: `https://waze.com/ul?q=${encodeURIComponent(route.end)}&navigate=yes`,
      description: `${currentStart.split(',')[0]} → ${route.end.split(',')[0]}`,
      segment: segments.length + 1
    });
    return segments;
  }, [selectedRoute, route.start, route.end]);

  const handleSaveRoute = () => {
    if (!routeUrl) return;
    const waypointLocations = selectedRoute?.waypoints.filter(wp => wp.checked).map(wp => wp.location) || [];
    const name = selectedRoute
      ? `${selectedRoute.name}: ${route.start.split(',')[0]} → ${route.end.split(',')[0]}`
      : `${route.start.split(',')[0]} → ${route.end.split(',')[0]}`;
    saveRoute({ name, start: route.start, end: route.end, waypointLocations, routeUrl, wazeUrl });
    setSavedRoutes(getSavedRoutes());
    setStatusMessage({ type: 'success', text: `Saved "${name}".` });
  };

  const handleLoadSavedRoute = (saved: SavedRoute) => {
    setRoute({ start: saved.start, end: saved.end, waypoints: [] });
    setStartCoords(null);
    setEndCoords(null);
    setRouteOptions([]);
    setSelectedRouteIndex(null);
    setAvoidRoads([]);
    setViaStops([]);
    setFormCollapsed(false);
    osmCacheRef.current = null;
    setSavedShare({ routeUrl: saved.routeUrl, wazeUrl: saved.wazeUrl });
    setStatusMessage({ type: 'info', text: `Loaded "${saved.name}". Scan the QR code or press "Find Scenic Routes" to regenerate options.` });
  };

  const handleStartChange = (start: string) => {
    setRoute(prev => ({ ...prev, start }));
    setStartCoords(null);
    osmCacheRef.current = null;
  };

  const handleEndChange = (end: string) => {
    setRoute(prev => ({ ...prev, end }));
    setEndCoords(null);
    osmCacheRef.current = null;
  };

  const handleStartSelect = (suggestion: LocationSuggestion) => {
    setRoute(prev => ({ ...prev, start: suggestion.label }));
    setStartCoords({ lat: suggestion.lat, lon: suggestion.lon });
    osmCacheRef.current = null;
  };

  const handleEndSelect = (suggestion: LocationSuggestion) => {
    setRoute(prev => ({ ...prev, end: suggestion.label }));
    setEndCoords({ lat: suggestion.lat, lon: suggestion.lon });
    osmCacheRef.current = null;
  };

  const handleSwap = () => {
    setRoute(prev => ({ ...prev, start: prev.end, end: prev.start }));
    setStartCoords(endCoords);
    setEndCoords(startCoords);
    setRouteOptions([]);
    setSelectedRouteIndex(null);
    setSavedShare(null);
    osmCacheRef.current = null;
    setFormCollapsed(false);
  };

  const handleAvoidRoad = (road: string) => {
    const key = normalizeAvoidRoadKey(road);
    if (avoidRoads.some(r => normalizeAvoidRoadKey(r) === key)) return;
    const next = [...avoidRoads, road];
    setAvoidRoads(next);
    void handleSearch(next, viaLocations);
  };

  const handleRemoveAvoidRoad = (road: string) => {
    const key = normalizeAvoidRoadKey(road);
    const next = avoidRoads.filter(r => normalizeAvoidRoadKey(r) !== key);
    setAvoidRoads(next);
    void handleSearch(next, viaLocations);
  };

  const handleClearAvoidRoads = () => {
    setAvoidRoads([]);
    void handleSearch([], viaLocations);
  };

  const handleViaSelect = (suggestion: LocationSuggestion) => {
    const stop: ViaStop = {
      id: `via-${Date.now()}`,
      label: suggestion.label,
      coordinates: { lat: suggestion.lat, lon: suggestion.lon },
    };
    const next = [...viaStops, stop];
    setViaStops(next);
    setViaDraft('');
    setShowViaForm(false);
    const vias = next.map(s => ({ coordinates: s.coordinates, label: s.label }));
    if (routeOptions.length > 0 || (route.start && route.end)) {
      void handleSearch(avoidRoads, vias);
    }
  };

  const handleRemoveVia = (id: string) => {
    const next = viaStops.filter(s => s.id !== id);
    setViaStops(next);
    const vias = next.map(s => ({ coordinates: s.coordinates, label: s.label }));
    if (routeOptions.length > 0) {
      void handleSearch(avoidRoads, vias);
    }
  };

  const handleDeleteSavedRoute = (id: string) => {
    setSavedRoutes(deleteSavedRoute(id));
  };

  const handleRenameSavedRoute = (id: string, name: string) => {
    setSavedRoutes(renameSavedRoute(id, name));
  };

  const hasRoutes = routeOptions.length > 0;
  const showCollapsedSummary = formCollapsed && hasRoutes && !isLoadingSuggestions;

  return (
    <div className="app-container">
      <div className="app-top">
        <header className="sidebar-header">
          <h1 className="sidebar-brand">Canyon Tour</h1>
          {!showCollapsedSummary && (
            <p className="sidebar-tagline">
              Twisty canyon drives, ready for Google Maps
            </p>
          )}
        </header>

        <section className="panel form-panel">
          {statusMessage && (
            <div
              role="alert"
              className={`status-banner status-${statusMessage.type}`}
            >
              {statusMessage.text}
            </div>
          )}

          {debugHashError && (
            <div role="alert" className="status-banner status-error">
              {debugHashError}
            </div>
          )}

          {showCollapsedSummary ? (
            <div className="route-summary-chip">
              <span className="route-summary-text">
                {shortPlaceLabel(route.start)} → {shortPlaceLabel(route.end)}
                {viaStops.length > 0 ? ` · ${viaStops.length} via` : ''}
              </span>
              <button
                type="button"
                className="route-summary-edit"
                onClick={() => setFormCollapsed(false)}
              >
                Edit
              </button>
            </div>
          ) : (
            <RouteForm
              start={route.start}
              end={route.end}
              isLoading={isLoadingSuggestions}
              loadingStatus={loadingStatus}
              endBiasPoint={startCoords}
              viaStops={viaStops}
              showViaForm={showViaForm}
              viaDraft={viaDraft}
              onStartChange={handleStartChange}
              onEndChange={handleEndChange}
              onStartSelect={handleStartSelect}
              onEndSelect={handleEndSelect}
              onSwap={handleSwap}
              onSearch={() => void handleSearch()}
              onToggleViaForm={() => setShowViaForm(v => !v)}
              onViaDraftChange={setViaDraft}
              onViaSelect={handleViaSelect}
              onRemoveVia={handleRemoveVia}
            />
          )}

          <RoadOverridesBar
            avoidRoads={avoidRoads}
            onRemove={handleRemoveAvoidRoad}
            onClear={handleClearAvoidRoads}
          />
        </section>
      </div>

      <div className="map-container">
        <InteractiveMap
          onLoad={onMapLoad}
          routeOptions={routeOptions}
          selectedRouteIndex={selectedRouteIndex}
          selectedRoute={selectedRoute}
          startCoords={startCoords}
          endCoords={endCoords}
          onSelectRoute={setSelectedRouteIndex}
        />
      </div>

      <div className="app-bottom">
        <RouteOptionsPanel
          routeOptions={routeOptions}
          selectedRouteIndex={selectedRouteIndex}
          isLoading={isLoadingSuggestions}
          loadingStatus={loadingStatus}
          routeUrls={routeUrls}
          debugUrls={debugUrls}
          avoidRoads={avoidRoads}
          debugReplayBanner={
            debugReplay ? { sha: debugReplay.sha } : null
          }
          onSelectRoute={setSelectedRouteIndex}
          onToggleWaypoint={toggleSuggestedWaypoint}
          onAvoidRoad={debugReplay ? undefined : handleAvoidRoad}
          onRecalculateLive={debugReplay ? handleRecalculateLive : undefined}
        />

        <SharePanel
          routeUrl={routeUrl}
          wazeUrl={wazeUrl}
          wazeSegments={wazeSegments}
          selectedRoute={selectedRoute}
          onSave={handleSaveRoute}
        />

        <SavedRoutesPanel
          savedRoutes={savedRoutes}
          onLoad={handleLoadSavedRoute}
          onRename={handleRenameSavedRoute}
          onDelete={handleDeleteSavedRoute}
        />
      </div>
    </div>
  );
}

export default App;
