import type {
  BlockedCategory,
  RedactionOptions,
  RedactionStats,
  SchemaWarning,
} from "../types.ts";

export const TELEMETRY_SCHEMA_VERSION = "audit.v2" as const;
export const TELEMETRY_SOURCE = "opencode" as const;

export const ALL_TELEMETRY_RECORD_TYPES = Object.freeze([
  "sessions",
  "steps",
  "tool_calls",
  "user_interventions",
] as const);

export type TelemetryRecordType = (typeof ALL_TELEMETRY_RECORD_TYPES)[number];

export type TelemetryToolStatus =
  | "SUCCESS"
  | "ERROR"
  | "RUNNING"
  | "STREAMING"
  | "UNKNOWN";

export type TelemetryInterventionType =
  | "INITIAL_PROMPT"
  | "ERROR_RECOVERY"
  | "STEERING"
  | "CONFIRMATION"
  | "CREDENTIALS"
  | "CONTINUATION"
  | "OPERATOR_GUIDANCE";

export interface TelemetryRecordBase {
  readonly schema_version: typeof TELEMETRY_SCHEMA_VERSION;
  readonly source: typeof TELEMETRY_SOURCE;
  readonly record_type: TelemetryRecordType;
  readonly session_id: string;
  readonly redacted: true;
}

export interface TelemetrySessionRecord extends TelemetryRecordBase {
  readonly record_type: "sessions";
  readonly project_slug: string | null;
  readonly worktree_ref: string | null;
  readonly start_time: string | null;
  readonly end_time: string | null;
  readonly duration_seconds: number | null;
  readonly total_steps: number;
  readonly total_input_tokens: number | null;
  readonly total_cache_read_tokens: number | null;
  readonly total_output_tokens: number | null;
  readonly total_thought_tokens: number | null;
  readonly total_cache_write_tokens: number | null;
  readonly cost_usd: number | null;
  readonly model: string | null;
  readonly parent_conversation_id: string | null;
  readonly is_subagent: boolean;
  readonly has_errors: boolean;
  readonly tool_call_count: number;
  readonly tool_error_count: number;
  readonly intervention_count: number;
  readonly compaction_count: number;
}

export interface TelemetryStepRecord extends TelemetryRecordBase {
  readonly record_type: "steps";
  readonly step_index: number;
  readonly seq: number;
  readonly message_id: string;
  readonly role: string;
  readonly start_time: string | null;
  readonly end_time: string | null;
  readonly duration_seconds: number | null;
  readonly is_compaction_boundary: boolean;
  readonly part_count: number;
  readonly content_snippet: string | null;
  readonly has_thinking: boolean;
  readonly thinking_length: number;
  readonly tool_count: number;
}

export interface TelemetryToolCallRecord extends TelemetryRecordBase {
  readonly record_type: "tool_calls";
  readonly step_index: number;
  readonly call_id: string | null;
  readonly tool_name: string;
  readonly status: TelemetryToolStatus;
  readonly raw_status: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly duration_seconds: number | null;
  readonly error_category: string | null;
  readonly error_snippet: string | null;
}

export interface TelemetryUserInterventionRecord extends TelemetryRecordBase {
  readonly record_type: "user_interventions";
  readonly step_index: number;
  readonly start_time: string | null;
  readonly intervention_type: TelemetryInterventionType;
  readonly prompt_text: string;
  readonly prompt_length: number;
  readonly preceding_tool_failed: boolean;
  readonly preceding_tool_name: string | null;
}

export type TelemetryRecord =
  | TelemetrySessionRecord
  | TelemetryStepRecord
  | TelemetryToolCallRecord
  | TelemetryUserInterventionRecord;

export interface TelemetryRecordCounts {
  readonly total: number;
  readonly sessions: number;
  readonly steps: number;
  readonly tool_calls: number;
  readonly user_interventions: number;
}

export interface ExtractSessionTelemetryOptions {
  readonly recordTypes?: readonly TelemetryRecordType[] | undefined;
  readonly redaction?: RedactionOptions | undefined;
}

export interface SessionTelemetryExtraction {
  readonly sessionId: string;
  readonly records: readonly TelemetryRecord[];
  readonly counts: TelemetryRecordCounts;
  readonly redaction: RedactionStats;
  readonly warnings: readonly SchemaWarning[];
}

export interface TelemetryExportOptions {
  readonly sessionId?: string | undefined;
  readonly project?: string | undefined;
  readonly worktree?: string | undefined;
  readonly sinceMs?: number | undefined;
  readonly includeArchived?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly recordTypes?: readonly TelemetryRecordType[] | undefined;
  readonly redaction?: RedactionOptions | undefined;
}

export interface TelemetryExportResult {
  readonly schemaVersion: typeof TELEMETRY_SCHEMA_VERSION;
  readonly source: typeof TELEMETRY_SOURCE;
  readonly recordTypes: readonly TelemetryRecordType[];
  readonly records: readonly TelemetryRecord[];
  readonly counts: TelemetryRecordCounts;
  readonly redaction: RedactionStats;
  readonly warnings: readonly SchemaWarning[];
}

export interface WriteTelemetryJsonlOptions {
  readonly cwd?: string | undefined;
}

export interface WriteTelemetryJsonlResult {
  readonly outputPath: string;
  readonly bytesWritten: number;
  readonly recordCount: number;
}

export type TelemetryOutputPathValidation =
  | { readonly ok: true; readonly resolvedPath: string }
  | {
      readonly ok: false;
      readonly code: string;
      readonly blockedCategory: BlockedCategory | null;
      readonly error: string;
    };

export class TelemetryOutputPathError extends Error {
  readonly code: string;
  readonly blockedCategory: BlockedCategory | null;

  constructor(
    code: string,
    message: string,
    blockedCategory: BlockedCategory | null = null,
  ) {
    super(message);
    this.name = "TelemetryOutputPathError";
    this.code = code;
    this.blockedCategory = blockedCategory;
  }
}

export class TelemetrySessionNotFoundError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`Session "${sessionId}" not found.`);
    this.name = "TelemetrySessionNotFoundError";
    this.sessionId = sessionId;
  }
}
