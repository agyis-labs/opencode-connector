import type { OpenCodeRepository } from "../opencode/repository.ts";
import {
  collapseWhitespace,
  isCompactionMessage,
  sortMessagesBySeq,
  truncateCleanly,
} from "../opencode/summarize.ts";
import {
  createEmptyRedactionStats,
  mergeRedactionStats,
  redactText,
  redactUnknown,
} from "../redaction.ts";
import type {
  OpenCodeMessage,
  OpenCodeSessionDetail,
  OpenCodeSessionSummary,
  OpenCodeToolState,
  RedactionOptions,
  RedactionStats,
  SchemaWarning,
} from "../types.ts";
import {
  ALL_TELEMETRY_RECORD_TYPES,
  TELEMETRY_SCHEMA_VERSION,
  TELEMETRY_SOURCE,
  TelemetrySessionNotFoundError,
  type ExtractSessionTelemetryOptions,
  type SessionTelemetryExtraction,
  type TelemetryExportOptions,
  type TelemetryExportResult,
  type TelemetryInterventionType,
  type TelemetryRecord,
  type TelemetryRecordCounts,
  type TelemetryRecordType,
  type TelemetrySessionRecord,
  type TelemetryStepRecord,
  type TelemetryToolCallRecord,
  type TelemetryToolStatus,
  type TelemetryUserInterventionRecord,
} from "./types.ts";

export {
  ALL_TELEMETRY_RECORD_TYPES,
  TELEMETRY_SCHEMA_VERSION,
  TELEMETRY_SOURCE,
  TelemetryOutputPathError,
  TelemetrySessionNotFoundError,
  type ExtractSessionTelemetryOptions,
  type SessionTelemetryExtraction,
  type TelemetryExportOptions,
  type TelemetryExportResult,
  type TelemetryInterventionType,
  type TelemetryOutputPathValidation,
  type TelemetryRecord,
  type TelemetryRecordBase,
  type TelemetryRecordCounts,
  type TelemetryRecordType,
  type TelemetrySessionRecord,
  type TelemetryStepRecord,
  type TelemetryToolCallRecord,
  type TelemetryToolStatus,
  type TelemetryUserInterventionRecord,
  type WriteTelemetryJsonlOptions,
  type WriteTelemetryJsonlResult,
} from "./types.ts";

export {
  formatTelemetryJsonl,
  validateTelemetryOutputPath,
  writeTelemetryJsonlAtomic,
} from "./writer.ts";

const DEFAULT_TELEMETRY_LIMIT = 20;
const CONTENT_SNIPPET_MAX_CHARS = 500;
const ERROR_SNIPPET_MAX_CHARS = 300;
const PROMPT_TEXT_MAX_CHARS = 1000;

const VALID_RECORD_TYPE_SET: ReadonlySet<string> = new Set(
  ALL_TELEMETRY_RECORD_TYPES,
);

const INTERVENTION_RULES: readonly (readonly [RegExp, TelemetryInterventionType])[] =
  [
    [
      /\b(?:confirm(?:ed|ing)?|yes|proceed(?:ing)?|approv(?:e|ed|ing))\b/i,
      "CONFIRMATION",
    ],
    [
      /\b(?:log\s*in|login|tokens?|passwords?|credentials?|auth(?:enticat(?:e|ion)|oriz(?:e|ation))?)\b/i,
      "CREDENTIALS",
    ],
    [/\b(?:continue|continuing|resume|resuming|go\s+on|next)\b/i, "CONTINUATION"],
    [/\b(?:stop|instead|change|actually|switch|pivot)\b/i, "STEERING"],
  ];

const ERROR_CATEGORY_RULES: readonly (readonly [RegExp, string])[] = [
  [/timeout|timed\s*out|deadline|etimedout|abort(?:ed)?/i, "timeout"],
  [
    /permission|eacces|eperm|forbidden|unauthorized|denied|not\s+allowed|\b401\b|\b403\b/i,
    "permission",
  ],
  [/enoent|not\s*found|no\s+such\s+file|missing\s+file|\b404\b/i, "not_found"],
  [
    /validation|invalid\s+(?:arg|param|input|schema)|schema\s+error|bad\s+request|\b400\b/i,
    "validation",
  ],
  [/rate\s*limit|too\s+many\s+requests|quota|\b429\b/i, "rate_limit"],
  [
    /network|econnrefused|econnreset|enotfound|fetch\s+failed|socket|dns|\b502\b|\b503\b|\b504\b/i,
    "network",
  ],
];

export function parseTelemetryRecordTypes(
  raw: string,
):
  | { readonly ok: true; readonly value: readonly TelemetryRecordType[] }
  | { readonly ok: false; readonly error: string } {
  const tokens = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);

  if (tokens.length === 0) {
    return {
      ok: false,
      error: `Invalid value "${raw}" for --record-types: expected comma-separated values from ${ALL_TELEMETRY_RECORD_TYPES.join(", ")}.`,
    };
  }

  const invalid: string[] = [];
  const selected = new Set<TelemetryRecordType>();

  for (const token of tokens) {
    if (VALID_RECORD_TYPE_SET.has(token)) {
      selected.add(token as TelemetryRecordType);
    } else {
      invalid.push(token);
    }
  }

  if (invalid.length > 0) {
    return {
      ok: false,
      error: `Unknown --record-types value(s): ${invalid.join(", ")}. Allowed: ${ALL_TELEMETRY_RECORD_TYPES.join(", ")}.`,
    };
  }

  const ordered = ALL_TELEMETRY_RECORD_TYPES.filter((type) =>
    selected.has(type),
  );
  return { ok: true, value: ordered };
}

function nonEmptyTrimmed(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function finiteNumberOrNull(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }
  return value;
}

function formatEpochMsToIso(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) {
    return null;
  }
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }
  return date.toISOString();
}

function computeDurationSeconds(
  startMs: number | null,
  endMs: number | null,
): number | null {
  if (
    startMs === null ||
    endMs === null ||
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    endMs < startMs
  ) {
    return null;
  }
  return Math.round(endMs - startMs) / 1000;
}

function deriveProjectSlug(
  session: OpenCodeSessionSummary,
  redactStr: (raw: string) => string,
  options: RedactionOptions,
  statsBucket: RedactionStats[],
): string | null {
  const directName = nonEmptyTrimmed(session.projectName);
  if (directName !== null) return redactStr(directName);

  const worktree = nonEmptyTrimmed(session.projectWorktree);
  if (worktree !== null) {
    const res = redactText(worktree, options);
    statsBucket.push(res.stats);
    if (res.stats.hasBlockedRefs) return res.value;
    const segments = res.value.split(/[/\\]+/).filter((s) => s.length > 0);
    const tail = segments[segments.length - 1];
    if (
      tail !== undefined &&
      tail !== "~" &&
      tail !== "<workspace>" &&
      tail !== "." &&
      tail !== ".."
    ) {
      return tail;
    }
  }

  const fallback =
    nonEmptyTrimmed(session.slug) ?? nonEmptyTrimmed(session.projectId);
  return fallback !== null ? redactStr(fallback) : null;
}

function extractTextParts(message: OpenCodeMessage): string | null {
  const texts: string[] = [];
  for (const part of message.parts) {
    if (part.rawKind === "text" && part.text !== null) {
      const cleaned = collapseWhitespace(part.text);
      if (cleaned.length > 0) {
        texts.push(cleaned);
      }
    }
  }
  return texts.length > 0 ? texts.join(" ") : null;
}

function extractStepRawContent(message: OpenCodeMessage): string | null {
  if (isCompactionMessage(message)) {
    const summary = nonEmptyTrimmed(message.summary);
    if (summary !== null) {
      return collapseWhitespace(summary);
    }
  }

  if (message.normalizedType === "assistant") {
    const partText = extractTextParts(message);
    if (partText !== null) {
      return partText;
    }
  }

  const directText = nonEmptyTrimmed(message.text);
  if (directText !== null) {
    return collapseWhitespace(directText);
  }

  const fallbackPartText = extractTextParts(message);
  if (fallbackPartText !== null) {
    return fallbackPartText;
  }

  const description = nonEmptyTrimmed(message.description);
  if (description !== null) {
    return collapseWhitespace(description);
  }

  const outcome = nonEmptyTrimmed(message.outcome);
  if (outcome !== null) {
    return collapseWhitespace(outcome);
  }

  return null;
}

function normalizeToolStatus(tool: OpenCodeToolState): TelemetryToolStatus {
  const normalized = tool.status?.trim().toLowerCase() ?? null;
  if (normalized === "error" || tool.error !== null) {
    return "ERROR";
  }
  if (normalized === "completed") {
    return "SUCCESS";
  }
  if (normalized === "running") {
    return "RUNNING";
  }
  if (normalized === "streaming") {
    return "STREAMING";
  }
  return "UNKNOWN";
}

function buildRawToolErrorText(tool: OpenCodeToolState): string | null {
  if (tool.error === null) {
    return null;
  }
  const errName = nonEmptyTrimmed(tool.error.name);
  const errMessage = nonEmptyTrimmed(tool.error.message);
  if (errName !== null && errMessage !== null) {
    if (errMessage.toLowerCase().startsWith(`${errName.toLowerCase()}:`)) {
      return collapseWhitespace(errMessage);
    }
    return collapseWhitespace(`${errName}: ${errMessage}`);
  }
  const single = errMessage ?? errName;
  return single !== null ? collapseWhitespace(single) : null;
}

function classifyToolErrorCategory(
  tool: OpenCodeToolState,
  redactedErrorSnippet: string | null,
): string {
  const combined = `${tool.error?.name ?? ""} ${redactedErrorSnippet ?? ""}`.trim();
  if (combined.length === 0) return "unknown";
  for (const [pattern, category] of ERROR_CATEGORY_RULES) {
    if (pattern.test(combined)) return category;
  }
  return "tool.execution";
}

function classifyUserIntervention(
  isFirstUserTurn: boolean,
  precedingToolFailed: boolean,
  redactedPrompt: string,
): TelemetryInterventionType {
  if (isFirstUserTurn) return "INITIAL_PROMPT";
  if (precedingToolFailed) return "ERROR_RECOVERY";
  for (const [pattern, category] of INTERVENTION_RULES) {
    if (pattern.test(redactedPrompt)) return category;
  }
  return "OPERATOR_GUIDANCE";
}

function deduplicateWarnings(
  warnings: readonly SchemaWarning[],
): readonly SchemaWarning[] {
  const seen = new Set<string>();
  const out: SchemaWarning[] = [];
  for (const warning of warnings) {
    const key = `${warning.code}|${warning.table ?? ""}|${warning.column ?? ""}|${warning.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(warning);
    }
  }
  return out;
}

export function extractSessionTelemetry(
  detail: OpenCodeSessionDetail,
  options?: ExtractSessionTelemetryOptions,
): SessionTelemetryExtraction {
  const selectedTypes: readonly TelemetryRecordType[] =
    options?.recordTypes !== undefined && options.recordTypes.length > 0
      ? ALL_TELEMETRY_RECORD_TYPES.filter((type) =>
          options.recordTypes?.includes(type),
        )
      : ALL_TELEMETRY_RECORD_TYPES;
  const typeSet = new Set<TelemetryRecordType>(selectedTypes);

  const redactionOptions: RedactionOptions = {
    ...options?.redaction,
    strict: options?.redaction?.strict ?? true,
    failOnBlocked: options?.redaction?.failOnBlocked ?? false,
  };
  const statsBucket: RedactionStats[] = [];
  const redactStr = (raw: string): string => {
    const res = redactText(raw, redactionOptions);
    statsBucket.push(res.stats);
    return res.value;
  };
  const redactOpt = (raw: string | null | undefined): string | null => {
    const cleaned = nonEmptyTrimmed(raw);
    return cleaned !== null ? redactStr(cleaned) : null;
  };

  const sessionId = redactStr(detail.session.id);
  const orderedMessages = sortMessagesBySeq(detail.messages);

  const stepRecords: TelemetryStepRecord[] = [];
  const toolCallRecords: TelemetryToolCallRecord[] = [];
  const interventionRecords: TelemetryUserInterventionRecord[] = [];

  let toolCallCount = 0;
  let toolErrorCount = 0;
  let interventionCount = 0;
  let compactionCount = 0;
  let userTurnCount = 0;
  let toolFailedSinceLastUser = false;
  let lastFailedToolName: string | null = null;

  for (let idx = 0; idx < orderedMessages.length; idx += 1) {
    const message = orderedMessages[idx];
    if (message === undefined) continue;

    const stepIndex = idx + 1;
    const isCompaction = isCompactionMessage(message);
    if (isCompaction) compactionCount += 1;

    const messageToolParts = message.parts.filter(
      (part) => part.rawKind === "tool" && part.tool !== null,
    );

    if (typeSet.has("steps")) {
      const rawContent = extractStepRawContent(message);
      const contentSnippet =
        rawContent !== null
          ? truncateCleanly(redactStr(rawContent), CONTENT_SNIPPET_MAX_CHARS)
          : null;

      let hasThinking = false;
      let thinkingLength = 0;
      for (const part of message.parts) {
        if (part.rawKind !== "reasoning") continue;
        hasThinking = true;
        if (part.text !== null && part.text.length > 0) {
          thinkingLength += redactStr(part.text).length;
        }
      }

      const stepStartMs = finiteNumberOrNull(message.timeCreated);
      const stepEndMs =
        finiteNumberOrNull(message.timeCompleted) ??
        finiteNumberOrNull(message.timeUpdated);

      stepRecords.push({
        schema_version: TELEMETRY_SCHEMA_VERSION,
        source: TELEMETRY_SOURCE,
        record_type: "steps",
        session_id: sessionId,
        step_index: stepIndex,
        seq: finiteNumberOrNull(message.seq) ?? stepIndex,
        message_id: redactStr(message.id),
        role: message.normalizedType,
        start_time: formatEpochMsToIso(stepStartMs),
        end_time: formatEpochMsToIso(stepEndMs),
        duration_seconds: computeDurationSeconds(stepStartMs, stepEndMs),
        is_compaction_boundary: isCompaction,
        part_count: message.parts.length,
        content_snippet: contentSnippet,
        has_thinking: hasThinking,
        thinking_length: thinkingLength,
        tool_count: messageToolParts.length,
        redacted: true,
      });
    }

    if (message.normalizedType === "user") {
      interventionCount += 1;
      if (typeSet.has("user_interventions")) {
        const rawPrompt =
          nonEmptyTrimmed(message.text) ?? extractTextParts(message) ?? "";
        const trimmedPrompt =
          rawPrompt.length > 0 ? redactStr(rawPrompt).trim() : "";
        const promptText = truncateCleanly(trimmedPrompt, PROMPT_TEXT_MAX_CHARS);

        interventionRecords.push({
          schema_version: TELEMETRY_SCHEMA_VERSION,
          source: TELEMETRY_SOURCE,
          record_type: "user_interventions",
          session_id: sessionId,
          step_index: stepIndex,
          start_time: formatEpochMsToIso(finiteNumberOrNull(message.timeCreated)),
          intervention_type: classifyUserIntervention(
            userTurnCount === 0,
            toolFailedSinceLastUser,
            trimmedPrompt,
          ),
          prompt_text: promptText,
          prompt_length: promptText.length,
          preceding_tool_failed: toolFailedSinceLastUser,
          preceding_tool_name: toolFailedSinceLastUser
            ? lastFailedToolName
            : null,
          redacted: true,
        });
      }

      userTurnCount += 1;
      toolFailedSinceLastUser = false;
      lastFailedToolName = null;
    }

    for (const part of messageToolParts) {
      const tool = part.tool;
      if (tool === null) continue;

      toolCallCount += 1;
      const status = normalizeToolStatus(tool);
      const isError = status === "ERROR";
      if (isError) toolErrorCount += 1;

      const redactedToolName =
        typeSet.has("tool_calls") ||
        (isError && typeSet.has("user_interventions"))
          ? (redactOpt(tool.name) ?? "unknown")
          : null;

      if (isError) {
        toolFailedSinceLastUser = true;
        lastFailedToolName = redactedToolName ?? tool.name;
      }

      if (typeSet.has("tool_calls")) {
        const toolStartMs = finiteNumberOrNull(tool.timeStart);
        const toolEndMs = finiteNumberOrNull(tool.timeEnd);
        const rawErrorText = buildRawToolErrorText(tool);
        const errorSnippet =
          rawErrorText !== null
            ? truncateCleanly(redactStr(rawErrorText), ERROR_SNIPPET_MAX_CHARS)
            : null;

        toolCallRecords.push({
          schema_version: TELEMETRY_SCHEMA_VERSION,
          source: TELEMETRY_SOURCE,
          record_type: "tool_calls",
          session_id: sessionId,
          step_index: stepIndex,
          call_id: redactOpt(part.callId ?? tool.id),
          tool_name: redactedToolName ?? "unknown",
          status,
          raw_status: redactOpt(tool.status),
          started_at: formatEpochMsToIso(toolStartMs),
          completed_at: formatEpochMsToIso(toolEndMs),
          duration_seconds: computeDurationSeconds(toolStartMs, toolEndMs),
          error_category: isError
            ? classifyToolErrorCategory(tool, errorSnippet)
            : null,
          error_snippet: errorSnippet,
          redacted: true,
        });
      }
    }
  }

  const sessionRecords: TelemetrySessionRecord[] = [];
  if (typeSet.has("sessions")) {
    const rawWorktreeRef =
      nonEmptyTrimmed(detail.worktree?.directory) ??
      nonEmptyTrimmed(detail.session.directory) ??
      nonEmptyTrimmed(detail.session.projectWorktree) ??
      nonEmptyTrimmed(detail.session.path);
    const parentConversationId = redactOpt(detail.session.parentId);
    const startMs = finiteNumberOrNull(detail.session.timeCreated);
    const endMs =
      finiteNumberOrNull(detail.session.timeUpdated) ??
      finiteNumberOrNull(detail.session.timeIdle);

    sessionRecords.push({
      schema_version: TELEMETRY_SCHEMA_VERSION,
      source: TELEMETRY_SOURCE,
      record_type: "sessions",
      session_id: sessionId,
      project_slug: deriveProjectSlug(
        detail.session,
        redactStr,
        redactionOptions,
        statsBucket,
      ),
      worktree_ref: redactOpt(rawWorktreeRef),
      start_time: formatEpochMsToIso(startMs),
      end_time: formatEpochMsToIso(endMs),
      duration_seconds: computeDurationSeconds(startMs, endMs),
      total_steps: orderedMessages.length,
      total_input_tokens: finiteNumberOrNull(detail.session.tokens.input),
      total_cache_read_tokens: finiteNumberOrNull(
        detail.session.tokens.cacheRead,
      ),
      total_output_tokens: finiteNumberOrNull(detail.session.tokens.output),
      total_thought_tokens: finiteNumberOrNull(detail.session.tokens.reasoning),
      total_cache_write_tokens: finiteNumberOrNull(
        detail.session.tokens.cacheWrite,
      ),
      cost_usd: finiteNumberOrNull(detail.session.cost),
      model: redactOpt(detail.session.model),
      parent_conversation_id: parentConversationId,
      is_subagent: parentConversationId !== null,
      has_errors: toolErrorCount > 0,
      tool_call_count: toolCallCount,
      tool_error_count: toolErrorCount,
      intervention_count: interventionCount,
      compaction_count: compactionCount,
      redacted: true,
    });
  }

  const redactedWarnings = redactUnknown<readonly SchemaWarning[]>(
    detail.warnings,
    redactionOptions,
  );
  statsBucket.push(redactedWarnings.stats);

  const records: TelemetryRecord[] = [
    ...sessionRecords,
    ...stepRecords,
    ...toolCallRecords,
    ...interventionRecords,
  ];

  const counts: TelemetryRecordCounts = {
    total: records.length,
    sessions: sessionRecords.length,
    steps: stepRecords.length,
    tool_calls: toolCallRecords.length,
    user_interventions: interventionRecords.length,
  };

  const redaction =
    statsBucket.length === 0
      ? createEmptyRedactionStats(redactionOptions.strict ?? true)
      : mergeRedactionStats(...statsBucket);

  return {
    sessionId,
    records,
    counts,
    redaction,
    warnings: deduplicateWarnings(redactedWarnings.value),
  };
}

export function exportTelemetryFromRepository(
  repo: OpenCodeRepository,
  options?: TelemetryExportOptions,
): TelemetryExportResult {
  const recordTypes: readonly TelemetryRecordType[] =
    options?.recordTypes !== undefined && options.recordTypes.length > 0
      ? ALL_TELEMETRY_RECORD_TYPES.filter((type) =>
          options.recordTypes?.includes(type),
        )
      : ALL_TELEMETRY_RECORD_TYPES;

  const redactionOptions: RedactionOptions = {
    ...options?.redaction,
    strict: options?.redaction?.strict ?? true,
    failOnBlocked: options?.redaction?.failOnBlocked ?? false,
  };

  const details: OpenCodeSessionDetail[] = [];

  if (options?.sessionId !== undefined) {
    const detail = repo.inspectSession(options.sessionId, {
      includeParts: true,
    });
    if (detail === null) {
      throw new TelemetrySessionNotFoundError(options.sessionId);
    }
    details.push(detail);
  } else {
    const summaries = repo.listSessions({
      project: options?.project,
      worktree: options?.worktree,
      sinceMs: options?.sinceMs,
      includeArchived: options?.includeArchived,
      limit: options?.limit ?? DEFAULT_TELEMETRY_LIMIT,
    });
    for (const summary of summaries) {
      const detail = repo.inspectSession(summary.id, { includeParts: true });
      if (detail !== null) {
        details.push(detail);
      }
    }
  }

  const allRecords: TelemetryRecord[] = [];
  const statsBucket: RedactionStats[] = [];
  const allWarnings: SchemaWarning[] = [];

  let sessionsCount = 0;
  let stepsCount = 0;
  let toolCallsCount = 0;
  let interventionsCount = 0;

  for (const detail of details) {
    const extracted = extractSessionTelemetry(detail, {
      recordTypes,
      redaction: redactionOptions,
    });
    allRecords.push(...extracted.records);
    statsBucket.push(extracted.redaction);
    allWarnings.push(...extracted.warnings);
    sessionsCount += extracted.counts.sessions;
    stepsCount += extracted.counts.steps;
    toolCallsCount += extracted.counts.tool_calls;
    interventionsCount += extracted.counts.user_interventions;
  }

  if (details.length === 0 && repo.capabilities.warnings.length > 0) {
    const redactedCapWarnings = redactUnknown<readonly SchemaWarning[]>(
      repo.capabilities.warnings,
      redactionOptions,
    );
    statsBucket.push(redactedCapWarnings.stats);
    allWarnings.push(...redactedCapWarnings.value);
  }

  const redaction =
    statsBucket.length === 0
      ? createEmptyRedactionStats(redactionOptions.strict ?? true)
      : mergeRedactionStats(...statsBucket);

  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    source: TELEMETRY_SOURCE,
    recordTypes,
    records: allRecords,
    counts: {
      total: allRecords.length,
      sessions: sessionsCount,
      steps: stepsCount,
      tool_calls: toolCallsCount,
      user_interventions: interventionsCount,
    },
    redaction,
    warnings: deduplicateWarnings(allWarnings),
  };
}
