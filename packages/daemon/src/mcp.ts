// Streamable HTTP MCP transport (JSON-RPC 2.0 over POST /mcp).
// JSON responses by default; single-message SSE fallback when the client only
// accepts text/event-stream. Per-session Mcp-Session-Id, auth binding, TTL.
import crypto from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { TOOL_NAMES, ToolError, toolsListPayload } from '@excalidraw-mcp/core';
import type { AuthInfo } from './tokens.ts';
import { toolErrorPayload } from './tools.ts';
import type { Logger } from './logger.ts';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2025-04-11', '2024-11-05'];
export const LATEST_PROTOCOL_VERSION = '2025-06-18';
export const SERVER_NAME = 'excalidraw-mcp';
export const SERVER_VERSION = '0.1.0';

export interface McpSession {
  id: string;
  tokenId: string;
  auth: AuthInfo;
  protocolVersion: string;
  createdAt: number;
  lastSeen: number;
  initialized: boolean;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly httpStatus = 200,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export type ToolRunner = (name: string, args: Record<string, any>, auth: AuthInfo, opts: { signal?: AbortSignal; sessionId: string }) => Promise<Record<string, unknown>>;

export interface McpServiceOptions {
  maxSessions: number;
  sessionTtlMs: number;
  log: Logger;
  runTool: ToolRunner;
}

export class McpService {
  readonly sessions = new Map<string, McpSession>();
  private cleanupTimer: NodeJS.Timeout;

  constructor(private readonly opts: McpServiceOptions) {
    this.cleanupTimer = setInterval(() => this.cleanup(), Math.min(60_000, Math.max(5000, Math.floor(opts.sessionTtlMs / 2))));
    this.cleanupTimer.unref();
  }

  stop(): void {
    clearInterval(this.cleanupTimer);
  }

  private cleanup(): void {
    const cutoff = Date.now() - this.opts.sessionTtlMs;
    for (const [id, s] of this.sessions) if (s.lastSeen < cutoff) this.sessions.delete(id);
  }

  private createSession(auth: AuthInfo, protocolVersion: string): McpSession {
    if (this.sessions.size >= this.opts.maxSessions) {
      // Evict the least-recently-used session to make room.
      let oldest: McpSession | undefined;
      for (const s of this.sessions.values()) if (!oldest || s.lastSeen < oldest.lastSeen) oldest = s;
      if (oldest) this.sessions.delete(oldest.id);
    }
    const id = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    const session: McpSession = { id, tokenId: auth.tokenId, auth, protocolVersion, createdAt: now, lastSeen: now, initialized: false };
    this.sessions.set(id, session);
    return session;
  }

  /** Look up a session for a request; throws RpcError with HTTP semantics from the MCP spec. */
  private authorizeSession(sessionId: string | undefined, auth: AuthInfo): McpSession {
    if (!sessionId) throw new RpcError(-32600, 'Missing Mcp-Session-Id header (send initialize first)', 400);
    const session = this.sessions.get(sessionId);
    if (!session) throw new RpcError(-32001, 'Session not found; re-initialize', 404);
    if (session.tokenId !== auth.tokenId) throw new RpcError(-32003, 'Session belongs to a different token', 403);
    const cutoff = Date.now() - this.opts.sessionTtlMs;
    if (session.lastSeen < cutoff) {
      this.sessions.delete(session.id);
      throw new RpcError(-32001, 'Session expired; re-initialize', 404);
    }
    session.lastSeen = Date.now();
    session.auth = auth;
    return session;
  }

  private async dispatch(msg: any, auth: AuthInfo, ctx: { sessionId?: string; signal?: AbortSignal; protocolHeader?: string }): Promise<{ response?: JsonRpcResponse; session?: McpSession; headers?: Record<string, string> }> {
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
      throw new RpcError(-32600, 'Invalid Request: expected a single JSON-RPC object', 400);
    }
    if (msg.jsonrpc !== '2.0') throw new RpcError(-32600, 'Invalid Request: jsonrpc must be "2.0"', 400);
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    const id = hasId && (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : hasId && msg.id === null ? null : undefined;
    if (typeof msg.method !== 'string' || msg.method.length === 0) {
      if (hasId && ('result' in msg || 'error' in msg)) return {}; // client response to a server request; ignore
      throw new RpcError(-32600, 'Invalid Request: method must be a string', 400);
    }
    // Notifications (no id): never produce a JSON-RPC response.
    if (!hasId) return {};

    try {
      switch (msg.method) {
        case 'initialize': {
          const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
          const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : LATEST_PROTOCOL_VERSION;
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
          const session = this.createSession(auth, protocolVersion);
          const result = {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, title: 'Excalidraw MCP', version: SERVER_VERSION },
            instructions:
              'Excalidraw diagrams: diagram creates/extends with layout and presets (browser canvas, Obsidian notes, or both), patch edits by id, scene inspects, export writes SVG/PNG/md, open returns live links. Ids auto-assign (nodes n1.., edges e1..) unless supplied.',
          };
          this.opts.log.debug('mcp initialize', { token: auth.tokenId, client: params.clientInfo?.name, protocolVersion });
          return { response: { jsonrpc: '2.0', id: id!, result }, headers: { 'Mcp-Session-Id': session.id } };
        }
        case 'ping':
          return { response: { jsonrpc: '2.0', id: id!, result: {} } };
        case 'tools/list': {
          this.authorizeSession(ctx.sessionId, auth);
          return { response: { jsonrpc: '2.0', id: id!, result: toolsListPayload() } };
        }
        case 'tools/call': {
          const session = this.authorizeSession(ctx.sessionId, auth);
          if (ctx.protocolHeader && !SUPPORTED_PROTOCOL_VERSIONS.includes(ctx.protocolHeader)) {
            throw new RpcError(-32600, `Unsupported MCP-Protocol-Version "${ctx.protocolHeader}"`, 400);
          }
          const params = msg.params;
          if (!params || typeof params !== 'object' || typeof params.name !== 'string' || params.name.length === 0) {
            throw new RpcError(-32602, 'Invalid params: name is required');
          }
          const name = params.name;
          if (!TOOL_NAMES.includes(name)) throw new RpcError(-32602, `Unknown tool "${name}"`);
          const args = params.arguments ?? {};
          if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new RpcError(-32602, 'Invalid params: arguments must be an object');
          try {
            const payload = await this.opts.runTool(name, args as Record<string, any>, auth, { signal: ctx.signal, sessionId: session.id });
            return {
              response: {
                jsonrpc: '2.0',
                id: id!,
                result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false },
              },
            };
          } catch (err) {
            if (err instanceof ToolError && err.code === 'unknown_tool') throw new RpcError(-32602, err.message);
            if (err instanceof ToolError && err.code === 'aborted') throw new RpcError(-32800, 'Request cancelled', 200);
            const payload = toolErrorPayload(err);
            if (!(err instanceof ToolError)) {
              this.opts.log.error('tool failed', { tool: name, error: err instanceof Error ? err.message : String(err) });
            }
            return {
              response: {
                jsonrpc: '2.0',
                id: id!,
                result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true },
              },
            };
          }
        }
        default:
          this.authorizeSession(ctx.sessionId, auth);
          throw new RpcError(-32601, `Method not found: ${msg.method}`);
      }
    } catch (err) {
      // RpcErrors carry HTTP semantics (400/403/404); handlePost maps them.
      if (err instanceof RpcError) throw err;
      throw err;
    }
  }

  /** Handle a parsed POST /mcp body. Returns status/headers/body for the HTTP layer to send. */
  async handlePost(opts: {
    body: string;
    auth: AuthInfo;
    sessionId?: string;
    protocolHeader?: string;
    accept?: string;
    signal?: AbortSignal;
    tokenId: string;
  }): Promise<{ status: number; headers: Record<string, string>; body: string }> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(opts.body);
    } catch {
      return this.jsonResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: body is not valid JSON' } }, 400);
    }
    if (Array.isArray(parsed)) {
      return this.jsonResponse({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batch requests are not supported' } }, 400);
    }
    const msg = parsed as Record<string, any>;
    // Notifications get 202 with no body.
    if (msg && typeof msg === 'object' && msg.jsonrpc === '2.0' && typeof msg.method === 'string' && !Object.prototype.hasOwnProperty.call(msg, 'id')) {
      if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
        // Touch session TTL if a session was supplied.
        if (opts.sessionId) {
          const s = this.sessions.get(opts.sessionId);
          if (s && s.tokenId === opts.tokenId) s.lastSeen = Date.now();
        }
      }
      return { status: 202, headers: {}, body: '' };
    }
    try {
      const out = await this.dispatch(msg, opts.auth, { sessionId: opts.sessionId, signal: opts.signal, protocolHeader: opts.protocolHeader });
      if (!out.response) return { status: 202, headers: out.headers ?? {}, body: '' };
      const headers = { ...(out.headers ?? {}) };
      // Prefer SSE only when the client explicitly refuses JSON.
      const accept = (opts.accept ?? '').toLowerCase();
      const wantsSse = accept.includes('text/event-stream') && !accept.includes('application/json') && !accept.includes('*/*');
      if (wantsSse) {
        const payload = `event: message\ndata: ${JSON.stringify(out.response)}\n\n`;
        return { status: 200, headers: { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform' }, body: payload };
      }
      return this.jsonResponse(out.response, 200, headers);
    } catch (err) {
      if (err instanceof RpcError) {
        const resp: JsonRpcResponse = { jsonrpc: '2.0', id: (msg && typeof msg === 'object' && (typeof msg.id === 'string' || typeof msg.id === 'number')) ? msg.id : null, error: { code: err.code, message: err.message } };
        return this.jsonResponse(resp, err.httpStatus);
      }
      this.opts.log.error('mcp internal error', { error: err instanceof Error ? err.message : String(err) });
      const resp: JsonRpcResponse = { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal server error' } };
      return this.jsonResponse(resp, 500);
    }
  }

  private jsonResponse(resp: JsonRpcResponse, status: number, headers: Record<string, string> = {}): { status: number; headers: Record<string, string>; body: string } {
    return { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers }, body: JSON.stringify(resp) };
  }

  handleDelete(sessionId: string | undefined, auth: AuthInfo): { status: number; body?: string; headers?: Record<string, string> } {
    if (!sessionId) return { status: 400, body: JSON.stringify({ error: { code: 'missing_session', message: 'Missing Mcp-Session-Id header' } }), headers: { 'Content-Type': 'application/json' } };
    const session = this.sessions.get(sessionId);
    if (!session) return { status: 404, body: JSON.stringify({ error: { code: 'unknown_session', message: 'Unknown session' } }), headers: { 'Content-Type': 'application/json' } };
    if (session.tokenId !== auth.tokenId) return { status: 403, body: JSON.stringify({ error: { code: 'forbidden', message: 'Session belongs to a different token' } }), headers: { 'Content-Type': 'application/json' } };
    this.sessions.delete(sessionId);
    return { status: 204 };
  }
}

/** Write a minimal JSON error response (HTTP-level errors outside JSON-RPC flows). */
export function sendJsonError(res: ServerResponse, status: number, code: string, message: string, extraHeaders: Record<string, string> = {}): void {
  if (res.headersSent) return;
  const body = JSON.stringify({ error: { code, message } });
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(body);
}
