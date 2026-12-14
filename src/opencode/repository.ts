import { redactUnknown } from "../redaction.ts";
import {
  hasColumn,
  hasTable,
  probeSchemaCapabilities,
  type AllowedCoreTable,
} from "../sqlite/schema.ts";
import type {
  CoreTableCounts,
  OpenCodeMessage,
  OpenCodePart,
  OpenCodeProject,
  OpenCodeSessionDetail,
  OpenCodeSessionSummary,
  OpenCodeWorktree,
  ReadOnlyDatabase,
  RedactionOptions,
  RedactionResult,
  SchemaCapabilities,
  SchemaWarning,
  SessionInspectOptions,
  SessionListFilter,
} from "../types.ts";
import { asNumber, asString } from "../utils/narrow.ts";
import {
  formatModelValue,
  parseJsonSafe,
  parsePartRow,
} from "./part-mappers.ts";
import {
  mapProjectRow,
  mapSessionSummaryRow,
  mapWorktreeRow,
  parseMessageRow,
} from "./row-mappers.ts";
import {
  buildMessageCountsQuery,
  buildProjectsListQuery,
  buildSessionByIdQuery,
  buildSessionMessagesQuery,
  buildSessionPartsQuery,
  buildSessionsListQuery,
  buildTableCountQuery,
  buildWorktreeLookupQuery,
  buildWorktreesListQuery,
  resolveMessageTableName,
  resolvePartTableName,
  resolveSessionTableName,
} from "./sql-queries.ts";

export { formatModelValue };

const DEFAULT_SESSION_LIMIT = 20;
const MAX_SESSION_LIMIT = 500;

export class OpenCodeRepository {
  readonly capabilities: SchemaCapabilities;
  private readonly db: ReadOnlyDatabase;

  constructor(db: ReadOnlyDatabase) {
    this.db = db;
    this.capabilities = probeSchemaCapabilities(db);
  }

  private loadMessageCountsBySession(
    sessionIds: readonly string[],
  ): ReadonlyMap<
    string,
    {
      readonly messageCount: number | null;
      readonly compactionCount: number | null;
    }
  > {
    const result = new Map<
      string,
      {
        readonly messageCount: number | null;
        readonly compactionCount: number | null;
      }
    >();

    if (sessionIds.length === 0) {
      return result;
    }

    const messageTable = resolveMessageTableName(this.capabilities);
    if (
      messageTable === null ||
      !hasColumn(this.capabilities, messageTable, "session_id")
    ) {
      for (const id of sessionIds) {
        result.set(id, { messageCount: null, compactionCount: null });
      }
      return result;
    }

    const query = buildMessageCountsQuery(
      this.capabilities,
      messageTable,
      sessionIds,
    );
    for (const id of sessionIds) {
      result.set(id, {
        messageCount: 0,
        compactionCount: query.hasTypeCol ? 0 : null,
      });
    }

    const rows = this.db.queryAll(query.sql, query.params);
    for (const row of rows) {
      const sid = asString(row["session_id"]);
      if (sid === null) {
        continue;
      }
      result.set(sid, {
        messageCount: asNumber(row["message_count"]) ?? 0,
        compactionCount: query.hasTypeCol
          ? (asNumber(row["compaction_count"]) ?? 0)
          : null,
      });
    }

    return result;
  }

  listProjects(): readonly OpenCodeProject[] {
    if (!hasTable(this.capabilities, "project")) {
      return [];
    }
    const sql = buildProjectsListQuery(this.capabilities);
    const rows = this.db.queryAll(sql);
    return rows.map((row) => mapProjectRow(row));
  }

  listWorktrees(projectId?: string): readonly OpenCodeWorktree[] {
    if (!hasTable(this.capabilities, "worktree")) {
      return [];
    }
    const query = buildWorktreesListQuery(this.capabilities, projectId);
    const rows = this.db.queryAll(query.sql, query.params);
    return rows.map((row) => mapWorktreeRow(row));
  }

  listSessions(filter?: SessionListFilter): readonly OpenCodeSessionSummary[] {
    const sessionTable = resolveSessionTableName(this.capabilities);
    if (sessionTable === null) {
      return [];
    }

    const rawLimit = filter?.limit ?? DEFAULT_SESSION_LIMIT;
    const limit = Math.max(
      1,
      Math.min(MAX_SESSION_LIMIT, Math.floor(rawLimit)),
    );

    return this.db.runInReadTransaction(() => {
      const query = buildSessionsListQuery(
        this.capabilities,
        sessionTable,
        filter,
        limit,
      );
      const rows = this.db.queryAll(query.sql, query.params);

      const sessionIds = rows
        .map((row) => asString(row["id"]))
        .filter((id): id is string => id !== null && id.length > 0);
      const countMap = this.loadMessageCountsBySession(sessionIds);

      return rows.map((row) => {
        const id = asString(row["id"]) ?? "";
        const counts = countMap.get(id) ?? {
          messageCount: null,
          compactionCount: null,
        };
        return mapSessionSummaryRow(row, counts);
      });
    });
  }

  inspectSession(
    sessionId: string,
    options?: SessionInspectOptions,
  ): OpenCodeSessionDetail | null {
    const sessionTable = resolveSessionTableName(this.capabilities);
    if (sessionTable === null) {
      return null;
    }

    return this.db.runInReadTransaction(() => {
      const caps = this.capabilities;
      const sessionQuery = buildSessionByIdQuery(caps, sessionTable, sessionId);
      const sessionRow = this.db.queryGet(
        sessionQuery.sql,
        sessionQuery.params,
      );

      if (sessionRow === null) {
        return null;
      }

      const warnings: SchemaWarning[] = [...caps.warnings];

      const summaryDiffsParsed = parseJsonSafe(sessionRow["summary_diffs"]);
      if (!summaryDiffsParsed.ok) {
        warnings.push({
          code: summaryDiffsParsed.code,
          table: sessionTable,
          column: "summary_diffs",
          message: `Malformed JSON in ${sessionTable}.summary_diffs (session=${sessionId}): ${summaryDiffsParsed.error}`,
        });
      }

      const metadataParsed = parseJsonSafe(sessionRow["metadata"]);
      if (!metadataParsed.ok) {
        warnings.push({
          code: metadataParsed.code,
          table: sessionTable,
          column: "metadata",
          message: `Malformed JSON in ${sessionTable}.metadata (session=${sessionId}): ${metadataParsed.error}`,
        });
      }

      const countMap = this.loadMessageCountsBySession([sessionId]);
      const counts = countMap.get(sessionId) ?? {
        messageCount: null,
        compactionCount: null,
      };
      const session = mapSessionSummaryRow(sessionRow, counts);

      let worktree: OpenCodeWorktree | null = null;
      if (
        hasTable(caps, "worktree") &&
        session.projectId !== null &&
        session.directory !== null &&
        hasColumn(caps, "worktree", "project_id") &&
        hasColumn(caps, "worktree", "directory")
      ) {
        const wtQuery = buildWorktreeLookupQuery(
          caps,
          session.projectId,
          session.directory,
        );
        const wtRow = this.db.queryGet(wtQuery.sql, wtQuery.params);
        if (wtRow !== null) {
          worktree = mapWorktreeRow(wtRow, session.projectId, session.directory);
        }
      }

      const messages: OpenCodeMessage[] = [];
      const messageTable = resolveMessageTableName(caps);

      if (
        messageTable !== null &&
        hasColumn(caps, messageTable, "session_id")
      ) {
        const msgQuery = buildSessionMessagesQuery(
          caps,
          messageTable,
          sessionId,
          options?.maxMessages,
        );
        const msgRows = this.db.queryAll(msgQuery.sql, msgQuery.params);

        const partsByMessageId = new Map<string, OpenCodePart[]>();
        const includeParts = options?.includeParts !== false;
        const partTable = resolvePartTableName(caps);

        if (
          includeParts &&
          partTable !== null &&
          msgRows.length > 0 &&
          hasColumn(caps, partTable, "message_id")
        ) {
          const msgIds = msgRows
            .map((row) => asString(row["id"]))
            .filter((id): id is string => id !== null && id.length > 0);
          const partQuery = buildSessionPartsQuery(
            caps,
            partTable,
            sessionId,
            msgIds,
          );
          const partRows =
            partQuery !== null
              ? this.db.queryAll(partQuery.sql, partQuery.params)
              : [];

          for (const partRow of partRows) {
            const msgId = asString(partRow["message_id"]);
            if (msgId === null) {
              continue;
            }
            const bucket = partsByMessageId.get(msgId) ?? [];
            const parsedPart = parsePartRow(partRow, bucket.length, warnings);
            bucket.push(parsedPart);
            partsByMessageId.set(msgId, bucket);
          }
        }

        for (const msgRow of msgRows) {
          const msgId = asString(msgRow["id"]) ?? "";
          const msgParts = partsByMessageId.get(msgId) ?? [];
          messages.push(
            parseMessageRow(msgRow, msgParts, includeParts, warnings),
          );
        }
      }

      return {
        session,
        worktree,
        summaryDiffs: summaryDiffsParsed.ok ? summaryDiffsParsed.value : null,
        metadata: metadataParsed.ok ? metadataParsed.value : null,
        messages,
        warnings,
      };
    });
  }

  getCoreTableCounts(): CoreTableCounts {
    return this.db.runInReadTransaction(() => {
      const countTable = (table: AllowedCoreTable | null): number | null => {
        if (table === null || !hasTable(this.capabilities, table)) {
          return null;
        }
        const row = this.db.queryGet(buildTableCountQuery(table));
        return row !== null ? asNumber(row["cnt"]) : null;
      };

      return {
        projects: countTable("project"),
        worktrees: countTable("worktree"),
        sessions: countTable(resolveSessionTableName(this.capabilities)),
        messages: countTable(resolveMessageTableName(this.capabilities)),
        parts: countTable(resolvePartTableName(this.capabilities)),
        kv: countTable("kv"),
      };
    });
  }
}

export function redactProject(
  project: OpenCodeProject,
  options?: RedactionOptions,
): RedactionResult<OpenCodeProject> {
  return redactUnknown(project, options);
}

export function redactWorktree(
  worktree: OpenCodeWorktree,
  options?: RedactionOptions,
): RedactionResult<OpenCodeWorktree> {
  return redactUnknown(worktree, options);
}

export function redactSessionSummary(
  summary: OpenCodeSessionSummary,
  options?: RedactionOptions,
): RedactionResult<OpenCodeSessionSummary> {
  return redactUnknown(summary, options);
}

export function redactSessionDetail(
  detail: OpenCodeSessionDetail,
  options?: RedactionOptions,
): RedactionResult<OpenCodeSessionDetail> {
  return redactUnknown(detail, options);
}
