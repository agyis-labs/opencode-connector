import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";

import { redactOptionalText } from "../redaction.ts";
import type {
  RedactionOptions,
  RedactionStats,
  ResolvedPaths,
  SkillSourceKind,
} from "../types.ts";
import { asString, isRecord } from "../utils/narrow.ts";
import type { LoadedOpenCodeConfig } from "./mcp-parser.ts";

const MAX_SKILL_SCAN_DEPTH = 6;

export interface RawSkillDiscovery {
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

export interface DiscoveredPlatformSkills {
  readonly sharedRaw: readonly RawSkillDiscovery[];
  readonly agRaw: readonly RawSkillDiscovery[];
  readonly ocRaw: readonly RawSkillDiscovery[];
}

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
      redactOptionalText(
        `Failed to inspect skill entry ${entryPathForSymlink}: ${detail}`,
        redactionOptions,
        statsBucket,
      ).value,
    );
    return null;
  }

  const isSymlink = entryIsSymlink || fileIsSymlink;
  const fileReal = safeRealpath(filePath);
  if (fileReal.resolved === null) {
    warnings.push(
      redactOptionalText(
        `Broken symlink or unreadable skill target at ${filePath}: ${fileReal.error ?? "unknown error"}`,
        redactionOptions,
        statsBucket,
      ).value,
    );
    return null;
  }

  const entryReal =
    entryPathForSymlink === filePath
      ? fileReal
      : safeRealpath(entryPathForSymlink);
  if (entryReal.resolved === null) {
    warnings.push(
      redactOptionalText(
        `Broken symlink or unreadable skill target at ${entryPathForSymlink}: ${entryReal.error ?? "unknown error"}`,
        redactionOptions,
        statsBucket,
      ).value,
    );
    return null;
  }

  let content = "";
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warnings.push(
      redactOptionalText(
        `Failed to read skill markdown ${filePath}: ${detail}`,
        redactionOptions,
        statsBucket,
      ).value,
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
      redactOptionalText(
        `Failed to stat skill root ${rootDir}: ${detail}`,
        redactionOptions,
        statsBucket,
      ).value,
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
        redactOptionalText(
          `Skipped unreadable skill directory ${currentDir}: ${dirReal.error ?? "unknown error"}`,
          redactionOptions,
          statsBucket,
        ).value,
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
        redactOptionalText(
          `Failed to list skill directory ${currentDir}: ${detail}`,
          redactionOptions,
          statsBucket,
        ).value,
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
          redactOptionalText(
            `Skipped broken skill path ${fullPath}: ${detail}`,
            redactionOptions,
            statsBucket,
          ).value,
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
      redactOptionalText(
        `Invalid remote skill URL "${rawUrl}": ${detail}`,
        redactionOptions,
        statsBucket,
      ).value,
    );
    return rawUrl;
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

export function discoverPlatformSkills(
  paths: ResolvedPaths,
  loadedOpenCodeConfigs: readonly LoadedOpenCodeConfig[],
  warnings: string[],
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): DiscoveredPlatformSkills {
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
        redactOptionalText(
          `Failed to list Antigravity plugin root ${pluginRoot}: ${detail}`,
          redactionOptions,
          statsBucket,
        ).value,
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
    const isClaude =
      root.includes(`${path.sep}.claude${path.sep}`) ||
      root.endsWith(`${path.sep}.claude${path.sep}skills`) ||
      root.includes("/.claude/");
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

  return {
    sharedRaw,
    agRaw,
    ocRaw,
  };
}
