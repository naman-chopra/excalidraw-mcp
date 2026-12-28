// Versioned, data-driven style presets. Presets are JSON files (built-in ones
// live in packages/core/presets, user/workspace presets are loaded from
// configured directories by the daemon). No branding is hardcoded in code.
import defaultPresetJson from '../presets/default.json' with { type: 'json' };
import darkPresetJson from '../presets/dark.json' with { type: 'json' };
import printPresetJson from '../presets/print.json' with { type: 'json' };
import quanglizPresetJson from '../presets/quangliz.json' with { type: 'json' };
import { ToolError, type Arrowhead, type FillStyle, type Roundness, type StrokeStyle, type TextAlign, type VerticalAlign } from './types.ts';

export interface ShapeStyle {
  strokeColor: string;
  backgroundColor: string;
  fillStyle: FillStyle | string;
  strokeWidth: number;
  strokeStyle: StrokeStyle | string;
  roughness: number;
  roundness: Roundness;
  opacity: number;
}

export interface EdgeStyle extends ShapeStyle {
  startArrowhead: Arrowhead;
  endArrowhead: Arrowhead;
}

export interface Tone {
  fill: string;
  stroke: string;
  text: string;
  edge?: string;
}

export interface Preset {
  schema: 1;
  name: string;
  version: string;
  title?: string;
  description?: string;
  canvas: { background: string; theme: 'light' | 'dark'; gridSize?: number | null };
  typography: {
    fontFamily: number;
    fontSize: number;
    titleFontFamily?: number;
    titleFontSize?: number;
    edgeLabelFontSize?: number;
    textAlign: TextAlign;
    verticalAlign: VerticalAlign;
    lineHeight?: number;
  };
  shape: ShapeStyle & {
    textColor: string;
    padding: { x: number; y: number };
    minWidth: number;
    minHeight: number;
    shapes?: Record<string, Partial<ShapeStyle>>;
  };
  edge: EdgeStyle & {
    label: { fontFamily: number; fontSize: number; color: string; background?: string };
    kinds?: Record<string, Partial<EdgeStyle> & { elbowed?: boolean }>;
  };
  heading?: { fontFamily?: number; fontSize?: number; color?: string };
  tones: Record<string, Tone>;
  defaultTone: string;
  layout: { direction: 'LR' | 'TB'; rankGap: number; nodeGap: number; padding: number; titleGap?: number };
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|transparent|rgba?\([^)]*\)|hsla?\([^)]*\)|[a-zA-Z]+)$/;

function isObj(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function reqString(obj: Record<string, any>, key: string, errors: string[], color = false): void {
  const v = obj[key];
  if (typeof v !== 'string' || v.length === 0 || v.length > 120) errors.push(`${key}: expected non-empty string`);
  else if (color && !COLOR_RE.test(v)) errors.push(`${key}: unsupported color "${v}"`);
}

function reqNumber(obj: Record<string, any>, key: string, errors: string[], min = 0, max = 1e6): void {
  const v = obj[key];
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) errors.push(`${key}: expected number in [${min}, ${max}]`);
}

function checkRoundness(v: unknown, label: string, errors: string[]): void {
  if (v === null || v === undefined) return;
  if (!isObj(v) || typeof v.type !== 'number' || ![1, 2, 3].includes(v.type)) errors.push(`${label}: roundness must be null or {type:1|2|3, value?}`);
  else if (v.value !== undefined && (typeof v.value !== 'number' || v.value <= 0)) errors.push(`${label}.value: expected positive number`);
}

function checkShapeStyle(s: Record<string, any>, label: string, errors: string[], partial: boolean): void {
  const need = (key: string, fn: () => void) => {
    if (!partial || s[key] !== undefined) fn();
  };
  need('strokeColor', () => reqString(s, 'strokeColor', errors, true));
  need('backgroundColor', () => reqString(s, 'backgroundColor', errors, true));
  need('fillStyle', () => {
    if (!['hachure', 'cross-hatch', 'solid', 'zigzag'].includes(s.fillStyle)) errors.push(`${label}.fillStyle: unknown fill style`);
  });
  need('strokeWidth', () => reqNumber(s, 'strokeWidth', errors, 0.1, 64));
  need('strokeStyle', () => {
    if (!['solid', 'dashed', 'dotted'].includes(s.strokeStyle)) errors.push(`${label}.strokeStyle: unknown stroke style`);
  });
  need('roughness', () => reqNumber(s, 'roughness', errors, 0, 10));
  need('roundness', () => checkRoundness(s.roundness, `${label}.roundness`, errors));
  need('opacity', () => reqNumber(s, 'opacity', errors, 0, 100));
}

function checkEdgeStyle(s: Record<string, any>, label: string, errors: string[], partial: boolean): void {
  checkShapeStyle(s, label, errors, partial);
  if (!partial || s.startArrowhead !== undefined) {
    const v = s.startArrowhead;
    if (v !== null && typeof v !== 'string') errors.push(`${label}.startArrowhead: expected string or null`);
  }
  if (!partial || s.endArrowhead !== undefined) {
    const v = s.endArrowhead;
    if (v !== null && typeof v !== 'string') errors.push(`${label}.endArrowhead: expected string or null`);
  }
}

/** Validate and normalize a preset JSON object. Throws with every problem found. */
export function parsePreset(raw: unknown, source = 'preset'): Preset {
  const errors: string[] = [];
  if (!isObj(raw)) throw new Error(`${source}: preset must be a JSON object`);
  if (raw.schema !== 1) errors.push(`schema: expected 1 (got ${JSON.stringify(raw.schema)})`);
  if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) errors.push('name: expected [a-z0-9][a-z0-9_-]{0,47}');
  if (typeof raw.version !== 'string' || !VERSION_RE.test(raw.version)) errors.push('version: expected semver like "1.0.0"');
  if (raw.title !== undefined && typeof raw.title !== 'string') errors.push('title: expected string');
  if (raw.description !== undefined && typeof raw.description !== 'string') errors.push('description: expected string');

  if (!isObj(raw.canvas)) errors.push('canvas: expected object');
  else {
    reqString(raw.canvas, 'background', errors, true);
    if (raw.canvas.theme !== 'light' && raw.canvas.theme !== 'dark') errors.push('canvas.theme: expected "light" or "dark"');
  }

  if (!isObj(raw.typography)) errors.push('typography: expected object');
  else {
    reqNumber(raw.typography, 'fontFamily', errors, 1, 9);
    reqNumber(raw.typography, 'fontSize', errors, 4, 200);
    if (raw.typography.titleFontSize !== undefined) reqNumber(raw.typography, 'titleFontSize', errors, 4, 200);
    if (raw.typography.edgeLabelFontSize !== undefined) reqNumber(raw.typography, 'edgeLabelFontSize', errors, 4, 200);
    if (!['left', 'center', 'right'].includes(raw.typography.textAlign)) errors.push('typography.textAlign: expected left|center|right');
    if (!['top', 'middle', 'bottom'].includes(raw.typography.verticalAlign)) errors.push('typography.verticalAlign: expected top|middle|bottom');
  }

  if (!isObj(raw.shape)) errors.push('shape: expected object');
  else {
    checkShapeStyle(raw.shape, 'shape', errors, false);
    reqString(raw.shape, 'textColor', errors, true);
    if (!isObj(raw.shape.padding)) errors.push('shape.padding: expected {x,y}');
    else {
      reqNumber(raw.shape.padding, 'x', errors, 0, 400);
      reqNumber(raw.shape.padding, 'y', errors, 0, 400);
    }
    reqNumber(raw.shape, 'minWidth', errors, 10, 5000);
    reqNumber(raw.shape, 'minHeight', errors, 10, 5000);
    if (raw.shape.shapes !== undefined) {
      if (!isObj(raw.shape.shapes)) errors.push('shape.shapes: expected object keyed by shape');
      else for (const [k, v] of Object.entries(raw.shape.shapes)) {
        if (!isObj(v)) errors.push(`shape.shapes.${k}: expected object`);
        else checkShapeStyle(v, `shape.shapes.${k}`, errors, true);
      }
    }
  }

  if (!isObj(raw.edge)) errors.push('edge: expected object');
  else {
    checkEdgeStyle(raw.edge, 'edge', errors, false);
    if (!isObj(raw.edge.label)) errors.push('edge.label: expected object');
    else {
      reqNumber(raw.edge.label, 'fontFamily', errors, 1, 9);
      reqNumber(raw.edge.label, 'fontSize', errors, 4, 200);
      reqString(raw.edge.label, 'color', errors, true);
      if (raw.edge.label.background !== undefined) reqString(raw.edge.label, 'background', errors, true);
    }
    if (raw.edge.kinds !== undefined) {
      if (!isObj(raw.edge.kinds)) errors.push('edge.kinds: expected object keyed by kind');
      else for (const [k, v] of Object.entries(raw.edge.kinds)) {
        if (!isObj(v)) errors.push(`edge.kinds.${k}: expected object`);
        else checkEdgeStyle(v, `edge.kinds.${k}`, errors, true);
      }
    }
  }

  if (raw.heading !== undefined) {
    if (!isObj(raw.heading)) errors.push('heading: expected object');
    else {
      if (raw.heading.fontFamily !== undefined) reqNumber(raw.heading, 'fontFamily', errors, 1, 9);
      if (raw.heading.fontSize !== undefined) reqNumber(raw.heading, 'fontSize', errors, 4, 200);
      if (raw.heading.color !== undefined) reqString(raw.heading, 'color', errors, true);
    }
  }

  if (!isObj(raw.tones) || Object.keys(raw.tones).length === 0) errors.push('tones: expected non-empty object');
  else {
    if (Object.keys(raw.tones).length > 64) errors.push('tones: too many tones (max 64)');
    for (const [name, tone] of Object.entries(raw.tones)) {
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(name)) errors.push(`tones.${name}: invalid tone name`);
      if (!isObj(tone)) { errors.push(`tones.${name}: expected object`); continue; }
      for (const k of ['fill', 'stroke', 'text'] as const) reqString(tone, k, errors, true);
      if (tone.edge !== undefined) reqString(tone, 'edge', errors, true);
    }
    if (typeof raw.defaultTone !== 'string' || !isObj(raw.tones[raw.defaultTone])) errors.push(`defaultTone: must name a key of tones`);
  }

  if (!isObj(raw.layout)) errors.push('layout: expected object');
  else {
    if (raw.layout.direction !== 'LR' && raw.layout.direction !== 'TB') errors.push('layout.direction: expected LR or TB');
    reqNumber(raw.layout, 'rankGap', errors, 0, 5000);
    reqNumber(raw.layout, 'nodeGap', errors, 0, 5000);
    reqNumber(raw.layout, 'padding', errors, 0, 5000);
    if (raw.layout.titleGap !== undefined) reqNumber(raw.layout, 'titleGap', errors, 0, 5000);
  }

  if (errors.length) throw new Error(`${source}: invalid preset: ${errors.join('; ')}`);
  return raw as Preset;
}

export const BUILTIN_PRESETS: Preset[] = [
  defaultPresetJson as unknown as Preset,
  darkPresetJson as unknown as Preset,
  printPresetJson as unknown as Preset,
  quanglizPresetJson as unknown as Preset,
].map((p) => parsePreset(p, `builtin:${(p as any).name}`));

export interface PresetRegistryOptions {
  builtins?: Preset[];
}

export class PresetRegistry {
  private readonly presets = new Map<string, { preset: Preset; source: string }>();
  readonly warnings: string[] = [];

  constructor(opts: PresetRegistryOptions = {}) {
    for (const p of opts.builtins ?? BUILTIN_PRESETS) {
      const parsed = parsePreset(p, `builtin:${(p as any)?.name ?? 'preset'}`);
      this.presets.set(parsed.name, { preset: parsed, source: 'builtin' });
    }
  }

  /** Register a preset object or JSON string. Throws on invalid input. */
  register(raw: unknown, source = 'user'): Preset {
    const preset = typeof raw === 'string' ? parsePreset(JSON.parse(raw), source) : parsePreset(raw, source);
    const existing = this.presets.get(preset.name);
    if (existing && existing.source === 'builtin') {
      // User presets may override built-ins by name; last registration wins.
    }
    this.presets.set(preset.name, { preset, source });
    return preset;
  }

  /** Register without throwing; records a warning and returns null on failure. */
  tryRegister(raw: unknown, source = 'user'): Preset | null {
    try {
      return this.register(raw, source);
    } catch (err) {
      this.warnings.push(err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  has(name: string): boolean {
    return this.presets.has(name);
  }

  resolve(name?: string): Preset {
    const key = name && name.length > 0 ? name : 'default';
    const found = this.presets.get(key);
    if (!found) {
      throw new ToolError('preset_not_found', `Unknown preset "${key}". Available: ${this.names().join(', ')}`);
    }
    return found.preset;
  }

  names(): string[] {
    return [...this.presets.keys()].sort();
  }

  list(): Array<{ name: string; version: string; title?: string; source: string }> {
    return [...this.presets.entries()]
      .map(([name, v]) => ({ name, version: v.preset.version, ...(v.preset.title ? { title: v.preset.title } : {}), source: v.source }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}

export function resolveShapeStyle(preset: Preset, shape: string): ShapeStyle & { textColor?: string } {
  const base: ShapeStyle = {
    strokeColor: preset.shape.strokeColor,
    backgroundColor: preset.shape.backgroundColor,
    fillStyle: preset.shape.fillStyle,
    strokeWidth: preset.shape.strokeWidth,
    strokeStyle: preset.shape.strokeStyle,
    roughness: preset.shape.roughness,
    roundness: preset.shape.roundness,
    opacity: preset.shape.opacity,
  };
  const override = preset.shape.shapes?.[shape];
  return override ? { ...base, ...override } : base;
}

export function resolveEdgeStyle(preset: Preset, kind: string): EdgeStyle & { elbowed?: boolean } {
  const e = preset.edge;
  const base: EdgeStyle = {
    strokeColor: e.strokeColor,
    backgroundColor: e.backgroundColor ?? 'transparent',
    fillStyle: e.fillStyle ?? 'solid',
    strokeWidth: e.strokeWidth,
    strokeStyle: e.strokeStyle,
    roughness: e.roughness,
    roundness: e.roundness,
    startArrowhead: e.startArrowhead,
    endArrowhead: e.endArrowhead,
    opacity: e.opacity,
  };
  const override = preset.edge.kinds?.[kind === 'elbow' ? 'elbow' : kind] ?? (kind === 'elbow' ? preset.edge.kinds?.arrow : undefined);
  const merged = override ? { ...base, ...override } : base;
  if (kind === 'elbow') merged.roundness = override?.roundness !== undefined ? override.roundness : { type: 2 };
  return merged;
}
