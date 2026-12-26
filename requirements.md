# CanyonRun App Requirements

## Overview
A web application that helps users plan and share scenic canyon drives with friends through QR codes that link to Google Maps navigation with waypoints.

## Core Features
1. Route Planning
   - Select start and end points
   - Add waypoints along the route
   - Preview route on map
   - Save favorite routes

2. Route Sharing
   - Generate QR code for saved routes
   - QR code links to Google Maps with all waypoints
   - Share routes via QR code or direct link

3. User Experience
   - Simple, intuitive interface
   - Mobile-responsive design
   - Quick route creation process

## Technical Requirements

### Frontend
- React.js for UI components
- Map integration (Google Maps API)
- QR code generation library
- Responsive design for mobile use

### Backend
- Node.js/Express server
- MongoDB for storing routes
- RESTful API endpoints

### APIs
- Google Maps API for:
  - Route visualization
  - Navigation links
  - Geocoding
- Keyless geocoding / autocomplete (no Google key):
  - Nominatim search scoped to the US (`countrycodes=us`)
  - Soft proximity bias via `viewbox` + `bounded=0` from browser geolocation
    or an already-chosen start coordinate (no hardcoded city)
  - Photon (`photon.komoot.io`) merge/fallback for partial POI / business
    names, filtered to `countrycode === US`
- QR code generation

## User Flow
1. User enters start location
2. User adds waypoints along canyon route
3. User previews route on map
4. User saves route
5. System generates QR code
6. Friends scan QR code to open route in Google Maps

## Future Enhancements
- User accounts for saving favorite routes
- Route ratings and reviews
- Estimated drive time calculations
- Points of interest along routes
- Weather integration
- Traffic conditions

## Technical Stack
- Frontend: React 19 + TypeScript + Vite (app in `canyon-tour/`)
- Maps: **Leaflet + OpenStreetMap tiles** as the first-class keyless map;
  Google Maps JS API remains optional when `VITE_GOOGLE_MAPS_API_KEY` is set
  (loaded via a thin script tag in `googleMapsLoader.ts` — no
  `@react-google-maps/api` in the bundle)
- QR Code: qrcode.react
- Styling: Tailwind CSS; Inter / JetBrains Mono via `@fontsource` **Latin-only**
  subsets (no Cyrillic/Greek/Vietnamese/latin-ext `.woff2` in `dist/`)
- Testing: Vitest + Testing Library; retry/debounce suites use fake timers;
  offline real-OSM snapshot regression in `realMapRegression.test.ts`
- Lint: ESLint (flat config)
- CI: GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci`, `lint`, `test`, and `build` on pushes/PRs to `main` (Node 22)

## Branding

- User-facing product name is **CanyonRun** (subtitle: *Twisty Drive Planner*).
  Internal package/folder names may remain `canyon-tour` / CanyonTour.
- Header lockup: open two-shape mark (charcoal angular canyon ridge + solid
  burnt-orange tapering S-curve road) on a transparent background beside the
  bold italic wordmark — no dark rounded badge tile in the chrome.
- Favicon / PWA icons: the same open mark centered on an off-white rounded
  square (`#f8fafc`). Share card `public/og.jpg` (1200×630) uses the light
  horizontal lockup (mark + wordmark + tagline).

## UX / Keyless Mode (Phase 1 polish)

1. **Interactive keyless map**: Leaflet with keyless OpenStreetMap tiles.
   Selected corridor is a bold polyline with numbered waypoint markers +
   Start/End; other options render as clickable ghost polylines. Zoom
   control is top-right so it does not cover the route-title pill.
2. **Autocomplete**: suggestions dropdown anchors under the input (not the
   label). Labels are compact and human-readable (never raw coordinates in
   Google Maps `origin`/`destination`). Multi-location POIs keep a street or
   neighborhood disambiguator (`Bird Rock Coffee Roasters, La Jolla Boulevard,
   San Diego, CA`) so Google resolves the correct branch; simple places stay
   short (`Hooleys, El Cajon, CA`). Selecting a suggestion closes the list and
   blocks re-search until the user edits the text.
3. **Sidebar**: stacked Start/End with swap; primary button is
   **Generate Scenic Routes** when Destination is set, or **Find Canyon
   Drives** when Destination is blank (meetup-only discovery). No duplicate
   Generate button, no dead Avoid highways/tolls checkboxes, no
   non-functional Add Custom Waypoint UI.
3b. **Meetup-only drive discovery (Destination optional)**: leave End blank
   to discover canyon drives from the meetup spot. Compact discovery bar
   under the inputs: drive-length pills (`~1 hr` / `~2 hrs` default /
   `3+ hrs`) and a two-option finish toggle (**Breakfast / Coffee** default
   vs **Scenic loop**). Algorithm is canyons-first, food-second:
   - Regional arterial Overpass fetch around Start (radii ~45 / 75 / 100 km)
     reusing the 0.5° IndexedDB tile cache (same highway filter as corridor
     routing — no wide unclassified/residential bloat). Wide/metro radii use
     **disk** tile coverage (not AABB corners) and fetch missing arterial
     tiles with **concurrency ≤2** plus backoff on 429/504; peripheral tile
     failures continue gracefully. Residential/unclassified stay in a tiny
     local buffer at Start only. Tile cache keys are arterial-tier
     (`tile:a:…`, IDB v3) so slim tiles never collide with older payloads.
     Border-control features (`barrier=border_control`, `amenity=customs`,
     `border_type=nation`) are pulled alongside locals (tags after
     `out skel qt`) so the discovery graph can sever true international
     crossings with **zero extra network hops**. Breakfast POI Overpass
     queries cap/dedupe apex centers (≤6) so 3+ hrs never fans out a giant
     multi-around metro dump.
   - **International-border guard** (general — never street names): discovery
     drops highway ways whose geometry leaves the starting country (compact
     US polygon when Start is in the US), severs the graph only at
     border-control nodes that actually cross out of that country (inland
     Border Patrol checkpoints on US highways stay connected), and rejects
     canyon apexes / path geometry / breakfast POIs outside the starting
     country (`addr:country` + polygon). Drives starting in the US never
     finish in Mexico or Canada.
   - Single outbound scenic Dijkstra (`CORE_SCENIC_PROFILE`) scores canyon
     corridor endpoints in the target distance band by cumulative twistiness,
     sustained rural canyon mileage, and low freeway share; angular sector
     diversity (≥40°) + path overlap &lt;0.45 yields up to 6–9 distinct
     corridors (top 3 shown; **Show 3 more** reveals the next batch without
     re-fetching Overpass).
   - Breakfast finish: one batched Overpass POI query around corridor apexes
     for named `cafe|restaurant|bakery` / `shop=bakery|coffee`, excluding
     fast food and a general mega-chain blocklist; prefer morning/local cues
     (`cuisine`, `opening_hours`, `website`, `addr:*`). Snap each corridor
     to its best nearby spot (or fall back to a scenic overlook label). Route
     Start → destination through the unified scenic pin / 2-leg / GPX /
     Copy Debug path.
   - Scenic loop: Start → canyon apex → different return corridor → Start
     (soft edge-penalty diversity; zero retraces). After
     `stripOutAndBackSpurs`, reject loops that collapse below a drive-length
     floor (`minScenicLoopMeters`: ≈0.55× one-way min band, ≥20 km), lose
     ≥15% of outbound length to spur stripping, or lack meaningful twistiness
     — so a canyon out-and-back never ships as a 4-mile suburban remnant.
     Keyless map preview merges coincident Start/End into a single `LOOP`
     pin when endpoints are within ~50 m.
   - Worker progress (corridor discovery): `Scanning canyon corridors…` →
     `Finding local breakfast spots…` / `Building scenic loops…`. Google
     Maps pin locking is deferred until a route is selected (see 4d).
3c. **Form UX polish**:
   - Collapsed route summary shows **Edit** + **Start over** (clears form,
     results, vias, avoids, and selection back to a blank initial state).
   - Start / Destination inputs show a one-tap **×** clear control; clearing
     Destination immediately clears `end` + `endCoords` so meetup discovery
     pills appear without retyping.
   - Meetup discovery results keep Destination blank and expose
     Breakfast / Coffee vs Scenic loop (and drive-length pills) on the
     collapsed summary so mode switches re-run against cached OSM tiles.
4. **1-click share on every route card**: Open in Google Maps, Copy Link
   (with Copied! feedback), QR toggle, **GPX** (GPX 1.1 full-resolution
   download), and **Copy Debug** (self-contained `#route=CT1....` replay
   URL) — no extra Generate step. No Waze links (deep links cannot carry
   multi-waypoint routes). No per-waypoint checkbox list on cards
   (pins stay on the map; Avoid-road chips + Force via remain the override
   controls). Legacy saved routes that still store `wazeUrl` load cleanly.
4b. **Auto 2-leg Google Maps split**: when a route saturates the 9-pin
   Google Maps cap **and** still has a large remaining unpinned scenic
   stretch (skipped ≥~8 km, or long routes ≥~150 km with twisty gap ≥~22 km
   / skipped ≥~6 km), CanyonTour splits the intended `GraphPath` near 50%
   distance into two legs (up to 9 pins each, ≤18 total). Card UI shows
   **Leg 1 / Leg 2** primary actions plus a secondary “Full route (single
   link)” fallback. Short / clean ≤9-pin corridors (e.g. Hooleys →
   Farmhouse 78) stay a single link with no extra UI. Zero hardcoded roads
   — trigger uses pin coverage + OSM geometry only.
4c. **GPX 1.1 export**: dependency-free `buildRouteGpx` / `downloadRouteGpx`
   emit valid GPX 1.1 with `<metadata>`, Start/End/`<wpt>` pins, and a
   full-resolution `<trk>` of the intended OSM polyline so companion apps
   (TeamNav, Scenic, Gaia, OsmAnd, Rever) get exact geometry with no 9-pin
   limit. Works on live options and `#route=CT1.` debug replays.
4d. **Lazy Google Maps pin placement**: `pathToWaypoints` /
   `buildGoogleMapsLegsForPath` are **not** on the critical path for the
   initial 3 route cards. Generation returns polylines, distances, scores,
   and road highlights immediately (`deferPins`); the routing worker (or
   main-thread fallback) retains the latest road graph for on-demand
   `computePins` / `ensureRoutePins`. Selecting a route (including the
   default first card) computes pins in the background and caches them on
   the option. Open / Copy / GPX / Share await in-flight pin placement and
   show a brief “Preparing Google Maps pins…” state — never open a pin-less
   Maps URL. Pin algorithm itself stays identical to main (`pinPlacement.ts`,
   divergence apex fix, 2-leg split). Unit tests that call
   `generateScenicRouteOptions` directly keep eager pins by default.
5. **US miles by default** on cards/map overlays (`57.1 mi · 1h 36m`), with
   singular/plural waypoint copy.
6. **Road-name dedupe for titles/descriptions**: normalize equivalent OSM
   designations (`Route 79` / `CA 79` / `CA-79` / `State Route 79`) so cards
   never show redundant pairs.

## Copy Debug / Instant Route Replay

Self-contained troubleshooting for when Google Maps diverges from CanyonTour's
intended OSM path. A Google Maps share URL only carries origin, destination,
and 5–9 waypoints — it cannot show the intended polyline, pin reasons, or
build metadata.

1. **Compact versioned encoding (`canyon-tour/src/utils/routeDebugEncoding.ts`)**:
   - Google Encoded Polyline encode/decode (precision 1e5, pure TypeScript).
   - Payload `v: 1` with short git `sha` (Vite `define` → `__APP_GIT_SHA__`,
     fallback `'dev'`), origin/destination names + coords, option summary
     (title, km/mi, twistiness, freeway %, `avoidHighways`), Douglas-Peucker
     simplified (~20 m) intended OSM polyline, ordered pins with optional
     `pinReason` / road name, prominent roads, active avoids / force-via stops,
     and reconstructible Google Maps avoid flags (not the full Maps URL — keep
     the hash under ~6 KB).
   - Token: `CT1.<base64url(JSON)>`. Helpers: `encodeRouteDebugPayload`,
     `decodeRouteDebugPayload`, `buildDebugShareUrl`, `parseDebugFromUrlHash`
     (supports `#route=CT1....` or a raw pasted token).
2. **Copy Debug on every route card**: copies
   `<origin><pathname>#route=CT1....` with brief "Copied!" feedback. Existing
   Google Maps Open / Copy Link / QR actions stay unchanged (readable place
   names in Maps URLs).
3. **Zero-Overpass hash replay**: on load / `hashchange` with `#route=CT1....`,
   decode and render Start/End, intended polyline, numbered pins with
   `#index · reason · road` tooltips, road chips, and Maps link — no Overpass
   fetch. Banner: `Viewing shared debug route (build <sha>)` + **Recalculate
   live** (clears hash, runs a fresh live search). Malformed hashes show a
   non-crashing error notice.
4. **Pin reasons**: `SuggestedWaypoint.pinReason` is set by
   `pinPlacement.ts` (`divergence`, `canyon-lock`, `far-entrance`,
   `unique-corridor`, `densify`, `force-via`, `fallback`) — optional so older
   callers/tests stay compatible.

## UX Phase 3 — Mobile layout + manual road overrides

1. **Mobile-first layout (`<768px`)**: compact header + Start/End at top
   (collapses to a summary chip `Hooleys → Farmhouse 78 · Edit` once routes
   load); interactive map directly below (~40–45vh) with zoom top-right and
   no overlapping pills; route cards scroll underneath with thumb-friendly
   Open / Copy / QR actions. Desktop keeps the split sidebar + full-height map.
2. **Avoid road (`avoidRoads: string[]`)**: selected route card shows top
   ~4–5 named roads as avoid chips; active avoids appear above options as
   removable chips + Clear all. Matching OSM `name`/`ref` edges get a ~100×
   soft cost penalty (detour when possible; still routable if unavoidable).
   Re-routing reuses the cached OSM corridor (in-memory / IndexedDB) — no
   re-download. Soft-banned frontages that force a motorway bridge flip
   `avoid=highways` off for that option.
3. **Force via (`viaLocations`)**: “+ Add stop / via” under End reuses
   LocationAutocomplete (US + proximity bias). With 1+ vias, scenic routing
   runs Start → Via… → End (concatenated legs, no retracing) and emits
   protected via pins in the Google Maps Universal URL.
4. **Leaner Options 2–3 pins**: protected canyon / unique-corridor locks use
   ≥~4.5 km separation so alternatives land ~5–7 pins (not a packed 9) while
   still locking Lyons Valley, Sunrise, Dehesa/Japatul, and Banner Grade /
   east-to-west Wynola — without Steele Canyon / west-Wynola U-turns.

## Scenic Routing & Google Maps Share Links (current)

Gold-standard San Diego corridor used for tuning: Hooley's Public House
(Jamacha Rd) → Lyons Valley Rd → Japatul Valley Rd → Sunrise Hwy (S1) or
CA-79 → Julian → CA-78 → Wynola Rd.

Requirements that drive the graph router and share-URL pins:
1. **Paved-only / no-dirt / no-restricted**: hard-exclude from the road graph
   (OSM metadata only — never street names):
   - unpaved / non-paved `surface` values (dirt, gravel, compacted, cobblestone, …)
   - any `tracktype` tag (USFS / forest-road style, even when surface=asphalt)
   - USFS / National Forest road refs matching `/^(FR|FS|NF|NFSR)\b/i` (e.g.
     `FR 13S03`) and `forest_road=yes` — narrow single-lane backcountry roads
   - `highway=track` and non-public `access` / `motor_vehicle` (private, forestry,
     permit, destination, …)
   - roads with `<2` lanes (freeway classes exempt for ramps)
   Rough `smoothness` (`intermediate` mild; `bad` and worse strong) is a **cost
   penalty**, not a hard exclude (`impassable` is excluded). Untagged
   `unclassified` roads without `lanes≥2` (and without `lane_markings=yes`)
   get a **heavy scenic cost penalty** so they cannot outrank real 2-lane
   secondary/tertiary canyons.
2. **Prefer canyon classes**: secondary / tertiary / unclassified with high
   geometry-derived twistiness; 2-lane and 45–65 mph get soft cost discounts.
   Motorways stay in the graph with a calibrated scenic cost so a **short**
   freeway bridge between two canyon corridors can beat a rough frontage, while
   a long I-8 / CA-94 run still loses to Lyons Valley–class secondaries.
2b. **Physically true twistiness (°/km)**: curvature is total absolute heading
   change per kilometre using local-tangent bearings (cos(lat)-scaled longitude),
   ignoring sub-threshold jitter (`<~2.5°`) and vertices closer than ~18 m so
   OSM node-density / collinear densification cannot inflate scores. Map
   `degreesPerKm` onto the existing **0–8** scale (straight ~0–15°/km → ~0.0–0.4;
   suburban ~30–60°/km → ~0.8–1.4; flowing canyon ~100–180°/km → ~2.0–3.5;
   technical switchbacks ~250–500+°/km → ~4.5–8.0). **Do not** apply per-way
   `lengthFactor` / `nodeCountFactor` — OSM routinely splits one canyon into
   many short ways. After graph build, **contiguous same-road chains** (adjacent
   edges sharing normalized OSM `name` or `ref` + compatible highway class
   through unique continuations) re-score on concatenated geometry so junction
   bends between splits are not lost, and apply a **modest sustained-corridor
   bonus** from the chain’s total length (isolated ~300 m streets unboosted;
   5–20+ km corridors up to ~1.25×). Name/ref equality is for chain continuity
   only — never prefer specific street names or regions. Corridor-diversity
   quality bar allows up to ~4 km of new sustained low-twist connector mileage
   (was ~2.5 km) so short canyon-mouth approaches that now correctly score
   below 1.2 do not veto an otherwise high-twist alternate.
3. **Rotated Overpass corridor polygon**: arterials are fetched inside a
   rotated rectangle oriented along the start→end chord (not an axis-aligned
   county-scale bbox). Half-width is a fraction of chord length (clamped
   ~15–36 km) so bowed canyon corridors (Lyons Valley, Sunrise Hwy / Mount
   Laguna connector) stay inside while downtown San Diego / Chula Vista /
   Escondido / coast stay out on the gold-standard Wynola chord. End-caps
   extend past Start (~6 km) and End (~12.5 km) for canyon mouths and
   destination spurs.
3b. **Scoped Overpass fetch (responsive UI)**: inside the corridor polygon,
   query only arterials + links (`motorway|trunk|primary|secondary|tertiary`
   and their `_link` classes) with unpaved/tracktype exclusions — **not**
   `unclassified` across the wide corridor. Fetch `highway=residential` and
   `highway=unclassified` **only** within ~2.5 km of start and end so
   suburban / rural addresses connect without downloading every narrow lane
   in the county. Use slim Overpass output (`out body; >; out skel qt;`), a
   **60s** AbortController per attempt (server `[timeout:45]`), and
   **hedged** multi-mirror requests: start the first ordered mirror immediately;
   if it fails fast (429/5xx/network/empty) or has not returned valid response
   headers within ~18s, race the next mirror in parallel; first non-empty JSON
   wins and slower in-flight mirrors are aborted. Concurrent arterial tiles
   **round-robin** their starting mirror; mirrors that return 429/503/504 or
   network errors enter a **60s cooldown** and are deprioritized (still used
   as last resort if every host is degraded). When **more than 4** regional
   0.5° tiles are missing (long A→B corridors or wide meetup discovery), fetch
   arterial tiles individually with **concurrency ≤2**, at most **2** attempts
   per tile (initial + 1 retry) with exponential backoff on total mirror
   failure, and continue if only peripheral tiles fail.
   Persist an in-memory corridor cache plus IndexedDB (7-day TTL): exact
   corridors, reusable **0.5° geographic tiles** keyed by arterial filter
   tier (`tile:a:…`, complete bbox fills only; **LRU cap 240 tiles** so a
   3+ hr discovery (~24–26 tiles) plus a second region like Denver does not
   thrash), endpoint local buffers, and region AABB coverage so a nearby
   Start→End (e.g. Hooleys→Barona after Hooleys→Wynola) can merge cached
   tiles / a covering region with **0 network calls** (graceful no-op when
   `indexedDB` is unavailable). If every mirror fails, the UI must show a
   clear error (not spin forever).
3c. **Non-blocking route generation**: `buildRoadGraph` + scenic option
   generation run in a Vite module Web Worker when available (main-thread
   fallback in tests/Node, and whenever constructing or loading the worker
   fails — e.g. a stale `routingWorker-<hash>.js` 404 after a deploy so an
   open tab never crashes with `Routing worker failed` / `Discovery worker
   failed`).    The UI reports staged progress for the critical path:
   `Fetching road network…` → `Building road graph…` →
   `Finding canyon routes…` (polylines + cards). `Locking Google Maps
   pins…` runs later via deferred `ensureRoutePins` when a route is
   selected (or when Open / Copy / GPX is clicked before pins finish).
   The worker stays alive across a search session so `computePins` reuses
   the retained graph; a new search replaces the session.
3d. **CORS-simple Overpass POSTs**: browser `fetch` to Overpass mirrors must
   stay a CORS "simple" request (no `OPTIONS` preflight): `POST` with a
   `URLSearchParams({ data: query })` body and **zero** custom headers.
   Setting `User-Agent` (or other non-safelisted headers) forces a preflight
   that Safari often fails with `Preflight response is not successful`.
4. **Google Maps pin budget**: at most **9** intermediate waypoints in the
   share URL. Place pins via **iterative fastest-path divergence anchoring**
   (implemented in `pinPlacement.ts`, orchestrated by
   `graphRouteGenerator.ts`): only add a pin where a travel-time shortest
   path on the OSM graph would skip the scenic corridor (avoiding ambiguous
   junctions). On each skipped stretch, target the **maximum-deviation apex**
   (point farthest from the stretch-endpoint chord / parallel arterial
   shortcut, softly weighted by twistiness) and keep the pin in the stretch
   **interior** (≥~2 km / ~20% inset from peel & re-merge junctions) so
   Google cannot tag-and-U-turn from the shortcut. Applies to single-link and
   2-leg pin placement. Use fewer than 9 — including zero — when Google would
   already stay on-route **and** no substantial twisty canyon corridor needs a
   protected lock.
4b. **Realistic travel-time model for pin divergence**: `findFastestPath`
   estimates Google-like drive time with (a) OSM maxspeed / class defaults
   and (b) a **class-aware twistiness speed factor**: high-curve secondary /
   tertiary / unclassified canyons slow toward ~0.40× free-flow (~20–28 mph
   from a 45 mph tag) while flowing primary / trunk / motorway arterials
   keep a milder floor (~0.75×). This contrast makes PCH / CA-76 / CA-78 /
   Old Hwy 395 peels visible to divergence so Couser / Mulholland / Wynola-
   class canyons get pins. `avoidHighways` skips only limited-access
   `motorway` / `motorway_link` (matching Google Maps) — **not** surface
   `trunk` / `trunk_link` state highways like CA-67 / CA-78.
4c. **Protected canyon corridor locks**: after via / far-entrance / divergence
   (and unique-corridor on Options 2–3), remaining slots may lock high-twist
   sub-runs of secondary/tertiary/unclassified (≥~8 km, length-weighted
   twistiness ≥1.2, **and** per-edge twistiness ≥2.0 so mild suburban
   secondaries chained onto a canyon never absorb slots). Junction-cleared
   (≥200 m) **protected** anchors (~1 per 15 km), longest-first, hard-capped
   (≤3 on Option 1, ≤2 on Options 2–3). Same contiguous run never stacks a
   canyon-lock on top of unique-corridor / divergence. Pins are never placed
   within ~4 km of Start (or ~2 km when the skipped stretch is ≥~3.5 km) or
   ~1.5 km of End. `pruneRedundantPins` never drops these locks (still
   respects the 9-pin cap and ≥1.6 km pin separation).
5. **Universal share URLs**: emit official Google Maps Directions Universal
   URLs (`https://www.google.com/maps/dir/?api=1&origin=…&destination=…&waypoints=…&travelmode=driving`).
   `avoid=highways` is **conditional per option**: when the scenic `GraphPath`
   uses zero `motorway` / `motorway_link` edges, **or** only a trivial freeway
   hop (<4% of path length **and** <5 km), keep `avoid=highways` (and the
   matching pin-divergence mode) so pins fight non-freeway shortcuts (CA-94 /
   CA-78 skipping Lyons or Wynola) instead of burning the 9-pin budget keeping
   Google off I-5/I-15. When the path relies on a substantial motorway /
   freeway leg, omit `avoid=highways` and run divergence with freeways open so
   Google can follow that bridge. Toll avoidance still follows the preferences panel.
5a. **Divergence-first pin budget (no pre-lock starvation)**: force-via and
   destination-spur far-entrance lock first; then iterative fastest-path
   divergence owns nearly the full 9-pin budget (only holding back already-
   placed via/spur slots plus at most one unique-corridor slot on Options
   2–3). Canyon locks never reserve a large pre-budget that leaves a
   200+ km route with a single divergence pin. Divergence ranks skipped
   stretches by twistiness-weighted length (quadratic twist boost; high-twist
   primary counts as canyon-class). On long routes (≥~120 km) min pin
   separation widens near the cap. After canyon/unique locks, a gap-refill
   pass may evict a weaker canyon lock when a ≥~25 km weighted skipped
   stretch remains — so an 80+ km unpinned loop (CA-79–class) always beats
   packed short suburban peels.
5b. **Unified scenic options (not personality profiles)**: one core scenic
   cost profile generates Option 1. Up to two more corridor-diverse options
   (`corridorDiversity.ts`) are produced by soft-penalizing *interior*
   edges of earlier winners (never approach edges within ~4 km of start/end,
   never destination-spur edges), including full-interior, half-corridor,
   and major-segment penalties so both partial swaps (same first leg,
   different second) and full canyon swaps can surface. Diversity search
   also soft-penalizes avoid=highways fastest arterials and unused
   mild/low-twist connectors (name-free) so alternatives do not collapse to
   Route-67-style shortcuts or Alpine suburban peels. When a diversity pass
   is rejected **only** because overlap with an accepted option exceeds 75%
   (penalty too weak to leave a sticky high-scoring half/segment), the same
   edge mask is retried at escalating absolute multipliers (`4.5×`, then
   `6.0×`). Escalation stops immediately if a stronger multiplier fails the
   scenic quality bar — never force a low-scenic highway just to fill a
   third slot. Option 1's routing is never retuned. Candidates are ranked
   to prefer partial corridor swaps, then kept at ≤3 options with ≤75%
   edge-length overlap under the same scenic quality bar. Labels are
   auto-derived from the 2–3 most distinctive OSM `name`/`ref` roads
   (`via A & B`) — never Balanced / Twisty / Direct personality names.
5c. **Anti-suburban zig-zag (continuity + junction friction)**: scenic
   `findBestPath` charges corridor-continuity and junction friction on
   expansion while still settling each node once (avoids undirected
   retraces). Hopping from one named/ref road onto a differently named
   **short** segment accrues a moderate soft cost (full below ~800 m
   next-edge, tapering to zero by ~2 km; further scaled down on high-twist
   edges so canyon approaches stay reachable for diversity). Short edges
   into high-degree junctions also accrue intersection-density friction
   (stronger on ≤35 mph / low-twist collectors). Spur-join paths that
   re-walk the same undirected segments are cleaned by
   `stripRepeatedUndirectedEdges` so quality filtering does not collapse
   multi-option corridors. No hardcoded street names or regions — only OSM
   label equality for continuity, plus geometry / degree / class / maxspeed
   / twistiness. Goal: long drives stay on flowing arterials and real
   canyons instead of chaining El Mirlo–class suburban peels that starve
   the 9-pin budget, while Bird Rock–class corridors still surface 2–3
   distinct canyon options.
5d. **Start-endpoint pin clearance**: default ~4 km from Start (Google
   handles approach; avoids U-turn pins on short spurs). When a skipped
   scenic stretch is itself ≥~3.5 km, divergence may pin down to ~2 km from
   Start — direction-aware `stripOutAndBackSpurs` already removes U-turn
   stubs. Prefer letting anti-suburban costs keep the scenic path on the
   flowing arterial so no start pin is needed.
6. **Corridor completion (name-free)**: when the destination sits on a long
   twisty spur, approach via its far primary junction (so local cross-streets
   cannot cut the corridor short). Likewise complete long high-twist secondary
   canyons from their **start-facing** primary/trunk mouth: grow the connected
   scenic corridor by graph distance (not an asymmetric lat/lon box) and pick
   the primary junction with the minimum projection onto the start→end travel
   vector, only when that mouth adds contiguous coverage without out-and-back
   retracing. Logic must be direction-agnostic (west→east, east→west,
   south→north, etc.). Pin divergence stays tight (up to 9 pins) with an
   extra canyon-coverage pass after the first divergence pin.
6b. **Junction-clearance pins** (`pinPlacement.ts`): waypoints are placed at midpoints of long
   uninterrupted edges with ≥200 m clearance from snap-risk junctions
   (degree≥3 nodes that touch residential / tertiary / unclassified side
   streets) so Google Maps cannot snap onto nearby side streets. Pure primary
   through-junctions do not block placement.
6c. **Backward waypoint pruning**: after divergence + coverage + protected
   canyon locks, iteratively remove **mid-corridor** intermediate pins
   (last→first) when both neighbors are other pins (not route start/end)
   and the fastest `avoid=highways` graph path between those neighbors still
   follows the chosen scenic corridor within the skip tolerance. Outermost
   pins (approach / spur mouths) and **protected** canyon / spur-entrance /
   unique-corridor locks are kept. Retained pins remain a subset of
   junction-cleared placements (≥200 m). Name-free: topology and OSM
   metadata only.
6d. **Destination-spur far-entrance lock**: when the scenic path approaches
   a destination spur via its far junction (`entranceNodeId`), place a
   junction-cleared (≥200 m) pin on the through-road approach just before
   that entrance (or, failing that, on the first ~25–28% of the spur past the
   entrance — never the destination / exit half). Mark it `spur_entrance`
   protected so pruning **and** protected canyon locks cannot drop or crowd
   it out — this lock runs **before** canyon locks and may displace a canyon
   lock under the 9-pin cap. A mid-spur canyon pin within a few km of the
   entrance does **not** count as the entrance lock (that still allows a
   near-side / west-side U-turn, e.g. Wynola). Same rule applies when the
   destination sits slightly past the spur end on a primary (Farmhouse 78
   past Wynola on CA-79). When the spur itself is twisty and ≥~5 km and
   spare pins remain (or a faster parallel skips the spur), also place a
   mid-spur coverage pin so Google drives the scenic final leg (Wynola)
   instead of peeling onto the parallel primary.
6e. **Unique-corridor lock for alternative options**: Options 2+ compare
   edge IDs against earlier kept paths and find the longest contiguous
   unique corridor stretch (≥3 km of secondary/tertiary/unclassified/primary).
   Place a junction-cleared (≥200 m) protected pin near that stretch's
   midpoint; if the unique stretch exceeds 20 km, lock ~33% and ~67%; if it
   exceeds ~80 km, lock ~25% / ~50% / ~75% so a far CA-79–class third is not
   bare. Never stack a canyon-lock on the same contiguous unique run.
   Name-free: edge-set comparison only. These pins are protected from
   backward pruning.
6f. **Large-gap coverage (twistiness-weighted)**: after divergence / unique /
   canyon locks, if any consecutive pin gap (including start→first and
   last→end) has raw length ≥~23 km **or** a high twistiness-weighted score,
   place a coverage pin on the twistiest canyon-class sub-run inside the gap
   even when local fastest already agrees. Spare pins prefer Couser /
   Mulholland / West-Potrero–class holes (~21–41 km) over straight arterials.
   A unique-corridor pin at the *end* of a long canyon-class run must not
   blank the whole run (mid-run holes stay eligible ≥~9 km from that pin).
   Long twisty canyons (Lyons Valley–class) keep **2–3 well-spaced** pins;
   non-via pins on the same contiguous high-twist run widen to ≥~9 km apart
   when other large twisty gaps still exist (never cap same-run pins to 1),
   and same-run rebalance **never** drops a pin whose removal would open a
   skipped scenic stretch ≥~5 km (Highland Valley load-bearing guard).
6g. **Final global pin reallocation**: after prune, score every consecutive
   anchor interval by
   `max(skippedScenicMeters, twistyGapMeters × 0.45)`. While a worst gap
   remains large (skipped ≥~4 km or twisty gap ≥~18 km), either (a) place a
   junction-safe pin when spare slots remain (<9), or (b) at 9/9 **swap**
   the weakest evictable pin (`divergence` / `unique-corridor` / `canyon-lock`
   — never `force-via` / `far-entrance`) when
   `bestGap.score > removalCost × 1.35`. Bounded (≤10 iterations) with
   hysteresis so allocation converges without oscillation. Fixes Couser /
   Mulholland skips that OSM already detected but rigid pass order starved,
   and West-Potrero–class 40 km holes where local fastest agreed.
7. **No retracing / contiguous routes**: Dijkstra never revisits a node within
   a single search. Across concatenated corridor-completion legs, out-and-back
   spurs are stripped using *travelled* direction from `nodeIds` (not stored
   OSM `from`/`to` — undirected edges reused opposite their OSM orientation
   must still collapse). Destination-spur approaches near-hard-ban spur edges
   so they cannot enter the entrance across a stub the finish leg reverses.
   Stripping runs on Option 1 and every alternate before retrace / scenic-
   quality / corridor-diversity filters. Canyon-mouth completion is abandoned
   if it would still backtrack — prefer a contiguous mid-corridor entry over
   tagging a mouth that forces a spur. Mild residential parallels off a
   primary are cost-penalized.
8. **Offline-safe tests**: router scoring and waypoint placement covered by
   synthetic / fixture tests in CI (no live Overpass or Google required).

## Development Phases
1. Basic route planning and map integration
2. QR code generation and sharing
3. Route storage and management
4. User accounts and favorites
5. Additional features and polish 