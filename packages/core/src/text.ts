// Deterministic text measurement using pinned font advance widths generated
// from the bundled TTFs (scripts/gen-font-metrics.mjs). No DOM / canvas needed.
import metricsJson from './font-metrics.generated.json' with { type: 'json' };

export interface FontMetric {
  name: string;
  file: string;
  unitsPerEm: number;
  ascender: number;
  descender: number;
  lineHeight: number;
  substituted?: boolean;
  widths: Record<string, number>;
}

const METRICS = (metricsJson as { fonts: Record<string, FontMetric> }).fonts;
export const DEFAULT_FONT_FAMILY = 5;

export function normalizeFontFamily(family: unknown): number {
  if (typeof family === 'number' && Number.isFinite(family)) {
    if (METRICS[String(family)]) return family;
  }
  if (typeof family === 'string') {
    const lowered = family.toLowerCase();
    if (/^\d+$/.test(lowered) && METRICS[lowered]) return Number(lowered);
    if (lowered.includes('virgil')) return 1;
    if (lowered.includes('helvetica') || lowered.includes('arial')) return 2;
    if (lowered.includes('cascadia') || lowered.includes('mono')) return 3;
    if (lowered.includes('excalifont')) return 5;
    if (lowered.includes('nunito')) return 6;
    if (lowered.includes('lilita')) return 7;
    if (lowered.includes('comic')) return 8;
    if (lowered.includes('liberation')) return 9;
  }
  return DEFAULT_FONT_FAMILY;
}

export function getFontMetric(family: number | string | undefined): FontMetric {
  const id = normalizeFontFamily(family);
  return METRICS[String(id)] ?? METRICS[String(DEFAULT_FONT_FAMILY)]!;
}

export function fontMetricByFile(file: string): FontMetric | undefined {
  return Object.values(METRICS).find((m) => m.file === file);
}

export const FONT_FILES: Record<string, string> = Object.fromEntries(
  Object.entries(METRICS).map(([id, m]) => [id, m.file]),
);

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function fallbackEm(metric: FontMetric, cp: number): number {
  if (isWideCodePoint(cp)) return 1;
  const n = metric.widths['110'];
  if (n) return n / metric.unitsPerEm;
  return 0.56;
}

export function charWidthEm(metric: FontMetric, cp: number): number {
  if (cp === 9) return 4 * charWidthEm(metric, 32); // tab
  const adv = metric.widths[String(cp)];
  if (adv !== undefined) return adv / metric.unitsPerEm;
  return fallbackEm(metric, cp);
}

export function measureTextWidth(text: string, fontSize: number, fontFamily: number | string = DEFAULT_FONT_FAMILY): number {
  const metric = getFontMetric(fontFamily);
  let em = 0;
  for (const ch of text) em += charWidthEm(metric, ch.codePointAt(0)!);
  return em * fontSize;
}

export function textLineHeight(fontSize: number, fontFamily: number | string = DEFAULT_FONT_FAMILY): number {
  return fontSize * getFontMetric(fontFamily).lineHeight;
}

function breakLongToken(token: string, maxWidth: number, fontSize: number, metric: FontMetric): string[] {
  const parts: string[] = [];
  let current = '';
  let currentWidth = 0;
  for (const ch of token) {
    const w = charWidthEm(metric, ch.codePointAt(0)!) * fontSize;
    if (current && currentWidth + w > maxWidth) {
      parts.push(current);
      current = '';
      currentWidth = 0;
    }
    current += ch;
    currentWidth += w;
  }
  if (current) parts.push(current);
  return parts;
}

/** Greedy word wrap; CJK breaks per character, long tokens break per character. */
export function wrapTextLines(
  text: string,
  maxWidth: number,
  fontSize: number,
  fontFamily: number | string = DEFAULT_FONT_FAMILY,
): string[] {
  const metric = getFontMetric(fontFamily);
  const widthOf = (s: string) => measureTextWidth(s, fontSize, fontFamily);
  const out: string[] = [];
  const paragraphs = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  if (maxWidth <= 0) return paragraphs;
  for (const para of paragraphs) {
    if (!para) {
      out.push('');
      continue;
    }
    if (widthOf(para) <= maxWidth) {
      out.push(para);
      continue;
    }
    // Tokenise into wrappable pieces: runs of non-space non-CJK, single CJK
    // characters, and single spaces.
    const tokens: string[] = [];
    let buf = '';
    for (const ch of para) {
      const cp = ch.codePointAt(0)!;
      if (ch === ' ' || isWideCodePoint(cp)) {
        if (buf) tokens.push(buf);
        buf = '';
        tokens.push(ch);
      } else {
        buf += ch;
      }
    }
    if (buf) tokens.push(buf);

    let line = '';
    const flush = () => {
      out.push(line.replace(/\s+$/, ''));
      line = '';
    };
    for (const tok of tokens) {
      if (tok === ' ') {
        if (line && widthOf(line + ' ') <= maxWidth) line += ' ';
        continue;
      }
      const candidate = line + tok;
      if (widthOf(candidate) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line) flush();
      if (widthOf(tok) <= maxWidth) {
        line = tok;
      } else {
        const pieces = breakLongToken(tok, maxWidth, fontSize, metric);
        for (let i = 0; i < pieces.length - 1; i++) out.push(pieces[i]!);
        line = pieces[pieces.length - 1] ?? '';
      }
    }
    flush();
  }
  return out;
}

export interface TextBlock {
  lines: string[];
  width: number;
  height: number;
  lineHeight: number;
}

export function measureTextBlock(
  text: string,
  fontSize: number,
  fontFamily: number | string = DEFAULT_FONT_FAMILY,
  maxWidth?: number,
  lineHeightOverride?: number,
): TextBlock {
  const lines = maxWidth !== undefined ? wrapTextLines(text, maxWidth, fontSize, fontFamily) : String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const lineHeight = fontSize * (lineHeightOverride ?? getFontMetric(fontFamily).lineHeight);
  let width = 0;
  for (const line of lines) width = Math.max(width, measureTextWidth(line, fontSize, fontFamily));
  return { lines, width, height: Math.max(1, lines.length) * lineHeight, lineHeight };
}
