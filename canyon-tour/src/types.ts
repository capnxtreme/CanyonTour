export interface Coordinates {
    lat: number;
    lon: number;
  }
  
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
     * `avoid=highways`. False when the scenic graph path uses motorway bridge
     * edges; true when the path stays on non-freeway canyon roads.
     */
    avoidHighways?: boolean;
    /**
     * Top named / ref'd roads on this option (display + Avoid-road chips).
     * Labels only — never used for routing decisions.
     */
    prominentRoads?: string[];
  } 