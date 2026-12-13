import { existsSync, statSync } from "node:fs";

import type {
  ReadOnlyDatabase,
  SqlParam,
  SqliteDriverKind,
} from "../types.ts";
import { isRecord } from "../utils/narrow.ts";

type NativeSqlParam = string | number | bigint | Uint8Array | null;

interface StatementLike {
  all(...params: NativeSqlParam[]): unknown[];
  get(...params: NativeSqlParam[]): unknown;
  run(...params: NativeSqlParam[]): unknown;
}

interface RawDbHandle {
  readonly driver: SqliteDriverKind;
  exec(sql: string): void;
  prepare(sql: string): StatementLike;
  close(): void;
}

interface NodeDatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): StatementLike;
  close(): void;
}

type NodeDatabaseSyncCtor = new (
  location: string,
  options?: { readonly readOnly?: boolean },
) => NodeDatabaseSyncLike;

interface BunDatabaseLike {
  exec(sql: string): void;
  query(sql: string): StatementLike;
  close(): void;
}

type BunDatabaseCtor = new (
  filename: string,
  options?: { readonly readonly?: boolean; readonly create?: boolean },
) => BunDatabaseLike;

export interface OpenReadOnlyDatabaseOptions {
  readonly driver?: "auto" | "bun" | "node" | undefined;
}

export class SqliteNotFoundError extends Error {
  readonly dbPath: string;
  readonly code: string;

  constructor(dbPath: string, message?: string) {
    super(message ?? `SQLite database file not found: ${dbPath}`);
    this.name = "SqliteNotFoundError";
    this.dbPath = dbPath;
    this.code = "SQLITE_DB_NOT_FOUND";
  }
}

export class SqliteReadOnlyError extends Error {
  readonly dbPath: string;
  readonly code: string;

  constructor(dbPath: string, code: string, message: string) {
    super(message);
    this.name = "SqliteReadOnlyError";
    this.dbPath = dbPath;
    this.code = code;
  }
}

function isBunRuntime(): boolean {
  return (
    typeof (globalThis as { readonly Bun?: unknown }).Bun !== "undefined"
  );
}

function isConstructor<T>(value: unknown): value is T {
  return typeof value === "function";
}

function normalizeSqlParams(
  params: readonly SqlParam[] | undefined,
): NativeSqlParam[] {
  if (params === undefined || params.length === 0) {
    return [];
  }
  const normalized: NativeSqlParam[] = [];
  for (const param of params) {
    if (typeof param === "boolean") {
      normalized.push(param ? 1 : 0);
    } else {
      normalized.push(param);
    }
  }
  return normalized;
}

function assertDbFileExists(dbPath: string): void {
  if (typeof dbPath !== "string" || dbPath.trim().length === 0) {
    throw new SqliteNotFoundError(
      String(dbPath),
      "SQLite database path must be a non-empty string.",
    );
  }
  if (!existsSync(dbPath)) {
    throw new SqliteNotFoundError(dbPath);
  }
  const stats = statSync(dbPath);
  if (!stats.isFile()) {
    throw new SqliteReadOnlyError(
      dbPath,
      "SQLITE_NOT_A_FILE",
      `SQLite path is not a regular file: ${dbPath}`,
    );
  }
}

function extractQueryOnlyValue(row: unknown): number | null {
  if (!isRecord(row)) {
    return null;
  }
  const value = row["query_only"];
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return null;
}

function wrapReadOnlyHandle(
  dbPath: string,
  handle: RawDbHandle,
): ReadOnlyDatabase {
  let closed = false;
  let inReadTransaction = false;

  const ensureOpen = (): void => {
    if (closed) {
      throw new SqliteReadOnlyError(
        dbPath,
        "DATABASE_CLOSED",
        `SQLite database is already closed: ${dbPath}`,
      );
    }
  };

  try {
    handle.exec("PRAGMA query_only = ON;");
    const pragmaRow = handle.prepare("PRAGMA query_only;").get();
    if (extractQueryOnlyValue(pragmaRow) !== 1) {
      throw new SqliteReadOnlyError(
        dbPath,
        "PRAGMA_QUERY_ONLY_FAILED",
        `Failed to enforce PRAGMA query_only = ON for ${dbPath}.`,
      );
    }
  } catch (error) {
    closed = true;
    handle.close();
    if (error instanceof SqliteReadOnlyError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new SqliteReadOnlyError(
      dbPath,
      "SQLITE_INIT_FAILED",
      `Failed to initialize read-only SQLite connection (${handle.driver}): ${detail}`,
    );
  }

  return {
    driver: handle.driver,
    dbPath,

    queryAll<
      T extends Readonly<Record<string, unknown>> = Record<string, unknown>,
    >(sql: string, params?: readonly SqlParam[]): readonly T[] {
      ensureOpen();
      const bound = normalizeSqlParams(params);
      const rows = handle.prepare(sql).all(...bound);
      return rows as readonly T[];
    },

    queryGet<
      T extends Readonly<Record<string, unknown>> = Record<string, unknown>,
    >(sql: string, params?: readonly SqlParam[]): T | null {
      ensureOpen();
      const bound = normalizeSqlParams(params);
      const row = handle.prepare(sql).get(...bound);
      if (row === undefined || row === null) {
        return null;
      }
      return row as T;
    },

    runInReadTransaction<T>(fn: () => T): T {
      ensureOpen();
      if (inReadTransaction) {
        return fn();
      }
      handle.exec("BEGIN DEFERRED;");
      inReadTransaction = true;
      try {
        const result = fn();
        handle.exec("COMMIT;");
        inReadTransaction = false;
        return result;
      } catch (error) {
        inReadTransaction = false;
        try {
          handle.exec("ROLLBACK;");
        } catch (rollbackError) {
          const rollbackMessage =
            rollbackError instanceof Error
              ? rollbackError.message.toLowerCase()
              : String(rollbackError).toLowerCase();
          if (!rollbackMessage.includes("no transaction is active")) {
            throw new AggregateError(
              [error, rollbackError],
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        throw error;
      }
    },

    assertQueryOnly(): boolean {
      ensureOpen();
      const row = handle.prepare("PRAGMA query_only;").get();
      return extractQueryOnlyValue(row) === 1;
    },

    executeReadOnlyCheck(sql: string, params?: readonly SqlParam[]): void {
      ensureOpen();
      const bound = normalizeSqlParams(params);
      if (bound.length > 0) {
        handle.prepare(sql).run(...bound);
      } else {
        handle.exec(sql);
      }
    },

    close(): void {
      if (!closed) {
        closed = true;
        handle.close();
      }
    },
  };
}

function extractBunDatabaseCtor(mod: unknown): BunDatabaseCtor | null {
  if (!isRecord(mod)) {
    return null;
  }
  const ctor = mod["Database"];
  return isConstructor<BunDatabaseCtor>(ctor) ? ctor : null;
}

function extractNodeDatabaseSyncCtor(
  mod: unknown,
): NodeDatabaseSyncCtor | null {
  if (!isRecord(mod)) {
    return null;
  }
  const ctor = mod["DatabaseSync"];
  return isConstructor<NodeDatabaseSyncCtor>(ctor) ? ctor : null;
}

const NODE_SQLITE_SPECIFIER: string = "node:sqlite";

let cachedBunDatabaseCtor: BunDatabaseCtor | null = null;
let cachedNodeDatabaseSyncCtor: NodeDatabaseSyncCtor | null = null;
let cachedNodePreloadError: string | null = null;

if (isBunRuntime()) {
  const bunMod: unknown = await import("bun:sqlite");
  cachedBunDatabaseCtor = extractBunDatabaseCtor(bunMod);
} else {
  try {
    const nodeMod: unknown = await import(NODE_SQLITE_SPECIFIER);
    cachedNodeDatabaseSyncCtor = extractNodeDatabaseSyncCtor(nodeMod);
  } catch (error) {
    cachedNodeDatabaseSyncCtor = null;
    cachedNodePreloadError =
      error instanceof Error ? error.message : String(error);
  }
}

function openWithBunCtor(
  dbPath: string,
  DatabaseCtor: BunDatabaseCtor,
): ReadOnlyDatabase {
  assertDbFileExists(dbPath);
  const raw = new DatabaseCtor(dbPath, { readonly: true, create: false });
  return wrapReadOnlyHandle(dbPath, {
    driver: "bun:sqlite",
    exec: (sql: string): void => {
      raw.exec(sql);
    },
    prepare: (sql: string): StatementLike => raw.query(sql),
    close: (): void => {
      raw.close();
    },
  });
}

function openWithNodeCtor(
  dbPath: string,
  DatabaseSyncCtor: NodeDatabaseSyncCtor,
): ReadOnlyDatabase {
  assertDbFileExists(dbPath);
  const raw = new DatabaseSyncCtor(dbPath, { readOnly: true });
  return wrapReadOnlyHandle(dbPath, {
    driver: "node:sqlite",
    exec: (sql: string): void => {
      raw.exec(sql);
    },
    prepare: (sql: string): StatementLike => raw.prepare(sql),
    close: (): void => {
      raw.close();
    },
  });
}

export function openBunReadOnlyDatabase(dbPath: string): ReadOnlyDatabase {
  if (cachedBunDatabaseCtor === null) {
    throw new SqliteReadOnlyError(
      dbPath,
      "BUN_SQLITE_UNAVAILABLE",
      "bun:sqlite driver is only available under the Bun runtime.",
    );
  }
  return openWithBunCtor(dbPath, cachedBunDatabaseCtor);
}

export function openReadOnlyDatabaseSync(
  dbPath: string,
  options?: OpenReadOnlyDatabaseOptions,
): ReadOnlyDatabase {
  const requested = options?.driver ?? "auto";
  if (requested === "bun") {
    return openBunReadOnlyDatabase(dbPath);
  }
  if (requested === "node") {
    if (cachedNodeDatabaseSyncCtor === null) {
      const reason =
        cachedNodePreloadError !== null ? ` (${cachedNodePreloadError})` : "";
      throw new SqliteReadOnlyError(
        dbPath,
        "NODE_SQLITE_UNAVAILABLE",
        `node:sqlite DatabaseSync is not preloaded in this runtime${reason}. Use Node >= 22.5 or openReadOnlyDatabase().`,
      );
    }
    return openWithNodeCtor(dbPath, cachedNodeDatabaseSyncCtor);
  }
  if (cachedBunDatabaseCtor !== null) {
    return openWithBunCtor(dbPath, cachedBunDatabaseCtor);
  }
  if (cachedNodeDatabaseSyncCtor !== null) {
    return openWithNodeCtor(dbPath, cachedNodeDatabaseSyncCtor);
  }
  throw new SqliteReadOnlyError(
    dbPath,
    "NO_SQLITE_DRIVER",
    "No supported SQLite driver (bun:sqlite or node:sqlite) is available in this runtime.",
  );
}

export async function openReadOnlyDatabase(
  dbPath: string,
  options?: OpenReadOnlyDatabaseOptions,
): Promise<ReadOnlyDatabase> {
  const requested = options?.driver ?? "auto";
  const target: "bun" | "node" =
    requested === "auto" ? (isBunRuntime() ? "bun" : "node") : requested;

  if (target === "bun") {
    if (cachedBunDatabaseCtor === null) {
      if (!isBunRuntime()) {
        throw new SqliteReadOnlyError(
          dbPath,
          "BUN_SQLITE_UNAVAILABLE",
          "bun:sqlite driver is only available under the Bun runtime.",
        );
      }
      const bunMod: unknown = await import("bun:sqlite");
      cachedBunDatabaseCtor = extractBunDatabaseCtor(bunMod);
    }
    if (cachedBunDatabaseCtor === null) {
      throw new SqliteReadOnlyError(
        dbPath,
        "BUN_SQLITE_UNAVAILABLE",
        "Failed to load Database constructor from bun:sqlite.",
      );
    }
    return openWithBunCtor(dbPath, cachedBunDatabaseCtor);
  }

  if (cachedNodeDatabaseSyncCtor === null) {
    try {
      const nodeMod: unknown = await import(NODE_SQLITE_SPECIFIER);
      cachedNodeDatabaseSyncCtor = extractNodeDatabaseSyncCtor(nodeMod);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new SqliteReadOnlyError(
        dbPath,
        "NODE_SQLITE_UNAVAILABLE",
        `Failed to load node:sqlite (requires Node >= 22.5): ${detail}`,
      );
    }
  }
  if (cachedNodeDatabaseSyncCtor === null) {
    throw new SqliteReadOnlyError(
      dbPath,
      "NODE_SQLITE_UNAVAILABLE",
      "node:sqlite module does not export DatabaseSync.",
    );
  }
  return openWithNodeCtor(dbPath, cachedNodeDatabaseSyncCtor);
}
