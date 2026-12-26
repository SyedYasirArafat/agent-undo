# Spec: agent-undo — V1

## Objective

Provide a unified, pluggable undo and safety system for AI coding agents that supports **all three undo paradigms** (working-tree snapshots, tamper-evident event journaling, and saga compensating actions) and **all delivery surfaces** (CLI, MCP server, lifecycle hooks, and portable `SKILL.md`), with an automated **project detector and profile selector** so the AI model can choose the right undo type for any project.

## Tech Stack

- **Runtime:** Node.js `>= 24.0.0` (native ESM + built-in TypeScript type stripping — zero build step, zero runtime npm dependencies)
- **Test Runner:** `node:test` + `node:assert/strict`
- **External Tools:** `git` (for `git-snapshot` adapter; automatically falls back to `fs-snapshot` when outside a git repo)
- **Optional Tooling:** Python 3 (only for running `.agents/skills/skill-creator/scripts/quick_validate.py`)

## Undo Profiles

| Profile | Snapshot Backend | Event Journal | Saga Compensator | Best For |
| :--- | :--- | :--- | :--- | :--- |
| `git-snapshot` | Git refs (`refs/agent-undo/*`) | Disabled | Disabled | Local git codebases where file rollback is primary |
| `fs-snapshot` | Content-addressed SHA-256 blobs | Disabled | Disabled | Non-git directories, docs, scratch workspaces |
| `event-journal` | Disabled | Hash-chained JSONL | Disabled | Audit-first / analysis repos needing tamper-evident action logs |
| `saga-compensator` | Optional (`auto`) | Hash-chained JSONL | Enabled | Infra, DB migrations, deploy, API automation with side effects |
| `full-stack` | Git (or FS fallback) | Hash-chained JSONL | Enabled | Production / multi-tool / high-risk projects |

## Delivery Modes

- `skill-cli`: Portable `SKILL.md` + `agent-undo` CLI (universal baseline)
- `mcp`: Zero-dependency stdio JSON-RPC 2.0 MCP server (`agent_undo_*` tools)
- `hooks`: Stdin/stdout JSON pre-tool and post-tool lifecycle hook handlers

## Commands

- CLI: `node ./bin/agent-undo.ts <command> [options]`
- MCP Server: `node ./bin/agent-undo.ts mcp`
- Hook Handler: `node ./bin/agent-undo.ts hook <pre-tool|post-tool>`
- Test Suite: `node --test tests/unit/*.test.ts tests/integration/*.test.ts`
- Skill Validation: `python3 .agents/skills/skill-creator/scripts/quick_validate.py skills/agent-undo`

## Project Structure

```text
spec/            → Capability map and V1 specification
docs/decisions/  → Architecture Decision Records (ADRs)
src/domain/      → Entities, value objects, policies, ports (zero I/O)
src/use-cases/   → Application orchestration (depends only on domain/)
src/adapters/    → Git, FS blob, JSONL event store, config, clock, shell runner
src/interfaces/  → CLI, stdio MCP server, lifecycle hook handler
src/container.ts → Composition root wiring adapters to use cases
bin/             → Executable CLI entry point
integrations/    → Example MCP and hook configuration files
skills/agent-undo/ → Distributable AI agent skill + progressive-disclosure references
tests/           → Unit (in-memory) and integration (real temp repos) tests
```

## Code Style

- Erasable TypeScript only (no `enum`, no `namespace`, no constructor parameter properties) so Node 24 runs `.ts` directly.
- Explicit `.ts` extensions on relative ESM imports.
- Structured discriminated error objects (`UndoError`) with machine-readable `code`, human-readable `message`, and optional `suggestion`.
- Immutable domain records; validate external inputs at interface boundaries (CLI flags, MCP tool args, hook stdin JSON, config files).

## Testing Strategy

- **Unit tests (`tests/unit/`):** Exercise every use case and policy with pure in-memory adapters (`tests/helpers/in-memory-adapters.ts`). Verify idempotency, hash-chain tampering detection, reverse-order saga compensation, partial compensation failures, irreversibility blocking, and profile recommendation rules.
- **Integration tests (`tests/integration/`):** Exercise real temp git repos (preserving `HEAD`, branch, and staged index!), non-git directories (blob snapshots + selective restore + untracked cleanup), JSONL persistence + corruption detection, real shell saga execution + rollback, CLI commands, MCP JSON-RPC stdio handshake + tool calls, and hook JSON stdin/stdout responses.

## Boundaries

- **Always do:** Create a safety snapshot before applying a non-dry-run rollback; preserve user `HEAD`, branch, and staging index during git snapshots/rollbacks; validate paths stay inside workspace root (prevent path traversal); keep MCP `stdout` strictly JSON-RPC.
- **Ask first:** Execute any `irreversible` action or saga step without `confirmIrreversible: true`; delete `.agent-undo/` history outside retention rules.
- **Never do:** Run `git reset --hard` or `git clean -fd` on the user's repo; silently swallow compensation failures; write debug logs to MCP `stdout`.

## Success Criteria

1. `node --test` passes all unit and integration tests with zero failures.
2. Git checkpoint creation and rollback preserve the user's `HEAD`, active branch, and staged index byte-for-byte.
3. Non-git workspace checkpoint and rollback restore modified, deleted, and remove newly added files accurately (with safety backup for undo-of-undo).
4. Event journal detects any tampered or reordered line via SHA-256 chain verification and deduplicates identical `eventId` writes.
5. Saga runner executes compensations in strict reverse order on step failure, refuses unconfirmed irreversible steps, and surfaces compensation failures explicitly.
6. `detect` inspects real project signals and outputs a justified profile + delivery mode recommendation.
7. MCP server completes `initialize` → `tools/list` → `tools/call` over stdio JSON-RPC 2.0 cleanly.
8. `hook pre-tool` blocks/warns on destructive commands per policy and auto-checkpoints on mutating tools.
9. `skills/agent-undo/SKILL.md` passes `quick_validate.py` and is also installed under `.agents/skills/agent-undo/`.
