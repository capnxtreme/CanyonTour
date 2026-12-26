import { Coordinates, RouteOption } from '../../types';
import {
  generateScenicRouteOptions,
  materializeOptionPins,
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

/** Shared worker kept alive so deferred pin sessions stay in memory. */
let sharedWorker: Worker | null = null;
/** True when the last successful generate/discover used the shared worker. */
let pinsLiveInWorker = false;
/** In-flight pin computations keyed by option index (dedupe concurrent ensures). */
const inflightPins = new Map<number, Promise<RouteOption>>();

type PendingHandler = {
  onMessage: (msg: RoutingWorkerResponse) => void;
  onError: () => void;
};

const pendingByRequestId = new Map<number, PendingHandler>();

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
 * a deploy). Reports staged progress via `onProgress`. Pin placement is
 * deferred (`deferPins`) so cards + polylines return before Google Maps pins.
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
      deferPins: true,
      onProgress,
    });

  if (!workersAvailable()) {
    pinsLiveInWorker = false;
    return runMain();
  }

  const attempt = await runInWorker(osmData, start, end, dirOpts, onProgress);
  if (attempt.status === 'load_failed') {
    pinsLiveInWorker = false;
    return runMain();
  }
  if (attempt.status === 'error') {
    pinsLiveInWorker = false;
    throw attempt.error;
  }
  pinsLiveInWorker = true;
  return attempt.options;
}

/**
 * Meetup-only drive discovery (blank Destination): regional graph → canyon
 * corridors → breakfast finish or scenic loop. Pins are deferred the same
 * way as A→B scenic routing.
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
      deferPins: true,
      onProgress,
    });

  if (!workersAvailable()) {
    pinsLiveInWorker = false;
    return runMain();
  }

  const attempt = await runDiscoverInWorker(osmData, start, discoverOpts, onProgress);
  if (attempt.status === 'load_failed') {
    pinsLiveInWorker = false;
    return runMain();
  }
  if (attempt.status === 'error') {
    pinsLiveInWorker = false;
    throw attempt.error;
  }
  pinsLiveInWorker = true;
  return attempt.options;
}

function createRoutingWorker(): Worker | null {
  try {
    return new Worker(new URL('./routingWorker.ts', import.meta.url), {
      type: 'module',
    });
  } catch {
    return null;
  }
}

function attachSharedWorkerRouter(worker: Worker): void {
  worker.onmessage = (event: MessageEvent<RoutingWorkerResponse>) => {
    const msg = event.data;
    if (!msg || typeof msg.requestId !== 'number') return;
    pendingByRequestId.get(msg.requestId)?.onMessage(msg);
  };
  worker.onerror = () => {
    const handlers = [...pendingByRequestId.values()];
    pendingByRequestId.clear();
    try {
      worker.terminate();
    } catch {
      /* ignore */
    }
    if (sharedWorker === worker) sharedWorker = null;
    pinsLiveInWorker = false;
    for (const handler of handlers) {
      handler.onError();
    }
  };
}

function getSharedWorker(): Worker | null {
  if (sharedWorker) return sharedWorker;
  sharedWorker = createRoutingWorker();
  if (sharedWorker) {
    attachSharedWorkerRouter(sharedWorker);
  }
  return sharedWorker;
}

/** Drop the retained pin session (new search / Start over). */
export function clearRoutingPinSession(): void {
  inflightPins.clear();
  if (sharedWorker && pinsLiveInWorker) {
    const requestId = nextRequestId++;
    const request: RoutingWorkerRequest = { type: 'clearSession', requestId };
    // Fire-and-forget; no need to await cleared ack for UI reset.
    sharedWorker.postMessage(request);
  }
  pinsLiveInWorker = false;
}

function postWorkerRequest(
  worker: Worker,
  request: RoutingWorkerRequest,
  handlers: PendingHandler
): void {
  pendingByRequestId.set(request.requestId, handlers);
  worker.postMessage(request);
}

function clearPending(requestId: number): void {
  pendingByRequestId.delete(requestId);
}

async function runInWorker(
  osmData: { elements: any[] },
  start: Coordinates,
  end: Coordinates,
  dirOpts: ScenicRoutingOptions,
  onProgress?: (stage: ScenicRoutingProgressStage) => void
): Promise<WorkerAttemptResult> {
  const requestId = nextRequestId++;
  const worker = getSharedWorker();
  if (!worker) {
    return { status: 'load_failed' };
  }

  inflightPins.clear();

  return new Promise<WorkerAttemptResult>(resolve => {
    postWorkerRequest(
      worker,
      {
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
      },
      {
        onMessage: msg => {
          if (msg.type === 'progress') {
            onProgress?.(msg.stage as ScenicRoutingProgressStage);
            return;
          }
          if (msg.type === 'result') {
            clearPending(requestId);
            resolve({ status: 'ok', options: msg.options });
            return;
          }
          if (msg.type === 'error') {
            clearPending(requestId);
            resolve({ status: 'error', error: new Error(msg.message) });
          }
        },
        onError: () => {
          clearPending(requestId);
          resolve({ status: 'load_failed' });
        },
      }
    );
  });
}

async function runDiscoverInWorker(
  osmData: { elements: any[] },
  start: Coordinates,
  discoverOpts: DriveDiscoveryOptions,
  onProgress?: (stage: DiscoveryProgressStage) => void
): Promise<WorkerAttemptResult> {
  const requestId = nextRequestId++;
  const worker = getSharedWorker();
  if (!worker) {
    return { status: 'load_failed' };
  }

  inflightPins.clear();

  return new Promise<WorkerAttemptResult>(resolve => {
    postWorkerRequest(
      worker,
      {
        type: 'discover',
        requestId,
        osmData,
        start,
        driveLength: discoverOpts.driveLength,
        finishMode: discoverOpts.finishMode,
        avoidRoads: discoverOpts.avoidRoads,
        originName: discoverOpts.originName,
      },
      {
        onMessage: msg => {
          if (msg.type === 'progress') {
            onProgress?.(msg.stage as DiscoveryProgressStage);
            return;
          }
          if (msg.type === 'result') {
            clearPending(requestId);
            resolve({ status: 'ok', options: msg.options });
            return;
          }
          if (msg.type === 'error') {
            clearPending(requestId);
            resolve({ status: 'error', error: new Error(msg.message) });
          }
        },
        onError: () => {
          clearPending(requestId);
          resolve({ status: 'load_failed' });
        },
      }
    );
  });
}

/**
 * Ensure Google Maps pins (and optional 2-leg links) exist for a route option.
 * Uses the retained worker session when available, otherwise the main-thread
 * pin session. Cached once `pinsStatus === 'ready'`. Concurrent calls for the
 * same option share one in-flight promise.
 */
export async function ensureRoutePins(
  option: RouteOption,
  opts: {
    onProgress?: (stage: ScenicRoutingProgressStage) => void;
    enrichDirections?: boolean;
  } = {}
): Promise<RouteOption> {
  if (option.pinsStatus !== 'pending' || option.pinOptionIndex === undefined) {
    return option.pinsStatus ? option : { ...option, pinsStatus: 'ready' };
  }

  const index = option.pinOptionIndex;
  const existing = inflightPins.get(index);
  if (existing) return existing;

  const promise = (async () => {
    opts.onProgress?.('Locking Google Maps pins…');
    let withPins: RouteOption;

    if (pinsLiveInWorker && sharedWorker) {
      withPins = await computePinsInWorker(option, sharedWorker);
    } else {
      withPins = materializeOptionPins(option);
    }

    if (opts.enrichDirections !== false) {
      withPins = await enrichOneWithDirections(withPins);
    }
    return withPins;
  })();

  inflightPins.set(index, promise);
  try {
    return await promise;
  } finally {
    inflightPins.delete(index);
  }
}

async function computePinsInWorker(
  option: RouteOption,
  worker: Worker
): Promise<RouteOption> {
  const requestId = nextRequestId++;
  const optionIndex = option.pinOptionIndex!;

  return new Promise<RouteOption>((resolve, reject) => {
    postWorkerRequest(
      worker,
      {
        type: 'computePins',
        requestId,
        optionIndex,
      },
      {
        onMessage: msg => {
          if (msg.type === 'pins') {
            clearPending(requestId);
            resolve({
              ...option,
              waypoints: msg.waypoints,
              googleMapsLegs: msg.googleMapsLegs,
              pinsStatus: 'ready',
            });
            return;
          }
          if (msg.type === 'error') {
            clearPending(requestId);
            reject(new Error(msg.message));
          }
        },
        onError: () => {
          clearPending(requestId);
          resolve(materializeOptionPins(option));
        },
      }
    );
  });
}

/** Test helper: drop the shared worker + pin session between cases. */
export function __resetRoutingSessionForTests(): void {
  inflightPins.clear();
  pendingByRequestId.clear();
  if (sharedWorker) {
    try {
      sharedWorker.terminate();
    } catch {
      /* ignore */
    }
    sharedWorker = null;
  }
  pinsLiveInWorker = false;
}

async function enrichOneWithDirections(option: RouteOption): Promise<RouteOption> {
  const hasGoogle =
    typeof window !== 'undefined' &&
    !!(window as unknown as { google?: { maps?: { DirectionsService?: unknown } } }).google?.maps
      ?.DirectionsService;

  if (!hasGoogle) return option;

  const origin = option.start;
  const destination = option.end;
  if (!origin || !destination) return option;

  const waypointCoords = option.waypoints
    .filter(wp => wp.coordinates)
    .map(wp => wp.coordinates!);
  const directions = await getDirections(origin, destination, waypointCoords, {
    avoidHighways: option.avoidHighways !== false,
  });
  if (!directions) return option;

  return {
    ...option,
    directions,
    routeAnalysis: analyzeRouteForOutAndBack(directions),
    continuityScore: calculateRouteContinuity(directions),
    distance:
      directions.routes[0].legs.reduce((sum, leg) => sum + (leg.distance?.value || 0), 0) / 1000,
    duration:
      directions.routes[0].legs.reduce((sum, leg) => sum + (leg.duration?.value || 0), 0) / 60,
  };
}
