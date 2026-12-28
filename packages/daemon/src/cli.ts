#!/usr/bin/env node
// excalidraw-mcp CLI: serve | token | workspace | cert | doctor | init | stdio
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  ConfigError,
  CONFIG_BASENAME,
  defaultConfig,
  defaultUiDir,
  defaultWorkerPath,
  findConfigPath,
  loadConfig,
  validateConfig,
  type LoadConfigOptions,
  type ServerConfig,
} from './config.ts';
import { TokenStore, tokensFilePath, ALL_SCOPES } from './tokens.ts';
import { generateSelfSignedCert, inspectCert, opensslAvailable } from './certs.ts';
import { startApp } from './server.ts';
import { runStdio } from './stdio.ts';
import { version } from './version.ts';

interface ParsedArgs {
  _: string[];
  [key: string]: string | boolean | string[] | undefined;
}

export function parseArgv(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { _: [] };
  const booleans = new Set(['http', 'force', 'no-lan', 'help', 'version', 'json', 'no-color', 'rotate']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (a === '-h') {
      out.help = true;
      continue;
    }
    if (a === '-v') {
      out.version = true;
      continue;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      let key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      let value: string | boolean | undefined;
      if (eq >= 0) {
        value = a.slice(eq + 1);
      } else if (booleans.has(key)) {
        value = true;
      } else if (i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) {
        value = argv[++i]!;
      } else {
        value = true;
      }
      // Normalize kebab-case to camelCase.
      key = key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      const existing = out[key];
      if (existing === undefined) out[key] = value;
      else if (Array.isArray(existing)) existing.push(String(value));
      else out[key] = [String(existing), String(value)];
    } else if (a.startsWith('-') && a.length === 2) {
      out[a.slice(1)] = true;
    } else {
      out._.push(a);
    }
  }
  return out;
}

function str(v: string | boolean | string[] | undefined): string | undefined {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[v.length - 1];
  return undefined;
}

function multi(v: string | boolean | string[] | undefined): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v;
  return [];
}

function printHelp(): void {
  process.stdout.write(`excalidraw-mcp ${version} — shared Excalidraw MCP server

Usage: excalidraw-mcp <command> [options]

Commands:
  serve         Start the HTTPS MCP + live-sync server (default port 7823)
  token         Manage bearer tokens (create|list|revoke|disable|enable)
  workspace     Inspect configured workspaces (list|info)
  cert          Generate a local TLS certificate (self-signed, via OpenSSL)
  doctor        Check config, TLS, workspaces, tokens, UI and export worker
  init          Write a starter config.json
  stdio         Bridge stdin/stdout JSON-RPC to a running daemon (for stdio-only hosts)
  version       Print version

Serve options:
  --config <path>       Config file (default: $EXCALIDRAW_MCP_CONFIG, <dataDir>/config.json, ./config.json)
  --host <addr>         Bind address (default 127.0.0.1)
  --port <n>            Port (default 7823; 0 picks a free port)
  --http                Allow plain HTTP on loopback (development only)
  --tls-cert <pem> --tls-key <pem>
  --data-dir <dir>      Data directory (tokens, certs, backups)
  --ui-dir <dir>        Built browser UI directory
  --worker <path>       Export worker bundle
  --log-level <lvl>     debug|info|warn|error

Token options:
  --config/--data-dir   Locate tokens.json
  excalidraw-mcp token create --name <name> --scopes read,write --workspaces default|\\*
  excalidraw-mcp token list
  excalidraw-mcp token revoke <id>

Cert options:
  --out-dir <dir>       Default <dataDir>/certs
  --cert <path> --key <path>
  --days <n>            Default 825
  --dns <name> (repeat) --ip <addr> (repeat) --no-lan --force

Doctor options:
  --config <path> --data-dir <dir> --port <n> --json

Stdio options:
  --url <mcp-url>       Default $EXCALIDRAW_MCP_URL or http://127.0.0.1:7823/mcp
  --token <token>       Default $EXCALIDRAW_MCP_TOKEN
`);
}

function configOpts(args: ParsedArgs, overrides: LoadConfigOptions['overrides'] = {}): LoadConfigOptions {
  const out: LoadConfigOptions = { overrides };
  const config = str(args.config);
  if (config) out.configPath = config;
  const dataDir = str(args.dataDir);
  if (dataDir) out.overrides = { ...overrides, dataDir };
  return out;
}

function logErr(msg: string): void {
  process.stderr.write(`excalidraw-mcp: ${msg}\n`);
}

async function cmdServe(args: ParsedArgs): Promise<number> {
  const overrides: NonNullable<LoadConfigOptions['overrides']> = {};
  if (str(args.host)) overrides.host = str(args.host);
  if (str(args.port) !== undefined) {
    const port = Number(str(args.port));
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError('--port must be an integer 0-65535');
    overrides.port = port;
  }
  if (args.http === true) overrides.http = true;
  if (str(args.tlsCert)) overrides.tlsCert = str(args.tlsCert);
  if (str(args.tlsKey)) overrides.tlsKey = str(args.tlsKey);
  if (str(args.logLevel)) overrides.logLevel = str(args.logLevel) as ServerConfig['logLevel'];
  if (str(args.uiDir)) overrides.uiDir = str(args.uiDir);
  if (str(args.worker)) overrides.workerPath = str(args.worker);
  const cfg = loadConfig(configOpts(args, overrides));
  if (!cfg.tls && args.http === true) {
    // Explicit --http already sets allowHttp; also permit when config has allowHttp.
  }
  validateConfig(cfg);

  const app = await startApp(cfg);
  // First run: create a bootstrap admin token and print it once.
  const hasTokens = app.tokens.list().length > 0;
  if (!hasTokens) {
    const created = await app.tokens.create({ name: 'bootstrap-admin', scopes: ['admin'], workspaces: '*' });
    process.stdout.write(`Bootstrap admin token (store it now, it will not be shown again):\n${created.token}\n`);
  }
  app.log.info('server ready', {
    endpoints: { mcp: `${app.origin}/mcp`, ws: `${app.origin.replace(/^http/, 'ws')}/ws`, health: `${app.origin}/healthz`, ui: app.uiDir ? `${app.origin}/` : undefined },
  });
  // Keep running until SIGINT/SIGTERM.
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    app.log.info('shutting down', { signal });
    try {
      await app.close();
    } catch (err) {
      logErr(`shutdown error: ${(err as Error).message}`);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGHUP', () => void stop('SIGHUP'));
  await new Promise<void>(() => undefined);
  return 0;
}

async function openStore(args: ParsedArgs): Promise<TokenStore> {
  let dataDir: string;
  try {
    const cfg = loadConfig({ ...configOpts(args), env: process.env });
    dataDir = cfg.dataDir;
  } catch (err) {
    // token commands should work even when TLS is not configured yet
    if (err instanceof ConfigError && /No TLS certificate/.test(err.message)) {
      const o = configOpts(args);
      const base = o.configPath ? loadConfig({ ...o, overrides: { http: true, ...o.overrides } }) : loadConfig({ overrides: { http: true, ...o.overrides } });
      dataDir = base.dataDir;
    } else throw err;
  }
  await fsp.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const store = new TokenStore(tokensFilePath(dataDir));
  await store.load();
  return store;
}

async function cmdToken(args: ParsedArgs): Promise<number> {
  const sub = args._[1] ?? 'list';
  if (args.help) {
    printHelp();
    return 0;
  }
  const store = await openStore(args);
  const asJson = args.json === true;
  if (sub === 'list' || sub === 'ls') {
    const list = store.list().map((t) => ({ ...t, disabled: !!t.disabled }));
    if (asJson) process.stdout.write(JSON.stringify({ tokens: list }, null, 2) + '\n');
    else if (list.length === 0) process.stdout.write('No tokens. Create one with: excalidraw-mcp token create --name <name> --scopes read,write\n');
    else {
      process.stdout.write('ID        NAME                 SCOPES               WORKSPACES      CREATED               STATUS\n');
      for (const t of list) {
        process.stdout.write(
          `${t.id.padEnd(9)} ${t.name.slice(0, 20).padEnd(20)} ${t.scopes.join(',').slice(0, 20).padEnd(20)} ${(Array.isArray(t.workspaces) ? t.workspaces.join(',') : t.workspaces).slice(0, 15).padEnd(15)} ${t.createdAt.slice(0, 19).padEnd(21)} ${t.disabled ? 'disabled' : t.expiresAt && Date.parse(t.expiresAt) < Date.now() ? 'expired' : 'active'}\n`,
        );
      }
    }
    return 0;
  }
  if (sub === 'create') {
    const name = str(args.name) ?? 'token';
    const scopesRaw = str(args.scopes) ?? 'read,write';
    const scopes = scopesRaw.split(',').map((s) => s.trim()).filter(Boolean);
    for (const s of scopes) if (!ALL_SCOPES.includes(s as any)) throw new ConfigError(`Unknown scope "${s}" (use read, write, admin)`);
    const wsRaw = str(args.workspaces);
    const workspaces = wsRaw === undefined || wsRaw === '*' ? '*' : wsRaw.split(',').map((s) => s.trim()).filter(Boolean);
    const expiresAt = str(args.expires);
    if (expiresAt && Number.isNaN(Date.parse(expiresAt))) throw new ConfigError('--expires must be an ISO date');
    const { token, record } = await store.create({ name, scopes, workspaces, ...(expiresAt ? { expiresAt } : {}) });
    if (asJson) process.stdout.write(JSON.stringify({ token, record }, null, 2) + '\n');
    else process.stdout.write(`Created token "${record.name}" (${record.id}) scopes=${record.scopes.join(',')} workspaces=${Array.isArray(record.workspaces) ? record.workspaces.join(',') : record.workspaces}\n${token}\n`);
    return 0;
  }
  if (sub === 'revoke' || sub === 'delete' || sub === 'rm') {
    const id = args._[2] ?? str(args.id);
    if (!id) throw new ConfigError('Usage: excalidraw-mcp token revoke <id>');
    const ok = await store.revoke(id);
    process.stdout.write(ok ? `Revoked ${id}\n` : `No token with id ${id}\n`);
    return ok ? 0 : 1;
  }
  if (sub === 'disable' || sub === 'enable') {
    const id = args._[2] ?? str(args.id);
    if (!id) throw new ConfigError(`Usage: excalidraw-mcp token ${sub} <id>`);
    const ok = await store.setDisabled(id, sub === 'disable');
    process.stdout.write(ok ? `${sub === 'disable' ? 'Disabled' : 'Enabled'} ${id}\n` : `No token with id ${id}\n`);
    return ok ? 0 : 1;
  }
  if (sub === 'rotate') {
    const id = args._[2] ?? str(args.id);
    const old = store.list().find((t) => t.id === id);
    if (!old) {
      logErr(`No token with id ${id ?? '(missing)'}`);
      return 1;
    }
    const full = store.list();
    void full;
    // Create replacement with same metadata, revoke old.
    const { token, record } = await store.create({ name: old.name, scopes: old.scopes, workspaces: old.workspaces, ...(old.expiresAt ? { expiresAt: old.expiresAt } : {}) });
    await store.revoke(old.id);
    if (asJson) process.stdout.write(JSON.stringify({ token, record }, null, 2) + '\n');
    else process.stdout.write(`Rotated ${old.id} -> ${record.id}\n${token}\n`);
    return 0;
  }
  throw new ConfigError(`Unknown token subcommand "${sub}" (expected create|list|revoke|disable|enable|rotate)`);
}

async function cmdWorkspace(args: ParsedArgs): Promise<number> {
  const sub = args._[1] ?? 'list';
  const cfg = loadConfig({ ...configOpts(args), overrides: { ...configOpts(args).overrides, http: true } });
  const asJson = args.json === true;
  if (sub === 'list' || sub === 'ls') {
    const rows = Object.entries(cfg.workspaces).map(([alias, w]) => ({
      alias,
      root: w.root,
      exists: fs.existsSync(w.root),
      readOnly: w.readOnly,
      quotaBytes: w.quotaBytes,
      maxDocs: w.maxDocs,
    }));
    if (asJson) process.stdout.write(JSON.stringify({ workspaces: rows }, null, 2) + '\n');
    else {
      for (const r of rows) process.stdout.write(`${r.alias.padEnd(16)} ${r.readOnly ? 'ro' : 'rw'}  ${r.root}${r.exists ? '' : ' (missing)'}\n`);
    }
    return 0;
  }
  if (sub === 'info') {
    const alias = args._[2] ?? 'default';
    const w = cfg.workspaces[alias];
    if (!w) throw new ConfigError(`Unknown workspace "${alias}" (have: ${Object.keys(cfg.workspaces).join(', ')})`);
    const info = {
      alias,
      root: w.root,
      exists: fs.existsSync(w.root),
      readOnly: w.readOnly,
      quotaBytes: w.quotaBytes,
      maxDocs: w.maxDocs,
    };
    process.stdout.write(JSON.stringify(info, null, 2) + '\n');
    return 0;
  }
  throw new ConfigError(`Unknown workspace subcommand "${sub}" (expected list|info)`);
}

async function cmdCert(args: ParsedArgs): Promise<number> {
  let dataDir: string;
  try {
    dataDir = loadConfig({ ...configOpts(args), overrides: { ...configOpts(args).overrides, http: true } }).dataDir;
  } catch (err) {
    if (err instanceof ConfigError) {
      // best-effort: data dir from env/default when config is broken
      const env = process.env.EXCALIDRAW_MCP_DATA_DIR;
      dataDir = env ? path.resolve(env) : defaultConfig().dataDir;
    } else throw err;
  }
  const outDir = str(args.outDir) ? path.resolve(str(args.outDir)!) : path.join(dataDir, 'certs');
  const certPath = str(args.cert) ? path.resolve(str(args.cert)!) : path.join(outDir, 'cert.pem');
  const keyPath = str(args.key) ? path.resolve(str(args.key)!) : path.join(outDir, 'key.pem');
  if (!!str(args.cert) !== !!str(args.key)) throw new ConfigError('Provide both --cert and --key, or neither (uses --out-dir)');
  const days = str(args.days) ? Number(str(args.days)) : 825;
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new ConfigError('--days must be an integer 1-3650');
  const res = generateSelfSignedCert({
    certPath,
    keyPath,
    days,
    dnsNames: multi(args.dns),
    ipAddresses: multi(args.ip),
    includeLan: args.noLan !== true,
    force: args.force === true || args.rotate === true,
  });
  const cfgPath = findConfigPath(configOpts(args));
  process.stdout.write(
    `${res.created ? 'Generated' : 'Existing certificate kept at'} ${res.certPath}\n` +
      `Key: ${res.keyPath}\n` +
      `Days: ${res.days}  SANs: ${res.sans.join(', ')}\n` +
      `Next: start the server with --tls-cert ${res.certPath} --tls-key ${res.keyPath} (or set tls in ${cfgPath ?? path.join(dataDir, CONFIG_BASENAME)})\n` +
      `Trust: import ${res.certPath} into your OS/browser trust store (or use mkcert/step-ca for a locally-trusted CA).\n`,
  );
  return 0;
}

async function cmdInit(args: ParsedArgs): Promise<number> {
  const dataDir = str(args.dataDir) ? path.resolve(str(args.dataDir)!) : process.env.EXCALIDRAW_MCP_DATA_DIR ? path.resolve(process.env.EXCALIDRAW_MCP_DATA_DIR) : defaultConfig().dataDir;
  await fsp.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const out = str(args.output) ? path.resolve(str(args.output)!) : path.join(dataDir, CONFIG_BASENAME);
  if (fs.existsSync(out) && args.force !== true) {
    logErr(`${out} already exists (use --force to overwrite)`);
    return 1;
  }
  const wsRoot = str(args.root) ? path.resolve(str(args.root)!) : defaultConfig().workspaces.default!.root;
  await fsp.mkdir(wsRoot, { recursive: true });
  const port = str(args.port) ? Number(str(args.port)) : defaultConfig().port;
  const host = str(args.host) ?? defaultConfig().host;
  const sample = {
    host,
    port,
    tls: { cert: path.join(dataDir, 'certs', 'cert.pem'), key: path.join(dataDir, 'certs', 'key.pem') },
    dataDir,
    workspaces: {
      default: { root: wsRoot, readOnly: false, quotaBytes: '100MB', maxDocs: 1000 },
    },
    presetsDirs: [],
    limits: { maxBodyBytes: '4MB', maxSceneBytes: '2MB', maxElements: 5000, maxSessions: 128, sessionTtlMs: '30m' },
    sync: { pluginAckTimeoutMs: '5s', openTimeoutMs: '10s', leaseTtlMs: '30s', leaseGraceMs: '5s' },
    export: { timeoutMs: '20s', idleMs: '45s', scaleMax: 4, maxDimension: 16384, embedFonts: true },
    logLevel: 'info',
  };
  await fsp.writeFile(out, JSON.stringify(sample, null, 2) + '\n', { mode: 0o600 });
  const certDir = path.join(dataDir, 'certs');
  const certPath = path.join(certDir, 'cert.pem');
  let certCreated = false;
  if (!fs.existsSync(certPath) && opensslAvailable()) {
    try {
      generateSelfSignedCert({ certPath, keyPath: path.join(certDir, 'key.pem') });
      certCreated = true;
    } catch (err) {
      logErr(`certificate generation skipped: ${(err as Error).message}`);
    }
  }
  process.stdout.write(`Wrote ${out}\nWorkspace root: ${wsRoot}\n${certCreated ? `Generated self-signed certificate in ${certDir}\n` : fs.existsSync(certPath) ? `Certificate already exists in ${certDir}\n` : 'No certificate yet — run: excalidraw-mcp cert\n'}\nNext:\n  1. excalidraw-mcp serve\n  2. excalidraw-mcp token create --name laptop --scopes read,write\n`);
  return 0;
}

async function portFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    try {
      srv.listen(port, host);
    } catch {
      resolve(false);
    }
  });
}

async function cmdDoctor(args: ParsedArgs): Promise<number> {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  const overrides: NonNullable<LoadConfigOptions['overrides']> = {};
  if (str(args.port) !== undefined) overrides.port = Number(str(args.port));
  if (args.http === true) overrides.http = true;
  const cfgPath = (() => {
    try {
      return findConfigPath(configOpts(args));
    } catch {
      return undefined;
    }
  })();
  let cfg: ServerConfig;
  try {
    cfg = loadConfig(configOpts(args, overrides));
    checks.push({ name: 'config', ok: true, detail: cfgPath ?? 'defaults (no config file)' });
  } catch (err) {
    checks.push({ name: 'config', ok: false, detail: (err as Error).message });
    cfg = defaultConfig();
  }
  checks.push({ name: 'node', ok: Number(process.versions.node.split('.')[0]) >= 20, detail: `v${process.versions.node} on ${os.platform()} ${os.arch()}` });
  checks.push({ name: 'openssl', ok: opensslAvailable(), detail: opensslAvailable() ? 'available (used for cert generation)' : 'not found (cert generation unavailable; existing certs still work)' });
  // TLS
  if (cfg.tls) {
    const ci = inspectCert(cfg.tls.cert);
    const keyOk = fs.existsSync(cfg.tls.key);
    const ok = fs.existsSync(cfg.tls.cert) && keyOk && ci.ok;
    checks.push({
      name: 'tls',
      ok,
      detail: !fs.existsSync(cfg.tls.cert)
        ? `certificate missing: ${cfg.tls.cert} (run: excalidraw-mcp cert)`
        : !keyOk
          ? `key missing: ${cfg.tls.key}`
          : ci.ok
            ? `${ci.subject ?? 'cert'} valid until ${ci.notAfter ?? '?'} (${ci.daysLeft ?? '?'} days)${ci.san?.length ? `; SANs: ${ci.san.slice(0, 4).join(', ')}` : ''}`
            : `${ci.error ?? 'invalid certificate'}`,
    });
  } else {
    checks.push({
      name: 'tls',
      ok: cfg.allowHttp && ['127.0.0.1', 'localhost', '::1'].includes(cfg.host),
      detail: cfg.allowHttp ? 'plain HTTP allowed (development only)' : 'not configured — run "excalidraw-mcp cert" or provide tls.cert/tls.key',
    });
  }
  // Data dir
  let dataDirOk = true;
  let tokenCount = 0;
  try {
    await fsp.mkdir(cfg.dataDir, { recursive: true, mode: 0o700 });
    const tp = tokensFilePath(cfg.dataDir);
    if (fs.existsSync(tp)) {
      const st = await fsp.stat(tp);
      const store = new TokenStore(tp);
      await store.load();
      tokenCount = store.list().length;
      if ((st.mode & 0o077) !== 0) await fsp.chmod(tp, 0o600);
    }
  } catch (err) {
    dataDirOk = false;
    checks.push({ name: 'dataDir', ok: false, detail: `${cfg.dataDir}: ${(err as Error).message}` });
  }
  if (dataDirOk) {
    checks.push({
      name: 'dataDir',
      ok: true,
      detail: `${cfg.dataDir} (tokens: ${tokenCount}${tokenCount === 0 ? ' — a bootstrap admin token is created on first serve' : ''})`,
    });
  }
  // Workspaces
  for (const [alias, w] of Object.entries(cfg.workspaces)) {
    let ok = true;
    let detail = `${w.root}${w.readOnly ? ' [read-only]' : ''}`;
    try {
      if (!fs.existsSync(w.root)) await fsp.mkdir(w.root, { recursive: true });
      if (!fs.statSync(w.root).isDirectory()) {
        ok = false;
        detail += ' (not a directory)';
      } else {
        await fsp.access(w.root, fs.constants.W_OK);
      }
    } catch (err) {
      ok = false;
      detail += ` (${(err as Error).message})`;
    }
    checks.push({ name: `workspace:${alias}`, ok, detail });
  }
  // Port check
  if (!(cfg.port === 0)) {
    const free = await portFree(cfg.host, cfg.port);
    checks.push({ name: 'port', ok: true, detail: `${cfg.host}:${cfg.port} ${free ? 'is available' : 'is already in use (another instance may be running)'}` });
  }
  // UI + worker
  const uiDir = cfg.uiDir && fs.existsSync(path.join(cfg.uiDir, 'index.html')) ? cfg.uiDir : defaultUiDir();
  checks.push({ name: 'ui', ok: !!uiDir, detail: uiDir ? uiDir : 'not built — run "npm run build" (MCP still works without the browser UI)' });
  const worker = (() => {
    try {
      if (cfg.export.workerPath && fs.existsSync(cfg.export.workerPath)) return cfg.export.workerPath;
      return defaultWorkerPath();
    } catch {
      return undefined;
    }
  })();
  checks.push({ name: 'exportWorker', ok: !!worker, detail: worker ?? 'not built — run "npm run build" (SVG/PNG export needs the worker; md export still works)' });
  const presets = new Set<string>();
  for (const dir of cfg.presetsDirs) {
    try {
      for (const f of await fsp.readdir(dir)) if (f.endsWith('.json')) presets.add(f.replace(/\.json$/i, ''));
    } catch {
      checks.push({ name: 'presetsDir', ok: false, detail: `${dir} is unreadable` });
    }
  }
  checks.push({ name: 'presets', ok: true, detail: `built-in: default,dark,print,quangliz${presets.size ? `; custom: ${[...presets].sort().join(',')}` : ''}` });

  const ok = checks.every((c) => c.ok);
  if (args.json === true) {
    process.stdout.write(JSON.stringify({ ok, version, checks }, null, 2) + '\n');
  } else {
    for (const c of checks) process.stdout.write(`${c.ok ? '✓' : '✗'} ${c.name.padEnd(16)} ${c.detail}\n`);
    process.stdout.write(`\n${ok ? 'All checks passed.' : 'Some checks need attention.'}\n`);
  }
  return ok ? 0 : 2;
}

async function cmdStdio(args: ParsedArgs): Promise<number> {
  const token = str(args.token) ?? process.env.EXCALIDRAW_MCP_TOKEN;
  if (!token) {
    logErr('stdio requires --token <token> or EXCALIDRAW_MCP_TOKEN');
    return 2;
  }
  let url = str(args.url) ?? process.env.EXCALIDRAW_MCP_URL;
  if (!url) {
    let cfg: ServerConfig | undefined;
    try {
      cfg = loadConfig({ ...configOpts(args), overrides: { ...configOpts(args).overrides, http: true } });
    } catch {
      cfg = undefined;
    }
    const host = cfg?.host && cfg.host !== '0.0.0.0' && cfg.host !== '::' ? (cfg.host.includes(':') ? `[${cfg.host}]` : cfg.host) : '127.0.0.1';
    const scheme = cfg?.tls ? 'https' : 'http';
    const port = cfg?.port ?? 7823;
    url = `${scheme}://${host}:${port}/mcp`;
  } else if (!/\/mcp\/?$/.test(url)) {
    url = url.replace(/\/+$/, '') + '/mcp';
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' && !args.insecure) {
    logErr('warning: NODE_TLS_REJECT_UNAUTHORIZED=0 disables TLS verification for this process');
  }
  await runStdio({ url, token, onLog: (m) => logErr(m) });
  return 0;
}

export async function runCli(argv: string[]): Promise<number> {
  const args = parseArgv(argv);
  const cmd = args._[0] ?? (args.help ? 'help' : 'serve');
  if (args.version === true || cmd === 'version') {
    process.stdout.write(`${version}\n`);
    return 0;
  }
  if (args.help === true || cmd === 'help') {
    printHelp();
    return 0;
  }
  try {
    switch (cmd) {
      case 'serve':
        return await cmdServe(args);
      case 'token':
        return await cmdToken(args);
      case 'workspace':
        return await cmdWorkspace(args);
      case 'cert':
        return await cmdCert(args);
      case 'doctor':
        return await cmdDoctor(args);
      case 'init':
        return await cmdInit(args);
      case 'stdio':
        return await cmdStdio(args);
      default:
        logErr(`Unknown command "${cmd}". Run "excalidraw-mcp --help".`);
        return 2;
    }
  } catch (err) {
    if (err instanceof ConfigError) {
      logErr(err.message);
      return 2;
    }
    logErr(err instanceof Error ? (args.logLevel === 'debug' ? (err.stack ?? err.message) : err.message) : String(err));
    return 1;
  }
}

const isMain = (() => {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return path.resolve(entry) === path.resolve(new URL(import.meta.url).pathname);
  } catch {
    return false;
  }
})();

if (isMain) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (err) => {
      logErr(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
