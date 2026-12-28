# excalidraw-mcp

A shared, self-hosted **Excalidraw MCP server** for many AI harnesses at once.

One small HTTPS daemon on your machine (or LAN/VPN) exposes **five compact MCP tools** over Streamable HTTP. Diagrams are real `.excalidraw` / `.excalidraw.md` files in your own folders — build them from nodes/edges or Mermaid flowcharts, edit raw elements and geometry, inspect/search/layout-check them, drive live selection/viewport in a browser canvas or Obsidian Excalidraw note, and export editable PNG, SVG, JSON or Markdown headlessly without a browser.

- **Shared & pooled**: one process, one port (default `https://127.0.0.1:7823`), many MCP clients; stdio-only hosts connect through a tiny `stdio` bridge.
- **Five tools**: `diagram`, `patch`, `scene`, `export`, `open` (tools/list is under 4 KB).
- **Live two-way sync**: a browser canvas and/or the Obsidian plugin connect over a separate authenticated WebSocket; edits from MCP, canvas and vault stay in sync with revision checks and a writer lease (never silent last-write-wins).
- **Canonical files & formats**: `.excalidraw`, `.excalidraw.md` and `.json` scenes are first-class; unknown element props and `customData` are preserved; import/merge supports excalidraw JSON/Markdown and embedded-scene PNG, and PNG `embedScene` writes editable PNGs back out. Workspace-scoped named snapshots make bulk edits recoverable.
- **No Chromium, no Playwright**: a lazily spawned Node worker renders SVG (pure TypeScript + roughjs) and PNG (resvg) with bundled fonts, then exits after being idle. It clips frames, curves arrows, renders rich-text/LaTeX as readable text, crops images, handles dark mode and falls back to system fonts for non-Latin text with an explicit determinism warning.
- **Boring ops**: scrypt-hashed bearer tokens with read/write/admin scopes, loopback by default, TLS 1.2+, strict Host/Origin checks, path-escape-proof workspaces, structured JSON logs, a `doctor` command and a single static binary-like bundle.

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the pieces fit, [docs/tools.md](docs/tools.md) for the MCP tool reference, [docs/presets.md](docs/presets.md) for styling, [docs/deploy.md](docs/deploy.md) for running it as a service, and [docs/development.md](docs/development.md) for building and testing.

---

## Quick start

Requirements: **Node.js ≥ 20** (developed on Node 24) and npm. `openssl` is needed only to generate a local certificate. No browser or extra binaries are required for MCP or exports.

```bash
npm install
npm run build

# 1. First run: writes ~/.excalidraw-mcp/config.json, ~/Excalidraw and a self-signed
#    certificate when openssl is available (or pass --root/--output/--data-dir).
node packages/daemon/dist/cli.js init

# 2. Start the daemon. On the first start with no tokens it prints a bootstrap admin
#    token ONCE — copy it somewhere safe.
node packages/daemon/dist/cli.js serve

# 3. In another shell, create a scoped token for your harness:
node packages/daemon/dist/cli.js token create --name laptop --scopes read,write
# prints e.g.  exm_a1b2c3d4_<long-secret>

# 4. Point an MCP client at the daemon:
#    URL:   https://127.0.0.1:7823/mcp
#    Auth:  Authorization: Bearer exm_...   (or ?token= where your client cannot set headers)
```

The self-signed certificate is for local clients that trust it explicitly (e.g. Node with `NODE_EXTRA_CA_CERTS`); browsers and especially the **Obsidian plugin (Electron)** reject a self-signed leaf certificate. For Obsidian, use a locally-trusted CA certificate from `mkcert`/`step-ca`/your internal CA (put it at `~/.excalidraw-mcp/certs/{cert,key}.pem` or pass `tls.cert`/`tls.key`) and trust the CA root in the OS trust store; `NODE_EXTRA_CA_CERTS` only affects Node CLI/stdio clients, not Obsidian. For a quick loopback-only development run without any certificate, `serve --http` allows plain HTTP on `127.0.0.1`. If `openssl` was not available during `init`, run `node packages/daemon/dist/cli.js cert` to create the certificate, or start once with `serve --http`.

Then open the live canvas at <https://127.0.0.1:7823/>, paste a token, and ask a harness something like:

> Use the `diagram` tool with `doc: "auth-flow"`, title "Login flow", nodes `[browser, api, db]` and a preset.

The browser updates live. Run `node packages/daemon/dist/cli.js doctor` (or `excalidraw-mcp doctor` after `npm link`) to check TLS, workspaces, tokens, UI bundle and export worker.

Install the CLI globally if you prefer (`npm link` from the repo root gives you `excalidraw-mcp` on your PATH; the package is private and not published to npm).

---

## MCP tools at a glance

| Tool | Purpose |
|---|---|
| `diagram` | Create/update from nodes + edges or a Mermaid flowchart: layered auto-layout, presets, bound labels/arrows, groups, title, curved/elbow/anchored/waypoint edges, triangles/panels/frames. Modes `replace` / `append` / `create`. |
| `patch` | Batch-edit: semantic `add`/`update`/`connect`/`remove`/`move`/`restyle`; raw upserts for any element type (`freedraw`, `image`, embeds/iframes, `customData`, props, bindings); cleanup `align`/`distribute`/`restack`/`duplicate`/`group`/`ungroup`/`lock`/`unlock`/`clear`; workspace snapshots (`snapshot`) and merge/replace `import`. |
| `scene` | Inspect: `summary` (default capped), `ids`, `full`, `elements` (filter/search by text/type/group/frame/bbox/ids), `describe` (text description), `layout` (overlap/overflow/arrow/disconnected diagnostics), `selection` (live client selection). |
| `export` | Write `md` (compressed or plain), `json` scene, `svg` or `png` to a workspace-relative path; `dark`, `ids` or `frameId` scoping, PNG `embedScene`, `systemFonts` fallback control; metadata only (never base64). |
| `open` | Return a live browser URL and/or ask the connected Obsidian plugin to open the note; optional `view` (`fit`, `ids`, `zoom`, scroll) applies to live clients and reports acks. |

All tools share `target` (`browser` default, `obsidian`, or `both`), `workspace` (default `"default"`) and `doc`. A `doc` is a workspace-relative name such as `architecture/auth-flow`; a trailing `.excalidraw` or `.excalidraw.md` is accepted and stripped.

Full schemas, options, design guidance and response shapes: **[docs/tools.md](docs/tools.md)**. The live tool definitions are also available from `tools/list` (4,089 bytes total).

### Where files live

| `target` | Canonical file(s) in the workspace |
|---|---|
| `browser` (default) | `<doc>.excalidraw` (JSON) |
| `obsidian` | `<doc>.excalidraw.md` (Obsidian Excalidraw plugin format) |
| `both` | both files, kept mirrored |

`workspace` aliases map to root directories configured in `config.json`; there is no way to pass an absolute path, `..`, hidden directory or symlink through a tool. Writes are atomic (temp file + fsync + rename) with a small `.backups/` ring so a crash never truncates a drawing.

---

## Live browser canvas

`https://127.0.0.1:7823/` serves a small single-page app bundling the real Excalidraw editor (0.18.1) with all fonts and locales self-hosted — it works fully offline.

1. Sign in with any token that has `read` (view-only) or `write` (editing).
2. Pick a workspace and a document, or open the URL returned by the `open` tool / create one with `diagram`.
3. The canvas syncs over `/ws` (ticket-authenticated). Changes you draw are sent as scene updates with a sequence number and base revision; the server acknowledges, broadcasts to other clients, and writes the canonical file. If the file changed underneath you, you get a conflict instead of a silent overwrite.
4. Click the lease pill to take the writer lease when you want to edit alongside another writer; otherwise the server arbitrates revisions and `force` overrides are explicit.

The same page is what `open` links to: `https://HOST:PORT/#ws=default&doc=NAME&target=browser`.

## Obsidian live sync

`packages/obsidian/dist` is an installable Obsidian plugin (`excalidraw-mcp-sync`, v0.1.0) that acts as a thin outbound-WebSocket client. The daemon never edits files through Obsidian's APIs; the plugin applies server updates in-app with `ExcalidrawAutomate` / the Excalidraw view API and acknowledges them, or falls back to writing the note via the Vault API.

Setup:

1. In Obsidian: **Settings → Community plugins → Installed plugins → Install from folder** and pick `packages/obsidian/dist` (or copy it into `<vault>/.obsidian/plugins/excalidraw-mcp-sync/`). Enable it. The Excalidraw plugin must also be installed (it provides the `.excalidraw.md` view and automate API).
2. In the plugin settings enter the server URL (`https://127.0.0.1:7823`), a token, workspace alias, and optionally a vault folder to restrict which notes it maps.
3. Open an `.excalidraw.md` note and click the status bar / run **Connect to Excalidraw MCP server**. The active drawing subscribes to its document; when MCP writes to that doc, the server sends an `apply` message and waits for the plugin's `ack` (with readback). `open` requests open the note in the Excalidraw view (reusing an existing Excalidraw leaf for that note) and wait up to `sync.openTimeoutMs` (default 10 s) for a cold view to load. If no plugin is subscribed or it does not acknowledge an apply within `sync.pluginAckTimeoutMs`, the daemon atomically writes the note itself and detaches the plugin for that doc until it resubscribes.
4. Drawing in Obsidian sends a revision-checked `update`; the server adopts it and broadcasts to the browser.

The Obsidian plugin is optional — everything works with only the browser or no live UI at all.

## Export

`export` writes a file inside the workspace (default `exports/<doc>.<format>`):

- `md` — `.excalidraw.md` with a compressed-json Drawing block (no worker needed).
- `svg` — deterministic, self-contained SVG rendered from the scene with roughjs-compatible geometry and optional base64-embedded fonts (`export.embedFonts`, default on).
- `png` — SVG rasterized by resvg at `scale` (default 2, clamped to `export.scaleMax` and `export.maxDimension`; huge requests are reduced with a warning instead of OOM-ing).

Exports run in a forked Node worker spawned on first use, one job at a time, `--max-old-space-size=256`, and the worker exits after `export.idleMs` (45 s default) so idle memory stays flat.

## Configuration

Configuration layers: built-in defaults ← `config.json` ← environment variables ← CLI flags.

The config file is found at (in order): `--config <path>`, `$EXCALIDRAW_MCP_CONFIG`, `<dataDir>/config.json`, `./config.json`. `dataDir` defaults to `~/.excalidraw-mcp`. Relative paths in the config resolve against the config file's directory.

Minimal config (see [config.example.json](config.example.json) for everything):

```json
{
  "host": "127.0.0.1",
  "port": 7823,
  "dataDir": "~/.excalidraw-mcp",
  "tls": { "cert": "~/.excalidraw-mcp/certs/cert.pem", "key": "~/.excalidraw-mcp/certs/key.pem" },
  "workspaces": {
    "default": { "root": "~/Excalidraw", "readOnly": false, "quotaBytes": "100MB", "maxDocs": 1000 },
    "work": { "root": "~/Documents/Work/Diagrams", "readOnly": false }
  },
  "presetsDirs": ["~/.excalidraw-mcp/presets"]
}
```

Key settings:

| Area | Defaults | Notes |
|---|---|---|
| Network | `host 127.0.0.1`, `port 7823` | TLS is required unless `allowHttp` + loopback (`--http` for dev). Plain HTTP on a non-loopback host is refused at startup. |
| Workspaces | `default → ~/Excalidraw` | Each gets `root`, `readOnly`, `quotaBytes`, `maxDocs`. Aliases are `[a-zA-Z0-9_-]{1,32}`. |
| Limits | body 4 MB, scene 2 MB, 5000 elements, 128 sessions / 30 min TTL, 64 WS clients, 8 MB WS message | Oversized input is rejected before parsing where possible. |
| Sync | plugin ack timeout 5 s, open timeout 10 s (max 15 s), lease 30 s (+5 s grace), WS ping 30 s | `sync.openTimeoutMs` controls how long `open` waits for a cold Obsidian/Excalidraw view to open. See [ARCHITECTURE.md](ARCHITECTURE.md#live-sync-and-conflicts). |
| Export | timeout 20 s, idle exit 45 s, `scaleMax` 4, `maxDimension` 16384, `embedFonts` true | `export.workerPath` overrides worker discovery. |
| Origins | own origin + `app://obsidian.md` | `allowedOrigins` adds extra browser/app origins (canonicalized; non-HTTP `scheme://host` supported). No wildcard CORS. |
| Logging | `logLevel info`, JSON lines on stderr | Tokens, Authorization headers and passwords are redacted. |

Environment variables: `EXCALIDRAW_MCP_CONFIG`, `EXCALIDRAW_MCP_DATA_DIR`, `EXCALIDRAW_MCP_HOST`, `EXCALIDRAW_MCP_PORT`, `EXCALIDRAW_MCP_TLS_CERT`, `EXCALIDRAW_MCP_TLS_KEY`, `EXCALIDRAW_MCP_UI_DIR`, `EXCALIDRAW_MCP_WORKER`, `EXCALIDRAW_MCP_MAX_BODY_BYTES`, `EXCALIDRAW_MCP_PRESETS_DIR`, `EXCALIDRAW_MCP_LOG_LEVEL`, plus `EXCALIDRAW_MCP_URL` / `EXCALIDRAW_MCP_TOKEN` for the `stdio` command.

### Tokens and scopes

Tokens look like `exm_<8-char-id>_<secret>`; only a salted scrypt hash is stored, in `<dataDir>/tokens.json` (mode `0600`). On the very first `serve` with an empty store a bootstrap admin token is created and printed once to stdout.

```bash
excalidraw-mcp token create --name laptop --scopes read,write --workspaces default
excalidraw-mcp token create --name ci-read --scopes read --workspaces default,work
excalidraw-mcp token list
excalidraw-mcp token rotate <id>      # new secret, old revoked
excalidraw-mcp token disable <id>     # or enable
excalidraw-mcp token revoke <id>
```

Scopes: `read` allows `scene` and `open`, the GET APIs (`/api/me`, `/api/workspaces`, `/api/docs`), live canvas viewing and receiving sync; `write` adds `diagram`, `patch`, `export`, editing on the canvas/plugin and taking a writer lease; `admin` implies everything. `workspaces` limits a token to the listed aliases.

### CLI reference

```
excalidraw-mcp serve      Start the server (--host, --port, --http, --tls-cert, --tls-key, --config, --data-dir, --ui-dir, --worker, --log-level)
excalidraw-mcp init       Write a starter config.json (+ workspace dir and self-signed cert)
excalidraw-mcp cert       Generate/renew a self-signed certificate (--out-dir, --days, --dns, --ip, --no-lan, --force)
excalidraw-mcp token      create | list | rotate | disable | enable | revoke
excalidraw-mcp workspace  list | info [alias]
excalidraw-mcp doctor     Check config, Node, TLS, data dir, workspaces, port, UI, export worker, presets (--json)
excalidraw-mcp stdio      Bridge stdin/stdout JSON-RPC to a running daemon (--url, --token)
excalidraw-mcp version
```

Add `--json` to `token`, `workspace` and `doctor` for machine-readable output.

### stdio-only hosts

Harnesses that only speak stdio MCP can share the pooled daemon:

```json
{
  "command": "excalidraw-mcp",
  "args": ["stdio", "--url", "https://127.0.0.1:7823/mcp", "--token", "exm_..."],
  "env": { "NODE_EXTRA_CA_CERTS": "/home/you/.excalidraw-mcp/certs/cert.pem" }
}
```

The bridge forwards each line-delimited JSON-RPC message to `/mcp`, keeps the `Mcp-Session-Id` internally, and transparently re-initializes if the daemon expired the session (HTTP 404). Nothing but JSON-RPC is ever written to stdout. With a self-signed certificate, point `NODE_EXTRA_CA_CERTS` at the cert (or trust it system-wide).

## Security posture

- **Loopback by default**, TLS 1.2+ enforced in-process; plain HTTP is refused on non-loopback binds.
- **Bearer auth** on every route except `GET /healthz`; WS requires a single-use, short-lived ticket (`POST /api/ws-ticket`) or bearer header; tickets are bound to the token's scopes/workspaces.
- **Strict Host and Origin validation**: only the server's own host/port, `localhost`, loopback, Obsidian's non-HTTP `app://obsidian.md` origin, and explicitly listed `allowedHosts`/`allowedOrigins` are accepted. Origins are canonicalized (`app://obsidian.md` is compared as protocol+host, not URL `"null"`); custom schemes in `allowedOrigins` are accepted as `scheme://host`. No wildcard CORS — no CORS headers unless an origin is explicitly allowed, and then only for that exact origin.
- **Workspace jail**: doc names and export paths are validated against traversal, absolute paths, backslashes, NULs, hidden/Windows-reserved names, and symlinks are refused via `realpath` containment checks.
- **Limits everywhere**: request bodies, scenes, element counts, sessions (LRU + TTL), WS clients, WS message size, hello timeout, frame flood budget, export timeout/kill, pixel limits.
- **Browser UI**: strict CSP (`script-src 'self'`, no inline scripts), no third-party requests (fonts/locales self-hosted), token kept in session storage by default.
- **Logs** redact secrets; token file is `0600`; errors never echo file contents outside the workspace.
- **Exports** are bounded: SVG clamps to `maxDimension`, PNG clamps scale and total pixels, worker runs with a 256 MB heap cap and is killed on timeout.

Details and threat notes: [docs/deploy.md](docs/deploy.md#security-notes).

## Project layout

```
packages/
  core/           browser-safe scene model, presets, layout, diagram builder, patch, codecs, WS protocol, MCP tool schema
  daemon/         HTTP(S)/WS server, MCP transport, docs/session manager, exporter pool, token store, CLI
  export-worker/  forked worker: scene → SVG (roughjs) and SVG → PNG (resvg); bundled fonts + metrics
  browser/        live Excalidraw canvas SPA
  obsidian/       thin Obsidian plugin (excalidraw-mcp-sync)
test/             unit + integration tests (node:test + tsx)
scripts/          esbuild build, font metrics, schema size check
deploy/           systemd / launchd / Windows service samples
docs/             tools, presets, deploy, development
```

## Deployment

Run it as a user service with the samples in [`deploy/`](deploy/) (systemd unit for Linux, launchd plist for macOS, Task Scheduler/NSSM notes for Windows), or build the container: [`Dockerfile`](Dockerfile) produces a non-root image with the daemon, browser UI, export worker and fonts. Step-by-step instructions, reverse-proxy notes, certificate options and the security model are in [docs/deploy.md](docs/deploy.md).

## Development

```bash
npm run build            # build all packages
npm test                 # unit + integration tests (node --test via tsx)
npm run typecheck        # tsc --noEmit
npm run lint             # eslint
npm run schema:size      # assert tools/list < 4096 bytes
```

Tests run against temporary directories and ephemeral ports; they never touch `~/Excalidraw` or `~/.excalidraw-mcp`. See [docs/development.md](docs/development.md).

## License

MIT — see [LICENSE](LICENSE). Third-party attributions (Excalidraw, roughjs, resvg, lz-string, fonts under OFL, and work adapted from yctimlin/mcp_excalidraw and quangliz-style notes) are in [NOTICE](NOTICE).
