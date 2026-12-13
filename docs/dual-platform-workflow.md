# Dual-Platform Co-Development Workflow (Antigravity + OpenCode)

`agyis-labs/opencode-connector` is built to bridge **Antigravity** and **OpenCode**, and is co-developed natively by both platforms from Day 1. This runbook standardizes rules, isolated Git worktree lanes, cross-platform review pairing, and hermetic test hygiene.

---

## 1. Single Canonical Ruleset: `AGENTS.md`

Both Antigravity and OpenCode natively discover and honor [`AGENTS.md`](../AGENTS.md) at the repository root.

- Keep all repository-wide CLI verification commands, Day-1 safety invariants, TypeScript rules, and upstream boundaries in `AGENTS.md`.
- Do NOT create duplicate, diverging rule files for Antigravity vs OpenCode.
- Keep `AGENTS.md` portable and OSS-clean: zero personal usernames, hostnames, or absolute user-home paths.

---

## 2. Isolated Worktree Lanes (`ag/*` and `oc/*`)

Concurrent edits inside a single working tree cause index locks, clobbered diffs, and tangled histories. Always isolate Antigravity and OpenCode development into dedicated Git branches and worktrees:

| Platform | Branch Prefix | Example Branch | Example Worktree Path |
| :--- | :--- | :--- | :--- |
| **Antigravity** | `ag/` | `ag/phase1-sqlite-driver` | `../opencode-connector-wt-ag-sqlite` |
| **OpenCode** | `oc/` | `oc/phase1-summarize-cli` | `../opencode-connector-wt-oc-summarize` |

### Creating an Isolated Lane

```bash
# From the main repository checkout on clean `main`:
git worktree add -b ag/phase1-sqlite-driver ../opencode-connector-wt-ag-sqlite main
# or for an OpenCode session:
git worktree add -b oc/phase1-summarize-cli ../opencode-connector-wt-oc-summarize main
```

### Keeping Lanes Clean & Merging to `main`

```bash
# Inside your lane worktree before opening a review:
bun run typecheck
bun test
bun run src/cli.ts --version
bun run src/cli.ts status --manifest --json

# After independent cross-platform verification passes:
git checkout main
git merge --ff-only <verified-branch>   # or squash/PR merge
git worktree remove <worktree-path>
git branch -d <verified-branch>
```

Never force-push `main` or run destructive commands (`git reset --hard`, `git clean -fd`) inside a shared checkout.

---

## 3. Cross-Platform `Author != Verifier` Protocol

No platform self-certifies its own diffs before landing on `main`. Use cross-platform pairing so each runtime dogfoods the connector from its own perspective:

### Flow A: Antigravity Authors (`ag/*`) -> OpenCode Verifies
1. **Author (Antigravity)**: Implements the milestone slice on `ag/<topic>`, runs `bun run typecheck` and `bun test`, and ensures clean diff hygiene.
2. **Verifier (OpenCode)**: Checks out `ag/<topic>` read-only (or in a review worktree), audits TypeScript strictness, tests OpenCode CLI/schema/MCP ergonomics natively, and records findings or approval.
3. **Merge**: Only after all verification gates pass and review comments are resolved.

### Flow B: OpenCode Authors (`oc/*`) -> Antigravity Audits
1. **Author (OpenCode)**: Implements the milestone slice on `oc/<topic>`, runs `bun run typecheck` and `bun test`, and validates synthetic fixtures.
2. **Verifier (Antigravity)**: Audits `[CROSSTALK-V1]` envelope fidelity, `crosstalk.baton.v1` JSON schema parity, Audit Pipeline v2 JSONL schema compliance, zero `agyis-harness` core coupling, and OSS path/secret hygiene.
3. **Merge**: Only after Antigravity independent verification passes.

---

## 4. Synthetic-Only Default Tests vs Opt-In Live Smoke Testing

### Default Verification (`bun test`) — 100% Hermetic
- Every test under `tests/` MUST run cleanly in CI and on a bare machine with **no OpenCode installation and no Antigravity installation**.
- Never read `~/.local/share/opencode/opencode.db`, `~/.config/opencode/`, or `~/.gemini/` during `bun test`.
- Phase 1+ SQLite tests create ephemeral synthetic databases in temporary directories (e.g., `mkdtemp`) with controlled fixtures and tear them down after execution.
- Tests should verify resilience even when `OPENCODE_DB_PATH` points to a non-existent path.

### Opt-In Live Read-Only Smoke Testing (Manual / Local Only)
When dogfooding against a real local OpenCode installation (Phase 1+):
1. Gate live probes behind an explicit opt-in environment variable (e.g., `OCC_LIVE_SMOKE=1`) that is **never** set in default `bun test` or GitHub Actions CI.
2. Run strictly read-only (`readonly: true` + `PRAGMA query_only = ON`) and assert redaction is active so live session text or host paths are never dumped into tracked files, screenshots, or PR comments.
3. Never run live steering smoke checks without `--dry-run` first, followed by explicit operator confirmation targeting a disposable scratch session.

---

## 5. Pre-Commit OSS Hygiene Checklist

Before committing on any `ag/*` or `oc/*` branch, verify:
- [ ] `bun run typecheck` exits `0`
- [ ] `bun test` exits `0`
- [ ] Zero `: any` / `as any` / empty `catch {}` introduced
- [ ] Zero personal usernames, hostnames, absolute user-home directory paths, or secrets in tracked files
- [ ] Zero modifications outside `agyis-labs/opencode-connector` (no edits to `agyis-harness`, `~/.agents/skills/`, `~/.config/opencode/`, or live `opencode.db`)
