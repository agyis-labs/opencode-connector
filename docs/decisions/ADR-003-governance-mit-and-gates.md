# ADR-003: MIT Licensing, Day-1 Runtime Safety Invariants & Phased CI Gate Graduation

- **Status:** Accepted
- **Date:** 2026-12-13
- **Scope:** Licensing, OSS hygiene, runtime security invariants, and CI quality gates

---

## Context

`agyis-labs/opencode-connector` bridges two distinct agent ecosystems: OpenCode (MIT-licensed, permissive OSS community) and `agyis-harness` (Apache-2.0). Because the connector inspects local coding sessions, constructs cross-project batons, and invokes active steering commands, security and privacy regressions cannot be deferred until late milestones—yet heavy multi-OS CI matrices and architectural linters before Phase 1 modules exist would add friction without signal.

## Decision

1. **MIT License (`Copyright (c) 2026 Agyis Labs Contributors`)**:
   - Adopt the standard MIT License to align cleanly with OpenCode's permissive ecosystem while remaining 100% compatible with Apache-2.0 `agyis-harness`.
   - Enforce strict public OSS hygiene from commit 1: zero personal usernames, hostnames, absolute user-home directory paths, secrets, or private repository references in tracked files.

2. **Day-1 Non-Negotiable Runtime Safety Invariants**:
   - **Strict Read-Only SQLite**: `{ readonly: true }` + `PRAGMA query_only = ON`; zero raw DB writes.
   - **Fail-Closed Redaction ON by Default**: Secret scrubbing (API keys, Bearer/CSRF/service tokens, PEM blocks) and host-path anonymization (`~`, `<workspace>`).
   - **Hard-Blocked Outbound Categories**: `.dirtyroom/` paths/references and credential artifacts (`.env`, `.env.*`, `*.pem`, `*.key`).
   - **Bounded Crosstalk Topology**: `[CROSSTALK-V1]` hop ceiling `max_hops <= 3` (default `2`), self-target rejection, and lineage/project-lineage cycle detection.
   - **Guarded Active Steering**: `--dry-run` preview by default and explicit confirmation/send flags before live dispatch.

3. **Phased CI & Quality Gate Graduation**:
   - **Phase 0–1 (Lightweight Gate)**: Ubuntu GitHub Actions workflow running `bun install --frozen-lockfile`, `bun run typecheck`, `bun test`, and CLI smoke checks (`--version`, `status --manifest --json`).
   - **Phase 2+ (Graduated Gate)**: Expand CI to Ubuntu/macOS/Windows matrix and add an automated architectural fitness gate verifying acyclic module imports (DAG), file-size ceilings, zero `: any`, and zero empty `catch {}`.

## Consequences

- **Positive**: Permissive, frictionless OSS adoption; security invariants are built into every module from the first line of code rather than retrofitted; fast CI feedback during Phases 0–1 with a locked, predictable graduation trigger in Phase 2.
- **Trade-offs**: Contributors must treat redaction and dry-run previews as first-class API contracts even in early alpha commands.
