// MCP tool handlers: diagram, patch, scene, export, open. Each returns a
// compact JSON-serializable result; ToolError carries a machine code/status.
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  ToolError,
  applyPatch,
  buildDiagram,
  summarizeScene,
  wrapSceneAsObsidianMd,
  serializeExcalidrawFile,
  validateToolArgs,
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

// --------------------------------------------------------------------------

export async function toolDiagram(args: Record<string, any>, ctx: ToolContext): Promise<Record<string, unknown>> {
  requireScope(ctx, 'write');
  validateToolArgs('diagram', args);
  const { ws, doc, target } = resolveCommon(args);
  ensureWritableWorkspace(ctx, ws);
  const preset = ctx.presets.resolve(args.preset);
  const now = (ctx.now ?? Date.now)();
  checkAbort(ctx);
  const session = ctx.docs.getSession(ws, doc, target, ctx.auth);
  return ctx.docs.withLock(session, async () => {
    await ctx.docs.ensureFreshLocked(session);
    checkAbort(ctx);
    const built = buildDiagram(session.scene, args as any, preset, now);
    const res = await ctx.docs.commitLocked(session, built.scene, { source: 'mcp', reason: 'mcp', warnings: built.warnings });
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
  const session = ctx.docs.getSession(ws, doc, target, ctx.auth);
  return ctx.docs.withLock(session, async () => {
    await ctx.docs.ensureFreshLocked(session);
    checkAbort(ctx);
    const out = applyPatch(session.scene, args as any, preset, now);
    let rev = session.rev;
    let etag = session.etag;
    let warnings = out.warnings;
    let committed = false;
    if (out.changed) {
      const res = await ctx.docs.commitLocked(session, out.scene, { source: 'mcp', reason: 'mcp', warnings: out.warnings });
      rev = res.rev;
      etag = res.etag;
      warnings = res.warnings;
      committed = true;
    }
    const cw = compactWarnings(warnings);
    return {
      ws: session.ws,
      doc: session.doc,
      target,
      rev,
      etag,
      applied: out.applied,
      changed: committed,
      ...(out.removed.length ? { removed: out.removed.slice(0, 50) } : {}),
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
  const format = args.format as 'md' | 'png' | 'svg';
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

  let data: string | Buffer;
  let width: number | undefined;
  let height: number | undefined;
  let warnings: string[] | undefined;

  if (format === 'md') {
    data = wrapSceneAsObsidianMd(snap.scene, { compressed: true });
  } else {
    const scale = format === 'png' ? (typeof args.scale === 'number' ? args.scale : 2) : 1;
    const padding = typeof args.padding === 'number' ? args.padding : 24;
    const res = await ctx.exporter.render(
      { format, scene: snap.scene, ...(format === 'png' ? { scale } : {}), padding, embedFonts: ctx.config.export.embedFonts },
      { ...(ctx.signal ? { signal: ctx.signal } : {}) },
    );
    if (format === 'svg') {
      if (typeof res.svg !== 'string') throw new ToolError('export_failed', 'Worker returned no SVG', 500);
      data = res.svg;
    } else {
      if (!Buffer.isBuffer(res.png)) throw new ToolError('export_failed', 'Worker returned no PNG', 500);
      data = res.png;
    }
    width = res.width;
    height = res.height;
    warnings = res.warnings;
  }

  checkAbort(ctx);
  await fsp.mkdir(path.dirname(artifact.abs), { recursive: true });
  const written = await atomicWriteFile(artifact.abs, data);
  const cw = compactWarnings(warnings);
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
