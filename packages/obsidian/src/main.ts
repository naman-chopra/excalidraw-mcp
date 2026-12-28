// Obsidian thin client for the Excalidraw MCP daemon.
// Outbound WebSocket only (ticket via POST /api/ws-ticket). Applies daemon
// updates through the ExcalidrawAutomate API / Excalidraw view when available,
// otherwise through the Vault API, and reports the canonical scene back in the
// apply ack. Local note edits are parsed with the shared core codec and sent
// as revision-guarded updates (never silent last-write-wins).
import { App, MarkdownView, Notice, Plugin, PluginSettingTab, Setting, TFile, debounce, requestUrl, normalizePath } from 'obsidian';
import {
  encodeWsMessage,
  fnv1a,
  normalizeScene,
  parseAnyScene,
  parseServerMessage,
  wrapSceneAsObsidianMd,
  type ApplyMessage,
  type ClientMessage,
  type ExcalElement,
  type ExcalScene,
  type OpenMessage,
  type ServerMessage,
  type Target,
  type WireScene,
} from '@excalidraw-mcp/core';
import { ensureVaultFile } from './vault-open.ts';
import { openNoteInExcalidraw } from './open-note.ts';

interface ExcalidrawMcpSettings {
  serverUrl: string;
  token: string;
  workspace: string;
  folder: string;
  autoConnect: boolean;
}

const DEFAULT_SETTINGS: ExcalidrawMcpSettings = {
  serverUrl: 'https://127.0.0.1:7823',
  token: '',
  workspace: 'default',
  folder: '',
  autoConnect: true,
};

interface ExcalidrawViewLike {
  file?: TFile | null;
  getViewType?(): string;
  excalidrawAPI?: {
    updateScene?(scene: { elements?: unknown[]; appState?: Record<string, unknown>; files?: Record<string, unknown>; captureUpdate?: string }): void;
    getSceneElements?(): ExcalElement[];
    getAppState?(): Record<string, unknown>;
    getFiles?(): Record<string, unknown>;
    scrollToContent?(target?: unknown, opts?: Record<string, unknown>): void;
  };
  updateScene?(scene: { elements?: unknown[]; captureUpdate?: string }): void;
  save?(...args: unknown[]): Promise<void> | void;
}

interface ExcalidrawAutomateLike {
  targetView?: ExcalidrawViewLike | null;
  setView?(target?: unknown): ExcalidrawViewLike | null;
  getViewElements?(): ExcalElement[];
  getExcalidrawAPI?(): ExcalidrawViewLike['excalidrawAPI'];
}

interface PendingUpdate {
  scene: WireScene;
  attempts: number;
}

function isSafeDoc(doc: string): boolean {
  if (!doc || doc.length > 400) return false;
  if (doc.includes('\\') || doc.includes('\0')) return false;
  if (doc.startsWith('/') || /^[a-zA-Z]:/.test(doc)) return false;
  return doc.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

function fingerprintScene(scene: WireScene): string {
  let sig = '';
  for (const el of scene.elements ?? []) sig += `${el.id}:${el.versionNonce ?? 0}:${el.version ?? 0}:${el.isDeleted ? 1 : 0};`;
  sig += `#${scene.appState?.viewBackgroundColor ?? ''}#${Object.keys(scene.files ?? {}).sort().join(',')}`;
  return `${fnv1a(sig).toString(16)}-${(scene.elements ?? []).length}`;
}

function toWireScene(scene: ExcalScene | WireScene): WireScene {
  return {
    elements: (scene.elements ?? []).filter((e) => e && !e.isDeleted),
    appState: {
      viewBackgroundColor: scene.appState?.viewBackgroundColor ?? '#ffffff',
      theme: 'light',
      gridSize: scene.appState?.gridSize ?? null,
      gridModeEnabled: !!scene.appState?.gridModeEnabled,
    },
    files: scene.files ?? {},
  };
}

function normalizeFolder(folder: string): string {
  const trimmed = String(folder ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '';
  if (trimmed.split('/').some((s) => !s || s === '.' || s === '..')) return '';
  return normalizePath(trimmed);
}

export default class ExcalidrawMcpPlugin extends Plugin {
  override settings: ExcalidrawMcpSettings = { ...DEFAULT_SETTINGS };
  private statusBarEl!: HTMLElement;
  private socket: WebSocket | null = null;
  private disposed = false;
  private clientId = '';
  private write = false;
  private connected = false;
  private reconnecting = false;
  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  private subscribedDoc: string | null = null;
  private target: Target = 'obsidian';
  private rev = 0;
  private etag = '';
  private seq = 0;
  private inFlight = false;
  private pendingUpdate: PendingUpdate | null = null;
  private lastKnownFp = '';
  private ignoreWriteUntil = new Map<string, number>();
  private applying = false;
  private messageChain: Promise<void> = Promise.resolve();
  private retryTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private selectionTimer: number | null = null;
  private lastSelectionSig = '';
  private lastCertNoticeAt = 0;

  override async onload(): Promise<void> {
    await this.loadSettings();
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass('excalidraw-mcp-status');
    this.updateStatus('idle');

    this.addSettingTab(new ExcalidrawMcpSettingTab(this.app, this));

    this.addCommand({
      id: 'excalidraw-mcp-connect',
      name: 'Connect to Excalidraw MCP server',
      callback: () => {
        void this.restart();
      },
    });
    this.addCommand({
      id: 'excalidraw-mcp-disconnect',
      name: 'Disconnect from Excalidraw MCP server',
      callback: () => this.disconnect(),
    });
    this.addCommand({
      id: 'excalidraw-mcp-sync',
      name: 'Sync current drawing with Excalidraw MCP server',
      callback: () => {
        void this.trySubscribeActive(true);
      },
    });

    this.registerEvent(this.app.workspace.on('active-leaf-change', () => void this.trySubscribeActive(false)));
    this.registerEvent(this.app.workspace.on('file-open', () => void this.trySubscribeActive(false)));
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (file instanceof TFile) this.onVaultModify(file);
      }),
    );

    if (this.settings.autoConnect && this.settings.token) {
      // Delay slightly so the workspace and Excalidraw plugin are ready.
      this.app.workspace.onLayoutReady(() => {
        void this.restart();
      });
    }
  }

  override onunload(): void {
    this.disconnect();
  }

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) as Partial<ExcalidrawMcpSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(data ?? {}),
      serverUrl: String(data?.serverUrl ?? DEFAULT_SETTINGS.serverUrl).replace(/\/+$/, ''),
      workspace: String(data?.workspace ?? DEFAULT_SETTINGS.workspace).trim() || 'default',
      folder: normalizeFolder(String(data?.folder ?? '')),
    };
  }

  async saveSettings(): Promise<void> {
    this.settings.serverUrl = this.settings.serverUrl.trim().replace(/\/+$/, '') || DEFAULT_SETTINGS.serverUrl;
    this.settings.workspace = this.settings.workspace.trim() || 'default';
    this.settings.folder = normalizeFolder(this.settings.folder);
    this.ignoreWriteUntil.clear();
    await this.saveData(this.settings);
  }

  // ------------------------------------------------------------------ helpers

  private baseUrl(): string {
    return (this.settings.serverUrl || DEFAULT_SETTINGS.serverUrl).replace(/\/+$/, '');
  }

  private wsUrl(ticket: string): string {
    const base = this.baseUrl();
    const wsBase = base.startsWith('https://') ? 'wss://' + base.slice('https://'.length) : base.startsWith('http://') ? 'ws://' + base.slice('http://'.length) : base;
    return `${wsBase}/ws?ticket=${encodeURIComponent(ticket)}`;
  }

  private notePathForDoc(doc: string): string {
    const folder = normalizeFolder(this.settings.folder);
    const rel = `${doc}.excalidraw.md`;
    return normalizePath(folder ? `${folder}/${rel}` : rel);
  }

  private docForPath(filePath: string): string | null {
    const norm = normalizePath(filePath);
    const folder = normalizeFolder(this.settings.folder);
    let rel = norm;
    if (folder) {
      if (!norm.startsWith(folder + '/')) return null;
      rel = norm.slice(folder.length + 1);
    }
    if (!rel.endsWith('.excalidraw.md')) return null;
    const doc = rel.slice(0, -'.excalidraw.md'.length);
    return isSafeDoc(doc) ? doc : null;
  }

  private getEa(): ExcalidrawAutomateLike | null {
    const win = window as unknown as { ExcalidrawAutomate?: ExcalidrawAutomateLike };
    return win.ExcalidrawAutomate ?? null;
  }

  /** True when the Obsidian Excalidraw plugin is enabled (or its automate API is loaded). */
  private hasExcalidrawPlugin(): boolean {
    const app = this.app as unknown as {
      plugins?: { enabledPlugins?: Set<string> | string[]; plugins?: Record<string, unknown> };
    };
    const enabled = app.plugins?.enabledPlugins;
    if (typeof (enabled as Set<string> | undefined)?.has === 'function' && (enabled as Set<string>).has('obsidian-excalidraw-plugin')) return true;
    if (Array.isArray(enabled) && enabled.includes('obsidian-excalidraw-plugin')) return true;
    if (app.plugins?.plugins?.['obsidian-excalidraw-plugin']) return true;
    return !!this.getEa();
  }

  /** Find an open Excalidraw view for the note, if any. */
  private findViewForPath(notePath: string): ExcalidrawViewLike | null {
    const leaves = this.app.workspace.getLeavesOfType('excalidraw');
    for (const leaf of leaves) {
      const view = leaf.view as unknown as ExcalidrawViewLike;
      if (view?.file?.path === notePath && (view.excalidrawAPI || view.updateScene)) return view;
    }
    const ea = this.getEa();
    if (ea) {
      try {
        const active = ea.setView ? ea.setView('active') : ea.targetView;
        if (active?.file?.path === notePath && (active.excalidrawAPI || active.updateScene)) return active;
      } catch {
        /* ignore */
      }
    }
    return null;
  }

  private parseNote(content: string): ExcalScene | null {
    try {
      const parsed = parseAnyScene(content);
      const scene = normalizeScene(parsed.scene);
      return scene;
    } catch (err) {
      console.warn('[excalidraw-mcp] failed to parse note', err);
      return null;
    }
  }

  private async readNoteScene(notePath: string): Promise<WireScene | null> {
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile)) return null;
    const content = await this.app.vault.cachedRead(file);
    const scene = this.parseNote(content);
    return scene ? toWireScene(scene) : null;
  }

  private renderNoteMarkdown(scene: WireScene): string {
    return wrapSceneAsObsidianMd(normalizeScene({ type: 'excalidraw', version: 2, ...scene }) as ExcalScene, { compressed: true });
  }

  /**
   * Resolve the vault TFile for notePath, creating it only when it truly does
   * not exist. Handles the daemon-writes-file-then-plugin-open race where the
   * file is on disk (adapter.exists) but not yet in Obsidian's vault cache.
   */
  private async ensureNoteFile(notePath: string, content: string): Promise<{ file: TFile; created: boolean; waitedMs: number }> {
    return ensureVaultFile<TFile>(
      {
        getFile: (p) => {
          const f = this.app.vault.getAbstractFileByPath(p);
          return f instanceof TFile ? f : null;
        },
        adapterExists: async (p) => {
          const adapter = this.app.vault.adapter;
          if (!adapter || typeof adapter.exists !== 'function') return false;
          try {
            return await adapter.exists(p);
          } catch {
            return false;
          }
        },
        create: async (p, text) => {
          const folder = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
          if (folder) await this.ensureFolder(folder);
          const created = await this.app.vault.create(p, text);
          return created instanceof TFile ? created : null;
        },
        sleep: (ms) => new Promise<void>((resolve) => window.setTimeout(resolve, ms)),
        now: () => Date.now(),
      },
      notePath,
      { content, timeoutMs: 2000, intervalMs: 50 },
    );
  }

  private async writeNoteScene(notePath: string, scene: WireScene): Promise<void> {
    const md = this.renderNoteMarkdown(scene);
    this.ignoreWriteUntil.set(notePath, Date.now() + 3500);
    const ensured = await this.ensureNoteFile(notePath, md);
    this.ignoreWriteUntil.set(notePath, Date.now() + 3500);
    if (!ensured.created) {
      await this.app.vault.modify(ensured.file, md);
    }
  }

  private async ensureFolder(folderPath: string): Promise<void> {
    const segs = folderPath.split('/').filter(Boolean);
    let cur = '';
    for (const seg of segs) {
      cur = cur ? `${cur}/${seg}` : seg;
      if (!this.app.vault.getAbstractFileByPath(cur)) {
        try {
          await this.app.vault.createFolder(cur);
        } catch {
          /* exists */
        }
      }
    }
  }

  /** Apply a wire scene to an open Excalidraw view via the plugin API. */
  private applyToView(view: ExcalidrawViewLike, scene: WireScene): boolean {
    const safe = toWireScene(scene);
    const ea = this.getEa();
    let api = view.excalidrawAPI;
    if (!api && ea?.getExcalidrawAPI) {
      try {
        const targetView = ea.setView ? ea.setView(view) : ea.targetView;
        api = targetView?.excalidrawAPI ?? ea.getExcalidrawAPI() ?? undefined;
      } catch {
        /* ignore */
      }
    }
    const appState = {
      viewBackgroundColor: safe.appState?.viewBackgroundColor ?? '#ffffff',
      theme: 'light' as const,
    };
    if (api?.updateScene) {
      api.updateScene({ elements: structuredCloneSafe(safe.elements), appState, files: structuredCloneSafe(safe.files ?? {}) });
      return true;
    }
    if (view.updateScene) {
      view.updateScene({ elements: structuredCloneSafe(safe.elements), captureUpdate: 'IMMEDIATELY' });
      return true;
    }
    return false;
  }

  private readSceneFromView(view: ExcalidrawViewLike): WireScene | null {
    const api = view.excalidrawAPI ?? (() => {
      try {
        return this.getEa()?.getExcalidrawAPI?.();
      } catch {
        return undefined;
      }
    })();
    if (!api?.getSceneElements) return null;
    const elements = (api.getSceneElements() ?? []).filter((e) => e && !e.isDeleted);
    const appState = api.getAppState?.() ?? {};
    return {
      elements: structuredCloneSafe(elements),
      appState: {
        viewBackgroundColor: (appState.viewBackgroundColor as string) ?? '#ffffff',
        theme: 'light',
        gridSize: (appState.gridSize as number | null) ?? null,
        gridModeEnabled: false,
      },
      files: structuredCloneSafe(api.getFiles?.() ?? {}),
    };
  }

  // ------------------------------------------------------------------ connection

  private setConnected(value: boolean): void {
    this.connected = value;
    this.updateStatus(value ? 'live' : this.reconnecting ? 'reconnecting' : 'offline');
  }

  private updateStatus(mode: 'idle' | 'connecting' | 'live' | 'reconnecting' | 'offline'): void {
    if (!this.statusBarEl) return;
    const doc = this.subscribedDoc ? ` · ${this.subscribedDoc}` : '';
    const text =
      mode === 'live'
        ? `EX MCP: live${doc}${this.inFlight ? ' · syncing' : ''}`
        : mode === 'connecting'
          ? 'EX MCP: connecting…'
          : mode === 'reconnecting'
            ? 'EX MCP: reconnecting…'
            : mode === 'offline'
              ? 'EX MCP: offline'
              : 'EX MCP: idle';
    this.statusBarEl.setText(text);
    this.statusBarEl.setAttr('aria-label', 'Excalidraw MCP sync status (click to reconnect)');
  }

  private disconnect(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.stopSelectionPolling();
    this.reconnecting = false;
    this.connected = false;
    this.subscribedDoc = null;
    this.pendingUpdate = null;
    this.inFlight = false;
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      try {
        if (sock.readyState === WebSocket.OPEN) sock.send(encodeWsMessage({ type: 'release' }));
        sock.close(1000, 'plugin unloaded');
      } catch {
        /* ignore */
      }
    }
    this.updateStatus('offline');
  }

  private async restart(): Promise<void> {
    this.disconnect();
    if (!this.settings.token) {
      new Notice('Excalidraw MCP: set an access token in plugin settings first.');
      this.updateStatus('offline');
      return;
    }
    await this.connect();
  }

  private async connect(): Promise<void> {
    if (this.disposed) return;
    this.updateStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');
    let ticket: string;
    try {
      const res = await requestUrl({
        url: `${this.baseUrl()}/api/ws-ticket`,
        method: 'POST',
        headers: { Authorization: `Bearer ${this.settings.token}` },
        throw: false,
      });
      if (res.status >= 400) {
        const msg = res.status === 401 ? 'token rejected' : `server returned HTTP ${res.status}`;
        this.updateStatus('offline');
        new Notice(`Excalidraw MCP: ${msg}. Check the server URL and token.`);
        return;
      }
      const data = res.json as { ticket?: string };
      if (!data?.ticket) throw new Error('missing ticket in response');
      ticket = data.ticket;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/cert|tls|ssl|self.?signed|ERR_CERT/i.test(message) && Date.now() - this.lastCertNoticeAt > 60_000) {
        this.lastCertNoticeAt = Date.now();
        new Notice(
          `Excalidraw MCP: TLS certificate not trusted (${message.slice(0, 120)}). Obsidian/Electron uses the OS trust store: use a CA-trusted certificate (mkcert/internal CA) and trust its root, or install the server cert as a trusted root. NODE_EXTRA_CA_CERTS affects only Node clients, not Obsidian.`,
          12000,
        );
      }
      this.setConnected(false);
      this.scheduleReconnect();
      return;
    }
    let sock: WebSocket;
    try {
      sock = new WebSocket(this.wsUrl(ticket));
    } catch (err) {
      this.setConnected(false);
      this.scheduleReconnect();
      return;
    }
    this.socket = sock;
    sock.onopen = () => {
      if (this.socket !== sock) return;
      this.reconnectAttempt = 0;
      const hello: ClientMessage = {
        type: 'hello',
        v: 1,
        role: 'obsidian',
        ws: this.settings.workspace,
        vault: this.app.vault.getName(),
        folder: this.settings.folder,
      };
      sock.send(encodeWsMessage(hello));
      this.setConnected(true);
      this.startHeartbeat();
      this.startSelectionPolling();
      void this.afterConnected();
    };
    sock.onmessage = (ev) => {
      if (this.socket !== sock) return;
      if (typeof ev.data !== 'string') return;
      const msg = parseServerMessage(ev.data);
      if (!msg) return;
      // Serialize async handlers so apply/update/file events never interleave.
      this.messageChain = this.messageChain.then(() => this.handleMessage(msg)).catch((err) => {
        console.warn('[excalidraw-mcp] message handler error', err);
      });
    };
    sock.onclose = () => {
      if (this.socket !== sock) return;
      this.socket = null;
      this.stopHeartbeat();
      this.stopSelectionPolling();
      this.inFlight = false;
      this.setConnected(false);
      this.scheduleReconnect();
    };
    sock.onerror = () => {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
    };
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      this.send({ type: 'ping', t: Date.now() });
    }, 25_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private stopSelectionPolling(): void {
    if (this.selectionTimer !== null) {
      window.clearInterval(this.selectionTimer);
      this.selectionTimer = null;
    }
    this.lastSelectionSig = '';
  }

  private startSelectionPolling(): void {
    this.stopSelectionPolling();
    this.selectionTimer = window.setInterval(() => {
      const sock = this.socket;
      if (!sock || sock.readyState !== WebSocket.OPEN || !this.subscribedDoc) return;
      const view = this.findViewForPath(this.notePathForDoc(this.subscribedDoc));
      if (!view) return;
      let api = view.excalidrawAPI;
      if (!api) {
        const ea = this.getEa();
        if (ea?.getExcalidrawAPI) {
          try {
            const tv = ea.setView ? ea.setView(view) : ea.targetView;
            api = tv?.excalidrawAPI ?? ea.getExcalidrawAPI() ?? undefined;
          } catch {
            /* ignore */
          }
        }
      }
      if (!api || typeof api.getAppState !== 'function') return;
      try {
        const st = api.getAppState() as Record<string, any>;
        const selected = (st?.selectedElementIds ?? {}) as Record<string, boolean>;
        const ids = Object.keys(selected).filter((id) => selected[id]).sort();
        const sig = ids.join(',');
        if (sig !== this.lastSelectionSig) {
          this.lastSelectionSig = sig;
          this.send({ type: 'selection', ids });
        }
      } catch {
        /* ignore transient view state */
      }
    }, 600);
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnecting = true;
    this.updateStatus('reconnecting');
    const delay = Math.min(30_000, 1000 * Math.pow(2, Math.min(this.reconnectAttempt, 5)));
    this.reconnectAttempt++;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private async afterConnected(): Promise<void> {
    await this.trySubscribeActive(true);
  }

  private send(msg: ClientMessage): boolean {
    const sock = this.socket;
    if (!sock || sock.readyState !== WebSocket.OPEN) return false;
    try {
      sock.send(encodeWsMessage(msg));
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------ subscription

  private getActiveNote(): { file: TFile; doc: string } | null {
    const active = this.app.workspace.getActiveFile();
    if (active) {
      const doc = this.docForPath(active.path);
      if (doc) return { file: active, doc };
    }
    const leaves = this.app.workspace.getLeavesOfType('excalidraw');
    for (const leaf of leaves) {
      const view = leaf.view as unknown as ExcalidrawViewLike;
      const file = view?.file;
      if (file) {
        const doc = this.docForPath(file.path);
        if (doc) return { file, doc };
      }
    }
    // Fall back to a MarkdownView showing an .excalidraw.md note.
    const md = this.app.workspace.getActiveViewOfType(MarkdownView);
    const mdFile = md?.file;
    if (mdFile) {
      const doc = this.docForPath(mdFile.path);
      if (doc) return { file: mdFile, doc };
    }
    return null;
  }

  private subscribeToDoc(doc: string): void {
    this.subscribedDoc = doc;
    this.target = 'obsidian';
    this.rev = 0;
    this.etag = '';
    this.lastKnownFp = '';
    this.lastSelectionSig = '';
    this.pendingUpdate = null;
    this.inFlight = false;
    this.send({ type: 'subscribe', doc, target: 'obsidian' });
    this.updateStatus('live');
  }

  private async trySubscribeActive(force: boolean): Promise<void> {
    if (!this.connected) return;
    const target = this.getActiveNote();
    if (!target) {
      if (force) new Notice('Excalidraw MCP: open an .excalidraw.md note in the configured workspace folder first.');
      return;
    }
    if (!force && this.subscribedDoc === target.doc) return;
    this.subscribeToDoc(target.doc);
  }

  // ------------------------------------------------------------------ incoming messages

  private async handleMessage(msg: ServerMessage): Promise<void> {
    switch (msg.type) {
      case 'hello-ok':
        this.clientId = msg.clientId;
        this.write = msg.write;
        if (!msg.write) {
          new Notice('Excalidraw MCP: this token has no write scope; updates from Obsidian will be rejected.');
        }
        break;
      case 'state':
        await this.onState(msg as Extract<ServerMessage, { type: 'state' }>);
        break;
      case 'apply':
        await this.onApply(msg as ApplyMessage);
        break;
      case 'open':
        await this.onOpen(msg as OpenMessage);
        break;
      case 'ack':
        if (msg.seq === this.seq) {
          this.inFlight = false;
          this.rev = msg.rev;
          this.etag = msg.etag;
          if (this.pendingUpdate) {
            const next = this.pendingUpdate;
            this.pendingUpdate = null;
            void this.flushPending(next);
          }
          this.updateStatus('live');
        }
        break;
      case 'conflict': {
        if (this.inFlight) {
          this.inFlight = false;
          // Surface the conflict (never silently overwrite) and resync.
          if (!this.applying) {
            new Notice('Excalidraw MCP: the drawing changed on the server while saving. Reloading the latest revision.', 6000);
          }
          this.send({ type: 'sync' });
        }
        break;
      }
      case 'busy': {
        this.inFlight = false;
        if (this.pendingUpdate) {
          const pending = this.pendingUpdate;
          if (pending.attempts < 8) {
            pending.attempts++;
            this.pendingUpdate = pending;
            this.scheduleRetry(1500);
          } else {
            this.pendingUpdate = null;
            new Notice('Excalidraw MCP: another window is editing this drawing; local changes were not sent.', 6000);
          }
        }
        break;
      }
      case 'lease': {
        this.updateStatus('live');
        if (msg.holder === null && this.pendingUpdate) this.scheduleRetry(200);
        break;
      }
      case 'detach': {
        new Notice(`Excalidraw MCP: daemon took over writing (${msg.reason}).`, 5000);
        break;
      }
      case 'error': {
        new Notice(`Excalidraw MCP: ${msg.message}`, 6000);
        if (msg.code === 'forbidden') {
          this.inFlight = false;
          this.pendingUpdate = null;
        }
        break;
      }
      case 'viewport':
        await this.onViewport(msg as Extract<ServerMessage, { type: 'viewport' }>);
        break;
      case 'pong':
        break;
      default:
        break;
    }
  }

  private async onViewport(msg: Extract<ServerMessage, { type: 'viewport' }>): Promise<void> {
    const doc = this.subscribedDoc;
    const view = doc ? this.findViewForPath(this.notePathForDoc(doc)) : null;
    let api = view?.excalidrawAPI;
    if (!api && view) {
      const ea = this.getEa();
      if (ea?.getExcalidrawAPI) {
        try {
          const tv = ea.setView ? ea.setView(view) : ea.targetView;
          api = tv?.excalidrawAPI ?? ea.getExcalidrawAPI() ?? undefined;
        } catch {
          /* ignore */
        }
      }
    }
    if (!api || typeof api.updateScene !== 'function') {
      this.send({ type: 'viewport-result', reqId: msg.reqId, ok: false, error: 'no-open-view' });
      return;
    }
    try {
      const viewReq = msg.view ?? {};
      let ok = false;
      let error: string | undefined;
      let handled = false;
      const allElements = (api.getSceneElements?.() ?? []).filter((e) => e && !e.isDeleted);
      if (Array.isArray(viewReq.ids) && viewReq.ids.length > 0) {
        const want = new Set(viewReq.ids);
        const elements = allElements.filter((e) => want.has(e.id));
        if (elements.length === 0) {
          error = 'ids-not-found';
        } else {
          const selectedElementIds: Record<string, boolean> = {};
          for (const el of elements) selectedElementIds[el.id] = true;
          api.updateScene({ appState: { selectedElementIds } });
          api.scrollToContent?.(elements, { fitToContent: true });
          ok = true;
          handled = true;
        }
      }
      if (viewReq.fit === true && !handled && !error) {
        api.scrollToContent?.(allElements, { fitToContent: true });
        ok = true;
        handled = true;
      }
      const appStatePatch: Record<string, unknown> = {};
      if (typeof viewReq.scrollX === 'number') appStatePatch.scrollX = viewReq.scrollX;
      if (typeof viewReq.scrollY === 'number') appStatePatch.scrollY = viewReq.scrollY;
      if (typeof viewReq.zoom === 'number') {
        const st = (api.getAppState?.() ?? {}) as Record<string, any>;
        const oldZoom = st?.zoom?.value ?? 1;
        if (typeof viewReq.scrollX !== 'number' && typeof viewReq.scrollY !== 'number' && st?.width && st?.height) {
          const wx = (st.scrollX ?? 0) + st.width / (2 * (oldZoom || 1));
          const wy = (st.scrollY ?? 0) + st.height / (2 * (oldZoom || 1));
          appStatePatch.scrollX = wx - st.width / (2 * viewReq.zoom);
          appStatePatch.scrollY = wy - st.height / (2 * viewReq.zoom);
        }
        appStatePatch.zoom = { value: viewReq.zoom };
      }
      if (Object.keys(appStatePatch).length > 0) {
        api.updateScene({ appState: appStatePatch });
        ok = true;
        handled = true;
      }
      if (!handled && !error) ok = true;
      this.send({ type: 'viewport-result', reqId: msg.reqId, ok, ...(error ? { error } : {}) });
    } catch (err) {
      this.send({
        type: 'viewport-result',
        reqId: msg.reqId,
        ok: false,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      });
    }
  }

  private async onState(msg: Extract<ServerMessage, { type: 'state' }>): Promise<void> {
    if (msg.doc !== this.subscribedDoc) return;
    if (msg.echo) return; // our own update; ack carries the canonical rev
    if (msg.etag && msg.etag === this.etag && msg.rev === this.rev) return;
    if (this.rev !== 0 && msg.rev < this.rev) return;
    // Apply server state to the view if open, otherwise to the note via Vault.
    await this.applySceneFromServer(msg.doc, msg.scene, msg.rev, msg.etag, msg.reason ?? 'update', msg.source);
  }

  private async applySceneFromServer(doc: string, scene: WireScene, rev: number, etag: string, reason: string, source?: string): Promise<void> {
    const notePath = this.notePathForDoc(doc);
    this.applying = true;
    try {
      const view = this.findViewForPath(notePath);
      const safe = toWireScene(scene);
      if (view && this.applyToView(view, safe)) {
        const fp = fingerprintScene(safe);
        this.lastKnownFp = fp;
        try {
          await view.save?.(true);
        } catch (err) {
          console.warn('[excalidraw-mcp] view.save failed', err);
        }
      } else {
        await this.writeNoteScene(notePath, safe);
        this.lastKnownFp = fingerprintScene(safe);
      }
      this.rev = Math.max(this.rev, rev);
      this.etag = etag;
      if (reason !== 'subscribe' && (source === 'mcp' || source === 'external' || source === 'browser' || source === 'plugin')) {
        new Notice(`Excalidraw MCP: ${doc} updated (rev ${rev})`, 2500);
      }
    } catch (err) {
      console.error('[excalidraw-mcp] failed to apply state', err);
    } finally {
      this.applying = false;
    }
  }

  private async onApply(msg: ApplyMessage): Promise<void> {
    if (msg.ws !== this.settings.workspace) {
      this.send({ type: 'ack', rev: msg.rev, ok: false, error: 'workspace-mismatch' });
      return;
    }
    const doc = msg.doc;
    if (!isSafeDoc(doc)) {
      this.send({ type: 'ack', rev: msg.rev, ok: false, error: 'invalid-doc' });
      return;
    }
    const notePath = this.notePathForDoc(doc);
    const safe = toWireScene(msg.scene);
    this.applying = true;
    try {
      const view = this.findViewForPath(notePath);
      if (view && this.applyToView(view, safe)) {
        // Persist immediately when the view supports it; otherwise the plugin
        // autosaves and the modify listener ignores our own fingerprint.
        try {
          await view.save?.(true);
        } catch (err) {
          console.warn('[excalidraw-mcp] view.save failed during apply', err);
        }
        // Read back the canonical scene from the view for the ack.
        const readback = this.readSceneFromView(view) ?? safe;
        this.lastKnownFp = fingerprintScene(safe);
        this.rev = msg.rev;
        this.etag = msg.etag;
        const fileExists = this.app.vault.getAbstractFileByPath(notePath) instanceof TFile;
        if (!fileExists) {
          // No backing note yet (should be rare): write it through the Vault API.
          await this.writeNoteScene(notePath, readback);
          this.lastKnownFp = fingerprintScene(readback);
          this.rev = msg.rev;
          this.etag = msg.etag;
          this.send({ type: 'ack', rev: msg.rev, ok: true, scene: readback });
          return;
        }
        this.send({ type: 'ack', rev: msg.rev, ok: true, scene: readback });
        return;
      }
      // No open view: write through the Vault API.
      await this.writeNoteScene(notePath, safe);
      this.lastKnownFp = fingerprintScene(safe);
      this.rev = msg.rev;
      this.etag = msg.etag;
      this.send({ type: 'ack', rev: msg.rev, ok: true, scene: safe });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.send({ type: 'ack', rev: msg.rev, ok: false, error: message.slice(0, 200) });
    } finally {
      this.applying = false;
    }
  }

  private async onOpen(msg: OpenMessage): Promise<void> {
    if (msg.ws !== this.settings.workspace) {
      this.send({ type: 'open-result', reqId: msg.reqId, ok: false, error: 'workspace-mismatch' });
      return;
    }
    if (!isSafeDoc(msg.doc)) {
      this.send({ type: 'open-result', reqId: msg.reqId, ok: false, error: 'invalid-doc' });
      return;
    }
    const notePath = this.notePathForDoc(msg.doc);
    try {
      const md = this.renderNoteMarkdown(toWireScene(msg.scene));
      this.ignoreWriteUntil.set(notePath, Date.now() + 3500);
      const ensured = await this.ensureNoteFile(notePath, md);
      this.ignoreWriteUntil.set(notePath, Date.now() + 3500);
      if (!ensured.created && ensured.waitedMs > 0) {
        console.debug(`[excalidraw-mcp] waited ${ensured.waitedMs}ms for vault to index ${notePath}`);
      }
      const opened = await openNoteInExcalidraw({
        workspace: this.app.workspace,
        file: ensured.file,
        notePath,
        hasExcalidrawPlugin: this.hasExcalidrawPlugin(),
      });
      if (opened.mode === 'fallback-open-file') {
        if (opened.error) console.warn(`[excalidraw-mcp] Excalidraw view open failed (${opened.error}); fell back to standard note view`);
        else console.debug(`[excalidraw-mcp] Excalidraw plugin unavailable; opened ${notePath} in standard note view`);
      }
      // Ensure the just-opened doc is subscribed even if active-leaf-change
      // fires later or not at all; subsequent MCP updates can then apply live.
      if (this.connected && this.subscribedDoc !== msg.doc) {
        this.subscribeToDoc(msg.doc);
      }
      this.send({ type: 'open-result', reqId: msg.reqId, ok: true });
    } catch (err) {
      this.send({ type: 'open-result', reqId: msg.reqId, ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 200) });
    }
  }

  // ------------------------------------------------------------------ local edits → server

  private onVaultModify(file: TFile): void {
    const doc = this.docForPath(file.path);
    if (!doc) return;
    if (this.applying) return;
    const until = this.ignoreWriteUntil.get(normalizePath(file.path)) ?? 0;
    if (Date.now() < until) return;
    if (doc !== this.subscribedDoc) return;
    this.debouncedLocalChange(doc, normalizePath(file.path));
  }

  private debouncedLocalChange = debounce(
    (doc: string, notePath: string) => {
      void this.handleLocalFileChange(doc, notePath);
    },
    280,
    true,
  );

  private async handleLocalFileChange(doc: string, notePath: string): Promise<void> {
    if (!this.connected || this.subscribedDoc !== doc || this.applying) return;
    if (!this.write) return;
    const scene = await this.readNoteScene(notePath);
    if (!scene) return;
    const fp = fingerprintScene(scene);
    if (fp === this.lastKnownFp) return;
    this.sendLocalUpdate(scene);
  }

  private sendLocalUpdate(scene: WireScene): void {
    if (!this.connected || !this.subscribedDoc) {
      this.pendingUpdate = { scene, attempts: 0 };
      return;
    }
    if (this.inFlight) {
      this.pendingUpdate = { scene, attempts: 0 };
      return;
    }
    const seq = ++this.seq;
    this.inFlight = true;
    this.lastKnownFp = fingerprintScene(scene);
    const ok = this.send({ type: 'update', seq, baseRev: this.rev, scene });
    if (!ok) {
      this.inFlight = false;
      this.pendingUpdate = { scene, attempts: 0 };
      return;
    }
    this.updateStatus('live');
  }

  private async flushPending(pending: PendingUpdate): Promise<void> {
    if (!this.connected || this.inFlight) {
      this.pendingUpdate = pending;
      return;
    }
    const latest = (await this.readNoteScene(this.notePathForDoc(this.subscribedDoc ?? ''))) ?? pending.scene;
    this.sendLocalUpdate(latest);
  }

  private scheduleRetry(delay: number): void {
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (this.pendingUpdate && !this.inFlight) void this.flushPending(this.pendingUpdate);
    }, delay);
  }
}

function structuredCloneSafe<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

// ------------------------------------------------------------------ settings tab

class ExcalidrawMcpSettingTab extends PluginSettingTab {
  plugin: ExcalidrawMcpPlugin;

  constructor(app: App, plugin: ExcalidrawMcpPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Excalidraw MCP Sync' });

    new Setting(containerEl)
      .setName('Server URL')
      .setDesc('Base URL of the HTTPS MCP daemon (for example https://127.0.0.1:7823).')
      .addText((text) =>
        text
          .setPlaceholder('https://127.0.0.1:7823')
          .setValue(this.plugin.settings.serverUrl)
          .onChange(async (value) => {
            this.plugin.settings.serverUrl = value.trim().replace(/\/+$/, '');
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('Access token')
      .setDesc('Bearer token from "excalidraw-mcp token create" (read,write scopes). Stored in this vault’s plugin data.')
      .addText((text) => {
        text.inputEl.type = 'password';
        text.inputEl.autocomplete = 'off';
        text
          .setPlaceholder('exm_…')
          .setValue(this.plugin.settings.token)
          .onChange(async (value) => {
            this.plugin.settings.token = value.trim();
            await this.plugin.saveSettings();
          });
        return text;
      });

    new Setting(containerEl)
      .setName('Workspace')
      .setDesc('Daemon workspace alias mapped to this vault folder.')
      .addText((text) =>
        text
          .setPlaceholder('default')
          .setValue(this.plugin.settings.workspace)
          .onChange(async (value) => {
            this.plugin.settings.workspace = value.trim() || 'default';
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('Vault folder')
      .setDesc('Vault folder mapped to the workspace root (empty = vault root). Only .excalidraw.md notes in this folder are synced.')
      .addText((text) =>
        text
          .setPlaceholder('Drawings')
          .setValue(this.plugin.settings.folder)
          .onChange(async (value) => {
            this.plugin.settings.folder = normalizeFolder(value);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('Auto-connect')
      .setDesc('Connect when Obsidian starts and the Excalidraw plugin is available.')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoConnect).onChange(async (value) => {
          this.plugin.settings.autoConnect = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName('Connection')
      .setDesc('Apply the settings above, then connect or disconnect manually.')
      .addButton((btn) =>
        btn
          .setButtonText('Connect')
          .setCta()
          .onClick(async () => {
            await this.plugin.saveSettings();
            const anyPlugin = this.plugin as unknown as { restart(): Promise<void> };
            await anyPlugin.restart();
          }),
      )
      .addButton((btn) =>
        btn.setButtonText('Disconnect').onClick(() => {
          (this.plugin as unknown as { disconnect(): void }).disconnect();
        }),
      );
  }
}
