# Presets

A preset is a versioned JSON style sheet that `diagram` and `patch` use to turn compact node/edge specs into fully styled Excalidraw elements. Presets are pure data — no branding or palette lives in code. Four presets are built in and embedded in `packages/core`; you can add or override presets by dropping `.json` files into a directory listed in `presetsDirs`.

## Built-in presets

| Name | Look | Best for |
|---|---|---|
| `default` | Excalifont, hand-drawn black ink on white cards, soft blue-first accent palette, rounded boxes. | General diagrams. |
| `dark` | Authored light-on-dark colors on a `#121212` canvas (slate strokes, dark cards, bright pastel fills). | Dark themes, slides. |
| `print` | Liberation Sans, straight edges (`roughness: 0`), thin strokes, monochrome-friendly tones, compact padding. | Documentation, PDFs, printing. |
| `quangliz` | Example user-style preset inspired by quangliz's obsidian-excalidraw-mcp notes: Excalifont, yctimlin/mcp_excalidraw card colors used as fills with black ink strokes and label text (see [quangliz palette](#quangliz-palette)), sketchy black arrows/ink edges (`roughness: 1`), slightly larger padding and title size. | A friendly whiteboard look. |

All built-in presets store `canvas.theme: "light"` and author their final rendered colors directly, so the canvas, SVG and PNG output all look the same regardless of the viewer's theme. (Excalidraw's own dark theme, if a user enables it in the editor, applies its own color inversion on top.)

Select a preset by name in `diagram` or `patch`:

```json
{ "name": "diagram", "arguments": { "preset": "print", "doc": "runbook", "nodes": [ … ] } }
```

An unknown name fails with `preset_not_found` and lists the available presets.

### quangliz palette

`quangliz` (version 1.2.0) uses yctimlin's per-card colors as **fills** while every card's stroke and label text stay black ink (`#1e1e1e`); arrows and connector ink stay sketchy black (`roughness: 1`) and layout is unchanged. Tones:

| Tone | Fill | Stroke | Text | Example use |
|---|---|---|---|---|
| `neutral` | `#ffffff` | `#1e1e1e` | `#1e1e1e` | white card (default tone) |
| `primary` | `#2563eb` | `#1e1e1e` | `#1e1e1e` | blue card (Vision / default blue) |
| `accent` | `#7c3aed` | `#1e1e1e` | `#1e1e1e` | purple card (gateway) |
| `success` | `#16a34a` | `#1e1e1e` | `#1e1e1e` | green card (Jarvis) |
| `warn` | `#d97706` | `#1e1e1e` | `#1e1e1e` | amber card (peers) |
| `danger` | `#dc2626` | `#1e1e1e` | `#1e1e1e` | red card (Friday) |
| `info` | `#0284c7` | `#1e1e1e` | `#1e1e1e` | sky card (Edith) |
| `violet` | `#9333ea` | `#1e1e1e` | `#1e1e1e` | violet card (rpi) |
| `muted` | `#64748b` | `#1e1e1e` | `#1e1e1e` | slate card (collab) |
| `pink` | `#db2777` | `#1e1e1e` | `#1e1e1e` | pink card (vault) |
| `lime` | `#65a30d` | `#1e1e1e` | `#1e1e1e` | lime card (skills) |
| `panel` | `#3b82f6` | `#1e1e1e` | `#1e1e1e` | blue panel background with black outline and label (host panel) |

Use `tone: "pink"` for a vault node, `tone: "lime"` for skills, `tone: "violet"` for a raspberry-pi node, and `tone: "panel"` with `shape: "panel"` for a host panel. Each tone also sets `edge: "#1e1e1e"` so an arrow/connector that is given a tone (or restyled with one) still uses black ink rather than the card fill color; the preset's base `edge` style stays black and sketchy (`roughness: 1`). `shape.shapes.panel` makes `panel` nodes render as clean solid rounded containers (`roughness: 0`); their label defaults to the preset typography and can be placed top-left with `style: {textAlign: "left", verticalAlign: "top"}`. An explicit node `style.backgroundColor` overrides the tone fill. A `frame` node is a genuine Excalidraw frame (outline only) — use `panel` or `round` for filled, rounded background boxes.

Arrow labels have no background box: `edge.label.background` is omitted, so labels are written with `backgroundColor: "transparent"` and exported plain. Set `edge.label.background` to a color in a preset to get an explicit label box.

## Adding presets

Set `presetsDirs` in `config.json` (or `EXCALIDRAW_MCP_PRESETS_DIR`, colon-separated on POSIX, `;` on Windows) to one or more directories:

```json
{ "presetsDirs": ["~/.excalidraw-mcp/presets"] }
```

The daemon loads every `*.json` file in those directories at startup. A user preset with the same `name` as a built-in replaces it; later directories win over earlier ones. Invalid files are skipped with a logged warning and a `registry.warnings` entry; they never stop the server. `excalidraw-mcp doctor` lists built-in and custom presets.

### Minimal valid preset

Members omitted in the per-shape/per-kind maps fall back to the base `shape`/`edge` values.

```json
{
  "schema": 1,
  "name": "corporate",
  "version": "1.0.0",
  "title": "Corporate",
  "description": "Optional description shown in preset listings.",
  "canvas": { "background": "#ffffff", "theme": "light", "gridSize": null },
  "typography": {
    "fontFamily": 9, "fontSize": 18, "titleFontFamily": 9, "titleFontSize": 28,
    "edgeLabelFontSize": 14, "textAlign": "center", "verticalAlign": "middle", "lineHeight": 1.25
  },
  "shape": {
    "strokeColor": "#1e1e1e", "backgroundColor": "#ffffff", "fillStyle": "solid",
    "strokeWidth": 2, "strokeStyle": "solid", "roughness": 0,
    "roundness": { "type": 3 }, "opacity": 100, "textColor": "#1e1e1e",
    "padding": { "x": 20, "y": 12 }, "minWidth": 120, "minHeight": 56,
    "shapes": {
      "round": { "roundness": { "type": 3 } },
      "ellipse": { "roundness": null },
      "diamond": { "roundness": { "type": 2 } },
      "frame": { "roughness": 0, "strokeStyle": "dashed", "backgroundColor": "transparent" }
    }
  },
  "edge": {
    "strokeColor": "#1e1e1e", "backgroundColor": "transparent", "fillStyle": "solid",
    "strokeWidth": 2, "strokeStyle": "solid", "roughness": 0, "roundness": { "type": 2 },
    "startArrowhead": null, "endArrowhead": "arrow", "opacity": 100,
    "label": { "fontFamily": 9, "fontSize": 14, "color": "#1e1e1e" },
    "kinds": {
      "arrow": {}, "line": { "endArrowhead": null }, "dashed": { "strokeStyle": "dashed" },
      "dotted": { "strokeStyle": "dotted" }, "bi": { "startArrowhead": "arrow", "endArrowhead": "arrow" }
    }
  },
  "heading": { "fontFamily": 9, "fontSize": 28, "color": "#1e1e1e" },
  "defaultTone": "neutral",
  "tones": {
    "neutral": { "fill": "#ffffff", "stroke": "#1e1e1e", "text": "#1e1e1e" },
    "primary": { "fill": "#e7f0ff", "stroke": "#1f5fd6", "text": "#163a86" }
  },
  "layout": { "direction": "LR", "rankGap": 120, "nodeGap": 56, "padding": 40, "titleGap": 28 }
}
```

## Schema reference

Validation (`parsePreset`) is strict and reports every problem at once: required numbers must be within range, colors must match `#hex`, `transparent`, `rgb()/rgba()`/`hsl()/hsla()` or a CSS color keyword, `schema` must be `1`, and `name` must match `[a-z0-9][a-z0-9_-]{0,47}`.

| Section | Fields |
|---|---|
| top level | `schema` (must be `1`), `name`, `version` (semver, e.g. `1.2.0`), optional `title`, `description`. |
| `canvas` | `background` (color), `theme` (`light`\|`dark`, stored in `appState.theme`), optional `gridSize`. Built-ins keep `theme: "light"` because their colors are authored explicitly. |
| `typography` | `fontFamily` (1–9), `fontSize`, optional `titleFontFamily`, `titleFontSize`, `edgeLabelFontSize`, `textAlign` (`left`\|`center`\|`right`), `verticalAlign` (`top`\|`middle`\|`bottom`), `lineHeight`. |
| `shape` | Base `ShapeStyle`: `strokeColor`, `backgroundColor`, `fillStyle` (`hachure`\|`cross-hatch`\|`solid`\|`zigzag`), `strokeWidth` (0.1–64), `strokeStyle` (`solid`\|`dashed`\|`dotted`), `roughness` (0–10), `roundness` (`null` or `{type:1\|2\|3, value?}`), `opacity` (0–100). Plus `textColor`, `padding: {x, y}`, `minWidth`, `minHeight`, and optional `shapes` map of partial `ShapeStyle` overrides keyed `box`, `round`, `ellipse`, `diamond`, `text`, `panel`, `frame`. |
| `edge` | Base `EdgeStyle` (all `ShapeStyle` fields plus `startArrowhead`, `endArrowhead`, each a string or `null`); `label: {fontFamily, fontSize, color, background?}` where optional `background` is a color (omitted/`transparent` = plain label, a color = drawn label box); optional `kinds` map keyed `arrow`, `line`, `dashed`, `dotted`, `bi`, `elbow` with partial `EdgeStyle` overrides (plus `elbowed?: boolean`). |
| `heading` | Optional `fontFamily`, `fontSize`, `color` for the diagram title. Defaults derive from typography/title settings. |
| `tones` | Non-empty map (max 64) of named tones → `{ fill, stroke, text, edge? }`. Tone names match `[a-z0-9][a-z0-9_-]{0,31}`. A tone's `fill`/`stroke` style node shapes; if `edge` is set it overrides the edge stroke for edges with that tone. |
| `defaultTone` | Must name a key in `tones`. Used when a node/edge omits `tone`. |
| `layout` | `direction` (`LR`\|`TB`), `rankGap` (space between layers), `nodeGap` (space between nodes in a layer), `padding` (canvas margin), optional `titleGap`. |

### Fonts

`fontFamily` numbers follow the Excalidraw numbering used by the scene model:

| # | Excalidraw family | Bundled font (exports) |
|---|---|---|
| 1 | Virgil (hand-drawn) | Virgil |
| 2 | Helvetica | Liberation Sans |
| 5 | Excalifont (default) | Excalifont |
| 6 | Nunito | Liberation Sans |
| 7 | Lilita One | Liberation Sans |
| 8 | Comic Shanns (code) | Cascadia Code |
| 9 | Liberation Sans | Liberation Sans |

Text is measured with the bundled fonts' deterministic advance widths, so wrapping and box sizes match between the browser and the headless renderer.

### Tones, shapes, and how styles compose

For a node: start from the tone's `fill` (background) and `stroke` (border) and `text` (label color); shapes whose element type is `text` use no fill/stroke. Then apply the preset's shape style and `shape.shapes.<shape>` overrides; the label text uses `typography` + tone `text`. Then any per-node `style` overrides replace individual properties (validated by `sanitizeStyle`).

For an edge: start from `edge.kinds.<kind>` over the base `edge` style; the stroke uses the edge's `tone.edge` color when the tone defines one, otherwise `tone.stroke` (edges with no tone use `defaultTone`). The label uses `edge.label.fontFamily`/`fontSize`, the tone's `text` color and `edge.label.background ?? "transparent"` as its text background; `edge.label.color` is only used as a fallback when restyling an existing label that has no tone. Per-edge `style` overrides win last.

Layout and sizing defaults come from `shape.padding`, `minWidth`/`minHeight` and `layout`. Pinned `x`/`y` nodes are not moved.

### Determinism

Generated ids, seeds and nonces are derived from stable inputs (`n1..`, `e1..`, FNV-1a of ids) and labels are wrapped with the deterministic metric table, so the same nodes/edges/preset/timestamp produce byte-identical scenes. This makes presets safe to snapshot-test and diff.

## Overriding a built-in

To tweak `default` without copying it whole, register a file with the same `name` in `presetsDirs` (it fully replaces the built-in — presets are not deep-merged). Copy `packages/core/presets/default.json` as a starting point. Bump `version` when you change a preset so scenes generated before/after are distinguishable.
