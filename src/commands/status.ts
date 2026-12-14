import { CLI_NAME } from "../manifest.ts";
import { resolveConnectorPaths } from "../paths.ts";
import {
  collectStatusReport,
  type StatusReport,
} from "../status/discovery.ts";
import type { CliIo, CliRuntimeContext, RedactionOptions } from "../types.ts";
import { withCanonicalPathAliases } from "../utils/canonical-paths.ts";
import { parseCommandArgs } from "./args.ts";
import { formatSafeCommandError } from "./errors.ts";

function formatStatusHelp(): string {
  return [
    `Usage: ${CLI_NAME} status [--manifest] [--db <path>] [--json]`,
    "",
    "Inspect connector manifest, read-only SQLite DB, and local service metadata.",
    "Use --manifest for zero-IO manifest output without touching the filesystem or SQLite.",
    "",
    "Options:",
    "  --manifest       Print ConnectorManifest only (zero filesystem or SQLite IO)",
    "  --db <path>      Override OpenCode SQLite database path",
    "  --json           Emit structured JSON output",
    "  --help, -h       Show this help message",
    "",
  ].join("\n");
}

function formatStatusText(report: StatusReport): string {
  const { manifest, discovery } = report;
  const lines: string[] = [
    `${manifest.packageName} ${manifest.version} (${manifest.cliName})`,
    `Connector: ${manifest.name} | Runtime: ${manifest.runtime} | Readiness: ${report.readiness}`,
    `Host DB Accessed: ${String(report.hostDbAccessed)}${report.mode === "manifest" ? " (manifest zero-IO mode)" : ""}`,
    `Implemented Commands: ${manifest.implementedCommands.join(", ")}`,
    `Planned Commands: ${manifest.plannedCommands.join(", ")}`,
  ];

  if (report.mode === "manifest") {
    lines.push("");
    lines.push("Transports:");
    for (const transport of manifest.transports) {
      lines.push(
        `  - ${transport.id} (${transport.mode}, ${transport.status}, Phase ${transport.targetPhase}): ${transport.primaryDriver}`,
      );
    }
    lines.push("");
    lines.push("Day-1 Safety Invariants:");
    lines.push(
      `  - SQLite Read-Only: ${String(manifest.safetyInvariants.sqliteReadOnly)} (PRAGMA query_only = ON, zero raw writes)`,
    );
    lines.push(
      `  - Redaction Default ON: ${String(manifest.safetyInvariants.redactionDefaultOn)} (fail-closed, blocks .dirtyroom/ & secret files)`,
    );
    lines.push(
      `  - Crosstalk Hop Ceiling: default ${manifest.safetyInvariants.crosstalkDefaultMaxHops}, hard max ${manifest.safetyInvariants.crosstalkMaxHops}`,
    );
    lines.push(
      `  - Steering Dry-Run Default: ${String(manifest.safetyInvariants.dryRunDefaultForSteering)}`,
    );
  } else if (discovery !== undefined) {
    const { db, service } = discovery;
    lines.push("");
    lines.push("OpenCode SQLite (Read-Only):");
    lines.push(`  Path: ${db.path} (source: ${db.source})`);
    lines.push(
      `  Exists: ${String(db.exists)} | Readable: ${String(db.readable)}${db.driver !== null ? ` | Driver: ${db.driver}` : ""}`,
    );
    if (db.capabilities !== null) {
      lines.push(
        `  Schema: ${db.capabilities.flavor} (tables: ${db.capabilities.allTableCount}, excluded sensitive: ${db.capabilities.excludedSensitiveTablesPresent.length})`,
      );
    }
    if (db.counts !== null) {
      lines.push(
        `  Counts: projects=${String(db.counts.projects)}, worktrees=${String(db.counts.worktrees)}, sessions=${String(db.counts.sessions)}, messages=${String(db.counts.messages)}, parts=${String(db.counts.parts)}, kv=${String(db.counts.kv)}`,
      );
    }
    if (db.error !== null) {
      lines.push(`  Error: ${db.error}`);
    }

    lines.push("");
    lines.push("OpenCode Local Service:");
    lines.push(
      `  Found: ${String(service.found)}${service.activeSource !== null ? ` (active source: ${service.activeSource})` : ""}`,
    );
    if (service.state.found) {
      lines.push(
        `  State (${service.state.path}): pid=${String(service.state.pid)}, url=${String(service.state.url)}, version=${String(service.state.version)}`,
      );
    }
    if (service.config.found) {
      lines.push(
        `  Config (${service.config.path}): disabled=${String(service.config.disabled)}, remote=${String(service.config.remote)}, hostname=${String(service.config.hostname)}, port=${String(service.config.port)}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

export function handleStatusCommand(
  args: readonly string[],
  io: CliIo,
  ctx?: CliRuntimeContext,
): number {
  const parsedResult = parseCommandArgs(args, {
    commandName: "status",
    booleanFlags: ["--manifest", "--json"],
    valueFlags: ["--db"],
    maxPositionals: 0,
  });

  if (!parsedResult.ok) {
    io.stderr(
      `Error: ${parsedResult.error} Run "${CLI_NAME} status --help" for usage.\n`,
    );
    return 2;
  }

  const { help, flags, values } = parsedResult.parsed;
  if (help) {
    io.stdout(formatStatusHelp());
    return 0;
  }

  const manifestFlag = flags.get("--manifest") === true;
  const jsonFlag = flags.get("--json") === true;
  const dbPath = values.get("--db");

  let errorRedaction: RedactionOptions = withCanonicalPathAliases({
    homeDir: ctx?.homeDir,
    workspaceDir: ctx?.cwd,
  });

  try {
    if (!manifestFlag) {
      const resolved = resolveConnectorPaths({
        dbPath,
        env: ctx?.env,
        homeDir: ctx?.homeDir,
        platform: ctx?.platform,
        cwd: ctx?.cwd,
      });
      errorRedaction = withCanonicalPathAliases({
        homeDir: resolved.homeDir,
        workspaceDir: resolved.workspaceDir,
      });
    }

    const report = manifestFlag
      ? collectStatusReport({ manifestOnly: true })
      : collectStatusReport({
          manifestOnly: false,
          paths: {
            dbPath,
            env: ctx?.env,
            homeDir: ctx?.homeDir,
            platform: ctx?.platform,
            cwd: ctx?.cwd,
          },
        });

    if (jsonFlag) {
      io.stdout(`${JSON.stringify(report, null, 2)}\n`);
      return 0;
    }

    io.stdout(formatStatusText(report));
    return 0;
  } catch (error) {
    io.stderr(`Error: ${formatSafeCommandError(error, errorRedaction)}\n`);
    return 1;
  }
}
