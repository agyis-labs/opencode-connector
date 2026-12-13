import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OpenCodeRepository } from "../src/opencode/repository.ts";
import {
  streamSummarySegments,
  summarizeSession,
} from "../src/opencode/summarize.ts";
import { RedactionError } from "../src/redaction.ts";
import { openReadOnlyDatabaseSync } from "../src/sqlite/adapter.ts";
import type { OpenCodeSessionDetail } from "../src/types.ts";
import {
  SYNTHETIC_HOME_DIR,
  SYNTHETIC_WORKSPACE_DIR,
  createLegacySessionDb,
  createSyntheticV251Db,
  type SyntheticDbFixture,
} from "./helpers/synthetic-db.ts";

let tempRoot = "";
let v251Fixture: SyntheticDbFixture;
let legacyFixture: { readonly dbPath: string; readonly sessionId: string };

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "agyis-occ-summarize-test-"));
  v251Fixture = createSyntheticV251Db(tempRoot);
  legacyFixture = createLegacySessionDb(tempRoot);
});

afterAll(() => {
  if (tempRoot.length > 0) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe("compaction-segmented session summarizer", () => {
  test("splits strictly on compaction messages, computes keepID windows, avoids token double-counting, and redacts secrets & .dirtyroom", () => {
    const db = openReadOnlyDatabaseSync(v251Fixture.dbPath);
    try {
      const repo = new OpenCodeRepository(db);
      const detail = repo.inspectSession(v251Fixture.activeSessionId);
      expect(detail).not.toBeNull();
      if (detail === null) {
        return;
      }

      // Verify streaming generator yields 3 segments (2 compacted + 1 active tail)
      const streamed = [
        ...streamSummarySegments(detail, {
          redaction: {
            homeDir: SYNTHETIC_HOME_DIR,
            workspaceDir: SYNTHETIC_WORKSPACE_DIR,
          },
        }),
      ];
      expect(streamed).toHaveLength(3);

      const report = summarizeSession(detail, {
        redaction: {
          homeDir: SYNTHETIC_HOME_DIR,
          workspaceDir: SYNTHETIC_WORKSPACE_DIR,
        },
      });

      expect(report.sessionId).toBe(v251Fixture.activeSessionId);
      expect(report.totalMessages).toBe(9);
      expect(report.totalCompactions).toBe(2);
      expect(report.totalToolCalls).toBe(4);
      expect(report.totalToolErrors).toBe(1);
      expect(report.segments).toHaveLength(3);

      // Segment 0: seq 5..20 closed by msg_04 (keepID = msg_02 @ seq 10)
      const seg0 = report.segments[0];
      expect(seg0).toBeDefined();
      expect(seg0?.isActiveTail).toBe(false);
      expect(seg0?.startSeq).toBe(5);
      expect(seg0?.endSeq).toBe(20);
      expect(seg0?.messageCount).toBe(4);
      expect(seg0?.userPromptCount).toBe(1);
      expect(seg0?.assistantTurnCount).toBe(1);
      expect(seg0?.toolCallCount).toBe(1);
      expect(seg0?.toolErrorCount).toBe(0);
      expect(seg0?.topTools).toEqual([{ name: "read", count: 1 }]);
      expect(seg0?.keepMessageId).toBe("msg_02");
      expect(seg0?.keepSeq).toBe(10);
      expect(seg0?.preKeepCount).toBe(1);
      expect(seg0?.retainedWindowCount).toBe(2);
      expect(seg0?.compactionReason).toBe("auto");
      expect(seg0?.compactionStatus).toBe("completed");
      expect(seg0?.compactionSummary).toBe(
        "Compacted initial inspection of <workspace>/src",
      );
      expect(seg0?.userPrompts[0]).toContain("[BLOCKED:dirtyroom_leakage]");
      expect(seg0?.userPrompts[0]).toContain("[BLOCKED:secret_file]");
      expect(seg0?.assistantHighlights[0]).toBe(
        "Reviewed <workspace>/src/index.ts cleanly.",
      );

      // Segment 1: seq 25..40 closed by msg_08 (keepID = msg_06 @ seq 30)
      const seg1 = report.segments[1];
      expect(seg1?.isActiveTail).toBe(false);
      expect(seg1?.startSeq).toBe(25);
      expect(seg1?.endSeq).toBe(40);
      expect(seg1?.messageCount).toBe(4);
      expect(seg1?.userPromptCount).toBe(1);
      expect(seg1?.assistantTurnCount).toBe(1);
      expect(seg1?.toolCallCount).toBe(3);
      expect(seg1?.toolErrorCount).toBe(1);
      // Equal counts (1 each) must tie-break alphabetically: bash, edit, grep
      expect(seg1?.topTools).toEqual([
        { name: "bash", count: 1 },
        { name: "edit", count: 1 },
        { name: "grep", count: 1 },
      ]);
      expect(seg1?.keepMessageId).toBe("msg_06");
      expect(seg1?.keepSeq).toBe(30);
      expect(seg1?.preKeepCount).toBe(1);
      expect(seg1?.retainedWindowCount).toBe(2);
      expect(seg1?.compactionReason).toBe("manual");
      expect(seg1?.userPrompts[0]).not.toContain("FakeBearerTokenValue1234567890");
      expect(seg1?.userPrompts[0]).toContain("[REDACTED:AUTH]");

      // Segment 2: trailing active segment (seq 45 idle)
      const seg2 = report.segments[2];
      expect(seg2?.isActiveTail).toBe(true);
      expect(seg2?.startSeq).toBe(45);
      expect(seg2?.endSeq).toBe(45);
      expect(seg2?.messageCount).toBe(1);
      expect(seg2?.compactionSummary).toBeNull();
      expect(seg2?.keepMessageId).toBeNull();
      expect(seg2?.keepSeq).toBeNull();
      expect(seg2?.preKeepCount).toBeNull();
      expect(seg2?.retainedWindowCount).toBeNull();

      // Token accounting: zero double counting!
      expect(report.sessionTotals).toEqual({
        input: 12000,
        output: 3400,
        reasoning: 900,
        cacheRead: 5000,
        cacheWrite: 1200,
        cost: 0.185,
      });
      expect(report.assistantTokens).toEqual({
        input: 9500,
        output: 2800,
        reasoning: 900,
        cacheRead: 4000,
        cacheWrite: 1000,
        cost: 0.155,
      });
      expect(report.compactionOverheadTokens).toEqual({
        input: 2500,
        output: 600,
        reasoning: 0,
        cacheRead: 1000,
        cacheWrite: 200,
        cost: 0.03,
      });
      expect(report.unattributedUsageDelta).toEqual({
        input: 0,
        output: 0,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
      });

      // Redaction guarantees across entire JSON payload
      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain(SYNTHETIC_HOME_DIR);
      expect(serialized).not.toContain(SYNTHETIC_WORKSPACE_DIR);
      expect(serialized).not.toContain("sk-proj-TestFixtureSecretToken1234567890");
      expect(serialized).not.toContain("FakeBearerTokenValue1234567890");
      expect(report.redaction.secretsRedacted).toBeGreaterThanOrEqual(2);
      expect(report.redaction.dirtyroomDetected).toBe(true);
      expect(report.redaction.blockedCategories).toEqual([
        "dirtyroom_leakage",
        "secret_file",
      ]);
    } finally {
      db.close();
    }
  });

  test("captures positive unattributedUsageDelta for background title/generate usage and never splits on timeCompacting", () => {
    const db = openReadOnlyDatabaseSync(v251Fixture.dbPath);
    try {
      const repo = new OpenCodeRepository(db);
      const base = repo.inspectSession(v251Fixture.activeSessionId);
      expect(base).not.toBeNull();
      if (base === null) {
        return;
      }

      // Remove compaction messages while setting non-null timeCompacting to verify we NEVER split on timeCompacting
      const noCompactionDetail: OpenCodeSessionDetail = {
        ...base,
        session: {
          ...base.session,
          timeCompacting: 1770000199999,
          cost: 0.2,
          tokens: {
            input: 10300,
            output: 2950,
            reasoning: 900,
            cacheRead: 4000,
            cacheWrite: 1000,
          },
        },
        messages: base.messages.filter((m) => m.normalizedType !== "compaction"),
      };

      const report = summarizeSession(noCompactionDetail, {
        redaction: {
          homeDir: SYNTHETIC_HOME_DIR,
          workspaceDir: SYNTHETIC_WORKSPACE_DIR,
        },
      });

      expect(report.totalCompactions).toBe(0);
      expect(report.segments).toHaveLength(1);
      expect(report.segments[0]?.isActiveTail).toBe(true);
      expect(report.segments[0]?.compactionSummary).toBeNull();

      // Background usage = sessionTotals - (assistantTokens + compactionOverheadTokens)
      expect(report.unattributedUsageDelta).toEqual({
        input: 800,
        output: 150,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0.045,
      });
    } finally {
      db.close();
    }
  });

  test("returns unattributedUsageDelta = null when sessionTotals are unavailable (legacy schema)", () => {
    const db = openReadOnlyDatabaseSync(legacyFixture.dbPath);
    try {
      const repo = new OpenCodeRepository(db);
      const detail = repo.inspectSession(legacyFixture.sessionId);
      expect(detail).not.toBeNull();
      if (detail === null) {
        return;
      }

      const report = summarizeSession(detail);
      expect(report.unattributedUsageDelta).toBeNull();
      expect(report.assistantTokens.input).toBe(300);
      expect(report.assistantTokens.output).toBe(100);
      expect(report.assistantTokens.cost).toBe(0.03);
      expect(report.segments).toHaveLength(1);
      expect(report.segments[0]?.isActiveTail).toBe(true);
    } finally {
      db.close();
    }
  });

  test("supports fail-closed failOnBlocked redaction on compaction summaries and user prompts", () => {
    const db = openReadOnlyDatabaseSync(v251Fixture.dbPath);
    try {
      const repo = new OpenCodeRepository(db);
      const detail = repo.inspectSession(v251Fixture.activeSessionId);
      expect(detail).not.toBeNull();
      if (detail === null) {
        return;
      }

      expect(() =>
        summarizeSession(detail, {
          redaction: {
            homeDir: SYNTHETIC_HOME_DIR,
            workspaceDir: SYNTHETIC_WORKSPACE_DIR,
            failOnBlocked: true,
          },
        }),
      ).toThrow(RedactionError);
    } finally {
      db.close();
    }
  });
});
