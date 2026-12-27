// Integration: TLS certificate generation + HTTPS/WSS server, and the CLI
// (init, token, workspace, doctor, cert, serve bootstrap + shutdown).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  generateSelfSignedCert,
  inspectCert,
  opensslAvailable,
} from '../../packages/daemon/src/certs.ts';
import { makeTempDir, sleep, startTestServer } from '../helpers.ts';
import { readJsonFile } from '../helpers.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cliPath = path.join(repoRoot, 'packages/daemon/src/cli.ts');

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function requestUrl(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: opts.method ?? 'GET',
        headers: opts.headers ?? {},
        rejectUnauthorized: false,
        timeout: opts.timeoutMs ?? 5000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function runCli(args: string[], env: Record<string, string | undefined> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', cliPath, ...args],
      { cwd: repoRoot, env: { ...process.env, ...env }, maxBuffer: 4 * 1024 * 1024 },
      (err: any, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(pred: () => boolean, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

test('TLS: self-signed cert generation, inspection, HTTPS server and WSS sync', async (t) => {
  if (!opensslAvailable()) {
    t.skip('openssl not available');
    return;
  }
  const tmp = await makeTempDir();
  try {
    const certPath = path.join(tmp.dir, 'certs', 'cert.pem');
    const keyPath = path.join(tmp.dir, 'certs', 'key.pem');

    // Generate with explicit SANs. Certificate is valid and contains the SANs.
    const gen = generateSelfSignedCert({ certPath, keyPath, days: 30, dnsNames: ['excalidraw.test'], ipAddresses: ['10.20.30.40'], includeLan: false });
    assert.equal(gen.created, true);
    assert.equal(gen.days, 30);
    assert.ok(fs.existsSync(certPath) && fs.existsSync(keyPath));
    if (process.platform !== 'win32') assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
    assert.ok(gen.sans.includes('localhost'));
    assert.ok(gen.sans.includes('excalidraw.test'));
    assert.ok(gen.sans.includes('127.0.0.1'));
    assert.ok(gen.sans.includes('10.20.30.40'));
    // Private LAN addresses are excluded when includeLan is false.
    const genNoForce = generateSelfSignedCert({ certPath, keyPath, days: 60 });
    assert.equal(genNoForce.created, false, 'existing cert is kept without force');
    const genForced = generateSelfSignedCert({ certPath, keyPath, days: 60, force: true, includeLan: false });
    assert.equal(genForced.created, true);
    assert.equal(genForced.days, 60);

    const info = inspectCert(certPath);
    assert.equal(info.ok, true, JSON.stringify(info));
    assert.ok((info.daysLeft ?? 0) >= 58 && (info.daysLeft ?? 0) <= 60, `daysLeft=${info.daysLeft}`);
    assert.ok(info.san && info.san.length >= 2);
    assert.match(info.subject ?? '', /excalidraw-mcp/);
    assert.equal(inspectCert(path.join(tmp.dir, 'missing.pem')).ok, false);

    // HTTPS server: healthz and MCP initialize work over TLS; plain HTTP does not.
    const server = await startTestServer({ tls: { cert: certPath, key: keyPath }, allowHttp: false });
    try {
      assert.equal(server.origin.startsWith('https://'), true);
      const health = await requestUrl(`${server.origin}/healthz`);
      assert.equal(health.status, 200);
      const body = JSON.parse(health.body);
      assert.equal(body.ok, true);
      assert.equal(body.name, 'excalidraw-mcp');

      // Plain HTTP request to the TLS port must not be served as HTTP.
      let plainStatus: number | undefined;
      try {
        const plain = await requestUrl(`${server.origin.replace('https', 'http')}/healthz`, { timeoutMs: 1500 });
        plainStatus = plain.status;
      } catch {
        plainStatus = undefined; // connection reset / hang-up is the expected outcome
      }
      assert.ok(plainStatus === undefined || plainStatus !== 200, `plain HTTP unexpectedly returned ${plainStatus}`);

      // TLS 1.2+ only: forcing TLS 1.1 on the client must fail the handshake.
      const oldTlsOk = await new Promise<boolean>((resolve) => {
        const sock = tls.connect({ host: '127.0.0.1', port: server.app.port, rejectUnauthorized: false, maxVersion: 'TLSv1.1' }, () => {
          sock.end();
          resolve(true);
        });
        sock.on('error', () => resolve(false));
        sock.setTimeout(1500, () => {
          sock.destroy();
          resolve(false);
        });
      });
      assert.equal(oldTlsOk, false, 'TLS 1.1 handshake must be refused');

      // MCP initialize over HTTPS.
      const token = await server.createToken();
      const initBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tls-test', version: '1.0.0' } },
      });
      const mcpRes = await requestUrl(`${server.origin}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: initBody,
      });
      assert.equal(mcpRes.status, 200, mcpRes.body);
      const mcpJson = JSON.parse(mcpRes.body);
      assert.equal(mcpJson.result.serverInfo.name, 'excalidraw-mcp');
      assert.ok(mcpRes.headers['mcp-session-id']);

      // WSS sync with single-use ticket and self-signed cert tolerance.
      const ticketRes = await requestUrl(`${server.origin}/api/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(ticketRes.status, 200, ticketRes.body);
      const ticket = JSON.parse(ticketRes.body).ticket;
      const wssUrl = `${server.origin.replace('https', 'wss')}/ws?ticket=${encodeURIComponent(ticket)}`;
      const ws = new WebSocket(wssUrl, { rejectUnauthorized: false });
      try {
        const helloOk = await new Promise<any>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timed out waiting for hello-ok')), 4000);
          ws.on('open', () => {
            ws.send(JSON.stringify({ type: 'hello', v: 1, role: 'browser', ws: 'default', doc: 'tls-doc' }));
          });
          ws.on('message', (data) => {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'hello-ok') {
              clearTimeout(timer);
              resolve(msg);
            }
          });
          ws.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
        assert.ok(helloOk.clientId);
        assert.equal(helloOk.role, 'browser');
      } finally {
        ws.close();
      }
    } finally {
      await server.cleanup();
    }
  } finally {
    await tmp.cleanup();
  }
});

test('CLI: version/help, init, token, workspace, cert and doctor commands', async () => {
  const tmp = await makeTempDir();
  try {
    const version = await runCli(['--version']);
    assert.equal(version.code, 0);
    assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);
    const help = await runCli(['--help']);
    assert.equal(help.code, 0);
    for (const word of ['serve', 'token', 'workspace', 'cert', 'doctor', 'init', 'stdio']) assert.ok(help.stdout.includes(word), `help missing ${word}`);
    const unknown = await runCli(['definitely-not-a-command']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /Unknown command/);
    const tokenUsage = await runCli(['token', 'revoke']);
    assert.equal(tokenUsage.code, 2);

    const dataDir = path.join(tmp.dir, 'data');
    const wsRoot = path.join(tmp.dir, 'drawings');
    const cfgPath = path.join(tmp.dir, 'config.json');

    // init creates config (+ self-signed certs when openssl is available).
    const init = await runCli(['init', '--data-dir', dataDir, '--root', wsRoot, '--output', cfgPath, '--port', '7901']);
    assert.equal(init.code, 0, init.stderr);
    assert.ok(fs.existsSync(cfgPath));
    assert.ok(fs.existsSync(wsRoot));
    assert.match(init.stdout, /Wrote /);
    const written = readJsonFile(cfgPath);
    assert.equal(written.port, 7901);
    assert.equal(written.dataDir, dataDir);
    assert.equal(written.workspaces.default.root, wsRoot);
    if (process.platform !== 'win32') assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
    if (opensslAvailable()) {
      assert.ok(fs.existsSync(path.join(dataDir, 'certs', 'cert.pem')));
      assert.ok(fs.existsSync(path.join(dataDir, 'certs', 'key.pem')));
    }
    const initAgain = await runCli(['init', '--data-dir', dataDir, '--root', wsRoot, '--output', cfgPath]);
    assert.equal(initAgain.code, 1);
    assert.match(initAgain.stderr, /already exists/);
    const initForce = await runCli(['init', '--data-dir', dataDir, '--root', wsRoot, '--output', cfgPath, '--force', '--port', '7902']);
    assert.equal(initForce.code, 0, initForce.stderr);
    assert.equal(readJsonFile(cfgPath).port, 7902);

    // token create/list/disable/enable/rotate/revoke.
    const created = await runCli(['token', 'create', '--config', cfgPath, '--name', 'laptop', '--scopes', 'read,write', '--workspaces', 'default', '--json']);
    assert.equal(created.code, 0, created.stderr);
    const createdJson = JSON.parse(created.stdout);
    assert.match(createdJson.token, /^exm_[a-z0-9]{8}_[A-Za-z0-9_-]{20,}$/);
    assert.equal(createdJson.record.name, 'laptop');
    assert.deepEqual(createdJson.record.scopes, ['read', 'write']);
    assert.deepEqual(createdJson.record.workspaces, ['default']);
    const tokenId = createdJson.record.id;
    const tokensFile = path.join(dataDir, 'tokens.json');
    assert.ok(fs.existsSync(tokensFile));
    assert.ok(!fs.readFileSync(tokensFile, 'utf8').includes(createdJson.token), 'raw token must never be stored');
    assert.equal(JSON.parse(fs.readFileSync(tokensFile, 'utf8')).tokens[0].hash.startsWith('scrypt$'), true);

    const list = await runCli(['token', 'list', '--config', cfgPath, '--json']);
    assert.equal(list.code, 0, list.stderr);
    const listJson = JSON.parse(list.stdout);
    assert.equal(listJson.tokens.length, 1);
    assert.equal(listJson.tokens[0].id, tokenId);
    assert.equal('hash' in listJson.tokens[0], false);
    assert.ok(!list.stdout.includes(createdJson.token));
    const listHuman = await runCli(['token', 'list', '--config', cfgPath]);
    assert.equal(listHuman.code, 0);
    assert.ok(listHuman.stdout.includes('laptop'));

    const disabled = await runCli(['token', 'disable', '--config', cfgPath, tokenId]);
    assert.equal(disabled.code, 0);
    assert.equal(JSON.parse((await runCli(['token', 'list', '--config', cfgPath, '--json'])).stdout).tokens[0].disabled, true);
    assert.equal((await runCli(['token', 'enable', '--config', cfgPath, tokenId])).code, 0);
    assert.equal(JSON.parse((await runCli(['token', 'list', '--config', cfgPath, '--json'])).stdout).tokens[0].disabled, false);

    const rotated = await runCli(['token', 'rotate', '--config', cfgPath, tokenId, '--json']);
    assert.equal(rotated.code, 0, rotated.stderr);
    const rotatedJson = JSON.parse(rotated.stdout);
    assert.notEqual(rotatedJson.record.id, tokenId);
    assert.match(rotatedJson.token, /^exm_/);
    const afterRotate = JSON.parse((await runCli(['token', 'list', '--config', cfgPath, '--json'])).stdout).tokens;
    assert.equal(afterRotate.length, 1);
    assert.equal(afterRotate[0].id, rotatedJson.record.id);
    const revoked = await runCli(['token', 'revoke', '--config', cfgPath, rotatedJson.record.id]);
    assert.equal(revoked.code, 0);
    assert.match(revoked.stdout, /Revoked/);
    assert.equal(JSON.parse((await runCli(['token', 'list', '--config', cfgPath, '--json'])).stdout).tokens.length, 0);
    const revokeMissing = await runCli(['token', 'revoke', '--config', cfgPath, 'missingid']);
    assert.equal(revokeMissing.code, 1);
    const badScope = await runCli(['token', 'create', '--config', cfgPath, '--name', 'x', '--scopes', 'superuser']);
    assert.equal(badScope.code, 2);
    assert.match(badScope.stderr, /Unknown scope/);

    // workspace list/info.
    const wsList = await runCli(['workspace', 'list', '--config', cfgPath, '--json']);
    assert.equal(wsList.code, 0, wsList.stderr);
    const wsJson = JSON.parse(wsList.stdout);
    assert.equal(wsJson.workspaces.length, 1);
    assert.equal(wsJson.workspaces[0].alias, 'default');
    assert.equal(wsJson.workspaces[0].root, wsRoot);
    assert.equal(wsJson.workspaces[0].exists, true);
    const wsInfo = await runCli(['workspace', 'info', 'default', '--config', cfgPath]);
    assert.equal(wsInfo.code, 0, wsInfo.stderr);
    assert.equal(JSON.parse(wsInfo.stdout).alias, 'default');
    const wsUnknown = await runCli(['workspace', 'info', 'nope', '--config', cfgPath]);
    assert.equal(wsUnknown.code, 2);
    assert.match(wsUnknown.stderr, /Unknown workspace/);

    // cert command: explicit paths, keep existing, force.
    if (opensslAvailable()) {
      const certDir = path.join(tmp.dir, 'cli-certs');
      const certRes = await runCli(['cert', '--out-dir', certDir, '--dns', 'cli.test', '--ip', '127.0.0.1', '--no-lan', '--days', '10', '--config', cfgPath]);
      assert.equal(certRes.code, 0, certRes.stderr);
      assert.match(certRes.stdout, /Generated/);
      assert.ok(fs.existsSync(path.join(certDir, 'cert.pem')));
      const inspect = inspectCert(path.join(certDir, 'cert.pem'));
      assert.equal(inspect.ok, true, JSON.stringify(inspect));
      assert.ok(inspect.san?.includes('DNS:cli.test'));
      assert.ok((inspect.daysLeft ?? 0) >= 8 && (inspect.daysLeft ?? 0) <= 10);
      const certAgain = await runCli(['cert', '--out-dir', certDir, '--no-lan', '--config', cfgPath]);
      assert.equal(certAgain.code, 0);
      assert.match(certAgain.stdout, /Existing certificate kept/);
      const badDays = await runCli(['cert', '--out-dir', certDir, '--days', '0']);
      assert.equal(badDays.code, 2);
      const onlyCert = await runCli(['cert', '--cert', path.join(certDir, 'only.pem')]);
      assert.equal(onlyCert.code, 2);
      assert.match(onlyCert.stderr, /both --cert and --key/);
    }

    // doctor --json reports structured checks; config, tls, workspace must be OK.
    const doctor = await runCli(['doctor', '--config', cfgPath, '--json']);
    assert.ok(doctor.code === 0 || doctor.code === 2, `doctor exit ${doctor.code}: ${doctor.stderr}`);
    const docJson = JSON.parse(doctor.stdout);
    assert.equal(typeof docJson.ok, 'boolean');
    const byName = new Map<string, any>(docJson.checks.map((c: any) => [c.name, c]));
    assert.equal(byName.get('config')?.ok, true);
    assert.equal(byName.get('workspace:default')?.ok, true);
    if (opensslAvailable()) assert.equal(byName.get('tls')?.ok, true, JSON.stringify(byName.get('tls')));
    assert.ok(doctor.stdout.includes('presets'));
    const doctorHuman = await runCli(['doctor', '--config', cfgPath]);
    assert.ok(doctorHuman.stdout.includes('config'));

    // Bad configuration: plain HTTP on a non-loopback address is refused.
    const badCfg = path.join(tmp.dir, 'bad-config.json');
    await fsp.writeFile(badCfg, JSON.stringify({ host: '0.0.0.0', allowHttp: true, dataDir, workspaces: { default: { root: wsRoot } } }));
    const badServe = await runCli(['serve', '--config', badCfg]);
    assert.equal(badServe.code, 2);
    assert.match(badServe.stderr, /Refusing plain HTTP/);
    // Config validation errors (scaleMax).
    const badScale = path.join(tmp.dir, 'bad-scale.json');
    await fsp.writeFile(badScale, JSON.stringify({ dataDir, workspaces: { default: { root: wsRoot } }, export: { scaleMax: 'x' } }));
    const badScaleRes = await runCli(['doctor', '--config', badScale, '--json']);
    assert.notEqual(badScaleRes.code, 0);
    const badScaleJson = JSON.parse(badScaleRes.stdout);
    assert.equal(badScaleJson.checks.find((c: any) => c.name === 'config').ok, false);
  } finally {
    await tmp.cleanup();
  }
});

test('CLI: serve prints a bootstrap admin token, answers HTTPS health/MCP, and shuts down on SIGTERM', async (t) => {
  if (!opensslAvailable()) {
    t.skip('openssl not available');
    return;
  }
  const tmp = await makeTempDir();
  let child: ChildProcess | undefined;
  try {
    const dataDir = path.join(tmp.dir, 'data');
    const wsRoot = path.join(tmp.dir, 'drawings');
    const cfgPath = path.join(tmp.dir, 'config.json');
    const init = await runCli(['init', '--data-dir', dataDir, '--root', wsRoot, '--output', cfgPath]);
    assert.equal(init.code, 0, init.stderr);
    const port = await freePort();

    child = spawn(process.execPath, ['--import', 'tsx', cliPath, 'serve', '--config', cfgPath, '--port', String(port), '--log-level', 'info'], {
      cwd: repoRoot,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d) => (stdout += d.toString()));
    child.stderr!.on('data', (d) => (stderr += d.toString()));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child!.once('exit', (code, signal) => resolve({ code, signal }));
    });

    await waitFor(() => /exm_[a-z0-9]{8}_[A-Za-z0-9_-]{20,}/.test(stdout), 8000, 'bootstrap token');
    await waitFor(() => stderr.split('\n').some((l) => l.includes('"server ready"')), 8000, 'server ready log');
    const token = /exm_[a-z0-9]{8}_[A-Za-z0-9_-]{20,}/.exec(stdout)![0];
    assert.match(stdout, /Bootstrap admin token/);
    const ready = stderr
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .find((r) => r.msg === 'server ready');
    assert.equal(ready.endpoints.mcp, `https://127.0.0.1:${port}/mcp`);

    const health = await requestUrl(`https://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).ok, true);

    const initRes = await requestUrl(`https://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      }),
    });
    // tools/list without an initialized session is rejected (400).
    assert.equal(initRes.status, 400, initRes.body);

    const initRes2 = await requestUrl(`https://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli-test', version: '1.0.0' } },
      }),
    });
    assert.equal(initRes2.status, 200, initRes2.body);
    assert.equal(JSON.parse(initRes2.body).result.serverInfo.name, 'excalidraw-mcp');

    // Bootstrap admin token works for a read-only tool (admin implies all scopes).
    const sid = String(initRes2.headers['mcp-session-id']);
    const toolsRes = await requestUrl(`https://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': sid,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    assert.equal(toolsRes.status, 200, toolsRes.body);
    const tools = JSON.parse(toolsRes.body).result.tools.map((x: any) => x.name).sort();
    assert.deepEqual(tools, ['diagram', 'export', 'open', 'patch', 'scene']);

    // Graceful shutdown.
    child.kill('SIGTERM');
    const exit = await Promise.race([exited, sleep(5000).then(() => ({ code: -999, signal: null as any }))]);
    assert.equal(exit.code, 0, `serve did not exit cleanly: ${stderr.slice(-500)}`);
    child = undefined;
    assert.ok(stderr.includes('"shutting down"'));
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    await tmp.cleanup();
  }
});
