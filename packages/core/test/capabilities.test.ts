import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PresetRegistry,
  ToolError,
  analyzeLayout,
  applyPatch,
  buildDiagram,
  darkenScene,
  describeScene,
  emptyScene,
  mergeScenes,
  normalizeSceneFilter,
  parseMermaid,
  parseExcalidrawFile,
  queryElements,
  selectExportScene,
  serializeExcalidrawFile,
  transformDarkColor,
  validateToolArgs,
  type ExcalScene,
} from '../src/index.ts';

const NOW = 1_700_000_000_000;
const registry = new PresetRegistry();
const preset = registry.resolve('default');
const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3E1wAAAABJRU5ErkJggg==';

function sceneFromElements(elements: Array<Record<string, any>>, files: Record<string, any> = {}): ExcalScene {
  return parseExcalidrawFile(JSON.stringify({ type: 'excalidraw', version: 2, elements, appState: { viewBackgroundColor: '#ffffff' }, files }));
}

function baseRect(id: string, x = 0, y = 0, w = 100, h = 60, extra: Record<string, unknown> = {}) {
  return {
    id,
    type: 'rectangle',
    x,
    y,
    width: w,
    height: h,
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
    seed: 1,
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

test('mermaid: flowchart parsing, shapes, labels, warnings and clear errors', () => {
  const src = `flowchart LR
  A[Start] --> B{Check?}
  B -->|yes| C(Run)
  B -- no --> D((Done))
  C & A --> E
  subgraph S
    F
  end
  style A fill:#fff
  %% comment`;
  const parsed = parseMermaid(src);
  assert.equal(parsed.direction, 'LR');
  assert.deepEqual(parsed.nodes.map((n) => [n.id, n.label, n.shape]), [
    ['A', 'Start', 'box'],
    ['B', 'Check?', 'diamond'],
    ['C', 'Run', 'round'],
    ['D', 'Done', 'ellipse'],
    ['E', 'E', 'box'],
    ['F', 'F', 'box'],
  ]);
  assert.equal(parsed.edges.length, 5);
  assert.deepEqual(parsed.edges[1], { from: 'B', to: 'C', label: 'yes', kind: 'arrow' });
  assert.deepEqual(parsed.edges[2], { from: 'B', to: 'D', label: 'no', kind: 'arrow' });
  assert.ok(parsed.edges.some((e) => e.from === 'C' && e.to === 'E'));
  assert.ok(parsed.edges.some((e) => e.from === 'A' && e.to === 'E'));
  assert.ok(parsed.warnings.includes('mermaid-ignored:subgraph'));
  assert.ok(parsed.warnings.includes('mermaid-ignored:style'));

  // The parsed result feeds the normal diagram builder.
  const built = buildDiagram(emptyScene(), { nodes: parsed.nodes, edges: parsed.edges, layout: parsed.direction }, preset, NOW);
  assert.deepEqual(built.nodeIds, ['A', 'B', 'C', 'D', 'E', 'F']);
  assert.equal(built.edgeIds.length, 5);
  assert.ok(built.scene.elements.some((e) => e.id === 'A' && e.type === 'rectangle'));
  assert.ok(built.scene.elements.some((e) => e.id === 'B' && e.type === 'diamond'));

  // Quoted/escaped labels and TB/graph aliases.
  const alt = parseMermaid('graph TD\n  N["Hello <b>world</b>"] --> M[\'x &amp; y\']');
  assert.equal(alt.direction, 'TB');
  assert.equal(alt.nodes.find((n) => n.id === 'N')!.label, 'Hello <b>world</b>');
  assert.equal(alt.nodes.find((n) => n.id === 'M')!.label, 'x & y');

  assert.throws(() => parseMermaid('sequenceDiagram\n A->>B: hi'), (err: unknown) => err instanceof ToolError && err.code === 'unsupported_mermaid');
  assert.throws(() => parseMermaid('flowchart LR'), (err: unknown) => err instanceof ToolError && err.code === 'invalid_mermaid');
  assert.throws(() => parseMermaid('  '), (err: unknown) => err instanceof ToolError && err.code === 'invalid_input');
  assert.throws(() => parseMermaid(123 as any), (err: unknown) => err instanceof ToolError && err.code === 'invalid_input');
});

test('schema validation: mermaid, new scene/export/open args', () => {
  assert.ok(validateToolArgs('diagram', { mermaid: 'flowchart LR\nA-->B' }));
  assert.throws(() => validateToolArgs('diagram', {}), ToolError);
  assert.throws(() => validateToolArgs('diagram', { mermaid: '' }), ToolError);
  for (const detail of ['elements', 'describe', 'layout', 'selection']) {
    assert.equal(validateToolArgs('scene', { detail, filter: { text: 'x' } }).detail, detail);
  }
  assert.throws(() => validateToolArgs('scene', { detail: 'nope' }), ToolError);
  assert.throws(() => validateToolArgs('scene', { filter: [] }), ToolError);
  assert.equal(validateToolArgs('export', { format: 'json', dark: true, ids: ['a'] }).format, 'json');
  assert.equal(validateToolArgs('export', { format: 'png', embedScene: true, systemFonts: false }).embedScene, true);
  assert.equal(validateToolArgs('export', { format: 'md', compressed: false }).compressed, false);
  assert.throws(() => validateToolArgs('export', { format: 'svg', embedScene: true }), /embedScene/);
  assert.throws(() => validateToolArgs('export', { format: 'svg', ids: ['a'], frameId: 'f' }), /mutually/);
  assert.throws(() => validateToolArgs('export', { format: 'png', compressed: true }), /compressed/);
  assert.throws(() => validateToolArgs('export', { format: 'png', ids: [] }), ToolError);
  assert.equal(validateToolArgs('open', { target: 'browser', view: { fit: true, zoom: 1.5 } }).view.fit, true);
  assert.throws(() => validateToolArgs('open', { target: 'browser', view: { nope: 1 } }), ToolError);
  assert.throws(() => validateToolArgs('open', { target: 'browser', view: { zoom: 999 } }), ToolError);
});

test('patch raw: arbitrary elements, files, customData, unknown props and upsert', () => {
  const out = applyPatch(
    emptyScene(),
    {
      ops: [
        {
          op: 'raw',
          files: { pic: { dataURL: PNG_DATA_URL, mimeType: 'image/png' } },
          elements: [
            { id: 'a', type: 'rectangle', x: 10, y: 20, width: 120, height: 60, customData: { tag: 'needle' }, futureProp: { keep: [1, 2] } },
            { id: 'picEl', type: 'image', x: 200, y: 20, width: 80, height: 80, fileId: 'pic-1' },
            { id: 'ink', type: 'freedraw', x: 0, y: 120, width: 80, height: 30, points: [[0, 0], [20, 10], [80, 30]], pressures: [0.5, 0.6, 0.7] },
            { id: 'emb', type: 'embeddable', x: 300, y: 20, width: 240, height: 140, link: 'https://example.test' },
            { id: 'fr', type: 'magicframe', x: 300, y: 200, width: 240, height: 140 },
            { id: 'tri', type: 'triangle', x: 0, y: 200, width: 100, height: 80 },
            { id: 'ifr', type: 'iframe', x: 500, y: 200, width: 120, height: 80 },
          ],
        },
        {
          op: 'raw',
          files: { pic2: PNG_DATA_URL },
          elements: [{ id: 'picEl', width: 150, h: 90, fileId: 'pic2', locked: true, customData: { edited: true } }],
        },
      ],
    },
    preset,
    NOW,
  );
  assert.equal(out.warnings.length, 0);
  const scene = out.scene;
  const a = scene.elements.find((e) => e.id === 'a')!;
  assert.deepEqual(a.customData, { tag: 'needle' });
  assert.deepEqual((a as any).futureProp, { keep: [1, 2] });
  assert.equal(scene.files?.['pic']?.mimeType, 'image/png');
  assert.ok(scene.files?.['pic2']);
  const ink = scene.elements.find((e) => e.id === 'ink')!;
  assert.equal(ink.type, 'freedraw');
  assert.deepEqual(ink.points, [[0, 0], [20, 10], [80, 30]]);
  assert.deepEqual(ink.pressures, [0.5, 0.6, 0.7]);
  for (const t of ['embeddable', 'magicframe', 'triangle', 'iframe']) {
    assert.ok(scene.elements.some((e) => e.type === t), `missing ${t}`);
  }
  // Partial raw upsert preserved existing x/y/type and applied w/h aliases/customData/lock.
  const picEl = scene.elements.find((e) => e.id === 'picEl')!;
  assert.equal(picEl.type, 'image');
  assert.equal(picEl.x, 200);
  assert.equal(picEl.y, 20);
  assert.equal(picEl.width, 150);
  assert.equal(picEl.height, 90);
  assert.equal(picEl.fileId, 'pic2');
  assert.equal(picEl.locked, true);
  assert.deepEqual(picEl.customData, { edited: true });
  assert.ok(out.createdIds.includes('a'));
  assert.ok(out.createdIds.includes('ink'));

  // Invalid raw inputs surface compact per-op warnings, not crashes.
  const bad = applyPatch(emptyScene(), {
    ops: [
      { op: 'raw', elements: [{ id: 'x', type: 'rectangle', width: -5 }] },
      { op: 'raw', files: { f: { dataURL: 'http://not-data' } }, elements: [{ id: 'y', type: 'rectangle' }] },
      { op: 'raw', elements: [{ id: 'bad id!', type: 'rectangle' }] },
    ],
  }, preset, NOW);
  assert.ok(bad.warnings.some((w) => w.startsWith('op1:')));
  assert.ok(bad.warnings.some((w) => w.startsWith('op2:')));
  assert.ok(bad.warnings.some((w) => w.startsWith('op3:')));
});

test('patch update: resize, lock/customData/frameId/container/props/points, routes and anchors', () => {
  const initial = sceneFromElements([
    baseRect('a', 0, 0, 100, 60),
    baseRect('b', 300, 0, 100, 60),
    baseRect('c', 150, 200, 80, 40),
    { ...baseRect('fr', 0, 300, 400, 200), type: 'frame', name: 'F', backgroundColor: 'transparent' },
  ]);
  const out = applyPatch(
    initial,
    {
      ops: [
        { op: 'connect', id: 'arr', from: 'a', to: 'b', route: 'curved', startAnchor: 'right', endAnchor: 'left', waypoints: [[200, -80]], label: 'flow' },
        { op: 'update', id: 'a', w: 160, h: 90, locked: true, customData: { role: 'hub' }, frameId: 'fr', props: { strokeStyle: 'dashed', opacity: 80, future: 'kept' } },
        { op: 'update', id: 'arr', label: 'renamed', route: 'elbow', startAnchor: 'bottom', endAnchor: 'top' },
        { op: 'update', id: 'c', points: [[0, 0], [50, 30], [80, 0]] },
        { op: 'update', id: 'a', elbowed: true, w: 999 },
        { op: 'update', id: 'missing', label: 'nope' },
        { op: 'update', id: 'b', route: 'curved' },
      ],
    },
    preset,
    NOW,
  );
  const scene = out.scene;
  const a = scene.elements.find((e) => e.id === 'a')!;
  assert.equal(a.width, 999);
  assert.equal(a.height, 90);
  assert.equal(a.locked, true);
  assert.equal(a.frameId, 'fr');
  assert.deepEqual(a.customData, { role: 'hub' });
  assert.equal(a.strokeStyle, 'dashed');
  assert.equal(a.opacity, 80);
  assert.equal((a as any).future, 'kept');
  assert.equal(a.elbowed, true);

  const arrow = scene.elements.find((e) => e.id === 'arr')!;
  assert.equal(arrow.elbowed, true);
  assert.ok(arrow.points!.length >= 3);
  assert.deepEqual(arrow.startBinding?.fixedPoint, [0.5, 1]);
  assert.deepEqual(arrow.endBinding?.fixedPoint, [0.5, 0]);
  const label = scene.elements.find((e) => e.type === 'text' && e.containerId === 'arr')!;
  assert.equal(label.originalText, 'renamed');
  assert.ok(out.warnings.includes('no:missing'));
  // route on an unbound shape is rejected as a per-op warning.
  assert.ok(out.warnings.some((w) => w.startsWith('op7:')));

  // Curved connect and line-kind waypoints.
  const second = applyPatch(scene, {
    ops: [
      { op: 'connect', from: 'c', to: 'b', kind: 'curved', startAnchor: 'center', endAnchor: 'top' },
      { op: 'connect', from: 'a', to: 'c', kind: 'line', waypoints: [{ x: 50, y: 50 }, [60, 100]] },
    ],
  }, preset, NOW);
  const curved = second.scene.elements.find((e) => e.type === 'arrow' && e.startBinding?.elementId === 'c')!;
  assert.deepEqual(JSON.parse(JSON.stringify(curved.roundness)), { type: 2 });
  assert.ok(curved.points!.length >= 3);
  assert.deepEqual(curved.startBinding?.fixedPoint, [0.5, 0.5]);
  const line = second.scene.elements.find((e) => e.startBinding?.elementId === 'a' && e.endBinding?.elementId === 'c')!;
  assert.ok(line.points!.length >= 4);
  assert.equal(line.roundness, null);
});

test('patch cleanup: align, distribute, restack, duplicate with frame children, group/ungroup, lock/unlock, clear', () => {
  const initial = sceneFromElements([
    baseRect('a', 0, 0, 40, 40),
    baseRect('b', 100, 30, 60, 20),
    baseRect('c', 300, 80, 80, 50),
    { ...baseRect('fr', 0, 300, 300, 200), type: 'frame', name: 'Frame', backgroundColor: 'transparent' },
    baseRect('child', 10, 310, 50, 30, { frameId: 'fr' }),
    { ...baseRect('ctext', 10, 320, 40, 10), type: 'text', text: 'Child', originalText: 'Child', containerId: 'child' },
  ]);

  const aligned = applyPatch(initial, {
    ops: [
      { op: 'align', ids: ['a', 'b', 'c'], alignment: 'top' },
      { op: 'align', ids: ['a', 'b', 'c'], alignment: 'left' },
    ],
  }, preset, NOW).scene;
  for (const id of ['a', 'b', 'c']) {
    const el = aligned.elements.find((e) => e.id === id)!;
    assert.equal(el.y, 0);
    assert.equal(el.x, 0);
  }

  const dist = applyPatch(initial, { ops: [{ op: 'distribute', ids: ['a', 'b', 'c'], direction: 'horizontal' }] }, preset, NOW).scene;
  const sorted = ['a', 'b', 'c'].map((id) => dist.elements.find((e) => e.id === id)!).sort((x, y) => x.x - y.x);
  const gap1 = sorted[1]!.x - (sorted[0]!.x + sorted[0]!.width);
  const gap2 = sorted[2]!.x - (sorted[1]!.x + sorted[1]!.width);
  assert.ok(Math.abs(gap1 - gap2) < 0.02);

  const restacked = applyPatch(initial, {
    ops: [
      { op: 'restack', ids: ['a'], direction: 'front' },
      { op: 'restack', ids: ['c'], direction: 'back' },
    ],
  }, preset, NOW).scene;
  const order = restacked.elements.filter((e) => !e.isDeleted).map((e) => e.id);
  assert.equal(order[0], 'c');
  assert.equal(order[order.length - 1], 'a');

  const dupOut = applyPatch(initial, {
    ops: [
      { op: 'duplicate', ids: ['fr'], offsetX: 500, offsetY: 0 },
      { op: 'group', ids: ['a', 'b'], id: 'pair' },
      { op: 'group', ids: ['a', 'b'] },
      { op: 'ungroup', ids: ['a'] },
      { op: 'lock', ids: ['b', 'c'] },
      { op: 'unlock', ids: ['c'] },
    ],
  }, preset, NOW);
  const dup = dupOut.scene;
  const newIds = dupOut.createdIds;
  assert.equal(newIds.length, 3);
  const [newFrameId, newChildId, newLabelId] = newIds;
  const newFrame = dup.elements.find((e) => e.id === newFrameId)!;
  assert.equal(newFrame.type, 'frame');
  assert.equal(newFrame.x, 500);
  const newChild = dup.elements.find((e) => e.id === newChildId)!;
  assert.equal(newChild.frameId, newFrameId);
  const newLabel = dup.elements.find((e) => e.id === newLabelId)!;
  assert.equal(newLabel.containerId, newChildId);
  assert.ok(newChild.boundElements?.some((r) => r.id === newLabelId));
  // Group operations: a removed from group and auto group created, b remains in both.
  assert.equal((dup.elements.find((e) => e.id === 'a')!.groupIds ?? []).length, 0);
  const bGroups = dup.elements.find((e) => e.id === 'b')!.groupIds ?? [];
  assert.ok(bGroups.includes('g:pair'));
  assert.ok(bGroups.length >= 2);
  assert.equal(dup.elements.find((e) => e.id === 'b')!.locked, true);
  assert.equal(dup.elements.find((e) => e.id === 'c')!.locked, false);

  const noConfirm = applyPatch(initial, { ops: [{ op: 'clear' }] }, preset, NOW);
  assert.equal(noConfirm.changed, false);
  assert.ok(noConfirm.warnings.some((w) => w.includes('clear:requires-confirm')));
  const cleared = applyPatch(initial, { ops: [{ op: 'clear', confirm: true }] }, preset, NOW);
  assert.equal(cleared.scene.elements.length, 0);
  assert.ok(cleared.removed.includes('a'));

  const badOps = applyPatch(initial, {
    ops: [
      { op: 'align', ids: ['a'], alignment: 'left' },
      { op: 'align', ids: ['a', 'b'], alignment: 'sideways' },
      { op: 'distribute', ids: ['a', 'b'], direction: 'horizontal' },
      { op: 'restack', ids: ['a'], direction: 'up' },
    ],
  }, preset, NOW);
  assert.ok(badOps.warnings.some((w) => w.includes('need-2-ids')));
  assert.ok(badOps.warnings.some((w) => w.includes('bad:alignment')));
  assert.ok(badOps.warnings.some((w) => w.includes('need-3-ids')));
  assert.ok(badOps.warnings.some((w) => w.includes('bad:direction')));
  // Explicit malformed style remains a hard pre-validation error.
  assert.throws(() => applyPatch(initial, { ops: [{ op: 'update', id: 'a', style: { strokeColor: 'not-a-color' } }] }, preset, NOW), /strokeColor/);
});

test('query: search, filter, describe and layout diagnostics', () => {
  const scene = sceneFromElements([
    baseRect('r1', 0, 0, 120, 60, { customData: { needle: 'hidden' }, groupIds: ['g:team'] }),
    { ...baseRect('r1txt', 20, 20, 80, 20), type: 'text', text: 'Alpha Node', originalText: 'Alpha Node', containerId: 'r1' },
    baseRect('r2', 60, 20, 120, 60),
    { ...baseRect('r2txt', 80, 40, 80, 20), type: 'text', text: 'Beta Node', originalText: 'Beta Node', containerId: 'r2' },
    { ...baseRect('fr', 500, 0, 400, 300), type: 'frame', name: 'Frame One', backgroundColor: 'transparent' },
    baseRect('child', 520, 20, 40, 40, { frameId: 'fr' }),
    baseRect('small', 500, 400, 60, 24),
    { ...baseRect('overflow', 500, 400, 20, 10), type: 'text', text: 'This overflow text is far too wide for the small box', originalText: 'This overflow text is far too wide for the small box', fontSize: 20 },
    {
      ...baseRect('ar', 130, 30, 280, 0),
      type: 'arrow',
      points: [[0, 0], [280, 0]],
      width: 280,
      height: 0,
      startBinding: { elementId: 'r1', focus: 0, gap: 4, fixedPoint: [1, 0.5] },
      endBinding: { elementId: 'r2', focus: 0, gap: 4, fixedPoint: [0, 0.5] },
    },
    { ...baseRect('broken', 0, 400, 100, 0), type: 'arrow', points: [[0, 0], [100, 0]], startBinding: { elementId: 'r1', focus: 0, gap: 4 } },
  ]);
  // Add a deleted tombstone for includeDeleted testing.
  scene.elements.push({ ...(baseRect('gone', 0, 0) as any), isDeleted: true });

  const filter = normalizeSceneFilter({ text: 'alpha' });
  const found = queryElements(scene, filter);
  assert.ok(found.elements.some((e) => e.id === 'r1'));
  assert.ok(found.elements.some((e) => e.id === 'r1txt'));
  assert.ok(!found.elements.some((e) => e.id === 'r2'));

  assert.equal(queryElements(scene, normalizeSceneFilter({ text: 'needle' })).elements[0]!.id, 'r1');
  assert.equal(queryElements(scene, normalizeSceneFilter({ types: ['frame'] })).total, 1);
  assert.equal(queryElements(scene, normalizeSceneFilter({ group: 'team' })).elements[0]!.id, 'r1');
  const framed = queryElements(scene, normalizeSceneFilter({ frame: 'fr' }));
  assert.deepEqual(framed.elements.map((e) => e.id), ['child']);
  const boxed = queryElements(scene, normalizeSceneFilter({ bbox: [0, 0, 150, 80] }));
  assert.ok(boxed.elements.some((e) => e.id === 'r1'));
  assert.ok(!boxed.elements.some((e) => e.id === 'fr'));
  assert.ok(!queryElements(scene, normalizeSceneFilter({ ids: ['gone'] })).total);
  assert.equal(queryElements(scene, normalizeSceneFilter({ ids: ['gone'], includeDeleted: true })).total, 1);
  const limited = queryElements(scene, normalizeSceneFilter({}), 2);
  assert.equal(limited.elements.length, 2);
  assert.ok(limited.total > 2);
  assert.throws(() => normalizeSceneFilter({ nope: true }), ToolError);
  assert.throws(() => normalizeSceneFilter({ bbox: [1, 2, 3] }), ToolError);
  assert.throws(() => normalizeSceneFilter({ ids: 'r1' }), ToolError);

  const text = describeScene(scene);
  assert.match(text, /^Scene: \d+ elements/);
  assert.ok(text.includes('Bounds:'));
  assert.ok(text.includes('[r1] rectangle'));
  assert.ok(text.includes('Connections:'));
  assert.ok(text.includes('r1 -> r2'));
  assert.ok(text.includes('Groups:'));
  assert.ok(text.includes('g:team'));
  assert.equal(describeScene(emptyScene()), 'Empty scene: 0 elements.');

  const report = analyzeLayout(scene);
  const types = new Set(report.warnings.map((w) => w.type));
  assert.ok(types.has('shape_overlap'));
  assert.ok(types.has('text_overflow'));
  assert.ok(types.has('disconnected_arrow'));
  for (const w of report.warnings) {
    assert.ok(w.elementIds.length >= 1);
    assert.ok(w.message.length > 0 && w.hint.length > 0);
    assert.ok(w.severity === 'warning' || w.severity === 'error');
  }
  assert.equal(report.elementCount, scene.elements.filter((e) => !e.isDeleted).length);
  assert.equal(report.warningCount + report.errorCount, report.warnings.length);
});

test('scene-ops: merge import remaps ids/files/groups and export scoping clips ids/frame', () => {
  const current = sceneFromElements(
    [
      baseRect('a', 0, 0, 100, 60, { groupIds: ['g:shared'] }),
      { ...baseRect('img', 0, 100, 50, 50), type: 'image', fileId: 'f1' },
    ],
    { f1: { id: 'f1', mimeType: 'image/png', dataURL: PNG_DATA_URL, created: 1 } },
  );
  const incoming = sceneFromElements(
    [
      baseRect('a', 200, 0, 100, 60, { groupIds: ['g:shared'] }),
      {
        ...baseRect('img', 200, 100, 50, 50),
        type: 'image',
        fileId: 'f1',
      },
      {
        ...baseRect('arrow', 100, 30, 100, 0),
        type: 'arrow',
        points: [[0, 0], [100, 0]],
        startBinding: { elementId: 'a', focus: 0, gap: 4 },
      },
    ],
    { f1: { id: 'f1', mimeType: 'image/png', dataURL: 'data:image/png;base64,AAAA', created: 2 } },
  );
  const merged = mergeScenes(current, incoming);
  assert.deepEqual(merged.addedIds, ['a-2', 'img-2', 'arrow']);
  assert.ok(merged.warnings.includes('import:remapped:2'));
  assert.ok(merged.warnings.includes('import:files-remapped:1'));
  const newA = merged.scene.elements.find((e) => e.id === 'a-2')!;
  assert.ok(newA.groupIds![0] !== 'g:shared');
  assert.equal(merged.scene.elements.find((e) => e.id === 'arrow')!.startBinding!.elementId, 'a-2');
  const newImg = merged.scene.elements.find((e) => e.id === 'img-2')!;
  assert.ok(newImg.fileId && newImg.fileId !== 'f1');
  assert.ok(merged.scene.files?.[newImg.fileId!]);
  assert.ok(merged.scene.files?.['f1']);
  // Original current scene was not mutated.
  assert.equal(current.elements.length, 2);

  const scopedIds = selectExportScene(merged.scene, { ids: ['arrow'] });
  assert.deepEqual(scopedIds.scene.elements.map((e) => e.id).sort(), ['a-2', 'arrow']);
  assert.throws(() => selectExportScene(merged.scene, { ids: ['missing'] }), ToolError);
  assert.throws(() => selectExportScene(merged.scene, { ids: ['a'], frameId: 'x' }), ToolError);

  const withFrame = structuredClone(merged.scene);
  withFrame.elements.push(
    { ...baseRect('frame', 0, 0, 200, 150), type: 'frame', name: 'F', backgroundColor: 'transparent' },
    baseRect('inside', 10, 10, 40, 30, { frameId: 'frame' }),
    baseRect('outside', 500, 500, 40, 30),
  );
  const scopedFrame = selectExportScene(withFrame, { frameId: 'frame' });
  assert.deepEqual(scopedFrame.clip, { x: 0, y: 0, w: 200, h: 150 });
  assert.ok(scopedFrame.scene.elements.some((e) => e.id === 'inside'));
  assert.ok(!scopedFrame.scene.elements.some((e) => e.id === 'outside'));
  assert.ok(!scopedFrame.scene.elements.some((e) => e.id === 'frame'));
  assert.throws(() => selectExportScene(withFrame, { frameId: 'a' }), /not a frame/);

  const emptyFrame = sceneFromElements([{ ...baseRect('empty', 0, 0, 100, 100), type: 'frame', backgroundColor: 'transparent' }]);
  const emptyScoped = selectExportScene(emptyFrame, { frameId: 'empty' });
  assert.ok(emptyScoped.warnings.includes('frame-empty'));
  assert.equal(emptyScoped.scene.elements.length, 0);
});

test('export dark mode: deterministic color transform without mutating the source scene', () => {
  assert.equal(transformDarkColor('#ffffff'), '#121212');
  assert.equal(transformDarkColor('transparent'), 'transparent');
  assert.equal(transformDarkColor('none'), 'none');
  assert.equal(transformDarkColor('#000000'), '#ededed');
  assert.match(transformDarkColor('#dbeafe'), /^#[0-9a-f]{6}$/);
  assert.equal(transformDarkColor('rgb(255, 255, 255)'), '#121212');
  const scene = sceneFromElements([baseRect('a', 0, 0, 100, 60, { strokeColor: '#1e1e1e', backgroundColor: '#dbeafe' })]);
  const dark = darkenScene(scene);
  assert.equal(scene.elements[0]!.strokeColor, '#1e1e1e');
  assert.equal(scene.appState.viewBackgroundColor, '#ffffff');
  assert.equal(dark.appState.viewBackgroundColor, '#121212');
  assert.equal(dark.appState.theme, 'dark');
  assert.notEqual(dark.elements[0]!.strokeColor, '#1e1e1e');
  assert.notEqual(dark.elements[0]!.backgroundColor, '#dbeafe');
  // Serializing round-trips and stays deterministic.
  assert.equal(serializeExcalidrawFile(darkenScene(scene)), serializeExcalidrawFile(dark));
});

test('patch geometry: resize reroutes bound arrows and keeps labels centered; move carries frame children', () => {
  const base = buildDiagram(
    emptyScene(),
    {
      nodes: [
        { id: 'a', label: 'Alpha' },
        { id: 'b', label: 'Beta' },
      ],
      edges: [{ id: 'e', from: 'a', to: 'b', label: 'edge' }],
    },
    preset,
    NOW,
  ).scene;
  const resized = applyPatch(base, { ops: [{ op: 'update', id: 'a', w: 320, h: 160 }] }, preset, NOW).scene;
  const a = resized.elements.find((e) => e.id === 'a')!;
  assert.equal(a.width, 320);
  const arrow = resized.elements.find((e) => e.id === 'e')!;
  assert.ok(arrow.startBinding?.elementId === 'a');
  assert.equal(typeof arrow.x, 'number');
  const label = resized.elements.find((e) => e.type === 'text' && e.containerId === 'e')!;
  const pts = arrow.points ?? [];
  const last = pts[pts.length - 1]!;
  const midX = arrow.x + last[0] / 2;
  const midY = arrow.y + last[1] / 2;
  assert.ok(Math.abs(label.x + label.width / 2 - midX) < 1);
  assert.ok(Math.abs(label.y + label.height / 2 - midY) < 1);

  const framed = applyPatch(base, {
    ops: [
      { op: 'raw', elements: [{ ...baseRect('fr', 0, 500, 300, 200), type: 'frame', name: 'F' }, { ...baseRect('kid', 10, 510, 40, 30), frameId: 'fr' }] },
      { op: 'move', id: 'fr', x: 50, y: 550 },
    ],
  }, preset, NOW).scene;
  assert.equal(framed.elements.find((e) => e.id === 'fr')!.x, 50);
  assert.equal(framed.elements.find((e) => e.id === 'kid')!.x, 60);
  assert.equal(framed.elements.find((e) => e.id === 'kid')!.y, 560);
});

void baseRect;
