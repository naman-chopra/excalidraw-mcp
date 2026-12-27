// Crash-safe file writes: temp file in the same directory, fsync, atomic
// rename, then fsync of the directory. Previous contents are kept in a
// `.backups/` sibling directory (bounded ring) for manual recovery.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export interface AtomicWriteOptions {
  /** Keep a backup of the previous file content (default true). */
  backup?: boolean;
  /** Max backups kept per file (default 5). */
  maxBackups?: number;
  /** Backup directory name relative to the file's directory (default ".backups"). */
  backupDirName?: string;
  /** Optional hook for tests: called before rename to simulate crashes. */
  beforeRename?: (tmpPath: string, finalPath: string) => void | Promise<void>;
  /** Create parent directories if needed (default true). */
  mkdir?: boolean;
}

export interface AtomicWriteResult {
  path: string;
  bytes: number;
  mtimeMs: number;
  backupPath?: string;
}

export async function atomicWriteFile(finalPath: string, data: string | Uint8Array, opts: AtomicWriteOptions = {}): Promise<AtomicWriteResult> {
  const dir = path.dirname(finalPath);
  if (opts.mkdir !== false) await fsp.mkdir(dir, { recursive: true });
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);

  let backupPath: string | undefined;
  if (opts.backup !== false) {
    try {
      const prev = await fsp.readFile(finalPath);
      const bdir = path.join(dir, opts.backupDirName ?? '.backups');
      await fsp.mkdir(bdir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      backupPath = path.join(bdir, `${path.basename(finalPath)}.${stamp}.${crypto.randomBytes(3).toString('hex')}.bak`);
      await fsp.writeFile(backupPath, prev, { mode: 0o600 });
      // Trim old backups for this file.
      const prefix = `${path.basename(finalPath)}.`;
      const entries = (await fsp.readdir(bdir)).filter((e) => e.startsWith(prefix) && e.endsWith('.bak')).sort();
      const max = Math.max(1, opts.maxBackups ?? 5);
      for (const old of entries.slice(0, Math.max(0, entries.length - max))) {
        await fsp.rm(path.join(bdir, old), { force: true });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  const tmpPath = path.join(dir, `.${path.basename(finalPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(tmpPath, 'wx', 0o600);
    await fh.writeFile(buf);
    await fh.sync();
    await fh.close();
    fh = undefined;
    if (opts.beforeRename) await opts.beforeRename(tmpPath, finalPath);
    await fsp.rename(tmpPath, finalPath);
  } catch (err) {
    if (fh) {
      try {
        await fh.close();
      } catch {
        /* ignore */
      }
    }
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
  // Best-effort directory fsync so the rename itself is durable.
  try {
    const dh = await fsp.open(dir, 'r');
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
  } catch {
    /* not supported on every platform/filesystem */
  }
  const st = await fsp.stat(finalPath);
  return { path: finalPath, bytes: st.size, mtimeMs: st.mtimeMs, ...(backupPath ? { backupPath } : {}) };
}

/** Remove stale temp files left behind by a crashed process. */
export async function cleanupStaleTemps(dir: string, maxAgeMs = 60 * 60 * 1000): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return 0;
  }
  const now = Date.now();
  for (const name of entries) {
    if (!/^\..+\.\d+\.[0-9a-f]+\.tmp$/.test(name)) continue;
    const p = path.join(dir, name);
    try {
      const st = await fsp.stat(p);
      if (now - st.mtimeMs > maxAgeMs) {
        await fsp.rm(p, { force: true });
        removed++;
      }
    } catch {
      /* ignore */
    }
  }
  return removed;
}

export function statSafe(p: string): fs.Stats | undefined {
  try {
    return fs.statSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
    throw err;
  }
}

/** Write a JSON file atomically with 0600 permissions (secrets/config). */
export async function writePrivateJson(p: string, value: unknown): Promise<void> {
  const dir = path.dirname(p);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await atomicWriteFile(p, JSON.stringify(value, null, 2) + '\n', { backup: false });
  await fsp.chmod(p, 0o600).catch(() => undefined);
}
