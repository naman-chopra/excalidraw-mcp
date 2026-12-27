// Application wiring + lifecycle: config → stores/managers → HTTP(S) server.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { PresetRegistry, ToolError } from '@excalidraw-mcp/core';
import { defaultUiDir, defaultWorkerPath, validateConfig, type ServerConfig } from './config.ts';
import { createLogger, type Logger } from './logger.ts';
import { TokenStore, tokensFilePath } from './tokens.ts';
import { WorkspaceManager } from './workspaces.ts';
import { DocManager } from './docs.ts';
import { ExportPool } from './exporter.ts';
import { McpService } from './mcp.ts';
import { WsHub } from './ws.ts';
import { createHttpHandler, type RequestHandler } from './http.ts';
import { TOOL_HANDLERS, type ToolContext } from './tools.ts';
import type { AuthInfo } from './tokens.ts';

export interface App {
  config: ServerConfig;
  log: Logger;
  tokens: TokenStore;
  workspaces: WorkspaceManager;
  docs: DocManager;
  presets: PresetRegistry;
  exporter: ExportPool;
  mcp: McpService;
  ws: WsHub;
  handler: RequestHandler;
  uiDir?: string;
  getOrigin: () => string;
  setOrigin: (origin: string) => void;
  startedAt: number;
}

export interface RunningApp extends App {
  server: http.Server | https.Server;
  port: number;
  origin: string;
  close: () => Promise<void>;
}

export async function loadPresets(cfg: ServerConfig, log: Logger): Promise<PresetRegistry> {
  const registry = new PresetRegistry();
  for (const dir of cfg.presetsDirs) {
    let entries: string[];
    try {
      entries = (await fsp.readdir(dir)).filter((f) => f.toLowerCase().endsWith('.json')).sort();
    } catch (err) {
      registry.warnings.push(`presets dir ${dir}: ${(err as Error).message}`);
      log.warn('presets directory unreadable', { dir, error: (err as Error).message });
      continue;
    }
    for (const file of entries) {
      const full = path.join(dir, file);
      try {
        const text = await fsp.readFile(full, 'utf8');
        registry.register(JSON.parse(text), full);
        log.info('loaded user preset', { file: full });
      } catch (err) {
        registry.warnings.push(`${file}: ${(err as Error).message}`);
        log.warn('invalid user preset skipped', { file: full, error: (err as Error).message });
      }
    }
  }
  for (const w of registry.warnings) log.warn('preset warning', { warning: w });
  return registry;
}

export async function createApp(cfg: ServerConfig, opts: { log?: Logger } = {}): Promise<App> {
  const log = opts.log ?? createLogger({ level: cfg.logLevel });
  validateConfig(cfg);
  await fsp.mkdir(cfg.dataDir, { recursive: true, mode: 0o700 });

  const tokens = new TokenStore(tokensFilePath(cfg.dataDir));
  await tokens.load();

  const workspaces = new WorkspaceManager(cfg.workspaces, log.child({ mod: 'workspaces' }));
  const presets = await loadPresets(cfg, log.child({ mod: 'presets' }));
  const docs = new DocManager({ config: cfg, workspaces, logger: log.child({ mod: 'docs' }) });
  const exporter = new ExportPool(cfg, log.child({ mod: 'export' }));

  let originValue = '';
  const getOrigin = () => originValue;
  const setOrigin = (o: string) => {
    originValue = o;
  };

  const ws = new WsHub({ config: cfg, docs, tokens, log: log.child({ mod: 'ws' }) });

  const runTool = async (name: string, args: Record<string, any>, auth: AuthInfo, o: { signal?: AbortSignal; sessionId: string }): Promise<Record<string, unknown>> => {
    const handler = TOOL_HANDLERS[name];
    if (!handler) throw new ToolError('unknown_tool', `Unknown tool "${name}"`, 404);
    const ctx: ToolContext = {
      config: cfg,
      workspaces,
      docs,
      presets,
      exporter,
      log: log.child({ mod: 'tools', tool: name }),
      auth,
      ...(o.signal ? { signal: o.signal } : {}),
      origin: getOrigin(),
    };
    return handler(args, ctx);
  };

  const mcp = new McpService({
    maxSessions: cfg.limits.maxSessions,
    sessionTtlMs: cfg.limits.sessionTtlMs,
    log: log.child({ mod: 'mcp' }),
    runTool,
  });

  const uiDir = cfg.uiDir && fs.existsSync(path.join(cfg.uiDir, 'index.html')) ? cfg.uiDir : defaultUiDir();
  const handler = createHttpHandler({
    config: cfg,
    log: log.child({ mod: 'http' }),
    tokens,
    workspaces,
    docs,
    mcp,
    ws,
    ...(uiDir ? { uiDir } : {}),
    origin: getOrigin,
    startedAt: Date.now(),
  });

  return {
    config: cfg,
    log,
    tokens,
    workspaces,
    docs,
    presets,
    exporter,
    mcp,
    ws,
    handler,
    ...(uiDir ? { uiDir } : {}),
    getOrigin,
    setOrigin,
    startedAt: Date.now(),
  };
}

export async function startApp(cfg: ServerConfig, opts: { log?: Logger } = {}): Promise<RunningApp> {
  const app = await createApp(cfg, opts);
  const log = app.log;
  let server: http.Server | https.Server;
  if (cfg.tls) {
    const [key, cert] = await Promise.all([fsp.readFile(cfg.tls.key), fsp.readFile(cfg.tls.cert)]);
    server = https.createServer({ key, cert, minVersion: 'TLSv1.2' }, app.handler);
  } else {
    server = http.createServer(app.handler);
  }
  server.on('upgrade', (req, socket, head) => app.handler.handleUpgrade(req, socket, head as Buffer));
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.requestTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once('error', onError);
    server.listen(cfg.port, cfg.host, () => {
      server.off('error', onError);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : cfg.port;
  const scheme = cfg.tls ? 'https' : 'http';
  const hostForUrl = cfg.host === '0.0.0.0' || cfg.host === '::' || cfg.host === '0:0:0:0:0:0:0:0' ? 'localhost' : cfg.host.includes(':') ? `[${cfg.host}]` : cfg.host;
  const origin = `${scheme}://${hostForUrl}:${port}`;
  app.setOrigin(origin);
  app.docs.startTimers();
  log.info('excalidraw-mcp listening', {
    origin,
    tls: !!cfg.tls,
    workspaces: Object.keys(cfg.workspaces),
    ui: app.uiDir ? 'yes' : 'no',
    worker: (() => {
      try {
        return defaultWorkerPath() ?? cfg.export.workerPath ?? 'source';
      } catch {
        return 'missing';
      }
    })(),
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    app.docs.stopTimers();
    app.mcp.stop();
    await app.ws.close().catch(() => undefined);
    await app.exporter.dispose().catch(() => undefined);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      const timer = setTimeout(() => {
        server.closeAllConnections?.();
        resolve();
      }, 1500);
      timer.unref?.();
      server.closeIdleConnections?.();
    });
  };

  return { ...app, server, port, origin, close };
}
