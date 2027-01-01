#!/usr/bin/env bash
# Copy the generic agent ops kit into another repository.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TARGET=""
PROJECT=""
WITH_MQ=0
DRY_RUN=0
FORCE=0
FORBID=()
TRACK=()
PLANNED_REL=()
PLANNED_VERB=()
stage_dir=""
forbid_file=""
track_file=""

usage() {
  echo "usage: init-agent-ops.sh --target DIR [--project SLUG] [--source DIR] [--with-mq] [--dry-run] [--force] [--forbid-pattern TEXT]" >&2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      TARGET="$2"
      shift 2
      ;;
    --project)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      PROJECT="$2"
      shift 2
      ;;
    --source)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      SOURCE="$2"
      shift 2
      ;;
    --with-mq)
      WITH_MQ=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --forbid-pattern)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      FORBID+=("$2")
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done

if [[ -z "$TARGET" ]]; then
  usage
  exit 2
fi
if [[ ! -d "$TARGET" ]]; then
  echo "init-agent-ops: --target must be an existing directory: ${TARGET}" >&2
  exit 2
fi
if [[ ! -d "$SOURCE" ]]; then
  echo "init-agent-ops: --source is not a directory: ${SOURCE}" >&2
  exit 2
fi
TARGET="$(cd "$TARGET" && pwd -P)"
SOURCE="$(cd "$SOURCE" && pwd -P)"

if [[ -z "$PROJECT" ]]; then
  PROJECT="$(basename "$TARGET")"
  PROJECT="$(printf '%s' "$PROJECT" | tr -c 'A-Za-z0-9._-' '-')"
  PROJECT="$(printf '%s' "$PROJECT" | sed -e 's/^[._-]*//' -e 's/-*$//' -e 's/-\{2,\}/-/g')"
fi
if [[ "$PROJECT" == "." || "$PROJECT" == ".." ]]; then
  echo "init-agent-ops: --project must not be '.' or '..'" >&2
  exit 2
fi
if [[ -z "$PROJECT" || ! "$PROJECT" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "init-agent-ops: --project must match ^[A-Za-z0-9][A-Za-z0-9._-]*$" >&2
  exit 2
fi

cleanup() {
  if [[ -n "$forbid_file" ]]; then
    rm -f "$forbid_file"
  fi
  if [[ -n "$track_file" ]]; then
    rm -f "$track_file"
  fi
  if [[ -n "$stage_dir" ]]; then
    rm -rf "$stage_dir"
  fi
}
trap cleanup EXIT

stage_one() {
  local dest="$1"
  local verb="$2"
  local rel staged
  case "$dest" in
    "$TARGET"/*) rel="${dest#"${TARGET}/"}" ;;
    *)
      echo "init-agent-ops: refusing path outside target: ${dest}" >&2
      exit 1
      ;;
  esac
  case "/${rel}/" in
    */../*|*/./*)
      echo "init-agent-ops: refusing unsafe relative path: ${rel}" >&2
      exit 1
      ;;
  esac
  if [[ -z "$rel" ]]; then
    echo "init-agent-ops: refusing empty relative path" >&2
    exit 1
  fi
  staged="${stage_dir}/${rel}"
  mkdir -p "$(dirname "$staged")"
  if [[ "$verb" == "copy" ]]; then
    cp -p "$3" "$staged"
  else
    printf '%s\n' "$3" > "$staged"
    if [[ "$4" -eq 1 ]]; then
      chmod 755 "$staged"
    fi
  fi
  PLANNED_REL+=("$rel")
  PLANNED_VERB+=("$verb")
  TRACK+=("$staged")
}

check_target_path() {
  local rel="$1" current="$TARGET" part
  local IFS='/'
  local -a parts=()
  read -r -a parts <<< "$rel"
  if [[ ${#parts[@]} -eq 0 ]]; then
    echo "init-agent-ops: refusing empty relative path" >&2
    exit 1
  fi
  for part in "${parts[@]}"; do
    if [[ -z "$part" || "$part" == "." || "$part" == ".." ]]; then
      echo "init-agent-ops: refusing unsafe relative path: ${rel}" >&2
      exit 1
    fi
    current="${current}/${part}"
    if [[ -L "$current" ]]; then
      echo "init-agent-ops: refusing symlink in target path: ${current}" >&2
      exit 1
    fi
  done
}

commit_staged() {
  local index rel verb src dest
  if [[ ${#PLANNED_REL[@]} -eq 0 ]]; then
    return 0
  fi
  for index in "${!PLANNED_REL[@]}"; do
    check_target_path "${PLANNED_REL[$index]}"
  done
  for index in "${!PLANNED_REL[@]}"; do
    rel="${PLANNED_REL[$index]}"
    verb="${PLANNED_VERB[$index]}"
    src="${stage_dir}/${rel}"
    dest="${TARGET}/${rel}"
    mkdir -p "$(dirname "$dest")"
    cp -p "$src" "$dest"
    echo "${verb}: ${dest}"
  done
}

copy_file() {
  local src="$1"
  local dest="$2"
  if [[ ! -f "$src" ]]; then
    echo "init-agent-ops: missing ${src}" >&2
    exit 1
  fi
  if [[ -e "$dest" && "$FORCE" -ne 1 ]]; then
    echo "keep: ${dest}"
    if [[ "$DRY_RUN" -eq 0 ]]; then
      TRACK+=("$dest")
    fi
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "plan: copy ${src} -> ${dest}"
    return 0
  fi
  stage_one "$dest" copy "$src"
}

copy_tree() {
  local src="$1"
  local dest="$2"
  local file rel
  if [[ ! -d "$src" ]]; then
    echo "init-agent-ops: missing directory ${src}" >&2
    exit 1
  fi
  while IFS= read -r -d '' file; do
    rel="${file#"${src}/"}"
    copy_file "$file" "${dest}/${rel}"
  done < <(find "$src" -type f ! -path '*/.git/*' ! -path '*/__pycache__/*' ! -name '*.pyc' -print0)
}

write_text() {
  local dest="$1"
  local executable="$2"
  local content="$3"
  if [[ -e "$dest" && "$FORCE" -ne 1 ]]; then
    echo "keep: ${dest}"
    if [[ "$DRY_RUN" -eq 0 ]]; then
      TRACK+=("$dest")
    fi
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "plan: write ${dest}"
    return 0
  fi
  stage_one "$dest" write "$content" "$executable"
}

render() {
  printf '%s' "${1//__PROJECT__/$PROJECT}"
}

if [[ "$DRY_RUN" -eq 0 ]]; then
  stage_dir="$(mktemp -d)"
fi

for skill in design-principles project-goals empirical-research; do
  copy_file \
    "${SOURCE}/docs/templates/agent-skills/${skill}/SKILL.md" \
    "${TARGET}/.agents/skills/${skill}/SKILL.md"
done
copy_file \
  "${SOURCE}/docs/templates/agent-ops-kit/skills/code-review/SKILL.md" \
  "${TARGET}/.agents/skills/code-review/SKILL.md"
for name in gate_lib.py run-gate.sh; do
  copy_file \
    "${SOURCE}/scripts/gate-core/${name}" \
    "${TARGET}/scripts/gate-core/${name}"
done

ADAPTER_TEMPLATE="$(cat <<'EOF'
#!/usr/bin/env bash
# Project adapter for the generic gate runner. Sourced, not executed.

gate_default_lock_dir() {
  printf '%s\n' "/tmp/__PROJECT__-agent-gate"
}

gate_pytest_floor_file() {
  printf '%s\n' "${ROOT}/quality/limits/tests.txt"
}

gate_pytest_skip_file() {
  printf '%s\n' "${ROOT}/quality/limits/pytest-skips.txt"
}

gate_fast_pytest_args() {
  FAST_PYTEST_ARGS=(tests)
}

gate_prepare() {
  if [[ -x "${ROOT}/.venv/bin/python" ]]; then
    PY="${ROOT}/.venv/bin/python"
  else
    PY="$(command -v python3)"
  fi
  GATE="${ROOT}/scripts/gate-core/gate_lib.py"
}

gate_run_static_checks() {
  :
}

gate_run_format() {
  return 0
}

gate_run_web() {
  :
}

gate_run_full() {
  :
}

gate_rerun_node() {
  local node="$1"
  local junit="$2"
  [[ -n "$node" && -n "$junit" ]] || return 1
  return 0
}

gate_run_body() {
  echo "agent-gate: __PROJECT__ scaffold has no project checks yet" >&2
  return 1
}
EOF
)"

WRAPPER_TEMPLATE="$(cat <<'EOF'
#!/usr/bin/env bash
# Thin wrapper. Behavior lives in scripts/gate-core/run-gate.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec "${ROOT}/scripts/gate-core/run-gate.sh" \
  --adapter "${ROOT}/scripts/gate-adapters/__PROJECT__/adapter.sh" \
  "$@"
EOF
)"

POLICY_TEMPLATE="$(cat <<'EOF'
{
  "auto_push": false,
  "default_branch": "main",
  "project": "__PROJECT__",
  "protected_branches": ["main"],
  "required_checks": []
}
EOF
)"

write_text \
  "${TARGET}/scripts/gate-adapters/${PROJECT}/adapter.sh" \
  1 \
  "$(render "$ADAPTER_TEMPLATE")"
write_text \
  "${TARGET}/scripts/agent-gate.sh" \
  1 \
  "$(render "$WRAPPER_TEMPLATE")"

if [[ "$WITH_MQ" -eq 1 ]]; then
  if [[ -d "${SOURCE}/scripts/mq-core" ]]; then
    copy_tree "${SOURCE}/scripts/mq-core" "${TARGET}/scripts/mq-core"
    write_text \
      "${TARGET}/scripts/mq-adapters/${PROJECT}/policy.json" \
      0 \
      "$(render "$POLICY_TEMPLATE")"
  else
    echo "notice: ${SOURCE}/scripts/mq-core is absent; skipping merge-queue copy" >&2
  fi
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  exit 0
fi

forbid_file="$(mktemp)"
track_file="$(mktemp)"
if [[ ${#FORBID[@]} -gt 0 ]]; then
  printf '%s\n' "${FORBID[@]}" > "$forbid_file"
else
  : > "$forbid_file"
fi
if [[ ${#TRACK[@]} -gt 0 ]]; then
  printf '%s\n' "${TRACK[@]}" > "$track_file"
else
  : > "$track_file"
fi

python3 - "$SOURCE" "$PROJECT" "$forbid_file" "$track_file" "$TARGET" "$stage_dir" <<'PY'
import pathlib
import sys
import tomllib

source = pathlib.Path(sys.argv[1])
project = sys.argv[2]
forbid_file = pathlib.Path(sys.argv[3])
track_file = pathlib.Path(sys.argv[4])
target_root = pathlib.Path(sys.argv[5])
stage_root = pathlib.Path(sys.argv[6])

def names_from_pyproject(path: pathlib.Path) -> list[str]:
    if not path.is_file():
        return []
    try:
        data = tomllib.loads(path.read_text(encoding="utf-8"))
    except tomllib.TOMLDecodeError as exc:
        print(f"init-agent-ops: cannot parse {path}: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
    project_table = data.get("project")
    if not isinstance(project_table, dict):
        return []
    raw = project_table.get("name")
    if not isinstance(raw, str) or not raw.strip():
        return []
    base = raw.strip()
    found: list[str] = []
    for item in (base, base.replace("-", "_"), base.replace("_", "-")):
        if item and item not in found:
            found.append(item)
    return found

forbidden: list[str] = []
seen: set[str] = set()
project_key = project.casefold()
for item in names_from_pyproject(source / "pyproject.toml"):
    if item.casefold() == project_key or item.casefold() in seen:
        continue
    seen.add(item.casefold())
    forbidden.append(item)
for line in forbid_file.read_text(encoding="utf-8").splitlines():
    text = line.strip()
    if not text or text.casefold() == project_key or text.casefold() in seen:
        continue
    seen.add(text.casefold())
    forbidden.append(text)

def relative_label(path: pathlib.Path) -> str:
    for root in (target_root, stage_root):
        try:
            return path.relative_to(root).as_posix()
        except ValueError:
            continue
    return path.as_posix()

leaked = False
for raw_path in track_file.read_text(encoding="utf-8").splitlines():
    if not raw_path:
        continue
    path = pathlib.Path(raw_path)
    rel = relative_label(path).casefold()
    for pattern in forbidden:
        if pattern.casefold() in rel:
            print(f"leakage: {path} path contains {pattern}", file=sys.stderr)
            leaked = True
    if not path.is_file():
        continue
    haystack = path.read_text(encoding="utf-8", errors="ignore").casefold()
    for pattern in forbidden:
        if pattern.casefold() in haystack:
            print(f"leakage: {path} contains {pattern}", file=sys.stderr)
            leaked = True
if leaked:
    raise SystemExit(1)
PY

commit_staged
