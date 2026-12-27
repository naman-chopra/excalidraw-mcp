#!/usr/bin/env node
// Build all packages with esbuild. Run from the repository root:
//   node scripts/build.mjs            # everything
//   node scripts/build.mjs core       # just core
// Targets: core, daemon, worker, browser, obsidian.
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rel = (...p) => path.join(root, ...p);
const args = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const targets = args.length ? args : ['core', 'daemon', 'worker', 'browser', 'obsidian'];

const log = (msg) => process.stdout.write(`[build] ${msg}\n`);

async function sizeOf(file) {
  try {
    const s = await stat(file);
    return `${(s.size / 1024).toFixed(1)} kB`;
  } catch {
    return '?';
  }
}

async function buildCore() {
  const outdir = rel('packages/core/dist');
  await rm(outdir, { recursive: true, force: true });
  await build({
    absWorkingDir: root,
    entryPoints: ['packages/core/src/index.ts'],
    outfile: path.join(outdir, 'index.js'),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    mainFields: ['module', 'main'],
    logLevel: 'warning',
  });
  log(`core -> packages/core/dist/index.js (${await sizeOf(path.join(outdir, 'index.js'))})`);
}

async function buildDaemon() {
  const outdir = rel('packages/daemon/dist');
  await rm(outdir, { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });
  const common = {
    absWorkingDir: root,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    external: ['ws', '@resvg/resvg-js', 'bufferutil', 'utf-8-validate'],
    logLevel: 'warning',
  };
  await build({
    ...common,
    entryPoints: ['packages/daemon/src/cli.ts'],
    outfile: path.join(outdir, 'cli.js'),
  });
  await build({
    ...common,
    entryPoints: ['packages/daemon/src/index.ts'],
    outfile: path.join(outdir, 'index.js'),
  });
  try {
    const { chmod } = await import('node:fs/promises');
    await chmod(path.join(outdir, 'cli.js'), 0o755);
  } catch {
    /* ignore */
  }
  log(`daemon -> packages/daemon/dist/cli.js (${await sizeOf(path.join(outdir, 'cli.js'))}), index.js (${await sizeOf(path.join(outdir, 'index.js'))})`);
}

async function buildWorker() {
  const outdir = rel('packages/export-worker/dist');
  await rm(outdir, { recursive: true, force: true });
  await build({
    absWorkingDir: root,
    entryPoints: ['packages/export-worker/src/worker.ts'],
    outfile: path.join(outdir, 'worker.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    external: ['@resvg/resvg-js'],
    logLevel: 'warning',
  });
  log(`export-worker -> packages/export-worker/dist/worker.js (${await sizeOf(path.join(outdir, 'worker.js'))})`);
}

// Excalidraw appends a CDN (esm.sh) font fallback after the self-hosted URL.
// We self-host every font, so drop the remote fallback to keep the UI offline
// and compatible with a strict font-src CSP.
const excalidrawNoCdnPlugin = {
  name: 'excalidraw-no-cdn',
  setup(b) {
    b.onLoad({ filter: /node_modules[\\/]@excalidraw[\\/]excalidraw[\\/]dist[\\/]prod[\\/].*\.js$/ }, async (args) => {
      let src = await readFile(args.path, 'utf8');
      const needle = 'return r.push(new URL(n,jn.ASSETS_FALLBACK_URL)),r}';
      if (src.includes(needle)) {
        src = src.replace(needle, 'return r.length||r.push(new URL(n,window.location.origin)),r}');
      }
      return { contents: src, loader: 'js' };
    });
  },
};

async function buildBrowser() {
  const pkg = rel('packages/browser');
  const dist = path.join(pkg, 'dist');
  await rm(dist, { recursive: true, force: true });
  await mkdir(path.join(dist, 'assets'), { recursive: true });
  await build({
    absWorkingDir: root,
    entryPoints: { app: path.join(pkg, 'src/main.tsx') },
    outdir: path.join(dist, 'assets'),
    entryNames: '[name]',
    assetNames: '[name]',
    chunkNames: 'chunks/[name]-[hash]',
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2020', 'chrome90', 'firefox90', 'safari15'],
    jsx: 'automatic',
    conditions: ['production', 'browser'],
    mainFields: ['module', 'main'],
    plugins: [excalidrawNoCdnPlugin],
    minify: true,
    sourcemap: false,
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    loader: { '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
    logLevel: 'warning',
  });
  // index.html
  await cp(path.join(pkg, 'index.html'), path.join(dist, 'index.html'));
  // Excalidraw's self-hosted font packs and locales.
  const prod = rel('node_modules/@excalidraw/excalidraw/dist/prod');
  await mkdir(path.join(dist, 'fonts'), { recursive: true });
  await cp(path.join(prod, 'fonts'), path.join(dist, 'fonts'), { recursive: true });
  if (existsSync(path.join(prod, 'locales'))) {
    await cp(path.join(prod, 'locales'), path.join(dist, 'locales'), { recursive: true });
  }
  log(`browser -> packages/browser/dist (app.js ${await sizeOf(path.join(dist, 'assets/app.js'))}, app.css ${await sizeOf(path.join(dist, 'assets/app.css'))})`);
}

async function buildObsidian() {
  const pkg = rel('packages/obsidian');
  const dist = path.join(pkg, 'dist');
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });
  await build({
    absWorkingDir: root,
    entryPoints: [path.join(pkg, 'src/main.ts')],
    outfile: path.join(dist, 'main.js'),
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2020',
    minify: false,
    external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*'],
    loader: { '.woff2': 'file', '.ttf': 'file' },
    logLevel: 'warning',
  });
  for (const f of ['manifest.json', 'styles.css', 'versions.json']) {
    if (existsSync(path.join(pkg, f))) await cp(path.join(pkg, f), path.join(dist, f));
  }
  log(`obsidian -> packages/obsidian/dist/main.js (${await sizeOf(path.join(dist, 'main.js'))})`);
}

const builders = {
  core: buildCore,
  daemon: buildDaemon,
  worker: buildWorker,
  browser: buildBrowser,
  obsidian: buildObsidian,
};

const unknown = targets.filter((t) => !(t in builders));
if (unknown.length) {
  console.error(`Unknown build target(s): ${unknown.join(', ')}. Valid: ${Object.keys(builders).join(', ')}`);
  process.exit(1);
}

const t0 = Date.now();
for (const t of targets) {
  await builders[t]();
}
log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
