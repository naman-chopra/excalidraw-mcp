// Unit tests for configuration parsing/validation, token store, WS protocol
// parsers, log redaction and the canonical scene codecs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PresetRegistry,
  ToolError,
  buildDiagram,
  emptyScene,
  parseAnyScene,
  parseClientMessage,
  parseServerMessage,
  encodeWsMessage,
  targetKind,
  targetMirrorsJson,
  wrapSceneAsObsidianMd,
} from '../../packages/core/src/index.ts';
import {
  ConfigError,
  defaultConfig,
  loadConfig,
  validateConfig,
} from '../../packages/daemon/src/config.ts';
import {
  TokenStore,
  ensureAdminToken,
  tokensFilePath,
  hashTokenSecret,
  verifyTokenSecret,
  hasScope,
  canAccessWorkspace,
} from '../../packages/daemon/src/tokens.ts';
import { redact, createLogger } from '../../packages/daemon/src/logger.ts';

async function tmpDir(prefix = 'exm-unit-'): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  return { dir, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
}

// ------------------------------------------------------------------ config

test('config: defaults and loadConfig layering (file -> env -> CLI)', async () => {
  const tmp = await tmpDir();
  try {
    const d = defaultConfig();
    assert.equal(d.host, '127.0.0.1');
    assert.equal(d.port, 7823);
    assert.equal(d.allowHttp, false);
    assert.equal(d.tls, undefined);
    assert.equal(d.limits.maxBodyBytes, 4 * 1024 * 1024);
    assert.equal(d.limits.maxSceneBytes, 2 * 1024 * 1024);
    assert.equal(d.limits.maxElements, 5000);
    assert.equal(d.limits.maxSessions, 128);
    assert.equal(d.limits.sessionTtlMs, 30 * 60 * 1000);
    assert.equal(d.limits.maxWsClients, 64);
    assert.equal(d.limits.maxMessageBytes, 8 * 1024 * 1024);
    assert.equal(d.sync.pluginAckTimeoutMs, 5000);
    assert.equal(d.sync.openTimeoutMs, 10_000);
    assert.equal(d.sync.leaseTtlMs, 30_000);
    assert.equal(d.sync.leaseGraceMs, 5000);
    assert.equal(d.sync.pingIntervalMs, 30_000);
    assert.equal(d.export.timeoutMs, 20_000);
    assert.equal(d.export.idleMs, 45_000);
    assert.equal(d.export.scaleMax, 4);
    assert.equal(d.export.maxDimension, 16384);
    assert.equal(d.export.embedFonts, true);
    assert.equal(d.logLevel, 'info');
    assert.equal(d.workspaces.default!.readOnly, false);
    assert.equal(d.workspaces.default!.quotaBytes, 100 * 1024 * 1024);

    const configPath = path.join(tmp.dir, 'config.json');
    await fsp.writeFile(
      configPath,
      JSON.stringify({
        host: '0.0.0.0',
        port: 9000,
        allowHttp: true,
        dataDir: './data',
        uiDir: './ui',
        tls: { cert: 'certs/c.pem', key: 'certs/k.pem' },
        workspaces: {
          work: { root: './drawings', readOnly: true, quotaBytes: '2MB', maxDocs: 5 },
        },
        presetsDirs: ['./presets', '/abs/presets'],
        allowedHosts: ['mcp.example'],
        allowedOrigins: ['https://app.example'],
        limits: {
          maxBodyBytes: '1MB',
          maxSceneBytes: '512KB',
          maxElements: 123,
          maxSessions: 7,
          sessionTtlMs: '10m',
          maxWsClients: 9,
          maxMessageBytes: '2MB',
        },
        sync: { pluginAckTimeoutMs: '2s', openTimeoutMs: '12s', leaseTtlMs: '15s', leaseGraceMs: '1s', pingIntervalMs: '20s' },
        export: { workerPath: './worker.js', timeoutMs: '5s', idleMs: '10s', scaleMax: 2, maxDimension: 4096, embedFonts: false },
        logLevel: 'debug',
      }),
    );
    const cfg = loadConfig({ configPath, env: {}, cwd: tmp.dir });
    assert.equal(cfg.host, '0.0.0.0');
    assert.equal(cfg.port, 9000);
    assert.equal(cfg.allowHttp, true);
    assert.equal(cfg.dataDir, path.join(tmp.dir, 'data'));
    assert.equal(cfg.uiDir, path.join(tmp.dir, 'ui'));
    assert.deepEqual(cfg.tls, { cert: path.join(tmp.dir, 'certs/c.pem'), key: path.join(tmp.dir, 'certs/k.pem') });
    assert.deepEqual(cfg.workspaces.work, {
      root: path.join(tmp.dir, 'drawings'),
      readOnly: true,
      quotaBytes: 2 * 1024 * 1024,
      maxDocs: 5,
    });
    assert.deepEqual(cfg.presetsDirs, [path.join(tmp.dir, 'presets'), '/abs/presets']);
    assert.deepEqual(cfg.allowedHosts, ['mcp.example']);
    assert.deepEqual(cfg.allowedOrigins, ['https://app.example']);
    assert.equal(cfg.limits.maxBodyBytes, 1024 * 1024);
    assert.equal(cfg.limits.maxSceneBytes, 512 * 1024);
    assert.equal(cfg.limits.maxElements, 123);
    assert.equal(cfg.limits.maxSessions, 7);
    assert.equal(cfg.limits.sessionTtlMs, 600_000);
    assert.equal(cfg.limits.maxWsClients, 9);
    assert.equal(cfg.limits.maxMessageBytes, 2 * 1024 * 1024);
    assert.equal(cfg.sync.pluginAckTimeoutMs, 2000);
    assert.equal(cfg.sync.openTimeoutMs, 12000);
    assert.equal(cfg.sync.leaseTtlMs, 15000);
    assert.equal(cfg.sync.leaseGraceMs, 1000);
    assert.equal(cfg.sync.pingIntervalMs, 20000);
    assert.equal(cfg.export.workerPath, path.join(tmp.dir, 'worker.js'));
    assert.equal(cfg.export.timeoutMs, 5000);
    assert.equal(cfg.export.idleMs, 10000);
    assert.equal(cfg.export.scaleMax, 2);
    assert.equal(cfg.export.maxDimension, 4096);
    assert.equal(cfg.export.embedFonts, false);
    assert.equal(cfg.logLevel, 'debug');

    // Environment overrides file; CLI overrides environment.
    const envCfg = loadConfig({
      configPath,
      cwd: tmp.dir,
      env: {
        EXCALIDRAW_MCP_HOST: '127.0.0.2',
        EXCALIDRAW_MCP_PORT: '9100',
        EXCALIDRAW_MCP_DATA_DIR: './envdata',
        EXCALIDRAW_MCP_PRESETS_DIR: './p1:./p2',
        EXCALIDRAW_MCP_MAX_BODY_BYTES: '900KB',
        EXCALIDRAW_MCP_LOG_LEVEL: 'warn',
        EXCALIDRAW_MCP_TLS_CERT: 'envcert.pem',
        EXCALIDRAW_MCP_TLS_KEY: 'envkey.pem',
        EXCALIDRAW_MCP_UI_DIR: './envui',
      },
    });
    assert.equal(envCfg.host, '127.0.0.2');
    assert.equal(envCfg.port, 9100);
    assert.equal(envCfg.dataDir, path.join(tmp.dir, 'envdata'));
    assert.deepEqual(envCfg.presetsDirs, [path.join(tmp.dir, 'p1'), path.join(tmp.dir, 'p2')]);
    assert.equal(envCfg.limits.maxBodyBytes, 900 * 1024);
    assert.equal(envCfg.logLevel, 'warn');
    assert.deepEqual(envCfg.tls, { cert: path.join(tmp.dir, 'envcert.pem'), key: path.join(tmp.dir, 'envkey.pem') });
    assert.equal(envCfg.uiDir, path.join(tmp.dir, 'envui'));

    const cliCfg = loadConfig({
      configPath,
      cwd: tmp.dir,
      env: { EXCALIDRAW_MCP_PORT: '9100' },
      overrides: {
        host: '127.0.0.3',
        port: 9200,
        dataDir: './clidata',
        http: true,
        tlsCert: './cli-cert.pem',
        tlsKey: './cli-key.pem',
        logLevel: 'error',
        uiDir: './cliuidir',
        workerPath: './cli-worker.js',
      },
    });
    assert.equal(cliCfg.host, '127.0.0.3');
    assert.equal(cliCfg.port, 9200);
    assert.equal(cliCfg.allowHttp, true);
    assert.equal(cliCfg.dataDir, path.join(tmp.dir, 'clidata'));
    assert.deepEqual(cliCfg.tls, { cert: path.join(tmp.dir, 'cli-cert.pem'), key: path.join(tmp.dir, 'cli-key.pem') });
    assert.equal(cliCfg.logLevel, 'error');
    assert.equal(cliCfg.uiDir, path.join(tmp.dir, 'cliuidir'));
    assert.equal(cliCfg.export.workerPath, path.join(tmp.dir, 'cli-worker.js'));

    // A body limit smaller than the scene limit is raised automatically so a
    // maximum-size scene (plus JSON envelope overhead) can still be submitted.
    const bumped = loadConfig({
      configPath,
      cwd: tmp.dir,
      env: { EXCALIDRAW_MCP_MAX_BODY_BYTES: '300KB' },
    });
    assert.equal(bumped.limits.maxBodyBytes, 512 * 1024 + 256 * 1024);
    assert.ok(bumped.limits.maxBodyBytes >= bumped.limits.maxSceneBytes);
  } finally {
    await tmp.cleanup();
  }
});

test('config: findConfigPath precedence and error cases', async () => {
  const tmp = await tmpDir();
  try {
    const dataDir = path.join(tmp.dir, 'data');
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'config.json'), JSON.stringify({ port: 7001 }));
    await fsp.writeFile(path.join(tmp.dir, 'config.json'), JSON.stringify({ port: 7002 }));
    // env dataDir wins over cwd
    const viaData = loadConfig({ env: { EXCALIDRAW_MCP_DATA_DIR: dataDir }, cwd: tmp.dir });
    assert.equal(viaData.port, 7001);
    assert.equal(viaData.dataDir, dataDir);
    // cwd config used when dataDir has none and no env data dir.
    const otherEnv = { ...process.env, HOME: tmp.dir };
    const cfgCwd = loadConfig({ env: {}, cwd: tmp.dir });
    // loadConfig with no dataDir env checks <DEFAULT_DATA_DIR>/config.json then cwd/config.json
    assert.equal(cfgCwd.port, 7002);
    void otherEnv;

    // Missing explicit config file.
    assert.throws(() => loadConfig({ configPath: path.join(tmp.dir, 'nope.json'), env: {}, cwd: tmp.dir }), (e: any) => e instanceof ConfigError && /not found/i.test(e.message));
    // Invalid JSON, non-object, bad fields.
    const bad = path.join(tmp.dir, 'bad.json');
    await fsp.writeFile(bad, '{nope');
    assert.throws(() => loadConfig({ configPath: bad, env: {}, cwd: tmp.dir }), (e: any) => e instanceof ConfigError && /not valid JSON/.test(e.message));
    await fsp.writeFile(bad, '[]');
    assert.throws(() => loadConfig({ configPath: bad, env: {}, cwd: tmp.dir }), (e: any) => e instanceof ConfigError && /JSON object/.test(e.message));
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ dataDir: '' }, /dataDir/],
      [{ host: '' }, /host/],
      [{ port: 70000 }, /port/],
      [{ port: 'foo' }, /port/],
      [{ port: 1.5 }, /port/],
      [{ tls: { cert: 'a' } }, /requires string cert and key/],
      [{ allowHttp: 'yes' }, /allowHttp/],
      [{ workspaces: [] }, /workspaces/],
      [{ workspaces: { 'bad alias': { root: './x' } } }, /Invalid workspace alias/],
      [{ workspaces: { default: { root: '' } } }, /root path is required/],
      [{ workspaces: { default: { root: './x', maxDocs: 0 } } }, /maxDocs/],
      [{ workspaces: {} }, /At least one workspace/],
      [{ presetsDirs: 'x' }, /presetsDirs/],
      [{ allowedHosts: [1] }, /allowedHosts/],
      [{ allowedOrigins: ['ok', 2] }, /allowedOrigins/],
      [{ limits: [] }, /limits/],
      [{ limits: { maxElements: 0 } }, /maxElements/],
      [{ limits: { maxBodyBytes: 'huge' } }, /Invalid byte size/],
      [{ sync: { leaseTtlMs: 'soon' } }, /Invalid duration/],
      [{ sync: { openTimeoutMs: '0s' } }, /sync\.openTimeoutMs/],
      [{ export: [] }, /export/],
      [{ export: { scaleMax: 'x' } }, /scaleMax|finite/i],
      [{ logLevel: 'verbose' }, /logLevel/],
    ];
    for (const [body, re] of cases) {
      await fsp.writeFile(bad, JSON.stringify(body));
      assert.throws(
        () => loadConfig({ configPath: bad, env: {}, cwd: tmp.dir }),
        (e: any) => e instanceof ConfigError && re.test(e.message),
        `expected ${JSON.stringify(body)} to fail with ${re}`,
      );
    }
    // Environment validation errors.
    assert.throws(() => loadConfig({ env: { EXCALIDRAW_MCP_PORT: 'nope' }, cwd: tmp.dir }), /EXCALIDRAW_MCP_PORT/);
    assert.throws(() => loadConfig({ env: { EXCALIDRAW_MCP_LOG_LEVEL: 'wat' }, cwd: tmp.dir }), /EXCALIDRAW_MCP_LOG_LEVEL/);
  } finally {
    await tmp.cleanup();
  }
});

test('validateConfig: TLS rules, loopback HTTP rule, workspace creation', async () => {
  const tmp = await tmpDir();
  try {
    const base = defaultConfig();
    base.dataDir = path.join(tmp.dir, 'data');
    base.workspaces = { default: { root: path.join(tmp.dir, 'ws'), readOnly: false, quotaBytes: 1000, maxDocs: 10 } };

    // No TLS + allowHttp false -> error mentioning cert.
    assert.throws(() => validateConfig({ ...base }), (e: any) => e instanceof ConfigError && /No TLS certificate/.test(e.message));
    // allowHttp on loopback is accepted and creates workspace root.
    assert.doesNotThrow(() => validateConfig({ ...base, allowHttp: true, host: '127.0.0.1' }));
    assert.ok(fs.existsSync(base.workspaces.default!.root));
    assert.doesNotThrow(() => validateConfig({ ...base, allowHttp: true, host: 'localhost' }));
    assert.doesNotThrow(() => validateConfig({ ...base, allowHttp: true, host: '::1' }));
    // Plain HTTP on non-loopback is refused even with allowHttp.
    for (const host of ['0.0.0.0', '192.168.1.10', 'example.com', '::']) {
      assert.throws(() => validateConfig({ ...base, allowHttp: true, host }), (e: any) => e instanceof ConfigError && /Refusing plain HTTP/.test(e.message));
    }
    // TLS paths must exist.
    assert.throws(
      () => validateConfig({ ...base, tls: { cert: path.join(tmp.dir, 'missing.pem'), key: path.join(tmp.dir, 'missing.key') } }),
      (e: any) => e instanceof ConfigError && /tls\.cert file not found/.test(e.message),
    );
    const cert = path.join(tmp.dir, 'cert.pem');
    const key = path.join(tmp.dir, 'key.pem');
    await fsp.writeFile(cert, 'dummy');
    await fsp.writeFile(key, 'dummy');
    assert.doesNotThrow(() => validateConfig({ ...base, tls: { cert, key } }));
    // Workspace root that is a file is rejected.
    const fileRoot = path.join(tmp.dir, 'file-root');
    await fsp.writeFile(fileRoot, 'x');
    assert.throws(
      () => validateConfig({ ...base, allowHttp: true, workspaces: { default: { root: fileRoot, readOnly: false, quotaBytes: 10, maxDocs: 1 } } }),
      (e: any) => e instanceof ConfigError && /not a directory/.test(e.message),
    );
    // Bad port.
    assert.throws(() => validateConfig({ ...base, allowHttp: true, port: -1 }), /port must be 0-65535/);
  } finally {
    await tmp.cleanup();
  }
});

// ------------------------------------------------------------------ tokens

test('tokens: scrypt hashing, authentication rules, persistence and permissions', async () => {
  const tmp = await tmpDir();
  try {
    // Hashing is salted and verifiable.
    const h1 = hashTokenSecret('secret-value');
    const h2 = hashTokenSecret('secret-value');
    assert.notEqual(h1, h2);
    assert.match(h1, /^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    assert.equal(verifyTokenSecret('secret-value', h1), true);
    assert.equal(verifyTokenSecret('wrong', h1), false);
    assert.equal(verifyTokenSecret('secret-value', 'garbage'), false);
    const parsed = h1.split('$');
    assert.equal(verifyTokenSecret('secret-value', ['scrypt', '16384', '8', '1', 'salt', 'hash'].join('$')), false);
    void parsed;

    const file = tokensFilePath(tmp.dir);
    const store = new TokenStore(file);
    await store.load();
    assert.deepEqual(store.list(), []);
    const created = await store.create({ name: 'laptop', scopes: ['read', 'write'], workspaces: ['default'] });
    assert.match(created.token, /^exm_[a-z0-9]{8}_[A-Za-z0-9_-]{20,}$/);
    assert.equal(created.record.name, 'laptop');
    assert.equal('hash' in created.record, false);
    const id = created.record.id;
    // Persisted file stores only a salted hash, never the raw secret; mode is 0600.
    const rawFile = fs.readFileSync(file, 'utf8');
    assert.ok(!rawFile.includes(created.token));
    assert.ok(!rawFile.includes(created.token.split('_')[2]!));
    assert.equal(JSON.parse(rawFile).tokens[0].hash.startsWith('scrypt$'), true);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    // Authenticate in a fresh store (loads from disk).
    const store2 = new TokenStore(file);
    await store2.load();
    const auth = store2.authenticate(created.token);
    assert.deepEqual(auth, { tokenId: id, name: 'laptop', scopes: ['read', 'write'], workspaces: ['default'] });
    assert.equal(store2.authenticate(created.token + 'x') === null, true);
    assert.equal(store2.authenticate('exm_00000000_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') === null, true);
    assert.equal(store2.authenticate('not-a-token') === null, true);
    assert.equal(store2.authenticate(undefined) === null, true);
    assert.equal(store2.authenticate('x'.repeat(300)) === null, true);
    // Scope / workspace helpers.
    assert.equal(hasScope(auth, 'read'), true);
    assert.equal(hasScope(auth, 'write'), true);
    assert.equal(hasScope(auth, 'admin'), false);
    assert.equal(hasScope(null, 'read'), false);
    assert.equal(hasScope({ tokenId: 'x', name: 'x', scopes: ['admin'], workspaces: '*' }, 'write'), true);
    assert.equal(canAccessWorkspace(auth, 'default'), true);
    assert.equal(canAccessWorkspace(auth, 'other'), false);
    assert.equal(canAccessWorkspace({ tokenId: 'x', name: 'x', scopes: ['read'], workspaces: '*' }, 'anything'), true);
    assert.equal(canAccessWorkspace(null, 'default'), false);

    // Admin scope implies all scopes; write does not imply read unless listed (but read-only helper).
    const admin = await store.create({ name: 'admin', scopes: ['admin'], workspaces: '*' });
    assert.equal(hasScope(store.authenticate(admin.token), 'read'), true);
    assert.equal(hasScope(store.authenticate(admin.token), 'write'), true);
    assert.equal(hasScope(store.authenticate(admin.token), 'admin'), true);
    // Disabling blocks auth; enabling restores it.
    assert.equal(await store.setDisabled(id, true), true);
    assert.equal(store.authenticate(created.token), null);
    assert.equal(store.list().find((t) => t.id === id)?.disabled, true);
    assert.equal(await store.setDisabled(id, false), true);
    assert.ok(store.authenticate(created.token));
    // Expired token is rejected.
    const expired = await store.create({ name: 'old', scopes: ['read'], workspaces: '*', expiresAt: new Date(Date.now() - 1000).toISOString() });
    assert.equal(store.authenticate(expired.token), null);
    // Revoke removes it.
    assert.equal(await store.revoke(id), true);
    assert.equal(store.authenticate(created.token), null);
    assert.equal(await store.revoke(id), false);
    assert.equal(await store.setDisabled('missing', true), false);
    // Invalid inputs throw.
    await assert.rejects(() => store.create({ name: '', scopes: ['read'], workspaces: '*' }));
    await assert.rejects(() => store.create({ name: 'x', scopes: ['read'] as any, workspaces: '*', expiresAt: 'not-a-date' }));
    await assert.rejects(() => store.create({ name: 'x', scopes: ['read'], workspaces: ['bad alias'] }));
    await assert.rejects(() => store.create({ name: 'x', scopes: ['nope' as any], workspaces: '*' }));
    // Corrupt tokens file surfaces an error.
    await fsp.writeFile(file, '{"version":99}');
    const broken = new TokenStore(file);
    await assert.rejects(() => broken.load(), /corrupt/);

    // ensureAdminToken only when the store is empty.
    const emptyFile = tokensFilePath(path.join(tmp.dir, 'empty'));
    const s3 = new TokenStore(emptyFile);
    const boot = await ensureAdminToken(s3);
    assert.ok(boot?.token);
    assert.deepEqual(boot?.record.scopes, ['admin', 'write', 'read']);
    assert.equal(await ensureAdminToken(s3), null);
  } finally {
    await tmp.cleanup();
  }
});

// ------------------------------------------------------------------ protocol + logger

test('ws-protocol: parse/validate client and server frames', () => {
  const valid: any[] = [
    { type: 'hello', v: 1, role: 'browser', ws: 'default' },
    { type: 'hello', v: 1, role: 'obsidian', ws: 'default', doc: 'a/b', target: 'obsidian', vault: 'V', folder: 'F' },
    { type: 'subscribe', doc: 'd', target: 'both' },
    { type: 'update', seq: 1, baseRev: 2, scene: { elements: [], appState: {}, files: {} } },
    { type: 'lease', ttlMs: 5000 },
    { type: 'release' },
    { type: 'ack', rev: 1, ok: true, scene: { elements: [] } },
    { type: 'ack', rev: 1, ok: false, error: 'nope' },
    { type: 'sync' },
    { type: 'ping', t: 123 },
    { type: 'open-result', reqId: 'r1', ok: true },
  ];
  for (const m of valid) {
    const parsed = parseClientMessage(JSON.stringify(m));
    assert.ok(parsed, `should accept ${JSON.stringify(m)}`);
    assert.equal(parsed!.type, m.type);
  }
  assert.equal(parseClientMessage(encodeWsMessage({ type: 'ping', t: 5 }))?.type, 'ping');
  const invalid = [
    'not json',
    '[]',
    '{}',
    JSON.stringify({ type: 'nope' }),
    JSON.stringify({ type: 'hello', v: 2, role: 'browser', ws: 'default' }),
    JSON.stringify({ type: 'hello', v: 1, role: 'admin', ws: 'default' }),
    JSON.stringify({ type: 'hello', v: 1, role: 'browser', ws: '' }),
    JSON.stringify({ type: 'hello', v: 1, role: 'browser', ws: 'x'.repeat(65) }),
    JSON.stringify({ type: 'hello', v: 1, role: 'browser', ws: 'default', doc: 7 }),
    JSON.stringify({ type: 'hello', v: 1, role: 'browser', ws: 'default', target: 'pdf' }),
    JSON.stringify({ type: 'subscribe', doc: '' }),
    JSON.stringify({ type: 'subscribe', doc: 'x'.repeat(513) }),
    JSON.stringify({ type: 'update', seq: '1', baseRev: 0, scene: { elements: [] } }),
    JSON.stringify({ type: 'update', seq: 1, baseRev: 0, scene: {} }),
    JSON.stringify({ type: 'update', seq: 1, baseRev: 0, scene: { elements: 'x' } }),
    JSON.stringify({ type: 'ack', rev: 1 }),
    JSON.stringify({ type: 'ack', rev: '1', ok: true }),
    JSON.stringify({ type: 'open-result', reqId: 1, ok: true }),
    JSON.stringify({ type: 'open-result', reqId: 'r', ok: 'yes' }),
  ];
  for (const raw of invalid) assert.equal(parseClientMessage(raw), null, `should reject ${raw}`);
  assert.equal(parseClientMessage(123), null);
  // Unknown-but-well-formed fields are preserved for forward compatibility.
  const extra = parseClientMessage(JSON.stringify({ type: 'ping', t: 1, extra: 'x' })) as any;
  assert.equal(extra.extra, 'x');

  assert.deepEqual(parseServerMessage('{"type":"pong","t":1}'), { type: 'pong', t: 1 });
  assert.equal(parseServerMessage('not json'), null);
  assert.equal(parseServerMessage('[]'), null);
  assert.equal(parseServerMessage('{}'), null);
  assert.equal(parseServerMessage(5), null);
  // target helpers.
  assert.equal(targetKind('browser'), 'json');
  assert.equal(targetKind('obsidian'), 'note');
  assert.equal(targetKind('both'), 'note');
  assert.equal(targetMirrorsJson('both'), true);
  assert.equal(targetMirrorsJson('browser'), false);
  assert.equal(targetMirrorsJson('obsidian'), false);
});

test('logger: redacts secrets and nested/sensitive fields', () => {
  const out = redact({
    authorization: 'Bearer abc.def.ghi',
    nested: { token: 'exm_12345678_secret', password: 'pw', hash: 'scrypt$x', apikey: 'k' },
    headers: { Authorization: 'Bearer zzz' },
    message: 'failed with Bearer abcdef123 and Authorization: Bearer xyz',
    long: 'x'.repeat(600),
    arr: Array.from({ length: 30 }, (_, i) => i),
  }) as any;
  assert.equal(out.authorization, '[redacted]');
  assert.equal(out.nested.token, '[redacted]');
  assert.equal(out.nested.password, '[redacted]');
  assert.equal(out.nested.hash, '[redacted]');
  assert.equal(out.nested.apikey, '[redacted]');
  assert.equal(out.headers.Authorization, '[redacted]');
  assert.ok(!out.message.includes('abcdef123'));
  assert.ok(out.message.includes('Bearer [redacted]'));
  assert.ok(out.long.length <= 501);
  assert.equal(out.arr.length, 20);
  // Deep structures are truncated.
  let deep: any = { v: 1 };
  for (let i = 0; i < 8; i++) deep = { a: deep };
  const rdeep = redact(deep) as any;
  assert.ok(JSON.stringify(rdeep).includes('[deep]'));
  // Logger writes structured JSON lines to stderr and honors silent mode.
  const lines: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr as any).write = (chunk: any) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    const log = createLogger({ level: 'debug' });
    log.info('hello', { token: 'secret', nested: { email: 'a@b.c' } });
    log.debug('detail', { ok: true });
    log.child({ mod: 'x' }).warn('child');
    const silent = createLogger({ silent: true });
    silent.error('should not print');
  } finally {
    (process.stderr as any).write = orig;
  }
  const parsed = lines.map((l) => JSON.parse(l.trim()));
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].msg, 'hello');
  assert.equal(parsed[0].token, '[redacted]');
  assert.equal(parsed[0].level, 'info');
  assert.equal(parsed[1].msg, 'detail');
  assert.equal(parsed[2].mod, 'x');
  assert.ok(parsed.every((p) => typeof p.ts === 'string'));
});

// ------------------------------------------------------------------ scene codecs

test('obsidian codec: wraps scenes as .excalidraw.md and parses both formats', () => {
  const registry = new PresetRegistry();
  const built = buildDiagram(
    emptyScene('#f8f9fa'),
    {
      title: 'Codec Test',
      nodes: [
        { id: 'a', label: 'First node', tone: 'primary' },
        { id: 'b', label: 'Second node', tone: 'accent' },
      ],
      edges: [{ from: 'a', to: 'b', label: 'edge label' }],
    },
    registry.resolve('default'),
    1_700_000_000_000,
  );
  const scene = built.scene;
  // Add unknown props + customData; they must survive both codecs.
  scene.elements[0] = { ...scene.elements[0], customData: { plugin: { keep: true, n: 42 } }, xFutureProp: 'keep-me' } as any;
  (scene as any).futureTopLevel = { nested: [1, 2, 3] };

  // Compressed markdown.
  const md = wrapSceneAsObsidianMd(scene, { compressed: true });
  assert.ok(md.includes('excalidraw-plugin'));
  assert.ok(md.includes('```compressed-json'));
  assert.ok(!md.includes('"First node"'), 'compressed body should not contain raw JSON text');
  const parsed = parseAnyScene(md);
  assert.equal(parsed.format, 'obsidian');
  assert.equal(parsed.scene.elements.length, scene.elements.length);
  assert.equal(parsed.scene.appState.viewBackgroundColor, scene.appState.viewBackgroundColor);
  const first = parsed.scene.elements[0] as any;
  assert.deepEqual(first.customData, { plugin: { keep: true, n: 42 } });
  assert.equal(first.xFutureProp, 'keep-me');
  assert.deepEqual((parsed.scene as any).futureTopLevel, { nested: [1, 2, 3] });
  assert.ok(parsed.scene.elements.some((e) => e.type === 'text' && e.text === 'First node'));

  // Uncompressed JSON body.
  const mdPlain = wrapSceneAsObsidianMd(scene, { compressed: false });
  assert.ok(mdPlain.includes('```json'));
  assert.ok(mdPlain.includes('"excalidraw"'));
  const parsedPlain = parseAnyScene(mdPlain);
  assert.equal(parsedPlain.format, 'obsidian');
  assert.equal(parsedPlain.scene.elements.length, scene.elements.length);

  // Generated text element ids are alphanumeric block IDs so Obsidian links
  // resolve; the scene title keeps its stable id and is marked via customData.
  const textEls = parsedPlain.scene.elements.filter((e) => e.type === 'text');
  assert.ok(textEls.length >= 4);
  const title = textEls.find((e) => e.id === 'title');
  assert.ok(title, 'title element present');
  assert.equal((title as any).customData['excalidraw-mcp'].role, 'title');
  for (const t of textEls.filter((e) => e.id !== 'title')) assert.match(t.id, /^[A-Za-z0-9_-]{8}$/, `text id ${t.id}`);
  // Embedded link sections are produced for text blocks.
  assert.ok(/\[\[[A-Za-z0-9_-]{8}\]\]|%%/.test(md) || md.includes('## '));

  // Plain JSON file roundtrip.
  const jsonText = JSON.stringify({ ...scene, type: 'excalidraw', version: 2 });
  const parsedJson = parseAnyScene(jsonText);
  assert.equal(parsedJson.format, 'excalidraw');
  assert.equal(parsedJson.scene.elements.length, scene.elements.length);
  assert.equal((parsedJson.scene.elements[0] as any).xFutureProp, 'keep-me');

  // Obsidian markdown without a valid drawing block throws a ToolError.
  assert.throws(() => parseAnyScene('# Just a note\n\nNo drawing here.'), (e: any) => e instanceof ToolError && e.code === 'invalid_scene');
  assert.throws(() => parseAnyScene('{"type":"not-excalidraw","elements":[]}'), (e: any) => e instanceof ToolError && e.code === 'invalid_scene');
  assert.throws(() => parseAnyScene('not json at all'), (e: any) => e instanceof ToolError && e.code === 'invalid_scene');
  // Deleting a text element drops its block link id from the compressed body warnings-free.
  const deleted = { ...scene, elements: scene.elements.map((e, i) => (i === 0 ? { ...e, isDeleted: true } : e)) };
  const parsedDeleted = parseAnyScene(wrapSceneAsObsidianMd(deleted as any));
  assert.equal(parsedDeleted.scene.elements.length, scene.elements.length);
});
