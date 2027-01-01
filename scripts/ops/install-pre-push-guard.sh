#!/usr/bin/env bash
# Install a managed pre-push hook that refuses protected branch updates.
set -euo pipefail

REPO="."
PROTECTED_CSV="main"
SUBMIT_HINT="scripts/mq.sh submit"
FORCE=0
DRY_RUN=0

usage() {
  echo "usage: install-pre-push-guard.sh [--repo DIR] [--protected CSV] [--submit-hint CMD] [--force] [--dry-run]" >&2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      REPO="$2"
      shift 2
      ;;
    --protected)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      PROTECTED_CSV="$2"
      shift 2
      ;;
    --submit-hint)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      SUBMIT_HINT="$2"
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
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

if [[ "$SUBMIT_HINT" == *$'\n'* || -z "$SUBMIT_HINT" ]]; then
  echo "install-pre-push-guard: submit hint must be a single non-empty line" >&2
  exit 2
fi

if [[ ! -d "$REPO" ]]; then
  echo "install-pre-push-guard: repository does not exist: ${REPO}" >&2
  exit 2
fi
REPO="$(cd "$REPO" && pwd)"
if ! git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1; then
  echo "install-pre-push-guard: not a git repository: ${REPO}" >&2
  exit 2
fi

protected=()
IFS=',' read -r -a raw_protected <<< "$PROTECTED_CSV"
for item in "${raw_protected[@]}"; do
  trimmed="${item#"${item%%[![:space:]]*}"}"
  trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
  if [[ -z "$trimmed" ]]; then
    echo "install-pre-push-guard: empty branch in --protected" >&2
    exit 2
  fi
  if [[ ! "$trimmed" =~ ^[A-Za-z0-9._/-]+$ ]]; then
    echo "install-pre-push-guard: unsafe protected branch: ${trimmed}" >&2
    exit 2
  fi
  protected+=("$trimmed")
done
if [[ "${#protected[@]}" -eq 0 ]]; then
  echo "install-pre-push-guard: at least one protected branch is required" >&2
  exit 2
fi

hook_path="$(git -C "$REPO" rev-parse --path-format=absolute --git-path hooks/pre-push)"
marker="managed-by: install-pre-push-guard"

if [[ -e "$hook_path" && ! -f "$hook_path" ]]; then
  echo "install-pre-push-guard: hook path is not a file: ${hook_path}" >&2
  exit 1
fi
if [[ -f "$hook_path" && "$FORCE" -eq 0 ]]; then
  if ! grep -F -q "$marker" "$hook_path"; then
    echo "install-pre-push-guard: refusing to overwrite unmanaged hook: ${hook_path}" >&2
    echo "install-pre-push-guard: pass --force to replace it" >&2
    exit 1
  fi
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "dry-run: would install ${hook_path}"
  exit 0
fi

hint_quoted="$(printf '%q' "$SUBMIT_HINT")"
protected_body=""
for branch in "${protected[@]}"; do
  protected_body+="  $(printf '%q' "$branch")"$'\n'
done

mkdir -p "$(dirname "$hook_path")"
temporary="$(mktemp "$(dirname "$hook_path")/.pre-push.XXXXXX")"
cat > "$temporary" <<EOF
#!/usr/bin/env bash
# ${marker}
set -euo pipefail

if [[ "\${MQ_ALLOW_DIRECT_MAIN:-}" == "1" ]]; then
  echo "pre-push: MQ_ALLOW_DIRECT_MAIN=1 set; allowing this push" >&2
  exit 0
fi

protected=(
${protected_body})
submit_hint=${hint_quoted}

blocked=()
while read -r local_ref local_sha remote_ref remote_sha; do
  if [[ -z "\${remote_ref:-}" ]]; then
    continue
  fi
  for branch in "\${protected[@]}"; do
    if [[ "\$remote_ref" == "refs/heads/\${branch}" ]]; then
      blocked+=("\$remote_ref")
    fi
  done
done

if [[ "\${#blocked[@]}" -gt 0 ]]; then
  echo "pre-push: refusing push to protected ref(s): \${blocked[*]}" >&2
  echo "pre-push: submit through the merge queue: \${submit_hint}" >&2
  echo "pre-push: emergency override: MQ_ALLOW_DIRECT_MAIN=1" >&2
  exit 1
fi
exit 0
EOF
chmod 755 "$temporary"
mv -f "$temporary" "$hook_path"
echo "installed ${hook_path}"
