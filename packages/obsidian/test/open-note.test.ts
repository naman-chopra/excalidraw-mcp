import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  openNoteInExcalidraw,
  type OpenNoteLeafLike,
  type OpenNoteViewState,
  type OpenNoteWorkspaceLike,
} from '../src/open-note.ts';

interface FakeFile {
  path: string;
}

interface LeafOptions {
  path?: string;
  viewType?: string;
  stateOverride?: OpenNoteViewState | null;
  setViewStateError?: Error;
  afterSetViewType?: string;
  openFileError?: Error;
}

class FakeLeaf implements OpenNoteLeafLike<FakeFile> {
  view: { file?: FakeFile | null; getViewType?: () => string } | null;
  setViewStateCalls: Array<{ type: string; state?: Record<string, unknown>; active?: boolean }> = [];
  openFileCalls: Array<{ file: FakeFile; active?: boolean }> = [];
  private readonly stateOverride?: OpenNoteViewState | null;
  private readonly setViewStateError?: Error;
  private readonly afterSetViewType?: string;
  private readonly openFileError?: Error;

  constructor(opts: LeafOptions = {}) {
    this.stateOverride = opts.stateOverride;
    this.setViewStateError = opts.setViewStateError;
    this.afterSetViewType = opts.afterSetViewType;
    this.openFileError = opts.openFileError;
    if (opts.path && opts.viewType) {
      const viewType = opts.viewType;
      this.view = { file: { path: opts.path }, getViewType: () => viewType };
    } else {
      this.view = null;
    }
  }

  getViewState(): OpenNoteViewState | null | undefined {
    if (this.stateOverride !== undefined) return this.stateOverride;
    if (!this.view) return null;
    return { type: this.view.getViewType?.(), state: { file: this.view.file?.path } };
  }

  async setViewState(viewState: { type: string; state?: Record<string, unknown>; active?: boolean }): Promise<void> {
    this.setViewStateCalls.push(viewState);
    if (this.setViewStateError) throw this.setViewStateError;
    const path = typeof viewState.state?.file === 'string' ? viewState.state.file : '';
    const viewType = this.afterSetViewType ?? viewState.type;
    this.view = { file: { path }, getViewType: () => viewType };
  }

  async openFile(file: FakeFile, openState?: { active?: boolean }): Promise<void> {
    this.openFileCalls.push({ file, active: openState?.active });
    if (this.openFileError) throw this.openFileError;
    this.view = { file, getViewType: () => 'markdown' };
  }
}

class FakeWorkspace implements OpenNoteWorkspaceLike<FakeLeaf, FakeFile> {
  readonly excalidrawLeaves: FakeLeaf[];
  readonly newLeaf: FakeLeaf;
  readonly allLeaves: FakeLeaf[];
  activeLeaf: FakeLeaf | null = null;
  activeFocus = false;
  readonly revealed: FakeLeaf[] = [];
  readonly getLeafCalls: boolean[] = [];
  readonly iterateCalls: number = 0;

  constructor(excalidrawLeaves: FakeLeaf[], newLeaf: FakeLeaf, allLeaves: FakeLeaf[] = excalidrawLeaves) {
    this.excalidrawLeaves = excalidrawLeaves;
    this.newLeaf = newLeaf;
    this.allLeaves = allLeaves;
  }

  getLeavesOfType(viewType: string): FakeLeaf[] {
    return viewType === 'excalidraw' ? this.excalidrawLeaves : [];
  }

  iterateAllLeaves(callback: (leaf: FakeLeaf) => void): void {
    for (const leaf of this.allLeaves) callback(leaf);
  }

  setActiveLeaf(leaf: FakeLeaf, params?: { focus?: boolean }): void {
    this.activeLeaf = leaf;
    this.activeFocus = !!params?.focus;
  }

  async revealLeaf(leaf: FakeLeaf): Promise<void> {
    this.revealed.push(leaf);
  }

  getLeaf(newLeaf: boolean): FakeLeaf {
    this.getLeafCalls.push(newLeaf);
    return this.newLeaf;
  }
}

test('open-note: reuses and focuses an existing Excalidraw leaf for the same note', async () => {
  const notePath = 'Plugin Sync Test.excalidraw.md';
  const other = new FakeLeaf({ path: 'Other.excalidraw.md', viewType: 'excalidraw' });
  const existing = new FakeLeaf({ path: notePath, viewType: 'excalidraw' });
  const newLeaf = new FakeLeaf();
  const ws = new FakeWorkspace([other, existing], newLeaf);
  const res = await openNoteInExcalidraw({
    workspace: ws,
    file: { path: notePath },
    notePath,
    hasExcalidrawPlugin: true,
  });
  assert.equal(res.mode, 'reused-excalidraw');
  assert.equal(res.leaf, existing);
  assert.equal(res.error, undefined);
  assert.equal(ws.activeLeaf, existing);
  assert.equal(ws.activeFocus, true);
  assert.deepEqual(ws.revealed, [existing]);
  assert.equal(ws.getLeafCalls.length, 0);
  assert.equal(existing.setViewStateCalls.length, 0);
  assert.equal(existing.openFileCalls.length, 0);
  assert.equal(newLeaf.setViewStateCalls.length, 0);
});

test('open-note: reuses deferred Excalidraw leaf matched via getViewState file path', async () => {
  const notePath = 'deferred.excalidraw.md';
  const deferred = new FakeLeaf({ stateOverride: { type: 'excalidraw', state: { file: notePath } } });
  const newLeaf = new FakeLeaf();
  const ws = new FakeWorkspace([deferred], newLeaf);
  const res = await openNoteInExcalidraw({
    workspace: ws,
    file: { path: notePath },
    notePath,
    hasExcalidrawPlugin: true,
  });
  assert.equal(res.mode, 'reused-excalidraw');
  assert.equal(res.leaf, deferred);
  assert.equal(ws.activeLeaf, deferred);
  assert.equal(ws.getLeafCalls.length, 0);
});

test('open-note: finds deferred Excalidraw leaf via iterateAllLeaves even when getLeavesOfType omits it', async () => {
  const notePath = 'deferred-hidden.excalidraw.md';
  const deferred = new FakeLeaf({ stateOverride: { type: 'excalidraw', state: { file: notePath } } });
  const newLeaf = new FakeLeaf();
  const ws = new FakeWorkspace([], newLeaf, [deferred]);
  const res = await openNoteInExcalidraw({
    workspace: ws,
    file: { path: notePath },
    notePath,
    hasExcalidrawPlugin: true,
  });
  assert.equal(res.mode, 'reused-excalidraw');
  assert.equal(res.leaf, deferred);
  assert.equal(ws.activeLeaf, deferred);
  assert.equal(ws.activeFocus, true);
  assert.equal(ws.getLeafCalls.length, 0);
  assert.equal(newLeaf.setViewStateCalls.length, 0);
});

test('open-note: ignores a markdown leaf for the same note and opens a new Excalidraw leaf', async () => {
  const notePath = 'Excalidraw/Markdown View.excalidraw.md';
  const markdownLeaf = new FakeLeaf({ path: notePath, viewType: 'markdown' });
  const newLeaf = new FakeLeaf();
  const ws = new FakeWorkspace([], newLeaf, [markdownLeaf]);
  const res = await openNoteInExcalidraw({
    workspace: ws,
    file: { path: notePath },
    notePath,
    hasExcalidrawPlugin: true,
  });
  assert.equal(res.mode, 'opened-excalidraw');
  assert.equal(res.leaf, newLeaf);
  assert.deepEqual(newLeaf.setViewStateCalls, [{ type: 'excalidraw', state: { file: notePath }, active: true }]);
  assert.equal(ws.activeLeaf, newLeaf);
  assert.equal(ws.revealed.includes(markdownLeaf), false);
  assert.equal(markdownLeaf.setViewStateCalls.length, 0);
});

test('open-note: opens new leaf with type excalidraw + file state when Excalidraw plugin is available', async () => {
  const notePath = 'Excalidraw/New.excalidraw.md';
  const other = new FakeLeaf({ path: 'Excalidraw/Other.excalidraw.md', viewType: 'excalidraw' });
  const newLeaf = new FakeLeaf();
  const ws = new FakeWorkspace([other], newLeaf);
  const res = await openNoteInExcalidraw({
    workspace: ws,
    file: { path: notePath },
    notePath,
    hasExcalidrawPlugin: true,
  });
  assert.equal(res.mode, 'opened-excalidraw');
  assert.equal(res.leaf, newLeaf);
  assert.equal(res.error, undefined);
  assert.deepEqual(newLeaf.setViewStateCalls, [{ type: 'excalidraw', state: { file: notePath }, active: true }]);
  assert.equal(newLeaf.openFileCalls.length, 0);
  assert.equal(newLeaf.view?.getViewType?.(), 'excalidraw');
  assert.deepEqual(ws.getLeafCalls, [true]);
  assert.equal(ws.activeLeaf, newLeaf);
  assert.equal(ws.activeFocus, true);
  // Existing Excalidraw leaf for another note is not hijacked.
  assert.equal(ws.activeLeaf === other, false);
});

test('open-note: falls back to openFile when setViewState throws', async () => {
  const notePath = 'Fallback.excalidraw.md';
  const newLeaf = new FakeLeaf({ setViewStateError: new Error('Unknown view type: excalidraw') });
  const ws = new FakeWorkspace([], newLeaf);
  const file = { path: notePath };
  const res = await openNoteInExcalidraw({ workspace: ws, file, notePath, hasExcalidrawPlugin: true });
  assert.equal(res.mode, 'fallback-open-file');
  assert.equal(res.leaf, newLeaf);
  assert.match(res.error ?? '', /Unknown view type/);
  assert.equal(newLeaf.setViewStateCalls.length, 1);
  assert.deepEqual(newLeaf.openFileCalls, [{ file, active: true }]);
  assert.equal(newLeaf.view?.getViewType?.(), 'markdown');
});

test('open-note: falls back when setViewState resolves but does not attach an excalidraw view', async () => {
  const notePath = 'WrongView.excalidraw.md';
  const newLeaf = new FakeLeaf({ afterSetViewType: 'markdown' });
  const ws = new FakeWorkspace([], newLeaf);
  const res = await openNoteInExcalidraw({
    workspace: ws,
    file: { path: notePath },
    notePath,
    hasExcalidrawPlugin: true,
  });
  assert.equal(res.mode, 'fallback-open-file');
  assert.match(res.error ?? '', /expected excalidraw view, got markdown/);
  assert.equal(newLeaf.openFileCalls.length, 1);
  assert.equal(newLeaf.view?.getViewType?.(), 'markdown');
});

test('open-note: falls back to openFile without attempting Excalidraw when plugin is absent', async () => {
  const notePath = 'Plain.excalidraw.md';
  const newLeaf = new FakeLeaf();
  const ws = new FakeWorkspace([], newLeaf);
  const file = { path: notePath };
  const res = await openNoteInExcalidraw({ workspace: ws, file, notePath, hasExcalidrawPlugin: false });
  assert.equal(res.mode, 'fallback-open-file');
  assert.equal(res.error, undefined);
  assert.equal(newLeaf.setViewStateCalls.length, 0);
  assert.deepEqual(newLeaf.openFileCalls, [{ file, active: true }]);
});

test('open-note: reports combined error if both Excalidraw view and fallback openFile fail', async () => {
  const notePath = 'Broken.excalidraw.md';
  const newLeaf = new FakeLeaf({
    setViewStateError: new Error('no excalidraw'),
    openFileError: new Error('no file'),
  });
  const ws = new FakeWorkspace([], newLeaf);
  await assert.rejects(
    () => openNoteInExcalidraw({ workspace: ws, file: { path: notePath }, notePath, hasExcalidrawPlugin: true }),
    /failed to open Excalidraw view \(no excalidraw\) and fallback openFile \(no file\)/,
  );
});
