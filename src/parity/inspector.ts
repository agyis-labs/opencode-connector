import { resolveConnectorPaths } from "../paths.ts";
import {
  createEmptyRedactionStats,
  mergeRedactionStats,
  redactOptionalText,
} from "../redaction.ts";
import type {
  ParityInspectOptions,
  ParityReport,
  RedactionOptions,
  RedactionStats,
  SkillInventoryEntry,
  SkillParitySummary,
} from "../types.ts";
import {
  collectMcpParitySummary,
  loadOpenCodeConfigs,
  stripJsonCommentsAndTrailingCommas,
} from "./mcp-parser.ts";
import {
  discoverPlatformSkills,
  type DiscoveredPlatformSkills,
  type RawSkillDiscovery,
} from "./skills-scanner.ts";
import { withCanonicalPathAliases } from "../utils/canonical-paths.ts";

export { stripJsonCommentsAndTrailingCommas };

interface PreRedactedSkill {
  readonly raw: RawSkillDiscovery;
  readonly name: string;
  readonly description: string | null;
  readonly path: string;
  readonly resolvedTarget: string | null;
}

function buildSkillParitySummary(
  discovered: DiscoveredPlatformSkills,
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): SkillParitySummary {
  // Pre-redact each discovered skill entry ONCE so RedactionStats are never double-counted.
  const preRedactSkills = (
    items: readonly RawSkillDiscovery[],
  ): readonly PreRedactedSkill[] =>
    items.map((raw) => ({
      raw,
      name: redactOptionalText(raw.name, redactionOptions, statsBucket).value,
      description: redactOptionalText(
        raw.description,
        redactionOptions,
        statsBucket,
      ).value,
      path: redactOptionalText(raw.rawPath, redactionOptions, statsBucket)
        .value,
      resolvedTarget: redactOptionalText(
        raw.rawResolvedTarget,
        redactionOptions,
        statsBucket,
      ).value,
    }));

  const sharedPre = preRedactSkills(discovered.sharedRaw);
  const agPre = preRedactSkills(discovered.agRaw);
  const ocPre = preRedactSkills(discovered.ocRaw);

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
  ): readonly SkillInventoryEntry[] =>
    items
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

  return {
    shared: sharedSkills,
    antigravity: agSkills,
    opencode: ocSkills,
    sharedNames,
    antigravityOnly,
    opencodeOnly,
    shadowedDuplicates,
  };
}

export function inspectParity(options?: ParityInspectOptions): ParityReport {
  const paths = resolveConnectorPaths(options);
  const redactionOptions: RedactionOptions = withCanonicalPathAliases({
    homeDir: options?.redaction?.homeDir ?? paths.homeDir,
    workspaceDir:
      options?.redaction?.workspaceDir !== undefined
        ? options.redaction.workspaceDir
        : paths.workspaceDir,
    extraHomeDirs: options?.redaction?.extraHomeDirs,
    extraWorkspaceDirs: options?.redaction?.extraWorkspaceDirs,
    strict: options?.redaction?.strict ?? true,
    failOnBlocked: options?.redaction?.failOnBlocked,
    maxDepth: options?.redaction?.maxDepth,
    extraSecretPatterns: options?.redaction?.extraSecretPatterns,
  });

  const warnings: string[] = [];
  const statsBucket: RedactionStats[] = [];

  const loadedOpenCodeConfigs = loadOpenCodeConfigs(
    paths,
    warnings,
    redactionOptions,
    statsBucket,
  );

  const discoveredSkills = discoverPlatformSkills(
    paths,
    loadedOpenCodeConfigs,
    warnings,
    redactionOptions,
    statsBucket,
  );
  const skills = buildSkillParitySummary(
    discoveredSkills,
    redactionOptions,
    statsBucket,
  );

  const mcp = collectMcpParitySummary(
    paths,
    loadedOpenCodeConfigs,
    warnings,
    redactionOptions,
    statsBucket,
  );

  const redaction =
    statsBucket.length === 0
      ? createEmptyRedactionStats(redactionOptions.strict ?? true)
      : mergeRedactionStats(...statsBucket);

  return {
    skills,
    mcp,
    redaction,
    warnings,
  };
}
