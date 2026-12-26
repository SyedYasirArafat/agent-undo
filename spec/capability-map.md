# Capability Map: agent-undo

| Module id | Responsibility | Depends on |
| :--- | :--- | :--- |
| `domain` | Pure types, profile definitions, reversibility classifier, safety policies, and port interfaces | — |
| `adapters` | Concrete implementations for git snapshots, fs blob snapshots, hash-chained JSONL event store, config/signal scanner, command runner, and system clock | `domain` |
| `use-cases` | Application workflows: detect, init, checkpoint, rollback, record action, run/compensate saga, undo last, status/verify, integration generators | `domain` |
| `interfaces` | Driving adapters: CLI, stdio MCP server, and pre/post-tool lifecycle hook handler | `domain`, `use-cases` |
| `skill` | Portable `SKILL.md`, profile selection references, and wrapper script enabling any AI model to choose and operate the right undo system | `interfaces` |

Build order: `domain` → `adapters`, `use-cases` → `interfaces` → `skill`

## Dependency Rule

All dependencies point strictly inward toward `domain`. Use cases depend only on `domain` ports and entities—never on concrete adapters—so unit tests run completely in memory without git, disk I/O, or shell execution.
