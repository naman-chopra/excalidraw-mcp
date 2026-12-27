// Integration: lazy export worker pool lifecycle (spawn on demand, single
// concurrency, timeout kill + respawn, idle exit, aborts and disposal).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PresetRegistry, buildDiagram, emptyScene, type ExcalScene } from '../../packages/core/src/index.ts';
import { ExportPool, defaultConfig, createLogger, type ServerConfig } from '../../packages/daemon/src/index.ts';
import { sleep } from '../helpers.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workerSrc = path.join(repoRoot, 'packages/export-worker/src/worker.ts');
const log = createLogger({ silent: true });
const registry = new PresetRegistry();

function cfg(overrides: Partial<ServerConfig['export']> = {}): ServerConfig {
  const c = defaultConfig();
  c.export.workerPath = workerSrc;
  c.export.timeoutMs = 20_000;
  c.export.idleMs = 30_000;
  Object.assign(c.export, overrides);
  return c;
}

function sampleScene(nodes = 3): ExcalScene {
  const res = buildDiagram(
    emptyScene('#ffffff'),
    {
      title: 'Pool Test',
      nodes: Array.from({ length: nodes }, (_, i) => ({ id: `n${i}`, label: `Node ${i}`, tone: i % 2 ? 'accent' : 'primary' })),
      edges: Array.from({ length: Math.max(0, nodes - 1) }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}`, label: `edge ${i}` })),
    },
    registry.resolve('default'),
    1_700_000_000_000,
  );
  return res.scene;
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition');
    await sleep(25);
  }
}

test('ExportPool: lazy spawn, single worker for queued renders, SVG + PNG results', async () => {
  const pool = new ExportPool(cfg(), log);
  try {
    let s = pool.getStats();
    assert.equal(s.spawned, 0);
    assert.equal(s.running, false);
    assert.equal(s.completed, 0);

    const scene = sampleScene(4);
    // Queue three concurrent jobs: pool keeps concurrency 1 (one running, two queued).
    const p1 = pool.render({ format: 'svg', scene, embedFonts: false });
    const p2 = pool.render({ format: 'png', scene, scale: 1 });
    const p3 = pool.render({ format: 'svg', scene, embedFonts: true });
    s = pool.getStats();
    assert.equal(s.running, true);
    assert.equal(s.spawned, 1);
    assert.ok(s.queued >= 1, `expected queued jobs, got ${s.queued}`);

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.ok(r1.svg && r1.svg.startsWith('<svg'));
    assert.ok(r1.bytes > 500 && r1.width > 100 && r1.height > 50);
    assert.ok(!r1.svg!.includes('@font-face'));
    assert.ok(r3.svg!.includes('@font-face'));
    assert.ok(r3.bytes > r1.bytes);
    assert.ok(Buffer.isBuffer(r2.png));
    assert.deepEqual([...r2.png!.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.ok(r2.width > 100 && r2.height > 50);

    s = pool.getStats();
    assert.equal(s.spawned, 1, 'all three jobs must reuse one worker');
    assert.equal(s.completed, 3);
    assert.equal(s.failed, 0);
    assert.equal(s.queued, 0);
    assert.equal(s.running, true);
  } finally {
    await pool.dispose();
  }
});

test('ExportPool: worker-side errors reject with export_failed and the pool stays usable', async () => {
  const pool = new ExportPool(cfg(), log);
  try {
    const good = await pool.render({ format: 'svg', scene: sampleScene(1), embedFonts: false });
    assert.ok(good.svg);
    // Malformed scene reaches the worker and becomes an export_failed error.
    await assert.rejects(
      pool.render({ format: 'svg', scene: { type: 'excalidraw', version: 2, elements: null } as any }),
      (err: any) => err?.code === 'export_failed' || /Missing scene\.elements|export_failed/i.test(String(err?.message)),
    );
    // Still usable after an error.
    const good2 = await pool.render({ format: 'svg', scene: sampleScene(1), embedFonts: false });
    assert.ok(good2.svg);
    const s = pool.getStats();
    assert.equal(s.failed, 1);
    assert.equal(s.spawned, 1);
    assert.equal(s.completed, 2);
  } finally {
    await pool.dispose();
  }
});

test('ExportPool: timeout kills the busy worker and the next render respawns', async () => {
  const c = cfg({ timeoutMs: 25 });
  const pool = new ExportPool(c, log);
  try {
    const scene = sampleScene(12);
    await assert.rejects(
      pool.render({ format: 'png', scene, scale: 2 }),
      (err: any) => err?.code === 'export_timeout' || /timed out/i.test(String(err?.message)),
    );
    await waitUntil(() => !pool.getStats().running);
    const afterTimeout = pool.getStats();
    assert.equal(afterTimeout.spawned, 1);
    assert.equal(afterTimeout.failed, 1);

    // A normal timeout budget allows the next call to respawn and succeed.
    c.export.timeoutMs = 20_000;
    const ok = await pool.render({ format: 'svg', scene: sampleScene(2), embedFonts: false });
    assert.ok(ok.svg);
    assert.equal(pool.getStats().spawned, 2);
    assert.equal(pool.getStats().completed, 1);
  } finally {
    await pool.dispose();
  }
});

test('ExportPool: aborted signal rejects before spawning; queued and in-flight aborts are handled', async () => {
  const pool = new ExportPool(cfg(), log);
  try {
    const ac0 = new AbortController();
    ac0.abort();
    await assert.rejects(
      pool.render({ format: 'svg', scene: sampleScene(1) }, { signal: ac0.signal }),
      (err: any) => err?.code === 'aborted' || /aborted/i.test(String(err?.message)),
    );
    assert.equal(pool.getStats().spawned, 0);

    // Queue a heavy render plus a queued render and abort both.
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const scene = sampleScene(15);
    const p1 = pool.render({ format: 'png', scene, scale: 3 }, { signal: ac1.signal });
    const p2 = pool.render({ format: 'svg', scene, embedFonts: false }, { signal: ac2.signal });
    ac2.abort();
    await assert.rejects(p2, (err: any) => err?.code === 'aborted' || /aborted/i.test(String(err?.message)));
    ac1.abort();
    await assert.rejects(p1, (err: any) => err?.code === 'aborted' || /aborted/i.test(String(err?.message)));
    await waitUntil(() => !pool.getStats().running);
    // Pool recovers after aborts.
    const ok = await pool.render({ format: 'svg', scene: sampleScene(1), embedFonts: false });
    assert.ok(ok.svg);
    assert.equal(pool.getStats().completed, 1);
  } finally {
    await pool.dispose();
  }
});

test('ExportPool: idle worker exits and is respawned on the next export; dispose rejects new work', async () => {
  const pool = new ExportPool(cfg({ idleMs: 150 }), log);
  try {
    const scene = sampleScene(2);
    const a = await pool.render({ format: 'svg', scene, embedFonts: false });
    assert.ok(a.svg);
    assert.equal(pool.getStats().spawned, 1);
    // Worker exits on its own after the idle window.
    await waitUntil(() => !pool.getStats().running, 3000);
    assert.equal(pool.getStats().spawned, 1);
    const b = await pool.render({ format: 'svg', scene, embedFonts: false });
    assert.ok(b.svg);
    assert.equal(pool.getStats().spawned, 2);
    assert.equal(pool.getStats().completed, 2);
  } finally {
    await pool.dispose();
  }
  assert.equal(pool.getStats().running, false);
  await assert.rejects(pool.render({ format: 'svg', scene: sampleScene(1) }), (err: any) => err?.code === 'export_failed' || /shut down/i.test(String(err?.message)));
});
