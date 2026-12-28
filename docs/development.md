# Development

## Prerequisites

- Node.js ≥ 20 (developed on Node 24) and npm ≥ 10.
- `openssl` on PATH for certificate generation tests and `cert`/`init` (tests skip TLS-dependent parts when it is missing).
- Optional for live UI checks: any Chromium/Chrome binary and an Obsidian install with the Excalidraw plugin. None of the build or test steps require a browser.

```bash
npm install        # installs workspace deps
npm run build      # builds core, daemon, worker, browser, obsidian
npm test           # unit + integration tests via node --test + tsx
npm run typecheck  # tsc --noEmit (includes tests)
npm run lint       # eslint 9 flat config + typescript-eslint
npm run schema:size
```

Tests never touch real user data: every test creates a temporary directory and binds an ephemeral `127.0.0.1:0` port, using its own `dataDir`/workspace roots. Node's `fetch` is used for HTTP, `node:http`/`node:https` where custom headers (Host) matter, and `ws` for WebSocket tests.

## Repository layout

```
packages/
  core/            pure TypeScript, browser-safe (no node:fs, no Buffer in src)
    src/           types, ids, text, preset, style, scene, layout, diagram, patch, summary, codecs, ws-protocol, schema
    presets/       default.json dark.json print.json quangliz.json
    test/          core unit tests
  daemon/
    src/           server, http, mcp, ws, docs, tools, workspaces, atomic, exporter, tokens, config, logger, certs, stdio, cli
  export-worker/
    src/           worker, render-svg, render-png, fonts
    fonts/         bundled TTFs + LICENSES.md
    test/          renderer unit tests
  browser/         index.html, src/app.tsx, src/main.tsx, src/styles.css → dist/ (esbuild ESM bundle + fonts + locales)
  obsidian/        manifest.json, styles.css, versions.json, src/main.ts → dist/main.js (CJS)
test/
  helpers.ts       temp servers, MCP client, WS test client, message matchers
  unit/            protocol / config / token / logger / codec unit tests
  integration/     http-mcp, ws-sync, export-pool, tls-cli, stdio
scripts/
  build.mjs        esbuild for all targets (+ browser CDN-rewrite plugin)
  gen-font-metrics.mjs   font advance-width table from bundled TTFs (fontkit)
  schema-size.ts   asserts tools/list stays under 4096 bytes
deploy/            systemd unit, launchd plist, Windows notes
docs/              tools, presets, deploy, development
```

## Build system

Everything is bundled with esbuild from `scripts/build.mjs`; TypeScript source imports use explicit `.ts` extensions and JSON imports use `with { type: 'json' }` (supported by Node ≥ 20.10, tsx and esbuild). Workspace packages resolve via `"exports": "./src/index.ts"` in development and are bundled from source, so there is no separate tsc build step.

| Target | Output | Notes |
|---|---|---|
| `core` | `packages/core/dist/index.js` (ESM, platform neutral) | Optional; daemon/worker bundle core from source. |
| `daemon` | `packages/daemon/dist/cli.js` (executable, shebang preserved) and `index.js` | ESM, external `ws` and `@resvg/resvg-js` (native prebuild). |
| `worker` | `packages/export-worker/dist/worker.js` | ESM forked process. `fonts/` are read from `packages/export-worker/fonts` (or `../fonts` next to the worker in packaged layouts). |
| `browser` | `packages/browser/dist/` (`index.html`, `assets/app.js`, `assets/app.css`, chunks, `fonts/`, `locales/`) | ESM with splitting; `@excalidraw/excalidraw` bundled. The `excalidrawNoCdnPlugin` rewrites the upstream `esm.sh` font fallback URL inside the generated chunks to the local origin so the CSP and offline mode hold. **Re-check this rewrite after bumping `@excalidraw/excalidraw`** (run the build and grep `esm.sh` in `packages/browser/dist`). |
| `obsidian` | `packages/obsidian/dist/` (`main.js` CJS + manifest/styles/versions) | External `obsidian`, `electron`, CodeMirror packages. |

Build a single target with `node scripts/build.mjs core` (or `daemon`, `worker`, `browser`, `obsidian`).

**Important:** the browser bundle can only be loaded through the daemon (it is served at `/` with a strict CSP). `window.EXCALIDRAW_ASSET_PATH = '/'` in `packages/browser/src/main.tsx` makes Excalidraw load `/fonts/...` and `/locales/...` from the daemon. If you serve the UI from a sub-path, adjust this and the CSP.

## Tests

- **Unit** (`npm run test:unit`): `packages/core/test/core.test.ts` (scene model, diagram builder, layout, patch, codecs, summary), `packages/export-worker/test/render.test.ts` (SVG/PNG renderer, font embedding, clamping, warnings), `test/unit/protocol-config.test.ts` (config layering/validation, token store, WS protocol frames, log redaction, Obsidian codec).
- **Integration** (`npm run test:integration`):
  - `http-mcp.test.ts` — headers/Host/Origin/CORS, auth/ACL/scopes/REST, MCP session semantics + tools/list budget + SSE + DELETE, all tools end-to-end across presets and targets, workspace path safety, limits, aborted requests.
  - `capabilities.test.ts` — Mermaid, raw authoring/editing, snapshots, import/merge/PNG embedScene, export options/scope/dark/CJK, scene query/layout/describe/selection, viewport WS round-trip, and Obsidian `app://obsidian.md` Origin acceptance + `allowedOrigins` canonicalization.
  - `open-timeout.test.ts` — cold Excalidraw open longer than the old 3s cap succeeds with configurable `sync.openTimeoutMs`, followed by live subscribe/apply/ack, and short configured timeouts fail fast with `reason:"timeout"`.
Unit suites also include `packages/core/test/capabilities.test.ts` (Mermaid/raw/cleanup/query/layout/scene-ops/dark), `packages/export-worker/test/fidelity.test.ts` (frame clipping, curved arrows, embeds, rich text/LaTeX, CJK fallback, dark, image crop), `packages/obsidian/test/{vault-open,open-note}.test.ts` (vault indexing race, Excalidraw leaf reuse/view open/fallback), and `test/unit/origin.test.ts` (Origin canonicalization).
  - `ws-sync.test.ts` — WS auth tickets/bearer/limits, browser update/ack/conflict/force/broadcast/external reload, writer leases (busy/force/release/disconnect/expiry), Obsidian plugin apply/ack fallback/timeout, plugin updates and `open`.
  - `export-pool.test.ts` — lazy spawn, single concurrency, worker errors, timeout kill + respawn, aborts, idle exit, disposal.
  - `tls-cli.test.ts` — cert generation/inspection, HTTPS + WSS server, TLS 1.1 rejection, CLI init/token/workspace/cert/doctor, `serve` bootstrap token + graceful shutdown.
  - `stdio.test.ts` — stdio JSON-RPC bridge, session expiry re-init, error mapping, usage errors.

Run a single file: `node --import tsx --test test/integration/ws-sync.test.ts`.

Notes for writing tests:

- `test/helpers.ts` exposes `startTestServer({ configure, workspaces, tls, ... })`, `createMcpClient(origin, token)`, `openWs(url)`, `openTicketWs(origin, token)`, `tryOpenWsExpectReject(url)`. `TestServer.cleanup()` closes the server and temp dir.
- WS `next()`/`waitFor()` return the first **unconsumed** matching message (including already-buffered broadcasts). Use precise predicates (rev, holder, reason) when a stale broadcast could satisfy a later wait.
- The plugin test relies on per-doc subscriptions: the daemon only sends `apply` for a note doc to a plugin that sent `hello {role:'obsidian', doc}` or `subscribe {doc, target}`. After an ack failure/timeout the subscription becomes detached until the plugin resubscribes.
- Node `fetch` cannot override the `Host` header, hence the `node:http` request helper in `http-mcp`/`tls-cli` tests.
- Keep tests fast: lease/ack timings use small configured timeouts; sweeps run every second.

### Manual UI verification

```bash
node packages/daemon/dist/cli.js serve --http --port 7900 --data-dir /tmp/exm-dev --config /tmp/exm-dev/config.json
# open http://127.0.0.1:7900/ , sign in with a token from `token create` or the printed bootstrap token
```

Headless check (optional): launch Chromium with `--remote-debugging-port` and a throwaway `--user-data-dir` against `http://127.0.0.1:7900/`, drive it over the DevTools protocol (fill token, wait for canvas, call `diagram` via MCP, screenshot), and confirm no external font/script requests appear in the Network panel. A newer Excalidraw version that changes its font URL will show up here first.

## Export worker details

- The daemon's `ExportPool` forks `worker.js` with `--max-old-space-size=256` and `serialization: 'advanced'`, sends `{type:'render', id, format, scene, options}`, and expects `{type:'result'|'error', id, ...}`. PNG comes back as base64 over IPC and is converted to a Buffer in the daemon.
- Worker resolution order: `export.workerPath` → `EXCALIDRAW_MCP_WORKER` → `packages/export-worker/dist/worker.js` relative to the daemon dist → `src/worker.ts` (run under `tsx`, dev fallback).
- Worker idle lifetime is controlled by `EXCALIDRAW_MCP_WORKER_IDLE_MS` (the pool sets it from `export.idleMs`). Worker fonts directory: `EXCALIDRAW_MCP_WORKER_FONTS` or `../fonts` next to the worker, falling back to `packages/export-worker/fonts`.
- `render-svg.ts` is DOM-free: roughjs `generator()` + `toPaths()`, own dash handling, deterministic seeds. `render-png.ts` uses `@resvg/resvg-js` with `loadSystemFonts: false` and only bundled font files.

## Font metrics

`packages/core/src/font-metrics.generated.json` contains per-font advance widths and metrics measured from the bundled TTFs. Regenerate after changing fonts with `npm run fonts:metrics` (`scripts/gen-font-metrics.mjs`, uses `fontkit`). Text measurement, label wrapping, node sizing and export layout all read this table, so the browser and headless exports agree.

## Presets

Built-ins live in `packages/core/presets/*.json` and are imported statically into `packages/core/src/preset.ts`. Add a built-in by adding the JSON file, importing it and adding it to `BUILTIN_PRESETS`. Validate with `parsePreset` (also run through the core tests). User presets are loaded by the daemon at startup from `presetsDirs`; see [presets.md](presets.md).

## Obsidian plugin

`npm run build` produces `packages/obsidian/dist` containing `main.js`, `manifest.json`, `styles.css`, `versions.json`. Copy that folder to `<vault>/.obsidian/plugins/excalidraw-mcp-sync/` (or install from folder in Obsidian) and enable it. There is no network access at build time; the plugin bundles core codecs and uses Obsidian's `requestUrl` to fetch WS tickets (so TLS trust is the Obsidian/Electron trust store). Edit `packages/obsidian/src/main.ts` and reload the plugin in Obsidian (or use the Hot Reload plugin).

The plugin is intentionally thin: validation, normalization, codecs and protocol parsing all come from `packages/core`; the plugin only translates between Obsidian/Excalidraw APIs and the WS protocol.

## Schema size budget

`npm run schema:size` prints the byte size of the `tools/list` payload and fails if it exceeds 4096 bytes. Keep tool descriptions terse; put details in docs and error messages instead of schemas. Current: 4,089 bytes.

## Conventions

- TypeScript strict; no `any` in exported APIs where avoidable; prefer explicit types at module boundaries.
- Core stays platform-neutral (no Node built-ins) so the same code runs in the browser, the plugin and Node.
- Errors exposed to MCP use `ToolError(code, message, status)` from core; transport-level errors use `RpcError`/HTTP helpers in the daemon. Never include file contents or secrets in error messages.
- No secrets, personal tokens or scratch data in the repository; use temp dirs in tests.
- Keep `git status` clean of build outputs (`dist/` is gitignored; rebuild locally).
