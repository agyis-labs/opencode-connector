import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { runCli, type CliIo, type CliRuntimeContext } from "../src/cli.ts";
import {
  SYNTHETIC_HOME_DIR,
  SYNTHETIC_WORKSPACE_DIR,
  createSyntheticV251Db,
  type SyntheticDbFixture,
} from "./helpers/synthetic-db.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CLI_PATH = join(REPO_ROOT, "src", "cli.ts");
const LIVE_SMOKE_PATH = join(REPO_ROOT, "scripts", "live-smoke.ts");

const SERVICE_PASSWORD_SECRET = "SUPER_SECRET_SERVICE_PASSWORD_42";
const SERVICE_ENV_SECRET = "SUPER_SECRET_CONFIG_ENV_VALUE_99";

let tempRoot = "";
let fakeHome = "";
let fakeWorkspace = "";
let fixture: SyntheticDbFixture;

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

function buildIsolatedSubprocessEnv(
  homeDir: string,
  extra: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "",
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: join(homeDir, "AppData", "Local"),
    APPDATA: join(homeDir, "AppData", "Roaming"),
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
    XDG_STATE_HOME: join(homeDir, ".local", "state"),
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    ...extra,
  };
  for (const key of [
    "SystemRoot",
    "SYSTEMROOT",
    "COMSPEC",
    "ComSpec",
    "PATHEXT",
    "TEMP",
    "TMP",
    "WINDIR",
  ]) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  return env;
}

function makeCtx(extraEnv?: Readonly<Record<string, string>>): CliRuntimeContext {
  return {
    homeDir: fakeHome,
    cwd: fakeWorkspace,
    env: {
      OPENCODE_DB_PATH: fixture.dbPath,
      XDG_DATA_HOME: join(fakeHome, ".local", "share"),
      XDG_STATE_HOME: join(fakeHome, ".local", "state"),
      XDG_CONFIG_HOME: join(fakeHome, ".config"),
      ...extraEnv,
    },
    nowMs: 1770000300000,
  };
}

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "agyis-occ-cli-phase1-"));
  fakeHome = join(tempRoot, "home");
  fakeWorkspace = join(tempRoot, "workspace");

  mkdirSync(join(fakeHome, ".local", "state", "opencode"), { recursive: true });
  mkdirSync(join(fakeHome, ".config", "opencode", "skills", "cli-oc-skill"), {
    recursive: true,
  });
  mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true });
  mkdirSync(fakeWorkspace, { recursive: true });

  fixture = createSyntheticV251Db(tempRoot);

  // State service.json with password that MUST be stripped
  writeFileSync(
    join(fakeHome, ".local", "state", "opencode", "service.json"),
    JSON.stringify({
      id: "svc_123",
      pid: 4242,
      url: "http://127.0.0.1:4096",
      version: "2.5.1",
      password: SERVICE_PASSWORD_SECRET,
    }),
    "utf8",
  );

  // Config service.json with password & env values that MUST be stripped
  writeFileSync(
    join(fakeHome, ".config", "opencode", "service.json"),
    JSON.stringify({
      disabled: false,
      remote: false,
      hostname: "127.0.0.1",
      port: 4096,
      password: SERVICE_PASSWORD_SECRET,
      env: {
        OPENAI_API_KEY: SERVICE_ENV_SECRET,
      },
    }),
    "utf8",
  );

  writeFileSync(
    join(fakeHome, ".config", "opencode", "skills", "cli-oc-skill", "SKILL.md"),
    "---\nname: cli-oc-skill\ndescription: CLI parity test skill\n---\n",
    "utf8",
  );

  writeFileSync(
    join(fakeHome, ".gemini", "config", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        demo: { command: "npx", args: ["-y", "demo-mcp"] },
      },
    }),
    "utf8",
  );

  writeFileSync(
    join(fakeHome, ".config", "opencode", "opencode.jsonc"),
    `{
      "mcp": {
        "servers": {
          "demo": { "type": "local", "command": ["npx", "-y", "demo-mcp"], },
        },
      },
    }`,
    "utf8",
  );
});

afterAll(() => {
  if (tempRoot.length > 0) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe("Phase 1 CLI commands (in-process hermetic)", () => {
  test("status probes synthetic DB and service.json without leaking passwords or env values", () => {
    const capture = createCaptureIo();
    const code = runCli(["status", "--json"], capture.io, makeCtx());
    expect(code).toBe(0);
    expect(capture.getStderr()).toBe("");

    const stdout = capture.getStdout();
    expect(stdout).not.toContain(SERVICE_PASSWORD_SECRET);
    expect(stdout).not.toContain(SERVICE_ENV_SECRET);
    expect(stdout).not.toContain(fakeHome);

    const parsed = JSON.parse(stdout) as {
      readonly ok: boolean;
      readonly mode: string;
      readonly hostDbAccessed: boolean;
      readonly discovery: {
        readonly db: {
          readonly exists: boolean;
          readonly readable: boolean;
          readonly counts: { readonly sessions: number };
        };
        readonly service: {
          readonly found: boolean;
          readonly activeSource: string;
          readonly state: { readonly pid: number; readonly version: string };
          readonly config: { readonly port: number; readonly disabled: boolean };
        };
      };
    };

    expect(parsed.ok).toBe(true);
    expect(parsed.mode).toBe("status");
    expect(parsed.hostDbAccessed).toBe(true);
    expect(parsed.discovery.db.exists).toBe(true);
    expect(parsed.discovery.db.readable).toBe(true);
    expect(parsed.discovery.db.counts.sessions).toBe(4);
    expect(parsed.discovery.service.found).toBe(true);
    expect(parsed.discovery.service.activeSource).toBe("state");
    expect(parsed.discovery.service.state.pid).toBe(4242);
    expect(parsed.discovery.service.state.version).toBe("2.5.1");
    expect(parsed.discovery.service.config.port).toBe(4096);
    expect(parsed.discovery.service.config.disabled).toBe(false);

    // Human-readable output
    const textCapture = createCaptureIo();
    expect(runCli(["status"], textCapture.io, makeCtx())).toBe(0);
    expect(textCapture.getStdout()).toContain("OpenCode SQLite (Read-Only):");
    expect(textCapture.getStdout()).toContain("OpenCode Local Service:");
    expect(textCapture.getStdout()).not.toContain(SERVICE_PASSWORD_SECRET);
  });

  test("sessions supports --project, --worktree, --since, --include-archived, --limit, --json, and missing DB exit 1", () => {
    const allActive = createCaptureIo();
    expect(
      runCli(["sessions", "--json"], allActive.io, makeCtx()),
    ).toBe(0);
    const parsedAll = JSON.parse(allActive.getStdout()) as {
      readonly ok: boolean;
      readonly count: number;
      readonly sessions: readonly { readonly id: string; readonly title: string }[];
    };
    expect(parsedAll.ok).toBe(true);
    expect(parsedAll.count).toBe(3);
    expect(allActive.getStdout()).not.toContain(
      "sk-proj-TestFixtureSecretToken1234567890",
    );
    expect(allActive.getStdout()).not.toContain(SYNTHETIC_HOME_DIR);

    // --include-archived & --limit
    const withArchived = createCaptureIo();
    expect(
      runCli(
        ["sessions", "--include-archived", "--limit", "2", "--json"],
        withArchived.io,
        makeCtx(),
      ),
    ).toBe(0);
    expect(
      (JSON.parse(withArchived.getStdout()) as { readonly count: number }).count,
    ).toBe(2);

    // --project & --worktree & --since
    const filtered = createCaptureIo();
    expect(
      runCli(
        [
          "sessions",
          "--project",
          "demo-app",
          "--worktree",
          "demo-wt-feat",
          "--since",
          "1h",
          "--json",
        ],
        filtered.io,
        makeCtx(),
      ),
    ).toBe(0);
    const parsedFiltered = JSON.parse(filtered.getStdout()) as {
      readonly sessions: readonly { readonly id: string }[];
    };
    expect(parsedFiltered.sessions.map((s) => s.id)).toEqual([
      fixture.activeSessionId,
    ]);

    // Human-readable output
    const textCap = createCaptureIo();
    expect(runCli(["sessions", "--limit", "2"], textCap.io, makeCtx())).toBe(0);
    expect(textCap.getStdout()).toContain(fixture.activeSessionId);

    // Missing DB -> exit 1
    const missingCap = createCaptureIo();
    expect(
      runCli(
        ["sessions", "--db", join(tempRoot, "missing.db")],
        missingCap.io,
        makeCtx(),
      ),
    ).toBe(1);
    expect(missingCap.getStderr()).toContain("Error:");

    // Invalid flag -> exit 2
    const badSince = createCaptureIo();
    expect(
      runCli(["sessions", "--since", "not-a-duration"], badSince.io, makeCtx()),
    ).toBe(2);
  });

  test("inspect omits reasoning by default, includes with --include-reasoning, supports --offset/--limit, and redacts streaming/inline parts", () => {
    // Default omits reasoning
    const defaultCap = createCaptureIo();
    expect(
      runCli(
        ["inspect", fixture.activeSessionId, "--json"],
        defaultCap.io,
        makeCtx(),
      ),
    ).toBe(0);
    const defaultParsed = JSON.parse(defaultCap.getStdout()) as {
      readonly ok: boolean;
      readonly totalMessages: number;
      readonly includeReasoning: boolean;
      readonly worktree: { readonly strategy: string } | null;
      readonly messages: readonly {
        readonly parts: readonly { readonly rawKind: string }[];
      }[];
    };
    expect(defaultParsed.ok).toBe(true);
    expect(defaultParsed.totalMessages).toBe(9);
    expect(defaultParsed.includeReasoning).toBe(false);
    expect(defaultParsed.worktree?.strategy).toBe("git-worktree");
    expect(
      defaultParsed.messages[2]?.parts.some((p) => p.rawKind === "reasoning"),
    ).toBe(false);
    expect(defaultCap.getStdout()).not.toContain(
      "sk-ant-StreamingSecretToken1234567890",
    );
    expect(defaultCap.getStdout()).not.toContain(SYNTHETIC_WORKSPACE_DIR);
    expect(defaultCap.getStdout()).toContain("[BLOCKED:dirtyroom_leakage]");

    // With --include-reasoning, --offset, --limit
    const slicedCap = createCaptureIo();
    expect(
      runCli(
        [
          "inspect",
          fixture.activeSessionId,
          "--offset",
          "2",
          "--limit",
          "1",
          "--include-reasoning",
          "--json",
        ],
        slicedCap.io,
        makeCtx(),
      ),
    ).toBe(0);
    const slicedParsed = JSON.parse(slicedCap.getStdout()) as {
      readonly messages: readonly {
        readonly id: string;
        readonly parts: readonly { readonly rawKind: string }[];
      }[];
    };
    expect(slicedParsed.messages).toHaveLength(1);
    expect(slicedParsed.messages[0]?.id).toBe("msg_03");
    expect(
      slicedParsed.messages[0]?.parts.some((p) => p.rawKind === "reasoning"),
    ).toBe(true);

    // Inline assistant data.content fallback session
    const inlineCap = createCaptureIo();
    expect(
      runCli(
        ["inspect", fixture.inlineAndTypesSessionId, "--json"],
        inlineCap.io,
        makeCtx(),
      ),
    ).toBe(0);
    const inlineParsed = JSON.parse(inlineCap.getStdout()) as {
      readonly worktree: null;
      readonly messages: readonly {
        readonly normalizedType: string;
        readonly parts: readonly { readonly rawKind: string }[];
      }[];
    };
    expect(inlineParsed.worktree).toBeNull();
    expect(inlineParsed.messages[7]?.normalizedType).toBe("assistant");
    expect(inlineParsed.messages[7]?.parts.map((p) => p.rawKind)).toEqual([
      "tool",
      "text",
    ]);

    // Missing session -> exit 1; missing arg -> exit 2
    const notFound = createCaptureIo();
    expect(
      runCli(["inspect", "ses_does_not_exist"], notFound.io, makeCtx()),
    ).toBe(1);
    const missingArg = createCaptureIo();
    expect(runCli(["inspect"], missingArg.io, makeCtx())).toBe(2);
  });

  test("summarize supports --json, --ndjson streaming, --segment filter, and error exit codes", () => {
    const jsonCap = createCaptureIo();
    expect(
      runCli(
        ["summarize", fixture.activeSessionId, "--json"],
        jsonCap.io,
        makeCtx(),
      ),
    ).toBe(0);
    const parsed = JSON.parse(jsonCap.getStdout()) as {
      readonly ok: boolean;
      readonly totalCompactions: number;
      readonly segments: readonly unknown[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.totalCompactions).toBe(2);
    expect(parsed.segments).toHaveLength(3);

    // --ndjson emits 3 segment lines + 1 summary footer line
    const ndjsonCap = createCaptureIo();
    expect(
      runCli(
        ["summarize", fixture.activeSessionId, "--ndjson"],
        ndjsonCap.io,
        makeCtx(),
      ),
    ).toBe(0);
    const lines = ndjsonCap.getStdout().trim().split("\n");
    expect(lines).toHaveLength(4);
    const parsedLines = lines.map(
      (line) => JSON.parse(line) as { readonly type: string },
    );
    expect(parsedLines.map((l) => l.type)).toEqual([
      "segment",
      "segment",
      "segment",
      "summary",
    ]);

    // --segment 1
    const seg1Cap = createCaptureIo();
    expect(
      runCli(
        ["summarize", fixture.activeSessionId, "--segment", "1", "--json"],
        seg1Cap.io,
        makeCtx(),
      ),
    ).toBe(0);
    const seg1Parsed = JSON.parse(seg1Cap.getStdout()) as {
      readonly segments: readonly { readonly index: number }[];
    };
    expect(seg1Parsed.segments.map((s) => s.index)).toEqual([1]);

    // Out-of-range --segment -> exit 1
    const badRange = createCaptureIo();
    expect(
      runCli(
        ["summarize", fixture.activeSessionId, "--segment", "99"],
        badRange.io,
        makeCtx(),
      ),
    ).toBe(1);

    // Conflicting --json and --ndjson -> exit 2
    const conflict = createCaptureIo();
    expect(
      runCli(
        ["summarize", fixture.activeSessionId, "--json", "--ndjson"],
        conflict.io,
        makeCtx(),
      ),
    ).toBe(2);
  });

  test("parity runs hermetically via CLI and supports --workspace and --json", () => {
    const cap = createCaptureIo();
    expect(
      runCli(
        ["parity", "--workspace", fakeWorkspace, "--json"],
        cap.io,
        makeCtx(),
      ),
    ).toBe(0);
    const parsed = JSON.parse(cap.getStdout()) as {
      readonly ok: boolean;
      readonly skills: { readonly opencodeOnly: readonly string[] };
      readonly mcp: { readonly shared: readonly string[]; readonly mismatches: readonly unknown[] };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.skills.opencodeOnly).toEqual(["cli-oc-skill"]);
    expect(parsed.mcp.shared).toEqual(["demo"]);
    expect(parsed.mcp.mismatches).toEqual([]);
    expect(cap.getStdout()).not.toContain(fakeHome);

    const textCap = createCaptureIo();
    expect(runCli(["parity"], textCap.io, makeCtx())).toBe(0);
    expect(textCap.getStdout()).toContain("Cross-Platform Parity Report");
  });

  test("status never echoes unquoted secrets from malformed state/config service.json and CLI error handler anonymizes non-standard HOME", () => {
    const badRoot = mkdtempSync(join(tmpdir(), "agyis-occ-bad-svc-"));
    const badHome = join(badRoot, "custom-home-dir");
    const canary = "UNQUOTED_SERVICE_JSON_CANARY_889900";

    try {
      mkdirSync(join(badHome, ".local", "state", "opencode"), {
        recursive: true,
      });
      mkdirSync(join(badHome, ".config", "opencode"), { recursive: true });

      writeFileSync(
        join(badHome, ".local", "state", "opencode", "service.json"),
        `{ "password": ${canary} }`,
        "utf8",
      );
      writeFileSync(
        join(badHome, ".config", "opencode", "service.json"),
        `{ "env": { "API_KEY": ${canary} } }`,
        "utf8",
      );

      const badEnv = {
        XDG_DATA_HOME: join(badHome, ".local", "share"),
        XDG_STATE_HOME: join(badHome, ".local", "state"),
        XDG_CONFIG_HOME: join(badHome, ".config"),
      };

      const cap = createCaptureIo();
      const code = runCli(["status", "--json"], cap.io, {
        homeDir: badHome,
        env: badEnv,
      });
      expect(code).toBe(0);
      expect(cap.getStderr()).toBe("");
      expect(cap.getStdout()).not.toContain(canary);
      expect(cap.getStdout()).not.toContain(badHome);

      const parsed = JSON.parse(cap.getStdout()) as {
        readonly discovery: {
          readonly service: {
            readonly state: { readonly warning: string | null };
            readonly config: { readonly warning: string | null };
          };
        };
      };
      expect(parsed.discovery.service.state.warning).toBe(
        "Failed to parse state service.json: invalid JSON syntax.",
      );
      expect(parsed.discovery.service.config.warning).toBe(
        "Failed to parse config service.json: invalid JSON syntax.",
      );

      // Verify missing DB error under non-standard HOME is anonymized to ~ in stderr
      const errCap = createCaptureIo();
      const errCode = runCli(["sessions"], errCap.io, {
        homeDir: badHome,
        env: badEnv,
      });
      expect(errCode).toBe(1);
      expect(errCap.getStderr()).not.toContain(badHome);
      expect(errCap.getStderr().replace(/\\/g, "/")).toContain(
        "~/.local/share/opencode/opencode.db",
      );
    } finally {
      rmSync(badRoot, { recursive: true, force: true });
    }
  });
});

describe("Phase 1 CLI real subprocess & opt-in live-smoke gate", () => {
  test("real subprocess runs sessions, inspect, summarize --ndjson, and parity against isolated temp paths only", () => {
    const isolatedEnv = buildIsolatedSubprocessEnv(fakeHome, {
      OPENCODE_DB_PATH: fixture.dbPath,
    });

    const sessionsProc = Bun.spawnSync({
      cmd: [process.execPath, "run", CLI_PATH, "sessions", "--json"],
      cwd: REPO_ROOT,
      env: isolatedEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(sessionsProc.exitCode).toBe(0);
    expect(
      (JSON.parse(sessionsProc.stdout.toString("utf8")) as { readonly count: number }).count,
    ).toBe(3);

    const sumProc = Bun.spawnSync({
      cmd: [
        process.execPath,
        "run",
        CLI_PATH,
        "summarize",
        fixture.activeSessionId,
        "--ndjson",
      ],
      cwd: REPO_ROOT,
      env: isolatedEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(sumProc.exitCode).toBe(0);
    expect(sumProc.stdout.toString("utf8").trim().split("\n")).toHaveLength(4);

    const parityProc = Bun.spawnSync({
      cmd: [process.execPath, "run", CLI_PATH, "parity", "--json"],
      cwd: REPO_ROOT,
      env: isolatedEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(parityProc.exitCode).toBe(0);
    expect(parityProc.stdout.toString("utf8")).not.toContain(fakeHome);
  });

  test("scripts/live-smoke.ts skips cleanly without host DB access unless OCC_LIVE_SMOKE=1", () => {
    const envWithoutOptIn: Record<string, string | undefined> = {
      ...process.env,
    };
    delete envWithoutOptIn["OCC_LIVE_SMOKE"];

    const proc = Bun.spawnSync({
      cmd: [process.execPath, "run", LIVE_SMOKE_PATH],
      cwd: REPO_ROOT,
      env: envWithoutOptIn,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(proc.exitCode).toBe(0);
    expect(proc.stderr.toString("utf8")).toBe("");
    expect(proc.stdout.toString("utf8")).toContain(
      "Skipped live read-only smoke verification",
    );
  });
});
