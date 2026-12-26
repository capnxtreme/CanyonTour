/**
 * Deferred Google Maps pin session storage.
 *
 * Route generation can return corridor polylines immediately while leaving
 * `pathToWaypoints` / 2-leg split for a later compute. The most recent search
 * keeps its road graph + path contexts here (main thread or routing worker)
 * so selection-time pin locking stays fast; a new search replaces the session.
 */
import type { Coordinates } from '../../types';
import type { RoadGraph } from './roadGraph';
import type { GraphPath, RouteProfile } from './graphRouter';
import { CORE_SCENIC_PROFILE } from './graphRouter';
import type { ScenicSpur } from './scenicSpur';

export interface DeferredPinContext {
  path: GraphPath;
  /** Earlier winners (for unique-corridor alt pins). */
  previousPaths: GraphPath[];
  destinationSpur: ScenicSpur | null;
  viaNodeIds: number[];
  originName: string;
  destinationName: string;
  start: Coordinates;
  end: Coordinates;
}

export interface PinSessionSnapshot {
  generation: number;
  graph: RoadGraph;
  profile: RouteProfile;
  entries: DeferredPinContext[];
}

let session: PinSessionSnapshot | null = null;
let nextGeneration = 1;

/** Start a new deferred-pin session (clears any previous graph/paths). */
export function resetPinSession(
  graph: RoadGraph,
  profile: RouteProfile = CORE_SCENIC_PROFILE
): number {
  const generation = nextGeneration++;
  session = {
    generation,
    graph,
    profile,
    entries: [],
  };
  return generation;
}

/** Register one route option's path for later pin placement. Returns option index. */
export function registerDeferredPinOption(ctx: DeferredPinContext): number {
  if (!session) {
    throw new Error('registerDeferredPinOption called without an active pin session');
  }
  session.entries.push(ctx);
  return session.entries.length - 1;
}

export function getPinSession(): PinSessionSnapshot | null {
  return session;
}

export function getPinSessionGeneration(): number | null {
  return session?.generation ?? null;
}

export function getPinSessionOptionCount(): number {
  return session?.entries.length ?? 0;
}

/** Drop the retained graph so a finished search can free memory. */
export function clearPinSession(): void {
  session = null;
}
