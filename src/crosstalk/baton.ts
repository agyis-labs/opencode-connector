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
  checkArtifactPath,
  createEmptyRedactionStats,
  mergeRedactionStats,
  redactText,
} from "../redaction.ts";
import type {
  CrosstalkBatonBlockedCategory,
  CrosstalkBatonLedgerRecord,
  CrosstalkBatonRedactionSummary,
  CrosstalkEnvelopeInput,
  CrosstalkGuardReason,
  CrosstalkGuardResult,
  CrosstalkGuardViolation,
  CrosstalkIntent,
  ParsedCrosstalkEnvelope,
  RedactionOptions,
  RedactionStats,
} from "../types.ts";

export const CROSSTALK_SCHEMA_VERSION = "crosstalk.baton.v1" as const;
export const CROSSTALK_DEFAULT_MAX_HOPS = 2 as const;
export const CROSSTALK_HARD_MAX_HOPS = 3 as const;

const DEFAULT_BRIEF_PREVIEW_MAX_CHARS = 240;
const MAX_SAFE_CID_FILENAME_LENGTH = 128;

const ENVELOPE_OPEN_MARKER = "[CROSSTALK-V1]";
const ENVELOPE_CLOSE_MARKER = "[/CROSSTALK-V1]";

const RAW_DIRTYROOM_PATTERN =
  /(?:^|[\s"'`(\[{,=:@/\\])\.dirtyroom(?:[/\\]|$|[\s"'`)\]},;<>:.])/i;

const BATON_BLOCKED_CATEGORY_ORDER: readonly CrosstalkBatonBlockedCategory[] = [
  "dirtyroom",
  "env_file",
  "pem_file",
  "key_file",
  "secret_file",
];

export interface CrosstalkGuardInput {
  readonly hop?: number | undefined;
  readonly maxHops?: number | undefined;
  readonly fromCid?: string | null | undefined;
  readonly targetCid?: string | null | undefined;
  readonly fromProject?: string | null | undefined;
  readonly toProject?: string | null | undefined;
  readonly lineage?: readonly string[] | undefined;
  readonly projectLineage?: readonly string[] | undefined;
  readonly artifacts?: readonly string[] | undefined;
  readonly title?: string | null | undefined;
  readonly summary?: string | null | undefined;
  readonly task?: string | null | undefined;
  readonly body?: string | null | undefined;
  readonly texts?: readonly (string | null | undefined)[] | undefined;
}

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

export class CrosstalkGuardError extends Error {
  readonly violations: readonly CrosstalkGuardViolation[];
  readonly reasons: readonly CrosstalkGuardReason[];

  constructor(violations: readonly CrosstalkGuardViolation[]) {
    const frozenViolations = Object.freeze([...violations]);
    const uniqueReasons: CrosstalkGuardReason[] = [];
    for (const violation of frozenViolations) {
      if (!uniqueReasons.includes(violation.reason)) {
        uniqueReasons.push(violation.reason);
      }
    }
    const summary = frozenViolations
      .map((v) => `[${v.reason}] ${v.message}`)
      .join("; ");
    super(`Crosstalk guard rejected baton: ${summary}`);
    this.name = "CrosstalkGuardError";
    this.violations = frozenViolations;
    this.reasons = Object.freeze(uniqueReasons);
  }
}

function normalizeSingleLine(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const cleaned = raw.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeNullableSentinel(
  raw: string | null | undefined,
): string | null {
  const cleaned = normalizeSingleLine(raw);
  if (cleaned === null || cleaned.toLowerCase() === "none") {
    return null;
  }
  return cleaned;
}

function normalizeProjectForCycleCheck(
  raw: string | null | undefined,
): string | null {
  const cleaned = normalizeNullableSentinel(raw);
  if (cleaned === null || cleaned.toLowerCase() === "unknown") {
    return null;
  }
  return cleaned.toLowerCase();
}

function normalizeListEntries(
  items: readonly string[] | undefined,
): readonly string[] {
  if (items === undefined || items.length === 0) {
    return [];
  }
  const result: string[] = [];
  for (const item of items) {
    const cleaned = normalizeNullableSentinel(item);
    if (cleaned !== null) {
      result.push(cleaned);
    }
  }
  return result;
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

function classifySensitiveArtifactCategory(
  filePath: string,
): CrosstalkBatonBlockedCategory {
  const normalized = filePath.replace(/\\/g, "/").trim();
  const segments = normalized
    .split("/")
    .filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment.toLowerCase() === ".dirtyroom") {
      return "dirtyroom";
    }
  }
  const baseName = (segments[segments.length - 1] ?? "").toLowerCase();
  if (baseName === ".env" || baseName.startsWith(".env.")) {
    return "env_file";
  }
  if (baseName.endsWith(".pem")) {
    return "pem_file";
  }
  if (baseName.endsWith(".key")) {
    return "key_file";
  }
  return "secret_file";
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

export function formatCrosstalkEnvelope(input: CrosstalkEnvelopeInput): string {
  const hop = input.hop ?? 1;
  const maxHops = input.maxHops ?? CROSSTALK_DEFAULT_MAX_HOPS;
  const fromCid = normalizeNullableSentinel(input.fromCid) ?? "none";
  const fromProject = normalizeNullableSentinel(input.fromProject) ?? "unknown";
  const toProject = normalizeNullableSentinel(input.toProject) ?? "unknown";
  const intent = normalizeNullableSentinel(input.intent) ?? "handoff";
  const roleHint = normalizeNullableSentinel(input.roleHint);
  const groupId = normalizeNullableSentinel(input.groupId) ?? "none";
  const lineageList = normalizeListEntries(input.lineage);
  const projectLineageList = normalizeListEntries(input.projectLineage);
  const artifactList = normalizeListEntries(input.artifacts);

  const openingLine =
    roleHint !== null
      ? `[CROSSTALK-V1] [CROSSTALK-HOP: ${hop}/${maxHops}] [CROSSTALK-ROLE: ${roleHint}]`
      : `[CROSSTALK-V1] [CROSSTALK-HOP: ${hop}/${maxHops}]`;

  const lines: string[] = [
    openingLine,
    `from_cid: ${fromCid}`,
    `from_project: ${fromProject}`,
    `to_project: ${toProject}`,
    `intent: ${intent}`,
    `hop: ${hop}/${maxHops}`,
    `role_hint: ${roleHint ?? "none"}`,
    `group_id: ${groupId}`,
    `lineage: ${lineageList.length > 0 ? lineageList.join(",") : "none"}`,
    `project_lineage: ${projectLineageList.length > 0 ? projectLineageList.join(",") : "none"}`,
    `artifacts: ${artifactList.length > 0 ? artifactList.join(",") : "none"}`,
    "[/CROSSTALK-V1]",
  ];

  const headerBlock = lines.join("\n");
  const trimmedBody = (input.body ?? "").trim();
  if (trimmedBody.length > 0) {
    return `${headerBlock}\n\n${trimmedBody}`;
  }
  return headerBlock;
}

function parseEnvelopeNullable(raw: string | undefined): string | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "none") {
    return null;
  }
  return trimmed;
}

function parseEnvelopeList(raw: string | undefined): readonly string[] {
  const nullable = parseEnvelopeNullable(raw);
  if (nullable === null) {
    return [];
  }
  return nullable
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry.toLowerCase() !== "none");
}

export function parseCrosstalkEnvelope(
  text: string,
): ParsedCrosstalkEnvelope | null {
  const openIdx = text.indexOf(ENVELOPE_OPEN_MARKER);
  if (openIdx === -1) {
    return null;
  }

  const firstNewlineIdx = text.indexOf(
    "\n",
    openIdx + ENVELOPE_OPEN_MARKER.length,
  );
  if (firstNewlineIdx === -1) {
    return null;
  }

  const blockStart = firstNewlineIdx + 1;
  let searchFrom = blockStart;
  let closeStart = -1;
  let closeEnd = -1;

  while (searchFrom < text.length) {
    const candidate = text.indexOf(ENVELOPE_CLOSE_MARKER, searchFrom);
    if (candidate === -1) {
      break;
    }

    const precededByNewline =
      candidate > openIdx && text[candidate - 1] === "\n";
    const afterIdx = candidate + ENVELOPE_CLOSE_MARKER.length;
    const followedByLineEnd =
      afterIdx === text.length ||
      text[afterIdx] === "\n" ||
      text[afterIdx] === "\r";

    if (precededByNewline && followedByLineEnd) {
      closeStart =
        candidate >= 2 && text[candidate - 2] === "\r"
          ? candidate - 2
          : candidate - 1;
      closeEnd = afterIdx;
      break;
    }

    searchFrom = afterIdx;
  }

  if (closeStart === -1 || closeEnd === -1) {
    return null;
  }

  const fieldBlock =
    closeStart > blockStart ? text.slice(blockStart, closeStart) : "";
  const fields = new Map<string, string>();
  for (const line of fieldBlock.split(/\r?\n/)) {
    const colonIndex = line.indexOf(":");
    if (colonIndex === -1) {
      continue;
    }
    const key = line.slice(0, colonIndex).trim().toLowerCase();
    const value = line.slice(colonIndex + 1).trim();
    if (key.length > 0) {
      fields.set(key, value);
    }
  }

  let hop = 1;
  let maxHops: number = CROSSTALK_DEFAULT_MAX_HOPS;
  let maxHopsFromRatio = false;

  const rawHop = fields.get("hop");
  if (rawHop !== undefined) {
    const ratioMatch = /^(\d+)\s*\/\s*(\d+)$/.exec(rawHop.trim());
    if (ratioMatch !== null) {
      const parsedHop = Number(ratioMatch[1]);
      const parsedMax = Number(ratioMatch[2]);
      if (Number.isSafeInteger(parsedHop)) {
        hop = parsedHop;
      }
      if (Number.isSafeInteger(parsedMax)) {
        maxHops = parsedMax;
        maxHopsFromRatio = true;
      }
    } else if (/^\d+$/.test(rawHop.trim())) {
      const parsedHop = Number(rawHop.trim());
      if (Number.isSafeInteger(parsedHop)) {
        hop = parsedHop;
      }
    }
  }

  const rawMaxHops = fields.get("max_hops");
  if (
    !maxHopsFromRatio &&
    rawMaxHops !== undefined &&
    /^\d+$/.test(rawMaxHops.trim())
  ) {
    const parsedMax = Number(rawMaxHops.trim());
    if (Number.isSafeInteger(parsedMax)) {
      maxHops = parsedMax;
    }
  }

  const body = text.slice(closeEnd).trim();

  return {
    fromCid: parseEnvelopeNullable(fields.get("from_cid")),
    fromProject: parseEnvelopeNullable(fields.get("from_project")),
    toProject: parseEnvelopeNullable(fields.get("to_project")),
    intent: parseEnvelopeNullable(fields.get("intent")) ?? "handoff",
    hop,
    maxHops,
    roleHint: parseEnvelopeNullable(fields.get("role_hint")),
    groupId: parseEnvelopeNullable(fields.get("group_id")),
    lineage: parseEnvelopeList(fields.get("lineage")),
    projectLineage: parseEnvelopeList(fields.get("project_lineage")),
    artifacts: parseEnvelopeList(fields.get("artifacts")),
    body,
  };
}

export function validateCrosstalkGuards(
  input: CrosstalkGuardInput,
): CrosstalkGuardResult {
  const violations: CrosstalkGuardViolation[] = [];
  const maxHops = input.maxHops ?? CROSSTALK_DEFAULT_MAX_HOPS;
  const hop = input.hop ?? 1;

  // D6 Rule 1: max_hops bounds [1..3]
  if (
    !Number.isInteger(maxHops) ||
    maxHops < 1 ||
    maxHops > CROSSTALK_HARD_MAX_HOPS
  ) {
    violations.push({
      reason: "hop_limit_exceeded",
      message: `max_hops (${String(maxHops)}) must be an integer between 1 and ${CROSSTALK_HARD_MAX_HOPS}.`,
      detail: `max_hops=${String(maxHops)}`,
    });
  }

  // D6 Rule 2: hop bounds [1..max_hops]
  if (!Number.isInteger(hop) || hop < 1 || hop > maxHops) {
    violations.push({
      reason: "hop_limit_exceeded",
      message: `hop (${String(hop)}) exceeds permitted range 1..${String(maxHops)}.`,
      detail: `hop=${String(hop)}/${String(maxHops)}`,
    });
  }

  // D6 Rule 3: self-target rejection
  const fromCid = normalizeNullableSentinel(input.fromCid);
  const targetCid = normalizeNullableSentinel(input.targetCid);
  if (fromCid !== null && targetCid !== null && fromCid === targetCid) {
    violations.push({
      reason: "self_target",
      message:
        "Target conversation ID matches source conversation ID (self-target blocked).",
      detail: "target_cid===from_cid",
    });
  }

  // D6 Rule 4: CID lineage cycle detection
  const normalizedLineage = normalizeListEntries(input.lineage);
  if (targetCid !== null && normalizedLineage.includes(targetCid)) {
    violations.push({
      reason: "cycle_detected",
      message:
        "Target conversation ID already exists in crosstalk lineage (cycle blocked).",
      detail: "lineage_cid_cycle",
    });
  }

  // D6 Rule 5: cross-project bounce-back cycle detection (same-project A -> A allowed)
  const fromNorm = normalizeProjectForCycleCheck(input.fromProject);
  const toNorm = normalizeProjectForCycleCheck(input.toProject);
  const normalizedProjectLineage = normalizeListEntries(
    input.projectLineage,
  ).map((project) => project.toLowerCase());
  if (
    fromNorm !== null &&
    toNorm !== null &&
    fromNorm !== toNorm &&
    normalizedProjectLineage.includes(toNorm)
  ) {
    violations.push({
      reason: "cycle_detected",
      message: `Cross-project bounce-back cycle detected for target project "${toNorm}".`,
      detail: `project_cycle:${toNorm}`,
    });
  }

  // D6 Rule 6: artifact path quarantine (.dirtyroom/ & sensitive credential files)
  for (const rawArtifact of input.artifacts ?? []) {
    const trimmed = rawArtifact.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const check = checkArtifactPath(trimmed, { failOnBlocked: false });
    if (!check.allowed) {
      if (check.blockedCategory === "dirtyroom_leakage") {
        violations.push({
          reason: "dirtyroom_leakage",
          message:
            "Outbound artifact path references quarantined .dirtyroom/ directory.",
          detail: "dirtyroom",
        });
      } else {
        const category = classifySensitiveArtifactCategory(trimmed);
        violations.push({
          reason: "sensitive_artifact_blocked",
          message: `Outbound artifact path references blocked sensitive file (${category}).`,
          detail: category,
        });
      }
    }
  }

  // D6 Rule 7: raw text/body/title/summary/task check for .dirtyroom reference
  const namedTexts: readonly (readonly [string, string | null | undefined])[] =
    [
      ["title", input.title],
      ["summary", input.summary],
      ["task", input.task],
      ["body", input.body],
      ...(input.texts ?? []).map(
        (text, index): readonly [string, string | null | undefined] => [
          `texts[${index}]`,
          text,
        ],
      ),
    ];

  for (const [fieldName, textValue] of namedTexts) {
    if (typeof textValue !== "string" || textValue.length === 0) {
      continue;
    }
    if (RAW_DIRTYROOM_PATTERN.test(textValue)) {
      violations.push({
        reason: "dirtyroom_leakage",
        message: `Outbound field "${fieldName}" contains a quarantined .dirtyroom reference.`,
        detail: fieldName,
      });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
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
