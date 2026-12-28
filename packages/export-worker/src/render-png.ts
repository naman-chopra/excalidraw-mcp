// PNG rasterization: scene → SVG (our renderer) → @resvg/resvg-js with only
// the bundled fonts loaded (no system fonts, deterministic output).
import { Resvg } from '@resvg/resvg-js';
import type { ExcalScene } from '@excalidraw-mcp/core';
import { fontFilePaths, fontsDir } from './fonts.ts';
import { renderSceneToSvg, sceneHasNonLatin, type SvgRenderOptions } from './render-svg.ts';

export interface PngRenderOptions extends SvgRenderOptions {
  scale?: number;
  scaleMax?: number;
  /** Hard cap on output pixels (memory guard). */
  maxPixels?: number;
}

export interface PngRenderResult {
  png: Buffer;
  width: number;
  height: number;
  bytes: number;
  warnings: string[];
}

export function renderSceneToPng(scene: ExcalScene, options: PngRenderOptions = {}): PngRenderResult {
  const warnings: string[] = [];
  const maxDim = Math.max(256, options.maxDimension ?? 16_384);
  const scaleMax = Math.max(0.1, Math.min(16, options.scaleMax ?? 4));
  const requested = typeof options.scale === 'number' && Number.isFinite(options.scale) ? options.scale : 2;
  const maxPixels = options.maxPixels ?? 32_000_000; // ~128 MB RGBA

  const svgRes = renderSceneToSvg(scene, {
    ...options,
    maxDimension: maxDim,
  });
  const fallbackFonts = (sceneHasNonLatin(scene) && options.systemFonts !== false) || options.systemFonts === true;
  if (fallbackFonts && !warnings.includes('nondeterministic:system-fonts')) warnings.push('nondeterministic:system-fonts');
  warnings.push(...svgRes.warnings);
  const baseW = svgRes.width;
  const baseH = svgRes.height;

  let scale = Math.max(0.05, Math.min(scaleMax, requested));
  if (scale !== requested) warnings.push(`scale-clamped:${requested}->${scale}`);
  const dimScale = Math.min(maxDim / Math.max(1, baseW), maxDim / Math.max(1, baseH));
  const pixelScale = Math.sqrt(maxPixels / Math.max(1, baseW * baseH));
  const finalScale = Math.min(scale, dimScale, pixelScale);
  if (finalScale < scale - 1e-6) {
    warnings.push(`scale-reduced-for-limits:${scale.toFixed(2)}->${finalScale.toFixed(2)}`);
    scale = finalScale;
  }
  let outW = Math.max(1, Math.round(baseW * scale));
  // Rounding can push the rendered dimensions just past a hard limit; step the
  // width down until the estimated output rectangle fits both caps.
  const estH = (w: number) => Math.max(1, Math.ceil((baseH * w) / Math.max(1, baseW)));
  while (outW > 1 && (outW * estH(outW) > maxPixels || estH(outW) > maxDim)) outW -= 1;

  const dir = options.fontsDir ?? fontsDir();
  let resvg: Resvg;
  try {
    resvg = new Resvg(svgRes.svg, {
      fitTo: { mode: 'width', value: outW },
      font: {
        fontFiles: fontFilePaths(dir),
        loadSystemFonts: fallbackFonts,
        defaultFontFamily: 'Excalifont',
      },
      logLevel: 'error',
    });
  } catch (err) {
    throw new Error(`resvg init failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  let rendered;
  try {
    rendered = resvg.render();
  } catch (err) {
    throw new Error(`resvg render failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const png = rendered.asPng();
  return {
    png,
    width: rendered.width,
    height: rendered.height,
    bytes: png.length,
    warnings: [...new Set(warnings)],
  };
}
