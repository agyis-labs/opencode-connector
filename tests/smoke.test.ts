import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { runCli, type CliIo, type StatusReport } from "../src/cli.ts";
import {
  CLI_NAME,
  CONNECTOR_MANIFEST,
  PACKAGE_NAME,
  VERSION,
} from "../src/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CLI_PATH = join(REPO_ROOT, "src", "cli.ts");

function createCaptureIo(): {
  readonly io: CliIo;
  readonly getStdout: () => string;
  readonly getStderr: () => string;
} {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (chunk: string): void => {
        stdout += chunk;
      },
      stderr: (chunk: string): void => {
        stderr += chunk;
      },
    },
    getStdout: (): string => stdout,
    getStderr: (): string => stderr,
  };
}

function isStatusReport(value: unknown): value is StatusReport {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record["ok"] === true &&
    (record["mode"] === "manifest" || record["mode"] === "status") &&
    record["phase"] === CONNECTOR_MANIFEST.phase &&
    record["readiness"] === "phase-2-contract-bridges" &&
    typeof record["hostDbAccessed"] === "boolean" &&
    typeof record["manifest"] === "object" &&
    record["manifest"] !== null
  );
}

describe("CONNECTOR_MANIFEST contract", () => {
  test("exposes locked Phase 2 metadata and frozen immutability", () => {
    expect(PACKAGE_NAME).toBe("@agyis-labs/opencode-connector");
    expect(VERSION).toBe("0.1.0-alpha.0");
    expect(CLI_NAME).toBe("agyis-occ");

    expect(CONNECTOR_MANIFEST.name).toBe("opencode");
    expect(CONNECTOR_MANIFEST.packageName).toBe(PACKAGE_NAME);
    expect(CONNECTOR_MANIFEST.cliName).toBe(CLI_NAME);
    expect(CONNECTOR_MANIFEST.version).toBe(VERSION);
    expect(CONNECTOR_MANIFEST.runtime).toBe("bun-first");
    expect(CONNECTOR_MANIFEST.phase).toBe(2);
    expect(Object.isFrozen(CONNECTOR_MANIFEST)).toBe(true);
    expect(Object.isFrozen(CONNECTOR_MANIFEST.safetyInvariants)).toBe(true);
  });

  test("declares 3 transport surfaces and honest implemented vs planned commands", () => {
    const transportIds = CONNECTOR_MANIFEST.transports.map((t) => t.id);
    expect(transportIds).toEqual([
      "sqlite-readonly",
      "sanctioned-steering",
      "stdio-mcp",
    ]);
    expect(CONNECTOR_MANIFEST.transports[0]?.status).toBe("implemented");
    expect(CONNECTOR_MANIFEST.transports[1]?.status).toBe("planned");
    expect(CONNECTOR_MANIFEST.transports[1]?.targetPhase).toBe(3);
    expect(CONNECTOR_MANIFEST.transports[2]?.status).toBe("planned");
    expect(CONNECTOR_MANIFEST.implementedCommands).toEqual([
      "status",
      "sessions",
      "inspect",
      "summarize",
      "parity",
      "baton",
      "telemetry",
    ]);
    expect(CONNECTOR_MANIFEST.plannedCommands).toEqual([
      "steer",
      "mcp",
      "doctor",
    ]);
  });

  test("locks Day-1 runtime safety invariants", () => {
    expect(CONNECTOR_MANIFEST.safetyInvariants).toEqual({
      sqliteReadOnly: true,
      pragmaQueryOnly: true,
      zeroRawSqliteWrites: true,
      redactionDefaultOn: true,
      failClosedRedaction: true,
      blockDirtyroomAndSecrets: true,
      crosstalkDefaultMaxHops: 2,
      crosstalkMaxHops: 3,
      dryRunDefaultForSteering: true,
    });
  });
});

describe("runCli in-process contract", () => {
  test("--version and -v emit package name and version", () => {
    for (const flag of ["--version", "-v"]) {
      const capture = createCaptureIo();
      const code = runCli([flag], capture.io);
      expect(code).toBe(0);
      expect(capture.getStdout()).toBe(`${PACKAGE_NAME} ${VERSION}\n`);
      expect(capture.getStderr()).toBe("");
    }
  });

  test("--help, -h, and empty args print implemented and planned commands", () => {
    for (const argv of [["--help"], ["-h"], []] as const) {
      const capture = createCaptureIo();
      const code = runCli(argv, capture.io);
      expect(code).toBe(0);
      expect(capture.getStderr()).toBe("");
      expect(capture.getStdout()).toContain(
        "Implemented Commands (Phase 1 + Phase 2):",
      );
      expect(capture.getStdout()).toContain("status");
      expect(capture.getStdout()).toContain("sessions");
      expect(capture.getStdout()).toContain("inspect");
      expect(capture.getStdout()).toContain("summarize");
      expect(capture.getStdout()).toContain("parity");
      expect(capture.getStdout()).toContain("baton");
      expect(capture.getStdout()).toContain("telemetry");
      expect(capture.getStdout()).toContain("[planned");
      expect(capture.getStdout()).toContain("mcp");
    }
  });

  test("status (isolated) and status --manifest emit human-readable readiness without live host DB access", () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "agyis-occ-smoke-home-"));
    try {
      const basic = createCaptureIo();
      expect(
        runCli(["status"], basic.io, {
          homeDir: isolatedHome,
          env: {},
          platform: "linux",
        }),
      ).toBe(0);
      expect(basic.getStderr()).toBe("");
      expect(basic.getStdout()).toContain("Readiness: phase-2-contract-bridges");
      expect(basic.getStdout()).toContain("Host DB Accessed: false");
      expect(basic.getStdout()).toContain("OpenCode SQLite (Read-Only):");

      const full = createCaptureIo();
      expect(runCli(["status", "--manifest"], full.io)).toBe(0);
      expect(full.getStderr()).toBe("");
      expect(full.getStdout()).toContain("Transports:");
      expect(full.getStdout()).toContain("Day-1 Safety Invariants:");
    } finally {
      rmSync(isolatedHome, { recursive: true, force: true });
    }
  });

  test("status --help and status -h print status usage", () => {
    for (const flag of ["--help", "-h"]) {
      const capture = createCaptureIo();
      const code = runCli(["status", flag], capture.io);
      expect(code).toBe(0);
      expect(capture.getStderr()).toBe("");
      expect(capture.getStdout()).toContain(
        `Usage: ${CLI_NAME} status [--manifest] [--db <path>] [--json]`,
      );
      expect(capture.getStdout()).toContain("--manifest");
      expect(capture.getStdout()).toContain("--db");
      expect(capture.getStdout()).toContain("--json");
    }
  });

  test("status --json emits valid structured StatusReport JSON with mode status in isolated env", () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "agyis-occ-smoke-json-"));
    try {
      const capture = createCaptureIo();
      const code = runCli(["status", "--json"], capture.io, {
        homeDir: isolatedHome,
        env: {},
        platform: "linux",
      });
      expect(code).toBe(0);
      expect(capture.getStderr()).toBe("");

      const parsed: unknown = JSON.parse(capture.getStdout());
      expect(isStatusReport(parsed)).toBe(true);
      if (isStatusReport(parsed)) {
        expect(parsed.mode).toBe("status");
        expect(parsed.hostDbAccessed).toBe(false);
        expect(parsed.manifest).toEqual(CONNECTOR_MANIFEST);
        expect(parsed.discovery?.db.exists).toBe(false);
        expect(parsed.discovery?.db.readable).toBe(false);
      }
    } finally {
      rmSync(isolatedHome, { recursive: true, force: true });
    }
  });

  test("status --manifest --json emits valid structured StatusReport JSON with zero IO", () => {
    const capture = createCaptureIo();
    const code = runCli(["status", "--manifest", "--json"], capture.io);
    expect(code).toBe(0);
    expect(capture.getStderr()).toBe("");

    const parsed: unknown = JSON.parse(capture.getStdout());
    expect(isStatusReport(parsed)).toBe(true);
    if (isStatusReport(parsed)) {
      expect(parsed.mode).toBe("manifest");
      expect(parsed.hostDbAccessed).toBe(false);
      expect(parsed.discovery).toBeUndefined();
      expect(parsed.manifest).toEqual(CONNECTOR_MANIFEST);
    }
  });

  test("rejects unknown commands, bad flags, and unimplemented planned commands with exit code 2", () => {
    const invalidInvocations: readonly (readonly string[])[] = [
      ["unknown-cmd"],
      ["--unknown-flag"],
      ["--version", "extra"],
      ["status", "--bad-flag"],
      ["baton"],
      ["baton", "--dry-run", "--send", "--summary", "conflict"],
      ["telemetry", "--record-types", "invalid_type"],
      ["telemetry", "--bad-flag"],
      ["steer"],
      ["mcp"],
      ["doctor"],
    ];

    for (const argv of invalidInvocations) {
      const capture = createCaptureIo();
      const code = runCli(argv, capture.io);
      expect(code).toBe(2);
      expect(capture.getStdout()).toBe("");
      expect(capture.getStderr()).toContain("Error:");
    }
  });
});

describe("agyis-occ subprocess execution & zero host DB isolation", () => {
  test("bun run src/cli.ts --version succeeds in a real subprocess", () => {
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "run", CLI_PATH, "--version"],
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString("utf8")).toBe(`${PACKAGE_NAME} ${VERSION}\n`);
    expect(proc.stderr.toString("utf8")).toBe("");
  });

  test("bun run src/cli.ts status --manifest --json succeeds with nonexistent OPENCODE_DB_PATH and zero DB side effects", () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), "agyis-occ-smoke-"));
    const xdgDataDir = join(isolatedDir, "xdg-data");
    const nonexistentDb = join(isolatedDir, "missing", "opencode.db");

    try {
      const proc = Bun.spawnSync({
        cmd: [process.execPath, "run", CLI_PATH, "status", "--manifest", "--json"],
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          XDG_DATA_HOME: xdgDataDir,
          OPENCODE_DB_PATH: nonexistentDb,
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(proc.exitCode).toBe(0);
      expect(proc.stderr.toString("utf8")).toBe("");

      const parsed: unknown = JSON.parse(proc.stdout.toString("utf8"));
      expect(isStatusReport(parsed)).toBe(true);
      if (isStatusReport(parsed)) {
        expect(parsed.mode).toBe("manifest");
        expect(parsed.hostDbAccessed).toBe(false);
        expect(parsed.manifest.name).toBe("opencode");
        expect(parsed.manifest.version).toBe(VERSION);
      }

      // Assert zero files or directories were created under the isolated DB/XDG paths.
      expect(existsSync(nonexistentDb)).toBe(false);
      expect(existsSync(xdgDataDir)).toBe(false);
      expect(readdirSync(isolatedDir)).toEqual([]);
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  });

  test("bun run src/cli.ts exits 2 on unknown command", () => {
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "run", CLI_PATH, "not-a-command"],
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(proc.exitCode).toBe(2);
    expect(proc.stdout.toString("utf8")).toBe("");
    expect(proc.stderr.toString("utf8")).toContain("Error: Unknown command");
  });
});
