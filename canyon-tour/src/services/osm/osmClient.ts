import { Coordinates } from '../../types';
import { getEnhancedRouteBoundingBoxFromCoords } from '../googleMapsService';

interface OsmData {
  elements: any[];
}

class OsmClient {
  private readonly maxRetries = 3;
  private readonly retryDelay = 2000; // 2 seconds

  async fetchRoadData(startCoords: Coordinates, endCoords: Coordinates): Promise<OsmData | null> {
    // Use the enhanced bounding box for a more reliable search area
    const bboxString = await getEnhancedRouteBoundingBoxFromCoords(startCoords, endCoords);
    if (!bboxString) {
      console.log('  - ❌ Could not calculate a valid bounding box. Aborting.');
      return null;
    }

    const overpassQuery = this.buildOverpassQuery(bboxString);
    console.log('  - Executing Overpass query...');

    return this.executeQuery(overpassQuery);
  }

  private buildOverpassQuery(bboxString: string): string {
    // Fetch all paved drivable road classes in the bounding box, selected by
    // OSM metadata only (no street-name filters). Unnamed rural roads are
    // often the best scenic roads, so no ["name"] requirement.
    // Include motorway/trunk so the travel-time ("fastest") graph can see
    // real freeways (I-8, CA-94 freeway segments). Scenic profiles price them
    // out of the chosen canyon drive; paved-only filtering still applies.
    // Surface + tracktype filters are defense-in-depth; roadSuitability also
    // hard-excludes unpaved / tracktype / restricted-access ways when building
    // the graph (cached Overpass payloads may predate these query clauses).
    return `[out:json][timeout:90];
(
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"]
     ["surface"!~"unpaved|gravel|fine_gravel|dirt|sand|ground|mud|earth|compacted|pebblestone|grass|wood|rock|clay|cobblestone"]
     ["tracktype"!~"."]
     (${bboxString});
);
(._;>;);
out;`;
  }

  private async executeQuery(query: string): Promise<OsmData | null> {
    let retryCount = 0;
    let response;

    while (retryCount < this.maxRetries) {
      try {
        // Overpass expects the query in a form-encoded `data` parameter;
        // posting the raw query body is rejected with 406 by newer versions.
        // The User-Agent identifies the app per Overpass usage policy (it is
        // a forbidden header in browsers and silently ignored there).
        response = await fetch(`https://overpass-api.de/api/interpreter`, {
          method: 'POST',
          body: `data=${encodeURIComponent(query)}`,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'CanyonTour/1.0 (scenic route planner)'
          }
        });

        if (response.status === 429) {
          console.log(`  - Rate limited by Overpass API. Retry ${retryCount + 1}/${this.maxRetries}...`);
          await this.delay(this.retryDelay);
          retryCount++;
          continue;
        }

        break;
      } catch {
        console.log(`  - Error fetching from Overpass API. Retry ${retryCount + 1}/${this.maxRetries}...`);
        await this.delay(this.retryDelay);
        retryCount++;
      }
    }

    if (!response || !response.ok) {
      console.log('  - Failed to get response from Overpass API after retries');
      return null;
    }

    const data = await response.json();
    console.log(`  - ✅ Overpass query successful. Found ${data.elements?.length || 0} potential elements.`);

    return data;
  }

  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

export const osmClient = new OsmClient(); 