// Bundled font registry for headless export. Fonts are pinned (see NOTICE)
// and live in packages/export-worker/fonts (copied next to dist on build).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface BundledFont {
  /** Excalidraw fontFamily id. */
  id: number;
  /** CSS family name used inside SVG output. */
  family: string;
  /** File name inside the fonts directory. */
  file: string;
}

export const BUNDLED_FONTS: BundledFont[] = [
  { id: 1, family: 'Virgil', file: 'Virgil-Regular.ttf' },
  { id: 2, family: 'Liberation Sans', file: 'LiberationSans-Regular.ttf' },
  { id: 3, family: 'Cascadia Code', file: 'CascadiaCode-Regular.ttf' },
  { id: 5, family: 'Excalifont', file: 'Excalifont-Regular.ttf' },
  { id: 6, family: 'Liberation Sans', file: 'LiberationSans-Regular.ttf' },
  { id: 7, family: 'Liberation Sans', file: 'LiberationSans-Regular.ttf' },
  { id: 8, family: 'Cascadia Code', file: 'CascadiaCode-Regular.ttf' },
  { id: 9, family: 'Liberation Sans', file: 'LiberationSans-Regular.ttf' },
];

export function cssFamilyFor(fontFamily: unknown): string {
  const id = typeof fontFamily === 'number' ? fontFamily : Number(fontFamily);
  const entry = Number.isFinite(id) ? BUNDLED_FONTS.find((f) => f.id === id) : undefined;
  if (entry) return entry.family;
  if (typeof fontFamily === 'string') {
    const lowered = fontFamily.toLowerCase();
    if (lowered.includes('virgil')) return 'Virgil';
    if (lowered.includes('cascadia') || lowered.includes('comic') || lowered.includes('mono')) return 'Cascadia Code';
    if (lowered.includes('liberation') || lowered.includes('helvetica') || lowered.includes('nunito') || lowered.includes('lilita')) return 'Liberation Sans';
  }
  return 'Excalifont';
}

export function fontsDir(): string {
  const env = process.env.EXCALIDRAW_MCP_WORKER_FONTS;
  if (env && fs.existsSync(env)) return env;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../fonts'),
    path.resolve(here, '../../fonts'),
    path.resolve(here, '../../export-worker/fonts'),
    path.resolve(here, '../../../export-worker/fonts'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0]!;
}

export function fontFilePaths(dir = fontsDir()): string[] {
  return [...new Set(BUNDLED_FONTS.map((f) => f.file))].map((f) => path.join(dir, f)).filter((p) => fs.existsSync(p));
}

let cachedCss: string | undefined;

/** @font-face stylesheet embedding every bundled font as a data URI. */
export function embeddedFontCss(dir = fontsDir()): string {
  if (cachedCss !== undefined) return cachedCss;
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const f of BUNDLED_FONTS) {
    if (seen.has(f.family)) continue;
    seen.add(f.family);
    const p = path.join(dir, f.file);
    if (!fs.existsSync(p)) continue;
    const b64 = fs.readFileSync(p).toString('base64');
    parts.push(`@font-face{font-family:'${f.family}';font-style:normal;font-weight:400;src:url(data:font/ttf;base64,${b64}) format('truetype');}`);
  }
  cachedCss = parts.join('\n');
  return cachedCss;
}
