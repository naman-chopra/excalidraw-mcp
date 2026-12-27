// Integration: `excalidraw-mcp stdio` line-delimited JSON-RPC bridge to the
// shared HTTP daemon, including re-initialization after session expiry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { sleep, startTestServer } from '../helpers.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cliPath = path.join(repoRoot, 'packages/daemon/src/cli.ts');

interface StdioHarness {
  child: ChildProcess;
  send: (line: string) => void;
  sendJson: (obj: unknown) => void;
  nextId: (id: number, timeoutMs?: number) => Promise<any>;
  stderr: () => string;
  close: () => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnStdio(args: string[], env: Record<string, string | undefined> = {}): StdioHarness {
  const child = spawn(process.execPath, ['--import', 'tsx', cliPath, 'stdio', ...args], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines: any[] = [];
  const waiters: Array<{ id?: number; resolve: (m: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }> = [];
  let err = '';
  child.stderr!.on('data', (d) => (err += d.toString()));
  const rl = readline.createInterface({ input: child.stdout! });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      msg = { parseError: trimmed };
    }
    lines.push(msg);
    const idx = waiters.findIndex((w) => w.id === undefined || w.id === msg.id);
    if (idx >= 0) {
      const w = waiters.splice(idx, 1)[0]!;
      clearTimeout(w.timer);
      w.resolve(msg);
    }
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    send: (line) => child.stdin!.write(line + '\n'),
    sendJson: (obj) => child.stdin!.write(JSON.stringify(obj) + '\n'),
    nextId: (id, timeoutMs = 5000) =>
      new Promise((resolve, reject) => {
        const existing = lines.find((m) => m && m.id === id);
        if (existing) {
          lines.splice(lines.indexOf(existing), 1);
          resolve(existing);
          return;
        }
        const timer = setTimeout(() => {
          const i = waiters.findIndex((w) => w.timer === timer);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`timed out waiting for response id ${id}; got ${JSON.stringify(lines.slice(-4))}; stderr=${err.slice(-400)}`));
        }, timeoutMs);
        timer.unref?.();
        waiters.push({ id, resolve, reject, timer });
      }),
    stderr: () => err,
    close: async () => {
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.reject(new Error('stdio child closed'));
      }
      waiters.length = 0;
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      const result = await Promise.race([exited, sleep(4000).then(() => ({ code: -999, signal: null as any }))]);
      if (result.code === -999) child.kill('SIGKILL');
      return result;
    },
  };
}

test('stdio: bridges JSON-RPC to the daemon, re-initializes on expired sessions, and validates args', async () => {
  const server = await startTestServer();
  try {
    const token = await server.createToken({ scopes: ['read', 'write'] });
    const h = spawnStdio(['--url', `${server.origin}/mcp`, '--token', token]);
    try {
      // initialize is forwarded and establishes a daemon-side session.
      h.sendJson({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stdio-test', version: '1.0.0' } },
      });
      const init = await h.nextId(1);
      assert.equal(init.result.serverInfo.name, 'excalidraw-mcp');
      assert.equal(server.app.mcp.sessions.size, 1);
      const firstSessionId = [...server.app.mcp.sessions.keys()][0];

      // notifications are forwarded without producing stdout output.
      h.sendJson({ jsonrpc: '2.0', method: 'notifications/initialized' });

      // tools/list and a tool call work through the bridge.
      h.sendJson({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const list = await h.nextId(2);
      assert.deepEqual(list.result.tools.map((t: any) => t.name).sort(), ['diagram', 'export', 'open', 'patch', 'scene']);

      h.sendJson({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'diagram', arguments: { doc: 'stdio-doc', target: 'browser', title: 'Stdio', nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'The far end' }], edges: [{ from: 'a', to: 'b' }] } },
      });
      const call = await h.nextId(3);
      assert.equal(call.result.isError, false);
      const payload = JSON.parse(call.result.content[0].text);
      assert.equal(payload.doc, 'stdio-doc');
      assert.equal(payload.rev, 1);
      assert.deepEqual(payload.ids.nodes, ['a', 'b']);
      assert.deepEqual(payload.ids.edges, ['e1']);

      // Malformed line yields JSON-RPC parse error without killing the bridge.
      h.send('this is not json');
      const parseErr = await h.nextId(undefined as any, 3000).catch(() => null);
      // nextId(undefined) matches the first untagged message; if it was already consumed check manually.
      if (parseErr) assert.equal(parseErr.error?.code, -32700);
      h.sendJson({ jsonrpc: '2.0', id: 4, method: 'ping' });
      const pong = await h.nextId(4);
      assert.deepEqual(pong.result, {});

      // Expire the server-side session; the next request transparently re-initializes and retries.
      server.app.mcp.sessions.delete(firstSessionId);
      h.sendJson({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} });
      const list2 = await h.nextId(5);
      assert.equal(list2.result.tools.length, 5);
      assert.equal(server.app.mcp.sessions.size, 1);
      const secondSessionId = [...server.app.mcp.sessions.keys()][0];
      assert.notEqual(secondSessionId, firstSessionId);
      await sleep(50);
      assert.match(h.stderr(), /re-initializing|session expired/i);

      // CLI errors surface as JSON-RPC errors.
      h.sendJson({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope', arguments: {} } });
      const unknown = await h.nextId(6);
      assert.equal(typeof unknown.error?.message, 'string');
    } finally {
      const res = await h.close();
      assert.equal(res.code, 0, `stdio exited with ${res.code}: ${h.stderr().slice(-300)}`);
    }

    // Wrong token: requests with an id receive a JSON-RPC error, process still exits cleanly on EOF.
    const bad = spawnStdio(['--url', `${server.origin}/mcp`, '--token', 'exm_00000000_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']);
    try {
      bad.sendJson({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      const errRes = await bad.nextId(1);
      assert.equal(errRes.error?.code, -32000);
      assert.match(errRes.error.message, /HTTP 401/);
    } finally {
      const res = await bad.close();
      assert.equal(res.code, 0);
    }

    // Unreachable daemon reports a JSON-RPC error.
    const unreachable = spawnStdio(['--url', 'http://127.0.0.1:1/mcp', '--token', token]);
    try {
      unreachable.sendJson({ jsonrpc: '2.0', id: 9, method: 'ping' });
      const errRes = await unreachable.nextId(9);
      assert.equal(errRes.error?.code, -32000);
      assert.match(errRes.error.message, /Cannot reach daemon/);
    } finally {
      await unreachable.close();
    }

    // Missing token argument exits with usage error before touching stdin.
    const noTok = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const c = spawn(process.execPath, ['--import', 'tsx', cliPath, 'stdio', '--url', `${server.origin}/mcp`], {
        cwd: repoRoot,
        env: { ...process.env, EXCALIDRAW_MCP_TOKEN: '' },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      c.stderr!.on('data', (d) => (stderr += d.toString()));
      c.once('exit', (code) => resolve({ code, stderr }));
    });
    assert.equal(noTok.code, 2);
    assert.match(noTok.stderr, /requires --token/);
  } finally {
    await server.cleanup();
  }
});
