# ADR-001: Unified Hexagonal Undo Architecture on Zero-Dependency Node 24 TypeScript

## Status
Accepted

## Date
2026-12-26

## Context
AI agents operate across vastly different project types:
- Standard git code repositories where fast, non-destructive working-tree snapshots matter most.
- Non-git folders, documentation sets, or scratch directories where git isn't initialized.
- Regulated or analysis workflows needing a tamper-evident append-only action journal.
- Infrastructure, database migration, and API automation workflows requiring saga-style compensating actions and irreversibility guardrails.

We also need multiple delivery surfaces (CLI, MCP server, lifecycle hooks, and a portable `SKILL.md`) without duplicating core logic, and we want any AI agent to run immediately with zero external dependency installation friction.

## Decision
1. **Single hexagonal core (`src/domain` + `src/use-cases`)** with narrow port interfaces (`SnapshotPort`, `EventStorePort`, `CommandRunnerPort`, `ConfigStorePort`, `ClockPort`).
2. **All three undo subsystems implemented as interchangeable adapters** behind profiles (`git-snapshot`, `fs-snapshot`, `event-journal`, `saga-compensator`, `full-stack`) selected via automated workspace detection (`detect`) or explicit user/model override (`init --profile`).
3. **Non-destructive Git snapshots** using a temporary `GIT_INDEX_FILE` + `git write-tree` + `git commit-tree` + custom ref `refs/agent-undo/<id>` so `HEAD`, active branch, and the user's staging index are never mutated.
4. **Append-only SHA-256 hash-chained JSONL event store** for idempotent action journaling, optimistic concurrency (`expectedVersion`), and tamper detection (`verify`).
5. **Zero-dependency erasable TypeScript on Node.js >= 24**, avoiding `enum`/`namespace`/parameter properties so files execute directly without a build step, including a zero-dependency stdio JSON-RPC 2.0 MCP server.

## Alternatives Considered

### Separate standalone tools per undo type
- Pros: Smaller individual repos.
- Cons: Duplicate config, CLI flags, safety policies, and skill instructions; AI model has to learn 3 tools instead of 1 selector.
- Rejected: Breaks the goal of letting the model pick a project profile from one cohesive system.

### Using `git stash` or auto-commits on the active branch
- Pros: Simple implementation.
- Cons: Pollutes `git log`, collides with user stashes, mutates the staging index, and fails outside git repos.
- Rejected: Unacceptable risk to developer working-tree state.

### Depending on external MCP SDK (`@modelcontextprotocol/server`) + `zod` + `tsc`
- Pros: Official SDK helpers.
- Cons: Adds `node_modules` install/build steps and breaks zero-setup execution from a fresh clone or skill wrapper.
- Rejected for V1 core; the MCP stdio JSON-RPC 2.0 subset we need (`initialize`, `ping`, `tools/list`, `tools/call`) is tiny, well-defined, and strictly testable. Can be revisited in V2 if streamable HTTP or OAuth is added.

## Consequences
- Every use case is tested purely in memory in milliseconds without git or disk access.
- Real integration tests verify git index preservation, blob restore, hash-chain tamper detection, saga rollback, CLI, MCP stdio, and hooks.
- Any AI client (Antigravity, Claude Code, Cursor, Codex) can use the system immediately via CLI, MCP, hooks, or `SKILL.md` with only Node 24 installed.
- Erasable TypeScript constraint is enforced across `src/`, `bin/`, and `tests/`.
