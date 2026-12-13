#!/usr/bin/env bun

import { homedir } from "node:os";

import { runCli, type CliIo } from "../src/cli.ts";
import { isRecord } from "../src/utils/narrow.ts";

const SECRET_LEAK_PATTERNS: readonly RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bBearer\s+(?!\[REDACTED:|\[BLOCKED:)[A-Za-z0-9._~+/=-]{16,}/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
];

function captureCli(argv: readonly string[]): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  let stdout = "";
  let stderr = "";
  const io: CliIo = {
    stdout: (chunk: string): void => {
      stdout += chunk;
    },
    stderr: (chunk: string): void => {
      stderr += chunk;
    },
  };
  const exitCode = runCli(argv, io);
  return { exitCode, stdout, stderr };
}

function assertNoLeaks(label: string, payload: string, hostHome: string): void {
  if (hostHome.length > 1 && payload.includes(hostHome)) {
    throw new Error(
      `Live smoke leak check failed (${label}): output contained unredacted host home directory.`,
    );
  }
  for (const pattern of SECRET_LEAK_PATTERNS) {
    if (pattern.test(payload)) {
      throw new Error(
        `Live smoke leak check failed (${label}): output matched secret pattern ${pattern.source}.`,
      );
    }
  }
}

function main(): number {
  if (process.env["OCC_LIVE_SMOKE"] !== "1") {
    process.stdout.write(
      "Skipped live read-only smoke verification (opt-in only). Re-run with OCC_LIVE_SMOKE=1 to inspect local host OpenCode & Antigravity surfaces in read-only mode.\n",
    );
    return 0;
  }

  const hostHome = homedir();

  const statusRun = captureCli(["status", "--json"]);
  assertNoLeaks("status", `${statusRun.stdout}\n${statusRun.stderr}`, hostHome);
  if (statusRun.exitCode !== 0) {
    process.stderr.write(`status --json failed (exit ${statusRun.exitCode})\n`);
    return statusRun.exitCode;
  }

  const statusJson: unknown = JSON.parse(statusRun.stdout);
  const discovery =
    isRecord(statusJson) && isRecord(statusJson["discovery"])
      ? statusJson["discovery"]
      : null;
  const dbInfo =
    discovery !== null && isRecord(discovery["db"]) ? discovery["db"] : null;
  const dbReadable = dbInfo !== null && dbInfo["readable"] === true;

  let sessionsCount: number | null = null;
  if (dbReadable) {
    const sessionsRun = captureCli(["sessions", "--limit", "5", "--json"]);
    assertNoLeaks(
      "sessions",
      `${sessionsRun.stdout}\n${sessionsRun.stderr}`,
      hostHome,
    );
    if (sessionsRun.exitCode !== 0) {
      process.stderr.write(
        `sessions --limit 5 --json failed (exit ${sessionsRun.exitCode})\n`,
      );
      return sessionsRun.exitCode;
    }
    const sessionsJson: unknown = JSON.parse(sessionsRun.stdout);
    if (
      isRecord(sessionsJson) &&
      typeof sessionsJson["count"] === "number"
    ) {
      sessionsCount = sessionsJson["count"];
    }
  }

  const parityRun = captureCli(["parity", "--json"]);
  assertNoLeaks("parity", `${parityRun.stdout}\n${parityRun.stderr}`, hostHome);
  if (parityRun.exitCode !== 0) {
    process.stderr.write(`parity --json failed (exit ${parityRun.exitCode})\n`);
    return parityRun.exitCode;
  }

  const parityJson: unknown = JSON.parse(parityRun.stdout);
  const skillsObj =
    isRecord(parityJson) && isRecord(parityJson["skills"])
      ? parityJson["skills"]
      : null;
  const mcpObj =
    isRecord(parityJson) && isRecord(parityJson["mcp"])
      ? parityJson["mcp"]
      : null;

  const summary = {
    ok: true,
    mode: "opt-in-live-readonly-smoke",
    leaksDetected: false,
    status: {
      hostDbAccessed:
        isRecord(statusJson) ? statusJson["hostDbAccessed"] : null,
      dbPath: dbInfo !== null ? dbInfo["path"] : null,
      dbExists: dbInfo !== null ? dbInfo["exists"] : null,
      dbReadable,
      driver: dbInfo !== null ? dbInfo["driver"] : null,
      schemaFlavor:
        dbInfo !== null && isRecord(dbInfo["capabilities"])
          ? dbInfo["capabilities"]["flavor"]
          : null,
      counts: dbInfo !== null ? dbInfo["counts"] : null,
    },
    sessionsSampled: sessionsCount,
    parity: {
      sharedSkillCount:
        skillsObj !== null && Array.isArray(skillsObj["sharedNames"])
          ? skillsObj["sharedNames"].length
          : 0,
      antigravityOnlySkillCount:
        skillsObj !== null && Array.isArray(skillsObj["antigravityOnly"])
          ? skillsObj["antigravityOnly"].length
          : 0,
      opencodeOnlySkillCount:
        skillsObj !== null && Array.isArray(skillsObj["opencodeOnly"])
          ? skillsObj["opencodeOnly"].length
          : 0,
      shadowedDuplicateSkillCount:
        skillsObj !== null && Array.isArray(skillsObj["shadowedDuplicates"])
          ? skillsObj["shadowedDuplicates"].length
          : 0,
      sharedMcpCount:
        mcpObj !== null && Array.isArray(mcpObj["shared"])
          ? mcpObj["shared"].length
          : 0,
      mcpMismatchCount:
        mcpObj !== null && Array.isArray(mcpObj["mismatches"])
          ? mcpObj["mismatches"].length
          : 0,
    },
  };

  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(main());
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${detail}\n`);
    process.exit(1);
  }
}
