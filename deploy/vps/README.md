# Self-host the Worker on a VPS

`npm run serve` runs the same `WakeBridgeRuntime` as the Cloudflare Worker on Node.js, with a local SQLite file. `/setup`, `/mcp` with OAuth 2.1, per-bot channels, `t3_wake_inbox`, and `/webhook` work as described in [../cloudflare.md](../cloudflare.md). This is separate from the Node CLI daemon in [docs/node-cli.md](../../docs/node-cli.md).

These templates target `https://t3wake.claudeduet.cc`. Replace the domain if yours differs.

## Requirements

- Node.js 22.13 or newer, or 24.x. `node:sqlite` needs no flag from 22.13.
- A domain whose DNS points at the VPS. On Cloudflare DNS use DNS only (grey cloud) so traffic reaches the VPS directly.
- Nginx or Caddy in front for HTTPS.

## Install

```sh
sudo useradd --system --home-dir /var/lib/t3-mcp-events-wake --shell /usr/sbin/nologin t3wake
sudo git clone https://github.com/schrodinger01/t3-mcp-events-wake.git /opt/t3-mcp-events-wake
cd /opt/t3-mcp-events-wake
sudo npm ci --omit=dev

sudo install -d -m 0750 -o root -g t3wake /etc/t3-mcp-events-wake
sudo install -m 0600 deploy/vps/server.env.example /etc/t3-mcp-events-wake/server.env
sudoedit /etc/t3-mcp-events-wake/server.env

sudo install -m 0644 deploy/vps/t3-mcp-events-wake.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now t3-mcp-events-wake
curl -fsS http://127.0.0.1:8787/healthz
```

Check that `ExecStart` points at your `node` binary (`command -v node`). Set `SETUP_CLAIM_CODE` in the env file so nobody else can claim `/setup` first.

## Install or upgrade with the script

`scripts/install-node-service.sh` does the steps above and upgrades an existing install. Run it as root from a checkout. It picks the mode itself: an existing checkout in `/opt/t3-mcp-events-wake` or an existing unit means upgrade.

```sh
git clone https://github.com/schrodinger01/t3-mcp-events-wake.git
cd t3-mcp-events-wake
sudo scripts/install-node-service.sh --dry-run   # print the plan, change nothing
sudo scripts/install-node-service.sh             # first install, or upgrade if already installed
sudo scripts/install-node-service.sh --upgrade   # upgrade; fails if nothing is installed
scripts/install-node-service.sh --help
```

- Checks for `node` (22.13 or newer), `git`, `npm`, `systemctl`, and `curl`. `--dry-run` works without root.
- Creates the system user `t3wake` if missing. Sets `/var/lib/t3-mcp-events-wake` to `t3wake:t3wake` 0700, SQLite files to 0600, and `/etc/t3-mcp-events-wake` to `root:t3wake` 0750.
- First install: clones into `/opt/t3-mcp-events-wake` (from the checkout you run it in, then fast-forwards to `origin/main`), runs `npm ci --omit=dev`, installs the hardened unit with your `node` path, enables and starts the service, and checks `/healthz`.
- Upgrade: refuses to continue if the checkout has uncommitted changes. Backs up the SQLite database first, then runs `git fetch` and a fast-forward to `origin/main`. Runs `npm ci --omit=dev` only when `package.json` or `package-lock.json` changed or `node_modules` is missing. Updates the unit if it changed, restarts the service, and checks `/healthz`.
- Backups go to `/var/lib/t3-mcp-events-wake/backups/t3-wake-<UTC timestamp>.sqlite` (directory 0700, file 0600, owned by `t3wake`). They use `node:sqlite` `VACUUM INTO`, so committed WAL rows are included. Treat them as secrets.
- `server.env`: created from `server.env.example` only if missing. An existing file is never overwritten; the script only sets its mode to 0600. The script reads `HOST`, `PORT`, and `WAKE_SQLITE_PATH` from it without sourcing it, and never prints its contents.
- The health check polls `http://<HOST>:<PORT>/healthz` for up to 30 seconds and expects 200 with `{"ok":true}`. On failure the script exits non-zero and prints `journalctl -u t3-mcp-events-wake -n 100 --no-pager`.
- Paths, user, branch, and service name can be changed with flags such as `--install-dir`, `--data-dir`, `--config-dir`, `--user`, and `--branch`; see `--help`. The script does not configure Nginx, Caddy, or DNS.

## Reverse proxy

Use one of:

- Nginx: `nginx-t3wake.claudeduet.cc.conf`. Issue the certificate, install the file, then `sudo nginx -t && sudo systemctl reload nginx`.
- Caddy: add `Caddyfile.t3wake.claudeduet.cc` to your Caddyfile and reload.

Keep the server on `127.0.0.1`. Call every route on `https://` directly; do not add redirects in front of `/setup`, `/mcp`, `/oauth/*`, or `/webhook`.

## Switch over

1. Open `https://t3wake.claudeduet.cc/setup` and create the setup password.
2. Authorize T3 again and re-enter the wake channels. State in the Cloudflare Durable Object is not migrated.
3. Point each bot's MCP connection at `https://t3wake.claudeduet.cc/mcp` and authorize it again.
4. Once wakes arrive, disable the old Worker so both do not deliver.

## Behavior

| Variable | Default | Role |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Listen address |
| `PORT` | `8787` | Listen port |
| `WAKE_SQLITE_PATH` | `./data/t3-wake.sqlite` | SQLite file. Holds OAuth tokens and secrets |
| `PUBLIC_BASE_URL` | empty | Public HTTPS origin. Pins the origin of every request |

- Without `PUBLIC_BASE_URL`, `X-Forwarded-Proto` and `X-Forwarded-Host` from a loopback proxy set the origin.
- A sync runs every 25 minutes once a setup password or `ADMIN_SECRET` exists. Retry and poll alarms are stored in SQLite and resume after a restart. Only one sync runs at a time.
- Request bodies are limited to 8 MiB.
- `SIGTERM` stops the listener and waits up to 10 seconds for in-flight work.
- Run one process per SQLite file.

## Move channels

`channels export` and `channels import` copy the default wake channel and every per-bot channel, including secrets and routing rules. Run them as the `t3wake` user so the SQLite files keep their owner.

```sh
cd /opt/t3-mcp-events-wake
DB=/var/lib/t3-mcp-events-wake/t3-wake.sqlite
CLI="sudo -u t3wake node --experimental-strip-types src/cli.ts channels"

$CLI export --db $DB --out /var/lib/t3-mcp-events-wake/channels.json
$CLI import --db $DB --dry-run < /var/lib/t3-mcp-events-wake/channels.json
$CLI import --db $DB < /var/lib/t3-mcp-events-wake/channels.json
```

- `--db` defaults to `WAKE_SQLITE_PATH`, then `./data/t3-wake.sqlite`. Import creates a missing database.
- Export writes JSON to stdout, or to a new mode 0600 file with `--out`. Treat the output as a secret. From a checkout, `npm run --silent channels -- export` works too.
- `--passphrase-file <path>` or `--passphrase-env <NAME>` encrypts the export with AES-256-GCM and decrypts it on import. The passphrase itself is never a flag value.
- Import reads stdin. `--mode merge` (default) adds or updates channels by name. `--mode replace` makes the database match the bundle. `--dry-run` only prints the summary. A bad bundle changes nothing.
- Only channels stored in SQLite are included. Webhooks set in `server.env`, OAuth clients, and thread registrations are not. An OAuth bot only routes to a channel whose `ownerClientId` is its own client id. After the bot authorizes on the new host, set that field to the new client id from `GET /setup/api/state` (`oauthClients`) and import again. `fanOut`, `projectIds`, and `titlePrefixes` routing do not depend on the owner.

A hand-written bundle needs only a few fields:

```json
{
  "version": 1,
  "defaultChannel": { "kind": "bearer", "url": "https://hooks.example.invalid/default", "secret": "replace-me" },
  "channels": [{ "name": "my-bot", "kind": "bearer", "url": "https://hooks.example.invalid/bot", "secret": "replace-me" }]
}
```

## Update and back up

```sh
cd /opt/t3-mcp-events-wake
sudo git pull --ff-only && sudo npm ci --omit=dev
sudo systemctl restart t3-mcp-events-wake
```

Back up with `sqlite3 /var/lib/t3-mcp-events-wake/t3-wake.sqlite ".backup /root/t3-wake-backup.sqlite"`, or stop the service and copy the file. Treat backups as secrets.
