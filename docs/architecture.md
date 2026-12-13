# Architecture Specification — `@agyis-labs/opencode-connector`

This document defines the authoritative technical blueprint for `agyis-labs/opencode-connector` (`agyis-occ`). It covers the 3-surface bidirectional transport, authority boundaries, observed OpenCode SQLite schema and drift resilience, `[CROSSTALK-V1]` baton contracts, Audit Pipeline v2 telemetry export, stdio MCP tool surface, and Day-1 security invariants.

---

## 1. Layered 3-Surface Transport & Authority Boundary

`agyis-occ` separates **fast local observation** from **sanctioned state mutation** and **tool exposure** across three strict transport surfaces:

```mermaid
flowchart TB
    subgraph S1["Surface 1: Read-Only Observation"]
        SQL["SQLite Adapter (bun:sqlite primary / node:sqlite secondary)"]
        PROBE["Schema Probe (sqlite_master + PRAGMA table_info)"]
        REDACT1["Fail-Closed Redaction Engine"]
    end

    subgraph S2["Surface 2: Sanctioned Active Steering & Batons"]
        GUARD["Safety Gate (hop<=3, cycle check, .dirtyroom block, dry-run)"]
        OCCLI["OpenCode Sanctioned CLI / Local API (opencode run / opencode api)"]
        AGCLI["Antigravity Sanctioned CLI (agy / agyis crosstalk)"]
        BATON["Atomic Baton Writer (.agents/artifacts/crosstalk/inbound_<cid>.json)"]
    end

    subgraph S3["Surface 3: Dual-Platform Stdio MCP"]
        MCP["agyis-occ mcp (stdio JSON-RPC)"]
        AGHOST["Antigravity Host (mcp_config.json)"]
        OCHOST["OpenCode Host (opencode.json)"]
    end

    SQL --> PROBE --> REDACT1
    REDACT1 --> GUARD
    GUARD --> OCCLI
    GUARD --> AGCLI
    GUARD --> BATON
    MCP <--> AGHOST
    MCP <--> OCHOST
    MCP --> S1
    MCP --> S2
```

### Authority Boundary Matrix

| Capability | Allowed Surface | Forbidden Mechanism |
| :--- | :--- | :--- |
| Session discovery, search, inspection, compaction summarization, telemetry extraction | Surface 1: Read-only SQLite (`readonly: true` + `PRAGMA query_only = ON`) | Read-write DB handles, WAL checkpoints, schema writes, lock manipulation |
| Launching or steering OpenCode sessions | Surface 2: `opencode run` / local `opencode api` (using in-memory `service.json` auth) | Direct SQL `INSERT`/`UPDATE`/`DELETE` into `opencode.db` |
| Handing off or steering Antigravity sessions | Surface 2: Sanctioned `agy` / `agyis crosstalk` CLI + atomic `inbound_<cid>.json` baton | Direct writes to Antigravity internal SQLite databases or bypassing `agyis-harness` |
| Exposing discovery & guarded steering to agents | Surface 3: Dual-platform stdio MCP (`agyis-occ mcp`) | Modifying `agyis-harness` core Python modules or duplicating platform skills |
| Destructive session deletion | **Prohibited** | `DELETE` SQL statements or destructive session delete RPCs |

### Upstream Cohesion Boundary (`agyis-harness`)

`agyis-labs/opencode-connector` has **zero source-code coupling** to `agyis-harness`. Interoperability is strictly contract-based:
- `[CROSSTALK-V1]` prompt envelopes and `crosstalk.baton.v1` JSON artifacts.
- Audit Pipeline v2 normalized JSONL streams.
- Sanctioned CLI binaries (`agyis-occ`, `opencode`, `agy`, `agyis`).
- Stdio MCP JSON-RPC protocol (`agyis-occ mcp`).

---

## 2. Read-Only OpenCode SQLite Schema & Drift Resilience

### Default Database Resolution (Phase 1+)
1. Explicit CLI flag (`--db <path>`) or environment variable `OPENCODE_DB_PATH`.
2. XDG data path: `${XDG_DATA_HOME:-~/.local/share}/opencode/opencode.db`.
3. Platform fallback locations resolved via cross-platform path helper (never hardcoding host usernames).

In **Phase 0**, `agyis-occ status --manifest` performs **zero host database access** so skeleton execution and tests are 100% self-contained.

### Read-Only Enforcement
Every SQLite connection in Phase 1+ MUST:
1. Open the database with read-only mode (`new Database(dbPath, { readonly: true })` under `bun:sqlite`; equivalent `{ readOnly: true }` under `node:sqlite` for Node `>= 22.5`).
2. Execute `PRAGMA query_only = ON;` immediately upon connection initialization.
3. Never issue write statements, `VACUUM`, `PRAGMA journal_mode`, or temp-table mutations.

### Observed OpenCode `v2.5.1` Tables
Read-only inspection of OpenCode `v2.5.1` observed six core SQLite tables:

| Table | Logical Role in Discovery & Summarization |
| :--- | :--- |
| `project` | Workspace / repository registration metadata used to scope sessions by project |
| `session_v2` | Top-level OpenCode conversation/session records (title, lifecycle, parent/project links, timestamps) |
| `session_message` | Ordered message turns within a session (user prompts, assistant turns, compaction boundaries) |
| `session_part` | Granular message parts (text segments, tool call payloads/results, reasoning/step fragments) |
| `worktree` | Git worktree associations bound to projects and sessions |
| `kv` | Key-value operational metadata and state entries |

### Schema-Drift Resilience Rules
OpenCode evolves rapidly across minor releases. To remain resilient without fragile hardcoded assumptions:
1. **Runtime Capability Probing**: Before querying any table, inspect `sqlite_master` for table presence and `PRAGMA table_info(<table>)` for available columns.
2. **Version-Tolerant Fallbacks**: Prefer `session_v2` when present; degrade gracefully (or report structured `schema_warning` diagnostics) if an older/newer OpenCode database renames tables (e.g., legacy `session`) or omits optional columns.
3. **Structured Unknown Handling**: Never fabricate missing timestamps, token counts, or tool names—emit explicit `null` / `unknown` markers and surface schema capabilities in `status --json`.
4. **Synthetic Fixture Testing**: All unit and contract tests run exclusively against ephemeral synthetic SQLite databases created inside temporary directories.

---

## 3. `[CROSSTALK-V1]` Baton Envelope & `inbound_<cid>.json` Contract

To bridge OpenCode and Antigravity without modifying `agyis-harness` core, Phase 2 implements exact contract parity with `agyis-harness`'s `parse_crosstalk_envelope` and `crosstalk.baton.v1` ledger format.

### 3.1 `[CROSSTALK-V1]` Prompt Envelope

Every cross-platform handoff payload prepends this deterministic header block:

```text
[CROSSTALK-V1] [CROSSTALK-HOP: 1/2] [CROSSTALK-ROLE: coordinator]
from_cid: <source-session-or-conversation-id>
from_project: <source-project-slug>
to_project: <target-project-slug>
intent: handoff
hop: 1/2
role_hint: coordinator
group_id: <group-id-or-none>
lineage: <comma-separated-session-and-conversation-ids>
project_lineage: <comma-separated-project-slugs>
artifacts: <comma-separated-sanitized-relative-paths>
[/CROSSTALK-V1]
```

### 3.2 `crosstalk.baton.v1` Inbound Baton Ledger

Written atomically (write temp file + atomic rename) to `<target_workspace>/.agents/artifacts/crosstalk/inbound_<cid>.json` (with `.agents/artifacts/` excluded from Git via `.gitignore` / `.git/info/exclude`). The persisted payload matches `agyis-harness`'s `write_handoff_ledgers` and `reconcile_inbound_baton` keys; `read_inbound_baton` filters out entries where `direction === "outbound"`, so inbound ledgers MUST declare `"direction": "inbound"` and `"kind": "inbound_baton"`:

```json
{
  "schema_version": "crosstalk.baton.v1",
  "direction": "inbound",
  "kind": "inbound_baton",
  "conversation_id": "<target-cid>",
  "to_cid": "<target-cid>",
  "from_cid": "<source-session-id>",
  "from_project": "<source-project-slug>",
  "to_project": "<target-project-slug>",
  "to_project_id": "<target-project-uuid-or-null>",
  "target_workspace": "<target-workspace-path>",
  "intent": "handoff",
  "hop": 1,
  "max_hops": 2,
  "role_hint": "coordinator",
  "group_id": null,
  "title": "[handoff] target summary",
  "lineage": ["<source-session-id>"],
  "project_lineage": ["<source-project-slug>", "<target-project-slug>"],
  "artifacts": [],
  "brief_preview": "<redacted-summary-preview>",
  "redaction": {
    "secrets_redacted": 0,
    "paths_anonymized": 0,
    "blocked_refs": 0,
    "blocked_categories": [],
    "has_blocked_refs": false,
    "dirtyroom_detected": false,
    "strict": true
  },
  "created_at": "2026-12-13T00:00:00Z",
  "consumed": false
}
```

### 3.3 Mandatory Hop & Cycle Safety Guards
- **Default Hop Budget**: `max_hops = 2`; **Hard Ceiling**: `max_hops <= 3`. Any baton with `hop > max_hops` or `max_hops > 3` is rejected.
- **Self-Target Rejection**: Reject if `target_cid === from_cid`.
- **Lineage Cycle Detection**: Reject if `target_cid` already appears in `lineage`, or if a cross-project bounce-back cycle is detected in `project_lineage`.

---

## 4. Audit Pipeline v2 Normalized JSONL Telemetry Schema

Phase 2 (`agyis-occ telemetry`) exports OpenCode trajectories into newline-delimited JSON (`*.jsonl`) aligned with `agyis-harness`'s Audit Pipeline v2 `schema.sql` column names and units (durations normalized to `duration_seconds`) without coupling to host telemetry databases.

Each line is a self-contained JSON object carrying common envelope metadata plus a `record_type` discriminated payload:

| `record_type` | Required Fields | Purpose |
| :--- | :--- | :--- |
| `sessions` | `schema_version` (`"audit.v2"`), `source` (`"opencode"`), `record_type`, `session_id`, `project_slug`, `worktree_ref`, `start_time`, `end_time`, `duration_seconds`, `total_steps`, `total_input_tokens`, `total_cache_read_tokens`, `total_output_tokens`, `total_thought_tokens`, `tool_call_count`, `tool_error_count`, `intervention_count`, `compaction_count`, `redacted` (`true`) | Session-level trajectory index, token accounting, and compaction density |
| `steps` | `schema_version`, `source`, `record_type`, `session_id`, `step_index`, `message_id`, `role`, `start_time`, `end_time`, `duration_seconds` (nullable), `is_compaction_boundary`, `part_count`, `content_snippet` (redacted) | Ordered turn/step timeline for trajectory analysis |
| `tool_calls` | `schema_version`, `source`, `record_type`, `session_id`, `step_index`, `call_id`, `tool_name`, `status`, `duration_seconds` (nullable), `error_category` (nullable) | Tool volume distribution, loop detection, and error taxonomy |
| `user_interventions` | `schema_version`, `source`, `record_type`, `session_id`, `step_index`, `start_time`, `intervention_type`, `prompt_text` (redacted) | Human-in-the-loop steering frequency and escalation analysis |

All textual snippets (`content_snippet`, `prompt_text`) pass through the fail-closed redaction engine prior to serialization, and unavailable token/timing metrics serialize explicitly as `null` rather than fabricated zeros.

---

## 5. Dual-Platform Stdio MCP Tool Surface (`agyis-occ mcp`)

Phase 3 exposes a minimal, deterministic stdio JSON-RPC MCP server usable simultaneously by **Antigravity** (`mcp_config.json`) and **OpenCode** (`opencode.json`) with zero runtime dependencies.

### Planned MCP Tools (7 Focused Tools)

| Tool Name | Mode | Safety Gate | Summary |
| :--- | :--- | :--- | :--- |
| `occ_status` | Read-only | Zero-write probe | Connector manifest, runtime info, read-only DB capability check, local service reachability |
| `occ_list_sessions` | Read-only | `PRAGMA query_only = ON` | List/filter OpenCode sessions with redacted titles and workspace slugs |
| `occ_inspect_session` | Read-only | Redaction ON by default | Inspect bounded messages, parts, and worktree context for one session |
| `occ_summarize_session` | Read-only | Redaction ON by default | Return compaction-segmented summary of an OpenCode session |
| `occ_check_parity` | Read-only | Path-anonymized | Compare `~/.agents/skills/` and MCP configurations across Antigravity and OpenCode |
| `occ_export_baton` | Guarded write (`inbound_<cid>.json` or preview) | `dry_run` default `true`, hop `<= 3`, `.dirtyroom/` block | Render/write sanitized `[CROSSTALK-V1]` baton ledger |
| `occ_steer_session` | Guarded active steering | `dry_run` default `true`, explicit confirmation, hop/cycle checks | Dispatch sanctioned `opencode run`/`api` or `agy`/`agyis crosstalk` steer message |

Keeping the tool surface compact (7 tools) avoids context bloat in both host agents while covering the complete discovery, parity, handoff, and steering lifecycle.

---

## 6. Fail-Closed Redaction & Security Invariants

1. **Redaction ON by Default**: Every outbound summary, baton, telemetry stream, and MCP payload executes secret and path redaction before leaving the process.
2. **Secret Scrubbing**: Strips API keys, OAuth/Bearer tokens, `Authorization` headers, Antigravity CSRF tokens, OpenCode local service tokens (`service.json`), AWS/GCP/GitHub token patterns, and PEM private key blocks (`-----BEGIN ... PRIVATE KEY-----`).
3. **Host-Path Anonymization**: Replaces user home prefixes with `~` and active workspace root prefixes with `<workspace>`.
4. **Hard-Blocked Categories**:
   - `.dirtyroom/` paths or content references (`dirtyroom_leakage`).
   - Credential files: `.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`.
5. **Fail-Closed Guarantee**: Any unexpected redaction error aborts emission with a non-zero exit code / structured MCP error rather than falling back to unredacted output.
6. **In-Memory Credential Handling**: When Phase 3 calls local OpenCode Service APIs via `service.json`, auth headers are constructed in memory per request and never written to disk, stdout, stderr, or exception messages.
