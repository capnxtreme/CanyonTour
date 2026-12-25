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
  } 