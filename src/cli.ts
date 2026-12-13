#!/usr/bin/env bun

import {
  CLI_NAME,
  CONNECTOR_MANIFEST,
  PACKAGE_NAME,
  PLANNED_COMMAND_SPECS,
  VERSION,
  type ConnectorManifest,
  type PlannedCommandSpec,
} from "./index.ts";

export interface CliIo {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
}

export interface StatusReport {
  readonly ok: true;
  readonly mode: "manifest" | "status";
  readonly phase: 0;
  readonly readiness: "phase-0-scaffold";
  readonly hostDbAccessed: false;
  readonly manifest: ConnectorManifest;
}

const DEFAULT_IO: CliIo = {
  stdout: (chunk: string): void => {
    process.stdout.write(chunk);
  },
  stderr: (chunk: string): void => {
    process.stderr.write(chunk);
  },
};

const PLANNED_COMMAND_MAP: ReadonlyMap<string, PlannedCommandSpec> = new Map(
  PLANNED_COMMAND_SPECS.map((spec) => [spec.name, spec]),
);

function formatHelp(): string {
  const plannedLines = PLANNED_COMMAND_SPECS.map(
    (spec) =>
      `  ${spec.name.padEnd(12)} [planned · Phase ${spec.phase}] ${spec.summary}`,
  ).join("\n");

  return [
    `${CLI_NAME} (${PACKAGE_NAME} ${VERSION})`,
    "Active bidirectional OpenCode connector for Antigravity and agyis-harness.",
    "",
    "Usage:",
    `  ${CLI_NAME} <command> [options]`,
    `  ${CLI_NAME} --version | -v`,
    `  ${CLI_NAME} --help | -h`,
    "",
    "Phase 0 Commands (implemented):",
    "  status       Print connector manifest and Phase 0 readiness (zero host DB access)",
    "               Options: --manifest, --json, --help",
    "",
    "Planned Commands (Phases 1-4):",
    plannedLines,
    "",
    "Examples:",
    `  ${CLI_NAME} --version`,
    `  ${CLI_NAME} status --manifest --json`,
    "",
  ].join("\n");
}

function formatStatusHelp(): string {
  return [
    `Usage: ${CLI_NAME} status [--manifest] [--json]`,
    "",
    "Prints ConnectorManifest metadata and Phase 0 readiness.",
    "Phase 0 performs zero host SQLite or filesystem discovery.",
    "",
    "Options:",
    "  --manifest   Include full transport and safety invariant manifest details",
    "  --json       Emit structured JSON output",
    "  --help, -h   Show this help message",
    "",
  ].join("\n");
}

function formatStatusText(report: StatusReport): string {
  const { manifest } = report;
  const lines: string[] = [
    `${manifest.packageName} ${manifest.version} (${manifest.cliName})`,
    `Connector: ${manifest.name} | Runtime: ${manifest.runtime} | Readiness: ${report.readiness}`,
    `Host DB Accessed: ${String(report.hostDbAccessed)} (Phase 0 zero-IO mode)`,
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
  }

  return `${lines.join("\n")}\n`;
}

function handleStatus(args: readonly string[], io: CliIo): number {
  let manifestFlag = false;
  let jsonFlag = false;

  for (const arg of args) {
    if (arg === "--manifest") {
      manifestFlag = true;
    } else if (arg === "--json") {
      jsonFlag = true;
    } else if (arg === "--help" || arg === "-h") {
      io.stdout(formatStatusHelp());
      return 0;
    } else {
      io.stderr(
        `Error: Unknown option or argument "${arg}" for "status". Run "${CLI_NAME} status --help" for usage.\n`,
      );
      return 2;
    }
  }

  const report: StatusReport = {
    ok: true,
    mode: manifestFlag ? "manifest" : "status",
    phase: 0,
    readiness: "phase-0-scaffold",
    hostDbAccessed: false,
    manifest: CONNECTOR_MANIFEST,
  };

  if (jsonFlag) {
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }

  io.stdout(formatStatusText(report));
  return 0;
}

export function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): number {
  const first = argv[0];

  if (first === undefined) {
    io.stdout(formatHelp());
    return 0;
  }

  if (first === "--version" || first === "-v") {
    if (argv.length > 1) {
      io.stderr(
        `Error: Unexpected argument "${argv[1]}" after "${first}". Run "${CLI_NAME} --help" for usage.\n`,
      );
      return 2;
    }
    io.stdout(`${PACKAGE_NAME} ${VERSION}\n`);
    return 0;
  }

  if (first === "--help" || first === "-h") {
    if (argv.length > 1) {
      io.stderr(
        `Error: Unexpected argument "${argv[1]}" after "${first}". Run "${CLI_NAME} --help" for usage.\n`,
      );
      return 2;
    }
    io.stdout(formatHelp());
    return 0;
  }

  if (first === "status") {
    return handleStatus(argv.slice(1), io);
  }

  const planned = PLANNED_COMMAND_MAP.get(first);
  if (planned !== undefined) {
    io.stderr(
      `Error: Command "${planned.name}" is planned for Phase ${planned.phase} and not yet implemented in ${VERSION}. Run "${CLI_NAME} --help" for usage.\n`,
    );
    return 2;
  }

  io.stderr(
    `Error: Unknown command or flag "${first}". Run "${CLI_NAME} --help" for usage.\n`,
  );
  return 2;
}

if (import.meta.main) {
  const exitCode = runCli(Bun.argv.slice(2));
  process.exit(exitCode);
}
