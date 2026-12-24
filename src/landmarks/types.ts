import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * 地标模块公共契约。
 *
 * 坐标约定：Three.js 右手系 Local ENU，单位米。
 *   +X = East, +Y = Up, -Z = North（即 +Z 朝南，建筑主立面默认朝 +Z）。
 * 每个地标 group 以局部原点 (0, 0, 0) 为中心构建，
 * 主装配器按 LandmarkRecord 的 anchor_xyz 与 yaw_rad 落位。
 */

/** 碰撞线段 [x1, z1, x2, z2]，局部 XZ 平面（由 buildLandmarks 变换到世界坐标）。 */
export type ColliderSegment = [number, number, number, number];

export interface LandmarkRecord {
  id?: string;
  kind?: string;
  name_zh?: string;
  name?: string;
  /** IR 字段：前端自定义 3D 模块键，如 'landmark.xiaoxian_square'。 */
  geometry_module?: string;
  /** IR 字段：局部平面坐标 [x_east, z_south]。 */
  position?: [number, number];
  /** 主装配器落位锚点（优先于 position）。 */
  anchor_xyz?: [number, number, number];
  /** 主装配器绕 +Y 轴偏航角（弧度）。 */
  yaw_rad?: number;
  /** 兼容别名。 */
  yaw?: number;
  category?: string;
  tags?: string[];
  overrides?: {
    carve_zone?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** 共享材质覆盖表：键名与各地标内部材质 key 对齐，未命中时回退到内置调色板。 */
export type LandmarkMaterialMap = Record<string, THREE.Material | undefined>;

export interface LandmarkBuildOptions {
  record?: LandmarkRecord;
  materials?: LandmarkMaterialMap;
  seed?: number;
}

export interface LandmarkBuildResult {
  group: THREE.Group;
  colliders: ColliderSegment[];
  labelZh: string;
}

export type LandmarkFactory = (options?: LandmarkBuildOptions) => LandmarkBuildResult;

export interface LandmarkStats {
  triangles: number;
  meshes: number;
  colliders: number;
}

/* ------------------------------------------------------------------ */
/* 材质调色板：低饱和、写实的鲁西南县城色系                             */
/* ------------------------------------------------------------------ */

export interface MaterialSpec {
  color: number;
  roughness?: number;
  metalness?: number;
  emissive?: number;
  emissiveIntensity?: number;
  transparent?: boolean;
  opacity?: number;
  side?: THREE.Side;
  flatShading?: boolean;
  map?: THREE.Texture | null;
}

/** 统一调色板，供 5 个地标共享低饱和色。 */
export const PALETTE = {
  graniteWarm: 0xd6d1c5,
  graniteLight: 0xc9c5bb,
  graniteMid: 0xa8a59d,
  graniteDark: 0x7c7a74,
  asphalt: 0x4a4c4f,
  asphaltLight: 0x5b5d60,
  concrete: 0xbdbab2,
  concreteLight: 0xd2cfc6,
  concreteDark: 0x8f8d87,
  roofTile: 0x3d4146,
  roofRidge: 0x2c3035,
  vermilion: 0x93352e,
  vermilionDark: 0x6f2723,
  gold: 0xc2a055,
  goldBright: 0xd8b96a,
  bronze: 0x6f5c3e,
  stoneBeige: 0xd8d2c1,
  stoneWhite: 0xe3dfd4,
  stoneGrey: 0xb3b1a9,
  glassBlue: 0x6e8493,
  glassDark: 0x3d4c57,
  metalDark: 0x343a40,
  metalMid: 0x6b7278,
  metalLight: 0xaeb4b8,
  windowDark: 0x33424e,
  grass: 0x6d8a58,
  hedge: 0x557146,
  foliage: 0x5f7d4f,
  foliageLight: 0x7b9466,
  trunk: 0x6a5745,
  redFlag: 0xb32426,
  ledFrame: 0x25282c,
  white: 0xf2f0eb,
} as const;

/**
 * 材质缓存与覆盖解析。
 * 传入的 materials 若含同名 THREE.Material，则优先使用。
 */
export class MaterialPalette {
  private readonly cache = new Map<string, THREE.MeshStandardMaterial>();

  constructor(private readonly overrides?: LandmarkMaterialMap) {}

  standard(key: string, spec: MaterialSpec): THREE.MeshStandardMaterial {
    const override = this.overrides?.[key];
    if (override && (override as THREE.Material).isMaterial) {
      return override as THREE.MeshStandardMaterial;
    }
    let material = this.cache.get(key);
    if (!material) {
      material = new THREE.MeshStandardMaterial({
        color: spec.color,
        roughness: spec.roughness ?? 0.85,
        metalness: spec.metalness ?? 0.02,
        emissive: spec.emissive ?? 0x000000,
        emissiveIntensity: spec.emissiveIntensity ?? 1,
        transparent: spec.transparent ?? false,
        opacity: spec.opacity ?? 1,
        side: spec.side ?? THREE.FrontSide,
        flatShading: spec.flatShading ?? false,
      });
      if (spec.map) {
        material.map = spec.map;
        material.needsUpdate = true;
      }
      // 记录“该材质是否按贴图材质创建”（Node 无 document 时贴图可能为 null，仍需保持批处理分类一致）
      material.userData.landmarkTextured = spec.map !== undefined;
      this.cache.set(key, material);
    }
    return material;
  }
}

/* ------------------------------------------------------------------ */
/* Canvas 中文贴图                                                     */
/* ------------------------------------------------------------------ */

export type CanvasDraw = (ctx: CanvasRenderingContext2D, width: number, height: number) => void;

/** 程序化贴图高光通道上限：严格低于纯白 (255,255,255)，防止文字/高光过曝。 */
const CANVAS_HIGHLIGHT_MAX = 245;

/**
 * 将画布像素的 RGB 通道钳制到 <= CANVAS_HIGHLIGHT_MAX（保留 alpha）。
 * 仅用于 types.ts 内的颜色贴图生成器；法线/数据贴图不经过此函数。
 */
function clampCanvasHighlights(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  try {
    const image = ctx.getImageData(0, 0, width, height);
    const data = image.data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > CANVAS_HIGHLIGHT_MAX) data[i] = CANVAS_HIGHLIGHT_MAX;
      if (data[i + 1] > CANVAS_HIGHLIGHT_MAX) data[i + 1] = CANVAS_HIGHLIGHT_MAX;
      if (data[i + 2] > CANVAS_HIGHLIGHT_MAX) data[i + 2] = CANVAS_HIGHLIGHT_MAX;
    }
    ctx.putImageData(image, 0, 0);
  } catch {
    // 受限环境无法读回像素时保持原绘制结果，不中断贴图生成。
  }
}

/** 浏览器环境下创建 CanvasTexture；无 document 时返回 null 供调用方降级。 */
export function createCanvasTexture(
  width: number,
  height: number,
  draw: CanvasDraw,
  repeat?: [number, number],
): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  draw(ctx, width, height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  if (repeat) {
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(repeat[0], repeat[1]);
  }
  texture.needsUpdate = true;
  return texture;
}

export interface SignTextureOptions {
  width?: number;
  height?: number;
  background?: string;
  color?: string;
  fontFamily?: string;
  fontWeight?: string | number;
  /** 字号（像素），默认按宽度自适应。 */
  fontSize?: number;
  padding?: number;
  borderColor?: string;
  borderWidth?: number;
  vertical?: boolean;
  letterSpacing?: number;
  /** 底部小字副标题（可选）。 */
  subtitle?: string;
  subtitleColor?: string;
  subtitleSize?: number;
}

/**
 * 生成中文牌匾/标识贴图。background 传 'transparent' 可得到镂空字贴图。
 * 横向按字符数自动缩放，纵向可绘制竖排招牌。
 */
export function createSignTexture(text: string, options: SignTextureOptions = {}): THREE.CanvasTexture | null {
  const width = options.width ?? 1024;
  const height = options.height ?? 256;
  const background = options.background ?? '#2b2622';
  const color = options.color ?? '#e8c87a';
  const fontFamily =
    options.fontFamily ?? '"Songti SC", "STSong", "SimSun", "Noto Serif SC", "PingFang SC", "Microsoft YaHei", serif';
  const fontWeight = options.fontWeight ?? 700;
  const padding = options.padding ?? Math.round(height * 0.14);
  const borderColor = options.borderColor;
  const borderWidth = options.borderWidth ?? 0;
  const vertical = options.vertical ?? false;
  const letterSpacing = options.letterSpacing ?? 0;
  const subtitle = options.subtitle;
  const subtitleColor = options.subtitleColor ?? color;
  const subtitleSize = options.subtitleSize ?? Math.round(height * 0.16);

  return createCanvasTexture(width, height, (ctx) => {
    if (background !== 'transparent') {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, width, height);
    }
    if (borderColor && borderWidth > 0) {
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = borderWidth;
      const inset = borderWidth / 2 + 2;
      ctx.strokeRect(inset, inset, width - inset * 2, height - inset * 2);
    }

    const chars = Array.from(text);
    const subtitleSpace = subtitle ? subtitleSize * 1.7 : 0;
    const availW = width - padding * 2;
    const availH = height - padding * 2 - subtitleSpace;

    if (vertical) {
      const fontUnit = options.fontSize ?? Math.min((availW / chars.length) * 0.92, availH / Math.max(chars.length, 1) * 0.92);
      ctx.fillStyle = color;
      ctx.font = `${fontWeight} ${Math.floor(fontUnit)}px ${fontFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const step = Math.min(availH / chars.length, fontUnit * 1.08 + letterSpacing);
      const startY = padding + (availH - step * chars.length) / 2 + step / 2;
      chars.forEach((ch, index) => {
        ctx.fillText(ch, width / 2, startY + index * step);
      });
    } else {
      const perCharWidth = Math.max(1, availW / chars.length);
      const autoSize = Math.min(perCharWidth * 0.94 - letterSpacing, availH * 0.94);
      const fontSize = Math.floor(options.fontSize ?? autoSize);
      ctx.fillStyle = color;
      ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const totalWidth = chars.length * (fontSize + letterSpacing) - letterSpacing;
      const startX = (width - totalWidth) / 2 + fontSize / 2;
      const centerY = padding + availH / 2;
      chars.forEach((ch, index) => {
        ctx.fillText(ch, startX + index * (fontSize + letterSpacing), centerY);
      });
    }

    if (subtitle) {
      ctx.fillStyle = subtitleColor;
      const latin = /^[\x20-\x7e]+$/.test(subtitle);
      const subFont = latin
        ? `600 ${subtitleSize}px "Helvetica Neue", Arial, sans-serif`
        : `500 ${subtitleSize}px "PingFang SC", "Microsoft YaHei", sans-serif`;
      ctx.font = subFont;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(subtitle, width / 2, height - padding - subtitleSpace / 2 + subtitleSize * 0.2);
    }
    clampCanvasHighlights(ctx, width, height);
  });
}

/** 生成花岗岩/铺装/墙板类平铺贴图。 */
export interface TileTextureOptions {
  base?: string;
  joint?: string;
  accent?: string;
  cells?: number;
  size?: number;
  accentChance?: number;
  seed?: number;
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

export function createTileTexture(options: TileTextureOptions = {}): THREE.CanvasTexture | null {
  const size = options.size ?? 512;
  const cells = options.cells ?? 4;
  const base = options.base ?? '#cfcbc0';
  const joint = options.joint ?? 'rgba(70,66,60,0.28)';
  const accent = options.accent;
  const accentChance = options.accentChance ?? 0.12;
  const rand = mulberry32(options.seed ?? 1337);
  return createCanvasTexture(size, size, (ctx) => {
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, size, size);
    const cell = size / cells;
    for (let row = 0; row < cells; row += 1) {
      for (let col = 0; col < cells; col += 1) {
        const x = col * cell;
        const y = row * cell;
        const shade = (rand() - 0.5) * 0.07;
        ctx.fillStyle = shade > 0 ? `rgba(${CANVAS_HIGHLIGHT_MAX},${CANVAS_HIGHLIGHT_MAX},${CANVAS_HIGHLIGHT_MAX},${shade})` : `rgba(0,0,0,${-shade})`;
        ctx.fillRect(x, y, cell, cell);
        if (accent && rand() < accentChance) {
          ctx.fillStyle = accent;
          ctx.globalAlpha = 0.55;
          ctx.fillRect(x, y, cell, cell);
          ctx.globalAlpha = 1;
        }
      }
    }
    ctx.strokeStyle = joint;
    ctx.lineWidth = Math.max(1, size / 256);
    for (let i = 0; i <= cells; i += 1) {
      const p = i * cell;
      ctx.beginPath();
      ctx.moveTo(p, 0);
      ctx.lineTo(p, size);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, p);
      ctx.lineTo(size, p);
      ctx.stroke();
    }
    clampCanvasHighlights(ctx, size, size);
  });
}

/* ------------------------------------------------------------------ */
/* 写实建筑材质贴图库（512×512 程序化 CanvasTexture）                   */
/* ------------------------------------------------------------------ */

function hexToRgb(hex: string): [number, number, number] {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const num = Number.parseInt(h, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function hexRgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r},${g},${b},${alpha})`;
}

export interface WeatheredStoneTextureOptions {
  size?: number;
  /** 石材基色。 */
  base?: string;
  /** 灰缝颜色。 */
  mortar?: string;
  /** 偶发深浅异色石块的颜色。 */
  accent?: string;
  accentChance?: number;
  rows?: number;
  cols?: number;
  seed?: number;
  /** 单块明暗变化幅度（0–0.15）。 */
  variation?: number;
  /** 雨水污痕 / 风化强度（0–1）。 */
  grime?: number;
  /** 是否错缝砌筑。 */
  running?: boolean;
}

/**
 * 风化山东石灰岩 / 花岗岩条石贴图：错缝砌块、灰缝凹槽与高光棱边、
 * 块内色差与颗粒、竖向雨水污痕，替代刺眼的纯白石材。
 */
export function createWeatheredStoneTexture(options: WeatheredStoneTextureOptions = {}): THREE.CanvasTexture | null {
  const size = options.size ?? 512;
  const base = options.base ?? '#c9c2b1';
  const mortar = options.mortar ?? 'rgba(68,63,55,0.55)';
  const accent = options.accent ?? '#a9a08c';
  const accentChance = options.accentChance ?? 0.16;
  const rows = Math.max(1, options.rows ?? 4);
  const cols = Math.max(1, options.cols ?? 3);
  const variation = options.variation ?? 0.09;
  const grime = options.grime ?? 0.55;
  const running = options.running ?? true;
  const rand = mulberry32(options.seed ?? 1001);
  return createCanvasTexture(size, size, (ctx) => {
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, size, size);
    const cellH = size / rows;
    const cellW = size / cols;
    const joint = Math.max(2, size * 0.006);
    // 石块体块：色差 + 高光/阴影渐变 + 矿物颗粒
    for (let row = 0; row < rows; row += 1) {
      const offset = running && row % 2 === 1 ? cellW * 0.5 : 0;
      for (let col = -1; col <= cols; col += 1) {
        const x = col * cellW + offset;
        const y = row * cellH;
        const tone = (rand() - 0.5) * 2 * variation;
        ctx.fillStyle = tone >= 0 ? `rgba(245,244,238,${tone})` : `rgba(36,32,26,${-tone})`;
        ctx.fillRect(x + joint / 2, y + joint / 2, cellW - joint, cellH - joint);
        if (rand() < accentChance) {
          ctx.fillStyle = hexRgba(accent, 0.18 + rand() * 0.2);
          ctx.fillRect(x + joint / 2, y + joint / 2, cellW - joint, cellH - joint);
        }
        const grad = ctx.createLinearGradient(0, y, 0, y + cellH);
        grad.addColorStop(0, 'rgba(245,245,241,0.09)');
        grad.addColorStop(0.55, 'rgba(0,0,0,0)');
        grad.addColorStop(1, 'rgba(30,26,20,0.11)');
        ctx.fillStyle = grad;
        ctx.fillRect(x + joint / 2, y + joint / 2, cellW - joint, cellH - joint);
        for (let k = 0; k < 12; k += 1) {
          const sx = x + joint + rand() * (cellW - joint * 2);
          const sy = y + joint + rand() * (cellH - joint * 2);
          const r = 1 + rand() * 2.4;
          ctx.fillStyle = rand() > 0.5 ? 'rgba(245,244,235,0.10)' : 'rgba(40,36,28,0.10)';
          ctx.beginPath();
          ctx.arc(sx, sy, r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    // 灰缝：深色凹槽 + 边缘受光高光（环境光遮蔽接缝）
    for (let row = 0; row <= rows; row += 1) {
      const y = row * cellH;
      ctx.strokeStyle = mortar;
      ctx.lineWidth = joint;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(size, y);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(245,242,232,0.16)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y + joint * 0.75);
      ctx.lineTo(size, y + joint * 0.75);
      ctx.stroke();
    }
    for (let row = 0; row < rows; row += 1) {
      const offset = running && row % 2 === 1 ? cellW * 0.5 : 0;
      for (let col = 0; col <= cols; col += 1) {
        const x = (col * cellW + offset) % size;
        ctx.strokeStyle = mortar;
        ctx.lineWidth = joint;
        ctx.beginPath();
        ctx.moveTo(x, row * cellH);
        ctx.lineTo(x, (row + 1) * cellH);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(245,242,232,0.14)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x + joint * 0.75, row * cellH);
        ctx.lineTo(x + joint * 0.75, (row + 1) * cellH);
        ctx.stroke();
      }
    }
    // 竖向雨水冲刷污痕与潮湿苔斑
    if (grime > 0) {
      for (let i = 0; i < 26; i += 1) {
        const gx = rand() * size;
        const gw = 4 + rand() * 22;
        const gy = rand() * size * 0.35;
        const gh = size * (0.35 + rand() * 0.6);
        const g = ctx.createLinearGradient(0, gy, 0, gy + gh);
        g.addColorStop(0, `rgba(52,48,38,${0.1 * grime})`);
        g.addColorStop(0.6, `rgba(52,48,38,${0.05 * grime})`);
        g.addColorStop(1, 'rgba(52,48,38,0)');
        ctx.fillStyle = g;
        ctx.fillRect(gx, gy, gw, gh);
      }
      for (let i = 0; i < 14; i += 1) {
        const bx = rand() * size;
        const by = rand() * size;
        const br = 18 + rand() * 60;
        const g = ctx.createRadialGradient(bx, by, 0, bx, by, br);
        g.addColorStop(0, `rgba(46,50,38,${0.1 * grime})`);
        g.addColorStop(1, 'rgba(46,50,38,0)');
        ctx.fillStyle = g;
        ctx.fillRect(bx - br, by - br, br * 2, br * 2);
      }
      for (let i = 0; i < 900; i += 1) {
        ctx.fillStyle = rand() > 0.5 ? 'rgba(245,245,245,0.035)' : 'rgba(0,0,0,0.045)';
        ctx.fillRect(rand() * size, rand() * size, 1 + rand() * 2, 1 + rand() * 2);
      }
    }
    clampCanvasHighlights(ctx, size, size);
  });
}

export interface WindowGridTextureOptions {
  size?: number;
  cols?: number;
  rows?: number;
  /** 金属窗框/竖梃颜色。 */
  frame?: string;
  /** 玻璃上部天光反射色。 */
  glassTop?: string;
  /** 玻璃下部深色。 */
  glassBottom?: string;
  /** 室内深色基调。 */
  interior?: string;
  /** 暖光室内灯颜色。 */
  lit?: string;
  litChance?: number;
  blindChance?: number;
  blind?: string;
  seed?: number;
  frameWidth?: number;
}

/**
 * 写实玻璃幕墙 / 县城公建窗格贴图：深蓝/青灰室内纵深、金属竖梃横梃、
 * 随机窗帘百叶、暖色室内灯光与斜向天光反射，替代纯蓝/纯灰矩形。
 */
export function createWindowGridTexture(options: WindowGridTextureOptions = {}): THREE.CanvasTexture | null {
  const size = options.size ?? 512;
  const cols = Math.max(1, options.cols ?? 4);
  const rows = Math.max(1, options.rows ?? 4);
  const frame = options.frame ?? '#2e363d';
  const glassTop = options.glassTop ?? '#8ba3b4';
  const glassBottom = options.glassBottom ?? '#263b47';
  const interior = options.interior ?? '#1d2c35';
  const lit = options.lit ?? '#e8cf8f';
  const litChance = options.litChance ?? 0.12;
  const blindChance = options.blindChance ?? 0.3;
  const blind = options.blind ?? '#d8cfbb';
  const frameWidth = options.frameWidth ?? Math.max(3, size * 0.014);
  const rand = mulberry32(options.seed ?? 2027);
  return createCanvasTexture(size, size, (ctx) => {
    ctx.fillStyle = frame;
    ctx.fillRect(0, 0, size, size);
    const cellW = size / cols;
    const cellH = size / rows;
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        const px = col * cellW + frameWidth / 2;
        const py = row * cellH + frameWidth / 2;
        const pw = cellW - frameWidth;
        const ph = cellH - frameWidth;
        // 玻璃底面：上部天光反射 → 下部室内深色
        const glass = ctx.createLinearGradient(0, py, 0, py + ph);
        glass.addColorStop(0, glassTop);
        glass.addColorStop(0.42, interior);
        glass.addColorStop(1, glassBottom);
        ctx.fillStyle = glass;
        ctx.fillRect(px, py, pw, ph);
        ctx.save();
        ctx.beginPath();
        ctx.rect(px, py, pw, ph);
        ctx.clip();
        // 斜向天光高光
        ctx.fillStyle = 'rgba(214,232,242,0.15)';
        ctx.beginPath();
        ctx.moveTo(px + pw * (0.05 + rand() * 0.2), py);
        ctx.lineTo(px + pw * (0.38 + rand() * 0.2), py);
        ctx.lineTo(px + pw * (0.78 + rand() * 0.2), py + ph);
        ctx.lineTo(px + pw * (0.45 + rand() * 0.2), py + ph);
        ctx.closePath();
        ctx.fill();
        // 百叶 / 窗帘
        if (rand() < blindChance) {
          const cover = 0.22 + rand() * 0.45;
          if (rand() < 0.55) {
            ctx.fillStyle = hexRgba(blind, 0.32 + rand() * 0.2);
            ctx.fillRect(px, py, pw, ph * cover);
            ctx.strokeStyle = 'rgba(60,56,48,0.25)';
            ctx.lineWidth = 1;
            for (let ly = py + 2; ly < py + ph * cover; ly += 4) {
              ctx.beginPath();
              ctx.moveTo(px, ly);
              ctx.lineTo(px + pw, ly);
              ctx.stroke();
            }
          } else {
            ctx.fillStyle = hexRgba(blind, 0.28 + rand() * 0.18);
            ctx.fillRect(px, py, pw * cover * 0.5, ph);
            ctx.fillRect(px + pw * (1 - cover * 0.5), py, pw * cover * 0.5, ph);
          }
        }
        // 室内暖光
        if (rand() < litChance) {
          const glow = ctx.createRadialGradient(px + pw * 0.5, py + ph * 0.62, 2, px + pw * 0.5, py + ph * 0.62, ph * 0.7);
          glow.addColorStop(0, hexRgba(lit, 0.8));
          glow.addColorStop(1, hexRgba(lit, 0));
          ctx.fillStyle = glow;
          ctx.fillRect(px, py, pw, ph);
        }
        ctx.restore();
        // 窗框内阴影
        ctx.strokeStyle = 'rgba(8,12,15,0.5)';
        ctx.lineWidth = 2;
        ctx.strokeRect(px + 1, py + 1, pw - 2, ph - 2);
        ctx.fillStyle = 'rgba(8,12,15,0.22)';
        ctx.fillRect(px, py, pw, 2);
        ctx.fillRect(px, py, 2, ph);
      }
    }
    // 金属竖梃/横梃受光棱边
    ctx.strokeStyle = 'rgba(210,220,228,0.3)';
    ctx.lineWidth = 1;
    for (let col = 0; col <= cols; col += 1) {
      const x = col * cellW - frameWidth / 2 + 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, size);
      ctx.stroke();
    }
    for (let row = 0; row <= rows; row += 1) {
      const y = row * cellH - frameWidth / 2 + 1;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(size, y);
      ctx.stroke();
    }
    clampCanvasHighlights(ctx, size, size);
  });
}

export interface GlazedRoofTileOptions {
  size?: number;
  columns?: number;
  rows?: number;
  base?: string;
  highlight?: string;
  groove?: string;
  accent?: string;
  seed?: number;
}

/** 中式传统筒瓦/琉璃瓦贴图：深炭灰筒瓦肋条、层叠瓦口横缝与釉面高光。 */
export function createGlazedRoofTileTexture(options: GlazedRoofTileOptions = {}): THREE.CanvasTexture | null {
  const size = options.size ?? 512;
  const columns = Math.max(1, options.columns ?? 8);
  const rows = Math.max(1, options.rows ?? 4);
  const base = options.base ?? '#343b42';
  const highlight = options.highlight ?? '#7f8b94';
  const groove = options.groove ?? '#1b2025';
  const accent = options.accent ?? '#4a5157';
  const rand = mulberry32(options.seed ?? 3031);
  return createCanvasTexture(size, size, (ctx) => {
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, size, size);
    const cw = size / columns;
    const rh = size / rows;
    // 筒瓦肋条：每列圆柱高光渐变
    for (let col = 0; col < columns; col += 1) {
      const x = col * cw;
      const grad = ctx.createLinearGradient(x, 0, x + cw, 0);
      grad.addColorStop(0, groove);
      grad.addColorStop(0.18, base);
      grad.addColorStop(0.42, accent);
      grad.addColorStop(0.55, highlight);
      grad.addColorStop(0.68, accent);
      grad.addColorStop(0.85, base);
      grad.addColorStop(1, groove);
      ctx.fillStyle = grad;
      ctx.fillRect(x, 0, cw + 0.5, size);
    }
    // 瓦口层叠横缝
    for (let row = 0; row <= rows; row += 1) {
      const y = row * rh;
      ctx.fillStyle = 'rgba(8,10,12,0.55)';
      ctx.fillRect(0, y - 1.5, size, 3);
      ctx.fillStyle = 'rgba(196,208,216,0.22)';
      ctx.fillRect(0, y + 1.5, size, 1.5);
    }
    // 单片瓦轻微色差与釉面反光
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < columns; col += 1) {
        const x = col * cw;
        const y = row * rh;
        const tone = (rand() - 0.5) * 0.16;
        ctx.fillStyle = tone > 0 ? `rgba(245,245,245,${tone})` : `rgba(0,0,0,${-tone})`;
        ctx.fillRect(x + 1, y + 2, cw - 2, rh - 4);
        if (rand() < 0.3) {
          ctx.fillStyle = 'rgba(198,214,226,0.10)';
          ctx.fillRect(x + cw * 0.36, y + rh * 0.15, cw * 0.2, rh * 0.42);
        }
      }
    }
    clampCanvasHighlights(ctx, size, size);
  });
}

export interface WeatheredConcreteTextureOptions {
  size?: number;
  base?: string;
  /** 模板拼缝条数（横向）。 */
  forms?: number;
  streaks?: number;
  /** 底部水位线潮湿发暗带占贴图高度比例（0–0.5）。 */
  waterline?: number;
  moss?: string;
  seed?: number;
}

/** 风化桥梁混凝土贴图：浇筑云斑、骨料颗粒、模板拼缝、雨痕裂缝与底部水位线苔藓带。 */
export function createWeatheredConcreteTexture(options: WeatheredConcreteTextureOptions = {}): THREE.CanvasTexture | null {
  const size = options.size ?? 512;
  const base = options.base ?? '#a8a59c';
  const forms = options.forms ?? 3;
  const streaks = options.streaks ?? 18;
  const waterline = options.waterline ?? 0.22;
  const moss = options.moss ?? '#4e5f45';
  const rand = mulberry32(options.seed ?? 4049);
  return createCanvasTexture(size, size, (ctx) => {
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, size, size);
    // 浇筑色差云斑
    for (let i = 0; i < 22; i += 1) {
      const bx = rand() * size;
      const by = rand() * size;
      const br = 40 + rand() * 120;
      const g = ctx.createRadialGradient(bx, by, 0, bx, by, br);
      g.addColorStop(0, rand() > 0.5 ? 'rgba(245,244,237,0.07)' : 'rgba(35,33,28,0.08)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(bx - br, by - br, br * 2, br * 2);
    }
    // 骨料颗粒
    for (let i = 0; i < 1800; i += 1) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(245,245,241,0.06)' : 'rgba(30,28,24,0.07)';
      ctx.fillRect(rand() * size, rand() * size, 1 + rand() * 2, 1 + rand() * 2);
    }
    // 模板拼缝 + 对拉螺栓孔
    for (let f = 1; f <= forms; f += 1) {
      const y = (f / (forms + 1)) * size;
      ctx.fillStyle = 'rgba(38,36,30,0.32)';
      ctx.fillRect(0, y, size, 2);
      ctx.fillStyle = 'rgba(245,244,238,0.14)';
      ctx.fillRect(0, y + 2, size, 1.5);
      for (let b = 0; b < 4; b += 1) {
        const bx = size * (0.14 + b * 0.24) + (rand() - 0.5) * 8;
        const g = ctx.createRadialGradient(bx, y + 14, 1, bx, y + 14, 7);
        g.addColorStop(0, 'rgba(30,28,24,0.5)');
        g.addColorStop(1, 'rgba(30,28,24,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(bx, y + 14, 7, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    // 竖向雨水污痕
    for (let i = 0; i < streaks; i += 1) {
      const sx = rand() * size;
      const sw = 3 + rand() * 14;
      const sh = size * (0.25 + rand() * 0.6);
      const g = ctx.createLinearGradient(0, 0, 0, sh);
      g.addColorStop(0, 'rgba(46,44,36,0.18)');
      g.addColorStop(0.7, 'rgba(46,44,36,0.06)');
      g.addColorStop(1, 'rgba(46,44,36,0)');
      ctx.fillStyle = g;
      ctx.fillRect(sx, 0, sw, sh);
    }
    // 细微裂缝
    for (let i = 0; i < 4; i += 1) {
      let cx = rand() * size;
      let cy = rand() * size * 0.6;
      ctx.strokeStyle = 'rgba(30,28,24,0.32)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      for (let s = 0; s < 8; s += 1) {
        cx += (rand() - 0.5) * 22;
        cy += 8 + rand() * 16;
        ctx.lineTo(cx, cy);
      }
      ctx.stroke();
    }
    // 底部水位线潮湿发暗 + 苔藓带（Canvas 底部对应几何体底部）
    if (waterline > 0) {
      const wlY = size * (1 - waterline);
      const wg = ctx.createLinearGradient(0, wlY, 0, size);
      wg.addColorStop(0, 'rgba(30,34,28,0)');
      wg.addColorStop(0.45, 'rgba(30,34,28,0.34)');
      wg.addColorStop(1, 'rgba(22,28,22,0.58)');
      ctx.fillStyle = wg;
      ctx.fillRect(0, wlY, size, size - wlY);
      ctx.fillStyle = hexRgba(moss, 0.42);
      ctx.fillRect(0, size - size * waterline * 0.32, size, size * waterline * 0.32);
      for (let i = 0; i < 34; i += 1) {
        const mx = rand() * size;
        const my = size - rand() * size * waterline;
        const mr = 6 + rand() * 26;
        const g = ctx.createRadialGradient(mx, my, 0, mx, my, mr);
        g.addColorStop(0, hexRgba(moss, 0.45 + rand() * 0.2));
        g.addColorStop(1, hexRgba(moss, 0));
        ctx.fillStyle = g;
        ctx.fillRect(mx - mr, my - mr, mr * 2, mr * 2);
      }
    }
    clampCanvasHighlights(ctx, size, size);
  });
}

export interface CladdingPanelOptions {
  size?: number;
  base?: string;
  alt?: string;
  joint?: string;
  cols?: number;
  rows?: number;
  grime?: number;
  seed?: number;
}

/** 县城百货大楼铝塑板 / 釉面砖幕墙面板贴图：板缝分格、交替板色与柔和反光。 */
export function createCladdingPanelTexture(options: CladdingPanelOptions = {}): THREE.CanvasTexture | null {
  const size = options.size ?? 512;
  const base = options.base ?? '#c6bdac';
  const alt = options.alt ?? '#b9af9c';
  const joint = options.joint ?? 'rgba(58,54,46,0.55)';
  const cols = Math.max(1, options.cols ?? 6);
  const rows = Math.max(1, options.rows ?? 4);
  const grime = options.grime ?? 0.5;
  const rand = mulberry32(options.seed ?? 5057);
  return createCanvasTexture(size, size, (ctx) => {
    ctx.fillStyle = joint;
    ctx.fillRect(0, 0, size, size);
    const cw = size / cols;
    const rh = size / rows;
    const gap = Math.max(2, size * 0.006);
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        const x = col * cw;
        const y = row * rh;
        const useAlt = ((row + col) % 2 === 0 && rand() < 0.5) || rand() < 0.12;
        ctx.fillStyle = useAlt ? alt : base;
        ctx.fillRect(x + gap / 2, y + gap / 2, cw - gap, rh - gap);
        const g = ctx.createLinearGradient(x, y, x + cw, y + rh);
        g.addColorStop(0, `rgba(245,245,241,${0.16 + rand() * 0.1})`);
        g.addColorStop(0.5, 'rgba(245,245,241,0.02)');
        g.addColorStop(1, 'rgba(28,25,20,0.12)');
        ctx.fillStyle = g;
        ctx.fillRect(x + gap / 2, y + gap / 2, cw - gap, rh - gap);
        ctx.strokeStyle = 'rgba(32,30,26,0.4)';
        ctx.lineWidth = 1;
        ctx.strokeRect(x + gap / 2 + 0.5, y + gap / 2 + 0.5, cw - gap - 1, rh - gap - 1);
      }
    }
    for (let i = 0; i < 16; i += 1) {
      const sx = rand() * size;
      const sw = 4 + rand() * 14;
      const sh = size * (0.3 + rand() * 0.6);
      const g = ctx.createLinearGradient(0, 0, 0, sh);
      g.addColorStop(0, `rgba(44,40,32,${0.16 * grime})`);
      g.addColorStop(1, 'rgba(44,40,32,0)');
      ctx.fillStyle = g;
      ctx.fillRect(sx, 0, sw, sh);
    }
    for (let i = 0; i < 500; i += 1) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(245,245,245,0.03)' : 'rgba(0,0,0,0.04)';
      ctx.fillRect(rand() * size, rand() * size, 1 + rand() * 2, 1 + rand() * 2);
    }
    clampCanvasHighlights(ctx, size, size);
  });
}

export interface PatinaTextureOptions {
  size?: number;
  seed?: number;
}

/** 青铜器铜绿包浆贴图（闵子骞雕像）。 */
export function createPatinaTexture(options: PatinaTextureOptions = {}): THREE.CanvasTexture | null {
  const size = options.size ?? 256;
  const rand = mulberry32(options.seed ?? 6067);
  return createCanvasTexture(size, size, (ctx) => {
    ctx.fillStyle = '#6f5c3e';
    ctx.fillRect(0, 0, size, size);
    const tones = ['#5f7a66', '#7d9a82', '#4d6457', '#8c7a52', '#3f5449', '#a08a5a'];
    for (let i = 0; i < 120; i += 1) {
      const bx = rand() * size;
      const by = rand() * size;
      const br = 10 + rand() * 44;
      const g = ctx.createRadialGradient(bx, by, 0, bx, by, br);
      const col = tones[Math.floor(rand() * tones.length)] ?? '#5f7a66';
      g.addColorStop(0, hexRgba(col, 0.35 + rand() * 0.4));
      g.addColorStop(1, hexRgba(col, 0));
      ctx.fillStyle = g;
      ctx.fillRect(bx - br, by - br, br * 2, br * 2);
    }
    for (let i = 0; i < 700; i += 1) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(190,215,190,0.10)' : 'rgba(30,36,28,0.12)';
      ctx.fillRect(rand() * size, rand() * size, 1 + rand() * 2, 1 + rand() * 2);
    }
    clampCanvasHighlights(ctx, size, size);
  });
}

export interface FoliageCardOptions {
  size?: number;
  palette?: string[];
  leaves?: number;
  seed?: number;
  roughness?: number;
  fallbackColor?: number;
}

/**
 * 写实层叠植物叶片簇材质（透明剪影贴图 + alphaTest），替代几何球形树冠。
 * Node（无 document）环境下降级为纯绿不透明材质。
 */
export function createFoliageCardMaterial(options: FoliageCardOptions = {}): THREE.MeshStandardMaterial {
  const size = options.size ?? 256;
  const palette = options.palette ?? ['#3f5a33', '#4f6f3d', '#628347', '#759651', '#55753f', '#476338'];
  const leaves = Math.max(12, options.leaves ?? 150);
  const rand = mulberry32(options.seed ?? 7079);
  const texture = createCanvasTexture(size, size, (ctx) => {
    ctx.clearRect(0, 0, size, size);
    const cx = size / 2;
    const cy = size / 2;
    const drawLeaf = (lx: number, ly: number, len: number, wid: number, angle: number, color: string): void => {
      ctx.save();
      ctx.translate(lx, ly);
      ctx.rotate(angle);
      const g = ctx.createLinearGradient(-len / 2, 0, len / 2, 0);
      g.addColorStop(0, 'rgba(20,32,16,0.55)');
      g.addColorStop(0.5, color);
      g.addColorStop(1, 'rgba(190,220,150,0.35)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(-len / 2, 0);
      ctx.quadraticCurveTo(0, -wid, len / 2, 0);
      ctx.quadraticCurveTo(0, wid, -len / 2, 0);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(26,40,20,0.35)';
      ctx.lineWidth = Math.max(1, len * 0.05);
      ctx.beginPath();
      ctx.moveTo(-len / 2, 0);
      ctx.lineTo(len / 2, 0);
      ctx.stroke();
      ctx.restore();
    };
    for (let layer = 0; layer < 3; layer += 1) {
      const count = Math.round(leaves / 3);
      const depth = 1 - layer * 0.19;
      for (let i = 0; i < count; i += 1) {
        const r = Math.sqrt(rand()) * size * 0.44 * depth;
        const a = rand() * Math.PI * 2;
        const lx = cx + Math.cos(a) * r;
        const ly = cy + Math.sin(a) * r * 0.86;
        const len = size * (0.11 + rand() * 0.1) * (layer === 2 ? 0.78 : 1);
        const wid = len * (0.34 + rand() * 0.16);
        const col = palette[Math.floor(rand() * palette.length)] ?? '#4f6f3d';
        drawLeaf(lx, ly, len, wid, rand() * Math.PI, col);
      }
    }
    clampCanvasHighlights(ctx, size, size);
  });
  const material = new THREE.MeshStandardMaterial({
    color: texture ? 0xffffff : (options.fallbackColor ?? PALETTE.foliage),
    map: texture,
    alphaTest: 0.42,
    transparent: false,
    side: THREE.DoubleSide,
    roughness: options.roughness ?? 0.9,
    metalness: 0.02,
    depthWrite: true,
  });
  material.userData.landmarkTextured = true;
  material.userData.foliageCard = true;
  if (texture) material.needsUpdate = true;
  return material;
}

export interface FoliageClusterOptions {
  radius?: number;
  cards?: number;
  seed?: number;
}

/** 添加一组交叉叶片卡片构成的树冠/灌木丛（共享材质 → 合并为单批网格）。 */
export function addFoliageCluster(
  parent: THREE.Object3D,
  material: THREE.Material,
  x: number,
  y: number,
  z: number,
  options: FoliageClusterOptions = {},
): THREE.Group {
  const radius = options.radius ?? 1.4;
  const cards = Math.max(2, options.cards ?? 3);
  const rand = mulberry32((options.seed ?? 1) * 9767 + 13);
  const cluster = new THREE.Group();
  cluster.position.set(x, y, z);
  parent.add(cluster);
  const size = radius * 2.05;
  for (let i = 0; i < cards; i += 1) {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), material);
    mesh.rotation.y = (i * Math.PI) / cards + (rand() - 0.5) * 0.45;
    mesh.rotation.z = (rand() - 0.5) * 0.32;
    mesh.position.set((rand() - 0.5) * radius * 0.26, (rand() - 0.5) * radius * 0.22, (rand() - 0.5) * radius * 0.26);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    cluster.add(mesh);
  }
  const crown = new THREE.Mesh(new THREE.PlaneGeometry(size * 0.92, size * 0.92), material);
  crown.rotation.x = -Math.PI / 2;
  crown.rotation.z = rand() * Math.PI;
  crown.position.y = radius * 0.16;
  crown.castShadow = true;
  crown.receiveShadow = true;
  cluster.add(crown);
  return cluster;
}

/* ------------------------------------------------------------------ */
/* 几何体辅助                                                          */
/* ------------------------------------------------------------------ */

export function applyShadows(object: THREE.Object3D, mode: 'both' | 'cast' | 'receive' | 'none' = 'both'): void {
  object.traverse((node) => {
    if ((node as THREE.Mesh).isMesh) {
      node.castShadow = mode === 'both' || mode === 'cast';
      node.receiveShadow = mode === 'both' || mode === 'receive';
    }
  });
}

/** 以 yBottom 为底面高度添加盒体。 */
export function addBox(
  parent: THREE.Object3D,
  material: THREE.Material,
  width: number,
  height: number,
  depth: number,
  x: number,
  yBottom: number,
  z: number,
  rotationY = 0,
): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), material);
  mesh.position.set(x, yBottom + height / 2, z);
  if (rotationY !== 0) mesh.rotation.y = rotationY;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

/** 以 yBottom 为底面高度添加圆柱（radialSegments=8 且 rotateY(π/8) 可做八角形）。 */
export function addCylinder(
  parent: THREE.Object3D,
  material: THREE.Material,
  radiusTop: number,
  radiusBottom: number,
  height: number,
  x: number,
  yBottom: number,
  z: number,
  radialSegments = 16,
  openEnded = false,
): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radiusTop, radiusBottom, height, radialSegments, 1, openEnded), material);
  mesh.position.set(x, yBottom + height / 2, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

/** 添加平面（默认朝 +Z），y 为平面中心高度。 */
export function addPlane(
  parent: THREE.Object3D,
  material: THREE.Material,
  width: number,
  height: number,
  x: number,
  yCenter: number,
  z: number,
  rotationY = 0,
  rotationX = 0,
): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), material);
  mesh.position.set(x, yCenter, z);
  mesh.rotation.set(rotationX, rotationY, 0, 'YXZ');
  mesh.receiveShadow = true;
  mesh.userData.preserveShadows = true;
  parent.add(mesh);
  return mesh;
}

export interface TextPlaneOptions extends SignTextureOptions {
  fallbackColor?: number;
  transparent?: boolean;
  emissive?: number;
  emissiveIntensity?: number;
  doubleSided?: boolean;
  roughness?: number;
  /** 贴图分辨率（像素宽/高），默认由牌匾宽高比 × 256 估算。 */
  textureWidth?: number;
  textureHeight?: number;
}

/**
 * 创建带中文文字的平面网格（默认朝 +Z，可 rotationY 旋转）。
 * 有 document 时生成 CanvasTexture，否则降级为纯色平面。
 */
export function addTextPlane(
  parent: THREE.Object3D,
  text: string,
  width: number,
  height: number,
  x: number,
  yCenter: number,
  z: number,
  rotationY: number,
  style: TextPlaneOptions = {},
): THREE.Mesh {
  const aspect = Math.max(0.4, Math.min(8, width / Math.max(height, 0.01)));
  const textureWidth = style.textureWidth ?? Math.round(aspect >= 1 ? 1024 : 256);
  const textureHeight = style.textureHeight ?? Math.round(aspect >= 1 ? 1024 / aspect : 1024 / Math.min(aspect, 1));
  const texture = createSignTexture(text, {
    ...style,
    width: textureWidth,
    height: textureHeight,
  });
  const transparent = style.transparent ?? style.background === 'transparent';
  const material = new THREE.MeshStandardMaterial({
    color: texture ? 0xffffff : (style.fallbackColor ?? 0xb8964c),
    map: texture,
    transparent,
    roughness: style.roughness ?? 0.6,
    metalness: 0.05,
    emissive: style.emissive ?? 0x000000,
    emissiveIntensity: style.emissiveIntensity ?? 0.35,
    side: style.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
  });
  if (texture && style.emissive) material.emissiveMap = texture;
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

export interface InstancedBoxItem {
  w: number;
  h: number;
  d: number;
  x: number;
  /** 盒体中心 Y。 */
  y: number;
  z: number;
  ry?: number;
  rx?: number;
  rz?: number;
}

/** 实例化盒子（窗格、栏杆竖条、幕墙竖梃等），显著降低 draw call。 */
export function addInstancedBoxes(
  parent: THREE.Object3D,
  material: THREE.Material,
  items: InstancedBoxItem[],
): THREE.InstancedMesh | null {
  if (items.length === 0) return null;
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const mesh = new THREE.InstancedMesh(geometry, material, items.length);
  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const position = new THREE.Vector3();
  const scale = new THREE.Vector3();
  items.forEach((item, index) => {
    position.set(item.x, item.y, item.z);
    euler.set(item.rx ?? 0, item.ry ?? 0, item.rz ?? 0);
    quaternion.setFromEuler(euler);
    scale.set(item.w, item.h, item.d);
    matrix.compose(position, quaternion, scale);
    mesh.setMatrixAt(index, matrix);
  });
  mesh.instanceMatrix.needsUpdate = true;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

/* ------------------------------------------------------------------ */
/* 碰撞线段辅助                                                        */
/* ------------------------------------------------------------------ */

export function segment(x1: number, z1: number, x2: number, z2: number): ColliderSegment {
  return [x1, z1, x2, z2];
}

/** 矩形四边碰撞线段（逆时针闭合）。 */
export function rectColliders(cx: number, cz: number, width: number, depth: number): ColliderSegment[] {
  const x0 = cx - width / 2;
  const x1 = cx + width / 2;
  const z0 = cz - depth / 2;
  const z1 = cz + depth / 2;
  return [
    [x0, z0, x1, z0],
    [x1, z0, x1, z1],
    [x1, z1, x0, z1],
    [x0, z1, x0, z0],
  ];
}

/* ------------------------------------------------------------------ */
/* 收尾与统计                                                          */
/* ------------------------------------------------------------------ */

/**
 * 阴影收尾：默认开启投影/受影，但保留显式设置（如文字牌匾、地面铺装）
 * 的 `preserveShadows` 标记，避免把它们的 castShadow = false 覆盖掉。
 */
function finalizeShadows(group: THREE.Group): void {
  group.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (mesh.userData.preserveShadows === true) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
  });
}

/* ------------------------------------------------------------------ */
/* 静态合批：本地合批 + 跨地标全局合批（按材质/量化 PBR 桶/图集）        */
/* ------------------------------------------------------------------ */

const LANDMARK_ROOT_NAME = 'yutai-landmarks';
const GLOBAL_GLOW_MAX = 32;
const GLOBAL_ATLAS_PAGE_W = 4096;
const GLOBAL_ATLAS_PAGE_H = 2048;
const GLOBAL_ATLAS_MAX_DIM = 1024;
const GLOBAL_ATLAS_PAD = 2;
const QUANTIZED_ROUGHNESS = { glossy: 0.36, semi: 0.58, matte: 0.88 } as const;
const QUANTIZED_METALNESS = { nonMetal: 0.03, metal: 0.62 } as const;

type NumericAttribute = { count: number; getX(index: number): number; getY(index: number): number; getZ(index: number): number };

function hasOwnMethod(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/** 材质自带自定义 onBeforeRender（黄昏 / 太阳联动等）或飞越大厦 glow 标记。 */
function isReactiveMaterial(material: THREE.MeshStandardMaterial): boolean {
  return hasOwnMethod(material, 'onBeforeRender') || material.userData?.feiyueGlowBound === true;
}

/** 网格自带自定义 onBeforeRender（Three 默认实现挂在 Object3D 原型上，不在实例上）。 */
function hasCustomMeshHook(mesh: THREE.Mesh): boolean {
  return hasOwnMethod(mesh, 'onBeforeRender');
}

function quantizeRoughness(value: number): number {
  const r = Number.isFinite(value) ? value : 0.85;
  if (r < 0.45) return QUANTIZED_ROUGHNESS.glossy;
  if (r < 0.75) return QUANTIZED_ROUGHNESS.semi;
  return QUANTIZED_ROUGHNESS.matte;
}

function quantizeMetalness(value: number): number {
  const m = Number.isFinite(value) ? value : 0.02;
  return m < 0.25 ? QUANTIZED_METALNESS.nonMetal : QUANTIZED_METALNESS.metal;
}

/** 材质着色参数签名（忽略可烘焙进顶点色的 base color 与可烘焙进法线的 flatShading）。 */
function shadingSignature(material: THREE.MeshStandardMaterial, includeFlatShading: boolean): string {
  const parts: Array<string | number> = [
    quantizeRoughness(material.roughness),
    quantizeMetalness(material.metalness),
    material.roughness,
    material.metalness,
    material.emissive ? material.emissive.getHexString() : '000000',
    material.emissiveIntensity,
    material.transparent ? 1 : 0,
    material.opacity,
    material.side,
    material.alphaTest,
    material.depthWrite ? 1 : 0,
    material.depthTest ? 1 : 0,
    material.toneMapped ? 1 : 0,
    material.fog === false ? 0 : 1,
  ];
  if (includeFlatShading) parts.push(material.flatShading ? 1 : 0);
  return parts.join('|');
}

function isTexturedMaterial(material: THREE.MeshStandardMaterial): boolean {
  return material.map !== null || material.userData?.landmarkTextured === true;
}

function isSignageMesh(mesh: THREE.Mesh, material: THREE.MeshStandardMaterial): boolean {
  return mesh.userData.signage === true || material.userData?.signage === true;
}

function createBakedMaterial(
  template: THREE.MeshStandardMaterial,
  options: { vertexColors: boolean; map?: THREE.Texture | null; emissiveMap?: THREE.Texture | null },
): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: options.vertexColors,
    roughness: template.roughness,
    metalness: template.metalness,
    emissive: template.emissive.clone(),
    emissiveIntensity: template.emissiveIntensity,
    transparent: template.transparent,
    opacity: template.opacity,
    side: template.side,
    flatShading: false,
    depthWrite: template.depthWrite,
    depthTest: template.depthTest,
    toneMapped: template.toneMapped,
    fog: template.fog,
  });
  if (template.alphaTest > 0) material.alphaTest = template.alphaTest;
  if (options.map) material.map = options.map;
  if (options.emissiveMap) material.emissiveMap = options.emissiveMap;
  if (options.map || options.emissiveMap) material.needsUpdate = true;
  return material;
}

function disposeGeometrySet(geometries: Set<THREE.BufferGeometry>): void {
  for (const geometry of geometries) geometry.dispose();
  geometries.clear();
}

function removeFromParent(mesh: THREE.Object3D): void {
  if (mesh.parent) mesh.parent.remove(mesh);
}

interface NormalizeOptions {
  /** 将材质 base color 烘焙进顶点色（false 时保留源顶点色，着色由材质 color 承担）。 */
  bakeMaterialColor: boolean;
  /** 写入 aEmissive(vec4) / aMatIdx：供全局合批材质 / 阴影无关的自发光驱动。 */
  emissiveColor: THREE.Color | null;
  emissiveMapFlag: number;
  matIndex: number;
  /** 贴图 UV 变换矩阵（repeat / offset / rotation / center），烘焙进 uv 属性（图集材质使用）。 */
  uvMatrix: THREE.Matrix3 | null;
}

const PLAIN_NORMALIZE_OPTIONS: NormalizeOptions = {
  bakeMaterialColor: true,
  emissiveColor: null,
  emissiveMapFlag: 0,
  matIndex: 0,
  uvMatrix: null,
};

const EXACT_NORMALIZE_OPTIONS: NormalizeOptions = {
  ...PLAIN_NORMALIZE_OPTIONS,
  bakeMaterialColor: false,
};

function isInterleavedAttr(attr: unknown): boolean {
  return !!(attr as { isInterleavedBufferAttribute?: boolean } | null | undefined)?.isInterleavedBufferAttribute;
}

/**
 * 批量几何合并：所有传入几何均为本模块归一化产物（无索引、同构 Float32 属性、无 morph），
 * 直接按属性拼接 TypedArray，避免 BufferGeometryUtils.mergeGeometries 的逐几何属性校验、
 * 对象分配与通用拷贝；输出数组与 mergeGeometries 逐字节一致。遇到任何非预期几何回退原实现。
 */
function mergeBatchGeometries(geoms: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
  const count = geoms.length;
  if (count === 0) return null;
  const first = geoms[0];
  if (first.index !== null) return mergeGeometries(geoms, false);
  const names = Object.keys(first.attributes);
  if (names.length === 0) return mergeGeometries(geoms, false);
  const firstMorph = Object.keys(first.morphAttributes);
  if (firstMorph.length > 0) return mergeGeometries(geoms, false);
  for (let gIdx = 0; gIdx < count; gIdx += 1) {
    const g = geoms[gIdx];
    if (!g || g.index !== null) return mergeGeometries(geoms, false);
    if (Object.keys(g.attributes).length !== names.length) return mergeGeometries(geoms, false);
    if (g.morphAttributes && Object.keys(g.morphAttributes).length > 0) return mergeGeometries(geoms, false);
    for (let nIdx = 0; nIdx < names.length; nIdx += 1) {
      const name = names[nIdx];
      const a = g.getAttribute(name) as THREE.BufferAttribute | undefined;
      const ref = first.getAttribute(name) as THREE.BufferAttribute;
      if (!a || isInterleavedAttr(a) || isInterleavedAttr(ref)) {
        return mergeGeometries(geoms, false);
      }
      if (!(a.array instanceof Float32Array) || !(ref.array instanceof Float32Array)) {
        return mergeGeometries(geoms, false);
      }
      if (a.itemSize !== ref.itemSize || a.normalized !== ref.normalized) {
        return mergeGeometries(geoms, false);
      }
      if (a.count !== (g.getAttribute('position') as THREE.BufferAttribute).count) {
        return mergeGeometries(geoms, false);
      }
    }
  }
  const merged = new THREE.BufferGeometry();
  for (let nIdx = 0; nIdx < names.length; nIdx += 1) {
    const name = names[nIdx];
    const ref = first.getAttribute(name) as THREE.BufferAttribute;
    const itemSize = ref.itemSize;
    let totalLength = 0;
    for (let gIdx = 0; gIdx < count; gIdx += 1) {
      const a = geoms[gIdx].getAttribute(name) as THREE.BufferAttribute;
      totalLength += a.array.length;
    }
    const out = new Float32Array(totalLength);
    let offset = 0;
    for (let gIdx = 0; gIdx < count; gIdx += 1) {
      const a = geoms[gIdx].getAttribute(name) as THREE.BufferAttribute;
      out.set(a.array as Float32Array, offset);
      offset += a.array.length;
    }
    merged.setAttribute(name, new THREE.BufferAttribute(out, itemSize, ref.normalized));
  }
  return merged;
}

function applyNormalizedBatchAttributes(
  geom: THREE.BufferGeometry,
  colors: Float32Array,
  count: number,
  opts: NormalizeOptions,
): THREE.BufferGeometry {
  // 数组均为本函数刚分配好的 Float32Array：直接用 BufferAttribute 托管，避免 Float32BufferAttribute 二次拷贝。
  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const emissive = new Float32Array(count * 4);
  if (opts.emissiveColor) {
    const er = opts.emissiveColor.r;
    const eg = opts.emissiveColor.g;
    const eb = opts.emissiveColor.b;
    const flag = opts.emissiveMapFlag;
    for (let i = 0; i < count; i += 1) {
      emissive[i * 4] = er;
      emissive[i * 4 + 1] = eg;
      emissive[i * 4 + 2] = eb;
      emissive[i * 4 + 3] = flag;
    }
  }
  geom.setAttribute('aEmissive', new THREE.BufferAttribute(emissive, 4));
  const matIdx = new Float32Array(count);
  if (opts.matIndex !== 0) matIdx.fill(opts.matIndex);
  geom.setAttribute('aMatIdx', new THREE.BufferAttribute(matIdx, 1));
  if (geom.groups.length > 0) geom.clearGroups();
  return geom;
}

function finalizeBatchGeometry(
  geom: THREE.BufferGeometry,
  colors: Float32Array,
  count: number,
  opts: NormalizeOptions,
): THREE.BufferGeometry {
  for (const name of Object.keys(geom.attributes)) {
    if (name !== 'position' && name !== 'normal' && name !== 'uv') geom.deleteAttribute(name);
  }
  return applyNormalizedBatchAttributes(geom, colors, count, opts);
}

interface StaticFastSource {
  posArr: ArrayLike<number>;
  posStride: number;
  norArr: ArrayLike<number>;
  norStride: number;
  uvArr: ArrayLike<number> | null;
  uvStride: number;
  colArr: ArrayLike<number> | null;
  colStride: number;
  indexArray: ArrayLike<number> | null;
  count: number;
  useColor: boolean;
}

/**
 * 判定静态网格是否可走单遍快速归一化路径，并提取其 TypedArray 视图。
 * 返回 'empty' 表示空几何（调用方应跳过 / 中止该批），null 表示需回退通用路径。
 */
function planStaticFast(
  mesh: THREE.Mesh,
  material: THREE.MeshStandardMaterial,
): StaticFastSource | 'empty' | null {
  const source = mesh.geometry;
  const sourcePosition = source.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!sourcePosition || sourcePosition.count === 0) return 'empty';
  const srcNormal = source.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const srcUv = source.getAttribute('uv') as THREE.BufferAttribute | undefined;
  const srcColor = source.getAttribute('color') as THREE.BufferAttribute | undefined;
  const useSourceColor = material.vertexColors === true && srcColor != null;
  const fastEligible =
    !isInterleavedAttr(sourcePosition) &&
    sourcePosition.itemSize === 3 &&
    srcNormal != null &&
    !isInterleavedAttr(srcNormal) &&
    srcNormal.itemSize === 3 &&
    !material.flatShading &&
    (srcUv == null || (!isInterleavedAttr(srcUv) && srcUv.itemSize === 2)) &&
    (!useSourceColor || (!isInterleavedAttr(srcColor) && srcColor!.itemSize >= 3)) &&
    (source.index == null || !isInterleavedAttr(source.index));
  if (!fastEligible || !srcNormal) return null;
  const indexAttr = source.index as THREE.BufferAttribute | null;
  const indexArray = indexAttr ? (indexAttr.array as ArrayLike<number>) : null;
  const count = indexArray ? indexArray.length : sourcePosition.count;
  if (count === 0) return 'empty';
  const colArr = useSourceColor ? (srcColor!.array as ArrayLike<number>) : null;
  return {
    posArr: sourcePosition.array as ArrayLike<number>,
    posStride: sourcePosition.itemSize,
    norArr: srcNormal.array as ArrayLike<number>,
    norStride: srcNormal.itemSize,
    uvArr: srcUv ? (srcUv.array as ArrayLike<number>) : null,
    uvStride: srcUv ? srcUv.itemSize : 2,
    colArr,
    colStride: useSourceColor ? srcColor!.itemSize : 3,
    indexArray,
    count,
    useColor: colArr != null,
  };
}

/**
 * 单遍写出归一化静态几何（索引展开 → 位置 / 法线按相对矩阵变换 → UV 变换 → 顶点色烘焙）。
 * 算术顺序严格对齐 Three 的 Vector3.applyMatrix4 / applyMatrix3 / normalize，输出逐字节一致。
 */
function writeStaticFast(
  plan: StaticFastSource,
  relativeMatrix: THREE.Matrix4,
  material: THREE.MeshStandardMaterial,
  opts: NormalizeOptions,
  outPos: Float32Array,
  outNor: Float32Array,
  outUv: Float32Array,
  outCol: Float32Array,
  vertexOffset: number,
): void {
  const {
    posArr,
    posStride,
    norArr,
    norStride,
    uvArr,
    uvStride,
    colArr,
    colStride,
    indexArray,
    count,
    useColor,
  } = plan;
  const me = relativeMatrix.elements;
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(relativeMatrix);
  const ne = normalMatrix.elements;
  const uvMatrix = opts.uvMatrix ? opts.uvMatrix.elements : null;
  const mr = opts.bakeMaterialColor ? material.color.r : 1;
  const mg = opts.bakeMaterialColor ? material.color.g : 1;
  const mb = opts.bakeMaterialColor ? material.color.b : 1;
  const affine = me[3] === 0 && me[7] === 0 && me[11] === 0 && me[15] === 1;
  const whiteFill = !useColor && mr === 1 && mg === 1 && mb === 1;
  if (whiteFill) {
    const fillEnd = (vertexOffset + count) * 3;
    outCol.fill(1, vertexOffset * 3, fillEnd);
  }
  for (let o = 0; o < count; o += 1) {
    const src = indexArray ? indexArray[o] : o;
    const p = src * posStride;
    const x = posArr[p];
    const y = posArr[p + 1];
    const z = posArr[p + 2];
    const d = vertexOffset + o;
    const d3 = d * 3;
    if (affine) {
      outPos[d3] = me[0] * x + me[4] * y + me[8] * z + me[12];
      outPos[d3 + 1] = me[1] * x + me[5] * y + me[9] * z + me[13];
      outPos[d3 + 2] = me[2] * x + me[6] * y + me[10] * z + me[14];
    } else {
      const w = 1 / (me[3] * x + me[7] * y + me[11] * z + me[15]);
      outPos[d3] = (me[0] * x + me[4] * y + me[8] * z + me[12]) * w;
      outPos[d3 + 1] = (me[1] * x + me[5] * y + me[9] * z + me[13]) * w;
      outPos[d3 + 2] = (me[2] * x + me[6] * y + me[10] * z + me[14]) * w;
    }
    const n = src * norStride;
    const nx0 = norArr[n];
    const ny0 = norArr[n + 1];
    const nz0 = norArr[n + 2];
    const nx = ne[0] * nx0 + ne[3] * ny0 + ne[6] * nz0;
    const ny = ne[1] * nx0 + ne[4] * ny0 + ne[7] * nz0;
    const nz = ne[2] * nx0 + ne[5] * ny0 + ne[8] * nz0;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    const inv = 1 / len;
    outNor[d3] = nx * inv;
    outNor[d3 + 1] = ny * inv;
    outNor[d3 + 2] = nz * inv;
    if (uvArr) {
      const u = uvArr[src * uvStride];
      const v = uvArr[src * uvStride + 1];
      const d2 = d * 2;
      if (uvMatrix) {
        outUv[d2] = uvMatrix[0] * u + uvMatrix[3] * v + uvMatrix[6];
        outUv[d2 + 1] = uvMatrix[1] * u + uvMatrix[4] * v + uvMatrix[7];
      } else {
        outUv[d2] = u;
        outUv[d2 + 1] = v;
      }
    }
    if (useColor) {
      const c = src * colStride;
      outCol[d3] = colArr![c] * mr;
      outCol[d3 + 1] = colArr![c + 1] * mg;
      outCol[d3 + 2] = colArr![c + 2] * mb;
    } else if (!whiteFill) {
      outCol[d3] = mr;
      outCol[d3 + 1] = mg;
      outCol[d3 + 2] = mb;
    }
  }
}

/** 归一化单个静态网格：非索引、应用相对矩阵、补齐 normal/uv/color/aEmissive/aMatIdx。 */
function normalizeStaticForBatch(
  mesh: THREE.Mesh,
  relativeMatrix: THREE.Matrix4,
  material: THREE.MeshStandardMaterial,
  opts: NormalizeOptions,
): THREE.BufferGeometry | null {
  const plan = planStaticFast(mesh, material);
  if (plan === 'empty') return null;
  if (plan) {
    const count = plan.count;
    const outPos = new Float32Array(count * 3);
    const outNor = new Float32Array(count * 3);
    const outUv = new Float32Array(count * 2);
    const outCol = new Float32Array(count * 3);
    writeStaticFast(plan, relativeMatrix, material, opts, outPos, outNor, outUv, outCol, 0);
    const fastGeom = new THREE.BufferGeometry();
    fastGeom.setAttribute('position', new THREE.BufferAttribute(outPos, 3));
    fastGeom.setAttribute('normal', new THREE.BufferAttribute(outNor, 3));
    fastGeom.setAttribute('uv', new THREE.BufferAttribute(outUv, 2));
    return applyNormalizedBatchAttributes(fastGeom, outCol, count, opts);
  }
  const source = mesh.geometry;
  const geom = source.index ? source.toNonIndexed() : source.clone();
  geom.applyMatrix4(relativeMatrix);
  const position = geom.getAttribute('position');
  if (!position || position.count === 0) {
    geom.dispose();
    return null;
  }
  if (!geom.getAttribute('normal') || material.flatShading) {
    // 非索引几何体的 computeVertexNormals 即面法线，可将 flatShading 烘焙进法线
    geom.computeVertexNormals();
  }
  const count = position.count;
  let uv = geom.getAttribute('uv');
  if (!uv) {
    uv = new THREE.Float32BufferAttribute(new Float32Array(count * 2), 2);
    geom.setAttribute('uv', uv);
  }
  if (opts.uvMatrix) {
    const e = opts.uvMatrix.elements;
    if ((uv as THREE.BufferAttribute).array instanceof Float32Array) {
      const uvArr = (uv as THREE.BufferAttribute).array as Float32Array;
      const uvItem = (uv as THREE.BufferAttribute).itemSize;
      for (let i = 0; i < count; i += 1) {
        const idx = i * uvItem;
        const u = uvArr[idx];
        const v = uvArr[idx + 1];
        uvArr[idx] = e[0] * u + e[3] * v + e[6];
        uvArr[idx + 1] = e[1] * u + e[4] * v + e[7];
      }
      (uv as THREE.BufferAttribute).needsUpdate = true;
    } else {
      for (let i = 0; i < count; i += 1) {
        const u = uv.getX(i);
        const v = uv.getY(i);
        uv.setXY(i, e[0] * u + e[3] * v + e[6], e[1] * u + e[4] * v + e[7]);
      }
    }
  }
  const sourceColor = geom.getAttribute('color') as THREE.BufferAttribute | undefined;
  const useSourceColor = material.vertexColors === true && sourceColor != null;
  const mr = opts.bakeMaterialColor ? material.color.r : 1;
  const mg = opts.bakeMaterialColor ? material.color.g : 1;
  const mb = opts.bakeMaterialColor ? material.color.b : 1;
  const colors = new Float32Array(count * 3);
  if (!useSourceColor) {
    if (mr === 1 && mg === 1 && mb === 1) {
      colors.fill(1);
    } else {
      for (let i = 0; i < count; i += 1) {
        colors[i * 3] = mr;
        colors[i * 3 + 1] = mg;
        colors[i * 3 + 2] = mb;
      }
    }
  } else if (!isInterleavedAttr(sourceColor) && sourceColor!.itemSize >= 3) {
    const cArr = sourceColor!.array as ArrayLike<number>;
    const cStride = sourceColor!.itemSize;
    for (let i = 0; i < count; i += 1) {
      const idx = i * cStride;
      colors[i * 3] = cArr[idx] * mr;
      colors[i * 3 + 1] = cArr[idx + 1] * mg;
      colors[i * 3 + 2] = cArr[idx + 2] * mb;
    }
  } else {
    for (let i = 0; i < count; i += 1) {
      const r = sourceColor!.getX(i);
      const g = sourceColor!.getY(i);
      const b = sourceColor!.getZ(i);
      colors[i * 3] = r * mr;
      colors[i * 3 + 1] = g * mg;
      colors[i * 3 + 2] = b * mb;
    }
  }
  return finalizeBatchGeometry(geom, colors, count, opts);
}

/** 将 InstancedMesh 展平为单个静态几何：实例矩阵 + instanceColor 烘焙进位置/法线/顶点色。 */
function normalizeInstancedForBatch(
  inst: THREE.InstancedMesh,
  relativeMatrix: THREE.Matrix4,
  material: THREE.MeshStandardMaterial,
  opts: NormalizeOptions,
): THREE.BufferGeometry | null {
  const source = inst.geometry;
  const sourcePosition = source.getAttribute('position');
  const instanceCount = inst.count;
  if (!sourcePosition || sourcePosition.count === 0 || instanceCount <= 0) return null;
  const base = source.index ? source.toNonIndexed() : source.clone();
  if (!base.getAttribute('normal') || material.flatShading) base.computeVertexNormals();
  const basePosition = base.getAttribute('position') as THREE.BufferAttribute;
  const baseNormal = base.getAttribute('normal') as THREE.BufferAttribute;
  const baseUv = base.getAttribute('uv') as THREE.BufferAttribute | undefined;
  const baseColor = base.getAttribute('color') as THREE.BufferAttribute | undefined;
  const vertexCount = basePosition.count;
  const total = instanceCount * vertexCount;
  const positions = new Float32Array(total * 3);
  const normals = new Float32Array(total * 3);
  const uvs = new Float32Array(total * 2);
  const colors = new Float32Array(total * 3);
  const instanceMatrixArray = inst.instanceMatrix.array as Float32Array;
  const instanceColorArray = inst.instanceColor ? (inst.instanceColor.array as Float32Array) : null;
  const useSourceColor = material.vertexColors === true && baseColor != null;
  const matR = opts.bakeMaterialColor ? material.color.r : 1;
  const matG = opts.bakeMaterialColor ? material.color.g : 1;
  const matB = opts.bakeMaterialColor ? material.color.b : 1;
  const instanceMatrix = new THREE.Matrix4();
  const worldMatrix = new THREE.Matrix4();
  const normalMatrix = new THREE.Matrix3();
  const basePosArr = basePosition.array as ArrayLike<number>;
  const basePosStride = basePosition.itemSize;
  const baseNorArr = baseNormal.array as ArrayLike<number>;
  const baseNorStride = baseNormal.itemSize;
  const baseUvArr = baseUv ? (baseUv.array as ArrayLike<number>) : null;
  const baseUvStride = baseUv ? baseUv.itemSize : 2;
  const baseColArr = useSourceColor ? (baseColor!.array as ArrayLike<number>) : null;
  const baseColStride = useSourceColor ? baseColor!.itemSize : 3;
  const uvMatrix = opts.uvMatrix ? opts.uvMatrix.elements : null;
  let write = 0;
  for (let k = 0; k < instanceCount; k += 1) {
    instanceMatrix.fromArray(instanceMatrixArray, k * 16);
    worldMatrix.multiplyMatrices(relativeMatrix, instanceMatrix);
    normalMatrix.getNormalMatrix(worldMatrix);
    const we = worldMatrix.elements;
    const wne = normalMatrix.elements;
    const icR = instanceColorArray ? instanceColorArray[k * 3] : 1;
    const icG = instanceColorArray ? instanceColorArray[k * 3 + 1] : 1;
    const icB = instanceColorArray ? instanceColorArray[k * 3 + 2] : 1;
    const colR = matR * icR;
    const colG = matG * icG;
    const colB = matB * icB;
    for (let j = 0; j < vertexCount; j += 1) {
      const pIdx = j * basePosStride;
      const px = basePosArr[pIdx];
      const py = basePosArr[pIdx + 1];
      const pz = basePosArr[pIdx + 2];
      const w = 1 / (we[3] * px + we[7] * py + we[11] * pz + we[15]);
      const w3 = write * 3;
      positions[w3] = (we[0] * px + we[4] * py + we[8] * pz + we[12]) * w;
      positions[w3 + 1] = (we[1] * px + we[5] * py + we[9] * pz + we[13]) * w;
      positions[w3 + 2] = (we[2] * px + we[6] * py + we[10] * pz + we[14]) * w;
      const nIdx = j * baseNorStride;
      const nx0 = baseNorArr[nIdx];
      const ny0 = baseNorArr[nIdx + 1];
      const nz0 = baseNorArr[nIdx + 2];
      const nx = wne[0] * nx0 + wne[3] * ny0 + wne[6] * nz0;
      const ny = wne[1] * nx0 + wne[4] * ny0 + wne[7] * nz0;
      const nz = wne[2] * nx0 + wne[5] * ny0 + wne[8] * nz0;
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      const inv = 1 / len;
      normals[w3] = nx * inv;
      normals[w3 + 1] = ny * inv;
      normals[w3 + 2] = nz * inv;
      let ux = baseUvArr ? baseUvArr[j * baseUvStride] : 0;
      let uy = baseUvArr ? baseUvArr[j * baseUvStride + 1] : 0;
      if (uvMatrix) {
        const tu = uvMatrix[0] * ux + uvMatrix[3] * uy + uvMatrix[6];
        const tv = uvMatrix[1] * ux + uvMatrix[4] * uy + uvMatrix[7];
        ux = tu;
        uy = tv;
      }
      const w2 = write * 2;
      uvs[w2] = ux;
      uvs[w2 + 1] = uy;
      if (baseColArr) {
        const cIdx = j * baseColStride;
        colors[w3] = baseColArr[cIdx] * colR;
        colors[w3 + 1] = baseColArr[cIdx + 1] * colG;
        colors[w3 + 2] = baseColArr[cIdx + 2] * colB;
      } else {
        colors[w3] = colR;
        colors[w3 + 1] = colG;
        colors[w3 + 2] = colB;
      }
      write += 1;
    }
  }
  base.dispose();
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  return finalizeBatchGeometry(geom, colors, total, opts);
}

/**
 * 本地静态批次直写合并：所有源网格均可走快速路径时，一次性分配合并后的全部属性数组并
 * 逐网格单遍写入（跳过逐网格临时几何 + 二次拷贝）。返回 'fallback' 交给通用路径，
 * 返回 'abort' 表示空几何中止整批（与原逻辑一致：保留原网格不合并）。
 */
function buildLocalStaticBatchGeometry(
  meshes: THREE.Mesh[],
  rootInverse: THREE.Matrix4,
  opts: NormalizeOptions,
): THREE.BufferGeometry | 'fallback' | 'abort' {
  const plans: StaticFastSource[] = [];
  let total = 0;
  for (let i = 0; i < meshes.length; i += 1) {
    const mesh = meshes[i];
    if ((mesh as THREE.InstancedMesh).isInstancedMesh) return 'fallback';
    const material = mesh.material as THREE.MeshStandardMaterial;
    const plan = planStaticFast(mesh, material);
    if (plan === null) return 'fallback';
    if (plan === 'empty') return 'abort';
    plans.push(plan);
    total += plan.count;
  }
  if (total === 0) return 'abort';
  const outPos = new Float32Array(total * 3);
  const outNor = new Float32Array(total * 3);
  const outUv = new Float32Array(total * 2);
  const outCol = new Float32Array(total * 3);
  const relativeMatrix = new THREE.Matrix4();
  let offset = 0;
  for (let i = 0; i < meshes.length; i += 1) {
    const mesh = meshes[i];
    const plan = plans[i];
    relativeMatrix.multiplyMatrices(rootInverse, mesh.matrixWorld);
    writeStaticFast(
      plan,
      relativeMatrix,
      mesh.material as THREE.MeshStandardMaterial,
      opts,
      outPos,
      outNor,
      outUv,
      outCol,
      offset,
    );
    offset += plan.count;
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(outPos, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(outNor, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(outUv, 2));
  return applyNormalizedBatchAttributes(geom, outCol, total, opts);
}

/* ---------------------------- 本地合批（finishLandmark） ---------------------------- */

interface LocalPlainBatch {
  rough: number;
  metal: number;
  side: THREE.Side;
  depthWrite: boolean;
  depthTest: boolean;
  toneMapped: boolean;
  fog: boolean;
  castShadow: boolean;
  receiveShadow: boolean;
  renderOrder: number;
  meshes: THREE.Mesh[];
}

interface LocalExactBatch {
  material: THREE.MeshStandardMaterial;
  castShadow: boolean;
  receiveShadow: boolean;
  renderOrder: number;
  meshes: THREE.Mesh[];
}

interface LocalInstancedBatch {
  material: THREE.MeshStandardMaterial;
  shapeKey: string;
  castShadow: boolean;
  receiveShadow: boolean;
  renderOrder: number;
  meshes: THREE.InstancedMesh[];
}

/**
 * 单个地标组的本地合批：
 *  - 安全静态 PBR（无贴图 / 无黄昏钩子 / 不透明 / 无自发光）→ 量化粗糙度·金属度桶，顶点色烘焙；
 *  - 其余材质（贴图材质、黄昏联动材质、透明/镂空、带自发光）→ 保持材质实例不变，
 *    只合并共享同一 Material 引用的静态网格与可展平的 InstancedMesh（保留 onBeforeRender 钩子）。
 *  - 全局装配（buildLandmarks）时，measureLandmarks 还会把这些产物进一步跨地标合并成图集 / 共享桶。
 */
function batchStaticMeshes(group: THREE.Group): void {
  group.updateMatrixWorld(true);
  const rootInverse = new THREE.Matrix4().copy(group.matrixWorld).invert();
  const relativeMatrix = new THREE.Matrix4();
  const candidates: THREE.Mesh[] = [];

  group.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (mesh.userData.noMerge === true || !mesh.visible) return;
    if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) return;
    if ((mesh as unknown as { morphTargetInfluences?: unknown[] }).morphTargetInfluences) return;
    if (hasCustomMeshHook(mesh)) return;
    const material = mesh.material as THREE.Material;
    if (Array.isArray(material) || !(material as THREE.MeshStandardMaterial).isMeshStandardMaterial) return;
    candidates.push(mesh);
  });

  const plainBatches = new Map<string, LocalPlainBatch>();
  const exactBatches = new Map<string, LocalExactBatch>();
  const instancedColorBatches = new Map<string, LocalInstancedBatch>();

  for (const mesh of candidates) {
    const standard = mesh.material as THREE.MeshStandardMaterial;
    const instanced = (mesh as THREE.InstancedMesh).isInstancedMesh;
    const reactive = isReactiveMaterial(standard);
    const textured = isTexturedMaterial(standard);
    const signage = isSignageMesh(mesh, standard);
    const transparent = standard.transparent === true;
    const alphaTested = standard.alphaTest > 0;
    const emissiveActive = standard.emissive != null && standard.emissive.getHex() !== 0 && standard.emissiveIntensity > 0;
    const flagKey = `${mesh.castShadow ? 1 : 0}${mesh.receiveShadow ? 1 : 0}:${mesh.renderOrder}`;
    const plain = !reactive && !textured && !signage && !transparent && !alphaTested && !emissiveActive;
    if (plain) {
      const rough = quantizeRoughness(standard.roughness);
      const metal = quantizeMetalness(standard.metalness);
      const key = `${rough}|${metal}|${standard.side}|${flagKey}|${standard.depthWrite ? 1 : 0}${standard.depthTest ? 1 : 0}${standard.toneMapped ? 1 : 0}${standard.fog === false ? 0 : 1}`;
      let batch = plainBatches.get(key);
      if (!batch) {
        batch = {
          rough,
          metal,
          side: standard.side,
          depthWrite: standard.depthWrite,
          depthTest: standard.depthTest,
          toneMapped: standard.toneMapped,
          fog: standard.fog !== false,
          castShadow: mesh.castShadow,
          receiveShadow: mesh.receiveShadow,
          renderOrder: mesh.renderOrder,
          meshes: [],
        };
        plainBatches.set(key, batch);
      }
      batch.meshes.push(mesh);
      continue;
    }
    if (instanced && (mesh as THREE.InstancedMesh).instanceColor && !reactive && !textured && !signage && !transparent && !alphaTested) {
      const inst = mesh as THREE.InstancedMesh;
      const geom = inst.geometry;
      const shapeKey = `${geom.index ? geom.index.count : 0}:${geom.getAttribute('position')?.count ?? 0}:${Object.keys(geom.attributes).sort().join(',')}`;
      const key = `${standard.uuid}|${shapeKey}|${flagKey}`;
      let batch = instancedColorBatches.get(key);
      if (!batch) {
        batch = {
          material: standard,
          shapeKey,
          castShadow: mesh.castShadow,
          receiveShadow: mesh.receiveShadow,
          renderOrder: mesh.renderOrder,
          meshes: [],
        };
        instancedColorBatches.set(key, batch);
      }
      batch.meshes.push(inst);
      continue;
    }
    const exactKey = `${standard.uuid}|${flagKey}`;
    let batch = exactBatches.get(exactKey);
    if (!batch) {
      batch = {
        material: standard,
        castShadow: mesh.castShadow,
        receiveShadow: mesh.receiveShadow,
        renderOrder: mesh.renderOrder,
        meshes: [],
      };
      exactBatches.set(exactKey, batch);
    }
    batch.meshes.push(mesh);
  }

  const disposed = new Set<THREE.BufferGeometry>();
  let mergedIndex = 0;

  /* ---------- 安全静态 PBR：量化桶（顶点色烘焙） ---------- */
  for (const batch of plainBatches.values()) {
    if (batch.meshes.length <= 1) continue;
    const direct = buildLocalStaticBatchGeometry(batch.meshes, rootInverse, PLAIN_NORMALIZE_OPTIONS);
    if (direct === 'abort') continue;
    let merged: THREE.BufferGeometry | null = null;
    if (direct === 'fallback') {
      const geoms: THREE.BufferGeometry[] = [];
      let aborted = false;
      for (const mesh of batch.meshes) {
        relativeMatrix.multiplyMatrices(rootInverse, mesh.matrixWorld);
        const material = mesh.material as THREE.MeshStandardMaterial;
        const geom = (mesh as THREE.InstancedMesh).isInstancedMesh
          ? normalizeInstancedForBatch(mesh as THREE.InstancedMesh, relativeMatrix, material, PLAIN_NORMALIZE_OPTIONS)
          : normalizeStaticForBatch(mesh, relativeMatrix, material, PLAIN_NORMALIZE_OPTIONS);
        if (!geom) {
          aborted = true;
          break;
        }
        geoms.push(geom);
      }
      if (aborted) {
        for (const geom of geoms) geom.dispose();
        continue;
      }
      merged = mergeBatchGeometries(geoms);
      for (const geom of geoms) geom.dispose();
    } else {
      merged = direct;
    }
    if (!merged) continue;
    const material = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      vertexColors: true,
      roughness: batch.rough,
      metalness: batch.metal,
      side: batch.side,
      transparent: false,
      opacity: 1,
      depthWrite: batch.depthWrite,
      depthTest: batch.depthTest,
      toneMapped: batch.toneMapped,
      fog: batch.fog,
    });
    const mergedMesh = new THREE.Mesh(merged, material);
    mergedMesh.name = `landmark-batch-vertex-color-${mergedIndex}`;
    mergedIndex += 1;
    mergedMesh.castShadow = batch.castShadow;
    mergedMesh.receiveShadow = batch.receiveShadow;
    mergedMesh.renderOrder = batch.renderOrder;
    mergedMesh.userData.preserveShadows = true;
    for (const mesh of batch.meshes) {
      removeFromParent(mesh);
      disposed.add(mesh.geometry);
    }
    group.add(mergedMesh);
  }
  disposeGeometrySet(disposed);

  /* ---------- 同 Material 引用精确合并（保留材质实例与钩子） ---------- */
  for (const batch of exactBatches.values()) {
    if (batch.meshes.length <= 1) continue;
    const direct = buildLocalStaticBatchGeometry(batch.meshes, rootInverse, EXACT_NORMALIZE_OPTIONS);
    if (direct === 'abort') continue;
    let merged: THREE.BufferGeometry | null = null;
    if (direct === 'fallback') {
      const geoms: THREE.BufferGeometry[] = [];
      let aborted = false;
      for (const mesh of batch.meshes) {
        relativeMatrix.multiplyMatrices(rootInverse, mesh.matrixWorld);
        const geom = (mesh as THREE.InstancedMesh).isInstancedMesh
          ? normalizeInstancedForBatch(mesh as THREE.InstancedMesh, relativeMatrix, batch.material, EXACT_NORMALIZE_OPTIONS)
          : normalizeStaticForBatch(mesh, relativeMatrix, batch.material, EXACT_NORMALIZE_OPTIONS);
        if (!geom) {
          aborted = true;
          break;
        }
        geoms.push(geom);
      }
      if (aborted) {
        for (const geom of geoms) geom.dispose();
        continue;
      }
      merged = mergeBatchGeometries(geoms);
      for (const geom of geoms) geom.dispose();
    } else {
      merged = direct;
    }
    if (!merged) continue;
    const mergedMesh = new THREE.Mesh(merged, batch.material);
    mergedMesh.name = `landmark-batch-material-${mergedIndex}`;
    mergedIndex += 1;
    mergedMesh.castShadow = batch.castShadow;
    mergedMesh.receiveShadow = batch.receiveShadow;
    mergedMesh.renderOrder = batch.renderOrder;
    mergedMesh.userData.preserveShadows = true;
    for (const mesh of batch.meshes) {
      removeFromParent(mesh);
      disposed.add(mesh.geometry);
    }
    group.add(mergedMesh);
  }
  disposeGeometrySet(disposed);

  /* ---------- 带 instanceColor 的静态自发光 InstancedMesh：同形同材质合并 ---------- */
  let mergedInstancedIndex = 0;
  for (const batch of instancedColorBatches.values()) {
    if (batch.meshes.length <= 1) continue;
    const firstGeometry = batch.meshes[0]?.geometry;
    if (!firstGeometry) continue;
    const total = batch.meshes.reduce((sum, mesh) => sum + mesh.count, 0);
    if (total <= 0) continue;
    const baseColor = batch.material.color;
    const usesColor = batch.meshes.some((mesh) => {
      const color = (mesh.material as THREE.MeshStandardMaterial).color;
      return color.r !== baseColor.r || color.g !== baseColor.g || color.b !== baseColor.b;
    });
    const material = createBakedMaterial(batch.material, {
      vertexColors: false,
      map: batch.material.map,
      emissiveMap: batch.material.emissiveMap,
    });
    material.flatShading = batch.material.flatShading;
    if (!usesColor) material.color.copy(baseColor);
    const mergedInstanced = new THREE.InstancedMesh(firstGeometry.clone(), material, total);
    mergedInstanced.name = `landmark-instanced-batch-${mergedInstancedIndex}`;
    mergedInstancedIndex += 1;
    mergedInstanced.castShadow = batch.castShadow;
    mergedInstanced.receiveShadow = batch.receiveShadow;
    mergedInstanced.renderOrder = batch.renderOrder;
    mergedInstanced.userData.preserveShadows = true;
    const instanceMatrix = new THREE.Matrix4();
    let cursor = 0;
    for (const mesh of batch.meshes) {
      relativeMatrix.multiplyMatrices(rootInverse, mesh.matrixWorld);
      const sourceColor = (mesh.material as THREE.MeshStandardMaterial).color;
      for (let i = 0; i < mesh.count; i += 1) {
        mesh.getMatrixAt(i, instanceMatrix);
        instanceMatrix.premultiply(relativeMatrix);
        mergedInstanced.setMatrixAt(cursor, instanceMatrix);
        if (usesColor) mergedInstanced.setColorAt(cursor, sourceColor);
        cursor += 1;
      }
    }
    if (mergedInstanced.instanceColor) mergedInstanced.instanceColor.needsUpdate = true;
    mergedInstanced.instanceMatrix.needsUpdate = true;
    for (const mesh of batch.meshes) {
      removeFromParent(mesh);
      disposed.add(mesh.geometry);
    }
    group.add(mergedInstanced);
  }
  disposeGeometrySet(disposed);
}

/* ---------------------------- 跨地标全局合批 ---------------------------- */

interface GlobalBatchDescriptor {
  atlas: boolean;
  roughness: number;
  metalness: number;
  side: THREE.Side;
  transparent: boolean;
  opacity: number;
  depthWrite: boolean;
  depthTest: boolean;
  toneMapped: boolean;
  fog: boolean;
  alphaTest: number;
  renderOrder: number;
  castShadow: boolean;
  receiveShadow: boolean;
}

function globalDescriptorKey(d: GlobalBatchDescriptor): string {
  return [
    d.atlas ? 1 : 0,
    d.roughness,
    d.metalness,
    d.side,
    d.transparent ? 1 : 0,
    d.opacity,
    d.depthWrite ? 1 : 0,
    d.depthTest ? 1 : 0,
    d.toneMapped ? 1 : 0,
    d.fog ? 1 : 0,
    d.alphaTest,
    d.renderOrder,
    d.castShadow ? 1 : 0,
    d.receiveShadow ? 1 : 0,
  ].join('|');
}

interface GlobalAtlasCell {
  page: number;
  u0: number;
  v0: number;
  du: number;
  dv: number;
}

interface GlobalAtlasPage {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  texture: THREE.CanvasTexture;
  cursorX: number;
  cursorY: number;
  shelfHeight: number;
}

function isDrawableAtlasImage(image: unknown): image is CanvasImageSource & { width: number; height: number } {
  if (!image || typeof image !== 'object') return false;
  const rec = image as { width?: unknown; height?: unknown; getContext?: unknown };
  if (!(Number(rec.width) > 0) || !(Number(rec.height) > 0)) return false;
  if (typeof rec.getContext === 'function') return true;
  if (typeof HTMLImageElement !== 'undefined' && image instanceof HTMLImageElement) return true;
  if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) return true;
  if (typeof OffscreenCanvas !== 'undefined' && image instanceof OffscreenCanvas) return true;
  return false;
}

/**
 * 增量式全局贴图图集：把不同材质实例的 CanvasTexture 打包到少量 4096×2048 画布页中，
 * 支持 UV 重复（repeat）与 Repeat/Clamp 两种环绕方式（由 aAtlas 的符号编码），
 * 合批后的着色器用 fract + textureGrad 采样，避免分块 mip 接缝。
 */
interface AtlasPlacementEntry {
  key: string;
  image: CanvasImageSource & { width: number; height: number };
  width: number;
  height: number;
}

function layoutAtlasEntries(
  entries: readonly AtlasPlacementEntry[],
  width: number,
): { placements: Array<{ entry: AtlasPlacementEntry; x: number; y: number }>; height: number } | null {
  let x = GLOBAL_ATLAS_PAD;
  let y = GLOBAL_ATLAS_PAD;
  let shelf = 0;
  const placements: Array<{ entry: AtlasPlacementEntry; x: number; y: number }> = [];
  for (const entry of entries) {
    if (entry.width + GLOBAL_ATLAS_PAD * 2 > width) return null;
    if (x + entry.width + GLOBAL_ATLAS_PAD > width) {
      x = GLOBAL_ATLAS_PAD;
      y += shelf + GLOBAL_ATLAS_PAD;
      shelf = 0;
    }
    placements.push({ entry, x, y });
    x += entry.width + GLOBAL_ATLAS_PAD;
    shelf = Math.max(shelf, entry.height);
  }
  return { placements, height: y + shelf + GLOBAL_ATLAS_PAD };
}

/**
 * 为单个合批桶打包专属图集（单画布 → 每桶恒定 1 个网格 / 1 次 Draw Call）。
 * 支持 repeat 大于 1 的瓦片贴图（UV 变换在几何 uv 上预烘焙，着色器 fract + textureGrad）
 * 与独立 emissive 贴图（与 map 共用同一 UV 变换）。
 */
function buildBucketAtlas(maps: readonly THREE.Texture[]): { texture: THREE.CanvasTexture; cells: Map<string, GlobalAtlasCell> } | null {
  if (typeof document === 'undefined' || maps.length === 0) return null;
  let layout: { placements: Array<{ entry: AtlasPlacementEntry; x: number; y: number }>; height: number } | null = null;
  let chosenWidth = 0;
  let entries: AtlasPlacementEntry[] = [];
  for (const maxDim of [GLOBAL_ATLAS_MAX_DIM, 512, 256]) {
    entries = [];
    for (const map of maps) {
      const image = map.image;
      if (!isDrawableAtlasImage(image)) continue;
      const iw = image.width;
      const ih = image.height;
      const scale = Math.min(1, maxDim / Math.max(iw, ih));
      entries.push({
        key: map.uuid,
        image,
        width: Math.max(1, Math.round(iw * scale)),
        height: Math.max(1, Math.round(ih * scale)),
      });
    }
    if (entries.length === 0) return null;
    entries.sort((a, b) => b.height - a.height || b.width - a.width);
    for (const width of [1024, 2048, 4096]) {
      const candidate = layoutAtlasEntries(entries, width);
      if (candidate && candidate.height <= 4096) {
        layout = candidate;
        chosenWidth = width;
        break;
      }
    }
    if (layout) break;
  }
  if (!layout) return null;
  const canvasHeight = Math.min(4096, Math.max(64, Math.ceil(layout.height / 64) * 64));
  const canvas = document.createElement('canvas');
  canvas.width = chosenWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const cells = new Map<string, GlobalAtlasCell>();
  for (const placement of layout.placements) {
    const { entry, x, y } = placement;
    try {
      ctx.drawImage(entry.image, x, y, entry.width, entry.height);
    } catch {
      return null;
    }
    cells.set(entry.key, {
      page: 0,
      u0: x / chosenWidth,
      v0: 1 - (y + entry.height) / canvasHeight,
      du: entry.width / chosenWidth,
      dv: entry.height / canvasHeight,
    });
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return { texture, cells };
}

interface GlobalPart {
  geometry: THREE.BufferGeometry;
  map: THREE.Texture | null;
  wrapRepeatU: boolean;
  wrapRepeatV: boolean;
  emissiveMap: THREE.Texture | null;
  emissiveWrapRepeatU: boolean;
  emissiveWrapRepeatV: boolean;
  triangles: number;
  group: THREE.Group;
  /** 已写入 aAtlas / aAtlasE 的图集签名（签名未变时跳过重复整段写入）。 */
  atlasSignature: string;
}

interface GlobalBucket {
  key: string;
  descriptor: GlobalBatchDescriptor;
  parts: GlobalPart[];
  materials: THREE.MeshStandardMaterial[];
  materialIndex: Map<string, number>;
  hookIndices: number[];
  materialsByPartKey: Map<string, THREE.MeshStandardMaterial>;
  meshes: THREE.Mesh[];
  trisByGroup: Map<THREE.Group, number>;
  atlasTexture: THREE.CanvasTexture | null;
  atlasCells: Map<string, GlobalAtlasCell> | null;
  atlasSignature: string;
}

interface LandmarkRootBatchState {
  root: THREE.Group;
  processed: Set<THREE.Group>;
  buckets: Map<string, GlobalBucket>;
  statsByGroup: Map<THREE.Group, LandmarkStats>;
  contribTrisByGroup: Map<THREE.Group, number>;
  absorbedMaps: Set<THREE.Texture>;
}

const landmarkRootStates = new WeakMap<THREE.Group, LandmarkRootBatchState>();
const landmarkStandaloneStates = new WeakMap<THREE.Group, LandmarkRootBatchState>();
let globalBatchMeshSerial = 0;

function createGlobalBucket(key: string, descriptor: GlobalBatchDescriptor): GlobalBucket {
  return {
    key,
    descriptor,
    parts: [],
    materials: [],
    materialIndex: new Map(),
    hookIndices: [],
    materialsByPartKey: new Map(),
    meshes: [],
    trisByGroup: new Map(),
    atlasTexture: null,
    atlasCells: null,
    atlasSignature: '',
  };
}

/**
 * 全局合批材质：
 *  - 顶点属性 color（线性 base color）、aEmissive(vec4: rgb + emissiveMap 标志)、aMatIdx（源材质索引）；
 *  - 图集分支额外携带 aAtlas(vec4: u0,v0,±du,±dv) 与 uv（已烘焙 repeat/offset），
 *    由 textureGrad 采样共享图集；
 *  - 每帧在 onBeforeRender 中转发所有源材质的 onBeforeRender 钩子（黄昏 / 太阳联动），
 *    再把各源材质最新 emissiveIntensity 写入 uBatchGlow 数组 → 100% 保留原有暮色驱动。
 */
function createGlobalBatchMaterial(bucket: GlobalBucket, atlasTexture: THREE.Texture | null): THREE.MeshStandardMaterial {
  const desc = bucket.descriptor;
  const atlas = desc.atlas;
  const glowArray = new Float32Array(GLOBAL_GLOW_MAX);
  const syncGlow = (): void => {
    const list = bucket.materials;
    for (let i = 0; i < list.length && i < GLOBAL_GLOW_MAX; i += 1) {
      const value = list[i]!.emissiveIntensity;
      glowArray[i] = Number.isFinite(value) ? value : 0;
    }
  };
  syncGlow();
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: desc.roughness,
    metalness: desc.metalness,
    transparent: desc.transparent,
    opacity: desc.opacity,
    side: desc.side,
    depthWrite: desc.depthWrite,
    depthTest: desc.depthTest,
    toneMapped: desc.toneMapped,
    fog: desc.fog,
    alphaTest: desc.alphaTest,
    emissive: 0x000000,
    emissiveIntensity: 0,
  });
  material.name = 'yutai-landmark-global-batch-material';
  const glowUniform = { value: glowArray };
  const atlasVaryingDecl = atlas
    ? `attribute vec4 aAtlas;\nattribute vec4 aAtlasE;\nvarying vec4 vBatchAtlas;\nvarying vec4 vBatchAtlasE;\nvarying vec2 vBatchTileUv;`
    : '';
  const atlasVaryingOut = atlas ? `vBatchAtlas = aAtlas;\nvBatchAtlasE = aAtlasE;\nvBatchTileUv = uv;` : '';
  const atlasFragDecl = atlas
    ? `uniform sampler2D uBatchAtlas;\nvarying vec4 vBatchAtlas;\nvarying vec4 vBatchAtlasE;\nvarying vec2 vBatchTileUv;`
    : '';
  const atlasMapPatch = atlas
    ? `vec4 batchSample = vec4( 1.0 );
{
  vec2 batchRectSize = abs( vBatchAtlas.zw );
  float batchWrapU = step( 0.0, vBatchAtlas.z );
  float batchWrapV = step( 0.0, vBatchAtlas.w );
  vec2 batchF = vec2(
    mix( clamp( vBatchTileUv.x, 0.0, 1.0 ), fract( vBatchTileUv.x ), batchWrapU ),
    mix( clamp( vBatchTileUv.y, 0.0, 1.0 ), fract( vBatchTileUv.y ), batchWrapV )
  );
  vec2 batchAtlasUv = vBatchAtlas.xy + batchF * batchRectSize;
  vec2 batchDx = dFdx( vBatchTileUv ) * batchRectSize;
  vec2 batchDy = dFdy( vBatchTileUv ) * batchRectSize;
  batchSample = textureGrad( uBatchAtlas, batchAtlasUv, batchDx, batchDy );
  diffuseColor.rgb *= batchSample.rgb;
  diffuseColor.a *= batchSample.a;
}`
    : '';
  const atlasEmissivePatch = atlas
    ? `if ( vBatchEmissive.a > 0.5 ) {
  vec2 eRectSize = abs( vBatchAtlasE.zw );
  float eWrapU = step( 0.0, vBatchAtlasE.z );
  float eWrapV = step( 0.0, vBatchAtlasE.w );
  vec2 eF = vec2(
    mix( clamp( vBatchTileUv.x, 0.0, 1.0 ), fract( vBatchTileUv.x ), eWrapU ),
    mix( clamp( vBatchTileUv.y, 0.0, 1.0 ), fract( vBatchTileUv.y ), eWrapV )
  );
  vec2 eAtlasUv = vBatchAtlasE.xy + eF * eRectSize;
  vec2 eDx = dFdx( vBatchTileUv ) * eRectSize;
  vec2 eDy = dFdy( vBatchTileUv ) * eRectSize;
  vec4 batchEmissiveSample = textureGrad( uBatchAtlas, eAtlasUv, eDx, eDy );
  batchEmissive *= batchEmissiveSample.rgb;
}`
    : '';
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uBatchGlow = glowUniform;
    if (atlas && atlasTexture) shader.uniforms.uBatchAtlas = { value: atlasTexture };
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec4 aEmissive;
        attribute float aMatIdx;
        ${atlasVaryingDecl}
        varying vec4 vBatchEmissive;
        varying float vBatchMatIdx;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vBatchEmissive = aEmissive;
        vBatchMatIdx = aMatIdx;
        ${atlasVaryingOut}`,
      );
    let fragmentShader = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>
      uniform float uBatchGlow[${GLOBAL_GLOW_MAX}];
      ${atlasFragDecl}
      varying vec4 vBatchEmissive;
      varying float vBatchMatIdx;`,
    );
    if (atlas) {
      fragmentShader = fragmentShader.replace('#include <map_fragment>', atlasMapPatch);
    }
    fragmentShader = fragmentShader.replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>
      {
        int batchGlowIndex = int( vBatchMatIdx + 0.5 );
        float batchGlow = uBatchGlow[ clamp( batchGlowIndex, 0, ${GLOBAL_GLOW_MAX - 1} ) ];
        vec3 batchEmissive = vBatchEmissive.rgb;
        ${atlasEmissivePatch}
        totalEmissiveRadiance += batchEmissive * batchGlow;
      }`,
    );
    shader.fragmentShader = fragmentShader;
  };
  material.customProgramCacheKey = () => `yutai-landmark-global-${atlas ? 'atlas' : 'vc'}`;
  material.onBeforeRender = (renderer, scene, camera, geometry, object, group) => {
    const list = bucket.materials;
    for (const idx of bucket.hookIndices) {
      const source = list[idx];
      if (source && hasOwnMethod(source, 'onBeforeRender')) {
        source.onBeforeRender(renderer, scene, camera, geometry, object, group);
      }
    }
    syncGlow();
  };
  return material;
}

function getBucketMaterial(
  bucket: GlobalBucket,
  partKey: string,
  atlasTexture: THREE.Texture | null,
): THREE.MeshStandardMaterial {
  let material = bucket.materialsByPartKey.get(partKey);
  if (!material) {
    material = createGlobalBatchMaterial(bucket, atlasTexture);
    bucket.materialsByPartKey.set(partKey, material);
  }
  return material;
}

function createGlobalBucketMesh(geometry: THREE.BufferGeometry, material: THREE.Material, desc: GlobalBatchDescriptor): THREE.Mesh {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = `landmark-global-batch-${globalBatchMeshSerial}`;
  globalBatchMeshSerial += 1;
  mesh.castShadow = desc.castShadow;
  mesh.receiveShadow = desc.receiveShadow;
  mesh.renderOrder = desc.renderOrder;
  mesh.userData.preserveShadows = true;
  mesh.userData.yutaiGlobalBatch = true;
  return mesh;
}

function writeAtlasRect(
  geom: THREE.BufferGeometry,
  name: string,
  count: number,
  cell: GlobalAtlasCell,
  wrapRepeatU: boolean,
  wrapRepeatV: boolean,
): void {
  let attr = geom.getAttribute(name) as THREE.BufferAttribute | undefined;
  if (!attr || attr.count !== count) {
    attr = new THREE.Float32BufferAttribute(new Float32Array(count * 4), 4);
    geom.setAttribute(name, attr);
  }
  const arr = attr.array as Float32Array;
  const du = wrapRepeatU ? cell.du : -cell.du;
  const dv = wrapRepeatV ? cell.dv : -cell.dv;
  for (let i = 0; i < count; i += 1) {
    arr[i * 4] = cell.u0;
    arr[i * 4 + 1] = cell.v0;
    arr[i * 4 + 2] = du;
    arr[i * 4 + 3] = dv;
  }
  attr.needsUpdate = true;
}

function rebuildBucketMeshes(root: THREE.Group, state: LandmarkRootBatchState, bucket: GlobalBucket): void {
  const desc = bucket.descriptor;
  if (bucket.parts.length === 0) {
    for (const mesh of bucket.meshes) {
      removeFromParent(mesh);
      mesh.geometry.dispose();
    }
    bucket.meshes = [];
    return;
  }
  if (!desc.atlas) {
    const merged = mergeBatchGeometries(bucket.parts.map((part) => part.geometry));
    if (!merged) return;
    for (const mesh of bucket.meshes) {
      removeFromParent(mesh);
      mesh.geometry.dispose();
    }
    bucket.meshes = [];
    // 包围球由渲染器在首次视锥裁剪时惰性计算（或在最后一次合并后由使用方按需计算），
    // 避免每次跨地标增量合并都重复扫描全部顶点。
    const material = getBucketMaterial(bucket, 'vc', null);
    const mesh = createGlobalBucketMesh(merged, material, desc);
    root.add(mesh);
    bucket.meshes.push(mesh);
    return;
  }
  // 收集本桶所有需要打包的贴图（diffuse + 独立 emissive 贴图）
  const maps: THREE.Texture[] = [];
  const seen = new Set<string>();
  const addMap = (map: THREE.Texture | null): void => {
    if (!map || seen.has(map.uuid)) return;
    seen.add(map.uuid);
    maps.push(map);
  };
  for (const part of bucket.parts) {
    addMap(part.map);
    addMap(part.emissiveMap);
  }
  const signature = maps.map((map) => map.uuid).join(',');
  if (!bucket.atlasTexture || !bucket.atlasCells || bucket.atlasSignature !== signature) {
    const built = buildBucketAtlas(maps);
    if (!built) return; // 图集打包失败时保留原有网格，避免丢失几何
    bucket.atlasTexture?.dispose();
    bucket.atlasTexture = built.texture;
    bucket.atlasCells = built.cells;
    bucket.atlasSignature = signature;
    const staleMaterial = bucket.materialsByPartKey.get('atlas');
    if (staleMaterial) {
      bucket.materialsByPartKey.delete('atlas');
      staleMaterial.dispose();
    }
  }
  const atlasTexture = bucket.atlasTexture;
  const cells = bucket.atlasCells;
  if (!atlasTexture || !cells) return;
  const activeGeoms: THREE.BufferGeometry[] = [];
  for (const part of bucket.parts) {
    const geom = part.geometry;
    const position = geom.getAttribute('position');
    if (!position) continue;
    const diffuseCell = part.map ? cells.get(part.map.uuid) : undefined;
    if (!diffuseCell) continue;
    const count = position.count;
    if (part.atlasSignature !== signature) {
      writeAtlasRect(geom, 'aAtlas', count, diffuseCell, part.wrapRepeatU, part.wrapRepeatV);
      const emissiveCell = part.emissiveMap ? cells.get(part.emissiveMap.uuid) : diffuseCell;
      const eCell = emissiveCell ?? diffuseCell;
      const eWrapU = part.emissiveMap ? part.emissiveWrapRepeatU : part.wrapRepeatU;
      const eWrapV = part.emissiveMap ? part.emissiveWrapRepeatV : part.wrapRepeatV;
      writeAtlasRect(geom, 'aAtlasE', count, eCell, eWrapU, eWrapV);
      part.atlasSignature = signature;
    }
    if (part.map) state.absorbedMaps.add(part.map);
    if (part.emissiveMap) state.absorbedMaps.add(part.emissiveMap);
    activeGeoms.push(geom);
  }
  if (activeGeoms.length === 0) return;
  const merged = mergeBatchGeometries(activeGeoms);
  if (!merged) return;
  for (const mesh of bucket.meshes) {
    removeFromParent(mesh);
    mesh.geometry.dispose();
  }
  bucket.meshes = [];
  const material = getBucketMaterial(bucket, 'atlas', atlasTexture);
  const mesh = createGlobalBucketMesh(merged, material, desc);
  root.add(mesh);
  bucket.meshes.push(mesh);
}

function disposeUnusedAbsorbedMaps(root: THREE.Group, state: LandmarkRootBatchState): void {
  if (state.absorbedMaps.size === 0) return;
  const remaining = new Set<string>();
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    const material = mesh.material as THREE.Material | THREE.Material[];
    const list = Array.isArray(material) ? material : [material];
    for (const item of list) {
      const map = (item as THREE.MeshStandardMaterial | undefined)?.map;
      if (map) remaining.add(map.uuid);
    }
  });
  for (const map of [...state.absorbedMaps]) {
    if (!remaining.has(map.uuid)) {
      map.dispose();
      state.absorbedMaps.delete(map);
    }
  }
}

/**
 * 全局合批桶只复刻 MeshStandardMaterial 的基础 PBR 通道（base color / map / emissive /
 * emissiveMap / alphaTest / transparent / side / 量化粗糙度·金属度）。
 * 携带法线贴图 / 凹凸 / 粗糙度 / 金属度贴图、物理材质扩展或非标准混合的材质必须保留原始材质实例，
 * 留在本地精确合并（同材质仍合并为一个网格），避免法线 / 凹凸细节在合批中丢失。
 */
function isBucketCompatibleMaterial(material: THREE.MeshStandardMaterial): boolean {
  const physical = material as THREE.MeshStandardMaterial & { isMeshPhysicalMaterial?: boolean };
  if (physical.isMeshPhysicalMaterial === true) return false;
  if (material.normalMap != null || material.bumpMap != null) return false;
  if (material.roughnessMap != null || material.metalnessMap != null) return false;
  if (material.alphaMap != null || material.aoMap != null || material.lightMap != null) return false;
  if ((material as THREE.MeshStandardMaterial & { displacementMap?: unknown }).displacementMap != null) return false;
  if ((material as THREE.MeshStandardMaterial & { specularMap?: unknown }).specularMap != null) return false;
  if (material.blending !== THREE.NormalBlending) return false;
  if (material.wireframe === true || material.colorWrite === false) return false;
  if (material.polygonOffset === true || material.premultipliedAlpha === true) return false;
  if ((material as THREE.MeshStandardMaterial & { alphaHash?: boolean }).alphaHash === true) return false;
  if (material.map != null) {
    if (material.map.colorSpace !== THREE.SRGBColorSpace) return false;
    if (material.map.flipY === false) return false;
    if (material.map.channel !== 0) return false;
    if (material.map.premultiplyAlpha === true) return false;
  }
  if (material.emissiveMap != null) {
    if (material.emissiveMap.colorSpace !== THREE.SRGBColorSpace) return false;
    if (material.emissiveMap.flipY === false) return false;
    if (material.emissiveMap.channel !== 0) return false;
  }
  return true;
}

function processLandmarkGroupForGlobal(root: THREE.Group, state: LandmarkRootBatchState, group: THREE.Group): void {
  group.updateMatrixWorld(true);
  root.updateMatrixWorld(true);
  const rootInverse = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const relativeMatrix = new THREE.Matrix4();
  const nodes: THREE.Mesh[] = [];
  group.traverse((node) => {
    if ((node as THREE.Mesh).isMesh) nodes.push(node as THREE.Mesh);
  });
  const removed: THREE.Mesh[] = [];
  const touched = new Set<GlobalBucket>();
  for (const mesh of nodes) {
    if (!mesh.visible) continue;
    if (mesh.userData.noMerge === true) continue;
    if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) continue;
    if ((mesh as unknown as { morphTargetInfluences?: unknown[] }).morphTargetInfluences) continue;
    if (hasCustomMeshHook(mesh)) continue;
    const rawMaterial = mesh.material as THREE.Material;
    if (Array.isArray(rawMaterial) || !(rawMaterial as THREE.MeshStandardMaterial).isMeshStandardMaterial) continue;
    const material = rawMaterial as THREE.MeshStandardMaterial;
    if (!isBucketCompatibleMaterial(material)) continue;
    const map = material.map;
    const emissiveMap = material.emissiveMap;
    if (map != null) {
      if (!isDrawableAtlasImage(map.image)) continue;
      if (map.wrapS !== THREE.RepeatWrapping && map.wrapS !== THREE.ClampToEdgeWrapping) continue;
      if (map.wrapT !== THREE.RepeatWrapping && map.wrapT !== THREE.ClampToEdgeWrapping) continue;
    }
    if (emissiveMap != null) {
      if (map == null) continue;
      if (!isDrawableAtlasImage(emissiveMap.image)) continue;
      if (emissiveMap.wrapS !== THREE.RepeatWrapping && emissiveMap.wrapS !== THREE.ClampToEdgeWrapping) continue;
      if (emissiveMap.wrapT !== THREE.RepeatWrapping && emissiveMap.wrapT !== THREE.ClampToEdgeWrapping) continue;
      if (typeof map.updateMatrix === 'function') map.updateMatrix();
      if (typeof emissiveMap.updateMatrix === 'function') emissiveMap.updateMatrix();
      if (!emissiveMap.matrix.equals(map.matrix)) continue;
    }
    const reactive = isReactiveMaterial(material);
    const hasEmissiveColor = material.emissive != null && material.emissive.getHex() !== 0;
    const emissiveActive = hasEmissiveColor && (reactive || material.emissiveIntensity !== 0);
    if (reactive && !hasEmissiveColor) continue;
    const descriptor: GlobalBatchDescriptor = {
      atlas: map != null,
      roughness: quantizeRoughness(material.roughness),
      metalness: quantizeMetalness(material.metalness),
      side: material.side,
      transparent: material.transparent === true,
      opacity: Math.round(Math.max(0, Math.min(1, material.opacity)) * 100) / 100,
      depthWrite: material.depthWrite,
      depthTest: material.depthTest,
      toneMapped: material.toneMapped,
      fog: material.fog !== false,
      alphaTest: material.alphaTest > 0 ? Math.round(material.alphaTest * 1000) / 1000 : 0,
      renderOrder: mesh.renderOrder,
      castShadow: mesh.castShadow,
      receiveShadow: mesh.receiveShadow,
    };
    const baseKey = globalDescriptorKey(descriptor);
    let bucket: GlobalBucket | null = null;
    let matIdx = -1;
    for (let chunk = 0; ; chunk += 1) {
      const key = `${baseKey}|c${chunk}`;
      let candidate = state.buckets.get(key);
      if (!candidate) {
        candidate = createGlobalBucket(key, descriptor);
        state.buckets.set(key, candidate);
      }
      const existing = candidate.materialIndex.get(material.uuid);
      if (existing !== undefined) {
        bucket = candidate;
        matIdx = existing;
        break;
      }
      if (candidate.materials.length < GLOBAL_GLOW_MAX) {
        matIdx = candidate.materials.length;
        candidate.materials.push(material);
        candidate.materialIndex.set(material.uuid, matIdx);
        if (reactive) candidate.hookIndices.push(matIdx);
        bucket = candidate;
        break;
      }
    }
    if (!bucket) continue;
    let uvMatrix: THREE.Matrix3 | null = null;
    if (map) {
      if (typeof map.updateMatrix === 'function') map.updateMatrix();
      uvMatrix = map.matrix.clone();
    }
    const opts: NormalizeOptions = {
      bakeMaterialColor: true,
      emissiveColor: emissiveActive ? material.emissive : null,
      emissiveMapFlag: emissiveActive && emissiveMap != null ? 1 : 0,
      matIndex: matIdx,
      uvMatrix,
    };
    relativeMatrix.multiplyMatrices(rootInverse, mesh.matrixWorld);
    const geom = (mesh as THREE.InstancedMesh).isInstancedMesh
      ? normalizeInstancedForBatch(mesh as THREE.InstancedMesh, relativeMatrix, material, opts)
      : normalizeStaticForBatch(mesh, relativeMatrix, material, opts);
    if (!geom) continue;
    const position = geom.getAttribute('position');
    const tris = position ? position.count / 3 : 0;
    bucket.parts.push({
      geometry: geom,
      map,
      wrapRepeatU: map ? map.wrapS === THREE.RepeatWrapping : false,
      wrapRepeatV: map ? map.wrapT === THREE.RepeatWrapping : false,
      emissiveMap,
      emissiveWrapRepeatU: emissiveMap ? emissiveMap.wrapS === THREE.RepeatWrapping : false,
      emissiveWrapRepeatV: emissiveMap ? emissiveMap.wrapT === THREE.RepeatWrapping : false,
      triangles: tris,
      group,
      atlasSignature: '',
    });
    bucket.trisByGroup.set(group, (bucket.trisByGroup.get(group) ?? 0) + tris);
    state.contribTrisByGroup.set(group, (state.contribTrisByGroup.get(group) ?? 0) + tris);
    touched.add(bucket);
    removed.push(mesh);
  }
  const disposedGeoms = new Set<THREE.BufferGeometry>();
  for (const mesh of removed) {
    removeFromParent(mesh);
    disposedGeoms.add(mesh.geometry);
  }
  disposeGeometrySet(disposedGeoms);
  for (const bucket of touched) rebuildBucketMeshes(root, state, bucket);
  disposeUnusedAbsorbedMaps(root, state);
}

function countLandmarkMeshes(group: THREE.Group): { meshes: number; triangles: number } {
  let meshes = 0;
  let triangles = 0;
  group.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (mesh.userData.yutaiGlobalBatch === true) return;
    meshes += 1;
    const geometry = mesh.geometry;
    let tris: number;
    if (geometry.index) {
      tris = geometry.index.count / 3;
    } else {
      const position = geometry.getAttribute('position');
      tris = position ? position.count / 3 : 0;
    }
    const instances = (mesh as THREE.InstancedMesh).isInstancedMesh ? (mesh as THREE.InstancedMesh).count : 1;
    triangles += Math.floor(tris) * instances;
  });
  return { meshes, triangles };
}

function recomputeRootStats(state: LandmarkRootBatchState): void {
  const ownedMeshes = new Map<THREE.Group, number>();
  for (const bucket of state.buckets.values()) {
    if (bucket.parts.length === 0 || bucket.meshes.length === 0) continue;
    let bestGroup: THREE.Group | null = null;
    let bestTris = -1;
    for (const [group, tris] of bucket.trisByGroup) {
      if (tris > bestTris) {
        bestTris = tris;
        bestGroup = group;
      }
    }
    if (bestGroup) ownedMeshes.set(bestGroup, (ownedMeshes.get(bestGroup) ?? 0) + bucket.meshes.length);
  }
  for (const [group, stats] of state.statsByGroup) {
    const local = countLandmarkMeshes(group);
    stats.meshes = local.meshes + (ownedMeshes.get(group) ?? 0);
    stats.triangles = local.triangles + (state.contribTrisByGroup.get(group) ?? 0);
  }
}

export function finishLandmark(
  group: THREE.Group,
  colliders: ColliderSegment[],
  labelZh: string,
  debugName: string,
): LandmarkBuildResult {
  group.name = debugName;
  finalizeShadows(group);
  batchStaticMeshes(group);
  group.userData.yutaiLandmarkPending = true;
  return { group, colliders, labelZh };
}

export function measureLandmarks(result: LandmarkBuildResult): LandmarkStats {
  const group = result.group;
  const parent = group.parent as THREE.Group | null;
  if (
    group.userData.yutaiLandmarkPending === true &&
    parent != null &&
    parent.isGroup === true &&
    parent.name === LANDMARK_ROOT_NAME
  ) {
    let state: LandmarkRootBatchState | undefined = landmarkRootStates.get(parent);
    if (!state) {
      state = {
        root: parent,
        processed: new Set(),
        buckets: new Map(),
        statsByGroup: new Map(),
        contribTrisByGroup: new Map(),
        absorbedMaps: new Set(),
      };
      landmarkRootStates.set(parent, state);
    }
    let stats = state.statsByGroup.get(group);
    if (!stats) {
      if (!state.processed.has(group)) {
        state.processed.add(group);
        processLandmarkGroupForGlobal(parent, state, group);
      }
      stats = { triangles: 0, meshes: 0, colliders: result.colliders.length };
      state.statsByGroup.set(group, stats);
    }
    stats.colliders = result.colliders.length;
    recomputeRootStats(state);
    return stats;
  }
  // 未挂到 yutai-landmarks 根组的独立地标：仍在本组内执行同一套桶 / 图集合批，
  // 保证 createLandmarkByKind / measureAllLandmarks 也得到最低 Draw Call。
  let standalone = landmarkStandaloneStates.get(group);
  if (!standalone) {
    standalone = {
      root: group,
      processed: new Set(),
      buckets: new Map(),
      statsByGroup: new Map(),
      contribTrisByGroup: new Map(),
      absorbedMaps: new Set(),
    };
    landmarkStandaloneStates.set(group, standalone);
  }
  let stats = standalone.statsByGroup.get(group);
  if (!stats) {
    if (!standalone.processed.has(group)) {
      standalone.processed.add(group);
      processLandmarkGroupForGlobal(group, standalone, group);
    }
    stats = { triangles: 0, meshes: 0, colliders: result.colliders.length };
    standalone.statsByGroup.set(group, stats);
  }
  stats.colliders = result.colliders.length;
  recomputeRootStats(standalone);
  return stats;
}

/** 辅助：距离 + 旋转得到世界坐标点，供地标内部复用。 */
export function rotateXZ(x: number, z: number, yaw: number): [number, number] {
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  return [x * cos + z * sin, -x * sin + z * cos];
}
