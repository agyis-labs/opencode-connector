# Roadmap — `@agyis-labs/opencode-connector`

This roadmap defines the phased delivery plan for `agyis-labs/opencode-connector` (`agyis-occ`), including explicit entry criteria, deliverables, and exit verification gates.

---

## Status Overview

| Phase | Milestone | Status |
| :--- | :--- | :--- |
| **Phase 0** | Foundation, Architecture & Governance Lock | **Complete (`d0dc39b`)** |
| **Phase 1** | Read-Only OpenCode Discovery, Summarizer & Parity | **Complete (`a1ea0d6`)** |
| **Phase 2** | Agyis Contract Bridges & Quality Gate Graduation | **Complete (Ready for `main` merge on `ag/phase-2c-quality-gates`)** |
| **Phase 3** | Active Bidirectional Steering & Dual-Platform Stdio MCP | Planned |
| **Phase 4** | Release Packaging & Modular Upstream Cohesion | Planned |

---

## Phase 0 — Foundation, Architecture & Governance Lock

**Status:** Complete (`main` @ `d0dc39b`; Antigravity project registered)

### Deliverables
- [x] Repository scaffold with MIT license (`Copyright (c) 2026 Agyis Labs Contributors`) and `.gitignore` protecting local databases, scratchpads, `.dirtyroom/`, and secret files.
- [x] Unified dual-platform [`AGENTS.md`](AGENTS.md) read natively by both Antigravity and OpenCode.
- [x] Architectural specification ([`docs/architecture.md`](docs/architecture.md)), dual-platform workflow runbook ([`docs/dual-platform-workflow.md`](docs/dual-platform-workflow.md)), and foundational ADRs (`ADR-001` through `ADR-004`).
- [x] Bun-first TypeScript package (`@agyis-labs/opencode-connector`, `0.1.0-alpha.0`, zero runtime dependencies, strict `tsconfig.json`).
- [x] Minimal `agyis-occ` CLI (`--version`, `--help`, `status [--manifest] [--json]`) with `ConnectorManifest` exports and hermetic `bun test` smoke suite.
- [x] Lightweight Ubuntu GitHub Actions CI (`.github/workflows/ci.yml`).
- [x] Local Git repository initialization and initial `main` commit (`d0dc39b`).
- [x] Antigravity workspace registration via `agyis project ensure`.

### Exit Verification Gates
- [x] `bun install` resolves cleanly with zero runtime dependencies (`@types/bun` and `typescript` dev-only).
- [x] `bun run typecheck` exits `0`.
- [x] `bun test` exits `0` in sub-second latency with zero host DB reads.
- [x] `bun run src/cli.ts --version` and `bun run src/cli.ts status --manifest --json` exit `0` and emit valid outputs.
- [x] Zero personal usernames, host paths, or secrets anywhere in tracked files.
- [x] Independent review clearance prior to initial `main` commit.
- [x] Clean local `main` commit (`d0dc39b`) and Antigravity project registration completed by Custodian.

---

## Phase 1 — Read-Only OpenCode Discovery, Summarizer & Parity

**Status:** Complete (`a1ea0d6` on `main`, Antigravity Stage 5 PASS & OpenCode Flow A PASS)

### Entry Criteria
- [x] Phase 0 merged on `main` (`d0dc39b`) with passing CI.

### Deliverables
- [x] Schema-tolerant read-only SQLite driver (`bun:sqlite` primary, `node:sqlite` secondary adapter for Node `>= 22.5`) enforcing `readonly: true` and `PRAGMA query_only = ON`.
- [x] Dynamic schema capability introspection (`sqlite_master` + `PRAGMA table_info`) covering OpenCode `v2.5.1` tables (`project`, `session_v2`, `session_message`, `session_part`, `worktree`, `kv`) and graceful fallback on schema drift (plus legacy `session`/`message`/`part` fallback and inline assistant `data.content` fallback).
- [x] Cross-platform path discovery (`~/.local/share/opencode/opencode.db`, XDG overrides, native `OPENCODE_DB` relative-to-data-dir resolution, `OPENCODE_DB_PATH` override).
- [x] Fail-closed secret and host-path redaction engine (ON by default, with `.dirtyroom/` and `.env`/`.pem`/`.key` blocks).
- [x] CLI commands:
  - [x] `agyis-occ status` (extended with live read-only DB & local service discovery while preserving zero-IO `--manifest`).
  - [x] `agyis-occ sessions` (list, filter by project/worktree/recency, `--include-archived`, `--limit`, `--json`).
  - [x] `agyis-occ inspect <session-id>` (messages, parts, tool invocations, worktree metadata, `--offset`, `--limit`, `--include-reasoning`, redacted output).
  - [x] `agyis-occ summarize <session-id>` (compaction-segmented streaming summary with `--ndjson`, `--segment`, non-double-counted token accounting, and `keepID` window metrics).
  - [x] `agyis-occ parity` (compare shared/Antigravity/OpenCode skills and MCP server surfaces without leaking env values or auth headers).
- [x] Hermetic synthetic OpenCode `v2.5.1` SQLite fixtures in `tests/` plus opt-in live read-only smoke script (`scripts/live-smoke.ts`, gated by `OCC_LIVE_SMOKE=1`).

### Exit Verification Gates
- [x] `bun run typecheck` and `bun test` pass with synthetic SQLite fixtures (zero host DB access in default test runs).
- [x] Explicit write-attempt test proves SQLite driver rejects mutations (`PRAGMA query_only = ON`).
- [x] Redaction test suite verifies secret scrubbing, path anonymization, and `.dirtyroom/` hard blocks.
- [x] Cross-platform verification (`ag/*` authored -> OpenCode verified before merging to `main`).

---

## Phase 2 — Agyis Contract Bridges & Quality Gate Graduation

**Status:** Complete (Batons `60be9ab` & Telemetry `9b62e34` on `main`; Fitness Gate & Multi-OS CI Matrix on `ag/phase-2c-quality-gates`)

### Entry Criteria
- [x] Phase 1 read-only driver, redaction engine, and discovery commands merged on `main` (`a1ea0d6`).

### Deliverables
- [x] `[CROSSTALK-V1]` baton exporter and atomic `inbound_<cid>.json` writer (`agyis-occ baton`):
  - [x] Full `crosstalk.baton.v1` JSON schema compatibility with `agyis-harness`.
  - [x] Hop ceiling (`<= 3`, default `2`), self-target rejection, lineage/project-lineage cycle detection, `.dirtyroom/` hard blocks, and `.git/info/exclude` hygiene.
  - [x] Sanctioned CLI dispatch with `--fallback-model` hot-swap failover on transient OpenCode errors and same-session continuation (`--to-cid`).
  - [x] Hermetic cross-contract parity fixtures validated against `agyis-harness`'s `parse_crosstalk_envelope` contract.
- [x] Audit Pipeline v2 normalized JSONL telemetry exporter (`agyis-occ telemetry`):
  - [x] Normalized streams for `sessions`, `steps`, `tool_calls`, and `user_interventions` with default fail-closed redaction and atomic file output.
- [x] **Quality Gate Graduation**:
  - [x] AST-backed architectural fitness gate (`bun run check:fitness` via `scripts/check-fitness.ts`) enforcing acyclic module imports (DAG), layer boundaries, file-size ceilings, zero `: any`, zero TS suppressions, zero empty `catch {}`, zero CommonJS, zero runtime deps, and public OSS hygiene.
  - [x] Multi-OS GitHub Actions CI matrix expanded to Ubuntu, macOS, and Windows (`.github/workflows/ci.yml` with Bun + Node.js 24).

### Exit Verification Gates
- [x] Architectural fitness gate (`bun run check:fitness`) passes with `0` violations.
- [x] Contract fixture verification confirms `[CROSSTALK-V1]` envelope and `crosstalk.baton.v1` parity across both the hermetic test suite and read-only `agyis-harness` parity verification without importing or editing `agyis-harness` code.
- [ ] Remote Ubuntu/macOS/Windows CI matrix green run (multi-OS workflow matrix is configured in `.github/workflows/ci.yml` and the full Linux local test/fitness/typecheck suite passes; remote macOS and Windows runner execution activates when pushed to GitHub).

---

## Phase 3 — Active Bidirectional Steering & Dual-Platform Stdio MCP

**Status:** Planned

### Entry Criteria
- Phase 2 baton contract, redaction guards, and fitness/matrix CI merged on `main`.

### Deliverables
- Sanctioned active steering (`agyis-occ steer`):
  - OpenCode direction via `opencode run` and local `opencode api` (reading local `service.json` auth material in memory only, never logging tokens).
  - Antigravity direction via sanctioned `agy` and `agyis crosstalk` CLI surfaces.
  - Safe-by-default `--dry-run` preflight preview, explicit `--send` / confirmation gating, and D6 hop/cycle enforcement.
- Dual-platform stdio MCP server (`agyis-occ mcp`):
  - Lean, deterministic stdio JSON-RPC MCP tool surface usable natively by both Antigravity (`mcp_config.json`) and OpenCode (`opencode.json`).
  - Read-only discovery tools (`occ_status`, `occ_list_sessions`, `occ_inspect_session`, `occ_summarize_session`, `occ_check_parity`) and guarded orchestration tools (`occ_export_baton`, `occ_steer_session`).

### Exit Verification Gates
- Hermetic transport tests cover dry-run preflight, credential non-leakage, hop/cycle rejection, and stdio MCP JSON-RPC protocol compliance.
- End-to-end dogfooding verified in both Antigravity and OpenCode MCP host sessions.

---

## Phase 4 — Release Packaging & Modular Upstream Cohesion

**Status:** Planned

### Entry Criteria
- Phase 3 bidirectional steering and stdio MCP server merged and dogfooded on both platforms.

### Deliverables
- `bun build --compile` single-file binary builds across supported platforms (`dist/agyis-occ`).
- Package publishing readiness (`@agyis-labs/opencode-connector`) and SemVer release checklist.
- `agyis-occ doctor` environment diagnostics (Bun/Node runtime check, read-only DB probe, local service availability, Antigravity/OpenCode MCP registration verification).
- Optional zero-coupling discovery documentation showing how `agyis-harness` and OpenCode users wire `agyis-occ` via CLI/MCP configuration without modifying `agyis-harness` core.

### Exit Verification Gates
- Compiled binary smoke tests pass (`--version`, `status --manifest --json`, `doctor --json`).
- Full matrix CI, architectural fitness gate, and security/hygiene audit pass cleanly prior to `v0.1.0` tagging.
