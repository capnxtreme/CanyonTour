/// <reference lib="webworker" />
/**
 * Vite module worker: runs graph build + scenic option generation (and
 * meetup-only drive discovery) off the UI thread. Google Directions stay on
 * the main thread (window.google).
 */
import { generateScenicRouteOptions } from './graphRouteGenerator';
import {
  generateDiscoveredDriveOptions,
  type DriveLengthPreset,
  type DiscoveryFinishMode,
  type DiscoveryProgressStage,
} from './driveDiscovery';
import type { Coordinates, RouteOption } from '../../types';
import type { ScenicRoutingProgressStage, ViaLocation } from './graphRouteGenerator';

export type RoutingWorkerGenerateRequest = {
  type: 'generate';
  requestId: number;
  osmData: { elements: unknown[] };
  start: Coordinates;
  end: Coordinates;
  avoidHighways?: boolean;
  avoidTolls?: boolean;
  avoidRoads?: string[];
  viaLocations?: ViaLocation[];
  originName?: string;
  destinationName?: string;
};

export type RoutingWorkerDiscoverRequest = {
  type: 'discover';
  requestId: number;
  osmData: { elements: unknown[] };
  start: Coordinates;
  driveLength?: DriveLengthPreset;
  finishMode?: DiscoveryFinishMode;
  avoidRoads?: string[];
  originName?: string;
};

export type RoutingWorkerRequest = RoutingWorkerGenerateRequest | RoutingWorkerDiscoverRequest;

export type RoutingWorkerProgress = {
  type: 'progress';
  requestId: number;
  stage: ScenicRoutingProgressStage | DiscoveryProgressStage;
};

export type RoutingWorkerResult = {
  type: 'result';
  requestId: number;
  options: RouteOption[];
};

export type RoutingWorkerError = {
  type: 'error';
  requestId: number;
  message: string;
};

export type RoutingWorkerResponse =
  | RoutingWorkerProgress
  | RoutingWorkerResult
  | RoutingWorkerError;

const ctx: DedicatedWorkerGlobalScope = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = async (event: MessageEvent<RoutingWorkerRequest>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'discover') {
    const {
      requestId,
      osmData,
      start,
      driveLength,
      finishMode,
      avoidRoads,
      originName,
    } = msg;

    try {
      const options = await generateDiscoveredDriveOptions(
        osmData as { elements: any[] },
        start,
        {
          driveLength,
          finishMode,
          avoidRoads,
          originName,
          onProgress: stage => {
            const progress: RoutingWorkerProgress = { type: 'progress', requestId, stage };
            ctx.postMessage(progress);
          },
        }
      );
      const result: RoutingWorkerResult = { type: 'result', requestId, options };
      ctx.postMessage(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const err: RoutingWorkerError = { type: 'error', requestId, message };
      ctx.postMessage(err);
    }
    return;
  }

  if (msg.type !== 'generate') return;

  const {
    requestId,
    osmData,
    start,
    end,
    avoidHighways,
    avoidTolls,
    avoidRoads,
    viaLocations,
    originName,
    destinationName,
  } = msg;

  try {
    const options = await generateScenicRouteOptions(
      osmData as { elements: any[] },
      start,
      end,
      {
        avoidHighways,
        avoidTolls,
        avoidRoads,
        viaLocations,
        originName,
        destinationName,
        skipDirections: true,
        onProgress: stage => {
          const progress: RoutingWorkerProgress = { type: 'progress', requestId, stage };
          ctx.postMessage(progress);
        },
      }
    );
    const result: RoutingWorkerResult = { type: 'result', requestId, options };
    ctx.postMessage(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const err: RoutingWorkerError = { type: 'error', requestId, message };
    ctx.postMessage(err);
  }
};
