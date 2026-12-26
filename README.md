# agent-undo

**An undo button and safety net for AI coding agents.**

![Node >= 24](https://img.shields.io/badge/node-%3E%3D24-339933)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue)
![License: MIT](https://img.shields.io/badge/license-MIT-yellow)

AI agents edit files fast, run shell commands, and sometimes break things. `agent-undo` lets your agent **checkpoint before acting**, **preview changes before reverting**, **block dangerous commands**, and **undo multi-step workflows** — without touching your git branch, commits, or staged files.

It scans your project and picks the right undo mode automatically, so you can use it on anything from a scratch folder to a production repo.

---

## Why `agent-undo`?

- **Won't mess up your git:** Snapshots live in private refs (`refs/agent-undo/*`) built with a temp index — your `HEAD`, branch, stash, and staged changes stay untouched.
- **Works even without git:** Falls back to deduplicated SHA-256 file snapshots if there's no `.git` folder (or if `.git` is read-only inside a sandbox).
- **Undo the undo:** Every rollback automatically saves a safety backup first.
- **Covers more than files:** Includes a tamper-evident action log (`event-journal`) and reverse-order rollback for multi-step commands (`saga-compensator`).
- **Runs everywhere, zero setup:** One codebase, **zero npm dependencies**, works as a **CLI**, **MCP server**, **lifecycle hook**, or **AI Agent Skill**.

---

## Quickstart

Requires **Node.js >= 24** (runs TypeScript natively — no `npm install` or build step needed).

```bash
git clone https://github.com/SyedYasirArafat/agent-undo.git
cd agent-undo

# 1. Inspect your project and see the recommended mode
node ./bin/agent-undo.ts detect --cwd .

# 2. Initialize .agent-undo/config.json (auto-picks the best profile)
node ./bin/agent-undo.ts init --profile auto --cwd .

# 3. Save a checkpoint before letting an agent edit
node ./bin/agent-undo.ts checkpoint -m "before refactor" --cwd .

# 4. Preview what undo would change, then roll back
node ./bin/agent-undo.ts undo --dry-run --cwd .
node ./bin/agent-undo.ts undo --cwd .
```

Example output from `doctor`:

```text
agent-undo doctor: HEALTHY

  [OK] node-runtime: Node.js 24.22.2 supports native TypeScript stripping.
  [OK] git-repository: Git repository detected and .git/objects is writable.
  [OK] gitignore: .gitignore excludes .agent-undo/.
  [OK] config: Initialized with profile "full-stack" (backend=git, journal=true, saga=true).
  [OK] checkpoints: 1 checkpoint(s) stored (retention limit: 50).
  [OK] event-journal: SHA-256 hash chain valid across 3 event(s).
```

> **Tip:** Add `--json` to any command for machine-readable output (great for agents and scripts). Omit `--json` for concise human summaries.

---

## Pick the Right Mode

Run `detect` and let the AI pick automatically — or pass `--profile <name>` to override:

| Profile | File Snapshots | Action Log | Saga Rollback | Best For |
| :--- | :---: | :---: | :---: | :--- |
| `git-snapshot` | Git refs | — | — | Everyday git repos where edits are local files |
| `fs-snapshot` | SHA-256 blobs | — | — | Folders without git (scripts, docs, sandboxes) |
| `event-journal` | — | Hash-chained JSONL | — | Audit-first or read-mostly analysis repos |
| `saga-compensator` | — | Hash-chained JSONL | Yes | DB migrations, infra, deploys, API scripts |
| `full-stack` | Git (or FS fallback) | Hash-chained JSONL | Yes | Production repos combining code + side effects |

```bash
# Override the detected profile anytime
node ./bin/agent-undo.ts init --profile full-stack --delivery skill-cli,mcp,hooks --policy block --force --cwd .
```

---

## Common Workflows

### Roll back a single file (selective undo)

```bash
node ./bin/agent-undo.ts list --cwd .
node ./bin/agent-undo.ts diff <checkpointId> --cwd .
node ./bin/agent-undo.ts rollback <checkpointId> --path src/app.ts --dry-run --cwd .
node ./bin/agent-undo.ts rollback <checkpointId> --path src/app.ts --cwd .
```

### Check if a command is safe before running it

```bash
node ./bin/agent-undo.ts classify "rm -rf ./dist"         # → IRREVERSIBLE
node ./bin/agent-undo.ts classify "npm install lodash"     # → COMPENSATABLE
node ./bin/agent-undo.ts classify "git revert abc123"      # → REVERSIBLE
```

### Log an action to the tamper-evident journal

```bash
node ./bin/agent-undo.ts record "npm install lodash" \
  --reversibility compensatable \
  --compensate "npm uninstall lodash" \
  --metadata '{"env":"staging"}' \
  --cwd .

# Check that nobody modified or deleted log entries
node ./bin/agent-undo.ts verify --cwd .
```

### Run a multi-step workflow (saga) with automatic rollback

If step 2 fails, step 1's `compensate` command runs automatically in reverse order. Irreversible steps are blocked unless you pass `--confirm-irreversible`.

```json
// plan.json
{
  "name": "deploy",
  "steps": [
    {
      "name": "create-marker",
      "reversibility": "compensatable",
      "action": "echo ok > marker.txt",
      "compensate": "rm -f marker.txt"
    },
    {
      "name": "run-deploy",
      "reversibility": "compensatable",
      "action": "./scripts/deploy.sh",
      "compensate": "./scripts/rollback.sh"
    }
  ]
}
```

```bash
node ./bin/agent-undo.ts saga run plan.json --dry-run --cwd .   # Preview plan
node ./bin/agent-undo.ts saga run plan.json --cwd .             # Run with auto-rollback
node ./bin/agent-undo.ts saga compensate <sagaId> --cwd .       # Undo a completed saga later
```

---

## Connect to Your AI Agent

`agent-undo` works with any AI coding tool (Antigravity, Claude Code, Cursor, Codex, etc.). Generate ready-to-use configs for your workspace:

```bash
node ./bin/agent-undo.ts integrations --target all --write --cwd .
```

| Mode | How to Connect | Best For |
| :--- | :--- | :--- |
| **Skill (`SKILL.md`)** | Copy [skills/agent-undo/](skills/agent-undo) into your agent's `skills/` directory | Teaching the agent when to detect, checkpoint, classify, and undo |
| **MCP Server** | `node /path/to/agent-undo/bin/agent-undo.ts mcp` (stdio JSON-RPC 2.0) — see [mcp_config.example.json](integrations/mcp/mcp_config.example.json) | Tool-first agents (`14` `agent_undo_*` tools) |
| **Lifecycle Hooks** | `hook pre-tool` / `hook post-tool` reading JSON from stdin — see [hooks.example.json](integrations/hooks/hooks.example.json) | Automatic pre-tool checkpoints & blocking irreversible commands |

---

## Command Reference

| Command | What it does |
| :--- | :--- |
| `detect` | Scan the repo and recommend the best undo profile + delivery modes |
| `init [--profile <name\|auto>] [--policy block\|warn\|allow] [--force]` | Create or update `.agent-undo/config.json` |
| `status` | Show active profile, checkpoint count, and journal validity |
| `checkpoint -m "<label>" [--tag a,b]` | Save a non-destructive snapshot |
| `list` | List saved checkpoints |
| `diff <checkpointId>` | Preview added, modified, and deleted files since a checkpoint |
| `rollback <checkpointId> [--path a,b] [--dry-run]` | Restore full tree or specific files (creates safety backup first) |
| `undo [--dry-run]` | Roll back the latest checkpoint (or compensate the latest saga) |
| `classify "<command>"` | Label a command `reversible`, `compensatable`, or `irreversible` |
| `record "<action>" [--reversibility <tier>] [--compensate "<cmd>"] [--metadata '<json>']` | Append an event to the SHA-256 hash-chained journal |
| `journal [--stream <id>] [--limit <n>]` | Inspect recorded journal events |
| `verify` | Verify SHA-256 chain integrity of the event journal |
| `saga run <file.json> [--dry-run] [--confirm-irreversible]` | Run ordered steps with reverse-order compensation on failure |
| `saga compensate <sagaId> [--dry-run]` | Manually compensate a previously completed saga |
| `doctor` | Check Node version, `.git` writability, `.gitignore`, journal, and storage |
| `gc [--keep <n>]` | Prune old checkpoints and delete unreferenced FS blobs |
| `integrations [--target mcp\|hooks\|all] [--write]` | Print or write MCP & hook config files |
| `mcp` | Start the stdio MCP server |
| `hook <pre-tool\|post-tool>` | Handle a JSON lifecycle hook event from stdin |

---

## How It Works

```mermaid
flowchart LR
    Agent["AI Agent / You"] --> Surfaces["CLI · MCP · Hooks · Skill"]
    Surfaces --> Core["Use Cases & Policies"]
    Core --> Git["Git refs (refs/agent-undo/*)"]
    Core --> FS["FS blobs (SHA-256)"]
    Core --> Journal["Event journal (hash-chained JSONL)"]
    Core --> Saga["Saga runner (reverse compensation)"]
```

- **Clean Hexagonal Core:** Business rules live in `src/domain/` and `src/use-cases/` with zero I/O, so everything is tested in memory in milliseconds.
- **No Hidden State Pollution:** Add `.agent-undo/` to `.gitignore` (already configured here). `git-snapshot` never touches `HEAD`, branches, or `.git/index`.
- **Sandbox-Safe:** If `.git/objects` is read-only, `agent-undo` automatically switches to `fs` blob snapshots and reports it in `doctor`.

---

## Development & Docs

```bash
npm test              # Run unit + integration tests (Node built-in test runner)
npm run validate:skill # Validate skills/agent-undo/SKILL.md
```

**Deeper documentation:**
- [spec/SPEC-agent-undo.md](spec/SPEC-agent-undo.md) — Full V1 specification & safety boundaries
- [spec/capability-map.md](spec/capability-map.md) — Module map & dependency direction
- [docs/decisions/ADR-001-unified-hexagonal-undo-architecture.md](docs/decisions/ADR-001-unified-hexagonal-undo-architecture.md) — Why hexagonal, zero-dep Node 24, and custom git refs
- [skills/agent-undo/SKILL.md](skills/agent-undo/SKILL.md) — Portable AI agent skill instructions

## License

MIT
