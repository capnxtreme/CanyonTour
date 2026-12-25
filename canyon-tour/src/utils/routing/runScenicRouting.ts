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

/**
 * Runs scenic route generation off the UI thread when Workers are available,
 * falling back to the main thread in Vitest / Node. Reports staged progress
 * via `onProgress`. When Google Maps is loaded on the main thread, enriches
 * worker results with live Directions.
 */
export async function runScenicRouting(
  osmData: { elements: any[] },
  start: Coordinates,
  end: Coordinates,
  options: ScenicRoutingOptions = {}
): Promise<RouteOption[]> {
  const { onProgress, ...dirOpts } = options;

  if (!workersAvailable()) {
    return generateScenicRouteOptions(osmData, start, end, {
      ...dirOpts,
      onProgress,
    });
  }

  const workerOptions = await runInWorker(osmData, start, end, dirOpts, onProgress);
  return enrichWithDirections(workerOptions, dirOpts);
}

/**
 * Meetup-only drive discovery (blank Destination): regional graph → canyon
 * corridors → breakfast finish or scenic loop. Runs in the routing worker
 * when available.
 */
export async function runDriveDiscovery(
  osmData: { elements: any[] },
  start: Coordinates,
  options: DriveDiscoveryOptions = {}
): Promise<RouteOption[]> {
  const { onProgress, ...discoverOpts } = options;

  if (!workersAvailable()) {
    return generateDiscoveredDriveOptions(osmData, start, {
      ...discoverOpts,
      onProgress,
    });
  }

  const workerOptions = await runDiscoverInWorker(osmData, start, discoverOpts, onProgress);
  return enrichWithDirections(workerOptions, {});
}

async function runInWorker(
  osmData: { elements: any[] },
  start: Coordinates,
  end: Coordinates,
  dirOpts: ScenicRoutingOptions,
  onProgress?: (stage: ScenicRoutingProgressStage) => void
): Promise<RouteOption[]> {
  const requestId = nextRequestId++;
  const worker = new Worker(new URL('./routingWorker.ts', import.meta.url), {
    type: 'module',
  });

  return new Promise<RouteOption[]>((resolve, reject) => {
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
        resolve(msg.options);
        return;
      }
      if (msg.type === 'error') {
        cleanup();
        reject(new Error(msg.message));
      }
    };

    worker.onerror = event => {
      cleanup();
      reject(event.error ?? new Error(event.message || 'Routing worker failed'));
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
): Promise<RouteOption[]> {
  const requestId = nextRequestId++;
  const worker = new Worker(new URL('./routingWorker.ts', import.meta.url), {
    type: 'module',
  });

  return new Promise<RouteOption[]>((resolve, reject) => {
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
        resolve(msg.options);
        return;
      }
      if (msg.type === 'error') {
        cleanup();
        reject(new Error(msg.message));
      }
    };

    worker.onerror = event => {
      cleanup();
      reject(event.error ?? new Error(event.message || 'Discovery worker failed'));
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
