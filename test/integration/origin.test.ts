// Integration: Origin canonicalization and defaults for Obsidian/non-HTTP origins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  startTestServer,
  openWs,
  tryOpenWsExpectReject,
} from '../helpers.ts';

test('Origins: Obsidian app://obsidian.md is accepted after canonicalization; unknown web origins rejected', async () => {
  const server = await startTestServer();
  const origin = server.origin;
  const wsOrigin = server.wsOrigin;
  try {
    const writerToken = await server.createToken({ name: 'writer', scopes: ['read', 'write'], workspaces: '*' });

    // HTTP API accepts the Obsidian/non-HTTP Origin (canonicalized, not "null").
    const meRes = await fetch(`${origin}/api/me`, { headers: { Authorization: `Bearer ${writerToken}`, Origin: 'app://obsidian.md' } });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.headers.get('access-control-allow-origin'), 'app://obsidian.md');

    // WS upgrade accepts Obsidian Origin by default (no allowedOrigins workaround).
    const tRes = await fetch(`${origin}/api/ws-ticket`, { method: 'POST', headers: { Authorization: `Bearer ${writerToken}` } });
    const { ticket } = (await tRes.json()) as { ticket: string };
    const obs = await openWs(`${wsOrigin}/ws?ticket=${encodeURIComponent(ticket)}`, { headers: { Origin: 'app://obsidian.md' } });
    obs.send({ type: 'hello', v: 1, role: 'obsidian', ws: 'default', vault: 'test-vault' });
    const hello = await obs.next('hello-ok');
    assert.equal(hello.role, 'obsidian');
    await obs.close();

    // Arbitrary web origins are still rejected.
    const evil = await tryOpenWsExpectReject(`${wsOrigin}/ws`, {
      Authorization: `Bearer ${writerToken}`,
      Origin: 'https://evil.example',
    });
    assert.equal(evil.ok, false);
    assert.equal(evil.status, 403);
    const httpEvil = await fetch(`${origin}/api/me`, { headers: { Authorization: `Bearer ${writerToken}`, Origin: 'https://evil.example' } });
    assert.equal(httpEvil.status, 403);

    // Custom-scheme origins not configured are rejected.
    const tRes2 = await fetch(`${origin}/api/ws-ticket`, { method: 'POST', headers: { Authorization: `Bearer ${writerToken}` } });
    const { ticket: t2 } = (await tRes2.json()) as { ticket: string };
    const custom = await tryOpenWsExpectReject(`${wsOrigin}/ws?ticket=${encodeURIComponent(t2)}`, { Origin: 'app://custom.md' });
    assert.equal(custom.ok, false);
    assert.equal(custom.status, 403);

    // Explicit config.allowedOrigins accepts canonicalized non-HTTP and HTTP origins.
    const customServer = await startTestServer({
      configure: (cfg) => {
        cfg.allowedOrigins = ['app://custom.md', 'https://app.example/'];
      },
    });
    try {
      const token = await customServer.createToken({ name: 'origin', scopes: ['read'], workspaces: '*' });
      const httpOk = await fetch(`${customServer.origin}/api/me`, { headers: { Authorization: `Bearer ${token}`, Origin: 'https://app.example' } });
      assert.equal(httpOk.status, 200);
      assert.equal(httpOk.headers.get('access-control-allow-origin'), 'https://app.example');
      const r = await fetch(`${customServer.origin}/api/ws-ticket`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      const data = (await r.json()) as { ticket: string };
      const ws = await openWs(`${customServer.wsOrigin}/ws?ticket=${encodeURIComponent(data.ticket)}`, { headers: { Origin: 'app://custom.md' } });
      ws.send({ type: 'hello', v: 1, role: 'browser', ws: 'default' });
      const h = await ws.next('hello-ok');
      assert.equal(h.role, 'browser');
      await ws.close();
    } finally {
      await customServer.cleanup();
    }
  } finally {
    await server.cleanup();
  }
});
