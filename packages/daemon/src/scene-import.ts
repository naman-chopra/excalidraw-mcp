// Import decoding for patch `import` ops: .excalidraw, .excalidraw.md,
// .json scenes, embedded-scene PNGs, and inline data payloads.
import fs from 'node:fs/promises';
import { ToolError, parseAnyScene, type ExcalScene } from '@excalidraw-mcp/core';
import { extractPngScene, isPng } from './png-scene.ts';

export type ImportFormat = 'png-scene' | 'obsidian-md' | 'json';

export interface DecodedImport {
  scene: ExcalScene;
  format: ImportFormat;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function parseTextScene(text: string, filename: string, warnings: string[]): DecodedImport {
  const clean = stripBom(text);
  const lower = filename.toLowerCase();
  // Validate PNG masquerading with .json and JSON masquerading with .md are both rejected clearly.
  if (lower.endsWith('.png')) throw new ToolError('invalid_scene', 'File has .png extension but is not a PNG');
  let parsed;
  try {
    parsed = parseAnyScene(clean, warnings);
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError('invalid_scene', `Failed to parse scene: ${(err as Error).message.slice(0, 200)}`);
  }
  const format: ImportFormat = parsed.format === 'obsidian' ? 'obsidian-md' : 'json';
  return { scene: parsed.scene, format };
}

export function decodeImportBuffer(buf: Buffer, filename: string, warnings: string[] = []): DecodedImport {
  if (buf.length > 16 * 1024 * 1024) throw new ToolError('invalid_input', 'Import payload exceeds 16 MiB');
  if (isPng(buf)) {
    let json: string;
    try {
      json = extractPngScene(buf);
    } catch (err) {
      throw new ToolError('invalid_scene', `Failed to read embedded PNG scene: ${(err as Error).message.slice(0, 200)}`);
    }
    let parsed;
    try {
      parsed = parseAnyScene(json, warnings);
    } catch (err) {
      throw new ToolError('invalid_scene', `Embedded PNG scene is invalid: ${(err as Error).message.slice(0, 200)}`);
    }
    return { scene: parsed.scene, format: 'png-scene' };
  }
  return parseTextScene(buf.toString('utf8'), filename, warnings);
}

export function decodeImportData(raw: unknown, warnings: string[] = [], label = 'import'): DecodedImport {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('data:')) {
      const comma = trimmed.indexOf(',');
      if (comma < 0) throw new ToolError('invalid_input', `${label}.data is not a valid data URL`);
      const meta = trimmed.slice(5, comma);
      const payload = trimmed.slice(comma + 1);
      const isBase64 = /;base64/i.test(meta);
      let buf: Buffer;
      try {
        buf = isBase64 ? Buffer.from(payload.replace(/\s+/g, ''), 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8');
      } catch {
        throw new ToolError('invalid_input', `${label}.data contains invalid data URL encoding`);
      }
      const mime = meta.split(';')[0] || '';
      const filename = mime === 'image/png' || isPng(buf) ? `${label}.png` : `${label}.json`;
      return decodeImportBuffer(buf, filename, warnings);
    }
    return parseTextScene(trimmed, `${label}.json`, warnings);
  }
  if (Array.isArray(raw)) {
    return parseTextScene(JSON.stringify({ type: 'excalidraw', version: 2, elements: raw }), `${label}.json`, warnings);
  }
  if (raw && typeof raw === 'object') {
    let text: string;
    try {
      text = JSON.stringify(raw);
    } catch {
      throw new ToolError('invalid_input', `${label}.data must be JSON-serializable`);
    }
    return parseTextScene(text, `${label}.json`, warnings);
  }
  throw new ToolError('invalid_input', `${label}.data must be an object, JSON string, or data URL`);
}

export async function decodeImportFile(abs: string, rel: string, warnings: string[] = []): Promise<DecodedImport> {
  let buf: Buffer;
  try {
    buf = await fs.readFile(abs);
  } catch (err) {
    throw new ToolError('not_found', `Cannot read "${rel}": ${(err as Error).message.slice(0, 120)}`, 404);
  }
  return decodeImportBuffer(buf, rel, warnings);
}
