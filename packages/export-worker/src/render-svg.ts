// Pure TypeScript Excalidraw scene → SVG renderer built on roughjs's path
// generator (no DOM, no canvas, no Chromium). Produces deterministic SVG for
// the same scene (rough seeds come from element seeds).
import rough from 'roughjs';
import type { Options as RoughOptions, Drawable, PathInfo } from 'roughjs/bin/core';
import {
  darkenScene,
  getFontMetric,
  normalizeFontFamily,
  sceneBounds,
  type ExcalElement,
  type ExcalScene,
} from '@excalidraw-mcp/core';
import { cssFamilyFor, embeddedFontCss, fontsDir } from './fonts.ts';

export interface SvgRenderOptions {
  /** Padding in scene units around the content bounds (default 24). */
  padding?: number;
  /** Background override; defaults to scene.appState.viewBackgroundColor. */
  background?: string;
  /** Embed bundled fonts as base64 @font-face (default true). */
  embedFonts?: boolean;
  /** Maximum canvas dimension in scene units (default 16384). */
  maxDimension?: number;
  /** Optional extra font directory for embedding. */
  fontsDir?: string;
  /** Apply Excalidraw-like dark mode color transform and dark background. */
  dark?: boolean;
  /** Export clip rectangle in scene coordinates (e.g. a frame's bounds). */
  clip?: { x: number; y: number; w: number; h: number };
  /** System-font fallback: true = force, false = disable, undefined = auto on non-Latin text. */
  systemFonts?: boolean;
}

export interface SvgRenderResult {
  svg: string;
  width: number;
  height: number;
  warnings: string[];
}

export function isTransparentColor(c: string | undefined): boolean {
  if (typeof c !== 'string') return true;
  const s = c.trim().toLowerCase();
  if (!s || s === 'transparent' || s === 'none') return true;
  if (/^#[0-9a-f]{6}00$/.test(s) || /^#[0-9a-f]{8}00$/.test(s)) return true;
  const rgba = /^rgba?\(([^)]*)\)$/.exec(s);
  if (rgba) {
    const parts = rgba[1]!.split(/[,\s/]+/).filter(Boolean);
    if (parts.length === 4) {
      const a = parts[3]!.endsWith('%') ? parseFloat(parts[3]!) / 100 : parseFloat(parts[3]!);
      if (Number.isFinite(a) && a <= 0) return true;
    }
  }
  return false;
}

const escXml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

const num = (n: number): string => {
  if (!Number.isFinite(n)) return '0';
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
};

function hashStr(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h & 0x7fffffff;
}

function seedOf(el: ExcalElement): number {
  if (typeof el.seed === 'number' && Number.isFinite(el.seed)) return Math.abs(Math.floor(el.seed)) || 1;
  return hashStr(String(el.id ?? 'excalidraw-mcp')) || 1;
}

function deg(angle: number | undefined): number {
  if (typeof angle !== 'number' || !Number.isFinite(angle) || angle === 0) return 0;
  return (angle * 180) / Math.PI;
}

function rgba(color: string | undefined, _opacityPct: number): string {
  if (!color || isTransparentColor(color)) return 'none';
  return color;
}

function dashFor(style: string | undefined, strokeWidth: number): number[] | undefined {
  if (style === 'dashed') return [8, 8 + strokeWidth];
  if (style === 'dotted') return [1.5, 6 + strokeWidth];
  return undefined;
}

function roughOptions(el: ExcalElement, strokeColor: string, fillColor: string, fillStyleOverride?: string): RoughOptions {
  const sw = typeof el.strokeWidth === 'number' && el.strokeWidth > 0 ? el.strokeWidth : 2;
  const rough = typeof el.roughness === 'number' && Number.isFinite(el.roughness) ? Math.max(0, el.roughness) : 1;
  const fill = fillColor !== 'none';
  const opts: RoughOptions = {
    seed: seedOf(el),
    roughness: rough,
    stroke: strokeColor === 'none' ? undefined : strokeColor,
    strokeWidth: sw,
    fill: fill ? fillColor : undefined,
    fillStyle: (fillStyleOverride ?? el.fillStyle ?? 'hachure') as RoughOptions['fillStyle'],
    fillWeight: Math.max(0.5, sw / 2),
    hachureGap: Math.max(4, sw * 4),
    hachureAngle: -41,
    preserveVertices: false,
    disableMultiStroke: false,
    disableMultiStrokeFill: false,
  };
  const dash = dashFor(el.strokeStyle, sw);
  if (dash) opts.strokeLineDash = dash;
  return opts;
}

function pathsToSvg(paths: PathInfo[], strokeColor: string, opacityAttr: string, dash?: number[]): string {
  let out = '';
  const dashAttr = dash && dash.length ? ` stroke-dasharray="${dash.map(num).join(' ')}"` : '';
  for (const p of paths) {
    const pStroke = p.stroke && p.stroke !== 'none' ? p.stroke : 'none';
    const stroke = pStroke !== 'none' && strokeColor !== 'none' ? strokeColor : 'none';
    const fill = p.fill && p.fill !== 'none' ? p.fill : 'none';
    if (stroke === 'none' && fill === 'none') continue;
    const sw = typeof p.strokeWidth === 'number' && p.strokeWidth > 0 ? p.strokeWidth : 1;
    const useDash = stroke !== 'none' ? dashAttr : '';
    out += `<path d="${p.d}" fill="${escXml(fill)}" stroke="${escXml(stroke)}" stroke-width="${num(sw)}" stroke-linecap="round" stroke-linejoin="round"${useDash}${opacityAttr}/>`;
  }
  return out;
}

function newRough() {
  return rough.generator();
}

/** Rounded rectangle as an SVG path string suitable for roughjs's generator.path(). */
function roundedRectPath(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  if (rr <= 0.01) return `M${num(x)} ${num(y)} L${num(x + w)} ${num(y)} L${num(x + w)} ${num(y + h)} L${num(x)} ${num(y + h)} Z`;
  return (
    `M${num(x + rr)} ${num(y)} ` +
    `L${num(x + w - rr)} ${num(y)} ` +
    `Q${num(x + w)} ${num(y)} ${num(x + w)} ${num(y + rr)} ` +
    `L${num(x + w)} ${num(y + h - rr)} ` +
    `Q${num(x + w)} ${num(y + h)} ${num(x + w - rr)} ${num(y + h)} ` +
    `L${num(x + rr)} ${num(y + h)} ` +
    `Q${num(x)} ${num(y + h)} ${num(x)} ${num(y + h - rr)} ` +
    `L${num(x)} ${num(y + rr)} ` +
    `Q${num(x)} ${num(y)} ${num(x + rr)} ${num(y)} Z`
  );
}

function cornerRadius(el: ExcalElement): number {
  const r = el.roundness;
  if (!r) return 0;
  const minSide = Math.min(Math.abs(el.width), Math.abs(el.height));
  return Math.max(2, Math.min(32, minSide * 0.25));
}

function renderShape(el: ExcalElement, out: string[], warnings: string[]): void {
  const w = Math.abs(el.width);
  const h = Math.abs(el.height);
  if (w === 0 && h === 0) return;
  const stroke = rgba(el.strokeColor, 100);
  const sw = typeof el.strokeWidth === 'number' && el.strokeWidth > 0 ? el.strokeWidth : 2;
  const fill = rgba(el.backgroundColor ?? 'transparent', 100);
  const gen = newRough();
  let drawable: Drawable;
  const opts = roughOptions(el, stroke, fill);
  if (el.type === 'rectangle') {
    const r = cornerRadius(el);
    if (r > 0 && gen.path) {
      try {
        drawable = gen.path(roundedRectPath(el.x, el.y, w, h, r), opts);
      } catch {
        drawable = gen.rectangle(el.x, el.y, w, h, opts);
      }
    } else {
      drawable = gen.rectangle(el.x, el.y, w, h, opts);
    }
  } else if (el.type === 'ellipse') {
    drawable = gen.ellipse(el.x + w / 2, el.y + h / 2, w, h, opts);
  } else if (el.type === 'diamond') {
    const cx = el.x + w / 2;
    const cy = el.y + h / 2;
    drawable = gen.polygon(
      [
        [cx, el.y],
        [el.x + w, cy],
        [cx, el.y + h],
        [el.x, cy],
      ],
      opts,
    );
  } else if (el.type === 'triangle') {
    drawable = gen.polygon(
      [
        [el.x + w / 2, el.y],
        [el.x + w, el.y + h],
        [el.x, el.y + h],
      ],
      opts,
    );
  } else {
    warnings.push(`unsupported-shape:${el.type}`);
    return;
  }
  const opacityAttr = '';
  out.push(pathsToSvg(gen.toPaths(drawable), stroke, opacityAttr, dashFor(el.strokeStyle, sw)));
  void sw;
}

function smoothPolylinePath(points: [number, number][]): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M${num(points[0]![0])} ${num(points[0]![1])} L${num(points[0]![0] + 0.01)} ${num(points[0]![1])}`;
  if (points.length === 2) return `M${num(points[0]![0])} ${num(points[0]![1])} L${num(points[1]![0])} ${num(points[1]![1])}`;
  let d = `M${num(points[0]![0])} ${num(points[0]![1])}`;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]!;
    const n = points[i + 1]!;
    const mx = (p[0] + n[0]) / 2;
    const my = (p[1] + n[1]) / 2;
    d += ` Q${num(p[0])} ${num(p[1])} ${num(mx)} ${num(my)}`;
  }
  const last = points[points.length - 1]!;
  d += ` L${num(last[0])} ${num(last[1])}`;
  return d;
}

function arrowheadSvg(
  kind: string,
  tx: number,
  ty: number,
  angle: number,
  size: number,
  stroke: string,
  sw: number,
): string {
  if (!kind || kind === 'none') return '';
  // angle points from the tail toward the tip; (tx,ty) is the tip.
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const pt = (fwd: number, side: number): [number, number] => [tx - fwd * cos - side * sin, ty - fwd * sin + side * cos];
  const line = (a: [number, number], b: [number, number]) =>
    `M${num(a[0])} ${num(a[1])} L${num(b[0])} ${num(b[1])}`;
  const poly = (pts: [number, number][], closed = true) => pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${num(p[0])} ${num(p[1])}`).join(' ') + (closed ? ' Z' : '');
  const filled = (d: string, fill: string) => `<path d="${d}" fill="${escXml(fill)}" stroke="${escXml(stroke)}" stroke-width="${num(sw)}" stroke-linejoin="round"/>`;
  const stroked = (d: string) => `<path d="${d}" fill="none" stroke="${escXml(stroke)}" stroke-width="${num(sw)}" stroke-linecap="round" stroke-linejoin="round"/>`;
  const half = size * 0.42;
  switch (kind) {
    case 'arrow':
    case 'arrow_outline': {
      const a = pt(size, half), b = pt(size, -half);
      return stroked(`${line(a, [tx, ty])} ${line(b, [tx, ty])}`);
    }
    case 'triangle':
    case 'triangle_outline': {
      const d = poly([[tx, ty], pt(size, half), pt(size, -half)]);
      return kind === 'triangle' ? filled(d, stroke) : stroked(d);
    }
    case 'bar': {
      return stroked(line(pt(0, half * 1.4), pt(0, -half * 1.4)));
    }
    case 'dot': {
      const c = pt(size * 0.35, 0);
      return `<circle cx="${num(c[0])}" cy="${num(c[1])}" r="${num(size * 0.3)}" fill="${escXml(stroke)}" stroke="none"/>`;
    }
    case 'circle':
    case 'circle_outline': {
      const c = pt(size * 0.45, 0);
      const r = size * 0.4;
      return `<circle cx="${num(c[0])}" cy="${num(c[1])}" r="${num(r)}" fill="${kind === 'circle' ? escXml(stroke) : 'none'}" stroke="${escXml(stroke)}" stroke-width="${num(sw)}"/>`;
    }
    case 'diamond':
    case 'diamond_outline': {
      const c = pt(size * 0.5, 0);
      const a = size * 0.45;
      const d = poly([
        [c[0] + a * cos * 0.2, c[1] + a * sin * 0.2],
        [c[0] + a * -sin * 0.85, c[1] + a * cos * 0.85],
        [c[0] - a * cos * 1.2, c[1] - a * sin * 1.2],
        [c[0] + a * sin * 0.85, c[1] - a * cos * 0.85],
      ]);
      return kind === 'diamond' ? filled(d, stroke) : stroked(d);
    }
    case 'crowfoot_many':
    case 'crowfoot_one':
    case 'crowfoot_many_outline':
    case 'crowfoot_one_outline':
    case 'crowfoot_none': {
      const a = pt(0, half), b = pt(0, -half);
      const d = `${line(a, [tx, ty])} ${line(b, [tx, ty])}`;
      return stroked(d);
    }
    default: {
      const a = pt(size, half), b = pt(size, -half);
      return stroked(`${line(a, [tx, ty])} ${line(b, [tx, ty])}`);
    }
  }
}

/** Clearance around a bound arrow-label text box, matching Excalidraw's canvas renderer. */
const BOUND_TEXT_PADDING = 5;

interface ArrowMaskInfo {
  label: ExcalElement;
  maskId: string;
}

interface RenderContext {
  /** Bound text labels for arrow/line elements, keyed by container id. */
  arrowMasks: Map<string, ArrowMaskInfo>;
  /** Collected <mask>/<clipPath> definitions to emit in <defs>. */
  defs: string[];
  /** Viewport rectangle in scene coordinates, used for the mask's visible area. */
  view: { x: number; y: number; width: number; height: number };
  /** Frame elements by id for clipping frame children. */
  frames: Map<string, ExcalElement>;
  /** Allocated clipPath ids for frame ids. */
  frameClipIds: Map<string, string>;
  /** Include fallback system font families for non-Latin text. */
  fallbackFonts: boolean;
  /** Counter for image crop clipPath ids. */
  imageClipSeq: number;
}

function renderLinear(el: ExcalElement, out: string[], warnings: string[], ctx: RenderContext): void {
  const pts = Array.isArray(el.points) && el.points.length > 0 ? (el.points as [number, number][]) : [[0, 0], [el.width, el.height]] as [number, number][];
  const abs: [number, number][] = pts.map((p) => [el.x + p[0], el.y + p[1]]);
  if (abs.length === 1) abs.push([abs[0]![0] + 0.01, abs[0]![1]]);
  const stroke = rgba(el.strokeColor, 100);
  if (stroke === 'none') return;
  const sw = typeof el.strokeWidth === 'number' && el.strokeWidth > 0 ? el.strokeWidth : 2;
  if (el.type === 'freedraw') {
    const d = smoothPolylinePath(abs);
    const dashed = '';
    const op = '';
    out.push(
      `<path d="${d}" fill="none" stroke="${escXml(stroke)}" stroke-width="${num(sw)}" stroke-linecap="round" stroke-linejoin="round"${dashed}${op}/>`,
    );
    return;
  }
  const gen = newRough();
  const opts = roughOptions(el, stroke, 'transparent');
  opts.fill = undefined;
  let drawable: Drawable;
  const curved = el.roundness != null && el.elbowed !== true && abs.length >= 3;
  if (abs.length === 2) drawable = gen.line(abs[0]![0], abs[0]![1], abs[1]![0], abs[1]![1], opts);
  else if (curved) drawable = gen.curve(abs, opts);
  else drawable = gen.linearPath(abs, opts);
  const pieces: string[] = [pathsToSvg(gen.toPaths(drawable), stroke, '', dashFor(el.strokeStyle, sw))];
  // Arrowheads (drawn crisply; Excalidraw's arrowheads are not sketched).
  const headBase = 10 + sw * 2;
  if (el.endArrowhead && el.endArrowhead !== 'none' && abs.length >= 2) {
    const [x1, y1] = abs[abs.length - 2]!;
    const [x2, y2] = abs[abs.length - 1]!;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    pieces.push(arrowheadSvg(String(el.endArrowhead), x2, y2, angle, headBase, stroke, sw));
  }
  if (el.startArrowhead && el.startArrowhead !== 'none' && abs.length >= 2) {
    const [x1, y1] = abs[1]!;
    const [x2, y2] = abs[0]!;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    pieces.push(arrowheadSvg(String(el.startArrowhead), x2, y2, angle, headBase, stroke, sw));
  }
  // A bound text label cuts a transparent gap in the shaft/arrowhead group (like
  // Excalidraw's canvas clearRect / static-SVG mask) so the stroke does not cross
  // the label. The label itself stays plain text drawn separately on top.
  const bound = ctx.arrowMasks.get(String(el.id));
  if (bound) {
    const label = bound.label;
    const lx = Math.min(label.x, label.x + label.width);
    const ly = Math.min(label.y, label.y + label.height);
    const lw = Math.abs(label.width);
    const lh = Math.abs(label.height);
    const v = ctx.view;
    ctx.defs.push(
      `<mask id="${bound.maskId}" maskUnits="userSpaceOnUse" x="${num(v.x)}" y="${num(v.y)}" width="${num(v.width)}" height="${num(v.height)}">` +
        `<rect x="${num(v.x)}" y="${num(v.y)}" width="${num(v.width)}" height="${num(v.height)}" fill="#fff"/>` +
        `<rect x="${num(lx - BOUND_TEXT_PADDING)}" y="${num(ly - BOUND_TEXT_PADDING)}" width="${num(lw + BOUND_TEXT_PADDING * 2)}" height="${num(lh + BOUND_TEXT_PADDING * 2)}" fill="#000"/>` +
        `</mask>`,
    );
    out.push(`<g mask="url(#${bound.maskId})">${pieces.join('')}</g>`);
  } else {
    out.push(pieces.join(''));
  }
  void warnings;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => {
      const cp = parseInt(h, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, d) => {
      const cp = parseInt(d, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}

const LATEX_SYMBOLS: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', theta: 'θ', lambda: 'λ', mu: 'μ',
  pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  times: '×', div: '÷', pm: '±', mp: '∓', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
  approx: '≈', equiv: '≡', infty: '∞', sum: '∑', prod: '∏', int: '∫', partial: '∂', nabla: '∇',
  to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔', Rightarrow: '⇒', Leftarrow: '⇐',
  cdots: '…', ldots: '…', dots: '…', cdot: '·', quad: ' ', qquad: '  ', in: '∈', notin: '∉',
  subset: '⊂', subseteq: '⊆', cup: '∪', cap: '∩', forall: '∀', exists: '∃', land: '∧', lor: '∨',
  langle: '⟨', rangle: '⟩', lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋',
};

function latexToPlain(expr: string): string {
  let s = expr.trim();
  // frac{a}{b} -> (a)/(b), \sqrt{x} -> √(x)
  for (let i = 0; i < 8; i++) {
    const next = s
      .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '($1)/($2)')
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)')
      .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\s*\{([^{}]*)\}/g, '$1');
    if (next === s) break;
    s = next;
  }
  s = s.replace(/\\left|\\right/g, '');
  s = s.replace(/\\([A-Za-z]+)/g, (_m, name: string) => LATEX_SYMBOLS[name] ?? name);
  s = s.replace(/\\([^A-Za-z])/g, '$1');
  s = s.replace(/[{}]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

function renderableRichText(raw: string): { text: string; bold: boolean } {
  let s = raw.replace(/\r\n?/g, '\n');
  const bold = /<(?:b|strong)\b[^>]*>|\*\*[^*]+\*\*/i.test(s);
  s = s.replace(/<br\s*\/?>/gi, '\n');
  // Strip only known rich-text markup tags; literal angle brackets in text stay literal.
  s = s.replace(/<\/?(?:b|strong|i|em|u|s|del|span|div|p|sub|sup|mark|code|a|font)(?:\s[^<>]*)?\/?>/gi, '');
  s = decodeHtmlEntities(s);
  // LaTeX delimiters are rendered as cleaned plain text (raw source stays in the scene JSON).
  if (s.includes('$')) {
    s = s.replace(/\$\$([\s\S]+?)\$\$/g, (_m, e) => latexToPlain(e));
    s = s.replace(/\$([^$\n]+?)\$/g, (_m, e) => latexToPlain(e));
  }
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  return { text: s, bold };
}

function renderText(el: ExcalElement, out: string[], ctx: RenderContext): void {
  const source = typeof el.text === 'string' && el.text.length > 0
    ? el.text
    : typeof el.originalText === 'string' && el.originalText.length > 0
      ? el.originalText
      : typeof el.rawText === 'string' ? el.rawText : '';
  const rich = renderableRichText(source);
  const raw = rich.text;
  if (raw.length === 0) return;
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const fs = typeof el.fontSize === 'number' && el.fontSize > 0 ? el.fontSize : 20;
  const familyId = normalizeFontFamily(el.fontFamily);
  let family = cssFamilyFor(familyId);
  if (ctx.fallbackFonts) family += ", 'Noto Sans', 'Noto Sans CJK SC', 'Noto Sans CJK JP', 'PingFang SC', 'Microsoft YaHei', 'Segoe UI', sans-serif";
  const metric = getFontMetric(familyId);
  const ascentEm = metric.unitsPerEm > 0 ? metric.ascender / metric.unitsPerEm : 0.9;
  const lineHeightEm = typeof el.lineHeight === 'number' && el.lineHeight > 0 ? el.lineHeight : metric.lineHeight;
  const lineH = fs * lineHeightEm;
  const stroke = el.strokeColor && !isTransparentColor(el.strokeColor) ? el.strokeColor : '#1e1e1e';
  const align = el.textAlign ?? 'left';
  let anchorX = el.x;
  let textAnchor = 'start';
  if (align === 'center') {
    anchorX = el.x + Math.abs(el.width) / 2;
    textAnchor = 'middle';
  } else if (align === 'right') {
    anchorX = el.x + Math.abs(el.width);
    textAnchor = 'end';
  }
  const weight = (typeof el.fontWeight === 'number' && el.fontWeight >= 600) || rich.bold ? 700 : 400;
  // Only an explicit non-transparent text backgroundColor paints a box behind
  // the text (plain arrow labels stay plain text, with no canvas-colored mask).
  const ownBg = el.backgroundColor && !isTransparentColor(el.backgroundColor) ? el.backgroundColor : undefined;
  if (ownBg) {
    out.push(
      `<rect x="${num(el.x)}" y="${num(el.y)}" width="${num(Math.abs(el.width))}" height="${num(Math.abs(el.height))}" fill="${escXml(ownBg)}" rx="2"/>`,
    );
  }
  let spans = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length === 0) continue;
    const baseline = el.y + i * lineH + fs * ascentEm;
    spans += `<text x="${num(anchorX)}" y="${num(baseline)}" font-family="${escXml(family)}" font-size="${num(fs)}" font-weight="${weight}" fill="${escXml(stroke)}" text-anchor="${textAnchor}" xml:space="preserve">${escXml(line)}</text>`;
  }
  out.push(spans);
}

function renderFrame(el: ExcalElement, out: string[]): void {
  const w = Math.abs(el.width);
  const h = Math.abs(el.height);
  const stroke = el.strokeColor && !isTransparentColor(el.strokeColor) ? el.strokeColor : '#bbb';
  out.push(
    `<rect x="${num(el.x)}" y="${num(el.y)}" width="${num(w)}" height="${num(h)}" fill="none" stroke="${escXml(stroke)}" stroke-width="1" rx="0"/>`,
  );
  const name = typeof el.name === 'string' && el.name.length > 0 ? el.name : 'Frame';
  out.push(
    `<text x="${num(el.x)}" y="${num(el.y - 8)}" font-family="Excalifont, Virgil, Liberation Sans, sans-serif" font-size="14" fill="${escXml(stroke)}">${escXml(name)}</text>`,
  );
}

function renderImage(el: ExcalElement, out: string[], scene: ExcalScene, warnings: string[], ctx: RenderContext): void {
  const fileId = typeof el.fileId === 'string' ? el.fileId : undefined;
  const file = fileId ? scene.files?.[fileId] : undefined;
  const dataURL = file && typeof file.dataURL === 'string' ? file.dataURL : undefined;
  if (!dataURL) {
    warnings.push(`image-missing-file:${el.id}`);
    return;
  }
  const x = Math.min(el.x, el.x + el.width);
  const y = Math.min(el.y, el.y + el.height);
  const w = Math.max(1, Math.abs(el.width));
  const h = Math.max(1, Math.abs(el.height));
  const crop = (el as { crop?: unknown }).crop;
  if (crop && typeof crop === 'object' && !Array.isArray(crop)) {
    const c = crop as Record<string, unknown>;
    const cx = Number(c.x);
    const cy = Number(c.y);
    const cw = Number(c.width);
    const ch = Number(c.height);
    const nw = Number(c.naturalWidth);
    const nh = Number(c.naturalHeight);
    if ([cx, cy, cw, ch, nw, nh].every(Number.isFinite) && cw > 0 && ch > 0 && nw > 0 && nh > 0) {
      // Map the crop rectangle (natural image pixels) onto the element box and clip.
      const sx = w / cw;
      const sy = h / ch;
      const clipId = `exm-image-clip-${++ctx.imageClipSeq}`;
      ctx.defs.push(
        `<clipPath id="${clipId}" clipPathUnits="userSpaceOnUse"><rect x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}"/></clipPath>`,
      );
      const dx = x - cx * sx;
      const dy = y - cy * sy;
      out.push(
        `<g clip-path="url(#${clipId})"><image x="${num(dx)}" y="${num(dy)}" width="${num(nw * sx)}" height="${num(nh * sy)}" href="${escXml(dataURL)}" preserveAspectRatio="none"/></g>`,
      );
      return;
    }
  }
  out.push(`<image x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" href="${escXml(dataURL)}" preserveAspectRatio="none"/>`);
}

/** True when any text element contains characters outside common Latin/Greek ranges. */
export const NON_LATIN_RE = /[\u0370-\u052F\u0590-\u08FF\u0900-\u0DFF\u0E00-\u0E7F\u1100-\u11FF\u2E80-\u9FFF\uA960-\uA97F\uAC00-\uD7AF\uF900-\uFAFF\u{1F000}-\u{1FAFF}]/u;

export function sceneHasNonLatin(scene: ExcalScene): boolean {
  for (const el of scene.elements ?? []) {
    if (!el || el.isDeleted === true || el.type !== 'text') continue;
    const raw = [el.text, el.originalText, el.rawText].filter((v) => typeof v === 'string').join('\n');
    if (NON_LATIN_RE.test(raw)) return true;
  }
  return false;
}

function renderUnsupportedEmbed(el: ExcalElement, out: string[], warnings: string[]): void {
  warnings.push(`unsupported-element:${el.type}`);
  const w = Math.abs(el.width);
  const h = Math.abs(el.height);
  const x = w < 0 ? el.x + w : el.x;
  const y = h < 0 ? el.y + h : el.y;
  const stroke = el.strokeColor && !isTransparentColor(el.strokeColor) ? el.strokeColor : '#868e96';
  const fill = el.backgroundColor && !isTransparentColor(el.backgroundColor) ? el.backgroundColor : '#f1f3f5';
  const cw = Math.max(1, w);
  const ch = Math.max(1, h);
  out.push(
    `<rect x="${num(x)}" y="${num(y)}" width="${num(cw)}" height="${num(ch)}" rx="4" fill="${escXml(fill)}" stroke="${escXml(stroke)}" stroke-width="1.5" stroke-dasharray="6 5"/>`,
  );
  const link = typeof (el as { link?: unknown }).link === 'string' ? String((el as { link?: unknown }).link).trim() : '';
  const label = el.type === 'embeddable' && link.length > 0 ? `${el.type}: ${link.slice(0, 80)}` : el.type;
  const fs = Math.min(14, Math.max(9, ch / 4));
  out.push(
    `<text x="${num(x + cw / 2)}" y="${num(y + ch / 2 + fs * 0.35)}" font-family="Liberation Sans, sans-serif" font-size="${num(fs)}" fill="${escXml(stroke)}" text-anchor="middle">${escXml(label)}</text>`,
  );
}

function renderElement(el: ExcalElement, out: string[], scene: ExcalScene, warnings: string[], ctx: RenderContext): void {
  if (!el || el.isDeleted === true) return;
  const opacityPct = typeof el.opacity === 'number' && Number.isFinite(el.opacity) ? Math.max(0, Math.min(100, el.opacity)) : 100;
  if (opacityPct <= 0) return;
  const inner: string[] = [];
  switch (el.type) {
    case 'rectangle':
    case 'ellipse':
    case 'diamond':
    case 'triangle':
      renderShape(el, inner, warnings);
      break;
    case 'embeddable':
    case 'iframe':
    case 'magicframe':
      renderUnsupportedEmbed(el, inner, warnings);
      break;
    case 'line':
    case 'arrow':
      renderLinear(el, inner, warnings, ctx);
      break;
    case 'freedraw':
      renderLinear(el, inner, warnings, ctx);
      break;
    case 'text':
      renderText(el, inner, ctx);
      break;
    case 'frame':
      renderFrame(el, inner);
      break;
    case 'image':
      renderImage(el, inner, scene, warnings, ctx);
      break;
    case 'selection':
    case 'magicframe-placeholder':
      return;
    default:
      warnings.push(`unsupported-element:${el.type}`);
      return;
  }
  if (inner.length === 0) return;
  const rot = deg(el.angle);
  const opacityAttr = opacityPct < 100 ? ` opacity="${num(opacityPct / 100)}"` : '';
  const innerStr = inner.join('');
  let content: string;
  if (rot !== 0) {
    const cx = el.x + Math.abs(el.width) / 2;
    const cy = el.y + Math.abs(el.height) / 2;
    content = `<g transform="rotate(${num(rot)} ${num(cx)} ${num(cy)})"${opacityAttr}>${innerStr}</g>`;
  } else if (opacityPct < 100) {
    content = `<g${opacityAttr}>${innerStr}</g>`;
  } else {
    content = innerStr;
  }
  // Frame children are clipped to the frame rectangle in scene coordinates.
  const frame = typeof el.frameId === 'string' ? ctx.frames.get(el.frameId) : undefined;
  if (frame) {
    let clipId = ctx.frameClipIds.get(frame.id);
    if (!clipId) {
      clipId = `exm-frame-clip-${ctx.frameClipIds.size + 1}`;
      ctx.frameClipIds.set(frame.id, clipId);
      const fx = Math.min(frame.x, frame.x + Math.abs(frame.width));
      const fy = Math.min(frame.y, frame.y + Math.abs(frame.height));
      ctx.defs.push(
        `<clipPath id="${clipId}" clipPathUnits="userSpaceOnUse"><rect x="${num(fx)}" y="${num(fy)}" width="${num(Math.abs(frame.width))}" height="${num(Math.abs(frame.height))}"/></clipPath>`,
      );
    }
    content = `<g clip-path="url(#${clipId})">${content}</g>`;
  }
  out.push(content);
}

export function renderSceneToSvg(sceneInput: ExcalScene, options: SvgRenderOptions = {}): SvgRenderResult {
  const warnings: string[] = [];
  const padding = Math.max(0, Math.min(4000, options.padding ?? 24));
  const maxDim = Math.max(256, options.maxDimension ?? 16_384);
  const scene = options.dark ? darkenScene(sceneInput) : sceneInput;
  const elements = (scene.elements ?? []).filter((e) => e && e.isDeleted !== true);
  const hasNonLatin = sceneHasNonLatin(scene);
  const fallbackFonts = hasNonLatin && options.systemFonts !== false;
  if (hasNonLatin) {
    if (options.systemFonts === false) warnings.push('font-fallback:disabled');
    else warnings.push('nondeterministic:system-fonts');
  } else if (options.systemFonts === true) {
    warnings.push('nondeterministic:system-fonts');
  }
  const clip = options.clip && ['x', 'y', 'w', 'h'].every((k) => typeof (options.clip as any)[k] === 'number' && Number.isFinite((options.clip as any)[k])) ? options.clip : undefined;
  const bounds = clip ? { x: clip.x, y: clip.y, w: clip.w, h: clip.h } : sceneBounds(elements);
  const bgRaw = options.background ?? scene.appState?.viewBackgroundColor ?? '#ffffff';
  const background = options.dark
    ? ((bgRaw && !isTransparentColor(bgRaw) ? bgRaw : '#ffffff'))
    : bgRaw && !isTransparentColor(bgRaw) ? bgRaw : '#ffffff';

  let minX: number, minY: number, w: number, h: number;
  if (!bounds || (elements.length === 0 && !clip)) {
    minX = 0;
    minY = 0;
    w = 480;
    h = 240;
  } else {
    if (clip) {
      minX = bounds.x;
      minY = bounds.y;
      w = Math.max(1, bounds.w);
      h = Math.max(1, bounds.h);
    } else {
      // Arrowheads may extend slightly beyond raw geometry; pad handles most of it.
      const extra = 12;
      minX = bounds.x - extra;
      minY = bounds.y - extra;
      w = Math.max(1, bounds.w + extra * 2);
      h = Math.max(1, bounds.h + extra * 2);
    }
  }
  const desiredW = Math.max(1, Math.ceil(w + padding * 2));
  const desiredH = Math.max(1, Math.ceil(h + padding * 2));
  // Keep aspect ratio when clamping to maxDimension.
  const scale = Math.min(1, maxDim / desiredW, maxDim / desiredH);
  const vbW = desiredW;
  const vbH = desiredH;
  const outW = Math.max(1, Math.round(desiredW * scale));
  const outH = Math.max(1, Math.round(desiredH * scale));

  // Find bound text labels for arrow/line elements (Excalidraw's boundElements
  // reference first, falling back to text.containerId for hand-authored scenes).
  const byId = new Map<string, ExcalElement>();
  const textByContainerId = new Map<string, ExcalElement>();
  for (const el of elements) {
    if (el.id !== undefined) byId.set(String(el.id), el);
    if (el.type === 'text' && typeof el.containerId === 'string' && el.containerId.length > 0) {
      if (!textByContainerId.has(el.containerId)) textByContainerId.set(el.containerId, el);
    }
  }
  const textValue = (el: ExcalElement): string =>
    typeof el.text === 'string' ? el.text : typeof el.originalText === 'string' ? el.originalText : '';
  const arrowMasks = new Map<string, ArrowMaskInfo>();
  let maskSeq = 0;
  for (const el of elements) {
    if (!el || el.isDeleted === true) continue;
    if (el.type !== 'arrow' && el.type !== 'line') continue;
    const id = String(el.id ?? '');
    if (!id) continue;
    let label: ExcalElement | undefined;
    if (Array.isArray(el.boundElements)) {
      for (const ref of el.boundElements) {
        if (!ref || ref.type !== 'text') continue;
        const candidate = byId.get(String(ref.id));
        if (candidate && candidate.type === 'text' && candidate.isDeleted !== true) {
          label = candidate;
          break;
        }
      }
    }
    if (!label) label = textByContainerId.get(id);
    if (!label || !textValue(label).trim()) continue;
    if (!(Math.abs(label.width) > 0) || !(Math.abs(label.height) > 0)) continue;
    arrowMasks.set(id, { label, maskId: `exm-arrow-gap-${++maskSeq}` });
  }

  const defs: string[] = [];
  const frames = new Map<string, ExcalElement>();
  for (const el of elements) if (el.type === 'frame' && typeof el.id === 'string') frames.set(el.id, el);
  const ctx: RenderContext = {
    arrowMasks,
    defs,
    view: { x: minX - padding, y: minY - padding, width: vbW, height: vbH },
    frames,
    frameClipIds: new Map(),
    fallbackFonts,
    imageClipSeq: 0,
  };
  if (clip) {
    defs.push(
      `<clipPath id="exm-export-clip" clipPathUnits="userSpaceOnUse"><rect x="${num(clip.x)}" y="${num(clip.y)}" width="${num(clip.w)}" height="${num(clip.h)}"/></clipPath>`,
    );
  }
  const body: string[] = [];
  // Bound labels that appear before their arrow in the element list are deferred
  // so the label text always renders on top of its container.
  const indexById = new Map<string, number>();
  elements.forEach((el, i) => {
    if (el && el.id !== undefined) indexById.set(String(el.id), i);
  });
  const deferredLabels: ExcalElement[] = [];
  elements.forEach((el, i) => {
    if (el && el.type === 'text' && typeof el.containerId === 'string' && arrowMasks.has(el.containerId)) {
      const container = byId.get(el.containerId);
      const cIdx = container ? indexById.get(String(container.id)) : undefined;
      if (container && arrowMasks.get(el.containerId)?.label === el && cIdx !== undefined && cIdx > i) {
        deferredLabels.push(el);
        return;
      }
    }
    renderElement(el, body, scene, warnings, ctx);
  });
  for (const el of deferredLabels) renderElement(el, body, scene, warnings, ctx);

  const embed = options.embedFonts !== false;
  const style = embed ? `<style>${embeddedFontCss(options.fontsDir ?? fontsDir())}</style>` : '';
  const defsSvg = defs.length ? `<defs>${defs.join('')}</defs>` : '';
  const bodySvg = clip
    ? `<g clip-path="url(#exm-export-clip)" stroke-linecap="round" stroke-linejoin="round">${body.join('\n')}</g>`
    : `<g stroke-linecap="round" stroke-linejoin="round">${body.join('\n')}</g>`;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${outW}" height="${outH}" ` +
    `viewBox="${num(minX - padding)} ${num(minY - padding)} ${num(vbW)} ${num(vbH)}" ` +
    `data-excalidraw-mcp="svg" style="background:${escXml(background)}">` +
    `${style}` +
    `${defsSvg}` +
    `<rect x="${num(minX - padding)}" y="${num(minY - padding)}" width="${num(vbW)}" height="${num(vbH)}" fill="${escXml(background)}"/>` +
    bodySvg +
    `</svg>\n`;

  // Dedupe warnings, keep order, cap.
  const uniqueWarnings = [...new Set(warnings)].slice(0, 20);
  return { svg, width: outW, height: outH, warnings: uniqueWarnings };
}
