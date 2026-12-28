// Vault file resolution helper for open/apply paths. Obsidian's vault cache
// can lag behind files created directly on disk by the daemon (or another
// process): getAbstractFileByPath may return undefined even though the file
// exists, so vault.create would throw "File already exists.". Wait briefly for
// the vault indexer to surface the file instead of attempting a duplicate create.

export interface VaultFileDeps<T> {
  getFile(path: string): T | null | undefined;
  adapterExists(path: string): Promise<boolean>;
  create(path: string, content: string): Promise<T | null | undefined>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface EnsureVaultFileOptions {
  /** Content used only when the file truly does not exist yet. */
  content: string;
  timeoutMs?: number;
  intervalMs?: number;
}

export interface EnsureVaultFileResult<T> {
  file: T;
  created: boolean;
  waitedMs: number;
}

export class VaultFileNotIndexedError extends Error {
  readonly path: string;
  readonly timeoutMs: number;

  constructor(path: string, timeoutMs: number) {
    super(`Vault did not index "${path}" within ${timeoutMs} ms even though it exists on disk`);
    this.name = 'VaultFileNotIndexedError';
    this.path = path;
    this.timeoutMs = timeoutMs;
  }
}

export function isAlreadyExistsError(err: unknown): boolean {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && /^(EEXIST|FILE_ALREADY_EXISTS)$/i.test(code)) return true;
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /already exists/i.test(message);
}

async function waitForIndexed<T>(
  deps: Pick<VaultFileDeps<T>, 'getFile' | 'sleep' | 'now'>,
  path: string,
  start: number,
  timeoutMs: number,
  intervalMs: number,
): Promise<T | null> {
  const immediate = deps.getFile(path);
  if (immediate) return immediate;
  const deadline = start + timeoutMs;
  while (deps.now() < deadline) {
    const remaining = deadline - deps.now();
    if (remaining <= 0) break;
    await deps.sleep(Math.min(intervalMs, Math.max(1, remaining)));
    const found = deps.getFile(path);
    if (found) return found;
  }
  return deps.getFile(path) ?? null;
}

/**
 * Return the indexed TFile-like object for `path`, creating it with `content`
 * only when it does not exist on disk. If the file exists on disk but is not
 * indexed yet, poll until it appears; if creation races with an external
 * writer ("File already exists."), wait for that file instead of failing.
 */
export async function ensureVaultFile<T>(deps: VaultFileDeps<T>, path: string, opts: EnsureVaultFileOptions): Promise<EnsureVaultFileResult<T>> {
  const timeoutMs = Math.max(0, opts.timeoutMs ?? 2000);
  const intervalMs = Math.max(1, opts.intervalMs ?? 50);
  const start = deps.now();

  const initial = deps.getFile(path);
  if (initial) return { file: initial, created: false, waitedMs: 0 };

  let existsOnDisk = false;
  try {
    existsOnDisk = await deps.adapterExists(path);
  } catch {
    existsOnDisk = false;
  }
  if (existsOnDisk) {
    const file = await waitForIndexed(deps, path, start, timeoutMs, intervalMs);
    if (file) return { file, created: false, waitedMs: Math.max(0, deps.now() - start) };
    throw new VaultFileNotIndexedError(path, timeoutMs);
  }

  try {
    const created = await deps.create(path, opts.content);
    if (created) return { file: created, created: true, waitedMs: Math.max(0, deps.now() - start) };
    // Vault reported success but has not exposed the new file yet.
    const createWaitMs = Math.min(timeoutMs, 1000);
    const file = await waitForIndexed(deps, path, start, createWaitMs, intervalMs);
    if (file) return { file, created: true, waitedMs: Math.max(0, deps.now() - start) };
    throw new VaultFileNotIndexedError(path, createWaitMs);
  } catch (err) {
    if (err instanceof VaultFileNotIndexedError) throw err;
    if (!isAlreadyExistsError(err)) throw err;
    // Race: file appeared between adapterExists and create (e.g. daemon direct write).
    const file = await waitForIndexed(deps, path, start, timeoutMs, intervalMs);
    if (file) return { file, created: false, waitedMs: Math.max(0, deps.now() - start) };
    throw new VaultFileNotIndexedError(path, timeoutMs);
  }
}
