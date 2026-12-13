import { existsSync, readFileSync, statSync } from "node:fs";

import {
  CONNECTOR_MANIFEST,
  type ConnectorManifest,
} from "../manifest.ts";
import { OpenCodeRepository } from "../opencode/repository.ts";
import { resolveConnectorPaths } from "../paths.ts";
import {
  createEmptyRedactionStats,
  mergeRedactionStats,
  redactText,
} from "../redaction.ts";
import { openReadOnlyDatabaseSync } from "../sqlite/adapter.ts";
import type {
  ConfigServiceInfo,
  DbDiscoveryInfo,
  LiveStatusDiscovery,
  PathResolutionOptions,
  RedactionOptions,
  RedactionStats,
  ServiceDiscoveryInfo,
  StateServiceInfo,
} from "../types.ts";
import { asBoolean, asNumber, asString, isRecord } from "../utils/narrow.ts";

export interface StatusDiscoveryOptions {
  readonly manifestOnly?: boolean | undefined;
  readonly paths?: PathResolutionOptions | undefined;
  readonly redaction?: RedactionOptions | undefined;
}

export interface StatusReport {
  readonly ok: true;
  readonly mode: "manifest" | "status";
  readonly phase: 1;
  readonly readiness: "phase-1-readonly";
  readonly hostDbAccessed: boolean;
  readonly manifest: ConnectorManifest;
  readonly discovery?: LiveStatusDiscovery | undefined;
}

function redactStr(
  value: string,
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): string {
  const res = redactText(value, redactionOptions);
  statsBucket.push(res.stats);
  return res.value;
}

function probeStateServiceFile(
  filePath: string,
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): StateServiceInfo {
  const safePath = redactStr(filePath, redactionOptions, statsBucket);
  if (!existsSync(filePath)) {
    return {
      found: false,
      path: safePath,
      id: null,
      pid: null,
      url: null,
      version: null,
      warning: null,
    };
  }

  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return {
        found: true,
        path: safePath,
        id: null,
        pid: null,
        url: null,
        version: null,
        warning: "State service.json did not contain a JSON object.",
      };
    }

    // Read ONLY non-secret whitelisted fields (id, pid, url, version); strip/ignore password completely.
    const rawId = asString(parsed["id"]);
    const pid = asNumber(parsed["pid"]);
    const rawUrl = asString(parsed["url"]);
    const rawVersion = asString(parsed["version"]);

    return {
      found: true,
      path: safePath,
      id:
        rawId !== null
          ? redactStr(rawId, redactionOptions, statsBucket)
          : null,
      pid,
      url:
        rawUrl !== null
          ? redactStr(rawUrl, redactionOptions, statsBucket)
          : null,
      version:
        rawVersion !== null
          ? redactStr(rawVersion, redactionOptions, statsBucket)
          : null,
      warning: null,
    };
  } catch (error) {
    const safeWarning =
      error instanceof SyntaxError
        ? "Failed to parse state service.json: invalid JSON syntax."
        : redactStr(
            `Failed to parse state service.json: ${error instanceof Error ? error.message : String(error)}`,
            redactionOptions,
            statsBucket,
          );
    return {
      found: true,
      path: safePath,
      id: null,
      pid: null,
      url: null,
      version: null,
      warning: safeWarning,
    };
  }
}

function probeConfigServiceFile(
  filePath: string,
  redactionOptions: RedactionOptions,
  statsBucket: RedactionStats[],
): ConfigServiceInfo {
  const safePath = redactStr(filePath, redactionOptions, statsBucket);
  if (!existsSync(filePath)) {
    return {
      found: false,
      path: safePath,
      disabled: null,
      remote: null,
      hostname: null,
      port: null,
      warning: null,
    };
  }

  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return {
        found: true,
        path: safePath,
        disabled: null,
        remote: null,
        hostname: null,
        port: null,
        warning: "Config service.json did not contain a JSON object.",
      };
    }

    // Read ONLY non-secret whitelisted fields (disabled, remote, hostname, port); strip/ignore password & env values completely.
    const disabled = asBoolean(parsed["disabled"]);
    const remote = asBoolean(parsed["remote"]);
    const rawHostname = asString(parsed["hostname"]);
    const port = asNumber(parsed["port"]);

    return {
      found: true,
      path: safePath,
      disabled,
      remote,
      hostname:
        rawHostname !== null
          ? redactStr(rawHostname, redactionOptions, statsBucket)
          : null,
      port,
      warning: null,
    };
  } catch (error) {
    const safeWarning =
      error instanceof SyntaxError
        ? "Failed to parse config service.json: invalid JSON syntax."
        : redactStr(
            `Failed to parse config service.json: ${error instanceof Error ? error.message : String(error)}`,
            redactionOptions,
            statsBucket,
          );
    return {
      found: true,
      path: safePath,
      disabled: null,
      remote: null,
      hostname: null,
      port: null,
      warning: safeWarning,
    };
  }
}

export function collectStatusReport(
  options?: StatusDiscoveryOptions,
): StatusReport {
  if (options?.manifestOnly === true) {
    return {
      ok: true,
      mode: "manifest",
      phase: 1,
      readiness: "phase-1-readonly",
      hostDbAccessed: false,
      manifest: CONNECTOR_MANIFEST,
    };
  }

  const paths = resolveConnectorPaths(options?.paths);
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

  const statsBucket: RedactionStats[] = [];
  const safeDbPath = redactStr(
    paths.opencodeDbPath,
    redactionOptions,
    statsBucket,
  );

  let hostDbAccessed = false;
  let dbInfo: DbDiscoveryInfo;

  if (!existsSync(paths.opencodeDbPath)) {
    dbInfo = {
      path: safeDbPath,
      source: paths.opencodeDbSource,
      exists: false,
      readable: false,
      driver: null,
      sizeBytes: null,
      capabilities: null,
      counts: null,
      error: null,
    };
  } else {
    let sizeBytes: number | null = null;
    let statError: string | null = null;
    try {
      const stats = statSync(paths.opencodeDbPath);
      if (stats.isFile()) {
        sizeBytes = stats.size;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      statError = redactStr(detail, redactionOptions, statsBucket);
    }

    if (statError !== null) {
      dbInfo = {
        path: safeDbPath,
        source: paths.opencodeDbSource,
        exists: true,
        readable: false,
        driver: null,
        sizeBytes: null,
        capabilities: null,
        counts: null,
        error: statError,
      };
    } else {
      let dbHandle = null;
      try {
        dbHandle = openReadOnlyDatabaseSync(paths.opencodeDbPath);
        hostDbAccessed = true;
        const repo = new OpenCodeRepository(dbHandle);
        const counts = repo.getCoreTableCounts();
        dbInfo = {
          path: safeDbPath,
          source: paths.opencodeDbSource,
          exists: true,
          readable: true,
          driver: dbHandle.driver,
          sizeBytes,
          capabilities: repo.capabilities,
          counts,
          error: null,
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        dbInfo = {
          path: safeDbPath,
          source: paths.opencodeDbSource,
          exists: true,
          readable: false,
          driver: null,
          sizeBytes,
          capabilities: null,
          counts: null,
          error: redactStr(detail, redactionOptions, statsBucket),
        };
      } finally {
        if (dbHandle !== null) {
          dbHandle.close();
        }
      }
    }
  }

  const stateCandidate =
    paths.opencodeServiceCandidates.find((c) => c.source === "state")?.path ??
    `${paths.opencodeStateDir}/service.json`;
  const configCandidate =
    paths.opencodeServiceCandidates.find((c) => c.source === "config")?.path ??
    `${paths.opencodeConfigDir}/service.json`;

  const stateService = probeStateServiceFile(
    stateCandidate,
    redactionOptions,
    statsBucket,
  );
  const configService = probeConfigServiceFile(
    configCandidate,
    redactionOptions,
    statsBucket,
  );

  const serviceInfo: ServiceDiscoveryInfo = {
    found: stateService.found || configService.found,
    activeSource: stateService.found
      ? "state"
      : configService.found
        ? "config"
        : null,
    state: stateService,
    config: configService,
  };

  const redaction =
    statsBucket.length === 0
      ? createEmptyRedactionStats(redactionOptions.strict ?? true)
      : mergeRedactionStats(...statsBucket);

  const discovery: LiveStatusDiscovery = {
    hostDbAccessed,
    db: dbInfo,
    service: serviceInfo,
    redaction,
  };

  return {
    ok: true,
    mode: "status",
    phase: 1,
    readiness: "phase-1-readonly",
    hostDbAccessed,
    manifest: CONNECTOR_MANIFEST,
    discovery,
  };
}
