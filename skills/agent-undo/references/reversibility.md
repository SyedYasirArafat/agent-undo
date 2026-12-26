# Reversibility Classification Matrix

Every command or saga step falls into one of three tiers:

| Tier | Definition | Examples | Required Handling |
| :--- | :--- | :--- | :--- |
| `reversible` | Local, deterministic file change fully captured by snapshots | Editing source files, creating docs, formatting code | Take a checkpoint before batch edits |
| `compensatable` | Changes state outside plain file diff, but has a reliable inverse action | `npm install`, `prisma migrate`, `git commit`, `docker compose up`, `curl -X POST` | Define an idempotent `compensate` command (or snapshot lockfiles/state) |
| `irreversible` | Cannot be reliably undone once executed | `rm -rf`, `git push --force`, `git reset --hard`, `DROP TABLE`, `terraform destroy`, `kubectl delete`, `npm publish`, `curl -X DELETE` | Block by default; ask user for explicit confirmation before running |

## Saga JSON Format

```json
{
  "name": "apply-schema-and-config",
  "steps": [
    {
      "name": "backup-env",
      "reversibility": "reversible",
      "action": "cp .env .env.bak",
      "compensate": "mv .env.bak .env"
    },
    {
      "name": "run-migration",
      "reversibility": "compensatable",
      "action": "npm run migrate:up",
      "compensate": "npm run migrate:down",
      "timeoutMs": 60000
    }
  ]
}
```

Compensations always execute in strict reverse order (`k-1` down to `0`) and should be idempotent (safe to re-run if already undone).
