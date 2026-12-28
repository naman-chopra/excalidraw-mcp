// Server configuration: defaults, JSON file, environment overrides.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface WorkspaceConfig {
  root: string;
  readOnly: boolean;
  quotaBytes: number;
  maxDocs: number;
}

export interface TlsConfig {
  cert: string;
  key: string;
}

export interface SyncConfig {
  /** How long to wait for the Obsidian plugin to apply an update before falling back to an atomic file write. */
  pluginAckTimeoutMs: number;
  /** How long `open` waits for the Obsidian plugin to finish opening a note (cold view load); max 15000 ms. */
  openTimeoutMs: number;
  /** Default browser/plugin writer lease TTL. */
  leaseTtlMs: number;
  /** Extra grace after lease expiry before another writer may take over. */
  leaseGraceMs: number;
  /** Heartbeat ping interval for WebSocket clients. */
  pingIntervalMs: number;
}

export interface ExportConfig {
  workerPath?: string;
  timeoutMs: number;
  idleMs: number;
  scaleMax: number;
  maxDimension: number;
  /** Embed bundled fonts into SVG output as base64 @font-face (self-contained SVG). */
  embedFonts: boolean;
}

export interface LimitsConfig {
  maxBodyBytes: number;
  maxSceneBytes: number;
  maxElements: number;
  maxSessions: number;
  sessionTtlMs: number;
  maxWsClients: number;
  maxMessageBytes: number;
}

export interface ServerConfig {
  host: string;
  port: number;
  tls?: TlsConfig;
  /** Allow plain HTTP when no TLS is configured (loopback/dev only). */
  allowHttp: boolean;
  dataDir: string;
  uiDir?: string;
  workspaces: Record<string, WorkspaceConfig>;
  presetsDirs: string[];
  /** Extra hostnames accepted in Host headers (defaults cover host/port, localhost, loopback). */
  allowedHosts?: string[];
  /** Extra allowed browser Origins for CORS (defaults cover this server's own origin). */
  allowedOrigins?: string[];
  limits: LimitsConfig;
  sync: SyncConfig;
  export: ExportConfig;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K] };

export const DEFAULT_PORT = 7823;
export const DEFAULT_DATA_DIR = path.join(os.homedir(), '.excalidraw-mcp');
export const DEFAULT_WORKSPACE_ROOT = path.join(os.homedir(), 'Excalidraw');
export const CONFIG_BASENAME = 'config.json';

const MIB = 1024 * 1024;

export function defaultConfig(): ServerConfig {
  return {
    host: '127.0.0.1',
    port: DEFAULT_PORT,
    allowHttp: false,
    dataDir: DEFAULT_DATA_DIR,
    workspaces: {
      default: { root: DEFAULT_WORKSPACE_ROOT, readOnly: false, quotaBytes: 100 * MIB, maxDocs: 1000 },
    },
    presetsDirs: [],
    limits: {
      maxBodyBytes: 4 * MIB,
      maxSceneBytes: 2 * MIB,
      maxElements: 5000,
      maxSessions: 128,
      sessionTtlMs: 30 * 60 * 1000,
      maxWsClients: 64,
      maxMessageBytes: 8 * MIB,
    },
    sync: { pluginAckTimeoutMs: 5000, openTimeoutMs: 10_000, leaseTtlMs: 30_000, leaseGraceMs: 5000, pingIntervalMs: 30_000 },
    export: { timeoutMs: 20_000, idleMs: 45_000, scaleMax: 4, maxDimension: 16_384, embedFonts: true },
    logLevel: 'info',
  };
}

export class ConfigError extends Error {}

function parseSize(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.floor(v);
  if (typeof v === 'string') {
    const m = /^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib)?$/i.exec(v.trim());
    if (m) {
      const n = parseFloat(m[1]!);
      const unit = (m[2] ?? 'b').toLowerCase();
      const mult = unit === 'gb' || unit === 'gib' ? 1024 ** 3 : unit === 'mb' || unit === 'mib' ? 1024 ** 2 : unit === 'kb' || unit === 'kib' ? 1024 : 1;
      return Math.floor(n * mult);
    }
  }
  throw new ConfigError(`Invalid byte size: ${JSON.stringify(v)}`);
}

function parseDuration(v: unknown, label: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.floor(v);
  if (typeof v === 'string') {
    const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i.exec(v.trim());
    if (m) {
      const n = parseFloat(m[1]!);
      const unit = (m[2] ?? 'ms').toLowerCase();
      return Math.floor(n * (unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : unit === 's' ? 1000 : 1));
    }
  }
  throw new ConfigError(`Invalid duration for ${label}: ${JSON.stringify(v)}`);
}

function resolveFrom(baseDir: string, p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return path.isAbsolute(p) ? p : path.resolve(baseDir, p);
}

export interface LoadConfigOptions {
  configPath?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
  overrides?: {
    host?: string;
    port?: number;
    http?: boolean;
    dataDir?: string;
    tlsCert?: string;
    tlsKey?: string;
    logLevel?: 'debug' | 'info' | 'warn' | 'error';
    uiDir?: string;
    workerPath?: string;
  };
}

/** Locate the config file for a command: explicit path → env → dataDir/config.json → cwd/config.json. */
export function findConfigPath(opts: { configPath?: string; env?: Record<string, string | undefined>; cwd?: string } = {}): string | undefined {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const explicit = opts.configPath ?? env.EXCALIDRAW_MCP_CONFIG;
  if (explicit) {
    const p = resolveFrom(cwd, explicit);
    if (!fs.existsSync(p)) throw new ConfigError(`Config file not found: ${p}`);
    return p;
  }
  const dataDir = env.EXCALIDRAW_MCP_DATA_DIR ? resolveFrom(cwd, env.EXCALIDRAW_MCP_DATA_DIR) : DEFAULT_DATA_DIR;
  for (const candidate of [path.join(dataDir, CONFIG_BASENAME), path.join(cwd, CONFIG_BASENAME)]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

/**
 * Resolve configuration from defaults ← config file ← environment ← CLI
 * overrides. Throws ConfigError with an actionable message on bad input.
 */
export function loadConfig(opts: LoadConfigOptions = {}): ServerConfig {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const cfg = defaultConfig();
  const configPath = findConfigPath({ configPath: opts.configPath, env, cwd });
  let fileBase = cwd;
  let raw: Record<string, any> = {};
  if (configPath) {
    fileBase = path.dirname(configPath);
    let text: string;
    try {
      text = fs.readFileSync(configPath, 'utf8');
    } catch (err) {
      throw new ConfigError(`Cannot read config ${configPath}: ${(err as Error).message}`);
    }
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new ConfigError(`Config ${configPath} is not valid JSON: ${(err as Error).message}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`Config ${configPath} must be a JSON object`);
  }

  // Data dir first so defaults can resolve relative to it.
  if (raw.dataDir !== undefined) {
    if (typeof raw.dataDir !== 'string' || !raw.dataDir) throw new ConfigError('config.dataDir must be a non-empty string');
    cfg.dataDir = resolveFrom(fileBase, raw.dataDir);
  }
  if (env.EXCALIDRAW_MCP_DATA_DIR) cfg.dataDir = resolveFrom(cwd, env.EXCALIDRAW_MCP_DATA_DIR);
  if (opts.overrides?.dataDir) cfg.dataDir = path.resolve(cwd, opts.overrides.dataDir);

  if (raw.host !== undefined) {
    if (typeof raw.host !== 'string' || !raw.host) throw new ConfigError('config.host must be a non-empty string');
    cfg.host = raw.host;
  }
  if (env.EXCALIDRAW_MCP_HOST) cfg.host = env.EXCALIDRAW_MCP_HOST;
  if (opts.overrides?.host) cfg.host = opts.overrides.host;

  if (raw.port !== undefined) {
    if (!Number.isInteger(raw.port) || raw.port < 0 || raw.port > 65535) throw new ConfigError('config.port must be an integer 0-65535');
    cfg.port = raw.port;
  }
  if (env.EXCALIDRAW_MCP_PORT !== undefined) {
    const port = Number(env.EXCALIDRAW_MCP_PORT);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError('EXCALIDRAW_MCP_PORT must be an integer 0-65535');
    cfg.port = port;
  }
  if (opts.overrides?.port !== undefined) cfg.port = opts.overrides.port;

  // TLS from file config (paths relative to the config file), env, CLI.
  const tlsRaw = raw.tls;
  if (tlsRaw !== undefined && tlsRaw !== null) {
    if (typeof tlsRaw !== 'object' || Array.isArray(tlsRaw)) throw new ConfigError('config.tls must be an object {cert, key}');
    if (typeof tlsRaw.cert !== 'string' || typeof tlsRaw.key !== 'string') throw new ConfigError('config.tls requires string cert and key paths');
    cfg.tls = { cert: resolveFrom(fileBase, tlsRaw.cert), key: resolveFrom(fileBase, tlsRaw.key) };
  }
  if (env.EXCALIDRAW_MCP_TLS_CERT && env.EXCALIDRAW_MCP_TLS_KEY) {
    cfg.tls = { cert: resolveFrom(cwd, env.EXCALIDRAW_MCP_TLS_CERT), key: resolveFrom(cwd, env.EXCALIDRAW_MCP_TLS_KEY) };
  }
  if (opts.overrides?.tlsCert || opts.overrides?.tlsKey) {
    if (!opts.overrides.tlsCert || !opts.overrides.tlsKey) throw new ConfigError('Both --tls-cert and --tls-key are required together');
    cfg.tls = { cert: path.resolve(cwd, opts.overrides.tlsCert), key: path.resolve(cwd, opts.overrides.tlsKey) };
  }
  if (raw.allowHttp !== undefined) {
    if (typeof raw.allowHttp !== 'boolean') throw new ConfigError('config.allowHttp must be boolean');
    cfg.allowHttp = raw.allowHttp;
  }
  if (opts.overrides?.http) cfg.allowHttp = true;

  if (raw.uiDir !== undefined) {
    if (typeof raw.uiDir !== 'string') throw new ConfigError('config.uiDir must be a string');
    cfg.uiDir = resolveFrom(fileBase, raw.uiDir);
  }
  if (env.EXCALIDRAW_MCP_UI_DIR) cfg.uiDir = resolveFrom(cwd, env.EXCALIDRAW_MCP_UI_DIR);
  if (opts.overrides?.uiDir) cfg.uiDir = path.resolve(cwd, opts.overrides.uiDir);

  // Workspaces.
  if (raw.workspaces !== undefined) {
    if (!raw.workspaces || typeof raw.workspaces !== 'object' || Array.isArray(raw.workspaces)) {
      throw new ConfigError('config.workspaces must be an object keyed by workspace alias');
    }
    const workspaces: Record<string, WorkspaceConfig> = {};
    for (const [alias, w] of Object.entries(raw.workspaces as Record<string, any>)) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(alias)) throw new ConfigError(`Invalid workspace alias "${alias}" (use [a-zA-Z0-9_-], max 32 chars)`);
      if (!w || typeof w !== 'object' || typeof w.root !== 'string' || !w.root) throw new ConfigError(`workspace "${alias}": root path is required`);
      const root = path.resolve(resolveFrom(fileBase, w.root));
      workspaces[alias] = {
        root,
        readOnly: w.readOnly === true,
        quotaBytes: w.quotaBytes !== undefined ? parseSize(w.quotaBytes)! : 100 * MIB,
        maxDocs: w.maxDocs !== undefined ? Number(w.maxDocs) : 1000,
      };
      if (!Number.isFinite(workspaces[alias]!.maxDocs) || workspaces[alias]!.maxDocs < 1) throw new ConfigError(`workspace "${alias}": maxDocs must be a positive number`);
    }
    cfg.workspaces = workspaces;
  }
  if (Object.keys(cfg.workspaces).length === 0) throw new ConfigError('At least one workspace must be configured (e.g. {"default": {"root": "~/Excalidraw"}})');

  if (raw.presetsDirs !== undefined) {
    if (!Array.isArray(raw.presetsDirs) || raw.presetsDirs.some((p) => typeof p !== 'string')) throw new ConfigError('config.presetsDirs must be an array of directory paths');
    cfg.presetsDirs = raw.presetsDirs.map((p: string) => resolveFrom(fileBase, p));
  }
  if (env.EXCALIDRAW_MCP_PRESETS_DIR) {
    cfg.presetsDirs = env.EXCALIDRAW_MCP_PRESETS_DIR.split(path.delimiter).filter(Boolean).map((p) => resolveFrom(cwd, p));
  }
  if (raw.allowedHosts !== undefined) {
    if (!Array.isArray(raw.allowedHosts) || raw.allowedHosts.some((h) => typeof h !== 'string')) throw new ConfigError('config.allowedHosts must be an array of hostnames');
    cfg.allowedHosts = raw.allowedHosts;
  }
  if (raw.allowedOrigins !== undefined) {
    if (!Array.isArray(raw.allowedOrigins) || raw.allowedOrigins.some((o) => typeof o !== 'string')) throw new ConfigError('config.allowedOrigins must be an array of origins');
    cfg.allowedOrigins = raw.allowedOrigins;
  }

  const lim = raw.limits ?? {};
  if (typeof lim !== 'object' || Array.isArray(lim)) throw new ConfigError('config.limits must be an object');
  if (lim.maxBodyBytes !== undefined) cfg.limits.maxBodyBytes = parseSize(lim.maxBodyBytes)!;
  if (lim.maxSceneBytes !== undefined) cfg.limits.maxSceneBytes = parseSize(lim.maxSceneBytes)!;
  if (lim.maxElements !== undefined) cfg.limits.maxElements = Number(lim.maxElements);
  if (lim.maxSessions !== undefined) cfg.limits.maxSessions = Number(lim.maxSessions);
  if (lim.sessionTtlMs !== undefined) cfg.limits.sessionTtlMs = parseDuration(lim.sessionTtlMs, 'limits.sessionTtlMs')!;
  if (lim.maxWsClients !== undefined) cfg.limits.maxWsClients = Number(lim.maxWsClients);
  if (lim.maxMessageBytes !== undefined) cfg.limits.maxMessageBytes = parseSize(lim.maxMessageBytes)!;
  if (env.EXCALIDRAW_MCP_MAX_BODY_BYTES) cfg.limits.maxBodyBytes = parseSize(env.EXCALIDRAW_MCP_MAX_BODY_BYTES)!;
  for (const k of ['maxElements', 'maxSessions', 'maxWsClients'] as const) {
    if (!Number.isFinite(cfg.limits[k]) || cfg.limits[k] < 1) throw new ConfigError(`limits.${k} must be a positive number`);
  }
  if (cfg.limits.maxSceneBytes > cfg.limits.maxBodyBytes) cfg.limits.maxBodyBytes = cfg.limits.maxSceneBytes + 256 * 1024;

  const sync = raw.sync ?? {};
  if (typeof sync !== 'object' || Array.isArray(sync)) throw new ConfigError('config.sync must be an object');
  if (sync.pluginAckTimeoutMs !== undefined) cfg.sync.pluginAckTimeoutMs = parseDuration(sync.pluginAckTimeoutMs, 'sync.pluginAckTimeoutMs')!;
  if (sync.openTimeoutMs !== undefined) cfg.sync.openTimeoutMs = parseDuration(sync.openTimeoutMs, 'sync.openTimeoutMs')!;
  if (!Number.isFinite(cfg.sync.openTimeoutMs) || cfg.sync.openTimeoutMs <= 0) {
    throw new ConfigError('sync.openTimeoutMs must be a positive duration');
  }
  if (sync.leaseTtlMs !== undefined) cfg.sync.leaseTtlMs = parseDuration(sync.leaseTtlMs, 'sync.leaseTtlMs')!;
  if (sync.leaseGraceMs !== undefined) cfg.sync.leaseGraceMs = parseDuration(sync.leaseGraceMs, 'sync.leaseGraceMs')!;
  if (sync.pingIntervalMs !== undefined) cfg.sync.pingIntervalMs = parseDuration(sync.pingIntervalMs, 'sync.pingIntervalMs')!;

  const exp = raw.export ?? {};
  if (typeof exp !== 'object' || Array.isArray(exp)) throw new ConfigError('config.export must be an object');
  if (exp.workerPath !== undefined) {
    if (typeof exp.workerPath !== 'string') throw new ConfigError('export.workerPath must be a string');
    cfg.export.workerPath = resolveFrom(fileBase, exp.workerPath);
  }
  if (env.EXCALIDRAW_MCP_WORKER) cfg.export.workerPath = resolveFrom(cwd, env.EXCALIDRAW_MCP_WORKER);
  if (opts.overrides?.workerPath) cfg.export.workerPath = path.resolve(cwd, opts.overrides.workerPath);
  if (exp.timeoutMs !== undefined) cfg.export.timeoutMs = parseDuration(exp.timeoutMs, 'export.timeoutMs')!;
  if (exp.idleMs !== undefined) cfg.export.idleMs = parseDuration(exp.idleMs, 'export.idleMs')!;
  if (exp.scaleMax !== undefined) cfg.export.scaleMax = Number(exp.scaleMax);
  if (exp.maxDimension !== undefined) cfg.export.maxDimension = Number(exp.maxDimension);
  if (exp.embedFonts !== undefined) cfg.export.embedFonts = exp.embedFonts === true;
  if (!Number.isFinite(cfg.export.scaleMax) || cfg.export.scaleMax <= 0 || cfg.export.scaleMax > 16) {
    throw new ConfigError('export.scaleMax must be a finite number between 0 and 16');
  }
  if (!Number.isFinite(cfg.export.maxDimension) || cfg.export.maxDimension < 16 || cfg.export.maxDimension > 65_536) {
    throw new ConfigError('export.maxDimension must be a finite number between 16 and 65536');
  }

  if (raw.logLevel !== undefined) {
    if (!['debug', 'info', 'warn', 'error'].includes(raw.logLevel)) throw new ConfigError('config.logLevel must be debug|info|warn|error');
    cfg.logLevel = raw.logLevel;
  }
  if (env.EXCALIDRAW_MCP_LOG_LEVEL) {
    if (!['debug', 'info', 'warn', 'error'].includes(env.EXCALIDRAW_MCP_LOG_LEVEL)) throw new ConfigError('EXCALIDRAW_MCP_LOG_LEVEL must be debug|info|warn|error');
    cfg.logLevel = env.EXCALIDRAW_MCP_LOG_LEVEL as ServerConfig['logLevel'];
  }
  if (opts.overrides?.logLevel) cfg.logLevel = opts.overrides.logLevel;

  return cfg;
}

/** Validate cross-field rules. Call after loadConfig. */
export function validateConfig(cfg: ServerConfig): void {
  if (cfg.tls) {
    for (const [label, p] of [['tls.cert', cfg.tls.cert], ['tls.key', cfg.tls.key]] as const) {
      if (!fs.existsSync(p)) throw new ConfigError(`${label} file not found: ${p}`);
    }
  } else if (!cfg.allowHttp) {
    throw new ConfigError(
      'No TLS certificate configured. Provide tls.cert/tls.key (config, --tls-cert/--tls-key, or EXCALIDRAW_MCP_TLS_CERT/KEY), ' +
        'generate a local certificate with "excalidraw-mcp cert", or pass --http only for loopback development.',
    );
  }
  if (!cfg.tls && cfg.allowHttp) {
    const loopback = cfg.host === '127.0.0.1' || cfg.host === 'localhost' || cfg.host === '::1';
    if (!loopback) {
      throw new ConfigError(`Refusing plain HTTP on non-loopback host "${cfg.host}". Configure TLS or bind to 127.0.0.1.`);
    }
  }
  for (const [alias, w] of Object.entries(cfg.workspaces)) {
    if (!fs.existsSync(w.root)) {
      // Workspace roots are created on demand only for the implicit default; explicit ones must exist or be creatable.
      try {
        fs.mkdirSync(w.root, { recursive: true });
      } catch (err) {
        throw new ConfigError(`workspace "${alias}": cannot create root ${w.root}: ${(err as Error).message}`);
      }
    }
    if (!fs.statSync(w.root).isDirectory()) throw new ConfigError(`workspace "${alias}": root is not a directory: ${w.root}`);
  }
  if (!Number.isFinite(cfg.port) || cfg.port < 0 || cfg.port > 65535) throw new ConfigError('port must be 0-65535');
}

/** Directory containing the built browser UI, if present. */
export function defaultUiDir(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/cli.js -> packages/browser/dist ; src/config.ts -> packages/browser/dist
  const candidates = [
    path.resolve(here, '../../browser/dist'),
    path.resolve(here, '../../../browser/dist'),
  ];
  return candidates.find((c) => fs.existsSync(path.join(c, 'index.html')));
}

/** Default export worker bundle, if present. */
export function defaultWorkerPath(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../export-worker/dist/worker.js'),
    path.resolve(here, '../../../export-worker/dist/worker.js'),
  ];
  return candidates.find((c) => fs.existsSync(c));
}
