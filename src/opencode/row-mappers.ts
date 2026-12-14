import type {
  OpenCodeFileAttachment,
  OpenCodeMessage,
  OpenCodeMessageType,
  OpenCodePart,
  OpenCodeProject,
  OpenCodeSessionSummary,
  OpenCodeTokenUsage,
  OpenCodeWorktree,
  SchemaWarning,
} from "../types.ts";
import { asNumber, asString, isRecord } from "../utils/narrow.ts";
import {
  extractFiles,
  extractSkills,
  formatModelRecord,
  formatModelValue,
  parseInlineAssistantContent,
  parseJsonSafe,
  parseSandboxes,
  parseTokenUsage,
  type RowRecord,
} from "./part-mappers.ts";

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

export function parseMessageRow(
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

export function mapSessionSummaryRow(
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

export function mapProjectRow(row: RowRecord): OpenCodeProject {
  return {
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
  };
}

export function mapWorktreeRow(
  row: RowRecord,
  fallbackProjectId = "",
  fallbackDirectory = "",
): OpenCodeWorktree {
  return {
    projectId: asString(row["project_id"]) ?? fallbackProjectId,
    directory: asString(row["directory"]) ?? fallbackDirectory,
    strategy: asString(row["strategy"]),
    timeCreated: asNumber(row["time_created"]),
  };
}
