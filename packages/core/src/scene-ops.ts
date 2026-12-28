// Scene-level utilities for import merge and export scoping.
import { ToolError, type ExcalElement, type ExcalScene } from './types.ts';
import { assignIndices, cloneScene } from './scene.ts';
import { elementBox } from './query.ts';
import { blockId } from './ids.ts';

function rewriteRefs(el: ExcalElement, idMap: Map<string, string>, fileMap: Map<string, string>): void {
  if (idMap.has(el.id)) el.id = idMap.get(el.id)!;
  if (Array.isArray(el.boundElements)) {
    for (const ref of el.boundElements) if (ref && typeof ref.id === 'string' && idMap.has(ref.id)) ref.id = idMap.get(ref.id)!;
  }
  if (typeof el.containerId === 'string' && idMap.has(el.containerId)) el.containerId = idMap.get(el.containerId)!;
  if (typeof el.frameId === 'string' && idMap.has(el.frameId)) el.frameId = idMap.get(el.frameId)!;
  if (el.startBinding && typeof el.startBinding.elementId === 'string' && idMap.has(el.startBinding.elementId)) el.startBinding.elementId = idMap.get(el.startBinding.elementId)!;
  if (el.endBinding && typeof el.endBinding.elementId === 'string' && idMap.has(el.endBinding.elementId)) el.endBinding.elementId = idMap.get(el.endBinding.elementId)!;
  if (el.type === 'image' && typeof el.fileId === 'string' && fileMap.has(el.fileId)) el.fileId = fileMap.get(el.fileId)!;
}

function allocUnique(base: string, used: Set<string>, maxLen = 64): string {
  const stem = base.length > maxLen - 4 ? base.slice(0, maxLen - 4) : base;
  let candidate = `${stem}-2`;
  let n = 3;
  while (used.has(candidate)) candidate = `${stem}-${n++}`;
  used.add(candidate);
  return candidate;
}

export interface MergeResult {
  scene: ExcalScene;
  addedIds: string[];
  warnings: string[];
}

/** Merge an imported scene into the current one, remapping colliding element/file ids. */
export function mergeScenes(current: ExcalScene, incoming: ExcalScene): MergeResult {
  const scene = cloneScene(current);
  const warnings: string[] = [];
  const inc = cloneScene(incoming);
  if (!isObjFiles(inc.files)) inc.files = {};
  if (!isObjFiles(scene.files)) scene.files = {};
  const fileMap = new Map<string, string>();
  const usedFiles = new Set<string>(Object.keys(scene.files));
  for (const [fid, fdata] of Object.entries(inc.files)) {
    const existing = scene.files[fid];
    if (existing && existing !== fdata) {
      if (existing?.dataURL && fdata?.dataURL && existing.dataURL === fdata.dataURL) continue;
      const next = allocUnique(fid, usedFiles, 128);
      fileMap.set(fid, next);
      scene.files[next] = fdata;
    } else if (!existing) {
      scene.files[fid] = fdata;
      usedFiles.add(fid);
    }
  }
  const usedIds = new Set<string>(scene.elements.map((e) => e.id));
  const idMap = new Map<string, string>();
  for (const el of inc.elements) {
    if (!el || typeof el.id !== 'string' || el.id.length === 0) continue;
    if (usedIds.has(el.id)) {
      const next = allocUnique(el.id, usedIds, 64);
      idMap.set(el.id, next);
    } else {
      usedIds.add(el.id);
    }
  }
  const existingGroups = new Set<string>();
  for (const e of scene.elements) for (const g of e.groupIds ?? []) if (typeof g === 'string') existingGroups.add(g);
  const groupMap = new Map<string, string>();
  const mapGroup = (g: string): string => {
    if (!existingGroups.has(g)) return g;
    let mapped = groupMap.get(g);
    if (!mapped) {
      const stem = `g:${blockId(`import:${g}`)}`;
      mapped = stem;
      let n = 2;
      while (existingGroups.has(mapped) || [...groupMap.values()].includes(mapped)) mapped = `${stem}-${n++}`;
      groupMap.set(g, mapped);
    }
    return mapped;
  };
  const addedIds: string[] = [];
  for (const el of inc.elements) {
    if (!el || typeof el.id !== 'string' || el.id.length === 0) continue;
    rewriteRefs(el, idMap, fileMap);
    if (Array.isArray(el.groupIds) && el.groupIds.length) {
      el.groupIds = el.groupIds.map((g) => (typeof g === 'string' ? mapGroup(g) : g));
    }
    scene.elements.push(el);
    addedIds.push(el.id);
  }
  if (idMap.size) warnings.push(`import:remapped:${idMap.size}`);
  if (fileMap.size) warnings.push(`import:files-remapped:${fileMap.size}`);
  assignIndices(scene.elements);
  return { scene, addedIds, warnings };
}

function isObjFiles(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export interface ExportScopeResult {
  scene: ExcalScene;
  clip?: { x: number; y: number; w: number; h: number };
  bounds?: { x: number; y: number; w: number; h: number };
  warnings: string[];
}

function filterFilesForElements(scene: ExcalScene, elements: ExcalElement[]): Record<string, any> {
  const keep = new Set<string>();
  for (const el of elements) {
    if (el.type === 'image' && typeof el.fileId === 'string') keep.add(el.fileId);
  }
  const files: Record<string, any> = {};
  for (const id of keep) if (scene.files && id in scene.files) files[id] = scene.files[id];
  return files;
}

/** Scope a scene for export by element ids (with bound text labels) or by frame bounds. */
export function selectExportScene(scene: ExcalScene, opts: { ids?: string[]; frameId?: string }): ExportScopeResult {
  const warnings: string[] = [];
  if (opts.ids !== undefined && opts.frameId !== undefined) {
    throw new ToolError('invalid_input', 'ids and frameId are mutually exclusive');
  }
  const active = scene.elements.filter((el) => el && !el.isDeleted);
  const byId = new Map(active.map((el) => [el.id, el]));
  if (opts.ids !== undefined) {
    if (!Array.isArray(opts.ids) || opts.ids.length === 0 || opts.ids.length > 500 || opts.ids.some((id) => typeof id !== 'string' || id.length === 0)) {
      throw new ToolError('invalid_input', 'ids must be a non-empty array of element ids (max 500)');
    }
    const missing = opts.ids.filter((id) => !byId.has(id));
    if (missing.length) throw new ToolError('not_found', `Unknown element id(s): ${missing.slice(0, 10).join(', ')}`, 404);
    const include = new Set<string>(opts.ids);
    // Closure: bound labels/arrows, binding endpoints, containers and frame children.
    const queue = [...include];
    while (queue.length > 0) {
      const id = queue.shift()!;
      const el = byId.get(id);
      if (!el) continue;
      const add = (refId: string | undefined | null) => {
        if (!refId || include.has(refId) || !byId.has(refId)) return;
        include.add(refId);
        queue.push(refId);
      };
      for (const ref of el.boundElements ?? []) add(ref.id);
      if (el.startBinding?.elementId) add(el.startBinding.elementId);
      if (el.endBinding?.elementId) add(el.endBinding.elementId);
      if (el.containerId) add(el.containerId);
      if (el.type === 'frame') {
        for (const child of active) if (child.frameId === el.id) add(child.id);
      }
    }
    const elements = scene.elements.filter((el) => include.has(el.id)).map((el) => structuredClone(el));
    return {
      scene: { ...cloneScene(scene), elements, files: filterFilesForElements(scene, elements) },
      warnings,
    };
  }
  if (opts.frameId !== undefined) {
    if (typeof opts.frameId !== 'string' || opts.frameId.length === 0) throw new ToolError('invalid_input', 'frameId must be a non-empty string');
    const frame = byId.get(opts.frameId);
    if (!frame) throw new ToolError('not_found', `Unknown frame id "${opts.frameId}"`, 404);
    if (frame.type !== 'frame' && frame.type !== 'magicframe') throw new ToolError('invalid_input', `Element "${opts.frameId}" is a ${frame.type}, not a frame`);
    const clip = { x: frame.x, y: frame.y, w: frame.width, h: frame.height };
    const elements = scene.elements
      .filter((el) => {
        if (!el || el.isDeleted || el.id === frame.id) return false;
        if (el.frameId === frame.id) return true;
        if (el.frameId) return false;
        const b = elementBox(el);
        return b.x <= clip.x + clip.w && b.x + b.w >= clip.x && b.y <= clip.y + clip.h && b.y + b.h >= clip.y;
      })
      .map((el) => structuredClone(el));
    if (elements.length === 0) warnings.push('frame-empty');
    return {
      scene: { ...cloneScene(scene), elements, files: filterFilesForElements(scene, elements) },
      clip,
      bounds: clip,
      warnings,
    };
  }
  return { scene: cloneScene(scene), warnings };
}
