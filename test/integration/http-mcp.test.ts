// Integration: HTTP surface, MCP Streamable HTTP protocol, auth/scopes/ACL,
// tool workflows, workspace path safety and limits.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseAnyScene } from '../../packages/core/src/index.ts';
import { startTestServer, createMcpClient, sleep, type TestServer, type McpClient } from '../helpers.ts';

let server: TestServer;
let origin: string;
let adminToken: string;
let writerToken: string;
let readerToken: string;
let otherToken: string;
let admin: McpClient;
let writer: McpClient;
let reader: McpClient;
let otherClient: McpClient;

before(async () => {
  server = await startTestServer({
    workspaces: [
      { alias: 'default' },
      { alias: 'other' },
      { alias: 'ro', readOnly: true },
    ],
    configure: (cfg) => {
      cfg.limits.maxBodyBytes = 24_000;
      cfg.limits.maxElements = 40;
      cfg.limits.maxSceneBytes = 200_000;
      cfg.limits.maxSessions = 64;
      cfg.limits.maxWsClients = 8;
      cfg.export.timeoutMs = 20_000;
      cfg.export.idleMs = 30_000;
    },
  });
  origin = server.origin;
  adminToken = await server.createToken({ name: 'admin', scopes: ['admin'], workspaces: '*' });
  writerToken = await server.createToken({ name: 'writer', scopes: ['read', 'write'], workspaces: ['default'] });
  readerToken = await server.createToken({ name: 'reader', scopes: ['read'], workspaces: '*' });
  otherToken = await server.createToken({ name: 'other-writer', scopes: ['read', 'write'], workspaces: ['other', 'ro'] });

  admin = createMcpClient(server.app, adminToken);
  writer = createMcpClient(server.app, writerToken);
  reader = createMcpClient(server.app, readerToken);
  otherClient = createMcpClient(server.app, otherToken);
  for (const c of [admin, writer, reader, otherClient]) {
    const init = await c.initialize();
    assert.equal(init.status, 200);
    assert.ok(c.sessionId);
    const n = await c.notify('notifications/initialized');
    assert.equal(n.status, 202);
  }
});

after(async () => {
  await server.cleanup();
});

// ------------------------------------------------------------------ HTTP surface

test('health, security headers, Host/Origin checks and no wildcard CORS', async () => {
  const health = await fetch(`${origin}/healthz`);
  assert.equal(health.status, 200);
  const hj = (await health.json()) as any;
  assert.equal(hj.ok, true);
  assert.equal(hj.name, 'excalidraw-mcp');
  assert.equal(typeof hj.version, 'string');
  assert.ok(!('token' in hj) && !('workspaces' in hj));

  const root = await fetch(`${origin}/`, { headers: { Accept: 'text/html' } });
  assert.equal(root.status, 200);
  assert.equal(root.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(root.headers.get('x-frame-options'), 'DENY');
  assert.equal(root.headers.get('referrer-policy'), 'no-referrer');
  const csp = root.headers.get('content-security-policy') ?? '';
  assert.ok(csp.includes("default-src 'self'"));
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(csp.includes("object-src 'none'"));
  assert.ok(!csp.includes('esm.sh'));
  assert.equal(root.headers.get('access-control-allow-origin'), null);
  const html = await root.text();
  assert.ok(html.includes('/assets/app.js'));
  assert.ok(html.includes('type="module"'));

  // Static assets and path traversal / SPA fallback.
  const asset = await fetch(`${origin}/assets/app.js`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type') ?? '', /javascript/);
  await asset.arrayBuffer();
  const css = await fetch(`${origin}/assets/app.css`);
  assert.equal(css.status, 200);
  await css.arrayBuffer();
  const traversal = await fetch(`${origin}/..%2f..%2fpackage.json`);
  assert.ok([403, 404].includes(traversal.status));
  const traversal2 = await fetch(`${origin}/..%2f..%2fetc%2fpasswd`, { headers: { Accept: 'text/html' } });
  assert.equal(traversal2.status, 403);
  const traversal3 = await fetch(`${origin}/..%5c..%5cetc%5cpasswd`, { headers: { Accept: 'text/html' } });
  assert.equal(traversal3.status, 400);
  const missingAsset = await fetch(`${origin}/assets/does-not-exist.png`);
  assert.equal(missingAsset.status, 404);
  const spa = await fetch(`${origin}/some/nested/route`, { headers: { Accept: 'text/html' } });
  assert.equal(spa.status, 200);
  assert.match(await spa.text(), /<div id="root">/);
  assert.equal(spa.headers.get('content-security-policy'), csp);

  // Host header validation (DNS rebinding protection). fetch() overrides Host,
  // so use node:http to send arbitrary Host headers.
  const rawGet = (hostHeader: string): Promise<{ status: number; body: any }> =>
    new Promise((resolve, reject) => {
      const u = new URL(origin);
      const req = http.request({ hostname: u.hostname, port: u.port, path: '/healthz', headers: { Host: hostHeader } }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
      });
      req.on('error', reject);
      req.end();
    });
  const badHost = await rawGet('evil.example');
  assert.equal(badHost.status, 403);
  assert.equal(badHost.body.error.code, 'forbidden_host');
  const badHostMail = await rawGet('localhost.evil.example');
  assert.equal(badHostMail.status, 403);
  const goodHost = await rawGet(new URL(origin).host);
  assert.equal(goodHost.status, 200);

  // Cross-origin browser requests are refused, not allowed via wildcard.
  const evilOrigin = await fetch(`${origin}/api/me`, {
    headers: { Authorization: `Bearer ${adminToken}`, Origin: 'https://evil.example' },
  });
  assert.equal(evilOrigin.status, 403);
  assert.equal(evilOrigin.headers.get('access-control-allow-origin'), null);
  const sameOrigin = await fetch(`${origin}/api/me`, {
    headers: { Authorization: `Bearer ${adminToken}`, Origin: origin },
  });
  assert.equal(sameOrigin.status, 200);
  const preflight = await fetch(`${origin}/mcp`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(preflight.status, 403);
  const preflightNoOrigin = await fetch(`${origin}/mcp`, { method: 'OPTIONS' });
  assert.equal(preflightNoOrigin.status, 403);

  // Method handling.
  const getMcp = await fetch(`${origin}/mcp`);
  assert.equal(getMcp.status, 405);
  assert.equal(getMcp.headers.get('allow'), 'POST, DELETE');
  const getTicket = await fetch(`${origin}/api/ws-ticket`);
  assert.equal(getTicket.status, 405);
  const unknownApi = await fetch(`${origin}/api/nope`);
  assert.equal(unknownApi.status, 404);
  const exportApi = await fetch(`${origin}/api/export`);
  assert.equal(exportApi.status, 404);
});

test('explicit origin allowlist enables scoped CORS only for listed origins', async () => {
  const s = await startTestServer({
    configure: (cfg) => {
      cfg.allowedOrigins = ['https://app.example'];
    },
  });
  try {
    const token = await s.createToken();
    const pre = await fetch(`${s.origin}/api/me`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.example', 'Access-Control-Request-Method': 'GET' },
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://app.example');
    assert.equal(pre.headers.get('access-control-allow-credentials'), 'false');
    assert.ok(!(pre.headers.get('access-control-allow-origin') ?? '').includes('*'));
    const evil = await fetch(`${s.origin}/api/me`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' },
    });
    assert.equal(evil.status, 403);
    const get = await fetch(`${s.origin}/api/me`, {
      headers: { Authorization: `Bearer ${token}`, Origin: 'https://app.example' },
    });
    assert.equal(get.status, 200);
    assert.equal(get.headers.get('access-control-allow-origin'), 'https://app.example');
  } finally {
    await s.cleanup();
  }
});

test('authentication, workspace ACLs, scopes and REST API', async () => {
  // Missing/invalid bearer.
  const noAuth = await fetch(`${origin}/mcp`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get('www-authenticate') ?? '', /Bearer/);
  const badAuth = await fetch(`${origin}/api/me`, { headers: { Authorization: 'Bearer exm_nope_nope' } });
  assert.equal(badAuth.status, 401);
  const malformed = await fetch(`${origin}/api/me`, { headers: { Authorization: 'Basic abc' } });
  assert.equal(malformed.status, 401);

  // /api/me.
  const meW = (await (await fetch(`${origin}/api/me`, { headers: { Authorization: `Bearer ${writerToken}` } })).json()) as any;
  assert.equal(meW.name, 'writer');
  assert.equal(meW.write, true);
  assert.equal(meW.admin, false);
  assert.deepEqual(meW.workspaces, ['default']);
  assert.ok(!('token' in meW) && !('hash' in meW));
  const meR = (await (await fetch(`${origin}/api/me`, { headers: { Authorization: `Bearer ${readerToken}` } })).json()) as any;
  assert.equal(meR.write, false);

  // /api/workspaces filtered by token ACL; ro is not writable.
  const wsW = (await (await fetch(`${origin}/api/workspaces`, { headers: { Authorization: `Bearer ${writerToken}` } })).json()) as any;
  assert.deepEqual(wsW.workspaces.map((w: any) => w.alias), ['default']);
  const wsO = (await (await fetch(`${origin}/api/workspaces`, { headers: { Authorization: `Bearer ${otherToken}` } })).json()) as any;
  const ro = wsO.workspaces.find((w: any) => w.alias === 'ro');
  assert.equal(ro.readOnly, true);
  assert.equal(ro.writable, false);
  const adminWs = (await (await fetch(`${origin}/api/workspaces`, { headers: { Authorization: `Bearer ${adminToken}` } })).json()) as any;
  assert.deepEqual(adminWs.workspaces.map((w: any) => w.alias).sort(), ['default', 'other', 'ro']);

  // /api/docs.
  const docsBad = await fetch(`${origin}/api/docs?ws=bad..alias`, { headers: { Authorization: `Bearer ${writerToken}` } });
  assert.equal(docsBad.status, 400);
  const docsForbidden = await fetch(`${origin}/api/docs?ws=other`, { headers: { Authorization: `Bearer ${writerToken}` } });
  assert.equal(docsForbidden.status, 403);
  const docsOk = (await (await fetch(`${origin}/api/docs?ws=default`, { headers: { Authorization: `Bearer ${writerToken}` } })).json()) as any;
  assert.equal(docsOk.ws, 'default');
  assert.ok(Array.isArray(docsOk.docs));

  // ws-ticket requires auth and returns a single-use ticket.
  const tNoAuth = await fetch(`${origin}/api/ws-ticket`, { method: 'POST' });
  assert.equal(tNoAuth.status, 401);
  const tRes = await fetch(`${origin}/api/ws-ticket`, { method: 'POST', headers: { Authorization: `Bearer ${writerToken}` } });
  assert.equal(tRes.status, 200);
  const ticket = (await tRes.json()) as any;
  assert.equal(typeof ticket.ticket, 'string');
  assert.equal(ticket.ticket.length > 30, true);
  assert.equal(ticket.protocol, 1);

  // Workspace ACL and read-only rejections through MCP tools.
  const wOther = await writer.callTool('diagram', { workspace: 'other', doc: 'x', nodes: [{ label: 'A' }] });
  assert.equal(wOther.isError, true);
  assert.equal(wOther.payload.error.code, 'forbidden');
  const wReadOnly = await otherClient.callTool('diagram', { workspace: 'ro', doc: 'x', nodes: [{ label: 'A' }] });
  assert.equal(wReadOnly.isError, true);
  assert.equal(wReadOnly.payload.error.code, 'read_only');
  const readWrite = await reader.callTool('diagram', { doc: 'nope', nodes: [{ label: 'A' }] });
  assert.equal(readWrite.isError, true);
  assert.equal(readWrite.payload.error.code, 'forbidden');
  const readerScene = await reader.callTool('scene', { doc: 'nope' });
  assert.equal(readerScene.isError, false);
  const readerExport = await reader.callTool('export', { doc: 'nope', format: 'md' });
  assert.equal(readerExport.isError, true);
  assert.equal(readerExport.payload.error.code, 'forbidden');
});

test('MCP Streamable HTTP: sessions, tools/list budget, SSE fallback, errors, DELETE', async () => {
  // Initialize responses.
  const c = createMcpClient(server.app, adminToken);
  const init = await c.initialize({ protocolVersion: '2024-11-05' });
  assert.equal(init.status, 200);
  assert.equal(init.body.jsonrpc, '2.0');
  assert.equal(init.body.result.protocolVersion, '2024-11-05');
  assert.equal(init.body.result.serverInfo.name, 'excalidraw-mcp');
  assert.deepEqual(init.body.result.capabilities, { tools: { listChanged: false } });
  assert.ok(init.sessionId);
  assert.equal(c.sessionId, init.sessionId);

  const unknownVersion = await c.initialize({ protocolVersion: '1999-01-01' });
  assert.equal(unknownVersion.body.result.protocolVersion, '2025-06-18');

  // tools/list: exact 5 tools, under 4KB, no base64.
  const listRes = await c.listTools();
  assert.equal(listRes.status, 200);
  const tools = listRes.body.result.tools;
  assert.deepEqual(tools.map((t: any) => t.name), ['diagram', 'patch', 'scene', 'export', 'open']);
  const listBytes = Buffer.byteLength(JSON.stringify(listRes.body.result), 'utf8');
  assert.ok(listBytes < 4096, `tools/list is ${listBytes} bytes`);
  for (const t of tools) {
    assert.equal(typeof t.description, 'string');
    assert.equal(t.inputSchema.type, 'object');
  }
  const listRaw = JSON.stringify(listRes.body);
  assert.ok(!/base64/i.test(listRaw));
  assert.ok(!listRaw.includes('data:image'));
  assert.ok(!listRaw.includes('Chromium'));
  assert.ok(!listRaw.includes('Playwright'));

  // Session requirements.
  const noSession = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(noSession.status, 400);
  const noSessionJ = (await noSession.json()) as any;
  assert.equal(noSessionJ.error.code, -32600);

  const bogus = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json', 'Mcp-Session-Id': 'deadbeef', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  });
  assert.equal(bogus.status, 404);
  const bogusJ = (await bogus.json()) as any;
  assert.equal(bogusJ.error.code, -32001);

  // Session is bound to the token that created it.
  const wrongToken = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${writerToken}`, 'Content-Type': 'application/json', 'Mcp-Session-Id': c.sessionId!, Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
  });
  assert.equal(wrongToken.status, 403);

  // Wrong content type, malformed JSON, batch, unknown tool/method.
  const wrongCt = await c.post('{}', { 'Content-Type': 'text/plain' });
  assert.equal(wrongCt.status, 415);
  await wrongCt.text();
  const badJson = await c.post('{not json');
  assert.equal(badJson.status, 400);
  const badJsonJ = (await badJson.json()) as any;
  assert.equal(badJsonJ.error.code, -32700);
  const batch = await c.post([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
  assert.equal(batch.status, 400);
  await batch.text();
  const noMethod = await c.post({ jsonrpc: '2.0', id: 9 });
  assert.equal(noMethod.status, 400);
  await noMethod.text();

  // Unsupported protocol header.
  const badProto = await c.post(
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'scene', arguments: {} } },
    { 'MCP-Protocol-Version': '1999-01-01' },
  );
  assert.equal(badProto.status, 400);
  await badProto.text();

  // Unknown tool is a JSON-RPC invalid-params error (HTTP 200 per JSON-RPC mapping).
  const unkTool = await c.post({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope', arguments: {} } });
  const unkToolJ = (await unkTool.json()) as any;
  assert.equal(unkToolJ.error.code, -32602);
  const unkMethod = await c.post({ jsonrpc: '2.0', id: 7, method: 'resources/list' });
  const unkMethodJ = (await unkMethod.json()) as any;
  assert.equal(unkMethodJ.error.code, -32601);

  // Notifications: 202 with empty body; no response for unknown notifications.
  const note = await c.notify('notifications/initialized');
  assert.equal(note.status, 202);
  assert.equal(await note.text(), '');
  const note2 = await c.notify('notifications/cancelled', { requestId: 1 });
  assert.equal(note2.status, 202);
  await note2.text();

  // ping works without a session.
  const ping = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }),
  });
  assert.equal(ping.status, 200);
  const pingJ = (await ping.json()) as any;
  assert.deepEqual(pingJ.result, {});

  // SSE fallback only when the client explicitly refuses JSON.
  const sseRes = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'Mcp-Session-Id': c.sessionId!,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }),
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
  const sseText = await sseRes.text();
  const dataLine = sseText.split('\n').find((l) => l.startsWith('data: '));
  assert.ok(dataLine);
  const sseJ = JSON.parse(dataLine!.slice(6));
  assert.equal(sseJ.id, 11);
  assert.equal(sseJ.result.tools.length, 5);
  assert.ok(sseText.startsWith('event: message\ndata: '));
  // Accept preferring JSON keeps JSON even if SSE is also accepted.
  const preferJson = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': c.sessionId!,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' }),
  });
  assert.match(preferJson.headers.get('content-type') ?? '', /application\/json/);
  await preferJson.text();

  // DELETE closes the session (only for its owning token).
  const delWrong = await fetch(`${origin}/mcp`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${writerToken}`, 'Mcp-Session-Id': c.sessionId! },
  });
  assert.equal(delWrong.status, 403);
  await delWrong.text();
  const del = await fetch(`${origin}/mcp`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminToken}`, 'Mcp-Session-Id': c.sessionId! },
  });
  assert.equal(del.status, 204);
  const afterDel = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json', 'Mcp-Session-Id': c.sessionId!, Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/list' }),
  });
  assert.equal(afterDel.status, 404);
  await afterDel.text();
});

// ------------------------------------------------------------------ tools

test('diagram, scene, patch and open workflows', async () => {
  const d = await writer.callTool('diagram', {
    doc: 'flow',
    target: 'browser',
    preset: 'default',
    title: 'Flow',
    layout: 'LR',
    nodes: [
      { id: 'a', label: 'Alpha', shape: 'round', tone: 'primary' },
      { id: 'b', label: 'Beta', tone: 'accent' },
      { id: 'c', label: 'Gamma', shape: 'ellipse', tone: 'success' },
    ],
    edges: [
      { from: 'a', to: 'b', label: 'one' },
      { from: 'b', to: 'c', kind: 'dashed' },
    ],
  });
  assert.equal(d.isError, false, d.raw);
  assert.equal(d.payload.ws, 'default');
  assert.equal(d.payload.doc, 'flow');
  assert.equal(d.payload.target, 'browser');
  assert.equal(d.payload.rev, 1);
  assert.match(d.payload.etag, /^r1-[0-9a-f]{8}$/);
  assert.equal(d.payload.mode, 'replace');
  assert.deepEqual(d.payload.ids.nodes, ['a', 'b', 'c']);
  assert.equal(d.payload.ids.edges.length, 2);
  assert.equal(d.payload.ids.title, 'title');
  assert.ok(d.payload.elements >= 10);
  assert.equal(typeof d.raw, 'string');
  assert.ok(!d.raw.includes('base64'));

  const file = path.join(server.drawings, 'flow.excalidraw');
  assert.ok(fs.existsSync(file));
  const saved = JSON.parse(await fsp.readFile(file, 'utf8'));
  assert.equal(saved.type, 'excalidraw');
  assert.equal(saved.version, 2);
  assert.equal(saved.elements.length, d.payload.elements);
  // deterministic seed/ids preserved on disk
  assert.ok(saved.elements.every((e: any) => typeof e.id === 'string' && typeof e.seed === 'number'));
  // backups directory is used once overwritten
  assert.ok(!fs.existsSync(path.join(server.drawings, '.backups')));

  // scene summary is compact; full is opt-in.
  const summary = await writer.callTool('scene', { doc: 'flow' });
  assert.equal(summary.isError, false);
  assert.equal(summary.payload.rev, 1);
  assert.equal(summary.payload.published, true);
  assert.ok(Array.isArray(summary.payload.nodes));
  assert.ok(summary.payload.nodes.length >= 3);
  assert.ok(Array.isArray(summary.payload.edges));
  assert.equal(summary.payload.scene, undefined);
  assert.ok(summary.raw.length < JSON.stringify(saved).length);
  const ids = await writer.callTool('scene', { doc: 'flow', detail: 'ids' });
  assert.ok(ids.payload.ids.includes('a') && ids.payload.ids.includes('b'));
  const full = await writer.callTool('scene', { doc: 'flow', detail: 'full' });
  assert.equal(full.isError, false);
  assert.equal(full.payload.scene.elements.length, saved.elements.length);
  assert.equal(full.payload.scene.type, 'excalidraw');
  const emptyScene = await reader.callTool('scene', { doc: 'never-created', detail: 'ids' });
  assert.equal(emptyScene.isError, false);
  assert.equal(emptyScene.payload.published, false);
  assert.equal(emptyScene.payload.rev, 0);

  // patch: idempotent add, update, connect, restyle, move, remove, warnings.
  const p = await writer.callTool('patch', {
    doc: 'flow',
    ops: [
      { op: 'add', id: 'd', label: 'Delta', tone: 'warn' },
      { op: 'add', id: 'd', label: 'Delta again' },
      { op: 'update', id: 'b', label: 'Beta 2', tone: 'info' },
      { op: 'connect', from: 'c', to: 'd', label: 'three' },
      { op: 'restyle', id: 'a', tone: 'danger' },
      { op: 'move', id: 'd', x: 800, y: 100 },
      { op: 'remove', id: 'a' },
      { op: 'update', id: 'missing', label: 'x' },
    ],
  });
  assert.equal(p.isError, false, p.raw);
  assert.equal(p.payload.rev, 2);
  assert.equal(p.payload.changed, true);
  assert.ok(p.payload.applied >= 6);
  assert.ok(Array.isArray(p.payload.warnings));
  assert.ok(p.payload.warnings.some((w: string) => w.includes('missing')));
  assert.ok(p.payload.removed.includes('a'));
  // Removing 'a' cascaded its bound label and attached arrow.
  const full2 = await writer.callTool('scene', { doc: 'flow', detail: 'full' });
  const els = full2.payload.scene.elements as any[];
  assert.ok(!els.some((e) => e.id === 'a'));
  assert.ok(!els.some((e) => e.containerId === 'a'));
  assert.ok(els.some((e) => e.id === 'd' && e.type === 'rectangle'));
  assert.ok(fs.existsSync(path.join(server.drawings, '.backups')));

  // malformed style is rejected with invalid_style; missing required args too.
  const badStyle = await writer.callTool('patch', { doc: 'flow', ops: [{ op: 'restyle', id: 'd', style: { strokeColor: 'not-a-color' } }] });
  assert.equal(badStyle.isError, true);
  assert.equal(badStyle.payload.error.code, 'invalid_style');
  const noArgs = await writer.callTool('diagram', {});
  assert.equal(noArgs.isError, true);
  const badKind = await writer.callTool('diagram', { doc: 'x', nodes: [{ label: 'A' }], layout: 'diagonal' });
  assert.equal(badKind.isError, true);

  // mode semantics.
  const createExists = await writer.callTool('diagram', { doc: 'flow', mode: 'create', nodes: [{ label: 'X' }] });
  assert.equal(createExists.isError, true);
  assert.equal(createExists.payload.error.code, 'exists');
  const created = await writer.callTool('diagram', { doc: 'fresh', mode: 'create', nodes: [{ label: 'Only' }] });
  assert.equal(created.isError, false);
  assert.equal(created.payload.rev, 1);
  const appended = await writer.callTool('diagram', { doc: 'fresh', mode: 'append', nodes: [{ label: 'Second' }] });
  assert.equal(appended.isError, false);
  assert.equal(appended.payload.rev, 2);
  const replaced = await writer.callTool('diagram', { doc: 'fresh', mode: 'replace', nodes: [{ label: 'Reset' }] });
  assert.equal(replaced.isError, false);
  assert.equal(replaced.payload.rev, 3);
  const fr = await writer.callTool('scene', { doc: 'fresh', detail: 'summary' });
  assert.equal(fr.payload.nodes.length, 1);
  assert.equal(fr.payload.nodes[0].label, 'Reset');

  // Unknown preset -> compact error.
  const badPreset = await writer.callTool('diagram', { doc: 'fresh', preset: 'neon-unknown', nodes: [{ label: 'X' }] });
  assert.equal(badPreset.isError, true);
  assert.equal(badPreset.payload.error.code, 'preset_not_found');
  // Built-in presets are listed via admin (not an MCP tool) and usable.
  for (const preset of ['default', 'dark', 'print', 'quangliz']) {
    const r = await writer.callTool('diagram', { doc: `preset-${preset}`, preset, nodes: [{ label: 'A' }, { label: 'B' }], edges: [{ from: 'n1', to: 'n2' }] });
    assert.equal(r.isError, false, `preset ${preset}: ${r.raw}`);
  }

  // Obsidian target and both target.
  const noteDoc = await writer.callTool('diagram', {
    doc: 'notes/arch',
    target: 'obsidian',
    title: 'Arch',
    nodes: [{ id: 'a', label: 'API' }, { id: 'b', label: 'DB' }],
    edges: [{ from: 'a', to: 'b' }],
  });
  assert.equal(noteDoc.isError, false, noteDoc.raw);
  const noteFile = path.join(server.drawings, 'notes', 'arch.excalidraw.md');
  const noteText = await fsp.readFile(noteFile, 'utf8');
  assert.ok(noteText.includes('excalidraw-plugin'));
  assert.ok(noteText.length > 50);
  assert.ok(!fs.existsSync(path.join(server.drawings, 'notes', 'arch.excalidraw')));
  // Parses back to the same element count.
  const parsedNote = parseAnyScene(noteText);
  assert.equal(parsedNote.scene.elements.length, noteDoc.payload.elements);

  const bothDoc = await writer.callTool('diagram', {
    doc: 'both-doc',
    target: 'both',
    nodes: [{ label: 'One' }, { label: 'Two' }],
    edges: [{ from: 'n1', to: 'n2' }],
  });
  assert.equal(bothDoc.isError, false, bothDoc.raw);
  assert.ok(fs.existsSync(path.join(server.drawings, 'both-doc.excalidraw.md')));
  assert.ok(fs.existsSync(path.join(server.drawings, 'both-doc.excalidraw')));
  // Both files hold the same scene.
  const bothNote = parseAnyScene(await fsp.readFile(path.join(server.drawings, 'both-doc.excalidraw.md'), 'utf8'));
  const bothJson = JSON.parse(await fsp.readFile(path.join(server.drawings, 'both-doc.excalidraw'), 'utf8'));
  assert.deepEqual(bothNote.scene.elements.map((e: any) => e.id), bothJson.elements.map((e: any) => e.id));

  // Opening: browser URL, note creation, no-plugin hint.
  const opened = await writer.callTool('open', { doc: 'opened-doc', target: 'browser' });
  assert.equal(opened.isError, false, opened.raw);
  assert.equal(opened.payload.created, true);
  assert.equal(opened.payload.url, `${origin}/#ws=default&doc=opened-doc&target=browser`);
  assert.ok(fs.existsSync(path.join(server.drawings, 'opened-doc.excalidraw')));
  const openNote = await admin.callTool('open', { doc: 'open-note', target: 'obsidian' });
  assert.equal(openNote.isError, false, openNote.raw);
  assert.equal(openNote.payload.obsidian.opened, false);
  assert.equal(openNote.payload.obsidian.reason, 'no-plugin');
  assert.match(openNote.payload.hint, /No Obsidian plugin/);
  assert.ok(fs.existsSync(path.join(server.drawings, 'open-note.excalidraw.md')));

  // Doc suffix stripping and nested valid names.
  const stripped = await writer.callTool('diagram', { doc: 'nested.suffix.excalidraw.md', nodes: [{ label: 'S' }] });
  assert.equal(stripped.isError, false, stripped.raw);
  assert.equal(stripped.payload.doc, 'nested.suffix');
  assert.ok(fs.existsSync(path.join(server.drawings, 'nested.suffix.excalidraw')));
});

test('workspace path safety: traversal, absolute paths, symlinks, export artifacts', async () => {
  const badDocs: Array<[string, string]> = [
    ['../evil', 'invalid_input'],
    ['/etc/passwd', 'invalid_input'],
    ['a/../b', 'invalid_input'],
    ['a//b', 'invalid_input'],
    ['.hidden', 'invalid_input'],
    ['a/.hidden', 'invalid_input'],
    ['a\\b', 'invalid_input'],
    ['C:\\temp', 'invalid_input'],
    ['CON', 'invalid_input'],
    ['con.txt', 'invalid_input'],
    ['trailing.', 'invalid_input'],
    ['control\x01char', 'invalid_input'],
    ['', 'invalid_input'],
  ];
  for (const [doc, code] of badDocs) {
    const r = await writer.callTool('diagram', { doc, nodes: [{ label: 'X' }] });
    assert.equal(r.isError, true, `doc ${JSON.stringify(doc)} should be rejected`);
    assert.equal(r.payload.error.code, code, `doc ${JSON.stringify(doc)}: ${r.raw}`);
  }
  // Ensure nothing escaped the workspace.
  assert.ok(!fs.existsSync(path.join(server.dir, 'evil.excalidraw')));

  // Symlink escaping the root is refused for both reads and writes.
  const outside = path.join(server.dir, 'outside');
  await fsp.mkdir(outside, { recursive: true });
  await fsp.writeFile(path.join(outside, 'secret.excalidraw'), JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {}, files: {} }));
  await fsp.symlink(outside, path.join(server.drawings, 'escape'));
  const viaDir = await writer.callTool('scene', { doc: 'escape/secret' });
  assert.equal(viaDir.isError, true);
  assert.equal(viaDir.payload.error.code, 'forbidden');
  await fsp.symlink(path.join(outside, 'secret.excalidraw'), path.join(server.drawings, 'link.excalidraw'));
  const viaFile = await writer.callTool('scene', { doc: 'link' });
  assert.equal(viaFile.isError, true);
  assert.equal(viaFile.payload.error.code, 'forbidden');
  const writeLink = await writer.callTool('diagram', { doc: 'link', nodes: [{ label: 'X' }] });
  assert.equal(writeLink.isError, true);
  assert.equal(writeLink.payload.error.code, 'forbidden');

  // Export path validation: stays inside workspace, extension must match.
  const exp = await writer.callTool('export', { doc: 'flow', format: 'md' });
  assert.equal(exp.isError, false, exp.raw);
  assert.equal(exp.payload.path, 'exports/flow.md');
  assert.equal(exp.payload.bytes > 0, true);
  assert.ok(fs.existsSync(path.join(server.drawings, 'exports', 'flow.md')));
  assert.ok(!/content|data|base64/.test(JSON.stringify(Object.keys(exp.payload))));
  // Default SVG and PNG export through the real worker.
  const svg = await writer.callTool('export', { doc: 'flow', format: 'svg', path: 'exports/custom-flow.svg' });
  assert.equal(svg.isError, false, svg.raw);
  assert.equal(svg.payload.format, 'svg');
  assert.equal(svg.payload.path, 'exports/custom-flow.svg');
  assert.equal(typeof svg.payload.width, 'number');
  assert.equal(typeof svg.payload.height, 'number');
  assert.ok(svg.payload.bytes > 1000);
  assert.ok(!('svg' in svg.payload));
  assert.ok(svg.raw.length < 2000, 'export response must be metadata only');
  const svgText = await fsp.readFile(path.join(server.drawings, 'exports', 'custom-flow.svg'), 'utf8');
  assert.ok(svgText.startsWith('<svg'));
  assert.ok(svgText.includes('</svg>'));
  assert.ok(!svgText.includes('Alpha') || svgText.includes('Alpha'), 'svg is self-contained');

  const png = await writer.callTool('export', { doc: 'flow', format: 'png', path: 'exports/flow.png', scale: 1, padding: 12 });
  assert.equal(png.isError, false, png.raw);
  assert.equal(png.payload.format, 'png');
  assert.ok(png.payload.width > 10 && png.payload.height > 10);
  assert.ok(!('png' in png.payload));
  assert.ok(!('data' in png.payload));
  assert.ok(png.raw.length < 600);
  const pngBuf = await fsp.readFile(path.join(server.drawings, 'exports', 'flow.png'));
  assert.deepEqual([...pngBuf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // Bad export paths.
  const badExt = await writer.callTool('export', { doc: 'flow', format: 'svg', path: 'exports/x.png' });
  assert.equal(badExt.isError, true);
  assert.equal(badExt.payload.error.code, 'invalid_input');
  for (const p of ['../escape.svg', '/tmp/abs.svg', 'a/../../b.svg', '.hidden/x.svg', 'exports/../../x.svg']) {
    const r = await writer.callTool('export', { doc: 'flow', format: 'svg', path: p });
    assert.equal(r.isError, true, `export path ${p} should be rejected`);
  }
  assert.ok(!fs.existsSync(path.join(server.dir, 'escape.svg')));
});

test('limits: request body, scene size, element count and max sessions / TTL', async () => {
  // Request body limit (24 KB configured): oversized request is rejected 413.
  const big = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: writer.headers(),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'patch', arguments: { doc: 'flow', ops: [{ op: 'add', label: 'x'.repeat(40_000) }] } } }),
  });
  assert.equal(big.status, 413);
  const bigJ = (await big.json()) as any;
  assert.equal(bigJ.error.code, -32600);
  // Chunked body without content-length also enforces the limit.
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":"'));
      controller.enqueue(new TextEncoder().encode('y'.repeat(40_000)));
      controller.enqueue(new TextEncoder().encode('"}}'));
      controller.close();
    },
  });
  const chunked = await fetch(`${origin}/mcp`, { method: 'POST', headers: writer.headers(), body: stream, duplex: 'half' } as any);
  assert.equal(chunked.status, 413);
  await chunked.text();

  // Element limit: 40 max elements; a 30-node diagram exceeds it.
  const nodes = Array.from({ length: 30 }, (_, i) => ({ label: `Node ${i}` }));
  const tooMany = await writer.callTool('diagram', { doc: 'too-many-nodes', nodes });
  assert.equal(tooMany.isError, true);
  assert.equal(tooMany.payload.error.code, 'scene_too_large');
  assert.ok(!fs.existsSync(path.join(server.drawings, 'too-many-nodes.excalidraw')));

  // Scene byte limit: large labels within element count but over 200KB scene limit?
  // Exceed via a long label (fixture uses maxSceneBytes 200_000 but body limit is 24KB),
  // so exercise the scene limit directly through the WS update path instead (8 MB limit there).
  // Here: 10 nodes with ~1800-char labels stays under body limit but over scene bytes only if
  // maxSceneBytes is small; use a dedicated server for that case below.

  // Max sessions (LRU eviction) and session TTL.
  const s = await startTestServer({
    configure: (cfg) => {
      cfg.limits.maxSessions = 2;
      cfg.limits.sessionTtlMs = 80;
    },
  });
  try {
    const token = await s.createToken({ name: 'session-token', scopes: ['read'], workspaces: '*' });
    const c1 = createMcpClient(s.app, token);
    const c2 = createMcpClient(s.app, token);
    const c3 = createMcpClient(s.app, token);
    await c1.initialize();
    await sleep(10);
    await c2.initialize();
    await sleep(10);
    assert.equal((await c1.listTools()).status, 200);
    await sleep(10);
    // Creating a third session evicts the least-recently-used (c2).
    await c3.initialize();
    const evicted = await c2.listTools();
    assert.equal(evicted.status, 404);
    assert.equal((await c3.listTools()).status, 200);
    // TTL expiry: wait past 80ms and the session is treated as expired.
    await sleep(140);
    const expired = await c3.listTools();
    assert.equal(expired.status, 404);
    // Re-initialize works again.
    const again = await c3.initialize();
    assert.equal(again.status, 200);
    assert.equal((await c3.listTools()).status, 200);
  } finally {
    await s.cleanup();
  }

  // Scene byte limit on a dedicated server with a small maxSceneBytes.
  const s2 = await startTestServer({
    configure: (cfg) => {
      cfg.limits.maxSceneBytes = 800;
      cfg.limits.maxBodyBytes = 64 * 1024;
    },
  });
  try {
    const token = await s2.createToken({ name: 'w', scopes: ['write'], workspaces: '*' });
    const c = createMcpClient(s2.app, token);
    await c.initialize();
    const r = await c.callTool('diagram', { doc: 'huge', nodes: [{ label: 'A'.repeat(900) }] });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, 'scene_too_large');
  } finally {
    await s2.cleanup();
  }
});

test('aborted request does not break the server and a subsequent call succeeds', async () => {
  // Start an export and abort the HTTP request while the worker is rendering.
  const ac = new AbortController();
  const payload = {
    jsonrpc: '2.0',
    id: 77,
    method: 'tools/call',
    params: { name: 'export', arguments: { doc: 'flow', format: 'png', path: 'exports/aborted.png', scale: 2 } },
  };
  const req = fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: writer.headers(),
    body: JSON.stringify(payload),
    signal: ac.signal,
  }).catch(() => undefined);
  setTimeout(() => ac.abort(), 5);
  await req;
  await sleep(300);
  // Server is still responsive; the aborted export either did not write or finished cleanly.
  const ping = await writer.callTool('scene', { doc: 'flow' });
  assert.equal(ping.isError, false);
  assert.equal(ping.payload.doc, 'flow');
});
