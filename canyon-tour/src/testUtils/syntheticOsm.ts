/**
 * Builds a small synthetic OSM network with two alternative roads between a
 * shared west endpoint (A) and east endpoint (B):
 *
 *  - "Straight Road": ~9.3 km direct secondary road with no curves.
 *  - "Twisty Road": zigzag secondary with flowing-canyon °/km twistiness.
 *
 * Node IDs: A = 1, B = 2, straight road interior = 100.., twisty = 200..
 *
 * Zigzag note: under physically true °/km scoring, frequent modest turns beat
 * sparse huge zigzags (which inflate path length more than heading change).
 */

const WEST_LON = -116.9;
const EAST_LON = -116.8;
const BASE_LAT = 32.7;

/** Default amplitude (° lat) for flowing-canyon synthetic zigzags. */
export const CANYON_ZIG_AMP = 0.007;

export function zigLat(baseLat: number, index: number, amplitudeDeg = CANYON_ZIG_AMP): number {
  return baseLat + (index % 2 === 1 ? amplitudeDeg : 0);
}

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

  // Twisty road: frequent modest zigzags → ~110–140 °/km (flowing canyon).
  const twistyNodeIds = [NODE_A_ID];
  const steps = 20;
  for (let i = 1; i < steps; i++) {
    const id = 200 + i;
    addNode(id, zigLat(BASE_LAT, i), WEST_LON + (EAST_LON - WEST_LON) * (i / steps));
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

  // Medium corridor: gentler than twisty but still above alt quality floor.
  const mediumNodeIds = [NODE_A_ID];
  for (let i = 1; i < 16; i++) {
    const id = 300 + i;
    addNode(id, zigLat(BASE_LAT, i, 0.0045), WEST_LON + (EAST_LON - WEST_LON) * (i / 16));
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

  // High-twistiness corridor: denser zigzags than medium.
  const twistyNodeIds = [NODE_A_ID];
  const steps = 22;
  for (let i = 1; i < steps; i++) {
    const id = 200 + i;
    addNode(id, zigLat(BASE_LAT, i, 0.008), WEST_LON + (EAST_LON - WEST_LON) * (i / steps));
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
  const steps = 28;
  for (let i = 1; i < steps; i++) {
    const id = 200 + i;
    addNode(id, zigLat(baseLat, i), westLon + (eastLon - westLon) * (i / steps));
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
  for (let i = 1; i < 20; i++) {
    const id = 100 + i;
    addNode(id, zigLat(baseLat, i), westLon + (midLon - westLon) * (i / 20));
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
  for (let i = 1; i < 20; i++) {
    const id = 300 + i;
    addNode(id, zigLat(baseLat, i, -CANYON_ZIG_AMP), midLon + (eastLon - midLon) * (i / 20));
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
  for (let i = 1; i < 28; i++) {
    const id = 200 + i;
    addNode(id, zigLat(baseLat, i, 0.008), midLon + (eastLon - midLon) * (i / 28));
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
  for (let i = 1; i < 36; i++) {
    const id = 400 + i;
    addNode(id, zigLat(baseLat + 0.05, i), westLon + (eastLon - westLon) * (i / 36));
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
 * Sticky second-leg network for adaptive diversity-penalty escalation:
 *
 *   A ── Shared Canyon Rd (twisty) ── J ── Preferred Mesa Rd (~11 km) ── B
 *                                     └── Sticky Ridge Rd (~40 km scenic) ── B
 *   A ── West Fork Canyon (full alternate) ──────────────────────────────── B
 *
 * Option 1 = Shared + Preferred. Soft-penalizing the second-half interior at
 * the base 3.5× still keeps Preferred (length ratio ~3.6–4.0 leaves Preferred
 * cheaper), so the pass duplicates Option 1. Escalating to 4.5× on the same
 * mask flips Dijkstra onto Sticky Ridge while retaining Shared — models
 * Hooleys→Farmhouse where 3.5× never leaves CA-79 but 4.5× discovers Sunrise.
 */
export function buildStickySecondLegEscalationNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  // Shared ~12 km, Preferred ~11 km, Sticky ~40 km (large northern detour).
  const westLon = -117.05;
  const midLon = -116.92;
  const eastLon = -116.8;
  const baseLat = 32.7;
  const junctionId = 50;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(junctionId, baseLat, midLon);
  addNode(NODE_B_ID, baseLat, eastLon);

  const sharedIds = [NODE_A_ID];
  for (let i = 1; i < 20; i++) {
    const id = 100 + i;
    addNode(id, zigLat(baseLat, i), westLon + (midLon - westLon) * (i / 20));
    sharedIds.push(id);
  }
  sharedIds.push(junctionId);
  elements.push({
    type: 'way',
    id: 7100,
    nodes: sharedIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '45 mph',
      name: 'Shared Canyon Rd',
    },
  });

  // Preferred second leg: short high-twist — wins Option 1 and sticks at 3.5×.
  const preferredIds = [junctionId];
  for (let i = 1; i < 20; i++) {
    const id = 300 + i;
    addNode(id, zigLat(baseLat, i, -CANYON_ZIG_AMP), midLon + (eastLon - midLon) * (i / 20));
    preferredIds.push(id);
  }
  preferredIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 7300,
    nodes: preferredIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '45 mph',
      name: 'Preferred Mesa Rd',
    },
  });

  // Sticky scenic alternate: length ratio ~3.7–4.2× Preferred so base 3.5×
  // soft penalty is too weak but 4.5× flips (name-free cost ratio only).
  const stickyIds = [junctionId];
  const stickySteps = 64;
  for (let i = 1; i < stickySteps; i++) {
    const id = 200 + i;
    const t = i / stickySteps;
    // Large northern bulge → ~4× Preferred path length for the same chord.
    const bulge = 0.22 * Math.sin(Math.PI * t);
    const zig = i % 2 === 1 ? 0.005 : 0;
    addNode(id, baseLat + bulge + zig, midLon + (eastLon - midLon) * t);
    stickyIds.push(id);
  }
  stickyIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 7200,
    nodes: stickyIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '45 mph',
      name: 'Sticky Ridge Rd',
    },
  });

  // Full alternate: deliberately expensive so second-half escalation lands on
  // Sticky (partial swap) rather than abandoning Shared for West Fork.
  const altIds = [NODE_A_ID];
  for (let i = 1; i < 72; i++) {
    const id = 400 + i;
    const t = i / 72;
    const bulge = 0.28 * Math.sin(Math.PI * t);
    const zig = i % 2 === 1 ? 0.006 : 0;
    addNode(id, baseLat + 0.08 + bulge + zig, westLon + (eastLon - westLon) * t);
    altIds.push(id);
  }
  altIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 7400,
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
 * Flowing arterial vs a short high-intersection suburban zig-zag of many
 * differently named collector segments. Models long-drive pin-budget
 * starvation (El Mirlo / Barsby / Jade Coast peels): the zig-zag is slightly
 * shorter and tagged scenic-friendly (secondary), but dense junctions +
 * frequent road-name switches must lose to the contiguous arterial.
 *
 *   A ── Flowing Arterial (one named primary, sparse junctions) ── B
 *   A ── Side1 ─ Side2 ─ … ─ SideN (short secondaries + stubs) ── B
 */
export function buildArterialVsSuburbanZigZagNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.05;
  const eastLon = -116.93; // ~11 km
  const baseLat = 32.85;
  // ~550 m hops — short enough for intersection-density friction (<1 km).
  const steps = 18;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(NODE_B_ID, baseLat, eastLon);

  // Contiguous arterial: few vertices → long edges, one name, ideal speed.
  const arterialIds = [NODE_A_ID];
  for (let i = 1; i <= 3; i++) {
    const id = 100 + i;
    addNode(id, baseLat, westLon + (eastLon - westLon) * (i / 4));
    arterialIds.push(id);
  }
  arterialIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 8100,
    nodes: arterialIds,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '50 mph',
      name: 'Flowing Arterial',
    },
  });

  // Suburban zig-zag: many short differently named secondaries + side stubs
  // so each junction has degree ≥ 3 (intersection-density friction).
  let prevId = NODE_A_ID;
  for (let i = 1; i <= steps; i++) {
    const junctionId = 200 + i;
    const lon = westLon + (eastLon - westLon) * (i / (steps + 1));
    // Mild wiggle — enough geometry to look "scenic" without being a canyon.
    const lat = baseLat + 0.008 + (i % 2 === 1 ? 0.0012 : -0.0004);
    addNode(junctionId, lat, lon);

    elements.push({
      type: 'way',
      id: 8200 + i,
      nodes: [prevId, junctionId],
      tags: {
        highway: 'secondary',
        lanes: '2',
        surface: 'asphalt',
        maxspeed: '30 mph',
        // Distinct name each hop — models frequent suburban road switches.
        name: `Suburb Peel ${i}`,
      },
    });

    // Dead-end stub off the junction → raises intersection degree.
    const stubId = 400 + i;
    addNode(stubId, lat + 0.0025, lon + 0.0004);
    elements.push({
      type: 'way',
      id: 8300 + i,
      nodes: [junctionId, stubId],
      tags: {
        highway: 'residential',
        lanes: '2',
        surface: 'asphalt',
        maxspeed: '25 mph',
        name: `Culdesac ${i}`,
      },
    });

    prevId = junctionId;
  }
  // Final hop into B (another name switch).
  elements.push({
    type: 'way',
    id: 8299,
    nodes: [prevId, NODE_B_ID],
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '30 mph',
      name: 'Last Suburb Peel',
    },
  });

  return { elements };
}

/**
 * Sustained rural canyon corridor vs a parallel straight highway. Confirms
 * anti-suburban continuity / junction friction never suppresses real canyons.
 *
 *   A ── Rural Canyon Rd (long twisty secondary) ── B
 *   A ── Parallel Highway (straight primary) ──── B
 */
export function buildRuralCanyonVsHighwayNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.1;
  const eastLon = -116.85; // ~23 km
  const baseLat = 32.9;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(NODE_B_ID, baseLat, eastLon);

  const highwayIds = [NODE_A_ID];
  for (let i = 1; i <= 5; i++) {
    const id = 100 + i;
    addNode(id, baseLat - 0.01, westLon + (eastLon - westLon) * (i / 6));
    highwayIds.push(id);
  }
  highwayIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 9100,
    nodes: highwayIds,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Parallel Highway',
    },
  });

  const canyonIds = [NODE_A_ID];
  const steps = 40;
  for (let i = 1; i < steps; i++) {
    const id = 200 + i;
    addNode(id, zigLat(baseLat, i, 0.008), westLon + (eastLon - westLon) * (i / steps));
    canyonIds.push(id);
  }
  canyonIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 9200,
    nodes: canyonIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '45 mph',
      name: 'Rural Canyon Rd',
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

  // Scenic winner: dense modest zigzags → high °/km without ballooning length;
  // posted 35 mph so travel-time still prefers Fast Alt.
  const scenicIds = [NODE_A_ID];
  for (let i = 1; i < 36; i++) {
    const id = 200 + i;
    addNode(id, zigLat(baseLat, i, 0.0035), westLon + (eastLon - westLon) * (i / 36));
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
  // Above mild-detour soft-penalty floor (1.6) so diversity search can use it,
  // but still worse scenic cost than Twisty Scenic (and faster travel-time).
  const altIds = [NODE_A_ID];
  for (let i = 1; i < 22; i++) {
    const id = 300 + i;
    addNode(id, zigLat(baseLat - 0.02, i, 0.0055), westLon + (eastLon - westLon) * (i / 22));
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
