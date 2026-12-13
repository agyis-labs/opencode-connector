export {
  CLI_NAME,
  CONNECTOR_MANIFEST,
  IMPLEMENTED_COMMAND_SPECS,
  PACKAGE_NAME,
  PLANNED_COMMAND_SPECS,
  VERSION,
  type CommandSpec,
  type ConnectorManifest,
  type FeatureStatus,
  type ImplementedCommandName,
  type ImplementedCommandSpec,
  type PlannedCommandName,
  type PlannedCommandSpec,
  type SafetyInvariants,
  type TransportSurface,
  type TransportSurfaceId,
  type TransportSurfaceMode,
} from "./manifest.ts";

export { resolveConnectorPaths } from "./paths.ts";

export {
  RedactionError,
  checkArtifactPath,
  createEmptyRedactionStats,
  mergeRedactionStats,
  redactText,
  redactUnknown,
} from "./redaction.ts";

export {
  SqliteNotFoundError,
  SqliteReadOnlyError,
  openBunReadOnlyDatabase,
  openReadOnlyDatabase,
  openReadOnlyDatabaseSync,
  type OpenReadOnlyDatabaseOptions,
} from "./sqlite/adapter.ts";

export {
  ALLOWED_CORE_TABLES,
  SENSITIVE_EXCLUDED_TABLES,
  getTableColumns,
  hasColumn,
  hasTable,
  probeSchemaCapabilities,
  type AllowedCoreTable,
} from "./sqlite/schema.ts";

export {
  OpenCodeRepository,
  redactProject,
  redactSessionDetail,
  redactSessionSummary,
  redactWorktree,
} from "./opencode/repository.ts";

export {
  streamSummarySegments,
  summarizeSession,
} from "./opencode/summarize.ts";

export {
  inspectParity,
  stripJsonCommentsAndTrailingCommas,
} from "./parity/inspector.ts";

export {
  collectStatusReport,
  type StatusDiscoveryOptions,
  type StatusReport,
} from "./status/discovery.ts";

export type {
  ArtifactPathCheck,
  BlockedCategory,
  CliIo,
  CliRuntimeContext,
  CompactionSegment,
  ConfigServiceInfo,
  CoreTableCounts,
  DbDiscoveryInfo,
  EnvMap,
  LiveStatusDiscovery,
  McpConfigCandidate,
  McpMismatch,
  McpMismatchKind,
  McpParitySummary,
  McpServerEntry,
  OpenCodeDbSource,
  OpenCodeFileAttachment,
  OpenCodeMessage,
  OpenCodeMessageType,
  OpenCodePart,
  OpenCodePartKind,
  OpenCodeProject,
  OpenCodeSessionDetail,
  OpenCodeSessionSummary,
  OpenCodeTokenUsage,
  OpenCodeToolError,
  OpenCodeToolInput,
  OpenCodeToolState,
  OpenCodeWorktree,
  ParityInspectOptions,
  ParityReport,
  PathResolutionOptions,
  PlatformKind,
  ReadOnlyDatabase,
  RedactionOptions,
  RedactionResult,
  RedactionStats,
  ResolvedPaths,
  SchemaCapabilities,
  SchemaFlavor,
  SchemaWarning,
  ServiceDiscoveryInfo,
  ServiceFileCandidate,
  SessionInspectOptions,
  SessionListFilter,
  SessionSummaryReport,
  SkillInventoryEntry,
  SkillParitySummary,
  SkillSourceKind,
  SqlParam,
  SqliteDriverKind,
  StateServiceInfo,
  SummarizeOptions,
  TableSchemaInfo,
  ToolCountEntry,
  UsageTotals,
} from "./types.ts";
