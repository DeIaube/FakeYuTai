/**
 * Procedural high-resolution facade textures for the 2,000+ non-streetview
 * (procedural) buildings of the Yutai county-town scene.
 *
 * Three generators, each rebuilding a crisp CanvasTexture set synchronously:
 *
 *  1. `createWindowTextureSet()` — 1024² 4×4 atlas of 16 varied architectural
 *     window bays (`map` + `roughnessMap` + `emissiveMap`). ~38 % of the bays
 *     carry a warm lit-room emissive so the whole skyline lights up at dusk.
 *  2. `createWeatheredWallTextures()` — 512² seamless tileable wall sets
 *     (`map` + `bumpMap`) for `old_brick_plaster`, `ceramic_tile` and
 *     `modern_stucco`, drawn with crisp Canvas2D vector masonry/joints/pipes
 *     plus small tileable noise/grain stamps (`createPattern`) so synthesis is
 *     hardware-accelerated and still tiles seamlessly.
 *  3. `createVerticalSignAtlas()` — 1024² atlas of 16 vertical Chinese shop
 *     lightbox signs (`map` + `emissiveMap`) with bold vertical typography.
 *
 * UV convention
 * -------------
 * Every texture here is a `CanvasTexture` with `flipY = false`, so UV V grows
 * downwards exactly like canvas pixels. UV helper results therefore always
 * report `v0` as the **top** edge and `v1` as the **bottom** edge:
 *
 *     top-left corner of a wall quad     -> (u0, v0)
 *     bottom-left corner of a wall quad  -> (u0, v1)
 *     top-right corner of a wall quad    -> (u1, v0)
 *     bottom-right corner of a wall quad -> (u1, v1)
 *
 * `map` / `emissiveMap` use `SRGBColorSpace`; `roughnessMap` / `bumpMap` use
 * `NoColorSpace`. Anisotropy is capped at `min(8, renderer max anisotropy)`.
 */

import * as THREE from 'three';

/* -------------------------------------------------------------------------- */
/* Shared types & helpers                                                     */
/* -------------------------------------------------------------------------- */

/** Minimal renderer surface used for anisotropy detection. */
export interface FacadeRendererLike {
  capabilities?: {
    getMaxAnisotropy?: () => number;
  };
}

export type FacadeRendererInput = THREE.WebGLRenderer | FacadeRendererLike | null | undefined;

/** UV rectangle in the top-down convention (`v0` = top, `v1` = bottom). */
export interface FacadeUV {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

const MAX_ANISOTROPY = 8;

/**
 * Colour-space assignment for every procedural texture in this module:
 *  - diffuse (`map`) and `emissiveMap` hold sRGB colour -> `SRGBColorSpace`
 *  - data maps (`roughnessMap`, `bumpMap`, normal maps) hold linear data ->
 *    `NoColorSpace`
 * Never leave `THREE.CanvasTexture`'s default (`NoColorSpace`) on a colour map.
 */
const DIFFUSE_COLOR_SPACE: THREE.ColorSpace = THREE.SRGBColorSpace;
const DATA_COLOR_SPACE: THREE.ColorSpace = THREE.NoColorSpace;

function resolveAnisotropy(renderer?: FacadeRendererInput): number {
  try {
    const raw = renderer?.capabilities?.getMaxAnisotropy?.() ?? 1;
    return Math.min(MAX_ANISOTROPY, Math.max(1, Math.floor(raw)));
  } catch {
    return 1;
  }
}

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

interface Surface {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  ctx: Ctx2D;
}

function createSurface(width: number, height: number, alpha = false): Surface {
  const attrs: CanvasRenderingContext2DSettings = { alpha };
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', attrs);
    if (ctx) return { canvas, ctx };
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', attrs);
    if (ctx) return { canvas, ctx: ctx as unknown as Ctx2D };
  }
  throw new Error('[facadeTextures] no 2D canvas implementation available');
}

function toCanvasTexture(
  surface: Surface,
  name: string,
  colorSpace: THREE.ColorSpace,
  anisotropy: number,
  repeat: boolean,
): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(
    surface.canvas as HTMLCanvasElement,
    THREE.UVMapping,
    repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping,
    repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping,
  );
  texture.name = name;
  texture.colorSpace = colorSpace;
  texture.flipY = false; // V grows downwards, matching canvas pixel rows
  texture.wrapS = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  texture.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  texture.anisotropy = anisotropy;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.premultiplyAlpha = false;
  texture.needsUpdate = true;
  return texture;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function roundRectPath(ctx: Ctx2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/* -------------------------------------------------------------------------- */
/* 1. Window bay atlas (4×4 = 16 bays, 1024²)                                 */
/* -------------------------------------------------------------------------- */

export const WINDOW_ATLAS_SIZE = 1024;
export const WINDOW_BAY_GRID = 4;
export const WINDOW_BAY_COUNT = WINDOW_BAY_GRID * WINDOW_BAY_GRID; // 16
export const WINDOW_BAY_CELL = WINDOW_ATLAS_SIZE / WINDOW_BAY_GRID; // 256
export const WINDOW_BAY_BLEED_PX = 2;

/** Bay indices with a warm lit-room emissive (6 / 16 = 37.5 % ≈ 38 %). */
export const WINDOW_LIT_BAY_INDICES: readonly number[] = [1, 3, 6, 9, 11, 14];

export interface WindowTextureSet {
  map: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  emissiveMap: THREE.CanvasTexture;
  size: number;
  gridCols: number;
  gridRows: number;
  bayCount: number;
  litBayIndices: readonly number[];
  /** Dispose all three textures. */
  dispose: () => void;
}

/**
 * UV rectangle of one window bay inside the 1024² atlas, inset by a 2 px
 * bleed gutter on every side (the canvas paints the frame/sill across the
 * full cell, so the 2 px ring is still this bay's own edge pixels).
 *
 * `v0` is the top edge, `v1` is the bottom edge (textures use `flipY = false`).
 */
export function getWindowBayUV(variantIndex: number): FacadeUV {
  const index = ((Math.floor(variantIndex) % WINDOW_BAY_COUNT) + WINDOW_BAY_COUNT) % WINDOW_BAY_COUNT;
  const col = index % WINDOW_BAY_GRID;
  const row = Math.floor(index / WINDOW_BAY_GRID);
  const x0 = col * WINDOW_BAY_CELL + WINDOW_BAY_BLEED_PX;
  const y0 = row * WINDOW_BAY_CELL + WINDOW_BAY_BLEED_PX;
  const x1 = (col + 1) * WINDOW_BAY_CELL - WINDOW_BAY_BLEED_PX;
  const y1 = (row + 1) * WINDOW_BAY_CELL - WINDOW_BAY_BLEED_PX;
  return {
    u0: x0 / WINDOW_ATLAS_SIZE,
    v0: y0 / WINDOW_ATLAS_SIZE,
    u1: x1 / WINDOW_ATLAS_SIZE,
    v1: y1 / WINDOW_ATLAS_SIZE,
  };
}

type CurtainKind = 'none' | 'left' | 'right' | 'both' | 'gathered' | 'sheer' | 'half';
type PlantKind = 'none' | 'left' | 'right';
type ReflectionKind = 'none' | 'sky' | 'balcony';
type BlindKind = 'venetian' | 'roller';
type LitTone = 'amber' | 'warm' | 'softwhite' | 'tungsten';

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 防盗窗 security grille: vertical steel bars + horizontal rails over the glass. */
interface GrilleSpec {
  spacing: number;
  barW: number;
  rails: number;
  brackets: boolean;
}

interface GrilleBar {
  x: number;
  y: number;
  w: number;
  h: number;
  vertical: boolean;
}

interface BayLayout {
  index: number;
  res: {
    outer: Rect;
    glass: Rect;
    /** Back wall of the pseudo-perspective room seen through the glass. */
    back: Rect;
    sill: Rect;
    mullionX: number;
    mullionW: number;
    transomY: number | null;
  };
  frameStyle: 'alu' | 'pvc';
  interiorTone: 'teal' | 'charcoal' | 'warm';
  curtain: CurtainKind;
  curtainColor: string;
  blinds: { coverage: number; slatPx: number; color: string; tilt: number; kind: BlindKind } | null;
  grille: GrilleSpec | null;
  plant: PlantKind;
  reflection: ReflectionKind;
  rainStreaks: { x: number; w: number; len: number; alpha: number }[];
  wallTone: string;
  lit: boolean;
  litTone: LitTone;
  /** Per-bay room brightness (0.8..1) so lit windows are not uniformly bright. */
  litIntensity: number;
}

/** Bays carrying a steel security grille (防盗窗) — includes lit bays 3, 11, 14. */
const GRILLE_BAYS: readonly number[] = [0, 2, 3, 7, 11, 14];

const CURTAIN_KINDS: readonly CurtainKind[] = [
  'none',
  'left',
  'right',
  'gathered',
  'sheer',
  'both',
  'half',
  'none',
];

const LIT_TONE_BY_BAY: Readonly<Record<number, LitTone>> = {
  1: 'softwhite', // soft warm cream rgb(224,192,134)
  3: 'amber', // warm amber rgb(232,168,84)
  6: 'warm', // cozy honey rgb(228,178,104)
  9: 'softwhite',
  11: 'tungsten', // muted warm tungsten rgb(218,142,68)
  14: 'warm',
};

const LIT_INTENSITY_BY_BAY: Readonly<Record<number, number>> = {
  1: 0.98,
  3: 1.0,
  6: 0.98,
  9: 0.99,
  11: 1.0,
  14: 0.96,
};

/**
 * Bays without a full lit-room emissive that still carry a subdued warm
 * interior lamp at dusk (a dim bedroom / hallway glow — never flat neon).
 * These are the same bays that read warm-lived-in in the daytime map, so
 * afternoon and dusk stay consistent while dusk warm-window coverage rises.
 */
const DIM_WARM_BAY_INDICES: readonly number[] = [2, 5, 8, 13, 15];

/**
 * Non-lit bays that still carry a warm ceiling / room wash in the daytime
 * albedo map (no dusk emissive) so afternoon residential facades show varied,
 * lived-in glazing: 6 ember-lit bays + these 6 warm-depth bays = 12 / 16
 * (75 %) bays read warm and lived-in against 4 cool reflective panes.
 */
const WARM_DEPTH_BAY_INDICES: readonly number[] = [0, 2, 5, 8, 13, 15];

function bayLayout(index: number): BayLayout {
  const rng = mulberry32(0x9e3779b1 ^ (index * 7919 + 13));
  const xJitter = Math.round((rng() - 0.5) * 4);
  const yJitter = Math.round((rng() - 0.5) * 4);
  const outer = { x: 24 + xJitter, y: 20 + yJitter, w: 208 - xJitter, h: 184 - yJitter };
  const frameT = 12;
  const glass = {
    x: outer.x + frameT,
    y: outer.y + frameT,
    w: outer.w - frameT * 2,
    h: outer.h - frameT * 2,
  };
  const mullionW = 8;
  const mullionX = outer.x + outer.w * 0.5 - mullionW * 0.5;
  const hasTransom = index % 5 === 2 || index % 5 === 4;
  const transomY = hasTransom ? Math.round(glass.y + glass.h * (0.3 + rng() * 0.08)) : null;
  const sill = { x: outer.x - 8, y: outer.y + outer.h, w: outer.w + 16, h: 15 };

  // Pseudo-perspective room box behind the glass (back wall inset inside glass).
  const roomShift = ((index % 3) - 1) * glass.w * 0.035;
  const back = {
    x: glass.x + glass.w * 0.17 + roomShift,
    y: glass.y + glass.h * 0.17,
    w: glass.w * 0.66,
    h: glass.h * 0.58,
  };

  const curtain = CURTAIN_KINDS[index % CURTAIN_KINDS.length] ?? 'none';
  const curtainColors = ['#dfcca9', '#efe4cb', '#c9d2bc', '#e0c8a6', '#d9d2c0', '#ecd9b5', '#d2c0a6'];
  const curtainColor = curtainColors[(index * 3 + 1) % curtainColors.length] ?? '#d6cab4';

  const blindRoll = rng();
  const blinds =
    index % 3 === 1 || index % 7 === 4
      ? {
          coverage: 0.3 + blindRoll * 0.42,
          slatPx: index % 2 === 0 ? 6 : 7,
          color: index % 4 === 0 ? '#c4c8cb' : '#d2ccbb',
          tilt: (rng() - 0.5) * 0.25,
          kind: (index % 5 === 1 ? 'roller' : 'venetian') as BlindKind,
        }
      : null;

  const grille: GrilleSpec | null = GRILLE_BAYS.includes(index)
    ? {
        spacing: 15 + Math.round(rng() * 4),
        barW: 2.4 + rng() * 0.8,
        rails: 1 + Math.floor(rng() * 2),
        brackets: index % 2 === 0,
      }
    : null;

  const plantRoll = rng();
  const plant: PlantKind = index % 4 === 0 ? 'left' : index % 4 === 2 ? 'right' : 'none';
  const reflection: ReflectionKind =
    index % 5 === 0 ? 'sky' : index % 5 === 3 || plantRoll > 0.86 ? 'balcony' : 'none';

  const interiorTones: BayLayout['interiorTone'][] = ['teal', 'charcoal', 'warm'];
  const interiorTone = interiorTones[index % interiorTones.length] ?? 'teal';

  const wallTones = ['#b9b4a8', '#b2afa6', '#c1baa9', '#aaa79f'];
  const wallTone = wallTones[(index * 5 + 2) % wallTones.length] ?? '#b9b4a8';

  const rainStreaks: BayLayout['rainStreaks'] = [];
  const streakCount = 3 + Math.floor(rng() * 3);
  for (let s = 0; s < streakCount; s++) {
    rainStreaks.push({
      x: sill.x + 8 + rng() * (sill.w - 16),
      w: 1.5 + rng() * 4,
      len: 14 + rng() * 22,
      alpha: 0.1 + rng() * 0.14,
    });
  }

  return {
    index,
    res: { outer, glass, back, sill, mullionX, mullionW, transomY },
    frameStyle: index % 3 === 0 ? 'pvc' : 'alu',
    interiorTone,
    curtain,
    curtainColor,
    blinds,
    grille,
    plant,
    reflection,
    rainStreaks,
    wallTone,
    lit: WINDOW_LIT_BAY_INDICES.includes(index),
    litTone: LIT_TONE_BY_BAY[index] ?? 'amber',
    litIntensity: LIT_INTENSITY_BY_BAY[index] ?? 0.9,
  };
}

const FRAME_PALETTE = {
  alu: { base: '#3b4045', light: '#98a1a8', dark: '#1a1d20', edge: '#0b0d0e' },
  pvc: { base: '#d9d5cb', light: '#f2f0e9', dark: '#9f9a8f', edge: '#6f6a62' },
} as const;

const INTERIOR_PALETTE = {
  teal: { top: '#2a4d55', mid: '#17323a', bottom: '#0a181d' },
  charcoal: { top: '#303c44', mid: '#1b262d', bottom: '#0b1317' },
  warm: { top: '#463b31', mid: '#2b231c', bottom: '#110e0b' },
} as const;

/** Security grille bar geometry (shared by map / roughness / emissive). */
function grilleBars(layout: BayLayout): GrilleBar[] {
  const spec = layout.grille;
  const bars: GrilleBar[] = [];
  if (!spec) return bars;
  const { outer } = layout.res;
  const spanX = outer.w - 8;
  const count = Math.max(5, Math.floor(spanX / spec.spacing));
  const step = spanX / count;
  for (let i = 0; i <= count; i++) {
    bars.push({
      x: outer.x + 4 + i * step - spec.barW * 0.5,
      y: outer.y + 2,
      w: spec.barW,
      h: outer.h - 4,
      vertical: true,
    });
  }
  for (let r = 1; r <= spec.rails; r++) {
    const y = outer.y + (outer.h * r) / (spec.rails + 1) - 1;
    bars.push({ x: outer.x + 3, y, w: outer.w - 6, h: 2, vertical: false });
  }
  return bars;
}

interface CurtainPalette {
  fill: string;
  light: string;
  dark: string;
  alpha: number;
}

interface CurtainPanelShape {
  bounds: Rect;
  drawPath: (ctx: Ctx2D) => void;
  shift: number;
}

/**
 * Curtain silhouettes for one bay: straight side panels, tied-back ("gathered")
 * drapes, a half-height privacy curtain across the lower glass, or none (sheer
 * curtains cover the full glass and are handled separately by the callers).
 */
function curtainPanels(layout: BayLayout): CurtainPanelShape[] {
  const g = layout.res.glass;
  const kind = layout.curtain;
  if (kind === 'none' || kind === 'sheer') return [];
  const panelW = g.w * 0.34;
  const rectPanel = (x: number, y: number, w: number, h: number, shift: number): CurtainPanelShape => ({
    bounds: { x, y, w, h },
    drawPath: (ctx) => {
      ctx.beginPath();
      ctx.rect(x, y, w, h);
    },
    shift,
  });
  if (kind === 'left') return [rectPanel(g.x, g.y, panelW, g.h, 0)];
  if (kind === 'right') return [rectPanel(g.x + g.w - panelW, g.y, panelW, g.h, 4)];
  if (kind === 'both') {
    return [
      rectPanel(g.x, g.y, panelW, g.h, 0),
      rectPanel(g.x + g.w - panelW, g.y, panelW, g.h, 4),
    ];
  }
  if (kind === 'half') {
    const h = g.h * 0.4;
    return [rectPanel(g.x, g.y + g.h - h, g.w, h, 2)];
  }
  // 'gathered': two drapes pulled back and tied at ~58 % height.
  const tieY = g.y + g.h * 0.58;
  const mk = (side: 'left' | 'right', shift: number): CurtainPanelShape => {
    const topW = g.w * 0.32;
    const tieW = g.w * 0.1;
    const botW = g.w * 0.18;
    const dir = side === 'left' ? 1 : -1;
    const edge = side === 'left' ? g.x : g.x + g.w;
    return {
      bounds: { x: side === 'left' ? g.x : g.x + g.w - topW, y: g.y, w: topW, h: g.h },
      shift,
      drawPath: (ctx) => {
        ctx.beginPath();
        ctx.moveTo(edge, g.y);
        ctx.lineTo(edge + dir * topW, g.y);
        ctx.quadraticCurveTo(edge + dir * topW * 0.5, tieY - g.h * 0.14, edge + dir * tieW, tieY);
        ctx.quadraticCurveTo(edge + dir * botW * 0.7, tieY + g.h * 0.16, edge + dir * botW, g.y + g.h);
        ctx.lineTo(edge, g.y + g.h);
        ctx.closePath();
      },
    };
  };
  return [mk('left', 0), mk('right', 5)];
}

/** Vertical fabric folds rendered inside a clipped curtain panel. */
function drawCurtainFolds(ctx: Ctx2D, bounds: Rect, palette: CurtainPalette, foldShift: number): void {
  const foldW = 10;
  ctx.save();
  ctx.globalAlpha = palette.alpha;
  ctx.fillStyle = palette.fill;
  ctx.fillRect(bounds.x, bounds.y, bounds.w, bounds.h);
  for (let fx = bounds.x - foldW + foldShift; fx < bounds.x + bounds.w + foldW; fx += foldW) {
    const phase = Math.sin((fx + foldShift) * 0.62);
    const grad = ctx.createLinearGradient(fx, 0, fx + foldW, 0);
    if (phase >= 0) {
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(0.35, palette.light);
      grad.addColorStop(0.65, 'rgba(232,232,232,0)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
    } else {
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(0.45, palette.dark);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(fx, bounds.y, foldW, bounds.h);
  }
  ctx.restore();
}

/** Daytime blinds: venetian slats or a woven roller shade. */
function drawBlindsMap(
  ctx: Ctx2D,
  clip: Rect,
  blinds: NonNullable<BayLayout['blinds']>,
): void {
  const blindH = Math.round(clip.h * blinds.coverage);
  if (blinds.kind === 'roller') {
    const g = ctx.createLinearGradient(0, clip.y, 0, clip.y + blindH);
    g.addColorStop(0, blinds.color);
    g.addColorStop(0.82, blinds.color);
    g.addColorStop(1, '#55524b');
    ctx.save();
    ctx.globalAlpha = 0.95;
    ctx.fillStyle = g;
    ctx.fillRect(clip.x, clip.y, clip.w, blindH);
    ctx.restore();
    // Woven shade texture.
    ctx.fillStyle = 'rgba(0,0,0,0.07)';
    for (let y = clip.y + 3; y < clip.y + blindH - 4; y += 4) {
      ctx.fillRect(clip.x, y, clip.w, 1);
    }
    // Bottom rail, hem shadow and pull cord.
    ctx.fillStyle = 'rgba(62,58,50,0.95)';
    ctx.fillRect(clip.x, clip.y + blindH - 4, clip.w, 4);
    const hem = ctx.createLinearGradient(0, clip.y + blindH, 0, clip.y + blindH + 6);
    hem.addColorStop(0, 'rgba(0,0,0,0.3)');
    hem.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = hem;
    ctx.fillRect(clip.x, clip.y + blindH, clip.w, 6);
    ctx.fillStyle = 'rgba(46,44,40,0.8)';
    ctx.fillRect(clip.x + clip.w * 0.78, clip.y, 1.5, blindH + 14);
    ctx.beginPath();
    ctx.arc(clip.x + clip.w * 0.78 + 0.75, clip.y + blindH + 15, 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  for (let y = clip.y; y < clip.y + blindH; y += blinds.slatPx) {
    const slatGrad = ctx.createLinearGradient(0, y, 0, y + blinds.slatPx);
    slatGrad.addColorStop(0, blinds.color);
    slatGrad.addColorStop(0.5, blinds.color);
    slatGrad.addColorStop(0.68, 'rgba(32,30,26,0.55)');
    slatGrad.addColorStop(1, 'rgba(16,15,13,0.72)');
    ctx.globalAlpha = 0.88;
    ctx.fillStyle = slatGrad;
    ctx.fillRect(clip.x, y, clip.w, Math.min(blinds.slatPx, clip.y + blindH - y));
    ctx.globalAlpha = 0.55;
    ctx.fillStyle = `rgba(255,255,255,${0.18 + Math.abs(blinds.tilt) * 0.3})`;
    ctx.fillRect(clip.x, y + 1, clip.w, 1);
  }
  ctx.globalAlpha = 1;
  // Shadow cast by the blind stack onto the glass below.
  const below = ctx.createLinearGradient(0, clip.y + blindH, 0, clip.y + blindH + 6);
  below.addColorStop(0, 'rgba(0,0,0,0.28)');
  below.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = below;
  ctx.fillRect(clip.x, clip.y + blindH, clip.w, 6);
  // Pull cords.
  ctx.fillStyle = 'rgba(40,40,38,0.6)';
  ctx.fillRect(clip.x + clip.w * 0.3, clip.y, 1.5, blindH);
  ctx.fillRect(clip.x + clip.w * 0.7, clip.y, 1.5, blindH);
  // Bottom rail.
  ctx.fillStyle = 'rgba(66,64,58,0.95)';
  ctx.fillRect(clip.x, clip.y + blindH - 3, clip.w, 3);
}

/** Dusk blinds: glowing slats / roller shade that partially block the room light. */
function drawBlindsEmissive(
  ctx: Ctx2D,
  clip: Rect,
  blinds: NonNullable<BayLayout['blinds']>,
): void {
  const blindH = Math.round(clip.h * blinds.coverage);
  if (blinds.kind === 'roller') {
    const g = ctx.createLinearGradient(0, clip.y, 0, clip.y + blindH);
    g.addColorStop(0, 'rgba(232,188,120,0.9)');
    g.addColorStop(0.85, 'rgba(214,168,104,0.86)');
    g.addColorStop(1, 'rgba(132,92,48,0.88)');
    ctx.fillStyle = g;
    ctx.fillRect(clip.x, clip.y, clip.w, blindH);
    // Bottom rail + bright line of light leaking under the hem.
    ctx.fillStyle = 'rgba(96,64,30,0.8)';
    ctx.fillRect(clip.x, clip.y + blindH - 3, clip.w, 3);
    ctx.fillStyle = 'rgba(232,224,184,0.56)';
    ctx.fillRect(clip.x, clip.y + blindH, clip.w, 1.5);
    ctx.fillStyle = 'rgba(52,34,16,0.62)';
    ctx.fillRect(clip.x + clip.w - 10, clip.y, 1.5, blindH + 16);
    return;
  }
  for (let y = clip.y; y < clip.y + blindH; y += blinds.slatPx) {
    const h = Math.min(blinds.slatPx, clip.y + blindH - y);
    // Bright gap between the slats.
    ctx.fillStyle = 'rgba(232,220,176,0.62)';
    ctx.fillRect(clip.x, y, clip.w, h);
    // Darker slat body.
    ctx.fillStyle = 'rgba(196,150,88,0.42)';
    ctx.fillRect(clip.x, y, clip.w, Math.min(h, blinds.slatPx * 0.62));
  }
  ctx.fillStyle = 'rgba(104,66,30,0.8)';
  ctx.fillRect(clip.x, clip.y + blindH - 3, clip.w, 3);
}

function drawGrilleMap(ctx: Ctx2D, layout: BayLayout): void {
  const bars = grilleBars(layout);
  if (bars.length === 0) return;
  for (const bar of bars) {
    if (bar.vertical) {
      const g = ctx.createLinearGradient(bar.x, 0, bar.x + bar.w, 0);
      g.addColorStop(0, '#191c1f');
      g.addColorStop(0.35, '#737b82');
      g.addColorStop(0.65, '#3a3f44');
      g.addColorStop(1, '#131517');
      ctx.fillStyle = g;
    } else {
      const g = ctx.createLinearGradient(0, bar.y, 0, bar.y + bar.h);
      g.addColorStop(0, '#788087');
      g.addColorStop(0.5, '#3a3f44');
      g.addColorStop(1, '#16181a');
      ctx.fillStyle = g;
    }
    ctx.fillRect(bar.x, bar.y, bar.w, bar.h);
  }
  // Mounting brackets (bolted into the wall/frame) on even bays.
  if (layout.grille?.brackets) {
    const { outer } = layout.res;
    ctx.fillStyle = '#2b2f33';
    for (const bx of [outer.x + 1, outer.x + outer.w - 9]) {
      ctx.fillRect(bx, outer.y - 2, 8, 4);
      ctx.fillRect(bx, outer.y + outer.h - 2, 8, 4);
    }
  }
}

function drawGrilleEmissive(ctx: Ctx2D, layout: BayLayout): void {
  const bars = grilleBars(layout);
  if (bars.length === 0) return;
  for (const bar of bars) {
    ctx.fillStyle = bar.vertical ? 'rgba(14,9,4,0.58)' : 'rgba(18,11,5,0.6)';
    ctx.fillRect(bar.x, bar.y, bar.w, bar.h);
    if (bar.vertical) {
      // Faint warm rim catch-light along one edge of each steel bar.
      ctx.fillStyle = 'rgba(232,212,160,0.16)';
      ctx.fillRect(bar.x + bar.w - 0.8, bar.y, 0.8, bar.h);
    }
  }
}

/** Fine pleat / hem micro-detail drawn over a curtain panel in the albedo map. */
function decorateCurtainPleats(
  ctx: Ctx2D,
  bounds: Rect,
  shift: number,
  isWarm: boolean,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(bounds.x, bounds.y, bounds.w, bounds.h);
  ctx.clip();
  // Crisp fine pleat creases between the broad folds.
  for (let px = bounds.x - 4 + shift; px < bounds.x + bounds.w + 4; px += 4.5) {
    const bright = Math.sin((px + shift) * 1.13) > 0;
    ctx.fillStyle = bright
      ? isWarm
        ? 'rgba(255,244,222,0.11)'
        : 'rgba(255,255,255,0.09)'
      : isWarm
        ? 'rgba(64,40,18,0.14)'
        : 'rgba(18,15,10,0.13)';
    ctx.fillRect(px, bounds.y, 1, bounds.h);
  }
  // Heading tape gather shadow at the rail + hem shadow at the floor.
  ctx.fillStyle = 'rgba(0,0,0,0.16)';
  ctx.fillRect(bounds.x, bounds.y, bounds.w, 2.2);
  ctx.fillStyle = 'rgba(0,0,0,0.18)';
  ctx.fillRect(bounds.x, bounds.y + bounds.h - 3.2, bounds.w, 3.2);
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.fillRect(bounds.x, bounds.y + bounds.h - 4.2, bounds.w, 1);
  ctx.restore();
}

const SILL_LEAF_COLORS = ['#2c6337', '#3a7841', '#214a2a', '#46824a', '#2f6b3a'];

/** Small secondary potted herb on the inner sill for bays without a big plant. */
function drawSmallSillPlant(
  ctx: Ctx2D,
  baseX: number,
  baseY: number,
  scale: number,
  rng: () => number,
): void {
  const potW = 13 * scale;
  const potH = 10 * scale;
  const potGrad = ctx.createLinearGradient(baseX - potW * 0.5, 0, baseX + potW * 0.5, 0);
  potGrad.addColorStop(0, '#4a2f20');
  potGrad.addColorStop(0.45, '#7a533a');
  potGrad.addColorStop(1, '#3d271b');
  ctx.fillStyle = potGrad;
  ctx.beginPath();
  ctx.moveTo(baseX - potW * 0.5, baseY - potH);
  ctx.lineTo(baseX + potW * 0.5, baseY - potH);
  ctx.lineTo(baseX + potW * 0.36, baseY);
  ctx.lineTo(baseX - potW * 0.36, baseY);
  ctx.closePath();
  ctx.fill();
  // Pot saucer + rim catch-light.
  ctx.fillStyle = 'rgba(36,24,16,0.8)';
  ctx.fillRect(baseX - potW * 0.42, baseY - 1.2, potW * 0.84, 1.4);
  ctx.fillStyle = 'rgba(255,246,228,0.22)';
  ctx.fillRect(baseX - potW * 0.5, baseY - potH, potW, 1.6);
  // Stems + small leaves.
  for (let l = 0; l < 5; l++) {
    const angle = -Math.PI * 0.5 + (l - 2) * 0.42 + (rng() - 0.5) * 0.15;
    const len = (9 + rng() * 8) * scale;
    const lx = baseX + Math.cos(angle) * len * 0.62;
    const ly = baseY - potH - 2 + Math.sin(angle) * len * 0.72;
    ctx.strokeStyle = 'rgba(38,72,42,0.85)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(baseX, baseY - potH + 1);
    ctx.quadraticCurveTo((baseX + lx) * 0.5, baseY - potH - len * 0.35, lx, ly);
    ctx.stroke();
    ctx.save();
    ctx.translate(lx, ly);
    ctx.rotate(angle + Math.PI * 0.5);
    ctx.fillStyle = SILL_LEAF_COLORS[(l + Math.round(baseX)) % SILL_LEAF_COLORS.length] ?? '#2c6337';
    ctx.beginPath();
    ctx.ellipse(0, 0, 2.3 * scale, len * 0.36, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

/** Sill clutter: stacked books / mug / jar silhouettes along the inner sill. */
function drawSillObjects(ctx: Ctx2D, layout: BayLayout, isWarm: boolean): void {
  const { glass } = layout.res;
  const baseY = glass.y + glass.h;
  const seed = layout.index * 17 + 3;
  const kind = layout.index % 4;
  if (kind === 1) {
    // Two leaning books + a mug on the sill.
    const bx = glass.x + glass.w * 0.72;
    const bookColors = ['#7a4a3a', '#3f5a6b', '#5c5642'];
    for (let b = 0; b < 3; b++) {
      ctx.fillStyle = bookColors[b] ?? '#5c5642';
      const h = 18 - b * 2.5;
      ctx.fillRect(bx + b * 4.4, baseY - h, 3.8, h);
      ctx.fillStyle = 'rgba(255,255,255,0.16)';
      ctx.fillRect(bx + b * 4.4, baseY - h, 0.9, h);
    }
    const mx = glass.x + glass.w * 0.24;
    ctx.fillStyle = isWarm ? '#b8a88e' : '#9aa3a8';
    ctx.fillRect(mx, baseY - 9, 7, 9);
    ctx.beginPath();
    ctx.arc(mx + 8.2, baseY - 5, 2.4, -Math.PI * 0.5, Math.PI * 0.5);
    ctx.strokeStyle = isWarm ? '#b8a88e' : '#9aa3a8';
    ctx.lineWidth = 1.3;
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.22)';
    ctx.fillRect(mx + 0.8, baseY - 8.2, 1, 6.5);
  } else if (kind === 3) {
    // Glass jar + small vase on the sill.
    const jx = glass.x + glass.w * 0.16;
    ctx.fillStyle = 'rgba(184,204,196,0.5)';
    ctx.fillRect(jx, baseY - 14, 8, 14);
    ctx.fillStyle = 'rgba(60,48,34,0.8)';
    ctx.fillRect(jx, baseY - 15, 8, 2);
    ctx.fillStyle = 'rgba(255,255,255,0.3)';
    ctx.fillRect(jx + 1, baseY - 13, 1.2, 11);
    const vx = glass.x + glass.w * 0.8;
    ctx.fillStyle = '#6d5a48';
    ctx.beginPath();
    ctx.moveTo(vx, baseY);
    ctx.lineTo(vx - 3, baseY - 7);
    ctx.lineTo(vx - 1.4, baseY - 13);
    ctx.lineTo(vx + 1.4, baseY - 13);
    ctx.lineTo(vx + 3, baseY - 7);
    ctx.closePath();
    ctx.fill();
    const rng = mulberry32((seed * 2654435761) >>> 0);
    for (let f = 0; f < 3; f++) {
      const fx = vx + (rng() - 0.5) * 5;
      ctx.strokeStyle = '#5f7a4c';
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(vx, baseY - 13);
      ctx.quadraticCurveTo(fx, baseY - 19, fx + (rng() - 0.5) * 4, baseY - 23);
      ctx.stroke();
    }
  }
}

/** Back-wall lived-in hints: wall clock / shelf bottles / wall calendar. */
function drawBackWallHints(ctx: Ctx2D, layout: BayLayout, isWarm: boolean): void {
  const { back } = layout.res;
  const kind = layout.index % 3;
  if (kind === 0) {
    // Wall clock.
    const cx = back.x + back.w * 0.78;
    const cy = back.y + back.h * 0.24;
    ctx.fillStyle = 'rgba(24,20,16,0.7)';
    ctx.beginPath();
    ctx.arc(cx, cy, 5.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = isWarm ? 'rgba(236,226,204,0.82)' : 'rgba(206,212,210,0.78)';
    ctx.beginPath();
    ctx.arc(cx, cy, 4.1, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(34,28,22,0.85)';
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx, cy - 2.8);
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + 1.8, cy + 0.8);
    ctx.stroke();
  } else if (kind === 1) {
    // Wall shelf with bottles/jars above the main shelving.
    const sy = back.y + back.h * 0.18;
    ctx.fillStyle = 'rgba(28,22,16,0.42)';
    ctx.fillRect(back.x + back.w * 0.08, sy, back.w * 0.36, 1.6);
    const jarColors = ['rgba(122,148,126,0.55)', 'rgba(168,128,88,0.55)', 'rgba(96,124,148,0.5)'];
    for (let j = 0; j < 3; j++) {
      ctx.fillStyle = jarColors[j] ?? 'rgba(122,148,126,0.55)';
      const jx = back.x + back.w * (0.12 + j * 0.09);
      ctx.fillRect(jx, sy - 7 - j * 1.4, 4.4, 7 + j * 1.4);
      ctx.fillStyle = 'rgba(255,255,255,0.2)';
      ctx.fillRect(jx + 0.7, sy - 7 - j * 1.4, 0.8, 6 + j * 1.4);
    }
  } else {
    // Wall calendar: pale page with date grid.
    const cx = back.x + back.w * 0.08;
    const cy = back.y + back.h * 0.14;
    const cw = 11;
    const ch = 14;
    ctx.fillStyle = isWarm ? 'rgba(234,222,198,0.62)' : 'rgba(202,206,200,0.56)';
    ctx.fillRect(cx, cy, cw, ch);
    ctx.fillStyle = 'rgba(158,58,42,0.75)';
    ctx.fillRect(cx, cy, cw, 3.4);
    ctx.fillStyle = 'rgba(40,34,26,0.4)';
    for (let r = 0; r < 3; r++) ctx.fillRect(cx + 1.2, cy + 5 + r * 2.6, cw - 2.4, 0.7);
  }
}

/** Hanging laundry line across the upper glass on a few lived-in bays. */
function drawLaundryLine(ctx: Ctx2D, layout: BayLayout): void {
  const { glass } = layout.res;
  const lineY = glass.y + glass.h * 0.19;
  const x0 = glass.x + glass.w * 0.08;
  const x1 = glass.x + glass.w * 0.92;
  const sag = glass.h * 0.035;
  ctx.strokeStyle = 'rgba(34,30,24,0.55)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x0, lineY);
  ctx.quadraticCurveTo((x0 + x1) * 0.5, lineY + sag * 2, x1, lineY);
  ctx.stroke();
  const fabrics: { x: number; w: number; h: number; color: string }[] = [
    { x: x0 + 10, w: 17, h: 26, color: '#9bb3c2' },
    { x: x0 + 36, w: 13, h: 20, color: '#d8cbb2' },
    { x: x0 + 58, w: 20, h: 32, color: '#c8a0a0' },
    { x: x0 + 88, w: 15, h: 23, color: '#b7bcc0' },
  ];
  for (let i = 0; i < fabrics.length; i++) {
    const f = fabrics[i]!;
    const t = (f.x + f.w * 0.5 - x0) / (x1 - x0);
    const yTop = lineY + sag * 4 * t * (1 - t) + 1;
    ctx.save();
    ctx.globalAlpha = 0.66;
    ctx.fillStyle = f.color;
    ctx.beginPath();
    ctx.moveTo(f.x, yTop);
    ctx.lineTo(f.x + f.w, yTop);
    ctx.lineTo(f.x + f.w + 1.5, yTop + f.h);
    ctx.quadraticCurveTo(f.x + f.w * 0.5, yTop + f.h - 3, f.x - 1.5, yTop + f.h);
    ctx.closePath();
    ctx.fill();
    // Cloth fold shading.
    ctx.fillStyle = 'rgba(0,0,0,0.14)';
    ctx.fillRect(f.x + f.w * 0.42, yTop, 1.4, f.h - 2);
    ctx.fillStyle = 'rgba(255,255,255,0.2)';
    ctx.fillRect(f.x + f.w * 0.18, yTop, 1.2, f.h - 4);
    ctx.restore();
    // Pegs.
    ctx.fillStyle = 'rgba(60,42,26,0.85)';
    ctx.fillRect(f.x + 1.5, yTop - 2, 2, 4.5);
    ctx.fillRect(f.x + f.w - 3.5, yTop - 2, 2, 4.5);
  }
}

/** Composite of the extra daytime interior storytelling layers. */
function drawInteriorStoryDetails(ctx: Ctx2D, layout: BayLayout, isWarm: boolean): void {
  const { glass } = layout.res;
  const baseY = glass.y + glass.h;
  drawBackWallHints(ctx, layout, isWarm);
  if (layout.index === 2 || layout.index === 8 || layout.index === 14) {
    drawLaundryLine(ctx, layout);
  }
  if (layout.plant === 'none' && layout.index % 3 === 0) {
    const rng = mulberry32((0x9e3779b1 ^ (layout.index * 977 + 5)) >>> 0);
    const sideLeft = layout.index % 2 === 0;
    const px = sideLeft ? glass.x + 18 : glass.x + glass.w - 18;
    drawSmallSillPlant(ctx, px, baseY, 0.86, rng);
    const px2 = sideLeft ? glass.x + 34 : glass.x + glass.w - 34;
    drawSmallSillPlant(ctx, px2, baseY, 0.62, rng);
  }
  drawSillObjects(ctx, layout, isWarm);
}

interface CasementDetail {
  bars: Rect[];
  shadowRails: Rect[];
  handles: Rect[];
  handlePlates: Rect[];
  latch: Rect | null;
}

/** Double-casement sash geometry shared by the albedo map and roughness map. */
function casementDetails(layout: BayLayout): CasementDetail {
  const { glass, mullionX, mullionW, transomY } = layout.res;
  const t = 3.4;
  const bars: Rect[] = [];
  const shadowRails: Rect[] = [];
  const leftX = glass.x;
  const leftW = mullionX - glass.x;
  const rightX = mullionX + mullionW;
  const rightW = glass.x + glass.w - rightX;
  const leafBars = (x: number, w: number) => {
    bars.push({ x, y: glass.y, w, h: t }); // head rail
    bars.push({ x, y: glass.y + glass.h - t, w, h: t }); // bottom rail
    bars.push({ x, y: glass.y, w: t, h: glass.h }); // outer stile
    bars.push({ x: x + w - t, y: glass.y, w: t, h: glass.h }); // meeting stile
    shadowRails.push({ x: x + t, y: glass.y + t, w: w - t, h: 3.2 });
  };
  leafBars(leftX, leftW);
  leafBars(rightX, rightW);
  // Meeting-stile cast shadows onto the inner glass of each leaf.
  shadowRails.push({ x: leftX + leftW - t - 3, y: glass.y + t, w: 3, h: glass.h - t * 2 });
  shadowRails.push({ x: rightX + t, y: glass.y + t, w: 3, h: glass.h - t * 2 });
  const handleY = glass.y + glass.h * 0.52;
  const handles: Rect[] = [
    { x: mullionX - t * 0.5 - 1.3, y: handleY - 5.5, w: 2.6, h: 11 },
    { x: mullionX + mullionW + t * 0.5 - 1.3, y: handleY - 5.5, w: 2.6, h: 11 },
  ];
  const handlePlates: Rect[] = [
    { x: mullionX - t * 0.5 - 2.5, y: handleY - 7.5, w: 5, h: 15 },
    { x: mullionX + mullionW + t * 0.5 - 2.5, y: handleY - 7.5, w: 5, h: 15 },
  ];
  const latch = transomY !== null
    ? { x: mullionX + mullionW * 0.5 - 2.5, y: transomY - 2.5, w: 5, h: 6 }
    : null;
  return { bars, shadowRails, handles, handlePlates, latch };
}

function drawCasementMap(ctx: Ctx2D, layout: BayLayout): void {
  const detail = casementDetails(layout);
  const frame = FRAME_PALETTE[layout.frameStyle];
  // Crisp drop shadows cast by the sash bars onto the interior glass.
  for (const sh of detail.shadowRails) {
    const g = ctx.createLinearGradient(0, sh.y, 0, sh.y + sh.h);
    g.addColorStop(0, 'rgba(0,0,0,0.4)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    if (sh.h > 10) {
      const gx = ctx.createLinearGradient(sh.x, 0, sh.x + sh.w, 0);
      gx.addColorStop(0, 'rgba(0,0,0,0.34)');
      gx.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = gx;
    } else {
      ctx.fillStyle = g;
    }
    ctx.fillRect(sh.x, sh.y, sh.w, sh.h);
  }
  // Sash bars with bevel highlight + shadow edges.
  for (const bar of detail.bars) {
    const isHorizontal = bar.w > bar.h;
    const grad = isHorizontal
      ? ctx.createLinearGradient(0, bar.y, 0, bar.y + bar.h)
      : ctx.createLinearGradient(bar.x, 0, bar.x + bar.w, 0);
    grad.addColorStop(0, frame.light);
    grad.addColorStop(0.35, frame.base);
    grad.addColorStop(0.85, frame.dark);
    grad.addColorStop(1, frame.edge);
    ctx.fillStyle = grad;
    ctx.fillRect(bar.x, bar.y, bar.w, bar.h);
    ctx.fillStyle = 'rgba(255,255,255,0.32)';
    if (isHorizontal) ctx.fillRect(bar.x, bar.y + 0.5, bar.w, 0.9);
    else ctx.fillRect(bar.x + 0.5, bar.y, 0.9, bar.h);
    ctx.fillStyle = 'rgba(0,0,0,0.36)';
    if (isHorizontal) ctx.fillRect(bar.x, bar.y + bar.h - 1, bar.w, 1);
    else ctx.fillRect(bar.x + bar.w - 1, bar.y, 1, bar.h);
  }
  // Silver handle hardware on the meeting stiles.
  for (let i = 0; i < detail.handles.length; i++) {
    const h = detail.handles[i]!;
    const plate = detail.handlePlates[i]!;
    ctx.fillStyle = 'rgba(0,0,0,0.32)';
    ctx.fillRect(plate.x + 1, plate.y + 1, plate.w, plate.h);
    ctx.fillStyle = 'rgba(36,40,44,0.85)';
    ctx.fillRect(plate.x, plate.y, plate.w, plate.h);
    const hg = ctx.createLinearGradient(h.x, 0, h.x + h.w, 0);
    hg.addColorStop(0, '#f4f6f7');
    hg.addColorStop(0.4, '#b9c0c5');
    hg.addColorStop(0.75, '#7e878d');
    hg.addColorStop(1, '#4d5459');
    ctx.fillStyle = hg;
    ctx.fillRect(h.x, h.y, h.w, h.h);
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.fillRect(h.x + 0.4, h.y + 1, 0.7, h.h - 2);
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.fillRect(h.x + h.w - 0.5, h.y + 0.6, 0.6, h.h - 1.2);
  }
  if (detail.latch) {
    const l = detail.latch;
    ctx.fillStyle = 'rgba(0,0,0,0.4)';
    ctx.fillRect(l.x + 0.8, l.y + 0.8, l.w, l.h);
    const lg = ctx.createLinearGradient(l.x, l.y, l.x + l.w, l.y + l.h);
    lg.addColorStop(0, '#e8ecef');
    lg.addColorStop(0.55, '#9aa2a8');
    lg.addColorStop(1, '#585f64');
    ctx.fillStyle = lg;
    ctx.fillRect(l.x, l.y, l.w, l.h);
  }
}

function drawCasementRoughness(ctx: Ctx2D, layout: BayLayout): void {
  const detail = casementDetails(layout);
  const R_FRAME = layout.frameStyle === 'alu' ? '#6e6e6e' : '#7d7d7d';
  ctx.fillStyle = R_FRAME;
  for (const bar of detail.bars) ctx.fillRect(bar.x, bar.y, bar.w, bar.h);
  // Machined metal handles are much glossier than the frame.
  ctx.fillStyle = '#2f3236';
  for (const h of detail.handles) ctx.fillRect(h.x, h.y, h.w, h.h);
  ctx.fillStyle = '#3a3d41';
  for (const p of detail.handlePlates) ctx.fillRect(p.x, p.y, p.w, p.h);
  if (detail.latch) {
    ctx.fillStyle = '#34373b';
    ctx.fillRect(detail.latch.x, detail.latch.y, detail.latch.w, detail.latch.h);
  }
}

function drawWindowInterior(ctx: Ctx2D, layout: BayLayout): void {
  const { glass, back } = layout.res;
  const tone = INTERIOR_PALETTE[layout.interiorTone];

  ctx.save();
  roundRectPath(ctx, glass.x, glass.y, glass.w, glass.h, 2);
  ctx.clip();

  // Base room gradient (cool interior depth).
  const roomGrad = ctx.createLinearGradient(glass.x, glass.y, glass.x + glass.w * 0.3, glass.y + glass.h);
  roomGrad.addColorStop(0, tone.top);
  roomGrad.addColorStop(0.45, tone.mid);
  roomGrad.addColorStop(1, tone.bottom);
  ctx.fillStyle = roomGrad;
  ctx.fillRect(glass.x, glass.y, glass.w, glass.h);

  // Pseudo-perspective room box: ceiling, side walls, floor, back wall.
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.beginPath();
  ctx.moveTo(glass.x, glass.y);
  ctx.lineTo(glass.x + glass.w, glass.y);
  ctx.lineTo(back.x + back.w, back.y);
  ctx.lineTo(back.x, back.y);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = 'rgba(0,0,0,0.14)';
  ctx.beginPath();
  ctx.moveTo(glass.x, glass.y);
  ctx.lineTo(back.x, back.y);
  ctx.lineTo(back.x, back.y + back.h);
  ctx.lineTo(glass.x, glass.y + glass.h);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(glass.x + glass.w, glass.y);
  ctx.lineTo(back.x + back.w, back.y);
  ctx.lineTo(back.x + back.w, back.y + back.h);
  ctx.lineTo(glass.x + glass.w, glass.y + glass.h);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = 'rgba(0,0,0,0.2)';
  ctx.beginPath();
  ctx.moveTo(glass.x, glass.y + glass.h);
  ctx.lineTo(back.x, back.y + back.h);
  ctx.lineTo(back.x + back.w, back.y + back.h);
  ctx.lineTo(glass.x + glass.w, glass.y + glass.h);
  ctx.closePath();
  ctx.fill();

  const backGrad = ctx.createLinearGradient(0, back.y, 0, back.y + back.h);
  backGrad.addColorStop(0, tone.top);
  backGrad.addColorStop(1, tone.mid);
  ctx.fillStyle = backGrad;
  ctx.fillRect(back.x, back.y, back.w, back.h);
  ctx.strokeStyle = 'rgba(0,0,0,0.2)';
  ctx.lineWidth = 1;
  ctx.strokeRect(back.x + 0.5, back.y + 0.5, back.w - 1, back.h - 1);

  const lampX = glass.x + glass.w * (0.3 + ((layout.index * 37) % 10) * 0.04);
  const lampY = glass.y + glass.h * 0.22;

  // 1b. Bays whose dusk emissive is lit also carry a subtle warm interior
  //     lamp glow in the daytime map (the dusk emissive atlas still owns the
  //     full golden-hour / night glow), so the afternoon skyline shows real
  //     warm-lit glazing instead of uniformly dark panes.
  const isWarmBay = layout.lit || WARM_DEPTH_BAY_INDICES.includes(layout.index);
  if (layout.lit) {
    const soft = layout.litTone === 'softwhite';
    const halo = ctx.createRadialGradient(lampX, lampY, 4, lampX, lampY, glass.h * 1.02);
    halo.addColorStop(0, soft ? 'rgba(255,246,222,0.46)' : 'rgba(255,224,170,0.54)');
    halo.addColorStop(0.32, soft ? 'rgba(255,234,200,0.26)' : 'rgba(255,208,152,0.32)');
    halo.addColorStop(0.66, soft ? 'rgba(255,222,180,0.11)' : 'rgba(255,190,130,0.14)');
    halo.addColorStop(1, 'rgba(255,186,120,0)');
    ctx.fillStyle = halo;
    ctx.fillRect(glass.x, glass.y, glass.w, glass.h);
    const backWash = ctx.createLinearGradient(0, back.y, 0, back.y + back.h);
    backWash.addColorStop(0, soft ? 'rgba(255,240,212,0.32)' : 'rgba(255,216,162,0.38)');
    backWash.addColorStop(1, soft ? 'rgba(255,226,188,0.14)' : 'rgba(248,188,122,0.17)');
    ctx.fillStyle = backWash;
    ctx.fillRect(back.x, back.y, back.w, back.h);
  } else if (WARM_DEPTH_BAY_INDICES.includes(layout.index)) {
    // 1c. Warm lived-in interior depth on a few more panes (daytime albedo
    //     only — the dusk emissive atlas stays untouched for these bays):
    //     soft warm ceiling bounce + a faint room lamp pool + back-wall warmth.
    const ceilingDepth = ctx.createLinearGradient(0, glass.y, 0, glass.y + glass.h * 0.62);
    ceilingDepth.addColorStop(0, 'rgba(255,216,160,0.34)');
    ceilingDepth.addColorStop(0.42, 'rgba(255,198,136,0.14)');
    ceilingDepth.addColorStop(1, 'rgba(255,192,132,0)');
    ctx.fillStyle = ceilingDepth;
    ctx.fillRect(glass.x, glass.y, glass.w, glass.h * 0.62);
    const depthLamp = ctx.createRadialGradient(lampX, lampY, 3, lampX, lampY, glass.h * 0.86);
    depthLamp.addColorStop(0, 'rgba(255,230,188,0.30)');
    depthLamp.addColorStop(0.42, 'rgba(255,212,162,0.13)');
    depthLamp.addColorStop(1, 'rgba(255,196,140,0)');
    ctx.fillStyle = depthLamp;
    ctx.fillRect(glass.x, glass.y, glass.w, glass.h);
    const backWarm = ctx.createLinearGradient(0, back.y, 0, back.y + back.h);
    backWarm.addColorStop(0, 'rgba(255,226,184,0.24)');
    backWarm.addColorStop(1, 'rgba(255,202,144,0.08)');
    ctx.fillStyle = backWarm;
    ctx.fillRect(back.x, back.y, back.w, back.h);
  }
  if (isWarmBay) {
    // Warm interior ceiling bounce pooled at the very top of the pane (reads
    // as lamp-lit ceiling plaster against the cool sky-reflected upper glass).
    const ceilingBounce = ctx.createLinearGradient(0, glass.y, 0, glass.y + glass.h * 0.24);
    ceilingBounce.addColorStop(0, 'rgba(255,230,190,0.28)');
    ceilingBounce.addColorStop(0.5, 'rgba(255,214,166,0.1)');
    ceilingBounce.addColorStop(1, 'rgba(255,208,154,0)');
    ctx.fillStyle = ceilingBounce;
    ctx.fillRect(glass.x, glass.y, glass.w, glass.h * 0.24);
  }

  // Back-wall doorway + framed picture / shelf.
  ctx.fillStyle = 'rgba(0,0,0,0.3)';
  const doorW = back.w * 0.24;
  const doorX = layout.index % 2 === 0 ? back.x + back.w * 0.62 : back.x + back.w * 0.1;
  ctx.fillRect(doorX, back.y + back.h * 0.32, doorW, back.h * 0.68);
  ctx.fillStyle = 'rgba(0,0,0,0.24)';
  ctx.fillRect(back.x + back.w * 0.34, back.y + back.h * 0.16, back.w * 0.2, back.h * 0.24);

  // 1c. Back-wall shelving unit with rows of goods silhouettes: a real
  //     interior layer behind the glazing (rim-lit on warm-lit bays) so the
  //     room reads with depth rather than as a flat tinted quad.
  {
    const doorAtLeft = layout.index % 2 !== 0;
    const unitW = back.w * 0.37;
    const unitX = doorAtLeft ? back.x + back.w * 0.58 : back.x + back.w * 0.05;
    const unitTop = back.y + back.h * 0.44;
    const unitBottom = back.y + back.h * 0.97;
    const unitH = unitBottom - unitTop;
    ctx.fillStyle = 'rgba(0,0,0,0.22)';
    ctx.fillRect(unitX, unitTop, unitW, unitH);
    for (let s = 0; s < 3; s++) {
      const shelfY = unitTop + unitH * (0.34 + s * 0.32);
      ctx.fillStyle = 'rgba(0,0,0,0.32)';
      ctx.fillRect(unitX, shelfY, unitW, 1.6);
      let gx = unitX + 2.5;
      for (let g = 0; g < 5; g++) {
        const gw = unitW * (0.07 + ((layout.index * 7 + g * 13 + s * 5) % 9) * 0.011);
        const gh = unitH * (0.16 + ((layout.index + g * 3 + s * 11) % 5) * 0.035);
        const goodsX = gx;
        ctx.fillStyle = 'rgba(0,0,0,0.26)';
        ctx.fillRect(goodsX, shelfY - gh, gw, gh);
        if (layout.lit) {
          ctx.fillStyle = 'rgba(255,224,172,0.2)';
          ctx.fillRect(goodsX, shelfY - gh, gw, 1.1);
        }
        gx += gw + unitW * 0.045;
        if (gx > unitX + unitW - 3) break;
      }
    }
  }

  // Ceiling pendant lamp: cord + shade (glowing bulb on warm-lit bays).
  ctx.strokeStyle = 'rgba(0,0,0,0.32)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(lampX, glass.y);
  ctx.lineTo(lampX, lampY - 3);
  ctx.stroke();
  if (layout.lit) {
    const soft = layout.litTone === 'softwhite';
    const bulbGlow = ctx.createRadialGradient(lampX, lampY, 0.5, lampX, lampY, 16);
    bulbGlow.addColorStop(0, soft ? 'rgba(255,250,236,0.85)' : 'rgba(255,236,190,0.85)');
    bulbGlow.addColorStop(0.4, soft ? 'rgba(255,238,206,0.34)' : 'rgba(255,214,158,0.36)');
    bulbGlow.addColorStop(1, 'rgba(255,206,150,0)');
    ctx.fillStyle = bulbGlow;
    ctx.fillRect(lampX - 16, lampY - 16, 32, 32);
    ctx.fillStyle = soft ? 'rgba(255,252,240,0.96)' : 'rgba(255,242,206,0.96)';
    ctx.beginPath();
    ctx.ellipse(lampX, lampY, 8, 3.2, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(46,28,12,0.5)';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.ellipse(lampX, lampY, 9, 4, 0, Math.PI * 0.08, Math.PI * 0.92);
    ctx.stroke();
  } else {
    ctx.fillStyle = 'rgba(0,0,0,0.3)';
    ctx.beginPath();
    ctx.ellipse(lampX, lampY, 9, 3.4, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // Foreground furniture silhouette on the floor line.
  const floorY = glass.y + glass.h;
  const furnLeft = layout.index % 3 !== 1;
  const furnX = furnLeft ? glass.x + glass.w * 0.06 : glass.x + glass.w * 0.52;
  const furnW = glass.w * 0.42;
  const furnH = glass.h * 0.17;
  ctx.fillStyle = 'rgba(0,0,0,0.3)';
  ctx.fillRect(furnX, floorY - furnH, furnW, furnH);
  ctx.fillStyle = 'rgba(0,0,0,0.24)';
  ctx.fillRect(furnX + furnW * 0.16, floorY - furnH * 1.6, furnW * 0.68, furnH * 0.55);
  // Small tabletop objects on the counter/sideboard for interior scale.
  const itemBaseY = floorY - furnH;
  ctx.fillStyle = 'rgba(0,0,0,0.3)';
  ctx.fillRect(furnX + furnW * 0.24, itemBaseY - furnH * 0.5, 3.2, furnH * 0.5);
  ctx.fillRect(furnX + furnW * 0.34, itemBaseY - furnH * 0.36, 4.6, furnH * 0.36);
  ctx.fillRect(furnX + furnW * 0.5, itemBaseY - furnH * 0.62, 2.4, furnH * 0.62);

  // Curtains: warm bays get warm-cream fold highlights with deeper brown
  // fold shadows (reads as lamp-lit drapes); cool bays keep neutral folds.
  const curtainFoldLight = isWarmBay ? 'rgba(255,240,214,0.26)' : 'rgba(255,255,255,0.2)';
  const curtainFoldDark = isWarmBay ? 'rgba(70,44,20,0.38)' : 'rgba(22,18,12,0.34)';
  for (const panel of curtainPanels(layout)) {
    ctx.save();
    panel.drawPath(ctx);
    ctx.clip();
    drawCurtainFolds(
      ctx,
      panel.bounds,
      { fill: layout.curtainColor, light: curtainFoldLight, dark: curtainFoldDark, alpha: 0.95 },
      panel.shift,
    );
    decorateCurtainPleats(ctx, panel.bounds, panel.shift, isWarmBay);
    ctx.restore();
  }
  if (layout.curtain === 'sheer') {
    // Sheer-draped panes: brighter ivory veils with clearly readable vertical
    // pleats so sheer bays stand apart from heavy curtains & deep interiors.
    drawCurtainFolds(
      ctx,
      glass,
      { fill: layout.curtainColor, light: 'rgba(255,255,255,0.2)', dark: 'rgba(24,22,18,0.18)', alpha: 0.4 },
      3,
    );
    decorateCurtainPleats(ctx, glass, 3, isWarmBay);
  }
  if (layout.curtain !== 'none' && layout.curtain !== 'sheer') {
    // Curtain rail shadow at the top.
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fillRect(glass.x, glass.y, glass.w, 2.5);
    if (layout.curtain === 'gathered') {
      ctx.fillStyle = 'rgba(40,30,18,0.5)';
      const tieY = glass.y + glass.h * 0.58;
      ctx.fillRect(glass.x, tieY - 1.5, glass.w * 0.13, 3);
      ctx.fillRect(glass.x + glass.w - glass.w * 0.13, tieY - 1.5, glass.w * 0.13, 3);
    }
  }

  // Blinds (drawn over curtains, clipped to glass).
  if (layout.blinds) drawBlindsMap(ctx, glass, layout.blinds);

  // Potted plant on the window sill (behind the glass).
  if (layout.plant !== 'none') {
    const baseX = layout.plant === 'left' ? glass.x + 28 : glass.x + glass.w - 28;
    const baseY = glass.y + glass.h;
    const potW = 22;
    const potH = 17;
    const potGrad = ctx.createLinearGradient(baseX - potW * 0.5, 0, baseX + potW * 0.5, 0);
    potGrad.addColorStop(0, '#3f281d');
    potGrad.addColorStop(0.45, '#6a4632');
    potGrad.addColorStop(1, '#3a241a');
    ctx.fillStyle = potGrad;
    ctx.beginPath();
    ctx.moveTo(baseX - potW * 0.5, baseY - potH);
    ctx.lineTo(baseX + potW * 0.5, baseY - potH);
    ctx.lineTo(baseX + potW * 0.35, baseY);
    ctx.lineTo(baseX - potW * 0.35, baseY);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.14)';
    ctx.fillRect(baseX - potW * 0.5, baseY - potH, potW, 2);
    const leafColors = ['#2c6337', '#3a7841', '#214a2a', '#46824a', '#2f6b3a'];
    for (let l = 0; l < 7; l++) {
      const angle = -Math.PI * 0.5 + (l - 3) * 0.3;
      const len = 14 + (l % 3) * 6;
      const lx = baseX + Math.cos(angle) * len * 0.7;
      const ly = baseY - potH - 3 + Math.sin(angle) * len * 0.8;
      ctx.save();
      ctx.translate(lx, ly);
      ctx.rotate(angle + Math.PI * 0.5);
      ctx.fillStyle = leafColors[l % leafColors.length] ?? '#2c6337';
      ctx.beginPath();
      ctx.ellipse(0, 0, 4.2, len * 0.44, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  // Extra lived-in micro-detail: walls clocks/calendars/shelves, laundry
  // lines, small sill herb pots and sill clutter.
  drawInteriorStoryDetails(ctx, layout, isWarmBay);

  // Reflected balcony: slab edge, handrail and balusters with sky
  // catch-lights; gives balcony-bay glass real reflected depth.
  if (layout.reflection === 'balcony') {
    const skyBand = ctx.createLinearGradient(0, glass.y, 0, glass.y + glass.h * 0.6);
    skyBand.addColorStop(0, 'rgba(196,216,232,0.2)');
    skyBand.addColorStop(0.6, 'rgba(186,208,226,0.07)');
    skyBand.addColorStop(1, 'rgba(186,208,226,0)');
    ctx.fillStyle = skyBand;
    ctx.fillRect(glass.x, glass.y, glass.w, glass.h * 0.6);

    const railY = glass.y + glass.h * 0.58;
    const slabTop = glass.y + glass.h * 0.82;
    const slabGrad = ctx.createLinearGradient(0, slabTop, 0, slabTop + glass.h * 0.18);
    slabGrad.addColorStop(0, 'rgba(34,40,46,0.32)');
    slabGrad.addColorStop(0.3, 'rgba(50,56,62,0.18)');
    slabGrad.addColorStop(1, 'rgba(50,56,62,0)');
    ctx.fillStyle = slabGrad;
    ctx.fillRect(glass.x, slabTop, glass.w, glass.h * 0.18);

    // Handrail: dark reflected body + bright sky catch-light along the top edge.
    ctx.fillStyle = 'rgba(28,34,40,0.36)';
    ctx.fillRect(glass.x, railY, glass.w, 3.2);
    ctx.fillStyle = 'rgba(212,228,240,0.22)';
    ctx.fillRect(glass.x, railY - 0.9, glass.w, 1.1);

    // Balusters with a thin sky-lit edge.
    const balH = glass.h * 0.24;
    for (let bx = glass.x + 9; bx < glass.x + glass.w - 4; bx += 17) {
      ctx.fillStyle = 'rgba(32,38,44,0.3)';
      ctx.fillRect(bx, railY + 3, 2.2, balH);
      ctx.fillStyle = 'rgba(214,228,240,0.17)';
      ctx.fillRect(bx, railY + 3, 0.9, balH);
    }
    // Soft shadow the railing drops onto the lower reflected glass.
    const railShadow = ctx.createLinearGradient(0, railY + 3 + balH, 0, railY + 14 + balH);
    railShadow.addColorStop(0, 'rgba(0,0,0,0.18)');
    railShadow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = railShadow;
    ctx.fillRect(glass.x, railY + 3 + balH, glass.w, 11);
  } else if (layout.reflection === 'sky') {
    // Reflected horizon band on the glass (soft bright sky above, dim skyline below).
    const horizonY = glass.y + glass.h * 0.4;
    const horizon = ctx.createLinearGradient(0, horizonY - 16, 0, horizonY + 20);
    horizon.addColorStop(0, 'rgba(200,220,236,0)');
    horizon.addColorStop(0.45, 'rgba(204,222,238,0.15)');
    horizon.addColorStop(0.58, 'rgba(188,208,226,0.06)');
    horizon.addColorStop(1, 'rgba(176,198,218,0)');
    ctx.fillStyle = horizon;
    ctx.fillRect(glass.x, horizonY - 16, glass.w, 36);
  }

  // Smooth glass reflection: a cool slate-blue upper-sky tint that blends
  // gently down into darker interior depth (no crisp stripes or hard-edged
  // polygons). Cool non-warm bays carry a stronger slate sheen so the pane
  // mix reads as warm-curtained / sheer-draped / deep-interior / cool-sky.
  const coolBoost = isWarmBay ? 1 : 1.3;
  const paneMix = 0.92 + (layout.index % 4) * 0.055;
  const sheenAlpha =
    (layout.reflection === 'sky' ? 0.23 : layout.reflection === 'balcony' ? 0.12 : 0.11) * coolBoost * paneMix;
  const depthGrad = ctx.createLinearGradient(0, glass.y, 0, glass.y + glass.h);
  depthGrad.addColorStop(0, `rgba(146,182,218,${sheenAlpha.toFixed(3)})`);
  depthGrad.addColorStop(0.34, `rgba(124,160,198,${(sheenAlpha * 0.44).toFixed(3)})`);
  depthGrad.addColorStop(0.62, 'rgba(100,130,162,0.01)');
  depthGrad.addColorStop(0.84, 'rgba(8,12,16,0.14)');
  depthGrad.addColorStop(1, 'rgba(6,9,12,0.3)');
  ctx.fillStyle = depthGrad;
  ctx.fillRect(glass.x, glass.y, glass.w, glass.h);

  // Two broad, very low-alpha diagonal sky bands whose gradient runs across
  // the band width so edges feather into the pane instead of reading as stripes.
  const softSkyBand = (
    cx: number,
    cy: number,
    bandW: number,
    bandLen: number,
    alpha: number,
    tint: string,
  ): void => {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(0.72);
    const g = ctx.createLinearGradient(-bandW * 0.5, 0, bandW * 0.5, 0);
    g.addColorStop(0, `rgba(${tint},0)`);
    g.addColorStop(0.22, `rgba(${tint},${(alpha * 0.3).toFixed(3)})`);
    g.addColorStop(0.45, `rgba(${tint},${(alpha * 0.78).toFixed(3)})`);
    g.addColorStop(0.55, `rgba(${tint},${(alpha * 0.78).toFixed(3)})`);
    g.addColorStop(0.78, `rgba(${tint},${(alpha * 0.3).toFixed(3)})`);
    g.addColorStop(1, `rgba(${tint},0)`);
    ctx.fillStyle = g;
    ctx.fillRect(-bandW * 0.5, -bandLen * 0.5, bandW, bandLen);
    ctx.restore();
  };
  const reflBoost =
    (layout.reflection === 'sky' ? 1.35 : layout.reflection === 'balcony' ? 1.12 : 1) * coolBoost;
  const reflDrift = ((layout.index % 5) - 2) * 0.035;
  softSkyBand(
    glass.x + glass.w * (0.36 + reflDrift * 0.5),
    glass.y + glass.h * (0.48 + reflDrift * 0.3),
    glass.w * (0.52 - reflDrift * 0.4),
    glass.h * 1.75,
    0.09 * reflBoost * paneMix,
    '168,198,228',
  );
  softSkyBand(
    glass.x + glass.w * (0.72 - reflDrift * 0.4),
    glass.y + glass.h * (0.55 + reflDrift * 0.5),
    glass.w * (0.42 + reflDrift * 0.5),
    glass.h * 1.6,
    0.058 * reflBoost * paneMix,
    '156,188,220',
  );

  // Architectural recess cues inside the glass opening so flat facade panes
  // read as genuinely recessed masonry openings:
  // 1) 2-step feathered top-lintel drop shadow (tight deep core under the
  //    head frame + a softer penumbra band falling onto the upper glass).
  const topLintelCore = ctx.createLinearGradient(0, glass.y, 0, glass.y + 4.5);
  topLintelCore.addColorStop(0, 'rgba(0,0,0,0.6)');
  topLintelCore.addColorStop(0.55, 'rgba(0,0,0,0.34)');
  topLintelCore.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = topLintelCore;
  ctx.fillRect(glass.x, glass.y, glass.w, 4.5);
  const topLintelPenumbra = ctx.createLinearGradient(0, glass.y + 3, 0, glass.y + 15);
  topLintelPenumbra.addColorStop(0, 'rgba(0,0,0,0.3)');
  topLintelPenumbra.addColorStop(0.45, 'rgba(0,0,0,0.13)');
  topLintelPenumbra.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = topLintelPenumbra;
  ctx.fillRect(glass.x, glass.y + 3, glass.w, 12);
  // 2) Darker side-jamb reveal strips (sun-away left jamb deeper than right).
  const leftJamb = ctx.createLinearGradient(glass.x, 0, glass.x + 9, 0);
  leftJamb.addColorStop(0, 'rgba(0,0,0,0.54)');
  leftJamb.addColorStop(0.45, 'rgba(0,0,0,0.22)');
  leftJamb.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = leftJamb;
  ctx.fillRect(glass.x, glass.y, 9, glass.h);
  const rightJamb = ctx.createLinearGradient(glass.x + glass.w, 0, glass.x + glass.w - 7, 0);
  rightJamb.addColorStop(0, 'rgba(0,0,0,0.4)');
  rightJamb.addColorStop(0.5, 'rgba(0,0,0,0.15)');
  rightJamb.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = rightJamb;
  ctx.fillRect(glass.x + glass.w - 7, glass.y, 7, glass.h);
  // 3) Crisp sunlit bottom-sill highlight line on the inner sill lip, with a
  //    soft bounce above it and a dark contact line beneath.
  const sillBounce = ctx.createLinearGradient(0, glass.y + glass.h - 10, 0, glass.y + glass.h);
  sillBounce.addColorStop(0, 'rgba(210,224,236,0)');
  sillBounce.addColorStop(0.72, 'rgba(222,232,240,0.1)');
  sillBounce.addColorStop(1, 'rgba(238,240,240,0.2)');
  ctx.fillStyle = sillBounce;
  ctx.fillRect(glass.x, glass.y + glass.h - 10, glass.w, 10);
  ctx.fillStyle = 'rgba(246,244,236,0.44)';
  ctx.fillRect(glass.x + 1.5, glass.y + glass.h - 2.2, glass.w - 3, 1.8);
  ctx.fillStyle = 'rgba(16,20,24,0.36)';
  ctx.fillRect(glass.x + 1.5, glass.y + glass.h - 0.4, glass.w - 3, 0.9);
  // Soft sky catch-light pooled in the upper-left glass corner.
  const cornerGlint = ctx.createRadialGradient(glass.x + 3, glass.y + 3, 1, glass.x + 3, glass.y + 3, 34);
  cornerGlint.addColorStop(0, 'rgba(224,239,251,0.2)');
  cornerGlint.addColorStop(0.5, 'rgba(210,230,246,0.07)');
  cornerGlint.addColorStop(1, 'rgba(210,230,246,0)');
  ctx.fillStyle = cornerGlint;
  ctx.fillRect(glass.x, glass.y, 40, 40);

  ctx.restore();
}

function drawWindowMap(ctx: Ctx2D, layout: BayLayout): void {
  const { outer, glass, sill, mullionX, mullionW, transomY } = layout.res;
  const frame = FRAME_PALETTE[layout.frameStyle];

  // Surrounding wall backdrop (with subtle plaster variation).
  ctx.fillStyle = layout.wallTone;
  ctx.fillRect(0, 0, WINDOW_BAY_CELL, WINDOW_BAY_CELL);
  const wallShade = ctx.createLinearGradient(0, 0, 0, WINDOW_BAY_CELL);
  wallShade.addColorStop(0, 'rgba(255,255,255,0.06)');
  wallShade.addColorStop(0.55, 'rgba(0,0,0,0)');
  wallShade.addColorStop(1, 'rgba(0,0,0,0.1)');
  ctx.fillStyle = wallShade;
  ctx.fillRect(0, 0, WINDOW_BAY_CELL, WINDOW_BAY_CELL);
  // Subtle plaster blotches so the surround reads as render, not flat fill.
  const rng = mulberry32((0x51f15e9b ^ Math.imul(layout.index + 1, 0x9e3779b1)) >>> 0);
  for (let i = 0; i < 12; i++) {
    const bx = rng() * WINDOW_BAY_CELL;
    const by = rng() * WINDOW_BAY_CELL;
    const br = 6 + rng() * 16;
    ctx.fillStyle = rng() > 0.5 ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.035)';
    ctx.beginPath();
    ctx.ellipse(bx, by, br, br * (0.5 + rng() * 0.6), 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // Rain-drip water shadow below the sill.
  const dripTop = sill.y + sill.h;
  const dripGrad = ctx.createLinearGradient(0, dripTop, 0, dripTop + 38);
  dripGrad.addColorStop(0, 'rgba(28,26,22,0.42)');
  dripGrad.addColorStop(0.3, 'rgba(34,32,27,0.22)');
  dripGrad.addColorStop(1, 'rgba(34,32,27,0)');
  ctx.fillStyle = dripGrad;
  ctx.fillRect(sill.x - 4, dripTop, sill.w + 8, 38);
  for (const streak of layout.rainStreaks) {
    const sg = ctx.createLinearGradient(0, dripTop, 0, dripTop + streak.len);
    sg.addColorStop(0, `rgba(30,28,23,${streak.alpha + 0.12})`);
    sg.addColorStop(0.5, `rgba(34,32,26,${streak.alpha * 0.6})`);
    sg.addColorStop(1, 'rgba(34,32,26,0)');
    ctx.fillStyle = sg;
    ctx.fillRect(streak.x, dripTop, streak.w, streak.len);
  }

  // Rendered lintel above the casing: shaded head reveal with a bevel catch-light.
  const lintelTop = outer.y - 9;
  const lintelGrad = ctx.createLinearGradient(0, lintelTop, 0, outer.y - 2);
  lintelGrad.addColorStop(0, 'rgba(255,255,255,0)');
  lintelGrad.addColorStop(0.35, 'rgba(255,248,232,0.16)');
  lintelGrad.addColorStop(0.7, 'rgba(0,0,0,0.1)');
  lintelGrad.addColorStop(1, 'rgba(0,0,0,0.3)');
  ctx.fillStyle = lintelGrad;
  ctx.fillRect(outer.x - 4, lintelTop, outer.w + 8, 7);
  ctx.fillStyle = 'rgba(255,250,235,0.2)';
  ctx.fillRect(outer.x - 3, outer.y - 4.4, outer.w + 6, 1.2);
  ctx.fillStyle = 'rgba(0,0,0,0.28)';
  ctx.fillRect(outer.x - 3, outer.y - 2.6, outer.w + 6, 2.2);

  // Recessed reveal shadow around the opening + lower lip catch-light.
  ctx.fillStyle = 'rgba(0,0,0,0.45)';
  roundRectPath(ctx, outer.x - 3, outer.y - 3, outer.w + 6, outer.h + 6, 3);
  ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.14)';
  ctx.fillRect(outer.x - 2, outer.y + outer.h + 2, outer.w + 2, 1.5);
  // Soft casing drop shadow falling to the right onto the wall.
  const casingShadow = ctx.createLinearGradient(outer.x + outer.w + 1, 0, outer.x + outer.w + 7, 0);
  casingShadow.addColorStop(0, 'rgba(0,0,0,0.2)');
  casingShadow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = casingShadow;
  ctx.fillRect(outer.x + outer.w + 1, outer.y - 1, 6, outer.h + 2);

  // Outer frame body.
  const frameGrad = ctx.createLinearGradient(outer.x, outer.y, outer.x + outer.w, outer.y + outer.h);
  frameGrad.addColorStop(0, frame.light);
  frameGrad.addColorStop(0.22, frame.base);
  frameGrad.addColorStop(0.78, frame.base);
  frameGrad.addColorStop(1, frame.dark);
  ctx.fillStyle = frameGrad;
  roundRectPath(ctx, outer.x, outer.y, outer.w, outer.h, 2);
  ctx.fill();

  // Glass interior.
  drawWindowInterior(ctx, layout);

  // Frame profile: recessed inner groove + stepped lip (aluminium / UPVC section).
  const inset = 4.5;
  ctx.strokeStyle = 'rgba(0,0,0,0.36)';
  ctx.lineWidth = 1.4;
  ctx.strokeRect(outer.x + inset, outer.y + inset, outer.w - inset * 2, outer.h - inset * 2);
  ctx.strokeStyle = 'rgba(255,255,255,0.22)';
  ctx.lineWidth = 1;
  ctx.strokeRect(outer.x + inset + 1.6, outer.y + inset + 1.6, outer.w - (inset + 1.6) * 2, outer.h - (inset + 1.6) * 2);

  // Mitre joints at the four frame corners.
  ctx.save();
  ctx.strokeStyle = frame.edge;
  ctx.lineWidth = 1.2;
  ctx.globalAlpha = 0.55;
  ctx.beginPath();
  ctx.moveTo(outer.x + 1.5, outer.y + 1.5);
  ctx.lineTo(glass.x, glass.y);
  ctx.moveTo(outer.x + outer.w - 1.5, outer.y + 1.5);
  ctx.lineTo(glass.x + glass.w, glass.y);
  ctx.moveTo(outer.x + outer.w - 1.5, outer.y + outer.h - 1.5);
  ctx.lineTo(glass.x + glass.w, glass.y + glass.h);
  ctx.moveTo(outer.x + 1.5, outer.y + outer.h - 1.5);
  ctx.lineTo(glass.x, glass.y + glass.h);
  ctx.stroke();
  ctx.restore();

  // Bevel highlights on the outer frame edges.
  ctx.strokeStyle = frame.light;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(outer.x + 2, outer.y + outer.h - 3);
  ctx.lineTo(outer.x + 2, outer.y + 2);
  ctx.lineTo(outer.x + outer.w - 3, outer.y + 2);
  ctx.stroke();
  ctx.strokeStyle = frame.edge;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(outer.x + outer.w - 2, outer.y + 3);
  ctx.lineTo(outer.x + outer.w - 2, outer.y + outer.h - 2);
  ctx.lineTo(outer.x + 3, outer.y + outer.h - 2);
  ctx.stroke();

  // Center mullion (double-pane divider) + optional transom.
  const mullionGrad = ctx.createLinearGradient(mullionX, 0, mullionX + mullionW, 0);
  mullionGrad.addColorStop(0, frame.dark);
  mullionGrad.addColorStop(0.3, frame.light);
  mullionGrad.addColorStop(0.55, frame.base);
  mullionGrad.addColorStop(0.85, frame.dark);
  mullionGrad.addColorStop(1, frame.edge);
  ctx.fillStyle = mullionGrad;
  ctx.fillRect(mullionX, glass.y, mullionW, glass.h);
  // Bevel: bright left arris + shaded right arris on the mullion section.
  ctx.fillStyle = 'rgba(255,255,255,0.22)';
  ctx.fillRect(mullionX + 0.8, glass.y, 1.4, glass.h);
  ctx.fillStyle = 'rgba(0,0,0,0.4)';
  ctx.fillRect(mullionX + mullionW - 1.8, glass.y, 1.8, glass.h);
  // Cast shadow beside the mullion (soft penumbra, deeper on the light side).
  const mShadowR = ctx.createLinearGradient(mullionX + mullionW, 0, mullionX + mullionW + 6, 0);
  mShadowR.addColorStop(0, 'rgba(0,0,0,0.42)');
  mShadowR.addColorStop(0.5, 'rgba(0,0,0,0.18)');
  mShadowR.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = mShadowR;
  ctx.fillRect(mullionX + mullionW, glass.y, 6, glass.h);
  const mShadowL = ctx.createLinearGradient(mullionX - 3, 0, mullionX, 0);
  mShadowL.addColorStop(0, 'rgba(0,0,0,0)');
  mShadowL.addColorStop(1, 'rgba(0,0,0,0.24)');
  ctx.fillStyle = mShadowL;
  ctx.fillRect(mullionX - 3, glass.y, 3, glass.h);

  if (transomY !== null) {
    const transomGrad = ctx.createLinearGradient(0, transomY, 0, transomY + 8);
    transomGrad.addColorStop(0, frame.light);
    transomGrad.addColorStop(0.22, frame.light);
    transomGrad.addColorStop(0.45, frame.base);
    transomGrad.addColorStop(0.8, frame.dark);
    transomGrad.addColorStop(1, frame.edge);
    ctx.fillStyle = transomGrad;
    ctx.fillRect(glass.x, transomY, glass.w, 8);
    ctx.fillStyle = 'rgba(255,255,255,0.22)';
    ctx.fillRect(glass.x, transomY + 0.6, glass.w, 1.1);
    const tShadow = ctx.createLinearGradient(0, transomY + 8, 0, transomY + 14);
    tShadow.addColorStop(0, 'rgba(0,0,0,0.38)');
    tShadow.addColorStop(0.5, 'rgba(0,0,0,0.16)');
    tShadow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = tShadow;
    ctx.fillRect(glass.x, transomY + 8, glass.w, 6);
  }

  // Inner frame gasket line (thin black reveal around glass) + glass catch-light.
  ctx.strokeStyle = 'rgba(10,12,13,0.9)';
  ctx.lineWidth = 1.6;
  ctx.strokeRect(glass.x - 0.8, glass.y - 0.8, glass.w + 1.6, glass.h + 1.6);
  ctx.strokeStyle = 'rgba(190,215,235,0.16)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(glass.x + 1, glass.y + glass.h - 1);
  ctx.lineTo(glass.x + 1, glass.y + 1);
  ctx.lineTo(glass.x + glass.w - 1, glass.y + 1);
  ctx.stroke();

  // Double-casement sash bars, drop shadows, silver handles and latch.
  drawCasementMap(ctx, layout);

  // Security grille (防盗窗) mounted outside the frame, over glass and frame.
  drawGrilleMap(ctx, layout);

  // Concrete sill ledge (weathered, not glaring white).
  const sillGrad = ctx.createLinearGradient(0, sill.y, 0, sill.y + sill.h);
  sillGrad.addColorStop(0, '#c3beb1');
  sillGrad.addColorStop(0.24, '#aea89b');
  sillGrad.addColorStop(0.78, '#8d887d');
  sillGrad.addColorStop(1, '#6f6b63');
  ctx.fillStyle = sillGrad;
  ctx.fillRect(sill.x, sill.y, sill.w, sill.h);
  ctx.fillStyle = 'rgba(255,255,255,0.42)';
  ctx.fillRect(sill.x, sill.y, sill.w, 1.5);
  ctx.fillStyle = 'rgba(0,0,0,0.48)';
  ctx.fillRect(sill.x, sill.y + sill.h - 1.5, sill.w, 1.5);
  // Grime at the sill ends.
  const endShade = ctx.createLinearGradient(sill.x, 0, sill.x + 10, 0);
  endShade.addColorStop(0, 'rgba(0,0,0,0.28)');
  endShade.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = endShade;
  ctx.fillRect(sill.x, sill.y, 10, sill.h);
  ctx.save();
  ctx.translate(sill.x + sill.w, 0);
  ctx.scale(-1, 1);
  ctx.fillStyle = endShade;
  ctx.fillRect(0, sill.y, 10, sill.h);
  ctx.restore();
  // Drip stains running down the sill face.
  for (const streak of layout.rainStreaks) {
    ctx.fillStyle = `rgba(40,36,30,${Math.min(0.4, streak.alpha + 0.12)})`;
    ctx.fillRect(streak.x, sill.y + 1, Math.min(streak.w, 4), sill.h - 2);
  }
  // Cast shadow the sill ledge drops onto the wall below.
  const underSill = ctx.createLinearGradient(0, sill.y + sill.h, 0, sill.y + sill.h + 8);
  underSill.addColorStop(0, 'rgba(0,0,0,0.26)');
  underSill.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = underSill;
  ctx.fillRect(sill.x, sill.y + sill.h, sill.w, 8);
}

function drawWindowRoughness(ctx: Ctx2D, layout: BayLayout): void {
  const { outer, glass, sill, mullionX, mullionW, transomY } = layout.res;

  // Wall surround: matte cement render (0.90) so masonry stays flat while the
  // glazing and metalwork carry the specular sheen.
  ctx.fillStyle = '#e6e6e6';
  ctx.fillRect(0, 0, WINDOW_BAY_CELL, WINDOW_BAY_CELL);

  // Frame: satin anodised aluminium (~0.43) vs. semi-gloss UPVC (~0.50).
  const R_FRAME = layout.frameStyle === 'alu' ? '#6e6e6e' : '#7d7d7d';
  ctx.fillStyle = R_FRAME;
  ctx.fillRect(outer.x, outer.y, outer.w, outer.h);

  // Glass: crisp low-roughness pane (0.05 at the sky-lit top edge drifting to
  // 0.10 at the bottom) so it catches sharp env/sun specular highlights.
  const glassRough = ctx.createLinearGradient(glass.x, glass.y, glass.x + glass.w * 0.4, glass.y + glass.h);
  glassRough.addColorStop(0, '#0d0d0d');
  glassRough.addColorStop(0.55, '#141414');
  glassRough.addColorStop(1, '#1a1a1a');
  ctx.fillStyle = glassRough;
  ctx.fillRect(glass.x, glass.y, glass.w, glass.h);

  // Roughness of objects seen *through* the glass (curtains / blinds / plants).
  const R_CURTAIN = '#b6b6b6'; // ~0.71 matte fabric
  const R_BLIND = '#9c9c9c'; // ~0.61 woven slats
  const R_PLANT = '#cdcdcd'; // ~0.80 foliage
  for (const panel of curtainPanels(layout)) {
    panel.drawPath(ctx);
    ctx.fillStyle = R_CURTAIN;
    ctx.fill();
  }
  if (layout.curtain === 'sheer') {
    ctx.fillStyle = '#404040'; // ~0.25 translucent sheer
    ctx.fillRect(glass.x, glass.y, glass.w, glass.h);
  }
  if (layout.blinds) {
    ctx.fillStyle = R_BLIND;
    ctx.fillRect(glass.x, glass.y, glass.w, glass.h * layout.blinds.coverage);
  }
  if (layout.plant !== 'none') {
    const px = layout.plant === 'left' ? glass.x + 8 : glass.x + glass.w - 46;
    ctx.fillStyle = R_PLANT;
    ctx.fillRect(px, glass.y + glass.h - 46, 40, 46);
  } else if (layout.index % 3 === 0) {
    // Small secondary sill herbs.
    const sideLeft = layout.index % 2 === 0;
    const px = sideLeft ? glass.x + 8 : glass.x + glass.w - 46;
    ctx.fillStyle = R_PLANT;
    ctx.fillRect(px, glass.y + glass.h - 34, 38, 34);
  }
  if (layout.index === 2 || layout.index === 8 || layout.index === 14) {
    // Hanging laundry cloth: matte fabric seen through the glass.
    ctx.fillStyle = R_CURTAIN;
    ctx.fillRect(glass.x + glass.w * 0.08, glass.y + glass.h * 0.19, glass.w * 0.84, 34);
  }

  // Frame bars over the glass: satin frame finish.
  ctx.fillStyle = R_FRAME;
  ctx.fillRect(mullionX, glass.y, mullionW, glass.h);
  if (transomY !== null) {
    ctx.fillRect(glass.x, transomY, glass.w, 8);
  }
  // Double-casement sash frames + glossy metal handles.
  drawCasementRoughness(ctx, layout);

  // Security grille bars: painted steel, semi-gloss (~0.35).
  const bars = grilleBars(layout);
  for (const bar of bars) {
    ctx.fillStyle = '#5a5a5a';
    ctx.fillRect(bar.x, bar.y, bar.w, bar.h);
  }

  // Sill: porous concrete, roughest (0.93).
  ctx.fillStyle = '#ececec';
  ctx.fillRect(sill.x, sill.y, sill.w, sill.h);
}

interface LitPalette {
  /** Vertical room glow stops (top -> floor). */
  low: string;
  base: string;
  floor: string;
  /** Layered ceiling glow wash: [bright under ceiling, transparent fade]. */
  ceilingWash: readonly [string, string];
  /** Lower-room shadow falloff: [transparent top, shaded floor]. */
  lowerShade: readonly [string, string];
  /** Room partition / wardrobe silhouette tone against the back wall. */
  partition: string;
  /** Ceiling-lamp halo: [core, inner, outer, transparent]. */
  halo: readonly [string, string, string, string];
  backWallTop: string;
  backWallBottom: string;
  bulb: string;
  curtainFill: string;
  curtainLight: string;
  curtainDark: string;
  spill: string;
  spillSoft: string;
  spillEdge: string;
}

/**
 * Dusk interior light tones for lit bays:
 *  - `amber`: classic tungsten incandescent (warm orange-yellow)
 *  - `warm`: dimmer older filament/bulb glow
 *  - `softwhite`: cool-white LED / fluorescent tube (county-town kitchens)
 */
const LIT_PALETTES: Readonly<Record<LitTone, LitPalette>> = {
  // Every emissive colour channel is capped at 236 so source-over compositing
  // can never exceed 240 anywhere in the dusk emissiveMap (0 px over-bright /
  // pure-white bloom clipping). Each tone uses a saturated warm interior lamp
  // colour (warm amber / cozy honey / soft warm cream / muted tungsten) with
  // bright warm mid-tones + wide halos so lit panes read lived-in and warm
  // rather than flat neon rectangles.
  amber: {
    // warm amber rgb(232,168,84) — strong R−B separation down to the floor
    low: '#e8a854',
    base: '#dc9042',
    floor: '#b06a28',
    ceilingWash: ['rgba(232,212,164,0.42)', 'rgba(232,200,140,0)'],
    lowerShade: ['rgba(38,20,8,0)', 'rgba(38,20,8,0.16)'],
    partition: 'rgba(66,38,14,0.30)',
    halo: ['rgba(232,228,208,0.98)', 'rgba(232,214,164,0.82)', 'rgba(232,190,124,0.42)', 'rgba(232,178,108,0)'],
    backWallTop: 'rgba(232,206,156,0.5)',
    backWallBottom: 'rgba(232,186,116,0.28)',
    bulb: 'rgba(232,232,218,0.98)',
    curtainFill: 'rgba(232,186,112,0.56)',
    curtainLight: 'rgba(232,224,188,0.36)',
    curtainDark: 'rgba(120,70,26,0.26)',
    spill: 'rgba(232,188,112,0.62)',
    spillSoft: 'rgba(232,180,104,0.28)',
    spillEdge: 'rgba(232,188,116,0.24)',
  },
  warm: {
    // cozy honey rgb(228,178,104)
    low: '#e4b268',
    base: '#da9a48',
    floor: '#aa6a2c',
    ceilingWash: ['rgba(232,214,170,0.42)', 'rgba(232,202,146,0)'],
    lowerShade: ['rgba(32,16,6,0)', 'rgba(32,16,6,0.18)'],
    partition: 'rgba(54,30,10,0.32)',
    halo: ['rgba(232,228,208,0.98)', 'rgba(232,214,166,0.82)', 'rgba(232,188,122,0.42)', 'rgba(232,176,106,0)'],
    backWallTop: 'rgba(232,210,160,0.48)',
    backWallBottom: 'rgba(232,180,112,0.26)',
    bulb: 'rgba(232,232,218,0.98)',
    curtainFill: 'rgba(232,190,120,0.56)',
    curtainLight: 'rgba(232,222,186,0.34)',
    curtainDark: 'rgba(112,66,26,0.26)',
    spill: 'rgba(232,184,108,0.6)',
    spillSoft: 'rgba(232,178,102,0.28)',
    spillEdge: 'rgba(232,184,112,0.24)',
  },
  softwhite: {
    // soft warm cream rgb(224,192,134)
    low: '#e0c086',
    base: '#d6a45a',
    floor: '#a87c3e',
    ceilingWash: ['rgba(232,226,200,0.44)', 'rgba(232,216,178,0)'],
    lowerShade: ['rgba(34,24,12,0)', 'rgba(34,24,12,0.16)'],
    partition: 'rgba(74,56,34,0.24)',
    halo: ['rgba(232,232,220,0.98)', 'rgba(232,224,196,0.82)', 'rgba(232,210,166,0.42)', 'rgba(232,204,158,0)'],
    backWallTop: 'rgba(232,216,180,0.5)',
    backWallBottom: 'rgba(232,198,148,0.26)',
    bulb: 'rgba(232,232,228,0.99)',
    curtainFill: 'rgba(232,206,154,0.54)',
    curtainLight: 'rgba(232,224,196,0.34)',
    curtainDark: 'rgba(122,96,58,0.24)',
    spill: 'rgba(232,200,150,0.6)',
    spillSoft: 'rgba(232,194,142,0.28)',
    spillEdge: 'rgba(232,196,146,0.24)',
  },
  tungsten: {
    // muted warm tungsten rgb(218,142,68)
    low: '#da8e44',
    base: '#cc7e32',
    floor: '#9c5a22',
    ceilingWash: ['rgba(232,206,156,0.42)', 'rgba(232,194,132,0)'],
    lowerShade: ['rgba(30,14,4,0)', 'rgba(30,14,4,0.18)'],
    partition: 'rgba(52,28,8,0.32)',
    halo: ['rgba(232,226,204,0.98)', 'rgba(232,206,152,0.82)', 'rgba(232,178,108,0.42)', 'rgba(232,166,94,0)'],
    backWallTop: 'rgba(232,206,154,0.48)',
    backWallBottom: 'rgba(232,168,98,0.26)',
    bulb: 'rgba(232,230,212,0.98)',
    curtainFill: 'rgba(232,176,100,0.56)',
    curtainLight: 'rgba(232,216,176,0.34)',
    curtainDark: 'rgba(104,58,18,0.26)',
    spill: 'rgba(232,176,100,0.6)',
    spillSoft: 'rgba(232,170,94,0.28)',
    spillEdge: 'rgba(232,178,104,0.24)',
  },
};

/** Secondary dim-warm dusk bays: rich warm amber chroma (R 220–232, G 162–188,
 * B 76–106) so these panes stay well above the dusk warm-window threshold
 * (R>=100, R-B>=30, G>=80 after ACES tonemapping) while still clearly dimmer
 * than the full lit-room bays. Every channel stays strictly <= 232. */
const DIM_PALETTES: readonly LitPalette[] = [
  {
    // warm amber
    low: '#e2b260',
    base: '#e0a656',
    floor: '#d8a452',
    ceilingWash: ['rgba(232,204,152,0.4)', 'rgba(232,194,132,0)'],
    lowerShade: ['rgba(38,20,8,0)', 'rgba(38,20,8,0.18)'],
    partition: 'rgba(66,36,12,0.28)',
    halo: ['rgba(232,224,204,0.96)', 'rgba(232,206,156,0.82)', 'rgba(232,184,118,0.4)', 'rgba(232,172,100,0)'],
    backWallTop: 'rgba(232,188,112,0.46)',
    backWallBottom: 'rgba(224,170,96,0.26)',
    bulb: 'rgba(232,228,214,0.98)',
    curtainFill: 'rgba(232,178,104,0.56)',
    curtainLight: 'rgba(232,212,178,0.34)',
    curtainDark: 'rgba(96,58,22,0.26)',
    spill: 'rgba(232,190,120,0.4)',
    spillSoft: 'rgba(232,184,112,0.18)',
    spillEdge: 'rgba(232,190,124,0.16)',
  },
  {
    // cozy honey-amber
    low: '#e0b264',
    base: '#dea85a',
    floor: '#d29e50',
    ceilingWash: ['rgba(232,204,154,0.4)', 'rgba(232,194,134,0)'],
    lowerShade: ['rgba(38,20,8,0)', 'rgba(38,20,8,0.18)'],
    partition: 'rgba(64,36,14,0.28)',
    halo: ['rgba(232,226,206,0.96)', 'rgba(232,208,160,0.82)', 'rgba(232,186,122,0.4)', 'rgba(232,174,104,0)'],
    backWallTop: 'rgba(232,190,118,0.44)',
    backWallBottom: 'rgba(224,172,98,0.24)',
    bulb: 'rgba(232,228,216,0.98)',
    curtainFill: 'rgba(232,182,110,0.56)',
    curtainLight: 'rgba(232,214,180,0.34)',
    curtainDark: 'rgba(98,60,24,0.26)',
    spill: 'rgba(232,192,124,0.4)',
    spillSoft: 'rgba(232,186,116,0.18)',
    spillEdge: 'rgba(232,192,128,0.16)',
  },
  {
    // soft amber
    low: '#deae60',
    base: '#dca456',
    floor: '#ce984c',
    ceilingWash: ['rgba(232,202,150,0.4)', 'rgba(232,192,130,0)'],
    lowerShade: ['rgba(38,20,8,0)', 'rgba(38,20,8,0.18)'],
    partition: 'rgba(62,34,12,0.28)',
    halo: ['rgba(232,224,202,0.96)', 'rgba(232,204,154,0.82)', 'rgba(232,182,114,0.4)', 'rgba(232,170,98,0)'],
    backWallTop: 'rgba(232,186,114,0.44)',
    backWallBottom: 'rgba(222,168,94,0.24)',
    bulb: 'rgba(232,228,214,0.98)',
    curtainFill: 'rgba(232,176,102,0.56)',
    curtainLight: 'rgba(232,212,176,0.34)',
    curtainDark: 'rgba(94,56,20,0.26)',
    spill: 'rgba(232,188,118,0.4)',
    spillSoft: 'rgba(232,182,110,0.18)',
    spillEdge: 'rgba(232,188,122,0.16)',
  },
];

function drawWindowEmissive(ctx: Ctx2D, layout: BayLayout): void {
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, WINDOW_BAY_CELL, WINDOW_BAY_CELL);
  const dimWarm = !layout.lit && DIM_WARM_BAY_INDICES.includes(layout.index);
  if (!layout.lit && !dimWarm) return;

  const { outer, glass, back, sill, mullionX, mullionW, transomY } = layout.res;
  const pal = layout.lit
    ? LIT_PALETTES[layout.litTone]
    : DIM_PALETTES[layout.index % DIM_PALETTES.length]!;
  // Lit panes sit slightly below peak so bloom never clips warm cores above
  // 245, while the broad frame halo below carries overall dusk warmth.
  const brightness = layout.lit ? layout.litIntensity * 0.87 : 0.92;

  ctx.save();
  roundRectPath(ctx, glass.x, glass.y, glass.w, glass.h, 2);
  ctx.clip();

  // 1. Base room glow, brighter near the ceiling and falling off to the floor.
  const baseGrad = ctx.createLinearGradient(0, glass.y, 0, glass.y + glass.h);
  baseGrad.addColorStop(0, pal.low);
  baseGrad.addColorStop(0.4, pal.base);
  baseGrad.addColorStop(1, pal.floor);
  ctx.fillStyle = baseGrad;
  ctx.fillRect(glass.x, glass.y, glass.w, glass.h);

  // 1b. Layered ceiling light wash: a second, softer glow pooled under the
  // ceiling that fades into the room, giving lit bays real top-to-bottom depth
  // instead of one flat emissive fill.
  const ceilingGrad = ctx.createLinearGradient(0, glass.y, 0, glass.y + glass.h * 0.46);
  ceilingGrad.addColorStop(0, pal.ceilingWash[0]);
  ceilingGrad.addColorStop(1, pal.ceilingWash[1]);
  ctx.fillStyle = ceilingGrad;
  ctx.fillRect(glass.x, glass.y, glass.w, glass.h * 0.46);

  // 2. Pseudo-perspective room depth planes.
  ctx.fillStyle = 'rgba(232,224,198,0.28)'; // ceiling catches the most light
  ctx.beginPath();
  ctx.moveTo(glass.x, glass.y);
  ctx.lineTo(glass.x + glass.w, glass.y);
  ctx.lineTo(back.x + back.w, back.y);
  ctx.lineTo(back.x, back.y);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = 'rgba(44,24,8,0.1)'; // side walls fall into shade
  ctx.beginPath();
  ctx.moveTo(glass.x, glass.y);
  ctx.lineTo(back.x, back.y);
  ctx.lineTo(back.x, back.y + back.h);
  ctx.lineTo(glass.x, glass.y + glass.h);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(glass.x + glass.w, glass.y);
  ctx.lineTo(back.x + back.w, back.y);
  ctx.lineTo(back.x + back.w, back.y + back.h);
  ctx.lineTo(glass.x + glass.w, glass.y + glass.h);
  ctx.closePath();
  ctx.fill();

  // Back wall softly lit.
  const backGrad = ctx.createLinearGradient(0, back.y, 0, back.y + back.h);
  backGrad.addColorStop(0, pal.backWallTop);
  backGrad.addColorStop(1, pal.backWallBottom);
  ctx.fillStyle = backGrad;
  ctx.fillRect(back.x, back.y, back.w, back.h);

  // Floor in shadow.
  ctx.fillStyle = 'rgba(26,14,6,0.16)';
  ctx.beginPath();
  ctx.moveTo(glass.x, glass.y + glass.h);
  ctx.lineTo(back.x, back.y + back.h);
  ctx.lineTo(back.x + back.w, back.y + back.h);
  ctx.lineTo(glass.x + glass.w, glass.y + glass.h);
  ctx.closePath();
  ctx.fill();

  // 2b. Subtle lower-room shadow falloff: the bottom third of the room drops
  // into warm shade, anchoring the lit panes against the bright ceiling.
  const lowerGrad = ctx.createLinearGradient(0, glass.y + glass.h * 0.52, 0, glass.y + glass.h);
  lowerGrad.addColorStop(0, pal.lowerShade[0]);
  lowerGrad.addColorStop(1, pal.lowerShade[1]);
  ctx.fillStyle = lowerGrad;
  ctx.fillRect(glass.x, glass.y + glass.h * 0.52, glass.w, glass.h * 0.48);

  // 3. Ceiling pendant lamp: hot core + wide halo.
  const lampX = glass.x + glass.w * (0.3 + ((layout.index * 37) % 10) * 0.04);
  const lampY = glass.y + glass.h * 0.22;
  const halo = ctx.createRadialGradient(lampX, lampY, 3, lampX, lampY, glass.h * 1.3);
  halo.addColorStop(0, pal.halo[0]);
  halo.addColorStop(0.32, pal.halo[1]);
  halo.addColorStop(0.66, pal.halo[2]);
  halo.addColorStop(1, pal.halo[3]);
  ctx.fillStyle = halo;
  ctx.fillRect(glass.x, glass.y, glass.w, glass.h);

  // Cord + glowing bulb fixture.
  ctx.strokeStyle = 'rgba(46,26,10,0.55)';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(lampX, glass.y);
  ctx.lineTo(lampX, lampY - 4);
  ctx.stroke();
  ctx.fillStyle = pal.bulb;
  ctx.beginPath();
  ctx.ellipse(lampX, lampY, 9, 3.6, 0, 0, Math.PI * 2);
  ctx.fill();

  // 4. Back-wall furnishings: doorway + cabinet / framed picture.
  ctx.fillStyle = 'rgba(30,15,6,0.28)';
  const doorW = back.w * 0.24;
  const doorX = layout.index % 2 === 0 ? back.x + back.w * 0.62 : back.x + back.w * 0.1;
  ctx.fillRect(doorX, back.y + back.h * 0.32, doorW, back.h * 0.68);
  ctx.fillStyle = 'rgba(38,20,8,0.2)';
  ctx.fillRect(back.x + back.w * 0.34, back.y + back.h * 0.16, back.w * 0.2, back.h * 0.24);

  // 4a. Subtle cool-teal TV / study-screen glow in two dim bedrooms so the dusk
  //     rooms read lived-in (warm lamp + cool screen accent) instead of uniform amber.
  if (dimWarm && (layout.index === 5 || layout.index === 13)) {
    const tvW = back.w * 0.3;
    const tvH = back.h * 0.2;
    const tvX = layout.index === 5 ? back.x + back.w * 0.6 : back.x + back.w * 0.08;
    const tvY = back.y + back.h * 0.34;
    const tvHalo = ctx.createRadialGradient(
      tvX + tvW * 0.5,
      tvY + tvH * 0.5,
      2,
      tvX + tvW * 0.5,
      tvY + tvH * 0.5,
      tvW * 1.3,
    );
    tvHalo.addColorStop(0, 'rgba(130,214,206,0.36)');
    tvHalo.addColorStop(0.55, 'rgba(96,182,178,0.16)');
    tvHalo.addColorStop(1, 'rgba(74,148,148,0)');
    ctx.fillStyle = tvHalo;
    ctx.fillRect(tvX - tvW * 0.8, tvY - tvH * 1.4, tvW * 2.6, tvH * 3.8);
    ctx.fillStyle = 'rgba(168,226,220,0.62)';
    ctx.fillRect(tvX, tvY, tvW, tvH);
    ctx.fillStyle = 'rgba(86,150,150,0.72)';
    ctx.fillRect(tvX + tvW * 0.14, tvY + tvH * 0.16, tvW * 0.3, tvH * 0.26);
    ctx.fillStyle = 'rgba(60,44,26,0.6)';
    ctx.fillRect(tvX, tvY + tvH, tvW, 2);
  }

  // 4b. Room partition / wardrobe silhouette: a narrow vertical divider set
  // into the back wall that splits the room into depth planes.
  const partitionX = back.x + back.w * (layout.index % 2 === 0 ? 0.14 : 0.7);
  const partitionW = Math.max(3, back.w * 0.1);
  const partitionTop = back.y - back.h * 0.05;
  const partitionH = back.h * 1.05;
  ctx.fillStyle = pal.partition;
  ctx.fillRect(partitionX, partitionTop, partitionW, partitionH);
  ctx.fillStyle = 'rgba(18,9,4,0.3)';
  ctx.fillRect(partitionX + partitionW, partitionTop, 1.5, partitionH);

  // 5. Foreground furniture silhouettes on the floor line.
  const floorY = glass.y + glass.h;
  const furnLeft = layout.index % 3 !== 1;
  const furnX = furnLeft ? glass.x + glass.w * 0.06 : glass.x + glass.w * 0.52;
  const furnW = glass.w * 0.42;
  const furnH = glass.h * 0.17;
  ctx.fillStyle = 'rgba(26,14,6,0.34)';
  ctx.fillRect(furnX, floorY - furnH, furnW, furnH);
  ctx.fillStyle = 'rgba(20,11,5,0.26)';
  ctx.fillRect(furnX + furnW * 0.16, floorY - furnH * 1.6, furnW * 0.68, furnH * 0.55);

  // 6. Curtains partially block the glow (translucent panels with folds).
  const curtainPal: CurtainPalette = {
    fill: pal.curtainFill,
    light: pal.curtainLight,
    dark: pal.curtainDark,
    alpha: 0.95,
  };
  for (const panel of curtainPanels(layout)) {
    ctx.save();
    panel.drawPath(ctx);
    ctx.clip();
    drawCurtainFolds(ctx, panel.bounds, curtainPal, panel.shift);
    ctx.restore();
  }
  if (layout.curtain === 'sheer') {
    drawCurtainFolds(
      ctx,
      glass,
      {
        fill: 'rgba(232,214,166,0.44)',
        light: 'rgba(232,226,204,0.2)',
        dark: 'rgba(160,118,72,0.16)',
        alpha: 1,
      },
      3,
    );
  }
  if (layout.curtain === 'gathered') {
    ctx.fillStyle = 'rgba(30,16,6,0.36)';
    const tieY = glass.y + glass.h * 0.58;
    ctx.fillRect(glass.x, tieY - 1.5, glass.w * 0.13, 3);
    ctx.fillRect(glass.x + glass.w - glass.w * 0.13, tieY - 1.5, glass.w * 0.13, 3);
  }

  // 7. Blinds: glowing slats with dark gaps, or a backlit roller shade.
  if (layout.blinds) drawBlindsEmissive(ctx, glass, layout.blinds);

  // 8. Plant silhouette against the lit room.
  if (layout.plant !== 'none') {
    const baseX = layout.plant === 'left' ? glass.x + 28 : glass.x + glass.w - 28;
    const baseY = glass.y + glass.h;
    ctx.fillStyle = 'rgba(34,18,7,0.46)';
    ctx.beginPath();
    ctx.moveTo(baseX - 11, baseY - 17);
    ctx.lineTo(baseX + 11, baseY - 17);
    ctx.lineTo(baseX + 8, baseY);
    ctx.lineTo(baseX - 8, baseY);
    ctx.closePath();
    ctx.fill();
    for (let l = 0; l < 6; l++) {
      const angle = -Math.PI * 0.5 + (l - 2.5) * 0.34;
      const lx = baseX + Math.cos(angle) * 15;
      const ly = baseY - 20 + Math.sin(angle) * 17;
      ctx.beginPath();
      ctx.ellipse(lx, ly, 4, 9, angle + Math.PI * 0.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 9. Security grille silhouettes across the glow.
  drawGrilleEmissive(ctx, layout);

  // 9b. Mullion & transom cast a soft shadow across the lit panes so the
  // frame reads as a physical bar in front of the glowing room.
  const mullionShadow = ctx.createLinearGradient(mullionX + mullionW, 0, mullionX + mullionW + 6, 0);
  mullionShadow.addColorStop(0, 'rgba(0,0,0,0.2)');
  mullionShadow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = mullionShadow;
  ctx.fillRect(mullionX + mullionW, glass.y, 6, glass.h);
  if (transomY !== null) {
    const transomShadow = ctx.createLinearGradient(0, transomY + 8, 0, transomY + 14);
    transomShadow.addColorStop(0, 'rgba(0,0,0,0.18)');
    transomShadow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = transomShadow;
    ctx.fillRect(glass.x, transomY + 8, glass.w, 6);
  }

  // 10. Frame reveal shadow at the edges of the opening.
  const topShadow = ctx.createLinearGradient(0, glass.y, 0, glass.y + 7);
  topShadow.addColorStop(0, 'rgba(0,0,0,0.26)');
  topShadow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = topShadow;
  ctx.fillRect(glass.x, glass.y, glass.w, 7);
  const leftShadow = ctx.createLinearGradient(glass.x, 0, glass.x + 5, 0);
  leftShadow.addColorStop(0, 'rgba(0,0,0,0.16)');
  leftShadow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = leftShadow;
  ctx.fillRect(glass.x, glass.y, 5, glass.h);

  // 11. Overall room brightness variation (realistic lit/dim/unlit distribution).
  if (brightness < 1) {
    ctx.fillStyle = `rgba(0,0,0,${(1 - brightness).toFixed(3)})`;
    ctx.fillRect(glass.x, glass.y, glass.w, glass.h);
  }

  ctx.restore();

  // Frame, mullions & transom occlude the light (emissive black): first clear
  // a crisp reveal ring around the glass so bloom never bleeds the lit panes
  // across the frame edge, then block out the mullion / transom / gasket.
  ctx.fillStyle = '#000000';
  ctx.fillRect(glass.x - 2, glass.y - 2, glass.w + 4, 2);
  ctx.fillRect(glass.x - 2, glass.y + glass.h, glass.w + 4, 2);
  ctx.fillRect(glass.x - 2, glass.y - 2, 2, glass.h + 4);
  ctx.fillRect(glass.x + glass.w, glass.y - 2, 2, glass.h + 4);
  ctx.fillRect(mullionX, glass.y, mullionW, glass.h);
  if (transomY !== null) {
    ctx.fillRect(glass.x, transomY, glass.w, 8);
  }
  // Inner gasket.
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 1.6;
  ctx.strokeRect(glass.x - 0.8, glass.y - 0.8, glass.w + 1.6, glass.h + 1.6);

  // Broad soft warm halo wrapping the frame & wall reveal so lit panes read as
  // warm glowing rectangles from across the avenue at dusk.
  {
    const haloOut = 30;
    const topHalo = ctx.createLinearGradient(0, glass.y, 0, outer.y - haloOut);
    topHalo.addColorStop(0, pal.spill);
    topHalo.addColorStop(0.45, pal.spillSoft);
    topHalo.addColorStop(1, 'rgba(232,188,112,0)');
    ctx.fillStyle = topHalo;
    ctx.fillRect(outer.x - haloOut, outer.y - haloOut, outer.w + haloOut * 2, glass.y - (outer.y - haloOut));
    const bottomEnd = sill.y + sill.h + haloOut;
    const bottomHalo = ctx.createLinearGradient(0, glass.y + glass.h, 0, bottomEnd);
    bottomHalo.addColorStop(0, pal.spill);
    bottomHalo.addColorStop(0.28, pal.spill);
    bottomHalo.addColorStop(0.55, pal.spillSoft);
    bottomHalo.addColorStop(1, 'rgba(232,188,112,0)');
    ctx.fillStyle = bottomHalo;
    ctx.fillRect(outer.x - haloOut, glass.y + glass.h, outer.w + haloOut * 2, bottomEnd - (glass.y + glass.h));
    const leftHalo = ctx.createLinearGradient(glass.x, 0, outer.x - haloOut, 0);
    leftHalo.addColorStop(0, pal.spill);
    leftHalo.addColorStop(0.45, pal.spillSoft);
    leftHalo.addColorStop(1, 'rgba(232,188,112,0)');
    ctx.fillStyle = leftHalo;
    ctx.fillRect(outer.x - haloOut, glass.y, glass.x - (outer.x - haloOut), glass.h);
    const rightHalo = ctx.createLinearGradient(glass.x + glass.w, 0, outer.x + outer.w + haloOut, 0);
    rightHalo.addColorStop(0, pal.spill);
    rightHalo.addColorStop(0.45, pal.spillSoft);
    rightHalo.addColorStop(1, 'rgba(232,188,112,0)');
    ctx.fillStyle = rightHalo;
    ctx.fillRect(glass.x + glass.w, glass.y, outer.x + outer.w + haloOut - (glass.x + glass.w), glass.h);
  }
}

/**
 * Build the 1024×1024 4×4 architectural window-bay atlas (`map`,
 * `roughnessMap`, `emissiveMap`).
 *
 * Pair the emissive map with `material.emissive = new THREE.Color('#ffffff')`
 * and drive `material.emissiveIntensity` from time-of-day: 0 in the afternoon,
 * ~0.9 at dusk/golden hour. Nothing is lit here — the caller owns intensity.
 */
export function createWindowTextureSet(renderer?: FacadeRendererInput): WindowTextureSet {
  const anisotropy = resolveAnisotropy(renderer);
  const mapSurface = createSurface(WINDOW_ATLAS_SIZE, WINDOW_ATLAS_SIZE);
  const roughSurface = createSurface(WINDOW_ATLAS_SIZE, WINDOW_ATLAS_SIZE);
  const emissiveSurface = createSurface(WINDOW_ATLAS_SIZE, WINDOW_ATLAS_SIZE);

  for (let i = 0; i < WINDOW_BAY_COUNT; i++) {
    const col = i % WINDOW_BAY_GRID;
    const row = Math.floor(i / WINDOW_BAY_GRID);
    const offsetX = col * WINDOW_BAY_CELL;
    const offsetY = row * WINDOW_BAY_CELL;
    const layout = bayLayout(i);

    // map
    mapSurface.ctx.save();
    mapSurface.ctx.translate(offsetX, offsetY);
    mapSurface.ctx.beginPath();
    mapSurface.ctx.rect(0, 0, WINDOW_BAY_CELL, WINDOW_BAY_CELL);
    mapSurface.ctx.clip();
    drawWindowMap(mapSurface.ctx, layout);
    mapSurface.ctx.restore();

    // roughness
    roughSurface.ctx.save();
    roughSurface.ctx.translate(offsetX, offsetY);
    roughSurface.ctx.beginPath();
    roughSurface.ctx.rect(0, 0, WINDOW_BAY_CELL, WINDOW_BAY_CELL);
    roughSurface.ctx.clip();
    drawWindowRoughness(roughSurface.ctx, layout);
    roughSurface.ctx.restore();

    // emissive
    emissiveSurface.ctx.save();
    emissiveSurface.ctx.translate(offsetX, offsetY);
    emissiveSurface.ctx.beginPath();
    emissiveSurface.ctx.rect(0, 0, WINDOW_BAY_CELL, WINDOW_BAY_CELL);
    emissiveSurface.ctx.clip();
    drawWindowEmissive(emissiveSurface.ctx, layout);
    emissiveSurface.ctx.restore();
  }

  const map = toCanvasTexture(mapSurface, 'facade-window-bays-map', DIFFUSE_COLOR_SPACE, anisotropy, false);
  const roughnessMap = toCanvasTexture(
    roughSurface,
    'facade-window-bays-roughness',
    DATA_COLOR_SPACE,
    anisotropy,
    false,
  );
  const emissiveMap = toCanvasTexture(
    emissiveSurface,
    'facade-window-bays-emissive',
    DIFFUSE_COLOR_SPACE,
    anisotropy,
    false,
  );

  return {
    map,
    roughnessMap,
    emissiveMap,
    size: WINDOW_ATLAS_SIZE,
    gridCols: WINDOW_BAY_GRID,
    gridRows: WINDOW_BAY_GRID,
    bayCount: WINDOW_BAY_COUNT,
    litBayIndices: WINDOW_LIT_BAY_INDICES,
    dispose: () => {
      map.dispose();
      roughnessMap.dispose();
      emissiveMap.dispose();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 2. Weathered wall textures (seamless 512² map + bumpMap ×3 kinds)          */
/* -------------------------------------------------------------------------- */

export const WEATHERED_WALL_SIZE = 512;
export const WEATHERED_WALL_KINDS = ['old_brick_plaster', 'ceramic_tile', 'modern_stucco'] as const;
export type WeatheredWallKind = (typeof WEATHERED_WALL_KINDS)[number];

export interface WallTextureSet {
  kind: WeatheredWallKind;
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  size: number;
  dispose: () => void;
}

export type WeatheredWallTextureSet = Record<WeatheredWallKind, WallTextureSet>;

function hashCell(x: number, y: number, seed: number): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

/** True on x86 / ARM targets (all browsers and Node builds we ship to). */
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

/** Pack a clamped 0..1 height value into a grey 32-bit RGBA word. */
function packGray(v: number): number {
  const g = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0;
  return LITTLE_ENDIAN
    ? ((0xff000000 | (g << 16) | (g << 8) | g) >>> 0)
    : (((g << 24) | (g << 16) | (g << 8) | 0xff) >>> 0);
}

/* -------------------------------------------------------------------------- */
/* Wall synthesis helpers: Canvas2D vector + tileable noise/grain stamps      */
/* -------------------------------------------------------------------------- */

interface WallStamp {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  size: number;
}

/**
 * Small seamless periodic value-noise stamp (96²) used as a repeating Canvas2D
 * pattern.  Cheap to build once and reused for every wall kind instead of
 * evaluating fBm per pixel over the full 512² albedo + bump maps.
 */
function buildTileableNoiseStamp(
  size: number,
  periodX: number,
  periodY: number,
  octaves: number,
  seed: number,
  contrast: number,
): WallStamp {
  const surface = createSurface(size, size, false);
  const img = surface.ctx.createImageData(size, size);
  const out = new Uint32Array(img.data.buffer, img.data.byteOffset, size * size);
  interface OctAxis {
    px: number;
    lattice: Float32Array;
    idx0: Int32Array;
    idx1: Int32Array;
    wt: Float32Array;
    idy0: Int32Array;
    idy1: Int32Array;
    wty: Float32Array;
  }
  const mkAxis = (period: number): { idx0: Int32Array; idx1: Int32Array; wt: Float32Array } => {
    const idx0 = new Int32Array(size);
    const idx1 = new Int32Array(size);
    const wt = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      const c = ((i + 0.5) * period) / size;
      const ic = Math.floor(c);
      const f = c - ic;
      const i0 = ic % period;
      idx0[i] = i0;
      idx1[i] = (i0 + 1) % period;
      wt[i] = f * f * (3 - 2 * f);
    }
    return { idx0, idx1, wt };
  };
  const octs: OctAxis[] = [];
  let px = periodX;
  let py = periodY;
  let s = seed;
  for (let o = 0; o < octaves; o++) {
    const lattice = new Float32Array(px * py);
    for (let yy = 0; yy < py; yy++) {
      for (let xx = 0; xx < px; xx++) lattice[yy * px + xx] = hashCell(xx, yy, s);
    }
    const ax = mkAxis(px);
    const ay = mkAxis(py);
    octs.push({
      px,
      lattice,
      idx0: ax.idx0,
      idx1: ax.idx1,
      wt: ax.wt,
      idy0: ay.idx0,
      idy1: ay.idx1,
      wty: ay.wt,
    });
    px *= 2;
    py *= 2;
    s = (Math.imul(s, 31) + 17) | 0;
  }
  let ampNorm = 0;
  for (let o = 0, amp = 1; o < octaves; o++, amp *= 0.5) ampNorm += amp;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let v = 0;
      let amp = 1;
      for (let o = 0; o < octaves; o++) {
        const a = octs[o]!;
        const x0 = a.idx0[x]!;
        const x1 = a.idx1[x]!;
        const wx = a.wt[x]!;
        const y0 = a.idy0[y]!;
        const y1 = a.idy1[y]!;
        const wy = a.wty[y]!;
        const l = a.lattice;
        const r0 = y0 * a.px;
        const r1 = y1 * a.px;
        const v00 = l[r0 + x0]!;
        const v01 = l[r0 + x1]!;
        const v10 = l[r1 + x0]!;
        const v11 = l[r1 + x1]!;
        const top = v00 + (v01 - v00) * wx;
        const bot = v10 + (v11 - v10) * wx;
        v += (top + (bot - top) * wy) * amp;
        amp *= 0.5;
      }
      const g = 0.5 + (v / ampNorm - 0.5) * contrast;
      out[y * size + x] = packGray(clamp01(g));
    }
  }
  surface.ctx.putImageData(img, 0, 0);
  return { canvas: surface.canvas, size };
}

interface WallStamps {
  mottle: WallStamp;
  grain: WallStamp;
  streak: WallStamp;
}

let wallStampsCache: WallStamps | null = null;

function getWallStamps(): WallStamps {
  if (!wallStampsCache) {
    wallStampsCache = {
      mottle: buildTileableNoiseStamp(96, 4, 4, 3, 0x51ab, 0.85),
      grain: buildTileableNoiseStamp(96, 32, 32, 2, 0x92cd, 1.0),
      streak: buildTileableNoiseStamp(96, 16, 2, 2, 0x77e1, 0.95),
    };
  }
  return wallStampsCache;
}

function paintStampPattern(
  ctx: Ctx2D,
  stamp: WallStamp,
  size: number,
  composite: GlobalCompositeOperation,
  alpha: number,
  scale = 1,
  offsetX = 0,
  offsetY = 0,
): void {
  const pattern = ctx.createPattern(stamp.canvas as unknown as CanvasImageSource, 'repeat');
  if (!pattern) return;
  if (
    (scale !== 1 || offsetX !== 0 || offsetY !== 0) &&
    typeof DOMMatrix !== 'undefined' &&
    typeof pattern.setTransform === 'function'
  ) {
    const m = new DOMMatrix();
    m.a = scale;
    m.d = scale;
    m.e = offsetX;
    m.f = offsetY;
    pattern.setTransform(m);
  }
  ctx.save();
  ctx.globalCompositeOperation = composite;
  ctx.globalAlpha = alpha;
  ctx.fillStyle = pattern;
  ctx.fillRect(0, 0, size, size);
  ctx.restore();
}

function rgbStr(r: number, g: number, b: number, a = 1): string {
  const cr = r <= 0 ? 0 : r >= 255 ? 255 : Math.round(r);
  const cg = g <= 0 ? 0 : g >= 255 ? 255 : Math.round(g);
  const cb = b <= 0 ? 0 : b >= 255 ? 255 : Math.round(b);
  return a < 1 ? `rgba(${cr},${cg},${cb},${a})` : `rgb(${cr},${cg},${cb})`;
}

/** Draw wrapped copies of a feature near the tile edges for seamless tiling. */
function forWrapped(
  size: number,
  x: number,
  y: number,
  rx: number,
  ry: number,
  fn: (dx: number, dy: number) => void,
): void {
  const xs: number[] = [0];
  if (x - rx < 0) xs.push(size);
  if (x + rx > size) xs.push(-size);
  const ys: number[] = [0];
  if (y - ry < 0) ys.push(size);
  if (y + ry > size) ys.push(-size);
  for (const dy of ys) for (const dx of xs) fn(dx, dy);
}

function hLineWrap(ctx: Ctx2D, size: number, y: number, thickness: number, style: string): void {
  const yy = ((y % size) + size) % size;
  ctx.fillStyle = style;
  const half = thickness * 0.5;
  if (yy - half < 0) {
    const topH = yy + half;
    ctx.fillRect(0, 0, size, topH);
    ctx.fillRect(0, size - (thickness - topH), size, thickness - topH);
  } else if (yy + half > size) {
    const botH = size - (yy - half);
    ctx.fillRect(0, yy - half, size, botH);
    ctx.fillRect(0, 0, size, thickness - botH);
  } else {
    ctx.fillRect(0, yy - half, size, thickness);
  }
}

function vLineWrap(ctx: Ctx2D, size: number, x: number, thickness: number, style: string): void {
  const xx = ((x % size) + size) % size;
  ctx.fillStyle = style;
  const half = thickness * 0.5;
  if (xx - half < 0) {
    const leftW = xx + half;
    ctx.fillRect(0, 0, leftW, size);
    ctx.fillRect(size - (thickness - leftW), 0, thickness - leftW, size);
  } else if (xx + half > size) {
    const rightW = size - (xx - half);
    ctx.fillRect(xx - half, 0, rightW, size);
    ctx.fillRect(0, 0, thickness - rightW, size);
  } else {
    ctx.fillRect(xx - half, 0, thickness, size);
  }
}

function vGradBandWrap(
  ctx: Ctx2D,
  size: number,
  yCenter: number,
  height: number,
  stops: readonly [number, string][],
): void {
  const baseTop = ((yCenter % size) + size) % size - height * 0.5;
  const tops = [baseTop];
  if (baseTop < 0) tops.push(baseTop + size);
  if (baseTop + height > size) tops.push(baseTop - size);
  for (const top of tops) {
    const g = ctx.createLinearGradient(0, top, 0, top + height);
    for (const [t, c] of stops) g.addColorStop(t, c);
    ctx.fillStyle = g;
    ctx.fillRect(0, top, size, height);
  }
}

function paintOldBrickPlaster(size: number, mapCtx: Ctx2D, bumpCtx: Ctx2D): void {
  const stamps = getWallStamps();
  const rng = mulberry32(0x0b1c2d3e);
  const brickRows = 16;
  const brickH = size / brickRows;
  const brickCols = 8;
  // Per-course tone variation (periodic over the brick courses).
  const courseToneTable = new Float32Array(brickRows);
  for (let r = 0; r < brickRows; r++) courseToneTable[r] = 0.955 + hashCell(r, 7, 163) * 0.09;

  // --- Brick masonry layer (running bond + header course bands) ---
  // Pale lime-grey cement mortar backing around muted dusty Shandong bricks.
  mapCtx.fillStyle = '#a8a191';
  mapCtx.fillRect(0, 0, size, size);
  bumpCtx.fillStyle = 'rgb(72,72,72)';
  bumpCtx.fillRect(0, 0, size, size);
  for (let r = 0; r < brickRows; r++) {
    const headerRow = r % 4 === 3;
    const cols = headerRow ? brickCols * 2 : brickCols;
    const w = size / cols;
    const offset = headerRow ? 0 : (r & 1) === 1 ? w * 0.5 : 0;
    const by = r * brickH;
    const courseTone = courseToneTable[r]!;
    for (let c = 0; c < cols; c++) {
      const bx = (((c * w + offset) % size) + size) % size;
      const h1 = hashCell(c, r, 131);
      const h2 = hashCell(c, r, 137);
      const brickTone = (0.86 + (h1 - 0.5) * 0.42) * courseTone;
      let br: number;
      let bg: number;
      let bb: number;
      // Muted, dustier 鲁西南 red-brown brick palette (clinker / buff /
      // deep red-brown / weathered red-brown) matching the Baidu 2021
      // streetview warm mid-tones (no saturated orange brick).
      if (h2 > 0.9) {
        br = 122;
        bg = 108;
        bb = 98;
      } else if (h2 > 0.8) {
        br = 156;
        bg = 124;
        bb = 98;
      } else if (h2 < 0.14) {
        br = 124;
        bg = 84;
        bb = 70;
      } else {
        br = 148;
        bg = 102;
        bb = 84;
      }
      const m = 1.9;
      const drawBrick = (x0: number): void => {
        mapCtx.fillStyle = rgbStr(br * brickTone, bg * brickTone, bb * brickTone);
        mapCtx.fillRect(x0 + m, by + m, w - m * 2, brickH - m * 2);
        mapCtx.fillStyle = 'rgba(255,236,214,0.15)';
        mapCtx.fillRect(x0 + m, by + m, w - m * 2, 1.2);
        mapCtx.fillRect(x0 + m, by + m, 1.2, brickH - m * 2);
        mapCtx.fillStyle = 'rgba(20,10,6,0.28)';
        mapCtx.fillRect(x0 + m, by + brickH - m - 1.4, w - m * 2, 1.4);
        mapCtx.fillRect(x0 + w - m - 1.2, by + m, 1.2, brickH - m * 2);
        const bh = Math.round(104 + h1 * 36);
        bumpCtx.fillStyle = rgbStr(bh, bh, bh);
        bumpCtx.fillRect(x0 + m, by + m, w - m * 2, brickH - m * 2);
        bumpCtx.fillStyle = 'rgba(255,255,255,0.24)';
        bumpCtx.fillRect(x0 + m, by + m, w - m * 2, 1.4);
        bumpCtx.fillRect(x0 + m, by + m, 1.4, brickH - m * 2);
        bumpCtx.fillStyle = 'rgba(0,0,0,0.34)';
        bumpCtx.fillRect(x0 + m, by + brickH - m - 1.6, w - m * 2, 1.6);
        bumpCtx.fillRect(x0 + w - m - 1.6, by + m, 1.6, brickH - m * 2);
      };
      drawBrick(bx);
      if (bx + w > size) drawBrick(bx - size);
    }
    if (headerRow) {
      // Slightly darker bedding shadow under each header course band.
      mapCtx.fillStyle = 'rgba(36,24,16,0.2)';
      mapCtx.fillRect(0, by + brickH - 2.6, size, 1.4);
    }
  }
  paintStampPattern(mapCtx, stamps.mottle, size, 'overlay', 0.3, 1.0, 0, 0);
  paintStampPattern(mapCtx, stamps.grain, size, 'overlay', 0.2, 1.0, 0, 0);
  paintStampPattern(bumpCtx, stamps.grain, size, 'overlay', 0.26, 1.0, 0, 0);

  // --- Aged cement plaster layer drawn on an offscreen canvas, then peeled ---
  const plasterMapSurf = createSurface(size, size, true);
  const pm = plasterMapSurf.ctx;
  const plasterBumpSurf = createSurface(size, size, true);
  const pb = plasterBumpSurf.ctx;
  // Weathered neutral grey cement plaster (slight warm lime cast, matching
  // the Baidu neutral wall average ~rgb(185,179,170)).
  const pGrad = pm.createLinearGradient(0, 0, 0, size);
  pGrad.addColorStop(0, 'rgb(186,183,174)');
  pGrad.addColorStop(0.5, 'rgb(177,174,165)');
  pGrad.addColorStop(1, 'rgb(167,164,155)');
  pm.fillStyle = pGrad;
  pm.fillRect(0, 0, size, size);
  // Subtle base damp / rising-damp staining painted before texture overlays.
  // Wrapped symmetrically across the tile seam so the repeat stays seamless.
  const baseDamp = pm.createLinearGradient(0, size * 0.78, 0, size);
  baseDamp.addColorStop(0, 'rgba(70,74,60,0)');
  baseDamp.addColorStop(0.6, 'rgba(72,76,62,0.11)');
  baseDamp.addColorStop(1, 'rgba(64,70,56,0.2)');
  pm.fillStyle = baseDamp;
  pm.fillRect(0, size * 0.78, size, size * 0.22);
  const baseDampTop = pm.createLinearGradient(0, 0, 0, size * 0.22);
  baseDampTop.addColorStop(0, 'rgba(64,70,56,0.2)');
  baseDampTop.addColorStop(0.4, 'rgba(72,76,62,0.1)');
  baseDampTop.addColorStop(1, 'rgba(70,74,60,0)');
  pm.fillStyle = baseDampTop;
  pm.fillRect(0, 0, size, size * 0.22);
  pb.fillStyle = 'rgb(190,190,190)';
  pb.fillRect(0, 0, size, size);

  // Plaster mottle, aggregate grain and vertical damp weather pattern.
  paintStampPattern(pm, stamps.mottle, size, 'overlay', 0.36, 2.0, 17, 9);
  paintStampPattern(pm, stamps.mottle, size, 'overlay', 0.16, 0.9, 41, 23);
  paintStampPattern(pm, stamps.grain, size, 'overlay', 0.14, 1.0, 0, 0);
  paintStampPattern(pm, stamps.streak, size, 'overlay', 0.16, 1.5, 7, 0);
  paintStampPattern(pb, stamps.mottle, size, 'overlay', 0.3, 2.0, 17, 9);
  paintStampPattern(pb, stamps.grain, size, 'overlay', 0.24, 1.0, 0, 0);

  // Soft vertical damp / algae columns (periodic across x so the tile wraps).
  for (let i = 0; i < 9; i++) {
    const w = 10 + rng() * 26;
    const x = w * 0.5 + ((i + 0.2 + rng() * 0.6) / 9) * (size - w);
    const green = i % 4 === 1;
    const g = pm.createLinearGradient(x - w * 0.5, 0, x + w * 0.5, 0);
    g.addColorStop(0, 'rgba(86,82,70,0)');
    g.addColorStop(0.5, green ? 'rgba(96,108,84,0.17)' : 'rgba(84,80,68,0.16)');
    g.addColorStop(1, 'rgba(86,82,70,0)');
    pm.fillStyle = g;
    pm.fillRect(x - w * 0.5, 0, w, size);
  }

  // Hairline cracks (drawn on plaster layer; erased inside peel holes).
  const cracks: [number, number][][] = [];
  for (let i = 0; i < 7; i++) {
    const pts: [number, number][] = [];
    let x = 34 + rng() * (size - 68);
    let y = 28 + rng() * (size - 56);
    pts.push([x, y]);
    const steps = 3 + Math.floor(rng() * 3);
    for (let k = 0; k < steps; k++) {
      x = Math.max(24, Math.min(size - 24, x + (rng() - 0.5) * 56));
      y = Math.max(24, Math.min(size - 24, y + 14 + rng() * 26));
      pts.push([x, y]);
    }
    cracks.push(pts);
  }
  const strokeCracks = (ctx: Ctx2D, color: string, width: number): void => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (const pts of cracks) {
      ctx.beginPath();
      ctx.moveTo(pts[0]![0], pts[0]![1]);
      for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k]![0], pts[k]![1]);
      ctx.stroke();
    }
    ctx.restore();
  };
  strokeCracks(pm, 'rgba(46,40,32,0.48)', 1.1);
  strokeCracks(pb, 'rgba(0,0,0,0.34)', 1.3);

  // Peeled plaster patches: organic elongated blobs with feathered shadow rim.
  interface PeelBlob {
    x: number;
    y: number;
    rx: number;
    ry: number;
    rot: number;
  }
  const blobSpecs: [number, number, number, number, number][] = [
    [92, 122, 76, 42, -0.2],
    [252, 88, 58, 38, 0.32],
    [430, 150, 54, 66, 0.12],
    [150, 298, 84, 44, 0.15],
    [362, 302, 62, 38, -0.3],
    [482, 388, 50, 56, 0.2],
    [92, 432, 58, 40, -0.12],
    [270, 440, 74, 42, 0.26],
    [420, 470, 48, 34, -0.16],
    [18, 226, 46, 28, 0.4],
    [512, 42, 42, 30, -0.36],
    [300, 214, 36, 24, 0.1],
    [42, 336, 34, 22, -0.28],
    [548, 250, 36, 26, 0.22],
  ];
  const blobs: PeelBlob[] = [];
  for (const [sx, sy, rx, ry, rot] of blobSpecs) {
    const x = sx + (rng() - 0.5) * 10;
    const y = sy + (rng() - 0.5) * 10;
    // Core ellipse + irregular torn lobes so peel patches read as ragged
    // fallen plaster instead of smooth ovals.
    blobs.push({ x, y, rx: rx * 0.78, ry: ry * 0.78, rot });
    for (let l = 0; l < 4; l++) {
      const ang = rng() * Math.PI * 2;
      const dist = 0.38 + rng() * 0.4;
      blobs.push({
        x: x + Math.cos(ang) * rx * dist * 0.72,
        y: y + Math.sin(ang) * ry * dist * 0.72,
        rx: rx * (0.34 + rng() * 0.3),
        ry: ry * (0.34 + rng() * 0.3),
        rot: (rng() - 0.5) * 1.3,
      });
    }
  }
  const fillBlob = (
    ctx: Ctx2D,
    blob: PeelBlob,
    stops: readonly [number, string][],
    composite: GlobalCompositeOperation,
  ): void => {
    const rmax = Math.max(blob.rx, blob.ry);
    forWrapped(size, blob.x, blob.y, rmax * 1.1, rmax * 1.1, (dx, dy) => {
      ctx.save();
      ctx.translate(blob.x + dx, blob.y + dy);
      ctx.rotate(blob.rot);
      ctx.scale(blob.rx, blob.ry);
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      for (const [t, col] of stops) g.addColorStop(t, col);
      ctx.globalCompositeOperation = composite;
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, 1.1, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    });
  };
  // Shadowed peel lip just outside the hole.
  const rimStops: readonly [number, string][] = [
    [0, 'rgba(48,40,30,0)'],
    [0.58, 'rgba(48,40,30,0)'],
    [0.76, 'rgba(46,38,28,0.34)'],
    [0.87, 'rgba(46,38,28,0.42)'],
    [0.92, 'rgba(46,38,28,0.14)'],
    [1, 'rgba(46,38,28,0)'],
  ];
  const rimBumpStops: readonly [number, string][] = [
    [0, 'rgba(0,0,0,0)'],
    [0.58, 'rgba(0,0,0,0)'],
    [0.78, 'rgba(0,0,0,0.36)'],
    [0.9, 'rgba(0,0,0,0.3)'],
    [1, 'rgba(0,0,0,0)'],
  ];
  const eraseStops: readonly [number, string][] = [
    [0, 'rgba(0,0,0,1)'],
    [0.66, 'rgba(0,0,0,1)'],
    [0.82, 'rgba(0,0,0,0.55)'],
    [1, 'rgba(0,0,0,0)'],
  ];
  for (const blob of blobs) {
    fillBlob(pm, blob, rimStops, 'source-over');
    fillBlob(pb, blob, rimBumpStops, 'source-over');
  }
  for (const blob of blobs) {
    fillBlob(pm, blob, eraseStops, 'destination-out');
    fillBlob(pb, blob, eraseStops, 'destination-out');
  }
  mapCtx.drawImage(plasterMapSurf.canvas as unknown as CanvasImageSource, 0, 0);
  bumpCtx.drawImage(plasterBumpSurf.canvas as unknown as CanvasImageSource, 0, 0);
  paintStampPattern(mapCtx, stamps.grain, size, 'overlay', 0.1, 1.0, 0, 0);
}

function paintCeramicTile(size: number, mapCtx: Ctx2D, bumpCtx: Ctx2D): void {
  const stamps = getWallStamps();
  const rng = mulberry32(0x2c3d4e5f);
  // 1990s–2000s 白条瓷砖墙: narrow horizontal strip tiles (~128 x 32 px ≈
  // 240 x 60 mm rhythm) laid in a staggered running bond (4 strips x 16 rows).
  const cols = 4;
  const rows = 16;
  const tw = size / cols;
  const th = size / rows;
  const groutW = 2.0;

  // Dark-grey cement grout base.
  mapCtx.fillStyle = '#6b675f';
  mapCtx.fillRect(0, 0, size, size);
  bumpCtx.fillStyle = 'rgb(72,72,72)';
  bumpCtx.fillRect(0, 0, size, size);
  paintStampPattern(mapCtx, stamps.grain, size, 'overlay', 0.18, 1.0, 0, 0);
  paintStampPattern(bumpCtx, stamps.grain, size, 'overlay', 0.18, 1.0, 0, 0);

  // Crisp staggered strip tiles with glaze gradient + pillow bevel per tile.
  for (let row = 0; row < rows; row++) {
    const offset = (row & 1) === 1 ? tw * 0.5 : 0;
    const y = row * th;
    for (let k = 0; k < cols; k++) {
      const rawX = k * tw + offset;
      const x = rawX - (rawX >= size ? size : 0);
      const col = Math.round(rawX / tw);
      const h = hashCell(col, row, 211);
      const hv = hashCell(col, row, 223);
      const zoneWarm =
        0.5 + 0.5 * Math.sin((col / cols) * Math.PI * 2 + row * 0.55 + 0.6);
      const warm = smoothstep(0.45, 0.8, zoneWarm) * 0.22;
      // Neutral sunlit off-white / warm-ivory strip palette: mostly off-white
      // and ivory with occasional muted taupe strips and rare brick-rose accent
      // strips (no sterile blue-white or harsh yellow cast).
      let tr: number;
      let tg: number;
      let tb: number;
      const accent = hashCell(Math.floor(rawX / tw), row, 227);
      if (accent > 0.95) {
        tr = 172;
        tg = 134;
        tb = 112;
      } else if (h > 0.82) {
        tr = 186;
        tg = 172;
        tb = 150;
      } else if (h > 0.55) {
        tr = 202;
        tg = 195;
        tb = 180;
      } else {
        tr = 210;
        tg = 206;
        tb = 196;
      }
      tr = lerp(tr, 204, warm);
      tg = lerp(tg, 189, warm);
      tb = lerp(tb, 166, warm);
      const varTone = 0.95 + (hv - 0.5) * 0.11;
      const ix = x + groutW * 0.5;
      const iy = y + groutW * 0.5;
      const iw = tw - groutW;
      const ih = th - groutW;
      const xs = [ix];
      if (ix + iw > size) xs.push(ix - size);
      if (ix < 0) xs.push(ix + size);
      for (const tx of xs) {
        const g = mapCtx.createLinearGradient(0, iy, 0, iy + ih);
        g.addColorStop(0, rgbStr(tr * varTone * 1.06, tg * varTone * 1.06, tb * varTone * 1.06));
        g.addColorStop(0.2, rgbStr(tr * varTone * 1.02, tg * varTone * 1.02, tb * varTone * 1.02));
        g.addColorStop(0.62, rgbStr(tr * varTone * 0.98, tg * varTone * 0.98, tb * varTone * 0.98));
        g.addColorStop(1, rgbStr(tr * varTone * 0.88, tg * varTone * 0.88, tb * varTone * 0.88));
        mapCtx.fillStyle = g;
        mapCtx.fillRect(tx, iy, iw, ih);

        // Pillow bevel: crisp lit top/left edges + shaded bottom/right edges.
        mapCtx.fillStyle = 'rgba(255,255,250,0.3)';
        mapCtx.fillRect(tx, iy, iw, 1.2);
        mapCtx.fillRect(tx, iy, 1.0, ih);
        mapCtx.fillStyle = 'rgba(24,20,16,0.24)';
        mapCtx.fillRect(tx, iy + ih - 1.3, iw, 1.3);
        mapCtx.fillRect(tx + iw - 1.1, iy, 1.1, ih);
        mapCtx.fillStyle = 'rgba(255,255,255,0.13)';
        mapCtx.fillRect(tx + 2, iy + 2.4, iw - 4, 0.9);

        // Matching bump tile face + bevel edges.
        const bh = 178 + Math.round(hv * 32);
        bumpCtx.fillStyle = rgbStr(bh, bh, bh);
        bumpCtx.fillRect(tx, iy, iw, ih);
        bumpCtx.fillStyle = 'rgba(255,255,255,0.45)';
        bumpCtx.fillRect(tx, iy, iw, 1.3);
        bumpCtx.fillRect(tx, iy, 1.3, ih);
        bumpCtx.fillStyle = 'rgba(0,0,0,0.4)';
        bumpCtx.fillRect(tx, iy + ih - 1.5, iw, 1.5);
        bumpCtx.fillRect(tx + iw - 1.5, iy, 1.5, ih);
      }

      // Hairline glaze crack on a few weathered strips.
      if (hashCell(col, row, 229) > 0.93) {
        const cxT = 0.22 + hashCell(col, row, 231) * 0.56;
        const cwT = 0.014 + hashCell(col, row, 233) * 0.01;
        const cx = ix + iw * cxT;
        const x0 = ix + iw * 0.12;
        const x1 = ix + iw * (0.6 + hashCell(col, row, 235) * 0.26);
        const pts = 4;
        for (const target of [mapCtx, bumpCtx]) {
          target.save();
          target.strokeStyle = target === mapCtx ? 'rgba(42,36,30,0.4)' : 'rgba(0,0,0,0.34)';
          target.lineWidth = 1.0;
          target.beginPath();
          target.moveTo(x0, cx);
          for (let seg = 1; seg <= pts; seg++) {
            const px = x0 + ((x1 - x0) * seg) / pts;
            const py = cx + (seg % 2 === 0 ? 1 : -1) * ih * cwT * 1.4 + (hashCell(col * 7 + seg, row, 239) - 0.5) * 1.6;
            target.lineTo(px, py);
          }
          target.stroke();
          target.restore();
        }
      }
    }
  }

  // Grime wash under every horizontal strip joint + gentle rain run-off streaks.
  for (let row = 0; row < rows; row++) {
    const jointY = row * th;
    const wash = mapCtx.createLinearGradient(0, jointY + 0.6, 0, jointY + 7.5);
    wash.addColorStop(0, 'rgba(54,50,44,0.18)');
    wash.addColorStop(0.45, 'rgba(58,54,48,0.08)');
    wash.addColorStop(1, 'rgba(58,54,48,0)');
    mapCtx.fillStyle = wash;
    mapCtx.fillRect(0, jointY + 0.6, size, 8);
    // A couple of drip streaks per joint following the vertical grout/corners.
    for (let i = 0; i < 3; i++) {
      const x = rng() * (size - 8) + 2;
      const w = 1.2 + rng() * 2.6;
      const len = 12 + rng() * 44;
      const top = jointY + 1.2;
      const a = 0.12 + rng() * 0.16;
      const g = mapCtx.createLinearGradient(0, top, 0, top + len);
      g.addColorStop(0, `rgba(52,48,42,${a.toFixed(3)})`);
      g.addColorStop(0.5, `rgba(56,52,46,${(a * 0.5).toFixed(3)})`);
      g.addColorStop(1, 'rgba(56,52,46,0)');
      mapCtx.fillStyle = g;
      mapCtx.fillRect(x, top, w, len);
    }
  }
  // Algae / moss creeping along vertical grout near the base of some strips.
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      if (hashCell(col, row, 241) < 0.72) continue;
      const x = col * tw + (row & 1 ? tw * 0.5 : 0);
      const bottom = (row + 1) * th;
      const g = mapCtx.createLinearGradient(0, bottom - 10, 0, bottom);
      g.addColorStop(0, 'rgba(74,86,64,0)');
      g.addColorStop(0.7, 'rgba(74,86,64,0.18)');
      g.addColorStop(1, 'rgba(74,86,64,0.26)');
      mapCtx.fillStyle = g;
      mapCtx.fillRect(x - 1.4, bottom - 10, groutW + 2.8, 10);
    }
  }

  // Low-frequency glaze variation + fine ceramic grain across the wall.
  paintStampPattern(mapCtx, stamps.mottle, size, 'overlay', 0.12, 1.7, 5, 9);
  paintStampPattern(mapCtx, stamps.grain, size, 'overlay', 0.08, 1.0, 0, 0);
  paintStampPattern(mapCtx, stamps.streak, size, 'overlay', 0.1, 1.0, 3, 0);
}

function paintModernStucco(size: number, mapCtx: Ctx2D, bumpCtx: Ctx2D): void {
  const stamps = getWallStamps();
  const rng = mulberry32(0x4d5e6f70);
  const panels = 4;
  const pw = size / panels;

  // Base warm stone-grain render (浅米黄 light-beige real-stone paint).
  mapCtx.fillStyle = 'rgb(198,186,163)';
  mapCtx.fillRect(0, 0, size, size);
  bumpCtx.fillStyle = 'rgb(168,168,168)';
  bumpCtx.fillRect(0, 0, size, size);

  // 2000s–2020s real-stone paint palette sampled from the Baidu 2021-07
  // streetview atlases: 浅米黄 (light beige), 浅咖 (light coffee) and muted
  // 棕红 (brown-red) feature panels, arranged as subtle story banding.
  const stuccoPalettes: readonly [number, number, number][] = [
    [198, 186, 163], // 浅米黄 light beige
    [174, 158, 135], // 浅咖 light coffee
    [158, 128, 106], // 棕红 muted brown-red
  ];
  for (let r = 0; r < panels; r++) {
    for (let c = 0; c < panels; c++) {
      const hPal = hashCell(c, r, 353);
      const hAccent = hashCell(c, r, 359);
      let palIdx = 0;
      if (hAccent > 0.9) palIdx = 2;
      else if ((r & 1) === 1 ? hPal > 0.42 : hPal > 0.72) palIdx = 1;
      const base = stuccoPalettes[palIdx]!;
      const tone = 0.95 + hashCell(c, r, 341) * 0.1;
      const warm = hashCell(c, r, 347) - 0.5;
      mapCtx.fillStyle = rgbStr(
        (base[0] + warm * 8) * tone,
        (base[1] + warm * 4) * tone,
        (base[2] - warm * 6) * tone,
      );
      mapCtx.fillRect(c * pw, r * pw, pw, pw);
      const bh = Math.round(166 + (hashCell(c, r, 341) - 0.5) * 10);
      bumpCtx.fillStyle = rgbStr(bh, bh, bh);
      bumpCtx.fillRect(c * pw, r * pw, pw, pw);
    }
  }

  // Trowel mottling, mineral aggregate grain and column damp weathering.
  paintStampPattern(mapCtx, stamps.mottle, size, 'overlay', 0.34, 4.0, 0, 0);
  paintStampPattern(mapCtx, stamps.mottle, size, 'overlay', 0.16, 1.9, 31, 17);
  paintStampPattern(mapCtx, stamps.grain, size, 'overlay', 0.24, 1.0, 0, 0);
  paintStampPattern(mapCtx, stamps.grain, size, 'overlay', 0.14, 0.7, 13, 29);
  paintStampPattern(mapCtx, stamps.streak, size, 'overlay', 0.14, 1.5, 3, 0);
  paintStampPattern(bumpCtx, stamps.mottle, size, 'overlay', 0.24, 4.0, 0, 0);
  paintStampPattern(bumpCtx, stamps.grain, size, 'overlay', 0.22, 1.0, 0, 0);

  // Mineral flecks: light quartz chips + dark basalt specks scattered across panels.
  for (let i = 0; i < 950; i++) {
    const x = 1 + rng() * (size - 3);
    const y = 1 + rng() * (size - 3);
    const light = rng() > 0.46;
    const sz = rng() > 0.72 ? 2 : 1.2;
    mapCtx.fillStyle = light
      ? `rgba(232,224,204,${(0.28 + rng() * 0.34).toFixed(2)})`
      : `rgba(68,60,48,${(0.24 + rng() * 0.3).toFixed(2)})`;
    mapCtx.fillRect(x, y, sz, sz);
    bumpCtx.fillStyle = light ? 'rgba(255,255,255,0.36)' : 'rgba(0,0,0,0.3)';
    bumpCtx.fillRect(x, y, sz, sz);
  }

  // Damp column streaks (full-height, subtle) + rain drips from horizontal joints.
  for (let i = 0; i < 8; i++) {
    const x = rng() * size;
    const w = 8 + rng() * 18;
    const g = mapCtx.createLinearGradient(x - w * 0.5, 0, x + w * 0.5, 0);
    g.addColorStop(0, 'rgba(96,88,72,0)');
    g.addColorStop(0.5, 'rgba(96,88,72,0.14)');
    g.addColorStop(1, 'rgba(96,88,72,0)');
    mapCtx.fillStyle = g;
    mapCtx.fillRect(x - w * 0.5, 0, w, size);
  }
  for (let r = 0; r < panels; r++) {
    const jointY = r * pw;
    for (let i = 0; i < 9; i++) {
      const x = rng() * (size - 10) + 2;
      const w = 1.6 + rng() * 4.2;
      const len = 16 + rng() * 76;
      const a = 0.14 + rng() * 0.18;
      const top = jointY + 3;
      const g = mapCtx.createLinearGradient(0, top, 0, top + len);
      g.addColorStop(0, `rgba(70,62,48,${a.toFixed(3)})`);
      g.addColorStop(0.5, `rgba(74,66,52,${(a * 0.55).toFixed(3)})`);
      g.addColorStop(1, 'rgba(74,66,52,0)');
      mapCtx.fillStyle = g;
      mapCtx.fillRect(x, top, w, len);
    }
  }
  paintStampPattern(mapCtx, stamps.grain, size, 'overlay', 0.08, 1.0, 0, 0);

  // Horizontal floor stringcourses at each panel joint + ashlar reveal grooves.
  for (let r = 0; r < panels; r++) {
    const y0 = r * pw;
    // Projecting stone stringcourse band: lit top bevel, shaded underside.
    vGradBandWrap(mapCtx, size, y0, 13, [
      [0, 'rgba(255,248,230,0)'],
      [0.18, 'rgba(255,248,230,0.16)'],
      [0.42, 'rgba(255,248,230,0.06)'],
      [0.5, 'rgba(24,20,12,0.24)'],
      [0.58, 'rgba(24,20,12,0.3)'],
      [0.82, 'rgba(24,20,12,0.08)'],
      [1, 'rgba(24,20,12,0)'],
    ]);
    vGradBandWrap(bumpCtx, size, y0, 11, [
      [0, 'rgba(255,255,255,0)'],
      [0.22, 'rgba(255,255,255,0.42)'],
      [0.44, 'rgba(255,255,255,0.18)'],
      [0.52, 'rgba(0,0,0,0.52)'],
      [0.72, 'rgba(0,0,0,0.2)'],
      [1, 'rgba(0,0,0,0)'],
    ]);
    // Crisp groove seam at the exact panel joint + light lip just above/below.
    hLineWrap(mapCtx, size, y0, 2.2, 'rgba(56,48,36,0.58)');
    hLineWrap(mapCtx, size, y0 - 2.6, 1.2, 'rgba(255,246,228,0.28)');
    hLineWrap(mapCtx, size, y0 + 2.4, 1.2, 'rgba(255,246,228,0.14)');
    hLineWrap(bumpCtx, size, y0, 2.4, 'rgba(0,0,0,0.6)');
    hLineWrap(bumpCtx, size, y0 - 2.6, 1.4, 'rgba(255,255,255,0.42)');
    hLineWrap(bumpCtx, size, y0 + 2.4, 1.4, 'rgba(255,255,255,0.26)');
    // Clean horizontal ashlar reveal groove at mid-panel.
    const yMid = y0 + pw * 0.5;
    hLineWrap(mapCtx, size, yMid, 1.4, 'rgba(64,56,44,0.36)');
    hLineWrap(mapCtx, size, yMid + 1.5, 1.0, 'rgba(255,248,232,0.18)');
    hLineWrap(bumpCtx, size, yMid, 1.6, 'rgba(0,0,0,0.42)');
    hLineWrap(bumpCtx, size, yMid + 1.6, 1.2, 'rgba(255,255,255,0.32)');
  }
  // Vertical panel seams aligned with the 128 px panel columns.
  for (let c = 0; c < panels; c++) {
    const x0 = c * pw;
    vLineWrap(mapCtx, size, x0, 1.5, 'rgba(58,50,38,0.42)');
    vLineWrap(mapCtx, size, x0 + 1.8, 1.0, 'rgba(255,248,232,0.16)');
    vLineWrap(bumpCtx, size, x0, 1.8, 'rgba(0,0,0,0.45)');
    vLineWrap(bumpCtx, size, x0 + 1.8, 1.2, 'rgba(255,255,255,0.34)');
  }

  // Recessed louvered AC bay (百叶空调位) + small recessed window cue.
  const drawLouverBay = (x: number, y: number, w: number, h: number, slats: number): void => {
    // Cast shadow on the wall below/right of the recessed bezel.
    mapCtx.fillStyle = 'rgba(22,18,12,0.3)';
    mapCtx.fillRect(x + 2.5, y + 3.2, w, h);
    // Stone bezel frame: lit top/left, shaded bottom/right.
    mapCtx.fillStyle = 'rgb(206,196,176)';
    mapCtx.fillRect(x - 2.5, y - 2.5, w + 5, h + 5);
    mapCtx.fillStyle = 'rgba(255,248,232,0.34)';
    mapCtx.fillRect(x - 2.5, y - 2.5, w + 5, 1.4);
    mapCtx.fillRect(x - 2.5, y - 2.5, 1.4, h + 5);
    mapCtx.fillStyle = 'rgba(40,32,22,0.34)';
    mapCtx.fillRect(x - 2.5, y + h + 1.2, w + 5, 1.4);
    mapCtx.fillRect(x + w + 1.2, y - 2.5, 1.4, h + 5);
    // Recessed dark cavity.
    const cav = mapCtx.createLinearGradient(0, y, 0, y + h);
    cav.addColorStop(0, '#3f3d37');
    cav.addColorStop(0.5, '#2e2d29');
    cav.addColorStop(1, '#3b3933');
    mapCtx.fillStyle = cav;
    mapCtx.fillRect(x, y, w, h);
    // Inner reveal shadow (top/left deeper).
    const inShadow = mapCtx.createLinearGradient(0, y, 0, y + h * 0.35);
    inShadow.addColorStop(0, 'rgba(0,0,0,0.5)');
    inShadow.addColorStop(1, 'rgba(0,0,0,0)');
    mapCtx.fillStyle = inShadow;
    mapCtx.fillRect(x, y, w, h * 0.35);
    // Horizontal louver slats: pale aluminium tilted down over dark gaps.
    const pitch = h / slats;
    for (let sl = 0; sl < slats; sl++) {
      const sy = y + sl * pitch + pitch * 0.18;
      const sh = pitch * 0.52;
      const sg = mapCtx.createLinearGradient(0, sy, 0, sy + sh);
      sg.addColorStop(0, 'rgba(208,203,190,0.92)');
      sg.addColorStop(0.45, 'rgba(170,165,152,0.92)');
      sg.addColorStop(1, 'rgba(92,88,80,0.95)');
      mapCtx.fillStyle = sg;
      mapCtx.fillRect(x + 1.5, sy, w - 3, sh);
    }
    // Bump: bezel raised, cavity low, slats mid-high.
    bumpCtx.fillStyle = 'rgba(0,0,0,0.28)';
    bumpCtx.fillRect(x - 2.5, y + h + 1, w + 5, 4);
    bumpCtx.fillRect(x + w + 1, y - 2.5, 4, h + 5);
    bumpCtx.fillStyle = 'rgb(198,198,198)';
    bumpCtx.fillRect(x - 2.5, y - 2.5, w + 5, h + 5);
    bumpCtx.fillStyle = 'rgb(52,52,52)';
    bumpCtx.fillRect(x, y, w, h);
    for (let sl = 0; sl < slats; sl++) {
      const sy = y + sl * pitch + pitch * 0.18;
      const sh = pitch * 0.52;
      bumpCtx.fillStyle = 'rgb(148,148,148)';
      bumpCtx.fillRect(x + 1.5, sy, w - 3, sh);
      bumpCtx.fillStyle = 'rgb(210,210,210)';
      bumpCtx.fillRect(x + 1.5, sy, w - 3, sh * 0.35);
    }
  };
  const drawRecessedWindowCue = (x: number, y: number, w: number, h: number): void => {
    mapCtx.fillStyle = 'rgba(22,18,12,0.32)';
    mapCtx.fillRect(x + 2, y + 2.5, w, h);
    mapCtx.fillStyle = 'rgb(204,194,174)';
    mapCtx.fillRect(x - 2.2, y - 2.2, w + 4.4, h + 4.4);
    mapCtx.fillStyle = 'rgba(255,248,232,0.32)';
    mapCtx.fillRect(x - 2.2, y - 2.2, w + 4.4, 1.2);
    mapCtx.fillRect(x - 2.2, y - 2.2, 1.2, h + 4.4);
    // Dark reflective blue-grey/slate daylight glass.
    const glass = mapCtx.createLinearGradient(0, y, 0, y + h);
    glass.addColorStop(0, '#465b66');
    glass.addColorStop(0.42, '#32444e');
    glass.addColorStop(1, '#1d2930');
    mapCtx.fillStyle = glass;
    mapCtx.fillRect(x, y, w, h);
    const refl = mapCtx.createLinearGradient(x, y, x + w * 0.85, y + h);
    refl.addColorStop(0, 'rgba(160,190,210,0.26)');
    refl.addColorStop(0.5, 'rgba(130,160,180,0.04)');
    refl.addColorStop(1, 'rgba(20,26,30,0.22)');
    mapCtx.fillStyle = refl;
    mapCtx.fillRect(x, y, w, h);
    // Inner head shadow + mullion + sunlit sill lip.
    const headSh = mapCtx.createLinearGradient(0, y, 0, y + h * 0.4);
    headSh.addColorStop(0, 'rgba(0,0,0,0.55)');
    headSh.addColorStop(1, 'rgba(0,0,0,0)');
    mapCtx.fillStyle = headSh;
    mapCtx.fillRect(x, y, w, h * 0.4);
    mapCtx.fillStyle = 'rgba(40,44,46,0.9)';
    mapCtx.fillRect(x + w * 0.5 - 1, y, 2, h);
    mapCtx.fillStyle = 'rgba(240,234,220,0.4)';
    mapCtx.fillRect(x - 1, y + h + 1.2, w + 2, 1.4);
    mapCtx.fillStyle = 'rgba(20,18,14,0.34)';
    mapCtx.fillRect(x - 1, y + h + 2.6, w + 2, 1.8);
    // Bump: bezel raised, glass recessed flat with slight frame bar.
    bumpCtx.fillStyle = 'rgb(198,198,198)';
    bumpCtx.fillRect(x - 2.2, y - 2.2, w + 4.4, h + 4.4);
    bumpCtx.fillStyle = 'rgb(96,96,96)';
    bumpCtx.fillRect(x, y, w, h);
    bumpCtx.fillStyle = 'rgb(150,150,150)';
    bumpCtx.fillRect(x + w * 0.5 - 1, y, 2, h);
  };
  drawLouverBay(pw * 2 + 30, pw + 12, 60, 36, 6);
  drawLouverBay(38, pw * 3 + 12, 46, 28, 5);
  drawRecessedWindowCue(pw * 2 + 42, pw * 2 + 10, 42, 26);

  // Vertical rainwater downspouts with clamp brackets aligned to tile seams.
  const drawPipe = (x: number): void => {
    const w = 10;
    // Cast shadow on the wall to the right of the pipe.
    const sh = mapCtx.createLinearGradient(x + w * 0.5, 0, x + w * 0.5 + 8, 0);
    sh.addColorStop(0, 'rgba(24,20,14,0.32)');
    sh.addColorStop(1, 'rgba(24,20,14,0)');
    mapCtx.fillStyle = sh;
    mapCtx.fillRect(x + w * 0.5, 0, 8, size);
    // Pipe body with cylindrical shading.
    const pg = mapCtx.createLinearGradient(x - w * 0.5, 0, x + w * 0.5, 0);
    pg.addColorStop(0, '#4f4c46');
    pg.addColorStop(0.2, '#7d7a71');
    pg.addColorStop(0.42, '#b9b5a8');
    pg.addColorStop(0.62, '#96928a');
    pg.addColorStop(0.86, '#605d57');
    pg.addColorStop(1, '#3f3c37');
    mapCtx.fillStyle = pg;
    mapCtx.fillRect(x - w * 0.5, 0, w, size);
    mapCtx.fillStyle = 'rgba(255,252,240,0.42)';
    mapCtx.fillRect(x - w * 0.5 + 2.6, 0, 1.3, size);
    // Joint collars every floor panel.
    for (let y = 0; y < size; y += pw) {
      mapCtx.fillStyle = 'rgba(36,32,26,0.76)';
      mapCtx.fillRect(x - w * 0.5 - 1, y, w + 2, 3);
      mapCtx.fillStyle = 'rgba(255,250,236,0.28)';
      mapCtx.fillRect(x - w * 0.5 - 1, y, w + 2, 0.8);
      bumpCtx.fillStyle = 'rgb(228,228,228)';
      bumpCtx.fillRect(x - w * 0.5 - 1, y, w + 2, 3);
    }
    // Bump pipe body + shadow strip.
    bumpCtx.fillStyle = 'rgba(0,0,0,0.36)';
    bumpCtx.fillRect(x + w * 0.5, 0, 7, size);
    const bpg = bumpCtx.createLinearGradient(x - w * 0.5, 0, x + w * 0.5, 0);
    bpg.addColorStop(0, 'rgb(196,196,196)');
    bpg.addColorStop(0.45, 'rgb(236,236,236)');
    bpg.addColorStop(1, 'rgb(176,176,176)');
    bumpCtx.fillStyle = bpg;
    bumpCtx.fillRect(x - w * 0.5, 0, w, size);
    // Clamp brackets at mid-panel aligned with the ashlar grooves.
    for (let k = 0; k < panels; k++) {
      const cy = k * pw + pw * 0.5;
      const bw = w + 5;
      mapCtx.fillStyle = 'rgba(18,14,10,0.4)';
      mapCtx.fillRect(x - bw * 0.5, cy - 3.2, bw, 6.4);
      const bg = mapCtx.createLinearGradient(0, cy - 2.6, 0, cy + 2.6);
      bg.addColorStop(0, '#8d8a82');
      bg.addColorStop(0.45, '#5a5750');
      bg.addColorStop(1, '#37342f');
      mapCtx.fillStyle = bg;
      mapCtx.fillRect(x - bw * 0.5 + 0.6, cy - 2.4, bw - 1.2, 4.8);
      mapCtx.fillStyle = 'rgba(230,226,214,0.6)';
      mapCtx.fillRect(x - 1.2, cy - 1.0, 2.4, 2.0);
      bumpCtx.fillStyle = 'rgb(236,236,236)';
      bumpCtx.fillRect(x - bw * 0.5 + 0.6, cy - 2.4, bw - 1.2, 4.8);
      bumpCtx.fillStyle = 'rgb(250,250,250)';
      bumpCtx.fillRect(x - 1.2, cy - 1.0, 2.4, 2.0);
    }
  };
  drawPipe(pw);
  drawPipe(pw * 3);
}

function buildWallTextureSet(
  kind: WeatheredWallKind,
  size: number,
  anisotropy: number,
): WallTextureSet {
  const mapSurface = createSurface(size, size);
  const bumpSurface = createSurface(size, size);

  switch (kind) {
    case 'old_brick_plaster':
      paintOldBrickPlaster(size, mapSurface.ctx, bumpSurface.ctx);
      break;
    case 'ceramic_tile':
      paintCeramicTile(size, mapSurface.ctx, bumpSurface.ctx);
      break;
    case 'modern_stucco':
      paintModernStucco(size, mapSurface.ctx, bumpSurface.ctx);
      break;
  }

  const map = toCanvasTexture(mapSurface, `facade-wall-${kind}-map`, DIFFUSE_COLOR_SPACE, anisotropy, true);
  const bumpMap = toCanvasTexture(
    bumpSurface,
    `facade-wall-${kind}-bump`,
    DATA_COLOR_SPACE,
    anisotropy,
    true,
  );

  return {
    kind,
    map,
    bumpMap,
    size,
    dispose: () => {
      map.dispose();
      bumpMap.dispose();
    },
  };
}

/**
 * Build seamless 512×512 `map` + `bumpMap` sets for all three Shandong county
 * wall kinds:
 *  - `old_brick_plaster`: mottled weathered grey cement plaster with damp
 *    staining, cracks and peeling patches revealing muted dusty Shandong
 *    red-brown brick courses with pale lime-grey mortar joints.
 *  - `ceramic_tile`: 1990s–2000s 白条瓷砖墙 — staggered narrow horizontal
 *    off-white / warm-ivory strip tiles with dark-grey cement grout and gentle
 *    rain run-off grime.
 *  - `modern_stucco`: 2000s–2020s 真石漆 stone-paint facade in 浅米黄 / 浅咖 /
 *    muted 棕红 panels with mineral speckle grain, recessed floor reveal lines,
 *    ashlar grooves, louvered AC bays, recessed window cues and downspouts.
 *
 * All maps are `RepeatWrapping`, so tile them by setting `repeat` on the
 * material per building floor / wall length. Vector masonry courses, tile
 * grout, ashlar grooves, floor stringcourses and rainwater downspouts are
 * drawn with Canvas2D primitives plus reusable tileable noise stamps, keeping
 * both albedo and bump in sync at a fraction of the old per-pixel cost.
 */
export function createWeatheredWallTextures(renderer?: FacadeRendererInput): WeatheredWallTextureSet {
  const anisotropy = resolveAnisotropy(renderer);
  const out = {} as WeatheredWallTextureSet;
  for (const kind of WEATHERED_WALL_KINDS) {
    out[kind] = buildWallTextureSet(kind, WEATHERED_WALL_SIZE, anisotropy);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* 3. Vertical Chinese shop sign atlas (8×2 = 16 signs, 1024²)                */
/* -------------------------------------------------------------------------- */

export const VERTICAL_SIGN_ATLAS_SIZE = 1024;
export const VERTICAL_SIGN_COLS = 8;
export const VERTICAL_SIGN_ROWS = 2;
export const VERTICAL_SIGN_COUNT = VERTICAL_SIGN_COLS * VERTICAL_SIGN_ROWS; // 16
export const VERTICAL_SIGN_CELL_WIDTH = VERTICAL_SIGN_ATLAS_SIZE / VERTICAL_SIGN_COLS; // 128
export const VERTICAL_SIGN_CELL_HEIGHT = VERTICAL_SIGN_ATLAS_SIZE / VERTICAL_SIGN_ROWS; // 512
export const VERTICAL_SIGN_BLEED_PX = 1;

export const VERTICAL_SIGN_LABELS: readonly string[] = [
  '烧烤·麻辣鱼',
  '正宗羊肉汤',
  '鱼台大米',
  '电动车维修',
  '五金水暖',
  '便民超市',
  '烟酒茶行',
  '精剪美发',
  '大药房',
  '中国联通',
  '手机快修',
  '早餐包子',
  '卤味熟食',
  '母婴用品',
  '家纺窗帘',
  '图文广告',
];

/** Sign font stack: bundled YutaiSign subset, then system Chinese sans fallbacks. */
const VERTICAL_SIGN_FONT_STACK =
  '"YutaiSign", "PingFang SC", "Hiragino Sans GB", "STHeiti", "Songti SC", "Microsoft YaHei", "Noto Sans SC", sans-serif';

interface VerticalSignSpec {
  label: string;
  sub: string;
  bg: string;
  bgEdge: string;
  text: string;
  accent: string;
  frame: string;
  emissiveBg: string;
  emissiveText: string;
  emissiveAccent: string;
}

const VERTICAL_SIGN_SPECS: readonly VerticalSignSpec[] = [
  {
    label: '烧烤·麻辣鱼',
    sub: '老字号',
    bg: '#b71c1c',
    bgEdge: '#7c1010',
    text: '#ffe082',
    accent: '#ffb74d',
    frame: '#2a1c1a',
    emissiveBg: '#e2473a',
    emissiveText: '#fff3c4',
    emissiveAccent: '#ffd27a',
  },
  {
    label: '正宗羊肉汤',
    sub: '滋补养生',
    bg: '#1b6b4b',
    bgEdge: '#0e4430',
    text: '#fff3d6',
    accent: '#ffd54f',
    frame: '#1a2620',
    emissiveBg: '#3aa269',
    emissiveText: '#fffbe9',
    emissiveAccent: '#ffe08a',
  },
  {
    label: '鱼台大米',
    sub: '原产地',
    bg: '#1e5aa8',
    bgEdge: '#10386e',
    text: '#ffffff',
    accent: '#ffe082',
    frame: '#1b2533',
    emissiveBg: '#3d86dc',
    emissiveText: '#f4f9ff',
    emissiveAccent: '#ffe9a8',
  },
  {
    label: '电动车维修',
    sub: '修车配锁',
    bg: '#0d47a1',
    bgEdge: '#082b66',
    text: '#ffffff',
    accent: '#ffeb3b',
    frame: '#161f2c',
    emissiveBg: '#2f70cf',
    emissiveText: '#f2f8ff',
    emissiveAccent: '#fff27a',
  },
  {
    label: '五金水暖',
    sub: '水暖电料',
    bg: '#c62828',
    bgEdge: '#871717',
    text: '#fff8e1',
    accent: '#ffd54f',
    frame: '#2a1b18',
    emissiveBg: '#ef5145',
    emissiveText: '#fffbe9',
    emissiveAccent: '#ffe08a',
  },
  {
    label: '便民超市',
    sub: '24小时',
    bg: '#2e7d32',
    bgEdge: '#1a5220',
    text: '#ffffff',
    accent: '#ffeb3b',
    frame: '#1a261c',
    emissiveBg: '#4cae52',
    emissiveText: '#f4fff4',
    emissiveAccent: '#fff27a',
  },
  {
    label: '烟酒茶行',
    sub: '烟酒糖茶',
    bg: '#8c1d18',
    bgEdge: '#5c100d',
    text: '#ffe082',
    accent: '#ffd180',
    frame: '#2a1a17',
    emissiveBg: '#c6433a',
    emissiveText: '#fff0b8',
    emissiveAccent: '#ffd88a',
  },
  {
    label: '精剪美发',
    sub: '烫染剪',
    bg: '#ad1457',
    bgEdge: '#750c39',
    text: '#ffffff',
    accent: '#ffe082',
    frame: '#2a1822',
    emissiveBg: '#e14a90',
    emissiveText: '#fff2f8',
    emissiveAccent: '#ffe9a8',
  },
  {
    label: '大药房',
    sub: '医保定点',
    bg: '#1b7a43',
    bgEdge: '#0e4f29',
    text: '#ffffff',
    accent: '#c8f7c5',
    frame: '#16271c',
    emissiveBg: '#3aa667',
    emissiveText: '#f4fff5',
    emissiveAccent: '#d8ffe0',
  },
  {
    label: '中国联通',
    sub: '宽带办理',
    bg: '#d32f2f',
    bgEdge: '#8f1c1c',
    text: '#ffffff',
    accent: '#ff8a3d',
    frame: '#2a1a1a',
    emissiveBg: '#f55a4a',
    emissiveText: '#fff8f4',
    emissiveAccent: '#ffb27e',
  },
  {
    label: '手机快修',
    sub: '立等可取',
    bg: '#0277bd',
    bgEdge: '#015384',
    text: '#ffffff',
    accent: '#ffeb3b',
    frame: '#15202a',
    emissiveBg: '#33a3e6',
    emissiveText: '#f2fbff',
    emissiveAccent: '#fff27a',
  },
  {
    label: '早餐包子',
    sub: '现包现蒸',
    bg: '#fff3e0',
    bgEdge: '#e6cfa8',
    text: '#b71c1c',
    accent: '#f57c00',
    frame: '#3a2f26',
    emissiveBg: '#ffe9c8',
    emissiveText: '#e24632',
    emissiveAccent: '#ffb559',
  },
  {
    label: '卤味熟食',
    sub: '秘制老汤',
    bg: '#b5301a',
    bgEdge: '#7d1d0e',
    text: '#ffe082',
    accent: '#ffcc80',
    frame: '#2a1a14',
    emissiveBg: '#e8603f',
    emissiveText: '#fff1c0',
    emissiveAccent: '#ffd493',
  },
  {
    label: '母婴用品',
    sub: '母婴童装',
    bg: '#d81b60',
    bgEdge: '#960f40',
    text: '#ffffff',
    accent: '#fff59d',
    frame: '#2a1920',
    emissiveBg: '#f2559a',
    emissiveText: '#fff4fa',
    emissiveAccent: '#fff7b8',
  },
  {
    label: '家纺窗帘',
    sub: '厂家直销',
    bg: '#5e35b1',
    bgEdge: '#3d2080',
    text: '#ffffff',
    accent: '#ffe082',
    frame: '#1e1830',
    emissiveBg: '#8760e0',
    emissiveText: '#faf5ff',
    emissiveAccent: '#ffe9a8',
  },
  {
    label: '图文广告',
    sub: '复印喷绘',
    bg: '#00796b',
    bgEdge: '#004d44',
    text: '#ffffff',
    accent: '#ffeb3b',
    frame: '#162726',
    emissiveBg: '#2aa696',
    emissiveText: '#f2fffc',
    emissiveAccent: '#fff27a',
  },
];

export interface VerticalSignAtlas {
  map: THREE.CanvasTexture;
  emissiveMap: THREE.CanvasTexture;
  size: number;
  cols: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  count: number;
  labels: readonly string[];
  dispose: () => void;
}

/**
 * UV rectangle of one vertical sign (index `0..15`, wraps), inset by a 1 px
 * bleed gutter. `v0` = top edge, `v1` = bottom edge (`flipY = false`).
 */
export function getVerticalSignUV(index: number): FacadeUV {
  const i = ((Math.floor(index) % VERTICAL_SIGN_COUNT) + VERTICAL_SIGN_COUNT) % VERTICAL_SIGN_COUNT;
  const col = i % VERTICAL_SIGN_COLS;
  const row = Math.floor(i / VERTICAL_SIGN_COLS);
  const x0 = col * VERTICAL_SIGN_CELL_WIDTH + VERTICAL_SIGN_BLEED_PX;
  const y0 = row * VERTICAL_SIGN_CELL_HEIGHT + VERTICAL_SIGN_BLEED_PX;
  const x1 = (col + 1) * VERTICAL_SIGN_CELL_WIDTH - VERTICAL_SIGN_BLEED_PX;
  const y1 = (row + 1) * VERTICAL_SIGN_CELL_HEIGHT - VERTICAL_SIGN_BLEED_PX;
  return {
    u0: x0 / VERTICAL_SIGN_ATLAS_SIZE,
    v0: y0 / VERTICAL_SIGN_ATLAS_SIZE,
    u1: x1 / VERTICAL_SIGN_ATLAS_SIZE,
    v1: y1 / VERTICAL_SIGN_ATLAS_SIZE,
  };
}

/**
 * Strict emissiveMap channel ceiling: the dusk render path overdrives emissive
 * textures (windows ×1.15, vertical lightboxes ×1.45), so every pixel painted
 * into ANY emissiveMap in this module is clamped to <= 232 source channel
 * (premultiplied-alpha readback rounding can add ~2, keeping the final atlas
 * pixels strictly <= 236 — zero pure-white / >245 clipping at dusk).
 */
const EMISSIVE_CHANNEL_CEILING = 232;

function capEmissiveColor(color: string): string {
  const s = color.trim();
  let r: number;
  let g: number;
  let b: number;
  if (s.startsWith('#')) {
    let h = s.slice(1);
    if (h.length === 3) h = `${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`;
    const n = parseInt(h, 16);
    if (!Number.isFinite(n)) return color;
    r = (n >> 16) & 255;
    g = (n >> 8) & 255;
    b = n & 255;
    const mx = Math.max(r, g, b);
    if (mx <= EMISSIVE_CHANNEL_CEILING) return color;
    const k = EMISSIVE_CHANNEL_CEILING / mx;
    return `rgb(${Math.round(r * k)}, ${Math.round(g * k)}, ${Math.round(b * k)})`;
  }
  const m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s]+([\d.]+))?/i.exec(s);
  if (!m) return color;
  r = Number(m[1]);
  g = Number(m[2]);
  b = Number(m[3]);
  const alpha = m[4] !== undefined ? Number(m[4]) : 1;
  const mx = Math.max(r, g, b);
  if (mx <= EMISSIVE_CHANNEL_CEILING) return color;
  const k = EMISSIVE_CHANNEL_CEILING / mx;
  return `rgba(${Math.round(r * k)}, ${Math.round(g * k)}, ${Math.round(b * k)}, ${alpha})`;
}

function drawVerticalSign(ctx: Ctx2D, x: number, y: number, spec: VerticalSignSpec, emissive: boolean): void {
  const W = VERTICAL_SIGN_CELL_WIDTH;
  const H = VERTICAL_SIGN_CELL_HEIGHT;
  const bg = emissive ? capEmissiveColor(spec.emissiveBg) : spec.bg;
  const bgEdge = emissive ? capEmissiveColor(spec.emissiveBg) : spec.bgEdge;
  const textColor = emissive ? capEmissiveColor(spec.emissiveText) : spec.text;
  const accent = emissive ? capEmissiveColor(spec.emissiveAccent) : spec.accent;
  const frameColor = emissive ? '#0b0b0b' : spec.frame;

  ctx.save();
  ctx.translate(x, y);

  // Metal lightbox frame across the whole cell (also serves as bleed ring).
  ctx.fillStyle = frameColor;
  ctx.fillRect(0, 0, W, H);

  // Illuminated acrylic face.
  const faceX = 6;
  const faceY = 6;
  const faceW = W - 12;
  const faceH = H - 12;
  const faceGrad = ctx.createLinearGradient(0, faceY, 0, faceY + faceH);
  if (emissive) {
    faceGrad.addColorStop(0, bg);
    faceGrad.addColorStop(0.5, bg);
    faceGrad.addColorStop(1, bg);
  } else {
    faceGrad.addColorStop(0, bg);
    faceGrad.addColorStop(0.5, bg);
    faceGrad.addColorStop(1, bgEdge);
  }
  ctx.fillStyle = faceGrad;
  ctx.fillRect(faceX, faceY, faceW, faceH);

  // Soft center-lit lightbox falloff / vignette on the face.
  const sheen = ctx.createLinearGradient(faceX, 0, faceX + faceW, 0);
  if (emissive) {
    sheen.addColorStop(0, 'rgba(0,0,0,0.14)');
    sheen.addColorStop(0.28, 'rgba(232,232,232,0.12)');
    sheen.addColorStop(0.6, 'rgba(232,232,232,0.02)');
    sheen.addColorStop(1, 'rgba(0,0,0,0.18)');
  } else {
    sheen.addColorStop(0, 'rgba(0,0,0,0.16)');
    sheen.addColorStop(0.3, 'rgba(255,255,255,0.1)');
    sheen.addColorStop(0.65, 'rgba(255,255,255,0)');
    sheen.addColorStop(1, 'rgba(0,0,0,0.22)');
  }
  ctx.fillStyle = sheen;
  ctx.fillRect(faceX, faceY, faceW, faceH);

  // Inner accent border.
  ctx.strokeStyle = accent;
  ctx.globalAlpha = emissive ? 0.85 : 0.72;
  ctx.lineWidth = 2;
  ctx.strokeRect(faceX + 4, faceY + 4, faceW - 8, faceH - 8);
  ctx.globalAlpha = 1;

  // Corner rivets on the frame.
  ctx.fillStyle = emissive ? '#000000' : 'rgba(255,255,255,0.28)';
  for (const [rx, ry] of [
    [3, 3],
    [W - 3, 3],
    [3, H - 3],
    [W - 3, H - 3],
  ] as const) {
    ctx.beginPath();
    ctx.arc(rx, ry, 1.4, 0, Math.PI * 2);
    ctx.fill();
  }

  // Top emblem: small diamond badge.
  const cx = W / 2;
  ctx.save();
  ctx.translate(cx, 27);
  ctx.rotate(Math.PI / 4);
  ctx.fillStyle = accent;
  if (emissive) {
    ctx.shadowColor = accent;
    ctx.shadowBlur = 8;
  }
  ctx.fillRect(-7, -7, 14, 14);
  ctx.restore();
  ctx.fillStyle = emissive ? '#0b0b0b' : spec.frame;
  ctx.beginPath();
  ctx.arc(cx, 27, 3, 0, Math.PI * 2);
  ctx.fill();

  // Vertical typography.
  const chars = Array.from(spec.label);
  const units = chars.reduce((acc, ch) => acc + (ch === '·' ? 0.58 : 1), 0);
  const areaTop = 44;
  const areaBottom = 446;
  const areaHeight = areaBottom - areaTop;
  const unitH = Math.min(88, areaHeight / units);
  const fontPx = Math.round(unitH * 0.84);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  let cursor = areaTop + (areaHeight - units * unitH) * 0.5;
  for (const ch of chars) {
    if (ch === '·') {
      const dotY = cursor + unitH * 0.29;
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(cx, dotY, 4.6, 0, Math.PI * 2);
      ctx.fill();
      cursor += unitH * 0.58;
      continue;
    }
    const glyphY = cursor + unitH * 0.5;
    ctx.font = `900 ${fontPx}px ${VERTICAL_SIGN_FONT_STACK}`;
    if (emissive) {
      ctx.shadowColor = accent;
      ctx.shadowBlur = 10;
      ctx.fillStyle = accent;
      ctx.fillText(ch, cx, glyphY + 2.2);
      ctx.shadowBlur = 0;
      ctx.fillStyle = textColor;
      ctx.fillText(ch, cx, glyphY);
    } else {
      // Drop shadow + crisp face + thin outline for county lightbox legibility.
      ctx.fillStyle = 'rgba(0,0,0,0.34)';
      ctx.fillText(ch, cx, glyphY + 2.4);
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = 'rgba(0,0,0,0.32)';
      ctx.strokeText(ch, cx, glyphY);
      ctx.fillStyle = textColor;
      ctx.fillText(ch, cx, glyphY);
    }
    cursor += unitH;
  }

  // Bottom sub-label.
  ctx.font = `700 15px ${VERTICAL_SIGN_FONT_STACK}`;
  ctx.fillStyle = accent;
  ctx.globalAlpha = emissive ? 0.95 : 0.88;
  ctx.fillText(spec.sub, cx, 474);
  ctx.globalAlpha = 1;

  // Thin accent rules above/below the sub-label.
  ctx.fillStyle = accent;
  ctx.globalAlpha = 0.6;
  ctx.fillRect(faceX + 14, 488, faceW - 28, 1.5);
  ctx.fillRect(faceX + 14, 452, faceW - 28, 1.5);
  ctx.globalAlpha = 1;

  ctx.restore();
}

/**
 * Build the 1024×1024 vertical shop-sign atlas: 8 columns × 2 rows of 128×512
 * double-sided Chinese lightbox signs with bold vertical typography, county
 * palettes, and a matching `emissiveMap` so the signs glow at dusk.
 *
 * For crisp typography make sure the `YutaiSign` WOFF2 face has loaded
 * (`loadSignFont()` from `src/signage/signAtlas.ts`) before calling; otherwise
 * system Chinese fonts are used through the same stack.
 */
export function createVerticalSignAtlas(renderer?: FacadeRendererInput): VerticalSignAtlas {
  const anisotropy = resolveAnisotropy(renderer);
  const mapSurface = createSurface(VERTICAL_SIGN_ATLAS_SIZE, VERTICAL_SIGN_ATLAS_SIZE);
  const emissiveSurface = createSurface(VERTICAL_SIGN_ATLAS_SIZE, VERTICAL_SIGN_ATLAS_SIZE);

  for (let i = 0; i < VERTICAL_SIGN_COUNT; i++) {
    const spec = VERTICAL_SIGN_SPECS[i];
    if (!spec) continue;
    const col = i % VERTICAL_SIGN_COLS;
    const row = Math.floor(i / VERTICAL_SIGN_COLS);
    const x = col * VERTICAL_SIGN_CELL_WIDTH;
    const y = row * VERTICAL_SIGN_CELL_HEIGHT;
    drawVerticalSign(mapSurface.ctx, x, y, spec, false);
    drawVerticalSign(emissiveSurface.ctx, x, y, spec, true);
  }

  const map = toCanvasTexture(mapSurface, 'facade-vertical-signs-map', DIFFUSE_COLOR_SPACE, anisotropy, false);
  const emissiveMap = toCanvasTexture(
    emissiveSurface,
    'facade-vertical-signs-emissive',
    DIFFUSE_COLOR_SPACE,
    anisotropy,
    false,
  );

  return {
    map,
    emissiveMap,
    size: VERTICAL_SIGN_ATLAS_SIZE,
    cols: VERTICAL_SIGN_COLS,
    rows: VERTICAL_SIGN_ROWS,
    cellWidth: VERTICAL_SIGN_CELL_WIDTH,
    cellHeight: VERTICAL_SIGN_CELL_HEIGHT,
    count: VERTICAL_SIGN_COUNT,
    labels: VERTICAL_SIGN_LABELS,
    dispose: () => {
      map.dispose();
      emissiveMap.dispose();
    },
  };
}
