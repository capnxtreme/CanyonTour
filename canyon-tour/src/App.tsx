import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import './App.css';
import InteractiveMap from './InteractiveMap';
import CanyonRunLogo from './components/CanyonRunLogo';
import RouteForm from './components/RouteForm';
import RouteOptionsPanel from './components/RouteOptionsPanel';
import RoadOverridesBar from './components/RoadOverridesBar';
import SharePanel from './components/SharePanel';
import SavedRoutesPanel from './components/SavedRoutesPanel';
import { Route, RouteOption, Coordinates } from './types';
import { geocodeLocation } from './services/googleMapsService';
import { fetchOsmRoadData, fetchOsmRoadDataAround } from './services/osm';
import {
  runScenicRouting,
  runDriveDiscovery,
  ensureRoutePins,
  clearRoutingPinSession,
  DRIVE_LENGTH_SPECS,
  DISCOVERY_PAGE_SIZE,
  revealNextDiscoveryBatch,
} from './utils/routingUtils';
import type { DriveLengthPreset, DiscoveryFinishMode } from './utils/routing/driveDiscovery';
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

  /** Share URL from a loaded saved route (when no live options are selected). */
  const [savedShare, setSavedShare] = useState<{ routeUrl: string } | null>(null);
  const [routeOptions, setRouteOptions] = useState<RouteOption[]>([]);
  const [selectedRouteIndex, setSelectedRouteIndex] = useState<number | null>(null);
  const [isLoadingSuggestions, setIsLoadingSuggestions] = useState(false);
  const [loadingStatus, setLoadingStatus] = useState<string | null>(null);
  /** True while lazy Google Maps pins are computing for the selected option. */
  const [pinsPreparing, setPinsPreparing] = useState(false);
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
  const [driveLength, setDriveLength] = useState<DriveLengthPreset>('2hrs');
  const [finishMode, setFinishMode] = useState<DiscoveryFinishMode>('breakfast');
  /** Full discovery result set (≤9); UI pages with Show 3 more. */
  const [allDiscoveryOptions, setAllDiscoveryOptions] = useState<RouteOption[]>([]);
  const [discoveryVisibleCount, setDiscoveryVisibleCount] = useState(DISCOVERY_PAGE_SIZE);
  const osmCacheRef = useRef<{
    start: Coordinates;
    end: Coordinates | null;
    data: { elements: unknown[] };
    mode: 'corridor' | 'discovery';
    driveLength?: DriveLengthPreset;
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
    if (!route.start || !option) return '';
    // Never open a pin-less Google Maps URL while deferred pins are still pending.
    if (option.pinsStatus === 'pending') return '';
    const destination =
      option.destinationName ||
      route.end ||
      (option.end ? `${option.end.lat},${option.end.lon}` : '');
    if (!destination) return '';
    const waypoints = option.waypoints
      .filter(wp => wp.checked && wp.coordinates)
      .map(wp => ({ lat: wp.coordinates!.lat, lon: wp.coordinates!.lon }));
    return buildGoogleMapsDirUrl({
      origin: route.start,
      destination,
      waypoints,
      travelmode: 'driving',
      // Per-option: pure / trivial-hop paths keep avoid=highways; substantial freeway legs omit it.
      avoidHighways: option.avoidHighways !== false,
      avoidTolls: true,
    });
  }, [route.start, route.end]);

  const routeUrls = useMemo(
    () => routeOptions.map(option => buildOptionUrl(option)),
    [routeOptions, buildOptionUrl]
  );

  const debugUrls = useMemo(() => {
    if (!route.start || !startCoords) {
      return routeOptions.map(() => '');
    }
    return routeOptions.map((option, index) => {
      if (!option.pathGeometry || option.pathGeometry.length < 2) return '';
      const destinationName = option.destinationName || route.end;
      const destinationCoords = option.end || endCoords;
      if (!destinationName || !destinationCoords) return '';
      try {
        const payload = buildRouteDebugPayload({
          option,
          optionIndex: index,
          originName: route.start,
          origin: startCoords,
          destinationName,
          destination: destinationCoords,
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

  const patchRouteOption = useCallback((index: number, next: RouteOption) => {
    setRouteOptions(prev => {
      if (!prev[index]) return prev;
      const copy = prev.slice();
      copy[index] = next;
      return copy;
    });
    setAllDiscoveryOptions(prev => {
      if (!prev[index]) return prev;
      const copy = prev.slice();
      copy[index] = next;
      return copy;
    });
  }, []);

  const pinJobsRef = useRef(0);

  const kickOffPinsForOption = useCallback(
    async (index: number, option: RouteOption, generation: number): Promise<RouteOption | null> => {
      if (option.pinsStatus !== 'pending') return option;

      pinJobsRef.current += 1;
      setPinsPreparing(true);
      try {
        const withPins = await ensureRoutePins(option);
        if (generation !== searchGenRef.current) return withPins;
        patchRouteOption(index, withPins);
        return withPins;
      } catch (err) {
        if (generation === searchGenRef.current) {
          Logger.error('Failed to compute Google Maps pins', err);
          patchRouteOption(index, { ...option, pinsStatus: 'error' });
        }
        return null;
      } finally {
        pinJobsRef.current = Math.max(0, pinJobsRef.current - 1);
        if (generation === searchGenRef.current && pinJobsRef.current === 0) {
          setPinsPreparing(false);
        }
      }
    },
    [patchRouteOption]
  );

  const applyRouteOptions = useCallback((options: RouteOption[], discovery: boolean) => {
    if (options.length === 0) {
      setStatusMessage({
        type: 'error',
        text: discovery
          ? 'No distinct canyon drives found from this meetup spot. Try a longer drive length or a less urban start.'
          : 'No suitable scenic roads found between these locations. Try locations that are closer together or in a less urban area.',
      });
      setAllDiscoveryOptions([]);
      setDiscoveryVisibleCount(DISCOVERY_PAGE_SIZE);
      setRouteOptions([]);
      setSelectedRouteIndex(null);
      return;
    }

    if (discovery) {
      setAllDiscoveryOptions(options);
      const visibleCount = Math.min(DISCOVERY_PAGE_SIZE, options.length);
      setDiscoveryVisibleCount(visibleCount);
      setRouteOptions(options.slice(0, visibleCount));
      // Keep form Destination blank so meetup pills stay available on Edit /
      // collapsed mode switching. Share URLs use option.destinationName.
      const first = options[0];
      if (first?.end) {
        setEndCoords(first.end);
      }
    } else {
      setAllDiscoveryOptions([]);
      setDiscoveryVisibleCount(DISCOVERY_PAGE_SIZE);
      setRouteOptions(options);
    }
    setSelectedRouteIndex(0);
    setFormCollapsed(true);
    // Default first card is selected as soon as options appear — start pins now.
    const firstOption = options[0];
    if (firstOption) {
      void kickOffPinsForOption(0, firstOption, searchGenRef.current);
    }
  }, [kickOffPinsForOption]);

  const runRouting = useCallback(async (
    resolvedStart: Coordinates,
    resolvedEnd: Coordinates,
    roadData: { elements: unknown[] },
    roadsToAvoid: string[],
    vias: ViaLocation[],
    generation: number,
    placeNames?: { originName?: string; destinationName?: string }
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
        originName: placeNames?.originName,
        destinationName: placeNames?.destinationName,
        onProgress: stage => {
          if (generation === searchGenRef.current) {
            setLoadingStatus(stage);
          }
        },
      }
    );
    if (generation !== searchGenRef.current) return;
    Logger.success(`Generated ${options.length} route options`);
    applyRouteOptions(options, false);
  }, [applyRouteOptions]);

  const runDiscovery = useCallback(async (
    resolvedStart: Coordinates,
    roadData: { elements: unknown[] },
    roadsToAvoid: string[],
    generation: number,
    lengthPreset: DriveLengthPreset,
    finish: DiscoveryFinishMode,
    originName: string
  ) => {
    const options = await runDriveDiscovery(roadData as { elements: any[] }, resolvedStart, {
      driveLength: lengthPreset,
      finishMode: finish,
      avoidRoads: roadsToAvoid,
      originName,
      onProgress: stage => {
        if (generation === searchGenRef.current) {
          setLoadingStatus(stage);
        }
      },
    });
    if (generation !== searchGenRef.current) return;
    Logger.success(`Discovered ${options.length} canyon drives`);
    applyRouteOptions(options, true);
  }, [applyRouteOptions]);

  const handleSearch = async (
    overrideAvoid?: string[],
    overrideVias?: ViaLocation[],
    discoveryOverrides?: { driveLength?: DriveLengthPreset; finishMode?: DiscoveryFinishMode }
  ) => {
    if (!route.start.trim()) {
      return;
    }
    const lengthPreset = discoveryOverrides?.driveLength ?? driveLength;
    const finish = discoveryOverrides?.finishMode ?? finishMode;
    const discoveryMode = !route.end.trim();
    // Block duplicate primary searches; allow avoid/via overrides to preempt.
    const isOverride =
      overrideAvoid !== undefined ||
      overrideVias !== undefined ||
      discoveryOverrides !== undefined;
    if (isLoadingSuggestions && !isOverride) {
      return;
    }

    const generation = ++searchGenRef.current;
    const roadsToAvoid = overrideAvoid ?? avoidRoads;
    const vias = overrideVias ?? viaLocations;

    setDebugReplay(null);
    setDebugHashError(null);
    clearDebugHash();
    clearRoutingPinSession();
    setPinsPreparing(false);
    setIsLoadingSuggestions(true);
    setLoadingStatus('Geocoding…');
    setRouteOptions([]);
    setAllDiscoveryOptions([]);
    setDiscoveryVisibleCount(DISCOVERY_PAGE_SIZE);
    setSelectedRouteIndex(null);
    setSavedShare(null);
    setStatusMessage(null);
    Logger.info(
      discoveryMode
        ? `Discovering canyon drives from "${route.start}" (${lengthPreset}, ${finish})`
        : `Finding scenic routes: "${route.start}" → "${route.end}"`
    );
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

      if (!discoveryMode) {
        if (!resolvedEnd) {
          resolvedEnd = await geocodeLocation(route.end);
        }
        if (!resolvedEnd) {
          setStatusMessage({ type: 'error', text: `Couldn't find "${route.end}". Try a more specific address or add a city/state.` });
          return;
        }
      }

      if (generation !== searchGenRef.current) return;

      setStartCoords(resolvedStart);
      if (resolvedEnd) {
        setEndCoords(resolvedEnd);
      } else if (discoveryMode) {
        setEndCoords(null);
      }

      const cached = osmCacheRef.current;
      let roadData: { elements: unknown[] } | null = null;

      if (discoveryMode) {
        const cacheHit =
          cached &&
          cached.mode === 'discovery' &&
          cached.driveLength === lengthPreset &&
          Math.abs(cached.start.lat - resolvedStart.lat) < 1e-7 &&
          Math.abs(cached.start.lon - resolvedStart.lon) < 1e-7;
        roadData = cacheHit ? cached!.data : null;
        if (!roadData) {
          setLoadingStatus('Fetching road network…');
          const radiusKm = DRIVE_LENGTH_SPECS[lengthPreset].searchRadiusKm;
          roadData = await fetchOsmRoadDataAround(resolvedStart, radiusKm);
          if (roadData) {
            osmCacheRef.current = {
              start: resolvedStart,
              end: null,
              data: roadData,
              mode: 'discovery',
              driveLength: lengthPreset,
            };
          }
        } else {
          setLoadingStatus(
            discoveryOverrides
              ? 'Updating canyon drives…'
              : 'Re-routing with overrides…'
          );
        }

        if (generation !== searchGenRef.current) return;

        if (!roadData) {
          setStatusMessage({ type: 'error', text: 'Could not load road data for this area. The OpenStreetMap service may be busy — try again in a minute.' });
        } else {
          await runDiscovery(
            resolvedStart,
            roadData,
            roadsToAvoid,
            generation,
            lengthPreset,
            finish,
            route.start
          );
        }
      } else {
        // Reuse cached OSM when the corridor endpoints are unchanged (avoid/via re-route).
        const cacheHit =
          cached &&
          cached.mode === 'corridor' &&
          cached.end &&
          Math.abs(cached.start.lat - resolvedStart.lat) < 1e-7 &&
          Math.abs(cached.start.lon - resolvedStart.lon) < 1e-7 &&
          Math.abs(cached.end.lat - resolvedEnd!.lat) < 1e-7 &&
          Math.abs(cached.end.lon - resolvedEnd!.lon) < 1e-7;

        roadData = cacheHit ? cached!.data : null;
        if (!roadData) {
          setLoadingStatus('Fetching road network…');
          roadData = await fetchOsmRoadData(resolvedStart, resolvedEnd!);
          if (roadData) {
            osmCacheRef.current = {
              start: resolvedStart,
              end: resolvedEnd!,
              data: roadData,
              mode: 'corridor',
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
            resolvedEnd!,
            roadData,
            roadsToAvoid,
            vias,
            generation,
            { originName: route.start, destinationName: route.end }
          );
        }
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

  const ensurePinsForIndex = useCallback(
    async (index: number): Promise<RouteOption | null> => {
      const option = routeOptions[index];
      if (!option) return null;
      return kickOffPinsForOption(index, option, searchGenRef.current);
    },
    [routeOptions, kickOffPinsForOption]
  );

  const handleSelectRoute = useCallback((index: number) => {
    setSelectedRouteIndex(index);
    const option = routeOptions[index];
    if (!option) return;
    // Discovery options keep the form Destination blank so meetup mode
    // switching stays one tap away; A→B options may sync destinationName.
    if (option.destinationName && !option.finishKind) {
      setRoute(prev => ({ ...prev, end: option.destinationName! }));
    }
    if (option.end) {
      setEndCoords(option.end);
    }
    if (option.pinsStatus === 'pending') {
      void kickOffPinsForOption(index, option, searchGenRef.current);
    }
  }, [routeOptions, kickOffPinsForOption]);

  const handleShowMoreDiscovery = useCallback(() => {
    const next = revealNextDiscoveryBatch(
      allDiscoveryOptions,
      discoveryVisibleCount,
      DISCOVERY_PAGE_SIZE
    );
    setDiscoveryVisibleCount(next.visible.length);
    setRouteOptions(next.visible);
  }, [allDiscoveryOptions, discoveryVisibleCount]);

  const discoveryRemaining = Math.max(0, allDiscoveryOptions.length - discoveryVisibleCount);

  const summaryEndLabel = useMemo(() => {
    if (selectedRoute?.destinationBadge) {
      return selectedRoute.destinationBadge.replace(/^[^\w]+/, '').trim();
    }
    if (selectedRoute?.destinationName) {
      return shortPlaceLabel(selectedRoute.destinationName);
    }
    return shortPlaceLabel(route.end) || 'Discover';
  }, [selectedRoute, route.end]);

  const routeUrl = liveRouteUrl || savedShare?.routeUrl || '';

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

  const handleSaveRoute = async () => {
    let option = selectedRoute;
    let url = routeUrl;
    if (selectedRouteIndex !== null && option?.pinsStatus === 'pending') {
      option = await ensurePinsForIndex(selectedRouteIndex);
      url = buildOptionUrl(option);
    }
    if (!url || !option) return;
    const waypointLocations = option.waypoints.filter(wp => wp.checked).map(wp => wp.location);
    const endLabel = option.destinationName || route.end || 'Scenic drive';
    const name = `${option.name}: ${route.start.split(',')[0]} → ${endLabel.split(',')[0]}`;
    saveRoute({ name, start: route.start, end: endLabel, waypointLocations, routeUrl: url });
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
    setSavedShare({ routeUrl: saved.routeUrl });
    setStatusMessage({ type: 'info', text: `Loaded "${saved.name}". Scan the QR code or press "Generate Scenic Routes" to regenerate options.` });
  };

  const handleStartOver = () => {
    searchGenRef.current += 1;
    clearRoutingPinSession();
    setRoute({ start: '', end: '', waypoints: [] });
    setStartCoords(null);
    setEndCoords(null);
    setRouteOptions([]);
    setAllDiscoveryOptions([]);
    setDiscoveryVisibleCount(DISCOVERY_PAGE_SIZE);
    setSelectedRouteIndex(null);
    setAvoidRoads([]);
    setViaStops([]);
    setShowViaForm(false);
    setViaDraft('');
    setSavedShare(null);
    setFormCollapsed(false);
    setPinsPreparing(false);
    setIsLoadingSuggestions(false);
    setLoadingStatus(null);
    setStatusMessage(null);
    setDebugReplay(null);
    setDebugHashError(null);
    clearDebugHash();
    osmCacheRef.current = null;
    setDriveLength('2hrs');
    setFinishMode('breakfast');
  };

  const handleStartChange = (start: string) => {
    setRoute(prev => ({ ...prev, start }));
    setStartCoords(null);
    osmCacheRef.current = null;
    setAllDiscoveryOptions([]);
    setDiscoveryVisibleCount(DISCOVERY_PAGE_SIZE);
  };

  const handleEndChange = (end: string) => {
    setRoute(prev => ({ ...prev, end }));
    setEndCoords(null);
    osmCacheRef.current = null;
    setAllDiscoveryOptions([]);
    setDiscoveryVisibleCount(DISCOVERY_PAGE_SIZE);
  };

  const handleStartClear = () => {
    setRoute(prev => ({ ...prev, start: '' }));
    setStartCoords(null);
    osmCacheRef.current = null;
    setAllDiscoveryOptions([]);
    setDiscoveryVisibleCount(DISCOVERY_PAGE_SIZE);
  };

  const handleEndClear = () => {
    // Immediate clear so meetup discovery pills appear without retyping.
    setRoute(prev => ({ ...prev, end: '' }));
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

  const handleCollapsedDriveLength = (preset: DriveLengthPreset) => {
    setDriveLength(preset);
    void handleSearch(undefined, undefined, { driveLength: preset, finishMode });
  };

  const handleCollapsedFinishMode = (mode: DiscoveryFinishMode) => {
    setFinishMode(mode);
    void handleSearch(undefined, undefined, { driveLength, finishMode: mode });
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
      id: `via-${crypto.randomUUID()}`,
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
  const isDiscoverySession = allDiscoveryOptions.length > 0 && !route.end.trim();

  return (
    <div className="app-container">
      <div className="app-top">
        <header className="sidebar-header">
          <h1 className="sidebar-brand">
            <CanyonRunLogo showTagline={!showCollapsedSummary} iconSize={40} />
          </h1>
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
              <div className="route-summary-row">
                <span className="route-summary-text">
                  {shortPlaceLabel(route.start)} → {summaryEndLabel}
                  {viaStops.length > 0 ? ` · ${viaStops.length} via` : ''}
                </span>
                <div className="route-summary-actions">
                  <button
                    type="button"
                    className="route-summary-edit"
                    onClick={() => setFormCollapsed(false)}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="route-summary-restart"
                    onClick={handleStartOver}
                  >
                    Start over
                  </button>
                </div>
              </div>
              {isDiscoverySession && (
                <div
                  className="discovery-bar route-summary-discovery"
                  role="group"
                  aria-label="Drive discovery options"
                >
                  <div className="discovery-pills" role="radiogroup" aria-label="Drive length">
                    {(
                      [
                        { id: '1hr' as const, label: '~1 hr' },
                        { id: '2hrs' as const, label: '~2 hrs' },
                        { id: '3plus' as const, label: '3+ hrs' },
                      ]
                    ).map(pill => {
                      const selected = driveLength === pill.id;
                      return (
                        <button
                          key={pill.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          className={`discovery-pill${selected ? ' selected' : ''}`}
                          onClick={() => handleCollapsedDriveLength(pill.id)}
                          disabled={isLoadingSuggestions}
                        >
                          {pill.label}
                        </button>
                      );
                    })}
                  </div>
                  <div
                    className="discovery-finish-toggle"
                    role="radiogroup"
                    aria-label="Finish style"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={finishMode === 'breakfast'}
                      className={`discovery-finish-option${finishMode === 'breakfast' ? ' selected' : ''}`}
                      onClick={() => handleCollapsedFinishMode('breakfast')}
                      disabled={isLoadingSuggestions}
                    >
                      Breakfast / Coffee
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={finishMode === 'scenic_loop'}
                      className={`discovery-finish-option${finishMode === 'scenic_loop' ? ' selected' : ''}`}
                      onClick={() => handleCollapsedFinishMode('scenic_loop')}
                      disabled={isLoadingSuggestions}
                    >
                      Scenic loop
                    </button>
                  </div>
                </div>
              )}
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
              driveLength={driveLength}
              finishMode={finishMode}
              onStartChange={handleStartChange}
              onEndChange={handleEndChange}
              onStartSelect={handleStartSelect}
              onEndSelect={handleEndSelect}
              onStartClear={handleStartClear}
              onEndClear={handleEndClear}
              onSwap={handleSwap}
              onSearch={() => void handleSearch()}
              onToggleViaForm={() => setShowViaForm(v => !v)}
              onViaDraftChange={setViaDraft}
              onViaSelect={handleViaSelect}
              onRemoveVia={handleRemoveVia}
              onDriveLengthChange={setDriveLength}
              onFinishModeChange={setFinishMode}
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
          onSelectRoute={handleSelectRoute}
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
          startName={route.start}
          endName={selectedRoute?.destinationName || route.end}
          discoveryRemaining={discoveryRemaining}
          pinsPreparing={pinsPreparing}
          debugReplayBanner={
            debugReplay ? { sha: debugReplay.sha } : null
          }
          onSelectRoute={handleSelectRoute}
          onAvoidRoad={debugReplay ? undefined : handleAvoidRoad}
          onRecalculateLive={debugReplay ? handleRecalculateLive : undefined}
          onShowMoreDiscovery={
            discoveryRemaining > 0 ? handleShowMoreDiscovery : undefined
          }
          onEnsurePins={ensurePinsForIndex}
          buildOptionUrl={buildOptionUrl}
        />

        <SharePanel
          routeUrl={routeUrl}
          selectedRoute={selectedRoute}
          onSave={() => void handleSaveRoute()}
          pinsPreparing={pinsPreparing && !routeUrl}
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
