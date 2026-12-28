// Export worker unit tests: pure scene->SVG renderer and SVG->PNG rasterizer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PresetRegistry,
  buildDiagram,
  emptyScene,
  type ExcalElement,
  type ExcalScene,
} from '@excalidraw-mcp/core';
import { renderSceneToSvg } from '../src/render-svg.ts';
import { renderSceneToPng } from '../src/render-png.ts';

const registry = new PresetRegistry();

function diagramScene(presetName = 'default', extraElements: ExcalElement[] = []): ExcalScene {
  const preset = registry.resolve(presetName);
  const res = buildDiagram(
    emptyScene('#ffffff'),
    {
      title: 'Export Test',
      layout: 'LR',
      nodes: [
        { id: 'api', label: 'API Gateway', shape: 'round', tone: 'primary' },
        { id: 'svc', label: 'Service', shape: 'rectangle', tone: 'accent' },
        { id: 'db', label: 'Database', shape: 'ellipse', tone: 'success' },
        { id: 'dec', label: 'Decide?', shape: 'diamond', tone: 'warn' },
      ],
      edges: [
        { from: 'api', to: 'svc', label: 'HTTPS' },
        { from: 'svc', to: 'db', kind: 'dashed' },
        { from: 'svc', to: 'dec', kind: 'dotted' },
      ],
    },
    preset,
    1_700_000_000_000,
  );
  if (extraElements.length) res.scene.elements.push(...extraElements);
  return res.scene;
}

function styleElement(type: string, id: string, extra: Record<string, unknown> = {}): ExcalElement {
  return {
    id,
    type,
    x: 600,
    y: 40,
    width: 160,
    height: 90,
    angle: 0,
    strokeColor: '#1971c2',
    backgroundColor: '#a5d8ff',
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: 'solid',
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: 424242,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    boundElements: [],
    updated: 1,
    link: null,
    locked: false,
    ...extra,
  } as unknown as ExcalElement;
}

test('SVG: valid, deterministic, self-contained, embeds bundled fonts on demand', () => {
  const scene = diagramScene();
  const res = renderSceneToSvg(scene);
  assert.ok(res.svg.startsWith('<svg '));
  assert.ok(res.svg.trimEnd().endsWith('</svg>'));
  assert.ok(res.svg.includes('xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(res.svg.includes(`width="${res.width}"`) && res.svg.includes(`height="${res.height}"`));
  assert.ok(res.width > 300 && res.height > 100);
  assert.deepEqual(res.warnings, []);
  // Deterministic across calls and not mutating the scene.
  const before = JSON.stringify(scene);
  const res2 = renderSceneToSvg(scene);
  assert.equal(res2.svg, res.svg);
  assert.equal(JSON.stringify(scene), before);
  // Text content is present.
  for (const label of ['Export Test', 'API Gateway', 'Service', 'Database', 'Decide', 'HTTPS']) {
    assert.ok(res.svg.includes(label), `missing label ${label}`);
  }
  // Embedded fonts.
  assert.ok(res.svg.includes('@font-face'));
  assert.ok(res.svg.includes('data:font/ttf;base64,'));
  for (const family of ['Excalifont', 'Virgil', 'Liberation Sans', 'Cascadia Code']) {
    assert.ok(res.svg.includes(`font-family:'${family}'`), `missing embedded font ${family}`);
  }
  // No scripts, handlers or remote references.
  assert.ok(!/<script/i.test(res.svg));
  assert.ok(!/\son\w+=/i.test(res.svg));
  assert.ok(!/https?:\/\/(?!www\.w3\.org)/i.test(res.svg));
  // Embedded fonts can be disabled for compact output.
  const plain = renderSceneToSvg(scene, { embedFonts: false });
  assert.ok(!plain.svg.includes('@font-face'));
  assert.ok(!plain.svg.includes('base64'));
  assert.ok(plain.svg.length < res.svg.length / 2);
  assert.equal(plain.width, res.width);
  // Background override and padding.
  const custom = renderSceneToSvg(scene, { background: '#101418', padding: 8, embedFonts: false });
  assert.ok(custom.svg.includes('background:#101418'));
  assert.ok(custom.width < plain.width && custom.height < plain.height);
});

test('SVG: shapes, strokes, fills, opacity, arrowheads, labels, frames, freedraw and images', () => {
  const imageFile = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const extra: ExcalElement[] = [
    styleElement('rectangle', 'rect-solid', { fillStyle: 'solid', strokeStyle: 'dashed' }),
    styleElement('rectangle', 'rect-hachure', { fillStyle: 'hachure', backgroundColor: '#ffc9c9', x: 800 }),
    styleElement('ellipse', 'ellipse-cross', { fillStyle: 'cross-hatch', strokeStyle: 'dotted', x: 1000 }),
    styleElement('diamond', 'diamond-zigzag', { fillStyle: 'zigzag', backgroundColor: 'transparent', x: 1200 }),
    styleElement('rectangle', 'rect-transparent', { fillStyle: 'solid', backgroundColor: 'transparent', opacity: 40, x: 1400 }),
    styleElement('line', 'line-1', { points: [[0, 0], [80, 40], [160, 0]], width: 160, height: 40, x: 600, y: 200 }),
    styleElement('arrow', 'arrow-1', {
      points: [[0, 0], [200, 0]],
      width: 200,
      height: 0,
      x: 600,
      y: 320,
      startArrowhead: 'dot',
      endArrowhead: 'triangle',
      strokeStyle: 'dashed',
    }),
    styleElement('arrow', 'arrow-outline', {
      points: [[0, 0], [0, 120]],
      width: 0,
      height: 120,
      x: 900,
      y: 320,
      startArrowhead: 'diamond_outline',
      endArrowhead: 'bar',
    }),
    styleElement('freedraw', 'free-1', {
      points: [[0, 0], [10, 8], [20, 3], [30, 14], [40, 5]],
      width: 40,
      height: 14,
      x: 1000,
      y: 320,
      strokeWidth: 3,
    }),
    styleElement('text', 'text-1', {
      text: 'Standalone <text> & "quotes"',
      originalText: 'Standalone <text> & "quotes"',
      rawText: 'Standalone <text> & "quotes"',
      fontSize: 22,
      fontFamily: 1,
      textAlign: 'left',
      verticalAlign: 'top',
      width: 260,
      height: 30,
      x: 1100,
      y: 480,
      containerId: null,
    }),
    styleElement('frame', 'frame-1', {
      x: 580,
      y: 280,
      width: 320,
      height: 200,
      name: 'Group Frame',
      backgroundColor: 'transparent',
    }),
    styleElement('image', 'img-1', {
      x: 1400,
      y: 500,
      width: 64,
      height: 64,
      fileId: 'file-1',
      status: 'saved',
      scale: [1, 1],
      crop: null,
    }),
    styleElement('image', 'img-missing', { x: 1500, y: 500, width: 32, height: 32, fileId: 'nope' }),
    styleElement('magicframe', 'mystery', { x: 1600, y: 600 }),
    { ...styleElement('embeddable', 'unsupported-one', { x: 1700, y: 600 }), type: 'totally-unknown' } as unknown as ExcalElement,
  ];
  const scene = diagramScene('default', extra);
  scene.files = {
    'file-1': { id: 'file-1', mimeType: 'image/png', dataURL: imageFile, created: 1 },
  } as any;
  const res = renderSceneToSvg(scene, { embedFonts: false });
  const svg = res.svg;
  assert.ok(svg.includes('<svg '));
  assert.ok(svg.includes('Standalone &lt;text&gt; &amp; &quot;quotes&quot;'));
  assert.ok(svg.includes(imageFile), 'embedded image data URL should be included');
  // RoughJS path output (not plain <rect>/<ellipse> primitives for shapes).
  assert.ok((svg.match(/<path /g) ?? []).length > 10);
  // Stroke styles produce dash arrays.
  assert.ok(svg.includes('stroke-dasharray'));
  // Opacity is honored.
  assert.ok(/opacity="0\.4"/.test(svg) || svg.includes('opacity="40"'));
  // Arrowheads rendered as paths; frame name/label.
  assert.ok(svg.includes('Group Frame'));
  // Warnings for missing image and unsupported element type, no crash.
  assert.ok(res.warnings.includes('image-missing-file:img-missing'));
  assert.ok(res.warnings.includes('unsupported-element:totally-unknown'));
  // Embedding fonts adds all font data.
  const withFonts = renderSceneToSvg(scene);
  assert.ok(withFonts.svg.includes('@font-face'));
  assert.ok(withFonts.svg.length > svg.length);
});

test('SVG: uses preset colors and font families', () => {
  const dark = renderSceneToSvg(diagramScene('dark'), { embedFonts: false });
  assert.ok(dark.svg.includes('background:#121212') || dark.svg.includes('background:#1e1e1e') || /background:#[0-2][0-9a-f]{5}/.test(dark.svg));
  const print = renderSceneToSvg(diagramScene('print'), { embedFonts: false });
  assert.notEqual(print.svg, dark.svg);
  const quangliz = renderSceneToSvg(diagramScene('quangliz'), { embedFonts: false });
  assert.notEqual(quangliz.svg, print.svg);
  // Virgil (family 1) and Cascadia (family 8) families appear in the SVG text style.
  const custom = renderSceneToSvg(
    {
      ...emptyScene('#ffffff'),
      elements: [
        styleElement('text', 't-virgil', { text: 'Virgil text', originalText: 'Virgil text', rawText: 'Virgil text', fontSize: 20, fontFamily: 1, textAlign: 'left', verticalAlign: 'top', width: 120, height: 25, x: 0, y: 0 }),
        styleElement('text', 't-code', { text: 'const x = 1;', originalText: 'const x = 1;', rawText: 'const x = 1;', fontSize: 20, fontFamily: 8, textAlign: 'left', verticalAlign: 'top', width: 140, height: 25, x: 0, y: 40 }),
      ],
    },
    { embedFonts: false },
  );
  assert.ok(custom.svg.includes("font-family=\"Virgil\"") || custom.svg.includes('font-family="Virgil,'));
  assert.ok(custom.svg.includes('Cascadia Code'));
});

test('SVG: empty scene and dimension clamping keep valid output', () => {
  const empty = renderSceneToSvg(emptyScene('#ffffff'), { embedFonts: false });
  assert.equal(empty.width, 528); // 480 + 2*24 padding
  assert.equal(empty.height, 288);
  assert.deepEqual(empty.warnings, []);
  // Very large scene gets clamped to maxDimension preserving aspect ratio.
  const wide = renderSceneToSvg(
    {
      ...emptyScene('#ffffff'),
      elements: [styleElement('rectangle', 'wide', { x: 0, y: 0, width: 20_000, height: 1000, backgroundColor: 'transparent' })],
    },
    { embedFonts: false, maxDimension: 1000, padding: 0 },
  );
  assert.ok(wide.width <= 1000 && wide.height <= 1000);
  assert.ok(wide.width > wide.height * 10);
  // Transparent scene background falls back to white for the canvas rect.
  const transparent = renderSceneToSvg({ ...emptyScene('transparent'), appState: { ...emptyScene('#ffffff').appState, viewBackgroundColor: 'transparent' } }, { embedFonts: false });
  assert.ok(transparent.svg.includes('background:#ffffff'));
});

test('PNG: rasterizes with bundled fonts and deterministic bytes', () => {
  const scene = diagramScene();
  const res = renderSceneToPng(scene, { scale: 1, padding: 16 });
  assert.deepEqual([...res.png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(res.bytes, res.png.length);
  assert.ok(res.width > 100 && res.height > 50);
  assert.equal(res.width, Math.round(renderSceneToSvg(scene, { padding: 16 }).width * 1));
  assert.ok(res.warnings.length === 0);
  const again = renderSceneToPng(scene, { scale: 1, padding: 16 });
  assert.ok(again.png.equals(res.png), 'PNG output should be deterministic');
  // Scale doubles dimensions.
  const x2 = renderSceneToPng(scene, { scale: 2, padding: 16 });
  assert.ok(Math.abs(x2.width - res.width * 2) <= 2);
  assert.ok(x2.png.length > res.png.length);
  // Default scale is 2.
  const def = renderSceneToPng(scene, { padding: 16 });
  assert.ok(Math.abs(def.width - res.width * 2) <= 2);
});

test('PNG: scale clamping and pixel/memory limit warnings', () => {
  const scene = diagramScene();
  const clamped = renderSceneToPng(scene, { scale: 10, scaleMax: 3, padding: 8 });
  assert.ok(clamped.warnings.some((w) => w === 'scale-clamped:10->3'), clamped.warnings.join(','));
  const tiny = renderSceneToPng(scene, { scale: 2, maxPixels: 20_000, padding: 8 });
  assert.ok(tiny.warnings.some((w) => w.startsWith('scale-reduced-for-limits:')));
  assert.ok(tiny.width * tiny.height <= 20_000);
  // Bad scale falls back sensibly rather than throwing.
  const low = renderSceneToPng(scene, { scale: -5 });
  assert.ok(low.width > 0);
  // Missing fonts directory is tolerated (text may fall back to default metrics, but no crash).
  const noFonts = renderSceneToPng(scene, { scale: 1, fontsDir: '/nonexistent-fonts-dir' });
  assert.ok(noFonts.png.length > 1000);
});

test('SVG: arrow labels are plain text by default; explicit label background still renders', () => {
  const scene = diagramScene();
  const plain = renderSceneToSvg(scene, { embedFonts: false });
  // Only the canvas background is a <rect>; arrow labels get no white mask box.
  assert.equal((plain.svg.match(/<rect\b/g) ?? []).length, 1, 'only the canvas background rect');
  assert.ok(!/<rect[^>]*rx="2"/.test(plain.svg));
  const label = scene.elements.find((e) => e.type === 'text' && (e as any).containerId === 'e1') as ExcalElement;
  assert.ok(label, 'edge label exists');
  assert.equal(label.backgroundColor, 'transparent');

  // An explicit (non-transparent) label background is preserved and rendered.
  label.backgroundColor = '#fff7cc';
  const withBg = renderSceneToSvg(scene, { embedFonts: false });
  assert.equal((withBg.svg.match(/<rect\b/g) ?? []).length, 2);
  assert.ok(/<rect x="[^"]+" y="[^"]+" width="[^"]+" height="[^"]+" fill="#fff7cc" rx="2"\/>/.test(withBg.svg));
});

test('SVG: quangliz panel exports as a rounded, filled, solid container behind its content', () => {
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
          w: 600,
          h: 300,
          style: { backgroundColor: '#eff6ff', strokeColor: '#3b82f6', strokeStyle: 'solid', strokeWidth: 2, roughness: 0, fontSize: 18 },
        },
        { id: 'vision', label: 'Vision', tone: 'primary', x: 60, y: 200, w: 200, h: 80 },
      ],
      edges: [{ from: 'hostzone', to: 'vision', label: 'rw' }],
    },
    q,
    1_700_000_000_000,
  );
  const svg = renderSceneToSvg(res.scene, { embedFonts: false }).svg;
  assert.ok(svg.includes('fill="#eff6ff"'), 'panel fill rendered');
  assert.ok(svg.includes('stroke="#3b82f6"'), 'panel stroke rendered');
  assert.ok(svg.includes('fill="#dbeafe"'), 'vision tone fill rendered');
  // No label mask box in the exported panel/edge scene (only the canvas rect).
  assert.equal((svg.match(/<rect\b/g) ?? []).length, 1);
  const panelPaths = (svg.match(/<path /g) ?? []).length;
  assert.ok(panelPaths >= 3, `expected rough paths for panel+node+arrow, got ${panelPaths}`);
});
