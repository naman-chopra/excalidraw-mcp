// Canonical Excalidraw scene helpers. Everything here preserves unknown
// element properties and `customData` exactly: elements are shallow-copied and
// only known fields are ever written.
import { ToolError, type AppState, type ExcalElement, type ExcalScene } from './types.ts';
import { orderKey } from './ids.ts';

export const SCENE_TYPE = 'excalidraw';
export const SCENE_VERSION = 2;

export function isObj(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function emptyAppState(background = '#ffffff'): AppState {
  return {
    viewBackgroundColor: background,
    theme: 'light',
    gridSize: null,
    gridModeEnabled: false,
    currentItemFontFamily: 5,
    currentItemFontSize: 20,
    currentItemStrokeColor: '#1e1e1e',
    currentItemBackgroundColor: 'transparent',
    currentItemFillStyle: 'solid',
    currentItemStrokeWidth: 2,
    currentItemRoughness: 1,
    currentItemStrokeStyle: 'solid',
    currentItemTextAlign: 'left',
    currentItemStartArrowhead: null,
    currentItemEndArrowhead: 'arrow',
  };
}

export function emptyScene(background = '#ffffff', source = 'excalidraw-mcp'): ExcalScene {
  return {
    type: SCENE_TYPE,
    version: SCENE_VERSION,
    source,
    elements: [],
    appState: emptyAppState(background),
    files: {},
  };
}

export function cloneScene(scene: ExcalScene): ExcalScene {
  return structuredClone(scene);
}

/** Keep only live elements (isDeleted false); freshly built scenes have no tombstones. */
export function activeElements(scene: ExcalScene): ExcalElement[] {
  return scene.elements.filter((el) => !el.isDeleted);
}

function finiteOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * Validate arbitrary parsed JSON as an Excalidraw scene. Unknown properties are
 * preserved. Invalid elements are dropped and reported in `warnings`.
 */
export function normalizeScene(raw: unknown, opts: { background?: string; warnings?: string[] } = {}): ExcalScene {
  if (!isObj(raw)) throw new ToolError('invalid_scene', 'Scene must be a JSON object');
  if (raw.type !== undefined && raw.type !== SCENE_TYPE) throw new ToolError('invalid_scene', `Unsupported scene type "${String(raw.type)}"`);
  if (raw.version !== undefined && typeof raw.version !== 'number') throw new ToolError('invalid_scene', 'Scene version must be a number');
  if (!Array.isArray(raw.elements)) throw new ToolError('invalid_scene', 'Scene is missing an elements array');

  const warnings = opts.warnings;
  const seen = new Set<string>();
  const elements: ExcalElement[] = [];
  let dropped = 0;
  for (const item of raw.elements) {
    if (!isObj(item) || typeof item.id !== 'string' || item.id.length === 0 || typeof item.type !== 'string') {
      dropped++;
      continue;
    }
    if (seen.has(item.id)) {
      dropped++;
      continue;
    }
    seen.add(item.id);
    const el = item as ExcalElement;
    el.x = finiteOr(el.x, 0);
    el.y = finiteOr(el.y, 0);
    el.width = finiteOr(el.width, 0);
    el.height = finiteOr(el.height, 0);
    elements.push(el);
  }
  if (dropped > 0 && warnings) warnings.push(`dropped ${dropped} invalid/duplicate element(s)`);

  const appState: AppState = isObj(raw.appState) ? { ...(raw.appState as AppState) } : emptyAppState(opts.background);
  if (typeof appState.viewBackgroundColor !== 'string') appState.viewBackgroundColor = opts.background ?? '#ffffff';
  const files: Record<string, any> = isObj(raw.files) ? { ...raw.files } : {};

  const scene: ExcalScene = {
    ...(raw as Record<string, any>),
    type: SCENE_TYPE,
    version: SCENE_VERSION,
    elements,
    appState,
    files,
  };
  return scene as ExcalScene;
}

/** Serialize a scene as the standard `.excalidraw` JSON file text. */
export function serializeExcalidrawFile(scene: ExcalScene, pretty = true): string {
  const out: ExcalScene = {
    type: SCENE_TYPE,
    version: SCENE_VERSION,
    ...(scene.source ? { source: scene.source } : {}),
    elements: scene.elements,
    appState: scene.appState,
    files: scene.files ?? {},
  };
  // Preserve any extra top-level keys of the source scene.
  for (const [k, v] of Object.entries(scene)) {
    if (!(k in out)) (out as any)[k] = v;
  }
  return JSON.stringify(out, null, pretty ? 2 : undefined) + (pretty ? '\n' : '');
}

/** Parse `.excalidraw` JSON text. */
export function parseExcalidrawFile(text: string, warnings?: string[]): ExcalScene {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ToolError('invalid_scene', 'Invalid JSON in .excalidraw file');
  }
  return normalizeScene(raw, { warnings });
}

/** Assign contiguous fractional-index keys in current z-order. */
export function assignIndices<T extends ExcalElement[]>(elements: T): T {
  for (let i = 0; i < elements.length; i++) elements[i]!.index = orderKey(i);
  return elements;
}

/** Strip `index` keys (used when comparing scenes ignoring z-order keys). */
export function withoutIndices(scene: ExcalScene): ExcalScene {
  const copy = cloneScene(scene);
  for (const el of copy.elements) delete el.index;
  return copy;
}

/** Stable JSON string for hashing/etag (key order independent). */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  if (isObj(value)) {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
  }
  return JSON.stringify(value ?? null);
}

export interface Bounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Geometric bounding box of active elements (axis aligned, rotation ignored). */
export function sceneBounds(elements: ExcalElement[]): Bounds | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let any = false;
  for (const el of elements) {
    if (el.isDeleted) continue;
    if (el.type === 'arrow' || el.type === 'line' || el.type === 'freedraw') {
      const pts = Array.isArray(el.points) ? el.points : [];
      for (const [px, py] of pts) {
        any = true;
        minX = Math.min(minX, el.x + px);
        minY = Math.min(minY, el.y + py);
        maxX = Math.max(maxX, el.x + px);
        maxY = Math.max(maxY, el.y + py);
      }
      if (pts.length === 0) {
        any = true;
        minX = Math.min(minX, el.x); minY = Math.min(minY, el.y);
        maxX = Math.max(maxX, el.x + Math.abs(el.width)); maxY = Math.max(maxY, el.y + Math.abs(el.height));
      }
      continue;
    }
    any = true;
    minX = Math.min(minX, el.x);
    minY = Math.min(minY, el.y);
    maxX = Math.max(maxX, el.x + Math.abs(el.width));
    maxY = Math.max(maxY, el.y + Math.abs(el.height));
  }
  if (!any) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** Called on every scene before persisting: validate size/shape limits. */
export interface SceneLimits {
  maxElements?: number;
  maxSceneBytes?: number;
}

export function enforceSceneLimits(scene: ExcalScene, limits: SceneLimits = {}): void {
  const maxElements = limits.maxElements ?? 5000;
  if (scene.elements.length > maxElements) {
    throw new ToolError('scene_too_large', `Scene has ${scene.elements.length} elements (limit ${maxElements})`, 413);
  }
  const maxBytes = limits.maxSceneBytes ?? 8 * 1024 * 1024;
  const bytes = new TextEncoder().encode(JSON.stringify(scene)).length;
  if (bytes > maxBytes) {
    throw new ToolError('scene_too_large', `Scene is ${bytes} bytes (limit ${maxBytes})`, 413);
  }
}
