import { redactUnknown } from "../redaction.ts";
import {
  hasColumn,
  hasTable,
  probeSchemaCapabilities,
  type AllowedCoreTable,
} from "../sqlite/schema.ts";
import type {
  CoreTableCounts,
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
  ReadOnlyDatabase,
  RedactionOptions,
  RedactionResult,
  SchemaCapabilities,
  SchemaWarning,
  SessionInspectOptions,
  SessionListFilter,
  SqlParam,
} from "../types.ts";
import {
  asNumber,
  asSqliteBoolean,
  asString,
  isRecord,
  type UnknownRecord,
} from "../utils/narrow.ts";

const DEFAULT_SESSION_LIMIT = 20;
const MAX_SESSION_LIMIT = 500;

type RowRecord = UnknownRecord;

function isBinaryValue(value: unknown): boolean {
  return (
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== "undefined" &&
      value instanceof SharedArrayBuffer) ||
    ArrayBuffer.isView(value)
  );
}

function parseJsonSafe(
  raw: unknown,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: string; readonly error: string } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  if (isBinaryValue(raw)) {
    return {
      ok: false,
      code: "BINARY_BLOB_UNSUPPORTED",
      error: "Unexpected binary BLOB payload (omitted fail-closed).",
    };
  }
  if (typeof raw !== "string") {
    return { ok: true, value: raw };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: null };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return { ok: true, value: parsed };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return {
        ok: false,
        code: "MALFORMED_JSON",
        error: "invalid JSON syntax",
      };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, code: "MALFORMED_JSON", error: detail };
  }
}

function normalizeMessageType(rawType: string): OpenCodeMessageType {
  const lower = rawType.toLowerCase();
  if (
    lower === "user" ||
    lower === "assistant" ||
    lower === "compaction" ||
    lower === "idle" ||
    lower === "synthetic" ||
    lower === "system" ||
    lower === "agent-switched" ||
    lower === "model-switched" ||
    lower === "location-switched" ||
    lower === "skill" ||
    lower === "shell"
  ) {
    return lower;
  }
  return "unknown";
}

function normalizeToolInput(value: unknown): OpenCodeToolInput {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  if (isRecord(value)) {
    return value;
  }
  return JSON.stringify(value);
}

function normalizePartKind(rawType: string): OpenCodePartKind {
  const lower = rawType.toLowerCase();
  if (lower === "text" || lower === "reasoning" || lower === "tool") {
    return lower;
  }
  return "unknown";
}

function readTrimmedString(value: unknown): string | null {
  const raw = asString(value);
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function formatModelRecord(value: UnknownRecord): string | null {
  const provider =
    readTrimmedString(value["providerID"]) ??
    readTrimmedString(value["providerId"]);
  const model =
    readTrimmedString(value["modelID"]) ??
    readTrimmedString(value["modelId"]) ??
    readTrimmedString(value["id"]) ??
    readTrimmedString(value["name"]);

  if (provider !== null && model !== null) {
    if (model.startsWith(`${provider}/`)) {
      return model;
    }
    return `${provider}/${model}`;
  }
  if (model !== null) {
    return model;
  }
  return null;
}

export function formatModelValue(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) {
          return formatModelRecord(parsed);
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          throw error;
        }
        return trimmed;
      }
    }
    return trimmed;
  }
  if (isRecord(value)) {
    return formatModelRecord(value);
  }
  return null;
}

function parseTokenUsage(value: unknown): OpenCodeTokenUsage | null {
  if (!isRecord(value)) {
    return null;
  }
  const cacheObj = isRecord(value["cache"]) ? value["cache"] : null;
  const input = asNumber(value["input"]);
  const output = asNumber(value["output"]);
  const reasoning = asNumber(value["reasoning"]);
  const cacheRead =
    asNumber(value["cacheRead"]) ??
    asNumber(value["cache_read"]) ??
    (cacheObj !== null ? asNumber(cacheObj["read"]) : null);
  const cacheWrite =
    asNumber(value["cacheWrite"]) ??
    asNumber(value["cache_write"]) ??
    (cacheObj !== null ? asNumber(cacheObj["write"]) : null);

  if (
    input === null &&
    output === null &&
    reasoning === null &&
    cacheRead === null &&
    cacheWrite === null
  ) {
    return null;
  }

  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
  };
}

function extractFiles(value: unknown): readonly OpenCodeFileAttachment[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const files: OpenCodeFileAttachment[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      continue;
    }
    const name =
      asString(item["name"]) ??
      asString(item["filename"]) ??
      asString(item["path"]);
    const mime =
      asString(item["mime"]) ??
      asString(item["mimeType"]) ??
      asString(item["mediaType"]);
    if (name !== null || mime !== null) {
      files.push({ name, mime });
    }
  }
  return files;
}

function extractSkills(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const skills: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim().length > 0) {
      skills.push(item);
    } else if (isRecord(item)) {
      const label = asString(item["name"]) ?? asString(item["id"]);
      if (label !== null && label.trim().length > 0) {
        skills.push(label);
      }
    }
  }
  return skills;
}

function extractOutputTexts(value: unknown): readonly string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  const texts: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      texts.push(item);
    } else if (isRecord(item)) {
      const text =
        asString(item["text"]) ??
        asString(item["output"]) ??
        asString(item["content"]);
      if (text !== null) {
        texts.push(text);
      }
    }
  }
  return texts;
}

function extractToolError(value: unknown): OpenCodeToolError | null {
  if (typeof value === "string" && value.trim().length > 0) {
    return { name: null, message: value };
  }
  if (isRecord(value)) {
    const message =
      asString(value["message"]) ??
      asString(value["error"]) ??
      asString(value["detail"]);
    const name = asString(value["name"]) ?? asString(value["code"]);
    if (message !== null) {
      return { name, message };
    }
    if (name !== null) {
      return { name, message: name };
    }
  }
  return null;
}

function colSelect(
  capabilities: SchemaCapabilities,
  table: AllowedCoreTable,
  tableAlias: string,
  column: string,
  outputAlias: string = column,
): string {
  if (hasColumn(capabilities, table, column)) {
    return `${tableAlias}."${column}" AS "${outputAlias}"`;
  }
  return `NULL AS "${outputAlias}"`;
}

function parseSandboxes(raw: unknown): readonly string[] {
  const parsed = parseJsonSafe(raw);
  if (!parsed.ok || !Array.isArray(parsed.value)) {
    return [];
  }
  const items: string[] = [];
  for (const entry of parsed.value) {
    if (typeof entry === "string") {
      items.push(entry);
    }
  }
  return items;
}

interface PartMeta {
  readonly messageId: string;
  readonly sessionId: string;
  readonly ordinal: number;
  readonly rowType: string;
  readonly rowCallId: string | null;
  readonly timeCreated: number | null;
  readonly timeUpdated: number | null;
  readonly parseWarning: string | null;
}

function parsePartObject(
  meta: PartMeta,
  dataObj: RowRecord | null,
): OpenCodePart {
  let type = meta.rowType;
  let callId = meta.rowCallId;

  if (type.length === 0 && dataObj !== null) {
    type = asString(dataObj["type"]) ?? "unknown";
  }
  if (type.length === 0) {
    type = "unknown";
  }

  if (callId === null && dataObj !== null) {
    callId = asString(dataObj["callID"]) ?? asString(dataObj["callId"]);
  }

  const rawKind = normalizePartKind(type);
  let text: string | null = null;
  let tool: OpenCodeToolState | null = null;

  if (dataObj !== null) {
    if (rawKind === "text" || rawKind === "reasoning") {
      text =
        asString(dataObj["text"]) ??
        asString(dataObj["reasoning"]) ??
        asString(dataObj["content"]);
    } else if (rawKind === "tool") {
      const stateObj = isRecord(dataObj["state"]) ? dataObj["state"] : null;
      const timeObj = isRecord(dataObj["time"])
        ? dataObj["time"]
        : stateObj !== null && isRecord(stateObj["time"])
          ? stateObj["time"]
          : null;

      const toolId =
        asString(dataObj["id"]) ??
        asString(dataObj["callID"]) ??
        asString(dataObj["callId"]) ??
        callId;
      const toolName =
        asString(dataObj["tool"]) ?? asString(dataObj["name"]) ?? "unknown";
      const executed =
        asSqliteBoolean(dataObj["executed"]) ??
        (stateObj !== null ? asSqliteBoolean(stateObj["executed"]) : null);
      const status =
        asString(dataObj["status"]) ??
        (stateObj !== null ? asString(stateObj["status"]) : null);
      const rawInput =
        dataObj["input"] !== undefined
          ? dataObj["input"]
          : stateObj !== null && stateObj["input"] !== undefined
            ? stateObj["input"]
            : null;
      const input = normalizeToolInput(rawInput);
      const rawOutput =
        dataObj["output"] ??
        dataObj["outputs"] ??
        dataObj["content"] ??
        (stateObj !== null
          ? (stateObj["output"] ??
              stateObj["outputs"] ??
              stateObj["content"] ??
              null)
          : null);
      const outputTexts = extractOutputTexts(rawOutput);
      const metadata =
        dataObj["metadata"] !== undefined
          ? dataObj["metadata"]
          : stateObj !== null && stateObj["metadata"] !== undefined
            ? stateObj["metadata"]
            : null;
      const error =
        extractToolError(dataObj["error"]) ??
        (stateObj !== null ? extractToolError(stateObj["error"]) : null);
      const timeStart = timeObj !== null ? asNumber(timeObj["start"]) : null;
      const timeEnd = timeObj !== null ? asNumber(timeObj["end"]) : null;

      tool = {
        id: toolId,
        name: toolName,
        executed,
        status,
        input,
        outputTexts,
        metadata,
        error,
        timeStart,
        timeEnd,
      };
    } else {
      text = asString(dataObj["text"]);
    }
  }

  return {
    messageId: meta.messageId,
    sessionId: meta.sessionId,
    ordinal: meta.ordinal,
    type,
    callId,
    timeCreated: meta.timeCreated,
    timeUpdated: meta.timeUpdated,
    text,
    tool,
    rawKind,
    parseWarning: meta.parseWarning,
  };
}

function parsePartRow(
  row: RowRecord,
  fallbackOrdinal: number,
  warnings: SchemaWarning[],
): OpenCodePart {
  const messageId = asString(row["message_id"]) ?? "";
  const sessionId = asString(row["session_id"]) ?? "";
  const ordinal = asNumber(row["ordinal"]) ?? fallbackOrdinal;
  const timeCreated = asNumber(row["time_created"]);
  const timeUpdated = asNumber(row["time_updated"]);
  const rowType = asString(row["type"]) ?? "";
  const rowCallId = asString(row["call_id"]);

  const parsedData = parseJsonSafe(row["data"]);
  let parseWarning: string | null = null;
  let dataObj: RowRecord | null = null;

  if (!parsedData.ok) {
    parseWarning = `Malformed JSON in session_part.data (message=${messageId}, ordinal=${ordinal}): ${parsedData.error}`;
    warnings.push({
      code: parsedData.code,
      table: "session_part",
      column: "data",
      message: parseWarning,
    });
  } else if (isRecord(parsedData.value)) {
    dataObj = parsedData.value;
  }

  return parsePartObject(
    {
      messageId,
      sessionId,
      ordinal,
      rowType,
      rowCallId,
      timeCreated,
      timeUpdated,
      parseWarning,
    },
    dataObj,
  );
}

function parseInlineAssistantContent(
  content: readonly unknown[],
  messageId: string,
  sessionId: string,
  timeCreated: number | null,
  timeUpdated: number | null,
): readonly OpenCodePart[] {
  const inlineParts: OpenCodePart[] = [];
  for (let idx = 0; idx < content.length; idx += 1) {
    const item = content[idx];
    if (isRecord(item)) {
      inlineParts.push(
        parsePartObject(
          {
            messageId,
            sessionId,
            ordinal: idx,
            rowType: asString(item["type"]) ?? "",
            rowCallId:
              asString(item["callID"]) ?? asString(item["callId"]),
            timeCreated,
            timeUpdated,
            parseWarning: null,
          },
          item,
        ),
      );
    } else if (typeof item === "string") {
      inlineParts.push({
        messageId,
        sessionId,
        ordinal: idx,
        type: "text",
        callId: null,
        timeCreated,
        timeUpdated,
        text: item,
        tool: null,
        rawKind: "text",
        parseWarning: null,
      });
    }
  }
  return inlineParts;
}

function parseMessageRow(
  row: RowRecord,
  parts: readonly OpenCodePart[],
  includeParts: boolean,
  warnings: SchemaWarning[],
): OpenCodeMessage {
  const id = asString(row["id"]) ?? "";
  const sessionId = asString(row["session_id"]) ?? "";
  const seq = asNumber(row["seq"]);
  const timeCreated = asNumber(row["time_created"]);
  const timeUpdated = asNumber(row["time_updated"]);

  const parsedData = parseJsonSafe(row["data"]);
  let parseWarning: string | null = null;
  let dataObj: RowRecord | null = null;

  if (!parsedData.ok) {
    parseWarning = `Malformed JSON in session_message.data (message=${id}): ${parsedData.error}`;
    warnings.push({
      code: parsedData.code,
      table: "session_message",
      column: "data",
      message: parseWarning,
    });
  } else if (isRecord(parsedData.value)) {
    dataObj = parsedData.value;
  }

  let type = asString(row["type"]) ?? "";
  if (type.length === 0 && dataObj !== null) {
    type = asString(dataObj["role"]) ?? asString(dataObj["type"]) ?? "unknown";
  }
  if (type.length === 0) {
    type = "unknown";
  }

  const normalizedType = normalizeMessageType(type);
  const metadataObj =
    dataObj !== null && isRecord(dataObj["metadata"])
      ? dataObj["metadata"]
      : null;
  const timeObj =
    dataObj !== null && isRecord(dataObj["time"]) ? dataObj["time"] : null;

  let text: string | null = null;
  let description: string | null = null;
  let agent: string | null = null;
  let model: string | null = null;
  let finish: string | null = null;
  let cost: number | null = null;
  let tokens: OpenCodeTokenUsage | null = null;
  let summary: string | null = null;
  let reason: string | null = null;
  let status: string | null = null;
  let keepMessageId: string | null = null;
  let outcome: string | null = null;
  let files: readonly OpenCodeFileAttachment[] = [];
  let skills: readonly string[] = [];
  let timeCompleted: number | null = null;

  if (dataObj !== null) {
    const legacyModel = formatModelRecord({
      providerID: dataObj["providerID"],
      providerId: dataObj["providerId"],
      modelID: dataObj["modelID"],
      modelId: dataObj["modelId"],
    });

    if (normalizedType === "user") {
      text = asString(dataObj["text"]);
      files = extractFiles(dataObj["files"]);
      skills = extractSkills(dataObj["skills"]);
      agent =
        (metadataObj !== null ? asString(metadataObj["agent"]) : null) ??
        asString(dataObj["agent"]);
      model =
        formatModelValue(
          metadataObj !== null ? metadataObj["model"] : undefined,
        ) ??
        formatModelValue(dataObj["model"]) ??
        legacyModel;
    } else if (normalizedType === "assistant") {
      agent =
        asString(dataObj["agent"]) ??
        (metadataObj !== null ? asString(metadataObj["agent"]) : null);
      model =
        formatModelValue(dataObj["model"]) ??
        formatModelValue(
          metadataObj !== null ? metadataObj["model"] : undefined,
        ) ??
        legacyModel;
      finish = asString(dataObj["finish"]);
      cost = asNumber(dataObj["cost"]);
      tokens = parseTokenUsage(dataObj["tokens"]);
      timeCompleted =
        timeObj !== null ? asNumber(timeObj["completed"]) : null;
      text = asString(dataObj["text"]);
    } else if (normalizedType === "compaction") {
      agent =
        asString(dataObj["agent"]) ??
        (metadataObj !== null ? asString(metadataObj["agent"]) : null);
      model =
        formatModelValue(dataObj["model"]) ??
        formatModelValue(
          metadataObj !== null ? metadataObj["model"] : undefined,
        ) ??
        legacyModel;
      summary = asString(dataObj["summary"]);
      reason = asString(dataObj["reason"]);
      status = asString(dataObj["status"]);
      cost = asNumber(dataObj["cost"]);
      tokens = parseTokenUsage(dataObj["tokens"]);
      keepMessageId =
        (metadataObj !== null
          ? (asString(metadataObj["keepID"]) ??
            asString(metadataObj["keepId"]))
          : null) ??
        asString(dataObj["keepID"]) ??
        asString(dataObj["keepId"]);
    } else if (normalizedType === "idle") {
      outcome = asString(dataObj["outcome"]);
    } else if (
      normalizedType === "synthetic" ||
      normalizedType === "system"
    ) {
      description = asString(dataObj["description"]);
      text = asString(dataObj["text"]);
    } else if (normalizedType === "agent-switched") {
      agent = asString(dataObj["agent"]) ?? asString(dataObj["to"]);
      description = asString(dataObj["description"]);
      text = asString(dataObj["text"]);
    } else if (normalizedType === "model-switched") {
      model =
        formatModelValue(dataObj["model"]) ??
        formatModelValue(dataObj["to"]) ??
        legacyModel;
      description = asString(dataObj["description"]);
      text = asString(dataObj["text"]);
    } else if (normalizedType === "location-switched") {
      text =
        asString(dataObj["text"]) ??
        asString(dataObj["directory"]) ??
        asString(dataObj["location"]);
      description = asString(dataObj["description"]);
    } else if (normalizedType === "skill") {
      const explicitSkills = extractSkills(dataObj["skills"]);
      const singleSkill = asString(dataObj["name"]) ?? asString(dataObj["skill"]);
      skills =
        explicitSkills.length > 0
          ? explicitSkills
          : singleSkill !== null && singleSkill.trim().length > 0
            ? [singleSkill]
            : [];
      description = asString(dataObj["description"]);
      text = asString(dataObj["text"]);
    } else if (normalizedType === "shell") {
      text = asString(dataObj["command"]) ?? asString(dataObj["text"]);
      description = asString(dataObj["description"]);
      outcome = asString(dataObj["outcome"]);
    } else {
      text = asString(dataObj["text"]);
      description = asString(dataObj["description"]);
    }
  }

  let resolvedParts: readonly OpenCodePart[] = parts;
  if (
    includeParts &&
    normalizedType === "assistant" &&
    resolvedParts.length === 0 &&
    dataObj !== null &&
    Array.isArray(dataObj["content"]) &&
    dataObj["content"].length > 0
  ) {
    resolvedParts = parseInlineAssistantContent(
      dataObj["content"],
      id,
      sessionId,
      timeCreated,
      timeUpdated,
    );
  }

  return {
    id,
    sessionId,
    type,
    normalizedType,
    seq,
    timeCreated,
    timeUpdated,
    text,
    description,
    agent,
    model,
    finish,
    cost,
    tokens,
    summary,
    reason,
    status,
    keepMessageId,
    outcome,
    files,
    skills,
    timeCompleted,
    parts: resolvedParts,
    parseWarning,
  };
}

function mapSessionSummaryRow(
  row: RowRecord,
  counts: {
    readonly messageCount: number | null;
    readonly compactionCount: number | null;
  },
): OpenCodeSessionSummary {
  const timeArchived = asNumber(row["time_archived"]);
  return {
    id: asString(row["id"]) ?? "",
    projectId: asString(row["project_id"]),
    projectName: asString(row["project_name"]),
    projectWorktree: asString(row["project_worktree"]),
    workspaceId: asString(row["workspace_id"]),
    parentId: asString(row["parent_id"]),
    forkSessionId: asString(row["fork_session_id"]),
    slug: asString(row["slug"]),
    directory: asString(row["directory"]),
    path: asString(row["path"]),
    worktreeStrategy: asString(row["worktree_strategy"]),
    title: asString(row["title"]),
    version: asString(row["version"]),
    shareUrl: asString(row["share_url"]),
    summaryAdditions: asNumber(row["summary_additions"]),
    summaryDeletions: asNumber(row["summary_deletions"]),
    summaryFiles: asNumber(row["summary_files"]),
    agent: asString(row["agent"]),
    model: formatModelValue(row["model"]),
    cost: asNumber(row["cost"]),
    tokens: {
      input: asNumber(row["tokens_input"]),
      output: asNumber(row["tokens_output"]),
      reasoning: asNumber(row["tokens_reasoning"]),
      cacheRead: asNumber(row["tokens_cache_read"]),
      cacheWrite: asNumber(row["tokens_cache_write"]),
    },
    timeCreated: asNumber(row["time_created"]),
    timeUpdated: asNumber(row["time_updated"]),
    timeIdle: asNumber(row["time_idle"]),
    idleOutcome: asString(row["idle_outcome"]),
    timeCompacting: asNumber(row["time_compacting"]),
    timeArchived,
    timeSuspended: asNumber(row["time_suspended"]),
    timeBusy: asNumber(row["time_busy"]),
    messageCount: counts.messageCount,
    compactionCount: counts.compactionCount,
    isArchived: timeArchived !== null,
  };
}

export class OpenCodeRepository {
  readonly capabilities: SchemaCapabilities;
  private readonly db: ReadOnlyDatabase;

  constructor(db: ReadOnlyDatabase) {
    this.db = db;
    this.capabilities = probeSchemaCapabilities(db);
  }

  private getSessionTableName(): "session_v2" | "session" | null {
    if (hasTable(this.capabilities, "session_v2")) {
      return "session_v2";
    }
    if (hasTable(this.capabilities, "session")) {
      return "session";
    }
    return null;
  }

  private getMessageTableName(): "session_message" | "message" | null {
    if (hasTable(this.capabilities, "session_message")) {
      return "session_message";
    }
    if (hasTable(this.capabilities, "message")) {
      return "message";
    }
    return null;
  }

  private getPartTableName(): "session_part" | "part" | null {
    if (hasTable(this.capabilities, "session_part")) {
      return "session_part";
    }
    if (hasTable(this.capabilities, "part")) {
      return "part";
    }
    return null;
  }

  private buildSessionSelectClause(
    sessionTable: "session_v2" | "session",
    includeExtraColumns: boolean,
  ): { readonly selectSql: string; readonly joinSql: string } {
    const caps = this.capabilities;
    const hasProjectTable =
      hasTable(caps, "project") &&
      hasColumn(caps, "project", "id") &&
      hasColumn(caps, sessionTable, "project_id");
    const hasWorktreeTable =
      hasTable(caps, "worktree") &&
      hasColumn(caps, "worktree", "project_id") &&
      hasColumn(caps, "worktree", "directory") &&
      hasColumn(caps, sessionTable, "project_id") &&
      hasColumn(caps, sessionTable, "directory");

    const columns: string[] = [
      colSelect(caps, sessionTable, "s", "id"),
      colSelect(caps, sessionTable, "s", "project_id"),
      hasProjectTable
        ? colSelect(caps, "project", "p", "name", "project_name")
        : 'NULL AS "project_name"',
      hasProjectTable
        ? colSelect(caps, "project", "p", "worktree", "project_worktree")
        : 'NULL AS "project_worktree"',
      colSelect(caps, sessionTable, "s", "workspace_id"),
      colSelect(caps, sessionTable, "s", "parent_id"),
      colSelect(caps, sessionTable, "s", "fork_session_id"),
      colSelect(caps, sessionTable, "s", "slug"),
      colSelect(caps, sessionTable, "s", "directory"),
      colSelect(caps, sessionTable, "s", "path"),
      hasWorktreeTable
        ? colSelect(caps, "worktree", "w", "strategy", "worktree_strategy")
        : 'NULL AS "worktree_strategy"',
      colSelect(caps, sessionTable, "s", "title"),
      colSelect(caps, sessionTable, "s", "version"),
      colSelect(caps, sessionTable, "s", "share_url"),
      colSelect(caps, sessionTable, "s", "summary_additions"),
      colSelect(caps, sessionTable, "s", "summary_deletions"),
      colSelect(caps, sessionTable, "s", "summary_files"),
      colSelect(caps, sessionTable, "s", "agent"),
      colSelect(caps, sessionTable, "s", "model"),
      colSelect(caps, sessionTable, "s", "cost"),
      colSelect(caps, sessionTable, "s", "tokens_input"),
      colSelect(caps, sessionTable, "s", "tokens_output"),
      colSelect(caps, sessionTable, "s", "tokens_reasoning"),
      colSelect(caps, sessionTable, "s", "tokens_cache_read"),
      colSelect(caps, sessionTable, "s", "tokens_cache_write"),
      colSelect(caps, sessionTable, "s", "time_created"),
      colSelect(caps, sessionTable, "s", "time_updated"),
      colSelect(caps, sessionTable, "s", "time_idle"),
      colSelect(caps, sessionTable, "s", "idle_outcome"),
      colSelect(caps, sessionTable, "s", "time_compacting"),
      colSelect(caps, sessionTable, "s", "time_archived"),
      colSelect(caps, sessionTable, "s", "time_suspended"),
      colSelect(caps, sessionTable, "s", "time_busy"),
    ];

    if (includeExtraColumns) {
      columns.push(
        colSelect(caps, sessionTable, "s", "summary_diffs"),
        colSelect(caps, sessionTable, "s", "metadata"),
      );
    }

    const joins: string[] = [];
    if (hasProjectTable) {
      joins.push('LEFT JOIN "project" p ON p."id" = s."project_id"');
    }
    if (hasWorktreeTable) {
      joins.push(
        'LEFT JOIN "worktree" w ON w."project_id" = s."project_id" AND w."directory" = s."directory"',
      );
    }

    return {
      selectSql: columns.join(", "),
      joinSql: joins.join(" "),
    };
  }

  private loadMessageCountsBySession(
    sessionIds: readonly string[],
  ): ReadonlyMap<
    string,
    {
      readonly messageCount: number | null;
      readonly compactionCount: number | null;
    }
  > {
    const result = new Map<
      string,
      {
        readonly messageCount: number | null;
        readonly compactionCount: number | null;
      }
    >();

    if (sessionIds.length === 0) {
      return result;
    }

    const messageTable = this.getMessageTableName();
    if (
      messageTable === null ||
      !hasColumn(this.capabilities, messageTable, "session_id")
    ) {
      for (const id of sessionIds) {
        result.set(id, { messageCount: null, compactionCount: null });
      }
      return result;
    }

    const hasTypeCol = hasColumn(this.capabilities, messageTable, "type");
    for (const id of sessionIds) {
      result.set(id, {
        messageCount: 0,
        compactionCount: hasTypeCol ? 0 : null,
      });
    }

    const placeholders = sessionIds.map(() => "?").join(", ");
    const compactionExpr = hasTypeCol
      ? `SUM(CASE WHEN "type" = 'compaction' THEN 1 ELSE 0 END) AS "compaction_count"`
      : 'NULL AS "compaction_count"';

    const rows = this.db.queryAll(
      `SELECT "session_id", COUNT(*) AS "message_count", ${compactionExpr} FROM "${messageTable}" WHERE "session_id" IN (${placeholders}) GROUP BY "session_id";`,
      sessionIds,
    );

    for (const row of rows) {
      const sid = asString(row["session_id"]);
      if (sid === null) {
        continue;
      }
      result.set(sid, {
        messageCount: asNumber(row["message_count"]) ?? 0,
        compactionCount: hasTypeCol
          ? (asNumber(row["compaction_count"]) ?? 0)
          : null,
      });
    }

    return result;
  }

  listProjects(): readonly OpenCodeProject[] {
    if (!hasTable(this.capabilities, "project")) {
      return [];
    }
    const caps = this.capabilities;
    const selectCols = [
      colSelect(caps, "project", "p", "id"),
      colSelect(caps, "project", "p", "worktree"),
      colSelect(caps, "project", "p", "vcs"),
      colSelect(caps, "project", "p", "name"),
      colSelect(caps, "project", "p", "time_created"),
      colSelect(caps, "project", "p", "time_updated"),
      colSelect(caps, "project", "p", "time_initialized"),
      colSelect(caps, "project", "p", "time_active"),
      colSelect(caps, "project", "p", "time_archived"),
      colSelect(caps, "project", "p", "sandboxes"),
    ].join(", ");

    const orderBy = hasColumn(caps, "project", "time_updated")
      ? 'ORDER BY p."time_updated" DESC, p."id" ASC'
      : 'ORDER BY p."id" ASC';

    const rows = this.db.queryAll(
      `SELECT ${selectCols} FROM "project" p ${orderBy};`,
    );

    return rows.map((row) => ({
      id: asString(row["id"]) ?? "",
      worktree: asString(row["worktree"]),
      vcs: asString(row["vcs"]),
      name: asString(row["name"]),
      timeCreated: asNumber(row["time_created"]),
      timeUpdated: asNumber(row["time_updated"]),
      timeInitialized: asNumber(row["time_initialized"]),
      timeActive: asNumber(row["time_active"]),
      timeArchived: asNumber(row["time_archived"]),
      sandboxes: parseSandboxes(row["sandboxes"]),
    }));
  }

  listWorktrees(projectId?: string): readonly OpenCodeWorktree[] {
    if (!hasTable(this.capabilities, "worktree")) {
      return [];
    }
    const caps = this.capabilities;
    const selectCols = [
      colSelect(caps, "worktree", "w", "project_id"),
      colSelect(caps, "worktree", "w", "directory"),
      colSelect(caps, "worktree", "w", "strategy"),
      colSelect(caps, "worktree", "w", "time_created"),
    ].join(", ");

    const params: SqlParam[] = [];
    let whereSql = "";
    if (
      projectId !== undefined &&
      projectId.trim().length > 0 &&
      hasColumn(caps, "worktree", "project_id")
    ) {
      whereSql = 'WHERE w."project_id" = ?';
      params.push(projectId);
    }

    const orderParts: string[] = [];
    if (hasColumn(caps, "worktree", "time_created")) {
      orderParts.push('w."time_created" DESC');
    }
    if (hasColumn(caps, "worktree", "directory")) {
      orderParts.push('w."directory" ASC');
    }
    const orderSql =
      orderParts.length > 0 ? `ORDER BY ${orderParts.join(", ")}` : "";

    const rows = this.db.queryAll(
      `SELECT ${selectCols} FROM "worktree" w ${whereSql} ${orderSql};`,
      params,
    );

    return rows.map((row) => ({
      projectId: asString(row["project_id"]) ?? "",
      directory: asString(row["directory"]) ?? "",
      strategy: asString(row["strategy"]),
      timeCreated: asNumber(row["time_created"]),
    }));
  }

  listSessions(filter?: SessionListFilter): readonly OpenCodeSessionSummary[] {
    const sessionTable = this.getSessionTableName();
    if (sessionTable === null) {
      return [];
    }

    const rawLimit = filter?.limit ?? DEFAULT_SESSION_LIMIT;
    const limit = Math.max(
      1,
      Math.min(MAX_SESSION_LIMIT, Math.floor(rawLimit)),
    );

    return this.db.runInReadTransaction(() => {
      const caps = this.capabilities;
      const { selectSql, joinSql } = this.buildSessionSelectClause(
        sessionTable,
        false,
      );
      const whereClauses: string[] = [];
      const params: SqlParam[] = [];

      if (
        filter?.includeArchived !== true &&
        hasColumn(caps, sessionTable, "time_archived")
      ) {
        whereClauses.push('s."time_archived" IS NULL');
      }

      if (
        filter?.sinceMs !== undefined &&
        Number.isFinite(filter.sinceMs) &&
        hasColumn(caps, sessionTable, "time_updated")
      ) {
        whereClauses.push('s."time_updated" >= ?');
        params.push(filter.sinceMs);
      }

      if (filter?.project !== undefined && filter.project.trim().length > 0) {
        const needle = filter.project.trim().toLowerCase();
        const projectClauses: string[] = [];

        if (hasColumn(caps, sessionTable, "project_id")) {
          projectClauses.push('INSTR(LOWER(COALESCE(s."project_id", \'\')), ?) > 0');
          params.push(needle);
        }
        if (hasColumn(caps, sessionTable, "slug")) {
          projectClauses.push('INSTR(LOWER(COALESCE(s."slug", \'\')), ?) > 0');
          params.push(needle);
        }
        if (
          hasTable(caps, "project") &&
          hasColumn(caps, "project", "id") &&
          hasColumn(caps, sessionTable, "project_id")
        ) {
          if (hasColumn(caps, "project", "name")) {
            projectClauses.push('INSTR(LOWER(COALESCE(p."name", \'\')), ?) > 0');
            params.push(needle);
          }
          if (hasColumn(caps, "project", "worktree")) {
            projectClauses.push(
              'INSTR(LOWER(COALESCE(p."worktree", \'\')), ?) > 0',
            );
            params.push(needle);
          }
        }

        if (projectClauses.length > 0) {
          whereClauses.push(`(${projectClauses.join(" OR ")})`);
        }
      }

      if (filter?.worktree !== undefined && filter.worktree.trim().length > 0) {
        const needle = filter.worktree.trim().toLowerCase();
        const worktreeClauses: string[] = [];

        if (hasColumn(caps, sessionTable, "directory")) {
          worktreeClauses.push(
            'INSTR(LOWER(COALESCE(s."directory", \'\')), ?) > 0',
          );
          params.push(needle);
        }
        if (
          hasTable(caps, "worktree") &&
          hasColumn(caps, "worktree", "directory") &&
          hasColumn(caps, "worktree", "project_id") &&
          hasColumn(caps, sessionTable, "project_id") &&
          hasColumn(caps, sessionTable, "directory")
        ) {
          worktreeClauses.push(
            'INSTR(LOWER(COALESCE(w."directory", \'\')), ?) > 0',
          );
          params.push(needle);
        }

        if (worktreeClauses.length > 0) {
          whereClauses.push(`(${worktreeClauses.join(" OR ")})`);
        }
      }

      const whereSql =
        whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
      const orderSql = hasColumn(caps, sessionTable, "time_updated")
        ? 'ORDER BY s."time_updated" DESC, s."id" ASC'
        : 'ORDER BY s."id" ASC';

      params.push(limit);

      const rows = this.db.queryAll(
        `SELECT ${selectSql} FROM "${sessionTable}" s ${joinSql} ${whereSql} ${orderSql} LIMIT ?;`,
        params,
      );

      const sessionIds = rows
        .map((row) => asString(row["id"]))
        .filter((id): id is string => id !== null && id.length > 0);
      const countMap = this.loadMessageCountsBySession(sessionIds);

      return rows.map((row) => {
        const id = asString(row["id"]) ?? "";
        const counts = countMap.get(id) ?? {
          messageCount: null,
          compactionCount: null,
        };
        return mapSessionSummaryRow(row, counts);
      });
    });
  }

  inspectSession(
    sessionId: string,
    options?: SessionInspectOptions,
  ): OpenCodeSessionDetail | null {
    const sessionTable = this.getSessionTableName();
    if (sessionTable === null) {
      return null;
    }

    return this.db.runInReadTransaction(() => {
      const caps = this.capabilities;
      const { selectSql, joinSql } = this.buildSessionSelectClause(
        sessionTable,
        true,
      );

      const sessionRow = this.db.queryGet(
        `SELECT ${selectSql} FROM "${sessionTable}" s ${joinSql} WHERE s."id" = ? LIMIT 1;`,
        [sessionId],
      );

      if (sessionRow === null) {
        return null;
      }

      const warnings: SchemaWarning[] = [...caps.warnings];

      const summaryDiffsParsed = parseJsonSafe(sessionRow["summary_diffs"]);
      if (!summaryDiffsParsed.ok) {
        warnings.push({
          code: summaryDiffsParsed.code,
          table: sessionTable,
          column: "summary_diffs",
          message: `Malformed JSON in ${sessionTable}.summary_diffs (session=${sessionId}): ${summaryDiffsParsed.error}`,
        });
      }

      const metadataParsed = parseJsonSafe(sessionRow["metadata"]);
      if (!metadataParsed.ok) {
        warnings.push({
          code: metadataParsed.code,
          table: sessionTable,
          column: "metadata",
          message: `Malformed JSON in ${sessionTable}.metadata (session=${sessionId}): ${metadataParsed.error}`,
        });
      }

      const countMap = this.loadMessageCountsBySession([sessionId]);
      const counts = countMap.get(sessionId) ?? {
        messageCount: null,
        compactionCount: null,
      };
      const session = mapSessionSummaryRow(sessionRow, counts);

      let worktree: OpenCodeWorktree | null = null;
      if (
        hasTable(caps, "worktree") &&
        session.projectId !== null &&
        session.directory !== null &&
        hasColumn(caps, "worktree", "project_id") &&
        hasColumn(caps, "worktree", "directory")
      ) {
        const wtSelect = [
          colSelect(caps, "worktree", "w", "project_id"),
          colSelect(caps, "worktree", "w", "directory"),
          colSelect(caps, "worktree", "w", "strategy"),
          colSelect(caps, "worktree", "w", "time_created"),
        ].join(", ");
        const wtRow = this.db.queryGet(
          `SELECT ${wtSelect} FROM "worktree" w WHERE w."project_id" = ? AND w."directory" = ? LIMIT 1;`,
          [session.projectId, session.directory],
        );
        if (wtRow !== null) {
          worktree = {
            projectId: asString(wtRow["project_id"]) ?? session.projectId,
            directory: asString(wtRow["directory"]) ?? session.directory,
            strategy: asString(wtRow["strategy"]),
            timeCreated: asNumber(wtRow["time_created"]),
          };
        }
      }

      const messages: OpenCodeMessage[] = [];
      const messageTable = this.getMessageTableName();

      if (
        messageTable !== null &&
        hasColumn(caps, messageTable, "session_id")
      ) {
        const msgSelect = [
          colSelect(caps, messageTable, "m", "id"),
          colSelect(caps, messageTable, "m", "session_id"),
          colSelect(caps, messageTable, "m", "type"),
          colSelect(caps, messageTable, "m", "seq"),
          colSelect(caps, messageTable, "m", "time_created"),
          colSelect(caps, messageTable, "m", "time_updated"),
          colSelect(caps, messageTable, "m", "data"),
        ].join(", ");

        const orderPieces: string[] = [];
        if (hasColumn(caps, messageTable, "seq")) {
          orderPieces.push(
            'CASE WHEN m."seq" IS NULL THEN 1 ELSE 0 END ASC',
            'm."seq" ASC',
          );
        }
        if (hasColumn(caps, messageTable, "time_created")) {
          orderPieces.push('m."time_created" ASC');
        }
        if (hasColumn(caps, messageTable, "id")) {
          orderPieces.push('m."id" ASC');
        }
        const orderSql =
          orderPieces.length > 0 ? `ORDER BY ${orderPieces.join(", ")}` : "";

        const msgParams: SqlParam[] = [sessionId];
        let limitSql = "";
        if (
          options?.maxMessages !== undefined &&
          Number.isFinite(options.maxMessages) &&
          options.maxMessages > 0
        ) {
          limitSql = "LIMIT ?";
          msgParams.push(Math.floor(options.maxMessages));
        }

        const msgRows = this.db.queryAll(
          `SELECT ${msgSelect} FROM "${messageTable}" m WHERE m."session_id" = ? ${orderSql} ${limitSql};`,
          msgParams,
        );

        const partsByMessageId = new Map<string, OpenCodePart[]>();
        const includeParts = options?.includeParts !== false;
        const partTable = this.getPartTableName();

        if (
          includeParts &&
          partTable !== null &&
          msgRows.length > 0 &&
          hasColumn(caps, partTable, "message_id")
        ) {
          const partSelect = [
            colSelect(caps, partTable, "pt", "message_id"),
            colSelect(caps, partTable, "pt", "session_id"),
            colSelect(caps, partTable, "pt", "ordinal"),
            colSelect(caps, partTable, "pt", "type"),
            colSelect(caps, partTable, "pt", "call_id"),
            colSelect(caps, partTable, "pt", "time_created"),
            colSelect(caps, partTable, "pt", "time_updated"),
            colSelect(caps, partTable, "pt", "data"),
          ].join(", ");

          const partOrderPieces: string[] = [];
          if (hasColumn(caps, partTable, "ordinal")) {
            partOrderPieces.push('pt."ordinal" ASC');
          }
          if (hasColumn(caps, partTable, "time_created")) {
            partOrderPieces.push('pt."time_created" ASC');
          }
          if (hasColumn(caps, partTable, "id")) {
            partOrderPieces.push('pt."id" ASC');
          }
          const partOrderSql =
            partOrderPieces.length > 0
              ? `ORDER BY ${partOrderPieces.join(", ")}`
              : "";

          let partRows: readonly RowRecord[];
          if (hasColumn(caps, partTable, "session_id")) {
            partRows = this.db.queryAll(
              `SELECT ${partSelect} FROM "${partTable}" pt WHERE pt."session_id" = ? ${partOrderSql};`,
              [sessionId],
            );
          } else {
            const msgIds = msgRows
              .map((row) => asString(row["id"]))
              .filter((id): id is string => id !== null && id.length > 0);
            if (msgIds.length === 0) {
              partRows = [];
            } else {
              const placeholders = msgIds.map(() => "?").join(", ");
              partRows = this.db.queryAll(
                `SELECT ${partSelect} FROM "${partTable}" pt WHERE pt."message_id" IN (${placeholders}) ${partOrderSql};`,
                msgIds,
              );
            }
          }

          for (const partRow of partRows) {
            const msgId = asString(partRow["message_id"]);
            if (msgId === null) {
              continue;
            }
            const bucket = partsByMessageId.get(msgId) ?? [];
            const parsedPart = parsePartRow(partRow, bucket.length, warnings);
            bucket.push(parsedPart);
            partsByMessageId.set(msgId, bucket);
          }
        }

        for (const msgRow of msgRows) {
          const msgId = asString(msgRow["id"]) ?? "";
          const msgParts = partsByMessageId.get(msgId) ?? [];
          messages.push(parseMessageRow(msgRow, msgParts, includeParts, warnings));
        }
      }

      return {
        session,
        worktree,
        summaryDiffs: summaryDiffsParsed.ok ? summaryDiffsParsed.value : null,
        metadata: metadataParsed.ok ? metadataParsed.value : null,
        messages,
        warnings,
      };
    });
  }

  getCoreTableCounts(): CoreTableCounts {
    return this.db.runInReadTransaction(() => {
      const countTable = (table: AllowedCoreTable | null): number | null => {
        if (table === null || !hasTable(this.capabilities, table)) {
          return null;
        }
        const row = this.db.queryGet(
          `SELECT COUNT(*) AS "cnt" FROM "${table}";`,
        );
        return row !== null ? asNumber(row["cnt"]) : null;
      };

      return {
        projects: countTable("project"),
        worktrees: countTable("worktree"),
        sessions: countTable(this.getSessionTableName()),
        messages: countTable(this.getMessageTableName()),
        parts: countTable(this.getPartTableName()),
        kv: countTable("kv"),
      };
    });
  }
}

export function redactProject(
  project: OpenCodeProject,
  options?: RedactionOptions,
): RedactionResult<OpenCodeProject> {
  return redactUnknown(project, options);
}

export function redactWorktree(
  worktree: OpenCodeWorktree,
  options?: RedactionOptions,
): RedactionResult<OpenCodeWorktree> {
  return redactUnknown(worktree, options);
}

export function redactSessionSummary(
  summary: OpenCodeSessionSummary,
  options?: RedactionOptions,
): RedactionResult<OpenCodeSessionSummary> {
  return redactUnknown(summary, options);
}

export function redactSessionDetail(
  detail: OpenCodeSessionDetail,
  options?: RedactionOptions,
): RedactionResult<OpenCodeSessionDetail> {
  return redactUnknown(detail, options);
}
