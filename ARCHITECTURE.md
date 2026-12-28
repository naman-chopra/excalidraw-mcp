# Architecture

excalidraw-mcp is an npm-workspaces monorepo. Everything is TypeScript; there are no native addons beyond the prebuilt `@resvg/resvg-js` used by the export worker, and no browser automation anywhere.

```
                    ┌────────────────────────────────────────────────────────────┐
  MCP harnesses ───►│  daemon  (one process, Node ≥ 20)                          │
  (HTTP / stdio     │                                                            │
   bridge)          │  /mcp      Streamable HTTP MCP (JSON-RPC, own transport)   │
                    │  /ws       WebSocket hub (browser canvas + Obsidian plugin)│
  browser canvas ──►│  /api/*    tickets, me, workspaces, docs                   │
  (Excalidraw SPA)  │  /         static browser UI (self-hosted, strict CSP)     │
                    │  /healthz                                                  │
  Obsidian plugin ─►│                                                            │
                    │  ┌──────────────┐   ┌───────────────┐   ┌───────────────┐  │
                    │  │ DocManager   │   │ WorkspaceMgr  │   │ ExportPool    │  │
                    │  │ per-doc      │   │ roots, jail,  │   │ lazy fork(1)  │  │
                    │  │ sessions,    │   │ quotas, atomic│   │ ──► worker    │  │
                    │  │ locks, revs, │   │ writes, backup│   │  SVG / PNG    │  │
                    │  │ leases       │   │ ring, listing │   │ (roughjs/resvg│  │
                    │  └──────┬───────┘   └───────┬───────┘   └───────┬───────┘  │
                    │         └───────────┬───────┘                   │          │
                    │             packages/core (pure TS, browser-safe)          │
                    └────────────────────────────────────────────────────────────┘
                        .excalidraw / .excalidraw.md files = canonical source of truth
```

## Packages

| Package | Runtime | Responsibility |
|---|---|---|
| `packages/core` | browser + Node (no `node:fs`/`Buffer`) | Scene model & normalization, deterministic IDs/seeds, text measurement, presets, style resolution, layered layout, `buildDiagram`, `applyPatch` (semantic + raw/geometry/cleanup ops), scene query/filter, describe, layout diagnostics, export scoping/merge helpers, dark-mode color transform, Mermaid flowchart parser, summaries, `.excalidraw`/`.excalidraw.md` codecs, WS protocol frames, MCP tool schema. |
| `packages/daemon` | Node | HTTP(S) + WS server, MCP Streamable HTTP transport, sessions, auth (scrypt token store), workspaces & path jail, document manager (revisions, locks, atomic writes, plugin apply handshake, live selection/viewport requests), snapshot store, scene import decoders (JSON/Markdown/PNG embedded scene), PNG scene embedding, export pool, CLI (`serve|init|cert|token|workspace|doctor|stdio`). |
| `packages/export-worker` | forked Node worker | Pure TS scene → SVG renderer (roughjs paths, bundled fonts) and SVG → PNG via resvg; bundled TTFs; idle-exits. |
| `packages/browser` | browser SPA | Live Excalidraw canvas (`@excalidraw/excalidraw` 0.18.1 + React 18), login, workspace/doc picker, WS sync, lease UI. Built by esbuild; fonts and locales self-hosted. |
| `packages/obsidian` | Obsidian plugin (CJS) | Thin outbound-WS client: subscribes to the active drawing, applies server `apply` messages via Excalidraw API/automate and acknowledges, sends local edits, reacts to leases/conflicts. |

`packages/core` is the single source of truth for what a scene means: every path (MCP tools, WS updates from browser/plugin, files loaded from disk, exports) runs through `normalizeScene`, `enforceSceneLimits` and the codecs in core. Unknown top-level keys, element properties and `customData` survive normalization, serialization and edits.

## Request path

1. **Transport**: `http.ts` terminates TLS (`https.createServer`, `minVersion: 'TLSv1.2'`) or plain HTTP only when `allowHttp` is set on a loopback bind. Every request passes Host validation and security headers; requests with an `Origin` are canonicalized as `scheme://host` (including non-HTTP schemes such as Obsidian's `app://obsidian.md`, allowed by default) and must match the own origin or `allowedOrigins`. No wildcard CORS.
2. **Auth**: `Authorization: Bearer exm_<id>_<secret>` (or `?token=` for clients that cannot set headers, e.g. EventSource). Tokens are verified against salted scrypt hashes (`N=16384,r=8,p=1`) with `timingSafeEqual`, cached in memory for 5 minutes by SHA-256 of the token. Scopes (`read`, `write`, `admin`) and workspace aliases are checked per request.
3. **MCP**: `/mcp` implements the Streamable HTTP subset directly (no SDK): `initialize` creates a per-session record and returns `Mcp-Session-Id`; JSON responses by default, SSE only when the client does not accept JSON; notifications return `202`; `DELETE` ends a session owned by the same token; unknown session → `404` (client re-initializes); missing/foreign session → `400`/`403`. `tools/call` returns the compact JSON payload as text content; tool failures are JSON payloads `{error:{code,message}}` with `isError: true`; unknown tools are JSON-RPC `-32602`.
4. **Tools**: `tools.ts` maps the five tools onto `WorkspaceManager`, `DocManager`, `SnapshotStore` and `ExportPool`. `diagram` also parses optional `mermaid` flowcharts; `patch` orchestrates daemon-side `snapshot` and `import` ops between core patch segments; `scene` adds `elements`/`describe`/`layout`/`selection`; `export` handles scoping/dark/PNG metadata/JSON/Markdown options; `open` can request a live client viewport. Every tool validates args against a small shared schema and deeper rules, and returns compact JSON (no base64, no scene dumps unless `scene detail:"full"`).

## Canonical files and revisions

- Workspace aliases (`workspaces.<alias>` in config) map to root directories with `readOnly`, `quotaBytes`, `maxDocs`. All doc names are workspace-relative POSIX paths; normalization rejects absolute paths, `..`, backslashes, empty path segments, hidden segments, Windows-reserved names and trailing dots/spaces; every resolved path is checked with `realpath` to stay inside the root (including symlink targets). Export artifacts follow the same jail.
- Targets choose the canonical files: `browser` → `<doc>.excalidraw` JSON; `obsidian` → `<doc>.excalidraw.md`; `both` → a pair, mirrored on every write. Loading auto-detects either format (`parseAnyScene`).
- Each document session is keyed by `${workspace}:${doc}:${kind}` (`json` or `note`), holds the canonical scene, a monotonic `rev` and an `etag` (`r<rev>-<hash8>`, FNV-1a of the stable-serialized elements). A non-existent doc starts at `rev 0`; files on disk start at `rev 1` and reload when their stat fingerprint changes (external edits by the user or another tool are picked up before the next read/write and broadcast to live clients as `state` with reason `external`).
- **Atomic writes**: serialize → write temp file in the same directory → `fsync` → `rename` over target; the previous file is copied to `.backups/` (ring, capped). Readers never see a partial drawing.
- **Titles** are regular text elements with id `title` and `customData['excalidraw-mcp'].role = 'title'`; node labels are bound text elements with 8-character block ids (so Obsidian block references resolve); arrows are bound to their endpoints so moving a node reroutes them.
- **Snapshots** are workspace-scoped named restore points under `<dataDir>/snapshots/<workspace>/<name>.json`, independent of doc revisions; `patch` save/restore/list/delete them. **Import** decodes workspace `.excalidraw`/`.json`/`.excalidraw.md` or embedded-scene `.png` files (or inline objects/data URLs) with trailing-symlink/traversal jail and 16 MiB cap; merge remaps colliding element/file/group ids and references.

## Scene generation

- **Presets** are versioned JSON data (`schema: 1`). Four built-ins (`default`, `dark`, `print`, `quangliz`) ship embedded in core; `presetsDirs` adds or overrides presets by name. Presets author final rendered colors so text, fills and strokes look consistent on the canvas and in exports; every preset keeps `appState.theme: 'light'` and stores its canvas background as the view background color.
- **Styles** resolve from: preset shape/edge defaults → named tone (fill, stroke, text) → per-element `style` overrides. `sanitizeStyle` validates and clamps explicit style values; malformed explicit style is a hard `invalid_style` error, not a silent drop.
- **Layout** (`core/layout.ts`) is a deterministic layered layout: cycle-safe longest-path ranking (iterative DFS), a few barycenter sweeps to reduce crossings, centered columns; directions `LR`, `TB`, or `auto` (pick the orientation that keeps the wider aspect closer to landscape). Pinned nodes (`x`+`y`) keep their coordinates and other nodes flow around them. Same input (nodes, edges, preset, timestamp) always produces byte-identical output: ids are deterministic (`n1..`, `e1..`, block-id labels), seeds and `versionNonce` derived from ids via FNV-1a.
- **Text measurement** uses a deterministic advance-width table generated from the bundled TTFs (`core/font-metrics.generated.json` via `scripts/gen-font-metrics.mjs`), so label boxes, wrapping and node sizes are identical in Node, browser and worker. Font family mapping: 1 Virgil, 2/6/7/9 Liberation Sans (Helvetica, Nunito, Lilita One, Liberation Sans), 5 Excalifont (default), 8 Cascadia Code.

## Live sync and conflicts

WebSockets are separate from MCP (`/ws`). Auth: single-use ticket from `POST /api/ws-ticket` (or a bearer header). A first `hello` frame registers the client (`{v:1, role:'browser'|'obsidian', ws, doc?, target?, vault?, folder?, clientId?}`) and gets `hello-ok`; errors and limits (max clients, message bytes, hello timeout, frame flood) close with explicit codes.

- **Browser**: subscribes to a doc and receives the current `state`. Local edits are sent as `update {seq, baseRev, scene}`. The server serializes per-doc work with an async mutex, checks the writer lease and `baseRev`, applies/normalizes, bumps `rev`, writes canonical files, and broadcasts `state` to every subscriber including the sender; the sender gets an `ack` with the new `rev`/`etag`, or a `conflict` carrying the current scene when its base revision is stale, or `busy` when another client holds the lease. `update` may set `force: true` to override a stale base or lease explicitly. Never a silent last-write-wins.
- **Writer lease**: one client at a time may hold a soft lease (`lease {ttlMs}` → broadcast `lease {holder, until}`; `release`; expiry sweep; disconnect releases). Leases are advisory-to-clients and enforced by the server for non-forced updates, with `leaseGraceMs` grace before takeover. Browsers show the lease state; a second writer can wait or take over explicitly.
- **Obsidian plugin**: a thin client. When a plugin subscriber is active for a note doc, the daemon sends `apply {rev, scene}` instead of writing the file directly. The plugin applies it to the open Excalidraw view (or writes the note through the Vault API), reads back, and replies `ack`. On `ack` the daemon records the plugin as the primary writer and adopts the fingerprint. On negative `ack`, timeout (`sync.pluginAckTimeoutMs`), or disconnect, the daemon atomically writes the `.excalidraw.md` itself (direct write) and marks the subscription detached; detached plugins are skipped until they resubscribe (`hello`/`subscribe`). Plugin-originated edits: the plugin writes its own file, then sends `update`; the daemon adopts the fingerprint, bumps the revision and broadcasts to browser clients and other plugin subscribers.
- **External edits**: before serving a read/write/subscribe, `DocManager.ensureFresh` compares disk stat fingerprints; a changed file is reloaded, revisions advance and `state` is broadcast with reason `external`, so browser and plugin converge. `sync` resends the current state without touching disk.
- **Open**: `open` with `obsidian`/`both` sends `open {reqId, path}` to matching plugin subscribers (by workspace and optional vault/folder); the plugin resolves the vault file idempotently (waiting for Obsidian's vault cache to index externally-created notes), reuses/focuses an existing Excalidraw leaf for the note or opens a new leaf with `setViewState({type:'excalidraw', state:{file}, active:true})` (falling back to `openFile` when the Excalidraw plugin is absent/fails), subscribes the opened doc if needed, and answers `open-result`. The daemon waits up to `sync.openTimeoutMs` (default 10 s, capped at 15 s) for cold view loading rather than the short plugin ack timeout. If no plugin is connected or it does not answer, the tool returns `obsidian.opened=false` with a hint and the valid note path.
- **Selection & viewport**: browser and Obsidian clients report selected element ids with `selection {ids}` (polled while connected); `scene detail:"selection"` reads the latest per-subscriber selection. `open` with `view {fit?, ids?, zoom?, scrollX?, scrollY?}` sends `viewport {reqId, view}` to matching live subscribers, which apply it through the Excalidraw API and reply `viewport-result {reqId, ok, error?}`; the tool waits up to 700 ms and reports per-client results, or `reason:"no-live-client"` / timeouts explicitly.

Protocol frames are defined and parsed in `packages/core/src/ws-protocol.ts` (v1, forward-compatible: unknown fields preserved, invalid frames rejected).

## Export pipeline

- `ExportPool` (daemon) forks `packages/export-worker/dist/worker.js` **only on the first export**, with `--max-old-space-size=256` and `serialization: 'advanced'`. One job at a time; additional requests queue. Each job has a timeout (`export.timeoutMs`, default 20 s); on timeout or client abort the child is killed and the next job respawns a fresh worker. The worker exits after `export.idleMs` (default 45 s) of idleness; `ExportPool` also disposes it on shutdown. Discovery: `export.workerPath` → `EXCALIDRAW_MCP_WORKER` → bundled sibling → `src/worker.ts` fallback under `tsx` for development.
- **SVG** (`render-svg.ts`): deterministic pure-TS renderer. Computes bounds with padding (or uses a `clip` rectangle for frame exports), clamps to `maxDimension`, emits background and elements in order using roughjs `generator()` + `toPaths()` (no DOM), manual stroke dashes, deterministic seeds. Supports rectangles, rounded shapes, ellipses, diamonds, triangles, lines/arrows (straight, elbow, rough curved paths via `generator.curve`, arrowhead types), freedraw, text (with wrapping; plain labels have no background box, an explicit text `backgroundColor` is drawn as a box; bound arrow/line labels mask a padded gap into the arrow group so the shaft/arrowheads never draw through the label, while label text renders on top; known rich-text tags/`<br>` and basic LaTeX are cleaned to readable text for rendering while raw source stays in scenes), frames (outline + name; frame children clipped with per-frame `<clipPath>`, viewport clip for frame export), and embedded images from scene files (crop rectangles map natural pixels to element bounds with clipPath). Embeddable/iframe/magicframe render as dashed placeholder boxes with warnings `unsupported-element:<type>`; other unknown types are skipped with the same warning. `dark` applies a deterministic Excalidraw-like color transform. Non-Latin text adds system-font fallback families and warning `nondeterministic:system-fonts` unless `systemFonts:false` disables fallback (`font-fallback:disabled`). With `embedFonts` (default) it inlines the bundled TTFs as base64 `@font-face` rules so the SVG is self-contained; without, it is a small text-only SVG.
- **PNG** (`render-png.ts`): renders the SVG then rasterizes via `@resvg/resvg-js`. Latin-only scenes load only bundled fonts (`loadSystemFonts: false`, default family Excalifont) for byte-deterministic output; non-Latin scenes (or `systemFonts:true`) enable `loadSystemFonts: true` with the explicit non-determinism warning, and `systemFonts:false` keeps it disabled. Scale is clamped to `export.scaleMax` and dimensions/pixel budgets (`maxDimension`, 32 MP cap) with `scale-clamped:*` / `scale-reduced-for-limits:*` warnings. No Chromium, no Playwright.
- `export format:"md"` doesn't touch the worker: it serializes the scene with `wrapSceneAsObsidianMd` (compressed-json by default; `compressed:false` emits plain `json`). `export format:"json"` serializes a standard `.json` Excalidraw scene. `export` supports `ids`/`frameId` scoping (frame exports clip the viewport), `dark`, and PNG `embedScene`: daemon adds an Excalidraw `tEXt` chunk (`application/vnd.excalidraw+json`, zlib-compressed bstring envelope) via `png-scene.ts`; `patch import` reads it back (and parses `.excalidraw`, `.json`, `.excalidraw.md`, inline data) with merge/replace modes. All responses stay metadata-only.

## Browser UI

`packages/browser` is a React SPA built by esbuild (`format: 'esm'`, code splitting). `window.EXCALIDRAW_ASSET_PATH = '/'` makes Excalidraw load fonts from the daemon-served `dist/fonts` and locales from `dist/locales`; a build-time plugin rewrites Excalidraw's `esm.sh` font fallback to the local origin so the UI is fully offline and satisfiable by the CSP (`script-src 'self'`, `font-src 'self' data:`, `connect-src 'self' ws: wss:`). The SPA stores the token in sessionStorage by default (optionally localStorage), reads workspace/doc/target from the URL hash for `open` links, lists docs via `/api/docs`, renders the real Excalidraw editor, and speaks the WS protocol (debounced updates, sequence numbers, conflict resolution UI, lease pill, read-only mode for read tokens).

## Obsidian adapter

`packages/obsidian` builds to a standard Obsidian plugin (`main.js` CJS + `manifest.json` + `styles.css` + `versions.json`) with no import-time side effects. Settings: server URL, token, workspace, optional vault folder, auto-connect. On the active `.excalidraw.md` drawing it fetches a WS ticket, connects, sends `hello {role:'obsidian', ws, doc, vault, folder}`, and syncs per the protocol above. Applying scenes uses `ExcalidrawAutomate`/the active Excalidraw view API when the note is open in an Excalidraw leaf (preserving view state where possible), otherwise writes the note via the Vault API; a read-back confirms the write before `ack`. Local vault `modify` events are debounced and converted into `update` frames unless they were caused by the plugin's own apply/write.

## Failure modes and resource bounds

| Concern | Behavior |
|---|---|
| Daemon crashed mid-write | atomic temp+rename means the old file is intact; renames leave no partial scene. |
| Plugin wedged/unresponsive | ack timeout → detach → direct atomic write; plugin is retried only after resubscribe. |
| Stale browser tab | `update` with old `baseRev` → `conflict` with current scene; explicit `force` or reload. |
| Huge scene / hostile input | body/scene byte limits, element caps, WS frame limits, flooding close codes, hello timeout. |
| Export runaway | worker heap cap 256 MB, job timeout kill, scale/pixel clamps, concurrency 1. |
| Idle memory | worker exits after 45 s idle; daemon holds only open doc sessions (LRU 128, 30 min TTL). |
| External file edit | stat fingerprint reload before next access + `state(external)` broadcast. |
| Bad TLS config | startup refuses plain HTTP on non-loopback, missing cert files, invalid ports; `doctor` explains. |

## Non-goals

- Multi-user accounts, OAuth, or internet-facing exposure without a reverse proxy/VPN; this is a personal/team-local tool protected by bearer tokens and network placement.
- Editing arbitrary paths outside configured workspaces.
- Pixel-perfect Excalidraw canvas parity for exotic element features in headless export (e.g. embeddables, LaTeX is rendered as plain text); unsupported elements produce warnings rather than failures.
- Real-time CRDT merging: sync is revision-based with explicit conflicts and an optional writer lease.
