import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { redactOptionalText } from "../redaction.ts";
import type {
  McpMismatch,
  McpParitySummary,
  McpServerEntry,
  RedactionOptions,
  RedactionStats,
  ResolvedPaths,
} from "../types.ts";
import {
  asBoolean,
  asString,
  isRecord,
  type UnknownRecord,
} from "../utils/narrow.ts";

export interface LoadedOpenCodeConfig {
  readonly path: string;
  readonly scope: "global" | "project";
  readonly data: UnknownRecord;
}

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

export function parseJsoncFile(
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
      redactOptionalText(
        `Failed to read config file ${filePath}: ${detail}`,
        redactionOptions,
        statsBucket,
      ).value,
    );
    return null;
  }

  try {
    const cleaned = stripJsonCommentsAndTrailingCommas(raw);
    const parsed: unknown = JSON.parse(cleaned);
    if (!isRecord(parsed)) {
      warnings.push(
        redactOptionalText(
          `Expected JSON object in ${filePath}.`,
          redactionOptions,
          statsBucket,
        ).value,
      );
      return null;
    }
    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) {
      const safePath = redactOptionalText(
        filePath,
        redactionOptions,
        statsBucket,
      ).value;
      warnings.push(
        `Malformed JSON/JSONC in ${safePath}: invalid JSON syntax.`,
      );
    } else {
      const detail = error instanceof Error ? error.message : String(error);
      warnings.push(
        redactOptionalText(
          `Malformed JSON/JSONC in ${filePath}: ${detail}`,
          redactionOptions,
          statsBucket,
        ).value,
      );
    }
    return null;
  }
}

export function loadOpenCodeConfigs(
  paths: ResolvedPaths,
  warnings: string[],
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): readonly LoadedOpenCodeConfig[] {
  const loaded: LoadedOpenCodeConfig[] = [];
  for (const candidate of paths.opencodeConfigCandidates) {
    if (existsSync(candidate)) {
      const parsed = parseJsoncFile(
        candidate,
        warnings,
        redactionOptions,
        statsBucket,
      );
      if (parsed !== null) {
        loaded.push({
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
          loaded.push({
            path: candidate,
            scope: "project",
            data: parsed,
          });
        }
      }
    }
  }

  return loaded;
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
        rawArgv.push(
          redactOptionalText(item, redactionOptions, statsBucket).value,
        );
      }
    }
  } else if (typeof rawCommand === "string" && rawCommand.length > 0) {
    rawArgv.push(
      redactOptionalText(rawCommand, redactionOptions, statsBucket).value,
    );
    const rawArgs = entry["args"];
    if (Array.isArray(rawArgs)) {
      for (const item of rawArgs) {
        if (typeof item === "string") {
          rawArgv.push(
            redactOptionalText(item, redactionOptions, statsBucket).value,
          );
        }
      }
    }
  }

  const rawUrl = asString(entry["serverUrl"]) ?? asString(entry["url"]);
  const url = redactOptionalText(rawUrl, redactionOptions, statsBucket).value;

  const rawCwd = asString(entry["cwd"]);
  const cwd = redactOptionalText(rawCwd, redactionOptions, statsBucket).value;

  const transport = normalizeTransport(
    asString(entry["type"]),
    url !== null,
    rawArgv.length > 0,
  );

  return {
    name: redactOptionalText(name, redactionOptions, statsBucket).value,
    platform,
    scope,
    sourcePath: redactOptionalText(sourcePath, redactionOptions, statsBucket)
      .value,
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

export function collectMcpParitySummary(
  paths: ResolvedPaths,
  loadedOpenCodeConfigs: readonly LoadedOpenCodeConfig[],
  warnings: string[],
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): McpParitySummary {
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

  return {
    antigravity: agMcpList,
    opencode: ocMcpList,
    shared: sharedMcpNames,
    antigravityOnly: agOnlyMcpNames,
    opencodeOnly: ocOnlyMcpNames,
    mismatches,
  };
}
