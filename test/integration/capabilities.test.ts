// Integration: Mermaid, raw authoring/editing, snapshots, import/export
// formats, scene inspection/layout, selection/viewport WS, and Obsidian Origin.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseAnyScene, parseExcalidrawFile } from '../../packages/core/src/index.ts';
import { extractPngScene, isPng } from '../../packages/daemon/src/png-scene.ts';
import {
  startTestServer,
  createMcpClient,
  openWs,
  sleep,
  type TestServer,
  type McpClient,
} from '../helpers.ts';

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3E1wAAAABJRU5ErkJggg==';

let server: TestServer;
let origin: string;
let wsOrigin: string;
let writerToken: string;
let writer: McpClient;
let reader: McpClient;

function rawRect(id: string, x: number, y: number, w: number, h: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    type: 'rectangle',
    x,
    y,
    width: w,
    height: h,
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
    seed: 1,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    boundElements: null,
    updated: 1,
    link: null,
    locked: false,
    ...extra,
  };
}

before(async () => {
  server = await startTestServer();
  origin = server.origin;
  wsOrigin = server.wsOrigin;
  writerToken = await server.createToken({ name: 'writer', scopes: ['read', 'write'], workspaces: '*' });
  const readerToken = await server.createToken({ name: 'reader', scopes: ['read'], workspaces: '*' });
  writer = createMcpClient(server.app, writerToken);
  reader = createMcpClient(server.app, readerToken);
  await writer.initialize();
  await reader.initialize();
});

after(async () => {
  await server.cleanup();
});

test('mermaid and scene inspection: flowchart build, errors, elements filter, describe, layout', async () => {
  const res = await writer.callTool('diagram', {
    doc: 'mm',
    target: 'browser',
    mermaid: 'flowchart LR\n  A[Start] --> B{Check?}\n  B -->|yes| C(Run)\n  style A fill:#fff',
  });
  assert.equal(res.isError, false, res.raw);
  assert.deepEqual(res.payload.ids.nodes, ['A', 'B', 'C']);
  assert.equal(res.payload.ids.edges.length, 2);
  assert.ok(res.payload.warnings.includes('mermaid-ignored:style'));

  const bad = await writer.callTool('diagram', { doc: 'mm', mermaid: 'sequenceDiagram\n A->>B: hi' });
  assert.equal(bad.isError, true);
  assert.equal(bad.payload.error.code, 'unsupported_mermaid');
  const emptyMermaid = await writer.callTool('diagram', { doc: 'mm', mermaid: 'flowchart LR' });
  assert.equal(emptyMermaid.isError, true);
  assert.equal(emptyMermaid.payload.error.code, 'invalid_mermaid');

  // Validate raw `nodes` still works and mermaid nodes can be filtered/searched.
  const els = await writer.callTool('scene', { doc: 'mm', detail: 'elements', filter: { text: 'Run' } });
  assert.equal(els.isError, false, els.raw);
  assert.ok(els.payload.elements.some((e: any) => e.id === 'C'));
  assert.ok(els.payload.elements.some((e: any) => e.containerId === 'C'));
  assert.ok(els.payload.total >= 1);
  const byType = await writer.callTool('scene', { doc: 'mm', detail: 'elements', filter: { types: ['diamond'] } });
  assert.ok(byType.payload.elements.some((e: any) => e.id === 'B'));
  const byBbox = await writer.callTool('scene', { doc: 'mm', detail: 'elements', filter: { bbox: [0, 0, 2000, 2000] }, limit: 2 });
  assert.equal(byBbox.payload.elements.length, 2);
  assert.equal(byBbox.payload.truncated, true);

  const desc = await writer.callTool('scene', { doc: 'mm', detail: 'describe' });
  assert.equal(desc.isError, false, desc.raw);
  assert.match(desc.payload.description, /^Scene: \d+ elements/);
  assert.ok(desc.payload.description.includes('[A] rectangle'));
  assert.ok(desc.payload.description.includes('Connections:'));

  const layout = await writer.callTool('scene', { doc: 'mm', detail: 'layout' });
  assert.equal(layout.isError, false, layout.raw);
  assert.equal(typeof layout.payload.warningCount, 'number');
  assert.ok(Array.isArray(layout.payload.warnings));

  // Layout diagnostics on an overlapping/disconnected scene.
  await writer.callTool('patch', {
    doc: 'diag',
    ops: [
      {
        op: 'raw',
        elements: [
          rawRect('r1', 0, 0, 120, 60),
          rawRect('r2', 60, 20, 120, 60),
          {
            ...rawRect('broken', 0, 200, 100, 0),
            type: 'arrow',
            points: [[0, 0], [100, 0]],
            startBinding: { elementId: 'r1', focus: 0, gap: 4 },
          },
        ],
      },
    ],
  });
  const diag = await writer.callTool('scene', { doc: 'diag', detail: 'layout' });
  assert.ok(diag.payload.warnings.some((w: any) => w.type === 'shape_overlap'));
  assert.ok(diag.payload.warnings.some((w: any) => w.type === 'disconnected_arrow'));
  assert.ok(diag.payload.warnings.some((w: any) => typeof w.hint === 'string' && w.hint.length > 0));
});

test('patch workflow: raw authoring, geometry cleanup, snapshots save/list/restore/delete and traversal safety', async () => {
  const res = await writer.callTool('patch', {
    doc: 'work',
    ops: [
      {
        op: 'raw',
        files: { pic: { dataURL: PNG_DATA_URL, mimeType: 'image/png' } },
        elements: [
          { ...rawRect('fr', 0, 0, 620, 380), type: 'frame', name: 'Area', backgroundColor: 'transparent' },
          rawRect('a', 20, 20, 100, 60, { customData: { tag: 'needle' }, futureField: { keep: 1 } }),
          rawRect('b', 220, 20, 100, 60),
          { ...rawRect('img', 380, 20, 60, 60), type: 'image', fileId: 'pic' },
          { ...rawRect('ink', 20, 200, 60, 20), type: 'freedraw', points: [[0, 0], [30, 10], [60, 20]], pressures: [0.5, 0.5, 0.5] },
          { ...rawRect('tri', 120, 200, 80, 60), type: 'triangle' },
          { ...rawRect('emb', 240, 200, 240, 100), type: 'embeddable', link: 'https://example.test' },
        ],
      },
      { op: 'connect', id: 'arr', from: 'a', to: 'b', label: 'go', route: 'curved', startAnchor: 'right', endAnchor: 'left', waypoints: [[170, -40]] },
      { op: 'snapshot', action: 'save', name: 'base' },
      { op: 'update', id: 'a', w: 160, h: 90, locked: true, customData: { tag: 'updated' } },
      { op: 'align', ids: ['a', 'b'], alignment: 'top' },
      { op: 'group', ids: ['a', 'b'], id: 'pair' },
      { op: 'lock', ids: ['ink'] },
      { op: 'snapshot', action: 'save', name: 'v2' },
    ],
  });
  assert.equal(res.isError, false, res.raw);
  assert.equal(res.payload.changed, true);
  assert.ok(res.payload.created.includes('a'));
  assert.ok(res.payload.created.includes('arr'));
  assert.deepEqual(res.payload.snapshots.map((s: any) => [s.action, s.name]), [['save', 'base'], ['save', 'v2']]);
  const snapFile = path.join(server.dir, 'data', 'snapshots', 'default', 'base.json');
  assert.ok((await fsp.stat(snapFile)).isFile());

  const full1 = await writer.callTool('scene', { doc: 'work', detail: 'full' });
  const scene1 = full1.payload.scene;
  const a1 = scene1.elements.find((e: any) => e.id === 'a')!;
  assert.equal(a1.width, 160);
  assert.equal(a1.height, 90);
  assert.equal(a1.locked, true);
  assert.deepEqual(a1.customData, { tag: 'updated' });
  assert.deepEqual(a1.futureField, { keep: 1 });
  assert.ok(a1.groupIds.includes('g:pair'));
  assert.ok(scene1.files.pic.dataURL.startsWith('data:image/png;base64,'));
  const arr = scene1.elements.find((e: any) => e.id === 'arr')!;
  assert.deepEqual(arr.roundness, { type: 2 });
  assert.deepEqual(arr.startBinding.fixedPoint, [1, 0.5]);
  assert.ok(scene1.elements.some((e: any) => e.type === 'text' && e.containerId === 'arr' && e.originalText === 'go'));
  assert.equal(scene1.elements.find((e: any) => e.id === 'ink')!.locked, true);
  assert.equal(scene1.elements.find((e: any) => e.id === 'emb')!.type, 'embeddable');

  const filterRes = await reader.callTool('scene', { doc: 'work', detail: 'elements', filter: { text: 'updated' } });
  assert.ok(filterRes.payload.elements.some((e: any) => e.id === 'a'));

  // List + restore base snapshot inside one patch; v2 remains on disk.
  const restored = await writer.callTool('patch', {
    doc: 'work',
    ops: [
      { op: 'snapshot', action: 'list' },
      { op: 'snapshot', action: 'restore', name: 'base' },
    ],
  });
  assert.equal(restored.isError, false, restored.raw);
  assert.deepEqual(restored.payload.snapshots[0].snapshots.map((s: any) => s.name).sort(), ['base', 'v2']);
  assert.equal(restored.payload.snapshots[1].action, 'restore');
  assert.equal(restored.payload.changed, true);
  const after = (await writer.callTool('scene', { doc: 'work', detail: 'full' })).payload.scene;
  const a2 = after.elements.find((e: any) => e.id === 'a')!;
  assert.equal(a2.width, 100);
  assert.equal(a2.height, 60);
  assert.equal(a2.locked, false);
  assert.deepEqual(a2.customData, { tag: 'needle' });
  assert.ok(!a2.groupIds.includes('g:pair'));

  const deleted = await writer.callTool('patch', { doc: 'work', ops: [{ op: 'snapshot', action: 'delete', name: 'base' }] });
  assert.equal(deleted.payload.snapshots[0].deleted, true);
  assert.equal(deleted.payload.changed, false);
  await assert.rejects(fsp.stat(snapFile));
  const listAfter = await writer.callTool('patch', { doc: 'work', ops: [{ op: 'snapshot', action: 'list' }] });
  assert.deepEqual(listAfter.payload.snapshots[0].snapshots.map((s: any) => s.name), ['v2']);

  const badSnap = await writer.callTool('patch', { doc: 'work', ops: [{ op: 'snapshot', action: 'save', name: '../escape' }] });
  assert.equal(badSnap.isError, false);
  assert.equal(badSnap.payload.changed, false);
  assert.ok(badSnap.payload.warnings.some((w: string) => w.startsWith('op1:invalid_input:')));
  await assert.rejects(fsp.stat(path.join(server.dir, 'data', 'snapshots', 'escape.json')));
});

test('export/scene formats: json, md plain/compressed, dark, ids/frameId scope, PNG embed/import, CJK fallback', async () => {
  const built = await writer.callTool('diagram', {
    doc: 'exp',
    target: 'browser',
    title: 'Export Test',
    nodes: [
      { id: 'A', label: 'Alpha' },
      { id: 'B', label: 'Beta' },
    ],
    edges: [{ from: 'A', to: 'B', label: 'edge' }],
  });
  assert.equal(built.isError, false, built.raw);

  // JSON export (defaults + dark + compact metadata-only response).
  const j = await writer.callTool('export', { doc: 'exp', format: 'json' });
  assert.equal(j.isError, false, j.raw);
  assert.equal(j.payload.path, 'exports/exp.json');
  assert.ok(j.raw.length < 2000);
  const jFile = parseExcalidrawFile(await fsp.readFile(path.join(server.drawings, 'exports', 'exp.json'), 'utf8'));
  assert.ok(jFile.elements.some((e) => e.id === 'A'));
  assert.equal(jFile.appState.viewBackgroundColor, '#ffffff');

  const jd = await writer.callTool('export', { doc: 'exp', format: 'json', dark: true, path: 'exports/exp-dark.json' });
  assert.equal(jd.isError, false, jd.raw);
  const darkFile = parseExcalidrawFile(await fsp.readFile(path.join(server.drawings, 'exports', 'exp-dark.json'), 'utf8'));
  assert.equal(darkFile.appState.viewBackgroundColor, '#121212');
  assert.notEqual(darkFile.elements.find((e) => e.id === 'A')!.strokeColor, '#1e1e1e');
  const originalScene = (await writer.callTool('scene', { doc: 'exp', detail: 'full' })).payload.scene;
  assert.equal(originalScene.elements.find((e: any) => e.id === 'A').strokeColor, '#1e1e1e');

  // Markdown export compressed default and plain (compressed:false).
  const mdDefault = await writer.callTool('export', { doc: 'exp', format: 'md' });
  assert.equal(mdDefault.isError, false, mdDefault.raw);
  const mdText = await fsp.readFile(path.join(server.drawings, 'exports', 'exp.md'), 'utf8');
  assert.ok(mdText.includes('```compressed-json'));
  const mdPlain = await writer.callTool('export', { doc: 'exp', format: 'md', compressed: false, path: 'exports/exp-plain.md' });
  assert.equal(mdPlain.isError, false, mdPlain.raw);
  const plainText = await fsp.readFile(path.join(server.drawings, 'exports', 'exp-plain.md'), 'utf8');
  assert.ok(plainText.includes('```json'));
  assert.ok(!plainText.includes('```compressed-json'));
  assert.deepEqual(parseAnyScene(plainText).scene.elements.map((e) => e.id).sort(), jFile.elements.map((e) => e.id).sort());

  // Element-id scoping includes bound labels/arrows closure and excludes unrelated title.
  const svgIds = await writer.callTool('export', { doc: 'exp', format: 'svg', ids: ['A'], path: 'exports/a.svg' });
  assert.equal(svgIds.isError, false, svgIds.raw);
  const aSvg = await fsp.readFile(path.join(server.drawings, 'exports', 'a.svg'), 'utf8');
  assert.ok(aSvg.includes('Alpha'));
  assert.ok(aSvg.includes('Beta'));
  assert.ok(!aSvg.includes('Export Test'));
  const missing = await writer.callTool('export', { doc: 'exp', format: 'svg', ids: ['nope'] });
  assert.equal(missing.isError, true);
  assert.equal(missing.payload.error.code, 'not_found');

  // Frame export clips to the frame bounds and uses clipPath; unrelated content is excluded.
  await writer.callTool('patch', {
    doc: 'frames',
    ops: [
      {
        op: 'raw',
        elements: [
          { ...rawRect('fr', 0, 0, 300, 200), type: 'frame', name: 'Clip', backgroundColor: 'transparent' },
          rawRect('kid', 20, 20, 80, 40, { frameId: 'fr' }),
          { ...rawRect('kidtxt', 30, 30, 60, 20), type: 'text', text: 'Inside Frame', originalText: 'Inside Frame', containerId: 'kid' },
          { ...rawRect('out', 500, 0, 80, 40), type: 'text', text: 'Outside Frame', originalText: 'Outside Frame' },
        ],
      },
    ],
  });
  const fSvg = await writer.callTool('export', { doc: 'frames', format: 'svg', frameId: 'fr', padding: 10, path: 'exports/frame.svg' });
  assert.equal(fSvg.isError, false, fSvg.raw);
  assert.equal(fSvg.payload.width, 320);
  assert.equal(fSvg.payload.height, 220);
  const frameSvgText = await fsp.readFile(path.join(server.drawings, 'exports', 'frame.svg'), 'utf8');
  assert.ok(frameSvgText.includes('exm-export-clip'));
  assert.ok(frameSvgText.includes('Inside Frame'));
  assert.ok(!frameSvgText.includes('Outside Frame'));

  // PNG embedScene -> editable PNG; import from file and inline data/JSON/merge.
  const png = await writer.callTool('export', { doc: 'exp', format: 'png', embedScene: true, scale: 1, padding: 10, path: 'exports/exp.png' });
  assert.equal(png.isError, false, png.raw);
  const pngBuf = await fsp.readFile(path.join(server.drawings, 'exports', 'exp.png'));
  assert.ok(isPng(pngBuf));
  const embedded = JSON.parse(extractPngScene(pngBuf));
  assert.ok(embedded.elements.some((e: any) => e.id === 'A'));
  const noEmbed = await writer.callTool('export', { doc: 'exp', format: 'png', scale: 1, padding: 10, path: 'exports/exp-noembed.png' });
  assert.equal(noEmbed.isError, false, noEmbed.raw);
  const noEmbedBuf = await fsp.readFile(path.join(server.drawings, 'exports', 'exp-noembed.png'));
  assert.throws(() => extractPngScene(noEmbedBuf));

  await writer.callTool('patch', { doc: 'png-import', ops: [{ op: 'raw', elements: [rawRect('old', 0, 0, 20, 20)] }] });
  const pngImport = await writer.callTool('patch', {
    doc: 'png-import',
    ops: [{ op: 'import', path: 'exports/exp.png', mode: 'replace' }],
  });
  assert.equal(pngImport.isError, false, pngImport.raw);
  assert.equal(pngImport.payload.imports[0].format, 'png-scene');
  assert.equal(pngImport.payload.imports[0].mode, 'replace');
  assert.ok(pngImport.payload.removed.includes('old'));
  const pngImportedScene = (await writer.callTool('scene', { doc: 'png-import', detail: 'full' })).payload.scene;
  assert.ok(pngImportedScene.elements.some((e: any) => e.id === 'A'));
  assert.ok(!pngImportedScene.elements.some((e: any) => e.id === 'old'));

  // Merge import remaps colliding ids/refs and files.
  await fsp.mkdir(path.join(server.drawings, 'imports'), { recursive: true });
  const incoming = {
    type: 'excalidraw',
    version: 2,
    elements: [
      rawRect('Z', 10, 10, 80, 40),
      {
        ...rawRect('arrowin', 100, 10, 100, 0),
        type: 'arrow',
        points: [[0, 0], [100, 0]],
        startBinding: { elementId: 'Z', focus: 0, gap: 4 },
      },
    ],
    files: {},
  };
  await fsp.writeFile(path.join(server.drawings, 'imports', 'incoming.json'), JSON.stringify(incoming));
  await writer.callTool('patch', { doc: 'merge', ops: [{ op: 'raw', elements: [rawRect('Z', 0, 0, 80, 40)] }] });
  const merged = await writer.callTool('patch', {
    doc: 'merge',
    ops: [{ op: 'import', path: 'imports/incoming.json', mode: 'merge' }],
  });
  assert.equal(merged.isError, false, merged.raw);
  assert.equal(merged.payload.imports[0].mode, 'merge');
  assert.equal(merged.payload.imports[0].added, 2);
  assert.ok(merged.payload.warnings.some((w: string) => w.startsWith('import:remapped:')));
  const mergeScene = (await writer.callTool('scene', { doc: 'merge', detail: 'full' })).payload.scene;
  assert.deepEqual(mergeScene.elements.map((e: any) => e.id).sort(), ['Z', 'Z-2', 'arrowin']);
  assert.equal(mergeScene.elements.find((e: any) => e.id === 'arrowin').startBinding.elementId, 'Z-2');

  // Inline data import (Obsidian markdown content) and import path jail.
  const inlineMd = await fsp.readFile(path.join(server.drawings, 'exports', 'exp.md'), 'utf8');
  const inline = await writer.callTool('patch', {
    doc: 'inline',
    ops: [{ op: 'import', data: { type: 'excalidraw', version: 2, elements: [rawRect('one', 0, 0, 40, 40)], files: {} }, mode: 'replace' }],
  });
  assert.equal(inline.isError, false, inline.raw);
  assert.equal(inline.payload.imports[0].format, 'json');
  assert.equal((await writer.callTool('scene', { doc: 'inline', detail: 'full' })).payload.scene.elements[0].id, 'one');

  const badImport = await writer.callTool('patch', { doc: 'work', ops: [{ op: 'import', path: '../outside.json', mode: 'merge' }] });
  assert.equal(badImport.isError, false);
  assert.equal(badImport.payload.changed, false);
  assert.ok(badImport.payload.warnings.some((w: string) => w.startsWith('op1:invalid_input:')));
  void inlineMd;

  // Dark SVG and CJK system-font fallback flags.
  const darkSvg = await writer.callTool('export', { doc: 'exp', format: 'svg', dark: true, path: 'exports/dark.svg' });
  assert.equal(darkSvg.isError, false, darkSvg.raw);
  const darkSvgText = await fsp.readFile(path.join(server.drawings, 'exports', 'dark.svg'), 'utf8');
  assert.ok(darkSvgText.includes('background:#121212'));

  await writer.callTool('patch', { doc: 'cjk', ops: [{ op: 'raw', elements: [{ ...rawRect('cjktext', 0, 0, 200, 40), type: 'text', text: '你好世界', originalText: '你好世界', fontSize: 24 }] }] });
  const cjkSvg = await writer.callTool('export', { doc: 'cjk', format: 'svg', path: 'exports/cjk.svg' });
  assert.equal(cjkSvg.isError, false, cjkSvg.raw);
  assert.ok(cjkSvg.payload.warnings.includes('nondeterministic:system-fonts'));
  const cjkSvgText = await fsp.readFile(path.join(server.drawings, 'exports', 'cjk.svg'), 'utf8');
  assert.ok(cjkSvgText.includes('Noto Sans'));
  const cjkSvgOff = await writer.callTool('export', { doc: 'cjk', format: 'svg', systemFonts: false, path: 'exports/cjk-off.svg' });
  assert.equal(cjkSvgOff.isError, false, cjkSvgOff.raw);
  assert.ok(cjkSvgOff.payload.warnings.includes('font-fallback:disabled'));
  const cjkPngOff = await writer.callTool('export', { doc: 'cjk', format: 'png', scale: 1, padding: 8, systemFonts: false, path: 'exports/cjk.png' });
  assert.equal(cjkPngOff.isError, false, cjkPngOff.raw);
  assert.ok(cjkPngOff.payload.warnings.includes('font-fallback:disabled'));

  // Bad option combinations.
  const badEmbed = await writer.callTool('export', { doc: 'exp', format: 'svg', embedScene: true });
  assert.equal(badEmbed.isError, true);
  assert.equal(badEmbed.payload.error.code, 'invalid_input');
  const bothScope = await writer.callTool('export', { doc: 'exp', format: 'svg', ids: ['A'], frameId: 'fr' });
  assert.equal(bothScope.isError, true);
  assert.equal(bothScope.payload.error.code, 'invalid_input');
});

test('live selection + viewport: browser reports selection; open.view applies via WS and reports no-client cases', async () => {
  const built = await writer.callTool('diagram', {
    doc: 'liveview',
    target: 'browser',
    nodes: [
      { id: 'left', label: 'Left', x: 0, y: 0 },
      { id: 'right', label: 'Right', x: 300, y: 0 },
    ],
    edges: [{ from: 'left', to: 'right' }],
  });
  assert.equal(built.isError, false, built.raw);

  const noClient = await writer.callTool('open', { target: 'browser', doc: 'liveview', view: { fit: true } });
  assert.equal(noClient.isError, false, noClient.raw);
  assert.equal(noClient.payload.view.applied, false);
  assert.equal(noClient.payload.view.reason, 'no-live-client');
  assert.equal(noClient.payload.view.clients, 0);

  const ticketRes = await fetch(`${origin}/api/ws-ticket`, { method: 'POST', headers: { Authorization: `Bearer ${writerToken}` } });
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const ws = await openWs(`${wsOrigin}/ws?ticket=${encodeURIComponent(ticket)}`, { headers: { Origin: 'app://obsidian.md' } });
  ws.send({ type: 'hello', v: 1, role: 'browser', ws: 'default', doc: 'liveview', target: 'browser' });
  const hello = await ws.next('hello-ok');
  assert.equal(hello.role, 'browser');
  await ws.next('state');

  ws.send({ type: 'selection', ids: ['left'] });
  await sleep(60);
  const sel = await writer.callTool('scene', { doc: 'liveview', detail: 'selection' });
  assert.equal(sel.isError, false, sel.raw);
  assert.equal(sel.payload.available, true);
  assert.equal(sel.payload.clients, 1);
  assert.deepEqual(sel.payload.selection[0].ids, ['left']);
  assert.equal(sel.payload.selection[0].role, 'browser');

  const vpWait = ws.next('viewport');
  const openP = writer.callTool('open', { target: 'browser', doc: 'liveview', view: { fit: true, zoom: 1.5, scrollX: 10 } });
  const vp = await vpWait;
  assert.deepEqual(vp.view, { fit: true, zoom: 1.5, scrollX: 10 });
  ws.send({ type: 'viewport-result', reqId: vp.reqId, ok: true });
  const opened = await openP;
  assert.equal(opened.isError, false, opened.raw);
  assert.equal(opened.payload.view.applied, true);
  assert.equal(opened.payload.view.clients, 1);
  assert.deepEqual(opened.payload.view.results, [{ role: 'browser', ok: true }]);

  const vpWait2 = ws.next('viewport');
  const openP2 = writer.callTool('open', { target: 'browser', doc: 'liveview', view: { ids: ['missing'] } });
  const vp2 = await vpWait2;
  ws.send({ type: 'viewport-result', reqId: vp2.reqId, ok: false, error: 'ids-not-found' });
  const opened2 = await openP2;
  assert.equal(opened2.payload.view.applied, false);
  assert.deepEqual(opened2.payload.view.results, [{ role: 'browser', ok: false, error: 'ids-not-found' }]);

  const badView = await writer.callTool('open', { target: 'browser', doc: 'liveview', view: { zoom: 999 } });
  assert.equal(badView.isError, true);
  assert.equal(badView.payload.error.code, 'invalid_input');

  await ws.close();
  await sleep(60);
  const selGone = await writer.callTool('scene', { doc: 'liveview', detail: 'selection' });
  assert.equal(selGone.payload.available, false);
  assert.equal(selGone.payload.reason, 'no-live-client');
});
