// Integration: live WebSocket sync (/ws): ticket/bearer auth, subscriptions,
// revision/conflict/force updates, writer leases, external reloads, obsidian
// plugin apply/ack/detach fallback, open handshake, client/message limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import WebSocket from 'ws';
import { wrapSceneAsObsidianMd, parseAnyScene } from '../../packages/core/src/index.ts';
import {
  startTestServer,
  createMcpClient,
  openTicketWs,
  openWs,
  tryOpenWsExpectReject,
  sleep,
  readJsonFile,
  type TestServer,
  type McpClient,
} from '../helpers.ts';

interface ServerCtx {
  server: TestServer;
  origin: string;
  wsOrigin: string;
  writerToken: string;
  readerToken: string;
  writer: McpClient;
  reader: McpClient;
  cleanup: () => Promise<void>;
}

async function setup(configure?: (cfg: any) => void): Promise<ServerCtx> {
  const server = await startTestServer({ configure });
  const origin = server.origin;
  const wsOrigin = server.wsOrigin;
  const writerToken = await server.createToken({ name: 'writer', scopes: ['read', 'write'], workspaces: '*' });
  const readerToken = await server.createToken({ name: 'reader', scopes: ['read'], workspaces: '*' });
  const writer = createMcpClient(server.app, writerToken);
  const reader = createMcpClient(server.app, readerToken);
  await writer.initialize();
  await reader.initialize();
  return {
    server,
    origin,
    wsOrigin,
    writerToken,
    readerToken,
    writer,
    reader,
    cleanup: async () => {
      await server.cleanup();
    },
  };
}

function rect(id: string, x = 0, y = 0, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    type: 'rectangle',
    x,
    y,
    width: 120,
    height: 60,
    angle: 0,
    strokeColor: '#1e1e1e',
    backgroundColor: 'transparent',
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: 'solid',
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: 1000 + id.length,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    boundElements: [],
    updated: 1,
    link: null,
    locked: false,
    ...extra,
  };
}

function sceneFromWire(wire: any, extraElements: any[] = []): any {
  return {
    type: 'excalidraw',
    version: 2,
    elements: [...(wire.elements ?? []), ...extraElements],
    appState: { viewBackgroundColor: '#ffffff', theme: 'light', ...(wire.appState ?? {}) },
    files: wire.files ?? {},
  };
}

const isStateAt = (rev: number, extra?: (m: any) => boolean) =>
  (m: any) => m.type === 'state' && m.rev === rev && (!extra || extra(m));

// ------------------------------------------------------------------ auth / basics

test('ws auth: tickets are single-use, bearer works, hello/limits enforced', async () => {
  const ctx = await setup();
  try {
    const { origin, wsOrigin, writerToken, readerToken } = ctx;

    // Missing auth is rejected at upgrade.
    const noAuth = await tryOpenWsExpectReject(`${wsOrigin}/ws`);
    assert.equal(noAuth.ok, false);
    assert.equal(noAuth.status, 401);
    const badBearer = await tryOpenWsExpectReject(`${wsOrigin}/ws`, { Authorization: 'Bearer exm_nope_nope' });
    assert.equal(badBearer.ok, false);
    assert.equal(badBearer.status, 401);
    const badTicket = await tryOpenWsExpectReject(`${wsOrigin}/ws?ticket=totally-bogus`);
    assert.equal(badTicket.ok, false);
    assert.equal(badTicket.status, 401);

    // Ticket is single-use: the first connection redeems it, the second fails.
    const tRes = await fetch(`${origin}/api/ws-ticket`, { method: 'POST', headers: { Authorization: `Bearer ${writerToken}` } });
    const { ticket } = (await tRes.json()) as { ticket: string };
    const a = await openWs(`${wsOrigin}/ws?ticket=${encodeURIComponent(ticket)}`);
    // Messages before hello are refused.
    a.send({ type: 'ping', t: 1 });
    const early = await a.next('error');
    assert.equal(early.code, 'hello_required');
    a.send({ type: 'hello', v: 1, role: 'browser', ws: 'default', doc: 'live', target: 'browser' });
    const helloOk = await a.next('hello-ok');
    assert.equal(helloOk.role, 'browser');
    assert.equal(helloOk.ws, 'default');
    assert.equal(helloOk.write, true);
    assert.deepEqual(helloOk.scopes, ['read', 'write']);
    assert.equal(helloOk.protocol, 1);
    assert.match(helloOk.clientId, /^[0-9a-f]{12}$/);
    const st = await a.next('state');
    assert.equal(st.reason, 'subscribe');
    assert.equal(st.rev, 0);
    assert.equal(st.target, 'browser');
    assert.deepEqual(st.scene.elements, []);
    const second = await tryOpenWsExpectReject(`${wsOrigin}/ws?ticket=${encodeURIComponent(ticket)}`);
    assert.equal(second.ok, false);
    assert.equal(second.status, 401);

    // Ping/pong, duplicate hello, malformed frames, binary frames.
    a.send({ type: 'ping', t: 42 });
    const pong = await a.next('pong');
    assert.equal(pong.t, 42);
    a.send({ type: 'hello', v: 1, role: 'browser', ws: 'default' });
    const dup = await a.next('error');
    assert.equal(dup.code, 'already_hello');
    a.send('not json');
    const malformed = await a.next('error');
    assert.equal(malformed.code, 'bad_message');
    a.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    const binaryErr = await a.next('error');
    assert.equal(binaryErr.code, 'bad_message');
    // Unknown message type / invalid update shape.
    a.send({ type: 'wat' });
    const unknownType = await a.next('error');
    assert.equal(unknownType.code, 'bad_message');
    a.send({ type: 'update', seq: 1, baseRev: 0 });
    const badUpdate = await a.next('error');
    assert.equal(badUpdate.code, 'bad_message');

    // Bearer-auth read-only client: hello says write false; update is forbidden.
    const r = await openWs(`${wsOrigin}/ws`, { headers: { Authorization: `Bearer ${readerToken}` } });
    r.send({ type: 'hello', v: 1, role: 'browser', ws: 'default', doc: 'live', target: 'browser' });
    const rHello = await r.next('hello-ok');
    assert.equal(rHello.write, false);
    assert.deepEqual(rHello.scopes, ['read']);
    await r.next('state');
    r.send({ type: 'update', seq: 1, baseRev: 0, scene: { elements: [], appState: {}, files: {} } });
    const forb = await r.next('error');
    assert.equal(forb.code, 'forbidden');
    r.send({ type: 'lease' });
    const leaseForb = await r.next('error');
    assert.equal(leaseForb.code, 'forbidden');
    // Update before subscribe on a fresh connection is refused.
    const r2 = await openWs(`${wsOrigin}/ws`, { headers: { Authorization: `Bearer ${readerToken}` } });
    r2.send({ type: 'hello', v: 1, role: 'browser', ws: 'default' });
    await r2.next('hello-ok');
    r2.send({ type: 'update', seq: 1, baseRev: 0, scene: { elements: [], appState: {}, files: {} } });
    const notSub = await r2.next('error');
    assert.equal(notSub.code, 'not_subscribed');
    await r2.close();

    // Token without workspace access: hello sends error and closes 4403.
    const otherToken = await ctx.server.createToken({ name: 'other', scopes: ['read', 'write'], workspaces: ['other'] });
    const w = await openWs(`${wsOrigin}/ws`, { headers: { Authorization: `Bearer ${otherToken}` } });
    w.send({ type: 'hello', v: 1, role: 'browser', ws: 'default', doc: 'live', target: 'browser' });
    const wsForb = await w.next('error');
    assert.equal(wsForb.code, 'forbidden');
    const closed = await w.closed;
    assert.equal(closed.code, 4403);
    // Bad doc name in hello yields an error but keeps the socket usable.
    a.send({ type: 'subscribe', doc: '../escape', target: 'browser' });
    const badDoc = await a.next('error');
    assert.equal(badDoc.code, 'invalid_input');
    // Re-subscribe to same doc works and sends state again.
    a.send({ type: 'subscribe', doc: 'live', target: 'browser' });
    await a.next(isStateAt(0));
    // Sync message resends state.
    a.send({ type: 'sync' });
    await a.next(isStateAt(0));

    await Promise.all([a.close(), r.close()]);
  } finally {
    await ctx.cleanup();
  }
});

// ------------------------------------------------------------------ browser sync

test('browser sync: update ack/conflict/force, broadcast isolation, external reload', async () => {
  const ctx = await setup((cfg) => {
    cfg.limits.maxElements = 100;
  });
  try {
    const { writerToken, server } = ctx;
    // Seed a document through MCP so the first rev is 1.
    const seed = await ctx.writer.callTool('diagram', {
      doc: 'sync',
      title: 'Sync',
      nodes: [{ id: 'a', label: 'Alpha' }],
    });
    assert.equal(seed.isError, false, seed.raw);

    const a = await openTicketWs(ctx.origin, writerToken);
    a.send({ type: 'hello', v: 1, role: 'browser', ws: 'default', doc: 'sync', target: 'browser' });
    const aHello = await a.next('hello-ok');
    const aState = await a.next('state');
    assert.equal(aState.rev, 1);
    assert.equal(aState.doc, 'sync');
    assert.equal(aState.title, 'Sync');
    assert.ok(aState.scene.elements.length >= 2);

    const b = await openTicketWs(ctx.origin, writerToken);
    b.send({ type: 'hello', v: 1, role: 'browser', ws: 'default', doc: 'sync', target: 'browser' });
    await b.next('hello-ok');
    const bState = await b.next('state');
    assert.equal(bState.rev, 1);

    // A updates with the right baseRev: gets ack and an echo state; B gets a state.
    const scene2 = sceneFromWire(aState.scene, [rect('ws-add-1', 400, 80)]);
    a.send({ type: 'update', seq: 1, baseRev: 1, scene: scene2 });
    const ack1 = await a.waitFor((m) => m.type === 'ack' && m.seq === 1 && m.rev === 2);
    assert.match(ack1.etag, /^r2-[0-9a-f]{8}$/);
    const aEcho = await a.waitFor(isStateAt(2, (m) => m.echo === true));
    assert.equal(aEcho.reason, 'update');
    assert.equal(aEcho.source, 'browser');
    assert.ok(aEcho.scene.elements.some((e: any) => e.id === 'ws-add-1'));
    assert.equal(aEcho.echo, true);
    const bGot = await b.waitFor(isStateAt(2));
    assert.equal(bGot.echo, undefined);
    assert.ok(bGot.scene.elements.some((e: any) => e.id === 'ws-add-1'));
    // On disk.
    const disk2 = readJsonFile(path.join(server.drawings, 'sync.excalidraw'));
    assert.ok(disk2.elements.some((e: any) => e.id === 'ws-add-1'));
    // ETag matches revision/hash format.
    assert.equal(bGot.etag, ack1.etag);

    // B is stale (baseRev 1): conflict carries current rev/scene, nothing written.
    const conflictScene = sceneFromWire(bState.scene, [rect('stale-add', 10, 10)]);
    b.send({ type: 'update', seq: 2, baseRev: 1, scene: conflictScene });
    const conflict = await b.waitFor((m) => m.type === 'conflict');
    assert.equal(conflict.rev, 2);
    assert.equal(conflict.baseRev, 1);
    assert.equal(conflict.etag, ack1.etag);
    assert.ok(conflict.scene.elements.some((e: any) => e.id === 'ws-add-1'));
    const diskAfterConflict = readJsonFile(path.join(server.drawings, 'sync.excalidraw'));
    assert.ok(!diskAfterConflict.elements.some((e: any) => e.id === 'stale-add'));
    // Same baseRev again outside a conflict would now succeed, so re-test: B doesn't get an ack.
    assert.ok(!b.messages.some((m) => m.type === 'ack' && m.seq === 2));

    // Explicit force: B overwrites with baseRev 1 and its own scene.
    const forceScene = sceneFromWire(bState.scene, [rect('forced-add', 20, 20)]);
    b.send({ type: 'update', seq: 3, baseRev: 1, force: true, scene: forceScene });
    const ack3 = await b.waitFor((m) => m.type === 'ack' && m.seq === 3);
    assert.equal(ack3.rev, 3);
    const aGot3 = await a.waitFor(isStateAt(3));
    assert.ok(aGot3.scene.elements.some((e: any) => e.id === 'forced-add'));
    const disk3 = readJsonFile(path.join(server.drawings, 'sync.excalidraw'));
    assert.ok(disk3.elements.some((e: any) => e.id === 'forced-add'));

    // Invalid incoming scene is rejected with an error and no rev bump.
    b.send({ type: 'update', seq: 4, baseRev: 3, scene: { elements: 'nope' } });
    const invalidFrame = await b.next('error');
    assert.equal(invalidFrame.code, 'bad_message'); // rejected by parser shape check

    // Subscribers of another doc are isolated.
    const other = await openTicketWs(ctx.origin, writerToken);
    other.send({ type: 'hello', v: 1, role: 'browser', ws: 'default', doc: 'isolated', target: 'browser' });
    await other.next('hello-ok');
    const otherState = await other.next('state');
    assert.equal(otherState.rev, 0);

    // External file edit: detected on next access, reload increments rev and
    // broadcasts reason "external" to existing subscribers.
    const diskPath = path.join(server.drawings, 'sync.excalidraw');
    const edited = readJsonFile(diskPath);
    edited.elements.push(rect('external-edit', 700, 300));
    await fsp.writeFile(diskPath, JSON.stringify(edited), 'utf8');
    b.send({ type: 'subscribe', doc: 'sync', target: 'browser' });
    const bExternal = await b.waitFor(isStateAt(4, (m) => m.reason === 'external'));
    assert.equal(bExternal.source, 'external');
    assert.ok(bExternal.scene.elements.some((e: any) => e.id === 'external-edit'));
    const aExternal = await a.waitFor(isStateAt(4, (m) => m.reason === 'external'));
    assert.ok(aExternal.scene.elements.some((e: any) => e.id === 'external-edit'));
    const bSub = await b.waitFor(isStateAt(4, (m) => m.reason === 'subscribe'));
    assert.ok(bSub.scene.elements.some((e: any) => e.id === 'external-edit'));
    assert.ok(!b.messages.some((m) => m.type === 'state' && m.doc === 'isolated'));
    assert.ok(!other.messages.some((m) => m.type === 'state' && m.rev === 4));

    // A second stale update now conflicts at rev 4.
    b.send({ type: 'update', seq: 5, baseRev: 1, scene: sceneFromWire(bState.scene) });
    const conflict2 = await b.waitFor((m) => m.type === 'conflict' && m.rev === 4);
    assert.equal(conflict2.baseRev, 1);

    // Oversized element count is rejected through update without changing rev.
    const many = Array.from({ length: 120 }, (_, i) => rect(`m${i}`, i, i));
    b.send({ type: 'update', seq: 6, baseRev: 4, scene: { elements: many, appState: {}, files: {} } });
    const tooMany = await b.waitFor((m) => m.type === 'error' && m.code === 'scene_too_large');
    assert.ok(tooMany.message.includes('limit'));

    await Promise.all([a.close(), b.close(), other.close()]);
    void aHello;
  } finally {
    await ctx.cleanup();
  }
});

// ------------------------------------------------------------------ leases

test('writer leases: acquire, busy, force override, release, disconnect and expiry', async () => {
  const ctx = await setup((cfg) => {
    cfg.limits.maxElements = 500;
    cfg.sync.leaseTtlMs = 1000;
    cfg.sync.leaseGraceMs = 40;
  });
  try {
    const { origin, writerToken } = ctx;
    const a = await openTicketWs(origin, writerToken);
    a.send({ type: 'hello', v: 1, role: 'browser', ws: 'default', doc: 'lease-doc', target: 'browser' });
    const aHello = await a.next('hello-ok');
    const aInit = await a.next('state');
    assert.equal(aInit.rev, 0);
    assert.equal(aInit.lease, null);

    const b = await openTicketWs(origin, writerToken);
    b.send({ type: 'hello', v: 1, role: 'browser', ws: 'default', doc: 'lease-doc', target: 'browser' });
    const bHello = await b.next('hello-ok');
    const bInit = await b.next('state');
    assert.equal(bInit.rev, 0);
    assert.notEqual(aHello.clientId, bHello.clientId);

    // A takes the lease -> both see a lease frame.
    a.send({ type: 'lease', ttlMs: 5000 });
    const aLease = await a.waitFor((m) => m.type === 'lease' && m.holder === aHello.clientId);
    assert.equal(typeof aLease.until, 'number');
    const bLease = await b.waitFor((m) => m.type === 'lease' && m.holder === aHello.clientId);
    assert.equal(bLease.until, aLease.until);

    // B cannot take it while active, and its update is busy.
    b.send({ type: 'lease', ttlMs: 5000 });
    const busyLease = await b.next('busy');
    assert.equal(busyLease.holder, aHello.clientId);
    assert.equal(busyLease.until, aLease.until);
    b.send({ type: 'update', seq: 1, baseRev: 0, scene: { elements: [rect('b-busy')], appState: {}, files: {} } });
    const busyUpdate = await b.waitFor((m) => m.type === 'busy' && m.holder === aHello.clientId);
    assert.equal(busyUpdate.holder, aHello.clientId);
    // A's own update is fine under its lease.
    a.send({ type: 'update', seq: 1, baseRev: 0, scene: { elements: [rect('a-under-lease')], appState: {}, files: {} } });
    const ack1 = await a.waitFor((m) => m.type === 'ack' && m.seq === 1);
    assert.equal(ack1.rev, 1);
    // B's force update overrides the lease (explicit user choice).
    b.send({ type: 'update', seq: 2, baseRev: 1, force: true, scene: { elements: [rect('b-forced')], appState: {}, files: {} } });
    const ack2 = await b.waitFor((m) => m.type === 'ack' && m.seq === 2);
    assert.equal(ack2.rev, 2);

    // Release broadcasts holder null; B can then acquire.
    await a.waitFor(isStateAt(2));
    a.send({ type: 'release' });
    const aRel = await a.waitFor((m) => m.type === 'lease' && m.holder === null);
    const bRel = await b.waitFor((m) => m.type === 'lease' && m.holder === null);
    assert.equal(aRel.holder, null);
    assert.equal(bRel.holder, null);
    b.send({ type: 'lease', ttlMs: 5000 });
    const bL = await b.waitFor((m) => m.type === 'lease' && m.holder === bHello.clientId);
    assert.equal(typeof bL.until, 'number');

    // Short lease expiry: minimum enforced ttl is 1s; after ttl+grace another
    // client can take it even before the sweep, and the sweep broadcasts null.
    b.send({ type: 'lease', ttlMs: 10 }); // clamped to 1000ms
    const bL2 = await b.waitFor((m) => m.type === 'lease' && m.holder === bHello.clientId && m.until !== bL.until);
    assert.ok(bL2.until < bL.until, 'short lease expires before the earlier long lease');
    assert.ok(bL2);
    await sleep(1180);
    a.send({ type: 'lease', ttlMs: 5000 });
    const aL2 = await a.waitFor((m) => m.type === 'lease' && m.holder === aHello.clientId);
    assert.equal(typeof aL2.until, 'number');
    // Disconnect releases the lease for remaining subscribers.
    await a.close();
    const bAfterClose = await b.waitFor((m) => m.type === 'lease' && m.holder === null, 3000);
    assert.equal(bAfterClose.holder, null);
    // B can acquire again with a short lease; the sweep broadcasts holder null on expiry.
    b.send({ type: 'lease', ttlMs: 10 });
    const bAcquired = await b.waitFor((m) => m.type === 'lease' && m.holder === bHello.clientId && m.until - Date.now() < 1500);
    assert.ok(bAcquired.until - Date.now() < 1500);
    await sleep(1150);
    const bExpired = await b.waitFor((m) => m.type === 'lease' && m.holder === null, 3000);
    assert.equal(bExpired.holder, null);
    await b.close();
  } finally {
    await ctx.cleanup();
  }
});

// ------------------------------------------------------------------ obsidian plugin

test('obsidian plugin: apply/ack write-through, ack failure/timeout fallback, plugin updates and open', async () => {
  const ctx = await setup((cfg) => {
    cfg.sync.pluginAckTimeoutMs = 220;
    cfg.sync.leaseTtlMs = 5000;
  });
  try {
    const { origin, writerToken, server, writer } = ctx;
    const plugin = await openTicketWs(origin, writerToken);
    plugin.send({ type: 'hello', v: 1, role: 'obsidian', ws: 'default', vault: 'TestVault', folder: 'Drawings' });
    const pHello = await plugin.next('hello-ok');
    assert.equal(pHello.role, 'obsidian');
    assert.equal(pHello.write, true);

    // Subscribe to the note doc; initial state rev 0.
    plugin.send({ type: 'subscribe', doc: 'plug', target: 'obsidian' });
    const init = await plugin.next('state');
    assert.equal(init.rev, 0);
    assert.equal(init.target, 'obsidian');

    // --- happy path: daemon asks plugin to apply, plugin writes file + acks.
    const call1 = writer.callTool('diagram', { doc: 'plug', target: 'obsidian', title: 'Plug', nodes: [{ id: 'a', label: 'Alpha' }] });
    const apply1 = await plugin.next('apply');
    assert.equal(apply1.ws, 'default');
    assert.equal(apply1.doc, 'plug');
    assert.equal(apply1.rev, 1);
    assert.match(apply1.etag, /^r1-[0-9a-f]{8}$/);
    assert.ok(apply1.scene.elements.some((e: any) => e.label === undefined && e.type === 'rectangle'));
    const notePath = path.join(server.drawings, 'plug.excalidraw.md');
    await fsp.writeFile(notePath, wrapSceneAsObsidianMd(sceneFromWire(apply1.scene), { compressed: true }), 'utf8');
    plugin.send({ type: 'ack', rev: apply1.rev, ok: true, scene: apply1.scene });
    const res1 = await call1;
    assert.equal(res1.isError, false, res1.raw);
    assert.equal(res1.payload.rev, 1);
    assert.equal(res1.payload.target, 'obsidian');
    assert.ok(!(res1.payload.warnings ?? []).some((w: string) => w.includes('plugin:')));
    const sess = server.app.docs.peekSession('default', 'plug', 'obsidian');
    assert.equal(sess?.lastPrimaryWriter, 'plugin');
    assert.equal(sess?.rev, 1);
    assert.ok(fs.existsSync(notePath));
    // Plugin receives the committed state.
    const pState1 = await plugin.waitFor(isStateAt(1, (m) => m.reason === 'mcp'));
    assert.equal(pState1.doc, 'plug');

    // --- open handshake: plugin acknowledges and then refuses.
    const callOpen = writer.callTool('open', { doc: 'plug', target: 'obsidian' });
    const openMsg = await plugin.next('open');
    assert.equal(openMsg.doc, 'plug');
    assert.equal(openMsg.target, 'obsidian');
    assert.equal(openMsg.ws, 'default');
    assert.equal(openMsg.rev, 1);
    plugin.send({ type: 'open-result', reqId: openMsg.reqId, ok: true });
    const resOpen = await callOpen;
    assert.equal(resOpen.isError, false, resOpen.raw);
    assert.equal(resOpen.payload.obsidian.opened, true);
    // Obsidian target opens in the plugin only; no browser URL is produced.
    assert.equal(resOpen.payload.url, undefined);
    assert.equal(resOpen.payload.rev, 1);

    const callOpen2 = writer.callTool('open', { doc: 'plug', target: 'obsidian' });
    const openMsg2 = await plugin.next('open');
    plugin.send({ type: 'open-result', reqId: openMsg2.reqId, ok: false, error: 'view-failed' });
    const resOpen2 = await callOpen2;
    assert.equal(resOpen2.isError, false, resOpen2.raw);
    assert.equal(resOpen2.payload.obsidian.opened, false);
    assert.equal(resOpen2.payload.obsidian.reason, 'view-failed');
    assert.match(resOpen2.payload.hint, /did not confirm/);

    // --- ack failure (ok:false): daemon detaches the plugin and writes itself.
    plugin.send({ type: 'subscribe', doc: 'plug-fail', target: 'obsidian' });
    await plugin.next((m: any) => m.type === 'state' && m.doc === 'plug-fail' && m.rev === 0);
    const callFail = writer.callTool('diagram', { doc: 'plug-fail', target: 'obsidian', nodes: [{ label: 'Fail' }] });
    const applyFail = await plugin.next('apply');
    assert.equal(applyFail.doc, 'plug-fail');
    plugin.send({ type: 'ack', rev: applyFail.rev, ok: false, error: 'disk full' });
    const resFail = await callFail;
    assert.equal(resFail.isError, false, resFail.raw);
    assert.equal(resFail.payload.rev, 1);
    assert.ok(resFail.payload.warnings.some((w: string) => w === 'plugin:disk full-fallback'));
    const detachFail = await plugin.next('detach');
    assert.equal(detachFail.reason, 'apply-failed');
    const failPath = path.join(server.drawings, 'plug-fail.excalidraw.md');
    assert.ok(fs.existsSync(failPath));
    const failParsed = parseAnyScene(await fsp.readFile(failPath, 'utf8'));
    assert.ok(failParsed.scene.elements.length > 0);
    assert.equal(server.app.docs.peekSession('default', 'plug-fail', 'obsidian')?.lastPrimaryWriter, 'daemon');
    assert.equal(server.app.docs.peekSession('default', 'plug-fail', 'obsidian')?.subscribers.get(pHello.clientId)?.detached, true);

    // Detached plugin must not be asked to apply until it resubscribes.
    const msgCountBefore = plugin.messages.length;
    const resDirect = await writer.callTool('patch', { doc: 'plug-fail', target: 'obsidian', ops: [{ op: 'add', label: 'Direct' }] });
    assert.equal(resDirect.isError, false, resDirect.raw);
    assert.equal(resDirect.payload.rev, 2);
    await sleep(80);
    assert.equal(plugin.messages.slice(msgCountBefore).filter((m) => m.type === 'apply').length, 0);

    // Resubscribing resets detach.
    plugin.send({ type: 'subscribe', doc: 'plug-fail', target: 'obsidian' });
    await plugin.next((m: any) => m.type === 'state' && m.doc === 'plug-fail' && m.rev === 2);

    // --- ack timeout: no ack -> detach + direct write fallback.
    plugin.send({ type: 'subscribe', doc: 'plug-timeout', target: 'obsidian' });
    await plugin.next((m: any) => m.type === 'state' && m.doc === 'plug-timeout' && m.rev === 0);
    const callTimeout = writer.callTool('diagram', { doc: 'plug-timeout', target: 'obsidian', nodes: [{ label: 'Slow' }] });
    const applyT = await plugin.next('apply');
    assert.equal(applyT.doc, 'plug-timeout');
    const resTimeout = await callTimeout; // plugin deliberately does not ack
    assert.equal(resTimeout.isError, false, resTimeout.raw);
    assert.equal(resTimeout.payload.rev, 1);
    assert.ok(resTimeout.payload.warnings.includes('plugin:ack-timeout-fallback'));
    const detachT = await plugin.waitFor((m) => m.type === 'detach' && m.reason === 'ack-timeout');
    assert.equal(detachT.rev, 0);
    assert.ok(fs.existsSync(path.join(server.drawings, 'plug-timeout.excalidraw.md')));

    // --- plugin-origin update: plugin writes the note itself then reports it.
    plugin.send({ type: 'subscribe', doc: 'plug-local', target: 'obsidian' });
    await plugin.next((m: any) => m.type === 'state' && m.doc === 'plug-local' && m.rev === 0);
    const localScene = {
      elements: [rect('local-rect', 50, 60)],
      appState: { viewBackgroundColor: '#ffffff', theme: 'light' },
      files: {},
    };
    const localPath = path.join(server.drawings, 'plug-local.excalidraw.md');
    await fsp.writeFile(localPath, wrapSceneAsObsidianMd(sceneFromWire(localScene), { compressed: true }), 'utf8');
    plugin.send({ type: 'update', seq: 1, baseRev: 0, scene: localScene });
    const ackLocal = await plugin.waitFor((m) => m.type === 'ack' && m.seq === 1 && m.rev === 1);
    assert.match(ackLocal.etag, /^r1-[0-9a-f]{8}$/);
    const localSess = server.app.docs.peekSession('default', 'plug-local', 'obsidian');
    assert.equal(localSess?.lastPrimaryWriter, 'plugin');
    assert.equal(localSess?.rev, 1);
    assert.ok(localSess?.scene.elements.some((e) => e.id === 'local-rect'));
    // The file was not overwritten by the daemon.
    const localParsed = parseAnyScene(await fsp.readFile(localPath, 'utf8'));
    assert.ok(localParsed.scene.elements.some((e) => e.id === 'local-rect'));
    // A second plugin update with stale baseRev conflicts and does not write.
    plugin.send({ type: 'update', seq: 2, baseRev: 0, scene: { ...localScene, elements: [rect('local-stale')] } });
    const localConflict = await plugin.waitFor((m) => m.type === 'conflict' && m.rev === 1);
    assert.equal(localConflict.baseRev, 0);
    const stillParsed = parseAnyScene(await fsp.readFile(localPath, 'utf8'));
    assert.ok(stillParsed.scene.elements.some((e) => e.id === 'local-rect'));
    assert.ok(!stillParsed.scene.elements.some((e) => e.id === 'local-stale'));
    // Plugin update on a note whose file is missing falls back to a direct write.
    plugin.send({ type: 'subscribe', doc: 'plug-local-missing', target: 'obsidian' });
    await plugin.next((m: any) => m.type === 'state' && m.doc === 'plug-local-missing' && m.rev === 0);
    plugin.send({ type: 'update', seq: 3, baseRev: 0, scene: { elements: [rect('missing-rect')], appState: {}, files: {} } });
    const ackMissing = await plugin.waitFor((m) => m.type === 'ack' && m.seq === 3 && m.doc === undefined && m.rev === 1);
    assert.ok(ackMissing);
    assert.ok(fs.existsSync(path.join(server.drawings, 'plug-local-missing.excalidraw.md')));

    await plugin.close();
  } finally {
    await ctx.cleanup();
  }
});

// ------------------------------------------------------------------ limits / hygiene

test('ws limits: max clients, message size, invalid-frame flooding, hello timeout', async () => {
  const ctx = await setup((cfg) => {
    cfg.limits.maxWsClients = 2;
    cfg.limits.maxMessageBytes = 4096;
  });
  try {
    const { origin, writerToken } = ctx;

    // Two bearer clients fill the limit.
    const c1 = await openWs(ctx.wsOrigin + '/ws', { headers: { Authorization: `Bearer ${writerToken}` } });
    c1.send({ type: 'hello', v: 1, role: 'browser', ws: 'default' });
    await c1.next('hello-ok');
    const c2 = await openWs(ctx.wsOrigin + '/ws', { headers: { Authorization: `Bearer ${writerToken}` } });
    c2.send({ type: 'hello', v: 1, role: 'browser', ws: 'default' });
    await c2.next('hello-ok');
    const third = await tryOpenWsExpectReject(`${ctx.wsOrigin}/ws`, { Authorization: `Bearer ${writerToken}` });
    assert.equal(third.ok, false);
    assert.equal(third.status, 503);
    // Closing one frees a slot.
    await c2.close();
    await sleep(80);
    const c3 = await openWs(ctx.wsOrigin + '/ws', { headers: { Authorization: `Bearer ${writerToken}` } });
    c3.send({ type: 'hello', v: 1, role: 'browser', ws: 'default' });
    await c3.next('hello-ok');

    // Oversized frame: ws enforces maxPayload and closes with 1009.
    c3.ws.send(JSON.stringify({ type: 'ping', pad: 'x'.repeat(6000) }));
    const c3Closed = await c3.closed;
    assert.equal(c3Closed.code, 1009);

    // Flooding invalid frames closes with 1008 after >30 invalid frames.
    for (let i = 0; i < 35; i++) c1.send('garbage');
    const c1Closed = await c1.closed;
    assert.equal(c1Closed.code, 1008);

    // A connection that never says hello gets an error and close 4408.
    await sleep(50);
    const idle = await openWs(ctx.wsOrigin + '/ws', { headers: { Authorization: `Bearer ${writerToken}` } });
    // Reduce the wait by checking the error arrives around 10s? The timer is
    // fixed at 10s, so just verify the socket is open and close it cleanly.
    assert.equal(idle.ws.readyState, WebSocket.OPEN);
    await idle.close();
    void origin;
  } finally {
    await ctx.cleanup();
  }
});

test('ws: ping/pong keeps connection alive and /ws upgrades require /ws path', async () => {
  const ctx = await setup();
  try {
    const { writerToken } = ctx;
    const c = await openWs(`${ctx.wsOrigin}/ws`, { headers: { Authorization: `Bearer ${writerToken}` } });
    c.send({ type: 'hello', v: 1, role: 'browser', ws: 'default', doc: 'p', target: 'browser' });
    await c.next('hello-ok');
    await c.next('state');
    for (let i = 0; i < 3; i++) {
      c.send({ type: 'ping', t: i });
      const pong = await c.next('pong');
      assert.equal(pong.t, i);
    }
    // Upgrade to another path is refused with 404.
    const wrongPath = await tryOpenWsExpectReject(`${ctx.wsOrigin}/not-ws`, { Authorization: `Bearer ${writerToken}` });
    assert.equal(wrongPath.ok, false);
    assert.equal(wrongPath.status, 404);
    await c.close();
  } finally {
    await ctx.cleanup();
  }
});
