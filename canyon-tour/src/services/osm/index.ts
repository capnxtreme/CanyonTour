import { Coordinates } from '../../types';
import { osmClient } from './osmClient';

export interface OsmRoadData {
  elements: any[];
}

/**
 * Fetches raw OSM road data (ways + node geometry) for the corridor between
 * two coordinates. The routing layer turns this into a topology road graph.
 */
export const fetchOsmRoadData = async (
  startCoords: Coordinates,
  endCoords: Coordinates
): Promise<OsmRoadData | null> => {
  try {
    const osmData = await osmClient.fetchRoadData(startCoords, endCoords);
    if (!osmData || !osmData.elements || osmData.elements.length === 0) {
      console.log('  - No OSM data found');
      return null;
    }
    return osmData;
  } catch (error) {
    console.error('Error fetching OSM road data:', error);
    return null;
  }
};

/**
 * Regional arterial fetch around a meetup point (destination-optional
 * discovery). Reuses the 0.5° IndexedDB tile cache.
 */
export const fetchOsmRoadDataAround = async (
  center: Coordinates,
  radiusKm: number
): Promise<OsmRoadData | null> => {
  try {
    const osmData = await osmClient.fetchRoadDataAround(center, radiusKm);
    if (!osmData || !osmData.elements || osmData.elements.length === 0) {
      console.log('  - No OSM data found for discovery region');
      return null;
    }
    return osmData;
  } catch (error) {
    console.error('Error fetching regional OSM road data:', error);
    return null;
  }
};
