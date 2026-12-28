// Tone/preset resolution and low-level Excalidraw style application.
import type { ExcalElement, Roundness, StyleProps } from './types.ts';
import { ToolError } from './types.ts';
import { normalizeFontFamily } from './text.ts';
import {
  resolveEdgeStyle,
  resolveShapeStyle,
  type EdgeStyle,
  type Preset,
  type ShapeStyle,
  type Tone,
} from './preset.ts';
import { isObj } from './scene.ts';

export const FILL_STYLES = ['hachure', 'cross-hatch', 'solid', 'zigzag'] as const;
export const STROKE_STYLES = ['solid', 'dashed', 'dotted'] as const;
export const TEXT_ALIGNS = ['left', 'center', 'right'] as const;
export const VERTICAL_ALIGNS = ['top', 'middle', 'bottom'] as const;
const STYLE_KEYS = [
  'strokeColor', 'backgroundColor', 'fillStyle', 'strokeWidth', 'strokeStyle', 'roughness', 'opacity',
  'roundness', 'fontFamily', 'fontSize', 'textAlign', 'verticalAlign', 'startArrowhead', 'endArrowhead', 'angle',
] as const;

const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|transparent|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\)|[a-zA-Z]{3,24})$/;

function color(v: unknown, key: string): string {
  if (typeof v !== 'string' || !COLOR_RE.test(v.trim())) throw new ToolError('invalid_style', `${key} must be a CSS color`);
  return v.trim();
}

function num(v: unknown, key: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new ToolError('invalid_style', `${key} must be a number in [${min}, ${max}]`);
  }
  return v;
}

function roundness(v: unknown): Roundness {
  if (v === null) return null;
  if (isObj(v)) {
    const type = v.type;
    if (type !== 1 && type !== 2 && type !== 3) throw new ToolError('invalid_style', 'roundness.type must be 1, 2 or 3');
    if (v.value !== undefined && (typeof v.value !== 'number' || !Number.isFinite(v.value) || v.value <= 0)) {
      throw new ToolError('invalid_style', 'roundness.value must be a positive number');
    }
    return v.value !== undefined ? { type, value: v.value } : { type };
  }
  throw new ToolError('invalid_style', 'roundness must be null or {type, value?}');
}

function arrowhead(v: unknown, key: string): string | null {
  if (v === null) return null;
  if (typeof v !== 'string' || !/^[a-z_]{1,24}$/.test(v)) throw new ToolError('invalid_style', `${key} must be an arrowhead name or null`);
  return v;
}

/** Validate and copy a low-level style object. Unknown keys are rejected. */
export function sanitizeStyle(raw: unknown, label = 'style'): StyleProps {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) throw new ToolError('invalid_style', `${label} must be an object`);
  const out: StyleProps = {};
  for (const key of Object.keys(raw)) {
    if (!(STYLE_KEYS as readonly string[]).includes(key)) {
      throw new ToolError('invalid_style', `${label}.${key} is not a style property (supported: ${STYLE_KEYS.join(', ')})`);
    }
  }
  if (raw.strokeColor !== undefined) out.strokeColor = color(raw.strokeColor, 'strokeColor');
  if (raw.backgroundColor !== undefined) out.backgroundColor = color(raw.backgroundColor, 'backgroundColor');
  if (raw.fillStyle !== undefined) {
    if (!(FILL_STYLES as readonly string[]).includes(raw.fillStyle)) throw new ToolError('invalid_style', `fillStyle must be one of ${FILL_STYLES.join('|')}`);
    out.fillStyle = raw.fillStyle;
  }
  if (raw.strokeWidth !== undefined) out.strokeWidth = num(raw.strokeWidth, 'strokeWidth', 0.1, 64);
  if (raw.strokeStyle !== undefined) {
    if (!(STROKE_STYLES as readonly string[]).includes(raw.strokeStyle)) throw new ToolError('invalid_style', `strokeStyle must be one of ${STROKE_STYLES.join('|')}`);
    out.strokeStyle = raw.strokeStyle;
  }
  if (raw.roughness !== undefined) out.roughness = num(raw.roughness, 'roughness', 0, 10);
  if (raw.opacity !== undefined) out.opacity = num(raw.opacity, 'opacity', 0, 100);
  if (raw.roundness !== undefined) out.roundness = roundness(raw.roundness);
  if (raw.fontFamily !== undefined) {
    if (typeof raw.fontFamily !== 'number' && typeof raw.fontFamily !== 'string') throw new ToolError('invalid_style', 'fontFamily must be an Excalidraw font id (1,2,3,5,6,7,8,9) or name');
    out.fontFamily = normalizeFontFamily(raw.fontFamily);
  }
  if (raw.fontSize !== undefined) out.fontSize = num(raw.fontSize, 'fontSize', 4, 400);
  if (raw.textAlign !== undefined) {
    if (!(TEXT_ALIGNS as readonly string[]).includes(raw.textAlign)) throw new ToolError('invalid_style', 'textAlign must be left|center|right');
    out.textAlign = raw.textAlign;
  }
  if (raw.verticalAlign !== undefined) {
    if (!(VERTICAL_ALIGNS as readonly string[]).includes(raw.verticalAlign)) throw new ToolError('invalid_style', 'verticalAlign must be top|middle|bottom');
    out.verticalAlign = raw.verticalAlign;
  }
  if (raw.startArrowhead !== undefined) out.startArrowhead = arrowhead(raw.startArrowhead, 'startArrowhead');
  if (raw.endArrowhead !== undefined) out.endArrowhead = arrowhead(raw.endArrowhead, 'endArrowhead');
  if (raw.angle !== undefined) out.angle = num(raw.angle, 'angle', -Math.PI * 2, Math.PI * 2);
  return out;
}

/** Apply style properties to an element in place. Arrowheads use Excalidraw's lowercase field names. */
export function applyStyle(el: ExcalElement, style: StyleProps): void {
  if (style.strokeColor !== undefined) el.strokeColor = style.strokeColor;
  if (style.backgroundColor !== undefined) el.backgroundColor = style.backgroundColor;
  if (style.fillStyle !== undefined) el.fillStyle = style.fillStyle;
  if (style.strokeWidth !== undefined) el.strokeWidth = style.strokeWidth;
  if (style.strokeStyle !== undefined) el.strokeStyle = style.strokeStyle;
  if (style.roughness !== undefined) el.roughness = style.roughness;
  if (style.opacity !== undefined) el.opacity = style.opacity;
  if (style.roundness !== undefined) el.roundness = style.roundness ? { ...style.roundness } : null;
  if (style.fontFamily !== undefined) el.fontFamily = style.fontFamily;
  if (style.fontSize !== undefined) el.fontSize = style.fontSize;
  if (style.textAlign !== undefined) el.textAlign = style.textAlign;
  if (style.verticalAlign !== undefined) el.verticalAlign = style.verticalAlign;
  if (style.startArrowhead !== undefined) el.startArrowhead = style.startArrowhead;
  if (style.endArrowhead !== undefined) el.endArrowhead = style.endArrowhead;
  if (style.angle !== undefined) el.angle = style.angle;
}

/** Find a tone by name (case-insensitive, "default" alias). */
export function findTone(preset: Preset, name: string | undefined): Tone | undefined {
  if (!name) return preset.tones[preset.defaultTone];
  if (name === 'default') return preset.tones[preset.defaultTone];
  if (preset.tones[name]) return preset.tones[name];
  const lowered = name.toLowerCase();
  for (const [k, v] of Object.entries(preset.tones)) if (k.toLowerCase() === lowered) return v;
  return undefined;
}

export interface ResolvedNodeStyle {
  tone: Tone;
  shapeStyle: ShapeStyle;
  /** Style props to apply to the container (non-text nodes). */
  container: StyleProps;
  /** Style props for the text label. */
  text: StyleProps;
  warnings: string[];
}

export function resolveNodeStyle(
  preset: Preset,
  shape: string,
  toneName: string | undefined,
  overrides: StyleProps | undefined,
): ResolvedNodeStyle {
  const warnings: string[] = [];
  let tone = findTone(preset, toneName);
  if (!tone) {
    warnings.push(`tone:${toneName}`);
    tone = findTone(preset, undefined)!;
  }
  const base = resolveShapeStyle(preset, shape);
  const shapeStyle: ShapeStyle = { ...base, strokeColor: tone.stroke, backgroundColor: tone.fill };
  const container: StyleProps = {
    strokeColor: shapeStyle.strokeColor,
    backgroundColor: shapeStyle.backgroundColor,
    fillStyle: shapeStyle.fillStyle,
    strokeWidth: shapeStyle.strokeWidth,
    strokeStyle: shapeStyle.strokeStyle,
    roughness: shapeStyle.roughness,
    roundness: shapeStyle.roundness,
    opacity: shapeStyle.opacity,
  };
  const typ = preset.typography;
  const text: StyleProps = {
    strokeColor: tone.text,
    fontSize: typ.fontSize,
    fontFamily: typ.fontFamily,
    textAlign: typ.textAlign,
    verticalAlign: typ.verticalAlign,
  };
  if (overrides) {
    applyStyleProps(container, overrides);
    if (overrides.fontFamily !== undefined) text.fontFamily = overrides.fontFamily;
    if (overrides.fontSize !== undefined) text.fontSize = overrides.fontSize;
    if (overrides.textAlign !== undefined) text.textAlign = overrides.textAlign;
    if (overrides.verticalAlign !== undefined) text.verticalAlign = overrides.verticalAlign;
    if (overrides.opacity !== undefined) text.opacity = overrides.opacity;
    if (overrides.angle !== undefined) text.angle = overrides.angle;
    if (overrides.strokeColor !== undefined && shape === 'text') text.strokeColor = overrides.strokeColor;
    if (overrides.roughness !== undefined) text.roughness = overrides.roughness;
  }
  return { tone, shapeStyle, container, text, warnings };
}

function applyStyleProps(target: StyleProps, src: StyleProps): void {
  for (const k of STYLE_KEYS) {
    const v = (src as Record<string, unknown>)[k];
    if (v !== undefined) (target as Record<string, unknown>)[k] = v;
  }
}

export interface ResolvedEdgeStyle {
  tone: Tone;
  style: EdgeStyle & { elbowed?: boolean };
  label: StyleProps;
  warnings: string[];
}

export function resolveEdgeVisuals(
  preset: Preset,
  kind: string,
  toneName: string | undefined,
  overrides: StyleProps | undefined,
): ResolvedEdgeStyle {
  const warnings: string[] = [];
  let tone = findTone(preset, toneName);
  if (!tone) {
    warnings.push(`tone:${toneName}`);
    tone = findTone(preset, undefined)!;
  }
  const base = resolveEdgeStyle(preset, kind);
  const style = { ...base, strokeColor: tone.edge ?? tone.stroke };
  if (overrides) {
    applyStyleProps(style, overrides);
    if (overrides.strokeColor !== undefined) style.strokeColor = overrides.strokeColor;
  }
  const lbl = preset.edge.label;
  const label: StyleProps = {
    strokeColor: tone.text,
    backgroundColor: lbl.background ?? 'transparent',
    fontFamily: lbl.fontFamily,
    fontSize: lbl.fontSize,
    textAlign: 'center',
    verticalAlign: 'middle',
  };
  if (overrides?.fontFamily !== undefined) label.fontFamily = overrides.fontFamily;
  if (overrides?.fontSize !== undefined) label.fontSize = overrides.fontSize;
  if (overrides?.opacity !== undefined) label.opacity = overrides.opacity;
  return { tone, style, label, warnings };
}

export function toneStyle(preset: Preset, toneName: string | undefined, target: 'node' | 'edge' | 'text'): { style: StyleProps; warnings: string[] } {
  const warnings: string[] = [];
  let tone = findTone(preset, toneName);
  if (!tone) {
    warnings.push(`tone:${toneName}`);
    tone = findTone(preset, undefined)!;
  }
  if (target === 'node') return { style: { backgroundColor: tone.fill, strokeColor: tone.stroke }, warnings };
  if (target === 'edge') return { style: { strokeColor: tone.edge ?? tone.stroke }, warnings };
  return { style: { strokeColor: tone.text }, warnings };
}
