---
name: agent-undo
description: Choose and operate the right undo, checkpoint, rollback, event journal, or saga compensation system for any project. Use this skill whenever starting edits on a repo, planning risky refactors, running database migrations or infra/API commands, or whenever the user mentions undo, rollback, checkpoint, restore, snapshot, audit trail, reversibility, or setting up safe recovery for AI agents — even if they don't name agent-undo explicitly.
---

# agent-undo

A unified undo system that lets you inspect a project and choose the right safety profile — working-tree snapshots (`git-snapshot` / `fs-snapshot`), tamper-evident action logging (`event-journal`), compensating side-effect rollback (`saga-compensator`), or all three (`full-stack`) — across CLI, MCP server, and lifecycle hooks.

## Workflow: Choose Your Undo Type First

Before mutating a project that does not yet have `.agent-undo/config.json`:

1. **Detect workspace signals:**
   ```bash
   ./scripts/run-agent-undo.sh detect --cwd . --json
   ```
2. **Choose the profile** using the returned recommendation (or override when the task's risk differs from repo signals):
   - **`git-snapshot`** — Git repo with local file edits only (non-destructive `refs/agent-undo/*`; never touches `HEAD` or staged index).
   - **`fs-snapshot`** — Non-git workspace (content-addressed SHA-256 blobs).
   - **`event-journal`** — Audit-first / compliance / documentation workflows needing a hash-chained JSONL trail.
   - **`saga-compensator`** — Infra, DB migrations, deploys, or external API mutations needing ordered reverse compensation.
   - **`full-stack`** — Production repos mixing code edits, migrations/infra, and audit needs (all 3 systems enabled).
   See [references/profiles.md](./references/profiles.md) for full tradeoffs and decision rules.
3. **Initialize the project:**
   ```bash
   ./scripts/run-agent-undo.sh init --profile <chosen|auto> --cwd . --json
   ```
   To generate MCP or lifecycle hook configs as well, see [references/mcp-and-hooks.md](./references/mcp-and-hooks.md).

## Operating Rules

### 1. Checkpoint before editing
Before a multi-file refactor, generated code pass, or risky command (when snapshots are enabled):
```bash
./scripts/run-agent-undo.sh checkpoint -m "<short intent>" --cwd . --json
```

### 2. Classify before running shell or external actions
```bash
./scripts/run-agent-undo.sh classify "<command>" --json
```
- **`reversible`**: Safe under working-tree snapshot.
- **`compensatable`**: Record the inverse command or wrap in a saga (`saga run`).
- **`irreversible`**: ALWAYS explain the blast radius and ask the user for explicit confirmation before executing. Never bypass an `IRREVERSIBLE_BLOCKED` error silently.
See [references/reversibility.md](./references/reversibility.md) for the classification matrix.

### 3. Preview before rolling back
ALWAYS run `--dry-run` (or `diff <checkpointId>`) before applying a rollback so the user sees exact added/modified/deleted paths:
```bash
./scripts/run-agent-undo.sh rollback <checkpointId> --dry-run --cwd . --json
./scripts/run-agent-undo.sh rollback <checkpointId> --cwd . --json
```
Rollbacks automatically create an `auto-safety` checkpoint first, so even a rollback can be undone. For selective restore, pass `--path file1,file2`.

### 4. Use sagas for multi-step side effects
When a task runs ordered steps with external side effects (DB migration + config update + deploy), write a JSON saga definition with `reversibility`, `action`, and idempotent `compensate` commands, preview with `--dry-run`, then execute:
```bash
./scripts/run-agent-undo.sh saga run plan.json --dry-run --cwd . --json
./scripts/run-agent-undo.sh saga run plan.json --cwd . --json
```
If any compensation fails (`COMPENSATION_INCOMPLETE`), surface every `manualRemediation` item to the user verbatim.

### 5. Verify journal integrity & run health checks
When `event-journal` or `full-stack` is active, confirm the hash chain is intact after important sessions:
```bash
./scripts/run-agent-undo.sh verify --cwd . --json
./scripts/run-agent-undo.sh doctor --cwd . --json
```
To prune expired checkpoints and reclaim orphaned FS blobs:
```bash
./scripts/run-agent-undo.sh gc --keep 20 --cwd . --json
```
In read-only `.git` sandboxes, `agent-undo` automatically falls back to content-addressed `fs` blob snapshots and reports the fallback in `doctor`.

## Quick Undo
```bash
./scripts/run-agent-undo.sh undo --dry-run --cwd . --json
./scripts/run-agent-undo.sh undo --cwd . --json
```
Omit `--json` for concise human-readable summaries. Reverts the latest non-safety checkpoint, or compensates the most recent completed saga when snapshots are disabled.
