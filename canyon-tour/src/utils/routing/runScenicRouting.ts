import { Coordinates, RouteOption } from '../../types';
import {
  generateScenicRouteOptions,
  ScenicRoutingOptions,
  ScenicRoutingProgressStage,
} from './graphRouteGenerator';
import {
  generateDiscoveredDriveOptions,
  type DriveDiscoveryOptions,
  type DiscoveryProgressStage,
} from './driveDiscovery';
import { getDirections } from '../../services/googleMapsService';
import { analyzeRouteForOutAndBack, calculateRouteContinuity } from './routeAnalysis';
import type {
  RoutingWorkerRequest,
  RoutingWorkerResponse,
} from './routingWorker';

let nextRequestId = 1;

function workersAvailable(): boolean {
  return typeof Worker !== 'undefined';
}

type WorkerAttemptResult =
  | { status: 'ok'; options: RouteOption[] }
  | { status: 'load_failed' }
  | { status: 'error'; error: Error };

/**
 * Runs scenic route generation off the UI thread when Workers are available,
 * falling back to the main thread in Vitest / Node, and whenever constructing
 * or loading the worker fails (e.g. stale `routingWorker-<hash>.js` 404 after
 * a deploy). Reports staged progress via `onProgress`. When Google Maps is
 * loaded on the main thread, enriches worker results with live Directions.
 */
export async function runScenicRouting(
  osmData: { elements: any[] },
  start: Coordinates,
  end: Coordinates,
  options: ScenicRoutingOptions = {}
): Promise<RouteOption[]> {
  const { onProgress, ...dirOpts } = options;
  const runMain = () =>
    generateScenicRouteOptions(osmData, start, end, {
      ...dirOpts,
      onProgress,
    });

  if (!workersAvailable()) {
    return runMain();
  }

  const attempt = await runInWorker(osmData, start, end, dirOpts, onProgress);
  if (attempt.status === 'load_failed') {
    return runMain();
  }
  if (attempt.status === 'error') {
    throw attempt.error;
  }
  return enrichWithDirections(attempt.options, dirOpts);
}

/**
 * Meetup-only drive discovery (blank Destination): regional graph → canyon
 * corridors → breakfast finish or scenic loop. Runs in the routing worker
 * when available; falls back to the main thread if the worker fails to load.
 */
export async function runDriveDiscovery(
  osmData: { elements: any[] },
  start: Coordinates,
  options: DriveDiscoveryOptions = {}
): Promise<RouteOption[]> {
  const { onProgress, ...discoverOpts } = options;
  const runMain = () =>
    generateDiscoveredDriveOptions(osmData, start, {
      ...discoverOpts,
      onProgress,
    });

  if (!workersAvailable()) {
    return runMain();
  }

  const attempt = await runDiscoverInWorker(osmData, start, discoverOpts, onProgress);
  if (attempt.status === 'load_failed') {
    return runMain();
  }
  if (attempt.status === 'error') {
    throw attempt.error;
  }
  return enrichWithDirections(attempt.options, {});
}

function createRoutingWorker(): Worker | null {
  try {
    return new Worker(new URL('./routingWorker.ts', import.meta.url), {
      type: 'module',
    });
  } catch {
    // Constructor can throw if module workers are unsupported or the URL is invalid.
    return null;
  }
}

async function runInWorker(
  osmData: { elements: any[] },
  start: Coordinates,
  end: Coordinates,
  dirOpts: ScenicRoutingOptions,
  onProgress?: (stage: ScenicRoutingProgressStage) => void
): Promise<WorkerAttemptResult> {
  const requestId = nextRequestId++;
  const worker = createRoutingWorker();
  if (!worker) {
    return { status: 'load_failed' };
  }

  return new Promise<WorkerAttemptResult>(resolve => {
    const cleanup = () => {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    };

    worker.onmessage = (event: MessageEvent<RoutingWorkerResponse>) => {
      const msg = event.data;
      if (!msg || msg.requestId !== requestId) return;

      if (msg.type === 'progress') {
        onProgress?.(msg.stage as ScenicRoutingProgressStage);
        return;
      }
      if (msg.type === 'result') {
        cleanup();
        resolve({ status: 'ok', options: msg.options });
        return;
      }
      if (msg.type === 'error') {
        cleanup();
        resolve({ status: 'error', error: new Error(msg.message) });
      }
    };

    // Script 404 / load failure (stale hashed worker after deploy) fires here.
    worker.onerror = () => {
      cleanup();
      resolve({ status: 'load_failed' });
    };

    const request: RoutingWorkerRequest = {
      type: 'generate',
      requestId,
      osmData,
      start,
      end,
      avoidHighways: dirOpts.avoidHighways,
      avoidTolls: dirOpts.avoidTolls,
      avoidRoads: dirOpts.avoidRoads,
      viaLocations: dirOpts.viaLocations,
      originName: dirOpts.originName,
      destinationName: dirOpts.destinationName,
    };
    worker.postMessage(request);
  });
}

async function runDiscoverInWorker(
  osmData: { elements: any[] },
  start: Coordinates,
  discoverOpts: DriveDiscoveryOptions,
  onProgress?: (stage: DiscoveryProgressStage) => void
): Promise<WorkerAttemptResult> {
  const requestId = nextRequestId++;
  const worker = createRoutingWorker();
  if (!worker) {
    return { status: 'load_failed' };
  }

  return new Promise<WorkerAttemptResult>(resolve => {
    const cleanup = () => {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    };

    worker.onmessage = (event: MessageEvent<RoutingWorkerResponse>) => {
      const msg = event.data;
      if (!msg || msg.requestId !== requestId) return;

      if (msg.type === 'progress') {
        onProgress?.(msg.stage as DiscoveryProgressStage);
        return;
      }
      if (msg.type === 'result') {
        cleanup();
        resolve({ status: 'ok', options: msg.options });
        return;
      }
      if (msg.type === 'error') {
        cleanup();
        resolve({ status: 'error', error: new Error(msg.message) });
      }
    };

    // Script 404 / load failure (stale hashed worker after deploy) fires here.
    worker.onerror = () => {
      cleanup();
      resolve({ status: 'load_failed' });
    };

    const request: RoutingWorkerRequest = {
      type: 'discover',
      requestId,
      osmData,
      start,
      driveLength: discoverOpts.driveLength,
      finishMode: discoverOpts.finishMode,
      avoidRoads: discoverOpts.avoidRoads,
      originName: discoverOpts.originName,
    };
    worker.postMessage(request);
  });
}

async function enrichWithDirections(
  options: RouteOption[],
  dirOpts: { avoidHighways?: boolean; avoidTolls?: boolean }
): Promise<RouteOption[]> {
  const hasGoogle =
    typeof window !== 'undefined' &&
    !!(window as unknown as { google?: { maps?: { DirectionsService?: unknown } } }).google?.maps
      ?.DirectionsService;

  if (!hasGoogle) return options;

  const enriched: RouteOption[] = [];
  for (const option of options) {
    const origin = option.start;
    const destination = option.end;
    if (!origin || !destination) {
      enriched.push(option);
      continue;
    }
    const waypointCoords = option.waypoints
      .filter(wp => wp.coordinates)
      .map(wp => wp.coordinates!);
    const directions = await getDirections(origin, destination, waypointCoords, {
      ...dirOpts,
      avoidHighways: option.avoidHighways !== false,
    });
    if (!directions) {
      enriched.push(option);
      continue;
    }
    enriched.push({
      ...option,
      directions,
      routeAnalysis: analyzeRouteForOutAndBack(directions),
      continuityScore: calculateRouteContinuity(directions),
      distance:
        directions.routes[0].legs.reduce((sum, leg) => sum + (leg.distance?.value || 0), 0) / 1000,
      duration:
        directions.routes[0].legs.reduce((sum, leg) => sum + (leg.duration?.value || 0), 0) / 60,
    });
  }
  return enriched;
}
