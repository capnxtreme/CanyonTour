export interface Coordinates {
    lat: number;
    lon: number;
  }
  
  /** Why a Google Maps intermediate pin was placed (debug / map tooltips). */
  export type PinPlacementReason =
    | 'divergence'
    | 'canyon-lock'
    | 'far-entrance'
    | 'unique-corridor'
    | 'densify'
    | 'force-via'
    | 'fallback';

  export interface SuggestedWaypoint {
    id: string;
    location: string;
    description: string;
    checked: boolean;
    type: string;
    score?: number;
    coordinates?: { lat: number; lon: number };
    twistiness?: number;
    strategicValue?: number;
    routingPurpose?: 'twisty_routing' | 'elevation_forcing' | 'scenic_bypass' | 'canyon_access';
    /**
     * Why this intermediate pin was emitted (divergence, canyon lock, etc.).
     * Optional so existing callers/tests stay compatible.
     */
    pinReason?: PinPlacementReason;
    roadType?: string;
    elevation?: number;
    elevationChange?: number;
    tags?: { [key: string]: any };
  }
  
  export interface Route {
    start: string;
    end: string;
    waypoints: Waypoint[];
  }
  
  export interface Waypoint {
    id: string;
    location: string;
  }
  
  export interface RoutePreferences {
    avoidHighways: boolean;
    avoidTolls: boolean;
  }
  
  /**
   * One Google Maps Directions leg when a long route is auto-split into 2
   * share URLs (each with up to 9 intermediate pins). Leg 1 ends at the same
   * midpoint coordinate where Leg 2 begins.
   */
  export interface RouteLegLink {
    /** 1-based leg number. */
    legIndex: number;
    /** Short UI label, e.g. `Leg 1`. */
    label: string;
    distanceKm: number;
    distanceMiles: number;
    /** Named road (or highway class) near the handoff midpoint. */
    midpointName: string;
    /** Shared handoff coordinate (Leg 1 destination === Leg 2 origin). */
    midpoint: Coordinates;
    /** Intermediate pins for this leg only (≤9). */
    waypoints: SuggestedWaypoint[];
    avoidHighways: boolean;
    /** Ready-to-open Google Maps Universal Directions URL for this leg. */
    googleMapsUrl: string;
  }

  /** How a meetup-only discovery option finishes (display + share URLs). */
  export type DiscoveryFinishKind = 'breakfast' | 'overlook' | 'scenic_loop' | 'user';

  export interface RouteOption {
    name: string;
    waypoints: SuggestedWaypoint[];
    start?: Coordinates;
    end?: Coordinates;
    distance?: number;
    totalTwistiness?: number;
    /** Share of path length on motorway / motorway_link (0–100). */
    freewayPct?: number;
    strategy?: string;
    description?: string;
    duration?: number;
    directions?: google.maps.DirectionsResult;
    continuityScore?: number;
    routeAnalysis?: any; // Will contain the route analysis data
    /** Full road geometry of the selected graph path (for GPX export / rendering). */
    pathGeometry?: Coordinates[];
    /**
     * Whether this option's Google Maps share URL / pin divergence should use
     * `avoid=highways`. True when the scenic path stays off freeways or only
     * hops a trivial connector (<4% and <5 km). False when the path relies on
     * a substantial motorway / freeway leg.
     */
    avoidHighways?: boolean;
    /**
     * Top named / ref'd roads on this option (display + Avoid-road chips).
     * Labels only — never used for routing decisions.
     */
    prominentRoads?: string[];
    /**
     * When the single-link 9-pin budget is saturated with a large remaining
     * unpinned scenic stretch, two Google Maps legs (up to 18 pins total).
     * Short / clean routes leave this undefined — UI stays a single link.
     */
    googleMapsLegs?: RouteLegLink[];
    /**
     * Readable destination for share URLs / GPX when discovery invents the
     * finish (café name + town, overlook label, or loop meetup). Falls back
     * to the form's End field when omitted.
     */
    destinationName?: string;
    /** Compact card badge, e.g. `☕ Farmhouse 78 · Santa Ysabel`. */
    destinationBadge?: string;
    /** Meetup-only discovery finish kind (omit for classic Start→End). */
    finishKind?: DiscoveryFinishKind;
    /**
     * Google Maps pin readiness. When `pending`, `waypoints` / `googleMapsLegs`
     * are filled later via `ensureRoutePins` (selection-time lazy compute).
     * Omitted or `ready` means pins are already present (eager / cached).
     */
    pinsStatus?: 'pending' | 'ready' | 'error';
    /**
     * Index into the current deferred pin session (worker or main-thread).
     * Only set when pins were deferred at generation time.
     */
    pinOptionIndex?: number;
  } 