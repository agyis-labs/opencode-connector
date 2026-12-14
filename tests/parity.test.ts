import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  inspectParity,
  stripJsonCommentsAndTrailingCommas,
} from "../src/parity/inspector.ts";

let tempRoot = "";
let fakeHome = "";
let fakeWorkspace = "";

const SECRET_ENV_VALUE = "SUPER_SECRET_MCP_ENV_VAL_9988776655";
const SECRET_HEADER_VALUE = "Bearer VerySecretHeaderToken1122334455";
const SECRET_OAUTH_VALUE = "oauth-client-secret-must-never-leak";

function makeXdgEnv(
  homeDir: string,
  extra?: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return {
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
    XDG_STATE_HOME: join(homeDir, ".local", "state"),
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    ...extra,
  };
}

function writeSkillDir(
  baseDir: string,
  skillName: string,
  description: string,
): string {
  const dir = join(baseDir, skillName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: "${description}"\n---\n\n# ${skillName}\n`,
    "utf8",
  );
  return dir;
}

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "agyis-occ-parity-test-"));
  fakeHome = join(tempRoot, "home-user");
  fakeWorkspace = join(tempRoot, "work-repo");

  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(fakeWorkspace, { recursive: true });

  // 1. Shared skills (~/.agents/skills)
  const sharedSkillsDir = join(fakeHome, ".agents", "skills");
  const sharedContext7Dir = writeSkillDir(
    sharedSkillsDir,
    "shared-context7",
    "Context7 library documentation skill",
  );
  writeSkillDir(
    sharedSkillsDir,
    "dup-shadowed",
    "Shared copy of shadowed skill",
  );

  // 2. Antigravity skills (~/.gemini/config/skills + symlinked ~/.gemini/antigravity/skills + plugin skills)
  const agConfigSkillsDir = join(fakeHome, ".gemini", "config", "skills");
  mkdirSync(agConfigSkillsDir, { recursive: true });
  writeSkillDir(agConfigSkillsDir, "ag-only-skill", "Antigravity exclusive skill");
  // Real duplicate copy with same name as shared skill -> MUST flag in shadowedDuplicates
  writeSkillDir(
    agConfigSkillsDir,
    "dup-shadowed",
    "Antigravity duplicate copy",
  );
  // Symlink ~/.gemini/antigravity/skills -> ~/.gemini/config/skills (MUST deduplicate by realpath!)
  mkdirSync(join(fakeHome, ".gemini", "antigravity"), { recursive: true });
  symlinkSync(
    agConfigSkillsDir,
    join(fakeHome, ".gemini", "antigravity", "skills"),
    "dir",
  );

  // Antigravity plugin skill
  const agPluginSkills = join(
    fakeHome,
    ".gemini",
    "config",
    "plugins",
    "demo-plugin",
    "skills",
  );
  writeSkillDir(agPluginSkills, "ag-plugin-skill", "Loaded from plugin");

  // 3. OpenCode skills (singular skill/, plural skills/, ~/.claude/skills, workspace .opencode/skill & .opencode/skills)
  const ocSingularSkills = join(fakeHome, ".config", "opencode", "skill");
  const ocPluralSkills = join(fakeHome, ".config", "opencode", "skills");
  mkdirSync(ocSingularSkills, { recursive: true });
  mkdirSync(ocPluralSkills, { recursive: true });

  // Symlink to shared-context7 (same realpath -> MUST NOT flag as shadowed duplicate!)
  symlinkSync(
    sharedContext7Dir,
    join(ocPluralSkills, "shared-context7"),
    "dir",
  );
  // Depth-0 root .md file when SKILL.md is absent in root
  writeFileSync(
    join(ocSingularSkills, "flat-root-guide.md"),
    "---\ndescription: Depth-0 markdown skill\n---\n\n# Guide\n",
    "utf8",
  );

  // ~/.claude/skills entry
  const claudeSkillsDir = join(fakeHome, ".claude", "skills");
  writeSkillDir(claudeSkillsDir, "claude-compat-skill", "Claude compatible skill");

  // Workspace .opencode/skill & .opencode/skills
  writeSkillDir(
    join(fakeWorkspace, ".opencode", "skill"),
    "ws-singular-skill",
    "Workspace singular skill dir",
  );
  writeSkillDir(
    join(fakeWorkspace, ".opencode", "skills"),
    "ws-plural-skill",
    "Workspace plural skills dir",
  );

  // 4. Antigravity MCP config (~/.gemini/config/mcp_config.json)
  writeFileSync(
    join(fakeHome, ".gemini", "config", "mcp_config.json"),
    JSON.stringify(
      {
        mcpServers: {
          context7: {
            command: "npx",
            args: ["-y", "@upstash/context7-mcp"],
            env: {
              CONTEXT7_API_KEY: SECRET_ENV_VALUE,
            },
          },
          "mismatch-srv": {
            command: "node",
            args: [join(fakeHome, "bin", "old-server.js")],
            disabled: false,
            env: {
              API_TOKEN: SECRET_ENV_VALUE,
              EXTRA_AG_VAR: "ag-only-secret",
            },
          },
          "ag-only-mcp": {
            command: "uvx",
            args: ["ag-tool"],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  // 5. OpenCode global config (~/.config/opencode/opencode.jsonc) with comments, trailing commas, v2 mcp.servers & legacy flat mcp
  writeFileSync(
    join(fakeHome, ".config", "opencode", "opencode.jsonc"),
    `{
      // Global OpenCode JSONC config with URLs inside strings
      "skills": [
        "https://skills.example.test/packs/remote-pack/SKILL.md",
      ],
      /* Block comment before mcp section */
      "mcp": {
        "legacy-flat-srv": {
          "type": "local",
          "command": ["bun", "run", "legacy.ts"],
          "enabled": false, // legacy enabled: false -> disabled: true
        },
        "servers": {
          "context7": {
            "type": "local",
            "command": ["npx", "-y", "@upstash/context7-mcp"],
            "environment": {
              "CONTEXT7_API_KEY": "${SECRET_ENV_VALUE}",
            },
            "timeout": 15000,
            "cwd": ${JSON.stringify(`${fakeHome}/tools`)},
            "pool": { "max": 2 },
            "codemode": true,
            "protocol": "stdio",
            "oauth": { "clientSecret": "${SECRET_OAUTH_VALUE}" },
            "identity": { "subject": "svc" },
          },
          "mismatch-srv": {
            "type": "local",
            "command": ["node", ${JSON.stringify(`${fakeHome}/bin/global-server.js`)}],
            "disabled": false,
          },
          "remote-only-srv": {
            "type": "remote",
            "url": "https://mcp.example.test/v1/sse",
            "headers": {
              "Authorization": "${SECRET_HEADER_VALUE}",
            },
          },
        },
      },
    }`,
    "utf8",
  );

  // 6. Workspace project-local OpenCode override (<workspace>/.opencode/opencode.jsonc)
  // Replaces global "mismatch-srv" wholesale!
  writeFileSync(
    join(fakeWorkspace, ".opencode", "opencode.jsonc"),
    `{
      "mcp": {
        "servers": {
          "mismatch-srv": {
            "type": "remote",
            "url": "https://override.example.test/mcp",
            "disabled": true,
            "environment": {
              "API_TOKEN": "${SECRET_ENV_VALUE}",
            },
          },
        },
      },
    }`,
    "utf8",
  );
});

afterAll(() => {
  if (tempRoot.length > 0) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe("stripJsonCommentsAndTrailingCommas", () => {
  test("strips // comments, /* */ comments, and trailing commas while preserving URLs and escaped quotes in strings", () => {
    const raw = `{
      // single line comment
      "url": "https://example.test/path//keep/*not-a-comment*/",
      "escaped": "quote \\" // still string \\\\",
      /* multi-line
         block comment */
      "list": [
        "a",
        "b", // trailing comma with comment
      ],
      "nested": {
        "ok": true,
      },
    }`;

    const cleaned = stripJsonCommentsAndTrailingCommas(raw);
    const parsed: unknown = JSON.parse(cleaned);
    expect(parsed).toEqual({
      url: "https://example.test/path//keep/*not-a-comment*/",
      escaped: 'quote " // still string \\',
      list: ["a", "b"],
      nested: { ok: true },
    });
  });
});

describe("inspectParity (hermetic isolated temp filesystem)", () => {
  test("inventories skills & MCP servers across Antigravity and OpenCode with zero secret/env-value leakage", () => {
    const report = inspectParity({
      homeDir: fakeHome,
      workspaceDir: fakeWorkspace,
      env: makeXdgEnv(fakeHome),
    });

    // Skills checks
    expect(report.skills.sharedNames).toContain("shared-context7");
    expect(report.skills.sharedNames).toContain("dup-shadowed");
    expect(report.skills.antigravityOnly).toEqual([
      "ag-only-skill",
      "ag-plugin-skill",
    ]);
    expect(report.skills.opencodeOnly).toEqual([
      "claude-compat-skill",
      "flat-root-guide",
      "remote-pack",
      "ws-plural-skill",
      "ws-singular-skill",
    ]);

    // Symlink to shared-context7 is NOT a duplicate; real copy dup-shadowed IS flagged!
    expect(report.skills.shadowedDuplicates).toEqual(["dup-shadowed"]);
    const dupSharedEntry = report.skills.shared.find(
      (s) => s.name === "dup-shadowed",
    );
    expect(dupSharedEntry?.shadowedBy.length).toBe(1);

    // Antigravity symlinked skills dir deduplicated by realpath (only 1 ag-only-skill)
    expect(
      report.skills.antigravity.filter((s) => s.name === "ag-only-skill"),
    ).toHaveLength(1);

    // Depth-0 root .md file parsed cleanly
    const flatGuide = report.skills.opencode.find(
      (s) => s.name === "flat-root-guide",
    );
    expect(flatGuide?.description).toBe("Depth-0 markdown skill");

    // Remote skill URL surfaced cleanly with zero network calls
    const remoteSkill = report.skills.opencode.find(
      (s) => s.name === "remote-pack",
    );
    expect(remoteSkill?.source).toBe("opencode-remote-url");
    expect(remoteSkill?.scope).toBe("remote");
    expect(remoteSkill?.path).toBe(
      "https://skills.example.test/packs/remote-pack/SKILL.md",
    );

    // MCP checks
    expect(report.mcp.shared).toEqual(["context7", "mismatch-srv"]);
    expect(report.mcp.antigravityOnly).toEqual(["ag-only-mcp"]);
    expect(report.mcp.opencodeOnly).toEqual([
      "legacy-flat-srv",
      "remote-only-srv",
    ]);

    // Legacy flat mcp.<name> with enabled: false normalized to disabled: true
    const legacyFlat = report.mcp.opencode.find(
      (m) => m.name === "legacy-flat-srv",
    );
    expect(legacyFlat?.disabled).toBe(true);
    expect(legacyFlat?.enabled).toBe(false);
    expect(legacyFlat?.argv).toEqual(["bun", "run", "legacy.ts"]);

    // Context7 matches cleanly (no mismatches) and preserves extra OpenCode field names only
    const ocContext7 = report.mcp.opencode.find((m) => m.name === "context7");
    expect(ocContext7?.argv).toEqual(["npx", "-y", "@upstash/context7-mcp"]);
    expect(ocContext7?.envKeys).toEqual(["CONTEXT7_API_KEY"]);
    expect(ocContext7?.extraKeys).toEqual([
      "codemode",
      "cwd",
      "identity",
      "oauth",
      "pool",
      "protocol",
      "timeout",
    ]);
    expect(ocContext7?.cwd).toBe("~/tools");

    // Project override replaced global mismatch-srv wholesale -> triggers all 4 mismatch kinds!
    const ocMismatch = report.mcp.opencode.find(
      (m) => m.name === "mismatch-srv",
    );
    expect(ocMismatch?.scope).toBe("project");
    expect(ocMismatch?.disabled).toBe(true);
    expect(ocMismatch?.transport).toBe("remote");
    expect(ocMismatch?.url).toBe("https://override.example.test/mcp");

    const mismatchKinds = report.mcp.mismatches
      .filter((m) => m.serverName === "mismatch-srv")
      .map((m) => m.kind)
      .sort();
    expect(mismatchKinds).toEqual([
      "argv-mismatch",
      "disabled-mismatch",
      "env-keys-mismatch",
      "transport-mismatch",
    ]);

    // Never synthesize Antigravity remote mappings
    expect(
      report.mcp.antigravity.some((m) => m.name === "remote-only-srv"),
    ).toBe(false);

    // Zero leakage of env values, auth headers, oauth secrets, or raw temp home path!
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(SECRET_ENV_VALUE);
    expect(serialized).not.toContain(SECRET_HEADER_VALUE);
    expect(serialized).not.toContain(SECRET_OAUTH_VALUE);
    expect(serialized).not.toContain("ag-only-secret");
    expect(serialized).not.toContain(fakeHome);
    expect(serialized).not.toContain(fakeWorkspace);
  });

  test("honors OPENCODE_DISABLE_CLAUDE_CODE=true excluding ~/.claude/skills while preserving ~/.agents/skills", () => {
    const report = inspectParity({
      homeDir: fakeHome,
      workspaceDir: fakeWorkspace,
      env: makeXdgEnv(fakeHome, {
        OPENCODE_DISABLE_CLAUDE_CODE: "true",
      }),
    });

    expect(report.skills.opencodeOnly).not.toContain("claude-compat-skill");
    expect(report.skills.sharedNames).toContain("shared-context7");
  });

  test("never echoes unquoted secrets on malformed opencode.jsonc, avoids double-counting skill RedactionStats, handles symlinked SKILL.md, and enforces workspace boundary", () => {
    const isoRoot = mkdtempSync(join(tmpdir(), "agyis-occ-parity-edge-"));
    const isoHome = join(isoRoot, "home");
    const isoWs = join(isoRoot, "repo");
    const malformedCanary = "UNQUOTED_JSONC_CANARY_SECRET_776655";

    try {
      mkdirSync(join(isoHome, ".agents", "skills", "linked-md-skill"), {
        recursive: true,
      });
      mkdirSync(join(isoHome, ".config", "opencode", "skills", "linked-md-skill"), {
        recursive: true,
      });
      mkdirSync(isoWs, { recursive: true });

      const sharedSkillMd = join(
        isoHome,
        ".agents",
        "skills",
        "linked-md-skill",
        "SKILL.md",
      );
      writeFileSync(
        sharedSkillMd,
        "---\nname: linked-md-skill\ndescription: Real directory wrapping symlinked SKILL.md\n---\n",
        "utf8",
      );
      // Real directory in OpenCode skills containing a symlinked SKILL.md -> sharedSkillMd
      symlinkSync(
        sharedSkillMd,
        join(
          isoHome,
          ".config",
          "opencode",
          "skills",
          "linked-md-skill",
          "SKILL.md",
        ),
        "file",
      );

      // Malformed opencode.jsonc with unquoted canary secret
      writeFileSync(
        join(isoHome, ".config", "opencode", "opencode.jsonc"),
        `{ "mcp": { "broken": ${malformedCanary} } }`,
        "utf8",
      );

      const report = inspectParity({
        homeDir: isoHome,
        workspaceDir: isoWs,
        env: makeXdgEnv(isoHome),
      });

      // Malformed JSONC warning MUST NOT leak unquoted canary secret
      expect(report.warnings.some((w) => w.includes("invalid JSON syntax."))).toBe(
        true,
      );
      expect(JSON.stringify(report)).not.toContain(malformedCanary);
      expect(JSON.stringify(report)).not.toContain(isoHome);

      // Symlinked SKILL.md inside real dir MUST resolve to shared SKILL.md and NOT flag as shadowed duplicate
      expect(report.skills.shadowedDuplicates).toEqual([]);
      const ocEntry = report.skills.opencode.find(
        (s) => s.name === "linked-md-skill",
      );
      expect(ocEntry?.isSymlink).toBe(true);
      expect(ocEntry?.resolvedTarget?.replace(/\\/g, "/")).toBe(
        "~/.agents/skills/linked-md-skill/SKILL.md",
      );

      // Exact non-doubled RedactionStats count check in a single-skill isolated home
      const singleHome = join(isoRoot, "single-home");
      writeSkillDir(
        join(singleHome, ".agents", "skills"),
        "single-skill",
        "Single skill stats check",
      );
      const singleReport = inspectParity({
        homeDir: singleHome,
        env: makeXdgEnv(singleHome),
      });
      // Exactly 2 paths anonymized (entry.path + entry.resolvedTarget), never double-counted to 3+
      expect(singleReport.skills.shared).toHaveLength(1);
      expect(singleReport.redaction.pathsAnonymized).toBe(2);

      // Sibling path boundary check: home dir prefixed with workspace name must stay "global" scope
      const wsBase = join(isoRoot, "app");
      const siblingHome = join(isoRoot, "app-sibling");
      mkdirSync(wsBase, { recursive: true });
      writeSkillDir(
        join(siblingHome, ".agents", "skills"),
        "global-not-project",
        "Sibling directory boundary check",
      );
      const boundaryReport = inspectParity({
        homeDir: siblingHome,
        workspaceDir: wsBase,
        env: makeXdgEnv(siblingHome),
      });
      const boundaryEntry = boundaryReport.skills.shared.find(
        (s) => s.name === "global-not-project",
      );
      expect(boundaryEntry?.scope).toBe("global");

      // Symlinked home & workspace aliases (simulates macOS /var -> /private/var and Windows 8.3 RUNNER~1 -> runneradmin)
      const realAliasHome = join(isoRoot, "canonical-home");
      const symlinkAliasHome = join(isoRoot, "symlink-home");
      writeSkillDir(
        join(realAliasHome, ".agents", "skills"),
        "alias-skill",
        "Skill under symlinked home alias",
      );
      symlinkSync(realAliasHome, symlinkAliasHome, "dir");

      const aliasReport = inspectParity({
        homeDir: symlinkAliasHome,
        env: makeXdgEnv(symlinkAliasHome),
      });
      const aliasSerialized = JSON.stringify(aliasReport);
      expect(aliasSerialized).not.toContain(symlinkAliasHome);
      expect(aliasSerialized).not.toContain(realAliasHome);
      const aliasSkill = aliasReport.skills.shared.find(
        (s) => s.name === "alias-skill",
      );
      expect(aliasSkill?.resolvedTarget?.replace(/\\/g, "/")).toBe(
        "~/.agents/skills/alias-skill",
      );
    } finally {
      rmSync(isoRoot, { recursive: true, force: true });
    }
  });
});
