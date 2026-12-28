// Plain-text AI-readable scene description used by the `scene` tool (`detail:"describe"`).
import type { ExcalElement, ExcalScene } from './types.ts';
import { sceneBounds } from './scene.ts';
import { elementBox } from './query.ts';

function clip(s: string, max = 90): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

function labelOf(el: ExcalElement, byId: Map<string, ExcalElement>): string {
  for (const ref of el.boundElements ?? []) {
    if (ref.type !== 'text') continue;
    const t = byId.get(ref.id);
    if (t && !t.isDeleted && t.type === 'text') return String(t.originalText ?? t.rawText ?? t.text ?? '');
  }
  if (el.type === 'text') return String(el.originalText ?? el.rawText ?? el.text ?? '');
  if (el.type === 'frame') return String(el.name ?? '');
  return '';
}

export function describeScene(scene: ExcalScene): string {
  const active = scene.elements.filter((el) => el && !el.isDeleted);
  if (active.length === 0) return 'Empty scene: 0 elements.';
  const byId = new Map(active.map((el) => [el.id, el]));
  const activeIds = new Set(active.map((el) => el.id));
  const counts: Record<string, number> = {};
  for (const el of active) counts[el.type] = (counts[el.type] ?? 0) + 1;
  const bounds = sceneBounds(active);
  const lines: string[] = [];
  lines.push(`Scene: ${active.length} element${active.length === 1 ? '' : 's'} (${Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)).map(([t, n]) => `${t}:${n}`).join(', ')})`);
  if (bounds) lines.push(`Bounds: x=${Math.round(bounds.x)} y=${Math.round(bounds.y)} w=${Math.round(bounds.w)} h=${Math.round(bounds.h)}`);
  const titleEl = active.find((el) => el.type === 'text' && !el.containerId && (el.id === 'title' || (el.customData as any)?.['excalidraw-mcp']?.role === 'title'));
  if (titleEl) lines.push(`Title: ${clip(labelOf(titleEl, byId), 120)}`);

  // Top-to-bottom, left-to-right, id as deterministic tiebreak.
  const sorted = [...active].sort((a, b) => {
    const ay = Math.floor(a.y / 50);
    const by = Math.floor(b.y / 50);
    if (ay !== by) return ay - by;
    if (a.x !== b.x) return a.x - b.x;
    return a.id.localeCompare(b.id);
  });
  lines.push('Elements:');
  for (const el of sorted) {
    const box = elementBox(el);
    const parts = [`[${el.id}] ${el.type}`, `at (${Math.round(box.x)}, ${Math.round(box.y)})`, `size ${Math.round(box.w)}x${Math.round(box.h)}`];
    const label = labelOf(el, byId);
    if (label) parts.push(`text "${clip(label)}"`);
    if (el.containerId) parts.push(`inside ${el.containerId}`);
    if (el.frameId) parts.push(`frame ${el.frameId}`);
    if (el.groupIds && el.groupIds.length) parts.push(`groups [${el.groupIds.join(', ')}]`);
    if (el.locked) parts.push('locked');
    if (el.type === 'arrow' || el.type === 'line') {
      const from = el.startBinding?.elementId;
      const to = el.endBinding?.elementId;
      if (from || to) parts.push(`binds ${from ?? '?'} -> ${to ?? '?'}`);
    }
    lines.push(`  ${parts.join(' | ')}`);
  }

  const arrows = active.filter((el) => el.type === 'arrow' || el.type === 'line');
  const connections = arrows
    .map((el) => {
      const from = el.startBinding?.elementId;
      const to = el.endBinding?.elementId;
      if (!from && !to) return null;
      const label = labelOf(el, byId);
      const dangling: string[] = [];
      if (from && !activeIds.has(from)) dangling.push(`start missing:${from}`);
      if (to && !activeIds.has(to)) dangling.push(`end missing:${to}`);
      return `  ${from ?? '?'} -> ${to ?? '?'} (${el.type}:${el.id})${label ? ` label "${clip(label, 40)}"` : ''}${dangling.length ? ` [${dangling.join(', ')}]` : ''}`;
    })
    .filter((x): x is string => x !== null);
  if (connections.length) {
    lines.push('Connections:');
    lines.push(...connections);
  }

  const groups = new Map<string, string[]>();
  for (const el of sorted) {
    for (const gid of el.groupIds ?? []) {
      const arr = groups.get(gid) ?? [];
      arr.push(el.id);
      groups.set(gid, arr);
    }
  }
  if (groups.size) {
    lines.push('Groups:');
    for (const [gid, ids] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`  ${gid}: [${ids.join(', ')}]`);
    }
  }
  return lines.join('\n');
}
