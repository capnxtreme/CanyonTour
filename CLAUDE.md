# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Canyon Tour is a web application that helps users plan and share scenic canyon drives through QR codes that link to Google Maps navigation. The app specializes in finding twisty, scenic routes by analyzing OpenStreetMap (OSM) road data and generating optimized waypoint routes.

## Development Commands

All development commands should be run from the `canyon-tour/` directory:

```bash
cd canyon-tour
```

### Core Commands
- `npm start` / `npm run dev` - Start Vite dev server (http://localhost:3000)
- `npm test` - Run tests once (Vitest); `npm run test:watch` for watch mode
- `npm run lint` - ESLint (flat config, typescript-eslint + react-hooks)
- `npm run build` - Typecheck (tsc) + production build (Vite, outputs `dist/`)
- `npm run preview` - Serve the production build locally
- `npm run demo` - Run the graph routing engine against live Overpass data (no Google key needed)
- `npm install` - Install dependencies

### Environment Setup
- Google Maps API key in `.env` as `VITE_GOOGLE_MAPS_API_KEY` (see `.env.example`) enables the map preview and Google Directions
- **Keyless mode**: without a key the app still works end-to-end — geocoding falls back to US-biased Nominatim + Photon, distance/duration are estimated from the road graph, an interactive **Leaflet** map (OpenStreetMap tiles) replaces Google Maps, and each route card exposes Open in Google Maps / Copy Link / QR immediately
- No backend required - runs entirely in browser
- **Optional**: Set `VITE_VERBOSE_LOGGING=true` in `.env.local` to enable detailed debug logging
- Env access is centralized in `src/utils/env.ts` (Vite `import.meta.env`)

## Architecture Overview

### Core Technology Stack
- **Frontend**: React 19 with TypeScript 5, Tailwind CSS v4
- **Build**: Vite 8 (dev server, production build), Vitest (tests)
- **Maps**: Google Maps API for directions and visualization
- **Data Processing**: Custom OSM integration for road analysis
- **QR Generation**: qrcode.react for sharing routes

### UI Components (`src/components/`)
- `RouteForm.tsx` - start/end inputs + search button (with staged loading status)
- `LocationAutocomplete.tsx` - debounced US-biased Nominatim + Photon search-as-you-type (keyless); dropdown anchors under the input; compact labels
- `locationSearch.ts` - shared keyless place search (`countrycodes=us`, soft viewbox / Photon lat-lon bias, Photon US fallback for POIs)
- `RoutePreview.tsx` - interactive Leaflet map (OpenStreetMap tiles) when no Google Maps key; selected + ghost corridor polylines
- `RouteOptionsPanel.tsx` - route option cards with miles/duration, 1-click Google Maps / Copy / QR, waypoint checkboxes
- `SharePanel.tsx` - Google Maps/Waze links + QR code + copy link + GPX download + save button
- `SavedRoutesPanel.tsx` - localStorage-persisted routes (load/rename/delete)
- `App.tsx` - state owner, status banner, and map rendering orchestration

### Key Architectural Components

#### 1. Graph-Based Routing System (`src/utils/routing/`)
The app's main feature is a topology-based routing engine over OSM data:

- **`roadGraph.ts`** - Builds a road graph from raw Overpass data. Ways are
  split into edges at shared junction nodes (topology, not street names).
  Hard exclusions (unpaved surfaces, tracktype, <2 lanes, tracks, restricted
  access / motor_vehicle) never enter the graph. Rough smoothness is a soft
  cost penalty. Each edge carries geometry, length, twistiness, and OSM tags.
- **`graphRouter.ts`** - Dijkstra shortest-cost path with the unified scenic
  edge costs: desirable edges (twisty, secondary, 2-lane, 45-65 mph) cost less
  than their physical length; undesirable ones cost more. Because Dijkstra
  never revisits a node, retracing steps is impossible by construction.
- **`graphRouteGenerator.ts`** - Slim orchestrator: builds the graph, runs the
  unified scenic algorithm, delegates corridor-diverse alternatives to
  `corridorDiversity.ts` (≤3), emits Google Maps pins via `pinPlacement.ts`
  (main's multi-pass divergence / unique / canyon / densify / gap /
  rebalance / prune / optimize pipeline; ≤9 intermediates), labels options
  from distinctive road names, and fetches real directions per option.
  `avoid=highways` is per-option: on when the scenic path uses no motorway
  edges; off when the path uses a motorway bridge between canyon corridors.
- **`pinPlacement.ts`** - Original multi-pass Google Maps pin algorithm
  (`pathToWaypoints`): via → spur entrance → divergence → unique corridor
  (alts) → canyon locks → densify → refill → large-gap → same-run rebalance
  → mid-spur → prune → optimize (junction-cleared, ≤9).
- **`corridorDiversity.ts`** - Soft-penalty diversity search + road labels.
- **`geoUtils.ts`** - Geographic calculations and utilities
- **`routeAnalysis.ts`** - Validates Google-returned geometry for
  out-and-back patterns (Google can still deviate between pins)

#### 2. OSM Integration (`src/services/osm/`)
Custom OpenStreetMap data fetching:

- **`osmClient.ts`** - Overpass API client: arterials inside a rotated
 corridor polygon along start→end (no `unclassified` in the wide corridor),
 residential + unclassified only near start/end (~2.5 km), slim
 `out body; >; out skel qt;`, 60s AbortController + **hedged** multi-mirror
 race (~18s header hedge; round-robin start + 60s per-mirror cooldown on
 429/503/504/network; first valid JSON wins / abort siblings), in-memory +
 IndexedDB corridor / 0.5° tile / endpoint-local cache (OSM metadata only —
 no street-name filters)
- **`osmCache.ts`** - IndexedDB persistence: exact corridors, reusable 0.5°
 geographic tiles (complete bbox fills), endpoint local buffers, and region
 AABB coverage so nearby Start→End searches can merge with 0 network calls
- **`corridorPolygon.ts`** - Rotated corridor `poly:"…"` math + point-in-polygon
- **`routingWorker.ts` / `runScenicRouting.ts`** - Off-main-thread graph build +
 scenic options with staged progress; main-thread fallback in tests/Node
- **`twistinessCalculator.ts`** - Physically true °/km curvature (local-tangent
  bearings, ~18 m spacing + `<~2.5°` jitter filter) mapped to the 0–8 scenic
  scale; no per-way length/node-density factors. `roadGraph` then re-scores
  contiguous same-`name`/`ref` chains so split-way junction bends and sustained
  corridor length are captured
- **`roadSuitability.ts`** - Hard exclusions and soft penalties from OSM tags
- **`index.ts`** - `fetchOsmRoadData` entry point returning raw OSM data

#### 3. Unified Scenic Options (`graphRouter.ts` / `corridorDiversity.ts` / `pinPlacement.ts`)
One core scenic taste profile; corridor diversity from soft edge penalties:

- **Core scenic algorithm**: verified twisty-explorer weights — strong cost
  discounts for curvy 2-lane secondary roads; accepts long detours; corridor
  completion + far-entrance spur locks + junction-cleared divergence pins
- **Up to 3 corridor-diverse options** (`corridorDiversity.ts`): Option 1 is
  the optimal scenic path; Options 2–3 soft-penalize interior edges of earlier
  winners (not approach edges within ~4 km of start/end, not destination-spur
  edges), including full-interior, half-corridor, and major-segment penalties
  so both partial swaps and full canyon swaps can surface. When a pass fails
  only on >75% overlap, the same edge mask escalates (`4.5×`, `6.0×`) until
  a distinct scenic alt appears — stopping immediately if the scenic quality
  bar fails. Dedup at ≤75% edge-length overlap under the same scenic quality
  bar
- **Multi-pass pin placement** (`pinPlacement.ts` / `pathToWaypoints`):
  iterative fastest-path divergence anchoring, unique-corridor locks on alts,
  protected canyon locks, densify / large-gap / rebalance, then prune +
  optimizePinAllocation
- **Road-based labels**: UI titles like `via Lyons Valley Rd & CA-79` are
  derived from OSM `name`/`ref` (display only — never used for routing)

#### 4. Road Filtering Logic (from `.cursor/rules/routing.mdc`)
**Prioritize:**
- 2 lane roads
- "secondary" roads
- Roads with speed limit 45-65mph
- Contiguous routing

**De-prioritize:**
- Roads that are not twisty

**Exclude:**
- Unpaved roads
- Roads less than 2 lanes
- Any waypoint causing retracing steps (out-and-back)

### Data Flow

1. User enters start/end locations
2. App geocodes locations using Google Maps
3. `fetchOsmRoadData` pulls raw road ways + node geometry for the corridor
4. `buildRoadGraph` turns the OSM data into a topology graph
5. `generateScenicRouteOptions` runs the unified scenic algorithm,
   `corridorDiversity` soft-penalizes interiors for up to two alternatives,
   labels each option from distinctive road names, and `pinPlacement`
   (`pathToWaypoints`) emits pin waypoints via the original multi-pass
   pipeline
6. Google Maps provides actual directions for each route option
7. User selects preferred route and can toggle waypoints
8. QR code generated for easy mobile sharing

### Key Types (`src/types.ts`)

```typescript
interface SuggestedWaypoint {
  id: string;
  location: string;
  description: string;
  coordinates?: { lat: number; lon: number };
  twistiness?: number;
  strategicValue?: number;
  routingPurpose?: 'twisty_routing' | 'elevation_forcing' | 'scenic_bypass' | 'canyon_access';
  // ... additional metadata
}

interface RouteOption {
  name: string;
  waypoints: SuggestedWaypoint[];
  strategy?: string;
  distance?: number;
  duration?: number;
  directions?: google.maps.DirectionsResult;
}
```

## Testing

- Run tests with `npm test` (CI mode: `CI=true npm test -- --watchAll=false`)
- Routing engine tests: `src/utils/routing/roadGraph.test.ts` and
  `src/utils/routing/graphRouteGenerator.test.ts`
- Offline OSM fixture: `src/services/osm/__fixtures__/lyons_valley.json`
  (real Overpass response for the Lyons Valley Road corridor)
- Synthetic two-road network helper: `src/testUtils/syntheticOsm.ts`
- Google Directions is mocked via `src/testUtils/mockDirections.ts`, which
  builds a geometry-faithful `DirectionsResult`
- Geocoding tests: `src/services/__tests__/googleMapsService.test.ts`
- Main App component test in `src/App.test.tsx`
- All routing is deterministic: same inputs always produce the same routes

## Code Conventions

- TypeScript strict mode enabled
- Functional components with hooks
- Detailed logging in development mode for route generation debugging
- Comprehensive error handling for external API calls

## Important Implementation Notes

### Route Generation Quality Controls
- Maximum 9 pin waypoints per route (Google Maps share-URL intermediate cap)
- Pins (`pinPlacement.ts` / `pathToWaypoints`) are placed where a travel-time
  ("fastest") graph path would diverge from the scenic route — mid-segment on
  the largest skipped scenic stretch — plus **protected canyon locks** on
  substantial twisty secondary/tertiary/unclassified runs (~1 pin / 15 km)
  even when local fastest already agrees; minimum ~1.6 km separation; long
  canyon runs also get an unprotected coverage densify pass; mid-corridor
  densify pins are backward-pruned when neighbors already lock avoid=highways
  fastest (protected locks never drop)
- `findFastestPath` slows high-twistiness edges and, under `avoidHighways`,
  skips only `motorway`/`motorway_link` (trunk surface highways stay open)
- Pins are never placed within ~4 km of Start or ~1.5 km of End (Google
  handles approach; short start-approach connectors never get U-turn pins;
  destination spurs can still host a mid-spur lock)
- Retained pins keep ≥200 m clearance from snap-risk junctions
- Overpass uses a rotated corridor polygon (~72% of chord half-width, clamped
  15–36 km, with start/end caps) so bowed corridors like Lyons Valley → Sunrise
  Hwy stay inside while urban San Diego / coast stay out. Wide meetup discovery
  / long A→B missing-tile backfills fetch arterial-only 0.5° tiles
  (`tile:a:…`) with concurrency ≤2, disk coverage (not AABB corners), and
  graceful peripheral failure; residential/unclassified stay in the ~2.5 km
  endpoint local buffer only
- Endpoints snap per connected component (minimizing combined snap distance)
  so a nearby disconnected road island can never break routing
- Start/end must snap to the road graph within 30 km or generation aborts
- Route options that overlap >75% with an existing option are deduplicated;
  at most 3 corridor-diverse scenic options are returned

### Determinism
- No randomness anywhere in routing: identical inputs give identical routes,
  which makes tuning, debugging, and regression testing possible

### Name-Free Logic Rule
- Routing decisions use only OSM metadata (highway class, lanes, maxspeed,
  surface, access, geometry). Street names appear only in UI labels —
  except corridor-continuity in `findBestPath`, which may compare OSM
  `name`/`ref` for **equality only** (same label → stay; different short
  named hops → soft switch cost). Never hardcode or prefer a specific
  street name or region.

## External Dependencies

### Critical APIs
- **Google Maps Platform**: Directions, Geocoding, Maps JavaScript API
- **OpenStreetMap Overpass API**: Road geometry and metadata
- **Geolib**: Geographic calculations and utilities

### UI Libraries
- **QRCode.react**: QR code generation

## Development Tips

1. **Debugging Routes**: Enable development mode logging to see detailed route generation process
2. **Tuning**: Adjust multipliers on `CORE_SCENIC_PROFILE` (`graphRouter.ts`); scoring is deterministic so before/after comparisons are meaningful
3. **OSM Data**: Road characteristics come from OSM tags - check `roadSuitability.ts` for filtering logic
4. **Google Maps Integration**: Directions API results include full route geometry and metadata
5. **Offline testing**: Use the Lyons Valley fixture and `syntheticOsm.ts` to test routing without network access
6. **Live engine demo (no Google key needed)**: `npx tsx scripts/demoGraphRoute.ts out.svg` fetches real Overpass data for the Jamul→Descanso corridor, prints the roads each profile chooses, and renders an SVG route map

## Documentation Files

The repository includes extensive documentation:
- `ARCHITECTURE.md` - Detailed system architecture
- `requirements.md` - Original project requirements
- `SCENIC_ROUTING.md` - Scenic routing implementation details
- `ADVANCED_WAYPOINT_SYSTEM.md` - Waypoint system documentation
- `algorithm_improvements.md` - Algorithm improvement notes