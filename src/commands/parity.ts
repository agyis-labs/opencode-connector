import { CLI_NAME } from "../manifest.ts";
import { inspectParity } from "../parity/inspector.ts";
import { resolveConnectorPaths } from "../paths.ts";
import type {
  CliIo,
  CliRuntimeContext,
  ParityReport,
  RedactionOptions,
} from "../types.ts";
import { withCanonicalPathAliases } from "../utils/canonical-paths.ts";
import { parseCommandArgs } from "./args.ts";
import { formatSafeCommandError } from "./errors.ts";

function formatParityHelp(): string {
  return [
    `Usage: ${CLI_NAME} parity [--workspace <path>] [--json]`,
    "",
    "Compare skills and MCP configurations across Antigravity and OpenCode.",
    "Never reads or emits MCP environment variable values or auth headers.",
    "",
    "Options:",
    "  --workspace <path>  Include project-local skills and opencode.json(c) overrides",
    "  --json              Emit structured JSON output",
    "  --help, -h          Show this help message",
    "",
  ].join("\n");
}

function formatParityText(report: ParityReport): string {
  const { skills, mcp, redaction, warnings } = report;
  const lines: string[] = [
    "Cross-Platform Parity Report (Antigravity <-> OpenCode)",
    "",
    "Skills:",
    `  Shared (${skills.sharedNames.length}): ${skills.sharedNames.join(", ") || "(none)"}`,
    `  Antigravity Only (${skills.antigravityOnly.length}): ${skills.antigravityOnly.join(", ") || "(none)"}`,
    `  OpenCode Only (${skills.opencodeOnly.length}): ${skills.opencodeOnly.join(", ") || "(none)"}`,
    `  Shadowed Duplicates (${skills.shadowedDuplicates.length}): ${skills.shadowedDuplicates.join(", ") || "(none)"}`,
    "",
    "MCP Servers:",
    `  Shared (${mcp.shared.length}): ${mcp.shared.join(", ") || "(none)"}`,
    `  Antigravity Only (${mcp.antigravityOnly.length}): ${mcp.antigravityOnly.join(", ") || "(none)"}`,
    `  OpenCode Only (${mcp.opencodeOnly.length}): ${mcp.opencodeOnly.join(", ") || "(none)"}`,
    `  Mismatches (${mcp.mismatches.length}):`,
  ];

  if (mcp.mismatches.length === 0) {
    lines.push("    (none)");
  } else {
    for (const m of mcp.mismatches) {
      lines.push(`    - ${m.serverName} [${m.kind}]: ${m.detail}`);
    }
  }

  if (warnings.length > 0) {
    lines.push("");
    lines.push(`Warnings (${warnings.length}):`);
    for (const warning of warnings) {
      lines.push(`  - ${warning}`);
    }
  }

  lines.push("");
  lines.push(
    `Redaction: secrets=${redaction.secretsRedacted}, paths=${redaction.pathsAnonymized}, blocked=${redaction.blockedRefs}`,
  );
  return `${lines.join("\n")}\n`;
}

export function handleParityCommand(
  args: readonly string[],
  io: CliIo,
  ctx?: CliRuntimeContext,
): number {
  const parsedResult = parseCommandArgs(args, {
    commandName: "parity",
    booleanFlags: ["--json"],
    valueFlags: ["--workspace"],
    maxPositionals: 0,
  });

  if (!parsedResult.ok) {
    io.stderr(
      `Error: ${parsedResult.error} Run "${CLI_NAME} parity --help" for usage.\n`,
    );
    return 2;
  }

  const { help, flags, values } = parsedResult.parsed;
  if (help) {
    io.stdout(formatParityHelp());
    return 0;
  }

  const jsonFlag = flags.get("--json") === true;
  const workspaceDir = values.get("--workspace");

  let errorRedaction: RedactionOptions = withCanonicalPathAliases({
    homeDir: ctx?.homeDir,
    workspaceDir: workspaceDir ?? ctx?.cwd,
  });

  try {
    const resolved = resolveConnectorPaths({
      workspaceDir,
      env: ctx?.env,
      homeDir: ctx?.homeDir,
      platform: ctx?.platform,
      cwd: ctx?.cwd,
    });
    errorRedaction = withCanonicalPathAliases({
      homeDir: resolved.homeDir,
      workspaceDir: resolved.workspaceDir,
    });

    const report = inspectParity({
      workspaceDir,
      env: ctx?.env,
      homeDir: ctx?.homeDir,
      platform: ctx?.platform,
      cwd: ctx?.cwd,
    });

    if (jsonFlag) {
      io.stdout(`${JSON.stringify({ ok: true, ...report }, null, 2)}\n`);
      return 0;
    }

    io.stdout(formatParityText(report));
    return 0;
  } catch (error) {
    io.stderr(`Error: ${formatSafeCommandError(error, errorRedaction)}\n`);
    return 1;
  }
}
