export { UpdateService } from './service';
export type { UpdateServiceOptions } from './service';
export { UpdateManager, UPDATE_PROGRESS_CHANNEL } from './manager';
export type { UpdateManagerOptions } from './manager';
export { UpdatePrefsService, DEFAULT_UPDATE_MODE, isUpdateMode } from './prefs';
export { registerUpdateIpc } from './ipc';
export {
  compareVersions,
  isSupportedPlatform,
  normalizeVersion,
  parseDigest,
  parseVersion,
  pickAsset,
  toUpdateAsset,
} from './release';
export type { ReleaseAssetLike, UpdatePlatform } from './release';
