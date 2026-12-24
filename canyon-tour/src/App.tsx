import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import './App.css';
import InteractiveMap from './InteractiveMap';
import RouteForm from './components/RouteForm';
import RouteOptionsPanel from './components/RouteOptionsPanel';
import SharePanel, { WazeSegment } from './components/SharePanel';
import SavedRoutesPanel from './components/SavedRoutesPanel';
import { Route, RouteOption, Coordinates } from './types';
import { geocodeLocation } from './services/googleMapsService';
import { fetchOsmRoadData } from './services/osm';
import { generateScenicRouteOptions } from './utils/routingUtils';
import { Logger } from './utils/logger';
import { buildGoogleMapsDirUrl } from './utils/googleMapsUrl';
import { SavedRoute, getSavedRoutes, saveRoute, deleteSavedRoute, renameSavedRoute } from './utils/savedRoutes';
import type { LocationSuggestion } from './components/LocationAutocomplete';

interface StatusMessage {
  type: 'error' | 'info' | 'success';
  text: string;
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
  const mapRef = useRef<google.maps.Map | null>(null);
  const directionsRendererRef = useRef<google.maps.DirectionsRenderer | null>(null);
  const markersRef = useRef<google.maps.Marker[]>([]);

  const onMapLoad = useCallback((map: google.maps.Map) => {
    mapRef.current = map;
    directionsRendererRef.current = new google.maps.DirectionsRenderer({
      map,
      suppressMarkers: true,
    });
  }, []);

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

  const handleSearch = async () => {
    if (!route.start || !route.end || isLoadingSuggestions) {
      return;
    }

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

      setStartCoords(resolvedStart);
      setEndCoords(resolvedEnd);

      setLoadingStatus('Fetching roads…');
      const roadData = await fetchOsmRoadData(resolvedStart, resolvedEnd);

      if (!roadData) {
        setStatusMessage({ type: 'error', text: 'Could not load road data for this area. The OpenStreetMap service may be busy — try again in a minute.' });
      } else {
        setLoadingStatus('Building routes…');
        const options = await generateScenicRouteOptions(roadData, resolvedStart, resolvedEnd, {
          avoidHighways: true,
          avoidTolls: true,
        });
        Logger.success(`Generated ${options.length} route options`);
        if (options.length === 0) {
          setStatusMessage({ type: 'error', text: 'No suitable scenic roads found between these locations. Try locations that are closer together or in a less urban area.' });
        } else {
          setRouteOptions(options);
          setSelectedRouteIndex(0);
        }
      }
    } catch (error) {
      Logger.error('Route discovery failed', error);
      setStatusMessage({ type: 'error', text: 'Something went wrong during route discovery. Check the browser console for details.' });
    } finally {
      Logger.timeEnd('Route Discovery');
      setIsLoadingSuggestions(false);
      setLoadingStatus(null);
    }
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
            wp.id === id ? { ...wp, checked: !wp.checked } : wp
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
    setSavedShare({ routeUrl: saved.routeUrl, wazeUrl: saved.wazeUrl });
    setStatusMessage({ type: 'info', text: `Loaded "${saved.name}". Scan the QR code or press "Find Scenic Routes" to regenerate options.` });
  };

  const handleStartChange = (start: string) => {
    setRoute(prev => ({ ...prev, start }));
    setStartCoords(null);
  };

  const handleEndChange = (end: string) => {
    setRoute(prev => ({ ...prev, end }));
    setEndCoords(null);
  };

  const handleStartSelect = (suggestion: LocationSuggestion) => {
    setRoute(prev => ({ ...prev, start: suggestion.label }));
    setStartCoords({ lat: suggestion.lat, lon: suggestion.lon });
  };

  const handleEndSelect = (suggestion: LocationSuggestion) => {
    setRoute(prev => ({ ...prev, end: suggestion.label }));
    setEndCoords({ lat: suggestion.lat, lon: suggestion.lon });
  };

  const handleSwap = () => {
    setRoute(prev => ({ ...prev, start: prev.end, end: prev.start }));
    setStartCoords(endCoords);
    setEndCoords(startCoords);
    setRouteOptions([]);
    setSelectedRouteIndex(null);
    setSavedShare(null);
  };

  const handleDeleteSavedRoute = (id: string) => {
    setSavedRoutes(deleteSavedRoute(id));
  };

  const handleRenameSavedRoute = (id: string, name: string) => {
    setSavedRoutes(renameSavedRoute(id, name));
  };

  return (
    <div className="app-container">
      <div className="controls-container">
        <div className="sidebar-inner">
          <header className="sidebar-header">
            <h1 className="sidebar-brand">Canyon Tour</h1>
            <p className="sidebar-tagline">
              Twisty canyon drives, ready for Google Maps
            </p>
          </header>

          <section className="panel">
            {statusMessage && (
              <div
                role="alert"
                className={`status-banner status-${statusMessage.type}`}
              >
                {statusMessage.text}
              </div>
            )}

            <RouteForm
              start={route.start}
              end={route.end}
              isLoading={isLoadingSuggestions}
              loadingStatus={loadingStatus}
              endBiasPoint={startCoords}
              onStartChange={handleStartChange}
              onEndChange={handleEndChange}
              onStartSelect={handleStartSelect}
              onEndSelect={handleEndSelect}
              onSwap={handleSwap}
              onSearch={handleSearch}
            />

            <RouteOptionsPanel
              routeOptions={routeOptions}
              selectedRouteIndex={selectedRouteIndex}
              isLoading={isLoadingSuggestions}
              loadingStatus={loadingStatus}
              routeUrls={routeUrls}
              onSelectRoute={setSelectedRouteIndex}
              onToggleWaypoint={toggleSuggestedWaypoint}
            />
          </section>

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
    </div>
  );
}

export default App;
