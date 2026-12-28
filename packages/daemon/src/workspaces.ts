// Workspace path safety: doc-name normalization, symlink/traversal guards,
// quota accounting, and document listing. All file access inside a workspace
// root goes through here; arbitrary absolute paths are never accepted.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '@excalidraw-mcp/core';
import type { AuthInfo } from './tokens.ts';
import { canAccessWorkspace } from './tokens.ts';
import type { WorkspaceConfig } from './config.ts';
import type { Logger } from './logger.ts';

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const BAD_SEGMENT_CHARS = /[<>:"|?*\\\x00-\x1f\x7f]/;
const DOC_SUFFIX_RE = /\.excalidraw(\.md)?$/i;
const MAX_DOC_LEN = 200;

export function normalizeDocName(input: unknown): string {
  if (typeof input !== 'string') throw new ToolError('invalid_input', 'doc must be a string');
  let doc = input.trim();
  if (!doc) throw new ToolError('invalid_input', 'doc must not be empty');
  if (doc.length > 400) throw new ToolError('invalid_input', 'doc name is too long');
  // Accept names with the Excalidraw suffix; the storage suffix is chosen by target.
  for (;;) {
    const next = doc.replace(DOC_SUFFIX_RE, '');
    if (next === doc) break;
    doc = next;
  }
  doc = doc.replace(/\/+$/, '');
  if (!doc) throw new ToolError('invalid_input', 'doc must name a file');
  if (doc.length > MAX_DOC_LEN) throw new ToolError('invalid_input', `doc name exceeds ${MAX_DOC_LEN} characters`);
  if (doc.startsWith('/') || doc.startsWith('\\') || /^[A-Za-z]:/.test(doc)) {
    throw new ToolError('invalid_input', 'doc must be relative to the workspace root (absolute paths are not allowed)');
  }
  const segments = doc.split('/');
  for (const seg of segments) {
    if (!seg) throw new ToolError('invalid_input', 'doc must not contain empty path segments');
    if (seg === '.' || seg === '..') throw new ToolError('invalid_input', 'doc must not contain "." or ".." segments');
    if (BAD_SEGMENT_CHARS.test(seg)) throw new ToolError('invalid_input', 'doc contains characters not allowed in file names');
    if (seg.startsWith('.')) throw new ToolError('invalid_input', 'doc segments must not start with "."');
    if (seg.endsWith('.') || seg.endsWith(' ')) throw new ToolError('invalid_input', 'doc segments must not end with a dot or space');
    if (WINDOWS_RESERVED.test(seg.split('.')[0] ?? seg)) throw new ToolError('invalid_input', 'doc uses a reserved file name');
    if (Buffer.byteLength(seg, 'utf8') > 180) throw new ToolError('invalid_input', 'doc segment is too long');
  }
  const normalized = segments.join('/');
  if (normalized.length > MAX_DOC_LEN) throw new ToolError('invalid_input', `doc name exceeds ${MAX_DOC_LEN} characters`);
  return normalized;
}

export function normalizeWorkspaceAlias(alias: unknown): string {
  if (alias === undefined || alias === null || alias === '') return 'default';
  if (typeof alias !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(alias)) {
    throw new ToolError('invalid_input', 'workspace alias must match [a-zA-Z0-9][a-zA-Z0-9_-]{0,31}');
  }
  return alias;
}

export interface ResolvedDocPaths {
  ws: string;
  doc: string;
  jsonPath: string;
  notePath: string;
  jsonRel: string;
  noteRel: string;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export class WorkspaceManager {
  private readonly usageCache = new Map<string, { at: number; bytes: number; docs: number }>();

  constructor(
    private readonly workspaces: Record<string, WorkspaceConfig>,
    private readonly log?: Logger,
  ) {}

  aliases(): string[] {
    return Object.keys(this.workspaces);
  }

  get(alias: string): WorkspaceConfig | undefined {
    return this.workspaces[alias];
  }

  /** Resolve a workspace alias + access check. */
  require(alias: string, auth?: AuthInfo | null): WorkspaceConfig {
    const ws = this.workspaces[alias];
    if (!ws) throw new ToolError('not_found', `Unknown workspace "${alias}"`, 404);
    if (auth && !canAccessWorkspace(auth, alias)) throw new ToolError('forbidden', `Token has no access to workspace "${alias}"`, 403);
    return ws;
  }

  realRoot(ws: WorkspaceConfig): string {
    try {
      return fs.realpathSync(ws.root);
    } catch {
      fs.mkdirSync(ws.root, { recursive: true });
      return fs.realpathSync(ws.root);
    }
  }

  /**
   * Ensure `target` is inside `root` without traversing symlinks. Existing
   * path components are lstat'ed; the nearest existing ancestor's real path
   * must stay inside the workspace. Non-existent tail segments are allowed.
   */
  assertSafePath(ws: WorkspaceConfig, target: string): void {
    const root = this.realRoot(ws);
    const abs = path.resolve(target);
    if (!isInside(root, abs) && !isInside(ws.root, abs)) {
      throw new ToolError('forbidden', 'Path escapes the workspace root', 403);
    }
    const rel = path.relative(abs.startsWith(root) ? root : ws.root, abs);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new ToolError('forbidden', 'Path escapes the workspace root', 403);
    const parts = rel.split(path.sep);
    let cur = abs.startsWith(root) ? root : ws.root;
    for (let i = 0; i < parts.length; i++) {
      cur = path.join(cur, parts[i]!);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cur);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') break; // remaining segments do not exist yet
        throw new ToolError('forbidden', 'Cannot access path', 403);
      }
      if (st.isSymbolicLink()) throw new ToolError('forbidden', 'Symlinks are not allowed inside workspaces', 403);
    }
    // If the nearest existing ancestor exists, verify its real path is in root.
    let probe = abs;
    for (;;) {
      try {
        const real = fs.realpathSync(probe);
        if (!isInside(root, real)) throw new ToolError('forbidden', 'Path resolves outside the workspace root', 403);
        break;
      } catch (err) {
        if (err instanceof ToolError) throw err;
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
  }

  resolveDoc(alias: string, docInput: unknown, auth?: AuthInfo | null): ResolvedDocPaths {
    const wsName = normalizeWorkspaceAlias(alias);
    const ws = this.require(wsName, auth);
    const doc = normalizeDocName(docInput);
    const jsonPath = path.join(ws.root, ...doc.split('/')) + '.excalidraw';
    const notePath = path.join(ws.root, ...doc.split('/')) + '.excalidraw.md';
    this.assertSafePath(ws, jsonPath);
    this.assertSafePath(ws, notePath);
    return {
      ws: wsName,
      doc,
      jsonPath,
      notePath,
      jsonRel: doc + '.excalidraw',
      noteRel: doc + '.excalidraw.md',
    };
  }

  /** Resolve an export output path (workspace-relative, any non-hidden extension). */
  resolveArtifact(alias: string, relInput: string, auth?: AuthInfo | null): { abs: string; rel: string } {
    const wsName = normalizeWorkspaceAlias(alias);
    const ws = this.require(wsName, auth);
    if (typeof relInput !== 'string' || !relInput.trim()) throw new ToolError('invalid_input', 'path must be a non-empty workspace-relative path');
    let rel = relInput.trim().replace(/\\/g, '/');
    if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) throw new ToolError('invalid_input', 'path must be relative to the workspace root');
    for (const suffix of ['.excalidraw.md', '.excalidraw']) {
      if (rel.toLowerCase().endsWith(suffix)) throw new ToolError('invalid_input', `Export path must not overwrite a ${suffix} document`);
    }
    const segments = rel.split('/');
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..') throw new ToolError('invalid_input', 'path must not contain empty, "." or ".." segments');
      if (BAD_SEGMENT_CHARS.test(seg)) throw new ToolError('invalid_input', 'path contains characters not allowed in file names');
      if (seg.startsWith('.') || seg.endsWith('.') || seg.endsWith(' ')) throw new ToolError('invalid_input', 'path segments must not be hidden or end with a dot/space');
      if (WINDOWS_RESERVED.test(seg.split('.')[0] ?? seg)) throw new ToolError('invalid_input', 'path uses a reserved file name');
      if (seg.endsWith('.excalidraw') || seg.endsWith('.excalidraw.md')) throw new ToolError('invalid_input', 'Export path must not target a document file');
    }
    rel = segments.join('/');
    const abs = path.join(ws.root, ...segments);
    this.assertSafePath(ws, abs);
    const st = fs.existsSync(abs) ? fs.lstatSync(abs) : undefined;
    if (st && !st.isFile()) throw new ToolError('invalid_input', 'Export path exists and is not a regular file');
    if (Buffer.byteLength(rel, 'utf8') > 240) throw new ToolError('invalid_input', 'path is too long');
    return { abs, rel };
  }

  /** Resolve an existing workspace-relative input file for import/inspection. */
  resolveInputFile(alias: string, relInput: string, auth?: AuthInfo | null): { abs: string; rel: string } {
    const wsName = normalizeWorkspaceAlias(alias);
    const ws = this.require(wsName, auth);
    if (typeof relInput !== 'string' || !relInput.trim()) throw new ToolError('invalid_input', 'path must be a non-empty workspace-relative path');
    let rel = relInput.trim().replace(/\\/g, '/');
    if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) throw new ToolError('invalid_input', 'path must be relative to the workspace root');
    const segments = rel.split('/');
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..') throw new ToolError('invalid_input', 'path must not contain empty, "." or ".." segments');
      if (BAD_SEGMENT_CHARS.test(seg)) throw new ToolError('invalid_input', 'path contains characters not allowed in file names');
      if (seg.startsWith('.') || seg.endsWith('.') || seg.endsWith(' ')) throw new ToolError('invalid_input', 'path segments must not be hidden or end with a dot/space');
      if (WINDOWS_RESERVED.test(seg.split('.')[0] ?? seg)) throw new ToolError('invalid_input', 'path uses a reserved file name');
    }
    rel = segments.join('/');
    if (Buffer.byteLength(rel, 'utf8') > 240) throw new ToolError('invalid_input', 'path is too long');
    const abs = path.join(ws.root, ...segments);
    this.assertSafePath(ws, abs);
    const st = fs.existsSync(abs) ? fs.lstatSync(abs) : undefined;
    if (!st) throw new ToolError('not_found', `File "${rel}" not found`, 404);
    if (st.isSymbolicLink()) throw new ToolError('forbidden', 'Symlinks are not allowed inside workspaces', 403);
    if (!st.isFile()) throw new ToolError('invalid_input', `Path "${rel}" is not a regular file`);
    if (st.size > 16 * 1024 * 1024) throw new ToolError('too_large', `File "${rel}" exceeds the 16 MiB import limit`, 413);
    return { abs, rel };
  }

  private async computeUsage(wsName: string, ws: WorkspaceConfig): Promise<{ bytes: number; docs: number }> {
    const cached = this.usageCache.get(wsName);
    if (cached && Date.now() - cached.at < 2000) return cached;
    let bytes = 0;
    let docs = 0;
    const root = ws.root;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 12) return;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
          await walk(path.join(dir, ent.name), depth + 1);
        } else if (ent.isFile()) {
          const lower = ent.name.toLowerCase();
          if (lower.endsWith('.excalidraw') || lower.endsWith('.excalidraw.md')) {
            docs++;
            try {
              bytes += (await fsp.stat(path.join(dir, ent.name))).size;
            } catch {
              /* raced */
            }
          }
        }
      }
    };
    await walk(root, 0);
    const usage = { at: Date.now(), bytes, docs };
    this.usageCache.set(wsName, usage);
    return usage;
  }

  /** Enforce read-only, max docs and byte quota before writing `doc` (with new size `nextBytes`). */
  async assertCanWrite(alias: string, doc: string, prevBytes: number, nextBytes: number, creating: boolean): Promise<void> {
    const ws = this.workspaces[alias];
    if (!ws) throw new ToolError('not_found', `Unknown workspace "${alias}"`, 404);
    if (ws.readOnly) throw new ToolError('read_only', `Workspace "${alias}" is read-only`, 403);
    const delta = Math.max(0, nextBytes - prevBytes);
    if (delta === 0 && !creating) return;
    const usage = await this.computeUsage(alias, ws);
    if (creating && usage.docs >= ws.maxDocs) {
      throw new ToolError('quota_exceeded', `Workspace "${alias}" reached its document limit (${ws.maxDocs})`, 413);
    }
    if (usage.bytes + delta > ws.quotaBytes) {
      throw new ToolError('quota_exceeded', `Workspace "${alias}" quota exceeded (${usage.bytes + delta} > ${ws.quotaBytes} bytes)`, 413);
    }
    // Invalidate cache so consecutive writes see the growth.
    this.usageCache.set(alias, { at: 0, bytes: usage.bytes, docs: usage.docs + (creating ? 1 : 0) });
  }

  invalidateUsage(alias?: string): void {
    if (alias) this.usageCache.delete(alias);
    else this.usageCache.clear();
  }

  /** List documents in a workspace (doc names without suffix). */
  async listDocs(alias: string, auth?: AuthInfo | null, cap = 500): Promise<{ docs: Array<{ doc: string; json: boolean; note: boolean; size: number; mtimeMs: number }>; truncated: boolean }> {
    const wsName = normalizeWorkspaceAlias(alias);
    const ws = this.require(wsName, auth);
    const map = new Map<string, { json: boolean; note: boolean; size: number; mtimeMs: number }>();
    let truncated = false;
    const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
      if (depth > 8) return;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (truncated) return;
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
          await walk(path.join(dir, ent.name), rel ? `${rel}/${ent.name}` : ent.name, depth + 1);
          continue;
        }
        if (!ent.isFile()) continue;
        const lower = ent.name.toLowerCase();
        const isNote = lower.endsWith('.excalidraw.md');
        const isJson = !isNote && lower.endsWith('.excalidraw');
        if (!isNote && !isJson) continue;
        const docName = rel ? `${rel}/${ent.name.replace(DOC_SUFFIX_RE, '')}` : ent.name.replace(DOC_SUFFIX_RE, '');
        const st = await fsp.stat(path.join(dir, ent.name)).catch(() => undefined);
        if (!st) continue;
        const existing = map.get(docName) ?? { json: false, note: false, size: 0, mtimeMs: 0 };
        if (isNote) existing.note = true;
        if (isJson) existing.json = true;
        existing.size = Math.max(existing.size, st.size);
        existing.mtimeMs = Math.max(existing.mtimeMs, st.mtimeMs);
        map.set(docName, existing);
        if (map.size >= cap) {
          truncated = true;
          return;
        }
      }
    };
    await walk(ws.root, '', 0);
    const docs = [...map.entries()]
      .map(([doc, v]) => ({ doc, json: v.json, note: v.note, size: v.size, mtimeMs: Math.round(v.mtimeMs) }))
      .sort((a, b) => a.doc.localeCompare(b.doc));
    return { docs, truncated };
  }
}
