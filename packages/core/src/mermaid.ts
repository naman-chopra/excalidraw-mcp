// Dependency-free Mermaid flowchart/graph parser for headless `diagram`
// conversion. Supports the common flowchart subset deterministically; emits
// clear errors for unsupported diagram families rather than faking success.
import { ToolError } from './types.ts';
import type { DiagramInput, EdgeSpec, NodeSpec } from './types.ts';

export interface ParsedMermaid {
  nodes: NodeSpec[];
  edges: EdgeSpec[];
  direction: 'LR' | 'TB';
  warnings: string[];
}

const NODE_SHAPE_MAP: Record<string, string> = {
  box: 'box',
  round: 'round',
  ellipse: 'ellipse',
  diamond: 'diamond',
};

interface ParsedNode {
  key: string;
  label: string;
  shape: string;
}

function decodeLabel(raw: string): string {
  let s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) s = s.slice(1, -1);
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
  return s.trim();
}

function parseNodeExpr(raw: string): ParsedNode | null {
  let s = raw.trim();
  if (!s) return null;
  // Strip trailing class/style shorthands like A:::className
  const classIdx = s.indexOf(':::');
  if (classIdx > 0) s = s.slice(0, classIdx).trim();
  const m = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)([\s\S]*)$/.exec(s);
  if (!m) return null;
  const key = m[1]!;
  const rest = m[2]!.trim();
  if (!rest) return { key, label: key, shape: 'box' };
  const patterns: Array<[RegExp, string]> = [
    [/^\(\(\((.*?)\)\)\)$/, 'ellipse'],
    [/^\(\((.*?)\)\)$/, 'ellipse'],
    [/^\(\[(.*?)\]\)$/, 'round'],
    [/^\[\[(.*?)\]\]$/, 'box'],
    [/^\[\((.*?)\)\]$/, 'ellipse'],
    [/^\{\{(.*?)\}\}$/, 'diamond'],
    [/^\[(.*?)\]$/, 'box'],
    [/^\((.*?)\)$/, 'round'],
    [/^\{(.*?)\}$/, 'diamond'],
    [/^>(.*?)\]$/, 'box'],
  ];
  for (const [re, shape] of patterns) {
    const mm = re.exec(rest);
    if (mm) return { key, label: decodeLabel(mm[1]!) || key, shape };
  }
  // Unrecognised node decoration; treat as box with the raw rest stripped.
  return { key, label: key, shape: 'box' };
}

function splitOutside(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[' || ch === '(' || ch === '{') depth++;
    else if (ch === ']' || ch === ')' || ch === '}') depth = Math.max(0, depth - 1);
    if (ch === sep && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

function splitStatements(source: string): string[] {
  const out: string[] = [];
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.replace(/%%.*$/, '').trim();
    if (!line) continue;
    for (const part of splitOutside(line, ';')) {
      const t = part.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

function splitNodeGroups(segment: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[' || ch === '(' || ch === '{') depth++;
    else if (ch === ']' || ch === ')' || ch === '}') depth = Math.max(0, depth - 1);
    if (ch === '&' && depth === 0) {
      out.push(segment.slice(start, i));
      start = i + 1;
    }
  }
  out.push(segment.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

const LINK_RE = /(-\.\s*(?:"[^"]*"|[^.\n]+?)\s*\.->|--\s*(?:"[^"]*"|[^>\n]+?)\s*-->|==\s*(?:"[^"]*"|[^>\n]+?)\s*==>|-\.->|-\.-|-->|---|==>|===|--x|--o)/g;

function classifyLink(raw: string): { kind: string; label?: string } {
  let kind = 'arrow';
  let label: string | undefined;
  const textMatch = /^(?:--|==|-\.)\s*(?:"([^"]*)"|([^\n]+?))\s*(?:-->|==>|\.->)$/.exec(raw);
  if (textMatch) {
    label = decodeLabel(textMatch[1] ?? textMatch[2] ?? '');
  }
  if (raw.startsWith('-.')) kind = raw.includes('->') || raw.includes('.->') ? 'dotted' : 'dotted';
  else if (raw === '---' || raw === '===') kind = 'line';
  else if (raw.includes('>') || raw.includes('--x') || raw.includes('--o')) kind = 'arrow';
  else kind = 'line';
  if (label && label.length === 0) label = undefined;
  return { kind, ...(label ? { label } : {}) };
}

export function parseMermaid(source: unknown): ParsedMermaid {
  if (typeof source !== 'string' || source.trim().length === 0) throw new ToolError('invalid_input', 'mermaid must be a non-empty string');
  if (source.length > 200_000) throw new ToolError('invalid_input', 'mermaid definition is too long');
  const statements = splitStatements(source);
  if (statements.length === 0) throw new ToolError('invalid_mermaid', 'Empty Mermaid definition');
  const header = /^(flowchart|graph)(?:\s+(TD|TB|BT|LR|RL))?\s*$/i.exec(statements[0]!);
  if (!header) {
    const first = statements[0]!.split(/\s+/)[0] ?? '';
    throw new ToolError('unsupported_mermaid', `Unsupported Mermaid diagram type "${first}". Supported: flowchart/graph (TD, TB, BT, LR, RL).`);
  }
  const dirRaw = (header[2] ?? 'TB').toUpperCase();
  const direction: 'LR' | 'TB' = dirRaw === 'LR' || dirRaw === 'RL' ? 'LR' : 'TB';
  const nodes = new Map<string, ParsedNode>();
  const order: string[] = [];
  const edges: EdgeSpec[] = [];
  const warnings: string[] = [];
  const warnOnce = (w: string) => { if (!warnings.includes(w)) warnings.push(w); };
  const addNode = (n: ParsedNode) => {
    if (!nodes.has(n.key)) {
      nodes.set(n.key, n);
      order.push(n.key);
    } else {
      const cur = nodes.get(n.key)!;
      if (n.label !== n.key) cur.label = n.label;
      if (n.shape !== 'box') cur.shape = n.shape;
    }
  };

  const ignoredKeywords = ['classDef', 'class ', 'style ', 'linkStyle', 'click ', 'subgraph', 'end', 'direction ', 'accTitle', 'accDescr'];
  for (const stmt of statements.slice(1)) {
    const lower = stmt.toLowerCase();
    if (ignoredKeywords.some((kw) => lower === kw.trim() || lower.startsWith(kw))) {
      if (lower.startsWith('subgraph')) warnOnce('mermaid-ignored:subgraph');
      else if (lower.startsWith('style ') || lower.startsWith('class') || lower.startsWith('linkstyle')) warnOnce('mermaid-ignored:style');
      continue;
    }
    LINK_RE.lastIndex = 0;
    const links: Array<{ raw: string; index: number; end: number }> = [];
    let m: RegExpExecArray | null;
    while ((m = LINK_RE.exec(stmt))) {
      links.push({ raw: m[1]!, index: m.index, end: LINK_RE.lastIndex });
      if (m[1]!.length === 0) LINK_RE.lastIndex++;
    }
    if (links.length === 0) {
      for (const seg of splitNodeGroups(stmt)) {
        const n = parseNodeExpr(seg);
        if (n) addNode(n);
        else warnOnce('mermaid-ignored:statement');
      }
      continue;
    }
    const segments: string[] = [];
    let last = 0;
    for (const l of links) {
      segments.push(stmt.slice(last, l.index));
      last = l.end;
    }
    segments.push(stmt.slice(last));
    const nodeGroups = segments.map((seg, idx) => {
      let s = seg.trim();
      // Pipe label after a link belongs to the link, not the next node segment.
      if (idx > 0 && s.startsWith('|')) {
        const close = s.indexOf('|', 1);
        if (close > 0) s = s.slice(close + 1).trim();
      }
      return splitNodeGroups(s).map((part) => {
        const n = parseNodeExpr(part);
        if (n) addNode(n);
        return n;
      });
    });
    for (let i = 0; i < links.length; i++) {
      const left = nodeGroups[i]!.filter((n): n is ParsedNode => n !== null);
      const right = nodeGroups[i + 1]!.filter((n): n is ParsedNode => n !== null);
      // Also capture pipe labels from the next segment: `A -->|yes| B`.
      let rawLink = links[i]!.raw;
      const nextSegTrim = segments[i + 1]!.trim();
      if (nextSegTrim.startsWith('|')) {
        const close = nextSegTrim.indexOf('|', 1);
        if (close > 0) rawLink += `|${nextSegTrim.slice(1, close)}|`;
      }
      const cls = classifyLink(rawLink);
      let pipeLabel: string | undefined;
      const pipe = /\|([^|]*)\|\s*$/.exec(rawLink);
      if (pipe) {
        const decoded = decodeLabel(pipe[1]!);
        if (decoded) pipeLabel = decoded;
      }
      if (!left.length || !right.length) {
        warnOnce('mermaid-ignored:statement');
        continue;
      }
      for (const a of left) for (const b of right) {
        const edge: EdgeSpec = { from: a.key, to: b.key, kind: cls.kind };
        if (pipeLabel ?? cls.label) edge.label = pipeLabel ?? cls.label;
        edges.push(edge);
      }
    }
  }

  if (nodes.size === 0) throw new ToolError('invalid_mermaid', 'Mermaid definition contains no flowchart nodes');

  // Map Mermaid ids to safe Excalidraw element ids deterministically.
  const idMap = new Map<string, string>();
  const used = new Set<string>();
  for (const key of order) {
    let base = key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 56) || 'node';
    if (!/^[A-Za-z0-9]/.test(base)) base = 'n_' + base.slice(0, 54);
    let candidate = base;
    let n = 2;
    while (used.has(candidate)) candidate = `${base}_${n++}`;
    used.add(candidate);
    idMap.set(key, candidate);
  }
  const nodeSpecs: NodeSpec[] = order.map((key) => {
    const n = nodes.get(key)!;
    return { id: idMap.get(key)!, label: n.label, shape: NODE_SHAPE_MAP[n.shape] ?? 'box' };
  });
  const edgeSpecs: EdgeSpec[] = edges.map((e) => ({
    from: idMap.get(e.from!)!,
    to: idMap.get(e.to!)!,
    ...(e.label ? { label: e.label } : {}),
    ...(e.kind ? { kind: e.kind } : {}),
  }));
  return { nodes: nodeSpecs, edges: edgeSpecs, direction, warnings };
}

/** Convert Mermaid source into a DiagramInput merged over base diagram options. */
export function mermaidToDiagramInput(source: string, base: Partial<DiagramInput> = {}): DiagramInput {
  const parsed = parseMermaid(source);
  return {
    ...base,
    layout: base.layout ?? parsed.direction,
    nodes: parsed.nodes,
    edges: parsed.edges,
  };
}
