// Export worker unit tests: pure scene->SVG renderer and SVG->PNG rasterizer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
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

function stripDefs(svg: string): string {
  return svg.replace(/<defs>[\s\S]*?<\/defs>/g, '');
}

/** Minimal 8-bit RGBA non-interlaced PNG decoder (resvg output), for pixel assertions. */
function decodePng(buf: Buffer): { width: number; height: number; rgba: Buffer } {
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      interlace = data[12]!;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  assert.equal(bitDepth, 8);
  assert.equal(colorType, 6, 'expected RGBA PNG from resvg');
  assert.equal(interlace, 0);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++]!;
    for (let x = 0; x < stride; x++) {
      const v = raw[rp++]!;
      const a = x >= bpp ? out[y * stride + x - bpp]! : 0;
      const b = y > 0 ? out[(y - 1) * stride + x]! : 0;
      const c = x >= bpp && y > 0 ? out[(y - 1) * stride + x - bpp]! : 0;
      let val: number;
      if (filter === 0) val = v;
      else if (filter === 1) val = (v + a) & 255;
      else if (filter === 2) val = (v + b) & 255;
      else if (filter === 3) val = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (v + pred) & 255;
      } else {
        throw new Error(`unsupported PNG filter ${filter}`);
      }
      out[y * stride + x] = val;
    }
  }
  return { width, height, rgba: out };
}

function manualScene(elements: ExcalElement[], background = '#dbeafe'): ExcalScene {
  return {
    type: 'excalidraw',
    version: 2,
    source: 'excalidraw-mcp-test',
    elements,
    appState: { viewBackgroundColor: background, gridSize: null },
    files: {},
  } as unknown as ExcalScene;
}

function labeledHorizontalScene(opts: { withLabel?: boolean; groups?: string[] } = {}): { scene: ExcalScene; arrow: ExcalElement; label: ExcalElement } {
  const withLabel = opts.withLabel !== false;
  const groups = opts.groups ?? [];
  const arrow = styleElement('arrow', 'arrow-1', {
    x: 0,
    y: 50,
    width: 200,
    height: 0,
    points: [
      [0, 0],
      [200, 0],
    ],
    strokeColor: '#111111',
    strokeWidth: 4,
    roughness: 0,
    strokeStyle: 'solid',
    roundness: null,
    startArrowhead: null,
    endArrowhead: 'arrow',
    elbowed: false,
    groupIds: groups,
    boundElements: withLabel ? [{ type: 'text', id: 'label-1' }] : [],
  });
  const label = styleElement('text', 'label-1', {
    x: 85,
    y: 38,
    width: 30,
    height: 24,
    text: 'rw',
    originalText: 'rw',
    rawText: 'rw',
    fontSize: 16,
    fontFamily: 5,
    textAlign: 'center',
    verticalAlign: 'middle',
    lineHeight: 1.25,
    strokeColor: '#111111',
    backgroundColor: 'transparent',
    roughness: 0,
    strokeWidth: 1,
    containerId: 'arrow-1',
    groupIds: groups,
    boundElements: null,
  });
  const elements = withLabel ? [arrow, label] : [arrow];
  return { scene: manualScene(elements), arrow, label };
}

function pixelSampler(svg: string, pngBuf: Buffer): { at: (sx: number, sy: number) => [number, number, number, number]; width: number; height: number } {
  const vb = /viewBox="([^"]+)"/.exec(svg)![1]!.trim().split(/\s+/).map(Number);
  assert.deepEqual(vb.length, 4);
  const img = decodePng(pngBuf);
  assert.equal(img.width, Math.round(vb[2]!));
  assert.equal(img.height, Math.round(vb[3]!));
  const at = (sx: number, sy: number): [number, number, number, number] => {
    const px = Math.round(sx - vb[0]!);
    const py = Math.round(sy - vb[1]!);
    assert.ok(px >= 0 && px < img.width && py >= 0 && py < img.height, `pixel (${px},${py}) out of ${img.width}x${img.height}`);
    const idx = (py * img.width + px) * 4;
    return [img.rgba[idx]!, img.rgba[idx + 1]!, img.rgba[idx + 2]!, img.rgba[idx + 3]!];
  };
  return { at, width: img.width, height: img.height };
}

const isDark = (px: [number, number, number, number]): boolean => px[0] < 100 && px[1] < 100 && px[2] < 100;
const isBgBlue = (px: [number, number, number, number]): boolean => Math.abs(px[0] - 219) <= 3 && Math.abs(px[1] - 234) <= 3 && Math.abs(px[2] - 254) <= 3 && px[3] === 255;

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
  // Visible output has only the canvas background rect; the mask definitions carve
  // the arrow gap without painting a visible box behind the transparent label.
  const plainVisible = stripDefs(plain.svg);
  assert.equal((plainVisible.match(/<rect\b/g) ?? []).length, 1, 'only the canvas background rect');
  assert.ok(!/<rect[^>]*rx="2"/.test(plainVisible));
  assert.ok(/<defs><mask id="exm-arrow-gap-1"/.test(plain.svg));
  const label = scene.elements.find((e) => e.type === 'text' && (e as any).containerId === 'e1') as ExcalElement;
  assert.ok(label, 'edge label exists');
  assert.equal(label.backgroundColor, 'transparent');

  // An explicit (non-transparent) label background is preserved and rendered.
  label.backgroundColor = '#fff7cc';
  const withBg = renderSceneToSvg(scene, { embedFonts: false });
  const bgVisible = stripDefs(withBg.svg);
  assert.equal((bgVisible.match(/<rect\b/g) ?? []).length, 2);
  assert.ok(/<rect x="[^"]+" y="[^"]+" width="[^"]+" height="[^"]+" fill="#fff7cc" rx="2"\/>/.test(bgVisible));
  assert.ok(withBg.svg.includes('<mask id="exm-arrow-gap-1"'), 'explicit label box does not disable the arrow gap');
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
  // No visible label box (only the canvas rect outside the mask definitions), but
  // the labeled arrow gets a gap mask.
  assert.equal((stripDefs(svg).match(/<rect\b/g) ?? []).length, 1);
  assert.ok(svg.includes('<mask id="exm-arrow-gap-1"'));
  const panelPaths = (svg.match(/<path /g) ?? []).length;
  assert.ok(panelPaths >= 3, `expected rough paths for panel+node+arrow, got ${panelPaths}`);
});

test('SVG/PNG: a bound arrow label gaps the shaft with no visible box; text stays on top', () => {
  const { scene } = labeledHorizontalScene({ groups: ['g:pair'] });
  const svgRes = renderSceneToSvg(scene, { embedFonts: false, padding: 0 });
  const svg = svgRes.svg;
  // Mask covers the label box (x=85..115, y=38..62) plus 5px padding, not a painted box.
  assert.ok(svg.includes('<defs><mask id="exm-arrow-gap-1" maskUnits="userSpaceOnUse"'), 'gap mask emitted');
  assert.ok(svg.includes('<rect x="80" y="33" width="40" height="34" fill="#000"/>'), 'mask hole matches padded label box');
  assert.ok(svg.includes('<g mask="url(#exm-arrow-gap-1)">'), 'arrow group clipped by gap mask');
  // Inside the masked group the arrow shaft and arrowhead paths are intact (not shortened).
  const maskedBody = /<g mask="url\(#exm-arrow-gap-1\)">([\s\S]*?)<\/g>/.exec(svg)?.[1] ?? '';
  assert.ok((maskedBody.match(/<path /g) ?? []).length >= 2, 'shaft + arrowhead inside masked group');
  // Label text renders after the masked arrow, so it is never under the shaft.
  assert.ok(svg.indexOf('>rw</text>') > svg.indexOf('mask="url(#exm-arrow-gap-1)"'), 'label drawn on top');
  // No visible rect outside <defs> except the blue canvas background; no white box anywhere visible.
  const visible = stripDefs(svg);
  assert.equal((visible.match(/<rect\b/g) ?? []).length, 1);
  assert.ok(!visible.includes('fill="#fff"'));
  assert.ok(!visible.includes('fill="#ffffff"'));

  // Rasterize and verify actual pixels: arrow present outside the gap, background inside,
  // and no white box behind the label on a blue canvas.
  const png = renderSceneToPng(scene, { scale: 1, padding: 0, embedFonts: false });
  const sample = pixelSampler(svg, png.png);
  assert.ok(isDark(sample.at(40, 50)), 'shaft before label is drawn');
  assert.ok(isDark(sample.at(140, 50)), 'shaft after label is drawn');
  assert.ok(isDark(sample.at(195, 50)), 'arrowhead at the tip is drawn');
  for (const [x, y] of [[80, 50], [82, 50], [118, 50], [119, 50], [86, 33], [86, 66], [114, 33], [114, 66]] as Array<[number, number]>) {
    const px = sample.at(x, y);
    assert.ok(isBgBlue(px), `gap pixel (${x},${y}) should be transparent background, got ${px.join(',')}`);
    assert.notDeepEqual(px, [255, 255, 255, 255], `no white label box at (${x},${y})`);
  }
  // The label glyphs themselves are still drawn (dark pixels exist inside the label box, off the box edges).
  let glyphDark = 0;
  for (let x = 88; x <= 112; x++) for (let y = 42; y <= 56; y++) if (isDark(sample.at(x, y))) glyphDark++;
  assert.ok(glyphDark > 10, `label text should be visible (${glyphDark} dark pixels)`);
});

test('SVG/PNG: elbow/multi-segment rough arrows gap every segment at the label; unlabeled arrows are unchanged', () => {
  const base = {
    x: 0,
    y: 20,
    angle: 0,
    strokeWidth: 4,
    strokeColor: '#111111',
    backgroundColor: 'transparent',
    fillStyle: 'solid',
    strokeStyle: 'solid',
    roughness: 1,
    opacity: 100,
    seed: 424242,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    roundness: null,
    frameId: null,
    updated: 1,
    link: null,
    locked: false,
  };
  const elbow = styleElement('arrow', 'elbow-1', {
    ...base,
    x: 0,
    y: 20,
    width: 120,
    height: 140,
    points: [
      [0, 0],
      [120, 0],
      [120, 140],
    ],
    startArrowhead: 'dot',
    endArrowhead: 'triangle',
    elbowed: true,
    boundElements: [{ type: 'text', id: 'elbow-label' }],
    groupIds: ['g:elbow'],
  });
  const label = styleElement('text', 'elbow-label', {
    ...base,
    type: 'text',
    x: 102,
    y: 56,
    width: 36,
    height: 24,
    text: 'elbow',
    originalText: 'elbow',
    rawText: 'elbow',
    fontSize: 16,
    fontFamily: 5,
    textAlign: 'center',
    verticalAlign: 'middle',
    lineHeight: 1.25,
    strokeWidth: 1,
    roughness: 0,
    backgroundColor: 'transparent',
    containerId: 'elbow-1',
    groupIds: ['g:elbow'],
    boundElements: null,
  });
  const plainArrow = { ...elbow, boundElements: [] } as ExcalElement;
  const labeledScene = manualScene([elbow, label]);
  const plainScene = manualScene([plainArrow, styleElement('text', 'free-text', {
    ...base,
    type: 'text',
    x: 200,
    y: 100,
    width: 60,
    height: 24,
    text: 'free',
    originalText: 'free',
    rawText: 'free',
    fontSize: 16,
    fontFamily: 5,
    textAlign: 'left',
    verticalAlign: 'top',
    strokeWidth: 1,
    roughness: 0,
    backgroundColor: 'transparent',
    containerId: null,
    boundElements: null,
  })]);

  const labeledSvg = renderSceneToSvg(labeledScene, { embedFonts: false, padding: 0 }).svg;
  const plainSvg = renderSceneToSvg(plainScene, { embedFonts: false, padding: 0 }).svg;
  // Multi-segment arrow gets a gap mask covering the label box (x=102..138, y=56..80) + 5px.
  assert.ok(labeledSvg.includes('<mask id="exm-arrow-gap-1"'));
  assert.ok(labeledSvg.includes('<rect x="97" y="51" width="46" height="34" fill="#000"/>'));
  const labeledArrowMarkup = /<g mask="url\(#exm-arrow-gap-1\)">([\s\S]*?)<\/g>/.exec(labeledSvg)?.[1] ?? '';
  const plainPaths = plainSvg.match(/<path [^>]*\/>/g) ?? [];
  const maskedPaths = labeledArrowMarkup.match(/<path [^>]*\/>/g) ?? [];
  // Underlying arrow markup (shaft + triangle path, dot circle) is identical with/without the label mask.
  assert.ok(maskedPaths.length >= 2, `expected shaft + triangle arrowhead paths, got ${maskedPaths.length}`);
  assert.ok(labeledArrowMarkup.includes('<circle '), 'start dot arrowhead present inside masked group');
  assert.ok(plainSvg.includes('<circle '), 'unlabeled arrow keeps its start dot');
  assert.deepEqual(maskedPaths, plainPaths.slice(0, maskedPaths.length), 'arrow geometry unchanged by masking');
  assert.ok(plainSvg.indexOf('>free</text>') > 0, 'free text renders');
  // Unlabeled arrows and free text produce no mask/defs at all (byte-identical output structure).
  assert.ok(!plainSvg.includes('<mask'));
  assert.ok(!plainSvg.includes('<defs>'));
  assert.equal(renderSceneToSvg(plainScene, { embedFonts: false, padding: 0 }).svg, plainSvg);

  // Pixel check on the vertical segment (x=120, y=20..160): gap at the label, shaft above/below intact.
  const png = renderSceneToPng(labeledScene, { scale: 1, padding: 0, embedFonts: false });
  const sample = pixelSampler(labeledSvg, png.png);
  // The label hole spans y=51..85; check clear background inside the hole band above/below glyphs.
  for (const y of [53, 55, 82, 84]) {
    const px = sample.at(120, y);
    assert.ok(isBgBlue(px), `elbow gap at (120,${y}) should be background, got ${px.join(',')}`);
  }
  // Shaft exists above and below the gap (search a small neighborhood for the rough stroke).
  const hasDarkNear = (cx: number, cy: number, r: number) => {
    for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) if (isDark(sample.at(x, y))) return true;
    return false;
  };
  assert.ok(hasDarkNear(120, 40, 4), 'vertical shaft above the gap is drawn');
  assert.ok(hasDarkNear(120, 110, 4), 'vertical shaft below the gap is drawn');
  assert.ok(hasDarkNear(120, 158, 6), 'end arrowhead near the tip is not clipped');
  assert.ok(hasDarkNear(0, 20, 6), 'start arrowhead near the tail is not clipped');
});
