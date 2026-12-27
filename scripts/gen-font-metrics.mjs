// Generates packages/core/src/font-metrics.generated.json from the bundled TTFs.
// Run: node scripts/gen-font-metrics.mjs   (requires devDependency fontkit)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fontkit from 'fontkit';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fontsDir = path.join(root, 'packages/export-worker/fonts');

// Mirrors Excalidraw 0.18's font registry metrics (see export-worker fonts.ts).
const REGISTRY = [
  { id: 1, name: 'Virgil', file: 'Virgil-Regular.ttf', unitsPerEm: 1000, ascender: 886, descender: -374, lineHeight: 1.25 },
  { id: 2, name: 'Helvetica', file: 'LiberationSans-Regular.ttf', unitsPerEm: 2048, ascender: 1577, descender: -471, lineHeight: 1.15 },
  { id: 3, name: 'Cascadia', file: 'CascadiaCode-Regular.ttf', unitsPerEm: 2048, ascender: 1900, descender: -480, lineHeight: 1.2 },
  { id: 5, name: 'Excalifont', file: 'Excalifont-Regular.ttf', unitsPerEm: 1000, ascender: 886, descender: -374, lineHeight: 1.25 },
  { id: 6, name: 'Nunito', file: 'LiberationSans-Regular.ttf', unitsPerEm: 1000, ascender: 1011, descender: -353, lineHeight: 1.35, substituted: true },
  { id: 7, name: 'Lilita One', file: 'LiberationSans-Regular.ttf', unitsPerEm: 1000, ascender: 923, descender: -220, lineHeight: 1.15, substituted: true },
  { id: 8, name: 'Comic Shanns', file: 'CascadiaCode-Regular.ttf', unitsPerEm: 1000, ascender: 750, descender: -250, lineHeight: 1.25, substituted: true },
  { id: 9, name: 'Liberation Sans', file: 'LiberationSans-Regular.ttf', unitsPerEm: 2048, ascender: 1854, descender: -434, lineHeight: 1.15 },
];

const RANGES = [
  [0x20, 0x7e], [0xa0, 0xff], [0x2000, 0x206f], [0x2190, 0x21ff],
  [0x2200, 0x22ff], [0x2500, 0x25ff], [0x2600, 0x26ff], [0x2700, 0x27bf],
];

const cache = new Map();
const out = { schema: 1, fonts: {} };
for (const entry of REGISTRY) {
  let font = cache.get(entry.file);
  if (!font) {
    font = fontkit.openSync(path.join(fontsDir, entry.file));
    cache.set(entry.file, font);
  }
  const widths = {};
  for (const [lo, hi] of RANGES) {
    for (let cp = lo; cp <= hi; cp++) {
      if (!font.hasGlyphForCodePoint(cp)) continue;
      try {
        const run = font.layout(String.fromCodePoint(cp));
        const adv = run.glyphs[0]?.advanceWidth;
        if (typeof adv === 'number' && adv > 0) widths[cp] = adv;
      } catch { /* ignore unmapped */ }
    }
  }
  out.fonts[String(entry.id)] = {
    name: entry.name,
    file: entry.file,
    unitsPerEm: entry.unitsPerEm,
    ascender: entry.ascender,
    descender: entry.descender,
    lineHeight: entry.lineHeight,
    ...(entry.substituted ? { substituted: true } : {}),
    widths,
  };
}
const target = path.join(root, 'packages/core/src/font-metrics.generated.json');
fs.writeFileSync(target, JSON.stringify(out) + '\n');
console.log(`wrote ${target} (${fs.statSync(target).size} bytes)`);
