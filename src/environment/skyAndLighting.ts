import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { getDefaultFogUniforms, updateFogUniforms, type FogUniforms } from '../materials/fogPatch';

/**
 * 天光大气与午后 4 点光影基座。
 *
 * 坐标约定：Three.js 右手系 Local ENU（单位米）
 *   +X = East, +Y = Up, -Z = North
 * 方位角自正北（-Z）顺时针计量：东 = 90°，南 = 180°，西 = 270°。
 *
 * 支持三套时段预设（`setTimeOfDay`）：
 * - `'afternoon'`（默认，15:30–16:00）：清透暖阳、干净蓝天、暖赭大地反射补光；
 * - `'golden'`（17:45 日落）：低角度金橙暖阳、长影、琥珀陶土地面反弹；
 * - `'dusk'`（19:30 蓝调时刻）：钴蓝暮空、深暖板岩地反射，暗部保层次不压死黑。
 * 切换时自动同步太阳方向/颜色/强度、半球光、天空散射、云层染色、曝光、
 * 雾色、共享高度雾 uniform 以及按当前时段重新配平的 PMREM 环境光。
 */

/** 晴朗午后太阳方位角：245°（西偏南，低角度暖阳）。 */
export const SUN_AZIMUTH_DEG = 245;
/** 太阳仰角：26°（午后暖阳，拉长杨树/法桐与建筑投影）。 */
export const SUN_ELEVATION_DEG = 26;
/** 暖阳光色（色温偏暖的午后阳光）。 */
export const SUN_COLOR = '#fff4e0';
/** 默认 HDR 天光资源（public 下按 Vite BASE_URL 解析）。 */
export const DEFAULT_HDR_URL = '/assets/pbr/kloofendal_43d_clear_puresky_1k.hdr';

/** Three.js Sky 着色器统一参数（西向暖杏微霾光晕 + 清透浅蓝天顶）。 */
export const SKY_UNIFORMS = Object.freeze({
  turbidity: 3.4,
  rayleigh: 1.65,
  mieCoefficient: 0.0028,
  mieDirectionalG: 0.8,
});

/**
 * 供天空盒、水面、方向高度雾共享的大气调色与远景消隐参数。
 * 其他模块（水面、高度雾、远景）可直接读取，保证整套画面同一色温。
 */
export const ATMOSPHERE = Object.freeze({
  sunAzimuthDeg: SUN_AZIMUTH_DEG,
  sunElevationDeg: SUN_ELEVATION_DEG,
  sunColor: SUN_COLOR,
  /** 地平线清透灰蓝（远处农田/道路/剪影融入的颜色）。 */
  horizonColor: '#b6c6d8',
  /** 天顶清透浅蓝。 */
  zenithColor: '#7ea8d8',
  /** 与 scene.fog 对齐的沉稳蓝灰雾色。 */
  fogColor: '#aebfd2',
  /** 线性雾建议起止（米），外围远景在 2.5–5.6 km 内柔和雾灭；午后推远至 1.48 km 保持核心区通透。 */
  fogNear: 1480,
  fogFar: 5600,
  /** 清爽天光（#bcd0e6，线性 b/r≈1.57 ≥ 1.5）：更浅的夏季天光同时保住 cameraRig/autoHeadlight 午后判定。 */
  hemiSkyColor: '#bcd0e6',
  /** 暖石灰岩大地反弹（#d8c2a0）：贴近实拍暖人行道色调，托住背阴面/叶背并削弱橙偏。 */
  hemiGroundColor: '#d8c2a0',
  exposure: 0.72,
});

/* -------------------------------------------------------------------------- */
/*  时段预设 (Time-of-Day Presets)                                             */
/* -------------------------------------------------------------------------- */

export type TimeOfDayPreset = 'afternoon' | 'golden' | 'dusk';

/** 预设切换顺序（供 HUD / 快捷键循环切换）。 */
export const TIME_OF_DAY_ORDER: readonly TimeOfDayPreset[] = Object.freeze([
  'afternoon',
  'golden',
  'dusk',
]);

export interface TimeOfDayConfig {
  /** 中文显示名（HUD 按钮用）。 */
  label: string;
  /** 太阳方位角（自正北顺时针，度）。 */
  sunAzimuthDeg: number;
  /** 太阳仰角（度）。 */
  sunElevationDeg: number;
  sunColor: string;
  /** 主方向光强度倍率（相对创建时 afternoon 基准）。 */
  sunIntensityScale: number;
  hemiSkyColor: string;
  hemiGroundColor: string;
  hemisphereIntensityScale: number;
  /** 半球光 groundColor 线性提亮倍率（仅午后线性提亮暖大地反弹；golden/dusk 严格 1.0）。 */
  hemisphereGroundBounceLift: number;
  environmentIntensityScale: number;
  exposureScale: number;
  /**
   * 地平线 / 雾色：运行期由 Preetham Sky 同源 CPU 求值器给出 **线性 HDR 辐射**
   *（THREE.Color 实例，分量可 >1，经 ACES 后与天空穹顶 dir.y=0.015 精确衔接）。
   * 类型沿用 string 以兼容既有公开接口；消费方均通过 THREE.Color.set() 复制。
   */
  horizonColor: string;
  zenithColor: string;
  /** 场景内置雾色（午后/入夜取背日地平线辐射，golden 取朝日地平线辐射以兼容时段判定）。 */
  fogColor: string;
  /** 高度雾朝日端：按方向高度雾权重反解补偿后的朝日地平线辐射。 */
  fogSunColor: string;
  /** 高度雾背日端：精确背日/侧日地平线天穹辐射。 */
  fogBackColor: string;
  fogNear: number;
  fogFar: number;
  skyTurbidity: number;
  skyRayleigh: number;
  skyMieCoefficient: number;
  skyMieDirectionalG: number;
  cloudOpacityScale: number;
  cloudLit: string;
  cloudShade: string;
}

export interface SkyScatterParams {
  turbidity: number;
  rayleigh: number;
  mieCoefficient: number;
  mieDirectionalG: number;
}

const THREE_REVISION = Number.parseInt(THREE.REVISION, 10) || 0;

/**
 * 各时段主天空 Mie 染色与软膝 HDR 钳制参数（主天空与 Sky 回退环境共用）。
 * - clampBroadMax 约束宽域天空/日晕（golden 1.75 保持全景暖金而不触发 1.85 泛光）
 * - clampMax + coreStart/coreFull/coreTint 只抬升极亮太阳盘/内日冕
 *   （golden 3.15 > bloom threshold 1.85，形成紧致暖金泛光核心）
 */
interface SkyGrade {
  /** Mie 散射线性色（r188 `mieColor` uniform，线性工作色彩空间）。 */
  mieColor: readonly [number, number, number];
  clampMin: number;
  clampBroadMax: number;
  clampMax: number;
  clampRate: number;
  coreStart: number;
  coreFull: number;
  coreTint: readonly [number, number, number];
  coreMix: number;
}

const SKY_GRADES: Readonly<Record<TimeOfDayPreset, SkyGrade>> = Object.freeze({
  afternoon: Object.freeze({
    // 沉稳蓝灰地平线 Mie 染色：压低前向暖峰，使 360° 地平线色差 <1 sRGB
    mieColor: [0.2, 0.45, 1.0] as const,
    clampMin: 0.12,
    clampBroadMax: 0.69,
    clampMax: 0.69,
    clampRate: 1.5,
    coreStart: 1e9,
    coreFull: 1e9,
    coreTint: [1.0, 1.0, 1.0] as const,
    coreMix: 0,
  }),
  golden: Object.freeze({
    // 暖金琥珀 Mie 色：把 250°/9° 低太阳前向散射日晕染成真实金橙余晖
    mieColor: [1.0, 0.52, 0.2] as const,
    clampMin: 1.0,
    // 宽域日晕/天空沿用 1.75，维持 QA 认可的金橙渐变且不触发 1.85 golden bloom
    clampBroadMax: 1.75,
    // 仅太阳盘/内日冕（原始亮度 > coreStart）突破至 3.15，越过 bloom threshold 1.85
    clampMax: 3.15,
    clampRate: 0.55,
    coreStart: 2000,
    coreFull: 11000,
    // 白金色高温日面（ACES 后 ≈ 245+ 白金光核），混合回宽域金橙日晕
    coreTint: [0.98, 0.8, 0.48] as const,
    coreMix: 0.9,
  }),
  dusk: Object.freeze({
    mieColor: [0.451084, 0.681483, 1.0] as const,
    clampMin: 1.35,
    clampBroadMax: 2.15,
    clampMax: 2.15,
    clampRate: 0.55,
    coreStart: 1e9,
    coreFull: 1e9,
    coreTint: [1.0, 1.0, 1.0] as const,
    coreMix: 0,
  }),
});

/** Per-preset cloud sunward forward-scatter accent (uploaded as linear THREE.Color). */
const SKY_CLOUD_ACCENTS: Readonly<Record<TimeOfDayPreset, string>> = Object.freeze({
  afternoon: '#fff1d6', // delicate warm ivory forward scattering
  golden: '#ffb36b', // rich peach-gold / apricot sunward rim
  dusk: '#a88ab0', // unused: dusk cloud mode = 0 (Sky shader clouds disabled)
});

/* -------------------------------------------------------------------------- */
/*  Preetham Sky CPU 精确求值器（用于地平线天空-雾色零接缝同步）                   */
/* -------------------------------------------------------------------------- */

/** 地平线采样方向仰角：`dir.y = 0.015`（天空穹顶紧贴地平线上方）。 */
const HORIZON_RADIANCE_DIR_Y = 0.015;

const SKY_TOTAL_RAYLEIGH = [5.804542996261093e-6, 1.3562911419845635e-5, 3.0265902468824876e-5] as const;
const SKY_MIE_CONST = 4.0790479543861094e14;
const SKY_CUTOFF_ANGLE = 1.6110731556870734;
const SKY_STEEPNESS = 1.5;
const SKY_SUN_EE = 1000;
const SKY_OZONE_EXTINCTION = 0.016;
const SKY_ABSORPTION_COLOR = [0.3125, 1.0, 0.04375] as const;
const SKY_SUN_ANGULAR_RADIUS = 0.009308389071322325;
const SKY_RAYLEIGH_ZENITH_LENGTH = 8.4e3;
const SKY_MIE_ZENITH_LENGTH = 1.25e3;
const SKY_THREE_OVER_SIXTEENPI = 0.05968310365946075;
const SKY_ONE_OVER_FOURPI = 0.07957747154594767;
const SKY_SUN_DISC_LIN = [0.561, 0.479, 0.3568] as const;
const SKY_SUN_DISC_MU = [0.6585, 0.7815, 0.9648] as const;

type SkyConfigFields = Pick<
  TimeOfDayConfig,
  | 'sunAzimuthDeg'
  | 'sunElevationDeg'
  | 'skyTurbidity'
  | 'skyRayleigh'
  | 'skyMieCoefficient'
  | 'skyMieDirectionalG'
>;

function smoothstepNumber(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function skySunIntensity(zenithAngleCos: number): number {
  const cz = Math.max(-1, Math.min(1, zenithAngleCos));
  return SKY_SUN_EE * Math.max(0, 1 - Math.exp(-((SKY_CUTOFF_ANGLE - Math.acos(cz)) / SKY_STEEPNESS)));
}

function skyTotalMie(turbidity: number): number {
  return 0.434 * (0.2 * turbidity) * 10e-18 * SKY_MIE_CONST;
}

/**
 * 与 Three.js r188 `Sky` 片元/顶点着色器完全同源的 CPU 求值器（无云、线性工作空间）：
 * 复现 Preetham Rayleigh/Mie 透射与散射、臭氧吸收、日盘、`SKY_GRADES` 的 Mie 染色，
 * 以及软膝 HDR 钳制 + 太阳盘内核增强（与 `SKY_HDR_CLAMP_GLSL` 逐项一致）。
 */
function evaluatePreethamSkyRadiance(
  preset: TimeOfDayPreset,
  cfg: SkyConfigFields,
  dirX: number,
  dirY: number,
  dirZ: number,
): [number, number, number] {
  const grade = SKY_GRADES[preset];
  const isR188 = THREE_REVISION >= 188;
  const dirLen = Math.hypot(dirX, dirY, dirZ) || 1;
  const dx = dirX / dirLen;
  const dy = dirY / dirLen;
  const dz = dirZ / dirLen;

  const sunAz = THREE.MathUtils.degToRad(cfg.sunAzimuthDeg);
  const sunEl = THREE.MathUtils.degToRad(cfg.sunElevationDeg);
  const cosSunEl = Math.cos(sunEl);
  const sx = Math.sin(sunAz) * cosSunEl;
  const sy = Math.sin(sunEl);
  const sz = -Math.cos(sunAz) * cosSunEl;

  // r188 起 turbidity uniform 保持默认 2，mieCoefficient 预乘 turbidity/2（同 applySkyUniforms）
  const turbidityUniform = isR188 ? 2 : cfg.skyTurbidity;
  const mieCoefficientUniform = isR188
    ? cfg.skyMieCoefficient * (cfg.skyTurbidity / 2)
    : cfg.skyMieCoefficient;

  const sunCos = Math.max(0, sy);
  const sunOzoneAirMass = 1 / Math.sqrt(sunCos * sunCos + 0.004);
  const sunIntensity = skySunIntensity(sy);
  const totalMie = skyTotalMie(turbidityUniform);

  const sunFade = 1 - Math.max(0, Math.min(1, 1 - Math.exp(sy)));
  const rayleighCoefficient = Math.max(0, cfg.skyRayleigh - (1 - sunFade));

  const cosTheta = Math.max(-1, Math.min(1, dx * sx + dy * sy + dz * sz));
  const cosZenith = Math.max(0, dy);
  const inverse = 1 / (cosZenith + 0.02739 / (1 + cosZenith * (18.6 + 26 * cosZenith)));
  const sR = SKY_RAYLEIGH_ZENITH_LENGTH * inverse;
  const sM = SKY_MIE_ZENITH_LENGTH * inverse;

  const horizonMask = smoothstepNumber(-0.15, 0, dy);
  const rayleighArg = cosTheta * horizonMask * 0.5 + 0.5;
  const rPhase = SKY_THREE_OVER_SIXTEENPI * (1 + rayleighArg * rayleighArg);
  const mieG = Math.max(-0.99, Math.min(0.99, cfg.skyMieDirectionalG));
  const g2 = mieG * mieG;
  const invSqrt = 1 / Math.sqrt(Math.max(1e-4, 1 - 2 * mieG * cosTheta + g2));
  const hgPhase = SKY_ONE_OVER_FOURPI * (1 - g2) * invSqrt * invSqrt * invSqrt;
  const mPhase = hgPhase * smoothstepNumber(-0.06, 0, dy);

  const sunHorizon = Math.max(0, Math.min(1, 1 - sy));
  const sunHorizon2 = sunHorizon * sunHorizon;
  const horizonBoost = sunHorizon2 * sunHorizon2 * sunHorizon;
  const sunDiscYMask = smoothstepNumber(-0.002, 0.002, dy);
  const mu2 = Math.max(
    0,
    Math.min(
      1,
      1 - (2 * (1 - cosTheta)) / (SKY_SUN_ANGULAR_RADIUS * SKY_SUN_ANGULAR_RADIUS),
    ),
  );
  const mu = Math.sqrt(mu2);
  const discMask = smoothstepNumber(0, 0.1, mu2) * sunDiscYMask;

  const rgb: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const absColor = SKY_ABSORPTION_COLOR[c]!;
    const sunE = sunIntensity * Math.exp(-(1 * SKY_OZONE_EXTINCTION) * absColor * sunOzoneAirMass);
    const betaR = SKY_TOTAL_RAYLEIGH[c]! * rayleighCoefficient;
    const betaMExt = totalMie * mieCoefficientUniform * grade.mieColor[c]!;
    const betaM = betaMExt; // mieAlbedo = (1,1,1)
    const fex = Math.exp(-((betaR * sR) + (betaMExt * sM)));
    const betaScatOverExt = (betaR * rPhase + betaM * mPhase) / (betaR + betaMExt);
    const linBase = Math.max(0, sunE * betaScatOverExt * (1 - fex));
    const lin =
      linBase *
      Math.sqrt(linBase) *
      (1 +
        (Math.sqrt(Math.max(0, sunE * betaScatOverExt * fex)) - 1) * horizonBoost);
    const l0 = 0.1 * fex;
    const sunDisc = discMask * (SKY_SUN_DISC_LIN[c]! + SKY_SUN_DISC_MU[c]! * mu);
    const sunDiscColor = 760 * sunDisc * Math.min(sunE * fex, 80);
    const skyInscatter = lin * 0.04 + (c === 0 ? 0 : c === 1 ? 0.0003 : 0.00075);
    rgb[c] = Math.max(0, skyInscatter + l0 * 0.04 + sunDiscColor);
  }

  // 与 SKY_HDR_CLAMP_GLSL 完全一致的软膝 + 太阳盘内核钳制
  const maxChannel = Math.max(rgb[0], rgb[1], rgb[2]);
  if (maxChannel > grade.clampMin) {
    const compressed =
      grade.clampMin +
      (grade.clampBroadMax - grade.clampMin) *
        (1 - Math.exp(-(maxChannel - grade.clampMin) * grade.clampRate));
    const scale = compressed / maxChannel;
    rgb[0] *= scale;
    rgb[1] *= scale;
    rgb[2] *= scale;
    if (grade.coreMix > 0) {
      const coreT = smoothstepNumber(grade.coreStart, grade.coreFull, maxChannel);
      if (coreT > 0) {
        const blend = coreT * grade.coreMix;
        for (let c = 0; c < 3; c++) {
          rgb[c] = rgb[c] * (1 - blend) + grade.coreTint[c]! * grade.clampMax * blend;
        }
      }
    }
  }
  return [
    Math.min(rgb[0], grade.clampMax),
    Math.min(rgb[1], grade.clampMax),
    Math.min(rgb[2], grade.clampMax),
  ];
}

/**
 * 与 `fogPatch.ts` 的 `yutaiDirectionalFogColor` 逐项一致的方向混合权重：
 * fogColor(dir) = back * wBack + sun * wSun（含午后/黄金时刻额外日晕项）。
 */
function directionalFogWeights(
  sunDirY: number,
  sunAlign: number,
  dirY: number,
): { back: number; sun: number } {
  const goldenWeight =
    smoothstepNumber(0.04, 0.1, sunDirY) * (1 - smoothstepNumber(0.2, 0.34, sunDirY));
  const duskWeight = 1 - smoothstepNumber(0.04, 0.14, sunDirY);
  const afternoonLayer = (1 - goldenWeight) * (1 - duskWeight);
  const goldenLayer = goldenWeight * (1 - duskWeight);
  const duskLayer = duskWeight;

  const afternoonBlend = smoothstepNumber(0.0, 0.85, sunAlign);
  const afternoonBack = 1 - afternoonBlend;
  // 午后当前 fogPatch 使用 0.02 日晕增益；golden/dusk 保持 Wave 4 的 0.10 路径字节一致
  const afternoonGlowGain = sunDirY > 0.34 ? 0.02 : 0.10;
  const afternoonSun = afternoonBlend + Math.pow(Math.max(sunAlign, 0), 6) * afternoonGlowGain;

  const goldenBlend = smoothstepNumber(0.0, 0.84, sunAlign);
  const horizonGrazing = Math.exp(-Math.max(dirY, 0) * 5.5);
  const goldenHalo = Math.pow(Math.max(sunAlign, 0), 3.5) * horizonGrazing;
  const goldenBack = 1 - goldenBlend;
  const goldenSun = goldenBlend + goldenHalo * 0.2;

  const duskBelt = Math.max(
    0,
    Math.min(1, smoothstepNumber(0.0, 0.92, sunAlign) * Math.exp(-Math.abs(dirY) * 7.5)),
  );
  const duskBack = 1 - duskBelt;
  const duskSun = duskBelt;

  return {
    back: afternoonLayer * afternoonBack + goldenLayer * goldenBack + duskLayer * duskBack,
    sun: afternoonLayer * afternoonSun + goldenLayer * goldenSun + duskLayer * duskSun,
  };
}

interface HorizonSkyRadianceSamples {
  back: readonly [number, number, number];
  sun: readonly [number, number, number];
  fogBack: THREE.Color;
  fogSun: THREE.Color;
  fogColor: THREE.Color;
  horizonColor: THREE.Color;
}

/**
 * 朝日端雾色拟合带宽（午后端点由其下方 minimax 校准覆盖）：
 * - afternoon: ±30°（初始采样带宽）；
 * - golden/dusk: 0°（精确反解正朝日地平线方向，保证太阳方位零接缝）。
 */
const SUN_FOG_CALIBRATION_BAND_DEG: Readonly<Record<TimeOfDayPreset, number>> = Object.freeze({
  afternoon: 30,
  golden: 0,
  dusk: 0,
});

/**
 * 午后 sRGB 极小极大（minimax）地平线校准端点（仅 afternoon）：
 * 在 dir.y = 0.015 与 dir.y = 0.04 双高度、太阳仰角 26°、ACESFilmic + 曝光 1.06 下
 * 对全部 360° 方位角联合求解，沉稳蓝灰地平线（线性 HDR lum ≈ 0.659 ≥ 0.625，r < b）
 * 在两个高度与方向雾混合最大偏差均 ≈0.8 sRGB；golden/dusk 不受影响。
 */
const AFTERNOON_HORIZON_BACK = [0.66987, 0.65243, 0.6876] as const;
const AFTERNOON_HORIZON_FOG_SUN = [0.69387, 0.65767, 0.69069] as const;

/**
 * 在 `dir.y = 0.015` 处精确采样 Preetham 天空线性 HDR 地平线辐射：
 * - back：非朝日半球（cross/away-from-sun，sunAlign ≤ 0，含 ±90° 侧向至背日）地平线平均；
 * - sun：正朝日方位地平线（太阳位于 2.5°–32° 仰角，该方向不含太阳圆盘核心）；
 * - fogSun：按方向高度雾权重最小二乘/反解补偿的朝日端雾色，
 *   使雾混合输出 wBack*fogBack + wSun*fogSun 经 ACES 后与天穹地平线一致；
 * - fogColor / horizonColor：按各时段启发式（feiyue / cameraRig / 水面余晖）选择代表辐射。
 */
function computeHorizonSkyRadianceSamples(
  preset: TimeOfDayPreset,
  cfg: TimeOfDayBaseConfig,
): HorizonSkyRadianceSamples {
  const sunAz = THREE.MathUtils.degToRad(cfg.sunAzimuthDeg);
  const sunEl = THREE.MathUtils.degToRad(cfg.sunElevationDeg);
  const cosSunEl = Math.cos(sunEl);
  const sx = Math.sin(sunAz) * cosSunEl;
  const sy = Math.sin(sunEl);
  const sz = -Math.cos(sunAz) * cosSunEl;
  const horizonEl = Math.asin(HORIZON_RADIANCE_DIR_Y);
  const cosHorizonEl = Math.cos(horizonEl);
  const dirAtOffset = (offsetDeg: number): [number, number, number] => {
    const az = THREE.MathUtils.degToRad(cfg.sunAzimuthDeg + offsetDeg);
    return [Math.sin(az) * cosHorizonEl, HORIZON_RADIANCE_DIR_Y, -Math.cos(az) * cosHorizonEl];
  };
  const sampleAt = (offsetDeg: number): { radiance: [number, number, number]; align: number } => {
    const dir = dirAtOffset(offsetDeg);
    const align = dir[0] * sx + dir[1] * sy + dir[2] * sz;
    const radiance = evaluatePreethamSkyRadiance(preset, cfg, dir[0], dir[1], dir[2]);
    return { radiance, align };
  };

  const backAcc: [number, number, number] = [0, 0, 0];
  let backCount = 0;
  for (let offset = -180; offset < 180; offset += 5) {
    const sample = sampleAt(offset);
    // Cross/away-from-sun horizon hemisphere (includes ±90° cross azimuths through anti-solar)
    if (sample.align > 0) continue;
    backAcc[0] += sample.radiance[0];
    backAcc[1] += sample.radiance[1];
    backAcc[2] += sample.radiance[2];
    backCount++;
  }
  if (backCount === 0) {
    // Fallback: anti-solar horizon direction
    const anti = sampleAt(180);
    backAcc[0] = anti.radiance[0];
    backAcc[1] = anti.radiance[1];
    backAcc[2] = anti.radiance[2];
    backCount = 1;
  }
  const backSample: [number, number, number] = [
    backAcc[0] / backCount,
    backAcc[1] / backCount,
    backAcc[2] / backCount,
  ];
  const back: [number, number, number] =
    preset === 'afternoon'
      ? [AFTERNOON_HORIZON_BACK[0], AFTERNOON_HORIZON_BACK[1], AFTERNOON_HORIZON_BACK[2]]
      : backSample;

  // Toward-sun horizon sample at the solar azimuth (dir.y=0.015 is below the solar disc for all presets)
  const sunSample = sampleAt(0);
  const sun: [number, number, number] = [
    sunSample.radiance[0],
    sunSample.radiance[1],
    sunSample.radiance[2],
  ];

  // Solve fogSun by least squares on the live directional-fog blend toward the sun:
  // minimize Σ (wBack * back + wSun * fogSun - skyHorizon)^2 so the mixed fog matches sky.
  const bandDeg = SUN_FOG_CALIBRATION_BAND_DEG[preset];
  const bandOffsets: number[] = [];
  if (bandDeg <= 0) {
    bandOffsets.push(0);
  } else {
    for (let offset = -bandDeg; offset <= bandDeg; offset += 5) bandOffsets.push(offset);
  }
  const num: [number, number, number] = [0, 0, 0];
  let den = 0;
  for (const offset of bandOffsets) {
    const sample = offset === 0 ? sunSample : sampleAt(offset);
    const weights = directionalFogWeights(sy, sample.align, HORIZON_RADIANCE_DIR_Y);
    den += weights.sun * weights.sun;
    for (let c = 0; c < 3; c++) {
      num[c] += weights.sun * (sample.radiance[c] - weights.back * back[c]!);
    }
  }
  const fogSunRGB: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const solved = den > 1e-6 ? num[c] / den : sun[c]!;
    fogSunRGB[c] =
      preset === 'afternoon' ? AFTERNOON_HORIZON_FOG_SUN[c]! : Math.max(0, solved);
  }

  const backColor = new THREE.Color().setRGB(back[0], back[1], back[2]);
  const rawSunColor = new THREE.Color().setRGB(sun[0], sun[1], sun[2]);
  const fogSunColor = new THREE.Color().setRGB(fogSunRGB[0], fogSunRGB[1], fogSunRGB[2]);

  return {
    back,
    sun,
    fogBack: backColor.clone(),
    fogSun: fogSunColor,
    // Golden keeps warm sunward scene.fog.color for cameraRig/feiyue golden detection
    // and horizonRing's built-in fogColor skyFade; afternoon/dusk use cross-away horizon.
    fogColor: preset === 'golden' ? rawSunColor.clone() : backColor.clone(),
    // Water horizon reflection uses cross/away horizon afternoon; warm sunward afterglow at golden/dusk
    horizonColor: preset === 'afternoon' ? backColor.clone() : rawSunColor.clone(),
  };
}

type TimeOfDayBaseConfig = Omit<TimeOfDayConfig, 'horizonColor' | 'fogColor' | 'fogSunColor' | 'fogBackColor'>;

function buildTimeOfDayConfig(preset: TimeOfDayPreset, base: TimeOfDayBaseConfig): TimeOfDayConfig {
  const horizon = computeHorizonSkyRadianceSamples(preset, base);
  // Runtime THREE.Color (linear HDR, components may exceed 1.0); typed as string to preserve the public contract.
  const asRuntimeColorString = (color: THREE.Color): string => color as unknown as string;
  return Object.freeze({
    ...base,
    horizonColor: asRuntimeColorString(horizon.horizonColor),
    fogColor: asRuntimeColorString(horizon.fogColor),
    fogSunColor: asRuntimeColorString(horizon.fogSun),
    fogBackColor: asRuntimeColorString(horizon.fogBack),
  });
}

// 仅午后：暖大地/半球地面反弹线性提亮（golden/dusk 固定 1.0，逐位不变）。
// Wave 12: 1.16 → 1.28 以 2021-07 实拍暖人行道/石灰岩反弹校准，托起背阴墙面与叶背并削弱橙偏；
// 同时该倍率同步作用于 ENVIRONMENT_GRADES.afternoon.groundBounceLift（HDR 下半球大地）。
const AFTERNOON_GROUND_BOUNCE_LIFT = 1.28;

const AFTERNOON_PRESET_BASE: TimeOfDayBaseConfig = {
  label: '午后',
  sunAzimuthDeg: SUN_AZIMUTH_DEG,
  sunElevationDeg: SUN_ELEVATION_DEG,
  // Wave 12 实拍配光（2021-07 玉台夏季正午实测）：sun 1.65 (dir I 5.115) / hemi 2.8 / env 0.56 / exposure 1.06；
  // 暖地面反弹 ×1.28。较暖主光 + 更浅天光 + 更高半球补光恢复背阴实拍立面，同时保持沥青/人行道明暗反差。
  sunColor: '#ffefd6',
  sunIntensityScale: 1.65,
  hemiSkyColor: ATMOSPHERE.hemiSkyColor,
  hemiGroundColor: ATMOSPHERE.hemiGroundColor,
  hemisphereIntensityScale: 2.8,
  // 仅午后：暖半球地面反弹 ×1.28 线性（托起树冠/桥拱/背阴墙面暗部，不改变色相）
  hemisphereGroundBounceLift: AFTERNOON_GROUND_BOUNCE_LIFT,
  environmentIntensityScale: 0.56,
  exposureScale: 1.06,
  // 水面天顶反射对齐新浅蔚蓝天（仅水面视觉，不影响光照/地平线接缝）
  zenithColor: '#8fa9c6',
  // 推远午后线性雾起点至 1.48 km：让 1.2–2.5 km 南核街区保持对比，4.9 km 地平线仍 100% 收敛
  fogNear: ATMOSPHERE.fogNear,
  fogFar: ATMOSPHERE.fogFar,
  // 降低浑浊度、提高瑞利散射：压平 dir.y 0.015→0.04 的原始地平线色偏，
  // 使双高度 sky/fog 同步 ≤1 sRGB，同时更清透的夏季湛蓝天顶（HDR 软膝钳制保持不变）
  skyTurbidity: 3.0,
  skyRayleigh: 3.8,
  skyMieCoefficient: 0.0026,
  skyMieDirectionalG: SKY_UNIFORMS.mieDirectionalG,
  // 午后积云直接绘制在 Sky 着色器内；独立 cloudDome 在午后关闭，保证 dir.y<=0.04 云 alpha 严格为 0
  cloudOpacityScale: 0,
  // 2021-07 实拍云顶偏冷蓝白、云底为浅灰蓝（低饱和夏季霾感）
  cloudLit: '#f5f9ff',
  cloudShade: '#aebccd',
};

const GOLDEN_PRESET_BASE: TimeOfDayBaseConfig = {
  label: '黄昏',
  sunAzimuthDeg: 250,
  sunElevationDeg: 9,
  sunColor: '#FFB56B',
  sunIntensityScale: 0.92,
  // 暖玫瑰紫天光（线性 b/r≈0.88）保证自行车自动车灯稳定在 golden ~0.42
  hemiSkyColor: '#cdb1c2',
  // 暖琥珀陶土大地反弹，托住金色时刻叶背与柱基阴影
  hemiGroundColor: '#c9824e',
  hemisphereIntensityScale: 1.16,
  hemisphereGroundBounceLift: 1.0,
  environmentIntensityScale: 0.64,
  exposureScale: 0.88,
  zenithColor: '#5f7eb0',
  fogNear: 700,
  fogFar: 5000,
  // 增强米氏前向散射（r188 有效系数 = mieCoefficient * turbidity / 2）：
  // 贴近 9° 低太阳形成浓郁金橙日晕，远离太阳仍过渡到蓝紫暮空
  skyTurbidity: 9.5,
  skyRayleigh: 2.8,
  skyMieCoefficient: 0.02,
  skyMieDirectionalG: 0.88,
  // Golden clouds render in the main Sky shader (uSkyCloudMode = 2); close legacy CloudDome to avoid double-layering.
  cloudOpacityScale: 0,
  cloudLit: '#ffd292',
  cloudShade: '#9387a8',
};

const DUSK_PRESET_BASE: TimeOfDayBaseConfig = {
  label: '入夜',
  sunAzimuthDeg: 258,
  // 太阳贴近西侧地平线：钴蓝-靛蓝天顶 + 西向琥珀玫瑰色地平线余晖
  sunElevationDeg: 2.5,
  sunColor: '#E8A982',
  // 仅保留极弱残阳方向光（0.217）：autoHeadlight 与地标泛光强度判定均锁定 1.0
  sunIntensityScale: 0.07,
  // 钴蓝暮空天光（略提亮度）避免蓝调时刻死黑，同时维持冷调夜色主调
  hemiSkyColor: '#415bc0',
  // 深暖板岩大地反光：向上受光面维持钴蓝，叶背/檐底获得温润暗部余温
  hemiGroundColor: '#382e28',
  hemisphereIntensityScale: 1.25,
  hemisphereGroundBounceLift: 1.0,
  // HDR 去日盘后仍需保留足够蓝调 IBL 能量，避免 dusk 暗部压成纯黑
  environmentIntensityScale: 0.48,
  exposureScale: 0.8,
  zenithColor: '#0b1436',
  fogNear: 420,
  fogFar: 3800,
  // 低浑浊度去灰霾 + 高瑞利散射：纯净深钴蓝暮空，米氏前向散射保留西侧暖辉
  skyTurbidity: 2.2,
  skyRayleigh: 4.4,
  skyMieCoefficient: 0.0062,
  skyMieDirectionalG: 0.84,
  cloudOpacityScale: 0.9,
  cloudLit: '#7a6f9e',
  cloudShade: '#121935',
};

export const TIME_OF_DAY_PRESETS: Readonly<Record<TimeOfDayPreset, TimeOfDayConfig>> = Object.freeze({
  afternoon: buildTimeOfDayConfig('afternoon', AFTERNOON_PRESET_BASE),
  golden: buildTimeOfDayConfig('golden', GOLDEN_PRESET_BASE),
  dusk: buildTimeOfDayConfig('dusk', DUSK_PRESET_BASE),
});

/** 当前时段调色快照（供水面反射 / HUD / 外围远景读取）。 */
export interface FogColorSnapshot {
  preset: TimeOfDayPreset;
  fogColor: THREE.Color;
  fogNear: number;
  fogFar: number;
  sunColor: THREE.Color;
  horizonColor: THREE.Color;
  zenithColor: THREE.Color;
  hemiSkyColor: THREE.Color;
  hemiGroundColor: THREE.Color;
}

/**
 * 计算归一化太阳方向向量（从场景指向太阳，世界 ENU 坐标）。
 * 方位角自 -Z（北）顺时针；东 = +X，南 = +Z。
 */
export function computeSunDirection(
  azimuthDeg: number = SUN_AZIMUTH_DEG,
  elevationDeg: number = SUN_ELEVATION_DEG,
  target: THREE.Vector3 = new THREE.Vector3(),
): THREE.Vector3 {
  const az = THREE.MathUtils.degToRad(azimuthDeg);
  const el = THREE.MathUtils.degToRad(elevationDeg);
  const cosEl = Math.cos(el);
  target.set(Math.sin(az) * cosEl, Math.sin(el), -Math.cos(az) * cosEl);
  return target.normalize();
}

/** 午后 4 点默认太阳方向（供其他模块只读参考，需要修改请 clone）。 */
export const SUN_DIRECTION: THREE.Vector3 = computeSunDirection();

export interface SkyAndLightingOptions {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  /**
   * 天光 HDR 路径；传 `null` 跳过 HDR 加载直接使用 Sky 烘焙回退。
   * 省略时按 Vite BASE_URL 解析 `public/assets/pbr/kloofendal_43d_clear_puresky_1k.hdr`。
   */
  hdrUrl?: string | null;
  /** 自定义太阳方向（默认 245° / 32° 午后 4 点）。 */
  sunDirection?: THREE.Vector3;
  /** 是否开启方向光阴影（默认 true）。 */
  enableShadows?: boolean;
  /** 主方向光阴影贴图尺寸（默认 2048×2048）。 */
  shadowMapSize?: number;
  /** 阴影正交范围边长（米，默认 90 m × 90 m，覆盖骑手/机位周边并保持锐利纹素）。 */
  shadowExtent?: number;
  /** 光源距焦点的距离（米，默认 260，决定阴影相机 near/far 深度）。 */
  shadowDistance?: number;
  /** 是否叠加程序化飘动云层穹顶（默认 true，单个 Draw Call）。 */
  enableClouds?: boolean;
  /** 云层最大不透明度（默认 0.38，极轻）。 */
  cloudOpacity?: number;
  /** 主方向光强度（默认 3.1）。 */
  sunIntensity?: number;
  /** 半球光强度（默认 0.62）。 */
  hemisphereIntensity?: number;
  /** 环境贴图强度（默认 0.95）。 */
  environmentIntensity?: number;
  /** ACES 曝光（默认 0.72）。 */
  exposure?: number;
  /** 初始时段预设（默认 'afternoon'）。 */
  initialTimeOfDay?: TimeOfDayPreset;
  /** 共享方向高度雾 uniform；省略时使用进程共享默认 bundle。 */
  fogUniforms?: FogUniforms;
  /** 环境光源就绪回调：`hdr` 成功加载或最终 `sky-bake` 回退。 */
  onEnvironmentReady?: (source: EnvironmentSource) => void;
}

export type EnvironmentSource = 'sky-bake' | 'hdr';

export interface SkyAndLighting {
  /** 归一化太阳方向（场景 → 太阳），与天空盒 / 水面 / 高度雾共享。 */
  readonly sunDirection: THREE.Vector3;
  /** 主方向光（午后暖阳，带跟随骑手的防抖阴影）。 */
  readonly sunLight: THREE.DirectionalLight;
  /** 冷蓝天光 / 暖地反光半球光，保证背阴面通透不死黑。 */
  readonly hemisphereLight: THREE.HemisphereLight;
  /** Three.js Sky 着色器网格。 */
  readonly sky: Sky;
  /** 程序化飘动云层穹顶（单 Draw Call；禁用云层时为 null）。 */
  readonly cloudDome: THREE.Mesh | null;
  /** 当前生效的环境贴图。 */
  readonly environmentTexture: THREE.Texture;
  /** 当前环境光来源：HDR 成功加载为 'hdr'，否则为 Sky 烘焙 'sky-bake'。 */
  readonly environmentSource: EnvironmentSource;
  /** HDR 加载尝试结束后的最终来源（失败时自动保持 sky-bake，不会 reject）。 */
  readonly ready: Promise<EnvironmentSource>;
  /** 阴影纹素尺寸（米）：90 m / 2048 ≈ 0.0439 m。 */
  readonly shadowTexelSize: number;
  /**
   * 每帧调用：
   * @param deltaSeconds 帧间隔（秒）
   * @param focusPosition 骑手位置（米）——阴影相机按纹素量化跟随此点
   * @param cameraPosition 相机位置（米）——天空/云穹跟随此点；省略时退回 focusPosition
   */
  update(deltaSeconds: number, focusPosition: THREE.Vector3, cameraPosition?: THREE.Vector3): void;
  /** 立即将阴影相机重新对齐到焦点（纹素量化），可用于瞬移/传送后。 */
  snapShadowTo(focusPosition: THREE.Vector3): void;
  /**
   * 切换时段预设（午后 / 黄昏 / 入夜）：同步太阳方向与颜色、主光/半球光强度、
   * 天空散射、云层染色、曝光、环境光强度、`scene.fog` 与共享高度雾 uniform。
   */
  setTimeOfDay(preset: TimeOfDayPreset): void;
  /** 当前生效的时段预设。 */
  getTimeOfDay(): TimeOfDayPreset;
  /** 读取当前时段雾色 / 天色快照（克隆，可安全修改）。 */
  getFogColors(): FogColorSnapshot;
  dispose(): void;
}

/* -------------------------------------------------------------------------- */
/*  Sky 着色器配置                                                              */
/* -------------------------------------------------------------------------- */

function setSkyUniform(uniforms: Record<string, THREE.IUniform>, name: string, value: unknown): void {
  const uniform = uniforms[name];
  if (uniform) uniform.value = value;
}

function applySkyUniforms(
  sky: Sky,
  sunDirection: THREE.Vector3,
  scatter: SkyScatterParams = SKY_UNIFORMS,
): void {
  const material = sky.material as THREE.ShaderMaterial;
  const uniforms = material.uniforms as Record<string, THREE.IUniform>;
  if (THREE_REVISION >= 188) {
    // r188 起 `turbidity` 被标记废弃：shader 中 totalMie(T) 与 T 成正比，
    // 保持默认 turbidity = 2，把 mieCoefficient 乘以 turbidity / 2 得到完全等价的大气散射。
    setSkyUniform(uniforms, 'mieCoefficient', scatter.mieCoefficient * (scatter.turbidity / 2));
  } else {
    setSkyUniform(uniforms, 'turbidity', scatter.turbidity);
    setSkyUniform(uniforms, 'mieCoefficient', scatter.mieCoefficient);
  }
  setSkyUniform(uniforms, 'rayleigh', scatter.rayleigh);
  setSkyUniform(uniforms, 'mieDirectionalG', scatter.mieDirectionalG);
  // r188 Sky 自带内置云层；本模块统一由独立云穹（单 Draw Call）绘制分层云，关闭内置云避免叠加
  setSkyUniform(uniforms, 'cloudCoverage', 0);
  const sunUniform = uniforms['sunPosition'];
  if (sunUniform) (sunUniform.value as THREE.Vector3).copy(sunDirection);
  const upUniform = uniforms['up'];
  if (upUniform) (upUniform.value as THREE.Vector3).set(0, 1, 0);
}

/**
 * Soft-knee HDR clamp injected into the Sky fragment shader just before tone mapping.
 * Preetham outputs ~1000 linear HDR on the sun disc; fed raw into an EffectComposer
 * linear HDR buffer that saturates UnrealBloomPass and whites out the whole viewport.
 * Broad-sky thresholds are uniforms so golden keeps its wide aureole at 1.75 (below
 * the 1.85 bloom threshold) while its tight solar disc/inner corona is boosted to
 * 3.15 for a warm golden bloom core.
 */
const SKY_HDR_CLAMP_UNIFORM_GLSL = /* glsl */ `
uniform float uSkyHdrClampMin;
uniform float uSkyHdrClampBroadMax;
uniform float uSkyHdrClampMax;
uniform float uSkyHdrClampRate;
uniform float uSkyHdrCoreStart;
uniform float uSkyHdrCoreFull;
uniform vec3 uSkyHdrCoreTint;
uniform float uSkyHdrCoreMix;

// Afternoon-only sky deepening (strictly inert for golden/dusk)
uniform float uAfternoonSkyGrade;
// Shared procedural cloud layer (mode: 0 = off/dusk, 1 = afternoon, 2 = golden)
uniform float uSkyCloudMode;
uniform float uSkyCloudTime;
uniform vec3 uSkyCloudLit;
uniform vec3 uSkyCloudShade;
uniform vec3 uSkyCloudAccent;

float yutaiSkyHash( vec2 p ) {
  vec3 p3 = fract( vec3( p.xyx ) * 0.1031 );
  p3 += dot( p3, p3.yzx + 33.33 );
  return fract( ( p3.x + p3.y ) * p3.z );
}

float yutaiSkyNoise( vec2 p ) {
  vec2 i = floor( p );
  vec2 f = fract( p );
  vec2 u = f * f * ( 3.0 - 2.0 * f );
  float a = yutaiSkyHash( i );
  float b = yutaiSkyHash( i + vec2( 1.0, 0.0 ) );
  float c = yutaiSkyHash( i + vec2( 0.0, 1.0 ) );
  float d = yutaiSkyHash( i + vec2( 1.0, 1.0 ) );
  return mix( mix( a, b, u.x ), mix( c, d, u.x ), u.y );
}

// Lightweight 2-octave value FBM (warp / veil), mean ~0.5, range 0..1.
float yutaiSkyFbm2( vec2 p ) {
  float v = 0.65 * yutaiSkyNoise( p );
  p = vec2( 0.8 * p.x - 0.6 * p.y, 0.6 * p.x + 0.8 * p.y ) * 2.03 + vec2( 11.7, 5.3 );
  v += 0.35 * yutaiSkyNoise( p );
  return v;
}

// Lightweight 3-octave value FBM (cumulus / silk filaments), mean ~0.5, range 0..1.
float yutaiSkyFbm3( vec2 p ) {
  float v = 0.54 * yutaiSkyNoise( p );
  p = vec2( 0.8 * p.x - 0.6 * p.y, 0.6 * p.x + 0.8 * p.y ) * 2.03 + vec2( 11.7, 5.3 );
  v += 0.30 * yutaiSkyNoise( p );
  p = vec2( 0.8 * p.x - 0.6 * p.y, 0.6 * p.x + 0.8 * p.y ) * 2.03 + vec2( 11.7, 5.3 );
  v += 0.16 * yutaiSkyNoise( p );
  return v;
}

// Quintic C2-continuous smoothstep: zero 1st/2nd derivative at both ends -> no slope kink.
float yutaiQuintic( float edge0, float edge1, float x ) {
  float t = clamp( ( x - edge0 ) / ( edge1 - edge0 ), 0.0, 1.0 );
  return t * t * t * ( t * ( t * 6.0 - 15.0 ) + 10.0 );
}

// Zero-bias triangular interleaved-gradient noise: two IGN samples summed - 1 -> mean 0, [-1,1].
float yutaiTriDither( vec2 fragCoord ) {
  float n1 = fract( 52.9829189 * fract( dot( fragCoord, vec2( 0.06711056, 0.00583715 ) ) ) );
  float n2 = fract( 52.9829189 * fract( dot( fragCoord + vec2( 17.0, 29.0 ), vec2( 0.06711056, 0.00583715 ) ) ) );
  return n1 + n2 - 1.0;
}

/**
 * Multi-scale fair-weather cloud layer (zero texture fetches):
 * - soft puffed horizon cumulus in dir.y ~0.055..0.33 (billowy sunlit ivory tops,
 *   cool-slate / dusty-rose shaded bases, warm sunward rim);
 * - wind-sheared high-altitude cirrus wisps across dir.y ~0.14..0.78 (elongated
 *   anisotropic FBM filaments + silk veil, subtle warm forward scattering).
 * All cloud contribution is exactly 0 for dir.y <= 0.045 so the horizon/fog seam
 * (dir.y <= 0.04) stays byte-identical. Cloud radiance is capped per mode so
 * afternoon stays < 232 sRGB and golden <= 236 sRGB, always below the 1.85 bloom threshold.
 */
vec4 yutaiSkyCloudSample( vec3 dir, vec3 sunDir, float mode ) {
  float elev = dir.y;
  if ( elev <= 0.045 ) return vec4( 0.0 );

  float yutaiGolden = step( 1.5, mode );
  float cloudHorizon = yutaiQuintic( 0.045, 0.11, elev );
  float drift = uSkyCloudTime;

  // ---- 1) Soft fair-weather horizon cumulus: dir.y ~0.055..0.33 ----
  float cumElev = cloudHorizon * ( 1.0 - yutaiQuintic( 0.24, 0.33, elev ) );
  float invLow = 1.0 / ( elev + 0.16 );
  vec2 lowUv = dir.xz * invLow;
  vec2 lowDrift = vec2( drift * 0.0036, drift * 0.0016 );
  float cumWa = yutaiSkyFbm2( lowUv * 0.58 + vec2( 1.7, 4.3 ) + lowDrift ) - 0.5;
  float cumWb = yutaiSkyFbm2( lowUv * 0.62 + vec2( 8.1, 2.6 ) + lowDrift * 0.8 ) - 0.5;
  vec2 lowP = lowUv + vec2( cumWa, cumWb ) * 0.62;
  float cumBase = yutaiSkyFbm3( lowP * 0.82 + vec2( 3.1, 7.7 ) + lowDrift );
  float cumBillow = yutaiSkyFbm3( lowP * 2.05 + vec2( cumWa, cumWb ) * 0.55 + vec2( 1.9, 5.2 ) );
  float cumField = cumBase * 0.68 + cumBillow * 0.32;
  float cumulus = smoothstep( 0.46, 0.72, cumField );
  float cumCore = smoothstep( 0.55, 0.78, cumField );

  // ---- 2) High-altitude wind-sheared cirrus wisps: dir.y ~0.14..0.78 ----
  float wispElev = yutaiQuintic( 0.14, 0.22, elev ) * ( 1.0 - yutaiQuintic( 0.68, 0.78, elev ) );
  float invHigh = 1.0 / ( elev + 0.24 );
  vec2 highUv = dir.xz * invHigh;
  // Wind-shear frame: normalised shear axis (0.9207, 0.3903); long axis = wind, cross axis = fine striations.
  vec2 windP = vec2( dot( highUv, vec2( 0.9207, 0.3903 ) ), dot( highUv, vec2( -0.3903, 0.9207 ) ) );
  windP.x += drift * 0.0042;
  windP.y += drift * 0.0008;
  float warpA = yutaiSkyFbm2( windP * vec2( 0.42, 1.30 ) + vec2( 2.7, 6.4 ) ) - 0.5;
  float warpB = yutaiSkyFbm2( windP * vec2( 0.48, 1.55 ) + vec2( 8.3, 3.1 ) ) - 0.5;
  vec2 wispP = windP + vec2( warpA * 0.42, warpB * 0.55 );
  float wispLong = yutaiSkyFbm3( vec2( wispP.x * 0.50, wispP.y * 1.55 ) + vec2( 4.1, 2.3 ) );
  float wispFine = yutaiSkyFbm3( vec2( wispP.x * 1.18, wispP.y * 2.15 ) + vec2( 9.2, 5.7 ) );
  float wispVeil = yutaiSkyFbm2( vec2( wispP.x * 0.28, wispP.y * 0.85 ) + vec2( 6.3, 7.9 ) );
  float wispField = wispLong * 0.52 + wispFine * 0.30 + wispVeil * 0.18;
  float wispFilaments = smoothstep( 0.50, 0.72, wispField );
  float wispSilk = smoothstep( 0.58, 0.78, wispLong * 0.62 + wispFine * 0.38 );
  float wispTex = clamp( wispFilaments * 0.72 + wispSilk * 0.28, 0.0, 1.0 ) * wispElev;

  // ---- Lighting: sunward warm forward scatter / shaded bases ----
  float sunDot = max( dot( dir, sunDir ), 0.0 );
  float sunGlow = pow( sunDot, 3.5 );
  float sunRim = pow( sunDot, 7.0 );
  vec3 yutaiLit = uSkyCloudLit * mix( 0.80, 1.18, yutaiGolden );
  vec3 yutaiShade = uSkyCloudShade;

  float cumLight = clamp( 0.35 + 0.48 * cumCore + 0.22 * cumBase + 0.18 * sunDot, 0.0, 1.0 );
  vec3 cumColor = mix( yutaiShade, yutaiLit, cumLight );
  float cumRim = clamp( sunRim * 0.75 + sunGlow * 0.25, 0.0, 1.0 ) * mix( 0.20, 0.45, yutaiGolden );
  cumColor = mix( cumColor, uSkyCloudAccent, cumRim );

  float wispLight = clamp( 0.56 + 0.20 * wispFine + 0.16 * wispVeil + 0.10 * sunDot, 0.0, 1.0 );
  vec3 wispColor = mix(
    yutaiShade * mix( 0.96, 0.92, yutaiGolden ),
    yutaiLit * mix( 0.94, 0.98, yutaiGolden ),
    wispLight
  );
  float wispScatter = sunGlow * mix( 0.16, 0.34, yutaiGolden ) + sunRim * mix( 0.10, 0.30, yutaiGolden );
  wispColor = mix( wispColor, uSkyCloudAccent, clamp( wispScatter, 0.0, 0.65 ) );

  float cumOpacity = mix( 0.86, 0.64, yutaiGolden );
  float wispOpacity = mix( 0.48, 0.50, yutaiGolden );
  float aCum = clamp( cumulus * cumElev * cumOpacity, 0.0, 0.90 );
  float aWisp = clamp( wispTex * wispOpacity, 0.0, 0.62 );
  // Golden: thin clouds over the solar core to preserve the warm sun halo, keep off-sun rim wisps.
  float sunVeil = 1.0 - 0.65 * yutaiGolden * pow( sunDot, 14.0 );
  aCum *= sunVeil;
  aWisp *= sunVeil;

  // Wisps sit behind cumulus; combine as premultiplied layers.
  float alphaOut = aCum + aWisp * ( 1.0 - aCum );
  vec3 premul = cumColor * aCum + wispColor * aWisp * ( 1.0 - aCum );
  vec3 colorOut = alphaOut > 1e-4 ? premul / alphaOut : vec3( 0.0 );
  // Peak radiance cap: afternoon <=1.00 linear (< ~228.1 sRGB + dither < 232);
  // golden <=1.45 linear (<= ~232.5 sRGB < 236; luma < 1.85 bloom threshold).
  float peakCap = mix( 1.00, 1.45, yutaiGolden );
  colorOut = clamp( colorOut, vec3( 0.0 ), vec3( peakCap ) );
  return vec4( colorOut, clamp( alphaOut, 0.0, 1.0 ) );
}
`;

const SKY_HDR_CLAMP_GLSL = /* glsl */ `
  // Soft-knee HDR clamp: broad sky/aureole stays below bloom threshold, tight solar disc gets core boost
  vec3 skyLin = max( gl_FragColor.rgb, vec3( 0.0 ) );
  float skyLuma = max( skyLin.r, max( skyLin.g, skyLin.b ) );
  if ( skyLuma > uSkyHdrClampMin ) {
    float compressed = uSkyHdrClampMin + ( uSkyHdrClampBroadMax - uSkyHdrClampMin ) * ( 1.0 - exp( -( skyLuma - uSkyHdrClampMin ) * uSkyHdrClampRate ) );
    skyLin *= compressed / skyLuma;
    if ( uSkyHdrCoreMix > 0.0 ) {
      float coreT = smoothstep( uSkyHdrCoreStart, uSkyHdrCoreFull, skyLuma );
      if ( coreT > 0.0 ) {
        skyLin = mix( skyLin, uSkyHdrCoreTint * uSkyHdrClampMax, coreT * uSkyHdrCoreMix );
      }
    }
  }
  gl_FragColor.rgb = min( skyLin, vec3( uSkyHdrClampMax ) );

  if ( uAfternoonSkyGrade > 0.0 ) {
    vec3 yutaiDir = normalize( direction );
    float yutaiElev = yutaiDir.y;
    // Upper-sky grading fades to exactly 0 at/below dir.y = 0.04 -> horizon radiance unchanged.
    // Quintic curve (0 first+second derivative at both ends) hides the horizon/azure slope knee.
    float yutaiGradeMask = yutaiQuintic( 0.04, 0.16, yutaiElev );
    if ( yutaiGradeMask > 0.0 ) {
      vec3 yutaiSun = normalize( vSunDirection );
      float yutaiSunDot = max( dot( yutaiDir, yutaiSun ), 0.0 );
      float yutaiSolarWarm = pow( yutaiSunDot, 2.5 );
      float yutaiLowT = 1.0 - yutaiQuintic( 0.08, 0.32, yutaiElev );
      // 2021-07 实拍浅蔚蓝夏季天空（线性 R/B≈0.78–0.80；纯天峰值 227 sRGB < 235，mask 在 dy<=0.04 精确为 0）
      vec3 yutaiAzure = mix( vec3( 0.3366, 0.5182, 0.9935 ), vec3( 0.300, 0.472, 0.961 ), smoothstep( 0.32, 0.95, yutaiElev ) );
      yutaiAzure = mix( yutaiAzure, vec3( 0.5125, 0.563, 0.6666 ), yutaiLowT );
      float yutaiAzureMix = yutaiGradeMask * ( 1.0 - 0.58 * yutaiSolarWarm );
      vec3 yutaiGraded = mix( gl_FragColor.rgb, yutaiAzure, yutaiAzureMix );
      yutaiGraded += vec3( 0.10, 0.065, 0.02 ) * ( yutaiSolarWarm * yutaiGradeMask );

      // Multi-scale fair-weather cumulus + high-altitude cirrus wisps (shared afternoon/golden layer).
      // All cloud contribution is exactly 0 for dir.y <= 0.045 -> horizon/fog seam untouched.
      vec4 yutaiCloud = yutaiSkyCloudSample( yutaiDir, yutaiSun, 1.0 );
      yutaiGraded = mix( yutaiGraded, yutaiCloud.rgb, yutaiCloud.a );

      // Afternoon-only zero-bias triangular IGN sub-LSB dither (~±0.5/255 sRGB):
      // amplitude follows the local ACES+sRGB slope in linear HDR so 8-bit horizon/cloud
      // row steps are broken without mean/hue drift or pureWhite blowout.
      float yutaiOutLuma = max( yutaiGraded.r, max( yutaiGraded.g, yutaiGraded.b ) );
      float yutaiDitherAmp = 0.0115 * pow( max( yutaiOutLuma, 0.08 ), 1.36 );
      float yutaiDither = yutaiTriDither( gl_FragCoord.xy ) * yutaiDitherAmp;
      gl_FragColor.rgb = clamp( yutaiGraded + vec3( yutaiDither ), 0.0, 1.0 );
    }
  }

  // Golden-hour multi-scale cirrus wisps + fair-weather cumulus (dusk uSkyCloudMode = 0 -> untouched).
  if ( uSkyCloudMode > 1.5 ) {
    vec3 yutaiGoldenDir = normalize( direction );
    vec3 yutaiGoldenSun = normalize( vSunDirection );
    vec4 yutaiGoldenCloud = yutaiSkyCloudSample( yutaiGoldenDir, yutaiGoldenSun, 2.0 );
    gl_FragColor.rgb = clamp( mix( gl_FragColor.rgb, yutaiGoldenCloud.rgb, yutaiGoldenCloud.a ), 0.0, uSkyHdrClampMax );
  }
`;

function patchSkyShaderHdrClamp(material: THREE.ShaderMaterial): void {
  const uniforms = material.uniforms as Record<string, THREE.IUniform>;
  if (!uniforms.uSkyHdrClampMin) uniforms.uSkyHdrClampMin = { value: 1.35 };
  if (!uniforms.uSkyHdrClampBroadMax) uniforms.uSkyHdrClampBroadMax = { value: 2.15 };
  if (!uniforms.uSkyHdrClampMax) uniforms.uSkyHdrClampMax = { value: 2.15 };
  if (!uniforms.uSkyHdrClampRate) uniforms.uSkyHdrClampRate = { value: 0.55 };
  if (!uniforms.uSkyHdrCoreStart) uniforms.uSkyHdrCoreStart = { value: 1e9 };
  if (!uniforms.uSkyHdrCoreFull) uniforms.uSkyHdrCoreFull = { value: 1e9 };
  if (!uniforms.uSkyHdrCoreTint) uniforms.uSkyHdrCoreTint = { value: new THREE.Color(1, 1, 1) };
  if (!uniforms.uSkyHdrCoreMix) uniforms.uSkyHdrCoreMix = { value: 0 };
  if (!uniforms.uAfternoonSkyGrade) uniforms.uAfternoonSkyGrade = { value: 0 };
  if (!uniforms.uSkyCloudMode) uniforms.uSkyCloudMode = { value: 0 };
  if (!uniforms.uSkyCloudTime) uniforms.uSkyCloudTime = { value: 0 };
  if (!uniforms.uSkyCloudLit) uniforms.uSkyCloudLit = { value: new THREE.Color(1, 1, 1) };
  if (!uniforms.uSkyCloudShade) uniforms.uSkyCloudShade = { value: new THREE.Color(1, 1, 1) };
  if (!uniforms.uSkyCloudAccent) uniforms.uSkyCloudAccent = { value: new THREE.Color(1, 1, 1) };

  let source = material.fragmentShader;
  if (!source.includes('uSkyHdrClampMin')) {
    if (source.includes('void main() {')) {
      source = source.replace('void main() {', `${SKY_HDR_CLAMP_UNIFORM_GLSL}\nvoid main() {`);
    } else {
      source = `${SKY_HDR_CLAMP_UNIFORM_GLSL}\n${source}`;
    }
  }
  const marker = 'gl_FragColor = vec4( texColor, 1.0 );';
  if (source.includes(marker)) {
    material.fragmentShader = source.replace(marker, `${marker}\n${SKY_HDR_CLAMP_GLSL}`);
  } else {
    const tonemap = '#include <tonemapping_fragment>';
    if (source.includes(tonemap)) {
      material.fragmentShader = source.replace(tonemap, `${SKY_HDR_CLAMP_GLSL}\n${tonemap}`);
    } else {
      material.fragmentShader = source;
    }
  }
  material.needsUpdate = true;
}

/** 应用指定时段的天空 Mie 染色、宽域软膝上限与太阳盘内核增强。 */
function applySkyGrade(material: THREE.ShaderMaterial, preset: TimeOfDayPreset): void {
  const grade = SKY_GRADES[preset];
  const uniforms = material.uniforms as Record<string, THREE.IUniform>;
  const mieUniform = uniforms['mieColor'];
  const mieValue = mieUniform?.value as THREE.Color | undefined;
  if (mieValue && typeof mieValue.setRGB === 'function') {
    mieValue.setRGB(grade.mieColor[0], grade.mieColor[1], grade.mieColor[2]);
  }
  setSkyUniform(uniforms, 'uSkyHdrClampMin', grade.clampMin);
  setSkyUniform(uniforms, 'uSkyHdrClampBroadMax', grade.clampBroadMax);
  setSkyUniform(uniforms, 'uSkyHdrClampMax', grade.clampMax);
  setSkyUniform(uniforms, 'uSkyHdrClampRate', grade.clampRate);
  setSkyUniform(uniforms, 'uSkyHdrCoreStart', grade.coreStart);
  setSkyUniform(uniforms, 'uSkyHdrCoreFull', grade.coreFull);
  setSkyUniform(uniforms, 'uSkyHdrCoreMix', grade.coreMix);
  const coreTintUniform = uniforms['uSkyHdrCoreTint'];
  const coreTintValue = coreTintUniform?.value as THREE.Color | undefined;
  if (coreTintValue && typeof coreTintValue.setRGB === 'function') {
    coreTintValue.setRGB(grade.coreTint[0], grade.coreTint[1], grade.coreTint[2]);
  } else {
    const coreTint = new THREE.Color(grade.coreTint[0], grade.coreTint[1], grade.coreTint[2]);
    setSkyUniform(uniforms, 'uSkyHdrCoreTint', coreTint);
  }
  // Afternoon-only sky deepen; shared cloud layer mode: 0 dusk (off), 1 afternoon, 2 golden
  const cfg = TIME_OF_DAY_PRESETS[preset];
  const cloudMode = preset === 'afternoon' ? 1 : preset === 'golden' ? 2 : 0;
  setSkyUniform(uniforms, 'uAfternoonSkyGrade', preset === 'afternoon' ? 1 : 0);
  setSkyUniform(uniforms, 'uSkyCloudMode', cloudMode);
  const applyCloudColor = (name: string, source: THREE.Color): void => {
    const uniform = uniforms[name];
    if (!uniform) return;
    const value = uniform.value as THREE.Color;
    if (value && typeof value.setRGB === 'function') {
      value.setRGB(source.r, source.g, source.b);
    } else {
      uniform.value = source;
    }
  };
  applyCloudColor('uSkyCloudLit', new THREE.Color(cfg.cloudLit));
  applyCloudColor('uSkyCloudShade', new THREE.Color(cfg.cloudShade));
  applyCloudColor('uSkyCloudAccent', new THREE.Color(SKY_CLOUD_ACCENTS[preset]));
}

function resolveAssetUrl(relativePath: string): string {
  const meta = import.meta as ImportMeta & { env?: { BASE_URL?: string } };
  const base = meta.env?.BASE_URL ?? '/';
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  return `${normalizedBase}${relativePath.replace(/^\/+/, '')}`;
}

/**
 * HDR 候选路径：任务约定的 `public/assets/pbr/kloofendal_43d_clear_puresky_1k.hdr`，
 * 以及当前 PBR 资产脚本落盘的 `public/assets/pbr/sky/kloofendal_43d_clear_puresky_1k.hdr`。
 * 依次尝试，全部失败则无缝保持 Sky 烘焙回退。
 */
function defaultHdrCandidates(): string[] {
  // 先尝试当前资产清单实际落盘路径（public/assets/pbr/sky/...），再退回任务约定的 pbr 根路径
  return [
    resolveAssetUrl('assets/pbr/sky/kloofendal_43d_clear_puresky_1k.hdr'),
    resolveAssetUrl('assets/pbr/kloofendal_43d_clear_puresky_1k.hdr'),
  ];
}

/* -------------------------------------------------------------------------- */
/*  晴空 IBL：Sky 烘焙回退                                                       */
/* -------------------------------------------------------------------------- */

/** 供各时段独立调节的 HDR 环境地面/天空能量配平参数（内部常量）。 */
interface EnvironmentGrade {
  /** 下半球暖大地反弹基色（sRGB）。 */
  groundColor: string;
  /** 暖大地反光增益。 */
  groundGain: number;
  /** 暖大地反光线性提亮倍率（午后 +2.5%；golden/dusk 严格 1.0）。 */
  groundBounceLift: number;
  /** 暖大地反光基础亮度（对应深地/阴影段）。 */
  groundBase: number;
  /** 随原 HDR 亮度变化的地面反光斜率（保留云隙/地平线明暗层次）。 */
  groundSlope: number;
  /** 地平线以上低仰角暖霭染权重（舒缓发灰青的低空天光）。 */
  horizonWarm: number;
  /** 上半球天空整体能量倍率（午后略低以加强地面投影对比；其他时段 1.0）。 */
  skyGain: number;
}

const ENVIRONMENT_GRADES: Readonly<Record<TimeOfDayPreset, EnvironmentGrade>> = Object.freeze({
  afternoon: Object.freeze({
    groundColor: '#a88050', // 午后晒暖石灰岩土色，温和托住背阴面与叶背
    groundGain: 1.18,
    groundBounceLift: AFTERNOON_GROUND_BOUNCE_LIFT,
    groundBase: 0.65,
    groundSlope: 1.15,
    horizonWarm: 0.6,
    // 收敛天空 IBL（0.88）避免洗白水平广场/屋顶，同时暖大地反弹托住背阴墙与叶背
    skyGain: 0.88,
  }),
  golden: Object.freeze({
    groundColor: '#b8703c', // 黄金时刻琥珀陶土反光
    groundGain: 1.15,
    groundBounceLift: 1.0,
    groundBase: 0.55,
    groundSlope: 1.1,
    horizonWarm: 0.6,
    skyGain: 1.0,
  }),
  dusk: Object.freeze({
    groundColor: '#4c3d33', // 蓝调时刻深暖板岩大地
    groundGain: 1.1,
    groundBounceLift: 1.0,
    groundBase: 0.65,
    groundSlope: 1.0,
    horizonWarm: 0.35,
    skyGain: 1.0,
  }),
});

function skyScatterForPreset(cfg: TimeOfDayConfig): SkyScatterParams {
  return {
    turbidity: cfg.skyTurbidity,
    rayleigh: cfg.skyRayleigh,
    mieCoefficient: cfg.skyMieCoefficient,
    mieDirectionalG: cfg.skyMieDirectionalG,
  };
}

/**
 * 把 Three.js Sky 着色器直接烘焙进 PMREMGenerator，作为零失败即时回退。
 * - 注入与主天空一致的软膝 HDR 钳制，去掉 Preetham 日盘千级 HDR 尖峰，
 *   避免回退 IBL 把日照重复计数并洗白墙面/叶背；
 * - 应用当前时段的 Mie 染色与钳制区间，保持与主天空一致的金色日晕/暮色；
 * - 下半球铺设暖大地反弹盘，向上半球保持清透天空，实现暖下冷上的天光配平。
 */
function bakeSkyEnvironment(
  renderer: THREE.WebGLRenderer,
  sunDirection: THREE.Vector3,
  preset: TimeOfDayPreset = 'afternoon',
  scatter: SkyScatterParams = SKY_UNIFORMS,
  groundColor: string = ENVIRONMENT_GRADES[preset].groundColor,
): THREE.WebGLRenderTarget {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();

  const envSky = new Sky();
  envSky.scale.setScalar(1000);
  applySkyUniforms(envSky, sunDirection, scatter);
  const envSkyMaterial = envSky.material as THREE.ShaderMaterial;
  patchSkyShaderHdrClamp(envSkyMaterial);
  applySkyGrade(envSkyMaterial, preset);
  setSkyUniform(envSkyMaterial.uniforms as Record<string, THREE.IUniform>, 'showSunDisc', 0);
  envScene.add(envSky);

  const groundGeometry = new THREE.CircleGeometry(100000, 24);
  const groundMaterial = new THREE.MeshBasicMaterial({
    color: new THREE.Color(groundColor).multiplyScalar(ENVIRONMENT_GRADES[preset].groundBounceLift),
    side: THREE.DoubleSide,
  });
  const ground = new THREE.Mesh(groundGeometry, groundMaterial);
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -2;
  envScene.add(ground);

  // 轻微预滤波，让 IBL 漫反射更柔和
  const target = pmrem.fromScene(envScene, 0.035, 0.5, 2500);

  const disposableSky = envSky as unknown as { dispose?: () => void };
  if (typeof disposableSky.dispose === 'function') disposableSky.dispose();
  else {
    envSky.geometry.dispose();
    envSkyMaterial.dispose();
  }
  groundGeometry.dispose();
  groundMaterial.dispose();
  pmrem.dispose();

  return target;
}

/* -------------------------------------------------------------------------- */
/*  HDR 天光配平（按当前时段重新配平上下半球能量并烘焙 PMREM）                   */
/* -------------------------------------------------------------------------- */

/** 已解析 HDR 等距柱状像素数据的 CPU 源副本，用于切换时段时零异步重烘焙。 */
interface HdrSource {
  width: number;
  height: number;
  data: Uint16Array | Float32Array;
  isHalfFloat: boolean;
}

/** HDR 天空软膝上限：去除原 HDR 约 75000 的日盘尖峰，同时保留自然高光动态范围。 */
const HDR_KNEE_MIN = 1.35;
const HDR_KNEE_MAX = 8.0;
const HDR_KNEE_RATE = 0.55;

/* -------------------------------------------------------------------------- */
/*  Fast half-float lookup / conversion for boot-time HDR environment grading  */
/* -------------------------------------------------------------------------- */

/** 65,536-entry half-float → float32 LUT (populated once via THREE.DataUtils.fromHalfFloat). */
const HALF_TO_FLOAT_LUT = new Float32Array(65536);
/** Float32 → half bit tables matching THREE.DataUtils.toHalfFloat (fox-toolkit truncation). */
const HALF_BASE_TABLE = new Uint32Array(512);
const HALF_SHIFT_TABLE = new Uint32Array(512);
const HALF_CONV_BUFFER = new ArrayBuffer(4);
const HALF_CONV_FLOAT = new Float32Array(HALF_CONV_BUFFER);
const HALF_CONV_UINT = new Uint32Array(HALF_CONV_BUFFER);
let halfFloatTablesReady = false;

function ensureHalfFloatTables(): void {
  if (halfFloatTablesReady) return;
  for (let i = 0; i < 256; i++) {
    const e = i - 127;
    if (e < -27) {
      HALF_BASE_TABLE[i] = 0x0000;
      HALF_BASE_TABLE[i | 0x100] = 0x8000;
      HALF_SHIFT_TABLE[i] = 24;
      HALF_SHIFT_TABLE[i | 0x100] = 24;
    } else if (e < -14) {
      HALF_BASE_TABLE[i] = 0x0400 >> (-e - 14);
      HALF_BASE_TABLE[i | 0x100] = (0x0400 >> (-e - 14)) | 0x8000;
      HALF_SHIFT_TABLE[i] = -e - 1;
      HALF_SHIFT_TABLE[i | 0x100] = -e - 1;
    } else if (e <= 15) {
      HALF_BASE_TABLE[i] = (e + 15) << 10;
      HALF_BASE_TABLE[i | 0x100] = ((e + 15) << 10) | 0x8000;
      HALF_SHIFT_TABLE[i] = 13;
      HALF_SHIFT_TABLE[i | 0x100] = 13;
    } else if (e < 128) {
      HALF_BASE_TABLE[i] = 0x7c00;
      HALF_BASE_TABLE[i | 0x100] = 0xfc00;
      HALF_SHIFT_TABLE[i] = 24;
      HALF_SHIFT_TABLE[i | 0x100] = 24;
    } else {
      HALF_BASE_TABLE[i] = 0x7c00;
      HALF_BASE_TABLE[i | 0x100] = 0xfc00;
      HALF_SHIFT_TABLE[i] = 13;
      HALF_SHIFT_TABLE[i | 0x100] = 13;
    }
  }
  for (let i = 0; i < 65536; i++) {
    HALF_TO_FLOAT_LUT[i] = THREE.DataUtils.fromHalfFloat(i);
  }
  halfFloatTablesReady = true;
}

/**
 * Capture the HDR pixel buffer for CPU re-grading. `ownBuffer = true` skips the
 * defensive `data.slice()` copy when the caller owns `texture` exclusively and
 * disposes it immediately afterwards (`loadHdrCandidate`), avoiding a redundant
 * 4.2 MB typed-array allocation + copy on the startup path. `gradeHdrEnvironment`
 * always writes into a fresh output array, so the retained source buffer is
 * never mutated in place.
 */
function captureHdrSource(texture: THREE.Texture, ownBuffer = false): HdrSource | null {
  const image = texture.image as { data?: unknown; width?: unknown; height?: unknown } | null | undefined;
  if (!image || !image.data) return null;
  const width = Math.floor(Number(image.width));
  const height = Math.floor(Number(image.height));
  const data = image.data as Uint16Array | Float32Array;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  if (!(data instanceof Uint16Array) && !(data instanceof Float32Array)) return null;
  if (data.length < width * height * 4) return null;
  return {
    width,
    height,
    data: ownBuffer ? data : data.slice(),
    isHalfFloat: data instanceof Uint16Array,
  };
}

/**
 * 对等距柱状 HDR 做时段化配平（输入源副本 → 新像素数组）：
 * 1. 软膝压缩（1.35 → 8.0）：消除 kloofendal 纯天 HDR 的日盘双计与墙面过曝；
 * 2. 按 `skyGain` 压低上半球天空能量（午后 0.88）：强化地面投影对比；
 * 3. 地平线以上低仰角轻微暖染：去除冷灰青低空带来的叶背粉灰感；
 * 4. 下半球按原亮度梯度替换为时段化暖大地反射（午后赭土 / 黄金琥珀 / 入夜暖板岩），
 *    让叶背、檐底与建筑背阴面获得温润暖漫反射，而非冷灰蓝地面洗白。
 */
function gradeHdrEnvironment(
  source: HdrSource,
  preset: TimeOfDayPreset,
): Uint16Array | Float32Array {
  const { width, height, data, isHalfFloat } = source;
  const grade = ENVIRONMENT_GRADES[preset];
  const ground = new THREE.Color(grade.groundColor);
  const groundBounceLift = grade.groundBounceLift;
  const gR = ground.r * grade.groundGain * groundBounceLift;
  const gG = ground.g * grade.groundGain * groundBounceLift;
  const gB = ground.b * grade.groundGain * groundBounceLift;

  const kneeMin = HDR_KNEE_MIN;
  const kneeSpan = HDR_KNEE_MAX - HDR_KNEE_MIN;
  const kneeRate = HDR_KNEE_RATE;
  const skyGain = grade.skyGain;
  const useSkyGain = skyGain !== 1;
  const groundBase = grade.groundBase;
  const groundSlope = grade.groundSlope;
  const groundBand = 0.35;
  const warmBand = 0.3;
  const rowStride = width << 2;

  if (isHalfFloat) {
    ensureHalfFloatTables();
    const src = data as Uint16Array;
    const dst = new Uint16Array(src);
    const lut = HALF_TO_FLOAT_LUT;
    const base = HALF_BASE_TABLE;
    const shift = HALF_SHIFT_TABLE;
    const convFloat = HALF_CONV_FLOAT;
    const convUint = HALF_CONV_UINT;
    // Inline bit-level float32 → half-float matching THREE.DataUtils.toHalfFloat.
    // After the soft knee all channels are bounded well inside ±65504, so the
    // DataUtils range clamp is a no-op here; keeping it out of the pixel loop saves
    // ~0.7 ms per 1K bake and stays byte-identical for every finite HDR texel.
    for (let y = 0; y < height; y++) {
      const elevation = Math.cos(((y + 0.5) / height) * Math.PI);
      let groundMix = 0;
      if (elevation < 0) {
        const t = Math.min(1, -elevation / groundBand);
        groundMix = t * t * (3 - 2 * t);
      }
      let warmW = 0;
      if (elevation > 0 && elevation < warmBand) {
        const t = 1 - elevation / warmBand;
        warmW = grade.horizonWarm * t * t;
      }
      const rowNeedsGround = groundMix > 0;
      const rowNeedsWarm = warmW > 0;
      const warmR = 1 + warmW * 0.1;
      const warmG = 1 + warmW * 0.015;
      const warmB = 1 - warmW * 0.14;
      const rowOffset = y * rowStride;
      const rowEnd = rowOffset + rowStride;

      if (!rowNeedsGround && !rowNeedsWarm && useSkyGain) {
        // Afternoon open-sky rows: knee + skyGain, every pixel changes -> fused loop.
        for (let o = rowOffset; o < rowEnd; o += 4) {
          let r = lut[src[o]!]!;
          let g = lut[src[o + 1]!]!;
          let b = lut[src[o + 2]!]!;
          const maxChannel = r > g ? (r > b ? r : b) : g > b ? g : b;
          if (maxChannel > kneeMin) {
            const compressed =
              kneeMin + kneeSpan * (1 - Math.exp(-(maxChannel - kneeMin) * kneeRate));
            const gain = compressed / maxChannel;
            r *= gain;
            g *= gain;
            b *= gain;
          }
          r *= skyGain;
          g *= skyGain;
          b *= skyGain;
          convFloat[0] = r;
          let f = convUint[0]!;
          let e = (f >>> 23) & 0x1ff;
          dst[o] = base[e]! + ((f & 0x007fffff) >>> shift[e]!);
          convFloat[0] = g;
          f = convUint[0]!;
          e = (f >>> 23) & 0x1ff;
          dst[o + 1] = base[e]! + ((f & 0x007fffff) >>> shift[e]!);
          convFloat[0] = b;
          f = convUint[0]!;
          e = (f >>> 23) & 0x1ff;
          dst[o + 2] = base[e]! + ((f & 0x007fffff) >>> shift[e]!);
        }
        continue;
      }

      if (rowNeedsGround && useSkyGain && !rowNeedsWarm) {
        // Afternoon ground rows (elevation < 0 never overlaps the warm horizon band).
        for (let o = rowOffset; o < rowEnd; o += 4) {
          let r = lut[src[o]!]!;
          let g = lut[src[o + 1]!]!;
          let b = lut[src[o + 2]!]!;
          const maxChannel = r > g ? (r > b ? r : b) : g > b ? g : b;
          if (maxChannel > kneeMin) {
            const compressed =
              kneeMin + kneeSpan * (1 - Math.exp(-(maxChannel - kneeMin) * kneeRate));
            const gain = compressed / maxChannel;
            r *= gain;
            g *= gain;
            b *= gain;
          }
          r *= skyGain;
          g *= skyGain;
          b *= skyGain;
          const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const factor = groundBase + groundSlope * (luma < 0.55 ? luma : 0.55);
          r += (gR * factor - r) * groundMix;
          g += (gG * factor - g) * groundMix;
          b += (gB * factor - b) * groundMix;
          convFloat[0] = r;
          let f = convUint[0]!;
          let e = (f >>> 23) & 0x1ff;
          dst[o] = base[e]! + ((f & 0x007fffff) >>> shift[e]!);
          convFloat[0] = g;
          f = convUint[0]!;
          e = (f >>> 23) & 0x1ff;
          dst[o + 1] = base[e]! + ((f & 0x007fffff) >>> shift[e]!);
          convFloat[0] = b;
          f = convUint[0]!;
          e = (f >>> 23) & 0x1ff;
          dst[o + 2] = base[e]! + ((f & 0x007fffff) >>> shift[e]!);
        }
        continue;
      }

      for (let o = rowOffset; o < rowEnd; o += 4) {
        let r = lut[src[o]!]!;
        let g = lut[src[o + 1]!]!;
        let b = lut[src[o + 2]!]!;
        let changed = rowNeedsGround || rowNeedsWarm;

        const maxChannel = r > g ? (r > b ? r : b) : g > b ? g : b;
        if (maxChannel > kneeMin) {
          const compressed =
            kneeMin + kneeSpan * (1 - Math.exp(-(maxChannel - kneeMin) * kneeRate));
          const gain = compressed / maxChannel;
          r *= gain;
          g *= gain;
          b *= gain;
          changed = true;
        }

        if (useSkyGain) {
          r *= skyGain;
          g *= skyGain;
          b *= skyGain;
          changed = true;
        }

        if (rowNeedsWarm) {
          r *= warmR;
          g *= warmG;
          b *= warmB;
        }

        if (rowNeedsGround) {
          const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const factor = groundBase + groundSlope * (luma < 0.55 ? luma : 0.55);
          r += (gR * factor - r) * groundMix;
          g += (gG * factor - g) * groundMix;
          b += (gB * factor - b) * groundMix;
        }

        if (changed) {
          convFloat[0] = r;
          let f = convUint[0]!;
          let e = (f >>> 23) & 0x1ff;
          dst[o] = base[e]! + ((f & 0x007fffff) >>> shift[e]!);
          convFloat[0] = g;
          f = convUint[0]!;
          e = (f >>> 23) & 0x1ff;
          dst[o + 1] = base[e]! + ((f & 0x007fffff) >>> shift[e]!);
          convFloat[0] = b;
          f = convUint[0]!;
          e = (f >>> 23) & 0x1ff;
          dst[o + 2] = base[e]! + ((f & 0x007fffff) >>> shift[e]!);
        }
      }
    }
    return dst;
  }

  const src = data as Float32Array;
  const dst = new Float32Array(src);
  for (let y = 0; y < height; y++) {
    const elevation = Math.cos(((y + 0.5) / height) * Math.PI);
    let groundMix = 0;
    if (elevation < 0) {
      const t = Math.min(1, -elevation / groundBand);
      groundMix = t * t * (3 - 2 * t);
    }
    let warmW = 0;
    if (elevation > 0 && elevation < warmBand) {
      const t = 1 - elevation / warmBand;
      warmW = grade.horizonWarm * t * t;
    }
    const rowNeedsGround = groundMix > 0;
    const rowNeedsWarm = warmW > 0;
    const warmR = 1 + warmW * 0.1;
    const warmG = 1 + warmW * 0.015;
    const warmB = 1 - warmW * 0.14;
    const rowOffset = y * rowStride;
    const rowEnd = rowOffset + rowStride;
    for (let o = rowOffset; o < rowEnd; o += 4) {
      let r = src[o]!;
      let g = src[o + 1]!;
      let b = src[o + 2]!;
      let changed = rowNeedsGround || rowNeedsWarm;

      const maxChannel = r > g ? (r > b ? r : b) : g > b ? g : b;
      if (maxChannel > kneeMin) {
        const compressed =
          kneeMin + kneeSpan * (1 - Math.exp(-(maxChannel - kneeMin) * kneeRate));
        const gain = compressed / maxChannel;
        r *= gain;
        g *= gain;
        b *= gain;
        changed = true;
      }

      if (useSkyGain) {
        r *= skyGain;
        g *= skyGain;
        b *= skyGain;
        changed = true;
      }

      if (rowNeedsWarm) {
        r *= warmR;
        g *= warmG;
        b *= warmB;
      }

      if (rowNeedsGround) {
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const factor = groundBase + groundSlope * (luma < 0.55 ? luma : 0.55);
        r += (gR * factor - r) * groundMix;
        g += (gG * factor - g) * groundMix;
        b += (gB * factor - b) * groundMix;
      }

      if (changed) {
        dst[o] = r;
        dst[o + 1] = g;
        dst[o + 2] = b;
      }
    }
  }
  return dst;
}

function bakeHdrEnvironment(
  renderer: THREE.WebGLRenderer,
  source: HdrSource,
  preset: TimeOfDayPreset,
): THREE.WebGLRenderTarget {
  const graded = gradeHdrEnvironment(source, preset);
  const texture = new THREE.DataTexture(
    graded,
    source.width,
    source.height,
    THREE.RGBAFormat,
    source.isHalfFloat ? THREE.HalfFloatType : THREE.FloatType,
  );
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.flipY = true;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;

  const pmrem = new THREE.PMREMGenerator(renderer);
  let target: THREE.WebGLRenderTarget | null = null;
  try {
    pmrem.compileEquirectangularShader();
    target = pmrem.fromEquirectangular(texture);
  } finally {
    pmrem.dispose();
    texture.dispose();
  }
  if (!target) {
    throw new Error('PMREMGenerator failed to bake HDR environment');
  }
  return target;
}

/* -------------------------------------------------------------------------- */
/*  分层程序化云穹（单 Draw Call）：高层丝缕卷云 + 中低层松软积云                */
/* -------------------------------------------------------------------------- */

const CLOUD_VERTEX_SHADER = /* glsl */ `
varying vec3 vDir;

void main() {
  vec4 worldPos = modelMatrix * vec4(position, 1.0);
  vDir = worldPos.xyz - cameraPosition;
  vec4 mvPosition = viewMatrix * worldPos;
  gl_Position = projectionMatrix * mvPosition;
  // 强制压到远平面：云层永远浮在远景之上、天际线之后
  gl_Position.z = gl_Position.w;
}
`;

const CLOUD_FRAGMENT_SHADER = /* glsl */ `
uniform float uTime;
uniform vec2 uWind;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uCloudLit;
uniform vec3 uCloudShade;
uniform float uOpacity;

varying vec3 vDir;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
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

float fbm2(vec2 p) {
  float v = 0.62 * vnoise(p);
  p = mat2(0.8, -0.6, 0.6, 0.8) * p * 2.03 + vec2(11.3, 5.7);
  v += 0.38 * vnoise(p);
  return v;
}

float fbm4(vec2 p) {
  float v = 0.0;
  float amp = 0.54;
  mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    v += amp * vnoise(p);
    p = rot * p * 2.02 + vec2(13.7, 7.3);
    amp *= 0.5;
  }
  return v / 1.0;
}

void main() {
  vec3 dir = normalize(vDir);
  float elev = dir.y;
  if (elev < 0.01) discard;

  // 透视压向地平线的天空平面投影 + 随时间缓慢飘移
  float invH = 1.0 / (elev + 0.14);
  vec2 skyUv = dir.xz * invH * 1.15;
  vec2 drift = uWind * uTime;

  // 大尺度域弯曲：打破平移重复感，让云带更自然
  vec2 warp = vec2(
    fbm2(skyUv * 0.42 + vec2(1.7, 4.3)),
    fbm2(skyUv * 0.46 + vec2(8.1, 2.6))
  ) - 0.5;
  vec2 uv = skyUv + warp * 0.85;

  // ---- 高层卷云：丝缕状、沿风向拉伸的高空薄云 ----
  mat2 cirRot = mat2(0.92, -0.38, 0.38, 0.92);
  vec2 uvCir = (cirRot * uv) * vec2(0.48, 1.42) + drift * vec2(0.34, 0.12);
  float cirBase = fbm4(uvCir * 1.05 + vec2(2.4, 6.1));
  float cirStreak = fbm2(uvCir * vec2(1.7, 5.2) + vec2(5.3, 1.9));
  float cirrus = smoothstep(0.50, 0.80, cirBase * 0.68 + cirStreak * 0.40);
  cirrus *= smoothstep(0.42, 0.70, fbm2(uvCir * vec2(0.55, 0.25) + vec2(9.2, 3.4)));
  cirrus *= 0.55;

  // ---- 中低层积云：松软团块，靠近地平线成带状 ----
  vec2 uvCum = uv * 1.45 + drift * vec2(0.16, 0.05) + 3.7;
  float cumBase = fbm4(uvCum);
  float cumBillow = fbm2(uvCum * 3.1 + vec2(1.3, 7.9));
  float cumField = cumBase * 0.74 + cumBillow * 0.26;
  float cumulus = smoothstep(0.55, 0.80, cumField);
  float cumCore = smoothstep(0.62, 0.86, cumField);
  cumulus *= 0.85;

  // 地平线附近淡入、天顶不过分堆积
  float horizonFade = smoothstep(0.01, 0.12, elev);
  float zenithFade = 1.0 - 0.5 * smoothstep(0.5, 0.95, elev);

  float density = clamp(cirrus + cumulus, 0.0, 1.0);
  float alpha = density * horizonFade * zenithFade * uOpacity;
  if (alpha < 0.002) discard;

  // 光照：云底偏冷阴影、云顶受光面偏亮；低角度太阳把云边染成金橙/暮紫
  vec3 sunDir = normalize(uSunDir);
  float sunDot = max(dot(dir, sunDir), 0.0);
  float sunGlow = pow(sunDot, 3.0);
  float sunRim = pow(sunDot, 8.0);

  float lightMix = clamp(0.42 + 0.45 * cumCore + 0.22 * cirrus - 0.18 * warp.x, 0.0, 1.0);
  vec3 cloudColor = mix(uCloudShade, uCloudLit, lightMix);
  cloudColor = mix(cloudColor, uSunColor * 1.08, sunGlow * 0.55 + sunRim * 0.35);
  // 地平线暖霭压边
  cloudColor = mix(cloudColor, mix(uSunColor, uCloudLit, 0.4), smoothstep(0.16, 0.015, elev) * 0.3);

  gl_FragColor = vec4(cloudColor, alpha);

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/* -------------------------------------------------------------------------- */
/*  主入口                                                                      */
/* -------------------------------------------------------------------------- */

export function createSkyAndLighting(options: SkyAndLightingOptions): SkyAndLighting {
  const { renderer, scene } = options;
  const enableShadows = options.enableShadows !== false;
  const sunDirection = (options.sunDirection ? options.sunDirection.clone() : SUN_DIRECTION.clone()).normalize();
  const afternoon = TIME_OF_DAY_PRESETS.afternoon;

  // 午后 4 点 ACES 影调 + 柔和阴影贴图
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const baseExposure = options.exposure ?? ATMOSPHERE.exposure;
  renderer.toneMappingExposure = baseExposure;
  renderer.shadowMap.enabled = enableShadows;
  // PCFSoftShadowMap 在 r186+ 已移除；新版本用 PCFShadowMap + shadow.radius 获得柔和边缘
  renderer.shadowMap.type = THREE_REVISION >= 186 ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;

  /* ----------------------------- 天空盒 ----------------------------- */
  const sky = new Sky();
  sky.name = 'sky';
  sky.scale.setScalar(450000);
  applySkyUniforms(sky, sunDirection);
  const skyMaterial = sky.material as THREE.ShaderMaterial;
  patchSkyShaderHdrClamp(skyMaterial);
  skyMaterial.depthWrite = false;
  sky.renderOrder = -100;
  scene.add(sky);

  /* ----------------------------- 云层穹顶 --------------------------- */
  // 午后与黄昏积云统一由主 Sky 着色器绘制（uSkyCloudMode 1/2；cloudOpacityScale=0 关闭此穹顶，
  // 确保 dir.y<=0.045 云 alpha 严格 0，且单层云场少 1 个 draw call）；dusk 仅保留独立 CloudDome（Shot 21 干净无伪影）。
  const enableClouds = options.enableClouds !== false;
  const baseCloudOpacity = options.cloudOpacity ?? 0.38;
  let cloudDome: THREE.Mesh | null = null;
  let cloudGeometry: THREE.SphereGeometry | null = null;
  let cloudMaterial: THREE.ShaderMaterial | null = null;
  let cloudTimeUniform: THREE.IUniform<number> | null = null;

  if (enableClouds) {
    cloudGeometry = new THREE.SphereGeometry(2600, 32, 16);
    cloudTimeUniform = { value: 0 };
    cloudMaterial = new THREE.ShaderMaterial({
      name: 'CloudDomeShader',
      uniforms: {
        uTime: cloudTimeUniform,
        uWind: { value: new THREE.Vector2(0.006, 0.0025) },
        uSunDir: { value: sunDirection.clone() },
        uSunColor: { value: new THREE.Color(SUN_COLOR) },
        uCloudLit: { value: new THREE.Color(afternoon.cloudLit) },
        uCloudShade: { value: new THREE.Color(afternoon.cloudShade) },
        uOpacity: { value: baseCloudOpacity },
      },
      vertexShader: CLOUD_VERTEX_SHADER,
      fragmentShader: CLOUD_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.BackSide,
      fog: false,
    });
    cloudDome = new THREE.Mesh(cloudGeometry, cloudMaterial);
    cloudDome.name = 'cloud-dome';
    cloudDome.frustumCulled = false;
    cloudDome.renderOrder = -90;
    cloudDome.matrixAutoUpdate = true;
    scene.add(cloudDome);
  }

  /* ----------------------------- 方向光 + 防抖阴影 ------------------ */
  const mapSize = Math.max(256, Math.floor(options.shadowMapSize ?? 2048));
  const extent = Math.max(16, options.shadowExtent ?? 90);
  const shadowDistance = Math.max(20, options.shadowDistance ?? 260);
  const shadowTexelSize = extent / mapSize;

  const baseSunIntensity = options.sunIntensity ?? 3.1;
  const sunLight = new THREE.DirectionalLight(new THREE.Color(SUN_COLOR), baseSunIntensity);
  sunLight.name = 'sun-light';
  sunLight.castShadow = enableShadows;

  const shadow = sunLight.shadow;
  const shadowCamera = shadow.camera as THREE.OrthographicCamera;
  shadow.mapSize.set(mapSize, mapSize);
  shadowCamera.left = -extent / 2;
  shadowCamera.right = extent / 2;
  shadowCamera.top = extent / 2;
  shadowCamera.bottom = -extent / 2;
  shadowCamera.near = 1;
  // 收紧远裁剪深度（shadowDistance + 140 = 400 m）：提升 24-bit 深度精度，避免薄车架/辐条投影丢失
  shadowCamera.far = shadowDistance + 140;
  shadowCamera.updateProjectionMatrix();
  // 90 m / 2048 纹素（≈4.39 cm/texel）；Wave 11 收紧阴影接触精度：
  // bias -0.00012（抑制痤疮）+ normalBias ≈0.75 cm（旧 1.14 cm，减少灯杆/桥墩根部偏移）
  // + radius 0.70 texel（旧 0.90，收窄 PCF 半影）→ 细杆投影更锐利、贴地且无 Peter-Panning。
  shadow.bias = -0.00012;
  shadow.normalBias = Math.max(0.006, shadowTexelSize * 0.17);
  shadow.radius = 0.7;

  scene.add(sunLight);
  scene.add(sunLight.target);

  // 光空间基（随太阳方向更新），用于把世界坐标投影到阴影相机局部 XY 后按纹素量化
  const shadowBasis = new THREE.Quaternion();
  const shadowBasisInv = new THREE.Quaternion();
  const lookMatrix = new THREE.Matrix4();
  const shadowUp = new THREE.Vector3(0, 1, 0);
  const shadowOrigin = new THREE.Vector3(0, 0, 0);
  const shadowLook = new THREE.Vector3();
  const refreshShadowBasis = (): void => {
    shadowLook.copy(sunDirection).negate();
    lookMatrix.lookAt(shadowOrigin, shadowLook, shadowUp);
    shadowBasis.setFromRotationMatrix(lookMatrix);
    shadowBasisInv.copy(shadowBasis).invert();
  };
  refreshShadowBasis();

  const localFocus = new THREE.Vector3();
  const snappedFocus = new THREE.Vector3();
  const lastFocus = new THREE.Vector3();

  /**
   * 防抖动跟随式阴影相机（Texel Snapping）：
   * 把焦点变换到光空间，XY 量化到整数阴影纹素，再变回世界坐标。
   * 阴影相机每帧只平移整数个纹素 → 阴影贴图采样网格在帧间保持不变，
   * 彻底消除骑行移动时的阴影边缘锯齿闪烁（shadow swimming / shimmering）。
   */
  function snapShadowTo(focusPosition: THREE.Vector3): void {
    lastFocus.copy(focusPosition);
    localFocus.copy(focusPosition).applyQuaternion(shadowBasisInv);
    localFocus.x = Math.round(localFocus.x / shadowTexelSize) * shadowTexelSize;
    localFocus.y = Math.round(localFocus.y / shadowTexelSize) * shadowTexelSize;
    snappedFocus.copy(localFocus).applyQuaternion(shadowBasis);

    sunLight.position.copy(snappedFocus).addScaledVector(sunDirection, shadowDistance);
    sunLight.target.position.copy(snappedFocus);
    sunLight.target.updateMatrixWorld();
    sunLight.updateMatrixWorld();
  }

  /* ----------------------------- 半球光 ----------------------------- */
  const baseHemiIntensity = options.hemisphereIntensity ?? 0.62;
  const hemisphereLight = new THREE.HemisphereLight(
    new THREE.Color(ATMOSPHERE.hemiSkyColor),
    new THREE.Color(ATMOSPHERE.hemiGroundColor),
    baseHemiIntensity,
  );
  hemisphereLight.name = 'hemisphere-light';
  scene.add(hemisphereLight);

  /* ----------------------------- 晴空 IBL --------------------------- */
  const baseEnvironmentIntensity = options.environmentIntensity ?? 0.95;
  const activeFogUniforms = options.fogUniforms ?? getDefaultFogUniforms();
  const initialPreset: TimeOfDayPreset = options.initialTimeOfDay ?? 'afternoon';
  const initialCfg = TIME_OF_DAY_PRESETS[initialPreset];
  const initialEnvSunDirection = options.sunDirection
    ? options.sunDirection.clone().normalize()
    : computeSunDirection(initialCfg.sunAzimuthDeg, initialCfg.sunElevationDeg);
  const hdrCandidates: string[] =
    options.hdrUrl === undefined
      ? defaultHdrCandidates()
      : options.hdrUrl === null || options.hdrUrl.trim().length === 0
        ? []
        : [options.hdrUrl];

  let disposed = false;
  let settled = false;
  let currentPreset: TimeOfDayPreset = initialPreset;
  let environmentSource: EnvironmentSource = 'sky-bake';
  let hdrSource: HdrSource | null = null;
  let bakedEnvironmentPreset: TimeOfDayPreset | null = null;
  let activeEnvTarget: THREE.WebGLRenderTarget | null = null;
  let placeholderEnvironment: THREE.DataTexture | null = null;
  const envTargetCache = new Map<TimeOfDayPreset, THREE.WebGLRenderTarget>();

  /** Lightweight 1×1 placeholder used while HDR candidates load (avoids throwaway GPU PMREM bake). */
  function createPlaceholderEnvironmentTexture(): THREE.DataTexture {
    const texture = new THREE.DataTexture(
      new Uint8Array([128, 128, 128, 255]),
      1,
      1,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    texture.mapping = THREE.EquirectangularReflectionMapping;
    texture.colorSpace = THREE.LinearSRGBColorSpace;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    return texture;
  }

  /** Cache a baked PMREM target by preset (disposes any superseded target for that preset). */
  function cacheEnvironmentTarget(
    preset: TimeOfDayPreset,
    target: THREE.WebGLRenderTarget,
  ): void {
    const previous = envTargetCache.get(preset);
    if (previous && previous !== target) previous.dispose();
    envTargetCache.set(preset, target);
  }

  /** Swap to an already-baked target without disposing cached presets (0 ms cached TOD switch). */
  function swapEnvironmentTarget(target: THREE.WebGLRenderTarget, preset: TimeOfDayPreset): void {
    activeEnvTarget = target;
    bakedEnvironmentPreset = preset;
    scene.environment = target.texture;
    scene.environmentIntensity =
      baseEnvironmentIntensity * TIME_OF_DAY_PRESETS[preset].environmentIntensityScale;
  }

  /** Lazily bake (or reuse cached) environment for a preset. */
  function activateEnvironmentForPreset(preset: TimeOfDayPreset): void {
    const cached = envTargetCache.get(preset);
    if (cached) {
      swapEnvironmentTarget(cached, preset);
      return;
    }
    if (environmentSource === 'hdr' && rebakeHdrEnvironment(preset)) return;
    rebakeFallbackEnvironment(preset);
  }

  /** Sky-bake fallback for a preset (cached for instant future swaps). */
  function rebakeFallbackEnvironment(preset: TimeOfDayPreset): void {
    const cfg = TIME_OF_DAY_PRESETS[preset];
    const target = bakeSkyEnvironment(
      renderer,
      sunDirection,
      preset,
      skyScatterForPreset(cfg),
      ENVIRONMENT_GRADES[preset].groundColor,
    );
    cacheEnvironmentTarget(preset, target);
    swapEnvironmentTarget(target, preset);
  }

  /** 按时段配平并烘焙 HDR IBL（缓存到 envTargetCache）；失败返回 false。 */
  function rebakeHdrEnvironment(preset: TimeOfDayPreset): boolean {
    if (!hdrSource) return false;
    try {
      const target = bakeHdrEnvironment(renderer, hdrSource, preset);
      cacheEnvironmentTarget(preset, target);
      swapEnvironmentTarget(target, preset);
      return true;
    } catch {
      return false;
    }
  }

  if (hdrCandidates.length === 0) {
    // No HDR source configured: bake the initial active preset once synchronously and cache it.
    const initialTarget = bakeSkyEnvironment(
      renderer,
      initialEnvSunDirection,
      initialPreset,
      skyScatterForPreset(initialCfg),
      ENVIRONMENT_GRADES[initialPreset].groundColor,
    );
    cacheEnvironmentTarget(initialPreset, initialTarget);
    swapEnvironmentTarget(initialTarget, initialPreset);
  } else {
    // HDR candidates exist: defer PMREM work until the HDR resolves (or all candidates fail).
    placeholderEnvironment = createPlaceholderEnvironmentTexture();
    scene.environment = placeholderEnvironment;
    scene.environmentIntensity =
      baseEnvironmentIntensity * initialCfg.environmentIntensityScale;
  }

  let resolveReady!: (source: EnvironmentSource) => void;
  const ready = new Promise<EnvironmentSource>((resolve) => {
    resolveReady = resolve;
  });
  const finishEnvironment = (source: EnvironmentSource): void => {
    if (settled) return;
    settled = true;
    environmentSource = source;
    if (source === 'sky-bake' && bakedEnvironmentPreset !== currentPreset) {
      const cached = envTargetCache.get(currentPreset);
      if (cached) swapEnvironmentTarget(cached, currentPreset);
      else rebakeFallbackEnvironment(currentPreset);
    }
    resolveReady(source);
    options.onEnvironmentReady?.(source);
  };

  const loadHdrCandidate = (index: number): void => {
    const url = hdrCandidates[index];
    if (disposed || url === undefined) {
      // 所有候选均未就绪 / 不存在：保持 Sky 烘焙回退，零失败
      if (!disposed) finishEnvironment('sky-bake');
      return;
    }
    // r188 起 RGBELoader 更名为 HDRLoader（同一 RGBE .hdr 解析器）；旧版本回退 RGBELoader
    const HdrLoaderCtor: typeof HDRLoader = THREE_REVISION >= 188 ? HDRLoader : RGBELoader;
    const loader = new HdrLoaderCtor();
    loader.load(
      url,
      (hdrTexture) => {
        if (disposed) {
          hdrTexture.dispose();
          return;
        }
        hdrTexture.mapping = THREE.EquirectangularReflectionMapping;
        // `hdrTexture` is loader-owned and disposed right below (never uploaded
        // or exposed), so take its pixel buffer zero-copy.
        const source = captureHdrSource(hdrTexture, true);
        let target: THREE.WebGLRenderTarget | null = null;
        try {
          target = source ? bakeHdrEnvironment(renderer, source, currentPreset) : null;
        } catch {
          target = null;
        }
        hdrTexture.dispose();

        if (!source || !target) {
          loadHdrCandidate(index + 1);
          return;
        }
        if (disposed) {
          target.dispose();
          return;
        }
        hdrSource = source;
        cacheEnvironmentTarget(currentPreset, target);
        swapEnvironmentTarget(target, currentPreset);
        finishEnvironment('hdr');
      },
      undefined,
      () => {
        // 该候选路径不存在：继续尝试下一个候选，全部失败则保持回退
        if (!disposed) loadHdrCandidate(index + 1);
      },
    );
  };

  if (hdrCandidates.length > 0) {
    loadHdrCandidate(0);
  } else {
    finishEnvironment('sky-bake');
  }

  /* ----------------------------- 时段预设切换 ----------------------- */
  function applyTimeOfDay(preset: TimeOfDayPreset): void {
    const cfg = TIME_OF_DAY_PRESETS[preset];
    if (!cfg) return;
    currentPreset = preset;

    // 原地改写 sunDirection，保证天空盒 / 水面 / 高度雾共享的引用同步更新
    computeSunDirection(cfg.sunAzimuthDeg, cfg.sunElevationDeg, sunDirection);

    sunLight.color.set(cfg.sunColor);
    sunLight.intensity = baseSunIntensity * cfg.sunIntensityScale;
    refreshShadowBasis();
    snapShadowTo(lastFocus);

    hemisphereLight.color.set(cfg.hemiSkyColor);
    hemisphereLight.groundColor
      .set(cfg.hemiGroundColor)
      .multiplyScalar(cfg.hemisphereGroundBounceLift);
    hemisphereLight.intensity = baseHemiIntensity * cfg.hemisphereIntensityScale;

    renderer.toneMappingExposure = baseExposure * cfg.exposureScale;
    scene.environmentIntensity = baseEnvironmentIntensity * cfg.environmentIntensityScale;

    applySkyUniforms(sky, sunDirection, {
      turbidity: cfg.skyTurbidity,
      rayleigh: cfg.skyRayleigh,
      mieCoefficient: cfg.skyMieCoefficient,
      mieDirectionalG: cfg.skyMieDirectionalG,
    });
    // 应用当前时段的 Mie 染色（golden 金橙日晕）与 HDR 软膝钳制区间
    applySkyGrade(skyMaterial, preset);

    if (cloudMaterial) {
      const cloudUniforms = cloudMaterial.uniforms;
      (cloudUniforms.uSunDir.value as THREE.Vector3).copy(sunDirection);
      (cloudUniforms.uSunColor.value as THREE.Color).set(cfg.sunColor);
      (cloudUniforms.uCloudLit.value as THREE.Color).set(cfg.cloudLit);
      (cloudUniforms.uCloudShade.value as THREE.Color).set(cfg.cloudShade);
      const effectiveCloudOpacity = Math.min(0.85, baseCloudOpacity * cfg.cloudOpacityScale);
      cloudUniforms.uOpacity.value = effectiveCloudOpacity;
      // 午后/黄昏 Sky 内嵌云层接管时彻底隐藏 CloudDome：真正省 1 个 draw call（dusk 仍启用）。
      if (cloudDome) cloudDome.visible = effectiveCloudOpacity > 0.0001;
    }

    if (scene.fog instanceof THREE.Fog) {
      scene.fog.color.set(cfg.fogColor);
      scene.fog.near = cfg.fogNear;
      scene.fog.far = cfg.fogFar;
    }

    updateFogUniforms(activeFogUniforms, {
      sunDirection,
      sunColor: cfg.fogSunColor,
      backColor: cfg.fogBackColor,
    });

    // PMREM IBL 按需切换：命中 envTargetCache 时 0 ms 换绑；首次访问才烘焙并缓存。
    if (settled && bakedEnvironmentPreset !== preset) {
      activateEnvironmentForPreset(preset);
    }
  }

  function getFogColors(): FogColorSnapshot {
    const cfg = TIME_OF_DAY_PRESETS[currentPreset];
    return {
      preset: currentPreset,
      fogColor: new THREE.Color(cfg.fogColor),
      fogNear: cfg.fogNear,
      fogFar: cfg.fogFar,
      sunColor: new THREE.Color(cfg.sunColor),
      horizonColor: new THREE.Color(cfg.horizonColor),
      zenithColor: new THREE.Color(cfg.zenithColor),
      hemiSkyColor: new THREE.Color(cfg.hemiSkyColor),
      hemiGroundColor: new THREE.Color(cfg.hemiGroundColor).multiplyScalar(
        cfg.hemisphereGroundBounceLift,
      ),
    };
  }

  // Always apply the initial preset so startup afternoon matches setTimeOfDay('afternoon') exactly
  applyTimeOfDay(options.initialTimeOfDay ?? 'afternoon');

  /* ----------------------------- 每帧更新 --------------------------- */
  let elapsed = 0;

  function update(
    deltaSeconds: number,
    focusPosition: THREE.Vector3,
    cameraPosition?: THREE.Vector3,
  ): void {
    const cameraPos = cameraPosition ?? focusPosition;
    elapsed += Number.isFinite(deltaSeconds) ? deltaSeconds : 0;

    // 天空盒与云穹跟随相机，避免骑行到城市边缘出现视差或穿出
    sky.position.copy(cameraPos);
    // 午后/黄昏 Sky 内嵌云层随时间缓慢飘移（dusk uSkyCloudMode=0，分支不执行）
    if (currentPreset !== 'dusk') {
      setSkyUniform(skyMaterial.uniforms as Record<string, THREE.IUniform>, 'uSkyCloudTime', elapsed);
    }
    if (cloudDome) {
      cloudDome.position.copy(cameraPos);
      if (cloudTimeUniform) cloudTimeUniform.value = elapsed;
    }

    // 阴影相机按纹素量化跟随骑手
    snapShadowTo(focusPosition);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    settled = true;
    resolveReady(environmentSource);

    if (
      (activeEnvTarget && scene.environment === activeEnvTarget.texture) ||
      (placeholderEnvironment && scene.environment === placeholderEnvironment)
    ) {
      scene.environment = null;
    }
    const cachedTargets = new Set(envTargetCache.values());
    for (const target of cachedTargets) target.dispose();
    if (activeEnvTarget && !cachedTargets.has(activeEnvTarget)) activeEnvTarget.dispose();
    envTargetCache.clear();
    activeEnvTarget = null;
    placeholderEnvironment?.dispose();
    placeholderEnvironment = null;
    hdrSource = null;

    scene.remove(sky);
    sky.geometry.dispose();
    skyMaterial.dispose();

    if (cloudDome) {
      scene.remove(cloudDome);
    }
    cloudGeometry?.dispose();
    cloudMaterial?.dispose();

    scene.remove(sunLight);
    scene.remove(sunLight.target);
    sunLight.dispose();

    scene.remove(hemisphereLight);
    hemisphereLight.dispose();
  }

  // 先完成一次对焦，保证首帧前阴影相机已在位
  snapShadowTo(new THREE.Vector3());

  return {
    sunDirection,
    sunLight,
    hemisphereLight,
    sky,
    cloudDome,
    get environmentTexture(): THREE.Texture {
      return activeEnvTarget ? activeEnvTarget.texture : (placeholderEnvironment as THREE.Texture);
    },
    get environmentSource(): EnvironmentSource {
      return environmentSource;
    },
    ready,
    shadowTexelSize,
    update,
    snapShadowTo,
    setTimeOfDay: applyTimeOfDay,
    getTimeOfDay: () => currentPreset,
    getFogColors,
    dispose,
  };
}
