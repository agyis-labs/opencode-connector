import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { runCli, type CliIo, type CliRuntimeContext } from "../src/cli.ts";
import {
  OpenCodeRepository,
  TELEMETRY_SCHEMA_VERSION,
  TELEMETRY_SOURCE,
  TelemetryOutputPathError,
  exportTelemetryFromRepository,
  extractSessionTelemetry,
  formatTelemetryJsonl,
  openReadOnlyDatabaseSync,
  parseTelemetryRecordTypes,
  validateTelemetryOutputPath,
  writeTelemetryJsonlAtomic,
  type OpenCodeSessionDetail,
  type TelemetryCommandReport,
  type TelemetryRecord,
  type TelemetrySessionRecord,
  type TelemetryStepRecord,
  type TelemetryToolCallRecord,
  type TelemetryUserInterventionRecord,
} from "../src/index.ts";
import {
  SYNTHETIC_HOME_DIR,
  SYNTHETIC_WORKSPACE_DIR,
  createDriftedPartialDb,
  createLegacySessionDb,
  createSyntheticV251Db,
  type SyntheticDbFixture,
} from "./helpers/synthetic-db.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CLI_PATH = join(REPO_ROOT, "src", "cli.ts");

let tempRoot = "";
let fakeHome = "";
let fakeWorkspace = "";
let v251Fixture: SyntheticDbFixture;
let driftedDbPath = "";
let driftedSessionId = "";
let legacyDbPath = "";
let legacySessionId = "";
let richDbPath = "";
let richParentSessionId = "";
let richSubagentSessionId = "";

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

function makeCtx(
  dbPath: string,
  extra?: Partial<CliRuntimeContext>,
): CliRuntimeContext {
  return {
    homeDir: fakeHome,
    cwd: fakeWorkspace,
    env: {
      OPENCODE_DB_PATH: dbPath,
      XDG_DATA_HOME: join(fakeHome, ".local", "share"),
      XDG_STATE_HOME: join(fakeHome, ".local", "state"),
      XDG_CONFIG_HOME: join(fakeHome, ".config"),
    },
    nowMs: 1770000300000,
    ...extra,
  };
}

function parseJsonlLines(raw: string): readonly TelemetryRecord[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return [];
  }
  return trimmed
    .split("\n")
    .map((line) => JSON.parse(line) as TelemetryRecord);
}

function createRichTelemetryTestDb(rootDir: string): {
  readonly dbPath: string;
  readonly parentSessionId: string;
  readonly subagentSessionId: string;
} {
  const dbPath = join(rootDir, "opencode-telemetry-rich.db");
  const db = new Database(dbPath, { create: true, readwrite: true });

  try {
    db.exec(`
      CREATE TABLE project (
        id TEXT PRIMARY KEY,
        worktree TEXT,
        name TEXT,
        time_created INTEGER,
        time_updated INTEGER
      );

      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        parent_id TEXT,
        slug TEXT,
        directory TEXT,
        title TEXT,
        cost REAL,
        tokens_input INTEGER,
        tokens_output INTEGER,
        tokens_reasoning INTEGER,
        tokens_cache_read INTEGER,
        tokens_cache_write INTEGER,
        agent TEXT,
        model TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        time_archived INTEGER
      );

      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT
      );

      CREATE TABLE session_part (
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        type TEXT NOT NULL,
        call_id TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT,
        PRIMARY KEY (message_id, ordinal)
      );
    `);

    const projSecretId = "proj_secret_slug";
    db.query(
      "INSERT INTO project (id, worktree, name, time_created, time_updated) VALUES (?, ?, ?, ?, ?)",
    ).run(
      projSecretId,
      `${SYNTHETIC_HOME_DIR}/work/secret-proj`,
      "secret-proj-sk-proj-ProjectNameSecretToken1234567890",
      1770000000000,
      1770000500000,
    );

    const parentSessionId = "ses_rich_parent";
    const subagentSessionId = "ses_rich_subagent";

    db.query(
      `INSERT INTO session_v2 (
        id, project_id, parent_id, slug, directory, title, cost,
        tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        agent, model, time_created, time_updated, time_archived
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      parentSessionId,
      projSecretId,
      null,
      "rich-parent-slug",
      `${SYNTHETIC_HOME_DIR}/work/secret-proj`,
      "Rich taxonomy coverage",
      0.42,
      8000,
      2000,
      1250,
      3000,
      600,
      "build",
      "anthropic/claude-sonnet-4",
      1770000000000,
      1770000060500,
      null,
    );

    // Subagent with inverted timestamps to verify non-negative duration_seconds => null
    db.query(
      `INSERT INTO session_v2 (
        id, project_id, parent_id, slug, directory, title, cost,
        tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        agent, model, time_created, time_updated, time_archived
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      subagentSessionId,
      projSecretId,
      parentSessionId,
      "rich-subagent-slug",
      `${SYNTHETIC_HOME_DIR}/work/secret-proj/sub`,
      "Subagent audit",
      null,
      null,
      null,
      null,
      null,
      null,
      "reviewer",
      null,
      1770000200000,
      1770000100000,
      null,
    );

    const insertMsg = db.query(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const insertPart = db.query(
      "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );

    // Turn 1: INITIAL_PROMPT (long prompt > 1000 chars + secret)
    const longFiller = "A".repeat(1080);
    insertMsg.run(
      "rm_01",
      parentSessionId,
      "user",
      1,
      1770000001000,
      1770000001000,
      JSON.stringify({
        text: `Kickoff with sk-proj-LongPromptSecretToken9876543210 ${longFiller}`,
      }),
    );

    // Turn 2: Assistant with tool errors (timeout, permission, unknown) + running + unknown status
    const longErrorMsg = `Permission denied on ${SYNTHETIC_HOME_DIR}/private.pem with Bearer VerySecretBearerTokenValue9876543210 ${"E".repeat(340)}`;
    insertMsg.run(
      "rm_02",
      parentSessionId,
      "assistant",
      2,
      1770000002000,
      1770000006000,
      JSON.stringify({
        time: { created: 1770000002000, completed: 1770000006000 },
      }),
    );
    insertPart.run(
      "rm_02",
      parentSessionId,
      0,
      "tool",
      "tc_timeout",
      1770000002100,
      1770000003100,
      JSON.stringify({
        id: "tc_timeout",
        tool: "web_fetch",
        status: "error",
        error: { name: "TimeoutError", message: "Request timed out after 30s" },
        time: { start: 1770000002100, end: 1770000003100 },
      }),
    );
    insertPart.run(
      "rm_02",
      parentSessionId,
      1,
      "tool",
      "tc_perm",
      1770000003200,
      1770000003500,
      JSON.stringify({
        id: "tc_perm",
        tool: "read_file",
        status: "error",
        error: { name: "EACCES", message: longErrorMsg },
        time: { start: 1770000003200, end: 1770000003500 },
      }),
    );
    insertPart.run(
      "rm_02",
      parentSessionId,
      2,
      "tool",
      "tc_running",
      1770000003600,
      1770000004000,
      JSON.stringify({
        id: "tc_running",
        tool: "build",
        status: "running",
      }),
    );
    insertPart.run(
      "rm_02",
      parentSessionId,
      3,
      "tool",
      "tc_unknown",
      1770000004100,
      1770000004200,
      JSON.stringify({
        id: "tc_unknown",
        tool: "custom_probe",
        status: "queued",
      }),
    );
    insertPart.run(
      "rm_02",
      parentSessionId,
      4,
      "tool",
      "tc_err_no_payload",
      1770000004300,
      1770000004400,
      JSON.stringify({
        id: "tc_err_no_payload",
        tool: "bash",
        status: "error",
      }),
    );
    insertPart.run(
      "rm_02",
      parentSessionId,
      5,
      "text",
      null,
      1770000005000,
      1770000006000,
      JSON.stringify({
        text: `Summary at ${SYNTHETIC_HOME_DIR}/work/secret-proj ${"X".repeat(560)}`,
      }),
    );

    // Turn 3: ERROR_RECOVERY (after failed bash tool)
    insertMsg.run(
      "rm_03",
      parentSessionId,
      "user",
      3,
      1770000007000,
      1770000007000,
      JSON.stringify({ text: "Please retry with the fallback command" }),
    );

    // Turn 4: CONFIRMATION
    insertMsg.run(
      "rm_04",
      parentSessionId,
      "user",
      4,
      1770000008000,
      1770000008000,
      JSON.stringify({ text: "Yes, proceed and approve the plan" }),
    );

    // Turn 5: CREDENTIALS (with secret so prompt_length != raw length)
    insertMsg.run(
      "rm_05",
      parentSessionId,
      "user",
      5,
      1770000009000,
      1770000009000,
      JSON.stringify({
        text: "Updated login token sk-ant-VeryLongCredentialSecretValue1234567890",
      }),
    );

    // Turn 6: CONTINUATION
    insertMsg.run(
      "rm_06",
      parentSessionId,
      "user",
      6,
      1770000010000,
      1770000010000,
      JSON.stringify({ text: "Continue to the next step please" }),
    );

    // Turn 7: STEERING
    insertMsg.run(
      "rm_07",
      parentSessionId,
      "user",
      7,
      1770000011000,
      1770000011000,
      JSON.stringify({ text: "Stop and pivot to a streaming parser instead" }),
    );

    // Turn 8: OPERATOR_GUIDANCE
    insertMsg.run(
      "rm_08",
      parentSessionId,
      "user",
      8,
      1770000012000,
      1770000012000,
      JSON.stringify({ text: "Explain the module boundaries clearly" }),
    );

    return { dbPath, parentSessionId, subagentSessionId };
  } finally {
    db.close();
  }
}

beforeAll(() => {
  tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "agyis-occ-telemetry-")));
  fakeHome = join(tempRoot, "home");
  fakeWorkspace = join(tempRoot, "workspace");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(fakeWorkspace, { recursive: true });

  v251Fixture = createSyntheticV251Db(tempRoot);
  const drifted = createDriftedPartialDb(tempRoot);
  driftedDbPath = drifted.dbPath;
  driftedSessionId = drifted.sessionId;
  const legacy = createLegacySessionDb(tempRoot);
  legacyDbPath = legacy.dbPath;
  legacySessionId = legacy.sessionId;
  const rich = createRichTelemetryTestDb(tempRoot);
  richDbPath = rich.dbPath;
  richParentSessionId = rich.parentSessionId;
  richSubagentSessionId = rich.subagentSessionId;
});

afterAll(() => {
  if (tempRoot.length > 0) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe("Audit Pipeline v2 telemetry exporter — core schemas & redaction", () => {
  test("exports all 4 record_types with exact Audit v2 envelope on v2.5.1 multi-compaction DB", () => {
    const db = openReadOnlyDatabaseSync(v251Fixture.dbPath);
    try {
      const repo = new OpenCodeRepository(db);
      const result = exportTelemetryFromRepository(repo, {
        sessionId: v251Fixture.activeSessionId,
        redaction: {
          homeDir: SYNTHETIC_HOME_DIR,
          workspaceDir: SYNTHETIC_WORKSPACE_DIR,
          strict: true,
        },
      });

      expect(result.schemaVersion).toBe(TELEMETRY_SCHEMA_VERSION);
      expect(result.source).toBe(TELEMETRY_SOURCE);
      expect(result.counts).toEqual({
        total: 16,
        sessions: 1,
        steps: 9,
        tool_calls: 4,
        user_interventions: 2,
      });

      // Every record carries common Audit v2 envelope and zero raw leaks
      const jsonl = formatTelemetryJsonl(result.records);
      expect(jsonl).not.toContain(v251Fixture.canarySecret);
      expect(jsonl).not.toContain("sk-proj-TestFixtureSecretToken1234567890");
      expect(jsonl).not.toContain("FakeBearerTokenValue1234567890");
      expect(jsonl).not.toContain("sk-ant-StreamingSecretToken1234567890");
      expect(jsonl).not.toContain("csrf-secret-value-should-redact");
      expect(jsonl).not.toContain(SYNTHETIC_HOME_DIR);
      expect(jsonl).not.toContain(SYNTHETIC_WORKSPACE_DIR);

      const parsed = parseJsonlLines(jsonl);
      expect(parsed).toHaveLength(16);
      for (const rec of parsed) {
        expect(rec.schema_version).toBe("audit.v2");
        expect(rec.source).toBe("opencode");
        expect(rec.session_id).toBe(v251Fixture.activeSessionId);
        expect(rec.redacted).toBe(true);
      }

      // 1. sessions record
      const sessionRec = parsed.find(
        (r): r is TelemetrySessionRecord => r.record_type === "sessions",
      );
      expect(sessionRec).toBeDefined();
      expect(sessionRec).toEqual({
        schema_version: "audit.v2",
        source: "opencode",
        record_type: "sessions",
        session_id: v251Fixture.activeSessionId,
        project_slug: "demo-app",
        worktree_ref: "~/work/demo-wt-feat",
        start_time: new Date(1770000100000).toISOString(),
        end_time: new Date(1770000300000).toISOString(),
        duration_seconds: 200,
        total_steps: 9,
        total_input_tokens: 12000,
        total_cache_read_tokens: 5000,
        total_output_tokens: 3400,
        total_thought_tokens: 900,
        total_cache_write_tokens: 1200,
        cost_usd: 0.185,
        model: "anthropic/claude-sonnet-4",
        parent_conversation_id: null,
        is_subagent: false,
        has_errors: true,
        tool_call_count: 4,
        tool_error_count: 1,
        intervention_count: 2,
        compaction_count: 2,
        redacted: true,
      });

      // 2. steps records ordered by seq ASC with sequential step_index 1..9
      const steps = parsed.filter(
        (r): r is TelemetryStepRecord => r.record_type === "steps",
      );
      expect(steps.map((s) => s.step_index)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9,
      ]);
      expect(steps.map((s) => s.seq)).toEqual([
        5, 10, 15, 20, 25, 30, 35, 40, 45,
      ]);
      expect(
        steps
          .filter((s) => s.is_compaction_boundary)
          .map((s) => s.message_id),
      ).toEqual(["msg_04", "msg_08"]);

      const step3 = steps[2];
      expect(step3?.message_id).toBe("msg_03");
      expect(step3?.role).toBe("assistant");
      expect(step3?.duration_seconds).toBe(1);
      expect(step3?.part_count).toBe(3);
      expect(step3?.tool_count).toBe(1);
      expect(step3?.has_thinking).toBe(true);
      expect(step3?.thinking_length).toBe(
        "Need to verify read-only constraints without touching [BLOCKED:dirtyroom_leakage]"
          .length,
      );
      expect(step3?.content_snippet).toBe(
        "Reviewed <workspace>/src/index.ts cleanly.",
      );

      // 3. tool_calls records
      const toolCalls = parsed.filter(
        (r): r is TelemetryToolCallRecord => r.record_type === "tool_calls",
      );
      expect(toolCalls).toHaveLength(4);
      expect(toolCalls[0]).toMatchObject({
        step_index: 3,
        call_id: "call_read_1",
        tool_name: "read",
        status: "SUCCESS",
        raw_status: "completed",
        duration_seconds: 0.3,
        error_category: null,
        error_snippet: null,
      });
      expect(toolCalls[1]).toMatchObject({
        step_index: 7,
        call_id: "call_bash_err",
        tool_name: "bash",
        status: "ERROR",
        raw_status: "error",
        duration_seconds: 0.5,
        error_category: "tool.execution",
        error_snippet: "CommandError: Failed reading [BLOCKED:secret_file]",
      });
      expect(toolCalls[2]).toMatchObject({
        step_index: 7,
        call_id: "call_edit_ok",
        tool_name: "edit",
        status: "SUCCESS",
        duration_seconds: 1,
      });
      expect(toolCalls[3]).toMatchObject({
        step_index: 7,
        call_id: "call_stream_1",
        tool_name: "grep",
        status: "STREAMING",
        raw_status: "streaming",
        started_at: null,
        completed_at: null,
        duration_seconds: null,
        error_category: null,
        error_snippet: null,
      });

      // 4. user_interventions records
      const interventions = parsed.filter(
        (r): r is TelemetryUserInterventionRecord =>
          r.record_type === "user_interventions",
      );
      expect(interventions).toHaveLength(2);
      expect(interventions[0]).toMatchObject({
        step_index: 2,
        intervention_type: "INITIAL_PROMPT",
        prompt_text:
          "Inspect [BLOCKED:dirtyroom_leakage] and [BLOCKED:secret_file] carefully",
        preceding_tool_failed: false,
        preceding_tool_name: null,
      });
      expect(interventions[0]?.prompt_length).toBe(
        interventions[0]?.prompt_text.length,
      );

      expect(interventions[1]).toMatchObject({
        step_index: 6,
        intervention_type: "CREDENTIALS",
        prompt_text:
          "Test auth header Authorization: [REDACTED:AUTH] in unit suite",
        preceding_tool_failed: false,
        preceding_tool_name: null,
      });
      expect(interventions[1]?.prompt_length).toBe(
        interventions[1]?.prompt_text.length,
      );
      expect(result.redaction.secretsRedacted).toBeGreaterThan(0);
      expect(result.redaction.blockedRefs).toBeGreaterThan(0);
      expect(result.redaction.dirtyroomDetected).toBe(true);
    } finally {
      db.close();
    }
  });

  test("preserves token fidelity: emits explicit null rather than 0 on drifted and legacy schemas", () => {
    // Drifted DB has tokens_input/tokens_output but lacks tokens_reasoning/cache_*
    const driftedDb = openReadOnlyDatabaseSync(driftedDbPath);
    try {
      const repo = new OpenCodeRepository(driftedDb);
      const res = exportTelemetryFromRepository(repo, {
        sessionId: driftedSessionId,
        redaction: { homeDir: SYNTHETIC_HOME_DIR, strict: true },
      });
      const sessionRec = res.records.find(
        (r): r is TelemetrySessionRecord => r.record_type === "sessions",
      );
      expect(sessionRec?.total_input_tokens).toBe(800);
      expect(sessionRec?.total_output_tokens).toBe(200);
      expect(sessionRec?.total_thought_tokens).toBeNull();
      expect(sessionRec?.total_cache_read_tokens).toBeNull();
      expect(sessionRec?.total_cache_write_tokens).toBeNull();
      expect(sessionRec?.cost_usd).toBe(0.02);

      // Drifted message lacks time_updated -> end_time & duration_seconds are null
      const stepRec = res.records.find(
        (r): r is TelemetryStepRecord => r.record_type === "steps",
      );
      expect(stepRec?.end_time).toBeNull();
      expect(stepRec?.duration_seconds).toBeNull();
    } finally {
      driftedDb.close();
    }

    // Legacy v1 DB lacks all session token columns, cost, and message.seq
    const legacyDb = openReadOnlyDatabaseSync(legacyDbPath);
    try {
      const repo = new OpenCodeRepository(legacyDb);
      const res = exportTelemetryFromRepository(repo, {
        sessionId: legacySessionId,
        redaction: { homeDir: SYNTHETIC_HOME_DIR, strict: true },
      });
      const sessionRec = res.records.find(
        (r): r is TelemetrySessionRecord => r.record_type === "sessions",
      );
      expect(sessionRec?.total_input_tokens).toBeNull();
      expect(sessionRec?.total_output_tokens).toBeNull();
      expect(sessionRec?.total_thought_tokens).toBeNull();
      expect(sessionRec?.total_cache_read_tokens).toBeNull();
      expect(sessionRec?.total_cache_write_tokens).toBeNull();
      expect(sessionRec?.cost_usd).toBeNull();
      expect(sessionRec?.total_steps).toBe(2);
      expect(sessionRec?.tool_call_count).toBe(1);

      const steps = res.records.filter(
        (r): r is TelemetryStepRecord => r.record_type === "steps",
      );
      expect(steps.map((s) => s.step_index)).toEqual([1, 2]);
      expect(steps.map((s) => s.seq)).toEqual([1, 2]);
    } finally {
      legacyDb.close();
    }
  });

  test("covers all 7 user_intervention categories, all tool statuses/error categories, subagent detection, and snippet bounds", () => {
    const db = openReadOnlyDatabaseSync(richDbPath);
    try {
      const repo = new OpenCodeRepository(db);
      const res = exportTelemetryFromRepository(repo, {
        redaction: { homeDir: SYNTHETIC_HOME_DIR, strict: true },
      });

      const sessions = res.records.filter(
        (r): r is TelemetrySessionRecord => r.record_type === "sessions",
      );
      const parentSession = sessions.find(
        (s) => s.session_id === richParentSessionId,
      );
      const subagentSession = sessions.find(
        (s) => s.session_id === richSubagentSessionId,
      );

      expect(parentSession?.project_slug).toBe("secret-proj-[REDACTED:SECRET]");
      expect(parentSession?.worktree_ref).toBe("~/work/secret-proj");
      expect(parentSession?.is_subagent).toBe(false);
      expect(parentSession?.parent_conversation_id).toBeNull();
      expect(parentSession?.duration_seconds).toBe(60.5);
      expect(parentSession?.total_thought_tokens).toBe(1250);

      expect(subagentSession?.is_subagent).toBe(true);
      expect(subagentSession?.parent_conversation_id).toBe(richParentSessionId);
      expect(subagentSession?.duration_seconds).toBeNull();

      // Bounded content_snippet <= 500 chars
      const assistantStep = res.records.find(
        (r): r is TelemetryStepRecord =>
          r.record_type === "steps" && r.message_id === "rm_02",
      );
      expect(assistantStep?.content_snippet).not.toBeNull();
      expect((assistantStep?.content_snippet ?? "").length).toBeLessThanOrEqual(
        500,
      );
      expect(assistantStep?.content_snippet).not.toContain(SYNTHETIC_HOME_DIR);

      // Tool call statuses, error categories, and bounded error_snippet <= 300 chars
      const toolCalls = res.records.filter(
        (r): r is TelemetryToolCallRecord =>
          r.record_type === "tool_calls" &&
          r.session_id === richParentSessionId,
      );
      expect(toolCalls.map((t) => [t.call_id, t.status, t.error_category])).toEqual(
        [
          ["tc_timeout", "ERROR", "timeout"],
          ["tc_perm", "ERROR", "permission"],
          ["tc_running", "RUNNING", null],
          ["tc_unknown", "UNKNOWN", null],
          ["tc_err_no_payload", "ERROR", "unknown"],
        ],
      );
      const permTool = toolCalls.find((t) => t.call_id === "tc_perm");
      expect(permTool?.error_snippet).not.toBeNull();
      expect((permTool?.error_snippet ?? "").length).toBeLessThanOrEqual(300);
      expect(permTool?.error_snippet).not.toContain(
        "VerySecretBearerTokenValue9876543210",
      );
      expect(permTool?.error_snippet).toContain("[BLOCKED:secret_file]");

      // All 7 intervention_type categories + bounded prompt_text <= 1000 + redacted prompt_length
      const interventions = res.records.filter(
        (r): r is TelemetryUserInterventionRecord =>
          r.record_type === "user_interventions" &&
          r.session_id === richParentSessionId,
      );
      expect(interventions.map((i) => i.intervention_type)).toEqual([
        "INITIAL_PROMPT",
        "ERROR_RECOVERY",
        "CONFIRMATION",
        "CREDENTIALS",
        "CONTINUATION",
        "STEERING",
        "OPERATOR_GUIDANCE",
      ]);

      const initial = interventions[0];
      expect(initial?.prompt_text.length).toBeLessThanOrEqual(1000);
      expect(initial?.prompt_length).toBe(initial?.prompt_text.length);
      expect(initial?.prompt_text).not.toContain(
        "sk-proj-LongPromptSecretToken9876543210",
      );

      const errRecovery = interventions[1];
      expect(errRecovery?.preceding_tool_failed).toBe(true);
      expect(errRecovery?.preceding_tool_name).toBe("bash");

      const credTurn = interventions[3];
      const rawCredPrompt =
        "Updated login token sk-ant-VeryLongCredentialSecretValue1234567890";
      expect(credTurn?.prompt_text).toBe(
        "Updated login token [REDACTED:SECRET]",
      );
      expect(credTurn?.prompt_length).toBe(credTurn?.prompt_text.length);
      expect(credTurn?.prompt_length).not.toBe(rawCredPrompt.length);
    } finally {
      db.close();
    }
  });

  test("falls back to text parts consistently when user message.text is whitespace-only", () => {
    const detail: OpenCodeSessionDetail = {
      session: {
        id: "ses_ws_fallback",
        projectId: "proj_ws",
        projectName: "ws-demo",
        projectWorktree: SYNTHETIC_WORKSPACE_DIR,
        workspaceId: null,
        parentId: null,
        forkSessionId: null,
        slug: "ws-fallback",
        directory: SYNTHETIC_WORKSPACE_DIR,
        path: SYNTHETIC_WORKSPACE_DIR,
        worktreeStrategy: null,
        title: "Whitespace fallback test",
        version: "2.5.1",
        shareUrl: null,
        summaryAdditions: null,
        summaryDeletions: null,
        summaryFiles: null,
        agent: "build",
        model: "anthropic/claude-sonnet-4",
        cost: 0.01,
        tokens: {
          input: 100,
          output: 50,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
        timeCreated: 1770000000000,
        timeUpdated: 1770000005000,
        timeIdle: null,
        idleOutcome: null,
        timeCompacting: null,
        timeArchived: null,
        timeSuspended: null,
        timeBusy: null,
        messageCount: 1,
        compactionCount: 0,
        isArchived: false,
      },
      worktree: null,
      summaryDiffs: null,
      metadata: null,
      messages: [
        {
          id: "msg_ws_user",
          sessionId: "ses_ws_fallback",
          type: "user",
          normalizedType: "user",
          seq: 1,
          timeCreated: 1770000001000,
          timeUpdated: 1770000001000,
          text: "   \t\n  ",
          description: null,
          agent: null,
          model: null,
          finish: null,
          cost: null,
          tokens: null,
          summary: null,
          reason: null,
          status: null,
          keepMessageId: null,
          outcome: null,
          files: [],
          skills: [],
          timeCompleted: null,
          parts: [
            {
              messageId: "msg_ws_user",
              sessionId: "ses_ws_fallback",
              ordinal: 0,
              type: "text",
              callId: null,
              timeCreated: 1770000001000,
              timeUpdated: 1770000001000,
              text: "Prompt carried inside text part",
              tool: null,
              rawKind: "text",
              parseWarning: null,
            },
          ],
          parseWarning: null,
        },
      ],
      warnings: [],
    };

    const extracted = extractSessionTelemetry(detail, {
      redaction: { homeDir: SYNTHETIC_HOME_DIR, strict: true },
    });
    const step = extracted.records.find(
      (r): r is TelemetryStepRecord => r.record_type === "steps",
    );
    const intervention = extracted.records.find(
      (r): r is TelemetryUserInterventionRecord =>
        r.record_type === "user_interventions",
    );

    expect(step?.content_snippet).toBe("Prompt carried inside text part");
    expect(intervention?.prompt_text).toBe("Prompt carried inside text part");
    expect(intervention?.prompt_length).toBe(
      "Prompt carried inside text part".length,
    );
  });
});

describe("Audit Pipeline v2 telemetry CLI & fail-closed atomic writer", () => {
  test("streams raw JSONL by default and supports --record-types, --session, --project, --since, --limit, --include-archived", () => {
    // Raw JSONL stdout mode for a single session filtered to sessions,tool_calls
    const streamCap = createCaptureIo();
    const streamCode = runCli(
      [
        "telemetry",
        "--session",
        v251Fixture.activeSessionId,
        "--record-types",
        "sessions,tool_calls",
      ],
      streamCap.io,
      makeCtx(v251Fixture.dbPath),
    );
    expect(streamCode).toBe(0);
    expect(streamCap.getStderr()).toBe("");
    const streamed = parseJsonlLines(streamCap.getStdout());
    expect(streamed).toHaveLength(5);
    expect(streamed.map((r) => r.record_type)).toEqual([
      "sessions",
      "tool_calls",
      "tool_calls",
      "tool_calls",
      "tool_calls",
    ]);
    // Session metrics remain accurate even when steps/user_interventions are filtered out
    const first = streamed[0];
    expect(first?.record_type).toBe("sessions");
    if (first?.record_type === "sessions") {
      expect(first.total_steps).toBe(9);
      expect(first.intervention_count).toBe(2);
      expect(first.compaction_count).toBe(2);
    }

    // --project + --since (ISO-8601) + --json without --output includes records
    const jsonCap = createCaptureIo();
    const jsonCode = runCli(
      [
        "telemetry",
        "--project",
        "demo-app",
        "--since",
        new Date(1770000250000).toISOString(),
        "--record-types",
        "sessions",
        "--json",
      ],
      jsonCap.io,
      makeCtx(v251Fixture.dbPath),
    );
    expect(jsonCode).toBe(0);
    expect(jsonCap.getStderr()).toBe("");
    const jsonReport = JSON.parse(jsonCap.getStdout()) as TelemetryCommandReport;
    expect(jsonReport.ok).toBe(true);
    expect(jsonReport.schemaVersion).toBe("audit.v2");
    expect(jsonReport.source).toBe("opencode");
    expect(jsonReport.outputPath).toBeNull();
    expect(jsonReport.counts).toEqual({
      total: 1,
      sessions: 1,
      steps: 0,
      tool_calls: 0,
      user_interventions: 0,
    });
    expect(jsonReport.records).toHaveLength(1);
    expect(jsonReport.records?.[0]?.session_id).toBe(v251Fixture.activeSessionId);

    // --include-archived + --limit
    const archivedCap = createCaptureIo();
    expect(
      runCli(
        [
          "telemetry",
          "--include-archived",
          "--limit",
          "10",
          "--record-types",
          "sessions",
          "--json",
        ],
        archivedCap.io,
        makeCtx(v251Fixture.dbPath),
      ),
    ).toBe(0);
    const archivedReport = JSON.parse(
      archivedCap.getStdout(),
    ) as TelemetryCommandReport;
    expect(archivedReport.counts.sessions).toBe(4);

    // --limit 2 without archived
    const limitedCap = createCaptureIo();
    expect(
      runCli(
        ["telemetry", "--limit", "2", "--record-types", "sessions", "--json"],
        limitedCap.io,
        makeCtx(v251Fixture.dbPath),
      ),
    ).toBe(0);
    const limitedReport = JSON.parse(
      limitedCap.getStdout(),
    ) as TelemetryCommandReport;
    expect(limitedReport.counts.sessions).toBe(2);

    // --since epoch ms filters out older sessions
    const sinceMsCap = createCaptureIo();
    expect(
      runCli(
        [
          "telemetry",
          "--since",
          "1770000250000",
          "--record-types",
          "sessions",
          "--json",
        ],
        sinceMsCap.io,
        makeCtx(v251Fixture.dbPath),
      ),
    ).toBe(0);
    const sinceMsReport = JSON.parse(
      sinceMsCap.getStdout(),
    ) as TelemetryCommandReport;
    expect(sinceMsReport.counts.sessions).toBe(1);

    // --worktree filter
    const worktreeCap = createCaptureIo();
    expect(
      runCli(
        [
          "telemetry",
          "--worktree",
          "demo-wt-feat",
          "--record-types",
          "sessions",
          "--json",
        ],
        worktreeCap.io,
        makeCtx(v251Fixture.dbPath),
      ),
    ).toBe(0);
    const worktreeReport = JSON.parse(
      worktreeCap.getStdout(),
    ) as TelemetryCommandReport;
    expect(worktreeReport.counts.sessions).toBe(1);
    expect(worktreeReport.records?.[0]?.session_id).toBe(
      v251Fixture.activeSessionId,
    );

    // Empty filter match emits empty JSONL stdout cleanly
    const emptyCap = createCaptureIo();
    expect(
      runCli(
        ["telemetry", "--project", "nonexistent-project-xyz"],
        emptyCap.io,
        makeCtx(v251Fixture.dbPath),
      ),
    ).toBe(0);
    expect(emptyCap.getStdout()).toBe("");
    expect(emptyCap.getStderr()).toBe("");
  });

  test("writes atomic JSONL via --output in both human-summary and --json modes without leaving temp files", () => {
    const outDir = join(fakeWorkspace, "exports", "audit");
    const outPath1 = join(outDir, "run-summary.jsonl");

    // 1. --output without --json => concise redacted human summary on stdout
    const textCap = createCaptureIo();
    const textCode = runCli(
      [
        "telemetry",
        "--session",
        v251Fixture.activeSessionId,
        "--output",
        outPath1,
      ],
      textCap.io,
      {
        homeDir: fakeHome,
        cwd: fakeWorkspace,
        env: { OPENCODE_DB_PATH: v251Fixture.dbPath },
      },
    );
    expect(textCode).toBe(0);
    expect(textCap.getStderr()).toBe("");
    expect(textCap.getStdout()).toContain("Telemetry Exported (audit.v2 / opencode)");
    expect(textCap.getStdout()).toContain("<workspace>");
    expect(textCap.getStdout()).not.toContain(fakeWorkspace);
    expect(textCap.getStdout()).not.toContain(fakeHome);

    expect(existsSync(outPath1)).toBe(true);
    const diskRecords = parseJsonlLines(readFileSync(outPath1, "utf8"));
    expect(diskRecords).toHaveLength(16);
    expect(readdirSync(outDir)).toEqual(["run-summary.jsonl"]);

    // 2. --output WITH --json => omits records array and anonymizes dbPath & outputPath
    const outPath2 = join(fakeHome, "exports", "run-json.jsonl");
    const jsonCap = createCaptureIo();
    const jsonCode = runCli(
      [
        "telemetry",
        "--session",
        v251Fixture.activeSessionId,
        "--output",
        outPath2,
        "--json",
      ],
      jsonCap.io,
      {
        homeDir: fakeHome,
        cwd: fakeWorkspace,
        env: { OPENCODE_DB_PATH: v251Fixture.dbPath },
      },
    );
    expect(jsonCode).toBe(0);
    expect(jsonCap.getStderr()).toBe("");
    expect(jsonCap.getStdout()).not.toContain(fakeHome);
    expect(jsonCap.getStdout()).not.toContain(fakeWorkspace);

    const parsed = JSON.parse(jsonCap.getStdout()) as Record<string, unknown>;
    expect(parsed["ok"]).toBe(true);
    expect(parsed["schemaVersion"]).toBe("audit.v2");
    expect(parsed["source"]).toBe("opencode");
    expect("records" in parsed).toBe(false);
    expect(typeof parsed["outputPath"]).toBe("string");
    expect(String(parsed["outputPath"]).startsWith("~")).toBe(true);
    expect(parseJsonlLines(readFileSync(outPath2, "utf8"))).toHaveLength(16);
  });

  test("hard-blocks .dirtyroom/ and sensitive credential files on --output BEFORE touching filesystem (exit 2)", () => {
    const blockedTargets: readonly string[] = [
      join(tempRoot, ".dirtyroom", "telemetry.jsonl"),
      join(tempRoot, "nested", ".dirtyroom", "out.jsonl"),
      `${join(tempRoot, "sub")}/.dirtyroom/../escaped.jsonl`,
      join(tempRoot, "blocked-env", ".env"),
      join(tempRoot, "blocked-env", ".env.local"),
      join(tempRoot, "blocked-env", ".env.production"),
      join(tempRoot, "blocked-certs", "server.pem"),
      join(tempRoot, "blocked-certs", "private.key"),
      join(tempRoot, "blocked-ssh", "id_rsa"),
      join(tempRoot, "blocked-ssh", "id_ed25519"),
      join(tempRoot, "blocked-auth", "auth.json"),
    ];

    for (const target of blockedTargets) {
      const check = validateTelemetryOutputPath(target);
      expect(check.ok).toBe(false);

      expect(() => writeTelemetryJsonlAtomic(target, [])).toThrow(
        TelemetryOutputPathError,
      );

      const cap = createCaptureIo();
      const code = runCli(
        [
          "telemetry",
          "--session",
          v251Fixture.activeSessionId,
          "--output",
          target,
        ],
        cap.io,
        makeCtx(v251Fixture.dbPath),
      );
      expect(code).toBe(2);
      expect(cap.getStdout()).toBe("");
      expect(cap.getStderr()).toContain("Output path blocked by policy");
      expect(existsSync(target)).toBe(false);
      // Parent directory created specifically for this blocked test MUST NOT be created
      if (dirname(target) !== tempRoot) {
        expect(existsSync(dirname(target))).toBe(false);
      }
    }

    // Existing directory target rejected at preflight BEFORE opening SQLite (exit 2)
    const existingDir = join(tempRoot, "existing-output-dir");
    mkdirSync(existingDir, { recursive: true });
    const existingDirCheck = validateTelemetryOutputPath(existingDir);
    expect(existingDirCheck.ok).toBe(false);
    if (!existingDirCheck.ok) {
      expect(existingDirCheck.code).toBe("INVALID_OUTPUT_PATH");
    }

    const nonexistentDb = join(tempRoot, "does-not-exist.db");
    const dirCap = createCaptureIo();
    expect(
      runCli(
        [
          "telemetry",
          "--session",
          v251Fixture.activeSessionId,
          "--output",
          existingDir,
        ],
        dirCap.io,
        makeCtx(nonexistentDb),
      ),
    ).toBe(2);
    expect(dirCap.getStderr()).toContain("not an existing directory");
    expect(readdirSync(existingDir)).toEqual([]);

    // Embedded NUL byte paths rejected cleanly at preflight (exit 2)
    for (const nulPath of [
      "telemetry\0.jsonl",
      join(tempRoot, "bad\0name.jsonl"),
    ]) {
      const nulCheck = validateTelemetryOutputPath(nulPath);
      expect(nulCheck.ok).toBe(false);
      if (!nulCheck.ok) {
        expect(nulCheck.code).toBe("INVALID_OUTPUT_PATH");
      }
      expect(() => writeTelemetryJsonlAtomic(nulPath, [])).toThrow(
        TelemetryOutputPathError,
      );
      const nulCap = createCaptureIo();
      expect(
        runCli(
          ["telemetry", "--output", nulPath],
          nulCap.io,
          makeCtx(nonexistentDb),
        ),
      ).toBe(2);
      expect(nulCap.getStderr()).toContain("NUL");
    }
  });

  test("blocks symlink ancestor escapes and symlinked target files fail-closed before touching FS or DB (exit 2)", () => {
    const symRoot = join(tempRoot, "symlink-guards");
    const dirtyDir = join(symRoot, ".dirtyroom");
    const envTarget = join(symRoot, ".env");
    const normalTarget = join(symRoot, "harmless.jsonl");
    mkdirSync(dirtyDir, { recursive: true });
    writeFileSync(envTarget, "SECRET=1\n", "utf8");
    writeFileSync(normalTarget, "", "utf8");

    const safeLinkToDirty = join(symRoot, "safe-link");
    symlinkSync(dirtyDir, safeLinkToDirty, "dir");

    const linkToEnv = join(symRoot, "link-env.jsonl");
    symlinkSync(envTarget, linkToEnv, "file");

    const danglingToDirty = join(symRoot, "link-dangling-dirty.jsonl");
    symlinkSync(join(dirtyDir, "out.jsonl"), danglingToDirty, "file");

    const chainedDanglingToDirty = join(symRoot, "link-chained-dirty.jsonl");
    symlinkSync(
      join(safeLinkToDirty, "deep", "out.jsonl"),
      chainedDanglingToDirty,
      "file",
    );

    const linkToNormal = join(symRoot, "link-normal.jsonl");
    symlinkSync(normalTarget, linkToNormal, "file");

    const nonexistentDb = join(tempRoot, "never-opened-symlink.db");

    // 1. Symlinked ancestor directory escapes into .dirtyroom/
    for (const escapedTarget of [
      join(safeLinkToDirty, "telemetry.jsonl"),
      join(safeLinkToDirty, "sub", "telemetry.jsonl"),
    ]) {
      const check = validateTelemetryOutputPath(escapedTarget);
      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.code).toBe("BLOCKED_OUTPUT_PATH");
        expect(check.blockedCategory).toBe("dirtyroom_leakage");
      }
      expect(() => writeTelemetryJsonlAtomic(escapedTarget, [])).toThrow(
        TelemetryOutputPathError,
      );
      const cap = createCaptureIo();
      expect(
        runCli(
          ["telemetry", "--output", escapedTarget],
          cap.io,
          makeCtx(nonexistentDb),
        ),
      ).toBe(2);
      expect(cap.getStdout()).toBe("");
      expect(cap.getStderr()).toContain("Output path blocked by policy");
    }
    // ZERO files or subdirectories created inside .dirtyroom/
    expect(readdirSync(dirtyDir)).toEqual([]);

    // 2. Symlinked target files -> .env and dangling/chained -> .dirtyroom/
    for (const [linkPath, expectedCategory] of [
      [linkToEnv, "secret_file"],
      [danglingToDirty, "dirtyroom_leakage"],
      [chainedDanglingToDirty, "dirtyroom_leakage"],
    ] as const) {
      const check = validateTelemetryOutputPath(linkPath);
      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.code).toBe("BLOCKED_OUTPUT_PATH");
        expect(check.blockedCategory).toBe(expectedCategory);
      }
      expect(() => writeTelemetryJsonlAtomic(linkPath, [])).toThrow(
        TelemetryOutputPathError,
      );
      const cap = createCaptureIo();
      expect(
        runCli(
          ["telemetry", "--output", linkPath],
          cap.io,
          makeCtx(nonexistentDb),
        ),
      ).toBe(2);
      expect(cap.getStderr()).toContain("Output path blocked by policy");
    }
    expect(readdirSync(dirtyDir)).toEqual([]);
    expect(readFileSync(envTarget, "utf8")).toBe("SECRET=1\n");

    // 3. Leaf symlink pointing to a non-blocked file is also refused fail-closed
    const normalLinkCheck = validateTelemetryOutputPath(linkToNormal);
    expect(normalLinkCheck.ok).toBe(false);
    if (!normalLinkCheck.ok) {
      expect(normalLinkCheck.code).toBe("INVALID_OUTPUT_PATH");
    }
    const normalLinkCap = createCaptureIo();
    expect(
      runCli(
        ["telemetry", "--output", linkToNormal],
        normalLinkCap.io,
        makeCtx(nonexistentDb),
      ),
    ).toBe(2);
    expect(normalLinkCap.getStderr()).toContain("symbolic link");
  });

  test("returns proper exit codes for --help, invalid flags, missing session, and missing DB", () => {
    const helpCap = createCaptureIo();
    expect(runCli(["telemetry", "--help"], helpCap.io)).toBe(0);
    expect(helpCap.getStdout()).toContain("Usage: agyis-occ telemetry");
    expect(helpCap.getStdout()).toContain("--record-types");

    // Unknown record-types -> exit 2
    expect(parseTelemetryRecordTypes("sessions,bogus").ok).toBe(false);
    const badTypesCap = createCaptureIo();
    expect(
      runCli(
        ["telemetry", "--record-types", "sessions,bogus"],
        badTypesCap.io,
        makeCtx(v251Fixture.dbPath),
      ),
    ).toBe(2);
    expect(badTypesCap.getStderr()).toContain("Unknown --record-types");

    // Invalid --limit -> exit 2
    const badLimitCap = createCaptureIo();
    expect(
      runCli(
        ["telemetry", "--limit", "0"],
        badLimitCap.io,
        makeCtx(v251Fixture.dbPath),
      ),
    ).toBe(2);

    // Invalid --since -> exit 2
    const badSinceCap = createCaptureIo();
    expect(
      runCli(
        ["telemetry", "--since", "not-a-timestamp"],
        badSinceCap.io,
        makeCtx(v251Fixture.dbPath),
      ),
    ).toBe(2);

    // Missing session -> exit 1 (and redacts secrets in error message)
    const missingSessionCap = createCaptureIo();
    expect(
      runCli(
        ["telemetry", "--session", "ses-missing-sk-proj-ErrorLeakTest1234567890"],
        missingSessionCap.io,
        makeCtx(v251Fixture.dbPath),
      ),
    ).toBe(1);
    expect(missingSessionCap.getStderr()).not.toContain(
      "sk-proj-ErrorLeakTest1234567890",
    );
    expect(missingSessionCap.getStderr()).toContain("[REDACTED:SECRET]");

    // Missing DB -> exit 1 (anonymizes HOME in stderr)
    const missingDbCap = createCaptureIo();
    expect(
      runCli(["telemetry"], missingDbCap.io, {
        homeDir: fakeHome,
        env: {
          XDG_DATA_HOME: join(fakeHome, ".local", "share"),
          XDG_STATE_HOME: join(fakeHome, ".local", "state"),
          XDG_CONFIG_HOME: join(fakeHome, ".config"),
        },
      }),
    ).toBe(1);
    expect(missingDbCap.getStderr()).not.toContain(fakeHome);
    expect(missingDbCap.getStderr()).toContain("Error:");
  });

  test("executes cleanly in a real Bun subprocess against isolated synthetic DB only", () => {
    const outFile = join(tempRoot, "subprocess-telemetry.jsonl");
    const proc = Bun.spawnSync({
      cmd: [
        process.execPath,
        "run",
        CLI_PATH,
        "telemetry",
        "--session",
        v251Fixture.activeSessionId,
        "--output",
        outFile,
        "--json",
      ],
      cwd: REPO_ROOT,
      env: buildIsolatedSubprocessEnv(fakeHome, {
        OPENCODE_DB_PATH: v251Fixture.dbPath,
      }),
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(proc.exitCode).toBe(0);
    expect(proc.stderr.toString("utf8")).toBe("");
    const report = JSON.parse(
      proc.stdout.toString("utf8"),
    ) as TelemetryCommandReport;
    expect(report.ok).toBe(true);
    expect(report.counts.total).toBe(16);
    expect(existsSync(outFile)).toBe(true);
    const written = readFileSync(outFile, "utf8");
    expect(written).not.toContain(v251Fixture.canarySecret);
    expect(parseJsonlLines(written)).toHaveLength(16);
  });
});
