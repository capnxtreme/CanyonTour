/// <reference lib="webworker" />
/**
 * Vite module worker: runs graph build + scenic option generation (and
 * meetup-only drive discovery) off the UI thread. Retains the most recent
 * road graph for lazy `computePins` calls. Google Directions stay on the
 * main thread (window.google).
 */
import {
  generateScenicRouteOptions,
  computePinsForOption,
} from './graphRouteGenerator';
import {
  generateDiscoveredDriveOptions,
  type DriveLengthPreset,
  type DiscoveryFinishMode,
  type DiscoveryProgressStage,
} from './driveDiscovery';
import { clearPinSession } from './pinSession';
import type { Coordinates, RouteOption, RouteLegLink, SuggestedWaypoint } from '../../types';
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

export type RoutingWorkerComputePinsRequest = {
  type: 'computePins';
  requestId: number;
  optionIndex: number;
};

export type RoutingWorkerClearRequest = {
  type: 'clearSession';
  requestId: number;
};

export type RoutingWorkerRequest =
  | RoutingWorkerGenerateRequest
  | RoutingWorkerDiscoverRequest
  | RoutingWorkerComputePinsRequest
  | RoutingWorkerClearRequest;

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

export type RoutingWorkerPinsResult = {
  type: 'pins';
  requestId: number;
  optionIndex: number;
  waypoints: SuggestedWaypoint[];
  googleMapsLegs?: RouteLegLink[];
};

export type RoutingWorkerError = {
  type: 'error';
  requestId: number;
  message: string;
};

export type RoutingWorkerCleared = {
  type: 'cleared';
  requestId: number;
};

export type RoutingWorkerResponse =
  | RoutingWorkerProgress
  | RoutingWorkerResult
  | RoutingWorkerPinsResult
  | RoutingWorkerError
  | RoutingWorkerCleared;

const ctx: DedicatedWorkerGlobalScope = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = async (event: MessageEvent<RoutingWorkerRequest>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'clearSession') {
    clearPinSession();
    const cleared: RoutingWorkerCleared = { type: 'cleared', requestId: msg.requestId };
    ctx.postMessage(cleared);
    return;
  }

  if (msg.type === 'computePins') {
    const { requestId, optionIndex } = msg;
    try {
      const computed = computePinsForOption(optionIndex);
      if (!computed) {
        const err: RoutingWorkerError = {
          type: 'error',
          requestId,
          message: `No deferred pin context for option ${optionIndex}`,
        };
        ctx.postMessage(err);
        return;
      }
      const pins: RoutingWorkerPinsResult = {
        type: 'pins',
        requestId,
        optionIndex,
        waypoints: computed.waypoints,
        googleMapsLegs: computed.googleMapsLegs,
      };
      ctx.postMessage(pins);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const err: RoutingWorkerError = { type: 'error', requestId, message };
      ctx.postMessage(err);
    }
    return;
  }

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
          deferPins: true,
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
        deferPins: true,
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
