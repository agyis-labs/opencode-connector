import { CLI_NAME } from "../manifest.ts";
import {
  OpenCodeRepository,
  redactSessionDetail,
} from "../opencode/repository.ts";
import { resolveConnectorPaths } from "../paths.ts";
import { openReadOnlyDatabaseSync } from "../sqlite/adapter.ts";
import type {
  CliIo,
  CliRuntimeContext,
  OpenCodeMessage,
  OpenCodeSessionDetail,
  RedactionOptions,
  RedactionStats,
} from "../types.ts";
import { withCanonicalPathAliases } from "../utils/canonical-paths.ts";
import {
  parseCommandArgs,
  parseNonNegativeIntOption,
  parsePositiveIntOption,
} from "./args.ts";
import { formatSafeCommandError } from "./errors.ts";

function formatInspectHelp(): string {
  return [
    `Usage: ${CLI_NAME} inspect <session-id> [options]`,
    "",
    "Inspect redacted OpenCode session messages, parts, tool calls, and worktree metadata.",
    "",
    "Options:",
    "  --db <path>          Override OpenCode SQLite database path",
    "  --limit <n>          Maximum number of messages to include",
    "  --offset <n>         Number of messages to skip from the start (default: 0)",
    "  --include-reasoning  Include assistant reasoning parts (omitted by default)",
    "  --json               Emit structured JSON output",
    "  --help, -h           Show this help message",
    "",
  ].join("\n");
}

function formatInspectText(
  detail: OpenCodeSessionDetail,
  totalMessages: number,
  offset: number,
  redaction: RedactionStats,
): string {
  const { session, worktree, messages } = detail;
  const lines: string[] = [
    `Session: ${session.id}`,
    `Title: ${session.title ?? "(untitled)"}`,
    `Project: ${session.projectName ?? session.projectId ?? "unknown"} | Agent: ${session.agent ?? "n/a"} | Model: ${session.model ?? "n/a"}`,
    `Directory: ${session.directory ?? "n/a"}${worktree !== null ? ` (worktree strategy: ${worktree.strategy ?? "n/a"})` : ""}`,
    `Tokens: in=${String(session.tokens.input)}, out=${String(session.tokens.output)}, reasoning=${String(session.tokens.reasoning)}, cacheRead=${String(session.tokens.cacheRead)}, cacheWrite=${String(session.tokens.cacheWrite)} | Cost: ${session.cost !== null ? `$${session.cost.toFixed(4)}` : "n/a"}`,
    `Messages: showing ${messages.length} of ${totalMessages} (offset=${offset})`,
    "",
  ];

  for (const msg of messages) {
    lines.push(
      `[seq=${String(msg.seq)} | ${msg.type} | ${msg.id}]`,
    );
    if (msg.text !== null && msg.text.length > 0) {
      lines.push(`  text: ${msg.text}`);
    }
    if (msg.summary !== null && msg.summary.length > 0) {
      lines.push(
        `  compaction (${msg.reason ?? "n/a"}, status=${msg.status ?? "n/a"}, keepID=${msg.keepMessageId ?? "n/a"}): ${msg.summary}`,
      );
    }
    if (msg.outcome !== null) {
      lines.push(`  outcome: ${msg.outcome}`);
    }
    for (const part of msg.parts) {
      if (part.rawKind === "tool" && part.tool !== null) {
        const errSuffix =
          part.tool.error !== null ? ` error=${part.tool.error.message}` : "";
        lines.push(
          `  part#${part.ordinal} [tool:${part.tool.name}] status=${part.tool.status ?? "n/a"}${errSuffix}`,
        );
      } else if (part.text !== null && part.text.length > 0) {
        lines.push(`  part#${part.ordinal} [${part.type}]: ${part.text}`);
      }
    }
  }

  lines.push("");
  lines.push(
    `Redaction: secrets=${redaction.secretsRedacted}, paths=${redaction.pathsAnonymized}, blocked=${redaction.blockedRefs} (dirtyroom=${String(redaction.dirtyroomDetected)})`,
  );
  return `${lines.join("\n")}\n`;
}

export function handleInspectCommand(
  args: readonly string[],
  io: CliIo,
  ctx?: CliRuntimeContext,
): number {
  const parsedResult = parseCommandArgs(args, {
    commandName: "inspect",
    booleanFlags: ["--include-reasoning", "--json"],
    valueFlags: ["--db", "--limit", "--offset"],
    maxPositionals: 1,
  });

  if (!parsedResult.ok) {
    io.stderr(
      `Error: ${parsedResult.error} Run "${CLI_NAME} inspect --help" for usage.\n`,
    );
    return 2;
  }

  const { help, flags, values, positionals } = parsedResult.parsed;
  if (help) {
    io.stdout(formatInspectHelp());
    return 0;
  }

  const sessionId = positionals[0];
  if (sessionId === undefined || sessionId.trim().length === 0) {
    io.stderr(
      `Error: Missing required <session-id> argument for "inspect". Run "${CLI_NAME} inspect --help" for usage.\n`,
    );
    return 2;
  }

  let limit: number | undefined;
  const rawLimit = values.get("--limit");
  if (rawLimit !== undefined) {
    const parsedLimit = parsePositiveIntOption(rawLimit, "--limit");
    if (!parsedLimit.ok) {
      io.stderr(`Error: ${parsedLimit.error}\n`);
      return 2;
    }
    limit = parsedLimit.value;
  }

  let offset = 0;
  const rawOffset = values.get("--offset");
  if (rawOffset !== undefined) {
    const parsedOffset = parseNonNegativeIntOption(rawOffset, "--offset");
    if (!parsedOffset.ok) {
      io.stderr(`Error: ${parsedOffset.error}\n`);
      return 2;
    }
    offset = parsedOffset.value;
  }

  const includeReasoning = flags.get("--include-reasoning") === true;
  const jsonFlag = flags.get("--json") === true;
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
    const rawDetail = repo.inspectSession(sessionId, { includeParts: true });
    if (rawDetail === null) {
      io.stderr(`Error: Session "${sessionId}" not found.\n`);
      return 1;
    }

    const totalMessages = rawDetail.messages.length;
    const slicedMessages = rawDetail.messages
      .slice(offset, limit !== undefined ? offset + limit : undefined)
      .map((msg): OpenCodeMessage => {
        if (includeReasoning) {
          return msg;
        }
        return {
          ...msg,
          parts: msg.parts.filter((part) => part.rawKind !== "reasoning"),
        };
      });

    const filteredDetail: OpenCodeSessionDetail = {
      ...rawDetail,
      messages: slicedMessages,
    };

    const redacted = redactSessionDetail(filteredDetail, redactionOptions);

    if (jsonFlag) {
      io.stdout(
        `${JSON.stringify(
          {
            ok: true,
            session: redacted.value.session,
            worktree: redacted.value.worktree,
            summaryDiffs: redacted.value.summaryDiffs,
            metadata: redacted.value.metadata,
            totalMessages,
            offset,
            limit: limit ?? null,
            includeReasoning,
            messages: redacted.value.messages,
            redaction: redacted.stats,
            warnings: redacted.value.warnings,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    io.stdout(
      formatInspectText(redacted.value, totalMessages, offset, redacted.stats),
    );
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
