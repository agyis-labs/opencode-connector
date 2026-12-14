import { basename, resolve } from "node:path";

import {
  CROSSTALK_DEFAULT_MAX_HOPS,
  buildCrosstalkBaton,
  withBatonConversationId,
  writeBatonLedgerAtomic,
} from "../crosstalk/baton.ts";
import {
  DEFAULT_DISPATCH_TIMEOUT_MS,
  MAX_FALLBACK_MODELS,
  buildDispatchPlan,
  executeDispatch,
  normalizeFallbackModels,
} from "../crosstalk/dispatch.ts";
import { CLI_NAME } from "../manifest.ts";
import { OpenCodeRepository } from "../opencode/repository.ts";
import { summarizeSession } from "../opencode/summarize.ts";
import { resolveConnectorPaths } from "../paths.ts";
import { redactText } from "../redaction.ts";
import { openReadOnlyDatabaseSync } from "../sqlite/adapter.ts";
import type {
  CliIo,
  CliRuntimeContext,
  CrosstalkBatonLedgerRecord,
  CrosstalkBatonRedactionSummary,
  CrosstalkDispatchPlan,
  CrosstalkDispatchResult,
  CrosstalkIntent,
  CrosstalkTargetPlatform,
  RedactionOptions,
  RedactionStats,
  SessionSummaryReport,
} from "../types.ts";
import { withCanonicalPathAliases } from "../utils/canonical-paths.ts";
import {
  parseCommandArgs,
  parseIntegerOption,
  parsePositiveIntOption,
} from "./args.ts";
import { formatSafeCommandError } from "./errors.ts";

export interface BatonWriteSummary {
  readonly inboundPath: string | null;
  readonly inboundLatestPath: string | null;
  readonly outboundPath: string | null;
  readonly excludeUpdated: boolean;
}

export interface BatonCommandReport {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly target: CrosstalkTargetPlatform;
  readonly intent: CrosstalkIntent;
  readonly conversationId: string;
  readonly envelope: string;
  readonly inbound: CrosstalkBatonLedgerRecord;
  readonly outbound: CrosstalkBatonLedgerRecord;
  readonly redaction: CrosstalkBatonRedactionSummary;
  readonly dispatch: CrosstalkDispatchResult;
  readonly written: BatonWriteSummary;
  readonly hydratedFromSession?: string | undefined;
}

function formatBatonHelp(): string {
  return [
    `Usage: ${CLI_NAME} baton [options]`,
    "",
    "Build, validate, optionally persist, and dispatch sanitized [CROSSTALK-V1] batons",
    "between Antigravity and OpenCode (dry-run by default; fail-closed D6 guards).",
    "",
    "Target & Routing Options:",
    "  --target <opencode|antigravity>  Target platform (default: opencode)",
    "  --to-project <slug>              Target project slug (default: --to-workspace basename)",
    "  --to-workspace <path>            Target workspace path (default: current directory)",
    "  --to-cid <id>                    Target conversation/session ID (maps to --session for opencode)",
    "  --from-cid <id>                  Source conversation/session ID",
    "  --from-project <slug>            Source project slug (default: cwd basename or session project)",
    "  --intent <handoff|succession|steer>  Crosstalk intent (default: handoff)",
    "  --role <role>                    Optional role hint (e.g. reviewer, coordinator, builder)",
    "  --group-id <id>                  Optional conversation group identifier",
    "",
    "Content & Session Hydration Options (provide at least one of --summary/--task/--brief/--from-session):",
    "  --title <text>                   Baton title",
    "  --summary <text>                 Summary section body",
    "  --task <text>                    Task section body",
    "  --brief <text>                   Explicit body (overrides --summary / --task)",
    "  --from-session <ses_id>          Hydrate redacted summary from OpenCode SQLite session",
    "  --db <path>                      Override OpenCode SQLite DB path (with --from-session)",
    "  --artifact <path>                Attach safe artifact path (repeatable or comma-separated)",
    "",
    "Hop & Lineage Guard Options (D6):",
    "  --hop <n>, --hops <n>            Current hop count (default: 1)",
    "  --max-hops <n>                   Hop ceiling (default: 2, hard max: 3)",
    "  --lineage <csv>                  Comma-separated prior conversation IDs",
    "  --project-lineage <csv>          Comma-separated prior project slugs",
    "",
    "Dispatch & Ledger Persistence Options:",
    "  --model <provider/model>         OpenCode model override (with --target opencode)",
    `  --fallback-model <provider/model>  Opt-in failover model(s) on transient OpenCode errors (repeatable/CSV, max ${MAX_FALLBACK_MODELS})`,
    "  --agent <name>                   OpenCode agent override (with --target opencode)",
    "  --auto                           Opt-in auto-approve for opencode run (default: false)",
    `  --timeout-ms <ms>                Subprocess timeout in ms (default: ${DEFAULT_DISPATCH_TIMEOUT_MS})`,
    "  --write                          Atomically write inbound/outbound baton ledger + .git/info/exclude",
    "  --write-latest                   Also write inbound_latest.json when --write is enabled",
    "  --dry-run                        Preview envelope & dispatch plan only (default; conflicts with --send, --write, --write-latest)",
    "  --send                           Execute sanctioned CLI dispatch (opencode run / agyis crosstalk)",
    "  --json                           Emit structured JSON report",
    "  --help, -h                       Show this help message",
    "",
  ].join("\n");
}

function parseCsvList(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseTarget(raw: string | undefined): CrosstalkTargetPlatform | null {
  if (raw === undefined) {
    return "opencode";
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "opencode" || normalized === "antigravity") {
    return normalized;
  }
  return null;
}

function parseIntent(raw: string | undefined): CrosstalkIntent | null {
  if (raw === undefined) {
    return "handoff";
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "handoff" ||
    normalized === "succession" ||
    normalized === "steer"
  ) {
    return normalized;
  }
  return null;
}

function formatHydratedSessionSummary(report: SessionSummaryReport): string {
  const lines: string[] = [
    `Source OpenCode Session: ${report.sessionId}${report.title !== null ? ` — ${report.title}` : ""}`,
    `Project: ${report.projectName ?? "unknown"} | Agent: ${report.agent ?? "n/a"} | Model: ${report.model ?? "n/a"} | Messages: ${report.totalMessages} | Compactions: ${report.totalCompactions} | Tools: ${report.totalToolCalls} (errors: ${report.totalToolErrors})`,
  ];

  const compactionNotes: string[] = [];
  const assistantHighlights: string[] = [];
  const userPrompts: string[] = [];
  const toolCounts = new Map<string, number>();

  for (const segment of report.segments) {
    if (segment.compactionSummary !== null) {
      compactionNotes.push(
        `- Segment #${segment.index}: ${segment.compactionSummary}`,
      );
    }
    for (const highlight of segment.assistantHighlights) {
      assistantHighlights.push(highlight);
    }
    for (const prompt of segment.userPrompts) {
      userPrompts.push(prompt);
    }
    for (const tool of segment.topTools) {
      toolCounts.set(tool.name, (toolCounts.get(tool.name) ?? 0) + tool.count);
    }
  }

  if (compactionNotes.length > 0) {
    lines.push("", "Compaction Summaries:", ...compactionNotes.slice(-3));
  }

  if (userPrompts.length > 0) {
    lines.push(
      "",
      "Recent Prompts (Redacted):",
      ...userPrompts.slice(-3).map((prompt) => `- ${prompt}`),
    );
  }

  if (assistantHighlights.length > 0) {
    lines.push(
      "",
      "Assistant Highlights (Redacted):",
      ...assistantHighlights.slice(-3).map((highlight) => `- ${highlight}`),
    );
  }

  const topTools = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6);
  if (topTools.length > 0) {
    lines.push(
      "",
      `Top Tools: ${topTools.map(([name, count]) => `${name}(${count})`).join(", ")}`,
    );
  }

  return lines.join("\n");
}

function sanitizeDisplayPath(
  rawPath: string,
  homeDir: string,
): string {
  return redactText(rawPath, {
    homeDir,
    strict: true,
    failOnBlocked: false,
  }).value;
}

function sanitizeDispatchForOutput(
  result: CrosstalkDispatchResult,
  homeDir: string,
): CrosstalkDispatchResult {
  const sanitizedPlan: CrosstalkDispatchPlan = {
    ...result.plan,
    cwd: sanitizeDisplayPath(result.plan.cwd, homeDir),
    args: result.plan.args.map((arg) => sanitizeDisplayPath(arg, homeDir)),
    ...(result.plan.fallbackModels !== undefined
      ? {
          fallbackModels: result.plan.fallbackModels.map((model) =>
            sanitizeDisplayPath(model, homeDir),
          ),
        }
      : {}),
  };
  return {
    ...result,
    plan: sanitizedPlan,
  };
}

function formatBatonText(report: BatonCommandReport): string {
  const modeLabel = report.dryRun
    ? "DRY-RUN"
    : report.dispatch.executed
      ? "DISPATCHED"
      : "WRITTEN";
  const lines: string[] = [
    `Crosstalk Baton [${modeLabel}]`,
    `Target: ${report.target} | Intent: ${report.intent} | CID: ${report.conversationId}`,
    `Route: ${report.inbound.from_project} -> ${report.inbound.to_project} (hop ${report.inbound.hop}/${report.inbound.max_hops})`,
    `Title: ${report.inbound.title}`,
    `Redaction: secrets=${report.redaction.secrets_redacted}, paths=${report.redaction.paths_anonymized}, blocked=${report.redaction.blocked_refs}, strict=${String(report.redaction.strict)}`,
    `Command: ${report.dispatch.plan.command} ${report.dispatch.plan.args.join(" ")}`,
    `CWD: ${report.dispatch.plan.cwd}`,
  ];

  if (
    report.dispatch.plan.fallbackModels !== undefined &&
    report.dispatch.plan.fallbackModels.length > 0
  ) {
    lines.push(
      `Fallback Models: ${report.dispatch.plan.fallbackModels.join(", ")}`,
    );
  }

  if (report.hydratedFromSession !== undefined) {
    lines.push(`Hydrated From Session: ${report.hydratedFromSession}`);
  }

  if (report.dispatch.executed) {
    lines.push(`Dispatch Exit Code: ${String(report.dispatch.exitCode)}`);
    if (
      report.dispatch.selectedModel !== undefined &&
      report.dispatch.selectedModel !== null
    ) {
      lines.push(`Selected Model: ${report.dispatch.selectedModel}`);
    }
    if (
      report.dispatch.attempts !== undefined &&
      report.dispatch.attempts.length > 1
    ) {
      const attemptSummary = report.dispatch.attempts
        .map(
          (item) =>
            `#${item.attempt} ${item.model ?? "(default)"} -> exit ${item.exitCode}${item.retryableError ? " [retryable]" : ""}`,
        )
        .join("; ");
      lines.push(
        `Attempts (${report.dispatch.attempts.length}): ${attemptSummary}`,
      );
    }
    if (report.dispatch.opencode !== undefined) {
      lines.push(
        `OpenCode Result: sessionId=${report.dispatch.opencode.sessionId ?? "none"}, events=${report.dispatch.opencode.eventCount}, tools=${report.dispatch.opencode.toolUseCount}, steps=${report.dispatch.opencode.stepFinishCount}`,
      );
      if (report.dispatch.opencode.assistantText.length > 0) {
        lines.push(`Assistant: ${report.dispatch.opencode.assistantText}`);
      }
      if (report.dispatch.opencode.errorMessages.length > 0) {
        lines.push(
          `Errors: ${report.dispatch.opencode.errorMessages.join(" | ")}`,
        );
      }
    }
  }

  if (
    report.written.inboundPath !== null ||
    report.written.outboundPath !== null
  ) {
    lines.push(
      `Ledgers Written: inbound=${report.written.inboundPath ?? "none"}, outbound=${report.written.outboundPath ?? "none"}${report.written.inboundLatestPath !== null ? `, latest=${report.written.inboundLatestPath}` : ""}`,
    );
  }

  lines.push("", report.envelope);
  return `${lines.join("\n")}\n`;
}

export function handleBatonCommand(
  args: readonly string[],
  io: CliIo,
  ctx?: CliRuntimeContext,
): number {
  const parsedResult = parseCommandArgs(args, {
    commandName: "baton",
    booleanFlags: [
      "--auto",
      "--write",
      "--write-latest",
      "--dry-run",
      "--send",
      "--json",
    ],
    valueFlags: [
      "--target",
      "--to-project",
      "--to-workspace",
      "--to-cid",
      "--from-cid",
      "--from-project",
      "--from-session",
      "--db",
      "--intent",
      "--role",
      "--title",
      "--summary",
      "--task",
      "--brief",
      "--hop",
      "--hops",
      "--max-hops",
      "--group-id",
      "--lineage",
      "--project-lineage",
      "--model",
      "--agent",
      "--timeout-ms",
    ],
    multiValueFlags: ["--artifact", "--fallback-model"],
    maxPositionals: 0,
  });

  if (!parsedResult.ok) {
    io.stderr(
      `Error: ${parsedResult.error} Run "${CLI_NAME} baton --help" for usage.\n`,
    );
    return 2;
  }

  const { help, flags, values, multiValues } = parsedResult.parsed;
  if (help) {
    io.stdout(formatBatonHelp());
    return 0;
  }

  const dryRunExplicit = flags.get("--dry-run") === true;
  const sendFlag = flags.get("--send") === true;
  const writeFlag = flags.get("--write") === true;
  const writeLatestFlag = flags.get("--write-latest") === true;
  if (dryRunExplicit && sendFlag) {
    io.stderr(
      `Error: Options "--dry-run" and "--send" are mutually exclusive. Run "${CLI_NAME} baton --help" for usage.\n`,
    );
    return 2;
  }
  if (dryRunExplicit && (writeFlag || writeLatestFlag)) {
    io.stderr(
      `Error: Option "--dry-run" cannot be combined with "--write" or "--write-latest". Run "${CLI_NAME} baton --help" for usage.\n`,
    );
    return 2;
  }
  if (writeLatestFlag && !writeFlag) {
    io.stderr(
      `Error: Option "--write-latest" requires "--write". Run "${CLI_NAME} baton --help" for usage.\n`,
    );
    return 2;
  }
  const dispatchDryRun = !sendFlag;
  const reportDryRun = !sendFlag && !writeFlag;

  const target = parseTarget(values.get("--target"));
  if (target === null) {
    io.stderr(
      `Error: Invalid value "${values.get("--target") ?? ""}" for --target: expected "opencode" or "antigravity".\n`,
    );
    return 2;
  }

  const intent = parseIntent(values.get("--intent"));
  if (intent === null) {
    io.stderr(
      `Error: Invalid value "${values.get("--intent") ?? ""}" for --intent: expected "handoff", "succession", or "steer".\n`,
    );
    return 2;
  }

  const rawHop = values.get("--hop");
  const rawHops = values.get("--hops");
  let hop = 1;
  if (rawHop !== undefined && rawHops !== undefined) {
    const p1 = parseIntegerOption(rawHop, "--hop");
    const p2 = parseIntegerOption(rawHops, "--hops");
    if (!p1.ok) {
      io.stderr(`Error: ${p1.error}\n`);
      return 2;
    }
    if (!p2.ok) {
      io.stderr(`Error: ${p2.error}\n`);
      return 2;
    }
    if (p1.value !== p2.value) {
      io.stderr(
        `Error: Conflicting values for --hop (${p1.value}) and --hops (${p2.value}).\n`,
      );
      return 2;
    }
    hop = p1.value;
  } else if (rawHop !== undefined) {
    const parsedHop = parseIntegerOption(rawHop, "--hop");
    if (!parsedHop.ok) {
      io.stderr(`Error: ${parsedHop.error}\n`);
      return 2;
    }
    hop = parsedHop.value;
  } else if (rawHops !== undefined) {
    const parsedHops = parseIntegerOption(rawHops, "--hops");
    if (!parsedHops.ok) {
      io.stderr(`Error: ${parsedHops.error}\n`);
      return 2;
    }
    hop = parsedHops.value;
  }

  let maxHops: number = CROSSTALK_DEFAULT_MAX_HOPS;
  const rawMaxHops = values.get("--max-hops");
  if (rawMaxHops !== undefined) {
    const parsedMaxHops = parseIntegerOption(rawMaxHops, "--max-hops");
    if (!parsedMaxHops.ok) {
      io.stderr(`Error: ${parsedMaxHops.error}\n`);
      return 2;
    }
    maxHops = parsedMaxHops.value;
  }

  let timeoutMs = DEFAULT_DISPATCH_TIMEOUT_MS;
  const rawTimeoutMs = values.get("--timeout-ms");
  if (rawTimeoutMs !== undefined) {
    const parsedTimeout = parsePositiveIntOption(rawTimeoutMs, "--timeout-ms");
    if (!parsedTimeout.ok) {
      io.stderr(`Error: ${parsedTimeout.error}\n`);
      return 2;
    }
    timeoutMs = parsedTimeout.value;
  }

  const rawSummary = values.get("--summary");
  const rawTask = values.get("--task");
  const rawBrief = values.get("--brief");
  const fromSession = values.get("--from-session");

  if (
    rawSummary === undefined &&
    rawTask === undefined &&
    rawBrief === undefined &&
    fromSession === undefined
  ) {
    io.stderr(
      `Error: Missing required baton content: provide at least one of --summary, --task, --brief, or --from-session. Run "${CLI_NAME} baton --help" for usage.\n`,
    );
    return 2;
  }

  const jsonFlag = flags.get("--json") === true;
  const autoApprove = flags.get("--auto") === true;

  const sourceWorkspace = resolve(ctx?.cwd ?? process.cwd());
  const rawToWorkspace = values.get("--to-workspace");
  const targetWorkspace =
    rawToWorkspace !== undefined
      ? resolve(sourceWorkspace, rawToWorkspace)
      : sourceWorkspace;

  const paths = resolveConnectorPaths({
    dbPath: values.get("--db"),
    workspaceDir: sourceWorkspace,
    env: ctx?.env,
    homeDir: ctx?.homeDir,
    platform: ctx?.platform,
    cwd: sourceWorkspace,
  });

  const redactionOptions: RedactionOptions = withCanonicalPathAliases({
    homeDir: paths.homeDir,
    workspaceDir: paths.workspaceDir,
    strict: true,
  });

  const artifacts: string[] = [];
  for (const rawEntry of multiValues.get("--artifact") ?? []) {
    for (const part of parseCsvList(rawEntry)) {
      artifacts.push(part);
    }
  }

  let sanitizedModel: string | null = null;
  const rawModel = values.get("--model");
  if (rawModel !== undefined) {
    const modelNormalized = rawModel.replace(/[\r\n]+/g, " ").trim();
    if (modelNormalized.length === 0) {
      io.stderr('Error: Option "--model" requires a non-empty value.\n');
      return 2;
    }
    const modelRedacted = redactText(modelNormalized, {
      ...redactionOptions,
      failOnBlocked: false,
    });
    if (
      modelRedacted.stats.dirtyroomDetected ||
      modelRedacted.stats.hasBlockedRefs
    ) {
      io.stderr(
        `Error: Option "--model" contains blocked reference(s): ${modelRedacted.stats.blockedCategories.join(", ") || "blocked"}.\n`,
      );
      return 1;
    }
    sanitizedModel = modelRedacted.value.replace(/[\r\n]+/g, " ").trim();
  }

  let sanitizedFallbackModels: readonly string[] = [];
  const rawFallbackEntries = multiValues.get("--fallback-model");
  if (rawFallbackEntries !== undefined) {
    const parsedFallbacks: string[] = [];
    for (const rawEntry of rawFallbackEntries) {
      const parts = parseCsvList(rawEntry);
      if (parts.length === 0) {
        io.stderr(
          'Error: Option "--fallback-model" requires at least one non-empty model identifier.\n',
        );
        return 2;
      }
      for (const part of parts) {
        const singleLine = part.replace(/[\r\n]+/g, " ").trim();
        if (singleLine.length === 0) {
          io.stderr(
            'Error: Option "--fallback-model" requires non-empty model identifiers.\n',
          );
          return 2;
        }
        const redacted = redactText(singleLine, {
          ...redactionOptions,
          failOnBlocked: false,
        });
        if (
          redacted.stats.dirtyroomDetected ||
          redacted.stats.hasBlockedRefs
        ) {
          io.stderr(
            `Error: Option "--fallback-model" contains blocked reference(s): ${redacted.stats.blockedCategories.join(", ") || "blocked"}.\n`,
          );
          return 1;
        }
        const cleaned = redacted.value.replace(/[\r\n]+/g, " ").trim();
        if (cleaned.length === 0) {
          io.stderr(
            'Error: Option "--fallback-model" requires non-empty model identifiers.\n',
          );
          return 2;
        }
        parsedFallbacks.push(cleaned);
      }
    }

    try {
      sanitizedFallbackModels = normalizeFallbackModels(
        parsedFallbacks,
        sanitizedModel,
      );
    } catch (error) {
      io.stderr(`Error: ${formatSafeCommandError(error, redactionOptions)}\n`);
      return 2;
    }
  }

  let hydratedSummary: string | undefined;
  let hydratedTitle: string | null = null;
  let hydratedProject: string | null = null;
  let baseRedactionStats: RedactionStats | undefined;

  if (fromSession !== undefined) {
    let dbHandle = null;
    try {
      dbHandle = openReadOnlyDatabaseSync(paths.opencodeDbPath);
      const repo = new OpenCodeRepository(dbHandle);
      const detail = repo.inspectSession(fromSession, { includeParts: true });
      if (detail === null) {
        io.stderr(`Error: Session "${fromSession}" not found.\n`);
        return 1;
      }
      const summaryReport = summarizeSession(detail, {
        redaction: redactionOptions,
      });
      hydratedSummary = formatHydratedSessionSummary(summaryReport);
      hydratedTitle = summaryReport.title;
      hydratedProject = summaryReport.projectName;
      baseRedactionStats = summaryReport.redaction;
    } catch (error) {
      io.stderr(`Error: ${formatSafeCommandError(error, redactionOptions)}\n`);
      return 1;
    } finally {
      if (dbHandle !== null) {
        dbHandle.close();
      }
    }
  }

  const fromCid = values.get("--from-cid") ?? fromSession ?? null;
  const toCid = values.get("--to-cid") ?? null;
  const fromProject =
    values.get("--from-project") ??
    hydratedProject ??
    (basename(sourceWorkspace) || "unknown");
  const toProject =
    values.get("--to-project") ??
    (basename(targetWorkspace) || "unknown");
  const roleHint = values.get("--role") ?? null;
  const groupId = values.get("--group-id") ?? null;
  const title = values.get("--title") ?? hydratedTitle ?? null;

  const combinedSummary =
    rawSummary !== undefined && hydratedSummary !== undefined
      ? `${rawSummary}\n\n${hydratedSummary}`
      : (rawSummary ?? hydratedSummary);

  try {
    const built = buildCrosstalkBaton({
      toCid,
      fromCid,
      fromProject,
      toProject,
      targetWorkspace,
      intent,
      hop,
      maxHops,
      roleHint,
      groupId,
      title,
      summary: combinedSummary,
      task: rawTask,
      body: rawBrief,
      lineage: parseCsvList(values.get("--lineage")),
      projectLineage: parseCsvList(values.get("--project-lineage")),
      artifacts,
      redaction: redactionOptions,
      baseRedactionStats,
      now: ctx?.nowMs,
    });

    const plan = buildDispatchPlan({
      target,
      targetWorkspace,
      toProject: built.inboundRecord.to_project,
      intent,
      title: built.title,
      body: built.body,
      envelope: built.envelope,
      hop,
      maxHops,
      targetCid: toCid !== null ? built.inboundRecord.to_cid : null,
      roleHint: built.inboundRecord.role_hint,
      groupId: built.inboundRecord.group_id,
      strict: built.redaction.strict,
      model: sanitizedModel,
      fallbackModels: sanitizedFallbackModels,
      agent: values.get("--agent") ?? null,
      autoApprove,
      dryRun: dispatchDryRun,
      timeoutMs,
    });

    const dispatchRaw = executeDispatch(plan, {
      runner: ctx?.commandRunner,
      redactionOptions,
    });

    let resolvedCid = built.conversationId;
    if (toCid === null && dispatchRaw.executed) {
      if (
        target === "opencode" &&
        dispatchRaw.opencode?.sessionId !== undefined &&
        dispatchRaw.opencode.sessionId !== null
      ) {
        resolvedCid = dispatchRaw.opencode.sessionId;
      } else if (
        target === "antigravity" &&
        dispatchRaw.antigravity?.conversationId !== undefined &&
        dispatchRaw.antigravity.conversationId !== null
      ) {
        resolvedCid = dispatchRaw.antigravity.conversationId;
      }
    }

    const inboundRecord = withBatonConversationId(
      built.inboundRecord,
      resolvedCid,
    );
    const outboundRecord = withBatonConversationId(
      built.outboundRecord,
      resolvedCid,
    );

    const dispatchOk = !dispatchRaw.executed || dispatchRaw.exitCode === 0;

    let written: BatonWriteSummary = {
      inboundPath: null,
      inboundLatestPath: null,
      outboundPath: null,
      excludeUpdated: false,
    };

    if (writeFlag && dispatchOk) {
      const inboundWrite = writeBatonLedgerAtomic(
        targetWorkspace,
        inboundRecord,
        { writeLatestAlias: writeLatestFlag },
      );
      const outboundWrite = writeBatonLedgerAtomic(
        sourceWorkspace,
        outboundRecord,
      );
      written = {
        inboundPath: sanitizeDisplayPath(inboundWrite.filePath, paths.homeDir),
        inboundLatestPath:
          inboundWrite.latestAliasPath !== null
            ? sanitizeDisplayPath(inboundWrite.latestAliasPath, paths.homeDir)
            : null,
        outboundPath: sanitizeDisplayPath(
          outboundWrite.filePath,
          paths.homeDir,
        ),
        excludeUpdated:
          inboundWrite.excludeUpdated || outboundWrite.excludeUpdated,
      };
    }

    const report: BatonCommandReport = {
      ok: dispatchOk,
      dryRun: reportDryRun,
      target,
      intent,
      conversationId: resolvedCid,
      envelope: built.envelope,
      inbound: inboundRecord,
      outbound: outboundRecord,
      redaction: built.redaction,
      dispatch: sanitizeDispatchForOutput(dispatchRaw, paths.homeDir),
      written,
      ...(fromSession !== undefined
        ? { hydratedFromSession: fromSession }
        : {}),
    };

    if (jsonFlag) {
      io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      io.stdout(formatBatonText(report));
    }

    if (!dispatchOk) {
      const opencodeErrors = report.dispatch.opencode?.errorMessages ?? [];
      const errDetail =
        report.dispatch.stderrPreview ??
        (opencodeErrors.length > 0 ? opencodeErrors.join("; ") : undefined) ??
        `Command "${plan.command}" exited with status ${String(dispatchRaw.exitCode)}.`;
      io.stderr(`Error: Dispatch failed: ${errDetail}\n`);
      return 1;
    }

    return 0;
  } catch (error) {
    io.stderr(`Error: ${formatSafeCommandError(error, redactionOptions)}\n`);
    return 1;
  }
}
