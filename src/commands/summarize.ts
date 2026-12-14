import { CLI_NAME } from "../manifest.ts";
import { OpenCodeRepository } from "../opencode/repository.ts";
import {
  streamSummarySegments,
  summarizeSession,
} from "../opencode/summarize.ts";
import { resolveConnectorPaths } from "../paths.ts";
import { openReadOnlyDatabaseSync } from "../sqlite/adapter.ts";
import type {
  CliIo,
  CliRuntimeContext,
  RedactionOptions,
  SessionSummaryReport,
  UsageTotals,
} from "../types.ts";
import { withCanonicalPathAliases } from "../utils/canonical-paths.ts";
import { parseCommandArgs, parseNonNegativeIntOption } from "./args.ts";
import { formatSafeCommandError } from "./errors.ts";

function formatSummarizeHelp(): string {
  return [
    `Usage: ${CLI_NAME} summarize <session-id> [options]`,
    "",
    "Generate compaction-segmented redacted summaries for an OpenCode session.",
    "",
    "Options:",
    "  --db <path>      Override OpenCode SQLite database path",
    "  --segment <n>    Emit only 0-based compaction segment <n>",
    "  --ndjson         Stream one NDJSON line per segment followed by a summary footer",
    "  --json           Emit structured JSON report",
    "  --help, -h       Show this help message",
    "",
  ].join("\n");
}

function formatUsageLine(label: string, usage: UsageTotals | null): string {
  if (usage === null) {
    return `  ${label}: n/a`;
  }
  const costStr = usage.cost !== null ? `$${usage.cost.toFixed(4)}` : "n/a";
  return `  ${label}: in=${String(usage.input)}, out=${String(usage.output)}, reasoning=${String(usage.reasoning)}, cacheRead=${String(usage.cacheRead)}, cacheWrite=${String(usage.cacheWrite)}, cost=${costStr}`;
}

function formatSummaryText(report: SessionSummaryReport): string {
  const lines: string[] = [
    `Session Summary: ${report.sessionId}`,
    `Title: ${report.title ?? "(untitled)"}`,
    `Project: ${report.projectName ?? "unknown"} | Agent: ${report.agent ?? "n/a"} | Model: ${report.model ?? "n/a"}`,
    `Directory: ${report.directory ?? "n/a"}`,
    `Totals: messages=${report.totalMessages}, compactions=${report.totalCompactions}, toolCalls=${report.totalToolCalls}, toolErrors=${report.totalToolErrors}`,
    "Token Accounting (Zero Double-Counting):",
    formatUsageLine("sessionTotals", report.sessionTotals),
    formatUsageLine("assistantTokens", report.assistantTokens),
    formatUsageLine(
      "compactionOverheadTokens",
      report.compactionOverheadTokens,
    ),
    formatUsageLine("unattributedUsageDelta", report.unattributedUsageDelta),
    "",
  ];

  for (const seg of report.segments) {
    const kind = seg.isActiveTail ? "active-tail" : "compacted";
    lines.push(
      `Segment #${seg.index} [${kind}] seq=${String(seg.startSeq)}..${String(seg.endSeq)} | msgs=${seg.messageCount} (user=${seg.userPromptCount}, assistant=${seg.assistantTurnCount}, tools=${seg.toolCallCount}, errors=${seg.toolErrorCount})`,
    );
    if (seg.keepMessageId !== null) {
      lines.push(
        `  keep: id=${seg.keepMessageId}, seq=${String(seg.keepSeq)}, preKeep=${String(seg.preKeepCount)}, retained=${String(seg.retainedWindowCount)}`,
      );
    }
    if (seg.topTools.length > 0) {
      lines.push(
        `  topTools: ${seg.topTools.map((t) => `${t.name}(${t.count})`).join(", ")}`,
      );
    }
    for (const prompt of seg.userPrompts) {
      lines.push(`  user: ${prompt}`);
    }
    for (const highlight of seg.assistantHighlights) {
      lines.push(`  assistant: ${highlight}`);
    }
    if (seg.compactionSummary !== null) {
      lines.push(
        `  compaction (${seg.compactionReason ?? "n/a"}, ${seg.compactionStatus ?? "n/a"}): ${seg.compactionSummary}`,
      );
    }
  }

  lines.push("");
  lines.push(
    `Redaction: secrets=${report.redaction.secretsRedacted}, paths=${report.redaction.pathsAnonymized}, blocked=${report.redaction.blockedRefs}`,
  );
  return `${lines.join("\n")}\n`;
}

export function handleSummarizeCommand(
  args: readonly string[],
  io: CliIo,
  ctx?: CliRuntimeContext,
): number {
  const parsedResult = parseCommandArgs(args, {
    commandName: "summarize",
    booleanFlags: ["--ndjson", "--json"],
    valueFlags: ["--db", "--segment"],
    maxPositionals: 1,
  });

  if (!parsedResult.ok) {
    io.stderr(
      `Error: ${parsedResult.error} Run "${CLI_NAME} summarize --help" for usage.\n`,
    );
    return 2;
  }

  const { help, flags, values, positionals } = parsedResult.parsed;
  if (help) {
    io.stdout(formatSummarizeHelp());
    return 0;
  }

  const sessionId = positionals[0];
  if (sessionId === undefined || sessionId.trim().length === 0) {
    io.stderr(
      `Error: Missing required <session-id> argument for "summarize". Run "${CLI_NAME} summarize --help" for usage.\n`,
    );
    return 2;
  }

  const jsonFlag = flags.get("--json") === true;
  const ndjsonFlag = flags.get("--ndjson") === true;
  if (jsonFlag && ndjsonFlag) {
    io.stderr(
      `Error: Options "--json" and "--ndjson" cannot be combined. Run "${CLI_NAME} summarize --help" for usage.\n`,
    );
    return 2;
  }

  let segmentIndex: number | undefined;
  const rawSegment = values.get("--segment");
  if (rawSegment !== undefined) {
    const parsedSegment = parseNonNegativeIntOption(rawSegment, "--segment");
    if (!parsedSegment.ok) {
      io.stderr(`Error: ${parsedSegment.error}\n`);
      return 2;
    }
    segmentIndex = parsedSegment.value;
  }

  const dbPathFlag = values.get("--db");
  const paths = resolveConnectorPaths({
    dbPath: dbPathFlag,
    env: ctx?.env,
    homeDir: ctx?.homeDir,
    platform: ctx?.platform,
    cwd: ctx?.cwd,
  });

  const redactionOptions: RedactionOptions = withCanonicalPathAliases({
    homeDir: paths.homeDir,
    workspaceDir: paths.workspaceDir,
    strict: true,
  });

  let dbHandle = null;
  try {
    dbHandle = openReadOnlyDatabaseSync(paths.opencodeDbPath);
    const repo = new OpenCodeRepository(dbHandle);
    const detail = repo.inspectSession(sessionId, { includeParts: true });
    if (detail === null) {
      io.stderr(`Error: Session "${sessionId}" not found.\n`);
      return 1;
    }

    const report = summarizeSession(detail, {
      redaction: redactionOptions,
      segmentIndex,
    });

    if (segmentIndex !== undefined && report.segments.length === 0) {
      io.stderr(
        `Error: Segment ${segmentIndex} out of range for session "${sessionId}".\n`,
      );
      return 1;
    }

    if (ndjsonFlag) {
      let emittedCount = 0;
      for (const segment of streamSummarySegments(detail, {
        redaction: redactionOptions,
      })) {
        if (segmentIndex !== undefined && segment.index !== segmentIndex) {
          continue;
        }
        io.stdout(
          `${JSON.stringify({
            type: "segment",
            sessionId: report.sessionId,
            segment,
          })}\n`,
        );
        emittedCount += 1;
      }

      io.stdout(
        `${JSON.stringify({
          type: "summary",
          sessionId: report.sessionId,
          title: report.title,
          projectName: report.projectName,
          directory: report.directory,
          agent: report.agent,
          model: report.model,
          totalMessages: report.totalMessages,
          totalCompactions: report.totalCompactions,
          totalToolCalls: report.totalToolCalls,
          totalToolErrors: report.totalToolErrors,
          segmentCount: emittedCount,
          sessionTotals: report.sessionTotals,
          assistantTokens: report.assistantTokens,
          compactionOverheadTokens: report.compactionOverheadTokens,
          unattributedUsageDelta: report.unattributedUsageDelta,
          redaction: report.redaction,
          warnings: report.warnings,
        })}\n`,
      );
      return 0;
    }

    if (jsonFlag) {
      io.stdout(`${JSON.stringify({ ok: true, ...report }, null, 2)}\n`);
      return 0;
    }

    io.stdout(formatSummaryText(report));
    return 0;
  } catch (error) {
    io.stderr(`Error: ${formatSafeCommandError(error, redactionOptions)}\n`);
    return 1;
  } finally {
    if (dbHandle !== null) {
      dbHandle.close();
    }
  }
}
