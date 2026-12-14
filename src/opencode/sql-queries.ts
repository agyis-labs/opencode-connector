import {
  hasColumn,
  hasTable,
  type AllowedCoreTable,
} from "../sqlite/schema.ts";
import type {
  SchemaCapabilities,
  SessionListFilter,
  SqlParam,
} from "../types.ts";

export type SessionTableName = "session_v2" | "session";
export type MessageTableName = "session_message" | "message";
export type PartTableName = "session_part" | "part";

export interface SqlQuerySpec {
  readonly sql: string;
  readonly params: readonly SqlParam[];
}

export function resolveSessionTableName(
  capabilities: SchemaCapabilities,
): SessionTableName | null {
  if (hasTable(capabilities, "session_v2")) {
    return "session_v2";
  }
  if (hasTable(capabilities, "session")) {
    return "session";
  }
  return null;
}

export function resolveMessageTableName(
  capabilities: SchemaCapabilities,
): MessageTableName | null {
  if (hasTable(capabilities, "session_message")) {
    return "session_message";
  }
  if (hasTable(capabilities, "message")) {
    return "message";
  }
  return null;
}

export function resolvePartTableName(
  capabilities: SchemaCapabilities,
): PartTableName | null {
  if (hasTable(capabilities, "session_part")) {
    return "session_part";
  }
  if (hasTable(capabilities, "part")) {
    return "part";
  }
  return null;
}

export function colSelect(
  capabilities: SchemaCapabilities,
  table: AllowedCoreTable,
  tableAlias: string,
  column: string,
  outputAlias: string = column,
): string {
  if (hasColumn(capabilities, table, column)) {
    return `${tableAlias}."${column}" AS "${outputAlias}"`;
  }
  return `NULL AS "${outputAlias}"`;
}

export function buildSessionSelectClause(
  caps: SchemaCapabilities,
  sessionTable: SessionTableName,
  includeExtraColumns: boolean,
): { readonly selectSql: string; readonly joinSql: string } {
  const hasProjectTable =
    hasTable(caps, "project") &&
    hasColumn(caps, "project", "id") &&
    hasColumn(caps, sessionTable, "project_id");
  const hasWorktreeTable =
    hasTable(caps, "worktree") &&
    hasColumn(caps, "worktree", "project_id") &&
    hasColumn(caps, "worktree", "directory") &&
    hasColumn(caps, sessionTable, "project_id") &&
    hasColumn(caps, sessionTable, "directory");

  const columns: string[] = [
    colSelect(caps, sessionTable, "s", "id"),
    colSelect(caps, sessionTable, "s", "project_id"),
    hasProjectTable
      ? colSelect(caps, "project", "p", "name", "project_name")
      : 'NULL AS "project_name"',
    hasProjectTable
      ? colSelect(caps, "project", "p", "worktree", "project_worktree")
      : 'NULL AS "project_worktree"',
    colSelect(caps, sessionTable, "s", "workspace_id"),
    colSelect(caps, sessionTable, "s", "parent_id"),
    colSelect(caps, sessionTable, "s", "fork_session_id"),
    colSelect(caps, sessionTable, "s", "slug"),
    colSelect(caps, sessionTable, "s", "directory"),
    colSelect(caps, sessionTable, "s", "path"),
    hasWorktreeTable
      ? colSelect(caps, "worktree", "w", "strategy", "worktree_strategy")
      : 'NULL AS "worktree_strategy"',
    colSelect(caps, sessionTable, "s", "title"),
    colSelect(caps, sessionTable, "s", "version"),
    colSelect(caps, sessionTable, "s", "share_url"),
    colSelect(caps, sessionTable, "s", "summary_additions"),
    colSelect(caps, sessionTable, "s", "summary_deletions"),
    colSelect(caps, sessionTable, "s", "summary_files"),
    colSelect(caps, sessionTable, "s", "agent"),
    colSelect(caps, sessionTable, "s", "model"),
    colSelect(caps, sessionTable, "s", "cost"),
    colSelect(caps, sessionTable, "s", "tokens_input"),
    colSelect(caps, sessionTable, "s", "tokens_output"),
    colSelect(caps, sessionTable, "s", "tokens_reasoning"),
    colSelect(caps, sessionTable, "s", "tokens_cache_read"),
    colSelect(caps, sessionTable, "s", "tokens_cache_write"),
    colSelect(caps, sessionTable, "s", "time_created"),
    colSelect(caps, sessionTable, "s", "time_updated"),
    colSelect(caps, sessionTable, "s", "time_idle"),
    colSelect(caps, sessionTable, "s", "idle_outcome"),
    colSelect(caps, sessionTable, "s", "time_compacting"),
    colSelect(caps, sessionTable, "s", "time_archived"),
    colSelect(caps, sessionTable, "s", "time_suspended"),
    colSelect(caps, sessionTable, "s", "time_busy"),
  ];

  if (includeExtraColumns) {
    columns.push(
      colSelect(caps, sessionTable, "s", "summary_diffs"),
      colSelect(caps, sessionTable, "s", "metadata"),
    );
  }

  const joins: string[] = [];
  if (hasProjectTable) {
    joins.push('LEFT JOIN "project" p ON p."id" = s."project_id"');
  }
  if (hasWorktreeTable) {
    joins.push(
      'LEFT JOIN "worktree" w ON w."project_id" = s."project_id" AND w."directory" = s."directory"',
    );
  }

  return {
    selectSql: columns.join(", "),
    joinSql: joins.join(" "),
  };
}

export function buildMessageCountsQuery(
  caps: SchemaCapabilities,
  messageTable: MessageTableName,
  sessionIds: readonly string[],
): {
  readonly sql: string;
  readonly params: readonly SqlParam[];
  readonly hasTypeCol: boolean;
} {
  const hasTypeCol = hasColumn(caps, messageTable, "type");
  const placeholders = sessionIds.map(() => "?").join(", ");
  const compactionExpr = hasTypeCol
    ? `SUM(CASE WHEN "type" = 'compaction' THEN 1 ELSE 0 END) AS "compaction_count"`
    : 'NULL AS "compaction_count"';

  return {
    sql: `SELECT "session_id", COUNT(*) AS "message_count", ${compactionExpr} FROM "${messageTable}" WHERE "session_id" IN (${placeholders}) GROUP BY "session_id";`,
    params: sessionIds,
    hasTypeCol,
  };
}

export function buildProjectsListQuery(caps: SchemaCapabilities): string {
  const selectCols = [
    colSelect(caps, "project", "p", "id"),
    colSelect(caps, "project", "p", "worktree"),
    colSelect(caps, "project", "p", "vcs"),
    colSelect(caps, "project", "p", "name"),
    colSelect(caps, "project", "p", "time_created"),
    colSelect(caps, "project", "p", "time_updated"),
    colSelect(caps, "project", "p", "time_initialized"),
    colSelect(caps, "project", "p", "time_active"),
    colSelect(caps, "project", "p", "time_archived"),
    colSelect(caps, "project", "p", "sandboxes"),
  ].join(", ");

  const orderBy = hasColumn(caps, "project", "time_updated")
    ? 'ORDER BY p."time_updated" DESC, p."id" ASC'
    : 'ORDER BY p."id" ASC';

  return `SELECT ${selectCols} FROM "project" p ${orderBy};`;
}

export function buildWorktreesListQuery(
  caps: SchemaCapabilities,
  projectId?: string,
): SqlQuerySpec {
  const selectCols = [
    colSelect(caps, "worktree", "w", "project_id"),
    colSelect(caps, "worktree", "w", "directory"),
    colSelect(caps, "worktree", "w", "strategy"),
    colSelect(caps, "worktree", "w", "time_created"),
  ].join(", ");

  const params: SqlParam[] = [];
  let whereSql = "";
  if (
    projectId !== undefined &&
    projectId.trim().length > 0 &&
    hasColumn(caps, "worktree", "project_id")
  ) {
    whereSql = 'WHERE w."project_id" = ?';
    params.push(projectId);
  }

  const orderParts: string[] = [];
  if (hasColumn(caps, "worktree", "time_created")) {
    orderParts.push('w."time_created" DESC');
  }
  if (hasColumn(caps, "worktree", "directory")) {
    orderParts.push('w."directory" ASC');
  }
  const orderSql =
    orderParts.length > 0 ? `ORDER BY ${orderParts.join(", ")}` : "";

  return {
    sql: `SELECT ${selectCols} FROM "worktree" w ${whereSql} ${orderSql};`,
    params,
  };
}

export function buildWorktreeLookupQuery(
  caps: SchemaCapabilities,
  projectId: string,
  directory: string,
): SqlQuerySpec {
  const wtSelect = [
    colSelect(caps, "worktree", "w", "project_id"),
    colSelect(caps, "worktree", "w", "directory"),
    colSelect(caps, "worktree", "w", "strategy"),
    colSelect(caps, "worktree", "w", "time_created"),
  ].join(", ");

  return {
    sql: `SELECT ${wtSelect} FROM "worktree" w WHERE w."project_id" = ? AND w."directory" = ? LIMIT 1;`,
    params: [projectId, directory],
  };
}

export function buildSessionsListQuery(
  caps: SchemaCapabilities,
  sessionTable: SessionTableName,
  filter: SessionListFilter | undefined,
  limit: number,
): SqlQuerySpec {
  const { selectSql, joinSql } = buildSessionSelectClause(
    caps,
    sessionTable,
    false,
  );
  const whereClauses: string[] = [];
  const params: SqlParam[] = [];

  if (
    filter?.includeArchived !== true &&
    hasColumn(caps, sessionTable, "time_archived")
  ) {
    whereClauses.push('s."time_archived" IS NULL');
  }

  if (
    filter?.sinceMs !== undefined &&
    Number.isFinite(filter.sinceMs) &&
    hasColumn(caps, sessionTable, "time_updated")
  ) {
    whereClauses.push('s."time_updated" >= ?');
    params.push(filter.sinceMs);
  }

  if (filter?.project !== undefined && filter.project.trim().length > 0) {
    const needle = filter.project.trim().toLowerCase();
    const projectClauses: string[] = [];

    if (hasColumn(caps, sessionTable, "project_id")) {
      projectClauses.push(
        'INSTR(LOWER(COALESCE(s."project_id", \'\')), ?) > 0',
      );
      params.push(needle);
    }
    if (hasColumn(caps, sessionTable, "slug")) {
      projectClauses.push('INSTR(LOWER(COALESCE(s."slug", \'\')), ?) > 0');
      params.push(needle);
    }
    if (
      hasTable(caps, "project") &&
      hasColumn(caps, "project", "id") &&
      hasColumn(caps, sessionTable, "project_id")
    ) {
      if (hasColumn(caps, "project", "name")) {
        projectClauses.push('INSTR(LOWER(COALESCE(p."name", \'\')), ?) > 0');
        params.push(needle);
      }
      if (hasColumn(caps, "project", "worktree")) {
        projectClauses.push(
          'INSTR(LOWER(COALESCE(p."worktree", \'\')), ?) > 0',
        );
        params.push(needle);
      }
    }

    if (projectClauses.length > 0) {
      whereClauses.push(`(${projectClauses.join(" OR ")})`);
    }
  }

  if (filter?.worktree !== undefined && filter.worktree.trim().length > 0) {
    const needle = filter.worktree.trim().toLowerCase();
    const worktreeClauses: string[] = [];

    if (hasColumn(caps, sessionTable, "directory")) {
      worktreeClauses.push(
        'INSTR(LOWER(COALESCE(s."directory", \'\')), ?) > 0',
      );
      params.push(needle);
    }
    if (
      hasTable(caps, "worktree") &&
      hasColumn(caps, "worktree", "directory") &&
      hasColumn(caps, "worktree", "project_id") &&
      hasColumn(caps, sessionTable, "project_id") &&
      hasColumn(caps, sessionTable, "directory")
    ) {
      worktreeClauses.push(
        'INSTR(LOWER(COALESCE(w."directory", \'\')), ?) > 0',
      );
      params.push(needle);
    }

    if (worktreeClauses.length > 0) {
      whereClauses.push(`(${worktreeClauses.join(" OR ")})`);
    }
  }

  const whereSql =
    whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const orderSql = hasColumn(caps, sessionTable, "time_updated")
    ? 'ORDER BY s."time_updated" DESC, s."id" ASC'
    : 'ORDER BY s."id" ASC';

  params.push(limit);

  return {
    sql: `SELECT ${selectSql} FROM "${sessionTable}" s ${joinSql} ${whereSql} ${orderSql} LIMIT ?;`,
    params,
  };
}

export function buildSessionByIdQuery(
  caps: SchemaCapabilities,
  sessionTable: SessionTableName,
  sessionId: string,
): SqlQuerySpec {
  const { selectSql, joinSql } = buildSessionSelectClause(
    caps,
    sessionTable,
    true,
  );
  return {
    sql: `SELECT ${selectSql} FROM "${sessionTable}" s ${joinSql} WHERE s."id" = ? LIMIT 1;`,
    params: [sessionId],
  };
}

export function buildSessionMessagesQuery(
  caps: SchemaCapabilities,
  messageTable: MessageTableName,
  sessionId: string,
  maxMessages?: number,
): SqlQuerySpec {
  const msgSelect = [
    colSelect(caps, messageTable, "m", "id"),
    colSelect(caps, messageTable, "m", "session_id"),
    colSelect(caps, messageTable, "m", "type"),
    colSelect(caps, messageTable, "m", "seq"),
    colSelect(caps, messageTable, "m", "time_created"),
    colSelect(caps, messageTable, "m", "time_updated"),
    colSelect(caps, messageTable, "m", "data"),
  ].join(", ");

  const orderPieces: string[] = [];
  if (hasColumn(caps, messageTable, "seq")) {
    orderPieces.push(
      'CASE WHEN m."seq" IS NULL THEN 1 ELSE 0 END ASC',
      'm."seq" ASC',
    );
  }
  if (hasColumn(caps, messageTable, "time_created")) {
    orderPieces.push('m."time_created" ASC');
  }
  if (hasColumn(caps, messageTable, "id")) {
    orderPieces.push('m."id" ASC');
  }
  const orderSql =
    orderPieces.length > 0 ? `ORDER BY ${orderPieces.join(", ")}` : "";

  const params: SqlParam[] = [sessionId];
  let limitSql = "";
  if (
    maxMessages !== undefined &&
    Number.isFinite(maxMessages) &&
    maxMessages > 0
  ) {
    limitSql = "LIMIT ?";
    params.push(Math.floor(maxMessages));
  }

  return {
    sql: `SELECT ${msgSelect} FROM "${messageTable}" m WHERE m."session_id" = ? ${orderSql} ${limitSql};`,
    params,
  };
}

export function buildSessionPartsQuery(
  caps: SchemaCapabilities,
  partTable: PartTableName,
  sessionId: string,
  messageIds: readonly string[],
): SqlQuerySpec | null {
  const partSelect = [
    colSelect(caps, partTable, "pt", "message_id"),
    colSelect(caps, partTable, "pt", "session_id"),
    colSelect(caps, partTable, "pt", "ordinal"),
    colSelect(caps, partTable, "pt", "type"),
    colSelect(caps, partTable, "pt", "call_id"),
    colSelect(caps, partTable, "pt", "time_created"),
    colSelect(caps, partTable, "pt", "time_updated"),
    colSelect(caps, partTable, "pt", "data"),
  ].join(", ");

  const partOrderPieces: string[] = [];
  if (hasColumn(caps, partTable, "ordinal")) {
    partOrderPieces.push('pt."ordinal" ASC');
  }
  if (hasColumn(caps, partTable, "time_created")) {
    partOrderPieces.push('pt."time_created" ASC');
  }
  if (hasColumn(caps, partTable, "id")) {
    partOrderPieces.push('pt."id" ASC');
  }
  const partOrderSql =
    partOrderPieces.length > 0 ? `ORDER BY ${partOrderPieces.join(", ")}` : "";

  if (hasColumn(caps, partTable, "session_id")) {
    return {
      sql: `SELECT ${partSelect} FROM "${partTable}" pt WHERE pt."session_id" = ? ${partOrderSql};`,
      params: [sessionId],
    };
  }

  if (messageIds.length === 0) {
    return null;
  }

  const placeholders = messageIds.map(() => "?").join(", ");
  return {
    sql: `SELECT ${partSelect} FROM "${partTable}" pt WHERE pt."message_id" IN (${placeholders}) ${partOrderSql};`,
    params: messageIds,
  };
}

export function buildTableCountQuery(table: AllowedCoreTable): string {
  return `SELECT COUNT(*) AS "cnt" FROM "${table}";`;
}
