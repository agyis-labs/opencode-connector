# ADR-004: Dual-Platform Co-Development (`AGENTS.md`, `ag/*` & `oc/*` Worktrees, Cross-Platform Verification)

- **Status:** Accepted
- **Date:** 2026-12-13
- **Scope:** Contributor workflow, agent governance, branching, and independent verification

---

## Context

`agyis-labs/opencode-connector` serves both **Antigravity** and **OpenCode** as first-class peers. Developing it exclusively inside one agent risks blind spots: Antigravity-only changes may overlook OpenCode CLI/MCP ergonomics, while OpenCode-only changes may drift from `agyis-harness`'s `[CROSSTALK-V1]` and Audit Pipeline v2 contracts. Furthermore, running both platforms simultaneously in the same working copy risks file clobbering and Git index conflicts.

## Decision

1. **Unified Root `AGENTS.md`**:
   - Maintain a single canonical `AGENTS.md` at the repository root read natively by both Antigravity and OpenCode.
   - Prohibit platform-forked rule files that could drift out of sync.

2. **Isolated Git Worktree Lanes (`ag/*` and `oc/*`)**:
   - Antigravity sessions develop on `ag/<topic>` branches inside dedicated Git worktrees.
   - OpenCode sessions develop on `oc/<topic>` branches inside dedicated Git worktrees.
   - Concurrent agents never share a mutable working directory.

3. **Cross-Platform `Author != Verifier` Pairing**:
   - Changes authored on `ag/*` are independently reviewed and dogfooded natively on OpenCode (or an independent reviewer lane) before merging into `main`.
   - Changes authored on `oc/*` are independently audited on Antigravity for `[CROSSTALK-V1]` envelope parity, Audit Pipeline v2 compliance, and zero `agyis-harness` core coupling before merging into `main`.

4. **Hermetic Synthetic Tests by Default**:
   - `bun test` runs strictly against synthetic in-memory / temporary-directory fixtures with zero access to live host databases (`~/.local/share/opencode/opencode.db`) or user configs (`~/.config/opencode/`, `~/.gemini/`).
   - Live read-only dogfooding against a host database is strictly opt-in and never part of CI.

## Consequences

- **Positive**: Real continuous dogfooding across both target platforms; clean separation of authoring and verification; zero working-tree races; deterministic CI on any host.
- **Trade-offs**: Contributors manage an extra `git worktree add/remove` step per feature branch, documented concisely in [`docs/dual-platform-workflow.md`](../dual-platform-workflow.md).
