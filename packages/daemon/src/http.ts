// HTTP(S) surface: /mcp (Streamable HTTP), /ws upgrade, ticket + small REST
// API for the browser UI and plugin, /healthz, and static browser UI.
// Strict Host/Origin checks, no wildcard CORS, security headers everywhere.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { hasScope, canAccessWorkspace, type AuthInfo } from './tokens.ts';
import type { ServerConfig } from './config.ts';
import type { Logger } from './logger.ts';
import { tokenFromRequest } from './auth-header.ts';
import type { McpService } from './mcp.ts';
import type { WsHub } from './ws.ts';
import type { DocManager } from './docs.ts';
import type { WorkspaceManager } from './workspaces.ts';
import { normalizeWorkspaceAlias } from './workspaces.ts';
import type { TokenStore } from './tokens.ts';
import { SERVER_NAME, SERVER_VERSION } from './mcp.ts';

export interface HttpDeps {
  config: ServerConfig;
  log: Logger;
  tokens: TokenStore;
  workspaces: WorkspaceManager;
  docs: DocManager;
  mcp: McpService;
  ws: WsHub;
  uiDir?: string;
  origin: () => string;
  startedAt: number;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

const UI_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
  "connect-src 'self' ws: wss:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

export function hostnameFromHostHeader(hostHeader: string | undefined): string | null {
  if (!hostHeader || typeof hostHeader !== 'string') return null;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /[\s/\\]/.test(trimmed)) return null;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0) return null;
    const rest = trimmed.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    return trimmed.slice(1, end);
  }
  const colon = trimmed.lastIndexOf(':');
  if (colon >= 0) {
    const port = trimmed.slice(colon + 1);
    if (!/^\d+$/.test(port)) return null;
    return trimmed.slice(0, colon);
  }
  return trimmed;
}

function localAddresses(): string[] {
  const out = new Set<string>();
  const host = os.hostname().toLowerCase();
  if (host) {
    out.add(host);
    if (!host.includes('.')) out.add(`${host}.local`);
  }
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const addr of list ?? []) {
        if (addr.family === 'IPv4' || addr.family === 'IPv6') out.add(addr.address.toLowerCase());
      }
    }
  } catch {
    /* ignore */
  }
  return [...out];
}

export function buildAllowedHosts(config: ServerConfig): Set<string> {
  const set = new Set<string>(['localhost', '127.0.0.1', '::1']);
  if (config.host && config.host !== '0.0.0.0' && config.host !== '::' && config.host !== '0:0:0:0:0:0:0:0') set.add(config.host.toLowerCase());
  for (const a of localAddresses()) set.add(a);
  for (const h of config.allowedHosts ?? []) {
    const lower = h.toLowerCase();
    const name = hostnameFromHostHeader(lower) ?? lower;
    set.add(name);
    set.add(lower);
  }
  return set;
}

function acceptsHtml(req: http.IncomingMessage): boolean {
  const a = String(req.headers.accept ?? '');
  return a.includes('text/html') || a.includes('*/*');
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      reject(new HttpError(413, 'payload_too_large', `Request body exceeds ${limit} bytes`));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;
    req.on('data', (chunk: Buffer) => {
      if (failed) return;
      total += chunk.length;
      if (total > limit) {
        failed = true;
        req.resume();
        reject(new HttpError(413, 'payload_too_large', `Request body exceeds ${limit} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks, total));
    });
    req.on('error', (err) => {
      if (!failed) {
        failed = true;
        reject(new HttpError(400, 'bad_request', `Request stream error: ${err.message}`));
      }
    });
    req.on('aborted', () => {
      if (!failed) {
        failed = true;
        reject(new HttpError(400, 'bad_request', 'Request aborted'));
      }
    });
  });
}

function sendJson(res: http.ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...headers,
  });
  res.end(body);
}

function errorBody(code: string, message: string): { error: { code: string; message: string } } {
  return { error: { code, message } };
}

export interface RequestHandler {
  (req: http.IncomingMessage, res: http.ServerResponse): void;
  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void;
}

/** Obsidian (Electron) sends this non-HTTP Origin; it is always allowed for the plugin. */
export const OBSIDIAN_ORIGIN = 'app://obsidian.md';

/**
 * Canonicalize an Origin header. `new URL('app://obsidian.md').origin` is
 * `"null"` for non-special schemes, so compare `protocol//host` explicitly.
 */
export function canonicalOrigin(origin: string | undefined | null): string | null {
  if (typeof origin !== 'string') return null;
  const trimmed = origin.trim().replace(/\/+$/, '').toLowerCase();
  if (!trimmed) return null;
  if (trimmed === 'null') return 'null';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    return parsed.origin.toLowerCase();
  }
  if (!parsed.protocol || !parsed.host) return null;
  return `${parsed.protocol}//${parsed.host}`.toLowerCase();
}

export function createHttpHandler(deps: HttpDeps): RequestHandler {
  const { config, log } = deps;
  const allowedHosts = buildAllowedHosts(config);
  const extraOrigins = new Set<string>([OBSIDIAN_ORIGIN]);
  for (const raw of config.allowedOrigins ?? []) {
    const canonical = canonicalOrigin(raw);
    if (canonical) extraOrigins.add(canonical);
  }
  const scheme = config.tls ? 'https' : 'http';

  function originAllowed(origin: string | undefined, hostHeader: string | undefined): { ok: boolean; cors: Record<string, string> } {
    if (!origin) return { ok: true, cors: {} };
    const norm = canonicalOrigin(origin);
    if (!norm) return { ok: false, cors: {} };
    const selfOrigin = canonicalOrigin(`${scheme}://${hostHeader ?? ''}`);
    if (norm === selfOrigin) return { ok: true, cors: {} };
    if (extraOrigins.has(norm)) {
      return {
        ok: true,
        cors: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Credentials': 'false',
          Vary: 'Origin',
        },
      };
    }
    return { ok: false, cors: {} };
  }

  function requireAuth(req: http.IncomingMessage, res: http.ServerResponse): AuthInfo | null {
    const token = tokenFromRequest(req);
    if (!token) {
      sendJson(res, 401, errorBody('unauthorized', 'Missing bearer token'), { 'WWW-Authenticate': 'Bearer realm="excalidraw-mcp"' });
      return null;
    }
    const auth = deps.tokens.authenticate(token);
    if (!auth) {
      sendJson(res, 401, errorBody('unauthorized', 'Invalid or expired token'), { 'WWW-Authenticate': 'Bearer realm="excalidraw-mcp"' });
      return null;
    }
    return auth;
  }

  async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
    const uiDir = deps.uiDir;
    if (!uiDir) {
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>Excalidraw MCP</title></head><body style="font-family:system-ui;padding:2rem"><h1>Excalidraw MCP server is running</h1><p>The browser UI has not been built. Run <code>npm run build</code> or set <code>uiDir</code>, then reload.</p><p>MCP endpoint: <code>POST /mcp</code></p></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, 'Content-Security-Policy': UI_CSP });
      res.end(req.method === 'HEAD' ? undefined : html);
      return;
    }
    let rel: string;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      throw new HttpError(400, 'bad_request', 'Invalid URL encoding');
    }
    if (rel.includes('\0') || rel.includes('\\')) throw new HttpError(400, 'bad_request', 'Invalid path');
    let target = path.resolve(uiDir, '.' + rel);
    const root = path.resolve(uiDir);
    if (target !== root && !target.startsWith(root + path.sep)) throw new HttpError(403, 'forbidden', 'Path outside UI directory');
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(target);
    } catch {
      st = undefined;
    }
    if (!st || st.isDirectory()) {
      const index = path.join(root, 'index.html');
      if (st && st.isDirectory()) target = path.join(target, 'index.html');
      if (!fs.existsSync(target)) {
        // SPA fallback for extension-less navigation paths only.
        if (rel === '/' || rel === '' || !path.extname(rel)) target = index;
        else throw new HttpError(404, 'not_found', 'Not found');
      }
      if (!fs.existsSync(target)) throw new HttpError(404, 'not_found', 'Not found');
    }
    const finalTarget = path.resolve(target);
    if (finalTarget !== root && !finalTarget.startsWith(root + path.sep)) throw new HttpError(403, 'forbidden', 'Path outside UI directory');
    const ext = path.extname(finalTarget).toLowerCase();
    const isHtml = ext === '.html';
    const headers: Record<string, string> = {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': isHtml || rel === '/' ? 'no-cache' : rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
      ...SECURITY_HEADERS,
      ...(isHtml ? { 'Content-Security-Policy': UI_CSP } : {}),
    };
    const data = await fsp.readFile(finalTarget);
    res.writeHead(200, { ...headers, 'Content-Length': String(data.length) });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const started = Date.now();
    const hostHeader = req.headers.host;
    const hostName = hostnameFromHostHeader(hostHeader);
    const url = new URL(req.url ?? '/', `${scheme}://${hostHeader && hostName ? hostHeader : 'localhost'}`);
    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    res.on('finish', () => {
      if (log.level === 'debug') {
        log.debug('http', { method, path: pathname, status: res.statusCode, ms: Date.now() - started });
      }
    });

    // Host header validation (DNS rebinding protection).
    if (!hostHeader || !hostName || !allowedHosts.has(hostName)) {
      sendJson(res, 403, errorBody('forbidden_host', 'Host header is not allowed for this server'));
      return;
    }
    const originCheck = originAllowed(req.headers.origin, hostHeader);
    if (!originCheck.ok) {
      sendJson(res, 403, errorBody('forbidden_origin', 'Origin is not allowed'));
      return;
    }
    const corsHeaders = { ...originCheck.cors };

    // CORS preflight (only reached for explicitly allowed origins).
    if (method === 'OPTIONS') {
      if (Object.keys(corsHeaders).length === 0) {
        sendJson(res, 403, errorBody('forbidden_origin', 'CORS preflight is not allowed for this origin'));
        return;
      }
      res.writeHead(204, {
        ...corsHeaders,
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
        'Access-Control-Max-Age': '600',
        ...SECURITY_HEADERS,
      });
      res.end();
      return;
    }

    // ---- health
    if (pathname === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, errorBody('method_not_allowed', 'Use GET'), { Allow: 'GET, HEAD' });
        return;
      }
      sendJson(res, 200, { ok: true, name: SERVER_NAME, version: SERVER_VERSION, uptime: Math.round((Date.now() - deps.startedAt) / 1000) });
      return;
    }

    // ---- MCP Streamable HTTP
    if (pathname === '/mcp') {
      if (method === 'GET') {
        sendJson(res, 405, errorBody('method_not_allowed', 'GET SSE streams are not offered; POST JSON-RPC to /mcp'), { Allow: 'POST, DELETE' });
        return;
      }
      if (method !== 'POST' && method !== 'DELETE') {
        sendJson(res, 405, errorBody('method_not_allowed', 'Use POST or DELETE'), { Allow: 'POST, DELETE' });
        return;
      }
      const auth = requireAuth(req, res);
      if (!auth) return;
      if (method === 'DELETE') {
        const sessionId = headerValue(req.headers['mcp-session-id']);
        const out = deps.mcp.handleDelete(sessionId, auth);
        if (out.body) sendJson(res, out.status, JSON.parse(out.body));
        else {
          res.writeHead(out.status, { ...SECURITY_HEADERS });
          res.end();
        }
        return;
      }
      const ctype = String(req.headers['content-type'] ?? '').toLowerCase();
      if (ctype && !ctype.startsWith('application/json')) {
        sendJson(res, 415, errorBody('unsupported_media_type', 'Content-Type must be application/json'));
        return;
      }
      let body: Buffer;
      try {
        body = await readBody(req, config.limits.maxBodyBytes);
      } catch (err) {
        const he = err as HttpError;
        const rpcErr = { jsonrpc: '2.0', id: null, error: { code: -32600, message: he.message } };
        sendJson(res, he.status, rpcErr);
        return;
      }
      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      res.on('close', onClose);
      try {
        const out = await deps.mcp.handlePost({
          body: body.toString('utf8'),
          auth,
          sessionId: headerValue(req.headers['mcp-session-id']),
          protocolHeader: headerValue(req.headers['mcp-protocol-version']),
          accept: headerValue(req.headers.accept),
          signal: ac.signal,
          tokenId: auth.tokenId,
        });
        if (res.headersSent || res.destroyed) return;
        const headers: Record<string, string> = {
          ...SECURITY_HEADERS,
          ...corsHeaders,
          'Cache-Control': 'no-store',
          ...out.headers,
        };
        res.writeHead(out.status, headers);
        res.end(out.body);
      } finally {
        res.off('close', onClose);
      }
      return;
    }

    // ---- REST API for UI/plugin
    if (pathname === '/api/ws-ticket') {
      if (method !== 'POST') {
        sendJson(res, 405, errorBody('method_not_allowed', 'Use POST'), { Allow: 'POST' });
        return;
      }
      const auth = requireAuth(req, res);
      if (!auth) return;
      const ticket = deps.ws.tickets.issue(auth);
      sendJson(res, 200, { ticket: ticket.value, expiresAt: ticket.expiresAt, protocol: 1 }, corsHeaders);
      return;
    }
    if (pathname === '/api/me') {
      if (method !== 'GET') {
        sendJson(res, 405, errorBody('method_not_allowed', 'Use GET'), { Allow: 'GET' });
        return;
      }
      const auth = requireAuth(req, res);
      if (!auth) return;
      sendJson(res, 200, {
        id: auth.tokenId,
        name: auth.name,
        scopes: auth.scopes,
        workspaces: auth.workspaces,
        write: hasScope(auth, 'write'),
        admin: hasScope(auth, 'admin'),
      }, corsHeaders);
      return;
    }
    if (pathname === '/api/workspaces') {
      if (method !== 'GET') {
        sendJson(res, 405, errorBody('method_not_allowed', 'Use GET'), { Allow: 'GET' });
        return;
      }
      const auth = requireAuth(req, res);
      if (!auth) return;
      const list = deps.workspaces
        .aliases()
        .filter((alias) => canAccessWorkspace(auth, alias))
        .sort()
        .map((alias) => {
          const ws = deps.workspaces.get(alias)!;
          return { alias, readOnly: ws.readOnly, writable: hasScope(auth, 'write') && !ws.readOnly };
        });
      sendJson(res, 200, { workspaces: list }, corsHeaders);
      return;
    }
    if (pathname === '/api/docs') {
      if (method !== 'GET') {
        sendJson(res, 405, errorBody('method_not_allowed', 'Use GET'), { Allow: 'GET' });
        return;
      }
      const auth = requireAuth(req, res);
      if (!auth) return;
      let ws: string;
      try {
        ws = normalizeWorkspaceAlias(url.searchParams.get('ws') ?? 'default');
      } catch (err) {
        const e = err as { code?: string; status?: number; message?: string };
        sendJson(res, e.status ?? 400, errorBody(e.code ?? 'invalid_input', e.message ?? 'Bad request'), corsHeaders);
        return;
      }
      try {
        const out = await deps.workspaces.listDocs(ws, auth);
        sendJson(res, 200, { ws, ...out }, corsHeaders);
      } catch (err) {
        const e = err as { code?: string; status?: number; message?: string };
        sendJson(res, e.status ?? 400, errorBody(e.code ?? 'invalid_input', e.message ?? 'Bad request'), corsHeaders);
      }
      return;
    }
    if (pathname === '/api/export' || pathname === '/api/export/') {
      sendJson(res, 404, errorBody('not_found', 'Use the MCP export tool'), corsHeaders);
      return;
    }

    // ---- static browser UI
    if (method === 'GET' || method === 'HEAD') {
      if (pathname.startsWith('/api/') || pathname === '/mcp') {
        sendJson(res, 404, errorBody('not_found', 'Unknown API endpoint'));
        return;
      }
      if (pathname === '/' && !deps.uiDir && acceptsHtml(req)) {
        await serveStatic(req, res, '/');
        return;
      }
      if (deps.uiDir) {
        await serveStatic(req, res, pathname);
        return;
      }
      if (pathname === '/') {
        await serveStatic(req, res, '/');
        return;
      }
    }
    sendJson(res, 404, errorBody('not_found', 'Not found'));
  }

  const handler = ((req: http.IncomingMessage, res: http.ServerResponse) => {
    route(req, res).catch((err) => {
      if (err instanceof HttpError) {
        const headers: Record<string, string> = { ...SECURITY_HEADERS };
        if (err.code === 'payload_too_large' && !req.complete) req.resume();
        sendJson(res, err.status, errorBody(err.code, err.message), headers);
        return;
      }
      log.error('unhandled request error', { error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack?.split('\n').slice(0, 4).join(' | ') : undefined });
      if (!res.headersSent) sendJson(res, 500, errorBody('internal_error', 'Internal server error'));
      else res.end();
    });
  }) as RequestHandler;

  handler.handleUpgrade = (req, socket, head) => {
    const hostHeader = req.headers.host;
    const hostName = hostnameFromHostHeader(hostHeader);
    const originCheck = originAllowed(req.headers.origin, hostHeader);
    if (!hostName || !allowedHosts.has(hostName) || !originCheck.ok) {
      try {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } catch {
        /* ignore */
      }
      socket.destroy();
      return;
    }
    let handled = false;
    try {
      handled = deps.ws.handleUpgrade(req, socket, head);
    } catch (err) {
      log.error('ws upgrade failed', { error: (err as Error).message });
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      return;
    }
    if (!handled) {
      try {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } catch {
        /* ignore */
      }
      socket.destroy();
    }
  };

  return handler;
}

function headerValue(v: string | string[] | undefined): string | undefined {
  if (Array.isArray(v)) return v[0];
  return v;
}
