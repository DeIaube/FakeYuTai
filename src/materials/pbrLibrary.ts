import * as THREE from 'three';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import {
  applyDirectionalHeightFog,
  createFogUniforms,
  FOG_HEIGHT_FALLOFF,
  getDefaultFogUniforms,
  type FogUniforms,
} from './fogPatch';

/**
 * PBR material library for the Yutai county-town demo.
 *
 * - Loads CC0 1K Poly Haven textures from `/assets/pbr/` (see
 *   `scripts/fetch-pbr.mjs` + `public/assets/pbr/manifest.json`).
 * - Any missing / failed texture silently falls back to a deterministic,
 *   tileable procedural Canvas texture — offline or broken assets can never
 *   produce black models or throw during startup.
 * - Exposes seven county-town material presets, all wired to the shared
 *   directional height fog.
 */

export const PBR_CATEGORIES = [
  'asphalt',
  'sidewalk',
  'plaster',
  'old_tiles',
  'corrugated_iron',
  'roof_tiles',
  'stone_wall',
] as const;

export type PbrCategory = (typeof PBR_CATEGORIES)[number];
export type PbrMapSlot = 'diffuse' | 'normal' | 'arm';

/** 鲁西南县城标志性配色（线性色彩管理由 THREE.Color 自动处理）。 */
export const YUTAI_COLORS = {
  /** 暗红荷兰砖（人行道/广场） */
  dutchBrick: '#7E3528',
  /** 浅灰花岗岩（路缘石/广场） */
  granite: '#B9B7B1',
  /** 暖米黄真石漆外墙 */
  warmBeigePlaster: '#D8C3A0',
  /** 蓝彩钢瓦 */
  steelBlue: '#1E5AA8',
  /** 红瓦坡屋顶 */
  redTile: '#9E4735',
  /** 青瓦坡屋顶 */
  greyTile: '#585C60',
  /** 西支河驳岸块石 */
  revetmentStone: '#BDB8AE',
  /** 老瓷砖外墙中性基色 */
  oldTileNeutral: '#D2CBC0',
  /** 沥青（保留 PBR 原色） */
  asphalt: '#FFFFFF',
} as const;

/** 各类材质预设默认参数。 */
export const MATERIAL_PRESETS = {
  asphalt: {
    label: '沥青路面',
    color: YUTAI_COLORS.asphalt,
    roughness: 0.96,
    metalness: 0.0,
    repeat: [1, 1] as [number, number],
  },
  sidewalk: {
    label: '人行道/广场砖',
    color: YUTAI_COLORS.dutchBrick,
    roughness: 0.9,
    metalness: 0.0,
    repeat: [1, 1] as [number, number],
  },
  plaster: {
    label: '真石漆外墙',
    color: YUTAI_COLORS.warmBeigePlaster,
    roughness: 0.92,
    metalness: 0.0,
    repeat: [1, 1] as [number, number],
  },
  old_tiles: {
    label: '老瓷砖外墙',
    color: YUTAI_COLORS.oldTileNeutral,
    roughness: 0.74,
    metalness: 0.0,
    repeat: [1, 1] as [number, number],
  },
  corrugated_iron: {
    label: '蓝彩钢瓦',
    color: YUTAI_COLORS.steelBlue,
    roughness: 0.46,
    metalness: 0.52,
    repeat: [1, 1] as [number, number],
  },
  roof_tiles: {
    label: '坡屋顶瓦片',
    color: YUTAI_COLORS.redTile,
    roughness: 0.86,
    metalness: 0.0,
    repeat: [1, 1] as [number, number],
  },
  stone_wall: {
    label: '西支河驳岸块石',
    color: YUTAI_COLORS.revetmentStone,
    roughness: 0.94,
    metalness: 0.0,
    repeat: [1, 1] as [number, number],
  },
} as const satisfies Record<
  PbrCategory,
  { label: string; color: string; roughness: number; metalness: number; repeat: [number, number] }
>;

export type YutaiMaterialPreset = PbrCategory;
export type SidewalkVariant = 'dutch-brick' | 'granite';
export type RoofTileVariant = 'red' | 'grey';
export type MaterialVariant = SidewalkVariant | RoofTileVariant;

export interface PbrTextureSet {
  category: PbrCategory;
  diffuse: THREE.Texture;
  normal: THREE.Texture;
  arm: THREE.Texture;
  source: 'pbr' | 'procedural' | 'mixed';
  assetId?: string;
}

interface PbrManifestFile {
  file?: string;
  url?: string;
  size?: number;
  md5?: string;
}

interface PbrManifest {
  basePath?: string;
  textures?: Partial<
    Record<
      PbrCategory,
      {
        assetId?: string;
        maps?: Partial<Record<PbrMapSlot, PbrManifestFile>>;
      }
    >
  >;
  sky?: {
    assetId?: string;
    hdri?: PbrManifestFile;
  };
}

export interface PbrLibraryOptions {
  renderer?: THREE.WebGLRenderer | null;
  /** Base URL of the PBR assets, defaults to `${import.meta.env.BASE_URL}assets/pbr/`. */
  baseUrl?: string;
  /** Optional manifest URL override. */
  manifestUrl?: string;
  /** Shared fog uniforms. A fresh default set is created when omitted. */
  fogUniforms?: FogUniforms;
  /** Load the clear-sky 1K HDR into an equirectangular env texture (default true). */
  loadEnvironment?: boolean;
  /** Override the anisotropy cap (default: min(16, renderer max anisotropy)). */
  anisotropy?: number;
  /** Procedural fallback resolution in pixels (default 512). */
  proceduralSize?: number;
}

export interface MaterialFactoryOptions {
  /** Variant tint: sidewalk `dutch-brick` | `granite`; roof_tiles `red` | `grey`. */
  variant?: MaterialVariant;
  /** Base color multiplier. Defaults to the preset color (white when vertexColors is set). */
  color?: THREE.ColorRepresentation;
  /** Enable per-vertex tinting (e.g. dark-red Dutch brick / light-grey granite). */
  vertexColors?: boolean;
  /** Override the library fog uniforms for this material. */
  fogUniforms?: FogUniforms;
  /** Texture repeat (number = uniform, or [u, v]). Transformed clones are cached per library. */
  repeat?: number | readonly [number, number];
  /** Texture offset [u, v]. */
  offset?: readonly [number, number];
  roughness?: number;
  metalness?: number;
  normalScale?: number;
  envMapIntensity?: number;
  side?: THREE.Side;
  transparent?: boolean;
  opacity?: number;
  depthWrite?: boolean;
  polygonOffset?: boolean;
  polygonOffsetFactor?: number;
  polygonOffsetUnits?: number;
  flatShading?: boolean;
  name?: string;
  /** Apply the directional height fog (default true). */
  applyFog?: boolean;
  /** Use PBR textures when available (default true; false forces procedural). */
  usePbrTextures?: boolean;
}

const DEFAULT_PROCEDURAL_SIZE = 512;
const PBR_FLAG = '__yutaiPbrInfo';

interface PbrMaterialInfo {
  category: PbrCategory;
  textureSet: PbrTextureSet;
  fogUniforms: FogUniforms | null;
}

// ---------------------------------------------------------------------------
// Procedural fallback textures (deterministic, seamless-ish, Canvas/DataTexture)
// ---------------------------------------------------------------------------

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function clampRange(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Deterministic 32-bit integer hash -> 0..1 (fast, no Math.sin). */
function hashInt(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263) ^ (seed | 0);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) * 2.3283064365386963e-10;
}

const NOISE_LUT_SIZE = 256;
const NOISE_LUT_MASK = 255;

const NOISE_LUT: Float32Array = (() => {
  const lut = new Float32Array(NOISE_LUT_SIZE * NOISE_LUT_SIZE);
  for (let y = 0; y < NOISE_LUT_SIZE; y++) {
    for (let x = 0; x < NOISE_LUT_SIZE; x++) {
      lut[y * NOISE_LUT_SIZE + x] = hashInt(x, y, 101);
    }
  }
  return lut;
})();

/**
 * Seamless periodic value noise backed by the 256² random lattice LUT.
 * Supports any positive integer `px`/`py` <= NOISE_LUT_SIZE: lattice indices
 * wrap modulo `px`/`py` before the per-seed LUT offset, so the field wraps
 * seamlessly across u=0/1 and v=0/1 for any period.
 */
function tileNoise2(u: number, v: number, px: number, py: number, seed: number): number {
  const x = u * px;
  const y = v * py;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const ox = (seed * 73) & NOISE_LUT_MASK;
  const oy = (seed * 151) & NOISE_LUT_MASK;
  const x0 = ((ix % px) + px) % px;
  const y0 = ((iy % py) + py) % py;
  const x1 = x0 + 1 === px ? 0 : x0 + 1;
  const y1 = y0 + 1 === py ? 0 : y0 + 1;
  const x0i = (x0 + ox) & NOISE_LUT_MASK;
  const x1i = (x1 + ox) & NOISE_LUT_MASK;
  const y0i = ((y0 + oy) & NOISE_LUT_MASK) << 8;
  const y1i = ((y1 + oy) & NOISE_LUT_MASK) << 8;
  const a = NOISE_LUT[y0i + x0i];
  const b = NOISE_LUT[y0i + x1i];
  const c = NOISE_LUT[y1i + x0i];
  const d = NOISE_LUT[y1i + x1i];
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function tileNoise(u: number, v: number, period: number, seed: number): number {
  return tileNoise2(u, v, period, period, seed);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

interface ProceduralSample {
  r: number; // 0..1 (sRGB-encoded albedo)
  g: number;
  b: number;
  height: number; // 0..1
  roughness: number; // 0..1
  metalness: number; // 0..1
  ao: number; // 0..1
}

type ProceduralSampler = (
  u: number,
  v: number,
  px: number,
  py: number,
  out: ProceduralSample,
) => void;

/** Build a monomorphic per-category sampler once (keeps the switch out of the pixel loop). */
function createProceduralSampler(category: PbrCategory): ProceduralSampler {
  switch (category) {
    case 'asphalt':
      return (u, v, px, py, out) => {
      // Wave 12: warm-grey oxidation (R-B +4 sRGB) around luma ~0.24 for roadShader.
      const n1 = tileNoise(u, v, 4, 3);
      const n2 = tileNoise(u, v, 32, 11);
      const patch = smoothstep(0.56, 0.78, n1);
      const g1 = hashInt(px, py, 23);
      const g2 = hashInt(px >> 1, py >> 1, 31);
      const g4 = hashInt(px >> 2, py >> 2, 37);
      const micro = (g1 - 0.5) * 0.58 + (g2 - 0.5) * 0.42;
      const chip = smoothstep(0.82, 0.97, g2);
      const chip2 = smoothstep(0.86, 0.98, g4 * 0.65 + g2 * 0.35);
      const pit = smoothstep(0.87, 0.99, g1 * 0.55 + g2 * 0.45);
      const base =
        0.168 +
        n1 * 0.066 +
        n2 * 0.048 +
        micro * 0.075 +
        (g4 - 0.5) * 0.025 +
        patch * 0.022 +
        chip * 0.075 +
        chip2 * 0.045 -
        pit * 0.075;
      out.r = base * 1.045;
      out.g = base * 1.020;
      out.b = base * 0.982;
      out.height = clamp01(
        0.18 +
          n1 * 0.2 +
          n2 * 0.22 +
          (g4 - 0.5) * 0.1 +
          micro * 0.055 +
          chip * 0.12 +
          chip2 * 0.08 -
          pit * 0.22,
      );
      out.roughness = clamp01(
        0.951 +
          (n2 - 0.5) * 0.09 +
          (n1 - 0.5) * 0.05 +
          micro * 0.055 -
          chip * 0.1 -
          chip2 * 0.06 +
          pit * 0.07 -
          patch * 0.02,
      );
      out.metalness = 0;
      out.ao = clamp01(
        1 -
          patch * 0.06 -
          pit * 0.08 -
          Math.max(0, -micro) * 0.025 -
          chip2 * 0.01,
      );
      return;
      };
    case 'sidewalk':
      return (u, v, px, py, out) => {
      // Wave 12: 红灰相间透水荷兰砖 — 200x100 mm (2:1) red/grey running-bond pavers
      // with 3-5 mm sand joints (#5F5D5C) and porous mineral speckle.
      const cols = 4;
      const rows = 8;
      const row = Math.floor(v * rows);
      const off = (row & 1) * 0.5;
      const uu = u * cols + off;
      const colRaw = Math.floor(uu);
      const col = ((colRaw % cols) + cols) % cols;
      const cx = uu - colRaw;
      const cy = v * rows - row;
      const dx = Math.min(cx, 1 - cx) / cols;
      const dy = Math.min(cy, 1 - cy) / rows;
      const edge = Math.min(dx, dy);
      const jointHalf = 0.0028;
      const bevelW = 0.0042;
      const chamfer = clamp01((edge - jointHalf) / bevelW);
      const topEdge = jointHalf + bevelW;
      const rimDist = Math.abs(edge - topEdge) / (bevelW * 0.9);
      const rim = rimDist < 1 ? (1 - rimDist) * (1 - rimDist) : 0;
      const tileHash = hashInt(col, row, 3);
      const tileHash2 = (tileHash * 1.73) % 1;
      const isRed = ((col + row) & 1) === 0;
      const mottle = tileNoise(u, v, 16, 5);
      const g1 = hashInt(px, py, 101);
      const g2 = hashInt(px >> 1, py >> 1, 113);
      const sandNoise = g2 * 0.6 + g1 * 0.4;
      const micro = (g1 - 0.5) * 0.62 + (g2 - 0.5) * 0.38;
      const pore = smoothstep(0.87, 0.98, g1);
      const sandFleck = smoothstep(0.88, 0.98, g2);
      const mixT = clamp01(
        0.2 + tileHash * 0.55 + (tileHash2 - 0.5) * 0.2 + (mottle - 0.5) * 0.2,
      );
      let plateR: number;
      let plateG: number;
      let plateB: number;
      let plateRoughBase: number;
      if (isRed) {
        // weathered terracotta red #B87A62 .. #C78C74
        plateR = 0.7216 + (0.7804 - 0.7216) * mixT;
        plateG = 0.4784 + (0.549 - 0.4784) * mixT;
        plateB = 0.3843 + (0.4549 - 0.3843) * mixT;
        plateRoughBase = 0.8 + tileHash * 0.06;
      } else {
        // warm slate-grey #9E9893 .. #ACA5A0
        plateR = 0.6196 + (0.6745 - 0.6196) * mixT;
        plateG = 0.5961 + (0.6471 - 0.5961) * mixT;
        plateB = 0.5765 + (0.6275 - 0.5765) * mixT;
        plateRoughBase = 0.835 + tileHash2 * 0.055;
      }
      const speckle = micro * 0.045 - pore * 0.035 + sandFleck * 0.03 + rim * 0.025;
      plateR = clamp01(plateR + speckle);
      plateG = clamp01(plateG + speckle);
      plateB = clamp01(plateB + speckle);
      const jointR = 0.3725 + (sandNoise - 0.5) * 0.05;
      const jointG = 0.3647 + (sandNoise - 0.5) * 0.05;
      const jointB = 0.3608 + (sandNoise - 0.5) * 0.045;
      out.r = jointR + (plateR - jointR) * chamfer;
      out.g = jointG + (plateG - jointG) * chamfer;
      out.b = jointB + (plateB - jointB) * chamfer;
      const jointH = 0.14 + sandNoise * 0.04;
      const plateH =
        0.77 +
        (tileHash - 0.5) * 0.05 +
        (mottle - 0.5) * 0.04 +
        micro * 0.02 +
        rim * 0.03 -
        pore * 0.05;
      out.height = clamp01(jointH + (plateH - jointH) * chamfer);
      const plateRough = clampRange(
        plateRoughBase + (mottle - 0.5) * 0.03 + micro * 0.04 - sandFleck * 0.03 + pore * 0.06,
        0.72,
        0.93,
      );
      const jointRough = 0.95 + sandNoise * 0.02;
      out.roughness = clamp01(jointRough + (plateRough - jointRough) * chamfer);
      const jointAO = 0.72 + sandNoise * 0.035;
      const plateAO = 1 - pore * 0.045;
      out.ao = clamp01(jointAO + (plateAO - jointAO) * chamfer);
      out.metalness = 0;
      return;
      };
    case 'plaster':
      return (u, v, px, py, out) => {
      // Wave 12: 米黄真石漆 / cement mortar — cream-stone #cfc0ac..#d2c1b0 (CCT ~5400 K),
      // fine mineral paint speckle (±12-16 Y), subtle control-joint scoring.
      const n1 = tileNoise(u, v, 4, 3);
      const streaks = tileNoise2(u, v, 16, 4, 7);
      const mottle = 0.5 + (n1 - 0.5) * 0.55 + (streaks - 0.5) * 0.45;
      const g1 = hashInt(px, py, 19);
      const g2 = hashInt(px >> 1, py >> 1, 23);
      const speck = (g1 - 0.5) * 0.6 + (g2 - 0.5) * 0.4;
      const agg = smoothstep(0.86, 0.98, g2);
      const pit = smoothstep(0.87, 0.99, g1);
      const scoreDist = Math.min(
        u,
        1 - u,
        Math.abs(u - 0.5),
        v,
        1 - v,
        Math.abs(v - 0.5),
      );
      const score = 1 - clamp01((scoreDist - 0.0025) / 0.0035);
      const tone =
        0.824 +
        (n1 - 0.5) * 0.09 +
        (streaks - 0.5) * 0.05 +
        (mottle - 0.5) * 0.03 +
        speck * 0.115 +
        agg * 0.03 -
        pit * 0.06 -
        score * 0.12;
      out.r = clamp01(tone);
      out.g = clamp01(tone * 0.923);
      out.b = clamp01(tone * 0.836);
      out.height = clamp01(
        0.5 +
          (n1 - 0.5) * 0.34 +
          (streaks - 0.5) * 0.2 +
          (mottle - 0.5) * 0.16 +
          speck * 0.055 +
          agg * 0.07 -
          pit * 0.3 -
          score * 0.38,
      );
      out.roughness = clampRange(
        0.91 +
          (n1 - 0.5) * 0.03 +
          (streaks - 0.5) * 0.02 +
          (mottle - 0.5) * 0.02 +
          speck * 0.025 -
          agg * 0.025 +
          pit * 0.04 +
          score * 0.025,
        0.88,
        0.94,
      );
      out.metalness = 0;
      out.ao = clamp01(1 - pit * 0.12 - agg * 0.025 - score * 0.12);
      return;
      };
    case 'old_tiles':
      return (u, v, px, py, out) => {
      // Wave 12: 90s-10s 白条瓷砖 — 240x60 mm (4:1) stacked white strip ceramic tiles,
      // glazed #b7b2b0..#cfc9c0 (roughness 0.42-0.55), matte grout #8d8987..#9a948c.
      const cols = 4;
      const rows = 16;
      const row = Math.floor(v * rows);
      const col = Math.floor(u * cols);
      const cx = u * cols - col;
      const cy = v * rows - row;
      const dx = Math.min(cx, 1 - cx) / cols;
      const dy = Math.min(cy, 1 - cy) / rows;
      const edge = Math.min(dx, dy);
      const groutHalf = 0.0023;
      const bevelW = 0.0035;
      const chamfer = clamp01((edge - groutHalf) / bevelW);
      const topEdge = groutHalf + bevelW;
      const rimDist = Math.abs(edge - topEdge) / (bevelW * 0.9);
      const rim = rimDist < 1 ? (1 - rimDist) * (1 - rimDist) : 0;
      const tileHash = hashInt(col, row, 3);
      const stain = tileNoise2(u, v, 8, 2, 5);
      const hP = hashInt(px, py, 29);
      const grimeNoise = hashInt(px >> 1, py >> 1, 23) * 0.65 + hP * 0.35;
      const micro = (hP - 0.5) * 2;
      const mixT = clamp01(0.1 + tileHash * 0.5 + (stain - 0.5) * 0.35);
      const weather = 0.95 + (stain - 0.5) * 0.1;
      let faceR = 0.7176 + (0.8118 - 0.7176) * mixT;
      let faceG = 0.698 + (0.7882 - 0.698) * mixT;
      let faceB = 0.6902 + (0.7529 - 0.6902) * mixT;
      faceR = clamp01(faceR * weather + micro * 0.006);
      faceG = clamp01(faceG * weather + micro * 0.006);
      faceB = clamp01(faceB * weather + micro * 0.006);
      const groutT = clamp01(0.2 + grimeNoise * 0.6 + (stain - 0.5) * 0.3);
      const groutR = 0.553 + (0.604 - 0.553) * groutT;
      const groutG = 0.537 + (0.58 - 0.537) * groutT;
      const groutB = 0.529 + (0.549 - 0.529) * groutT;
      out.r = groutR + (faceR - groutR) * chamfer;
      out.g = groutG + (faceG - groutG) * chamfer;
      out.b = groutB + (faceB - groutB) * chamfer;
      const faceH = 0.76 + (tileHash - 0.5) * 0.02 + micro * 0.008 + rim * 0.025;
      const groutH = 0.14 + grimeNoise * 0.03;
      out.height = clamp01(groutH + (faceH - groutH) * chamfer);
      const faceRough = clampRange(
        0.435 + tileHash * 0.08 + (stain - 0.5) * 0.04 + micro * 0.015,
        0.42,
        0.55,
      );
      const groutRough = clampRange(0.885 + grimeNoise * 0.04, 0.85, 0.92);
      out.roughness = clamp01(groutRough + (faceRough - groutRough) * chamfer);
      out.metalness = 0;
      const faceAO = 1 - (1 - chamfer) * 0.02;
      const groutAO = 0.72 + grimeNoise * 0.04;
      out.ao = clamp01(groutAO + (faceAO - groutAO) * chamfer);
      return;
      };
    case 'corrugated_iron':
      return (u, v, px, py, out) => {
      // Wave 12: weathered Yutai cobalt-slate blue color-steel #586b8a..#606e87,
      // roughness 0.55-0.68, sinusoidal corrugation normal/AO.
      const ribs = 14;
      const rib = 0.5 + 0.5 * Math.sin(u * ribs * Math.PI * 2);
      const streak = tileNoise2(u, v, 16, 2, 3);
      const ding = hashInt(px >> 1, py >> 1, 7);
      const mixT = clamp01(0.25 + streak * 0.55 + (ding - 0.5) * 0.25);
      const baseR = 0.3451 + (0.3765 - 0.3451) * mixT;
      const baseG = 0.4196 + (0.4314 - 0.4196) * mixT;
      const baseB = 0.5412 + (0.5294 - 0.5412) * mixT;
      const shade =
        (0.86 + 0.26 * rib) * (1.0 + (streak - 0.5) * 0.12 + (ding - 0.5) * 0.04);
      out.r = clamp01(baseR * shade);
      out.g = clamp01(baseG * shade);
      out.b = clamp01(baseB * shade);
      out.height = clamp01(rib * 0.92 + (streak - 0.5) * 0.04 + (ding - 0.5) * 0.03);
      out.roughness = clampRange(
        0.615 + (streak - 0.5) * 0.1 + (rib - 0.5) * 0.03,
        0.55,
        0.68,
      );
      out.metalness = 0.55;
      out.ao = clamp01(0.8 + rib * 0.2 + (streak - 0.5) * 0.04);
      return;
      };
    case 'roof_tiles':
      return (u, v, px, py, out) => {
      // Wave 12: weathered dark-red oxide-crimson roof tiles #79403c..#7a3f34.
      const cols = 10;
      const rows = 6;
      const row = Math.floor(v * rows);
      const off = (row % 2) * 0.5;
      const wrapped = (((u * cols + off) % cols) + cols) % cols;
      const col = Math.floor(wrapped);
      const fx = wrapped - col;
      const fy = v * rows - row;
      const tileHash = hashInt(col, row, 5);
      const weather = (tileHash * 1.37) % 1;
      const curved = Math.sin(fx * Math.PI);
      const overlap = smoothstep(0, 0.14, fy);
      const toneMix = tileHash;
      const baseR = 0.4745 + (0.4784 - 0.4745) * toneMix;
      const baseG = 0.251 + (0.2471 - 0.251) * toneMix;
      const baseB = 0.2353 + (0.2039 - 0.2353) * toneMix;
      const shade =
        (0.84 + 0.25 * curved) *
        (0.8 + 0.215 * overlap) *
        (1.0 + (weather - 0.5) * 0.12);
      out.r = clamp01(baseR * shade);
      out.g = clamp01(baseG * shade);
      out.b = clamp01(baseB * shade);
      out.height = clamp01(
        curved * 0.58 + fy * 0.28 + (tileHash - 0.5) * 0.02 + (weather - 0.5) * 0.02,
      );
      out.roughness = clamp01(
        0.8 + tileHash * 0.08 + (weather - 0.5) * 0.04,
      );
      out.metalness = 0;
      out.ao = clamp01(0.72 + overlap * 0.28 - (1 - overlap) * 0.03);
      return;
      };
    case 'stone_wall':
      return (u, v, px, py, out) => {
      // Wave 12: 水刷石 washed-stone aggregate + scored shopfront concrete apron —
      // warm-grey #9c9a98..#a39e9b (R-B +6..+8), dust-filled joints #807C79.
      const cols = 4;
      const rows = 4;
      const uu = u * cols;
      const vv = v * rows;
      const colRaw = Math.floor(uu);
      const rowRaw = Math.floor(vv);
      const col = ((colRaw % cols) + cols) % cols;
      const row = ((rowRaw % rows) + rows) % rows;
      const fx = uu - colRaw;
      const fy = vv - rowRaw;
      const dx = Math.min(fx, 1 - fx) / cols;
      const dy = Math.min(fy, 1 - fy) / rows;
      const edge = Math.min(dx, dy);
      const jointHalf = 0.0048;
      const bevelW = 0.0048;
      const chamfer = clamp01((edge - jointHalf) / bevelW);
      const topEdge = jointHalf + bevelW;
      const rimDist = Math.abs(edge - topEdge) / (bevelW * 0.9);
      const rim = rimDist < 1 ? (1 - rimDist) * (1 - rimDist) : 0;
      const blockHash = hashInt(col, row, 11);
      const mottle = tileNoise(u, v, 16, 23);
      const d1 = hashInt(px, py, 47);
      const d2 = hashInt(px >> 1, py >> 1, 53);
      const jointNoise = d2;
      const grain = (d1 - 0.5) * 0.6 + (d2 - 0.5) * 0.4;
      const darkPock = smoothstep(0.86, 0.98, d1);
      const lightPock = smoothstep(0.87, 0.98, d2);
      const panelTone =
        0.62 +
        (blockHash - 0.5) * 0.04 +
        (mottle - 0.5) * 0.05 +
        grain * 0.04 +
        lightPock * 0.04 -
        darkPock * 0.07 +
        rim * 0.025;
      const panelR = panelTone * 1.026;
      const panelG = panelTone;
      const panelB = panelTone * 0.981;
      const jointR = 0.502 + (jointNoise - 0.5) * 0.05;
      const jointG = 0.486 + (jointNoise - 0.5) * 0.05;
      const jointB = 0.475 + (jointNoise - 0.5) * 0.045;
      out.r = clamp01(jointR + (panelR - jointR) * chamfer);
      out.g = clamp01(jointG + (panelG - jointG) * chamfer);
      out.b = clamp01(jointB + (panelB - jointB) * chamfer);
      const jointH = 0.1 + jointNoise * 0.04;
      const panelH =
        0.67 +
        (mottle - 0.5) * 0.12 +
        (blockHash - 0.5) * 0.04 +
        lightPock * 0.015 -
        darkPock * 0.025 +
        grain * 0.02 +
        rim * 0.03;
      out.height = clamp01(jointH + (panelH - jointH) * chamfer);
      const panelRough = clampRange(
        0.895 +
          (blockHash - 0.5) * 0.04 +
          (mottle - 0.5) * 0.05 +
          grain * 0.03 -
          lightPock * 0.04 +
          darkPock * 0.06,
        0.82,
        0.95,
      );
      const jointRough = 0.95 + jointNoise * 0.03;
      out.roughness = clamp01(jointRough + (panelRough - jointRough) * chamfer);
      out.metalness = 0;
      const jointAO = 0.66 + jointNoise * 0.05;
      const panelAO = clamp01(0.95 + blockHash * 0.04 - darkPock * 0.05 - lightPock * 0.01);
      out.ao = clamp01(jointAO + (panelAO - jointAO) * chamfer);
      return;
      };
  }
}

function allocateProceduralTexture(
  size: number,
  data: Uint8Array,
  colorSpace: THREE.ColorSpace,
  anisotropy: number,
): THREE.Texture {
  let texture: THREE.Texture;
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const img = ctx.createImageData(size, size);
      img.data.set(data);
      ctx.putImageData(img, 0, 0);
      texture = new THREE.CanvasTexture(canvas);
    } else {
      texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
    }
  } else {
    texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  }
  texture.name = 'procedural-pbr-fallback';
  texture.colorSpace = colorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = anisotropy;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

interface ProceduralMapBuffers {
  size: number;
  diffuse: Uint8Array;
  normal: Uint8Array;
  arm: Uint8Array;
}

/** Normal-map height gradient multiplier per category (bevel-aware). */
const PROCEDURAL_NORMAL_STRENGTH: Record<PbrCategory, number> = {
  asphalt: 2.0,
  sidewalk: 0.45,
  plaster: 3.0,
  old_tiles: 0.3,
  corrugated_iron: 3.8,
  roof_tiles: 4.0,
  stone_wall: 0.5,
};

/**
 * Deterministic procedural PBR maps for one category, generated in a single
 * sampling pass (diffuse + ARM + height), then normal map derived from the
 * height buffer with wrap-around central differences.
 */
function generateProceduralBuffers(category: PbrCategory, size: number): ProceduralMapBuffers {
  const count = size * size;
  const diffuse = new Uint8Array(count * 4);
  const normal = new Uint8Array(count * 4);
  const arm = new Uint8Array(count * 4);
  // Packed RGBA writes (little-endian platforms: all WebGL targets).
  const diffuse32 = new Uint32Array(diffuse.buffer);
  const normal32 = new Uint32Array(normal.buffer);
  const arm32 = new Uint32Array(arm.buffer);
  const heights = new Float32Array(count);
  const sampler = createProceduralSampler(category);
  const sample: ProceduralSample = {
    r: 0,
    g: 0,
    b: 0,
    height: 0,
    roughness: 0,
    metalness: 0,
    ao: 0,
  };

  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    const rowBase = y * size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      sampler(u, v, x, y, sample);
      const i = rowBase + x;
      const rB = (sample.r * 255 + 0.5) | 0;
      const gB = (sample.g * 255 + 0.5) | 0;
      const bB = (sample.b * 255 + 0.5) | 0;
      const aoB = (sample.ao * 255 + 0.5) | 0;
      const roB = (sample.roughness * 255 + 0.5) | 0;
      const meB = (sample.metalness * 255 + 0.5) | 0;
      diffuse32[i] = (255 << 24) | (bB << 16) | (gB << 8) | rB;
      arm32[i] = (255 << 24) | (meB << 16) | (roB << 8) | aoB;
      heights[i] = sample.height;
    }
  }

  const strength = PROCEDURAL_NORMAL_STRENGTH[category] * size * 0.02;
  for (let y = 0; y < size; y++) {
    const yCur = y * size;
    const yPrev = (y === 0 ? size - 1 : y - 1) * size;
    const yNext = (y === size - 1 ? 0 : y + 1) * size;
    for (let x = 0; x < size; x++) {
      const xPrev = x === 0 ? size - 1 : x - 1;
      const xNext = x === size - 1 ? 0 : x + 1;
      const hL = heights[yCur + xPrev];
      const hR = heights[yCur + xNext];
      const hD = heights[yPrev + x];
      const hU = heights[yNext + x];
      const nx = -(hR - hL) * strength;
      const ny = -(hU - hD) * strength;
      const invLen = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      const xB = ((nx * invLen * 0.5 + 0.5) * 255 + 0.5) | 0;
      const yB = ((ny * invLen * 0.5 + 0.5) * 255 + 0.5) | 0;
      const zB = ((invLen * 0.5 + 0.5) * 255 + 0.5) | 0;
      normal32[yCur + x] = (255 << 24) | (zB << 16) | (yB << 8) | xB;
    }
  }

  return { size, diffuse, normal, arm };
}

// ---------------------------------------------------------------------------
// Shader patches used by the preset factory
// ---------------------------------------------------------------------------

const WORLD_VARYING_DECL = /* glsl */ `
varying vec3 vYutaiPbrWorldPos;
`;

const WORLD_VARYING_VERTEX_BODY = /* glsl */ `
	{
		vec4 yutaiPbrWorld = vec4( transformed, 1.0 );
		#ifdef USE_INSTANCING
			yutaiPbrWorld = instanceMatrix * yutaiPbrWorld;
		#endif
		yutaiPbrWorld = modelMatrix * yutaiPbrWorld;
		vYutaiPbrWorldPos = yutaiPbrWorld.xyz;
	}
`;

const WORLD_VARYING_MARKER = 'vYutaiPbrWorldPos';

function addWorldVarying(shader: { vertexShader: string; fragmentShader: string }): void {
  if (!shader.vertexShader.includes(WORLD_VARYING_MARKER)) {
    if (shader.vertexShader.includes('#include <common>')) {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <common>',
        `#include <common>\n${WORLD_VARYING_DECL}`,
      );
    }
    if (shader.vertexShader.includes('#include <project_vertex>')) {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <project_vertex>',
        `#include <project_vertex>\n${WORLD_VARYING_VERTEX_BODY}`,
      );
    }
  }
  if (
    !shader.fragmentShader.includes(WORLD_VARYING_MARKER) &&
    shader.fragmentShader.includes('#include <common>')
  ) {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>\n${WORLD_VARYING_DECL}`,
    );
  }
}

/**
 * 老瓷砖外墙：在每个楼层窗台下方（约 3 m 周期）叠加沿墙面向下的纵向污渍压暗。
 * 世界坐标驱动，因此在任意建筑立面上自动对齐，无需额外 UV。
 */
const OLD_TILES_STAIN_FRAGMENT = /* glsl */ `
	{
		float yutaiTilesU = vYutaiPbrWorldPos.x + vYutaiPbrWorldPos.z * 0.83;
		float yutaiStreak1 = sin( yutaiTilesU * 19.0 + sin( yutaiTilesU * 4.7 ) * 2.1 );
		float yutaiStreak2 = sin( yutaiTilesU * 47.0 + sin( yutaiTilesU * 9.3 ) * 1.3 );
		float yutaiStreak = smoothstep( 0.05, 0.95, 0.5 + 0.5 * ( yutaiStreak1 * 0.68 + yutaiStreak2 * 0.32 ) );

		float yutaiFloorRel = fract( vYutaiPbrWorldPos.y / 3.02 );
		// just below the window sill, fading downward
		float yutaiBelowSill = ( 1.0 - smoothstep( 0.0, 0.42, yutaiFloorRel ) ) *
			smoothstep( -0.015, 0.025, yutaiFloorRel );
		float yutaiDrip = yutaiBelowSill * ( 0.32 + 0.68 * yutaiStreak );

		float yutaiGrime = 0.5 + 0.5 * sin( vYutaiPbrWorldPos.y * 0.71 + yutaiTilesU * 1.63 );
		float yutaiDarken = 1.0 - clamp( yutaiDrip * 0.36 + yutaiGrime * 0.045, 0.0, 0.44 );
		diffuseColor.rgb *= yutaiDarken;
		// damp grey-green algae tint inside the stain streaks
		diffuseColor.rgb = mix(
			diffuseColor.rgb,
			diffuseColor.rgb * vec3( 0.8, 0.85, 0.76 ),
			yutaiDrip * 0.45
		);
	}
`;

const OLD_TILES_STAIN_CACHE_KEY = 'yutai-old-tiles-stain-v1';

function injectOldTileStains(material: THREE.MeshStandardMaterial): void {
  const previous = material.onBeforeCompile;
  const previousCacheKey = material.customProgramCacheKey
    ? material.customProgramCacheKey.call(material)
    : '';
  material.onBeforeCompile = (shader, renderer) => {
    previous.call(material, shader, renderer);
    addWorldVarying(shader);
    if (shader.fragmentShader.includes('#include <color_fragment>')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <color_fragment>',
        `#include <color_fragment>\n${OLD_TILES_STAIN_FRAGMENT}`,
      );
    }
  };
  material.customProgramCacheKey = () => `${previousCacheKey}::${OLD_TILES_STAIN_CACHE_KEY}`;
}

/** 西支河驳岸：0~0.35 m 湿水线压暗 + 降低粗糙度（水渍反光）。 */
const STONE_WALL_WET_COLOR_FRAGMENT = /* glsl */ `
	{
		float yutaiWetWave = 0.055 * sin( ( vYutaiPbrWorldPos.x + vYutaiPbrWorldPos.z ) * 2.3 );
		yutaiWetMask = 1.0 - smoothstep( 0.35, 0.58, vYutaiPbrWorldPos.y + yutaiWetWave );
		diffuseColor.rgb = mix(
			diffuseColor.rgb,
			diffuseColor.rgb * vec3( 0.42, 0.45, 0.4 ),
			yutaiWetMask
		);
	}
`;

const STONE_WALL_WET_ROUGHNESS_FRAGMENT = /* glsl */ `
	roughnessFactor = mix( roughnessFactor, roughnessFactor * 0.38, yutaiWetMask );
`;

const STONE_WALL_WETLINE_CACHE_KEY = 'yutai-stone-wall-wetline-v1';

function injectStoneWallWetLine(material: THREE.MeshStandardMaterial): void {
  const previous = material.onBeforeCompile;
  const previousCacheKey = material.customProgramCacheKey
    ? material.customProgramCacheKey.call(material)
    : '';
  material.onBeforeCompile = (shader, renderer) => {
    previous.call(material, shader, renderer);
    addWorldVarying(shader);
    if (shader.fragmentShader.includes('void main() {')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        'void main() {',
        'void main() {\n\tfloat yutaiWetMask = 0.0;',
      );
    }
    if (shader.fragmentShader.includes('#include <color_fragment>')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <color_fragment>',
        `#include <color_fragment>\n${STONE_WALL_WET_COLOR_FRAGMENT}`,
      );
    }
    if (shader.fragmentShader.includes('#include <roughnessmap_fragment>')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>\n${STONE_WALL_WET_ROUGHNESS_FRAGMENT}`,
      );
    }
  };
  material.customProgramCacheKey = () => `${previousCacheKey}::${STONE_WALL_WETLINE_CACHE_KEY}`;
}

// ---------------------------------------------------------------------------
// PBR Library
// ---------------------------------------------------------------------------

function resolveDefaultBaseUrl(): string {
  const env = (import.meta as unknown as { env?: { BASE_URL?: string } }).env;
  const base = env?.BASE_URL ?? '/';
  const prefix = base.endsWith('/') ? base : `${base}/`;
  return `${prefix}assets/pbr/`;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
}

function variantColor(category: PbrCategory, variant?: MaterialVariant): string | undefined {
  if (!variant) return undefined;
  if (category === 'sidewalk') {
    if (variant === 'dutch-brick') return YUTAI_COLORS.dutchBrick;
    if (variant === 'granite') return YUTAI_COLORS.granite;
  }
  if (category === 'roof_tiles') {
    if (variant === 'red') return YUTAI_COLORS.redTile;
    if (variant === 'grey') return YUTAI_COLORS.greyTile;
  }
  return undefined;
}

function normalizeRepeat(repeat: MaterialFactoryOptions['repeat']): [number, number] {
  if (repeat === undefined) return [1, 1];
  if (typeof repeat === 'number') {
    return Number.isFinite(repeat) ? [repeat, repeat] : [1, 1];
  }
  const ru = repeat[0] ?? 1;
  const rv = repeat[1] ?? 1;
  return [Number.isFinite(ru) ? ru : 1, Number.isFinite(rv) ? rv : 1];
}

function normalizeOffset(offset: MaterialFactoryOptions['offset']): [number, number] {
  if (offset === undefined) return [0, 0];
  const ou = offset[0] ?? 0;
  const ov = offset[1] ?? 0;
  return [Number.isFinite(ou) ? ou : 0, Number.isFinite(ov) ? ov : 0];
}

/** Equirectangular HDR/fallback environments are always linear data, never sRGB. */
function configureEnvironmentTexture(texture: THREE.Texture, name: string): void {
  texture.name = name;
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.needsUpdate = true;
}

/** Fallback equirectangular sky used when the 1K HDR cannot be loaded. */
function createFallbackEnvironmentTexture(): THREE.DataTexture {
  const width = 64;
  const height = 32;
  const data = new Float32Array(width * height * 4);
  const zenith = new THREE.Color('#5E8FC9');
  const horizon = new THREE.Color('#DCE5EC');
  const ground = new THREE.Color('#7A7C7A');
  const tmp = new THREE.Color();
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height; // 0 bottom .. 1 top
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (v >= 0.5) {
        const t = (v - 0.5) * 2;
        tmp.copy(horizon).lerp(zenith, Math.pow(t, 0.65));
      } else {
        const t = (0.5 - v) * 2;
        tmp.copy(horizon).lerp(ground, Math.pow(t, 0.6));
      }
      data[o] = tmp.r * 1.2;
      data[o + 1] = tmp.g * 1.2;
      data[o + 2] = tmp.b * 1.2;
      data[o + 3] = 1;
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  configureEnvironmentTexture(tex, 'fallback-sky-equirect');
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  return tex;
}

export class PbrLibrary {
  readonly baseUrl: string;
  readonly fogUniforms: FogUniforms;
  readonly manifestUrl: string;

  private readonly renderer: THREE.WebGLRenderer | null;
  private readonly loadEnvironment: boolean;
  private readonly anisotropy: number;
  private readonly proceduralSize: number;
  private readonly textureLoader = new THREE.TextureLoader();
  private readonly ownedTextures = new Set<THREE.Texture>();
  private readonly sets = new Map<PbrCategory, PbrTextureSet>();
  private readonly proceduralCache = new Map<string, THREE.Texture>();
  private readonly variantTextureCache = new Map<string, THREE.Texture>();
  private readonly urlCache = new Map<string, Promise<THREE.Texture | null>>();
  private manifest: PbrManifest | null = null;
  private envTexture: THREE.Texture | null = null;
  private loadPromise: Promise<this> | null = null;
  private loaded = false;

  constructor(renderer: THREE.WebGLRenderer | null = null, options: PbrLibraryOptions = {}) {
    this.renderer = renderer ?? options.renderer ?? null;
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? resolveDefaultBaseUrl());
    this.manifestUrl = options.manifestUrl ?? `${this.baseUrl}manifest.json`;
    this.fogUniforms = options.fogUniforms ?? getDefaultFogUniforms();
    this.loadEnvironment = options.loadEnvironment ?? true;
    this.anisotropy = this.resolveAnisotropy(options.anisotropy);
    this.proceduralSize = Math.max(64, Math.min(1024, options.proceduralSize ?? DEFAULT_PROCEDURAL_SIZE));
  }

  private getRendererMaxAnisotropy(): number | null {
    try {
      const capabilities = this.renderer?.capabilities;
      if (capabilities && typeof capabilities.getMaxAnisotropy === 'function') {
        const max = capabilities.getMaxAnisotropy();
        if (Number.isFinite(max)) {
          return Math.max(1, Math.floor(max));
        }
      }
    } catch {
      /* ignore – fall back to a conservative default */
    }
    return null;
  }

  private detectAnisotropy(): number {
    const hardwareMax = this.getRendererMaxAnisotropy();
    if (hardwareMax !== null) return Math.min(16, hardwareMax);
    return 8;
  }

  private resolveAnisotropy(requested?: number): number {
    let base: number;
    if (requested === undefined || Number.isNaN(requested)) {
      base = this.detectAnisotropy();
    } else {
      base = Math.floor(requested);
    }
    let anisotropy = Math.min(16, Math.max(1, base));
    const hardwareMax = this.getRendererMaxAnisotropy();
    if (hardwareMax !== null) {
      anisotropy = Math.min(anisotropy, hardwareMax);
    }
    return Math.max(1, anisotropy);
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  /** Load manifest, 1K PBR maps, and the 1K sky HDR. Never rejects. */
  loadAll(): Promise<this> {
    if (!this.loadPromise) {
      this.loadPromise = this.doLoadAll().catch((err) => {
        console.warn('[pbr] loadAll failed, using procedural fallbacks:', err);
        this.loaded = true;
        return this;
      });
    }
    return this.loadPromise;
  }

  private async doLoadAll(): Promise<this> {
    this.manifest = await this.fetchManifest();

    await Promise.all(
      PBR_CATEGORIES.map(async (category) => {
        const entry = this.manifest?.textures?.[category];
        const diffuseFile =
          entry?.maps?.diffuse?.file ?? `${category}/${category}_diffuse_1k.jpg`;
        const normalFile = entry?.maps?.normal?.file ?? `${category}/${category}_normal_1k.jpg`;
        const armFile = entry?.maps?.arm?.file ?? `${category}/${category}_arm_1k.jpg`;

        const [diffuse, normal, arm] = await Promise.all([
          this.tryLoadTexture(`${this.baseUrl}${diffuseFile}`, 'diffuse'),
          this.tryLoadTexture(`${this.baseUrl}${normalFile}`, 'normal'),
          this.tryLoadTexture(`${this.baseUrl}${armFile}`, 'arm'),
        ]);

        this.registerSet(category, diffuse, normal, arm, entry?.assetId);
      }),
    );

    if (this.loadEnvironment) {
      await this.loadSky();
    }

    this.loaded = true;
    return this;
  }

  private async fetchManifest(): Promise<PbrManifest | null> {
    if (typeof fetch !== 'function') return null;
    try {
      const res = await fetch(this.manifestUrl, { cache: 'no-cache' });
      if (!res.ok) return null;
      return (await res.json()) as PbrManifest;
    } catch {
      return null;
    }
  }

  private configureTexture(texture: THREE.Texture, slot: PbrMapSlot): void {
    texture.name = texture.name || `pbr-${slot}`;
    texture.colorSpace = slot === 'diffuse' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.anisotropy = this.anisotropy;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = true;
    texture.channel = 0;
    texture.needsUpdate = true;
  }

  private tryLoadTexture(url: string, slot: PbrMapSlot): Promise<THREE.Texture | null> {
    const cached = this.urlCache.get(url);
    if (cached) return cached;
    const pending = (async (): Promise<THREE.Texture | null> => {
      try {
        const texture = await this.textureLoader.loadAsync(url);
        this.configureTexture(texture, slot);
        this.ownedTextures.add(texture);
        return texture;
      } catch (err) {
        console.warn(`[pbr] texture missing, using procedural fallback: ${url}`, err);
        return null;
      }
    })();
    this.urlCache.set(url, pending);
    return pending;
  }

  private ensureProceduralTextures(category: PbrCategory): void {
    const slots: readonly PbrMapSlot[] = ['diffuse', 'normal', 'arm'];
    const missing = slots.filter((slot) => !this.proceduralCache.has(`${category}:${slot}`));
    if (missing.length === 0) return;
    const buffers = generateProceduralBuffers(category, this.proceduralSize);
    for (const slot of missing) {
      const data =
        slot === 'diffuse' ? buffers.diffuse : slot === 'normal' ? buffers.normal : buffers.arm;
      const colorSpace = slot === 'diffuse' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      const texture = allocateProceduralTexture(
        this.proceduralSize,
        data,
        colorSpace,
        this.anisotropy,
      );
      this.proceduralCache.set(`${category}:${slot}`, texture);
      this.ownedTextures.add(texture);
    }
  }

  private getProcedural(category: PbrCategory, slot: PbrMapSlot): THREE.Texture {
    const key = `${category}:${slot}`;
    const existing = this.proceduralCache.get(key);
    if (existing) return existing;
    this.ensureProceduralTextures(category);
    return this.proceduralCache.get(key)!;
  }

  private registerSet(
    category: PbrCategory,
    diffuse: THREE.Texture | null,
    normal: THREE.Texture | null,
    arm: THREE.Texture | null,
    assetId?: string,
  ): PbrTextureSet {
    const loadedCount = (diffuse ? 1 : 0) + (normal ? 1 : 0) + (arm ? 1 : 0);
    const source: PbrTextureSet['source'] =
      loadedCount === 3 ? 'pbr' : loadedCount === 0 ? 'procedural' : 'mixed';
    const set: PbrTextureSet = {
      category,
      diffuse: diffuse ?? this.getProcedural(category, 'diffuse'),
      normal: normal ?? this.getProcedural(category, 'normal'),
      arm: arm ?? this.getProcedural(category, 'arm'),
      source,
      ...(assetId ? { assetId } : {}),
    };
    this.sets.set(category, set);
    return set;
  }

  private async loadSky(): Promise<void> {
    const skyFile = this.manifest?.sky?.hdri?.file ?? 'sky/kloofendal_43d_clear_puresky_1k.hdr';
    try {
      const loader = new HDRLoader();
      const hdr = await loader.loadAsync(`${this.baseUrl}${skyFile}`);
      configureEnvironmentTexture(hdr, 'yutai-clear-sky-hdr');
      this.envTexture = hdr;
      this.ownedTextures.add(hdr);
      return;
    } catch (err) {
      console.warn('[pbr] sky HDR missing, using gradient fallback environment:', err);
    }
    this.envTexture = createFallbackEnvironmentTexture();
    this.ownedTextures.add(this.envTexture);
  }

  /** Textures for a category. Triggers procedural fallback if not loaded yet. */
  getTextures(category: PbrCategory): PbrTextureSet {
    const existing = this.sets.get(category);
    if (existing) return existing;
    return this.registerSet(category, null, null, null);
  }

  /** Equirectangular sky (HDR when available, gradient fallback otherwise). */
  getEnvironmentTexture(): THREE.Texture | null {
    return this.envTexture;
  }

  /** Alias used by scene setup code: `scene.environment = pbr.getSkyTexture()`. */
  getSkyTexture(): THREE.Texture | null {
    return this.envTexture;
  }

  hasHdrEnvironment(): boolean {
    return this.envTexture !== null && this.envTexture.name === 'yutai-clear-sky-hdr';
  }

  /** Flag the renderer's environment for a scene if an environment exists. */
  applyEnvironment(scene: THREE.Scene, intensity = 1.0): boolean {
    if (!this.envTexture) return false;
    scene.environment = this.envTexture;
    scene.environmentIntensity = intensity;
    return true;
  }

  private cloneForMaterial(
    texture: THREE.Texture,
    options: MaterialFactoryOptions,
  ): THREE.Texture {
    const [ru, rv] = normalizeRepeat(options.repeat);
    const [ou, ov] = normalizeOffset(options.offset);
    if (ru === 1 && rv === 1 && ou === 0 && ov === 0) return texture;
    const key = `${texture.uuid}|r:${ru},${rv}|o:${ou},${ov}`;
    const cached = this.variantTextureCache.get(key);
    if (cached) return cached;
    const clone = texture.clone();
    clone.colorSpace = texture.colorSpace;
    clone.anisotropy = texture.anisotropy;
    clone.minFilter = texture.minFilter;
    clone.magFilter = texture.magFilter;
    clone.generateMipmaps = texture.generateMipmaps;
    clone.wrapS = texture.wrapS;
    clone.wrapT = texture.wrapT;
    clone.channel = texture.channel;
    clone.flipY = texture.flipY;
    clone.repeat.set(ru, rv);
    clone.offset.set(ou, ov);
    clone.needsUpdate = true;
    this.variantTextureCache.set(key, clone);
    this.ownedTextures.add(clone);
    return clone;
  }

  /** Build one of the seven county-town preset materials. Never fails. */
  createMaterial(
    preset: YutaiMaterialPreset,
    options: MaterialFactoryOptions = {},
  ): THREE.MeshStandardMaterial {
    const defaults = MATERIAL_PRESETS[preset];
    const texSet = options.usePbrTextures === false
      ? this.blankSet(preset)
      : this.getTextures(preset);

    const map = this.cloneForMaterial(texSet.diffuse, options);
    const normalMap = this.cloneForMaterial(texSet.normal, options);
    const armMap = this.cloneForMaterial(texSet.arm, options);

    const color = this.resolveColor(preset, options);

    const material = new THREE.MeshStandardMaterial({
      name: options.name ?? `yutai-${preset}`,
      color: new THREE.Color(color),
      map,
      normalMap,
      roughnessMap: armMap,
      metalnessMap: armMap,
      aoMap: armMap,
      roughness: options.roughness ?? defaults.roughness,
      metalness: options.metalness ?? defaults.metalness,
      envMapIntensity: options.envMapIntensity ?? 1.0,
      side: options.side ?? THREE.FrontSide,
      transparent: options.transparent ?? false,
      opacity: options.opacity ?? 1,
      vertexColors: options.vertexColors ?? false,
      flatShading: options.flatShading ?? false,
    });

    const normalScale = options.normalScale ?? 1.0;
    material.normalScale.set(normalScale, normalScale);

    if (options.depthWrite === false) {
      material.depthWrite = false;
    }
    if (options.polygonOffset) {
      material.polygonOffset = true;
      material.polygonOffsetFactor = options.polygonOffsetFactor ?? -1;
      material.polygonOffsetUnits = options.polygonOffsetUnits ?? -1;
    }

    if (preset === 'old_tiles') injectOldTileStains(material);
    if (preset === 'stone_wall') injectStoneWallWetLine(material);

    let appliedFog: FogUniforms | null = null;
    if (options.applyFog !== false) {
      const fog = options.fogUniforms ?? this.fogUniforms;
      applyDirectionalHeightFog(material, fog);
      appliedFog = fog;
    }

    (material.userData as Record<string, unknown>)[PBR_FLAG] = {
      category: preset,
      textureSet: texSet,
      fogUniforms: appliedFog,
    } satisfies PbrMaterialInfo;

    return material;
  }

  private blankSet(category: PbrCategory): PbrTextureSet {
    return {
      category,
      diffuse: this.getProcedural(category, 'diffuse'),
      normal: this.getProcedural(category, 'normal'),
      arm: this.getProcedural(category, 'arm'),
      source: 'procedural',
    };
  }

  private resolveColor(
    category: PbrCategory,
    options: MaterialFactoryOptions,
  ): THREE.ColorRepresentation {
    if (options.color !== undefined) return options.color;
    const variant = variantColor(category, options.variant);
    if (variant !== undefined) return variant;
    if (options.vertexColors) return '#FFFFFF';
    return MATERIAL_PRESETS[category].color;
  }

  // Convenience factories -------------------------------------------------------
  createAsphaltMaterial(options: MaterialFactoryOptions = {}): THREE.MeshStandardMaterial {
    return this.createMaterial('asphalt', options);
  }

  createSidewalkMaterial(options: MaterialFactoryOptions = {}): THREE.MeshStandardMaterial {
    return this.createMaterial('sidewalk', options);
  }

  createPlasterMaterial(options: MaterialFactoryOptions = {}): THREE.MeshStandardMaterial {
    return this.createMaterial('plaster', options);
  }

  createOldTilesMaterial(options: MaterialFactoryOptions = {}): THREE.MeshStandardMaterial {
    return this.createMaterial('old_tiles', options);
  }

  createCorrugatedIronMaterial(options: MaterialFactoryOptions = {}): THREE.MeshStandardMaterial {
    return this.createMaterial('corrugated_iron', options);
  }

  createRoofTilesMaterial(options: MaterialFactoryOptions = {}): THREE.MeshStandardMaterial {
    return this.createMaterial('roof_tiles', options);
  }

  createStoneWallMaterial(options: MaterialFactoryOptions = {}): THREE.MeshStandardMaterial {
    return this.createMaterial('stone_wall', options);
  }

  /** Alias of `createMaterial` for callers that prefer explicit naming. */
  createPresetMaterial(
    preset: YutaiMaterialPreset,
    options: MaterialFactoryOptions = {},
  ): THREE.MeshStandardMaterial {
    return this.createMaterial(preset, options);
  }

  /** Read the texture/fog metadata attached to a material created here. */
  static getMaterialInfo(material: THREE.Material): PbrMaterialInfo | null {
    const info = (material.userData as Record<string, unknown>)[PBR_FLAG] as
      | PbrMaterialInfo
      | undefined;
    return info ?? null;
  }

  dispose(): void {
    for (const texture of this.ownedTextures) {
      texture.dispose();
    }
    this.ownedTextures.clear();
    this.variantTextureCache.clear();
    this.urlCache.clear();
    this.proceduralCache.clear();
    this.sets.clear();
    this.envTexture = null;
    this.manifest = null;
    this.loaded = false;
    this.loadPromise = null;
  }
}

/** Instantiate a PBR library and load all assets (never throws). */
export async function createPbrLibrary(
  renderer: THREE.WebGLRenderer | null = null,
  options: PbrLibraryOptions = {},
): Promise<PbrLibrary> {
  const library = new PbrLibrary(renderer, options);
  await library.loadAll();
  return library;
}

/** Re-export so consumers can build a matching fog bundle without another import. */
export { createFogUniforms, FOG_HEIGHT_FALLOFF };
export type { FogUniforms };
