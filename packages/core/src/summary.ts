// Compact, token-frugal scene descriptions. `scene` tool detail levels:
// summary (default, capped lists), ids, full (debug / opt-in).
import type { ExcalElement, ExcalScene } from './types.ts';
import { sceneBounds } from './scene.ts';

export type SceneDetail = 'summary' | 'ids' | 'full' | 'elements' | 'describe' | 'layout' | 'selection';

const CONTAINER_TYPES = new Set(['rectangle', 'ellipse', 'diamond', 'frame']);
const LINEAR_TYPES = new Set(['arrow', 'line']);

export function isContainer(el: ExcalElement): boolean {
  return CONTAINER_TYPES.has(el.type) && !el.isDeleted;
}

export function isLinear(el: ExcalElement): boolean {
  return LINEAR_TYPES.has(el.type) && !el.isDeleted;
}

export function isStandaloneText(el: ExcalElement): boolean {
  return el.type === 'text' && !el.isDeleted && !el.containerId;
}

export function isNode(el: ExcalElement): boolean {
  return isContainer(el) || isStandaloneText(el);
}

function boundLabel(el: ExcalElement, byId: Map<string, ExcalElement>): ExcalElement | undefined {
  for (const ref of el.boundElements ?? []) {
    if (ref.type !== 'text') continue;
    const t = byId.get(ref.id);
    if (t && t.type === 'text' && !t.isDeleted) return t;
  }
  return undefined;
}

export function shapeLabelOf(el: ExcalElement): string {
  switch (el.type) {
    case 'rectangle': return el.roundness ? 'round' : 'box';
    case 'ellipse': return 'ellipse';
    case 'diamond': return 'diamond';
    case 'frame': return 'frame';
    case 'text': return 'text';
    case 'arrow': return 'arrow';
    case 'line': return 'line';
    default: return el.type;
  }
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

export function elementLabel(el: ExcalElement, byId: Map<string, ExcalElement>, max = 60): string {
  if (el.type === 'frame') return oneLine(String(el.name ?? ''), max);
  if (el.type === 'text') return oneLine(String(el.originalText ?? el.rawText ?? el.text ?? ''), max);
  const label = boundLabel(el, byId);
  return label ? oneLine(String(label.originalText ?? label.rawText ?? label.text ?? ''), max) : '';
}

function groupName(el: ExcalElement): string | undefined {
  const g = (el.groupIds ?? [])[0];
  if (!g) return undefined;
  return typeof g === 'string' && g.startsWith('g:') ? g.slice(2) : g;
}

export function findTitle(scene: ExcalScene): ExcalElement | undefined {
  for (const el of scene.elements) {
    if (el.isDeleted || el.type !== 'text' || el.containerId) continue;
    if (el.id === 'title' || (el.customData as any)?.['excalidraw-mcp']?.role === 'title') return el;
  }
  return undefined;
}

export interface CompactSceneSummary {
  title?: string;
  bounds?: [number, number, number, number];
  nodeCount: number;
  edgeCount: number;
  otherCount: number;
  nodes?: Array<{ id: string; label: string; shape: string; g?: string }>;
  edges?: Array<{ id: string; from?: string; to?: string; label?: string }>;
  more?: { nodes?: number; edges?: number };
  ids?: string[];
}

export function summarizeScene(scene: ExcalScene, detail: SceneDetail = 'summary', limit = 30): CompactSceneSummary {
  const active = scene.elements.filter((e) => !e.isDeleted);
  const byId = new Map(active.map((e) => [e.id, e]));
  const titleEl = findTitle(scene);
  const nodes = active.filter((e) => isNode(e) && e !== titleEl);
  const edges = active.filter(isLinear);
  const others = active.filter((e) => !isNode(e) && !isLinear(e) && !(e.type === 'text' && e.containerId));
  const title = titleEl ? oneLine(String(titleEl.originalText ?? titleEl.text ?? ''), 120) : undefined;
  const bounds = sceneBounds(active);
  const base: CompactSceneSummary = {
    nodeCount: nodes.length,
    edgeCount: edges.length,
    otherCount: others.length,
  };
  if (title) base.title = title;
  if (bounds) base.bounds = [Math.round(bounds.x), Math.round(bounds.y), Math.round(bounds.w), Math.round(bounds.h)];

  if (detail === 'full') return base;
  const cap = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 30)));

  if (detail === 'ids') {
    const all = [...nodes, ...edges, ...others].map((e) => e.id);
    base.ids = all.slice(0, cap);
    if (all.length > cap) base.more = { nodes: all.length - cap };
    return base;
  }

  const nodeItems = nodes.slice(0, cap).map((el) => {
    const item: { id: string; label: string; shape: string; g?: string } = {
      id: el.id,
      label: elementLabel(el, byId, 60),
      shape: shapeLabelOf(el),
    };
    const g = groupName(el);
    if (g) item.g = g;
    return item;
  });
  const edgeItems = edges.slice(0, cap).map((el) => {
    const item: { id: string; from?: string; to?: string; label?: string } = { id: el.id };
    const from = el.startBinding?.elementId;
    const to = el.endBinding?.elementId;
    if (from) item.from = from;
    if (to) item.to = to;
    const label = elementLabel(el, byId, 60);
    if (label) item.label = label;
    return item;
  });
  if (nodeItems.length) base.nodes = nodeItems;
  if (edgeItems.length) base.edges = edgeItems;
  const more: { nodes?: number; edges?: number } = {};
  if (nodes.length > cap) more.nodes = nodes.length - cap;
  if (edges.length > cap) more.edges = edges.length - cap;
  if (more.nodes !== undefined || more.edges !== undefined) base.more = more;
  return base;
}
