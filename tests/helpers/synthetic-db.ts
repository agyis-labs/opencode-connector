import { Database } from "bun:sqlite";
import { join } from "node:path";

export const SYNTHETIC_CANARY_SECRET = "CANARY_SECRET_MUST_NOT_APPEAR";

export const SYNTHETIC_WORKSPACE_DIR = "/home/example/work/demo";
export const SYNTHETIC_HOME_DIR = "/home/example";
export const SYNTHETIC_WORKTREE_DIR = "/home/example/work/demo-wt-feat";
export const SYNTHETIC_DEMO_PROJECT_ID =
  "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
export const SYNTHETIC_GLOBAL_PROJECT_ID = "global";

export interface SyntheticDbFixture {
  readonly dbPath: string;
  readonly activeSessionId: string;
  readonly otherProjectSessionId: string;
  readonly inlineAndTypesSessionId: string;
  readonly archivedSessionId: string;
  readonly canarySecret: string;
}

export function createSyntheticV251Db(rootDir: string): SyntheticDbFixture {
  const dbPath = join(rootDir, "opencode-v251.db");
  const db = new Database(dbPath, { create: true, readwrite: true });

  try {
    db.exec(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE project (
        id TEXT PRIMARY KEY,
        worktree TEXT,
        vcs TEXT,
        name TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        time_initialized INTEGER,
        time_active INTEGER,
        time_archived INTEGER,
        sandboxes TEXT,
        commands TEXT
      );

      CREATE TABLE worktree (
        project_id TEXT NOT NULL,
        directory TEXT NOT NULL,
        strategy TEXT,
        time_created INTEGER,
        PRIMARY KEY (project_id, directory)
      );

      CREATE TABLE kv (
        key TEXT PRIMARY KEY,
        value TEXT,
        time_created INTEGER,
        time_updated INTEGER
      );

      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        workspace_id TEXT,
        parent_id TEXT,
        fork_session_id TEXT,
        fork_boundary TEXT,
        slug TEXT,
        directory TEXT,
        path TEXT,
        title TEXT,
        version TEXT,
        share_url TEXT,
        summary_additions INTEGER,
        summary_deletions INTEGER,
        summary_files INTEGER,
        summary_diffs TEXT,
        metadata TEXT,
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
        time_idle INTEGER,
        idle_outcome TEXT,
        time_compacting INTEGER,
        time_archived INTEGER,
        time_suspended INTEGER,
        time_busy INTEGER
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

      -- Sensitive tables that MUST NEVER be queried for data
      CREATE TABLE account (
        id TEXT PRIMARY KEY,
        email TEXT,
        access_token TEXT
      );

      CREATE TABLE credential (
        id TEXT PRIMARY KEY,
        provider TEXT,
        secret TEXT
      );

      CREATE TABLE env_secret (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `);

    // Seed canary sensitive rows
    db.query("INSERT INTO account (id, email, access_token) VALUES (?, ?, ?)").run(
      "acc_1",
      "example@example.test",
      SYNTHETIC_CANARY_SECRET,
    );
    db.query("INSERT INTO credential (id, provider, secret) VALUES (?, ?, ?)").run(
      "cred_1",
      "openai",
      SYNTHETIC_CANARY_SECRET,
    );
    db.query("INSERT INTO env_secret (key, value) VALUES (?, ?)").run(
      "OPENAI_API_KEY",
      SYNTHETIC_CANARY_SECRET,
    );

    // Seed projects (authentic 40-char git root SHA and "global")
    db.query(
      `INSERT INTO project (id, worktree, vcs, name, time_created, time_updated, time_initialized, time_active, time_archived, sandboxes, commands)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      SYNTHETIC_DEMO_PROJECT_ID,
      SYNTHETIC_WORKSPACE_DIR,
      "git",
      "demo-app",
      1770000000000,
      1770000300000,
      1770000000500,
      1770000300000,
      null,
      JSON.stringify([SYNTHETIC_WORKTREE_DIR]),
      "{}",
    );

    db.query(
      `INSERT INTO project (id, worktree, vcs, name, time_created, time_updated, time_initialized, time_active, time_archived, sandboxes, commands)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      SYNTHETIC_GLOBAL_PROJECT_ID,
      "/home/example/work/other",
      null,
      "other-service",
      1770000001000,
      1770000200000,
      1770000001500,
      1770000200000,
      null,
      "[]",
      "{}",
    );

    // Seed worktrees (only for demo project; "global" intentionally has no worktree row to verify LEFT JOIN)
    db.query(
      "INSERT INTO worktree (project_id, directory, strategy, time_created) VALUES (?, ?, ?, ?)",
    ).run(SYNTHETIC_DEMO_PROJECT_ID, SYNTHETIC_WORKSPACE_DIR, "main", 1770000000000);
    db.query(
      "INSERT INTO worktree (project_id, directory, strategy, time_created) VALUES (?, ?, ?, ?)",
    ).run(
      SYNTHETIC_DEMO_PROJECT_ID,
      SYNTHETIC_WORKTREE_DIR,
      "git-worktree",
      1770000050000,
    );

    // Seed kv
    db.query(
      "INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, ?, ?)",
    ).run("theme", '"dark"', 1770000000000, 1770000000000);
    db.query(
      "INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, ?, ?)",
    ).run("model_default", '"anthropic/claude-sonnet"', 1770000000000, 1770000001000);

    // Seed sessions
    const activeSessionId = "ses_active_multi";
    const otherProjectSessionId = "ses_other_proj";
    const inlineAndTypesSessionId = "ses_inline_types";
    const archivedSessionId = "ses_archived";

    db.query(
      `INSERT INTO session_v2 (
        id, project_id, workspace_id, parent_id, fork_session_id, fork_boundary,
        slug, directory, path, title, version, share_url,
        summary_additions, summary_deletions, summary_files, summary_diffs, metadata,
        cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        agent, model, time_created, time_updated, time_idle, idle_outcome,
        time_compacting, time_archived, time_suspended, time_busy
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      activeSessionId,
      SYNTHETIC_DEMO_PROJECT_ID,
      "ws_demo",
      null,
      null,
      null,
      "demo-readonly-phase1",
      SYNTHETIC_WORKTREE_DIR,
      SYNTHETIC_WORKSPACE_DIR,
      `Audit ${SYNTHETIC_WORKSPACE_DIR} with sk-proj-TestFixtureSecretToken1234567890`,
      "2.5.1",
      null,
      42,
      7,
      3,
      JSON.stringify([
        {
          file: `${SYNTHETIC_WORKSPACE_DIR}/src/index.ts`,
          additions: 42,
          deletions: 7,
        },
      ]),
      JSON.stringify({
        branch: "oc/phase-1",
        apiKey: "should-be-redacted-meta-key",
      }),
      0.185,
      12000,
      3400,
      900,
      5000,
      1200,
      "build",
      JSON.stringify({
        id: "claude-sonnet-4",
        providerID: "anthropic",
        variant: "default",
      }),
      1770000100000,
      1770000300000,
      1770000300000,
      "completed",
      null,
      null,
      null,
      null,
    );

    db.query(
      `INSERT INTO session_v2 (
        id, project_id, workspace_id, parent_id, fork_session_id, fork_boundary,
        slug, directory, path, title, version, share_url,
        summary_additions, summary_deletions, summary_files, summary_diffs, metadata,
        cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        agent, model, time_created, time_updated, time_idle, idle_outcome,
        time_compacting, time_archived, time_suspended, time_busy
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      otherProjectSessionId,
      SYNTHETIC_GLOBAL_PROJECT_ID,
      null,
      null,
      null,
      null,
      "other-malformed-check",
      "/home/example/work/other",
      "/home/example/work/other",
      "Other service diagnostics",
      "2.5.1",
      null,
      0,
      0,
      0,
      "{malformed-summary-diffs",
      '{"env":"staging"}',
      0.01,
      500,
      120,
      0,
      0,
      0,
      "plan",
      JSON.stringify({
        id: "gpt-4.1",
        providerID: "openai",
        variant: "default",
      }),
      1770000150000,
      1770000200000,
      1770000200000,
      "completed",
      null,
      null,
      null,
      null,
    );

    db.query(
      `INSERT INTO session_v2 (
        id, project_id, workspace_id, parent_id, fork_session_id, fork_boundary,
        slug, directory, path, title, version, share_url,
        summary_additions, summary_deletions, summary_files, summary_diffs, metadata,
        cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        agent, model, time_created, time_updated, time_idle, idle_outcome,
        time_compacting, time_archived, time_suspended, time_busy
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      inlineAndTypesSessionId,
      SYNTHETIC_GLOBAL_PROJECT_ID,
      null,
      null,
      null,
      null,
      "inline-parts-and-11-types",
      "/home/example/work/other",
      "/home/example/work/other",
      "Inline assistant parts and all 11 message types",
      "2.5.1",
      null,
      2,
      0,
      1,
      "[]",
      "{}",
      0.04,
      1500,
      450,
      100,
      300,
      50,
      "build",
      JSON.stringify({
        id: "claude-sonnet-4",
        providerID: "anthropic",
        variant: "default",
      }),
      1770000120000,
      1770000180000,
      1770000180000,
      "completed",
      null,
      null,
      null,
      null,
    );

    db.query(
      `INSERT INTO session_v2 (
        id, project_id, workspace_id, parent_id, fork_session_id, fork_boundary,
        slug, directory, path, title, version, share_url,
        summary_additions, summary_deletions, summary_files, summary_diffs, metadata,
        cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        agent, model, time_created, time_updated, time_idle, idle_outcome,
        time_compacting, time_archived, time_suspended, time_busy
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      archivedSessionId,
      SYNTHETIC_DEMO_PROJECT_ID,
      null,
      null,
      null,
      null,
      "archived-session",
      SYNTHETIC_WORKSPACE_DIR,
      SYNTHETIC_WORKSPACE_DIR,
      "Old archived run",
      "2.5.1",
      null,
      1,
      1,
      1,
      "[]",
      "{}",
      0.005,
      200,
      50,
      0,
      0,
      0,
      "build",
      "anthropic/claude-sonnet-4",
      1770000010000,
      1770000100000,
      1770000100000,
      "completed",
      null,
      1770000150000,
      null,
      null,
    );

    // Seed messages for ses_active_multi with non-contiguous seq starting at 5
    const insertMsg = db.query(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );

    // Insert intentionally out-of-order by seq to verify ORDER BY seq ASC
    insertMsg.run(
      "msg_03",
      activeSessionId,
      "assistant",
      15,
      1770000102000,
      1770000103000,
      JSON.stringify({
        agent: "build",
        model: {
          id: "claude-sonnet-4",
          providerID: "anthropic",
          variant: "default",
        },
        finish: "stop",
        cost: 0.08,
        tokens: {
          input: 5000,
          output: 1200,
          reasoning: 300,
          cache: { read: 2000, write: 500 },
        },
        time: { created: 1770000102000, completed: 1770000103000 },
      }),
    );

    insertMsg.run(
      "msg_01",
      activeSessionId,
      "system",
      5,
      1770000100000,
      1770000100000,
      JSON.stringify({
        description: "Workspace rules loaded",
        text: `Loaded AGENTS.md from ${SYNTHETIC_WORKSPACE_DIR}/AGENTS.md`,
      }),
    );

    insertMsg.run(
      "msg_02",
      activeSessionId,
      "user",
      10,
      1770000101000,
      1770000101000,
      JSON.stringify({
        text: `Inspect ${SYNTHETIC_WORKSPACE_DIR}/.dirtyroom/secret.bin and ${SYNTHETIC_WORKSPACE_DIR}/.env.local carefully`,
        files: [{ name: "README.md", mime: "text/markdown" }],
        skills: [{ name: "psl-stack-typescript" }],
        metadata: {
          agent: "build",
          model: {
            providerID: "anthropic",
            modelID: "claude-sonnet-4",
            variant: "default",
          },
        },
      }),
    );

    insertMsg.run(
      "msg_04",
      activeSessionId,
      "compaction",
      20,
      1770000110000,
      1770000110500,
      JSON.stringify({
        summary: `Compacted initial inspection of ${SYNTHETIC_WORKSPACE_DIR}/src`,
        reason: "auto",
        status: "completed",
        model: {
          id: "claude-sonnet-4",
          providerID: "anthropic",
          variant: "default",
        },
        cost: 0.015,
        tokens: { input: 2000, output: 400, reasoning: 0, cacheRead: 1000, cacheWrite: 200 },
        metadata: { keepID: "msg_02" },
      }),
    );

    insertMsg.run(
      "msg_05",
      activeSessionId,
      "synthetic",
      25,
      1770000111000,
      1770000111000,
      JSON.stringify({
        description: "Continuation handoff",
        text: "Resuming after compaction 1.",
      }),
    );

    insertMsg.run(
      "msg_06",
      activeSessionId,
      "user",
      30,
      1770000200000,
      1770000200000,
      JSON.stringify({
        text: "Test auth header Authorization: Bearer FakeBearerTokenValue1234567890 in unit suite",
        files: [],
        skills: ["psl-test-node"],
        metadata: { agent: "build", model: "anthropic/claude-sonnet-4" },
      }),
    );

    insertMsg.run(
      "msg_07",
      activeSessionId,
      "assistant",
      35,
      1770000201000,
      1770000205000,
      JSON.stringify({
        agent: "build",
        model: "anthropic/claude-sonnet-4",
        finish: "stop",
        cost: 0.075,
        tokens: {
          input: 4500,
          output: 1600,
          reasoning: 600,
          cacheRead: 2000,
          cacheWrite: 500,
        },
        time: { created: 1770000201000, completed: 1770000205000 },
      }),
    );

    insertMsg.run(
      "msg_08",
      activeSessionId,
      "compaction",
      40,
      1770000290000,
      1770000290500,
      JSON.stringify({
        summary: "Compacted auth test verification phase",
        reason: "manual",
        status: "completed",
        model: {
          id: "openai/gpt-4.1",
          providerID: "openai",
          variant: "default",
        },
        cost: 0.015,
        tokens: { input: 500, output: 200, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        metadata: { keepID: "msg_06" },
      }),
    );

    insertMsg.run(
      "msg_09",
      activeSessionId,
      "idle",
      45,
      1770000300000,
      1770000300000,
      JSON.stringify({ outcome: "completed" }),
    );

    // Seed parts for msg_03 and msg_07 (intentionally out-of-order by ordinal)
    const insertPart = db.query(
      "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );

    insertPart.run(
      "msg_03",
      activeSessionId,
      2,
      "text",
      null,
      1770000102800,
      1770000103000,
      JSON.stringify({
        text: `Reviewed ${SYNTHETIC_WORKSPACE_DIR}/src/index.ts cleanly.`,
      }),
    );

    insertPart.run(
      "msg_03",
      activeSessionId,
      0,
      "reasoning",
      null,
      1770000102100,
      1770000102200,
      JSON.stringify({
        text: "Need to verify read-only constraints without touching .dirtyroom/cache.bin",
      }),
    );

    insertPart.run(
      "msg_03",
      activeSessionId,
      1,
      "tool",
      "call_read_1",
      1770000102300,
      1770000102600,
      JSON.stringify({
        id: "call_read_1",
        tool: "read",
        executed: true,
        status: "completed",
        input: { path: `${SYNTHETIC_WORKSPACE_DIR}/src/index.ts` },
        output: ["export const VERSION = '0.1.0-alpha.0';"],
        metadata: { lines: 160 },
        time: { start: 1770000102300, end: 1770000102600 },
      }),
    );

    insertPart.run(
      "msg_07",
      activeSessionId,
      0,
      "tool",
      "call_bash_err",
      1770000201500,
      1770000202000,
      JSON.stringify({
        id: "call_bash_err",
        tool: "bash",
        executed: true,
        status: "error",
        input: {
          command: "bun test",
          csrfToken: "csrf-secret-value-should-redact",
        },
        output: [],
        metadata: { exitCode: 1 },
        error: {
          name: "CommandError",
          message: `Failed reading ${SYNTHETIC_WORKSPACE_DIR}/.env.local`,
        },
        time: { start: 1770000201500, end: 1770000202000 },
      }),
    );

    insertPart.run(
      "msg_07",
      activeSessionId,
      1,
      "tool",
      "call_edit_ok",
      1770000202500,
      1770000203500,
      JSON.stringify({
        id: "call_edit_ok",
        tool: "edit",
        executed: true,
        status: "completed",
        input: { path: `${SYNTHETIC_WORKSPACE_DIR}/src/redaction.ts` },
        output: "Updated 1 block",
        metadata: { linesChanged: 5 },
        time: { start: 1770000202500, end: 1770000203500 },
      }),
    );

    insertPart.run(
      "msg_07",
      activeSessionId,
      2,
      "text",
      null,
      1770000204000,
      1770000205000,
      JSON.stringify({ text: "All redaction tests now pass." }),
    );

    insertPart.run(
      "msg_07",
      activeSessionId,
      3,
      "tool",
      "call_stream_1",
      1770000204500,
      1770000204800,
      JSON.stringify({
        id: "call_stream_1",
        tool: "grep",
        state: {
          status: "streaming",
          input: `{"pattern":"sk-ant-StreamingSecretToken1234567890","path":"${SYNTHETIC_WORKSPACE_DIR}/src"}`,
        },
      }),
    );

    // Seed malformed JSON rows on ses_other_proj to test resilience
    insertMsg.run(
      "msg_other_1",
      otherProjectSessionId,
      "user",
      1,
      1770000150000,
      1770000150000,
      "{not-valid-json",
    );
    insertPart.run(
      "msg_other_1",
      otherProjectSessionId,
      0,
      "text",
      null,
      1770000150500,
      1770000150500,
      "<<<broken-part-json",
    );
    insertPart.run(
      "msg_other_1",
      otherProjectSessionId,
      1,
      "tool",
      "call_state_content_1",
      1770000150600,
      1770000150800,
      JSON.stringify({
        id: "call_state_content_1",
        tool: "bash",
        state: {
          status: "completed",
          input: { command: "cat out.log" },
          content: [
            {
              type: "text",
              text: `Read ${SYNTHETIC_WORKSPACE_DIR}/out.log using sk-proj-StateContentSecretToken1234567890`,
            },
          ],
        },
      }),
    );

    // Seed ses_inline_types with all 11 OpenCode message types + inline data.content assistant fallback (0 session_part rows)
    insertMsg.run(
      "msg_all_01",
      inlineAndTypesSessionId,
      "system",
      1,
      1770000120000,
      1770000120000,
      JSON.stringify({ description: "Init", text: "System prompt loaded" }),
    );
    insertMsg.run(
      "msg_all_02",
      inlineAndTypesSessionId,
      "agent-switched",
      2,
      1770000121000,
      1770000121000,
      JSON.stringify({ agent: "plan", description: "Switched to plan agent" }),
    );
    insertMsg.run(
      "msg_all_03",
      inlineAndTypesSessionId,
      "model-switched",
      3,
      1770000122000,
      1770000122000,
      JSON.stringify({
        model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
        description: "Switched model",
      }),
    );
    insertMsg.run(
      "msg_all_04",
      inlineAndTypesSessionId,
      "location-switched",
      4,
      1770000123000,
      1770000123000,
      JSON.stringify({ directory: "/home/example/work/other" }),
    );
    insertMsg.run(
      "msg_all_05",
      inlineAndTypesSessionId,
      "skill",
      5,
      1770000124000,
      1770000124000,
      JSON.stringify({ name: "psl-stack-typescript", text: "Loaded skill" }),
    );
    insertMsg.run(
      "msg_all_06",
      inlineAndTypesSessionId,
      "shell",
      6,
      1770000125000,
      1770000125000,
      JSON.stringify({ command: "bun test", outcome: "ok" }),
    );
    insertMsg.run(
      "msg_all_07",
      inlineAndTypesSessionId,
      "user",
      7,
      1770000126000,
      1770000126000,
      JSON.stringify({ text: "Run inline content fallback verification" }),
    );
    insertMsg.run(
      "msg_all_08",
      inlineAndTypesSessionId,
      "assistant",
      8,
      1770000127000,
      1770000128000,
      JSON.stringify({
        agent: "build",
        model: {
          id: "claude-sonnet-4",
          providerID: "anthropic",
          variant: "default",
        },
        finish: "stop",
        cost: 0.03,
        tokens: { input: 1000, output: 300, reasoning: 100, cacheRead: 300, cacheWrite: 50 },
        content: [
          { type: "reasoning", text: "Checking inline content fallback parts." },
          {
            type: "tool",
            callID: "inline_tool_1",
            tool: "read",
            state: {
              status: "streaming",
              input: "{\"file\":\"/home/example/work/other/README.md\"}",
            },
          },
          { type: "text", text: "Inline assistant response completed." },
        ],
      }),
    );
    insertMsg.run(
      "msg_all_09",
      inlineAndTypesSessionId,
      "compaction",
      9,
      1770000129000,
      1770000129500,
      JSON.stringify({
        summary: "Compacted inline fallback check",
        reason: "auto",
        status: "completed",
        cost: 0.01,
        tokens: { input: 500, output: 150, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        metadata: { keepID: "msg_all_07" },
      }),
    );
    insertMsg.run(
      "msg_all_10",
      inlineAndTypesSessionId,
      "synthetic",
      10,
      1770000130000,
      1770000130000,
      JSON.stringify({ description: "Resume", text: "Resumed" }),
    );
    insertMsg.run(
      "msg_all_11",
      inlineAndTypesSessionId,
      "idle",
      11,
      1770000180000,
      1770000180000,
      JSON.stringify({ outcome: "completed" }),
    );

    return {
      dbPath,
      activeSessionId,
      otherProjectSessionId,
      inlineAndTypesSessionId,
      archivedSessionId,
      canarySecret: SYNTHETIC_CANARY_SECRET,
    };
  } finally {
    db.close();
  }
}

export function createDriftedPartialDb(rootDir: string): {
  readonly dbPath: string;
  readonly sessionId: string;
} {
  const dbPath = join(rootDir, "opencode-drifted.db");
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

      -- Missing worktree and session_part tables, and missing optional session_v2 columns
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        slug TEXT,
        directory TEXT,
        title TEXT,
        cost REAL,
        tokens_input INTEGER,
        tokens_output INTEGER,
        time_created INTEGER,
        time_updated INTEGER
      );

      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER,
        time_created INTEGER,
        data TEXT
      );

      CREATE TABLE kv (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `);

    const driftProjectId = "0123456789abcdef0123456789abcdef01234567";
    db.query(
      "INSERT INTO project (id, worktree, name, time_created, time_updated) VALUES (?, ?, ?, ?, ?)",
    ).run(driftProjectId, "/home/example/work/drift", "drift-app", 1770000000000, 1770000010000);

    const sessionId = "ses_drift_1";
    db.query(
      "INSERT INTO session_v2 (id, project_id, slug, directory, title, cost, tokens_input, tokens_output, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      sessionId,
      driftProjectId,
      "drift-slug",
      "/home/example/work/drift",
      "Drifted schema session",
      0.02,
      800,
      200,
      1770000000000,
      1770000010000,
    );

    db.query(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      "msg_drift_1",
      sessionId,
      "user",
      1,
      1770000001000,
      JSON.stringify({ text: "Hello from drifted DB" }),
    );

    return { dbPath, sessionId };
  } finally {
    db.close();
  }
}

export function createLegacySessionDb(rootDir: string): {
  readonly dbPath: string;
  readonly sessionId: string;
} {
  const dbPath = join(rootDir, "opencode-legacy.db");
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

      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        directory TEXT,
        title TEXT,
        time_created INTEGER,
        time_updated INTEGER
      );

      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT
      );

      CREATE TABLE part (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT
      );
    `);

    const legacyProjectId = "fedcba9876543210fedcba9876543210fedcba98";
    db.query(
      "INSERT INTO project (id, worktree, name, time_created, time_updated) VALUES (?, ?, ?, ?, ?)",
    ).run(legacyProjectId, "/home/example/work/legacy", "legacy-app", 1760000000000, 1760000010000);

    const sessionId = "ses_legacy_1";
    db.query(
      "INSERT INTO session (id, project_id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      sessionId,
      legacyProjectId,
      "/home/example/work/legacy",
      "Legacy v1 session",
      1760000000000,
      1760000010000,
    );

    db.query(
      "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
    ).run(
      "msg_leg_1",
      sessionId,
      1760000001000,
      1760000001000,
      JSON.stringify({ role: "user", text: "Legacy prompt" }),
    );

    db.query(
      "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
    ).run(
      "msg_leg_2",
      sessionId,
      1760000002000,
      1760000003000,
      JSON.stringify({
        role: "assistant",
        providerID: "openai",
        modelID: "gpt-4.1",
        cost: 0.03,
        tokens: { input: 300, output: 100 },
      }),
    );

    db.query(
      "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      "prt_leg_1",
      "msg_leg_2",
      sessionId,
      1760000002500,
      1760000002600,
      JSON.stringify({
        type: "tool",
        callID: "legacy_call_1",
        tool: "grep",
        state: {
          status: "completed",
          input: { pattern: "TODO" },
          output: "src/app.ts:12",
          time: { start: 1760000002500, end: 1760000002600 },
        },
      }),
    );

    return { dbPath, sessionId };
  } finally {
    db.close();
  }
}

export function createBinaryBlobSessionDb(rootDir: string): {
  readonly dbPath: string;
  readonly sessionId: string;
} {
  const dbPath = join(rootDir, "opencode-blob.db");
  const db = new Database(dbPath, { create: true, readwrite: true });

  try {
    db.exec(`
      CREATE TABLE project (
        id TEXT PRIMARY KEY,
        worktree TEXT,
        name TEXT
      );

      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        directory TEXT,
        title TEXT,
        summary_diffs BLOB,
        metadata BLOB,
        time_created INTEGER,
        time_updated INTEGER
      );

      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER,
        time_created INTEGER,
        data TEXT
      );
    `);

    const projectId = "11223344556677889900aabbccddeeff00112233";
    const sessionId = "ses_blob_1";

    db.query("INSERT INTO project (id, worktree, name) VALUES (?, ?, ?)").run(
      projectId,
      SYNTHETIC_WORKSPACE_DIR,
      "blob-app",
    );

    db.query(
      "INSERT INTO session_v2 (id, project_id, directory, title, summary_diffs, metadata, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      sessionId,
      projectId,
      SYNTHETIC_WORKSPACE_DIR,
      "Binary BLOB metadata session",
      new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      new Uint8Array([0x73, 0x65, 0x63, 0x72, 0x65, 0x74]),
      1770000000000,
      1770000001000,
    );

    db.query(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      "msg_blob_1",
      sessionId,
      "user",
      1,
      1770000000500,
      JSON.stringify({ text: "Verify binary BLOB guard" }),
    );

    return { dbPath, sessionId };
  } finally {
    db.close();
  }
}
