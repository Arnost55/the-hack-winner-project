export { CATALOG } from './catalog/catalog.js';
export { PRESETS, getPreset } from './catalog/presets.js';
export type { Preset } from './catalog/presets.js';
export {
  CatalogSchema,
  McpEntrySchema,
  McpInstallSchema,
  SkillEntrySchema,
  SkillUpstreamSchema,
  validateCatalog,
} from './catalog/schema.js';
export type {
  Catalog,
  McpEntry,
  McpInstall,
  SkillEntry,
  SkillUpstream,
} from './catalog/schema.js';
export type {
  AgentAdapter,
  ConfigValidation,
  DetectedAgent,
  InstallContext,
  InstalledState,
  Scope,
} from './adapters/types.js';
export {
  applyPlan,
  atomicWrite,
  backupFile,
  hashFileIfExists,
  sha256Text,
  StalePlanError,
} from './planner/plan.js';
export type { Plan, PlanAction } from './planner/plan.js';
export {
  LOCK_FILENAME,
  MANIFEST_FILENAME,
  parseLock,
  parseManifest,
  serializeLock,
  serializeManifest,
} from './manifest/manifest.js';
export type { LockData, LockEntry, ManifestData } from './manifest/manifest.js';
export { emptyState, loadState, saveState, stateFilePath } from './manifest/state.js';
export type { ManagedState } from './manifest/state.js';
export { redactSecrets } from './security/redact.js';
export {
  fetchGitHubSkillFiles,
  fetchLocalSkillFiles,
} from './installers/skill-installer.js';
export type { FetchedFile } from './installers/skill-installer.js';
export { parseSkillFrontmatter, validateSkillFiles } from './skills/validation.js';
export type {
  SkillFrontmatter,
  SkillValidationOptions,
  SkillValidationResult,
} from './skills/validation.js';
export { runDoctor } from './cli/doctor.js';
export type { DoctorEntryReport } from './cli/doctor.js';
export { buildProgram, CliError, CancelledError } from './cli/cli.js';
