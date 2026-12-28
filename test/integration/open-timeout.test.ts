// Integration: `open` waits for a slow cold Excalidraw view using the
// configurable sync.openTimeoutMs (default 10s; > old 3s hard cap) and still
// lets the plugin subscribe/apply live updates after opening.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { wrapSceneAsObsidianMd } from '../../packages/core/src/index.ts';
import {
  startTestServer,
  createMcpClient,
  openTicketWs,
  sleep,
  type TestServer,
} from '../helpers.ts';

test('open succeeds after a cold Excalidraw open longer than 3s, then live apply works', async () => {
  const server = await startTestServer({
    configure: (cfg) => {
      cfg.sync.pluginAckTimeoutMs = 500;
      cfg.sync.openTimeoutMs = 5000;
      cfg.sync.leaseTtlMs = 5000;
    },
  });
  try {
    const token = await server.createToken({ name: 'writer', scopes: ['read', 'write'], workspaces: '*' });
    const writer = createMcpClient(server.app, token);
    await writer.initialize();
    const plugin = await openTicketWs(server.origin, token);
    plugin.send({ type: 'hello', v: 1, role: 'obsidian', ws: 'default', vault: 'ColdVault' });
    const hello = await plugin.next('hello-ok');
    assert.equal(hello.role, 'obsidian');

    const started = Date.now();
    const openCall = writer.callTool('open', { doc: 'cold-open', target: 'obsidian' });
    const openMsg = await plugin.next('open', 5000);
    assert.equal(openMsg.doc, 'cold-open');

    // Simulate a cold Excalidraw view taking >3s to initialize (old daemon cap).
    await sleep(3200);
    assert.ok(Date.now() - started >= 3200);
    // Plugin explicitly subscribes to the opened doc, then confirms the open.
    plugin.send({ type: 'subscribe', doc: 'cold-open', target: 'obsidian' });
    await plugin.next((m: any) => m.type === 'state' && m.doc === 'cold-open', 5000);
    plugin.send({ type: 'open-result', reqId: openMsg.reqId, ok: true });

    const opened = await openCall;
    const elapsed = Date.now() - started;
    assert.equal(opened.isError, false, opened.raw);
    assert.equal(opened.payload.obsidian.opened, true);
    assert.ok(elapsed >= 3200, `open returned after ${elapsed}ms`);
    assert.ok(elapsed < 5000, `open should not hit 5s configured timeout (${elapsed}ms)`);

    // Subsequent MCP edit uses the subscribed plugin (apply/ack), not direct-write fallback.
    const diagramCall = writer.callTool('diagram', {
      doc: 'cold-open',
      target: 'obsidian',
      nodes: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }],
      edges: [{ from: 'a', to: 'b' }],
    });
    const apply = await plugin.next('apply', 5000);
    assert.equal(apply.doc, 'cold-open');
    const notePath = path.join(server.drawings, 'cold-open.excalidraw.md');
    await fsp.writeFile(
      notePath,
      wrapSceneAsObsidianMd(
        {
          type: 'excalidraw',
          version: 2,
          elements: apply.scene.elements,
          appState: apply.scene.appState,
          files: apply.scene.files ?? {},
        } as any,
        { compressed: true },
      ),
      'utf8',
    );
    plugin.send({ type: 'ack', rev: apply.rev, ok: true, scene: apply.scene });
    const result = await diagramCall;
    assert.equal(result.isError, false, result.raw);
    assert.equal(result.payload.rev, 2);
    assert.ok(!(result.payload.warnings ?? []).some((w: string) => w.startsWith('plugin:')), JSON.stringify(result.payload.warnings));
    const sess = server.app.docs.peekSession('default', 'cold-open', 'obsidian');
    assert.equal(sess?.lastPrimaryWriter, 'plugin');
    await plugin.close();
  } finally {
    await server.cleanup();
  }
});

test('open timeout is configurable (small value fails fast with reason timeout)', async () => {
  const server: TestServer = await startTestServer({
    configure: (cfg) => {
      cfg.sync.openTimeoutMs = 150;
    },
  });
  try {
    const token = await server.createToken({ name: 'writer', scopes: ['read', 'write'], workspaces: '*' });
    const writer = createMcpClient(server.app, token);
    await writer.initialize();
    const plugin = await openTicketWs(server.origin, token);
    plugin.send({ type: 'hello', v: 1, role: 'obsidian', ws: 'default' });
    await plugin.next('hello-ok');

    const started = Date.now();
    const openCall = writer.callTool('open', { doc: 'slow-open', target: 'obsidian' });
    const openMsg = await plugin.next('open', 2000);
    assert.equal(openMsg.doc, 'slow-open');
    // Do not respond; daemon should time out near configured 150ms, not 3s.
    const res = await openCall;
    const elapsed = Date.now() - started;
    assert.equal(res.isError, false, res.raw);
    assert.equal(res.payload.obsidian.opened, false);
    assert.equal(res.payload.obsidian.reason, 'timeout');
    assert.ok(elapsed >= 100, `timed out too early: ${elapsed}ms`);
    assert.ok(elapsed < 1500, `expected configured short timeout, took ${elapsed}ms`);
    await plugin.close();
  } finally {
    await server.cleanup();
  }
});
