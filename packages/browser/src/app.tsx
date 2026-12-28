// Excalidraw MCP live browser canvas. Connects to the daemon over a separate
// WebSocket (/ws) authenticated with a single-use ticket; every edit is sent
// with baseRev and never silently overwrites a newer server revision.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Excalidraw } from '@excalidraw/excalidraw';
import {
  parseServerMessage,
  type ClientMessage,
  type ExcalElement,
  type ServerMessage,
  type Target,
  type WireScene,
} from '@excalidraw-mcp/core';

type Phase = 'login' | 'verifying' | 'ready';

interface Me {
  id: string;
  name: string;
  scopes: string[];
  workspaces: string[] | '*';
  write: boolean;
  admin: boolean;
}

interface WsInfo {
  alias: string;
  readOnly: boolean;
  writable: boolean;
}

interface DocInfo {
  doc: string;
  json?: boolean;
  note?: boolean;
  size?: number;
  mtimeMs?: number;
}

interface ActiveDoc {
  ws: string;
  doc: string;
  target: Target;
}

interface Conflict {
  rev: number;
  etag: string;
  scene: WireScene;
  reason: string;
}

const STORAGE_TOKEN = 'exm.token';
const STORAGE_LAST = 'exm.last';

function readStoredToken(): string {
  try {
    return sessionStorage.getItem(STORAGE_TOKEN) ?? localStorage.getItem(STORAGE_TOKEN) ?? '';
  } catch {
    return '';
  }
}

function storeToken(token: string, remember: boolean): void {
  try {
    sessionStorage.removeItem(STORAGE_TOKEN);
    localStorage.removeItem(STORAGE_TOKEN);
    if (token) (remember ? localStorage : sessionStorage).setItem(STORAGE_TOKEN, token);
  } catch {
    /* storage may be blocked */
  }
}

function parseHash(): Partial<ActiveDoc> | null {
  const raw = window.location.hash.replace(/^#/, '');
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const out: Partial<ActiveDoc> = {};
  const ws = params.get('ws');
  const doc = params.get('doc');
  const target = params.get('target');
  if (ws) out.ws = ws;
  if (doc) out.doc = doc;
  if (target === 'browser' || target === 'obsidian' || target === 'both') out.target = target;
  return Object.keys(out).length ? out : null;
}

function hashFor(active: ActiveDoc): string {
  return '#' + new URLSearchParams({ ws: active.ws, doc: active.doc, target: active.target }).toString();
}

async function apiFetch<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      Authorization: `Bearer ${token}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const message = data?.error?.message ?? `Request failed (HTTP ${res.status})`;
    const err = new Error(message) as Error & { status?: number; code?: string };
    err.status = res.status;
    err.code = data?.error?.code;
    throw err;
  }
  return data as T;
}

function fingerprint(scene: WireScene): string {
  const els = scene.elements ?? [];
  let sig = '';
  for (const el of els) sig += `${el.id}:${el.versionNonce ?? 0}:${el.version ?? 0}:${el.isDeleted ? 1 : 0};`;
  sig += `#${scene.appState?.viewBackgroundColor ?? ''}#${Object.keys(scene.files ?? {}).sort().join(',')}`;
  return sig;
}

function sanitizeWireScene(scene: WireScene): WireScene {
  return {
    elements: Array.isArray(scene.elements) ? scene.elements : [],
    appState: {
      viewBackgroundColor: scene.appState?.viewBackgroundColor ?? '#ffffff',
      theme: 'light',
      gridSize: scene.appState?.gridSize ?? null,
      gridModeEnabled: !!scene.appState?.gridModeEnabled,
    },
    files: scene.files ?? {},
  };
}

const INITIAL_DATA = {
  elements: [],
  appState: { viewBackgroundColor: '#ffffff', theme: 'light' as const },
  files: {},
};

export function App(): React.ReactElement {
  const [phase, setPhase] = useState<Phase>(() => (readStoredToken() ? 'verifying' : 'login'));
  const [token, setToken] = useState<string>(() => readStoredToken());
  const [me, setMe] = useState<Me | null>(null);
  const [workspaces, setWorkspaces] = useState<WsInfo[]>([]);
  const [docs, setDocs] = useState<DocInfo[]>([]);
  const [active, setActive] = useState<ActiveDoc | null>(null);
  const [loginError, setLoginError] = useState<string>('');
  const [tokenInput, setTokenInput] = useState('');
  const [remember, setRemember] = useState(false);
  const [wsChoice, setWsChoice] = useState('default');
  const [docChoice, setDocChoice] = useState('');
  const [docInput, setDocInput] = useState('diagram');
  const [targetChoice, setTargetChoice] = useState<Target>('browser');
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState('idle');
  const [rev, setRev] = useState(0);
  const [etag, setEtag] = useState('');
  const [write, setWrite] = useState(true);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [blocked, setBlocked] = useState<{ holder: string; until: number } | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [localDirty, setLocalDirty] = useState(false);
  const [leaseHolder, setLeaseHolder] = useState<string | null>(null);

  const tokenRef = useRef(token);
  tokenRef.current = token;
  const apiRef = useRef<any>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const clientIdRef = useRef<string>('');
  const revRef = useRef(0);
  const etagRef = useRef('');
  const writeRef = useRef(true);
  const activeRef = useRef<ActiveDoc | null>(null);
  const inFlightRef = useRef(false);
  const pendingLocalRef = useRef(false);
  const localDirtyRef = useRef(false);
  const conflictRef = useRef<Conflict | null>(null);
  const blockedRef = useRef<{ holder: string; until: number } | null>(null);
  const leaseHolderRef = useRef<string | null>(null);
  const seqRef = useRef(0);
  const lastKnownFpRef = useRef<string>('');
  const lastSelectionRef = useRef<string>('');
  const loadedRef = useRef(false);
  const firstLoadRef = useRef(true);
  const applyingRemoteRef = useRef(false);
  const debounceRef = useRef<number | undefined>(undefined);
  const lastActivityRef = useRef(0);
  const reconnectRef = useRef<{ attempt: number; timer?: number }>({ attempt: 0 });

  const updateConflict = useCallback((c: Conflict | null) => {
    conflictRef.current = c;
    setConflict(c);
  }, []);
  const updateBlocked = useCallback((b: { holder: string; until: number } | null) => {
    blockedRef.current = b;
    setBlocked(b);
  }, []);
  const setLeaseState = useCallback((holder: string | null) => {
    leaseHolderRef.current = holder;
    setLeaseHolder(holder);
  }, []);
  const updateRev = useCallback((r: number, e: string) => {
    revRef.current = r;
    etagRef.current = e;
    setRev(r);
    setEtag(e);
  }, []);

  const currentScene = useCallback((): WireScene => {
    const api = apiRef.current;
    if (!api) return { elements: [], appState: { viewBackgroundColor: '#ffffff', theme: 'light' }, files: {} };
    const elements = api.getSceneElements().filter((e: ExcalElement) => !e.isDeleted);
    const appState = api.getAppState();
    const files = api.getFiles?.() ?? {};
    return sanitizeWireScene({
      elements,
      appState: {
        viewBackgroundColor: appState.viewBackgroundColor ?? '#ffffff',
        theme: 'light',
        gridSize: appState.gridSize ?? null,
        gridModeEnabled: !!appState.gridModeEnabled,
      },
      files,
    });
  }, []);

  const resetSessionState = useCallback(() => {
    revRef.current = 0;
    etagRef.current = '';
    setRev(0);
    setEtag('');
    inFlightRef.current = false;
    pendingLocalRef.current = false;
    localDirtyRef.current = false;
    setLocalDirty(false);
    updateConflict(null);
    updateBlocked(null);
    setLeaseState(null);
    setErrorMsg('');
    loadedRef.current = false;
    firstLoadRef.current = true;
    lastKnownFpRef.current = '';
    lastSelectionRef.current = '';
    seqRef.current = 0;
  }, [updateBlocked, updateConflict, setLeaseState]);

  const applyRemoteScene = useCallback((scene: WireScene, opts: { fit?: boolean } = {}) => {
    const api = apiRef.current;
    const safe = sanitizeWireScene(scene);
    applyingRemoteRef.current = true;
    if (api) {
      api.updateScene({
        elements: safe.elements,
        appState: {
          viewBackgroundColor: safe.appState?.viewBackgroundColor ?? '#ffffff',
          theme: 'light',
          gridSize: safe.appState?.gridSize ?? null,
          gridModeEnabled: !!safe.appState?.gridModeEnabled,
        },
        files: safe.files ?? {},
      });
    }
    lastKnownFpRef.current = fingerprint(safe);
    window.setTimeout(() => {
      applyingRemoteRef.current = false;
      const cur = currentScene();
      lastKnownFpRef.current = fingerprint(cur);
      if (opts.fit || firstLoadRef.current) {
        firstLoadRef.current = false;
        try {
          api?.scrollToContent?.(cur.elements, { fitToContent: true });
        } catch {
          /* ignore */
        }
      }
    }, 80);
  }, [currentScene]);

  // ------------------------------------------------------------------ send helpers

  const sendRaw = useCallback((msg: ClientMessage): boolean => {
    const sock = socketRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN) return false;
    try {
      sock.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }, []);

  const pushLocal = useCallback(() => {
    if (!activeRef.current || !writeRef.current) return;
    if (conflictRef.current) return;
    const sock = socketRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN) {
      pendingLocalRef.current = true;
      return;
    }
    if (inFlightRef.current) {
      pendingLocalRef.current = true;
      return;
    }
    if (blockedRef.current && leaseHolderRef.current !== clientIdRef.current) {
      pendingLocalRef.current = true;
      return;
    }
    const scene = currentScene();
    const fp = fingerprint(scene);
    if (fp === lastKnownFpRef.current && !localDirtyRef.current) return;
    const seq = ++seqRef.current;
    inFlightRef.current = true;
    pendingLocalRef.current = false;
    localDirtyRef.current = true;
    setLocalDirty(true);
    lastKnownFpRef.current = fp;
    // Acquire/renew the writer lease, then send the revision-guarded update.
    sendRaw({ type: 'lease', ttlMs: 30_000 });
    const ok = sendRaw({ type: 'update', seq, baseRev: revRef.current, scene });
    if (!ok) {
      inFlightRef.current = false;
      pendingLocalRef.current = true;
    }
  }, [currentScene, sendRaw]);

  const scheduleSync = useCallback(() => {
    lastActivityRef.current = Date.now();
    if (!activeRef.current || !writeRef.current) return;
    if (conflictRef.current) {
      localDirtyRef.current = true;
      setLocalDirty(true);
      return;
    }
    if (inFlightRef.current) {
      pendingLocalRef.current = true;
      return;
    }
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = undefined;
      const scene = currentScene();
      const fp = fingerprint(scene);
      if (fp === lastKnownFpRef.current) return;
      if (blockedRef.current && leaseHolderRef.current !== clientIdRef.current) {
        localDirtyRef.current = true;
        setLocalDirty(true);
        pendingLocalRef.current = true;
        return;
      }
      pushLocal();
    }, 350);
  }, [currentScene, pushLocal]);

  // ------------------------------------------------------------------ websocket

  const connect = useCallback(
    (a: ActiveDoc) => {
      const tok = tokenRef.current;
      if (!tok) return;
      let disposed = false;
      setStatus((prev) => (prev === 'reconnecting' ? prev : 'connecting'));

      const open = async () => {
        if (disposed) return;
        try {
          const ticketRes = await apiFetch<{ ticket: string }>('/api/ws-ticket', tok, { method: 'POST' });
          if (disposed) return;
          const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
          const url = `${proto}//${window.location.host}/ws?ticket=${encodeURIComponent(ticketRes.ticket)}`;
          const sock = new WebSocket(url);
          socketRef.current = sock;

          sock.onopen = () => {
            if (disposed) return;
            reconnectRef.current.attempt = 0;
            lastSelectionRef.current = '';
            setConnected(true);
            setStatus('live');
            sendRaw({ type: 'hello', v: 1, role: 'browser', ws: a.ws, doc: a.doc, target: a.target });
          };

          sock.onmessage = (ev) => {
            if (disposed) return;
            if (typeof ev.data !== 'string') return;
            const msg: ServerMessage | null = parseServerMessage(ev.data);
            if (!msg) return;
            handleServerMessage(msg);
          };

          sock.onclose = () => {
            if (disposed) return;
            setConnected(false);
            setStatus('reconnecting');
            setLeaseState(null);
            inFlightRef.current = false;
            scheduleReconnect();
          };
          sock.onerror = () => {
            try {
              sock.close();
            } catch {
              /* ignore */
            }
          };
        } catch (err) {
          if (disposed) return;
          const status = (err as { status?: number }).status;
          if (status === 401 || status === 403) {
            setErrorMsg('Session expired or token rejected. Reload the page and sign in again.');
            setPhase('login');
            return;
          }
          setStatus('reconnecting');
          scheduleReconnect();
        }
      };

      const scheduleReconnect = () => {
        if (disposed) return;
        if (reconnectRef.current.timer) window.clearTimeout(reconnectRef.current.timer);
        const attempt = ++reconnectRef.current.attempt;
        const delay = Math.min(10_000, 500 * Math.pow(2, Math.min(attempt, 5)));
        reconnectRef.current.timer = window.setTimeout(() => {
          reconnectRef.current.timer = undefined;
          if (disposed) return;
          setStatus('reconnecting');
          void open();
        }, delay);
      };

      const handleServerMessage = (msg: ServerMessage) => {
        switch (msg.type) {
          case 'hello-ok': {
            clientIdRef.current = msg.clientId;
            writeRef.current = msg.write;
            setWrite(msg.write);
            setStatus('live');
            break;
          }
          case 'state': {
            const unchanged = loadedRef.current && msg.rev === revRef.current && msg.etag === etagRef.current;
            const hasUnsent = inFlightRef.current || pendingLocalRef.current || localDirtyRef.current;
            if (msg.echo) {
              // Our own committed update; ack carries the canonical revision.
              updateRev(msg.rev, msg.etag);
              if (msg.reason === 'subscribe') applyRemoteScene(msg.scene, { fit: firstLoadRef.current });
              break;
            }
            if (msg.reason === 'subscribe') {
              if (hasUnsent && loadedRef.current) {
                updateConflict({ rev: msg.rev, etag: msg.etag, scene: msg.scene, reason: 'reconnected' });
                break;
              }
              updateRev(msg.rev, msg.etag);
              loadedRef.current = true;
              updateConflict(null);
              applyRemoteScene(msg.scene, { fit: firstLoadRef.current });
              break;
            }
            if (hasUnsent || conflictRef.current) {
              if (unchanged && conflictRef.current) break;
              // Never overwrite local edits silently: keep the local canvas and
              // surface the incoming revision for an explicit decision.
              inFlightRef.current = false;
              const c: Conflict = { rev: msg.rev, etag: msg.etag, scene: msg.scene, reason: msg.reason ?? 'remote' };
              updateConflict(c);
              if (localDirtyRef.current || pendingLocalRef.current) setLocalDirty(true);
              break;
            }
            if (unchanged) break;
            updateRev(msg.rev, msg.etag);
            loadedRef.current = true;
            applyRemoteScene(msg.scene);
            break;
          }
          case 'ack': {
            if (msg.seq !== seqRef.current) break;
            inFlightRef.current = false;
            updateRev(msg.rev, msg.etag);
            loadedRef.current = true;
            if (conflictRef.current) break;
            if (pendingLocalRef.current) {
              pendingLocalRef.current = false;
              window.setTimeout(() => {
                if (!disposed) pushLocal();
              }, 50);
            } else {
              const cur = currentScene();
              const fp = fingerprint(cur);
              if (fp !== lastKnownFpRef.current) {
                window.setTimeout(() => {
                  if (!disposed) scheduleSync();
                }, 50);
              } else {
                localDirtyRef.current = false;
                setLocalDirty(false);
              }
            }
            break;
          }
          case 'conflict': {
            inFlightRef.current = false;
            pendingLocalRef.current = false;
            localDirtyRef.current = true;
            setLocalDirty(true);
            updateConflict({
              rev: msg.rev,
              etag: msg.etag,
              scene: msg.scene,
              reason: msg.baseRev < msg.rev ? 'revision-mismatch' : 'remote-change',
            });
            break;
          }
          case 'busy': {
            inFlightRef.current = false;
            pendingLocalRef.current = true;
            localDirtyRef.current = true;
            setLocalDirty(true);
            updateBlocked({ holder: msg.holder, until: msg.until });
            break;
          }
          case 'lease': {
            setLeaseState(msg.holder);
            if (msg.holder && msg.holder !== clientIdRef.current) {
              updateBlocked({ holder: msg.holder, until: msg.until ?? Date.now() + 30_000 });
            } else {
              updateBlocked(null);
              if (msg.holder === clientIdRef.current && pendingLocalRef.current) {
                pendingLocalRef.current = false;
                window.setTimeout(() => {
                  if (!disposed) pushLocal();
                }, 30);
              }
            }
            break;
          }
          case 'error': {
            if (msg.code === 'forbidden') {
              updateBlocked({ holder: 'another writer', until: 0 });
            }
            setErrorMsg(msg.message);
            inFlightRef.current = false;
            break;
          }
          case 'viewport': {
            const api = apiRef.current;
            const view = msg.view ?? {};
            let ok = false;
            let error: string | undefined;
            try {
              if (!api) throw new Error('canvas-not-ready');
              let handled = false;
              const hasIds = Array.isArray(view.ids) && view.ids.length > 0;
              if (hasIds) {
                const want = new Set(view.ids!);
                const elements = currentScene().elements.filter((el) => want.has(el.id));
                if (elements.length === 0) {
                  error = 'ids-not-found';
                } else {
                  const selectedElementIds: Record<string, boolean> = {};
                  for (const el of elements) selectedElementIds[el.id] = true;
                  api.updateScene?.({ appState: { selectedElementIds } });
                  api.scrollToContent?.(elements, { fitToContent: true });
                  ok = true;
                  handled = true;
                }
              }
              if (view.fit === true && !handled && !error) {
                const cur = currentScene();
                api.scrollToContent?.(cur.elements, { fitToContent: true });
                ok = true;
                handled = true;
              }
              const appStatePatch: Record<string, unknown> = {};
              if (typeof view.scrollX === 'number') appStatePatch.scrollX = view.scrollX;
              if (typeof view.scrollY === 'number') appStatePatch.scrollY = view.scrollY;
              if (typeof view.zoom === 'number') {
                const st = typeof api.getAppState === 'function' ? api.getAppState() : undefined;
                const oldZoom = st?.zoom?.value ?? 1;
                if (appStatePatch.scrollX === undefined && appStatePatch.scrollY === undefined && st && st.width && st.height) {
                  const wx = (st.scrollX ?? 0) + st.width / (2 * (oldZoom || 1));
                  const wy = (st.scrollY ?? 0) + st.height / (2 * (oldZoom || 1));
                  appStatePatch.scrollX = wx - st.width / (2 * view.zoom);
                  appStatePatch.scrollY = wy - st.height / (2 * view.zoom);
                }
                appStatePatch.zoom = { value: view.zoom };
              }
              if (Object.keys(appStatePatch).length > 0) {
                api.updateScene?.({ appState: appStatePatch });
                ok = true;
                handled = true;
              }
              if (!handled && !error) ok = true;
            } catch (err) {
              error = err instanceof Error ? err.message.slice(0, 200) : String(err);
              ok = false;
            }
            sendRaw({ type: 'viewport-result', reqId: msg.reqId, ok, ...(error ? { error } : {}) });
            break;
          }
          case 'pong':
            break;
          default:
            break;
        }
      };

      // Start.
      void open();

      // Keep the writer lease alive while the user is active, release when idle.
      const leaseTimer = window.setInterval(() => {
        const sock = socketRef.current;
        if (!sock || sock.readyState !== WebSocket.OPEN) return;
        const meId = clientIdRef.current;
        if (!meId) return;
        if (leaseHolderRef.current === meId) {
          if (Date.now() - lastActivityRef.current < 20_000) sendRaw({ type: 'lease', ttlMs: 30_000 });
          else if (!inFlightRef.current && !localDirtyRef.current) {
            sendRaw({ type: 'release' });
          }
        }
      }, 8_000);

      // Report selection changes to the daemon so `scene detail:"selection"` works.
      const selectionTimer = window.setInterval(() => {
        const sock = socketRef.current;
        if (!sock || sock.readyState !== WebSocket.OPEN) return;
        const api = apiRef.current;
        if (!api || typeof api.getAppState !== 'function') return;
        try {
          const st = api.getAppState();
          const selected = st?.selectedElementIds ?? {};
          const ids = Object.keys(selected).filter((id) => selected[id]).sort();
          const sig = ids.join(',');
          if (sig !== lastSelectionRef.current) {
            lastSelectionRef.current = sig;
            sendRaw({ type: 'selection', ids });
          }
        } catch {
          /* ignore transient Excalidraw state */
        }
      }, 500);

      return () => {
        disposed = true;
        if (reconnectRef.current.timer) {
          window.clearTimeout(reconnectRef.current.timer);
          reconnectRef.current.timer = undefined;
        }
        window.clearInterval(leaseTimer);
        window.clearInterval(selectionTimer);
        const sock = socketRef.current;
        socketRef.current = null;
        if (sock) {
          try {
            if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: 'release' } satisfies ClientMessage));
            sock.close(1000, 'document switched');
          } catch {
            /* ignore */
          }
        }
        setConnected(false);
      };
    },
    [applyRemoteScene, currentScene, pushLocal, scheduleSync, sendRaw, setLeaseState, updateBlocked, updateConflict, updateRev],
  );

  // Reconnect / mount socket whenever the active doc changes.
  useEffect(() => {
    if (phase !== 'ready' || !active) {
      activeRef.current = null;
      return;
    }
    activeRef.current = active;
    resetSessionState();
    // Reset the canvas to an empty scene before loading the new document.
    applyingRemoteRef.current = true;
    try {
      apiRef.current?.updateScene({ elements: [], appState: { viewBackgroundColor: '#ffffff', theme: 'light' }, files: {} });
    } catch {
      /* ignore */
    }
    window.setTimeout(() => {
      applyingRemoteRef.current = false;
    }, 60);
    const cleanup = connect(active);
    return () => {
      if (typeof cleanup === 'function') cleanup();
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
    };
  }, [phase, active, connect, resetSessionState]);

  // ------------------------------------------------------------------ auth

  const loadWorkspaces = useCallback(async (tok: string, info: Me): Promise<WsInfo[]> => {
    const res = await apiFetch<{ workspaces: WsInfo[] }>('/api/workspaces', tok);
    const list = res.workspaces ?? [];
    setWorkspaces(list);
    const allowed = (info.workspaces === '*' ? list : list.filter((w) => (info.workspaces as string[]).includes(w.alias)));
    return allowed.length ? allowed : list;
  }, []);

  const loadDocs = useCallback(async (tok: string, ws: string): Promise<DocInfo[]> => {
    try {
      const res = await apiFetch<{ docs: DocInfo[] }>(`/api/docs?ws=${encodeURIComponent(ws)}`, tok);
      const list = Array.isArray(res.docs) ? res.docs : [];
      setDocs(list);
      return list;
    } catch {
      setDocs([]);
      return [];
    }
  }, []);

  const openDoc = useCallback(
    (a: ActiveDoc) => {
      const doc = a.doc.trim();
      if (!doc) return;
      const normalized: ActiveDoc = { ws: a.ws, doc, target: a.target };
      try {
        window.history.replaceState(null, '', hashFor(normalized));
      } catch {
        /* ignore */
      }
      try {
        localStorage.setItem(STORAGE_LAST, JSON.stringify(normalized));
      } catch {
        /* ignore */
      }
      setWsChoice(normalized.ws);
      setDocInput(normalized.doc);
      setDocChoice(normalized.doc);
      setTargetChoice(normalized.target);
      resetSessionState();
      setActive((prev) =>
        prev && prev.ws === normalized.ws && prev.doc === normalized.doc && prev.target === normalized.target ? { ...normalized } : normalized,
      );
    },
    [resetSessionState],
  );

  const finishLogin = useCallback(
    async (tok: string) => {
      setPhase('verifying');
      setLoginError('');
      try {
        const info = await apiFetch<Me>('/api/me', tok);
        tokenRef.current = tok;
        setToken(tok);
        setMe(info);
        const list = await loadWorkspaces(tok, info);
        const hash = parseHash();
        let last: Partial<ActiveDoc> | null = null;
        try {
          last = JSON.parse(localStorage.getItem(STORAGE_LAST) ?? 'null');
        } catch {
          last = null;
        }
        const ws = hash?.ws ?? last?.ws ?? list[0]?.alias ?? 'default';
        const target = hash?.target ?? last?.target ?? 'browser';
        setWsChoice(ws);
        setTargetChoice(target);
        await loadDocs(tok, ws);
        setPhase('ready');
        const doc = hash?.doc ?? last?.doc;
        if (doc) {
          openDoc({ ws, doc, target });
        }
      } catch (err) {
        const e = err as { status?: number; message?: string };
        setLoginError(e.status === 401 ? 'Token was rejected. Check it and try again.' : (e.message ?? 'Could not reach the server.'));
        storeToken('', false);
        setToken('');
        setPhase('login');
      }
    },
    [loadDocs, loadWorkspaces, openDoc],
  );

  useEffect(() => {
    const stored = readStoredToken();
    if (stored) void finishLogin(stored);
  }, []);

  const submitToken = (e: React.FormEvent) => {
    e.preventDefault();
    const tok = tokenInput.trim();
    if (!tok) return;
    storeToken(tok, remember);
    void finishLogin(tok);
  };

  const logout = () => {
    storeToken('', false);
    setToken('');
    setMe(null);
    setActive(null);
    setPhase('login');
    setTokenInput('');
    try {
      window.history.replaceState(null, '', window.location.pathname);
    } catch {
      /* ignore */
    }
  };

  // ------------------------------------------------------------------ Excalidraw hooks

  const onExcalidrawAPI = useCallback((api: any) => {
    apiRef.current = api;
  }, []);

  const onChange = useCallback(
    (elements: readonly any[], _appState: any, files: any) => {
      if (applyingRemoteRef.current) return;
      if (!activeRef.current) return;
      if (!writeRef.current) {
        lastActivityRef.current = Date.now();
        return;
      }
      // Cheap change detection: compare element version fingerprint with what we know.
      const scene: WireScene = {
        elements: elements as ExcalElement[],
        appState: {
          viewBackgroundColor: _appState?.viewBackgroundColor ?? '#ffffff',
          theme: 'light',
          gridSize: _appState?.gridSize ?? null,
          gridModeEnabled: !!_appState?.gridModeEnabled,
        },
        files: files ?? {},
      };
      const fp = fingerprint(scene);
      lastActivityRef.current = Date.now();
      if (fp === lastKnownFpRef.current) {
        // Only selection/viewport changed — nothing to sync.
        return;
      }
      scheduleSync();
    },
    [scheduleSync],
  );

  // ------------------------------------------------------------------ conflict actions

  const loadRemote = () => {
    const c = conflictRef.current;
    if (!c) return;
    updateRev(c.rev, c.etag);
    loadedRef.current = true;
    inFlightRef.current = false;
    pendingLocalRef.current = false;
    localDirtyRef.current = false;
    setLocalDirty(false);
    updateConflict(null);
    applyRemoteScene(c.scene, { fit: false });
  };

  const forceMine = () => {
    const c = conflictRef.current;
    if (!c) return;
    const sock = socketRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN) return;
    const scene = currentScene();
    const seq = ++seqRef.current;
    inFlightRef.current = true;
    pendingLocalRef.current = false;
    lastKnownFpRef.current = fingerprint(scene);
    updateConflict(null);
    sendRaw({ type: 'lease', ttlMs: 30_000 });
    const ok = sendRaw({ type: 'update', seq, baseRev: c.rev, scene, force: true });
    if (!ok) {
      inFlightRef.current = false;
      setErrorMsg('Connection is not ready; try again.');
    }
  };

  const retrySave = () => {
    if (!activeRef.current) return;
    const sock = socketRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN) return;
    updateBlocked(null);
    sendRaw({ type: 'lease', ttlMs: 30_000 });
    if (conflictRef.current) {
      // Ask for the latest revision state; server will reply with conflict info.
      sendRaw({ type: 'sync' });
    } else {
      pushLocal();
    }
  };

  // ------------------------------------------------------------------ workspace bar actions

  const selectWorkspace = async (ws: string) => {
    setWsChoice(ws);
    if (token) await loadDocs(token, ws);
    setDocChoice('');
  };

  const openFromBar = (e: React.FormEvent) => {
    e.preventDefault();
    const doc = (docChoice || docInput).trim();
    if (!doc) return;
    openDoc({ ws: wsChoice, doc, target: targetChoice });
  };

  // ------------------------------------------------------------------ render

  const viewMode = !write;
  const conflictOpen = !!conflict;
  const statusLabel = !active
    ? 'no document'
    : connected
      ? localDirty
        ? 'unsaved local changes'
        : leaseHolder === clientIdRef.current && clientIdRef.current
          ? 'live · editing'
          : 'live'
      : status === 'reconnecting'
        ? 'reconnecting…'
        : 'connecting…';

  const loginView = (
    <div className="login-page">
      <form className="login-card" onSubmit={submitToken}>
        <div className="brand-mark">EX</div>
        <h1>Excalidraw MCP</h1>
        <p className="muted">Enter a bearer token created with <code>excalidraw-mcp token create</code> (read or write scope).</p>
        <input
          className="token-input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="exm_xxxxxxxx_…"
          value={tokenInput}
          onChange={(e) => setTokenInput(e.target.value)}
          autoFocus
        />
        <label className="remember">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Remember on this device
        </label>
        {loginError ? <div className="login-error">{loginError}</div> : null}
        <button className="primary" type="submit" disabled={!tokenInput.trim()}>
          {phase === 'verifying' ? 'Connecting…' : 'Connect'}
        </button>
        <p className="hint">Tokens are stored only in this browser (session by default). The server never sends tokens to third parties.</p>
      </form>
    </div>
  );

  if (phase !== 'ready' && phase !== 'verifying') {
    return loginView;
  }
  if (phase === 'verifying' && !me) {
    return (
      <div className="login-page">
        <div className="login-card">
          <div className="brand-mark">EX</div>
          <h1>Excalidraw MCP</h1>
          <p className="muted">Restoring your session…</p>
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark small">EX</span>
          <span className="brand-name">Excalidraw MCP</span>
        </div>
        <form className="picker" onSubmit={openFromBar}>
          <select value={wsChoice} onChange={(e) => void selectWorkspace(e.target.value)} title="Workspace">
            {workspaces.length === 0 ? <option value={wsChoice}>{wsChoice}</option> : null}
            {workspaces.map((w) => (
              <option key={w.alias} value={w.alias}>
                {w.alias}
                {w.readOnly ? ' (read-only)' : ''}
              </option>
            ))}
          </select>
          <select
            value={docChoice}
            onChange={(e) => {
              const v = e.target.value;
              setDocChoice(v);
              if (v) setDocInput(v);
              else setDocInput('');
              const picked = docs.find((d) => d.doc === v);
              if (picked) {
                if (picked.note && !picked.json && targetChoice === 'browser') setTargetChoice('obsidian');
                else if (picked.json && !picked.note && targetChoice === 'obsidian') setTargetChoice('browser');
              }
            }}
            title="Existing documents"
          >
            <option value="">{docs.length ? 'New document…' : 'No saved documents yet'}</option>
            {docs.map((d) => (
              <option key={d.doc} value={d.doc}>
                {d.doc}
                {d.note && !d.json ? ' (.md)' : ''}
              </option>
            ))}
          </select>
          <input
            className="doc-input"
            value={docChoice ? docChoice : docInput}
            onChange={(e) => {
              setDocChoice('');
              setDocInput(e.target.value);
            }}
            placeholder="doc name"
            spellCheck={false}
            title="Document name (letters, digits, - _ / allowed)"
          />
          <select value={targetChoice} onChange={(e) => setTargetChoice(e.target.value as Target)} title="Sync target">
            <option value="browser">browser (.excalidraw)</option>
            <option value="obsidian">obsidian (.excalidraw.md)</option>
            <option value="both">both (.excalidraw.md + mirror)</option>
          </select>
          <button className="primary" type="submit">
            Open
          </button>
        </form>
        <div className="topbar-right">
          <span className={`status-pill ${connected ? 'live' : active ? 'reconnecting' : ''}`} title={`rev ${rev} ${etag}`}>
            <span className="dot" />
            {statusLabel}
          </span>
          {active ? <span className="rev-badge">rev {rev}</span> : null}
          {active && leaseHolder && leaseHolder !== clientIdRef.current ? <span className="lease-badge">writer: {leaseHolder}</span> : null}
          <span className="user" title={me ? `${me.name} (${me.scopes.join(', ')})` : ''}>
            {me?.name}
          </span>
          <button className="ghost" type="button" onClick={logout} title="Forget token and sign out">
            Sign out
          </button>
        </div>
      </header>

      {conflictOpen && conflict ? (
        <div className="banner conflict" role="alert">
          <div className="banner-text">
            <strong>Remote revision {conflict.rev} is newer.</strong> Your local edits have not been overwritten or sent
            {conflict.reason === 'reconnected' ? ' (reconnected while unsaved changes existed)' : ''}. Choose how to resolve:
          </div>
          <div className="banner-actions">
            <button type="button" onClick={loadRemote}>
              Load remote (discard local)
            </button>
            <button type="button" className="danger" onClick={forceMine}>
              Overwrite remote with mine
            </button>
          </div>
        </div>
      ) : null}
      {blocked ? (
        <div className="banner busy" role="status">
          <div className="banner-text">
            <strong>{blocked.holder === 'another writer' ? 'Read-only' : `Another window is editing (${blocked.holder})`}.</strong>{' '}
            Local edits are held locally and not sent until the writer lease is free.
          </div>
          <div className="banner-actions">
            <button type="button" onClick={retrySave}>
              Retry save
            </button>
          </div>
        </div>
      ) : null}
      {errorMsg ? (
        <div className="banner error" role="alert">
          <div className="banner-text">{errorMsg}</div>
          <div className="banner-actions">
            <button type="button" onClick={() => setErrorMsg('')}>
              Dismiss
            </button>
          </div>
        </div>
      ) : null}
      {!write && active ? <div className="banner info">Read-only token: the canvas is in view mode and edits are disabled.</div> : null}
      {active && active.target !== 'browser' && write ? (
        <div className="banner info">
          Target <code>{active.target}</code>: this canvas edits the <code>.excalidraw.md</code> note (and mirror when <code>both</code>). Obsidian edits can arrive as live updates too.
        </div>
      ) : null}

      <main className="canvas-wrap">
        <Excalidraw
          excalidrawAPI={onExcalidrawAPI}
          initialData={INITIAL_DATA}
          onChange={onChange}
          theme="light"
          viewModeEnabled={viewMode}
          name={active?.doc ?? 'Excalidraw MCP'}
        />
        {!active ? (
          <div className="canvas-placeholder">
            <div className="placeholder-card">
              <h2>Open a document</h2>
              <p className="muted">
                Pick a workspace and a saved document above, or type a new name and press <strong>Open</strong>.
              </p>
              <p className="hint">
                Diagrams created by the MCP <code>diagram</code> tool with <code>target: "browser"</code> appear in the document list
                and update live here.
              </p>
            </div>
          </div>
        ) : null}
        {active && !connected && status === 'connecting' ? (
          <div className="canvas-overlay">
            <div className="overlay-card">Connecting to <code>{active.doc}</code>…</div>
          </div>
        ) : null}
      </main>
    </div>
  );
}
