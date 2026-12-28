// WebSocket live-sync endpoint (/ws). Separate from MCP. Auth via single-use
// ticket (browsers) or Authorization: Bearer header (Node/Electron clients).
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  ToolError,
  encodeWsMessage,
  parseClientMessage,
  type ClientMessage,
  type HelloMessage,
  type ServerMessage,
  type Target,
  type WsRole,
} from '@excalidraw-mcp/core';
import type { AuthInfo, TokenStore } from './tokens.ts';
import { canAccessWorkspace } from './tokens.ts';
import type { DocManager, Subscriber } from './docs.ts';
import type { Logger } from './logger.ts';
import type { ServerConfig } from './config.ts';

export interface Ticket {
  value: string;
  auth: AuthInfo;
  expiresAt: number;
}

export class TicketStore {
  private tickets = new Map<string, Ticket>();

  issue(auth: AuthInfo, ttlMs = 30_000): Ticket {
    // Cap outstanding tickets; drop oldest.
    if (this.tickets.size > 500) {
      const now = Date.now();
      for (const [k, t] of this.tickets) if (t.expiresAt <= now) this.tickets.delete(k);
      while (this.tickets.size > 500) {
        const first = this.tickets.keys().next().value;
        if (first === undefined) break;
        this.tickets.delete(first);
      }
    }
    const value = crypto.randomBytes(32).toString('base64url');
    const ticket: Ticket = { value, auth, expiresAt: Date.now() + ttlMs };
    this.tickets.set(value, ticket);
    return ticket;
  }

  redeem(value: string | undefined | null): AuthInfo | null {
    if (!value || typeof value !== 'string') return null;
    const t = this.tickets.get(value);
    if (!t) return null;
    this.tickets.delete(value); // single use
    if (t.expiresAt < Date.now()) return null;
    return t.auth;
  }

  cleanup(): void {
    const now = Date.now();
    for (const [k, t] of this.tickets) if (t.expiresAt < now) this.tickets.delete(k);
  }
}

interface Client {
  id: string;
  ws: WebSocket;
  auth: AuthInfo;
  sub: Subscriber;
  alive: boolean;
  hello?: HelloMessage;
  role: WsRole;
  invalidFrames: number;
  helloTimer?: NodeJS.Timeout;
}

export interface WsHubOptions {
  config: ServerConfig;
  docs: DocManager;
  tokens: TokenStore;
  log: Logger;
}

export class WsHub {
  readonly tickets = new TicketStore();
  readonly wss: WebSocketServer;
  readonly clients = new Map<string, Client>();
  private readonly pingTimer: NodeJS.Timeout;
  private readonly ticketTimer: NodeJS.Timeout;

  constructor(private readonly opts: WsHubOptions) {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: opts.config.limits.maxMessageBytes, perMessageDeflate: false });
    this.pingTimer = setInterval(() => this.heartbeat(), Math.max(5000, opts.config.sync.pingIntervalMs));
    this.pingTimer.unref();
    this.ticketTimer = setInterval(() => this.tickets.cleanup(), 30_000);
    this.ticketTimer.unref();
  }

  private heartbeat(): void {
    for (const client of this.clients.values()) {
      if (!client.alive) {
        this.opts.log.debug('ws client failed heartbeat; terminating', { clientId: client.id });
        client.ws.terminate();
        continue;
      }
      client.alive = false;
      try {
        client.ws.ping();
      } catch {
        /* ignore */
      }
    }
  }

  /** Reject an upgrade with a raw HTTP response. */
  private reject(socket: Duplex, status: number, message: string): void {
    const body = JSON.stringify({ error: { code: 'unauthorized', message } });
    const head =
      `HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 503 ? 'Service Unavailable' : 'Bad Request'}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      (status === 401 ? 'WWW-Authenticate: Bearer realm="excalidraw-mcp"\r\n' : '') +
      'Connection: close\r\n\r\n' +
      body;
    try {
      socket.write(head);
    } catch {
      /* ignore */
    }
    socket.destroy();
  }

  /** Handle an HTTP upgrade request. Returns true when the request targeted /ws. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return false;
    }
    if (url.pathname !== '/ws') return false;
    // Auth: ticket query param (single use) or Authorization header.
    let auth: AuthInfo | null = null;
    const ticket = url.searchParams.get('ticket');
    if (ticket) {
      auth = this.tickets.redeem(ticket);
      if (!auth) {
        this.reject(socket, 401, 'Invalid or expired ticket');
        return true;
      }
    } else {
      const header = req.headers.authorization;
      if (header && /^bearer\s+/i.test(header)) {
        const token = header.replace(/^bearer\s+/i, '').trim();
        auth = this.opts.tokens.authenticate(token);
      }
      if (!auth) {
        this.reject(socket, 401, 'Authentication required (ticket or bearer token)');
        return true;
      }
    }
    if (this.clients.size >= this.opts.config.limits.maxWsClients) {
      this.reject(socket, 503, 'Too many WebSocket clients');
      return true;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, auth!));
    return true;
  }

  private attach(ws: WebSocket, auth: AuthInfo): void {
    const id = crypto.randomBytes(6).toString('hex');
    const send = (msg: ServerMessage) => {
      if (ws.readyState !== ws.OPEN) return;
      try {
        ws.send(encodeWsMessage(msg));
      } catch {
        /* socket closed mid-send */
      }
    };
    const sub: Subscriber = { clientId: id, role: 'browser', send, auth };
    const client: Client = { id, ws, auth, sub, alive: true, role: 'browser', invalidFrames: 0 };
    this.clients.set(id, client);
    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('message', (data, isBinary) => {
      client.alive = true;
      if (isBinary) {
        send({ type: 'error', code: 'bad_message', message: 'Binary frames are not supported' });
        return;
      }
      const raw = typeof data === 'string' ? data : data.toString('utf8');
      this.onFrame(client, raw).catch((err) => {
        this.opts.log.error('ws frame handler failed', { clientId: id, error: (err as Error).message });
        send({ type: 'error', code: 'internal_error', message: 'Internal error handling message' });
      });
    });
    ws.on('close', () => this.onClose(client));
    ws.on('error', (err) => {
      this.opts.log.debug('ws socket error', { clientId: id, error: err.message });
    });
    // Require hello promptly so idle sockets cannot linger.
    client.helloTimer = setTimeout(() => {
      if (!client.hello) {
        send({ type: 'error', code: 'hello_required', message: 'Send hello first' });
        ws.close(4408, 'hello timeout');
      }
    }, 10_000);
    client.helloTimer.unref?.();
  }

  private onClose(client: Client): void {
    if (client.helloTimer) clearTimeout(client.helloTimer);
    this.clients.delete(client.id);
    this.opts.docs.handleDisconnect(client.id);
  }

  private async onFrame(client: Client, raw: string): Promise<void> {
    const msg = parseClientMessage(raw);
    if (!msg) {
      client.invalidFrames++;
      if (client.invalidFrames > 30) {
        client.ws.close(1008, 'too many invalid frames');
        return;
      }
      client.sub.send({ type: 'error', code: 'bad_message', message: 'Malformed or unsupported message' });
      return;
    }
    if (!client.hello) {
      if (msg.type !== 'hello') {
        client.sub.send({ type: 'error', code: 'hello_required', message: 'Send hello before other messages' });
        return;
      }
      await this.onHello(client, msg);
      return;
    }
    switch (msg.type) {
      case 'hello':
        client.sub.send({ type: 'error', code: 'already_hello', message: 'Duplicate hello' });
        return;
      case 'subscribe': {
        const ws = client.hello.ws;
        const target: Target = msg.target ?? (client.role === 'obsidian' ? 'obsidian' : 'browser');
        try {
          await this.opts.docs.subscribe(client.sub, ws, msg.doc, target);
          this.opts.log.debug('ws subscribed', { clientId: client.id, ws, doc: msg.doc, target, role: client.role });
        } catch (err) {
          const e = err as ToolError;
          client.sub.send({ type: 'error', code: e.code ?? 'subscribe_failed', message: e.message });
        }
        return;
      }
      case 'update':
        await this.opts.docs.handleUpdate(client.sub, msg);
        return;
      case 'lease':
        await this.opts.docs.handleLease(client.sub, msg.ttlMs);
        return;
      case 'release':
        await this.opts.docs.handleRelease(client.sub);
        return;
      case 'ack':
        this.opts.docs.handleAck(client.sub, msg);
        return;
      case 'sync': {
        const session = client.sub.sub?.session;
        if (session) this.opts.docs.sendStateTo(session, client.sub, client.sub.sub!.target);
        return;
      }
      case 'ping':
        client.sub.send({ type: 'pong', ...(msg.t !== undefined ? { t: msg.t } : {}) });
        return;
      case 'open-result':
        this.opts.docs.handleOpenResult(client.id, msg.reqId, msg.ok, msg.error);
        return;
      case 'selection':
        this.opts.docs.handleSelection(client.sub, msg.ids);
        return;
      case 'viewport-result':
        this.opts.docs.handleViewportResult(client.sub, msg.reqId, msg.ok, msg.error);
        return;
    }
  }

  private async onHello(client: Client, msg: HelloMessage): Promise<void> {
    if (msg.v !== 1) {
      client.sub.send({ type: 'error', code: 'unsupported_version', message: 'Protocol version 1 required' });
      client.ws.close(4400, 'unsupported version');
      return;
    }
    if (!canAccessWorkspace(client.auth, msg.ws)) {
      client.sub.send({ type: 'error', code: 'forbidden', message: `Token has no access to workspace "${msg.ws}"` });
      client.ws.close(4403, 'forbidden');
      return;
    }
    if (client.helloTimer) clearTimeout(client.helloTimer);
    client.hello = msg;
    client.role = msg.role;
    client.sub.role = msg.role;
    const canWrite = client.auth.scopes.includes('write') || client.auth.scopes.includes('admin');
    client.sub.send({
      type: 'hello-ok',
      clientId: client.id,
      role: msg.role,
      ws: msg.ws,
      scopes: [...client.auth.scopes],
      write: canWrite,
      protocol: 1,
    });
    if (msg.role === 'obsidian') {
      await this.opts.docs.handleHelloPlugin(client.sub, msg);
    } else if (msg.doc) {
      try {
        await this.opts.docs.subscribe(client.sub, msg.ws, msg.doc, msg.target ?? 'browser');
      } catch (err) {
        const e = err as ToolError;
        client.sub.send({ type: 'error', code: e.code ?? 'subscribe_failed', message: e.message });
      }
    }
    this.opts.log.debug('ws hello', { clientId: client.id, role: msg.role, ws: msg.ws, doc: msg.doc, write: canWrite });
  }

  /** Forcibly close all WebSocket clients (shutdown). */
  async close(): Promise<void> {
    clearInterval(this.pingTimer);
    clearInterval(this.ticketTimer);
    for (const client of this.clients.values()) {
      try {
        client.ws.close(1001, 'server shutting down');
      } catch {
        /* ignore */
      }
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        for (const client of this.clients.values()) {
          try {
            client.ws.terminate();
          } catch {
            /* ignore */
          }
        }
        resolve();
      }, 500);
      t.unref?.();
      this.wss.close(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

export type { ClientMessage };
