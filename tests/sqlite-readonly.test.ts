import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  OpenCodeRepository,
  formatModelValue,
  redactSessionDetail,
  redactSessionSummary,
} from "../src/opencode/repository.ts";
import {
  SqliteNotFoundError,
  openReadOnlyDatabase,
  openReadOnlyDatabaseSync,
} from "../src/sqlite/adapter.ts";
import { probeSchemaCapabilities } from "../src/sqlite/schema.ts";
import {
  SYNTHETIC_DEMO_PROJECT_ID,
  SYNTHETIC_GLOBAL_PROJECT_ID,
  SYNTHETIC_HOME_DIR,
  SYNTHETIC_WORKSPACE_DIR,
  SYNTHETIC_WORKTREE_DIR,
  createBinaryBlobSessionDb,
  createDriftedPartialDb,
  createLegacySessionDb,
  createSyntheticV251Db,
  type SyntheticDbFixture,
} from "./helpers/synthetic-db.ts";

const WORKTREE_ROOT = resolve(import.meta.dir, "..");
const ADAPTER_URL = pathToFileURL(
  join(WORKTREE_ROOT, "src", "sqlite", "adapter.ts"),
).href;

let tempRoot = "";
let v251Fixture: SyntheticDbFixture;
let driftedFixture: { readonly dbPath: string; readonly sessionId: string };
let legacyFixture: { readonly dbPath: string; readonly sessionId: string };
let blobFixture: { readonly dbPath: string; readonly sessionId: string };

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "agyis-occ-sqlite-test-"));
  v251Fixture = createSyntheticV251Db(tempRoot);
  driftedFixture = createDriftedPartialDb(tempRoot);
  legacyFixture = createLegacySessionDb(tempRoot);
  blobFixture = createBinaryBlobSessionDb(tempRoot);
});

afterAll(() => {
  if (tempRoot.length > 0) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe("read-only SQLite adapter (bun:sqlite & node:sqlite)", () => {
  test("opens synthetic DB strictly read-only with PRAGMA query_only = ON and rejects every write statement", async () => {
    const db = await openReadOnlyDatabase(v251Fixture.dbPath);
    try {
      expect(db.driver).toBe("bun:sqlite");
      expect(db.assertQueryOnly()).toBe(true);

      const writeStatements: readonly string[] = [
        "INSERT INTO kv (key, value, time_created, time_updated) VALUES ('bad', '1', 1, 1);",
        "UPDATE kv SET value = '\"mutated\"' WHERE key = 'theme';",
        "DELETE FROM kv WHERE key = 'theme';",
        "CREATE TABLE unauthorized_table (id INTEGER PRIMARY KEY);",
        "DROP TABLE kv;",
        "VACUUM;",
      ];

      for (const sql of writeStatements) {
        expect(() => db.executeReadOnlyCheck(sql)).toThrow();
      }
    } finally {
      db.close();
    }
  });

  test("throws SqliteNotFoundError and creates zero files for nonexistent DB path", async () => {
    const missingDir = mkdtempSync(join(tmpdir(), "agyis-occ-missing-"));
    const missingDbPath = join(missingDir, "does-not-exist.db");

    try {
      expect(() => openReadOnlyDatabaseSync(missingDbPath)).toThrow(
        SqliteNotFoundError,
      );

      let asyncErr: unknown = null;
      try {
        await openReadOnlyDatabase(missingDbPath);
      } catch (error) {
        asyncErr = error;
      }
      expect(asyncErr).toBeInstanceOf(SqliteNotFoundError);

      expect(existsSync(missingDbPath)).toBe(false);
      expect(readdirSync(missingDir)).toEqual([]);
    } finally {
      rmSync(missingDir, { recursive: true, force: true });
    }
  });

  test("secondary node:sqlite adapter opens read-only under Node >= 22.5, reads rows, and rejects INSERT", () => {
    const script = `
      import { openReadOnlyDatabase } from ${JSON.stringify(ADAPTER_URL)};
      const dbPath = process.env.TEST_DB_PATH;
      const db = await openReadOnlyDatabase(dbPath, { driver: "node" });
      try {
        const queryOnly = db.assertQueryOnly();
        const rows = db.queryAll("SELECT id FROM session_v2 ORDER BY id ASC;");
        let insertRejected = false;
        let insertError = "";
        try {
          db.executeReadOnlyCheck("INSERT INTO kv (key, value) VALUES ('node_bad', '1');");
        } catch (err) {
          insertRejected = true;
          insertError = err instanceof Error ? err.message : String(err);
        }
        process.stdout.write(JSON.stringify({
          driver: db.driver,
          queryOnly,
          sessionCount: rows.length,
          insertRejected,
          insertError
        }));
      } finally {
        db.close();
      }
    `;

    const proc = Bun.spawnSync({
      cmd: ["node", "--input-type=module", "-e", script],
      cwd: WORKTREE_ROOT,
      env: {
        ...process.env,
        TEST_DB_PATH: v251Fixture.dbPath,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(proc.exitCode).toBe(0);
    const parsed: unknown = JSON.parse(proc.stdout.toString("utf8"));
    expect(parsed).toMatchObject({
      driver: "node:sqlite",
      queryOnly: true,
      sessionCount: 4,
      insertRejected: true,
    });
  });
});

describe("schema capability probing & sensitive table exclusion", () => {
  test("probes v2.5.1 schema and excludes sensitive tables without querying canary secrets", () => {
    const db = openReadOnlyDatabaseSync(v251Fixture.dbPath);
    try {
      const caps = probeSchemaCapabilities(db);
      expect(caps.flavor).toBe("opencode-v2");
      expect(caps.allTableCount).toBe(9);
      expect(caps.excludedSensitiveTablesPresent).toEqual([
        "account",
        "credential",
        "env_secret",
      ]);
      expect(caps.tables["session_v2"]?.exists).toBe(true);
      expect(caps.tables["session_message"]?.exists).toBe(true);
      expect(caps.tables["session_part"]?.exists).toBe(true);
      expect(caps.warnings).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("degrades gracefully on drifted partial DB missing worktree, session_part, and optional columns", () => {
    const db = openReadOnlyDatabaseSync(driftedFixture.dbPath);
    try {
      const repo = new OpenCodeRepository(db);
      expect(repo.capabilities.flavor).toBe("opencode-v2");
      expect(repo.capabilities.tables["worktree"]?.exists).toBe(false);
      expect(repo.capabilities.tables["session_part"]?.exists).toBe(false);

      const warningCodes = new Set(
        repo.capabilities.warnings.map((w) => w.code),
      );
      expect(warningCodes.has("MISSING_TABLE")).toBe(true);
      expect(warningCodes.has("MISSING_COLUMN")).toBe(true);

      const sessions = repo.listSessions();
      expect(sessions).toHaveLength(1);
      const first = sessions[0];
      expect(first?.id).toBe(driftedFixture.sessionId);
      expect(first?.tokens.reasoning).toBeNull();
      expect(first?.timeCompacting).toBeNull();
      expect(first?.worktreeStrategy).toBeNull();

      const detail = repo.inspectSession(driftedFixture.sessionId);
      expect(detail).not.toBeNull();
      expect(detail?.worktree).toBeNull();
      expect(detail?.messages).toHaveLength(1);
      expect(detail?.messages[0]?.parts).toEqual([]);

      const counts = repo.getCoreTableCounts();
      expect(counts.worktrees).toBeNull();
      expect(counts.parts).toBeNull();
      expect(counts.sessions).toBe(1);
    } finally {
      db.close();
    }
  });

  test("supports legacy session/message/part schema fallback", () => {
    const db = openReadOnlyDatabaseSync(legacyFixture.dbPath);
    try {
      const repo = new OpenCodeRepository(db);
      expect(repo.capabilities.flavor).toBe("opencode-legacy");
      expect(
        repo.capabilities.warnings.some((w) => w.code === "LEGACY_SCHEMA"),
      ).toBe(true);

      const sessions = repo.listSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.id).toBe(legacyFixture.sessionId);
      expect(sessions[0]?.compactionCount).toBeNull();

      const detail = repo.inspectSession(legacyFixture.sessionId);
      expect(detail).not.toBeNull();
      expect(detail?.messages).toHaveLength(2);
      expect(detail?.messages[0]?.normalizedType).toBe("user");
      expect(detail?.messages[0]?.text).toBe("Legacy prompt");
      expect(detail?.messages[1]?.normalizedType).toBe("assistant");
      expect(detail?.messages[1]?.model).toBe("openai/gpt-4.1");
      expect(detail?.messages[1]?.parts).toHaveLength(1);
      expect(detail?.messages[1]?.parts[0]?.tool?.name).toBe("grep");
      expect(detail?.messages[1]?.parts[0]?.tool?.status).toBe("completed");
    } finally {
      db.close();
    }
  });
});

describe("OpenCodeRepository queries & outbound redaction", () => {
  test("lists projects, worktrees, core counts, and filters sessions accurately", () => {
    const db = openReadOnlyDatabaseSync(v251Fixture.dbPath);
    try {
      const repo = new OpenCodeRepository(db);

      const projects = repo.listProjects();
      expect(projects).toHaveLength(2);
      expect(projects[0]?.id).toBe(SYNTHETIC_DEMO_PROJECT_ID);
      expect(projects[0]?.id).toMatch(/^[0-9a-f]{40}$/);
      expect(projects[1]?.id).toBe(SYNTHETIC_GLOBAL_PROJECT_ID);
      expect(projects[0]?.sandboxes).toEqual([SYNTHETIC_WORKTREE_DIR]);

      const allWorktrees = repo.listWorktrees();
      expect(allWorktrees).toHaveLength(2);
      expect(repo.listWorktrees(SYNTHETIC_DEMO_PROJECT_ID)).toHaveLength(2);
      expect(repo.listWorktrees(SYNTHETIC_GLOBAL_PROJECT_ID)).toHaveLength(0);

      const counts = repo.getCoreTableCounts();
      expect(counts).toEqual({
        projects: 2,
        worktrees: 2,
        sessions: 4,
        messages: 21,
        parts: 9,
        kv: 2,
      });

      // Default excludes archived sessions
      const defaultSessions = repo.listSessions();
      expect(defaultSessions.map((s) => s.id)).toEqual([
        v251Fixture.activeSessionId,
        v251Fixture.otherProjectSessionId,
        v251Fixture.inlineAndTypesSessionId,
      ]);
      expect(defaultSessions[0]?.messageCount).toBe(9);
      expect(defaultSessions[0]?.compactionCount).toBe(2);
      expect(defaultSessions[0]?.worktreeStrategy).toBe("git-worktree");
      // Authentic v2.5.1 JSON-encoded session_v2.model normalizes cleanly to "provider/id"
      expect(defaultSessions[0]?.model).toBe("anthropic/claude-sonnet-4");
      expect(defaultSessions[1]?.model).toBe("openai/gpt-4.1");
      expect(defaultSessions[2]?.model).toBe("anthropic/claude-sonnet-4");
      // Global project has no row in worktree table: LEFT JOIN yields worktreeStrategy: null while preserving projectWorktree
      expect(defaultSessions[1]?.worktreeStrategy).toBeNull();
      expect(defaultSessions[1]?.projectWorktree).toBe(
        "/home/example/work/other",
      );
      expect(defaultSessions[2]?.messageCount).toBe(11);
      expect(defaultSessions[2]?.compactionCount).toBe(1);

      // includeArchived: true returns all 4 ordered by time_updated DESC
      const withArchived = repo.listSessions({ includeArchived: true });
      expect(withArchived.map((s) => s.id)).toEqual([
        v251Fixture.activeSessionId,
        v251Fixture.otherProjectSessionId,
        v251Fixture.inlineAndTypesSessionId,
        v251Fixture.archivedSessionId,
      ]);
      expect(withArchived[3]?.isArchived).toBe(true);
      // Plain-string session_v2.model fallback preserved
      expect(withArchived[3]?.model).toBe("anthropic/claude-sonnet-4");

      // Filter by project name/id/slug
      expect(
        repo.listSessions({ project: "other-service" }).map((s) => s.id),
      ).toEqual([
        v251Fixture.otherProjectSessionId,
        v251Fixture.inlineAndTypesSessionId,
      ]);

      // Filter by worktree directory
      expect(repo.listSessions({ worktree: "demo-wt-feat" }).map((s) => s.id)).toEqual([
        v251Fixture.activeSessionId,
      ]);

      // Filter by sinceMs & limit
      expect(repo.listSessions({ sinceMs: 1770000250000 }).map((s) => s.id)).toEqual([
        v251Fixture.activeSessionId,
      ]);
      expect(repo.listSessions({ includeArchived: true, limit: 1 })).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("inspectSession preserves non-contiguous seq order, ordinal part order, compaction metadata, and redacts secrets/paths", () => {
    const db = openReadOnlyDatabaseSync(v251Fixture.dbPath);
    try {
      const repo = new OpenCodeRepository(db);
      const rawDetail = repo.inspectSession(v251Fixture.activeSessionId);
      expect(rawDetail).not.toBeNull();
      if (rawDetail === null) {
        return;
      }

      // Non-contiguous seq order verified (inserted out of order in fixture)
      expect(rawDetail.messages.map((m) => m.seq)).toEqual([
        5, 10, 15, 20, 25, 30, 35, 40, 45,
      ]);
      expect(rawDetail.messages.map((m) => m.normalizedType)).toEqual([
        "system",
        "user",
        "assistant",
        "compaction",
        "synthetic",
        "user",
        "assistant",
        "compaction",
        "idle",
      ]);

      // Parts ordered by ordinal ASC (inserted out of order in fixture)
      const firstAssistant = rawDetail.messages[2];
      expect(firstAssistant?.parts.map((p) => p.ordinal)).toEqual([0, 1, 2]);
      expect(firstAssistant?.parts.map((p) => p.rawKind)).toEqual([
        "reasoning",
        "tool",
        "text",
      ]);
      expect(firstAssistant?.parts[1]?.tool?.name).toBe("read");
      expect(firstAssistant?.parts[1]?.tool?.status).toBe("completed");

      // Compaction metadata keepID & normalized v2.5.1 model fields verified
      expect(rawDetail.session.model).toBe("anthropic/claude-sonnet-4");
      expect(rawDetail.messages[1]?.model).toBe("anthropic/claude-sonnet-4");
      expect(rawDetail.messages[2]?.model).toBe("anthropic/claude-sonnet-4");
      expect(rawDetail.messages[3]?.model).toBe("anthropic/claude-sonnet-4");
      expect(rawDetail.messages[3]?.keepMessageId).toBe("msg_02");
      expect(rawDetail.messages[6]?.model).toBe("anthropic/claude-sonnet-4");
      expect(rawDetail.messages[7]?.model).toBe("openai/gpt-4.1");
      expect(rawDetail.messages[7]?.keepMessageId).toBe("msg_06");

      // Second assistant tool error & streaming tool string input verified
      const secondAssistant = rawDetail.messages[6];
      expect(secondAssistant?.parts[0]?.tool?.name).toBe("bash");
      expect(secondAssistant?.parts[0]?.tool?.status).toBe("error");
      expect(secondAssistant?.parts[0]?.tool?.error?.name).toBe("CommandError");
      expect(secondAssistant?.parts[3]?.tool?.name).toBe("grep");
      expect(secondAssistant?.parts[3]?.tool?.status).toBe("streaming");
      expect(typeof secondAssistant?.parts[3]?.tool?.input).toBe("string");

      // Idle outcome verified
      expect(rawDetail.messages[8]?.outcome).toBe("completed");

      // Outbound redaction scrubs secrets, blocks .dirtyroom & .env.local, anonymizes paths, and NEVER leaks canary
      const redactedDetail = redactSessionDetail(rawDetail, {
        homeDir: SYNTHETIC_HOME_DIR,
        workspaceDir: SYNTHETIC_WORKSPACE_DIR,
      });

      const serialized = JSON.stringify(redactedDetail.value);
      expect(serialized).not.toContain(v251Fixture.canarySecret);
      expect(serialized).not.toContain("sk-proj-TestFixtureSecretToken1234567890");
      expect(serialized).not.toContain("sk-ant-StreamingSecretToken1234567890");
      expect(serialized).not.toContain("FakeBearerTokenValue1234567890");
      expect(serialized).not.toContain("should-be-redacted-meta-key");
      expect(serialized).not.toContain("csrf-secret-value-should-redact");
      expect(serialized).not.toContain(SYNTHETIC_WORKSPACE_DIR);
      expect(serialized).not.toContain(SYNTHETIC_HOME_DIR);
      expect(serialized).toContain("[BLOCKED:dirtyroom_leakage]");
      expect(serialized).toContain("[BLOCKED:secret_file]");
      expect(serialized).toContain("<workspace>");

      const redactedStreamTool =
        redactedDetail.value.messages[6]?.parts[3]?.tool;
      expect(typeof redactedStreamTool?.input).toBe("string");
      expect(redactedStreamTool?.input).toContain("[REDACTED:SECRET]");
      expect(redactedStreamTool?.input).toContain("<workspace>/src");

      // Numeric token usage metrics MUST survive redaction intact
      expect(redactedDetail.value.session.tokens).toEqual({
        input: 12000,
        output: 3400,
        reasoning: 900,
        cacheRead: 5000,
        cacheWrite: 1200,
      });

      expect(redactedDetail.stats.secretsRedacted).toBeGreaterThanOrEqual(4);
      expect(redactedDetail.stats.dirtyroomDetected).toBe(true);
      expect(redactedDetail.stats.hasBlockedRefs).toBe(true);
      expect(redactedDetail.stats.blockedCategories).toEqual([
        "dirtyroom_leakage",
        "secret_file",
      ]);

      // Verify redactSessionSummary as well
      const redactedSummary = redactSessionSummary(rawDetail.session, {
        homeDir: SYNTHETIC_HOME_DIR,
        workspaceDir: SYNTHETIC_WORKSPACE_DIR,
      });
      expect(redactedSummary.value.title).toContain("<workspace>");
      expect(redactedSummary.value.title).not.toContain("sk-proj-");
      expect(redactedSummary.stats.secretsRedacted).toBeGreaterThanOrEqual(1);
    } finally {
      db.close();
    }
  });

  test("handles malformed JSON in session/message/part rows without throwing", () => {
    const db = openReadOnlyDatabaseSync(v251Fixture.dbPath);
    try {
      const repo = new OpenCodeRepository(db);
      const detail = repo.inspectSession(v251Fixture.otherProjectSessionId);
      expect(detail).not.toBeNull();
      if (detail === null) {
        return;
      }

      const malformedWarnings = detail.warnings.filter(
        (w) => w.code === "MALFORMED_JSON",
      );
      expect(malformedWarnings.length).toBeGreaterThanOrEqual(3);
      expect(detail.summaryDiffs).toBeNull();
      expect(detail.messages[0]?.parseWarning).toContain("Malformed JSON");
      expect(detail.messages[0]?.parts[0]?.parseWarning).toContain(
        "Malformed JSON",
      );

      // Tool part using state.content[].text extracts outputTexts and redacts secrets & paths
      const contentToolPart = detail.messages[0]?.parts[1];
      expect(contentToolPart?.tool?.name).toBe("bash");
      expect(contentToolPart?.tool?.status).toBe("completed");
      expect(contentToolPart?.tool?.outputTexts).toEqual([
        `Read ${SYNTHETIC_WORKSPACE_DIR}/out.log using sk-proj-StateContentSecretToken1234567890`,
      ]);

      const redacted = redactSessionDetail(detail, {
        homeDir: SYNTHETIC_HOME_DIR,
        workspaceDir: SYNTHETIC_WORKSPACE_DIR,
      });
      const redactedOutputs =
        redacted.value.messages[0]?.parts[1]?.tool?.outputTexts ?? [];
      expect(redactedOutputs).toEqual([
        "Read <workspace>/out.log using [REDACTED:SECRET]",
      ]);
      expect(JSON.stringify(redacted.value)).not.toContain(
        "sk-proj-StateContentSecretToken1234567890",
      );
    } finally {
      db.close();
    }
  });

  test("omits raw SQLite BLOBs fail-closed with structured BINARY_BLOB_UNSUPPORTED warnings", () => {
    const db = openReadOnlyDatabaseSync(blobFixture.dbPath);
    try {
      const repo = new OpenCodeRepository(db);
      const detail = repo.inspectSession(blobFixture.sessionId);
      expect(detail).not.toBeNull();
      if (detail === null) {
        return;
      }

      expect(detail.summaryDiffs).toBeNull();
      expect(detail.metadata).toBeNull();
      const blobWarnings = detail.warnings.filter(
        (w) => w.code === "BINARY_BLOB_UNSUPPORTED",
      );
      expect(blobWarnings).toHaveLength(2);

      const redacted = redactSessionDetail(detail, {
        homeDir: SYNTHETIC_HOME_DIR,
        workspaceDir: SYNTHETIC_WORKSPACE_DIR,
      });
      expect(redacted.value.summaryDiffs).toBeNull();
      expect(redacted.value.metadata).toBeNull();
    } finally {
      db.close();
    }
  });

  test("handles all 11 OpenCode message types, LEFT JOIN null worktree with projectWorktree, and inline assistant data.content fallback", () => {
    const db = openReadOnlyDatabaseSync(v251Fixture.dbPath);
    try {
      const repo = new OpenCodeRepository(db);
      const detail = repo.inspectSession(v251Fixture.inlineAndTypesSessionId);
      expect(detail).not.toBeNull();
      if (detail === null) {
        return;
      }

      // LEFT JOIN returns null worktree while still surfacing projectWorktree
      expect(detail.session.projectId).toBe(SYNTHETIC_GLOBAL_PROJECT_ID);
      expect(detail.session.projectWorktree).toBe("/home/example/work/other");
      expect(detail.session.worktreeStrategy).toBeNull();
      expect(detail.worktree).toBeNull();

      // All 11 message types recognized cleanly without double counting
      expect(detail.session.messageCount).toBe(11);
      expect(detail.session.compactionCount).toBe(1);
      expect(detail.messages.map((m) => m.normalizedType)).toEqual([
        "system",
        "agent-switched",
        "model-switched",
        "location-switched",
        "skill",
        "shell",
        "user",
        "assistant",
        "compaction",
        "synthetic",
        "idle",
      ]);

      expect(detail.messages[1]?.agent).toBe("plan");
      expect(detail.messages[2]?.model).toBe("anthropic/claude-sonnet-4");
      expect(detail.messages[3]?.text).toBe("/home/example/work/other");
      expect(detail.messages[4]?.skills).toEqual(["psl-stack-typescript"]);
      expect(detail.messages[5]?.text).toBe("bun test");
      expect(detail.messages[5]?.outcome).toBe("ok");

      // Inline data.content assistant fallback when session_part has 0 rows for message_id
      const assistantMsg = detail.messages[7];
      expect(assistantMsg?.parts).toHaveLength(3);
      expect(assistantMsg?.parts.map((p) => p.rawKind)).toEqual([
        "reasoning",
        "tool",
        "text",
      ]);
      expect(assistantMsg?.parts[1]?.tool?.name).toBe("read");
      expect(assistantMsg?.parts[1]?.tool?.status).toBe("streaming");
      expect(typeof assistantMsg?.parts[1]?.tool?.input).toBe("string");
      expect(assistantMsg?.parts[2]?.text).toBe(
        "Inline assistant response completed.",
      );

      // Respects includeParts: false for inline content as well
      const noPartsDetail = repo.inspectSession(
        v251Fixture.inlineAndTypesSessionId,
        { includeParts: false },
      );
      expect(noPartsDetail?.messages[7]?.parts).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("formatModelValue normalizes v2.5.1 JSON strings, {id,providerID}, {modelID,providerID}, pre-prefixed IDs, plain strings, and edge cases", () => {
    expect(
      formatModelValue(
        JSON.stringify({
          id: "gpt-4.1",
          providerID: "openai",
          variant: "default",
        }),
      ),
    ).toBe("openai/gpt-4.1");
    expect(
      formatModelValue({
        id: "claude-sonnet-4",
        providerID: "anthropic",
        variant: "default",
      }),
    ).toBe("anthropic/claude-sonnet-4");
    expect(
      formatModelValue({
        modelID: "claude-sonnet-4",
        providerID: "anthropic",
        variant: "default",
      }),
    ).toBe("anthropic/claude-sonnet-4");
    expect(
      formatModelValue({
        providerID: "openai",
        id: "openai/gpt-4.1",
      }),
    ).toBe("openai/gpt-4.1");
    expect(formatModelValue("  anthropic/claude-sonnet-4  ")).toBe(
      "anthropic/claude-sonnet-4",
    );
    expect(formatModelValue("{}")).toBeNull();
    expect(formatModelValue("   ")).toBeNull();
    expect(formatModelValue("{not-valid-json}")).toBe("{not-valid-json}");
    expect(formatModelValue(null)).toBeNull();
  });
});
