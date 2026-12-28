// Deterministic layout diagnostics for the `scene` tool (`detail:"layout"`):
// text overflow, overlapping shapes, arrows through shapes, and disconnected arrows.
import type { ExcalElement, ExcalScene } from './types.ts';
import { measureTextBlock, measureTextWidth, normalizeFontFamily } from './text.ts';
import { isContainer } from './summary.ts';
import { elementBox, type BoundsRect } from './query.ts';

export type LayoutWarningType = 'text_overflow' | 'shape_overlap' | 'arrow_intersects_shape' | 'disconnected_arrow';

export interface LayoutWarning {
  type: LayoutWarningType;
  severity: 'warning' | 'error';
  elementIds: string[];
  message: string;
  hint: string;
}

export interface LayoutReport {
  elementCount: number;
  warningCount: number;
  errorCount: number;
  warnings: LayoutWarning[];
}

const SHAPE_TYPES = new Set(['rectangle', 'ellipse', 'diamond', 'triangle']);
const OBSTACLE_TYPES = new Set(['rectangle', 'ellipse', 'diamond', 'image', 'embeddable', 'triangle']);

function boxContains(outer: BoundsRect, inner: BoundsRect, tol = 2): boolean {
  return outer.x <= inner.x + tol && outer.y <= inner.y + tol && outer.x + outer.w >= inner.x + inner.w - tol && outer.y + outer.h >= inner.y + inner.h - tol;
}

function segmentIntersectsRect(p1: [number, number], p2: [number, number], rect: BoundsRect, inset = 2): boolean {
  const minX = rect.x + inset;
  const minY = rect.y + inset;
  const maxX = rect.x + rect.w - inset;
  const maxY = rect.y + rect.h - inset;
  if (minX >= maxX || minY >= maxY) return false;
  const dx = p2[0] - p1[0];
  const dy = p2[1] - p1[1];
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-9) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (!clip(-dx, p1[0] - minX)) return false;
  if (!clip(dx, maxX - p1[0])) return false;
  if (!clip(-dy, p1[1] - minY)) return false;
  if (!clip(dy, maxY - p1[1])) return false;
  return t0 < t1;
}

function arrowPoints(el: ExcalElement): Array<[number, number]> {
  if (Array.isArray(el.points) && el.points.length >= 2) {
    return el.points.map((p) => [el.x + p[0], el.y + p[1]]);
  }
  return [[el.x, el.y], [el.x + el.width, el.y + el.height]];
}

function textContent(el: ExcalElement): string {
  return String(el.rawText ?? el.originalText ?? el.text ?? '');
}

function checkTextOverflow(active: ExcalElement[], byId: Map<string, ExcalElement>, boxes: Map<string, BoundsRect>): LayoutWarning[] {
  const warnings: LayoutWarning[] = [];
  for (const el of active) {
    if (el.type === 'text') {
      const tb = boxes.get(el.id)!;
      const content = textContent(el);
      const fontSize = typeof el.fontSize === 'number' && el.fontSize > 0 ? el.fontSize : 20;
      const family = normalizeFontFamily(el.fontFamily ?? 5);
      const lineHeight = typeof el.lineHeight === 'number' && el.lineHeight > 0 ? el.lineHeight : 1.25;
      if (el.containerId) {
        const container = byId.get(el.containerId);
        if (!container || !isContainer(container)) continue;
        const cb = boxes.get(container.id)!;
        const tolerance = 2;
        const exceedsBounds =
          tb.w > cb.w - 2 ||
          tb.h > cb.h - 2 ||
          tb.x < cb.x - tolerance ||
          tb.x + tb.w > cb.x + cb.w + tolerance ||
          tb.y < cb.y - tolerance ||
          tb.y + tb.h > cb.y + cb.h + tolerance;
        let overflowHeuristic = false;
        if (content.length > 0 && cb.w > 0 && cb.h > 0) {
          const padX = 12;
          const innerW = Math.max(20, container.type === 'ellipse' ? (cb.w - padX) * 0.78 : container.type === 'diamond' ? (cb.w - padX) * 0.58 : cb.w - padX);
          const innerH = Math.max(8, cb.h - 8);
          const block = measureTextBlock(content, fontSize, family, innerW, lineHeight);
          if (block.height > innerH + 4) overflowHeuristic = true;
        }
        if (exceedsBounds || overflowHeuristic) {
          const severe = tb.w > cb.w * 1.25 || tb.h > cb.h * 1.25;
          warnings.push({
            type: 'text_overflow',
            severity: severe ? 'error' : 'warning',
            elementIds: [el.id, container.id],
            message: `Text "${el.id}" overflows container "${container.id}".`,
            hint: `Resize "${container.id}" with patch update w/h, or shorten the text / lower fontSize.`,
          });
        }
      } else if (content.length > 0 && tb.w > 0 && tb.h > 0) {
        const block = measureTextBlock(content, fontSize, family, tb.w, lineHeight);
        const longest = Math.max(1, ...block.lines.map((l) => measureTextWidth(l, fontSize, family)));
        if (block.height > tb.h * 1.2 + 4 || longest > tb.w * 1.2 + 4) {
          warnings.push({
            type: 'text_overflow',
            severity: 'warning',
            elementIds: [el.id],
            message: `Text "${el.id}" content exceeds its bounding box.`,
            hint: `Widen the text element or shorten its content.`,
          });
        }
      }
      continue;
    }
    if (SHAPE_TYPES.has(el.type)) {
      const content = String(el.text ?? el.rawText ?? '');
      if (content.length > 0 && el.width > 0 && el.height > 0) {
        const box = boxes.get(el.id)!;
        const fontSize = typeof el.fontSize === 'number' && el.fontSize > 0 ? el.fontSize : 20;
        const innerW = Math.max(16, box.w - 16);
        const block = measureTextBlock(content, fontSize, normalizeFontFamily(el.fontFamily ?? 5), innerW, 1.25);
        if (block.height > box.h - 4) {
          warnings.push({
            type: 'text_overflow',
            severity: 'warning',
            elementIds: [el.id],
            message: `Inline text on shape "${el.id}" overflows its bounds.`,
            hint: `Resize "${el.id}" or shorten its text.`,
          });
        }
      }
    }
  }
  return warnings;
}

function checkShapeOverlap(active: ExcalElement[], boxes: Map<string, BoundsRect>): LayoutWarning[] {
  const warnings: LayoutWarning[] = [];
  const shapes = active.filter((el) => SHAPE_TYPES.has(el.type));
  for (let i = 0; i < shapes.length; i++) {
    for (let j = i + 1; j < shapes.length; j++) {
      const a = shapes[i]!;
      const b = shapes[j]!;
      const boxA = boxes.get(a.id)!;
      const boxB = boxes.get(b.id)!;
      const areaA = boxA.w * boxA.h;
      const areaB = boxB.w * boxB.h;
      if (areaA <= 0 || areaB <= 0) continue;
      const ix1 = Math.max(boxA.x, boxB.x);
      const iy1 = Math.max(boxA.y, boxB.y);
      const ix2 = Math.min(boxA.x + boxA.w, boxB.x + boxB.w);
      const iy2 = Math.min(boxA.y + boxA.h, boxB.y + boxB.h);
      const iw = ix2 - ix1;
      const ih = iy2 - iy1;
      if (iw <= 4 || ih <= 4) continue;
      // Intentional containment (e.g. a container enclosing a nested shape) is allowed.
      if (boxContains(boxA, boxB) || boxContains(boxB, boxA)) continue;
      const interArea = iw * ih;
      const overlapRatio = interArea / Math.min(areaA, areaB);
      if (overlapRatio >= 0.05 || interArea > 100) {
        warnings.push({
          type: 'shape_overlap',
          severity: overlapRatio >= 0.5 ? 'error' : 'warning',
          elementIds: [a.id, b.id],
          message: `Shapes "${a.id}" and "${b.id}" overlap (${Math.round(overlapRatio * 100)}% of smaller shape).`,
          hint: `Reposition or resize "${a.id}" or "${b.id}" so they have clear separation.`,
        });
      }
    }
  }
  return warnings;
}

function checkArrows(active: ExcalElement[], byId: Map<string, ExcalElement>, boxes: Map<string, BoundsRect>): LayoutWarning[] {
  const warnings: LayoutWarning[] = [];
  const arrows = active.filter((el) => el.type === 'arrow');
  const obstacles = active.filter((el) => OBSTACLE_TYPES.has(el.type));
  for (const arrow of arrows) {
    const startId = arrow.startBinding?.elementId;
    const endId = arrow.endBinding?.elementId;
    const startTarget = startId ? byId.get(startId) : undefined;
    const endTarget = endId ? byId.get(endId) : undefined;
    const missingStart = !startId;
    const missingEnd = !endId;
    const danglingStart = Boolean(startId && !startTarget);
    const danglingEnd = Boolean(endId && !endTarget);
    if (missingStart || missingEnd || danglingStart || danglingEnd) {
      const problems: string[] = [];
      if (missingStart) problems.push('missing startBinding');
      if (danglingStart) problems.push(`startBinding target "${startId}" not found or deleted`);
      if (missingEnd) problems.push('missing endBinding');
      if (danglingEnd) problems.push(`endBinding target "${endId}" not found or deleted`);
      warnings.push({
        type: 'disconnected_arrow',
        severity: danglingStart || danglingEnd || (missingStart && missingEnd) ? 'error' : 'warning',
        elementIds: [arrow.id],
        message: `Arrow "${arrow.id}" is disconnected (${problems.join(', ')}).`,
        hint: `Bind both startBinding and endBinding of "${arrow.id}" via patch connect or update.`,
      });
    }
    const points = arrowPoints(arrow);
    const arrowBox = elementBox(arrow);
    const startBox = startTarget ? boxes.get(startTarget.id) : undefined;
    const endBox = endTarget ? boxes.get(endTarget.id) : undefined;
    for (const shape of obstacles) {
      if (shape.id === startId || shape.id === endId || shape.id === arrow.frameId) continue;
      const shapeBox = boxes.get(shape.id)!;
      if (boxContains(shapeBox, arrowBox)) continue;
      if (startBox && endBox && boxContains(shapeBox, startBox) && boxContains(shapeBox, endBox)) continue;
      // Skip if arrow bbox doesn't touch shape bbox.
      if (!(arrowBox.x <= shapeBox.x + shapeBox.w && arrowBox.x + arrowBox.w >= shapeBox.x && arrowBox.y <= shapeBox.y + shapeBox.h && arrowBox.y + arrowBox.h >= shapeBox.y)) continue;
      let hit = false;
      for (let i = 0; i < points.length - 1; i++) {
        if (segmentIntersectsRect(points[i]!, points[i + 1]!, shapeBox)) {
          hit = true;
          break;
        }
      }
      if (hit) {
        warnings.push({
          type: 'arrow_intersects_shape',
          severity: 'warning',
          elementIds: [arrow.id, shape.id],
          message: `Arrow "${arrow.id}" passes through shape "${shape.id}".`,
          hint: `Reroute arrow "${arrow.id}" (anchors/waypoints) or adjust shape placement.`,
        });
      }
    }
  }
  return warnings;
}

export function analyzeLayout(scene: ExcalScene): LayoutReport {
  const active = scene.elements.filter((el) => el && !el.isDeleted);
  const byId = new Map(active.map((el) => [el.id, el]));
  const boxes = new Map(active.map((el) => [el.id, elementBox(el)]));
  const warnings = [
    ...checkTextOverflow(active, byId, boxes),
    ...checkShapeOverlap(active, boxes),
    ...checkArrows(active, byId, boxes),
  ];
  return {
    elementCount: active.length,
    warningCount: warnings.filter((w) => w.severity === 'warning').length,
    errorCount: warnings.filter((w) => w.severity === 'error').length,
    warnings,
  };
}

