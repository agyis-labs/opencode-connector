# `@agyis-labs/opencode-connector` (`agyis-occ`)

Active bidirectional connector bridging **OpenCode** and **Antigravity / `agyis-harness`** through a layered 3-surface transport: read-only SQLite discovery, sanctioned CLI & local Service API steering, and a dual-platform stdio MCP server.

> **Status:** `0.1.0-alpha.0` — **Phase 2 (Agyis Contract Bridges & Quality Gate Graduation — Complete)**.  
> Read-only SQLite discovery (`bun:sqlite` + `node:sqlite`), fail-closed secret/path redaction, compaction-segmented summarization, cross-platform skill/MCP parity, sanitized `[CROSSTALK-V1]` batons & dispatch, Audit Pipeline v2 JSONL telemetry, and the AST architectural fitness gate are implemented across `status`, `sessions`, `inspect`, `summarize`, `parity`, `baton`, and `telemetry`. Phases 3–4 add `steer`, `mcp`, and `doctor`.

---

## Architecture: Layered 3-Surface Bidirectional Transport

```mermaid
flowchart LR
    subgraph OC["OpenCode Ecosystem"]
        OCDB["opencode.db (SQLite)"]
        OCSVC["opencode CLI / Local Service API"]
        OCMCP["OpenCode MCP Client (opencode.json)"]
    end

    subgraph OCC["agyis-occ (@agyis-labs/opencode-connector)"]
        RO["Surface 1: Read-Only SQLite (bun:sqlite / node:sqlite, query_only=ON)"]
        STEER["Surface 2: Sanctioned Steering & Redacted Batons (dry-run, hop<=3)"]
        MCP["Surface 3: Dual-Platform Stdio MCP (agyis-occ mcp)"]
    end

    subgraph AG["Antigravity & agyis-harness"]
        AGCLI["agy / agyis crosstalk CLI"]
        BATON[".agents/artifacts/crosstalk/inbound_<cid>.json"]
        AUDIT["Audit Pipeline v2 JSONL"]
        AGMCP["Antigravity MCP Client (mcp_config.json)"]
    end

    OCDB -- "read-only (PRAGMA query_only=ON)" --> RO
    RO --> STEER
    RO --> AUDIT
    STEER -- "opencode run / api (no raw DB writes)" --> OCSVC
    STEER -- "sanitized [CROSSTALK-V1]" --> BATON
    STEER -- "sanctioned dispatch" --> AGCLI
    OCMCP <-->|"stdio JSON-RPC"| MCP
    AGMCP <-->|"stdio JSON-RPC"| MCP
    MCP --> RO
    MCP --> STEER
```

### Core Design Guarantees
- **Zero raw SQLite writes**: Database access is strictly read-only (`readonly: true` + `PRAGMA query_only = ON`) across `bun:sqlite` (primary) and `node:sqlite` (Node `>= 22.5` secondary adapter in Phase 1+).
- **Zero core coupling to `agyis-harness`**: Interoperability is contract-only via `[CROSSTALK-V1]` envelopes/batons, Audit Pipeline v2 JSONL, sanctioned CLI surfaces, and stdio MCP.
- **Day-1 Runtime Safety**: Fail-closed secret & host-path redaction ON by default, hard blocks on `.dirtyroom/` and credential artifacts (`.env`, `*.pem`, `*.key`), `[CROSSTALK-V1]` hop ceiling (`<= 3`) & cycle detection, and `--dry-run` preview gating for live steering.
- **Zero runtime dependencies**: Built Bun-first in strict TypeScript with `bun build --compile` single-file binary support.

See [`docs/architecture.md`](docs/architecture.md) and [`docs/decisions/README.md`](docs/decisions/README.md) for the complete technical blueprint and ADRs.

---

## CLI Palette (`agyis-occ`)

### Phases 1–2 — Implemented Now

| Command | Description |
| :--- | :--- |
| `agyis-occ --version` / `-v` | Print package name and version (`@agyis-labs/opencode-connector 0.1.0-alpha.0`) |
| `agyis-occ --help` / `-h` | Print CLI usage, implemented commands, and planned command roadmap |
| `agyis-occ status [--manifest] [--db <path>] [--json]` | Inspect `ConnectorManifest`, read-only SQLite DB, and local `service.json` metadata (`--manifest` is zero-IO) |
| `agyis-occ sessions [--db <path>] [--project <f>] [--worktree <f>] [--since <dur\|iso>] [--include-archived] [--limit <n>] [--json]` | List and filter OpenCode sessions via strictly read-only SQLite |
| `agyis-occ inspect <session-id> [--db <path>] [--limit <n>] [--offset <n>] [--include-reasoning] [--json]` | Inspect redacted session messages, parts, tool calls, and worktree metadata |
| `agyis-occ summarize <session-id> [--db <path>] [--segment <n>] [--ndjson] [--json]` | Generate compaction-segmented redacted session summaries with non-double-counted token accounting |
| `agyis-occ parity [--workspace <path>] [--json]` | Compare skills and MCP server surfaces across Antigravity and OpenCode without leaking env values |
| `agyis-occ baton [--target <opencode\|antigravity>] [--to-project <slug>] [--to-workspace <path>] [--to-cid <id>] [--model <p/m>] [--fallback-model <p/m>] [--write] [--write-latest] [--dry-run\|--send] [--json]` | Build, atomically persist (`inbound_<cid>.json`), and dispatch sanitized `[CROSSTALK-V1]` batons with D6 hop/cycle guards (`--dry-run` default) |
| `agyis-occ telemetry [--db <path>] [--session <id>] [--project <f>] [--worktree <f>] [--since <dur\|iso\|ms>] [--include-archived] [--limit <n>] [--record-types <csv>] [--output <path>] [--json]` | Export Audit Pipeline v2 normalized JSONL (`sessions`, `steps`, `tool_calls`, `user_interventions`) with default redaction |

### Phases 3–4 — Planned Commands

| Phase | Command | Planned Capability |
| :--- | :--- | :--- |
| **Phase 3** | `agyis-occ steer` | Bidirectional live steering via sanctioned `opencode run`/`api` & `agy`/`agyis crosstalk` (`--dry-run` default) |
| **Phase 3** | `agyis-occ mcp` | Run dual-platform stdio MCP server for Antigravity and OpenCode |
| **Phase 4** | `agyis-occ doctor` | Verify runtime, DB readability, service discovery, and dual-platform MCP wiring |

### Environment Variables & Opt-In Live Smoke

- **DB precedence**: `--db <path>` > `OPENCODE_DB_PATH` (connector override) > `OPENCODE_DB` (native OpenCode env; relative paths resolve against the OpenCode data directory, `:memory:` preserved) > `XDG_DATA_HOME/opencode/opencode.db` > platform default (`~/.local/share/opencode/opencode.db` on Linux).
- **Opt-in live read-only smoke**: `bun test` is 100% hermetic and never reads host databases or configs. To run an opt-in read-only smoke check against local host surfaces with leak assertions, run:
  ```bash
  OCC_LIVE_SMOKE=1 bun run scripts/live-smoke.ts
  ```

---

## Quickstart

Requires **Bun `>= 1.2.0`** (tested on Bun `1.4.5`).

```bash
bun install
bun run typecheck
bun run check:fitness
bun test
bun run src/cli.ts --help
bun run src/cli.ts status --manifest --json
```

Optional standalone binary compilation:

```bash
bun run build:bin
./dist/agyis-occ --version
```

---

## Dual-Platform Co-Development Model

This repository is co-developed natively by **Antigravity** and **OpenCode**:

1. **Unified [`AGENTS.md`](AGENTS.md)**: Loaded natively by both platforms as the single source of truth for commands, safety invariants, and boundaries.
2. **Isolated Worktree Lanes**: Antigravity works on `ag/*` worktrees; OpenCode works on `oc/*` worktrees—eliminating working-tree collisions.
3. **Cross-Platform Author != Verifier**: Changes authored on one platform are reviewed, dogfooded, or contract-audited on the other before merging into `main`.

Read [`docs/dual-platform-workflow.md`](docs/dual-platform-workflow.md) for the operational runbook.

---

## Roadmap

| Phase | Focus | Status |
| :--- | :--- | :--- |
| **Phase 0** | Foundation, Architecture, ADRs, Dual-Platform Rules & Green Bun Skeleton | **Complete (`d0dc39b`)** |
| **Phase 1** | Read-Only OpenCode SQLite Discovery, Compaction Summarizer & Parity | **Complete (`a1ea0d6`)** |
| **Phase 2** | `[CROSSTALK-V1]` Batons, Audit Pipeline v2 JSONL & Fitness/Matrix CI Graduation | **Complete (`ce30bce`)** |
| **Phase 3** | Active Bidirectional Steering (`opencode`/`agy`) & Dual-Platform Stdio MCP | Planned |
| **Phase 4** | Standalone Binary Packaging, `doctor` Diagnostics & Upstream Cohesion Docs | Planned |

Full milestone deliverables and entry/exit verification gates are tracked in [`roadmap.md`](roadmap.md).

---

## License

MIT — Copyright (c) 2026 Agyis Labs Contributors. See [`LICENSE`](LICENSE).
