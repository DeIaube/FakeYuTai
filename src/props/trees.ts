/**
 * 鱼台县城街道资产工厂 —— 树木模块（botanical 写实版 · Wave 11 2× 高精度植被 · Wave 12 山东县城行道树涂白）
 *
 * Wave 12（北方山东县城灵魂细节）：城区行道树（法桐 A/B/C/D 的 LOD0 与 LOD1、国槐、毛白杨）的
 * 树皮材质通过 `TRUNK_LIMEWASH_*` 片元注入按**世界高度**（`instanceMatrix[1].xyz` 归一化实例缩放）
 * 着色：0→1.15 m 粉刷石灰涂白（#e4e2da–#eceae2，带刷痕/树皮裂隙透出与根部泥土渐变，最终 clamp ≤ 242），
 * 1.15→1.19 m 砖红防虫警示箍（#be3d29–#c84b2c）；滨河垂柳保持 100% 天然深褐裂皮（无涂白）。
 *
 * 三种鲁西南高频树种 + 路侧绿篱 + 针叶树，全部走 InstancedMesh 批量渲染：
 *  - 法桐（Platanus）：512×1024 高分辨率奶油 / 橄榄 / 灰褐脱皮斑驳树皮（片状剥落 + 深裂沟纹）+
 *    弯曲外扩主干、4 根主枝与 6 根次级枝；**4 套多变体多叉树干 / 冠形模板（Variant A / B / C / D，
 *    同簇数同三角数）**按实例确定性轮转（A→B→C→D），共用材质、贴图与 LOD 分桶；冠层由 38 组
 *    （LOD1 为 11 组）交叉叶簇卡构成，使用 **1024×1024 掌状裂叶簇程序化贴图**（alphaTest 0.42 +
 *    alphaToCoverage + DoubleSide + 深叶 RGB 边缘扩张 DataTexture），并烘焙外向/朝上球面法线 +
 *    抬亮后的径向/上下顶点色 AO + 叶冠半球包裹补光。LOD0 共 300 tris，LOD1 共 78 tris；树皮与叶簇各 1 个
 *    InstancedMesh（LOD1 远景共用 A 网格 2 个 Draw Call；LOD0 主通道 2 个 Draw Call + 每个活跃额外变体
 *    +1 个 instanced 对 → A/B/C/D 全活跃时 8 个 Draw Call），叶簇带 alpha-cutout customDepthMaterial
 *    以在阴影贴图中投下斑驳叶影。
 *  - 西支河垂柳（Willow）：略扭曲倾斜的深褐深裂树皮主干 + 6 根伞状拱形主枝 + 12 根下垂副枝
 *    + 42 条多方位渐尖下垂柳枝穗（1024×1024 泪滴形柳穗图集，深叶 RGB 扩张 DataTexture +
 *    alpha-cutout 阴影），共 876 tris（主干 540 + 柳穗 336）。
 *  - 城郊白杨（Poplar）：7 层错位轮生环 × 3 张交叉卡 + 5 张侧枝簇梢 + 顶尖卡（1024×2048 图集，
 *    单材质 1 Draw Call），共 70 tris。
 *  - 路侧绿篱（Boxwood Hedges）：`createRoadsideHedges` 返回单个 InstancedMesh，
 *    2.5 m × 0.85 m × 0.75 m 圆角倒角绿篱模块 + 顶部/侧面/端部 alpha-tested 叶簇（1024² 叶簇图集）。
 *  - 城市街巷 / 庭院 / 滨河小乔木（Urban tree）：`createUrbanTreeKit` 1024×2048 单图集（掌状裂叶 +
 *    国槐羽状复叶 + 暖褐深裂树皮）+ `createUrbanTreeInstances` 单个 InstancedMesh（1 Draw Call，164 tris），
 *    六瓣破碎多簇梢树冠、外向/朝上球面法线、抬亮下冠 AO 与半球补光。
 *  - 针叶树（Conifer）：`createConiferKit` / `createConiferInstances` 1024×2048 针叶簇 + 深裂树皮单图集，
 *    7 层错位轮生下垂枝盘 + 顶尖交叉卡，1 Draw Call / 74 tris（供庭院 / 远景针叶林接入）。
 *  - 全部叶簇图集经 `makeFoliageAtlasTexture` 输出为 **深叶 RGB 边缘扩张 DataTexture**（透明区按
 *    BFS 向外填充深叶绿垫底色）+ 亮度封顶（零 pureWhite (255,255,255)），叶簇材质统一 alphaTest 0.42。
 *
 * 所有几何与纹理均为程序化生成、固定随机种子（确定性），不依赖任何外部资源。
 * 微风摇曳与逆光透射通过 onBeforeCompile 注入顶点/片元着色器，由 `setTreeBreezeTime`
 * 统一驱动时间；与 `applyDirectionalHeightFog` 的 onBeforeCompile 链式补丁完全兼容。
 */
import * as THREE from 'three';
import { getDefaultFogUniforms } from '../materials/fogPatch';

type RGB = [number, number, number];

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const UP_VEC = new THREE.Vector3(0, 1, 0);
const _tmpColor = new THREE.Color();
const _tmpPos = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _tmpScale = new THREE.Vector3();
const _tmpMat = new THREE.Matrix4();

/** sRGB hex → 线性工作空间 RGB（与 Three 的顶点色管线一致） */
function rgb(hex: number): RGB {
  _tmpColor.setHex(hex);
  return [_tmpColor.r, _tmpColor.g, _tmpColor.b];
}

function mixRgb(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function scaleRgb(a: RGB, k: number): RGB {
  return [a[0] * k, a[1] * k, a[2] * k];
}

/** 确定性伪随机（mulberry32） */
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

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

// ---------------------------------------------------------------------------
// 微风 uniform 注册表（所有树木材质共享同一个时间值）与共享日光方向
// ---------------------------------------------------------------------------

interface BreezeUniform {
  value: number;
}

const breezeUniforms = new Set<BreezeUniform>();

/** 更新全部树木 / 绿篱的微风时间，单位：秒 */
export function setTreeBreezeTime(time: number): void {
  breezeUniforms.forEach((u) => {
    u.value = time;
  });
}

function registerBreezeUniform(): BreezeUniform {
  const u: BreezeUniform = { value: 0 };
  breezeUniforms.add(u);
  return u;
}

/**
 * 当前时段太阳方向（指向太阳）：直接别名共享高度雾的 `uFogSunDir` 向量，
 * 由 main.ts 的 applyTimeOfDay → updateFogUniforms 原地改写（引用不变）,
 * 使叶冠逆光透射在午后 / 黄金时刻 / 黄昏始终跟随真实太阳方位与高度角。
 */
const treeSunUniform: { value: THREE.Vector3 } = {
  value: getDefaultFogUniforms().uFogSunDir.value,
};

// ---------------------------------------------------------------------------
// Canvas 程序化纹理工具
// ---------------------------------------------------------------------------

interface Canvas2D {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

function createCanvas2D(width: number, height: number): Canvas2D | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  return { canvas, ctx };
}

function makeCanvasTexture(
  canvas: HTMLCanvasElement,
  opts: {
    flipY?: boolean;
    wrapS?: THREE.Wrapping;
    wrapT?: THREE.Wrapping;
    anisotropy?: number;
  } = {},
): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  // 默认 flipY=false：uv.y = 0 对应画布顶部，与叶卡 / 柳帘 UV 约定一致
  texture.flipY = opts.flipY ?? false;
  texture.wrapS = opts.wrapS ?? THREE.ClampToEdgeWrapping;
  texture.wrapT = opts.wrapT ?? THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = opts.anisotropy ?? 4;
  texture.needsUpdate = true;
  return texture;
}

/** 透明叶簇图集透明区的深叶 RGB 垫底色（中绿偏暗、绝无白色分量）。 */
const FOLIAGE_ATLAS_MATTE: readonly [number, number, number] = [20, 37, 21];

/**
 * Wave 11：alpha-cutout 叶簇图集专用纹理工厂 —— **深叶色 RGB 边缘扩张（edge dilation / padding）**。
 * - 画布 2D 预乘存储无法在 alpha === 0 像素保留 RGB，因此直接导出 ImageData 构建 DataTexture
 *   （alpha 通道保持不变，UV / flipY=false 与 CanvasTexture 逐像素一致）；
 * - 所有 alpha === 0 的透明像素由 BFS 从轮廓向外扩张 ≤ `dilationPasses` 像素：每层取已着色 4 邻域
 *   均值并向深叶垫底色 `FOLIAGE_ATLAS_MATTE` 逐层收敛；更远处全部填入垫底色；轮廓半透明边缘
 *   （alpha < 107，alphaTest 0.42 以下）RGB 也向深叶色收敛，抹掉画布反预乘残留的亮边污染；
 * - 结果：mipmap 降采样 / 双线性过滤在叶缘采样到深叶绿而不是白色 / 黑色，Shots 01 & 02 的
 *   浅色 halo 斑点从纹理源头消除，且图集全像素零 pureWhite。
 */
function makeFoliageAtlasTexture(
  canvas: HTMLCanvasElement,
  opts: {
    anisotropy?: number;
    dilationPasses?: number;
    matte?: readonly [number, number, number];
  } = {},
): THREE.Texture {
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return makeCanvasTexture(canvas, { flipY: false, anisotropy: opts.anisotropy ?? 4 });
  }
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const total = w * h;
  const passes = opts.dilationPasses ?? 8;
  const matte = opts.matte ?? FOLIAGE_ATLAS_MATTE;
  const dist = new Uint8Array(total).fill(255);
  for (let i = 0; i < total; i++) {
    if (d[i * 4 + 3]! > 0) dist[i] = 0;
  }
  const queue: number[] = [];
  const fillPixel = (idx: number, depth: number): void => {
    if (idx < 0 || idx >= total || dist[idx] !== 255) return;
    const x = idx % w;
    let r = 0;
    let g = 0;
    let b = 0;
    let n = 0;
    if (x > 0 && dist[idx - 1]! < 255) {
      r += d[(idx - 1) * 4]!;
      g += d[(idx - 1) * 4 + 1]!;
      b += d[(idx - 1) * 4 + 2]!;
      n++;
    }
    if (x < w - 1 && dist[idx + 1]! < 255) {
      r += d[(idx + 1) * 4]!;
      g += d[(idx + 1) * 4 + 1]!;
      b += d[(idx + 1) * 4 + 2]!;
      n++;
    }
    if (idx >= w && dist[idx - w]! < 255) {
      r += d[(idx - w) * 4]!;
      g += d[(idx - w) * 4 + 1]!;
      b += d[(idx - w) * 4 + 2]!;
      n++;
    }
    if (idx < total - w && dist[idx + w]! < 255) {
      r += d[(idx + w) * 4]!;
      g += d[(idx + w) * 4 + 1]!;
      b += d[(idx + w) * 4 + 2]!;
      n++;
    }
    if (n === 0) return;
    // 每远离轮廓 1 px 向深叶垫底色多收敛一档 → 扩张带始终是深叶绿梯度，绝不出现亮 / 白边
    const k = 1 - Math.min(0.66, 0.28 * depth);
    const rr = Math.round((r / n) * k + matte[0] * (1 - k));
    const gg = Math.round((g / n) * k + matte[1] * (1 - k));
    const bb = Math.round((b / n) * k + matte[2] * (1 - k));
    d[idx * 4] = Math.max(0, Math.min(255, rr));
    d[idx * 4 + 1] = Math.max(0, Math.min(255, gg));
    d[idx * 4 + 2] = Math.max(0, Math.min(255, bb));
    dist[idx] = depth;
    if (depth < passes) queue.push(idx);
  };
  // 种子：alpha === 0 且四邻存在叶子像素的轮廓外第一层
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (d[idx * 4 + 3]! !== 0) continue;
      if (
        (x > 0 && d[(idx - 1) * 4 + 3]! > 0) ||
        (x < w - 1 && d[(idx + 1) * 4 + 3]! > 0) ||
        (y > 0 && d[(idx - w) * 4 + 3]! > 0) ||
        (y < h - 1 && d[(idx + w) * 4 + 3]! > 0)
      ) {
        fillPixel(idx, 1);
      }
    }
  }
  for (let qi = 0; qi < queue.length; qi++) {
    const idx = queue[qi]!;
    const depth = dist[idx]!;
    if (depth >= passes) continue;
    const x = idx % w;
    if (x > 0) fillPixel(idx - 1, depth + 1);
    if (x < w - 1) fillPixel(idx + 1, depth + 1);
    if (idx >= w) fillPixel(idx - w, depth + 1);
    if (idx < total - w) fillPixel(idx + w, depth + 1);
  }
  // 远离轮廓的透明像素统一填深叶垫底色（mip 任意层级都不会出现白 / 黑 RGB）
  for (let i = 0; i < total; i++) {
    if (dist[i] !== 255 || d[i * 4 + 3] !== 0) continue;
    d[i * 4] = matte[0];
    d[i * 4 + 1] = matte[1];
    d[i * 4 + 2] = matte[2];
  }
  // 叶缘半透明像素（alpha < alphaTest 0.42 阈值 107）：RGB 向深叶色收敛，去掉画布反预乘亮边残留
  for (let i = 0; i < total; i++) {
    const a = d[i * 4 + 3]!;
    if (a === 0 || a >= 107) continue;
    const mix = (1 - a / 107) * 0.55;
    d[i * 4] = Math.round(d[i * 4]! * (1 - mix) + matte[0] * mix);
    d[i * 4 + 1] = Math.round(d[i * 4 + 1]! * (1 - mix) + matte[1] * mix);
    d[i * 4 + 2] = Math.round(d[i * 4 + 2]! * (1 - mix) + matte[2] * mix);
  }
  const out = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  const texture = new THREE.DataTexture(
    out,
    w,
    h,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.flipY = false;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = opts.anisotropy ?? 4;
  texture.needsUpdate = true;
  return texture;
}

const PLATANUS_LEAF_LOBES = [0, 0.62, -0.62, 1.16, -1.16];

/** 绘制法桐掌状 5 裂叶轮廓（局部坐标，+y 为叶尖方向）；Wave 11：64 段采样 + 细锯齿叶缘 */
function tracePalmateLeafPath(
  ctx: CanvasRenderingContext2D,
  radius: number,
  phase: number,
): void {
  const steps = 64;
  const maxTheta = 1.78;
  ctx.beginPath();
  for (let i = 0; i <= steps; i++) {
    const theta = -maxTheta + (2 * maxTheta * i) / steps;
    let r = 0.42;
    for (let l = 0; l < PLATANUS_LEAF_LOBES.length; l++) {
      const d = (theta - PLATANUS_LEAF_LOBES[l]!) / 0.25;
      const bump = 0.42 + 0.58 * Math.exp(-d * d);
      if (bump > r) r = bump;
    }
    // 主锯齿 + 细次级锯齿（高分辨率图集下叶缘更锐利、更具植物学裂叶质感）
    r *=
      1 +
      0.05 * Math.sin(theta * 13.7 + phase) +
      0.022 * Math.sin(theta * 27.3 + phase * 2.1) +
      0.012 * Math.sin(theta * 49.0 + phase * 3.7);
    const x = Math.sin(theta) * r * radius;
    const y = Math.cos(theta) * r * radius;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  // 基部缺口与叶柄凹口
  ctx.lineTo(0, -0.16 * radius);
  ctx.lineTo(0, -0.34 * radius);
  ctx.closePath();
}

function strokePalmateVeins(
  ctx: CanvasRenderingContext2D,
  radius: number,
  // Wave 10：叶脉高光由 (140,170,92) 压暗至 (110,134,74) 并降低 alpha → 叶面高光带不再越过
  // 中绿 / 橄榄绿梯度成为浅色斑点
  veinColor = 'rgba(110, 134, 74, 0.12)',
): void {
  ctx.save();
  ctx.strokeStyle = veinColor;
  ctx.lineCap = 'round';
  for (const lobe of PLATANUS_LEAF_LOBES) {
    const tx = Math.sin(lobe) * radius * 0.86;
    const ty = Math.cos(lobe) * radius * 0.86;
    ctx.lineWidth = Math.max(0.9, radius * (lobe === 0 ? 0.055 : 0.042));
    ctx.beginPath();
    ctx.moveTo(0, -radius * 0.12);
    ctx.quadraticCurveTo(tx * 0.45, ty * 0.45 - radius * 0.04, tx, ty);
    ctx.stroke();
    // Wave 11：每裂片两条细侧脉（高分辨率图集下掌状脉序更清晰）
    const side = lobe >= 0 ? 1 : -1;
    ctx.lineWidth = Math.max(0.6, radius * 0.018);
    for (const f of [0.42, 0.66]) {
      const px = tx * f;
      const py = ty * f - radius * 0.03;
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.quadraticCurveTo(
        px + lobe * radius * 0.12,
        py - radius * 0.02,
        px + (lobe + side * 0.26) * radius * f * 0.56,
        py + radius * 0.2,
      );
      ctx.stroke();
    }
  }
  ctx.restore();
}

/**
 * 叶簇外缘补叶环：沿叶簇外圈以「切向」姿态交错铺一圈中等叶片，填平放射状叶尖之间的缺口，
 * 让 alpha 轮廓从星芒/尖刺状变为更饱满圆润的叶团
 * （170 m 航拍俯视的树冠更圆润；街景逆光树冠顶缘也不再探出零散尖叶）。
 * 只增加 canvas 绘制量（~18 片），不增加任何几何三角形 / Draw Call。
 */
function drawLeafRimFill(
  ctx: CanvasRenderingContext2D,
  rng: () => number,
  cx: number,
  cy: number,
  rimRadius: number,
  palette: string[],
  count: number,
  sizeMin: number,
  sizeMax: number,
  boundsSize: number,
): void {
  for (let i = 0; i < count; i++) {
    const theta = (i / count) * Math.PI * 2 + (rng() - 0.5) * 0.55;
    const rr = rimRadius * (0.78 + rng() * 0.2);
    const x = cx + Math.cos(theta) * rr;
    const y = cy + Math.sin(theta) * rr * 0.94;
    const radius = sizeMin + rng() * (sizeMax - sizeMin);
    if (x < radius * 0.72 || x > boundsSize - radius * 0.72) continue;
    if (y < radius * 0.72 || y > boundsSize - radius * 0.72) continue;
    // 切线朝向（±180° 翻转 + 轻微抖动）：叶尖沿轮廓环绕而非向外戳出
    const rot = theta + (rng() < 0.5 ? 0 : Math.PI) + (rng() - 0.5) * 0.9;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.globalAlpha = 1;
    tracePalmateLeafPath(ctx, radius, rng() * Math.PI * 2);
    ctx.fillStyle = palette[Math.floor(rng() * palette.length)]!;
    ctx.fill();
    ctx.strokeStyle = 'rgba(16, 30, 13, 0.3)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }
}

/**
 * 叶簇外圈「圆钝阔叶团」衬底（Wave 9）：在绘制叶片之前，沿叶簇外缘先铺一圈重叠的圆钝不规则叶团块
 * （平滑二次曲线闭合轮廓、深/中绿内层色），再由外层裂叶与切向补叶环覆盖：
 *  - 把放射状叶尖之间的缺口填实 → alpha 轮廓从星芒 / 锯齿变成连续的圆润阔叶树冠
 *    （170 m 航拍 Shot 22 滨河树列更圆、更少尖刺；街景逆光冠缘不再探出离散尖叶）；
 *  - 颜色取内 / 中层深绿（树冠内部阴影层），不产生亮斑或“荧光团”；
 *  - 仅增加 canvas 绘制量（~16 个圆钝叶团），0 几何三角形 / 0 Draw Call。
 */
function drawLeafClumpFill(
  ctx: CanvasRenderingContext2D,
  rng: () => number,
  cx: number,
  cy: number,
  ringRadius: number,
  count: number,
  palette: string[],
  radiusMin: number,
  radiusMax: number,
  boundsSize: number,
): void {
  for (let i = 0; i < count; i++) {
    const theta = (i / count) * Math.PI * 2 + (rng() - 0.5) * 0.42;
    const rr = ringRadius * (0.84 + rng() * 0.16);
    const x = cx + Math.cos(theta) * rr;
    const y = cy + Math.sin(theta) * rr * 0.94;
    const radius = radiusMin + rng() * (radiusMax - radiusMin);
    if (x < radius * 0.6 || x > boundsSize - radius * 0.6) continue;
    if (y < radius * 0.6 || y > boundsSize - radius * 0.6) continue;
    const n = 7 + Math.floor(rng() * 4);
    const pts: Array<[number, number]> = [];
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2 + (rng() - 0.5) * 0.5;
      const rad = radius * (0.78 + rng() * 0.34) * (0.92 + 0.14 * Math.abs(Math.sin(a * 1.5 + theta)));
      pts.push([x + Math.cos(a) * rad, y + Math.sin(a) * rad * 0.92]);
    }
    const mid = (p: [number, number], q: [number, number]): [number, number] => [
      (p[0] + q[0]) / 2,
      (p[1] + q[1]) / 2,
    ];
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.fillStyle = palette[Math.floor(rng() * palette.length)]!;
    ctx.beginPath();
    const first = mid(pts[n - 1]!, pts[0]!);
    ctx.moveTo(first[0], first[1]);
    for (let k = 0; k < n; k++) {
      const cur = pts[k]!;
      const nxt = pts[(k + 1) % n]!;
      const m = mid(cur, nxt);
      ctx.quadraticCurveTo(cur[0], cur[1], m[0], m[1]);
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
}

/**
 * 叶簇图集高亮封顶（Wave 10）：逐像素把非透明像素的亮度上限钳制到 `maxLuma`（保持色相比例缩放），
 * 从源头保证叶簇图集不存在高亮度浅色 / 泛白像素 —— 满日照 + 逆光透射下不再出现浅色叶尖斑点。
 * 仅扫描指定行区间（城市小乔木图集只处理上半幅叶簇、下半幅树皮保持原样）。
 */
function capLeafAtlasLuma(
  ctx: CanvasRenderingContext2D,
  width: number,
  maxLuma: number,
  yStart = 0,
  yCount?: number,
): void {
  const rows = yCount ?? ctx.canvas.height - yStart;
  if (rows <= 0) return;
  const img = ctx.getImageData(0, yStart, width, rows);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    const r = d[i]!;
    const g = d[i + 1]!;
    const b = d[i + 2]!;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (lum > maxLuma) {
      const k = maxLuma / lum;
      d[i] = Math.round(r * k);
      d[i + 1] = Math.round(g * k);
      d[i + 2] = Math.round(b * k);
    }
  }
  ctx.putImageData(img, 0, yStart);
}

/**
 * 法桐叶簇贴图（Wave 11：1024×1024 RGBA，2× 高分辨率）：
 * 透明底上绘制由 7 根主细枝 + 14 根副细枝辐射的 ~114 片掌状 5 裂叶（64 段轮廓 + 细锯齿叶缘 +
 * 主脉 / 侧脉），按「抬亮后的深色内层 → 中绿层 → 向阳橄榄 / 苔绿外层」三层叠画。
 * Wave 11：内层 / 中层色阶整体提亮并加宽橄榄-苔绿色相（修复 Shot 04 左上树冠内层近黑压暗），
 * 图集亮度封顶 108（零 pureWhite），输出经深叶 RGB 边缘扩张的 DataTexture（零浅色 halo）。
 */
function createPlatanusLeafTexture(): THREE.Texture | null {
  const created = createCanvas2D(1024, 1024);
  if (!created) return null;
  const { canvas, ctx } = created;
  const SIZE = 1024;
  const S = SIZE / 512; // 2× 画布缩放（全部尺寸相对 Wave 10 的 512 布局等比放大）
  const rng = mulberry32(0x1eaf51);
  ctx.clearRect(0, 0, SIZE, SIZE);

  // --- 细枝：7 根主细枝从下方中心扇形辐射 + 每根 2 根分叉副细枝 ---
  const hubX = SIZE * 0.5;
  const hubY = SIZE * 0.74;
  ctx.save();
  ctx.lineCap = 'round';
  const twigCount = 7;
  for (let t = 0; t < twigCount; t++) {
    const ang = -1.18 + (t / (twigCount - 1)) * 2.36 + (rng() - 0.5) * 0.24;
    const len = (170 + rng() * 70) * S;
    const ex = hubX + Math.sin(ang) * len;
    const ey = hubY - Math.cos(ang) * len;
    const mx = hubX + Math.sin(ang) * len * 0.5 + (rng() - 0.5) * 26 * S;
    const my = hubY - Math.cos(ang) * len * 0.5;
    ctx.strokeStyle = `rgba(62, 54, 36, ${0.78 + rng() * 0.14})`;
    ctx.lineWidth = (3.2 + rng() * 1.6) * S;
    ctx.beginPath();
    ctx.moveTo(hubX, hubY);
    ctx.quadraticCurveTo(mx, my, ex, ey);
    ctx.stroke();
    // 副细枝：自主枝中段分出，增加高分辨率下的细枝层次
    for (let k = 0; k < 2; k++) {
      const f = 0.46 + k * 0.24 + rng() * 0.08;
      const sx = hubX + Math.sin(ang) * len * f;
      const sy = hubY - Math.cos(ang) * len * f;
      const subAng = ang + (k === 0 ? 1 : -1) * (0.42 + rng() * 0.3);
      const subLen = (46 + rng() * 38) * S * (1 - f * 0.35);
      ctx.strokeStyle = `rgba(64, 56, 38, ${0.62 + rng() * 0.18})`;
      ctx.lineWidth = (1.4 + rng() * 0.9) * S;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(sx + Math.sin(subAng) * subLen, sy - Math.cos(subAng) * subLen);
      ctx.stroke();
    }
  }
  ctx.restore();

  interface LeafLayer {
    count: number;
    rMin: number;
    rMax: number;
    sizeMin: number;
    sizeMax: number;
    palette: string[];
    warmBiasX: number;
    warmBiasY: number;
    /** 单叶旋转随机幅度（rad）：外层更大 → 叶尖不再一致朝外，轮廓更圆润饱满 */
    rotJitter: number;
  }

  const layers: LeafLayer[] = [
    {
      // Wave 11：内层深绿整体抬亮（G 52–83 → 67–96），内冠不再压成近黑；保留深祖母绿底调
      count: 36,
      rMin: 0,
      rMax: 192 * S,
      sizeMin: 32 * S,
      sizeMax: 44 * S,
      palette: ['#193b14', '#1d4318', '#214a1a', '#26521e', '#2a5921', '#1b3f16'],
      warmBiasX: 0,
      warmBiasY: 0,
      rotJitter: 1.5,
    },
    {
      // 中绿层：抬亮 + 橄榄 / 苔绿 / 祖母绿梯度（max G 116，luma ≤ 101）
      count: 48,
      rMin: 14 * S,
      rMax: 212 * S,
      sizeMin: 28 * S,
      sizeMax: 40 * S,
      palette: ['#22511a', '#285a1c', '#2d621f', '#316a22', '#356f23', '#27601f'],
      warmBiasX: 10 * S,
      warmBiasY: -8 * S,
      rotJitter: 2.0,
    },
    {
      // 外层受光叶：橄榄 / 苔绿 / 祖母绿多色相梯度，仍受 luma 108 封顶约束不泛白
      count: 32,
      rMin: 36 * S,
      rMax: 214 * S,
      sizeMin: 24 * S,
      sizeMax: 36 * S,
      palette: ['#2a581c', '#2f5f1f', '#336521', '#376b24', '#396e28', '#38692d'],
      warmBiasX: 26 * S,
      warmBiasY: -26 * S,
      rotJitter: 3.0,
    },
  ];

  const centerX = SIZE * 0.5;
  const centerY = SIZE * 0.5;

  // Wave 10/11：内冠深绿衬底 + 暗色小叶环填实叶隙针孔（独立 rng，叶片布局不受影响）；
  // 所有半径 / 尺寸随画布 2× 缩放并加密数量，保证 1024² 下仍完全封堵内部透空。
  const fillRng = mulberry32(0x1eaf52);
  const mattePalette = ['#193b14', '#1d4318', '#214a1a', '#26521e', '#2a5921'];
  drawLeafClumpFill(ctx, fillRng, centerX, centerY, 58 * S, 18, mattePalette, 28 * S, 40 * S, SIZE);
  drawLeafClumpFill(ctx, fillRng, centerX, centerY, 112 * S, 40, mattePalette, 32 * S, 46 * S, SIZE);
  drawLeafClumpFill(ctx, fillRng, centerX, centerY, 152 * S, 36, mattePalette, 24 * S, 34 * S, SIZE);
  drawLeafRimFill(
    ctx,
    fillRng,
    centerX,
    centerY,
    170 * S,
    ['#1c4316', '#214a1a', '#25521d', '#2a5a21', '#173b13'],
    60,
    18 * S,
    28 * S,
    SIZE,
  );

  for (const layer of layers) {
    for (let i = 0; i < layer.count; i++) {
      const theta = rng() * Math.PI * 2;
      // pow < 1 使内层更密（叶簇中心厚实）
      const rr = layer.rMin + Math.pow(rng(), 0.82) * (layer.rMax - layer.rMin);
      const x = centerX + layer.warmBiasX + Math.cos(theta) * rr;
      const y = centerY + layer.warmBiasY + Math.sin(theta) * rr * 0.94;
      const radius = layer.sizeMin + rng() * (layer.sizeMax - layer.sizeMin);
      if (x < radius * 0.72 || x > SIZE - radius * 0.72) continue;
      if (y < radius * 0.72 || y > SIZE - radius * 0.72) continue;

      // 叶尖大体朝外，外层随机偏转更大 → 不再一致放射成尖刺
      const rot = theta + Math.PI * 0.5 + (rng() - 0.5) * layer.rotJitter;
      const color = layer.palette[Math.floor(rng() * layer.palette.length)]!;
      const phase = rng() * Math.PI * 2;

      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(rot);
      // 叶片本体完全不透明（alpha = 1），避免 mip 平均 + alphaToCoverage 透出背景发灰
      ctx.globalAlpha = 1;
      tracePalmateLeafPath(ctx, radius, phase);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = 'rgba(18, 32, 14, 0.34)';
      ctx.lineWidth = 1.1 * S;
      ctx.stroke();
      ctx.globalAlpha = layer === layers[0] ? 0.3 : 0.6;
      strokePalmateVeins(ctx, radius);
      ctx.restore();
    }
  }

  // 外缘切向补叶环（随 2× 画布放大并加倍片数）：圆润饱满的叶团轮廓、零内部透空
  drawLeafRimFill(
    ctx,
    rng,
    centerX,
    centerY,
    196 * S,
    ['#2a581c', '#2f5f1f', '#336521', '#376b24', '#396e28', '#38692d'],
    56,
    24 * S,
    36 * S,
    SIZE,
  );

  ctx.globalAlpha = 1;
  // 图集亮度封顶 108 — 任何高光 / 叶脉叠加都不再产生高亮度浅色像素（零泛白叶尖）
  capLeafAtlasLuma(ctx, SIZE, 108);
  // Wave 11：1024² 图集 + 深叶 RGB 边缘扩张 DataTexture（零浅色 halo 斑点）
  return makeFoliageAtlasTexture(canvas, { anisotropy: 4, dilationPasses: 10 });
}

/** 法桐树皮贴图（256×512）：浅暖灰 / 米灰 / 橄榄灰的迷彩状脱皮斑块 + 细裂纹 + 基部深裂沟纹。 */
function createPlatanusBarkTexture(): THREE.CanvasTexture | null {
  // Wave 11：256×512 → 512×1024（2× 高分辨率）；奶油米色 / 暖灰褐 / 橄榄褐脱皮斑块加密，并加片状
  // 剥落高光边与深裂纵沟 → 近景法桐树干呈现真实悬铃木斑驳脱皮树皮质感
  const created = createCanvas2D(512, 1024);
  if (!created) return null;
  const { canvas, ctx } = created;
  const W = 512;
  const H = 1024;
  const S = 2;
  const rng = mulberry32(0xba4b12);

  // flipY=true：画布底部（y=H）对应树干基部，向基部逐渐压暗
  // Wave 8：整体由偏橄榄灰转向更暖的灰褐 / 米褐（法桐脱皮树皮真实色），减少绿色迷彩感
  // Wave 9：再向暖灰褐 / 浅褐偏移（R−G ≈ 15、R−B ≈ 35–42），阴影面（蓝天 IBL）下也不再读作藏青 / 橄榄绿
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, '#8a7a66');
  grad.addColorStop(0.45, '#7f705d');
  grad.addColorStop(0.82, '#746654');
  grad.addColorStop(1, '#625546');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  // 真实悬铃木脱皮迷彩：奶油米褐 / 暖灰褐 / 橄榄褐 / 棕褐脱皮斑块（明确 R>G>B 暖灰褐基调，永不泛白）
  const palette = [
    '#9c8b73',
    '#86755f',
    '#b09d80',
    '#73634e',
    '#c0ad91',
    '#8d7c66',
    '#93826c',
    '#7b6c57',
    '#a79478',
    '#87775f',
    '#b6a387',
    '#6c5e4b',
    '#a08d72',
    '#8f7e67',
    '#c4b296',
    '#756752',
    '#9a8a6f',
    '#82725c',
  ];

  const drawPatchShape = (
    pts: Array<[number, number]>,
    offsetX: number,
    color: string,
    alpha: number,
  ): void => {
    const n = pts.length;
    const mid = (p: [number, number], q: [number, number]): [number, number] => [
      (p[0] + q[0]) / 2,
      (p[1] + q[1]) / 2,
    ];
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.beginPath();
    const first = mid(pts[n - 1]!, pts[0]!);
    ctx.moveTo(first[0] + offsetX, first[1]);
    for (let i = 0; i < n; i++) {
      const cur = pts[i]!;
      const next = pts[(i + 1) % n]!;
      const m = mid(cur, next);
      ctx.quadraticCurveTo(cur[0] + offsetX, cur[1], m[0] + offsetX, m[1]);
    }
    ctx.closePath();
    ctx.fill();
    // 脱皮片边缘：暗褐裂缝描边 + 上缘奶油色剥落高光弧（片状剥落立体感）
    ctx.strokeStyle = 'rgba(46, 40, 32, 0.4)';
    ctx.lineWidth = 2.4;
    ctx.stroke();
    ctx.globalAlpha = alpha * 0.42;
    ctx.strokeStyle = 'rgba(222, 206, 178, 0.8)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 0; i < Math.max(3, Math.floor(n * 0.55)); i++) {
      const cur = pts[i]!;
      if (i === 0) ctx.moveTo(cur[0] + offsetX, cur[1]);
      else ctx.lineTo(cur[0] + offsetX, cur[1]);
    }
    ctx.stroke();
    ctx.restore();
  };

  // 脱皮迷彩斑块（横向复制保证 RepeatWrapping 无缝）：Wave 11 64 → 168 片，尺寸 2× 等比
  for (let i = 0; i < 168; i++) {
    const cx = rng() * W;
    const cy = rng() * H;
    const rx = (11 + rng() * 28) * S;
    const ry = (14 + rng() * 42) * S;
    const n = 7 + Math.floor(rng() * 4);
    const pts: Array<[number, number]> = [];
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2;
      const rr = 0.72 + rng() * 0.42;
      pts.push([cx + Math.cos(a) * rx * rr, cy + Math.sin(a) * ry * rr]);
    }
    const color = palette[Math.floor(rng() * palette.length)]!;
    const alpha = 0.5 + rng() * 0.3;
    // 横向复制仅在斑块越过画布左右边界时才需要；不越界时 ±W 副本完全在画布外被裁剪，跳过可省 ~2/3 绘制
    const margin = rx * 1.2 + 2;
    if (cx - margin > 0 && cx + margin < W) {
      drawPatchShape(pts, 0, color, alpha);
    } else {
      for (const offset of [-W, 0, W]) drawPatchShape(pts, offset, color, alpha);
    }
  }

  // 纵向细裂纹（132 道 → 高分辨率下细密树皮纹理）
  for (let i = 0; i < 132; i++) {
    const x = rng() * W;
    const y = rng() * H;
    const len = (10 + rng() * 28) * S;
    const dx = (rng() - 0.5) * 10 * S;
    const bend = (rng() - 0.5) * 8 * S;
    const stroke = `rgba(38, 36, 30, ${0.22 + rng() * 0.26})`;
    const lw = (1 + rng() * 1.4) * S;
    const offsets = x > 24 && x < W - 24 ? [0] : [-W, 0, W];
    for (const offset of offsets) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(x + offset, y);
      ctx.quadraticCurveTo(x + offset + bend, y + len * 0.5, x + offset + dx, y + len);
      ctx.stroke();
    }
  }

  // 基部深裂纵沟（画布底部对应树干根颈）：深褐沟纹 + 一侧浅褐受光棱
  for (let i = 0; i < 44; i++) {
    const x = rng() * W;
    const y = H - 140 - rng() * 180;
    const len = 100 + rng() * 180;
    const bend = (rng() - 0.5) * 24;
    const stroke = `rgba(26, 25, 21, ${0.26 + rng() * 0.28})`;
    const lw = 3 + rng() * 4.4;
    const offsets = x > 24 && x < W - 24 ? [0] : [-W, 0, W];
    for (const offset of offsets) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(x + offset, y);
      ctx.quadraticCurveTo(x + offset + bend, y + len * 0.5, x + offset + bend * 0.4, y + len);
      ctx.stroke();
      ctx.strokeStyle = `rgba(190, 174, 148, ${0.14 + rng() * 0.14})`;
      ctx.lineWidth = lw * 0.32;
      ctx.beginPath();
      ctx.moveTo(x + offset + lw * 0.6, y);
      ctx.quadraticCurveTo(x + offset + bend + lw * 0.6, y + len * 0.5, x + offset + bend * 0.4 + lw * 0.6, y + len);
      ctx.stroke();
    }
  }

  // 横向皮孔短痕（悬铃木树皮横向细纹）+ 细碎噪点
  for (let i = 0; i < 110; i++) {
    const x = rng() * W;
    const y = rng() * H;
    const len = (6 + rng() * 18) * S;
    ctx.strokeStyle = `rgba(52, 44, 34, ${0.16 + rng() * 0.2})`;
    ctx.lineWidth = 1.2 + rng() * 1.6;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + len, y + (rng() - 0.5) * 4);
    ctx.stroke();
  }
  for (let i = 0; i < 900; i++) {
    const x = rng() * W;
    const y = rng() * H;
    const light = rng() > 0.5;
    ctx.fillStyle = light
      ? `rgba(196, 184, 158, ${0.06 + rng() * 0.1})`
      : `rgba(34, 33, 27, ${0.08 + rng() * 0.14})`;
    ctx.fillRect(x, y, (1 + rng() * 2) * S * 0.7, (1 + rng() * 3.5) * S * 0.7);
  }

  return makeCanvasTexture(canvas, {
    flipY: true,
    wrapS: THREE.RepeatWrapping,
    wrapT: THREE.RepeatWrapping,
    anisotropy: 8,
  });
}

/** 垂柳树皮贴图（Wave 11：512×1024）：深褐纵向深裂沟纹 + 隆起脊受光棱 + 横向皮孔裂纹/斑驳。 */
function createWillowBarkTexture(): THREE.CanvasTexture | null {
  const created = createCanvas2D(512, 1024);
  if (!created) return null;
  const { canvas, ctx } = created;
  const W = 512;
  const H = 1024;
  const S = 2;
  const rng = mulberry32(0x771b);

  const grad = ctx.createLinearGradient(0, 0, W, 0);
  grad.addColorStop(0, '#544a3b');
  grad.addColorStop(0.5, '#625745');
  grad.addColorStop(1, '#4e4537');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  ctx.save();
  ctx.lineCap = 'round';
  // 深裂纵向沟纹 + 紧邻的隆起树皮脊受光棱（横向复制保证无缝）；56 主裂 + 56 细裂
  for (let i = 0; i < 112; i++) {
    const fine = i >= 56;
    const idx = fine ? i - 56 : i;
    const baseX = (idx / 56) * W + (rng() - 0.5) * 12 + (fine ? 3.5 : 0);
    const width = (fine ? 1.2 + rng() * 2.0 : 3.0 + rng() * 6.0) * S * 0.7;
    const dark = rng() > 0.28;
    const amp = (2 + rng() * 4) * S * 0.7;
    const freq = 0.008 + rng() * 0.016;
    const phase = rng() * Math.PI * 2;
    const offset = (rng() - 0.5) * 10 * S * 0.7;
    ctx.strokeStyle = dark
      ? `rgba(34, 29, 22, ${0.5 + rng() * 0.36})`
      : `rgba(132, 118, 94, ${0.28 + rng() * 0.24})`;
    ctx.lineWidth = width;
    // 仅当沟纹可能越过左右边界时才需要 ±W 横向复制（不越界时副本被画布裁剪，跳过以省绘制）
    const shifts = baseX > 32 && baseX < W - 32 ? [0] : [-W, 0, W];
    for (const shift of shifts) {
      ctx.beginPath();
      for (let y = -12; y <= H + 12; y += 16) {
        const x =
          baseX + shift + offset * Math.sin(y * 0.005 + phase) + Math.sin(y * freq + phase) * amp;
        if (y === -12) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      if (!fine && dark) {
        // 裂沟侧壁受光棱（暖褐高光，宽度约 1/3）→ 深裂树皮立体起伏
        ctx.strokeStyle = `rgba(140, 126, 102, ${0.14 + rng() * 0.16})`;
        ctx.lineWidth = Math.max(1, width * 0.34);
        ctx.beginPath();
        for (let y = -12; y <= H + 12; y += 16) {
          const x =
            baseX +
            shift +
            width * 0.62 +
            offset * Math.sin(y * 0.005 + phase) +
            Math.sin(y * freq + phase) * amp;
          if (y === -12) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }
  }
  // 横向皮孔裂纹
  for (let i = 0; i < 220; i++) {
    const x = rng() * W;
    const y = rng() * H;
    const dx = (rng() - 0.5) * 26 * S;
    const dy = (rng() - 0.5) * 10 * S;
    const stroke = `rgba(30, 26, 20, ${0.24 + rng() * 0.32})`;
    const lw = (0.8 + rng() * 1.4) * S * 0.8;
    const offsets = x > 32 && x < W - 32 ? [0] : [-W, 0, W];
    for (const offset of offsets) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(x + offset, y);
      ctx.lineTo(x + offset + dx, y + dy);
      ctx.stroke();
    }
  }
  // 斑驳噪点 / 纵向苔斑短条
  for (let i = 0; i < 520; i++) {
    const x = rng() * W;
    const y = rng() * H;
    ctx.fillStyle =
      rng() > 0.5
        ? `rgba(146, 134, 108, ${0.1 + rng() * 0.14})`
        : `rgba(30, 26, 20, ${0.1 + rng() * 0.18})`;
    ctx.fillRect(x, y, (1 + rng() * 2) * S * 0.7, (2 + rng() * 5) * S * 0.7);
  }
  ctx.restore();

  return makeCanvasTexture(canvas, {
    flipY: true,
    wrapS: THREE.RepeatWrapping,
    wrapT: THREE.RepeatWrapping,
    anisotropy: 8,
  });
}

/**
 * Wave 11：程序化生成 **渐尖下垂柳枝穗（pendulous willow frond spray）** 贴图（1024×1024 RGBA）：
 * 不再使用填满整幅画布的竖条"帘片"矩形纹理，而是从顶部中央短枝分叉出 50 余条多方位侧枝：
 * 每条侧枝先向外弯拱（shoulder），再自然下垂并沿正弦微摆，长度错落（0.5–0.98 画高），
 * 沿枝交错着生细长披针形柳叶（叶长 / 叶宽向末梢递减、末梢稀疏成细尖），整体轮廓呈
 * 「顶部收束 → 上中部蓬松 → 底部渐尖」的泪滴形有机轮廓，任何一边都不触碰纹理边界。
 * 亮度封顶 108（零 pureWhite），输出经深叶 RGB 边缘扩张的 DataTexture（无浅色 halo）。
 */
export function createWillowCurtainTexture(): THREE.Texture | null {
  const created = createCanvas2D(1024, 1024);
  if (!created) return null;
  const { canvas, ctx } = created;
  const SIZE = 1024;
  const CX = SIZE * 0.5;
  const rng = mulberry32(0x5711);
  ctx.clearRect(0, 0, SIZE, SIZE);

  const drawLanceLeaf = (
    x: number,
    y: number,
    ang: number,
    len: number,
    wid: number,
    color: string,
    veinAlpha: number,
  ): void => {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(ang);
    ctx.globalAlpha = 1;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.bezierCurveTo(wid, len * 0.24, wid * 0.82, len * 0.72, 0, len);
    ctx.bezierCurveTo(-wid * 0.82, len * 0.72, -wid, len * 0.24, 0, 0);
    ctx.closePath();
    ctx.fill();
    if (len > 30) {
      // 中脉：暗橄榄细线（高分辨率下柳叶中脉更锐利，不产生浅色高光点）
      ctx.strokeStyle = `rgba(92, 120, 62, ${veinAlpha})`;
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.moveTo(0, len * 0.1);
      ctx.lineTo(0, len * 0.84);
      ctx.stroke();
    }
    ctx.restore();
  };

  /**
   * 单条下垂柳枝：自 (x0, yStart) 起，向 splay 方向拱肩外弯 → 下垂至 endY；
   * 沿枝着生交错披针形叶，越靠末梢越短、越稀，末端以细尖收束。
   */
  const drawFrond = (
    x0: number,
    yStart: number,
    lenFrac: number,
    splay: number,
    palette: string[],
    shade: number,
    stemWidth: number,
    leafScale: number,
  ): void => {
    const endY = Math.min(SIZE - 10, yStart + lenFrac * (SIZE - yStart - 10));
    const span = Math.max(1, endY - yStart);
    const freq = 0.006 + rng() * 0.008;
    const amp = (5 + rng() * 9) * (0.7 + leafScale * 0.4);
    const phase = rng() * Math.PI * 2;
    const xAt = (y: number): number => {
      const t = clamp((y - yStart) / span, 0, 1);
      // 拱肩外弯：前 45% 快速外展（shoulder），随后近垂直下垂并略收
      const shoulder = Math.sin(Math.min(1, t * 2.1) * Math.PI * 0.5);
      return (
        x0 +
        splay * (0.46 * shoulder + 0.54 * t * t) +
        Math.sin(y * freq + phase) * amp * (0.22 + 0.78 * t)
      );
    };

    // 主枝细茎（橄榄褐）
    ctx.strokeStyle = `rgba(66, 84, 42, ${0.72 + shade * 0.22})`;
    ctx.lineWidth = stemWidth;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (let y = yStart; y <= endY; y += 14) {
      const x = xAt(y);
      if (y === yStart) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // 交错披针形柳叶：顶部 / 中段浓密，末梢稀疏渐尖
    let side = rng() < 0.5 ? 1 : -1;
    const step = 11 + rng() * 4;
    for (let y = yStart + 10; y <= endY - 3; y += step) {
      const t = clamp((y - yStart) / span, 0, 1);
      const dense = 1 - Math.pow(t, 1.75) * 0.62;
      const leavesHere = rng() < 0.46 ? 2 : 1;
      for (let k = 0; k < leavesHere; k++) {
        if (rng() > dense) {
          side = -side;
          continue;
        }
        const leafLen = (34 + rng() * 24) * leafScale * (1.06 - 0.5 * t);
        const leafW = (7.2 + rng() * 4.4) * leafScale * (1.0 - 0.34 * t);
        const ang = side * (0.3 + rng() * 0.56) + (rng() - 0.5) * 0.24;
        const x = xAt(y) + (rng() - 0.5) * 3;
        const reach = Math.abs(Math.sin(ang)) * leafLen + leafW + 2;
        if (x - reach < 6 || x + reach > SIZE - 6) {
          side = -side;
          continue;
        }
        const color = palette[Math.floor(rng() * palette.length)]!;
        drawLanceLeaf(x, y, ang, leafLen, leafW, color, 0.2 * shade);
        side = -side;
      }
    }
    // 末梢：顺枝向下的细尖尾叶（taper cleanly to fine tips）
    const tipLen = (18 + rng() * 12) * leafScale * 0.7;
    const tipX = xAt(endY);
    if (tipX > 24 && tipX < SIZE - 24 && endY + tipLen < SIZE - 4) {
      drawLanceLeaf(tipX, endY - 2, (rng() - 0.5) * 0.22, tipLen, tipLen * 0.15, palette[0]!, 0);
    }
  };

  const backPalette = ['#17300f', '#1c3913', '#214217', '#264b1a', '#1a3511'];
  const midPalette = ['#264a19', '#2c531d', '#335c21', '#396426', '#2f5821'];
  const frontPalette = [
    '#43742b',
    '#4a7c2f',
    '#527f33',
    '#587e35',
    '#4c7830',
    '#5a8238',
    '#4e7a3a',
  ];

  // 顶部短枝 / 分叉枢纽（柳枝从主干拱肩处分出）
  drawFrond(CX, 0, 0.1, -10, backPalette, 0.8, 5.4, 0.7);
  drawFrond(CX, 0, 0.1, 12, midPalette, 0.9, 4.8, 0.7);

  // 后层：深色长垂枝（冠体纵深，最长可达画高 98%）
  const backCount = 18;
  for (let s = 0; s < backCount; s++) {
    const u = (s / (backCount - 1)) * 2 - 1; // -1..1
    const splay = u * (105 + rng() * 135) + (rng() - 0.5) * 44;
    drawFrond(
      CX + (rng() - 0.5) * 42,
      rng() * 46,
      0.64 + rng() * 0.34,
      splay,
      backPalette,
      0.78,
      5.4,
      1.04,
    );
  }
  // 中层：错落长度的中绿垂枝
  const midCount = 20;
  for (let s = 0; s < midCount; s++) {
    const u = ((s + 0.5) / midCount) * 2 - 1;
    const splay = u * (125 + rng() * 170) + (rng() - 0.5) * 50;
    drawFrond(
      CX + (rng() - 0.5) * 48,
      8 + rng() * 72,
      0.54 + rng() * 0.4,
      splay,
      midPalette,
      0.92,
      4.4,
      0.97,
    );
  }
  // 前层：受光橄榄 / 苔绿短枝（长度更短、更稀疏 → 顶部丰盈、末梢渐尖）
  const frontCount = 18;
  for (let s = 0; s < frontCount; s++) {
    const u = ((s + 0.25) / frontCount) * 2 - 1;
    const splay = u * (80 + rng() * 230) + (rng() - 0.5) * 36;
    drawFrond(
      CX + (rng() - 0.5) * 56,
      16 + rng() * 96,
      0.48 + rng() * 0.38,
      splay,
      frontPalette,
      1.0,
      3.4,
      0.88,
    );
  }
  ctx.globalAlpha = 1;
  // 亮度封顶 108 + 深叶 RGB 边缘扩张 DataTexture（透明背景不再是矩形帘片，无浅色 halo）
  capLeafAtlasLuma(ctx, SIZE, 108);
  return makeFoliageAtlasTexture(canvas, { anisotropy: 4, dilationPasses: 8 });
}

/** 绘制白杨近三角形的微小卵形叶轮廓 */
function tracePoplarLeafPath(
  ctx: CanvasRenderingContext2D,
  radius: number,
  phase: number,
): void {
  // Wave 11：26 → 44 段采样 + 细锯齿叶缘（高分辨率图集下三角状卵形叶轮廓更锐利）
  const steps = 44;
  const maxTheta = 1.6;
  ctx.beginPath();
  for (let i = 0; i <= steps; i++) {
    const theta = -maxTheta + (2 * maxTheta * i) / steps;
    const r =
      0.56 +
      0.44 * Math.cos(theta * 0.62) +
      0.055 * Math.sin(theta * 9.1 + phase) +
      0.018 * Math.sin(theta * 23.0 + phase * 2.3);
    const x = Math.sin(theta) * r * radius * 0.88;
    const y = Math.cos(theta) * r * radius;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.lineTo(0, -0.34 * radius);
  ctx.closePath();
}

/**
 * 白杨图集（Wave 11：1024×2048，2× 高分辨率）：上半幅为透明底白杨叶簇（叶卡 UV v∈[0,0.5]），
 * 下半幅为不透明浅灰白杨树皮（树干 UV v∈[0.5,1]）。单贴图单材质 → 1 Draw Call。
 * 叶簇压暗提饱和（避免远景夕阳下泛成浅黄白斑）+ 亮度封顶 112 + 深叶 RGB 边缘扩张 DataTexture。
 */
function createPoplarAtlasTexture(): THREE.Texture | null {
  const created = createCanvas2D(1024, 2048);
  if (!created) return null;
  const { canvas, ctx } = created;
  const W = 1024;
  const H = 2048;
  const S = 2;
  const HALF = 1024;
  const rng = mulberry32(0x9013);
  ctx.clearRect(0, 0, W, H);

  // --- 上半幅：白杨叶簇（透明底）---
  const leafHubX = W * 0.5;
  const leafHubY = 420 * S;
  ctx.save();
  ctx.lineCap = 'round';
  const twigCount = 8;
  for (let t = 0; t < twigCount; t++) {
    const ang = -1.15 + (t / (twigCount - 1)) * 2.3 + (rng() - 0.5) * 0.22;
    const len = (165 + rng() * 60) * S;
    ctx.strokeStyle = `rgba(66, 60, 40, ${0.76 + rng() * 0.14})`;
    ctx.lineWidth = (2.8 + rng() * 1.4) * S;
    ctx.beginPath();
    ctx.moveTo(leafHubX, leafHubY);
    ctx.lineTo(leafHubX + Math.sin(ang) * len, leafHubY - Math.cos(ang) * len);
    ctx.stroke();
  }
  ctx.restore();

  interface LeafLayer {
    count: number;
    rMin: number;
    rMax: number;
    sizeMin: number;
    sizeMax: number;
    palette: string[];
    biasX: number;
    biasY: number;
  }
  const layers: LeafLayer[] = [
    {
      count: 54,
      rMin: 0,
      rMax: 190 * S,
      sizeMin: 26 * S,
      sizeMax: 36 * S,
      palette: ['#24491c', '#2a521f', '#2f5b23', '#346326'],
      biasX: 0,
      biasY: 0,
    },
    {
      count: 60,
      rMin: 16 * S,
      rMax: 205 * S,
      sizeMin: 23 * S,
      sizeMax: 34 * S,
      palette: ['#386526', '#3e6e2a', '#44772e', '#4a7e32', '#508635'],
      biasX: 10 * S,
      biasY: -8 * S,
    },
    {
      // 受光叶：橄榄 / 苔绿 / 祖母绿多色相（压掉旧版 #aad460 的浅黄白亮斑，亮度封顶 112）
      count: 48,
      rMin: 40 * S,
      rMax: 205 * S,
      sizeMin: 20 * S,
      sizeMax: 30 * S,
      palette: ['#4c7a31', '#538338', '#5a8c3d', '#619442', '#4e7d36', '#5d8a40'],
      biasX: 22 * S,
      biasY: -24 * S,
    },
  ];
  for (const layer of layers) {
    for (let i = 0; i < layer.count; i++) {
      const theta = rng() * Math.PI * 2;
      const rr = layer.rMin + Math.pow(rng(), 0.85) * (layer.rMax - layer.rMin);
      const x = W * 0.5 + layer.biasX + Math.cos(theta) * rr;
      const y = 248 * S + layer.biasY + Math.sin(theta) * rr * 0.9;
      const radius = layer.sizeMin + rng() * (layer.sizeMax - layer.sizeMin);
      if (x < radius * 0.8 || x > W - radius * 0.8) continue;
      if (y < radius * 0.8 || y > HALF - radius * 0.8) continue;
      const rot = theta + Math.PI * 0.5 + (rng() - 0.5) * 1.5;
      const color = layer.palette[Math.floor(rng() * layer.palette.length)]!;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(rot);
      ctx.globalAlpha = 1;
      tracePoplarLeafPath(ctx, radius, rng() * Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = 'rgba(20, 34, 16, 0.34)';
      ctx.lineWidth = 1.1 * S;
      ctx.stroke();
      // 中脉 + 两条侧脉（暗橄榄高光，高分辨率下叶脉清晰）
      ctx.strokeStyle = 'rgba(150, 178, 110, 0.22)';
      ctx.lineWidth = Math.max(0.8, radius * 0.045);
      ctx.beginPath();
      ctx.moveTo(0, -radius * 0.12);
      ctx.lineTo(0, radius * 0.82);
      ctx.stroke();
      ctx.lineWidth = Math.max(0.6, radius * 0.022);
      for (const f of [0.24, 0.48]) {
        ctx.beginPath();
        ctx.moveTo(0, radius * f);
        ctx.lineTo(radius * 0.3, radius * (f + 0.16));
        ctx.moveTo(0, radius * f);
        ctx.lineTo(-radius * 0.3, radius * (f + 0.16));
        ctx.stroke();
      }
      ctx.restore();
    }
  }
  ctx.globalAlpha = 1;

  // --- 下半幅：浅灰白杨树皮（完全不透明，1024×1024）---
  const barkTop = HALF;
  const grad = ctx.createLinearGradient(0, barkTop, 0, H);
  grad.addColorStop(0, '#c3c7b5');
  grad.addColorStop(0.5, '#b8bda9');
  grad.addColorStop(1, '#c6c8b7');
  ctx.fillStyle = grad;
  // 裁剪到下半幅：树皮斑块椭圆不得向上越界染到叶簇半幅（会在叶卡底缘留下浅色/褐色小块）
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, barkTop, W, HALF);
  ctx.clip();
  ctx.fillRect(0, barkTop, W, HALF);

  const barkPalette = ['#d6d7c5', '#a9ae9a', '#949a87', '#babda9', '#878d7a', '#cfcdb9'];
  for (let i = 0; i < 170; i++) {
    const cx = rng() * W;
    const cy = barkTop + rng() * HALF;
    const rx = (14 + rng() * 34) * S;
    const ry = (24 + rng() * 52) * S;
    ctx.save();
    ctx.globalAlpha = 0.5 + rng() * 0.35;
    ctx.fillStyle = barkPalette[Math.floor(rng() * barkPalette.length)]!;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, (rng() - 0.5) * 0.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  // 白杨特征：横向皮孔线与菱形枝痕（2× 加密）
  ctx.save();
  for (let i = 0; i < 280; i++) {
    const x = rng() * W;
    const y = barkTop + rng() * HALF;
    const len = (6 + rng() * 26) * S;
    ctx.strokeStyle = `rgba(78, 84, 70, ${0.28 + rng() * 0.28})`;
    ctx.lineWidth = (1 + rng() * 1.6) * S;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + len, y + (rng() - 0.5) * 6);
    ctx.stroke();
  }
  for (let i = 0; i < 64; i++) {
    const x = rng() * W;
    const y = barkTop + 30 + rng() * (HALF - 60);
    const rx = (5 + rng() * 8) * S;
    const ry = (12 + rng() * 22) * S;
    ctx.fillStyle = `rgba(92, 98, 84, ${0.58 + rng() * 0.25})`;
    ctx.beginPath();
    ctx.moveTo(x, y - ry);
    ctx.quadraticCurveTo(x + rx, y, x, y + ry);
    ctx.quadraticCurveTo(x - rx, y, x, y - ry);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(58, 64, 54, 0.55)';
    ctx.lineWidth = 2.2;
    ctx.stroke();
  }
  for (let i = 0; i < 900; i++) {
    const x = rng() * W;
    const y = barkTop + rng() * HALF;
    ctx.fillStyle =
      rng() > 0.5
        ? `rgba(236, 236, 222, ${0.08 + rng() * 0.12})`
        : `rgba(74, 80, 66, ${0.06 + rng() * 0.14})`;
    ctx.fillRect(x, y, (1 + rng() * 2) * S * 0.7, (1 + rng() * 3) * S * 0.7);
  }
  ctx.restore();
  ctx.restore(); // 结束树皮下半幅裁剪

  // 叶簇半幅亮度封顶 112（下半幅树皮不处理）+ 深叶 RGB 边缘扩张 DataTexture
  capLeafAtlasLuma(ctx, W, 112, 0, HALF);
  return makeFoliageAtlasTexture(canvas, { anisotropy: 4, dilationPasses: 8 });
}

/** 绘制一片黄杨小椭圆叶（带中脉高光） */
function drawBoxwoodLeaf(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  len: number,
  wid: number,
  angle: number,
  color: string,
  alpha: number,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(0, -len * 0.5);
  ctx.bezierCurveTo(wid, -len * 0.16, wid, len * 0.2, 0, len * 0.5);
  ctx.bezierCurveTo(-wid, len * 0.2, -wid, -len * 0.16, 0, -len * 0.5);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(146, 174, 98, 0.24)';
  ctx.lineWidth = Math.max(0.7, len * 0.045);
  ctx.beginPath();
  ctx.moveTo(0, -len * 0.34);
  ctx.lineTo(0, len * 0.36);
  ctx.stroke();
  ctx.restore();
}

/** 黄杨绿篱不透明表面贴图（512×512 可平铺）：深绿底上密铺 ~1000 片小椭圆黄杨叶。 */
function createBoxwoodSurfaceTexture(): THREE.CanvasTexture | null {
  const created = createCanvas2D(512, 512);
  if (!created) return null;
  const { canvas, ctx } = created;
  const W = 512;
  const rng = mulberry32(0xb0f0);
  ctx.fillStyle = '#15270f';
  ctx.fillRect(0, 0, W, W);

  const darkPalette = ['#1b3416', '#213c1a', '#26451d', '#1e3818'];
  const midPalette = ['#2f5424', '#38602a', '#416a2f', '#365c28'];
  const lightPalette = ['#4b7634', '#57823a', '#648e40', '#719847', '#7ca34d'];

  const scatter = (
    count: number,
    palette: string[],
    lenMin: number,
    lenMax: number,
    alphaMin: number,
    alphaMax: number,
  ): void => {
    for (let i = 0; i < count; i++) {
      const x = rng() * W;
      const y = rng() * W;
      const len = lenMin + rng() * (lenMax - lenMin);
      const wid = len * (0.36 + rng() * 0.16);
      const ang = rng() * Math.PI * 2;
      const color = palette[Math.floor(rng() * palette.length)]!;
      const alpha = alphaMin + rng() * (alphaMax - alphaMin);
      for (const ox of [-W, 0, W]) {
        const px = x + ox;
        if (px < -24 || px > W + 24) continue;
        for (const oy of [-W, 0, W]) {
          const py = y + oy;
          if (py < -24 || py > W + 24) continue;
          drawBoxwoodLeaf(ctx, px, py, len, wid, ang, color, alpha);
        }
      }
    }
  };

  scatter(380, darkPalette, 16, 24, 0.86, 0.98);
  scatter(440, midPalette, 14, 22, 0.82, 0.96);
  scatter(300, lightPalette, 11, 18, 0.68, 0.92);
  ctx.globalAlpha = 1;

  return makeCanvasTexture(canvas, {
    flipY: true,
    wrapS: THREE.RepeatWrapping,
    wrapT: THREE.RepeatWrapping,
    anisotropy: 4,
  });
}

/** 黄杨叶簇透明贴图（512×512 RGBA）：沿短枝放射的密集小叶簇，用于绿篱表面/顶部的 alpha-tested 叶簇卡。 */
function createBoxwoodSprayTexture(): THREE.Texture | null {
  // Wave 11：512² → 1024² 高分辨率叶簇 + 亮度封顶 108 + 深叶 RGB 边缘扩张 DataTexture
  const created = createCanvas2D(1024, 1024);
  if (!created) return null;
  const { canvas, ctx } = created;
  const SIZE = 1024;
  const S = 2;
  const rng = mulberry32(0xb0f1);
  ctx.clearRect(0, 0, SIZE, SIZE);

  const darkPalette = ['#1b3117', '#213a19', '#27431d', '#182d14'];
  const midPalette = ['#2e5022', '#375a27', '#41662c', '#4a7031'];
  const lightPalette = ['#5c833f', '#689246', '#749d4c', '#7fab52'];

  // 短枝
  const hubX = SIZE * 0.5;
  const hubY = SIZE * 0.78;
  ctx.save();
  ctx.lineCap = 'round';
  const twigCount = 9;
  for (let t = 0; t < twigCount; t++) {
    const ang = -1.22 + (t / (twigCount - 1)) * 2.44 + (rng() - 0.5) * 0.16;
    const len = (150 + rng() * 70) * S;
    ctx.strokeStyle = `rgba(56, 52, 32, ${0.78 + rng() * 0.16})`;
    ctx.lineWidth = (2.4 + rng() * 1.2) * S;
    ctx.beginPath();
    ctx.moveTo(hubX, hubY);
    ctx.lineTo(hubX + Math.sin(ang) * len, hubY - Math.cos(ang) * len);
    ctx.stroke();
  }
  ctx.restore();

  interface SprayLayer {
    palette: string[];
    count: number;
    rMin: number;
    rMax: number;
    sizeMin: number;
    sizeMax: number;
    alpha: number;
  }
  const layers: SprayLayer[] = [
    {
      palette: darkPalette,
      count: 480,
      rMin: 0,
      rMax: 228 * S,
      sizeMin: 20 * S,
      sizeMax: 30 * S,
      alpha: 0.97,
    },
    {
      palette: midPalette,
      count: 510,
      rMin: 14 * S,
      rMax: 236 * S,
      sizeMin: 16 * S,
      sizeMax: 26 * S,
      alpha: 0.96,
    },
    {
      palette: lightPalette,
      count: 330,
      rMin: 46 * S,
      rMax: 230 * S,
      sizeMin: 13 * S,
      sizeMax: 21 * S,
      alpha: 0.95,
    },
  ];

  for (const layer of layers) {
    for (let i = 0; i < layer.count; i++) {
      const theta = rng() * Math.PI * 2;
      const rr = layer.rMin + Math.sqrt(rng()) * (layer.rMax - layer.rMin);
      const x = SIZE * 0.5 + Math.cos(theta) * rr;
      const y = SIZE * 0.5 + Math.sin(theta) * rr * 0.94;
      const len = layer.sizeMin + rng() * (layer.sizeMax - layer.sizeMin);
      const wid = len * (0.38 + rng() * 0.15);
      if (x < len * 0.5 + 8 || x > SIZE - len * 0.5 - 8) continue;
      if (y < len * 0.5 + 8 || y > SIZE - len * 0.5 - 8) continue;
      // 大概率沿径向朝外
      const leafAng = theta + Math.PI * 0.5 + (rng() - 0.5) * 2.1;
      const color = layer.palette[Math.floor(rng() * layer.palette.length)]!;
      drawBoxwoodLeaf(ctx, x, y, len, wid, leafAng, color, layer.alpha * (0.92 + rng() * 0.08));
    }
  }
  ctx.globalAlpha = 1;
  capLeafAtlasLuma(ctx, SIZE, 108);
  return makeFoliageAtlasTexture(canvas, { anisotropy: 4, dilationPasses: 8 });
}

// ---------------------------------------------------------------------------
// 顶点色几何拼装器（支持 UV、aFoliage 辅助属性与材质分组）
// ---------------------------------------------------------------------------

type ColorFn = (localPos: THREE.Vector3, normal: THREE.Vector3, index: number) => RGB;

/** 辅助顶点属性：x = 摆动权重，y = 相位，z = 逆光透射权重 */
type FoliageAux = [number, number, number];

const ZERO_AUX: FoliageAux = [0, 0, 0];

class GeoBuilder {
  readonly pos: number[] = [];
  readonly nor: number[] = [];
  readonly col: number[] = [];
  readonly uv: number[] = [];
  readonly aux: number[] = [];
  readonly idx: number[] = [];
  private readonly groups: Array<{ start: number; count: number; materialIndex: number }> = [];
  usesAux = false;

  get vertexCount(): number {
    return this.pos.length / 3;
  }

  get triangles(): number {
    return this.idx.length / 3;
  }

  vertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    color: RGB,
    u: number,
    v: number,
    aux: FoliageAux = ZERO_AUX,
  ): number {
    const index = this.vertexCount;
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.col.push(color[0], color[1], color[2]);
    this.uv.push(u, v);
    this.aux.push(aux[0], aux[1], aux[2]);
    if (aux[0] !== 0 || aux[1] !== 0 || aux[2] !== 0) this.usesAux = true;
    return index;
  }

  addGroup(start: number, count: number, materialIndex: number): void {
    if (count <= 0) return;
    this.groups.push({ start, count, materialIndex });
  }

  /** 合并任意带 position/normal/uv 的 BufferGeometry */
  add(
    geom: THREE.BufferGeometry,
    matrix: THREE.Matrix4 | null,
    color: RGB | ColorFn,
  ): void {
    const posAttr = geom.getAttribute('position') as THREE.BufferAttribute;
    const norAttr = geom.getAttribute('normal') as THREE.BufferAttribute | undefined;
    const uvAttr = geom.getAttribute('uv') as THREE.BufferAttribute | undefined;
    const base = this.vertexCount;
    const nm = new THREE.Matrix3();
    if (matrix) nm.getNormalMatrix(matrix);
    const lv = new THREE.Vector3();
    const v = new THREE.Vector3();
    const n = new THREE.Vector3();

    for (let i = 0; i < posAttr.count; i++) {
      lv.fromBufferAttribute(posAttr, i);
      v.copy(lv);
      if (matrix) v.applyMatrix4(matrix);
      if (norAttr) {
        n.fromBufferAttribute(norAttr, i);
        if (matrix) n.applyMatrix3(nm).normalize();
        else n.normalize();
      } else {
        n.set(0, 1, 0);
      }
      const c = typeof color === 'function' ? color(lv, n, i) : color;
      const u = uvAttr ? uvAttr.getX(i) : 0;
      const vv = uvAttr ? uvAttr.getY(i) : 0;
      this.vertex(v.x, v.y, v.z, n.x, n.y, n.z, c, u, vv);
    }

    const index = geom.getIndex();
    if (index) {
      for (let i = 0; i < index.count; i++) this.idx.push(base + index.getX(i));
    } else {
      for (let i = 0; i < posAttr.count; i++) this.idx.push(base + i);
    }
  }

  /**
   * 沿折线生成变径圆管（光滑法线，外向绕序），并附带圆柱 UV：
   * u = 环向（j / radial * uRepeat，含接缝复制列），v = 沿管长 [vStart, vEnd]。
   */
  addTube(
    points: THREE.Vector3[],
    radii: number[],
    radial: number,
    color: RGB | ((p: THREE.Vector3, n: THREE.Vector3) => RGB),
    uvOptions: { uRepeat?: number; vStart?: number; vEnd?: number } = {},
  ): void {
    const base = this.vertexCount;
    const ringCount = points.length;
    const cols = radial + 1; // 多一列接缝顶点，保证贴图不拉伸
    const uRepeat = uvOptions.uRepeat ?? 1;
    const vStart = uvOptions.vStart ?? 0;
    const vEnd = uvOptions.vEnd ?? 1;
    const up = new THREE.Vector3(0, 1, 0);
    const tangent = new THREE.Vector3();
    const ref = new THREE.Vector3();
    const side = new THREE.Vector3();
    const nrm = new THREE.Vector3();
    const dir = new THREE.Vector3();
    const p = new THREE.Vector3();

    for (let i = 0; i < ringCount; i++) {
      const prev = points[Math.max(0, i - 1)]!;
      const next = points[Math.min(ringCount - 1, i + 1)]!;
      tangent.subVectors(next, prev);
      if (tangent.lengthSq() < 1e-8) tangent.set(0, 1, 0);
      tangent.normalize();
      if (Math.abs(tangent.y) > 0.92) ref.set(1, 0, 0);
      else ref.copy(up);
      side.crossVectors(tangent, ref).normalize();
      nrm.crossVectors(side, tangent).normalize();

      const r = radii[Math.min(i, radii.length - 1)]!;
      const vCoord = vStart + ((vEnd - vStart) * i) / Math.max(1, ringCount - 1);
      for (let j = 0; j < cols; j++) {
        const a = (j / radial) * Math.PI * 2;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        dir.set(
          nrm.x * ca + side.x * sa,
          nrm.y * ca + side.y * sa,
          nrm.z * ca + side.z * sa,
        ).normalize();
        p.copy(points[i]!).addScaledVector(dir, r);
        const c = typeof color === 'function' ? color(p, dir) : color;
        const uCoord = (j / radial) * uRepeat;
        this.vertex(p.x, p.y, p.z, dir.x, dir.y, dir.z, c, uCoord, vCoord);
      }
    }

    for (let i = 0; i < ringCount - 1; i++) {
      for (let j = 0; j < radial; j++) {
        const a = base + i * cols + j;
        const b = a + 1;
        const c = base + (i + 1) * cols + j + 1;
        const d = base + (i + 1) * cols + j;
        this.idx.push(a, b, c, a, c, d);
      }
    }
  }

  /**
   * 添加一张叶簇卡（四边形，2 tris）：
   * 角点顺序 TL(0,0) → TR(1,0) → BR(1,1) → BL(0,1)，v=0 对应贴图顶部；
   * 可选 twist 让四角沿法线微错位，形成轻微有机扭曲；每角法线/颜色/AO 由回调决定。
   */
  addLeafCard(opts: {
    center: THREE.Vector3;
    right: THREE.Vector3;
    up: THREE.Vector3;
    width: number;
    height: number;
    normal?: THREE.Vector3;
    twist?: number;
    uvRect?: [number, number, number, number];
    corner: (
      u: number,
      v: number,
      world: THREE.Vector3,
    ) => { color: RGB; normal: THREE.Vector3; aux: FoliageAux };
  }): void {
    const uvRect = opts.uvRect ?? [0, 0, 1, 1];
    const twist = opts.twist ?? 0;
    const normal =
      opts.normal ??
      new THREE.Vector3().crossVectors(opts.right, opts.up).normalize();
    const corners: Array<[number, number, number, number]> = [
      [0, 0, -0.5, 0.5], // TL
      [1, 0, 0.5, 0.5], // TR
      [1, 1, 0.5, -0.5], // BR
      [0, 1, -0.5, -0.5], // BL
    ];
    const verts: number[] = [];
    const world = new THREE.Vector3();
    for (let i = 0; i < 4; i++) {
      const [cu, cv, lx, ly] = corners[i]!;
      world
        .copy(opts.center)
        .addScaledVector(opts.right, lx * opts.width)
        .addScaledVector(opts.up, ly * opts.height);
      if (twist !== 0) world.addScaledVector(normal, twist * lx * ly * 4);
      const out = opts.corner(cu, cv, world);
      const nrm = out.normal.clone();
      if (nrm.lengthSq() < 1e-8) nrm.copy(normal);
      nrm.normalize();
      const vi = this.vertex(
        world.x,
        world.y,
        world.z,
        nrm.x,
        nrm.y,
        nrm.z,
        out.color,
        uvRect[0] + (uvRect[2] - uvRect[0]) * cu,
        uvRect[1] + (uvRect[3] - uvRect[1]) * cv,
        out.aux,
      );
      verts.push(vi);
    }
    this.idx.push(verts[0]!, verts[1]!, verts[2]!, verts[0]!, verts[2]!, verts[3]!);
  }

  toGeometry(computeBounds = true): THREE.BufferGeometry {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geom.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geom.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geom.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    if (this.usesAux) {
      geom.setAttribute('aFoliage', new THREE.Float32BufferAttribute(this.aux, 3));
    }
    geom.setIndex(this.idx);
    for (const g of this.groups) geom.addGroup(g.start, g.count, g.materialIndex);
    if (computeBounds) geom.computeBoundingSphere();
    return geom;
  }
}

function geometryTriangles(geom: THREE.BufferGeometry): number {
  return (geom.getIndex()?.count ?? 0) / 3;
}

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

export interface TreePlacement {
  x: number;
  z: number;
  y?: number;
  /** 绕 Y 轴旋转（弧度） */
  rotation?: number;
  /** 统一缩放（默认 1） */
  scale?: number;
  /** 可选实例色（乘法叠加，用于轻微色相变化），默认白色 */
  tint?: number | string;
}

export interface TreeStats {
  count: number;
  triangles: number;
  drawCalls: number;
}

// ===========================================================================
// 叶簇材质（alpha-cutout + 微风摆动 + 逆光透射 + alpha-cutout 阴影深度材质）
// ===========================================================================

type FoliageMode = 'crown' | 'curtain' | 'hedge';

interface FoliageMaterialConfig {
  texture: THREE.Texture | null;
  breeze: boolean;
  mode: FoliageMode;
  /** 整树摆动幅度（米） */
  swayAmp: number;
  heightStart: number;
  heightSpan: number;
  /** 单叶微颤幅度（米） */
  flutterAmp: number;
  /** 逆光暖橄榄金透射强度 0..1 */
  translucency: number;
  roughness?: number;
  /** 叶片收到的环境光（IBL）缩放系数：压低天空 IBL 洗白，保留深绿叶色与逆光层次 */
  envScale?: number;
  /**
   * Wave 11：叶冠半球包裹补光强度（hemisphere wrap fill）。在 direct / IBL 光照之后叠加
   * `diffuseColor × 暖绿天空-地面反弹色 × folWrap`，其中 folWrap 对朝下 / 背光叶面更大
   * （上表面 0.6× → 下表面 1.0×），让建筑阴影中的内冠不再压成近黑（Shot 04 左上树冠）。
   */
  hemiFill?: number;
  /**
   * Wave 12：北方山东县城行道树树干涂白（`行道树涂白`）—— 在树根基座 y = 0 → 1.15 m 叠加
   * 石灰涂白层（#e4e2da–#eceae2，≤242 封顶），y = 1.15–1.19 m 叠加 4 cm 砖红 / 橘红防虫警示环
   * （#be3d29–#c84b2c）。仅用于城市行道树（国槐 / 毛白杨），按 **世界树干高度**（已消除实例缩放）
   * 在片元着色器内绘制，任意树干几何环数下边缘都保持水平锐利、不依赖树皮 UV 平铺；
   * 河岸垂柳（野生柳树）保持自然深褐树皮，不开启本项。
   */
  trunkLimewash?: boolean;
  /**
   * 是否开启 alphaToCoverage，默认 true。大叶片（法桐 / 绿篱）开启后边缘柔和；
   * 细密柳丝帘片在 mip 降采样后覆盖率偏低，开启会整片透出背景把柳帘洗成粉绿，故关闭。
   */
  alphaToCoverage?: boolean;
  cacheKey: string;
}

/**
 * 叶簇专用 IBL（环境贴图）补丁：
 * - Three r188 在 material.envMap === null 时用 scene.environmentIntensity 覆盖
 *   material.envMapIntensity（WebGLRenderer），material 上的 envMapIntensity 无效；
 * - DoubleSide 叶卡的背面法线会被翻转朝下/朝内，而晴空 PMREM 的下半球是明亮灰白地面，
 *   导致背光叶面被整片漂白成粉灰色（#a3afa0 灰绿）；
 * 因此这里把叶片的漫反射 / 高光 IBL 统一改为使用外向球面法线 vFoliageWorldNormal
 * （始终朝外/朝上，永不采样地面亮区），并在世界空间计算高光反射方向，最后按 envScale
 * 缩放整份 IBL 能量，避免午后天空与入夜环境光把叶冠洗成灰白。
 */
function patchFoliageEnvChunk(envScale: number): string {
  const k = envScale.toFixed(3);
  const chunk = THREE.ShaderChunk.envmap_physical_pars_fragment as string;
  return chunk
    .replace(
      'vec3 worldNormal = transformNormalByInverseViewMatrix( normal, viewMatrix );',
      'vec3 worldNormal = normalize( vFoliageWorldNormal );',
    )
    .replace(
      /vec3 reflectVec = reflect\( - viewDir, normal \);[\s\S]*?reflectVec = transformDirectionByInverseViewMatrix\( reflectVec, viewMatrix \);/,
      `vec3 foliageEnvNormal = normalize( vFoliageWorldNormal );
			vec3 foliageFragDir = normalize( vFoliageWorldPos - cameraPosition );
			vec3 reflectVec = reflect( foliageFragDir, foliageEnvNormal );
			reflectVec = normalize( mix( reflectVec, foliageEnvNormal, pow4( roughness ) ) );`,
    )
    .replaceAll(
      'return PI * envMapColor.rgb * envMapIntensity;',
      `return PI * envMapColor.rgb * envMapIntensity * ${k};`,
    )
    .replaceAll(
      'return envMapColor.rgb * envMapIntensity;',
      `return envMapColor.rgb * envMapIntensity * ${k};`,
    );
}

interface FoliageMaterialBundle {
  material: THREE.MeshStandardMaterial;
  uniform: BreezeUniform;
}

const FOLIAGE_VERTEX_DECL = /* glsl */ `
attribute vec3 aFoliage;
uniform float uBreezeTime;
varying vec3 vFoliageWorldPos;
varying vec3 vFoliageWorldNormal;
varying float vFoliageGlow;
`;

const FOLIAGE_WORLD_VERTEX = /* glsl */ `
{
  vec4 folWorldPosition = vec4( transformed, 1.0 );
  #ifdef USE_INSTANCING
    folWorldPosition = instanceMatrix * folWorldPosition;
  #endif
  folWorldPosition = modelMatrix * folWorldPosition;
  vFoliageWorldPos = folWorldPosition.xyz;
  vec3 folWorldNormal = objectNormal;
  #ifdef USE_INSTANCING
    folWorldNormal = mat3( instanceMatrix ) * folWorldNormal;
  #endif
  vFoliageWorldNormal = normalize( mat3( modelMatrix ) * folWorldNormal );
  vFoliageGlow = aFoliage.z;
}
`;

const FOLIAGE_FRAGMENT_DECL = /* glsl */ `
uniform vec3 uTreeSunDir;
varying vec3 vFoliageWorldPos;
varying vec3 vFoliageWorldNormal;
varying float vFoliageGlow;
`;

// ---------------------------------------------------------------------------
// Wave 12：山东县城行道树树干涂白（石灰涂白 1.15 m + 4 cm 砖红防虫警示环）
// ---------------------------------------------------------------------------
/**
 * 顶点侧：把对象局部坐标换算成「树干离根高度（米）」——用 instanceMatrix Y 轴长度（实例统一缩放
 * 0.86–1.24×）反归一化，保证 1.15 m / 1.19 m 边界在所有实例尺度下都是准确的世界高度；
 * 树干 y 坐标沿三角形线性插值，因此片元内阈值切割是精确水平直线，与树干环数无关（法桐 LOD1
 * 仅 3 环树干也能得到锐利边缘），不产生树皮 UV 拉伸或贴图平铺重复。
 */
const TRUNK_LIMEWASH_VERT_DECL = /* glsl */ `
varying vec3 vLimeLocalPos;
`;
const TRUNK_LIMEWASH_VERT_ASSIGN = /* glsl */ `
{
  vec3 yutaiLimePos = position;
  #ifdef USE_INSTANCING
    yutaiLimePos.y *= 1.0 / max( length( instanceMatrix[ 1 ].xyz ), 1e-4 );
  #endif
  vLimeLocalPos = yutaiLimePos;
}
`;
const TRUNK_LIMEWASH_FRAG_DECL = /* glsl */ `
varying vec3 vLimeLocalPos;
// 刷痕噪声（避开 xz 对称轴以降低方向性）：0..1 的粉刷明暗 + 竖向刷扫条痕
float yutaiLimeNoise( vec3 p ) {
  float ang = atan( p.z, p.x );
  float brush = 0.5 + 0.5 * sin( p.x * 31.0 + p.z * 27.0 + sin( p.y * 9.0 + ang * 3.0 ) * 1.7 );
  float streak = 0.5 + 0.5 * sin( ang * 23.0 + sin( p.y * 6.0 ) * 1.3 + brush * 1.1 );
  return clamp( brush * 0.62 + streak * 0.38, 0.0, 1.0 );
}
// 涂白覆盖（0 → 1.15 m；顶部 3 mm 抗锯齿 + 手工粉刷 ±4 mm 波动；根部 -0.6 m 以下不涂）
float yutaiLimeWash( vec3 p ) {
  float ang = atan( p.z, p.x );
  float wob = sin( ang * 7.0 + 0.8 ) * 0.0035 + ( yutaiLimeNoise( p ) - 0.5 ) * 0.004;
  float y = p.y + wob;
  return ( 1.0 - smoothstep( 1.15, 1.153, y ) ) * smoothstep( -0.6, -0.2, y );
}
// 砖红 / 橘红防虫警示环（1.15 m → 1.19 m，4 cm 厚；与涂白顶缘共用同一手工波动）
float yutaiLimeBand( vec3 p ) {
  float ang = atan( p.z, p.x );
  float wob = sin( ang * 7.0 + 0.8 ) * 0.0035 + ( yutaiLimeNoise( p ) - 0.5 ) * 0.004;
  float y = p.y + wob;
  return smoothstep( 1.147, 1.15, y ) * ( 1.0 - smoothstep( 1.19, 1.193, y ) );
}
`;
/** 在 `#include <color_fragment>` 之后（光照前）改写 diffuseColor：粉刷石灰层 + 砖红环 */
const TRUNK_LIMEWASH_COLOR = /* glsl */ `
if ( vLimeLocalPos.y < 1.25 && vLimeLocalPos.y > -0.8 ) {
  float limeW = yutaiLimeWash( vLimeLocalPos );
  float limeB = yutaiLimeBand( vLimeLocalPos );
  if ( limeW + limeB > 0.0005 ) {
    float limeBrush = yutaiLimeNoise( vLimeLocalPos );
    // 底层树皮贴图 × 顶点色亮度 → 涂白层下隐约透出树皮斑驳与纵向裂沟纹理（约 14–18%）
    float barkLum = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
    float relief = smoothstep( 0.006, 0.15, barkLum );
    // 石灰涂白：暖白 #e4e2da（线性 0.776/0.761/0.701）↔ 亮米白 #eceae2（0.839/0.823/0.761）
    vec3 limeCol = mix( vec3( 0.7758, 0.7605, 0.7011 ), vec3( 0.8388, 0.8228, 0.7605 ), limeBrush );
    // 近地面略脏（潮气 / 泥土溅污），上部粉刷略暖亮
    limeCol *= mix( 0.84, 1.0, smoothstep( 0.0, 0.38, vLimeLocalPos.y ) );
    limeCol *= mix( 0.86, 1.02, relief );
    limeCol *= mix( vec3( 1.0 ), vec3( 1.012, 1.006, 0.988 ), smoothstep( 0.72, 1.15, vLimeLocalPos.y ) );
    // 砖红 (#be3d29) ↔ 橘红 (#c84b2c) 防虫警示环
    vec3 bandCol = mix( vec3( 0.5149, 0.0467, 0.0222 ), vec3( 0.5776, 0.0704, 0.0252 ), limeBrush );
    bandCol *= mix( 0.84, 1.04, relief );
    diffuseColor.rgb = mix( diffuseColor.rgb, limeCol, limeW );
    diffuseColor.rgb = mix( diffuseColor.rgb, bandCol, limeB );
  }
}
`;
/** 最终输出（色调映射 / sRGB / 雾 / 抖动之后）对涂白与警示环区域做 ≤242 封顶，零纯白过曝 */
const TRUNK_LIMEWASH_CLAMP = /* glsl */ `
if ( vLimeLocalPos.y < 1.25 && vLimeLocalPos.y > -0.8 ) {
  float limeMaskFinal = max( yutaiLimeWash( vLimeLocalPos ), yutaiLimeBand( vLimeLocalPos ) );
  gl_FragColor.rgb = mix( gl_FragColor.rgb, min( gl_FragColor.rgb, vec3( 0.949 ) ), limeMaskFinal );
}
`;

/**
 * 为独立树皮材质（法桐 `barkMaterial`，MeshStandardMaterial + map + vertexColors）注入树干涂白：
 * 与 `applyDirectionalHeightFog` 的 onBeforeCompile 链式补丁兼容。
 */
function applyTrunkLimewashToBarkMaterial(material: THREE.MeshStandardMaterial): void {
  const previousOnBeforeCompile = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    if (typeof previousOnBeforeCompile === 'function') {
      previousOnBeforeCompile.call(material, shader, renderer);
    }
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${TRUNK_LIMEWASH_VERT_DECL}`)
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>\n${TRUNK_LIMEWASH_VERT_ASSIGN}`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${TRUNK_LIMEWASH_FRAG_DECL}`)
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>\n${TRUNK_LIMEWASH_COLOR}`,
      )
      .replace(
        '#include <dithering_fragment>',
        `#include <dithering_fragment>\n${TRUNK_LIMEWASH_CLAMP}`,
      );
  };
  const previousKey = material.customProgramCacheKey
    ? material.customProgramCacheKey.call(material)
    : '';
  material.customProgramCacheKey = () => `${previousKey}|yutai-trunk-limewash-v1`;
}

/**
 * 创建写实叶簇材质：
 * - MeshStandardMaterial + map（RGBA 透明叶片贴图）+ vertexColors + DoubleSide
 * - alphaTest 0.42、alphaToCoverage、depthWrite，轮廓锐利无排序问题
 * - onBeforeCompile 注入：微风整树摆动 + 叶片微颤、逆光暖橄榄金次表面透射
 *   （跟随时段太阳方向与高度角）、IBL 与直射光照统一使用外向叶冠法线（双面一致）
 * - 与 `applyDirectionalHeightFog` 的 onBeforeCompile 链式补丁完全兼容
 */
function createFoliageMaterial(config: FoliageMaterialConfig): FoliageMaterialBundle {
  const uniform: BreezeUniform = config.breeze ? registerBreezeUniform() : { value: 0 };
  const material = new THREE.MeshStandardMaterial({
    map: config.texture,
    vertexColors: true,
    side: THREE.DoubleSide,
    transparent: false,
    alphaTest: 0.42,
    roughness: config.roughness ?? 0.88,
    metalness: 0,
    depthWrite: true,
  });
  material.alphaToCoverage = config.alphaToCoverage !== false;

  const sway = config.swayAmp.toFixed(4);
  const flutter = config.flutterAmp.toFixed(4);
  const h0 = config.heightStart.toFixed(2);
  const hSpan = config.heightSpan.toFixed(2);
  const translucency = config.translucency.toFixed(3);
  const hemiFill = (config.hemiFill ?? 0).toFixed(3);

  let motionBlock = '#include <begin_vertex>';
  if (config.breeze) {
    if (config.mode === 'crown') {
      motionBlock = /* glsl */ `#include <begin_vertex>
{
  vec3 folOrigin = vec3( 0.0 );
  #ifdef USE_INSTANCING
    folOrigin = instanceMatrix[ 3 ].xyz;
  #endif
  float folHeightWeight = clamp( ( transformed.y - ${h0} ) / ${hSpan}, 0.0, 1.0 );
  folHeightWeight *= folHeightWeight;
  float folTreePhase = folOrigin.x * 0.21 + folOrigin.z * 0.17;
  transformed.x += sin( uBreezeTime * 1.15 + folTreePhase ) * folHeightWeight * ${sway};
  transformed.z += cos( uBreezeTime * 0.97 + folTreePhase * 1.3 ) * folHeightWeight * ${(config.swayAmp * 0.7).toFixed(4)};
  float folPhase = aFoliage.y * 6.2831853 + folTreePhase * 1.7;
  float folFlutter = uBreezeTime * 3.1 + folPhase + transformed.y * 1.9 + transformed.x * 1.1 + transformed.z * 0.7;
  transformed.x += sin( folFlutter ) * aFoliage.x * ${flutter};
  transformed.y += cos( folFlutter * 1.31 ) * aFoliage.x * ${(config.flutterAmp * 0.55).toFixed(4)};
  transformed.z += sin( folFlutter * 1.73 ) * aFoliage.x * ${(config.flutterAmp * 0.8).toFixed(4)};
}`;
    } else if (config.mode === 'curtain') {
      motionBlock = /* glsl */ `#include <begin_vertex>
{
  vec3 folOrigin = vec3( 0.0 );
  #ifdef USE_INSTANCING
    folOrigin = instanceMatrix[ 3 ].xyz;
  #endif
  float folSway = aFoliage.x * aFoliage.x;
  float folPhase = folOrigin.x * 0.37 + folOrigin.z * 0.29 + aFoliage.y * 2.4;
  float folT = uBreezeTime * 1.25 + folPhase;
  float folAmp = ${sway} * folSway;
  transformed.x += folAmp * ( sin( folT ) + 0.35 * sin( folT * 2.3 + aFoliage.y * 3.1 ) );
  transformed.z += folAmp * 0.7 * cos( folT * 0.88 + aFoliage.y * 1.1 + 0.4 );
  transformed.y += folAmp * 0.08 * sin( folT * 1.6 + aFoliage.y * 2.0 );
  float folFlutter = uBreezeTime * 3.3 + folPhase * 1.9 + transformed.y * 1.2;
  transformed.x += sin( folFlutter ) * aFoliage.x * ${flutter};
  transformed.z += cos( folFlutter * 1.4 ) * aFoliage.x * ${flutter};
}`;
    } else {
      motionBlock = /* glsl */ `#include <begin_vertex>
{
  float folHedgePhase = aFoliage.y * 6.2831853 + transformed.x * 1.7 + transformed.z * 1.3;
  float folFlutter = uBreezeTime * 2.4 + folHedgePhase + transformed.y * 2.3;
  transformed.x += sin( folFlutter ) * aFoliage.x * ${flutter};
  transformed.y += cos( folFlutter * 1.2 ) * aFoliage.x * ${(config.flutterAmp * 0.6).toFixed(4)};
  transformed.z += sin( folFlutter * 1.5 ) * aFoliage.x * ${(config.flutterAmp * 0.8).toFixed(4)};
}`;
    }
  }

  const envScale = config.envScale ?? 0.55;
  const foliageEnvChunk = patchFoliageEnvChunk(envScale);

  const trunkLimewash = config.trunkLimewash === true;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uBreezeTime = uniform;
    shader.uniforms.uTreeSunDir = treeSunUniform;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>\n${FOLIAGE_VERTEX_DECL}${trunkLimewash ? `\n${TRUNK_LIMEWASH_VERT_DECL}` : ''}`,
      )
      .replace(
        '#include <begin_vertex>',
        `${motionBlock}\n${FOLIAGE_WORLD_VERTEX}${trunkLimewash ? `\n${TRUNK_LIMEWASH_VERT_ASSIGN}` : ''}`,
      );
    let fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>\n${FOLIAGE_FRAGMENT_DECL}${trunkLimewash ? `\n${TRUNK_LIMEWASH_FRAG_DECL}` : ''}`,
      )
      .replace('#include <envmap_physical_pars_fragment>', foliageEnvChunk)
      // 叶卡 DoubleSide：直射光照同样统一使用外向叶冠法线（世界空间 → 视图空间），
      // 与 IBL 补丁保持一致。否则背面法线会被 gl_FrontFacing 翻转成朝内/朝下，
      // 同一叶簇的交叉卡正反两面明暗分裂、一半发黑。
      .replace(
        '#include <normal_fragment_begin>',
        `#include <normal_fragment_begin>
{
  normal = normalize( ( viewMatrix * vec4( normalize( vFoliageWorldNormal ), 0.0 ) ).xyz );
}`,
      )
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
{
  vec3 folViewDir = normalize( vFoliageWorldPos - cameraPosition );
  vec3 folSunDir = normalize( uTreeSunDir );
  vec3 folNormal = normalize( vFoliageWorldNormal );
  float folBack = saturate( -dot( folNormal, folSunDir ) );
  float folViewSun = saturate( dot( folViewDir, folSunDir ) );
  float folScatter = ( 0.22 + 0.78 * folBack ) * ( 0.18 + 0.82 * folViewSun * folViewSun );
  // 逆光透射随太阳高度角衰减：午后（22°）满强度，黄金时刻（9°）约 0.69×，黄昏（2.5°）约 0.09×，
  // 避免入夜后叶冠仍被固定暖金光晕洗亮
  float folDaylight = smoothstep( 0.02, 0.24, folSunDir.y );
  gl_FragColor.rgb += vec3( 0.16, 0.2, 0.045 ) * ( folScatter * vFoliageGlow * ${translucency} * ( 0.06 + 0.94 * folDaylight ) );
  // Wave 11：叶冠半球包裹补光（sky + ground-bounce hemisphere wrap）——
  //  - 对朝下 / 背光叶面给出更大权重（folWrap 上表面 0.6× → 下表面 1.0×）；
  //  - 依据灯光阶段已含阴影衰减的 reflectedLight.directDiffuse 占比判断叶面是否处于投射阴影中
  //    （folSunShare ≈ 1 直射受光，≈ 0 建筑 / 树冠阴影），阴影中补光权重提升至 1.0×、直射受光叶面
  //    压到 0.34× → Shot 04 建筑阴影中的内冠被提亮到可读深绿，而不把日光下的树冠一起洗亮；
  //  - 随日照高度衰减，夜间不泛亮
  float folDirectLum = dot( reflectedLight.directDiffuse, vec3( 0.299, 0.587, 0.114 ) );
  float folIndirectLum = dot( reflectedLight.indirectDiffuse, vec3( 0.299, 0.587, 0.114 ) );
  float folSunShare = clamp( folDirectLum / max( folDirectLum + folIndirectLum * 0.6, 1e-5 ), 0.0, 1.0 );
  float folShadeLift = mix( 1.0, 0.16, folSunShare );
  float folWrap = mix( 1.0, 0.6, clamp( folNormal.y * 0.5 + 0.5, 0.0, 1.0 ) );
  gl_FragColor.rgb += diffuseColor.rgb * vec3( 0.52, 0.67, 0.46 ) * ( folWrap * folShadeLift * ${hemiFill} * ( 0.72 + 0.28 * folDaylight ) );
  // 入夜后环境 IBL 仍会把叶冠顶卡（外向法线朝上）照成亮灰绿，成为黄昏画面最亮元素；
  // 随太阳高度整体压暗：午后 1.0×、黄金时刻 ≈0.90×、黄昏 ≈0.69×，让叶冠融入暮色
  gl_FragColor.rgb *= 0.68 + 0.32 * folDaylight;
}`,
      );
    if (trunkLimewash) {
      fragmentShader = fragmentShader
        .replace('#include <color_fragment>', `#include <color_fragment>\n${TRUNK_LIMEWASH_COLOR}`)
        .replace('#include <dithering_fragment>', `#include <dithering_fragment>\n${TRUNK_LIMEWASH_CLAMP}`);
    }
    shader.fragmentShader = fragmentShader;
  };
  material.customProgramCacheKey = () => `${config.cacheKey}${trunkLimewash ? '-lime' : ''}`;

  return { material, uniform };
}

/** alpha-cutout 深度材质：让 2048×2048 阴影贴图投下真实斑驳叶影而非方形卡片影。 */
function createFoliageDepthMaterial(texture: THREE.Texture | null): THREE.MeshDepthMaterial {
  const depth = new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
    map: texture,
    alphaTest: 0.42,
  });
  depth.side = THREE.DoubleSide;
  return depth;
}

/** 斜向叶卡正交基（normal 决定卡面朝向，roll 为绕法线滚转） */
function cardBasis(
  normal: THREE.Vector3,
  upHint: THREE.Vector3,
  roll: number,
): { right: THREE.Vector3; up: THREE.Vector3; normal: THREE.Vector3 } {
  const n = normal.clone().normalize();
  let right = new THREE.Vector3().crossVectors(upHint, n);
  if (right.lengthSq() < 1e-4) right.set(1, 0, 0).cross(n);
  if (right.lengthSq() < 1e-4) right.set(0, 0, 1);
  right.normalize();
  let up = new THREE.Vector3().crossVectors(n, right).normalize();
  if (roll !== 0) {
    const cr = Math.cos(roll);
    const sr = Math.sin(roll);
    const r2 = right.clone().multiplyScalar(cr).addScaledVector(up, sr);
    const u2 = up.clone().multiplyScalar(cr).addScaledVector(right, -sr);
    right = r2.normalize();
    up = u2.normalize();
  }
  return { right, up, normal: n };
}

function rotateAroundY(v: THREE.Vector3, angle: number): THREE.Vector3 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return new THREE.Vector3(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}

// ===========================================================================
// 1. 法桐（Platanus）
// ===========================================================================

/**
 * 法桐变体几何（Variant B / C / D）：与 Variant A 共享材质 / 贴图 / 三角形预算。
 * 仅 LOD0（< 90 m 近景，分叉与冠瓣剪影可辨）区分变体；LOD1（≥ 90 m 远景）所有树
 * 共用 Variant A 简化几何 → 不增加 LOD1 的 Draw Call。
 */
export interface PlaneTreeVariantGeometry {
  /** 冠层叶簇几何（LOD0，近景 < 90 m） */
  lod0: THREE.BufferGeometry;
  /** 树皮几何（LOD0） */
  barkLod0: THREE.BufferGeometry;
}

export interface PlaneTreeKit {
  /** 冠层叶簇几何（LOD0，近景 < 90 m） */
  lod0: THREE.BufferGeometry;
  /** 冠层叶簇几何（LOD1，远景 >= 90 m） */
  lod1: THREE.BufferGeometry;
  /** 叶簇材质（alpha-cutout + 微风 + 逆光透射）；dispose 会联动释放树皮/阴影材质与贴图 */
  material: THREE.MeshStandardMaterial;
  triangles: { lod0: number; lod1: number };
  /** 新增：树皮几何（LOD0 / LOD1），与叶簇几何分材质渲染 */
  barkLod0?: THREE.BufferGeometry;
  barkLod1?: THREE.BufferGeometry;
  /** 新增：斑驳法桐树皮材质 */
  barkMaterial?: THREE.MeshStandardMaterial;
  /** 新增：叶簇 alpha-cutout 阴影深度材质 */
  foliageDepthMaterial?: THREE.MeshDepthMaterial;
  /** 新增：叶簇 / 树皮程序化贴图（SSR 环境下为 null）；Wave 11 叶簇为深叶 RGB 扩张 DataTexture */
  leafTexture?: THREE.Texture | null;
  barkTexture?: THREE.CanvasTexture | null;
  /**
   * Wave 10/11：额外多叉树干 / 冠形变体几何（Variant B / C / D）—— 各具不同的主干弯曲 / 分叉高度 /
   * 主枝方位角 / 长度 / 仰角与冠瓣布局；与 Variant A 共用同一叶簇材质 / 树皮材质 / 深度材质与
   * 三角数预算，实例按确定性轮转在 A → B → C → D 间交替（详见 createPlaneTreeInstances）。
   */
  variantB?: PlaneTreeVariantGeometry;
  variantC?: PlaneTreeVariantGeometry;
  variantD?: PlaneTreeVariantGeometry;
  /** Wave 11：全部额外变体列表（[B, C, D]，均存在时） */
  variants?: PlaneTreeVariantGeometry[];
}

export interface PlaneTreeOptions {
  /** 复用已有 kit（材质/几何共享） */
  kit?: PlaneTreeKit;
  /** LOD 切换距离（米），默认 90 */
  lodDistance?: number;
  /** 是否启用微风顶点摆动，默认 true */
  breeze?: boolean;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

export interface PlaneTreeInstances {
  group: THREE.Group;
  /** 叶簇 LOD0 InstancedMesh（带 alpha-cutout customDepthMaterial） */
  lod0: THREE.InstancedMesh;
  /** 叶簇 LOD1 InstancedMesh */
  lod1: THREE.InstancedMesh;
  material: THREE.MeshStandardMaterial;
  kit: PlaneTreeKit;
  stats: TreeStats & { lod0Triangles: number; lod1Triangles: number; lodDistance: number };
  /**
   * 按相机位置重分桶 LOD 并推进微风时间。
   * 仅当有实例跨过 lodDistance 时才重写 instanceMatrix；否则只更新时间 uniform。
   */
  update(cameraPosition: THREE.Vector3, time: number, lodDistance?: number): void;
  /** 当前处于 LOD0 / LOD1 的实例数 */
  getBuckets(): { lod0: number; lod1: number };
  dispose(): void;
  /** 新增：树皮 InstancedMesh（与叶簇同步分桶，零计数时不产生 Draw Call） */
  barkLod0?: THREE.InstancedMesh;
  barkLod1?: THREE.InstancedMesh;
  barkMaterial?: THREE.MeshStandardMaterial;
  /**
   * Wave 10/11：Variant B / C / D 对应的 LOD0 InstancedMesh（与 Variant A 同一套 LOD 分桶 / 投影合约；
   * 仅在存在对应变体实例时创建，零计数时不产生 Draw Call；LOD1 远景共用 Variant A 网格）
   */
  lod0B?: THREE.InstancedMesh;
  barkLod0B?: THREE.InstancedMesh;
  lod0C?: THREE.InstancedMesh;
  barkLod0C?: THREE.InstancedMesh;
  lod0D?: THREE.InstancedMesh;
  barkLod0D?: THREE.InstancedMesh;
  /**
   * Wave 11：全部额外 LOD0 变体网格（B/C/D 的叶簇 + 树皮 InstancedMesh）平铺数组，
   * 便于 propAssembler 等调用方对每棵树的各向异性缩放一次性施加到所有变体网格。
   */
  extraLod0Meshes?: THREE.InstancedMesh[];
}

type PlaneTreeVariant = 'a' | 'b' | 'c' | 'd';

interface PlaneClusterDef {
  pos: THREE.Vector3;
  size: number;
  tier: number;
  aoJitter: number;
  sway: number;
  phase: number;
  glow: number;
  /** 每簇色相微差 -1（偏冷祖母绿 / 鼠尾草）… +1（偏暖橄榄绿） */
  hue: number;
}

interface PlaneTreeGeometryPair {
  bark: THREE.BufferGeometry;
  foliage: THREE.BufferGeometry;
}

function buildPlaneTreeGeometries(
  lod: 'lod0' | 'lod1',
  variant: PlaneTreeVariant = 'a',
): PlaneTreeGeometryPair {
  const isLod0 = lod === 'lod0';
  const isVariantA = variant === 'a';
  const isVariantB = variant === 'b';
  const isVariantC = variant === 'c';
  const isVariantD = variant === 'd';
  const rng = mulberry32(
    isLod0
      ? isVariantA
        ? 0x501a7a
        : isVariantB
          ? 0x501a8b
          : isVariantC
            ? 0x501a9c
            : 0x501aad
      : isVariantA
        ? 0x501b7b
        : isVariantB
          ? 0x501b8c
          : isVariantC
            ? 0x501b9d
            : 0x501baa,
  );
  const barkBuilder = new GeoBuilder();
  const leafBuilder = new GeoBuilder();
  // 分叉高度：A 2.72（标准）/ B 2.62（低分叉、偏斜）/ C 2.84（高分叉、宽展伞冠）/ D 2.50（低分叉、陡升柱冠）
  const forkY = isVariantA ? 2.72 : isVariantB ? 2.62 : isVariantC ? 2.84 : 2.5;

  // 树皮顶点色：接近白色（贴图决定真实色），叠加根颈压暗、分叉口 AO 与细微色差
  const barkTint = (p: THREE.Vector3): RGB => {
    // 根基深色根颈（Wave 8）：紧贴树池土面（局部 y≈0）处压暗 ~0.24×，与深色种植土自然咬合、消除浅色干脚
    const collar = 0.24 * Math.exp(-Math.pow(Math.max(p.y, 0) / 0.13, 2));
    const base = Math.max(0.3, (p.y < 0.9 ? 0.62 + 0.38 * (p.y / 0.9) : 1.0) - collar);
    // 主干分叉口（Variant A y≈2.72 / Variant B y≈2.62）周围轻微 AO 压暗，让分叉更有体积感
    const forkAO = 1.0 - 0.14 * Math.exp(-Math.pow((p.y - (forkY + 0.03)) / 0.45, 2));
    const v = 0.955 + 0.045 * Math.sin(p.x * 11.7 + p.y * 7.9 + p.z * 9.3);
    const k = base * forkAO * v;
    // Wave 9：顶点色由近中性改为暖灰褐（R 提 5%、B 压 14%），抵消蓝天 IBL 在阴面叠加的冷藏青偏色
    return [k * 1.05, k * 0.965, k * 0.86];
  };

  const forkBase = new THREE.Vector3(
    isVariantB ? 0.03 : isVariantC ? -0.04 : isVariantD ? 0.02 : 0,
    forkY,
    isVariantB ? -0.01 : isVariantC ? 0.03 : isVariantD ? 0.02 : 0,
  );
  const limbs: Array<{ end: THREE.Vector3; mid: THREE.Vector3; dir: THREE.Vector3 }> = [];
  const twigs: Array<{ end: THREE.Vector3; dir: THREE.Vector3 }> = [];

  if (isLod0) {
    // --- 主干：根颈外扩、轻微弯曲、顶部劈叉外扩（5 环 × 6 边） ---
    // 4 套变体的主干弯曲相位 / 倾斜方向 / 分叉高度各异 → 整排法桐树干剪影不再克隆
    const trunkPoints = isVariantB
      ? [
          new THREE.Vector3(0.0, 0.0, 0.0),
          new THREE.Vector3(-0.08, 0.4, 0.05),
          new THREE.Vector3(0.1, 1.32, -0.06),
          new THREE.Vector3(-0.05, 2.12, 0.05),
          new THREE.Vector3(0.03, forkY + 0.13, -0.01),
        ]
      : isVariantC
        ? [
            new THREE.Vector3(0.0, 0.0, 0.0),
            new THREE.Vector3(0.13, 0.42, -0.05),
            new THREE.Vector3(-0.14, 1.3, 0.08),
            new THREE.Vector3(0.09, 2.1, -0.07),
            new THREE.Vector3(-0.04, forkY + 0.11, 0.03),
          ]
        : isVariantD
          ? [
              new THREE.Vector3(0.0, 0.0, 0.0),
              new THREE.Vector3(-0.05, 0.36, 0.03),
              new THREE.Vector3(0.06, 1.28, -0.04),
              new THREE.Vector3(-0.06, 2.06, 0.04),
              new THREE.Vector3(0.02, forkY + 0.15, 0.02),
            ]
          : [
              new THREE.Vector3(0.0, 0.0, 0.0),
              new THREE.Vector3(0.09, 0.38, 0.04),
              new THREE.Vector3(-0.06, 1.35, -0.05),
              new THREE.Vector3(0.05, 2.2, 0.03),
              new THREE.Vector3(0.0, 2.85, 0.0),
            ];
    // Wave 8：根颈外扩半径 0.46 → 0.30 / 次环 0.30 → 0.285（< 树池土口半宽 0.33 m），
    // 树干基部完整落在深色种植土内，不再压住树池格栅边缘产生浅色条纹切边
    barkBuilder.addTube(
      trunkPoints,
      [0.3, 0.285, 0.235, 0.22, 0.265],
      6,
      barkTint,
      { uRepeat: 2, vStart: 0, vEnd: 1 },
    );

    // --- 4 根主枝（每根 3 环 × 4 边） ---
    // A 标准均衡 / B 旋转错位 + 长低枝↔短高枝 / C 宽展伞冠（长横枝 + 高分叉）/
    // D 陡升柱冠（短枝 + 高仰角，整株更挺拔）→ 4 套清晰可辨的多叉树干模板
    const limbAngles = isVariantB
      ? [0.86, 2.38, 3.68, 5.36]
      : isVariantC
        ? [0.12, 1.74, 3.22, 4.82]
        : isVariantD
          ? [0.58, 2.12, 3.64, 5.22]
          : [0.38, 1.98, 3.44, 5.02];
    const reachB = [2.06, 1.48, 1.84, 1.62];
    const liftB = [1.7, 2.44, 1.94, 2.24];
    const reachC = [2.12, 1.86, 2.04, 1.68];
    const liftC = [2.42, 2.06, 2.5, 2.16];
    const reachD = [1.66, 1.78, 1.52, 1.7];
    const liftD = [2.56, 2.44, 2.62, 2.36];
    for (let i = 0; i < 4; i++) {
      const ang =
        limbAngles[i]! + (rng() - 0.5) * (isVariantB || isVariantD ? 0.18 : 0.22);
      const dir = new THREE.Vector3(Math.cos(ang), 0, Math.sin(ang));
      const reach = isVariantB
        ? reachB[i]! + (rng() - 0.5) * 0.2
        : isVariantC
          ? reachC[i]! + (rng() - 0.5) * 0.2
          : isVariantD
            ? reachD[i]! + (rng() - 0.5) * 0.2
            : 1.65 + rng() * 0.35;
      const lift = isVariantB
        ? liftB[i]! + (rng() - 0.5) * 0.2
        : isVariantC
          ? liftC[i]! + (rng() - 0.5) * 0.2
          : isVariantD
            ? liftD[i]! + (rng() - 0.5) * 0.2
            : 2.05 + rng() * 0.5;
      const mid = forkBase
        .clone()
        .addScaledVector(dir, reach * 0.52)
        .add(new THREE.Vector3(0, lift * 0.56, 0));
      const end = forkBase
        .clone()
        .addScaledVector(dir, reach)
        .add(new THREE.Vector3(0, lift, 0));
      const start = forkBase
        .clone()
        .addScaledVector(dir, 0.12)
        .add(new THREE.Vector3(0, 0.02, 0));
      barkBuilder.addTube([start, mid, end], [0.17, 0.115, 0.068], 4, barkTint, {
        uRepeat: 1,
        vStart: 0.08 + i * 0.13,
        vEnd: 0.46 + i * 0.13,
      });
      limbs.push({ end, mid, dir });
    }

    // --- 6 根次级枝（每根 2 环 × 3 边） ---
    const twigCounts = [2, 1, 2, 1];
    for (let li = 0; li < 4; li++) {
      const limb = limbs[li]!;
      for (let k = 0; k < twigCounts[li]!; k++) {
        const base =
          k === 0 ? limb.end.clone() : limb.mid.clone().lerp(limb.end, 0.62);
        const sideSign = k === 0 ? 1 : -1;
        const perp = new THREE.Vector3(-limb.dir.z, 0, limb.dir.x);
        const subDir = limb.dir
          .clone()
          .addScaledVector(perp, sideSign * (0.65 + rng() * 0.35))
          .normalize();
        // 次级枝长度 / 抬升按变体分化：B 短而平展 / C 长而外展 / D 短而陡升 / A 标准
        const reach = isVariantB
          ? 1.02 + rng() * 0.55
          : isVariantC
            ? 1.2 + rng() * 0.5
            : isVariantD
              ? 0.95 + rng() * 0.45
              : 1.15 + rng() * 0.5;
        const rise = isVariantB
          ? 0.38 + rng() * 0.55
          : isVariantC
            ? 0.6 + rng() * 0.45
            : isVariantD
              ? 0.7 + rng() * 0.5
              : 0.55 + rng() * 0.45;
        const end = base
          .clone()
          .addScaledVector(subDir, reach)
          .add(new THREE.Vector3(0, rise, 0));
        barkBuilder.addTube([base.clone(), end], [0.072, 0.032], 3, barkTint, {
          uRepeat: 1,
          vStart: 0.5,
          vEnd: 0.78,
        });
        twigs.push({ end, dir: subDir });
      }
    }
  } else {
    // --- LOD1：极简分叉树干（主干 3 环 × 4 边 + 3 根主枝 2 环 × 3 边） ---
    barkBuilder.addTube(
      isVariantB
        ? [
            new THREE.Vector3(0.0, 0.0, 0.0),
            new THREE.Vector3(-0.05, 1.38, 0.03),
            new THREE.Vector3(0.03, forkY + 0.1, -0.01),
          ]
        : isVariantC
          ? [
              new THREE.Vector3(0.0, 0.0, 0.0),
              new THREE.Vector3(0.07, 1.4, -0.03),
              new THREE.Vector3(-0.04, forkY + 0.1, 0.03),
            ]
          : isVariantD
            ? [
                new THREE.Vector3(0.0, 0.0, 0.0),
                new THREE.Vector3(-0.03, 1.36, 0.02),
                new THREE.Vector3(0.02, forkY + 0.12, 0.02),
              ]
            : [
                new THREE.Vector3(0.0, 0.0, 0.0),
                new THREE.Vector3(0.03, 1.4, 0.0),
                new THREE.Vector3(0.0, 2.7, 0.0),
              ],
      // Wave 8：LOD1 基部 0.44 → 0.30，与 LOD0 一致落在树池土口（±0.33 m）内
      [0.3, 0.27, 0.26],
      4,
      barkTint,
      { uRepeat: 2, vStart: 0, vEnd: 1 },
    );
    // 3 根主枝方位 / 长度 / 仰角随变体分化（LOD0 < 90 m 与 > 90 m 远景均共用同一变体）
    const limbAngles = isVariantB
      ? [0.98, 2.88, 5.14]
      : isVariantC
        ? [0.28, 2.32, 4.42]
        : isVariantD
          ? [0.78, 2.62, 5.36]
          : [0.6, 2.7, 4.8];
    const lod1ReachB = [2.0, 1.74, 1.88];
    const lod1LiftB = [2.22, 2.5, 2.02];
    const lod1ReachC = [2.1, 1.96, 2.04];
    const lod1LiftC = [2.2, 2.0, 2.28];
    const lod1ReachD = [1.68, 1.8, 1.58];
    const lod1LiftD = [2.58, 2.46, 2.62];
    for (let i = 0; i < 3; i++) {
      const ang = limbAngles[i]!;
      const dir = new THREE.Vector3(Math.cos(ang), 0, Math.sin(ang));
      const reach = isVariantB
        ? lod1ReachB[i]!
        : isVariantC
          ? lod1ReachC[i]!
          : isVariantD
            ? lod1ReachD[i]!
            : 1.9;
      const lift = isVariantB
        ? lod1LiftB[i]!
        : isVariantC
          ? lod1LiftC[i]!
          : isVariantD
            ? lod1LiftD[i]!
            : 2.45;
      const end = forkBase
        .clone()
        .addScaledVector(dir, reach)
        .add(new THREE.Vector3(0, lift, 0));
      barkBuilder.addTube(
        [forkBase.clone(), end],
        [0.15, 0.07],
        3,
        barkTint,
        { uRepeat: 1, vStart: 0.1 + i * 0.25, vEnd: 0.6 + i * 0.25 },
      );
      limbs.push({ end, mid: forkBase.clone().lerp(end, 0.5), dir });
    }
  }

  // --- 叶簇分布（LOD0：38 组，LOD1：11 组；每组 2 张交叉叶卡） ---
  // 叶卡尺寸统一放大 1.28×，让相邻叶簇彼此叠压成饱满的夏日树冠穹顶
  const CLUSTER_SIZE_SCALE = 1.28;
  const clusters: PlaneClusterDef[] = [];
  const pushCluster = (
    pos: THREE.Vector3,
    size: number,
    tier: number,
  ): void => {
    clusters.push({
      pos,
      size: size * CLUSTER_SIZE_SCALE,
      tier,
      aoJitter: (rng() - 0.5) * 0.09,
      sway: clamp(0.5 + 0.45 * tier + (rng() - 0.5) * 0.2, 0.3, 1.0),
      phase: rng(),
      glow: clamp(0.62 + 0.38 * tier, 0.55, 1.0),
      hue: rng() * 2 - 1,
    });
  };
  /**
   * 不对称叶团（冠层“叶瓣”）：把叶簇撒在若干偏心、错高、大小不一的叶团内，
   * 取代同心环排布——环状排布在 170 m 航拍俯视（Shot 22）下会读成规整的放射状“玫瑰花环”。
   * 每个叶团前 2 簇向冠心收拢填补中心空洞，其余向外随机散开。
   */
  const pushLobe = (opts: {
    ang: number;
    rad: number;
    y: number;
    ySpread: number;
    spread: number;
    size: number;
    sizeVar: number;
    tier: number;
    count: number;
  }): void => {
    const lx = Math.cos(opts.ang) * opts.rad;
    const lz = Math.sin(opts.ang) * opts.rad;
    for (let k = 0; k < opts.count; k++) {
      const inward = k < 2 ? 0.42 + rng() * 0.24 : rng() * 0.12;
      const px = lx * (1 - inward) + (rng() - 0.5) * 2 * opts.spread;
      const pz = lz * (1 - inward) + (rng() - 0.5) * 2 * opts.spread;
      const py = opts.y + (rng() - 0.5) * 2 * opts.ySpread + (k < 2 ? 0.2 : -0.15);
      pushCluster(
        new THREE.Vector3(px, py, pz),
        opts.size + rng() * opts.sizeVar,
        clamp(opts.tier + (rng() - 0.5) * 0.16, 0.3, 1.0),
      );
    }
  };

  if (isLod0) {
    // 枝梢挂叶（外层 / 上层，天然不规则）
    for (const tw of twigs) {
      pushCluster(
        tw.end
          .clone()
          .add(new THREE.Vector3(tw.dir.x * 0.25, 0.42, tw.dir.z * 0.25)),
        1.95 + rng() * 0.3,
        0.88,
      );
    }
    // 主枝末端补叶
    for (const limb of limbs) {
      pushCluster(
        limb.end
          .clone()
          .addScaledVector(limb.dir, 0.25)
          .add(new THREE.Vector3(0, 0.75, 0)),
        2.0 + rng() * 0.3,
        0.72,
      );
    }
    if (isVariantB) {
      // Wave 10 Variant B：不对称叶团布局（22 簇：5+5+4+4+4，与 A 同簇数 / 同三角数）
      // —— 一长一短的低位横展叶团 + 偏侧高冠叶团，冠顶 3 组错层错位（staggered upper sub-lobes）
      pushLobe({ ang: 0.62, rad: 2.5, y: 4.4, ySpread: 0.44, spread: 0.86, size: 1.86, sizeVar: 0.32, tier: 0.48, count: 5 });
      pushLobe({ ang: 1.86, rad: 1.98, y: 5.66, ySpread: 0.58, spread: 0.8, size: 1.78, sizeVar: 0.3, tier: 0.74, count: 5 });
      pushLobe({ ang: 3.12, rad: 2.44, y: 4.92, ySpread: 0.5, spread: 0.88, size: 1.84, sizeVar: 0.32, tier: 0.56, count: 4 });
      pushLobe({ ang: 4.32, rad: 2.14, y: 6.04, ySpread: 0.46, spread: 0.8, size: 1.78, sizeVar: 0.28, tier: 0.84, count: 4 });
      pushLobe({ ang: 5.52, rad: 2.34, y: 5.22, ySpread: 0.5, spread: 0.84, size: 1.8, sizeVar: 0.3, tier: 0.62, count: 4 });
      // 冠顶 3 组：高度 / 平面位置全部错开（一侧偏高、一侧偏低、后侧补顶）
      pushCluster(new THREE.Vector3(0.62, 7.0, 0.3), 1.86, 0.94);
      pushCluster(new THREE.Vector3(-0.52, 7.24, -0.28), 1.82, 0.97);
      pushCluster(new THREE.Vector3(0.08, 6.7, -0.56), 1.78, 0.9);
      // 冠内补叶 3 组（与 A 反向偏置）
      pushCluster(new THREE.Vector3(-0.28, 5.3, 0.34), 2.14, 0.52);
      pushCluster(new THREE.Vector3(0.74, 4.42, 0.5), 2.02, 0.46);
      pushCluster(new THREE.Vector3(-0.68, 4.74, -0.56), 2.0, 0.44);
    } else if (isVariantC) {
      // Wave 11 Variant C：宽展伞冠（横枝长、冠幅最宽、冠顶更低更平），5 叶团 22 簇 + 3 冠顶 + 3 冠内
      pushLobe({ ang: 0.05, rad: 2.62, y: 4.6, ySpread: 0.44, spread: 0.9, size: 1.84, sizeVar: 0.3, tier: 0.48, count: 5 });
      pushLobe({ ang: 1.34, rad: 2.32, y: 5.26, ySpread: 0.5, spread: 0.84, size: 1.82, sizeVar: 0.3, tier: 0.66, count: 5 });
      pushLobe({ ang: 2.64, rad: 2.66, y: 4.52, ySpread: 0.42, spread: 0.92, size: 1.86, sizeVar: 0.32, tier: 0.46, count: 4 });
      pushLobe({ ang: 3.94, rad: 2.12, y: 5.96, ySpread: 0.5, spread: 0.8, size: 1.78, sizeVar: 0.28, tier: 0.84, count: 4 });
      pushLobe({ ang: 5.16, rad: 2.54, y: 5.28, ySpread: 0.48, spread: 0.84, size: 1.8, sizeVar: 0.3, tier: 0.64, count: 4 });
      // 冠顶 3 组：错层错位的上冠子叶团（横向铺开，冠顶低平）
      pushCluster(new THREE.Vector3(0.48, 7.06, -0.22), 1.84, 0.95);
      pushCluster(new THREE.Vector3(-0.56, 7.18, 0.26), 1.82, 0.96);
      pushCluster(new THREE.Vector3(0.14, 6.72, 0.48), 1.78, 0.9);
      pushCluster(new THREE.Vector3(0.46, 5.36, -0.1), 2.16, 0.54);
      pushCluster(new THREE.Vector3(-0.62, 4.72, -0.42), 2.04, 0.48);
      pushCluster(new THREE.Vector3(0.3, 4.42, 0.6), 2.0, 0.44);
    } else if (isVariantD) {
      // Wave 11 Variant D：陡升柱冠（主枝短而高仰角、叶团半径更收、冠体更高更窄），5 叶团 22 簇
      pushLobe({ ang: 0.84, rad: 1.86, y: 4.72, ySpread: 0.42, spread: 0.74, size: 1.7, sizeVar: 0.28, tier: 0.52, count: 5 });
      pushLobe({ ang: 2.06, rad: 1.92, y: 5.82, ySpread: 0.5, spread: 0.74, size: 1.72, sizeVar: 0.28, tier: 0.78, count: 5 });
      pushLobe({ ang: 3.24, rad: 1.8, y: 4.98, ySpread: 0.4, spread: 0.72, size: 1.68, sizeVar: 0.26, tier: 0.58, count: 4 });
      pushLobe({ ang: 4.46, rad: 1.96, y: 6.28, ySpread: 0.44, spread: 0.7, size: 1.7, sizeVar: 0.26, tier: 0.88, count: 4 });
      pushLobe({ ang: 5.64, rad: 1.76, y: 5.42, ySpread: 0.42, spread: 0.68, size: 1.66, sizeVar: 0.26, tier: 0.7, count: 4 });
      // 冠顶 3 组：更高的主梢顶叶团 + 两侧错位副梢
      pushCluster(new THREE.Vector3(0.18, 7.36, 0.2), 1.7, 0.98);
      pushCluster(new THREE.Vector3(-0.34, 7.12, -0.24), 1.74, 0.95);
      pushCluster(new THREE.Vector3(0.36, 6.82, -0.36), 1.68, 0.9);
      pushCluster(new THREE.Vector3(0.02, 5.5, 0.14), 2.05, 0.56);
      pushCluster(new THREE.Vector3(-0.5, 4.56, 0.34), 1.96, 0.46);
      pushCluster(new THREE.Vector3(0.56, 4.62, -0.42), 1.94, 0.44);
    } else {
      // 五片不对称叶团（22 簇：5+5+4+4+4；角度/半径/高度全部错开 → 非同心、非放射）
      pushLobe({ ang: 0.16, rad: 2.1, y: 4.52, ySpread: 0.5, spread: 0.86, size: 1.82, sizeVar: 0.32, tier: 0.48, count: 5 });
      pushLobe({ ang: 1.42, rad: 2.55, y: 5.48, ySpread: 0.55, spread: 0.95, size: 1.88, sizeVar: 0.32, tier: 0.72, count: 5 });
      pushLobe({ ang: 2.78, rad: 2.12, y: 4.74, ySpread: 0.45, spread: 0.82, size: 1.8, sizeVar: 0.3, tier: 0.54, count: 4 });
      pushLobe({ ang: 3.78, rad: 2.58, y: 5.84, ySpread: 0.5, spread: 0.88, size: 1.82, sizeVar: 0.3, tier: 0.82, count: 4 });
      pushLobe({ ang: 5.08, rad: 2.02, y: 6.28, ySpread: 0.42, spread: 0.78, size: 1.74, sizeVar: 0.28, tier: 0.92, count: 4 });
      // 冠顶 3 组
      pushCluster(new THREE.Vector3(0.22, 7.12, -0.18), 1.9, 0.96);
      pushCluster(new THREE.Vector3(-0.38, 7.05, 0.32), 1.82, 0.93);
      pushCluster(new THREE.Vector3(0.02, 7.42, 0.04), 1.86, 1.0);
      // 冠内补叶 3 组（偏心、低层，填实 Y 形分叉与中心透空；共 6+4+22+3+3 = 38 组，全树 300 tris）
      pushCluster(new THREE.Vector3(0.2, 5.45, 0.12), 2.2, 0.56);
      pushCluster(new THREE.Vector3(-0.75, 4.58, 0.45), 2.05, 0.48);
      pushCluster(new THREE.Vector3(0.62, 4.5, -0.62), 2.0, 0.44);
    }
  } else {
    // LOD1（≥90 m 与 170 m 航拍俯视）：3 枝梢 + 8 组不对称错位叶团（共 11 组）
    // —— 原 4 环 + 3 环 + 1 顶的同心排布是 Shot 22 俯视“玫瑰花环”的直接成因
    for (const limb of limbs) {
      pushCluster(
        limb.end
          .clone()
          .addScaledVector(limb.dir, 0.3)
          .add(new THREE.Vector3(0, 0.9, 0)),
        2.7 + rng() * 0.4,
        0.72,
      );
    }
    const lod1Lobes: Array<[number, number, number, number, number]> = isVariantB
      ? [
          // Variant B 俯视叶团：与 A 镜像错角，主冠偏置在另一象限
          [-2.3, 4.9, 0.7, 2.68, 0.56],
          [0.9, 4.55, -2.3, 2.6, 0.6],
          [2.3, 5.45, 1.05, 2.62, 0.72],
          [-1.15, 5.95, -1.6, 2.56, 0.86],
          [0.5, 6.55, 1.85, 2.52, 0.9],
          [-0.3, 7.32, -0.1, 2.72, 0.98],
          [0.9, 5.6, 0.4, 2.5, 0.76],
          [-0.7, 4.8, 0.75, 2.6, 0.6],
        ]
      : isVariantC
        ? [
            // Variant C 宽展伞冠俯视叶团
            [2.55, 4.85, 0.45, 2.62, 0.55],
            [-0.7, 4.62, 2.35, 2.58, 0.56],
            [-2.5, 5.3, 0.6, 2.6, 0.66],
            [0.3, 5.9, -2.5, 2.56, 0.82],
            [-1.2, 6.35, -1.7, 2.5, 0.9],
            [0.2, 7.25, -0.1, 2.66, 0.98],
            [1.4, 6.2, 1.4, 2.5, 0.8],
            [-0.8, 5.05, -0.8, 2.58, 0.62],
          ]
        : isVariantD
          ? [
              // Variant D 陡升柱冠俯视叶团（半径收窄、高度错层）
              [1.6, 4.9, 0.6, 2.56, 0.58],
              [-1.45, 4.8, 1.1, 2.54, 0.58],
              [1.2, 5.75, -1.45, 2.55, 0.74],
              [-1.5, 5.9, -1.25, 2.52, 0.76],
              [0.5, 6.75, 0.9, 2.54, 0.88],
              [-0.15, 7.45, 0.05, 2.65, 0.98],
              [0.35, 6.2, -0.5, 2.5, 0.8],
              [-0.55, 5.2, 0.45, 2.56, 0.62],
            ]
          : [
              // [x, y, z, size, tier]：偏心、错高、错角的 8 片叶团
              [2.15, 4.72, 0.55, 2.64, 0.55],
              [-0.5, 4.58, 2.45, 2.6, 0.58],
              [-2.35, 5.2, -0.9, 2.64, 0.68],
              [0.6, 5.82, -2.4, 2.56, 0.84],
              [-1.3, 6.42, 1.45, 2.5, 0.9],
              [0.15, 7.32, 0.02, 2.68, 0.98],
              [-0.6, 6.15, 0.55, 2.5, 0.78],
              [0.8, 4.98, -0.55, 2.6, 0.6],
            ];
    for (const [lx, ly, lz, lsz, ltier] of lod1Lobes) {
      pushCluster(new THREE.Vector3(lx, ly, lz), lsz, ltier);
    }
  }

  // --- 叶簇卡生成 ---
  const shadeCenterY = 5.1;
  for (const cluster of clusters) {
    const pos = cluster.pos;
    const radialXZ = new THREE.Vector3(pos.x, 0, pos.z);
    if (radialXZ.lengthSq() < 1e-4) {
      const a = cluster.phase * Math.PI * 2;
      radialXZ.set(Math.cos(a), 0, Math.sin(a));
    } else {
      // 非径向扰动：每簇基准朝向绕 Y 随机偏转 ±0.55 rad，打破俯视时的放射状“花瓣”排布
      radialXZ.applyAxisAngle(Y_AXIS, (cluster.phase - 0.5) * 1.1);
    }
    radialXZ.normalize();

    // 卡 1：大致朝外 + 向上倾斜，随机滚转
    const n1 = radialXZ
      .clone()
      .addScaledVector(UP_VEC, 0.3 + rng() * 0.34)
      .add(
        new THREE.Vector3(
          (rng() - 0.5) * 0.5,
          (rng() - 0.5) * 0.26,
          (rng() - 0.5) * 0.5,
        ),
      )
      .normalize();
    const basis1 = cardBasis(n1, UP_VEC, (rng() - 0.5) * 0.9);

    // 卡 2：绕 Y 大角度随机偏转（0.45–1.25 rad）+ 更大仰角 → 近似平铺的受光叶面；
    // 170 m 航拍俯视时读到成片叶面而非同心环上的放射状细线
    const rotSign = rng() < 0.5 ? -1 : 1;
    const radial2 = rotateAroundY(radialXZ, rotSign * (0.7 + rng() * 1.35));
    const n2 = radial2
      .clone()
      .addScaledVector(UP_VEC, 0.55 + rng() * 0.4)
      .add(
        new THREE.Vector3(
          (rng() - 0.5) * 0.34,
          (rng() - 0.5) * 0.22,
          (rng() - 0.5) * 0.34,
        ),
      )
      .normalize();
    const basis2 = cardBasis(n2, UP_VEC, (rng() - 0.5) * 1.2);

    const bases = [basis1, basis2];
    for (let bi = 0; bi < 2; bi++) {
      const basis = bases[bi]!;
      const cardW = cluster.size * (0.92 + rng() * 0.2);
      const cardH = cluster.size * (0.86 + rng() * 0.2);
      const cardJitter = (rng() - 0.5) * 0.07;
      const center = pos
        .clone()
        .add(
          new THREE.Vector3(
            (rng() - 0.5) * 0.22,
            (rng() - 0.5) * 0.18,
            (rng() - 0.5) * 0.22,
          ),
        );
      leafBuilder.addLeafCard({
        center,
        right: basis.right,
        up: basis.up,
        normal: basis.normal,
        width: cardW,
        height: cardH,
        twist: (rng() - 0.5) * 0.22,
        corner: (_u, v, world) => {
          // 树冠球面柔和法线 + 轻微卡面法线混合
          // Wave 11：法线更偏向「外向 + 朝上」球面穹顶（y 项 0.9×+1.35 → 0.52×+1.95，且 y ≥ 0.22），
          // 内冠 / 冠底 / 背光叶面也朝上采样天空 IBL 与半球补光 → 不再转向地面变成近黑
          const nrm = new THREE.Vector3(
            world.x * 0.92,
            (world.y - shadeCenterY) * 0.58 + 1.8,
            world.z * 0.92,
          );
          nrm.addScaledVector(basis.normal, 0.28);
          if (nrm.lengthSq() < 1e-6) nrm.set(0, 1, 0);
          nrm.y = Math.max(nrm.y, 0.2);
          nrm.normalize();

          // 径向 + 上下顶点 AO：Wave 11 抬高内冠 AO 地板（0.44 → 0.64）并收窄明暗跨度（0.64–1.0），
          // 配合抬亮后的叶簇贴图与半球补光，建筑阴影中的树冠内层保持可读的深绿而非近黑（Shot 04）
          const hgt = clamp((world.y - 3.0) / 5.4, 0, 1);
          const rad = clamp(Math.hypot(world.x, world.z) / 3.7, 0, 1);
          const upness = 1 - v; // 0 底 → 1 顶
          const ao = clamp(
            0.76 + 0.12 * hgt + 0.08 * rad + 0.06 * (upness - 0.5) + cluster.aoJitter + cardJitter,
            0.7,
            0.97,
          );
          const warm = clamp(hgt * 0.55 + rad * 0.45, 0, 1);
          // 内冠压蓝提绿（深夏浓绿），外冠略提红黄（暖阳受光叶）；按簇叠加橄榄 / 祖母绿 / 鼠尾草色相微差
          const hue = cluster.hue;
          // 通道封顶仍保持 1.03 / 1.04 / 0.98，避免过曝浅白斑点（图集另有 luma 108 封顶）
          const color: RGB = [
            clamp(ao * (0.88 + 0.1 * warm + 0.055 * hue), 0, 1.03),
            clamp(ao * (0.95 + 0.05 * warm + 0.02 * hue), 0, 1.04),
            clamp(ao * (0.8 + 0.02 * warm - 0.05 * hue), 0, 0.98),
          ];
          const aux: FoliageAux = [cluster.sway, cluster.phase, cluster.glow];
          return { color, normal: nrm, aux };
        },
      });
    }
  }

  return {
    bark: barkBuilder.toGeometry(),
    foliage: leafBuilder.toGeometry(),
  };
}

/** 构建法桐共享 kit：LOD0 / LOD1 树皮 + 叶簇几何与材质（微风摇曳 + alpha-cutout 阴影） */
export function createPlaneTreeKit(options: { breeze?: boolean } = {}): PlaneTreeKit {
  const breeze = options.breeze !== false;
  const lod0Geos = buildPlaneTreeGeometries('lod0');
  const lod1Geos = buildPlaneTreeGeometries('lod1');
  // Wave 10/11：3 套额外多叉树干 / 冠形变体（Variant B / C / D）LOD0 几何 —— 与 A 同簇数 / 同三角数 /
  // 同材质贴图，仅几何顶点不同（零额外贴图、零额外材质、共享同一 alpha-cutout 深度材质）；
  // LOD1 远景共用 A 的简化几何，不增加远景 Draw Call。
  const lod0GeosB = buildPlaneTreeGeometries('lod0', 'b');
  const lod0GeosC = buildPlaneTreeGeometries('lod0', 'c');
  const lod0GeosD = buildPlaneTreeGeometries('lod0', 'd');
  const leafTexture = createPlatanusLeafTexture();
  const barkTexture = createPlatanusBarkTexture();

  const foliage = createFoliageMaterial({
    texture: leafTexture,
    breeze,
    mode: 'crown',
    swayAmp: 0.085,
    heightStart: 2.2,
    heightSpan: 5.6,
    flutterAmp: 0.032,
    translucency: 0.18,
    roughness: 0.9,
    envScale: 0.55,
    hemiFill: 0.72,
    cacheKey: breeze ? 'yutai-plane-tree-foliage-v7-breeze' : 'yutai-plane-tree-foliage-v7-still',
  });
  const material = foliage.material;

  const barkMaterial = new THREE.MeshStandardMaterial({
    map: barkTexture,
    vertexColors: true,
    roughness: 0.94,
    metalness: 0,
  });
  // Wave 12：城区法桐（Variant A/B/C/D 全部 LOD0 + 共用 LOD1 树干）树干 0–1.15 m 石灰涂白 + 4 cm 砖红防虫环
  applyTrunkLimewashToBarkMaterial(barkMaterial);
  const foliageDepthMaterial = createFoliageDepthMaterial(leafTexture);

  // 兼容旧调用方只 dispose kit.material 的习惯：联动清理树皮材质、深度材质与全部贴图
  const baseDispose = material.dispose.bind(material);
  material.dispose = () => {
    baseDispose();
    barkMaterial.dispose();
    foliageDepthMaterial.dispose();
    leafTexture?.dispose();
    barkTexture?.dispose();
  };

  const tris0 = geometryTriangles(lod0Geos.foliage) + geometryTriangles(lod0Geos.bark);
  const tris1 = geometryTriangles(lod1Geos.foliage) + geometryTriangles(lod1Geos.bark);
  const variantB: PlaneTreeVariantGeometry = {
    lod0: lod0GeosB.foliage,
    barkLod0: lod0GeosB.bark,
  };
  const variantC: PlaneTreeVariantGeometry = {
    lod0: lod0GeosC.foliage,
    barkLod0: lod0GeosC.bark,
  };
  const variantD: PlaneTreeVariantGeometry = {
    lod0: lod0GeosD.foliage,
    barkLod0: lod0GeosD.bark,
  };

  return {
    lod0: lod0Geos.foliage,
    lod1: lod1Geos.foliage,
    material,
    triangles: { lod0: tris0, lod1: tris1 },
    barkLod0: lod0Geos.bark,
    barkLod1: lod1Geos.bark,
    barkMaterial,
    foliageDepthMaterial,
    leafTexture,
    barkTexture,
    variantB,
    variantC,
    variantD,
    variants: [variantB, variantC, variantD],
  };
}

function applyPlacementMatrix(pl: TreePlacement, out: THREE.Matrix4): THREE.Matrix4 {
  const sc = pl.scale ?? 1;
  _tmpQuat.setFromAxisAngle(Y_AXIS, pl.rotation ?? 0);
  _tmpPos.set(pl.x, pl.y ?? 0, pl.z);
  _tmpScale.set(sc, sc, sc);
  return out.compose(_tmpPos, _tmpQuat, _tmpScale);
}

function copyMatrix16(
  src: Float32Array,
  srcOffset: number,
  dst: Float32Array,
  dstOffset: number,
): void {
  for (let k = 0; k < 16; k++) dst[dstOffset + k] = src[srcOffset + k];
}

/**
 * 创建全城法桐实例集：叶簇 LOD0/LOD1 + 树皮 LOD0/LOD1 共 4 个 InstancedMesh，
 * 共享同一组实例矩阵与分桶策略；许可视距内仅渲染当前 LOD 的 2 个 Draw Call
 *（树皮 + 叶簇；零计数的另一 LOD 网格不产生 Draw Call）。
 *
 * Wave 10/11：4 套多叉树干 / 冠形模板（Variant A 主套 + B / C / D 额外变体）按确定性轮转
 * `variantOf[i] = i % 4` 分配到沿街成行布点的相邻实例（A → B → C → D → …，每棵相邻树模板不同）。
 * Variant B / C / D 仅创建 LOD0 的叶簇 + 树皮互为一对的 InstancedMesh（lod0B/barkLod0B、
 * lod0C/barkLod0C、lod0D/barkLod0D，并汇总到 extraLod0Meshes 供 propAssembler 施加各向异性），
 * 共享同一叶簇材质 / 树皮材质 / alpha-cutout 深度材质；LOD1 远景全部共用 Variant A 简化几何。
 * 所有变体网格与主网格在同一个 `update()` → `writeBuckets()` 内同步重写 count / instanceMatrix /
 * instanceColor（含 dt === 0 瞬移 / 审计刷新），LOD0 castShadow = true、LOD1 castShadow = false 合约不变；
 * 零计数的网格不产生 GL Draw Call。可见 LOD0 主通道 Draw Call = 2（A）+ 2 × 活跃额外变体数（最多 8），
 * 阴影通道同样只提交各变体 LOD0 的叶簇 + 树皮。
 */
export function createPlaneTreeInstances(
  placements: TreePlacement[],
  options: PlaneTreeOptions = {},
): PlaneTreeInstances {
  const ownsKit = !options.kit;
  const kit = options.kit ?? createPlaneTreeKit({ breeze: options.breeze });
  const count = placements.length;
  const lodDistance = options.lodDistance ?? 90;
  // 默认开启投影（调用方可显式传 false 关闭）：法桐是街景主要遮荫源，缺省必须投影
  const castShadow = options.castShadow ?? true;
  const receiveShadow = options.receiveShadow ?? false;

  const group = new THREE.Group();
  group.name = 'plane-trees';

  const ownsDepthMaterial = !kit.foliageDepthMaterial;
  const depthMaterial =
    kit.foliageDepthMaterial ??
    createFoliageDepthMaterial(kit.leafTexture ?? kit.material.map ?? null);

  // --- 额外变体几何列表（[B, C, D]；兼容只提供 variantB 的自定义 kit） ---
  const extraGeos: PlaneTreeVariantGeometry[] = [];
  if (kit.variants && kit.variants.length > 0) {
    for (const g of kit.variants) extraGeos.push(g);
  } else {
    if (kit.variantB) extraGeos.push(kit.variantB);
    if (kit.variantC) extraGeos.push(kit.variantC);
    if (kit.variantD) extraGeos.push(kit.variantD);
  }
  const slotCount = 1 + extraGeos.length; // 0 = Variant A（主网格），1.. = B / C / D

  // 确定性变体轮转：相邻实例序号按 A → B → C → D 循环（同一行沿街相邻树模板互不相同）
  const variantOf = new Uint8Array(count);
  const variantCounts = new Int32Array(slotCount);
  for (let i = 0; i < count; i++) {
    const v = i % slotCount;
    variantOf[i] = v;
    variantCounts[v] = (variantCounts[v] ?? 0) + 1;
  }
  const caps: number[] = [];
  for (let v = 0; v < slotCount; v++) {
    caps.push(Math.max(1, variantCounts[v] ?? 0));
  }
  // LOD1（远景 ≥ 90 m）不区分变体：全部远树共用 Variant A 的简化几何（单组 LOD1 网格）
  const capAll = Math.max(1, count);

  const foliageLod0 = new THREE.InstancedMesh(kit.lod0, kit.material, caps[0]!);
  const foliageLod1 = new THREE.InstancedMesh(kit.lod1, kit.material, capAll);
  foliageLod0.name = 'plane-trees-foliage-lod0';
  foliageLod1.name = 'plane-trees-foliage-lod1';
  foliageLod0.customDepthMaterial = depthMaterial;
  foliageLod1.customDepthMaterial = depthMaterial;

  let barkLod0: THREE.InstancedMesh | null = null;
  let barkLod1: THREE.InstancedMesh | null = null;
  if (kit.barkLod0 && kit.barkLod1 && kit.barkMaterial) {
    barkLod0 = new THREE.InstancedMesh(kit.barkLod0, kit.barkMaterial, caps[0]!);
    barkLod1 = new THREE.InstancedMesh(kit.barkLod1, kit.barkMaterial, capAll);
    barkLod0.name = 'plane-trees-bark-lod0';
    barkLod1.name = 'plane-trees-bark-lod1';
  }

  // --- Variant B / C / D 的 LOD0 实例网格（叶簇 + 树皮各一，共享材质，零额外贴图 / 材质） ---
  const suffixNames = ['b', 'c', 'd', 'e', 'f'];
  const lod0Meshes: Array<THREE.InstancedMesh | null> = [foliageLod0];
  const barkLod0Meshes: Array<THREE.InstancedMesh | null> = [barkLod0];
  for (let e = 0; e < extraGeos.length; e++) {
    const geo = extraGeos[e]!;
    let fMesh: THREE.InstancedMesh | null = null;
    let bMesh: THREE.InstancedMesh | null = null;
    if ((variantCounts[e + 1] ?? 0) > 0) {
      const suffix = suffixNames[e] ?? String(e + 1);
      fMesh = new THREE.InstancedMesh(geo.lod0, kit.material, caps[e + 1]!);
      fMesh.name = `plane-trees-foliage-lod0-${suffix}`;
      fMesh.customDepthMaterial = depthMaterial;
      if (kit.barkMaterial) {
        bMesh = new THREE.InstancedMesh(geo.barkLod0, kit.barkMaterial, caps[e + 1]!);
        bMesh.name = `plane-trees-bark-lod0-${suffix}`;
      }
    }
    lod0Meshes.push(fMesh);
    barkLod0Meshes.push(bMesh);
  }
  const extraLod0Meshes: THREE.InstancedMesh[] = [];
  for (let v = 1; v < slotCount; v++) {
    const f = lod0Meshes[v];
    if (f) extraLod0Meshes.push(f);
    const b = barkLod0Meshes[v];
    if (b) extraLod0Meshes.push(b);
  }

  const allMeshes: THREE.InstancedMesh[] = [
    foliageLod0,
    foliageLod1,
    ...(barkLod0 ? [barkLod0] : []),
    ...(barkLod1 ? [barkLod1] : []),
    ...extraLod0Meshes,
  ];
  for (const mesh of allMeshes) {
    mesh.frustumCulled = false;
    // LOD 分桶变化会重写 instanceMatrix / instanceColor，用动态缓冲提示减少上传开销
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  }
  // 仅 LOD0（lodDistance 90 m 内，2× 于 ±45 m 方向光阴影视锥）进入阴影通道；
  // LOD1 只含 > 90 m 的远树，完全在阴影视锥之外，若也提交会白耗整城远树的阴影视差三角
  const configureShadowContract = (
    f0: THREE.InstancedMesh,
    f1: THREE.InstancedMesh,
    b0: THREE.InstancedMesh | null,
    b1: THREE.InstancedMesh | null,
  ): void => {
    f0.castShadow = castShadow;
    f0.receiveShadow = receiveShadow;
    f1.castShadow = false;
    f1.receiveShadow = receiveShadow;
    if (b0) {
      b0.castShadow = castShadow;
      b0.receiveShadow = receiveShadow;
    }
    if (b1) {
      b1.castShadow = false;
      b1.receiveShadow = receiveShadow;
    }
  };
  configureShadowContract(foliageLod0, foliageLod1, barkLod0, barkLod1);
  // Variant B / C / D 仅 LOD0 网格：与 A 的 LOD0 一样投影（castShadow = true）
  for (let v = 1; v < slotCount; v++) {
    const f = lod0Meshes[v];
    if (f) {
      f.castShadow = castShadow;
      f.receiveShadow = receiveShadow;
    }
    const b = barkLod0Meshes[v];
    if (b) {
      b.castShadow = castShadow;
      b.receiveShadow = receiveShadow;
    }
  }

  const matrices = new Float32Array(count * 16);
  const positions = new Float32Array(count * 2);
  const tints = new Float32Array(count * 3);
  const flags = new Uint8Array(count); // 0 = lod0, 1 = lod1

  // 实例色缓冲按各自容量完整初始化（LOD1 与各变体网格在后续分桶写入时复用）
  _tmpColor.set(0xffffff);
  for (const mesh of allMeshes) mesh.setColorAt(0, _tmpColor);

  // 初始全部放入 LOD0（A / B / C / D 分别写入各自的 LOD0 网格），LOD1 计数置零
  const initSlots = new Int32Array(slotCount);
  for (let i = 0; i < count; i++) {
    const pl = placements[i]!;
    applyPlacementMatrix(pl, _tmpMat);
    _tmpMat.toArray(matrices, i * 16);
    positions[i * 2] = pl.x;
    positions[i * 2 + 1] = pl.z;
    _tmpColor.set(pl.tint ?? 0xffffff);
    tints[i * 3] = _tmpColor.r;
    tints[i * 3 + 1] = _tmpColor.g;
    tints[i * 3 + 2] = _tmpColor.b;
    const v = variantOf[i]!;
    const slot = initSlots[v]!;
    initSlots[v] = slot + 1;
    const fMesh = lod0Meshes[v];
    if (fMesh) {
      copyMatrix16(
        matrices,
        i * 16,
        fMesh.instanceMatrix.array as Float32Array,
        slot * 16,
      );
      fMesh.setColorAt(slot, _tmpColor);
    }
    const bMesh = barkLod0Meshes[v];
    if (bMesh) {
      copyMatrix16(
        matrices,
        i * 16,
        bMesh.instanceMatrix.array as Float32Array,
        slot * 16,
      );
      bMesh.setColorAt(slot, _tmpColor);
    }
  }
  for (const mesh of allMeshes) {
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.instanceMatrix.needsUpdate = true;
  }

  foliageLod0.count = initSlots[0]!;
  foliageLod1.count = 0;
  if (barkLod0) barkLod0.count = initSlots[0]!;
  if (barkLod1) barkLod1.count = 0;
  for (let v = 1; v < slotCount; v++) {
    const cnt = initSlots[v]!;
    const f = lod0Meshes[v];
    if (f) f.count = cnt;
    const b = barkLod0Meshes[v];
    if (b) b.count = cnt;
  }

  const groupMeshes: THREE.Object3D[] = [];
  if (barkLod0) groupMeshes.push(barkLod0);
  groupMeshes.push(foliageLod0);
  for (let v = 1; v < slotCount; v++) {
    const b = barkLod0Meshes[v];
    if (b) groupMeshes.push(b);
    const f = lod0Meshes[v];
    if (f) groupMeshes.push(f);
  }
  if (barkLod1) groupMeshes.push(barkLod1);
  groupMeshes.push(foliageLod1);
  group.add(...groupMeshes);

  let n0 = count;
  let n1 = 0;

  const writeBuckets = (): void => {
    const arrA1 = foliageLod1.instanceMatrix.array as Float32Array;
    const barkArrA1 = barkLod1 ? (barkLod1.instanceMatrix.array as Float32Array) : null;
    const colA1 = foliageLod1.instanceColor?.array as Float32Array | undefined;
    const barkColA1 = barkLod1?.instanceColor?.array as Float32Array | undefined;
    const lod0Arr: Array<Float32Array | null> = [];
    const barkLod0Arr: Array<Float32Array | null> = [];
    const lod0Col: Array<Float32Array | undefined> = [];
    const barkLod0Col: Array<Float32Array | undefined> = [];
    for (let v = 0; v < slotCount; v++) {
      const fm = lod0Meshes[v] ?? null;
      const bm = barkLod0Meshes[v] ?? null;
      lod0Arr.push(fm ? (fm.instanceMatrix.array as Float32Array) : null);
      barkLod0Arr.push(bm ? (bm.instanceMatrix.array as Float32Array) : null);
      lod0Col.push(fm?.instanceColor?.array as Float32Array | undefined);
      barkLod0Col.push(bm?.instanceColor?.array as Float32Array | undefined);
    }
    const putColor = (
      arr: Float32Array | undefined,
      slot: number,
      r: number,
      g: number,
      b: number,
    ): void => {
      if (!arr) return;
      arr[slot * 3] = r;
      arr[slot * 3 + 1] = g;
      arr[slot * 3 + 2] = b;
    };
    const c0 = new Int32Array(slotCount);
    let c1 = 0;
    for (let i = 0; i < count; i++) {
      const tr = tints[i * 3]!;
      const tg = tints[i * 3 + 1]!;
      const tb = tints[i * 3 + 2]!;
      if (flags[i] !== 0) {
        // LOD1 远景（≥ 90 m）：A / B / C / D 全部共用 Variant A 简化几何（单组远景网格）
        const slot = c1++;
        copyMatrix16(matrices, i * 16, arrA1, slot * 16);
        if (barkArrA1) copyMatrix16(matrices, i * 16, barkArrA1, slot * 16);
        putColor(colA1, slot, tr, tg, tb);
        putColor(barkColA1, slot, tr, tg, tb);
        continue;
      }
      const v = variantOf[i]!;
      const slot = c0[v]!;
      c0[v] = slot + 1;
      const arr = lod0Arr[v];
      if (arr) copyMatrix16(matrices, i * 16, arr, slot * 16);
      const bArr = barkLod0Arr[v];
      if (bArr) copyMatrix16(matrices, i * 16, bArr, slot * 16);
      putColor(lod0Col[v], slot, tr, tg, tb);
      putColor(barkLod0Col[v], slot, tr, tg, tb);
    }
    let sum0 = 0;
    for (let v = 0; v < slotCount; v++) sum0 += c0[v]!;
    n0 = sum0;
    n1 = c1;
    foliageLod0.count = c0[0]!;
    foliageLod1.count = c1;
    if (barkLod0) barkLod0.count = c0[0]!;
    if (barkLod1) barkLod1.count = c1;
    for (let v = 1; v < slotCount; v++) {
      const f = lod0Meshes[v];
      if (f) f.count = c0[v]!;
      const b = barkLod0Meshes[v];
      if (b) b.count = c0[v]!;
    }
    for (const mesh of allMeshes) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  };

  let lastCamX = 0;
  let lastCamZ = 0;
  const update = (
    cameraPosition: THREE.Vector3,
    time: number,
    lodDistanceOverride?: number,
  ): void => {
    setTreeBreezeTime(time);
    const dist = lodDistanceOverride ?? lodDistance;
    const d2 = dist * dist;
    // 非有限坐标回退到上次有效相机位置（避免一次坏调用把所有树误判为 LOD0）
    const rawX = cameraPosition.x;
    const rawZ = cameraPosition.z;
    const cx = Number.isFinite(rawX) ? rawX : lastCamX;
    const cz = Number.isFinite(rawZ) ? rawZ : lastCamZ;
    lastCamX = cx;
    lastCamZ = cz;
    // 每次调用都全量扫描全部实例（无节流、无帧跳过、无距离增量缓存）：
    // 相机瞬移到任意新机位（如 Shot 16）后的当帧即可把 ±lodDistance 内的树全部重新归入 LOD0，
    // 并同步写回 A / B / C / D 各变体 LOD0 与共用 LOD1 的 count + instanceMatrix / instanceColor
    //（全部变体在同一次 writeBuckets 中一起切换，dt === 0 同样生效）。
    let changed = false;
    for (let i = 0; i < count; i++) {
      const dx = positions[i * 2]! - cx;
      const dz = positions[i * 2 + 1]! - cz;
      const want = dx * dx + dz * dz > d2 ? 1 : 0;
      if (want !== flags[i]) {
        flags[i] = want;
        changed = true;
      }
    }
    if (changed) writeBuckets();
  };

  let extraActive = 0;
  for (let v = 1; v < slotCount; v++) {
    if ((variantCounts[v] ?? 0) > 0) extraActive++;
  }

  return {
    group,
    lod0: foliageLod0,
    lod1: foliageLod1,
    material: kit.material,
    kit,
    stats: {
      count,
      lod0Triangles: kit.triangles.lod0,
      lod1Triangles: kit.triangles.lod1,
      triangles: count * kit.triangles.lod0,
      // 可见 LOD0 主通道：Variant A 树皮 + 叶簇 2 个 Draw Call；每个活跃额外变体（B/C/D）+1 对（+2）
      drawCalls: 2 + extraActive * 2,
      lodDistance,
    },
    update,
    getBuckets: () => ({ lod0: n0, lod1: n1 }),
    dispose: () => {
      for (const mesh of allMeshes) mesh.dispose();
      group.removeFromParent();
      if (ownsDepthMaterial) depthMaterial.dispose();
      for (const geo of extraGeos) {
        // 变体 LOD0 几何随实例销毁一并释放（外部共享 kit 的调用方只持有 kit.lod0/lod1 等主字段）
        geo.lod0.dispose();
        geo.barkLod0.dispose();
      }
      if (ownsKit) {
        // 内部自建 kit：一并释放几何 / 材质 / 贴图（外部传入共享 kit 时由调用方负责）
        kit.lod0.dispose();
        kit.lod1.dispose();
        kit.barkLod0?.dispose();
        kit.barkLod1?.dispose();
        kit.material.dispose();
      }
    },
    barkLod0: barkLod0 ?? undefined,
    barkLod1: barkLod1 ?? undefined,
    barkMaterial: kit.barkMaterial,
    lod0B: lod0Meshes[1] ?? undefined,
    barkLod0B: barkLod0Meshes[1] ?? undefined,
    lod0C: lod0Meshes[2] ?? undefined,
    barkLod0C: barkLod0Meshes[2] ?? undefined,
    lod0D: lod0Meshes[3] ?? undefined,
    barkLod0D: barkLod0Meshes[3] ?? undefined,
    extraLod0Meshes,
  };
}

// ===========================================================================
// 2. 西支河垂柳（Willow）
// ===========================================================================

export interface WillowKit {
  trunkGeometry: THREE.BufferGeometry;
  curtainGeometry: THREE.BufferGeometry;
  trunkMaterial: THREE.MeshStandardMaterial;
  curtainMaterial: THREE.MeshStandardMaterial;
  /** 柳枝穗贴图（Wave 11：1024² 渐尖柳穗图集，深叶 RGB 扩张 DataTexture） */
  curtainTexture: THREE.Texture | null;
  triangles: { trunk: number; curtain: number; total: number };
  /** 推进微风时间（秒） */
  update(time: number): void;
  /** 新增：柳丝帘片 alpha-cutout 阴影深度材质 */
  curtainDepthMaterial?: THREE.MeshDepthMaterial;
}

export interface WillowOptions {
  kit?: WillowKit;
  breeze?: boolean;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

export interface WillowInstances {
  group: THREE.Group;
  trunkMesh: THREE.InstancedMesh;
  curtainMesh: THREE.InstancedMesh;
  kit: WillowKit;
  stats: TreeStats & { trunkTriangles: number; curtainTriangles: number };
  update(time: number): void;
  dispose(): void;
}

/** 垂柳骨架：略扭曲倾斜的主干 + 6 根伞状拱形主枝 + 12 根下垂副枝（主干与垂帘共用，保证垂帘贴枝） */
interface WillowBoughSpec {
  ang: number;
  dir: THREE.Vector3;
  /** 5 个控制点：p0 分叉基部 → p1 上扬 → p2 拱顶 → p3 拱肩 → p4 下垂梢 */
  points: THREE.Vector3[];
  radii: number[];
}

interface WillowTwigSpec {
  points: THREE.Vector3[];
  radii: number[];
}

interface WillowSkeleton {
  trunkPoints: THREE.Vector3[];
  trunkRadii: number[];
  fork: THREE.Vector3;
  boughs: WillowBoughSpec[];
  twigs: WillowTwigSpec[];
}

function buildWillowSkeleton(): WillowSkeleton {
  const rng = mulberry32(0x7711);
  // 略扭曲、向一侧倾斜的苍老垂柳主干（根颈外扩 → 中段弯折 → 顶部微倾）
  const trunkPoints = [
    new THREE.Vector3(0.0, 0.0, 0.0),
    new THREE.Vector3(0.1, 0.42, 0.07),
    new THREE.Vector3(0.26, 0.92, 0.03),
    new THREE.Vector3(0.32, 1.48, -0.08),
    new THREE.Vector3(0.16, 2.02, 0.04),
    new THREE.Vector3(0.12, 2.52, 0.0),
    new THREE.Vector3(0.16, 3.0, -0.02),
  ];
  const trunkRadii = [0.5, 0.43, 0.36, 0.31, 0.27, 0.23, 0.18];
  const fork = new THREE.Vector3(0.14, 2.66, 0.0);
  const boughs: WillowBoughSpec[] = [];
  const twigs: WillowTwigSpec[] = [];
  const boughCount = 6;
  for (let i = 0; i < boughCount; i++) {
    const ang = (i / boughCount) * Math.PI * 2 + 0.32 + (rng() - 0.5) * 0.3;
    const dir = new THREE.Vector3(Math.cos(ang), 0, Math.sin(ang));
    const reach = 2.66 + rng() * 0.56;
    const rise = 2.36 + rng() * 0.58;
    // Wave 11：10 点平滑伞形拱弧（先陡升到拱顶 → 圆弧外展 → 梢端下垂），细长收尖半径
    const nB = 10;
    const boughPts: THREE.Vector3[] = [];
    for (let j = 0; j < nB; j++) {
      const u = j / (nB - 1);
      const radial = reach * Math.pow(u, 0.9);
      // C¹ 连续伞形拱弧：u=0 分叉 → u≈0.38 拱顶（导数 0）→ u=1 梢端下垂至 0.36×rise（无折角）
      const arch =
        u < 0.38 ? 1 - Math.pow((0.38 - u) / 0.38, 1.7) : 1 - 0.64 * Math.pow((u - 0.38) / 0.62, 1.7);
      boughPts.push(
        new THREE.Vector3(fork.x + dir.x * radial, fork.y + rise * arch, fork.z + dir.z * radial),
      );
    }
    boughs.push({
      ang,
      dir,
      points: boughPts,
      radii: [0.15, 0.135, 0.118, 0.1, 0.082, 0.064, 0.047, 0.033, 0.021, 0.011],
    });
    // 每根主枝 2 根细长下垂副枝（自主枝拱肩 / 外拱段分出），让伞形枝架更繁复
    for (let k = 0; k < 2; k++) {
      const src = boughPts[3 + k]!;
      const subAng = ang + (k === 0 ? 0.52 : -0.46) + (rng() - 0.5) * 0.34;
      const sdir = new THREE.Vector3(Math.cos(subAng), 0, Math.sin(subAng));
      const sLen = 1.0 + rng() * 0.72;
      const s0 = src.clone();
      const s1 = src
        .clone()
        .addScaledVector(sdir, sLen * 0.5)
        .add(new THREE.Vector3(0, 0.1 + rng() * 0.12, 0));
      const s2 = src
        .clone()
        .addScaledVector(sdir, sLen)
        .add(new THREE.Vector3(0, -0.5 - rng() * 0.45, 0));
      twigs.push({ points: [s0, s1, s2], radii: [0.05, 0.028, 0.012] });
    }
  }
  return { trunkPoints, trunkRadii, fork, boughs, twigs };
}

/** 沿伞形主枝按归一化参数 u ∈ [0,1] 采样位置（0 = 分叉基部 → 1 = 下垂枝梢） */
function sampleWillowBough(bough: WillowBoughSpec, u: number): THREE.Vector3 {
  const last = bough.points.length - 1;
  const t = clamp(u, 0, 1) * last;
  const seg = Math.min(last - 1, Math.floor(t));
  const f = t - seg;
  const p0 = bough.points[seg]!;
  const p1 = bough.points[seg + 1]!;
  // Catmull-Rom 风格平滑插值（利用相邻控制点）→ 挂点严格落在平滑曲线上
  const pm = bough.points[Math.max(0, seg - 1)]!;
  const pn = bough.points[Math.min(last, seg + 2)]!;
  const t2 = f * f;
  const t3 = t2 * f;
  return new THREE.Vector3(
    0.5 *
      (2 * p0.x +
        (-pm.x + p1.x) * f +
        (2 * pm.x - 5 * p0.x + 4 * p1.x - pn.x) * t2 +
        (-pm.x + 3 * p0.x - 3 * p1.x + pn.x) * t3),
    0.5 *
      (2 * p0.y +
        (-pm.y + p1.y) * f +
        (2 * pm.y - 5 * p0.y + 4 * p1.y - pn.y) * t2 +
        (-pm.y + 3 * p0.y - 3 * p1.y + pn.y) * t3),
    0.5 *
      (2 * p0.z +
        (-pm.z + p1.z) * f +
        (2 * pm.z - 5 * p0.z + 4 * p1.z - pn.z) * t2 +
        (-pm.z + 3 * p0.z - 3 * p1.z + pn.z) * t3),
  );
}

function buildWillowTrunk(): THREE.BufferGeometry {
  const skel = buildWillowSkeleton();
  const b = new GeoBuilder();
  const barkTint = (p: THREE.Vector3): RGB => {
    const base = p.y < 0.8 ? 0.74 + 0.26 * (p.y / 0.8) : 1.0;
    const v = 0.93 + 0.07 * Math.sin(p.y * 5.3 + p.x * 8.1 + p.z * 4.7);
    const k = base * v;
    return [k * 1.03, k * 0.99, k * 0.93];
  };

  // 略扭曲倾斜主干（7 点 × 6 边 = 72 tris），根颈外扩 0.5 m 咬合河岸土面
  b.addTube(skel.trunkPoints, skel.trunkRadii, 6, barkTint, {
    uRepeat: 2,
    vStart: 0,
    vEnd: 1,
  });

  // 6 根伞状拱形主枝（7 环 × 3 边 = 36 tris/根，平滑弧形）：先上扬 → 拱顶 → 外拱肩部 → 梢端下垂
  for (let i = 0; i < skel.boughs.length; i++) {
    const bough = skel.boughs[i]!;
    b.addTube(bough.points, bough.radii, 3, barkTint, {
      uRepeat: 1,
      vStart: (i * 0.17) % 1,
      vEnd: Math.min(1, (i * 0.17) % 1 + 0.68),
    });
  }
  // 12 根细长下垂副枝（3 环 × 3 边 = 12 tris/根）
  for (let i = 0; i < skel.twigs.length; i++) {
    const twig = skel.twigs[i]!;
    b.addTube(twig.points, twig.radii, 3, barkTint, {
      uRepeat: 1,
      vStart: (i * 0.13) % 1,
      vEnd: Math.min(1, (i * 0.13) % 1 + 0.5),
    });
  }

  return b.toGeometry();
}

/**
 * Wave 11：多方位渐尖下垂柳枝穗（42 条：6 根主枝 × 6 个挂点 + 6 条冠心补垂）。
 * 每条柳穗 5 排顶点 × 2 列（8 tris）：顶部窄茎贴附在拱形主枝 / 副枝上 → 肩部外弯加宽 →
 * 中段自然垂落 → 末梢收束为细尖（widthFrac 0.10 → 0.82 → 0.05），带轻微 3D 滚转（roll）
 * 与随机翻转 U，俯视 / 侧视都不再是平行矩形板。uv.y：0 顶端 → 1 末端。
 */
function buildWillowCurtains(): THREE.BufferGeometry {
  const skel = buildWillowSkeleton();
  const rng = mulberry32(0x5722);
  const b = new GeoBuilder();
  const rows = 5;
  const rowF = [0.0, 0.13, 0.34, 0.68, 1.0];
  const rowOut = [0.0, 0.16, 0.34, 0.3, 0.24];
  const widthFrac = [0.04, 0.62, 0.82, 0.58, 0.04];

  const addRibbon = (
    top: THREE.Vector3,
    dir: THREE.Vector3,
    out: number,
    dropLen: number,
    width: number,
    roll: number,
    phase: number,
    warmShift: number,
    flipU: boolean,
  ): void => {
    const tx = -dir.z;
    const tz = dir.x;
    const cr = Math.cos(roll);
    const sr = Math.sin(roll);
    const nl = Math.hypot(dir.x * 0.62, 0.78, dir.z * 0.62) || 1;
    const nx = (dir.x * 0.62) / nl;
    const ny = 0.78 / nl;
    const nz = (dir.z * 0.62) / nl;
    // 宽度轴 = 切向 × cos(roll) + 竖直 × sin(roll) → 每片柳穗有轻微 3D 滚转，打破平板朝向
    const wx = tx * cr;
    const wy = sr;
    const wz = tz * cr;
    const verts: number[] = [];
    for (let r = 0; r < rows; r++) {
      const f = rowF[r]!;
      // 肩部一行略上拱（沿拱形主枝向外舒展），随后自然下垂
      const y = top.y + (r === 1 ? 0.1 : r === 2 ? 0.04 : 0) - dropLen * f;
      const outward = rowOut[r]! * out;
      const bx = top.x + dir.x * outward;
      const bz = top.z + dir.z * outward;
      // 顶亮底暗 AO（压蓝提绿，保持垂柳浓绿垂丝层次）+ 每条柳穗轻微色相差异
      const shade = 0.93 - 0.15 * f + warmShift * 0.04;
      const warm = 0.95 + 0.07 * (1 - f) + warmShift * 0.05;
      const color: RGB = [shade * warm * 0.93, shade, shade * 0.85];
      const aux: FoliageAux = [Math.pow(f, 1.28), phase, 0.72 + 0.28 * f];
      const hw = width * 0.5 * widthFrac[r]!;
      for (let s = 0; s < 2; s++) {
        const side = s === 0 ? -1 : 1;
        const vx = bx + wx * side * hw;
        const vy = y + wy * side * hw;
        const vz = bz + wz * side * hw;
        const u = flipU ? (s === 0 ? 1 : 0) : s;
        verts.push(b.vertex(vx, vy, vz, nx, ny, nz, color, u, f, aux));
      }
    }
    for (let r = 0; r < rows - 1; r++) {
      const a = verts[r * 2]!;
      const bb = verts[r * 2 + 1]!;
      const c = verts[(r + 1) * 2]!;
      const d = verts[(r + 1) * 2 + 1]!;
      // 外向绕序：正面法线与顶点法线同向（外侧受太阳直射），避免外侧被当成背面
      b.idx.push(a, bb, c, bb, d, c);
    }
  };

  // 6 根伞形主枝上各 6 个挂点（u 0.36 → 0.965）：拱顶内侧短穗 → 拱肩中长穗 → 外侧梢端最长垂穗（长度错落）
  for (let bi = 0; bi < skel.boughs.length; bi++) {
    const bough = skel.boughs[bi]!;
    const attachUs = [0.36, 0.48, 0.6, 0.72, 0.84, 0.965];
    for (let k = 0; k < attachUs.length; k++) {
      const u = attachUs[k]! + (rng() - 0.5) * 0.03;
      const p = sampleWillowBough(bough, u);
      // 多方位：绕主干方位再随机偏转 ±0.22 rad
      const ang = bough.ang + (rng() - 0.5) * 0.44;
      const dir = new THREE.Vector3(Math.cos(ang), 0, Math.sin(ang));
      const out = 0.22 + k * 0.05 + rng() * 0.14;
      const baseLen =
        k < 2 ? 2.2 + rng() * 0.65 : k < 4 ? 2.9 + rng() * 0.75 : 3.4 + rng() * 0.95;
      const dropLen = clamp(baseLen, 1.9, Math.max(1.9, p.y - 0.6));
      const width = (k < 2 ? 1.48 : 1.66) + rng() * 0.32;
      const roll = (rng() - 0.5) * 0.58;
      const top = p.clone().add(new THREE.Vector3(-dir.x * 0.06, -0.03, -dir.z * 0.06));
      addRibbon(top, dir, out, dropLen, width, roll, rng(), bi % 2 === 0 ? 0.6 : -0.5, rng() < 0.5);
    }
  }
  // 6 条冠心短垂穗（遮挡主干分叉口与伞顶内圈，让伞形冠心同样垂丝繁密）
  for (let k = 0; k < 6; k++) {
    const ang = (k / 6) * Math.PI * 2 + 0.55 + (rng() - 0.5) * 0.4;
    const dir = new THREE.Vector3(Math.cos(ang), 0, Math.sin(ang));
    const top = new THREE.Vector3(
      skel.fork.x + dir.x * (0.46 + rng() * 0.32),
      skel.fork.y + 1.95 + rng() * 0.5,
      skel.fork.z + dir.z * (0.46 + rng() * 0.32),
    );
    const dropLen = clamp(2.0 + rng() * 0.85, 1.85, top.y - 0.64);
    addRibbon(
      top,
      dir,
      0.24,
      dropLen,
      1.38 + rng() * 0.3,
      (rng() - 0.5) * 0.4,
      rng(),
      -0.4,
      rng() < 0.5,
    );
  }

  return b.toGeometry();
}

/** 构建垂柳 kit：略扭曲倾斜树皮主干 + 6 根伞状拱形主枝 + 12 根下垂副枝，配 42 条渐尖下垂柳枝穗材质（微风 / 逆光 / alpha-cutout 阴影） */
export function createWillowKit(options: { breeze?: boolean } = {}): WillowKit {
  const trunkGeometry = buildWillowTrunk();
  const curtainGeometry = buildWillowCurtains();
  const texture = createWillowCurtainTexture();
  const barkTexture = createWillowBarkTexture();
  const breeze = options.breeze !== false;

  const trunkMaterial = new THREE.MeshStandardMaterial({
    map: barkTexture,
    vertexColors: true,
    roughness: 0.95,
    metalness: 0,
  });
  // 兼容只 dispose trunkMaterial 的调用方：联动释放柳树皮贴图
  const baseTrunkDispose = trunkMaterial.dispose.bind(trunkMaterial);
  trunkMaterial.dispose = () => {
    baseTrunkDispose();
    barkTexture?.dispose();
  };

  const curtain = createFoliageMaterial({
    texture,
    breeze,
    mode: 'curtain',
    swayAmp: 0.26,
    heightStart: 0,
    heightSpan: 1,
    flutterAmp: 0.018,
    translucency: 0.3,
    roughness: 0.9,
    envScale: 0.6,
    hemiFill: 0.3,
    alphaToCoverage: false,
    cacheKey: breeze ? 'yutai-willow-foliage-v6-breeze' : 'yutai-willow-foliage-v6-still',
  });
  const curtainMaterial = curtain.material;
  const curtainDepthMaterial = createFoliageDepthMaterial(texture);
  const baseCurtainDispose = curtainMaterial.dispose.bind(curtainMaterial);
  curtainMaterial.dispose = () => {
    baseCurtainDispose();
    curtainDepthMaterial.dispose();
  };

  const trunkTris = geometryTriangles(trunkGeometry);
  const curtainTris = geometryTriangles(curtainGeometry);

  return {
    trunkGeometry,
    curtainGeometry,
    trunkMaterial,
    curtainMaterial,
    curtainTexture: texture,
    triangles: {
      trunk: trunkTris,
      curtain: curtainTris,
      total: trunkTris + curtainTris,
    },
    update(time: number): void {
      curtain.uniform.value = time;
    },
    curtainDepthMaterial,
  };
}

/**
 * 垂柳实例集：主干（伞状主枝 + 副枝）与 42 条下垂柳枝穗各一个 InstancedMesh（共享同一组实例矩阵），共 2 个 Draw Call。
 * 帘片带 alpha-cutout customDepthMaterial，可在阴影贴图中投下斑驳柳丝影。
 */
export function createWillowInstances(
  placements: TreePlacement[],
  options: WillowOptions = {},
): WillowInstances {
  const ownsKit = !options.kit;
  const kit =
    options.kit ??
    createWillowKit({ breeze: options.breeze });
  const count = placements.length;
  const capacity = Math.max(1, count);
  const castShadow = options.castShadow ?? false;
  const receiveShadow = options.receiveShadow ?? false;

  const group = new THREE.Group();
  group.name = 'willows';

  const trunkMesh = new THREE.InstancedMesh(
    kit.trunkGeometry,
    kit.trunkMaterial,
    capacity,
  );
  const curtainMesh = new THREE.InstancedMesh(
    kit.curtainGeometry,
    kit.curtainMaterial,
    capacity,
  );
  trunkMesh.name = 'willow-trunks';
  curtainMesh.name = 'willow-curtains';
  trunkMesh.frustumCulled = false;
  curtainMesh.frustumCulled = false;
  trunkMesh.castShadow = castShadow;
  trunkMesh.receiveShadow = receiveShadow;
  curtainMesh.castShadow = castShadow;
  curtainMesh.receiveShadow = receiveShadow;
  const ownsDepthMaterial = !kit.curtainDepthMaterial;
  const curtainDepthMaterial =
    kit.curtainDepthMaterial ??
    createFoliageDepthMaterial(kit.curtainTexture ?? kit.curtainMaterial.map ?? null);
  curtainMesh.customDepthMaterial = curtainDepthMaterial;

  for (let i = 0; i < count; i++) {
    const pl = placements[i]!;
    applyPlacementMatrix(pl, _tmpMat);
    trunkMesh.setMatrixAt(i, _tmpMat);
    curtainMesh.setMatrixAt(i, _tmpMat);
    _tmpColor.set(pl.tint ?? 0xffffff);
    trunkMesh.setColorAt(i, _tmpColor);
    curtainMesh.setColorAt(i, _tmpColor);
  }
  trunkMesh.count = count;
  curtainMesh.count = count;
  trunkMesh.instanceMatrix.needsUpdate = true;
  curtainMesh.instanceMatrix.needsUpdate = true;
  if (trunkMesh.instanceColor) trunkMesh.instanceColor.needsUpdate = true;
  if (curtainMesh.instanceColor) curtainMesh.instanceColor.needsUpdate = true;

  group.add(trunkMesh, curtainMesh);

  return {
    group,
    trunkMesh,
    curtainMesh,
    kit,
    stats: {
      count,
      trunkTriangles: kit.triangles.trunk,
      curtainTriangles: kit.triangles.curtain,
      triangles: count * kit.triangles.total,
      drawCalls: 2,
    },
    update(time: number): void {
      kit.update(time);
    },
    dispose: () => {
      trunkMesh.dispose();
      curtainMesh.dispose();
      group.removeFromParent();
      if (ownsDepthMaterial) curtainDepthMaterial.dispose();
      if (ownsKit) {
        // 内部自建 kit：一并释放几何 / 材质 / 贴图（外部传入共享 kit 时由调用方负责）
        kit.trunkGeometry.dispose();
        kit.curtainGeometry.dispose();
        kit.trunkMaterial.dispose();
        kit.curtainMaterial.dispose();
        kit.curtainTexture?.dispose();
      }
    },
  };
}

// ===========================================================================
// 3. 城郊白杨防护林（Poplar）
// ===========================================================================

export interface PoplarKit {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
  triangles: number;
  /** 新增：alpha-cutout 阴影深度材质与图集贴图（Wave 11：1024×2048 DataTexture，深叶 RGB 扩张） */
  depthMaterial?: THREE.MeshDepthMaterial;
  texture?: THREE.Texture | null;
}

export interface PoplarInstances {
  group: THREE.Group;
  mesh: THREE.InstancedMesh;
  kit: PoplarKit;
  stats: TreeStats;
  dispose(): void;
}

function buildPoplarGeometry(): THREE.BufferGeometry {
  const b = new GeoBuilder();
  const rng = mulberry32(0x9013);

  const barkTint = (p: THREE.Vector3): RGB => {
    const base = p.y < 0.8 ? 0.78 + 0.22 * (p.y / 0.8) : 1.0;
    const k = base * (0.96 + 0.04 * Math.sin(p.y * 4.7 + p.x * 6.1));
    return [k, k, k * 0.985];
  };

  // 浅色树干：UV 落在图集下半幅树皮区（v ∈ [0.52, 0.98]）；3 环 × 4 边 = 16 tris
  b.addTube(
    [
      new THREE.Vector3(0.0, 0.0, 0.0),
      new THREE.Vector3(0.04, 1.9, 0.02),
      new THREE.Vector3(0.0, 4.0, 0.0),
    ],
    [0.17, 0.13, 0.09],
    4,
    barkTint,
    { uRepeat: 1, vStart: 0.52, vEnd: 0.98 },
  );

  // Wave 11：柱状多层叶簇（7 层错落轮生环 × 3 张 60° 交叉卡 + 5 张错位侧枝簇梢 + 1 张顶尖卡
  // = 27 张卡 = 54 tris + 树干 16 = 70 tris）：取代旧版 5 层 × 2 卡（24 tris）的刻板锥形——
  // 层间半径 / 高度 / 偏航 / 偏心漂移全部错动，每层 3 张交叉卡成环（最大视角间隔 60°），
  // 形成蓬松、非对称、层叠簇生的柱状白杨冠（Shot 16 地平线林带不再统一刻面 / 重复）。
  interface PoplarLevel {
    y: number;
    halfW: number;
    halfH: number;
    yaw: number;
    driftX: number;
    driftZ: number;
  }
  const levels: PoplarLevel[] = [
    { y: 3.75, halfW: 1.12, halfH: 1.45, yaw: 0.15, driftX: 0.06, driftZ: -0.04 },
    { y: 4.85, halfW: 1.24, halfH: 1.5, yaw: 0.72, driftX: -0.08, driftZ: 0.05 },
    { y: 5.95, halfW: 1.12, halfH: 1.45, yaw: 1.3, driftX: 0.05, driftZ: 0.07 },
    { y: 7.02, halfW: 0.98, halfH: 1.4, yaw: 1.95, driftX: -0.05, driftZ: -0.06 },
    { y: 8.05, halfW: 0.82, halfH: 1.3, yaw: 2.6, driftX: 0.07, driftZ: -0.03 },
    { y: 8.9, halfW: 0.64, halfH: 1.15, yaw: 3.25, driftX: -0.04, driftZ: 0.04 },
    { y: 9.52, halfW: 0.42, halfH: 0.82, yaw: 3.9, driftX: 0.03, driftZ: 0.02 },
  ];
  const cardsPerLevel = 3;

  const addPoplarCard = (
    center: THREE.Vector3,
    yaw: number,
    halfW: number,
    halfH: number,
    tilt: number,
    phase: number,
  ): void => {
    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const cardNormal = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
    const up = new THREE.Vector3(0, 1, 0).addScaledVector(cardNormal, tilt).normalize();
    b.addLeafCard({
      center,
      right,
      up,
      normal: cardNormal,
      width: halfW * 2,
      height: halfH * 2,
      twist: (rng() - 0.5) * 0.24,
      uvRect: [0, 0, 1, 0.5],
      corner: (_u, v, world) => {
        const nrm = new THREE.Vector3(
          world.x * 1.0 + cardNormal.x * 0.32,
          0.62 + (world.y - 6.5) * 0.055,
          world.z * 1.0 + cardNormal.z * 0.32,
        );
        if (nrm.lengthSq() < 1e-6) nrm.set(0, 1, 0);
        nrm.y = Math.max(nrm.y, 0.2);
        nrm.normalize();
        const h = clamp((world.y - 3.0) / 7.0, 0, 1);
        const upness = 1 - v;
        const ao = clamp(0.66 + 0.38 * h + 0.08 * (upness - 0.5), 0.6, 1.08);
        const warm = h;
        const color: RGB = [
          clamp(ao * (0.93 + 0.1 * warm), 0, 1.12),
          clamp(ao, 0, 1.1),
          clamp(ao * (0.98 - 0.09 * warm), 0, 1.1),
        ];
        const aux: FoliageAux = [0.35 + 0.35 * h, phase, 0.62 + 0.3 * h];
        return { color, normal: nrm, aux };
      },
    });
  };

  const phaseBase = rng();
  for (let li = 0; li < levels.length; li++) {
    const lv = levels[li]!;
    for (let k = 0; k < cardsPerLevel; k++) {
      const yaw = lv.yaw + k * (Math.PI / 3);
      const tilt = (k === 1 ? -1 : 1) * (0.06 + rng() * 0.06);
      const cx = lv.driftX + (rng() - 0.5) * 0.14;
      const cz = lv.driftZ + (rng() - 0.5) * 0.14;
      const sizeJit = 0.92 + rng() * 0.16;
      addPoplarCard(
        new THREE.Vector3(cx, lv.y + (rng() - 0.5) * 0.12, cz),
        yaw,
        lv.halfW * sizeJit,
        lv.halfH * sizeJit,
        tilt,
        (phaseBase + li * 0.11 + k * 0.05) % 1,
      );
    }
  }
  // 5 张错位侧枝簇梢（staggered tufts）：打破对称圆锥轮廓，让林带每株轮廓略有不同
  const poplarTufts: Array<[number, number, number, number, number, number]> = [
    // [y, dx, dz, halfW, halfH, yaw]
    [4.3, 0.34, -0.26, 0.94, 1.42, 0.42],
    [5.4, -0.36, 0.22, 0.9, 1.5, 1.2],
    [6.55, 0.24, 0.34, 0.82, 1.38, 2.1],
    [7.6, -0.28, -0.26, 0.74, 1.26, 2.85],
    [8.5, 0.18, 0.16, 0.6, 1.05, 3.6],
  ];
  for (let t = 0; t < poplarTufts.length; t++) {
    const tuft = poplarTufts[t]!;
    addPoplarCard(
      new THREE.Vector3(tuft[1], tuft[0], tuft[2]),
      tuft[5],
      tuft[3],
      tuft[4],
      t % 2 === 0 ? 0.1 : -0.1,
      (phaseBase + 0.61 + t * 0.09) % 1,
    );
  }
  // 顶尖细长梢卡
  addPoplarCard(
    new THREE.Vector3(0.01, 10.08, 0.02),
    0.8,
    0.26,
    0.62,
    0.04,
    (phaseBase + 0.97) % 1,
  );

  return b.toGeometry();
}

/** 构建白杨共享 kit（远景缓冲环用，单材质图集，极低面数） */
export function createPoplarKit(): PoplarKit {
  const geometry = buildPoplarGeometry();
  const texture = createPoplarAtlasTexture();
  const foliage = createFoliageMaterial({
    texture,
    breeze: false,
    mode: 'crown',
    swayAmp: 0,
    heightStart: 0,
    heightSpan: 1,
    flutterAmp: 0,
    translucency: 0.3,
    roughness: 0.92,
    envScale: 0.55,
    hemiFill: 0.24,
    // Wave 12：城郊毛白杨行道树干石灰涂白 + 砖红防虫环（叶卡 y ≥ 2.2 m，不受影响）
    trunkLimewash: true,
    cacheKey: 'yutai-poplar-foliage-v6',
  });
  const material = foliage.material;
  const depthMaterial = createFoliageDepthMaterial(texture);
  const baseDispose = material.dispose.bind(material);
  material.dispose = () => {
    baseDispose();
    depthMaterial.dispose();
    texture?.dispose();
  };
  return {
    geometry,
    material,
    triangles: geometryTriangles(geometry),
    depthMaterial,
    texture,
  };
}

/** 白杨实例集：1 个 InstancedMesh / Draw Call（带 alpha-cutout 阴影深度材质） */
export function createPoplarInstances(
  placements: TreePlacement[],
  options: { kit?: PoplarKit; castShadow?: boolean; receiveShadow?: boolean } = {},
): PoplarInstances {
  const ownsKit = !options.kit;
  const kit = options.kit ?? createPoplarKit();
  const count = placements.length;
  const capacity = Math.max(1, count);
  const group = new THREE.Group();
  group.name = 'poplars';
  const mesh = new THREE.InstancedMesh(kit.geometry, kit.material, capacity);
  mesh.name = 'poplar-instances';
  mesh.frustumCulled = false;
  mesh.castShadow = options.castShadow ?? false;
  mesh.receiveShadow = options.receiveShadow ?? false;
  const ownsDepthMaterial = !kit.depthMaterial;
  const depthMaterial =
    kit.depthMaterial ??
    createFoliageDepthMaterial(kit.texture ?? kit.material.map ?? null);
  mesh.customDepthMaterial = depthMaterial;

  for (let i = 0; i < count; i++) {
    const pl = placements[i]!;
    applyPlacementMatrix(pl, _tmpMat);
    mesh.setMatrixAt(i, _tmpMat);
    _tmpColor.set(pl.tint ?? 0xffffff);
    mesh.setColorAt(i, _tmpColor);
  }
  mesh.count = count;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  group.add(mesh);

  return {
    group,
    mesh,
    kit,
    stats: {
      count,
      triangles: count * kit.triangles,
      drawCalls: 1,
    },
    dispose: () => {
      mesh.dispose();
      group.removeFromParent();
      if (ownsDepthMaterial) depthMaterial.dispose();
      if (ownsKit) {
        // 内部自建 kit：一并释放几何 / 材质 / 贴图（外部传入共享 kit 时由调用方负责）
        kit.geometry.dispose();
        kit.material.dispose();
      }
    },
  };
}

// ===========================================================================
// 4. 路侧黄杨绿篱（Boxwood Hedges）
// ===========================================================================

/** 绿篱标准模块尺寸（米）：长 2.5（本地 +X）× 宽 0.85（本地 Z）× 高 0.75（本地 Y）。 */
export const HEDGE_MODULE_LENGTH = 2.5;
export const HEDGE_MODULE_WIDTH = 0.85;
export const HEDGE_MODULE_HEIGHT = 0.75;

export interface RoadsideHedgeKit {
  geometry: THREE.BufferGeometry;
  /** 组 0：绿篱本体（圆角倒角体，不透明黄杨表面贴图材质） */
  bodyMaterial: THREE.MeshStandardMaterial;
  /** 组 1：顶部/侧面/端部 alpha-tested 叶簇（微风 + 逆光透射） */
  tuftMaterial: THREE.MeshStandardMaterial;
  surfaceTexture: THREE.CanvasTexture | null;
  /** 叶簇贴图（Wave 11：1024² DataTexture，深叶 RGB 扩张） */
  leafTexture: THREE.Texture | null;
  triangles: number;
}

export interface RoadsideHedgeOptions {
  /** 复用已有 kit（几何/材质/贴图共享） */
  kit?: RoadsideHedgeKit;
  castShadow?: boolean;
  receiveShadow?: boolean;
  /** 覆盖 InstancedMesh 名称（默认 'roadside-hedges'） */
  name?: string;
}

/** 构建绿篱模块几何：圆角倒角本体（28 tris）+ 11 张突出叶簇卡（22 tris，共 50 tris）。 */
function buildHedgeGeometry(): THREE.BufferGeometry {
  const b = new GeoBuilder();
  const rng = mulberry32(0xb0d6);
  const halfLen = HEDGE_MODULE_LENGTH * 0.5;
  const halfWid = HEDGE_MODULE_WIDTH * 0.5;
  const height = HEDGE_MODULE_HEIGHT;

  const bodyColor = (x: number, y: number): RGB => {
    const h = clamp(y / height, 0, 1);
    const ao = clamp(0.72 + 0.32 * h + 0.035 * Math.sin(x * 3.1 + y * 5.7), 0.68, 1.08);
    return [ao * 0.98, ao, ao * 0.93];
  };

  // --- 组 0：圆角倒角绿篱本体 ---
  const bodyIndexStart = b.idx.length;
  // 截面轮廓（z, y）：右底 → 右侧 → 右肩 → 左肩 → 左侧 → 左底
  const profile: Array<[number, number]> = [
    [halfWid, 0],
    [halfWid, 0.46],
    [halfWid * 0.7, 0.68],
    [-halfWid * 0.7, 0.68],
    [-halfWid, 0.46],
    [-halfWid, 0],
  ];
  const arc: number[] = [0];
  for (let i = 1; i < profile.length; i++) {
    arc.push(
      arc[i - 1]! +
        Math.hypot(profile[i]![0] - profile[i - 1]![0], profile[i]![1] - profile[i - 1]![1]),
    );
  }
  // 截面法线（(z,y) 平面内切向 (dy, dz) → 外向法线 (-dz, dy)）
  const profileNormals: Array<[number, number]> = [];
  for (let i = 0; i < profile.length; i++) {
    const prev = profile[Math.max(0, i - 1)]!;
    const next = profile[Math.min(profile.length - 1, i + 1)]!;
    const dy = next[1] - prev[1];
    const dz = next[0] - prev[0];
    const l = Math.hypot(dy, dz) || 1;
    profileNormals.push([-dz / l, dy / l]);
  }

  // 三圈截面（两端略收、中部微鼓，形成有机圆润感）
  const ringX = [-halfLen * 1.0, 0, halfLen * 1.0];
  const ringScale: Array<[number, number]> = [
    [0.97, 0.97],
    [1.03, 1.03],
    [0.97, 0.97],
  ];
  const ringVerts: number[][] = [];
  for (let r = 0; r < ringX.length; r++) {
    const x = ringX[r]!;
    const [zs, ys] = ringScale[r]!;
    const ring: number[] = [];
    for (let i = 0; i < profile.length; i++) {
      const pz = profile[i]![0] * zs;
      const py = profile[i]![1] * ys;
      const [nz, ny] = profileNormals[i]!;
      const color = bodyColor(x, py);
      const u = (x + halfLen) * 0.85;
      const v = arc[i]! * 1.15;
      ring.push(b.vertex(x, py, pz, 0, ny, nz, color, u, v));
    }
    ringVerts.push(ring);
  }
  for (let r = 0; r < ringX.length - 1; r++) {
    for (let i = 0; i < profile.length - 1; i++) {
      const a = ringVerts[r]![i]!;
      const bb = ringVerts[r + 1]![i]!;
      const c = ringVerts[r + 1]![i + 1]!;
      const d = ringVerts[r]![i + 1]!;
      b.idx.push(a, bb, c, a, c, d);
    }
  }

  // 两端封口（各 4 tris）
  const addCap = (x: number, sign: 1 | -1, zs: number, ys: number): void => {
    const capRing = profile.map((p) => [p[0] * zs, p[1] * ys] as [number, number]);
    const capVerts: number[] = [];
    for (const [pz, py] of capRing) {
      const color = bodyColor(x, py);
      const u = (pz + halfWid) * 1.15;
      const v = py * 1.15;
      capVerts.push(b.vertex(x, py, pz, sign, 0, 0, color, u, v));
    }
    const triOrder = sign === 1 ? [0, 2, 1, 0, 3, 2, 0, 4, 3, 0, 5, 4] : [0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 5];
    for (const idx of triOrder) b.idx.push(capVerts[idx]!);
  };
  addCap(ringX[0]!, -1, ringScale[0]![0], ringScale[0]![1]);
  addCap(ringX[2]!, 1, ringScale[2]![0], ringScale[2]![1]);
  const bodyIndexCount = b.idx.length - bodyIndexStart;
  b.addGroup(bodyIndexStart, bodyIndexCount, 0);

  // --- 组 1：顶部 / 侧面 / 端部 alpha-tested 叶簇卡 ---
  const tuftIndexStart = b.idx.length;

  const addHedgeTuft = (
    center: THREE.Vector3,
    right: THREE.Vector3,
    up: THREE.Vector3,
    normal: THREE.Vector3,
    width: number,
    heightSize: number,
    sway: number,
    phase: number,
  ): void => {
    b.addLeafCard({
      center,
      right: right.clone().normalize(),
      up: up.clone().normalize(),
      normal: normal.clone().normalize(),
      width,
      height: heightSize,
      twist: (rng() - 0.5) * 0.18,
      corner: (_u, v, world) => {
        const nrm = normal
          .clone()
          .normalize()
          .multiplyScalar(0.75)
          .addScaledVector(UP_VEC, 0.45);
        if (nrm.lengthSq() < 1e-6) nrm.set(0, 1, 0);
        nrm.normalize();
        const h = clamp(world.y / (height + 0.35), 0, 1);
        const upness = 1 - v;
        const ao = clamp(0.82 + 0.24 * h + 0.08 * (upness - 0.5), 0.72, 1.12);
        const color: RGB = [
          clamp(ao * 0.96, 0, 1.15),
          clamp(ao, 0, 1.14),
          clamp(ao * 0.88, 0, 1.1),
        ];
        const aux: FoliageAux = [sway, phase, 0.55 + 0.28 * h];
        return { color, normal: nrm, aux };
      },
    });
  };

  // 顶部一排叶簇（5 张，交错朝向）
  const topXs = [-0.95, -0.48, 0.0, 0.48, 0.95];
  const topYaws = [-0.5, 0.35, -0.15, 0.5, -0.38];
  for (let i = 0; i < topXs.length; i++) {
    const x = topXs[i]!;
    const yaw = topYaws[i]! + (rng() - 0.5) * 0.2;
    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const normal = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
    const tilt = (rng() - 0.5) * 0.35;
    const up = new THREE.Vector3(0, 1, 0).addScaledVector(normal, tilt).normalize();
    addHedgeTuft(
      new THREE.Vector3(x + (rng() - 0.5) * 0.1, 0.64 + rng() * 0.05, (rng() - 0.5) * 0.16),
      right,
      up,
      normal,
      1.05 + rng() * 0.12,
      0.66 + rng() * 0.1,
      0.16 + rng() * 0.08,
      rng(),
    );
  }

  // 两侧各 2 张叶簇（贴合侧面，微微外倾）
  for (const side of [-1, 1] as const) {
    for (const x of [-0.62, 0.62]) {
      const right = new THREE.Vector3(1, 0, side * 0.08).normalize();
      const normal = new THREE.Vector3(0, 0.1, side).normalize();
      const up = new THREE.Vector3(0, 1, 0).addScaledVector(normal, -0.12).normalize();
      addHedgeTuft(
        new THREE.Vector3(x + (rng() - 0.5) * 0.1, 0.38 + (rng() - 0.5) * 0.05, side * (halfWid + 0.015)),
        right,
        up,
        normal,
        1.15 + rng() * 0.1,
        0.62 + rng() * 0.08,
        0.12 + rng() * 0.06,
        rng(),
      );
    }
  }

  // 两端各 1 张叶簇
  for (const endSign of [-1, 1] as const) {
    const right = new THREE.Vector3(0, 0, endSign).normalize();
    const normal = new THREE.Vector3(endSign, 0.05, 0).normalize();
    const up = new THREE.Vector3(0, 1, 0);
    addHedgeTuft(
      new THREE.Vector3(endSign * (halfLen + 0.02), 0.4, (rng() - 0.5) * 0.08),
      right,
      up,
      normal,
      0.86 + rng() * 0.08,
      0.62 + rng() * 0.08,
      0.12 + rng() * 0.05,
      rng(),
    );
  }

  b.addGroup(tuftIndexStart, b.idx.length - tuftIndexStart, 1);

  return b.toGeometry();
}

/** 构建路侧绿篱共享 kit（本体不透明黄杨材质 + 叶簇 alpha-test 材质） */
export function createRoadsideHedgeKit(): RoadsideHedgeKit {
  const surfaceTexture = createBoxwoodSurfaceTexture();
  const leafTexture = createBoxwoodSprayTexture();
  const geometry = buildHedgeGeometry();

  const bodyMaterial = new THREE.MeshStandardMaterial({
    map: surfaceTexture,
    vertexColors: true,
    roughness: 0.9,
    metalness: 0,
  });
  const tuft = createFoliageMaterial({
    texture: leafTexture,
    breeze: true,
    mode: 'hedge',
    swayAmp: 0,
    heightStart: 0,
    heightSpan: 1,
    flutterAmp: 0.022,
    translucency: 0.3,
    roughness: 0.9,
    envScale: 0.85,
    hemiFill: 0.18,
    cacheKey: 'yutai-boxwood-hedge-foliage-v6-breeze',
  });
  const tuftMaterial = tuft.material;

  // 兼容旧调用方逐材质 dispose：联动清理贴图与配套材质
  const baseBodyDispose = bodyMaterial.dispose.bind(bodyMaterial);
  bodyMaterial.dispose = () => {
    baseBodyDispose();
    surfaceTexture?.dispose();
  };
  const baseTuftDispose = tuftMaterial.dispose.bind(tuftMaterial);
  tuftMaterial.dispose = () => {
    baseTuftDispose();
    leafTexture?.dispose();
  };

  return {
    geometry,
    bodyMaterial,
    tuftMaterial,
    surfaceTexture,
    leafTexture,
    triangles: geometryTriangles(geometry),
  };
}

/**
 * 创建路侧绿篱实例集：返回**单个**批处理 `InstancedMesh`（2 个材质分组：本体 + 叶簇，
 * 共 2 Draw Call）。模块本地沿 +X 延伸 2.5 m × 宽 0.85 m × 高 0.75 m，圆角倒角本体 +
 * 顶部/侧面/端部突出 alpha-tested 叶簇；洞洞叶影由 Three 针对每个材质分组的
 * map + alphaTest 自动深度材质生成（无需额外 customDepthMaterial）。
 */
export function createRoadsideHedges(
  transforms: TreePlacement[],
  options: RoadsideHedgeOptions = {},
): THREE.InstancedMesh {
  const kit = options.kit ?? createRoadsideHedgeKit();
  const count = transforms.length;
  const capacity = Math.max(1, count);

  const mesh = new THREE.InstancedMesh(
    kit.geometry,
    [kit.bodyMaterial, kit.tuftMaterial],
    capacity,
  );
  mesh.name = options.name ?? 'roadside-hedges';
  mesh.frustumCulled = false;
  mesh.castShadow = options.castShadow ?? false;
  mesh.receiveShadow = options.receiveShadow ?? false;

  for (let i = 0; i < count; i++) {
    const pl = transforms[i]!;
    applyPlacementMatrix(pl, _tmpMat);
    mesh.setMatrixAt(i, _tmpMat);
    _tmpColor.set(pl.tint ?? 0xffffff);
    mesh.setColorAt(i, _tmpColor);
  }
  mesh.count = count;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;

  return mesh;
}

// ===========================================================================
// 4b. 城市街巷 / 庭院 / 滨河绿地小乔木（写实叶簇卡版，替代低面数球状树冠）
// ===========================================================================

/**
 * 城市小乔木图集（512×1024，flipY = false）：
 *  - 上半幅（v ∈ [0, 0.5]）：透明底掌状叶簇，按「深墨绿 → 祖母绿 → 橄榄绿 / 鼠尾草绿」
 *    三层叠画（彻底去掉荧光黄绿，保持自然克制的街巷树色）；
 *  - 下半幅（v ∈ [0.5, 1]）：完全不透明的暖褐色树皮（斑驳脱皮 + 纵向浅沟纹 + 横向皮孔）。
 * 单贴图单材质 → 每株 1 个叶卡材质，全部实例合并 1 个 InstancedMesh / 1 Draw Call。
 */
/**
 * 绘制一枝羽状复叶（Wave 11 国槐 / urban broadleaf）：暗橄榄叶轴 + 7–9 对椭圆小叶 + 顶生小叶。
 * 局部坐标原点为叶轴基部，叶轴向 +y 延伸 len px；rotate 后整体朝外。
 */
function drawPinnateSpray(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  len: number,
  ang: number,
  palette: string[],
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(ang);
  // 叶轴（细枝）
  ctx.strokeStyle = 'rgba(58, 68, 38, 0.82)';
  ctx.lineWidth = Math.max(2.2, len * 0.018);
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.quadraticCurveTo(len * 0.05, len * 0.5, 0, len);
  ctx.stroke();
  const pairs = 7 + Math.floor(len / 70);
  for (let k = 0; k < pairs; k++) {
    const f = 0.1 + (k / pairs) * 0.82;
    const py = f * len;
    const side = k % 2 === 0 ? 1 : -1;
    const leafLen = len * (0.3 - 0.12 * f);
    const leafW = leafLen * 0.46;
    for (let s = 0; s < 2; s++) {
      const sd = s === 0 ? side : -side;
      const color = palette[Math.floor(((k * 2 + s) * 7) % palette.length)]!;
      ctx.save();
      ctx.translate(sd * 3, py);
      ctx.rotate(sd * (0.95 + f * 0.25));
      ctx.globalAlpha = 1;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.bezierCurveTo(leafW, leafLen * 0.26, leafW * 0.86, leafLen * 0.74, 0, leafLen);
      ctx.bezierCurveTo(-leafW * 0.86, leafLen * 0.74, -leafW, leafLen * 0.26, 0, 0);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(16, 30, 13, 0.3)';
      ctx.lineWidth = 1.15;
      ctx.stroke();
      ctx.strokeStyle = 'rgba(104, 128, 76, 0.16)';
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(0, leafLen * 0.12);
      ctx.lineTo(0, leafLen * 0.84);
      ctx.stroke();
      ctx.restore();
    }
  }
  // 顶生小叶
  const tipLen = len * 0.2;
  const tipW = tipLen * 0.46;
  ctx.fillStyle = palette[0]!;
  ctx.beginPath();
  ctx.moveTo(0, len - 4);
  ctx.bezierCurveTo(tipW, len - 4 + tipLen * 0.26, tipW * 0.86, len - 4 + tipLen * 0.74, 0, len - 4 + tipLen);
  ctx.bezierCurveTo(-tipW * 0.86, len - 4 + tipLen * 0.74, -tipW, len - 4 + tipLen * 0.26, 0, len - 4);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(16, 30, 13, 0.3)';
  ctx.lineWidth = 1.15;
  ctx.stroke();
  ctx.restore();
}

/**
 * 城市小乔木图集（Wave 11：1024×2048，2× 高分辨率）：上半幅 1024² 透明底叶簇
 * （掌状裂叶 + 国槐羽状复叶混生：5 层叶团 + 20 枝羽状复叶 + 圆钝叶团衬底 + 外缘补叶环），
 * 下半幅 1024² 暖褐 **深裂沟纹树皮**（纵向深裂 + 受光脊 + 斑驳脱皮块）。单贴图单材质 1 Draw Call。
 */
function createUrbanTreeAtlasTexture(): THREE.Texture | null {
  const created = createCanvas2D(1024, 2048);
  if (!created) return null;
  const { canvas, ctx } = created;
  const SIZE = 1024;
  const H = 2048;
  const S = SIZE / 512; // 2×
  const rng = mulberry32(0x0a7b3e);
  ctx.clearRect(0, 0, SIZE, H);

  // --- 上半幅：叶簇（透明底）---
  const hubX = SIZE * 0.5;
  const hubY = SIZE * 0.74;
  ctx.save();
  ctx.lineCap = 'round';
  const twigCount = 8;
  for (let t = 0; t < twigCount; t++) {
    const ang = -1.18 + (t / (twigCount - 1)) * 2.36 + (rng() - 0.5) * 0.24;
    const len = (170 + rng() * 70) * S;
    const ex = hubX + Math.sin(ang) * len;
    const ey = hubY - Math.cos(ang) * len;
    const mx = hubX + Math.sin(ang) * len * 0.5 + (rng() - 0.5) * 26 * S;
    const my = hubY - Math.cos(ang) * len * 0.5;
    ctx.strokeStyle = `rgba(56, 48, 34, ${0.78 + rng() * 0.14})`;
    ctx.lineWidth = (3 + rng() * 1.4) * S;
    ctx.beginPath();
    ctx.moveTo(hubX, hubY);
    ctx.quadraticCurveTo(mx, my, ex, ey);
    ctx.stroke();
  }
  ctx.restore();

  interface UrbanLeafLayer {
    count: number;
    rMin: number;
    rMax: number;
    sizeMin: number;
    sizeMax: number;
    palette: string[];
    biasX: number;
    biasY: number;
    /** 单叶旋转随机幅度（rad）：外层更大 → 叶尖不再一致放射，俯视轮廓更圆润 */
    rotJitter: number;
  }
  // 橄榄绿 / 祖母绿 / 鼠尾草绿：饱和度低于法桐与旧球冠的荧光黄绿，融入街巷色调
  // Wave 8–10：逐波向深祖母绿 / 深橄榄绿压深并收敛浅色斑点；Wave 11 在保持亮度的同时丰富
  // 橄榄 / 苔绿 / 鼠尾草色相层级（2× 图集 + 羽状复叶），亮度封顶 100。
  const layers: UrbanLeafLayer[] = [
    {
      count: 40,
      rMin: 0,
      rMax: 192 * S,
      sizeMin: 32 * S,
      sizeMax: 44 * S,
      palette: ['#162c14', '#1a3517', '#1d3b1a', '#183116', '#203e1c'],
      biasX: 0,
      biasY: 0,
      rotJitter: 1.5,
    },
    {
      count: 54,
      rMin: 14 * S,
      rMax: 212 * S,
      sizeMin: 28 * S,
      sizeMax: 40 * S,
      palette: ['#203f1b', '#24471f', '#284e23', '#2d5426', '#21431d', '#2e5333', '#2a4a28'],
      biasX: 8 * S,
      biasY: -6 * S,
      rotJitter: 2.0,
    },
    {
      count: 40,
      rMin: 36 * S,
      rMax: 214 * S,
      sizeMin: 24 * S,
      sizeMax: 36 * S,
      palette: ['#2b4c1b', '#2f521e', '#345821', '#375d24', '#2d4f23', '#3a592b', '#3d5a30'],
      biasX: 22 * S,
      biasY: -22 * S,
      rotJitter: 3.0,
    },
  ];

  const centerX = SIZE * 0.5;
  const centerY = SIZE * 0.5;
  // 外圈圆钝阔叶团衬底（先画、被外层叶与补叶环覆盖）：填实叶尖缺口 → 圆润连续的阔叶树冠轮廓。
  drawLeafClumpFill(
    ctx,
    rng,
    centerX,
    centerY,
    142 * S,
    30,
    ['#1c3919', '#203f1c', '#24451f', '#284a22', '#2b5025'],
    28 * S,
    40 * S,
    SIZE,
  );
  // Wave 10/11：三圈圆钝深绿 / 暗橄榄叶团衬底 + 外圈暗色小叶垫底（独立 rng，叶片布局不受影响），
  // 半径 / 数量 / 尺寸随 2× 画布等比缩放与加密 → 2× 图集下仍零内部针孔。
  const fillRng = mulberry32(0x0a7b40);
  const mattePalette = ['#1b3818', '#1f3d1c', '#23421f', '#274822', '#2a4e25', '#20401e'];
  drawLeafClumpFill(ctx, fillRng, centerX, centerY, 68 * S, 20, mattePalette, 30 * S, 42 * S, SIZE);
  drawLeafClumpFill(ctx, fillRng, centerX, centerY, 128 * S, 40, mattePalette, 30 * S, 44 * S, SIZE);
  drawLeafClumpFill(ctx, fillRng, centerX, centerY, 170 * S, 44, mattePalette, 22 * S, 32 * S, SIZE);
  drawLeafRimFill(
    ctx,
    fillRng,
    centerX,
    centerY,
    185 * S,
    ['#1c3919', '#203f1c', '#24451f', '#284a22', '#2b5025'],
    56,
    16 * S,
    26 * S,
    SIZE,
  );
  for (const layer of layers) {
    for (let i = 0; i < layer.count; i++) {
      const theta = rng() * Math.PI * 2;
      const rr = layer.rMin + Math.pow(rng(), 0.82) * (layer.rMax - layer.rMin);
      const x = centerX + layer.biasX + Math.cos(theta) * rr;
      const y = centerY + layer.biasY + Math.sin(theta) * rr * 0.94;
      const radius = layer.sizeMin + rng() * (layer.sizeMax - layer.sizeMin);
      if (x < radius * 0.72 || x > SIZE - radius * 0.72) continue;
      if (y < radius * 0.72 || y > SIZE - radius * 0.72) continue;

      const rot = theta + Math.PI * 0.5 + (rng() - 0.5) * layer.rotJitter;
      const color = layer.palette[Math.floor(rng() * layer.palette.length)]!;
      const phase = rng() * Math.PI * 2;

      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(rot);
      ctx.globalAlpha = 1;
      tracePalmateLeafPath(ctx, radius, phase);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = 'rgba(16, 30, 13, 0.34)';
      ctx.lineWidth = 1.1 * S;
      ctx.stroke();
      ctx.globalAlpha = layer === layers[0] ? 0.3 : 0.62;
      // 城市小乔木：叶脉高光用更低对比的暗橄榄色，避免浅色斑点
      strokePalmateVeins(ctx, radius, 'rgba(104, 128, 76, 0.1)');
      ctx.restore();
    }
  }
  // Wave 11：混入 20 枝国槐羽状复叶（多方位、错高错径，覆压在中外层叶团之上）→ 掌状裂叶 +
  // 羽状复叶混生的真实街巷阔叶树冠；颜色沿用深橄榄 / 祖母绿梯度，不引入浅色叶面。
  const pinnateRng = mulberry32(0x0a7b41);
  const pinnatePalette = ['#2a4c1c', '#2e5520', '#336024', '#376825', '#315a22', '#3a5c34'];
  for (let i = 0; i < 20; i++) {
    const ang = (i / 20) * Math.PI * 2 + 0.35 + (pinnateRng() - 0.5) * 0.5;
    const rad = (95 + Math.pow(pinnateRng(), 0.8) * 185) * S * 0.5;
    const px = centerX + Math.cos(ang) * rad;
    const py = centerY + Math.sin(ang) * rad * 0.92;
    const len = (150 + pinnateRng() * 100) * S * 0.62;
    // 叶轴大体沿径向朝外，带随机偏转
    const rot = ang + Math.PI * 0.5 + (pinnateRng() - 0.5) * 2.2;
    drawPinnateSpray(ctx, px, py, len, rot, pinnatePalette);
  }
  // 外缘切向补叶环（2× 加密 60 片）：圆润饱满球形轮廓
  drawLeafRimFill(
    ctx,
    rng,
    centerX,
    centerY,
    200 * S,
    ['#2b4c1b', '#2f521e', '#345821', '#375d24', '#2d4f23', '#3a592b'],
    60,
    24 * S,
    38 * S,
    SIZE,
  );
  ctx.globalAlpha = 1;
  // 仅上半幅叶簇做亮度封顶 100（下半幅暖褐树皮不处理），杜绝高亮浅色叶面
  capLeafAtlasLuma(ctx, SIZE, 100, 0, SIZE);

  // --- 下半幅：暖褐色深裂沟纹树皮（完全不透明，1024×1024）---
  const barkTop = SIZE;
  const grad = ctx.createLinearGradient(0, barkTop, 0, H);
  grad.addColorStop(0, '#7b6a54');
  grad.addColorStop(0.5, '#72614c');
  grad.addColorStop(1, '#5f5140');
  ctx.fillStyle = grad;
  // 裁剪到下半幅：树皮斑块椭圆不得向上越界染到叶簇半幅（否则叶卡底缘出现棕褐色小块）
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, barkTop, SIZE, SIZE);
  ctx.clip();
  ctx.fillRect(0, barkTop, SIZE, SIZE);

  // 斑驳脱皮块
  const barkPalette = ['#84725a', '#6c5c47', '#8a775c', '#5d5040', '#77664f', '#695945', '#927d60'];
  for (let i = 0; i < 180; i++) {
    const cx = rng() * SIZE;
    const cy = barkTop + rng() * SIZE;
    const rx = (12 + rng() * 30) * S;
    const ry = (22 + rng() * 48) * S;
    ctx.save();
    ctx.globalAlpha = 0.45 + rng() * 0.35;
    ctx.fillStyle = barkPalette[Math.floor(rng() * barkPalette.length)]!;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, (rng() - 0.5) * 0.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  // 纵向深裂沟纹（暗沟 + 受光脊）+ 横向皮孔
  ctx.save();
  ctx.lineCap = 'round';
  for (let i = 0; i < 110; i++) {
    const x = rng() * SIZE;
    const y = barkTop + rng() * (SIZE - 40);
    const len = (26 + rng() * 70) * S;
    const bend = (rng() - 0.5) * 12 * S;
    const lw = (1 + rng() * 2.2) * S;
    ctx.strokeStyle = `rgba(34, 28, 20, ${0.24 + rng() * 0.26})`;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + bend, y + len * 0.5, x + (rng() - 0.5) * 16, y + len);
    ctx.stroke();
    ctx.strokeStyle = `rgba(176, 154, 120, ${0.16 + rng() * 0.16})`;
    ctx.lineWidth = Math.max(1, lw * 0.32);
    ctx.beginPath();
    ctx.moveTo(x + lw * 0.6, y);
    ctx.quadraticCurveTo(x + bend + lw * 0.6, y + len * 0.5, x + (rng() - 0.5) * 16 + lw * 0.6, y + len);
    ctx.stroke();
  }
  for (let i = 0; i < 230; i++) {
    const x = rng() * SIZE;
    const y = barkTop + rng() * SIZE;
    const len = (6 + rng() * 22) * S;
    ctx.strokeStyle = `rgba(166, 146, 114, ${0.16 + rng() * 0.2})`;
    ctx.lineWidth = (0.9 + rng() * 1.2) * S;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + len, y + (rng() - 0.5) * 6);
    ctx.stroke();
  }
  ctx.restore();
  // 细碎噪点
  for (let i = 0; i < 900; i++) {
    const x = rng() * SIZE;
    const y = barkTop + rng() * SIZE;
    ctx.fillStyle =
      rng() > 0.5
        ? `rgba(196, 176, 142, ${0.06 + rng() * 0.1})`
        : `rgba(44, 36, 27, ${0.07 + rng() * 0.12})`;
    ctx.fillRect(x, y, (1 + rng() * 2) * S * 0.7, (1 + rng() * 3) * S * 0.7);
  }
  ctx.globalAlpha = 1;
  ctx.restore(); // 结束树皮下半幅裁剪

  return makeFoliageAtlasTexture(canvas, { anisotropy: 4, dilationPasses: 8 });
}

interface UrbanClusterDef {
  pos: THREE.Vector3;
  size: number;
  tier: number;
  aoJitter: number;
  sway: number;
  phase: number;
  glow: number;
  /** 每簇色相微差 -1（偏冷祖母绿 / 鼠尾草）… +1（偏暖橄榄绿） */
  hue: number;
  /** 叶卡数量：外围簇 2 张交叉卡；冠内补叶 1 张（居中遮挡透空，第二张基本被外层遮住 → 冗余三角） */
  cards: 1 | 2;
}

/**
 * 城市小乔木原型几何（本地原点为树根，树高约 7 m）：
 *  - 树皮：微弯主干（3 环 × 4 边）+ 3 根主枝（2 环 × 3 边），UV 落在图集下半幅；
 *  - 树冠（Wave 11 破碎多瓣多簇梢）：37 组叶簇卡 = 3 枝梢 × 2 张交叉卡 + 6 片不对称叶团（偏心/错高/
 *    错径）× 4 簇 × 2 张交叉卡 + 冠顶尖 × 2 张卡 + 冠内 9 组 × 1 张近水平补叶卡；
 *    每角烘焙外向/朝上球面法线 + 径向/上下顶点色 AO（下冠 ~0.50×，上冠上限 0.86×，配合半球补光）；
 * 合计 164 tris（65 张卡 × 2 = 130 + 树皮 34），1 个 InstancedMesh / 1 Draw Call。
 */
function buildUrbanTreePrototype(): THREE.BufferGeometry {
  const rng = mulberry32(0x0a7b3f);
  const b = new GeoBuilder();

  // 暖褐色树皮：贴图决定真实色，根颈压暗 + 分叉口轻微 AO + 细微色差
  const barkTint = (p: THREE.Vector3): RGB => {
    const base = p.y < 0.8 ? 0.72 + 0.28 * (p.y / 0.8) : 1.0;
    const forkAO = 1.0 - 0.12 * Math.exp(-Math.pow((p.y - 2.6) / 0.4, 2));
    const v = 0.95 + 0.05 * Math.sin(p.x * 10.7 + p.y * 7.3 + p.z * 8.9);
    const k = base * forkAO * v;
    // Wave 9：树皮顶点色改暖（R×1.08、B×0.82）：庭院 / 滨河实例的深绿 lush tint（G 权重高）乘上去后
    // 树干仍读作暖褐灰而不是偏绿的“橄榄树干”
    return [k * 1.08, k * 0.965, k * 0.82];
  };

  // 主干（3 环 × 4 边，微弯；UV v ∈ [0.52, 0.98] 命中树皮区）
  // 中段微弯在街巷 8–40 m 视距下不可分辨 → 4 环 × 5 边压到 3 环 × 4 边（30 → 16 tris）
  b.addTube(
    [
      new THREE.Vector3(0.0, 0.0, 0.0),
      new THREE.Vector3(0.01, 1.38, 0.0),
      new THREE.Vector3(0.02, 2.75, 0.02),
    ],
    [0.17, 0.126, 0.098],
    4,
    barkTint,
    { uRepeat: 1, vStart: 0.52, vEnd: 0.98 },
  );

  // 3 根主枝（2 环 × 3 边，向树冠内伸展；主枝大部分被叶冠遮挡）
  const limbAngles = [0.35, 2.45, 4.55];
  const limbEnds: THREE.Vector3[] = [];
  const fork = new THREE.Vector3(0.02, 2.58, 0.02);
  for (let i = 0; i < 3; i++) {
    const ang = limbAngles[i]! + (rng() - 0.5) * 0.25;
    const dir = new THREE.Vector3(Math.cos(ang), 0, Math.sin(ang));
    // 主枝再收短一档（Wave 8：reach 0.82–1.06、略细）：梢端深埋在下部密叶团与冠心盖卡内，
    // 俯视时不再从冠心透出棕褐色放射枝梢
    const reach = 0.82 + rng() * 0.24;
    const lift = 1.05 + rng() * 0.3;
    const end = fork
      .clone()
      .addScaledVector(dir, reach)
      .add(new THREE.Vector3(0, lift, 0));
    b.addTube([fork.clone(), end], [0.074, 0.03], 3, barkTint, {
      uRepeat: 1,
      vStart: 0.56,
      vEnd: 0.86,
    });
    limbEnds.push(end);
  }

  // --- 叶簇分布（28 组：外围 24 组 × 2 张交叉卡 + 冠内 4 组 × 1 张补叶卡）---
  const CLUSTER_SIZE_SCALE = 1.12;
  const clusters: UrbanClusterDef[] = [];
  const pushCluster = (
    pos: THREE.Vector3,
    size: number,
    tier: number,
    cards: 1 | 2 = 2,
  ): void => {
    clusters.push({
      pos,
      size: size * CLUSTER_SIZE_SCALE,
      tier,
      aoJitter: (rng() - 0.5) * 0.08,
      sway: clamp(0.5 + 0.45 * tier + (rng() - 0.5) * 0.2, 0.3, 1.0),
      phase: rng(),
      glow: clamp(0.62 + 0.38 * tier, 0.55, 1.0),
      hue: rng() * 2 - 1,
      cards,
    });
  };
  /**
   * 不对称叶团：偏心、错高、错角的若干叶团（前 2 簇向冠心收拢填补中心，其余向外散开），
   * 取代同心环排布，避免俯视时读成规整放射状“玫瑰花环”。
   */
  const pushLobe = (opts: {
    ang: number;
    rad: number;
    y: number;
    ySpread: number;
    spread: number;
    size: number;
    sizeVar: number;
    tier: number;
    count: number;
  }): void => {
    const lx = Math.cos(opts.ang) * opts.rad;
    const lz = Math.sin(opts.ang) * opts.rad;
    for (let k = 0; k < opts.count; k++) {
      const inward = k < 2 ? 0.42 + rng() * 0.22 : rng() * 0.12;
      const px = lx * (1 - inward) + (rng() - 0.5) * 2 * opts.spread;
      const pz = lz * (1 - inward) + (rng() - 0.5) * 2 * opts.spread;
      const py = opts.y + (rng() - 0.5) * 2 * opts.ySpread + (k < 2 ? 0.16 : -0.12);
      pushCluster(
        new THREE.Vector3(px, py, pz),
        opts.size + rng() * opts.sizeVar,
        clamp(opts.tier + (rng() - 0.5) * 0.16, 0.3, 1.0),
      );
    }
  };

  // 主枝梢头挂叶（3 组）
  for (const end of limbEnds) {
    pushCluster(end.clone().add(new THREE.Vector3(0, 0.55, 0)), 1.65 + rng() * 0.2, 0.82);
  }
  // Wave 11：六片「破碎多瓣」不对称叶团（24 簇：4×6；仰角 / 半径 / 高度 / 大小全部错开）——
  // 取代 5 瓣近似等距花环：每瓣 4 簇中前 2 簇向冠心收拢、后 2 簇为外伸「簇梢」（tuft），
  // 形成自然错落的阔叶树冠轮廓（Shot 06 / 22 滨河 & 公园行道树更接近真实落叶乔木冠形）
  pushLobe({ ang: 0.28, rad: 1.18, y: 3.9, ySpread: 0.3, spread: 0.48, size: 1.46, sizeVar: 0.24, tier: 0.42, count: 4 });
  pushLobe({ ang: 1.3, rad: 1.36, y: 4.62, ySpread: 0.34, spread: 0.52, size: 1.52, sizeVar: 0.26, tier: 0.66, count: 4 });
  pushLobe({ ang: 2.38, rad: 1.12, y: 4.26, ySpread: 0.3, spread: 0.46, size: 1.44, sizeVar: 0.24, tier: 0.5, count: 4 });
  pushLobe({ ang: 3.42, rad: 1.4, y: 5.12, ySpread: 0.32, spread: 0.5, size: 1.5, sizeVar: 0.24, tier: 0.82, count: 4 });
  pushLobe({ ang: 4.52, rad: 1.22, y: 5.66, ySpread: 0.28, spread: 0.46, size: 1.44, sizeVar: 0.22, tier: 0.92, count: 4 });
  pushLobe({ ang: 5.54, rad: 1.34, y: 5.3, ySpread: 0.32, spread: 0.48, size: 1.46, sizeVar: 0.24, tier: 0.76, count: 4 });
  // 冠顶尖 1 组 + 冠内补叶 8 组（单卡近水平居中，俯视封住冠心/枝梢、仰视挡穿帮）
  // 共 3（枝梢）+ 24（叶团）+ 1（冠顶）+ 9（冠内）= 37 组 = 65 张叶卡 = 130 tris + 树皮 34 = 164 tris
  pushCluster(new THREE.Vector3(0.12, 6.08, -0.08), 1.46, 0.98);
  pushCluster(new THREE.Vector3(0.3, 4.32, 0.16), 1.58, 0.52, 1);
  pushCluster(new THREE.Vector3(-0.42, 4.72, -0.3), 1.52, 0.58, 1);
  pushCluster(new THREE.Vector3(0.22, 5.12, -0.42), 1.46, 0.66, 1);
  pushCluster(new THREE.Vector3(-0.16, 4.08, 0.44), 1.42, 0.46, 1);
  pushCluster(new THREE.Vector3(0.02, 5.1, 0.02), 1.66, 0.7, 1);
  pushCluster(new THREE.Vector3(-0.36, 4.7, 0.3), 1.58, 0.6, 1);
  pushCluster(new THREE.Vector3(0.5, 4.62, -0.18), 1.42, 0.56, 1);
  pushCluster(new THREE.Vector3(-0.18, 5.42, 0.3), 1.38, 0.62, 1);
  pushCluster(new THREE.Vector3(0.06, 4.5, -0.5), 1.4, 0.5, 1);

  // --- 叶簇卡生成（非径向双卡 + 外向球面法线）---
  const shadeCenterY = 4.55;
  for (const cluster of clusters) {
    const pos = cluster.pos;
    const radialXZ = new THREE.Vector3(pos.x, 0, pos.z);
    if (radialXZ.lengthSq() < 1e-4) {
      const a = cluster.phase * Math.PI * 2;
      radialXZ.set(Math.cos(a), 0, Math.sin(a));
    } else {
      // 非径向扰动：每簇基准朝向绕 Y 随机偏转 ±0.9 rad，打破俯视时的风车/放射状“花瓣”
      radialXZ.applyAxisAngle(Y_AXIS, (cluster.phase - 0.5) * 1.8);
    }
    radialXZ.normalize();

    const bases: Array<ReturnType<typeof cardBasis>> = [];
    if (cluster.cards === 1) {
      // 冠内补叶：单片近水平卡居中封顶（俯视填心、仰视挡穿帮，且无冗余背卡）
      const n1 = UP_VEC.clone()
        .addScaledVector(radialXZ, 0.34 + rng() * 0.22)
        .add(new THREE.Vector3((rng() - 0.5) * 0.34, 0, (rng() - 0.5) * 0.34))
        .normalize();
      bases.push(cardBasis(n1, UP_VEC, (rng() - 0.5) * 1.4));
    } else {
      // 卡 1：朝外 + 向上倾斜
      const n1 = radialXZ
        .clone()
        .addScaledVector(UP_VEC, 0.3 + rng() * 0.32)
        .add(
          new THREE.Vector3(
            (rng() - 0.5) * 0.46,
            (rng() - 0.5) * 0.24,
            (rng() - 0.5) * 0.46,
          ),
        )
        .normalize();
      bases.push(cardBasis(n1, UP_VEC, (rng() - 0.5) * 0.9));
      // 卡 2：大角度偏转 + 大仰角 → 近似平铺的受光叶面（俯视成片叶面而非放射细线）
      // Wave 10：法线更偏向朝上（径向分量 1 → 0.72、上向分量 0.55–0.95 → 1.05–1.5），卡面更接近水平：
      // 170 m 俯视时不再是侧立窄条 / 扁平卡剪影，而是完整圆润的阔叶叶团圆盘
      const rotSign = rng() < 0.5 ? -1 : 1;
      const radial2 = rotateAroundY(radialXZ, rotSign * (0.7 + rng() * 1.35));
      const n2 = radial2
        .clone()
        .multiplyScalar(0.72)
        .addScaledVector(UP_VEC, 1.05 + rng() * 0.45)
        .add(
          new THREE.Vector3(
            (rng() - 0.5) * 0.34,
            (rng() - 0.5) * 0.22,
            (rng() - 0.5) * 0.34,
          ),
        )
        .normalize();
      bases.push(cardBasis(n2, UP_VEC, (rng() - 0.5) * 1.2));
    }

    for (const basis of bases) {
      const cardW = cluster.size * (0.92 + rng() * 0.2);
      const cardH = cluster.size * (0.86 + rng() * 0.2);
      const cardJitter = (rng() - 0.5) * 0.07;
      const center = pos
        .clone()
        .add(
          new THREE.Vector3(
            (rng() - 0.5) * 0.2,
            (rng() - 0.5) * 0.16,
            (rng() - 0.5) * 0.2,
          ),
        );
      b.addLeafCard({
        center,
        right: basis.right,
        up: basis.up,
        normal: basis.normal,
        width: cardW,
        height: cardH,
        twist: (rng() - 0.5) * 0.22,
        uvRect: [0, 0, 1, 0.5],
        corner: (_u, v, world) => {
          // 外向球面柔和法线（叶卡两面统一受光，零平面硬边着色）
          // Wave 11：法线进一步偏向外向 + 朝上（y 项 0.95×+1.3 → 0.6×+1.75，且 y ≥ 0.2），
          // 下冠 / 背光叶面也朝上采样天空 IBL 与半球补光，避免树冠内层发黑
          const nrm = new THREE.Vector3(
            world.x * 0.95,
            (world.y - shadeCenterY) * 0.6 + 1.75,
            world.z * 0.95,
          );
          nrm.addScaledVector(basis.normal, 0.26);
          if (nrm.lengthSq() < 1e-6) nrm.set(0, 1, 0);
          nrm.y = Math.max(nrm.y, 0.2);
          nrm.normalize();

          // 下冠 AO 压暗（Wave 11 地板 0.42 → 0.5）+ 上冠 / 外缘提亮（上限 0.82 → 0.86）；
          // 按簇做橄榄 / 祖母绿 / 鼠尾草色相微差（±0.07 通道幅度）；通道封顶 0.94/0.93/0.88
          const hgt = clamp((world.y - 2.9) / 3.4, 0, 1);
          const rad = clamp(Math.hypot(world.x, world.z) / 1.9, 0, 1);
          const upness = 1 - v;
          const ao = clamp(
            0.56 + 0.22 * hgt + 0.12 * rad + 0.07 * (upness - 0.5) + cluster.aoJitter + cardJitter,
            0.52,
            0.84,
          );
          const warm = clamp(hgt * 0.5 + rad * 0.5, 0, 1);
          const hue = cluster.hue;
          const color: RGB = [
            clamp(ao * (0.87 + 0.07 * warm + 0.06 * hue), 0, 0.94),
            clamp(ao * (0.95 + 0.03 * warm + 0.02 * hue), 0, 0.93),
            clamp(ao * (0.86 + 0.01 * warm - 0.07 * hue), 0, 0.88),
          ];
          const aux: FoliageAux = [cluster.sway, cluster.phase, cluster.glow];
          return { color, normal: nrm, aux };
        },
      });
    }
  }

  return b.toGeometry();
}

export interface UrbanTreeKit {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
  /** alpha-cutout 阴影深度材质（树皮区不透明，叶簇区镂空） */
  depthMaterial?: THREE.MeshDepthMaterial;
  /** 单贴图图集（Wave 11：1024×2048 DataTexture，上半幅叶簇 / 下半幅暖褐深裂树皮） */
  texture?: THREE.Texture | null;
  /** 单株三角形数（树皮 34 + 叶簇卡；Wave 11 多叶团叶簇预算见 buildUrbanTreePrototype 注释） */
  triangles: number;
}

/** 城市小乔木实例布点（兼容 blockBuilder `UrbanTreeSite`：yaw / rotation 二选一） */
export interface UrbanTreeSitePlacement {
  x: number;
  z: number;
  y?: number;
  /** 绕 Y 轴旋转（弧度）；与 rotation 等价 */
  yaw?: number;
  rotation?: number;
  scale?: number;
  /** 实例色（乘法叠加）：[r,g,b] 线性倍率 / hex / CSS 颜色，默认白色 */
  tint?: number | string | readonly [number, number, number];
}

export interface UrbanTreeInstancesOptions {
  kit?: UrbanTreeKit;
  /** site.y 缺省时使用的基准高度（米），默认 0.14（地块地面 BLOCK_GROUND_Y） */
  y?: number;
  name?: string;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

/** 构建城市小乔木共享 kit（叶簇卡写实版：橄榄 / 祖母绿 / 鼠尾草 + 暖褐树皮，1 Draw Call） */
export function createUrbanTreeKit(options: { breeze?: boolean } = {}): UrbanTreeKit {
  const breeze = options.breeze !== false;
  const geometry = buildUrbanTreePrototype();
  const texture = createUrbanTreeAtlasTexture();
  const foliage = createFoliageMaterial({
    texture,
    breeze,
    mode: 'crown',
    swayAmp: 0.06,
    heightStart: 2.1,
    heightSpan: 4.6,
    flutterAmp: 0.03,
    translucency: 0.14,
    roughness: 0.9,
    envScale: 0.55,
    hemiFill: 0.36,
    // Wave 12：城区国槐等阔叶行道树树干石灰涂白 + 砖红防虫环（叶簇 y ≥ 2.4 m，不受影响）
    trunkLimewash: true,
    cacheKey: breeze ? 'yutai-urban-tree-foliage-v3-breeze' : 'yutai-urban-tree-foliage-v3-still',
  });
  const material = foliage.material;
  const depthMaterial = createFoliageDepthMaterial(texture);
  const baseDispose = material.dispose.bind(material);
  material.dispose = () => {
    baseDispose();
    depthMaterial.dispose();
    texture?.dispose();
  };
  return {
    geometry,
    material,
    depthMaterial,
    texture,
    triangles: geometryTriangles(geometry),
  };
}

/**
 * 城市街巷 / 庭院 / 滨河绿地小乔木实例集：单个 InstancedMesh（**1 Draw Call**），
 * 直接替换低面数 icosahedron 球状树冠（原 `urban-void-trees`）。
 * 实例矩阵 + instanceColor（tint）一次写入；微风摆动通过共享 `setTreeBreezeTime` 自动驱动。
 * 使用方式（blockBuilder）：
 *   const mesh = createUrbanTreeInstances(urban.trees, { y: BLOCK_GROUND_Y, name: 'urban-void-trees' });
 *   attachStatic(mesh, true, false);
 */
export function createUrbanTreeInstances(
  sites: readonly UrbanTreeSitePlacement[],
  options: UrbanTreeInstancesOptions = {},
): THREE.InstancedMesh {
  const kit = options.kit ?? createUrbanTreeKit();
  const count = sites.length;
  const capacity = Math.max(1, count);
  const defaultY = options.y ?? 0.14;
  const mesh = new THREE.InstancedMesh(kit.geometry, kit.material, capacity);
  mesh.name = options.name ?? 'urban-trees';
  mesh.frustumCulled = false;
  // 默认投影（经 alpha-cutout 深度材质投下斑驳叶影；调用方可显式传 false 关闭）
  mesh.castShadow = options.castShadow ?? true;
  mesh.receiveShadow = options.receiveShadow ?? true;
  mesh.customDepthMaterial =
    kit.depthMaterial ?? createFoliageDepthMaterial(kit.texture ?? kit.material.map ?? null);

  for (let i = 0; i < count; i++) {
    const s = sites[i]!;
    _tmpQuat.setFromAxisAngle(Y_AXIS, s.yaw ?? s.rotation ?? 0);
    _tmpPos.set(s.x, s.y ?? defaultY, s.z);
    const sc = s.scale ?? 1;
    _tmpScale.set(sc, sc, sc);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    mesh.setMatrixAt(i, _tmpMat);
    const tint = s.tint;
    if (typeof tint === 'object' && tint !== null) {
      _tmpColor.setRGB(tint[0], tint[1], tint[2]);
    } else {
      _tmpColor.set(tint ?? 0xffffff);
    }
    mesh.setColorAt(i, _tmpColor);
  }
  mesh.count = count;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.computeBoundingSphere();
  return mesh;
}

// ===========================================================================
// 4.5 针叶树（Conifer：分层轮生枝盘 + 针叶簇图集；1 Draw Call，供庭院 / 公园 / 远景针叶林接入）
// ===========================================================================

/**
 * 针叶树图集（Wave 11：1024×2048）：上半幅 1024² 透明底针叶枝簇（放射状 9 主枝 + 侧副枝，
 * 沿枝密生双列针叶），下半幅 1024² 深褐深裂针叶树皮（纵裂 + 鳞片状树皮块）。单贴图单材质 1 Draw Call。
 */
function createConiferNeedleAtlasTexture(): THREE.Texture | null {
  const created = createCanvas2D(1024, 2048);
  if (!created) return null;
  const { canvas, ctx } = created;
  const W = 1024;
  const H = 2048;
  const HALF = 1024;
  const rng = mulberry32(0xc04e11);
  ctx.clearRect(0, 0, W, H);

  const darkPalette = ['#16301a', '#1a361d', '#1e3d20', '#213f24'];
  const midPalette = ['#25472a', '#2a4f2e', '#2f5832', '#346035'];
  const lightPalette = ['#3b6a3a', '#427243', '#4a7a48', '#3e663c'];

  // 深色针叶团衬底（填实枝簇内部针孔 → 每张枝卡读作饱满常绿针叶簇）
  const fillRng = mulberry32(0xc04e12);
  const needleMatte = ['#153018', '#19361c', '#1d3d20', '#213f24'];
  drawLeafClumpFill(ctx, fillRng, W * 0.5, HALF * 0.52, 150, 16, needleMatte, 110, 185, W);
  drawLeafClumpFill(ctx, fillRng, W * 0.5, HALF * 0.52, 300, 16, needleMatte, 85, 140, W);

  const drawNeedleSpray = (
    ox: number,
    oy: number,
    rayCount: number,
    baseAngle: number,
    spread: number,
    lenMin: number,
    lenMax: number,
  ): void => {
    ctx.save();
    ctx.lineCap = 'round';
    for (let t = 0; t < rayCount; t++) {
      const ang = baseAngle + (t / Math.max(1, rayCount - 1) - 0.5) * 2 * spread + (rng() - 0.5) * 0.14;
      const len = lenMin + rng() * (lenMax - lenMin);
      const bend = (rng() - 0.5) * 0.3;
      const dx = Math.sin(ang);
      const dy = -Math.cos(ang);
      const px = -dy;
      const py = dx;
      // 主枝细木
      ctx.strokeStyle = `rgba(58, 48, 34, ${0.82 + rng() * 0.12})`;
      ctx.lineWidth = 3.4 + rng() * 1.8;
      ctx.beginPath();
      ctx.moveTo(ox, oy);
      const mx = ox + dx * len * 0.5 + px * bend * len * 0.25;
      const my = oy + dy * len * 0.5 + py * bend * len * 0.25;
      const ex = ox + dx * len + px * bend * len * 0.4;
      const ey = oy + dy * len + py * bend * len * 0.4;
      ctx.quadraticCurveTo(mx, my, ex, ey);
      ctx.stroke();
      // 沿枝密生双列针叶（越靠梢端越短越稀）
      const step = 5.5 + rng() * 2.0;
      for (let d = 10; d <= len - 4; d += step) {
        const f = d / len;
        const cxr = ox + dx * d + px * bend * len * 0.25 * (2 * f - f * f);
        const cyr = oy + dy * d + py * bend * len * 0.25 * (2 * f - f * f);
        const needleLen = (34 + rng() * 20) * (1.08 - 0.45 * f);
        for (let k = 0; k < 2; k++) {
          const side = k === 0 ? 1 : -1;
          const nAng = ang + side * (0.58 + rng() * 0.36);
          const palette = f < 0.38 ? darkPalette : f < 0.7 ? midPalette : lightPalette;
          const color = palette[Math.floor(rng() * palette.length)]!;
          ctx.strokeStyle = color;
          ctx.lineWidth = 3.0 + rng() * 1.2;
          ctx.beginPath();
          ctx.moveTo(cxr, cyr);
          ctx.lineTo(cxr + Math.sin(nAng) * needleLen, cyr - Math.cos(nAng) * needleLen);
          ctx.stroke();
        }
      }
    }
    ctx.restore();
  };

  // 多组辐射针叶枝簇铺满上半幅图集（中央 + 底部 + 两侧 + 上部补簇）
  drawNeedleSpray(W * 0.5, HALF * 0.58, 14, 0, 1.5, 310, 480);
  drawNeedleSpray(W * 0.5, HALF * 0.96, 11, 0, 1.36, 250, 420);
  drawNeedleSpray(W * 0.25, HALF * 0.7, 8, -0.5, 1.15, 200, 330);
  drawNeedleSpray(W * 0.75, HALF * 0.7, 8, 0.5, 1.15, 200, 330);
  drawNeedleSpray(W * 0.3, HALF * 0.28, 6, -0.35, 1.1, 160, 260);
  drawNeedleSpray(W * 0.7, HALF * 0.28, 6, 0.35, 1.1, 160, 260);
  ctx.globalAlpha = 1;
  capLeafAtlasLuma(ctx, W, 108, 0, HALF);

  // --- 下半幅：深褐深裂针叶树皮（完全不透明）---
  const barkTop = HALF;
  const grad = ctx.createLinearGradient(0, barkTop, 0, H);
  grad.addColorStop(0, '#5e4d3a');
  grad.addColorStop(0.5, '#554635');
  grad.addColorStop(1, '#463a2c');
  ctx.fillStyle = grad;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, barkTop, W, HALF);
  ctx.clip();
  ctx.fillRect(0, barkTop, W, HALF);
  // 鳞片状树皮块
  const scalePalette = ['#695744', '#4c3f30', '#75604a', '#3f3529', '#5f4e3c', '#6f5b45'];
  for (let i = 0; i < 160; i++) {
    const cx = rng() * W;
    const cy = barkTop + rng() * HALF;
    const rx = 22 + rng() * 44;
    const ry = 34 + rng() * 70;
    ctx.save();
    ctx.globalAlpha = 0.42 + rng() * 0.32;
    ctx.fillStyle = scalePalette[Math.floor(rng() * scalePalette.length)]!;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, (rng() - 0.5) * 0.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(28, 22, 16, 0.4)';
    ctx.lineWidth = 2.4;
    ctx.stroke();
    ctx.restore();
  }
  // 深纵裂沟 + 受光脊
  ctx.lineCap = 'round';
  for (let i = 0; i < 120; i++) {
    const x = rng() * W;
    const y = barkTop + rng() * (HALF - 40);
    const len = 60 + rng() * 170;
    const bend = (rng() - 0.5) * 26;
    const lw = 2.6 + rng() * 4.4;
    ctx.strokeStyle = `rgba(24, 19, 14, ${0.3 + rng() * 0.3})`;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + bend, y + len * 0.5, x + (rng() - 0.5) * 20, y + len);
    ctx.stroke();
    ctx.strokeStyle = `rgba(150, 126, 98, ${0.14 + rng() * 0.16})`;
    ctx.lineWidth = Math.max(1, lw * 0.3);
    ctx.beginPath();
    ctx.moveTo(x + lw * 0.6, y);
    ctx.quadraticCurveTo(x + bend + lw * 0.6, y + len * 0.5, x + (rng() - 0.5) * 20 + lw * 0.6, y + len);
    ctx.stroke();
  }
  for (let i = 0; i < 900; i++) {
    const x = rng() * W;
    const y = barkTop + rng() * HALF;
    ctx.fillStyle =
      rng() > 0.5
        ? `rgba(160, 140, 112, ${0.07 + rng() * 0.1})`
        : `rgba(28, 22, 16, ${0.08 + rng() * 0.14})`;
    ctx.fillRect(x, y, 1.4 + rng() * 2.4, 1.4 + rng() * 4);
  }
  ctx.restore();

  return makeFoliageAtlasTexture(canvas, { anisotropy: 4, dilationPasses: 8 });
}

/**
 * 针叶树原型几何（Wave 11）：7 层错位轮生枝盘（每层 4/4/4/3/3/3/2 张下垂针叶枝卡，绕干
 * 黄金角错位旋转）+ 顶尖交叉卡 + 深褐树干（4 环 × 4 边）≈ 72 tris，形成层叠下垂的松杉轮廓。
 */
function buildConiferPrototype(): THREE.BufferGeometry {
  const rng = mulberry32(0xc04e13);
  const b = new GeoBuilder();
  const barkTint = (p: THREE.Vector3): RGB => {
    const base = p.y < 0.7 ? 0.72 + 0.28 * (p.y / 0.7) : 1.0;
    const v = 0.94 + 0.06 * Math.sin(p.y * 5.1 + p.x * 6.7);
    const k = base * v;
    return [k * 1.04, k * 0.97, k * 0.88];
  };
  // 树干（UV 落在图集下半幅树皮区）
  b.addTube(
    [
      new THREE.Vector3(0.0, 0.0, 0.0),
      new THREE.Vector3(0.03, 1.55, 0.02),
      new THREE.Vector3(0.0, 3.1, 0.0),
      new THREE.Vector3(0.0, 4.9, 0.0),
    ],
    [0.19, 0.14, 0.09, 0.04],
    4,
    barkTint,
    { uRepeat: 1, vStart: 0.52, vEnd: 0.98 },
  );

  const tiers: Array<{ y: number; r: number; droop: number; cards: number; w: number; h: number }> = [
    { y: 1.15, r: 1.62, droop: 0.56, cards: 4, w: 1.55, h: 1.16 },
    { y: 1.95, r: 1.46, droop: 0.5, cards: 4, w: 1.44, h: 1.1 },
    { y: 2.78, r: 1.28, droop: 0.44, cards: 4, w: 1.32, h: 1.04 },
    { y: 3.6, r: 1.1, droop: 0.38, cards: 3, w: 1.2, h: 0.98 },
    { y: 4.38, r: 0.9, droop: 0.32, cards: 3, w: 1.06, h: 0.9 },
    { y: 5.12, r: 0.68, droop: 0.26, cards: 3, w: 0.9, h: 0.8 },
    { y: 5.82, r: 0.44, droop: 0.18, cards: 2, w: 0.72, h: 0.7 },
  ];
  const shadeCenterY = 3.4;
  const addBoughCard = (
    center: THREE.Vector3,
    right: THREE.Vector3,
    up: THREE.Vector3,
    normal: THREE.Vector3,
    width: number,
    height: number,
    tierT: number,
  ): void => {
    const phase = rng();
    b.addLeafCard({
      center,
      right,
      up,
      normal,
      width,
      height,
      twist: (rng() - 0.5) * 0.16,
      uvRect: [0, 0, 1, 0.5],
      corner: (_u, v, world) => {
        const nrm = new THREE.Vector3(
          world.x * 0.85,
          (world.y - shadeCenterY) * 0.45 + 1.55,
          world.z * 0.85,
        );
        nrm.addScaledVector(normal, 0.2);
        if (nrm.lengthSq() < 1e-6) nrm.set(0, 1, 0);
        nrm.y = Math.max(nrm.y, 0.22);
        nrm.normalize();
        const upness = 1 - v;
        const ao = clamp(
          0.62 + 0.34 * tierT + 0.09 * (upness - 0.5) + (rng() - 0.5) * 0.06,
          0.54,
          1.0,
        );
        const hue = rng() * 2 - 1;
        const color: RGB = [
          clamp(ao * (0.84 + 0.05 * hue), 0, 0.98),
          clamp(ao * (0.97 - 0.02 * hue), 0, 1.02),
          clamp(ao * (0.88 + 0.04 * hue), 0, 0.98),
        ];
        const aux: FoliageAux = [0.5 + 0.3 * tierT, phase, 0.62 + 0.32 * tierT];
        return { color, normal: nrm, aux };
      },
    });
  };

  const golden = 2.399963;
  for (let ti = 0; ti < tiers.length; ti++) {
    const tier = tiers[ti]!;
    const tierT = ti / (tiers.length - 1);
    const tierYaw = ti * golden + 0.4;
    for (let k = 0; k < tier.cards; k++) {
      const ang = tierYaw + (k / tier.cards) * Math.PI * 2 + (rng() - 0.5) * 0.22;
      const dir = new THREE.Vector3(Math.cos(ang), 0, Math.sin(ang));
      const tang = new THREE.Vector3(-dir.z, 0, dir.x);
      const attach = new THREE.Vector3(dir.x * tier.r * 0.16, tier.y + tier.droop * 0.42, dir.z * tier.r * 0.16);
      const tip = new THREE.Vector3(dir.x * tier.r, tier.y - tier.droop, dir.z * tier.r);
      const center = attach.clone().lerp(tip, 0.52);
      const up = attach.clone().sub(tip).normalize(); // v=0 朝向树干挂点 → v=1 朝枝梢下垂端
      const normal = new THREE.Vector3(dir.x * 0.35, 0.9, dir.z * 0.35).normalize();
      const span = attach.distanceTo(tip);
      addBoughCard(
        center,
        tang,
        up,
        normal,
        tier.w * (0.92 + rng() * 0.16),
        Math.max(tier.h, span * 1.05),
        tierT,
      );
    }
  }
  // 顶尖交叉卡（2 张）：收束树梢
  for (let k = 0; k < 2; k++) {
    const yaw = 0.7 + k * (Math.PI / 2);
    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const normal = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
    addBoughCard(
      new THREE.Vector3(0, 6.18, 0),
      right,
      new THREE.Vector3(0, 1, 0),
      normal,
      0.62,
      1.32,
      1.0,
    );
  }

  return b.toGeometry();
}

export interface ConiferKit {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
  depthMaterial?: THREE.MeshDepthMaterial;
  texture?: THREE.Texture | null;
  /** 单株三角形数（Wave 11 原型 ≈ 72 tris） */
  triangles: number;
}

/** 构建针叶树共享 kit（针叶簇 + 深裂树皮单图集，1 Draw Call；alphaTest 0.42 + 深叶 RGB 扩张） */
export function createConiferKit(options: { breeze?: boolean } = {}): ConiferKit {
  const breeze = options.breeze !== false;
  const geometry = buildConiferPrototype();
  const texture = createConiferNeedleAtlasTexture();
  const foliage = createFoliageMaterial({
    texture,
    breeze,
    mode: 'crown',
    swayAmp: 0.035,
    heightStart: 0.8,
    heightSpan: 5.6,
    flutterAmp: 0.02,
    translucency: 0.1,
    roughness: 0.92,
    envScale: 0.55,
    hemiFill: 0.26,
    cacheKey: breeze ? 'yutai-conifer-foliage-v1-breeze' : 'yutai-conifer-foliage-v1-still',
  });
  const material = foliage.material;
  const depthMaterial = createFoliageDepthMaterial(texture);
  const baseDispose = material.dispose.bind(material);
  material.dispose = () => {
    baseDispose();
    depthMaterial.dispose();
    texture?.dispose();
  };
  return {
    geometry,
    material,
    depthMaterial,
    texture,
    triangles: geometryTriangles(geometry),
  };
}

export interface ConiferInstancesOptions {
  kit?: ConiferKit;
  name?: string;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

/** 针叶树实例集：单个 InstancedMesh（1 Draw Call，alpha-cutout 深度材质投影） */
export function createConiferInstances(
  placements: readonly TreePlacement[],
  options: ConiferInstancesOptions = {},
): THREE.InstancedMesh {
  const kit = options.kit ?? createConiferKit();
  const count = placements.length;
  const capacity = Math.max(1, count);
  const mesh = new THREE.InstancedMesh(kit.geometry, kit.material, capacity);
  mesh.name = options.name ?? 'conifers';
  mesh.frustumCulled = false;
  mesh.castShadow = options.castShadow ?? true;
  mesh.receiveShadow = options.receiveShadow ?? true;
  mesh.customDepthMaterial =
    kit.depthMaterial ?? createFoliageDepthMaterial(kit.texture ?? kit.material.map ?? null);
  const defaultY = 0.14;
  for (let i = 0; i < count; i++) {
    const pl = placements[i]!;
    _tmpQuat.setFromAxisAngle(Y_AXIS, pl.rotation ?? 0);
    _tmpPos.set(pl.x, pl.y ?? defaultY, pl.z);
    const sc = pl.scale ?? 1;
    _tmpScale.set(sc, sc, sc);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    mesh.setMatrixAt(i, _tmpMat);
    _tmpColor.set(pl.tint ?? 0xffffff);
    mesh.setColorAt(i, _tmpColor);
  }
  mesh.count = count;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.computeBoundingSphere();
  return mesh;
}

// ===========================================================================
// 5. 组合 kit
// ===========================================================================

export interface TreeKit {
  plane: PlaneTreeKit;
  willow: WillowKit;
  poplar: PoplarKit;
  /** 推进法桐与垂柳的微风时间（秒） */
  update(time: number): void;
  /** 单株三角形预算 */
  budgets: {
    planeLod0: number;
    planeLod1: number;
    willow: number;
    poplar: number;
  };
}

/** 一次性创建三种树的共享 kit（材质/几何跨实例复用） */
export function createTreeKit(options: { breeze?: boolean } = {}): TreeKit {
  const breeze = options.breeze !== false;
  const plane = createPlaneTreeKit({ breeze });
  const willow = createWillowKit({ breeze });
  const poplar = createPoplarKit();
  return {
    plane,
    willow,
    poplar,
    update(time: number): void {
      setTreeBreezeTime(time);
    },
    budgets: {
      planeLod0: plane.triangles.lod0,
      planeLod1: plane.triangles.lod1,
      willow: willow.triangles.total,
      poplar: poplar.triangles,
    },
  };
}
