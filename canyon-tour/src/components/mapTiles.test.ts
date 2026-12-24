import { ESRI_STREET_TILE_URL, OSM_TILE_URL } from './mapTiles';

describe('mapTiles', () => {
  test('uses keyless OSM and Esri URLs, not Carto raster tiles', () => {
    expect(OSM_TILE_URL).toContain('tile.openstreetmap.org');
    expect(OSM_TILE_URL).not.toMatch(/cartocdn|carto\.com/i);
    expect(ESRI_STREET_TILE_URL).toContain('arcgisonline.com');
    expect(ESRI_STREET_TILE_URL).not.toMatch(/cartocdn|carto\.com/i);
  });
});
