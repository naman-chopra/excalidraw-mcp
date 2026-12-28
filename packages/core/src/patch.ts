// Batch `patch` operations: semantic edits, raw element authoring, geometry
// cleanup, z-order, grouping, duplication, locking and clear. Each op is
// atomic per element; per-op problems become compact warnings (explicit style
// errors are validated up-front). Unknown element properties survive.
import { ToolError, type ExcalElement, type ExcalScene, type PatchInput, type PatchOp, type StyleProps } from './types.ts';
import type { Preset, Tone } from './preset.ts';
import { cloneScene, assignIndices, sceneBounds, isObj } from './scene.ts';
import { blockId, nonceFor, seedFor, validateElementId } from './ids.ts';
import { measureTextBlock, normalizeFontFamily } from './text.ts';
import { sanitizeStyle, findTone, applyStyle } from './style.ts';
import {
  baseElement,
  computeEdgeGeometry,
  realizeNode,
  realizeEdge,
  rerouteBoundArrows,
  recenterBoundText,
  makeBoundLabel,
  refreshBoundLabel,
  translateElement,
  bumpElement,
  round2,
  allocId,
  exportAllocLabelId,
  resolveShape,
  normalizeEdgeAnchor,
  fixedPointFor,
  anchorFromFixedPoint,
  type BuildContext,
  type EdgeRouteOptions,
  type Point,
} from './diagram.ts';

export const MAX_PATCH_OPS = 200;
const OPS = new Set([
  'add', 'update', 'connect', 'remove', 'move', 'restyle',
  'raw', 'align', 'distribute', 'restack', 'duplicate', 'group', 'ungroup', 'lock', 'unlock', 'clear',
  'snapshot', 'import',
]);

const STYLE_KEYS = [
  'strokeColor', 'backgroundColor', 'fillStyle', 'strokeWidth', 'strokeStyle', 'roughness', 'opacity',
  'roundness', 'fontFamily', 'fontSize', 'textAlign', 'verticalAlign', 'startArrowhead', 'endArrowhead', 'angle',
] as const;

const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export interface PatchOutcome {
  scene: ExcalScene;
  applied: number;
  warnings: string[];
  removed: string[];
  createdIds: string[];
  changed: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function groupIdFor(group: string | undefined | null): string | null {
  if (!group) return null;
  return /^[A-Za-z0-9_-]{1,48}$/.test(group) ? `g:${group}` : `g:${blockId(group)}`;
}

function labelOf(el: ExcalElement, byId: Map<string, ExcalElement>): ExcalElement | undefined {
  for (const ref of el.boundElements ?? []) {
    if (ref.type === 'text') {
      const t = byId.get(ref.id);
      if (t && !t.isDeleted) return t;
    }
  }
  return undefined;
}

function parsePoint(raw: unknown): Point | null {
  if (Array.isArray(raw) && raw.length >= 2) {
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) return [x, y];
    return null;
  }
  if (isObj(raw)) {
    const x = Number(raw.x);
    const y = Number(raw.y);
    if (Number.isFinite(x) && Number.isFinite(y)) return [x, y];
  }
  return null;
}

function normalizePointsList(raw: unknown, label: string, min = 0): Point[] {
  if (!Array.isArray(raw)) throw new ToolError('invalid_input', `${label} must be an array of points`);
  if (raw.length > 10000) throw new ToolError('invalid_input', `${label} has too many points`);
  const out: Point[] = [];
  for (const p of raw) {
    const parsed = parsePoint(p);
    if (!parsed) throw new ToolError('invalid_input', `${label} contains an invalid point`);
    out.push([round2(parsed[0]), round2(parsed[1])]);
  }
  if (out.length < min) throw new ToolError('invalid_input', `${label} must have at least ${min} points`);
  return out;
}

function jsonSafe(value: unknown, label: string, maxBytes = 64 * 1024): unknown {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new ToolError('invalid_input', `${label} must be JSON-serializable`);
  }
  if (text === undefined) throw new ToolError('invalid_input', `${label} must be JSON-serializable`);
  const bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(text).length : text.length * 2;
  if (bytes > maxBytes) throw new ToolError('invalid_input', `${label} is too large`);
  return JSON.parse(text);
}

function validatePropsObject(raw: unknown, label: string): Record<string, any> {
  if (!isObj(raw)) throw new ToolError('invalid_input', `${label} must be an object`);
  for (const key of Object.keys(raw)) if (BAD_KEYS.has(key)) throw new ToolError('invalid_input', `${label} contains an unsafe key`);
  jsonSafe(raw, label);
  return raw as Record<string, any>;
}

function validateBinding(raw: unknown, label: string): any {
  if (raw === null) return null;
  if (!isObj(raw)) throw new ToolError('invalid_input', `${label} must be an object or null`);
  if (typeof raw.elementId !== 'string' || raw.elementId.length === 0 || raw.elementId.length > 128) {
    throw new ToolError('invalid_input', `${label}.elementId must be a non-empty string`);
  }
  const out: Record<string, any> = { ...raw };
  if (raw.focus !== undefined) {
    if (typeof raw.focus !== 'number' || !Number.isFinite(raw.focus)) throw new ToolError('invalid_input', `${label}.focus must be a number`);
  }
  if (raw.gap !== undefined) {
    if (typeof raw.gap !== 'number' || !Number.isFinite(raw.gap)) throw new ToolError('invalid_input', `${label}.gap must be a number`);
  }
  if (raw.fixedPoint !== undefined && raw.fixedPoint !== null) {
    if (!Array.isArray(raw.fixedPoint) || raw.fixedPoint.length !== 2 || raw.fixedPoint.some((n: unknown) => typeof n !== 'number' || !Number.isFinite(n))) {
      throw new ToolError('invalid_input', `${label}.fixedPoint must be [x,y] or null`);
    }
  }
  return out;
}

function validateBoundsProp(raw: unknown, label: string, min = 0, max = 1_000_000): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < min || raw > max) {
    throw new ToolError('invalid_input', `${label} must be a number in [${min}, ${max}]`);
  }
  return raw;
}

/** Build a label bound to an arrow/line. */
function makeArrowLabel(arrow: ExcalElement, label: string, preset: Preset, used: Set<string>, now: number, push: (el: ExcalElement) => void): ExcalElement {
  const id = exportAllocLabelId(arrow.id, used);
  const lbl = preset.edge.label;
  const lh = preset.typography.lineHeight ?? 1.25;
  const block = measureTextBlock(label, lbl.fontSize, normalizeFontFamily(lbl.fontFamily), undefined, lh);
  const pts = arrow.points ?? [];
  const last: Point = pts.length ? pts[pts.length - 1]! : [arrow.width, arrow.height];
  const abs: Point[] = pts.length ? pts.map(([px, py]) => [arrow.x + px, arrow.y + py] as Point) : [[arrow.x, arrow.y], [arrow.x + arrow.width, arrow.y + arrow.height]];
  let total = 0;
  const segs: number[] = [];
  for (let i = 1; i < abs.length; i++) {
    const d = Math.hypot(abs[i]![0] - abs[i - 1]![0], abs[i]![1] - abs[i - 1]![1]);
    segs.push(d);
    total += d;
  }
  let mx = arrow.x + last[0] / 2;
  let my = arrow.y + last[1] / 2;
  let remaining = total / 2;
  for (let i = 0; i < segs.length; i++) {
    const d = segs[i]!;
    if (remaining <= d || i === segs.length - 1) {
      const t = d === 0 ? 0 : clamp(remaining / d, 0, 1);
      mx = abs[i]![0] + (abs[i + 1]![0] - abs[i]![0]) * t;
      my = abs[i]![1] + (abs[i + 1]![1] - abs[i]![1]) * t;
      break;
    }
    remaining -= d;
  }
  const textEl: ExcalElement = {
    id,
    type: 'text',
    x: round2(mx - block.width / 2),
    y: round2(my - block.height / 2),
    width: round2(block.width),
    height: round2(block.height),
    angle: 0,
    strokeColor: lbl.color,
    backgroundColor: lbl.background ?? 'transparent',
    fillStyle: 'solid',
    strokeWidth: 1,
    strokeStyle: 'solid',
    roughness: typeof arrow.roughness === 'number' ? arrow.roughness : 1,
    opacity: typeof arrow.opacity === 'number' ? arrow.opacity : 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: 1,
    version: 1,
    versionNonce: nonceFor(id, 1),
    isDeleted: false,
    boundElements: null,
    updated: now,
    created: now,
    link: null,
    locked: false,
    text: block.lines.join('\n'),
    rawText: label,
    originalText: label,
    fontSize: lbl.fontSize,
    fontFamily: normalizeFontFamily(lbl.fontFamily),
    textAlign: 'center',
    verticalAlign: 'middle',
    containerId: arrow.id,
    autoResize: true,
    lineHeight: lh,
  };
  textEl.seed = nonceFor(id, 7) % 2147483646 + 1;
  push(textEl);
  arrow.boundElements = [...(arrow.boundElements ?? []).filter((r) => r.id !== id), { type: 'text', id }];
  return textEl;
}

function repositionArrowLabel(arrow: ExcalElement, textEl: ExcalElement): void {
  const pts = arrow.points ?? [];
  if (!pts.length) return;
  const abs: Point[] = pts.map(([px, py]) => [arrow.x + px, arrow.y + py] as Point);
  let total = 0;
  const segs: number[] = [];
  for (let i = 1; i < abs.length; i++) {
    const d = Math.hypot(abs[i]![0] - abs[i - 1]![0], abs[i]![1] - abs[i - 1]![1]);
    segs.push(d);
    total += d;
  }
  let remaining = total / 2;
  let mx = arrow.x + (pts[pts.length - 1]![0]) / 2;
  let my = arrow.y + (pts[pts.length - 1]![1]) / 2;
  for (let i = 0; i < segs.length; i++) {
    const d = segs[i]!;
    if (remaining <= d || i === segs.length - 1) {
      const t = d === 0 ? 0 : clamp(remaining / d, 0, 1);
      mx = abs[i]![0] + (abs[i + 1]![0] - abs[i]![0]) * t;
      my = abs[i]![1] + (abs[i + 1]![1] - abs[i]![1]) * t;
      break;
    }
    remaining -= d;
  }
  textEl.x = round2(mx - (textEl.width ?? 0) / 2);
  textEl.y = round2(my - (textEl.height ?? 0) / 2);
}

function defaultRawGeometry(type: string): { width: number; height: number; points?: Point[] } {
  switch (type) {
    case 'text': return { width: 100, height: 25 };
    case 'frame': return { width: 400, height: 300 };
    case 'image': return { width: 100, height: 100 };
    case 'arrow':
    case 'line':
    case 'freedraw': return { width: 100, height: 0, points: [[0, 0], [100, 0]] };
    case 'embeddable':
    case 'iframe':
    case 'magicframe': return { width: 240, height: 140 };
    default: return { width: 160, height: 90 };
  }
}

function validateRawElementSpec(raw: unknown, label: string): Record<string, any> {
  if (!isObj(raw)) throw new ToolError('invalid_input', `${label} must be an object`);
  for (const key of Object.keys(raw)) if (BAD_KEYS.has(key)) throw new ToolError('invalid_input', `${label} contains an unsafe key`);
  return raw;
}

function normalizeRawElement(spec: Record<string, any>, id: string, now: number, warnings: string[], label: string): ExcalElement {
  const type = typeof spec.type === 'string' && spec.type.length > 0 && spec.type.length <= 40 ? spec.type : '';
  if (!type || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(type)) throw new ToolError('invalid_input', `${label}.type must be a valid element type name`);
  const geom = defaultRawGeometry(type);
  const x = spec.x !== undefined ? validateBoundsProp(spec.x, `${label}.x`, -1_000_000, 1_000_000) : 0;
  const y = spec.y !== undefined ? validateBoundsProp(spec.y, `${label}.y`, -1_000_000, 1_000_000) : 0;
  const rawW = spec.width !== undefined ? spec.width : spec.w;
  const rawH = spec.height !== undefined ? spec.height : spec.h;
  const width = rawW !== undefined ? validateBoundsProp(rawW, `${label}.width`) : geom.width;
  const height = rawH !== undefined ? validateBoundsProp(rawH, `${label}.height`) : geom.height;
  const base = baseElement(id, type, now);
  const el: ExcalElement = base;
  el.x = x;
  el.y = y;
  el.width = width;
  el.height = height;
  // Apply styles through sanitizeStyle for validated color/enum/number fields.
  const styleSubset: Record<string, unknown> = {};
  for (const key of STYLE_KEYS) if (spec[key] !== undefined) styleSubset[key] = spec[key];
  if (Object.keys(styleSubset).length > 0) applyStyle(el, sanitizeStyle(styleSubset, `${label}.style`));
  if (spec.points !== undefined) {
    el.points = normalizePointsList(spec.points, `${label}.points`, type === 'line' || type === 'arrow' || type === 'freedraw' ? 2 : 0);
  } else if (geom.points) {
    if (type === 'arrow' || type === 'line') {
      el.points = [[0, 0], [round2(width), round2(height)]];
    } else if (type === 'freedraw') {
      el.points = [[0, 0], [round2(width), round2(height)]];
    } else {
      el.points = geom.points.map((p) => [p[0], p[1]]);
    }
  }
  if (type === 'text') {
    const raw = typeof spec.text === 'string' ? spec.text : typeof spec.originalText === 'string' ? spec.originalText : '';
    el.text = raw;
    el.rawText = typeof spec.rawText === 'string' ? spec.rawText : raw;
    el.originalText = typeof spec.originalText === 'string' ? spec.originalText : raw;
    el.fontSize = typeof el.fontSize === 'number' ? el.fontSize : 20;
    el.fontFamily = normalizeFontFamily(el.fontFamily ?? 5);
    el.textAlign = el.textAlign ?? 'left';
    el.verticalAlign = el.verticalAlign ?? 'top';
    el.lineHeight = typeof spec.lineHeight === 'number' && spec.lineHeight > 0 ? spec.lineHeight : 1.25;
    el.autoResize = spec.autoResize !== false;
    el.containerId = typeof spec.containerId === 'string' ? spec.containerId : null;
  }
  if (type === 'frame') {
    el.name = typeof spec.name === 'string' ? spec.name : null;
    el.roundness = null;
    el.backgroundColor = 'transparent';
  }
  if (spec.roundness !== undefined && type !== 'frame') {
    // sanitizeStyle already validates roundness if it was in STYLE_KEYS.
  }
  if (spec.groupIds !== undefined) {
    if (!Array.isArray(spec.groupIds) || spec.groupIds.some((g: unknown) => typeof g !== 'string' || g.length === 0 || g.length > 128)) {
      throw new ToolError('invalid_input', `${label}.groupIds must be an array of strings`);
    }
    el.groupIds = [...(spec.groupIds as string[])];
  }
  if (spec.frameId !== undefined) {
    if (spec.frameId !== null && (typeof spec.frameId !== 'string' || spec.frameId.length === 0 || spec.frameId.length > 128)) {
      throw new ToolError('invalid_input', `${label}.frameId must be a string or null`);
    }
    el.frameId = spec.frameId;
  }
  if (spec.containerId !== undefined) {
    if (spec.containerId !== null && (typeof spec.containerId !== 'string' || spec.containerId.length === 0 || spec.containerId.length > 128)) {
      throw new ToolError('invalid_input', `${label}.containerId must be a string or null`);
    }
    el.containerId = spec.containerId;
  }
  if (spec.boundElements !== undefined) {
    if (spec.boundElements !== null && (!Array.isArray(spec.boundElements) || spec.boundElements.some((r: any) => !isObj(r) || typeof r.id !== 'string' || typeof r.type !== 'string'))) {
      throw new ToolError('invalid_input', `${label}.boundElements must be null or [{id,type}]`);
    }
    el.boundElements = spec.boundElements ? (spec.boundElements as any[]).map((r) => ({ ...r })) : null;
  }
  if (spec.startBinding !== undefined) el.startBinding = validateBinding(spec.startBinding, `${label}.startBinding`);
  if (spec.endBinding !== undefined) el.endBinding = validateBinding(spec.endBinding, `${label}.endBinding`);
  if (spec.startArrowhead !== undefined) el.startArrowhead = spec.startArrowhead === null ? null : String(spec.startArrowhead);
  if (spec.endArrowhead !== undefined) el.endArrowhead = spec.endArrowhead === null ? null : String(spec.endArrowhead);
  if (spec.angle !== undefined) {
    // angle is already validated via STYLE_KEYS when present.
  }
  if (spec.elbowed !== undefined) {
    if (typeof spec.elbowed !== 'boolean') throw new ToolError('invalid_input', `${label}.elbowed must be boolean`);
    el.elbowed = spec.elbowed;
  }
  if (spec.locked !== undefined) {
    if (typeof spec.locked !== 'boolean') throw new ToolError('invalid_input', `${label}.locked must be boolean`);
    el.locked = spec.locked;
  }
  if (spec.isDeleted !== undefined) {
    if (typeof spec.isDeleted !== 'boolean') throw new ToolError('invalid_input', `${label}.isDeleted must be boolean`);
    el.isDeleted = spec.isDeleted;
  }
  if (spec.customData !== undefined) {
    if (spec.customData === null) el.customData = undefined;
    else el.customData = validatePropsObject(spec.customData, `${label}.customData`);
  }
  if (spec.link !== undefined) el.link = spec.link === null ? null : String(spec.link);
  if (type === 'image') {
    if (typeof spec.fileId === 'string') el.fileId = spec.fileId;
    else warnings.push(`raw:image-no-file:${id}`);
    el.status = typeof spec.status === 'string' ? spec.status : 'saved';
    el.scale = Array.isArray(spec.scale) && spec.scale.length === 2 ? [Number(spec.scale[0]) || 1, Number(spec.scale[1]) || 1] : [1, 1];
    el.crop = spec.crop ?? null;
  }
  if (type === 'freedraw') {
    el.pressures = Array.isArray(spec.pressures) ? [...spec.pressures] : [];
    el.simulatePressure = spec.simulatePressure !== false;
    el.lastCommittedPoint = spec.lastCommittedPoint ?? null;
    el.strokeWidth = typeof el.strokeWidth === 'number' && el.strokeWidth > 0 ? el.strokeWidth : 2;
  }
  // Copy any remaining custom/unknown properties (preserving unknown imported fields).
  const known = new Set([
    'id', 'type', 'x', 'y', 'width', 'height', 'w', 'h', 'points', 'text', 'rawText', 'originalText', 'name', 'roundness',
    'groupIds', 'frameId', 'containerId', 'boundElements', 'startBinding', 'endBinding', 'startArrowhead', 'endArrowhead',
    'elbowed', 'locked', 'isDeleted', 'customData', 'link', 'fileId', 'status', 'scale', 'crop', 'pressures',
    'simulatePressure', 'lastCommittedPoint', ...STYLE_KEYS,
  ]);
  for (const [k, v] of Object.entries(spec)) {
    if (known.has(k)) continue;
    if (BAD_KEYS.has(k)) continue;
    (el as any)[k] = v;
  }
  // Ensure timestamp/seed/version fields are sensible.
  if (typeof el.seed !== 'number' || !Number.isFinite(el.seed)) el.seed = seedFor(id);
  if (typeof el.version !== 'number' || !Number.isFinite(el.version) || el.version < 1) el.version = 1;
  if (typeof el.versionNonce !== 'number' || !Number.isFinite(el.versionNonce)) el.versionNonce = nonceFor(id, el.version);
  if (typeof el.updated !== 'number' || !Number.isFinite(el.updated)) el.updated = now;
  return el;
}

function fileRecord(id: string, raw: unknown): { id: string; dataURL: string; mimeType: string; created: number } {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) throw new ToolError('invalid_input', `file id "${id}" is invalid`);
  let dataURL: string | undefined;
  let mimeType: string | undefined;
  let created = Date.now();
  if (typeof raw === 'string') dataURL = raw;
  else if (isObj(raw)) {
    if (typeof raw.dataURL === 'string') dataURL = raw.dataURL;
    if (typeof raw.mimeType === 'string') mimeType = raw.mimeType;
    if (typeof raw.created === 'number' && Number.isFinite(raw.created)) created = raw.created;
  }
  if (!dataURL || !/^data:[a-zA-Z0-9.+/-]+;base64,/.test(dataURL)) throw new ToolError('invalid_input', `file "${id}" must provide a base64 data URL`);
  if (dataURL.length > 3 * 1024 * 1024) throw new ToolError('invalid_input', `file "${id}" is too large`);
  return { id, dataURL, mimeType: mimeType ?? (dataURL.match(/^data:([^;]+)/)?.[1] ?? 'application/octet-stream'), created };
}

function syncBindingRefs(
  scene: ExcalScene,
  el: ExcalElement,
  prev: { startId?: string; endId?: string; containerId?: string | null } | undefined,
  byId: Map<string, ExcalElement>,
  touch: (e: ExcalElement) => void,
): void {
  if (el.type === 'arrow' || el.type === 'line') {
    const curStart = el.startBinding?.elementId;
    const curEnd = el.endBinding?.elementId;
    for (const [oldId, newId] of [[prev?.startId, curStart], [prev?.endId, curEnd]] as Array<[string | undefined, string | undefined]>) {
      if (oldId && oldId !== newId) {
        const oldTarget = byId.get(oldId);
        if (oldTarget) {
          oldTarget.boundElements = (oldTarget.boundElements ?? []).filter((r) => !(r.type === 'arrow' && r.id === el.id));
          touch(oldTarget);
        }
      }
    }
    for (const targetId of [curStart, curEnd]) {
      if (!targetId) continue;
      const target = byId.get(targetId);
      if (!target) continue;
      const list = target.boundElements ?? [];
      if (!list.some((r) => r.type === 'arrow' && r.id === el.id)) {
        target.boundElements = [...list, { type: 'arrow', id: el.id }];
        touch(target);
      }
    }
  }
  if (el.type === 'text' || el.containerId) {
    const oldC = prev?.containerId;
    const newC = el.containerId ?? undefined;
    if (oldC && oldC !== newC) {
      const oldContainer = byId.get(oldC);
      if (oldContainer) {
        oldContainer.boundElements = (oldContainer.boundElements ?? []).filter((r) => !(r.type === 'text' && r.id === el.id));
        touch(oldContainer);
      }
    }
    if (newC) {
      const container = byId.get(newC);
      if (container && !(container.boundElements ?? []).some((r) => r.type === 'text' && r.id === el.id)) {
        container.boundElements = [...(container.boundElements ?? []), { type: 'text', id: el.id }];
        touch(container);
      }
    }
  }
}

/** Translate an element plus its bound text children/frame children by dx/dy. */
function translateWithChildren(
  scene: ExcalScene,
  byId: Map<string, ExcalElement>,
  root: ExcalElement,
  dx: number,
  dy: number,
  moved: Set<string>,
  touch: (e: ExcalElement) => void,
): void {
  const queue: ExcalElement[] = [root];
  const seen = new Set<string>([root.id]);
  while (queue.length) {
    const cur = queue.shift()!;
    if (cur.isDeleted) continue;
    if (!moved.has(cur.id)) {
      translateElement(cur, dx, dy);
      moved.add(cur.id);
      touch(cur);
    }
    for (const ref of cur.boundElements ?? []) {
      if (ref.type !== 'text') continue;
      const child = byId.get(ref.id);
      if (child && !child.isDeleted && !seen.has(child.id)) {
        seen.add(child.id);
        queue.push(child);
      }
    }
    if (cur.type === 'frame') {
      for (const child of scene.elements) {
        if (child.frameId === cur.id && !child.isDeleted && !seen.has(child.id)) {
          seen.add(child.id);
          queue.push(child);
        }
      }
    }
  }
}

function applyStyleList(style: StyleProps, textEl: ExcalElement | undefined): void {
  if (!textEl) return;
  if (style.fontFamily !== undefined) textEl.fontFamily = style.fontFamily;
  if (style.fontSize !== undefined) textEl.fontSize = style.fontSize;
  if (style.textAlign !== undefined) textEl.textAlign = style.textAlign;
  if (style.verticalAlign !== undefined) textEl.verticalAlign = style.verticalAlign;
  if (style.opacity !== undefined) textEl.opacity = style.opacity;
  if (style.roughness !== undefined) textEl.roughness = style.roughness;
}

export function applyPatch(inputScene: ExcalScene, input: PatchInput, preset: Preset, now: number): PatchOutcome {
  if (!Array.isArray(input.ops)) throw new ToolError('invalid_input', 'ops must be an array');
  if (input.ops.length > MAX_PATCH_OPS) throw new ToolError('invalid_input', `Too many ops (${input.ops.length}; limit ${MAX_PATCH_OPS})`);
  for (const [i, op] of input.ops.entries()) {
    if (!isObj(op) || typeof op.op !== 'string' || !OPS.has(op.op)) {
      throw new ToolError('invalid_input', `ops[${i}].op must be one of ${[...OPS].join('|')}`);
    }
    // Explicitly malformed styles are hard errors, not per-op warnings.
    if ((op as Record<string, unknown>).style !== undefined) sanitizeStyle((op as Record<string, unknown>).style, `ops[${i}].style`);
  }

  const scene = cloneScene(inputScene);
  const warnings: string[] = [];
  const removed: string[] = [];
  const createdIds: string[] = [];
  const newIds = new Set<string>();
  const modified = new Set<string>();
  const used = new Set<string>(scene.elements.map((e) => e.id));
  const byId = new Map<string, ExcalElement>(scene.elements.map((e) => [e.id, e]));
  let applied = 0;
  let dirty = false;

  const pushElement = (el: ExcalElement, isNew = true) => {
    scene.elements.push(el);
    byId.set(el.id, el);
    used.add(el.id);
    if (isNew) newIds.add(el.id);
  };
  const find = (id: unknown): ExcalElement | undefined => {
    if (typeof id !== 'string') return undefined;
    const el = byId.get(id);
    return el && !el.isDeleted ? el : undefined;
  };
  const touch = (el: ExcalElement) => {
    if (!newIds.has(el.id)) modified.add(el.id);
  };
  const warn = (...codes: string[]) => {
    for (const c of codes) if (c && !warnings.includes(c)) warnings.push(c);
  };
  const findIds = (op: Record<string, any>): string[] => {
    const raw = Array.isArray(op.ids) ? op.ids : op.id !== undefined ? [op.id] : [];
    return raw.filter((v: unknown): v is string => typeof v === 'string' && v.length > 0);
  };

  for (const [index, rawOp] of input.ops.entries()) {
    const op = rawOp as PatchOp & Record<string, any>;
    const opLabel = `op${index + 1}`;
    try {
      switch (op.op) {
        case 'add': {
          if (typeof op.label !== 'string') { warn(`${opLabel}:bad:label-required`); break; }
          let id: string | undefined;
          if (op.id !== undefined && op.id !== null && op.id !== '') {
            if (typeof op.id !== 'string') { warn(`${opLabel}:bad:id`); break; }
            const err = validateElementId(op.id);
            if (err) { warn(`${opLabel}:bad:id`); break; }
            if (used.has(op.id)) {
              warn(`exists:${op.id}`);
              break;
            }
            id = op.id;
          } else {
            id = allocId('n', used);
          }
          used.add(id);
          const active = scene.elements.filter((e) => !e.isDeleted);
          const bounds = sceneBounds(active);
          const place = bounds
            ? { x: bounds.x, y: bounds.y + bounds.h + preset.layout.nodeGap }
            : { x: preset.layout.padding, y: preset.layout.padding };
          const ctx: BuildContext = { preset, now, used, warnings };
          const res = realizeNode({ ...(op as any), id }, { ...ctx, place });
          for (const el of res.elements) {
            if (op.customData !== undefined && el.id === res.primaryId) el.customData = validatePropsObject(op.customData, `${opLabel}.customData`);
            if (op.locked !== undefined && el.id === res.primaryId) {
              if (typeof op.locked !== 'boolean') throw new ToolError('invalid_input', 'locked must be boolean');
              el.locked = op.locked;
            }
            if (op.frameId !== undefined && op.frameId !== null && el.id === res.primaryId) el.frameId = String(op.frameId);
            if (op.frameId === null && el.id === res.primaryId) el.frameId = null;
            pushElement(el);
          }
          createdIds.push(res.primaryId);
          applied++;
          dirty = true;
          break;
        }

        case 'update': {
          let el = find(op.id);
          if (el && el.type === 'text' && el.containerId) {
            const container = find(el.containerId);
            if (container) el = container;
          }
          if (!el) { warn(`no:${String(op.id)}`); break; }
          let changed = false;
          const hasStyle = op.style !== undefined;
          const style: StyleProps = hasStyle ? sanitizeStyle(op.style, `${opLabel}.style`) : {};
          const prevBindings = { startId: el.startBinding?.elementId, endId: el.endBinding?.elementId, containerId: el.containerId };
          if (op.label !== undefined) {
            if (typeof op.label !== 'string') throw new ToolError('invalid_input', 'label must be a string');
            const label = op.label.replace(/\r\n?/g, '\n');
            if (el.type === 'text') {
              const fontSize = typeof el.fontSize === 'number' ? el.fontSize : preset.typography.fontSize;
              const family = normalizeFontFamily(el.fontFamily ?? preset.typography.fontFamily);
              const lh = typeof el.lineHeight === 'number' ? el.lineHeight : (preset.typography.lineHeight ?? 1.25);
              const wrapW = typeof el.width === 'number' && el.width > 0 && el.autoResize === false ? el.width : undefined;
              const block = measureTextBlock(label, fontSize, family, wrapW, lh);
              el.text = label;
              el.rawText = label;
              el.originalText = label;
              el.width = round2(block.width);
              el.height = Math.max(1, block.height);
              changed = true;
            } else if (el.type === 'arrow' || el.type === 'line') {
              const textEl = labelOf(el, byId);
              const lh = preset.typography.lineHeight ?? 1.25;
              if (textEl) {
                const fontSize = typeof textEl.fontSize === 'number' ? textEl.fontSize : preset.edge.label.fontSize;
                const family = normalizeFontFamily(textEl.fontFamily ?? preset.edge.label.fontFamily);
                const block = measureTextBlock(label, fontSize, family, undefined, lh);
                textEl.originalText = label;
                textEl.rawText = label;
                textEl.text = block.lines.join('\n');
                textEl.width = round2(block.width);
                textEl.height = round2(block.height);
                if (label.length === 0) {
                  el.boundElements = (el.boundElements ?? []).filter((r) => r.id !== textEl.id);
                  scene.elements = scene.elements.filter((e) => e.id !== textEl.id);
                  byId.delete(textEl.id);
                } else {
                  repositionArrowLabel(el, textEl);
                  touch(textEl);
                }
                changed = true;
              } else if (label.length > 0) {
                const created = makeArrowLabel(el, label, preset, used, now, (t) => pushElement(t));
                created.strokeColor = findTone(preset, op.tone)?.text ?? preset.edge.label.color;
                createdIds.push(created.id);
                changed = true;
              }
            } else if (el.type === 'frame') {
              el.name = label;
              changed = true;
            } else if (['rectangle', 'ellipse', 'diamond', 'triangle'].includes(el.type)) {
              const textEl = labelOf(el, byId);
              if (textEl) {
                if (label.length === 0) {
                  el.boundElements = (el.boundElements ?? []).filter((r) => r.id !== textEl.id);
                  scene.elements = scene.elements.filter((e) => e.id !== textEl.id);
                  byId.delete(textEl.id);
                } else {
                  refreshBoundLabel(el, textEl, label, preset, now, { grow: true });
                  touch(textEl);
                }
                changed = true;
              } else if (label.length > 0) {
                const created = makeBoundLabel(el, label, preset, used, now);
                pushElement(created);
                createdIds.push(created.id);
                el.boundElements = [...(el.boundElements ?? []), { type: 'text', id: created.id }];
                if (op.tone !== undefined) {
                  const tone = findTone(preset, op.tone);
                  if (tone) created.strokeColor = tone.text;
                  else warn(`tone:${op.tone}`);
                }
                changed = true;
              }
            }
          }
          if (op.group !== undefined) {
            if (op.group === null || op.group === '') el.groupIds = [];
            else if (typeof op.group === 'string') el.groupIds = [groupIdFor(op.group)!];
            else throw new ToolError('invalid_input', 'group must be a string');
            changed = true;
          }
          if (op.shape !== undefined && ['rectangle', 'ellipse', 'diamond', 'triangle'].includes(el.type)) {
            const local: string[] = [];
            const resolved = resolveShape(op.shape, local);
            if (local.length) warn(...local);
            if (['rectangle', 'ellipse', 'diamond', 'triangle'].includes(resolved.kind)) {
              el.type = resolved.kind;
              const shapeCfg = preset.shape.shapes?.[resolved.canonical];
              if (shapeCfg?.roundness !== undefined) el.roundness = shapeCfg.roundness ? { ...shapeCfg.roundness } : null;
              else if (resolved.canonical === 'ellipse') el.roundness = null;
              changed = true;
            } else {
              warn(`shape:${String(op.shape)}`);
            }
          }
          if (op.tone !== undefined) {
            const tone = findTone(preset, typeof op.tone === 'string' ? op.tone : undefined);
            if (!tone) warn(`tone:${String(op.tone)}`);
            const use = tone ?? findTone(preset, undefined)!;
            if (el.type === 'text') el.strokeColor = use.text;
            else if (el.type === 'arrow' || el.type === 'line') {
              el.strokeColor = use.edge ?? use.stroke;
              const textEl = labelOf(el, byId);
              if (textEl) { textEl.strokeColor = use.text; touch(textEl); }
            } else if (el.type === 'frame') {
              el.strokeColor = use.stroke;
            } else {
              el.strokeColor = use.stroke;
              el.backgroundColor = use.fill;
              const textEl = labelOf(el, byId);
              if (textEl) { textEl.strokeColor = use.text; touch(textEl); }
            }
            changed = true;
          }
          if (hasStyle) {
            const textEl = labelOf(el, byId);
            if (el.type === 'arrow' || el.type === 'line') {
              applyLabelStyle(el, style);
              applyStyleList(style, textEl);
              if (textEl) touch(textEl);
            } else if (el.type === 'text') {
              applyStyle(el, style);
            } else if (['rectangle', 'ellipse', 'diamond', 'triangle'].includes(el.type)) {
              applyStyle(el, style);
              applyStyleList(style, textEl);
              if (textEl) touch(textEl);
            } else {
              applyStyle(el, style);
            }
            changed = true;
          }

          // Extended raw/geometry properties.
          if (op.locked !== undefined) {
            if (typeof op.locked !== 'boolean') throw new ToolError('invalid_input', 'locked must be a boolean');
            if ((el.locked ?? false) !== op.locked) { el.locked = op.locked; changed = true; }
          }
          if (op.customData !== undefined) {
            el.customData = op.customData === null ? undefined : validatePropsObject(op.customData, `${opLabel}.customData`);
            changed = true;
          }
          if (op.frameId !== undefined) {
            if (op.frameId !== null && typeof op.frameId !== 'string') throw new ToolError('invalid_input', 'frameId must be a string or null');
            el.frameId = op.frameId;
            changed = true;
          }
          if (op.containerId !== undefined) {
            if (op.containerId !== null && typeof op.containerId !== 'string') throw new ToolError('invalid_input', 'containerId must be a string or null');
            el.containerId = op.containerId;
            changed = true;
          }
          if (op.startBinding !== undefined) {
            el.startBinding = validateBinding(op.startBinding, `${opLabel}.startBinding`);
            changed = true;
          }
          if (op.endBinding !== undefined) {
            el.endBinding = validateBinding(op.endBinding, `${opLabel}.endBinding`);
            changed = true;
          }
          if (op.elbowed !== undefined) {
            if (typeof op.elbowed !== 'boolean') throw new ToolError('invalid_input', 'elbowed must be a boolean');
            el.elbowed = op.elbowed;
            changed = true;
          }
          if (op.props !== undefined) {
            const props = validatePropsObject(op.props, `${opLabel}.props`);
            const styleProps: Record<string, unknown> = {};
            for (const key of Object.keys(props)) {
              if (BAD_KEYS.has(key) || key === 'id') continue;
              if ((STYLE_KEYS as readonly string[]).includes(key)) styleProps[key] = props[key];
            }
            if (Object.keys(styleProps).length) applyStyle(el, sanitizeStyle(styleProps, `${opLabel}.props`));
            for (const [k, v] of Object.entries(props)) {
              if (BAD_KEYS.has(k) || k === 'id' || (STYLE_KEYS as readonly string[]).includes(k)) continue;
              if (k === 'customData') {
                el.customData = v === null ? undefined : validatePropsObject(v, `${opLabel}.props.customData`);
              } else {
                (el as any)[k] = v;
              }
            }
            changed = true;
          }
          if (op.points !== undefined) {
            if (!['arrow', 'line', 'freedraw'].includes(el.type)) throw new ToolError('invalid_input', 'points can only be set on arrow/line/freedraw elements');
            const pts = normalizePointsList(op.points, `${opLabel}.points`, 2);
            el.points = pts;
            const xs = pts.map((p) => p[0]);
            const ys = pts.map((p) => p[1]);
            el.width = round2(Math.max(...xs) - Math.min(...xs));
            el.height = round2(Math.max(...ys) - Math.min(...ys));
            changed = true;
          }
          if (op.w !== undefined || op.h !== undefined) {
            const nw = op.w !== undefined ? validateBoundsProp(op.w, `${opLabel}.w`, 1, 5000) : el.width;
            const nh = op.h !== undefined ? validateBoundsProp(op.h, `${opLabel}.h`, 1, 5000) : el.height;
            const oldW = el.width;
            const oldH = el.height;
            if (el.type === 'arrow' || el.type === 'line' || el.type === 'freedraw') {
              if (Array.isArray(el.points) && el.points.length) {
                const sx = oldW > 0 ? nw / oldW : 1;
                const sy = oldH > 0 ? nh / oldH : 1;
                el.points = el.points.map(([px, py]) => [round2(px * sx), round2(py * sy)]);
              }
            }
            el.width = round2(nw);
            el.height = round2(nh);
            const textEl = labelOf(el, byId);
            if (textEl) {
              if (textEl.autoResize === false) {
                textEl.width = Math.max(1, round2(nw - 10));
                textEl.height = Math.max(1, round2(nh - 10));
              }
              recenterBoundText(el, textEl);
              touch(textEl);
            }
            if (['arrow', 'line'].includes(el.type)) {
              const textEl2 = labelOf(el, byId);
              if (textEl2) { repositionArrowLabel(el, textEl2); touch(textEl2); }
            } else {
              rerouteBoundArrows(scene, new Set([el.id]), now);
            }
            changed = true;
          }
          if (op.x !== undefined || op.y !== undefined) {
            const nx = op.x !== undefined ? validateBoundsProp(op.x, `${opLabel}.x`, -1_000_000, 1_000_000) : el.x;
            const ny = op.y !== undefined ? validateBoundsProp(op.y, `${opLabel}.y`, -1_000_000, 1_000_000) : el.y;
            const dx = nx - el.x;
            const dy = ny - el.y;
            if (dx !== 0 || dy !== 0) {
              const moved = new Set<string>();
              translateWithChildren(scene, byId, el, dx, dy, moved, touch);
              el.x = round2(nx);
              el.y = round2(ny);
              // translateWithChildren already translated el once; fix x/y exactness is idempotent for the root.
              rerouteBoundArrows(scene, moved, now);
              changed = true;
            }
          }
          if (op.route !== undefined || op.startAnchor !== undefined || op.endAnchor !== undefined || op.waypoints !== undefined) {
            if (el.type !== 'arrow' && el.type !== 'line') throw new ToolError('invalid_input', 'route/anchors/waypoints apply to arrow or line elements');
            const fromEl = el.startBinding?.elementId ? find(el.startBinding.elementId) : undefined;
            const toEl = el.endBinding?.elementId ? find(el.endBinding.elementId) : undefined;
            if (!fromEl && !toEl) {
              warn(`route:not-bound:${el.id}`);
            } else {
              const fromBox = fromEl ? { x: fromEl.x, y: fromEl.y, width: fromEl.width, height: fromEl.height } : null;
              const toBox = toEl ? { x: toEl.x, y: toEl.y, width: toEl.width, height: toEl.height } : null;
              const fromId = fromEl?.id ?? '__from';
              const toId = toEl?.id ?? '__to';
              const a0 = fromBox ?? { x: el.x, y: el.y, width: 0, height: 0 };
              const b0 = toBox ?? { x: el.x + el.width, y: el.y + el.height, width: 0, height: 0 };
              // Reuse geometry helper through a temporary import-free computation: build edge geometry inline by calling realizeEdge? use compute function via helper below.
              const startAnchor = normalizeEdgeAnchor(op.startAnchor, warnings, 'startAnchor') ?? (el.startBinding ? anchorFromFixedPoint(el.startBinding.fixedPoint) : undefined);
              const endAnchor = normalizeEdgeAnchor(op.endAnchor, warnings, 'endAnchor') ?? (el.endBinding ? anchorFromFixedPoint(el.endBinding.fixedPoint) : undefined);
              let waypoints: Point[] | undefined;
              if (op.waypoints !== undefined) waypoints = normalizePointsList(op.waypoints, `${opLabel}.waypoints`, 0);
              const routeRaw = typeof op.route === 'string' ? op.route.toLowerCase() : undefined;
              const curved = routeRaw === 'curved' || routeRaw === 'curve';
              const elbowed = routeRaw === 'elbow' ? true : routeRaw === 'straight' ? false : el.elbowed === true;
              const geom = computeGeometryForUpdate(a0, b0, fromId, toId, elbowed && !curved, { startAnchor, endAnchor, waypoints, curved });
              el.x = round2(geom.start[0]);
              el.y = round2(geom.start[1]);
              el.width = round2(Math.abs(geom.end[0] - geom.start[0]));
              el.height = round2(Math.abs(geom.end[1] - geom.start[1]));
              el.points = geom.rel;
              el.elbowed = geom.elbowed;
              el.roundness = curved
                ? { type: 2 }
                : waypoints && waypoints.length
                  ? null
                  : routeRaw !== undefined
                    ? null
                    : el.roundness ?? null;
              if (fromEl && geom.startSide) el.startBinding = { ...(el.startBinding ?? { elementId: fromEl.id, focus: 0, gap: 4 }), elementId: fromEl.id, fixedPoint: fixedPointFor(geom.startSide) };
              if (fromEl && startAnchor === 'center') el.startBinding = { ...(el.startBinding ?? { elementId: fromEl.id, focus: 0, gap: 4 }), elementId: fromEl.id, fixedPoint: fixedPointFor('center') };
              if (toEl && geom.endSide) el.endBinding = { ...(el.endBinding ?? { elementId: toEl.id, focus: 0, gap: 4 }), elementId: toEl.id, fixedPoint: fixedPointFor(geom.endSide) };
              if (toEl && endAnchor === 'center') el.endBinding = { ...(el.endBinding ?? { elementId: toEl.id, focus: 0, gap: 4 }), elementId: toEl.id, fixedPoint: fixedPointFor('center') };
              const textEl = labelOf(el, byId);
              if (textEl) { repositionArrowLabel(el, textEl); touch(textEl); }
              changed = true;
            }
          }
          if (changed) {
            syncBindingRefs(scene, el, prevBindings, byId, touch);
            touch(el);
            applied++;
            dirty = true;
          } else if (op.label === undefined && op.tone === undefined && op.group === undefined && op.shape === undefined && !hasStyle
            && op.locked === undefined && op.customData === undefined && op.frameId === undefined && op.containerId === undefined
            && op.startBinding === undefined && op.endBinding === undefined && op.elbowed === undefined && op.props === undefined
            && op.points === undefined && op.w === undefined && op.h === undefined && op.x === undefined && op.y === undefined
            && op.route === undefined && op.startAnchor === undefined && op.endAnchor === undefined && op.waypoints === undefined) {
            warn(`${opLabel}:bad:empty-update`);
          } else {
            applied++;
          }
          break;
        }

        case 'connect': {
          const from = find(op.from);
          const to = find(op.to);
          const boxLike = (e: ExcalElement | undefined) => e && ['rectangle', 'ellipse', 'diamond', 'triangle', 'text', 'frame', 'image', 'embeddable', 'iframe', 'magicframe'].includes(e.type);
          if (!boxLike(from)) { warn(`no:${String(op.from)}`); break; }
          if (!boxLike(to)) { warn(`no:${String(op.to)}`); break; }
          let id: string | undefined;
          if (op.id !== undefined && op.id !== null && op.id !== '') {
            if (typeof op.id !== 'string') { warn(`${opLabel}:bad:id`); break; }
            const err = validateElementId(op.id);
            if (err) { warn(`${opLabel}:bad:id`); break; }
            if (used.has(op.id)) { warn(`exists:${op.id}`); break; }
            id = op.id;
          } else {
            id = allocId('e', used);
          }
          used.add(id);
          const res = realizeEdge(
            { ...(op as any), id, from: from!.id, to: to!.id },
            {
              preset,
              now,
              used,
              warnings,
              from: { id: from!.id, x: from!.x, y: from!.y, width: from!.width, height: from!.height },
              to: { id: to!.id, x: to!.x, y: to!.y, width: to!.width, height: to!.height },
            },
            {
              pushBound: (elementId, ref) => {
                const target = byId.get(elementId);
                if (!target) return;
                const list = target.boundElements ?? [];
                if (!list.some((r) => r.id === ref.id && r.type === ref.type)) {
                  target.boundElements = [...list, ref];
                  touch(target);
                }
              },
            },
          );
          for (const el of res.elements) pushElement(el);
          createdIds.push(...res.elements.map((e) => e.id));
          applied++;
          dirty = true;
          break;
        }

        case 'remove': {
          const ids = findIds(op);
          if (ids.length === 0) { warn(`${opLabel}:bad:remove-needs-id`); break; }
          const removing = new Set<string>();
          const queue: string[] = [];
          const addId = (id: string | undefined) => {
            if (!id || removing.has(id)) return;
            const el = byId.get(id);
            if (!el || el.isDeleted) return;
            removing.add(id);
            queue.push(id);
          };
          for (const id of ids) {
            const el = find(id);
            if (!el) { warn(`no:${id}`); continue; }
            addId(id);
          }
          for (let head = 0; head < queue.length; head++) {
            const cur = byId.get(queue[head]!)!;
            for (const ref of cur.boundElements ?? []) addId(ref.id);
            if (cur.type === 'frame') {
              for (const el of scene.elements) {
                if (!el.isDeleted && el.frameId === cur.id) {
                  el.frameId = null;
                  touch(el);
                }
              }
            }
            for (const other of scene.elements) {
              if (other.isDeleted || (other.type !== 'arrow' && other.type !== 'line')) continue;
              if (other.startBinding?.elementId === cur.id || other.endBinding?.elementId === cur.id) addId(other.id);
            }
          }
          if (removing.size === 0) break;
          for (const id of removing) removed.push(id);
          scene.elements = scene.elements.filter((e) => !removing.has(e.id));
          for (const id of removing) {
            byId.delete(id);
          }
          for (const el of scene.elements) {
            if (Array.isArray(el.boundElements) && el.boundElements.some((r) => removing.has(r.id))) {
              el.boundElements = el.boundElements.filter((r) => !removing.has(r.id));
              touch(el);
            }
            if (el.containerId && removing.has(el.containerId)) {
              el.containerId = null;
              touch(el);
            }
          }
          applied++;
          dirty = true;
          break;
        }

        case 'move': {
          const el = find(op.id);
          if (!el) { warn(`no:${String(op.id)}`); break; }
          if (typeof op.x !== 'number' || !Number.isFinite(op.x) || typeof op.y !== 'number' || !Number.isFinite(op.y)) {
            throw new ToolError('invalid_input', 'x and y must be numbers');
          }
          const dx = op.x - el.x;
          const dy = op.y - el.y;
          const moved = new Set<string>();
          const addMoved = (e: ExcalElement | undefined) => {
            if (e && !e.isDeleted && !moved.has(e.id)) moved.add(e.id);
          };
          addMoved(el);
          const groupIds = (el.groupIds ?? []).filter(Boolean);
          if (groupIds.length) {
            for (const other of scene.elements) {
              if (!other.isDeleted && (other.groupIds ?? []).some((g) => groupIds.includes(g))) addMoved(other);
            }
          }
          for (const id of [...moved]) {
            const cur = byId.get(id);
            if (!cur) continue;
            for (const ref of cur.boundElements ?? []) {
              const child = byId.get(ref.id);
              if (child && child.type === 'text') addMoved(child);
            }
            if (cur.type === 'frame') {
              for (const child of scene.elements) if (child.frameId === cur.id) addMoved(child);
            }
          }
          for (const id of moved) {
            const t = byId.get(id)!;
            translateElement(t, dx, dy);
            touch(t);
          }
          rerouteBoundArrows(scene, moved, now);
          applied++;
          dirty = true;
          break;
        }

        case 'restyle': {
          const style: StyleProps | undefined = op.style !== undefined ? sanitizeStyle(op.style, `${opLabel}.style`) : undefined;
          const hasTone = op.tone !== undefined;
          if (!hasTone && !style) { warn(`${opLabel}:bad:restyle-needs-tone-or-style`); break; }
          let targets: ExcalElement[] = [];
          if (op.ids === 'all') targets = scene.elements.filter((e) => !e.isDeleted);
          else if (Array.isArray(op.ids)) {
            for (const id of op.ids) {
              const t = find(id);
              if (t) targets.push(t);
              else warn(`no:${String(id)}`);
            }
          } else if (op.id !== undefined) {
            const t = find(op.id);
            if (t) targets.push(t);
            else { warn(`no:${String(op.id)}`); break; }
          } else {
            warn(`${opLabel}:bad:restyle-needs-id-or-ids`);
            break;
          }
          targets = [...new Set(targets)];
          if (targets.length === 0) break;
          let tone: Tone | undefined;
          if (hasTone) {
            tone = findTone(preset, typeof op.tone === 'string' ? op.tone : undefined);
            if (!tone) warn(`tone:${String(op.tone)}`);
            tone = tone ?? findTone(preset, undefined)!;
          }
          for (const el of targets) {
            const textEl = labelOf(el, byId);
            if (tone) {
              if (el.type === 'text') el.strokeColor = tone.text;
              else if (el.type === 'arrow' || el.type === 'line') {
                el.strokeColor = tone.edge ?? tone.stroke;
                if (textEl) { textEl.strokeColor = tone.text; touch(textEl); }
              } else if (el.type === 'frame') {
                el.strokeColor = tone.stroke;
              } else {
                el.strokeColor = tone.stroke;
                el.backgroundColor = tone.fill;
                if (textEl) { textEl.strokeColor = tone.text; touch(textEl); }
              }
            }
            if (style) {
              applyStyle(el, style);
              if (textEl) {
                applyStyleList(style, textEl);
                touch(textEl);
              }
            }
            touch(el);
          }
          applied++;
          dirty = true;
          break;
        }

        case 'raw': {
          const specsRaw: unknown[] = Array.isArray(op.elements) ? op.elements : op.element !== undefined ? [op.element] : [];
          if (specsRaw.length === 0) { warn(`${opLabel}:bad:raw-needs-element`); break; }
          if (specsRaw.length > 500) throw new ToolError('invalid_input', 'raw supports at most 500 elements per op');
          const fileEntries: Array<[string, unknown]> = [];
          if (op.files !== undefined) {
            if (!isObj(op.files)) throw new ToolError('invalid_input', 'files must be an object map');
            for (const [fid, fval] of Object.entries(op.files)) {
              if (BAD_KEYS.has(fid)) throw new ToolError('invalid_input', 'unsafe file id');
              fileEntries.push([fid, fval]);
            }
          }
          if (op.file !== undefined) {
            if (!isObj(op.file) || typeof op.file.id !== 'string') throw new ToolError('invalid_input', 'file must be an object with an id');
            fileEntries.push([op.file.id, op.file]);
          }
          for (const [fid, fval] of fileEntries) {
            const rec = fileRecord(fid, fval);
            scene.files = scene.files ?? {};
            scene.files[fid] = rec;
            dirty = true;
          }
          let rawApplied = 0;
          for (const [si, rawSpec] of specsRaw.entries()) {
            const spec = validateRawElementSpec(rawSpec, `${opLabel}.elements[${si}]`);
            let id: string;
            if (spec.id !== undefined && spec.id !== null && spec.id !== '') {
              if (typeof spec.id !== 'string') { warn(`${opLabel}:bad:id`); continue; }
              const err = validateElementId(spec.id);
              if (err) { warn(`${opLabel}:bad:id`); continue; }
              id = spec.id;
            } else {
              id = allocId('r', used);
            }
            const existing = byId.get(id);
            if (existing) {
              const prev = { startId: existing.startBinding?.elementId, endId: existing.endBinding?.elementId, containerId: existing.containerId };
              const replacement = normalizeRawElement({ ...spec, type: spec.type ?? existing.type, x: spec.x ?? existing.x, y: spec.y ?? existing.y, width: spec.width ?? spec.w ?? existing.width, height: spec.height ?? spec.h ?? existing.height }, id, now, warnings, `${opLabel}.elements[${si}]`);
              // Preserve existing unknown props unless explicitly overridden.
              const merged = { ...existing, ...replacement };
              // Restore fields not supplied so raw update doesn't reset omitted fields.
              for (const key of Object.keys(existing)) {
                if (spec[key] === undefined && key !== 'id') {
                  // Keep original unless the replacement default sequence should not overwrite it.
                  if (['width', 'height', 'x', 'y', 'type'].includes(key)) continue;
                  (merged as any)[key] = (existing as any)[key];
                }
              }
              Object.assign(existing, merged);
              existing.id = id;
              existing.version = (typeof existing.version === 'number' ? existing.version : 1) + 1;
              existing.versionNonce = nonceFor(id, existing.version);
              existing.updated = now;
              syncBindingRefs(scene, existing, prev, byId, touch);
              touch(existing);
              used.add(id);
              rawApplied++;
              dirty = true;
            } else {
              const el = normalizeRawElement(spec, id, now, warnings, `${opLabel}.elements[${si}]`);
              pushElement(el);
              createdIds.push(id);
              syncBindingRefs(scene, el, undefined, byId, touch);
              rawApplied++;
              dirty = true;
            }
          }
          if (rawApplied > 0) applied += rawApplied;
          break;
        }

        case 'align': {
          const alignment = String(op.alignment ?? '').toLowerCase();
          const valid = ['left', 'center', 'right', 'top', 'middle', 'bottom'];
          if (!valid.includes(alignment)) { warn(`${opLabel}:bad:alignment`); break; }
          const ids = findIds(op);
          const targets: ExcalElement[] = [];
          const seen = new Set<string>();
          for (const id of ids) {
            const el = find(id);
            if (el && !seen.has(el.id)) { seen.add(el.id); targets.push(el); }
            else if (!el) warn(`no:${id}`);
          }
          if (targets.length < 2) { warn(`${opLabel}:align:need-2-ids`); break; }
          const box = (el: ExcalElement) => ({ x: el.x, y: el.y, w: el.width, h: el.height });
          const boxes = targets.map(box);
          let deltas: Array<{ dx: number; dy: number }>;
          if (alignment === 'left') {
            const minX = Math.min(...boxes.map((b) => b.x));
            deltas = boxes.map((b) => ({ dx: minX - b.x, dy: 0 }));
          } else if (alignment === 'right') {
            const maxR = Math.max(...boxes.map((b) => b.x + b.w));
            deltas = boxes.map((b) => ({ dx: maxR - (b.x + b.w), dy: 0 }));
          } else if (alignment === 'center') {
            const minX = Math.min(...boxes.map((b) => b.x));
            const maxR = Math.max(...boxes.map((b) => b.x + b.w));
            const cx = (minX + maxR) / 2;
            deltas = boxes.map((b) => ({ dx: cx - (b.x + b.w / 2), dy: 0 }));
          } else if (alignment === 'top') {
            const minY = Math.min(...boxes.map((b) => b.y));
            deltas = boxes.map((b) => ({ dx: 0, dy: minY - b.y }));
          } else if (alignment === 'bottom') {
            const maxB = Math.max(...boxes.map((b) => b.y + b.h));
            deltas = boxes.map((b) => ({ dx: 0, dy: maxB - (b.y + b.h) }));
          } else {
            const minY = Math.min(...boxes.map((b) => b.y));
            const maxB = Math.max(...boxes.map((b) => b.y + b.h));
            const cy = (minY + maxB) / 2;
            deltas = boxes.map((b) => ({ dx: 0, dy: cy - (b.y + b.h / 2) }));
          }
          const moved = new Set<string>();
          targets.forEach((el, i) => {
            const { dx, dy } = deltas[i]!;
            if (dx !== 0 || dy !== 0) translateWithChildren(scene, byId, el, dx, dy, moved, touch);
          });
          if (moved.size === 0) { applied++; break; }
          rerouteBoundArrows(scene, moved, now);
          applied++;
          dirty = true;
          break;
        }

        case 'distribute': {
          const direction = String(op.direction ?? op.axis ?? '').toLowerCase();
          const horizontal = direction === 'horizontal' || direction === 'x';
          if (!horizontal && direction !== 'vertical' && direction !== 'y') { warn(`${opLabel}:bad:direction`); break; }
          const ids = findIds(op);
          const targets: ExcalElement[] = [];
          const seen = new Set<string>();
          for (const id of ids) {
            const el = find(id);
            if (el && !seen.has(el.id)) { seen.add(el.id); targets.push(el); }
            else if (!el) warn(`no:${id}`);
          }
          if (targets.length < 3) { warn(`${opLabel}:distribute:need-3-ids`); break; }
          const sorted = [...targets].sort((a, b) => (horizontal ? a.x - b.x : a.y - b.y) || a.id.localeCompare(b.id));
          const first = sorted[0]!;
          const last = sorted[sorted.length - 1]!;
          const start = horizontal ? first.x : first.y;
          const end = horizontal ? last.x + last.width : last.y + last.height;
          const totalSize = sorted.reduce((s, el) => s + (horizontal ? el.width : el.height), 0);
          const gap = (end - start - totalSize) / (sorted.length - 1);
          const moved = new Set<string>();
          let cursor = start;
          for (const el of sorted) {
            const size = horizontal ? el.width : el.height;
            const targetPos = cursor;
            const curPos = horizontal ? el.x : el.y;
            const delta = targetPos - curPos;
            if (Math.abs(delta) > 1e-6) {
              translateWithChildren(scene, byId, el, horizontal ? delta : 0, horizontal ? 0 : delta, moved, touch);
            }
            cursor += size + gap;
          }
          if (moved.size) rerouteBoundArrows(scene, moved, now);
          applied++;
          dirty = true;
          break;
        }

        case 'restack': {
          const ids = findIds(op);
          const direction = String(op.direction ?? '').toLowerCase();
          if (!['front', 'back', 'forward', 'backward'].includes(direction)) { warn(`${opLabel}:bad:direction`); break; }
          const active = scene.elements.filter((el) => !el.isDeleted);
          const deleted = scene.elements.filter((el) => el.isDeleted);
          const targets = active.filter((el) => ids.includes(el.id));
          if (targets.length === 0) { warn(`${opLabel}:restack:no-ids`); break; }
          const targetSet = new Set(targets.map((t) => t.id));
          let next = [...active];
          if (direction === 'front') next = [...active.filter((e) => !targetSet.has(e.id)), ...active.filter((e) => targetSet.has(e.id))];
          else if (direction === 'back') next = [...active.filter((e) => targetSet.has(e.id)), ...active.filter((e) => !targetSet.has(e.id))];
          else if (direction === 'forward') {
            for (let i = next.length - 2; i >= 0; i--) {
              if (targetSet.has(next[i]!.id) && !targetSet.has(next[i + 1]!.id)) {
                [next[i], next[i + 1]] = [next[i + 1]!, next[i]!];
              }
            }
          } else {
            for (let i = 1; i < next.length; i++) {
              if (targetSet.has(next[i]!.id) && !targetSet.has(next[i - 1]!.id)) {
                [next[i], next[i - 1]] = [next[i - 1]!, next[i]!];
              }
            }
          }
          const changedOrder = next.some((el, i) => el.id !== active[i]?.id);
          if (changedOrder) {
            scene.elements = [...next, ...deleted];
            assignIndices(scene.elements);
            for (const el of next) if (targetSet.has(el.id)) touch(el);
            dirty = true;
          }
          applied++;
          break;
        }

        case 'duplicate': {
          const ids = findIds(op);
          const offsetX = op.offsetX !== undefined ? validateBoundsProp(op.offsetX, `${opLabel}.offsetX`, -1_000_000, 1_000_000) : 20;
          const offsetY = op.offsetY !== undefined ? validateBoundsProp(op.offsetY, `${opLabel}.offsetY`, -1_000_000, 1_000_000) : 20;
          const seeds = ids.map(find).filter((e): e is ExcalElement => !!e);
          if (seeds.length === 0) { warn(`${opLabel}:duplicate:no-ids`); break; }
          const idMap = new Map<string, string>();
          const queue: string[] = [];
          for (const seed of seeds) {
            if (idMap.has(seed.id)) continue;
            idMap.set(seed.id, allocId('c', used));
            queue.push(seed.id);
          }
          // Include selected frames' children and bound text labels of all cloned containers/arrows.
          while (queue.length) {
            const curId = queue.shift()!;
            const cur = byId.get(curId);
            if (!cur || cur.isDeleted) continue;
            const add = (id: string | undefined) => {
              if (!id || idMap.has(id)) return;
              const target = byId.get(id);
              if (!target || target.isDeleted) return;
              idMap.set(id, allocId('c', used));
              queue.push(id);
            };
            for (const ref of cur.boundElements ?? []) if (ref.type === 'text') add(ref.id);
            // Hand-authored scenes may only set containerId without boundElements.
            for (const child of scene.elements) {
              if (!child.isDeleted && child.containerId === cur.id) add(child.id);
            }
            if (cur.type === 'frame') {
              for (const child of scene.elements) if (!child.isDeleted && child.frameId === cur.id) add(child.id);
            }
          }
          const cloned: ExcalElement[] = [];
          for (const [oldId, newId] of idMap) {
            const orig = byId.get(oldId);
            if (!orig) continue;
            const copy = structuredClone(orig) as ExcalElement;
            copy.id = newId;
            copy.x = round2(orig.x + offsetX);
            copy.y = round2(orig.y + offsetY);
            copy.seed = seedFor(newId);
            copy.version = 1;
            copy.versionNonce = nonceFor(newId, 1);
            copy.updated = now;
            copy.created = now;
            if (Array.isArray(copy.boundElements)) {
              copy.boundElements = copy.boundElements
                .filter((r) => r.type !== 'text' || idMap.has(r.id))
                .map((r) => ({ ...r, id: idMap.get(r.id) ?? r.id }));
            }
            if (copy.containerId && idMap.has(copy.containerId)) copy.containerId = idMap.get(copy.containerId)!;
            if (copy.frameId && idMap.has(copy.frameId)) copy.frameId = idMap.get(copy.frameId)!;
            if (copy.startBinding && idMap.has(copy.startBinding.elementId)) copy.startBinding = { ...copy.startBinding, elementId: idMap.get(copy.startBinding.elementId)! };
            if (copy.endBinding && idMap.has(copy.endBinding.elementId)) copy.endBinding = { ...copy.endBinding, elementId: idMap.get(copy.endBinding.elementId)! };
            if (Array.isArray(copy.groupIds) && copy.groupIds.length > 0) {
              copy.groupIds = copy.groupIds.map((g) => `g:${blockId(`dup:${newId}:${g}`)}`);
            }
            cloned.push(copy);
          }
          // Ensure container boundElements reference the cloned label even when the source omitted them.
          const clonedById = new Map(cloned.map((c) => [c.id, c]));
          for (const copy of cloned) {
            if (copy.type !== 'text' || !copy.containerId) continue;
            const container = clonedById.get(copy.containerId);
            if (!container) continue;
            const refs = container.boundElements ?? [];
            if (!refs.some((r) => r.id === copy.id && r.type === 'text')) {
              container.boundElements = [...refs, { type: 'text', id: copy.id }];
            }
          }
          for (const copy of cloned) {
            pushElement(copy);
            createdIds.push(copy.id);
          }
          applied++;
          dirty = true;
          break;
        }

        case 'group': {
          const ids = findIds(op);
          if (ids.length === 0) { warn(`${opLabel}:bad:group-needs-id`); break; }
          const nameRaw = op.group ?? op.name ?? op.id;
          let gid: string;
          if (typeof nameRaw === 'string' && nameRaw.length > 0) gid = groupIdFor(nameRaw)!;
          else {
            const existingGroups = new Set<string>();
            for (const el of scene.elements) for (const g of el.groupIds ?? []) existingGroups.add(g);
            let n = 1;
            while (existingGroups.has(`g:group${n}`)) n++;
            gid = `g:group${n}`;
          }
          let count = 0;
          for (const id of ids) {
            const el = find(id);
            if (!el) { warn(`no:${id}`); continue; }
            if (!(el.groupIds ?? []).includes(gid)) {
              el.groupIds = [...(el.groupIds ?? []), gid];
              touch(el);
              count++;
            }
          }
          if (count > 0) { applied++; dirty = true; }
          break;
        }

        case 'ungroup': {
          let count = 0;
          if (op.group !== undefined || (op.ids === undefined && op.id === undefined && op.name !== undefined)) {
            const gid = groupIdFor(String(op.group ?? op.name ?? op.id));
            if (!gid) { warn(`${opLabel}:bad:ungroup-needs-group-or-ids`); break; }
            for (const el of scene.elements) {
              if (!el.isDeleted && (el.groupIds ?? []).includes(gid)) {
                el.groupIds = (el.groupIds ?? []).filter((g) => g !== gid);
                touch(el);
                count++;
              }
            }
          } else {
            const ids = findIds(op);
            if (ids.length === 0) { warn(`${opLabel}:bad:ungroup-needs-group-or-ids`); break; }
            for (const id of ids) {
              const el = find(id);
              if (!el) { warn(`no:${id}`); continue; }
              if ((el.groupIds ?? []).length > 0) {
                el.groupIds = [];
                touch(el);
                count++;
              }
            }
          }
          if (count > 0) { applied++; dirty = true; }
          break;
        }

        case 'lock':
        case 'unlock': {
          const ids = findIds(op);
          if (ids.length === 0) { warn(`${opLabel}:bad:lock-needs-id`); break; }
          const value = op.op === 'lock' ? (op.locked === undefined ? true : op.locked === true) : false;
          let count = 0;
          for (const id of ids) {
            const el = find(id);
            if (!el) { warn(`no:${id}`); continue; }
            if (!!el.locked !== value) {
              el.locked = value;
              touch(el);
              count++;
            }
          }
          if (count > 0) { applied++; dirty = true; } else { applied++; }
          break;
        }

        case 'clear': {
          if (op.confirm !== true) { warn(`${opLabel}:clear:requires-confirm`); break; }
          const active = scene.elements.filter((el) => !el.isDeleted);
          for (const el of active) removed.push(el.id);
          scene.elements = [];
          byId.clear();
          applied++;
          dirty = true;
          break;
        }

        case 'snapshot':
        case 'import':
          // Handled by the daemon tool layer (needs async storage/file I/O).
          throw new ToolError('invalid_input', `${op.op} ops are handled by the daemon tool layer`);

        default:
          break;
      }
    } catch (err) {
      if (err instanceof ToolError) {
        warn(`${opLabel}:${err.code}:${err.message.slice(0, 120)}`);
      } else {
        warn(`${opLabel}:error:${err instanceof Error ? err.message.slice(0, 120) : 'failed'}`);
      }
    }
  }

  if (dirty) {
    for (const id of modified) {
      const el = byId.get(id);
      if (el && !el.isDeleted && !newIds.has(id)) bumpElement(el, now);
    }
    assignIndices(scene.elements);
  }

  return {
    scene,
    applied,
    warnings: [...new Set(warnings)],
    removed,
    createdIds,
    changed: dirty,
  };
}

function applyLabelStyle(el: ExcalElement, style: StyleProps): void {
  if (style.strokeColor !== undefined) el.strokeColor = style.strokeColor;
  if (style.strokeWidth !== undefined) el.strokeWidth = style.strokeWidth;
  if (style.strokeStyle !== undefined) el.strokeStyle = style.strokeStyle;
  if (style.roughness !== undefined) el.roughness = style.roughness;
  if (style.opacity !== undefined) el.opacity = style.opacity;
  if (style.roundness !== undefined) el.roundness = style.roundness ? { ...style.roundness } : null;
  if (style.startArrowhead !== undefined) el.startArrowhead = style.startArrowhead;
  if (style.endArrowhead !== undefined) el.endArrowhead = style.endArrowhead;
}

function computeGeometryForUpdate(
  from: { x: number; y: number; width: number; height: number },
  to: { x: number; y: number; width: number; height: number },
  fromId: string,
  toId: string,
  elbowed: boolean,
  route: EdgeRouteOptions,
) {
  return computeEdgeGeometry(from, to, fromId, toId, elbowed, route);
}

