# MCP Server and Lifecycle Hooks Setup

Generate ready-to-paste configs for the current workspace:

```bash
node /path/to/agent-undo/bin/agent-undo.ts integrations --target all --write --cwd .
```

This writes:
- `.agent-undo/integrations/mcp_config.json`
- `.agent-undo/integrations/hooks.json`

## Delivery Modes

### 1. `skill-cli` (Universal Baseline)
Works in every agent runtime that can run shell commands and read `SKILL.md`. Zero extra daemon or configuration required.

### 2. `mcp` (Tool-First Agents)
Runs a zero-dependency stdio JSON-RPC 2.0 MCP server (`node /path/to/agent-undo/bin/agent-undo.ts mcp`).

Exposed tools:
- `agent_undo_detect_project`
- `agent_undo_init`
- `agent_undo_status`
- `agent_undo_checkpoint_create`
- `agent_undo_checkpoint_list`
- `agent_undo_checkpoint_diff`
- `agent_undo_checkpoint_rollback`
- `agent_undo_classify`
- `agent_undo_action_record`
- `agent_undo_saga_run`
- `agent_undo_undo_last`
- `agent_undo_journal_verify`
- `agent_undo_doctor`
- `agent_undo_gc`

### 3. `hooks` (Automatic Guardrails)
Pipes hook JSON on `stdin` into:
- `node /path/to/agent-undo/bin/agent-undo.ts hook pre-tool`
  - Blocks or warns on `irreversible` actions according to `irreversiblePolicy` (exit code `2` on block).
  - Auto-creates a checkpoint before mutating tool calls when `autoCheckpointOnHook: true`.
  - Records the action intent if `eventJournalEnabled: true`.
- `node /path/to/agent-undo/bin/agent-undo.ts hook post-tool`
  - Appends completion metadata (`exit_code`, `error`) to the event journal.
