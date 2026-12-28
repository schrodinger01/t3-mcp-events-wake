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

## Update and back up

```sh
cd /opt/t3-mcp-events-wake
sudo git pull --ff-only && sudo npm ci --omit=dev
sudo systemctl restart t3-mcp-events-wake
```

Back up with `sqlite3 /var/lib/t3-mcp-events-wake/t3-wake.sqlite ".backup /root/t3-wake-backup.sqlite"`, or stop the service and copy the file. Treat backups as secrets.
