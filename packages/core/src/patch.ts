// Batch `patch` operations: add | update | connect | remove | move | restyle.
// Each op is atomic per element; per-op problems become compact warnings
// instead of failing the whole batch. Unknown element properties survive.
import { ToolError, type ExcalElement, type ExcalScene, type PatchInput, type PatchOp, type StyleProps } from './types.ts';
import type { Preset, Tone } from './preset.ts';
import { cloneScene, assignIndices, sceneBounds, isObj } from './scene.ts';
import { blockId, nonceFor, validateElementId } from './ids.ts';
import { measureTextBlock, measureTextWidth, normalizeFontFamily } from './text.ts';
import { sanitizeStyle, findTone, applyStyle } from './style.ts';
import {
  realizeNode,
  realizeEdge,
  rerouteBoundArrows,
  makeBoundLabel,
  refreshBoundLabel,
  translateElement,
  bumpElement,
  round2,
  allocId,
  exportAllocLabelId,
  resolveShape,
  type BuildContext,
  type Point,
} from './diagram.ts';

export const MAX_PATCH_OPS = 200;
const OPS = new Set(['add', 'update', 'connect', 'remove', 'move', 'restyle']);

export interface PatchOutcome {
  scene: ExcalScene;
  applied: number;
  warnings: string[];
  removed: string[];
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

/** Build a label bound to an arrow (line labels are not supported by Excalidraw). */
function makeArrowLabel(arrow: ExcalElement, label: string, preset: Preset, used: Set<string>, now: number, push: (el: ExcalElement) => void): ExcalElement {
  const id = exportAllocLabelId(arrow.id, used);
  const lbl = preset.edge.label;
  const lh = preset.typography.lineHeight ?? 1.25;
  const block = measureTextBlock(label, lbl.fontSize, normalizeFontFamily(lbl.fontFamily), undefined, lh);
  const pts = arrow.points ?? [];
  const last: Point = pts.length ? pts[pts.length - 1]! : [arrow.width, arrow.height];
  // Midpoint along the polyline.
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
  const newIds = new Set<string>();
  const modified = new Set<ExcalElement>();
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
    if (!newIds.has(el.id)) modified.add(el);
  };
  const warn = (...codes: string[]) => {
    for (const c of codes) if (c && !warnings.includes(c)) warnings.push(c);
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
              // Explicit ids make add idempotent: an existing id is left untouched.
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
          const before = new Set(used);
          const ctx: BuildContext = { preset, now, used, warnings };
          const res = realizeNode({ ...(op as any), id }, { ...ctx, place });
          void before;
          for (const el of res.elements) pushElement(el);
          // realizeNode pushed warnings directly into the shared array; dedupe later.
          applied++;
          dirty = true;
          break;
        }

        case 'update': {
          let el = find(op.id);
          if (el && el.type === 'text' && el.containerId) {
            // Updating a bound label id targets its container (and therefore the label).
            const container = find(el.containerId);
            if (container) el = container;
          }
          if (!el) { warn(`no:${String(op.id)}`); break; }
          let changed = false;
          const hasStyle = op.style !== undefined;
          const style: StyleProps = hasStyle ? sanitizeStyle(op.style, `${opLabel}.style`) : {};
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
                changed = true;
              }
            } else if (el.type === 'frame') {
              el.name = label;
              changed = true;
            } else if (['rectangle', 'ellipse', 'diamond'].includes(el.type)) {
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
          if (op.shape !== undefined && ['rectangle', 'ellipse', 'diamond'].includes(el.type)) {
            const local: string[] = [];
            const resolved = resolveShape(op.shape, local);
            if (local.length) warn(...local);
            if (['rectangle', 'ellipse', 'diamond'].includes(resolved.kind)) {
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
              el.backgroundColor = use.fill;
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
              if (textEl) {
                if (style.fontFamily !== undefined) textEl.fontFamily = style.fontFamily;
                if (style.fontSize !== undefined) textEl.fontSize = style.fontSize;
                if (style.opacity !== undefined) textEl.opacity = style.opacity;
                touch(textEl);
              }
            } else if (el.type === 'text') {
              applyStyle(el, style);
            } else if (['rectangle', 'ellipse', 'diamond'].includes(el.type)) {
              applyStyle(el, style);
              if (textEl) {
                if (style.fontFamily !== undefined) textEl.fontFamily = style.fontFamily;
                if (style.fontSize !== undefined) textEl.fontSize = style.fontSize;
                if (style.textAlign !== undefined) textEl.textAlign = style.textAlign;
                if (style.verticalAlign !== undefined) textEl.verticalAlign = style.verticalAlign;
                if (style.opacity !== undefined) textEl.opacity = style.opacity;
                if (style.roughness !== undefined) textEl.roughness = style.roughness;
                touch(textEl);
              }
            } else {
              applyStyle(el, style);
            }
            changed = true;
          }
          if (changed) {
            touch(el);
            applied++;
            dirty = true;
          } else if (op.label === undefined && op.tone === undefined && op.group === undefined && op.shape === undefined && !hasStyle) {
            warn(`${opLabel}:bad:empty-update`);
          } else {
            applied++;
          }
          break;
        }

        case 'connect': {
          const from = find(op.from);
          const to = find(op.to);
          const boxLike = (e: ExcalElement | undefined) => e && ['rectangle', 'ellipse', 'diamond', 'text', 'frame'].includes(e.type);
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
          applied++;
          dirty = true;
          break;
        }

        case 'remove': {
          const ids: unknown[] = Array.isArray(op.ids) ? op.ids : op.id !== undefined ? [op.id] : [];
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
            if (typeof id !== 'string') { warn(`${opLabel}:bad:id`); continue; }
            const el = find(id);
            if (!el) { warn(`no:${id}`); continue; }
            addId(id);
          }
          for (let head = 0; head < queue.length; head++) {
            const cur = byId.get(queue[head]!)!;
            for (const ref of cur.boundElements ?? []) addId(ref.id);
            if (cur.containerId) {
              // Bound text never outlives its container; removing a label alone removes just the label.
            }
            if (cur.type === 'frame') {
              for (const el of scene.elements) {
                if (!el.isDeleted && el.frameId === cur.id) {
                  el.frameId = null;
                  touch(el);
                }
              }
            }
            for (const other of scene.elements) {
              if (other.isDeleted || other.type !== 'arrow') continue;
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
              // Defensive: orphaned label (should have been collected above).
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
          // Children (bound text, frame children) move with their container.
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
          // rerouteBoundArrows bumps affected arrows and their labels itself.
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
              } else {
                el.strokeColor = tone.stroke;
                el.backgroundColor = tone.fill;
                if (textEl) { textEl.strokeColor = tone.text; touch(textEl); }
              }
            }
            if (style) {
              applyStyle(el, style);
              if (textEl) {
                if (style.fontFamily !== undefined) textEl.fontFamily = style.fontFamily;
                if (style.fontSize !== undefined) textEl.fontSize = style.fontSize;
                if (style.textAlign !== undefined) textEl.textAlign = style.textAlign;
                if (style.verticalAlign !== undefined) textEl.verticalAlign = style.verticalAlign;
                if (style.opacity !== undefined) textEl.opacity = style.opacity;
                if (style.roughness !== undefined) textEl.roughness = style.roughness;
                touch(textEl);
              }
            }
            touch(el);
          }
          applied++;
          dirty = true;
          break;
        }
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
    for (const el of modified) {
      if (byId.has(el.id) && !el.isDeleted && !newIds.has(el.id)) bumpElement(el, now);
    }
    assignIndices(scene.elements);
  }

  return {
    scene,
    applied,
    warnings: [...new Set(warnings)],
    removed,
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

void measureTextWidth;
