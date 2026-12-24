import * as THREE from 'three';
import {
  MaterialPalette,
  PALETTE,
  addBox,
  addCylinder,
  addFoliageCluster,
  addInstancedBoxes,
  addTextPlane,
  createCanvasTexture,
  createCladdingPanelTexture,
  createFoliageCardMaterial,
  createWeatheredStoneTexture,
  createWindowGridTexture,
  finishLandmark,
  rectColliders,
  segment,
  type ColliderSegment,
  type InstancedBoxItem,
  type LandmarkBuildOptions,
  type LandmarkBuildResult,
} from './types';

/**
 * 飞跃时代广场 / 人民商场老城核心商圈（1.14 km 切片终点）。
 *
 * 尺度：主体平面约 82 m（东西）× 56 m（南北），东南转角为 R = 18 m 的
 * 弧形巨型商业立面（朝向县城核心十字路口）；裙楼 5 层，建筑高度约 20.5 m，
 * 屋顶“飞跃时代广场”“人民商场”巨幅发光字招牌框架总高约 24.5 m。
 * +Z 朝南、+X 朝东：主商业界面位于南侧与东侧，转角设弧形巨型 LED 广告屏。
 *
 * 视觉升级（V5）：
 *  - 南 / 东立面通高玻璃幕墙 + 三维铝竖梃/横梃分格 + 香槟金层间线 + 古铜竖鳍；
 *  - 南立面中部三层通高发光中庭（2F–4F，8.75–19.85 m 与幕墙分格对齐：自动扶梯 / 楼层栏杆 / 吊灯）、
 *    主入口玻璃雨棚与雨棚上方 11.0×2.4 m“人民商场”旗舰店巨幅灯箱横匾；
 *  - 一层 11 间品牌门面（旗舰店 人民商场 用入口雨棚上方 11.0×2.4 m 横匾；西端主力店
 *    周大福 用 2F 带 10.6×2.2 m 巨型绛红鎏金横匾；其余 9 间 瑞幸 / 肯德基 / 时代影城 /
 *    屈臣氏 / 小米之家 / 华为 / 李宁 / 中国黄金 / 美食广场 用 7.7×1.2 m 品牌灯箱）与竖向霓虹灯箱；
 *  - 东南转角 76° 弧形超宽 LED 巨幕、屋顶红底金字发光字招牌与入口灯杆标识；
 *  - 前广场引导铺装 / 组合花坛 / 整齐的非机动车停车区 / 西南延伸庭院（深色花岗岩花坛、
 *    木条坐凳、石材嵌带与装饰柱；中央 12.4 m 中轴步廊留空）。
 *
 * 视觉升级（Wave 12 · 鱼台核心商圈实景还原）：
 *  - 参考 2016-04-12（本地最新 TimeLine；鱼新一路周边无 2021 重拍）百度街景实景：
 *    鱼新一路南侧现代商业楼为暖粉米色铝塑板 + 蓝灰玻璃幕墙 + 竖向店招节奏 + 巨幅户外喷绘；
 *  - 外立面：暖赤陶米色铝塑板分格重整 + 上层 4 块巨幅户外品牌喷绘广告牌（黄金珠宝城 /
 *    运动服饰城 / 华为·荣耀·OPPO 手机数码城 / 品牌男女装·连锁餐饮），2× DPI 喷绘，
 *    铝塑板立体围框 + 金属挂架 + 铆钉收边，全部复用/并入既有招牌图集桶；
 *  - 一层沿街：黄金金店 / 茶饮烘焙 / 眼镜药房 3 块竖向灯箱挑牌（数码手机与品牌女装由既有
 *    小米之家 / 华为体验店门头及上层巨幅喷绘承接）+ 店铺雨棚 / 灯箱 / 壁柱工艺；前广场 1024² 石材铺装、花坛深色花岗岩围边、
 *    非机动车停车带双层石质路缘石与角柱，0 新增碰撞体。
 *
 * 视觉升级（Wave 11）：
 *  - 2× DPI 招牌画布：中庭 2048²、弧形 LED 巨幕 4096×1536、人民商场旗舰横匾 2048×448、
 *    周大福横匾 2048×424、品牌灯箱 2048×2h / 512×2048、发光字 4096/2048 px、橱窗 2048²；
 *  - 商业标识：旗舰横匾悬挂钢梁 + 5 根吊杆、运动服饰横匾吊杆、LED 巨幕凹嵌边框肋条、
 *    屋面女儿墙下双层檐口线脚、店铺雨棚品牌檐板竖向压条；字体深描边 / 高对比框线 / 角落金属角码；
 *  - 全部贴图通道 ≤ 245（0 pureWhite），新增几何全部并入既有材质桶（0 新增网格 / 碰撞体）。
 *
 * 视觉升级（Wave 10）：
 *  - 幕墙建筑深度：深挑主竖梃肋 + 错半格次肋 + 亮铝鼻条；各层窗槛墙挑眉线（暗色挑板 +
 *    香槟金压顶）与屋面檐口齿饰；1F 壁柱石材柱础 / 香槟金柱头；雨棚横向次肋与滴水边；
 *  - 商业标识收边：旗舰横匾 / 周大福横匾 / 竖向招 / 屋顶发光字框架 / 入口标识塔 / 店铺
 *    灯箱均加立体金属边框与滴水线脚；贴图高光统一压至 RGB ≤ 245，零镜像招牌；
 *  - 前广场花坛：双层压顶（暗色阴影带 + 浅石挑沿 + 鎏金嵌条）、分层修剪绿篱与
 *    四角 / 内缘 / 乔木下层灌丛补植（全部复用既有材质桶，0 新增碰撞体）。
 *
 * 黄昏发光：所有灯箱 / 发光字 / LED 巨幕 / 中庭玻璃 / 幕墙亮窗共享一个基于场景雾色
 * 的时段驱动（午后 0 → 黄金 0.38 → 黄昏 1.0，与主场景 `setDuskGlow` 同步），
 * 白天保持低自发光避免过曝，黄昏 / 黄金时段提升 emissiveIntensity 触发泛光。
 */
const GROUND = 0.12;
const BODY_H = 20.4;
const FLOOR_TOP_Y = GROUND + BODY_H;
const CORNER_CX = 23;
const CORNER_CZ = 10;
const CORNER_R = 18;

const CJK_FONT = '"PingFang SC", "Microsoft YaHei", "Heiti SC", "Noto Sans SC", sans-serif';
const LATIN_FONT = '"Helvetica Neue", Arial, sans-serif';

/* ------------------------------------------------------------------ */
/* 时段发光驱动（午后 0 → 黄金 0.38 → 黄昏 1.0，与主场景同步）          */
/* ------------------------------------------------------------------ */

const GOLDEN_GLOW = 0.38;
const LIGHTBOX_MARKER = 0.4101;
const CHANNEL_MARKER = 0.4703;

interface GlowPreset {
  day: number;
  golden: number;
  dusk: number;
}

const GLOW = {
  lightbox: { day: 0.42, golden: 1.38, dusk: 1.9, marker: LIGHTBOX_MARKER },
  channel: { day: 0.55, golden: 1.95, dusk: 2.7, marker: CHANNEL_MARKER },
  led: { day: 0.62, golden: 1.9, dusk: 2.3 },
  atrium: { day: 0.22, golden: 1.18, dusk: 2.1 },
  curtain: { day: 0.1, golden: 0.68, dusk: 1.55 },
  shop: { day: 0.28, golden: 0.92, dusk: 1.55 },
  arc: { day: 0.12, golden: 0.6, dusk: 1.25 },
} as const;

const MARKER_PRESETS: ReadonlyArray<GlowPreset & { marker: number }> = [
  { marker: LIGHTBOX_MARKER, day: GLOW.lightbox.day, golden: GLOW.lightbox.golden, dusk: GLOW.lightbox.dusk },
  { marker: CHANNEL_MARKER, day: GLOW.channel.day, golden: GLOW.channel.golden, dusk: GLOW.channel.dusk },
];

let glowCacheRenderer: THREE.WebGLRenderer | null = null;
let glowCacheFrame = -1;
let glowCacheFactor = 0;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/**
 * 从场景雾色推导当前时段发光系数：
 *   午后 #d6e0ec（高亮度冷灰蓝）→ 0；黄金 #d8ab7c（暖橙）→ 0.38；
 *   黄昏 #2c3450（深蓝暗调）→ 1.0。与主场景 `duskIntensity` 渐变保持一致。
 */
function computeDuskFactor(scene: THREE.Scene): number {
  const fog = scene?.fog as THREE.Fog | null | undefined;
  if (!fog || !fog.color) return 0;
  const { r, g, b } = fog.color;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const warmth = r - b;
  const night = clamp01((0.28 - lum) / 0.16);
  const goldenWarm = clamp01((warmth - 0.18) / 0.22) * clamp01((lum - 0.2) / 0.12);
  return Math.max(night, goldenWarm * GOLDEN_GLOW);
}

function resolveDuskFactor(renderer: THREE.WebGLRenderer, scene: THREE.Scene): number {
  const frame = renderer?.info?.render?.frame ?? -1;
  if (renderer === glowCacheRenderer && frame === glowCacheFrame && frame >= 0) return glowCacheFactor;
  const factor = computeDuskFactor(scene);
  glowCacheRenderer = renderer;
  glowCacheFrame = frame;
  glowCacheFactor = factor;
  return factor;
}

function sampleGlow(day: number, golden: number, dusk: number, factor: number): number {
  if (factor <= GOLDEN_GLOW) return day + (golden - day) * Math.max(0, factor / GOLDEN_GLOW);
  return golden + (dusk - golden) * Math.min(1, (factor - GOLDEN_GLOW) / (1 - GOLDEN_GLOW));
}

/** 为材质安装逐帧发光强度驱动（不修改导出签名，完全自包含于本地标文件）。 */
function attachGlowHook(material: THREE.MeshStandardMaterial, day: number, golden: number, dusk: number): void {
  if (material.userData.feiyueGlowBound === true) return;
  material.userData.feiyueGlowBound = true;
  material.emissiveIntensity = day;
  material.onBeforeRender = (renderer, scene) => {
    const factor = resolveDuskFactor(renderer, scene);
    material.emissiveIntensity = sampleGlow(day, golden, dusk, factor);
  };
}

/** 收尾批处理之后：找到保留标记自发光强度的合并牌匾批次材质并绑定驱动。 */
function bindMergedGlowHooks(root: THREE.Object3D): void {
  const seen = new Set<THREE.MeshStandardMaterial>();
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const item of materials) {
      const material = item as THREE.MeshStandardMaterial | null | undefined;
      if (!material || !material.isMeshStandardMaterial || seen.has(material)) continue;
      seen.add(material);
      if (material.userData.feiyueGlowBound === true) continue;
      const preset = MARKER_PRESETS.find((entry) => Math.abs(material.emissiveIntensity - entry.marker) < 0.002);
      if (preset) attachGlowHook(material, preset.day, preset.golden, preset.dusk);
    }
  });
}

/* ------------------------------------------------------------------ */
/* 品牌 / 店招规格                                                     */
/* ------------------------------------------------------------------ */

type LightboxStyle = 'brand' | 'gold' | 'neon' | 'fastfood';

interface BrandSpec {
  id: string;
  name: string;
  latin: string;
  bg1: string;
  bg2: string;
  fg: string;
  accent: string;
  badge: string;
  badgeBg: string;
  badgeFg: string;
  floor: string;
  style: LightboxStyle;
  canopy: number;
}

interface StoreSpec {
  along: number;
  brand: BrandSpec;
  flagship?: boolean;
  /** 西端主力店（周大福）：一层不设小灯箱，由 2F 带 10.6×2.2 m 巨型招牌带承接 */
  anchor?: boolean;
}

const brand = (spec: BrandSpec): BrandSpec => spec;

const BRANDS = {
  renmin: brand({
    id: 'renmin',
    name: '人民商场',
    latin: 'RENMIN DEPARTMENT STORE',
    bg1: '#9b101f',
    bg2: '#da3126',
    fg: '#f5f4d2',
    accent: '#f5d15c',
    badge: 'RM',
    badgeBg: '#f5d15c',
    badgeFg: '#8c1018',
    floor: '1F',
    style: 'gold',
    canopy: 0xb0281f,
  }),
  chowtaifook: brand({
    id: 'chowtaifook',
    name: '周大福',
    latin: 'CHOW TAI FOOK',
    bg1: '#7d0d16',
    bg2: '#c21f25',
    fg: '#f5e9a8',
    accent: '#f5d05a',
    badge: 'CTF',
    badgeBg: '#f5d05a',
    badgeFg: '#7d0d16',
    floor: '1F',
    style: 'gold',
    canopy: 0x9c1f24,
  }),
  luckin: brand({
    id: 'luckin',
    name: '瑞幸咖啡',
    latin: 'luckin coffee',
    bg1: '#0e2a7a',
    bg2: '#235dd8',
    fg: '#f5f5f5',
    accent: '#a8c8f5',
    badge: 'L',
    badgeBg: '#f5f5f5',
    badgeFg: '#123d99',
    floor: '1F',
    style: 'brand',
    canopy: 0x1f56c9,
  }),
  kfc: brand({
    id: 'kfc',
    name: '肯德基',
    latin: 'KENTUCKY FRIED CHICKEN',
    bg1: '#a90f18',
    bg2: '#e51d26',
    fg: '#f5f5f5',
    accent: '#f5d400',
    badge: 'KFC',
    badgeBg: '#f5f5f5',
    badgeFg: '#c8102e',
    floor: '1F',
    style: 'fastfood',
    canopy: 0xc21f26,
  }),
  watsons: brand({
    id: 'watsons',
    name: '屈臣氏',
    latin: 'watsons',
    bg1: '#006c60',
    bg2: '#00ae94',
    fg: '#f5f5f5',
    accent: '#b8f5f0',
    badge: 'W',
    badgeBg: '#f5f5f5',
    badgeFg: '#007a6c',
    floor: '1F',
    style: 'brand',
    canopy: 0x00876f,
  }),
  cinema: brand({
    id: 'cinema',
    name: '时代影城',
    latin: 'TIMES CINEMA · IMAX',
    bg1: '#150a2e',
    bg2: '#4a1166',
    fg: '#f5eaf5',
    accent: '#f54fd8',
    badge: 'CINE',
    badgeBg: '#f54fd8',
    badgeFg: '#170a2c',
    floor: '6F',
    style: 'neon',
    canopy: 0x4b1a70,
  }),
  xiaomi: brand({
    id: 'xiaomi',
    name: '小米之家',
    latin: 'XIAOMI HOME',
    bg1: '#e14b00',
    bg2: '#f58124',
    fg: '#f5f5f5',
    accent: '#f5f1e0',
    badge: 'mi',
    badgeBg: '#f5f5f5',
    badgeFg: '#f55a00',
    floor: '1F',
    style: 'brand',
    canopy: 0xf25c00,
  }),
  huawei: brand({
    id: 'huawei',
    name: '华为体验店',
    latin: 'HUAWEI EXPERIENCE STORE',
    bg1: '#b4000a',
    bg2: '#e91d23',
    fg: '#f5f5f5',
    accent: '#f5d1cf',
    badge: 'H',
    badgeBg: '#f5f5f5',
    badgeFg: '#c7000b',
    floor: '1F',
    style: 'brand',
    canopy: 0xd01118,
  }),
  lining: brand({
    id: 'lining',
    name: '李宁运动',
    latin: 'LI-NING SPORT',
    bg1: '#0f0f10',
    bg2: '#34343a',
    fg: '#f5f5f5',
    accent: '#f53b30',
    badge: 'LN',
    badgeBg: '#f53b30',
    badgeFg: '#f5f5f5',
    floor: '2F',
    style: 'brand',
    canopy: 0x202024,
  }),
  chinagold: brand({
    id: 'chinagold',
    name: '中国黄金',
    latin: 'CHINA GOLD',
    bg1: '#1a1307',
    bg2: '#463314',
    fg: '#f5e08a',
    accent: '#f5c63a',
    badge: 'Au',
    badgeBg: '#f5c63a',
    badgeFg: '#241a08',
    floor: '1F',
    style: 'gold',
    canopy: 0x3b2a12,
  }),
  foodcourt: brand({
    id: 'foodcourt',
    name: '美食广场',
    latin: 'FOOD COURT · 4F',
    bg1: '#7a1d0f',
    bg2: '#cc481d',
    fg: '#f5f2cf',
    accent: '#f5d35c',
    badge: '食',
    badgeBg: '#f5d35c',
    badgeFg: '#7a1d0f',
    floor: '4F',
    style: 'fastfood',
    canopy: 0xa5321a,
  }),
  // 东立面二层运动服饰区弧形窗间横匾（李宁运动 / 二楼运动服饰引导）
  sportsfloor: brand({
    id: 'sportsfloor',
    name: '运动服饰二楼',
    latin: 'SPORTS APPAREL · 2F',
    bg1: '#0c2256',
    bg2: '#1f54b8',
    fg: '#f5f5f5',
    accent: '#f5b347',
    badge: '2F',
    badgeBg: '#f5b347',
    badgeFg: '#0c2256',
    floor: '2F',
    style: 'brand',
    canopy: 0x163a86,
  }),
};

export function createFeiyueCommercialHubLandmark(options: LandmarkBuildOptions = {}): LandmarkBuildResult {
  const palette = new MaterialPalette(options.materials);
  const group = new THREE.Group();
  const colliders: ColliderSegment[] = [];

  /* ---------------- 基础材质（现代铝塑板 / 深灰铝框 / 香槟金饰条） ---------------- */
  // 主体为 ExtrudeGeometry，其 UV 以“米”为单位，repeat 0.25 让面板每 4 m 循环一次
  // Wave 12：参考鱼新一路实景，外墙改为暖粉米色铝塑板（铝塑板板缝 + 轻微雨水渍）
  const facadeTex = createCladdingPanelTexture({
    base: '#d6c1af',
    alt: '#c8ae9a',
    joint: 'rgba(64,48,40,0.58)',
    cols: 4,
    rows: 3,
    grime: 0.44,
    seed: 61,
  });
  if (facadeTex) {
    facadeTex.wrapS = THREE.RepeatWrapping;
    facadeTex.wrapT = THREE.RepeatWrapping;
    facadeTex.repeat.set(0.25, 0.25);
  }
  // 前广场石材铺装：1024² 细颗粒（2× 源分辨率），暖灰山东花岗岩板 + 分格缝
  const plazaTex = createWeatheredStoneTexture({
    size: 1024,
    base: '#cac3b5',
    mortar: 'rgba(80,74,64,0.42)',
    accent: '#b8b0a0',
    accentChance: 0.18,
    rows: 4,
    cols: 4,
    grime: 0.3,
    seed: 63,
  });
  if (plazaTex) {
    plazaTex.wrapS = THREE.RepeatWrapping;
    plazaTex.wrapT = THREE.RepeatWrapping;
    plazaTex.repeat.set(16, 12);
  }
  // 一层橱窗：暖光内景 + 展示陈列深度（同时作为自发光贴图）；2× DPI 画布 2048²
  const shopTex = createWindowGridTexture({
    size: 2048,
    cols: 3,
    rows: 1,
    frame: '#1a2024',
    glassTop: '#a6c8dc',
    glassBottom: '#4b6473',
    interior: '#6b5238',
    lit: '#f5e2a6',
    litChance: 0.92,
    blindChance: 0.08,
    blind: '#efe6cf',
    seed: 65,
    frameWidth: 24,
  });
  // 转角弧形玻璃幕墙（高透光 + 暖色室内亮窗）；2× DPI 画布 1024²
  const glassBlueTex = createWindowGridTexture({
    size: 1024,
    cols: 2,
    rows: 4,
    frame: '#1e2930',
    glassTop: '#9cc2da',
    glassBottom: '#1c3d54',
    interior: '#132a38',
    lit: '#f5e0a8',
    litChance: 0.42,
    blindChance: 0.12,
    blind: '#d9d2c2',
    seed: 67,
  });
  // 北 / 西后场窗格
  const windowTex = createWindowGridTexture({
    cols: 2,
    rows: 2,
    frame: '#2c363d',
    glassTop: '#86a0b2',
    glassBottom: '#273c49',
    interior: '#1b2a34',
    lit: '#ecd49a',
    litChance: 0.16,
    blindChance: 0.3,
    blind: '#d8cfbb',
    seed: 69,
  });
  const foliageCard = createFoliageCardMaterial({
    seed: 1013,
    palette: ['#385532', '#48673b', '#5c7c44', '#70904b', '#456038'],
  });

  // 注：finishLandmark 按 (roughness, metalness, emissive…) 签名合并同批顶点色网格，
  // 因此同族饰面刻意对齐粗糙度 / 金属度（颜色烘焙进顶点色），以压缩 draw call：
  //   · 石材 / 哑光批：0.9 / 0.02  · 深色金属批：0.42 / 0.62  · 香槟金+铝框批：0.36 / 0.68
  //   · 暖金+浅铝批：0.38 / 0.62   · 红板批：0.52 / 0.02      · 彩绘金属雨棚/铜鳍/单车批：0.52 / 0.22
  const facadeMain = palette.standard('hub-facade-main', { color: 0xffffff, roughness: 0.76, map: facadeTex });
  const facadeAccent = palette.standard('hub-facade-accent', { color: 0x8a4a34, roughness: 0.52, metalness: 0.22 });
  // 实景暖粉米色铝塑板包边 / 巨型喷绘围框（与 facadeAccent 同量化桶，0 新增合批网格）
  const aluPanel = palette.standard('hub-alu-panel', { color: 0xcaa692, roughness: 0.54, metalness: 0.2 });
  const aluPanelLight = palette.standard('hub-alu-panel-light', { color: 0xd9c2b0, roughness: 0.56, metalness: 0.18 });
  const facadeDark = palette.standard('hub-facade-dark', { color: 0x23292f, roughness: 0.42, metalness: 0.62 });
  const facadeLight = palette.standard('hub-facade-light', { color: 0xd9d1c2, roughness: 0.9 });
  const facadeWarm = palette.standard('hub-facade-warm', { color: 0xc9a766, roughness: 0.38, metalness: 0.62 });
  const plazaPaving = palette.standard('hub-plaza', { color: 0xffffff, roughness: 0.93, map: plazaTex });
  const stoneMid = palette.standard('hub-stone-mid', { color: PALETTE.graniteMid, roughness: 0.9 });
  const stoneLight = palette.standard('hub-stone-light', { color: PALETTE.graniteLight, roughness: 0.9 });
  const stoneDark = palette.standard('hub-stone-dark', { color: PALETTE.graniteDark, roughness: 0.9 });
  const windowMat = palette.standard('hub-window', {
    color: 0xffffff,
    roughness: 0.26,
    metalness: 0.36,
    map: windowTex,
  });
  const mullion = palette.standard('hub-mullion', { color: 0x1d2329, roughness: 0.36, metalness: 0.68 });
  const metalDark = palette.standard('hub-metal-dark', { color: 0x262c32, roughness: 0.42, metalness: 0.62 });
  const metalMid = palette.standard('hub-metal-mid', { color: 0x6b7278, roughness: 0.42, metalness: 0.62 });
  const metalLight = palette.standard('hub-metal-light', { color: 0xaab0b4, roughness: 0.38, metalness: 0.62 });
  const gold = palette.standard('hub-gold', { color: 0xc9a556, roughness: 0.36, metalness: 0.68 });
  const redBoard = palette.standard('hub-red-board', { color: 0x981b1d, roughness: 0.52 });
  const redBoardDeep = palette.standard('hub-red-board-deep', { color: 0x7a1418, roughness: 0.52 });
  const soil = palette.standard('hub-soil', { color: 0x5d4d3c, roughness: 0.9 });
  const hedge = palette.standard('hub-hedge', { color: 0x3f5a36, roughness: 0.9, flatShading: true });
  const trunk = palette.standard('hub-trunk', { color: PALETTE.trunk, roughness: 0.9 });
  const tireMat = palette.standard('hub-tire', { color: 0x24272a, roughness: 0.9 });
  const seatMat = palette.standard('hub-seat', { color: 0x2b2c2e, roughness: 0.9 });
  const woodMat = palette.standard('hub-wood', { color: 0x8a6540, roughness: 0.9 });
  const roofMetal = palette.standard('hub-roof-metal', { color: 0x737a80, roughness: 0.52, metalness: 0.22 });
  const lampGlow = palette.standard('hub-lamp-glow', {
    color: 0xfdf8ea,
    roughness: 0.4,
    emissive: 0xfff0c8,
    emissiveIntensity: 1.35,
  });
  const trimGlow = palette.standard('hub-trim-glow', {
    color: 0xffe6b0,
    roughness: 0.4,
    metalness: 0.2,
    emissive: 0xffc45c,
    emissiveIntensity: 1.15,
  });
  const lampMetal = palette.standard('hub-lamp-metal', { color: 0x50565b, roughness: 0.42, metalness: 0.62 });

  /* ---------------- 发光玻璃材质（漫反射 + 自发光贴图，全部 SRGBColorSpace） ---------------- */
  // 南 / 东通高玻璃幕墙（16 列独立窗格贴图：南立面 32 开间重复 2 次、东立面 16 开间 1:1，减轻重复感）
  const curtainSouthTextures = createCurtainWallTextures(71, 16, 4, 2048);
  const curtainEastTextures = createCurtainWallTextures(73, 16, 4, 2048);
  setRepeat(curtainSouthTextures.diffuse, 2, 1);
  setRepeat(curtainSouthTextures.emissive, 2, 1);
  setRepeat(curtainEastTextures.diffuse, 1, 1);
  setRepeat(curtainEastTextures.emissive, 1, 1);
  const curtainSouthMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: curtainSouthTextures.diffuse,
    emissive: 0xffffff,
    emissiveMap: curtainSouthTextures.emissive,
    emissiveIntensity: GLOW.curtain.day,
    roughness: 0.2,
    metalness: 0.46,
  });
  const curtainEastMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: curtainEastTextures.diffuse,
    emissive: 0xffffff,
    emissiveMap: curtainEastTextures.emissive,
    emissiveIntensity: GLOW.curtain.day,
    roughness: 0.2,
    metalness: 0.46,
  });
  attachGlowHook(curtainSouthMat, GLOW.curtain.day, GLOW.curtain.golden, GLOW.curtain.dusk);
  attachGlowHook(curtainEastMat, GLOW.curtain.day, GLOW.curtain.golden, GLOW.curtain.dusk);

  // 三层通高发光中庭（2F–4F，8.75–19.85 m）：2× DPI 画布（2048²），逻辑坐标 1024²
  const atriumTex = createSrgbCanvasTexture(2048, 2048, (ctx, w, h) => {
    ctx.save();
    ctx.scale(w / 1024, h / 1024);
    drawAtriumCanvas(ctx, 1024, 1024);
    ctx.restore();
  });
  const atriumMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: atriumTex,
    emissive: 0xffffff,
    emissiveMap: atriumTex,
    emissiveIntensity: GLOW.atrium.day,
    roughness: 0.2,
    metalness: 0.18,
  });
  attachGlowHook(atriumMat, GLOW.atrium.day, GLOW.atrium.golden, GLOW.atrium.dusk);

  // 一层橱窗玻璃
  const glassShopMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: shopTex,
    emissive: 0xffffff,
    emissiveMap: shopTex,
    emissiveIntensity: GLOW.shop.day,
    roughness: 0.18,
    metalness: 0.3,
  });
  attachGlowHook(glassShopMat, GLOW.shop.day, GLOW.shop.golden, GLOW.shop.dusk);

  // 转角弧形玻璃幕墙
  const glassBlueMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: glassBlueTex,
    emissive: 0xffffff,
    emissiveMap: glassBlueTex,
    emissiveIntensity: GLOW.arc.day,
    roughness: 0.2,
    metalness: 0.42,
  });
  attachGlowHook(glassBlueMat, GLOW.arc.day, GLOW.arc.golden, GLOW.arc.dusk);

  /* ---------------- 商业前广场铺装 ---------------- */
  const plazaSlab = addBox(group, plazaPaving, 104, 0.12, 74, 0, 0, 3);
  plazaSlab.castShadow = false;
  plazaSlab.userData.preserveShadows = true;
  // 南侧与外缘引导铺装带
  addPavingInlay(stoneMid, 76, 1.6, -2, 31.4, 0.018);
  addPavingInlay(stoneMid, 1.6, 60, 44.6, -1.5, 0.018);

  // 前广场模数分格缝（与商业开间对齐）
  for (const gx of [-40, -31, -22, -13, -4, 5, 14, 23, 32, 41]) {
    addPavingInlay(stoneMid, 0.26, 11.2, gx, 34.0, 0.024);
  }
  for (const gz of [32.6, 38.4]) {
    addPavingInlay(stoneMid, 82, 0.26, -4, gz, 0.03);
  }
  // 前广场外圈深色花岗岩收边 + 沿街店面排水压边石（实景广场铺装收口）
  addPavingInlay(stoneMid, 83.2, 0.34, -4.2, 39.72, 0.016);
  addPavingInlay(stoneDark, 34.2, 0.28, -22.9, 30.32, 0.018);
  addPavingInlay(stoneDark, 16.2, 0.28, 13.9, 30.32, 0.018);
  // 主入口中轴引导铺装（浅色石材 + 鎏金嵌条 + 深色边线）
  addPavingInlay(stoneLight, 5.6, 10.0, 0, 34.6, 0.02);
  addPavingInlay(stoneDark, 0.2, 10.0, -2.95, 34.6, 0.036);
  addPavingInlay(stoneDark, 0.2, 10.0, 2.95, 34.6, 0.036);
  addPavingInlay(gold, 0.14, 10.0, -2.3, 34.6, 0.042);
  addPavingInlay(gold, 0.14, 10.0, 2.3, 34.6, 0.042);
  // 广场中央罗盘纹样（中轴线上）
  {
    const motif = new THREE.Group();
    motif.position.set(0, GROUND + 0.052, 33.8);
    group.add(motif);
    const ringOuter = new THREE.Mesh(new THREE.RingGeometry(2.0, 2.34, 40), stoneDark);
    ringOuter.rotation.x = -Math.PI / 2;
    ringOuter.receiveShadow = true;
    ringOuter.userData.preserveShadows = true;
    motif.add(ringOuter);
    const ringInner = new THREE.Mesh(new THREE.RingGeometry(0.98, 1.12, 32), gold);
    ringInner.rotation.x = -Math.PI / 2;
    ringInner.position.y = 0.004;
    ringInner.userData.preserveShadows = true;
    motif.add(ringInner);
    const disc = new THREE.Mesh(new THREE.CircleGeometry(0.6, 24), stoneMid);
    disc.rotation.x = -Math.PI / 2;
    disc.position.y = 0.002;
    disc.userData.preserveShadows = true;
    motif.add(disc);
    for (let i = 0; i < 8; i += 1) {
      const a = (i / 8) * Math.PI * 2;
      const ray = addBox(motif, stoneDark, 1.32, 0.016, 0.16, Math.cos(a) * 1.55, 0, Math.sin(a) * 1.55, -a);
      ray.castShadow = false;
      ray.receiveShadow = true;
      ray.userData.preserveShadows = true;
    }
  }
  // 转角前广场中心装饰圆环（引导人流进入弧形商业主入口）
  {
    const entryR = 20.5;
    const entryX = CORNER_CX + entryR * Math.cos(Math.PI / 4);
    const entryZ = CORNER_CZ + entryR * Math.sin(Math.PI / 4);
    const ring = new THREE.Mesh(new THREE.RingGeometry(3.2, 3.9, 32), stoneMid);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(entryX, GROUND + 0.025, entryZ);
    ring.receiveShadow = true;
    ring.userData.preserveShadows = true;
    group.add(ring);
    const innerRing = new THREE.Mesh(new THREE.RingGeometry(1.4, 1.8, 24), gold);
    innerRing.rotation.x = -Math.PI / 2;
    innerRing.position.set(entryX, GROUND + 0.03, entryZ);
    innerRing.receiveShadow = true;
    innerRing.userData.preserveShadows = true;
    group.add(innerRing);
  }

  /* ---------------- 主体体量（东南圆角） ---------------- */
  const footprintPts: Array<[number, number]> = [
    [-41, -28],
    [41, -28],
    [41, 10],
  ];
  for (let i = 1; i <= 8; i += 1) {
    const a = (i / 8) * (Math.PI / 2);
    footprintPts.push([CORNER_CX + CORNER_R * Math.cos(a), CORNER_CZ + CORNER_R * Math.sin(a)]);
  }
  footprintPts.push([-41, 28]);

  buildBody();
  buildCurtainWall();
  buildCornerFeature();
  buildAtrium();

  function addPavingInlay(material: THREE.Material, width: number, depth: number, x: number, z: number, lift = 0): void {
    const mesh = addBox(group, material, width, 0.02 + lift, depth, x, GROUND, z);
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.userData.preserveShadows = true;
  }

  function buildBody(): void {
    const shape = new THREE.Shape();
    footprintPts.forEach(([x, z], index) => {
      if (index === 0) shape.moveTo(x, -z);
      else shape.lineTo(x, -z);
    });
    shape.closePath();
    const geometry = new THREE.ExtrudeGeometry(shape, { depth: BODY_H, bevelEnabled: false, curveSegments: 1 });
    geometry.rotateX(-Math.PI / 2);
    const body = new THREE.Mesh(geometry, facadeMain);
    body.position.y = GROUND;
    body.castShadow = true;
    body.receiveShadow = true;
    group.add(body);

    // 屋面压顶（女儿墙）
    addBox(group, facadeDark, 64.8, 0.45, 0.6, -9, FLOOR_TOP_Y, 27.8);
    addBox(group, facadeDark, 0.6, 0.45, 38.8, 40.8, FLOOR_TOP_Y, -9);
    addBox(group, facadeDark, 82.6, 0.45, 0.6, 0, FLOOR_TOP_Y, -27.8);
    addBox(group, facadeDark, 0.6, 0.45, 56.6, -40.8, FLOOR_TOP_Y, 0);
    // 女儿墙浅色铝合金压顶条（外挑 6 cm 滴水边，四角对缝不重叠、避免共面闪烁）
    const copingY = FLOOR_TOP_Y + 0.45;
    addBox(group, metalLight, 63.64, 0.09, 0.72, -8.62, copingY, 27.8);
    addBox(group, metalLight, 0.72, 0.09, 38.26, 40.8, copingY, -9.03);
    addBox(group, metalLight, 80.88, 0.09, 0.72, 0, copingY, -27.8);
    addBox(group, metalLight, 0.72, 0.09, 54.88, -40.8, copingY, 0);
    // 东南转角弧形女儿墙（内外双弧面 + 顶盖环带，与直线段压顶衔接）
    const arcParapetOuter = new THREE.Mesh(buildArcStrip(CORNER_R + 0.08, 0, Math.PI / 2, FLOOR_TOP_Y, copingY + 0.09, 16), metalLight);
    const arcParapetInner = new THREE.Mesh(buildArcStrip(CORNER_R - 0.06, Math.PI / 2, 0, FLOOR_TOP_Y, copingY + 0.09, 16), metalLight);
    const arcParapetCap = new THREE.Mesh(new THREE.RingGeometry(CORNER_R - 0.07, CORNER_R + 0.09, 16, 1, -Math.PI / 2, Math.PI / 2), metalLight);
    arcParapetCap.rotation.x = -Math.PI / 2;
    arcParapetCap.position.set(CORNER_CX, copingY + 0.09, CORNER_CZ);
    for (const strip of [arcParapetOuter, arcParapetInner, arcParapetCap]) {
      strip.castShadow = false;
      strip.receiveShadow = true;
      strip.userData.preserveShadows = true;
      group.add(strip);
    }
    // 女儿墙下沿暖色 LED 轮廓灯带（黄昏时泛光）
    addBox(group, trimGlow, 64.4, 0.07, 0.08, -9.3, FLOOR_TOP_Y + 0.16, 28.12);
    addBox(group, trimGlow, 0.08, 0.07, 38.4, 41.14, FLOOR_TOP_Y + 0.16, -9.1);
    // 屋顶设备机组（钢底座 + 风化成深灰金属机箱 + 百叶 / 冷却风机，替代空白石材盒体）
    addRooftopHvac(-26, -14, 10, 2.2, 8, 2);
    addRooftopHvac(-10, -18, 8, 1.8, 6, 1);
    addRooftopHvac(12, -18, 12, 2.4, 7, 2);
    // 屋面检修管沟与排风立管（连接三组机组）
    addBox(group, facadeDark, 24.3, 0.32, 0.7, -6.05, FLOOR_TOP_Y, -16);
    addBox(group, roofMetal, 24.3, 0.05, 0.5, -6.05, FLOOR_TOP_Y + 0.32, -16);
    for (const [vx, vz] of [
      [-31.5, -9.5],
      [-3.6, -13.2],
      [19.2, -14.2],
      [26.5, -21.5],
    ] as const) {
      addCylinder(group, facadeDark, 0.32, 0.36, 0.95, vx, FLOOR_TOP_Y, vz, 10);
      addCylinder(group, roofMetal, 0.46, 0.46, 0.12, vx, FLOOR_TOP_Y + 0.95, vz, 10);
    }

    // 北立面与西立面（后场简化窗格，实例化）
    const windowItems: InstancedBoxItem[] = [];
    const rowYs = [6.87, 10.77, 14.67, 18.57];
    for (const wy of rowYs) {
      for (let x = -38; x <= 38.01; x += 4.2) {
        windowItems.push({ w: 2.2, h: 2.0, d: 0.12, x, y: wy, z: -28.05 });
      }
      for (let z = -24; z <= 24.01; z += 4.2) {
        windowItems.push({ w: 0.12, h: 2.0, d: 2.2, x: -41.05, y: wy, z });
      }
    }
    addInstancedBoxes(group, windowMat, windowItems);
  }

  /**
   * 屋顶暖通 / 冷却机组：深灰钢底座 + 风化成金属机箱 + 转角立柱 + 防撞腰线 +
   * 百叶进排风口 + 检修门 + 顶部冷却风机。全部复用既有材质，随静态合批零新增 draw call。
   */
  function addRooftopHvac(cx: number, cz: number, w: number, h: number, d: number, fanCount: number): void {
    // 深灰钢底座（外扩 0.35，压住屋面收边）
    addBox(group, facadeDark, w + 0.7, 0.3, d + 0.7, cx, FLOOR_TOP_Y, cz);
    const bodyY = FLOOR_TOP_Y + 0.3;
    // 风化金属机箱
    addBox(group, roofMetal, w, h, d, cx, bodyY, cz);
    // 四角深灰钢立柱包边
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        addBox(group, facadeDark, 0.26, h + 0.02, 0.26, cx + sx * (w / 2 - 0.02), bodyY, cz + sz * (d / 2 - 0.02));
      }
    }
    // 腰部防撞腰线
    addBox(group, facadeDark, w + 0.1, 0.16, d + 0.1, cx, bodyY + h * 0.5, cz);
    // 南北立面百叶进排风口（深色凹槽底板 + 金属叶片）与检修门
    for (const sz of [-1, 1]) {
      const fz = cz + sz * (d / 2 + 0.02);
      const grilleW = Math.min(w * 0.44, 4.4);
      const gx = cx - w * 0.17;
      addBox(group, facadeDark, grilleW + 0.18, h * 0.6, 0.08, gx, bodyY + h * 0.18, fz);
      const slats = 5;
      for (let s = 0; s < slats; s += 1) {
        const sy = bodyY + h * 0.22 + s * h * 0.088;
        addBox(group, metalMid, grilleW, 0.07, 0.12, gx, sy, fz + sz * 0.04);
      }
      // 右侧检修门（深色钢板 + 金属把手）
      const doorX = cx + w * 0.27;
      addBox(group, facadeDark, Math.min(1.05, w * 0.16), h * 0.72, 0.1, doorX, bodyY + 0.1, fz + sz * 0.02);
      addBox(group, metalLight, 0.08, 0.34, 0.1, doorX + 0.32, bodyY + h * 0.42, fz + sz * 0.07);
    }
    // 顶部深灰压顶 + 冷却风机（导流圈 / 内暗盘 / 轮毂 / 三叶风扇）
    const capY = bodyY + h;
    addBox(group, facadeDark, w + 0.4, 0.22, d + 0.4, cx, capY, cz);
    const capTop = capY + 0.22;
    for (let f = 0; f < fanCount; f += 1) {
      const fx = fanCount === 1 ? cx : cx + (f === 0 ? -1 : 1) * w * 0.22;
      addCylinder(group, metalDark, 1.05, 1.12, 0.38, fx, capTop - 0.02, cz, 16);
      addCylinder(group, facadeDark, 0.86, 0.86, 0.06, fx, capTop + 0.35, cz, 16);
      addCylinder(group, metalLight, 0.16, 0.16, 0.12, fx, capTop + 0.4, cz, 10);
      for (let b = 0; b < 3; b += 1) {
        const blade = addBox(group, metalLight, 1.56, 0.04, 0.24, fx, capTop + 0.41, cz);
        blade.rotation.y = (b / 3) * Math.PI;
      }
    }
  }

  /* ---------------- 南 / 东立面通高玻璃幕墙与三维铝框分格 ---------------- */
  function buildCurtainWall(): void {
    const y0 = 5.05;
    const h = 14.8;
    const yCenter = y0 + h / 2; // 12.45
    // 幕墙玻璃（南立面 x∈[-40.6, 22.35]；东立面 z∈[-27.4, 9.2]）
    addBox(group, curtainSouthMat, 62.95, h, 0.18, -9.125, y0, 28.15);
    addBox(group, curtainEastMat, 0.18, h, 36.6, 41.15, y0, -9.1);

    const mullionItems: InstancedBoxItem[] = [];
    // 南立面竖向铝竖梃（32 开间，与贴图 4×8 分格对齐）
    for (let i = 0; i <= 32; i += 1) {
      const x = -40.6 + i * 1.95625;
      mullionItems.push({ w: 0.1, h, d: 0.24, x, y: yCenter, z: 28.28 });
    }
    // 南立面横向铝横梃（4 层 + 顶底收口）
    const rowLineYs = [y0, y0 + 3.7, y0 + 7.4, y0 + 11.1, y0 + h];
    for (const ly of rowLineYs) {
      const edge = ly === y0 || ly === y0 + h;
      mullionItems.push({ w: 62.85, h: edge ? 0.2 : 0.13, d: 0.27, x: -9.125, y: ly, z: 28.3 });
    }
    // 东立面竖向竖梃（16 开间）
    for (let i = 0; i <= 16; i += 1) {
      const z = -27.4 + i * 2.2875;
      mullionItems.push({ w: 0.24, h, d: 0.1, x: 41.28, y: yCenter, z });
    }
    // 东立面横向横梃
    for (const ly of rowLineYs) {
      const edge = ly === y0 || ly === y0 + h;
      mullionItems.push({ w: 0.27, h: edge ? 0.2 : 0.13, d: 36.7, x: 41.3, y: ly, z: -9.1 });
    }
    // 深挑主竖梃肋（每 4 开间一道）+ 错半格次肋：强化幕墙竖向受光面与落影节奏
    for (let k = 0; k < 9; k += 1) {
      const x = -40.6 + k * 4 * 1.95625;
      mullionItems.push({ w: 0.26, h, d: 0.38, x, y: yCenter, z: 28.27 });
    }
    for (let k = 0; k < 5; k += 1) {
      const z = -27.4 + k * 4 * 2.2875;
      mullionItems.push({ w: 0.38, h, d: 0.26, x: 41.27, y: yCenter, z });
    }
    for (let k = 0; k < 8; k += 1) {
      const x = -40.6 + (2 + k * 4) * 1.95625;
      mullionItems.push({ w: 0.14, h, d: 0.3, x, y: yCenter, z: 28.28 });
    }
    for (let k = 0; k < 4; k += 1) {
      const z = -27.4 + (2 + k * 4) * 2.2875;
      mullionItems.push({ w: 0.3, h, d: 0.14, x: 41.28, y: yCenter, z });
    }
    addInstancedBoxes(group, mullion, mullionItems);

    // 亮铝鼻条 + 屋面檐口齿饰（同 metalLight 桶实例化）
    const lightTrimItems: InstancedBoxItem[] = [];
    for (let k = 0; k < 9; k += 1) {
      const x = -40.6 + k * 4 * 1.95625;
      lightTrimItems.push({ w: 0.09, h, d: 0.06, x, y: yCenter, z: 28.48 });
    }
    for (let k = 0; k < 5; k += 1) {
      const z = -27.4 + k * 4 * 2.2875;
      lightTrimItems.push({ w: 0.06, h, d: 0.09, x: 41.47, y: yCenter, z });
    }
    for (let i = 0; i <= 32; i += 2) {
      const x = -40.6 + i * 1.95625;
      if (x > -5.9 && x < 5.9) continue;
      lightTrimItems.push({ w: 0.34, h: 0.2, d: 0.24, x, y: 19.65, z: 28.34 });
    }
    for (let i = 0; i <= 16; i += 2) {
      const z = -27.4 + i * 2.2875;
      if (z > -14.8 && z < -12.0) continue;
      lightTrimItems.push({ w: 0.24, h: 0.2, d: 0.34, x: 41.32, y: 19.65, z });
    }
    addInstancedBoxes(group, metalLight, lightTrimItems);

    // 层间窗槛墙挑眉线（暗色挑板 + 香槟金压顶，避开中庭 / 竖向招牌净空）
    const southBrowSegments: Array<[number, number, number]> = [
      [-40.6, -5.9, 8.75],
      [5.9, 22.35, 8.75],
      [-40.6, -5.9, 12.45],
      [5.9, 15.0, 12.45],
      [17.6, 22.35, 12.45],
      [-40.6, -5.9, 16.15],
      [5.9, 22.35, 16.15],
      [-40.6, -5.9, 19.85],
      [5.9, 22.35, 19.85],
    ];
    for (const [x0, x1, ly] of southBrowSegments) {
      const spanW = x1 - x0;
      const cx = (x0 + x1) / 2;
      addBox(group, facadeDark, spanW, 0.2, 0.44, cx, ly - 0.1, 28.34);
      addBox(group, facadeWarm, spanW + 0.04, 0.06, 0.5, cx, ly + 0.08, 28.36);
    }
    const eastBrowSegments: Array<[number, number, number]> = [
      [-27.4, 9.2, 8.75],
      [-27.4, -14.7, 12.45],
      [-12.1, -5.7, 12.45],
      [-3.5, 9.2, 12.45],
      [-27.4, -14.7, 16.15],
      [-12.1, 9.2, 16.15],
      [-27.4, -14.7, 19.85],
      [-12.1, 9.2, 19.85],
    ];
    for (const [z0, z1, ly] of eastBrowSegments) {
      const spanD = z1 - z0;
      const cz = (z0 + z1) / 2;
      addBox(group, facadeDark, 0.44, 0.2, spanD, 41.32, ly - 0.1, cz);
      addBox(group, facadeWarm, 0.5, 0.06, spanD + 0.04, 41.34, ly + 0.08, cz);
    }

    // 上层檐口线脚（屋面女儿墙下双层挑檐：深色檐壁 + 香槟金压顶，强化天际线层次）
    for (const [x0, x1] of [
      [-40.6, -5.9],
      [5.9, 22.35],
    ] as const) {
      const spanW = x1 - x0;
      const cx = (x0 + x1) / 2;
      addBox(group, facadeDark, spanW, 0.24, 0.34, cx, 20.14, 28.32);
      addBox(group, facadeWarm, spanW + 0.06, 0.09, 0.48, cx, 20.38, 28.36);
    }
    for (const [z0, z1] of [
      [-27.4, -14.7],
      [-12.1, 9.2],
    ] as const) {
      const spanD = z1 - z0;
      const cz = (z0 + z1) / 2;
      addBox(group, facadeDark, 0.34, 0.24, spanD, 41.3, 20.14, cz);
      addBox(group, facadeWarm, 0.48, 0.09, spanD + 0.06, 41.34, 20.38, cz);
    }

    // 香槟金层间腰线（南 / 东）
    for (const ly of [y0 + 3.7, y0 + 7.4, y0 + 11.1]) {
      addBox(group, facadeWarm, 62.9, 0.16, 0.08, -9.125, ly - 0.08, 28.45);
      addBox(group, facadeWarm, 0.08, 0.16, 36.75, 41.45, ly - 0.08, -9.1);
    }
    // 顶部收口香槟金檐线
    addBox(group, facadeWarm, 63.1, 0.22, 0.4, -9.125, y0 + h - 0.1, 28.28);
    addBox(group, facadeWarm, 0.4, 0.22, 36.85, 41.32, y0 + h - 0.1, -9.1);

    // 古铜色竖向装饰鳍（南 / 东立面）；西端 -36.6 竖鳍让位给周大福 10.6×2.2 m 巨型招牌带
    // （招牌金框顶 7.36），自 7.55 m 起继续向上至 19.95 m，不穿招牌面、也不掠射招牌顶边
    for (const px of [-36.6, -21.2, 14.0]) {
      const finBottom = px === -36.6 ? 7.55 : y0 - 0.05;
      const finH = 19.95 - finBottom;
      addBox(group, facadeAccent, 0.62, finH, 0.5, px, finBottom, 28.42);
      addBox(group, gold, 0.16, finH, 0.56, px, finBottom, 28.44);
    }
    for (const pz of [-25.0, -18.2, 8.2]) {
      addBox(group, facadeAccent, 0.5, h + 0.15, 0.62, 41.42, y0 - 0.05, pz);
      addBox(group, gold, 0.56, h + 0.15, 0.16, 41.44, y0 - 0.05, pz);
    }
    // 东南转角收口壁柱（弧形幕墙起点）
    addBox(group, facadeAccent, 0.9, h + 0.2, 0.66, 22.5, y0 - 0.08, 28.26);
    addBox(group, gold, 0.2, h + 0.2, 0.72, 22.5, y0 - 0.08, 28.28);

    // 一层与幕墙之间的深灰檐口 + 香槟金压条
    addBox(group, facadeDark, 63.2, 0.34, 0.52, -9.125, 4.92, 28.2);
    addBox(group, facadeDark, 0.52, 0.34, 36.8, 41.2, 4.92, -9.1);
    addBox(group, facadeWarm, 63.35, 0.07, 0.58, -9.125, 5.26, 28.21);
    addBox(group, facadeWarm, 0.58, 0.07, 36.95, 41.21, 5.26, -9.1);
    // 东立面竖向巨幅招牌“人民商场”底板（发光字面见 addVerticalSignage）
    addBox(group, redBoardDeep, 0.34, 11.4, 2.3, 41.62, 10.6, -13.4);
    addBox(group, gold, 0.4, 0.16, 2.5, 41.66, 21.9, -13.4);
    addBox(group, gold, 0.4, 0.16, 2.5, 41.66, 10.6, -13.4);
  }

  /* ---------------- 转角弧形玻璃幕墙 + 弧形巨型 LED 商业屏 ---------------- */
  function buildCornerFeature(): void {
    const arcSegments = 8;
    const arcRadius = CORNER_R + 0.14;
    const arcDelta = Math.PI / 2 / arcSegments;
    const arcMullions: InstancedBoxItem[] = [];
    for (let k = 0; k < arcSegments; k += 1) {
      const a0 = k * arcDelta;
      const a1 = a0 + arcDelta;
      const am = (a0 + a1) / 2;
      const chord = 2 * arcRadius * Math.sin(arcDelta / 2) + 0.08;
      const mx = CORNER_CX + arcRadius * Math.cos(am);
      const mz = CORNER_CZ + arcRadius * Math.sin(am);
      const rotY = Math.atan2(-Math.cos(am), -Math.sin(am));
      // 弧形玻璃幕墙
      addBox(group, glassBlueMat, chord, 15.3, 0.32, mx, 4.95, mz, rotY);
      // 中间香槟金腰线（居中于 12.6 m 横梃分格线）
      addBox(group, facadeWarm, chord + 0.02, 0.3, 0.44, mx, 12.45, mz, rotY);
      // 顶部深灰压顶带
      addBox(group, facadeDark, chord + 0.04, 0.55, 0.5, mx, 19.85, mz, rotY);
      // 底部深灰基座带
      addBox(group, facadeDark, chord + 0.04, 0.5, 0.48, mx, 4.92, mz, rotY);
    }
    // 弧形幕墙竖向分格（9 根）
    for (let k = 0; k <= arcSegments; k += 1) {
      const a = k * arcDelta;
      const mr = CORNER_R + 0.34;
      const rotY = Math.atan2(-Math.cos(a), -Math.sin(a));
      arcMullions.push({
        w: 0.24,
        h: 15.3,
        // 深度 0.26 使竖梃外缘止于 R+0.47，收在 LED 深色外框 (R+0.48) 之后避免穿插
        d: 0.26,
        x: CORNER_CX + mr * Math.cos(a),
        y: 12.6,
        z: CORNER_CZ + mr * Math.sin(a),
        ry: rotY,
      });
    }
    // 弧形幕墙横向分格（沿圆弧弦向；与玻璃贴图 4 层分格线 8.775 / 12.6 / 16.425 对齐）
    for (const ty of [8.775, 12.6, 16.425]) {
      const mr = CORNER_R + 0.32;
      for (let k = 0; k < arcSegments; k += 1) {
        const am = (k + 0.5) * arcDelta;
        const chord = 2 * mr * Math.sin(arcDelta / 2) + 0.1;
        arcMullions.push({
          w: chord,
          h: 0.14,
          d: 0.26,
          x: CORNER_CX + mr * Math.cos(am),
          y: ty,
          z: CORNER_CZ + mr * Math.sin(am),
          ry: Math.atan2(-Math.cos(am), -Math.sin(am)),
        });
      }
    }
    addInstancedBoxes(group, mullion, arcMullions);
    // 弧形幕墙竖梃亮铝鼻条（收在 LED 深色外框 R+0.48 以内，增强弧形受光棱线）
    const arcTrim: InstancedBoxItem[] = [];
    for (let k = 0; k <= arcSegments; k += 1) {
      const a = k * arcDelta;
      const ar = CORNER_R + 0.465;
      arcTrim.push({
        w: 0.26,
        h: 15.0,
        d: 0.02,
        x: CORNER_CX + ar * Math.cos(a),
        y: 12.6,
        z: CORNER_CZ + ar * Math.sin(a),
        ry: Math.atan2(-Math.cos(a), -Math.sin(a)),
      });
    }
    addInstancedBoxes(group, metalLight, arcTrim);

    // 弧形巨型 LED 商业屏（约 76° 弧段、宽约 26 m × 高约 10.2 m）
    const ledA0 = 0.12;
    const ledA1 = 1.44;
    const ledY0 = 6.35;
    const ledY1 = 16.55;
    // 深色金属外框（比屏幕更大一圈）
    const frameGeometry = buildArcStrip(
      CORNER_R + 0.48,
      ledA0 - 0.035,
      ledA1 + 0.035,
      ledY0 - 0.3,
      ledY1 + 0.3,
      20,
    );
    const frameMesh = new THREE.Mesh(frameGeometry, metalDark);
    frameMesh.castShadow = false;
    frameMesh.receiveShadow = false;
    frameMesh.userData.preserveShadows = true;
    group.add(frameMesh);

    // LED 巨幕凹嵌边框肋条：上下边带 2×24 段 + 两侧竖肋（贴在深色外框面层，收在屏幕面之后）
    const bezelRibs: InstancedBoxItem[] = [];
    const bezelR = CORNER_R + 0.52;
    const bezelSegAngle = (ledA1 - ledA0) / 24;
    for (let k = 0; k < 24; k += 1) {
      const am = ledA0 + (k + 0.5) * bezelSegAngle;
      const ry = Math.atan2(-Math.cos(am), -Math.sin(am));
      const rw = 2 * bezelR * Math.sin(bezelSegAngle / 2) * 0.62;
      for (const by of [ledY0 - 0.16, ledY1 + 0.16]) {
        bezelRibs.push({
          w: rw,
          h: 0.24,
          d: 0.1,
          x: CORNER_CX + bezelR * Math.cos(am),
          y: by,
          z: CORNER_CZ + bezelR * Math.sin(am),
          ry,
        });
      }
    }
    for (const ba of [ledA0 - 0.02, ledA1 + 0.02]) {
      const br = CORNER_R + 0.53;
      bezelRibs.push({
        w: 0.14,
        h: 10.66,
        d: 0.1,
        x: CORNER_CX + br * Math.cos(ba),
        y: (ledY0 + ledY1) / 2,
        z: CORNER_CZ + br * Math.sin(ba),
        ry: Math.atan2(-Math.cos(ba), -Math.sin(ba)),
      });
    }
    addInstancedBoxes(group, metalLight, bezelRibs);

    // 2× DPI 弧形 LED 巨幕（4096×1536；noMerge 独立网格，不进入跨地标图集降采样）
    const ledTex = createSrgbCanvasTexture(4096, 1536, drawLedWallCanvas);
    const ledMat = new THREE.MeshStandardMaterial({
      color: ledTex ? 0xffffff : 0x2a4f7a,
      map: ledTex,
      emissive: ledTex ? 0xffffff : 0x1c3350,
      emissiveMap: ledTex,
      emissiveIntensity: GLOW.led.day,
      roughness: 0.32,
      metalness: 0.08,
      side: THREE.FrontSide,
    });
    ledMat.userData.signage = true;
    attachGlowHook(ledMat, GLOW.led.day, GLOW.led.golden, GLOW.led.dusk);
    const ledGeometry = buildArcStrip(CORNER_R + 0.62, ledA0, ledA1, ledY0, ledY1, 24);
    const ledMesh = new THREE.Mesh(ledGeometry, ledMat);
    ledMesh.castShadow = false;
    ledMesh.receiveShadow = false;
    ledMesh.userData.noMerge = true;
    ledMesh.userData.preserveShadows = true;
    group.add(ledMesh);
    // 屏幕底部弧形香槟金描边灯带
    const ledTrimGeometry = buildArcStrip(CORNER_R + 0.66, ledA0, ledA1, ledY0 - 0.38, ledY0 - 0.3, 24);
    const ledTrim = new THREE.Mesh(ledTrimGeometry, trimGlow);
    ledTrim.castShadow = false;
    ledTrim.receiveShadow = false;
    ledTrim.userData.preserveShadows = true;
    group.add(ledTrim);
  }

  /* ---------------- 南立面中部三层通高发光中庭（2F–4F）+ 主入口雨棚 + 旗舰店招牌带 ---------------- */
  function buildAtrium(): void {
    const atriumW = 10.8;
    // 中庭底标高与幕墙横梃 (8.75 m) 对齐：8.75 → 19.85 共 3 层 × 3.7 m，行列与幕墙
    // 竖梃 / 横梃 (8.75 / 12.45 / 16.15 / 19.85) 严格对位；让出的 5.05–8.75 门厅带
    // 用于安放“人民商场”旗舰店巨幅灯箱横匾（高于雨棚顶 3.55 m），彻底消除雨棚 / 中庭遮挡。
    const y0 = 8.75;
    const atriumRows = 3;
    const h = 11.1;
    const yCenter = y0 + h / 2;
    const frontZ = 29.05;
    // 中庭玻璃正面（暖光内景贴图同时作为自发光贴图）
    addBox(group, atriumMat, atriumW, h, 0.2, 0, y0, frontZ);
    // 中庭两侧玻璃回折
    addBox(group, glassBlueMat, 0.16, h, 1.05, -atriumW / 2, y0, 28.55);
    addBox(group, glassBlueMat, 0.16, h, 1.05, atriumW / 2, y0, 28.55);
    // 顶部钢桁架檐口 + 底部石材基座
    addBox(group, facadeDark, atriumW + 0.7, 0.44, 0.64, 0, y0 + h - 0.02, frontZ);
    addBox(group, gold, atriumW + 0.8, 0.07, 0.68, 0, y0 + h + 0.42, frontZ);
    addBox(group, facadeDark, atriumW + 0.7, 0.34, 0.72, 0, y0 - 0.07, frontZ);
    // 中庭竖向金属竖梃（8 开间，与贴图 8 列对齐）
    const atriumFins: InstancedBoxItem[] = [];
    for (let i = 0; i <= 8; i += 1) {
      const x = -atriumW / 2 + (i / 8) * atriumW;
      const outer = i === 0 || i === 8;
      atriumFins.push({ w: outer ? 0.26 : 0.1, h: h - 0.3, d: outer ? 0.34 : 0.24, x, y: yCenter, z: frontZ + 0.14 });
    }
    // 中庭横向横梃（3 层，与贴图行线及幕墙 8.75 / 12.45 / 16.15 / 19.85 横梃对齐）
    for (let i = 0; i <= atriumRows; i += 1) {
      const ly = y0 + (i / atriumRows) * h;
      const edge = i === 0 || i === atriumRows;
      atriumFins.push({
        w: atriumW + 0.3,
        h: edge ? 0.24 : 0.13,
        d: 0.28,
        x: 0,
        y: ly,
        z: frontZ + 0.14,
      });
    }
    addInstancedBoxes(group, mullion, atriumFins);
    // 中庭底部暖光灯带（入口上方指引）
    addBox(group, lampGlow, atriumW - 0.8, 0.06, 0.14, 0, y0 + 0.25, frontZ + 0.3);
    // 中庭外覆高反射玻璃薄片：借环境贴图映出天空 / 暮色，中庭内景保留纵深与暖光
    const atriumSheenMat = new THREE.MeshStandardMaterial({
      color: 0xa8cfe6,
      metalness: 0.9,
      roughness: 0.08,
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
    });
    const atriumSheen = new THREE.Mesh(new THREE.PlaneGeometry(atriumW - 0.16, h - 0.16), atriumSheenMat);
    atriumSheen.position.set(0, yCenter, frontZ + 0.106);
    atriumSheen.castShadow = false;
    atriumSheen.receiveShadow = false;
    atriumSheen.userData.preserveShadows = true;
    group.add(atriumSheen);

    // 旗舰店“人民商场”巨幅灯箱横匾（11.0×2.4 m）：雨棚顶 (3.62) 与中庭基座底 (8.68) 之间、
    // 2F 玻璃幕墙之前，面板 y 4.60–7.00 / z 28.58。已按 SE 机位 (540,28,802) 做射线遮挡测试：
    // 全面板 0 像素被雨棚 / 中庭基座 / 立柱遮挡；旧高位机位 (480,24,790) 遮挡线 8.03/1.02 亦全程可见。
    // 背板 (28.30–28.54) 位于幕墙竖梃 (≤28.40)、横梃 (≤28.435) 与金腰线 (≤28.50) 之前，
    // 金框止于 28.57，灯箱面 28.58 领先 1 cm，各层错开无共面闪烁；两侧金框柱包住 1F 壁柱顶部。
    addBox(group, facadeDark, 11.3, 2.56, 0.24, 0, 4.52, 28.42);
    addBox(group, gold, 11.56, 0.08, 0.28, 0, 7.08, 28.43);
    addBox(group, gold, 11.56, 0.08, 0.28, 0, 4.44, 28.43);
    for (const sx of [-5.67, 5.67]) {
      addBox(group, gold, 0.22, 2.72, 0.26, sx, 4.44, 28.42);
    }
    // 旗舰横匾外框立体收边：亮铝滴水檐线 + 上下挑檐 + 外侧收边竖条（与金框 / 灯箱面错层）
    addBox(group, metalLight, 11.92, 0.08, 0.42, 0, 7.16, 28.42);
    addBox(group, metalLight, 11.92, 0.08, 0.42, 0, 4.34, 28.42);
    for (const sx of [-5.88, 5.88]) {
      addBox(group, metalLight, 0.08, 2.66, 0.34, sx, 4.5, 28.42);
    }
    // 旗舰横匾悬挂支架：上部钢横梁 + 5 根亮铝吊杆 + 鎏金吊耳 / 深灰抱箍
    addBox(group, metalDark, 10.9, 0.12, 0.18, 0, 8.3, 28.4);
    for (const hx of [-4.7, -2.35, 0, 2.35, 4.7]) {
      addBox(group, metalLight, 0.06, 1.06, 0.08, hx, 7.24, 28.42);
      addBox(group, gold, 0.16, 0.1, 0.14, hx, 7.24, 28.42);
      addBox(group, metalDark, 0.16, 0.1, 0.2, hx, 8.22, 28.42);
    }
    addLightboxPlane(group, createFlagshipFasciaTexture(), 11.0, 2.4, 0, 5.8, 28.58, 0, 0x8a1f22);

    // 主入口玻璃雨棚（位于中庭正下方，覆盖 人民商场 与相邻门面）
    const canopyDepth = 2.55;
    const canopyCenterZ = 28.15 + canopyDepth / 2; // 29.425
    addBox(group, glassBlueMat, 11.4, 0.1, canopyDepth, 0, 3.32, canopyCenterZ);
    // 钢结构边框（前沿 / 两侧 / 后沿）
    addBox(group, metalDark, 11.62, 0.24, 0.22, 0, 3.24, 28.15 + canopyDepth);
    addBox(group, metalDark, 11.62, 0.2, 0.18, 0, 3.26, 28.12);
    for (const sx of [-5.72, 5.72]) {
      addBox(group, metalDark, 0.22, 0.24, canopyDepth + 0.05, sx, 3.24, canopyCenterZ);
    }
    for (const rx of [-3.42, -1.71, 0, 1.71, 3.42]) {
      addBox(group, metalDark, 0.1, 0.14, canopyDepth - 0.1, rx, 3.32, canopyCenterZ);
    }
    // 前沿香槟金压边 + 雨棚底部三条暖光 LED 灯带
    addBox(group, gold, 11.7, 0.06, 0.06, 0, 3.49, 28.15 + canopyDepth + 0.12);
    for (const lz of [28.75, 29.4, 30.05]) {
      addBox(group, lampGlow, 10.2, 0.05, 0.14, 0, 3.2, lz);
    }
    // 雨棚入口立柱 + 柱础
    for (const cx of [-4.95, 4.95]) {
      const cz = 30.1;
      addCylinder(group, metalMid, 0.13, 0.16, 3.2, cx, GROUND, cz, 12);
      addCylinder(group, metalDark, 0.24, 0.28, 0.16, cx, GROUND, cz, 12);
      addBox(group, metalDark, 0.42, 0.2, 0.42, cx, GROUND + 3.05, cz);
      colliders.push(...rectColliders(cx, cz, 0.6, 0.6));
    }
    // 入口深色石材导流带
    addPavingInlay(stoneDark, 5.2, 2.2, 0, 29.7, 0.022);
  }

  /* ---------------- 一层商业橱窗门面（南侧 7 间 + 东侧 4 间） ---------------- */
  const southStores: StoreSpec[] = [
    { along: -36, brand: BRANDS.chowtaifook, anchor: true },
    { along: -27, brand: BRANDS.luckin },
    { along: -18, brand: BRANDS.kfc },
    { along: -9, brand: BRANDS.watsons },
    { along: 0, brand: BRANDS.renmin, flagship: true },
    { along: 9, brand: BRANDS.cinema },
    { along: 18, brand: BRANDS.xiaomi },
  ];
  const eastStores: StoreSpec[] = [
    { along: -24, brand: BRANDS.lining },
    { along: -15, brand: BRANDS.chinagold },
    { along: -6, brand: BRANDS.foodcourt },
    { along: 3, brand: BRANDS.huawei },
  ];
  const canopyMats = new Map<string, THREE.MeshStandardMaterial>();
  for (const spec of southStores) addStorefront(spec, 'south');
  for (const spec of eastStores) addStorefront(spec, 'east');

  /* ---------------- 西端主力店“周大福” 10.6×2.2 m 巨型招牌带（与人民商场旗舰横匾同规格） ---------------- */
  {
    // 面板 x -40.68…-30.08（中心 -35.38）、y 5.00–7.20、z 28.58；外框 x -40.96…-29.80（收在建筑西缘
    // x = -41 之内 4 cm）、y 4.84–7.36。底边 4.84 与相邻门头灯箱上沿齐平；背板 y 4.90–7.28
    // 底边藏在金框之后并比 1F/2F 深灰檐口底面 (4.92) 低 2 cm，避免底面共面；
    // 背板 (28.30–28.54) / 金框 (28.29–28.57) / 灯箱面 (28.58) 逐层错开无共面。
    const cx = -35.38;
    addBox(group, facadeDark, 10.9, 2.38, 0.24, cx, 4.9, 28.42);
    addBox(group, gold, 11.16, 0.08, 0.28, cx, 7.28, 28.43);
    addBox(group, gold, 11.16, 0.08, 0.28, cx, 4.84, 28.43);
    for (const sx of [cx - 5.47, cx + 5.47]) {
      addBox(group, gold, 0.22, 2.52, 0.26, sx, 4.84, 28.42);
    }
    // 周大福横匾上檐滴水线脚 + 下沿托边（亮铝收口，不越建筑西缘 x = -41）
    addBox(group, metalLight, 10.96, 0.08, 0.42, cx, 7.36, 28.42);
    addBox(group, metalLight, 10.96, 0.08, 0.42, cx, 4.76, 28.42);
    addLightboxPlane(group, createChowTaiFookFasciaTexture(), 10.6, 2.2, cx, 6.1, 28.58, 0, 0x8a1f22);
  }

  function canopyMaterial(spec: BrandSpec): THREE.MeshStandardMaterial {
    const key = spec.id;
    let mat = canopyMats.get(key);
    if (!mat) {
      mat = palette.standard(`hub-canopy-${key}`, { color: spec.canopy, roughness: 0.52, metalness: 0.22 });
      canopyMats.set(key, mat);
    }
    return mat;
  }

  function addLightboxPlane(
    parent: THREE.Object3D,
    texture: THREE.CanvasTexture | null,
    width: number,
    height: number,
    x: number,
    yCenter: number,
    z: number,
    rotationY = 0,
    fallbackColor = 0xb32426,
  ): THREE.Mesh {
    const material = new THREE.MeshStandardMaterial({
      // 漫反射压到 0.5×（0xbdbdbd）：午后强光直射下仍保持品牌底色饱和，不把灯箱洗成粉白；
      // 傍晚起由 emissiveIntensity 斜坡（0.42 → 1.38 → 1.9）接管亮度
      color: texture ? 0xbdbdbd : fallbackColor,
      map: texture,
      emissive: texture ? 0xffffff : 0x2a1414,
      emissiveMap: texture,
      emissiveIntensity: LIGHTBOX_MARKER,
      roughness: 0.45,
      metalness: 0.05,
    });
    material.userData.signage = true;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), material);
    mesh.position.set(x, yCenter, z);
    if (rotationY !== 0) mesh.rotation.y = rotationY;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.userData.signage = true;
    mesh.userData.preserveShadows = true;
    parent.add(mesh);
    return mesh;
  }

  /** 屋顶 / 雨棚 / 标识塔发光字（镂空 channel letters，统一合批为单一泛光图集）。 */
  function addChannelPlane(
    parent: THREE.Object3D,
    text: string,
    subtitle: string,
    width: number,
    height: number,
    x: number,
    yCenter: number,
    z: number,
    rotationY = 0,
  ): THREE.Mesh {
    // 2× DPI 镂空发光字画布（宽度 ≥ 8 m 的屋顶招牌 4096 px，其余 2048 px）
    const widthPx = width >= 8 ? 4096 : 2048;
    const heightPx = Math.max(192, Math.round((widthPx * height) / width));
    const texture = createChannelLetterTexture(text, subtitle, '#f5f2c4', widthPx, heightPx);
    const material = new THREE.MeshStandardMaterial({
      color: texture ? 0xffffff : 0xfff0c0,
      map: texture,
      transparent: true,
      roughness: 0.6,
      metalness: 0.05,
      emissive: 0xffffff,
      emissiveMap: texture,
      emissiveIntensity: CHANNEL_MARKER,
      side: THREE.FrontSide,
    });
    material.userData.signage = true;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), material);
    mesh.position.set(x, yCenter, z);
    if (rotationY !== 0) mesh.rotation.y = rotationY;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.userData.signage = true;
    mesh.userData.preserveShadows = true;
    parent.add(mesh);
    return mesh;
  }

  function addStorefront(spec: StoreSpec, face: 'south' | 'east'): void {
    const brandSpec = spec.brand;
    const store = new THREE.Group();
    if (face === 'south') {
      store.position.set(spec.along, GROUND, 28.02);
    } else {
      store.position.set(41.02, GROUND, spec.along);
      store.rotation.y = Math.PI / 2;
    }
    group.add(store);

    const bayW = 7.9;
    // 入口石材踏步
    addBox(store, stoneLight, bayW + 0.3, 0.16, 1.2, 0, 0, 0.78);
    addBox(store, stoneMid, bayW + 0.3, 0.18, 0.7, 0, 0, 1.42);
    // 通透橱窗玻璃（内景暖光自发光）
    addBox(store, glassShopMat, 6.9, 3.0, 0.14, 0, 0.26, 0.12);
    // 玻璃幕墙分格竖梃 / 横梃（crisp 细铝框）
    for (const gx of [-3.42, -2.28, -0.06, 2.25, 3.42]) {
      addBox(store, mullion, 0.1, 3.12, 0.2, gx, 0.22, 0.21);
    }
    addBox(store, mullion, 7.0, 0.13, 0.22, 0, 3.26, 0.21);
    addBox(store, mullion, 7.0, 0.14, 0.22, 0, 0.2, 0.21);
    // 玻璃门（右侧格）
    addBox(store, facadeDark, 1.8, 2.64, 0.1, 2.35, 0.32, 0.25);
    addBox(store, glassBlueMat, 1.56, 2.42, 0.08, 2.35, 0.43, 0.31);
    addBox(store, metalLight, 0.06, 0.5, 0.08, 1.74, 1.25, 0.36);
    if (spec.flagship) {
      // 旗舰店金色门套
      addBox(store, gold, 0.1, 2.72, 0.14, 1.42, 0.32, 0.3);
      addBox(store, gold, 2.0, 0.1, 0.14, 2.35, 3.02, 0.3);
    }

    // 现代金属雨棚（品牌色檐口 + 底部暖光灯带）；旗舰店门头由主入口玻璃雨棚覆盖，避免穿插
    if (!spec.flagship) {
      addBox(store, metalDark, bayW - 0.1, 0.12, 1.5, 0, 3.28, 0.95);
      addBox(store, canopyMaterial(brandSpec), bayW - 0.4, 0.1, 0.12, 0, 3.36, 1.72);
      addBox(store, gold, bayW - 0.34, 0.04, 0.16, 0, 3.46, 1.74);
      addBox(store, lampGlow, bayW - 1.3, 0.045, 0.12, 0, 3.2, 1.15);
      for (const sx of [-3.15, 3.15]) {
        const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 1.55, 6), metalDark);
        rod.position.set(sx, 3.38, 1.02);
        rod.rotation.x = -0.95;
        store.add(rod);
      }
      // 雨棚立体分格：底面横向次肋 + 外挑亮铝滴水边 + 端部香槟金封头
      for (const rx of [-3.0, -1.5, 0, 1.5, 3.0]) {
        addBox(store, metalLight, 0.08, 0.06, 1.34, rx, 3.22, 0.95);
      }
      addBox(store, metalLight, bayW - 0.24, 0.06, 0.16, 0, 3.29, 1.82);
      for (const ex of [-(bayW / 2 - 0.12), bayW / 2 - 0.12]) {
        addBox(store, gold, 0.12, 0.26, 0.2, ex, 3.26, 1.7);
      }
      // 雨棚品牌檐板竖向压条（4 道亮铝分格，强化斜视角檐口工艺感）
      for (const vx of [-2.55, -0.85, 0.85, 2.55]) {
        addBox(store, metalLight, 0.06, 0.11, 0.05, vx, 3.355, 1.79);
      }
    }

    // 招牌底板 + 品牌彩色灯箱（统一 1024×160 画布，合批为单一图集）；旗舰店（人民商场）
    // 与西端主力店（周大福）不设一层小灯箱，分别由雨棚上方 11.0×2.4 m / 10.6×2.2 m
    // 的巨型招牌带承接（见 buildAtrium 与 周大福 anchor super-fascia）
    if (!spec.flagship && !spec.anchor) {
      addBox(store, facadeDark, bayW + 0.05, 1.54, 0.3, 0, 3.36, 0.17);
      addBox(store, gold, bayW + 0.12, 0.06, 0.1, 0, 4.86, 0.45);
      // 灯箱高对比立体金框（左右立梃 + 上下收边，位于面板之后 / 四周错开无共面）
      for (const sx of [-3.94, 3.94]) {
        addBox(store, gold, 0.1, 1.46, 0.12, sx, 3.38, 0.3);
      }
      addBox(store, gold, 7.98, 0.08, 0.12, 0, 3.38, 0.3);
      addBox(store, gold, 7.98, 0.07, 0.12, 0, 4.73, 0.3);
      const lightboxTex = createLightboxTexture(brandSpec, false);
      // 灯箱放大至 7.7×1.203 m（与 1024×160 画布 6.4:1 严格同比），居中于底板 (局部 3.36–4.90)，
      // 上沿世界 4.84 m 收在 4.92 m 深色檐带之下（高位机位仅被檐带遮挡顶部 ≈0.08 m 背景边），
      // 下沿世界 3.64 m 紧贴品牌雨棚金色檐口 (3.62 m) 之上
      addLightboxPlane(store, lightboxTex, 7.7, 1.203, 0, 4.12, 0.345, 0, 0x8a1f22);
    }
  }

  // 一层深色壁柱（商店之间的分隔）+ 石材柱础 / 香槟金柱头
  for (const px of [-40.9, -31.55, -22.45, -13.35, -4.25, 4.85, 13.95, 22.4]) {
    addBox(group, facadeDark, 0.62, 4.82, 0.42, px, GROUND, 28.16);
    addBox(group, facadeDark, 0.74, 0.26, 0.5, px, GROUND, 28.17);
    addBox(group, facadeWarm, 0.74, 0.26, 0.5, px, GROUND + 4.58, 28.17);
    if (Math.abs(px) < 22) addBox(group, facadeWarm, 0.12, 4.82, 0.46, px, GROUND, 28.17);
  }
  // 东侧壁柱（最北端转角用弧墙收口：z = 10 对应弧起点）+ 石材柱础 / 香槟金柱头
  for (const pz of [-28.15, -19.55, -10.45, -1.35, 7.75]) {
    addBox(group, facadeDark, 0.42, 4.82, 0.62, 41.16, GROUND, pz);
    addBox(group, facadeDark, 0.5, 0.26, 0.74, 41.16, GROUND, pz);
    addBox(group, facadeWarm, 0.5, 0.26, 0.74, 41.16, GROUND + 4.58, pz);
    addBox(group, facadeWarm, 0.46, 4.82, 0.12, 41.17, GROUND, pz);
  }

  /* ---------------- 一层沿街竖向灯箱挑牌（黄金金店 / 茶饮烘焙 / 眼镜药房） ---------------- */
  {
    const bladeBrand = (spec: BrandSpec): BrandSpec => spec;
    const bladeSpecs = {
      gold: bladeBrand({
        id: 'blade-gold',
        name: '黄金金店',
        latin: 'GOLD JEWELRY',
        bg1: '#7a0d16',
        bg2: '#b81c22',
        fg: '#f5e9a8',
        accent: '#f5d05a',
        badge: '金',
        badgeBg: '#f5d05a',
        badgeFg: '#7a0d16',
        floor: '1F',
        style: 'gold',
        canopy: 0x9c1f24,
      }),
      bakery: bladeBrand({
        id: 'blade-bakery',
        name: '茶饮烘焙',
        latin: 'TEA & BAKERY',
        bg1: '#3a2212',
        bg2: '#8a4a1e',
        fg: '#f5f2d8',
        accent: '#f5cf6a',
        badge: '茶',
        badgeBg: '#f5cf6a',
        badgeFg: '#3a2212',
        floor: '1F',
        style: 'brand',
        canopy: 0x8a4a1e,
      }),
      optical: bladeBrand({
        id: 'blade-optical',
        name: '眼镜药房',
        latin: 'OPTICAL & PHARMACY',
        bg1: '#0e4a40',
        bg2: '#177a62',
        fg: '#f5f2d8',
        accent: '#a8f5e2',
        badge: '医',
        badgeBg: '#a8f5e2',
        badgeFg: '#0e4a40',
        floor: '1F',
        style: 'brand',
        canopy: 0x177a62,
      }),
    };
    const addBlade = (spec: BrandSpec, along: number, face: 'south' | 'east'): void => {
      const blade = new THREE.Group();
      if (face === 'south') {
        blade.position.set(along, GROUND, 28.0);
      } else {
        blade.position.set(41.0, GROUND, along);
        blade.rotation.y = Math.PI / 2;
      }
      group.add(blade);
      const bw = 0.66;
      const bh = 2.5;
      const yc = 3.32 - GROUND;
      // 深灰背板 + 香槟金双道收边 + 亮铝滴水压顶
      addBox(blade, facadeDark, bw + 0.16, bh + 0.16, 0.16, 0, yc - bh / 2 - 0.08, 0.42);
      addBox(blade, gold, bw + 0.22, 0.07, 0.22, 0, yc + bh / 2 + 0.02, 0.43);
      addBox(blade, gold, bw + 0.22, 0.07, 0.22, 0, yc - bh / 2 - 0.09, 0.43);
      for (const sx of [-(bw / 2 + 0.055), bw / 2 + 0.055]) {
        addBox(blade, gold, 0.07, bh + 0.22, 0.22, sx, yc - bh / 2 - 0.11, 0.43);
      }
      addBox(blade, metalLight, bw + 0.32, 0.06, 0.3, 0, yc + bh / 2 + 0.1, 0.44);
      // 侧挑挂架（锚固于壁柱 / 雨棚钢梁）
      addBox(blade, metalDark, 0.1, 0.1, 0.24, 0, yc + bh / 2 - 0.12, 0.28);
      addBox(blade, metalDark, 0.1, 0.1, 0.24, 0, yc - bh / 2 + 0.12, 0.28);
      addLightboxPlane(blade, createLightboxTexture(spec, true), bw, bh, 0, yc, 0.51, 0, 0x8a1f22);
    };
    addBlade(bladeSpecs.gold, -31.55, 'south');
    addBlade(bladeSpecs.bakery, -22.45, 'south');
    addBlade(bladeSpecs.optical, -13.35, 'south');
  }

  /* ---------------- 上层立面巨幅户外品牌喷绘广告牌（2× DPI 画布 / 铝塑板立体围框 / 零镜像） ---------------- */
  {
    const addGiantBillboard = (
      texture: THREE.CanvasTexture | null,
      width: number,
      height: number,
      centerAlong: number,
      yCenter: number,
      face: 'south' | 'east',
      fallbackColor: number,
    ): void => {
      const bb = new THREE.Group();
      if (face === 'south') {
        bb.position.set(centerAlong, 0, 28.7);
      } else {
        bb.position.set(41.76, 0, centerAlong);
        bb.rotation.y = Math.PI / 2;
      }
      group.add(bb);
      const border = 0.3;
      const frameW = width + border * 2;
      // 镀锌钢背板（暗色，位于喷绘布后 3 cm 阴影缝）
      addBox(bb, facadeDark, width + 0.16, height + 0.16, 0.12, 0, yCenter - height / 2 - 0.08, -0.02);
      // 铝塑板立体围框（暖粉米色，四边 0.3 m）
      addBox(bb, aluPanel, frameW, border, 0.24, 0, yCenter + height / 2, 0.02);
      addBox(bb, aluPanel, frameW, border, 0.24, 0, yCenter - height / 2 - border, 0.02);
      addBox(bb, aluPanelLight, border, height, 0.24, -(width / 2 + border / 2), yCenter - height / 2, 0.02);
      addBox(bb, aluPanelLight, border, height, 0.24, width / 2 + border / 2, yCenter - height / 2, 0.02);
      // 顶部亮铝滴水檐线 + 底部托边
      addBox(bb, metalLight, frameW + 0.08, 0.07, 0.34, 0, yCenter + height / 2 + border - 0.02, 0.02);
      addBox(bb, metalLight, frameW + 0.08, 0.07, 0.34, 0, yCenter - height / 2 - border - 0.05, 0.02);
      // 香槟金内衬细边（围住喷绘布四边，前挑 3 cm）
      addBox(bb, gold, width + 0.04, 0.06, 0.18, 0, yCenter + height / 2 + 0.025, 0.08);
      addBox(bb, gold, width + 0.04, 0.06, 0.18, 0, yCenter - height / 2 - 0.085, 0.08);
      addBox(bb, gold, 0.06, height + 0.04, 0.18, -(width / 2 + 0.055), yCenter - height / 2 - 0.02, 0.08);
      addBox(bb, gold, 0.06, height + 0.04, 0.18, width / 2 + 0.055, yCenter - height / 2 - 0.02, 0.08);
      // 钢挂架（上下两排各 4 组，连接幕墙竖梃与背板）
      for (const bx of [-width * 0.38, -width * 0.14, width * 0.14, width * 0.38]) {
        addBox(bb, metalDark, 0.14, 0.16, 0.34, bx, yCenter + height * 0.28, -0.25);
        addBox(bb, metalDark, 0.14, 0.16, 0.34, bx, yCenter - height * 0.28 - 0.16, -0.25);
      }
      // 四角亮铝铆钉块
      for (const sx of [-(width / 2 + border / 2), width / 2 + border / 2]) {
        addBox(bb, metalLight, 0.12, 0.12, 0.05, sx, yCenter + height / 2 + border / 2 - 0.06, 0.145);
        addBox(bb, metalLight, 0.12, 0.12, 0.05, sx, yCenter - height / 2 - border / 2 - 0.06, 0.145);
      }
      const material = new THREE.MeshStandardMaterial({
        color: texture ? 0xbdbdbd : fallbackColor,
        map: texture,
        emissive: texture ? 0xffffff : 0x2a1414,
        emissiveMap: texture,
        emissiveIntensity: LIGHTBOX_MARKER,
        roughness: 0.58,
        metalness: 0.05,
      });
      material.userData.signage = true;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), material);
      mesh.position.set(0, yCenter, 0.056);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.userData.signage = true;
      mesh.userData.preserveShadows = true;
      bb.add(mesh);
    };
    // 南立面西段：黄金珠宝城（12.0 × 5.6 m）
    addGiantBillboard(createJewelryBillboardTexture(), 12.0, 5.6, -29.2, 15.55, 'south', 0x7a0d16);
    // 南立面东段上部：运动服饰城（13.0 × 3.3 m，避开时代影城竖招）
    addGiantBillboard(createSportsBillboardTexture(), 13.0, 3.3, 14.7, 16.9, 'south', 0x0a2f70);
    // 东立面北段：华为 · 荣耀 · OPPO 手机数码城（10.2 × 5.6 m）
    addGiantBillboard(createMobileBillboardTexture(), 10.2, 5.6, -21.3, 15.55, 'east', 0x0a2166);
    // 东立面南段上部：品牌男女装 · 连锁餐饮（18.6 × 3.56 m，避开肯德基竖招）
    addGiantBillboard(createFashionDiningBillboardTexture(), 18.6, 3.56, -2.5, 17.02, 'east', 0x2a1b24);
  }

  /* ---------------- 转角玻璃入口雨棚（东南主入口） ---------------- */
  {
    const entryR = 20.5;
    const entryX = CORNER_CX + entryR * Math.cos(Math.PI / 4);
    const entryZ = CORNER_CZ + entryR * Math.sin(Math.PI / 4);
    const canopy = new THREE.Group();
    canopy.position.set(entryX, GROUND, entryZ);
    canopy.rotation.y = Math.PI / 4;
    group.add(canopy);
    // 玻璃顶板 + 深灰钢结构边框横梁（后端贴附弧形幕墙）
    addBox(canopy, glassBlueMat, 13.4, 0.12, 6.0, 0, 5.16, 0.65);
    addBox(canopy, metalDark, 14.4, 0.22, 0.3, 0, 5.02, 3.78);
    addBox(canopy, metalDark, 14.4, 0.22, 0.3, 0, 5.02, -2.55);
    for (const bx of [-7.05, 7.05]) {
      addBox(canopy, metalDark, 0.3, 0.22, 6.5, bx, 5.02, 0.65);
    }
    for (const rx of [-4.6, -2.3, 0, 2.3, 4.6]) {
      addBox(canopy, metalDark, 0.14, 0.16, 6.2, rx, 5.1, 0.65);
    }
    // 雨棚底部暖光条形灯
    addBox(canopy, lampGlow, 11.8, 0.05, 0.42, 0, 4.96, 1.2);
    addBox(canopy, lampGlow, 11.8, 0.05, 0.18, 0, 4.96, 2.9);
    // 雨棚入口立柱 + 柱础（柱顶托板顶面 5.28 = 玻璃底面 5.16 以上，柱身与雨棚可靠衔接）
    for (const cx of [-5.6, 5.6]) {
      addCylinder(canopy, metalMid, 0.16, 0.19, 5.04, cx, 0, 2.6, 10);
      addCylinder(canopy, metalDark, 0.28, 0.32, 0.18, cx, 0, 2.6, 10);
      addBox(canopy, metalDark, 0.46, 0.24, 0.46, cx, 5.04, 2.6);
    }
    // 雨棚前沿深红底发光字招牌“飞跃时代广场”
    addBox(canopy, redBoardDeep, 12.8, 1.0, 0.2, 0, 4.98, 3.84);
    addBox(canopy, gold, 13.1, 0.08, 0.24, 0, 5.98, 3.84);
    addBox(canopy, gold, 13.1, 0.08, 0.24, 0, 4.9, 3.84);
    addBox(canopy, gold, 0.1, 1.16, 0.24, -6.44, 4.9, 3.84);
    addBox(canopy, gold, 0.1, 1.16, 0.24, 6.44, 4.9, 3.84);
    addBox(canopy, metalLight, 13.16, 0.07, 0.34, 0, 6.06, 3.84);
    addBox(canopy, trimGlow, 12.4, 0.04, 0.08, 0, 5.86, 3.94);
    addChannelPlane(canopy, '飞跃时代广场', '', 12.0, 0.8, 0, 5.48, 3.98, 0);
    // 立柱碰撞体（按绕 Y 旋转 π/4 变换到世界坐标）
    const c = Math.SQRT1_2;
    for (const lx of [-5.6, 5.6]) {
      const wx = entryX + lx * c + 2.6 * c;
      const wz = entryZ - lx * c + 2.6 * c;
      colliders.push(...rectColliders(wx, wz, 0.7, 0.7));
    }
  }

  /* ---------------- 屋顶巨幅发光字招牌框架 ---------------- */
  addRoofBillboard(-22.0, 27.4, 24.1, 0, 23.0, 3.25, '飞跃时代广场', 'FEIYUE TIMES PLAZA');
  addRoofBillboard(8.5, 27.35, 24.15, 0, 17.5, 3.25, '人民商场', 'RENMIN DEPARTMENT STORE');
  addRoofBillboard(32.3, 19.3, 24.05, Math.PI / 4, 17.0, 3.15, '飞跃时代广场', 'FEIYUE TIMES PLAZA');

  function addRoofBillboard(
    cx: number,
    cz: number,
    centerY: number,
    rotY: number,
    width: number,
    height: number,
    text: string,
    subtitle: string,
  ): void {
    const billboard = new THREE.Group();
    billboard.position.set(cx, centerY, cz);
    billboard.rotation.y = rotY;
    group.add(billboard);

    // 深红底板与香槟金边框
    addBox(billboard, redBoardDeep, width, height, 0.36, 0, -height / 2, 0);
    addBox(billboard, redBoard, width - 0.5, height - 0.6, 0.05, 0, -(height - 0.6) / 2, 0.2);
    addBox(billboard, gold, width + 0.5, 0.2, 0.44, 0, height / 2 - 0.05, 0);
    addBox(billboard, gold, width + 0.5, 0.2, 0.44, 0, -height / 2 - 0.15, 0);
    for (const side of [-1, 1]) {
      addBox(billboard, gold, 0.2, height + 0.4, 0.44, side * (width / 2 + 0.05), -height / 2 - 0.15, 0);
    }
    // 外框亮铝护角与顶部滴水檐线（增强轮廓受光与投影层次）
    addBox(billboard, metalLight, width + 0.66, 0.09, 0.5, 0, height / 2 + 0.13, 0);
    for (const side of [-1, 1]) {
      addBox(billboard, metalLight, 0.34, 0.34, 0.5, side * (width / 2 + 0.05), height / 2 - 0.1, 0);
      addBox(billboard, metalLight, 0.34, 0.34, 0.5, side * (width / 2 + 0.05), -height / 2 - 0.12, 0);
    }
    // 内圈暖色 LED 轮廓灯带
    addBox(billboard, trimGlow, width - 0.9, 0.05, 0.06, 0, height / 2 - 0.28, 0.23);
    addBox(billboard, trimGlow, width - 0.9, 0.05, 0.06, 0, -height / 2 + 0.24, 0.23);
    // 发光字（channel letters）
    addChannelPlane(billboard, text, subtitle, width - 0.9, height - 0.55, 0, 0.04, 0.24, 0);

    // 屋顶钢支架：立柱顶端嵌入背板 3 cm、底端落入屋面 1 cm；斜撑与上下弦杆与背板背面相抵
    const bottomWorld = centerY - height / 2;
    const supportH = bottomWorld - FLOOR_TOP_Y;
    if (supportH > 0.1) {
      const truss: InstancedBoxItem[] = [];
      const posts = 5;
      for (let i = 0; i < posts; i += 1) {
        const lx = -width / 2 + 1.6 + (i * (width - 3.2)) / (posts - 1);
        // 柱身 +0.04 补足嵌入量：顶 = -h/2 + 0.03，底 = -h/2 - supportH - 0.01
        truss.push({ w: 0.24, h: supportH + 0.04, d: 0.24, x: lx, y: -height / 2 - supportH / 2 + 0.01, z: -0.28 });
        truss.push({ w: 0.14, h: supportH * 1.12, d: 0.14, x: lx + 1.2, y: -height / 2 - supportH / 2 + 0.01, z: -0.24, rz: 0.42 });
      }
      truss.push({ w: width - 2.4, h: 0.16, d: 0.16, x: 0, y: -height / 2 - 0.08, z: -0.26 });
      truss.push({ w: width - 2.4, h: 0.16, d: 0.16, x: 0, y: -height / 2 - supportH + 0.08, z: -0.26 });
      addInstancedBoxes(billboard, metalDark, truss);
    }
  }

  /* ---------------- 东立面竖向巨幅发光灯箱“人民商场” ---------------- */
  // 香槟金内框（四周立体收边，位于灯箱面之后 / 侧边错开）
  for (const sz of [-14.48, -12.32]) {
    addBox(group, gold, 0.16, 8.88, 0.14, 41.8, 11.86, sz);
  }
  addBox(group, gold, 0.16, 0.14, 2.3, 41.8, 11.86, -13.4);
  addBox(group, gold, 0.16, 0.14, 2.3, 41.8, 20.62, -13.4);
  addLightboxPlane(
    group,
    createLightboxTexture(BRANDS.renmin, true),
    2.0,
    8.6,
    41.84,
    16.3,
    -13.4,
    Math.PI / 2,
    0x8f1a1c,
  );

  /* ---------------- 立面竖向品牌霓虹灯箱 ---------------- */
  {
    // 南立面：时代影城（紫黑霓虹；背板止于 28.47，避开 28.49 的香槟金腰线共面）
    addBox(group, facadeDark, 1.72, 5.9, 0.14, 16.3, 9.05, 28.4);
    for (const sx of [15.54, 17.06]) {
      addBox(group, gold, 0.08, 5.72, 0.1, sx, 9.14, 28.44);
    }
    addBox(group, gold, 1.6, 0.09, 0.1, 16.3, 14.82, 28.44);
    addBox(group, gold, 1.6, 0.09, 0.1, 16.3, 9.09, 28.44);
    addLightboxPlane(
      group,
      createLightboxTexture(BRANDS.cinema, true),
      1.45,
      5.6,
      16.3,
      12.0,
      28.52,
      0,
      0x3a1055,
    );
    // 东立面：肯德基（红白金）
    addBox(group, facadeDark, 0.14, 5.9, 1.72, 41.52, 9.05, -4.6);
    for (const sz of [-5.36, -3.84]) {
      addBox(group, gold, 0.1, 5.72, 0.08, 41.56, 9.14, sz);
    }
    addBox(group, gold, 0.1, 0.09, 1.6, 41.56, 14.82, -4.6);
    addBox(group, gold, 0.1, 0.09, 1.6, 41.56, 9.09, -4.6);
    addLightboxPlane(
      group,
      createLightboxTexture(BRANDS.kfc, true),
      1.45,
      5.6,
      41.62,
      12.0,
      -4.6,
      Math.PI / 2,
      0xc8102e,
    );
  }

  /* ---------------- 东立面 2F 窗间横匾“运动服饰二楼” ---------------- */
  {
    // 2F 窗间净空：东立面两根古铜竖鳍内缘 z = -24.69 与 z = -18.51（净宽 6.18 m），
    // 横匾居中于 z = -21.6、面板 5.80×1.27 m（画布 1024×224 同比）→ 两侧各留 0.19 m 净距；
    // 背板 6.00 m → 各留 0.09 m，不与竖鳍 / 竖梃重叠；2F 玻璃分格 5.33–8.685 m，
    // 横匾 y 6.365–7.635（居中 7.0），面层 x = 41.51 位于竖梃 (41.40) / 金腰线 (41.49) 之前、竖鳍面 (41.67) 之后。
    addBox(group, facadeDark, 0.16, 1.5, 6.0, 41.4, 6.25, -21.6);
    addBox(group, gold, 0.18, 0.07, 6.0, 41.41, 7.75, -21.6);
    addBox(group, gold, 0.18, 0.07, 6.0, 41.41, 6.18, -21.6);
    // 横匾金色立梃与内收边（避开两侧古铜竖鳍 2 cm）
    for (const sz of [-24.62, -18.58]) {
      addBox(group, gold, 0.12, 1.48, 0.1, 41.45, 6.27, sz);
    }
    addBox(group, gold, 0.12, 0.08, 5.96, 41.45, 7.64, -21.6);
    addBox(group, gold, 0.12, 0.08, 5.96, 41.45, 6.27, -21.6);
    // 横匾悬挂吊杆（3 根，自横匾顶框挂至 2F 窗槛挑眉线底面 8.65）
    for (const hz of [-24.1, -21.6, -19.1]) {
      addBox(group, metalDark, 0.07, 0.83, 0.08, 41.44, 7.82, hz);
      addBox(group, metalLight, 0.14, 0.07, 0.16, 41.44, 8.58, hz);
    }
    addLightboxPlane(
      group,
      createLightboxTexture(BRANDS.sportsfloor, false, 224),
      5.8,
      1.27,
      41.51,
      7.0,
      -21.6,
      Math.PI / 2,
      0x163a86,
    );
  }

  /* ---------------- 广场入口落地标识塔（飞跃时代广场 · 人民商场） ---------------- */
  {
    const pylon = new THREE.Group();
    pylon.position.set(-38.5, GROUND, 38.6);
    group.add(pylon);
    addBox(pylon, stoneMid, 3.1, 0.45, 1.2, 0, 0, 0);
    addBox(pylon, facadeDark, 2.5, 6.4, 0.5, 0, 0.45, 0);
    addBox(pylon, redBoardDeep, 2.56, 1.0, 0.56, 0, 6.85, 0);
    addBox(pylon, gold, 2.66, 0.09, 0.6, 0, 6.8, 0);
    addBox(pylon, gold, 2.66, 0.09, 0.6, 0, 7.82, 0);
    // 标识塔灯箱 / 发光字金色内收边（立体框线，不与灯箱面共面）
    for (const sx of [-1.0, 1.0]) {
      addBox(pylon, gold, 0.08, 5.94, 0.08, sx, 0.73, 0.29);
    }
    addBox(pylon, gold, 2.08, 0.1, 0.08, 0, 0.63, 0.29);
    addBox(pylon, gold, 2.08, 0.1, 0.08, 0, 6.67, 0.29);
    for (const sx of [-1.31, 1.31]) {
      addBox(pylon, gold, 0.06, 1.0, 0.6, sx, 6.85, 0);
    }
    addBox(pylon, trimGlow, 2.3, 0.04, 0.08, 0, 7.72, 0.3);
    const pylonBrand: BrandSpec = {
      ...BRANDS.renmin,
      id: 'pylon',
      name: '飞跃时代广场',
      latin: 'FEIYUE TIMES PLAZA',
      badge: 'FY',
      style: 'gold',
    };
    addLightboxPlane(pylon, createLightboxTexture(pylonBrand, true), 1.78, 5.9, 0, 3.7, 0.3, 0, 0x961a1c);
    addChannelPlane(pylon, '人民商场', '', 2.0, 0.7, 0, 7.35, 0.3, 0);
    colliders.push(...rectColliders(-38.5, 38.6, 3.2, 1.4));
  }

  /* ---------------- 商业前广场：花坛、非机动车停车区、路灯、导视 ---------------- */
  const planters: Array<[number, number, number, number]> = [
    [-44.5, 34, 7, 4.4],
    [9, 35, 9, 4.4],
    [49, 30, 4.4, 7],
    [48.5, -30, 5.6, 3.6],
    [-22, 36.2, 6.4, 3.2],
    [31.5, 36.4, 5.6, 3.0],
  ];
  for (const [px, pz, pw, pd] of planters) {
    constructPlanter(px, pz, pw, pd);
    colliders.push(...rectColliders(px, pz, pw + 0.2, pd + 0.2));
  }

  function constructPlanter(px: number, pz: number, pw: number, pd: number): void {
    const planter = new THREE.Group();
    planter.position.set(px, GROUND, pz);
    group.add(planter);
    // 花坛深色花岗岩围边压条（前广场铺装收口，0 新增碰撞体）
    for (const sz of [-(pd / 2 + 0.27), pd / 2 + 0.27]) {
      addBox(planter, stoneDark, pw + 0.56, 0.035, 0.18, 0, 0, sz);
    }
    for (const sx of [-(pw / 2 + 0.27), pw / 2 + 0.27]) {
      addBox(planter, stoneDark, 0.18, 0.035, pd + 0.36, sx, 0, 0);
    }
    addBox(planter, stoneLight, pw, 0.5, pd, 0, 0, 0);
    // 分层压顶：暗色阴影凹带 + 浅石挑沿 + 鎏金嵌条
    addBox(planter, stoneDark, pw + 0.02, 0.09, pd + 0.02, 0, 0.33, 0);
    addBox(planter, stoneMid, pw + 0.08, 0.1, pd + 0.08, 0, 0.42, 0);
    for (const sz of [-(pd / 2 + 0.09), pd / 2 + 0.09]) {
      addBox(planter, stoneLight, pw + 0.28, 0.075, 0.1, 0, 0.445, sz);
    }
    for (const sx of [-(pw / 2 + 0.09), pw / 2 + 0.09]) {
      addBox(planter, stoneLight, 0.1, 0.075, pd + 0.08, sx, 0.445, 0);
    }
    for (const sz of [-(pd / 2 - 0.02), pd / 2 - 0.02]) {
      addBox(planter, gold, pw + 0.06, 0.022, 0.045, 0, 0.52, sz);
    }
    for (const sx of [-(pw / 2 - 0.02), pw / 2 - 0.02]) {
      addBox(planter, gold, 0.045, 0.022, pd - 0.085, sx, 0.52, 0);
    }
    addBox(planter, soil, pw - 0.6, 0.12, pd - 0.6, 0, 0.5, 0);
    addBox(planter, hedge, pw - 1.0, 0.48, 0.55, 0, 0.56, pd / 2 - 0.6);
    addBox(planter, hedge, pw - 1.0, 0.48, 0.55, 0, 0.56, -pd / 2 + 0.6);
    addBox(planter, hedge, 0.55, 0.48, pd - 1.8, pw / 2 - 0.6, 0.56, 0);
    addBox(planter, hedge, 0.55, 0.48, pd - 1.8, -pw / 2 + 0.6, 0.56, 0);
    // 二层修剪绿篱（内收细带，形成阶梯绿篱轮廓）
    addBox(planter, hedge, pw - 1.3, 0.16, 0.34, 0, 1.04, pd / 2 - 0.6);
    addBox(planter, hedge, pw - 1.3, 0.16, 0.34, 0, 1.04, -pd / 2 + 0.6);
    addBox(planter, hedge, 0.34, 0.16, pd - 2.4, pw / 2 - 0.6, 1.04, 0);
    addBox(planter, hedge, 0.34, 0.16, pd - 2.4, -pw / 2 + 0.6, 1.04, 0);
    // 花坛坐凳木饰面 + 角部暖色地埋灯
    addBox(planter, woodMat, pw * 0.56, 0.08, 0.42, 0, 0.54, pd / 2 - 0.2);
    addBox(planter, woodMat, 0.42, 0.08, pd * 0.56, pw / 2 - 0.2, 0.54, 0);
    for (const [ux, uz] of [
      [-pw / 2 + 0.35, pd / 2 - 0.35],
      [pw / 2 - 0.35, pd / 2 - 0.35],
      [-pw / 2 + 0.35, -pd / 2 + 0.35],
      [pw / 2 - 0.35, -pd / 2 + 0.35],
    ] as const) {
      addBox(planter, lampGlow, 0.16, 0.05, 0.16, ux, 0.5, uz);
    }
    const longAlongX = pw >= pd;
    for (let i = 0; i < 2; i += 1) {
      const offset = i === 0 ? -1 : 1;
      const tx = longAlongX ? offset * (pw * 0.24) : 0;
      const tz = longAlongX ? 0 : offset * (pd * 0.24);
      addCylinder(planter, trunk, 0.14, 0.22, 2.6, tx, 0.56, tz, 8);
      const seedBase = Math.round((px + 60) * 5 + (pz + 40) * 3 + i * 37);
      addFoliageCluster(planter, foliageCard, tx, 3.72, tz, { radius: 1.48, cards: 3, seed: seedBase });
      addFoliageCluster(planter, foliageCard, tx + 0.65, 3.1, tz + 0.3, { radius: 0.98, cards: 2, seed: seedBase + 13 });
      addFoliageCluster(planter, foliageCard, tx - 0.6, 3.22, tz - 0.3, { radius: 1.0, cards: 2, seed: seedBase + 29 });
    }
    // 花坛角部修剪灌木球
    addFoliageCluster(planter, foliageCard, pw / 2 - 1.3, 1.08, pd / 2 - 1.2, {
      radius: 0.6,
      cards: 2,
      seed: Math.round(px * 3 + pz * 5 + 700),
    });
    addFoliageCluster(planter, foliageCard, -pw / 2 + 1.3, 1.08, -pd / 2 + 1.2, {
      radius: 0.6,
      cards: 2,
      seed: Math.round(px * 3 + pz * 5 + 800),
    });
    // 丰富灌木层：补足四角 + 内缘低灌丛 + 乔木下层灌丛（复用 foliageCard 共享材质）
    const shrubSeeds = Math.round(px * 3 + pz * 5);
    addFoliageCluster(planter, foliageCard, pw / 2 - 1.25, 1.06, -pd / 2 + 1.2, {
      radius: 0.56,
      cards: 2,
      seed: shrubSeeds + 901,
    });
    addFoliageCluster(planter, foliageCard, -pw / 2 + 1.25, 1.06, pd / 2 - 1.2, {
      radius: 0.56,
      cards: 2,
      seed: shrubSeeds + 917,
    });
    for (let i = 0; i < 3; i += 1) {
      const f = (i - 1) * 0.5;
      const sx = longAlongX ? f * pw * 0.52 : -(pw / 2 - 1.05);
      const sz = longAlongX ? -(pd / 2 - 1.05) : f * pd * 0.5;
      addFoliageCluster(planter, foliageCard, sx, 0.92, sz, {
        radius: 0.46 + (i % 2) * 0.06,
        cards: 2,
        seed: shrubSeeds + 933 + i * 17,
      });
    }
    for (let i = 0; i < 2; i += 1) {
      const offset = i === 0 ? -1 : 1;
      const ux = longAlongX ? offset * (pw * 0.24) : 0.55;
      const uz = longAlongX ? 0.55 : offset * (pd * 0.24);
      addFoliageCluster(planter, foliageCard, ux, 0.98, uz, {
        radius: 0.58,
        cards: 2,
        seed: shrubSeeds + 977 + i * 23,
      });
    }
  }

  /* ---------------- 非机动车停车区（整齐停放电动车/自行车） ---------------- */
  // 双层石质路缘石（深灰花岗岩基座 + 浅花岗岩压顶）+ 角柱（0 新增碰撞体）
  const addBayCurb = (w: number, d: number, x: number, z: number): void => {
    addBox(group, stoneMid, w, 0.16, d, x, GROUND, z);
    addBox(group, stoneLight, w + 0.04, 0.035, d + 0.04, x, GROUND + 0.16, z);
  };
  const addBayBollard = (x: number, z: number): void => {
    addBox(group, stoneDark, 0.34, 0.42, 0.34, x, GROUND, z);
    addBox(group, stoneLight, 0.42, 0.07, 0.42, x, GROUND + 0.42, z);
  };
  // 东侧停车带（沿东立面，垂直于建筑停放）
  addBox(group, stoneDark, 5.0, 0.02, 22, 47.2, GROUND, -12.5);
  for (let i = 0; i <= 14; i += 1) {
    addBox(group, facadeLight, 4.6, 0.025, 0.1, 47.2, GROUND, -22.7 + i * 1.36);
  }
  addBayCurb(0.18, 22.36, 44.72, -12.5);
  addBayCurb(0.18, 22.36, 49.68, -12.5);
  addBayCurb(4.74, 0.18, 47.2, -23.55);
  addBayCurb(4.74, 0.18, 47.2, -1.45);
  for (const [bx, bz] of [
    [44.95, -23.3],
    [49.45, -23.3],
    [44.95, -1.7],
    [49.45, -1.7],
  ] as const) {
    addBayBollard(bx, bz);
  }
  // 南侧停车带（主立面西段）
  addBox(group, stoneDark, 13.2, 0.02, 4.6, -30.0, GROUND, 35.6);
  for (let i = 0; i <= 9; i += 1) {
    addBox(group, facadeLight, 0.1, 0.025, 4.2, -36.2 + i * 1.35, GROUND, 35.6);
  }
  addBayCurb(13.2, 0.18, -30.0, 33.26);
  addBayCurb(13.2, 0.18, -30.0, 37.94);
  addBayCurb(0.18, 4.44, -36.63, 35.6);
  addBayCurb(0.18, 4.44, -23.37, 35.6);
  for (const [bx, bz] of [
    [-36.35, 33.55],
    [-23.65, 33.55],
    [-36.35, 37.65],
    [-23.65, 37.65],
  ] as const) {
    addBayBollard(bx, bz);
  }
  // 南侧新增停车带（主立面东段，面向商场整齐停放）
  const eastBayX = 21.5;
  const eastBayZ = 34.9;
  addBox(group, stoneDark, 12.4, 0.02, 3.0, eastBayX, GROUND, eastBayZ);
  for (let i = 0; i <= 8; i += 1) {
    addBox(group, facadeLight, 0.1, 0.025, 2.6, 15.5 + i * 1.5, GROUND, eastBayZ);
  }
  addBayCurb(12.4, 0.18, eastBayX, 33.36);
  addBayCurb(12.4, 0.18, eastBayX, 36.44);
  addBayCurb(0.18, 2.86, 15.27, eastBayZ);
  addBayCurb(0.18, 2.86, 27.73, eastBayZ);
  for (const [bx, bz] of [
    [15.5, 33.65],
    [27.5, 33.65],
    [15.5, 36.15],
    [27.5, 36.15],
  ] as const) {
    addBayBollard(bx, bz);
  }
  // 停车区地面引导箭头
  for (let i = 0; i < 4; i += 1) {
    addBox(group, facadeWarm, 1.4, 0.026, 0.12, 18.5 + i * 2.75, GROUND, eastBayZ + 1.9);
  }

  const bikeColors = [0x8e3c34, 0x3d5870, 0x4a6b58, 0x6b6f73, 0xc3b08a, 0x3a3b3f, 0x7a4f5e, 0xc9573f, 0x2f7f8a];
  let bikeIndex = 0;
  // 东侧：面向东（+X），沿 Z 排布
  for (let i = 0; i < 14; i += 1) {
    const bz = -21.3 + i * 1.36;
    addBike(47.2, bz, 0, bikeColors[bikeIndex % bikeColors.length] ?? 0x3d5870);
    bikeIndex += 1;
  }
  // 南侧西段：面向南（+Z），沿 X 排布
  for (let i = 0; i < 8; i += 1) {
    const bx = -35.2 + i * 1.36;
    addBike(bx, 35.6, -Math.PI / 2, bikeColors[bikeIndex % bikeColors.length] ?? 0x3d5870);
    bikeIndex += 1;
  }
  // 南侧东段（新增）：面向北（-Z，朝商场），沿 X 排布
  for (let i = 0; i < 7; i += 1) {
    const bx = 16.25 + i * 1.5;
    addBike(bx, eastBayZ, Math.PI / 2, bikeColors[bikeIndex % bikeColors.length] ?? 0x3d5870);
    bikeIndex += 1;
  }
  colliders.push(...rectColliders(47.2, -12.5, 5.2, 22.2));
  colliders.push(...rectColliders(-30.0, 35.6, 13.4, 4.8));
  colliders.push(...rectColliders(eastBayX, eastBayZ, 12.6, 3.2));

  function addBike(x: number, z: number, rotY: number, colorHex: number): void {
    const bike = new THREE.Group();
    bike.position.set(x, GROUND, z);
    bike.rotation.y = rotY;
    group.add(bike);
    const bodyMat = palette.standard(`hub-bike-${colorHex.toString(16)}`, { color: colorHex, roughness: 0.52, metalness: 0.22 });
    // 车轮（前后）
    for (const wx of [-0.56, 0.56]) {
      const wheel = new THREE.Mesh(new THREE.TorusGeometry(0.26, 0.055, 5, 10), tireMat);
      wheel.position.set(wx, 0.38, 0);
      wheel.castShadow = true;
      bike.add(wheel);
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.08, 8), metalLight);
      hub.position.set(wx, 0.38, 0);
      hub.rotation.x = Math.PI / 2;
      bike.add(hub);
    }
    // 车身踏板与护板
    addBox(bike, bodyMat, 0.82, 0.26, 0.3, -0.05, 0.42, 0);
    addBox(bike, bodyMat, 0.44, 0.34, 0.26, -0.32, 0.62, 0);
    // 座垫
    addBox(bike, seatMat, 0.46, 0.12, 0.28, -0.28, 0.98, 0);
    // 前立管与车把
    const stem = addBox(bike, bodyMat, 0.11, 0.72, 0.12, 0.42, 0.6, 0);
    stem.rotation.z = -0.22;
    addBox(bike, metalDark, 0.08, 0.1, 0.62, 0.5, 1.24, 0);
    addBox(bike, metalDark, 0.06, 0.14, 0.16, 0.55, 1.16, 0.32);
    addBox(bike, metalDark, 0.06, 0.14, 0.16, 0.55, 1.16, -0.32);
    // 前车筐
    addBox(bike, metalMid, 0.34, 0.28, 0.4, 0.72, 0.82, 0);
    // 前灯
    const light = new THREE.Mesh(new THREE.SphereGeometry(0.07, 6, 5), lampGlow);
    light.position.set(0.64, 1.0, 0);
    bike.add(light);
  }

  // 非机动车停放区标识（东侧 + 南侧新停车带）
  const bikeSign = new THREE.Group();
  bikeSign.position.set(50.2, GROUND, -1.5);
  group.add(bikeSign);
  addCylinder(bikeSign, metalMid, 0.06, 0.08, 3.2, 0, 0, 0, 8);
  addBox(bikeSign, facadeDark, 0.12, 0.72, 3.3, 0, 2.7, 0);
  addTextPlane(bikeSign, '非机动车停放区', 3.1, 0.6, 0.1, 3.06, 0, Math.PI / 2, {
    background: '#2f4f63',
    color: '#f1ecd9',
    padding: 12,
    letterSpacing: 6,
    fontFamily: CJK_FONT,
    fontWeight: 700,
    fallbackColor: 0xf1ecd9,
    textureWidth: 1024,
    textureHeight: 200,
  });

  {
    const southSign = new THREE.Group();
    southSign.position.set(14.4, GROUND, 36.2);
    group.add(southSign);
    addCylinder(southSign, metalMid, 0.06, 0.08, 2.9, 0, 0, 0, 8);
    addBox(southSign, facadeDark, 2.9, 0.66, 0.12, 0.3, 2.45, 0);
    addTextPlane(southSign, '非机动车停放区', 2.7, 0.56, 0.3, 2.78, 0.08, 0, {
      background: '#2f4f63',
      color: '#f1ecd9',
      padding: 12,
      letterSpacing: 6,
      fontFamily: CJK_FONT,
      fontWeight: 700,
      fallbackColor: 0xf1ecd9,
      textureWidth: 1024,
      textureHeight: 200,
    });
    colliders.push(...rectColliders(14.4, 36.2, 0.5, 0.5));
  }

  // 前广场现代高杆路灯
  for (const [lx, lz] of [
    [-45, 39.4],
    [-22, 39.4],
    [-10, 39.4],
    [2, 39.4],
    [14, 39.4],
    [26, 39.4],
    [50.6, -22],
    [50.6, 6],
    [50.6, 24],
  ] as const) {
    const lamp = new THREE.Group();
    lamp.position.set(lx, GROUND, lz);
    group.add(lamp);
    addCylinder(lamp, stoneMid, 0.3, 0.38, 0.3, 0, 0, 0, 10);
    addCylinder(lamp, lampMetal, 0.1, 0.15, 7.4, 0, 0.3, 0, 10);
    addBox(lamp, lampMetal, 0.14, 0.14, 2.2, 0, 7.52, 0);
    addBox(lamp, lampGlow, 0.3, 0.08, 0.8, 0, 7.44, 0.7);
    addBox(lamp, lampGlow, 0.3, 0.08, 0.8, 0, 7.44, -0.7);
  }

  // 主入口中轴两侧庭院灯柱（低矮暖光）
  for (const bz of [32.6, 34.6, 36.6, 38.6]) {
    for (const bx of [-3.55, 3.55]) {
      const bollard = new THREE.Group();
      bollard.position.set(bx, GROUND, bz);
      group.add(bollard);
      addCylinder(bollard, metalDark, 0.15, 0.17, 0.12, 0, 0, 0, 10);
      addCylinder(bollard, lampMetal, 0.09, 0.1, 0.62, 0, 0.12, 0, 10);
      addCylinder(bollard, lampGlow, 0.075, 0.085, 0.16, 0, 0.74, 0, 10);
      addCylinder(bollard, metalDark, 0.1, 0.11, 0.06, 0, 0.9, 0, 10);
    }
  }

  // 转角前广场花箱与坐凳（分层压顶 + 鎏金嵌边 + 灌丛补植）
  for (const [sx, sz] of [
    [41.5, 33.5],
    [46, 28.5],
  ] as const) {
    // 深色花岗岩围边基座（前广场铺装收口）
    addBox(group, stoneDark, 2.86, 0.04, 2.86, sx, GROUND, sz, Math.PI / 4);
    addBox(group, stoneLight, 2.6, 0.55, 2.6, sx, GROUND, sz, Math.PI / 4);
    addBox(group, stoneMid, 2.76, 0.08, 2.76, sx, GROUND + 0.5, sz, Math.PI / 4);
    addBox(group, gold, 2.44, 0.025, 2.44, sx, GROUND + 0.58, sz, Math.PI / 4);
    addBox(group, hedge, 2.1, 0.4, 2.1, sx, GROUND + 0.55, sz, Math.PI / 4);
    addBox(group, hedge, 1.72, 0.16, 1.72, sx, GROUND + 0.93, sz, Math.PI / 4);
    const c = Math.SQRT1_2;
    const shrubSeed = Math.round(sx * 7 + sz * 11);
    for (const [fxs, fzs, rad, sd] of [
      [-0.62, -0.62, 0.58, 11],
      [0.62, -0.62, 0.5, 23],
      [-0.62, 0.62, 0.5, 37],
      [0.62, 0.62, 0.58, 53],
    ] as const) {
      const wx = sx + (fxs + fzs) * c;
      const wz = sz + (-fxs + fzs) * c;
      addFoliageCluster(group, foliageCard, wx, GROUND + 0.88, wz, { radius: rad, cards: 2, seed: shrubSeed + sd });
    }
  }

  /* ---------------- 前广场西南延伸庭院（Shot 10 左下前景）：深色花岗岩花坛 / 木条坐凳 / 石材嵌带 / 装饰柱 ---------------- */
  {
    // 地标台面 (z=40) 之外、世界街区底面 (y≈0.14) 的前广场西南象限原为空白铺装；
    // 在 spawn (482.78, 812.5) 净距 ≥15 m 的范围内布置西 / 东两座对称庭院：
    //   · 本地 x −20.2…−5.4 / z 42.6…57.2（西庭院）与 x 7.0…30.0 / z 42.6…58.2（东庭院），
    //     中央 x −5.4…+7.0 为 12.4 m 宽中轴步廊，全程留空（入场视线 + 行人穿行）；
    //   · 全部复用既有材质桶（stoneDark / stoneMid / gold / soil / hedge / trunk / woodMat /
    //     metalDark / lampGlow / foliageCard）→ 0 新增材质桶、0 新增合批网格；
    //   · 绿化一律用卡牌叶簇 (addFoliageCluster + foliageCard)，无任何球体 / 锥体几何。
    const courtBaseY = 0.02; // 池壁 / 台脚底面：低于地标台面 0.12 与世界底面 0.14，深入地下不悬空
    const BAND_DARK = 0.17; // 嵌带顶面绝对高度（高于世界底面 0.14 约 3 cm）
    const BAND_MID = 0.16;
    const BAND_GOLD = 0.18;
    const bandBox = (material: THREE.Material, w: number, d: number, x: number, z: number, top: number): void => {
      // 底面统一 0.10（埋入地面），逐类顶面错开 → 无共面、无 z-fighting
      const mesh = addBox(group, material, w, top - 0.1, d, x, 0.1, z);
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      mesh.userData.preserveShadows = true;
    };

    // 门槛过渡带：地标台面 (z=40) → 世界前广场（深色花岗岩 + 鎏金细线，横贯两座庭院）
    bandBox(stoneDark, 52.0, 0.36, 4.5, 41.55, BAND_DARK);
    bandBox(gold, 52.0, 0.12, 4.5, 42.0, BAND_GOLD);

    // 西庭院框线（本地 x −20.2…−5.4，z 42.6…57.2）
    bandBox(stoneDark, 14.8, 0.36, -12.8, 42.78, BAND_DARK);
    bandBox(stoneDark, 14.8, 0.36, -12.8, 57.02, BAND_DARK);
    bandBox(stoneDark, 0.36, 14.24, -20.02, 49.9, BAND_DARK);
    bandBox(stoneDark, 0.36, 14.24, -5.58, 49.9, BAND_DARK);
    bandBox(gold, 13.0, 0.12, -12.8, 43.3, BAND_GOLD);
    bandBox(gold, 13.0, 0.12, -12.8, 56.5, BAND_GOLD);
    bandBox(stoneMid, 0.8, 12.6, -12.8, 49.9, BAND_MID);
    bandBox(gold, 0.12, 12.2, -12.8, 49.9, BAND_GOLD);

    // 东庭院框线（本地 x 7.0…30.0，z 42.6…58.2）
    bandBox(stoneDark, 23.0, 0.36, 18.5, 42.78, BAND_DARK);
    bandBox(stoneDark, 23.0, 0.36, 18.5, 58.02, BAND_DARK);
    bandBox(stoneDark, 0.36, 14.88, 7.18, 50.4, BAND_DARK);
    bandBox(stoneDark, 0.36, 14.88, 29.82, 50.4, BAND_DARK);
    bandBox(gold, 20.6, 0.12, 18.5, 43.28, BAND_GOLD);
    bandBox(gold, 20.6, 0.12, 18.5, 57.5, BAND_GOLD);
    bandBox(stoneMid, 0.8, 14.88, 19.9, 50.4, BAND_MID);
    bandBox(gold, 0.12, 14.4, 19.9, 50.4, BAND_GOLD);
    bandBox(stoneMid, 12.14, 0.8, 13.43, 49.2, BAND_MID);
    bandBox(stoneMid, 9.34, 0.8, 24.97, 49.2, BAND_MID);

    function courtPlanter(px: number, pz: number, pw: number, pd: number, trees: number, seed: number): void {
      const bed = new THREE.Group();
      bed.position.set(px, 0, pz);
      group.add(bed);
      // 深色花岗岩池壁（0.02–0.56）+ 浅花岗岩压顶（0.50–0.60）+ 种植土（0.58–0.70）
      // 庭院铺装围边压条（深色花岗岩，贴地收口）
      for (const sz of [-(pd / 2 + 0.25), pd / 2 + 0.25]) {
        addBox(bed, stoneDark, pw + 0.52, 0.05, 0.16, 0, 0.1, sz);
      }
      for (const sx of [-(pw / 2 + 0.25), pw / 2 + 0.25]) {
        addBox(bed, stoneDark, 0.16, 0.05, pd + 0.34, sx, 0.1, 0);
      }
      addBox(bed, stoneDark, pw, 0.54, pd, 0, courtBaseY, 0);
      addBox(bed, stoneMid, pw + 0.1, 0.1, pd + 0.1, 0, 0.5, 0);
      // 分层压顶：浅花岗岩外挑眉沿 + 鎏金嵌条
      for (const sz of [-(pd / 2 + 0.07), pd / 2 + 0.07]) {
        addBox(bed, stoneLight, pw + 0.28, 0.075, 0.12, 0, 0.43, sz);
      }
      for (const sx of [-(pw / 2 + 0.07), pw / 2 + 0.07]) {
        addBox(bed, stoneLight, 0.12, 0.075, pd + 0.06, sx, 0.43, 0);
      }
      for (const sz of [-(pd / 2 + 0.02), pd / 2 + 0.02]) {
        addBox(bed, gold, pw + 0.085, 0.025, 0.045, 0, 0.6, sz);
      }
      for (const sx of [-(pw / 2 + 0.02), pw / 2 + 0.02]) {
        addBox(bed, gold, 0.045, 0.025, pd - 0.005, sx, 0.6, 0);
      }
      addBox(bed, soil, pw - 0.56, 0.12, pd - 0.56, 0, 0.58, 0);
      // 木质坐沿（南北长边，坐面高 0.66 ≈ 世界地面以上 0.52）
      addBox(bed, woodMat, pw * 0.54, 0.07, 0.42, 0, 0.59, pd / 2 - 0.21);
      addBox(bed, woodMat, pw * 0.54, 0.07, 0.42, 0, 0.59, -pd / 2 + 0.21);
      // 深绿修剪绿篱（池壁内侧环路）
      addBox(bed, hedge, pw - 0.9, 0.42, 0.5, 0, 0.66, pd / 2 - 0.62);
      addBox(bed, hedge, pw - 0.9, 0.42, 0.5, 0, 0.66, -pd / 2 + 0.62);
      addBox(bed, hedge, 0.5, 0.42, pd - 2.2, 0, 0.66, pw / 2 - 0.62);
      addBox(bed, hedge, 0.5, 0.42, pd - 2.2, 0, 0.66, -pw / 2 + 0.62);
      // 角部暖色地埋灯
      for (const [ux, uz] of [
        [-pw / 2 + 0.34, pd / 2 - 0.3],
        [pw / 2 - 0.34, pd / 2 - 0.3],
        [-pw / 2 + 0.34, -pd / 2 + 0.3],
        [pw / 2 - 0.34, -pd / 2 + 0.3],
      ] as const) {
        addBox(bed, lampGlow, 0.16, 0.05, 0.16, ux, 0.58, uz);
      }
      // 观赏小乔木：树干 + 卡牌叶簇（树冠中心 ≈ 3.24 m，总高 ≈ 4.5 m）
      for (let i = 0; i < trees; i += 1) {
        const stepX = trees <= 1 ? 0 : trees === 2 ? pw * 0.44 : pw * 0.26;
        const tx = (i - (trees - 1) / 2) * stepX;
        const tz = trees === 1 ? 0 : i % 2 === 0 ? 0.16 : -0.16;
        addCylinder(bed, trunk, 0.1, 0.16, 2.3, tx, 0.66, tz, 7);
        addFoliageCluster(bed, foliageCard, tx, 3.24, tz, { radius: 1.26, cards: 3, seed: seed + i * 37 });
        addFoliageCluster(bed, foliageCard, tx + 0.52, 2.8, tz + 0.26, { radius: 0.86, cards: 2, seed: seed + i * 37 + 11 });
        addFoliageCluster(bed, foliageCard, tx - 0.5, 2.88, tz - 0.24, { radius: 0.88, cards: 2, seed: seed + i * 37 + 23 });
      }
      // 低矮灌木叶簇点缀于绿篱内侧（卡牌，无球体）
      const shrubs = Math.max(2, Math.round(pw / 1.9));
      for (let i = 0; i < shrubs; i += 1) {
        const f = shrubs === 1 ? 0 : i / (shrubs - 1) - 0.5;
        addFoliageCluster(bed, foliageCard, f * (pw - 2.1), 1.12, (i % 2 === 0 ? 1 : -1) * (pd / 2 - 0.66), {
          radius: 0.52,
          cards: 2,
          seed: seed + 300 + i * 13,
        });
      }
      // 四角灌丛补植（丰富绿篱转角层次，纯卡牌叶簇）
      for (const [cx0, cz0, radius, seedOff] of [
        [pw / 2 - 1.05, pd / 2 - 0.95, 0.52, 511],
        [-pw / 2 + 1.05, -pd / 2 + 0.95, 0.52, 523],
        [pw / 2 - 1.05, -pd / 2 + 0.95, 0.48, 541],
        [-pw / 2 + 1.05, pd / 2 - 0.95, 0.48, 557],
      ] as const) {
        addFoliageCluster(bed, foliageCard, cx0, 1.02, cz0, {
          radius,
          cards: 2,
          seed: seed + seedOff,
        });
      }
      colliders.push(...rectColliders(px, pz, pw + 0.12, pd + 0.12));
    }

    function courtBench(px: number, pz: number, rotY: number): void {
      const bench = new THREE.Group();
      bench.position.set(px, 0, pz);
      bench.rotation.y = rotY;
      group.add(bench);
      const len = 1.9;
      // 深色钢腿架 + 靠背立柱
      for (const lx of [-len / 2 + 0.26, len / 2 - 0.26]) {
        addBox(bench, metalDark, 0.09, 0.52, 0.58, lx, courtBaseY, 0);
        addBox(bench, metalDark, 0.07, 0.52, 0.07, lx, 0.54, -0.27);
      }
      // 木条坐面（4 条板条）+ 木条靠背（3 条板条）
      for (const sz of [-0.21, -0.07, 0.07, 0.21]) {
        addBox(bench, woodMat, len, 0.05, 0.115, 0, 0.54, sz);
      }
      for (const by of [0.66, 0.8, 0.94]) {
        addBox(bench, woodMat, len, 0.1, 0.045, 0, by, -0.32);
      }
      const alongX = Math.abs(Math.cos(rotY)) > 0.5;
      colliders.push(...rectColliders(px, pz, alongX ? len + 0.06 : 0.68, alongX ? 0.68 : len + 0.06));
    }

    function courtBollard(px: number, pz: number): void {
      const post = new THREE.Group();
      post.position.set(px, 0, pz);
      group.add(post);
      addCylinder(post, stoneDark, 0.2, 0.24, 0.14, 0, courtBaseY, 0, 10); // 石质柱础 0.02–0.16
      addCylinder(post, metalDark, 0.115, 0.145, 0.6, 0, 0.16, 0, 10); // 深色金属柱身 0.16–0.76
      addCylinder(post, gold, 0.145, 0.152, 0.08, 0, 0.7, 0, 10); // 鎏金饰环 0.70–0.78
      addCylinder(post, metalDark, 0.09, 0.155, 0.08, 0, 0.78, 0, 10); // 锥台柱帽 0.78–0.86
      addCylinder(post, lampGlow, 0.05, 0.055, 0.06, 0, 0.86, 0, 8); // 顶部暖光灯芯 0.86–0.92
    }

    // 六座深色花岗岩花坛（世界中心 = 本地 + (480.18, 741.07)）
    courtPlanter(-16.0, 47.6, 6.0, 3.4, 2, 4201); // P1 西庭院北：世界 (464.18, 788.67)
    courtPlanter(-8.8, 54.6, 5.2, 3.0, 2, 4217); // P2 西庭院南：世界 (471.38, 795.67)
    courtPlanter(13.2, 46.6, 6.8, 3.6, 3, 4231); // P3 东庭院西：世界 (493.38, 787.67)
    courtPlanter(19.6, 51.8, 5.4, 3.0, 2, 4243); // P4 东庭院中：世界 (499.78, 792.87)
    courtPlanter(25.4, 45.4, 5.2, 3.2, 2, 4259); // P5 东庭院东：世界 (505.58, 786.47)
    courtPlanter(10.4, 55.9, 4.4, 2.6, 1, 4271); // P6 东庭院西南：世界 (490.58, 796.97)
    // 四张木条坐凳
    courtBench(-16.0, 50.6, 0); // W1 西庭院，面向南
    courtBench(-6.4, 51.6, Math.PI / 2); // W2 面向东（中轴步廊）
    courtBench(14.8, 53.2, -Math.PI / 2); // E1 面向西（中轴步廊）
    courtBench(23.0, 49.4, Math.PI); // E2 面向北（商场方向）
    // 四对装饰柱（石基 + 金属柱身 + 金环 + 暖光灯芯），分列两座庭院入口
    for (const [bx, bz] of [
      [-14.2, 42.78],
      [-11.4, 42.78], // 西庭院北入口（柱距 2.8 m，中间通行净宽 2.3 m）
      [-5.58, 48.4],
      [-5.58, 50.8], // 西庭院东入口（中轴侧，通行净宽 1.9 m）
      [19.5, 42.78],
      [22.3, 42.78], // 东庭院北入口（柱距 2.8 m）
      [7.18, 48.2],
      [7.18, 50.6], // 东庭院西入口（中轴侧）
    ] as const) {
      courtBollard(bx, bz);
    }
  }

  /* ---------------- 碰撞线段 ---------------- */
  const colliderPts: Array<[number, number]> = [
    [-41, -28],
    [41, -28],
    [41, 10],
  ];
  for (let i = 1; i <= 4; i += 1) {
    const a = (i / 4) * (Math.PI / 2);
    colliderPts.push([CORNER_CX + CORNER_R * Math.cos(a), CORNER_CZ + CORNER_R * Math.sin(a)]);
  }
  colliderPts.push([-41, 28]);
  for (let i = 0; i < colliderPts.length; i += 1) {
    const a = colliderPts[i];
    const b = colliderPts[(i + 1) % colliderPts.length];
    if (!a || !b) continue;
    colliders.push(segment(a[0], a[1], b[0], b[1]));
  }

  const result = finishLandmark(group, colliders, '飞跃时代广场·人民商场', 'landmark-feiyue-commercial-hub');
  bindMergedGlowHooks(result.group);
  return result;
}

/* ------------------------------------------------------------------ */
/* 程序化 Canvas 贴图（全部显式 SRGBColorSpace）                        */
/* ------------------------------------------------------------------ */

/** 浏览器下创建 sRGB 画布贴图；无 document 返回 null 供调用方降级。 */
function createSrgbCanvasTexture(
  width: number,
  height: number,
  draw: (ctx: CanvasRenderingContext2D, width: number, height: number) => void,
): THREE.CanvasTexture | null {
  const texture = createCanvasTexture(width, height, draw);
  if (texture) {
    texture.colorSpace = THREE.SRGBColorSpace;
    // 斜视角各向异性过滤（three 会钳制到 GPU 上限），抑制远处幕墙 / 灯箱的摩尔纹；
    // Wave 11 提升至 16× 各向异性，配合 2× DPI 画布锐化 Shot 10 斜视角招牌文字。
    texture.anisotropy = 16;
    texture.needsUpdate = true;
  }
  return texture;
}

function setRepeat(texture: THREE.Texture | null, repeatX: number, repeatY: number): void {
  if (!texture) return;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeatX, repeatY);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.needsUpdate = true;
}

function makeRand(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/* ---------------- 通高玻璃幕墙：漫反射 + 自发光双贴图 ---------------- */

interface CurtainWallTextures {
  diffuse: THREE.CanvasTexture | null;
  emissive: THREE.CanvasTexture | null;
}

function createCurtainWallTextures(seed: number, cols = 8, rows = 4, width = 1024): CurtainWallTextures {
  const height = 512;
  const drawFor = (mode: 'diffuse' | 'emissive') => {
    return (ctx: CanvasRenderingContext2D, w: number, h: number): void => {
      drawCurtainWallCells(ctx, w, h, cols, rows, seed, mode);
    };
  };
  return {
    diffuse: createSrgbCanvasTexture(width, height, drawFor('diffuse')),
    emissive: createSrgbCanvasTexture(width, height, drawFor('emissive')),
  };
}

function drawCurtainWallCells(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  cols: number,
  rows: number,
  seed: number,
  mode: 'diffuse' | 'emissive',
): void {
  const rand = makeRand(seed);
  const cellW = w / cols;
  const cellH = h / rows;
  ctx.fillStyle = mode === 'diffuse' ? '#12191f' : '#000000';
  ctx.fillRect(0, 0, w, h);
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const px = col * cellW;
      const py = row * cellH;
      const spandrelH = cellH * 0.2;
      const glassH = cellH - spandrelH;
      // 共享随机序列，保证漫反射贴图与自发光贴图窗格严格对齐
      const warm = rand() < 0.62;
      const warmRoll = rand();
      const bright = 0.72 + rand() * 0.4;
      const shelfChance = rand();
      const shelfCount = 1 + Math.floor(rand() * 2);
      const streak = rand();
      const lampPos = 0.22 + rand() * 0.56;
      const lampBand = 0.42 + rand() * 0.22;
      // 窗槛墙 / 天光逐格微差，打破大片重复的网格观感（diffuse / emissive 共享同一随机序列）
      const spandrelShade = 0.78 + rand() * 0.44;
      const spandrelGrime = rand();
      const spandrelVent = rand() < 0.22;
      const skyShift = rand() * 0.08;
      const tint =
        warmRoll < 0.45 ? [245, 206, 132] : warmRoll < 0.8 ? [245, 229, 178] : [245, 178, 104];
      const tintRgb = `rgba(${tint[0]},${tint[1]},${tint[2]}`;

      if (mode === 'diffuse') {
        // 层间窗槛墙（spandrel）：逐格明度微差 + 轻微污渍 + 偶发通风百叶
        const sp = ctx.createLinearGradient(0, py + glassH, 0, py + cellH);
        sp.addColorStop(0, `rgb(${Math.round(76 * spandrelShade)},${Math.round(89 * spandrelShade)},${Math.round(99 * spandrelShade)})`);
        sp.addColorStop(0.35, `rgb(${Math.round(43 * spandrelShade)},${Math.round(54 * spandrelShade)},${Math.round(63 * spandrelShade)})`);
        sp.addColorStop(1, `rgb(${Math.round(21 * spandrelShade)},${Math.round(28 * spandrelShade)},${Math.round(34 * spandrelShade)})`);
        ctx.fillStyle = sp;
        ctx.fillRect(px + 1, py + glassH, cellW - 2, spandrelH - 1);
        if (spandrelGrime > 0.45) {
          ctx.fillStyle = `rgba(12,16,20,${(spandrelGrime - 0.45) * 0.5})`;
          ctx.fillRect(px + 1, py + glassH + spandrelH * 0.35, cellW * (0.35 + spandrelGrime * 0.5), spandrelH * 0.3);
        }
        if (spandrelVent) {
          ctx.fillStyle = 'rgba(14,18,24,0.78)';
          ctx.fillRect(px + cellW * 0.3, py + glassH + spandrelH * 0.28, cellW * 0.4, spandrelH * 0.4);
          ctx.fillStyle = 'rgba(150,164,176,0.5)';
          for (let sl = 0; sl < 3; sl += 1) {
            ctx.fillRect(px + cellW * 0.32, py + glassH + spandrelH * (0.32 + sl * 0.1), cellW * 0.36, 1.5);
          }
        }
        ctx.fillStyle = 'rgba(188,205,218,0.22)';
        ctx.fillRect(px + 4, py + glassH + 1, cellW - 8, 2);
        // 玻璃天光反射渐变
        const glass = ctx.createLinearGradient(0, py, 0, py + glassH);
        glass.addColorStop(0, '#a7c9de');
        glass.addColorStop(0.3, '#5f93ad');
        glass.addColorStop(0.68, '#2a566f');
        glass.addColorStop(1, '#132b3a');
        ctx.fillStyle = glass;
        ctx.fillRect(px + 2, py + 2, cellW - 4, glassH - 3);
        ctx.save();
        ctx.beginPath();
        ctx.rect(px + 2, py + 2, cellW - 4, glassH - 3);
        ctx.clip();
        // 斜向天空高光带
        ctx.fillStyle = `rgba(230,244,245,${0.08 + streak * 0.1 + skyShift})`;
        ctx.beginPath();
        ctx.moveTo(px + cellW * (0.02 + streak * 0.18), py);
        ctx.lineTo(px + cellW * (0.3 + streak * 0.2), py);
        ctx.lineTo(px + cellW * (0.72 + streak * 0.2), py + glassH);
        ctx.lineTo(px + cellW * (0.42 + streak * 0.18), py + glassH);
        ctx.closePath();
        ctx.fill();
        if (warm) {
          const glow = ctx.createRadialGradient(
            px + cellW * lampPos,
            py + glassH * lampBand,
            2,
            px + cellW * lampPos,
            py + glassH * lampBand,
            cellW * 0.9,
          );
          glow.addColorStop(0, `${tintRgb},${0.86 * bright})`);
          glow.addColorStop(0.45, `${tintRgb},${0.42 * bright})`);
          glow.addColorStop(1, `${tintRgb},0)`);
          ctx.fillStyle = glow;
          ctx.fillRect(px, py, cellW, glassH);
          ctx.fillStyle = `${tintRgb},${0.85 * bright})`;
          ctx.fillRect(px + cellW * 0.14, py + glassH * 0.11, cellW * 0.72, 3);
          if (shelfChance < 0.72) {
            ctx.fillStyle = 'rgba(18,20,22,0.42)';
            for (let s = 0; s < shelfCount; s += 1) {
              ctx.fillRect(px + cellW * 0.12, py + glassH * (0.34 + s * 0.2), cellW * 0.76, 3);
            }
          }
        }
        // 室内暗部层次
        ctx.fillStyle = 'rgba(8,20,28,0.22)';
        ctx.fillRect(px, py + glassH * 0.62, cellW, glassH * 0.38);
        ctx.restore();
        // 窗框暗边与受光棱线
        ctx.strokeStyle = 'rgba(10,14,18,0.92)';
        ctx.lineWidth = 3;
        ctx.strokeRect(px + 1.5, py + 1.5, cellW - 3, cellH - 3);
        ctx.strokeStyle = 'rgba(212,228,240,0.24)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(px + cellW - 4, py + 4);
        ctx.lineTo(px + cellW - 4, py + glassH - 4);
        ctx.stroke();
      } else if (warm) {
        const glow = ctx.createRadialGradient(
          px + cellW * lampPos,
          py + glassH * lampBand,
          2,
          px + cellW * lampPos,
          py + glassH * lampBand,
          cellW * 0.86,
        );
        glow.addColorStop(0, `${tintRgb},${0.92 * bright})`);
        glow.addColorStop(0.42, `${tintRgb},${0.46 * bright})`);
        glow.addColorStop(1, `${tintRgb},0)`);
        ctx.fillStyle = glow;
        ctx.fillRect(px, py, cellW, glassH);
        ctx.fillStyle = `${tintRgb},${0.9 * bright})`;
        ctx.fillRect(px + cellW * 0.14, py + glassH * 0.11, cellW * 0.72, 4);
        if (shelfChance < 0.72) {
          ctx.fillStyle = 'rgba(0,0,0,0.42)';
          for (let s = 0; s < shelfCount; s += 1) {
            ctx.fillRect(px + cellW * 0.12, py + glassH * (0.34 + s * 0.2), cellW * 0.76, 3);
          }
        }
      } else {
        // 未亮灯窗格仅留极弱冷色天光
        ctx.fillStyle = `rgba(120,170,200,${0.05 + streak * 0.05})`;
        ctx.beginPath();
        ctx.moveTo(px + cellW * 0.08, py);
        ctx.lineTo(px + cellW * 0.32, py);
        ctx.lineTo(px + cellW * 0.76, py + glassH);
        ctx.lineTo(px + cellW * 0.5, py + glassH);
        ctx.closePath();
        ctx.fill();
      }
    }
  }
}

/* ---------------- 三层通高中庭内景（2F–4F，漫反射 + 自发光共用） ---------------- */

function drawAtriumCanvas(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const rand = makeRand(4141);
  // 暖色室内基调
  const base = ctx.createLinearGradient(0, 0, 0, h);
  base.addColorStop(0, '#f5f2cf');
  base.addColorStop(0.35, '#f5d98f');
  base.addColorStop(0.72, '#e6a252');
  base.addColorStop(1, '#9b5c2a');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, w, h);
  // 顶部玻璃冷色反光
  const refl = ctx.createLinearGradient(0, 0, w, h * 0.5);
  refl.addColorStop(0, 'rgba(150,200,230,0.32)');
  refl.addColorStop(0.5, 'rgba(150,200,230,0.06)');
  refl.addColorStop(1, 'rgba(150,200,230,0)');
  ctx.fillStyle = refl;
  ctx.fillRect(0, 0, w, h);

  const cols = 8;
  // 3 层（2F–4F），与中庭 3D 横梃 / 幕墙横梃 (8.75 / 12.45 / 16.15 / 19.85) 严格对齐
  const rows = 3;
  const colW = w / cols;
  const rowH = h / rows;
  // 低饱和暖调商铺色板（避免高饱和糖果色卡片感）
  const shopPalettes: Array<[string, string]> = [
    ['#f2d79c', '#c98a42'],
    ['#edc9ae', '#b95d46'],
    ['#cfe0ee', '#6f93b8'],
    ['#f0e2b8', '#c59c4c'],
    ['#e8cfd2', '#a8657a'],
    ['#cfe3d7', '#5f9c86'],
  ];
  for (let r = 0; r < rows; r += 1) {
    const floorTop = r * rowH;
    const floorBottom = floorTop + rowH;
    // 楼层天花暖光带
    const ceil = ctx.createLinearGradient(0, floorTop, 0, floorTop + rowH * 0.22);
    ceil.addColorStop(0, 'rgba(245,245,230,0.92)');
    ceil.addColorStop(1, 'rgba(245,230,180,0)');
    ctx.fillStyle = ceil;
    ctx.fillRect(0, floorTop, w, rowH * 0.22);
    // 后墙商铺内景：深色橱窗凹龛 + 暖光纵深渐变 + 货架陈列 / 立面吊旗 / 店招
    for (let i = 0; i < 6; i += 1) {
      const sx = w * (0.06 + i * 0.15) + rand() * 18;
      const sw = w * (0.095 + rand() * 0.02);
      const sh = rowH * (0.36 + rand() * 0.12);
      const sy = floorBottom - rowH * 0.16 - sh;
      const pair = shopPalettes[Math.floor(rand() * shopPalettes.length)] ?? shopPalettes[0];
      if (!pair) continue;
      // 深色凹龛框
      ctx.fillStyle = 'rgba(46,28,14,0.72)';
      ctx.fillRect(sx - 6, sy - 6, sw + 12, sh + 6);
      // 内景暖光渐变（上亮下暗，带纵深）
      const sg = ctx.createLinearGradient(0, sy, 0, sy + sh);
      sg.addColorStop(0, pair[0]);
      sg.addColorStop(0.55, pair[1]);
      sg.addColorStop(1, 'rgba(40,24,12,0.9)');
      ctx.fillStyle = sg;
      ctx.fillRect(sx, sy, sw, sh);
      // 顶部射灯高光
      ctx.fillStyle = 'rgba(245,245,232,0.82)';
      ctx.fillRect(sx + sw * 0.1, sy + 3, sw * 0.8, 4);
      // 货架层板 + 陈列商品剪影
      const shelves = 2 + Math.floor(rand() * 2);
      for (let s = 0; s < shelves; s += 1) {
        const syRow = sy + sh * (0.3 + s * 0.2);
        ctx.fillStyle = 'rgba(44,26,12,0.5)';
        ctx.fillRect(sx + sw * 0.08, syRow, sw * 0.84, 3);
        for (let m = 0; m < 4; m += 1) {
          const mh = rowH * 0.06 * (0.55 + rand() * 0.55);
          const mw = sw * (0.09 + rand() * 0.07);
          ctx.fillStyle = `rgba(245,242,214,${0.22 + rand() * 0.34})`;
          ctx.fillRect(sx + sw * (0.12 + m * 0.2), syRow - mh, mw, mh);
        }
      }
      // 店招灯箱横条：深色外框 + 暖金面板 + 立体字块（提升小尺度字形锐度）
      const signX = sx + sw * 0.13;
      const signW = sw * 0.74;
      const signH = 9;
      ctx.fillStyle = 'rgba(26,14,8,0.92)';
      ctx.fillRect(signX - 2, sy - 5, signW + 4, signH + 4);
      ctx.fillStyle = pair[0];
      ctx.fillRect(signX, sy - 3, signW, signH);
      ctx.fillStyle = 'rgba(32,16,8,0.84)';
      const glyphs = 3 + Math.floor(rand() * 2);
      for (let g = 0; g < glyphs; g += 1) {
        ctx.fillRect(signX + signW * (0.2 + g * 0.19), sy - 1, signW * 0.1, signH - 4);
      }
      // 玻璃高光斜线（橱窗反射）
      ctx.fillStyle = 'rgba(245,245,235,0.16)';
      ctx.beginPath();
      ctx.moveTo(sx + sw * 0.1, sy + sh * 0.12);
      ctx.lineTo(sx + sw * 0.24, sy + sh * 0.12);
      ctx.lineTo(sx + sw * 0.52, sy + sh * 0.92);
      ctx.lineTo(sx + sw * 0.38, sy + sh * 0.92);
      ctx.closePath();
      ctx.fill();
      if (rand() < 0.6) {
        // 竖向品牌吊旗（深色描边 + 金色横纹）
        const fx = sx + sw * 0.79;
        const fy = sy + sh * 0.1;
        const fw = sw * 0.11;
        const fh = sh * 0.34;
        ctx.fillStyle = 'rgba(26,14,8,0.86)';
        ctx.fillRect(fx - 1.5, fy - 1.5, fw + 3, fh + 3);
        ctx.fillStyle = pair[0];
        ctx.fillRect(fx, fy, fw, fh);
        ctx.fillStyle = 'rgba(245,214,128,0.8)';
        ctx.fillRect(fx + fw * 0.2, fy + fh * 0.2, fw * 0.6, 2.5);
        ctx.fillRect(fx + fw * 0.2, fy + fh * 0.48, fw * 0.6, 2.5);
      }
      // 底部阴影过渡
      const sg2 = ctx.createLinearGradient(0, sy + sh * 0.62, 0, sy + sh);
      sg2.addColorStop(0, 'rgba(40,24,12,0)');
      sg2.addColorStop(1, 'rgba(40,24,12,0.55)');
      ctx.fillStyle = sg2;
      ctx.fillRect(sx, sy + sh * 0.62, sw, sh * 0.38);
    }
    // 楼板 + 玻璃栏杆
    const slabY = floorBottom - rowH * 0.16;
    ctx.fillStyle = 'rgba(60,38,20,0.85)';
    ctx.fillRect(0, slabY, w, rowH * 0.1);
    ctx.fillStyle = 'rgba(245,244,214,0.8)';
    ctx.fillRect(0, slabY - 3, w, 3);
    ctx.strokeStyle = 'rgba(60,40,24,0.6)';
    ctx.lineWidth = 3;
    const railTop = slabY - rowH * 0.1;
    ctx.beginPath();
    ctx.moveTo(0, railTop);
    ctx.lineTo(w, railTop);
    ctx.stroke();
    // 栏杆扶手高光双线（玻璃栏板受光边）
    ctx.strokeStyle = 'rgba(245,242,218,0.72)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, railTop + 2.5);
    ctx.lineTo(w, railTop + 2.5);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(60,40,24,0.6)';
    ctx.lineWidth = 3;
    for (let x = 0; x <= w; x += w / 24) {
      ctx.beginPath();
      ctx.moveTo(x, railTop);
      ctx.lineTo(x, slabY);
      ctx.stroke();
    }
    // 楼层楼板下沿暖色反射带
    ctx.fillStyle = 'rgba(245,230,180,0.32)';
    ctx.fillRect(0, slabY + rowH * 0.1, w, 3);
    // 顾客剪影（含高低错落与结伴同行，增加人气与比例感）
    const people = 8 + Math.floor(rand() * 5);
    for (let p = 0; p < people; p += 1) {
      const ppx = w * (0.05 + rand() * 0.9);
      const pph = rowH * (0.085 + rand() * 0.06);
      const ppy = slabY - pph;
      ctx.fillStyle = `rgba(52,34,20,${0.4 + rand() * 0.26})`;
      ctx.beginPath();
      ctx.arc(ppx, ppy - pph * 0.08, pph * 0.16, 0, Math.PI * 2);
      ctx.fill();
      roundRectPath(ctx, ppx - pph * 0.17, ppy, pph * 0.34, pph * 0.72, pph * 0.1);
      ctx.fill();
      if (rand() < 0.34) {
        const qx = ppx + pph * (0.42 + rand() * 0.3);
        const qh = pph * (0.72 + rand() * 0.14);
        ctx.beginPath();
        ctx.arc(qx, slabY - qh - qh * 0.08, qh * 0.16, 0, Math.PI * 2);
        ctx.fill();
        roundRectPath(ctx, qx - qh * 0.17, slabY - qh, qh * 0.34, qh * 0.72, qh * 0.1);
        ctx.fill();
      }
    }
    // 垂吊暖灯
    for (let l = 0; l < 4; l += 1) {
      const lx = w * (0.1 + l * 0.25 + rand() * 0.06);
      const ly = floorTop + rowH * (0.16 + rand() * 0.08);
      const lg = ctx.createRadialGradient(lx, ly, 1, lx, ly, 46);
      lg.addColorStop(0, 'rgba(245,245,238,0.98)');
      lg.addColorStop(0.3, 'rgba(245,236,180,0.68)');
      lg.addColorStop(1, 'rgba(245,220,150,0)');
      ctx.fillStyle = lg;
      ctx.beginPath();
      ctx.arc(lx, ly, 46, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#f5f5f2';
      ctx.beginPath();
      ctx.arc(lx, ly, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(80,52,26,0.5)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(lx, floorTop);
      ctx.lineTo(lx, ly - 8);
      ctx.stroke();
    }
    // 楼层立面主题吊旗（暖红 / 靛蓝双色 + 金色字条，强化商业氛围与纵深）
    for (let b = 0; b < 3; b += 1) {
      const bx = w * (0.18 + b * 0.3) + rand() * 22;
      const bw = 16 + rand() * 6;
      const bh = rowH * 0.2;
      const by = floorTop + rowH * 0.17;
      ctx.fillStyle = 'rgba(28,16,10,0.82)';
      ctx.fillRect(bx - 2, by - 2, bw + 4, bh + 4);
      ctx.fillStyle = b % 2 === 0 ? 'rgba(154,36,30,0.94)' : 'rgba(36,64,104,0.94)';
      ctx.fillRect(bx, by, bw, bh);
      ctx.fillStyle = 'rgba(245,214,128,0.88)';
      ctx.fillRect(bx + bw * 0.22, by + bh * 0.16, bw * 0.56, 3);
      ctx.fillRect(bx + bw * 0.22, by + bh * 0.4, bw * 0.56, 3);
      ctx.fillRect(bx + bw * 0.32, by + bh * 0.64, bw * 0.36, 3);
    }
  }
  // 中庭内部通高柱
  for (const cx of [w * 0.24, w * 0.76]) {
    const cg = ctx.createLinearGradient(cx - 22, 0, cx + 22, 0);
    cg.addColorStop(0, 'rgba(70,44,22,0.75)');
    cg.addColorStop(0.5, 'rgba(245,234,190,0.55)');
    cg.addColorStop(1, 'rgba(70,44,22,0.75)');
    ctx.fillStyle = cg;
    ctx.fillRect(cx - 20, 0, 40, h);
  }
  // 自动扶梯斜向光带
  ctx.save();
  ctx.strokeStyle = 'rgba(50,54,60,0.85)';
  ctx.lineWidth = 44;
  ctx.beginPath();
  ctx.moveTo(w * 0.12, h * 0.94);
  ctx.lineTo(w * 0.62, h * 0.38);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(245,238,200,0.9)';
  ctx.lineWidth = 30;
  ctx.beginPath();
  ctx.moveTo(w * 0.12, h * 0.94);
  ctx.lineTo(w * 0.62, h * 0.38);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(245,190,90,0.95)';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(w * 0.12 + 24, h * 0.94);
  ctx.lineTo(w * 0.62 + 24, h * 0.38);
  ctx.stroke();
  ctx.restore();
  // 顶部采光顶桁架
  ctx.fillStyle = 'rgba(40,48,56,0.85)';
  ctx.fillRect(0, 0, w, 14);
  ctx.strokeStyle = 'rgba(52,60,68,0.7)';
  ctx.lineWidth = 8;
  for (let x = 0; x <= w; x += w / 4) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, rowH * 0.5);
    ctx.stroke();
  }
  // 幕墙分格金属框（与 3D 竖梃 / 横梃对齐：8 列 × 3 层）
  ctx.strokeStyle = 'rgba(21,26,31,0.94)';
  ctx.lineWidth = 12;
  for (let c = 0; c <= cols; c += 1) {
    const x = c * colW;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  for (let r = 0; r <= rows; r += 1) {
    const y = r * rowH;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
  // 玻璃斜向反光
  ctx.fillStyle = 'rgba(245,245,245,0.09)';
  ctx.beginPath();
  ctx.moveTo(w * 0.1, 0);
  ctx.lineTo(w * 0.42, 0);
  ctx.lineTo(w * 0.72, h);
  ctx.lineTo(w * 0.4, h);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(w * 0.68, 0);
  ctx.lineTo(w * 0.8, 0);
  ctx.lineTo(w * 1.0, h * 0.72);
  ctx.lineTo(w * 0.88, h * 0.72);
  ctx.closePath();
  ctx.fill();
  // 两侧收边暗角，强化中庭玻璃盒的纵深
  const edgeL = ctx.createLinearGradient(0, 0, w * 0.08, 0);
  edgeL.addColorStop(0, 'rgba(20,14,8,0.52)');
  edgeL.addColorStop(1, 'rgba(20,14,8,0)');
  ctx.fillStyle = edgeL;
  ctx.fillRect(0, 0, w * 0.08, h);
  const edgeR = ctx.createLinearGradient(w, 0, w * 0.92, 0);
  edgeR.addColorStop(0, 'rgba(20,14,8,0.52)');
  edgeR.addColorStop(1, 'rgba(20,14,8,0)');
  ctx.fillStyle = edgeR;
  ctx.fillRect(w * 0.92, 0, w * 0.08, h);
}

/* ---------------- 转角弧形巨型 LED 商业屏画面 ---------------- */

function drawLedWallCanvas(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  // 2× DPI：画布 4096×1536，在 2048×768 逻辑坐标中绘制（保证弧形巨幕文字与框线锐利）
  ctx.save();
  ctx.scale(w / 2048, h / 768);
  w = 2048;
  h = 768;
  // 饱和渐变背景
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#09103f');
  bg.addColorStop(0.32, '#2b156e');
  bg.addColorStop(0.58, '#8d1b74');
  bg.addColorStop(0.8, '#d33847');
  bg.addColorStop(1, '#f27a24');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  // 彩色光斑
  const blobs: Array<[number, number, number, string]> = [
    [w * 0.14, h * 0.2, w * 0.3, 'rgba(64,196,245,0.42)'],
    [w * 0.7, h * 0.28, w * 0.26, 'rgba(245,86,214,0.36)'],
    [w * 0.4, h * 0.88, w * 0.32, 'rgba(245,210,92,0.32)'],
  ];
  for (const [bx, by, br, color] of blobs) {
    const g = ctx.createRadialGradient(bx, by, 10, bx, by, br);
    g.addColorStop(0, color);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  }
  // 动感光束
  const beams: Array<[number, number, number, string]> = [
    [-120, 260, 520, 'rgba(90,220,245,0.18)'],
    [520, 120, 260, 'rgba(245,236,150,0.16)'],
    [1120, 320, 380, 'rgba(245,105,220,0.18)'],
    [1520, 160, 240, 'rgba(245,245,245,0.14)'],
  ];
  for (const [x0, bw, slant, color] of beams) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x0, 0);
    ctx.lineTo(x0 + bw, 0);
    ctx.lineTo(x0 + bw - slant, h);
    ctx.lineTo(x0 - slant, h);
    ctx.closePath();
    ctx.fill();
  }
  // 左上角城市消费节标签（框宽 472 完整容纳 8 个汉字 + 间隔点，避免文字溢出边框）
  roundRectPath(ctx, 68, 42, 472, 78, 16);
  ctx.fillStyle = 'rgba(18,10,24,0.72)';
  ctx.fill();
  ctx.strokeStyle = '#f5d45c';
  ctx.lineWidth = 5;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(245,245,245,0.4)';
  ctx.lineWidth = 2;
  roundRectPath(ctx, 76, 50, 456, 62, 11);
  ctx.stroke();
  ctx.font = `900 44px ${CJK_FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.strokeStyle = 'rgba(28,10,8,0.92)';
  ctx.lineWidth = 8;
  ctx.lineJoin = 'round';
  ctx.strokeText('人民商场 · 飞跃时代', 304, 83);
  ctx.fillStyle = '#f5f1c0';
  ctx.fillText('人民商场 · 飞跃时代', 304, 83);

  // 主标题（暖金渐变 + 深色粗描边 + 暗色投影）
  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = `900 176px ${CJK_FONT}`;
  ctx.lineJoin = 'round';
  ctx.shadowColor = 'rgba(0,0,0,0.5)';
  ctx.shadowBlur = 26;
  ctx.shadowOffsetY = 10;
  const titleGrad = ctx.createLinearGradient(0, 190, 0, 430);
  titleGrad.addColorStop(0, '#f5f5e8');
  titleGrad.addColorStop(0.45, '#f5e27a');
  titleGrad.addColorStop(1, '#f5ab3a');
  ctx.fillStyle = 'rgba(90,16,60,0.65)';
  ctx.fillText('飞跃时代广场', 86, 302);
  ctx.strokeStyle = 'rgba(38,10,28,0.92)';
  ctx.lineWidth = 14;
  ctx.strokeText('飞跃时代广场', 74, 290);
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.fillStyle = titleGrad;
  ctx.fillText('飞跃时代广场', 74, 290);
  ctx.font = `800 58px ${LATIN_FONT}`;
  ctx.strokeStyle = 'rgba(30,10,30,0.9)';
  ctx.lineWidth = 9;
  ctx.strokeText('FEIYUE TIMES PLAZA  ·  YUTAI', 82, 432);
  ctx.fillStyle = 'rgba(245,245,245,0.94)';
  ctx.fillText('FEIYUE TIMES PLAZA  ·  YUTAI', 82, 432);
  // 主题副标语（粗体深描边 + 暖金渐变，强化商业中心文案层次）
  ctx.font = `900 56px ${CJK_FONT}`;
  ctx.strokeStyle = 'rgba(30,10,30,0.92)';
  ctx.lineWidth = 10;
  ctx.strokeText('潮购新地标  ·  城市会客厅', 82, 512);
  const tagGrad = ctx.createLinearGradient(0, 480, 0, 540);
  tagGrad.addColorStop(0, '#f5f5e8');
  tagGrad.addColorStop(1, '#f5cf46');
  ctx.fillStyle = tagGrad;
  ctx.fillText('潮购新地标  ·  城市会客厅', 82, 512);
  ctx.fillStyle = '#f5d45c';
  ctx.fillRect(82, 556, 620, 7);
  ctx.fillStyle = 'rgba(245,245,245,0.75)';
  ctx.fillRect(82, 568, 240, 4);
  ctx.restore();

  // 嗨购节圆形徽章
  const badgeX = 1172;
  const badgeY = 548;
  ctx.save();
  ctx.translate(badgeX, badgeY);
  for (let i = 0; i < 16; i += 1) {
    ctx.rotate(Math.PI / 8);
    ctx.fillStyle = i % 2 === 0 ? 'rgba(245,214,80,0.6)' : 'rgba(245,124,64,0.45)';
    ctx.beginPath();
    ctx.moveTo(0, -24);
    ctx.lineTo(22, -134);
    ctx.lineTo(-22, -134);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
  const badge = ctx.createRadialGradient(badgeX, badgeY, 8, badgeX, badgeY, 110);
  badge.addColorStop(0, '#f5f5c8');
  badge.addColorStop(0.55, '#f5cf46');
  badge.addColorStop(1, '#f07a1e');
  ctx.fillStyle = badge;
  ctx.beginPath();
  ctx.arc(badgeX, badgeY, 104, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(46,12,8,0.92)';
  ctx.lineWidth = 11;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(245,245,245,0.9)';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.arc(badgeX, badgeY, 92, 0, Math.PI * 2);
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.font = `900 62px ${CJK_FONT}`;
  ctx.strokeStyle = 'rgba(70,16,10,0.85)';
  ctx.lineWidth = 8;
  ctx.strokeText('嗨购节', badgeX, badgeY - 22);
  ctx.fillStyle = '#7c1a12';
  ctx.fillText('嗨购节', badgeX, badgeY - 22);
  ctx.font = `900 42px ${LATIN_FONT}`;
  ctx.strokeText('SALE', badgeX, badgeY + 40);
  ctx.fillText('SALE', badgeX, badgeY + 40);

  // 右侧品牌灯箱卡片
  const cards: Array<{ x: number; y: number; w: number; h: number; bg: string; fg: string; accent: string; title: string; sub: string }> = [
    { x: 1310, y: 78, w: 640, h: 118, bg: '#c8102e', fg: '#f5f5f5', accent: '#f5d45c', title: '肯德基 KFC', sub: '1F · 24H 营业' },
    { x: 1310, y: 218, w: 640, h: 118, bg: '#1b49b8', fg: '#f5f5f5', accent: '#f5e27a', title: '瑞幸咖啡 luckin', sub: '1F · 生椰拿铁' },
    { x: 1310, y: 358, w: 640, h: 118, bg: '#3d1466', fg: '#f5e6f5', accent: '#f5b347', title: '时代影城 IMAX', sub: '6F · 热映中' },
  ];
  for (const card of cards) {
    roundRectPath(ctx, card.x, card.y, card.w, card.h, 20);
    ctx.fillStyle = card.bg;
    ctx.fill();
    ctx.strokeStyle = 'rgba(10,6,10,0.68)';
    ctx.lineWidth = 9;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(245,245,245,0.68)';
    ctx.lineWidth = 4;
    roundRectPath(ctx, card.x + 7, card.y + 7, card.w - 14, card.h - 14, 15);
    ctx.stroke();
    // 左侧品牌色竖条 + 顶部强调线
    ctx.fillStyle = card.accent;
    ctx.fillRect(card.x + 18, card.y + 20, 7, card.h - 40);
    ctx.fillRect(card.x + 36, card.y + 13, 96, 4);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.font = `900 48px ${CJK_FONT}`;
    ctx.strokeStyle = 'rgba(8,4,8,0.82)';
    ctx.lineWidth = 8;
    ctx.strokeText(card.title, card.x + 44, card.y + 46);
    ctx.fillStyle = card.fg;
    ctx.fillText(card.title, card.x + 44, card.y + 46);
    ctx.font = `800 29px ${CJK_FONT}`;
    ctx.strokeStyle = 'rgba(8,4,8,0.7)';
    ctx.lineWidth = 5;
    ctx.strokeText(card.sub, card.x + 44, card.y + 92);
    ctx.globalAlpha = 0.92;
    ctx.fillStyle = card.fg;
    ctx.fillText(card.sub, card.x + 44, card.y + 92);
    ctx.globalAlpha = 1;
  }

  // 底部促销滚动条（上下深色压边 + 粗描边文字，提升对比）
  const ticker = ctx.createLinearGradient(0, 0, w, 0);
  ticker.addColorStop(0, '#f5d54a');
  ticker.addColorStop(0.5, '#f59a2e');
  ticker.addColorStop(1, '#f5d54a');
  ctx.fillStyle = '#160c08';
  ctx.fillRect(0, h - 126, w, 5);
  ctx.fillStyle = ticker;
  ctx.fillRect(0, h - 122, w, 86);
  ctx.fillStyle = '#160c08';
  ctx.fillRect(0, h - 36, w, 5);
  ctx.font = `900 52px ${CJK_FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(30,10,6,0.9)';
  ctx.lineWidth = 9;
  ctx.strokeText('新品上市  ·  盛大开业  ·  全民嗨购节  ·  6F 时代影城  ·  1F 肯德基 / 瑞幸咖啡', w / 2, h - 77);
  ctx.fillStyle = '#3a1206';
  ctx.fillText('新品上市  ·  盛大开业  ·  全民嗨购节  ·  6F 时代影城  ·  1F 肯德基 / 瑞幸咖啡', w / 2, h - 77);
  // LED 像素点阵
  ctx.strokeStyle = 'rgba(0,0,0,0.16)';
  ctx.lineWidth = 1;
  for (let x = 0; x <= w; x += 10) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  for (let y = 0; y <= h; y += 10) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
  // 深色外框 + 金色内描边 + 内圈细线 + 四角金属角码
  ctx.strokeStyle = '#0e1218';
  ctx.lineWidth = 22;
  ctx.strokeRect(11, 11, w - 22, h - 22);
  ctx.strokeStyle = 'rgba(245,214,120,0.88)';
  ctx.lineWidth = 5;
  ctx.strokeRect(30, 30, w - 60, h - 60);
  ctx.strokeStyle = 'rgba(245,245,245,0.32)';
  ctx.lineWidth = 2;
  ctx.strokeRect(44, 44, w - 88, h - 88);
  ctx.fillStyle = '#f5d45c';
  for (const [qx, qy] of [
    [22, 22],
    [w - 54, 22],
    [22, h - 54],
    [w - 54, h - 54],
  ] as const) {
    ctx.fillRect(qx, qy, 32, 32);
  }
  ctx.restore();
}

/* ---------------- Wave 12：上层巨幅户外品牌喷绘广告牌（2× DPI） ---------------- */

function fitBillboardSize(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  startSize: number,
  minSize: number,
  weight = 900,
  fontFamily: string = CJK_FONT,
  spacing = 0.04,
): number {
  const chars = Array.from(text);
  let size = Math.floor(startSize);
  while (size > minSize) {
    ctx.font = `${weight} ${size}px ${fontFamily}`;
    const glyphW = chars.reduce((sum, ch) => sum + ctx.measureText(ch).width, 0);
    const total = glyphW + Math.max(0, chars.length - 1) * size * spacing;
    if (total <= maxWidth) break;
    size -= 4;
  }
  return size;
}

function drawBillboardText(
  ctx: CanvasRenderingContext2D,
  text: string,
  cx: number,
  cy: number,
  size: number,
  fill: string | CanvasGradient,
  strokeWidth: number,
  weight = 900,
  fontFamily: string = CJK_FONT,
  spacing = 0.04,
): void {
  const chars = Array.from(text);
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `${weight} ${size}px ${fontFamily}`;
  const widths = chars.map((ch) => ctx.measureText(ch).width);
  const gap = size * spacing;
  const total = widths.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, chars.length - 1);
  const centers: number[] = [];
  let cursor = cx - total / 2;
  for (const w of widths) {
    centers.push(cursor + w / 2);
    cursor += w + gap;
  }
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.shadowColor = 'rgba(0,0,0,0.6)';
  ctx.shadowBlur = Math.max(8, size * 0.08);
  ctx.shadowOffsetY = Math.max(3, size * 0.04);
  ctx.strokeStyle = 'rgba(14,8,8,0.96)';
  ctx.lineWidth = strokeWidth;
  chars.forEach((ch, i) => ctx.strokeText(ch, centers[i] ?? cx, cy));
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.fillStyle = fill;
  chars.forEach((ch, i) => ctx.fillText(ch, centers[i] ?? cx, cy));
  ctx.restore();
}

function drawBillboardFrame(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  goldColor: string,
  innerColor: string,
): void {
  ctx.save();
  ctx.strokeStyle = 'rgba(10,6,6,0.95)';
  ctx.lineWidth = Math.max(12, h * 0.035);
  const o = ctx.lineWidth / 2;
  ctx.strokeRect(o, o, w - ctx.lineWidth, h - ctx.lineWidth);
  const g = Math.max(10, h * 0.03);
  ctx.strokeStyle = goldColor;
  ctx.lineWidth = Math.max(6, h * 0.02);
  ctx.strokeRect(g, g, w - g * 2, h - g * 2);
  const inn = g + Math.max(8, h * 0.02);
  ctx.strokeStyle = innerColor;
  ctx.lineWidth = Math.max(3, h * 0.008);
  ctx.strokeRect(inn, inn, w - inn * 2, h - inn * 2);
  ctx.fillStyle = goldColor;
  const qs = Math.max(14, h * 0.035);
  for (const [qx, qy] of [
    [g, g],
    [w - g - qs, g],
    [g, h - g - qs],
    [w - g - qs, h - g - qs],
  ] as const) {
    ctx.fillRect(qx, qy, qs, qs);
  }
  ctx.restore();
}

function createJewelryBillboardTexture(): THREE.CanvasTexture | null {
  return createSrgbCanvasTexture(2048, 956, drawJewelryBillboardCanvas);
}

function drawJewelryBillboardCanvas(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#5c0610');
  bg.addColorStop(0.48, '#9c1220');
  bg.addColorStop(1, '#6a0a14');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  const glow = ctx.createRadialGradient(w * 0.5, h * 0.12, 10, w * 0.5, h * 0.12, w * 0.55);
  glow.addColorStop(0, 'rgba(245,214,140,0.22)');
  glow.addColorStop(1, 'rgba(245,214,140,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);
  // 斜向丝绸高光带
  ctx.save();
  ctx.globalAlpha = 0.1;
  ctx.fillStyle = '#f5df8e';
  for (const [fx, fw] of [
    [0.16, 0.1],
    [0.62, 0.08],
  ] as const) {
    ctx.beginPath();
    ctx.moveTo(w * fx, 0);
    ctx.lineTo(w * (fx + fw), 0);
    ctx.lineTo(w * (fx + fw) - h * 0.36, h);
    ctx.lineTo(w * fx - h * 0.36, h);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
  // 菱形暗纹
  ctx.fillStyle = 'rgba(245,208,90,0.1)';
  let rowIdx = 0;
  for (let y = h * 0.12; y < h * 0.86; y += h * 0.13) {
    for (let x = w * 0.04 + ((rowIdx % 2) * w * 0.025); x < w * 0.96; x += w * 0.05) {
      ctx.beginPath();
      ctx.moveTo(x, y - 7);
      ctx.lineTo(x + 7, y);
      ctx.lineTo(x, y + 7);
      ctx.lineTo(x - 7, y);
      ctx.closePath();
      ctx.fill();
    }
    rowIdx += 1;
  }
  // 底部深色字带
  const bandY = h * 0.775;
  ctx.fillStyle = 'rgba(34,6,10,0.76)';
  ctx.fillRect(0, bandY, w, h - bandY);
  ctx.fillStyle = 'rgba(245,208,90,0.85)';
  ctx.fillRect(0, bandY, w, Math.max(3, h * 0.005));
  // 左侧金色圆章
  const badgeX = w * 0.115;
  const badgeY = h * 0.4;
  const badgeR = h * 0.2;
  const badgeGrad = ctx.createRadialGradient(badgeX - badgeR * 0.3, badgeY - badgeR * 0.35, 6, badgeX, badgeY, badgeR * 1.08);
  badgeGrad.addColorStop(0, '#f5f0c8');
  badgeGrad.addColorStop(0.55, '#f5d05a');
  badgeGrad.addColorStop(1, '#d99a26');
  ctx.fillStyle = badgeGrad;
  ctx.beginPath();
  ctx.arc(badgeX, badgeY, badgeR, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(16,8,8,0.95)';
  ctx.lineWidth = Math.max(8, badgeR * 0.07);
  ctx.stroke();
  ctx.strokeStyle = '#7a0d16';
  ctx.lineWidth = Math.max(4, badgeR * 0.035);
  ctx.beginPath();
  ctx.arc(badgeX, badgeY, badgeR * 0.82, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = '#7a0d16';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 ${Math.round(badgeR * 0.86)}px ${CJK_FONT}`;
  ctx.fillText('金', badgeX, badgeY + badgeR * 0.04);
  ctx.font = `900 ${Math.round(badgeR * 0.24)}px ${LATIN_FONT}`;
  ctx.fillText('GOLD', badgeX, badgeY + badgeR * 1.34);
  // 右侧钻戒图形
  const ringX = w * 0.905;
  const ringY = h * 0.43;
  const ringR = h * 0.145;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.5)';
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 8;
  ctx.strokeStyle = 'rgba(16,8,8,0.9)';
  ctx.lineWidth = ringR * 0.28;
  ctx.beginPath();
  ctx.arc(ringX, ringY, ringR, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = '#f5d05a';
  ctx.lineWidth = ringR * 0.17;
  ctx.beginPath();
  ctx.arc(ringX, ringY, ringR, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(245,245,232,0.65)';
  ctx.lineWidth = ringR * 0.06;
  ctx.beginPath();
  ctx.arc(ringX - ringR * 0.28, ringY - ringR * 0.3, ringR * 0.84, Math.PI * 1.05, Math.PI * 1.62);
  ctx.stroke();
  const gemY = ringY - ringR * 1.32;
  ctx.fillStyle = '#b8dcf5';
  ctx.strokeStyle = 'rgba(16,8,8,0.9)';
  ctx.lineWidth = Math.max(4, ringR * 0.08);
  ctx.beginPath();
  ctx.moveTo(ringX - ringR * 0.58, gemY);
  ctx.lineTo(ringX - ringR * 0.3, gemY - ringR * 0.58);
  ctx.lineTo(ringX + ringR * 0.3, gemY - ringR * 0.58);
  ctx.lineTo(ringX + ringR * 0.58, gemY);
  ctx.lineTo(ringX, gemY + ringR * 0.52);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = 'rgba(245,245,245,0.75)';
  ctx.lineWidth = Math.max(2, ringR * 0.04);
  ctx.beginPath();
  ctx.moveTo(ringX - ringR * 0.3, gemY - ringR * 0.58);
  ctx.lineTo(ringX - ringR * 0.12, gemY);
  ctx.lineTo(ringX, gemY - ringR * 0.58);
  ctx.lineTo(ringX + ringR * 0.12, gemY);
  ctx.lineTo(ringX + ringR * 0.3, gemY - ringR * 0.58);
  ctx.moveTo(ringX - ringR * 0.58, gemY);
  ctx.lineTo(ringX + ringR * 0.58, gemY);
  ctx.stroke();
  ctx.restore();
  // 星光点缀
  ctx.fillStyle = '#f5e9b8';
  for (const [sx, sy, sr] of [
    [w * 0.82, h * 0.17, h * 0.026],
    [w * 0.965, h * 0.31, h * 0.018],
    [w * 0.955, h * 0.66, h * 0.022],
  ] as const) {
    ctx.beginPath();
    ctx.moveTo(sx, sy - sr * 2);
    ctx.lineTo(sx + sr * 0.55, sy - sr * 0.55);
    ctx.lineTo(sx + sr * 2, sy);
    ctx.lineTo(sx + sr * 0.55, sy + sr * 0.55);
    ctx.lineTo(sx, sy + sr * 2);
    ctx.lineTo(sx - sr * 0.55, sy + sr * 0.55);
    ctx.lineTo(sx - sr * 2, sy);
    ctx.lineTo(sx - sr * 0.55, sy - sr * 0.55);
    ctx.closePath();
    ctx.fill();
  }
  // 主标题
  const title = '黄金珠宝城';
  const titleSize = fitBillboardSize(ctx, title, w * 0.56, h * 0.44, 96, 900, CJK_FONT, 0.04);
  const titleGrad = ctx.createLinearGradient(0, h * 0.12, 0, h * 0.58);
  titleGrad.addColorStop(0, '#f5f5e8');
  titleGrad.addColorStop(0.45, '#f5e27a');
  titleGrad.addColorStop(1, '#f5b03a');
  drawBillboardText(ctx, title, w * 0.535, h * 0.35, titleSize, titleGrad, titleSize * 0.12, 900, CJK_FONT, 0.04);
  const sub = '中国黄金 · 品牌金店 · 婚嫁珠宝';
  const subSize = fitBillboardSize(ctx, sub, w * 0.54, h * 0.125, 44, 800, CJK_FONT, 0.05);
  drawBillboardText(ctx, sub, w * 0.535, h * 0.645, subSize, '#f5e6c4', subSize * 0.14, 800, CJK_FONT, 0.05);
  const foot = '婚嫁三金 · 投资金条 · 以旧换新 · 免费清洗';
  const footSize = fitBillboardSize(ctx, foot, w * 0.76, h * 0.1, 34, 800, CJK_FONT, 0.05);
  drawBillboardText(ctx, foot, w * 0.5, bandY + (h - bandY) * 0.5, footSize, '#f5d45c', footSize * 0.13, 800, CJK_FONT, 0.05);
  drawBillboardFrame(ctx, w, h, '#f5d05a', 'rgba(245,236,180,0.6)');
}

function createSportsBillboardTexture(): THREE.CanvasTexture | null {
  return createSrgbCanvasTexture(2048, 520, drawSportsBillboardCanvas);
}

function drawSportsBillboardCanvas(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#0a2a66');
  bg.addColorStop(0.5, '#1552b8');
  bg.addColorStop(1, '#0a2454');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  // 斜向速度条纹
  ctx.save();
  for (const [fx, alpha] of [
    [0.44, 0.14],
    [0.52, 0.1],
    [0.6, 0.07],
  ] as const) {
    ctx.fillStyle = `rgba(245,245,245,${alpha})`;
    ctx.beginPath();
    ctx.moveTo(w * fx, 0);
    ctx.lineTo(w * fx + h * 0.18, 0);
    ctx.lineTo(w * fx - h * 0.14, h);
    ctx.lineTo(w * fx - h * 0.32, h);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
  // 右侧橙色品牌区
  const panelX = w * 0.735;
  ctx.fillStyle = 'rgba(10,8,8,0.9)';
  ctx.beginPath();
  ctx.moveTo(panelX - 10, 0);
  ctx.lineTo(w, 0);
  ctx.lineTo(w, h);
  ctx.lineTo(panelX + 26, h);
  ctx.closePath();
  ctx.fill();
  const panelGrad = ctx.createLinearGradient(panelX, 0, w, h);
  panelGrad.addColorStop(0, '#f5a03a');
  panelGrad.addColorStop(0.55, '#f57a1f');
  panelGrad.addColorStop(1, '#c94a12');
  ctx.fillStyle = panelGrad;
  ctx.beginPath();
  ctx.moveTo(panelX, 8);
  ctx.lineTo(w - 8, 8);
  ctx.lineTo(w - 8, h - 8);
  ctx.lineTo(panelX + 36, h - 8);
  ctx.closePath();
  ctx.fill();
  // 左侧 2F 圆章
  const badgeX = w * 0.085;
  const badgeY = h * 0.47;
  const badgeR = h * 0.22;
  const badgeGrad = ctx.createRadialGradient(badgeX - badgeR * 0.3, badgeY - badgeR * 0.3, 4, badgeX, badgeY, badgeR);
  badgeGrad.addColorStop(0, '#f5f0c8');
  badgeGrad.addColorStop(0.6, '#f5d05a');
  badgeGrad.addColorStop(1, '#e09a26');
  ctx.fillStyle = badgeGrad;
  ctx.beginPath();
  ctx.arc(badgeX, badgeY, badgeR, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(12,8,8,0.92)';
  ctx.lineWidth = Math.max(6, badgeR * 0.09);
  ctx.stroke();
  ctx.fillStyle = '#0a2a66';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 ${Math.round(badgeR * 0.82)}px ${LATIN_FONT}`;
  ctx.fillText('2F', badgeX, badgeY + badgeR * 0.04);
  // 主标题
  const title = '运动服饰城';
  const titleSize = fitBillboardSize(ctx, title, w * 0.52, h * 0.52, 80, 900, CJK_FONT, 0.04);
  const titleGrad = ctx.createLinearGradient(0, h * 0.14, 0, h * 0.72);
  titleGrad.addColorStop(0, '#f5f5f5');
  titleGrad.addColorStop(0.55, '#f5e27a');
  titleGrad.addColorStop(1, '#f5cf46');
  drawBillboardText(ctx, title, w * 0.42, h * 0.41, titleSize, titleGrad, titleSize * 0.12, 900, CJK_FONT, 0.04);
  const sub = '运动鞋服 · 户外装备 · 潮流配件';
  const subSize = fitBillboardSize(ctx, sub, w * 0.53, h * 0.15, 36, 800, CJK_FONT, 0.05);
  drawBillboardText(ctx, sub, w * 0.44, h * 0.79, subSize, '#f5f5f5', subSize * 0.14, 800, CJK_FONT, 0.05);
  // 右侧品牌竖排文字
  const rx = w * 0.865;
  const lines: Array<[string, number]> = [
    ['李宁 · 安踏', 0.24],
    ['特步 · 361°', 0.5],
    ['2F 运动馆', 0.77],
  ];
  for (const [line, fy] of lines) {
    const size = fitBillboardSize(ctx, line, w * 0.215, h * 0.18, 32, 900, CJK_FONT, 0.03);
    drawBillboardText(ctx, line, rx, h * fy, size, '#f5f5f5', size * 0.14, 900, CJK_FONT, 0.03);
  }
  drawBillboardFrame(ctx, w, h, '#f5d05a', 'rgba(245,245,245,0.55)');
}

function createMobileBillboardTexture(): THREE.CanvasTexture | null {
  return createSrgbCanvasTexture(2048, 1124, drawMobileBillboardCanvas);
}

function drawMobileBillboardCanvas(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#081a4e');
  bg.addColorStop(0.5, '#1243a8');
  bg.addColorStop(1, '#091a44');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  const glow = ctx.createRadialGradient(w * 0.68, h * 0.2, 10, w * 0.68, h * 0.2, w * 0.5);
  glow.addColorStop(0, 'rgba(100,190,245,0.26)');
  glow.addColorStop(1, 'rgba(100,190,245,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);
  // 左侧银灰手机展示区
  const px = w * 0.035;
  const py = h * 0.075;
  const pw = w * 0.335;
  const ph = h * 0.85;
  const silver = ctx.createLinearGradient(px, py, px + pw, py + ph);
  silver.addColorStop(0, '#dbe6f0');
  silver.addColorStop(0.55, '#b8c8dc');
  silver.addColorStop(1, '#8fa6c0');
  roundRectPath(ctx, px, py, pw, ph, 34);
  ctx.fillStyle = silver;
  ctx.fill();
  ctx.strokeStyle = 'rgba(10,14,22,0.92)';
  ctx.lineWidth = 10;
  ctx.stroke();
  const phones: Array<[number, string, string, string]> = [
    [0.19, '#1d3f8f', '#7fb8f0', 'HUAWEI'],
    [0.5, '#2a6d3a', '#a8e6b8', 'HONOR'],
    [0.81, '#1c6a45', '#9de0c2', 'OPPO'],
  ];
  for (const [fx, screenTop, screenBottom, label] of phones) {
    const cx = px + pw * fx;
    const phW = pw * 0.2;
    const phH = ph * 0.56;
    const phY = py + ph * 0.14;
    roundRectPath(ctx, cx - phW / 2 - 5, phY - 5, phW + 10, phH + 10, 24);
    ctx.fillStyle = 'rgba(10,12,18,0.94)';
    ctx.fill();
    roundRectPath(ctx, cx - phW / 2, phY, phW, phH, 20);
    const sg = ctx.createLinearGradient(cx, phY, cx, phY + phH);
    sg.addColorStop(0, screenTop);
    sg.addColorStop(1, screenBottom);
    ctx.fillStyle = sg;
    ctx.fill();
    ctx.strokeStyle = 'rgba(12,16,24,0.8)';
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.fillStyle = 'rgba(245,245,245,0.85)';
    ctx.beginPath();
    ctx.arc(cx, phY + 20, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(245,245,245,0.18)';
    ctx.fillRect(cx - phW * 0.32, phY + phH * 0.16, phW * 0.64, phH * 0.05);
    ctx.fillStyle = '#0c1630';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const labelSize = fitBillboardSize(ctx, label, phW * 0.96, ph * 0.055, 20, 900, LATIN_FONT, 0.02);
    ctx.font = `900 ${labelSize}px ${LATIN_FONT}`;
    ctx.fillText(label, cx, py + ph * 0.84);
  }
  // 5G 金色圆徽
  const gx = px + pw - 26;
  const gy = py + 60;
  const gg = ctx.createRadialGradient(gx - 12, gy - 14, 3, gx, gy, 62);
  gg.addColorStop(0, '#f5f0c8');
  gg.addColorStop(0.55, '#f5d05a');
  gg.addColorStop(1, '#e09a26');
  ctx.fillStyle = gg;
  ctx.beginPath();
  ctx.arc(gx, gy, 58, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(10,10,16,0.9)';
  ctx.lineWidth = 7;
  ctx.stroke();
  ctx.fillStyle = '#0a2166';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 50px ${LATIN_FONT}`;
  ctx.fillText('5G', gx, gy + 3);
  // 右侧主标题
  const title = '手机数码城';
  const titleSize = fitBillboardSize(ctx, title, w * 0.54, h * 0.31, 90, 900, CJK_FONT, 0.04);
  const titleGrad = ctx.createLinearGradient(0, h * 0.08, 0, h * 0.42);
  titleGrad.addColorStop(0, '#f5f5f5');
  titleGrad.addColorStop(0.5, '#f5e27a');
  titleGrad.addColorStop(1, '#f5cf46');
  drawBillboardText(ctx, title, w * 0.665, h * 0.25, titleSize, titleGrad, titleSize * 0.12, 900, CJK_FONT, 0.04);
  // 品牌金带
  const bandX = w * 0.405;
  const bandY = h * 0.395;
  const bandW = w * 0.53;
  const bandH = h * 0.155;
  const bandGrad = ctx.createLinearGradient(bandX, bandY, bandX + bandW, bandY + bandH);
  bandGrad.addColorStop(0, '#f5e9b8');
  bandGrad.addColorStop(0.5, '#f5d05a');
  bandGrad.addColorStop(1, '#f5c247');
  roundRectPath(ctx, bandX, bandY, bandW, bandH, 22);
  ctx.fillStyle = 'rgba(10,8,8,0.92)';
  ctx.fill();
  ctx.save();
  roundRectPath(ctx, bandX + 6, bandY + 6, bandW - 12, bandH - 12, 18);
  ctx.fillStyle = bandGrad;
  ctx.fill();
  ctx.restore();
  const brands = '华为 · 荣耀 · OPPO';
  const brandSize = fitBillboardSize(ctx, brands, bandW - 90, bandH * 0.62, 44, 900, CJK_FONT, 0.05);
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 ${brandSize}px ${CJK_FONT}`;
  ctx.fillStyle = '#3a1206';
  ctx.fillText(brands, bandX + bandW / 2, bandY + bandH / 2 + 4);
  ctx.restore();
  // 两行副标
  const l1 = '5G 智能生活馆 · 正品行货 · 以旧换新';
  const s1 = fitBillboardSize(ctx, l1, w * 0.55, h * 0.105, 38, 800, CJK_FONT, 0.05);
  drawBillboardText(ctx, l1, w * 0.67, h * 0.645, s1, '#f5f5f5', s1 * 0.14, 800, CJK_FONT, 0.05);
  const l2 = '手机 · 配件 · 贴膜 · 维修 · 宽带办理';
  const s2 = fitBillboardSize(ctx, l2, w * 0.55, h * 0.095, 36, 800, CJK_FONT, 0.05);
  drawBillboardText(ctx, l2, w * 0.67, h * 0.765, s2, '#f5e6a8', s2 * 0.14, 800, CJK_FONT, 0.05);
  // 底部服务胶囊
  const pills: Array<[string, number]> = [
    ['以旧换新', 0.46],
    ['分期免息', 0.63],
    ['急速维修', 0.8],
  ];
  for (const [label, fx] of pills) {
    const pillW = w * 0.145;
    const pillH = h * 0.075;
    const pillX = w * fx - pillW / 2;
    const pillY = h * 0.855;
    roundRectPath(ctx, pillX, pillY, pillW, pillH, pillH / 2);
    ctx.fillStyle = 'rgba(245,208,90,0.16)';
    ctx.fill();
    ctx.strokeStyle = '#f5d05a';
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.fillStyle = '#f5f5e8';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `800 ${Math.round(pillH * 0.5)}px ${CJK_FONT}`;
    ctx.fillText(label, pillX + pillW / 2, pillY + pillH / 2 + 2);
  }
  drawBillboardFrame(ctx, w, h, '#f5d05a', 'rgba(245,245,245,0.5)');
}

function createFashionDiningBillboardTexture(): THREE.CanvasTexture | null {
  return createSrgbCanvasTexture(2048, 392, drawFashionDiningBillboardCanvas);
}

function drawFashionDiningBillboardCanvas(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const splitX = w * 0.635;
  const leftBg = ctx.createLinearGradient(0, 0, splitX, h);
  leftBg.addColorStop(0, '#2a1a24');
  leftBg.addColorStop(0.5, '#6e3246');
  leftBg.addColorStop(1, '#3a2028');
  ctx.fillStyle = leftBg;
  ctx.fillRect(0, 0, splitX, h);
  const rightBg = ctx.createLinearGradient(splitX, 0, w, h);
  rightBg.addColorStop(0, '#a81218');
  rightBg.addColorStop(0.55, '#e0561b');
  rightBg.addColorStop(1, '#b51a12');
  ctx.fillStyle = rightBg;
  ctx.fillRect(splitX, 0, w - splitX, h);
  // 左侧斜向金线
  ctx.save();
  ctx.globalAlpha = 0.1;
  ctx.fillStyle = '#f5dfa8';
  for (const fx of [0.16, 0.46]) {
    ctx.beginPath();
    ctx.moveTo(w * fx, 0);
    ctx.lineTo(w * (fx + 0.05), 0);
    ctx.lineTo(w * (fx + 0.02), h);
    ctx.lineTo(w * (fx - 0.03), h);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
  // 左侧女装轮廓
  const dx = w * 0.085;
  const dy = h * 0.5;
  const ds = h * 0.36;
  ctx.fillStyle = 'rgba(245,208,90,0.18)';
  ctx.strokeStyle = '#f5d05a';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(dx, dy - ds);
  ctx.lineTo(dx + ds * 0.42, dy - ds * 0.42);
  ctx.lineTo(dx + ds * 0.72, dy + ds * 0.95);
  ctx.lineTo(dx - ds * 0.72, dy + ds * 0.95);
  ctx.lineTo(dx - ds * 0.42, dy - ds * 0.42);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  // 分割金线
  ctx.fillStyle = 'rgba(10,8,8,0.92)';
  ctx.fillRect(splitX - 8, 0, 16, h);
  ctx.fillStyle = '#f5d05a';
  ctx.fillRect(splitX - 3, 0, 6, h);
  // 左侧标题
  const fashionTitle = '品牌男女装';
  const fSize = fitBillboardSize(ctx, fashionTitle, w * 0.46, h * 0.46, 44, 900, CJK_FONT, 0.04);
  const fGrad = ctx.createLinearGradient(0, h * 0.12, 0, h * 0.65);
  fGrad.addColorStop(0, '#f5f5e8');
  fGrad.addColorStop(0.55, '#f5d8a8');
  fGrad.addColorStop(1, '#f5c47a');
  drawBillboardText(ctx, fashionTitle, w * 0.375, h * 0.37, fSize, fGrad, fSize * 0.13, 900, CJK_FONT, 0.04);
  const fashionSub = '时尚女装 · 品质男装 · 品牌集合店';
  const fsSize = fitBillboardSize(ctx, fashionSub, w * 0.46, h * 0.16, 26, 800, CJK_FONT, 0.05);
  drawBillboardText(ctx, fashionSub, w * 0.375, h * 0.78, fsSize, '#f5e2c8', fsSize * 0.14, 800, CJK_FONT, 0.05);
  // 右侧咖啡杯图形
  const cx = w * 0.685;
  const cy = h * 0.46;
  const cs = h * 0.25;
  ctx.strokeStyle = '#f5f5e8';
  ctx.fillStyle = 'rgba(245,245,232,0.18)';
  ctx.lineWidth = 6;
  roundRectPath(ctx, cx - cs * 0.6, cy - cs * 0.3, cs * 1.2, cs * 1.05, cs * 0.18);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx + cs * 0.78, cy + cs * 0.16, cs * 0.32, -Math.PI * 0.5, Math.PI * 0.5);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx - cs * 0.75, cy + cs * 0.95);
  ctx.lineTo(cx + cs * 0.75, cy + cs * 0.95);
  ctx.stroke();
  // 右侧标题
  const diningTitle = '连锁餐饮';
  const dSize = fitBillboardSize(ctx, diningTitle, w * 0.25, h * 0.44, 42, 900, CJK_FONT, 0.04);
  const dGrad = ctx.createLinearGradient(0, h * 0.1, 0, h * 0.64);
  dGrad.addColorStop(0, '#f5f5e8');
  dGrad.addColorStop(0.55, '#f5e27a');
  dGrad.addColorStop(1, '#f5c94d');
  drawBillboardText(ctx, diningTitle, w * 0.86, h * 0.33, dSize, dGrad, dSize * 0.13, 900, CJK_FONT, 0.04);
  const dSub1 = '美食广场 4F';
  const dSub2 = '肯德基 · 瑞幸咖啡';
  const ds1 = fitBillboardSize(ctx, dSub1, w * 0.235, h * 0.14, 22, 800, CJK_FONT, 0.05);
  drawBillboardText(ctx, dSub1, w * 0.86, h * 0.64, ds1, '#f5f5e8', ds1 * 0.14, 800, CJK_FONT, 0.05);
  const ds2 = fitBillboardSize(ctx, dSub2, w * 0.235, h * 0.13, 22, 800, CJK_FONT, 0.05);
  drawBillboardText(ctx, dSub2, w * 0.86, h * 0.82, ds2, '#f5e6a8', ds2 * 0.14, 800, CJK_FONT, 0.05);
  drawBillboardFrame(ctx, w, h, '#f5d05a', 'rgba(245,245,245,0.5)');
}

/* ---------------- 品牌灯箱画布（2× DPI：横向 2048×320 / 竖向 512×2048） ---------------- */

/* ---------------- 屋顶 / 雨棚镂空发光字画布（Channel Letters） ---------------- */

function createChannelLetterTexture(
  text: string,
  subtitle: string,
  fg: string,
  widthPx: number,
  heightPx: number,
): THREE.CanvasTexture | null {
  return createSrgbCanvasTexture(widthPx, heightPx, (ctx, w, h) => {
    const chars = Array.from(text);
    const hasSub = subtitle.trim().length > 0;
    const mainAreaH = hasSub ? h * 0.82 : h;
    const availableW = w * 0.88;
    const baseFont = Math.min(
      mainAreaH * 0.86,
      (availableW / Math.max(chars.length, 1)) * 0.86,
    );
    const fontSize = Math.floor(baseFont);
    const rawSpacing =
      chars.length > 1 ? (availableW - chars.length * fontSize) / (chars.length - 1) : 0;
    const spacing = Math.round(
      Math.max(fontSize * 0.08, Math.min(fontSize * 0.62, rawSpacing)),
    );
    const totalWidth = chars.length * fontSize + (chars.length - 1) * spacing;
    const startX = (w - totalWidth) / 2 + fontSize / 2;
    const centerY = mainAreaH * 0.5 + h * 0.015;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 ${fontSize}px ${CJK_FONT}`;
    ctx.save();
    ctx.lineJoin = 'round';
    // 1) 深色字腔厚度剪影（下右错位），拉开字面与底板的明暗对比
    const depth = Math.max(6, fontSize * 0.05);
    ctx.fillStyle = 'rgba(20,8,6,0.92)';
    chars.forEach((ch, index) => {
      ctx.fillText(ch, startX + index * (fontSize + spacing) + depth, centerY + depth);
    });
    // 2) 暖色泛光 + 深色粗描边增加立体厚度
    ctx.shadowColor = 'rgba(245,176,64,0.85)';
    ctx.shadowBlur = Math.max(20, fontSize * 0.14);
    ctx.strokeStyle = 'rgba(38,12,6,0.94)';
    ctx.lineWidth = Math.max(10, fontSize * 0.08);
    chars.forEach((ch, index) => {
      ctx.strokeText(ch, startX + index * (fontSize + spacing), centerY);
    });
    // 3) 亮金渐变字面
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    const grad = ctx.createLinearGradient(0, centerY - fontSize * 0.55, 0, centerY + fontSize * 0.55);
    grad.addColorStop(0, '#f5f5f0');
    grad.addColorStop(0.45, fg);
    grad.addColorStop(1, '#f5d46a');
    ctx.fillStyle = grad;
    chars.forEach((ch, index) => {
      ctx.fillText(ch, startX + index * (fontSize + spacing), centerY);
    });
    ctx.restore();
    if (hasSub) {
      const subSize = Math.max(36, Math.round(h * 0.095));
      ctx.font = `800 ${subSize}px ${LATIN_FONT}`;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(20,8,6,0.88)';
      ctx.lineWidth = Math.max(8, subSize * 0.18);
      ctx.strokeText(subtitle, w / 2, h * 0.925);
      ctx.fillStyle = 'rgba(245,226,150,0.95)';
      ctx.shadowColor = 'rgba(245,160,60,0.6)';
      ctx.shadowBlur = subSize * 0.5;
      ctx.fillText(subtitle, w / 2, h * 0.925);
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
    }
  });
}

/* ---------------- 高对比粗体中文：深色粗描边 + 柔影 + 亮色渐变填充 ---------------- */

/**
 * 小尺度可读性关键：先以深色粗描边（含柔和投影）压出每个字的轮廓，再叠加 近白→品牌亮色
 * 竖向渐变。1280 截图中 6–10 px 的字形仍能保持清晰块面，不会被亮底或高光糊成一团。
 */
function drawOutlinedChars(
  ctx: CanvasRenderingContext2D,
  chars: string[],
  startX: number,
  step: number,
  cy: number,
  fontSize: number,
  fill: string,
): void {
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 ${fontSize}px ${CJK_FONT}`;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  // 第一遍：深色粗描边 + 投影，勾勒清晰字形边界
  ctx.shadowColor = 'rgba(0,0,0,0.68)';
  ctx.shadowBlur = Math.max(6, fontSize * 0.09);
  ctx.shadowOffsetY = Math.max(3, fontSize * 0.04);
  ctx.strokeStyle = 'rgba(12,6,6,0.96)';
  ctx.lineWidth = Math.max(8, fontSize * 0.14);
  chars.forEach((ch, index) => {
    ctx.strokeText(ch, startX + index * step, cy);
  });
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  // 第二遍：亮色竖向渐变填充
  const grad = ctx.createLinearGradient(0, cy - fontSize * 0.45, 0, cy + fontSize * 0.45);
  grad.addColorStop(0, '#f5f5f5');
  grad.addColorStop(0.55, fill);
  grad.addColorStop(1, fill);
  ctx.fillStyle = grad;
  chars.forEach((ch, index) => {
    ctx.fillText(ch, startX + index * step, cy);
  });
  ctx.restore();
}

/* ---------------- 旗舰店“人民商场”主入口巨幅灯箱横匾（1024×224，对应 11.0×2.4 m 面板） ---------------- */

function createFlagshipFasciaTexture(): THREE.CanvasTexture | null {
  // 2× DPI：2048×448 画布，在 1024×224 逻辑坐标中绘制
  return createSrgbCanvasTexture(2048, 448, (ctx, w, h) => {
    ctx.save();
    ctx.scale(w / 1024, h / 224);
    w = 1024;
    h = 224;
    // 深绛红底板（中段压暗）提对比，弱化高光扫掠避免午后强光下洗白
    const bg = ctx.createLinearGradient(0, 0, w, 0);
    bg.addColorStop(0, '#6b0811');
    bg.addColorStop(0.5, '#9c1019');
    bg.addColorStop(1, '#6b0811');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    const sweep = ctx.createRadialGradient(w * 0.54, -36, 10, w * 0.54, -36, w * 0.68);
    sweep.addColorStop(0, 'rgba(245,214,140,0.22)');
    sweep.addColorStop(1, 'rgba(245,214,140,0)');
    ctx.fillStyle = sweep;
    ctx.fillRect(0, 0, w, h);
    // 斜向丝绸高光带（提升灯箱质感层次，不洗白品牌底色）
    ctx.save();
    ctx.globalAlpha = 0.1;
    ctx.fillStyle = '#f5e0a8';
    ctx.beginPath();
    ctx.moveTo(w * 0.16, 0);
    ctx.lineTo(w * 0.3, 0);
    ctx.lineTo(w * 0.18, h);
    ctx.lineTo(w * 0.04, h);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(w * 0.78, 0);
    ctx.lineTo(w * 0.86, 0);
    ctx.lineTo(w * 0.74, h);
    ctx.lineTo(w * 0.66, h);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    // 鎏金细竖条（低对比，避免干扰字形）
    ctx.fillStyle = 'rgba(245,205,110,0.08)';
    for (let x = 218; x < w - 160; x += 40) ctx.fillRect(x, 20, 2, h - 40);
    // 上下渐晕
    const vig = ctx.createLinearGradient(0, 0, 0, h);
    vig.addColorStop(0, 'rgba(0,0,0,0.34)');
    vig.addColorStop(0.24, 'rgba(0,0,0,0)');
    vig.addColorStop(0.8, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(0,0,0,0.4)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, w, h);
    // 高对比多层金框：深色外唇 + 鎏金主框 + 内圈金线 + 四角金饰块
    ctx.strokeStyle = 'rgba(14,6,6,0.96)';
    ctx.lineWidth = 7;
    ctx.strokeRect(4, 4, w - 8, h - 8);
    ctx.strokeStyle = '#f5d05a';
    ctx.lineWidth = 5;
    ctx.strokeRect(10, 10, w - 20, h - 20);
    ctx.strokeStyle = 'rgba(245,236,180,0.42)';
    ctx.lineWidth = 2;
    ctx.strokeRect(18, 18, w - 36, h - 36);
    ctx.fillStyle = '#f5d05a';
    for (const [qx, qy] of [
      [10, 10],
      [w - 26, 10],
      [10, h - 26],
      [w - 26, h - 26],
    ] as const) {
      ctx.fillRect(qx, qy, 16, 16);
    }
    // 左侧 RM 金色圆章
    const bx = 104;
    const by = h * 0.5;
    const badgeGrad = ctx.createRadialGradient(bx - 18, by - 24, 6, bx, by, 82);
    badgeGrad.addColorStop(0, '#f5f5c4');
    badgeGrad.addColorStop(0.55, '#f5d35a');
    badgeGrad.addColorStop(1, '#e0911f');
    ctx.fillStyle = badgeGrad;
    ctx.beginPath();
    ctx.arc(bx, by, 76, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(16,8,8,0.94)';
    ctx.lineWidth = 8;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(245,245,235,0.55)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(bx, by, 82, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = '#6b0811';
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.arc(bx, by, 62, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = '#6b0811';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 56px ${LATIN_FONT}`;
    ctx.fillText('RM', bx, by + 3);
    // 主标题（4 字 150 px 粗体 + 0.17em 字距 + 深色粗描边，SE 机位 1280 下 ≈7–10 px/字仍清晰可辨）
    const titleSize = 150;
    const titleGap = 26;
    const titleStep = titleSize + titleGap;
    const titleStart = 540 - (titleSize * 4 + titleGap * 3) / 2 + titleSize / 2;
    drawOutlinedChars(ctx, ['人', '民', '商', '场'], titleStart, titleStep, 96, titleSize, '#f5df8e');
    // 拉丁副标（深色粗描边 + 暖金填充，提升小尺度对比）
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.font = `800 27px ${LATIN_FONT}`;
    ctx.strokeStyle = 'rgba(18,8,8,0.9)';
    ctx.lineWidth = 5;
    ctx.strokeText('RENMIN DEPARTMENT STORE  ·  FLAGSHIP', 540, 192);
    ctx.shadowColor = 'rgba(0,0,0,0.6)';
    ctx.shadowBlur = 5;
    ctx.shadowOffsetY = 1.5;
    ctx.fillStyle = '#f5e2a0';
    ctx.fillText('RENMIN DEPARTMENT STORE  ·  FLAGSHIP', 540, 192);
    ctx.restore();
    // 右侧楼层角标（内外双线 + 高对比描边）
    roundRectPath(ctx, 892, 64, 108, 96, 18);
    const chipGrad = ctx.createLinearGradient(0, 64, 0, 160);
    chipGrad.addColorStop(0, '#f5f0b4');
    chipGrad.addColorStop(1, '#f5c247');
    ctx.fillStyle = chipGrad;
    ctx.fill();
    ctx.strokeStyle = 'rgba(16,8,8,0.9)';
    ctx.lineWidth = 4;
    ctx.stroke();
    roundRectPath(ctx, 899, 71, 94, 82, 13);
    ctx.strokeStyle = 'rgba(107,8,17,0.55)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#6b0811';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 48px ${LATIN_FONT}`;
    ctx.fillText('1F', 946, 114);
    ctx.restore();
  });
}

/* ---------------- 西端主力店“周大福”巨型灯箱横匾（1024×212，对应 10.6×2.2 m 面板） ---------------- */

function createChowTaiFookFasciaTexture(): THREE.CanvasTexture | null {
  // 2× DPI：2048×424 画布，在 1024×212 逻辑坐标中绘制
  return createSrgbCanvasTexture(2048, 424, (ctx, w, h) => {
    ctx.save();
    ctx.scale(w / 1024, h / 212);
    w = 1024;
    h = 212;
    // 深绯红底板（中段略亮、两侧压暗）+ 顶部暖金扫掠
    const bg = ctx.createLinearGradient(0, 0, w, 0);
    bg.addColorStop(0, '#470408');
    bg.addColorStop(0.5, '#8a0d15');
    bg.addColorStop(1, '#470408');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    const sweep = ctx.createRadialGradient(w * 0.52, -34, 10, w * 0.52, -34, w * 0.68);
    sweep.addColorStop(0, 'rgba(245,214,140,0.22)');
    sweep.addColorStop(1, 'rgba(245,214,140,0)');
    ctx.fillStyle = sweep;
    ctx.fillRect(0, 0, w, h);
    // 斜向丝绸高光带（提升横匾质感层次，不洗白品牌底色）
    ctx.save();
    ctx.globalAlpha = 0.1;
    ctx.fillStyle = '#f5e0a8';
    ctx.beginPath();
    ctx.moveTo(w * 0.18, 0);
    ctx.lineTo(w * 0.3, 0);
    ctx.lineTo(w * 0.2, h);
    ctx.lineTo(w * 0.08, h);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(w * 0.76, 0);
    ctx.lineTo(w * 0.84, 0);
    ctx.lineTo(w * 0.74, h);
    ctx.lineTo(w * 0.66, h);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    // 鎏金细竖条（低对比，不干扰字形）
    ctx.fillStyle = 'rgba(245,205,110,0.07)';
    for (let x = 132; x < w - 110; x += 40) ctx.fillRect(x, 18, 2, h - 36);
    // 上下渐晕
    const vig = ctx.createLinearGradient(0, 0, 0, h);
    vig.addColorStop(0, 'rgba(0,0,0,0.34)');
    vig.addColorStop(0.24, 'rgba(0,0,0,0)');
    vig.addColorStop(0.8, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(0,0,0,0.4)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, w, h);
    // 高对比多层金框：深色外唇 + 鎏金主框 + 内圈金线 + 四角金饰块
    ctx.strokeStyle = 'rgba(14,6,6,0.96)';
    ctx.lineWidth = 7;
    ctx.strokeRect(4, 4, w - 8, h - 8);
    ctx.strokeStyle = '#f5d05a';
    ctx.lineWidth = 5;
    ctx.strokeRect(10, 10, w - 20, h - 20);
    ctx.strokeStyle = 'rgba(245,236,180,0.42)';
    ctx.lineWidth = 2;
    ctx.strokeRect(17, 17, w - 34, h - 34);
    ctx.fillStyle = '#f5d05a';
    for (const [qx, qy] of [
      [10, 10],
      [w - 26, 10],
      [10, h - 26],
      [w - 26, h - 26],
    ] as const) {
      ctx.fillRect(qx, qy, 16, 16);
    }
    // 左侧 CTF 金色圆章
    const bx = 64;
    const by = h * 0.5;
    const badgeGrad = ctx.createRadialGradient(bx - 12, by - 16, 4, bx, by, 52);
    badgeGrad.addColorStop(0, '#f5f5c4');
    badgeGrad.addColorStop(0.55, '#f5d35a');
    badgeGrad.addColorStop(1, '#e0911f');
    ctx.fillStyle = badgeGrad;
    ctx.beginPath();
    ctx.arc(bx, by, 46, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(16,8,8,0.94)';
    ctx.lineWidth = 7;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(245,245,235,0.55)';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(bx, by, 51, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = '#5a0a10';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(bx, by, 36, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = '#5a0a10';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 32px ${LATIN_FONT}`;
    ctx.fillText('CTF', bx, by + 2);
    // 主标题“周大福”：168 px 粗体 + 横向 1.45× 加宽（抵消斜视角横向压缩）+ 深色粗描边
    const title = ['周', '大', '福'];
    const size = 168;
    const stretch = 1.45;
    const step = 258;
    const cy = 100;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 ${size}px ${CJK_FONT}`;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(18,8,8,0.96)';
    title.forEach((ch, i) => {
      ctx.save();
      ctx.translate(524 + (i - 1) * step, cy);
      ctx.scale(stretch, 1);
      ctx.shadowColor = 'rgba(0,0,0,0.66)';
      ctx.shadowBlur = 16;
      ctx.shadowOffsetY = 7;
      ctx.lineWidth = (size * 0.14) / stretch;
      ctx.strokeText(ch, 0, 0);
      ctx.restore();
    });
    const grad = ctx.createLinearGradient(0, cy - size * 0.46, 0, cy + size * 0.46);
    grad.addColorStop(0, '#f5f5f0');
    grad.addColorStop(0.5, '#f5e9a8');
    grad.addColorStop(1, '#f5c94d');
    ctx.fillStyle = grad;
    title.forEach((ch, i) => {
      ctx.save();
      ctx.translate(524 + (i - 1) * step, cy);
      ctx.scale(stretch, 1);
      ctx.fillText(ch, 0, 0);
      ctx.restore();
    });
    ctx.restore();
    // 右侧楼层角标（内外双线 + 高对比描边）
    roundRectPath(ctx, 930, 74, 72, 64, 14);
    const chipGrad = ctx.createLinearGradient(0, 74, 0, 138);
    chipGrad.addColorStop(0, '#f5f0b4');
    chipGrad.addColorStop(1, '#f5c247');
    ctx.fillStyle = chipGrad;
    ctx.fill();
    ctx.strokeStyle = 'rgba(16,8,8,0.9)';
    ctx.lineWidth = 3.5;
    ctx.stroke();
    roundRectPath(ctx, 935, 79, 62, 54, 10);
    ctx.strokeStyle = 'rgba(90,10,16,0.55)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#5a0a10';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 34px ${LATIN_FONT}`;
    ctx.fillText('1F', 966, 108);
    ctx.restore();
  });
}

/* ---------------- 品牌灯箱画布（2× DPI：横向 2048×(2h) / 竖向 512×2048；逻辑坐标 1024×h / 256×1024） ---------------- */

function createLightboxTexture(spec: BrandSpec, vertical: boolean, horizontalHeight = 160): THREE.CanvasTexture | null {
  // 2× DPI：横向 2048×(2h) / 竖向 512×2048，在逻辑坐标（1024×h / 256×1024）中绘制
  if (vertical) {
    return createSrgbCanvasTexture(512, 2048, (ctx, w, h) => {
      ctx.save();
      ctx.scale(w / 256, h / 1024);
      drawVerticalLightbox(ctx, 256, 1024, spec);
      ctx.restore();
    });
  }
  return createSrgbCanvasTexture(2048, horizontalHeight * 2, (ctx, w, h) => {
    ctx.save();
    ctx.scale(w / 1024, h / horizontalHeight);
    drawHorizontalLightbox(ctx, 1024, horizontalHeight, spec);
    ctx.restore();
  });
}

function paintLightboxBackdrop(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  spec: BrandSpec,
  vertical: boolean,
): void {
  const bg = vertical ? ctx.createLinearGradient(0, 0, 0, h) : ctx.createLinearGradient(0, 0, w, 0);
  if (vertical) {
    bg.addColorStop(0, spec.bg2);
    bg.addColorStop(0.45, spec.bg1);
    bg.addColorStop(1, spec.bg1);
  } else {
    bg.addColorStop(0, spec.bg1);
    bg.addColorStop(0.55, spec.bg2);
    bg.addColorStop(1, spec.bg1);
  }
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  // 高光扫掠
  const glow = ctx.createRadialGradient(w * 0.3, h * 0.08, 8, w * 0.3, h * 0.08, Math.max(w, h) * 0.55);
  glow.addColorStop(0, 'rgba(245,245,245,0.18)');
  glow.addColorStop(1, 'rgba(245,245,245,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);

  if (spec.style === 'neon') {
    // 霓虹斜纹 + 扫描线
    ctx.save();
    ctx.globalAlpha = 0.2;
    for (const [color, offset] of [
      ['#35e6f5', 0.05],
      ['#f54fd8', 0.82],
    ] as const) {
      ctx.fillStyle = color;
      ctx.beginPath();
      if (vertical) {
        ctx.moveTo(0, h * offset);
        ctx.lineTo(w, h * offset + 70);
        ctx.lineTo(w, h * offset + 100);
        ctx.lineTo(0, h * offset + 30);
      } else {
        ctx.moveTo(w * offset, 0);
        ctx.lineTo(w * offset + 74, 0);
        ctx.lineTo(w * offset + 16, h);
        ctx.lineTo(w * offset - 58, h);
      }
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
    ctx.strokeStyle = 'rgba(245,245,245,0.08)';
    ctx.lineWidth = 2;
    for (let y = 6; y < h; y += 8) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
  } else if (spec.style === 'gold') {
    // 鎏金细竖条 + 菱形角饰
    ctx.fillStyle = 'rgba(245,215,120,0.16)';
    if (vertical) {
      for (let x = 22; x < w; x += 42) ctx.fillRect(x, 0, 4, h);
    } else {
      for (let y = 18; y < h; y += 34) ctx.fillRect(0, y, w, 3);
    }
    ctx.fillStyle = spec.accent;
    const diamonds: Array<[number, number]> = vertical
      ? [
          [w * 0.5, 36],
          [w * 0.5, h - 36],
        ]
      : [
          [20, h * 0.5],
          [w - 20, h * 0.5],
        ];
    for (const [dx, dy] of diamonds) {
      ctx.beginPath();
      ctx.moveTo(dx, dy - 10);
      ctx.lineTo(dx + 10, dy);
      ctx.lineTo(dx, dy + 10);
      ctx.lineTo(dx - 10, dy);
      ctx.closePath();
      ctx.fill();
    }
  } else if (spec.style === 'fastfood') {
    // 快餐斜红白装饰带
    ctx.save();
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = spec.accent;
    if (vertical) {
      ctx.fillRect(0, 14, w, 12);
      ctx.fillRect(0, h - 26, w, 12);
    } else {
      ctx.fillRect(0, 0, w, 8);
      ctx.fillRect(0, h - 12, w, 12);
    }
    ctx.restore();
    ctx.fillStyle = 'rgba(245,245,245,0.1)';
    ctx.beginPath();
    if (vertical) {
      ctx.moveTo(0, 170);
      ctx.lineTo(w, 240);
      ctx.lineTo(w, 320);
      ctx.lineTo(0, 250);
    } else {
      ctx.moveTo(w * 0.72, 0);
      ctx.lineTo(w * 0.82, 0);
      ctx.lineTo(w * 0.72, h);
      ctx.lineTo(w * 0.62, h);
    }
    ctx.closePath();
    ctx.fill();
  } else {
    // 品牌柔和光带
    ctx.fillStyle = 'rgba(245,245,245,0.1)';
    ctx.beginPath();
    if (vertical) {
      ctx.moveTo(0, 200);
      ctx.lineTo(w, 270);
      ctx.lineTo(w, 330);
      ctx.lineTo(0, 260);
    } else {
      ctx.moveTo(w * 0.58, 0);
      ctx.lineTo(w * 0.74, 0);
      ctx.lineTo(w * 0.64, h);
      ctx.lineTo(w * 0.48, h);
    }
    ctx.closePath();
    ctx.fill();
  }

  // 上下渐晕：压暗边缘、集中视线到文字区，并增强字形与底板的明暗对比
  const vig = ctx.createLinearGradient(0, 0, 0, h);
  vig.addColorStop(0, 'rgba(0,0,0,0.42)');
  vig.addColorStop(0.26, 'rgba(0,0,0,0)');
  vig.addColorStop(0.76, 'rgba(0,0,0,0)');
  vig.addColorStop(1, 'rgba(0,0,0,0.46)');
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, w, h);
  // 侧向压暗（横向灯箱左右边缘收暗，增强中段文字对比）
  if (!vertical) {
    const sideVig = ctx.createLinearGradient(0, 0, w, 0);
    sideVig.addColorStop(0, 'rgba(0,0,0,0.28)');
    sideVig.addColorStop(0.16, 'rgba(0,0,0,0)');
    sideVig.addColorStop(0.84, 'rgba(0,0,0,0)');
    sideVig.addColorStop(1, 'rgba(0,0,0,0.28)');
    ctx.fillStyle = sideVig;
    ctx.fillRect(0, 0, w, h);
  }

  // 高对比多层外框：深色外唇 + 品牌亮色主框 + 内圈亮线 + 四角双色角花
  ctx.strokeStyle = 'rgba(12,8,8,0.94)';
  ctx.lineWidth = vertical ? 8 : 6;
  ctx.strokeRect(3, 3, w - 6, h - 6);
  ctx.strokeStyle = spec.accent;
  ctx.lineWidth = vertical ? 5 : 4;
  ctx.strokeRect(9, 9, w - 18, h - 18);
  ctx.strokeStyle = 'rgba(245,245,245,0.42)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(17, 17, w - 34, h - 34);
  const cornerLen = vertical ? 26 : 22;
  const cornerInset = 15;
  for (const [cx, cy, dx, dy] of [
    [cornerInset, cornerInset, 1, 1],
    [w - cornerInset, cornerInset, -1, 1],
    [cornerInset, h - cornerInset, 1, -1],
    [w - cornerInset, h - cornerInset, -1, -1],
  ] as const) {
    ctx.strokeStyle = 'rgba(12,8,8,0.92)';
    ctx.lineWidth = (vertical ? 5 : 4) + 3;
    ctx.beginPath();
    ctx.moveTo(cx + dx * cornerLen, cy);
    ctx.lineTo(cx, cy);
    ctx.lineTo(cx, cy + dy * cornerLen);
    ctx.stroke();
    ctx.strokeStyle = spec.accent;
    ctx.lineWidth = vertical ? 5 : 4;
    ctx.beginPath();
    ctx.moveTo(cx + dx * cornerLen, cy);
    ctx.lineTo(cx, cy);
    ctx.lineTo(cx, cy + dy * cornerLen);
    ctx.stroke();
  }
}

function drawBadge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  spec: BrandSpec,
): void {
  ctx.fillStyle = spec.badgeBg;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fill();
  // 深色外圈 + 品牌色内圈：小尺度下圆章边界清晰
  ctx.strokeStyle = 'rgba(12,6,6,0.94)';
  ctx.lineWidth = Math.max(5, radius * 0.14);
  ctx.stroke();
  ctx.strokeStyle = spec.accent;
  ctx.lineWidth = Math.max(3, radius * 0.075);
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.86, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = spec.badgeFg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const len = spec.badge.length;
  const fontPx = len <= 1 ? radius * 1.12 : len === 2 ? radius * 0.82 : len === 3 ? radius * 0.62 : radius * 0.46;
  ctx.font = `900 ${Math.round(fontPx)}px ${LATIN_FONT}`;
  ctx.fillText(spec.badge, cx, cy + radius * 0.05);
}

function drawHorizontalLightbox(ctx: CanvasRenderingContext2D, w: number, h: number, spec: BrandSpec): void {
  paintLightboxBackdrop(ctx, w, h, spec, false);
  // 自适应版式：徽标 / 楼层角标按高度比例 k 缩放，中文主名最大化占满灯箱高度与中段宽度，
  // 不再为拉丁副标让位 → 字高比旧版 (+60–85%)，配合粗描边在 1280 截图保持可读。
  const k = h / 160;
  const kb = Math.min(k, 1.18);
  const badgeR = 46 * kb;
  const badgeX = badgeR + 18 * kb;
  drawBadge(ctx, badgeX, h * 0.5, badgeR, spec);
  const chipW = 100 * kb;
  const chipH = 72 * kb;
  const chipX = w - 18 - chipW;
  const chipY = (h - chipH) / 2;
  const areaL = badgeX + badgeR + 16;
  const areaR = chipX - 16;
  const chars = Array.from(spec.name);
  const len = Math.max(chars.length, 1);
  const spacingFor = (s: number): number => Math.max(3, Math.round(s * 0.06));
  // 字号同时受高度（≈0.80h）与可用宽度约束，逐级收敛到恰好铺满
  let size = Math.floor(Math.min(h * 0.8, 132 * k));
  while (size > 36 && len * size + (len - 1) * spacingFor(size) > areaR - areaL) size -= 2;
  // 短品牌名（3–4 字）字号受高度封顶后仍有横向余量：把余量摊进字距（≤0.42em），
  // 让文字横向铺满灯箱中段 —— 斜视角下每字多出约 1.5–2.4× 可分辨宽度
  let spacing = spacingFor(size);
  if (len > 1) {
    const spare = areaR - areaL - len * size;
    if (spare > 0) {
      spacing = Math.min(Math.round(size * 0.42), Math.max(spacing, Math.floor(spare / (len - 1))));
    }
    while (spacing > 3 && len * size + (len - 1) * spacing > areaR - areaL) spacing -= 1;
  }
  const totalW = len * size + (len - 1) * spacing;
  const startX = (areaL + areaR) / 2 - totalW / 2 + size / 2;
  drawOutlinedChars(ctx, chars, startX, size + spacing, h * 0.5, size, spec.fg);
  // 右侧楼层角标（深色粗描边 + 内圈亮线）
  roundRectPath(ctx, chipX, chipY, chipW, chipH, 14 * kb);
  ctx.fillStyle = spec.accent;
  ctx.fill();
  ctx.strokeStyle = 'rgba(10,6,6,0.82)';
  ctx.lineWidth = 3;
  ctx.stroke();
  roundRectPath(ctx, chipX + 4, chipY + 4, chipW - 8, chipH - 8, 10 * kb);
  ctx.strokeStyle = 'rgba(245,245,245,0.45)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = spec.bg1;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 ${Math.round(chipH * 0.5)}px ${LATIN_FONT}`;
  ctx.fillText(spec.floor, chipX + chipW / 2, chipY + chipH / 2 + 2);
}

function drawVerticalLightbox(ctx: CanvasRenderingContext2D, w: number, h: number, spec: BrandSpec): void {
  paintLightboxBackdrop(ctx, w, h, spec, true);
  drawBadge(ctx, w * 0.5, 88, 50, spec);
  const chars = Array.from(spec.name);
  const areaTop = 196;
  const areaBottom = h - 188;
  const step = Math.min((areaBottom - areaTop) / Math.max(chars.length, 1), 130);
  const startY = areaTop + (areaBottom - areaTop - step * chars.length) / 2 + step / 2;
  const fontSize = Math.min(112, Math.floor(step * 0.9));
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 ${fontSize}px ${CJK_FONT}`;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.shadowColor = 'rgba(0,0,0,0.68)';
  ctx.shadowBlur = Math.max(6, fontSize * 0.09);
  ctx.shadowOffsetY = Math.max(3, fontSize * 0.04);
  ctx.strokeStyle = 'rgba(12,6,6,0.96)';
  ctx.lineWidth = Math.max(8, fontSize * 0.14);
  chars.forEach((ch, index) => {
    ctx.strokeText(ch, w * 0.5, startY + index * step);
  });
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  const grad = ctx.createLinearGradient(0, areaTop, 0, areaBottom);
  grad.addColorStop(0, '#f5f5f5');
  grad.addColorStop(0.5, spec.fg);
  grad.addColorStop(1, spec.fg);
  ctx.fillStyle = grad;
  chars.forEach((ch, index) => {
    ctx.fillText(ch, w * 0.5, startY + index * step);
  });
  ctx.restore();
  // 底部楼层角标（深色描边 + 高对比色块）
  const chipW = 116;
  const chipH = 54;
  roundRectPath(ctx, (w - chipW) / 2, h - 104, chipW, chipH, 13);
  ctx.fillStyle = spec.accent;
  ctx.fill();
  ctx.strokeStyle = 'rgba(12,6,6,0.85)';
  ctx.lineWidth = 4;
  ctx.stroke();
  ctx.fillStyle = spec.bg1;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 30px ${LATIN_FONT}`;
  ctx.fillText(spec.floor, w * 0.5, h - 104 + chipH / 2 + 2);
}

/* ---------------- 弧形曲面几何（转角 LED 巨幕 / 边框） ---------------- */

function buildArcStrip(
  radius: number,
  a0: number,
  a1: number,
  y0: number,
  y1: number,
  segments: number,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const segs = Math.max(1, Math.floor(segments));
  // 从 a1（南侧 / 画面左）向 a0（东侧 / 画面右）展开，保证站在南侧看屏幕文字正向
  for (let i = 0; i <= segs; i += 1) {
    const t = i / segs;
    const a = a1 - (a1 - a0) * t;
    const x = CORNER_CX + radius * Math.cos(a);
    const z = CORNER_CZ + radius * Math.sin(a);
    positions.push(x, y0, z, x, y1, z);
    uvs.push(t, 0, t, 1);
  }
  for (let i = 0; i < segs; i += 1) {
    const bl = i * 2;
    const tl = bl + 1;
    const br = bl + 2;
    const tr = bl + 3;
    indices.push(bl, br, tr, bl, tr, tl);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}
