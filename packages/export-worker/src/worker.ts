// Export worker process: forked lazily by the daemon's ExportPool, renders one
// job at a time over the IPC channel, then exits after an idle period so the
// daemon's resident memory stays low. No Chromium / Playwright involved.
import type { ExcalScene } from '@excalidraw-mcp/core';
import { renderSceneToSvg, type SvgRenderOptions } from './render-svg.ts';
import { renderSceneToPng, type PngRenderOptions } from './render-png.ts';

interface RenderJob {
  type: 'render';
  id: number;
  format: 'svg' | 'png';
  scene: ExcalScene;
  options?: {
    scale?: number;
    padding?: number;
    background?: string;
    embedFonts?: boolean;
    maxDimension?: number;
    scaleMax?: number;
    dark?: boolean;
    clip?: { x: number; y: number; w: number; h: number };
    systemFonts?: boolean;
  };
}

const idleMs = (() => {
  const n = Number(process.env.EXCALIDRAW_MCP_WORKER_IDLE_MS);
  return Number.isFinite(n) && n > 0 ? n : 45_000;
})();

let idleTimer: NodeJS.Timeout | undefined;
let busy = false;

function scheduleIdleExit(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!busy) process.exit(0);
  }, idleMs);
}

function handle(job: RenderJob): void {
  busy = true;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  try {
    if (!job || typeof job !== 'object' || job.type !== 'render' || typeof job.id !== 'number') {
      throw new Error('Invalid worker message');
    }
    if (!job.scene || !Array.isArray(job.scene.elements)) throw new Error('Missing scene.elements');
    const opts: SvgRenderOptions & PngRenderOptions = {
      ...(job.options?.padding !== undefined ? { padding: job.options.padding } : {}),
      ...(job.options?.background ? { background: job.options.background } : {}),
      ...(job.options?.embedFonts !== undefined ? { embedFonts: job.options.embedFonts } : {}),
      ...(job.options?.maxDimension !== undefined ? { maxDimension: job.options.maxDimension } : {}),
      ...(job.options?.scale !== undefined ? { scale: job.options.scale } : {}),
      ...(job.options?.scaleMax !== undefined ? { scaleMax: job.options.scaleMax } : {}),
      ...(job.options?.dark !== undefined ? { dark: job.options.dark } : {}),
      ...(job.options?.clip !== undefined ? { clip: job.options.clip } : {}),
      ...(job.options?.systemFonts !== undefined ? { systemFonts: job.options.systemFonts } : {}),
    };
    if (job.format === 'svg') {
      const res = renderSceneToSvg(job.scene, opts);
      const result = {
        svg: res.svg,
        width: res.width,
        height: res.height,
        bytes: Buffer.byteLength(res.svg, 'utf8'),
        warnings: res.warnings,
      };
      send({ type: 'result', id: job.id, ok: true, result });
    } else if (job.format === 'png') {
      const res = renderSceneToPng(job.scene, opts);
      send({ type: 'result', id: job.id, ok: true, result: res });
    } else {
      throw new Error(`Unsupported format: ${String((job as { format?: unknown }).format)}`);
    }
  } catch (err) {
    send({ type: 'result', id: job.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  } finally {
    busy = false;
    scheduleIdleExit();
  }
}

function send(msg: unknown): void {
  if (typeof process.send === 'function' && process.connected) {
    try {
      process.send(msg);
    } catch {
      /* parent gone */
    }
  }
}

process.on('message', (msg: unknown) => {
  if (!msg || typeof msg !== 'object') return;
  handle(msg as RenderJob);
});

process.on('disconnect', () => {
  // Parent is gone; no reason to linger.
  process.exit(0);
});

process.on('uncaughtException', (err) => {
  send({ type: 'result', id: -1, ok: false, error: `worker uncaught: ${err.message}` });
  process.exit(1);
});

process.on('unhandledRejection', (err) => {
  send({ type: 'result', id: -1, ok: false, error: `worker rejection: ${err instanceof Error ? err.message : String(err)}` });
  process.exit(1);
});

scheduleIdleExit();
