// Compact MCP tool surface: 5 tools, shared $defs, target <4KB total
// tools/list payload. Handlers validate deeper than the schema advertises.
import { ToolError } from './types.ts';

const TARGET = { type: 'string' };
const WORKSPACE = { type: 'string' };
const DOC = { type: 'string' };
const PRESET = { type: 'string' };
const TONE = { type: 'string' };
const STYLE = { type: 'object', description: 'strokeColor,backgroundColor,strokeWidth,fontFamily,fontSize,roughness,opacity,...' };
const SHAPE = { type: 'string', enum: ['box', 'round', 'ellipse', 'diamond', 'triangle', 'text', 'panel', 'frame'] };
const KIND = { type: 'string', enum: ['arrow', 'line', 'dashed', 'dotted', 'bi', 'elbow', 'curved'] };
const NUM = { type: 'number' };
const STR = { type: 'string' };
const BOOL = { type: 'boolean' };
const IDS = { type: 'array', items: STR };

const NODE_SCHEMA = {
  type: 'object',
  required: ['label'],
  properties: {
    id: STR,
    label: STR,
    shape: SHAPE,
    tone: TONE,
    group: STR,
    x: NUM,
    y: NUM,
    w: NUM,
    h: NUM,
    style: STYLE,
  },
};

const EDGE_SCHEMA = {
  type: 'object',
  required: ['from', 'to'],
  properties: {
    id: STR,
    from: STR,
    to: STR,
    label: STR,
    kind: KIND,
    tone: TONE,
    style: STYLE,
    route: STR,
    startAnchor: STR,
    endAnchor: STR,
    waypoints: { type: 'array' },
  },
};

const COMMON = {
  target: TARGET,
  workspace: WORKSPACE,
  doc: DOC,
};

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'diagram',
    description:
      'Create/extend diagram (auto-layout, presets, bound labels/arrows). nodes optional if mermaid. shape box|round|ellipse|diamond|triangle|text|panel|frame (panel=rounded fill, frame=outline). mode replace|append|create. x+y pin; w/h size.',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON,
        preset: PRESET,
        layout: { type: 'string', enum: ['LR', 'TB', 'auto'] },
        mode: { type: 'string', enum: ['replace', 'append', 'create'] },
        title: STR,
        mermaid: STR,
        nodes: { type: 'array', items: { $ref: '#/$defs/node' } },
        edges: { type: 'array', items: { $ref: '#/$defs/edge' } },
      },
      $defs: { node: NODE_SCHEMA, edge: EDGE_SCHEMA },
    },
  },
  {
    name: 'patch',
    description:
      'Ops (unknown ids -> warnings): add/update/connect/remove/move/restyle/raw/align/distribute/restack/duplicate/group/ungroup/lock/unlock/clear/snapshot/import. update{id,label?,tone?,shape?,style?,w?,h?,x?,y?,route?,locked?,props?,customData?,...}; connect{from,to,label?,kind?,route?,style?}; raw{elements,files?}; align{ids,alignment}; distribute{ids,direction}; restack{ids,direction}; duplicate{ids,offsetX?,offsetY?}; snapshot{name,action?}; import{path?|data?,mode?}.',
    inputSchema: {
      type: 'object',
      required: ['ops'],
      properties: {
        ...COMMON,
        preset: PRESET,
        ops: { type: 'array', items: { type: 'object', required: ['op'], properties: { op: STR } } },
      },
    },
  },
  {
    name: 'scene',
    description:
      'Inspect: summary(default)|ids|full|elements+filter|describe|layout|selection. filter{ids?,text?,types?,group?,frame?,bbox?,includeDeleted?}. limit caps lists.',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON,
        detail: { type: 'string', enum: ['summary', 'ids', 'full', 'elements', 'describe', 'layout', 'selection'] },
        filter: { type: 'object' },
        limit: { type: 'integer', minimum: 1, maximum: 1000 },
      },
    },
  },
  {
    name: 'export',
    description:
      'Export metadata-only: md|json|png|svg; png/svg headless (bundled fonts). path workspace-relative; scale 1-4; padding; dark; embedScene(PNG); systemFonts; compressed(md); ids|frameId scope.',
    inputSchema: {
      type: 'object',
      required: ['format'],
      properties: {
        ...COMMON,
        format: { type: 'string', enum: ['md', 'png', 'svg', 'json'] },
        path: STR,
        scale: { type: 'number', minimum: 1, maximum: 4 },
        padding: { type: 'number', minimum: 0, maximum: 200 },
        dark: BOOL,
        embedScene: BOOL,
        systemFonts: BOOL,
        compressed: BOOL,
        ids: IDS,
        frameId: STR,
      },
    },
  },
  {
    name: 'open',
    description: 'Open live: browser URL, obsidian note, both. view{fit?,ids?,zoom?,scrollX?,scrollY?} applies to live clients.',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: { ...COMMON, view: { type: 'object' } },
    },
  },
];

/** The `tools/list` result payload. Kept tiny on purpose. */
export function toolsListPayload(): { tools: ToolDefinition[] } {
  // Return plain JSON data (strip shared object identities).
  return { tools: TOOL_DEFINITIONS };
}

export const TOOL_NAMES = TOOL_DEFINITIONS.map((t) => t.name);

/** Check tool args shape at the top level (deep validation lives in core builders). */
export function validateToolArgs(name: string, args: unknown): Record<string, any> {
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new ToolError('invalid_input', 'arguments must be an object');
  const a = args as Record<string, any>;
  const optString = (key: string, max = 512) => {
    if (a[key] === undefined) return;
    if (typeof a[key] !== 'string' || a[key].length === 0 || a[key].length > max) throw new ToolError('invalid_input', `${key} must be a non-empty string (max ${max})`);
  };
  optString('workspace', 64);
  optString('doc', 512);
  optString('preset', 64);
  if (a.target !== undefined && !['browser', 'obsidian', 'both'].includes(a.target)) {
    throw new ToolError('invalid_input', 'target must be browser, obsidian or both');
  }
  const optBool = (key: string) => {
    if (a[key] !== undefined && typeof a[key] !== 'boolean') throw new ToolError('invalid_input', `${key} must be a boolean`);
  };
  switch (name) {
    case 'diagram': {
      if (a.mermaid !== undefined) {
        if (typeof a.mermaid !== 'string' || a.mermaid.trim().length === 0 || a.mermaid.length > 200_000) {
          throw new ToolError('invalid_input', 'mermaid must be a non-empty string (max 200000 chars)');
        }
      } else if (!Array.isArray(a.nodes)) {
        throw new ToolError('invalid_input', 'nodes is required unless mermaid is provided');
      }
      if (a.nodes !== undefined && !Array.isArray(a.nodes)) throw new ToolError('invalid_input', 'nodes must be an array');
      if (a.edges !== undefined && !Array.isArray(a.edges)) throw new ToolError('invalid_input', 'edges must be an array');
      if (a.layout !== undefined && !['LR', 'TB', 'auto'].includes(a.layout)) throw new ToolError('invalid_input', 'layout must be LR, TB or auto');
      if (a.mode !== undefined && !['replace', 'append', 'create'].includes(a.mode)) throw new ToolError('invalid_input', 'mode must be replace, append or create');
      if (a.title !== undefined && (typeof a.title !== 'string' || a.title.length > 2000)) throw new ToolError('invalid_input', 'title must be a string (max 2000 chars)');
      return a;
    }
    case 'patch': {
      if (!Array.isArray(a.ops) || a.ops.length === 0) throw new ToolError('invalid_input', 'ops is required and must be a non-empty array');
      return a;
    }
    case 'scene': {
      if (a.detail !== undefined && !['summary', 'ids', 'full', 'elements', 'describe', 'layout', 'selection'].includes(a.detail)) {
        throw new ToolError('invalid_input', 'detail must be summary, ids, full, elements, describe, layout or selection');
      }
      if (a.limit !== undefined && (typeof a.limit !== 'number' || !Number.isFinite(a.limit) || a.limit < 1 || a.limit > 1000)) throw new ToolError('invalid_input', 'limit must be a number in [1, 1000]');
      if (a.filter !== undefined && (typeof a.filter !== 'object' || a.filter === null || Array.isArray(a.filter))) throw new ToolError('invalid_input', 'filter must be an object');
      return a;
    }
    case 'export': {
      if (!['md', 'png', 'svg', 'json'].includes(a.format)) throw new ToolError('invalid_input', 'format must be md, png, svg or json');
      if (a.path !== undefined && (typeof a.path !== 'string' || a.path.length === 0 || a.path.length > 300)) throw new ToolError('invalid_input', 'path must be a non-empty workspace-relative string');
      if (a.scale !== undefined && (typeof a.scale !== 'number' || !Number.isFinite(a.scale) || a.scale < 1 || a.scale > 4)) throw new ToolError('invalid_input', 'scale must be a number in [1, 4]');
      if (a.padding !== undefined && (typeof a.padding !== 'number' || !Number.isFinite(a.padding) || a.padding < 0 || a.padding > 200)) throw new ToolError('invalid_input', 'padding must be a number in [0, 200]');
      optBool('dark');
      optBool('embedScene');
      optBool('systemFonts');
      optBool('compressed');
      if (a.compressed !== undefined && a.format !== 'md') throw new ToolError('invalid_input', 'compressed is only supported for md exports');
      if (a.ids !== undefined) {
        if (!Array.isArray(a.ids) || a.ids.length === 0 || a.ids.length > 500 || a.ids.some((id: unknown) => typeof id !== 'string' || id.length === 0 || id.length > 200)) {
          throw new ToolError('invalid_input', 'ids must be a non-empty array of element ids (max 500)');
        }
      }
      if (a.frameId !== undefined && (typeof a.frameId !== 'string' || a.frameId.length === 0 || a.frameId.length > 200)) {
        throw new ToolError('invalid_input', 'frameId must be a non-empty string');
      }
      if (a.ids !== undefined && a.frameId !== undefined) throw new ToolError('invalid_input', 'ids and frameId are mutually exclusive');
      if (a.embedScene === true && a.format !== 'png') throw new ToolError('invalid_input', 'embedScene is only supported for png exports');
      return a;
    }
    case 'open': {
      if (!['browser', 'obsidian', 'both'].includes(a.target)) throw new ToolError('invalid_input', 'target is required and must be browser, obsidian or both');
      if (a.view !== undefined) {
        if (typeof a.view !== 'object' || a.view === null || Array.isArray(a.view)) throw new ToolError('invalid_input', 'view must be an object');
        const allowed = new Set(['fit', 'ids', 'zoom', 'scrollX', 'scrollY']);
        for (const key of Object.keys(a.view)) if (!allowed.has(key)) throw new ToolError('invalid_input', `view.${key} is not supported (use fit, ids, zoom, scrollX, scrollY)`);
        if (a.view.fit !== undefined && typeof a.view.fit !== 'boolean') throw new ToolError('invalid_input', 'view.fit must be a boolean');
        if (a.view.ids !== undefined) {
          if (!Array.isArray(a.view.ids) || a.view.ids.length === 0 || a.view.ids.length > 500 || a.view.ids.some((id: unknown) => typeof id !== 'string' || id.length === 0 || id.length > 200)) {
            throw new ToolError('invalid_input', 'view.ids must be a non-empty array of element ids (max 500)');
          }
        }
        if (a.view.zoom !== undefined && (typeof a.view.zoom !== 'number' || !Number.isFinite(a.view.zoom) || a.view.zoom < 0.05 || a.view.zoom > 30)) {
          throw new ToolError('invalid_input', 'view.zoom must be a number in [0.05, 30]');
        }
        for (const key of ['scrollX', 'scrollY'] as const) {
          if (a.view[key] !== undefined && (typeof a.view[key] !== 'number' || !Number.isFinite(a.view[key]))) throw new ToolError('invalid_input', `view.${key} must be a finite number`);
        }
      }
      return a;
    }
    default:
      throw new ToolError('unknown_tool', `Unknown tool "${name}"`, 404);
  }
}
