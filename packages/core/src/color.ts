// Color helpers for export dark mode and validation. Dark mode approximates
// Excalidraw's CSS export filter `invert(93%) hue-rotate(180deg)` per color so
// SVG/PNG/JSON exports remain deterministic and independent of browser CSS.
import type { ExcalElement, ExcalScene } from './types.ts';
import { cloneScene } from './scene.ts';

const NAMED: Record<string, [number, number, number]> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  red: [255, 0, 0],
  green: [0, 128, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  orange: [255, 165, 0],
  purple: [128, 0, 128],
  pink: [255, 192, 203],
  cyan: [0, 255, 255],
  magenta: [255, 0, 255],
  transparent: [0, 0, 0],
};

function parseColor(color: string): { r: number; g: number; b: number; a: number } | null {
  const s = color.trim().toLowerCase();
  if (!s || s === 'transparent' || s === 'none') return null;
  if (s in NAMED) {
    const [r, g, b] = NAMED[s]!;
    return { r, g, b, a: s === 'transparent' ? 0 : 1 };
  }
  const hex = /^#([0-9a-f]{3,8})$/.exec(s);
  if (hex) {
    let h = hex[1]!;
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    else if (h.length === 4) h = h.split('').map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return null;
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }
  const rgb = /^rgba?\(([^)]+)\)$/.exec(s);
  if (rgb) {
    const parts = rgb[1]!.split(/[,\s/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const num = (p: string, max: number) => (p.endsWith('%') ? (parseFloat(p) / 100) * max : parseFloat(p));
    const r = num(parts[0]!, 255);
    const g = num(parts[1]!, 255);
    const b = num(parts[2]!, 255);
    let a = 1;
    if (parts.length >= 4) a = parts[3]!.endsWith('%') ? parseFloat(parts[3]!) / 100 : parseFloat(parts[3]!);
    if (![r, g, b, a].every(Number.isFinite)) return null;
    return { r, g, b, a };
  }
  return null;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

/**
 * Transform a color as Excalidraw's dark export filter does: invert(93%)
 * followed by hue-rotate(180deg). Unsupported color syntaxes are returned
 * unchanged (SVG/CSS named colors or variables).
 */
export function transformDarkColor(color: string): string {
  const c = parseColor(color);
  if (!c || c.a <= 0) return color;
  // CSS invert(p): c' = c*(1-p) + (255-c)*p, p=0.93.
  const p = 0.93;
  const ir = c.r * (1 - p) + (255 - c.r) * p;
  const ig = c.g * (1 - p) + (255 - c.g) * p;
  const ib = c.b * (1 - p) + (255 - c.b) * p;
  // CSS hue-rotate(180deg) matrix (acos=-1, asin=0).
  const r = -0.574 * ir + 1.43 * ig + 0.144 * ib;
  const g = 0.426 * ir + 0.43 * ig + 0.144 * ib;
  const b = 0.426 * ir + 1.43 * ig - 0.856 * ib;
  const hex = (n: number) => clampByte(n).toString(16).padStart(2, '0');
  if (c.a < 0.999) return `rgba(${clampByte(r)}, ${clampByte(g)}, ${clampByte(b)}, ${Math.round(c.a * 1000) / 1000})`;
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function transformEl(el: ExcalElement): void {
  if (typeof el.strokeColor === 'string') el.strokeColor = transformDarkColor(el.strokeColor);
  if (typeof el.backgroundColor === 'string') el.backgroundColor = transformDarkColor(el.backgroundColor);
  if (el.type === 'text' && typeof el.background === 'string') el.background = transformDarkColor(el.background);
  // Nested customData is preserved untouched.
}

/** Return a clone of the scene with Excalidraw-like dark colors applied. */
export function darkenScene(scene: ExcalScene): ExcalScene {
  const copy = cloneScene(scene);
  for (const el of copy.elements) if (el) transformEl(el);
  const app = copy.appState as Record<string, unknown> | undefined;
  if (app) {
    if (typeof app.viewBackgroundColor === 'string') app.viewBackgroundColor = transformDarkColor(app.viewBackgroundColor);
    app.theme = 'dark';
  }
  return copy;
}
