// Shared integration-test helpers: temp servers on ephemeral loopback ports,
// MCP JSON-RPC clients, and a small WebSocket test client.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {
  defaultConfig,
  startApp,
  createLogger,
  type RunningApp,
  type ServerConfig,
  type App,
} from '../packages/daemon/src/index.ts';

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface TempDir {
  dir: string;
  cleanup: () => Promise<void>;
}

export async function makeTempDir(prefix = 'excalidraw-mcp-test-'): Promise<TempDir> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: async () => {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

export const silentLogger = createLogger({ silent: true });

export interface TestServerOptions {
  dir?: string;
  port?: number;
  tls?: { cert: string; key: string };
  allowHttp?: boolean;
  host?: string;
  configure?: (cfg: ServerConfig) => void;
  workspaces?: Array<{
    alias: string;
    root?: string;
    readOnly?: boolean;
    quotaBytes?: number;
    maxDocs?: number;
  }>;
}

export interface TestServer {
  app: RunningApp;
  origin: string;
  wsOrigin: string;
  dir: string;
  drawings: string;
  cleanup: () => Promise<void>;
  createToken: (input?: { name?: string; scopes?: string[]; workspaces?: string[] | '*' }) => Promise<string>;
}

export async function startTestServer(opts: TestServerOptions = {}): Promise<TestServer> {
  const tmp = await makeTempDir();
  const dir = opts.dir ?? tmp.dir;
  const drawings = path.join(dir, 'drawings');
  await fsp.mkdir(drawings, { recursive: true });
  const cfg = defaultConfig();
  cfg.host = opts.host ?? '127.0.0.1';
  cfg.port = opts.port ?? 0;
  cfg.allowHttp = opts.allowHttp ?? true;
  cfg.dataDir = path.join(dir, 'data');
  cfg.logLevel = 'error';
  if (opts.tls) cfg.tls = opts.tls;
  cfg.workspaces = {};
  const spaces = opts.workspaces ?? [{ alias: 'default', root: drawings }];
  for (const w of spaces) {
    const root = w.root ?? (w.alias === 'default' ? drawings : path.join(dir, `ws-${w.alias}`));
    await fsp.mkdir(root, { recursive: true });
    cfg.workspaces[w.alias] = {
      root,
      readOnly: w.readOnly ?? false,
      quotaBytes: w.quotaBytes ?? 50 * 1024 * 1024,
      maxDocs: w.maxDocs ?? 1000,
    };
  }
  cfg.presetsDirs = [path.join(dir, 'presets')];
  await fsp.mkdir(cfg.presetsDirs[0]!, { recursive: true });
  opts.configure?.(cfg);
  const app = await startApp(cfg, { log: silentLogger });
  const origin = app.origin;
  const wsOrigin = origin.replace(/^http/, 'ws');
  const createToken: TestServer['createToken'] = async (input = {}) => {
    const res = await app.tokens.create({
      name: input.name ?? 'test',
      scopes: input.scopes ?? ['read', 'write'],
      workspaces: input.workspaces ?? '*',
    });
    return res.token;
  };
  return {
    app,
    origin,
    wsOrigin,
    dir,
    drawings,
    createToken,
    cleanup: async () => {
      await app.close().catch(() => undefined);
      if (!opts.dir) await tmp.cleanup();
    },
  };
}

// ------------------------------------------------------------------ MCP client

export interface McpClient {
  sessionId: string | undefined;
  token: string;
  origin: string;
  headers: (extra?: Record<string, string>) => Record<string, string>;
  post: (body: unknown, extra?: Record<string, string>) => Promise<Response>;
  initialize: (params?: Record<string, unknown>) => Promise<any>;
  listTools: () => Promise<any>;
  callTool: (name: string, args: Record<string, unknown>) => Promise<{ raw: any; payload: any; isError: boolean; response: any }>;
  notify: (method: string, params?: unknown) => Promise<Response>;
}

export function createMcpClient(appOrOrigin: App | string, token: string): McpClient {
  const origin = typeof appOrOrigin === 'string' ? appOrOrigin : appOrOrigin.getOrigin();
  let sessionId: string | undefined;
  let nextId = 1;
  const headers = (extra: Record<string, string> = {}) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    ...extra,
  });
  const post = async (body: unknown, extra: Record<string, string> = {}) => {
    const res = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: headers(extra),
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    return res;
  };
  const parseResponse = async (res: Response) => {
    const text = await res.text();
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('text/event-stream')) {
      const line = text.split('\n').find((l) => l.startsWith('data: '));
      return line ? JSON.parse(line.slice(6)) : null;
    }
    return text ? JSON.parse(text) : null;
  };
  const client: McpClient = {
    get sessionId() {
      return sessionId;
    },
    set sessionId(v: string | undefined) {
      sessionId = v;
    },
    token,
    origin,
    headers,
    post,
    async initialize(params: Record<string, unknown> = {}) {
      const res = await post({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
          ...params,
        },
      });
      return { status: res.status, body: await parseResponse(res), sessionId: res.headers.get('mcp-session-id') };
    },
    async listTools() {
      const res = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: {} });
      return { status: res.status, body: await parseResponse(res) };
    },
    async callTool(name: string, args: Record<string, unknown>) {
      const res = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });
      const response = await parseResponse(res);
      const text = response?.result?.content?.[0]?.text;
      let payload: any = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = null;
      }
      return { raw: text, payload, isError: !!response?.result?.isError, response };
    },
    async notify(method: string, params?: unknown) {
      return post({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
    },
  };
  return client;
}

// ------------------------------------------------------------------ WS client

export interface WsTestClient {
  ws: WebSocket;
  messages: any[];
  send: (msg: unknown) => void;
  next: (type: string | ((m: any) => boolean), timeoutMs?: number) => Promise<any>;
  waitFor: (type: string | ((m: any) => boolean), timeoutMs?: number) => Promise<any>;
  close: () => Promise<void>;
  closed: Promise<{ code: number; reason: string }>;
}

export function openWs(url: string, opts: { headers?: Record<string, string> } = {}): Promise<WsTestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: opts.headers ?? {} });
    const messages: any[] = [];
    const allWaiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void; reject: (e: Error) => void; type: string; timer: NodeJS.Timeout }> = [];
    const consumed = new Set<number>();
    let opened = false;

    const dispatch = () => {
      for (const w of [...allWaiters]) {
        const idx = messages.findIndex((m, i) => !consumed.has(i) && w.pred(m));
        if (idx >= 0) {
          consumed.add(idx);
          const m = messages[idx];
          clearTimeout(w.timer);
          allWaiters.splice(allWaiters.indexOf(w), 1);
          w.resolve(m);
        }
      }
    };

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        messages.push(msg);
        dispatch();
      } catch {
        /* ignore */
      }
    });
    ws.on('open', () => {
      opened = true;
      const closed = new Promise<{ code: number; reason: string }>((res) => {
        ws.on('close', (code, reason) => res({ code, reason: reason.toString() }));
      });
      const nameOf = (type: string | ((m: any) => boolean)) => (typeof type === 'function' ? 'predicate' : type);
      const makeWaiter = (type: string | ((m: any) => boolean), timeoutMs: number) =>
        new Promise<any>((resolve, reject) => {
          const pred = typeof type === 'function' ? type : (m: any) => m.type === type;
          const timer = setTimeout(() => {
            const i = allWaiters.findIndex((w) => w.timer === timer);
            if (i >= 0) allWaiters.splice(i, 1);
            reject(new Error(`Timed out waiting for WS message "${nameOf(type)}". Got: ${JSON.stringify(messages.slice(-6))}`));
          }, timeoutMs);
          timer.unref?.();
          const w = { pred, resolve, reject, type: nameOf(type), timer };
          allWaiters.push(w);
          dispatch();
        });
      const client: WsTestClient = {
        ws,
        messages,
        send(msg) {
          ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
        },
        next: (type, timeoutMs = 3000) => makeWaiter(type, timeoutMs),
        // returns the first matching message, whether it arrived earlier or later
        waitFor: (type, timeoutMs = 3000) => {
          const pred = typeof type === 'function' ? type : (m: any) => m.type === type;
          const idx = messages.findIndex((m, i) => !consumed.has(i) && pred(m));
          if (idx >= 0) {
            consumed.add(idx);
            return Promise.resolve(messages[idx]);
          }
          return makeWaiter(type, timeoutMs);
        },
        async close() {
          for (const w of allWaiters) {
            clearTimeout(w.timer);
            w.reject(new Error('client closed'));
          }
          allWaiters.length = 0;
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
          await closed.catch(() => undefined);
        },
        closed,
      };
      resolve(client);
    });
    ws.on('error', (err) => {
      if (!opened) reject(err);
    });
    ws.on('close', (code, reason) => {
      if (!opened) reject(new Error(`WS closed before open: ${code} ${reason.toString()}`));
    });
  });
}

/** Open a WS connection via a single-use ticket. */
export async function openTicketWs(origin: string, token: string, pathSuffix = '/ws'): Promise<WsTestClient> {
  const res = await fetch(`${origin}/api/ws-ticket`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`ticket request failed: HTTP ${res.status} ${await res.text()}`);
  const data = (await res.json()) as { ticket: string };
  const wsUrl = `${origin.replace(/^http/, 'ws')}${pathSuffix}?ticket=${encodeURIComponent(data.ticket)}`;
  return openWs(wsUrl);
}

/** Try to open a WS and expect an HTTP-level rejection; returns status code text or throws. */
export function tryOpenWsExpectReject(url: string, headers: Record<string, string> = {}): Promise<{ ok: boolean; status?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    const done = (r: { ok: boolean; status?: number }) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    ws.on('open', () => {
      ws.close();
      done({ ok: true });
    });
    ws.on('unexpected-response', (_req, res) => {
      try {
        ws.terminate();
      } catch {}
      done({ ok: false, status: res.statusCode });
    });
    ws.on('error', () => done({ ok: false }));
  });
}

export function readJsonFile<T = any>(p: string): T {
  return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
}

export function wireSceneOf(scene: { elements?: any[]; appState?: any; files?: any }): { elements: any[]; appState: any; files: any } {
  return {
    elements: (scene.elements ?? []).map((e) => ({ ...e })),
    appState: {
      viewBackgroundColor: scene.appState?.viewBackgroundColor ?? '#ffffff',
      theme: 'light',
      ...(scene.appState?.gridSize !== undefined ? { gridSize: scene.appState.gridSize } : {}),
      ...(scene.appState?.gridModeEnabled !== undefined ? { gridModeEnabled: !!scene.appState.gridModeEnabled } : {}),
    },
    files: scene.files ?? {},
  };
}
