# ADR-002: Bun-First TypeScript Runtime, Zero-Addon SQLite & `agyis-occ` CLI

- **Status:** Accepted
- **Date:** 2026-12-13
- **Scope:** Language runtime, packaging, SQLite driver, test runner, and CLI binary name

---

## Context

`agyis-labs/opencode-connector` needs:
- Fast CLI startup for interactive agent tool calls and stdio MCP execution.
- Native SQLite access without fragile C++ `node-gyp` native addons (`better-sqlite3`) that break across OSes, architectures, and CI runners.
- Strong static typing for wire contracts (`ConnectorManifest`, `[CROSSTALK-V1]`, Audit Pipeline v2 JSONL, MCP JSON-RPC).
- Straightforward packaging as both a TypeScript package (`@agyis-labs/opencode-connector`) and an optional standalone executable (`agyis-occ`).

## Decision

1. **Bun-First TypeScript (`"type": "module"`)**:
   - Target **Bun `>= 1.2.0`** as the primary runtime (`#!/usr/bin/env bun`), executing TypeScript directly with sub-second startup.
   - Enforce strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, zero `: any`) checked via `tsc --noEmit`.
2. **Zero Runtime Dependencies & Built-In SQLite**:
   - Keep `dependencies` empty in Phase 0 (and avoid third-party runtime dependencies unless justified by a dedicated ADR).
   - Use built-in **`bun:sqlite`** as the primary Phase 1+ read-only SQLite driver, with **`node:sqlite`** as a secondary runtime adapter for Node `>= 22.5` portability—eliminating native C++ addon builds completely.
3. **Built-In Test Runner & Single-File Binary Compilation**:
   - Use `bun test` for sub-second hermetic unit and contract tests.
   - Support standalone binary compilation via `bun build --compile src/cli.ts --outfile dist/agyis-occ`.
4. **Canonical Package & Binary Identity**:
   - Package name: `@agyis-labs/opencode-connector`
   - CLI binary: `agyis-occ` (concise, collision-free, unambiguous across Antigravity and OpenCode shells).

## Consequences

- **Positive**: Zero native compilation failures; instant TypeScript execution and test runs; minimal supply-chain surface (`devDependencies` limited to `@types/bun` and `typescript`); trivial single-binary distribution in Phase 4.
- **Trade-offs**: Primary execution expects Bun `>= 1.2.0` (with Node `>= 22.5` secondary compatibility deferred to the Phase 1 SQLite adapter boundary); protocol parsing (MCP JSON-RPC, CLI flags) is written cleanly in small zero-dependency modules rather than pulling heavy frameworks.
