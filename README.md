# agent-undo

A unified, pluggable undo and safety system for AI coding agents — supporting **working-tree snapshots** (git refs & content-addressed FS blobs), **tamper-evident event journaling** (SHA-256 hash-chained JSONL), and **saga compensating actions** (reverse-order rollback with irreversibility gates) — delivered across **CLI, MCP server, lifecycle hooks, and a portable `SKILL.md`**.

Includes a built-in **project detector (`detect`)** so the AI model can inspect any workspace and choose the right undo profile for that project.

## Architecture

```mermaid
flowchart TD
    AI["AI Agent / Developer"]
    AI --> CLI["CLI (bin/agent-undo.ts)"]
    AI --> MCP["MCP Server (stdio JSON-RPC 2.0)"]
    AI --> HOOK["Lifecycle Hooks (pre-tool / post-tool)"]
    AI --> SKILL["Skill (skills/agent-undo/SKILL.md)"]
    SKILL --> CLI

    CLI --> UC["Use Cases (src/use-cases/)"]
    MCP --> UC
    HOOK --> UC

    UC --> DOM["Domain Core (types, policies, ports)"]
    DOM --> GIT["GitSnapshotAdapter (refs/agent-undo/*)"]
    DOM --> FS["FsSnapshotAdapter (SHA-256 blobs)"]
    DOM --> JRN["JsonlEventStore (hash-chained JSONL)"]
    DOM --> CMD["ShellCommandRunner (saga execution)"]
    DOM --> CFG["FsConfigStore (.agent-undo/config.json)"]
```

## Profiles (AI Model Picks per Project)

| Profile | Snapshots | Event Journal | Saga Compensator | Best For |
| :--- | :--- | :--- | :--- | :--- |
| `git-snapshot` | Git refs (`refs/agent-undo/*`) | Off | Off | Standard git repos (never alters `HEAD` or staged index) |
| `fs-snapshot` | SHA-256 content-addressed blobs | Off | Off | Non-git directories, scripts, docs |
| `event-journal` | Off | Hash-chained JSONL | Off | Audit-first / compliance / analysis workspaces |
| `saga-compensator` | Off | Hash-chained JSONL | On | DB migrations, infra, deploys, external API workflows |
| `full-stack` | Git (or FS fallback) | Hash-chained JSONL | On | Production repos combining code, side effects, and audits |

## Quickstart (Node.js >= 24, zero dependencies)

```bash
# 1. Let the model inspect the project and pick the best profile
node ./bin/agent-undo.ts detect --cwd . --json

# 2. Initialize (auto-detected, or pass --profile <name>)
node ./bin/agent-undo.ts init --profile auto --cwd .

# 3. Create a non-destructive checkpoint
node ./bin/agent-undo.ts checkpoint -m "before refactor" --cwd .

# 4. Preview & rollback (automatically takes a safety snapshot first!)
node ./bin/agent-undo.ts undo --dry-run --cwd .
node ./bin/agent-undo.ts undo --cwd .

# 5. Classify a risky command
node ./bin/agent-undo.ts classify "git reset --hard HEAD~1"

# 6. Verify hash-chained event journal integrity & run diagnostics
node ./bin/agent-undo.ts verify --cwd .
node ./bin/agent-undo.ts doctor --cwd .

# 7. Prune old checkpoints & garbage-collect orphaned FS blobs
node ./bin/agent-undo.ts gc --keep 20 --cwd .

# 8. Run tests
npm test

# 9. Generate MCP & hook config files
node ./bin/agent-undo.ts integrations --target all --write --cwd .
```

> Pass `--json` to any CLI command for machine-readable output; omit `--json` for formatted human summaries. In sandboxed environments where `.git/objects` is read-only, `agent-undo` automatically falls back to content-addressed `fs` blob snapshots and reports the fallback in `doctor`.

## Running as an MCP Server or Hook

- **MCP server (stdio):** `node ./bin/agent-undo.ts mcp` (see [integrations/mcp/mcp_config.example.json](integrations/mcp/mcp_config.example.json))
- **Hooks:** `node ./bin/agent-undo.ts hook pre-tool` / `hook post-tool` (see [integrations/hooks/hooks.example.json](integrations/hooks/hooks.example.json))

## Docs

- [spec/capability-map.md](spec/capability-map.md)
- [spec/SPEC-agent-undo.md](spec/SPEC-agent-undo.md)
- [docs/decisions/ADR-001-unified-hexagonal-undo-architecture.md](docs/decisions/ADR-001-unified-hexagonal-undo-architecture.md)
- [skills/agent-undo/SKILL.md](skills/agent-undo/SKILL.md)
