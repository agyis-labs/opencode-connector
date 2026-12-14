import {
  createEmptyRedactionStats,
  mergeRedactionStats,
  redactText,
  redactUnknown,
} from "../redaction.ts";
import type {
  CompactionSegment,
  OpenCodeMessage,
  OpenCodeSessionDetail,
  RedactionOptions,
  RedactionStats,
  SchemaWarning,
  SessionSummaryReport,
  SummarizeOptions,
  ToolCountEntry,
  UsageTotals,
} from "../types.ts";

const DEFAULT_MAX_USER_PROMPTS = 5;
const DEFAULT_MAX_ASSISTANT_HIGHLIGHTS = 5;
const DEFAULT_MAX_HIGHLIGHT_CHARS = 240;
const DEFAULT_MAX_TOP_TOOLS = 10;

function roundCost(value: number): number {
  return Math.round(value * 1_000_000_000) / 1_000_000_000;
}

function normalizePositiveLimit(
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.floor(value));
}

export function sortMessagesBySeq(
  messages: readonly OpenCodeMessage[],
): readonly OpenCodeMessage[] {
  return messages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => {
      const aNull = a.message.seq === null ? 1 : 0;
      const bNull = b.message.seq === null ? 1 : 0;
      if (aNull !== bNull) {
        return aNull - bNull;
      }
      if (
        a.message.seq !== null &&
        b.message.seq !== null &&
        a.message.seq !== b.message.seq
      ) {
        return a.message.seq - b.message.seq;
      }
      const aTime = a.message.timeCreated ?? 0;
      const bTime = b.message.timeCreated ?? 0;
      if (aTime !== bTime) {
        return aTime - bTime;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.message);
}

export function isCompactionMessage(message: OpenCodeMessage): boolean {
  return (
    message.normalizedType === "compaction" ||
    message.type.toLowerCase() === "compaction"
  );
}

export function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export function truncateCleanly(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars === 1) {
    return "…";
  }
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function extractAssistantText(message: OpenCodeMessage): string | null {
  const partTexts: string[] = [];
  for (const part of message.parts) {
    if (part.rawKind === "text" && part.text !== null) {
      const cleaned = collapseWhitespace(part.text);
      if (cleaned.length > 0) {
        partTexts.push(cleaned);
      }
    }
  }
  if (partTexts.length > 0) {
    return partTexts.join(" ");
  }
  if (message.text !== null) {
    const cleaned = collapseWhitespace(message.text);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return null;
}

function redactOptionalString(
  raw: string | null,
  options: RedactionOptions | undefined,
  statsBucket: RedactionStats[],
): string | null {
  if (raw === null) {
    return null;
  }
  const result = redactText(raw, options);
  statsBucket.push(result.stats);
  return result.value;
}

function sumMessageUsage(
  messages: readonly OpenCodeMessage[],
  predicate: (message: OpenCodeMessage) => boolean,
): UsageTotals {
  let input = 0;
  let output = 0;
  let reasoning = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;

  for (const message of messages) {
    if (!predicate(message)) {
      continue;
    }
    if (message.tokens !== null) {
      input += message.tokens.input ?? 0;
      output += message.tokens.output ?? 0;
      reasoning += message.tokens.reasoning ?? 0;
      cacheRead += message.tokens.cacheRead ?? 0;
      cacheWrite += message.tokens.cacheWrite ?? 0;
    }
    if (message.cost !== null) {
      cost += message.cost;
    }
  }

  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    cost: roundCost(cost),
  };
}

function computeUnattributedDelta(
  sessionTotals: UsageTotals,
  assistantTokens: UsageTotals,
  compactionOverheadTokens: UsageTotals,
): UsageTotals | null {
  if (
    sessionTotals.input === null &&
    sessionTotals.output === null &&
    sessionTotals.reasoning === null &&
    sessionTotals.cacheRead === null &&
    sessionTotals.cacheWrite === null &&
    sessionTotals.cost === null
  ) {
    return null;
  }

  const diffInt = (
    total: number | null,
    assistantVal: number | null,
    compactionVal: number | null,
  ): number | null => {
    if (total === null) {
      return null;
    }
    return Math.max(0, total - ((assistantVal ?? 0) + (compactionVal ?? 0)));
  };

  const diffCost = (
    total: number | null,
    assistantVal: number | null,
    compactionVal: number | null,
  ): number | null => {
    if (total === null) {
      return null;
    }
    const raw = total - ((assistantVal ?? 0) + (compactionVal ?? 0));
    return raw <= 0 ? 0 : roundCost(raw);
  };

  return {
    input: diffInt(
      sessionTotals.input,
      assistantTokens.input,
      compactionOverheadTokens.input,
    ),
    output: diffInt(
      sessionTotals.output,
      assistantTokens.output,
      compactionOverheadTokens.output,
    ),
    reasoning: diffInt(
      sessionTotals.reasoning,
      assistantTokens.reasoning,
      compactionOverheadTokens.reasoning,
    ),
    cacheRead: diffInt(
      sessionTotals.cacheRead,
      assistantTokens.cacheRead,
      compactionOverheadTokens.cacheRead,
    ),
    cacheWrite: diffInt(
      sessionTotals.cacheWrite,
      assistantTokens.cacheWrite,
      compactionOverheadTokens.cacheWrite,
    ),
    cost: diffCost(
      sessionTotals.cost,
      assistantTokens.cost,
      compactionOverheadTokens.cost,
    ),
  };
}

function buildSegment(
  index: number,
  preCompactionMessages: readonly OpenCodeMessage[],
  compactionMessage: OpenCodeMessage | null,
  seqByMessageId: ReadonlyMap<string, number | null>,
  options: SummarizeOptions | undefined,
): CompactionSegment {
  const redactionOptions = options?.redaction;
  const maxUserPrompts = normalizePositiveLimit(
    options?.maxUserPrompts,
    DEFAULT_MAX_USER_PROMPTS,
  );
  const maxAssistantHighlights = normalizePositiveLimit(
    options?.maxAssistantHighlights,
    DEFAULT_MAX_ASSISTANT_HIGHLIGHTS,
  );
  const maxHighlightChars = normalizePositiveLimit(
    options?.maxHighlightChars,
    DEFAULT_MAX_HIGHLIGHT_CHARS,
  );
  const maxTopTools = normalizePositiveLimit(
    options?.maxTopTools,
    DEFAULT_MAX_TOP_TOOLS,
  );

  const segmentMessages: readonly OpenCodeMessage[] =
    compactionMessage !== null
      ? [...preCompactionMessages, compactionMessage]
      : preCompactionMessages;

  const statsBucket: RedactionStats[] = [];

  let startSeq: number | null = null;
  let endSeq: number | null = null;
  let timeStart: number | null = null;
  let timeEnd: number | null = null;
  let userPromptCount = 0;
  let assistantTurnCount = 0;
  let toolCallCount = 0;
  let toolErrorCount = 0;

  const toolCounts = new Map<string, number>();
  const userPrompts: string[] = [];
  const assistantHighlights: string[] = [];

  for (const msg of segmentMessages) {
    if (msg.seq !== null) {
      if (startSeq === null) {
        startSeq = msg.seq;
      }
      endSeq = msg.seq;
    }

    const candidates = [msg.timeCreated, msg.timeUpdated, msg.timeCompleted];
    for (const ts of candidates) {
      if (ts === null) {
        continue;
      }
      if (timeStart === null || ts < timeStart) {
        timeStart = ts;
      }
      if (timeEnd === null || ts > timeEnd) {
        timeEnd = ts;
      }
    }

    if (msg.normalizedType === "user") {
      userPromptCount += 1;
      if (msg.text !== null) {
        const cleaned = collapseWhitespace(msg.text);
        if (cleaned.length > 0 && userPrompts.length < maxUserPrompts) {
          const redacted = redactText(cleaned, redactionOptions);
          statsBucket.push(redacted.stats);
          const bounded = truncateCleanly(redacted.value, maxHighlightChars);
          if (bounded.length > 0) {
            userPrompts.push(bounded);
          }
        }
      }
    } else if (msg.normalizedType === "assistant") {
      assistantTurnCount += 1;
      const assistantText = extractAssistantText(msg);
      if (
        assistantText !== null &&
        assistantHighlights.length < maxAssistantHighlights
      ) {
        const redacted = redactText(assistantText, redactionOptions);
        statsBucket.push(redacted.stats);
        const bounded = truncateCleanly(redacted.value, maxHighlightChars);
        if (bounded.length > 0) {
          assistantHighlights.push(bounded);
        }
      }
    }

    for (const part of msg.parts) {
      if (part.rawKind !== "tool" || part.tool === null) {
        continue;
      }
      toolCallCount += 1;
      if (
        part.tool.error !== null ||
        part.tool.status?.toLowerCase() === "error"
      ) {
        toolErrorCount += 1;
      }
      const redactedToolName = redactText(part.tool.name, redactionOptions);
      statsBucket.push(redactedToolName.stats);
      const toolKey = redactedToolName.value;
      toolCounts.set(toolKey, (toolCounts.get(toolKey) ?? 0) + 1);
    }
  }

  const topTools: readonly ToolCountEntry[] = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxTopTools)
    .map(([name, count]) => ({ name, count }));

  const firstMsg = segmentMessages[0];
  const lastMsg = segmentMessages[segmentMessages.length - 1];

  const isActiveTail = compactionMessage === null;
  const compactionMessageId = compactionMessage?.id ?? null;
  const compactionReason = redactOptionalString(
    compactionMessage?.reason ?? null,
    redactionOptions,
    statsBucket,
  );
  const compactionStatus = redactOptionalString(
    compactionMessage?.status ?? null,
    redactionOptions,
    statsBucket,
  );
  const compactionSummary = isActiveTail
    ? null
    : redactOptionalString(
        compactionMessage.summary,
        redactionOptions,
        statsBucket,
      );

  const keepMessageId = compactionMessage?.keepMessageId ?? null;
  const keepSeq =
    keepMessageId !== null && seqByMessageId.has(keepMessageId)
      ? (seqByMessageId.get(keepMessageId) ?? null)
      : null;

  let preKeepCount: number | null = null;
  let retainedWindowCount: number | null = null;

  if (
    compactionMessage !== null &&
    keepSeq !== null &&
    compactionMessage.seq !== null
  ) {
    let pre = 0;
    let retained = 0;
    for (const msg of preCompactionMessages) {
      if (msg.seq === null) {
        continue;
      }
      if (msg.seq < keepSeq) {
        pre += 1;
      } else if (msg.seq < compactionMessage.seq) {
        retained += 1;
      }
    }
    preKeepCount = pre;
    retainedWindowCount = retained;
  }

  const strict = redactionOptions?.strict ?? true;
  const segmentRedaction =
    statsBucket.length === 0
      ? createEmptyRedactionStats(strict)
      : mergeRedactionStats(...statsBucket);

  return {
    index,
    isActiveTail,
    startSeq,
    endSeq,
    startMessageId: firstMsg?.id ?? null,
    endMessageId: lastMsg?.id ?? null,
    timeStart,
    timeEnd,
    messageCount: segmentMessages.length,
    userPromptCount,
    assistantTurnCount,
    toolCallCount,
    toolErrorCount,
    topTools,
    userPrompts,
    assistantHighlights,
    compactionMessageId,
    compactionReason,
    compactionStatus,
    compactionSummary,
    compactionCost: compactionMessage?.cost ?? null,
    compactionTokens: compactionMessage?.tokens ?? null,
    keepMessageId,
    keepSeq,
    preKeepCount,
    retainedWindowCount,
    redaction: segmentRedaction,
  };
}

export function* streamSummarySegments(
  detail: OpenCodeSessionDetail,
  options?: SummarizeOptions,
): Generator<CompactionSegment, void, undefined> {
  const orderedMessages = sortMessagesBySeq(detail.messages);
  const seqByMessageId = new Map<string, number | null>();
  for (const msg of orderedMessages) {
    seqByMessageId.set(msg.id, msg.seq);
  }

  let currentBuffer: OpenCodeMessage[] = [];
  let segmentIndex = 0;

  for (const msg of orderedMessages) {
    if (isCompactionMessage(msg)) {
      yield buildSegment(
        segmentIndex,
        currentBuffer,
        msg,
        seqByMessageId,
        options,
      );
      segmentIndex += 1;
      currentBuffer = [];
    } else {
      currentBuffer.push(msg);
    }
  }

  if (currentBuffer.length > 0) {
    yield buildSegment(
      segmentIndex,
      currentBuffer,
      null,
      seqByMessageId,
      options,
    );
  }
}

export function summarizeSession(
  detail: OpenCodeSessionDetail,
  options?: SummarizeOptions,
): SessionSummaryReport {
  const redactionOptions = options?.redaction;
  const strict = redactionOptions?.strict ?? true;
  const statsBucket: RedactionStats[] = [];

  const title = redactOptionalString(
    detail.session.title,
    redactionOptions,
    statsBucket,
  );
  const projectName = redactOptionalString(
    detail.session.projectName,
    redactionOptions,
    statsBucket,
  );
  const directory = redactOptionalString(
    detail.session.directory,
    redactionOptions,
    statsBucket,
  );
  const agent = redactOptionalString(
    detail.session.agent,
    redactionOptions,
    statsBucket,
  );
  const model = redactOptionalString(
    detail.session.model,
    redactionOptions,
    statsBucket,
  );

  const redactedWarnings = redactUnknown<readonly SchemaWarning[]>(
    detail.warnings,
    redactionOptions,
  );
  statsBucket.push(redactedWarnings.stats);

  const allSegments: CompactionSegment[] = [];
  let totalCompactions = 0;
  let totalToolCalls = 0;
  let totalToolErrors = 0;

  for (const segment of streamSummarySegments(detail, options)) {
    allSegments.push(segment);
    statsBucket.push(segment.redaction);
    if (!segment.isActiveTail) {
      totalCompactions += 1;
    }
    totalToolCalls += segment.toolCallCount;
    totalToolErrors += segment.toolErrorCount;
  }

  const orderedMessages = sortMessagesBySeq(detail.messages);
  const sessionTotals: UsageTotals = {
    input: detail.session.tokens.input,
    output: detail.session.tokens.output,
    reasoning: detail.session.tokens.reasoning,
    cacheRead: detail.session.tokens.cacheRead,
    cacheWrite: detail.session.tokens.cacheWrite,
    cost: detail.session.cost,
  };
  const assistantTokens = sumMessageUsage(
    orderedMessages,
    (msg) => msg.normalizedType === "assistant",
  );
  const compactionOverheadTokens = sumMessageUsage(
    orderedMessages,
    isCompactionMessage,
  );
  const unattributedUsageDelta = computeUnattributedDelta(
    sessionTotals,
    assistantTokens,
    compactionOverheadTokens,
  );

  const segments =
    options?.segmentIndex !== undefined
      ? allSegments.filter((seg) => seg.index === options.segmentIndex)
      : allSegments;

  const redaction =
    statsBucket.length === 0
      ? createEmptyRedactionStats(strict)
      : mergeRedactionStats(...statsBucket);

  return {
    sessionId: detail.session.id,
    title,
    projectName,
    directory,
    agent,
    model,
    timeCreated: detail.session.timeCreated,
    timeUpdated: detail.session.timeUpdated,
    totalMessages: orderedMessages.length,
    totalCompactions,
    totalToolCalls,
    totalToolErrors,
    sessionTotals,
    assistantTokens,
    compactionOverheadTokens,
    unattributedUsageDelta,
    segments,
    redaction,
    warnings: redactedWarnings.value,
  };
}
