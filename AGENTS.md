# AGENTS.md — Canonical Dual-Platform Rules (`@agyis-labs/opencode-connector`)

This file is the single canonical ruleset loaded natively by **both Antigravity and OpenCode** agents working in `agyis-labs/opencode-connector`. Every human contributor, Antigravity session, and OpenCode session must follow these invariants without exception.

---

## 1. Explicit Verification Commands

Always run these commands after your final edit and confirm exit code `0` before reporting completion:

```bash
bun run typecheck                          # Strict TypeScript check (tsc --noEmit)
bun run check:fitness                      # AST architectural fitness gate (DAG, LOC, TS & OSS hygiene)
bun test                                   # Hermetic Bun test suite (zero live host DB reads)
bun run src/cli.ts --help                  # Verify CLI usage and command registry
bun run src/cli.ts --version               # Verify package name and SemVer output
bun run src/cli.ts status --manifest --json # Verify ConnectorManifest JSON contract
```

- Keep individual unit/contract test files fast (sub-second execution) and 100% hermetic using temporary directories and synthetic fixtures.
- Never extrapolate unrun checks or represent partial runs as full passes. Report exact commands executed and observed outcomes.

---

## 2. Day-1 Runtime Safety Invariants

Every transport, CLI subcommand, baton writer, and MCP tool in this repository MUST enforce all five invariants from Day 1:

1. **Strict Read-Only SQLite Discovery (Zero Raw DB Writes)**
   - Open OpenCode's database (`~/.local/share/opencode/opencode.db` or `OPENCODE_DB_PATH`) strictly read-only (`{ readonly: true }` in `bun:sqlite`, equivalent read-only mode in `node:sqlite`) and immediately issue `PRAGMA query_only = ON`.
   - Never execute `INSERT`, `UPDATE`, `DELETE`, `CREATE`, `ALTER`, `DROP`, `VACUUM`, or WAL-mutating pragmas against OpenCode or Antigravity databases.
   - Validate table/column availability via `sqlite_master` and `PRAGMA table_info(...)` before querying so schema drift degrades gracefully.

2. **Sanctioned Steering Only (CLI & Local Service APIs)**
   - All live mutations, session dispatch, or mid-flight steering MUST traverse sanctioned native interfaces (`opencode run`, `opencode api`, `agy`, `agyis crosstalk`).
   - Require explicit `--dry-run` preview support and explicit confirmation/opt-in flags before live dispatch.
   - Local service credentials (e.g., OpenCode `service.json` tokens or Antigravity CSRF tokens) must be read in-memory only and NEVER echoed to stdout, stderr, logs, batons, or telemetry artifacts.

3. **Fail-Closed Secret & Path Redaction (ON by Default)**
   - Redact API keys, Bearer/Authorization headers, CSRF tokens, private key blocks, and host-specific absolute paths (anonymizing user home and workspace paths to `~` and `<workspace>`) by default on every outbound payload (`baton`, `telemetry`, `summarize`, and MCP responses).
   - If a redaction check cannot be evaluated safely, fail closed rather than leaking raw text.

4. **Sensitive Artifact & `.dirtyroom/` Hard Blocks**
   - Hard-block any outbound artifact reference or payload pointing into `.dirtyroom/` or sensitive credential files (`.env`, `.env.*`, `*.pem`, `*.key`, SSH private keys).
   - Report blocked categories explicitly in redaction metadata rather than silently dropping warnings.

5. **`[CROSSTALK-V1]` Hop Ceiling & Cycle Detection**
   - Enforce a hard hop ceiling of `max_hops <= 3` (default `2`). Reject `hop > max_hops`.
   - Reject self-targeted dispatches (`target_cid === from_cid`), repeated conversation IDs in `lineage`, and cross-project bounce-back cycles in `project_lineage`.

---

## 3. Code Quality & TypeScript Hygiene

- **Bun-First, Zero Runtime Dependencies**: Keep `dependencies` empty unless an ADR explicitly approves a runtime dependency. Use built-in `bun:sqlite` (with `node:sqlite` secondary adapter for Node `>= 22.5` in Phase 1+).
- **Strict Type Safety**: Zero `: any`, `as any`, or `@ts-ignore` in `src/` or `tests/`. Use `unknown` with explicit runtime narrowing and `readonly` data contracts.
- **No Error Swallowing**: Never hide failures behind empty `catch {}` blocks or unguarded exit-code masking.
- **ESM Hygiene**: This repository uses `"type": "module"`. Never use CommonJS `require()` or `module.exports` in `.ts` / `.js` files.

---

## 4. Dual-Platform Development Workflow

See [`docs/dual-platform-workflow.md`](docs/dual-platform-workflow.md) and [`docs/decisions/ADR-004-dual-platform-development.md`](docs/decisions/ADR-004-dual-platform-development.md) for the complete runbook.

1. **Isolated Worktree Lanes**:
   - Antigravity sessions work on `ag/<topic>` branches in dedicated worktrees.
   - OpenCode sessions work on `oc/<topic>` branches in dedicated worktrees.
   - Never share a mutable working directory across concurrent Antigravity and OpenCode sessions.
2. **Cross-Platform Author != Verifier Pairing**:
   - Work authored on `ag/*` is independently reviewed/dogfooded by OpenCode (or an independent reviewer lane) before merging to `main`.
   - Work authored on `oc/*` is independently audited by Antigravity for `[CROSSTALK-V1]`, Audit Pipeline v2, and `agyis-harness` contract parity before merging to `main`.
3. **Hermetic Test Discipline**:
   - Unit and integration tests MUST NEVER read, write, or depend on the host's live `~/.local/share/opencode/opencode.db`, `~/.config/opencode/`, or `~/.gemini/`.
   - Live read-only smoke verification against a host database must be explicitly opt-in (environment-gated) and never executed by default in `bun test`.
4. **Public OSS Hygiene**:
   - Zero personal usernames, hostnames, absolute user-home directory paths, API keys, or private repository references anywhere in tracked files, docs, fixtures, or tests. Always use portable placeholders (`~`, `<workspace>`, `~/.local/share/opencode/opencode.db`, `~/.gemini/`).

---

## 5. Upstream Boundary (`agyis-harness`)

- `agyis-labs/opencode-connector` maintains **zero core code coupling** to `agyis-harness`.
- Do NOT edit `agyis-harness` source files, `~/.agents/skills/`, or `~/.config/opencode/` from tasks scoped to this repository.
- Interoperability with `agyis-harness` and Antigravity is strictly **contract-only**:
  - `[CROSSTALK-V1]` prompt envelopes and `crosstalk.baton.v1` JSON ledgers (`inbound_<cid>.json`)
  - Audit Pipeline v2 normalized JSONL telemetry
  - Sanctioned CLI invocations (`agyis-occ`, `opencode`, `agy`, `agyis`)
  - Dual-platform stdio MCP server (`agyis-occ mcp`)
