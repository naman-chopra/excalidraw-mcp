// WebSocket live-sync protocol (separate from MCP). Version 1.
// Transport: JSON text frames over wss://host/ws?ticket=<one-time-ticket>.
import type { AppState, ExcalElement, Target } from './types.ts';
import { isObj } from './scene.ts';

export const WS_PROTOCOL_VERSION = 1;
export const WS_ROLES = ['browser', 'obsidian'] as const;
export type WsRole = (typeof WS_ROLES)[number];
export type DocKind = 'json' | 'note';

export interface WireScene {
  elements: ExcalElement[];
  appState?: AppState;
  files?: Record<string, any>;
}

export interface LeaseInfo {
  holder: string;
  until: number;
}

// ---------------------------------------------------------------- client -> server

export interface HelloMessage {
  type: 'hello';
  v: 1;
  role: WsRole;
  ws: string;
  doc?: string;
  target?: Target;
  /** Obsidian only: vault name and vault-relative folder mapped to the workspace. */
  vault?: string;
  folder?: string;
  clientId?: string;
}

export interface SubscribeMessage {
  type: 'subscribe';
  doc: string;
  target?: Target;
}

export interface UpdateMessage {
  type: 'update';
  seq: number;
  baseRev: number;
  scene: WireScene;
  /** Required by the server to overwrite when the client knows it is stale (explicit user choice). */
  force?: boolean;
}

export interface LeaseMessage {
  type: 'lease';
  ttlMs?: number;
}

export interface ReleaseMessage {
  type: 'release';
}

export interface AckMessage {
  type: 'ack';
  rev: number;
  ok: boolean;
  error?: string;
  /** Canonical scene read back from the client after applying (Obsidian). */
  scene?: WireScene;
}

export interface SyncMessage {
  type: 'sync';
}

export interface PingMessage {
  type: 'ping';
  t?: number;
}

export interface OpenResultMessage {
  type: 'open-result';
  reqId: string;
  ok: boolean;
  error?: string;
}

export interface SelectionMessage {
  type: 'selection';
  /** Currently selected element ids on the live client. */
  ids: string[];
}

export interface ViewportResultMessage {
  type: 'viewport-result';
  reqId: string;
  ok: boolean;
  error?: string;
}

export type ClientMessage =
  | HelloMessage
  | SubscribeMessage
  | UpdateMessage
  | LeaseMessage
  | ReleaseMessage
  | AckMessage
  | SyncMessage
  | PingMessage
  | OpenResultMessage
  | SelectionMessage
  | ViewportResultMessage;

// ---------------------------------------------------------------- server -> client

export interface HelloOkMessage {
  type: 'hello-ok';
  clientId: string;
  role: WsRole;
  ws: string;
  scopes: string[];
  write: boolean;
  protocol: 1;
}

export interface StateMessage {
  type: 'state';
  ws: string;
  doc: string;
  target: Target;
  rev: number;
  etag: string;
  scene: WireScene;
  title?: string;
  source?: string;
  reason?: 'subscribe' | 'update' | 'mcp' | 'external' | 'resync';
  lease?: LeaseInfo | null;
  /** True when the origin already has this revision (no need to re-apply). */
  echo?: boolean;
}

export interface AckResponseMessage {
  type: 'ack';
  seq: number;
  rev: number;
  etag: string;
}

export interface ConflictMessage {
  type: 'conflict';
  rev: number;
  etag: string;
  scene: WireScene;
  baseRev: number;
}

export interface BusyMessage {
  type: 'busy';
  holder: string;
  until: number;
}

export interface LeaseUpdateMessage {
  type: 'lease';
  holder: string | null;
  until?: number;
}

export interface ApplyMessage {
  type: 'apply';
  rev: number;
  etag: string;
  ws: string;
  doc: string;
  scene: WireScene;
  /** Hint for the plugin: open the note in an Excalidraw view after applying. */
  open?: boolean;
}

export interface DetachMessage {
  type: 'detach';
  reason: string;
  rev?: number;
}

export interface OpenMessage {
  type: 'open';
  reqId: string;
  ws: string;
  doc: string;
  target: Target;
  rev: number;
  etag: string;
  scene: WireScene;
}

export interface ViewportView {
  fit?: boolean;
  ids?: string[];
  zoom?: number;
  scrollX?: number;
  scrollY?: number;
}

export interface ViewportMessage {
  type: 'viewport';
  reqId: string;
  view: ViewportView;
}

export interface ErrorMessage {
  type: 'error';
  code: string;
  message: string;
  reqId?: string;
}

export interface PongMessage {
  type: 'pong';
  t?: number;
}

export type ServerMessage =
  | HelloOkMessage
  | StateMessage
  | AckResponseMessage
  | ConflictMessage
  | BusyMessage
  | LeaseUpdateMessage
  | ApplyMessage
  | DetachMessage
  | OpenMessage
  | ViewportMessage
  | ErrorMessage
  | PongMessage;

// ---------------------------------------------------------------- parsing helpers

export function encodeWsMessage(msg: ClientMessage | ServerMessage): string {
  return JSON.stringify(msg);
}

/** Parse and lightly validate a client frame. Returns null for malformed frames. */
export function parseClientMessage(raw: unknown): ClientMessage | null {
  if (typeof raw !== 'string' || raw.length > 32 * 1024 * 1024) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(data) || typeof data.type !== 'string') return null;
  switch (data.type) {
    case 'hello': {
      if (data.v !== WS_PROTOCOL_VERSION) return null;
      if (data.role !== 'browser' && data.role !== 'obsidian') return null;
      if (typeof data.ws !== 'string' || data.ws.length === 0 || data.ws.length > 64) return null;
      if (data.doc !== undefined && (typeof data.doc !== 'string' || data.doc.length > 512)) return null;
      if (data.target !== undefined && !['browser', 'obsidian', 'both'].includes(data.target)) return null;
      return data as unknown as HelloMessage;
    }
    case 'subscribe':
      if (typeof data.doc !== 'string' || data.doc.length === 0 || data.doc.length > 512) return null;
      if (data.target !== undefined && !['browser', 'obsidian', 'both'].includes(data.target)) return null;
      return data as unknown as SubscribeMessage;
    case 'update':
      if (typeof data.seq !== 'number' || typeof data.baseRev !== 'number' || !isObj(data.scene) || !Array.isArray(data.scene.elements)) return null;
      return data as unknown as UpdateMessage;
    case 'lease':
      return data as unknown as LeaseMessage;
    case 'release':
      return { type: 'release' };
    case 'ack':
      if (typeof data.rev !== 'number' || typeof data.ok !== 'boolean') return null;
      return data as unknown as AckMessage;
    case 'sync':
      return { type: 'sync' };
    case 'ping':
      return data as unknown as PingMessage;
    case 'open-result':
      if (typeof data.reqId !== 'string' || typeof data.ok !== 'boolean') return null;
      return data as unknown as OpenResultMessage;
    case 'selection': {
      if (!Array.isArray(data.ids) || data.ids.length > 500) return null;
      if (data.ids.some((id: unknown) => typeof id !== 'string' || id.length === 0 || id.length > 200)) return null;
      return { type: 'selection', ids: [...new Set(data.ids as string[])] };
    }
    case 'viewport-result':
      if (typeof data.reqId !== 'string' || data.reqId.length === 0 || data.reqId.length > 128 || typeof data.ok !== 'boolean') return null;
      if (data.error !== undefined && (typeof data.error !== 'string' || data.error.length > 500)) return null;
      return { type: 'viewport-result', reqId: data.reqId, ok: data.ok, ...(typeof data.error === 'string' ? { error: data.error } : {}) };
    default:
      return null;
  }
}

export function parseServerMessage(raw: unknown): ServerMessage | null {
  if (typeof raw !== 'string') return null;
  try {
    const data = JSON.parse(raw);
    if (!isObj(data) || typeof data.type !== 'string') return null;
    return data as unknown as ServerMessage;
  } catch {
    return null;
  }
}

/** Target -> storage kind. `browser` uses <doc>.excalidraw; `obsidian`/`both` use <doc>.excalidraw.md (both also mirrors .excalidraw). */
export function targetKind(target: Target): DocKind {
  return target === 'browser' ? 'json' : 'note';
}

export function targetMirrorsJson(target: Target): boolean {
  return target === 'both';
}
