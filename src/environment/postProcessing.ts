/**
 * Lightweight 60-FPS selective bloom & tone-mapping pipeline for Bike Around Yutai.
 *
 * Pass chain (linear HDR half-float buffer, tone mapped + sRGB encoded at the end):
 *   - afternoon  : RenderPass (MSAA) → OutputPass
 *                  (UnrealBloomPass is disabled entirely — zero bloom cost)
 *   - golden/dusk: RenderPass (MSAA) → UnrealBloomPass (half device res) → OutputPass
 *
 * Time-of-day bloom presets (thresholds sit in true HDR emissive territory so
 * sunlit sky, water, guardrails and concrete stay clean while sunset / dusk
 * storefronts, streetlamps and lit windows glow):
 *   - afternoon : threshold 2.35, strength 0.05, radius 0.24 (crisp photographic daylight, zero milky haze;
 *                 strength ≤ 0.06 → UnrealBloomPass skipped, composer renders RenderPass → OutputPass)
 *   - golden    : threshold 1.85, strength 0.14, radius 0.34 (subtle warm sunset bloom, sky/water stay clean)
 *   - dusk      : threshold 0.90, strength 0.44, radius 0.52 (warm cinematic halo on lamps, lightboxes,
 *                 bridge contour lights and headlights while the twilight sky dome stays far below threshold)
 *
 * The composer scene buffer uses `samples: 4` MSAA on WebGL2, clamped to
 * `renderer.capabilities.maxSamples` so headless / GPU drivers never fail
 * framebuffer completeness, so edges stay razor-sharp with zero aliasing
 * regression. `setSize(width, height)` keeps both the MSAA render targets and
 * the UnrealBloomPass mip chain synchronized with `renderer.getPixelRatio()`.
 * The bloom bright-pass + 5-mip blur chain runs at half × half device
 * resolution (bloomWidth()/bloomHeight() = floor(effective * 0.5), passed
 * directly into UnrealBloomPass, which halves each argument again internally —
 * 75% fewer fragments than Wave-2 full-resolution bloom) while the MSAA scene
 * buffer and OutputPass stay at 100% full device resolution for crisp
 * geometry/text.
 * When disabled, `render()` falls back to a direct `renderer.render(scene, camera)` call.
 *
 * Usage:
 * ```ts
 * const post = createPostPipeline(renderer, scene, camera, { timeOfDay: 'afternoon' });
 * // per frame:
 * post.render(deltaSeconds);
 * // on resize:
 * post.setSize(window.innerWidth, window.innerHeight);
 * // when atmosphere changes:
 * post.setTimeOfDay('golden');
 * // teardown:
 * post.dispose();
 * ```
 */

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import type { TimeOfDayPreset } from './skyAndLighting';

export type PostTimeOfDayPreset = TimeOfDayPreset;

export interface BloomPreset {
  /** Luminance threshold above which HDR pixels contribute to bloom. */
  threshold: number;
  /** Bloom mix strength. */
  strength: number;
  /** Bloom blur radius (0..1). */
  radius: number;
}

/** Selective bloom settings per time-of-day preset. */
export const BLOOM_PRESETS: Readonly<Record<TimeOfDayPreset, BloomPreset>> = Object.freeze({
  afternoon: Object.freeze({ threshold: 2.35, strength: 0.05, radius: 0.24 }),
  golden: Object.freeze({ threshold: 1.85, strength: 0.14, radius: 0.34 }),
  dusk: Object.freeze({ threshold: 0.9, strength: 0.44, radius: 0.52 }),
});

export interface PostPipelineOptions {
  /** Start enabled. Default true. When false, render() uses direct renderer.render(). */
  enabled?: boolean;
  /** Initial bloom preset. Default 'afternoon'. */
  timeOfDay?: TimeOfDayPreset;
  /** MSAA sample count on WebGL2 composer targets. Default 4 (0 disables). */
  samples?: number;
  /** Logical viewport width (CSS px). Defaults to renderer.getSize(). */
  width?: number;
  /** Logical viewport height (CSS px). Defaults to renderer.getSize(). */
  height?: number;
}

export interface PostPipeline {
  /** Underlying EffectComposer (RenderPass → UnrealBloomPass → OutputPass). */
  readonly composer: EffectComposer;
  /** Selective bloom pass — mutate `threshold` / `strength` / `radius` live if desired. */
  readonly bloomPass: UnrealBloomPass;
  /** Render one frame (composer when enabled, direct renderer.render when disabled). */
  render(deltaTime?: number): void;
  /**
   * Single-pass MSAA HalfFloat PSO prewarm: compile/draw the scene once into
   * a tiny 4×4 scissored slice of the exact render target `render()` uses
   * (the composer's MSAA HalfFloat `readBuffer` when enabled, or the default
   * framebuffer when disabled) so the first real frame does not recompile
   * every scene shader PSO a second time. Restores all viewport / scissor /
   * render-target state afterwards.
   */
  prewarm(targetScene?: THREE.Scene, targetCamera?: THREE.Camera): void;
  /** Resize composer + bloom chain; pass logical (CSS pixel) dimensions. */
  setSize(width: number, height: number): void;
  /** Switch bloom grading preset ('afternoon' | 'golden' | 'dusk'). */
  setTimeOfDay(preset: TimeOfDayPreset): void;
  /** Currently active bloom preset. */
  getTimeOfDay(): TimeOfDayPreset;
  /** Enable/disable post-processing; disabled falls back to direct renderer.render(). */
  setEnabled(enabled: boolean): void;
  /** True when post-processing is active. */
  isEnabled(): boolean;
  /** Release all GPU render targets, passes and composer internals. */
  dispose(): void;
}

function normalizePreset(preset: TimeOfDayPreset | undefined): TimeOfDayPreset {
  if (preset === 'golden' || preset === 'dusk' || preset === 'afternoon') return preset;
  return 'afternoon';
}

function isWebGL2Renderer(renderer: THREE.WebGLRenderer): boolean {
  try {
    const gl = renderer.getContext();
    if (!gl) return false;
    if (typeof WebGL2RenderingContext !== 'undefined') {
      return gl instanceof WebGL2RenderingContext;
    }
    return typeof (gl as WebGL2RenderingContext).texStorage2D === 'function';
  } catch {
    return false;
  }
}

/**
 * Build the selective-bloom post-processing pipeline for a scene/camera pair.
 * Safe to call before the first frame; keeps existing renderer tone mapping
 * (ACES) and sRGB output untouched via OutputPass.
 */
export function createPostPipeline(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  options: PostPipelineOptions = {},
): PostPipeline {
  const initialSize = renderer.getSize(new THREE.Vector2());
  let width = Math.max(1, Math.floor(Number.isFinite(options.width) ? (options.width as number) : initialSize.x));
  let height = Math.max(1, Math.floor(Number.isFinite(options.height) ? (options.height as number) : initialSize.y));
  let pixelRatio = renderer.getPixelRatio();
  if (!Number.isFinite(pixelRatio) || pixelRatio <= 0) pixelRatio = 1;

  const effectiveWidth = (): number => Math.max(1, Math.round(width * pixelRatio));
  const effectiveHeight = (): number => Math.max(1, Math.round(height * pixelRatio));

  /**
   * QA-9: run UnrealBloomPass at half the device resolution per axis.
   * UnrealBloomPass halves the width/height it receives in both its constructor
   * and setSize() (`Math.round(w / 2)`), so feeding it `bloomWidth()` /
   * `bloomHeight()` (= floor(effective * 0.5)) halves every internal mip target
   * relative to Wave 2 (e.g. 1600×1000 device pixels → mip-0 at 400×250 instead
   * of 800×500) — a 75% fragment reduction across the bright-pass, 10 blur
   * passes and composite, while wide Gaussian bloom still upsamples smoothly
   * over the full-res MSAA scene buffer. RenderPass's MSAA target and
   * OutputPass stay at full effectiveWidth() × effectiveHeight().
   */
  const bloomWidth = (): number => Math.max(1, Math.floor(effectiveWidth() * 0.5));
  const bloomHeight = (): number => Math.max(1, Math.floor(effectiveHeight() * 0.5));

  // MSAA: WebGL2 supports multisampled render targets; keep edges razor-sharp.
  // Clamp the request to the driver's MAX_SAMPLES (and to 0 when unavailable)
  // so headless / software / older GPUs never hit an incomplete framebuffer.
  const webgl2 = isWebGL2Renderer(renderer);
  const rawSamples = options.samples ?? 4;
  const requestedSamples = Math.max(
    0,
    Math.floor(Number.isFinite(rawSamples) ? rawSamples : 4),
  );
  const capabilityMaxSamples = Number(renderer.capabilities?.maxSamples);
  const driverMaxSamples =
    Number.isFinite(capabilityMaxSamples) && capabilityMaxSamples >= 0
      ? Math.floor(capabilityMaxSamples)
      : 4;
  const msaaSamples = webgl2
    ? Math.min(requestedSamples, 8, driverMaxSamples)
    : 0;

  const renderTarget = new THREE.WebGLRenderTarget(
    effectiveWidth(),
    effectiveHeight(),
    {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
      samples: msaaSamples,
    },
  );
  renderTarget.texture.name = 'PostPipeline.scene.msaa';

  const composer = new EffectComposer(renderer, renderTarget);
  // EffectComposer reads its logical size from the supplied render target, so
  // explicitly sync to the logical size (and renderer pixel ratio) up front.
  composer.setSize(width, height);

  let timeOfDay: TimeOfDayPreset = normalizePreset(options.timeOfDay);
  const initialPreset = BLOOM_PRESETS[timeOfDay];

  const renderPass = new RenderPass(scene, camera);
  // QA-9: pass half device resolution directly (UnrealBloomPass halves it again
  // internally when allocating renderTargetBright and its mip chain).
  const bloomPass = new UnrealBloomPass(
    new THREE.Vector2(bloomWidth(), bloomHeight()),
    initialPreset.strength,
    initialPreset.radius,
    initialPreset.threshold,
  );
  // Enabled state is applied by applyBloomPreset() below: afternoon skips the
  // whole UnrealBloomPass chain (RenderPass → OutputPass); golden (strength
  // 0.14) and dusk (0.44) keep the half-resolution bloom chain active.
  bloomPass.enabled = timeOfDay !== 'afternoon' && initialPreset.strength > 0.06;
  const outputPass = new OutputPass();
  const syncBloomResolution = (): void => {
    // Keep the public `resolution` property synced to the size we feed the
    // pass, then explicitly re-apply it: composer.setSize() calls
    // pass.setSize(effectiveWidth, effectiveHeight) on every registered pass,
    // which would otherwise expand the bloom bright-pass + mip targets back
    // to Wave-2 full resolution on every resize / pixel-ratio change.
    bloomPass.resolution.set(bloomWidth(), bloomHeight());
    bloomPass.setSize(bloomWidth(), bloomHeight());
  };

  composer.addPass(renderPass);
  composer.addPass(bloomPass);
  composer.addPass(outputPass);
  // Sync once after registration: the initial composer.setSize() above ran
  // before the passes were added, so explicitly size the bloom chain now.
  syncBloomResolution();

  let enabled = options.enabled ?? true;
  let disposed = false;

  const applyBloomPreset = (preset: TimeOfDayPreset): void => {
    const params = BLOOM_PRESETS[preset] ?? BLOOM_PRESETS.afternoon;
    bloomPass.threshold = params.threshold;
    bloomPass.strength = params.strength;
    bloomPass.radius = params.radius;
    // QA-9: skip UnrealBloomPass completely in afternoon (threshold 2.35,
    // strength 0.05 contributes negligible visible bloom), so EffectComposer
    // runs RenderPass (MSAA) → OutputPass directly. Golden (0.14) and dusk
    // (0.44) stay enabled on the half-device-resolution bloom chain.
    bloomPass.enabled = preset !== 'afternoon' && params.strength > 0.06;
  };

  // Apply the initial preset once so `bloomPass.enabled` and preset values are
  // synchronized with the normalized starting time of day.
  applyBloomPreset(timeOfDay);

  // Scratch rects reused by prewarm() (zero per-call Vector4 allocations).
  const savedRtViewport = new THREE.Vector4();
  const savedRtScissor = new THREE.Vector4();
  const savedViewport = new THREE.Vector4();
  const savedScissor = new THREE.Vector4();

  const setSize = (nextWidth: number, nextHeight: number): void => {
    if (disposed) return;
    const w = Math.max(1, Math.floor(Number.isFinite(nextWidth) ? nextWidth : 1));
    const h = Math.max(1, Math.floor(Number.isFinite(nextHeight) ? nextHeight : 1));
    const dpr = renderer.getPixelRatio();
    const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    if (w === width && h === height && Math.abs(safeDpr - pixelRatio) <= 1e-6) return;
    width = w;
    height = h;
    if (Math.abs(safeDpr - pixelRatio) > 1e-6) {
      pixelRatio = safeDpr;
      // EffectComposer.setPixelRatio re-applies its stored logical size with
      // the new ratio; the explicit setSize below then applies the new logical
      // dimensions to the MSAA scene targets and every pass (bloom mip chain).
      composer.setPixelRatio(pixelRatio);
    }
    composer.setSize(width, height);
    syncBloomResolution();
  };

  const render = (deltaTime?: number): void => {
    if (disposed) return;
    if (!enabled) {
      // Direct fallback: matches the pre-pipeline renderer path exactly.
      renderer.setRenderTarget(null);
      renderer.render(scene, camera);
      return;
    }
    if (deltaTime !== undefined && Number.isFinite(deltaTime)) {
      composer.render(deltaTime);
    } else {
      composer.render();
    }
  };

  /**
   * Compile/draw every scene shader PSO once against the exact render target
   * `render()` will use, so the first visible frame does not pay a second
   * Metal/ANGLE pipeline recompile. The 4×4 scissor keeps fragment work
   * negligible (~256× less than 64×64) while still compiling 100% of the
   * vertex + fragment PSOs and uploading every VBO / instance buffer.
   */
  const prewarm = (targetScene?: THREE.Scene, targetCamera?: THREE.Camera): void => {
    if (disposed) return;
    const s = targetScene ?? scene;
    const c = targetCamera ?? camera;

    if (enabled) {
      // RenderPass draws the scene into `composer.readBuffer` — the
      // HalfFloatType / RGBAFormat / samples=msaaSamples MSAA render target.
      // Prewarming against the default framebuffer (8-bit, samples=1) forces
      // the driver to recompile every scene shader PSO for this target on the
      // first real frame, so warm the exact target instead.
      const rt = composer.readBuffer;
      const prevTarget = renderer.getRenderTarget();
      // CRITICAL: calling renderer.setViewport while a WebGLRenderTarget is
      // bound mutates rt.viewport, so save/restore the RT's own rects directly.
      savedRtViewport.copy(rt.viewport);
      savedRtScissor.copy(rt.scissor);
      const savedRtScissorTest = rt.scissorTest;
      const w = Math.max(1, Math.min(4, rt.width));
      const h = Math.max(1, Math.min(4, rt.height));
      try {
        rt.viewport.set(0, 0, w, h);
        rt.scissor.set(0, 0, w, h);
        rt.scissorTest = true;
        renderer.setRenderTarget(rt);
        renderer.info.reset();
        renderer.render(s, c);
      } finally {
        rt.viewport.copy(savedRtViewport);
        rt.scissor.copy(savedRtScissor);
        rt.scissorTest = savedRtScissorTest;
        renderer.setRenderTarget(prevTarget);
      }
      return;
    }

    // Post disabled: render() draws straight to the default framebuffer, so
    // warm that exact target with a 4×4 scissored draw.
    const prevTarget = renderer.getRenderTarget();
    renderer.getViewport(savedViewport);
    renderer.getScissor(savedScissor);
    const prevScissorTest = renderer.getScissorTest();
    try {
      renderer.setRenderTarget(null);
      renderer.setViewport(0, 0, 4, 4);
      renderer.setScissor(0, 0, 4, 4);
      renderer.setScissorTest(true);
      renderer.info.reset();
      renderer.render(s, c);
    } finally {
      renderer.setScissorTest(prevScissorTest);
      renderer.setScissor(savedScissor.x, savedScissor.y, savedScissor.z, savedScissor.w);
      renderer.setViewport(savedViewport.x, savedViewport.y, savedViewport.z, savedViewport.w);
      renderer.setRenderTarget(prevTarget);
    }
  };

  const setTimeOfDay = (preset: TimeOfDayPreset): void => {
    if (disposed) return;
    timeOfDay = normalizePreset(preset);
    applyBloomPreset(timeOfDay);
  };

  const setEnabled = (next: boolean): void => {
    enabled = !!next;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    renderer.setRenderTarget(null);
    renderPass.dispose();
    bloomPass.dispose();
    outputPass.dispose();
    // composer.dispose() releases renderTarget1 (the MSAA scene buffer),
    // renderTarget2 (its clone), the internal copy pass and its materials.
    composer.dispose();
  };

  return {
    composer,
    bloomPass,
    render,
    prewarm,
    setSize,
    setTimeOfDay,
    getTimeOfDay: () => timeOfDay,
    setEnabled,
    isEnabled: () => enabled,
    dispose,
  };
}
