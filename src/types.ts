export type PlatformKind = "linux" | "darwin" | "win32";

export type EnvMap = Readonly<Record<string, string | undefined>>;

export interface PathResolutionOptions {
  readonly dbPath?: string | undefined;
  readonly workspaceDir?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly platform?: PlatformKind | undefined;
  readonly env?: EnvMap | undefined;
  readonly cwd?: string | undefined;
}

export type OpenCodeDbSource =
  | "flag"
  | "env:OPENCODE_DB_PATH"
  | "env:OPENCODE_DB"
  | "xdg"
  | "default";

export interface ServiceFileCandidate {
  readonly path: string;
  readonly source: "state" | "config";
}

export interface McpConfigCandidate {
  readonly path: string;
  readonly source: "canonical" | "fallback";
}

export interface ResolvedPaths {
  readonly platform: PlatformKind;
  readonly homeDir: string;
  readonly workspaceDir: string | null;
  readonly opencodeDbPath: string;
  readonly opencodeDbSource: OpenCodeDbSource;
  readonly opencodeDataDir: string;
  readonly opencodeStateDir: string;
  readonly opencodeConfigDir: string;
  readonly opencodeConfigFile: string;
  readonly opencodeConfigCandidates: readonly string[];
  readonly opencodeServiceCandidates: readonly ServiceFileCandidate[];
  readonly opencodeSkillRoots: readonly string[];
  readonly antigravityConfigDir: string;
  readonly antigravityHomeDir: string;
  readonly antigravityMcpConfigCandidates: readonly McpConfigCandidate[];
  readonly antigravitySkillRoots: readonly string[];
  readonly antigravityPluginRoots: readonly string[];
  readonly sharedSkillRoots: readonly string[];
}

export type BlockedCategory = "dirtyroom_leakage" | "secret_file";

export interface RedactionOptions {
  readonly homeDir?: string | undefined;
  readonly workspaceDir?: string | null | undefined;
  readonly extraHomeDirs?: readonly string[] | undefined;
  readonly extraWorkspaceDirs?: readonly string[] | undefined;
  readonly strict?: boolean | undefined;
  readonly failOnBlocked?: boolean | undefined;
  readonly maxDepth?: number | undefined;
  readonly extraSecretPatterns?: readonly RegExp[] | undefined;
}

export interface RedactionStats {
  readonly secretsRedacted: number;
  readonly pathsAnonymized: number;
  readonly blockedRefs: number;
  readonly blockedCategories: readonly BlockedCategory[];
  readonly hasBlockedRefs: boolean;
  readonly dirtyroomDetected: boolean;
  readonly strict: boolean;
}

export interface RedactionResult<T> {
  readonly value: T;
  readonly stats: RedactionStats;
}

export interface ArtifactPathCheck {
  readonly allowed: boolean;
  readonly blockedCategory: BlockedCategory | null;
  readonly sanitizedPath: string;
}

export type SqliteDriverKind = "bun:sqlite" | "node:sqlite";

export type SqlParam = string | number | bigint | boolean | Uint8Array | null;

export interface ReadOnlyDatabase {
  readonly driver: SqliteDriverKind;
  readonly dbPath: string;
  queryAll<T extends Readonly<Record<string, unknown>> = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): readonly T[];
  queryGet<T extends Readonly<Record<string, unknown>> = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): T | null;
  runInReadTransaction<T>(fn: () => T): T;
  assertQueryOnly(): boolean;
  executeReadOnlyCheck(sql: string, params?: readonly SqlParam[]): void;
  close(): void;
}

export type SchemaFlavor =
  | "opencode-v2"
  | "opencode-legacy"
  | "partial"
  | "unknown";

export interface SchemaWarning {
  readonly code: string;
  readonly table: string | null;
  readonly column: string | null;
  readonly message: string;
}

export interface TableSchemaInfo {
  readonly name: string;
  readonly exists: boolean;
  readonly columns: readonly string[];
}

export interface SchemaCapabilities {
  readonly flavor: SchemaFlavor;
  readonly tables: Readonly<Record<string, TableSchemaInfo>>;
  readonly allTableCount: number;
  readonly excludedSensitiveTablesPresent: readonly string[];
  readonly warnings: readonly SchemaWarning[];
}

export interface OpenCodeTokenUsage {
  readonly input: number | null;
  readonly output: number | null;
  readonly reasoning: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
}

export interface OpenCodeProject {
  readonly id: string;
  readonly worktree: string | null;
  readonly vcs: string | null;
  readonly name: string | null;
  readonly timeCreated: number | null;
  readonly timeUpdated: number | null;
  readonly timeInitialized: number | null;
  readonly timeActive: number | null;
  readonly timeArchived: number | null;
  readonly sandboxes: readonly string[];
}

export interface OpenCodeWorktree {
  readonly projectId: string;
  readonly directory: string;
  readonly strategy: string | null;
  readonly timeCreated: number | null;
}

export interface OpenCodeSessionSummary {
  readonly id: string;
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly projectWorktree: string | null;
  readonly workspaceId: string | null;
  readonly parentId: string | null;
  readonly forkSessionId: string | null;
  readonly slug: string | null;
  readonly directory: string | null;
  readonly path: string | null;
  readonly worktreeStrategy: string | null;
  readonly title: string | null;
  readonly version: string | null;
  readonly shareUrl: string | null;
  readonly summaryAdditions: number | null;
  readonly summaryDeletions: number | null;
  readonly summaryFiles: number | null;
  readonly agent: string | null;
  readonly model: string | null;
  readonly cost: number | null;
  readonly tokens: OpenCodeTokenUsage;
  readonly timeCreated: number | null;
  readonly timeUpdated: number | null;
  readonly timeIdle: number | null;
  readonly idleOutcome: string | null;
  readonly timeCompacting: number | null;
  readonly timeArchived: number | null;
  readonly timeSuspended: number | null;
  readonly timeBusy: number | null;
  readonly messageCount: number | null;
  readonly compactionCount: number | null;
  readonly isArchived: boolean;
}

export interface OpenCodeToolError {
  readonly name: string | null;
  readonly message: string;
}

export type OpenCodeToolInput =
  | Readonly<Record<string, unknown>>
  | string
  | null;

export interface OpenCodeToolState {
  readonly id: string | null;
  readonly name: string;
  readonly executed: boolean | null;
  readonly status: string | null;
  readonly input: OpenCodeToolInput;
  readonly outputTexts: readonly string[];
  readonly metadata: unknown;
  readonly error: OpenCodeToolError | null;
  readonly timeStart: number | null;
  readonly timeEnd: number | null;
}

export type OpenCodePartKind = "text" | "reasoning" | "tool" | "unknown";

export interface OpenCodePart {
  readonly messageId: string;
  readonly sessionId: string;
  readonly ordinal: number;
  readonly type: string;
  readonly callId: string | null;
  readonly timeCreated: number | null;
  readonly timeUpdated: number | null;
  readonly text: string | null;
  readonly tool: OpenCodeToolState | null;
  readonly rawKind: OpenCodePartKind;
  readonly parseWarning: string | null;
}

export type OpenCodeMessageType =
  | "user"
  | "assistant"
  | "compaction"
  | "idle"
  | "synthetic"
  | "system"
  | "agent-switched"
  | "model-switched"
  | "location-switched"
  | "skill"
  | "shell"
  | "unknown";

export interface OpenCodeFileAttachment {
  readonly name: string | null;
  readonly mime: string | null;
}

export interface OpenCodeMessage {
  readonly id: string;
  readonly sessionId: string;
  readonly type: string;
  readonly normalizedType: OpenCodeMessageType;
  readonly seq: number | null;
  readonly timeCreated: number | null;
  readonly timeUpdated: number | null;
  readonly text: string | null;
  readonly description: string | null;
  readonly agent: string | null;
  readonly model: string | null;
  readonly finish: string | null;
  readonly cost: number | null;
  readonly tokens: OpenCodeTokenUsage | null;
  readonly summary: string | null;
  readonly reason: string | null;
  readonly status: string | null;
  readonly keepMessageId: string | null;
  readonly outcome: string | null;
  readonly files: readonly OpenCodeFileAttachment[];
  readonly skills: readonly string[];
  readonly timeCompleted: number | null;
  readonly parts: readonly OpenCodePart[];
  readonly parseWarning: string | null;
}

export interface OpenCodeSessionDetail {
  readonly session: OpenCodeSessionSummary;
  readonly worktree: OpenCodeWorktree | null;
  readonly summaryDiffs: unknown;
  readonly metadata: unknown;
  readonly messages: readonly OpenCodeMessage[];
  readonly warnings: readonly SchemaWarning[];
}

export interface SessionListFilter {
  readonly project?: string | undefined;
  readonly worktree?: string | undefined;
  readonly sinceMs?: number | undefined;
  readonly includeArchived?: boolean | undefined;
  readonly limit?: number | undefined;
}

export interface SessionInspectOptions {
  readonly includeParts?: boolean | undefined;
  readonly maxMessages?: number | undefined;
}

export interface CoreTableCounts {
  readonly projects: number | null;
  readonly worktrees: number | null;
  readonly sessions: number | null;
  readonly messages: number | null;
  readonly parts: number | null;
  readonly kv: number | null;
}

export interface ToolCountEntry {
  readonly name: string;
  readonly count: number;
}

export interface UsageTotals {
  readonly input: number | null;
  readonly output: number | null;
  readonly reasoning: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly cost: number | null;
}

export interface SummarizeOptions {
  readonly redaction?: RedactionOptions | undefined;
  readonly maxUserPrompts?: number | undefined;
  readonly maxAssistantHighlights?: number | undefined;
  readonly maxHighlightChars?: number | undefined;
  readonly maxTopTools?: number | undefined;
  readonly segmentIndex?: number | undefined;
}

export interface CompactionSegment {
  readonly index: number;
  readonly isActiveTail: boolean;
  readonly startSeq: number | null;
  readonly endSeq: number | null;
  readonly startMessageId: string | null;
  readonly endMessageId: string | null;
  readonly timeStart: number | null;
  readonly timeEnd: number | null;
  readonly messageCount: number;
  readonly userPromptCount: number;
  readonly assistantTurnCount: number;
  readonly toolCallCount: number;
  readonly toolErrorCount: number;
  readonly topTools: readonly ToolCountEntry[];
  readonly userPrompts: readonly string[];
  readonly assistantHighlights: readonly string[];
  readonly compactionMessageId: string | null;
  readonly compactionReason: string | null;
  readonly compactionStatus: string | null;
  readonly compactionSummary: string | null;
  readonly compactionCost: number | null;
  readonly compactionTokens: OpenCodeTokenUsage | null;
  readonly keepMessageId: string | null;
  readonly keepSeq: number | null;
  readonly preKeepCount: number | null;
  readonly retainedWindowCount: number | null;
  readonly redaction: RedactionStats;
}

export interface SessionSummaryReport {
  readonly sessionId: string;
  readonly title: string | null;
  readonly projectName: string | null;
  readonly directory: string | null;
  readonly agent: string | null;
  readonly model: string | null;
  readonly timeCreated: number | null;
  readonly timeUpdated: number | null;
  readonly totalMessages: number;
  readonly totalCompactions: number;
  readonly totalToolCalls: number;
  readonly totalToolErrors: number;
  readonly sessionTotals: UsageTotals;
  readonly assistantTokens: UsageTotals;
  readonly compactionOverheadTokens: UsageTotals;
  readonly unattributedUsageDelta: UsageTotals | null;
  readonly segments: readonly CompactionSegment[];
  readonly redaction: RedactionStats;
  readonly warnings: readonly SchemaWarning[];
}

export type SkillSourceKind =
  | "shared"
  | "antigravity"
  | "antigravity-plugin"
  | "opencode"
  | "opencode-claude"
  | "opencode-config"
  | "opencode-remote-url";

export interface SkillInventoryEntry {
  readonly name: string;
  readonly description: string | null;
  readonly path: string;
  readonly platform: "shared" | "antigravity" | "opencode";
  readonly source: SkillSourceKind;
  readonly scope: "global" | "project" | "remote";
  readonly isSymlink: boolean;
  readonly resolvedTarget: string | null;
  readonly shadowedBy: readonly string[];
}

export interface McpServerEntry {
  readonly name: string;
  readonly platform: "antigravity" | "opencode";
  readonly scope: "global" | "project";
  readonly sourcePath: string;
  readonly disabled: boolean;
  readonly enabled: boolean;
  readonly transport: string | null;
  readonly argv: readonly string[];
  readonly url: string | null;
  readonly cwd: string | null;
  readonly envKeys: readonly string[];
  readonly extraKeys: readonly string[];
}

export type McpMismatchKind =
  | "disabled-mismatch"
  | "transport-mismatch"
  | "argv-mismatch"
  | "env-keys-mismatch";

export interface McpMismatch {
  readonly serverName: string;
  readonly kind: McpMismatchKind;
  readonly detail: string;
}

export interface SkillParitySummary {
  readonly shared: readonly SkillInventoryEntry[];
  readonly antigravity: readonly SkillInventoryEntry[];
  readonly opencode: readonly SkillInventoryEntry[];
  readonly sharedNames: readonly string[];
  readonly antigravityOnly: readonly string[];
  readonly opencodeOnly: readonly string[];
  readonly shadowedDuplicates: readonly string[];
}

export interface McpParitySummary {
  readonly antigravity: readonly McpServerEntry[];
  readonly opencode: readonly McpServerEntry[];
  readonly shared: readonly string[];
  readonly antigravityOnly: readonly string[];
  readonly opencodeOnly: readonly string[];
  readonly mismatches: readonly McpMismatch[];
}

export interface ParityInspectOptions extends PathResolutionOptions {
  readonly redaction?: RedactionOptions | undefined;
}

export interface ParityReport {
  readonly skills: SkillParitySummary;
  readonly mcp: McpParitySummary;
  readonly redaction: RedactionStats;
  readonly warnings: readonly string[];
}

export interface StateServiceInfo {
  readonly found: boolean;
  readonly path: string;
  readonly id: string | null;
  readonly pid: number | null;
  readonly url: string | null;
  readonly version: string | null;
  readonly warning: string | null;
}

export interface ConfigServiceInfo {
  readonly found: boolean;
  readonly path: string;
  readonly disabled: boolean | null;
  readonly remote: boolean | null;
  readonly hostname: string | null;
  readonly port: number | null;
  readonly warning: string | null;
}

export interface ServiceDiscoveryInfo {
  readonly found: boolean;
  readonly activeSource: "state" | "config" | null;
  readonly state: StateServiceInfo;
  readonly config: ConfigServiceInfo;
}

export interface DbDiscoveryInfo {
  readonly path: string;
  readonly source: OpenCodeDbSource;
  readonly exists: boolean;
  readonly readable: boolean;
  readonly driver: SqliteDriverKind | null;
  readonly sizeBytes: number | null;
  readonly capabilities: SchemaCapabilities | null;
  readonly counts: CoreTableCounts | null;
  readonly error: string | null;
}

export interface LiveStatusDiscovery {
  readonly hostDbAccessed: boolean;
  readonly db: DbDiscoveryInfo;
  readonly service: ServiceDiscoveryInfo;
  readonly redaction: RedactionStats;
}

export type CrosstalkIntent = "handoff" | "succession" | "steer";

export type CrosstalkTargetPlatform = "opencode" | "antigravity";

export type CrosstalkGuardReason =
  | "hop_limit_exceeded"
  | "self_target"
  | "cycle_detected"
  | "dirtyroom_leakage"
  | "sensitive_artifact_blocked";

export interface CrosstalkGuardViolation {
  readonly reason: CrosstalkGuardReason;
  readonly message: string;
  readonly detail?: string | undefined;
}

export interface CrosstalkGuardResult {
  readonly ok: boolean;
  readonly violations: readonly CrosstalkGuardViolation[];
}

export type CrosstalkBatonBlockedCategory =
  | "dirtyroom"
  | "env_file"
  | "pem_file"
  | "key_file"
  | "secret_file";

export interface CrosstalkBatonRedactionSummary {
  readonly secrets_redacted: number;
  readonly paths_anonymized: number;
  readonly blocked_refs: number;
  readonly blocked_categories: readonly CrosstalkBatonBlockedCategory[];
  readonly has_blocked_refs: boolean;
  readonly dirtyroom_detected: boolean;
  readonly strict: boolean;
}

export interface CrosstalkEnvelopeInput {
  readonly fromCid?: string | null | undefined;
  readonly fromProject?: string | null | undefined;
  readonly toProject?: string | null | undefined;
  readonly intent?: CrosstalkIntent | string | null | undefined;
  readonly hop?: number | undefined;
  readonly maxHops?: number | undefined;
  readonly roleHint?: string | null | undefined;
  readonly groupId?: string | null | undefined;
  readonly lineage?: readonly string[] | undefined;
  readonly projectLineage?: readonly string[] | undefined;
  readonly artifacts?: readonly string[] | undefined;
  readonly body?: string | undefined;
}

export interface ParsedCrosstalkEnvelope {
  readonly fromCid: string | null;
  readonly fromProject: string | null;
  readonly toProject: string | null;
  readonly intent: string;
  readonly hop: number;
  readonly maxHops: number;
  readonly roleHint: string | null;
  readonly groupId: string | null;
  readonly lineage: readonly string[];
  readonly projectLineage: readonly string[];
  readonly artifacts: readonly string[];
  readonly body: string;
}

export type CrosstalkBatonDirection = "inbound" | "outbound";

export type CrosstalkBatonKind = "inbound_baton" | "outbound_ledger";

export interface CrosstalkBatonLedgerRecord {
  readonly schema_version: "crosstalk.baton.v1";
  readonly conversation_id: string;
  readonly from_cid: string | null;
  readonly from_project: string;
  readonly to_project: string;
  readonly to_project_id: string | null;
  readonly intent: CrosstalkIntent;
  readonly hop: number;
  readonly max_hops: number;
  readonly role_hint: string | null;
  readonly group_id: string | null;
  readonly title: string;
  readonly lineage: readonly string[];
  readonly project_lineage: readonly string[];
  readonly artifacts: readonly string[];
  readonly brief_preview: string;
  readonly redaction: CrosstalkBatonRedactionSummary;
  readonly created_at: string;
  readonly consumed: boolean;
  readonly direction: CrosstalkBatonDirection;
  readonly kind: CrosstalkBatonKind;
  readonly to_cid: string;
  readonly target_workspace?: string | undefined;
  readonly redacted?: true | undefined;
}

export interface CrosstalkDispatchPlan {
  readonly target: CrosstalkTargetPlatform;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly stdin: string | null;
  readonly dryRun: boolean;
  readonly timeoutMs: number;
  readonly fallbackModels?: readonly string[] | undefined;
}

export interface OpenCodeRunSummary {
  readonly sessionId: string | null;
  readonly assistantText: string;
  readonly toolUseCount: number;
  readonly stepFinishCount: number;
  readonly errorMessages: readonly string[];
  readonly errorTypes?: readonly string[] | undefined;
  readonly errorStatuses?: readonly number[] | undefined;
  readonly eventCount: number;
}

export interface AntigravityDispatchSummary {
  readonly conversationId: string | null;
}

export interface CrosstalkDispatchAttempt {
  readonly attempt: number;
  readonly model: string | null;
  readonly exitCode: number;
  readonly sessionId: string | null;
  readonly retryableError: boolean;
  readonly errorSummary: string | null;
}

export interface CrosstalkDispatchResult {
  readonly executed: boolean;
  readonly exitCode: number | null;
  readonly plan: CrosstalkDispatchPlan;
  readonly opencode?: OpenCodeRunSummary | undefined;
  readonly antigravity?: AntigravityDispatchSummary | undefined;
  readonly selectedModel?: string | null | undefined;
  readonly attempts?: readonly CrosstalkDispatchAttempt[] | undefined;
  readonly stdoutPreview?: string | undefined;
  readonly stderrPreview?: string | undefined;
}

export interface CommandRunnerInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly stdin: string | null;
  readonly timeoutMs: number;
}

export interface CommandRunnerOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (input: CommandRunnerInput) => CommandRunnerOutput;

export interface CliIo {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
}

export interface CliRuntimeContext {
  readonly env?: EnvMap | undefined;
  readonly homeDir?: string | undefined;
  readonly platform?: PlatformKind | undefined;
  readonly cwd?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly commandRunner?: CommandRunner | undefined;
}
