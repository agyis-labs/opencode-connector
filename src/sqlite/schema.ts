import type {
  ReadOnlyDatabase,
  SchemaCapabilities,
  SchemaFlavor,
  SchemaWarning,
  TableSchemaInfo,
} from "../types.ts";

export const ALLOWED_CORE_TABLES = Object.freeze([
  "project",
  "session_v2",
  "session_message",
  "session_part",
  "worktree",
  "kv",
  "session",
  "message",
  "part",
] as const);

export type AllowedCoreTable = (typeof ALLOWED_CORE_TABLES)[number];

export const SENSITIVE_EXCLUDED_TABLES = Object.freeze([
  "account",
  "account_state",
  "control_account",
  "credential",
  "env_secret",
  "machine",
  "blob",
  "blob_ref",
  "blob_v2",
  "codemode_repl_blob",
  "codemode_repl_blob_ref",
  "codemode_repl_session",
  "instruction_blob",
  "space",
  "artifact",
  "job",
  "session_inbox",
  "workspace",
  "permission",
] as const);

const SENSITIVE_TABLE_SET: ReadonlySet<string> = new Set(
  SENSITIVE_EXCLUDED_TABLES,
);

const V2_CORE_TABLES: readonly AllowedCoreTable[] = [
  "project",
  "session_v2",
  "session_message",
  "session_part",
  "worktree",
  "kv",
];

const LEGACY_CORE_TABLES: readonly AllowedCoreTable[] = [
  "project",
  "session",
  "message",
  "part",
];

const EXPECTED_COLUMNS: Readonly<Record<AllowedCoreTable, readonly string[]>> =
  {
    project: [
      "id",
      "worktree",
      "vcs",
      "name",
      "time_created",
      "time_updated",
      "time_initialized",
      "time_active",
      "time_archived",
      "sandboxes",
    ],
    session_v2: [
      "id",
      "project_id",
      "workspace_id",
      "parent_id",
      "fork_session_id",
      "slug",
      "directory",
      "path",
      "title",
      "version",
      "summary_additions",
      "summary_deletions",
      "summary_files",
      "summary_diffs",
      "metadata",
      "cost",
      "tokens_input",
      "tokens_output",
      "tokens_reasoning",
      "tokens_cache_read",
      "tokens_cache_write",
      "agent",
      "model",
      "time_created",
      "time_updated",
      "time_idle",
      "idle_outcome",
      "time_compacting",
      "time_archived",
      "time_suspended",
      "time_busy",
    ],
    session_message: [
      "id",
      "session_id",
      "type",
      "seq",
      "time_created",
      "time_updated",
      "data",
    ],
    session_part: [
      "message_id",
      "session_id",
      "ordinal",
      "type",
      "call_id",
      "time_created",
      "time_updated",
      "data",
    ],
    worktree: ["project_id", "directory", "strategy", "time_created"],
    kv: ["key", "value", "time_created", "time_updated"],
    session: [
      "id",
      "project_id",
      "directory",
      "title",
      "time_created",
      "time_updated",
    ],
    message: ["id", "session_id", "time_created", "time_updated", "data"],
    part: [
      "id",
      "message_id",
      "session_id",
      "time_created",
      "time_updated",
      "data",
    ],
  };

function readStringField(
  row: Readonly<Record<string, unknown>>,
  key: string,
): string | null {
  const value = row[key];
  return typeof value === "string" ? value : null;
}

export function hasTable(
  capabilities: SchemaCapabilities,
  tableName: AllowedCoreTable,
): boolean {
  return capabilities.tables[tableName]?.exists === true;
}

export function getTableColumns(
  capabilities: SchemaCapabilities,
  tableName: AllowedCoreTable,
): readonly string[] {
  return capabilities.tables[tableName]?.columns ?? [];
}

export function hasColumn(
  capabilities: SchemaCapabilities,
  tableName: AllowedCoreTable,
  columnName: string,
): boolean {
  const table = capabilities.tables[tableName];
  if (table === undefined || !table.exists) {
    return false;
  }
  return table.columns.includes(columnName);
}

export function probeSchemaCapabilities(
  db: ReadOnlyDatabase,
): SchemaCapabilities {
  return db.runInReadTransaction(() => {
    const masterRows = db.queryAll(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC;",
    );

    const allTableNames: string[] = [];
    for (const row of masterRows) {
      const name = readStringField(row, "name");
      if (name !== null) {
        allTableNames.push(name);
      }
    }

    const tableNameSet = new Set(allTableNames);
    const excludedSensitiveTablesPresent = allTableNames.filter((name) =>
      SENSITIVE_TABLE_SET.has(name),
    );

    const tables: Record<string, TableSchemaInfo> = {};

    for (const allowedName of ALLOWED_CORE_TABLES) {
      if (!tableNameSet.has(allowedName)) {
        tables[allowedName] = {
          name: allowedName,
          exists: false,
          columns: [],
        };
        continue;
      }

      // Safe identifier interpolation: allowedName comes strictly from frozen ALLOWED_CORE_TABLES.
      const pragmaRows = db.queryAll(`PRAGMA table_info("${allowedName}");`);
      const columns: string[] = [];
      for (const row of pragmaRows) {
        const colName = readStringField(row, "name");
        if (colName !== null) {
          columns.push(colName);
        }
      }

      tables[allowedName] = {
        name: allowedName,
        exists: true,
        columns,
      };
    }

    const hasSessionV2 = tables["session_v2"]?.exists === true;
    const hasLegacySession = tables["session"]?.exists === true;
    const hasAnyCore = ALLOWED_CORE_TABLES.some(
      (name) => tables[name]?.exists === true,
    );

    let flavor: SchemaFlavor;
    if (hasSessionV2) {
      flavor = "opencode-v2";
    } else if (hasLegacySession) {
      flavor = "opencode-legacy";
    } else if (hasAnyCore) {
      flavor = "partial";
    } else {
      flavor = "unknown";
    }

    const warnings: SchemaWarning[] = [];

    if (flavor === "opencode-v2") {
      for (const tableName of V2_CORE_TABLES) {
        const info = tables[tableName];
        if (info === undefined || !info.exists) {
          warnings.push({
            code: "MISSING_TABLE",
            table: tableName,
            column: null,
            message: `Core table "${tableName}" is missing from OpenCode v2 schema; related fields will degrade to null.`,
          });
          continue;
        }
        const colSet = new Set(info.columns);
        for (const expectedCol of EXPECTED_COLUMNS[tableName]) {
          if (!colSet.has(expectedCol)) {
            warnings.push({
              code: "MISSING_COLUMN",
              table: tableName,
              column: expectedCol,
              message: `Expected column "${tableName}.${expectedCol}" is absent; values will degrade to null.`,
            });
          }
        }
      }
    } else if (flavor === "opencode-legacy") {
      warnings.push({
        code: "LEGACY_SCHEMA",
        table: "session",
        column: null,
        message:
          'Detected legacy OpenCode schema ("session" without "session_v2"); operating in read-only fallback mode.',
      });
      for (const tableName of LEGACY_CORE_TABLES) {
        const info = tables[tableName];
        if (info === undefined || !info.exists) {
          warnings.push({
            code: "MISSING_TABLE",
            table: tableName,
            column: null,
            message: `Legacy table "${tableName}" is missing; related fields will degrade to null.`,
          });
          continue;
        }
        const colSet = new Set(info.columns);
        for (const expectedCol of EXPECTED_COLUMNS[tableName]) {
          if (!colSet.has(expectedCol)) {
            warnings.push({
              code: "MISSING_COLUMN",
              table: tableName,
              column: expectedCol,
              message: `Expected legacy column "${tableName}.${expectedCol}" is absent; values will degrade to null.`,
            });
          }
        }
      }
    } else if (flavor === "partial") {
      warnings.push({
        code: "PARTIAL_SCHEMA",
        table: "session_v2",
        column: null,
        message:
          'Neither "session_v2" nor legacy "session" table is present; only partial core metadata is available.',
      });
    } else {
      warnings.push({
        code: "UNKNOWN_SCHEMA",
        table: null,
        column: null,
        message:
          "No recognized OpenCode core tables were found in this SQLite database.",
      });
    }

    return {
      flavor,
      tables,
      allTableCount: allTableNames.length,
      excludedSensitiveTablesPresent,
      warnings,
    };
  });
}
