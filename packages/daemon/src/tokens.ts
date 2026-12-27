// Bearer token store. Raw tokens are never persisted or logged: only a
// per-token-salted scrypt hash is stored in tokens.json (mode 0600).
// Token format: exm_<id>_<secret>, id is a lookup key (not a secret).
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { writePrivateJson } from './atomic.ts';

export type Scope = 'read' | 'write' | 'admin';
export const ALL_SCOPES: Scope[] = ['read', 'write', 'admin'];

export interface TokenRecord {
  id: string;
  name: string;
  scopes: Scope[];
  /** Workspace aliases this token may use, or "*" for all. */
  workspaces: string[] | '*';
  hash: string;
  createdAt: string;
  expiresAt?: string;
  disabled?: boolean;
}

export interface TokenFile {
  version: 1;
  tokens: TokenRecord[];
}

export interface AuthInfo {
  tokenId: string;
  name: string;
  scopes: Scope[];
  workspaces: string[] | '*';
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export function hashTokenSecret(secret: string, salt?: Buffer): string {
  const useSalt = salt ?? crypto.randomBytes(16);
  const hash = crypto.scryptSync(secret, useSalt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${useSalt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyTokenSecret(secret: string, encoded: string): boolean {
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N < 1024 || N > 1 << 20 || r < 1 || r > 32 || p < 1 || p > 16) return false;
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(parts[4]!, 'base64');
    expected = Buffer.from(parts[5]!, 'base64');
  } catch {
    return false;
  }
  if (expected.length !== KEY_LEN) return false;
  let actual: Buffer;
  try {
    actual = crypto.scryptSync(secret, salt, KEY_LEN, { N, r, p, maxmem: SCRYPT_MAXMEM });
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function randomId(): string {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) out += ID_ALPHABET[bytes[i]! % ID_ALPHABET.length];
  return out;
}

function normalizeScopes(scopes: string[]): Scope[] {
  const set = new Set<Scope>();
  for (const s of scopes) {
    if (s === 'admin') {
      set.add('admin');
      set.add('write');
      set.add('read');
    } else if (s === 'write') {
      set.add('write');
      set.add('read');
    } else if (s === 'read') {
      set.add('read');
    } else {
      throw new Error(`Unknown scope "${s}" (expected read, write, admin)`);
    }
  }
  if (set.size === 0) throw new Error('At least one scope is required');
  return [...set];
}

export interface CreateTokenInput {
  name: string;
  scopes: string[];
  workspaces?: string[] | '*';
  expiresAt?: string;
}

export class TokenStore {
  private tokens: TokenRecord[] = [];
  private cache = new Map<string, { info: AuthInfo; expires: number }>();
  private loaded = false;
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async load(): Promise<void> {
    this.loaded = true;
    this.cache.clear();
    try {
      const text = await fsp.readFile(this.filePath, 'utf8');
      const raw = JSON.parse(text);
      if (!raw || raw.version !== 1 || !Array.isArray(raw.tokens)) throw new Error('unrecognized tokens.json format');
      this.tokens = raw.tokens.filter((t: any) => t && typeof t.id === 'string' && typeof t.hash === 'string');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.tokens = [];
        return;
      }
      if ((err as SyntaxError).name === 'SyntaxError' || (err as Error).message === 'unrecognized tokens.json format') {
        throw new Error(`Token file ${this.filePath} is corrupt: ${(err as Error).message}`);
      }
      throw err;
    }
    try {
      const st = await fsp.stat(this.filePath);
      if ((st.mode & 0o077) !== 0) await fsp.chmod(this.filePath, 0o600);
    } catch {
      /* best effort on platforms without POSIX modes */
    }
  }

  private ensureLoaded(): void {
    if (!this.loaded) {
      // Synchronous fallback for callers that did not await load().
      try {
        const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        this.tokens = Array.isArray(raw.tokens) ? raw.tokens : [];
      } catch {
        this.tokens = [];
      }
      this.loaded = true;
    }
  }

  private async save(): Promise<void> {
    const file: TokenFile = { version: 1, tokens: this.tokens };
    await writePrivateJson(this.filePath, file);
  }

  list(): Array<Omit<TokenRecord, 'hash'>> {
    this.ensureLoaded();
    return this.tokens.map(({ hash: _hash, ...rest }) => rest);
  }

  async create(input: CreateTokenInput): Promise<{ token: string; record: Omit<TokenRecord, 'hash'> }> {
    this.ensureLoaded();
    const name = input.name?.trim();
    if (!name || name.length > 80) throw new Error('Token name is required (max 80 chars)');
    const scopes = normalizeScopes(input.scopes);
    const workspaces = input.workspaces === undefined || input.workspaces === '*' ? '*' : input.workspaces;
    if (Array.isArray(workspaces) && (workspaces.length === 0 || workspaces.some((w) => !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(w)))) {
      throw new Error('workspaces must be "*" or a list of workspace aliases');
    }
    if (input.expiresAt !== undefined && Number.isNaN(Date.parse(input.expiresAt))) throw new Error('expiresAt must be an ISO date');
    let id = randomId();
    while (this.tokens.some((t) => t.id === id)) id = randomId();
    const secret = crypto.randomBytes(32).toString('base64url');
    const record: TokenRecord = {
      id,
      name,
      scopes,
      workspaces,
      hash: hashTokenSecret(secret),
      createdAt: new Date().toISOString(),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    };
    this.tokens.push(record);
    await this.save();
    this.cache.clear();
    const { hash: _hash, ...publicRecord } = record;
    return { token: `exm_${id}_${secret}`, record: publicRecord };
  }

  async revoke(id: string): Promise<boolean> {
    this.ensureLoaded();
    const before = this.tokens.length;
    this.tokens = this.tokens.filter((t) => t.id !== id);
    if (this.tokens.length === before) return false;
    await this.save();
    this.cache.clear();
    return true;
  }

  async setDisabled(id: string, disabled: boolean): Promise<boolean> {
    this.ensureLoaded();
    const rec = this.tokens.find((t) => t.id === id);
    if (!rec) return false;
    rec.disabled = disabled || undefined;
    await this.save();
    this.cache.clear();
    return true;
  }

  /** Verify a bearer token. Returns null when invalid, disabled or expired. */
  authenticate(token: string | undefined | null): AuthInfo | null {
    this.ensureLoaded();
    if (!token || typeof token !== 'string' || token.length > 200) return null;
    const m = /^exm_([a-z0-9]{8})_([A-Za-z0-9_-]{20,})$/.exec(token);
    if (!m) return null;
    const id = m[1]!;
    const rec = this.tokens.find((t) => t.id === id);
    if (!rec || rec.disabled) return null;
    if (rec.expiresAt && Date.parse(rec.expiresAt) < Date.now()) return null;
    const cacheKey = crypto.createHash('sha256').update(token).digest('hex');
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expires > Date.now() && cached.info.tokenId === id) return cached.info;
    if (!verifyTokenSecret(m[2]!, rec.hash)) return null;
    const info: AuthInfo = { tokenId: rec.id, name: rec.name, scopes: [...rec.scopes], workspaces: rec.workspaces };
    if (this.cache.size > 500) this.cache.clear();
    this.cache.set(cacheKey, { info, expires: Date.now() + 5 * 60 * 1000 });
    return info;
  }
}

export function hasScope(auth: AuthInfo | null | undefined, scope: Scope): boolean {
  if (!auth) return false;
  if (auth.scopes.includes('admin')) return true;
  if (scope === 'read') return auth.scopes.includes('read') || auth.scopes.includes('write');
  return auth.scopes.includes(scope);
}

export function canAccessWorkspace(auth: AuthInfo | null | undefined, ws: string): boolean {
  if (!auth) return false;
  if (auth.workspaces === '*') return true;
  return auth.workspaces.includes(ws);
}

/** Generate a bootstrap admin token when the store is empty. */
export async function ensureAdminToken(store: TokenStore): Promise<{ token: string; record: Omit<TokenRecord, 'hash'> } | null> {
  await store.load();
  if (store.list().some((t) => t.scopes.includes('admin') && !t.disabled)) return null;
  if (store.list().length > 0) return null;
  return store.create({ name: 'bootstrap-admin', scopes: ['admin'], workspaces: '*' });
}

export function tokensFilePath(dataDir: string): string {
  return path.join(dataDir, 'tokens.json');
}
