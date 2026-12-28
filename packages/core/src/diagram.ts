// `diagram` builder: one-call node/edge batch -> native Excalidraw elements
// (containers with bound text, bound arrows with anchors/arrowheads, groups,
// optional title) laid out deterministically and styled from a preset.
import { ToolError, type DiagramInput, type EdgeSpec, type ExcalElement, type ExcalScene, type NodeSpec, type StyleProps } from './types.ts';
import type { Preset } from './preset.ts';
import { emptyAppState, emptyScene, cloneScene, activeElements, sceneBounds, assignIndices, isObj } from './scene.ts';
import { blockId, nonceFor, orderKey, seedFor, validateElementId } from './ids.ts';
import { measureTextBlock, measureTextWidth, normalizeFontFamily } from './text.ts';
import { sanitizeStyle, resolveNodeStyle, resolveEdgeVisuals } from './style.ts';
import { chooseDirection, layeredLayout, type LayoutNode } from './layout.ts';

export const MAX_NODES = 300;
export const MAX_EDGES = 600;
export const MAX_LABEL_CHARS = 2000;

const ELBOW_KINDS = new Set(['elbow']);
const EDGE_KINDS = new Set(['arrow', 'line', 'dashed', 'dotted', 'bi', 'elbow', 'curved']);

export interface BuildContext {
  preset: Preset;
  now: number;
  used: Set<string>;
  warnings: string[];
}

export type Point = [number, number];

function cleanLabel(label: unknown, where: string): string {
  if (typeof label !== 'string') throw new ToolError('invalid_input', `${where}: label must be a string`);
  if (label.length > MAX_LABEL_CHARS) throw new ToolError('invalid_input', `${where}: label exceeds ${MAX_LABEL_CHARS} characters`);
  return label.replace(/\r\n?/g, '\n');
}

function cleanOptionalId(id: unknown, where: string): string | undefined {
  if (id === undefined || id === null || id === '') return undefined;
  if (typeof id !== 'string') throw new ToolError('invalid_input', `${where}: id must be a string`);
  const err = validateElementId(id);
  if (err) throw new ToolError('invalid_input', `${where}: ${err}`);
  return id;
}

export function validateNodes(nodes: unknown): NodeSpec[] {
  if (!Array.isArray(nodes)) throw new ToolError('invalid_input', 'nodes must be an array');
  if (nodes.length > MAX_NODES) throw new ToolError('invalid_input', `Too many nodes (${nodes.length}; limit ${MAX_NODES})`);
  for (const [i, n] of nodes.entries()) {
    if (!isObj(n)) throw new ToolError('invalid_input', `nodes[${i}] must be an object`);
    cleanLabel(n.label, `nodes[${i}]`);
  }
  return nodes as NodeSpec[];
}

export function validateEdges(edges: unknown): EdgeSpec[] {
  if (edges === undefined) return [];
  if (!Array.isArray(edges)) throw new ToolError('invalid_input', 'edges must be an array');
  if (edges.length > MAX_EDGES) throw new ToolError('invalid_input', `Too many edges (${edges.length}; limit ${MAX_EDGES})`);
  for (const [i, e] of edges.entries()) {
    if (!isObj(e)) throw new ToolError('invalid_input', `edges[${i}] must be an object`);
    if (typeof e.from !== 'string' || typeof e.to !== 'string') throw new ToolError('invalid_input', `edges[${i}]: from and to must be element ids`);
    if (e.label !== undefined) cleanLabel(e.label, `edges[${i}]`);
  }
  return edges as EdgeSpec[];
}

function allocId(prefix: 'n' | 'e' | 't' | 'r' | 'g' | 'c', used: Set<string>): string {
  for (let i = 1; ; i++) {
    const id = `${prefix}${i}`;
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
  }
}

function allocLabelId(containerId: string, used: Set<string>): string {
  let attempt = 0;
  for (;;) {
    const id = blockId(attempt === 0 ? `${containerId}:label` : `${containerId}:label:${attempt}`);
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
    attempt++;
  }
}

export function baseElement(id: string, type: string, now: number): ExcalElement {
  return {
    id,
    type,
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    angle: 0,
    strokeColor: '#1e1e1e',
    backgroundColor: 'transparent',
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: 'solid',
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: seedFor(id),
    version: 1,
    versionNonce: nonceFor(id, 1),
    isDeleted: false,
    boundElements: null,
    updated: now,
    created: now,
    link: null,
    locked: false,
    index: orderKey(0),
  };
}

function bump(el: ExcalElement, now: number): void {
  el.version = (typeof el.version === 'number' ? el.version : 1) + 1;
  el.versionNonce = nonceFor(el.id, el.version);
  el.updated = now;
  if (typeof el.seed !== 'number') el.seed = seedFor(el.id);
}

export interface ResolvedShape {
  kind: 'rectangle' | 'ellipse' | 'diamond' | 'triangle' | 'text' | 'frame';
  canonical: string;
}

export function resolveShape(shape: string | undefined, warnings: string[]): ResolvedShape {
  const raw = (shape ?? 'box').toLowerCase();
  switch (raw) {
    case 'box': case 'rectangle': case 'rect': return { kind: 'rectangle', canonical: 'box' };
    case 'round': case 'roundrect': case 'rounded': return { kind: 'rectangle', canonical: 'round' };
    case 'ellipse': case 'circle': case 'oval': return { kind: 'ellipse', canonical: 'ellipse' };
    case 'diamond': case 'decision': return { kind: 'diamond', canonical: 'diamond' };
    case 'triangle': return { kind: 'triangle', canonical: 'triangle' };
    case 'text': case 'plain': return { kind: 'text', canonical: 'text' };
    case 'frame': return { kind: 'frame', canonical: 'frame' };
    // A panel is a rounded, fillable rectangle container (Excalidraw frames
    // themselves are always unfilled, square outlines).
    case 'panel': case 'section': return { kind: 'rectangle', canonical: 'panel' };
    default:
      warnings.push(`shape:${raw}`);
      return { kind: 'rectangle', canonical: 'box' };
  }
}

function groupIdFor(group: string | undefined): string | null {
  if (!group) return null;
  return /^[A-Za-z0-9_-]{1,48}$/.test(group) ? `g:${group}` : `g:${blockId(group)}`;
}

interface TextElementInput {
  id: string;
  x: number;
  y: number;
  text: string; // raw label
  wrapped: string;
  width: number;
  height: number;
  style: StyleProps;
  opacity: number;
  groupIds: string[];
  now: number;
  containerId?: string | null;
  textAlign: 'left' | 'center' | 'right';
  verticalAlign: 'top' | 'middle' | 'bottom';
  fontSize: number;
  fontFamily: number;
  lineHeight: number;
}

function makeTextElement(input: TextElementInput): ExcalElement {
  const el = baseElement(input.id, 'text', input.now);
  el.x = input.x;
  el.y = input.y;
  el.width = input.width;
  el.height = input.height;
  el.strokeColor = input.style.strokeColor ?? '#1e1e1e';
  el.backgroundColor = input.style.backgroundColor ?? 'transparent';
  el.fillStyle = 'solid';
  el.strokeWidth = 1;
  el.strokeStyle = 'solid';
  el.roughness = input.style.roughness ?? 1;
  el.opacity = input.opacity;
  el.roundness = null;
  el.groupIds = [...input.groupIds];
  el.text = input.wrapped;
  el.rawText = input.text;
  el.originalText = input.text;
  el.fontSize = input.fontSize;
  el.fontFamily = input.fontFamily;
  el.textAlign = input.textAlign;
  el.verticalAlign = input.verticalAlign;
  el.containerId = input.containerId ?? null;
  el.autoResize = true;
  el.lineHeight = input.lineHeight;
  return el;
}

export interface RealizeNodeResult {
  node: NodeSpec & { id: string };
  elements: ExcalElement[];
  primaryId: string;
  size: { width: number; height: number };
}

export interface RealizeContext extends BuildContext {
  /** Layout placement to apply (top-left x/y) unless the node pins its own position. */
  place?: { x: number; y: number };
}

/** Create the elements for one node spec. Node ids must already be allocated in ctx.used. */
export function realizeNode(spec: NodeSpec & { id: string }, ctx: RealizeContext): RealizeNodeResult {
  const { preset } = ctx;
  const warnings: string[] = [];
  const overrides = sanitizeStyle(spec.style, `node ${spec.id}.style`);
  const shape = resolveShape(spec.shape, warnings);
  ctx.warnings.push(...warnings);
  const label = cleanLabel(spec.label, `node ${spec.id}`);
  const groupId = groupIdFor(spec.group);
  const groupIds = groupId ? [groupId] : [];
  const isText = shape.kind === 'text';
  const isFrame = shape.kind === 'frame';
  const resolved = resolveNodeStyle(preset, shape.canonical, spec.tone, overrides);
  ctx.warnings.push(...resolved.warnings);
  const typ = preset.typography;
  const fontSize = resolved.text.fontSize ?? typ.fontSize;
  const fontFamily = normalizeFontFamily(resolved.text.fontFamily ?? typ.fontFamily);
  const lineHeight = typ.lineHeight ?? 1.25;
  const pad = preset.shape.padding;
  const textColor = resolved.text.strokeColor ?? '#1e1e1e';

  const pinnedX = typeof spec.x === 'number' && Number.isFinite(spec.x) ? spec.x : undefined;
  const pinnedY = typeof spec.y === 'number' && Number.isFinite(spec.y) ? spec.y : undefined;
  const hasPin = pinnedX !== undefined && pinnedY !== undefined;
  const originX = hasPin ? pinnedX : (ctx.place?.x ?? 0);
  const originY = hasPin ? pinnedY : (ctx.place?.y ?? 0);

  if (isText) {
    const explicitW = typeof spec.w === 'number' && spec.w > 0 ? spec.w : undefined;
    const block = measureTextBlock(label, fontSize, fontFamily, explicitW, lineHeight);
    const width = explicitW ?? Math.max(20, Math.ceil(block.width));
    const height = Math.max(1, block.height);
    const textAlign = overrides.textAlign ?? 'left';
    const el = makeTextElement({
      id: spec.id,
      x: originX,
      y: originY,
      text: label,
      wrapped: label,
      width,
      height,
      style: { ...resolved.text, strokeColor: textColor, roughness: overrides.roughness ?? preset.shape.roughness },
      opacity: resolved.container.opacity ?? 100,
      groupIds,
      now: ctx.now,
      textAlign,
      verticalAlign: overrides.verticalAlign ?? 'top',
      fontSize,
      fontFamily,
      lineHeight,
    });
    return { node: spec, elements: [el], primaryId: spec.id, size: { width, height } };
  }

  if (isFrame) {
    const nameW = measureTextWidth(label, fontSize, fontFamily);
    const width = typeof spec.w === 'number' && spec.w > 0 ? spec.w : Math.max(preset.shape.minWidth, Math.ceil(nameW) + 48);
    const height = typeof spec.h === 'number' && spec.h > 0 ? spec.h : Math.max(180, preset.shape.minHeight * 2);
    const el = baseElement(spec.id, 'frame', ctx.now);
    el.x = originX;
    el.y = originY;
    el.width = width;
    el.height = height;
    el.name = label;
    el.groupIds = groupIds;
    applyStyle(el, resolved.container);
    // Excalidraw frames are always square, unfilled outlines. If the caller asked
    // for a fill or rounded corners they probably want a `panel` node instead.
    const wantsFill = overrides.backgroundColor !== undefined && overrides.backgroundColor.toLowerCase() !== 'transparent';
    const wantsRound = overrides.roundness !== undefined && overrides.roundness !== null;
    if (wantsFill || wantsRound) ctx.warnings.push('frame:outline-only-use-panel');
    el.roundness = null;
    el.backgroundColor = 'transparent';
    return { node: spec, elements: [el], primaryId: spec.id, size: { width, height } };
  }

  // Container shapes: rectangle (box/round), ellipse, diamond.
  const explicitW = typeof spec.w === 'number' && spec.w > 0 ? Math.min(spec.w, 5000) : undefined;
  const explicitH = typeof spec.h === 'number' && spec.h > 0 ? Math.min(spec.h, 5000) : undefined;
  const naturalW = measureTextWidth(label, fontSize, fontFamily);
  const spread = shape.kind === 'ellipse' ? 1.35 : shape.kind === 'diamond' ? 1.7 : shape.kind === 'triangle' ? 1.7 : 1;
  let width = explicitW ?? Math.max(preset.shape.minWidth, Math.ceil(naturalW * spread + 2 * pad.x));
  width = Math.max(20, width);
  const innerW = Math.max(20, shape.kind === 'ellipse' ? (width - 2 * pad.x) * 0.78 : shape.kind === 'diamond' ? (width - 2 * pad.x) * 0.58 : shape.kind === 'triangle' ? (width - 2 * pad.x) * 0.58 : width - 2 * pad.x);
  const block = measureTextBlock(label, fontSize, fontFamily, innerW, lineHeight);
  let height = explicitH ?? Math.max(preset.shape.minHeight, Math.ceil(block.height + 2 * pad.y));
  height = Math.max(20, height);

  const container = baseElement(spec.id, shape.kind, ctx.now);
  container.x = originX;
  container.y = originY;
  container.width = width;
  container.height = height;
  container.groupIds = groupIds;
  applyStyle(container, resolved.container);
  if (shape.kind === 'ellipse' && overrides.roundness === undefined) container.roundness = null;

  let elements: ExcalElement[] = [container];
  if (label.length > 0) {
    const labelId = allocLabelId(spec.id, ctx.used);
    const textAlign = (overrides.textAlign ?? resolved.text.textAlign ?? 'center') as 'left' | 'center' | 'right';
    const verticalAlign = (overrides.verticalAlign ?? resolved.text.verticalAlign ?? 'middle') as 'top' | 'middle' | 'bottom';
    let tx = originX + (width - block.width) / 2;
    if (textAlign === 'left') tx = originX + pad.x;
    else if (textAlign === 'right') tx = originX + width - pad.x - block.width;
    let ty = originY + (height - block.height) / 2;
    if (verticalAlign === 'top') ty = originY + pad.y;
    else if (verticalAlign === 'bottom') ty = originY + height - pad.y - block.height;
    tx = clamp(tx, originX, Math.max(originX, originX + width - block.width));
    ty = clamp(ty, originY, Math.max(originY, originY + height - block.height));
    const textEl = makeTextElement({
      id: labelId,
      x: round2(tx),
      y: round2(ty),
      text: label,
      wrapped: block.lines.join('\n'),
      width: round2(block.width),
      height: round2(block.height),
      style: { ...resolved.text, strokeColor: textColor },
      opacity: overrides.opacity ?? container.opacity ?? 100,
      groupIds,
      now: ctx.now,
      containerId: spec.id,
      textAlign,
      verticalAlign,
      fontSize,
      fontFamily,
      lineHeight,
    });
    container.boundElements = [{ type: 'text', id: labelId }];
    elements = [container, textEl];
  }
  return { node: spec, elements, primaryId: spec.id, size: { width, height } };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function applyStyle(el: ExcalElement, style: StyleProps): void {
  if (style.strokeColor !== undefined) el.strokeColor = style.strokeColor;
  if (style.backgroundColor !== undefined) el.backgroundColor = style.backgroundColor;
  if (style.fillStyle !== undefined) el.fillStyle = style.fillStyle;
  if (style.strokeWidth !== undefined) el.strokeWidth = style.strokeWidth;
  if (style.strokeStyle !== undefined) el.strokeStyle = style.strokeStyle;
  if (style.roughness !== undefined) el.roughness = style.roughness;
  if (style.opacity !== undefined) el.opacity = style.opacity;
  if (style.roundness !== undefined) el.roundness = style.roundness ? { ...style.roundness } : null;
  if (style.angle !== undefined) el.angle = style.angle;
}

// ---------------------------------------------------------------------------
// Geometry / anchors

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function centerOf(el: Box): Point {
  return [el.x + el.width / 2, el.y + el.height / 2];
}

export type Side = 'left' | 'right' | 'top' | 'bottom';
export type EdgeAnchor = Side | 'center';
export const EDGE_ANCHORS: EdgeAnchor[] = ['left', 'right', 'top', 'bottom', 'center'];

export function normalizeEdgeAnchor(raw: unknown, warnings: string[], code = 'anchor'): EdgeAnchor | undefined {
  if (raw === undefined || raw === null || raw === '' || raw === 'auto') return undefined;
  if (typeof raw === 'string') {
    const s = raw.toLowerCase();
    if ((EDGE_ANCHORS as string[]).includes(s)) return s as EdgeAnchor;
  }
  warnings.push(`${code}:${String(raw)}`);
  return undefined;
}

export function anchorOn(el: Box, side: Side, gap: number): Point {
  switch (side) {
    case 'left': return [el.x - gap, el.y + el.height / 2];
    case 'right': return [el.x + el.width + gap, el.y + el.height / 2];
    case 'top': return [el.x + el.width / 2, el.y - gap];
    case 'bottom': return [el.x + el.width / 2, el.y + el.height + gap];
  }
}

export function anchorPointOn(el: Box, side: EdgeAnchor, gap: number): Point {
  if (side === 'center') return [el.x + el.width / 2, el.y + el.height / 2];
  return anchorOn(el, side, gap);
}

export function fixedPointFor(side: EdgeAnchor): [number, number] {
  switch (side) {
    case 'left': return [0, 0.5];
    case 'right': return [1, 0.5];
    case 'top': return [0.5, 0];
    case 'bottom': return [0.5, 1];
    case 'center': return [0.5, 0.5];
  }
}

/** Infer an edge anchor from an Excalidraw binding fixedPoint, or undefined. */
export function anchorFromFixedPoint(fp: unknown): EdgeAnchor | undefined {
  if (!Array.isArray(fp) || fp.length < 2) return undefined;
  const x = Number(fp[0]);
  const y = Number(fp[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  if (Math.abs(x - 0) < 0.05 && Math.abs(y - 0.5) < 0.05) return 'left';
  if (Math.abs(x - 1) < 0.05 && Math.abs(y - 0.5) < 0.05) return 'right';
  if (Math.abs(x - 0.5) < 0.05 && Math.abs(y - 0) < 0.05) return 'top';
  if (Math.abs(x - 0.5) < 0.05 && Math.abs(y - 1) < 0.05) return 'bottom';
  if (Math.abs(x - 0.5) < 0.05 && Math.abs(y - 0.5) < 0.05) return 'center';
  return undefined;
}

export function nearestSide(el: Box, toward: Point): Side {
  const [cx, cy] = centerOf(el);
  const dx = toward[0] - cx;
  const dy = toward[1] - cy;
  const nx = dx / Math.max(1, el.width / 2);
  const ny = dy / Math.max(1, el.height / 2);
  if (Math.abs(nx) >= Math.abs(ny)) return nx >= 0 ? 'right' : 'left';
  return ny >= 0 ? 'bottom' : 'top';
}

export interface EdgeGeometry {
  start: Point;
  end: Point;
  rel: Point[];
  startSide: EdgeAnchor | null;
  endSide: EdgeAnchor | null;
  elbowed: boolean;
  curved: boolean;
}

export interface EdgeRouteOptions {
  startAnchor?: EdgeAnchor | null;
  endAnchor?: EdgeAnchor | null;
  /** Absolute canvas-coordinate waypoints between the two anchors. */
  waypoints?: Point[] | null;
  /** Smooth curve through the start/control/end points (three-point curve when no waypoints are given). */
  curved?: boolean;
}

const ANCHOR_GAP = 4;

function roundPoint(p: Point): Point {
  return [round2(p[0]), round2(p[1])];
}

export function computeEdgeGeometry(
  from: Box | null,
  to: Box | null,
  fromId: string,
  toId: string,
  elbowed: boolean,
  route: EdgeRouteOptions = {},
): EdgeGeometry {
  const curved = route.curved === true;
  if (from && to && fromId === toId) {
    // Self loop: leave the right side, loop above, re-enter the top.
    const start = anchorOn(from, 'right', ANCHOR_GAP);
    const end = anchorOn(from, 'top', ANCHOR_GAP);
    const reach = Math.max(36, from.height / 2 + 28);
    const p1: Point = [start[0] + 40, start[1]];
    const p2: Point = [start[0] + 40, end[1] - reach + 24];
    const p3: Point = [end[0] + 20, end[1] - reach + 24];
    const p4: Point = [end[0], end[1] - reach + 24];
    const p5: Point = [end[0], end[1]];
    const abs = [start, p1, p2, p3, p4, p5];
    const rel: Point[] = abs.map((p) => [round2(p[0] - start[0]), round2(p[1] - start[1])]);
    return { start, end, rel, startSide: 'right', endSide: 'top', elbowed: false, curved: false };
  }
  const a: Box = from ?? { x: 0, y: 0, width: 0, height: 0 };
  const b: Box = to ?? { x: 0, y: 0, width: 0, height: 0 };
  const [acx, acy] = centerOf(a);
  const [bcx, bcy] = centerOf(b);
  const dx = bcx - acx;
  const dy = bcy - acy;
  const horizontal = Math.abs(dx) >= Math.abs(dy);
  const autoStart: Side = horizontal ? (dx >= 0 ? 'right' : 'left') : dy >= 0 ? 'bottom' : 'top';
  const autoEnd: Side = horizontal ? (dx >= 0 ? 'left' : 'right') : dy >= 0 ? 'top' : 'bottom';
  const startSide: EdgeAnchor = route.startAnchor ?? autoStart;
  const endSide: EdgeAnchor = route.endAnchor ?? autoEnd;
  const start = anchorPointOn(a, startSide, ANCHOR_GAP);
  const end = anchorPointOn(b, endSide, ANCHOR_GAP);
  let absPoints: Point[];
  const waypoints = Array.isArray(route.waypoints) ? route.waypoints : [];
  if (waypoints.length > 0) {
    absPoints = [start, ...waypoints, end];
  } else if (curved) {
    const mx = (start[0] + end[0]) / 2;
    const my = (start[1] + end[1]) / 2;
    const len = Math.hypot(end[0] - start[0], end[1] - start[1]);
    const off = Math.min(90, Math.max(24, len * 0.2));
    const nx = len > 0.001 ? -(end[1] - start[1]) / len : 0;
    const ny = len > 0.001 ? (end[0] - start[0]) / len : 1;
    absPoints = [start, [mx + nx * off, my + ny * off], end];
  } else if (elbowed) {
    if (horizontal) {
      const midX = (start[0] + end[0]) / 2;
      absPoints = [start, [midX, start[1]], [midX, end[1]], end];
    } else {
      const midY = (start[1] + end[1]) / 2;
      absPoints = [start, [start[0], midY], [end[0], midY], end];
    }
  } else {
    absPoints = [start, end];
  }
  const rel: Point[] = absPoints.map((p) => [round2(p[0] - start[0]), round2(p[1] - start[1])]);
  return {
    start: roundPoint(start),
    end: roundPoint(end),
    rel,
    startSide: startSide === 'center' ? null : startSide,
    endSide: endSide === 'center' ? null : endSide,
    elbowed: elbowed && !curved,
    curved,
  };
}

function polylineMidpoint(start: Point, rel: Point[]): Point {
  const pts: Point[] = [[0, 0], ...rel];
  let total = 0;
  const segs: number[] = [];
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
    segs.push(d);
    total += d;
  }
  let remaining = total / 2;
  for (let i = 0; i < segs.length; i++) {
    const d = segs[i]!;
    if (remaining <= d || i === segs.length - 1) {
      const t = d === 0 ? 0 : Math.min(1, remaining / d);
      const x = start[0] + pts[i]![0] + (pts[i + 1]![0] - pts[i]![0]) * t;
      const y = start[1] + pts[i]![1] + (pts[i + 1]![1] - pts[i]![1]) * t;
      return [x, y];
    }
    remaining -= d;
  }
  return start;
}

export interface RealizeEdgeContext extends BuildContext {
  from: Box & { id: string };
  to: Box & { id: string };
}

export interface RealizeEdgeResult {
  edge: EdgeSpec & { id: string };
  primaryId: string;
  elements: ExcalElement[];
  /** For pushing arrow/text refs onto already-built containers (not needed for full scene output). */
  geometry: EdgeGeometry;
}

/** Realize an edge between two existing boxes. Mutates `fromEl`/`toEl` if passed via `pushBound`. */
export function realizeEdge(
  spec: EdgeSpec & { id: string },
  ctx: RealizeEdgeContext,
  opts: { pushBound?: (elementId: string, ref: { id: string; type: string }) => void } = {},
): RealizeEdgeResult {
  const { preset } = ctx;
  const warnings: string[] = [];
  const kindRaw = (spec.kind ?? 'arrow').toLowerCase();
  let kind = kindRaw;
  if (!EDGE_KINDS.has(kindRaw)) {
    warnings.push(`kind:${kindRaw}`);
    kind = 'arrow';
  }
  const overrides = sanitizeStyle(spec.style, `edge ${spec.id}.style`);
  const resolved = resolveEdgeVisuals(preset, kind === 'curved' ? 'arrow' : kind, spec.tone, overrides);
  ctx.warnings.push(...warnings, ...resolved.warnings);
  const startAnchor = normalizeEdgeAnchor(spec.startAnchor, warnings, 'startAnchor');
  const endAnchor = normalizeEdgeAnchor(spec.endAnchor, warnings, 'endAnchor');
  const routeRaw = typeof spec.route === 'string' ? spec.route.toLowerCase() : typeof (spec as any).lineType === 'string' ? (spec as any).lineType.toLowerCase() : undefined;
  let curved = kind === 'curved';
  let elbowed = kind === 'elbow' || ELBOW_KINDS.has(kind);
  if (routeRaw !== undefined) {
    if (routeRaw === 'curved' || routeRaw === 'curve') curved = true;
    else if (routeRaw === 'elbow') elbowed = true;
    else if (routeRaw === 'straight') { curved = false; elbowed = false; }
    else warnings.push(`route:${routeRaw}`);
  }
  if (curved) elbowed = false;
  let waypoints: Point[] | undefined;
  if (spec.waypoints !== undefined) {
    if (!Array.isArray(spec.waypoints)) warnings.push('waypoints:invalid');
    else {
      const pts: Point[] = [];
      for (const wp of spec.waypoints) {
        const p = Array.isArray(wp) ? wp : wp && typeof wp === 'object' ? [wp.x, wp.y] : null;
        if (!p || !Number.isFinite(Number(p[0])) || !Number.isFinite(Number(p[1]))) { warnings.push('waypoints:invalid'); continue; }
        pts.push([Number(p[0]), Number(p[1])]);
      }
      if (pts.length > 0) waypoints = pts;
    }
  }
  const geom = computeEdgeGeometry(ctx.from, ctx.to, ctx.from.id, ctx.to.id, elbowed, { startAnchor, endAnchor, waypoints, curved });
  const style = resolved.style;

  const arrow = baseElement(spec.id, 'arrow', ctx.now);
  arrow.x = round2(geom.start[0]);
  arrow.y = round2(geom.start[1]);
  arrow.width = round2(Math.abs(geom.end[0] - geom.start[0]));
  arrow.height = round2(Math.abs(geom.end[1] - geom.start[1]));
  arrow.points = geom.rel;
  arrow.lastCommittedPoint = null;
  arrow.strokeColor = style.strokeColor;
  arrow.backgroundColor = style.backgroundColor ?? 'transparent';
  arrow.fillStyle = style.fillStyle ?? 'solid';
  arrow.strokeWidth = style.strokeWidth;
  arrow.strokeStyle = style.strokeStyle;
  arrow.roughness = style.roughness;
  arrow.opacity = style.opacity ?? 100;
  arrow.roundness = curved
    ? { type: 2 }
    : waypoints && waypoints.length > 0
      ? (overrides.roundness !== undefined ? (overrides.roundness ? { ...overrides.roundness } : null) : null)
      : style.roundness ? { ...style.roundness } : null;
  arrow.startArrowhead = style.startArrowhead ?? null;
  arrow.endArrowhead = style.endArrowhead ?? null;
  arrow.elbowed = geom.elbowed;
  arrow.startBinding = (geom.startSide || startAnchor === 'center')
    ? { elementId: ctx.from.id, focus: 0, gap: ANCHOR_GAP, fixedPoint: fixedPointFor(geom.startSide ?? 'center') }
    : null;
  arrow.endBinding = (geom.endSide || endAnchor === 'center')
    ? { elementId: ctx.to.id, focus: 0, gap: ANCHOR_GAP, fixedPoint: fixedPointFor(geom.endSide ?? 'center') }
    : null;
  opts.pushBound?.(ctx.from.id, { id: spec.id, type: 'arrow' });
  opts.pushBound?.(ctx.to.id, { id: spec.id, type: 'arrow' });

  const elements: ExcalElement[] = [arrow];
  const label = spec.label !== undefined ? cleanLabel(spec.label, `edge ${spec.id}`) : '';
  if (label.length > 0) {
    const labelId = allocLabelId(spec.id, ctx.used);
    const lbl = resolved.label;
    const fontSize = lbl.fontSize ?? 15;
    const fontFamily = normalizeFontFamily(lbl.fontFamily ?? preset.edge.label.fontFamily);
    const lh = preset.typography.lineHeight ?? 1.25;
    const block = measureTextBlock(label, fontSize, fontFamily, undefined, lh);
    const [mx, my] = polylineMidpoint(geom.start, geom.rel);
    const textEl = makeTextElement({
      id: labelId,
      x: round2(mx - block.width / 2),
      y: round2(my - block.height / 2),
      text: label,
      wrapped: block.lines.join('\n'),
      width: round2(block.width),
      height: round2(block.height),
      style: { ...lbl, roughness: style.roughness },
      opacity: style.opacity ?? 100,
      groupIds: [],
      now: ctx.now,
      containerId: spec.id,
      textAlign: 'center',
      verticalAlign: 'middle',
      fontSize,
      fontFamily,
      lineHeight: lh,
    });
    arrow.boundElements = [{ type: 'text', id: labelId }];
    elements.push(textEl);
  }
  return { edge: spec, primaryId: spec.id, elements, geometry: geom };
}

/**
 * Recompute arrow endpoints whose bound elements moved (or in general, all
 * arrows bound to ids in `moved`). Keeps label text centered on the new route.
 * Returns ids of arrows that changed.
 */
export function rerouteBoundArrows(scene: ExcalScene, moved: Set<string>, now: number): string[] {
  const byId = new Map(scene.elements.filter((e) => !e.isDeleted).map((e) => [e.id, e]));
  const changed: string[] = [];
  for (const arrow of scene.elements) {
    if (arrow.isDeleted || (arrow.type !== 'arrow' && arrow.type !== 'line') || !Array.isArray(arrow.points)) continue;
    const sb = arrow.startBinding;
    const eb = arrow.endBinding;
    const startMoved = !!(sb && moved.has(sb.elementId));
    const endMoved = !!(eb && moved.has(eb.elementId));
    if (!startMoved && !endMoved) continue;
    const fromEl = sb ? byId.get(sb.elementId) : undefined;
    const toEl = eb ? byId.get(eb.elementId) : undefined;
    if (!fromEl && !toEl) continue;
    const pts = arrow.points as Point[];
    const last = pts[pts.length - 1] ?? [arrow.width, arrow.height];
    const oldStart: Point = [arrow.x, arrow.y];
    const oldEnd: Point = [arrow.x + last[0], arrow.y + last[1]];
    const fromBox = fromEl ? { x: fromEl.x, y: fromEl.y, width: fromEl.width, height: fromEl.height } : null;
    const toBox = toEl ? { x: toEl.x, y: toEl.y, width: toEl.width, height: toEl.height } : null;
    let start = oldStart;
    let end = oldEnd;
    let startSide: EdgeAnchor | undefined = sb ? anchorFromFixedPoint(sb.fixedPoint) : undefined;
    let endSide: EdgeAnchor | undefined = eb ? anchorFromFixedPoint(eb.fixedPoint) : undefined;
    if (fromEl && toEl && fromEl.id === toEl.id) {
      const g = computeEdgeGeometry(fromBox, toBox, fromEl.id, toEl.id, false);
      start = g.start; end = g.end; startSide = g.startSide ?? undefined; endSide = g.endSide ?? undefined;
    } else {
      if (startMoved && fromBox) {
        const toward = toBox ? centerOf(toBox) : oldEnd;
        if (!startSide) startSide = nearestSide(fromBox, toward);
        start = anchorPointOn(fromBox, startSide, ANCHOR_GAP);
      }
      if (endMoved && toBox) {
        const toward = fromBox ? centerOf(fromBox) : start;
        if (!endSide) endSide = nearestSide(toBox, toward);
        end = anchorPointOn(toBox, endSide, ANCHOR_GAP);
      }
    }
    const elbowed = arrow.elbowed === true;
    // Preserve explicit waypoints / curve control points (intermediate relative points).
    const oldIntermediates: Point[] = elbowed ? [] : pts.slice(1, -1).map(([px, py]) => [arrow.x + px, arrow.y + py] as Point);
    const absPoints: Point[] = [start, ...oldIntermediates, end];
    if (elbowed && oldIntermediates.length === 0) {
      const a: Point = start;
      const b: Point = end;
      absPoints.length = 0;
      if (Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1])) {
        const midX = (a[0] + b[0]) / 2;
        absPoints.push(a, [midX, a[1]], [midX, b[1]], b);
      } else {
        const midY = (a[1] + b[1]) / 2;
        absPoints.push(a, [a[0], midY], [b[0], midY], b);
      }
    }
    const rel: Point[] = absPoints.map((p) => [round2(p[0] - start[0]), round2(p[1] - start[1])]);
    arrow.x = round2(start[0]);
    arrow.y = round2(start[1]);
    arrow.width = round2(Math.abs(end[0] - start[0]));
    arrow.height = round2(Math.abs(end[1] - start[1]));
    arrow.points = rel;
    if (startSide && arrow.startBinding) arrow.startBinding = { ...arrow.startBinding, fixedPoint: fixedPointFor(startSide) };
    if (endSide && arrow.endBinding) arrow.endBinding = { ...arrow.endBinding, fixedPoint: fixedPointFor(endSide) };
    bump(arrow, now);
    changed.push(arrow.id);

    // Re-center bound label text on the new route.
    for (const ref of arrow.boundElements ?? []) {
      if (ref.type !== 'text') continue;
      const textEl = byId.get(ref.id);
      if (!textEl || textEl.type !== 'text') continue;
      const [mx, my] = polylineMidpoint(start, rel);
      textEl.x = round2(mx - (textEl.width ?? 0) / 2);
      textEl.y = round2(my - (textEl.height ?? 0) / 2);
      bump(textEl, now);
    }
  }
  return changed;
}

/** Keep a bound label centered when its container is resized (used by patch update). */
export function recenterBoundText(container: ExcalElement, textEl: ExcalElement): void {
  const pad = 5;
  const cx = container.x + container.width / 2;
  const cy = container.y + container.height / 2;
  const align = textEl.textAlign ?? 'center';
  const valign = textEl.verticalAlign ?? 'middle';
  let x = cx - (textEl.width ?? 0) / 2;
  if (align === 'left') x = container.x + pad;
  else if (align === 'right') x = container.x + container.width - pad - (textEl.width ?? 0);
  let y = cy - (textEl.height ?? 0) / 2;
  if (valign === 'top') y = container.y + pad;
  else if (valign === 'bottom') y = container.y + container.height - pad - (textEl.height ?? 0);
  textEl.x = round2(clamp(x, container.x, Math.max(container.x, container.x + container.width - (textEl.width ?? 0))));
  textEl.y = round2(clamp(y, container.y, Math.max(container.y, container.y + container.height - (textEl.height ?? 0))));
}

export interface BuildDiagramResult {
  scene: ExcalScene;
  nodeIds: string[];
  edgeIds: string[];
  titleId?: string;
  warnings: string[];
}

/**
 * Build nodes/edges/title from a `diagram` input and merge into `existing`
 * according to mode (replace | append | create). Pure: does not mutate input.
 */
export function buildDiagram(existing: ExcalScene, input: DiagramInput, preset: Preset, now: number): BuildDiagramResult {
  const mode = input.mode ?? 'replace';
  if (!['replace', 'append', 'create'].includes(mode)) throw new ToolError('invalid_input', 'mode must be replace, append or create');
  const nodes = validateNodes(input.nodes ?? []);
  const edges = validateEdges(input.edges ?? []);
  const warnings: string[] = [];
  const existingActive = activeElements(existing);
  if (mode === 'create' && existingActive.length > 0) {
    throw new ToolError('exists', 'Document already has elements; use mode "replace" or "append"');
  }
  if (input.title !== undefined) cleanLabel(input.title, 'title');

  const used = new Set<string>(existing.elements.map((e) => e.id));
  // Resolve node ids first so edges can reference them.
  const resolvedNodes: Array<NodeSpec & { id: string }> = [];
  const newIds = new Set<string>();
  for (const [i, n] of nodes.entries()) {
    let id = cleanOptionalId(n.id, `nodes[${i}]`);
    if (id) {
      if (mode !== 'replace' && used.has(id)) {
        // append/create: an explicit id must be new.
        throw new ToolError('duplicate_id', `Node id "${id}" already exists; choose another id for mode "${mode}"`);
      }
      if (newIds.has(id)) throw new ToolError('duplicate_id', `Duplicate node id "${id}"`);
      used.add(id);
    } else {
      id = allocId('n', used);
    }
    newIds.add(id);
    resolvedNodes.push({ ...n, id });
  }

  // Validate edges reference known nodes (or existing elements in append mode).
  const boxById = new Map<string, Box & { id: string }>();
  if (mode === 'append') {
    for (const el of existingActive) {
      if (['rectangle', 'ellipse', 'diamond', 'text', 'frame'].includes(el.type)) {
        boxById.set(el.id, { id: el.id, x: el.x, y: el.y, width: el.width, height: el.height });
      }
    }
  }

  // Pass 1: size nodes to lay them out.
  const sized: Array<{ spec: NodeSpec & { id: string }; size: { width: number; height: number } }> = [];
  for (const spec of resolvedNodes) {
    // Temporary realize with no placement just to learn sizes (ids reserved via used set).
    const tmpUsed = new Set(used);
    const tmp = realizeNode(spec, { preset, now, used: tmpUsed, warnings: [] });
    sized.push({ spec, size: tmp.size });
  }

  const layoutNodes: LayoutNode[] = sized.map(({ spec, size }) => {
    const pinned = typeof spec.x === 'number' && Number.isFinite(spec.x) && typeof spec.y === 'number' && Number.isFinite(spec.y);
    return { id: spec.id, width: size.width, height: size.height, pin: pinned ? { x: spec.x!, y: spec.y! } : null };
  });
  const layoutEdges = edges
    .filter((e) => newIds.has(e.from) && newIds.has(e.to))
    .map((e) => ({ from: e.from, to: e.to }));
  const direction = chooseDirection(input.layout, layoutNodes, layoutEdges, preset.layout.direction);
  const layout = layeredLayout(layoutNodes, layoutEdges, {
    direction,
    rankGap: preset.layout.rankGap,
    nodeGap: preset.layout.nodeGap,
  });

  // Pass 2: realize with final placements. Auto label ids are allocated in
  // node order, so pass 2 reproduces the same ids used for sizing above.
  const newElements: ExcalElement[] = [];
  const elementById = new Map<string, ExcalElement>();
  for (const { spec } of sized) {
    const isPinned = typeof spec.x === 'number' && Number.isFinite(spec.x) && typeof spec.y === 'number' && Number.isFinite(spec.y);
    const place = isPinned ? undefined : layout.positions[spec.id];
    const res = realizeNode(spec, { preset, now, used, warnings, place });
    newElements.push(...res.elements);
    const primary = res.elements[0]!;
    elementById.set(primary.id, primary);
    boxById.set(primary.id, { id: primary.id, x: primary.x, y: primary.y, width: primary.width, height: primary.height });
  }

  // Edges (in input order, deterministic ids).
  const edgeIds: string[] = [];
  for (const [i, spec] of edges.entries()) {
    let id = cleanOptionalId(spec.id, `edges[${i}]`);
    if (id) {
      if (mode !== 'replace' && (existing.elements.some((e) => e.id === id) || edgeIds.includes(id) || newIds.has(id))) {
        throw new ToolError('duplicate_id', `Edge id "${id}" already exists; choose another id for mode "${mode}"`);
      }
      if (edgeIds.includes(id)) throw new ToolError('duplicate_id', `Duplicate edge id "${id}"`);
      used.add(id);
    } else {
      id = allocId('e', used);
    }
    const fromBox = boxById.get(spec.from);
    const toBox = boxById.get(spec.to);
    if (!fromBox || !toBox) throw new ToolError('unknown_node', `Edge ${spec.from} -> ${spec.to} references an unknown node`);
    const res = realizeEdge(
      { ...spec, id },
      { preset, now, used, warnings, from: fromBox, to: toBox },
      {
        pushBound: (elementId, ref) => {
          const el = elementById.get(elementId);
          if (!el) return;
          const list = el.boundElements ?? [];
          if (!list.some((r) => r.id === ref.id && r.type === ref.type)) el.boundElements = [...list, ref];
        },
      },
    );
    newElements.push(...res.elements);
    edgeIds.push(id);
  }

  // Title (not in layout; placed above the content block).
  let titleId: string | undefined;
  let titleEl: ExcalElement | undefined;
  const titleText = input.title;
  if (titleText !== undefined && titleText.length > 0) {
    let id = 'title';
    if (used.has(id)) id = allocLabelId('title-el', used); else used.add(id);
    titleId = id;
    const tfont = normalizeFontFamily(preset.heading?.fontFamily ?? preset.typography.titleFontFamily ?? preset.typography.fontFamily);
    const tsize = preset.heading?.fontSize ?? preset.typography.titleFontSize ?? preset.typography.fontSize * 1.5;
    const lineHeight = preset.typography.lineHeight ?? 1.25;
    const block = measureTextBlock(titleText, tsize, tfont, undefined, lineHeight);
    titleEl = makeTextElement({
      id,
      x: 0,
      y: 0,
      text: titleText,
      wrapped: titleText,
      width: round2(block.width),
      height: round2(block.height),
      style: { strokeColor: preset.heading?.color ?? '#1e1e1e', roughness: 1 },
      opacity: 100,
      groupIds: [],
      now,
      textAlign: 'left',
      verticalAlign: 'top',
      fontSize: tsize,
      fontFamily: tfont,
      lineHeight,
    });
    titleEl.customData = { 'excalidraw-mcp': { role: 'title' } };
    newElements.push(titleEl);
  }

  const padding = preset.layout.padding;
  const anyPinned = sized.some(({ spec }) => typeof spec.x === 'number' && typeof spec.y === 'number');
  const contentBounds = sceneBounds(newElements.filter((e) => e !== titleEl)) ?? { x: 0, y: 0, w: 0, h: 0 };
  if (titleEl) {
    titleEl.x = round2(contentBounds.x);
    titleEl.y = round2(contentBounds.y - titleEl.height - (preset.layout.titleGap ?? 28));
  }
  const blockBounds = sceneBounds(newElements) ?? { x: 0, y: 0, w: 0, h: 0 };

  if (!anyPinned) {
    let targetX = padding;
    let targetY = padding;
    if (mode === 'append') {
      const prevBounds = sceneBounds(existingActive);
      targetX = prevBounds ? prevBounds.x + prevBounds.w + Math.max(80, preset.layout.rankGap) : padding;
      targetY = prevBounds ? prevBounds.y : padding;
    }
    const dx = targetX - blockBounds.x;
    const dy = targetY - blockBounds.y;
    for (const el of newElements) {
      el.x = round2(el.x + dx);
      el.y = round2(el.y + dy);
    }
  }

  // Keep bound labels aligned to containers after rounding/shifting.
  for (const el of newElements) {
    if (el.type === 'text' && el.containerId) {
      const container = newElements.find((c) => c.id === el.containerId);
      if (!container) continue;
      if (['rectangle', 'ellipse', 'diamond'].includes(container.type)) {
        recenterBoundText(container, el);
      } else if (container.type === 'arrow') {
        const relPoints = (container.points ?? [[0, 0], [container.width, container.height]]) as Point[];
        const [mx, my] = polylineMidpoint([container.x, container.y], relPoints);
        el.x = round2(mx - el.width / 2);
        el.y = round2(my - el.height / 2);
      }
    }
  }

  // Merge into scene.
  let scene: ExcalScene;
  if (mode === 'append') {
    scene = cloneScene(existing);
    scene.elements = [...scene.elements.filter((e) => !e.isDeleted), ...newElements];
    if (existingActive.length === 0) {
      scene.appState = { ...emptyAppState(preset.canvas.background), ...scene.appState, viewBackgroundColor: preset.canvas.background };
    }
  } else {
    scene = emptyScene(preset.canvas.background);
    scene.elements = newElements;
  }
  assignIndices(scene.elements);

  return {
    scene,
    nodeIds: sized.map(({ spec }) => spec.id),
    edgeIds,
    ...(titleId ? { titleId } : {}),
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Bound-label helpers shared with `patch`.

export function exportAllocLabelId(containerId: string, used: Set<string>): string {
  return allocLabelId(containerId, used);
}

function innerTextWidth(container: ExcalElement, padX: number): number {
  const w = container.width - 2 * padX;
  if (container.type === 'ellipse') return Math.max(20, w * 0.78);
  if (container.type === 'diamond') return Math.max(20, w * 0.58);
  return Math.max(20, w);
}

/** Create a bound label for an existing container element. */
export function makeBoundLabel(container: ExcalElement, label: string, preset: Preset, used: Set<string>, now: number): ExcalElement {
  const id = allocLabelId(container.id, used);
  const fontSize = preset.typography.fontSize;
  const fontFamily = normalizeFontFamily(preset.typography.fontFamily);
  const lineHeight = preset.typography.lineHeight ?? 1.25;
  const pad = preset.shape.padding;
  const block = measureTextBlock(label, fontSize, fontFamily, innerTextWidth(container, pad.x), lineHeight);
  const textEl = makeTextElement({
    id,
    x: 0,
    y: 0,
    text: label,
    wrapped: block.lines.join('\n'),
    width: round2(block.width),
    height: round2(block.height),
    style: { strokeColor: preset.shape.textColor, roughness: container.roughness ?? 1 },
    opacity: container.opacity ?? 100,
    groupIds: [...(container.groupIds ?? [])],
    now,
    containerId: container.id,
    textAlign: 'center',
    verticalAlign: 'middle',
    fontSize,
    fontFamily,
    lineHeight,
  });
  recenterBoundText(container, textEl);
  return textEl;
}

/**
 * Re-wrap `textEl` with a new plain-text label for its container. Grows the
 * container height when the new text needs more room. Returns true if changed.
 */
export function refreshBoundLabel(
  container: ExcalElement,
  textEl: ExcalElement,
  label: string,
  preset: Preset,
  now: number,
  opts: { grow?: boolean } = {},
): boolean {
  const fontSize = typeof textEl.fontSize === 'number' ? textEl.fontSize : preset.typography.fontSize;
  const fontFamily = normalizeFontFamily(textEl.fontFamily ?? preset.typography.fontFamily);
  const lineHeight = typeof textEl.lineHeight === 'number' ? textEl.lineHeight : (preset.typography.lineHeight ?? 1.25);
  const pad = preset.shape.padding;
  const oldText = textEl.text;
  const oldW = textEl.width;
  const oldH = textEl.height;
  const block = measureTextBlock(label, fontSize, fontFamily, innerTextWidth(container, pad.x), lineHeight);
  textEl.originalText = label;
  textEl.rawText = label;
  textEl.text = block.lines.join('\n');
  textEl.width = round2(block.width);
  textEl.height = round2(block.height);
  if (opts.grow !== false) {
    const needed = Math.ceil(block.height + 2 * pad.y);
    if (needed > container.height) {
      container.height = needed;
      bump(container, now);
    }
  }
  const changed = oldText !== textEl.text || oldW !== textEl.width || oldH !== textEl.height;
  if (changed) bump(textEl, now);
  recenterBoundText(container, textEl);
  return changed;
}

/** Move an element (and, for arrows, its bound label). */
export function translateElement(el: ExcalElement, dx: number, dy: number): void {
  el.x = round2(el.x + dx);
  el.y = round2(el.y + dy);
}

export { bump as bumpElement, round2, applyStyle as applyElementStyle, makeTextElement, allocId };
