// Lazy export worker: spawned on the first export, concurrency 1, idle-exits
// after `export.idleMs` (the worker enforces its own idle timer; the pool also
// enforces request timeouts, aborts and respawns after crashes).
import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError, type ExcalScene } from '@excalidraw-mcp/core';
import type { ServerConfig } from './config.ts';
import { defaultWorkerPath } from './config.ts';
import type { Logger } from './logger.ts';

export interface RenderRequest {
  format: 'svg' | 'png';
  scene: ExcalScene;
  scale?: number;
  padding?: number;
  background?: string;
  embedFonts?: boolean;
  dark?: boolean;
  clip?: { x: number; y: number; w: number; h: number };
  systemFonts?: boolean;
}

export interface RenderResult {
  svg?: string;
  png?: Buffer;
  width: number;
  height: number;
  bytes: number;
  warnings?: string[];
}

interface Pending {
  id: number;
  req: RenderRequest;
  resolve: (r: RenderResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  cleanup?: () => void;
}

export interface ExportPoolStats {
  spawned: number;
  completed: number;
  failed: number;
  running: boolean;
  queued: number;
}

export function resolveWorkerPath(cfg: ServerConfig, log?: Logger): string {
  const candidates: string[] = [];
  if (cfg.export.workerPath) candidates.push(path.resolve(cfg.export.workerPath));
  if (process.env.EXCALIDRAW_MCP_WORKER) candidates.push(path.resolve(process.env.EXCALIDRAW_MCP_WORKER));
  const auto = defaultWorkerPath();
  if (auto) candidates.push(auto);
  const here = path.dirname(fileURLToPath(import.meta.url));
  candidates.push(path.resolve(here, '../../export-worker/src/worker.ts'));
  candidates.push(path.resolve(here, '../../../export-worker/src/worker.ts'));
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      if (c !== candidates[0]) log?.debug('export worker resolved', { path: c });
      return c;
    }
  }
  throw new ToolError('export_unavailable', 'Export worker bundle not found. Run "npm run build" or set export.workerPath.', 500);
}

export class ExportPool {
  private child?: ChildProcess;
  private queue: Pending[] = [];
  private current?: Pending;
  private nextId = 1;
  private disposed = false;
  private stats: ExportPoolStats = { spawned: 0, completed: 0, failed: 0, running: false, queued: 0 };

  constructor(
    private readonly cfg: ServerConfig,
    private readonly log: Logger,
  ) {}

  getStats(): ExportPoolStats {
    return { ...this.stats, running: !!this.child, queued: this.queue.length };
  }

  private spawn(): ChildProcess {
    const workerPath = resolveWorkerPath(this.cfg, this.log);
    const execArgv = ['--max-old-space-size=256'];
    if (workerPath.endsWith('.ts')) execArgv.push('--import', 'tsx');
    const child = fork(workerPath, [], {
      execArgv,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      serialization: 'advanced',
      env: {
        ...process.env,
        EXCALIDRAW_MCP_WORKER_IDLE_MS: String(this.cfg.export.idleMs),
        EXCALIDRAW_MCP_WORKER_FONTS: path.resolve(path.dirname(workerPath), '../fonts'),
      },
    });
    child.on('message', (msg: any) => this.onMessage(child, msg));
    child.on('error', (err) => this.onChildGone(child, `worker error: ${err.message}`));
    child.on('exit', (code, signal) => {
      const reason = signal ? `worker killed (${signal})` : `worker exited (code ${code})`;
      this.onChildGone(child, reason, true);
    });
    this.stats.spawned++;
    this.log.debug('export worker spawned', { pid: child.pid, workerPath });
    return child;
  }

  private onMessage(child: ChildProcess, msg: any): void {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'result' && typeof msg.id === 'number') {
      const pending = this.current;
      if (!pending || pending.id !== msg.id) return;
      clearTimeout(pending.timer);
      this.current = undefined;
      if (msg.ok) {
        const r = msg.result as RenderResult;
        this.stats.completed++;
        pending.resolve(r);
      } else {
        this.stats.failed++;
        pending.reject(new ToolError('export_failed', String(msg.error ?? 'Export failed').slice(0, 500), 500));
      }
      this.pump();
    }
  }

  private onChildGone(child: ChildProcess, reason: string, exited = false): void {
    if (this.child !== child) return;
    this.child = undefined;
    if (exited) this.log.debug('export worker exited', { reason });
    if (this.current) {
      const pending = this.current;
      this.current = undefined;
      clearTimeout(pending.timer);
      this.stats.failed++;
      pending.reject(new ToolError('export_failed', `Export worker stopped unexpectedly: ${reason}`, 500));
    }
    this.pump();
  }

  private pump(): void {
    if (this.disposed || this.current) return;
    const next = this.queue.shift();
    if (!next) return;
    if (!this.child) {
      try {
        this.child = this.spawn();
      } catch (err) {
        clearTimeout(next.timer);
        this.stats.failed++;
        next.reject(err as Error);
        return;
      }
    }
    this.current = next;
    const msg = {
      type: 'render',
      id: next.id,
      format: next.req.format,
      scene: next.req.scene,
      options: {
        scale: next.req.scale,
        padding: next.req.padding,
        background: next.req.background,
        embedFonts: next.req.embedFonts ?? this.cfg.export.embedFonts,
        maxDimension: this.cfg.export.maxDimension,
        scaleMax: this.cfg.export.scaleMax,
        ...(next.req.dark !== undefined ? { dark: next.req.dark } : {}),
        ...(next.req.clip !== undefined ? { clip: next.req.clip } : {}),
        ...(next.req.systemFonts !== undefined ? { systemFonts: next.req.systemFonts } : {}),
      },
    };
    try {
      this.child!.send(msg);
    } catch (err) {
      this.child?.kill('SIGKILL');
      this.onChildGone(this.child!, `send failed: ${(err as Error).message}`);
    }
  }

  /** Render a scene to SVG or PNG through the lazy worker. */
  render(req: RenderRequest, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<RenderResult> {
    if (this.disposed) return Promise.reject(new ToolError('export_failed', 'Exporter is shut down', 500));
    if (opts.signal?.aborted) return Promise.reject(new ToolError('aborted', 'Request aborted', 499));
    return new Promise<RenderResult>((resolve, reject) => {
      const timeoutMs = opts.timeoutMs ?? this.cfg.export.timeoutMs;
      const pending: Pending = {
        id: this.nextId++,
        req: req,
        resolve: (r) => {
          pending.cleanup?.();
          resolve(r);
        },
        reject: (e) => {
          pending.cleanup?.();
          reject(e);
        },
        timer: setTimeout(() => {
          // Timeout: remove from queue or kill the busy worker.
          if (this.current === pending) {
            this.log.warn('export worker timed out; killing', { timeoutMs });
            const child = this.child;
            this.child = undefined;
            this.current = undefined;
            this.stats.failed++;
            clearTimeout(pending.timer);
            pending.reject(new ToolError('export_timeout', `Export timed out after ${timeoutMs} ms`, 504));
            try {
              child?.kill('SIGKILL');
            } catch {
              /* ignore */
            }
            this.pump();
          } else {
            const idx = this.queue.indexOf(pending);
            if (idx >= 0) this.queue.splice(idx, 1);
            this.stats.failed++;
            pending.reject(new ToolError('export_timeout', `Export timed out after ${timeoutMs} ms`, 504));
          }
        }, timeoutMs),
        cleanup: undefined,
      };
      pending.timer.unref?.();
      if (opts.signal) {
        const onAbort = () => {
          if (this.current === pending) {
            const child = this.child;
            this.child = undefined;
            this.current = undefined;
            clearTimeout(pending.timer);
            pending.reject(new ToolError('aborted', 'Request aborted', 499));
            try {
              child?.kill('SIGKILL');
            } catch {
              /* ignore */
            }
            this.pump();
          } else {
            const idx = this.queue.indexOf(pending);
            if (idx >= 0) this.queue.splice(idx, 1);
            clearTimeout(pending.timer);
            pending.reject(new ToolError('aborted', 'Request aborted', 499));
          }
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
        pending.cleanup = () => opts.signal?.removeEventListener('abort', onAbort);
      }
      this.queue.push(pending);
      this.pump();
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const p of this.queue.splice(0)) {
      clearTimeout(p.timer);
      p.reject(new ToolError('export_failed', 'Exporter is shut down', 500));
    }
    if (this.current) {
      clearTimeout(this.current.timer);
      this.current.reject(new ToolError('export_failed', 'Exporter is shut down', 500));
      this.current = undefined;
    }
    const child = this.child;
    this.child = undefined;
    if (child && !child.killed) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
          resolve();
        }, 1500);
        t.unref?.();
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }
}
