import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { resolveConnectorPaths } from "../paths.ts";
import {
  createEmptyRedactionStats,
  mergeRedactionStats,
  redactText,
} from "../redaction.ts";
import type {
  McpMismatch,
  McpParitySummary,
  McpServerEntry,
  ParityInspectOptions,
  ParityReport,
  RedactionOptions,
  RedactionStats,
  SkillInventoryEntry,
  SkillParitySummary,
  SkillSourceKind,
} from "../types.ts";
import {
  asBoolean,
  asString,
  isRecord,
  type UnknownRecord,
} from "../utils/narrow.ts";

const MAX_SKILL_SCAN_DEPTH = 6;

const STANDARD_MCP_KEYS: ReadonlySet<string> = new Set([
  "command",
  "args",
  "env",
  "environment",
  "disabled",
  "enabled",
  "type",
  "url",
  "serverUrl",
  "headers",
]);

function isWithinDirectory(candidate: string, baseDir: string | null): boolean {
  if (baseDir === null || baseDir.length === 0) {
    return false;
  }
  const normCandidate = path.normalize(candidate).replace(/[/\\]+$/, "");
  const normBase = path.normalize(baseDir).replace(/[/\\]+$/, "");
  if (normCandidate === normBase) {
    return true;
  }
  return (
    normCandidate.startsWith(`${normBase}/`) ||
    normCandidate.startsWith(`${normBase}\\`)
  );
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export function stripJsonCommentsAndTrailingCommas(raw: string): string {
  const input = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;

  // Pass 1: strip // and /* ... */ comments outside double-quoted string literals.
  let withoutComments = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    const next = input[i + 1] ?? "";

    if (inString) {
      withoutComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") {
        i += 1;
      }
      if (i < input.length && input[i] === "\n") {
        withoutComments += "\n";
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length) {
        if (input[i] === "*" && input[i + 1] === "/") {
          i += 1;
          break;
        }
        if (input[i] === "\n") {
          withoutComments += "\n";
        }
        i += 1;
      }
      continue;
    }

    withoutComments += ch;
  }

  // Pass 2: strip trailing commas before } or ] outside double-quoted string literals.
  let result = "";
  inString = false;
  escaped = false;

  for (let i = 0; i < withoutComments.length; i += 1) {
    const ch = withoutComments[i] ?? "";

    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      result += ch;
      continue;
    }

    if (ch === ",") {
      let lookahead = i + 1;
      while (lookahead < withoutComments.length) {
        const probe = withoutComments[lookahead] ?? "";
        if (
          probe === " " ||
          probe === "\t" ||
          probe === "\r" ||
          probe === "\n"
        ) {
          lookahead += 1;
          continue;
        }
        break;
      }
      const nextNonWs = withoutComments[lookahead];
      if (nextNonWs === "}" || nextNonWs === "]") {
        continue;
      }
    }

    result += ch;
  }

  return result;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"')
  ) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith("'") &&
    trimmed.endsWith("'")
  ) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseSkillFrontmatter(content: string): {
  readonly name: string | null;
  readonly description: string | null;
} {
  const normalized = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const openMatch = /^---\r?\n/.exec(normalized);
  if (openMatch === null) {
    return { name: null, description: null };
  }

  const bodyStart = openMatch[0].length;
  const closeRegex = /\r?\n---(?:\r?\n|$)/;
  const rest = normalized.slice(bodyStart);
  const closeMatch = closeRegex.exec(rest);
  if (closeMatch === null) {
    return { name: null, description: null };
  }

  const lines = rest.slice(0, closeMatch.index).split(/\r?\n/);
  let name: string | null = null;
  let description: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (keyMatch === null) {
      continue;
    }
    const key = keyMatch[1]?.toLowerCase() ?? "";
    const rawVal = (keyMatch[2] ?? "").trim();

    if (key !== "name" && key !== "description") {
      continue;
    }

    let resolvedVal: string;
    if (
      rawVal === "|" ||
      rawVal === "|-" ||
      rawVal === ">" ||
      rawVal === ">-"
    ) {
      const blockLines: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j] ?? "";
        if (nextLine.trim().length === 0) {
          blockLines.push("");
          j += 1;
          continue;
        }
        if (/^[ \t]+/.test(nextLine)) {
          blockLines.push(nextLine.trim());
          j += 1;
          continue;
        }
        break;
      }
      i = j - 1;
      resolvedVal = blockLines.join(" ").replace(/\s+/g, " ").trim();
    } else {
      resolvedVal = unquoteYamlScalar(rawVal);
    }

    if (resolvedVal.length > 0) {
      if (key === "name") {
        name = resolvedVal;
      } else if (key === "description") {
        description = resolvedVal;
      }
    }
  }

  return { name, description };
}

function safeRealpath(targetPath: string): {
  readonly resolved: string | null;
  readonly error: string | null;
} {
  try {
    return { resolved: realpathSync(targetPath), error: null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { resolved: null, error: detail };
  }
}

interface RawSkillDiscovery {
  readonly name: string;
  readonly description: string | null;
  readonly rawPath: string;
  readonly rawResolvedTarget: string | null;
  readonly canonicalKey: string;
  readonly platform: "shared" | "antigravity" | "opencode";
  readonly source: SkillSourceKind;
  readonly scope: "global" | "project" | "remote";
  readonly isSymlink: boolean;
}

function redactStr(
  raw: string,
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): string {
  const res = redactText(raw, redactionOptions);
  statsBucket.push(res.stats);
  return res.value;
}

function readSkillFile(
  filePath: string,
  fallbackName: string,
  entryPathForSymlink: string,
  platform: "shared" | "antigravity" | "opencode",
  source: SkillSourceKind,
  scope: "global" | "project",
  warnings: string[],
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): RawSkillDiscovery | null {
  let entryIsSymlink = false;
  let fileIsSymlink = false;
  try {
    entryIsSymlink = lstatSync(entryPathForSymlink).isSymbolicLink();
    fileIsSymlink =
      entryPathForSymlink !== filePath
        ? lstatSync(filePath).isSymbolicLink()
        : entryIsSymlink;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warnings.push(
      redactStr(
        `Failed to inspect skill entry ${entryPathForSymlink}: ${detail}`,
        redactionOptions,
        statsBucket,
      ),
    );
    return null;
  }

  const isSymlink = entryIsSymlink || fileIsSymlink;
  const fileReal = safeRealpath(filePath);
  if (fileReal.resolved === null) {
    warnings.push(
      redactStr(
        `Broken symlink or unreadable skill target at ${filePath}: ${fileReal.error ?? "unknown error"}`,
        redactionOptions,
        statsBucket,
      ),
    );
    return null;
  }

  const entryReal =
    entryPathForSymlink === filePath
      ? fileReal
      : safeRealpath(entryPathForSymlink);
  if (entryReal.resolved === null) {
    warnings.push(
      redactStr(
        `Broken symlink or unreadable skill target at ${entryPathForSymlink}: ${entryReal.error ?? "unknown error"}`,
        redactionOptions,
        statsBucket,
      ),
    );
    return null;
  }

  let content = "";
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warnings.push(
      redactStr(
        `Failed to read skill markdown ${filePath}: ${detail}`,
        redactionOptions,
        statsBucket,
      ),
    );
    return null;
  }

  const frontmatter = parseSkillFrontmatter(content);
  const name = frontmatter.name ?? fallbackName;

  // When a real directory wraps a symlinked SKILL.md, surface the symlinked file's target;
  // always use the canonical file realpath as canonicalKey so symlinked SKILL.md matches its source.
  const rawResolvedTarget =
    fileIsSymlink && !entryIsSymlink ? fileReal.resolved : entryReal.resolved;

  return {
    name,
    description: frontmatter.description,
    rawPath: entryPathForSymlink,
    rawResolvedTarget,
    canonicalKey: fileReal.resolved,
    platform,
    source,
    scope,
    isSymlink,
  };
}

function scanSkillRoot(
  rootDir: string,
  platform: "shared" | "antigravity" | "opencode",
  source: SkillSourceKind,
  scope: "global" | "project",
  seenCanonicalForPlatform: Set<string>,
  warnings: string[],
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): RawSkillDiscovery[] {
  if (!existsSync(rootDir)) {
    return [];
  }

  let rootStat;
  try {
    rootStat = statSync(rootDir);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warnings.push(
      redactStr(
        `Failed to stat skill root ${rootDir}: ${detail}`,
        redactionOptions,
        statsBucket,
      ),
    );
    return [];
  }

  if (rootStat.isFile()) {
    if (rootDir.toLowerCase().endsWith(".md")) {
      const fallback = path.basename(rootDir, path.extname(rootDir));
      const item = readSkillFile(
        rootDir,
        fallback,
        rootDir,
        platform,
        source,
        scope,
        warnings,
        redactionOptions,
        statsBucket,
      );
      if (item !== null && !seenCanonicalForPlatform.has(item.canonicalKey)) {
        seenCanonicalForPlatform.add(item.canonicalKey);
        return [item];
      }
    }
    return [];
  }

  if (!rootStat.isDirectory()) {
    return [];
  }

  const results: RawSkillDiscovery[] = [];
  const visitedDirs = new Set<string>();

  const rootSkillMd = path.join(rootDir, "SKILL.md");
  const rootHasSkillMd = existsSync(rootSkillMd);

  function walkDir(currentDir: string, depth: number): void {
    if (depth > MAX_SKILL_SCAN_DEPTH) {
      return;
    }

    const dirReal = safeRealpath(currentDir);
    if (dirReal.resolved === null) {
      warnings.push(
        redactStr(
          `Skipped unreadable skill directory ${currentDir}: ${dirReal.error ?? "unknown error"}`,
          redactionOptions,
          statsBucket,
        ),
      );
      return;
    }

    if (visitedDirs.has(dirReal.resolved)) {
      return;
    }
    visitedDirs.add(dirReal.resolved);

    const skillMdPath = path.join(currentDir, "SKILL.md");
    if (existsSync(skillMdPath)) {
      const fallbackName = path.basename(currentDir);
      const entry = readSkillFile(
        skillMdPath,
        fallbackName,
        currentDir,
        platform,
        source,
        scope,
        warnings,
        redactionOptions,
        statsBucket,
      );
      if (entry !== null && !seenCanonicalForPlatform.has(entry.canonicalKey)) {
        seenCanonicalForPlatform.add(entry.canonicalKey);
        results.push(entry);
      }
      return;
    }

    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warnings.push(
        redactStr(
          `Failed to list skill directory ${currentDir}: ${detail}`,
          redactionOptions,
          statsBucket,
        ),
      );
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of entries) {
      const name = dirent.name;
      if (name === ".git" || name === "node_modules") {
        continue;
      }

      const fullPath = path.join(currentDir, name);
      let entryStat;
      try {
        entryStat = statSync(fullPath);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        warnings.push(
          redactStr(
            `Skipped broken skill path ${fullPath}: ${detail}`,
            redactionOptions,
            statsBucket,
          ),
        );
        continue;
      }

      if (entryStat.isDirectory()) {
        walkDir(fullPath, depth + 1);
      } else if (
        depth === 0 &&
        !rootHasSkillMd &&
        entryStat.isFile() &&
        name.toLowerCase().endsWith(".md")
      ) {
        const fallbackName = path.basename(name, path.extname(name));
        const item = readSkillFile(
          fullPath,
          fallbackName,
          fullPath,
          platform,
          source,
          scope,
          warnings,
          redactionOptions,
          statsBucket,
        );
        if (item !== null && !seenCanonicalForPlatform.has(item.canonicalKey)) {
          seenCanonicalForPlatform.add(item.canonicalKey);
          results.push(item);
        }
      }
    }
  }

  walkDir(rootDir, 0);
  return results;
}

function parseJsoncFile(
  filePath: string,
  warnings: string[],
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): UnknownRecord | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warnings.push(
      redactStr(
        `Failed to read config file ${filePath}: ${detail}`,
        redactionOptions,
        statsBucket,
      ),
    );
    return null;
  }

  try {
    const cleaned = stripJsonCommentsAndTrailingCommas(raw);
    const parsed: unknown = JSON.parse(cleaned);
    if (!isRecord(parsed)) {
      warnings.push(
        redactStr(
          `Expected JSON object in ${filePath}.`,
          redactionOptions,
          statsBucket,
        ),
      );
      return null;
    }
    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) {
      warnings.push(
        `Malformed JSON/JSONC in ${redactStr(filePath, redactionOptions, statsBucket)}: invalid JSON syntax.`,
      );
    } else {
      const detail = error instanceof Error ? error.message : String(error);
      warnings.push(
        redactStr(
          `Malformed JSON/JSONC in ${filePath}: ${detail}`,
          redactionOptions,
          statsBucket,
        ),
      );
    }
    return null;
  }
}

function deriveRemoteSkillName(
  rawUrl: string,
  warnings: string[],
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname
      .split("/")
      .filter((segment) => segment.length > 0);
    const last = segments[segments.length - 1];
    if (last !== undefined) {
      if (last.toLowerCase() === "skill.md" && segments.length >= 2) {
        const parent = segments[segments.length - 2];
        if (parent !== undefined && parent.length > 0) {
          return parent;
        }
      }
      const stripped = last.replace(/\.md$/i, "");
      if (stripped.length > 0) {
        return stripped;
      }
    }
    return parsed.hostname;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warnings.push(
      redactStr(
        `Invalid remote skill URL "${rawUrl}": ${detail}`,
        redactionOptions,
        statsBucket,
      ),
    );
    return rawUrl;
  }
}

function normalizeTransport(
  rawType: string | null,
  hasUrl: boolean,
  hasArgv: boolean,
): string | null {
  if (rawType !== null) {
    const lower = rawType.trim().toLowerCase();
    if (lower === "local" || lower === "stdio") {
      return "stdio";
    }
    if (lower.length > 0) {
      return lower;
    }
  }
  if (hasUrl) {
    return "remote";
  }
  if (hasArgv) {
    return "stdio";
  }
  return null;
}

function extractEnvKeys(entry: UnknownRecord): readonly string[] {
  const envObj = isRecord(entry["environment"])
    ? entry["environment"]
    : isRecord(entry["env"])
      ? entry["env"]
      : null;
  if (envObj === null) {
    return [];
  }
  return Object.keys(envObj).sort((a, b) => a.localeCompare(b));
}

function extractExtraKeys(entry: UnknownRecord): readonly string[] {
  return Object.keys(entry)
    .filter((key) => !STANDARD_MCP_KEYS.has(key))
    .sort((a, b) => a.localeCompare(b));
}

function normalizeMcpEntry(
  name: string,
  entry: UnknownRecord,
  platform: "antigravity" | "opencode",
  scope: "global" | "project",
  sourcePath: string,
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): McpServerEntry {
  const explicitDisabled = asBoolean(entry["disabled"]);
  const explicitEnabled = asBoolean(entry["enabled"]);
  const disabled =
    explicitDisabled !== null
      ? explicitDisabled
      : explicitEnabled !== null
        ? !explicitEnabled
        : false;

  const rawArgv: string[] = [];
  const rawCommand = entry["command"];
  if (Array.isArray(rawCommand)) {
    for (const item of rawCommand) {
      if (typeof item === "string") {
        rawArgv.push(redactStr(item, redactionOptions, statsBucket));
      }
    }
  } else if (typeof rawCommand === "string" && rawCommand.length > 0) {
    rawArgv.push(redactStr(rawCommand, redactionOptions, statsBucket));
    const rawArgs = entry["args"];
    if (Array.isArray(rawArgs)) {
      for (const item of rawArgs) {
        if (typeof item === "string") {
          rawArgv.push(redactStr(item, redactionOptions, statsBucket));
        }
      }
    }
  }

  const rawUrl = asString(entry["serverUrl"]) ?? asString(entry["url"]);
  const url =
    rawUrl !== null ? redactStr(rawUrl, redactionOptions, statsBucket) : null;

  const rawCwd = asString(entry["cwd"]);
  const cwd =
    rawCwd !== null ? redactStr(rawCwd, redactionOptions, statsBucket) : null;

  const transport = normalizeTransport(
    asString(entry["type"]),
    url !== null,
    rawArgv.length > 0,
  );

  return {
    name: redactStr(name, redactionOptions, statsBucket),
    platform,
    scope,
    sourcePath: redactStr(sourcePath, redactionOptions, statsBucket),
    disabled,
    enabled: !disabled,
    transport,
    argv: rawArgv,
    url,
    cwd,
    envKeys: extractEnvKeys(entry),
    extraKeys: extractExtraKeys(entry),
  };
}

function extractOpenCodeMcpFromConfig(
  config: UnknownRecord,
  scope: "global" | "project",
  sourcePath: string,
  targetMap: Map<string, McpServerEntry>,
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): void {
  const mcpObj = isRecord(config["mcp"]) ? config["mcp"] : null;
  if (mcpObj === null) {
    return;
  }

  // Legacy flat mcp.<name> entries (excluding "servers" container)
  for (const [key, value] of Object.entries(mcpObj)) {
    if (key === "servers" || !isRecord(value)) {
      continue;
    }
    const normalized = normalizeMcpEntry(
      key,
      value,
      "opencode",
      scope,
      sourcePath,
      redactionOptions,
      statsBucket,
    );
    targetMap.set(normalized.name, normalized);
  }

  // Modern v2 mcp.servers.<name> entries
  const serversObj = isRecord(mcpObj["servers"]) ? mcpObj["servers"] : null;
  if (serversObj !== null) {
    for (const [key, value] of Object.entries(serversObj)) {
      if (!isRecord(value)) {
        continue;
      }
      const normalized = normalizeMcpEntry(
        key,
        value,
        "opencode",
        scope,
        sourcePath,
        redactionOptions,
        statsBucket,
      );
      targetMap.set(normalized.name, normalized);
    }
  }
}

function expandConfigLocalPath(
  rawPath: string,
  configFilePath: string,
  homeDir: string,
): string {
  if (rawPath === "~") {
    return homeDir;
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(homeDir, rawPath.slice(2));
  }
  if (path.isAbsolute(rawPath)) {
    return path.normalize(rawPath);
  }
  return path.resolve(path.dirname(configFilePath), rawPath);
}

export function inspectParity(options?: ParityInspectOptions): ParityReport {
  const paths = resolveConnectorPaths(options);
  const redactionOptions: RedactionOptions = {
    homeDir: options?.redaction?.homeDir ?? paths.homeDir,
    workspaceDir:
      options?.redaction?.workspaceDir !== undefined
        ? options.redaction.workspaceDir
        : paths.workspaceDir,
    strict: options?.redaction?.strict ?? true,
    failOnBlocked: options?.redaction?.failOnBlocked,
    maxDepth: options?.redaction?.maxDepth,
    extraSecretPatterns: options?.redaction?.extraSecretPatterns,
  };

  const warnings: string[] = [];
  const statsBucket: RedactionStats[] = [];

  // Load OpenCode configs (global first, then project-local overrides)
  interface LoadedOpenCodeConfig {
    readonly path: string;
    readonly scope: "global" | "project";
    readonly data: UnknownRecord;
  }

  const loadedOpenCodeConfigs: LoadedOpenCodeConfig[] = [];
  for (const candidate of paths.opencodeConfigCandidates) {
    if (existsSync(candidate)) {
      const parsed = parseJsoncFile(
        candidate,
        warnings,
        redactionOptions,
        statsBucket,
      );
      if (parsed !== null) {
        loadedOpenCodeConfigs.push({
          path: candidate,
          scope: "global",
          data: parsed,
        });
      }
      break;
    }
  }

  if (paths.workspaceDir !== null) {
    const projectCandidates = [
      path.join(paths.workspaceDir, "opencode.json"),
      path.join(paths.workspaceDir, "opencode.jsonc"),
      path.join(paths.workspaceDir, ".opencode", "opencode.json"),
      path.join(paths.workspaceDir, ".opencode", "opencode.jsonc"),
    ];
    for (const candidate of projectCandidates) {
      if (existsSync(candidate)) {
        const parsed = parseJsoncFile(
          candidate,
          warnings,
          redactionOptions,
          statsBucket,
        );
        if (parsed !== null) {
          loadedOpenCodeConfigs.push({
            path: candidate,
            scope: "project",
            data: parsed,
          });
        }
      }
    }
  }

  // 1. Skills Inventory
  const sharedSeen = new Set<string>();
  const sharedRaw: RawSkillDiscovery[] = [];
  const sharedRootRealpaths = new Set<string>();

  for (const root of paths.sharedSkillRoots) {
    const isProject = isWithinDirectory(root, paths.workspaceDir);
    if (existsSync(root)) {
      const rp = safeRealpath(root);
      if (rp.resolved !== null) {
        sharedRootRealpaths.add(rp.resolved);
      }
    }
    sharedRaw.push(
      ...scanSkillRoot(
        root,
        "shared",
        "shared",
        isProject ? "project" : "global",
        sharedSeen,
        warnings,
        redactionOptions,
        statsBucket,
      ),
    );
  }

  const agSeen = new Set<string>();
  const agRaw: RawSkillDiscovery[] = [];

  for (const root of paths.antigravitySkillRoots) {
    agRaw.push(
      ...scanSkillRoot(
        root,
        "antigravity",
        "antigravity",
        "global",
        agSeen,
        warnings,
        redactionOptions,
        statsBucket,
      ),
    );
  }

  for (const pluginRoot of paths.antigravityPluginRoots) {
    if (!existsSync(pluginRoot)) {
      continue;
    }
    let pluginEntries;
    try {
      pluginEntries = readdirSync(pluginRoot, { withFileTypes: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warnings.push(
        redactStr(
          `Failed to list Antigravity plugin root ${pluginRoot}: ${detail}`,
          redactionOptions,
          statsBucket,
        ),
      );
      continue;
    }
    pluginEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const pluginDir of pluginEntries) {
      const pluginSkillsDir = path.join(pluginRoot, pluginDir.name, "skills");
      if (existsSync(pluginSkillsDir)) {
        agRaw.push(
          ...scanSkillRoot(
            pluginSkillsDir,
            "antigravity",
            "antigravity-plugin",
            "global",
            agSeen,
            warnings,
            redactionOptions,
            statsBucket,
          ),
        );
      }
    }
  }

  const ocSeen = new Set<string>();
  const ocRaw: RawSkillDiscovery[] = [];
  const sharedRootSet = new Set(paths.sharedSkillRoots);

  for (const root of paths.opencodeSkillRoots) {
    if (sharedRootSet.has(root)) {
      continue;
    }
    if (existsSync(root)) {
      const rp = safeRealpath(root);
      if (rp.resolved !== null && sharedRootRealpaths.has(rp.resolved)) {
        continue;
      }
    }
    const isProject = isWithinDirectory(root, paths.workspaceDir);
    const isClaude = root.includes(`${path.sep}.claude${path.sep}`) || root.endsWith(`${path.sep}.claude${path.sep}skills`) || root.includes("/.claude/");
    ocRaw.push(
      ...scanSkillRoot(
        root,
        "opencode",
        isClaude ? "opencode-claude" : "opencode",
        isProject ? "project" : "global",
        ocSeen,
        warnings,
        redactionOptions,
        statsBucket,
      ),
    );
  }

  // Scan explicit OpenCode config skills[] entries (local paths & remote URLs)
  for (const cfg of loadedOpenCodeConfigs) {
    const rawSkills = cfg.data["skills"];
    if (!Array.isArray(rawSkills)) {
      continue;
    }
    for (const item of rawSkills) {
      let rawSpec: string | null = null;
      if (typeof item === "string") {
        rawSpec = item.trim();
      } else if (isRecord(item)) {
        rawSpec =
          asString(item["url"])?.trim() ??
          asString(item["path"])?.trim() ??
          null;
      }
      if (rawSpec === null || rawSpec.length === 0) {
        continue;
      }

      if (/^https?:\/\//i.test(rawSpec)) {
        if (!ocSeen.has(rawSpec)) {
          ocSeen.add(rawSpec);
          ocRaw.push({
            name: deriveRemoteSkillName(
              rawSpec,
              warnings,
              redactionOptions,
              statsBucket,
            ),
            description: null,
            rawPath: rawSpec,
            rawResolvedTarget: null,
            canonicalKey: rawSpec,
            platform: "opencode",
            source: "opencode-remote-url",
            scope: "remote",
            isSymlink: false,
          });
        }
      } else {
        const localSkillPath = expandConfigLocalPath(
          rawSpec,
          cfg.path,
          paths.homeDir,
        );
        ocRaw.push(
          ...scanSkillRoot(
            localSkillPath,
            "opencode",
            "opencode-config",
            cfg.scope,
            ocSeen,
            warnings,
            redactionOptions,
            statsBucket,
          ),
        );
      }
    }
  }

  // Pre-redact each discovered skill entry ONCE so RedactionStats are never double-counted.
  interface PreRedactedSkill {
    readonly raw: RawSkillDiscovery;
    readonly name: string;
    readonly description: string | null;
    readonly path: string;
    readonly resolvedTarget: string | null;
  }

  const preRedactSkills = (
    items: readonly RawSkillDiscovery[],
  ): readonly PreRedactedSkill[] =>
    items.map((raw) => ({
      raw,
      name: redactStr(raw.name, redactionOptions, statsBucket),
      description:
        raw.description !== null
          ? redactStr(raw.description, redactionOptions, statsBucket)
          : null,
      path: redactStr(raw.rawPath, redactionOptions, statsBucket),
      resolvedTarget:
        raw.rawResolvedTarget !== null
          ? redactStr(raw.rawResolvedTarget, redactionOptions, statsBucket)
          : null,
    }));

  const sharedPre = preRedactSkills(sharedRaw);
  const agPre = preRedactSkills(agRaw);
  const ocPre = preRedactSkills(ocRaw);

  // Detect shadowed duplicates across distinct canonical targets
  const allPreSkills = [...sharedPre, ...agPre, ...ocPre];
  const canonicalPathsByName = new Map<string, Map<string, string>>();

  for (const entry of allPreSkills) {
    const mapForName =
      canonicalPathsByName.get(entry.name) ?? new Map<string, string>();
    if (!mapForName.has(entry.raw.canonicalKey)) {
      mapForName.set(entry.raw.canonicalKey, entry.path);
    }
    canonicalPathsByName.set(entry.name, mapForName);
  }

  const shadowedDuplicates = [...canonicalPathsByName.entries()]
    .filter(([, locations]) => locations.size > 1)
    .map(([name]) => name)
    .sort((a, b) => a.localeCompare(b));

  const finalizeSkills = (
    items: readonly PreRedactedSkill[],
  ): readonly SkillInventoryEntry[] => {
    return items
      .map((entry): SkillInventoryEntry => {
        const locations = canonicalPathsByName.get(entry.name);
        const shadowedBy: string[] = [];
        if (locations !== undefined && locations.size > 1) {
          for (const [canonKey, locPath] of locations.entries()) {
            if (canonKey !== entry.raw.canonicalKey) {
              shadowedBy.push(locPath);
            }
          }
          shadowedBy.sort((a, b) => a.localeCompare(b));
        }

        return {
          name: entry.name,
          description: entry.description,
          path: entry.path,
          platform: entry.raw.platform,
          source: entry.raw.source,
          scope: entry.raw.scope,
          isSymlink: entry.raw.isSymlink,
          resolvedTarget: entry.resolvedTarget,
          shadowedBy,
        };
      })
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name) || a.path.localeCompare(b.path),
      );
  };

  const sharedSkills = finalizeSkills(sharedPre);
  const agSkills = finalizeSkills(agPre);
  const ocSkills = finalizeSkills(ocPre);

  const sharedNameSet = new Set(sharedSkills.map((s) => s.name));
  const agNameSet = new Set(agSkills.map((s) => s.name));
  const ocNameSet = new Set(ocSkills.map((s) => s.name));

  const sharedNamesSet = new Set<string>(sharedNameSet);
  for (const name of agNameSet) {
    if (ocNameSet.has(name)) {
      sharedNamesSet.add(name);
    }
  }

  const sharedNames = [...sharedNamesSet].sort((a, b) => a.localeCompare(b));
  const antigravityOnly = [...agNameSet]
    .filter((name) => !sharedNameSet.has(name) && !ocNameSet.has(name))
    .sort((a, b) => a.localeCompare(b));
  const opencodeOnly = [...ocNameSet]
    .filter((name) => !sharedNameSet.has(name) && !agNameSet.has(name))
    .sort((a, b) => a.localeCompare(b));

  const skillsSummary: SkillParitySummary = {
    shared: sharedSkills,
    antigravity: agSkills,
    opencode: ocSkills,
    sharedNames,
    antigravityOnly,
    opencodeOnly,
    shadowedDuplicates,
  };

  // 2. MCP Inventory
  const agMcpMap = new Map<string, McpServerEntry>();
  for (const candidate of paths.antigravityMcpConfigCandidates) {
    if (!existsSync(candidate.path)) {
      continue;
    }
    const parsed = parseJsoncFile(
      candidate.path,
      warnings,
      redactionOptions,
      statsBucket,
    );
    if (parsed !== null && isRecord(parsed["mcpServers"])) {
      for (const [serverName, serverVal] of Object.entries(
        parsed["mcpServers"],
      )) {
        if (!isRecord(serverVal)) {
          continue;
        }
        const normalized = normalizeMcpEntry(
          serverName,
          serverVal,
          "antigravity",
          "global",
          candidate.path,
          redactionOptions,
          statsBucket,
        );
        agMcpMap.set(normalized.name, normalized);
      }
    }
    break;
  }

  const ocMcpMap = new Map<string, McpServerEntry>();
  for (const cfg of loadedOpenCodeConfigs) {
    extractOpenCodeMcpFromConfig(
      cfg.data,
      cfg.scope,
      cfg.path,
      ocMcpMap,
      redactionOptions,
      statsBucket,
    );
  }

  const agMcpList = [...agMcpMap.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const ocMcpList = [...ocMcpMap.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  const sharedMcpNames = [...agMcpMap.keys()]
    .filter((name) => ocMcpMap.has(name))
    .sort((a, b) => a.localeCompare(b));
  const agOnlyMcpNames = [...agMcpMap.keys()]
    .filter((name) => !ocMcpMap.has(name))
    .sort((a, b) => a.localeCompare(b));
  const ocOnlyMcpNames = [...ocMcpMap.keys()]
    .filter((name) => !agMcpMap.has(name))
    .sort((a, b) => a.localeCompare(b));

  const mismatches: McpMismatch[] = [];
  for (const name of sharedMcpNames) {
    const ag = agMcpMap.get(name);
    const oc = ocMcpMap.get(name);
    if (ag === undefined || oc === undefined) {
      continue;
    }

    if (ag.disabled !== oc.disabled) {
      mismatches.push({
        serverName: name,
        kind: "disabled-mismatch",
        detail: `antigravity disabled=${String(ag.disabled)} vs opencode disabled=${String(oc.disabled)}`,
      });
    }
    if (ag.transport !== oc.transport) {
      mismatches.push({
        serverName: name,
        kind: "transport-mismatch",
        detail: `antigravity transport=${String(ag.transport)} vs opencode transport=${String(oc.transport)}`,
      });
    }
    if (!arraysEqual(ag.argv, oc.argv)) {
      mismatches.push({
        serverName: name,
        kind: "argv-mismatch",
        detail: `antigravity argv=${JSON.stringify(ag.argv)} vs opencode argv=${JSON.stringify(oc.argv)}`,
      });
    }
    if (!arraysEqual(ag.envKeys, oc.envKeys)) {
      mismatches.push({
        serverName: name,
        kind: "env-keys-mismatch",
        detail: `antigravity envKeys=[${ag.envKeys.join(",")}] vs opencode envKeys=[${oc.envKeys.join(",")}]`,
      });
    }
  }

  const mcpSummary: McpParitySummary = {
    antigravity: agMcpList,
    opencode: ocMcpList,
    shared: sharedMcpNames,
    antigravityOnly: agOnlyMcpNames,
    opencodeOnly: ocOnlyMcpNames,
    mismatches,
  };

  const redaction =
    statsBucket.length === 0
      ? createEmptyRedactionStats(redactionOptions.strict ?? true)
      : mergeRedactionStats(...statsBucket);

  return {
    skills: skillsSummary,
    mcp: mcpSummary,
    redaction,
    warnings,
  };
}
