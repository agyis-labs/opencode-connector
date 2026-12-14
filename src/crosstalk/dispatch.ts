import { redactText } from "../redaction.ts";
import type {
  AntigravityDispatchSummary,
  CommandRunner,
  CommandRunnerInput,
  CommandRunnerOutput,
  CrosstalkDispatchAttempt,
  CrosstalkDispatchPlan,
  CrosstalkDispatchResult,
  CrosstalkIntent,
  CrosstalkTargetPlatform,
  OpenCodeRunSummary,
  RedactionOptions,
} from "../types.ts";
import { isRecord, type UnknownRecord } from "../utils/narrow.ts";

export const DEFAULT_DISPATCH_TIMEOUT_MS = 180_000;
export const MAX_FALLBACK_MODELS = 8;

const MAX_PREVIEW_CHARS = 4_000;

const RETRYABLE_OPENCODE_ERROR_TYPES: ReadonlySet<string> = new Set([
  "provider.free-limit",
  "provider.rate-limit",
  "provider.overloaded",
  "provider.quota",
  "provider.unavailable",
]);

const RETRYABLE_OPENCODE_ERROR_STATUSES: ReadonlySet<number> = new Set([
  429,
  502,
  503,
  504,
  529,
]);

const RETRYABLE_OPENCODE_ERROR_PATTERN =
  /free usage limit|rate[\s_-]?limit|too many requests|resource_exhausted|quota[\s_-]?exceeded|overloaded|service unavailable|temporarily unavailable|capacity/i;

export interface BuildDispatchPlanOptions {
  readonly target: CrosstalkTargetPlatform;
  readonly targetWorkspace: string;
  readonly toProject: string;
  readonly intent: CrosstalkIntent;
  readonly title: string;
  readonly body: string;
  readonly envelope: string;
  readonly hop: number;
  readonly maxHops: number;
  readonly targetCid?: string | null | undefined;
  readonly roleHint?: string | null | undefined;
  readonly groupId?: string | null | undefined;
  readonly strict?: boolean | undefined;
  readonly model?: string | null | undefined;
  readonly fallbackModels?: readonly string[] | undefined;
  readonly agent?: string | null | undefined;
  readonly autoApprove?: boolean | undefined;
  readonly dryRun: boolean;
  readonly timeoutMs?: number | undefined;
}

export interface ExecuteDispatchOptions {
  readonly runner?: CommandRunner | undefined;
  readonly redactionOptions?: RedactionOptions | undefined;
}

function normalizeOptionalString(
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.replace(/[\r\n]+/g, " ").trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeFallbackModels(
  rawModels: readonly string[] | undefined,
  primaryModel?: string | null,
): readonly string[] {
  if (rawModels === undefined || rawModels.length === 0) {
    return [];
  }
  const normalizedPrimary = normalizeOptionalString(primaryModel);
  const seen = new Set<string>();
  const out: string[] = [];

  for (const rawEntry of rawModels) {
    const cleaned = normalizeOptionalString(rawEntry);
    if (cleaned === null) {
      continue;
    }
    if (normalizedPrimary !== null && cleaned === normalizedPrimary) {
      continue;
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }

  if (out.length > MAX_FALLBACK_MODELS) {
    throw new Error(
      `Too many fallback models (${out.length}); maximum allowed is ${MAX_FALLBACK_MODELS}.`,
    );
  }

  return out;
}

function readIntegerField(obj: UnknownRecord, key: string): number | null {
  const value = obj[key];
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  return null;
}

function extractErrorTypeFromEvent(event: UnknownRecord): string | null {
  const errField = event["error"];
  if (isRecord(errField)) {
    const directType = readNonEmptyStringField(errField, "type");
    if (directType !== null) {
      return directType;
    }
    const dataField = errField["data"];
    if (isRecord(dataField)) {
      const dataType = readNonEmptyStringField(dataField, "type");
      if (dataType !== null) {
        return dataType;
      }
    }
  }
  return null;
}

function extractErrorStatusFromEvent(event: UnknownRecord): number | null {
  const errField = event["error"];
  if (isRecord(errField)) {
    const directStatus =
      readIntegerField(errField, "status") ??
      readIntegerField(errField, "statusCode");
    if (directStatus !== null) {
      return directStatus;
    }
    const dataField = errField["data"];
    if (isRecord(dataField)) {
      const dataStatus =
        readIntegerField(dataField, "status") ??
        readIntegerField(dataField, "statusCode");
      if (dataStatus !== null) {
        return dataStatus;
      }
    }
  }
  return readIntegerField(event, "status");
}

function tryParseJsonObject(line: string): UnknownRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  return parsed;
}

function readNonEmptyStringField(
  obj: UnknownRecord,
  key: string,
): string | null {
  const value = obj[key];
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractSessionIdFromEvent(event: UnknownRecord): string | null {
  const topLevel =
    readNonEmptyStringField(event, "sessionID") ??
    readNonEmptyStringField(event, "sessionId");
  if (topLevel !== null) {
    return topLevel;
  }

  const part = event["part"];
  if (isRecord(part)) {
    const partSessionId =
      readNonEmptyStringField(part, "sessionID") ??
      readNonEmptyStringField(part, "sessionId");
    if (partSessionId !== null) {
      return partSessionId;
    }
  }

  const properties = event["properties"];
  if (isRecord(properties)) {
    const propSessionId =
      readNonEmptyStringField(properties, "sessionID") ??
      readNonEmptyStringField(properties, "sessionId");
    if (propSessionId !== null) {
      return propSessionId;
    }
  }

  return null;
}

function extractTextFromEvent(event: UnknownRecord): string | null {
  const part = event["part"];
  if (isRecord(part)) {
    const partText = part["text"];
    if (typeof partText === "string" && partText.length > 0) {
      return partText;
    }
  }
  const topText = event["text"];
  if (typeof topText === "string" && topText.length > 0) {
    return topText;
  }
  return null;
}

function extractErrorMessageFromEvent(event: UnknownRecord): string {
  const errField = event["error"];
  if (typeof errField === "string" && errField.trim().length > 0) {
    return errField.trim();
  }
  if (isRecord(errField)) {
    const dataField = errField["data"];
    if (isRecord(dataField)) {
      const dataMessage = readNonEmptyStringField(dataField, "message");
      if (dataMessage !== null) {
        return dataMessage;
      }
    }
    const directMessage = readNonEmptyStringField(errField, "message");
    if (directMessage !== null) {
      return directMessage;
    }
    const errName = readNonEmptyStringField(errField, "name");
    if (errName !== null) {
      return errName;
    }
  }
  const topMessage = readNonEmptyStringField(event, "message");
  if (topMessage !== null) {
    return topMessage;
  }
  return "OpenCode reported an error event.";
}

export function buildDispatchPlan(
  options: BuildDispatchPlanOptions,
): CrosstalkDispatchPlan {
  const timeoutMs =
    options.timeoutMs !== undefined &&
    Number.isSafeInteger(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_DISPATCH_TIMEOUT_MS;

  const targetCid = normalizeOptionalString(options.targetCid);
  const title = normalizeOptionalString(options.title);
  const roleHint = normalizeOptionalString(options.roleHint);
  const groupId = normalizeOptionalString(options.groupId);
  const model = normalizeOptionalString(options.model);
  const agent = normalizeOptionalString(options.agent);

  if (options.target === "opencode") {
    const args: string[] = ["run", "--format", "json"];
    // Omit --title when continuing an existing session (--session <id>)
    if (targetCid === null && title !== null) {
      args.push("--title", title);
    }
    if (model !== null) {
      args.push("--model", model);
    }
    if (targetCid !== null) {
      args.push("--session", targetCid);
    }
    if (agent !== null) {
      args.push("--agent", agent);
    }
    if (options.autoApprove === true) {
      args.push("--auto");
    }

    const fallbackModels = normalizeFallbackModels(
      options.fallbackModels,
      model,
    );

    return {
      target: "opencode",
      command: "opencode",
      args,
      cwd: options.targetWorkspace,
      stdin: options.envelope,
      dryRun: options.dryRun,
      timeoutMs,
      ...(fallbackModels.length > 0 ? { fallbackModels } : {}),
    };
  }

  // Target: "antigravity"
  if (targetCid !== null && options.intent === "steer") {
    const args: string[] = [
      "crosstalk",
      "send",
      targetCid,
      options.envelope,
      "--hops",
      String(options.hop),
      "--max-hops",
      String(options.maxHops),
      "--workspace",
      options.targetWorkspace,
      "--json",
    ];
    if (options.strict === true) {
      args.push("--strict");
    }
    if (options.dryRun) {
      args.push("--dry-run");
    }

    return {
      target: "antigravity",
      command: "agyis",
      args,
      cwd: options.targetWorkspace,
      stdin: null,
      dryRun: options.dryRun,
      timeoutMs,
    };
  }

  const args: string[] = [
    "crosstalk",
    "handoff",
    "--to",
    options.toProject,
    "--title",
    title ?? `[${options.intent}] ${options.toProject}`,
    "--brief",
    options.body,
    "--hops",
    String(options.hop),
    "--max-hops",
    String(options.maxHops),
    "--workspace",
    options.targetWorkspace,
    "--json",
  ];
  if (roleHint !== null) {
    args.push("--role", roleHint);
  }
  if (groupId !== null) {
    args.push("--group-id", groupId);
  }
  if (options.strict === true) {
    args.push("--strict");
  }
  args.push(options.dryRun ? "--dry-run" : "--send");

  return {
    target: "antigravity",
    command: "agyis",
    args,
    cwd: options.targetWorkspace,
    stdin: null,
    dryRun: options.dryRun,
    timeoutMs,
  };
}

export function parseOpenCodeRunNdjson(
  stdout: string,
  redactionOptions?: RedactionOptions,
): OpenCodeRunSummary {
  const redOpts: RedactionOptions = {
    ...redactionOptions,
    failOnBlocked: false,
  };

  let sessionId: string | null = null;
  const textChunks: string[] = [];
  let toolUseCount = 0;
  let stepFinishCount = 0;
  const rawErrors: string[] = [];
  const rawErrorTypes: string[] = [];
  const rawErrorStatuses: number[] = [];
  let eventCount = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }

    const event = tryParseJsonObject(line);
    if (event === null) {
      continue;
    }

    eventCount += 1;

    if (sessionId === null) {
      sessionId = extractSessionIdFromEvent(event);
    }

    const eventType =
      typeof event["type"] === "string" ? event["type"].trim() : "";

    if (eventType === "text") {
      const text = extractTextFromEvent(event);
      if (text !== null) {
        textChunks.push(text);
      }
    } else if (eventType === "tool_use") {
      toolUseCount += 1;
    } else if (eventType === "step_finish") {
      stepFinishCount += 1;
    } else if (eventType === "error") {
      rawErrors.push(extractErrorMessageFromEvent(event));
      const errType = extractErrorTypeFromEvent(event);
      if (errType !== null && !rawErrorTypes.includes(errType)) {
        rawErrorTypes.push(errType);
      }
      const errStatus = extractErrorStatusFromEvent(event);
      if (errStatus !== null && !rawErrorStatuses.includes(errStatus)) {
        rawErrorStatuses.push(errStatus);
      }
    }
  }

  const rawAssistantText = textChunks.join("\n").trim();
  const assistantText =
    rawAssistantText.length > 0
      ? redactText(rawAssistantText, redOpts).value
      : "";

  const errorMessages = rawErrors.map(
    (message) => redactText(message, redOpts).value,
  );
  const errorTypes = rawErrorTypes.map(
    (errType) => redactText(errType, redOpts).value,
  );

  return {
    sessionId,
    assistantText,
    toolUseCount,
    stepFinishCount,
    errorMessages,
    errorTypes,
    errorStatuses: rawErrorStatuses,
    eventCount,
  };
}

export function isRetryableOpenCodeError(
  summary: OpenCodeRunSummary | undefined,
  stderr: string,
  exitCode: number,
): boolean {
  if (exitCode === 0) {
    return false;
  }

  if (summary !== undefined) {
    for (const errType of summary.errorTypes ?? []) {
      if (RETRYABLE_OPENCODE_ERROR_TYPES.has(errType.trim().toLowerCase())) {
        return true;
      }
    }
    for (const status of summary.errorStatuses ?? []) {
      if (RETRYABLE_OPENCODE_ERROR_STATUSES.has(status)) {
        return true;
      }
    }
    for (const message of summary.errorMessages) {
      if (RETRYABLE_OPENCODE_ERROR_PATTERN.test(message)) {
        return true;
      }
    }
  }

  if (stderr.length > 0 && RETRYABLE_OPENCODE_ERROR_PATTERN.test(stderr)) {
    return true;
  }

  return false;
}

export function extractAntigravityConversationId(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsed = tryParseJsonObject(trimmed);
  if (parsed === null) {
    return null;
  }
  const direct =
    readNonEmptyStringField(parsed, "conversation_id") ??
    readNonEmptyStringField(parsed, "conversationId") ??
    readNonEmptyStringField(parsed, "to_cid");
  if (direct !== null) {
    return direct;
  }
  const baton = parsed["baton"];
  if (isRecord(baton)) {
    return (
      readNonEmptyStringField(baton, "conversation_id") ??
      readNonEmptyStringField(baton, "to_cid")
    );
  }
  return null;
}

export function defaultCommandRunner(
  input: CommandRunnerInput,
): CommandRunnerOutput {
  const proc = Bun.spawnSync({
    cmd: [input.command, ...input.args],
    cwd: input.cwd,
    stdin:
      input.stdin !== null ? new TextEncoder().encode(input.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: input.timeoutMs,
  });

  const decoder = new TextDecoder();
  const stdout =
    proc.stdout instanceof Uint8Array ? decoder.decode(proc.stdout) : "";
  let stderr =
    proc.stderr instanceof Uint8Array ? decoder.decode(proc.stderr) : "";

  const rawExitCode: unknown = proc.exitCode;
  const rawSignalCode: unknown = proc.signalCode;
  const signalLabel =
    typeof rawSignalCode === "string" && rawSignalCode.trim().length > 0
      ? rawSignalCode.trim()
      : null;

  let exitCode: number;
  if (typeof rawExitCode === "number" && Number.isInteger(rawExitCode)) {
    exitCode = rawExitCode;
  } else {
    const isTimeout = signalLabel === null || signalLabel === "SIGTERM";
    exitCode = isTimeout ? 124 : 1;
    if (stderr.trim().length === 0) {
      stderr = `Process terminated by signal ${signalLabel ?? "timeout"} after ${input.timeoutMs}ms.`;
    }
  }

  return {
    exitCode,
    stdout,
    stderr,
  };
}

function buildRedactedPreview(
  raw: string,
  redactionOptions: RedactionOptions,
): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const bounded =
    trimmed.length > MAX_PREVIEW_CHARS
      ? `${trimmed.slice(0, MAX_PREVIEW_CHARS)}…`
      : trimmed;
  return redactText(bounded, redactionOptions).value;
}

function extractModelFromArgs(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--model") {
      const next = args[i + 1];
      if (next !== undefined && next.trim().length > 0) {
        return next.trim();
      }
      return null;
    }
    if (token !== undefined && token.startsWith("--model=")) {
      const value = token.slice("--model=".length).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

function withModelArg(
  args: readonly string[],
  model: string | null,
): readonly string[] {
  const out: string[] = [];
  let replaced = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined) {
      continue;
    }
    if (token === "--model") {
      if (model !== null && !replaced) {
        out.push("--model", model);
        replaced = true;
      }
      i += 1;
      continue;
    }
    if (token.startsWith("--model=")) {
      if (model !== null && !replaced) {
        out.push("--model", model);
        replaced = true;
      }
      continue;
    }
    out.push(token);
  }

  if (model !== null && !replaced) {
    out.push("--model", model);
  }

  return out;
}

export function executeDispatch(
  plan: CrosstalkDispatchPlan,
  options?: ExecuteDispatchOptions,
): CrosstalkDispatchResult {
  if (plan.dryRun) {
    return {
      executed: false,
      exitCode: null,
      plan,
    };
  }

  const runner = options?.runner ?? defaultCommandRunner;
  const redOpts: RedactionOptions = {
    ...options?.redactionOptions,
    failOnBlocked: false,
  };

  if (plan.target === "opencode") {
    const primaryModel = extractModelFromArgs(plan.args);
    const normalizedFallbacks = normalizeFallbackModels(
      plan.fallbackModels,
      primaryModel,
    );
    const candidateModels: readonly (string | null)[] = [
      primaryModel,
      ...normalizedFallbacks,
    ];

    const attempts: CrosstalkDispatchAttempt[] = [];
    let finalPlan: CrosstalkDispatchPlan = plan;
    let finalExitCode = 1;
    let finalOpencode: OpenCodeRunSummary | undefined;
    let finalStdoutPreview: string | undefined;
    let finalStderrPreview: string | undefined;
    let finalModel: string | null = primaryModel;

    for (let index = 0; index < candidateModels.length; index += 1) {
      const candidateModel = candidateModels[index] ?? null;
      const attemptArgs =
        index === 0 && candidateModel === primaryModel
          ? plan.args
          : withModelArg(plan.args, candidateModel);

      const output = runner({
        command: plan.command,
        args: attemptArgs,
        cwd: plan.cwd,
        stdin: plan.stdin,
        timeoutMs: plan.timeoutMs,
      });

      const stdoutPreview = buildRedactedPreview(output.stdout, redOpts);
      const stderrPreview = buildRedactedPreview(output.stderr, redOpts);
      const opencode = parseOpenCodeRunNdjson(output.stdout, redOpts);
      const retryableError = isRetryableOpenCodeError(
        opencode,
        stderrPreview ?? "",
        output.exitCode,
      );

      const errorSummary =
        output.exitCode === 0
          ? null
          : opencode.errorMessages.length > 0
            ? opencode.errorMessages.join("; ")
            : (stderrPreview ??
              `Command "${plan.command}" exited with status ${String(output.exitCode)}.`);

      attempts.push({
        attempt: index + 1,
        model: candidateModel,
        exitCode: output.exitCode,
        sessionId: opencode.sessionId,
        retryableError,
        errorSummary,
      });

      finalPlan = {
        ...plan,
        args: attemptArgs,
      };
      finalExitCode = output.exitCode;
      finalOpencode = opencode;
      finalStdoutPreview = stdoutPreview;
      finalStderrPreview = stderrPreview;
      finalModel = candidateModel;

      if (output.exitCode === 0 || !retryableError) {
        break;
      }
    }

    return {
      executed: true,
      exitCode: finalExitCode,
      plan: finalPlan,
      ...(finalOpencode !== undefined ? { opencode: finalOpencode } : {}),
      selectedModel: finalExitCode === 0 ? finalModel : null,
      attempts,
      ...(finalStdoutPreview !== undefined
        ? { stdoutPreview: finalStdoutPreview }
        : {}),
      ...(finalStderrPreview !== undefined
        ? { stderrPreview: finalStderrPreview }
        : {}),
    };
  }

  const output = runner({
    command: plan.command,
    args: plan.args,
    cwd: plan.cwd,
    stdin: plan.stdin,
    timeoutMs: plan.timeoutMs,
  });

  const stdoutPreview = buildRedactedPreview(output.stdout, redOpts);
  const stderrPreview = buildRedactedPreview(output.stderr, redOpts);

  const rawConversationId = extractAntigravityConversationId(output.stdout);
  const sanitizedConversationId =
    rawConversationId !== null
      ? redactText(rawConversationId, redOpts).value.trim()
      : null;
  const antigravity: AntigravityDispatchSummary = {
    conversationId:
      sanitizedConversationId !== null && sanitizedConversationId.length > 0
        ? sanitizedConversationId
        : null,
  };

  return {
    executed: true,
    exitCode: output.exitCode,
    plan,
    antigravity,
    ...(stdoutPreview !== undefined ? { stdoutPreview } : {}),
    ...(stderrPreview !== undefined ? { stderrPreview } : {}),
  };
}
