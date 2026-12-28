// Element inspection/filtering utilities used by the `scene` tool.
import { ToolError, type ExcalElement, type ExcalScene } from './types.ts';
import { isObj } from './scene.ts';

export interface BoundsRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SceneFilter {
  ids?: string[];
  text?: string;
  types?: string[];
  group?: string;
  frame?: string;
  bbox?: BoundsRect;
  includeDeleted?: boolean;
}

export interface QueryResult {
  elements: ExcalElement[];
  total: number;
}

const FILTER_KEYS = new Set(['ids', 'text', 'query', 'types', 'type', 'group', 'groupId', 'frame', 'frameId', 'bbox', 'includeDeleted']);

function parseBBox(raw: unknown): BoundsRect | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) {
    if (raw.length !== 4 || raw.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
      throw new ToolError('invalid_input', 'filter.bbox array must be [minX, minY, maxX, maxY]');
    }
    const [x1, y1, x2, y2] = raw as [number, number, number, number];
    const x = Math.min(x1, x2);
    const y = Math.min(y1, y2);
    const w = Math.abs(x2 - x1);
    const h = Math.abs(y2 - y1);
    return { x, y, w, h };
  }
  if (isObj(raw)) {
    const nums = ['x', 'y', 'w', 'h'];
    const x = raw.x !== undefined ? raw.x : raw.x1;
    const y = raw.y !== undefined ? raw.y : raw.y1;
    const w = raw.w !== undefined ? raw.w : raw.width;
    const h = raw.h !== undefined ? raw.h : raw.height;
    if ([x, y, w, h].some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
      throw new ToolError('invalid_input', 'filter.bbox object must have numeric x, y, w, h');
    }
    if ((w as number) < 0 || (h as number) < 0) throw new ToolError('invalid_input', 'filter.bbox w/h must be non-negative');
    void nums;
    return { x: x as number, y: y as number, w: w as number, h: h as number };
  }
  throw new ToolError('invalid_input', 'filter.bbox must be an array or {x,y,w,h} object');
}

export function normalizeSceneFilter(raw: unknown): SceneFilter {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) throw new ToolError('invalid_input', 'filter must be an object');
  for (const key of Object.keys(raw)) {
    if (!FILTER_KEYS.has(key)) {
      throw new ToolError('invalid_input', `filter.${key} is not supported (use ids, text, types, group, frame, bbox, includeDeleted)`);
    }
  }
  const out: SceneFilter = {};
  if (raw.ids !== undefined) {
    if (!Array.isArray(raw.ids) || raw.ids.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 128)) {
      throw new ToolError('invalid_input', 'filter.ids must be an array of non-empty strings');
    }
    if (raw.ids.length > 500) throw new ToolError('invalid_input', 'filter.ids supports at most 500 ids');
    out.ids = raw.ids as string[];
  }
  const text = raw.text !== undefined ? raw.text : raw.query;
  if (text !== undefined) {
    if (typeof text !== 'string' || text.length > 500) throw new ToolError('invalid_input', 'filter.text must be a string (max 500 chars)');
    if (text.trim().length > 0) out.text = text.trim();
  }
  let types: string[] | undefined;
  if (raw.types !== undefined) {
    if (!Array.isArray(raw.types) || raw.types.some((t) => typeof t !== 'string' || t.length === 0 || t.length > 64)) {
      throw new ToolError('invalid_input', 'filter.types must be an array of element type names');
    }
    if (raw.types.length > 50) throw new ToolError('invalid_input', 'filter.types supports at most 50 types');
    types = raw.types as string[];
  }
  if (raw.type !== undefined) {
    if (typeof raw.type !== 'string' || raw.type.length === 0 || raw.type.length > 64) throw new ToolError('invalid_input', 'filter.type must be a type name');
    types = [...(types ?? []), raw.type];
  }
  if (types && types.length > 0) out.types = types;
  const group = raw.group !== undefined ? raw.group : raw.groupId;
  if (group !== undefined) {
    if (typeof group !== 'string' || group.length === 0 || group.length > 128) throw new ToolError('invalid_input', 'filter.group must be a string');
    out.group = group;
  }
  const frame = raw.frame !== undefined ? raw.frame : raw.frameId;
  if (frame !== undefined) {
    if (typeof frame !== 'string' || frame.length === 0 || frame.length > 128) throw new ToolError('invalid_input', 'filter.frame must be a string');
    out.frame = frame;
  }
  if (raw.includeDeleted !== undefined) {
    if (typeof raw.includeDeleted !== 'boolean') throw new ToolError('invalid_input', 'filter.includeDeleted must be a boolean');
    out.includeDeleted = raw.includeDeleted;
  }
  out.bbox = parseBBox(raw.bbox);
  return out;
}

export function elementBox(el: ExcalElement): BoundsRect {
  if (Array.isArray(el.points) && el.points.length > 0 && (el.type === 'arrow' || el.type === 'line' || el.type === 'freedraw')) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const pt of el.points) {
      const x = el.x + Number(pt[0]);
      const y = el.y + Number(pt[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    if (Number.isFinite(minX)) {
      return { x: minX, y: minY, w: Math.max(0, maxX - minX), h: Math.max(0, maxY - minY) };
    }
    return { x: el.x, y: el.y, w: 0, h: 0 };
  }
  const x1 = Math.min(el.x, el.x + el.width);
  const y1 = Math.min(el.y, el.y + el.height);
  const x2 = Math.max(el.x, el.x + el.width);
  const y2 = Math.max(el.y, el.y + el.height);
  const angle = typeof el.angle === 'number' && Number.isFinite(el.angle) ? el.angle : 0;
  if (Math.abs(angle) < 1e-6) return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [px, py] of [[x1, y1], [x2, y1], [x2, y2], [x1, y2]] as Array<[number, number]>) {
    const dx = px - cx;
    const dy = py - cy;
    const rx = cx + dx * cos - dy * sin;
    const ry = cy + dx * sin + dy * cos;
    minX = Math.min(minX, rx);
    minY = Math.min(minY, ry);
    maxX = Math.max(maxX, rx);
    maxY = Math.max(maxY, ry);
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function overlaps(a: BoundsRect, b: BoundsRect, eps = 0): boolean {
  return a.x <= b.x + b.w + eps && a.x + a.w >= b.x - eps && a.y <= b.y + b.h + eps && a.y + a.h >= b.y - eps;
}

function textOf(el: ExcalElement): string {
  if (el.type === 'frame') return typeof el.name === 'string' ? el.name : '';
  return [el.text, el.rawText, el.originalText].filter((v) => typeof v === 'string' && v.length > 0).join('\n');
}

export function queryElements(scene: ExcalScene, filter: SceneFilter, limit = 50): QueryResult {
  const cap = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 50)));
  const activeById = new Map<string, ExcalElement>();
  for (const el of scene.elements) {
    if (!el.isDeleted) activeById.set(el.id, el);
  }
  const labelTextById = new Map<string, string[]>();
  for (const el of scene.elements) {
    if (el.isDeleted) continue;
    const cid = el.containerId;
    if (el.type === 'text' && cid) {
      const list = labelTextById.get(cid) ?? [];
      list.push(textOf(el));
      labelTextById.set(cid, list);
    }
  }
  const typeSet = filter.types && filter.types.length ? new Set(filter.types) : null;
  const idSet = filter.ids && filter.ids.length ? new Set(filter.ids) : null;
  const needle = filter.text ? filter.text.toLowerCase() : null;
  let remaining = cap;
  let total = 0;
  const elements: ExcalElement[] = [];
  for (const el of scene.elements) {
    if (!el || el.isDeleted) {
      if (!filter.includeDeleted) continue;
    }
    if (typeSet && !typeSet.has(el.type)) continue;
    if (idSet && !idSet.has(el.id)) continue;
    if (filter.frame !== undefined && el.frameId !== filter.frame) continue;
    if (filter.group !== undefined) {
      const groups = el.groupIds ?? [];
      const want = filter.group;
      if (!groups.includes(want) && !groups.includes(`g:${want}`)) continue;
    }
    if (filter.bbox) {
      const box = elementBox(el);
      if (!overlaps(box, filter.bbox, 0.01)) continue;
    }
    if (needle) {
      const hay = [
        el.id,
        el.type,
        el.name ?? '',
        textOf(el),
        ...(labelTextById.get(el.id) ?? []),
        el.customData ? JSON.stringify(el.customData) : '',
        el.fileId ?? '',
      ]
        .join('\n')
        .toLowerCase();
      if (!hay.includes(needle)) continue;
    }
    total++;
    if (remaining > 0) {
      elements.push(structuredClone(el));
      remaining--;
    }
  }
  return { elements, total };
}

/** Compact natural bounding box for a single element (delegates to scene helpers where possible). */
export function elementBoundsOrNull(el: ExcalElement): BoundsRect | null {
  const b = elementBox(el);
  if (![b.x, b.y, b.w, b.h].every(Number.isFinite)) return null;
  return b;
}

