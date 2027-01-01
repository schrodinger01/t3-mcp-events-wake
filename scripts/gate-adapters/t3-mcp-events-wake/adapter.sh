#!/usr/bin/env bash
# Gate adapter for t3-mcp-events-wake (Node + TypeScript). Sourced, not executed.

gate_default_lock_dir() {
  printf '%s\n' "/tmp/t3-mcp-events-wake-agent-gate"
}

NODE_PM="npm"

gate_prepare() {
  export PYTHONDONTWRITEBYTECODE=1
  PY="python3"
  GATE="${ROOT}/scripts/gate-core/gate_lib.py"
  if [[ -f "${ROOT}/pnpm-lock.yaml" ]]; then
    NODE_PM="pnpm"
  else
    NODE_PM="npm"
  fi
}

node_exec() {
  if [[ "${NODE_PM}" == "pnpm" ]]; then
    pnpm exec "$@"
  else
    npx --no-install "$@"
  fi
}

run_recorded_check() {
  local name="$1"
  shift
  local start_ns end_ns code dur
  start_ns="$(date +%s%N)"
  set +e
  "$@" >"${WORKDIR}/check-${name}.out" 2>&1
  code=$?
  set -e
  end_ns="$(date +%s%N)"
  dur=$(( (end_ns - start_ns) / 1000000 ))
  cat "${WORKDIR}/check-${name}.out"
  note_check "$name" exit "$code"
  note_check "$name" duration_ms "$dur"
  mark "$code"
}

read_limit_value() {
  local file="$1"
  "$PY" "$GATE" read-limit "$file" 2>/dev/null
}

run_cli_syntax_check() {
  node --check bin/t3-mcp-events-wake.js &&
    bash -n scripts/install-node-service.sh
}

validate_unit_report() {
  local report="$1" floor="$2" ceiling="$3"
  "$PY" - "$report" "$floor" "$ceiling" <<'PY'
import sys
import xml.etree.ElementTree as ET

path, floor_raw, ceiling_raw = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    floor = int(floor_raw)
    ceiling = int(ceiling_raw)
except ValueError:
    print(f"UNIT LIMITS INVALID: floor={floor_raw!r} ceiling={ceiling_raw!r}")
    raise SystemExit(1)
if floor < 1 or ceiling < 0:
    print(f"UNIT LIMITS INVALID: floor={floor} ceiling={ceiling}")
    raise SystemExit(1)


def local(tag):
    return tag.rsplit("}", 1)[-1]


try:
    root = ET.parse(path).getroot()
except Exception as exc:
    print(f"UNIT REPORT INVALID: cannot parse {path}: {exc}")
    raise SystemExit(1)
if local(root.tag) not in {"testsuites", "testsuite"}:
    print(f"UNIT REPORT INVALID: root is {local(root.tag)!r}")
    raise SystemExit(1)
testcases = [elem for elem in root.iter() if local(elem.tag) == "testcase"]
if not testcases:
    print("UNIT REPORT EMPTY: no testcase elements")
    raise SystemExit(1)

passed = 0
failed = 0
errors = 0
skipped = 0
for case in testcases:
    kinds = {local(child.tag) for child in list(case)}
    has_failure = "failure" in kinds or "failure" in case.attrib
    has_error = "error" in kinds or "error" in case.attrib
    if has_failure:
        failed += 1
    elif has_error:
        errors += 1
    elif "skipped" in kinds:
        skipped += 1
    else:
        passed += 1

suite_failures = 0
suite_errors = 0
for elem in root.iter():
    tag = local(elem.tag)
    if tag not in {"testsuite", "testsuites"}:
        continue
    for key in ("failures", "errors"):
        raw = elem.get(key)
        if raw is None:
            continue
        try:
            value = int(raw)
        except ValueError:
            print(f"UNIT REPORT INVALID: {tag} {key}={raw!r}")
            raise SystemExit(1)
        if value < 0:
            print(f"UNIT REPORT INVALID: {tag} {key}={value}")
            raise SystemExit(1)
        if key == "failures":
            suite_failures += value
        else:
            suite_errors += value

ran = passed + failed + errors
total_failures = failed + suite_failures
total_errors = errors + suite_errors
if total_failures != 0 or total_errors != 0:
    print(
        f"UNIT REPORT FAILED: ran={ran} passed={passed} "
        f"failures={total_failures} errors={total_errors} skipped={skipped}"
    )
    raise SystemExit(1)
if ran <= 0:
    print("UNIT TESTS EMPTY: ran=0")
    raise SystemExit(1)
if ran < floor:
    print(f"UNIT FLOOR FAILED: ran={ran} floor={floor}")
    raise SystemExit(1)
if skipped > ceiling:
    print(f"UNIT SKIP CEILING EXCEEDED: skipped={skipped} ceiling={ceiling}")
    raise SystemExit(1)
print(
    f"UNIT REPORT OK: ran={ran} passed={passed} skipped={skipped} "
    f"failures=0 errors=0 floor={floor} ceiling={ceiling}"
)
PY
}

unit_report_counts() {
  local report="$1"
  "$PY" - "$report" <<'PY'
import sys
import xml.etree.ElementTree as ET

try:
    root = ET.parse(sys.argv[1]).getroot()
except Exception:
    print("0 0")
    raise SystemExit(0)


def local(tag):
    return tag.rsplit("}", 1)[-1]


ran = 0
skipped = 0
for elem in root.iter():
    if local(elem.tag) != "testcase":
        continue
    kinds = {local(child.tag) for child in list(elem)}
    if "skipped" in kinds:
        skipped += 1
    else:
        ran += 1
print(f"{ran} {skipped}")
PY
}

run_unit_tests() {
  local start_ns end_ns dur code report floor_file skip_file floor ceiling counts ran skipped_n
  report="${WORKDIR}/unit-tests.xml"
  floor_file="${ROOT}/quality/limits/unit-tests.txt"
  skip_file="${ROOT}/quality/limits/unit-skips.txt"
  floor="$(read_limit_value "$floor_file" || true)"
  ceiling="$(read_limit_value "$skip_file" || true)"
  if ! [[ "$floor" =~ ^[0-9]+$ ]]; then
    echo "UNIT LIMIT INVALID: cannot read ${floor_file}"
    mark 1
    floor=0
  fi
  if ! [[ "$ceiling" =~ ^[0-9]+$ ]]; then
    echo "UNIT LIMIT INVALID: cannot read ${skip_file}"
    mark 1
    ceiling=0
  fi

  start_ns="$(date +%s%N)"
  set +e
  node --experimental-strip-types --test \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=junit --test-reporter-destination="${report}" \
    test/*.test.ts >"${WORKDIR}/check-unit-tests.out" 2>&1
  code=$?
  set -e
  cat "${WORKDIR}/check-unit-tests.out"
  end_ns="$(date +%s%N)"
  dur=$(( (end_ns - start_ns) / 1000000 ))
  note_check unit-tests exit "$code"
  note_check unit-tests duration_ms "$dur"
  mark "$code"

  set +e
  validate_unit_report "${report}" "${floor}" "${ceiling}"
  mark $?
  set -e

  counts="$(unit_report_counts "${report}" 2>/dev/null || printf '0 0')"
  ran="${counts%% *}"
  skipped_n="${counts##* }"
  if ! [[ "$ran" =~ ^[0-9]+$ ]]; then
    ran=0
  fi
  if ! [[ "$skipped_n" =~ ^[0-9]+$ ]]; then
    skipped_n=0
  fi

  note_suite unit ran "$ran"
  note_suite unit floor "$floor"
  note_suite unit skipped "$skipped_n"
  note_suite unit skip_ceiling "$ceiling"
  note_suite unit duration_ms "$dur"
  return 0
}

run_worker_bundle() {
  local start_ns end_ns dur code version
  start_ns="$(date +%s%N)"
  set +e
  (
    version="$(node --experimental-strip-types -e 'import("./src/cf-init.ts").then((m) => console.log(m.WRANGLER_VERSION))')" &&
      npx --yes "wrangler@${version}" deploy --dry-run --outdir "${WORKDIR}/worker-out"
  ) >"${WORKDIR}/check-worker-bundle.out" 2>&1
  code=$?
  set -e
  cat "${WORKDIR}/check-worker-bundle.out"
  end_ns="$(date +%s%N)"
  dur=$(( (end_ns - start_ns) / 1000000 ))
  note_check worker-bundle exit "$code"
  note_check worker-bundle duration_ms "$dur"
  mark "$code"
}

gate_run_body() {
  if [[ ! -d "${ROOT}/node_modules" ]]; then
    local msg="GATE FAILED: node_modules is missing; run npm ci"
    printf '%s\n' "$msg" | tee "${WORKDIR}/check-node-modules.out"
    note_check node-modules exit 1
    note_check node-modules duration_ms 0
    mark 1
    return 0
  fi

  run_recorded_check biome node_exec biome lint .
  run_recorded_check tsc node_exec tsc --noEmit
  run_recorded_check cli-syntax run_cli_syntax_check
  run_unit_tests

  if [[ "$MODE" == "full" ]]; then
    run_worker_bundle
  fi
  return 0
}
