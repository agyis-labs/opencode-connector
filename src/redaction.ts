import type {
  ArtifactPathCheck,
  BlockedCategory,
  RedactionOptions,
  RedactionResult,
  RedactionStats,
} from "./types.ts";

const DEFAULT_MAX_DEPTH = 32;

const DIRTYROOM_TEXT_PATTERN =
  /(?:^|(?<=[\s"'`(\[{,=:@]))(?:(?:file:\/\/|[A-Za-z]:)?[^\s"'`(\[{,=;@:]*[/\\])?\.dirtyroom(?:[/\\][^\s"'`)\]},;<>]*)?(?=$|[\s"'`)\]},;<>:]|\.(?=$|\s))/gi;

const SECRET_FILE_TEXT_PATTERN =
  /(?:^|(?<=[\s"'`(\[{,=:@]))(?:(?:file:\/\/|[A-Za-z]:)?[^\s"'`(\[{,=;@:]*[/\\])?(?:\.env(?:\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)?|[\w.-]+\.(?:pem|key)|(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)|auth\.json)(?=$|[\s"'`)\]},;<>:]|\.(?=$|\s))/gi;

const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const AUTH_HEADER_MULTI_QUOTED_PATTERN =
  /\b(Authorization["']?\s*:\s*)(?:"(?!\[REDACTED:|\[BLOCKED:)(?:Digest|AWS4-HMAC-SHA256|OAuth)\s+(?:[^"\\\r\n]|\\.)+"|'(?!\[REDACTED:|\[BLOCKED:)(?:Digest|AWS4-HMAC-SHA256|OAuth)\s+(?:[^'\\\r\n]|\\.)+')/gi;

const AUTH_HEADER_MULTI_UNQUOTED_PATTERN =
  /\b(Authorization["']?\s*:\s*)(?!\[REDACTED:|\[BLOCKED:)(?:Digest|AWS4-HMAC-SHA256|OAuth)\s+(?:(?:[A-Za-z0-9_.-]+\s*=\s*(?:"(?:[^"\\\r\n]|\\.)*"|[^\s,\r\n}{]+)(?:\s*,\s*)?)+|[A-Za-z0-9._~+/=:-]{6,})/gi;

const AUTH_HEADER_PATTERN =
  /\b(Authorization["']?\s*:\s*["']?)(?:Bearer|Basic|Token|ApiKey|HOBA|Mutual|Negotiate)\s+(?!\[REDACTED:|\[BLOCKED:)[A-Za-z0-9._~+/=:-]{6,}/gi;

const URL_USERINFO_PATTERN =
  /\b((?:https?|wss?|ftp|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/)(?!\[REDACTED:|\[BLOCKED:)([^:@/?#\s"'`<>]*):([^@/?#\s"'`<>]+)@/gi;

const STANDALONE_BEARER_PATTERN =
  /\b(Bearer)\s+(?!\[REDACTED:|\[BLOCKED:)[A-Za-z0-9._~+/=-]{16,}/g;

const VENDOR_SECRET_PATTERNS: readonly {
  readonly regex: RegExp;
  readonly replacement: string;
}[] = [
  {
    regex: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED:SECRET]",
  },
  {
    regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED:SECRET]",
  },
  {
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: "[REDACTED:SECRET]",
  },
  {
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED:SECRET]",
  },
  {
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: "[REDACTED:SECRET]",
  },
  {
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED:SECRET]",
  },
  {
    regex: /\b[sr]k_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
    replacement: "[REDACTED:SECRET]",
  },
  {
    regex:
      /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED:JWT]",
  },
];

const NAMED_SECRET_ASSIGNMENT_PATTERN =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]*(?:x-codeium-csrf-token|x-csrf-token|antigravity[_-]?csrf[_-]?token|codeium[_-]?csrf[_-]?token|opencode[_-]?server[_-]?password|opencode[_-]?api[_-]?key|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|secret[_-]?key|client[_-]?secret|service[_-]?token|bearer[_-]?token|csrf[_-]?token|private[_-]?key|server[_-]?password|password|passwd)["']?\s*[:=]\s*)(?:"(?!\[REDACTED:|\[BLOCKED:)((?:[^"\\\r\n]|\\.)+)"|'(?!\[REDACTED:|\[BLOCKED:)((?:[^'\\\r\n]|\\.)+)'|(?!\[REDACTED:|\[BLOCKED:|null\b|undefined\b|true\b|false\b|["'])([^\s"',;}{&]+))/gi;

const GENERIC_HOME_PATTERNS: readonly RegExp[] = [
  /(?:^|(?<=[\s"'`(\[{,=:@])|(?<=file:\/\/\/?))[A-Za-z]:[/\\][Uu]sers[/\\][A-Za-z0-9._~-]+(?=$|[/\\\s"'`)\]},;<>:])/g,
  /(?:^|(?<=[\s"'`(\[{,=:@])|(?<=file:\/\/))\/home\/[A-Za-z0-9._-]+(?=$|[/\\\s"'`)\]},;<>:])/g,
  /(?:^|(?<=[\s"'`(\[{,=:@])|(?<=file:\/\/))\/Users\/[A-Za-z0-9._-]+(?=$|[/\\\s"'`)\]},;<>:])/g,
];

const MACOS_FIRMLINK_PREFIXES: readonly string[] = [
  "/var/",
  "/tmp/",
  "/etc/",
];

const SENSITIVE_KEY_EXACT: ReadonlySet<string> = new Set([
  "token",
  "authorization",
  "cookie",
  "setcookie",
]);

const SENSITIVE_KEY_SUFFIXES: readonly string[] = [
  "password",
  "passwd",
  "secret",
  "apikey",
  "accesstoken",
  "refreshtoken",
  "authtoken",
  "idtoken",
  "csrftoken",
  "privatekey",
  "bearertoken",
  "servicetoken",
  "clientsecret",
  "secretkey",
  "token",
];

export class RedactionError extends Error {
  readonly code: string;
  readonly blockedCategories: readonly BlockedCategory[];

  constructor(
    code: string,
    message: string,
    blockedCategories: readonly BlockedCategory[] = [],
  ) {
    super(message);
    this.name = "RedactionError";
    this.code = code;
    this.blockedCategories = Object.freeze([...blockedCategories]);
  }
}

export function createEmptyRedactionStats(strict = true): RedactionStats {
  return {
    secretsRedacted: 0,
    pathsAnonymized: 0,
    blockedRefs: 0,
    blockedCategories: [],
    hasBlockedRefs: false,
    dirtyroomDetected: false,
    strict,
  };
}

export function mergeRedactionStats(
  ...items: readonly RedactionStats[]
): RedactionStats {
  if (items.length === 0) {
    return createEmptyRedactionStats(true);
  }

  let secretsRedacted = 0;
  let pathsAnonymized = 0;
  let blockedRefs = 0;
  let dirtyroomDetected = false;
  let strict = true;
  const categories = new Set<BlockedCategory>();

  for (const item of items) {
    secretsRedacted += item.secretsRedacted;
    pathsAnonymized += item.pathsAnonymized;
    blockedRefs += item.blockedRefs;
    if (item.dirtyroomDetected) {
      dirtyroomDetected = true;
    }
    if (!item.strict) {
      strict = false;
    }
    for (const category of item.blockedCategories) {
      categories.add(category);
    }
  }

  const orderedCategories: BlockedCategory[] = [];
  if (categories.has("dirtyroom_leakage")) {
    orderedCategories.push("dirtyroom_leakage");
  }
  if (categories.has("secret_file")) {
    orderedCategories.push("secret_file");
  }

  return {
    secretsRedacted,
    pathsAnonymized,
    blockedRefs,
    blockedCategories: orderedCategories,
    hasBlockedRefs: blockedRefs > 0 || orderedCategories.length > 0,
    dirtyroomDetected:
      dirtyroomDetected || categories.has("dirtyroom_leakage"),
    strict,
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripTrailingSeparators(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length <= 1) {
    return trimmed;
  }
  if (/^[A-Za-z]:[/\\]?$/.test(trimmed)) {
    return trimmed.slice(0, 2);
  }
  return trimmed.replace(/[/\\]+$/, "");
}

function buildPathPrefixVariants(rawPath: string): readonly string[] {
  const base = stripTrailingSeparators(rawPath);
  if (base.length === 0 || base === "/" || base === "\\") {
    return [];
  }
  const variants = new Set<string>([base]);
  if (base.includes("\\")) {
    variants.add(base.replace(/\\/g, "/"));
  } else if (/^[A-Za-z]:\//.test(base)) {
    variants.add(base.replace(/\//g, "\\"));
  }

  // Mirror macOS firmlink prefixes (/var, /tmp, /etc <-> /private/...) with zero FS I/O.
  for (const candidate of [...variants]) {
    if (
      candidate === "/var" ||
      candidate === "/tmp" ||
      candidate === "/etc"
    ) {
      variants.add(`/private${candidate}`);
    } else if (
      candidate === "/private/var" ||
      candidate === "/private/tmp" ||
      candidate === "/private/etc"
    ) {
      variants.add(candidate.slice("/private".length));
    } else {
      for (const prefix of MACOS_FIRMLINK_PREFIXES) {
        if (candidate.startsWith(prefix)) {
          variants.add(`/private${candidate}`);
        } else if (candidate.startsWith(`/private${prefix}`)) {
          variants.add(candidate.slice("/private".length));
        }
      }
    }
  }

  return [...variants].sort((a, b) => b.length - a.length);
}

function replacePathPrefix(
  input: string,
  prefix: string,
  replacement: string,
): { readonly output: string; readonly count: number } {
  const isWindowsDrivePrefix = /^[A-Za-z]:[/\\]/.test(prefix);
  const regex = new RegExp(
    `(?:^|(?<=[\\s"'\`(\\[{,=:@])|(?<=file:\\/\\/\\/?))${escapeRegExp(prefix)}(?=$|[/\\\\\\s"'\`)\\]},;<>:])`,
    isWindowsDrivePrefix ? "gi" : "g",
  );
  let count = 0;
  const output = input.replace(regex, () => {
    count += 1;
    return replacement;
  });
  return { output, count };
}

function cloneGlobalRegex(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes("g")
    ? pattern.flags
    : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (normalized.length === 0) {
    return false;
  }
  if (
    normalized === "tokens" ||
    normalized.endsWith("tokens") ||
    normalized.startsWith("tokens") ||
    normalized === "tokencount" ||
    normalized.endsWith("tokencount") ||
    normalized === "maxtoken"
  ) {
    return false;
  }
  if (SENSITIVE_KEY_EXACT.has(normalized)) {
    return true;
  }
  for (const suffix of SENSITIVE_KEY_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

function classifySingleArtifactPath(filePath: string): BlockedCategory | null {
  const normalized = filePath.replace(/\\/g, "/").trim();
  if (normalized.length === 0) {
    return null;
  }
  const segments = normalized
    .split("/")
    .filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment.toLowerCase() === ".dirtyroom") {
      return "dirtyroom_leakage";
    }
  }

  const baseName = (segments[segments.length - 1] ?? "").toLowerCase();
  if (
    baseName === ".env" ||
    baseName.startsWith(".env.") ||
    baseName.endsWith(".pem") ||
    baseName.endsWith(".key") ||
    baseName === "id_rsa" ||
    baseName === "id_ed25519" ||
    baseName === "id_ecdsa" ||
    baseName === "id_dsa" ||
    baseName === "auth.json"
  ) {
    return "secret_file";
  }

  return null;
}

export function checkArtifactPath(
  filePath: string,
  options?: RedactionOptions,
): ArtifactPathCheck {
  if (typeof filePath !== "string") {
    throw new RedactionError(
      "INVALID_ARTIFACT_PATH",
      "Artifact path must be a string.",
    );
  }

  const blockedCategory = classifySingleArtifactPath(filePath);
  if (blockedCategory !== null) {
    if (options?.failOnBlocked === true) {
      throw new RedactionError(
        "BLOCKED_ARTIFACT_PATH",
        `Artifact path blocked by policy (${blockedCategory}).`,
        [blockedCategory],
      );
    }
    return {
      allowed: false,
      blockedCategory,
      sanitizedPath: `[BLOCKED:${blockedCategory}]`,
    };
  }

  const redacted = redactText(filePath, {
    ...options,
    failOnBlocked: false,
  });
  return {
    allowed: true,
    blockedCategory: null,
    sanitizedPath: redacted.value,
  };
}

export function redactText(
  input: string,
  options?: RedactionOptions,
): RedactionResult<string> {
  if (typeof input !== "string") {
    throw new RedactionError(
      "INVALID_INPUT",
      "redactText requires a string input.",
    );
  }

  const strict = options?.strict ?? true;

  if (options?.extraSecretPatterns !== undefined) {
    for (const pattern of options.extraSecretPatterns) {
      if (!(pattern instanceof RegExp)) {
        throw new RedactionError(
          "INVALID_PATTERN",
          "extraSecretPatterns must contain only RegExp instances.",
        );
      }
    }
  }

  try {
    let text = input;
    let secretsRedacted = 0;
    let pathsAnonymized = 0;
    let blockedRefs = 0;
    const blockedSet = new Set<BlockedCategory>();

    // Pass 1: Hard-block .dirtyroom/ and sensitive credential file references
    text = text.replace(DIRTYROOM_TEXT_PATTERN, () => {
      blockedRefs += 1;
      blockedSet.add("dirtyroom_leakage");
      return "[BLOCKED:dirtyroom_leakage]";
    });

    text = text.replace(SECRET_FILE_TEXT_PATTERN, () => {
      blockedRefs += 1;
      blockedSet.add("secret_file");
      return "[BLOCKED:secret_file]";
    });

    // Pass 2: Scrub private keys, URL credentials, auth headers, vendor keys, and named secret assignments
    text = text.replace(PEM_PRIVATE_KEY_PATTERN, () => {
      secretsRedacted += 1;
      return "[REDACTED:PRIVATE_KEY]";
    });

    text = text.replace(URL_USERINFO_PATTERN, (_match, scheme: string) => {
      secretsRedacted += 1;
      return `${scheme}[REDACTED:CREDENTIALS]@`;
    });

    text = text.replace(
      AUTH_HEADER_MULTI_QUOTED_PATTERN,
      (match, prefix: string) => {
        secretsRedacted += 1;
        const quote = match.endsWith("'") ? "'" : '"';
        return `${prefix}${quote}[REDACTED:AUTH]${quote}`;
      },
    );

    text = text.replace(
      AUTH_HEADER_MULTI_UNQUOTED_PATTERN,
      (_match, prefix: string) => {
        secretsRedacted += 1;
        return `${prefix}[REDACTED:AUTH]`;
      },
    );

    text = text.replace(AUTH_HEADER_PATTERN, (_match, prefix: string) => {
      secretsRedacted += 1;
      return `${prefix}[REDACTED:AUTH]`;
    });

    text = text.replace(STANDALONE_BEARER_PATTERN, (_match, prefix: string) => {
      secretsRedacted += 1;
      return `${prefix} [REDACTED:TOKEN]`;
    });

    for (const entry of VENDOR_SECRET_PATTERNS) {
      text = text.replace(entry.regex, () => {
        secretsRedacted += 1;
        return entry.replacement;
      });
    }

    text = text.replace(
      NAMED_SECRET_ASSIGNMENT_PATTERN,
      (
        _match,
        prefix: string,
        doubleQuotedVal: string | undefined,
        singleQuotedVal: string | undefined,
      ) => {
        secretsRedacted += 1;
        if (doubleQuotedVal !== undefined) {
          return `${prefix}"[REDACTED:SECRET]"`;
        }
        if (singleQuotedVal !== undefined) {
          return `${prefix}'[REDACTED:SECRET]'`;
        }
        return `${prefix}[REDACTED:SECRET]`;
      },
    );

    if (options?.extraSecretPatterns !== undefined) {
      for (const pattern of options.extraSecretPatterns) {
        const cloned = cloneGlobalRegex(pattern);
        text = text.replace(cloned, () => {
          secretsRedacted += 1;
          return "[REDACTED:SECRET]";
        });
      }
    }

    // Pass 3: Anonymize workspace root (longest match first), homeDir, canonical aliases, and generic user-home prefixes
    const configuredPrefixes: {
      readonly prefix: string;
      readonly replacement: string;
    }[] = [];
    const seenPrefixes = new Set<string>();

    const addPrefixes = (
      rawDirs: readonly (string | null | undefined)[],
      replacement: "<workspace>" | "~",
    ): void => {
      for (const dir of rawDirs) {
        if (typeof dir !== "string" || dir.trim().length === 0) {
          continue;
        }
        for (const variant of buildPathPrefixVariants(dir)) {
          if (!seenPrefixes.has(variant)) {
            seenPrefixes.add(variant);
            configuredPrefixes.push({ prefix: variant, replacement });
          }
        }
      }
    };

    addPrefixes(
      [options?.workspaceDir, ...(options?.extraWorkspaceDirs ?? [])],
      "<workspace>",
    );
    addPrefixes(
      [options?.homeDir, ...(options?.extraHomeDirs ?? [])],
      "~",
    );

    configuredPrefixes.sort((a, b) => b.prefix.length - a.prefix.length);

    for (const item of configuredPrefixes) {
      const replaced = replacePathPrefix(text, item.prefix, item.replacement);
      text = replaced.output;
      pathsAnonymized += replaced.count;
    }

    for (const genericPattern of GENERIC_HOME_PATTERNS) {
      text = text.replace(genericPattern, () => {
        pathsAnonymized += 1;
        return "~";
      });
    }

    const blockedCategories: BlockedCategory[] = [];
    if (blockedSet.has("dirtyroom_leakage")) {
      blockedCategories.push("dirtyroom_leakage");
    }
    if (blockedSet.has("secret_file")) {
      blockedCategories.push("secret_file");
    }

    const stats: RedactionStats = {
      secretsRedacted,
      pathsAnonymized,
      blockedRefs,
      blockedCategories,
      hasBlockedRefs: blockedRefs > 0,
      dirtyroomDetected: blockedSet.has("dirtyroom_leakage"),
      strict,
    };

    if (options?.failOnBlocked === true && stats.hasBlockedRefs) {
      throw new RedactionError(
        "BLOCKED_REFERENCE",
        `Outbound text contains blocked reference(s): ${blockedCategories.join(", ")}`,
        blockedCategories,
      );
    }

    return { value: text, stats };
  } catch (error) {
    if (error instanceof RedactionError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new RedactionError(
      "REDACTION_INTERNAL_FAILURE",
      `Fail-closed redaction error: ${detail}`,
    );
  }
}

export function redactOptionalText(
  value: string,
  options?: RedactionOptions,
  statsBucket?: RedactionStats[],
): RedactionResult<string>;
export function redactOptionalText(
  value: null | undefined,
  options?: RedactionOptions,
  statsBucket?: RedactionStats[],
): RedactionResult<null>;
export function redactOptionalText(
  value: string | null | undefined,
  options?: RedactionOptions,
  statsBucket?: RedactionStats[],
): RedactionResult<string | null>;
export function redactOptionalText(
  value: string | null | undefined,
  options?: RedactionOptions,
  statsBucket?: RedactionStats[],
): RedactionResult<string | null> {
  const strict = options?.strict ?? true;
  if (value === null || value === undefined) {
    return {
      value: null,
      stats: createEmptyRedactionStats(strict),
    };
  }
  const result = redactText(value, options);
  if (statsBucket !== undefined) {
    statsBucket.push(result.stats);
  }
  return result;
}

export function redactUnknown<T = unknown>(
  input: T,
  options?: RedactionOptions,
): RedactionResult<T> {
  const strict = options?.strict ?? true;
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;

  if (!Number.isInteger(maxDepth) || maxDepth < 1) {
    throw new RedactionError(
      "INVALID_MAX_DEPTH",
      `maxDepth must be a positive integer (received ${String(maxDepth)}).`,
    );
  }

  const collectedStats: RedactionStats[] = [];
  const ancestors = new Set<object>();

  function walk(value: unknown, depth: number): unknown {
    if (depth > maxDepth) {
      throw new RedactionError(
        "MAX_DEPTH_EXCEEDED",
        `Fail-closed redaction exceeded maxDepth (${maxDepth}).`,
      );
    }

    if (typeof value === "string") {
      const redacted = redactText(value, options);
      collectedStats.push(redacted.stats);
      return redacted.value;
    }

    if (
      value === null ||
      value === undefined ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      typeof value === "bigint"
    ) {
      return value;
    }

    if (typeof value === "function" || typeof value === "symbol") {
      throw new RedactionError(
        "UNSUPPORTED_VALUE_TYPE",
        `Fail-closed redaction cannot serialize value of type "${typeof value}".`,
      );
    }

    if (value instanceof Date) {
      return value;
    }

    if (
      value instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" &&
        value instanceof SharedArrayBuffer) ||
      ArrayBuffer.isView(value)
    ) {
      throw new RedactionError(
        "UNSUPPORTED_BINARY_VALUE",
        "Fail-closed redaction refuses to pass raw binary buffers unredacted.",
      );
    }

    if (typeof value === "object") {
      if (ancestors.has(value)) {
        throw new RedactionError(
          "CIRCULAR_REFERENCE",
          "Fail-closed redaction detected a circular object reference.",
        );
      }

      ancestors.add(value);
      try {
        if (Array.isArray(value)) {
          return value.map((entry) => walk(entry, depth + 1));
        }

        const out: Record<string, unknown> = {};
        for (const [rawKey, rawVal] of Object.entries(value)) {
          const redactedKeyResult = redactText(rawKey, options);
          collectedStats.push(redactedKeyResult.stats);
          const outKey = redactedKeyResult.value;

          if (isSensitiveKey(rawKey)) {
            if (rawVal === null || rawVal === undefined || rawVal === "") {
              out[outKey] = rawVal;
            } else {
              let blockedOnlyStats = createEmptyRedactionStats(strict);
              if (typeof rawVal === "string") {
                const inspected = redactText(rawVal, options);
                blockedOnlyStats = {
                  ...inspected.stats,
                  secretsRedacted: Math.max(1, inspected.stats.secretsRedacted),
                };
              } else {
                blockedOnlyStats = {
                  ...createEmptyRedactionStats(strict),
                  secretsRedacted: 1,
                };
              }
              collectedStats.push(blockedOnlyStats);
              out[outKey] = "[REDACTED:SECRET]";
            }
            continue;
          }

          out[outKey] = walk(rawVal, depth + 1);
        }
        return out;
      } finally {
        ancestors.delete(value);
      }
    }

    throw new RedactionError(
      "UNSUPPORTED_VALUE_TYPE",
      "Fail-closed redaction encountered an unsupported value.",
    );
  }

  try {
    const value = walk(input, 0) as T;
    const stats =
      collectedStats.length === 0
        ? createEmptyRedactionStats(strict)
        : mergeRedactionStats(...collectedStats);
    return { value, stats };
  } catch (error) {
    if (error instanceof RedactionError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new RedactionError(
      "REDACTION_INTERNAL_FAILURE",
      `Fail-closed redaction error: ${detail}`,
    );
  }
}
