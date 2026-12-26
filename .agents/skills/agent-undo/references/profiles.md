# Undo Profiles Guide

Use this reference when deciding which `agent-undo` profile fits a project or task.

## Profile Matrix

| Profile | Snapshots | Event Journal | Saga Compensator | Overhead | Best For |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `git-snapshot` | Git refs (`refs/agent-undo/*`) | Off | Off | Minimal | Standard git code repos with local edits |
| `fs-snapshot` | SHA-256 content-addressed blobs | Off | Off | Low | Non-git directories, scripts, docs, sandboxes |
| `event-journal` | Off | Hash-chained JSONL | Off | Minimal | Audit/compliance reviews, read-mostly repos |
| `saga-compensator` | Off | Hash-chained JSONL | On | Low | DB migrations, infra/Terraform, API automation |
| `full-stack` | Git (or FS fallback) | Hash-chained JSONL | On | Medium | Production repos combining code + side effects + audits |

## Decision Rules

1. **Does the task touch databases, cloud infra, containers, deployments, or external APIs?**
   - Inside git → choose `full-stack`.
   - Outside git → choose `saga-compensator` (or `full-stack` if local files also need blob snapshots).
2. **Is the workspace primarily audit/compliance analysis with minimal file churn?**
   - Choose `event-journal`.
3. **Is the workspace a normal git coding repo?**
   - Choose `git-snapshot`.
   - Reassure users: `git-snapshot` uses a temporary `GIT_INDEX_FILE` and `refs/agent-undo/*` so it never changes `HEAD`, branch, stash, or staged files.
4. **Is there no `.git` directory?**
   - Choose `fs-snapshot`. It stores deduplicated SHA-256 blobs under `.agent-undo/blobs/`.

## Switching Profiles Later

Profiles can be changed at any time with:
```bash
agent-undo init --profile <new-profile> --force
```
Existing checkpoint refs/manifests and journal events are preserved under `.agent-undo/`.
