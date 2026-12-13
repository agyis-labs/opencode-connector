# ADR-001: Active Bidirectional Orchestration, 3-Surface Transport & Zero `agyis-harness` Core Coupling

- **Status:** Accepted
- **Date:** 2026-12-13
- **Scope:** Core architecture, authority boundaries, and integration seams

---

## Context

Users working across both **Antigravity** (with `agyis-harness`) and **OpenCode** need more than passive log scraping: they need fast session discovery, compaction-aware summarization, skill/MCP parity inspection, sanitized cross-platform baton handoffs (`[CROSSTALK-V1]`), Audit Pipeline v2 telemetry export, and active bidirectional steering.

At the same time:
1. Writing directly to OpenCode's internal SQLite database (`opencode.db`) risks database corruption, WAL contention, and breakage across OpenCode schema migrations.
2. Coupling OpenCode-specific logic inside `agyis-harness` core would bloat an Antigravity-native harness, couple release cycles, and leak runtime concerns across repository boundaries.

## Decision

1. **Active Bidirectional Orchestration with Strict Authority Separation**:
   - **Reads** (discovery, inspection, summarization, telemetry extraction) execute strictly against OpenCode's SQLite database in read-only mode (`readonly: true` + `PRAGMA query_only = ON`).
   - **Mutations and live steering** execute exclusively through sanctioned native surfaces: `opencode run` / local `opencode api` toward OpenCode, and `agy` / `agyis crosstalk` CLI plus atomic sanitized `inbound_<cid>.json` baton files toward Antigravity.
   - **Raw SQLite writes are strictly forbidden.**

2. **Layered 3-Surface Transport**:
   - **Surface 1 (Read-Only SQLite)**: Fast, schema-tolerant local observation with zero daemon dependency.
   - **Surface 2 (Sanctioned CLI, Local Service API & File Batons)**: Explicit, dry-run-previewed active handoff and steering.
   - **Surface 3 (Dual-Platform Stdio MCP Server — `agyis-occ mcp`)**: Native JSON-RPC tool interface consumable identically by both Antigravity (`mcp_config.json`) and OpenCode (`opencode.json`).

3. **Zero `agyis-harness` Core Coupling**:
   - `agyis-labs/opencode-connector` lives in its own standalone repository and never modifies or imports `agyis-harness` source code.
   - Interoperability is contract-only: `[CROSSTALK-V1]` envelopes, `crosstalk.baton.v1` JSON ledgers, Audit Pipeline v2 JSONL records, CLI invocations, and stdio MCP.

## Consequences

- **Positive**: Safe against OpenCode SQLite corruption; independent release cadence from `agyis-harness`; usable standalone by OpenCode users or paired with Antigravity; clean contract boundaries verifiable via fixture tests.
- **Trade-offs**: Active steering depends on locally available sanctioned CLIs (`opencode`, `agy`, `agyis`) or local OpenCode Service API availability, requiring graceful offline/read-only degradation and clear diagnostics.
