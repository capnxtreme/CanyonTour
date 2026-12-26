import React, { useEffect, useRef, useState } from 'react';
import { getGoogleMapsApiKey } from './utils/env';
import { loadGoogleMapsApi } from './services/googleMapsLoader';
import RoutePreview from './components/RoutePreview';
import { Coordinates, RouteOption } from './types';

interface MapProps {
  onLoad: (map: google.maps.Map) => void;
  routeOptions?: RouteOption[];
  selectedRouteIndex?: number | null;
  selectedRoute?: RouteOption | null;
  startCoords?: Coordinates | null;
  endCoords?: Coordinates | null;
  onSelectRoute?: (index: number) => void;
}

const containerStyle: React.CSSProperties = {
  width: '100%',
  height: '100%',
};

const defaultCenter = {
  lat: 32.7157, // San Diego
  lng: -117.1611,
};

/**
 * Map surface: Leaflet (keyless, first-class) or Google Maps when an API key is set.
 * Google Maps loads via a thin script tag (no `@react-google-maps/api` in the bundle).
 */
const InteractiveMap: React.FC<MapProps> = ({
  onLoad,
  routeOptions = [],
  selectedRouteIndex = null,
  selectedRoute = null,
  startCoords = null,
  endCoords = null,
  onSelectRoute,
}) => {
  const apiKey = getGoogleMapsApiKey();

  if (!apiKey) {
    return (
      <RoutePreview
        routeOptions={routeOptions}
        selectedRouteIndex={selectedRouteIndex}
        selectedRoute={selectedRoute}
        start={startCoords}
        end={endCoords}
        onSelectRoute={onSelectRoute}
      />
    );
  }

  return <LoadedMap apiKey={apiKey} onLoad={onLoad} />;
};

const LoadedMap: React.FC<{ apiKey: string; onLoad: (map: google.maps.Map) => void }> = ({
  apiKey,
  onLoad,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<google.maps.Map | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;

    loadGoogleMapsApi(apiKey)
      .then(maps => {
        if (cancelled || !containerRef.current || mapRef.current) return;
        const map = new maps.Map(containerRef.current, {
          center: defaultCenter,
          zoom: 8,
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: false,
        });
        mapRef.current = map;
        onLoad(map);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });

    return () => {
      cancelled = true;
    };
  }, [apiKey, onLoad]);

  if (failed) {
    return <div />;
  }

  return <div ref={containerRef} style={containerStyle} />;
};

export default InteractiveMap;
