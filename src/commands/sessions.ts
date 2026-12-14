import { CLI_NAME } from "../manifest.ts";
import {
  OpenCodeRepository,
  redactSessionSummary,
} from "../opencode/repository.ts";
import { resolveConnectorPaths } from "../paths.ts";
import {
  createEmptyRedactionStats,
  mergeRedactionStats,
  redactText,
  redactUnknown,
} from "../redaction.ts";
import { openReadOnlyDatabaseSync } from "../sqlite/adapter.ts";
import type {
  CliIo,
  CliRuntimeContext,
  OpenCodeSessionSummary,
  RedactionOptions,
  RedactionStats,
  SchemaWarning,
} from "../types.ts";
import { withCanonicalPathAliases } from "../utils/canonical-paths.ts";
import {
  parseCommandArgs,
  parsePositiveIntOption,
  parseSinceToEpochMs,
} from "./args.ts";
import { formatSafeCommandError } from "./errors.ts";

function formatSessionsHelp(): string {
  return [
    `Usage: ${CLI_NAME} sessions [options]`,
    "",
    "List and filter OpenCode sessions via strictly read-only SQLite.",
    "",
    "Options:",
    "  --db <path>          Override OpenCode SQLite database path",
    "  --project <filter>   Filter by project id, name, worktree, or slug substring",
    "  --worktree <filter>  Filter by session or worktree directory substring",
    "  --since <dur|iso>    Filter updated sessions since duration (e.g. 30m, 24h, 7d), ISO-8601, or epoch ms",
    "  --include-archived   Include archived sessions",
    "  --limit <n>          Maximum number of sessions to return (default: 20)",
    "  --json               Emit structured JSON output",
    "  --help, -h           Show this help message",
    "",
  ].join("\n");
}

function formatTimestamp(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) {
    return "n/a";
  }
  return new Date(ms).toISOString();
}

function formatSessionsText(
  dbPath: string,
  sessions: readonly OpenCodeSessionSummary[],
  redaction: RedactionStats,
): string {
  const lines: string[] = [
    `OpenCode Sessions (${sessions.length}) — DB: ${dbPath}`,
  ];

  if (sessions.length === 0) {
    lines.push("  No matching sessions found.");
  } else {
    for (const s of sessions) {
      const archivedTag = s.isArchived ? " [archived]" : "";
      const projectLabel = s.projectName ?? s.projectId ?? "unknown";
      const modelLabel = s.model ?? "n/a";
      const msgLabel =
        s.messageCount !== null ? `${s.messageCount} msgs` : "n/a msgs";
      const compLabel =
        s.compactionCount !== null ? `${s.compactionCount} compactions` : "n/a";
      const costLabel = s.cost !== null ? `$${s.cost.toFixed(4)}` : "n/a";
      lines.push(
        `- ${s.id}${archivedTag} | updated=${formatTimestamp(s.timeUpdated)} | project=${projectLabel} | model=${modelLabel} | ${msgLabel}, ${compLabel} | cost=${costLabel}`,
      );
      if (s.title !== null && s.title.length > 0) {
        lines.push(`    title: ${s.title}`);
      }
      if (s.directory !== null && s.directory.length > 0) {
        lines.push(
          `    dir: ${s.directory}${s.worktreeStrategy !== null ? ` (${s.worktreeStrategy})` : ""}`,
        );
      }
    }
  }

  lines.push(
    `Redaction: secrets=${redaction.secretsRedacted}, paths=${redaction.pathsAnonymized}, blocked=${redaction.blockedRefs}`,
  );
  return `${lines.join("\n")}\n`;
}

export function handleSessionsCommand(
  args: readonly string[],
  io: CliIo,
  ctx?: CliRuntimeContext,
): number {
  const parsedResult = parseCommandArgs(args, {
    commandName: "sessions",
    booleanFlags: ["--include-archived", "--json"],
    valueFlags: ["--db", "--project", "--worktree", "--since", "--limit"],
    maxPositionals: 0,
  });

  if (!parsedResult.ok) {
    io.stderr(
      `Error: ${parsedResult.error} Run "${CLI_NAME} sessions --help" for usage.\n`,
    );
    return 2;
  }

  const { help, flags, values } = parsedResult.parsed;
  if (help) {
    io.stdout(formatSessionsHelp());
    return 0;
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

  let sinceMs: number | undefined;
  const rawSince = values.get("--since");
  if (rawSince !== undefined) {
    const parsedSince = parseSinceToEpochMs(rawSince, ctx?.nowMs);
    if (!parsedSince.ok) {
      io.stderr(`Error: ${parsedSince.error}\n`);
      return 2;
    }
    sinceMs = parsedSince.value;
  }

  const includeArchived = flags.get("--include-archived") === true;
  const jsonFlag = flags.get("--json") === true;
  const project = values.get("--project");
  const worktree = values.get("--worktree");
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
    const rawSessions = repo.listSessions({
      project,
      worktree,
      sinceMs,
      includeArchived,
      limit,
    });

    const statsBucket: RedactionStats[] = [];
    const safeDbPath = redactText(paths.opencodeDbPath, redactionOptions);
    statsBucket.push(safeDbPath.stats);

    const sessions: OpenCodeSessionSummary[] = [];
    for (const item of rawSessions) {
      const redacted = redactSessionSummary(item, redactionOptions);
      statsBucket.push(redacted.stats);
      sessions.push(redacted.value);
    }

    const redactedWarnings = redactUnknown<readonly SchemaWarning[]>(
      repo.capabilities.warnings,
      redactionOptions,
    );
    statsBucket.push(redactedWarnings.stats);

    const redaction =
      statsBucket.length === 0
        ? createEmptyRedactionStats(true)
        : mergeRedactionStats(...statsBucket);

    if (jsonFlag) {
      io.stdout(
        `${JSON.stringify(
          {
            ok: true,
            dbPath: safeDbPath.value,
            dbSource: paths.opencodeDbSource,
            driver: dbHandle.driver,
            count: sessions.length,
            sessions,
            redaction,
            warnings: redactedWarnings.value,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    io.stdout(formatSessionsText(safeDbPath.value, sessions, redaction));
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
