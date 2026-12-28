// Workspace-scoped scene snapshots stored under <dataDir>/snapshots/<ws>/.
// Snapshots are independent of document revisions (named restore points).
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ToolError, normalizeScene, serializeExcalidrawFile, type ExcalScene } from '@excalidraw-mcp/core';
import { atomicWriteFile } from './atomic.ts';

export const SNAPSHOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validateSnapshotName(raw: unknown): string {
  if (typeof raw !== 'string' || !SNAPSHOT_NAME_RE.test(raw) || raw === '.' || raw === '..') {
    throw new ToolError('invalid_input', 'snapshot name must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
  }
  return raw;
}

export interface SnapshotMeta {
  name: string;
  savedAt: number;
  elements: number;
}

interface SnapshotFile {
  version: 1;
  ws: string;
  name: string;
  savedAt: number;
  scene: ExcalScene;
}

export class SnapshotStore {
  constructor(private readonly dataDir: string, private readonly now: () => number = Date.now) {}

  private dirFor(ws: string): string {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(ws)) throw new ToolError('invalid_input', 'invalid workspace alias');
    return path.join(this.dataDir, 'snapshots', ws);
  }

  private fileFor(ws: string, name: string): string {
    return path.join(this.dirFor(ws), `${validateSnapshotName(name)}.json`);
  }

  async save(ws: string, name: string, scene: ExcalScene): Promise<SnapshotMeta> {
    const valid = validateSnapshotName(name);
    const savedAt = this.now();
    const payload: SnapshotFile = { version: 1, ws, name: valid, savedAt, scene };
    const file = this.fileFor(ws, valid);
    await fsp.mkdir(this.dirFor(ws), { recursive: true });
    await atomicWriteFile(file, JSON.stringify(payload), { backup: false });
    return { name: valid, savedAt, elements: scene.elements.length };
  }

  async load(ws: string, name: string, warnings?: string[]): Promise<{ scene: ExcalScene; savedAt: number }> {
    const valid = validateSnapshotName(name);
    const file = this.fileFor(ws, valid);
    let text: string;
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new ToolError('not_found', `Snapshot "${valid}" not found`, 404);
      throw new ToolError('invalid_input', `Cannot read snapshot "${valid}"`);
    }
    let raw: any;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new ToolError('invalid_scene', `Snapshot "${valid}" contains invalid JSON`);
    }
    const sceneRaw = raw && typeof raw === 'object' && raw.scene ? raw.scene : raw;
    const scene = normalizeScene(sceneRaw, warnings ? { warnings } : undefined);
    const savedAt = typeof raw?.savedAt === 'number' ? raw.savedAt : 0;
    return { scene, savedAt };
  }

  async delete(ws: string, name: string): Promise<boolean> {
    const file = this.fileFor(ws, name);
    try {
      await fsp.rm(file);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  async list(ws: string): Promise<SnapshotMeta[]> {
    const dir = this.dirFor(ws);
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const out: SnapshotMeta[] = [];
    for (const entry of names) {
      if (!entry.endsWith('.json') || entry.startsWith('.')) continue;
      const name = entry.slice(0, -5);
      if (!SNAPSHOT_NAME_RE.test(name)) continue;
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(dir, entry), 'utf8'));
        const elements = Array.isArray(raw?.scene?.elements) ? raw.scene.elements.length : 0;
        out.push({ name, savedAt: typeof raw?.savedAt === 'number' ? raw.savedAt : 0, elements });
      } catch {
        /* skip corrupt snapshot files in listing */
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
}

/** Stable scene JSON for snapshot-independent storage/tests. */
export function snapshotSceneJson(scene: ExcalScene): string {
  return serializeExcalidrawFile(scene, false);
}
