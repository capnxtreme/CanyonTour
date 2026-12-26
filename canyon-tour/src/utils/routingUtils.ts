export { generateScenicRouteOptions } from './routing/graphRouteGenerator';
export type { ScenicRoutingProgressStage, ScenicRoutingOptions } from './routing/graphRouteGenerator';
export {
  runScenicRouting,
  runDriveDiscovery,
  ensureRoutePins,
  clearRoutingPinSession,
} from './routing/runScenicRouting';
export {
  DRIVE_LENGTH_SPECS,
  DISCOVERY_PAGE_SIZE,
  batchDiscoveryOptions,
  revealNextDiscoveryBatch,
} from './routing/driveDiscovery';
export type {
  DriveLengthPreset,
  DiscoveryFinishMode,
  DiscoveryProgressStage,
} from './routing/driveDiscovery';
export { calculateDistance, getStrategicRoutingDescription } from './routing/geoUtils';
