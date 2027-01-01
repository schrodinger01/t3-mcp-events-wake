#!/usr/bin/env bash
# One merge-queue tick under an exclusive lock.
# MQ_DRY_RUN defaults to 1, which runs without --push.
# Notification stays off unless MQ_NOTIFY_CMD or MQ_NOTIFY_WEBHOOK_URL is set.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_REPO="$(cd "${SCRIPT_DIR}/../.." && pwd)"
REPO="${MQ_REPO:-$DEFAULT_REPO}"

usage() {
  echo "usage: mq-worker-loop.sh [--repo DIR]" >&2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      REPO="$2"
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

if [[ ! -d "$REPO" ]]; then
  echo "mq-worker: repository does not exist: ${REPO}" >&2
  exit 2
fi
REPO="$(cd "$REPO" && pwd)"
export MQ_REPO="$REPO"

MQ_SCRIPT="${MQ_SCRIPT:-${REPO}/scripts/mq.sh}"
MQ_DRY_RUN="${MQ_DRY_RUN:-1}"
MQ_STATE_DIR="${MQ_STATE_DIR:-${REPO}/.mq-worker}"
export MQ_SCRIPT MQ_DRY_RUN MQ_STATE_DIR

if [[ -z "${MQ_LOCK_FILE:-}" ]]; then
  git_dir="$(git -C "$REPO" rev-parse --git-path . 2>/dev/null || true)"
  if [[ -n "$git_dir" ]]; then
    case "$git_dir" in
      /*) ;;
      *) git_dir="${REPO}/${git_dir}" ;;
    esac
    MQ_LOCK_FILE="${git_dir}/mq-worker.lock"
  else
    MQ_LOCK_FILE="${REPO}/.mq-worker.lock"
  fi
fi
export MQ_LOCK_FILE

mkdir -p "$(dirname "$MQ_LOCK_FILE")" "$MQ_STATE_DIR"
exec 9>"$MQ_LOCK_FILE"
if ! flock 9; then
  echo "mq-worker: failed to lock ${MQ_LOCK_FILE}" >&2
  exit 1
fi

if [[ ! -f "$MQ_SCRIPT" ]]; then
  echo "mq-worker: MQ_SCRIPT not found: ${MQ_SCRIPT}" >&2
  exit 1
fi

stdout_file="$(mktemp)"
cleanup() {
  rm -f "$stdout_file"
}
trap cleanup EXIT

set +e
if [[ "$MQ_DRY_RUN" == "0" ]]; then
  "$MQ_SCRIPT" run-once --push >"$stdout_file"
else
  "$MQ_SCRIPT" run-once >"$stdout_file"
fi
mq_code=$?
set -e
cat "$stdout_file"

notify_args=(
  python3 "${SCRIPT_DIR}/mq_notify.py"
  --stdout-file "$stdout_file"
  --state-dir "$MQ_STATE_DIR"
)
if [[ -n "${MQ_BOUNCED_DIR:-}" ]]; then
  notify_args+=(--bounced-dir "$MQ_BOUNCED_DIR")
fi
if [[ -n "${MQ_NOTIFY_CURSOR:-}" ]]; then
  notify_args+=(--cursor "$MQ_NOTIFY_CURSOR")
fi
if [[ -n "${MQ_NOTIFY_RECEIPT:-}" ]]; then
  notify_args+=(--receipt "$MQ_NOTIFY_RECEIPT")
fi

set +e
"${notify_args[@]}"
notify_code=$?
set -e
if [[ "$notify_code" -ne 0 ]]; then
  echo "mq-worker: notification helper exited ${notify_code}" >&2
fi
if [[ "$mq_code" -ne 0 ]]; then
  exit "$mq_code"
fi
exit "$notify_code"
