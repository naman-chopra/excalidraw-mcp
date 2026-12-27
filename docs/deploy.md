# Deploying and operating excalidraw-mcp

The daemon is a single Node process. Run it as a user service (systemd user unit, launchd LaunchAgent, Windows scheduled task/service) on the machine where your drawings live, or in a small container on a private network. It binds `127.0.0.1:7823` by default and requires TLS unless you opt into loopback-only plain HTTP for development.

## Production checklist

1. `npm ci && npm run build` (or use the Docker image) so the browser UI (`packages/browser/dist`) and export worker (`packages/export-worker/dist/worker.js` + `fonts/`) sit next to the daemon. Both are discovered automatically relative to `packages/daemon/dist`.
2. `excalidraw-mcp init` creates `~/.excalidraw-mcp/config.json` (mode 0600), the workspace root and a self-signed certificate.
3. Prefer a locally trusted certificate: generate one with `mkcert -cert-file ~/.excalidraw-mcp/certs/cert.pem -key-file ~/.excalidraw-mcp/certs/key.pem localhost 127.0.0.1 your-host.lan` or your internal CA, and point `tls.cert`/`tls.key` at it. Browsers and the Obsidian plugin (Electron) will then trust `https://127.0.0.1:7823` without warnings. If you keep the self-signed cert, trust it in the OS store, or give Node clients `NODE_EXTRA_CA_CERTS=~/.excalidraw-mcp/certs/cert.pem`.
4. Start the service, then create one token per client/harness with the narrowest scopes and workspaces:
   `excalidraw-mcp token create --name laptop-harness --scopes read,write --workspaces default`
5. Run `excalidraw-mcp doctor --json` and check `ok: true` (warnings for an unbuilt UI or worker are non-fatal if you don't use those features).
6. Keep the data dir private (`0700`): it holds `tokens.json` (0600), certificates and backups. The server never stores raw tokens.

## Linux: systemd user service

Copy [`deploy/excalidraw-mcp.service`](../deploy/excalidraw-mcp.service) to `~/.config/systemd/user/excalidraw-mcp.service`, adjust paths (`WorkingDirectory`, `ExecStart`, `Environment=HOME=...`), then:

```bash
systemctl --user daemon-reload
systemctl --user enable --now excalidraw-mcp.service
systemctl --user status excalidraw-mcp.service
journalctl --user -u excalidraw-mcp.service -f   # JSON log lines on stderr
loginctl enable-linger "$USER"                   # keep running after logout
```

For a system-wide unit, run as a dedicated unprivileged user (`User=excalidraw`), give it its own `HOME` or explicit `EXCALIDRAW_MCP_DATA_DIR` / workspace roots, and use `Restart=on-failure`.

## macOS: launchd LaunchAgent

Copy [`deploy/com.krotagen.excalidraw-mcp.plist`](../deploy/com.krotagen.excalidraw-mcp.plist) to `~/Library/LaunchAgents/`, replacing `/Users/YOUR_USER` and the node path (`which node`), then:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.krotagen.excalidraw-mcp.plist
launchctl print gui/$(id -u)/com.krotagen.excalidraw-mcp
# logs: ~/Library/Logs/excalidraw-mcp.log (or set StandardOutPath/StandardErrorPath)
```

Use a `LaunchDaemon` instead of a `LaunchAgent` only if you need it before login and have set up a dedicated user's home and file permissions.

## Windows: Task Scheduler or a service wrapper

The daemon is plain Node and behaves the same on Windows; only the service wrapper differs.

- **Task Scheduler (per-user, simplest):** create a task "Excalidraw MCP" that runs at logon:
  - Program: `C:\Program Files\nodejs\node.exe`
  - Arguments: `C:\path\to\excalidraw-mcp\packages\daemon\dist\cli.js serve --config "%USERPROFILE%\.excalidraw-mcp\config.json"`
  - Start in: `C:\path\to\excalidraw-mcp`
  - Check "Restart the task if it fails"; uncheck "Stop the task if it runs longer than…".
- **NSSM / WinSW (true service, runs before login):** install the same command as a service under a dedicated local user, give that user full control of `C:\Users\<svc>\.excalidraw-mcp` and the workspace root, set `EXCALIDRAW_MCP_DATA_DIR` and workspace roots with forward or escaped-backslash paths in `config.json` (JSON needs `C:\\Users\\...`).
- **Certificate:** generate with `excalidraw-mcp cert` (OpenSSL from Git for Windows or similar must be on PATH) or use `mkcert`, then trust the cert in the Windows certificate store (Current User → Trusted Root Certification Authorities) so the browser UI and Electron/Obsidian accept it.
- **Firewall:** leave the default `127.0.0.1` bind; if you bind a LAN address, add an inbound rule limited to your private subnets and keep TLS on.

Useful PowerShell check:

```powershell
Invoke-WebRequest -Uri https://127.0.0.1:7823/healthz | Select-Object -Expand Content
node packages\daemon\dist\cli.js doctor --json
```

## Docker

[`Dockerfile`](../Dockerfile) builds a non-root image (`uid 10001`, user `excalidraw`) containing the built daemon, browser UI, export worker and bundled fonts.

```bash
docker build -t excalidraw-mcp:local .
mkdir -p excalidraw/data excalidraw/drawings
# Generate a cert into ./excalidraw/data/certs (or mount your own mkcert files):
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/excalidraw/data:/data" \
  excalidraw-mcp:local cert --out-dir /data/certs --dns localhost
# Write ./excalidraw/data/config.json with: dataDir "/data", workspace root "/drawings",
# host "0.0.0.0" (inside the container) and tls.cert/key "/data/certs/cert.pem"/"/data/certs/key.pem".
docker run -d --name excalidraw-mcp --restart unless-stopped --user "$(id -u):$(id -g)" \
  -p 127.0.0.1:7823:7823 \
  -v "$PWD/excalidraw/data:/data" \
  -v "$PWD/excalidraw/drawings:/drawings" \
  excalidraw-mcp:local
docker logs excalidraw-mcp   # first start prints the bootstrap admin token once
docker exec excalidraw-mcp node packages/daemon/dist/cli.js doctor
```

The image defaults to the non-root user `10001:10001`. If you prefer that over `--user "$(id -u):$(id -g)"`, make the mounted directories writable by that uid (`chown -R 10001:10001 excalidraw/data excalidraw/drawings`) and run `cert` and `serve` the same way so file ownership matches. `openssl` is included in the image for `cert`/`doctor`. Mount your trusted cert/key instead of generating one if you use `mkcert` or an internal CA.

Publish the port to `127.0.0.1` on the host (as above) or put a TLS-terminating reverse proxy in front; the container binds `0.0.0.0` because that is the only useful interface inside a container, and TLS is still required. The container serves the browser UI from `/app/packages/browser/dist` automatically. `open` links use `https://localhost:7823/...` (the port you published), which is correct for a browser on the host.

## Reverse proxy and remote access

The daemon is designed for loopback or a private LAN/VPN. If you must put it behind a proxy:

- Keep TLS end-to-end where possible; otherwise terminate TLS at the proxy and keep the daemon on loopback plain HTTP (`allowHttp: true` + `host: "127.0.0.1"`).
- WebSocket upgrades for `/ws` must be forwarded (`Upgrade`/`Connection` headers, long read timeouts — ping interval defaults to 30 s).
- Set `allowedHosts` to the public hostname (the Host header must match) and `allowedOrigins` only if a browser app on another origin must call the API. No wildcard CORS is ever emitted.
- Do not expose `/api/ws-ticket` or `/mcp` without a bearer token; every route except `/healthz` requires auth.

## Backups and storage

- Drawings are plain `.excalidraw` / `.excalidraw.md` files in your workspace — back them up like any notes.
- Before each overwrite the previous file is copied into a `.backups/` directory next to it (bounded ring of 5 per file, see `packages/daemon/src/atomic.ts`), so accidental overwrites are recoverable. Hidden `.backups/` directories are skipped by doc listing; delete or archive them as you like.
- Workspace quotas (`quotaBytes`, `maxDocs`) are enforced before new docs/artifacts are written; the listing API caps at 500 docs per workspace.

## Observability

- **Logs:** JSON lines on stderr: `{"ts","level","msg",...fields}` with secrets redacted (`token`, `authorization`, `password`, etc.). `logLevel` is `debug|info|warn|error`.
- **Health:** `GET /healthz` (no auth) returns `{ok, name, version, uptime}`. Treat non-200 or connection failure as unhealthy.
- **Stats:** `doctor` checks config, Node version, OpenSSL, TLS certificate expiry/SANs, data dir and token count, each workspace's writability, port availability, UI bundle, export worker and preset directories.

## Certificates

```bash
excalidraw-mcp cert                       # <dataDir>/certs/cert.pem + key.pem, SANs: localhost, hostname, loopback, LAN IPs
excalidraw-mcp cert --no-lan --dns mcp.lan
excalidraw-mcp cert --force               # regenerate (rotate)
excalidraw-mcp cert --out-dir ./certs --days 365
```

Certificates are ECDSA P-256, self-signed, default validity 825 days (reserved name / SAN list configurable). `cert` refuses to overwrite an existing pair without `--force`. The server uses TLS 1.2+ only. `doctor` reports days left and SANs.

## Security notes

- **Threat model:** a trusted local user's machine (or a private team network) with bearer tokens as the boundary. The daemon has full read/write access to its configured workspaces and nothing else; it executes no user-supplied code and spawns only its own worker bundle. Don't expose it to the public internet without a VPN or authenticating proxy in front.
- **Token handling:** tokens are shown once at creation, stored only as salted scrypt hashes, compared with `timingSafeEqual`, cached in memory briefly, and redacted from logs. The browser UI keeps the token in `sessionStorage` by default (optionally `localStorage`); the Obsidian plugin stores it in its plugin data in the vault. Revoke/rotate with the CLI.
- **Transport:** TLS 1.2+; strict Host header allow-list and Origin check on every request (DNS rebinding protection); no wildcard CORS; HSTS is intentionally left to your reverse proxy (plain HTTP loopback dev would break with it). Security headers (`nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, COOP, Permissions-Policy) on all responses; the browser UI is served with a strict CSP that allows only same-origin scripts and only same-origin/data fonts, images and WS connections.
- **Workspace jail:** doc names and export paths are validated lexically (relative, no `..`, no backslashes, no hidden segments, no Windows device names, no trailing dots/spaces) and then by `realpath` containment so symlinks inside a workspace cannot escape it. Absolute paths are never accepted from tools. Export artifacts must stay under the workspace and end with the requested extension.
- **WebSockets:** `/ws` requires a single-use, short-lived ticket minted by `POST /api/ws-ticket` for a valid bearer token (or a bearer header on upgrade); tickets are consumed on connect and expire quickly. The first frame must be `hello` within a short deadline. Message size, client count and a frame-flood budget are capped; invalid frames close the socket with a policy code. WS clients are scoped to the token's workspaces and the `write` scope for edits/leases.
- **Sync safety:** all live edits are revision-guarded (`baseRev` + per-doc async mutex); stale edits return a `conflict` with the current scene instead of overwriting, and `force` is explicit. Writer leases prevent concurrent non-forced writers. File writes are atomic (temp + fsync + rename); the Obsidian plugin handshake has a bounded ack timeout after which the daemon writes the file itself and detaches the plugin.
- **Resource limits:** body/scene byte caps (plus chunked-body enforcement), max elements, session LRU/TTL, WS client cap, export worker concurrency 1 with heap cap 256 MB, per-job timeout kill, idle exit, and PNG pixel/dimension clamps.
- **Static UI:** only files inside the built `uiDir` are served; traversal and encoded traversal attempts are rejected; no directory listings; no source maps in the bundle.
- **Secrets:** none are stored in the repo or in logs; `tokens.json`, config and keys should remain `0600`/`0700` in the data dir.
