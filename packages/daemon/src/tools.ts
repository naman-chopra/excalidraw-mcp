// MCP tool handlers: diagram, patch, scene, export, open. Each returns a
// compact JSON-serializable result; ToolError carries a machine code/status.
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  ToolError,
  applyPatch,
  analyzeLayout,
  buildDiagram,
  darkenScene,
  describeScene,
  isObj,
  mergeScenes,
  normalizeSceneFilter,
  parseMermaid,
  queryElements,
  selectExportScene,
  serializeExcalidrawFile,
  summarizeScene,
  validateToolArgs,
  wrapSceneAsObsidianMd,
  type ExcalScene,
  type PresetRegistry,
  type SceneDetail,
  type Target,
} from '@excalidraw-mcp/core';
import type { ServerConfig } from './config.ts';
import type { Logger } from './logger.ts';
import type { AuthInfo } from './tokens.ts';
import { hasScope } from './tokens.ts';
import type { WorkspaceManager } from './workspaces.ts';
import { normalizeWorkspaceAlias } from './workspaces.ts';
import type { DocManager } from './docs.ts';
import { atomicWriteFile } from './atomic.ts';
import type { ExportPool } from './exporter.ts';
import { SnapshotStore } from './snapshots.ts';
import { decodeImportData, decodeImportFile } from './scene-import.ts';
import { embedPngScene } from './png-scene.ts';

export interface ToolContext {
  config: ServerConfig;
  workspaces: WorkspaceManager;
  docs: DocManager;
  presets: PresetRegistry;
  exporter: ExportPool;
  log: Logger;
  auth: AuthInfo;
  signal?: AbortSignal;
  /** Public origin for deep links, e.g. https://localhost:7823 */
  origin: string;
  now?: () => number;
}

function requireScope(ctx: ToolContext, scope: 'read' | 'write'): void {
  if (!hasScope(ctx.auth, scope)) {
    throw new ToolError('forbidden', `Token "${ctx.auth.name}" lacks the "${scope}" scope`, 403);
  }
}

function resolveCommon(args: Record<string, any>): { ws: string; doc: string; target: Target } {
  const ws = normalizeWorkspaceAlias(args.workspace);
  const doc = typeof args.doc === 'string' && args.doc.length > 0 ? args.doc : 'diagram';
  const target: Target = args.target ?? 'browser';
  return { ws, doc, target };
}

function ensureWritableWorkspace(ctx: ToolContext, ws: string): void {
  const cfg = ctx.workspaces.get(ws);
  if (!cfg) throw new ToolError('not_found', `Unknown workspace "${ws}"`, 404);
  if (cfg.readOnly) throw new ToolError('read_only', `Workspace "${ws}" is read-only`, 403);
}

function checkAbort(ctx: ToolContext): void {
  if (ctx.signal?.aborted) throw new ToolError('aborted', 'Request aborted', 499);
}

function defaultExportPath(doc: string, format: string): string {
  return `exports/${doc}.${format}`;
}

function compactWarnings(warnings: string[] | undefined, max = 20): string[] | undefined {
  if (!warnings || warnings.length === 0) return undefined;
  return warnings.slice(0, max).map((w) => (w.length > 160 ? w.slice(0, 159) + '…' : w));
}

function opWarning(index: number, err: unknown): string {
  if (err instanceof ToolError) return `op${index + 1}:${err.code}:${err.message.slice(0, 120)}`;
  return `op${index + 1}:error:${err instanceof Error ? err.message.slice(0, 120) : 'failed'}`;
}

// --------------------------------------------------------------------------

export async function toolDiagram(args: Record<string, any>, ctx: ToolContext): Promise<Record<string, unknown>> {
  requireScope(ctx, 'write');
  validateToolArgs('diagram', args);
  const { ws, doc, target } = resolveCommon(args);
  ensureWritableWorkspace(ctx, ws);
  const preset = ctx.presets.resolve(args.preset);
  const now = (ctx.now ?? Date.now)();
  checkAbort(ctx);

  const extraWarnings: string[] = [];
  let diagramArgs: Record<string, any> = args;
  if (typeof args.mermaid === 'string') {
    const parsed = parseMermaid(args.mermaid);
    extraWarnings.push(...parsed.warnings);
    const explicitNodes = Array.isArray(args.nodes) ? args.nodes : [];
    const explicitEdges = Array.isArray(args.edges) ? args.edges : [];
    diagramArgs = {
      ...args,
      layout: args.layout ?? parsed.direction,
      nodes: [...parsed.nodes, ...explicitNodes],
      edges: [...parsed.edges, ...explicitEdges],
    };
  }

  const session = ctx.docs.getSession(ws, doc, target, ctx.auth);
  return ctx.docs.withLock(session, async () => {
    await ctx.docs.ensureFreshLocked(session);
    checkAbort(ctx);
    const built = buildDiagram(session.scene, diagramArgs as any, preset, now);
    const res = await ctx.docs.commitLocked(session, built.scene, {
      source: 'mcp',
      reason: 'mcp',
      warnings: [...extraWarnings, ...built.warnings],
    });
    const warnings = compactWarnings(res.warnings);
    const ids: Record<string, unknown> = { nodes: built.nodeIds, edges: built.edgeIds };
    if (built.titleId) ids.title = built.titleId;
    return {
      ws: session.ws,
      doc: session.doc,
      target,
      rev: res.rev,
      etag: res.etag,
      mode: args.mode ?? 'replace',
      ids,
      elements: res.scene.elements.length,
      ...(warnings ? { warnings } : {}),
    };
  });
}

export async function toolPatch(args: Record<string, any>, ctx: ToolContext): Promise<Record<string, unknown>> {
  requireScope(ctx, 'write');
  validateToolArgs('patch', args);
  const { ws, doc, target } = resolveCommon(args);
  ensureWritableWorkspace(ctx, ws);
  const preset = ctx.presets.resolve(args.preset);
  const now = (ctx.now ?? Date.now)();
  checkAbort(ctx);
  const snapshots = new SnapshotStore(ctx.config.dataDir, ctx.now ?? Date.now);
  const session = ctx.docs.getSession(ws, doc, target, ctx.auth);
  return ctx.docs.withLock(session, async () => {
    await ctx.docs.ensureFreshLocked(session);
    checkAbort(ctx);
    let working: ExcalScene = structuredClone(session.scene);
    let applied = 0;
    const warnings: string[] = [];
    const removed: string[] = [];
    const createdIds: string[] = [];
    const snapshotResults: Array<Record<string, unknown>> = [];
    const importResults: Array<Record<string, unknown>> = [];
    let changed = false;
    let segment: unknown[] = [];

    const flush = () => {
      if (segment.length === 0) return;
      const ops = segment;
      segment = [];
      const out = applyPatch(working, { ...args, ops } as any, preset, now);
      working = out.scene;
      applied += out.applied;
      warnings.push(...out.warnings);
      removed.push(...out.removed);
      createdIds.push(...out.createdIds);
      if (out.changed) changed = true;
    };

    for (let i = 0; i < args.ops.length; i++) {
      const op = args.ops[i];
      if (isObj(op) && op.op === 'snapshot') {
        flush();
        try {
          const action = typeof op.action === 'string' ? op.action.toLowerCase() : 'save';
          if (action === 'list') {
            const list = await snapshots.list(ws);
            snapshotResults.push({ action: 'list', snapshots: list });
            applied++;
          } else if (action === 'save') {
            const meta = await snapshots.save(ws, op.name, working);
            snapshotResults.push({ action: 'save', ...meta });
            applied++;
          } else if (action === 'restore') {
            const loaded = await snapshots.load(ws, op.name, warnings);
            working = loaded.scene;
            snapshotResults.push({ action: 'restore', name: String(op.name), savedAt: loaded.savedAt, elements: loaded.scene.elements.length });
            changed = true;
            applied++;
          } else if (action === 'delete') {
            const deleted = await snapshots.delete(ws, op.name);
            snapshotResults.push({ action: 'delete', name: String(op.name), deleted });
            applied++;
          } else {
            warnings.push(`op${i + 1}:bad:snapshot-action:${action}`);
          }
        } catch (err) {
          warnings.push(opWarning(i, err));
        }
        continue;
      }
      if (isObj(op) && op.op === 'import') {
        flush();
        try {
          const importWarnings: string[] = [];
          const rawPath = op.path ?? op.source ?? op.file;
          let decoded;
          if (typeof rawPath === 'string' && rawPath.length > 0) {
            const resolved = ctx.workspaces.resolveInputFile(ws, rawPath, ctx.auth);
            decoded = await decodeImportFile(resolved.abs, resolved.rel, importWarnings);
          } else if (op.data !== undefined) {
            decoded = decodeImportData(op.data, importWarnings, `op${i + 1}`);
          } else {
            throw new ToolError('invalid_input', 'import needs path or data');
          }
          const modeRaw = typeof op.mode === 'string' ? op.mode.toLowerCase() : 'merge';
          if (modeRaw !== 'merge' && modeRaw !== 'replace') throw new ToolError('invalid_input', 'import mode must be merge or replace');
          for (const w of importWarnings) if (!warnings.includes(w)) warnings.push(w);
          if (decoded.scene.elements.length === 0) warnings.push('import:empty');
          if (modeRaw === 'replace') {
            const prevIds = working.elements.filter((e) => !e.isDeleted).map((e) => e.id);
            working = decoded.scene;
            removed.push(...prevIds);
            importResults.push({ mode: 'replace', format: decoded.format, elements: decoded.scene.elements.length });
          } else {
            const merged = mergeScenes(working, decoded.scene);
            working = merged.scene;
            createdIds.push(...merged.addedIds);
            for (const w of merged.warnings) if (!warnings.includes(w)) warnings.push(w);
            importResults.push({ mode: 'merge', format: decoded.format, elements: decoded.scene.elements.length, added: merged.addedIds.length });
          }
          changed = true;
          applied++;
        } catch (err) {
          warnings.push(opWarning(i, err));
        }
        continue;
      }
      segment.push(op);
    }
    flush();

    let rev = session.rev;
    let etag = session.etag;
    let finalWarnings = warnings;
    let committed = false;
    if (changed) {
      const res = await ctx.docs.commitLocked(session, working, { source: 'mcp', reason: 'mcp', warnings });
      rev = res.rev;
      etag = res.etag;
      finalWarnings = res.warnings;
      committed = true;
    }
    const cw = compactWarnings([...new Set(finalWarnings)]);
    const uniqueCreated = [...new Set(createdIds)];
    return {
      ws: session.ws,
      doc: session.doc,
      target,
      rev,
      etag,
      applied,
      changed: committed,
      ...(uniqueCreated.length ? { created: uniqueCreated.slice(0, 100) } : {}),
      ...(removed.length ? { removed: removed.slice(0, 50) } : {}),
      ...(snapshotResults.length ? { snapshots: snapshotResults } : {}),
      ...(importResults.length ? { imports: importResults } : {}),
      ...(cw ? { warnings: cw } : {}),
    };
  });
}

export async function toolScene(args: Record<string, any>, ctx: ToolContext): Promise<Record<string, unknown>> {
  requireScope(ctx, 'read');
  validateToolArgs('scene', args);
  const { ws, doc, target } = resolveCommon(args);
  const detail: SceneDetail = args.detail ?? 'summary';
  const session = ctx.docs.getSession(ws, doc, target, ctx.auth);
  return ctx.docs.withLock(session, async () => {
    await ctx.docs.ensureFreshLocked(session);
    const base = { ws: session.ws, doc: session.doc, target, rev: session.rev, etag: session.etag };
    if (detail === 'full') {
      return { ...base, scene: serializeSceneObject(session.scene) };
    }
    if (detail === 'elements') {
      const filter = normalizeSceneFilter(args.filter);
      const requested = typeof args.limit === 'number' ? args.limit : 50;
      const limit = Math.max(1, Math.min(500, Math.floor(requested)));
      const out = queryElements(session.scene, filter, limit);
      return { ...base, elements: out.elements, total: out.total, truncated: out.total > out.elements.length };
    }
    if (detail === 'describe') {
      return { ...base, description: describeScene(session.scene) };
    }
    if (detail === 'layout') {
      const report = analyzeLayout(session.scene);
      return { ...base, ...report };
    }
    if (detail === 'selection') {
      const live = [...session.subscribers.values()].filter((sub) => target === 'both' || sub.role === target);
      const selection = live.map((sub) => ({
        clientId: sub.clientId,
        role: sub.role,
        ids: sub.selection?.ids ?? [],
        ...(sub.selection ? { updatedAt: sub.selection.updatedAt } : {}),
      }));
      return {
        ...base,
        available: live.length > 0,
        clients: live.length,
        selection,
        ...(live.length === 0 ? { reason: 'no-live-client' } : {}),
      };
    }
    const limit = typeof args.limit === 'number' ? args.limit : detail === 'ids' ? 200 : 30;
    const summary = summarizeScene(session.scene, detail, limit);
    return { ...base, published: session.primary.exists || session.mirrorState.exists, ...summary };
  });
}

/** Raw scene for detail=full. Serialize/parse to strip internal references and guarantee JSON-safety. */
function serializeSceneObject(scene: ExcalScene): ExcalScene {
  return JSON.parse(serializeExcalidrawFile(scene)) as ExcalScene;
}

export async function toolExport(args: Record<string, any>, ctx: ToolContext): Promise<Record<string, unknown>> {
  requireScope(ctx, 'write');
  validateToolArgs('export', args);
  const { ws, doc, target } = resolveCommon(args);
  ensureWritableWorkspace(ctx, ws);
  const format = args.format as 'md' | 'png' | 'svg' | 'json';
  const outRel = typeof args.path === 'string' && args.path.length > 0 ? args.path : defaultExportPath(doc, format);
  if (!outRel.toLowerCase().endsWith(`.${format}`)) {
    throw new ToolError('invalid_input', `Export path "${outRel}" must end with .${format}`);
  }
  const artifact = ctx.workspaces.resolveArtifact(ws, outRel, ctx.auth);
  checkAbort(ctx);

  const session = ctx.docs.getSession(ws, doc, target, ctx.auth);
  const snap = await ctx.docs.withLock(session, async () => {
    await ctx.docs.ensureFreshLocked(session);
    return { scene: structuredClone(session.scene), rev: session.rev, etag: session.etag, exists: session.primary.exists || session.mirrorState.exists };
  });

  const scoped = selectExportScene(snap.scene, {
    ...(args.ids !== undefined ? { ids: args.ids as string[] } : {}),
    ...(args.frameId !== undefined ? { frameId: args.frameId as string } : {}),
  });
  const warnings: string[] = [...scoped.warnings];
  let exportScene = scoped.scene;
  if (args.dark === true && (format === 'json' || format === 'md')) {
    exportScene = darkenScene(exportScene);
  }

  let data: string | Buffer;
  let width: number | undefined;
  let height: number | undefined;

  if (format === 'md') {
    data = wrapSceneAsObsidianMd(exportScene, { compressed: args.compressed !== false });
  } else if (format === 'json') {
    data = serializeExcalidrawFile(exportScene);
  } else {
    const scale = format === 'png' ? (typeof args.scale === 'number' ? args.scale : 2) : 1;
    const padding = typeof args.padding === 'number' ? args.padding : 24;
    const res = await ctx.exporter.render(
      {
        format,
        scene: exportScene,
        ...(format === 'png' ? { scale } : {}),
        padding,
        embedFonts: ctx.config.export.embedFonts,
        ...(args.dark === true ? { dark: true } : {}),
        ...(scoped.clip ? { clip: scoped.clip } : {}),
        ...(args.systemFonts !== undefined ? { systemFonts: args.systemFonts === true } : {}),
      },
      { ...(ctx.signal ? { signal: ctx.signal } : {}) },
    );
    if (format === 'svg') {
      if (typeof res.svg !== 'string') throw new ToolError('export_failed', 'Worker returned no SVG', 500);
      data = res.svg;
    } else {
      if (!Buffer.isBuffer(res.png)) throw new ToolError('export_failed', 'Worker returned no PNG', 500);
      data = res.png;
      if (args.embedScene === true) {
        try {
          data = embedPngScene(data, serializeExcalidrawFile(scoped.scene, false));
        } catch (err) {
          throw new ToolError('export_failed', `Failed to embed scene metadata: ${(err as Error).message.slice(0, 200)}`, 500);
        }
      }
    }
    width = res.width;
    height = res.height;
    if (res.warnings) warnings.push(...res.warnings);
  }

  checkAbort(ctx);
  await fsp.mkdir(path.dirname(artifact.abs), { recursive: true });
  const written = await atomicWriteFile(artifact.abs, data);
  const cw = compactWarnings([...new Set(warnings)]);
  return {
    ws,
    doc,
    target,
    format,
    path: artifact.rel,
    bytes: written.bytes,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    rev: snap.rev,
    etag: snap.etag,
    ...(cw ? { warnings: cw } : {}),
  };
}

export async function toolOpen(args: Record<string, any>, ctx: ToolContext): Promise<Record<string, unknown>> {
  requireScope(ctx, 'read');
  validateToolArgs('open', args);
  const { ws, doc, target } = resolveCommon(args);
  const result: Record<string, unknown> = { ws, doc, target };

  // Always touch the doc so a browser canvas opens the right revision.
  if (target === 'browser' || target === 'both') {
    const session = ctx.docs.getSession(ws, doc, target, ctx.auth);
    const info = await ctx.docs.withLock(session, async () => {
      await ctx.docs.ensureFreshLocked(session);
      let created = false;
      const exists = session.primary.exists || (session.mirror && session.mirrorState.exists);
      const canWrite = hasScope(ctx.auth, 'write') && !ctx.workspaces.get(ws)?.readOnly;
      if (!exists && canWrite) {
        const res = await ctx.docs.commitLocked(session, session.scene, { source: 'mcp', reason: 'mcp' });
        created = true;
        return { rev: res.rev, etag: res.etag, created };
      }
      return { rev: session.rev, etag: session.etag, created };
    });
    const params = new URLSearchParams({ ws, doc: session.doc, target });
    result.url = `${ctx.origin}/#${params.toString()}`;
    result.rev = info.rev;
    result.etag = info.etag;
    if (info.created) result.created = true;
  }

  if (target === 'obsidian' || target === 'both') {
    const opened = await ctx.docs.requestOpen(ws, doc, target, ctx.auth);
    result.obsidian = {
      opened: opened.opened,
      ...(opened.error ? { reason: opened.error } : {}),
    };
    if (!opened.opened && opened.error === 'no-plugin') {
      result.hint = 'No Obsidian plugin is connected. Install the Excalidraw MCP plugin in the vault that maps to this workspace, then retry open.';
    } else if (!opened.opened && opened.error) {
      result.hint = 'The Obsidian plugin did not confirm the open request. The note path is still valid inside the workspace.';
    }
    // Report the note's revision when available.
    const noteSession = ctx.docs.getSession(ws, doc, 'obsidian', ctx.auth);
    result.rev = noteSession.rev;
    result.etag = noteSession.etag;
  }

  if (args.view !== undefined) {
    const viewSession = ctx.docs.getSession(ws, doc, target, ctx.auth);
    const applied = await ctx.docs.requestViewport(viewSession, args.view, { target });
    result.view = {
      applied: applied.applied,
      clients: applied.clients,
      ...(applied.reason ? { reason: applied.reason } : {}),
      results: applied.results.map((r) => ({ role: r.role, ok: r.ok, ...(r.error ? { error: r.error } : {}) })),
    };
  }
  return result;
}

export const TOOL_HANDLERS: Record<string, (args: Record<string, any>, ctx: ToolContext) => Promise<Record<string, unknown>>> = {
  diagram: toolDiagram,
  patch: toolPatch,
  scene: toolScene,
  export: toolExport,
  open: toolOpen,
};

export function toolErrorPayload(err: unknown): { error: { code: string; message: string } } {
  if (err instanceof ToolError) return { error: { code: err.code, message: err.message } };
  const message = err instanceof Error ? err.message : String(err);
  return { error: { code: 'internal_error', message: message.slice(0, 300) } };
}
