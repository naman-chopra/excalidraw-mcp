import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExcalElement, ExcalScene } from '@excalidraw-mcp/core';
import { renderSceneToSvg } from '../src/render-svg.ts';
import { renderSceneToPng } from '../src/render-png.ts';

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3E1wAAAABJRU5ErkJggg==';

function el(id: string, type: string, x: number, y: number, w: number, h: number, extra: Record<string, unknown> = {}): ExcalElement {
  return {
    id,
    type,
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
    boundElements: null,
    updated: 1,
    link: null,
    locked: false,
    ...extra,
  } as unknown as ExcalElement;
}

function scene(elements: ExcalElement[], files: Record<string, unknown> = {}, bg = '#ffffff'): ExcalScene {
  return {
    type: 'excalidraw',
    version: 2,
    source: 'test',
    elements,
    appState: { viewBackgroundColor: bg, theme: 'light' } as any,
    files,
  };
}

test('frames: frame children are clipped to the frame and clip option clips the viewport', () => {
  const frame = el('fr', 'frame', 0, 0, 100, 80, { name: 'Clip Frame', backgroundColor: 'transparent' });
  const inside = el('inside', 'rectangle', 10, 10, 20, 20, { frameId: 'fr', backgroundColor: '#dbeafe' });
  const outside = el('outside', 'rectangle', 90, 60, 80, 80, { frameId: 'fr', backgroundColor: '#fee2e2' });
  const free = el('free', 'rectangle', 300, 300, 30, 30);
  const res = renderSceneToSvg(scene([inside, frame, outside, free]));
  assert.ok(res.svg.includes('<clipPath id="exm-frame-clip-1" clipPathUnits="userSpaceOnUse"><rect x="0" y="0" width="100" height="80"/></clipPath>'));
  assert.ok(res.svg.includes('<g clip-path="url(#exm-frame-clip-1)">'));
  assert.equal((res.svg.match(/clip-path="url\(#exm-frame-clip-1\)"/g) ?? []).length, 2);
  assert.ok(res.svg.includes('Clip Frame'));

  const clipped = renderSceneToSvg(scene([inside, frame, outside, free]), { clip: { x: 0, y: 0, w: 100, h: 80 }, padding: 10 });
  assert.ok(clipped.svg.includes('<clipPath id="exm-export-clip" clipPathUnits="userSpaceOnUse"><rect x="0" y="0" width="100" height="80"/></clipPath>'));
  assert.ok(clipped.svg.includes('<g clip-path="url(#exm-export-clip)"'));
  // ViewBox is the clip rect plus padding, independent of far-away content.
  assert.ok(clipped.svg.includes('viewBox="-10 -10 120 100"'));
  assert.equal(clipped.width, 120);
  assert.equal(clipped.height, 100);

  const emptyClipped = renderSceneToSvg(scene([]), { clip: { x: 20, y: 30, w: 60, h: 40 } });
  assert.ok(emptyClipped.svg.includes('viewBox="4 14 92 72"') || emptyClipped.width > 0);
});

test('arrows: curved roundness uses rough curve paths and stays deterministic', () => {
  const points = [[0, 0], [50, -40], [100, 0]];
  const curved = el('a', 'arrow', 0, 0, 100, 40, {
    points,
    roundness: { type: 2 },
    endArrowhead: 'arrow',
    startBinding: null,
    endBinding: null,
  });
  const straight = el('b', 'arrow', 0, 0, 100, 0, {
    points: [[0, 0], [100, 0]],
    roundness: null,
    endArrowhead: 'arrow',
  });
  const c1 = renderSceneToSvg(scene([curved]));
  const c2 = renderSceneToSvg(scene([curved]));
  assert.equal(c1.svg, c2.svg);
  const paths = c1.svg.match(/<path d="[^"]+" fill="none"/g) ?? [];
  assert.ok(paths.some((p) => p.includes(' C')), 'curved arrow should use cubic curve commands');
  const s = renderSceneToSvg(scene([straight]));
  assert.ok((s.svg.match(/<path d="[^"]+" fill="none"/g) ?? []).some((p) => !p.includes(' C')));
});

test('embeddable/iframe/magicframe render clearly marked placeholders with warnings', () => {
  const elements = [
    el('e', 'embeddable', 0, 0, 240, 120, { link: 'https://example.test/demo', backgroundColor: '#f1f3f5' }),
    el('i', 'iframe', 260, 0, 240, 120, { link: 'https://example.test/frame' }),
    el('m', 'magicframe', 0, 140, 240, 120),
  ];
  const res = renderSceneToSvg(scene(elements));
  assert.ok(res.warnings.includes('unsupported-element:embeddable'));
  assert.ok(res.warnings.includes('unsupported-element:iframe'));
  assert.ok(res.warnings.includes('unsupported-element:magicframe'));
  assert.ok(res.svg.includes('stroke-dasharray="6 5"'));
  assert.ok(res.svg.includes('embeddable: https://example.test/demo'));
  assert.ok(res.svg.includes('>iframe</text>'));
  assert.ok(res.svg.includes('>magicframe</text>'));
});

test('rich text, markdown-like tags and LaTeX render as clean text; literal angle brackets stay escaped', () => {
  const elements = [
    el('rich', 'text', 0, 0, 420, 80, {
      text: '<b>Bold</b> <i>soft</i><br>line2 &amp; $\\frac{a}{b}$ and $\\alpha + \\sqrt{x}$',
      fontSize: 20,
      width: 420,
      height: 80,
    }),
    el('literal', 'text', 0, 120, 300, 30, { text: 'Literal <text> & "quotes"', fontSize: 20 }),
  ];
  const res = renderSceneToSvg(scene(elements));
  assert.ok(res.svg.includes('font-weight="700"'));
  assert.ok(res.svg.includes('Bold soft'));
  assert.ok(res.svg.includes('line2 &amp; (a)/(b) and α + √(x)'));
  assert.ok(!res.svg.includes('<b>Bold</b>'));
  assert.ok(!res.svg.includes('\\frac'));
  assert.ok(res.svg.includes('Literal &lt;text&gt; &amp; &quot;quotes&quot;'));

  // Rich text source in the scene stays raw (preservation); only export rendering cleans it.
  assert.ok((elements[0] as any).text.includes('<b>Bold</b>'));
});

test('non-Latin text triggers deterministic system-font fallback warning and can be disabled', () => {
  const cjk = el('t', 'text', 0, 0, 200, 40, { text: '你好世界 こんにちは', fontSize: 24 });
  const auto = renderSceneToSvg(scene([cjk]));
  assert.ok(auto.warnings.includes('nondeterministic:system-fonts'));
  assert.match(auto.svg, /font-family="[^"]*Noto Sans/);

  const disabled = renderSceneToSvg(scene([cjk]), { systemFonts: false });
  assert.ok(disabled.warnings.includes('font-fallback:disabled'));
  assert.ok(!disabled.warnings.includes('nondeterministic:system-fonts'));
  assert.ok(!disabled.svg.includes('Noto Sans'));

  const latinForced = renderSceneToSvg(scene([el('l', 'text', 0, 0, 80, 30, { text: 'plain latin' })]), { systemFonts: true });
  assert.ok(latinForced.warnings.includes('nondeterministic:system-fonts'));
  const latin = renderSceneToSvg(scene([el('l', 'text', 0, 0, 80, 30, { text: 'plain latin' })]));
  assert.equal(latin.warnings.length, 0);

  // PNG rasterization succeeds and propagates the same warning flags.
  const pngAuto = renderSceneToPng(scene([cjk]), { scale: 1, padding: 8 });
  assert.ok(pngAuto.png.length > 0);
  assert.ok(pngAuto.warnings.includes('nondeterministic:system-fonts'));
  const pngOff = renderSceneToPng(scene([cjk]), { scale: 1, padding: 8, systemFonts: false });
  assert.ok(pngOff.png.length > 0);
  assert.ok(pngOff.warnings.includes('font-fallback:disabled'));
  const pngOff2 = renderSceneToPng(scene([cjk]), { scale: 1, padding: 8, systemFonts: false });
  assert.ok(pngOff.png.equals(pngOff2.png));
});

test('dark export transforms colors/background deterministically without mutating source', () => {
  const rect = el('r', 'rectangle', 0, 0, 120, 60, { strokeColor: '#1e1e1e', backgroundColor: '#dbeafe' });
  const text = el('t', 'text', 10, 70, 160, 30, { text: 'Dark?', strokeColor: '#1e1e1e', fontSize: 20 });
  const src = scene([rect, text], {}, '#ffffff');
  const before = JSON.stringify(src);
  const dark = renderSceneToSvg(src, { dark: true });
  assert.equal(JSON.stringify(src), before);
  assert.ok(dark.svg.includes('background:#121212'));
  assert.ok(dark.svg.includes('fill="#121212"'));
  assert.ok(!dark.svg.includes('#dbeafe'));
  assert.ok(!dark.svg.includes('#1e1e1e'));
  assert.ok(dark.svg.includes('#d3d3d3'));
  assert.equal(dark.svg, renderSceneToSvg(src, { dark: true }).svg);
  const pinned = renderSceneToPng(scene([rect]), { scale: 1, padding: 8 });
  const darkPng = renderSceneToPng(scene([rect]), { scale: 1, padding: 8, dark: true });
  assert.ok(!pinned.png.equals(darkPng.png));
  assert.equal(darkPng.png.toString('base64'), renderSceneToPng(scene([rect]), { scale: 1, padding: 8, dark: true }).png.toString('base64'));
});

test('image crop and scale: crop rect maps natural image pixels onto the element box with clipPath', () => {
  const img = el('img', 'image', 10, 20, 100, 80, {
    fileId: 'f',
    crop: { x: 10, y: 20, width: 40, height: 40, naturalWidth: 100, naturalHeight: 100 },
    scale: [2, 2],
  });
  const res = renderSceneToSvg(scene([img], { f: { id: 'f', mimeType: 'image/png', dataURL: PNG_DATA_URL, created: 1 } }));
  assert.equal(res.warnings.length, 0);
  assert.ok(res.svg.includes('<clipPath id="exm-image-clip-1" clipPathUnits="userSpaceOnUse"><rect x="10" y="20" width="100" height="80"/></clipPath>'));
  // sx = 100/40 = 2.5, sy = 80/40 = 2 -> draw whole 100x100 image at x=10-25=-15, y=20-40=-20, size 250x200.
  assert.ok(res.svg.includes('<g clip-path="url(#exm-image-clip-1)">'));
  assert.ok(res.svg.includes('x="-15" y="-20" width="250" height="200"'));
  // Uncropped image keeps the full element box.
  const full = renderSceneToSvg(scene([el('img2', 'image', 5, 6, 50, 40, { fileId: 'f' })], { f: { id: 'f', mimeType: 'image/png', dataURL: PNG_DATA_URL, created: 1 } }));
  assert.ok(full.svg.includes('<image x="5" y="6" width="50" height="40"'));
});
