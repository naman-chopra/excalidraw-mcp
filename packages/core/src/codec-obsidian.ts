// Obsidian Excalidraw plugin format (.excalidraw.md): frontmatter, an
// "# Excalidraw Data" section with "## Text Elements" block references, and
// the scene JSON in a "## Drawing" code block (plain ```json or lz-string
// ```compressed-json, the plugin's default).
//
// The markdown wrapper follows the conventions of the Obsidian Excalidraw
// plugin and is adapted from yctimlin/mcp_excalidraw's MIT-licensed
// obsidian-md codec (see NOTICE). Text element ids longer than 8 characters
// or containing characters invalid in Obsidian block ids are renamed to
// stable 8-character ids with every scene reference rewired.
import LZString from 'lz-string';
import { ToolError, type ExcalElement, type ExcalScene } from './types.ts';
import { isObj, normalizeScene } from './scene.ts';
import { uniqueBlockId } from './ids.ts';

const BLOCK_ID_RE = /^[A-Za-z0-9-]{1,8}$/;

export const OBSIDIAN_FRONTMATTER = `---

excalidraw-plugin: parsed
tags: [excalidraw]

---`;

export const OBSIDIAN_WARNING = `==⚠  Switch to EXCALIDRAW VIEW in the MORE OPTIONS menu of this document. ⚠== You can decompress Drawing data with the command palette: 'Decompress current Excalidraw file'. For more info check in plugin settings under 'Saving'`;

export function isObsidianExcalidrawMd(content: string): boolean {
  const head = content.trimStart();
  // Raw scene JSON always starts with { or [ — never treat it as markdown.
  if (head.startsWith('{') || head.startsWith('[')) return false;
  return content.includes('# Excalidraw Data') || /^---[\s\S]*?excalidraw-plugin:/m.test(content);
}

export function extractSceneJsonFromObsidianMd(md: string): string {
  // The closing fence must sit at the start of a line: element text can
  // contain ``` inside JSON strings, but a line of pretty-printed JSON never
  // begins with a backtick. Accept CRLF and LF line endings.
  const compressed = md.match(/\r?\n##? Drawing\r?\n[^`]*```compressed-json\r?\n([\s\S]*?)\r?\n```/);
  if (compressed) {
    const json = LZString.decompressFromBase64(compressed[1]!.replace(/\s/g, ''));
    if (!json) throw new ToolError('invalid_scene', 'Failed to decompress the Drawing block');
    try {
      JSON.parse(json);
    } catch {
      throw new ToolError('invalid_scene', 'Decompressed Drawing block is not valid JSON');
    }
    return json;
  }
  const plain = md.match(/\r?\n##? Drawing\r?\n[^`]*```json\r?\n([\s\S]*?)\r?\n```/);
  if (plain) {
    try {
      JSON.parse(plain[1]!);
    } catch {
      throw new ToolError('invalid_scene', 'Drawing block is not valid JSON');
    }
    return plain[1]!;
  }
  throw new ToolError('invalid_scene', 'No Drawing block found — not an .excalidraw.md file?');
}

function renameElementId(elements: ExcalElement[], oldId: string, newId: string): void {
  for (const el of elements) {
    if (el.id === oldId) el.id = newId;
    if (Array.isArray(el.boundElements)) {
      for (const bound of el.boundElements) {
        if (bound && bound.id === oldId) bound.id = newId;
      }
    }
    if (el.startBinding?.elementId === oldId) el.startBinding.elementId = newId;
    if (el.endBinding?.elementId === oldId) el.endBinding.elementId = newId;
    if (el.containerId === oldId) el.containerId = newId;
    if (el.frameId === oldId) el.frameId = newId;
  }
}

export interface WrapObsidianOptions {
  /** Use lz-string ```compressed-json (Obsidian plugin default: true). */
  compressed?: boolean;
  includeWarning?: boolean;
}

/**
 * Serialize a scene as Obsidian `.excalidraw.md` content. Long/invalid text
 * element ids are renamed deterministically so block references resolve.
 */
export function wrapSceneAsObsidianMd(scene: ExcalScene, opts: WrapObsidianOptions = {}): string {
  if (!isObj(scene) || !Array.isArray(scene.elements)) throw new ToolError('invalid_scene', 'Not an Excalidraw scene: missing elements array');
  const compressed = opts.compressed !== false;
  const wrapped = structuredClone(scene) as Record<string, any>;
  wrapped.type = 'excalidraw';
  wrapped.version = 2;
  wrapped.files = wrapped.files ?? {};
  const elements = wrapped.elements as ExcalElement[];

  const used = new Set<string>(elements.map((el) => el.id));
  const entries: string[] = [];
  for (const el of elements) {
    if (el.type !== 'text' || el.isDeleted) continue;
    if (!BLOCK_ID_RE.test(el.id)) {
      // Remove the old id from "used" so it cannot collide with a new one.
      used.delete(el.id);
      const newId = uniqueBlockId(el.id, used);
      used.add(newId);
      renameElementId(elements, el.id, newId);
    }
    if (!el.rawText) el.rawText = el.originalText ?? el.text ?? '';
    const raw = String(el.rawText);
    if (raw !== '') entries.push(`${raw} ^${el.id}`);
  }

  const textSection = entries.length ? entries.join('\n\n') + '\n' : '';
  const drawing = compressed
    ? '```compressed-json\n' + LZString.compressToBase64(JSON.stringify(wrapped)) + '\n```'
    : '```json\n' + JSON.stringify(wrapped, null, '\t') + '\n```';
  const warning = opts.includeWarning === false ? '' : `\n${OBSIDIAN_WARNING}\n`;

  return `${OBSIDIAN_FRONTMATTER}\n${warning}\n# Excalidraw Data\n## Text Elements\n${textSection}\n%%\n## Drawing\n${drawing}\n%%`;
}

/** Alias used by exporters. */
export const serializeObsidianExcalidrawMd = wrapSceneAsObsidianMd;

export interface ParseObsidianResult {
  scene: ExcalScene;
  /** True when the drawing block used lz-string compression. */
  compressed: boolean;
}

export function parseObsidianExcalidrawMd(md: string, warnings?: string[]): ParseObsidianResult {
  const compressed = /```compressed-json\r?\n/.test(md);
  const json = extractSceneJsonFromObsidianMd(md);
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new ToolError('invalid_scene', 'Invalid JSON in Drawing block');
  }
  const scene = normalizeScene(raw, { warnings });
  // The markdown wrapper compresses files into the JSON; nothing else to lift.
  return { scene, compressed };
}

/** Auto-detect raw `.excalidraw` JSON vs `.excalidraw.md` note content. */
export function parseAnyScene(content: string, warnings?: string[]): { scene: ExcalScene; format: 'excalidraw' | 'obsidian' } {
  const head = content.trimStart();
  if (isObsidianExcalidrawMd(content) && !head.startsWith('{') && !head.startsWith('[')) {
    return { scene: parseObsidianExcalidrawMd(content, warnings).scene, format: 'obsidian' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    throw new ToolError('invalid_scene', 'Unrecognized drawing format: expected .excalidraw JSON or Obsidian .excalidraw.md');
  }
  return { scene: normalizeScene(raw, { warnings }), format: 'excalidraw' };
}
