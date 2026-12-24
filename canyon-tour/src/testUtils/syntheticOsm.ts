/**
 * Builds a small synthetic OSM network with two alternative roads between a
 * shared west endpoint (A) and east endpoint (B):
 *
 *  - "Straight Road": ~9.3 km direct secondary road with no curves.
 *  - "Twisty Road": ~14.5 km zigzag secondary road with high twistiness.
 *
 * Node IDs: A = 1, B = 2, straight road interior = 100.., twisty = 200..
 */

const WEST_LON = -116.9;
const EAST_LON = -116.8;
const BASE_LAT = 32.7;

export const NODE_A_ID = 1;
export const NODE_B_ID = 2;

export function buildSyntheticNetwork(): { elements: any[] } {
  const elements: any[] = [];

  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  addNode(NODE_A_ID, BASE_LAT, WEST_LON);
  addNode(NODE_B_ID, BASE_LAT, EAST_LON);

  // Straight road: evenly spaced nodes along the direct line.
  const straightNodeIds = [NODE_A_ID];
  for (let i = 1; i <= 4; i++) {
    const id = 100 + i;
    addNode(id, BASE_LAT, WEST_LON + (EAST_LON - WEST_LON) * (i / 5));
    straightNodeIds.push(id);
  }
  straightNodeIds.push(NODE_B_ID);

  elements.push({
    type: 'way',
    id: 1000,
    nodes: straightNodeIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Straight Road',
    },
  });

  // Twisty road: zigzag between BASE_LAT and BASE_LAT + 0.01 every 0.01 lon.
  const twistyNodeIds = [NODE_A_ID];
  const steps = 10;
  for (let i = 1; i < steps; i++) {
    const id = 200 + i;
    const lat = BASE_LAT + (i % 2 === 1 ? 0.01 : 0);
    addNode(id, lat, WEST_LON + (EAST_LON - WEST_LON) * (i / steps));
    twistyNodeIds.push(id);
  }
  twistyNodeIds.push(NODE_B_ID);

  elements.push({
    type: 'way',
    id: 2000,
    nodes: twistyNodeIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Twisty Road',
    },
  });

  return { elements };
}

/**
 * Three parallel corridors so edge-penalized alternatives can diverge:
 * straight (shortest), medium-curve, and high-twistiness.
 */
export function buildSyntheticNetworkWithAlternatives(): { elements: any[] } {
  const elements: any[] = [];

  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  addNode(NODE_A_ID, BASE_LAT, WEST_LON);
  addNode(NODE_B_ID, BASE_LAT, EAST_LON);

  const straightNodeIds = [NODE_A_ID];
  for (let i = 1; i <= 4; i++) {
    const id = 100 + i;
    addNode(id, BASE_LAT, WEST_LON + (EAST_LON - WEST_LON) * (i / 5));
    straightNodeIds.push(id);
  }
  straightNodeIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 1000,
    nodes: straightNodeIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Straight Road',
    },
  });

  // Medium corridor: gentle north offset.
  const mediumNodeIds = [NODE_A_ID];
  for (let i = 1; i < 8; i++) {
    const id = 300 + i;
    const lat = BASE_LAT + (i % 2 === 1 ? 0.004 : 0);
    addNode(id, lat, WEST_LON + (EAST_LON - WEST_LON) * (i / 8));
    mediumNodeIds.push(id);
  }
  mediumNodeIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 3000,
    nodes: mediumNodeIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Medium Road',
    },
  });

  // High-twistiness corridor: large zigzag.
  const twistyNodeIds = [NODE_A_ID];
  const steps = 10;
  for (let i = 1; i < steps; i++) {
    const id = 200 + i;
    const lat = BASE_LAT + (i % 2 === 1 ? 0.012 : 0);
    addNode(id, lat, WEST_LON + (EAST_LON - WEST_LON) * (i / steps));
    twistyNodeIds.push(id);
  }
  twistyNodeIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 2000,
    nodes: twistyNodeIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Twisty Road',
    },
  });

  return { elements };
}

/**
 * Single paved corridor with no alternate. Fastest path == scenic path, so
 * divergence-based Google Maps pinning should emit zero waypoints.
 */
/**
 * Short, nearly-straight single corridor (~3.5 km) with no alternate.
 * Stays under protected-canyon lock thresholds so pathToWaypoints emits 0
 * pins when findFastestPath already matches the scenic path.
 */
export function buildSingleCorridorNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -116.90;
  const eastLon = -116.862; // ~3.5 km — below MIN_PROTECTED_CANYON_METERS

  addNode(NODE_A_ID, BASE_LAT, westLon);
  addNode(NODE_B_ID, BASE_LAT, eastLon);

  const nodeIds = [NODE_A_ID];
  for (let i = 1; i <= 4; i++) {
    const id = 100 + i;
    // Tiny wobble only — twistiness stays well below the canyon-lock bar.
    const lat = BASE_LAT + (i % 2 === 1 ? 0.0004 : 0);
    addNode(id, lat, westLon + (eastLon - westLon) * (i / 5));
    nodeIds.push(id);
  }
  nodeIds.push(NODE_B_ID);

  elements.push({
    type: 'way',
    id: 4000,
    nodes: nodeIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '45 mph',
      name: 'Only Road',
    },
  });

  return { elements };
}

/**
 * Scenic canyon road with parallel freeway + non-freeway shortcuts
 * (models I-8 + CA-94 vs Lyons Valley). With avoid=highways, Google uses
 * the primary state-route bypass; divergence pins must land mid-Canyon Road.
 *
 *   Node 1 (west) ── Canyon Road (twisty secondary, slower) ── Node 2 (east)
 *                └── State Route Bypass (straight primary) ──┘
 *                └── Interstate Bypass (straight motorway) ──┘
 */
export function buildScenicWithHighwayBypass(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.0;
  const eastLon = -116.7; // ~28 km
  const baseLat = 32.75;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(NODE_B_ID, baseLat, eastLon);

  // Fast straight freeway (default Google without avoid=highways).
  const highwayIds = [NODE_A_ID];
  for (let i = 1; i <= 6; i++) {
    const id = 100 + i;
    addNode(id, baseLat - 0.02, westLon + (eastLon - westLon) * (i / 7));
    highwayIds.push(id);
  }
  highwayIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 5001,
    nodes: highwayIds,
    tags: {
      highway: 'motorway',
      lanes: '4',
      surface: 'asphalt',
      maxspeed: '70 mph',
      name: 'Interstate Bypass',
    },
  });

  // Non-freeway arterial shortcut (CA-94 style — still used with avoid=highways).
  const srIds = [NODE_A_ID];
  for (let i = 1; i <= 6; i++) {
    const id = 300 + i;
    addNode(id, baseLat - 0.01, westLon + (eastLon - westLon) * (i / 7));
    srIds.push(id);
  }
  srIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 5003,
    nodes: srIds,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'State Route Bypass',
    },
  });

  // Slower twisty canyon (scenic choice).
  const canyonIds = [NODE_A_ID];
  const steps = 16;
  for (let i = 1; i < steps; i++) {
    const id = 200 + i;
    const lat = baseLat + (i % 2 === 1 ? 0.015 : 0);
    addNode(id, lat, westLon + (eastLon - westLon) * (i / steps));
    canyonIds.push(id);
  }
  canyonIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 5002,
    nodes: canyonIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Canyon Road',
    },
  });

  return { elements };
}

/**
 * Multi-corridor network that supports both partial-corridor swaps and a
 * full alternate canyon (models Lyons Valley + CA-79 vs Lyons Valley +
 * Sunrise vs a different west-side canyon):
 *
 *   A ── Shared Canyon Rd (twisty) ── J ── South Mesa Rd (optimal 2nd leg) ── B
 *                                     └── North Ridge Rd (longer 2nd leg) ── B
 *   A ── West Fork Canyon (long twisty full alternate) ──────────────────── B
 *
 * Option 1 prefers Shared + South (shorter high-twist). Soft-penalizing the
 * South interior surfaces Shared + North (partial swap) and/or West Fork
 * (full corridor swap).
 */
export function buildMultiCorridorSwapNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  // Stretch ~0.25° lon (~23 km) so interior penalties clear the 4 km
  // endpoint-protect window and leave room for half-corridor slices.
  const westLon = -117.05;
  const midLon = -116.92;
  const eastLon = -116.8;
  const baseLat = 32.7;
  const junctionId = 50;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(junctionId, baseLat, midLon);
  addNode(NODE_B_ID, baseLat, eastLon);

  // Shared first leg: twisty secondary A → J.
  const sharedIds = [NODE_A_ID];
  for (let i = 1; i < 10; i++) {
    const id = 100 + i;
    const lat = baseLat + (i % 2 === 1 ? 0.012 : 0);
    addNode(id, lat, westLon + (midLon - westLon) * (i / 10));
    sharedIds.push(id);
  }
  sharedIds.push(junctionId);
  elements.push({
    type: 'way',
    id: 6100,
    nodes: sharedIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '45 mph',
      name: 'Shared Canyon Rd',
    },
  });

  // South second leg (optimal): shorter high-twist J → B — wins under the
  // scenic cost floor where cost ≈ length for high-twist secondaries.
  const southIds = [junctionId];
  for (let i = 1; i < 10; i++) {
    const id = 300 + i;
    const lat = baseLat - (i % 2 === 1 ? 0.012 : 0);
    addNode(id, lat, midLon + (eastLon - midLon) * (i / 10));
    southIds.push(id);
  }
  southIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 6300,
    nodes: southIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '45 mph',
      name: 'South Mesa Rd',
    },
  });

  // North second leg (partial-swap alternative): longer high-twist detour.
  const northIds = [junctionId];
  for (let i = 1; i < 14; i++) {
    const id = 200 + i;
    const lat = baseLat + (i % 2 === 1 ? 0.018 : 0);
    addNode(id, lat, midLon + (eastLon - midLon) * (i / 14));
    northIds.push(id);
  }
  northIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 6200,
    nodes: northIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '45 mph',
      name: 'North Ridge Rd',
    },
  });

  // Full alternate corridor A → B (never uses the shared junction).
  const altIds = [NODE_A_ID];
  for (let i = 1; i < 18; i++) {
    const id = 400 + i;
    const lat = baseLat + 0.05 + (i % 2 === 1 ? 0.015 : 0);
    addNode(id, lat, westLon + (eastLon - westLon) * (i / 18));
    altIds.push(id);
  }
  altIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 6400,
    nodes: altIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'West Fork Canyon',
    },
  });

  return { elements };
}

/**
 * Two corridors where the alternative is travel-time competitive (so
 * divergence / pruning may emit no pin) while remaining a distinct scenic
 * option. Used to assert unique-corridor lock pins on Option 2+.
 *
 *   A ── Twisty Scenic Rd (high twist, slower) ── B
 *   A ── Fast Alt Corridor (milder, faster) ──── B
 */
export function buildTravelTimeCompetitiveAltNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.05;
  const eastLon = -116.85; // ~19 km
  const baseLat = 32.7;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(NODE_B_ID, baseLat, eastLon);

  // Scenic winner: shorter high-twist secondary (cost floor ≈ length), slower.
  const scenicIds = [NODE_A_ID];
  for (let i = 1; i < 12; i++) {
    const id = 200 + i;
    const lat = baseLat + (i % 2 === 1 ? 0.014 : 0);
    addNode(id, lat, westLon + (eastLon - westLon) * (i / 12));
    scenicIds.push(id);
  }
  scenicIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 7100,
    nodes: scenicIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '35 mph',
      name: 'Twisty Scenic Rd',
    },
  });

  // Alternative: moderately twisty + faster posted speed. Scenic cost still
  // prefers Twisty Scenic Rd, but travel-time routing prefers this corridor,
  // so Option 2 can look "already locked" to the OSM model unless a unique-
  // corridor pin is forced.
  const altIds = [NODE_A_ID];
  for (let i = 1; i < 18; i++) {
    const id = 300 + i;
    const lat = baseLat - 0.02 - (i % 2 === 1 ? 0.01 : 0);
    addNode(id, lat, westLon + (eastLon - westLon) * (i / 18));
    altIds.push(id);
  }
  altIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 7200,
    nodes: altIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Fast Alt Corridor',
    },
  });

  return { elements };
}
