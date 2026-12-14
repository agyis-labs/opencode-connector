import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import {
  createEmptyRedactionStats,
  mergeRedactionStats,
  redactText,
} from "../redaction.ts";
import type {
  CrosstalkBatonBlockedCategory,
  CrosstalkBatonLedgerRecord,
  CrosstalkBatonRedactionSummary,
  CrosstalkGuardViolation,
  CrosstalkIntent,
  RedactionOptions,
  RedactionStats,
} from "../types.ts";
import {
  CROSSTALK_DEFAULT_MAX_HOPS,
  CROSSTALK_HARD_MAX_HOPS,
  CrosstalkGuardError,
  formatCrosstalkEnvelope,
  normalizeListEntries,
  normalizeNullableSentinel,
  normalizeSingleLine,
  parseCrosstalkEnvelope,
  validateCrosstalkGuards,
  type CrosstalkGuardInput,
} from "./envelope.ts";

export {
  CROSSTALK_DEFAULT_MAX_HOPS,
  CROSSTALK_HARD_MAX_HOPS,
  CrosstalkGuardError,
  formatCrosstalkEnvelope,
  parseCrosstalkEnvelope,
  validateCrosstalkGuards,
  type CrosstalkGuardInput,
};

export const CROSSTALK_SCHEMA_VERSION = "crosstalk.baton.v1" as const;

const DEFAULT_BRIEF_PREVIEW_MAX_CHARS = 240;
const MAX_SAFE_CID_FILENAME_LENGTH = 128;

const BATON_BLOCKED_CATEGORY_ORDER: readonly CrosstalkBatonBlockedCategory[] = [
  "dirtyroom",
  "env_file",
  "pem_file",
  "key_file",
  "secret_file",
];

export interface BuildCrosstalkBatonOptions {
  readonly conversationId?: string | undefined;
  readonly toCid?: string | null | undefined;
  readonly fromCid?: string | null | undefined;
  readonly fromProject?: string | null | undefined;
  readonly toProject?: string | null | undefined;
  readonly toProjectId?: string | null | undefined;
  readonly targetWorkspace?: string | null | undefined;
  readonly intent?: CrosstalkIntent | undefined;
  readonly hop?: number | undefined;
  readonly maxHops?: number | undefined;
  readonly roleHint?: string | null | undefined;
  readonly groupId?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly summary?: string | null | undefined;
  readonly task?: string | null | undefined;
  readonly body?: string | null | undefined;
  readonly lineage?: readonly string[] | undefined;
  readonly projectLineage?: readonly string[] | undefined;
  readonly artifacts?: readonly string[] | undefined;
  readonly redaction?: RedactionOptions | undefined;
  readonly baseRedactionStats?: RedactionStats | undefined;
  readonly now?: Date | number | undefined;
}

export interface BuiltCrosstalkBaton {
  readonly conversationId: string;
  readonly title: string;
  readonly body: string;
  readonly envelope: string;
  readonly redaction: CrosstalkBatonRedactionSummary;
  readonly inboundRecord: CrosstalkBatonLedgerRecord;
  readonly outboundRecord: CrosstalkBatonLedgerRecord;
}

export interface EnsureGitInfoExcludeResult {
  readonly updated: boolean;
  readonly excludePath: string | null;
}

export interface WriteBatonLedgerOptions {
  readonly writeLatestAlias?: boolean | undefined;
}

export interface WriteBatonLedgerResult {
  readonly filePath: string;
  readonly latestAliasPath: string | null;
  readonly excludeUpdated: boolean;
  readonly excludePath: string | null;
}

function deduplicateStrings(items: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function formatUtcIsoSeconds(now?: Date | number): string {
  const date =
    now instanceof Date
      ? now
      : typeof now === "number"
        ? new Date(now)
        : new Date();
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function sanitizeCidForFilename(cid: string): string {
  const trimmed = cid.trim();
  if (trimmed.length === 0 || trimmed === "." || trimmed === "..") {
    throw new Error(
      "Invalid conversation ID for baton filename: must be a non-empty identifier.",
    );
  }
  const sanitized = trimmed
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, MAX_SAFE_CID_FILENAME_LENGTH);
  if (sanitized.length === 0 || /^\.+$/.test(sanitized)) {
    throw new Error(
      "Invalid conversation ID for baton filename after sanitization.",
    );
  }
  return sanitized;
}

export function toBatonRedactionSummary(
  stats: RedactionStats,
  specificCategories?: readonly CrosstalkBatonBlockedCategory[],
): CrosstalkBatonRedactionSummary {
  const categorySet = new Set<CrosstalkBatonBlockedCategory>();

  if (stats.dirtyroomDetected) {
    categorySet.add("dirtyroom");
  }

  for (const cat of stats.blockedCategories) {
    if (cat === "dirtyroom_leakage") {
      categorySet.add("dirtyroom");
    } else if (cat === "secret_file") {
      categorySet.add("secret_file");
    }
  }

  if (specificCategories !== undefined) {
    for (const specific of specificCategories) {
      categorySet.add(specific);
    }
  }

  const blockedCategories: CrosstalkBatonBlockedCategory[] = [];
  for (const ordered of BATON_BLOCKED_CATEGORY_ORDER) {
    if (categorySet.has(ordered)) {
      blockedCategories.push(ordered);
    }
  }

  return {
    secrets_redacted: stats.secretsRedacted,
    paths_anonymized: stats.pathsAnonymized,
    blocked_refs: stats.blockedRefs,
    blocked_categories: blockedCategories,
    has_blocked_refs: stats.hasBlockedRefs || blockedCategories.length > 0,
    dirtyroom_detected:
      stats.dirtyroomDetected || blockedCategories.includes("dirtyroom"),
    strict: stats.strict,
  };
}

export function buildCrosstalkBaton(
  options: BuildCrosstalkBatonOptions,
): BuiltCrosstalkBaton {
  const hop = options.hop ?? 1;
  const maxHops = options.maxHops ?? CROSSTALK_DEFAULT_MAX_HOPS;
  const intent: CrosstalkIntent = options.intent ?? "handoff";
  const rawFromCid = normalizeNullableSentinel(options.fromCid);
  const rawConversationId = normalizeNullableSentinel(options.conversationId);
  const rawExplicitToCid = normalizeNullableSentinel(options.toCid);
  const effectiveTargetCid = rawConversationId ?? rawExplicitToCid;
  const rawFromProject =
    normalizeNullableSentinel(options.fromProject) ?? "unknown";
  const rawToProject =
    normalizeNullableSentinel(options.toProject) ?? "unknown";
  const rawToProjectId = normalizeNullableSentinel(options.toProjectId);
  const rawRoleHint = normalizeNullableSentinel(options.roleHint);
  const rawGroupId = normalizeNullableSentinel(options.groupId);
  const rawLineage = normalizeListEntries(options.lineage);
  const rawProjectLineage = normalizeListEntries(options.projectLineage);

  const headerTextsForGuard: readonly (string | null | undefined)[] = [
    rawFromCid,
    rawConversationId,
    rawExplicitToCid,
    rawFromProject,
    rawToProject,
    rawToProjectId,
    rawRoleHint,
    rawGroupId,
    ...rawLineage,
    ...rawProjectLineage,
  ];

  // Step 1: Validate D6 guards FIRST (fail closed), covering both conversationId and toCid.
  const guardResult = validateCrosstalkGuards({
    hop,
    maxHops,
    fromCid: rawFromCid,
    targetCid: effectiveTargetCid,
    fromProject: rawFromProject,
    toProject: rawToProject,
    lineage: rawLineage,
    projectLineage: rawProjectLineage,
    artifacts: options.artifacts,
    title: options.title,
    summary: options.summary,
    task: options.task,
    body: options.body,
    texts: headerTextsForGuard,
  });

  const combinedViolations: CrosstalkGuardViolation[] = [
    ...guardResult.violations,
  ];
  if (
    rawConversationId !== null &&
    rawExplicitToCid !== null &&
    rawConversationId !== rawExplicitToCid
  ) {
    const secondaryTargetCheck = validateCrosstalkGuards({
      hop,
      maxHops,
      fromCid: rawFromCid,
      targetCid: rawExplicitToCid,
      lineage: rawLineage,
    });
    for (const violation of secondaryTargetCheck.violations) {
      if (
        !combinedViolations.some(
          (existing) =>
            existing.reason === violation.reason &&
            existing.detail === violation.detail,
        )
      ) {
        combinedViolations.push(violation);
      }
    }
  }

  if (combinedViolations.length > 0) {
    throw new CrosstalkGuardError(combinedViolations);
  }

  // Step 2: Run fail-closed redaction on all header, text, and artifact fields.
  const redactionOpts: RedactionOptions = {
    ...options.redaction,
    strict: options.redaction?.strict ?? true,
    failOnBlocked: false,
  };

  const payloadStatsList: RedactionStats[] = [];
  const redactField = (raw: string | null | undefined): string => {
    if (raw === null || raw === undefined) {
      return "";
    }
    const res = redactText(raw, redactionOpts);
    payloadStatsList.push(res.stats);
    return res.value.trim();
  };

  const redactNullableHeader = (
    raw: string | null | undefined,
  ): string | null => {
    const normalized = normalizeNullableSentinel(raw);
    if (normalized === null) {
      return null;
    }
    const res = redactText(normalized, redactionOpts);
    payloadStatsList.push(res.stats);
    return normalizeNullableSentinel(res.value);
  };

  const redactHeaderList = (
    items: readonly string[],
  ): readonly string[] => {
    const out: string[] = [];
    for (const item of items) {
      const res = redactText(item, redactionOpts);
      payloadStatsList.push(res.stats);
      const cleaned = normalizeNullableSentinel(res.value);
      if (cleaned !== null) {
        out.push(cleaned);
      }
    }
    return out;
  };

  const fromCid = redactNullableHeader(rawFromCid);
  const redactedConversationId = redactNullableHeader(rawConversationId);
  const redactedExplicitToCid = redactNullableHeader(rawExplicitToCid);
  const fromProject = redactNullableHeader(rawFromProject) ?? "unknown";
  const toProject = redactNullableHeader(rawToProject) ?? "unknown";
  const toProjectId = redactNullableHeader(rawToProjectId);
  const roleHint = redactNullableHeader(rawRoleHint);
  const groupId = redactNullableHeader(rawGroupId);
  const redactedLineageEntries = redactHeaderList(rawLineage);
  const redactedProjectLineageEntries = redactHeaderList(rawProjectLineage);

  const redactedTitleRaw = redactField(options.title);
  const redactedSummary = redactField(options.summary);
  const redactedTask = redactField(options.task);
  const redactedExplicitBody = redactField(options.body);

  const redactedArtifactsList: string[] = [];
  for (const rawArtifact of options.artifacts ?? []) {
    const trimmed = rawArtifact.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const res = redactText(trimmed, redactionOpts);
    payloadStatsList.push(res.stats);
    if (res.value.trim().length > 0) {
      redactedArtifactsList.push(res.value.trim());
    }
  }
  const redactedArtifacts = deduplicateStrings(redactedArtifactsList);

  let redactedTargetWorkspace: string | null = null;
  const rawTargetWorkspace = normalizeSingleLine(options.targetWorkspace);
  if (rawTargetWorkspace !== null) {
    const wsRedacted = redactText(rawTargetWorkspace, redactionOpts);
    payloadStatsList.push(wsRedacted.stats);
    redactedTargetWorkspace = wsRedacted.value;
  }

  const payloadStats =
    payloadStatsList.length === 0
      ? createEmptyRedactionStats(redactionOpts.strict ?? true)
      : mergeRedactionStats(...payloadStatsList);

  // Step 3: Post-redaction fail-closed gate on blocked refs / dirtyroom in direct baton inputs.
  if (payloadStats.dirtyroomDetected || payloadStats.hasBlockedRefs) {
    const postViolations: CrosstalkGuardViolation[] = [];
    if (payloadStats.dirtyroomDetected) {
      postViolations.push({
        reason: "dirtyroom_leakage",
        message:
          "Post-redaction check detected quarantined .dirtyroom reference in outbound baton.",
        detail: "dirtyroom",
      });
    }
    if (payloadStats.blockedCategories.includes("secret_file")) {
      postViolations.push({
        reason: "sensitive_artifact_blocked",
        message:
          "Post-redaction check detected blocked sensitive file reference in outbound baton.",
        detail: "secret_file",
      });
    }
    if (postViolations.length === 0) {
      postViolations.push({
        reason: "sensitive_artifact_blocked",
        message:
          "Post-redaction check detected blocked reference(s) in outbound baton.",
      });
    }
    throw new CrosstalkGuardError(postViolations);
  }

  // Step 4: Compose body and single-line title.
  let body: string;
  if (redactedExplicitBody.length > 0) {
    body = redactedExplicitBody;
  } else if (redactedSummary.length > 0 && redactedTask.length > 0) {
    body = `## Summary\n${redactedSummary}\n\n## Task\n${redactedTask}`;
  } else if (redactedSummary.length > 0) {
    body = `## Summary\n${redactedSummary}`;
  } else if (redactedTask.length > 0) {
    body = `## Task\n${redactedTask}`;
  } else {
    body = "";
  }

  const singleLineTitle = normalizeSingleLine(redactedTitleRaw);
  const title = singleLineTitle ?? `[${intent}] ${toProject}`;

  // Step 5: Deduplicate lineage (ending with from_cid if set) and project_lineage.
  const baseLineage = deduplicateStrings(redactedLineageEntries);
  const lineage: readonly string[] =
    fromCid !== null
      ? [...baseLineage.filter((cid) => cid !== fromCid), fromCid]
      : baseLineage;

  const projectLineageCandidates: string[] = [
    ...redactedProjectLineageEntries,
  ];
  if (fromProject !== "unknown") {
    projectLineageCandidates.push(fromProject);
  }
  if (toProject !== "unknown") {
    projectLineageCandidates.push(toProject);
  }
  const projectLineage = deduplicateStrings(projectLineageCandidates);

  // Step 6: Format envelope.
  const envelope = formatCrosstalkEnvelope({
    fromCid,
    fromProject,
    toProject,
    intent,
    hop,
    maxHops,
    roleHint,
    groupId,
    lineage,
    projectLineage,
    artifacts: redactedArtifacts,
    body,
  });

  // Step 7: Merge any prior hydration redaction stats so audit counts are never dropped.
  const mergedStats =
    options.baseRedactionStats !== undefined
      ? mergeRedactionStats(options.baseRedactionStats, payloadStats)
      : payloadStats;
  const redactionSummary = toBatonRedactionSummary(mergedStats);

  // Step 8: Build inbound and outbound ledger records.
  const conversationId =
    redactedConversationId ?? redactedExplicitToCid ?? crypto.randomUUID();
  const createdAt = formatUtcIsoSeconds(options.now);
  const briefPreview = body.slice(0, DEFAULT_BRIEF_PREVIEW_MAX_CHARS);

  const baseRecord = {
    schema_version: CROSSTALK_SCHEMA_VERSION,
    conversation_id: conversationId,
    from_cid: fromCid,
    from_project: fromProject,
    to_project: toProject,
    to_project_id: toProjectId,
    intent,
    hop,
    max_hops: maxHops,
    role_hint: roleHint,
    group_id: groupId,
    title,
    lineage,
    project_lineage: projectLineage,
    artifacts: redactedArtifacts,
    brief_preview: briefPreview,
    redaction: redactionSummary,
    created_at: createdAt,
    consumed: false,
  } as const;

  const inboundRecord: CrosstalkBatonLedgerRecord = {
    ...baseRecord,
    direction: "inbound",
    kind: "inbound_baton",
    to_cid: conversationId,
    ...(redactedTargetWorkspace !== null
      ? { target_workspace: redactedTargetWorkspace }
      : {}),
    redacted: true,
  };

  const outboundRecord: CrosstalkBatonLedgerRecord = {
    ...baseRecord,
    direction: "outbound",
    kind: "outbound_ledger",
    to_cid: conversationId,
    redacted: true,
  };

  return {
    conversationId,
    title,
    body,
    envelope,
    redaction: redactionSummary,
    inboundRecord,
    outboundRecord,
  };
}

export function withBatonConversationId(
  record: CrosstalkBatonLedgerRecord,
  conversationId: string,
): CrosstalkBatonLedgerRecord {
  const normalized = normalizeNullableSentinel(conversationId);
  if (normalized === null) {
    return record;
  }
  return {
    ...record,
    conversation_id: normalized,
    to_cid: normalized,
  };
}

export function ensureGitInfoExclude(
  workspaceDir: string,
  pattern = ".agents/artifacts/",
): EnsureGitInfoExcludeResult {
  const dotGitPath = join(workspaceDir, ".git");
  if (!existsSync(dotGitPath)) {
    return { updated: false, excludePath: null };
  }

  const stat = lstatSync(dotGitPath);
  let excludePath: string | null = null;

  if (stat.isDirectory()) {
    excludePath = join(dotGitPath, "info", "exclude");
  } else if (stat.isFile()) {
    const pointerText = readFileSync(dotGitPath, "utf8");
    const match = /^gitdir:\s*(.+)$/im.exec(pointerText);
    const rawGitDir = match?.[1]?.trim();
    if (rawGitDir === undefined || rawGitDir.length === 0) {
      return { updated: false, excludePath: null };
    }
    const resolvedGitDir = isAbsolute(rawGitDir)
      ? rawGitDir
      : resolve(workspaceDir, rawGitDir);

    const commonDirFile = join(resolvedGitDir, "commondir");
    if (existsSync(commonDirFile) && lstatSync(commonDirFile).isFile()) {
      const rawCommonDir = readFileSync(commonDirFile, "utf8").trim();
      if (rawCommonDir.length > 0) {
        const resolvedCommonDir = isAbsolute(rawCommonDir)
          ? rawCommonDir
          : resolve(resolvedGitDir, rawCommonDir);
        excludePath = join(resolvedCommonDir, "info", "exclude");
      }
    }

    if (excludePath === null) {
      excludePath = join(resolvedGitDir, "info", "exclude");
    }
  } else {
    return { updated: false, excludePath: null };
  }

  const normalizedPattern = pattern.trim();
  if (normalizedPattern.length === 0) {
    return { updated: false, excludePath };
  }

  mkdirSync(dirname(excludePath), { recursive: true });

  const existing = existsSync(excludePath)
    ? readFileSync(excludePath, "utf8")
    : "";
  const alreadyPresent = existing
    .split(/\r?\n/)
    .some((line) => line.trim() === normalizedPattern);

  if (alreadyPresent) {
    return { updated: false, excludePath };
  }

  const prefix =
    existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  appendFileSync(excludePath, `${prefix}${normalizedPattern}\n`, "utf8");
  return { updated: true, excludePath };
}

function atomicWriteJsonFile(
  dir: string,
  filename: string,
  payload: unknown,
): string {
  const targetPath = join(dir, filename);
  const tmpFilename = `${filename}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
  const tmpPath = join(dir, tmpFilename);
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;

  try {
    writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, targetPath);
    return targetPath;
  } catch (error) {
    if (existsSync(tmpPath)) {
      rmSync(tmpPath, { force: true });
    }
    throw error;
  }
}

export function writeBatonLedgerAtomic(
  workspaceDir: string,
  record: CrosstalkBatonLedgerRecord,
  options?: WriteBatonLedgerOptions,
): WriteBatonLedgerResult {
  const safeCid = sanitizeCidForFilename(record.conversation_id);
  const crosstalkDir = join(workspaceDir, ".agents", "artifacts", "crosstalk");
  mkdirSync(crosstalkDir, { recursive: true });

  const excludeResult = ensureGitInfoExclude(workspaceDir);
  const filename = `${record.direction}_${safeCid}.json`;
  const filePath = atomicWriteJsonFile(crosstalkDir, filename, record);

  let latestAliasPath: string | null = null;
  if (options?.writeLatestAlias === true && record.direction === "inbound") {
    latestAliasPath = atomicWriteJsonFile(
      crosstalkDir,
      "inbound_latest.json",
      record,
    );
  }

  return {
    filePath,
    latestAliasPath,
    excludeUpdated: excludeResult.updated,
    excludePath: excludeResult.excludePath,
  };
}
