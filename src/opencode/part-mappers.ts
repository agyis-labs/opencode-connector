import type {
  OpenCodeFileAttachment,
  OpenCodePart,
  OpenCodePartKind,
  OpenCodeTokenUsage,
  OpenCodeToolError,
  OpenCodeToolInput,
  OpenCodeToolState,
  SchemaWarning,
} from "../types.ts";
import {
  asNumber,
  asSqliteBoolean,
  asString,
  isRecord,
  type UnknownRecord,
} from "../utils/narrow.ts";

export type RowRecord = UnknownRecord;

export type JsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: string; readonly error: string };

function isBinaryValue(value: unknown): boolean {
  return (
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== "undefined" &&
      value instanceof SharedArrayBuffer) ||
    ArrayBuffer.isView(value)
  );
}

export function parseJsonSafe(raw: unknown): JsonParseResult {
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

export function formatModelRecord(value: UnknownRecord): string | null {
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

export function parseTokenUsage(value: unknown): OpenCodeTokenUsage | null {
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

export function extractFiles(
  value: unknown,
): readonly OpenCodeFileAttachment[] {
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

export function extractSkills(value: unknown): readonly string[] {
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

export function parseSandboxes(raw: unknown): readonly string[] {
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

export function parsePartObject(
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

export function parsePartRow(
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

export function parseInlineAssistantContent(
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
            rowCallId: asString(item["callID"]) ?? asString(item["callId"]),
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
