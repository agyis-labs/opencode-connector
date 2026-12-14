import { checkArtifactPath } from "../redaction.ts";
import type {
  CrosstalkBatonBlockedCategory,
  CrosstalkEnvelopeInput,
  CrosstalkGuardReason,
  CrosstalkGuardResult,
  CrosstalkGuardViolation,
  ParsedCrosstalkEnvelope,
} from "../types.ts";

export const CROSSTALK_DEFAULT_MAX_HOPS = 2 as const;
export const CROSSTALK_HARD_MAX_HOPS = 3 as const;

const ENVELOPE_OPEN_MARKER = "[CROSSTALK-V1]";
const ENVELOPE_CLOSE_MARKER = "[/CROSSTALK-V1]";

const RAW_DIRTYROOM_PATTERN =
  /(?:^|[\s"'`(\[{,=:@/\\])\.dirtyroom(?:[/\\]|$|[\s"'`)\]},;<>:.])/i;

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

export function normalizeSingleLine(
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const cleaned = raw.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function normalizeNullableSentinel(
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

export function normalizeListEntries(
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
