#!/usr/bin/env bash
# Thin wrapper. Behavior lives in scripts/gate-core/run-gate.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec "${ROOT}/scripts/gate-core/run-gate.sh" \
  --adapter "${ROOT}/scripts/gate-adapters/t3-mcp-events-wake/adapter.sh" \
  "$@"
