// Lightweight deterministic layered layout (Sugiyama-lite): cycle-safe
// longest-path ranking, a few barycenter sweeps, centered columns. No external
// layout engine, O(V+E) memory, milliseconds for hundreds of nodes.

export interface LayoutNode {
  id: string;
  width: number;
  height: number;
  pin?: { x: number; y: number } | null;
}

export interface LayoutEdge {
  from: string;
  to: string;
}

export interface LayoutOptions {
  direction: 'LR' | 'TB';
  rankGap: number;
  nodeGap: number;
}

export interface LayoutResult {
  direction: 'LR' | 'TB';
  positions: Record<string, { x: number; y: number }>;
  ranks: Record<string, number>;
  layers: string[][];
  width: number;
  height: number;
}

function rankNodes(nodes: LayoutNode[], edges: LayoutEdge[]) {
  const order = new Map<string, number>();
  nodes.forEach((n, i) => order.set(n.id, i));
  const out = new Map<string, string[]>();
  for (const n of nodes) out.set(n.id, []);
  for (const e of edges) {
    if (e.from === e.to) continue;
    const list = out.get(e.from);
    if (list && out.has(e.to)) list.push(e.to);
  }
  const state = new Map<string, 0 | 1 | 2>();
  for (const n of nodes) state.set(n.id, 0);
  const post: string[] = [];
  // Iterative DFS (deterministic input order) to avoid stack overflow on deep graphs.
  for (const root of nodes) {
    if (state.get(root.id) !== 0) continue;
    const stack: Array<{ id: string; i: number }> = [{ id: root.id, i: 0 }];
    state.set(root.id, 1);
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const children = out.get(top.id) ?? [];
      if (top.i < children.length) {
        const next = children[top.i++]!;
        const st = state.get(next);
        if (st === 0) {
          state.set(next, 1);
          stack.push({ id: next, i: 0 });
        }
        // st === 1 → back edge (ignored for ranking); st === 2 → forward/cross edge.
      } else {
        state.set(top.id, 2);
        post.push(top.id);
        stack.pop();
      }
    }
  }
  // post holds finish order: for a non-back edge u -> v, v finishes before u,
  // so postIndex(v) < postIndex(u). Back edges point to an ancestor that
  // finishes after u, i.e. postIndex(target) > postIndex(u). Walking reverse
  // post-order visits every source before its forward targets, so a single
  // pass gives the longest-path rank.
  const topoIndex = new Map<string, number>();
  post.forEach((id, i) => topoIndex.set(id, i));
  const rank = new Map<string, number>();
  for (const n of nodes) rank.set(n.id, 0);
  for (let i = post.length - 1; i >= 0; i--) {
    const id = post[i]!;
    const r = rank.get(id)!;
    for (const to of out.get(id) ?? []) {
      if (topoIndex.get(to)! > i) continue; // back edge
      if (rank.get(to)! < r + 1) rank.set(to, r + 1);
    }
  }
  return { rank, out, order };
}

export function layeredLayout(nodes: LayoutNode[], edges: LayoutEdge[], opts: LayoutOptions): LayoutResult {
  if (nodes.length === 0) return { direction: opts.direction, positions: {}, ranks: {}, layers: [], width: 0, height: 0 };
  const { rank, out } = rankNodes(nodes, edges);
  const maxRank = Math.max(...nodes.map((n) => rank.get(n.id)!));
  const layers: string[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (const n of nodes) layers[rank.get(n.id)!]!.push(n.id);

  const pred = new Map<string, string[]>();
  const succ = new Map<string, string[]>();
  for (const n of nodes) {
    pred.set(n.id, []);
    succ.set(n.id, []);
  }
  for (const n of nodes) {
    for (const to of out.get(n.id) ?? []) {
      const rn = rank.get(n.id)!;
      const rt = rank.get(to)!;
      if (rt === rn + 1) {
        succ.get(n.id)!.push(to);
        pred.get(to)!.push(n.id);
      }
    }
  }

  const posInLayer = new Map<string, number>();
  layers.forEach((layer) => layer.forEach((id, i) => posInLayer.set(id, i)));

  const sweep = (li: number, neighbour: 'pred' | 'succ') => {
    const layer = layers[li]!;
    const map = neighbour === 'pred' ? pred : succ;
    const scored = layer.map((id, idx) => {
      const ns = (map.get(id) ?? []).filter((other) => posInLayer.has(other) && rank.get(other) !== rank.get(id));
      let score = idx;
      if (ns.length > 0) {
        // Use positions averaged over the neighbor's layer fragment; normalize by layer size.
        let sum = 0;
        for (const other of ns) {
          const otherLayer = layers[rank.get(other)!]!;
          sum += (posInLayer.get(other)! + 0.5) / otherLayer.length;
        }
        score = sum / ns.length + 1e-9; // barycenter in [0,1]; ties keep original order via idx
        score = score * 1000 + idx * 1e-6;
      }
      return { id, score, idx };
    });
    scored.sort((a, b) => a.score - b.score || a.idx - b.idx);
    layers[li] = scored.map((s) => s.id);
    layers[li]!.forEach((id, i) => posInLayer.set(id, i));
  };

  for (let iter = 0; iter < 4; iter++) {
    for (let li = 1; li < layers.length; li++) sweep(li, 'pred');
    for (let li = layers.length - 2; li >= 0; li--) sweep(li, 'succ');
  }

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const LR = opts.direction === 'LR';
  const primarySize = (id: string) => (LR ? byId.get(id)!.width : byId.get(id)!.height);
  const crossSize = (id: string) => (LR ? byId.get(id)!.height : byId.get(id)!.width);

  const layerPrimary: number[] = layers.map((layer) => Math.max(1, ...layer.map(primarySize)));
  const layerCross: number[] = layers.map((layer) =>
    layer.reduce((sum, id) => sum + crossSize(id), 0) + Math.max(0, layer.length - 1) * opts.nodeGap,
  );
  const maxCross = Math.max(1, ...layerCross);

  const positions: Record<string, { x: number; y: number }> = {};
  let primaryCursor = 0;
  for (let li = 0; li < layers.length; li++) {
    const layer = layers[li]!;
    let crossCursor = (maxCross - layerCross[li]!) / 2;
    for (const id of layer) {
      const n = byId.get(id)!;
      if (n.pin) {
        positions[id] = { x: n.pin.x, y: n.pin.y };
      } else {
        // Center the node inside its layer cell along the primary axis.
        const primaryOffset = (layerPrimary[li]! - primarySize(id)) / 2;
        const p = primaryCursor + primaryOffset;
        const c = crossCursor;
        positions[id] = LR ? { x: p, y: c } : { x: c, y: p };
      }
      crossCursor += crossSize(id) + opts.nodeGap;
    }
    primaryCursor += layerPrimary[li]! + opts.rankGap;
  }

  // Normalize to positive coordinates with the layout origin at (0,0).
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    const p = positions[n.id]!;
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + n.width);
    maxY = Math.max(maxY, p.y + n.height);
  }
  for (const n of nodes) {
    const p = positions[n.id]!;
    p.x = Math.round((p.x - minX) * 100) / 100;
    p.y = Math.round((p.y - minY) * 100) / 100;
  }
  return {
    direction: opts.direction,
    positions,
    ranks: Object.fromEntries(rank),
    layers,
    width: Math.round((maxX - minX) * 100) / 100,
    height: Math.round((maxY - minY) * 100) / 100,
  };
}

/**
 * Pick a layout direction. `auto` uses LR unless the layered graph is a deep
 * narrow chain (more than 6 ranks), where TB keeps the aspect ratio readable.
 * The rank count is computed with LR ranking, which is direction independent.
 */
export function chooseDirection(
  requested: 'LR' | 'TB' | 'auto' | undefined,
  nodes: LayoutNode[],
  edges: LayoutEdge[],
  fallback: 'LR' | 'TB' = 'LR',
): 'LR' | 'TB' {
  if (requested === 'LR' || requested === 'TB') return requested;
  if (requested !== 'auto') return fallback;
  if (nodes.length === 0) return fallback;
  const { rank } = rankNodes(nodes, edges);
  const depth = Math.max(...nodes.map((n) => rank.get(n.id)!)) + 1;
  return depth > 6 ? 'TB' : 'LR';
}
