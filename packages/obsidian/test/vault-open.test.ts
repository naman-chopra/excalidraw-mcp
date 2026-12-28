import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  VaultFileNotIndexedError,
  ensureVaultFile,
  isAlreadyExistsError,
  type VaultFileDeps,
} from '../src/vault-open.ts';

interface FakeFile {
  path: string;
  content: string;
}

test('vault-open: indexed file is returned without disk checks or creation', async () => {
  let adapterCalls = 0;
  let createCalls = 0;
  const file: FakeFile = { path: 'notes/a.excalidraw.md', content: 'indexed' };
  const deps: VaultFileDeps<FakeFile> = {
    getFile: (p) => (p === file.path ? file : null),
    adapterExists: async () => {
      adapterCalls++;
      return true;
    },
    create: async () => {
      createCalls++;
      return file;
    },
    sleep: async () => undefined,
    now: () => 0,
  };
  const res = await ensureVaultFile(deps, file.path, { content: 'new' });
  assert.equal(res.file, file);
  assert.equal(res.created, false);
  assert.equal(res.waitedMs, 0);
  assert.equal(adapterCalls, 0);
  assert.equal(createCalls, 0);
});

test('vault-open: file exists on disk but not yet indexed -> waits for TFile instead of creating', async () => {
  const path = 'Plugin Sync Test.excalidraw.md';
  let clock = 0;
  let getCalls = 0;
  let adapterCalls = 0;
  let createCalls = 0;
  const file: FakeFile = { path, content: 'daemon content' };
  const deps: VaultFileDeps<FakeFile> = {
    getFile: () => {
      getCalls++;
      // Not visible initially, appears in vault cache after polling.
      return getCalls >= 3 ? file : null;
    },
    adapterExists: async () => {
      adapterCalls++;
      return true;
    },
    create: async () => {
      createCalls++;
      throw new Error('File already exists.');
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  const res = await ensureVaultFile(deps, path, { content: 'replacement', timeoutMs: 500, intervalMs: 50 });
  assert.equal(res.file, file);
  assert.equal(res.created, false);
  assert.equal(res.waitedMs, 50);
  assert.equal(res.file.content, 'daemon content');
  assert.equal(adapterCalls, 1);
  assert.equal(createCalls, 0);
  assert.ok(getCalls >= 3);
});

test('vault-open: truly new file is created via vault API with content', async () => {
  const path = 'fresh.excalidraw.md';
  let clock = 0;
  let createCalls = 0;
  let adapterCalls = 0;
  let stored: FakeFile | null = null;
  const deps: VaultFileDeps<FakeFile> = {
    getFile: () => stored,
    adapterExists: async () => {
      adapterCalls++;
      return false;
    },
    create: async (p, content) => {
      createCalls++;
      stored = { path: p, content };
      return stored;
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  const res = await ensureVaultFile(deps, path, { content: 'hello' });
  assert.equal(res.created, true);
  assert.equal(res.waitedMs, 0);
  assert.equal(res.file.path, path);
  assert.equal(res.file.content, 'hello');
  assert.equal(createCalls, 1);
  assert.equal(adapterCalls, 1);
});

test('vault-open: create returns before vault cache exposes file -> waits and returns created file', async () => {
  const path = 'slow-index.excalidraw.md';
  let clock = 0;
  let getCalls = 0;
  let stored: FakeFile | null = null;
  const deps: VaultFileDeps<FakeFile> = {
    getFile: () => {
      getCalls++;
      return getCalls >= 4 ? stored : null;
    },
    adapterExists: async () => false,
    create: async (p, content) => {
      stored = { path: p, content };
      return null;
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  const res = await ensureVaultFile(deps, path, { content: 'created', timeoutMs: 500, intervalMs: 25 });
  assert.equal(res.created, true);
  assert.equal(res.file.path, path);
  assert.equal(res.file.content, 'created');
  assert.ok(res.waitedMs > 0);
});

test('vault-open: create races with external writer ("File already exists.") -> waits and returns existing file', async () => {
  const path = 'race.excalidraw.md';
  let clock = 0;
  let getCalls = 0;
  let createCalls = 0;
  let stored: FakeFile | null = null;
  const external: FakeFile = { path, content: 'created by daemon' };
  const deps: VaultFileDeps<FakeFile> = {
    getFile: () => {
      getCalls++;
      return getCalls >= 3 ? stored : null;
    },
    adapterExists: async () => false,
    create: async () => {
      createCalls++;
      // External file now exists on disk and becomes indexed a poll later.
      stored = external;
      throw new Error('File already exists.');
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  const res = await ensureVaultFile(deps, path, { content: 'ours', timeoutMs: 500, intervalMs: 50 });
  assert.equal(res.created, false);
  assert.equal(res.file, external);
  assert.equal(res.file.content, 'created by daemon');
  assert.equal(createCalls, 1);
  assert.ok(res.waitedMs > 0);
});

test('vault-open: file on disk never indexed times out without calling create', async () => {
  const path = 'never-indexed.excalidraw.md';
  let clock = 0;
  let createCalls = 0;
  let getCalls = 0;
  const deps: VaultFileDeps<FakeFile> = {
    getFile: () => {
      getCalls++;
      return null;
    },
    adapterExists: async () => true,
    create: async () => {
      createCalls++;
      return { path, content: 'x' };
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  await assert.rejects(
    () => ensureVaultFile(deps, path, { content: 'new', timeoutMs: 200, intervalMs: 50 }),
    (err: unknown) => {
      assert.ok(err instanceof VaultFileNotIndexedError);
      assert.equal(err.path, path);
      assert.equal(err.timeoutMs, 200);
      assert.match(err.message, /did not index/);
      return true;
    },
  );
  assert.equal(createCalls, 0);
  assert.equal(clock, 200);
  assert.ok(getCalls >= 1);
});

test('vault-open: unrelated create errors are rethrown; already-exists detection covers codes', async () => {
  const deps: VaultFileDeps<FakeFile> = {
    getFile: () => null,
    adapterExists: async () => false,
    create: async () => {
      throw new Error('disk full');
    },
    sleep: async () => undefined,
    now: () => 0,
  };
  await assert.rejects(() => ensureVaultFile(deps, 'x.excalidraw.md', { content: 'x', timeoutMs: 50 }), /disk full/);
  assert.equal(isAlreadyExistsError(new Error('File already exists.')), true);
  assert.equal(isAlreadyExistsError({ code: 'EEXIST' }), true);
  assert.equal(isAlreadyExistsError({ code: 'FILE_ALREADY_EXISTS' }), true);
  assert.equal(isAlreadyExistsError(new Error('permission denied')), false);
  assert.equal(isAlreadyExistsError(null), false);
});
