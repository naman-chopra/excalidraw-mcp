# MCP tools

The server exposes exactly five tools. `tools/list` is deliberately tiny (3.9 KB total) so harnesses that inject tool definitions into every prompt stay cheap.

Call them over `POST /mcp` (Streamable HTTP) as JSON-RPC 2.0 `tools/call`:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
  "params": { "name": "diagram", "arguments": { "doc": "auth", "nodes": [{"id":"a","label":"Browser"},{"id":"b","label":"API"}], "edges": [{"from":"a","to":"b"}] } } }
```

Each result is `{ content: [{ type: "text", text: "<compact JSON>" }], isError: false }` (or `isError: true` for tool-level failures; the text is then `{ "error": { "code": "...", "message": "..." } }`). Responses never contain base64 blobs; `scene detail:"full"` is the only way to get raw scene JSON.

## Common arguments

| Arg | Default | Meaning |
|---|---|---|
| `target` | `"browser"` | `browser` → edits `<doc>.excalidraw`; `obsidian` → `<doc>.excalidraw.md`; `both` → keeps both files mirrored. |
| `workspace` | `"default"` | Workspace alias from `config.json`. Unknown aliases are `not_found`; read-only workspaces reject writes with `read_only`. |
| `doc` | `"diagram"` | Workspace-relative document name (e.g. `arch/auth-flow`). A trailing `.excalidraw` / `.excalidraw.md` is accepted and stripped. Must be a safe relative path inside the workspace (no `..`, absolute paths, backslashes, hidden segments, reserved names). |

Every tool accepts an optional `preset` (except `scene`, `export`, `open` where it has no effect). Preset names: `default`, `dark`, `print`, `quangliz`, or any preset from `presetsDirs`. See [presets.md](presets.md).

---

## `diagram`

Create or modify a diagram from nodes and edges.

```json
{
  "doc": "auth-flow",
  "title": "Login flow",
  "preset": "default",
  "layout": "LR",
  "mode": "replace",
  "nodes": [
    { "id": "browser", "label": "Browser", "shape": "round", "tone": "primary" },
    { "id": "api", "label": "API", "shape": "rectangle", "tone": "accent" },
    { "id": "db", "label": "Users DB", "shape": "ellipse", "tone": "success" }
  ],
  "edges": [
    { "from": "browser", "to": "api", "label": "HTTPS" },
    { "from": "api", "to": "db", "kind": "dashed" }
  ]
}
```

| Field | Values | Notes |
|---|---|---|
| `nodes` (required) | array of node specs | `id`, `label` (required), `shape`, `tone`, `group`, `x`, `y`, `w`, `h`, `style`. Nodes without `id` get `n1`, `n2`, … |
| `edges` | array of edge specs | `from`, `to` (must reference node ids), optional `id`, `label`, `kind`, `tone`, `style`. Generated ids are `e1`, `e2`, … |
| `shape` | `box` (default), `round`, `ellipse`, `diamond`, `text`, `panel`, `frame` | `box` is a rectangle, `round` a rounded rectangle, `text` a standalone text node, `panel` a rounded, fillable container (pinned with `x`/`y`/`w`/`h` it makes a background panel — the preset's `shapes.panel` defaults it to a clean solid outline, and any `style` override works), `frame` a true Excalidraw frame (square, unfilled outline with its name above; fill/roundness overrides are ignored with warning `frame:outline-only-use-panel`). |
| `tone` | preset tone (default tone is `neutral` for the built-in presets) | Built-in tones: `neutral`, `primary`, `accent`, `success`, `warn`, `danger`, `info`, `violet`, `muted`; `quangliz` adds `pink`, `lime`, `panel` with matching yctimlin fill/stroke/text colors (see [presets.md](presets.md#quangliz-palette)). Presets can define their own tones; an unknown tone warns `tone:<name>` and falls back to the default tone. |
| `kind` | `arrow` (default), `line`, `dashed`, `dotted`, `bi`, `elbow` | Preset `edge.kinds` can adjust any of these (e.g. `line` drops the arrowhead, `bi` is double-headed). |
| `layout` | `LR` (default from preset), `TB`, `auto` | Deterministic layered layout. `auto` picks the orientation closer to landscape. |
| `mode` | `replace` (default), `append`, `create` | `replace` rebuilds the scene (existing elements are dropped); `append` adds the new subgraph below existing content with the layout applied in a free band; `create` fails with `exists` if the document already has elements. |
| `title` | string | Adds/updates a heading text element at the top (`id: "title"`). |
| `x`, `y` on a node | numbers | Pins the node at those canvas coordinates; the layered layout flows around pinned nodes. |
| `w`, `h` on a node | numbers | Fixed size; otherwise size derives from the measured label + preset padding (minimums from the preset apply). |
| `group` on a node | string | Nodes sharing a group name become an Excalidraw group (moving one moves the group). `patch move` on a grouped node shifts its group members together. |

Edge labels and node labels are bound Excalidraw text (container labels) so they stay inside shapes / on arrows when edited on the canvas. Labels wrap automatically using deterministic font metrics; a node's shape is resized when needed. Arrow labels are plain text with a transparent background by default (exported SVG/PNG draws no box behind them); a preset can opt into a label box with `edge.label.background`. Limits: at most 300 nodes and 600 edges per call; an edge referencing an unknown node fails with `unknown_node`.

Example — a pinned rounded host panel behind other nodes (use `panel`, not `frame`):

```json
{
  "doc": "infra/vision-setup",
  "preset": "quangliz",
  "nodes": [
    { "id": "hostzone", "label": "Host PC", "shape": "panel", "tone": "panel", "x": 20, "y": 120, "w": 1360, "h": 700,
      "style": { "fontSize": 18, "textAlign": "left", "verticalAlign": "top" } },
    { "id": "vision", "label": "Vision", "shape": "round", "tone": "primary", "x": 60, "y": 200, "w": 280, "h": 90 }
  ]
}
```

`tone: "panel"` supplies the `#eff6ff` fill, `#3b82f6` border and `#1d4ed8` label; `tone: "primary"` supplies the `#dbeafe` card with `#2563eb` border and text. Arrows and other connectors stay sketchy black ink.

**Response**

```json
{
  "ws": "default", "doc": "auth-flow", "target": "browser",
  "rev": 1, "etag": "r1-73c1a8e0", "mode": "replace",
  "ids": { "nodes": ["browser", "api", "db"], "edges": ["e1", "e2"], "title": "title" },
  "elements": 12
}
```

`warnings` (when present) is a capped list of terse non-fatal notes: an unknown `shape:<raw>` falls back to a rectangle, an unknown edge `kind:<raw>` falls back to an arrow, and an unknown `tone:<name>` falls back to the preset default tone. Fatal errors use codes like `invalid_input`, `preset_not_found`, `invalid_style`, `duplicate_id`, `unknown_node`, `exists`, `scene_too_large`.

## `patch`

Batch-edit an existing document by element id. Ops are applied in order.

```json
{
  "doc": "auth-flow",
  "ops": [
    { "op": "add", "id": "cache", "label": "Redis", "shape": "ellipse", "tone": "warn", "x": 600, "y": 300 },
    { "op": "connect", "from": "api", "to": "cache", "label": "cache", "kind": "dotted", "id": "ecache" },
    { "op": "update", "id": "cache", "label": "Redis cache", "tone": "info" },
    { "op": "move", "id": "db", "x": 900, "y": 300 },
    { "op": "restyle", "id": "browser", "style": { "strokeWidth": 3, "strokeColor": "#1971c2" } },
    { "op": "remove", "id": "e2" }
  ]
}
```

| Op | Fields | Behavior |
|---|---|---|
| `add` | `label` (required), optional `id`, `shape`, `tone`, `group`, `x`, `y`, `w`, `h`, `style` | Creates a node. If an explicit `id` already exists, the op is idempotent: the existing element is left untouched, a warning `exists:<id>` is recorded, and nothing changes for that op. Without `x`/`y` the node is placed below existing content. |
| `update` | `id` (required), optional `label`, `tone`, `shape`, `group`, `style` | Updates a node in place. Changing `shape` converts the element type while keeping size/style. Changing only `label` updates the bound label text (and re-wraps/resizes the container). |
| `connect` | `from`, `to` (required), optional `id`, `label`, `kind`, `tone`, `style` | Creates a bound arrow/line between two existing box-like nodes (`rectangle`, `ellipse`, `diamond`, `text`, `frame`). If an explicit `id` already exists, a warning `exists:<id>` is recorded and nothing is created. |
| `remove` | `id` or `ids` | Deletes element(s) and cascades: bound labels, and arrows attached to a removed node are removed too. Ids of removed elements are returned in `removed`. |
| `move` | `id`, `x`, `y` | Moves a node to an absolute position, moves its bound label with it, and reroutes attached arrows. If the node is in a group, its group members shift together. |
| `restyle` | `id` or `ids` (array or `"all"`), optional `tone`, `style` | Applies tone/style overrides to one element, several, or every node/edge. |

Unknown ids never throw mid-batch: they produce terse warnings (`no:<id>`, or `opN:bad:<reason>` for malformed ops) and the op is skipped. Explicit `style` objects are validated up front: unknown keys, wrong types, bad colors and out-of-range values fail the whole call with `invalid_style` before anything is written. Supported keys: `strokeColor`, `backgroundColor`, `fillStyle`, `strokeWidth`, `strokeStyle`, `roughness`, `opacity`, `roundness`, `fontFamily`, `fontSize`, `textAlign`, `verticalAlign`, `startArrowhead`, `endArrowhead`, `angle`. An unexpected error inside one op is recorded as `opN:<code>:<message>` and does not abort the remaining ops.

**Response**

```json
{ "ws": "default", "doc": "auth-flow", "target": "browser", "rev": 2, "etag": "r2-0a5d1f2c",
  "applied": 6, "changed": true, "removed": ["e2"], "warnings": ["…"] }
```

`changed: false` means nothing in the scene actually changed (e.g. only idempotent adds or unknown ids); the revision is not bumped and the file is not rewritten.

## `scene`

Inspect a document without loading the full scene into context.

```json
{ "doc": "auth-flow", "detail": "summary", "limit": 30 }
```

| Field | Values | Output |
|---|---|---|
| `detail` | `summary` (default) | `nodeCount`, `edgeCount`, `otherCount`, optional `title`, optional `bounds: [x,y,w,h]`, `nodes: [{id,label,shape,g?}]`, `edges: [{id,from?,to?,label?}]`, and `more: {nodes?, edges?}` when lists are truncated. |
| | `ids` | Counts + flat `ids` array (nodes, edges, other elements). |
| | `full` | Counts + the raw serialized Excalidraw scene (`scene` object) for debugging. |

`limit` (1–1000, default 30) caps the nodes/edges/ids lists. The response always includes `ws`, `doc`, `target`, `rev`, `etag` and `published` (whether a canonical file exists on disk). `scene` requires only `read` scope.

## `export`

Write an export artifact inside the workspace and return metadata only.

```json
{ "doc": "auth-flow", "format": "png", "scale": 2, "padding": 24, "path": "exports/auth-flow.png" }
```

| Field | Values | Notes |
|---|---|---|
| `format` (required) | `md`, `svg`, `png` | `md` writes `.excalidraw.md` (compressed-json Drawing block); `svg`/`png` render the scene headlessly in the export worker. |
| `path` | workspace-relative path | Default `exports/<doc>.<format>`. Must end with `.<format>`, pass the workspace jail, and stay within workspace quota. |
| `scale` | number 1–4 (PNG only) | Default 2. Clamped to `export.scaleMax`; the effective scale may be reduced further for the pixel/memory cap. |
| `padding` | number 0–200 px | Default 24. |

**Response** (metadata only — never the file bytes):

```json
{ "ws": "default", "doc": "auth-flow", "target": "browser", "format": "png",
  "path": "exports/auth-flow.png", "bytes": 48213, "width": 1480, "height": 620,
  "rev": 1, "etag": "r1-73c1a8e0", "warnings": ["scale-clamped:6->4"] }
```

Possible warnings: `unsupported-element:<type>`, `unsupported-shape:<type>`, `image-missing-file:<id>`, `scale-clamped:<asked>-><used>`, `scale-reduced-for-limits:<asked>-><used>`. `export` requires `write` scope (it writes files) and a writable workspace. SVG is deterministic and self-contained when `export.embedFonts` is true.

## `open`

Get a live link / ask Obsidian to open the drawing.

```json
{ "doc": "auth-flow", "target": "both" }
```

| `target` | Result |
|---|---|
| `browser` | Returns `url` (`https://HOST:PORT/#ws=<ws>&doc=<doc>&target=browser`), `rev`, `etag`. If the doc doesn't exist and the token has `write`, an empty drawing is created so the canvas has something to open (`created: true`). |
| `obsidian` | Asks a connected plugin subscribed to this workspace (and matching vault/folder, if configured) to open or create the note in an Excalidraw leaf. Returns `obsidian: { opened: true }` on confirmation. |
| `both` | Browser URL plus the Obsidian open request. |

If no plugin is connected: `obsidian: { opened: false, reason: "no-plugin" }` with a `hint`. If the plugin didn't confirm within `min(3000 ms, sync.pluginAckTimeoutMs)` or refused: `opened: false` with a reason (e.g. `timeout`, `not-found`) and a hint; the note path remains valid inside the workspace. `open` needs only `read` scope, but creating a missing drawing requires `write` on a writable workspace.

## Errors

Tool-level errors appear in the JSON text payload as `{ "error": { "code", "message" } }` with `isError: true`. Common codes:

| Code | Meaning |
|---|---|
| `invalid_input` | Missing/ill-formed arguments, unsafe doc/export paths, bad limits. |
| `invalid_style` | Explicit style override had an invalid value; nothing was written. |
| `preset_not_found` | Preset name not found (message lists available names). |
| `unknown_node` / `duplicate_id` | An edge references a node that doesn't exist / two elements would share an id. |
| `not_found` | Unknown workspace alias, document or artifact path. |
| `forbidden` | Token lacks the required scope. |
| `read_only` | Workspace is configured read-only. |
| `invalid_scene` | An existing file could not be parsed as a scene or `.excalidraw.md`. |
| `scene_too_large` | Scene exceeds `limits.maxSceneBytes` or `limits.maxElements`. |
| `exists` | `diagram mode:"create"` on a non-empty document. |
| `aborted` | Client disconnected / cancelled the request (returned as JSON-RPC error `-32800`). |
| `export_failed` / `export_timeout` / `export_unavailable` | Worker error, timeout or missing worker bundle. |
| `quota_exceeded` | Workspace byte quota or `maxDocs` document limit reached. |
| `write_failed` | Atomic write to disk failed (permissions, disk full). |

Transport-level errors (bad session, missing token, bad Host/Origin) are standard HTTP statuses (`400`, `401`, `403`, `404`, `413`, `415`, `429`) with `{ "error": { "code", "message" } }` bodies; JSON-RPC protocol errors (`-32600`, `-32601`, `-32602`, `-32700`, `-32800`) come back as JSON-RPC `error` objects. Unknown tool names, missing `params.name` and non-object `arguments` are JSON-RPC `-32602`.
