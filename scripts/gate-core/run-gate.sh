#!/usr/bin/env bash
# Generic gate runner. Project commands live in the sourced adapter.
# One slot is taken before the adapter prepares dependencies. A busy slot exits 75.
# GATE_LOCK_DIR selects the directory. GATE_SLOTS defaults to 1. GATE_WAIT defaults to 0.
# GATE_FLAKE_LEDGER overrides the flake ledger. The default ledger is inside the git dir.
# A relative --adapter, --receipt, or GATE_FLAKE_LEDGER path is resolved from the caller.
# A receipt that cannot be written fails the run.
set -euo pipefail

CORE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${CORE_DIR}/../.." && pwd)"

# Resolve a caller-relative path without requiring the target to exist yet.
abspath_from_caller() {
  local path="$1"
  case "$path" in
    /*)
      printf '%s\n' "$path"
      ;;
    *)
      realpath -m -- "${CALLER_PWD}/${path}"
      ;;
  esac
}

usage() {
  echo "usage: scripts/agent-gate.sh fast|full|future [--require-clean] [--receipt PATH]" >&2
}

ADAPTER=""
MODE=""
REQUIRE_CLEAN=0
RECEIPT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --adapter)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      ADAPTER="$2"
      shift 2
      ;;
    --require-clean)
      REQUIRE_CLEAN=1
      shift
      ;;
    --receipt)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      RECEIPT="$2"
      shift 2
      ;;
    fast|full|future)
      [[ -z "$MODE" ]] || { usage; exit 2; }
      MODE="$1"
      shift
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done
# Capture the caller before cd. A later relative path must not land in $ROOT.
CALLER_PWD="$(pwd)"
if [[ -n "$ADAPTER" ]]; then
  ADAPTER="$(abspath_from_caller "$ADAPTER")"
fi
if [[ -n "$RECEIPT" ]]; then
  RECEIPT="$(abspath_from_caller "$RECEIPT")"
fi
if [[ -n "${GATE_FLAKE_LEDGER:-}" ]]; then
  GATE_FLAKE_LEDGER="$(abspath_from_caller "$GATE_FLAKE_LEDGER")"
  export GATE_FLAKE_LEDGER
fi
if [[ -z "$MODE" || -z "$ADAPTER" || ! -f "$ADAPTER" ]]; then
  usage
  exit 2
fi

# An external adapter may not declare this. set -u would fail the target loop.
NONZERO_TARGET_CHECKS=()
# shellcheck source=/dev/null
source "$ADAPTER"
cd "$ROOT"

LOCK_DIR="${GATE_LOCK_DIR:-$(gate_default_lock_dir)}"
SLOTS="${GATE_SLOTS:-1}"
WAIT="${GATE_WAIT:-0}"
for v in SLOTS WAIT; do
  [[ "${!v}" =~ ^[0-9]+$ ]] || { echo "GATE_${v} must be a number" >&2; exit 2; }
done
if [[ "$SLOTS" -lt 1 ]]; then
  echo "GATE_SLOTS must be at least 1" >&2
  exit 2
fi
mkdir -p "$LOCK_DIR"
deadline=$((SECONDS + WAIT))
got=""
last=-300
while [[ -z "${got}" ]]; do
  for i in $(seq 1 "${SLOTS}"); do
    exec {gate_lock_fd}>"${LOCK_DIR}/.slot${i}"
    if flock -n "${gate_lock_fd}"; then
      got="${i}"
      break
    fi
    exec {gate_lock_fd}>&-
  done
  [[ -n "${got}" ]] && break
  if [[ "${SECONDS}" -ge "${deadline}" ]]; then
    echo "no free gate slot after ${WAIT}s"
    exit 75
  fi
  if [[ $((SECONDS - last)) -ge 300 ]]; then
    echo "waiting for a free gate slot (${SLOTS} in use)..."
    last=${SECONDS}
  fi
  sleep 10
done

status=0
RERUN_PREFIX=()
PY=""
GATE="${CORE_DIR}/gate_lib.py"
NOTES=""
WORKDIR=""
RECEIPT_READY=0
DIRTY=false
HEAD_SHA=""
TREE_SHA=""
STARTED_AT=""
STARTED_MS=0

mark() {
  local code="$1"
  if [[ "$code" -ne 0 ]]; then
    status=1
  fi
}

note_suite() {
  if [[ -n "${NOTES:-}" ]]; then
    printf 'suite\t%s\t%s\t%s\n' "$1" "$2" "$3" >> "$NOTES"
  fi
}

note_check() {
  if [[ -n "${NOTES:-}" ]]; then
    printf 'check\t%s\t%s\t%s\n' "$1" "$2" "$3" >> "$NOTES"
  fi
}

parse_targets() {
  local file="$1" line
  if [[ ! -f "$file" ]]; then
    printf '%s\n' 0
    return 0
  fi
  line="$(grep -E '^targets: [0-9]+$' "$file" || true)"
  line="${line%%$'\n'*}"
  if [[ "$line" =~ ^targets:\ ([0-9]+)$ ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
    return 0
  fi
  printf '%s\n' 0
}

gate_enforce_target_floors() {
  local name targets
  for name in "${NONZERO_TARGET_CHECKS[@]}"; do
    targets="$(parse_targets "${WORKDIR}/check-${name}.out")"
    note_check "$name" targets "$targets"
    if [[ "$targets" -le 0 ]]; then
      echo "ZERO TARGETS ${name}"
      mark 1
    fi
  done
}

run_pytest() {
  local junit="$1"
  shift
  local -a worker_args=()
  if declare -F gate_pytest_worker_args >/dev/null; then
    gate_pytest_worker_args
    worker_args=("${GATE_PYTEST_WORKER_ARGS[@]}")
  fi
  set +e
  PYTEST_ADDOPTS="" "$PY" -m pytest -q -p no:cacheprovider "${worker_args[@]}" "$@" --junitxml="$junit"
  PYTEST_CODE=$?
  set -e
}

check_pytest() {
  local junit="$1"
  local floor="${2:-}"
  local collected
  collected="$("$PY" "$GATE" collected "$junit")"
  set +e
  if [[ -n "$floor" ]]; then
    "$PY" "$GATE" pytest-ok "$PYTEST_CODE" "$collected" --floor "$floor"
  else
    "$PY" "$GATE" pytest-ok "$PYTEST_CODE" "$collected"
  fi
  local code=$?
  set -e
  return "$code"
}

settle_junit() {
  local junit="$1"
  local known="$2"
  shift 2
  local out
  out="${WORKDIR}/compare-$(basename "$junit").out"
  set +e
  "$PY" "$GATE" compare "$junit" "$known" "$@" > "$out"
  local code=$?
  set -e
  if [[ "$code" -eq 0 ]]; then
    cat "$out"
    return 0
  fi
  if grep -q -E '^(NEW RED|NOW GREEN) ' "$out"; then
    set +e
    confirm_suspects "$out"
    local confirmed=$?
    set -e
    return "$confirmed"
  fi
  cat "$out"
  return 1
}

confirm_suspects() {
  local compare_out="$1"
  local manifest="${WORKDIR}/suspects.tsv"
  : > "$manifest"
  local index=0
  local line kind node attempt junit rc first second
  while IFS= read -r line; do
    if [[ "$line" == "NEW RED "* ]]; then
      kind="failed"
      node="${line#NEW RED }"
    elif [[ "$line" == "NOW GREEN "* ]]; then
      kind="passed"
      node="${line#NOW GREEN }"
    else
      continue
    fi
    first=""
    second=""
    for attempt in 1 2; do
      junit="${WORKDIR}/rerun-${index}-${attempt}.xml"
      if ! gate_rerun_node "$node" "$junit"; then
        return 1
      fi
      if [[ "$attempt" -eq 1 ]]; then
        first=$("$PY" "$GATE" node-status "$junit" "$node")
      else
        second=$("$PY" "$GATE" node-status "$junit" "$node")
      fi
    done
    printf '%s\t%s\t%s\t%s\n' "$kind" "$node" "$first" "$second" >> "$manifest"
    index=$((index + 1))
  done < "$compare_out"
  grep '^SKIP ' "$compare_out" || true
  local failed_count
  failed_count="$(sed -n 's/^known-red: FAIL failed=\([0-9][0-9]*\).*/\1/p' "$compare_out")"
  failed_count="${failed_count%%$'\n'*}"
  failed_count="${failed_count:-0}"
  "$PY" "$GATE" confirm "$manifest" "$failed_count" --ledger "$FLAKE_LEDGER"
}

read_limit_or_die() {
  local file="$1" value
  value="$("$PY" "$GATE" read-limit "$file")" || {
    echo "agent-gate: cannot read ${file#"${ROOT}/"}" >&2
    exit 1
  }
  printf '%s\n' "$value"
}

run_default_body() {
  local floor_file skip_file FAST_FLOOR skip_ceiling
  local pytest_start pytest_end collected skipped_n
  floor_file="$(gate_pytest_floor_file)"
  skip_file="$(gate_pytest_skip_file)"
  FAST_FLOOR="$(read_limit_or_die "$floor_file")"
  skip_ceiling="$(read_limit_or_die "$skip_file")"
  if [[ "$MODE" == "future" ]]; then
    local clock_text
    clock_text="$("$PY" "$GATE" future-clock-args)"
    mapfile -t RERUN_PREFIX <<< "$clock_text"
  fi
  local fast_known
  fast_known="$("$PY" "$GATE" known-red-path fast)"
  if [[ "$MODE" == "future" ]]; then
    fast_known="$("$PY" "$GATE" known-red-path future)"
  fi
  gate_fast_pytest_args
  local fast_junit="${WORKDIR}/fast.xml"
  pytest_start="$(date +%s%N)"
  run_pytest "$fast_junit" "${RERUN_PREFIX[@]}" "${FAST_PYTEST_ARGS[@]}"
  if ! check_pytest "$fast_junit" "$FAST_FLOOR"; then
    mark 1
  elif ! settle_junit "$fast_junit" "$fast_known"; then
    mark 1
  fi
  collected="$("$PY" "$GATE" collected "$fast_junit")"
  skipped_n="$("$PY" "$GATE" skipped "$fast_junit")"
  set +e
  "$PY" "$GATE" limit pytest_skips "$skipped_n" "$skip_file" --ceiling
  local skip_code=$?
  set -e
  mark "$skip_code"
  pytest_end="$(date +%s%N)"
  note_suite pytest ran "$collected"
  note_suite pytest floor "$FAST_FLOOR"
  note_suite pytest skipped "$skipped_n"
  note_suite pytest skip_ceiling "$skip_ceiling"
  note_suite pytest duration_ms "$(( (pytest_end - pytest_start) / 1000000 ))"

  if [[ "$MODE" != "future" ]]; then
    gate_run_static_checks
    gate_enforce_target_floors
    gate_run_format || mark 1
    gate_run_web
  fi
  if [[ "$MODE" == "full" ]]; then
    gate_run_full
  fi
}

write_the_receipt() {
  local code="$1"
  local result="pass"
  local end_ns duration py
  if [[ "$code" -ne 0 || "${status:-0}" -ne 0 ]]; then
    result="fail"
  fi
  end_ns="$(date +%s%N)"
  duration=$(( (end_ns - STARTED_MS) / 1000000 ))
  if [[ -x "${ROOT}/.venv/bin/python" ]]; then
    py="${ROOT}/.venv/bin/python"
  else
    py="python3"
  fi
  if ! "$py" "${CORE_DIR}/gate_lib.py" write-receipt \
    --out "$RECEIPT" \
    --mode "$MODE" \
    --head "$HEAD_SHA" \
    --tree "$TREE_SHA" \
    --dirty "$DIRTY" \
    --started-at "$STARTED_AT" \
    --duration-ms "$duration" \
    --status "$result" \
    --notes "$NOTES"; then
    echo "agent-gate: failed to write receipt ${RECEIPT}" >&2
    return 1
  fi
  printf 'receipt %s\n' "$RECEIPT"
}

finalize_and_clean() {
  local code=$?
  if [[ "${RECEIPT_READY:-0}" -eq 1 ]]; then
    if ! write_the_receipt "$code"; then
      if [[ "$code" -eq 0 ]]; then
        code=1
      fi
    fi
  fi
  if [[ -n "${WORKDIR:-}" ]]; then
    rm -rf "$WORKDIR" || true
  fi
  exit "$code"
}

WORKDIR="$(mktemp -d /tmp/agent-gate.XXXXXX)"
NOTES="${WORKDIR}/notes.tsv"
: > "$NOTES"
trap finalize_and_clean EXIT

HEAD_SHA="$(git rev-parse HEAD)"
TREE_SHA="$(git rev-parse 'HEAD^{tree}')"
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STARTED_MS="$(date +%s%N)"
porcelain="$(git status --porcelain)"
if [[ -n "$porcelain" ]]; then
  DIRTY=true
else
  DIRTY=false
fi
if [[ -z "$RECEIPT" ]]; then
  RECEIPT="$(git rev-parse --git-path agent-gate-receipt.json)"
fi
if [[ -n "${GATE_FLAKE_LEDGER:-}" ]]; then
  FLAKE_LEDGER="$GATE_FLAKE_LEDGER"
else
  FLAKE_LEDGER="$(git rev-parse --git-path agent-gate-flakes.tsv)"
fi
export FLAKE_LEDGER
RECEIPT_READY=1

if [[ "$REQUIRE_CLEAN" -eq 1 && "$DIRTY" == true ]]; then
  status=1
  echo "dirty worktree; refusing to run because --require-clean is set" >&2
  exit 1
fi

echo "HEAD ${HEAD_SHA}"
unset TMPDIR
gate_prepare || exit 1

if declare -F gate_run_body >/dev/null; then
  gate_run_body || mark 1
else
  run_default_body
fi
exit "$status"
