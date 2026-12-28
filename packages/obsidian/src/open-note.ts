// Open a note in the Excalidraw view when the Excalidraw plugin is enabled,
// reusing an existing Excalidraw leaf for the same note when present. Falls
// back to a normal Obsidian leaf.openFile if setViewState fails or the plugin
// is absent. Pure helper (no direct obsidian imports) so it can be unit-tested.

export interface OpenNoteFileLike {
  path?: string;
}

export interface OpenNoteViewLike {
  file?: OpenNoteFileLike | null;
  getViewType?(): string;
}

export interface OpenNoteViewState {
  type?: string;
  state?: Record<string, unknown>;
}

export interface OpenNoteLeafLike<TFile = unknown> {
  view?: OpenNoteViewLike | null;
  getViewState?(): OpenNoteViewState | null | undefined;
  setViewState(viewState: { type: string; state?: Record<string, unknown>; active?: boolean }): Promise<void>;
  openFile(file: TFile, openState?: { active?: boolean }): Promise<void>;
}

export interface OpenNoteWorkspaceLike<TLeaf extends OpenNoteLeafLike<TFile>, TFile> {
  getLeavesOfType(viewType: string): TLeaf[];
  iterateAllLeaves?(callback: (leaf: TLeaf) => void): void;
  setActiveLeaf(leaf: TLeaf, params?: { focus?: boolean }): void;
  revealLeaf?(leaf: TLeaf): Promise<void>;
  getLeaf(newLeaf: boolean): TLeaf;
}

export interface OpenNoteOptions<TLeaf extends OpenNoteLeafLike<TFile>, TFile> {
  workspace: OpenNoteWorkspaceLike<TLeaf, TFile>;
  file: TFile;
  notePath: string;
  hasExcalidrawPlugin: boolean;
}

export type OpenNoteMode = 'reused-excalidraw' | 'opened-excalidraw' | 'fallback-open-file';

export interface OpenNoteResult<TLeaf> {
  leaf: TLeaf;
  mode: OpenNoteMode;
  /** Set when Excalidraw was attempted but fallback leaf.openFile was used instead. */
  error?: string;
}

function leafViewType<TFile>(leaf: OpenNoteLeafLike<TFile>): string | undefined {
  const direct = leaf.view?.getViewType?.();
  if (typeof direct === 'string' && direct.length > 0) return direct;
  try {
    const vs = leaf.getViewState?.();
    if (vs && typeof vs.type === 'string') return vs.type;
  } catch {
    /* ignore */
  }
  return undefined;
}

function leafMatchesNote<TFile>(leaf: OpenNoteLeafLike<TFile>, notePath: string): boolean {
  let stateType: string | undefined;
  let stateFile: unknown;
  try {
    const vs = leaf.getViewState?.();
    stateType = vs?.type;
    stateFile = vs?.state?.file;
  } catch {
    /* ignore */
  }
  // Deferred or loaded Excalidraw leaf: viewState already carries type + file.
  if (stateType === 'excalidraw' && typeof stateFile === 'string' && stateFile === notePath) return true;
  const filePath = leaf.view?.file?.path;
  if (typeof filePath === 'string' && filePath === notePath) {
    const viewType = leaf.view?.getViewType?.();
    // Reuse only if this leaf is (or is transitioning to) an Excalidraw view;
    // never treat a plain Markdown view of the same note as an Excalidraw leaf.
    if (viewType === 'excalidraw' || stateType === 'excalidraw') return true;
  }
  return false;
}

/**
 * Focus/open `notePath` in an Excalidraw leaf (`type: 'excalidraw'`,
 * `state: { file: notePath }`) when the Excalidraw plugin is available.
 */
export async function openNoteInExcalidraw<TLeaf extends OpenNoteLeafLike<TFile>, TFile>(
  opts: OpenNoteOptions<TLeaf, TFile>,
): Promise<OpenNoteResult<TLeaf>> {
  const { workspace, file, notePath, hasExcalidrawPlugin } = opts;

  // Reuse/focus an already-open Excalidraw leaf for this note. Check both
  // getLeavesOfType (loaded views) and all leaves (deferred views may not be
  // reported by getLeavesOfType until initialized).
  const candidates: TLeaf[] = [];
  const seen = new Set<TLeaf>();
  const addCandidate = (leaf: TLeaf | null | undefined) => {
    if (!leaf || seen.has(leaf)) return;
    seen.add(leaf);
    candidates.push(leaf);
  };
  try {
    for (const leaf of workspace.getLeavesOfType('excalidraw')) addCandidate(leaf);
  } catch {
    /* ignore cache lookup failure */
  }
  if (workspace.iterateAllLeaves) {
    try {
      workspace.iterateAllLeaves((leaf) => addCandidate(leaf));
    } catch {
      /* ignore workspace scan failure */
    }
  }
  for (const leaf of candidates) {
    if (!leafMatchesNote(leaf, notePath)) continue;
    workspace.setActiveLeaf(leaf, { focus: true });
    if (workspace.revealLeaf) {
      try {
        await workspace.revealLeaf(leaf);
      } catch {
        /* focusing already happened */
      }
    }
    return { leaf, mode: 'reused-excalidraw' };
  }

  const leaf = workspace.getLeaf(true);
  if (hasExcalidrawPlugin) {
    try {
      await leaf.setViewState({ type: 'excalidraw', state: { file: notePath }, active: true });
      const actual = leafViewType(leaf);
      if (actual !== 'excalidraw') throw new Error(`expected excalidraw view, got ${actual ?? 'unknown'}`);
      workspace.setActiveLeaf(leaf, { focus: true });
      return { leaf, mode: 'opened-excalidraw' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        await leaf.openFile(file, { active: true });
        return { leaf, mode: 'fallback-open-file', error: message };
      } catch (fallbackErr) {
        const fallbackMessage = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        throw new Error(`failed to open Excalidraw view (${message}) and fallback openFile (${fallbackMessage})`);
      }
    }
  }

  await leaf.openFile(file, { active: true });
  return { leaf, mode: 'fallback-open-file' };
}
