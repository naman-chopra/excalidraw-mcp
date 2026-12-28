# MCP tools

The server exposes exactly five tools: `diagram`, `patch`, `scene`, `export`, `open`. `tools/list` is deliberately tiny (4,089 bytes) so harnesses that inject tool definitions into every prompt stay cheap; details and examples live here instead of in the schema.

Call them over `POST /mcp` (Streamable HTTP) as JSON-RPC 2.0 `tools/call`:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
  "params": { "name": "diagram", "arguments": { "doc": "auth", "nodes": [{"id":"a","label":"Browser"},{"id":"b","label":"API"}], "edges": [{"from":"a","to":"b"}] } } }
```

Each result is `{ content: [{ type: "text", text: "<compact JSON>" }], isError: false }` (or `isError: true` for tool-level failures; the text is then `{ "error": { "code": "...", "message": "..." } }`). Responses never contain base64/image blobs; `scene detail:"full"` is the only way to get raw scene JSON, and exports write files into the workspace and return metadata only.

## Common arguments

| Arg | Default | Meaning |
|---|---|---|
| `target` | `"browser"` | `browser` → edits `<doc>.excalidraw`; `obsidian` → `<doc>.excalidraw.md`; `both` → keeps both files mirrored. |
| `workspace` | `"default"` | Workspace alias from `config.json`. Unknown aliases are `not_found`; read-only workspaces reject writes with `read_only`. |
| `doc` | `"diagram"` | Workspace-relative document name (e.g. `arch/auth-flow`). A trailing `.excalidraw` / `.excalidraw.md` is accepted and stripped. Must be a safe relative path inside the workspace (no `..`, absolute paths, backslashes, hidden segments, reserved names). |

`diagram` and `patch` accept an optional `preset` (`default`, `dark`, `print`, `quangliz`, or any preset from `presetsDirs`; see [presets.md](presets.md)).

## Design guide (no extra tool)

To keep five tools under 4 KB, the tool descriptions stay compact; this guide is the canonical checklist for producing clean diagrams:

- Prefer `diagram` for new graphs: it auto-lays out flows deterministically. Use `patch` for iterative edits, geometry cleanup (`align`, `distribute`, `restack`, `w/h` resize) and low-level authoring (`raw`).
- Give every node a short label and stable `id` when later ops need to reference it. Use `shape:"panel"` for a rounded fillable background/host panel; `shape:"frame"` is an outline-only Excalidraw frame. Use `tone` from the preset palette rather than ad-hoc colors unless you need an override.
- Use `edge` anchors (`left|right|top|bottom|center`) and `route` (`straight|curved|elbow`) or `waypoints` to avoid arrows crossing unrelated shapes. Run `scene detail:"layout"` after large edits: it reports `shape_overlap`, `text_overflow`, `arrow_intersects_shape`, and `disconnected_arrow` with hints.
- Before destructive edits (`clear`, bulk `import mode:"replace"`), save a named snapshot (`patch` `snapshot`). Use `scene detail:"describe"` or `detail:"elements"` filters to find ids before patching large imported scenes.
- For exports, check `warnings` in the response. `embedScene:true` (PNG) makes an editable PNG whose scene can be re-imported; `frameId` exports a single frame with clipping; non-Latin text uses system-font fallback with a non-determinism warning unless `systemFonts:false`.

---

## `diagram`

Create or modify a diagram from nodes and edges, or from a Mermaid flowchart.

```json
{
  "doc": "auth-flow",
  "title": "Login flow",
  "preset": "default",
  "layout": "LR",
  "mode": "replace",
  "nodes": [
    { "id": "browser", "label": "Browser", "shape": "round", "tone": "primary" },
    { "id": "api", "label": "API", "shape": "box", "tone": "accent" },
    { "id": "db", "label": "Users DB", "shape": "ellipse", "tone": "success" }
  ],
  "edges": [
    { "from": "browser", "to": "api", "label": "HTTPS" },
    { "from": "api", "to": "db", "kind": "dashed", "route": "curved", "startAnchor": "right", "endAnchor": "left" }
  ]
}
```

Mermaid input (flowchart/graph subset; `nodes` may be omitted):

```json
{ "doc": "flow", "mermaid": "flowchart LR\n  A[Start] --> B{Check?}\n  B -->|yes| C(Run)\n  B -- no --> D((Done))" }
```

| Field | Values | Notes |
|---|---|---|
| `nodes` | array of node specs | Required unless `mermaid` is set. `id`, `label` (required), `shape`, `tone`, `group`, `x`, `y`, `w`, `h`, `style`. Nodes without `id` get `n1`, `n2`, … |
| `edges` | array of edge specs | `from`, `to` (must reference node ids), optional `id`, `label`, `kind`, `tone`, `style`, `route`, `startAnchor`, `endAnchor`, `waypoints`. Generated ids are `e1`, `e2`, … |
| `mermaid` | string (≤200k chars) | Deterministic dependency-free parser for Mermaid `flowchart`/`graph` with directions `TD|TB|BT|LR|RL`: node shapes `[]`, `()`, `([])`, `{}`, `(())`, quoted labels, `-->`, `---`, `-.->`, `==>`, edge labels (`-->|yes|`, `-- no -->`), chains and `A & B --> C`. `subgraph`, `style`, `classDef`/`class`, `linkStyle`, `click` are ignored with warnings `mermaid-ignored:subgraph` / `mermaid-ignored:style`. Explicit `nodes`/`edges`, if supplied, are appended. Unsupported diagram families (e.g. `sequenceDiagram`) fail with `unsupported_mermaid`; malformed/no-node sources fail with `invalid_mermaid`. Never fakes success. |
| `shape` | `box` (default), `round`, `ellipse`, `diamond`, `triangle`, `text`, `panel`, `frame` | `box` is a rectangle, `round` a rounded rectangle, `text` a standalone text node, `panel` a rounded, fillable container (pinned with `x`/`y`/`w`/`h` it makes a background panel — the preset's `shapes.panel` defaults it to a clean solid outline, and any `style` override works), `frame` a true Excalidraw frame (square, unfilled outline with its name above; fill/roundness overrides are ignored with warning `frame:outline-only-use-panel`). |
| `tone` | preset tone (default tone is `neutral` for built-in presets) | Built-in tones: `neutral`, `primary`, `accent`, `success`, `warn`, `danger`, `info`, `violet`, `muted`; `quangliz` adds `pink`, `lime`, `panel` and maps its fills to the pastel palette in [presets.md](presets.md#quangliz-palette). Unknown tones warn `tone:<name>` and fall back to default. |
| `kind` | `arrow` (default), `line`, `dashed`, `dotted`, `bi`, `elbow`, `curved` | Preset `edge.kinds` can adjust any of these. `curved` creates a smooth rough curve (points include a control point); `elbow` creates an orthogonal route. |
| `route` | `straight`, `curved`, `elbow` | Overrides the path shape per edge (alias `lineType` accepted on connect). `curved`/`elbow` combinations resolve to the explicit route. |
| `startAnchor` / `endAnchor` | `auto` (default), `left`, `right`, `top`, `bottom`, `center` | Explicit attachment side on the source/target box (stored as Excalidraw binding `fixedPoint`). Unknown anchors warn `startAnchor:<raw>` / `endAnchor:<raw>` and fall back to auto. |
| `waypoints` | array of `[x, y]` or `{x, y}` | Absolute canvas-coordinate intermediate points; route runs from start anchor through waypoints to end anchor. Waypoints disable default roundness unless style explicitly sets it. |
| `layout` | `LR` (default from preset), `TB`, `auto` | Deterministic layered layout. `auto` picks the orientation closer to landscape. With `mermaid`, defaults to the parsed Mermaid direction. |
| `mode` | `replace` (default), `append`, `create` | `replace` rebuilds the scene (existing elements dropped); `append` adds a subgraph beside/below existing content; `create` fails with `exists` if the document already has elements. |
| `title` | string | Adds/updates a heading text element at the top (`id: "title"`). |
| `x`, `y` on a node | numbers | Pins the node at canvas coordinates; layered layout flows around pinned nodes. |
| `w`, `h` on a node | numbers | Fixed size; otherwise derived from measured label + preset padding. |
| `group` on a node | string | Nodes sharing a group name become an Excalidraw group (moving one moves the group). |

Edge labels and node labels are bound Excalidraw text (container labels). Labels wrap with deterministic font metrics; arrow labels are plain text with a transparent background by default; presets may set `edge.label.background`. Limits: 300 nodes and 600 edges per call.

**Response**

```json
{
  "ws": "default", "doc": "auth-flow", "target": "browser",
  "rev": 1, "etag": "r1-73c1a8e0", "mode": "replace",
  "ids": { "nodes": ["browser", "api", "db"], "edges": ["e1", "e2"], "title": "title" },
  "elements": 12
}
```

`warnings` (when present) is a capped list of terse non-fatal notes (unknown shape/kind/tone, Mermaid ignored directives). Fatal errors use `invalid_input`, `invalid_mermaid`, `unsupported_mermaid`, `preset_not_found`, `invalid_style`, `duplicate_id`, `unknown_node`, `exists`, `scene_too_large`.

## `patch`

Batch-edit an existing document by element id or arbitrary element data. Ops run in order and are split into core segments around daemon-side `snapshot` and `import` ops.

```json
{
  "doc": "auth-flow",
  "ops": [
    { "op": "add", "id": "cache", "label": "Redis", "shape": "ellipse", "tone": "warn", "x": 600, "y": 300 },
    { "op": "connect", "from": "api", "to": "cache", "label": "cache", "kind": "dotted", "route": "curved", "id": "ecache" },
    { "op": "update", "id": "cache", "label": "Redis cache", "w": 180, "h": 80, "props": { "strokeStyle": "dashed" } },
    { "op": "move", "id": "db", "x": 900, "y": 300 },
    { "op": "restyle", "id": "browser", "style": { "strokeWidth": 3, "strokeColor": "#1971c2" } },
    { "op": "align", "ids": ["api", "cache"], "alignment": "middle" },
    { "op": "snapshot", "action": "save", "name": "before-cleanup" },
    { "op": "remove", "id": "e2" }
  ]
}
```

### Semantic ops

| Op | Fields | Behavior |
|---|---|---|
| `add` | `label` (required), optional `id`, `shape`, `tone`, `group`, `x`, `y`, `w`, `h`, `style`, `customData`, `locked`, `frameId` | Creates a node. Explicit existing `id` is idempotent: warning `exists:<id>`, nothing changes. Without `x`/`y` placed below existing content. |
| `update` | `id` (required); optional `label`, `tone`, `shape`, `group`, `style`, `w`, `h`, `x`, `y`, `locked`, `customData`, `frameId`, `containerId`, `props`, `points`, `elbowed`, `startBinding`, `endBinding`, `route`, `startAnchor`, `endAnchor`, `waypoints` | Updates in place. `w`/`h` resize (1–5000, linear points scale); resized containers recenter bound labels and reroute attached arrows. `x`/`y` move (`move` semantics incl. group/frame children/bound labels and arrow reroute). `shape` converts rectangle/ellipse/diamond/triangle preserving size/style. `label` on text updates `text`/`rawText`/`originalText` and re-measures; on shapes/arrows updates/creates/removes bound labels. `locked` boolean; `customData` JSON object or null; `frameId`/`containerId` string or null; `props` arbitrary JSON properties (style keys validated, `id` ignored, unknown props preserved); `points` for arrow/line/freedraw; `startBinding`/`endBinding` binding objects or null; `elbowed` boolean; route fields as in `connect` (requires bound arrow/line, otherwise warning). |
| `connect` | `from`, `to` (required); optional `id`, `label`, `kind`, `tone`, `style`, `route`, `startAnchor`, `endAnchor`, `waypoints` | Creates a bound arrow/line between existing box-like nodes (`rectangle`, `ellipse`, `diamond`, `triangle`, `text`, `frame`, `image`, `embeddable`, `iframe`, `magicframe`). Existing explicit `id` warns `exists:<id>`. |
| `remove` | `id` or `ids` | Deletes element(s) and cascades: bound labels and arrows attached to removed nodes. Removed ids returned in `removed` (capped). |
| `move` | `id`, `x`, `y` | Moves to absolute coordinates, moves bound labels/group members/frame children, reroutes attached arrows. |
| `restyle` | `id` or `ids` (array or `"all"`), optional `tone`, `style` | Applies tone/style overrides to one element, several, or every active element. |

### Raw element authoring/editing

| Op | Fields | Behavior |
|---|---|---|
| `raw` | `elements` (array, ≤500) or `element`; optional `files` map or `file` object | Creates or upserts arbitrary Excalidraw elements. Each element requires `type` (any valid type e.g. `freedraw`, `image`, `embeddable`, `iframe`, `magicframe`, `triangle`, `selection`); optional `id` (generated `r1…` if omitted), `x`, `y`, `width`/`height` (or `w`/`h` aliases), styles, `angle`, `roundness`, `locked`, `customData`, `link`, `groupIds`, `frameId`, `containerId`, `boundElements`, `startBinding`, `endBinding`, `startArrowhead`, `endArrowhead`, `elbowed`, `points`, `elbowed` and any unknown properties (preserved verbatim). Existing `id` performs a partial upsert preserving omitted fields/unknown props. Type-specific fields: `text`/`rawText`/`originalText`/`fontSize`/`fontFamily`/`lineHeight`/`autoResize` for text; `name` for frame; `fileId`/`status`/`scale`/`crop` for image; `pressures`/`simulatePressure`/`lastCommittedPoint` for freedraw. Files accept `{dataURL: "data:image/png;base64,…", mimeType?, created?}` or a data URL string, max 3 MB each. |

### Geometry / cleanup / state ops

| Op | Fields | Behavior |
|---|---|---|
| `align` | `ids` (or `id`), `alignment`: `left`, `center`, `right`, `top`, `middle`, `bottom` | Aligns ≥2 elements to the edge/center of their combined bounding box; moves children/labels and reroutes bound arrows. Fewer than 2 ids warns `opN:align:need-2-ids`. |
| `distribute` | `ids`, `direction`: `horizontal`/`vertical` (or `x`/`y`) | Evenly spaces ≥3 elements between the first and last in sorted order, preserving total span and existing gaps average. |
| `restack` | `ids`, `direction`: `front`, `back`, `forward`, `backward` | Changes z-order array order and reassigns indices. |
| `duplicate` | `ids` (or `id`), optional `offsetX` (default 20), `offsetY` (default 20) | Clones selected elements plus bound text labels and frame children with fresh ids/group ids, remapped bindings/containers/frame refs, and returns new ids in `created`. |
| `group` / `ungroup` | `group` (or `name`/`id` name for `group`); `ungroup` accepts `group`/`name` or `ids`/`id` | Adds `g:<name>` (or auto `g:groupN`) to group ids; `ungroup` by name removes that group from all members, by ids clears all groups. |
| `lock` / `unlock` | `ids` (or `id`), optional `locked` boolean | Sets `locked` on elements (lock defaults true; unlock always false). |
| `clear` | `confirm: true` required | Removes all active elements; omitting `confirm:true` warns `opN:clear:requires-confirm` and does nothing. |
| `snapshot` | `action`: `save` (default), `restore`, `list`, `delete`; `name` required for save/restore/delete | Workspace-scoped named snapshots stored under `<dataDir>/snapshots/<workspace>/<name>.json`. Name matches `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`. `save` saves the current working scene at that point in the op stream; `restore` replaces the working scene and marks changed; `list` returns `[{name,savedAt,elements}]`; `delete` removes a snapshot. Snapshot actions do not bump revision unless restore changes the scene. |
| `import` | `path` (workspace-relative file) or `source`/`file` alias, or `data` (inline object/array/JSON string/data URL); `mode`: `merge` (default) or `replace` | Decodes `.excalidraw`, `.json`, `.excalidraw.md` (compressed/plain), and PNG with embedded scene metadata. `merge` remaps colliding element ids, file ids, binding refs, containers/frame refs and group ids (warnings `import:remapped:<n>`, `import:files-remapped:<n>`); `replace` replaces scene elements (previous ids returned in `removed`). Files are read inside the workspace jail only (no traversal/symlinks; 16 MiB cap). Import results appear in `imports`. |

Unknown ids never throw mid-batch: they produce warnings (`no:<id>`, `opN:<code>:<message>`). Explicit `style` objects are validated up front: unknown keys, wrong types, bad colors and out-of-range values fail the whole call with `invalid_style` before anything is written. Supported style keys: `strokeColor`, `backgroundColor`, `fillStyle`, `strokeWidth`, `strokeStyle`, `roughness`, `opacity`, `roundness`, `fontFamily`, `fontSize`, `textAlign`, `verticalAlign`, `startArrowhead`, `endArrowhead`, `angle`. Per-op errors (including raw validation/snapshot/import file errors) become `opN:<code>:<message>` warnings and remaining ops still run. Maximum 200 ops per call.

**Response**

```json
{ "ws": "default", "doc": "auth-flow", "target": "browser", "rev": 2, "etag": "r2-0a5d1f2c",
  "applied": 6, "changed": true, "created": ["ecache", "c1"], "removed": ["e2"],
  "snapshots": [{ "action": "save", "name": "before-cleanup", "savedAt": 1760000000000, "elements": 12 }],
  "imports": [{ "mode": "merge", "format": "json", "elements": 3, "added": 3 }],
  "warnings": ["…"] }
```

`changed: false` means the scene did not change (only snapshot save/list/delete, unknown ids or warnings); revision is not bumped and the file is not rewritten. `created`, `removed`, `snapshots`, `imports` appear only when relevant and are capped.

## `scene`

Inspect a document without loading the full scene into context unless requested.

```json
{ "doc": "auth-flow", "detail": "summary", "limit": 30 }
```

| Field | Values | Output |
|---|---|---|
| `detail` | `summary` (default) | `nodeCount`, `edgeCount`, `otherCount`, optional `title`, `bounds: [x,y,w,h]`, `nodes: [{id,label,shape,g?}]`, `edges: [{id,from?,to?,label?}]`, and `more: {nodes?,edges?}` when truncated. |
| | `ids` | Counts + flat `ids` array (nodes, edges, other elements), capped by `limit` (default 200). |
| | `full` | Counts + raw serialized Excalidraw scene (`scene`) for debugging. |
| | `elements` | Full matching elements (`elements`, `total`, `truncated`). Requires optional `filter`: `ids` (≤500), `text`/`query` (substring across id, type, text/rawText, bound label text, customData JSON, fileId, frame name), `types`/`type`, `group`/`groupId`, `frame`/`frameId`, `bbox` (`[minX,minY,maxX,maxY]` or `{x,y,w,h}` intersection), `includeDeleted` boolean. `limit` defaults 50 (effective cap 500). |
| | `describe` | AI-readable plain text (`description`): scene counts/bounds/title, every element with id/type/position/size/label/container/frame/groups/lock/bindings, `Connections:` arrows (`from -> to` with labels and dangling refs), and `Groups:` listing. Deterministic top-to-bottom/left-to-right order. |
| | `layout` | Diagnostics report: `elementCount`, `warningCount`, `errorCount`, `warnings` array of `{type, severity: "warning"|"error", elementIds, message, hint}`. Types: `shape_overlap` (overlapping shapes, intentional containment ignored), `text_overflow` (bound text exceeding container or standalone text content wider/taller than box), `arrow_intersects_shape` (arrow segments crossing unrelated shapes, segment/AABB clipping), `disconnected_arrow` (missing/dangling `startBinding`/`endBinding`). |
| | `selection` | Live client selection: `available` boolean, `clients` count, `selection: [{clientId, role, ids, updatedAt?}]`, and `reason:"no-live-client"` when no matching client is subscribed. Browser/plugin clients report selection changes over WS (`selection` frame). |

`limit` (1–1000) caps summary/ids list length. The response always includes `ws`, `doc`, `target`, `rev`, `etag`; summary/ids/full add `published`. `scene` requires only `read` scope. `filter` validation rejects unknown keys, malformed bbox, non-string ids/types.

## `export`

Write an export artifact inside the workspace and return metadata only.

```json
{ "doc": "auth-flow", "format": "png", "scale": 2, "padding": 24, "path": "exports/auth-flow.png", "embedScene": true }
```

| Field | Values | Notes |
|---|---|---|
| `format` (required) | `md`, `json`, `svg`, `png` | `md` writes `.excalidraw.md` (compressed-json Drawing block by default; `compressed:false` writes a plain ````json` block); `json` writes a standard Excalidraw `.json` scene; `svg`/`png` render headlessly in the export worker. |
| `path` | workspace-relative path | Default `exports/<doc>.<format>`. Must end with `.<format>`, pass the workspace jail, and stay within workspace quota. |
| `scale` | number 1–4 (PNG only) | Default 2. Clamped to `export.scaleMax`; effective scale may be reduced further for the pixel/memory cap. |
| `padding` | number 0–200 px | Default 24. |
| `dark` | boolean | Applies Excalidraw-like dark mode color transform (CSS `invert(93%) hue-rotate(180deg)` approximation) to SVG/PNG rendering and transforms colors/appState for `json`/`md` exports. Deterministic and does not mutate the document. |
| `embedScene` | boolean (`png` only) | Embeds the exported scene JSON into the PNG as a `tEXt` chunk (`application/vnd.excalidraw+json`, zlib-compressed bstring envelope), making an editable PNG readable by `patch import` and Excalidraw. Enforced error for other formats. |
| `systemFonts` | boolean (`png`/`svg`) | Controls non-Latin/system-font fallback. Omitted/auto: if text contains CJK/Arabic/Cyrillic/emoji/etc., system font families are added and resvg loads system fonts, with warning `nondeterministic:system-fonts`. `true` forces fallback/warning even for Latin; `false` disables system fonts, emits `font-fallback:disabled`, and keeps output deterministic (missing glyphs possible). |
| `compressed` | boolean (`md` only) | Default `true` (```compressed-json). `false` writes plain ```json Markdown Drawing block. Enforced error for non-`md`. |
| `ids` | string[] (1–500) | Export only selected elements plus closure: bound text labels/arrows, start/end binding endpoints, containers of labels, frame children. Files filtered to referenced images. Errors `not_found` for unknown ids. Mutually exclusive with `frameId`. |
| `frameId` | string | Export only a frame's contents and clip the viewport to the frame bounds (plus padding); excludes the frame outline itself and unrelated/other-frame elements. Errors `not_found`/`invalid_input` for missing or non-frame ids. Mutually exclusive with `ids`. |

**Renderer fidelity**

- Frames: frame children are clipped to their frame via SVG `<clipPath>`; `frameId` export clips the whole viewport to the frame bounds.
- Curved arrows: `roundness` linear elements with ≥3 points render with roughjs curves; arrowheads still oriented by the last segment.
- Embeds: `embeddable`, `iframe`, `magicframe` render as dashed placeholder boxes with type/link label and warning `unsupported-element:<type>` (source remains intact in JSON/md/scene).
- Rich text & LaTeX: known rich-text tags (`b/strong/i/em/...`, `<br>`) are stripped/line-broken for rendering, HTML entities decoded, basic LaTeX (`$...$`, `$$...$$`, `\frac`, `\sqrt`, Greek/operator symbols) rendered as readable plain text, bold markup switches font-weight 700. Raw rich text/LaTeX source is preserved in the scene and JSON/md exports. Full MathJax typesetting is not implemented (no Chromium/JS runtime in worker).
- Images: data-URL images render; `crop` (`naturalWidth/naturalHeight/x/y/width/height`) maps natural pixel crop rectangles onto element bounds with image clipPath; uncropped images fill element box.
- Rich/non-Latin fallback, dark mode and embed options as above. Unknown element types warn `unsupported-element:<type>`.

**Response** (metadata only — never bytes):

```json
{ "ws": "default", "doc": "auth-flow", "target": "browser", "format": "png",
  "path": "exports/auth-flow.png", "bytes": 48213, "width": 1480, "height": 620,
  "rev": 1, "etag": "r1-73c1a8e0", "warnings": ["nondeterministic:system-fonts"] }
```

Possible warnings: `unsupported-element:<type>`, `unsupported-shape:<type>`, `unsupported-element:embeddable|iframe|magicframe`, `image-missing-file:<id>`, `scale-clamped:<asked>-><used>`, `scale-reduced-for-limits:<asked>-><used>`, `frame-empty`, `nondeterministic:system-fonts`, `font-fallback:disabled`. `export` requires `write` scope and writable workspace. SVG is deterministic/self-contained when `export.embedFonts` is true and system fonts are not required.

## `open`

Get a live link / ask Obsidian to open the drawing, optionally focusing selection/viewport on live clients.

```json
{ "doc": "auth-flow", "target": "both", "view": { "fit": true, "zoom": 1.25 } }
```

| `target` | Result |
|---|---|
| `browser` | Returns `url` (`https://HOST:PORT/#ws=<ws>&doc=<doc>&target=browser`), `rev`, `etag`. If the doc doesn't exist and token has `write`, an empty drawing is created (`created: true`). |
| `obsidian` | Asks a connected plugin mapped to the workspace (prefers plugin subscribed to this doc, then workspace, then any) to open/create the note in an Excalidraw leaf. The plugin reuses/focuses an existing Excalidraw leaf for the same note when present, otherwise opens the note in the Excalidraw view (`type:"excalidraw", state:{file}`, falling back to a standard note view only if the Excalidraw plugin is unavailable or that fails), then ensures the doc is subscribed for live updates. Returns `obsidian: { opened: true }` on confirmation; `opened:false` with `reason` (`no-plugin`, `timeout`, `workspace-mismatch`, `invalid-doc`, etc.) and `hint`. The daemon waits up to `sync.openTimeoutMs` (default 10 s, capped at 15 s) for cold view opening to finish. |
| `both` | Browser URL plus Obsidian open request. |

Optional `view` object applies to live clients subscribed to the document (matching `target`: browser clients for `browser`, plugin for `obsidian`, both for `both`):

- `fit: true` — fit all content to viewport via `scrollToContent`.
- `ids: [...]` — select matching elements and fit them to viewport (client responds `ids-not-found` if none exist).
- `zoom: 0.05–30` — set zoom (centered on current viewport when no scroll offsets given).
- `scrollX`, `scrollY` — absolute viewport scroll offsets.

Response includes `view: { applied, clients, reason?, results: [{role, ok, error?}] }`. If no live client is subscribed: `{ applied:false, clients:0, reason:"no-live-client" }`. Clients acknowledge with a `viewport-result` WS frame; daemon waits up to 700 ms and reports per-client ok/error/timeout. `open` needs read scope; creating a missing drawing needs write.

## Errors

Tool-level errors appear as `{ "error": { "code", "message" } }` with `isError: true`. Common codes:

| Code | Meaning |
|---|---|
| `invalid_input` | Missing/ill-formed arguments, unsafe paths, bad limits/options. |
| `invalid_style` | Explicit style override invalid; nothing written. |
| `invalid_mermaid` / `unsupported_mermaid` | Mermaid source has no flowchart nodes / unsupported diagram family. |
| `preset_not_found` | Preset name not found. |
| `unknown_node` / `duplicate_id` | Edge references missing node / id collision. |
| `not_found` | Unknown workspace, doc, snapshot, artifact, export id/frame. |
| `forbidden` / `read_only` | Token lacks scope / workspace configured read-only. |
| `invalid_scene` | File/PNG/inline payload could not be parsed as a scene. |
| `scene_too_large` / `quota_exceeded` | Scene or workspace limits exceeded. |
| `exists` | `diagram mode:"create"` on non-empty doc. |
| `aborted` | Client cancelled request (`-32800`). |
| `export_failed` / `export_timeout` / `export_unavailable` | Worker error, timeout or missing bundle. |
| `write_failed` | Atomic write failed. |

Transport errors (bad session/token/Host/Origin) are HTTP `400/401/403/404/413/415/429` with JSON error bodies. Unknown tools / missing `params.name` / non-object arguments are JSON-RPC `-32602`.
