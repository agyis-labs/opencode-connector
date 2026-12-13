import { describe, expect, test } from "bun:test";

import { resolveConnectorPaths } from "../src/paths.ts";

describe("resolveConnectorPaths", () => {
  test("resolves Linux defaults without touching live environment", () => {
    const paths = resolveConnectorPaths({
      platform: "linux",
      homeDir: "/home/example",
      env: {},
    });

    expect(paths.platform).toBe("linux");
    expect(paths.homeDir).toBe("/home/example");
    expect(paths.workspaceDir).toBeNull();
    expect(paths.opencodeDbSource).toBe("default");
    expect(paths.opencodeDataDir).toBe("/home/example/.local/share/opencode");
    expect(paths.opencodeDbPath).toBe(
      "/home/example/.local/share/opencode/opencode.db",
    );
    expect(paths.opencodeStateDir).toBe("/home/example/.local/state/opencode");
    expect(paths.opencodeConfigDir).toBe("/home/example/.config/opencode");
    expect(paths.opencodeConfigFile).toBe(
      "/home/example/.config/opencode/opencode.json",
    );
    expect(paths.opencodeConfigCandidates).toEqual([
      "/home/example/.config/opencode/opencode.json",
      "/home/example/.config/opencode/opencode.jsonc",
    ]);
    expect(paths.opencodeServiceCandidates).toEqual([
      {
        path: "/home/example/.local/state/opencode/service.json",
        source: "state",
      },
      {
        path: "/home/example/.config/opencode/service.json",
        source: "config",
      },
    ]);
    expect(paths.opencodeSkillRoots).toEqual([
      "/home/example/.config/opencode/skill",
      "/home/example/.config/opencode/skills",
      "/home/example/.claude/skills",
      "/home/example/.agents/skills",
    ]);
    expect(paths.antigravityConfigDir).toBe("/home/example/.gemini/config");
    expect(paths.antigravityHomeDir).toBe("/home/example/.gemini/antigravity");
    expect(paths.antigravityMcpConfigCandidates).toEqual([
      {
        path: "/home/example/.gemini/config/mcp_config.json",
        source: "canonical",
      },
      {
        path: "/home/example/.gemini/antigravity/mcp_config.json",
        source: "fallback",
      },
    ]);
    expect(paths.antigravitySkillRoots).toEqual([
      "/home/example/.gemini/config/skills",
      "/home/example/.gemini/antigravity/skills",
    ]);
    expect(paths.antigravityPluginRoots).toEqual([
      "/home/example/.gemini/config/plugins",
    ]);
    expect(paths.sharedSkillRoots).toEqual(["/home/example/.agents/skills"]);
  });

  test("resolves macOS defaults and honors XDG overrides", () => {
    const macDefaults = resolveConnectorPaths({
      platform: "darwin",
      homeDir: "/Users/example",
      env: {},
    });

    expect(macDefaults.opencodeDbSource).toBe("default");
    expect(macDefaults.opencodeDataDir).toBe(
      "/Users/example/Library/Application Support/opencode",
    );
    expect(macDefaults.opencodeDbPath).toBe(
      "/Users/example/Library/Application Support/opencode/opencode.db",
    );
    expect(macDefaults.opencodeConfigDir).toBe(
      "/Users/example/.config/opencode",
    );

    const macXdg = resolveConnectorPaths({
      platform: "darwin",
      homeDir: "/Users/example",
      env: {
        XDG_DATA_HOME: "/Users/example/.xdg/data",
        XDG_STATE_HOME: "/Users/example/.xdg/state",
        XDG_CONFIG_HOME: "/Users/example/.xdg/config",
      },
    });

    expect(macXdg.opencodeDbSource).toBe("xdg");
    expect(macXdg.opencodeDbPath).toBe(
      "/Users/example/.xdg/data/opencode/opencode.db",
    );
    expect(macXdg.opencodeStateDir).toBe("/Users/example/.xdg/state/opencode");
    expect(macXdg.opencodeConfigDir).toBe(
      "/Users/example/.xdg/config/opencode",
    );
  });

  test("resolves Windows paths cleanly using win32 separators even when run on Linux", () => {
    const winWithAppData = resolveConnectorPaths({
      platform: "win32",
      env: {
        USERPROFILE: "C:\\Users\\example",
        LOCALAPPDATA: "C:\\Users\\example\\AppData\\Local",
        APPDATA: "C:\\Users\\example\\AppData\\Roaming",
      },
    });

    expect(winWithAppData.homeDir).toBe("C:\\Users\\example");
    expect(winWithAppData.opencodeDbSource).toBe("default");
    expect(winWithAppData.opencodeDbPath).toBe(
      "C:\\Users\\example\\AppData\\Local\\opencode\\opencode.db",
    );
    expect(winWithAppData.opencodeConfigDir).toBe(
      "C:\\Users\\example\\AppData\\Roaming\\opencode",
    );
    expect(winWithAppData.antigravityMcpConfigCandidates).toEqual([
      {
        path: "C:\\Users\\example\\.gemini\\config\\mcp_config.json",
        source: "canonical",
      },
      {
        path: "C:\\Users\\example\\.gemini\\antigravity\\mcp_config.json",
        source: "fallback",
      },
    ]);

    const winFallback = resolveConnectorPaths({
      platform: "win32",
      homeDir: "C:\\Users\\example",
      env: {},
    });
    expect(winFallback.opencodeDbPath).toBe(
      "C:\\Users\\example\\AppData\\Local\\opencode\\opencode.db",
    );
  });

  test("enforces exact DB precedence: flag > OPENCODE_DB_PATH > OPENCODE_DB > XDG_DATA_HOME > default", () => {
    const fullEnv = {
      OPENCODE_DB_PATH: "/env/primary/opencode.db",
      OPENCODE_DB: "/env/legacy/opencode.db",
      XDG_DATA_HOME: "/env/xdg-data",
    };

    const fromFlag = resolveConnectorPaths({
      platform: "linux",
      homeDir: "/home/example",
      dbPath: "~/custom/flag.db",
      env: fullEnv,
    });
    expect(fromFlag.opencodeDbSource).toBe("flag");
    expect(fromFlag.opencodeDbPath).toBe("/home/example/custom/flag.db");

    const fromEnvPrimary = resolveConnectorPaths({
      platform: "linux",
      homeDir: "/home/example",
      env: fullEnv,
    });
    expect(fromEnvPrimary.opencodeDbSource).toBe("env:OPENCODE_DB_PATH");
    expect(fromEnvPrimary.opencodeDbPath).toBe("/env/primary/opencode.db");

    const fromEnvLegacy = resolveConnectorPaths({
      platform: "linux",
      homeDir: "/home/example",
      env: {
        OPENCODE_DB: "/env/legacy/opencode.db",
        XDG_DATA_HOME: "/env/xdg-data",
      },
    });
    expect(fromEnvLegacy.opencodeDbSource).toBe("env:OPENCODE_DB");
    expect(fromEnvLegacy.opencodeDbPath).toBe("/env/legacy/opencode.db");

    const fromXdg = resolveConnectorPaths({
      platform: "linux",
      homeDir: "/home/example",
      env: { XDG_DATA_HOME: "/env/xdg-data" },
    });
    expect(fromXdg.opencodeDbSource).toBe("xdg");
    expect(fromXdg.opencodeDbPath).toBe("/env/xdg-data/opencode/opencode.db");
  });

  test("honors OPENCODE_CONFIG, OPENCODE_CONFIG_DIR, OPENCODE_DISABLE_CLAUDE_CODE_SKILLS, ANTIGRAVITY_HOME, and workspaceDir", () => {
    const paths = resolveConnectorPaths({
      platform: "linux",
      homeDir: "/home/example",
      workspaceDir: "repos/demo",
      cwd: "/home/example/work",
      env: {
        OPENCODE_CONFIG_DIR: "/home/example/custom-oc-cfg",
        OPENCODE_CONFIG: "/home/example/override.jsonc",
        OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "true",
        ANTIGRAVITY_HOME: "/home/example/alt-agy",
      },
    });

    expect(paths.workspaceDir).toBe("/home/example/work/repos/demo");
    expect(paths.opencodeConfigDir).toBe("/home/example/custom-oc-cfg");
    expect(paths.opencodeConfigFile).toBe("/home/example/override.jsonc");
    expect(paths.opencodeConfigCandidates).toEqual([
      "/home/example/override.jsonc",
      "/home/example/custom-oc-cfg/opencode.json",
      "/home/example/custom-oc-cfg/opencode.jsonc",
    ]);
    expect(paths.opencodeSkillRoots).toEqual([
      "/home/example/custom-oc-cfg/skill",
      "/home/example/custom-oc-cfg/skills",
      "/home/example/.agents/skills",
      "/home/example/work/repos/demo/.opencode/skill",
      "/home/example/work/repos/demo/.opencode/skills",
      "/home/example/work/repos/demo/.agents/skills",
    ]);
    expect(paths.sharedSkillRoots).toEqual([
      "/home/example/.agents/skills",
      "/home/example/work/repos/demo/.agents/skills",
    ]);
    expect(paths.antigravityHomeDir).toBe("/home/example/alt-agy");
    expect(paths.antigravityMcpConfigCandidates).toEqual([
      {
        path: "/home/example/.gemini/config/mcp_config.json",
        source: "canonical",
      },
      {
        path: "/home/example/alt-agy/mcp_config.json",
        source: "fallback",
      },
    ]);
  });

  test("resolves relative OPENCODE_DB against opencodeDataDir, preserves :memory:, and honors OPENCODE_DISABLE_CLAUDE_CODE", () => {
    const relEnvDb = resolveConnectorPaths({
      platform: "linux",
      homeDir: "/home/example",
      cwd: "/home/example/work/unrelated",
      env: {
        XDG_DATA_HOME: "/home/example/.xdg/data",
        OPENCODE_DB: "dev/custom.db",
      },
    });
    expect(relEnvDb.opencodeDbSource).toBe("env:OPENCODE_DB");
    expect(relEnvDb.opencodeDbPath).toBe(
      "/home/example/.xdg/data/opencode/dev/custom.db",
    );

    const memoryDb = resolveConnectorPaths({
      platform: "linux",
      homeDir: "/home/example",
      env: {
        OPENCODE_DB: ":memory:",
      },
    });
    expect(memoryDb.opencodeDbSource).toBe("env:OPENCODE_DB");
    expect(memoryDb.opencodeDbPath).toBe(":memory:");

    const relOverrideDb = resolveConnectorPaths({
      platform: "linux",
      homeDir: "/home/example",
      cwd: "/home/example/work/repo",
      env: {
        OPENCODE_DB_PATH: "local/override.db",
      },
    });
    expect(relOverrideDb.opencodeDbSource).toBe("env:OPENCODE_DB_PATH");
    expect(relOverrideDb.opencodeDbPath).toBe(
      "/home/example/work/repo/local/override.db",
    );

    const disableAllClaude = resolveConnectorPaths({
      platform: "linux",
      homeDir: "/home/example",
      workspaceDir: "/home/example/work/repo",
      env: {
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
      },
    });
    expect(disableAllClaude.opencodeSkillRoots).toEqual([
      "/home/example/.config/opencode/skill",
      "/home/example/.config/opencode/skills",
      "/home/example/.agents/skills",
      "/home/example/work/repo/.opencode/skill",
      "/home/example/work/repo/.opencode/skills",
      "/home/example/work/repo/.agents/skills",
    ]);
    expect(
      disableAllClaude.opencodeSkillRoots.some((root) =>
        root.includes(".claude"),
      ),
    ).toBe(false);
    expect(disableAllClaude.opencodeSkillRoots).toContain(
      "/home/example/.agents/skills",
    );
    expect(disableAllClaude.opencodeSkillRoots).toContain(
      "/home/example/work/repo/.agents/skills",
    );
  });
});
