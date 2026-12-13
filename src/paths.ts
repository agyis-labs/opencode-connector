import { homedir } from "node:os";
import path from "node:path";

import type {
  EnvMap,
  McpConfigCandidate,
  OpenCodeDbSource,
  PathResolutionOptions,
  PlatformKind,
  ResolvedPaths,
  ServiceFileCandidate,
} from "./types.ts";

interface PlatformPathApi {
  readonly isAbsolute: (value: string) => boolean;
  readonly join: (...paths: string[]) => string;
  readonly normalize: (value: string) => string;
  readonly resolve: (...paths: string[]) => string;
}

function normalizePlatform(raw: NodeJS.Platform): PlatformKind {
  if (raw === "darwin") {
    return "darwin";
  }
  if (raw === "win32") {
    return "win32";
  }
  return "linux";
}

function getPathApi(platform: PlatformKind): PlatformPathApi {
  return platform === "win32" ? path.win32 : path.posix;
}

function readNonEmpty(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  const normalized = readNonEmpty(value)?.toLowerCase();
  return (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "yes" ||
    normalized === "on"
  );
}

function expandTilde(
  rawPath: string,
  homeDir: string,
  pathApi: PlatformPathApi,
): string {
  if (rawPath === "~") {
    return homeDir;
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return pathApi.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function resolvePathValue(
  rawPath: string,
  homeDir: string,
  baseDir: string,
  pathApi: PlatformPathApi,
): string {
  const expanded = expandTilde(rawPath, homeDir, pathApi);
  if (pathApi.isAbsolute(expanded)) {
    return pathApi.normalize(expanded);
  }
  return pathApi.resolve(baseDir, expanded);
}

function resolveHomeDir(
  options: PathResolutionOptions | undefined,
  env: EnvMap,
  platform: PlatformKind,
  pathApi: PlatformPathApi,
): string {
  const explicitHome = readNonEmpty(options?.homeDir);
  if (explicitHome !== null) {
    return pathApi.normalize(explicitHome);
  }

  if (platform === "win32") {
    const userProfile = readNonEmpty(env["USERPROFILE"]);
    if (userProfile !== null) {
      return pathApi.normalize(userProfile);
    }
    const homeDrive = readNonEmpty(env["HOMEDRIVE"]);
    const homePath = readNonEmpty(env["HOMEPATH"]);
    if (homeDrive !== null && homePath !== null) {
      return pathApi.normalize(`${homeDrive}${homePath}`);
    }
    const envHome = readNonEmpty(env["HOME"]);
    if (envHome !== null) {
      return pathApi.normalize(envHome);
    }
  } else {
    const envHome = readNonEmpty(env["HOME"]);
    if (envHome !== null) {
      return pathApi.normalize(envHome);
    }
  }

  return pathApi.normalize(homedir());
}

function dedupeStrings(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

function dedupeByPath<T extends { readonly path: string }>(
  entries: readonly T[],
): readonly T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const entry of entries) {
    if (!seen.has(entry.path)) {
      seen.add(entry.path);
      result.push(entry);
    }
  }
  return result;
}

export function resolveConnectorPaths(
  options?: PathResolutionOptions,
): ResolvedPaths {
  const hostPlatform = normalizePlatform(process.platform);
  const platform: PlatformKind = options?.platform ?? hostPlatform;
  const pathApi = getPathApi(platform);
  const env: EnvMap = options?.env ?? process.env;
  const homeDir = resolveHomeDir(options, env, platform, pathApi);

  const explicitCwd = readNonEmpty(options?.cwd);
  const baseDir =
    explicitCwd !== null
      ? resolvePathValue(explicitCwd, homeDir, homeDir, pathApi)
      : platform === hostPlatform
        ? pathApi.normalize(process.cwd())
        : homeDir;

  const rawWorkspaceDir = readNonEmpty(options?.workspaceDir);
  const workspaceDir =
    rawWorkspaceDir !== null
      ? resolvePathValue(rawWorkspaceDir, homeDir, baseDir, pathApi)
      : null;

  const xdgDataHome = readNonEmpty(env["XDG_DATA_HOME"]);
  const xdgStateHome = readNonEmpty(env["XDG_STATE_HOME"]);
  const xdgConfigHome = readNonEmpty(env["XDG_CONFIG_HOME"]);

  const localAppData =
    readNonEmpty(env["LOCALAPPDATA"]) ??
    pathApi.join(homeDir, "AppData", "Local");
  const appData =
    readNonEmpty(env["APPDATA"]) ??
    pathApi.join(homeDir, "AppData", "Roaming");

  const opencodeDataDir =
    xdgDataHome !== null
      ? pathApi.join(
          resolvePathValue(xdgDataHome, homeDir, baseDir, pathApi),
          "opencode",
        )
      : platform === "win32"
        ? pathApi.join(
            resolvePathValue(localAppData, homeDir, baseDir, pathApi),
            "opencode",
          )
        : platform === "darwin"
          ? pathApi.join(
              homeDir,
              "Library",
              "Application Support",
              "opencode",
            )
          : pathApi.join(homeDir, ".local", "share", "opencode");

  const opencodeStateDir =
    xdgStateHome !== null
      ? pathApi.join(
          resolvePathValue(xdgStateHome, homeDir, baseDir, pathApi),
          "opencode",
        )
      : platform === "win32"
        ? pathApi.join(
            resolvePathValue(localAppData, homeDir, baseDir, pathApi),
            "opencode",
            "state",
          )
        : platform === "darwin"
          ? pathApi.join(
              homeDir,
              "Library",
              "Application Support",
              "opencode",
              "state",
            )
          : pathApi.join(homeDir, ".local", "state", "opencode");

  const opencodeConfigDirEnv = readNonEmpty(env["OPENCODE_CONFIG_DIR"]);
  const opencodeConfigDir =
    opencodeConfigDirEnv !== null
      ? resolvePathValue(opencodeConfigDirEnv, homeDir, baseDir, pathApi)
      : xdgConfigHome !== null
        ? pathApi.join(
            resolvePathValue(xdgConfigHome, homeDir, baseDir, pathApi),
            "opencode",
          )
        : platform === "win32"
          ? pathApi.join(
              resolvePathValue(appData, homeDir, baseDir, pathApi),
              "opencode",
            )
          : pathApi.join(homeDir, ".config", "opencode");

  const flagDbPath = readNonEmpty(options?.dbPath);
  const envDbPath = readNonEmpty(env["OPENCODE_DB_PATH"]);
  const envDbLegacy = readNonEmpty(env["OPENCODE_DB"]);

  let opencodeDbPath: string;
  let opencodeDbSource: OpenCodeDbSource;

  if (flagDbPath !== null) {
    opencodeDbPath = resolvePathValue(flagDbPath, homeDir, baseDir, pathApi);
    opencodeDbSource = "flag";
  } else if (envDbPath !== null) {
    opencodeDbPath = resolvePathValue(envDbPath, homeDir, baseDir, pathApi);
    opencodeDbSource = "env:OPENCODE_DB_PATH";
  } else if (envDbLegacy !== null) {
    opencodeDbPath =
      envDbLegacy === ":memory:"
        ? ":memory:"
        : resolvePathValue(envDbLegacy, homeDir, opencodeDataDir, pathApi);
    opencodeDbSource = "env:OPENCODE_DB";
  } else if (xdgDataHome !== null) {
    opencodeDbPath = pathApi.join(opencodeDataDir, "opencode.db");
    opencodeDbSource = "xdg";
  } else {
    opencodeDbPath = pathApi.join(opencodeDataDir, "opencode.db");
    opencodeDbSource = "default";
  }

  const defaultJsonConfig = pathApi.join(opencodeConfigDir, "opencode.json");
  const defaultJsoncConfig = pathApi.join(opencodeConfigDir, "opencode.jsonc");
  const envOpencodeConfig = readNonEmpty(env["OPENCODE_CONFIG"]);
  const opencodeConfigFile =
    envOpencodeConfig !== null
      ? resolvePathValue(envOpencodeConfig, homeDir, baseDir, pathApi)
      : defaultJsonConfig;

  const opencodeConfigCandidates =
    envOpencodeConfig !== null
      ? dedupeStrings([
          opencodeConfigFile,
          defaultJsonConfig,
          defaultJsoncConfig,
        ])
      : dedupeStrings([defaultJsonConfig, defaultJsoncConfig]);

  const opencodeServiceCandidates: readonly ServiceFileCandidate[] =
    dedupeByPath([
      {
        path: pathApi.join(opencodeStateDir, "service.json"),
        source: "state" as const,
      },
      {
        path: pathApi.join(opencodeConfigDir, "service.json"),
        source: "config" as const,
      },
    ]);

  const disableClaudeSkills =
    isTruthyEnvFlag(env["OPENCODE_DISABLE_CLAUDE_CODE_SKILLS"]) ||
    isTruthyEnvFlag(env["OPENCODE_DISABLE_CLAUDE_CODE"]);

  const opencodeSkillList: string[] = [
    pathApi.join(opencodeConfigDir, "skill"),
    pathApi.join(opencodeConfigDir, "skills"),
  ];
  if (!disableClaudeSkills) {
    opencodeSkillList.push(pathApi.join(homeDir, ".claude", "skills"));
  }
  opencodeSkillList.push(pathApi.join(homeDir, ".agents", "skills"));

  if (workspaceDir !== null) {
    opencodeSkillList.push(pathApi.join(workspaceDir, ".opencode", "skill"));
    opencodeSkillList.push(pathApi.join(workspaceDir, ".opencode", "skills"));
    if (!disableClaudeSkills) {
      opencodeSkillList.push(pathApi.join(workspaceDir, ".claude", "skills"));
    }
    opencodeSkillList.push(pathApi.join(workspaceDir, ".agents", "skills"));
  }

  const antigravityConfigDir = pathApi.join(homeDir, ".gemini", "config");
  const envAntigravityHome = readNonEmpty(env["ANTIGRAVITY_HOME"]);
  const antigravityHomeDir =
    envAntigravityHome !== null
      ? resolvePathValue(envAntigravityHome, homeDir, baseDir, pathApi)
      : pathApi.join(homeDir, ".gemini", "antigravity");

  const antigravityMcpConfigCandidates: readonly McpConfigCandidate[] =
    dedupeByPath([
      {
        path: pathApi.join(antigravityConfigDir, "mcp_config.json"),
        source: "canonical" as const,
      },
      {
        path: pathApi.join(antigravityHomeDir, "mcp_config.json"),
        source: "fallback" as const,
      },
    ]);

  const antigravitySkillRoots = dedupeStrings([
    pathApi.join(antigravityConfigDir, "skills"),
    pathApi.join(antigravityHomeDir, "skills"),
  ]);

  const antigravityPluginRoots = dedupeStrings([
    pathApi.join(antigravityConfigDir, "plugins"),
  ]);

  const sharedSkillList: string[] = [
    pathApi.join(homeDir, ".agents", "skills"),
  ];
  if (workspaceDir !== null) {
    sharedSkillList.push(pathApi.join(workspaceDir, ".agents", "skills"));
  }

  return {
    platform,
    homeDir,
    workspaceDir,
    opencodeDbPath,
    opencodeDbSource,
    opencodeDataDir,
    opencodeStateDir,
    opencodeConfigDir,
    opencodeConfigFile,
    opencodeConfigCandidates,
    opencodeServiceCandidates,
    opencodeSkillRoots: dedupeStrings(opencodeSkillList),
    antigravityConfigDir,
    antigravityHomeDir,
    antigravityMcpConfigCandidates,
    antigravitySkillRoots,
    antigravityPluginRoots,
    sharedSkillRoots: dedupeStrings(sharedSkillList),
  };
}
