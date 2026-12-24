/**
 * Keyless raster tiles for the Leaflet preview.
 *
 * Carto raster basemaps now return HTTP 200 with an "API KEY REQUIRED"
 * watermark, so they cannot be used without credentials. OSM is the
 * default; Esri World Street Map is the tileerror fallback.
 */

export const OSM_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
export const OSM_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

export const ESRI_STREET_TILE_URL =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}';
export const ESRI_ATTRIBUTION =
  'Tiles &copy; Esri &mdash; Source: Esri, DeLorme, NAVTEQ, USGS, and others';
