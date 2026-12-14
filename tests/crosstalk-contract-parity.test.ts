import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CROSSTALK_DEFAULT_MAX_HOPS,
  CROSSTALK_HARD_MAX_HOPS,
  CROSSTALK_SCHEMA_VERSION,
  CrosstalkGuardError,
  buildCrosstalkBaton,
  formatCrosstalkEnvelope,
  parseCrosstalkEnvelope,
  toBatonRedactionSummary,
  validateCrosstalkGuards,
  writeBatonLedgerAtomic,
} from "../src/crosstalk/baton.ts";
import type { CrosstalkBatonLedgerRecord } from "../src/types.ts";

const SYNTHETIC_HOME = "/home/example";
const SYNTHETIC_WORKSPACE = "/home/example/work/parity-repo";

function withTempWorkspace(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "agyis-occ-parity-fixture-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("crosstalk.baton.v1 cross-contract parity fixtures (zero agyis-harness coupling)", () => {
  test("canonical [CROSSTALK-V1] prompt envelope serialization & round-trip parsing match docs/architecture.md §3.1", () => {
    const envelope = formatCrosstalkEnvelope({
      fromCid: "ses_source_100",
      fromProject: "opencode-connector",
      toProject: "target-service",
      intent: "handoff",
      hop: 1,
      maxHops: 2,
      roleHint: "coordinator",
      groupId: "grp_contract_01",
      lineage: ["cid_root_00", "ses_source_100"],
      projectLineage: ["opencode-connector", "target-service"],
      artifacts: ["docs/architecture.md", "src/crosstalk/baton.ts"],
      body: "## Summary\nVerify cross-platform baton contract.\n\n## Task\nConfirm inbound ledger schema.",
    });

    const lines = envelope.split("\n");
    expect(lines.slice(0, 12)).toEqual([
      "[CROSSTALK-V1] [CROSSTALK-HOP: 1/2] [CROSSTALK-ROLE: coordinator]",
      "from_cid: ses_source_100",
      "from_project: opencode-connector",
      "to_project: target-service",
      "intent: handoff",
      "hop: 1/2",
      "role_hint: coordinator",
      "group_id: grp_contract_01",
      "lineage: cid_root_00,ses_source_100",
      "project_lineage: opencode-connector,target-service",
      "artifacts: docs/architecture.md,src/crosstalk/baton.ts",
      "[/CROSSTALK-V1]",
    ]);
    expect(lines[12]).toBe("");
    expect(lines[13]).toBe("## Summary");

    const parsed = parseCrosstalkEnvelope(envelope);
    expect(parsed).toEqual({
      fromCid: "ses_source_100",
      fromProject: "opencode-connector",
      toProject: "target-service",
      intent: "handoff",
      hop: 1,
      maxHops: 2,
      roleHint: "coordinator",
      groupId: "grp_contract_01",
      lineage: ["cid_root_00", "ses_source_100"],
      projectLineage: ["opencode-connector", "target-service"],
      artifacts: ["docs/architecture.md", "src/crosstalk/baton.ts"],
      body: "## Summary\nVerify cross-platform baton contract.\n\n## Task\nConfirm inbound ledger schema.",
    });

    // CRLF interoperability for cross-OS handoffs (header fields parse identically while body line endings are preserved)
    const crlfEnvelope = envelope.replace(/\n/g, "\r\n");
    const parsedCrlf = parseCrosstalkEnvelope(crlfEnvelope);
    expect(parsedCrlf).toEqual(
      parsed !== null
        ? { ...parsed, body: parsed.body.replace(/\n/g, "\r\n") }
        : null,
    );
  });

  test("none sentinels, inline header markers ([CROSSTALK-HOP], [CROSSTALK-ROLE]), and [AGYIS-ROLE] body markers", () => {
    // Emits [CROSSTALK-HOP: 2/3] [CROSSTALK-ROLE: reviewer] on header line and preserves [AGYIS-ROLE: builder] in body
    const withMarkers = formatCrosstalkEnvelope({
      hop: 2,
      maxHops: 3,
      roleHint: "reviewer",
      fromProject: "repo-a",
      toProject: "repo-b",
      body: "[AGYIS-ROLE: builder]\nExecute surgical implementation checklist.",
    });

    const headerLine = withMarkers.split("\n")[0];
    expect(headerLine).toBe(
      "[CROSSTALK-V1] [CROSSTALK-HOP: 2/3] [CROSSTALK-ROLE: reviewer]",
    );
    expect(withMarkers).toContain("from_cid: none");
    expect(withMarkers).toContain("group_id: none");
    expect(withMarkers).toContain("lineage: none");
    expect(withMarkers).toContain("project_lineage: none");
    expect(withMarkers).toContain("artifacts: none");

    const parsed = parseCrosstalkEnvelope(withMarkers);
    expect(parsed?.hop).toBe(2);
    expect(parsed?.maxHops).toBe(3);
    expect(parsed?.roleHint).toBe("reviewer");
    expect(parsed?.fromCid).toBeNull();
    expect(parsed?.groupId).toBeNull();
    expect(parsed?.lineage).toEqual([]);
    expect(parsed?.projectLineage).toEqual([]);
    expect(parsed?.artifacts).toEqual([]);
    expect(parsed?.body).toBe(
      "[AGYIS-ROLE: builder]\nExecute surgical implementation checklist.",
    );

    // Structured-envelope parser does not false-positive on bare inline-only markers without [CROSSTALK-V1] block
    expect(parseCrosstalkEnvelope("[CROSSTALK-HOP: 2/3]")).toBeNull();
    expect(parseCrosstalkEnvelope("[CROSSTALK-ROLE: reviewer]")).toBeNull();
    expect(parseCrosstalkEnvelope("[AGYIS-ROLE: builder]")).toBeNull();
  });

  test("role hint sentinel normalization and alias round-trip (agyis_reviewer, agyis-builder, coordinator, none, null)", () => {
    for (const emptyRole of [null, undefined, "", "   ", "none", "NONE"]) {
      const env = formatCrosstalkEnvelope({
        hop: 1,
        maxHops: 2,
        roleHint: emptyRole,
        fromProject: "repo-a",
        toProject: "repo-b",
      });
      const firstLine = env.split("\n")[0] ?? "";
      expect(firstLine).toBe("[CROSSTALK-V1] [CROSSTALK-HOP: 1/2]");
      expect(firstLine).not.toContain("[CROSSTALK-ROLE:");
      expect(env).toContain("role_hint: none");
      expect(parseCrosstalkEnvelope(env)?.roleHint).toBeNull();

      const built = buildCrosstalkBaton({
        fromProject: "repo-a",
        toProject: "repo-b",
        roleHint: emptyRole,
        summary: "Sentinel role check",
      });
      expect(built.inboundRecord.role_hint).toBeNull();
      expect(built.outboundRecord.role_hint).toBeNull();
    }

    for (const alias of ["agyis_reviewer", "agyis-builder", "coordinator"]) {
      const built = buildCrosstalkBaton({
        fromProject: "repo-a",
        toProject: "repo-b",
        roleHint: `  ${alias}  `,
        summary: `Role alias ${alias} verification`,
      });
      expect(built.inboundRecord.role_hint).toBe(alias);
      expect(built.outboundRecord.role_hint).toBe(alias);
      expect(built.envelope.split("\n")[0]).toBe(
        `[CROSSTALK-V1] [CROSSTALK-HOP: 1/2] [CROSSTALK-ROLE: ${alias}]`,
      );
      expect(parseCrosstalkEnvelope(built.envelope)?.roleHint).toBe(alias);
    }
  });

  test("inbound & outbound crosstalk.baton.v1 ledgers satisfy exact schema, redaction keys, and atomic disk layout", () => {
    const fixedTs = Date.UTC(2026, 11, 13, 18, 0, 0, 0);
    const built = buildCrosstalkBaton({
      conversationId: "cid_parity_target_01",
      fromCid: "ses_parity_src_01",
      fromProject: "opencode-connector",
      toProject: "agyis-harness",
      toProjectId: "proj-uuid-01",
      targetWorkspace: SYNTHETIC_WORKSPACE,
      intent: "handoff",
      hop: 1,
      maxHops: 2,
      roleHint: "coordinator",
      groupId: null,
      title: "[handoff] verify parity contract",
      summary: `Reviewed ${SYNTHETIC_WORKSPACE}/docs/architecture.md with sk-proj-ParityRedactionFixture1234567890`,
      task: "Consume inbound baton cleanly",
      artifacts: [`${SYNTHETIC_WORKSPACE}/docs/architecture.md`],
      redaction: {
        homeDir: SYNTHETIC_HOME,
        workspaceDir: SYNTHETIC_WORKSPACE,
        strict: true,
      },
      now: fixedTs,
    });

    // Inbound contract keys (read_inbound_baton requires direction === "inbound" & kind === "inbound_baton")
    expect(built.inboundRecord.schema_version).toBe(CROSSTALK_SCHEMA_VERSION);
    expect(built.inboundRecord.direction).toBe("inbound");
    expect(built.inboundRecord.kind).toBe("inbound_baton");
    expect(built.inboundRecord.conversation_id).toBe("cid_parity_target_01");
    expect(built.inboundRecord.to_cid).toBe("cid_parity_target_01");
    expect(built.inboundRecord.from_cid).toBe("ses_parity_src_01");
    expect(built.inboundRecord.from_project).toBe("opencode-connector");
    expect(built.inboundRecord.to_project).toBe("agyis-harness");
    expect(built.inboundRecord.to_project_id).toBe("proj-uuid-01");
    expect(built.inboundRecord.target_workspace).toBe("<workspace>");
    expect(built.inboundRecord.intent).toBe("handoff");
    expect(built.inboundRecord.hop).toBe(1);
    expect(built.inboundRecord.max_hops).toBe(2);
    expect(built.inboundRecord.role_hint).toBe("coordinator");
    expect(built.inboundRecord.group_id).toBeNull();
    expect(built.inboundRecord.lineage).toEqual(["ses_parity_src_01"]);
    expect(built.inboundRecord.project_lineage).toEqual([
      "opencode-connector",
      "agyis-harness",
    ]);
    expect(built.inboundRecord.artifacts).toEqual([
      "<workspace>/docs/architecture.md",
    ]);
    expect(built.inboundRecord.consumed).toBe(false);
    expect(built.inboundRecord.redacted).toBe(true);
    expect(built.inboundRecord.created_at).toBe("2026-12-13T18:00:00Z");

    // Exact 7 redaction metadata keys
    expect(Object.keys(built.inboundRecord.redaction).sort()).toEqual([
      "blocked_categories",
      "blocked_refs",
      "dirtyroom_detected",
      "has_blocked_refs",
      "paths_anonymized",
      "secrets_redacted",
      "strict",
    ]);
    expect(built.inboundRecord.redaction.secrets_redacted).toBe(1);
    expect(built.inboundRecord.redaction.paths_anonymized).toBeGreaterThanOrEqual(
      2,
    );
    expect(built.inboundRecord.redaction.strict).toBe(true);

    // Outbound ledger distinction (filtered out by read_inbound_baton)
    expect(built.outboundRecord.schema_version).toBe(CROSSTALK_SCHEMA_VERSION);
    expect(built.outboundRecord.direction).toBe("outbound");
    expect(built.outboundRecord.kind).toBe("outbound_ledger");
    expect(built.outboundRecord.target_workspace).toBeUndefined();
    expect(built.outboundRecord.consumed).toBe(false);
    expect(built.outboundRecord.redacted).toBe(true);

    // Verify RedactionStats -> snake_case summary mapping
    expect(
      toBatonRedactionSummary({
        secretsRedacted: 1,
        pathsAnonymized: 2,
        blockedRefs: 1,
        blockedCategories: ["dirtyroom_leakage"],
        hasBlockedRefs: true,
        dirtyroomDetected: true,
        strict: true,
      }),
    ).toEqual({
      secrets_redacted: 1,
      paths_anonymized: 2,
      blocked_refs: 1,
      blocked_categories: ["dirtyroom"],
      has_blocked_refs: true,
      dirtyroom_detected: true,
      strict: true,
    });

    // Verify atomic disk persistence & .git/info/exclude hygiene
    withTempWorkspace((ws) => {
      mkdirSync(join(ws, ".git", "info"), { recursive: true });
      const inRes = writeBatonLedgerAtomic(ws, built.inboundRecord, {
        writeLatestAlias: true,
      });
      const outRes = writeBatonLedgerAtomic(ws, built.outboundRecord);

      expect(inRes.excludeUpdated).toBe(true);
      expect(outRes.excludeUpdated).toBe(false);
      expect(existsSync(inRes.filePath)).toBe(true);
      expect(existsSync(inRes.latestAliasPath ?? "")).toBe(true);
      expect(existsSync(outRes.filePath)).toBe(true);

      const diskInbound = JSON.parse(
        readFileSync(inRes.filePath, "utf8"),
      ) as CrosstalkBatonLedgerRecord;
      const diskOutbound = JSON.parse(
        readFileSync(outRes.filePath, "utf8"),
      ) as CrosstalkBatonLedgerRecord;
      expect(diskInbound.direction).toBe("inbound");
      expect(diskInbound.kind).toBe("inbound_baton");
      expect(diskOutbound.direction).toBe("outbound");
      expect(diskOutbound.kind).toBe("outbound_ledger");
      expect(readFileSync(inRes.filePath, "utf8")).not.toContain(
        "sk-proj-ParityRedactionFixture1234567890",
      );
    });
  });

  test("complete D6 guard parity matrix (hops, self-target, lineage & project cycles, dirtyroom, sensitive files)", () => {
    expect(CROSSTALK_DEFAULT_MAX_HOPS).toBe(2);
    expect(CROSSTALK_HARD_MAX_HOPS).toBe(3);

    // 1. max_hops > 3 -> hop_limit_exceeded
    const overHardMax = validateCrosstalkGuards({ hop: 1, maxHops: 4 });
    expect(overHardMax.ok).toBe(false);
    expect(overHardMax.violations.map((v) => v.reason)).toContain(
      "hop_limit_exceeded",
    );

    // 2. hop > max_hops -> hop_limit_exceeded
    const overBudget = validateCrosstalkGuards({ hop: 3, maxHops: 2 });
    expect(overBudget.ok).toBe(false);
    expect(overBudget.violations.map((v) => v.reason)).toContain(
      "hop_limit_exceeded",
    );

    // 3. target_cid === from_cid -> self_target
    const selfTarget = validateCrosstalkGuards({
      fromCid: "cid-same",
      targetCid: "cid-same",
    });
    expect(selfTarget.ok).toBe(false);
    expect(selfTarget.violations.map((v) => v.reason)).toContain("self_target");

    // 4. target_cid in lineage -> cycle_detected
    const lineageCycle = validateCrosstalkGuards({
      fromCid: "cid-b",
      targetCid: "cid-a",
      lineage: ["cid-a", "cid-b"],
    });
    expect(lineageCycle.ok).toBe(false);
    expect(lineageCycle.violations.map((v) => v.reason)).toContain(
      "cycle_detected",
    );

    // 5. Cross-project bounce-back A -> B -> A -> cycle_detected
    const bounceBack = validateCrosstalkGuards({
      fromProject: "project-b",
      toProject: "project-a",
      projectLineage: ["project-a", "project-b"],
    });
    expect(bounceBack.ok).toBe(false);
    expect(bounceBack.violations.map((v) => v.reason)).toContain(
      "cycle_detected",
    );

    // 6. Same-project succession A -> A -> ALLOWED
    const sameProjectSuccession = validateCrosstalkGuards({
      fromProject: "project-a",
      toProject: "project-a",
      projectLineage: ["project-a"],
      hop: 2,
      maxHops: 2,
    });
    expect(sameProjectSuccession.ok).toBe(true);
    expect(sameProjectSuccession.violations).toEqual([]);

    // 7. .dirtyroom/ artifact & body text -> dirtyroom_leakage
    const dirtyArtifact = validateCrosstalkGuards({
      artifacts: [".dirtyroom/extracted.bin"],
    });
    expect(dirtyArtifact.ok).toBe(false);
    expect(dirtyArtifact.violations.map((v) => v.reason)).toContain(
      "dirtyroom_leakage",
    );

    const dirtyBody = validateCrosstalkGuards({
      body: "Refer to workspace/.dirtyroom/notes.txt",
    });
    expect(dirtyBody.ok).toBe(false);
    expect(dirtyBody.violations.map((v) => v.reason)).toContain(
      "dirtyroom_leakage",
    );

    // 8. Sensitive credential artifacts -> sensitive_artifact_blocked
    for (const sensitivePath of [
      ".env",
      ".env.local",
      "tls/cert.pem",
      "tls/priv.key",
    ]) {
      const guard = validateCrosstalkGuards({ artifacts: [sensitivePath] });
      expect(guard.ok).toBe(false);
      expect(guard.violations.map((v) => v.reason)).toContain(
        "sensitive_artifact_blocked",
      );

      expect(() =>
        buildCrosstalkBaton({
          fromProject: "repo-a",
          toProject: "repo-b",
          summary: "Should fail closed on sensitive artifact",
          artifacts: [sensitivePath],
        }),
      ).toThrow(CrosstalkGuardError);
    }
  });
});
