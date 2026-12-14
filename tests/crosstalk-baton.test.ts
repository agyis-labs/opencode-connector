import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli, type CliIo } from "../src/cli.ts";
import type { BatonCommandReport } from "../src/commands/baton.ts";
import {
  CROSSTALK_DEFAULT_MAX_HOPS,
  CROSSTALK_HARD_MAX_HOPS,
  CROSSTALK_SCHEMA_VERSION,
  CrosstalkGuardError,
  buildCrosstalkBaton,
  ensureGitInfoExclude,
  formatCrosstalkEnvelope,
  parseCrosstalkEnvelope,
  toBatonRedactionSummary,
  validateCrosstalkGuards,
  writeBatonLedgerAtomic,
} from "../src/crosstalk/baton.ts";
import {
  buildDispatchPlan,
  defaultCommandRunner,
  executeDispatch,
  isRetryableOpenCodeError,
  parseOpenCodeRunNdjson,
} from "../src/crosstalk/dispatch.ts";
import type {
  CommandRunnerInput,
  CrosstalkBatonLedgerRecord,
  RedactionStats,
} from "../src/types.ts";
import {
  SYNTHETIC_HOME_DIR,
  SYNTHETIC_WORKSPACE_DIR,
  createSyntheticV251Db,
} from "./helpers/synthetic-db.ts";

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

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "agyis-occ-baton-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("[CROSSTALK-V1] envelope format & parse parity", () => {
  test("round-trips full envelope with roleHint and markdown body", () => {
    const formatted = formatCrosstalkEnvelope({
      fromCid: "cid-source-001",
      fromProject: "connector-repo",
      toProject: "target-repo",
      intent: "handoff",
      hop: 1,
      maxHops: 2,
      roleHint: "reviewer",
      groupId: "grp-alpha",
      lineage: ["cid-root-000", "cid-source-001"],
      projectLineage: ["connector-repo", "target-repo"],
      artifacts: ["docs/plan.md", "src/index.ts"],
      body: "## Summary\nVerify Phase 2a PoC.\n\n## Task\nRun independent audit.",
    });

    const lines = formatted.split("\n");
    expect(lines[0]).toBe(
      "[CROSSTALK-V1] [CROSSTALK-HOP: 1/2] [CROSSTALK-ROLE: reviewer]",
    );
    expect(lines[1]).toBe("from_cid: cid-source-001");
    expect(lines[2]).toBe("from_project: connector-repo");
    expect(lines[3]).toBe("to_project: target-repo");
    expect(lines[4]).toBe("intent: handoff");
    expect(lines[5]).toBe("hop: 1/2");
    expect(lines[6]).toBe("role_hint: reviewer");
    expect(lines[7]).toBe("group_id: grp-alpha");
    expect(lines[8]).toBe("lineage: cid-root-000,cid-source-001");
    expect(lines[9]).toBe("project_lineage: connector-repo,target-repo");
    expect(lines[10]).toBe("artifacts: docs/plan.md,src/index.ts");
    expect(lines[11]).toBe("[/CROSSTALK-V1]");
    expect(lines[12]).toBe("");
    expect(lines[13]).toBe("## Summary");

    const parsed = parseCrosstalkEnvelope(formatted);
    expect(parsed).toEqual({
      fromCid: "cid-source-001",
      fromProject: "connector-repo",
      toProject: "target-repo",
      intent: "handoff",
      hop: 1,
      maxHops: 2,
      roleHint: "reviewer",
      groupId: "grp-alpha",
      lineage: ["cid-root-000", "cid-source-001"],
      projectLineage: ["connector-repo", "target-repo"],
      artifacts: ["docs/plan.md", "src/index.ts"],
      body: "## Summary\nVerify Phase 2a PoC.\n\n## Task\nRun independent audit.",
    });
  });

  test("omits [CROSSTALK-ROLE] tag when roleHint is empty and uses none/unknown sentinels", () => {
    const formatted = formatCrosstalkEnvelope({
      hop: 2,
      maxHops: 3,
      intent: "succession",
    });

    const lines = formatted.split("\n");
    expect(lines[0]).toBe("[CROSSTALK-V1] [CROSSTALK-HOP: 2/3]");
    expect(lines[0]).not.toContain("[CROSSTALK-ROLE:");
    expect(lines[1]).toBe("from_cid: none");
    expect(lines[2]).toBe("from_project: unknown");
    expect(lines[3]).toBe("to_project: unknown");
    expect(lines[4]).toBe("intent: succession");
    expect(lines[5]).toBe("hop: 2/3");
    expect(lines[6]).toBe("role_hint: none");
    expect(lines[7]).toBe("group_id: none");
    expect(lines[8]).toBe("lineage: none");
    expect(lines[9]).toBe("project_lineage: none");
    expect(lines[10]).toBe("artifacts: none");
    expect(lines[11]).toBe("[/CROSSTALK-V1]");
    expect(lines).toHaveLength(12);

    const parsed = parseCrosstalkEnvelope(formatted);
    expect(parsed).toEqual({
      fromCid: null,
      fromProject: "unknown",
      toProject: "unknown",
      intent: "succession",
      hop: 2,
      maxHops: 3,
      roleHint: null,
      groupId: null,
      lineage: [],
      projectLineage: [],
      artifacts: [],
      body: "",
    });
  });

  test("parses case-insensitive keys, standalone max_hops, and returns null when absent", () => {
    const raw = [
      "[CROSSTALK-V1] [CROSSTALK-HOP: 2/3]",
      "FROM_CID: NONE",
      "From_Project: alpha",
      "To_Project: beta",
      "Intent: steer",
      "Hop: 2",
      "Max_Hops: 3",
      "Role_Hint: NONE",
      "Group_Id: grp-1",
      "Lineage: None",
      "Project_Lineage: alpha, beta",
      "Artifacts: none",
      "[/CROSSTALK-V1]",
      "",
      "Steer body content.",
    ].join("\n");

    const parsed = parseCrosstalkEnvelope(raw);
    expect(parsed).toEqual({
      fromCid: null,
      fromProject: "alpha",
      toProject: "beta",
      intent: "steer",
      hop: 2,
      maxHops: 3,
      roleHint: null,
      groupId: "grp-1",
      lineage: [],
      projectLineage: ["alpha", "beta"],
      artifacts: [],
      body: "Steer body content.",
    });

    expect(parseCrosstalkEnvelope("plain text without envelope")).toBeNull();
  });

  test("parseCrosstalkEnvelope handles pathological unclosed headers in linear time (< 50ms)", () => {
    const pathological = "[CROSSTALK-V1]\n".repeat(10_000);
    const startMs = performance.now();
    const parsed = parseCrosstalkEnvelope(pathological);
    const elapsedMs = performance.now() - startMs;

    expect(parsed).toBeNull();
    expect(elapsedMs).toBeLessThan(50);
  });
});

describe("D6 safety guards (hop bounds, cycles, dirtyroom, sensitive artifacts)", () => {
  test("enforces hop ceiling (default 2, hard max 3) and rejects non-integer or out-of-range hops", () => {
    expect(CROSSTALK_DEFAULT_MAX_HOPS).toBe(2);
    expect(CROSSTALK_HARD_MAX_HOPS).toBe(3);

    expect(
      validateCrosstalkGuards({ hop: 1, maxHops: 4 }).violations.map(
        (v) => v.reason,
      ),
    ).toContain("hop_limit_exceeded");

    expect(
      validateCrosstalkGuards({ hop: 3, maxHops: 2 }).violations.map(
        (v) => v.reason,
      ),
    ).toContain("hop_limit_exceeded");

    expect(
      validateCrosstalkGuards({ hop: 0, maxHops: 2 }).violations.map(
        (v) => v.reason,
      ),
    ).toContain("hop_limit_exceeded");

    expect(
      validateCrosstalkGuards({ hop: 1.5, maxHops: 2 }).violations.map(
        (v) => v.reason,
      ),
    ).toContain("hop_limit_exceeded");

    expect(validateCrosstalkGuards({ hop: 3, maxHops: 3 }).ok).toBe(true);
  });

  test("rejects self-target, CID lineage cycle, and cross-project A->B->A bounce-back while allowing same-project A->A", () => {
    const selfRes = validateCrosstalkGuards({
      fromCid: "cid-1",
      targetCid: "cid-1",
    });
    expect(selfRes.ok).toBe(false);
    expect(selfRes.violations.map((v) => v.reason)).toContain("self_target");

    const cidCycleRes = validateCrosstalkGuards({
      fromCid: "cid-2",
      targetCid: "cid-1",
      lineage: ["cid-0", "cid-1"],
    });
    expect(cidCycleRes.ok).toBe(false);
    expect(cidCycleRes.violations.map((v) => v.reason)).toContain(
      "cycle_detected",
    );

    const bounceBackRes = validateCrosstalkGuards({
      fromProject: "repo-b",
      toProject: "repo-a",
      projectLineage: ["repo-a", "repo-b"],
    });
    expect(bounceBackRes.ok).toBe(false);
    expect(bounceBackRes.violations.map((v) => v.reason)).toContain(
      "cycle_detected",
    );

    const sameProjectRes = validateCrosstalkGuards({
      fromProject: "repo-a",
      toProject: "repo-a",
      projectLineage: ["repo-a"],
    });
    expect(sameProjectRes.ok).toBe(true);
    expect(sameProjectRes.violations).toEqual([]);
  });

  test("hard-blocks .dirtyroom in text/artifacts and sensitive credential files in artifacts & body", () => {
    const dirtyArtifact = validateCrosstalkGuards({
      artifacts: [".dirtyroom/dump.bin"],
    });
    expect(dirtyArtifact.ok).toBe(false);
    expect(dirtyArtifact.violations[0]?.reason).toBe("dirtyroom_leakage");

    const dirtySummary = validateCrosstalkGuards({
      summary: "Check /repo/.dirtyroom/cache.txt for clues",
    });
    expect(dirtySummary.ok).toBe(false);
    expect(dirtySummary.violations[0]?.reason).toBe("dirtyroom_leakage");

    const sensitiveArtifacts = [
      ".env",
      "config/.env.production",
      "certs/server.pem",
      "keys/signing.key",
      "ssh/id_rsa",
      "ssh/id_ed25519",
      "config/auth.json",
    ];
    for (const artifact of sensitiveArtifacts) {
      const res = validateCrosstalkGuards({ artifacts: [artifact] });
      expect(res.ok).toBe(false);
      expect(res.violations[0]?.reason).toBe("sensitive_artifact_blocked");
    }

    expect(() =>
      buildCrosstalkBaton({
        fromProject: "repo-a",
        toProject: "repo-b",
        summary: "Read config/.env.local before deploying",
      }),
    ).toThrow(CrosstalkGuardError);
  });

  test("blocks conversationId self-target and CID lineage cycles and rejects dirtyroom/secrets in header fields", () => {
    try {
      buildCrosstalkBaton({
        fromCid: "cid-1",
        conversationId: "cid-1",
        fromProject: "repo-a",
        toProject: "repo-b",
        summary: "Self-target via conversationId",
      });
      throw new Error("Expected CrosstalkGuardError");
    } catch (error) {
      expect(error).toBeInstanceOf(CrosstalkGuardError);
      expect((error as CrosstalkGuardError).reasons).toContain("self_target");
    }

    try {
      buildCrosstalkBaton({
        fromCid: "cid-2",
        conversationId: "cid-1",
        lineage: ["cid-0", "cid-1"],
        fromProject: "repo-a",
        toProject: "repo-b",
        summary: "Lineage cycle via conversationId",
      });
      throw new Error("Expected CrosstalkGuardError");
    } catch (error) {
      expect(error).toBeInstanceOf(CrosstalkGuardError);
      expect((error as CrosstalkGuardError).reasons).toContain(
        "cycle_detected",
      );
    }

    expect(() =>
      buildCrosstalkBaton({
        fromProject: "repo-a",
        toProject: ".dirtyroom/leak",
        summary: "Clean summary",
      }),
    ).toThrow(CrosstalkGuardError);

    expect(() =>
      buildCrosstalkBaton({
        fromProject: "repo-a",
        toProject: "repo-b",
        groupId: "config/.env.production",
        summary: "Clean summary",
      }),
    ).toThrow(CrosstalkGuardError);

    const scrubbed = buildCrosstalkBaton({
      fromProject: `${SYNTHETIC_HOME_DIR}/src-repo`,
      toProject: "repo-sk-proj-HeaderLeakSecret12345678901234",
      roleHint: `reviewer:${SYNTHETIC_WORKSPACE_DIR}`,
      groupId: "grp-sk-ant-GroupLeakSecret123456789012",
      title: "Line 1\nLine 2\r\nLine 3",
      summary: "Header redaction check",
      redaction: {
        homeDir: SYNTHETIC_HOME_DIR,
        workspaceDir: SYNTHETIC_WORKSPACE_DIR,
        strict: true,
      },
    });

    expect(scrubbed.title).toBe("Line 1 Line 2 Line 3");
    expect(scrubbed.title).not.toContain("\n");
    expect(scrubbed.title).not.toContain("\r");

    const serialized = JSON.stringify(scrubbed);
    expect(serialized).not.toContain("sk-proj-HeaderLeakSecret12345678901234");
    expect(serialized).not.toContain("sk-ant-GroupLeakSecret123456789012");
    expect(serialized).not.toContain(SYNTHETIC_HOME_DIR);
    expect(scrubbed.redaction.secrets_redacted).toBeGreaterThanOrEqual(2);
    expect(scrubbed.redaction.paths_anonymized).toBeGreaterThanOrEqual(2);
  });
});

describe("crosstalk.baton.v1 schema, redaction, and atomic ledger writes", () => {
  test("produces exact 19 base keys, 7 redaction keys, direction keys, and scrubbed secrets/paths", () => {
    const fixedNow = Date.UTC(2026, 10, 28, 12, 34, 56, 789);
    const longTask = `${"Verify contract invariants carefully. ".repeat(10)}Done.`;
    const built = buildCrosstalkBaton({
      conversationId: "cid-target-42",
      fromCid: "cid-source-01",
      fromProject: "repo-alpha",
      toProject: "repo-beta",
      toProjectId: "proj-beta-uuid",
      targetWorkspace: `${SYNTHETIC_WORKSPACE_DIR}/sub`,
      intent: "handoff",
      hop: 1,
      maxHops: 2,
      roleHint: "reviewer",
      groupId: "grp-99",
      title: `Audit ${SYNTHETIC_WORKSPACE_DIR} with sk-proj-TestBatonSecret123456789012`,
      summary: `Inspect ${SYNTHETIC_HOME_DIR}/notes.md using Authorization: Bearer SecretBearerTokenValue12345678`,
      task: longTask,
      lineage: ["cid-root-00", "cid-source-01", "cid-root-00"],
      projectLineage: ["repo-alpha"],
      artifacts: [`${SYNTHETIC_WORKSPACE_DIR}/docs/spec.md`],
      redaction: {
        homeDir: SYNTHETIC_HOME_DIR,
        workspaceDir: SYNTHETIC_WORKSPACE_DIR,
        strict: true,
      },
      now: fixedNow,
    });

    const expectedBaseKeys = [
      "schema_version",
      "conversation_id",
      "from_cid",
      "from_project",
      "to_project",
      "to_project_id",
      "intent",
      "hop",
      "max_hops",
      "role_hint",
      "group_id",
      "title",
      "lineage",
      "project_lineage",
      "artifacts",
      "brief_preview",
      "redaction",
      "created_at",
      "consumed",
    ];

    const expectedInboundKeys = [
      ...expectedBaseKeys,
      "direction",
      "kind",
      "to_cid",
      "target_workspace",
      "redacted",
    ].sort();

    const expectedOutboundKeys = [
      ...expectedBaseKeys,
      "direction",
      "kind",
      "to_cid",
      "redacted",
    ].sort();

    expect(Object.keys(built.inboundRecord).sort()).toEqual(expectedInboundKeys);
    expect(Object.keys(built.outboundRecord).sort()).toEqual(
      expectedOutboundKeys,
    );

    expect(Object.keys(built.redaction).sort()).toEqual(
      [
        "blocked_categories",
        "blocked_refs",
        "dirtyroom_detected",
        "has_blocked_refs",
        "paths_anonymized",
        "secrets_redacted",
        "strict",
      ].sort(),
    );

    expect(built.inboundRecord.schema_version).toBe(CROSSTALK_SCHEMA_VERSION);
    expect(built.inboundRecord.direction).toBe("inbound");
    expect(built.inboundRecord.kind).toBe("inbound_baton");
    expect(built.inboundRecord.to_cid).toBe("cid-target-42");
    expect(built.inboundRecord.target_workspace).toBe("<workspace>/sub");
    expect(built.inboundRecord.redacted).toBe(true);
    expect(built.inboundRecord.consumed).toBe(false);
    expect(built.inboundRecord.created_at).toBe("2026-11-28T12:34:56Z");
    expect(built.inboundRecord.lineage).toEqual([
      "cid-root-00",
      "cid-source-01",
    ]);
    expect(built.inboundRecord.project_lineage).toEqual([
      "repo-alpha",
      "repo-beta",
    ]);
    expect(built.inboundRecord.artifacts).toEqual(["<workspace>/docs/spec.md"]);
    expect(built.inboundRecord.brief_preview.length).toBeLessThanOrEqual(240);

    expect(built.outboundRecord.direction).toBe("outbound");
    expect(built.outboundRecord.kind).toBe("outbound_ledger");
    expect(built.outboundRecord.target_workspace).toBeUndefined();

    expect(built.redaction.secrets_redacted).toBeGreaterThanOrEqual(2);
    expect(built.redaction.paths_anonymized).toBeGreaterThanOrEqual(3);
    expect(built.redaction.strict).toBe(true);

    const serializedAll = JSON.stringify(built);
    expect(serializedAll).not.toContain("sk-proj-TestBatonSecret123456789012");
    expect(serializedAll).not.toContain("SecretBearerTokenValue12345678");
    expect(serializedAll).not.toContain(SYNTHETIC_HOME_DIR);
  });

  test("maps RedactionStats cleanly into CrosstalkBatonRedactionSummary", () => {
    const stats: RedactionStats = {
      secretsRedacted: 3,
      pathsAnonymized: 2,
      blockedRefs: 2,
      blockedCategories: ["dirtyroom_leakage", "secret_file"],
      hasBlockedRefs: true,
      dirtyroomDetected: true,
      strict: true,
    };

    expect(toBatonRedactionSummary(stats)).toEqual({
      secrets_redacted: 3,
      paths_anonymized: 2,
      blocked_refs: 2,
      blocked_categories: ["dirtyroom", "secret_file"],
      has_blocked_refs: true,
      dirtyroom_detected: true,
      strict: true,
    });

    expect(
      toBatonRedactionSummary(stats, ["env_file", "pem_file", "key_file"])
        .blocked_categories,
    ).toEqual(["dirtyroom", "env_file", "pem_file", "key_file", "secret_file"]);
  });

  test("writes atomic ledgers and updates .git/info/exclude in normal repo, worktree commondir, and non-git dir", () => {
    withTempDir((root) => {
      const built = buildCrosstalkBaton({
        conversationId: "ses_atomic_001",
        fromProject: "src-repo",
        toProject: "dst-repo",
        summary: "Atomic write verification",
      });

      // 1. Normal .git/ directory
      const normalRepo = join(root, "normal-repo");
      mkdirSync(join(normalRepo, ".git", "info"), { recursive: true });
      writeFileSync(
        join(normalRepo, ".git", "info", "exclude"),
        "# existing exclude\n*.log\n",
        "utf8",
      );

      const inboundRes = writeBatonLedgerAtomic(
        normalRepo,
        built.inboundRecord,
        { writeLatestAlias: true },
      );
      const outboundRes = writeBatonLedgerAtomic(
        normalRepo,
        built.outboundRecord,
      );

      expect(inboundRes.excludeUpdated).toBe(true);
      expect(outboundRes.excludeUpdated).toBe(false);
      expect(existsSync(inboundRes.filePath)).toBe(true);
      expect(inboundRes.latestAliasPath).not.toBeNull();
      expect(existsSync(inboundRes.latestAliasPath ?? "")).toBe(true);
      expect(existsSync(outboundRes.filePath)).toBe(true);

      const crosstalkDir = join(
        normalRepo,
        ".agents",
        "artifacts",
        "crosstalk",
      );
      const files = readdirSync(crosstalkDir).sort();
      expect(files).toEqual([
        "inbound_latest.json",
        "inbound_ses_atomic_001.json",
        "outbound_ses_atomic_001.json",
      ]);

      const parsedInbound = JSON.parse(
        readFileSync(inboundRes.filePath, "utf8"),
      ) as CrosstalkBatonLedgerRecord;
      expect(parsedInbound.conversation_id).toBe("ses_atomic_001");
      expect(parsedInbound.direction).toBe("inbound");

      const excludeText = readFileSync(
        join(normalRepo, ".git", "info", "exclude"),
        "utf8",
      );
      const excludeMatches = excludeText
        .split(/\r?\n/)
        .filter((line) => line.trim() === ".agents/artifacts/");
      expect(excludeMatches).toHaveLength(1);

      // 2. Synthetic Git worktree (.git file -> gitdir -> commondir)
      const commonGitDir = join(root, "main-repo", ".git");
      const wtGitDir = join(commonGitDir, "worktrees", "feat-wt");
      const wtWorkspace = join(root, "feat-wt");
      mkdirSync(join(commonGitDir, "info"), { recursive: true });
      mkdirSync(wtGitDir, { recursive: true });
      mkdirSync(wtWorkspace, { recursive: true });
      writeFileSync(join(wtGitDir, "commondir"), "../..\n", "utf8");
      writeFileSync(join(wtWorkspace, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");

      const wtWrite = writeBatonLedgerAtomic(wtWorkspace, built.inboundRecord);
      expect(wtWrite.excludeUpdated).toBe(true);
      expect(wtWrite.excludePath).toBe(join(commonGitDir, "info", "exclude"));
      expect(
        readFileSync(join(commonGitDir, "info", "exclude"), "utf8"),
      ).toContain(".agents/artifacts/");

      // Idempotent second call
      const wtSecond = ensureGitInfoExclude(wtWorkspace);
      expect(wtSecond.updated).toBe(false);

      // 3. Non-git directory
      const plainDir = join(root, "plain-dir");
      mkdirSync(plainDir, { recursive: true });
      const plainWrite = writeBatonLedgerAtomic(plainDir, built.outboundRecord);
      expect(plainWrite.excludeUpdated).toBe(false);
      expect(plainWrite.excludePath).toBeNull();
      expect(existsSync(plainWrite.filePath)).toBe(true);

      // 4. Reject path-traversal CID
      expect(() =>
        writeBatonLedgerAtomic(plainDir, {
          ...built.outboundRecord,
          conversation_id: "..",
          to_cid: "..",
        }),
      ).toThrow();
    });
  });
});

describe("OpenCode run NDJSON parser & dispatch plan builder", () => {
  test("parses sessionID, multi-part text, tool_use, step_finish, errors, ignores noise, and redacts secrets", () => {
    const ndjson = [
      "non-json startup banner with sk-proj-BannerNoiseSecret1234567890",
      JSON.stringify({
        type: "step_start",
        sessionID: "ses_oc_stream_01",
      }),
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_oc_stream_01",
        part: { tool: "read" },
      }),
      JSON.stringify({
        type: "text",
        sessionID: "ses_oc_stream_01",
        part: {
          text: `Checked ${SYNTHETIC_WORKSPACE_DIR}/src/cli.ts with sk-ant-LeakInOutput1234567890`,
        },
      }),
      JSON.stringify({
        type: "text",
        sessionID: "ses_oc_stream_01",
        part: { text: "All checks green." },
      }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses_oc_stream_01",
      }),
      JSON.stringify({
        type: "error",
        sessionID: "ses_oc_stream_01",
        error: {
          name: "ToolError",
          data: {
            message: `Auth failed with Authorization: Bearer LeakedErrorToken1234567890 in ${SYNTHETIC_HOME_DIR}/cfg`,
          },
        },
      }),
      "{broken-json-line",
    ].join("\n");

    const parsed = parseOpenCodeRunNdjson(ndjson, {
      homeDir: SYNTHETIC_HOME_DIR,
      workspaceDir: SYNTHETIC_WORKSPACE_DIR,
      strict: true,
    });

    expect(parsed.sessionId).toBe("ses_oc_stream_01");
    expect(parsed.eventCount).toBe(6);
    expect(parsed.toolUseCount).toBe(1);
    expect(parsed.stepFinishCount).toBe(1);
    expect(parsed.assistantText).toBe(
      "Checked <workspace>/src/cli.ts with [REDACTED:SECRET]\nAll checks green.",
    );
    expect(parsed.errorMessages).toEqual([
      "Auth failed with Authorization: [REDACTED:AUTH] in ~/cfg",
    ]);
    expect(parsed.assistantText).not.toContain("sk-ant-LeakInOutput1234567890");
    expect(parsed.errorMessages[0]).not.toContain("LeakedErrorToken1234567890");
  });

  test("executeDispatch never invokes commandRunner when dryRun is true", () => {
    let called = 0;
    const plan = buildDispatchPlan({
      target: "opencode",
      targetWorkspace: "/tmp/example-ws",
      toProject: "example-ws",
      intent: "handoff",
      title: "Dry Run Plan",
      body: "Test body",
      envelope: "[CROSSTALK-V1]\n[/CROSSTALK-V1]",
      hop: 1,
      maxHops: 2,
      dryRun: true,
    });

    const result = executeDispatch(plan, {
      runner: () => {
        called += 1;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    expect(called).toBe(0);
    expect(result.executed).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.plan.args).not.toContain("--auto");
  });

  test("executeDispatch captures Antigravity conversation_id from full >4KB untruncated stdout", () => {
    const padding = "x".repeat(5_000);
    const largeStdout = JSON.stringify({
      padding,
      conversation_id: "ag-conv-beyond-4kb-777",
    });

    const plan = buildDispatchPlan({
      target: "antigravity",
      targetWorkspace: "/tmp/example-ws",
      toProject: "example-ws",
      intent: "handoff",
      title: "Large Output Check",
      body: "Body",
      envelope: "[CROSSTALK-V1]\n[/CROSSTALK-V1]",
      hop: 1,
      maxHops: 2,
      dryRun: false,
    });

    const result = executeDispatch(plan, {
      runner: () => ({
        exitCode: 0,
        stdout: largeStdout,
        stderr: "",
      }),
    });

    expect(result.executed).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.antigravity?.conversationId).toBe("ag-conv-beyond-4kb-777");
    expect(result.stdoutPreview?.length).toBeLessThan(largeStdout.length);
  });

  test("defaultCommandRunner maps timed-out subprocess to numeric exitCode 124 with diagnostic stderr", () => {
    const out = defaultCommandRunner({
      command: process.execPath,
      args: ["-e", "await Bun.sleep(400)"],
      cwd: tmpdir(),
      stdin: null,
      timeoutMs: 40,
    });

    expect(out.exitCode).toBe(124);
    expect(out.stderr).toContain("Process terminated by signal");
    expect(out.stderr).toContain("40ms");
  });
});

describe("agyis-occ baton CLI end-to-end (hermetic, mocked runner)", () => {
  test("baton --help returns exit 0 and documents options", () => {
    const capture = createCaptureIo();
    const code = runCli(["baton", "--help"], capture.io);
    expect(code).toBe(0);
    expect(capture.getStderr()).toBe("");
    expect(capture.getStdout()).toContain("Usage: agyis-occ baton [options]");
    expect(capture.getStdout()).toContain("--from-session");
    expect(capture.getStdout()).toContain("--dry-run");
    expect(capture.getStdout()).toContain("--send");
  });

  test("default --dry-run performs zero writes and zero runner calls and emits valid JSON", () => {
    withTempDir((ws) => {
      let runnerCalls = 0;
      const capture = createCaptureIo();
      const code = runCli(
        [
          "baton",
          "--to-project",
          "peer-repo",
          "--title",
          "Dry Run Check",
          "--summary",
          "Verify dry-run default behavior",
          "--task",
          "Review baton contract",
          "--artifact",
          "docs/a.md",
          "--artifact",
          "docs/b.md,docs/c.md",
          "--json",
        ],
        capture.io,
        {
          cwd: ws,
          homeDir: SYNTHETIC_HOME_DIR,
          env: {},
          commandRunner: () => {
            runnerCalls += 1;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      );

      expect(code).toBe(0);
      expect(capture.getStderr()).toBe("");
      expect(runnerCalls).toBe(0);
      expect(existsSync(join(ws, ".agents"))).toBe(false);

      const report = JSON.parse(capture.getStdout()) as BatonCommandReport;
      expect(report.ok).toBe(true);
      expect(report.dryRun).toBe(true);
      expect(report.target).toBe("opencode");
      expect(report.dispatch.executed).toBe(false);
      expect(report.dispatch.exitCode).toBeNull();
      expect(report.dispatch.plan.command).toBe("opencode");
      expect(report.dispatch.plan.args).toEqual([
        "run",
        "--format",
        "json",
        "--title",
        "Dry Run Check",
      ]);
      expect(report.dispatch.plan.args).not.toContain("--auto");
      expect(report.inbound.artifacts).toEqual([
        "docs/a.md",
        "docs/b.md",
        "docs/c.md",
      ]);
      expect(report.written).toEqual({
        inboundPath: null,
        inboundLatestPath: null,
        outboundPath: null,
        excludeUpdated: false,
      });
    });
  });

  test("rejects --dry-run + --send conflict and missing content with exit 2, and guard violations with exit 1", () => {
    const conflict = createCaptureIo();
    expect(
      runCli(
        ["baton", "--dry-run", "--send", "--summary", "conflict"],
        conflict.io,
      ),
    ).toBe(2);
    expect(conflict.getStderr()).toContain("mutually exclusive");

    withTempDir((ws) => {
      const dryWrite = createCaptureIo();
      expect(
        runCli(
          ["baton", "--dry-run", "--write", "--summary", "no disk mutation"],
          dryWrite.io,
          { cwd: ws, homeDir: SYNTHETIC_HOME_DIR, env: {} },
        ),
      ).toBe(2);
      expect(dryWrite.getStderr()).toContain("--write");
      expect(existsSync(join(ws, ".agents"))).toBe(false);

      const dryWriteLatest = createCaptureIo();
      expect(
        runCli(
          [
            "baton",
            "--dry-run",
            "--write-latest",
            "--summary",
            "no disk mutation",
          ],
          dryWriteLatest.io,
          { cwd: ws, homeDir: SYNTHETIC_HOME_DIR, env: {} },
        ),
      ).toBe(2);
      expect(existsSync(join(ws, ".agents"))).toBe(false);

      // --write-latest without --write exits 2 cleanly with zero disk writes (P3-3)
      const latestOnlyIo = createCaptureIo();
      expect(
        runCli(
          ["baton", "--write-latest", "--summary", "requires --write"],
          latestOnlyIo.io,
          { cwd: ws, homeDir: SYNTHETIC_HOME_DIR, env: {} },
        ),
      ).toBe(2);
      expect(latestOnlyIo.getStderr()).toContain(
        'Option "--write-latest" requires "--write".',
      );
      expect(existsSync(join(ws, ".agents"))).toBe(false);

      // Ledger-only --write (neither --dry-run nor --send) persists ledgers without invoking runner
      // and distinguishes report.dryRun (false) from dispatch.plan.dryRun (true) (P2-2)
      let ledgerOnlyCalls = 0;
      const ledgerOnlyIo = createCaptureIo();
      expect(
        runCli(
          ["baton", "--write", "--summary", "ledger-only write", "--json"],
          ledgerOnlyIo.io,
          {
            cwd: ws,
            homeDir: SYNTHETIC_HOME_DIR,
            env: {},
            commandRunner: () => {
              ledgerOnlyCalls += 1;
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          },
        ),
      ).toBe(0);
      expect(ledgerOnlyCalls).toBe(0);
      const ledgerOnlyReport = JSON.parse(
        ledgerOnlyIo.getStdout(),
      ) as BatonCommandReport;
      expect(ledgerOnlyReport.dryRun).toBe(false);
      expect(ledgerOnlyReport.dispatch.plan.dryRun).toBe(true);
      expect(ledgerOnlyReport.dispatch.executed).toBe(false);
      expect(ledgerOnlyReport.written.inboundPath).not.toBeNull();
      expect(ledgerOnlyReport.written.inboundPath).toContain(
        `inbound_${ledgerOnlyReport.conversationId}.json`,
      );
      expect(
        existsSync(
          join(
            ws,
            ".agents",
            "artifacts",
            "crosstalk",
            `inbound_${ledgerOnlyReport.conversationId}.json`,
          ),
        ),
      ).toBe(true);
      expect(
        existsSync(
          join(
            ws,
            ".agents",
            "artifacts",
            "crosstalk",
            `outbound_${ledgerOnlyReport.conversationId}.json`,
          ),
        ),
      ).toBe(true);

      // Human text output also reflects WRITTEN mode when --write is used without --send
      const ledgerOnlyTextIo = createCaptureIo();
      expect(
        runCli(
          ["baton", "--write", "--summary", "ledger-only text mode"],
          ledgerOnlyTextIo.io,
          { cwd: ws, homeDir: SYNTHETIC_HOME_DIR, env: {} },
        ),
      ).toBe(0);
      expect(ledgerOnlyTextIo.getStdout()).toContain(
        "Crosstalk Baton [WRITTEN]",
      );
    });

    const missing = createCaptureIo();
    expect(runCli(["baton", "--to-project", "peer"], missing.io)).toBe(2);
    expect(missing.getStderr()).toContain("Missing required baton content");

    const hopViolation = createCaptureIo();
    expect(
      runCli(
        [
          "baton",
          "--to-project",
          "peer",
          "--summary",
          "Too many hops",
          "--hop",
          "3",
          "--max-hops",
          "2",
        ],
        hopViolation.io,
      ),
    ).toBe(1);
    expect(hopViolation.getStderr()).toContain("hop_limit_exceeded");

    const dirtyViolation = createCaptureIo();
    expect(
      runCli(
        [
          "baton",
          "--to-project",
          "peer",
          "--summary",
          "Inspect .dirtyroom/bin.dat",
        ],
        dirtyViolation.io,
      ),
    ).toBe(1);
    expect(dirtyViolation.getStderr()).toContain("dirtyroom_leakage");
  });

  test("--from-session hydrates redacted summary from synthetic v2.5.1 DB without leaking secrets or paths", () => {
    withTempDir((root) => {
      const fixture = createSyntheticV251Db(root);
      const capture = createCaptureIo();
      const code = runCli(
        [
          "baton",
          "--from-session",
          fixture.activeSessionId,
          "--db",
          fixture.dbPath,
          "--to-project",
          "target-repo",
          "--task",
          "Continue independent QA audit",
          "--json",
        ],
        capture.io,
        {
          cwd: root,
          homeDir: SYNTHETIC_HOME_DIR,
          env: {},
        },
      );

      expect(code).toBe(0);
      expect(capture.getStderr()).toBe("");

      const rawJson = capture.getStdout();
      expect(rawJson).not.toContain("sk-proj-TestFixtureSecretToken1234567890");
      expect(rawJson).not.toContain("FakeBearerTokenValue1234567890");
      expect(rawJson).not.toContain("sk-ant-StreamingSecretToken1234567890");
      expect(rawJson).not.toContain(SYNTHETIC_HOME_DIR);
      expect(rawJson).not.toContain(".dirtyroom/secret.bin");
      expect(rawJson).not.toContain(".env.local");

      const report = JSON.parse(rawJson) as BatonCommandReport;
      expect(report.ok).toBe(true);
      expect(report.hydratedFromSession).toBe(fixture.activeSessionId);
      expect(report.inbound.from_cid).toBe(fixture.activeSessionId);
      expect(report.inbound.from_project).toBe("demo-app");
      expect(report.redaction.secrets_redacted).toBeGreaterThan(0);
      expect(report.redaction.paths_anonymized).toBeGreaterThan(0);
      expect(report.envelope).toContain("[CROSSTALK-V1]");
      expect(report.envelope).toContain("Continue independent QA audit");
    });
  });

  test("--target opencode --send --write dispatches opencode run, parses sessionID, redacts output, and writes ledgers", () => {
    withTempDir((root) => {
      const sourceWs = join(root, "source-repo");
      const targetWs = join(root, "target-repo");
      mkdirSync(join(sourceWs, ".git", "info"), { recursive: true });
      mkdirSync(join(targetWs, ".git", "info"), { recursive: true });

      const calls: CommandRunnerInput[] = [];
      const capture = createCaptureIo();

      const code = runCli(
        [
          "baton",
          "--target",
          "opencode",
          "--to-project",
          "target-repo",
          "--to-workspace",
          targetWs,
          "--from-project",
          "source-repo",
          "--from-cid",
          "cid-ag-100",
          "--role",
          "reviewer",
          "--title",
          "Cross-Platform Review",
          "--summary",
          "Review Phase 2a crosstalk PoC",
          "--task",
          "Run bun test and report",
          "--model",
          "anthropic/claude-sonnet-4",
          "--agent",
          "build",
          "--auto",
          "--write",
          "--write-latest",
          "--send",
          "--json",
        ],
        capture.io,
        {
          cwd: sourceWs,
          homeDir: SYNTHETIC_HOME_DIR,
          env: {},
          commandRunner: (input) => {
            calls.push(input);
            return {
              exitCode: 0,
              stdout: [
                JSON.stringify({
                  type: "step_start",
                  sessionID: "ses_oc_created_77",
                }),
                JSON.stringify({
                  type: "tool_use",
                  sessionID: "ses_oc_created_77",
                  part: { tool: "bash" },
                }),
                JSON.stringify({
                  type: "text",
                  sessionID: "ses_oc_created_77",
                  part: {
                    text: "Review passed. Ignored secret sk-proj-MustRedactReply12345678901234.",
                  },
                }),
                JSON.stringify({
                  type: "step_finish",
                  sessionID: "ses_oc_created_77",
                }),
              ].join("\n"),
              stderr: "",
            };
          },
        },
      );

      expect(code).toBe(0);
      expect(capture.getStderr()).toBe("");
      expect(calls).toHaveLength(1);

      const invocation = calls[0];
      expect(invocation?.command).toBe("opencode");
      expect(invocation?.args).toEqual([
        "run",
        "--format",
        "json",
        "--title",
        "Cross-Platform Review",
        "--model",
        "anthropic/claude-sonnet-4",
        "--agent",
        "build",
        "--auto",
      ]);
      expect(invocation?.cwd).toBe(targetWs);
      expect(invocation?.stdin).toContain(
        "[CROSSTALK-V1] [CROSSTALK-HOP: 1/2] [CROSSTALK-ROLE: reviewer]",
      );

      const report = JSON.parse(capture.getStdout()) as BatonCommandReport;
      expect(report.ok).toBe(true);
      expect(report.dryRun).toBe(false);
      expect(report.conversationId).toBe("ses_oc_created_77");
      expect(report.inbound.conversation_id).toBe("ses_oc_created_77");
      expect(report.outbound.conversation_id).toBe("ses_oc_created_77");
      expect(report.dispatch.executed).toBe(true);
      expect(report.dispatch.exitCode).toBe(0);
      expect(report.dispatch.opencode?.sessionId).toBe("ses_oc_created_77");
      expect(report.dispatch.opencode?.toolUseCount).toBe(1);
      expect(report.dispatch.opencode?.stepFinishCount).toBe(1);
      expect(report.dispatch.opencode?.assistantText).toBe(
        "Review passed. Ignored secret [REDACTED:SECRET].",
      );
      expect(capture.getStdout()).not.toContain(
        "sk-proj-MustRedactReply12345678901234",
      );

      expect(
        existsSync(
          join(
            targetWs,
            ".agents",
            "artifacts",
            "crosstalk",
            "inbound_ses_oc_created_77.json",
          ),
        ),
      ).toBe(true);
      expect(
        existsSync(
          join(
            targetWs,
            ".agents",
            "artifacts",
            "crosstalk",
            "inbound_latest.json",
          ),
        ),
      ).toBe(true);
      expect(
        existsSync(
          join(
            sourceWs,
            ".agents",
            "artifacts",
            "crosstalk",
            "outbound_ses_oc_created_77.json",
          ),
        ),
      ).toBe(true);
    });
  });

  test("--target antigravity --send invokes agyis crosstalk handoff and --intent steer invokes agyis crosstalk send", () => {
    withTempDir((ws) => {
      const handoffCalls: CommandRunnerInput[] = [];
      const handoffIo = createCaptureIo();

      const handoffCode = runCli(
        [
          "baton",
          "--target",
          "antigravity",
          "--to-project",
          "agyis-repo",
          "--to-workspace",
          ws,
          "--role",
          "coordinator",
          "--group-id",
          "grp-sync",
          "--title",
          "Return Findings",
          "--brief",
          "All OpenCode verification checks passed.",
          "--hops",
          "2",
          "--max-hops",
          "3",
          "--send",
          "--json",
        ],
        handoffIo.io,
        {
          cwd: ws,
          homeDir: SYNTHETIC_HOME_DIR,
          env: {},
          commandRunner: (input) => {
            handoffCalls.push(input);
            return {
              exitCode: 0,
              stdout: JSON.stringify({ conversation_id: "ag-conv-555" }),
              stderr: "",
            };
          },
        },
      );

      expect(handoffCode).toBe(0);
      expect(handoffCalls).toHaveLength(1);
      expect(handoffCalls[0]?.command).toBe("agyis");
      expect(handoffCalls[0]?.stdin).toBeNull();
      expect(handoffCalls[0]?.args).toEqual([
        "crosstalk",
        "handoff",
        "--to",
        "agyis-repo",
        "--title",
        "Return Findings",
        "--brief",
        "All OpenCode verification checks passed.",
        "--hops",
        "2",
        "--max-hops",
        "3",
        "--workspace",
        ws,
        "--json",
        "--role",
        "coordinator",
        "--group-id",
        "grp-sync",
        "--strict",
        "--send",
      ]);

      const handoffReport = JSON.parse(
        handoffIo.getStdout(),
      ) as BatonCommandReport;
      expect(handoffReport.conversationId).toBe("ag-conv-555");

      // Now test --intent steer --to-cid <cid>
      const steerCalls: CommandRunnerInput[] = [];
      const steerIo = createCaptureIo();

      const steerCode = runCli(
        [
          "baton",
          "--target",
          "antigravity",
          "--intent",
          "steer",
          "--to-cid",
          "ag-peer-999",
          "--from-cid",
          "oc-src-111",
          "--to-workspace",
          ws,
          "--brief",
          "Schema verified cleanly.",
          "--send",
          "--json",
        ],
        steerIo.io,
        {
          cwd: ws,
          homeDir: SYNTHETIC_HOME_DIR,
          env: {},
          commandRunner: (input) => {
            steerCalls.push(input);
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true }),
              stderr: "",
            };
          },
        },
      );

      expect(steerCode).toBe(0);
      expect(steerCalls).toHaveLength(1);
      expect(steerCalls[0]?.command).toBe("agyis");
      expect(steerCalls[0]?.stdin).toBeNull();
      expect(steerCalls[0]?.args.slice(0, 3)).toEqual([
        "crosstalk",
        "send",
        "ag-peer-999",
      ]);
      expect(steerCalls[0]?.args[3]).toContain("[CROSSTALK-V1]");
      expect(steerCalls[0]?.args.slice(4)).toEqual([
        "--hops",
        "1",
        "--max-hops",
        "2",
        "--workspace",
        ws,
        "--json",
        "--strict",
      ]);

      // Verify steer plan omits --strict when strict is explicitly false (P3-1)
      const nonStrictSteerPlan = buildDispatchPlan({
        target: "antigravity",
        targetWorkspace: ws,
        toProject: "peer-repo",
        intent: "steer",
        title: "Non-strict steer",
        body: "Body",
        envelope: "[CROSSTALK-V1]\n[/CROSSTALK-V1]",
        hop: 1,
        maxHops: 2,
        targetCid: "ag-peer-999",
        strict: false,
        dryRun: true,
      });
      expect(nonStrictSteerPlan.args).not.toContain("--strict");
      expect(nonStrictSteerPlan.args).toContain("--dry-run");
    });
  });

  test("failed --send returns exit 1 and refuses to write ledgers even when --write is passed", () => {
    withTempDir((ws) => {
      const capture = createCaptureIo();
      const code = runCli(
        [
          "baton",
          "--target",
          "opencode",
          "--to-project",
          "peer",
          "--summary",
          "Trigger failure path",
          "--write",
          "--send",
          "--json",
        ],
        capture.io,
        {
          cwd: ws,
          homeDir: SYNTHETIC_HOME_DIR,
          env: {},
          commandRunner: () => ({
            exitCode: 1,
            stdout: "",
            stderr: `Error connecting with sk-proj-StderrSecret1234567890123456`,
          }),
        },
      );

      expect(code).toBe(1);
      expect(capture.getStderr()).toContain("[REDACTED:SECRET]");
      expect(capture.getStderr()).not.toContain(
        "sk-proj-StderrSecret1234567890123456",
      );
      expect(existsSync(join(ws, ".agents"))).toBe(false);

      const report = JSON.parse(capture.getStdout()) as BatonCommandReport;
      expect(report.ok).toBe(false);
      expect(report.dispatch.exitCode).toBe(1);
      expect(report.written.inboundPath).toBeNull();
      expect(report.written.outboundPath).toBeNull();

      // Empty stdout/stderr failure still emits a clear non-blank fallback diagnostic
      const silentFail = createCaptureIo();
      const silentCode = runCli(
        [
          "baton",
          "--target",
          "opencode",
          "--to-project",
          "peer",
          "--summary",
          "Trigger silent failure",
          "--send",
          "--json",
        ],
        silentFail.io,
        {
          cwd: ws,
          homeDir: SYNTHETIC_HOME_DIR,
          env: {},
          commandRunner: () => ({
            exitCode: 1,
            stdout: "",
            stderr: "",
          }),
        },
      );
      expect(silentCode).toBe(1);
      expect(silentFail.getStderr()).toContain(
        'Error: Dispatch failed: Command "opencode" exited with status 1.',
      );

      // Antigravity >4KB JSON stdout populates report.conversationId & receives sanitized header args
      const largeAgCalls: CommandRunnerInput[] = [];
      const largeAgIo = createCaptureIo();
      const largeAgCode = runCli(
        [
          "baton",
          "--target",
          "antigravity",
          "--to-project",
          "peer-sk-proj-ArgLeakSecret12345678901234",
          "--role",
          "reviewer",
          "--group-id",
          "grp-sk-ant-ArgGroupSecret123456789012",
          "--summary",
          "Large output CLI check",
          "--send",
          "--json",
        ],
        largeAgIo.io,
        {
          cwd: ws,
          homeDir: SYNTHETIC_HOME_DIR,
          env: {},
          commandRunner: (input) => {
            largeAgCalls.push(input);
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                padding: "p".repeat(5_000),
                conversation_id: "ag-cli-large-888",
              }),
              stderr: "",
            };
          },
        },
      );
      expect(largeAgCode).toBe(0);
      expect(largeAgCalls[0]?.args.join(" ")).not.toContain(
        "sk-proj-ArgLeakSecret12345678901234",
      );
      expect(largeAgCalls[0]?.args.join(" ")).not.toContain(
        "sk-ant-ArgGroupSecret123456789012",
      );
      const largeAgReport = JSON.parse(
        largeAgIo.getStdout(),
      ) as BatonCommandReport;
      expect(largeAgReport.conversationId).toBe("ag-cli-large-888");
      expect(largeAgReport.dispatch.antigravity?.conversationId).toBe(
        "ag-cli-large-888",
      );
    });
  });
});

describe("OpenCode same-session continuation & opt-in model failover hot-swap", () => {
  test("isRetryableOpenCodeError classifies transient rate/quota/free-limit errors vs non-retryable errors", () => {
    // True cases: error types
    expect(
      isRetryableOpenCodeError(
        {
          sessionId: "ses_1",
          assistantText: "",
          toolUseCount: 0,
          stepFinishCount: 0,
          errorMessages: ["Free usage limit reached"],
          errorTypes: ["provider.free-limit"],
          errorStatuses: [429],
          eventCount: 1,
        },
        "",
        1,
      ),
    ).toBe(true);

    // True cases: HTTP 429, 502, 503, 504, 529 (P3-4 gateway failover resilience)
    for (const status of [429, 502, 503, 504, 529]) {
      expect(
        isRetryableOpenCodeError(
          {
            sessionId: null,
            assistantText: "",
            toolUseCount: 0,
            stepFinishCount: 0,
            errorMessages: ["Provider failure"],
            errorTypes: [],
            errorStatuses: [status],
            eventCount: 1,
          },
          "",
          1,
        ),
      ).toBe(true);
    }

    // End-to-end failover verification on HTTP 502 and 504 gateway errors (P3-4)
    for (const gatewayStatus of [502, 504]) {
      const gatewayCalls: CommandRunnerInput[] = [];
      const gatewayPlan = buildDispatchPlan({
        target: "opencode",
        targetWorkspace: tmpdir(),
        toProject: "peer-repo",
        intent: "handoff",
        title: `Gateway ${gatewayStatus} Failover`,
        body: "Verify gateway failover",
        envelope: "[CROSSTALK-V1]\n[/CROSSTALK-V1]",
        hop: 1,
        maxHops: 2,
        model: "provider/primary",
        fallbackModels: ["provider/gateway-backup"],
        dryRun: false,
      });

      const gatewayResult = executeDispatch(gatewayPlan, {
        runner: (input) => {
          gatewayCalls.push(input);
          if (gatewayCalls.length === 1) {
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                type: "error",
                sessionID: `ses_gw_${gatewayStatus}`,
                error: {
                  type: "provider.gateway",
                  status: gatewayStatus,
                  message: `Upstream HTTP ${gatewayStatus}`,
                },
              }),
              stderr: "",
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              type: "text",
              sessionID: `ses_gw_ok_${gatewayStatus}`,
              part: { text: `Recovered after ${gatewayStatus}` },
            }),
            stderr: "",
          };
        },
      });

      expect(gatewayCalls).toHaveLength(2);
      expect(gatewayResult.exitCode).toBe(0);
      expect(gatewayResult.selectedModel).toBe("provider/gateway-backup");
      expect(gatewayResult.attempts).toHaveLength(2);
      expect(gatewayResult.attempts?.[0]?.retryableError).toBe(true);
    }

    // True cases: message / stderr patterns
    expect(
      isRetryableOpenCodeError(
        {
          sessionId: null,
          assistantText: "",
          toolUseCount: 0,
          stepFinishCount: 0,
          errorMessages: ["RESOURCE_EXHAUSTED: quota exceeded"],
          errorTypes: [],
          errorStatuses: [],
          eventCount: 1,
        },
        "",
        1,
      ),
    ).toBe(true);
    expect(
      isRetryableOpenCodeError(undefined, "Free usage limit reached", 1),
    ).toBe(true);

    // False cases: exit 0 even with error text, 401 Unauthorized, 404 model not found, 400
    expect(
      isRetryableOpenCodeError(
        {
          sessionId: "ses_ok",
          assistantText: "ok",
          toolUseCount: 0,
          stepFinishCount: 1,
          errorMessages: ["Free usage limit reached"],
          errorTypes: ["provider.free-limit"],
          errorStatuses: [429],
          eventCount: 2,
        },
        "429",
        0,
      ),
    ).toBe(false);

    expect(
      isRetryableOpenCodeError(
        {
          sessionId: null,
          assistantText: "",
          toolUseCount: 0,
          stepFinishCount: 0,
          errorMessages: ["401 Unauthorized: invalid API key"],
          errorTypes: ["provider.auth"],
          errorStatuses: [401],
          eventCount: 1,
        },
        "",
        1,
      ),
    ).toBe(false);

    expect(
      isRetryableOpenCodeError(
        {
          sessionId: null,
          assistantText: "",
          toolUseCount: 0,
          stepFinishCount: 0,
          errorMessages: ["404 model not found"],
          errorTypes: ["provider.not-found"],
          errorStatuses: [404],
          eventCount: 1,
        },
        "",
        1,
      ),
    ).toBe(false);
  });

  test("automatically hot-swaps to --fallback-model on provider.free-limit 429 and returns winning session", () => {
    withTempDir((ws) => {
      const calls: CommandRunnerInput[] = [];
      const capture = createCaptureIo();

      const code = runCli(
        [
          "baton",
          "--target",
          "opencode",
          "--to-project",
          "peer-repo",
          "--title",
          "Failover Hot-Swap Check",
          "--summary",
          "Verify automatic hot-swap on free-limit 429",
          "--model",
          "opencode/deepseek-v4.1-flash-free",
          "--fallback-model",
          "tokenharbor/deepseek-v4.1-flash:free",
          "--fallback-model",
          "opencode/deepseek-v4.1-flash-free",
          "--send",
          "--json",
        ],
        capture.io,
        {
          cwd: ws,
          homeDir: SYNTHETIC_HOME_DIR,
          env: {},
          commandRunner: (input) => {
            calls.push(input);
            if (calls.length === 1) {
              return {
                exitCode: 1,
                stdout: JSON.stringify({
                  type: "error",
                  sessionID: "ses_failed_empty_1",
                  error: {
                    type: "provider.free-limit",
                    status: 429,
                    message: "Free usage limit reached for free tier model",
                  },
                }),
                stderr: "",
              };
            }
            return {
              exitCode: 0,
              stdout: [
                JSON.stringify({
                  type: "step_start",
                  sessionID: "ses_hot_swap_winner_2",
                }),
                JSON.stringify({
                  type: "text",
                  sessionID: "ses_hot_swap_winner_2",
                  part: { text: "Completed via fallback provider cleanly." },
                }),
                JSON.stringify({
                  type: "step_finish",
                  sessionID: "ses_hot_swap_winner_2",
                }),
              ].join("\n"),
              stderr: "",
            };
          },
        },
      );

      expect(code).toBe(0);
      expect(capture.getStderr()).toBe("");
      expect(calls).toHaveLength(2);
      expect(calls[0]?.args).toContain("opencode/deepseek-v4.1-flash-free");
      expect(calls[0]?.args).not.toContain("--session");
      expect(calls[1]?.args).toContain("tokenharbor/deepseek-v4.1-flash:free");
      expect(calls[1]?.args).not.toContain("--session");

      const report = JSON.parse(capture.getStdout()) as BatonCommandReport;
      expect(report.ok).toBe(true);
      expect(report.conversationId).toBe("ses_hot_swap_winner_2");
      expect(report.dispatch.selectedModel).toBe(
        "tokenharbor/deepseek-v4.1-flash:free",
      );
      expect(report.dispatch.attempts).toHaveLength(2);
      expect(report.dispatch.attempts?.[0]).toEqual({
        attempt: 1,
        model: "opencode/deepseek-v4.1-flash-free",
        exitCode: 1,
        sessionId: "ses_failed_empty_1",
        retryableError: true,
        errorSummary: "Free usage limit reached for free tier model",
      });
      expect(report.dispatch.attempts?.[1]).toEqual({
        attempt: 2,
        model: "tokenharbor/deepseek-v4.1-flash:free",
        exitCode: 0,
        sessionId: "ses_hot_swap_winner_2",
        retryableError: false,
        errorSummary: null,
      });
      expect(report.dispatch.opencode?.sessionId).toBe("ses_hot_swap_winner_2");
      expect(report.dispatch.opencode?.assistantText).toBe(
        "Completed via fallback provider cleanly.",
      );
      expect(report.dispatch.plan.fallbackModels).toEqual([
        "tokenharbor/deepseek-v4.1-flash:free",
      ]);
    });
  });

  test("stops immediately without calling fallback on non-retryable 401 auth error", () => {
    withTempDir((ws) => {
      const calls: CommandRunnerInput[] = [];
      const capture = createCaptureIo();

      const code = runCli(
        [
          "baton",
          "--target",
          "opencode",
          "--to-project",
          "peer-repo",
          "--summary",
          "Verify non-retryable stops early",
          "--model",
          "provider/primary",
          "--fallback-model",
          "provider/backup",
          "--send",
          "--json",
        ],
        capture.io,
        {
          cwd: ws,
          homeDir: SYNTHETIC_HOME_DIR,
          env: {},
          commandRunner: (input) => {
            calls.push(input);
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                type: "error",
                sessionID: "ses_auth_err",
                error: {
                  type: "provider.auth",
                  status: 401,
                  message: "Invalid API key for provider",
                },
              }),
              stderr: "",
            };
          },
        },
      );

      expect(code).toBe(1);
      expect(calls).toHaveLength(1);

      const report = JSON.parse(capture.getStdout()) as BatonCommandReport;
      expect(report.ok).toBe(false);
      expect(report.dispatch.selectedModel).toBeNull();
      expect(report.dispatch.attempts).toHaveLength(1);
      expect(report.dispatch.attempts?.[0]?.retryableError).toBe(false);
      expect(report.dispatch.opencode?.errorTypes).toEqual(["provider.auth"]);
      expect(report.dispatch.opencode?.errorStatuses).toEqual([401]);
    });
  });

  test("same-session continuation omits --title and preserves --session across hot-swap failover attempts", () => {
    withTempDir((ws) => {
      const calls: CommandRunnerInput[] = [];
      const capture = createCaptureIo();

      const code = runCli(
        [
          "baton",
          "--target",
          "opencode",
          "--to-cid",
          "ses_existing123",
          "--intent",
          "steer",
          "--title",
          "Should Be Omitted On Existing Session",
          "--summary",
          "Continue same OpenCode session with failover",
          "--model",
          "m1",
          "--fallback-model",
          "m2",
          "--send",
          "--json",
        ],
        capture.io,
        {
          cwd: ws,
          homeDir: SYNTHETIC_HOME_DIR,
          env: {},
          commandRunner: (input) => {
            calls.push(input);
            if (calls.length === 1) {
              return {
                exitCode: 1,
                stdout: JSON.stringify({
                  type: "error",
                  sessionID: "ses_existing123",
                  error: {
                    type: "provider.rate-limit",
                    status: 429,
                    message: "Rate limit exceeded",
                  },
                }),
                stderr: "",
              };
            }
            return {
              exitCode: 0,
              stdout: [
                JSON.stringify({
                  type: "text",
                  sessionID: "ses_existing123",
                  part: { text: "Continued exact same session on m2." },
                }),
                JSON.stringify({
                  type: "step_finish",
                  sessionID: "ses_existing123",
                }),
              ].join("\n"),
              stderr: "",
            };
          },
        },
      );

      expect(code).toBe(0);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.args).toEqual([
        "run",
        "--format",
        "json",
        "--model",
        "m1",
        "--session",
        "ses_existing123",
      ]);
      expect(calls[0]?.args).not.toContain("--title");
      expect(calls[1]?.args).toEqual([
        "run",
        "--format",
        "json",
        "--model",
        "m2",
        "--session",
        "ses_existing123",
      ]);
      expect(calls[1]?.args).not.toContain("--title");

      const report = JSON.parse(capture.getStdout()) as BatonCommandReport;
      expect(report.conversationId).toBe("ses_existing123");
      expect(report.dispatch.selectedModel).toBe("m2");
      expect(report.dispatch.attempts).toHaveLength(2);
    });
  });

  test("dry-run with --fallback-model performs zero runner calls and exposes fallbackModels, while >8 fallbacks or dirtyroom fail cleanly", () => {
    withTempDir((ws) => {
      let runnerCalls = 0;
      const dryIo = createCaptureIo();
      const dryCode = runCli(
        [
          "baton",
          "--target",
          "opencode",
          "--to-project",
          "peer-repo",
          "--summary",
          "Dry run with fallback preview",
          "--model",
          "m0",
          "--fallback-model",
          "m1,m2",
          "--fallback-model",
          "m3",
          "--json",
        ],
        dryIo.io,
        {
          cwd: ws,
          homeDir: SYNTHETIC_HOME_DIR,
          env: {},
          commandRunner: () => {
            runnerCalls += 1;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      );

      expect(dryCode).toBe(0);
      expect(runnerCalls).toBe(0);
      const dryReport = JSON.parse(dryIo.getStdout()) as BatonCommandReport;
      expect(dryReport.dispatch.executed).toBe(false);
      expect(dryReport.dispatch.plan.fallbackModels).toEqual(["m1", "m2", "m3"]);

      // Excess fallback models (> 8) rejected with exit 2
      const tooManyIo = createCaptureIo();
      const tooManyCode = runCli(
        [
          "baton",
          "--to-project",
          "peer-repo",
          "--summary",
          "Too many fallbacks",
          "--fallback-model",
          "m1,m2,m3,m4,m5,m6,m7,m8,m9",
        ],
        tooManyIo.io,
        { cwd: ws, homeDir: SYNTHETIC_HOME_DIR, env: {} },
      );
      expect(tooManyCode).toBe(2);
      expect(tooManyIo.getStderr()).toContain("Too many fallback models");

      // Empty CSV fallback rejected with exit 2
      const emptyFallbackIo = createCaptureIo();
      expect(
        runCli(
          [
            "baton",
            "--to-project",
            "peer-repo",
            "--summary",
            "Empty fallback",
            "--fallback-model",
            " , ",
          ],
          emptyFallbackIo.io,
          { cwd: ws, homeDir: SYNTHETIC_HOME_DIR, env: {} },
        ),
      ).toBe(2);

      // Blocked .dirtyroom reference in fallback model rejected with exit 1
      const dirtyFallbackIo = createCaptureIo();
      expect(
        runCli(
          [
            "baton",
            "--to-project",
            "peer-repo",
            "--summary",
            "Dirty fallback",
            "--fallback-model",
            ".dirtyroom/model",
          ],
          dirtyFallbackIo.io,
          { cwd: ws, homeDir: SYNTHETIC_HOME_DIR, env: {} },
        ),
      ).toBe(1);
      expect(dirtyFallbackIo.getStderr()).toContain("blocked reference");
    });
  });
});
