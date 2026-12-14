import { CLI_NAME } from "../manifest.ts";
import { OpenCodeRepository } from "../opencode/repository.ts";
import { resolveConnectorPaths } from "../paths.ts";
import { redactText } from "../redaction.ts";
import { openReadOnlyDatabaseSync } from "../sqlite/adapter.ts";
import {
  ALL_TELEMETRY_RECORD_TYPES,
  TELEMETRY_SCHEMA_VERSION,
  TELEMETRY_SOURCE,
  TelemetryOutputPathError,
  exportTelemetryFromRepository,
  formatTelemetryJsonl,
  parseTelemetryRecordTypes,
  validateTelemetryOutputPath,
  writeTelemetryJsonlAtomic,
  type TelemetryRecord,
  type TelemetryRecordCounts,
  type TelemetryRecordType,
} from "../telemetry/exporter.ts";
import type {
  CliIo,
  CliRuntimeContext,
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

export interface TelemetryCommandReport {
  readonly ok: true;
  readonly schemaVersion: typeof TELEMETRY_SCHEMA_VERSION;
  readonly source: typeof TELEMETRY_SOURCE;
  readonly dbPath: string;
  readonly outputPath: string | null;
  readonly recordTypes: readonly TelemetryRecordType[];
  readonly counts: TelemetryRecordCounts;
  readonly redaction: RedactionStats;
  readonly warnings: readonly SchemaWarning[];
  readonly records?: readonly TelemetryRecord[] | undefined;
}

function formatTelemetryHelp(): string {
  return [
    `Usage: ${CLI_NAME} telemetry [options]`,
    "",
    "Export Audit Pipeline v2 normalized JSONL telemetry from OpenCode via strictly read-only SQLite.",
    "",
    "Options:",
    "  --db <path>            Override OpenCode SQLite database path",
    "  --session <id>         Export telemetry for a single session ID",
    "  --project <filter>     Filter sessions by project id, slug, name, or worktree substring",
    "  --worktree <filter>    Filter sessions by session or worktree directory substring",
    "  --since <dur|iso|ms>   Filter sessions updated on/after duration (e.g. 24h), ISO-8601, or epoch ms",
    "  --include-archived     Include archived sessions",
    "  --limit <n>            Maximum sessions to export (default: 20; ignored with --session)",
    `  --record-types <csv>   Subset of ${ALL_TELEMETRY_RECORD_TYPES.join(",")} (default: all)`,
    "  --output <path>        Atomically write JSONL stream to file instead of stdout",
    "  --json                 Emit structured JSON summary report (omits records when --output is set)",
    "  --help, -h             Show this help message",
    "",
  ].join("\n");
}

function sanitizeDisplayPath(
  rawPath: string,
  redactionOptions: RedactionOptions,
): string {
  return redactText(rawPath, {
    ...redactionOptions,
    failOnBlocked: false,
  }).value;
}

function formatTelemetrySummaryText(
  dbPath: string,
  outputPath: string,
  bytesWritten: number,
  counts: TelemetryRecordCounts,
  redaction: RedactionStats,
  warningCount: number,
): string {
  const lines: string[] = [
    `Telemetry Exported (${TELEMETRY_SCHEMA_VERSION} / ${TELEMETRY_SOURCE})`,
    `DB: ${dbPath}`,
    `Output: ${outputPath} (${bytesWritten} bytes)`,
    `Records: total=${counts.total} (sessions=${counts.sessions}, steps=${counts.steps}, tool_calls=${counts.tool_calls}, user_interventions=${counts.user_interventions})`,
    `Redaction: secrets=${redaction.secretsRedacted}, paths=${redaction.pathsAnonymized}, blocked=${redaction.blockedRefs} (dirtyroom=${String(redaction.dirtyroomDetected)})`,
  ];
  if (warningCount > 0) {
    lines.push(`Warnings: ${warningCount}`);
  }
  return `${lines.join("\n")}\n`;
}

export function handleTelemetryCommand(
  args: readonly string[],
  io: CliIo,
  ctx?: CliRuntimeContext,
): number {
  const parsedResult = parseCommandArgs(args, {
    commandName: "telemetry",
    booleanFlags: ["--include-archived", "--json"],
    valueFlags: [
      "--db",
      "--session",
      "--project",
      "--worktree",
      "--since",
      "--limit",
      "--record-types",
      "--output",
    ],
    maxPositionals: 0,
  });

  if (!parsedResult.ok) {
    io.stderr(
      `Error: ${parsedResult.error} Run "${CLI_NAME} telemetry --help" for usage.\n`,
    );
    return 2;
  }

  const { help, flags, values } = parsedResult.parsed;
  if (help) {
    io.stdout(formatTelemetryHelp());
    return 0;
  }

  const rawSession = values.get("--session");
  let sessionId: string | undefined;
  if (rawSession !== undefined) {
    const trimmed = rawSession.trim();
    if (trimmed.length === 0) {
      io.stderr('Error: Option "--session" requires a non-empty session ID.\n');
      return 2;
    }
    sessionId = trimmed;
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

  let recordTypes: readonly TelemetryRecordType[] | undefined;
  const rawRecordTypes = values.get("--record-types");
  if (rawRecordTypes !== undefined) {
    const parsedTypes = parseTelemetryRecordTypes(rawRecordTypes);
    if (!parsedTypes.ok) {
      io.stderr(`Error: ${parsedTypes.error}\n`);
      return 2;
    }
    recordTypes = parsedTypes.value;
  }

  const rawOutput = values.get("--output");
  if (rawOutput !== undefined) {
    const outputCheck = validateTelemetryOutputPath(rawOutput, ctx?.cwd);
    if (!outputCheck.ok) {
      io.stderr(`Error: ${outputCheck.error}\n`);
      return 2;
    }
  }

  const includeArchived = flags.get("--include-archived") === true;
  const jsonFlag = flags.get("--json") === true;
  const project = values.get("--project");
  const worktree = values.get("--worktree");
  const dbPathFlag = values.get("--db");

  const workspaceDir = ctx?.cwd ?? process.cwd();
  const paths = resolveConnectorPaths({
    dbPath: dbPathFlag,
    workspaceDir,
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
    const result = exportTelemetryFromRepository(repo, {
      sessionId,
      project,
      worktree,
      sinceMs,
      includeArchived,
      limit,
      recordTypes,
      redaction: redactionOptions,
    });

    const safeDbPath = sanitizeDisplayPath(
      paths.opencodeDbPath,
      redactionOptions,
    );

    let safeOutputPath: string | null = null;
    let bytesWritten = 0;

    if (rawOutput !== undefined) {
      const writeResult = writeTelemetryJsonlAtomic(rawOutput, result.records, {
        cwd: ctx?.cwd,
      });
      safeOutputPath = sanitizeDisplayPath(
        writeResult.outputPath,
        redactionOptions,
      );
      bytesWritten = writeResult.bytesWritten;
    }

    if (jsonFlag) {
      const report: TelemetryCommandReport = {
        ok: true,
        schemaVersion: result.schemaVersion,
        source: result.source,
        dbPath: safeDbPath,
        outputPath: safeOutputPath,
        recordTypes: result.recordTypes,
        counts: result.counts,
        redaction: result.redaction,
        warnings: result.warnings,
        ...(safeOutputPath === null ? { records: result.records } : {}),
      };
      io.stdout(`${JSON.stringify(report, null, 2)}\n`);
      return 0;
    }

    if (safeOutputPath !== null) {
      io.stdout(
        formatTelemetrySummaryText(
          safeDbPath,
          safeOutputPath,
          bytesWritten,
          result.counts,
          result.redaction,
          result.warnings.length,
        ),
      );
      return 0;
    }

    io.stdout(formatTelemetryJsonl(result.records));
    return 0;
  } catch (error) {
    io.stderr(`Error: ${formatSafeCommandError(error, redactionOptions)}\n`);
    return error instanceof TelemetryOutputPathError ? 2 : 1;
  } finally {
    if (dbHandle !== null) {
      dbHandle.close();
    }
  }
}
