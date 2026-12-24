import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ATMOSPHERE } from './skyAndLighting';
import {
  applyDirectionalHeightFog,
  getDefaultFogUniforms,
} from '../materials/fogPatch';

/**
 * 消除平原县城“世界尽头”穿帮的 5 层极轻远景（总计 <= 5 Draw Calls）：
 *   1. 无界城郊农田环（核心区外缘 → 5,000 m）             —— 1 Draw Call
 *      512×512 无缝 Canvas 拼布农田贴图（鱼台鱼米之乡稻麦水田 / 田埂 / 灌渠）
 *   2. 出城主干道与西支河远景延伸带（→ 3,000 m 雾灭）        —— 1 Draw Call
 *   3. 外围城郊低模剪影合并网格（1,000 m → 2,500 m）         —— 1 Draw Call（有轮廓时）
 *      2–6 层县城边缘多层住宅（平屋顶 + 女儿墙 + 楼梯间出屋面）+ 1–2 层鲁西南农宅 +
 *      蓝 / 红 / 灰彩钢顶仓棚厂房（Overture 高度驱动）；程序化立面 + 黄昏亮窗 emissive 贴图
 *   4. 鲁西南平原白杨防风林带（InstancedMesh）               —— 1 Draw Call
 *      沿拼布农田网格线种植的成簇窄长白杨带（多层树冠 + 交叉叶片剪影）
 *   5. 黄昏 / 入夜远处村落暖灯（Points，仅黄昏后显示）        —— 1 Draw Call
 *
 * 层 1 / 2 的空气透视直接复用全场的定向高度雾共享 uniform（随午后 / 黄昏 / 入夜
 * 自动变色），层 3 / 4 通过 `applyDirectionalHeightFog` 注入同一套高度雾，
 * 保证全部远景在同一色温下融入地平线雾霭。
 *
 * 坐标约定：Local ENU（米），+X = East, +Y = Up, -Z = North。
 * 核心骑行区默认 2.00 km（东西）× 2.34 km（南北），以原点为中心。
 */

/* -------------------------------------------------------------------------- */
/*  核心区与默认出口                                                             */
/* -------------------------------------------------------------------------- */

export interface CoreBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/** 核心骑行区边界（2.00 km × 2.34 km，居中于原点）。 */
export const DEFAULT_CORE_BOUNDS: CoreBounds = Object.freeze({
  minX: -1000,
  maxX: 1000,
  minZ: -1170,
  maxZ: 1170,
});

/** 远景农田环默认外半径（米）。 */
export const DEFAULT_OUTER_RADIUS = 5000;
/** 出城延伸带默认雾灭距离（米）。 */
export const DEFAULT_EXTENSION_LENGTH = 3000;

export type HorizonExitKind = 'road' | 'river';

/** 核心区边界出口点：用于把主干道 / 河道无缝延伸进远景。 */
export interface HorizonExit {
  id: string;
  /** 中文名（便于调试 / 数据来源对齐，可选）。 */
  name?: string;
  kind: HorizonExitKind;
  /** 出口点世界坐标 [x, z]（米），应位于核心区边界上。 */
  position: readonly [number, number];
  /** 朝核心区外的延伸方向 [dx, dz]（无需预先归一化）。 */
  direction: readonly [number, number];
  /** 路宽 / 河宽（米）。 */
  width: number;
  /** 延伸长度（米），默认 3000。 */
  length?: number;
}

function unitDir(dx: number, dz: number): [number, number] {
  const len = Math.hypot(dx, dz) || 1;
  return [dx / len, dz / len];
}

/** 按核心区边界生成默认出口：湖陵一路/二路、观鱼大道、鱼新一路与西支河。 */
export function createDefaultExits(bounds: CoreBounds = DEFAULT_CORE_BOUNDS): HorizonExit[] {
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cz = (bounds.minZ + bounds.maxZ) / 2;
  const halfW = (bounds.maxX - bounds.minX) / 2;
  const halfD = (bounds.maxZ - bounds.minZ) / 2;
  const xAt = (f: number): number => cx + halfW * f;
  const zAt = (f: number): number => cz + halfD * f;

  return [
    // 南北向主干道：湖陵二路
    {
      id: 'huling-2nd-south',
      name: '湖陵二路（南延）',
      kind: 'road',
      position: [xAt(-0.2), bounds.maxZ],
      direction: [0, 1],
      width: 16,
    },
    {
      id: 'huling-2nd-north',
      name: '湖陵二路（北延）',
      kind: 'road',
      position: [xAt(-0.2), bounds.minZ],
      direction: [0, -1],
      width: 16,
    },
    // 南北向主干道：湖陵一路
    {
      id: 'huling-1st-south',
      name: '湖陵一路（南延）',
      kind: 'road',
      position: [xAt(0.12), bounds.maxZ],
      direction: [0, 1],
      width: 14,
    },
    {
      id: 'huling-1st-north',
      name: '湖陵一路（北延）',
      kind: 'road',
      position: [xAt(0.12), bounds.minZ],
      direction: [0, -1],
      width: 14,
    },
    // 东西向主干道：观鱼大道
    {
      id: 'guanyu-ave-west',
      name: '观鱼大道（西延）',
      kind: 'road',
      position: [bounds.minX, zAt(0.12)],
      direction: [-1, 0],
      width: 20,
    },
    {
      id: 'guanyu-ave-east',
      name: '观鱼大道（东延）',
      kind: 'road',
      position: [bounds.maxX, zAt(0.12)],
      direction: [1, 0],
      width: 20,
    },
    // 南北向道路：鱼新一路
    {
      id: 'yuxin-1st-south',
      name: '鱼新一路（南延）',
      kind: 'road',
      position: [xAt(0.44), bounds.maxZ],
      direction: [0, 1],
      width: 14,
    },
    {
      id: 'yuxin-1st-north',
      name: '鱼新一路（北延）',
      kind: 'road',
      position: [xAt(0.44), bounds.minZ],
      direction: [0, -1],
      width: 14,
    },
    // 西支河：西北 / 西南斜向延伸
    {
      id: 'xizhi-river-nw',
      name: '西支河（西北延伸）',
      kind: 'river',
      position: [bounds.minX, zAt(-0.55)],
      direction: unitDir(-0.78, -0.63),
      width: 26,
    },
    {
      id: 'xizhi-river-sw',
      name: '西支河（西南延伸）',
      kind: 'river',
      position: [bounds.minX, zAt(0.62)],
      direction: unitDir(-0.85, 0.53),
      width: 28,
    },
  ];
}

/* -------------------------------------------------------------------------- */
/*  通用 GLSL 噪声片段                                                          */
/* -------------------------------------------------------------------------- */

const NOISE_GLSL = /* glsl */ `
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm3(vec2 p) {
  float v = 0.55 * vnoise(p);
  v += 0.28 * vnoise(p * 2.03 + vec2(17.1, 5.3));
  v += 0.14 * vnoise(p * 4.07 + vec2(3.7, 11.9));
  return v;
}
`;

/**
 * Unified aerial-perspective distance ramp shared by EVERY horizon-ring layer
 * (field ring, exit extensions, village roofs/silhouettes, poplars): from
 * `HORIZON_SKY_FADE_START` to `HORIZON_SKY_FADE_END` metres the colour
 * converges to the live `scene.fog.color` (`fogColor`, refreshed by three
 * each frame because the ring materials keep `fog: true`). By 2 km every ring
 * element is 100 % scene-fog colour, so the horizon blends seamlessly into
 * the sky with zero luminance step across afternoon / golden / dusk.
 */
const HORIZON_SKY_FADE_START = 450;
const HORIZON_SKY_FADE_END = 2000;

/**
 * 与全场 `applyDirectionalHeightFog` (v9) 完全同步的定向高度雾 + 统一天空雾色收敛。
 *
 * - `horizonHazeColor` / `horizonHazeFactor` mirror fogPatch's v9 shader
 *   (afternoon / golden / dusk weights via sun elevation, 1.52/1.28/1.15 toe,
 *   ray-integrated altitude attenuation, dusk×0.85 cap, afternoon skyline summer
 *   haze tint + clean sky-blue aerial tint + C2 smootherstep far-horizon
 *   convergence + skyline/peripheral depth cues) so ring fields, exit roads and
 *   city materials share one colour temperature at every range and time of day.
 *   Golden / dusk paths stay bit-identical to the earlier Wave 9 curves.
 * - `horizonApplyAtmosphere` blends the directional haze, then converges to
 *   the exact `scene.fog.color` along the shared distance ramp — no afternoon
 *   brightness lift, no hard rim, 100 % fog colour before the outer rim.
 */
const HAZE_GLSL = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uHazeSunColor;
uniform vec3 uHazeBackColor;
uniform float uFogStart;
uniform float uFogEnd;
uniform float uFogMaxFactor;
uniform float uFogHeightFalloff;
uniform float uFogHeightBase;

// three built-in scene fog uniforms (refreshed automatically when material.fog = true)
uniform vec3 fogColor;
uniform float fogNear;
uniform float fogFar;
uniform float fogDensity;

float horizonGoldenWeight(float sunElevation) {
  return smoothstep(0.04, 0.10, sunElevation) * (1.0 - smoothstep(0.20, 0.34, sunElevation));
}

float horizonDuskWeight(float sunElevation) {
  return 1.0 - smoothstep(0.04, 0.14, sunElevation);
}

vec3 horizonSafeSunDir() {
  float lenSq = dot(uSunDir, uSunDir);
  return lenSq > 0.00000001 ? uSunDir * inversesqrt(lenSq) : vec3(0.0, 1.0, 0.0);
}

// Mirror of fogPatch v9 yutaiSmootherStep — quintic C2-continuous smoothstep
// (zero first/second derivatives at both edges) for the afternoon aerial /
// skyline ramps and the C2 far-horizon convergence window.
float horizonSmootherStep(float edge0, float edge1, float x) {
  float t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0);
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

// Mirror of fogPatch v9 yutaiDirectionalFogColor — exact same afternoon
// (0.0..0.85 blend + 0.02 tight forward Mie glow + clean sky-blue aerial tint
// for 25–80 m cameras + 300–1600 m street-level summer skyline haze tint),
// golden (0.0..0.84 + 0.20 grazing halo) and dusk weights so field ring /
// extensions / silhouettes never diverge from the height fog calibrated on the
// city materials. Afternoon colours follow the live shared fog bundle updated
// by skyAndLighting (fogColor '#aebfd2', fogNear 1480 m, minimax back/sun
// endpoints); golden & dusk stay untouched.
vec3 horizonHazeColor(vec3 worldPos) {
  vec3 viewDir = normalize(worldPos - cameraPosition);
  vec3 sunDir = horizonSafeSunDir();
  float sunAlign = clamp(dot(viewDir, sunDir), -1.0, 1.0);
  float forwardAlign = max(sunAlign, 0.0);
  float sunElevation = clamp(sunDir.y, -1.0, 1.0);
  float goldenWeight = horizonGoldenWeight(sunElevation);
  float duskWeight = horizonDuskWeight(sunElevation);
  float afternoonWeight = (1.0 - goldenWeight) * (1.0 - duskWeight) * step(0.20, sunElevation);

  float afternoonBlend = smoothstep(0.0, 0.85, sunAlign);
  vec3 afternoonColor = mix(uHazeBackColor, uHazeSunColor, afternoonBlend);
  afternoonColor += uHazeSunColor * (pow(forwardAlign, 6.0) * 0.02);
  // v9 mirror: afternoon altitude- & pitch-aware clean sky-blue aerial tint
  // (ramps in 25–80 m so oblique aerial views stay clean sky-blue instead of
  // chalky grey-white; strictly 0 for street-level cameras < 25 m and golden/dusk).
  float camHeightA = max(0.0, cameraPosition.y - uFogHeightBase);
  vec3 cleanSkyBlueC = vec3(0.31, 0.49, 0.76);
  float aerialTintGateC = horizonSmootherStep(25.0, 80.0, camHeightA) * afternoonWeight;
  float aerialDownTone = aerialTintGateC * horizonSmootherStep(0.018, 0.035, -viewDir.y);
  afternoonColor = mix(afternoonColor, cleanSkyBlueC, aerialDownTone);

  // v9 mirror: street-level afternoon distant skyline tint (~300–1600 m, 85 %
  // mix toward the measured Yutai summer afternoon horizon haze #cdd5e6), so
  // ring fields / exit roads carry the same blue-summer haze as city buildings.
  float viewDistC = length(worldPos - cameraPosition);
  float lowStreetGateC = afternoonWeight * (1.0 - horizonSmootherStep(32.0, 70.0, camHeightA));
  float skylineTintC = horizonSmootherStep(300.0, 650.0, viewDistC)
    * (1.0 - horizonSmootherStep(1150.0, 1600.0, viewDistC));
  vec3 yutaiSummerHazeC = vec3(0.39, 0.538, 0.83);
  afternoonColor = mix(afternoonColor, yutaiSummerHazeC, lowStreetGateC * skylineTintC * 0.85);

  float goldenBlend = smoothstep(0.0, 0.84, sunAlign);
  vec3 goldenColor = mix(uHazeBackColor, uHazeSunColor, goldenBlend);
  float horizonGrazing = exp(-max(viewDir.y, 0.0) * 5.5);
  float goldenHalo = pow(forwardAlign, 3.5) * horizonGrazing;
  goldenColor += uHazeSunColor * (goldenHalo * 0.20);

  float duskBelt = smoothstep(0.0, 0.92, sunAlign) * exp(-abs(viewDir.y) * 7.5);
  vec3 duskColor = mix(uHazeBackColor, uHazeSunColor, clamp(duskBelt, 0.0, 1.0));

  vec3 color = mix(afternoonColor, goldenColor, goldenWeight);
  return mix(color, duskColor, duskWeight);
}

// Mirror of fogPatch v9 yutaiDirectionalFogFactor — afternoon street-level
// (>= 580 m haze-free onset, 1.52 toe, 0.32..0.82 horizon convergence inside
// the 2.1 km range) vs afternoon aerial (1.1–3.8 km range, 1.28 toe, 0.45..1.0
// convergence, 0.44 downward-ray attenuation) split; golden / dusk take the
// exact 1.15 toe and 0.45..1.0 convergence window unchanged. Also mirrors the
// v9 C2 smootherstep far-horizon convergence (street-level afternoon only) and
// the afternoon skyline / high-altitude peripheral depth cues.
float horizonHazeFactor(vec3 worldPos) {
  vec3 ray = worldPos - cameraPosition;
  float dist = length(ray);
  vec3 viewDir = ray / max(dist, 0.0001);
  vec3 sunDir = horizonSafeSunDir();
  float sunElevation = clamp(sunDir.y, -1.0, 1.0);
  float goldenWeight = horizonGoldenWeight(sunElevation);
  float duskWeight = horizonDuskWeight(sunElevation);
  float afternoonWeight = (1.0 - goldenWeight) * (1.0 - duskWeight) * step(0.20, sunElevation);

  float camHeight = max(0.0, cameraPosition.y - uFogHeightBase);
  float fragHeight = max(0.0, worldPos.y - uFogHeightBase);
  // C2 altitude ramp (full aerial handling by ~115 m; street cameras <= 32 m exact 0)
  float aerialFactor = horizonSmootherStep(35.0, 115.0, camHeight) * afternoonWeight;
  float streetAfternoon = afternoonWeight * (1.0 - aerialFactor);
  float effStart = mix(mix(uFogStart, max(uFogStart, 580.0), streetAfternoon), 1100.0, aerialFactor);
  float effEnd = mix(uFogEnd, 3800.0, aerialFactor);

  // v9 mirror: high-altitude afternoon peripheral depth gradient (Shot 22 / 14 / 15)
  float highAltitudeGate = horizonSmootherStep(120.0, 140.0, cameraPosition.y) * afternoonWeight;
  float peripheralRamp = horizonSmootherStep(230.0, 470.0, dist);
  float aerialDepthCue = 0.22 * highAltitudeGate * peripheralRamp;
  // v9 mirror: street-level afternoon distant skyline depth (300–1100 m, cap 0.12)
  float lowStreetGate = afternoonWeight * (1.0 - horizonSmootherStep(32.0, 70.0, camHeight));
  float skylineRamp = horizonSmootherStep(300.0, 1100.0, dist);
  float skylineDepthCue = 0.12 * lowStreetGate * skylineRamp;

  float rawRange = (dist - effStart) / max(effEnd - effStart, 0.001);
  if (rawRange <= 0.0) return mix(skylineDepthCue, 1.0, aerialDepthCue);

  float rangeExp = mix(mix(1.28, 1.52, streetAfternoon), 1.15, clamp(goldenWeight + duskWeight, 0.0, 1.0));
  float range = pow(smoothstep(0.0, 1.0, clamp(rawRange, 0.0, 1.0)), rangeExp);

  float k = max(uFogHeightFalloff, 0.0);
  float kDelta = k * (fragHeight - camHeight);
  float rayDensity;
  if (abs(kDelta) > 0.0001) {
    rayDensity = (exp(-k * camHeight) - exp(-k * fragHeight)) / kDelta;
  } else {
    rayDensity = exp(-k * camHeight);
  }
  float upwardFade = exp(-max(viewDir.y, 0.0) * 0.9);
  float heightFade = clamp(rayDensity * upwardFade, 0.0, 1.0);

  float horizonBandInner = mix(0.028, 0.036, streetAfternoon);
  float horizonBandOuter = mix(0.085, 0.098, streetAfternoon);
  float convStart = mix(0.45, 0.32, streetAfternoon);
  float convEnd = mix(1.0, 0.82, streetAfternoon);
  float clampedRange = clamp(rawRange, 0.0, 1.0);
  float horizonRay = 1.0 - smoothstep(horizonBandInner, horizonBandOuter, abs(viewDir.y));
  float farHorizonConvergence = horizonRay * smoothstep(convStart, convEnd, clampedRange);
  // C2 quintic windows for street-level afternoon only; golden/dusk/aerial keep
  // the exact Wave 9 smoothstep curve (mix weight = 0 → bit-identical).
  float horizonRaySmooth = 1.0 - horizonSmootherStep(horizonBandInner, horizonBandOuter, abs(viewDir.y));
  float convSmooth = horizonSmootherStep(convStart, convEnd, clampedRange);
  float farHorizonSmooth = horizonRaySmooth * convSmooth;
  farHorizonConvergence = mix(farHorizonConvergence, farHorizonSmooth, streetAfternoon);
  range = mix(range, 1.0, farHorizonConvergence * streetAfternoon);
  heightFade = mix(heightFade, 1.0, farHorizonConvergence);

  float duskAtten = mix(0.85, 1.0, farHorizonConvergence);
  float effectiveMaxFactor = uFogMaxFactor * mix(1.0, duskAtten, duskWeight);
  float aerialDownRay = smoothstep(0.022, 0.085, -viewDir.y);
  effectiveMaxFactor *= mix(1.0, 0.44, aerialFactor * aerialDownRay);

  float fogFactor = clamp(range * heightFade * effectiveMaxFactor, 0.0, 1.0);
  if (fogFactor >= 1.0) return 1.0;
  fogFactor = mix(fogFactor, 1.0, skylineDepthCue);
  return mix(fogFactor, 1.0, aerialDepthCue);
}

// 共享的大气合成：定向高度雾融入 → 按统一距离坡道收敛到 100% scene.fog.color。
// fade 为各层自带的边缘渐隐（农田环径向外缘 / 延伸带末端）。
vec3 horizonApplyAtmosphere(vec3 col, vec3 worldPos, float fade) {
  vec3 hazeColor = horizonHazeColor(worldPos);
  float hazeFactor = horizonHazeFactor(worldPos);
  float dist = length(worldPos - cameraPosition);
  float skyFade = max(fade, smoothstep(${HORIZON_SKY_FADE_START.toFixed(1)}, ${HORIZON_SKY_FADE_END.toFixed(1)}, dist));
  float totalHaze = 1.0 - (1.0 - hazeFactor) * (1.0 - skyFade);
  col = mix(col, hazeColor, totalHaze);
  return mix(col, fogColor, skyFade);
}
`;

/* -------------------------------------------------------------------------- */
/*  公共工具 & 程序化 Canvas 纹理                                                */
/* -------------------------------------------------------------------------- */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parseHexRgb(hex: string): [number, number, number] {
  const value = parseInt(hex.replace('#', ''), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function rgbCss(r: number, g: number, b: number, alpha = 1): string {
  const rr = Math.max(0, Math.min(255, Math.round(r)));
  const gg = Math.max(0, Math.min(255, Math.round(g)));
  const bb = Math.max(0, Math.min(255, Math.round(b)));
  return alpha >= 1 ? `rgb(${rr}, ${gg}, ${bb})` : `rgba(${rr}, ${gg}, ${bb}, ${alpha})`;
}

/** 生成可无缝平铺的随机值晶格（`cells × cells`）。 */
function buildTileLattice(cells: number, seed: number): Float32Array {
  const lattice = new Float32Array(cells * cells);
  const rand = mulberry32(seed);
  for (let i = 0; i < lattice.length; i++) lattice[i] = rand();
  return lattice;
}

/** 周期晶格双线性采样（u / v ∈ [0, 1)，越界自动回绕 → 平铺无缝）。 */
function sampleTileLattice(lattice: Float32Array, cells: number, u: number, v: number): number {
  const fx = u * cells;
  const fy = v * cells;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);
  const ix0 = ((x0 % cells) + cells) % cells;
  const iy0 = ((y0 % cells) + cells) % cells;
  const ix1 = (ix0 + 1) % cells;
  const iy1 = (iy0 + 1) % cells;
  const a = lattice[iy0 * cells + ix0] ?? 0;
  const b = lattice[iy0 * cells + ix1] ?? 0;
  const c = lattice[iy1 * cells + ix0] ?? 0;
  const d = lattice[iy1 * cells + ix1] ?? 0;
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

/** 为 Canvas 叠加低频色块斑驳 + 高频颗粒，全部按周期噪声计算，保证平铺无缝。 */
function applyTileableGrain(
  ctx: CanvasRenderingContext2D,
  size: number,
  seed: number,
  strength: number,
): void {
  const image = ctx.getImageData(0, 0, size, size);
  const data = image.data;
  const lowCells = 5;
  const midCells = 17;
  const highCells = 64;
  const low = buildTileLattice(lowCells, seed + 1.7);
  const mid = buildTileLattice(midCells, seed + 4.3);
  const high = buildTileLattice(highCells, seed + 9.1);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n =
        0.48 * sampleTileLattice(low, lowCells, u, v) +
        0.32 * sampleTileLattice(mid, midCells, u, v) +
        0.2 * sampleTileLattice(high, highCells, u, v);
      const factor = 1 + (n - 0.5) * strength;
      const idx = (y * size + x) * 4;
      data[idx] = Math.max(0, Math.min(255, (data[idx] ?? 0) * factor));
      data[idx + 1] = Math.max(0, Math.min(255, (data[idx + 1] ?? 0) * factor));
      data[idx + 2] = Math.max(0, Math.min(255, (data[idx + 2] ?? 0) * factor));
    }
  }
  ctx.putImageData(image, 0, 0);
}

/* -------------------------------------------------------------------------- */
/*  层 1：无界城郊农田环                                                         */
/* -------------------------------------------------------------------------- */

const FIELD_TEXTURE_SIZE = 512;
/** 农田 Canvas 贴图每 640 m 平铺一次；4×4 田块 → 每块约 160 m（与防风林带节奏呼应）。 */
const FIELD_TILE_METERS = 640;
/** 农田拼布网格与防风林带的共同旋转角（弧度）。 */
const FIELD_GRID_ANGLE = 0.22;

interface FieldPalette {
  kind: 'wheat' | 'greenWheat' | 'paddy' | 'fallow' | 'olive' | 'lotus' | 'plowed';
  colors: readonly string[];
}

const FIELD_PALETTES: readonly FieldPalette[] = [
  { kind: 'wheat', colors: ['#c8a94f', '#d4b566', '#bf9c44', '#d9bf76'] },
  { kind: 'greenWheat', colors: ['#8fa94e', '#9cb45c', '#829f46', '#a8bc6a'] },
  { kind: 'paddy', colors: ['#6f9a72', '#628e68', '#7ba883', '#598561'] },
  { kind: 'fallow', colors: ['#a98c61', '#9d8158', '#b3976c', '#a2865a'] },
  { kind: 'olive', colors: ['#7d8c4b', '#738244', '#899658', '#697740'] },
  // Wave 11：微山湖 / 鱼台特色荷塘 —— 深翡翠塘水 + 荷叶群 + 岸边芦苇 / 细土埂
  { kind: 'lotus', colors: ['#2c5a48', '#285243', '#326351', '#2a5744'] },
  // Wave 11：新翻耕的暖土田 —— 暖赭褐土 + 深垄沟 / 亮垄脊
  { kind: 'plowed', colors: ['#8f7450', '#96794f', '#866a48', '#9c7f56'] },
];
const FIELD_PALETTE_WEIGHTS = [0.22, 0.16, 0.2, 0.11, 0.1, 0.12, 0.09] as const;

/**
 * 512×512 无缝拼布农田贴图：鱼台“鱼米之乡”的稻麦水田、新翻耕暖土田、深翡翠荷塘
 * （微山湖 / 鱼台特色荷塘：荷叶群 + 粉白荷花 + 岸边芦苇 / 细土埂）、休耕土、窄土埂、
 * 田间土路与带芦苇岸带的深青色灌溉渠网，全部按周期网格排布，平铺时边界无缝衔接。
 * 每个 160 m 大方田再切分为 1–6 个长条 / 小块，强化高空与远眺时的拼布肌理。
 */
function createHorizonFieldTexture(): THREE.CanvasTexture {
  const size = FIELD_TEXTURE_SIZE;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Horizon field texture: 2D canvas context unavailable');

  const grid = 4;
  const cell = size / grid; // 128 px / 田块
  const rand = mulberry32(20260712);

  const pickPalette = (exclude?: FieldPalette['kind']): FieldPalette => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = rand();
      let acc = 0;
      for (let i = 0; i < FIELD_PALETTES.length; i++) {
        acc += FIELD_PALETTE_WEIGHTS[i] ?? 0;
        if (r <= acc) {
          const chosen = FIELD_PALETTES[i] ?? FIELD_PALETTES[0]!;
          if (!exclude || chosen.kind !== exclude) return chosen;
          break;
        }
      }
    }
    const idx = Math.floor(rand() * FIELD_PALETTES.length) % FIELD_PALETTES.length;
    return FIELD_PALETTES[idx] ?? FIELD_PALETTES[0]!;
  };

  ctx.fillStyle = '#929860';
  ctx.fillRect(0, 0, size, size);

  /**
   * Wave 11：微山湖 / 鱼台特色荷塘 —— 深翡翠塘水 + 成片荷叶群（圆叶叠加受光高光 / 叶心缺口）
   * + 零星粉白荷花 + 四边芦苇带与细土埂收边。
   */
  const paintLotusPond = (x: number, y: number, w: number, h: number): void => {
    // 塘水基调：上左偏亮的天光翡翠渐变 → 右下沉水
    const sheen = ctx.createLinearGradient(x, y, x + w * 0.85, y + h);
    sheen.addColorStop(0, 'rgba(132, 186, 164, 0.26)');
    sheen.addColorStop(0.45, 'rgba(70, 124, 108, 0.12)');
    sheen.addColorStop(1, 'rgba(30, 68, 60, 0.24)');
    ctx.fillStyle = sheen;
    ctx.fillRect(x, y, w, h);
    // 水面微光横纹
    const glints = 5 + Math.floor(rand() * 7);
    for (let i = 0; i < glints; i++) {
      const gy = y + 3 + rand() * Math.max(1, h - 6);
      const gx = x + 2 + rand() * Math.max(1, w * 0.5);
      const gw = Math.min(w * (0.2 + rand() * 0.42), x + w - gx - 2);
      if (gw <= 0) continue;
      ctx.fillStyle = `rgba(186, 224, 206, ${(0.1 + rand() * 0.12).toFixed(3)})`;
      ctx.fillRect(gx, gy, gw, 1.1);
    }
    // 荷叶群：5–9 片叶群、每群 10–26 片圆叶；群间留出开阔水面
    const padCols = ['#4c7d58', '#5a8e62', '#6b9d6b', '#437254', '#7aa873'];
    const patchCount = 5 + Math.floor(rand() * 5);
    for (let p = 0; p < patchCount; p++) {
      const pcx = x + 6 + rand() * Math.max(1, w - 12);
      const pcy = y + 6 + rand() * Math.max(1, h - 12);
      const spread = Math.min(26, Math.max(7, Math.min(w, h) * (0.14 + rand() * 0.18)));
      const pads = 10 + Math.floor(rand() * 17);
      for (let i = 0; i < pads; i++) {
        const ang = rand() * Math.PI * 2;
        const rad = Math.sqrt(rand()) * spread;
        const px = pcx + Math.cos(ang) * rad;
        const py = pcy + Math.sin(ang) * rad * 0.72;
        if (px < x + 2 || px > x + w - 2 || py < y + 2 || py > y + h - 2) continue;
        const pr = 1.6 + rand() * 2.5;
        ctx.fillStyle = padCols[Math.floor(rand() * padCols.length) % padCols.length] ?? '#5a8e62';
        ctx.beginPath();
        ctx.ellipse(px, py, pr, pr * (0.62 + rand() * 0.2), rand() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
        // 叶面受光小高光
        if (rand() < 0.5) {
          ctx.fillStyle = 'rgba(196, 224, 176, 0.55)';
          ctx.fillRect(px - pr * 0.4, py - pr * 0.35, pr * 0.8, 0.8);
        }
        // 零星盛开的粉荷 / 白荷
        if (rand() < 0.085) {
          ctx.fillStyle = rand() < 0.6 ? '#e0aeb6' : '#f0dfd8';
          ctx.beginPath();
          ctx.arc(px + (rand() - 0.5) * 2.4, py + (rand() - 0.5) * 2.2, 1.1 + rand() * 0.8, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    // 四边芦苇带（不规则短苇笔，向塘内侧倾伏）
    const reedCols = ['rgba(142, 146, 84, 0.9)', 'rgba(170, 160, 96, 0.86)', 'rgba(112, 124, 70, 0.9)', 'rgba(186, 172, 112, 0.8)'];
    const reedEdge = (ax: number, ay: number, bx: number, by: number): void => {
      const len = Math.hypot(bx - ax, by - ay);
      if (len < 2) return;
      const nx = -(by - ay) / len;
      const ny = (bx - ax) / len;
      let t = 0;
      while (t < len) {
        const f = t / len;
        const px = ax + (bx - ax) * f;
        const py = ay + (by - ay) * f;
        const inward = 1.2 + rand() * 3.0;
        const off = (rand() - 0.35) * 2.6;
        const qx = px + nx * (inward + off);
        const qy = py + ny * (inward + off);
        const bl = 1.4 + rand() * 2.2;
        ctx.strokeStyle = reedCols[Math.floor(rand() * reedCols.length) % reedCols.length] ?? reedCols[0]!;
        ctx.lineWidth = 0.9 + rand() * 0.5;
        ctx.beginPath();
        ctx.moveTo(qx, qy);
        ctx.lineTo(qx + nx * bl * (rand() < 0.5 ? 1 : -1) * 0.5, qy + ny * bl * 0.5);
        ctx.stroke();
        t += 1.6 + rand() * 3.4;
      }
    };
    reedEdge(x + 1.4, y + 1.4, x + w - 1.4, y + 1.4);
    reedEdge(x + w - 1.4, y + 1.4, x + w - 1.4, y + h - 1.4);
    reedEdge(x + w - 1.4, y + h - 1.4, x + 1.4, y + h - 1.4);
    reedEdge(x + 1.4, y + h - 1.4, x + 1.4, y + 1.4);
    // 细土埂收边
    ctx.strokeStyle = 'rgba(196, 178, 140, 0.5)';
    ctx.lineWidth = 1.3;
    ctx.strokeRect(x + 1.1, y + 1.1, Math.max(0, w - 2.2), Math.max(0, h - 2.2));
  };

  /** Wave 11：新翻耕的暖土田 —— 深垄沟 + 亮垄脊 + 细碎土块 / 秸秆残茬。 */
  const paintPlowedField = (x: number, y: number, w: number, h: number, rowDir: number): void => {
    const vertical = rowDir > 0.5;
    const spacing = 2.6 + rand() * 1.8;
    ctx.lineWidth = 1.1;
    if (vertical) {
      for (let lineX = x + spacing * 0.5; lineX < x + w; lineX += spacing) {
        ctx.strokeStyle = 'rgba(244, 218, 172, 0.26)';
        ctx.beginPath();
        ctx.moveTo(lineX, y);
        ctx.lineTo(lineX + (rand() - 0.5) * 0.8, y + h);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(54, 36, 20, 0.32)';
        ctx.beginPath();
        ctx.moveTo(lineX + 1.05, y);
        ctx.lineTo(lineX + 1.05, y + h);
        ctx.stroke();
      }
    } else {
      for (let lineY = y + spacing * 0.5; lineY < y + h; lineY += spacing) {
        ctx.strokeStyle = 'rgba(244, 218, 172, 0.26)';
        ctx.beginPath();
        ctx.moveTo(x, lineY);
        ctx.lineTo(x + w, lineY + (rand() - 0.5) * 0.8);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(54, 36, 20, 0.32)';
        ctx.beginPath();
        ctx.moveTo(x, lineY + 1.05);
        ctx.lineTo(x + w, lineY + 1.05);
        ctx.stroke();
      }
    }
    const clods = Math.max(6, Math.round((w * h) / 420));
    for (let i = 0; i < clods; i++) {
      const cx = x + 2 + rand() * Math.max(1, w - 4);
      const cy = y + 2 + rand() * Math.max(1, h - 4);
      ctx.fillStyle = rand() < 0.5 ? 'rgba(206, 182, 136, 0.34)' : 'rgba(64, 46, 28, 0.28)';
      ctx.beginPath();
      ctx.ellipse(cx, cy, 0.9 + rand() * 1.4, 0.6 + rand() * 0.8, rand() * Math.PI, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  const paintParcel = (
    x: number,
    y: number,
    w: number,
    h: number,
    palette: FieldPalette,
    shade: number,
    rowDir: number,
  ): void => {
    const colorHex = palette.colors[Math.floor(rand() * palette.colors.length) % palette.colors.length] ?? '#8fa94e';
    const [r, g, b] = parseHexRgb(colorHex);
    ctx.fillStyle = rgbCss(r * shade, g * shade, b * shade);
    ctx.fillRect(x, y, w, h);

    // 地块内柔和光感起伏（上亮下暗），避免纯色平板
    const grad = ctx.createLinearGradient(x, y, x, y + h);
    grad.addColorStop(0, 'rgba(255, 249, 226, 0.10)');
    grad.addColorStop(0.55, 'rgba(255, 249, 226, 0.0)');
    grad.addColorStop(1, 'rgba(26, 32, 22, 0.14)');
    ctx.fillStyle = grad;
    ctx.fillRect(x, y, w, h);

    ctx.save();
    ctx.beginPath();
    ctx.rect(x + 1.2, y + 1.2, Math.max(0, w - 2.4), Math.max(0, h - 2.4));
    ctx.clip();

    if (palette.kind === 'lotus') {
      paintLotusPond(x, y, w, h);
      ctx.restore();
      return;
    }
    if (palette.kind === 'plowed') {
      paintPlowedField(x, y, w, h, rowDir);
      ctx.restore();
      return;
    }

    if (palette.kind === 'paddy') {
      // 水田蓄水微光：整块淡青反光 + 横向水面亮带
      const flooded = rand() < 0.68;
      if (flooded) {
        const sheen = ctx.createLinearGradient(x, y, x + w, y + h);
        sheen.addColorStop(0, 'rgba(158, 196, 198, 0.20)');
        sheen.addColorStop(0.5, 'rgba(118, 162, 176, 0.10)');
        sheen.addColorStop(1, 'rgba(178, 210, 202, 0.16)');
        ctx.fillStyle = sheen;
        ctx.fillRect(x, y, w, h);
        // 水田边界窄田埂
        ctx.fillStyle = 'rgba(214, 196, 160, 0.42)';
        ctx.fillRect(x, y, w, 1.2);
        ctx.fillStyle = 'rgba(42, 72, 74, 0.30)';
        ctx.fillRect(x, y + 1.2, w, 1);
      }
    }

    // 作物垄行（浅亮 / 暗沟交替细条，随田块方向变化）
    const vertical = rowDir > 0.5;
    const spacing = 2.7 + rand() * 2.3;
    const isFallow = palette.kind === 'fallow';
    const alpha = isFallow ? 0.07 : 0.15 + rand() * 0.07;
    ctx.lineWidth = 1;
    if (vertical) {
      for (let lineX = x + spacing * 0.5; lineX < x + w; lineX += spacing) {
        ctx.strokeStyle = `rgba(255, 246, 214, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(lineX, y);
        ctx.lineTo(lineX, y + h);
        ctx.stroke();
        ctx.strokeStyle = `rgba(26, 34, 20, ${(alpha * 0.9).toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(lineX + 1.05, y);
        ctx.lineTo(lineX + 1.05, y + h);
        ctx.stroke();
      }
    } else {
      for (let lineY = y + spacing * 0.5; lineY < y + h; lineY += spacing) {
        ctx.strokeStyle = `rgba(255, 246, 214, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(x, lineY);
        ctx.lineTo(x + w, lineY);
        ctx.stroke();
        ctx.strokeStyle = `rgba(26, 34, 20, ${(alpha * 0.9).toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(x, lineY + 1.05);
        ctx.lineTo(x + w, lineY + 1.05);
        ctx.stroke();
      }
    }

    // 麦田金色高光短带，增强成熟麦浪的暖金质感
    if (palette.kind === 'wheat' && rand() < 0.7) {
      const streaks = 3 + Math.floor(rand() * 4);
      for (let i = 0; i < streaks; i++) {
        const gy = y + 3 + rand() * Math.max(1, h - 8);
        const gx = x + 3 + rand() * Math.max(1, w * 0.5);
        const gw = Math.min(w * (0.25 + rand() * 0.4), x + w - gx - 2);
        if (gw <= 0) continue;
        ctx.fillStyle = `rgba(255, 236, 176, ${(0.1 + rand() * 0.12).toFixed(3)})`;
        ctx.fillRect(gx, Math.min(gy, y + h - 3), gw, 1.3);
      }
    }

    // 水田反光浅带（稻田间蓄水）
    if (palette.kind === 'paddy' && rand() < 0.6) {
      const glintCount = 3 + Math.floor(rand() * 5);
      for (let i = 0; i < glintCount; i++) {
        const gy = y + 4 + rand() * Math.max(1, h - 10);
        const gx = x + 4 + rand() * Math.max(1, w * 0.45);
        const gw = Math.min(w * (0.25 + rand() * 0.45), x + w - gx - 2);
        if (gw <= 0) continue;
        ctx.fillStyle = `rgba(198, 226, 220, ${(0.14 + rand() * 0.14).toFixed(3)})`;
        ctx.fillRect(gx, Math.min(gy, y + h - 3), gw, 1.5);
      }
    }
    ctx.restore();
  };

  /** 田块内部细田埂（竖 / 横）：暗侧影 + 亮土脊。 */
  const ridgeV = (xPos: number, y0: number, y1: number): void => {
    ctx.strokeStyle = 'rgba(40, 44, 26, 0.26)';
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(xPos + 1.1, y0);
    ctx.lineTo(xPos + 1.1, y1);
    ctx.stroke();
    ctx.strokeStyle = '#bca67c';
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.moveTo(xPos, y0);
    ctx.lineTo(xPos, y1);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(240, 226, 194, 0.42)';
    ctx.lineWidth = 0.7;
    ctx.beginPath();
    ctx.moveTo(xPos - 0.4, y0);
    ctx.lineTo(xPos - 0.4, y1);
    ctx.stroke();
  };
  const ridgeH = (yPos: number, x0: number, x1: number): void => {
    ctx.strokeStyle = 'rgba(40, 44, 26, 0.26)';
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(x0, yPos + 1.1);
    ctx.lineTo(x1, yPos + 1.1);
    ctx.stroke();
    ctx.strokeStyle = '#bca67c';
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.moveTo(x0, yPos);
    ctx.lineTo(x1, yPos);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(240, 226, 194, 0.42)';
    ctx.lineWidth = 0.7;
    ctx.beginPath();
    ctx.moveTo(x0, yPos - 0.4);
    ctx.lineTo(x1, yPos - 0.4);
    ctx.stroke();
  };

  let lastKind: FieldPalette['kind'] | undefined;
  const paintSub = (
    x: number,
    y: number,
    w: number,
    h: number,
    rowDirOverride?: number,
  ): void => {
    if (w < 2 || h < 2) return;
    const palette = pickPalette(lastKind);
    lastKind = palette.kind;
    paintParcel(
      x,
      y,
      w,
      h,
      palette,
      0.92 + rand() * 0.16,
      rowDirOverride ?? rand(),
    );
  };

  const paintStrips = (x: number, y: number, vertical: boolean, strips: number): void => {
    const weights: number[] = [];
    let total = 0;
    for (let i = 0; i < strips; i++) {
      const w = 0.65 + rand() * 0.7;
      weights.push(w);
      total += w;
    }
    let cursor = vertical ? x : y;
    const rowDir = rand() > 0.5 ? 0.3 : 0.8;
    for (let i = 0; i < strips; i++) {
      const span = ((weights[i] ?? 1) / total) * cell;
      const next = cursor + span;
      if (vertical) paintSub(cursor, y, span, cell, rowDir);
      else paintSub(x, cursor, cell, span, rowDir);
      if (i < strips - 1) {
        if (vertical) ridgeV(next, y, y + cell);
        else ridgeH(next, x, x + cell);
      }
      cursor = next;
    }
  };

  for (let row = 0; row < grid; row++) {
    for (let col = 0; col < grid; col++) {
      const x = col * cell;
      const y = row * cell;
      lastKind = undefined;
      const layout = rand();

      if (layout < 0.24) {
        // 整块大方田
        paintSub(x, y, cell, cell);
      } else if (layout < 0.42) {
        // 纵向一分为二
        const splitX = x + cell * (0.34 + rand() * 0.32);
        paintSub(x, y, splitX - x, cell);
        paintSub(splitX, y, x + cell - splitX, cell);
        ridgeV(splitX, y, y + cell);
      } else if (layout < 0.6) {
        // 横向一分为二
        const splitY = y + cell * (0.34 + rand() * 0.32);
        paintSub(x, y, cell, splitY - y);
        paintSub(x, splitY, cell, y + cell - splitY);
        ridgeH(splitY, x, x + cell);
      } else if (layout < 0.72) {
        // 2×2 四块小方田
        const splitX = x + cell * (0.38 + rand() * 0.24);
        const splitY = y + cell * (0.38 + rand() * 0.24);
        paintSub(x, y, splitX - x, splitY - y);
        paintSub(splitX, y, x + cell - splitX, splitY - y);
        paintSub(x, splitY, splitX - x, y + cell - splitY);
        paintSub(splitX, splitY, x + cell - splitX, y + cell - splitY);
        ridgeV(splitX, y, y + cell);
        ridgeH(splitY, x, x + cell);
      } else if (layout < 0.86) {
        // 3 条长条田
        paintStrips(x, y, rand() < 0.5, 3);
      } else {
        // 4–6 条窄长水田 / 麦田条带（鱼台平原典型稻麦条田）
        paintStrips(x, y, rand() < 0.55, 4 + Math.floor(rand() * 3));
      }
    }
  }

  // 网格线：每个 160 m 大方田边界按周期样式交替为田间土路 / 灌溉渠 / 田埂。
  // 包含 i === grid（pos = size）：边界线与 i === 0 使用相同样式，平铺后首尾拼合无缝。
  ctx.lineCap = 'butt';
  const gridLineStyles = ['path', 'ditch', 'ridge', 'ditch'] as const;
  const strokeLine = (
    vertical: boolean,
    pos: number,
    color: string,
    width: number,
  ): void => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    if (vertical) {
      ctx.moveTo(pos, 0);
      ctx.lineTo(pos, size);
    } else {
      ctx.moveTo(0, pos);
      ctx.lineTo(size, pos);
    }
    ctx.stroke();
  };
  for (let i = 0; i <= grid; i++) {
    const pos = i * cell;
    const style = gridLineStyles[i % grid] ?? 'ridge';
    if (style === 'ditch') {
      // 灌溉渠：浅土渠岸 + 深青渠水 + 暗岸 + 细亮水面反光
      strokeLine(true, pos, 'rgba(206, 190, 152, 0.55)', 5.6);
      strokeLine(false, pos, 'rgba(206, 190, 152, 0.55)', 5.6);
      strokeLine(true, pos, '#31515a', 3.8);
      strokeLine(false, pos, '#31515a', 3.8);
      strokeLine(true, pos, '#4b787e', 2.6);
      strokeLine(false, pos, '#4b787e', 2.6);
      strokeLine(true, pos, 'rgba(166, 208, 202, 0.66)', 1.0);
      strokeLine(false, pos, 'rgba(166, 208, 202, 0.66)', 1.0);
      // 渠岸芦苇 / 草带：沿渠两侧散布短苇笔（亮金绿 / 灰绿 / 暖苇黄）
      const ditchReeds = ['rgba(122, 138, 76, 0.85)', 'rgba(160, 156, 94, 0.82)', 'rgba(96, 118, 68, 0.82)', 'rgba(182, 166, 104, 0.75)'];
      for (const verticalLine of [true, false] as const) {
        for (const side of [-1, 1] as const) {
          let rr = 0.6 + rand() * 3.0;
          while (rr < size) {
            const lateral = side * (2.3 + rand() * 1.5);
            const bx = verticalLine ? pos + lateral : rr;
            const by = verticalLine ? rr : pos + lateral;
            const lean = (rand() - 0.5) * 1.5;
            const bl = 1.8 + rand() * 2.6;
            ctx.strokeStyle = ditchReeds[Math.floor(rand() * ditchReeds.length) % ditchReeds.length] ?? ditchReeds[0]!;
            ctx.lineWidth = 0.85 + rand() * 0.5;
            ctx.beginPath();
            ctx.moveTo(bx, by);
            if (verticalLine) ctx.lineTo(bx + lean, by - bl);
            else ctx.lineTo(bx - bl, by + lean);
            ctx.stroke();
            rr += 2.0 + rand() * 4.4;
          }
        }
      }
    } else if (style === 'path') {
      // 乡间机耕道 / 土路：柔和尘土路肩 + 暖土路面 + 浅色路缘细线 + 淡虚线中线
      // canvas 512 px ↔ 640 m（≈1.25 m/px）：路面 ≈4.3 m，肩带每侧 ≈1.3 m
      strokeLine(true, pos, 'rgba(212, 196, 162, 0.5)', 5.8);
      strokeLine(false, pos, 'rgba(212, 196, 162, 0.5)', 5.8);
      strokeLine(true, pos, '#b9a37a', 3.4);
      strokeLine(false, pos, '#b9a37a', 3.4);
      // 两侧浅色路缘细线（碎石肩内沿的淡米色镶边）
      strokeLine(true, pos - 1.62, 'rgba(244, 234, 210, 0.55)', 0.75);
      strokeLine(true, pos + 1.62, 'rgba(244, 234, 210, 0.55)', 0.75);
      strokeLine(false, pos - 1.62, 'rgba(244, 234, 210, 0.55)', 0.75);
      strokeLine(false, pos + 1.62, 'rgba(244, 234, 210, 0.55)', 0.75);
      // 两侧车辙暗线
      strokeLine(true, pos - 0.95, 'rgba(118, 98, 72, 0.24)', 0.8);
      strokeLine(true, pos + 0.95, 'rgba(118, 98, 72, 0.24)', 0.8);
      strokeLine(false, pos - 0.95, 'rgba(118, 98, 72, 0.24)', 0.8);
      strokeLine(false, pos + 0.95, 'rgba(118, 98, 72, 0.24)', 0.8);
      // 中央淡虚线（周期 16 px = 20 m，整除 512 保证平铺无缝拼接）
      ctx.strokeStyle = 'rgba(246, 238, 216, 0.55)';
      ctx.lineWidth = 0.85;
      ctx.setLineDash([9, 7]);
      ctx.beginPath();
      ctx.moveTo(pos, 0);
      ctx.lineTo(pos, size);
      ctx.moveTo(0, pos);
      ctx.lineTo(size, pos);
      ctx.stroke();
      ctx.setLineDash([]);
    } else {
      // 田埂：暖土色主体 + 亮脊 + 两侧车辙暗线
      strokeLine(true, pos, '#b9a37a', 3.4);
      strokeLine(false, pos, '#b9a37a', 3.4);
      strokeLine(true, pos, 'rgba(242, 228, 196, 0.42)', 1.0);
      strokeLine(false, pos, 'rgba(242, 228, 196, 0.42)', 1.0);
    }
  }

  // 无缝颗粒与低频色斑，让贴图在远处与近处都保持丰富层次
  applyTileableGrain(ctx, size, 19.37, 0.2);

  const texture = new THREE.CanvasTexture(canvas);
  texture.name = 'HorizonFieldPatchworkTexture';
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

const FIELD_VERTEX_SHADER = /* glsl */ `
varying vec3 vWorldPos;

void main() {
  vec4 worldPos = modelMatrix * vec4(position, 1.0);
  vWorldPos = worldPos.xyz;
  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

const FIELD_FRAGMENT_SHADER = /* glsl */ `
uniform float uTime;
uniform sampler2D uFieldMap;
uniform float uFieldTileMeters;
uniform float uOuterFadeStart;
uniform float uOuterFadeEnd;

varying vec3 vWorldPos;

${NOISE_GLSL}
${HAZE_GLSL}

void main() {
  vec2 p = vWorldPos.xz;

  // 轻微域扭曲打破贴图平铺节奏，形成真正乡野田块肌理
  vec2 warp = vec2(fbm3(p * 0.0011), fbm3(p * 0.0011 + vec2(31.7, 9.2))) - 0.5;
  vec2 q = p + warp * 110.0;

  // 主尺度：略旋转的平面投影采样 512×512 拼布农田 Canvas 贴图（每 640 m 平铺一次）
  float ang = ${FIELD_GRID_ANGLE.toFixed(3)};
  mat2 rot = mat2(cos(ang), -sin(ang), sin(ang), cos(ang));
  vec2 uvA = (rot * q) / uFieldTileMeters;
  vec3 fieldA = texture2D(uFieldMap, uvA).rgb;

  // 次尺度：反向旋转 + 1.73 倍平铺，错开大田块重复节奏，远眺 / 高空更像真实拼布
  float angB = -0.31;
  mat2 rotB = mat2(cos(angB), -sin(angB), sin(angB), cos(angB));
  vec2 uvB = (rotB * q + vec2(137.0, 71.0)) / (uFieldTileMeters * 1.73);
  vec3 fieldB = texture2D(uFieldMap, uvB).rgb;
  vec3 fieldCol = mix(fieldA, fieldB, 0.32);

  // 大尺度色温变化 + 缓慢漂移的云影
  float macro = fbm3(p * 0.0042 + vec2(3.1, 8.7));
  fieldCol *= 0.86 + 0.24 * macro;
  // 青稻 / 金麦大尺度色带（远视时形成鱼台平原温柔的青黄拼布）
  float cropBand = fbm3(p * 0.0011 + vec2(12.4, 4.6));
  fieldCol = mix(fieldCol, fieldCol * vec3(1.08, 1.02, 0.84), smoothstep(0.42, 0.72, cropBand) * 0.5);
  float cloudShadow = fbm3(p * 0.0013 + vec2(uTime * 0.006, 0.0));
  fieldCol *= 0.92 + 0.13 * cloudShadow;

  // 随共享太阳方向变化的日照色温与明暗（午后暖亮 → 黄昏金橙 → 入夜冷暗）
  float sunUp = clamp(uSunDir.y, 0.0, 1.0);
  float day = smoothstep(0.02, 0.30, sunUp);
  float warmth = 0.35 + 0.65 * day;
  fieldCol *= mix(vec3(0.78, 0.86, 1.0), vec3(1.12, 1.02, 0.86), warmth);
  fieldCol *= mix(0.55, 1.0, day);

  // 与城市 / 林带一致的定向高度雾 + 农田环外缘径向收敛到天空地平线色：
  // outerFade 在环外缘达到 1.0，环边界颜色与天空地平线完全衔接，无硬台阶
  float outerFade = smoothstep(uOuterFadeStart, uOuterFadeEnd, length(p));
  vec3 col = horizonApplyAtmosphere(fieldCol, vWorldPos, outerFade);

  gl_FragColor = vec4(col, 1.0);

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export interface HorizonFieldRingOptions {
  coreBounds?: CoreBounds;
  outerRadius?: number;
  sunDirection?: THREE.Vector3;
  hazeColor?: THREE.ColorRepresentation;
}

function buildFieldRingGeometry(bounds: CoreBounds, outerRadius: number): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  const segments = 128;
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const x = Math.cos(a) * outerRadius;
    const y = Math.sin(a) * outerRadius;
    if (i === 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  }
  shape.closePath();

  // Shape 的 XY 平面绕 X 轴转 -90° 后：worldX = shapeX，worldZ = -shapeY
  // 因此核心区 [minX, maxX] × [minZ, maxZ] 映射为 shape 平面 [minX, maxX] × [-maxZ, -minZ]
  const hMinX = bounds.minX;
  const hMaxX = bounds.maxX;
  const hMinY = -bounds.maxZ;
  const hMaxY = -bounds.minZ;
  const hole = new THREE.Path();
  // 顺时针孔洞，与外轮廓精确吻合，彻底避免核心地面 Z-fighting
  hole.moveTo(hMinX, hMinY);
  hole.lineTo(hMinX, hMaxY);
  hole.lineTo(hMaxX, hMaxY);
  hole.lineTo(hMaxX, hMinY);
  hole.closePath();
  shape.holes.push(hole);

  const geometry = new THREE.ShapeGeometry(shape);
  geometry.rotateX(-Math.PI / 2);
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * 定向高度雾共享 uniform：默认直接引用全场共享雾 bundle 内的 Color / Vector3
 * 对象（午后 / 黄昏 / 入夜切换时由 main 原地更新，自动同步色温与太阳方向）；
 * 显式传入 `hazeColor` 时退化为独立静态雾色。
 */
function buildHazeUniforms(
  hazeColor: THREE.ColorRepresentation | undefined,
  sunDirection: THREE.Vector3 | undefined,
): Record<string, THREE.IUniform> {
  const fog = getDefaultFogUniforms();
  const customHaze = hazeColor !== undefined ? new THREE.Color(hazeColor) : null;
  // Always reference (or live-delegate to) the shared fog bundle: the
  // time-of-day presets mutate its sun direction / haze colours / range
  // parameters in place, so every horizon layer follows afternoon → golden →
  // dusk exactly like the v4 height fog patched onto the city materials.
  const liveNumber = (
    key: 'uFogStart' | 'uFogEnd' | 'uFogMaxFactor' | 'uFogHeightFalloff' | 'uFogHeightBase',
  ): THREE.IUniform<number> => ({
    get value(): number {
      return fog[key].value;
    },
    set value(v: number) {
      fog[key].value = v;
    },
  });
  // 内置 scene.fog uniform 占位：材质 fog:true 时由 three 每帧刷新为当前
  // 时段预设的 scene.fog.color / near / far（与天空地平线同色温）。
  return {
    uSunDir: { value: sunDirection ?? fog.uFogSunDir.value },
    uHazeSunColor: { value: customHaze ?? fog.uFogSunFogColor.value },
    uHazeBackColor: { value: customHaze ?? fog.uFogBackColor.value },
    uFogStart: liveNumber('uFogStart'),
    uFogEnd: liveNumber('uFogEnd'),
    uFogMaxFactor: liveNumber('uFogMaxFactor'),
    uFogHeightFalloff: liveNumber('uFogHeightFalloff'),
    uFogHeightBase: liveNumber('uFogHeightBase'),
    fogColor: { value: new THREE.Color() },
    fogNear: { value: 1 },
    fogFar: { value: 1000 },
    fogDensity: { value: 0.00025 },
  };
}

/**
 * Converge a fog-patched built-in material (horizon silhouettes / village
 * roofs / poplars) toward the live `scene.fog.color`: keeps three's built-in
 * `fog` flag enabled so `fogColor` is refreshed every preset, then mixes the
 * fragment toward `fogColor` along the same distance ramp the field ring and
 * exit extensions use — every ring element is 100 % fog colour by 2 km, so
 * silhouettes and treelines never pop as a dark band against the sky.
 */
function applyHorizonSkyConvergence<T extends THREE.Material>(material: T): T {
  const fogMaterial = material as T & { fog?: boolean };
  fogMaterial.fog = true;
  const previousOnBeforeCompile = material.onBeforeCompile;
  const previousCacheKey = material.customProgramCacheKey
    ? material.customProgramCacheKey.call(material)
    : '';
  const startLit = HORIZON_SKY_FADE_START.toFixed(1);
  const endLit = HORIZON_SKY_FADE_END.toFixed(1);
  material.onBeforeCompile = (shader, renderer) => {
    if (typeof previousOnBeforeCompile === 'function') {
      previousOnBeforeCompile.call(material, shader, renderer);
    }
    if (shader.fragmentShader.includes('yutai-horizon-sky-convergence')) return;
    const glsl = `
	// yutai-horizon-sky-convergence
	#ifdef USE_FOG
	{
		float yutaiSkyDist = distance( vFogWorldPos, cameraPosition );
		float yutaiSkyFade = smoothstep( ${startLit}, ${endLit}, yutaiSkyDist );
		gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, yutaiSkyFade );
	}
	#endif
`;
    const anchorLine = 'gl_FragColor.rgb = mix( gl_FragColor.rgb, yutaiFogColor, yutaiFogFactor );';
    if (shader.fragmentShader.includes(anchorLine)) {
      shader.fragmentShader = shader.fragmentShader.replace(anchorLine, `${anchorLine}\n${glsl}`);
    }
  };
  material.customProgramCacheKey = () => `${previousCacheKey}::yutai-horizon-sky-convergence`;
  material.needsUpdate = true;
  return material;
}

/** 层 1：单张环形地面网格，采样 512×512 拼布农田贴图并融入远处定向雾霭。 */
export function buildHorizonFieldRing(options: HorizonFieldRingOptions = {}): THREE.Mesh {
  const coreBounds = options.coreBounds ?? DEFAULT_CORE_BOUNDS;
  const outerRadius = options.outerRadius ?? DEFAULT_OUTER_RADIUS;

  const geometry = buildFieldRingGeometry(coreBounds, outerRadius);
  const fieldMap = createHorizonFieldTexture();
  const material = new THREE.ShaderMaterial({
    name: 'HorizonFieldRingShader',
    uniforms: {
      uTime: { value: 0 },
      ...buildHazeUniforms(options.hazeColor, options.sunDirection),
      uFieldMap: { value: fieldMap },
      uFieldTileMeters: { value: FIELD_TILE_METERS },
      // 径向融入地平线雾霭：外缘 98% 半径处完全融入，杜绝环边界硬截断
      uOuterFadeStart: { value: outerRadius * 0.64 },
      uOuterFadeEnd: { value: outerRadius * 0.98 },
    },
    vertexShader: FIELD_VERTEX_SHADER,
    fragmentShader: FIELD_FRAGMENT_SHADER,
    side: THREE.FrontSide,
    // 启用 three 内置 scene.fog uniform 刷新（fogColor/fogNear/fogFar）
    fog: true,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 12,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'horizon-fields';
  // 比核心区地面低 2 cm，避免任何共面闪烁
  mesh.position.y = -0.02;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

/* -------------------------------------------------------------------------- */
/*  层 2：出城主干道与西支河远景延伸带                                            */
/* -------------------------------------------------------------------------- */

const EXTENSION_VERTEX_SHADER = /* glsl */ `
attribute vec2 aUv;
attribute float aKind;

varying vec3 vWorldPos;
varying vec2 vUv;
varying float vKind;

void main() {
  vec4 worldPos = modelMatrix * vec4(position, 1.0);
  vWorldPos = worldPos.xyz;
  vUv = aUv;
  vKind = aKind;
  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

const EXTENSION_FRAGMENT_SHADER = /* glsl */ `
uniform float uTime;
uniform vec3 uSunColor;
uniform vec3 uAsphaltA;
uniform vec3 uAsphaltB;
uniform vec3 uLineColor;
uniform vec3 uRiverDeep;
uniform vec3 uRiverShallow;
uniform float uFadeStart;
uniform float uFadeEnd;

varying vec3 vWorldPos;
varying vec2 vUv;
varying float vKind;

${NOISE_GLSL}
${HAZE_GLSL}

void main() {
  vec2 p = vWorldPos.xz;
  vec3 col;
  // 随共享太阳方向变化的明暗（午后 1.0 → 黄昏 ~0.48 → 入夜 ~0.02）
  float day = smoothstep(0.02, 0.30, clamp(uSunDir.y, 0.0, 1.0));

  if (vKind < 0.5) {
    // 出城公路 / 乡间延伸路：暖灰沥青 + 碎石路肩 + 抗锯齿实线边线 + 中央虚线
    float grain = vnoise(p * 0.35);
    col = mix(uAsphaltA, uAsphaltB, grain);
    float u = vUv.x;
    float v = vUv.y;
    float dist = length(vWorldPos - cameraPosition);

    // 屏幕空间导数 → 随距离自适应抗锯齿宽度，避免远处标线 / 路肩亚像素采样闪烁
    float du = max(fwidth(u), 0.0006);
    float dv = max(fwidth(v), 0.02);

    // 碎石 / 干土路肩（外缘 ≈ 0..11.5% 宽度）：浅暖灰尘土肩带，柔和内收进沥青
    float shoulderDist = min(u, 1.0 - u);
    float shoulderMask = 1.0 - smoothstep(0.05 - du, 0.118 + du, shoulderDist);
    // 肩带颗粒随距离退化到均值，杜绝中远景砂砾噪声摩尔纹
    float gravelDetail = 1.0 - smoothstep(48.0, 240.0, dist);
    float gravelGrain = mix(
      0.5,
      0.55 * vnoise(p * 1.7) + 0.45 * vnoise(p * 0.42 + vec2(11.7, 3.4)),
      gravelDetail
    );
    vec3 gravelCol = mix(uAsphaltA * 1.5, uAsphaltB * 1.95, gravelGrain);
    gravelCol *= vec3(1.07, 1.0, 0.84); // 暖尘土色
    col = mix(col, gravelCol, shoulderMask * 0.82);

    // 最外缘土坡接触压暗（近段保留，远处随距离消退避免整条路发灰）
    float outerVerge = 1.0 - smoothstep(0.0, 0.03 + du, shoulderDist);
    col = mix(col, col * 0.8, outerVerge * (1.0 - smoothstep(140.0, 460.0, dist)));

    // 实线边线：碎石肩内沿的浅米色细线，fwidth 覆盖率抗锯齿（远距离自动变淡而不是断续）
    float edgeLine = 1.0 - smoothstep(0.0075 - du, 0.0075 + du, abs(shoulderDist - 0.085));

    // 中央虚线：沿路方向按 fwidth 抗锯齿，远距离退化为等能量淡灰虚线，无“铁路轨枕”闪烁
    float dashPeriod = 14.0;
    float dashPhase = fract(v / dashPeriod);
    float dashAa = clamp(dv / dashPeriod, 0.004, 0.5);
    float dash = smoothstep(0.42 - dashAa, 0.42 + dashAa, dashPhase)
               * (1.0 - smoothstep(0.965 - dashAa, 0.965 + dashAa, dashPhase));
    float centerLine = (1.0 - smoothstep(0.0085 - du, 0.0085 + du, abs(u - 0.5))) * dash;

    // 标线可读距离由 40–180 m 延展到 110–620 m 并随距离柔和收淡：
    // 保持乡村道路克制的低对比度，远端由 horizonApplyAtmosphere 无缝融雾
    float markFade = 1.0 - smoothstep(110.0, 620.0, v);
    float markContrast = (edgeLine * 0.34 + centerLine * 0.42) * markFade;
    markContrast *= mix(1.0, 0.68, smoothstep(60.0, 420.0, v));
    col = mix(col, uLineColor, clamp(markContrast, 0.0, 1.0));
  } else {
    // 西支河：深青水面 + 缓慢波纹 + 低角度暖阳碎金
    float ripple = 0.6 * vnoise(p * 0.075 + vec2(0.0, uTime * 0.35))
                 + 0.4 * vnoise(p * 0.21 + vec2(uTime * 0.14, 0.0));
    col = mix(uRiverDeep, uRiverShallow, smoothstep(0.35, 0.78, ripple));

    float bank = smoothstep(0.0, 0.16, vUv.x) * smoothstep(1.0, 0.84, vUv.x);
    col = mix(col * 0.68, col, bank);

    vec3 viewDir = normalize(cameraPosition - vWorldPos);
    vec3 refl = reflect(-viewDir, vec3(0.0, 1.0, 0.0));
    float spec = pow(max(dot(refl, normalize(uSunDir)), 0.0), 26.0);
    float sparkle = pow(max(ripple, 0.0), 5.0);
    // 碎金高光随残阳衰减，避免入夜远河仍出现午后强度反光
    col += uSunColor * spec * (0.4 + 0.8 * sparkle) * mix(0.12, 1.0, day);
  }

  // 随共享太阳方向变化的明暗（黄昏 / 入夜渐暗，与周边建筑和农田同步）
  col *= mix(0.58, 1.0, day);

  // 与全场一致的定向高度雾 + 沿延伸方向 3,000 m 处彻底雾灭（endFade 达 1.0），
  // 末端颜色精确收敛到天空地平线色，杜绝齐根截断与地平线色差台阶
  float endFade = smoothstep(uFadeStart, uFadeEnd, vUv.y);
  col = horizonApplyAtmosphere(col, vWorldPos, endFade);

  gl_FragColor = vec4(col, 1.0);

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export interface HorizonExtensionOptions {
  sunDirection?: THREE.Vector3;
  hazeColor?: THREE.ColorRepresentation;
  /** 未指定 length 的出口默认延伸长度（米，默认 3000）。 */
  defaultLength?: number;
  /** 雾灭起止（米）；省略时按最长出口长度的 68% / 98% 自动取值。 */
  fadeStart?: number;
  fadeEnd?: number;
}

/**
 * 层 2：把出口列表（湖陵一路/二路、观鱼大道、鱼新一路、西支河……）合并为
 * 单张带状网格（1 Draw Call），沿出城方向延伸至 3,000 m 雾灭处。
 */
export function buildExitExtensions(
  exits: ReadonlyArray<HorizonExit>,
  options: HorizonExtensionOptions = {},
): THREE.Mesh | null {
  const positions: number[] = [];
  const uvs: number[] = [];
  const kinds: number[] = [];
  const indices: number[] = [];
  let vertexCount = 0;
  let maxLength = 0;
  const defaultLength = options.defaultLength ?? DEFAULT_EXTENSION_LENGTH;

  for (const exit of exits) {
    const px = exit.position[0];
    const pz = exit.position[1];
    const [ddx, ddz] = exit.direction;
    const dirLen = Math.hypot(ddx, ddz);
    if (!Number.isFinite(dirLen) || dirLen < 1e-6) continue;
    if (!Number.isFinite(px) || !Number.isFinite(pz)) continue;

    const ux = ddx / dirLen;
    const uz = ddz / dirLen;
    // 右法线（世界 XZ 平面）
    const rx = -uz;
    const rz = ux;

    const width = Math.max(exit.width, 1);
    const length = Math.max(exit.length ?? defaultLength, 1);
    const isRiver = exit.kind === 'river';
    const kind = isRiver ? 1 : 0;
    const y = isRiver ? 0.06 : 0.1;
    const segments = Math.max(4, Math.ceil(length / 180));
    // 起点略压入核心区 4 m，保证与核心区道路 / 河道接缝连续
    const startBack = 4;
    const halfW = width * 0.5;
    const base = vertexCount;

    for (let i = 0; i <= segments; i++) {
      const along = -startBack + (i / segments) * (length + startBack);
      const cx = px + ux * along;
      const cz = pz + uz * along;
      const alongUv = Math.max(0, along + startBack);
      positions.push(cx - rx * halfW, y, cz - rz * halfW);
      positions.push(cx + rx * halfW, y, cz + rz * halfW);
      uvs.push(0, alongUv, 1, alongUv);
      kinds.push(kind, kind);
      vertexCount += 2;
    }

    for (let i = 0; i < segments; i++) {
      const a = base + i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices.push(a, c, b, b, c, d);
    }
    maxLength = Math.max(maxLength, length);
  }

  if (indices.length === 0) return null;

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('aUv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('aKind', new THREE.Float32BufferAttribute(kinds, 1));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();

  const material = new THREE.ShaderMaterial({
    name: 'HorizonExtensionShader',
    uniforms: {
      uTime: { value: 0 },
      ...buildHazeUniforms(options.hazeColor, options.sunDirection),
      uSunColor: { value: new THREE.Color(ATMOSPHERE.sunColor) },
      uAsphaltA: { value: new THREE.Color('#64676c') },
      uAsphaltB: { value: new THREE.Color('#555960') },
      uLineColor: { value: new THREE.Color('#e2d8c2') },
      uRiverDeep: { value: new THREE.Color('#3a5f66') },
      uRiverShallow: { value: new THREE.Color('#517d80') },
      uFadeStart: { value: options.fadeStart ?? maxLength * 0.68 },
      uFadeEnd: { value: options.fadeEnd ?? maxLength * 0.98 },
    },
    vertexShader: EXTENSION_VERTEX_SHADER,
    fragmentShader: EXTENSION_FRAGMENT_SHADER,
    side: THREE.DoubleSide,
    // 启用 three 内置 scene.fog uniform 刷新（fogColor/fogNear/fogFar）
    fog: true,
    // 强 polygon offset：远处斜坡视图下 24-bit 深度精度不足，靠深度偏移杜绝与农田环闪烁
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -16,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'horizon-exit-extensions';
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

/* -------------------------------------------------------------------------- */
/*  层 3：外围城郊低模剪影合并网格                                                */
/* -------------------------------------------------------------------------- */

export type HorizonPoint2D = readonly [number, number] | { readonly x: number; readonly z: number };

/** 外围 Overture 建筑轮廓（高度米）；点支持 [x,z] 或 {x,z}。 */
export interface HorizonFootprint {
  points?: ReadonlyArray<HorizonPoint2D>;
  /** `points` 的别名，便于直接透传数据管线对象。 */
  footprint?: ReadonlyArray<HorizonPoint2D>;
  polygon?: ReadonlyArray<HorizonPoint2D>;
  /** 建筑高度（米），缺省用 defaultHeight。 */
  height?: number;
  /** 底部标高（米），默认 0。 */
  baseHeight?: number;
  /** 可选颜色覆盖，默认从低饱和暖灰 / 米灰调色板按位置哈希取色。 */
  color?: THREE.ColorRepresentation;
}

export interface HorizonSilhouetteOptions {
  defaultHeight?: number;
  /** 提供时跳过质心落在核心区内的轮廓，避免与核心区精细建筑重叠。 */
  coreBounds?: CoreBounds;
  /** 提供时只保留距原点不超过该半径的轮廓（米），如 2500–2800。 */
  maxRadius?: number;
}

export interface HorizonSilhouettesGeometryHandle {
  geometry: THREE.BufferGeometry;
  count: number;
}

// Wave 10（QA-7 P2-5）：鲁西南乡村抹灰/屋面色板改为低饱和暖乡村色 ——
// 墙面不再统一亮白，改为暖石色 / 赭黄泥灰 / 淡陶土 / 陈年灰泥 / 暗砖粉等哑光抹灰；
// 屋面分陶土红瓦、风化暖青灰瓦（原冷蓝灰）、陈旧暖灰瓦，并新增仓棚专用
// 「风化暖青灰板瓦 / 暗铁锈红彩钢瓦 / 褪色蓝色彩钢瓦 / 陈旧暖灰水泥瓦」系，逐仓哈希混排。
// Wave 12：补回鲁西南县城边缘最常见的蓝色夹芯板彩钢顶（低饱和褪色钢蓝，避免荧光蓝）。
const SILHOUETTE_PLASTER_PALETTE = [
  '#d2c3a5', // 浅麦秸泥抹灰
  '#c8b696', // 暖石色抹灰
  '#bea680', // 赭黄泥灰
  '#cbb49b', // 淡陶土色抹灰
  '#bca98c', // 暖灰黄抹灰
  '#b6a58a', // 风化暖石
  '#b99b72', // 土坯赭石
  '#c9bca2', // 陈年灰泥
  '#b1967e', // 暗砖粉
  '#a99c86', // 灰褐抹灰
];
const VILLAGE_ROOF_TERRACOTTA = ['#b56646', '#a85c3e', '#bd7150', '#9f5437', '#b26b4c', '#a2634b'];
const VILLAGE_ROOF_SLATE = ['#6b6861', '#767066', '#5f5e59', '#7c756a', '#696660'];
const VILLAGE_ROOF_GREY = ['#8c8476', '#7f786b', '#958c7d', '#867d6f'];
const VILLAGE_ROOF_SHED_SLATE = ['#6a6c66', '#75766f', '#5e615d', '#7d7c73', '#6e7069'];
const VILLAGE_ROOF_SHED_RUST = ['#7a4335', '#723d31', '#854a3a', '#69382e', '#884e3c'];
// Wave 12：褪色蓝色彩钢瓦（县城边缘厂房 / 粮仓 / 冷库最常见的大面积蓝色夹芯板顶，
// 压低饱和与明度，随高度雾融为灰蓝远景，不抢镜、不发荧光）。
const VILLAGE_ROOF_SHED_BLUE = ['#46657d', '#3e5b73', '#527289', '#395469', '#4c6c84', '#456179'];
const VILLAGE_ROOF_RIDGE_FACTOR = 0.86;
// Wave 12：县城边缘 2–6 层多层住宅的平屋顶水泥面（略带风化深浅）。
const TOWN_BLOCK_ROOF_DECK = ['#8a857a', '#7e796f', '#938e82', '#858075', '#767166'];

/** 农村民居墙面 / 瓦顶图集尺寸（512²，ClampToEdge）。 */
const VILLAGE_ATLAS_SIZE = 512;
/** 墙面色带在 UV 中的高度范围（下部为瓦顶条纹带 v∈[0,0.25]）。 */
const VILLAGE_WALL_V0 = 0.25;
const VILLAGE_WALL_V1 = 1.0;
const VILLAGE_ROOF_V1 = 0.245;
const VILLAGE_BAY_METERS = 4.2;
const VILLAGE_STOREY_METERS = 3.0;

interface HorizonFacadeTextures {
  map: THREE.CanvasTexture;
  emissiveMap: THREE.CanvasTexture;
}

/**
 * 程序化鲁西南乡村民居图集（512²，单材质 / 单 Draw Call）：
 * - 墙面带（canvas y 0..384 → UV v 0.25..1.0）：左半为带小窗的开间抹灰，
 *   右半为无窗素抹灰开间；底脚勒脚压暗、檐口带落影；
 * - 瓦顶带（canvas y 384..512 → UV v 0..0.245）：沿坡向的灰白瓦垄条纹，
 *   乘以顶点色后呈现陶土红瓦 / 青灰瓦 / 石板瓦 / 彩钢瓦的屋面；
 * - emissiveMap：与左半开间小窗同位稀疏暖黄亮窗，供黄昏由 setDuskGlow 点亮。
 */
function createHorizonFacadeTextures(): HorizonFacadeTextures {
  const size = VILLAGE_ATLAS_SIZE;
  const wallBottom = Math.round(size * (1 - VILLAGE_WALL_V0)); // canvas y where roof band starts
  const bandHalf = size / 2;
  const windowBay = { x0: bandHalf * 0.5 - 78, x1: bandHalf * 0.5 + 78, y0: 118, y1: 262 };
  // 两个开间分别在 u∈[0,0.5]（带窗）与 u∈[0.5,1]（素墙）绘制；canvas x=0 对应 u=0。
  const winLeft = windowBay.x0;
  const winRight = windowBay.x1;

  const mapCanvas = document.createElement('canvas');
  mapCanvas.width = size;
  mapCanvas.height = size;
  const ctx = mapCanvas.getContext('2d');
  if (!ctx) throw new Error('Horizon village wall texture: 2D canvas context unavailable');

  const emissiveCanvas = document.createElement('canvas');
  emissiveCanvas.width = size;
  emissiveCanvas.height = size;
  const ectx = emissiveCanvas.getContext('2d');
  if (!ectx) throw new Error('Horizon village emissive texture: 2D canvas context unavailable');

  // ---- Wall plaster base (near-white so vertex tints carry the hue) ----
  ctx.fillStyle = '#f1ece1';
  ctx.fillRect(0, 0, size, wallBottom);
  ectx.fillStyle = '#000000';
  ectx.fillRect(0, 0, size, size);

  // Weathering: vertical rain streaks + subtle blotches (deterministic)
  const rand = mulberry32(20260824);
  for (let i = 0; i < 64; i++) {
    const sx = rand() * size;
    const sw = 2 + rand() * 10;
    const sh = 40 + rand() * 180;
    const sy = rand() * 120;
    const g = ctx.createLinearGradient(sx, sy, sx, sy + sh);
    g.addColorStop(0, 'rgba(120, 104, 82, 0.14)');
    g.addColorStop(1, 'rgba(120, 104, 82, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(sx, sy, sw, sh);
  }
  for (let i = 0; i < 40; i++) {
    const bx = rand() * size;
    const by = rand() * wallBottom;
    const br = 12 + rand() * 42;
    const g = ctx.createRadialGradient(bx, by, 0, bx, by, br);
    g.addColorStop(0, rand() < 0.5 ? 'rgba(255, 250, 236, 0.16)' : 'rgba(116, 102, 82, 0.10)');
    g.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(bx - br, by - br, br * 2, br * 2);
  }
  // Dado / plinth (lower ~9% of the wall band) + damp line
  const dadoTop = wallBottom - Math.round(wallBottom * 0.1);
  ctx.fillStyle = 'rgba(126, 118, 104, 0.42)';
  ctx.fillRect(0, dadoTop, size, wallBottom - dadoTop);
  ctx.fillStyle = 'rgba(70, 64, 54, 0.35)';
  ctx.fillRect(0, dadoTop, size, 2.5);
  // Eave shadow along the top edge (drawn at canvas top = UV v 1)
  const eave = ctx.createLinearGradient(0, 0, 0, 34);
  eave.addColorStop(0, 'rgba(58, 52, 44, 0.46)');
  eave.addColorStop(1, 'rgba(58, 52, 44, 0)');
  ctx.fillStyle = eave;
  ctx.fillRect(0, 0, size, 34);

  // ---- Window bay (left half, u ∈ [0, 0.5]) ----
  const drawWindow = (target: CanvasRenderingContext2D, lit: boolean): void => {
    const w = winRight - winLeft;
    const h = windowBay.y1 - windowBay.y0;
    // recessed frame / reveal
    target.fillStyle = lit ? 'rgba(52, 46, 38, 0.55)' : 'rgba(64, 56, 46, 0.55)';
    target.fillRect(winLeft - 8, windowBay.y0 - 8, w + 16, h + 16);
    // glass
    if (lit) {
      target.fillStyle = '#ffd08a';
      target.fillRect(winLeft, windowBay.y0, w, h);
      const wg = target.createLinearGradient(winLeft, windowBay.y0, winLeft, windowBay.y1);
      wg.addColorStop(0, 'rgba(255, 236, 190, 0.85)');
      wg.addColorStop(1, 'rgba(255, 176, 96, 0.75)');
      target.fillStyle = wg;
      target.fillRect(winLeft, windowBay.y0, w, h);
    } else {
      target.fillStyle = '#3a4954';
      target.fillRect(winLeft, windowBay.y0, w, h);
      const wg = target.createLinearGradient(0, windowBay.y0, 0, windowBay.y1);
      wg.addColorStop(0, 'rgba(150, 168, 178, 0.55)');
      wg.addColorStop(0.5, 'rgba(62, 78, 90, 0.2)');
      wg.addColorStop(1, 'rgba(20, 26, 32, 0.5)');
      target.fillStyle = wg;
      target.fillRect(winLeft, windowBay.y0, w, h);
    }
    // mullions + sill
    target.fillStyle = 'rgba(214, 206, 192, 0.82)';
    target.fillRect(winLeft + w / 2 - 2, windowBay.y0, 4, h);
    target.fillRect(winLeft, windowBay.y0 + h / 2 - 2, w, 4);
    target.fillStyle = 'rgba(236, 230, 218, 0.85)';
    target.fillRect(winLeft - 10, windowBay.y1 + 8, w + 20, 7);
  };
  // window drawn only on the map (not emissive): build glass on map separately
  drawWindow(ctx, false);
  // lit emissive window on the emissive canvas (warm glow)
  {
    const w = winRight - winLeft;
    const h = windowBay.y1 - windowBay.y0;
    ectx.fillStyle = '#ffd08a';
    ectx.fillRect(winLeft + 5, windowBay.y0 + 5, w - 10, h - 10);
    ectx.fillStyle = '#ffbf6b';
    ectx.fillRect(winLeft + 5, windowBay.y0 + 5, (w - 10) * 0.48, h - 10);
    ectx.fillStyle = '#000000';
    ectx.fillRect(winLeft + w / 2 - 3, windowBay.y0, 6, h);
    ectx.fillRect(winLeft, windowBay.y0 + h / 2 - 3, w, 6);
  }

  // ---- Roof tile band (canvas y wallBottom..size → UV v 0..0.245) ----
  const roofH = size - wallBottom;
  // Neutral light base multiplied by roof vertex colours (tints to terracotta/slate)
  ctx.fillStyle = '#e9e6e1';
  ctx.fillRect(0, wallBottom, size, roofH);
  const rows = 9;
  for (let r = 0; r < rows; r++) {
    const y = wallBottom + Math.round((r / rows) * roofH);
    // shadow line under each tile course + highlight lip
    ctx.fillStyle = 'rgba(52, 48, 44, 0.34)';
    ctx.fillRect(0, y, size, 3);
    ctx.fillStyle = 'rgba(255, 250, 242, 0.34)';
    ctx.fillRect(0, y + 3, size, 2);
  }
  for (let i = 0; i < 160; i++) {
    const x = rand() * size;
    const y = wallBottom + rand() * roofH;
    const l = 6 + rand() * 20;
    ctx.fillStyle = rand() < 0.5 ? 'rgba(60, 54, 48, 0.10)' : 'rgba(255, 248, 236, 0.12)';
    ctx.fillRect(x, y, 2 + rand() * 6, 1.5);
    if (rand() < 0.25) ctx.fillRect(x, y, 1.5, l * 0.2);
  }

  const map = new THREE.CanvasTexture(mapCanvas);
  map.name = 'HorizonVillageAtlasTexture';
  map.wrapS = THREE.ClampToEdgeWrapping;
  map.wrapT = THREE.ClampToEdgeWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const emissiveMap = new THREE.CanvasTexture(emissiveCanvas);
  emissiveMap.name = 'HorizonVillageAtlasEmissiveTexture';
  emissiveMap.wrapS = THREE.ClampToEdgeWrapping;
  emissiveMap.wrapT = THREE.ClampToEdgeWrapping;
  emissiveMap.colorSpace = THREE.SRGBColorSpace;
  emissiveMap.anisotropy = 2;

  return { map, emissiveMap };
}

type Point2 = [number, number];
type Vec3Tuple = [number, number, number];
type RGB3 = [number, number, number];

function pointInPolygon(px: number, pz: number, pts: ReadonlyArray<Point2>): boolean {
  let inside = false;
  let j = pts.length - 1;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[j]!;
    const intersects =
      a[1] > pz !== b[1] > pz &&
      px < ((b[0] - a[0]) * (pz - a[1])) / (b[1] - a[1] || 1e-9) + a[0];
    if (intersects) inside = !inside;
    j = i;
  }
  return inside;
}

function parsePoint2D(point: HorizonPoint2D): [number, number] {
  if (Array.isArray(point)) {
    const arr = point as readonly [number, number];
    return [Number(arr[0]), Number(arr[1])];
  }
  const obj = point as { x: number; z: number };
  return [Number(obj.x), Number(obj.z)];
}

function hash2(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43755.5453;
  return s - Math.floor(s);
}

function hexToLinearRgb(hex: string): RGB3 {
  const [r, g, b] = parseHexRgb(hex);
  const c = new THREE.Color();
  c.setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
  return [c.r, c.g, c.b];
}

const _VILLAGE_WALL_RGB = SILHOUETTE_PLASTER_PALETTE.map((h) => hexToLinearRgb(h));
const _VILLAGE_ROOF_RGB = {
  terracotta: VILLAGE_ROOF_TERRACOTTA.map((h) => hexToLinearRgb(h)),
  slate: VILLAGE_ROOF_SLATE.map((h) => hexToLinearRgb(h)),
  grey: VILLAGE_ROOF_GREY.map((h) => hexToLinearRgb(h)),
  shedSlate: VILLAGE_ROOF_SHED_SLATE.map((h) => hexToLinearRgb(h)),
  shedRust: VILLAGE_ROOF_SHED_RUST.map((h) => hexToLinearRgb(h)),
  shedBlue: VILLAGE_ROOF_SHED_BLUE.map((h) => hexToLinearRgb(h)),
};
const _TOWN_ROOF_DECK_RGB = TOWN_BLOCK_ROOF_DECK.map((h) => hexToLinearRgb(h));
/** 村庭院落点睛植被（低多边形绿篱 / 阔叶庭院树）低饱和橄榄绿与灰褐树干（线性）。 */
const _VILLAGE_HEDGE_RGB = ['#56683b', '#4d5f35', '#5f7042', '#536638'].map((h) => hexToLinearRgb(h));
const _VILLAGE_TREE_CROWN_RGB = ['#4a5d35', '#53673b', '#41542e', '#5a6c41'].map((h) => hexToLinearRgb(h));
const _VILLAGE_TREE_TRUNK_RGB = ['#584a3b', '#4f4335', '#625240'].map((h) => hexToLinearRgb(h));

function scaleRgb(c: RGB3, f: number): RGB3 {
  return [c[0] * f, c[1] * f, c[2] * f];
}

/**
 * 层 3 核心：外围 Overture 建筑轮廓 → 低模县城边缘剪影合并网格。
 * - 按 Overture 轮廓自带高度分层：≥ 7.5 m 且平面足够大的非仓棚轮廓生成
 *   2–6 层县城边缘多层住宅楼（抹灰立面逐层重复开间窗带 + 平屋顶 + 女儿墙 +
 *   楼梯间出屋面）；其余为 1–2 层鲁西南农居（抹灰墙体 + 人字形坡屋顶：陶土红瓦 /
 *   青灰瓦 / 陈旧暖灰瓦，沿长轴 1–3 段踏步错落）；超大跨度轮廓（>38 m）降为
 *   蓝 / 红 / 灰彩钢顶农仓 / 厂房群（不再挤出成统一的 4 开间 × 4 层灰米色板楼墙环）。
 * - 墙面按 ~4.2 m 开间细分采样乡村墙图集（带窗 / 素墙开间交替），山墙三角
 *   采样抹灰；屋面按坡向采样灰白瓦垄条纹并乘以瓦色顶点色 → 单材质单网格。
 * - 所有顶点色保持低饱和乡村色调，叠加统一距离坡道收敛到 scene.fog.color。
 */
export function buildHorizonSilhouettesGeometry(
  footprints: ReadonlyArray<HorizonFootprint>,
  options: HorizonSilhouetteOptions = {},
): HorizonSilhouettesGeometryHandle {
  const positions: number[] = [];
  const colors: number[] = [];
  const uvs: number[] = [];
  const defaultHeight = options.defaultHeight ?? 7.5;
  const core = options.coreBounds;
  const maxRadius = options.maxRadius;
  const maxRadiusSq = maxRadius !== undefined ? maxRadius * maxRadius : Infinity;

  let count = 0;

  const pushVertex = (x: number, y: number, z: number, u: number, v: number, color: RGB3): void => {
    positions.push(x, y, z);
    uvs.push(u, v);
    colors.push(color[0], color[1], color[2]);
  };

  /** Emit a flat quad; winding is flipped so the face normal follows (hintX,hintY,hintZ). */
  const pushQuadHint = (
    a: Vec3Tuple,
    b: Vec3Tuple,
    c: Vec3Tuple,
    d: Vec3Tuple,
    color: RGB3,
    ua: [number, number],
    ub: [number, number],
    uc: [number, number],
    ud: [number, number],
    hx: number,
    hy: number,
    hz: number,
  ): void => {
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const flip = nx * hx + ny * hy + nz * hz < 0;
    const p1 = flip ? d : b;
    const p2 = flip ? b : d;
    const u1 = flip ? ud : ub;
    const u2 = flip ? ub : ud;
    pushVertex(a[0], a[1], a[2], ua[0], ua[1], color);
    pushVertex(p1[0], p1[1], p1[2], u1[0], u1[1], color);
    pushVertex(c[0], c[1], c[2], uc[0], uc[1], color);
    pushVertex(a[0], a[1], a[2], ua[0], ua[1], color);
    pushVertex(c[0], c[1], c[2], uc[0], uc[1], color);
    pushVertex(p2[0], p2[1], p2[2], u2[0], u2[1], color);
  };

  /** Emit a flat triangle oriented toward (hx,hy,hz). */
  const pushTriHint = (
    a: Vec3Tuple,
    b: Vec3Tuple,
    c: Vec3Tuple,
    color: RGB3,
    ua: [number, number],
    ub: [number, number],
    uc: [number, number],
    hx: number,
    hy: number,
    hz: number,
  ): void => {
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const flip = nx * hx + ny * hy + nz * hz < 0;
    const p1 = flip ? c : b;
    const p2 = flip ? b : c;
    const u1 = flip ? uc : ub;
    const u2 = flip ? ub : uc;
    pushVertex(a[0], a[1], a[2], ua[0], ua[1], color);
    pushVertex(p1[0], p1[1], p1[2], u1[0], u1[1], color);
    pushVertex(p2[0], p2[1], p2[2], u2[0], u2[1], color);
  };

  /* ---- 村庭院落点缀（Wave 10）：低矮绿篱段 + 阔叶庭院树，全部写入同一剪影几何体 ----
   * 均采样乡村图集「素抹灰开间」(u∈[0.54,0.94], v∈[0.36,0.90]，避开窗格 / 墙裙 / 瓦带 / 檐影)，
   * 乘以顶点色得到带斑驳抹灰纹理的哑光植被色；emissiveMap 在该区域为纯黑，黄昏不发光。
   * 不新增材质 / 纹理 / 网格 / 碰撞体（Draw Call 与桶结构不变）。 */
  type YardW = (along: number, across: number, y: number) => Vec3Tuple;

  /** 低矮绿篱段：沿/横局部坐标的扁长方体，4 侧面 + 顶面（10 三角形）。 */
  const pushYardBox = (
    W: YardW,
    ax: number,
    az: number,
    px: number,
    pz: number,
    along: number,
    across: number,
    halfLen: number,
    halfWide: number,
    yBase: number,
    height: number,
    color: RGB3,
  ): void => {
    const yT = yBase + height;
    const a0 = along - halfLen;
    const a1 = along + halfLen;
    const c0 = across - halfWide;
    const c1 = across + halfWide;
    const u0 = 0.55;
    const u1 = 0.93;
    const v0 = 0.37;
    const v1 = 0.72;
    pushQuadHint(W(a0, c1, yBase), W(a1, c1, yBase), W(a1, c1, yT), W(a0, c1, yT), color, [u0, v0], [u1, v0], [u1, v1], [u0, v1], px, 0, pz);
    pushQuadHint(W(a0, c0, yBase), W(a1, c0, yBase), W(a1, c0, yT), W(a0, c0, yT), color, [u0, v0], [u1, v0], [u1, v1], [u0, v1], -px, 0, -pz);
    pushQuadHint(W(a1, c0, yBase), W(a1, c1, yBase), W(a1, c1, yT), W(a1, c0, yT), color, [u0, v0], [u1, v0], [u1, v1], [u0, v1], ax, 0, az);
    pushQuadHint(W(a0, c0, yBase), W(a0, c1, yBase), W(a0, c1, yT), W(a0, c0, yT), color, [u0, v0], [u1, v0], [u1, v1], [u0, v1], -ax, 0, -az);
    pushQuadHint(W(a0, c0, yT), W(a1, c0, yT), W(a1, c1, yT), W(a0, c1, yT), color, [u0, v0], [u1, v0], [u1, v1], [u0, v1], 0, 1, 0);
  };

  /** 阔叶庭院树：四棱树干 + 六边形双锥树冠（8 + 12 = 20 三角形）。 */
  const pushYardTree = (
    W: YardW,
    ax: number,
    az: number,
    px: number,
    pz: number,
    along: number,
    across: number,
    yBase: number,
    height: number,
    crownR: number,
    trunkCol: RGB3,
    crownCol: RGB3,
  ): void => {
    const trunkH = height * 0.42;
    const tr = Math.max(0.16, height * 0.045);
    const corners: Array<[number, number]> = [
      [-tr, -tr],
      [tr, -tr],
      [tr, tr],
      [-tr, tr],
    ];
    for (let i = 0; i < 4; i++) {
      const p = corners[i]!;
      const n = corners[(i + 1) % 4]!;
      const mx = (p[0] + n[0]) * 0.5;
      const mz = (p[1] + n[1]) * 0.5;
      pushQuadHint(
        W(along + p[0], across + p[1], yBase),
        W(along + n[0], across + n[1], yBase),
        W(along + n[0], across + n[1], yBase + trunkH),
        W(along + p[0], across + p[1], yBase + trunkH),
        trunkCol,
        [0.56, 0.38],
        [0.62, 0.38],
        [0.62, 0.72],
        [0.56, 0.72],
        ax * mx + px * mz,
        0,
        az * mx + pz * mz,
      );
    }
    const crownBaseY = yBase + trunkH * 0.9;
    const crownTopY = yBase + height;
    const midY = crownBaseY + (crownTopY - crownBaseY) * 0.44;
    const sides = 6;
    const ring: Vec3Tuple[] = [];
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2 + 0.35;
      ring.push(W(along + Math.cos(a) * crownR, across + Math.sin(a) * crownR, midY));
    }
    const topP = W(along, across, crownTopY);
    const botP = W(along, across, crownBaseY);
    const colTop = scaleRgb(crownCol, 1.09);
    const colBot = scaleRgb(crownCol, 0.8);
    for (let i = 0; i < sides; i++) {
      const p = ring[i]!;
      const n = ring[(i + 1) % sides]!;
      const midx = (p[0] + n[0]) * 0.5 - topP[0];
      const midz = (p[2] + n[2]) * 0.5 - topP[2];
      pushTriHint(p, n, topP, colTop, [0.60, 0.40], [0.68, 0.40], [0.64, 0.88], midx, 0.6, midz);
      pushTriHint(p, n, botP, colBot, [0.60, 0.40], [0.68, 0.40], [0.64, 0.34], midx, -0.6, midz);
    }
  };

  for (let fi = 0; fi < footprints.length; fi++) {
    const fp = footprints[fi];
    if (!fp) continue;
    const raw = fp.points ?? fp.footprint ?? fp.polygon;
    if (!raw || raw.length < 3) continue;

    const pts: Point2[] = [];
    for (let i = 0; i < raw.length; i++) {
      const rawPoint = raw[i];
      if (!rawPoint) continue;
      const [x, z] = parsePoint2D(rawPoint);
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      const prev = pts[pts.length - 1];
      if (prev && Math.abs(prev[0] - x) < 1e-4 && Math.abs(prev[1] - z) < 1e-4) continue;
      pts.push([x, z]);
    }
    if (pts.length < 3) continue;

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let cx = 0;
    let cz = 0;
    for (const pt of pts) {
      if (pt[0] < minX) minX = pt[0];
      if (pt[0] > maxX) maxX = pt[0];
      if (pt[1] < minZ) minZ = pt[1];
      if (pt[1] > maxZ) maxZ = pt[1];
      cx += pt[0];
      cz += pt[1];
    }
    cx /= pts.length;
    cz /= pts.length;

    if (core && cx > core.minX && cx < core.maxX && cz > core.minZ && cz < core.maxZ) continue;
    if (cx * cx + cz * cz > maxRadiusSq) continue;

    let area2 = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      if (!a || !b) continue;
      area2 += a[0] * b[1] - b[0] * a[1];
    }
    if (Math.abs(area2) < 1e-3) continue;

    const spanX = maxX - minX;
    const spanZ = maxZ - minZ;
    const bboxCx = (minX + maxX) * 0.5;
    const bboxCz = (minZ + maxZ) * 0.5;
    // 大跨度轮廓按大范围田块 / 村集体仓棚处理（不强行套民居）
    const longSpan = Math.max(spanX, spanZ);
    const shortSpan = Math.max(3.5, Math.min(spanX, spanZ));
    // 屋脊沿包围盒长轴方向
    const ridgeAlongX = spanX >= spanZ;
    const ax = ridgeAlongX ? 1 : 0;
    const az = ridgeAlongX ? 0 : 1;
    // 横坡（法向）单位向量
    const px = ridgeAlongX ? 0 : 1;
    const pz = ridgeAlongX ? -1 : 0;

    const pick = hash2(cx + fi * 0.37, cz - fi * 0.71);
    const plasterBase: RGB3 =
      fp.color !== undefined
        ? hexToLinearRgb(
            // 支持 #RRGGBB / 常见 rgb() 都不必要；仅 hex 与 fallback
            typeof fp.color === 'string' && /^#?[0-9a-fA-F]{3,6}$/.test(fp.color)
              ? fp.color.startsWith('#')
                ? fp.color
                : `#${fp.color}`
              : '#dcd3c2',
          )
        : _VILLAGE_WALL_RGB[Math.floor(pick * _VILLAGE_WALL_RGB.length) % _VILLAGE_WALL_RGB.length] ?? [0.74, 0.66, 0.54];

    const isShed = longSpan > 38;
    // Wave 12：Overture 轮廓自带的建筑高度（5.0 / 8.0 / 10.5 / 13.5 / 18.0 m ≈ 1–6 层）此前被忽略，
    // 全部压成 1–2 层农宅。现对非仓棚轮廓中高度 ≥ 7.5 m 且平面尺度足够者，按 2–6 层县城边缘
    // 多层住宅楼（平屋顶 + 女儿墙 + 楼梯间出屋面）生成；其余维持 1–2 层鲁西南农宅。
    const declaredHeight =
      typeof fp.height === 'number' && Number.isFinite(fp.height) && fp.height > 0
        ? fp.height
        : undefined;
    const isTownBlock =
      !isShed &&
      declaredHeight !== undefined &&
      declaredHeight >= 7.5 &&
      longSpan >= 13 &&
      shortSpan >= 8;
    const townFloors = isTownBlock
      ? Math.min(6, Math.max(2, Math.round((declaredHeight ?? defaultHeight) / 3.4)))
      : 1;
    // Wave 10：超长仓棚轮廓（>38 m）拆分为 2–5 座彼此脱开的独立农仓 —— 每座占原长轴约 19 m 的
    // 一个分位，但只占用该分位的 58–88%（余量成为 2–8 m 的院落通道/夹巷），进深与横向位置各自
    // 收缩错位（不再沿同一条墙线拉通），檐高 / 屋脊高 / 屋面材质逐座独立；若某仓进深大于占位长度
    // 则屋脊自动转 90° 沿其自身长边 → 连续白墙长棚变为参差错落的农仓群。农宅仍为 1–3 段踏步错落。
    // 多层住宅楼保持整体单栋（不拆段），避免一栋楼被错切成连排小房。
    const segCount = isShed
      ? Math.max(2, Math.min(5, Math.round(longSpan / 19)))
      : isTownBlock
        ? 1
        : Math.max(1, Math.min(3, Math.round(longSpan / 13)));
    const segSpan = longSpan / segCount;
    const halfShort = shortSpan * 0.5;
    const baseY = fp.baseHeight ?? 0;
    /** 院落点缀用：以轮廓包围盒中心与长/短轴构造的局部→世界映射。 */
    const Wb = (along: number, across: number, y: number): Vec3Tuple => [
      bboxCx + ax * along + px * across,
      y,
      bboxCz + az * along + pz * across,
    ];

    for (let si = 0; si < segCount; si++) {
      const sHash = hash2(cx + si * 13.7 + fi * 0.53, cz - si * 7.1 - fi * 0.29);
      const sHash2 = hash2(cx - si * 5.3 + 4.1, cz + si * 9.9 - 2.7);
      const sHash3 = hash2(cx + si * 11.3 - 8.1, cz - si * 3.7 + 5.9);
      // 分仓 / 分段平面布局：偏移量相对轮廓包围盒中心（longOffset 沿长轴，shortOffset 沿短轴）
      let longOffset: number;
      let shortOffset: number;
      let wallHalfLen: number;
      let wallHalfWide: number;
      let bax = ax;
      let baz = az;
      let bpx = px;
      let bpz = pz;
      if (isShed) {
        const halfLongAxis = segSpan * (0.29 + 0.15 * sHash); // 沿原长轴半占位：58–88% 分位
        const halfShortAxis = halfShort * (0.52 + 0.36 * sHash2); // 沿原短轴半进深：52–88%
        longOffset = -longSpan * 0.5 + (si + 0.5) * segSpan + (sHash3 - 0.5) * Math.max(0, segSpan - halfLongAxis * 2) * 0.85;
        shortOffset = (sHash3 - 0.5) * 2 * Math.max(0, halfShort - halfShortAxis) * 0.8;
        const swap = halfShortAxis > halfLongAxis;
        wallHalfLen = swap ? halfShortAxis : halfLongAxis;
        wallHalfWide = swap ? halfLongAxis : halfShortAxis;
        if (swap) {
          // 屋脊沿该仓自身长边（原短轴方向）旋转 90°
          bax = px;
          baz = pz;
          bpx = -ax;
          bpz = -az;
        }
      } else if (isTownBlock) {
        // 多层住宅楼：居中整体一栋，四周仅做轻微收分（不偏轴错位）
        const inset = 0.25 + sHash2 * 0.35;
        longOffset = 0;
        shortOffset = 0;
        wallHalfLen = Math.max(3.2, longSpan * 0.5 - inset);
        wallHalfWide = Math.max(2.8, shortSpan * 0.5 - inset * 0.6);
      } else {
        longOffset = -longSpan * 0.5 + (si + 0.5) * segSpan;
        // 檐口略收分 + 山墙进深略收放：避免整齐一刀切，产生村居参差感
        const inset = 0.15 + sHash2 * 0.35;
        wallHalfLen = Math.max(1.2, segSpan * 0.5 - inset);
        wallHalfWide = Math.max(1.6, (halfShort - inset * 0.6) * (0.88 + 0.16 * sHash3));
        shortOffset = (sHash3 - 0.5) * 2 * Math.max(0, halfShort - wallHalfWide) * 0.7;
      }
      const centerX = bboxCx + ax * longOffset + px * shortOffset;
      const centerZ = bboxCz + az * longOffset + pz * shortOffset;

      // 高度：仓棚 2.6–5.2 m（高大数据仓棚再抬 0.9–1.9 m）；多层住宅楼按 Overture 高度取 2–6 层；
      // 农宅以低矮 1 层为主，Overture 高度 ≥ 7.5 m 的农宅略偏 2 层。
      let wallH: number;
      if (isShed) {
        wallH = 2.6 + sHash * 1.5 + (sHash2 > 0.78 ? 1.1 : 0);
        if (declaredHeight !== undefined && declaredHeight >= 10) wallH += 0.9 + sHash3 * 1.0;
      } else if (isTownBlock) {
        const storeyH = Math.min(3.3, Math.max(2.85, (declaredHeight ?? defaultHeight) / townFloors));
        wallH = townFloors * storeyH;
      } else {
        const twoStorey =
          declaredHeight !== undefined
            ? declaredHeight >= 7.5
            : hash2(cx + si * 3.3 + 1.7, cz - si * 2.9 - 4.2) > 0.74;
        wallH = twoStorey ? 5.4 + sHash * 1.7 : 3.1 + sHash * 1.5;
        if (segCount > 1 && si > 0) wallH = Math.max(2.9, wallH + (sHash2 - 0.5) * 1.8);
      }
      const baseH = Math.min(Math.max(defaultHeight * 0.35, 2.8), 6.2);
      if (!isTownBlock) {
        wallH = Math.min(Math.max(wallH, 2.8), Math.max(baseH + (isShed ? 4.2 : 2.4), isShed ? 7.0 : 6.4));
      }
      const topY = baseY + wallH;

      // 屋面类型：仓棚五系混排（风化暖青灰板瓦 / 暗铁锈红彩钢 / 褪色蓝色彩钢 / 陶土红瓦 / 陈旧暖灰水泥瓦）；
      // 农宅以陶土红瓦为主（56%），配风化暖青灰瓦（24%）与陈旧暖灰瓦（20%）。
      // 多层住宅楼不走坡瓦屋面（下方以平屋顶 + 女儿墙替代）。
      const roofPick = hash2(cx + si * 1.9 + 3.3, cz + si * 4.7 - 5.1);
      let roofColor: RGB3;
      let roofRise: number;
      if (isShed) {
        if (roofPick < 0.22) {
          roofColor = _VILLAGE_ROOF_RGB.shedSlate[Math.floor(roofPick * 43.7) % VILLAGE_ROOF_SHED_SLATE.length] ?? [0.16, 0.16, 0.15];
          roofRise = 0.95 + sHash2 * 1.25;
        } else if (roofPick < 0.44) {
          roofColor = _VILLAGE_ROOF_RGB.shedRust[Math.floor(roofPick * 37.1) % VILLAGE_ROOF_SHED_RUST.length] ?? [0.24, 0.09, 0.07];
          roofRise = 0.9 + sHash2 * 1.15;
        } else if (roofPick < 0.70) {
          roofColor = _VILLAGE_ROOF_RGB.shedBlue[Math.floor(roofPick * 83.3) % VILLAGE_ROOF_SHED_BLUE.length] ?? [0.07, 0.13, 0.19];
          roofRise = 0.85 + sHash2 * 1.05;
        } else if (roofPick < 0.85) {
          roofColor = _VILLAGE_ROOF_RGB.terracotta[Math.floor(roofPick * 29.3) % VILLAGE_ROOF_TERRACOTTA.length] ?? [0.42, 0.14, 0.07];
          roofRise = Math.min(2.5, wallHalfWide * 0.4 + 0.55);
        } else {
          roofColor = _VILLAGE_ROOF_RGB.grey[Math.floor(roofPick * 61.7) % VILLAGE_ROOF_GREY.length] ?? [0.22, 0.2, 0.17];
          roofRise = 0.9 + sHash2 * 1.2;
        }
        roofRise = Math.min(roofRise, wallHalfWide * 0.62 + 0.5);
      } else if (roofPick < 0.56) {
        roofColor = _VILLAGE_ROOF_RGB.terracotta[Math.floor(roofPick * 31.7) % VILLAGE_ROOF_TERRACOTTA.length] ?? [0.42, 0.14, 0.07];
        roofRise = Math.min(2.9, wallHalfWide * (0.38 + 0.14 * sHash3) + 0.5);
      } else if (roofPick < 0.8) {
        roofColor = _VILLAGE_ROOF_RGB.slate[Math.floor(roofPick * 53.1) % VILLAGE_ROOF_SLATE.length] ?? [0.1, 0.14, 0.18];
        roofRise = Math.min(2.6, wallHalfWide * (0.32 + 0.12 * sHash3) + 0.45);
      } else {
        roofColor = _VILLAGE_ROOF_RGB.grey[Math.floor(roofPick * 71.3) % VILLAGE_ROOF_GREY.length] ?? [0.22, 0.2, 0.17];
        roofRise = Math.min(2.4, wallHalfWide * (0.3 + 0.12 * sHash3) + 0.4);
      }
      // 墙面：仓棚逐座、约 45% 农宅按自身哈希独立取低饱和乡村抹灰色（暖石 / 赭黄 / 淡陶土 / 灰泥）；
      // fp.color 显式覆盖时仍以覆盖色为准。
      let wallBase = plasterBase;
      if (fp.color === undefined && (isShed || isTownBlock || sHash > 0.55)) {
        const wallPick = hash2(cx + si * 6.1 + 13.9, cz - si * 8.3 + 7.7);
        wallBase = _VILLAGE_WALL_RGB[Math.floor(wallPick * 713) % _VILLAGE_WALL_RGB.length] ?? plasterBase;
      }
      const wallColor = scaleRgb(wallBase, 0.88 + sHash2 * 0.2);
      const gableColor = scaleRgb(wallColor, 0.93);

      /** Local (along, across, y) → world. */
      const W = (along: number, across: number, y: number): Vec3Tuple => [
        centerX + bax * along + bpx * across,
        y,
        centerZ + baz * along + bpz * across,
      ];

      const wallLen = wallHalfLen * 2;
      const wallWide = wallHalfWide * 2;
      const bay = VILLAGE_BAY_METERS;

      // 多层住宅楼每个楼层独立采样一遍墙图集立面带（带窗 / 素墙开间交替 + 楼层线），
      // 农宅 / 仓棚保持单层整高映射。
      const storeys = isTownBlock ? townFloors : 1;
      const storeyHeight = wallH / storeys;

      // ---- Long side walls (along ±ridge, facing ±across) ----
      const longBays = Math.max(1, Math.min(isTownBlock ? 8 : 6, Math.round(wallLen / bay)));
      for (const side of [-1, 1] as const) {
        for (let b = 0; b < longBays; b++) {
          const a0 = -wallHalfLen + (b / longBays) * wallLen;
          const a1 = -wallHalfLen + ((b + 1) / longBays) * wallLen;
          for (let f = 0; f < storeys; f++) {
            const bayHash = hash2(
              cx + si * 7.7 + b * 3.3 + f * 1.9,
              cz - si * 5.1 + side * 11.3 - f * 2.3,
            );
            const hasWindow = bayHash > (isTownBlock ? 0.42 : 0.34);
            const u0 = hasWindow ? 0.0 : 0.5;
            const u1 = hasWindow ? 0.5 : 1.0;
            const y0 = baseY + f * storeyHeight;
            const y1 = y0 + storeyHeight;
            const a = W(a0, side * wallHalfWide, y0);
            const bb = W(a1, side * wallHalfWide, y0);
            const c = W(a1, side * wallHalfWide, y1);
            const d = W(a0, side * wallHalfWide, y1);
            // 保持纹理不镜像：沿各侧统一从左到右
            pushQuadHint(
              a,
              bb,
              c,
              d,
              wallColor,
              [u0, VILLAGE_WALL_V0],
              [u1, VILLAGE_WALL_V0],
              [u1, VILLAGE_WALL_V1],
              [u0, VILLAGE_WALL_V1],
              bpx * side,
              0,
              bpz * side,
            );
          }
        }
      }

      // ---- Short end walls (along ±ridge, facing ±along) + gable triangles ----
      const ridgeY = topY + roofRise;
      for (const end of [-1, 1] as const) {
        const endAlong = end * wallHalfLen;
        const endBays = Math.max(1, Math.min(isTownBlock ? 4 : 3, Math.round(wallWide / bay)));
        for (let b = 0; b < endBays; b++) {
          const c0 = -wallHalfWide + (b / endBays) * wallWide;
          const c1 = -wallHalfWide + ((b + 1) / endBays) * wallWide;
          for (let f = 0; f < storeys; f++) {
            const bayHash = hash2(
              cx - si * 4.3 + b * 2.7 + f * 1.7,
              cz + si * 6.1 + end * 9.7 - f * 2.1,
            );
            const hasWindow = bayHash > (isTownBlock ? 0.62 : 0.55);
            const u0 = hasWindow ? 0.0 : 0.5;
            const u1 = hasWindow ? 0.5 : 1.0;
            const y0 = baseY + f * storeyHeight;
            const y1 = y0 + storeyHeight;
            const a = W(endAlong, c0, y0);
            const bb = W(endAlong, c1, y0);
            const c = W(endAlong, c1, y1);
            const d = W(endAlong, c0, y1);
            pushQuadHint(
              a,
              bb,
              c,
              d,
              wallColor,
              [u0, VILLAGE_WALL_V0],
              [u1, VILLAGE_WALL_V0],
              [u1, VILLAGE_WALL_V1],
              [u0, VILLAGE_WALL_V1],
              bax * end,
              0,
              baz * end,
            );
          }
        }
        if (!isTownBlock) {
          // Gable triangle above the end wall (sampled from the blank plaster band)
          const g0 = W(endAlong, -wallHalfWide, topY);
          const g1 = W(endAlong, wallHalfWide, topY);
          const g2 = W(endAlong, 0, ridgeY);
          pushTriHint(
            g0,
            g1,
            g2,
            gableColor,
            [0.55, VILLAGE_WALL_V1 - 0.02],
            [0.95, VILLAGE_WALL_V1 - 0.02],
            [0.75, VILLAGE_WALL_V1 - 0.32],
            bax * end,
            0,
            baz * end,
          );
        }
      }

      if (isTownBlock) {
        // ---- Wave 12：2–6 层县城边缘多层住宅 —— 平屋顶 + 女儿墙 + 楼梯间出屋面 ----
        const parapetH = 0.55 + sHash2 * 0.28;
        const parapetTopY = topY + parapetH;
        const deckY = parapetTopY - 0.08;
        const parapetCol = scaleRgb(wallColor, 0.9);
        const deckCol =
          _TOWN_ROOF_DECK_RGB[Math.floor(sHash3 * 733) % _TOWN_ROOF_DECK_RGB.length] ?? [0.25, 0.23, 0.2];
        const pLen = wallHalfLen;
        const pWide = wallHalfWide;
        for (const side of [-1, 1] as const) {
          pushQuadHint(
            W(-pLen, side * pWide, topY),
            W(pLen, side * pWide, topY),
            W(pLen, side * pWide, parapetTopY),
            W(-pLen, side * pWide, parapetTopY),
            parapetCol,
            [0.55, 0.37],
            [0.93, 0.37],
            [0.93, 0.62],
            [0.55, 0.62],
            bpx * side,
            0,
            bpz * side,
          );
        }
        for (const end of [-1, 1] as const) {
          pushQuadHint(
            W(end * pLen, -pWide, topY),
            W(end * pLen, pWide, topY),
            W(end * pLen, pWide, parapetTopY),
            W(end * pLen, -pWide, parapetTopY),
            parapetCol,
            [0.55, 0.37],
            [0.93, 0.37],
            [0.93, 0.62],
            [0.55, 0.62],
            bax * end,
            0,
            baz * end,
          );
        }
        // 平屋顶水泥屋面（封顶 + 远景俯视可见）
        pushQuadHint(
          W(-pLen, -pWide, deckY),
          W(pLen, -pWide, deckY),
          W(pLen, pWide, deckY),
          W(-pLen, pWide, deckY),
          deckCol,
          [0.56, 0.38],
          [0.92, 0.38],
          [0.92, 0.68],
          [0.56, 0.68],
          0,
          1,
          0,
        );
        // 楼梯间出屋面（3 层及以上、约 70% 概率；直接落在屋面上，无悬空）
        if (townFloors >= 3 && sHash3 > 0.3) {
          const bw = Math.min(2.2, pWide * 0.32);
          const bl = Math.min(3.0, pLen * 0.28);
          if (bw > 0.9 && bl > 1.2) {
            const bAlong = (sHash2 < 0.5 ? -1 : 1) * Math.max(0, pLen - bl - 0.9);
            const bAcross = (sHash - 0.5) * 2 * Math.max(0, pWide - bw - 0.7);
            const bBase = deckY;
            const bTop = bBase + 2.1 + sHash * 0.6;
            const bCol = scaleRgb(wallColor, 0.93);
            const bVen = [0.56, 0.38] as [number, number];
            const bVen2 = [0.92, 0.38] as [number, number];
            const bVtop = [0.92, 0.66] as [number, number];
            const bVtop2 = [0.56, 0.66] as [number, number];
            pushQuadHint(W(bAlong - bl, bAcross + bw, bBase), W(bAlong + bl, bAcross + bw, bBase), W(bAlong + bl, bAcross + bw, bTop), W(bAlong - bl, bAcross + bw, bTop), bCol, bVen, bVen2, bVtop, bVtop2, bpx, 0, bpz);
            pushQuadHint(W(bAlong - bl, bAcross - bw, bBase), W(bAlong + bl, bAcross - bw, bBase), W(bAlong + bl, bAcross - bw, bTop), W(bAlong - bl, bAcross - bw, bTop), bCol, bVen, bVen2, bVtop, bVtop2, -bpx, 0, -bpz);
            pushQuadHint(W(bAlong + bl, bAcross - bw, bBase), W(bAlong + bl, bAcross + bw, bBase), W(bAlong + bl, bAcross + bw, bTop), W(bAlong + bl, bAcross - bw, bTop), bCol, bVen, bVen2, bVtop, bVtop2, bax, 0, baz);
            pushQuadHint(W(bAlong - bl, bAcross - bw, bBase), W(bAlong - bl, bAcross + bw, bBase), W(bAlong - bl, bAcross + bw, bTop), W(bAlong - bl, bAcross - bw, bTop), bCol, bVen, bVen2, bVtop, bVtop2, -bax, 0, -baz);
            pushQuadHint(W(bAlong - bl, bAcross - bw, bTop), W(bAlong + bl, bAcross - bw, bTop), W(bAlong + bl, bAcross + bw, bTop), W(bAlong - bl, bAcross + bw, bTop), scaleRgb(deckCol, 0.94), [0.56, 0.38], [0.92, 0.38], [0.92, 0.68], [0.56, 0.68], 0, 1, 0);
          }
        }
      } else {
        // ---- Pitched (gable) roof with eaves overhang ----
        const overhang = isShed ? 0.3 + sHash2 * 0.22 : 0.48 + sHash3 * 0.18;
        const oLen = wallHalfLen + overhang;
        const oWide = wallHalfWide + overhang;
        const eaveY = topY - 0.12;
        const upNormY = oWide;
        const upNormSide = roofRise;
        // UV v: eave 0 → ridge VILLAGE_ROOF_V1; u spans 0..1 across eave length
        for (const side of [-1, 1] as const) {
          const a = W(-oLen, side * oWide, eaveY);
          const b = W(oLen, side * oWide, eaveY);
          const c = W(oLen, 0, ridgeY);
          const d = W(-oLen, 0, ridgeY);
          const col = side > 0 ? roofColor : scaleRgb(roofColor, VILLAGE_ROOF_RIDGE_FACTOR);
          pushQuadHint(
            a,
            b,
            c,
            d,
            col,
            [0.02, 0.0],
            [0.98, 0.0],
            [0.98, VILLAGE_ROOF_V1],
            [0.02, VILLAGE_ROOF_V1],
            bpx * side * upNormSide,
            upNormY,
            bpz * side * upNormSide,
          );
        }
        // Small ridge cap strip (warmer / darker line along ridge)
        const capW = 0.28;
        const capCol = scaleRgb(roofColor, 0.78);
        for (const side of [-1, 1] as const) {
          const a = W(-oLen, 0, ridgeY + 0.05);
          const b = W(oLen, 0, ridgeY + 0.05);
          const c = W(oLen, side * capW, ridgeY - 0.02);
          const d = W(-oLen, side * capW, ridgeY - 0.02);
          pushQuadHint(
            a,
            b,
            c,
            d,
            capCol,
            [0.02, VILLAGE_ROOF_V1],
            [0.98, VILLAGE_ROOF_V1],
            [0.98, VILLAGE_ROOF_V1 - 0.12],
            [0.02, VILLAGE_ROOF_V1 - 0.12],
            bpx * side,
            1,
            bpz * side,
          );
        }
      }
    }

    // ---- Wave 10：院落绿篱 / 阔叶庭院树点缀（并入同一剪影几何体；0 新增 Draw Call / 0 碰撞体） ----
    {
      const yardPick = hash2(cx * 1.37 + 17.7, cz * 0.71 - 9.4);
      const yardPick2 = hash2(cx * 0.83 - 23.1, cz * 1.19 + 12.6);
      const yardPick3 = hash2(cx * 1.11 + 5.3, cz * 0.61 - 31.2);
      const hedgeCol = _VILLAGE_HEDGE_RGB[Math.floor(yardPick2 * 977) % _VILLAGE_HEDGE_RGB.length] ?? [0.1, 0.14, 0.08];
      const crownCol = _VILLAGE_TREE_CROWN_RGB[Math.floor(yardPick3 * 733) % _VILLAGE_TREE_CROWN_RGB.length] ?? [0.08, 0.12, 0.06];
      const trunkCol = _VILLAGE_TREE_TRUNK_RGB[Math.floor(yardPick * 431) % _VILLAGE_TREE_TRUNK_RGB.length] ?? [0.11, 0.09, 0.07];
      if (isShed) {
        // 仓院：沿一侧长边 1–2 段低绿篱（≤1.3 m）+ 端部 1–2 株庭院树（槐 / 榆 / 枣，3.3–4.8 m）
        const side = yardPick < 0.5 ? 1 : -1;
        const hedgeHalf = Math.min(longSpan * 0.22, 2.2 + 4.2 * yardPick3);
        const hedgeAlong = Math.max(-longSpan * 0.5 + hedgeHalf, Math.min(longSpan * 0.5 - hedgeHalf, -longSpan * 0.5 + longSpan * (0.14 + 0.22 * yardPick2) + hedgeHalf));
        pushYardBox(Wb, ax, az, px, pz, hedgeAlong, side * (halfShort + 0.85), hedgeHalf, 0.42, baseY, 0.95 + 0.32 * yardPick, hedgeCol);
        if (yardPick2 > 0.35) {
          pushYardBox(Wb, ax, az, px, pz, longSpan * 0.5 - hedgeHalf - longSpan * 0.08, -side * (halfShort + 0.85), hedgeHalf * 0.62, 0.4, baseY, 0.85 + 0.3 * yardPick3, hedgeCol);
        }
        const treeAlong = (yardPick3 < 0.5 ? -1 : 1) * (longSpan * 0.5 + 1.6);
        const treeAcross = (yardPick2 < 0.5 ? -1 : 1) * (halfShort - 1.4);
        pushYardTree(Wb, ax, az, px, pz, treeAlong, treeAcross, baseY, 3.3 + 1.5 * yardPick, 1.25 + 0.45 * yardPick2, trunkCol, crownCol);
        if (yardPick2 > 0.5) {
          pushYardTree(Wb, ax, az, px, pz, -treeAlong * 0.86, -treeAcross * 0.55, baseY, 2.7 + 1.2 * yardPick3, 1.05 + 0.35 * yardPick, trunkCol, crownCol);
        }
      } else if (yardPick < 0.32) {
        // 农宅院落：约 1/3 农户一侧低绿篱，其中近半带 1 株庭院树（疏密有致）
        const side = yardPick2 < 0.5 ? 1 : -1;
        const hedgeHalf = Math.max(1.2, Math.min(longSpan * 0.3, 1.3 + 1.7 * yardPick3));
        const hedgeAlong = (yardPick3 - 0.5) * Math.max(0, longSpan - 2 * hedgeHalf) * 0.7;
        pushYardBox(Wb, ax, az, px, pz, hedgeAlong, side * (halfShort + 0.8), hedgeHalf, 0.4, baseY, 0.85 + 0.3 * yardPick3, hedgeCol);
        if (yardPick < 0.15) {
          const treeAlong = (yardPick2 < 0.5 ? -1 : 1) * (longSpan * 0.5 + 1.5);
          const treeAcross = -side * halfShort * 0.5;
          pushYardTree(Wb, ax, az, px, pz, treeAlong, treeAcross, baseY, 2.9 + 1.3 * yardPick2, 1.05 + 0.4 * yardPick3, trunkCol, crownCol);
        }
      }
    }
    count++;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return { geometry, count };
}

/**
 * 层 3：`buildHorizonSilhouettes(footprints)` —— 1 个静态 Mesh / BufferGeometry 合并网格。
 * 乡村墙 / 瓦顶图集 + 黄昏稀疏暖窗 emissive（`emissive` 0xffc982，默认
 * emissiveIntensity = 0，由 setDuskGlow 点亮）；无轮廓时返回 null。
 */
export function buildHorizonSilhouettes(
  footprints: ReadonlyArray<HorizonFootprint>,
  options: HorizonSilhouetteOptions = {},
): THREE.Mesh | null {
  if (!footprints || footprints.length === 0) return null;
  const { geometry, count } = buildHorizonSilhouettesGeometry(footprints, options);
  if (count === 0) {
    geometry.dispose();
    return null;
  }
  const { map, emissiveMap } = createHorizonFacadeTextures();
  const material = new THREE.MeshLambertMaterial({
    name: 'HorizonSilhouetteMaterial',
    vertexColors: true,
    map,
    emissiveMap,
    emissive: 0xffc982,
    emissiveIntensity: 0,
  });
  // 与全城建筑共用同一套定向高度雾 uniform，随午后 / 黄昏 / 入夜自动融入雾霭；
  // 再叠加统一距离坡道收敛到 100% scene.fog.color，消除地平线剪影硬边。
  applyDirectionalHeightFog(material, getDefaultFogUniforms());
  applyHorizonSkyConvergence(material);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'horizon-silhouettes';
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

/* -------------------------------------------------------------------------- */
/*  层 4：鲁西南平原白杨防风林带                                                  */
/* -------------------------------------------------------------------------- */

export interface PoplarBeltOptions {
  coreBounds?: CoreBounds;
  exits?: ReadonlyArray<HorizonExit>;
  outerRadius?: number;
  /** 实例数量上限（默认 3400，单 InstancedMesh / 1 Draw Call）。 */
  treeCount?: number;
  seed?: number;
}

/**
 * Wave 11：白杨 / 柳树冠与树干的逐株色调微调（近白浅色乘子）。
 * 树叶的橄榄绿高光 / 冷调暗部 / 浅灰白树皮由 α-cutout 叶片图集（createPoplarFoliageTexture）承载，
 * 实例色只做逐株的暖黄 / 灰绿 / 青绿微差，避免整片林带单一色相或灰白“粉绿”。
 */
const POPLAR_COLORS = [
  '#eef2dc',
  '#e6edd0',
  '#f2f0d4',
  '#dfe8c8',
  '#eaeace',
  '#d8e4c4',
  '#f0ecd0',
  '#e2e8d0',
  // 青绿 / 橄榄 / 暖黄点缀（索引 8–10），打破整片林带单一色相
  '#d2e6d2',
  '#f4efd8',
  '#e8f0d6',
];

function isInExitCorridor(x: number, z: number, exits: ReadonlyArray<HorizonExit>): boolean {
  for (const exit of exits) {
    const [ddx, ddz] = exit.direction;
    const len = Math.hypot(ddx, ddz);
    if (!Number.isFinite(len) || len < 1e-6) continue;
    const ux = ddx / len;
    const uz = ddz / len;
    const rx = x - exit.position[0];
    const rz = z - exit.position[1];
    const along = rx * ux + rz * uz;
    const length = exit.length ?? DEFAULT_EXTENSION_LENGTH;
    if (along < -20 || along > length + 20) continue;
    const perp = Math.abs(rx * uz - rz * ux);
    if (perp < exit.width * 0.5 + 12) return true;
  }
  return false;
}

/**
 * 仅统计「穿越北边界向北延伸」的出口走廊（与北边界过渡带 / 北缘林丛同一判据）：
 * 首尾方向近似东西向、仅止于北边界的道路（如三贤路）不把整条北缘带误判为走廊。
 */
function isInNorthExitCorridor(x: number, z: number, northZ: number, exits: ReadonlyArray<HorizonExit>): boolean {
  for (const exit of exits) {
    if (Math.abs(exit.position[1] - northZ) > 20) continue;
    const [ddx, ddz] = exit.direction;
    const len = Math.hypot(ddx, ddz);
    if (!Number.isFinite(len) || len < 1e-6) continue;
    const ux = ddx / len;
    const uz = ddz / len;
    if (uz > -0.35) continue;
    const rx = x - exit.position[0];
    const rz = z - exit.position[1];
    const along = rx * ux + rz * uz;
    if (along < -30 || along > (exit.length ?? DEFAULT_EXTENSION_LENGTH) + 20) continue;
    const perp = Math.abs(rx * uz - rz * ux);
    if (perp < exit.width * 0.5 + 12) return true;
  }
  return false;
}

interface PoplarSite {
  x: number;
  z: number;
  rotation: number;
  leanX: number;
  leanZ: number;
  heightScale: number;
  widthScale: number;
  colorIndex: number;
  colorJitter: number;
}

/** 树形：0 = 高窄柱形白杨；1 = 多瓣白杨；2 = 宽冠圆润柳 / 榆。 */
type PoplarForm = 0 | 1 | 2;

function createPoplarSite(rand: () => number, x: number, z: number, prominent: boolean): PoplarSite {
  const paletteLength = POPLAR_COLORS.length;
  const formRoll = rand();
  const form: PoplarForm = formRoll < 0.16 ? 2 : formRoll < 0.44 ? 1 : 0;
  let heightScale: number;
  let widthScale: number;
  let colorIndex: number;
  let colorJitter: number;

  if (form === 2) {
    // 宽冠圆润柳 / 榆：矮而宽展，多团树冠层叠成圆顶轮廓
    heightScale = 0.56 + rand() * 0.2;
    widthScale = 1.02 + rand() * 0.32;
    // 偏橄榄 / 暖鼠尾草色相（色板后半段）
    colorIndex = 4 + Math.floor(rand() * (paletteLength - 4));
    colorJitter = 0.9 + rand() * 0.18;
  } else if (form === 1) {
    // 多瓣白杨：中等偏高，冠幅略宽、侧冠错落不规则
    heightScale = prominent ? 0.92 + rand() * 0.38 : 0.8 + rand() * 0.4;
    widthScale = prominent ? 0.72 + rand() * 0.28 : 0.66 + rand() * 0.3;
    colorIndex = Math.floor(rand() * paletteLength) % paletteLength;
    colorJitter = prominent ? 0.9 + rand() * 0.18 : 0.88 + rand() * 0.16;
  } else {
    // 柱形高白杨：窄而高，保持鲁西南防风林带的主体轮廓
    heightScale = prominent ? 1.04 + rand() * 0.4 : 0.86 + rand() * 0.44;
    widthScale = prominent ? 0.52 + rand() * 0.2 : 0.46 + rand() * 0.22;
    colorIndex = Math.floor(rand() * (paletteLength - 3)) % (paletteLength - 3);
    colorJitter = prominent ? 0.9 + rand() * 0.18 : 0.88 + rand() * 0.16;
  }

  return {
    x,
    z,
    rotation: rand() * Math.PI * 2,
    // 轻微自然倾斜（±3° 左右），打破全部垂直站立的“复制粘贴”感
    leanX: (rand() - 0.5) * 0.11,
    leanZ: (rand() - 0.5) * 0.11,
    heightScale,
    widthScale,
    colorIndex,
    colorJitter,
  };
}

/**
 * 鲁西南平原标志性的白杨防风林带（北缘 + 北部田埂），在 Shot 16 北望机位清晰可见：
 *  1. 北缘连续防风林带 —— 紧贴核心区北边界外侧 16 / 34 / 54 m 三排错位列植，
 *     横贯东西两侧各外延 220 m，仅在城市出口道路 / 河道走廊处留缺口；
 *     遮盖“城区 → 农田”的灰褐过渡带，并让北缘地平线呈现连续林冠轮廓。
 *  2. 北部田埂林带 —— 与农田拼布贴图同一 160 m 网格、同一旋转角
 *     （FIELD_GRID_ANGLE），在核心区北边界外 430 m 深的乡村带上沿田埂 / 灌渠
 *     成行种植（成簇、留村口豁口），形成层叠后退的方格防风林网。
 */
function generateNorthWindbreakSites(
  coreBounds: CoreBounds,
  outerRadius: number,
  exits: ReadonlyArray<HorizonExit>,
  rand: () => number,
): PoplarSite[] {
  const out: PoplarSite[] = [];
  const northEdge = coreBounds.minZ;
  const bandDepth = 430;
  const bandFar = northEdge - bandDepth;
  const xMin = coreBounds.minX - 220;
  const xMax = coreBounds.maxX + 220;
  const plantRadius = Math.min(Math.max(outerRadius - 120, 700), 3600);
  const plantRadiusSq = plantRadius * plantRadius;
  const radialOk = (x: number, z: number): boolean => x * x + z * z <= plantRadiusSq;
  const inCore = (x: number, z: number): boolean =>
    x > coreBounds.minX - 2 && x < coreBounds.maxX + 2 && z > coreBounds.minZ - 2 && z < coreBounds.maxZ + 2;

  // --- 1) 北缘三排错位连续林带（紧贴核心区北边界外侧） ---
  const edgeRows = [northEdge - 16, northEdge - 34, northEdge - 54];
  const edgeSpacing = 8.5;
  for (let row = 0; row < edgeRows.length; row++) {
    const zRow = edgeRows[row]!;
    const stagger = row % 2 === 0 ? 0 : edgeSpacing * 0.5;
    const first = Math.ceil((xMin - stagger) / edgeSpacing) * edgeSpacing + stagger + (rand() - 0.5) * 4;
    // 株距随机抖动（0.72–1.28 倍），避免等距排列的“栅栏”感
    for (let x = first; x <= xMax; x += edgeSpacing * (0.72 + rand() * 0.56)) {
      const jx = x + (rand() - 0.5) * 3.0;
      const jz = zRow + (rand() - 0.5) * 4.2;
      if (inCore(jx, jz) || !radialOk(jx, jz)) continue;
      if (isInExitCorridor(jx, jz, exits)) continue;
      // 偶发村口 / 田间豁口，避免机械连墙感
      const gapNoise = Math.sin(jx * 0.011 + row * 1.7) + 0.6 * Math.sin(jx * 0.031 - row * 0.9);
      if (gapNoise > 1.26) continue;
      if (rand() < 0.07) continue;
      out.push(createPoplarSite(rand, jx, jz, true));
    }
  }

  // --- 2) 北部田埂 / 灌渠林带（与农田贴图 160 m 网格同向） ---
  const sinA = Math.sin(FIELD_GRID_ANGLE);
  const cosA = Math.cos(FIELD_GRID_ANGLE);
  const gridStep = 160;
  const treeStep = 9.5;

  const tryRidgePoint = (x: number, z: number, ridgeId: number, t: number): void => {
    if (x < xMin || x > xMax || z > northEdge - 72 || z < bandFar) return;
    if (inCore(x, z) || !radialOk(x, z)) return;
    if (isInExitCorridor(x, z, exits)) return;
    // 成簇出现、留出村口 / 田间缺口
    const run =
      Math.sin(t * 0.017 + ridgeId * 1.3) + 0.65 * Math.sin(t * 0.0071 + ridgeId * 0.7);
    if (run < 0.2) return;
    if (rand() < 0.12) return;
    const jx = x + (rand() - 0.5) * 2.4;
    const jz = z + (rand() - 0.5) * 2.4;
    if (inCore(jx, jz) || !radialOk(jx, jz) || isInExitCorridor(jx, jz, exits)) return;
    out.push(createPoplarSite(rand, jx, jz, true));
  };

  const sampleRidgeLine = (ox: number, oz: number, dx: number, dz: number, ridgeId: number): void => {
    const tMax = 3200;
    for (let t = -tMax; t <= tMax; t += treeStep * (0.74 + rand() * 0.54)) {
      const x = ox + dx * t;
      const z = oz + dz * t;
      if (x < xMin || x > xMax || z > northEdge - 72 || z < bandFar) continue;
      tryRidgePoint(x, z, ridgeId, t);
    }
  };

  // 2a) q.y = -sinA * x + cosA * z = k * 160（近似东西向田埂）
  {
    const corners = [
      [xMin, bandFar],
      [xMax, bandFar],
      [xMin, northEdge],
      [xMax, northEdge],
    ] as const;
    let qLo = Infinity;
    let qHi = -Infinity;
    for (const [x, z] of corners) {
      const q = -sinA * x + cosA * z;
      if (q < qLo) qLo = q;
      if (q > qHi) qHi = q;
    }
    for (let k = Math.ceil(qLo / gridStep) - 1; k <= Math.floor(qHi / gridStep) + 1; k++) {
      const q = k * gridStep;
      sampleRidgeLine(-sinA * q, cosA * q, cosA, sinA, k * 1.7 + 3);
    }
  }
  // 2b) q.x = cosA * x + sinA * z = k * 160（近似南北向田埂）
  {
    const corners = [
      [xMin, bandFar],
      [xMax, bandFar],
      [xMin, northEdge],
      [xMax, northEdge],
    ] as const;
    let qLo = Infinity;
    let qHi = -Infinity;
    for (const [x, z] of corners) {
      const q = cosA * x + sinA * z;
      if (q < qLo) qLo = q;
      if (q > qHi) qHi = q;
    }
    for (let k = Math.ceil(qLo / gridStep) - 1; k <= Math.floor(qHi / gridStep) + 1; k++) {
      const q = k * gridStep;
      sampleRidgeLine(cosA * q, sinA * q, -sinA, cosA, k * 1.3 + 11);
    }
  }

  return out;
}

/**
 * Wave 11：北缘过渡带白杨 / 柳树丛（杨树林网）——
 * 替代原北边界过渡带内 ~18 个光滑无贴图橄榄色圆顶灌木（QA-9 W10-16-P2-01）：
 * 在核心区北边界路缘外侧的绿带内（距路缘约 0.8–5.8 m），按噪声成簇布置 2–5 株一丛的
 * 防风林网幼龄白杨 / 柳丛（丛距 16–34 m，噪声低处留 14 m 以上豁口，出口走廊处让空），
 * 由 `horizon-poplars` 单 InstancedMesh 的 α-cutout 多卡叶片簇几何统一绘制（0 新增 Draw Call）。
 */
function generateNorthVergeGroves(
  coreBounds: CoreBounds,
  exits: ReadonlyArray<HorizonExit>,
  rand: () => number,
): PoplarSite[] {
  const out: PoplarSite[] = [];
  const northZ = coreBounds.minZ;
  const xMin = coreBounds.minX - 70;
  const xMax = coreBounds.maxX + 70;
  let x = xMin + 4 + rand() * 10;
  while (x < xMax) {
    const clump = vergeNoise1(x * 0.021 + 2.3, 5.5);
    const step = 16 + rand() * 18 + (clump < 0.3 ? 14 : 0);
    if (clump >= 0.3) {
      const count = 2 + Math.floor(rand() * 4);
      const cz = northZ - 2.9 - rand() * 4.6;
      for (let i = 0; i < count; i++) {
        const dx = (rand() - 0.5) * (7 + rand() * 7);
        const dz = (rand() - 0.5) * 3.0;
        const jx = x + dx;
        const jz = Math.max(northZ - 8.4, Math.min(northZ - 2.45, cz + dz));
        if (jx < xMin || jx > xMax) continue;
        if (isInNorthExitCorridor(jx, jz, northZ, exits)) continue;
        const site = createPoplarSite(rand, jx, jz, false);
        // 近景林丛略压低树高、略收冠幅，贴合北缘缓坡绿带尺度
        site.heightScale *= 0.62 + rand() * 0.22;
        site.widthScale *= 0.86 + rand() * 0.16;
        out.push(site);
      }
    }
    x += step;
  }
  return out;
}

function generatePoplarSites(
  coreBounds: CoreBounds,
  outerRadius: number,
  exits: ReadonlyArray<HorizonExit>,
  treeCount: number,
  seed: number,
): PoplarSite[] {
  const rand = mulberry32(seed);
  // 优先林带：北缘三排 + 北部田埂防风林 + 北缘过渡带林丛（永远不会被随机抽样截断丢弃）
  const priority = generateNorthWindbreakSites(coreBounds, outerRadius, exits, rand);
  priority.push(...generateNorthVergeGroves(coreBounds, exits, rand));
  const sites: PoplarSite[] = [];
  // 3 km 以外的白杨几乎完全隐入高度雾，把林带集中种在核心区外缘 → 3.6 km 的可视环带内
  const plantRadius = Math.min(Math.max(outerRadius - 260, 700), 3600);
  const plantRadiusSq = plantRadius * plantRadius;
  const corePad = 34;
  const skipMinX = coreBounds.minX - corePad;
  const skipMaxX = coreBounds.maxX + corePad;
  const skipMinZ = coreBounds.minZ - corePad;
  const skipMaxZ = coreBounds.maxZ + corePad;

  // 与农田拼布贴图同一旋转角的网格方向：constant-u 线与 constant-v 线
  const sinA = Math.sin(FIELD_GRID_ANGLE);
  const cosA = Math.cos(FIELD_GRID_ANGLE);
  const bands: ReadonlyArray<readonly [number, number]> = [
    [sinA, -cosA],
    [cosA, sinA],
  ];
  // 每 2 个 160 m 田块边界布置一条防风林带（与田埂 / 灌渠节奏一致）
  const lineSpacing = 320;
  const step = 13;

  for (const [dx, dz] of bands) {
    // 法向：沿网格方向的垂线
    const nx = -dz;
    const nz = dx;
    for (let linePos = -plantRadius + rand() * lineSpacing; linePos <= plantRadius; linePos += lineSpacing) {
      const pos = linePos + (rand() - 0.5) * 60;
      const phaseA = rand() * Math.PI * 2;
      const phaseB = rand() * Math.PI * 2;
      if (rand() > 0.8) continue; // 留出真实缺行，避免机械棋盘感

      for (let t = -plantRadius; t <= plantRadius; t += step * (0.76 + rand() * 0.5)) {
        const x = nx * pos + dx * t;
        const z = nz * pos + dz * t;
        if (x * x + z * z > plantRadiusSq) continue;

        // 成簇出现、留出村口 / 田间缺口：包络由三段正弦叠加
        const run =
          Math.sin(t * 0.021 + phaseA) +
          0.7 * Math.sin(t * 0.0085 + phaseB) +
          0.32 * Math.sin(t * 0.095 + phaseA * 1.3);
        if (run < 0.95) continue;
        if (rand() < 0.2) continue;

        // 部分林带为宽 4 m 的双行窄带（鲁西南路旁 / 渠旁典型双排白杨）
        const rowCount = rand() < 0.22 ? 2 : 1;
        for (let r = 0; r < rowCount; r++) {
          const lateral = rowCount === 1 ? 0 : r === 0 ? -4.0 : 4.0;
          const jx = x + nx * lateral + (rand() - 0.5) * 2.2;
          const jz = z + nz * lateral + (rand() - 0.5) * 2.2;
          if (jx * jx + jz * jz > plantRadiusSq) continue;
          if (jx > skipMinX && jx < skipMaxX && jz > skipMinZ && jz < skipMaxZ) continue;
          if (isInExitCorridor(jx, jz, exits)) continue;

          sites.push(createPoplarSite(rand, jx, jz, false));
        }
      }
    }
  }

  // 总实例预算保持 treeCount：优先林带先占预算，其余预算给随机抽样网格林带
  const priorityCap = Math.min(priority.length, treeCount);
  let keptPriority = priority;
  if (priority.length > priorityCap) {
    for (let i = priority.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const a = priority[i];
      const b = priority[j];
      if (a && b) {
        priority[i] = b;
        priority[j] = a;
      }
    }
    keptPriority = priority.slice(0, priorityCap);
  }
  const gridBudget = Math.max(0, treeCount - keptPriority.length);
  if (sites.length > gridBudget) {
    // 随机抽样（保持林带成簇节奏，不做等距抽稀打散簇群）
    for (let i = sites.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const a = sites[i];
      const b = sites[j];
      if (a && b) {
        sites[i] = b;
        sites[j] = a;
      }
    }
    sites.length = gridBudget;
  }
  return keptPriority.concat(sites);
}

/* ---------------- Wave 11：白杨 / 柳树冠 α-cutout 多卡叶片图集与卡片几何 ---------------- */

/**
 * 白杨 / 柳树冠 α-cutout 叶片图集（512² RGBA CanvasTexture，SRGB，ClampToEdge）：
 *  - 叶片区 u∈[0.02,0.86]（v 0→1 = 冠底→冠顶）：一株高窄白杨树冠的叶片簇剪影 ——
 *    以数百枚小叶片斑点沿「下宽上尖」的纺锤轮廓堆叠出参差的叶簇边缘与透光缝隙；
 *    上 / 右侧受光面为亮橄榄绿高光（暖黄绿），下 / 左侧背光面与内部叶隙为冷调深绿；
 *  - 树皮区 u∈[0.90,0.98]：细长浅灰白杨树干树皮 —— 浅灰白底 + 细纵裂 + 深色皮孔 / 节疤。
 * 实例色（POPLAR_COLORS）为近白浅色调，仅做逐株色相 / 明度微调；最终树冠 / 树干颜色
 * 由 图集色 × 顶点色（上亮下暗）× 实例色 相乘得到（单 InstancedMesh / 单 Draw Call）。
 */
function createPoplarFoliageTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const rand = mulberry32(0x706f706c);

  const foliageX0 = size * 0.02;
  const foliageX1 = size * 0.86;
  const cx = (foliageX0 + foliageX1) * 0.5;
  const crownW = (foliageX1 - foliageX0) * 0.5; // ≈ 215 px
  const topY = size * 0.012;
  const botY = size * 0.988;
  const crownH = botY - topY;
  // 树冠半宽轮廓（t: 0 冠底 → 1 冠顶）：鲁西南柱形白杨 —— 冠底即有 0.52 半宽（不呈锥形底），
  // 约 1/3 高度处展至最宽，0.34–0.66 区间保持近柱形，顶部 1/3 圆钝收尖；并带轻微叶团起伏
  const profile = (t: number): number => {
    const tc = Math.min(1, Math.max(0, t));
    const bottom = 0.52 + 0.48 * Math.min(1, tc / 0.34);
    const upper = tc < 0.66 ? 1 : Math.pow(1 - (tc - 0.66) / 0.34, 0.62) * 0.92 + 0.08;
    const ripple = 1 + 0.07 * Math.sin(tc * Math.PI * 3.1 + 0.4);
    return Math.max(0.05, Math.min(bottom, 1) * upper * ripple * 0.72);
  };
  const leafColsLight = ['#b3c173', '#a6b867', '#bcc87e', '#9fb262', '#c4cc84'];
  const leafColsMid = ['#7b9550', '#6f8a4a', '#86a05a', '#668148'];
  const leafColsDark = ['#3d5637', '#354c38', '#405c43', '#33483a'];
  const pick = (arr: readonly string[]): string => arr[Math.floor(rand() * arr.length) % arr.length] ?? arr[0]!;
  const dab = (px: number, py: number, rx: number, ry: number, rot: number, style: string): void => {
    ctx.beginPath();
    ctx.ellipse(px, py, rx, ry, rot, 0, Math.PI * 2);
    ctx.fillStyle = style;
    ctx.fill();
  };
  // 1) 不透明叶团基底（密实叠放，保证远处 mipmap 下 α 仍稳定通过 alphaTest）
  for (let i = 0; i < 300; i++) {
    const t = Math.pow(rand(), 0.9);
    const halfW = profile(t) * crownW;
    const side = rand() * 2 - 1;
    const px = cx + side * halfW * (0.62 + rand() * 0.3);
    const py = botY - t * crownH + (rand() - 0.5) * 8;
    const rx = 6 + rand() * 10;
    const ry = 8 + rand() * 13;
    const light = 0.5 + 0.45 * side + (t - 0.5) * 1.1;
    const style = light > 0.72 ? pick(leafColsMid) : light > 0.38 ? pick(leafColsDark) : '#2e4232';
    dab(px, py, rx, ry, rand() * Math.PI, style);
  }
  // 2) 冠缘参差叶簇（沿轮廓边缘伸出的细碎叶簇）+ 冠顶尖梢
  for (let i = 0; i < 190; i++) {
    const t = Math.pow(rand(), 0.82);
    const halfW = profile(t) * crownW;
    const side = rand() < 0.5 ? -1 : 1;
    const px = cx + side * halfW * (0.86 + rand() * 0.16);
    const py = botY - t * crownH + (rand() - 0.5) * 9;
    const rx = 3 + rand() * 5;
    const ry = 5 + rand() * 8;
    const light = 0.5 + 0.45 * side + (t - 0.5) * 1.1;
    const style = light > 0.75 ? pick(leafColsMid) : light > 0.4 ? pick(leafColsDark) : '#2e4232';
    dab(px, py, rx, ry, rand() * Math.PI, style);
  }
  for (let i = 0; i < 5; i++) {
    const px = cx + (rand() - 0.5) * 16;
    const py = topY + 4 + rand() * 26;
    dab(px, py, 4 + rand() * 4, 7 + rand() * 7, (rand() - 0.5) * 0.8, i % 2 === 0 ? pick(leafColsMid) : pick(leafColsDark));
  }
  // 3) 冠面叶片细节：受光高光叶（上 / 右侧）与阴面暗叶（下 / 左侧）斑驳叠加
  for (let i = 0; i < 520; i++) {
    const t = Math.pow(rand(), 0.86);
    const halfW = profile(t) * crownW;
    const side = rand() * 2 - 1;
    const px = cx + side * halfW * (0.82 + rand() * 0.14);
    const py = botY - t * crownH + (rand() - 0.5) * 10;
    const rx = 1.6 + rand() * 3.4;
    const ry = 3.2 + rand() * 6.4;
    const light = 0.5 + 0.42 * side + (t - 0.5) * 0.95 + (rand() - 0.5) * 0.28;
    const style = light > 0.78 ? pick(leafColsLight) : light > 0.62 ? pick(leafColsMid) : light > 0.36 ? pick(leafColsDark) : '#2b3f31';
    ctx.globalAlpha = 0.82 + rand() * 0.18;
    dab(px, py, rx, ry, (rand() - 0.5) * 1.6 + (side >= 0 ? 0.5 : -0.5), style);
    ctx.globalAlpha = 1;
  }
  // 4) 叶簇间透光小缝（destination-out 轻擦若干小孔，形成细碎镂空）
  ctx.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 26; i++) {
    const t = 0.12 + rand() * 0.76;
    const halfW = profile(t) * crownW;
    const side = rand() * 2 - 1;
    const px = cx + side * halfW * (0.3 + rand() * 0.5);
    const py = botY - t * crownH + (rand() - 0.5) * 8;
    ctx.beginPath();
    ctx.ellipse(px, py, 1.4 + rand() * 2.2, 2.0 + rand() * 3.0, rand() * Math.PI, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0, 0, 0, 1)';
    ctx.fill();
  }
  ctx.globalCompositeOperation = 'source-over';

  // 5) 树皮竖条：u∈[0.90,0.98] 全高 —— 浅灰白杨树皮 + 纵裂 + 皮孔 / 节疤
  const barkX = Math.round(size * 0.9);
  const barkW = Math.round(size * 0.08);
  const barkGrad = ctx.createLinearGradient(barkX, 0, barkX + barkW, 0);
  barkGrad.addColorStop(0, '#b6af9d');
  barkGrad.addColorStop(0.35, '#d4cebd');
  barkGrad.addColorStop(0.62, '#c7c0ad');
  barkGrad.addColorStop(1, '#a9a28f');
  ctx.fillStyle = barkGrad;
  ctx.fillRect(barkX, 0, barkW, size);
  for (let i = 0; i < 46; i++) {
    const lx = barkX + 1 + rand() * (barkW - 2);
    const ly = rand() * size;
    const ll = 18 + rand() * 80;
    ctx.strokeStyle = rand() < 0.5 ? 'rgba(122, 112, 94, 0.30)' : 'rgba(240, 236, 224, 0.34)';
    ctx.lineWidth = 0.8 + rand() * 0.9;
    ctx.beginPath();
    ctx.moveTo(lx, ly);
    ctx.lineTo(lx + (rand() - 0.5) * 2.0, ly + ll);
    ctx.stroke();
  }
  for (let i = 0; i < 70; i++) {
    const lx = barkX + 1.5 + rand() * (barkW - 3);
    const ly = rand() * size;
    ctx.fillStyle = 'rgba(74, 64, 50, 0.55)';
    ctx.beginPath();
    ctx.ellipse(lx, ly, 0.8 + rand() * 1.2, 0.6 + rand() * 0.8, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  for (let i = 0; i < 7; i++) {
    const lx = barkX + barkW * (0.25 + rand() * 0.5);
    const ly = rand() * size;
    ctx.strokeStyle = 'rgba(80, 70, 54, 0.6)';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.ellipse(lx, ly, 2.0 + rand() * 2.0, 3.6 + rand() * 2.6, 0, 0, Math.PI * 2);
    ctx.stroke();
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.name = 'HorizonPoplarFoliageTexture';
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = 4;
  return texture;
}

interface PoplarCardLobe {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  rotY: number;
  cards: number;
  v0: number;
  v1: number;
  uMirror: boolean;
  shade: number;
}

/**
 * 多卡交叉叶片簇冠层（α-cutout 卡片，替代原车削纺锤 / 实体多面体叶团）：
 *  - 3 片互成 60° 的高窄白杨主冠卡（0–13.4 m，读作高窄柱形白杨）；
 *  - 顶部收尖小冠卡 + 中上部错落侧团（多瓣白杨）；
 *  - 3 片宽冠卡 + 下 / 侧副团（低矮宽缩放时成为柳 / 榆的圆冠主体）。
 * 每张卡片竖向采样叶片图集的对应区段（u 0.02–0.86），形成带参差叶缘与透光缝隙的叶簇剪影。
 */
function buildPoplarLobeGeometry(): THREE.BufferGeometry {
  const lobes: ReadonlyArray<PoplarCardLobe> = [
    // 高窄柱形白杨主冠：3 片互成 60° 的竖向叶片卡（0.6–13.8 m），叶簇实宽约 0.72·w → 细长柱形
    { x: 0.0, y: 7.2, z: 0.0, w: 3.9, h: 13.2, rotY: 0.28, cards: 3, v0: 0.0, v1: 1.0, uMirror: false, shade: 0.95 },
    // 顶部收尖小冠（两片交叉，采样树冠上部 55–100%）
    { x: 0.12, y: 11.0, z: -0.08, w: 2.2, h: 4.8, rotY: 0.9, cards: 2, v0: 0.55, v1: 1.0, uMirror: true, shade: 1.02 },
    // 冠中段微鼓副团（略宽于主冠，形成白杨中段饱满轮廓；低矮宽缩放时充当柳 / 榆圆冠主体）
    { x: 0.0, y: 5.6, z: 0.0, w: 4.8, h: 7.4, rotY: 0.1, cards: 3, v0: 0.12, v1: 0.84, uMirror: false, shade: 0.9 },
    // 侧向小副团
    { x: 1.35, y: 4.9, z: 0.5, w: 2.9, h: 4.2, rotY: 0.7, cards: 2, v0: 0.14, v1: 0.66, uMirror: true, shade: 0.94 },
    { x: -1.25, y: 4.6, z: -0.66, w: 2.7, h: 4.0, rotY: 0.45, cards: 2, v0: 0.16, v1: 0.64, uMirror: false, shade: 0.86 },
    // 中上部错落侧团
    { x: 0.85, y: 8.2, z: -0.5, w: 2.3, h: 3.8, rotY: 0.55, cards: 2, v0: 0.36, v1: 0.9, uMirror: false, shade: 0.98 },
    { x: -0.8, y: 9.4, z: 0.4, w: 2.1, h: 3.6, rotY: 0.2, cards: 2, v0: 0.46, v1: 0.96, uMirror: true, shade: 0.93 },
  ];
  const u0 = 0.02;
  const u1 = 0.86;
  const positions: number[] = [];
  const colors: number[] = [];
  const uvs: number[] = [];
  const pushV = (px: number, py: number, pz: number, uu: number, vv: number, c: number): void => {
    positions.push(px, py, pz);
    uvs.push(uu, vv);
    // 略带暖偏的上亮下暗顶点色（上 / 外受光、下 / 内背光）
    colors.push(c * 1.02, c, c * 0.9);
  };
  for (const lobe of lobes) {
    const yBot = lobe.y - lobe.h * 0.5;
    const yTop = lobe.y + lobe.h * 0.5;
    const cBot = lobe.shade * 0.72;
    const cTop = lobe.shade * 1.06;
    for (let ci = 0; ci < lobe.cards; ci++) {
      const ang = lobe.rotY + (ci / lobe.cards) * Math.PI;
      const dx = Math.cos(ang) * lobe.w * 0.5;
      const dz = Math.sin(ang) * lobe.w * 0.5;
      const ax0 = lobe.x - dx;
      const az0 = lobe.z - dz;
      const ax1 = lobe.x + dx;
      const az1 = lobe.z + dz;
      const mirror = lobe.uMirror && ci % 2 === 1;
      const uL = mirror ? u1 : u0;
      const uR = mirror ? u0 : u1;
      pushV(ax0, yBot, az0, uL, lobe.v0, cBot);
      pushV(ax1, yBot, az1, uR, lobe.v0, cBot);
      pushV(ax1, yTop, az1, uR, lobe.v1, cTop);
      pushV(ax0, yBot, az0, uL, lobe.v0, cBot);
      pushV(ax1, yTop, az1, uR, lobe.v1, cTop);
      pushV(ax0, yTop, az0, uL, lobe.v1, cTop);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  return geometry;
}

function buildPoplarGeometry(): THREE.BufferGeometry {
  // 冠层：多卡交叉 α-cutout 叶片簇（白杨主冠 + 顶部收尖 + 柳 / 榆宽冠团 + 错落侧团）
  const crownLobes = buildPoplarLobeGeometry();

  // 树干：5 边开口圆柱，UV 映射到叶片图集右侧的浅灰白杨树皮竖条（u 0.90–0.98）
  const trunkSource = new THREE.CylinderGeometry(0.16, 0.28, 4.2, 5, 1, true);
  trunkSource.translate(0, 2.1, 0);
  const trunk = trunkSource.index ? trunkSource.toNonIndexed() : trunkSource;
  if (trunk !== trunkSource) trunkSource.dispose();
  {
    const uv = trunk.getAttribute('uv');
    const uvArr = new Float32Array(uv.count * 2);
    for (let i = 0; i < uv.count; i++) {
      uvArr[i * 2] = 0.905 + uv.getX(i) * 0.07;
      uvArr[i * 2 + 1] = uv.getY(i);
    }
    trunk.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
  }
  trunk.computeVertexNormals();
  const trunkPos = trunk.getAttribute('position');
  const trunkColors = new Float32Array(trunkPos.count * 3);
  for (let i = 0; i < trunkPos.count; i++) {
    // 浅灰白树皮乘实例浅色调 → 保持比叶冠更亮的灰白树干
    trunkColors[i * 3] = 1.0;
    trunkColors[i * 3 + 1] = 0.99;
    trunkColors[i * 3 + 2] = 0.95;
  }
  trunk.setAttribute('color', new THREE.BufferAttribute(trunkColors, 3));

  const merged = mergeGeometries([crownLobes, trunk], false);
  crownLobes.dispose();
  trunk.dispose();
  if (!merged) {
    throw new Error('Failed to merge poplar geometry');
  }
  merged.computeBoundingSphere();
  return merged;
}

/** 层 4：沿城郊农田网格线分布的多层白杨防风林带（单个 InstancedMesh / 1 Draw Call）。 */
export function buildPoplarBelts(options: PoplarBeltOptions = {}): THREE.InstancedMesh | null {
  const coreBounds = options.coreBounds ?? DEFAULT_CORE_BOUNDS;
  const outerRadius = options.outerRadius ?? DEFAULT_OUTER_RADIUS;
  const exits = options.exits ?? [];
  const treeCount = Math.max(0, Math.floor(options.treeCount ?? 3400));
  const seed = options.seed ?? 20260823;

  if (treeCount === 0) return null;

  const sites = generatePoplarSites(coreBounds, outerRadius, exits, treeCount, seed);
  if (sites.length === 0) return null;

  const geometry = buildPoplarGeometry();
  const foliageTexture = createPoplarFoliageTexture();
  const material = new THREE.MeshLambertMaterial({
    name: 'HorizonPoplarMaterial',
    color: 0xffffff,
    vertexColors: true,
    side: THREE.DoubleSide,
    // Wave 11：α-cutout 多卡叶片图集（叶片簇剪影 + 浅灰白杨树皮竖条），透明像素直接镂空
    map: foliageTexture,
    alphaTest: foliageTexture ? 0.42 : 0,
    // 压低天光环境反射，避免大片白杨林带被冷蓝天光洗成灰白“粉绿”
    envMapIntensity: 0.6,
  });
  // 与全城植被 / 建筑共用同一套定向高度雾 uniform，远处白杨带自然融入同一色温雾霭；
  // 统一距离坡道让 2 km 外的白杨林带 100% 收敛到 scene.fog.color。
  applyDirectionalHeightFog(material, getDefaultFogUniforms());
  applyHorizonSkyConvergence(material);
  const mesh = new THREE.InstancedMesh(geometry, material, sites.length);
  mesh.name = 'horizon-poplars';

  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  for (let i = 0; i < sites.length; i++) {
    const site = sites[i];
    if (!site) continue;
    dummy.position.set(site.x, 0, site.z);
    dummy.rotation.set(site.leanX, site.rotation, site.leanZ);
    dummy.scale.set(site.widthScale, site.heightScale, site.widthScale);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    color.set(POPLAR_COLORS[site.colorIndex] ?? '#55703f');
    color.multiplyScalar(site.colorJitter);
    mesh.setColorAt(i, color);
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.computeBoundingSphere();
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

/* -------------------------------------------------------------------------- */
/*  层 5：黄昏 / 入夜晚远处村落暖灯（Points，单 Draw Call）                         */
/* -------------------------------------------------------------------------- */

const VILLAGE_LIGHTS_VERTEX_SHADER = /* glsl */ `
attribute vec3 aColor;
attribute float aSize;
attribute float aPhase;

uniform float uTime;
uniform float uGlow;
uniform float uPixelRatio;

varying vec3 vColor;
varying float vTwinkle;
varying float vFade;

void main() {
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  float dist = max(-mvPosition.z, 1.0);
  // 固定屏幕像素大小的柔和灯泡（随距离略收，不随透视炸成大光斑）
  gl_PointSize = clamp(aSize * 1500.0 / dist, 1.25, 3.2) * uPixelRatio;
  float tw = 0.78 + 0.22 * sin(uTime * (0.7 + aPhase * 1.4) + aPhase * 41.0);
  vTwinkle = tw;
  // 远距灯火随地平线雾霭渐隐（3.0 km → 4.6 km），避免外环边缘灯火突兀硬截
  vFade = (1.0 - smoothstep(3000.0, 4600.0, dist)) * smoothstep(1650.0, 2000.0, dist);
  vColor = aColor;
}
`;

const VILLAGE_LIGHTS_FRAGMENT_SHADER = /* glsl */ `
uniform float uGlow;

varying vec3 vColor;
varying float vTwinkle;
varying float vFade;

void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  float core = smoothstep(0.5, 0.06, d);
  float halo = smoothstep(0.5, 0.0, d);
  float alpha = (core * 0.9 + halo * 0.22) * uGlow * vTwinkle * vFade;
  if (alpha < 0.004) discard;
  gl_FragColor = vec4(vColor * (0.9 + 0.9 * core), alpha);

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/* -------------------------------------------------------------------------- */
/*  层 4b：北边界有机过渡带（石质路缘 + 草坡 + 灌木丛，单网格 / 1 Draw Call）         */
/* -------------------------------------------------------------------------- */

type VergeRGB = [number, number, number];

const NORTH_VERGE_STONE_PALETTE = ['#c6beae', '#cfc7b7', '#bbb3a3', '#cac2b2', '#c1b9a9'];
const NORTH_VERGE_GRASS_PALETTE = ['#7b8250', '#85895a', '#938c63', '#6c7946', '#7d7a53'];
const NORTH_VERGE_SOIL_PALETTE = ['#8a7d63', '#80745b'];
const NORTH_VERGE_DRY_PALETTE = ['#9c986d', '#a8a077'];
function vergeLinear(hex: string): VergeRGB {
  const c = new THREE.Color(hex);
  return [c.r, c.g, c.b];
}

const NORTH_VERGE_STONE_RGB = NORTH_VERGE_STONE_PALETTE.map(vergeLinear);
const NORTH_VERGE_GRASS_RGB = NORTH_VERGE_GRASS_PALETTE.map(vergeLinear);
const NORTH_VERGE_SOIL_RGB = NORTH_VERGE_SOIL_PALETTE.map(vergeLinear);
const NORTH_VERGE_DRY_RGB = NORTH_VERGE_DRY_PALETTE.map(vergeLinear);

function vergeHash1(x: number, seed: number): number {
  const s = Math.sin(x * 127.1 + seed * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

function vergeHash2(x: number, z: number, seed: number): number {
  const s = Math.sin(x * 127.1 + z * 311.7 + seed * 74.7) * 43758.5453;
  return s - Math.floor(s);
}

function vergeNoise1(x: number, seed: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return vergeHash1(i, seed) * (1 - u) + vergeHash1(i + 1, seed) * u;
}

function vergeNoise2(x: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = vergeHash2(ix, iz, seed);
  const b = vergeHash2(ix + 1, iz, seed);
  const c = vergeHash2(ix, iz + 1, seed);
  const d = vergeHash2(ix + 1, iz + 1, seed);
  return (a * (1 - ux) + b * ux) * (1 - uz) + (c * (1 - ux) + d * ux) * uz;
}

function vergeSamplePalette(palette: ReadonlyArray<VergeRGB>, t: number): VergeRGB {
  const n = palette.length;
  if (n === 0) return [1, 1, 1];
  const clampT = Math.min(0.9999, Math.max(0, t));
  const scaled = clampT * (n - 1);
  const i0 = Math.floor(scaled);
  const i1 = Math.min(n - 1, i0 + 1);
  const f = scaled - i0;
  const a = palette[i0] ?? palette[0]!;
  const b = palette[i1] ?? a;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

/**
 * 北边界有机过渡带：紧贴核心区北边界（`coreBounds.minZ`）外侧，用不规则的
 * 花岗岩路缘石 + 宽窄起伏的杂草 / 土坡缓坡，把“广场铺装 → 农田”的尺子直线硬切边
 * 柔化成自然的城郊路肩 / 草坡过渡；其上点缀的白杨 / 柳林丛由 `horizon-poplars`
 * 单 InstancedMesh 的 α-cutout 多卡叶片簇绘制（Wave 11 起不再使用光滑圆顶灌木）。
 * 在道路出口走廊（湖陵一路 / 二路 / 鱼新一路北延）处留缺口，与白杨林带同步；
 * 使用与远景剪影相同的定向高度雾 + 统一 `scene.fog.color` 收敛材质，
 * 午后 / 黄昏 / 入夜均与地平线雾霭 100 % 同步。单网格，1 Draw Call。
 */
function buildNorthBoundaryVerge(
  coreBounds: CoreBounds,
  exits: ReadonlyArray<HorizonExit>,
): THREE.Mesh | null {
  const northZ = coreBounds.minZ;
  const xMin = coreBounds.minX - 70;
  const xMax = coreBounds.maxX + 70;
  const rand = mulberry32(0x4e6f7274);
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];

  const pushV = (
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    c: VergeRGB,
  ): void => {
    positions.push(x, y, z);
    normals.push(nx, ny, nz);
    colors.push(c[0], c[1], c[2]);
  };
  const pushTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    n: [number, number, number],
    ca: VergeRGB,
    cb: VergeRGB,
    cc: VergeRGB,
  ): void => {
    pushV(a[0], a[1], a[2], n[0], n[1], n[2], ca);
    pushV(b[0], b[1], b[2], n[0], n[1], n[2], cb);
    pushV(c[0], c[1], c[2], n[0], n[1], n[2], cc);
  };
  const pushQuad = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
    n: [number, number, number],
    ca: VergeRGB,
    cb: VergeRGB,
    cc: VergeRGB,
    cd: VergeRGB,
  ): void => {
    pushTri(a, b, c, n, ca, cb, cc);
    pushTri(a, c, d, n, ca, cc, cd);
  };
  const scaleRgb = (c: VergeRGB, k: number): VergeRGB => [c[0] * k, c[1] * k, c[2] * k];
  const mixRgb = (a: VergeRGB, b: VergeRGB, t: number): VergeRGB => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
  // Only north-bound road exits crossing the north boundary cut gaps into the
  // verge. Roads that merely end ON the north edge heading east/west (三贤路)
  // must not flag the whole boundary strip as an exit corridor.
  const inNorthExit = (x: number, z: number): boolean => isInNorthExitCorridor(x, z, northZ, exits);

  /* --- 1) Irregular granite kerb along the core north boundary --- */
  let kx = xMin;
  while (kx < xMax) {
    const segLen = 5.0 + rand() * 4.8;
    const kx1 = Math.min(xMax, kx + segLen);
    const mid = (kx + kx1) * 0.5;
    if (!inNorthExit(mid, northZ - 0.5)) {
      const topY = 0.172 + (rand() - 0.5) * 0.014;
      // Wide (≈1.75 m) light stone shoulder strip: readable as a real kerbed
      // road edge even from the low 14 m horizon camera.
      const outerZ = northZ - 1.68 - rand() * 0.16;
      const innerZ = northZ + 0.08;
      const stone = vergeSamplePalette(NORTH_VERGE_STONE_RGB, rand());
      const jit = 0.93 + rand() * 0.13;
      const cNear = scaleRgb(stone, jit);
      const cFar = scaleRgb(stone, jit * 0.965);
      // Kerb top (slightly tilted / stepped per segment).
      pushQuad(
        [kx, topY, outerZ],
        [kx1, topY + (rand() - 0.5) * 0.008, outerZ],
        [kx1, topY + (rand() - 0.5) * 0.008, innerZ],
        [kx, topY, innerZ],
        [0, 1, 0],
        cNear,
        cFar,
        cFar,
        cNear,
      );
      // North-facing kerb drop (short lip down to the grass verge level).
      const faceCol = vergeSamplePalette(NORTH_VERGE_STONE_RGB, rand());
      const fTop = scaleRgb(faceCol, 0.94);
      const fBot = scaleRgb(faceCol, 0.74);
      pushQuad(
        [kx, topY, outerZ],
        [kx1, topY, outerZ],
        [kx1, 0.02, outerZ - 0.1],
        [kx, 0.02, outerZ - 0.1],
        [0, -0.55, -0.83],
        fTop,
        fTop,
        fBot,
        fBot,
      );
    }
    kx = kx1;
  }

  /* --- 2) Organic grass / weed / soil verge belt outside the kerb --- */
  const beltDepth = (x: number): number => {
    const broad = vergeNoise1(x * 0.011 + 13.7, 3.1);
    const mid = vergeNoise1(x * 0.047 - 4.2, 7.7);
    const fine = vergeNoise1(x * 0.19 + 2.8, 9.4);
    // Deep, strongly undulating green buffer (≈6–36 m) with ~60–180 m lobes:
    // the outer edge visibly waves across the 100° horizon frustum instead of
    // reading as a hairline strip squeezed against the plaza edge.
    const lobe = Math.abs(Math.sin(x * 0.055 + 1.3)) * 4.6 + Math.abs(Math.sin(x * 0.13 - 0.7)) * 2.4;
    return 8.0 + broad * 15.0 + mid * 7.0 + lobe + fine * 1.2;
  };
  const grassColorAt = (x: number, z: number, depthSpan: number): VergeRGB => {
    const n = vergeNoise2(x * 0.055 + 1.3, z * 0.08 - 0.7, 1.7) * 0.58 +
      vergeNoise2(x * 0.17 - 3.1, z * 0.2 + 4.2, 4.3) * 0.42;
    const base = vergeSamplePalette(NORTH_VERGE_GRASS_RGB, n);
    const soil = vergeNoise2(x * 0.09 + 5.2, z * 0.11 - 2.1, 8.8);
    let c = base;
    if (soil > 0.65) {
      const sCol = vergeSamplePalette(NORTH_VERGE_SOIL_RGB, vergeNoise2(x * 0.3, z * 0.3, 2.2));
      const k = Math.min(1, (soil - 0.65) / 0.18) * 0.72;
      c = mixRgb(base, sCol, k);
    }
    // Contact AO against the kerb + dry grass / straw blend toward the fields
    // so the outer edge melts into the surrounding farmland palette.
    const outerFrac = Math.min(1, Math.max(0, (northZ - 1.66 - z) / Math.max(1, depthSpan)));
    const dry = vergeSamplePalette(NORTH_VERGE_DRY_RGB, vergeNoise2(x * 0.04 - 2.7, 1.7, 6.1));
    const dryMix = Math.min(1, Math.max(0, (outerFrac - 0.5) / 0.45)) * 0.62;
    c = mixRgb(c, dry, dryMix);
    const ao = 0.82 + 0.22 * Math.min(1, outerFrac * 3.2) - 0.08 * outerFrac * outerFrac;
    const fine = 0.92 + vergeHash2(x * 0.9, z * 0.9, 3.6) * 0.16;
    return scaleRgb(c, ao * fine);
  };
  const xStep = 3.2;
  let gx = xMin;
  while (gx < xMax) {
    const gx1 = Math.min(xMax, gx + xStep);
    const mid = (gx + gx1) * 0.5;
    const depth0 = beltDepth(gx);
    const depth1 = beltDepth(gx1);
    if (!inNorthExit(mid, northZ - 3.2)) {
      const zIn = northZ - 1.66;
      const zOut0 = northZ - 1.66 - depth0;
      const zOut1 = northZ - 1.66 - depth1;
      const zMid0 = (zIn + zOut0) * 0.5;
      const zMid1 = (zIn + zOut1) * 0.5;
      const yIn = 0.112;
      const yMid0 = 0.075 + depth0 * 0.002;
      const yMid1 = 0.075 + depth1 * 0.002;
      const yOut = 0.018;
      const span0 = depth0;
      const span1 = depth1;
      const c0 = grassColorAt(gx, zIn, span0);
      const c1 = grassColorAt(gx1, zIn, span1);
      const c2 = grassColorAt(gx, zMid0, span0);
      const c3 = grassColorAt(gx1, zMid1, span1);
      const c4 = grassColorAt(gx, zOut0, span0);
      const c5 = grassColorAt(gx1, zOut1, span1);
      pushQuad(
        [gx, yIn, zIn],
        [gx1, yIn, zIn],
        [gx1, yMid1, zMid1],
        [gx, yMid0, zMid0],
        [0, 1, 0],
        c0,
        c1,
        c3,
        c2,
      );
      pushQuad(
        [gx, yMid0, zMid0],
        [gx1, yMid1, zMid1],
        [gx1, yOut, zOut1],
        [gx, yOut, zOut0],
        [0, 1, 0],
        c2,
        c3,
        c5,
        c4,
      );
    }
    gx = gx1;
  }

  /* --- 3) Wave 11：原低矮光滑圆顶灌木已移除 —— 北缘林丛改由 horizon-poplars 的
   *        α-cutout 多卡白杨 / 柳树冠绘制（generateNorthVergeGroves，0 新增 Draw Call）。 --- */

  if (positions.length === 0) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeBoundingSphere();
  const material = new THREE.MeshLambertMaterial({
    name: 'HorizonNorthVergeMaterial',
    vertexColors: true,
    side: THREE.DoubleSide,
  });
  applyDirectionalHeightFog(material, getDefaultFogUniforms());
  applyHorizonSkyConvergence(material);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'horizon-north-verge';
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

/**
 * 外围平原 2.2–4.4 km 处的零星村落灯火：按簇分布、低矮贴地，仅由
 * `setDuskGlow(intensity)` 在黄昏 / 入夜点亮（午后完全隐藏）。
 */
function buildDistantVillageLights(seed: number): THREE.Points | null {
  const rand = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const positions: number[] = [];
  const colors: number[] = [];
  const sizes: number[] = [];
  const phases: number[] = [];
  const palette = ['#ffd18a', '#ffb765', '#ffe0ab', '#ffc276', '#f6a85b'].map(
    (hex) => new THREE.Color(hex),
  );
  const villageCount = 36;

  for (let v = 0; v < villageCount; v++) {
    const angle = ((v + rand() * 0.85) / villageCount) * Math.PI * 2;
    const radius = 2250 + rand() * 2100;
    const cx = Math.cos(angle) * radius;
    const cz = Math.sin(angle) * radius;
    const span = 55 + rand() * 130;
    const count = 7 + Math.floor(rand() * 16);
    for (let i = 0; i < count; i++) {
      const x = cx + (rand() - 0.5) * span * 2;
      const z = cz + (rand() - 0.5) * span * 1.3;
      const r = Math.hypot(x, z);
      if (r < 1900 || r > 4700) continue;
      // 鲁西南县城边缘村落以 1–3 层民宅为主：灯火高度收在 2.2–9.4 m 窗体区间，
      // 避免远村灯光悬浮在空旷农田上空。
      const y = 2.2 + rand() * rand() * 7.2;
      positions.push(x, y, z);
      const base = palette[Math.floor(rand() * palette.length) % palette.length] ?? palette[0]!;
      const bright = 0.62 + rand() * 0.45;
      colors.push(base.r * bright, base.g * bright, base.b * bright);
      sizes.push(1.15 + rand() * 1.5);
      phases.push(rand());
    }
  }

  if (positions.length === 0) return null;

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('aColor', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setAttribute('aSize', new THREE.Float32BufferAttribute(sizes, 1));
  geometry.setAttribute('aPhase', new THREE.Float32BufferAttribute(phases, 1));
  geometry.computeBoundingSphere();

  const pixelRatio =
    typeof window !== 'undefined' ? Math.min(Math.max(window.devicePixelRatio || 1, 1), 2) : 1;
  const material = new THREE.ShaderMaterial({
    name: 'HorizonVillageLightsShader',
    uniforms: {
      uTime: { value: 0 },
      uGlow: { value: 0 },
      uPixelRatio: { value: pixelRatio },
    },
    vertexShader: VILLAGE_LIGHTS_VERTEX_SHADER,
    fragmentShader: VILLAGE_LIGHTS_FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
  });

  const points = new THREE.Points(geometry, material);
  points.name = 'horizon-village-lights';
  points.visible = false;
  points.frustumCulled = false;
  points.matrixAutoUpdate = false;
  points.updateMatrix();
  points.castShadow = false;
  points.receiveShadow = false;
  return points;
}

/* -------------------------------------------------------------------------- */
/*  远景环总装                                                                  */
/* -------------------------------------------------------------------------- */

export interface HorizonRingOptions {
  coreBounds?: CoreBounds;
  /** 核心区边界出口列表；省略时按核心区自动生成默认主干道与西支河出口。 */
  exits?: ReadonlyArray<HorizonExit>;
  /** 外围缓冲环 Overture 建筑轮廓（1,000 m → 2,500 m）；省略则不生成层 3。 */
  footprints?: ReadonlyArray<HorizonFootprint> | null;
  outerRadius?: number;
  hazeColor?: THREE.ColorRepresentation;
  sunDirection?: THREE.Vector3;
  seed?: number;
  treeCount?: number;
  silhouetteMaxRadius?: number;
  enableFields?: boolean;
  enableExtensions?: boolean;
  enableSilhouettes?: boolean;
  enableTrees?: boolean;
  /** 黄昏 / 入夜远处村落暖灯（默认开启，午后自动隐藏不产生可见绘制）。 */
  enableVillageLights?: boolean;
}

export interface HorizonRingHandle {
  group: THREE.Group;
  fields: THREE.Mesh | null;
  extensions: THREE.Mesh | null;
  silhouettes: THREE.Mesh | null;
  poplars: THREE.InstancedMesh | null;
  /** 黄昏 / 入夜远处村落暖灯（Points）；关闭或无线索时为 null。 */
  villageLights?: THREE.Points | null;
  /** 北边界有机过渡带（石路缘 + 草坡 + 灌木丛，1 网格）。 */
  northVerge?: THREE.Mesh | null;
  /** 实际远景 Draw Call 数（农田环 1 + 延伸带 1 + 剪影 1 + 白杨林带 1 + 村落灯 1 + 北缘过渡带 1，最多 6）。 */
  drawCalls: number;
  /** 每帧推进水波 / 云影 / 灯火轻微闪烁等轻量动态效果。 */
  update(deltaSeconds: number, _cameraPosition?: THREE.Vector3): void;
  /** 黄昏 / 蓝调时刻点亮外围剪影亮窗与远处村落暖灯（默认 0 = 午后不亮，建议 0–1.6）。 */
  setDuskGlow?(intensity: number): void;
  dispose(): void;
}

function disposeMaterialTextures(material: THREE.Material): void {
  const record = material as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (value instanceof THREE.Texture) value.dispose();
  }
  if (material instanceof THREE.ShaderMaterial) {
    for (const uniform of Object.values(material.uniforms)) {
      const value = uniform?.value;
      if (value instanceof THREE.Texture) value.dispose();
    }
  }
}

function disposeObject(root: THREE.Object3D): void {
  root.parent?.remove(root);
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
    const materials = Array.isArray(material) ? material : material ? [material] : [];
    for (const m of materials) {
      disposeMaterialTextures(m);
      m.dispose();
    }
  });
}

/** 总装 5 层远景环（最多 5 个 Draw Call），挂到场景即可。 */
export function createHorizonRing(options: HorizonRingOptions = {}): HorizonRingHandle {
  const coreBounds = options.coreBounds ?? DEFAULT_CORE_BOUNDS;
  const outerRadius = options.outerRadius ?? DEFAULT_OUTER_RADIUS;
  const exits = options.exits ?? createDefaultExits(coreBounds);

  const group = new THREE.Group();
  group.name = 'horizon-ring';

  /* 层 1：农田环 */
  let fields: THREE.Mesh | null = null;
  if (options.enableFields !== false) {
    fields = buildHorizonFieldRing({
      coreBounds,
      outerRadius,
      sunDirection: options.sunDirection,
      hazeColor: options.hazeColor,
    });
    group.add(fields);
  }

  /* 层 2：出城延伸带 */
  let extensions: THREE.Mesh | null = null;
  if (options.enableExtensions !== false) {
    extensions = buildExitExtensions(exits, {
      sunDirection: options.sunDirection,
      hazeColor: options.hazeColor,
    });
    if (extensions) group.add(extensions);
  }

  /* 层 2b：北边界有机过渡带（石质路缘 + 草坡 + 灌木丛） */
  let northVerge: THREE.Mesh | null = null;
  if (options.enableFields !== false) {
    northVerge = buildNorthBoundaryVerge(coreBounds, exits);
    if (northVerge) group.add(northVerge);
  }

  /* 层 3：外围剪影 */
  let silhouettes: THREE.Mesh | null = null;
  if (options.enableSilhouettes !== false && options.footprints && options.footprints.length > 0) {
    silhouettes = buildHorizonSilhouettes(options.footprints, {
      coreBounds,
      maxRadius: options.silhouetteMaxRadius ?? 2800,
    });
    if (silhouettes) group.add(silhouettes);
  }

  /* 层 4：白杨防风林带 */
  let poplars: THREE.InstancedMesh | null = null;
  if (options.enableTrees !== false) {
    poplars = buildPoplarBelts({
      coreBounds,
      exits,
      outerRadius,
      treeCount: options.treeCount,
      seed: options.seed,
    });
    if (poplars) group.add(poplars);
  }

  /* 层 5：黄昏 / 入夜远处村落暖灯 */
  let villageLights: THREE.Points | null = null;
  if (options.enableVillageLights !== false) {
    villageLights = buildDistantVillageLights(options.seed ?? 20260823);
    if (villageLights) group.add(villageLights);
  }

  const fieldMaterial = fields ? (fields.material as THREE.ShaderMaterial) : null;
  const extensionMaterial = extensions ? (extensions.material as THREE.ShaderMaterial) : null;
  const silhouetteMaterial = silhouettes
    ? (silhouettes.material as THREE.MeshLambertMaterial)
    : null;
  const villageLightMaterial = villageLights
    ? (villageLights.material as THREE.ShaderMaterial)
    : null;
  const fieldTimeUniform = (fieldMaterial?.uniforms['uTime'] ?? null) as THREE.IUniform<number> | null;
  const extensionTimeUniform = (extensionMaterial?.uniforms['uTime'] ?? null) as THREE.IUniform<number> | null;
  const villageTimeUniform = (villageLightMaterial?.uniforms['uTime'] ?? null) as THREE.IUniform<number> | null;
  const villageGlowUniform = (villageLightMaterial?.uniforms['uGlow'] ?? null) as THREE.IUniform<number> | null;
  const drawCalls = [fields, extensions, northVerge, silhouettes, poplars, villageLights].filter(
    (layer) => layer !== null,
  ).length;

  let elapsed = 0;
  function update(deltaSeconds: number, _cameraPosition?: THREE.Vector3): void {
    elapsed += Number.isFinite(deltaSeconds) ? deltaSeconds : 0;
    if (fieldTimeUniform) fieldTimeUniform.value = elapsed;
    if (extensionTimeUniform) extensionTimeUniform.value = elapsed;
    if (villageTimeUniform) villageTimeUniform.value = elapsed;
  }

  /** 黄昏亮窗 / 远村灯火强度（0 = 午后默认不亮；黄昏 0.38 微亮，入夜 1.0 点亮）。 */
  function setDuskGlow(intensity: number): void {
    const glow = Number.isFinite(intensity) ? Math.max(0, intensity) : 0;
    if (silhouetteMaterial) silhouetteMaterial.emissiveIntensity = glow * 1.2;
    if (villageGlowUniform && villageLights) {
      const lightGlow = THREE.MathUtils.smoothstep(glow, 0.05, 0.85);
      villageGlowUniform.value = lightGlow;
      villageLights.visible = lightGlow > 0.01;
    }
  }

  function dispose(): void {
    disposeObject(group);
  }

  return {
    group,
    fields,
    extensions,
    silhouettes,
    poplars,
    villageLights,
    northVerge,
    drawCalls,
    update,
    setDuskGlow,
    dispose,
  };
}
