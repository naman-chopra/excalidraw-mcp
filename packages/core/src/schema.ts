// Compact MCP tool surface: 5 tools, shared $defs, target <4KB total
// tools/list payload. Handlers validate deeper than the schema advertises.
import { ToolError } from './types.ts';

const TARGET = { type: 'string', description: 'browser|obsidian|both' };
const WORKSPACE = { type: 'string' };
const DOC = { type: 'string' };
const PRESET = { type: 'string' };
const TONE = { type: 'string' };
const STYLE = { type: 'object', description: 'Excalidraw style overrides, e.g. strokeColor,backgroundColor,strokeWidth,fontFamily,fontSize,roughness,opacity' };
const SHAPE = { type: 'string', enum: ['box', 'round', 'ellipse', 'diamond', 'text', 'panel', 'frame'] };
const KIND = { type: 'string', enum: ['arrow', 'line', 'dashed', 'dotted', 'bi', 'elbow'] };
const NUM = { type: 'number' };
const STR = { type: 'string' };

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
      'Create/extend a diagram: auto-layout, preset styling, bound labels/arrows, groups, optional title. Defaults: target browser, workspace "default", doc "diagram", preset "default" (built-ins: dark, print, quangliz), shape box (round|ellipse|diamond|text|panel|frame; panel=rounded fillable container, frame=outline), tone neutral (primary|accent|success|warn|danger|info|violet|muted; quangliz adds pink|lime|panel), mode replace|append|create. x+y pin a node; w/h size it.',
    inputSchema: {
      type: 'object',
      required: ['nodes'],
      properties: {
        ...COMMON,
        preset: PRESET,
        layout: { type: 'string', enum: ['LR', 'TB', 'auto'] },
        mode: { type: 'string', enum: ['replace', 'append', 'create'] },
        title: STR,
        nodes: { type: 'array', items: { $ref: '#/$defs/node' } },
        edges: { type: 'array', items: { $ref: '#/$defs/edge' } },
      },
      $defs: { node: NODE_SCHEMA, edge: EDGE_SCHEMA },
    },
  },
  {
    name: 'patch',
    description:
      'Batch-edit by ops: add{label,shape?,tone?,group?,style?,id?,x?,y?,w?,h?}; update{id,label?,tone?,shape?,group?,style?}; connect{from,to,label?,kind?,tone?,style?,id?} (kind arrow|line|dashed|dotted|bi|elbow); remove{id|ids} (cascades); move{id,x,y} (group+reroute); restyle{id?|ids?|"all",tone?,style?}. Unknown ids -> warnings.',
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
      'Inspect a doc. detail summary(default): counts + capped nodes(id,label,shape)/edges(from,to); ids: flat ids; full: raw scene (debug). limit caps list length.',
    inputSchema: {
      type: 'object',
      properties: {
        ...COMMON,
        detail: { type: 'string', enum: ['summary', 'ids', 'full'] },
        limit: { type: 'integer', minimum: 1, maximum: 1000 },
      },
    },
  },
  {
    name: 'export',
    description:
      'Export a doc; metadata only. format md=.excalidraw.md, png/svg=headless render (bundled fonts). path workspace-relative (default exports/<doc>.<format>); scale 1-4; padding px.',
    inputSchema: {
      type: 'object',
      required: ['format'],
      properties: {
        ...COMMON,
        format: { type: 'string', enum: ['md', 'png', 'svg'] },
        path: STR,
        scale: { type: 'number', minimum: 1, maximum: 4 },
        padding: { type: 'number', minimum: 0, maximum: 200 },
      },
    },
  },
  {
    name: 'open',
    description:
      'Open live: browser returns canvas URL; obsidian asks the connected vault plugin to open/create the note; both does both.',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: { ...COMMON },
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
  switch (name) {
    case 'diagram': {
      if (!Array.isArray(a.nodes)) throw new ToolError('invalid_input', 'nodes is required and must be an array');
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
      if (a.detail !== undefined && !['summary', 'ids', 'full'].includes(a.detail)) throw new ToolError('invalid_input', 'detail must be summary, ids or full');
      if (a.limit !== undefined && (typeof a.limit !== 'number' || !Number.isFinite(a.limit) || a.limit < 1 || a.limit > 1000)) throw new ToolError('invalid_input', 'limit must be a number in [1, 1000]');
      return a;
    }
    case 'export': {
      if (!['md', 'png', 'svg'].includes(a.format)) throw new ToolError('invalid_input', 'format must be md, png or svg');
      if (a.path !== undefined && (typeof a.path !== 'string' || a.path.length === 0 || a.path.length > 300)) throw new ToolError('invalid_input', 'path must be a non-empty workspace-relative string');
      if (a.scale !== undefined && (typeof a.scale !== 'number' || !Number.isFinite(a.scale) || a.scale < 1 || a.scale > 4)) throw new ToolError('invalid_input', 'scale must be a number in [1, 4]');
      if (a.padding !== undefined && (typeof a.padding !== 'number' || !Number.isFinite(a.padding) || a.padding < 0 || a.padding > 200)) throw new ToolError('invalid_input', 'padding must be a number in [0, 200]');
      return a;
    }
    case 'open': {
      if (!['browser', 'obsidian', 'both'].includes(a.target)) throw new ToolError('invalid_input', 'target is required and must be browser, obsidian or both');
      return a;
    }
    default:
      throw new ToolError('unknown_tool', `Unknown tool "${name}"`, 404);
  }
}
