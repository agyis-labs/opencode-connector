#!/usr/bin/env bun

import { handleBatonCommand } from "./commands/baton.ts";
import { handleInspectCommand } from "./commands/inspect.ts";
import { handleParityCommand } from "./commands/parity.ts";
import { handleSessionsCommand } from "./commands/sessions.ts";
import { handleStatusCommand } from "./commands/status.ts";
import { handleSummarizeCommand } from "./commands/summarize.ts";
import { handleTelemetryCommand } from "./commands/telemetry.ts";
import {
  CLI_NAME,
  IMPLEMENTED_COMMAND_SPECS,
  PACKAGE_NAME,
  PLANNED_COMMAND_SPECS,
  VERSION,
  type PlannedCommandSpec,
} from "./manifest.ts";
import type { StatusReport } from "./status/discovery.ts";
import type { CliIo, CliRuntimeContext } from "./types.ts";

export type { CliIo, CliRuntimeContext, StatusReport };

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
  const implementedLines = IMPLEMENTED_COMMAND_SPECS.map(
    (spec) => `  ${spec.name.padEnd(12)} ${spec.summary}`,
  ).join("\n");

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
    "Implemented Commands (Phase 1 + Phase 2):",
    implementedLines,
    "",
    "Planned Commands (Phases 3-4):",
    plannedLines,
    "",
    "Examples:",
    `  ${CLI_NAME} --version`,
    `  ${CLI_NAME} status --manifest --json`,
    `  ${CLI_NAME} sessions --limit 10 --json`,
    `  ${CLI_NAME} inspect <session-id> --json`,
    `  ${CLI_NAME} summarize <session-id> --ndjson`,
    `  ${CLI_NAME} parity --workspace . --json`,
    `  ${CLI_NAME} baton --to-project <repo> --summary "..." --json`,
    `  ${CLI_NAME} telemetry --limit 10 --output telemetry.jsonl`,
    "",
  ].join("\n");
}

export function runCli(
  argv: readonly string[],
  io: CliIo = DEFAULT_IO,
  ctx?: CliRuntimeContext,
): number {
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

  const rest = argv.slice(1);
  switch (first) {
    case "status":
      return handleStatusCommand(rest, io, ctx);
    case "sessions":
      return handleSessionsCommand(rest, io, ctx);
    case "inspect":
      return handleInspectCommand(rest, io, ctx);
    case "summarize":
      return handleSummarizeCommand(rest, io, ctx);
    case "parity":
      return handleParityCommand(rest, io, ctx);
    case "baton":
      return handleBatonCommand(rest, io, ctx);
    case "telemetry":
      return handleTelemetryCommand(rest, io, ctx);
    default:
      break;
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
