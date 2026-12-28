#!/usr/bin/env bash
# Install or upgrade the self-hosted Node/systemd wake server (deploy/vps).
# Idempotent: detects an existing install and upgrades it.
# Never prints the contents of server.env and never overwrites an existing one.
set -euo pipefail
# sudo often drops sbin directories, where useradd and runuser live.
PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin"

SERVICE_USER="t3wake"
INSTALL_DIR="/opt/t3-mcp-events-wake"
DATA_DIR="/var/lib/t3-mcp-events-wake"
CONFIG_DIR="/etc/t3-mcp-events-wake"
SERVICE_NAME="t3-mcp-events-wake"
SYSTEMD_DIR="/etc/systemd/system"
BRANCH="main"
REPO_URL="https://github.com/schrodinger01/t3-mcp-events-wake.git"
BACKUP_DIR=""
HEALTH_URL=""
HEALTH_TIMEOUT=30
MODE=""
DRY_RUN=0
BACKUP_ONLY=0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

log() { printf '%s\n' "$*"; }
plan() { printf '[dry-run] %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: scripts/install-node-service.sh [options]

Install or upgrade the self-hosted Node/systemd wake server. Without --install or
--upgrade the mode is detected: an existing git checkout in the install dir or an
existing systemd unit means upgrade, otherwise first install.

Options:
  --install              Force first-install mode
  --upgrade              Force upgrade mode (fails if nothing is installed)
  --dry-run              Print the planned steps; change nothing (root not needed)
  --backup-only          Only write an online SQLite backup, then exit
  --install-dir <path>   Checkout directory (default /opt/t3-mcp-events-wake)
  --data-dir <path>      Data directory (default /var/lib/t3-mcp-events-wake)
  --config-dir <path>    Config directory holding server.env (default /etc/t3-mcp-events-wake)
  --service-name <name>  systemd service name (default t3-mcp-events-wake)
  --systemd-dir <path>   Directory for the unit file (default /etc/systemd/system)
  --user <name>          System user and group (default t3wake)
  --branch <name>        Branch to install or fast-forward to (default main)
  --repo-url <url>       Git remote for a fresh clone (default https://github.com/schrodinger01/t3-mcp-events-wake.git)
  --backup-dir <path>    SQLite backup directory (default <data-dir>/backups)
  --health-url <url>     Health check URL (default http://<HOST>:<PORT>/healthz from server.env)
  --health-timeout <s>   Seconds to poll /healthz (default 30)
  -h, --help             Show this help

An existing server.env is never overwritten; only its mode is set to 0600.
EOF
}

need_value() { [[ $# -ge 2 && -n "$2" ]] || die "$1 needs a value"; }

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --install) [[ "$MODE" != upgrade ]] || die "--install and --upgrade conflict"; MODE=install ;;
      --upgrade) [[ "$MODE" != install ]] || die "--install and --upgrade conflict"; MODE=upgrade ;;
      --dry-run) DRY_RUN=1 ;;
      --backup-only) BACKUP_ONLY=1 ;;
      --install-dir) need_value "$@"; INSTALL_DIR="$2"; shift ;;
      --data-dir) need_value "$@"; DATA_DIR="$2"; shift ;;
      --config-dir) need_value "$@"; CONFIG_DIR="$2"; shift ;;
      --service-name) need_value "$@"; SERVICE_NAME="$2"; shift ;;
      --systemd-dir) need_value "$@"; SYSTEMD_DIR="$2"; shift ;;
      --user) need_value "$@"; SERVICE_USER="$2"; shift ;;
      --branch) need_value "$@"; BRANCH="$2"; shift ;;
      --repo-url) need_value "$@"; REPO_URL="$2"; shift ;;
      --backup-dir) need_value "$@"; BACKUP_DIR="$2"; shift ;;
      --health-url) need_value "$@"; HEALTH_URL="$2"; shift ;;
      --health-timeout) need_value "$@"; HEALTH_TIMEOUT="$2"; shift ;;
      -h|--help) usage; exit 0 ;;
      *) printf 'error: unknown option: %s\n' "$1" >&2; usage >&2; exit 2 ;;
    esac
    shift
  done
  [[ "$HEALTH_TIMEOUT" =~ ^[0-9]+$ ]] || die "--health-timeout must be a whole number of seconds"
  [[ "$SERVICE_NAME" =~ ^[A-Za-z0-9_.@-]+$ ]] || die "--service-name has invalid characters"
  [[ "$SERVICE_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "--user has invalid characters"
  local d
  for d in INSTALL_DIR DATA_DIR CONFIG_DIR SYSTEMD_DIR BACKUP_DIR; do
    if [[ -n "${!d}" && "${!d}" != /* ]]; then die "--${d,,} must be an absolute path"; fi
  done
  [[ -n "$BACKUP_DIR" ]] || BACKUP_DIR="$DATA_DIR/backups"
  ENV_FILE="$CONFIG_DIR/server.env"
  UNIT_FILE="$SYSTEMD_DIR/$SERVICE_NAME.service"
}

# Read one key from an env file without sourcing or evaluating it. Last assignment wins.
read_env_var() {
  local file="$1" key="$2" line value="" found=0
  [[ -r "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=(.*)$ ]]; then
      [[ "${BASH_REMATCH[2]}" == "$key" ]] || continue
      value="${BASH_REMATCH[3]}"
      value="${value#"${value%%[![:space:]]*}"}"
      if [[ "$value" =~ ^\"(.*)\"[[:space:]]*$ ]]; then
        value="${BASH_REMATCH[1]}"
      elif [[ "$value" =~ ^\'(.*)\'[[:space:]]*$ ]]; then
        value="${BASH_REMATCH[1]}"
      else
        value="${value%"${value##*[![:space:]]}"}"
      fi
      found=1
    fi
  done < "$file"
  [[ $found -eq 1 ]] && printf '%s' "$value"
  return 0
}

resolve_sqlite_path() {
  local p
  p="$(read_env_var "$ENV_FILE" WAKE_SQLITE_PATH)"
  if [[ -z "$p" ]]; then
    p="$DATA_DIR/t3-wake.sqlite"
  elif [[ "$p" != /* ]]; then
    p="$INSTALL_DIR/${p#./}"
  fi
  SQLITE_PATH="$p"
}

resolve_health_url() {
  [[ -z "$HEALTH_URL" ]] || return 0
  local host port
  host="$(read_env_var "$ENV_FILE" HOST)"
  port="$(read_env_var "$ENV_FILE" PORT)"
  [[ -n "$host" ]] || host="127.0.0.1"
  [[ -n "$port" ]] || port="8787"
  case "$host" in
    0.0.0.0) host="127.0.0.1" ;;
    ::|\[::\]) host="[::1]" ;;
    *:*) [[ "$host" == \[* ]] || host="[$host]" ;;
  esac
  if [[ ! "$port" =~ ^[0-9]+$ ]]; then
    log "warning: PORT in server.env is not a number; using 8787 for the health check"
    port=8787
  fi
  HEALTH_URL="http://$host:$port/healthz"
}

git_in() { git -c safe.directory="$INSTALL_DIR" -C "$INSTALL_DIR" "$@"; }

is_installed() {
  [[ -e "$INSTALL_DIR/.git" || -f "$UNIT_FILE" ]]
}

check_prerequisites() {
  local missing=() cmd
  for cmd in node git npm systemctl curl; do
    command -v "$cmd" >/dev/null 2>&1 || missing+=("$cmd")
  done
  [[ ${#missing[@]} -eq 0 ]] || die "missing required commands: ${missing[*]}"
  local version major minor
  version="$(node -v)"
  version="${version#v}"
  major="${version%%.*}"
  minor="${version#*.}"; minor="${minor%%.*}"
  [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]] || die "cannot parse Node version"
  if (( major < 22 || (major == 22 && minor < 13) )); then
    die "Node.js 22.13 or newer is required (node:sqlite); found v$version"
  fi
  NODE_BIN="$(command -v node)"
  log "prerequisites ok: node v$version, git, npm, systemctl, curl"
}

check_root() {
  if [[ "$(id -u)" -eq 0 ]]; then return 0; fi
  if [[ $DRY_RUN -eq 1 ]]; then
    plan "note: not running as root; a real run needs root (sudo)"
    return 0
  fi
  if [[ $BACKUP_ONLY -eq 1 && -w "$DATA_DIR" ]]; then return 0; fi
  die "run as root (sudo); use --dry-run to preview without root"
}

# root: run as the service user when possible so new files get the right owner.
as_service_user() {
  if [[ "$(id -u)" -eq 0 ]] && id "$SERVICE_USER" >/dev/null 2>&1 && command -v runuser >/dev/null 2>&1; then
    runuser -u "$SERVICE_USER" -- "$@"
  else
    "$@"
  fi
}

set_owner() {
  if [[ "$(id -u)" -eq 0 ]]; then chown "$@"; fi
}

ensure_user() {
  if id "$SERVICE_USER" >/dev/null 2>&1; then
    log "user $SERVICE_USER exists"
    return 0
  fi
  if [[ $DRY_RUN -eq 1 ]]; then plan "create system user $SERVICE_USER"; return 0; fi
  local nologin=/usr/sbin/nologin
  [[ -x "$nologin" ]] || nologin=/sbin/nologin
  useradd --system --home-dir "$DATA_DIR" --no-create-home --shell "$nologin" --user-group "$SERVICE_USER"
  log "created system user $SERVICE_USER"
}

ensure_directories() {
  if [[ $DRY_RUN -eq 1 ]]; then
    plan "ensure $DATA_DIR ($SERVICE_USER:$SERVICE_USER, 0700)"
    plan "ensure $CONFIG_DIR (root:$SERVICE_USER, 0750)"
    return 0
  fi
  install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR"
  chmod 0700 "$DATA_DIR"
  install -d -m 0750 -o root -g "$SERVICE_USER" "$CONFIG_DIR"
  chown "root:$SERVICE_USER" "$CONFIG_DIR"
  chmod 0750 "$CONFIG_DIR"
}

fix_sqlite_permissions() {
  resolve_sqlite_path
  local f files=()
  if [[ -d "$DATA_DIR" ]]; then
    while IFS= read -r -d '' f; do files+=("$f"); done < <(
      find "$DATA_DIR" -maxdepth 1 -type f \( -name '*.sqlite' -o -name '*.sqlite-wal' -o -name '*.sqlite-shm' \) -print0
    )
  fi
  for f in "$SQLITE_PATH" "$SQLITE_PATH-wal" "$SQLITE_PATH-shm"; do
    [[ -f "$f" ]] && files+=("$f")
  done
  if [[ $DRY_RUN -eq 1 ]]; then
    local -A counted=()
    for f in "${files[@]}"; do counted[$f]=1; done
    plan "set SQLite files to $SERVICE_USER:$SERVICE_USER 0600 (${#counted[@]} found)"
    return 0
  fi
  local -A seen=()
  for f in "${files[@]}"; do
    [[ -z "${seen[$f]:-}" ]] || continue
    seen[$f]=1
    set_owner "$SERVICE_USER:$SERVICE_USER" "$f"
    chmod 0600 "$f"
  done
}

ensure_server_env() {
  if [[ -f "$ENV_FILE" ]]; then
    if [[ $DRY_RUN -eq 1 ]]; then
      plan "keep existing $ENV_FILE (never overwritten); enforce mode 0600"
    else
      chmod 0600 "$ENV_FILE"
      log "kept existing $ENV_FILE (mode 0600)"
    fi
    ENV_CREATED=0
    return 0
  fi
  ENV_CREATED=1
  local template="$INSTALL_DIR/deploy/vps/server.env.example"
  [[ -f "$template" ]] || template="$SOURCE_ROOT/deploy/vps/server.env.example"
  if [[ $DRY_RUN -eq 1 ]]; then
    plan "create $ENV_FILE from deploy/vps/server.env.example (0600); review it before exposing the service"
    return 0
  fi
  [[ -f "$template" ]] || die "template deploy/vps/server.env.example not found"
  install -m 0600 "$template" "$ENV_FILE"
  if [[ "$DATA_DIR" != "/var/lib/t3-mcp-events-wake" ]]; then
    # The template pins the default data dir; point a fresh file at the chosen one.
    sed -i "s|^WAKE_SQLITE_PATH=.*|WAKE_SQLITE_PATH=$(sed_escape "$DATA_DIR")/t3-wake.sqlite|" "$ENV_FILE"
  fi
  chmod 0600 "$ENV_FILE"
  log "created $ENV_FILE from the template (mode 0600)"
}

# Online backup through node:sqlite VACUUM INTO, which includes committed WAL rows.
BACKUP_JS='
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1]);
  try { db.prepare("VACUUM INTO ?").run(process.argv[2]); } finally { db.close(); }
'
backup_sqlite() {
  resolve_sqlite_path
  if [[ ! -f "$SQLITE_PATH" ]]; then
    log "no SQLite database at $SQLITE_PATH; skipping backup"
    return 0
  fi
  local stamp dest
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  dest="$BACKUP_DIR/t3-wake-$stamp.sqlite"
  [[ ! -e "$dest" ]] || dest="$BACKUP_DIR/t3-wake-$stamp-$$.sqlite"
  if [[ $DRY_RUN -eq 1 ]]; then
    plan "back up $SQLITE_PATH to $dest (VACUUM INTO, $SERVICE_USER:$SERVICE_USER, 0600)"
    return 0
  fi
  (
    umask 077
    install -d -m 0700 "$BACKUP_DIR"
    # The backup runs as the database owner: a read-only WAL database needs to
    # create or open its -shm file, which requires write access to the directory.
    set_owner "$SERVICE_USER:$SERVICE_USER" "$BACKUP_DIR"
    local db_owner=""
    if [[ "$(id -u)" -eq 0 ]]; then db_owner="$(stat -c %U "$SQLITE_PATH")"; fi
    if [[ -n "$db_owner" && "$db_owner" != root ]] && command -v runuser >/dev/null 2>&1; then
      runuser -u "$db_owner" -- "$NODE_BIN" --no-warnings -e "$BACKUP_JS" "$SQLITE_PATH" "$dest"
    else
      "$NODE_BIN" --no-warnings -e "$BACKUP_JS" "$SQLITE_PATH" "$dest"
    fi
  )
  set_owner "$SERVICE_USER:$SERVICE_USER" "$BACKUP_DIR" "$dest"
  chmod 0700 "$BACKUP_DIR"
  chmod 0600 "$dest"
  log "backed up SQLite database to $dest"
}

prepare_checkout() {
  if [[ -e "$INSTALL_DIR/.git" ]]; then
    log "using existing checkout $INSTALL_DIR"
    return 0
  fi
  if [[ -d "$INSTALL_DIR" && -n "$(ls -A "$INSTALL_DIR")" ]]; then
    die "$INSTALL_DIR exists, is not empty, and is not a git checkout"
  fi
  # Prefer the checkout this script runs from when it is a git repo and not the target.
  local source="$REPO_URL"
  if [[ -e "$SOURCE_ROOT/.git" && "$SOURCE_ROOT" != "$INSTALL_DIR" ]]; then source="$SOURCE_ROOT"; fi
  if [[ $DRY_RUN -eq 1 ]]; then
    plan "clone $source (branch $BRANCH) into $INSTALL_DIR"
    return 0
  fi
  if [[ "$source" == "$SOURCE_ROOT" ]]; then
    if git -C "$SOURCE_ROOT" rev-parse --verify --quiet "refs/heads/$BRANCH" >/dev/null; then
      git clone --quiet --branch "$BRANCH" "$SOURCE_ROOT" "$INSTALL_DIR"
    else
      git clone --quiet "$SOURCE_ROOT" "$INSTALL_DIR"
    fi
    git_in remote set-url origin "$REPO_URL"
    if git_in fetch --quiet origin "$BRANCH" 2>/dev/null; then
      git_in merge --quiet --ff-only "origin/$BRANCH" || true
    else
      log "warning: could not fetch origin $BRANCH; installed the local checkout as is"
    fi
  else
    git clone --quiet --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
  fi
  log "cloned into $INSTALL_DIR"
}

npm_ci() {
  if [[ $DRY_RUN -eq 1 ]]; then plan "run npm ci --omit=dev in $INSTALL_DIR"; return 0; fi
  (cd "$INSTALL_DIR" && npm ci --omit=dev --no-audit --no-fund >/dev/null)
  log "ran npm ci --omit=dev"
}

# Render the hardened unit from the checkout, adjusting paths, user, and node binary.
render_unit() {
  local template="$INSTALL_DIR/deploy/vps/t3-mcp-events-wake.service"
  [[ -f "$template" ]] || template="$SOURCE_ROOT/deploy/vps/t3-mcp-events-wake.service"
  [[ -f "$template" ]] || die "deploy/vps/t3-mcp-events-wake.service not found"
  local esc_install esc_data esc_config esc_node
  esc_install="$(sed_escape "$INSTALL_DIR")"
  esc_data="$(sed_escape "$DATA_DIR")"
  esc_config="$(sed_escape "$CONFIG_DIR")"
  esc_node="$(sed_escape "$NODE_BIN")"
  sed -e "s|^User=.*|User=$SERVICE_USER|" \
      -e "s|^Group=.*|Group=$SERVICE_USER|" \
      -e "s|^WorkingDirectory=.*|WorkingDirectory=$esc_install|" \
      -e "s|^Environment=WAKE_SQLITE_PATH=.*|Environment=WAKE_SQLITE_PATH=$esc_data/t3-wake.sqlite|" \
      -e "s|^EnvironmentFile=.*|EnvironmentFile=$esc_config/server.env|" \
      -e "s|^ExecStart=[^ ]* |ExecStart=$esc_node |" \
      -e "s|/opt/t3-mcp-events-wake/src/node/main.ts|$esc_install/src/node/main.ts|" \
      "$template"
}
# Adds ReadWritePaths inside [Service] when the data dir is not the default StateDirectory.
render_unit_full() {
  local body
  body="$(render_unit)"
  if [[ "$DATA_DIR" != "/var/lib/t3-mcp-events-wake" ]]; then
    printf '%s\n' "$body" | awk -v p="$DATA_DIR" '/^\[Install\]/ && !done { print "ReadWritePaths=" p; done=1 } { print }'
  else
    printf '%s\n' "$body"
  fi
}

sed_escape() { printf '%s' "$1" | sed -e 's/[\\&#|]/\\&/g'; }

install_unit() {
  local rendered changed=1
  rendered="$(render_unit_full)"
  if [[ -f "$UNIT_FILE" ]] && printf '%s\n' "$rendered" | cmp -s - "$UNIT_FILE"; then changed=0; fi
  if [[ $DRY_RUN -eq 1 ]]; then
    if [[ $changed -eq 1 ]]; then plan "write $UNIT_FILE (0644) and run systemctl daemon-reload"; else plan "$UNIT_FILE is up to date"; fi
    return 0
  fi
  if [[ $changed -eq 1 ]]; then
    install -d -m 0755 "$SYSTEMD_DIR"
    printf '%s\n' "$rendered" > "$UNIT_FILE"
    chmod 0644 "$UNIT_FILE"
    systemctl daemon-reload
    log "installed $UNIT_FILE"
  else
    log "$UNIT_FILE is up to date"
  fi
}

health_check() {
  resolve_health_url
  if [[ $DRY_RUN -eq 1 ]]; then
    plan "poll $HEALTH_URL for up to $HEALTH_TIMEOUT s until it returns 200 and {\"ok\":true}"
    return 0
  fi
  local deadline=$((SECONDS + HEALTH_TIMEOUT)) code body
  while :; do
    body="$(mktemp)"
    code="$(curl -sS -o "$body" -w '%{http_code}' --max-time 5 "$HEALTH_URL" 2>/dev/null || true)"
    if [[ "$code" == 200 ]] && "$NODE_BIN" -e '
      const fs = require("node:fs");
      try { process.exit(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).ok === true ? 0 : 1); } catch { process.exit(1); }
    ' "$body"; then
      rm -f "$body"
      log "health check ok: $HEALTH_URL returned 200 {\"ok\":true}"
      return 0
    fi
    rm -f "$body"
    if (( SECONDS >= deadline )); then break; fi
    sleep 1
  done
  printf 'error: health check failed: %s did not return 200 {"ok":true} within %s s (last status: %s)\n' \
    "$HEALTH_URL" "$HEALTH_TIMEOUT" "${code:-none}" >&2
  printf 'inspect the service log: journalctl -u %s -n 100 --no-pager\n' "$SERVICE_NAME" >&2
  exit 1
}

check_clean_tree() {
  if [[ -n "$(git_in --no-optional-locks status --porcelain --untracked-files=normal)" ]]; then
    die "$INSTALL_DIR has uncommitted changes; commit, stash, or discard them before upgrading"
  fi
}

# Returns 0 when npm ci is needed.
deps_need_install() {
  local old="$1" new="$2"
  [[ -d "$INSTALL_DIR/node_modules" ]] || return 0
  ! git_in diff --quiet "$old" "$new" -- package.json package-lock.json
}

update_checkout() {
  check_clean_tree
  local current
  current="$(git_in rev-parse --abbrev-ref HEAD)"
  if [[ "$current" != "$BRANCH" ]]; then
    die "$INSTALL_DIR is on branch $current, not $BRANCH; switch branches or pass --branch $current"
  fi
  OLD_HEAD="$(git_in rev-parse HEAD)"
  if [[ $DRY_RUN -eq 1 ]]; then
    plan "git fetch origin $BRANCH && git pull --ff-only origin $BRANCH (current HEAD $OLD_HEAD)"
    plan "run npm ci --omit=dev only if package.json or package-lock.json changed or node_modules is missing"
    return 0
  fi
  git_in fetch --quiet origin "$BRANCH"
  git_in merge --quiet --ff-only "origin/$BRANCH" || git_in pull --quiet --ff-only origin "$BRANCH"
  NEW_HEAD="$(git_in rev-parse HEAD)"
  log "updated $OLD_HEAD -> $NEW_HEAD"
}

do_install() {
  log "mode: install"
  ensure_user
  ensure_directories
  prepare_checkout
  ensure_server_env
  fix_sqlite_permissions
  npm_ci
  install_unit
  if [[ $DRY_RUN -eq 1 ]]; then
    plan "systemctl enable --now $SERVICE_NAME"
  else
    systemctl enable "$SERVICE_NAME"
    systemctl restart "$SERVICE_NAME"
    log "enabled and started $SERVICE_NAME"
  fi
  health_check
  if [[ "${ENV_CREATED:-0}" -eq 1 && $DRY_RUN -eq 0 ]]; then
    log "note: $ENV_FILE was created from the template. Review PUBLIC_BASE_URL and set SETUP_CLAIM_CODE, then run: systemctl restart $SERVICE_NAME"
  fi
}

do_upgrade() {
  log "mode: upgrade"
  [[ -e "$INSTALL_DIR/.git" ]] || die "$INSTALL_DIR is not a git checkout; cannot upgrade"
  ensure_user
  ensure_directories
  if [[ -f "$ENV_FILE" ]]; then ensure_server_env; fi
  fix_sqlite_permissions
  backup_sqlite
  update_checkout
  if [[ $DRY_RUN -eq 1 ]]; then
    :
  elif deps_need_install "$OLD_HEAD" "$NEW_HEAD"; then
    npm_ci
  else
    log "dependencies unchanged; skipped npm ci"
  fi
  install_unit
  if [[ $DRY_RUN -eq 1 ]]; then plan "systemctl restart $SERVICE_NAME"; else systemctl restart "$SERVICE_NAME"; log "restarted $SERVICE_NAME"; fi
  health_check
}

main() {
  parse_args "$@"
  check_prerequisites
  if [[ -z "$MODE" ]]; then
    if is_installed; then MODE=upgrade; else MODE=install; fi
  elif [[ "$MODE" == upgrade ]] && ! is_installed; then
    die "--upgrade requested but no install found at $INSTALL_DIR or $UNIT_FILE"
  fi
  check_root
  if [[ $DRY_RUN -eq 1 ]]; then plan "dry run: no changes will be made"; fi
  if [[ $BACKUP_ONLY -eq 1 ]]; then
    backup_sqlite
    return 0
  fi
  if [[ "$MODE" == upgrade ]]; then do_upgrade; else do_install; fi
  if [[ $DRY_RUN -eq 1 ]]; then plan "done (nothing changed)"; else log "done"; fi
}

if ! (return 0 2>/dev/null); then
  main "$@"
fi
