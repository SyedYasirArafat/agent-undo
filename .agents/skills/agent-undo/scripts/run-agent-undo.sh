#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

for CANDIDATE in \
  "$SCRIPT_DIR/../../../bin/agent-undo.ts" \
  "$SCRIPT_DIR/../../../../bin/agent-undo.ts"; do
  if [[ -f "$CANDIDATE" ]]; then
    exec node "$CANDIDATE" "$@"
  fi
done

# Fallback when skill is copied standalone and agent-undo is on PATH.
exec agent-undo "$@"
