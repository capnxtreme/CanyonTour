/**
 * Divergence pin placement: parallel-highway + canyon-loop apex targeting.
 *
 * Models a Lake Wohlford–class topology where the scenic path peels off a
 * straight arterial onto an eastern canyon loop and rejoins later. Google's
 * travel-time path stays on the arterial; a pin near either stem invites an
 * out-and-back U-turn, while a pin at the max-deviation apex forces the loop.
 *
 * Name-free: topology + OSM tags only — no hardcoded road/region filters.
 */

import { describe, expect, test } from 'vitest';
import { buildRoadGraph } from './roadGraph';
import {
  findBestPath,
  findFastestPath,
  CORE_SCENIC_PROFILE,
} from './graphRouter';
import { pathToWaypoints, pathToPolyline } from './pinPlacement';
import { calculateDistance } from './geoUtils';
import { Coordinates } from '../../types';
import { zigLat, NODE_A_ID, NODE_B_ID } from '../../testUtils/syntheticOsm';

const J1_ID = 10;
const J2_ID = 20;
const APEX_LON = -116.9;
const HIGHWAY_LON = -117.0;
const BASE_LAT = 33.0;

/**
 * Parallel arterial with an eastern canyon horseshoe between two junctions.
 *
 *   A ── primary ── J1 ══ primary (straight) ══ J2 ── primary ── B
 *                    \\                          /
 *                     ╲── Canyon Loop (east) ──╱
 *
 * Stem approaches on the canyon are long uninterrupted edges; the eastern
 * apex has denser geometry plus residential stubs (snap-risk junctions) so
 * a naive "midpoint then flee to longest clear edge" placer parks near the
 * stems. Max-deviation apex targeting must keep the pin deep in the loop.
 */
function buildParallelHighwayCanyonLoopNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const j1Lat = BASE_LAT + 0.04; // ~4.4 km north of A
  const j2Lat = BASE_LAT + 0.14; // ~15.5 km north of A
  const bLat = BASE_LAT + 0.18;

  addNode(NODE_A_ID, BASE_LAT, HIGHWAY_LON);
  addNode(J1_ID, j1Lat, HIGHWAY_LON);
  addNode(J2_ID, j2Lat, HIGHWAY_LON);
  addNode(NODE_B_ID, bLat, HIGHWAY_LON);

  // Approach A → J1 (primary).
  const approach1 = [NODE_A_ID];
  for (let i = 1; i <= 3; i++) {
    const id = 100 + i;
    addNode(id, BASE_LAT + (j1Lat - BASE_LAT) * (i / 4), HIGHWAY_LON);
    approach1.push(id);
  }
  approach1.push(J1_ID);
  elements.push({
    type: 'way',
    id: 8001,
    nodes: approach1,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Approach South',
    },
  });

  // Straight arterial J1 → J2 (Google's shortcut).
  const arterial = [J1_ID];
  for (let i = 1; i <= 6; i++) {
    const id = 200 + i;
    addNode(id, j1Lat + (j2Lat - j1Lat) * (i / 7), HIGHWAY_LON);
    arterial.push(id);
  }
  arterial.push(J2_ID);
  elements.push({
    type: 'way',
    id: 8002,
    nodes: arterial,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Arterial Shortcut',
    },
  });

  // Exit J2 → B (primary).
  const approach2 = [J2_ID];
  for (let i = 1; i <= 2; i++) {
    const id = 300 + i;
    addNode(id, j2Lat + (bLat - j2Lat) * (i / 3), HIGHWAY_LON);
    approach2.push(id);
  }
  approach2.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 8003,
    nodes: approach2,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Approach North',
    },
  });

  // Canyon horseshoe J1 → east apex → J2.
  // South stem: few long edges (invites junction-flee toward the mouth).
  const canyonIds = [J1_ID];
  let nextId = 400;
  const stemSteps = 4;
  for (let i = 1; i <= stemSteps; i++) {
    const id = nextId++;
    const t = i / (stemSteps + 1);
    // Move east and slightly north along the south stem.
    addNode(id, j1Lat + 0.015 * t, HIGHWAY_LON + (APEX_LON - HIGHWAY_LON) * t * 0.45);
    canyonIds.push(id);
  }

  // Eastern apex arc: denser nodes + residential stubs (snap-risk).
  const apexSteps = 16;
  const apexStartLat = j1Lat + 0.015;
  const apexEndLat = j2Lat - 0.015;
  for (let i = 1; i <= apexSteps; i++) {
    const id = nextId++;
    const t = i / (apexSteps + 1);
    // Semicircle bulge: farthest east near t=0.5.
    const eastFrac = Math.sin(Math.PI * t);
    const lon = HIGHWAY_LON + (APEX_LON - HIGHWAY_LON) * (0.45 + 0.55 * eastFrac);
    const lat = apexStartLat + (apexEndLat - apexStartLat) * t;
    addNode(id, zigLat(lat, i, 0.004), lon);
    canyonIds.push(id);

    // Residential stub at apex region → degree≥3 snap-risk junctions.
    if (i >= 5 && i <= 12 && i % 2 === 0) {
      const stubId = 9000 + i;
      addNode(stubId, lat, lon + 0.004);
      elements.push({
        type: 'way',
        id: 9000 + i,
        nodes: [id, stubId],
        tags: {
          highway: 'residential',
          lanes: '2',
          surface: 'asphalt',
          name: `Apex Stub ${i}`,
        },
      });
    }
  }

  // North stem: few long edges back to J2.
  for (let i = 1; i <= stemSteps; i++) {
    const id = nextId++;
    const t = i / (stemSteps + 1);
    addNode(
      id,
      apexEndLat + (j2Lat - apexEndLat) * t,
      HIGHWAY_LON + (APEX_LON - HIGHWAY_LON) * (0.45 * (1 - t))
    );
    canyonIds.push(id);
  }
  canyonIds.push(J2_ID);

  elements.push({
    type: 'way',
    id: 8004,
    nodes: canyonIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Canyon Loop Rd',
    },
  });

  return { elements };
}

function pointOnNamedEdges(
  path: ReturnType<typeof findBestPath>,
  name: string
): Coordinates[] {
  if (!path) return [];
  const pts: Coordinates[] = [];
  path.edges.forEach((edge, edgeIndex) => {
    if (edge.tags.name !== name) return;
    const entry = path.nodeIds[edgeIndex];
    const oriented = edge.from === entry ? edge.geometry : [...edge.geometry].reverse();
    oriented.forEach(p => pts.push(p));
  });
  return pts;
}

function distanceToSegment(point: Coordinates, a: Coordinates, b: Coordinates): number {
  // Equirectangular local frame for a short chord.
  const lat0 = ((a.lat + b.lat) / 2) * (Math.PI / 180);
  const toXY = (c: Coordinates) => ({
    x: (c.lon * Math.PI) / 180 * Math.cos(lat0) * 6371000,
    y: (c.lat * Math.PI) / 180 * 6371000,
  });
  const p = toXY(point);
  const pa = toXY(a);
  const pb = toXY(b);
  const dx = pb.x - pa.x;
  const dy = pb.y - pa.y;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1) return calculateDistance(point, a);
  let t = ((p.x - pa.x) * dx + (p.y - pa.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const proj = { x: pa.x + t * dx, y: pa.y + t * dy };
  const dist = Math.hypot(p.x - proj.x, p.y - proj.y);
  return dist;
}

describe('pathToWaypoints (divergence max-deviation apex)', () => {
  test('places the divergence pin near the canyon-loop apex, not the stem junctions', () => {
    const osm = buildParallelHighwayCanyonLoopNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path).toBeDefined();
    expect(path.edges.some(e => e.tags.name === 'Canyon Loop Rd')).toBe(true);

    const fastest = findFastestPath(graph, NODE_A_ID, NODE_B_ID, { avoidHighways: true })!;
    expect(fastest.edges.some(e => e.tags.name === 'Arterial Shortcut')).toBe(true);
    expect(fastest.edges.some(e => e.tags.name === 'Canyon Loop Rd')).toBe(false);

    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    const loopPins = waypoints.filter(wp => wp.location === 'Canyon Loop Rd');
    expect(loopPins.length).toBeGreaterThanOrEqual(1);

    // Chord across the peel junctions approximates Google's arterial shortcut.
    const j1 = graph.nodes.get(J1_ID)!;
    const j2 = graph.nodes.get(J2_ID)!;
    const chordA = { lat: j1.lat, lon: j1.lon };
    const chordB = { lat: j2.lat, lon: j2.lon };

    // True geometric apex on the scenic canyon polyline (max deviation).
    const loopPts = pointOnNamedEdges(path, 'Canyon Loop Rd');
    expect(loopPts.length).toBeGreaterThan(10);
    let bestDev = -1;
    let apex: Coordinates = loopPts[0];
    for (const p of loopPts) {
      const d = distanceToSegment(p, chordA, chordB);
      if (d > bestDev) {
        bestDev = d;
        apex = p;
      }
    }
    expect(bestDev).toBeGreaterThan(4000); // loop must bulge well clear of the arterial

    // Every canyon-loop pin must sit near the apex — never within ~2.5 km of
    // either stem junction (the U-turn failure mode).
    for (const pin of loopPins) {
      const coord = pin.coordinates!;
      const toApex = calculateDistance(coord, apex);
      const toJ1 = calculateDistance(coord, chordA);
      const toJ2 = calculateDistance(coord, chordB);
      expect(toJ1).toBeGreaterThan(2500);
      expect(toJ2).toBeGreaterThan(2500);
      // Closer to the apex than to either stem.
      expect(toApex).toBeLessThan(toJ1);
      expect(toApex).toBeLessThan(toJ2);
      // Pin itself must retain substantial deviation from the shortcut.
      expect(distanceToSegment(coord, chordA, chordB)).toBeGreaterThan(bestDev * 0.55);
    }

    // Prefer a single interior apex lock over stem-pair U-turn pins.
    expect(loopPins.length).toBeLessThanOrEqual(3);
  });

  test('exported polyline still covers the full canyon loop for 2-leg handoff', () => {
    // 2-leg placement calls pathToWaypoints per half; the apex logic must not
    // depend on whole-route context beyond the skipped stretch itself.
    const osm = buildParallelHighwayCanyonLoopNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const poly = pathToPolyline(path);
    expect(poly.some(p => p.point.lon < HIGHWAY_LON + 0.02)).toBe(true);
    expect(poly.some(p => Math.abs(p.point.lon - APEX_LON) < 0.03)).toBe(true);

    // Split near mid-route and pin each half independently (2-leg style).
    const mid = Math.floor(path.edges.length / 2);
    const mkHalf = (from: number, to: number) => ({
      nodeIds: path.nodeIds.slice(from, to + 1),
      edges: path.edges.slice(from, to),
      totalLengthMeters: path.edges
        .slice(from, to)
        .reduce((s, e) => s + e.lengthMeters, 0),
      totalCost: 0,
    });
    const leg1 = mkHalf(0, mid);
    const leg2 = mkHalf(mid, path.edges.length);
    expect(leg1.edges.length).toBeGreaterThan(0);
    expect(leg2.edges.length).toBeGreaterThan(0);

    const leg1Pins = pathToWaypoints(leg1 as any, CORE_SCENIC_PROFILE, graph);
    const leg2Pins = pathToWaypoints(leg2 as any, CORE_SCENIC_PROFILE, graph);
    const allLoop = [...leg1Pins, ...leg2Pins].filter(wp => wp.location === 'Canyon Loop Rd');
    // Whichever leg owns the eastern arc must still pin interior to the loop.
    if (allLoop.length > 0) {
      const j1 = graph.nodes.get(J1_ID)!;
      const j2 = graph.nodes.get(J2_ID)!;
      for (const pin of allLoop) {
        expect(calculateDistance(pin.coordinates!, { lat: j1.lat, lon: j1.lon })).toBeGreaterThan(
          2000
        );
        expect(calculateDistance(pin.coordinates!, { lat: j2.lat, lon: j2.lon })).toBeGreaterThan(
          2000
        );
      }
    }
  });
});
