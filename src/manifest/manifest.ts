export {
  LockDataSchema,
  LockEntrySchema,
  ManifestSchema,
  parseLock,
  parseManifest,
  serializeLock,
  serializeManifest,
} from './schema.js';
export type { LockData, LockEntry, ManifestData } from './schema.js';

export const MANIFEST_FILENAME = 'hackkit.json';
export const LOCK_FILENAME = 'hackkit.lock.json';
