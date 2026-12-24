/**
 * Runtime loader for the real Baidu street-view facade atlases produced by
 * `tools/streetview-pipeline/build_facade_atlases.py` (V2-SV-FacadePipeline).
 *
 * The pipeline projects street-view panoramas onto each street-facing building
 * wall and shelf-packs them into 2048² WebP atlases, alongside
 * `public/assets/facades/facade-manifest.json`. The verified Yutai bundle is a
 * `3 × 2048²` WebP atlas layout: `facade-atlas-0.webp` .. `facade-atlas-2.webp`
 * pack `56` real-facade edges (22 / 21 / 13 tiles) at `100 %` world-edge
 * realization, with a strict street-view freshness ceiling baked into the
 * manifest (`0` freshness violations):
 *
 *  - `8` `2021_core` facades captured `2021-07` (2021-07-05 / 2021-07-06) on
 *    the downtown corridors 观鱼大街 (`guanyu_2021`), 建设路 (`jianshe_2021`),
 *    孝贤大道 + 湖陵二路北段 (`spine_2021`) and 湖陵三路 (`huling3_2021`);
 *  - `48` `2016_south_only` facades captured `2016-03/04` (2016-03-29 /
 *    2016-04-05 / 2016-04-12) along 湖陵二路南段 (`huling2_south_2016`) and
 *    鱼新一路 (`yuxin1_2016` / `extra_cached_2016`), where `2016-03/04` is
 *    the sole Baidu capture;
 *  - every manifest entry records its capture date in `YYYYMMDD` form under
 *    both `captureDate` and `capture_date` (equal, and also embedded in
 *    `stationId`).
 *
 * Wave 11 rebake (W6): the three WebP pages total `2,718,932 B`
 * (`2.593 MiB`, `quality=92`, `method=6` — `facade-atlas-0` 1,022,486 B,
 * `facade-atlas-1` 1,197,320 B, `facade-atlas-2` 499,126 B) alongside
 * `facade-manifest.json` (`45,567 B`); `56/56` tiles, `min_px = 134`,
 * `8` `2021_core` + `48` `2016_south_only`, `0` freshness violations.
 * Decoded manifest `qaStats`: `sharp` min/mean/max
 * `36.656 / 65.1502 / 103.606` (+18.94 % mean), `foliage_v2` mean/max
 * `0.0418 / 0.1116` (`<= 0.130`), `bld_01591:3` `foliage_v2 = 0.0151`, and
 * `bld_01587:1` pole stub removed (98.73 % decoded reduction, 0 glyph writes
 * / clipping / halo). `qaStats` is pipeline audit telemetry only — not read by
 * this loader at runtime.
 *
 * The manifest may list any `N >= 1` atlases (`manifest.atlases`); entries and
 * renderer meshes scale to whatever N the pipeline emits — nothing in this
 * loader assumes a fixed count:
 *
 * ```json
 * {
 *   "version": 1,
 *   "atlasSize": 4096,
 *   "atlases": ["./assets/facades/facade-atlas-0.webp", ...],
 *   "entries": [
 *     { "fid": "b_0123", "edgeIndex": 2, "atlasIndex": 0,
 *       "u0": 0.001, "v0": 0.002, "u1": 0.25, "v1": 0.4,
 *       "widthM": 12.5, "heightM": 9.2, "stationId": "...",
 *       "captureDate": "20210705", "capture_date": "20210705",
 *       "score": 0.82 }
 *   ]
 * }
 * ```
 *
 * Wave 12 progressive lifecycle (12–16 × 4096² WebP atlases)
 * ----------------------------------------------------------
 * `loadRealFacadeManifestFast` returns an immediately usable bundle and then
 * streams the atlas pages in two priority tiers:
 *
 *  - **Phase 1 (synchronous after manifest parse)**: all `N` slot colour
 *    textures (`1×1` `#c8c4bc` placeholder) and `N` `MeshStandardMaterial`s are
 *    allocated up front, each with `1×1` neutral placeholder `bumpMap`
 *    (`128,128,128`) and `roughnessMap` (`217,217,217 ≈ 0.85`, `bumpScale =
 *    0.35`, `roughness = 1`) already attached. `USE_BUMPMAP` /
 *    `USE_ROUGHNESSMAP` therefore compile **once** during boot prewarm and
 *    swapping in the real relief maps later never recompiles a shader.
 *  - **Tier-0 (`0 .. tier0AtlasCount - 1`, default `min(4, N)`)**: fetched +
 *    decoded off-thread speculatively at `t = 0 ms` (`SPECULATIVE_ATLAS_COUNT =
 *    4`), promoted immediately as each decode + relief synthesis completes.
 *    `coreReady` / `priorityReady` / `initialReady` resolve once every Tier-0
 *    page is swapped, has its relief attached, and (when a renderer is given)
 *    uploaded — this is the boot first-paint barrier (`bootMs <= 4.5 s`).
 *  - **Tier-1 (`tier0AtlasCount .. N - 1`)**: decoded off-thread with a
 *    concurrency cap of 2, relief synthesized off-thread, and promoted **at
 *    most one page per 3 rendered frames** (`requestAnimationFrame` with a
 *    `33 ms` `setTimeout` fallback so `?bot=audit` drains even when the app
 *    RAF loop is paused). `texturesReady` stays the **full N-page barrier** so
 *    callers (e.g. audit screenshot settle) only proceed once every real
 *    facade page is promoted.
 *  - `atlasCount`, `loadedAtlases`, `tier0AtlasCount`, `onAtlasLoaded` /
 *    `onPageReady` / `onTextureReady` and `atlasPages` expose the progressive
 *    state to `main.ts`'s duck-typed hooks with zero consumer changes.
 *
 * Native `4096²` sharpness is preserved (`anisotropy = 16` capped by hardware,
 * `flipY = false`, `SRGBColorSpace`). Relief maps are synthesized off the main
 * thread by an inline Blob Web Worker (`OffscreenCanvas` downscale to
 * `<= 1024²` + transferable `Uint8Array` buffers, `< 1 ms` main-thread cost per
 * atlas); if `Worker` / `OffscreenCanvas` is unavailable the loader falls back
 * to a frame-chunked main-thread synthesis at `<= 512²` (bump) / `<= 256²`
 * (roughness), yielding to the event loop whenever a slice exceeds `1 ms`.
 *
 * UV convention (must match `buildingBuilder` wall quads)
 * -------------------------------------------------------
 * Atlas textures are loaded with `flipY = false`, so UV V grows **downwards**
 * exactly like image pixel rows and like the manifest rects. The pipeline
 * defines `u0,v0` as the top-left and `u1,v1` as the bottom-right of each
 * facade image, where the facade image's top edge is the top of the building
 * wall. Therefore, for a street-facing wall quad spanning `y = 0..heightM`:
 *
 *     top-left  (wall y = heightM, left  edge) -> (u0, v0)
 *     top-right (wall y = heightM, right edge) -> (u1, v0)
 *     bot-left  (wall y = 0,       left  edge) -> (u0, v1)
 *     bot-right (wall y = 0,       right edge) -> (u1, v1)
 *
 * i.e. `v0 = 0` is the top of the wall (`y = heightM`) and `v1 = 1` is the
 * bottom (`y = 0`). Using the default `flipY = true` here would render every
 * facade upside down, so do NOT change `flipY`.
 *
 * This orientation is a coupled **double-flip contract** with the pipeline
 * `raycast_wall` yaw/UV math and `buildingBuilder.appendRealFacadeWall`
 * (`uAtStart = reversed ? u1 : u0`, `uAtEnd = reversed ? u0 : u1`): the mirrored
 * wall yaw and the UV start/end swap cancel each other, keeping every
 * real-facade wall upright and un-mirrored. Changing `flipY`, the manifest
 * rect convention or the builder's UV swap independently would break the
 * cancellation.
 *
 * Tactile relief (bump + roughness synthesis per atlas page)
 * ----------------------------------------------------------
 * As each atlas WebP finishes decoding, the loader rasterises it to a
 * `<= 1024²` flat RGBA buffer (downscale of the atlas page via an offscreen
 * 2D canvas inside the inline Blob Web Worker, or `<= 512²` on the chunked
 * main-thread fallback) and runs a deterministic flat typed-array synthesis:
 *
 *  - **bumpMap** (`1024²` linear `DataTexture`): luminance + 3×3 Sobel
 *    gradient + high-pass detail height field, giving subtle architectural
 *    brick / mortar / window-mullion / signboard relief (`bumpScale = 0.35`),
 *    flat glass staying smooth;
 *  - **roughnessMap** (`512²` linear `DataTexture`): physically-motivated
 *    material mask from luminance, local contrast/variance, chroma and a
 *    16×16 coarse wall-luminance reference — smooth cool/dark glass and
 *    saturated acrylic/metal shopfront signboards get low roughness
 *    (`0.22–0.42`), while textured masonry / mortar / concrete / plaster stays
 *    matte (`0.78–0.94`). The material scalar `roughness` is raised to `1` so
 *    the map carries absolute roughness.
 *
 * Both maps use `THREE.NoColorSpace`, mipmapped `LinearMipmapLinearFilter`,
 * `anisotropy = 16` (clamped by the renderer's hardware maximum), and
 * `flipY = colorMap.flipY` (`false`) so relief aligns pixel-for-pixel with the
 * photo atlases. Wave 12 synthesizes the `1024²` grid inside the inline Web
 * Worker and transfers the `bump` (`4 MiB`) + `roughness` (`1 MiB`) buffers
 * back, keeping the main-thread cost of a promotion tick well under the
 * `16.6 ms` frame budget. The `512²` / `256²` main-thread fallback yields
 * between `<= 1 ms` row slices so it can never hitch a frame either.
 *
 * The loader never throws: a missing / unreadable manifest, malformed JSON or
 * failed atlas downloads resolve to `null` after a `console.warn`, letting the
 * app boot with procedural facade textures instead.
 */

import * as THREE from 'three';
import { applyDirectionalHeightFog, type FogUniforms } from './fogPatch';

/** One projected real facade rectangle inside an atlas. */
export interface RealFacadeEntry {
  fid: string;
  edgeIndex: number;
  atlasIndex: number;
  /** Top-left U of the facade rect in the atlas. */
  u0: number;
  /** Top-left V (top of the building wall) in the atlas; `flipY = false`. */
  v0: number;
  /** Bottom-right U of the facade rect in the atlas. */
  u1: number;
  /** Bottom-right V (bottom of the building wall, `y = 0`). */
  v1: number;
  widthM: number;
  heightM: number;
  stationId?: string;
  /** Capture date in `YYYYMMDD` form (manifest also emits equal `capture_date`). */
  captureDate?: string;
  score?: number;
}

/**
 * Canonical 9-bucket corridor keys emitted by the Wave 12 pipeline's
 * `corridorTemplates` exporter (W3 `wave12_corridor_templates.py`), matching
 * the exact bucket names expected by Division 4 matching.
 */
export const REAL_FACADE_CORRIDOR_BUCKETS = [
  '观鱼大街',
  '湖陵二路',
  '建设路',
  '湖凌三路',
  '孝贤大道',
  '鱼新一路',
  '鱼新二路',
  'default_core',
  'default_south',
] as const;

export type RealFacadeCorridorBucket = (typeof REAL_FACADE_CORRIDOR_BUCKETS)[number];

/** Fallback buckets for walls whose road is not one of the 7 named streets. */
export const REAL_FACADE_FALLBACK_CORRIDOR_BUCKETS = ['default_core', 'default_south'] as const;

/** One curated `corridorTemplates` slice (metadata only; never drives rendering). */
export interface RealFacadeCorridorTemplate {
  // Wave 12 (W3) canonical template fields.
  fid?: string;
  edgeIndex?: number;
  atlasIndex?: number;
  u0?: number;
  v0?: number;
  u1?: number;
  v1?: number;
  widthM?: number;
  heightM?: number;
  aspect?: number;
  road?: string | null;
  /** Resolved corridor bucket key (`观鱼大街` … `default_south`). */
  corridor?: string;
  captureDate?: string;
  freshnessZone?: string;
  score?: number;
  sharp?: number;
  foliage_v2?: number;
  floorsHint?: number;
  buildingClass?: string;
  sourceCorridor?: string | null;
  atlasTier?: string;
  buildingUsage?: string | null;
  hasShopfront?: boolean;
  quality?: number;
  // Legacy / loose metadata fields tolerated from older manifests.
  id?: string;
  name?: string;
  atlasIndices?: number[];
  tier?: number;
  priority?: number;
  fids?: string[];
  edgeKeys?: string[];
  /** Wrapped primitive value when the manifest maps a key to a non-object. */
  value?: unknown;
  [key: string]: unknown;
}

/**
 * Normalized shape of `manifest.corridorTemplates` (metadata only).
 *
 * Accepts the Wave 12 nested document
 * `{ schema, corridors: { "观鱼大街": [...], ... }, templates: [...] }`,
 * a legacy flat bucket map `{ "观鱼大街": [...] }`, a flat template map
 * `{ id: template }`, or a bare template array. `corridors` ALWAYS contains
 * all 9 {@link REAL_FACADE_CORRIDOR_BUCKETS} keys — including the
 * `default_core` / `default_south` fallback buckets (possibly empty) — so a
 * bucket lookup can never throw or return `undefined`.
 */
export interface RealFacadeCorridorTemplates {
  schema?: string;
  schemaVersion?: string;
  atlasSize?: number;
  tier0AtlasCount?: number;
  /** Total curated templates (== `templates.length`). */
  total: number;
  /** Always holds all 9 canonical bucket keys (+ any parsed bucket arrays). */
  corridors: Readonly<Record<string, readonly RealFacadeCorridorTemplate[]>>;
  /** Flat curated template list across all buckets. */
  templates: readonly RealFacadeCorridorTemplate[];
  byCorridor: Readonly<Record<string, number>>;
  target?: Readonly<Record<string, unknown>>;
  thresholds?: Readonly<Record<string, unknown>>;
  [key: string]: unknown;
}

/** Per-page progressive state record exposed through `atlasPages`. */
export interface RealFacadeAtlasPageRecord {
  /** Zero-based atlas page index (== `atlasIndex`, matches `materials[i]`). */
  page: number;
  atlasIndex: number;
  /** Color texture (mutated in place when the page is promoted). */
  texture: THREE.Texture;
  material: THREE.MeshStandardMaterial;
  /** Linear bump `DataTexture` (placeholder until promoted). */
  bumpMap: THREE.DataTexture;
  /** Linear roughness `DataTexture` (placeholder until promoted). */
  roughnessMap: THREE.DataTexture;
  /** `0` for the boot-critical Tier-0 set, `1` for staggered Tier-1 pages. */
  tier: 0 | 1;
  /** `true` once the page is promoted (or settled as failed with placeholder). */
  loaded: boolean;
  /** `true` when the real WebP was decoded + swapped; `false` on failure. */
  ok: boolean;
}

/** Payload delivered to `onAtlasLoaded` / `onPageReady` / `onTextureReady`. */
export interface RealFacadeAtlasPageEvent extends RealFacadeAtlasPageRecord {
  /** Total number of pages (== `atlasCount`). */
  atlasCount: number;
  /** Number of pages settled at the time this event was emitted. */
  settled: number;
}

type RealFacadePageListener = (event: RealFacadeAtlasPageEvent) => void;

/** Loaded real facade atlas bundle handed to `buildingBuilder`. */
export interface RealFacadeAtlas {
  /** Keyed by `${fid}:${edgeIndex}`. */
  entries: Map<string, RealFacadeEntry>;
  materials: THREE.MeshStandardMaterial[];
  /**
   * Color atlas pages plus their linear bump / roughness `DataTexture`s
   * (placeholder `1×1` maps first, swapped in place on promotion). Every
   * texture here is released by `dispose()`.
   */
  textures: THREE.Texture[];
  count: number;
  /**
   * Full-bundle decode barrier (Wave 12: ALL `N` pages, Tier-0 + Tier-1).
   * Resolves only after every real WebP atlas listed by the manifest has been
   * decoded off-thread, swapped into its slot texture, had its relief maps
   * attached and (when a renderer is supplied) uploaded. A failed atlas slot
   * warns and keeps its placeholder; the promise itself never rejects.
   */
  readonly texturesReady: Promise<void>;
  /**
   * Tier-0 (core-corridor) first-paint barrier. Resolves once pages
   * `0 .. tier0AtlasCount - 1` are decoded, swapped, relief-attached and
   * uploaded — `main.ts` binds this to the boot first-paint barrier while
   * Tier-1 pages stream in the background. Aliases: `priorityReady`,
   * `initialReady`.
   */
  readonly coreReady?: Promise<void>;
  readonly priorityReady?: Promise<void>;
  readonly initialReady?: Promise<void>;
  /** Total atlas pages `N` (== `materials.length`). */
  readonly atlasCount?: number;
  /** Live count of promoted/settled pages (`0 .. atlasCount`). */
  readonly loadedAtlases?: number;
  /** Size of the boot-critical Tier-0 set (`manifest.tier0AtlasCount`). */
  readonly tier0AtlasCount?: number;
  /** Optional scan target used by `main.ts`'s progressive texture mining. */
  readonly atlasPages?: readonly RealFacadeAtlasPageRecord[];
  /**
   * Normalized copy of `manifest.corridorTemplates` (always present on the
   * progressive loader, with all 9 corridor buckets incl. `default_core` /
   * `default_south`; metadata only, never drives rendering).
   */
  readonly corridorTemplates?: RealFacadeCorridorTemplates;
  /**
   * Lookup helper: curated templates for a corridor bucket or road display
   * name, falling back to `default_core` / `default_south` when empty.
   */
  readonly getCorridorTemplates?: (
    bucketOrRoad: string | null | undefined,
    fallback?: 'default_core' | 'default_south',
  ) => readonly RealFacadeCorridorTemplate[];
  /** Subscribe to per-page promotion events; returns an unsubscribe fn. */
  readonly onAtlasLoaded?: (listener: RealFacadePageListener) => () => void;
  readonly onPageReady?: (listener: RealFacadePageListener) => () => void;
  readonly onTextureReady?: (listener: RealFacadePageListener) => () => void;
  setEmissiveIntensity: (intensity: number) => void;
  dispose: () => void;
}

export interface LoadRealFacadeAtlasOptions {
  /** Manifest URL. Defaults to `'./assets/facades/facade-manifest.json'`. */
  manifestUrl?: string;
  renderer?: THREE.WebGLRenderer;
  fogUniforms?: FogUniforms | null;
}

interface RawManifestEntry {
  fid?: unknown;
  edgeIndex?: unknown;
  atlasIndex?: unknown;
  /** Snake-case alternate emitted by older pipeline revisions. */
  atlas_index?: unknown;
  u0?: unknown;
  v0?: unknown;
  u1?: unknown;
  v1?: unknown;
  widthM?: unknown;
  heightM?: unknown;
  stationId?: unknown;
  /** Street-view capture date in `YYYYMMDD` form (e.g. `"20210705"`). */
  captureDate?: unknown;
  /** Snake-case alternate emitted alongside `captureDate` by the pipeline. */
  capture_date?: unknown;
  score?: unknown;
}

interface RawFacadeTierMetadata {
  schema?: unknown;
  tier0AtlasCount?: unknown;
  [key: string]: unknown;
}

interface RawFacadeAtlasTier {
  atlasIndex?: unknown;
  tier?: unknown;
  [key: string]: unknown;
}

interface RawFacadeManifest {
  version?: unknown;
  atlasSize?: unknown;
  atlases?: unknown;
  entries?: unknown;
  /** Optional Wave 12 progressive metadata (ignored by older loaders). */
  atlasCount?: unknown;
  tier0AtlasCount?: unknown;
  tier_0_atlas_count?: unknown;
  /** W3 `apply_atlas_tier_metadata` additive blocks. */
  tierMetadata?: unknown;
  tier0AtlasIndices?: unknown;
  atlasTiers?: unknown;
  corridorTemplates?: unknown;
}

const DEFAULT_MANIFEST_URL = './assets/facades/facade-manifest.json';
/** Default atlas filename pattern, used when a manifest omits `atlases`. */
const DEFAULT_ATLAS_DIR = './assets/facades/';
const DEFAULT_ATLAS_PREFIX = 'facade-atlas-';
const DEFAULT_ATLAS_SUFFIX = '.webp';
/**
 * Canonical Tier-0 atlas pages (`facade-atlas-0..3.webp`) speculatively fetched
 * and decoded at t = 0 ms while the manifest + City IR are still downloading.
 */
const SPECULATIVE_ATLAS_COUNT = 4;
/** Default boot-critical Tier-0 page count when the manifest omits it. */
const DEFAULT_TIER0_ATLAS_COUNT = 4;
/** Defensive upper bound for manifest-driven atlas slots (any plausible N fits). */
const MAX_ATLAS_COUNT = 64;
/** Minimum UV extent (in atlas space) for a usable facade rect. */
const MIN_RECT_SIZE = 1e-6;
/** Grazing-angle facade views need the full anisotropy budget (capped at 16). */
const MAX_ATLAS_ANISOTROPY = 16;
/**
 * Matte architectural finish: rough + metalness-free + low env reflection so
 * sunlit street-view photographs read as painted stone/plaster rather than
 * washing out under specular sky glare.
 */
const ATLAS_ROUGHNESS = 0.86;
const ATLAS_METALNESS = 0;
const ATLAS_ENV_MAP_INTENSITY = 0.25;
/**
 * Tactile relief synthesis tuning. The atlas page is rasterised to a
 * `<= 1024²` flat RGBA grid (in the inline Web Worker) for the luminance/Sobel
 * bump pass, and the roughness mask is built at half that grid (`512²`).
 */
const ATLAS_RELIEF_BASE_SIZE = 1024;
/**
 * Main-thread fallback grid (used only when `Worker` / `OffscreenCanvas` is
 * unavailable): `<= 512²` bump + `<= 256²` roughness, synthesized in `<= 1 ms`
 * row slices across macrotasks.
 */
const FALLBACK_RELIEF_BASE_SIZE = 512;
const RELIEF_FALLBACK_SLICE_BUDGET_MS = 0.5;
const ATLAS_BUMP_SCALE = 0.35;
/**
 * Tier-1 streaming cadence: promote at most ONE page per 3 rendered frames
 * (`requestAnimationFrame`), with a 33 ms timer fallback so pages still drain
 * when the app RAF loop is paused (`?bot=audit`).
 */
const TIER1_PROMOTE_EVERY_FRAMES = 3;
const TIER1_TICK_FALLBACK_MS = 33;
/** Off-thread decode concurrency for Tier-1 pages (memory / CPU cap). */
const TIER1_DECODE_CONCURRENCY = 2;
/**
 * Maximum Tier-1 pages allowed in flight (decoding + synthesized + waiting to
 * promote); bounds CPU-side `ImageBitmap` residency to ~3 × 64 MiB at 4096².
 */
const TIER1_MAX_OUTSTANDING = 3;
/** Give up on a stuck Blob Worker request and fall back to main-thread relief. */
const RELIEF_WORKER_TIMEOUT_MS = 5000;
/**
 * Safety ceiling on holding Tier-1 promotions for the app's first rendered
 * frame (via `renderer.info.render.frame` advancing past the Tier-0 settle
 * frame). Prevents Tier-1 4096² uploads from landing inside the synchronous
 * boot prewarm window while guaranteeing progress for standalone callers
 * that never render.
 */
const TIER1_FIRST_FRAME_GATE_MAX_WAIT_MS = 4000;
/**
 * Neutral 1×1 placeholder bump / roughness values so every facade material
 * compiles `USE_BUMPMAP` + `USE_ROUGHNESSMAP` during boot prewarm.
 * Roughness `217 / 255 ≈ 0.851` ≈ the flat `ATLAS_ROUGHNESS` (0.86).
 */
const PLACEHOLDER_BUMP_VALUE = 128;
const PLACEHOLDER_ROUGHNESS_VALUE = 217;

interface SynthesizedAtlasRelief {
  bumpData: Uint8Array;
  bumpWidth: number;
  bumpHeight: number;
  roughnessData: Uint8Array;
  roughnessWidth: number;
  roughnessHeight: number;
}

interface AtlasReliefMaps {
  bumpMap: THREE.DataTexture;
  roughnessMap: THREE.DataTexture;
}

/**
 * Flat typed-array synthesis of a tactile bump/height map and a physical
 * roughness mask from a decoded facade atlas page.
 *
 * Pass 1 builds Rec.709 luminance plus 16×16 coarse block means (the wall
 * reference used to tell recessed dark glass from a uniformly shadowed wall).
 * Pass 2 builds the `1024²` height field from luminance, 3×3 Sobel gradient
 * magnitude and high-pass detail (sliding-window rows; zero per-pixel object
 * allocation). Pass 3 builds the half-resolution roughness mask from
 * luminance, chroma, local diagonal contrast/variance and the coarse wall mean:
 * smooth cool/dark glass and saturated/high-contrast shopfront signboards land
 * at `0.22–0.42`, matte brick / mortar / concrete / plaster at `0.78–0.94`.
 *
 * Output rows are RGBA bytes (`r = g = b = value`, `a = 255`) because Three.js
 * samples `bumpMap.r` and `roughnessMap.g`. Row 0 is the atlas top row, which
 * matches `DataTexture.flipY = false` and the color map's `flipY = false`.
 */
function synthesizeAtlasRelief(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): SynthesizedAtlasRelief {
  // NOTE: this function must remain fully self-contained (no module-scope
  // references): `buildReliefWorkerSource` serializes it via `toString()` and
  // evaluates it inside the inline Blob Web Worker.
  const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  const pixelCount = width * height;
  const lum = new Uint8Array(pixelCount);
  const bump = new Uint8Array(pixelCount * 4);
  const bump32 = littleEndian ? new Uint32Array(bump.buffer) : null;

  // Pass 1: Rec.709 luminance (weights sum to 256) + coarse wall means.
  const coarseW = (width + 15) >> 4;
  const coarseH = (height + 15) >> 4;
  const coarseSum = new Uint32Array(coarseW * coarseH);
  for (let y = 0, p = 0, i = 0; y < height; y++) {
    const coarseRow = (y >> 4) * coarseW;
    for (let x = 0; x < width; x++, p++, i += 4) {
      const l = (rgba[i] * 54 + rgba[i + 1] * 183 + rgba[i + 2] * 19) >> 8;
      lum[p] = l;
      coarseSum[coarseRow + (x >> 4)] += l;
    }
  }
  const coarseMean = new Float32Array(coarseW * coarseH);
  for (let by = 0; by < coarseH; by++) {
    const y0 = by << 4;
    const bh = Math.min(height, y0 + 16) - y0;
    for (let bx = 0; bx < coarseW; bx++) {
      const x0 = bx << 4;
      const bw = Math.min(width, x0 + 16) - x0;
      coarseMean[by * coarseW + bx] = coarseSum[by * coarseW + bx] / (bw * bh) / 255;
    }
  }

  // Pass 2: 3×3 Sobel luminance-gradient micro-relief height field (bumpMap).
  const wm1 = width - 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const up = (y > 0 ? y - 1 : 0) * width;
    const down = (y < height - 1 ? y + 1 : height - 1) * width;
    let a = lum[up];
    let b = a;
    let c = a;
    let d = lum[row];
    let e = d;
    let f = d;
    let g = lum[down];
    let h = g;
    let i = g;
    for (let x = 0; x < width; x++) {
      const xp = x < wm1 ? x + 1 : wm1;
      a = b;
      b = c;
      c = lum[up + xp];
      d = e;
      e = f;
      f = lum[row + xp];
      g = h;
      h = i;
      i = lum[down + xp];

      let gx = c + f + f + i - a - d - d - g;
      if (gx < 0) gx = -gx;
      let gy = g + h + h + i - a - b - b - c;
      if (gy < 0) gy = -gy;
      // L1-Sobel gradient magnitude approximation in 0..1 (max |gx|+|gy| = 2040).
      const edge = (gx + gy) * (1 / 2040);
      const lumN = e * (1 / 255);
      const detail = lumN - (a + b + c + d + e + f + g + h + i) * (1 / 2295);
      let heightN = 0.5 + (lumN - 0.5) * 0.35 + detail * 1.6 + edge * 0.55;
      if (heightN < 0) heightN = 0;
      else if (heightN > 1) heightN = 1;
      const hb = (heightN * 255 + 0.5) | 0;
      const p = row + x;
      if (bump32) {
        bump32[p] = 0xff000000 | (hb << 16) | (hb << 8) | hb;
      } else {
        const pi = p * 4;
        bump[pi] = hb;
        bump[pi + 1] = hb;
        bump[pi + 2] = hb;
        bump[pi + 3] = 255;
      }
    }
  }

  // Pass 3: half-resolution roughness mask (glass/signboard vs matte masonry).
  const roughW = Math.max(1, width >> 1);
  const roughH = Math.max(1, height >> 1);
  const rough = new Uint8Array(roughW * roughH * 4);
  const rough32 = littleEndian ? new Uint32Array(rough.buffer) : null;
  for (let ry = 0; ry < roughH; ry++) {
    const y = Math.min(ry * 2, height - 1);
    const up = Math.max(0, y - 2) * width;
    const row = y * width;
    const down = Math.min(height - 1, y + 2) * width;
    const coarseRow = (y >> 4) * coarseW;
    for (let rx = 0; rx < roughW; rx++) {
      const x = Math.min(rx * 2, width - 1);
      const xm = Math.max(0, x - 2);
      const xp = Math.min(width - 1, x + 2);
      const a = lum[up + xm];
      const c = lum[up + xp];
      const g = lum[down + xm];
      const i = lum[down + xp];
      const e = lum[row + x];

      // Diagonal local-contrast / variance proxy (0..255): flat glass vs masonry.
      const lv = (Math.abs(a - i) + Math.abs(c - g)) * 0.5;
      const lumN = e * (1 / 255);
      const bigMean = coarseMean[coarseRow + (x >> 4)];
      const pi = (row + x) * 4;
      const r = rgba[pi] * (1 / 255);
      const gg = rgba[pi + 1] * (1 / 255);
      const bl = rgba[pi + 2] * (1 / 255);
      let maxc = r > gg ? r : gg;
      if (bl > maxc) maxc = bl;
      let minc = r < gg ? r : gg;
      if (bl < minc) minc = bl;
      const chroma = maxc - minc;
      const cool = bl - r;

      // Matte brick / mortar / concrete / plaster base 0.78..0.94, modulated
      // by local texture contrast.
      let rv = 0.86;
      let varMod = (lv - 11) * 0.003;
      if (varMod < -0.06) varMod = -0.06;
      else if (varMod > 0.08) varMod = 0.08;
      rv += varMod;

      const smooth = lv < 12;
      const darkVsWall = lumN < bigMean - 0.07;
      const veryDark = lumN > 0.03 && lumN < 0.27;
      const coolGlass = cool > 0.03 && lumN < bigMean - 0.02;
      if (
        smooth &&
        lumN < 0.55 &&
        lumN > 0.03 &&
        chroma < 0.16 &&
        (veryDark || darkVsWall || (coolGlass && lumN > 0.05))
      ) {
        let t = (0.55 - lumN) / 0.47;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const target = 0.42 - 0.2 * (0.25 + 0.75 * t);
        if (target < rv) rv = target;
      }
      // Bright cool sky-reflecting glass (smooth, low chroma, brighter than wall).
      if (
        smooth &&
        lumN > 0.68 &&
        chroma < 0.1 &&
        cool > 0.01 &&
        lumN > bigMean + 0.02 &&
        rv > 0.34
      ) {
        rv = 0.34;
      }
      // Saturated / high-contrast acrylic or metal shopfront signboards.
      const signChroma = chroma > 0.28 && lumN > 0.18 && lumN < 0.92;
      const brightSign = lumN > 0.72 && chroma > 0.1 && lv > 8;
      if (signChroma || brightSign) {
        let detail = lv * (1 / 32);
        if (detail > 1) detail = 1;
        let t = chroma * 1.6 + detail * 0.25;
        if (t > 1) t = 1;
        const target = 0.42 - 0.14 * t;
        if (target < rv) rv = target;
      }
      if (rv < 0.22) rv = 0.22;
      else if (rv > 0.94) rv = 0.94;
      const rb = (rv * 255 + 0.5) | 0;
      const rp = ry * roughW + rx;
      if (rough32) {
        rough32[rp] = 0xff000000 | (rb << 16) | (rb << 8) | rb;
      } else {
        const rpi = rp * 4;
        rough[rpi] = rb;
        rough[rpi + 1] = rb;
        rough[rpi + 2] = rb;
        rough[rpi + 3] = 255;
      }
    }
  }

  return {
    bumpData: bump,
    bumpWidth: width,
    bumpHeight: height,
    roughnessData: rough,
    roughnessWidth: roughW,
    roughnessHeight: roughH,
  };
}

function reliefNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function yieldToMainThread(): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof setTimeout === 'function') setTimeout(resolve, 0);
    else resolve();
  });
}

/**
 * Fail-safe main-thread mirror of `synthesizeAtlasRelief` (used only when no
 * Web Worker / OffscreenCanvas is available). Identical math, but yields to
 * the event loop whenever a row slice exceeds `1 ms` so a single synchronous
 * slice stays well under the 16.6 ms frame budget. Runs at `<= 512²`.
 */
async function synthesizeAtlasReliefChunked(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<SynthesizedAtlasRelief> {
  const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  const pixelCount = width * height;
  const lum = new Uint8Array(pixelCount);
  const bump = new Uint8Array(pixelCount * 4);
  const bump32 = littleEndian ? new Uint32Array(bump.buffer) : null;

  // Pass 1: Rec.709 luminance + coarse wall means.
  const coarseW = (width + 15) >> 4;
  const coarseH = (height + 15) >> 4;
  const coarseSum = new Uint32Array(coarseW * coarseH);
  let sliceStart = reliefNowMs();
  for (let y = 0; y < height; y++) {
    const coarseRow = (y >> 4) * coarseW;
    let p = y * width;
    for (let x = 0, i = p * 4; x < width; x++, p++, i += 4) {
      const l = (rgba[i] * 54 + rgba[i + 1] * 183 + rgba[i + 2] * 19) >> 8;
      lum[p] = l;
      coarseSum[coarseRow + (x >> 4)] += l;
    }
    if (reliefNowMs() - sliceStart >= RELIEF_FALLBACK_SLICE_BUDGET_MS) {
      await yieldToMainThread();
      sliceStart = reliefNowMs();
    }
  }
  const coarseMean = new Float32Array(coarseW * coarseH);
  for (let by = 0; by < coarseH; by++) {
    const y0 = by << 4;
    const bh = Math.min(height, y0 + 16) - y0;
    for (let bx = 0; bx < coarseW; bx++) {
      const x0 = bx << 4;
      const bw = Math.min(width, x0 + 16) - x0;
      coarseMean[by * coarseW + bx] = coarseSum[by * coarseW + bx] / (bw * bh) / 255;
    }
  }

  // Pass 2: 3×3 Sobel luminance-gradient micro-relief height field (bumpMap).
  const wm1 = width - 1;
  sliceStart = reliefNowMs();
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const up = (y > 0 ? y - 1 : 0) * width;
    const down = (y < height - 1 ? y + 1 : height - 1) * width;
    let a = lum[up];
    let b = a;
    let c = a;
    let d = lum[row];
    let e = d;
    let f = d;
    let g = lum[down];
    let h = g;
    let i = g;
    for (let x = 0; x < width; x++) {
      const xp = x < wm1 ? x + 1 : wm1;
      a = b;
      b = c;
      c = lum[up + xp];
      d = e;
      e = f;
      f = lum[row + xp];
      g = h;
      h = i;
      i = lum[down + xp];

      let gx = c + f + f + i - a - d - d - g;
      if (gx < 0) gx = -gx;
      let gy = g + h + h + i - a - b - b - c;
      if (gy < 0) gy = -gy;
      const edge = (gx + gy) * (1 / 2040);
      const lumN = e * (1 / 255);
      const detail = lumN - (a + b + c + d + e + f + g + h + i) * (1 / 2295);
      let heightN = 0.5 + (lumN - 0.5) * 0.35 + detail * 1.6 + edge * 0.55;
      if (heightN < 0) heightN = 0;
      else if (heightN > 1) heightN = 1;
      const hb = (heightN * 255 + 0.5) | 0;
      const p = row + x;
      if (bump32) {
        bump32[p] = 0xff000000 | (hb << 16) | (hb << 8) | hb;
      } else {
        const pi = p * 4;
        bump[pi] = hb;
        bump[pi + 1] = hb;
        bump[pi + 2] = hb;
        bump[pi + 3] = 255;
      }
    }
    if (reliefNowMs() - sliceStart >= RELIEF_FALLBACK_SLICE_BUDGET_MS) {
      await yieldToMainThread();
      sliceStart = reliefNowMs();
    }
  }

  // Pass 3: half-resolution roughness mask (glass/signboard vs matte masonry).
  const roughW = Math.max(1, width >> 1);
  const roughH = Math.max(1, height >> 1);
  const rough = new Uint8Array(roughW * roughH * 4);
  const rough32 = littleEndian ? new Uint32Array(rough.buffer) : null;
  sliceStart = reliefNowMs();
  for (let ry = 0; ry < roughH; ry++) {
    const y = Math.min(ry * 2, height - 1);
    const up = Math.max(0, y - 2) * width;
    const row = y * width;
    const down = Math.min(height - 1, y + 2) * width;
    const coarseRow = (y >> 4) * coarseW;
    for (let rx = 0; rx < roughW; rx++) {
      const x = Math.min(rx * 2, width - 1);
      const xm = Math.max(0, x - 2);
      const xp = Math.min(width - 1, x + 2);
      const a = lum[up + xm];
      const c = lum[up + xp];
      const g = lum[down + xm];
      const i = lum[down + xp];
      const e = lum[row + x];

      const lv = (Math.abs(a - i) + Math.abs(c - g)) * 0.5;
      const lumN = e * (1 / 255);
      const bigMean = coarseMean[coarseRow + (x >> 4)];
      const pi = (row + x) * 4;
      const r = rgba[pi] * (1 / 255);
      const gg = rgba[pi + 1] * (1 / 255);
      const bl = rgba[pi + 2] * (1 / 255);
      let maxc = r > gg ? r : gg;
      if (bl > maxc) maxc = bl;
      let minc = r < gg ? r : gg;
      if (bl < minc) minc = bl;
      const chroma = maxc - minc;
      const cool = bl - r;

      let rv = 0.86;
      let varMod = (lv - 11) * 0.003;
      if (varMod < -0.06) varMod = -0.06;
      else if (varMod > 0.08) varMod = 0.08;
      rv += varMod;

      const smooth = lv < 12;
      const darkVsWall = lumN < bigMean - 0.07;
      const veryDark = lumN > 0.03 && lumN < 0.27;
      const coolGlass = cool > 0.03 && lumN < bigMean - 0.02;
      if (
        smooth &&
        lumN < 0.55 &&
        lumN > 0.03 &&
        chroma < 0.16 &&
        (veryDark || darkVsWall || (coolGlass && lumN > 0.05))
      ) {
        let t = (0.55 - lumN) / 0.47;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const target = 0.42 - 0.2 * (0.25 + 0.75 * t);
        if (target < rv) rv = target;
      }
      if (
        smooth &&
        lumN > 0.68 &&
        chroma < 0.1 &&
        cool > 0.01 &&
        lumN > bigMean + 0.02 &&
        rv > 0.34
      ) {
        rv = 0.34;
      }
      const signChroma = chroma > 0.28 && lumN > 0.18 && lumN < 0.92;
      const brightSign = lumN > 0.72 && chroma > 0.1 && lv > 8;
      if (signChroma || brightSign) {
        let detail = lv * (1 / 32);
        if (detail > 1) detail = 1;
        let t = chroma * 1.6 + detail * 0.25;
        if (t > 1) t = 1;
        const target = 0.42 - 0.14 * t;
        if (target < rv) rv = target;
      }
      if (rv < 0.22) rv = 0.22;
      else if (rv > 0.94) rv = 0.94;
      const rb = (rv * 255 + 0.5) | 0;
      const rp = ry * roughW + rx;
      if (rough32) {
        rough32[rp] = 0xff000000 | (rb << 16) | (rb << 8) | rb;
      } else {
        const rpi = rp * 4;
        rough[rpi] = rb;
        rough[rpi + 1] = rb;
        rough[rpi + 2] = rb;
        rough[rpi + 3] = 255;
      }
    }
    if (reliefNowMs() - sliceStart >= RELIEF_FALLBACK_SLICE_BUDGET_MS) {
      await yieldToMainThread();
      sliceStart = reliefNowMs();
    }
  }

  return {
    bumpData: bump,
    bumpWidth: width,
    bumpHeight: height,
    roughnessData: rough,
    roughnessWidth: roughW,
    roughnessHeight: roughH,
  };
}

/**
 * Inline Blob Web Worker source. Embeds `synthesizeAtlasRelief` verbatim (via
 * `toString()`) and downsamples the received `ImageBitmap` to the `<= 1024²`
 * relief grid with `OffscreenCanvas`. The worker transfers the bitmap back to
 * the main thread together with the `bump` + `roughness` `ArrayBuffer`s so the
 * main thread pays zero pixel-copy cost and holds no duplicate bitmap.
 */
function buildReliefWorkerSource(): string {
  return `
'use strict';
const RELIEF_BASE_SIZE = ${ATLAS_RELIEF_BASE_SIZE};
const synthesizeAtlasRelief = ${synthesizeAtlasRelief.toString()};
self.onmessage = function (event) {
  const data = event && event.data ? event.data : {};
  const id = data.id;
  const bitmap = data.bitmap;
  try {
    if (!bitmap) throw new Error('missing bitmap');
    const width = bitmap.width;
    const height = bitmap.height;
    const scale = Math.min(1, RELIEF_BASE_SIZE / Math.max(width, height));
    const bw = Math.max(1, Math.round(width * scale));
    const bh = Math.max(1, Math.round(height * scale));
    if (typeof OffscreenCanvas === 'undefined') throw new Error('OffscreenCanvas unavailable');
    const canvas = new OffscreenCanvas(bw, bh);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('2d context unavailable');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';
    ctx.drawImage(bitmap, 0, 0, bw, bh);
    const rgba = ctx.getImageData(0, 0, bw, bh).data;
    const synthesis = synthesizeAtlasRelief(rgba, bw, bh);
    const bumpBuffer = synthesis.bumpData.buffer;
    const roughnessBuffer = synthesis.roughnessData.buffer;
    self.postMessage({
      id: id,
      ok: true,
      bitmap: bitmap,
      bumpBuffer: bumpBuffer,
      bumpWidth: synthesis.bumpWidth,
      bumpHeight: synthesis.bumpHeight,
      roughnessBuffer: roughnessBuffer,
      roughnessWidth: synthesis.roughnessWidth,
      roughnessHeight: synthesis.roughnessHeight
    }, [bitmap, bumpBuffer, roughnessBuffer]);
  } catch (err) {
    try {
      self.postMessage(
        { id: id, ok: false, bitmap: bitmap, error: String(err && err.message ? err.message : err) },
        bitmap ? [bitmap] : []
      );
    } catch (postErr) {
      try { self.postMessage({ id: id, ok: false, error: String(err) }); } catch (ignored) {}
    }
  }
};
`;
}

/**
 * Rasterise a decoded atlas page into a flat RGBA pixel buffer at the relief
 * base grid (`<= 1024²`) via an offscreen 2D canvas. Returns `null` when no
 * canvas implementation is available so callers simply skip relief synthesis.
 */
function readAtlasReliefPixels(
  source: CanvasImageSource,
  targetWidth: number,
  targetHeight: number,
): Uint8ClampedArray | null {
  try {
    let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
    if (typeof OffscreenCanvas !== 'undefined') {
      ctx = new OffscreenCanvas(targetWidth, targetHeight).getContext('2d', {
        willReadFrequently: true,
      });
    } else if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    }
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';
    ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
    return ctx.getImageData(0, 0, targetWidth, targetHeight).data;
  } catch {
    return null;
  }
}

function createReliefDataTexture(
  data: Uint8Array,
  width: number,
  height: number,
  name: string,
  anisotropy: number,
  flipY: boolean,
): THREE.DataTexture {
  const texture = new THREE.DataTexture(
    data,
    width,
    height,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  texture.name = name;
  // Height / roughness are linear data, never sRGB-decoded.
  texture.colorSpace = THREE.NoColorSpace;
  // Match the color atlas orientation 1:1 so relief aligns with photo pixels.
  texture.flipY = flipY;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = anisotropy;
  texture.unpackAlignment = 1;
  texture.needsUpdate = true;
  return texture;
}

/**
 * 1×1 neutral placeholder relief `DataTexture` attached to every material in
 * Phase 1 so `USE_BUMPMAP` / `USE_ROUGHNESSMAP` compile once at boot. Its
 * cache key deliberately differs from the promoted mipmapped DataTexture
 * (`minFilter` LinearFilter vs LinearMipmapLinearFilter, `generateMipmaps`
 * false vs true) so Three.js allocates fresh immutable `texStorage2D` at the
 * real `1024²` / `512²` dimensions instead of reusing the 1×1 storage.
 */
function createPlaceholderReliefTexture(
  index: number,
  kind: 'bump' | 'roughness',
  value: number,
  anisotropy: number,
  flipY: boolean,
): THREE.DataTexture {
  const data = new Uint8Array([value, value, value, 255]);
  const texture = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  texture.name = `real-facade-atlas-${index}-${kind}`;
  texture.colorSpace = THREE.NoColorSpace;
  texture.flipY = flipY;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.anisotropy = anisotropy;
  texture.unpackAlignment = 1;
  texture.needsUpdate = true;
  return texture;
}

function createPlaceholderReliefMaps(
  index: number,
  anisotropy: number,
  flipY: boolean,
): AtlasReliefMaps {
  return {
    bumpMap: createPlaceholderReliefTexture(
      index,
      'bump',
      PLACEHOLDER_BUMP_VALUE,
      anisotropy,
      flipY,
    ),
    roughnessMap: createPlaceholderReliefTexture(
      index,
      'roughness',
      PLACEHOLDER_ROUGHNESS_VALUE,
      anisotropy,
      flipY,
    ),
  };
}

/**
 * Swap the real synthesized `<= 1024²` / `<= 512²` data into the existing
 * placeholder `DataTexture` in place (same JS object identity, so materials
 * never need `needsUpdate` and shaders never recompile).
 */
function promoteReliefTexture(
  texture: THREE.DataTexture,
  data: Uint8Array,
  width: number,
  height: number,
  index: number,
  kind: 'bump' | 'roughness',
  anisotropy: number,
  flipY: boolean,
): void {
  texture.image = { data, width, height };
  texture.name = `real-facade-atlas-${index}-${kind}`;
  texture.colorSpace = THREE.NoColorSpace;
  texture.flipY = flipY;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = anisotropy;
  texture.unpackAlignment = 1;
  texture.needsUpdate = true;
}

/**
 * Synthesize pixel-aligned bump + roughness `DataTexture`s for one decoded
 * atlas page. Never throws: any failure warns and returns `null`, letting the
 * color atlas render with its flat material fallback.
 */
function buildAtlasReliefMaps(
  image: unknown,
  anisotropy: number,
  flipY: boolean,
  index: number,
): AtlasReliefMaps | null {
  try {
    if (!image || typeof image !== 'object') return null;
    const { width, height } = readImageDimensions(image);
    if (width <= 0 || height <= 0) return null;
    const scale = Math.min(1, ATLAS_RELIEF_BASE_SIZE / Math.max(width, height));
    const baseWidth = Math.max(1, Math.round(width * scale));
    const baseHeight = Math.max(1, Math.round(height * scale));
    const rgba = readAtlasReliefPixels(image as CanvasImageSource, baseWidth, baseHeight);
    if (!rgba) return null;
    const synthesis = synthesizeAtlasRelief(rgba, baseWidth, baseHeight);
    return {
      bumpMap: createReliefDataTexture(
        synthesis.bumpData,
        synthesis.bumpWidth,
        synthesis.bumpHeight,
        `real-facade-atlas-${index}-bump`,
        anisotropy,
        flipY,
      ),
      roughnessMap: createReliefDataTexture(
        synthesis.roughnessData,
        synthesis.roughnessWidth,
        synthesis.roughnessHeight,
        `real-facade-atlas-${index}-roughness`,
        anisotropy,
        flipY,
      ),
    };
  } catch (err) {
    console.warn(`[facadeAtlas] relief synthesis failed for atlas ${index}; using flat material:`, err);
    return null;
  }
}

/** Attach synthesized bump/roughness maps to an atlas material. */
function attachReliefToMaterial(
  material: THREE.MeshStandardMaterial,
  relief: AtlasReliefMaps | null,
): void {
  if (!relief) return;
  material.bumpMap = relief.bumpMap;
  material.bumpScale = ATLAS_BUMP_SCALE;
  material.roughnessMap = relief.roughnessMap;
  // roughnessMap.g stores absolute physical roughness (0.22..0.94), so the
  // scalar multiplier is neutral 1 rather than the flat ATLAS_ROUGHNESS value.
  material.roughness = 1;
  material.needsUpdate = true;
}

/** Key format shared between the loader and `buildingBuilder`. */
export function realFacadeKey(fid: string, edgeIndex: number): string {
  return `${fid}:${edgeIndex}`;
}

function resolveBaseUrl(): string {
  const env = (import.meta as unknown as { env?: { BASE_URL?: string } }).env;
  const base = env?.BASE_URL ?? '/';
  return base.endsWith('/') ? base : `${base}/`;
}

/**
 * Resolve an atlas path from the manifest. The pipeline emits root-relative
 * `./assets/facades/facade-atlas-N.webp` strings, so those resolve against the
 * app base URL; absolute URLs and `/...` paths are used as-is; bare filenames
 * resolve relative to the manifest directory.
 */
function resolveAtlasUrl(raw: string, manifestUrl: string): string {
  if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(raw) || raw.startsWith('data:') || raw.startsWith('blob:')) {
    return raw;
  }
  if (raw.startsWith('/')) return raw;
  if (raw.startsWith('./') || raw.startsWith('../')) {
    const base = resolveBaseUrl();
    return `${base}${raw.replace(/^(?:\.\/)+/, '')}`;
  }
  if (raw.includes('/')) return `${resolveBaseUrl()}${raw}`;
  const dir = manifestUrl.slice(0, manifestUrl.lastIndexOf('/') + 1);
  return `${dir}${raw}`;
}

function resolveAnisotropy(renderer?: THREE.WebGLRenderer): number {
  if (!renderer) return MAX_ATLAS_ANISOTROPY;
  try {
    const raw = renderer.capabilities?.getMaxAnisotropy?.();
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      // Unknown hardware cap: request the full 16 (Three.js clamps on upload).
      return MAX_ATLAS_ANISOTROPY;
    }
    return Math.min(MAX_ATLAS_ANISOTROPY, Math.max(1, Math.floor(raw)));
  } catch {
    return MAX_ATLAS_ANISOTROPY;
  }
}

function defaultAtlasPath(index: number): string {
  return `${DEFAULT_ATLAS_DIR}${DEFAULT_ATLAS_PREFIX}${index}${DEFAULT_ATLAS_SUFFIX}`;
}

/**
 * Duck-typed check for the host app having finished its boot + first rendered
 * frame (`main.ts` sets `window.__YUTAI_APP__.ready = true` right after the
 * first `renderFrame`). Used only as an accelerator for the Tier-1 promotion
 * gate; safe no-op for standalone callers.
 */
function isHostAppReady(): boolean {
  try {
    const host = globalThis as unknown as { __YUTAI_APP__?: { ready?: unknown } };
    return host.__YUTAI_APP__?.ready === true;
  } catch {
    return false;
  }
}

/**
 * Read Three.js's monotonic render-frame counter, or `null` when the renderer
 * does not expose one (mock/custom renderers). Used to hold Tier-1 promotions
 * until the app has started rendering its first frame.
 */
function readRendererFrame(renderer: THREE.WebGLRenderer | undefined): number | null {
  if (!renderer) return null;
  try {
    const info = (renderer as unknown as {
      info?: { render?: { frame?: unknown } };
    }).info;
    const frame = info?.render?.frame;
    return typeof frame === 'number' && Number.isFinite(frame) ? frame : null;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Dusk emissive response for the street-view photo material                  */
/* -------------------------------------------------------------------------- */

/**
 * Lightweight `onBeforeCompile` hook that lets the real photo facades come
 * alive at dusk / golden hour without altering the afternoon look at all:
 *
 *  - `afternoon` (glow = 0): nothing is added, the material is pixel-identical
 *    to the untouched photo.
 *  - `golden` / `dusk` (glow ≈ 0.38 / 1.0): ground-floor shopfront bands
 *    (world y ≈ 0.15–4.2 m) and bright / saturated signboard pixels emit warm
 *    tungsten light derived from the photo's own colours, so shopfronts read
 *    as inviting lit interiors + lightboxes instead of dead black.
 *
 * Glow can be driven explicitly through `atlas.setEmissiveIntensity(value)`
 * (0 afternoon → 0.38 golden → 1.0 dusk). Until that is called, the shader
 * auto-derives the same ramp from the live directional-fog back colour, which
 * `applyTimeOfDay` already updates per preset — so dusk works even when no
 * caller drives the material directly.
 */

interface FacadeGlowUniforms {
  uYutaiFacadeGlow: { value: number };
  uYutaiFacadeGlowOverride: { value: number };
}

const FACADE_GLOW_PATCH_KEY = 'yutai-real-facade-glow-v1';

const FACADE_GLOW_VERTEX_DECL = /* glsl */ `varying float vYutaiFacadeWorldY;`;

const FACADE_GLOW_VERTEX_BODY = /* glsl */ `
	{
		vec4 yutaiFacadeWorld = vec4( transformed, 1.0 );
		#ifdef USE_INSTANCING
			yutaiFacadeWorld = instanceMatrix * yutaiFacadeWorld;
		#endif
		yutaiFacadeWorld = modelMatrix * yutaiFacadeWorld;
		vYutaiFacadeWorldY = yutaiFacadeWorld.y;
	}
`;

const FACADE_GLOW_FRAGMENT_DECL = /* glsl */ `
varying float vYutaiFacadeWorldY;
uniform float uYutaiFacadeGlow;
uniform float uYutaiFacadeGlowOverride;
`;

/** Capture the raw photo albedo (linear) right after the atlas map sample. */
const FACADE_GLOW_PHOTO_CAPTURE = /* glsl */ `vec3 yutaiFacadePhoto = diffuseColor.rgb;`;

const FACADE_GLOW_AUTO_EXPR = /* glsl */ `
	float yutaiFogBackLum = dot( uFogBackColor, vec3( 0.2126, 0.7152, 0.0722 ) );
	// linear back-colour luminance: afternoon ≈ 0.41 → 0, golden ≈ 0.23 → 0.38, dusk ≈ 0.03 → 1.0
	float yutaiAutoGlow = 1.0 - smoothstep( 0.06, 0.35, yutaiFogBackLum );
`;

const FACADE_GLOW_NO_AUTO_EXPR = /* glsl */ `float yutaiAutoGlow = 0.0;`;

function facadeGlowFragmentBody(hasFogUniforms: boolean): string {
  return /* glsl */ `
	{
		${hasFogUniforms ? FACADE_GLOW_AUTO_EXPR : FACADE_GLOW_NO_AUTO_EXPR}
		float yutaiGlow = mix( yutaiAutoGlow, uYutaiFacadeGlow, uYutaiFacadeGlowOverride );
		if ( yutaiGlow > 0.001 ) {
			vec3 yutaiPhoto = yutaiFacadePhoto;
			float yutaiLum = dot( yutaiPhoto, vec3( 0.2126, 0.7152, 0.0722 ) );
			float yutaiSat =
				max( yutaiPhoto.r, max( yutaiPhoto.g, yutaiPhoto.b ) ) -
				min( yutaiPhoto.r, min( yutaiPhoto.g, yutaiPhoto.b ) );
			// Ground-floor shopfront band (building base sits at y ≈ 0.15 m).
			float yutaiGroundBand = 1.0 - smoothstep( 3.1, 4.4, vYutaiFacadeWorldY );
			float yutaiShopMask = yutaiGroundBand *
				( 0.55 + 0.45 * smoothstep( 0.02, 0.35, yutaiLum + yutaiSat * 0.4 ) );
			// Saturated signage (red/gold/blue shop signs) or very bright lightbox faces.
			float yutaiSignMask = clamp(
				smoothstep( 0.18, 0.50, yutaiSat ) * smoothstep( 0.05, 0.20, yutaiLum ) +
				smoothstep( 0.72, 1.05, yutaiLum ),
				0.0, 1.0 );
			totalEmissiveRadiance += (
				yutaiPhoto * vec3( 1.0, 0.80, 0.54 ) * ( 0.95 * yutaiShopMask + 0.80 * yutaiSignMask ) +
				vec3( 1.0, 0.62, 0.30 ) * ( 0.10 * yutaiShopMask ) +
				vec3( 1.0, 0.74, 0.42 ) * ( 0.06 * yutaiSignMask )
			) * yutaiGlow;
		}
	}
`;
}

function applyFacadeDuskGlow(
  material: THREE.MeshStandardMaterial,
  glow: FacadeGlowUniforms,
  hasFogUniforms: boolean,
): void {
  const previousOnBeforeCompile = material.onBeforeCompile;
  const previousCacheKey = material.customProgramCacheKey
    ? material.customProgramCacheKey.call(material)
    : '';

  material.onBeforeCompile = (shader, renderer) => {
    if (typeof previousOnBeforeCompile === 'function') {
      previousOnBeforeCompile.call(material, shader, renderer);
    }

    shader.uniforms.uYutaiFacadeGlow = glow.uYutaiFacadeGlow;
    shader.uniforms.uYutaiFacadeGlowOverride = glow.uYutaiFacadeGlowOverride;

    if (shader.vertexShader.includes('#include <common>')) {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <common>',
        `#include <common>\n${FACADE_GLOW_VERTEX_DECL}`,
      );
    }
    if (shader.vertexShader.includes('#include <project_vertex>')) {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <project_vertex>',
        `#include <project_vertex>\n${FACADE_GLOW_VERTEX_BODY}`,
      );
    }
    if (shader.fragmentShader.includes('#include <common>')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <common>',
        `#include <common>\n${FACADE_GLOW_FRAGMENT_DECL}`,
      );
    }
    if (shader.fragmentShader.includes('#include <map_fragment>')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        `#include <map_fragment>\n${FACADE_GLOW_PHOTO_CAPTURE}`,
      );
    }
    if (shader.fragmentShader.includes('#include <emissivemap_fragment>')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>\n${facadeGlowFragmentBody(hasFogUniforms)}`,
      );
    }
  };

  material.customProgramCacheKey = () => `${previousCacheKey}::${FACADE_GLOW_PATCH_KEY}`;
  material.userData.yutaiFacadeGlow = glow;

  // Route direct `material.emissiveIntensity = v` writes (e.g. buildingBuilder's
  // `drive()` helper in setDuskGlow) onto the shared glow uniform, so wiring
  // against the standard material property also drives this shader hook.
  Object.defineProperty(material, 'emissiveIntensity', {
    configurable: true,
    enumerable: true,
    get() {
      return glow.uYutaiFacadeGlowOverride.value > 0 ? glow.uYutaiFacadeGlow.value : 0;
    },
    set(value: number) {
      const v = Number.isFinite(value) ? Math.max(0, value) : 0;
      glow.uYutaiFacadeGlow.value = v;
      glow.uYutaiFacadeGlowOverride.value = 1;
    },
  });

  material.needsUpdate = true;
}

/** Coerce finite numbers (and finite numeric strings) to a number, else null. */
function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function clampUnit(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseEntry(raw: unknown): RealFacadeEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as RawManifestEntry;
  if (typeof r.fid !== 'string' || r.fid.length === 0) return null;

  const edgeIndex = toFiniteNumber(r.edgeIndex);
  const atlasIndex = toFiniteNumber(r.atlasIndex ?? r.atlas_index);
  const rawU0 = toFiniteNumber(r.u0);
  const rawV0 = toFiniteNumber(r.v0);
  const rawU1 = toFiniteNumber(r.u1);
  const rawV1 = toFiniteNumber(r.v1);
  const widthM = toFiniteNumber(r.widthM);
  const heightM = toFiniteNumber(r.heightM);
  if (edgeIndex === null || !Number.isInteger(edgeIndex) || edgeIndex < 0) return null;
  if (atlasIndex === null || !Number.isInteger(atlasIndex) || atlasIndex < 0) return null;
  if (rawU0 === null || rawV0 === null || rawU1 === null || rawV1 === null) return null;
  if (widthM === null || heightM === null) return null;

  // Clamp the atlas rect into [0, 1] independently of the atlas count and
  // reject degenerate / inverted rects so no quad can sample UVs outside
  // the texture or collapse to a line.
  const u0 = clampUnit(rawU0);
  const v0 = clampUnit(rawV0);
  const u1 = clampUnit(rawU1);
  const v1 = clampUnit(rawV1);
  if (u1 - u0 < MIN_RECT_SIZE || v1 - v0 < MIN_RECT_SIZE) return null;

  const entry: RealFacadeEntry = {
    fid: r.fid,
    edgeIndex,
    atlasIndex,
    u0,
    v0,
    u1,
    v1,
    widthM,
    heightM,
  };
  const stationId = nonEmptyString(r.stationId);
  if (stationId) entry.stationId = stationId;
  const captureDate = nonEmptyString(r.captureDate) ?? nonEmptyString(r.capture_date);
  if (captureDate) entry.captureDate = captureDate;
  const score = toFiniteNumber(r.score);
  if (score !== null) entry.score = score;
  return entry;
}

/** Unambiguous pipeline corridor-tag aliases → canonical bucket keys. */
const CORRIDOR_TAG_ALIASES: Readonly<Record<string, RealFacadeCorridorBucket>> = {
  guanyu_2021: '观鱼大街',
  jianshe_2021: '建设路',
  huling3_2021: '湖凌三路',
  huling2_south_2016: '湖陵二路',
  yuxin1_2016: '鱼新一路',
};

const CANONICAL_CORRIDOR_BUCKET_SET: ReadonlySet<string> = new Set<string>(
  REAL_FACADE_CORRIDOR_BUCKETS,
);

/**
 * Map a corridor bucket, road display name or pipeline corridor tag onto one
 * of the 9 canonical buckets (mirrors W3 `resolve_corridor_bucket` naming).
 * Returns `null` when no exact/known match exists.
 */
export function normalizeCorridorBucket(value: unknown): RealFacadeCorridorBucket | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw.length === 0) return null;
  if (CANONICAL_CORRIDOR_BUCKET_SET.has(raw)) return raw as RealFacadeCorridorBucket;
  const tag = CORRIDOR_TAG_ALIASES[raw];
  if (tag) return tag;
  if (raw.includes('孝贤大道')) return '孝贤大道';
  if (raw.includes('观鱼') || raw.includes('北环路') || raw.includes('滨湖大道')) return '观鱼大街';
  if (raw.includes('建设路')) return '建设路';
  if (raw.includes('湖凌三路') || raw.includes('湖陵三路')) return '湖凌三路';
  if (raw.includes('鱼新一路')) return '鱼新一路';
  if (raw.includes('鱼新二路')) return '鱼新二路';
  if (raw.includes('湖陵二路') || raw.includes('湖凌二路')) return '湖陵二路';
  return null;
}

function isCorridorTemplateRecord(value: unknown): value is RealFacadeCorridorTemplate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.fid === 'string' ||
    typeof r.u0 === 'number' ||
    typeof r.v0 === 'number' ||
    typeof r.u1 === 'number' ||
    typeof r.v1 === 'number' ||
    typeof r.edgeIndex === 'number'
  );
}

/**
 * Look up curated templates for a corridor bucket or road display name.
 * A non-empty matched bucket wins; otherwise falls back to the manifest's
 * `default_core` / `default_south` fallback buckets (in the preferred order),
 * then to an empty list. Never throws.
 */
export function lookupCorridorTemplates(
  templates: RealFacadeCorridorTemplates | null | undefined,
  bucketOrRoad: string | null | undefined,
  fallback: 'default_core' | 'default_south' = 'default_core',
): readonly RealFacadeCorridorTemplate[] {
  const corridors = templates?.corridors;
  if (!corridors) return [];
  const bucket = normalizeCorridorBucket(bucketOrRoad);
  if (bucket) {
    const direct = corridors[bucket];
    if (Array.isArray(direct) && direct.length > 0) return direct;
  }
  const fallbackOrder: ReadonlyArray<'default_core' | 'default_south'> =
    fallback === 'default_south'
      ? ['default_south', 'default_core']
      : ['default_core', 'default_south'];
  for (const key of fallbackOrder) {
    const list = corridors[key];
    if (Array.isArray(list) && list.length > 0) return list;
  }
  return [];
}

/**
 * Parse + normalize the optional manifest `corridorTemplates` metadata.
 *
 * Accepts:
 *  - the Wave 12 (W3) nested document
 *    `{ schema, schemaVersion, atlasSize, tier0AtlasCount, total, target,
 *       thresholds, byCorridor, corridors: { "<bucket>": [tpl, ...] },
 *       templates: [tpl, ...] }`;
 *  - a legacy flat bucket map `{ "<bucket>": [tpl, ...] }` or
 *    `{ "<bucket>": tpl }`;
 *  - a legacy flat template map `{ "<id>": tpl }`;
 *  - a bare template array `[tpl, ...]`;
 *  - absent / malformed input (`undefined`) → an empty, well-formed document.
 *
 * The result always exposes all 9 canonical buckets (incl. `default_core` /
 * `default_south`). Malformed templates are dropped; templates without a
 * recognizable bucket land in `default_core`. Never throws.
 */
function parseCorridorTemplates(raw: unknown): RealFacadeCorridorTemplates {
  const corridors: Record<string, RealFacadeCorridorTemplate[]> = {};
  for (const bucket of REAL_FACADE_CORRIDOR_BUCKETS) corridors[bucket] = [];

  const pushTemplate = (
    bucketHint: unknown,
    template: RealFacadeCorridorTemplate,
  ): void => {
    const bucket =
      normalizeCorridorBucket(template.corridor) ??
      normalizeCorridorBucket(bucketHint) ??
      'default_core';
    (corridors[bucket] ??= []).push(template);
  };

  let schema: string | undefined;
  let schemaVersion: string | undefined;
  let atlasSize: number | undefined;
  let tier0AtlasCount: number | undefined;
  let target: Record<string, unknown> | undefined;
  let thresholds: Record<string, unknown> | undefined;

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isCorridorTemplateRecord(item)) pushTemplate(item.corridor, item);
    }
  } else if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    schema = nonEmptyString(record.schema) ?? undefined;
    schemaVersion = nonEmptyString(record.schemaVersion) ?? undefined;
    const parsedAtlasSize = toFiniteNumber(record.atlasSize);
    if (parsedAtlasSize !== null) atlasSize = parsedAtlasSize;
    const parsedTier0 = toFiniteNumber(record.tier0AtlasCount);
    if (parsedTier0 !== null) tier0AtlasCount = parsedTier0;
    if (record.target && typeof record.target === 'object' && !Array.isArray(record.target)) {
      target = record.target as Record<string, unknown>;
    }
    if (
      record.thresholds &&
      typeof record.thresholds === 'object' &&
      !Array.isArray(record.thresholds)
    ) {
      thresholds = record.thresholds as Record<string, unknown>;
    }

    const nested = record.corridors;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      // Wave 12 nested document: corridors is a bucket → templates[] map.
      for (const [bucketKey, value] of Object.entries(nested as Record<string, unknown>)) {
        if (Array.isArray(value)) {
          for (const item of value) {
            if (isCorridorTemplateRecord(item)) pushTemplate(bucketKey, item);
          }
        } else if (isCorridorTemplateRecord(value)) {
          pushTemplate(bucketKey, value);
        }
      }
    } else {
      // Legacy flat maps: bucket → templates[] / bucket → template, or
      // template id → template. Known document metadata keys are skipped.
      for (const [key, value] of Object.entries(record)) {
        if (
          key === 'schema' ||
          key === 'schemaVersion' ||
          key === 'atlasSize' ||
          key === 'tier0AtlasCount' ||
          key === 'total' ||
          key === 'target' ||
          key === 'thresholds' ||
          key === 'byCorridor' ||
          key === 'templates' ||
          key === 'corridors'
        ) {
          continue;
        }
        if (Array.isArray(value)) {
          for (const item of value) {
            if (isCorridorTemplateRecord(item)) pushTemplate(key, item);
          }
        } else if (isCorridorTemplateRecord(value)) {
          // Flat template map: bucket comes from the template's own corridor
          // field, or the map key when it names a known bucket; otherwise
          // default_core (pushTemplate tries template.corridor first).
          pushTemplate(key, value);
        }
      }
    }

    // A nested document may carry only the flat `templates` list (no
    // `corridors` map, or an empty one): group by each template's corridor.
    const flatTemplates = record.templates;
    if (Array.isArray(flatTemplates)) {
      let parsedCount = 0;
      for (const bucket of REAL_FACADE_CORRIDOR_BUCKETS) parsedCount += corridors[bucket]!.length;
      if (parsedCount === 0) {
        for (const item of flatTemplates) {
          if (isCorridorTemplateRecord(item)) pushTemplate(item.corridor, item);
        }
      }
    }
  }

  const byCorridor: Record<string, number> = {};
  const flat: RealFacadeCorridorTemplate[] = [];
  for (const bucket of REAL_FACADE_CORRIDOR_BUCKETS) {
    const list = corridors[bucket]!;
    byCorridor[bucket] = list.length;
    for (const template of list) flat.push(template);
  }

  const result: RealFacadeCorridorTemplates = {
    total: flat.length,
    corridors,
    templates: flat,
    byCorridor,
  };
  if (schema !== undefined) result.schema = schema;
  if (schemaVersion !== undefined) result.schemaVersion = schemaVersion;
  if (atlasSize !== undefined) result.atlasSize = atlasSize;
  if (tier0AtlasCount !== undefined) result.tier0AtlasCount = tier0AtlasCount;
  if (target !== undefined) result.target = target;
  if (thresholds !== undefined) result.thresholds = thresholds;
  return result;
}

/**
 * Resolve the boot-critical Tier-0 page count from optional manifest data.
 *
 * W3 `apply_atlas_tier_metadata` emits `tier0AtlasCount` (clamped to
 * `[0, atlas_count]`) plus `tierMetadata.tier0AtlasCount`, `tier0AtlasIndices`
 * and per-atlas `atlasTiers[].tier = "tier0" | "tier1"`. Older manifests lack
 * all of these and fall back to `min(4, totalPages)` (atlas indices 0..3).
 */
function resolveTier0AtlasCount(manifest: RawFacadeManifest, totalPages: number): number {
  const candidates: unknown[] = [manifest.tier0AtlasCount, manifest.tier_0_atlas_count];
  const tierMetadata = manifest.tierMetadata;
  if (tierMetadata && typeof tierMetadata === 'object' && !Array.isArray(tierMetadata)) {
    candidates.push((tierMetadata as RawFacadeTierMetadata).tier0AtlasCount);
  }
  if (Array.isArray(manifest.tier0AtlasIndices)) {
    candidates.push(manifest.tier0AtlasIndices.length);
  }
  if (Array.isArray(manifest.atlasTiers)) {
    let tier0Count = 0;
    for (const item of manifest.atlasTiers) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if ((item as RawFacadeAtlasTier).tier === 'tier0') tier0Count += 1;
    }
    if (tier0Count > 0) candidates.push(tier0Count);
  }
  for (const candidate of candidates) {
    const raw = toFiniteNumber(candidate);
    if (raw === null) continue;
    const floored = Math.floor(raw);
    if (!Number.isFinite(floored) || floored < 0) continue;
    return Math.min(totalPages, floored);
  }
  return Math.min(DEFAULT_TIER0_ATLAS_COUNT, totalPages);
}

async function fetchManifest(url: string): Promise<RawFacadeManifest | null> {
  if (typeof fetch !== 'function') {
    console.warn('[facadeAtlas] fetch unavailable; skipping real facade atlases');
    return null;
  }
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) {
      console.warn(`[facadeAtlas] manifest not found (${res.status} ${res.statusText}): ${url}`);
      return null;
    }
    const json = (await res.json()) as unknown;
    if (!json || typeof json !== 'object') {
      console.warn(`[facadeAtlas] manifest is not a JSON object: ${url}`);
      return null;
    }
    return json as RawFacadeManifest;
  } catch (err) {
    console.warn(`[facadeAtlas] failed to load manifest ${url}:`, err);
    return null;
  }
}

/** Read decoded pixel bounds from an HTMLImageElement / ImageBitmap / canvas. */
function readImageDimensions(image: unknown): { width: number; height: number } {
  if (!image || typeof image !== 'object') return { width: 0, height: 0 };
  const img = image as {
    naturalWidth?: number;
    naturalHeight?: number;
    videoWidth?: number;
    videoHeight?: number;
    width?: number;
    height?: number;
  };
  const width = Number(img.naturalWidth ?? img.videoWidth ?? img.width ?? 0);
  const height = Number(img.naturalHeight ?? img.videoHeight ?? img.height ?? 0);
  return {
    width: Number.isFinite(width) ? width : 0,
    height: Number.isFinite(height) ? height : 0,
  };
}

function configureAtlasTexture(texture: THREE.Texture, index: number, anisotropy: number): void {
  texture.name = `real-facade-atlas-${index}`;
  texture.colorSpace = THREE.SRGBColorSpace;
  // Manifest UVs are top-down image coordinates; flipY=false keeps them direct.
  texture.flipY = false;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = anisotropy;
  texture.magFilter = THREE.LinearFilter;
  // WebP atlases decode to HTMLImageElement (via TextureLoader) or ImageBitmap;
  // WebGL2 supports mipmaps for both POT and NPOT sizes. Only fall back to
  // plain LinearFilter when the decoded source exposes no usable bounds, so a
  // decode edge case can never break texture upload.
  const { width, height } = readImageDimensions(texture.image);
  const useMipmaps = width > 0 && height > 0;
  texture.generateMipmaps = useMipmaps;
  texture.minFilter = useMipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  texture.premultiplyAlpha = false;
  texture.needsUpdate = true;
}

/**
 * Neutral 1×1 placeholder colour used only as the pre-decode WebGL texture
 * target for each atlas slot. Boot awaits `atlas.texturesReady` before the
 * first rendered frame, so with the verified real WebP atlases this colour is
 * replaced by the decoded bitmap and never presented on screen.
 */
const PLACEHOLDER_ATLAS_COLOR = '#c8c4bc';

function createPlaceholderAtlasImage(): HTMLCanvasElement | OffscreenCanvas | ImageData | null {
  if (typeof document !== 'undefined') {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = PLACEHOLDER_ATLAS_COLOR;
        ctx.fillRect(0, 0, 1, 1);
        return canvas;
      }
    } catch {
      /* fall through to OffscreenCanvas */
    }
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const canvas = new OffscreenCanvas(1, 1);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = PLACEHOLDER_ATLAS_COLOR;
        ctx.fillRect(0, 0, 1, 1);
        return canvas;
      }
    } catch {
      /* fall through to ImageData */
    }
  }
  if (typeof ImageData !== 'undefined') {
    try {
      // #c8c4bc = rgb(200, 196, 188)
      return new ImageData(new Uint8ClampedArray([200, 196, 188, 255]), 1, 1);
    } catch {
      /* no placeholder image implementation available */
    }
  }
  return null;
}

function createPlaceholderAtlasTexture(index: number, anisotropy: number): THREE.Texture {
  const placeholder = createPlaceholderAtlasImage();
  const texture = new THREE.Texture(placeholder ?? undefined);
  texture.name = `real-facade-atlas-${index}`;
  texture.colorSpace = THREE.SRGBColorSpace;
  // Manifest UVs are top-down image coordinates; flipY=false keeps them direct.
  texture.flipY = false;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = anisotropy;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.premultiplyAlpha = false;
  texture.needsUpdate = true;
  return texture;
}

function createAtlasMaterial(
  originalIndex: number,
  texture: THREE.Texture,
  glowUniforms: FacadeGlowUniforms,
  hasFogUniforms: boolean,
  fogUniforms: FogUniforms | null | undefined,
  relief: AtlasReliefMaps | null = null,
): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    name: `real-facade-atlas-${originalIndex}`,
    map: texture,
    roughness: ATLAS_ROUGHNESS,
    metalness: ATLAS_METALNESS,
    envMapIntensity: ATLAS_ENV_MAP_INTENSITY,
    // Built-in emissive stays black; the dusk response is injected in-shader
    // (applyFacadeDuskGlow) so it is a hard zero in afternoon.
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0,
    side: THREE.FrontSide,
  });
  attachReliefToMaterial(material, relief);
  // Install the glow hook BEFORE the fog patch so the fog wrapper chains it
  // (fog uniforms are read by the auto glow expression when present).
  applyFacadeDuskGlow(material, glowUniforms, hasFogUniforms);
  if (fogUniforms) {
    applyDirectionalHeightFog(material, fogUniforms);
  }
  return material;
}

/**
 * Release every atlas material + texture (color pages and their synthesized
 * bump / roughness `DataTexture`s), closing ImageBitmap sources.
 */
function disposeAtlasResources(
  materials: readonly THREE.Material[],
  textures: readonly THREE.Texture[],
): void {
  for (const material of materials) material.dispose();
  for (const texture of textures) {
    const image = texture.image as { close?: () => void } | null | undefined;
    try {
      image?.close?.();
    } catch {
      /* ignore image cleanup failures */
    }
    texture.dispose();
  }
}

/** Decoded atlas image source; `ImageBitmap` carries a `close()` method. */
type DecodedAtlasImage = TexImageSource | OffscreenCanvas;

/**
 * Decode one atlas WebP off the main thread when possible:
 * `fetch → blob → createImageBitmap(blob, { premultiplyAlpha: 'none',
 * colorSpaceConversion: 'none' })`. Retries without options if the engine
 * rejects the options bag, and falls back to `TextureLoader` when
 * `createImageBitmap` is unavailable.
 */
async function decodeAtlasImage(url: string): Promise<DecodedAtlasImage | null> {
  if (typeof createImageBitmap === 'function' && typeof fetch === 'function') {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}: ${url}`);
    const blob = await res.blob();
    try {
      return await createImageBitmap(blob, {
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'none',
      });
    } catch {
      return await createImageBitmap(blob);
    }
  }
  const texture = await new THREE.TextureLoader().loadAsync(url);
  return (texture.image as DecodedAtlasImage | null | undefined) ?? null;
}

/* -------------------------------------------------------------------------- */
/* Off-thread relief synthesis (inline Blob Web Worker)                        */
/* -------------------------------------------------------------------------- */

function closeAtlasImage(image: unknown): void {
  if (!image || typeof image !== 'object') return;
  const closable = image as { close?: () => void };
  try {
    if (typeof closable.close === 'function') closable.close();
  } catch {
    /* ignore image cleanup failures */
  }
}

function isClosableBitmap(image: unknown): image is ImageBitmap {
  if (!image || typeof image !== 'object') return false;
  if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) return true;
  return typeof (image as { close?: unknown }).close === 'function';
}

/**
 * Fail-safe main-thread relief synthesis used when the Web Worker path is
 * unavailable or fails: `<= 512²` bump + `<= 256²` roughness, frame-chunked.
 */
async function synthesizeReliefFallbackAsync(image: unknown): Promise<SynthesizedAtlasRelief | null> {
  try {
    if (!image || typeof image !== 'object') return null;
    const { width, height } = readImageDimensions(image);
    if (width <= 0 || height <= 0) return null;
    const scale = Math.min(1, FALLBACK_RELIEF_BASE_SIZE / Math.max(width, height));
    const baseWidth = Math.max(1, Math.round(width * scale));
    const baseHeight = Math.max(1, Math.round(height * scale));
    const rgba = readAtlasReliefPixels(image as CanvasImageSource, baseWidth, baseHeight);
    if (!rgba) return null;
    return await synthesizeAtlasReliefChunked(rgba, baseWidth, baseHeight);
  } catch (err) {
    console.warn('[facadeAtlas] main-thread relief fallback failed:', err);
    return null;
  }
}

interface ReliefWorkerReply {
  id: number;
  ok: boolean;
  bitmap?: ImageBitmap;
  bumpBuffer?: ArrayBuffer;
  bumpWidth?: number;
  bumpHeight?: number;
  roughnessBuffer?: ArrayBuffer;
  roughnessWidth?: number;
  roughnessHeight?: number;
  error?: string;
}

interface PendingReliefRequest {
  resolve: (reply: ReliefWorkerReply) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Owns the inline Blob Web Worker that rasterises + synthesizes bump /
 * roughness maps off the main thread. `request()` transfers the decoded
 * `ImageBitmap` in and the worker transfers it back along with the relief
 * buffers, so nothing is copied. Any worker failure rejects in-flight
 * requests and degrades to the chunked main-thread fallback. `dispose()`
 * terminates the worker and revokes its Blob URL (called once all `N` pages
 * settle or from the bundle's `dispose()`).
 */
class FacadeReliefWorker {
  private worker: Worker | null = null;
  private objectUrl: string | null = null;
  private nextRequestId = 1;
  private failed = false;
  private readonly pending = new Map<number, PendingReliefRequest>();

  constructor() {
    if (
      typeof Worker === 'undefined' ||
      typeof Blob === 'undefined' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      this.failed = true;
      return;
    }
    try {
      const blob = new Blob([buildReliefWorkerSource()], {
        type: 'application/javascript',
      });
      const objectUrl = URL.createObjectURL(blob);
      const worker = new Worker(objectUrl, { name: 'yutai-facade-relief' });
      worker.onmessage = (event: MessageEvent<ReliefWorkerReply>) => {
        this.handleMessage(event?.data);
      };
      worker.onerror = (event: ErrorEvent) => {
        this.fail(new Error(`relief worker error: ${event?.message || 'unknown'}`));
      };
      worker.onmessageerror = () => {
        this.fail(new Error('relief worker message error'));
      };
      this.worker = worker;
      this.objectUrl = objectUrl;
    } catch (err) {
      this.failed = true;
      this.revokeObjectUrl();
      console.warn(
        '[facadeAtlas] relief worker unavailable; using chunked main-thread synthesis:',
        err,
      );
    }
  }

  get available(): boolean {
    return !this.failed && this.worker !== null;
  }

  request(bitmap: ImageBitmap): Promise<ReliefWorkerReply> {
    const worker = this.worker;
    if (this.failed || !worker) {
      return Promise.reject(new Error('relief worker unavailable'));
    }
    const id = this.nextRequestId++;
    return new Promise<ReliefWorkerReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`relief worker timeout after ${RELIEF_WORKER_TIMEOUT_MS} ms`));
        this.fail(new Error('relief worker timeout'));
      }, RELIEF_WORKER_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        worker.postMessage({ id, bitmap }, [bitmap]);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  dispose(): void {
    this.failed = true;
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      try {
        entry.reject(new Error('relief worker disposed'));
      } catch {
        /* ignore */
      }
    }
    this.terminate();
  }

  private handleMessage(reply: ReliefWorkerReply | undefined): void {
    if (!reply || typeof reply.id !== 'number') return;
    const entry = this.pending.get(reply.id);
    if (!entry) return;
    this.pending.delete(reply.id);
    clearTimeout(entry.timer);
    entry.resolve(reply);
  }

  private fail(reason: Error): void {
    if (this.failed && this.worker === null) return;
    this.failed = true;
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      try {
        entry.reject(reason);
      } catch {
        /* ignore */
      }
    }
    this.terminate();
  }

  private terminate(): void {
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      try {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        worker.terminate();
      } catch {
        /* ignore worker cleanup failures */
      }
    }
    this.revokeObjectUrl();
  }

  private revokeObjectUrl(): void {
    if (
      this.objectUrl !== null &&
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    ) {
      try {
        URL.revokeObjectURL(this.objectUrl);
      } catch {
        /* ignore */
      }
      this.objectUrl = null;
    }
  }
}

async function loadAtlasTexture(
  url: string,
  loader: THREE.TextureLoader,
  anisotropy: number,
  index: number,
): Promise<THREE.Texture | null> {
  try {
    const texture = await loader.loadAsync(url);
    if (!texture || !texture.image) {
      console.warn(`[facadeAtlas] atlas image is empty, skipping: ${url}`);
      return null;
    }
    configureAtlasTexture(texture, index, anisotropy);
    return texture;
  } catch (err) {
    console.warn(`[facadeAtlas] atlas image failed to load, skipping: ${url}`, err);
    return null;
  }
}

/**
 * Expand `manifest.atlases` into an index-stable list of candidate atlas
 * paths for any `N >= 1`. Missing slots (or an omitted `atlases` array) that
 * are referenced by an entry's `atlasIndex` fall back to the pipeline's
 * default `./assets/facades/facade-atlas-<index>.webp` naming; individual
 * load failures are then skipped gracefully by `loadAtlasTexture`.
 */
function resolveAtlasPaths(manifest: RawFacadeManifest): string[] {
  const rawAtlases = Array.isArray(manifest.atlases) ? manifest.atlases : [];
  const atlasPaths: Array<string | null> = rawAtlases.map((p) => {
    if (typeof p !== 'string') return null;
    const trimmed = p.trim();
    return trimmed.length > 0 ? trimmed : null;
  });

  // Wave 12 (W3) emits `atlasCount` alongside `atlases`; use it as a length
  // hint when the explicit list is omitted so every declared page still gets
  // a slot (the explicit `atlases` array remains authoritative when present).
  if (atlasPaths.length === 0) {
    const declaredCount = toFiniteNumber(manifest.atlasCount);
    if (
      declaredCount !== null &&
      Number.isInteger(declaredCount) &&
      declaredCount > 0 &&
      declaredCount <= MAX_ATLAS_COUNT
    ) {
      for (let i = 0; i < declaredCount; i++) atlasPaths.push(null);
    }
  }

  // Find the highest atlas index referenced by any manifest entry.
  const rawEntries = Array.isArray(manifest.entries) ? manifest.entries : [];
  let maxReferenced = -1;
  for (const rawEntry of rawEntries) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const entry = rawEntry as RawManifestEntry;
    const idx = toFiniteNumber(entry.atlasIndex ?? entry.atlas_index);
    if (idx === null || !Number.isInteger(idx) || idx < 0 || idx >= MAX_ATLAS_COUNT) continue;
    if (idx > maxReferenced) maxReferenced = idx;
  }
  if (maxReferenced >= 0) {
    const targetLength = Math.min(maxReferenced + 1, MAX_ATLAS_COUNT);
    while (atlasPaths.length < targetLength) atlasPaths.push(null);
  }
  for (let i = 0; i < atlasPaths.length; i++) {
    if (atlasPaths[i] === null) atlasPaths[i] = defaultAtlasPath(i);
  }
  return atlasPaths as string[];
}

/**
 * Load the real street-view facade atlases + manifest.
 *
 * Returns `null` (with a `console.warn`) when the manifest is absent, has no
 * usable entries, or no atlas image can be loaded — callers should fall back
 * to procedural facade textures in that case.
 */
export async function loadRealFacadeAtlas(
  options: LoadRealFacadeAtlasOptions = {},
): Promise<RealFacadeAtlas | null> {
  const manifestUrl = options.manifestUrl ?? DEFAULT_MANIFEST_URL;
  const manifest = await fetchManifest(manifestUrl);
  if (!manifest) return null;

  const atlasPaths = resolveAtlasPaths(manifest);
  if (atlasPaths.length === 0) {
    console.warn(`[facadeAtlas] manifest has no atlases: ${manifestUrl}`);
    return null;
  }

  const anisotropy = resolveAnisotropy(options.renderer);
  const loader = new THREE.TextureLoader();

  const loaded = await Promise.all(
    atlasPaths.map((rawPath, i) =>
      loadAtlasTexture(resolveAtlasUrl(rawPath, manifestUrl), loader, anisotropy, i),
    ),
  );

  const textures: THREE.Texture[] = [];
  const materials: THREE.MeshStandardMaterial[] = [];
  const atlasRemap = new Array<number>(atlasPaths.length).fill(-1);
  // Shared across every atlas material so one setEmissiveIntensity call (or the
  // fog-derived auto ramp) drives every loaded atlas together, for any N.
  const glowUniforms: FacadeGlowUniforms = {
    uYutaiFacadeGlow: { value: 0 },
    uYutaiFacadeGlowOverride: { value: 0 },
  };
  const hasFogUniforms = Boolean(options.fogUniforms);

  loaded.forEach((texture, originalIndex) => {
    if (!texture) return;
    const materialIndex = materials.length;
    atlasRemap[originalIndex] = materialIndex;
    const relief = buildAtlasReliefMaps(texture.image, anisotropy, texture.flipY, originalIndex);
    const material = createAtlasMaterial(
      originalIndex,
      texture,
      glowUniforms,
      hasFogUniforms,
      options.fogUniforms,
      relief,
    );
    textures.push(texture);
    if (relief) {
      textures.push(relief.bumpMap, relief.roughnessMap);
    }
    materials.push(material);
  });

  if (materials.length === 0) {
    console.warn(`[facadeAtlas] no atlas textures could be loaded from ${manifestUrl}`);
    return null;
  }

  const entries = new Map<string, RealFacadeEntry>();
  const rawEntries = Array.isArray(manifest.entries) ? manifest.entries : [];
  let skipped = 0;
  for (const rawEntry of rawEntries) {
    const entry = parseEntry(rawEntry);
    if (!entry) {
      skipped++;
      continue;
    }
    const remapped = atlasRemap[entry.atlasIndex];
    if (remapped === undefined || remapped < 0) {
      skipped++;
      continue;
    }
    entry.atlasIndex = remapped;
    entries.set(realFacadeKey(entry.fid, entry.edgeIndex), entry);
  }

  if (entries.size === 0) {
    console.warn(`[facadeAtlas] manifest has no usable facade entries: ${manifestUrl} (skipped ${skipped})`);
    disposeAtlasResources(materials, textures);
    return null;
  }

  if (skipped > 0) {
    console.warn(`[facadeAtlas] skipped ${skipped} entries with missing atlas / invalid fields`);
  }

  let disposed = false;

  const atlas: RealFacadeAtlas = {
    entries,
    materials,
    textures,
    count: entries.size,
    texturesReady: Promise.resolve(),
    setEmissiveIntensity: (intensity: number) => {
      const value = Number.isFinite(intensity) ? Math.max(0, intensity) : 0;
      // Explicit control wins over the fog-palette auto ramp from here on.
      glowUniforms.uYutaiFacadeGlow.value = value;
      glowUniforms.uYutaiFacadeGlowOverride.value = 1;
      for (const material of materials) {
        material.emissiveIntensity = value;
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      disposeAtlasResources(materials, textures);
      entries.clear();
    },
  };

  return atlas;
}

/**
 * Progressive two-tier fast facade atlas loader (Wave 12).
 *
 * Phase 1 (this async function, ~5 ms after manifest parse): start a
 * speculative `t = 0 ms` fetch + off-thread decode of the canonical Tier-0
 * pages `facade-atlas-0..3.webp` (default manifest URL only), fetch + parse
 * the manifest, then allocate every `N` slot up front — a 1×1 neutral
 * `#c8c4bc` placeholder colour `Texture`, a 1×1 neutral placeholder `bumpMap`
 * (`128,128,128`) + `roughnessMap` (`217,217,217 ≈ 0.85`), and a
 * `MeshStandardMaterial` (`bumpScale = 0.35`, `roughness = 1`,
 * `anisotropy = 16`, `flipY = false`) — and return a ready-to-use
 * `RealFacadeAtlas` handle immediately. Pre-attaching placeholder relief maps
 * means `USE_BUMPMAP` + `USE_ROUGHNESSMAP` compile once during boot prewarm
 * and streamed page swaps never trigger a shader recompile.
 *
 * Tier-0 (`0 .. tier0AtlasCount - 1`, default `min(4, N)`): decoded +
 * relief-synthesized off-thread, promoted immediately in place, and awaited by
 * `coreReady` / `priorityReady` / `initialReady` (the boot first-paint
 * barrier). `texturesReady` remains the **full N-page barrier**.
 *
 * Tier-1 (`tier0AtlasCount .. N - 1`): decoded with a concurrency cap of 2,
 * relief synthesized in the inline Blob Web Worker, and promoted at most ONE
 * page per 3 rendered frames (`requestAnimationFrame` + 33 ms timer fallback
 * for `?bot=audit`). Each promotion swaps the decoded `ImageBitmap` into the
 * colour `Texture`, mutates the pre-created bump/roughness `DataTexture`s in
 * place, uploads them via `renderer.initTexture` when a renderer is supplied,
 * and releases the CPU-side `ImageBitmap` once uploaded and anisotropy is at
 * its hardware maximum. `onAtlasLoaded` / `onPageReady` / `onTextureReady`
 * fire once per settled page; `loadedAtlases` tracks the live count.
 *
 * Never rejects — failed slots keep their placeholder and log a
 * `console.warn`, so WebGL never sees an incomplete texture.
 */
export async function loadRealFacadeManifestFast(
  options: LoadRealFacadeAtlasOptions = {},
): Promise<RealFacadeAtlas | null> {
  const manifestUrl = options.manifestUrl ?? DEFAULT_MANIFEST_URL;

  // Per-call memo of in-flight WebP fetch + off-thread ImageBitmap decodes.
  const inflightDecodes = new Map<string, Promise<DecodedAtlasImage | null>>();
  const getOrStartDecode = (url: string): Promise<DecodedAtlasImage | null> => {
    const existing = inflightDecodes.get(url);
    if (existing) return existing;
    const pending = decodeAtlasImage(url).catch(() => null);
    inflightDecodes.set(url, pending);
    return pending;
  };

  // Close any ImageBitmap from a speculative decode that the manifest did not
  // consume (manifest failed / omitted a URL / no usable entries).
  const releaseUnusedDecodes = (usedUrls: ReadonlySet<string>): void => {
    for (const [url, pending] of inflightDecodes) {
      if (usedUrls.has(url)) continue;
      pending.then((decoded) => closeAtlasImage(decoded)).catch(() => undefined);
    }
  };

  // Speculative t = 0 ms warm-up: start fetching + off-thread decoding the
  // canonical Tier-0 atlas pages concurrently with the manifest download, so
  // the first-paint set is already in flight before world building starts.
  const isDefaultManifest =
    options.manifestUrl === undefined || options.manifestUrl === DEFAULT_MANIFEST_URL;
  if (isDefaultManifest) {
    for (let i = 0; i < SPECULATIVE_ATLAS_COUNT; i++) {
      getOrStartDecode(resolveAtlasUrl(defaultAtlasPath(i), manifestUrl));
    }
  }

  const manifest = await fetchManifest(manifestUrl);
  if (!manifest) {
    releaseUnusedDecodes(new Set());
    return null;
  }

  const atlasPaths = resolveAtlasPaths(manifest);
  if (atlasPaths.length === 0) {
    console.warn(`[facadeAtlas] manifest has no atlases: ${manifestUrl}`);
    releaseUnusedDecodes(new Set());
    return null;
  }

  const pageUrls = atlasPaths.map((rawPath) => resolveAtlasUrl(rawPath, manifestUrl));
  const totalPages = atlasPaths.length;
  const tier0Count = resolveTier0AtlasCount(manifest, totalPages);
  const corridorTemplates = parseCorridorTemplates(manifest.corridorTemplates);
  const anisotropy = resolveAnisotropy(options.renderer);
  const renderer = options.renderer;
  const rendererFrameCounterPresent = readRendererFrame(renderer) !== null;

  const textures: THREE.Texture[] = [];
  const colorTextures: THREE.Texture[] = [];
  const bumpTextures: THREE.DataTexture[] = [];
  const roughnessTextures: THREE.DataTexture[] = [];
  const materials: THREE.MeshStandardMaterial[] = [];
  const atlasRemap = new Array<number>(totalPages).fill(-1);
  // Shared across every atlas material so one setEmissiveIntensity call (or the
  // fog-derived auto ramp) drives every loaded atlas together, for any N.
  const glowUniforms: FacadeGlowUniforms = {
    uYutaiFacadeGlow: { value: 0 },
    uYutaiFacadeGlowOverride: { value: 0 },
  };
  const hasFogUniforms = Boolean(options.fogUniforms);

  // Phase 1: allocate every atlas slot up front with a 1×1 placeholder colour
  // texture AND 1×1 placeholder bump/roughness DataTextures so all materials
  // compile the relief shader once during boot prewarm.
  for (let i = 0; i < totalPages; i++) {
    const colorTexture = createPlaceholderAtlasTexture(i, anisotropy);
    const placeholderRelief = createPlaceholderReliefMaps(i, anisotropy, false);
    const material = createAtlasMaterial(
      i,
      colorTexture,
      glowUniforms,
      hasFogUniforms,
      options.fogUniforms,
      placeholderRelief,
    );
    atlasRemap[i] = materials.length;
    textures.push(colorTexture, placeholderRelief.bumpMap, placeholderRelief.roughnessMap);
    materials.push(material);
    colorTextures.push(colorTexture);
    bumpTextures.push(placeholderRelief.bumpMap);
    roughnessTextures.push(placeholderRelief.roughnessMap);
  }

  const entries = new Map<string, RealFacadeEntry>();
  const rawEntries = Array.isArray(manifest.entries) ? manifest.entries : [];
  let skipped = 0;
  for (const rawEntry of rawEntries) {
    const entry = parseEntry(rawEntry);
    if (!entry) {
      skipped++;
      continue;
    }
    if (entry.atlasIndex < 0 || entry.atlasIndex >= totalPages) {
      skipped++;
      continue;
    }
    const remapped = atlasRemap[entry.atlasIndex];
    if (remapped === undefined || remapped < 0) {
      skipped++;
      continue;
    }
    entry.atlasIndex = remapped;
    entries.set(realFacadeKey(entry.fid, entry.edgeIndex), entry);
  }

  if (entries.size === 0) {
    console.warn(`[facadeAtlas] manifest has no usable facade entries: ${manifestUrl} (skipped ${skipped})`);
    releaseUnusedDecodes(new Set());
    disposeAtlasResources(materials, textures);
    return null;
  }

  if (skipped > 0) {
    console.warn(`[facadeAtlas] skipped ${skipped} entries with missing atlas / invalid fields`);
  }

  let disposed = false;
  let settledCount = 0;
  let tier0SettledCount = 0;
  const pageSettled = new Array<boolean>(totalPages).fill(false);
  const listeners = new Set<RealFacadePageListener>();
  const atlasPages: RealFacadeAtlasPageRecord[] = [];
  for (let i = 0; i < totalPages; i++) {
    atlasPages.push({
      page: i,
      atlasIndex: i,
      texture: colorTextures[i]!,
      material: materials[i]!,
      bumpMap: bumpTextures[i]!,
      roughnessMap: roughnessTextures[i]!,
      tier: i < tier0Count ? 0 : 1,
      loaded: false,
      ok: false,
    });
  }

  let resolveCoreBarrier!: () => void;
  let resolveFullBarrier!: () => void;
  const coreReady = new Promise<void>((resolve) => {
    resolveCoreBarrier = resolve;
  });
  const texturesReady = new Promise<void>((resolve) => {
    resolveFullBarrier = resolve;
  });
  let coreBarrierResolved = false;
  let fullBarrierResolved = false;
  // Captured when Tier-0 settles: Tier-1 promotions wait for the renderer's
  // frame counter to advance past this value so the boot prewarm/first-frame
  // window is never interleaved with 4096² Tier-1 uploads.
  let tier1FrameGateBaseline = rendererFrameCounterPresent ? (readRendererFrame(renderer) ?? 0) : 0;
  const captureTier1FrameGateBaseline = (): void => {
    if (!rendererFrameCounterPresent) return;
    const frame = readRendererFrame(renderer);
    if (frame !== null) tier1FrameGateBaseline = frame;
  };
  if (tier0Count === 0) {
    coreBarrierResolved = true;
    captureTier1FrameGateBaseline();
    resolveCoreBarrier();
  }

  // Off-thread relief synthesis worker (inline Blob, terminated once all N
  // pages settle or on dispose()).
  let reliefWorker: FacadeReliefWorker | null = new FacadeReliefWorker();
  const teardownWorker = (): void => {
    if (!reliefWorker) return;
    reliefWorker.dispose();
    reliefWorker = null;
  };

  const tryInitTexture = (texture: THREE.Texture): boolean => {
    if (!renderer || typeof renderer.initTexture !== 'function') return false;
    try {
      renderer.initTexture(texture);
      return true;
    } catch (err) {
      console.warn('[facadeAtlas] renderer.initTexture failed:', err);
      return false;
    }
  };

  const subscribe = (listener: RealFacadePageListener): (() => void) => {
    if (typeof listener !== 'function') return () => undefined;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  type PreparedRelief = {
    image: DecodedAtlasImage | null;
    relief: SynthesizedAtlasRelief | null;
  };

  const computePageRelief = async (
    url: string,
    image: DecodedAtlasImage | null,
  ): Promise<PreparedRelief> => {
    if (!image) return { image: null, relief: null };
    const bitmap = isClosableBitmap(image) ? image : null;
    const worker = reliefWorker;
    if (bitmap && worker && worker.available) {
      let reply: ReliefWorkerReply | null = null;
      try {
        reply = await worker.request(bitmap);
      } catch (err) {
        if (disposed) return { image: null, relief: null };
        console.warn(
          `[facadeAtlas] relief worker request failed, re-decoding for fallback: ${url}`,
          err,
        );
        // The bitmap was transferred to the worker; re-decode so the page can
        // still promote with main-thread relief.
        const redecoded = await decodeAtlasImage(url).catch(() => null);
        if (!redecoded) return { image: null, relief: null };
        const fallbackRelief = await synthesizeReliefFallbackAsync(redecoded);
        return { image: redecoded, relief: fallbackRelief };
      }
      if (reply && reply.ok && reply.bitmap && reply.bumpBuffer && reply.roughnessBuffer) {
        return {
          image: reply.bitmap,
          relief: {
            bumpData: new Uint8Array(reply.bumpBuffer),
            bumpWidth: reply.bumpWidth ?? 1,
            bumpHeight: reply.bumpHeight ?? 1,
            roughnessData: new Uint8Array(reply.roughnessBuffer),
            roughnessWidth: reply.roughnessWidth ?? 1,
            roughnessHeight: reply.roughnessHeight ?? 1,
          },
        };
      }
      if (reply && reply.bitmap) {
        // Worker answered but synthesis failed; the bitmap came back intact.
        console.warn(
          `[facadeAtlas] relief worker synthesis failed, using main-thread fallback: ${url} (${reply.error ?? 'unknown'})`,
        );
        const fallbackRelief = await synthesizeReliefFallbackAsync(reply.bitmap);
        return { image: reply.bitmap, relief: fallbackRelief };
      }
      console.warn(`[facadeAtlas] relief worker returned no bitmap, re-decoding: ${url}`);
      const redecoded = await decodeAtlasImage(url).catch(() => null);
      if (!redecoded) return { image: null, relief: null };
      const fallbackRelief = await synthesizeReliefFallbackAsync(redecoded);
      return { image: redecoded, relief: fallbackRelief };
    }
    // No worker / not an ImageBitmap: fail-safe chunked main-thread synthesis.
    const fallbackRelief = await synthesizeReliefFallbackAsync(image);
    return { image, relief: fallbackRelief };
  };

  type PreparedPageResult =
    | { status: 'ready'; image: DecodedAtlasImage; relief: SynthesizedAtlasRelief | null }
    | { status: 'failed' }
    | { status: 'disposed' };

  const loadPreparedPage = async (index: number): Promise<PreparedPageResult> => {
    const url = pageUrls[index]!;
    try {
      const decoded = await getOrStartDecode(url);
      if (disposed) {
        closeAtlasImage(decoded);
        return { status: 'disposed' };
      }
      if (!decoded) {
        console.warn(`[facadeAtlas] atlas image unavailable, keeping placeholder: ${url}`);
        return { status: 'failed' };
      }
      const prepared = await computePageRelief(url, decoded);
      if (disposed) {
        closeAtlasImage(prepared.image);
        return { status: 'disposed' };
      }
      if (!prepared.image) {
        console.warn(`[facadeAtlas] atlas image unavailable after relief synthesis, keeping placeholder: ${url}`);
        return { status: 'failed' };
      }
      return { status: 'ready', image: prepared.image, relief: prepared.relief };
    } catch (err) {
      console.warn(`[facadeAtlas] atlas image failed to load, keeping placeholder: ${url}`, err);
      return { status: 'failed' };
    }
  };

  /**
   * Promote (or settle as failed) one page: swap colour image, mutate relief
   * textures in place, upload with `renderer.initTexture`, release the CPU
   * ImageBitmap once uploaded, update counters, resolve barriers, notify
   * listeners.
   */
  const settlePage = (
    index: number,
    payload: { image: DecodedAtlasImage | null; relief: SynthesizedAtlasRelief | null; ok: boolean },
  ): void => {
    if (disposed || pageSettled[index]) {
      closeAtlasImage(payload.image);
      return;
    }
    const colorTexture = colorTextures[index]!;
    const bumpTexture = bumpTextures[index]!;
    const roughnessTexture = roughnessTextures[index]!;
    let ok = payload.ok && payload.image !== null;
    if (ok && payload.image) {
      const image = payload.image;
      colorTexture.image = image as THREE.Texture['image'];
      configureAtlasTexture(colorTexture, index, anisotropy);
      if (payload.relief) {
        promoteReliefTexture(
          bumpTexture,
          payload.relief.bumpData,
          payload.relief.bumpWidth,
          payload.relief.bumpHeight,
          index,
          'bump',
          anisotropy,
          colorTexture.flipY,
        );
        promoteReliefTexture(
          roughnessTexture,
          payload.relief.roughnessData,
          payload.relief.roughnessWidth,
          payload.relief.roughnessHeight,
          index,
          'roughness',
          anisotropy,
          colorTexture.flipY,
        );
      }
      const colorUploaded = tryInitTexture(colorTexture);
      if (payload.relief) {
        tryInitTexture(bumpTexture);
        tryInitTexture(roughnessTexture);
      }
      // Once the color bitmap is uploaded and anisotropy is already at the
      // hardware max (so main.ts never marks it needsUpdate), Three.js will
      // not re-read texture.image — close the ImageBitmap to reclaim ~64 MiB
      // CPU RGBA per 4096² page.
      if (colorUploaded && isClosableBitmap(image)) {
        closeAtlasImage(image);
      }
    } else {
      ok = false;
    }

    pageSettled[index] = true;
    settledCount += 1;
    const record = atlasPages[index]!;
    record.loaded = true;
    record.ok = ok;

    if (index < tier0Count) {
      tier0SettledCount += 1;
      if (!coreBarrierResolved && tier0SettledCount >= tier0Count) {
        coreBarrierResolved = true;
        captureTier1FrameGateBaseline();
        resolveCoreBarrier();
      }
    }
    if (!fullBarrierResolved && settledCount >= totalPages) {
      fullBarrierResolved = true;
      teardownWorker();
      resolveFullBarrier();
    }
    if (listeners.size > 0) {
      const event: RealFacadeAtlasPageEvent = {
        ...record,
        atlasCount: totalPages,
        settled: settledCount,
      };
      for (const listener of Array.from(listeners)) {
        try {
          listener(event);
        } catch (err) {
          console.warn('[facadeAtlas] page listener failed:', err);
        }
      }
    }
  };

  const settleFailedPage = (index: number): void => {
    settlePage(index, { image: null, relief: null, ok: false });
  };

  const pendingTier1Images = new Set<DecodedAtlasImage>();

  const startTier1Streaming = (): void => {
    if (disposed) return;
    const tier1Indices: number[] = [];
    for (let i = tier0Count; i < totalPages; i++) tier1Indices.push(i);
    if (tier1Indices.length === 0) return;

    interface ReadyTier1Page {
      index: number;
      image: DecodedAtlasImage;
      relief: SynthesizedAtlasRelief | null;
    }
    const pending: ReadyTier1Page[] = [];
    let nextTier1Start = 0;
    let activeTier1Loads = 0;
    let ticksSincePromote = TIER1_PROMOTE_EVERY_FRAMES;
    // Adaptive cadence guard: if a promotion tick persistently exceeds 4.5 ms
    // (e.g. slow 4096² upload on a constrained GPU), widen the stagger gap.
    let promoteGapFrames = TIER1_PROMOTE_EVERY_FRAMES;
    let consecutiveSlowPromotions = 0;
    let tickScheduled = false;
    let rafHandle = 0;
    let tickTimer: ReturnType<typeof setTimeout> | null = null;
    const gateOpenedAtMs = reliefNowMs();
    const isPromotionGateOpen = (): boolean => {
      if (!rendererFrameCounterPresent) return true;
      if (isHostAppReady()) return true;
      const frame = readRendererFrame(renderer);
      if (frame !== null && frame > tier1FrameGateBaseline) return true;
      return reliefNowMs() - gateOpenedAtMs >= TIER1_FIRST_FRAME_GATE_MAX_WAIT_MS;
    };

    const clearTickHandles = (): void => {
      if (rafHandle !== 0 && typeof cancelAnimationFrame === 'function') {
        try {
          cancelAnimationFrame(rafHandle);
        } catch {
          /* ignore */
        }
      }
      rafHandle = 0;
      if (tickTimer !== null) {
        clearTimeout(tickTimer);
        tickTimer = null;
      }
    };

    const scheduleTick = (): void => {
      if (disposed || tickScheduled) return;
      tickScheduled = true;
      let fired = false;
      const fire = (): void => {
        if (fired) return;
        fired = true;
        tickScheduled = false;
        clearTickHandles();
        onTick();
      };
      if (typeof requestAnimationFrame === 'function') {
        try {
          rafHandle = requestAnimationFrame(fire);
        } catch {
          rafHandle = 0;
        }
      }
      // `?bot=audit` pauses the app RAF loop; this timer keeps Tier-1 pages
      // draining even if compositor-driven rAF is throttled in headless mode.
      tickTimer = setTimeout(fire, TIER1_TICK_FALLBACK_MS);
    };

    const promoteOne = (): void => {
      if (disposed || pending.length === 0) return;
      const next = pending.shift()!;
      pendingTier1Images.delete(next.image);
      const tickStart = reliefNowMs();
      settlePage(next.index, { image: next.image, relief: next.relief, ok: true });
      const tickMs = reliefNowMs() - tickStart;
      if (tickMs > 4.5) {
        consecutiveSlowPromotions += 1;
        if (consecutiveSlowPromotions >= 2 && promoteGapFrames < 5) {
          promoteGapFrames += 1;
        }
      } else {
        consecutiveSlowPromotions = 0;
      }
    };

    const onTick = (): void => {
      if (disposed) return;
      ticksSincePromote += 1;
      if (
        pending.length > 0 &&
        ticksSincePromote >= promoteGapFrames &&
        isPromotionGateOpen()
      ) {
        ticksSincePromote = 0;
        promoteOne();
      }
      pump();
    };

    const pump = (): void => {
      if (disposed) return;
      while (
        activeTier1Loads < TIER1_DECODE_CONCURRENCY &&
        nextTier1Start < tier1Indices.length &&
        activeTier1Loads + pending.length < TIER1_MAX_OUTSTANDING
      ) {
        const index = tier1Indices[nextTier1Start++]!;
        activeTier1Loads += 1;
        void loadTier1Page(index).finally(() => {
          activeTier1Loads -= 1;
          if (!disposed) pump();
        });
      }
      if (pending.length > 0) scheduleTick();
    };

    const loadTier1Page = async (index: number): Promise<void> => {
      const result = await loadPreparedPage(index);
      if (result.status === 'disposed') return;
      if (result.status === 'failed') {
        if (!disposed) settleFailedPage(index);
        return;
      }
      if (disposed) {
        closeAtlasImage(result.image);
        return;
      }
      pending.push({ index, image: result.image, relief: result.relief });
      pendingTier1Images.add(result.image);
      if (pending.length > 0) scheduleTick();
    };

    pump();
  };

  const usedUrls = new Set<string>(pageUrls);
  const tier0Loads: Array<Promise<void>> = [];
  for (let i = 0; i < tier0Count; i++) {
    const index = i;
    tier0Loads.push(
      (async () => {
        const result = await loadPreparedPage(index);
        if (result.status === 'disposed') return;
        if (result.status === 'failed') {
          settleFailedPage(index);
          return;
        }
        settlePage(index, { image: result.image, relief: result.relief, ok: true });
      })(),
    );
  }
  releaseUnusedDecodes(usedUrls);
  void Promise.all(tier0Loads).then(
    () => startTier1Streaming(),
    () => startTier1Streaming(),
  );

  const atlas: RealFacadeAtlas = {
    entries,
    materials,
    textures,
    count: entries.size,
    texturesReady,
    coreReady,
    priorityReady: coreReady,
    initialReady: coreReady,
    get atlasCount() {
      return totalPages;
    },
    get loadedAtlases() {
      return settledCount;
    },
    get tier0AtlasCount() {
      return tier0Count;
    },
    atlasPages,
    corridorTemplates,
    getCorridorTemplates: (bucketOrRoad, fallback) =>
      lookupCorridorTemplates(corridorTemplates, bucketOrRoad, fallback),
    onAtlasLoaded: subscribe,
    onPageReady: subscribe,
    onTextureReady: subscribe,
    setEmissiveIntensity: (intensity: number) => {
      const value = Number.isFinite(intensity) ? Math.max(0, intensity) : 0;
      // Explicit control wins over the fog-palette auto ramp from here on.
      glowUniforms.uYutaiFacadeGlow.value = value;
      glowUniforms.uYutaiFacadeGlowOverride.value = 1;
      for (const material of materials) {
        material.emissiveIntensity = value;
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      teardownWorker();
      for (const image of pendingTier1Images) closeAtlasImage(image);
      pendingTier1Images.clear();
      // Close any decoded ImageBitmaps still resolving in flight.
      for (const [, pendingDecode] of inflightDecodes) {
        pendingDecode.then((decoded) => closeAtlasImage(decoded)).catch(() => undefined);
      }
      disposeAtlasResources(materials, textures);
      entries.clear();
      listeners.clear();
      // Never leave awaiters (main.ts first-paint cap, audit settle loops)
      // hanging on a disposed bundle.
      if (!coreBarrierResolved) {
        coreBarrierResolved = true;
        resolveCoreBarrier();
      }
      if (!fullBarrierResolved) {
        fullBarrierResolved = true;
        resolveFullBarrier();
      }
    },
  };

  return atlas;
}

/** Clean alias for {@link loadRealFacadeManifestFast}. */
export const loadFacadeAtlases = loadRealFacadeManifestFast;
