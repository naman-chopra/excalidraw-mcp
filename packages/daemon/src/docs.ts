// Document sessions: canonical on-disk state, per-doc async mutex, revision /
// ETag tracking, external-change detection (stat before access), writer
// leases, subscriber fan-out, and the Obsidian plugin apply/ack handshake
// with atomic-write fallback.
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  ToolError,
  assignIndices,
  emptyAppState,
  emptyScene,
  enforceSceneLimits,
  findTitle,
  fnv1a,
  normalizeScene,
  parseAnyScene,
  serializeExcalidrawFile,
  stableStringify,
  wrapSceneAsObsidianMd,
  type AppState,
  type ExcalScene,
  type Target,
  type WsRole,
  type ClientMessage,
  type AckMessage,
  type ApplyMessage,
  type HelloMessage,
  type OpenMessage,
  type ServerMessage,
  type StateMessage,
  type ViewportMessage,
  type ViewportView,
  type WireScene,
  targetKind,
} from '@excalidraw-mcp/core';
import type { ServerConfig } from './config.ts';
import type { Logger } from './logger.ts';
import type { AuthInfo } from './tokens.ts';
import type { WorkspaceManager, ResolvedDocPaths } from './workspaces.ts';
import { atomicWriteFile, statSafe } from './atomic.ts';

export type DocKind = 'json' | 'note';

export interface FileState {
  exists: boolean;
  mtimeMs: number;
  size: number;
}

export interface Lease {
  holder: string;
  until: number;
}

export interface Subscriber {
  clientId: string;
  role: WsRole;
  send: (msg: ServerMessage) => void;
  auth: AuthInfo | null;
  /** Plugin only: set after an apply failure/timeout; excluded from apply until resubscribe. */
  detached?: boolean;
  /** Extra context from the hello frame (plugin vault/folder). */
  info?: { ws: string; vault?: string; folder?: string };
  /** Latest selection reported by this live client. */
  selection?: { ids: string[]; updatedAt: number };
  sub?: { session: DocSession; target: Target };
}

interface PendingViewport {
  expected: Set<string>;
  results: Array<{ clientId: string; ok: boolean; error?: string }>;
  resolve: () => void;
  timer: NodeJS.Timeout;
}

interface PendingApply {
  clientId: string;
  rev: number;
  etag: string;
  scene: ExcalScene;
  settle: (result: { ok: boolean; scene?: unknown; error?: string; timedOut?: boolean }) => void;
}

export interface DocSession {
  key: string;
  ws: string;
  doc: string;
  kind: DocKind;
  paths: ResolvedDocPaths;
  /** Mirror .excalidraw for note sessions (target "both"). */
  mirror: boolean;
  loaded: boolean;
  rev: number;
  etag: string;
  /** Primary file fingerprint; for note+both sessions this is the .md file. */
  primary: FileState;
  mirrorState: FileState;
  scene: ExcalScene;
  lease?: Lease;
  leaseBroadcastAt: number;
  subscribers: Map<string, Subscriber>;
  pendingApply?: PendingApply;
  lock: Promise<void>;
  lastUsed: number;
  corrupt?: { mtimeMs: number; size: number; error: string };
  /** True when the .excalidraw.md was written by the plugin (daemon did not write it). */
  lastPrimaryWriter?: 'daemon' | 'plugin';
}

export interface CommitResult {
  rev: number;
  etag: string;
  scene: ExcalScene;
  warnings: string[];
}

export interface SessionHint {
  ws?: string;
  doc?: string;
  target?: Target;
  mirror?: boolean;
}

const APPSTATE_BLOCK = new Set([
  'selectedElementIds', 'selectedGroupIds', 'editingElement', 'editingGroupId', 'editingLinearElement',
  'collaborators', 'openDialog', 'openPopup', 'openSidebar', 'contextMenu', 'showHelpDialog',
  'showShortcutsDialog', 'showStats', 'scrollX', 'scrollY', 'zoom', 'width', 'height', 'offsetTop',
  'fileHandle', 'pasteDialog', 'activeTool', 'currentChartType', 'penMode', 'penDetected',
  'isResizing', 'resizingElement', 'selectionElement', 'editingFrame', 'selectedLinearElement',
  'selectedElementsAreBeingDragged', 'shouldCacheIgnoreZoom', 'viewModeEnabled', 'zenModeEnabled',
  'gridSize', 'exportBackground', 'exportWithDarkMode', 'exportScale', 'exportEmbedScene',
  'lastPointerDownWith', 'previousSelectedElementIds', 'hoveredElementId', 'draggingElement',
  'multiElement', 'elementsToHighlight', 'editingTextElement', 'selectedLockedElements',
]);

export function sanitizeAppState(raw: unknown, fallbackBg = '#ffffff'): AppState {
  const base = emptyAppState(fallbackBg);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (APPSTATE_BLOCK.has(k)) continue;
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  if (out.theme !== 'dark') out.theme = 'light';
  if (typeof out.viewBackgroundColor !== 'string') out.viewBackgroundColor = fallbackBg;
  if (typeof out.gridSize !== 'number') out.gridSize = null;
  return out as unknown as AppState;
}

export function wireScene(scene: ExcalScene): WireScene {
  return { elements: scene.elements, appState: scene.appState, files: scene.files ?? {} };
}

/**
 * Normalize a scene coming from a client/plugin: drop tombstones and dangling
 * references, sanitize appState, reassign indices, enforce limits.
 */
export function flattenIncomingScene(raw: unknown, opts: { maxElements: number; maxSceneBytes: number; fallbackBg?: string }): ExcalScene {
  const incoming = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  const input = incoming && incoming.type === undefined && Array.isArray(incoming.elements)
    ? { type: 'excalidraw', version: 2, ...incoming }
    : raw;
  const norm = normalizeScene(input);
  const active = norm.elements.filter((e) => !e.isDeleted);
  const live = new Set(active.map((e) => e.id));
  for (const el of active) {
    if (Array.isArray(el.boundElements)) {
      el.boundElements = el.boundElements.filter((r) => r && typeof r.id === 'string' && live.has(r.id));
    }
    if (el.containerId && !live.has(el.containerId)) el.containerId = null;
    if (el.frameId && !live.has(el.frameId)) el.frameId = null;
    if (el.startBinding && !live.has(el.startBinding.elementId)) el.startBinding = null;
    if (el.endBinding && !live.has(el.endBinding.elementId)) el.endBinding = null;
  }
  const scene: ExcalScene = {
    ...norm,
    type: 'excalidraw',
    version: 2,
    elements: active,
    appState: sanitizeAppState(norm.appState, opts.fallbackBg ?? '#ffffff'),
    files: norm.files ?? {},
  };
  assignIndices(scene.elements);
  enforceSceneLimits(scene, { maxElements: opts.maxElements, maxSceneBytes: opts.maxSceneBytes });
  return scene;
}

export function etagFor(rev: number, scene: ExcalScene): string {
  const hash = fnv1a(stableStringify(scene.elements ?? [])).toString(16).padStart(8, '0');
  return `r${rev}-${hash}`;
}

export function titleOf(scene: ExcalScene): string | undefined {
  const t = findTitle(scene);
  if (!t) return undefined;
  const raw = String(t.originalText ?? t.rawText ?? t.text ?? '').replace(/\s+/g, ' ').trim();
  return raw ? raw.slice(0, 200) : undefined;
}

function fp(p: string): FileState {
  const st = statSafe(p);
  return st ? { exists: true, mtimeMs: st.mtimeMs, size: st.size } : { exists: false, mtimeMs: 0, size: 0 };
}

function sameFp(a: FileState, b: FileState): boolean {
  return a.exists === b.exists && a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 0.001;
}

export interface DocManagerOptions {
  config: ServerConfig;
  workspaces: WorkspaceManager;
  logger: Logger;
  now?: () => number;
}

export class DocManager {
  readonly config: ServerConfig;
  readonly workspaces: WorkspaceManager;
  readonly log: Logger;
  readonly sessions = new Map<string, DocSession>();
  readonly plugins = new Map<string, Subscriber>();
  private readonly now: () => number;
  private timers: NodeJS.Timeout[] = [];
  private pendingOpens = new Map<string, { resolve: (r: { ok: boolean; error?: string }) => void; timer: NodeJS.Timeout }>();
  private pendingViewports = new Map<string, PendingViewport>();

  constructor(opts: DocManagerOptions) {
    this.config = opts.config;
    this.workspaces = opts.workspaces;
    this.log = opts.logger;
    this.now = opts.now ?? (() => Date.now());
  }

  startTimers(): void {
    this.stopTimers();
    const sweep = setInterval(() => this.sweepLeases(), 1000);
    sweep.unref();
    const evict = setInterval(() => this.evictIdle(), 30_000);
    evict.unref();
    this.timers = [sweep, evict];
  }

  stopTimers(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  sessionKey(ws: string, doc: string, kind: DocKind): string {
    return `${ws}:${doc}:${kind}`;
  }

  private baseScene(): ExcalScene {
    return emptyScene('#ffffff');
  }

  private createSession(paths: ResolvedDocPaths, kind: DocKind, mirror: boolean): DocSession {
    const key = this.sessionKey(paths.ws, paths.doc, kind);
    const scene = this.baseScene();
    const s: DocSession = {
      key,
      ws: paths.ws,
      doc: paths.doc,
      kind,
      paths,
      mirror,
      loaded: false,
      rev: 0,
      etag: etagFor(0, scene),
      primary: { exists: false, mtimeMs: 0, size: 0 },
      mirrorState: { exists: false, mtimeMs: 0, size: 0 },
      scene,
      subscribers: new Map(),
      leaseBroadcastAt: 0,
      lock: Promise.resolve(),
      lastUsed: this.now(),
    };
    this.sessions.set(key, s);
    return s;
  }

  /** Get (or create) a session. Does not load it; call inside a lock. */
  getSession(wsAlias: string, docInput: unknown, target: Target, auth?: AuthInfo | null, hint: SessionHint = {}): DocSession {
    const paths = this.workspaces.resolveDoc(wsAlias, docInput, auth);
    const kind = targetKind(target);
    const mirror = hint.mirror ?? target === 'both';
    const key = this.sessionKey(paths.ws, paths.doc, kind);
    let s = this.sessions.get(key);
    if (!s) {
      s = this.createSession(paths, kind, mirror);
    } else if (mirror && !s.mirror) {
      s.mirror = true;
      s.mirrorState = fp(s.paths.jsonPath);
    }
    s.lastUsed = this.now();
    return s;
  }

  peekSession(wsAlias: string, docInput: unknown, target: Target): DocSession | undefined {
    const paths = this.workspaces.resolveDoc(wsAlias, docInput);
    const kind = targetKind(target);
    return this.sessions.get(this.sessionKey(paths.ws, paths.doc, kind));
  }

  async withLock<T>(session: DocSession, fn: () => Promise<T> | T): Promise<T> {
    const prev = session.lock;
    let release!: () => void;
    session.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    session.lastUsed = this.now();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Load initial state from disk (first access) or reload after an external
   * change. Broadcasts `state` (reason "external") on reload of a loaded session.
   */
  private async ensureFresh(session: DocSession): Promise<void> {
    const primaryFp = fp(session.paths.notePath && session.kind === 'note' ? session.paths.notePath : session.paths.jsonPath);
    const mirrorFp = session.kind === 'note' && session.mirror ? fp(session.paths.jsonPath) : { exists: false, mtimeMs: 0, size: 0 };
    const primaryChanged = !sameFp(primaryFp, session.primary);
    const mirrorChanged = session.kind === 'note' && session.mirror && !sameFp(mirrorFp, session.mirrorState);

    if (!session.loaded) {
      session.loaded = true;
      await this.loadFromFiles(session, primaryFp, mirrorFp, { initial: true });
      return;
    }
    if (!primaryChanged && !mirrorChanged) return;
    // If the file changed while the plugin is the active writer for this note,
    // the change is expected to arrive as a plugin `update`; still reload for
    // other writers so canonical content never goes stale unnoticed.
    await this.loadFromFiles(session, primaryFp, mirrorFp, { initial: false });
  }

  private async loadFromFiles(session: DocSession, primaryFp: FileState, mirrorFp: FileState, opts: { initial: boolean }): Promise<void> {
    const useNote = session.kind === 'note';
    const primaryPath = useNote ? session.paths.notePath : session.paths.jsonPath;
    let chosen: { path: string; state: FileState; kind: DocKind; which: 'primary' | 'mirror' } | undefined;
    const canMirror = useNote && session.mirror;
    if (primaryFp.exists && mirrorFp.exists && canMirror) {
      if (mirrorFp.mtimeMs > primaryFp.mtimeMs + 1) chosen = { path: session.paths.jsonPath, state: mirrorFp, kind: 'json', which: 'mirror' };
      else chosen = { path: primaryPath, state: primaryFp, kind: 'note', which: 'primary' };
    } else if (primaryFp.exists) {
      chosen = { path: primaryPath, state: primaryFp, kind: useNote ? 'note' : 'json', which: 'primary' };
    } else if (canMirror && mirrorFp.exists) {
      chosen = { path: session.paths.jsonPath, state: mirrorFp, kind: 'json', which: 'mirror' };
    }

    if (!chosen) {
      // Files disappeared (or never existed).
      const wasExisting = session.primary.exists || session.mirrorState.exists;
      session.primary = primaryFp;
      session.mirrorState = mirrorFp;
      session.corrupt = undefined;
      if (opts.initial) {
        session.scene = this.baseScene();
        session.rev = 0;
        session.etag = etagFor(0, session.scene);
        return;
      }
      session.scene = this.baseScene();
      session.rev += 1;
      session.etag = etagFor(session.rev, session.scene);
      this.log.info('document removed externally; scene reset to empty', { ws: session.ws, doc: session.doc });
      if (wasExisting) this.broadcastState(session, { reason: 'external', source: 'external' });
      return;
    }

    let scene: ExcalScene;
    try {
      const content = await fsp.readFile(chosen.path, 'utf8');
      scene = this.parseContent(content, chosen.kind, chosen.path);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Remember the corrupt fingerprint so we do not re-parse on every access.
      session.primary = primaryFp;
      session.mirrorState = mirrorFp;
      session.corrupt = { mtimeMs: chosen.state.mtimeMs, size: chosen.state.size, error: message };
      this.log.error('failed to parse document', { ws: session.ws, doc: session.doc, file: chosen.path, error: message });
      if (opts.initial) {
        // Unreadable doc on first access: surface as an error to the caller.
        throw new ToolError('invalid_scene', `Cannot load ${path.basename(chosen.path)}: ${message}`, 422);
      }
      for (const sub of session.subscribers.values()) {
        sub.send({ type: 'error', code: 'external_parse_error', message: `External edit could not be parsed: ${message}` });
      }
      return;
    }

    session.scene = scene;
    session.primary = primaryFp;
    session.mirrorState = mirrorFp;
    session.corrupt = undefined;
    if (opts.initial) {
      const exists = session.primary.exists || (session.mirror && session.mirrorState.exists);
      session.rev = exists ? 1 : 0;
    } else {
      session.rev += 1;
    }
    session.etag = etagFor(session.rev, session.scene);
    if (!opts.initial) {
      this.log.info('external change detected; reloaded', { ws: session.ws, doc: session.doc, rev: session.rev });
      this.broadcastState(session, { reason: 'external', source: 'external' });
    }
  }

  private parseContent(content: string, kind: DocKind, filePath: string): ExcalScene {
    const warnings: string[] = [];
    const parsed = parseAnyScene(content, warnings);
    if (warnings.length) this.log.debug('scene parse warnings', { file: filePath, warnings });
    return flattenIncomingScene(parsed.scene, {
      maxElements: Number.MAX_SAFE_INTEGER,
      maxSceneBytes: Number.MAX_SAFE_INTEGER,
      fallbackBg: '#ffffff',
    });
  }

  /** Ensure the cached scene matches disk (call only while holding the session lock). */
  async ensureFreshLocked(session: DocSession): Promise<void> {
    await this.ensureFresh(session);
  }

  /** Read a consistent snapshot of a document (loads it if needed). */
  async read(ws: string, docInput: unknown, target: Target, auth?: AuthInfo | null): Promise<{ session: DocSession; scene: ExcalScene; rev: number; etag: string; exists: boolean }> {
    const session = this.getSession(ws, docInput, target, auth);
    return this.withLock(session, async () => {
      await this.ensureFresh(session);
      return { session, scene: session.scene, rev: session.rev, etag: session.etag, exists: session.primary.exists || session.mirrorState.exists };
    });
  }

  /**
   * Commit a new scene for a session. Must be called while holding the
   * session lock (tools/MCP paths) — exposes `commitLocked`.
   */
  async commitLocked(session: DocSession, nextScene: ExcalScene, opts: { source: 'mcp' | 'browser' | 'plugin'; originClientId?: string; reason?: StateMessage['reason']; warnings?: string[] }): Promise<CommitResult> {
    const warnings = [...(opts.warnings ?? [])];
    const bg = nextScene.appState?.viewBackgroundColor ?? '#ffffff';
    // Normalize the scene to commit (drops tombstones, sanitizes appState, enforces limits).
    const scene = flattenIncomingScene(nextScene, {
      maxElements: this.config.limits.maxElements,
      maxSceneBytes: this.config.limits.maxSceneBytes,
      fallbackBg: typeof bg === 'string' ? bg : '#ffffff',
    });
    const nextRev = session.rev + 1;

    // Serialize primary and check quota before touching disk.
    const primaryPath = session.kind === 'note' ? session.paths.notePath : session.paths.jsonPath;
    const primaryText = session.kind === 'note' ? wrapSceneAsObsidianMd(scene, { compressed: true }) : serializeExcalidrawFile(scene);
    const prevBytes = session.primary.exists ? session.primary.size : 0;
    const creating = !session.primary.exists;
    const purgeMirror = session.kind === 'note' && session.mirror;
    const mirrorText = purgeMirror ? serializeExcalidrawFile(scene) : undefined;
    const quotaDelta = Buffer.byteLength(primaryText, 'utf8') + (mirrorText && !session.mirrorState.exists ? Buffer.byteLength(mirrorText, 'utf8') : 0);
    await this.workspaces.assertCanWrite(session.ws, session.doc, prevBytes, prevBytes + quotaDelta, creating);

    let canonical = scene;
    const plugin = this.activePluginFor(session);
    const fromPlugin = opts.source === 'plugin' && plugin && opts.originClientId === plugin.clientId;

    if (session.kind === 'note') {
      let needsDirectWrite = true;
      if (plugin && !fromPlugin) {
        // Ask the plugin to apply the scene and write the note itself.
        const res = await this.applyViaPlugin(session, plugin, nextRev, etagFor(nextRev, scene), scene);
        if (res.ok) {
          if (res.scene !== undefined) {
            try {
              canonical = flattenIncomingScene(res.scene, {
                maxElements: this.config.limits.maxElements,
                maxSceneBytes: this.config.limits.maxSceneBytes,
                fallbackBg: '#ffffff',
              });
            } catch (err) {
              warnings.push('plugin:ack-scene-invalid');
              this.log.warn('plugin returned an invalid scene', { ws: session.ws, doc: session.doc, error: (err as Error).message });
            }
          }
          const st = fp(primaryPath);
          if (st.exists) {
            session.primary = st;
            session.lastPrimaryWriter = 'plugin';
            needsDirectWrite = false;
          } else {
            warnings.push('plugin:file-missing-fallback');
            needsDirectWrite = true;
          }
        } else {
          warnings.push(`plugin:${res.timedOut ? 'ack-timeout' : res.error ?? 'apply-failed'}-fallback`);
          plugin.detached = true;
          try {
            plugin.send({ type: 'detach', reason: res.timedOut ? 'ack-timeout' : 'apply-failed', rev: session.rev });
          } catch {
            /* ignore */
          }
          needsDirectWrite = true;
        }
      } else if (fromPlugin && plugin) {
        // The plugin already wrote the .md file itself; just adopt the fingerprint.
        const st = fp(primaryPath);
        if (st.exists) {
          session.primary = st;
          session.lastPrimaryWriter = 'plugin';
          needsDirectWrite = false;
        }
      }
      if (needsDirectWrite) {
        try {
          const out = await atomicWriteFile(primaryPath, primaryText);
          session.primary = { exists: true, mtimeMs: out.mtimeMs, size: out.bytes };
          session.lastPrimaryWriter = 'daemon';
        } catch (err) {
          throw new ToolError('write_failed', `Failed to write ${path.basename(primaryPath)}: ${(err as Error).message}`, 500);
        }
      }
      if (purgeMirror && mirrorText !== undefined) {
        try {
          const useText = session.lastPrimaryWriter === 'plugin' && canonical !== scene ? serializeExcalidrawFile(canonical) : mirrorText;
          const out = await atomicWriteFile(session.paths.jsonPath, useText);
          session.mirrorState = { exists: true, mtimeMs: out.mtimeMs, size: out.bytes };
        } catch (err) {
          throw new ToolError('write_failed', `Failed to write ${path.basename(session.paths.jsonPath)}: ${(err as Error).message}`, 500);
        }
      }
    } else {
      try {
        const out = await atomicWriteFile(session.paths.jsonPath, primaryText);
        session.primary = { exists: true, mtimeMs: out.mtimeMs, size: out.bytes };
      } catch (err) {
        throw new ToolError('write_failed', `Failed to write ${path.basename(session.paths.jsonPath)}: ${(err as Error).message}`, 500);
      }
    }

    session.scene = canonical;
    session.rev = nextRev;
    session.etag = etagFor(nextRev, canonical);
    session.corrupt = undefined;
    this.workspaces.invalidateUsage(session.ws);

    const reason = opts.reason ?? (opts.source === 'browser' || opts.source === 'plugin' ? 'update' : 'mcp');
    this.broadcastState(session, { reason, source: opts.source, echoClientId: opts.originClientId });

    return { rev: session.rev, etag: session.etag, scene: canonical, warnings };
  }

  private activePluginFor(session: DocSession): Subscriber | undefined {
    if (session.kind !== 'note') return undefined;
    for (const sub of session.subscribers.values()) {
      if (sub.role === 'obsidian' && !sub.detached) return sub;
    }
    return undefined;
  }

  private applyViaPlugin(session: DocSession, plugin: Subscriber, rev: number, etag: string, scene: ExcalScene): Promise<{ ok: boolean; scene?: unknown; error?: string; timedOut?: boolean }> {
    return new Promise((resolve) => {
      let done = false;
      const settle = (result: { ok: boolean; scene?: unknown; error?: string; timedOut?: boolean }) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (session.pendingApply && session.pendingApply.clientId === plugin.clientId) session.pendingApply = undefined;
        resolve(result);
      };
      const timer = setTimeout(() => settle({ ok: false, timedOut: true, error: 'ack-timeout' }), this.config.sync.pluginAckTimeoutMs);
      timer.unref?.();
      session.pendingApply = { clientId: plugin.clientId, rev, etag, scene, settle };
      const msg: ApplyMessage = { type: 'apply', rev, etag, ws: session.ws, doc: session.doc, scene: wireScene(scene) };
      try {
        plugin.send(msg);
      } catch (err) {
        settle({ ok: false, error: `send-failed:${(err as Error).message}` });
      }
    });
  }

  broadcastState(session: DocSession, opts: { reason?: StateMessage['reason']; source?: string; echoClientId?: string; onlyClientId?: string }): void {
    if (session.subscribers.size === 0 && !opts.onlyClientId) return;
    const lease = this.currentLease(session);
    for (const sub of session.subscribers.values()) {
      if (opts.onlyClientId && sub.clientId !== opts.onlyClientId) continue;
      const target: Target = session.kind === 'json' ? 'browser' : sub.sub?.target ?? (session.mirror ? 'both' : 'obsidian');
      const msg: StateMessage = {
        type: 'state',
        ws: session.ws,
        doc: session.doc,
        target,
        rev: session.rev,
        etag: session.etag,
        scene: wireScene(session.scene),
        ...(titleOf(session.scene) ? { title: titleOf(session.scene) } : {}),
        ...(opts.source ? { source: opts.source } : {}),
        ...(opts.reason ? { reason: opts.reason } : {}),
        lease,
        ...(opts.echoClientId && sub.clientId === opts.echoClientId ? { echo: true } : {}),
      };
      try {
        sub.send(msg);
      } catch (err) {
        this.log.warn('failed to send state', { clientId: sub.clientId, error: (err as Error).message });
      }
    }
  }

  /** Publish the full current state of a session to one subscriber (reason "subscribe"). */
  sendStateTo(session: DocSession, sub: Subscriber, target: Target, extra: { open?: boolean } = {}): void {
    const lease = this.currentLease(session);
    const msg: StateMessage = {
      type: 'state',
      ws: session.ws,
      doc: session.doc,
      target,
      rev: session.rev,
      etag: session.etag,
      scene: wireScene(session.scene),
      ...(titleOf(session.scene) ? { title: titleOf(session.scene) } : {}),
      reason: 'subscribe',
      source: 'server',
      lease,
      ...(extra.open ? { open: true } : {}),
    } as StateMessage;
    try {
      sub.send(msg);
    } catch (err) {
      this.log.warn('failed to send subscribe state', { clientId: sub.clientId, error: (err as Error).message });
    }
  }

  // ------------------------------------------------------------------ subscription

  async subscribe(sub: Subscriber, wsAlias: string, docInput: unknown, target: Target): Promise<DocSession> {
    const session = this.getSession(wsAlias, docInput, target, sub.auth);
    await this.withLock(session, async () => {
      await this.ensureFresh(session);
    });
    // Detach from any previous subscription.
    if (sub.sub && sub.sub.session !== session) this.unsubscribe(sub);
    sub.detached = false;
    sub.sub = { session, target };
    session.subscribers.set(sub.clientId, sub);
    this.sendStateTo(session, sub, target);
    return session;
  }

  unsubscribe(sub: Subscriber): void {
    const prev = sub.sub;
    if (!prev) return;
    prev.session.subscribers.delete(sub.clientId);
    this.releaseLeaseFor(prev.session, sub.clientId, { broadcast: true });
    sub.sub = undefined;
  }

  registerPlugin(sub: Subscriber, info: { ws: string; vault?: string; folder?: string }): void {
    sub.info = info;
    sub.detached = false;
    this.plugins.set(sub.clientId, sub);
  }

  handleDisconnect(clientId: string): void {
    const sub = this.plugins.get(clientId);
    if (sub) this.plugins.delete(clientId);
    for (const session of this.sessions.values()) {
      if (session.pendingApply && session.pendingApply.clientId === clientId) {
        session.pendingApply.settle({ ok: false, error: 'disconnected' });
      }
      // The subscriber object may still be referenced if a client never unsubscribed cleanly.
      const s = session.subscribers.get(clientId);
      if (s) {
        session.subscribers.delete(clientId);
        s.sub = undefined;
      }
      this.releaseLeaseFor(session, clientId, { broadcast: true });
    }
    for (const pending of this.pendingViewports.values()) {
      if (pending.expected.delete(clientId)) {
        pending.results.push({ clientId, ok: false, error: 'disconnected' });
        if (pending.expected.size === 0) {
          clearTimeout(pending.timer);
          pending.resolve();
        }
      }
    }
    for (const [reqId, pending] of this.pendingOpens) {
      // Leave pending opens to time out naturally; nothing to send.
      void reqId;
      void pending;
    }
  }

  /** Record a live client's current selection (per subscription). */
  handleSelection(sub: Subscriber, ids: string[]): void {
    if (!Array.isArray(ids)) return;
    const clean = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 200))].slice(0, 500);
    sub.selection = { ids: clean, updatedAt: this.now() };
  }

  /** Send a viewport request to matching live subscribers and collect acks. */
  async requestViewport(
    session: DocSession,
    view: ViewportView,
    opts: { target?: Target; timeoutMs?: number } = {},
  ): Promise<{ applied: boolean; clients: number; results: Array<{ clientId: string; role: WsRole; ok: boolean; error?: string }>; reason?: string }> {
    const target = opts.target ?? 'browser';
    const candidates = [...session.subscribers.values()].filter((sub) => {
      if (target === 'both') return true;
      if (target === 'browser') return sub.role === 'browser';
      return sub.role === 'obsidian';
    });
    if (candidates.length === 0) return { applied: false, clients: 0, results: [], reason: 'no-live-client' };
    const reqId = `vp-${fnv1a(`${Date.now()}-${Math.random()}-${session.key}`).toString(36)}`;
    const expected = new Set(candidates.map((s) => s.clientId));
    const timeoutMs = Math.max(50, Math.min(3000, opts.timeoutMs ?? 700));
    const done = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pendingViewports.get(reqId);
        if (!pending) {
          resolve();
          return;
        }
        for (const clientId of pending.expected) {
          const sub = session.subscribers.get(clientId);
          pending.results.push({ clientId, ok: false, error: 'timeout', ...(sub ? { role: sub.role } : {}) } as any);
        }
        pending.expected.clear();
        resolve();
      }, timeoutMs);
      timer.unref?.();
      this.pendingViewports.set(reqId, { expected, results: [], resolve, timer });
    });
    const msg: ViewportMessage = { type: 'viewport', reqId, view };
    for (const sub of candidates) {
      try {
        sub.send(msg);
      } catch (err) {
        const pending = this.pendingViewports.get(reqId);
        if (pending && pending.expected.delete(sub.clientId)) {
          pending.results.push({ clientId: sub.clientId, ok: false, error: `send-failed:${(err as Error).message}` });
          if (pending.expected.size === 0) {
            clearTimeout(pending.timer);
            pending.resolve();
          }
        }
      }
    }
    await done;
    const pending = this.pendingViewports.get(reqId);
    const rawResults = pending?.results ?? [];
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingViewports.delete(reqId);
    }
    const results = rawResults.map((r) => {
      const sub = candidates.find((s) => s.clientId === r.clientId);
      return { clientId: r.clientId, role: sub?.role ?? 'browser', ok: r.ok, ...(r.error ? { error: r.error } : {}) };
    });
    const applied = results.some((r) => r.ok);
    return { applied, clients: candidates.length, results, ...(applied ? {} : { reason: results.every((r) => r.error === 'timeout') ? 'timeout' : 'not-applied' }) };
  }

  handleViewportResult(sub: Subscriber, reqId: string, ok: boolean, error?: string): void {
    const pending = this.pendingViewports.get(reqId);
    if (!pending) return;
    if (!pending.expected.has(sub.clientId)) return;
    pending.expected.delete(sub.clientId);
    pending.results.push({ clientId: sub.clientId, ok, ...(error ? { error: error.slice(0, 300) } : {}) });
    if (pending.expected.size === 0) {
      clearTimeout(pending.timer);
      pending.resolve();
    }
  }

  // ------------------------------------------------------------------ client messages

  /** Handle an update coming over WebSocket (already parsed). */
  async handleUpdate(sub: Subscriber, msg: Extract<ClientMessage, { type: 'update' }>): Promise<void> {
    const session = sub.sub?.session;
    if (!session) {
      sub.send({ type: 'error', code: 'not_subscribed', message: 'Send subscribe (or hello with doc) before update' });
      return;
    }
    const canWrite = !!sub.auth && (sub.auth.scopes.includes('admin') || sub.auth.scopes.includes('write'));
    if (!canWrite) {
      sub.send({ type: 'error', code: 'forbidden', message: 'Token lacks write scope' });
      return;
    }
    await this.withLock(session, async () => {
      const lease = this.currentLease(session);
      if (lease && lease.holder !== sub.clientId && msg.force !== true) {
        sub.send({ type: 'busy', holder: lease.holder, until: lease.until });
        return;
      }
      const fromPlugin = sub.role === 'obsidian' && session.kind === 'note';
      if (!fromPlugin) await this.ensureFresh(session);
      if (msg.baseRev !== session.rev && msg.force !== true) {
        sub.send({
          type: 'conflict',
          rev: session.rev,
          etag: session.etag,
          scene: wireScene(session.scene),
          baseRev: msg.baseRev,
        });
        return;
      }
      let incoming: ExcalScene;
      try {
        incoming = flattenIncomingScene(msg.scene, {
          maxElements: this.config.limits.maxElements,
          maxSceneBytes: this.config.limits.maxSceneBytes,
          fallbackBg: session.scene.appState?.viewBackgroundColor ?? '#ffffff',
        });
      } catch (err) {
        const e = err as ToolError;
        sub.send({ type: 'error', code: e.code ?? 'invalid_scene', message: e.message });
        return;
      }
      try {
        const res = await this.commitLocked(session, incoming, {
          source: sub.role === 'obsidian' ? 'plugin' : 'browser',
          originClientId: sub.clientId,
          reason: 'update',
        });
        sub.send({ type: 'ack', seq: msg.seq, rev: res.rev, etag: res.etag });
      } catch (err) {
        const e = err as ToolError;
        this.log.error('update failed', { ws: session.ws, doc: session.doc, error: e.message });
        sub.send({ type: 'error', code: e.code ?? 'write_failed', message: e.message });
      }
    });
  }

  async handleLease(sub: Subscriber, ttlMs?: number): Promise<void> {
    const session = sub.sub?.session;
    if (!session) return;
    const canWrite = !!sub.auth && (sub.auth.scopes.includes('admin') || sub.auth.scopes.includes('write'));
    if (!canWrite) {
      sub.send({ type: 'error', code: 'forbidden', message: 'Token lacks write scope' });
      return;
    }
    await this.withLock(session, () => {
      const now = this.now();
      const grace = this.config.sync.leaseGraceMs;
      const cur = session.lease;
      if (cur && cur.holder !== sub.clientId && cur.until + grace > now) {
        sub.send({ type: 'busy', holder: cur.holder, until: cur.until });
        return;
      }
      const requested = typeof ttlMs === 'number' && Number.isFinite(ttlMs) ? ttlMs : this.config.sync.leaseTtlMs;
      const ttl = Math.max(1000, Math.min(requested, 120_000));
      session.lease = { holder: sub.clientId, until: now + ttl };
      session.leaseBroadcastAt = now;
      this.broadcastLease(session);
    });
  }

  releaseLeaseFor(session: DocSession, clientId: string, opts: { broadcast: boolean }): void {
    if (session.lease && session.lease.holder === clientId) {
      session.lease = undefined;
      if (opts.broadcast) this.broadcastLease(session);
    }
  }

  async handleRelease(sub: Subscriber): Promise<void> {
    const session = sub.sub?.session;
    if (!session) return;
    await this.withLock(session, () => {
      this.releaseLeaseFor(session, sub.clientId, { broadcast: true });
    });
  }

  handleAck(sub: Subscriber, msg: AckMessage): void {
    const session = sub.sub?.session;
    if (!session) return;
    const pending = session.pendingApply;
    if (!pending || pending.clientId !== sub.clientId) return;
    if (msg.rev !== pending.rev) return;
    if (msg.ok) pending.settle({ ok: true, scene: msg.scene });
    else pending.settle({ ok: false, error: msg.error ?? 'apply-failed' });
  }

  handleOpenResult(clientId: string, reqId: string, ok: boolean, error?: string): void {
    const pending = this.pendingOpens.get(reqId);
    if (!pending) return;
    this.pendingOpens.delete(reqId);
    clearTimeout(pending.timer);
    void clientId;
    pending.resolve({ ok, error });
  }

  currentLease(session: DocSession): { holder: string; until: number } | null {
    const lease = session.lease;
    if (!lease) return null;
    if (lease.until + this.config.sync.leaseGraceMs <= this.now()) return null;
    return { holder: lease.holder, until: lease.until };
  }

  private broadcastLease(session: DocSession): void {
    const lease = this.currentLease(session);
    for (const sub of session.subscribers.values()) {
      try {
        sub.send({ type: 'lease', holder: lease?.holder ?? null, ...(lease ? { until: lease.until } : {}) });
      } catch {
        /* ignore */
      }
    }
  }

  private sweepLeases(): void {
    const now = this.now();
    for (const session of this.sessions.values()) {
      if (session.lease && session.lease.until + this.config.sync.leaseGraceMs <= now) {
        session.lease = undefined;
        this.broadcastLease(session);
      }
    }
  }

  private evictIdle(): void {
    const now = this.now();
    for (const [key, session] of this.sessions) {
      if (session.subscribers.size > 0 || session.pendingApply) continue;
      if (now - session.lastUsed > 10 * 60 * 1000) this.sessions.delete(key);
    }
  }

  /** Ask a connected Obsidian plugin to open (and optionally create) a document. */
  async requestOpen(wsAlias: string, docInput: unknown, target: Target, auth: AuthInfo | null): Promise<{ opened: boolean; via?: string; error?: string; session: DocSession }> {
    const paths = this.workspaces.resolveDoc(wsAlias, docInput, auth);
    const session = this.getSession(wsAlias, docInput, target, auth);
    await this.withLock(session, async () => {
      await this.ensureFresh(session);
      if (!session.primary.exists && !(session.mirror && session.mirrorState.exists)) {
        // Ensure the document exists so the plugin/editor can open it.
        const canWrite = !!auth && (auth.scopes.includes('admin') || auth.scopes.includes('write'));
        const ws = this.workspaces.get(paths.ws)!;
        if (canWrite && !ws.readOnly) {
          try {
            await this.commitLocked(session, session.scene, { source: 'mcp', reason: 'mcp' });
          } catch (err) {
            this.log.warn('could not create doc for open', { error: (err as Error).message });
          }
        }
      }
    });
    // Choose a plugin: prefer one subscribed to this session, then any mapped to this workspace, then any.
    let plugin: Subscriber | undefined;
    for (const sub of this.plugins.values()) {
      if (!sub.detached && sub.sub?.session === session) { plugin = sub; break; }
    }
    if (!plugin) {
      for (const sub of this.plugins.values()) {
        if (sub.info?.ws === paths.ws) { plugin = sub; break; }
      }
    }
    if (!plugin) plugin = [...this.plugins.values()][0];
    if (!plugin) return { opened: false, error: 'no-plugin', session };
    const reqId = `open-${fnv1a(`${Date.now()}-${Math.random()}-${session.key}`).toString(36)}`;
    // Opening a cold Excalidraw view can take several seconds; use the dedicated
    // open timeout (default 10s, capped at 15s) instead of the short ack timeout.
    const openTimeoutMs = Math.max(50, Math.min(15_000, this.config.sync.openTimeoutMs ?? 10_000));
    const waitPromise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingOpens.delete(reqId);
        resolve({ ok: false, error: 'timeout' });
      }, openTimeoutMs);
      timer.unref?.();
      this.pendingOpens.set(reqId, { resolve, timer });
    });
    const msg: OpenMessage = {
      type: 'open',
      reqId,
      ws: session.ws,
      doc: session.doc,
      target,
      rev: session.rev,
      etag: session.etag,
      scene: wireScene(session.scene),
    };
    try {
      plugin.send(msg);
    } catch (err) {
      const p = this.pendingOpens.get(reqId);
      if (p) {
        clearTimeout(p.timer);
        this.pendingOpens.delete(reqId);
      }
      return { opened: false, error: (err as Error).message, session };
    }
    const res = await waitPromise;
    return { opened: res.ok, error: res.error, session };
  }

  async handleHelloPlugin(sub: Subscriber, hello: HelloMessage): Promise<void> {
    if (hello.role !== 'obsidian') return;
    if (!hello.ws || typeof hello.ws !== 'string') return;
    this.registerPlugin(sub, { ws: hello.ws, ...(hello.vault ? { vault: hello.vault } : {}), ...(hello.folder ? { folder: hello.folder } : {}) });
    if (hello.doc) {
      const target: Target = hello.target ?? 'obsidian';
      try {
        await this.subscribe(sub, hello.ws, hello.doc, target);
      } catch (err) {
        sub.send({ type: 'error', code: (err as ToolError).code ?? 'subscribe_failed', message: (err as Error).message });
      }
    }
  }
}
