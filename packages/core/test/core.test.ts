import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILTIN_PRESETS,
  PresetRegistry,
  buildDiagram,
  applyPatch,
  summarizeScene,
  wrapSceneAsObsidianMd,
  parseObsidianExcalidrawMd,
  parseAnyScene,
  parseExcalidrawFile,
  serializeExcalidrawFile,
  normalizeScene,
  emptyScene,
  sceneBounds,
  measureTextWidth,
  measureTextBlock,
  validateToolArgs,
  toolsListPayload,
  layeredLayout,
  chooseDirection,
  orderKey,
  validateElementId,
  blockId,
  findTitle,
  elementLabel,
  TOOL_DEFINITIONS,
  ToolError,
  type ExcalElement,
  type ExcalScene,
  type DiagramInput,
} from '../src/index.ts';

const NOW = 1_700_000_000_000;
const registry = new PresetRegistry();
const preset = registry.resolve('default');

const SAMPLE: DiagramInput = {
  title: 'Sample Architecture',
  nodes: [
    { id: 'web', label: 'Web Client', shape: 'box', tone: 'neutral' },
    { id: 'api', label: 'API', shape: 'round', tone: 'primary' },
    { id: 'auth', label: 'Auth', tone: 'accent', group: 'core' },
    { id: 'db', label: 'Database', shape: 'ellipse', tone: 'info', group: 'data' },
    { id: 'ok', label: 'Authorized?', shape: 'diamond', tone: 'warn' },
  ],
  edges: [
    { from: 'web', to: 'api', label: 'HTTPS' },
    { from: 'api', to: 'ok', kind: 'elbow' },
    { from: 'ok', to: 'auth', label: 'yes', kind: 'dashed' },
    { from: 'ok', to: 'db', label: 'no', kind: 'dotted' },
    { from: 'auth', to: 'db', kind: 'bi', tone: 'muted' },
  ],
};

function buildSample(extra: Partial<DiagramInput> = {}, p = preset, now = NOW) {
  return buildDiagram(emptyScene(), { ...SAMPLE, ...extra }, p, now);
}

test('tools/list: exactly 5 compact tools and payload under 4KB', () => {
  const payload = toolsListPayload();
  assert.deepEqual(payload.tools.map((t) => t.name), ['diagram', 'patch', 'scene', 'export', 'open']);
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  assert.ok(bytes < 4096, `tools/list is ${bytes} bytes`);
  assert.equal(TOOL_DEFINITIONS.length, 5);
  for (const t of payload.tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.ok(t.description.length > 20);
  }
});

test('validateToolArgs enforces the public argument surface', () => {
  assert.throws(() => validateToolArgs('diagram', { nodes: 'nope' }), ToolError);
  assert.throws(() => validateToolArgs('diagram', { nodes: [], target: 'pdf' }), ToolError);
  assert.throws(() => validateToolArgs('nope', {}), /Unknown tool/);
  assert.throws(() => validateToolArgs('export', { format: 'gif' }), ToolError);
  assert.throws(() => validateToolArgs('export', { format: 'png', scale: 9 }), ToolError);
  assert.throws(() => validateToolArgs('open', {}), ToolError);
  assert.throws(() => validateToolArgs('patch', { ops: [] }), ToolError);
  const ok = validateToolArgs('scene', { doc: 'arch/overview' });
  assert.equal(ok.doc, 'arch/overview');
});

test('ids: deterministic block ids and element id validation', () => {
  assert.equal(blockId('api:label'), blockId('api:label'));
  assert.match(blockId('api:label'), /^[A-Za-z0-9]{8}$/);
  assert.notEqual(blockId('api:label'), blockId('api:label2'));
  assert.equal(validateElementId('api-1_X'), null);
  assert.ok(validateElementId('has space'));
  assert.ok(validateElementId(''));
  assert.ok(validateElementId('x'.repeat(65)));
  assert.equal(orderKey(0), 'a0');
  assert.equal(orderKey(61), 'az');
  assert.equal(orderKey(62), 'b00');
  const keys = Array.from({ length: 130 }, (_, i) => orderKey(i));
  assert.deepEqual([...keys].sort(), keys);
  assert.equal(new Set(keys).size, keys.length);
});

test('text: deterministic metrics and wrapping', () => {
  const w1 = measureTextWidth('Hello world', 20, 5);
  assert.ok(w1 > 40 && w1 < 200);
  assert.equal(w1, measureTextWidth('Hello world', 20, 5));
  assert.ok(measureTextWidth('Hello', 20, 2) !== w1);
  const block = measureTextBlock('one two three four five six seven eight nine ten', 16, 5, 80, 1.25);
  assert.ok(block.lines.length > 1);
  assert.ok(block.height >= 16 * 1.25);
  for (const line of block.lines) {
    assert.ok(measureTextWidth(line, 16, 5) <= 80 + 16, `line too wide: ${line}`);
  }
  const long = measureTextBlock('supercalifragilisticexpialidocious', 16, 5, 40, 1.25);
  assert.ok(long.width <= 40 + 16);
});

test('presets: built-ins load and user presets validate', () => {
  assert.deepEqual(BUILTIN_PRESETS.map((p) => p.name).sort(), ['dark', 'default', 'print', 'quangliz']);
  for (const name of ['default', 'dark', 'print', 'quangliz']) {
    const p = registry.resolve(name);
    assert.equal(p.name, name);
    assert.ok(p.tones.neutral);
    assert.ok(p.canvas.background.startsWith('#'));
  }
  assert.equal(registry.resolve().name, 'default');
  assert.throws(() => registry.resolve('unknown'), /Unknown preset/);
  assert.throws(() => new PresetRegistry({ builtins: [{ name: 'bad', tones: {} } as any] }), /tones|preset/i);
  const userRegistry = new PresetRegistry();
  const customDef = { ...JSON.parse(JSON.stringify(BUILTIN_PRESETS[0])), name: 'corp', title: 'Corp' };
  customDef.tones.neutral = { ...customDef.tones.neutral, fill: '#ffeeee' };
  userRegistry.register(customDef, 'test');
  userRegistry.register(customDef, 'test');
  assert.equal(userRegistry.has('corp'), true);
  assert.equal(userRegistry.resolve('corp').tones.neutral.fill, '#ffeeee');
  assert.equal(userRegistry.tryRegister({ name: 'oops' }, 'bad.json'), null);
  assert.ok(userRegistry.warnings.length >= 1);
  const custom = registry.resolve('quangliz');
  assert.equal(custom.typography.fontFamily, 5);
});

test('diagram: deterministic output for identical inputs, geometry stable across timestamps', () => {
  const a = buildSample();
  const b = buildSample();
  assert.deepEqual(a.scene, b.scene);
  const c = buildSample({}, preset, NOW + 5000);
  const geom = (s: ExcalScene) => s.elements.map((e) => [e.id, e.x, e.y, e.width, e.height, e.seed]);
  assert.deepEqual(geom(a.scene), geom(c.scene));
  assert.equal(a.scene.elements[0]!.updated, NOW);
  assert.equal(c.scene.elements[0]!.updated, NOW + 5000);
  assert.deepEqual(a.nodeIds, ['web', 'api', 'auth', 'db', 'ok']);
  assert.deepEqual(a.edgeIds, ['e1', 'e2', 'e3', 'e4', 'e5']);
  assert.equal(a.warnings.length, 0);
});

test('diagram: every generated label is bound and every binding resolves', () => {
  const { scene } = buildSample();
  const ids = new Set(scene.elements.map((e) => e.id));
  assert.equal(ids.size, scene.elements.length);
  const byId = new Map(scene.elements.map((e) => [e.id, e]));
  for (const el of scene.elements) {
    assert.equal(validateElementId(el.id), null, `bad id ${el.id}`);
    assert.ok(el.seed! > 0 && Number.isInteger(el.seed));
    for (const ref of el.boundElements ?? []) {
      assert.ok(ids.has(ref.id), `dangling bound ref ${ref.id}`);
      assert.equal(byId.get(ref.id)!.type === 'text' || ref.type === 'arrow', true);
    }
    if (el.type === 'text' && el.id !== 'title') {
      assert.ok(el.containerId, `text ${el.id} should be bound`);
      assert.ok(ids.has(el.containerId));
    }
    if (el.type === 'text' && el.containerId) {
      assert.match(el.id, /^[A-Za-z0-9]{8}$/);
      assert.equal(el.strokeColor!.startsWith('#'), true);
    }
    if (el.type === 'arrow') {
      assert.ok(Array.isArray(el.points) && el.points.length >= 2);
      assert.deepEqual(el.points[0], [0, 0]);
      assert.ok(el.startBinding && el.endBinding);
      assert.ok(ids.has(el.startBinding.elementId));
      assert.ok(ids.has(el.endBinding.elementId));
      assert.equal(el.elbowed, ['e2'].includes(el.id));
      assert.equal(el.endArrowhead !== null, true);
    }
  }
  const arrow = byId.get('e1')!;
  assert.equal(arrow.startBinding!.fixedPoint![0], 1);
  assert.equal(arrow.startBinding!.fixedPoint![1], 0.5);
  assert.equal(arrow.endBinding!.fixedPoint![0], 0);
  assert.equal(arrow.endBinding!.fixedPoint![1], 0.5);
  // Groups propagate to bound labels.
  const auth = byId.get('auth')!;
  assert.deepEqual(auth.groupIds, ['g:core']);
  const authLabel = byId.get(auth.boundElements![0]!.id)!;
  assert.deepEqual(authLabel.groupIds, ['g:core']);
  // Title flags customData and is not counted as a node.
  const title = findTitle(scene)!;
  assert.equal(title.id, 'title');
  assert.ok(title.y < sceneBounds(scene.elements.filter((e) => e.id !== 'title'))!.y);
  assert.equal(summarizeScene(scene).nodeCount, 5);
});

test('diagram: labels stay inside their containers and nodes do not overlap in LR', () => {
  const { scene } = buildSample();
  const byId = new Map(scene.elements.map((e) => [e.id, e]));
  for (const id of ['web', 'api', 'auth', 'db', 'ok']) {
    const box = byId.get(id)!;
    const label = byId.get(box.boundElements![0]!.id)!;
    assert.ok(label.x >= box.x - 0.01, `${id} label x`);
    assert.ok(label.y >= box.y - 0.01, `${id} label y`);
    assert.ok(label.x + label.width <= box.x + box.width + 0.01, `${id} label right`);
    assert.ok(label.y + label.height <= box.y + box.height + 0.01, `${id} label bottom`);
  }
  const boxes = scene.elements.filter((e) => ['rectangle', 'ellipse', 'diamond'].includes(e.type));
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!, b = boxes[j]!;
      const overlapX = a.x < b.x + b.width && b.x < a.x + a.width;
      const overlapY = a.y < b.y + b.height && b.y < a.y + a.height;
      assert.ok(!(overlapX && overlapY), `${a.id} overlaps ${b.id}`);
    }
  }
});

test('diagram: layout directions LR/TB/auto, cycles, and pinned nodes', () => {
  const nodes = ['a', 'b', 'c', 'd'].map((id) => ({ id, width: 100, height: 40 }));
  const edges = [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c' },
    { from: 'c', to: 'a' }, // cycle
    { from: 'a', to: 'd' },
  ];
  const lr = layeredLayout(nodes, edges, { direction: 'LR', rankGap: 60, nodeGap: 30 });
  assert.equal(lr.layers.length, 3);
  assert.deepEqual(lr.layers[0], ['a']);
  assert.deepEqual(lr.layers[2], ['c']);
  assert.ok(lr.positions.a!.x < lr.positions.b!.x);
  assert.ok(lr.positions.b!.x < lr.positions.c!.x);
  assert.ok(lr.width > 300);
  const tb = layeredLayout(nodes, edges, { direction: 'TB', rankGap: 60, nodeGap: 30 });
  assert.ok(tb.positions.a!.y < tb.positions.b!.y);
  assert.equal(chooseDirection('auto', nodes, edges), 'LR');
  const chain = Array.from({ length: 9 }, (_, i) => ({ id: `x${i}`, width: 100, height: 40 }));
  const chainEdges = chain.slice(1).map((n, i) => ({ from: `x${i}`, to: n.id }));
  assert.equal(chooseDirection('auto', chain, chainEdges), 'TB');
  assert.equal(chooseDirection('LR', chain, chainEdges), 'LR');

  const pinned = buildDiagram(
    emptyScene(),
    {
      nodes: [
        { id: 'p', label: 'Pinned', x: 500, y: 300 },
        { id: 'q', label: 'Free' },
      ],
      edges: [{ from: 'p', to: 'q' }],
    },
    preset,
    NOW,
  );
  const p = pinned.scene.elements.find((e) => e.id === 'p')!;
  assert.deepEqual([p.x, p.y], [500, 300]);
});

test('diagram: append offsets content; create fails on non-empty; replace clears', () => {
  const first = buildSample();
  const appended = buildDiagram(first.scene, { nodes: [{ id: 'z', label: 'Zed' }] , mode: 'append' }, preset, NOW);
  const z = appended.scene.elements.find((e) => e.id === 'z')!;
  const firstBounds = sceneBounds(first.scene.elements)!;
  assert.ok(z.x > firstBounds.x + firstBounds.w);
  assert.equal(appended.scene.elements.length, first.scene.elements.length + 2); // node + bound label
  assert.throws(() => buildDiagram(first.scene, { nodes: [{ id: 'y', label: 'Y' }], mode: 'create' }, preset, NOW), /already has elements/);
  const created = buildDiagram(emptyScene(), { nodes: [{ id: 'y', label: 'Y' }], mode: 'create' }, preset, NOW);
  assert.equal(created.nodeIds[0], 'y');
  const replaced = buildDiagram(first.scene, { nodes: [{ id: 'only', label: 'Only' }] }, preset, NOW);
  assert.equal(replaced.scene.elements.some((e) => e.id === 'web'), false);
});

test('diagram: validation errors and warnings are compact and safe', () => {
  assert.equal(buildDiagram(emptyScene(), { nodes: [{ label: 'x', shape: 'star' as any }] }, preset, NOW).warnings.length, 1);
  assert.throws(() => buildDiagram(emptyScene(), { nodes: [{ label: 42 as any }] }, preset, NOW), ToolError);
  assert.throws(() => buildDiagram(emptyScene(), { nodes: [{ label: 'x', id: 'bad id' }] }, preset, NOW), ToolError);
  assert.throws(() => buildDiagram(emptyScene(), { nodes: [{ id: 'a', label: 'A' }], edges: [{ from: 'a', to: 'missing' }] }, preset, NOW), /unknown node/);
  assert.throws(() => buildDiagram(emptyScene(), { nodes: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] }, preset, NOW), /Duplicate/);
  const warn = buildDiagram(
    emptyScene(),
    { nodes: [{ label: 'A', shape: 'star' as any, tone: 'nope' }, { label: 'B', shape: 'box' }] },
    preset,
    NOW,
  );
  assert.ok(warn.warnings.some((w) => w.startsWith('shape:star')));
  assert.ok(warn.warnings.some((w) => w.startsWith('tone:nope')));
  assert.throws(
    () => buildDiagram(emptyScene(), { nodes: [{ label: 'A', style: { bogus: 1 } as any }] }, preset, NOW),
    /not a style property/,
  );
  assert.throws(
    () => buildDiagram(emptyScene(), { nodes: [{ label: 'A', style: { strokeWidth: 99 } }] }, preset, NOW),
    /strokeWidth/,
  );
});

test('diagram: self-loop arrows and text/frame nodes', () => {
  const res = buildDiagram(
    emptyScene(),
    {
      nodes: [
        { id: 't', label: 'Just text', shape: 'text', tone: 'muted' },
        { id: 'f', label: 'Frame One', shape: 'frame' },
        { id: 'a', label: 'A' },
      ],
      edges: [{ from: 'a', to: 'a', label: 'retry' }],
    },
    preset,
    NOW,
  );
  const arrow = res.scene.elements.find((e) => e.id === 'e1')!;
  assert.ok(arrow.points!.length > 2);
  assert.equal(arrow.startBinding!.elementId, 'a');
  const text = res.scene.elements.find((e) => e.id === 't')!;
  assert.equal(text.type, 'text');
  assert.equal(text.containerId, null);
  const frame = res.scene.elements.find((e) => e.id === 'f')!;
  assert.equal(frame.type, 'frame');
  assert.equal(frame.name, 'Frame One');
  assert.equal(summarizeScene(res.scene).nodeCount, 3);
});

test('scene codec: preserves unknown props, customData, groups, roundness, fonts, bindings', () => {
  const { scene } = buildSample();
  const custom: ExcalScene = structuredClone(scene);
  const first = custom.elements[0]!;
  first.customData = { owner: 'team-a', nested: { deep: [1, 2, 3] } };
  (first as any).x2 = { future: 'field' };
  custom.appState.gridSize = 27;
  (custom.appState as any).viewModeEnabled = true;
  (custom as any).unknownTopLevel = { keep: true };
  const text = serializeExcalidrawFile(custom);
  const parsed = parseExcalidrawFile(text);
  assert.deepEqual(parsed.elements[0]!.customData, { owner: 'team-a', nested: { deep: [1, 2, 3] } });
  assert.deepEqual((parsed.elements[0] as any).x2, { future: 'field' });
  assert.equal(parsed.appState.gridSize, 27);
  assert.equal((parsed as any).unknownTopLevel.keep, true);
  assert.deepEqual(parsed.elements[0]!.groupIds, first.groupIds);
  assert.equal((parsed.elements[0] as any).boundElements[0].type, 'text');
  assert.equal(serializeExcalidrawFile(parsed), text);
  const tr = { ...custom, foo: 'bar', version: 2, type: 'excalidraw', files: {} };
  assert.ok(serializeExcalidrawFile(tr as ExcalScene).includes('"foo": "bar"'));
  assert.throws(() => parseExcalidrawFile('not json'), /Invalid JSON/);
  assert.throws(() => normalizeScene({ nope: true }), /elements/);
});

test('obsidian codec: compressed and plain round-trip, block ids, rename of long text ids', () => {
  const { scene } = buildSample();
  const withUnknown = structuredClone(scene);
  withUnknown.elements[0]!.customData = { keep: 'me' };
  (withUnknown.elements[0] as any).futureField = 7;
  const md = wrapSceneAsObsidianMd(withUnknown);
  assert.match(md, /^---\n\nexcalidraw-plugin: parsed\ntags: \[excalidraw\]\n\n---/);
  assert.ok(md.includes('# Excalidraw Data'));
  assert.ok(md.includes('## Text Elements'));
  assert.ok(md.includes('```compressed-json'));
  assert.ok(md.includes('Web Client ^'));
  assert.ok(md.includes('^title'));
  const parsed = parseObsidianExcalidrawMd(md);
  assert.equal(parsed.compressed, true);
  assert.deepEqual(parsed.scene.elements[0]!.customData, { keep: 'me' });
  assert.equal((parsed.scene.elements[0] as any).futureField, 7);
  assert.equal(parsed.scene.elements.length, scene.elements.length);

  const plain = wrapSceneAsObsidianMd(withUnknown, { compressed: false });
  assert.ok(plain.includes('```json'));
  assert.equal(parseObsidianExcalidrawMd(plain).compressed, false);
  assert.deepEqual(parseAnyScene(plain).scene.elements, parsed.scene.elements);
  assert.equal(parseAnyScene(md).format, 'obsidian');
  assert.equal(parseAnyScene(serializeExcalidrawFile(withUnknown)).format, 'excalidraw');

  // Long text ids get stable 8-char block ids with references rewired.
  const long: ExcalScene = structuredClone(scene);
  const titleEl = findTitle(long)!;
  const oldId = 'a-very-long-text-element-id';
  for (const el of long.elements) {
    if (el.id === titleEl.id) el.id = oldId;
    if (el.containerId === titleEl.id) el.containerId = oldId;
    for (const ref of el.boundElements ?? []) if (ref.id === titleEl.id) ref.id = oldId;
  }
  const mdLong = wrapSceneAsObsidianMd(long);
  const parsedLong = parseObsidianExcalidrawMd(mdLong).scene;
  const newTitle = parsedLong.elements.find((e) => e.type === 'text' && !e.containerId)!;
  assert.match(newTitle.id, /^[A-Za-z0-9-]{1,8}$/);
  assert.notEqual(newTitle.id, oldId);
  // Wrapping twice is stable.
  const mdLong2 = wrapSceneAsObsidianMd(parsedLong);
  assert.equal(parseObsidianExcalidrawMd(mdLong2).scene.elements.find((e) => e.id === newTitle.id)!.id, newTitle.id);
  assert.throws(() => parseObsidianExcalidrawMd('---\nexcalidraw-plugin: parsed\n---\n# Excalidraw Data\n## Drawing\n```compressed-json\n!!!\n```'), /decompress|invalid/i);
  assert.throws(() => parseAnyScene('hello'), /Unrecognized/);
});

test('patch: add/update/connect/remove/move/restyle with warnings and idempotency', () => {
  const { scene } = buildSample();
  const base = structuredClone(scene);
  const out = applyPatch(
    scene,
    {
      ops: [
        { op: 'add', id: 'cache', label: 'Cache', shape: 'round', tone: 'success', group: 'data' },
        { op: 'add', id: 'cache', label: 'Ignored duplicate' },
        { op: 'update', id: 'api', label: 'API v2' },
        { op: 'connect', from: 'api', to: 'cache', label: 'caches', kind: 'dashed' },
        { op: 'update', id: 'ghost', label: 'nope' },
        { op: 'move', id: 'cache', x: 2000, y: 100 },
        { op: 'restyle', ids: ['db'], tone: 'violet' },
      ],
    },
    preset,
    NOW + 100,
  );
  // Input scene untouched.
  assert.deepEqual(scene, base);
  assert.equal(out.changed, true);
  assert.equal(out.applied, 5);
  assert.ok(out.warnings.includes('exists:cache'));
  assert.ok(out.warnings.includes('no:ghost'));
  const byId = new Map(out.scene.elements.map((e) => [e.id, e]));
  assert.equal(byId.get('cache')!.x, 2000);
  assert.equal(byId.get('cache')!.y, 100);
  const apiLabel = byId.get(byId.get('api')!.boundElements![0]!.id)! as ExcalElement;
  assert.equal(apiLabel.originalText, 'API v2');
  assert.equal(byId.get('db')!.strokeColor, preset.tones.violet!.stroke);
  assert.equal(byId.get('db')!.backgroundColor, preset.tones.violet!.fill);
  const e6 = out.scene.elements.find((e) => e.type === 'arrow' && e.startBinding?.elementId === 'api' && e.endBinding?.elementId === 'cache')!;
  assert.ok(e6);
  assert.equal(e6.strokeStyle, 'dashed');
  assert.ok(e6.boundElements!.some((r) => byId.get(r.id)?.originalText === 'caches'));
  // Version bumped only on changed elements.
  assert.ok((byId.get('api')!.version ?? 0) > 1);
  assert.equal(byId.get("web")!.version, 1);

  // move reroutes bound arrows and drags bound label + groups.
  const moved = applyPatch(out.scene, { ops: [{ op: 'move', id: 'api', x: 100, y: 100 }] }, preset, NOW + 200);
  const arrows = moved.scene.elements.filter((e) => e.type === 'arrow' && (e.startBinding?.elementId === 'api' || e.endBinding?.elementId === 'api'));
  assert.ok(arrows.length >= 2);
  for (const a of arrows) {
    const aStart = [a.x, a.y] as [number, number];
    const last = a.points![a.points!.length - 1]!;
    const aEnd = [a.x + last[0], a.y + last[1]] as [number, number];
    const api = moved.scene.elements.find((e) => e.id === 'api')!;
    const near = (p: [number, number], r: ExcalElement) =>
      p[0] >= r.x - 6 && p[0] <= r.x + r.width + 6 && p[1] >= r.y - 6 && p[1] <= r.y + r.height + 6;
    if (a.startBinding!.elementId === 'api') assert.ok(near(aStart, api), 'arrow start at api');
    if (a.endBinding!.elementId === 'api') assert.ok(near(aEnd, api), 'arrow end at api');
  }
  const api2 = moved.scene.elements.find((e) => e.id === 'api')!;
  const apiLabel2 = moved.scene.elements.find((e) => e.id === api2.boundElements![0]!.id)!;
  assert.ok(apiLabel2.x >= api2.x && apiLabel2.x + apiLabel2.width <= api2.x + api2.width + 0.01);
});

test('patch: remove cascades bound labels and attached arrows; restyle all', () => {
  const { scene } = buildSample();
  const removedDec = applyPatch(scene, { ops: [{ op: 'remove', id: 'ok' }] }, preset, NOW);
  const ids = new Set(removedDec.scene.elements.map((e) => e.id));
  assert.equal(ids.has('ok'), false);
  assert.equal(ids.has('e2'), false);
  assert.equal(ids.has('e3'), false);
  assert.equal(ids.has('e4'), false);
  assert.ok(removedDec.removed.length >= 4);
  for (const el of removedDec.scene.elements) {
    for (const ref of el.boundElements ?? []) assert.ok(ids.has(ref.id), `dangling ref ${ref.id}`);
    if (el.containerId) assert.ok(ids.has(el.containerId));
  }
  const all = applyPatch(scene, { ops: [{ op: 'restyle', ids: 'all', tone: 'danger' }] }, preset, NOW);
  const containers = all.scene.elements.filter((e) => ['rectangle', 'ellipse', 'diamond'].includes(e.type));
  assert.ok(containers.length > 0);
  for (const c of containers) {
    assert.equal(c.strokeColor, preset.tones.danger!.stroke);
    // Title/standalone text restyled too; bound labels get tone.text.
    const label = all.scene.elements.find((e) => e.containerId === c.id && e.type === 'text');
    if (label) assert.equal(label.strokeColor, preset.tones.danger!.text);
  }
  assert.throws(() => applyPatch(scene, { ops: [{ op: 'bogus' } as any] }, preset, NOW), ToolError);
  const warn = applyPatch(scene, { ops: [{ op: 'move', id: 'nope', x: 1, y: 2 }, { op: 'remove', id: 'nope2' }] }, preset, NOW);
  assert.equal(warn.changed, false);
  assert.deepEqual(warn.warnings, ['no:nope', 'no:nope2']);
});

test('patch: unknown props and customData survive edits; label-only update targets label', () => {
  const { scene } = buildSample();
  const first = scene.elements.find((e) => e.id === 'web')!;
  first.customData = { owner: 'x' };
  (first as any).future = [1, 2];
  const label = scene.elements.find((e) => e.id === first.boundElements![0]!.id)!;
  (label as any).extra = 'kept';
  const out = applyPatch(
    scene,
    {
      ops: [
        { op: 'update', id: label.id, label: 'Renamed via label id' },
        { op: 'restyle', id: 'web', style: { strokeWidth: 4 } },
      ],
    },
    preset,
    NOW + 1,
  );
  const web = out.scene.elements.find((e) => e.id === 'web')!;
  assert.deepEqual(web.customData, { owner: 'x' });
  assert.deepEqual((web as any).future, [1, 2]);
  assert.equal(web.strokeWidth, 4);
  const lbl = out.scene.elements.find((e) => e.id === label.id)!;
  assert.equal(lbl.originalText, 'Renamed via label id');
  assert.equal((lbl as any).extra, 'kept');
  // Clearing a label removes the bound text and its reference.
  const cleared = applyPatch(out.scene, { ops: [{ op: 'update', id: 'web', label: '' }] }, preset, NOW + 2);
  assert.equal(cleared.scene.elements.some((e) => e.id === label.id), false);
  assert.equal(cleared.scene.elements.find((e) => e.id === 'web')!.boundElements!.some((r) => r.id === label.id), false);
});

test('summary: detail modes and list caps', () => {
  const { scene } = buildSample();
  const summary = summarizeScene(scene);
  assert.equal(summary.title, 'Sample Architecture');
  assert.equal(summary.nodeCount, 5);
  assert.equal(summary.edgeCount, 5);
  assert.ok(summary.nodes!.length === 5);
  const capped = summarizeScene(scene, 'summary', 2);
  assert.equal(capped.nodes!.length, 2);
  assert.equal(capped.edges!.length, 2);
  assert.deepEqual(capped.more, { nodes: 3, edges: 3 });
  const ids = summarizeScene(scene, 'ids', 4);
  assert.equal(ids.ids!.length, 4);
  assert.equal(ids.nodes, undefined);
  const full = summarizeScene(scene, 'full');
  assert.equal(full.nodes, undefined);
  assert.equal(full.nodeCount, 5);
  const label = elementLabel(scene.elements.find((e) => e.id === 'web')!, new Map(scene.elements.map((e) => [e.id, e])));
  assert.equal(label, 'Web Client');
  // Summary stays compact even for a 200-node graph.
  const big = buildDiagram(
    emptyScene(),
    { nodes: Array.from({ length: 200 }, (_, i) => ({ id: `n${i}`, label: `Node number ${i}` })) },
    preset,
    NOW,
  );
  const bigSummary = summarizeScene(big.scene);
  assert.equal(bigSummary.nodeCount, 200);
  assert.equal(bigSummary.nodes!.length, 30);
  assert.ok(JSON.stringify(bigSummary).length < 4096);
});

test('quangliz preset: yctimlin card fills with black ink strokes/text and black sketchy edges', () => {
  const q = registry.resolve('quangliz');
  const expected: Record<string, { fill: string; stroke: string; text: string }> = {
    neutral: { fill: '#ffffff', stroke: '#1e1e1e', text: '#1e1e1e' },
    primary: { fill: '#2563eb', stroke: '#1e1e1e', text: '#1e1e1e' },
    accent: { fill: '#7c3aed', stroke: '#1e1e1e', text: '#1e1e1e' },
    warn: { fill: '#d97706', stroke: '#1e1e1e', text: '#1e1e1e' },
    pink: { fill: '#db2777', stroke: '#1e1e1e', text: '#1e1e1e' },
    success: { fill: '#16a34a', stroke: '#1e1e1e', text: '#1e1e1e' },
    info: { fill: '#0284c7', stroke: '#1e1e1e', text: '#1e1e1e' },
    danger: { fill: '#dc2626', stroke: '#1e1e1e', text: '#1e1e1e' },
    muted: { fill: '#64748b', stroke: '#1e1e1e', text: '#1e1e1e' },
    lime: { fill: '#65a30d', stroke: '#1e1e1e', text: '#1e1e1e' },
    violet: { fill: '#9333ea', stroke: '#1e1e1e', text: '#1e1e1e' },
    panel: { fill: '#3b82f6', stroke: '#1e1e1e', text: '#1e1e1e' },
  };
  assert.equal(Object.keys(q.tones).length, Object.keys(expected).length);
  for (const [tone, exp] of Object.entries(expected)) {
    assert.equal(q.tones[tone]?.fill, exp.fill, `tone ${tone} fill`);
    assert.equal(q.tones[tone]?.stroke, exp.stroke, `tone ${tone} stroke`);
    assert.equal(q.tones[tone]?.text, exp.text, `tone ${tone} text`);
    // Toned connectors stay black ink rather than inheriting the card fill color.
    assert.equal(q.tones[tone]?.edge, '#1e1e1e', `tone ${tone} edge`);
  }
  // Edges/arrows themselves remain sketchy black ink.
  assert.equal(q.shape.roughness, 1);
  assert.equal(q.edge.strokeColor, '#1e1e1e');
  assert.equal(q.edge.roughness, 1);
  assert.equal(q.shape.shapes?.panel?.roughness, 0);
  // Arrow label backgrounds are opt-in; the built-in presets leave them transparent.
  assert.equal(q.edge.label.background, undefined);
  for (const name of ['default', 'dark', 'print']) {
    const p = registry.resolve(name);
    assert.equal(p.edge.label.background, undefined);
    assert.ok(p.tones.neutral);
  }
  // Other built-in presets keep their original tone definitions.
  assert.equal(registry.resolve('default').tones.primary.stroke, '#1f5fd6');
  assert.equal(registry.resolve('dark').tones.primary.stroke, '#4dabf7');
  assert.equal(registry.resolve('print').tones.primary.stroke, '#1f3a5f');

  // Built-in quangliz tones map onto card fills only; strokes, label text and edges stay black.
  const nodes = Object.keys(expected).map((tone) => ({ id: `n-${tone}`, label: `Node ${tone}`, tone }));
  const res = buildDiagram(
    emptyScene(),
    {
      nodes,
      edges: [{ from: 'n-primary', to: 'n-danger', tone: 'danger', label: 'rw' }],
    },
    q,
    NOW,
  );
  for (const [tone, exp] of Object.entries(expected)) {
    const el = res.scene.elements.find((e) => e.id === `n-${tone}`)!;
    assert.equal(el.backgroundColor, exp.fill, `${tone} node fill`);
    assert.equal(el.strokeColor, exp.stroke, `${tone} node stroke`);
    assert.equal(el.strokeColor, '#1e1e1e', `${tone} node black ink stroke`);
    const bound = res.scene.elements.find((e) => e.type === 'text' && e.containerId === `n-${tone}`)!;
    assert.equal(bound.strokeColor, exp.text, `${tone} label text`);
    assert.equal(bound.strokeColor, '#1e1e1e', `${tone} label black ink`);
  }
  const arrow = res.scene.elements.find((e) => e.id === res.edgeIds[0])!;
  assert.equal(arrow.strokeColor, '#1e1e1e', 'toned arrow stays black ink');
  assert.equal(arrow.roughness, 1);
});

test('diagram: panel is a pinned rounded filled rectangle; frame stays an outline', () => {
  const q = registry.resolve('quangliz');
  const res = buildDiagram(
    emptyScene('#ffffff'),
    {
      nodes: [
        {
          id: 'hostzone',
          label: 'Host PC',
          shape: 'panel',
          x: 20,
          y: 120,
          w: 1360,
          h: 700,
          style: { backgroundColor: '#eff6ff', strokeColor: '#3b82f6', strokeStyle: 'solid', strokeWidth: 2, roughness: 0, fontSize: 18 },
        },
        { id: 'panel2', label: 'Tone panel', shape: 'panel', tone: 'panel', x: 1500, y: 120, w: 200, h: 80 },
        { id: 'k', label: 'Frame One', shape: 'frame', style: { backgroundColor: '#ff0000', roundness: { type: 3 } } },
      ],
      edges: [],
    },
    q,
    NOW,
  );
  const panel = res.scene.elements.find((e) => e.id === 'hostzone')!;
  assert.equal(panel.type, 'rectangle');
  assert.deepEqual([panel.x, panel.y, panel.width, panel.height], [20, 120, 1360, 700]);
  assert.deepEqual(panel.roundness, { type: 3 });
  assert.equal(panel.backgroundColor, '#eff6ff');
  assert.equal(panel.strokeColor, '#3b82f6');
  assert.equal(panel.roughness, 0);
  assert.equal(panel.fillStyle, 'solid');
  const label = res.scene.elements.find((e) => e.type === 'text' && e.containerId === 'hostzone')!;
  assert.equal(label.text, 'Host PC');
  assert.equal(label.backgroundColor, 'transparent');
  // Panel tone works without a style override: blue panel fill with black border and label.
  const panel2 = res.scene.elements.find((e) => e.id === 'panel2')!;
  assert.equal(panel2.type, 'rectangle');
  assert.deepEqual(panel2.roundness, { type: 3 });
  assert.equal(panel2.backgroundColor, '#3b82f6');
  assert.equal(panel2.strokeColor, '#1e1e1e');
  const panel2Label = res.scene.elements.find((e) => e.type === 'text' && e.containerId === 'panel2')!;
  assert.equal(panel2Label.strokeColor, '#1e1e1e');
  // Frames cannot be filled or rounded; warn and keep a clean outline.
  const frame = res.scene.elements.find((e) => e.id === 'k')!;
  assert.equal(frame.type, 'frame');
  assert.equal(frame.name, 'Frame One');
  assert.equal(frame.roundness, null);
  assert.equal(frame.backgroundColor, 'transparent');
  assert.ok(res.warnings.includes('frame:outline-only-use-panel'), res.warnings.join(','));

  // Patch add/update can create and convert nodes to panel too.
  const patched = applyPatch(
    res.scene,
    {
      ops: [
        { op: 'add', id: 'p3', label: 'Added panel', shape: 'panel', x: 0, y: 900, w: 300, h: 120, style: { backgroundColor: '#fce7f3', textAlign: 'left', verticalAlign: 'top' } },
      ],
    },
    q,
    NOW + 1,
  );
  const p3 = patched.scene.elements.find((e) => e.id === 'p3')!;
  assert.equal(p3.type, 'rectangle');
  assert.deepEqual(p3.roundness, { type: 3 });
  assert.equal(p3.backgroundColor, '#fce7f3');
  assert.equal(p3.roughness, 0);
});

test('arrow labels: transparent background by default, explicit background preserved', () => {
  for (const name of ['default', 'quangliz', 'print', 'dark']) {
    const p = registry.resolve(name);
    const res = buildDiagram(
      emptyScene('#ffffff'),
      { nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], edges: [{ from: 'a', to: 'b', label: 'rw' }] },
      p,
      NOW,
    );
    const label = res.scene.elements.find((e) => e.type === 'text' && e.containerId === res.edgeIds[0])!;
    assert.ok(label, `${name}: edge label present`);
    assert.equal(label.backgroundColor, 'transparent', `${name}: label background transparent`);
    assert.equal(label.strokeColor, p.tones[p.defaultTone]!.text, `${name}: label keeps the preset ink color`);
  }

  const local = new PresetRegistry();
  const base = JSON.parse(JSON.stringify(local.resolve('default')));
  base.name = 'labelbox';
  base.edge.label.background = '#fff7cc';
  local.register(base, 'test');
  const p = local.resolve('labelbox');
  const res = buildDiagram(
    emptyScene('#ffffff'),
    { nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], edges: [{ from: 'a', to: 'b', label: 'ro feed' }] },
    p,
    NOW,
  );
  const label = res.scene.elements.find((e) => e.type === 'text' && e.containerId === res.edgeIds[0])!;
  assert.equal(label.backgroundColor, '#fff7cc');

  // The same preset background flows through patch when adding a label to a bare arrow.
  const bare = buildDiagram(
    emptyScene('#ffffff'),
    { nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], edges: [{ from: 'a', to: 'b' }] },
    p,
    NOW,
  ).scene;
  const patched = applyPatch(bare, { ops: [{ op: 'update', id: 'e1', label: 'ro feed' }] }, p, NOW + 1);
  const added = patched.scene.elements.find((e) => e.type === 'text' && e.containerId === 'e1')!;
  assert.equal(added.backgroundColor, '#fff7cc');
  assert.equal(added.text, 'ro feed');

  // Invalid preset label background is rejected during validation.
  const bad = JSON.parse(JSON.stringify(base));
  bad.name = 'badlabel';
  bad.edge.label.background = 'not a color!';
  assert.throws(() => local.register(bad, 'bad.json'), /background/);
});
