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
  createFoliageCardMaterial,
  createWeatheredStoneTexture,
  finishLandmark,
  rectColliders,
  type ColliderSegment,
  type InstancedBoxItem,
  type LandmarkBuildOptions,
  type LandmarkBuildResult,
} from './types';

/**
 * 鱼台市民中心 / 博物馆 / 图书馆（北轴现代地标）。
 *
 * 尺度：三段式公建总宽约 98 m（西翼 26 + 连廊 6.6 + 中央 34 + 连廊 6.6 + 东翼 26），
 * 中央大厅进深 40 m、檐口高约 20.6 m（含采光天窗与屋面标识总高约 24.6 m）；
 * 两翼进深 34 m、高约 15.1 m；+Z 朝南，入口大台阶与挑檐雨棚位于南侧。
 *
 * 立面语言：暖色洞石竖向石材肋 + 深铜框架 + 深蓝灰低反光玻璃幕墙；
 * 首层大堂玻璃内置暖光室内，竖向肋侧与花坛/广场布置暖色夜景灯带与庭院灯柱。
 */
const PLINTH = 1.62;
const BASE = 0.12;
const FONT_STACK = '"PingFang SC", "Microsoft YaHei", "Heiti SC", sans-serif';

/* ------------------------------------------------------------------ */
/* 时段发光驱动：据主方向光色温与强度判断 午后 / 黄金 / 黄昏              */
/* ------------------------------------------------------------------ */

/** 黄金时刻发光系数，与主场景 `setDuskGlow` 的 0.38 对齐。 */
const GOLDEN_FACTOR = 0.38;

const sunLightLookup = new WeakMap<THREE.Scene, THREE.DirectionalLight | null>();

function findSunLight(scene: THREE.Scene): THREE.DirectionalLight | null {
  if (sunLightLookup.has(scene)) return sunLightLookup.get(scene) ?? null;
  const found = scene.getObjectByName('sun-light') as THREE.DirectionalLight | undefined;
  if (found && found.isDirectionalLight) {
    sunLightLookup.set(scene, found);
    return found;
  }
  return null;
}

/**
 * 0 = 午后，0.38 = 黄金时刻，1 = 黄昏蓝调时刻。
 * 午后 #f5e8c8（r/b≈1.7）、黄金 #f5b56b（r/b≈6.8）靠色温判别；
 * 黄昏 #E8A982（r/b≈3.6）仍偏暖，改以主光强度（~0.22）判别。
 */
function duskFactorForScene(scene: THREE.Scene): number {
  const sun = findSunLight(scene);
  if (!sun) return 0;
  const { r, b } = sun.color;
  const warmth = THREE.MathUtils.clamp((r / Math.max(b, 1e-4) - 1.9) / 3.4, 0, 1);
  const golden = warmth * GOLDEN_FACTOR;
  const dusk = THREE.MathUtils.clamp((1.15 - sun.intensity) / 0.7, 0, 1);
  return Math.max(golden, dusk);
}

/** 午后 → 黄金（0 → 0.38）与黄金 → 黄昏（0.38 → 1）两段线性插值。 */
function sampleDuskRamp(day: number, golden: number, dusk: number, factor: number): number {
  if (factor <= GOLDEN_FACTOR) return day + (golden - day) * (factor / GOLDEN_FACTOR);
  return golden + (dusk - golden) * ((factor - GOLDEN_FACTOR) / (1 - GOLDEN_FACTOR));
}

/** 将发光 / 洗墙材质绑定到场景时段：逐帧平滑趋近目标系数（时间常数约 0.15 s）。 */
function bindDuskMaterial<T extends THREE.Material>(material: T, apply: (material: T, factor: number) => void): T {
  let current = 0;
  let target = 0;
  let lastTime = typeof performance !== 'undefined' ? performance.now() : 0;
  apply(material, 0);
  material.onBeforeRender = (_renderer, scene) => {
    target = duskFactorForScene(scene);
    if (current === target) return;
    const now = typeof performance !== 'undefined' ? performance.now() : lastTime;
    const dt = Math.min(0.05, Math.max(0, (now - lastTime) / 1000));
    lastTime = now;
    const next = current + (target - current) * (1 - Math.exp(-dt * 7));
    current = Math.abs(target - next) < 0.003 ? target : next;
    apply(material, current);
  };
  return material;
}

/**
 * 绑定随时段渐变的自发光材质（洗墙灯带 / 庭院灯 / 大堂玻璃等）。
 * 标记 `landmarkTextured` 让静态合批保留材质实例，合批后 onBeforeRender 仍生效。
 */
function bindDuskEmissive<T extends THREE.MeshStandardMaterial>(
  material: T,
  day: number,
  golden: number,
  dusk: number,
): T {
  material.userData.landmarkTextured = true;
  return bindDuskMaterial(material, (m, factor) => {
    m.emissiveIntensity = sampleDuskRamp(day, golden, dusk, factor);
  });
}

/* ------------------------------------------------------------------ */
/* 本地程序化贴图工具（所有 CanvasTexture 显式声明 sRGB 色彩空间）       */
/* ------------------------------------------------------------------ */

function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 十六进制颜色 → rgba()，供 Canvas 半透明绘制。 */
function hexRgba(hex: string, alpha: number): string {
  const value = hex.replace('#', '');
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value;
  const n = Number.parseInt(full, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

/** 统一设置 sRGB 色彩空间 + 各向异性过滤（漫反射与自发光贴图均适用）。 */
function srgb(tex: THREE.CanvasTexture | null): THREE.CanvasTexture | null {
  if (!tex) return null;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = Math.max(tex.anisotropy, 8);
  return tex;
}

interface TravertineTextureOptions {
  base: string;
  band: string;
  light: string;
  joint: string;
  rows: number;
  cols: number;
  seed: number;
  size?: number;
}

/** 暖色洞石干挂板：水平层理 + 错缝板缝 + 竖向细脉 + 孔洞与雨水污痕。 */
function createTravertineTexture(options: TravertineTextureOptions): THREE.CanvasTexture | null {
  const size = options.size ?? 512;
  const { rows, cols } = options;
  const rand = mulberry(options.seed);
  return srgb(
    createCanvasTexture(size, size, (ctx) => {
      const cellH = size / rows;
      const cellW = size / cols;
      ctx.fillStyle = options.base;
      ctx.fillRect(0, 0, size, size);
      for (let row = 0; row < rows; row += 1) {
        const cy = row * cellH;
        // 横向洞石沉积带（上亮下暗，模拟自然层理）
        const bandGrad = ctx.createLinearGradient(0, cy, 0, cy + cellH);
        bandGrad.addColorStop(0, hexRgba(options.light, 0.18));
        bandGrad.addColorStop(0.32, 'rgba(0,0,0,0)');
        bandGrad.addColorStop(0.68, hexRgba(options.band, 0.3));
        bandGrad.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = bandGrad;
        ctx.fillRect(0, cy, size, cellH);
        const offset = row % 2 === 0 ? 0 : cellW * 0.5;
        for (let col = -1; col <= cols; col += 1) {
          const cx = col * cellW + offset;
          const tone = (rand() - 0.5) * 0.12;
          ctx.fillStyle = tone > 0 ? `rgba(245,244,224,${tone})` : `rgba(52,40,24,${-tone})`;
          ctx.fillRect(cx + 1, cy + 1, cellW - 2, cellH - 2);
          // 竖向洞石细脉
          for (let k = 0; k < 4; k += 1) {
            const vx = cx + 4 + rand() * Math.max(1, cellW - 8);
            ctx.fillStyle =
              rand() > 0.5 ? hexRgba(options.light, 0.07 + rand() * 0.07) : `rgba(60,46,28,${0.04 + rand() * 0.05})`;
            ctx.fillRect(vx, cy + 2, 1 + rand() * 2, cellH - 4);
          }
          // 细小孔洞
          for (let k = 0; k < 9; k += 1) {
            const px = cx + 4 + rand() * Math.max(1, cellW - 8);
            const py = cy + 4 + rand() * Math.max(1, cellH - 8);
            ctx.fillStyle = `rgba(48,36,22,${0.1 + rand() * 0.1})`;
            ctx.fillRect(px, py, 1 + rand() * 2, 1 + rand() * 1.5);
          }
        }
      }
      // 水平板缝
      for (let row = 0; row <= rows; row += 1) {
        const y = row * cellH;
        ctx.fillStyle = options.joint;
        ctx.fillRect(0, y - 1, size, 2);
        ctx.fillStyle = 'rgba(245,245,228,0.12)';
        ctx.fillRect(0, y + 1, size, 1);
      }
      // 竖向板缝（错缝）
      for (let row = 0; row < rows; row += 1) {
        const offset = row % 2 === 0 ? 0 : cellW * 0.5;
        for (let col = 0; col <= cols; col += 1) {
          const x = (col * cellW + offset) % size;
          ctx.fillStyle = options.joint;
          ctx.fillRect(x - 1, row * cellH, 2, cellH);
        }
      }
      // 轻微雨水污痕
      for (let i = 0; i < 10; i += 1) {
        const gx = rand() * size;
        const gw = 6 + rand() * 22;
        const g = ctx.createLinearGradient(0, 0, 0, size);
        g.addColorStop(0, 'rgba(40,30,18,0.1)');
        g.addColorStop(0.7, 'rgba(40,30,18,0.04)');
        g.addColorStop(1, 'rgba(40,30,18,0)');
        ctx.fillStyle = g;
        ctx.fillRect(gx, 0, gw, size * (0.5 + rand() * 0.5));
      }
    }),
  );
}

/** 竖向洞石肋纹理（拉丝细脉 + 侧向明暗，避免整根肋条纯色呆板）。 */
function createTravertineGrainTexture(
  base: string,
  light: string,
  dark: string,
  seed: number,
): THREE.CanvasTexture | null {
  const w = 256;
  const h = 512;
  const rand = mulberry(seed);
  return srgb(
    createCanvasTexture(w, h, (ctx) => {
      ctx.fillStyle = base;
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 120; i += 1) {
        const x = rand() * w;
        const sw = 1 + rand() * 5;
        const bright = rand() > 0.45;
        ctx.fillStyle = bright ? hexRgba(light, 0.06 + rand() * 0.1) : hexRgba(dark, 0.05 + rand() * 0.09);
        ctx.fillRect(x, rand() * h * 0.5, sw, h * (0.3 + rand() * 0.7));
      }
      for (let i = 0; i < 18; i += 1) {
        const y = rand() * h;
        ctx.fillStyle = hexRgba(light, 0.05 + rand() * 0.05);
        ctx.fillRect(0, y, w, 1 + rand() * 2);
      }
      // 侧向明暗：迎光棱边提亮、背光侧压暗（加深侧影，强化竖向肋的棱线）
      const sideShade = ctx.createLinearGradient(0, 0, w, 0);
      sideShade.addColorStop(0, 'rgba(30,22,12,0.4)');
      sideShade.addColorStop(0.22, 'rgba(30,22,12,0)');
      sideShade.addColorStop(0.78, 'rgba(245,238,206,0.1)');
      sideShade.addColorStop(1, 'rgba(30,22,12,0.32)');
      ctx.fillStyle = sideShade;
      ctx.fillRect(0, 0, w, h);
    }),
  );
}

interface GlazingTextureOptions {
  width?: number;
  height?: number;
  cols: number;
  rows: number;
  seed: number;
  frame: string;
  glassTop: string;
  glassMid: string;
  glassBottom: string;
  sheen: string;
  litColor: string;
  litChance: number;
  blindChance: number;
  blindColor: string;
}

/**
 * 深蓝灰低反光玻璃幕墙贴图对（diffuse + emissive）。
 * 竖向网格与几何竖梃逐格对齐（cols × rows 即该幕墙真实分格数）；
 * 自发光贴图只为少量使用中的房间绘制暖光，供黄金时刻 / 黄昏 bloom 点亮。
 */
function createGlazingTextures(options: GlazingTextureOptions): {
  map: THREE.CanvasTexture | null;
  emissive: THREE.CanvasTexture | null;
} {
  const w = options.width ?? 1024;
  const h = options.height ?? 512;
  const rand = mulberry(options.seed);
  const { cols, rows } = options;
  const cells: Array<{ tone: number; sheen: number; sheenBand: number; blind: number; blindTop: boolean; lit: number; litShift: number }> = [];
  for (let i = 0; i < cols * rows; i += 1) {
    cells.push({
      tone: (rand() - 0.5) * 0.14,
      sheen: 0.06 + rand() * 0.12,
      sheenBand: 0.2 + rand() * 0.35,
      blind: rand() < options.blindChance ? 0.25 + rand() * 0.45 : 0,
      blindTop: rand() < 0.5,
      lit: rand() < options.litChance ? 0.5 + rand() * 0.5 : 0,
      litShift: rand(),
    });
  }
  const cellW = w / cols;
  const cellH = h / rows;
  const frameW = Math.max(4, Math.round(Math.min(cellW, cellH) * 0.05));

  const map = srgb(
    createCanvasTexture(w, h, (ctx) => {
      ctx.fillStyle = options.frame;
      ctx.fillRect(0, 0, w, h);
      for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
          const cell = cells[row * cols + col]!;
          const px = col * cellW + frameW / 2;
          const py = row * cellH + frameW / 2;
          const pw = cellW - frameW;
          const ph = cellH - frameW;
          // 深蓝灰 / 青铜色玻璃：上浅下深，低反光
          const glass = ctx.createLinearGradient(0, py, 0, py + ph);
          glass.addColorStop(0, options.glassTop);
          glass.addColorStop(0.42, options.glassMid);
          glass.addColorStop(1, options.glassBottom);
          ctx.fillStyle = glass;
          ctx.fillRect(px, py, pw, ph);
          ctx.fillStyle = cell.tone > 0 ? `rgba(245,245,230,${cell.tone})` : `rgba(6,10,14,${-cell.tone})`;
          ctx.fillRect(px, py, pw, ph);
          ctx.save();
          ctx.beginPath();
          ctx.rect(px, py, pw, ph);
          ctx.clip();
          // 克制的斜向天光反射 + 铜色环境反射带
          ctx.fillStyle = hexRgba(options.sheen, cell.sheen);
          ctx.beginPath();
          ctx.moveTo(px + pw * cell.sheenBand, py);
          ctx.lineTo(px + pw * (cell.sheenBand + 0.18), py);
          ctx.lineTo(px + pw * (cell.sheenBand - 0.22), py + ph);
          ctx.lineTo(px + pw * (cell.sheenBand - 0.4), py + ph);
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = 'rgba(150,112,68,0.09)';
          ctx.fillRect(px, py + ph * 0.62, pw, ph * 0.18);
          // 百叶 / 窗帘
          if (cell.blind > 0) {
            const cover = cell.blind;
            const by = cell.blindTop ? py : py + ph * (1 - cover);
            ctx.fillStyle = hexRgba(options.blindColor, 0.3 + cell.blind * 0.3);
            ctx.fillRect(px, by, pw, ph * cover);
            ctx.strokeStyle = 'rgba(40,34,26,0.22)';
            ctx.lineWidth = 1;
            for (let ly = by + 3; ly < by + ph * cover; ly += 4) {
              ctx.beginPath();
              ctx.moveTo(px, ly);
              ctx.lineTo(px + pw, ly);
              ctx.stroke();
            }
          }
          // 室内暖光（少数亮窗）
          if (cell.lit > 0) {
            const lx = px + pw * (0.35 + cell.litShift * 0.3);
            const ly = py + ph * 0.68;
            const glow = ctx.createRadialGradient(lx, ly, 2, lx, ly, ph * 0.72);
            glow.addColorStop(0, hexRgba(options.litColor, 0.5 * cell.lit));
            glow.addColorStop(0.6, hexRgba(options.litColor, 0.2 * cell.lit));
            glow.addColorStop(1, hexRgba(options.litColor, 0));
            ctx.fillStyle = glow;
            ctx.fillRect(px, py, pw, ph);
          }
          // 楼层窗槛带
          ctx.fillStyle = 'rgba(12,12,12,0.28)';
          ctx.fillRect(px, py + ph * 0.86, pw, ph * 0.14);
          ctx.fillStyle = 'rgba(190,160,115,0.1)';
          ctx.fillRect(px, py + ph * 0.85, pw, 1);
          ctx.restore();
          // 窗格内阴影 + 细框
          ctx.strokeStyle = 'rgba(5,7,9,0.55)';
          ctx.lineWidth = 2;
          ctx.strokeRect(px + 1, py + 1, pw - 2, ph - 2);
          ctx.fillStyle = 'rgba(5,7,9,0.25)';
          ctx.fillRect(px, py, pw, 2);
          ctx.fillRect(px, py, 2, ph);
        }
      }
      // 深铜竖梃 / 横梃受光棱边（低亮度，避免泛白）
      ctx.strokeStyle = 'rgba(186,154,106,0.22)';
      ctx.lineWidth = 1.5;
      for (let col = 0; col <= cols; col += 1) {
        const x = col * cellW;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
      for (let row = 0; row <= rows; row += 1) {
        const y = row * cellH;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
    }),
  );

  const emissive = srgb(
    createCanvasTexture(w, h, (ctx) => {
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, w, h);
      for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
          const cell = cells[row * cols + col]!;
          if (cell.lit <= 0) continue;
          const px = col * cellW + frameW / 2;
          const py = row * cellH + frameW / 2;
          const pw = cellW - frameW;
          const ph = cellH - frameW;
          const g = ctx.createLinearGradient(0, py, 0, py + ph);
          g.addColorStop(0, hexRgba(options.litColor, 0.08 * cell.lit));
          g.addColorStop(0.45, hexRgba(options.litColor, 0.7 * cell.lit));
          g.addColorStop(0.88, hexRgba(options.litColor, 0.5 * cell.lit));
          g.addColorStop(1, hexRgba(options.litColor, 0.15 * cell.lit));
          ctx.fillStyle = g;
          ctx.fillRect(px, py + ph * 0.28, pw, ph * 0.58);
          // 顶部室内灯带
          ctx.fillStyle = hexRgba('#f5e6b8', 0.5 * cell.lit);
          ctx.fillRect(px + pw * 0.12, py + ph * 0.16, pw * 0.76, Math.max(2, ph * 0.035));
        }
      }
    }),
  );

  for (const tex of [map, emissive]) {
    if (!tex) continue;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
  }
  return { map, emissive };
}

/** 首层大堂玻璃：8 格 × 2 层，中轴门厅暖光内透（diffuse + emissive，逐格对齐）。 */
function createLobbyGlazingTextures(): {
  map: THREE.CanvasTexture | null;
  emissive: THREE.CanvasTexture | null;
} {
  const w = 1024;
  const h = 256;
  const cols = 8;
  const rows = 2;
  const cellW = w / cols;
  const cellH = h / rows;
  const frameW = 7;
  const warmth = [0.3, 0.42, 0.68, 0.96, 0.96, 0.68, 0.42, 0.3];

  const map = srgb(
    createCanvasTexture(w, h, (ctx) => {
      ctx.fillStyle = '#241f1a';
      ctx.fillRect(0, 0, w, h);
      for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
          const px = col * cellW + frameW / 2;
          const py = row * cellH + frameW / 2;
          const pw = cellW - frameW;
          const ph = cellH - frameW;
          const glass = ctx.createLinearGradient(0, py, 0, py + ph);
          glass.addColorStop(0, '#2c3d47');
          glass.addColorStop(0.45, '#1a2730');
          glass.addColorStop(1, '#101920');
          ctx.fillStyle = glass;
          ctx.fillRect(px, py, pw, ph);
          ctx.save();
          ctx.beginPath();
          ctx.rect(px, py, pw, ph);
          ctx.clip();
          const glow = warmth[col] ?? 0.3;
          if (row === 1) {
            // 首层大堂：暖色室内光自下而上衰减
            const interior = ctx.createLinearGradient(0, py, 0, py + ph);
            interior.addColorStop(0, hexRgba('#f5d9a2', 0.1 * glow));
            interior.addColorStop(0.42, hexRgba('#f0b96a', 0.3 * glow));
            interior.addColorStop(0.78, hexRgba('#e7a453', 0.62 * glow));
            interior.addColorStop(1, hexRgba('#c9843c', 0.74 * glow));
            ctx.fillStyle = interior;
            ctx.fillRect(px, py, pw, ph);
            // 服务台剪影
            if (col >= 2 && col <= 5) {
              ctx.fillStyle = `rgba(38,26,16,${0.32 + 0.2 * glow})`;
              ctx.fillRect(px + pw * 0.16, py + ph * 0.66, pw * 0.68, ph * 0.11);
              ctx.fillStyle = 'rgba(245,224,170,0.16)';
              ctx.fillRect(px + pw * 0.16, py + ph * 0.66, pw * 0.68, 2);
            }
            // 内侧柱剪影
            ctx.fillStyle = 'rgba(30,22,14,0.28)';
            ctx.fillRect(px + pw * 0.08, py, pw * 0.07, ph);
            // 门厅吊灯
            for (let k = 0; k < 3; k += 1) {
              const lx = px + pw * (0.3 + k * 0.2);
              ctx.fillStyle = hexRgba('#f5f0cd', 0.75 * glow);
              ctx.beginPath();
              ctx.arc(lx, py + ph * 0.2, 2.4, 0, Math.PI * 2);
              ctx.fill();
            }
          } else {
            // 上部横亮子：暗玻璃 + 顶部室内灯槽
            const cove = ctx.createLinearGradient(0, py, 0, py + ph);
            cove.addColorStop(0, hexRgba('#f5dc9f', 0.06 * glow));
            cove.addColorStop(0.72, hexRgba('#f2bd70', 0.16 * glow));
            cove.addColorStop(0.86, hexRgba('#f5dca5', 0.42 * glow));
            cove.addColorStop(1, hexRgba('#c9904c', 0.12 * glow));
            ctx.fillStyle = cove;
            ctx.fillRect(px, py, pw, ph);
          }
          // 低角度斜向反光 + 铜色反射带
          ctx.fillStyle = 'rgba(160,184,198,0.07)';
          ctx.beginPath();
          ctx.moveTo(px + pw * 0.1, py);
          ctx.lineTo(px + pw * 0.32, py);
          ctx.lineTo(px + pw * 0.02, py + ph);
          ctx.lineTo(px - pw * 0.2, py + ph);
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = 'rgba(150,112,68,0.08)';
          ctx.fillRect(px, py + ph * 0.34, pw, ph * 0.16);
          ctx.restore();
          // 中轴双开门缝
          if (row === 1 && (col === 3 || col === 4)) {
            const seamX = col === 3 ? px + pw - frameW * 0.5 : px + frameW * 0.5;
            ctx.fillStyle = 'rgba(20,16,12,0.75)';
            ctx.fillRect(seamX - 2, py, 4, ph);
          }
          ctx.strokeStyle = 'rgba(5,7,9,0.5)';
          ctx.lineWidth = 2;
          ctx.strokeRect(px + 1, py + 1, pw - 2, ph - 2);
        }
      }
      // 深铜竖梃 / 横梃受光棱边
      ctx.strokeStyle = 'rgba(190,158,110,0.2)';
      ctx.lineWidth = 1.5;
      for (let col = 0; col <= cols; col += 1) {
        ctx.beginPath();
        ctx.moveTo(col * cellW, 0);
        ctx.lineTo(col * cellW, h);
        ctx.stroke();
      }
      for (let row = 0; row <= rows; row += 1) {
        ctx.beginPath();
        ctx.moveTo(0, row * cellH);
        ctx.lineTo(w, row * cellH);
        ctx.stroke();
      }
    }),
  );

  const emissive = srgb(
    createCanvasTexture(w, h, (ctx) => {
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, w, h);
      for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
          const px = col * cellW + frameW / 2;
          const py = row * cellH + frameW / 2;
          const pw = cellW - frameW;
          const ph = cellH - frameW;
          const glow = warmth[col] ?? 0.3;
          if (row === 1) {
            const interior = ctx.createLinearGradient(0, py, 0, py + ph);
            interior.addColorStop(0, hexRgba('#f5d9a2', 0.06 * glow));
            interior.addColorStop(0.4, hexRgba('#f5c074', 0.42 * glow));
            interior.addColorStop(0.78, hexRgba('#f5c57c', 0.82 * glow));
            interior.addColorStop(1, hexRgba('#d99146', 0.58 * glow));
            ctx.fillStyle = interior;
            ctx.fillRect(px, py, pw, ph);
            // 吊灯亮点
            for (let k = 0; k < 3; k += 1) {
              const lx = px + pw * (0.3 + k * 0.2);
              ctx.fillStyle = hexRgba('#f5f2d6', 0.9 * glow);
              ctx.beginPath();
              ctx.arc(lx, py + ph * 0.2, 2.6, 0, Math.PI * 2);
              ctx.fill();
            }
            // 服务台剪影（发光图上挖暗，保持层次）
            if (col >= 2 && col <= 5) {
              ctx.fillStyle = 'rgba(0,0,0,0.42)';
              ctx.fillRect(px + pw * 0.16, py + ph * 0.66, pw * 0.68, ph * 0.11);
            }
          } else {
            const cove = ctx.createLinearGradient(0, py, 0, py + ph);
            cove.addColorStop(0, hexRgba('#f5e2ad', 0.04 * glow));
            cove.addColorStop(0.8, hexRgba('#f5d596', 0.34 * glow));
            cove.addColorStop(0.9, hexRgba('#f5f0cf', 0.72 * glow));
            cove.addColorStop(1, hexRgba('#c9904c', 0.18 * glow));
            ctx.fillStyle = cove;
            ctx.fillRect(px, py, pw, ph);
          }
          if (row === 1 && (col === 3 || col === 4)) {
            const seamX = col === 3 ? px + pw - frameW * 0.5 : px + frameW * 0.5;
            ctx.fillStyle = '#000000';
            ctx.fillRect(seamX - 2, py, 4, ph);
          }
        }
      }
    }),
  );

  for (const tex of [map, emissive]) {
    if (!tex) continue;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
  }
  return { map, emissive };
}

export function createCivicCenterLandmark(options: LandmarkBuildOptions = {}): LandmarkBuildResult {
  const palette = new MaterialPalette(options.materials);
  const group = new THREE.Group();
  const colliders: ColliderSegment[] = [];

  /* ---------------- 材质贴图（实景校准：浅冷灰花岗岩 / 深蓝灰玻璃 / 浅灰铺装） ---------------- */
  const travertineTex = createTravertineTexture({
    base: '#a89b85',
    band: '#978b76',
    light: '#c0b59e',
    joint: 'rgba(44,39,30,0.58)',
    rows: 7,
    cols: 4,
    seed: 61,
  });
  if (travertineTex) {
    travertineTex.wrapS = THREE.RepeatWrapping;
    travertineTex.wrapT = THREE.RepeatWrapping;
    travertineTex.repeat.set(5, 3);
  }
  const finTex = createTravertineGrainTexture('#b3a992', '#c9c1ad', '#7a7160', 71);
  if (finTex) {
    finTex.wrapS = THREE.RepeatWrapping;
    finTex.wrapT = THREE.RepeatWrapping;
  }
  const plinthTex = srgb(
    createWeatheredStoneTexture({
      base: '#908e84',
      mortar: 'rgba(48,46,42,0.5)',
      accent: '#87857c',
      accentChance: 0.18,
      rows: 3,
      cols: 6,
      grime: 0.5,
      seed: 63,
    }),
  );
  if (plinthTex) {
    plinthTex.wrapS = THREE.RepeatWrapping;
    plinthTex.wrapT = THREE.RepeatWrapping;
    plinthTex.repeat.set(9, 1.5);
  }
  const plazaTex = srgb(
    createWeatheredStoneTexture({
      base: '#93948f',
      mortar: 'rgba(48,49,46,0.48)',
      accent: '#888983',
      accentChance: 0.2,
      rows: 4,
      cols: 4,
      grime: 0.36,
      variation: 0.08,
      seed: 65,
    }),
  );
  if (plazaTex) {
    plazaTex.wrapS = THREE.RepeatWrapping;
    plazaTex.wrapT = THREE.RepeatWrapping;
    plazaTex.repeat.set(14, 9);
  }
  const axisTex = srgb(
    createWeatheredStoneTexture({
      base: '#9e9889',
      mortar: 'rgba(52,50,44,0.5)',
      accent: '#928c7d',
      accentChance: 0.22,
      rows: 3,
      cols: 2,
      grime: 0.3,
      variation: 0.07,
      seed: 67,
    }),
  );
  if (axisTex) {
    axisTex.wrapS = THREE.RepeatWrapping;
    axisTex.wrapT = THREE.RepeatWrapping;
    axisTex.repeat.set(2, 3);
  }
  const stepTex = srgb(
    createWeatheredStoneTexture({
      base: '#85857f',
      mortar: 'rgba(40,40,38,0.46)',
      accent: '#7d7d77',
      accentChance: 0.14,
      rows: 1,
      cols: 4,
      grime: 0.3,
      variation: 0.05,
      seed: 69,
    }),
  );
  if (stepTex) {
    stepTex.wrapS = THREE.RepeatWrapping;
    stepTex.wrapT = THREE.RepeatWrapping;
    stepTex.repeat.set(3, 1);
  }

  // 玻璃幕墙：实景校准的深蓝灰低反光玻璃 + 冷灰框格（网格与几何竖梃逐格对齐）
  const centralGlazing = createGlazingTextures({
    width: 1024,
    height: 512,
    cols: 10,
    rows: 4,
    seed: 81,
    frame: '#262b2e',
    glassTop: '#3f5562',
    glassMid: '#21343f',
    glassBottom: '#131d25',
    sheen: '#a8bcc9',
    litColor: '#e6c485',
    litChance: 0.13,
    blindChance: 0.16,
    blindColor: '#b7ab94',
  });
  const wingGlazing = createGlazingTextures({
    width: 1024,
    height: 512,
    cols: 8,
    rows: 4,
    seed: 83,
    frame: '#262b2e',
    glassTop: '#3b5260',
    glassMid: '#1f313c',
    glassBottom: '#121c24',
    sheen: '#a3b8c5',
    litColor: '#e6c485',
    litChance: 0.17,
    blindChance: 0.18,
    blindColor: '#b7ab94',
  });
  const deepGlazing = createGlazingTextures({
    width: 512,
    height: 512,
    cols: 5,
    rows: 4,
    seed: 85,
    frame: '#24292c',
    glassTop: '#314652',
    glassMid: '#1a2a34',
    glassBottom: '#101920',
    sheen: '#93a8b5',
    litColor: '#dfbd80',
    litChance: 0.18,
    blindChance: 0.14,
    blindColor: '#ab9f89',
  });
  const lobbyGlazing = createLobbyGlazingTextures();

  const foliageCard = createFoliageCardMaterial({
    seed: 913,
    palette: ['#385532', '#48673b', '#5c7c44', '#70904b', '#456038'],
  });
  // 花带叶片簇卡片（有机团簇替代低面数球体“圆点花”）
  const flowerCard = createFoliageCardMaterial({
    seed: 521,
    palette: ['#b9534f', '#cf6a5e', '#d9a04e', '#e0c25e', '#a8453f', '#6f8a48'],
    leaves: 120,
    roughness: 0.92,
  });

  const stoneLight = palette.standard('civic-stone-light', { color: 0xc1beb1, roughness: 0.82 });
  const stoneGrey = palette.standard('civic-stone-grey', { color: 0x94958f, roughness: 0.88 });
  const stonePanel = palette.standard('civic-stone-panel', { color: 0xf5f5f5, roughness: 0.86, map: travertineTex });
  const stoneMid = palette.standard('civic-stone-mid', { color: 0x817c70, roughness: 0.86 });
  const travertinePlain = palette.standard('civic-travertine-plain', { color: 0xa49c8a, roughness: 0.84 });
  const plinthStone = palette.standard('civic-plinth-stone', { color: 0xf5f5f5, roughness: 0.9, map: plinthTex });
  const plazaPaving = palette.standard('civic-plaza', { color: 0xf5f5f5, roughness: 0.93, map: plazaTex });
  const axisPaving = palette.standard('civic-axis-paving', { color: 0xf5f5f5, roughness: 0.9, map: axisTex });
  const marbleStep = palette.standard('civic-marble-step', { color: 0xf5f5f5, roughness: 0.55, metalness: 0.06, map: stepTex });
  const finStone = palette.standard('civic-fin-stone', { color: 0xf5f5f5, roughness: 0.82, map: finTex });
  const glassBlue = palette.standard('civic-glass', { color: 0xf5f5f5, roughness: 0.52, metalness: 0.16, map: centralGlazing.map });
  const glassWing = palette.standard('civic-glass-wing', { color: 0xf5f5f5, roughness: 0.52, metalness: 0.16, map: wingGlazing.map });
  const glassDeep = palette.standard('civic-glass-deep', { color: 0xf5f5f5, roughness: 0.5, metalness: 0.18, map: deepGlazing.map });
  const glassLobby = palette.standard('civic-lobby-glass', { color: 0xf5f5f5, roughness: 0.4, metalness: 0.14, map: lobbyGlazing.map });
  const skylightGlass = palette.standard('civic-skylight', { color: 0x35505e, roughness: 0.32, metalness: 0.35 });
  const metalDark = palette.standard('civic-metal-dark', { color: 0x2b2622, roughness: 0.52, metalness: 0.55 });
  const metalMid = palette.standard('civic-metal-mid', { color: 0x5f5547, roughness: 0.46, metalness: 0.6 });
  const mullion = palette.standard('civic-mullion', { color: 0x27221d, roughness: 0.5, metalness: 0.55 });
  // 实景校准：浅银灰阳极氧化铝幕墙竖梃（与深蓝灰玻璃形成高对比格栅，量化为半光金属同桶）
  const mullionAlum = palette.standard('civic-mullion-alum', { color: 0xb6bbb8, roughness: 0.46, metalness: 0.42 });
  const bronzeTrim = palette.standard('civic-bronze-trim', { color: 0x86724f, roughness: 0.42, metalness: 0.62 });
  // 实景校准：庄重市政深红底金字标识（0x7d1f1b 深红，量化为半光金属同桶）
  const signBoard = palette.standard('civic-sign-board', { color: 0x7d1f1b, roughness: 0.62, metalness: 0.35 });
  // 实景校准：国旗深红（哑光非金属同桶）与广场深灰绿花岗岩防撞柱（哑光非金属同桶）
  const flagRed = palette.standard('civic-flag-red', { color: 0xa82721, roughness: 0.8, metalness: 0.02 });
  const stoneBollard = palette.standard('civic-stone-bollard', { color: 0x4f6059, roughness: 0.85, metalness: 0.04 });
  const soil = palette.standard('civic-soil', { color: 0x5d4d3c, roughness: 1 });
  const hedge = palette.standard('civic-hedge', { color: 0x3a582d, roughness: 0.95, flatShading: true });
  const trunk = palette.standard('civic-trunk', { color: PALETTE.trunk, roughness: 0.95 });
  // 夜景暖光随时段渐变：午后仅保留微弱灯丝本色（不泛白），黄金时刻渐亮，黄昏进入 bloom
  const lampGlow = bindDuskEmissive(
    palette.standard('civic-lamp-glow', {
      color: 0xf5f3dc,
      roughness: 0.4,
      emissive: 0xf5e7bf,
      emissiveIntensity: 0,
    }),
    0.15,
    0.6,
    1.3,
  );
  const lampMetal = palette.standard('civic-lamp-metal', { color: 0x4d4438, roughness: 0.5, metalness: 0.55 });
  // 竖向肋洗墙灯带：黄昏最亮，午后压暗避免洞石肋泛白
  const grazingLight = bindDuskEmissive(
    palette.standard('civic-grazing-light', {
      color: 0xf5e7c4,
      roughness: 0.4,
      emissive: 0xf5c683,
      emissiveIntensity: 0,
    }),
    0.32,
    0.9,
    1.45,
  );
  const lobbyGlow = bindDuskEmissive(
    palette.standard('civic-lobby-glow', {
      color: 0xf5f0d6,
      roughness: 0.4,
      emissive: 0xf5d79a,
      emissiveIntensity: 0,
    }),
    0.3,
    0.8,
    1.25,
  );
  const bollardGlow = bindDuskEmissive(
    palette.standard('civic-bollard-glow', {
      color: 0xf5e9c8,
      roughness: 0.4,
      emissive: 0xf5cd8a,
      emissiveIntensity: 0,
    }),
    0.16,
    0.62,
    1.4,
  );

  // 将自发光贴图挂到幕墙材质上（有覆盖材质时尊重外部覆盖），并接入时段渐变
  const applyEmissiveMap = (
    mat: THREE.MeshStandardMaterial,
    key: string,
    emissiveMap: THREE.Texture | null,
    ramp: readonly [number, number, number],
  ): void => {
    if (!emissiveMap || options.materials?.[key]) return;
    mat.emissiveMap = emissiveMap;
    mat.emissive.set(0xf5f5f5);
    mat.emissiveIntensity = ramp[0];
    mat.needsUpdate = true;
    bindDuskEmissive(mat, ramp[0], ramp[1], ramp[2]);
  };
  applyEmissiveMap(glassBlue, 'civic-glass', centralGlazing.emissive, [0.22, 0.45, 0.8]);
  applyEmissiveMap(glassWing, 'civic-glass-wing', wingGlazing.emissive, [0.22, 0.45, 0.8]);
  applyEmissiveMap(glassDeep, 'civic-glass-deep', deepGlazing.emissive, [0.2, 0.42, 0.75]);
  applyEmissiveMap(glassLobby, 'civic-lobby-glass', lobbyGlazing.emissive, [0.32, 0.6, 1.0]);

  /* ---------------- 黄昏立面洗墙（加色贴图，嵌在玻璃幕墙与洞石竖肋之间） ---------------- */
  const facadeWashTex = srgb(
    createCanvasTexture(128, 256, (ctx, w, h) => {
      const v = ctx.createLinearGradient(0, 0, 0, h);
      v.addColorStop(0, 'rgba(245,198,120,0)');
      v.addColorStop(0.45, 'rgba(245,200,124,0.14)');
      v.addColorStop(0.82, 'rgba(245,206,134,0.52)');
      v.addColorStop(1, 'rgba(245,214,146,0.82)');
      ctx.fillStyle = v;
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'destination-in';
      const edge = ctx.createLinearGradient(0, 0, w, 0);
      edge.addColorStop(0, 'rgba(0,0,0,0)');
      edge.addColorStop(0.08, 'rgba(0,0,0,1)');
      edge.addColorStop(0.92, 'rgba(0,0,0,1)');
      edge.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = edge;
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'source-over';
    }),
  );
  const facadeWashMat = bindDuskMaterial(
    new THREE.MeshBasicMaterial({
      map: facadeWashTex,
      color: facadeWashTex ? 0xf5f5f5 : 0xf5c884,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
    (material, factor) => {
      material.opacity = 0.4 * factor;
    },
  );
  // 洗墙平面先归集，收尾前合并为一个 InstancedMesh（单次 draw call；共享材质保留 onBeforeRender 时段驱动）
  const civicWashItems: Array<{ w: number; h: number; x: number; y: number; z: number }> = [];
  const addCivicWash = (width: number, height: number, x: number, yCenter: number, z: number): void => {
    civicWashItems.push({ w: width, h: height, x, y: yCenter, z });
  };
  const flushCivicWashes = (): void => {
    if (civicWashItems.length === 0) return;
    const wash = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), facadeWashMat, civicWashItems.length);
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    civicWashItems.forEach((item, index) => {
      position.set(item.x, item.y, item.z);
      scale.set(item.w, item.h, 1);
      matrix.compose(position, quaternion, scale);
      wash.setMatrixAt(index, matrix);
    });
    wash.instanceMatrix.needsUpdate = true;
    wash.computeBoundingSphere();
    wash.castShadow = false;
    wash.receiveShadow = false;
    wash.userData.preserveShadows = true;
    wash.userData.noMerge = true;
    group.add(wash);
    civicWashItems.length = 0;
  };

  const addGlowBox = (mat: THREE.Material, w: number, h: number, d: number, x: number, yBottom: number, z: number): THREE.Mesh => {
    const mesh = addBox(group, mat, w, h, d, x, yBottom, z);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.userData.preserveShadows = true;
    return mesh;
  };
  const addGroundBox = (mat: THREE.Material, w: number, h: number, d: number, x: number, yBottom: number, z: number): THREE.Mesh => {
    const mesh = addBox(group, mat, w, h, d, x, yBottom, z);
    mesh.castShadow = false;
    mesh.userData.preserveShadows = true;
    return mesh;
  };

  /* ---------------- 前广场铺装（中灰暖石，避免过曝白板） ---------------- */
  addGroundBox(plazaPaving, 108, BASE, 72, 0, 0, 9);
  // 中轴引导铺装
  addGroundBox(axisPaving, 11.2, 0.035, 14.4, 0, BASE, 37.9);
  for (const side of [-1, 1]) {
    addGroundBox(bronzeTrim, 0.18, 0.045, 14.4, side * 5.78, BASE, 37.9);
  }
  // 横向铺装分带（实景校准：等距浅灰花岗岩分带节奏 + 台基上层礼仪铺装带）
  for (const bz of [35.4, 39.4, 43.2]) {
    addGroundBox(stoneMid, 62, 0.03, 0.55, 0, BASE, bz);
  }

  /* ---------------- 建筑台基（暖灰洞石侧壁 + 中灰铺装压顶） ---------------- */
  addBox(group, plinthStone, 104, 1.42, 58, 0, BASE, -3);
  addBox(group, metalDark, 104.24, 0.16, 58.24, 0, BASE, -3);
  addGroundBox(plazaPaving, 104.44, 0.08, 58.44, 0, PLINTH - 0.08, -3);
  // 上层平台阶梯铺装节奏：三道浅灰花岗岩横向分带 + 中轴铜条延展（与下方大台阶/中轴铺装对位）
  for (const tz of [22.7, 23.5, 24.3]) {
    addGroundBox(stoneMid, 50, 0.018, 0.32, 0, PLINTH, tz);
  }
  for (const side of [-1, 1]) {
    addGroundBox(bronzeTrim, 0.18, 0.02, 3.0, side * 5.78, PLINTH, 23.5);
  }

  /* ---------------- 入口大台阶（暖灰石踏步 + 深铜防滑鼻 + 踏步灯带） ---------------- */
  const STEP_COUNT = 8;
  const STEP_RISE = (PLINTH - BASE) / STEP_COUNT;
  const STEP_PITCH = 0.6;
  for (let i = 1; i <= STEP_COUNT; i += 1) {
    const top = PLINTH - i * STEP_RISE;
    const w = 38 + i * 0.9;
    const zc = 26 + (i - 0.5) * STEP_PITCH;
    addBox(group, marbleStep, w, top - BASE, 0.64, 0, BASE, zc);
    // 深铜防滑鼻（与踏面齐平）
    addBox(group, metalDark, w, 0.05, 0.1, 0, top - 0.05, zc + 0.29);
    // 暖色踏步灯带（嵌于踢面下沿，黄昏点亮）
    addGlowBox(grazingLight, w - 1.6, 0.032, 0.04, 0, top - 0.095, zc + 0.325);
  }
  // 台阶两侧洞石垂带矮墙 + 铜扶手
  for (const side of [-1, 1]) {
    const cx = side * 24.0;
    addBox(group, travertinePlain, 2.6, 1.38, 6.4, cx, BASE, 29.0);
    addBox(group, stoneLight, 2.84, 0.12, 6.64, cx, 1.5, 29.0);
    addBox(group, bronzeTrim, 0.06, 0.1, 6.1, side * 22.71, 1.02, 29.0);
    addGlowBox(grazingLight, 0.045, 0.035, 5.7, side * 22.685, 1.44, 29.0);
    for (const pz of [26.7, 29.0, 31.3]) {
      addCylinder(group, metalMid, 0.038, 0.042, 0.74, side * 23.3, 1.62, pz, 8);
    }
    addBox(group, metalMid, 0.08, 0.075, 6.1, side * 23.3, 2.36, 29.0);
    colliders.push(...rectColliders(cx, 29.0, 2.9, 6.7));
  }

  /* ---------------- 三段式建筑体量 ---------------- */
  const central = { x: 0, z: -8, w: 34, d: 40, h: 19 };
  const wing = { w: 26, d: 34, h: 13.5, z: -6 };
  const wingX = 36;
  const link = { x: 20, z: -8, w: 6.6, d: 16, h: 9.2 };

  const mullionItems: InstancedBoxItem[] = [];
  const mullionAlumItems: InstancedBoxItem[] = [];
  const finItems: InstancedBoxItem[] = [];
  const bronzeItems: InstancedBoxItem[] = [];
  const grazingItems: InstancedBoxItem[] = [];

  // 中央大厅（暖色洞石干挂板）
  addBox(group, stonePanel, central.w, central.h, central.d, central.x, PLINTH, central.z);

  // 两翼
  for (const side of [-1, 1]) {
    addBox(group, stonePanel, wing.w, wing.h, wing.d, side * wingX, PLINTH, wing.z);
    // 翼楼石材压顶与基座线脚
    addBox(group, stoneLight, wing.w + 0.4, 0.4, wing.d + 0.4, side * wingX, PLINTH + 12.8, wing.z);
    addBox(group, stoneMid, wing.w + 0.35, 0.5, wing.d + 0.35, side * wingX, PLINTH, wing.z);
    // 翼楼外侧面竖向窗带 + 深铜窗套
    const outerX = side * (wingX + wing.w / 2);
    for (const wz of [-19, -13, -7, -1, 5]) {
      addBox(group, glassDeep, 0.2, 8.4, 1.5, outerX + side * 0.06, PLINTH + 3.2, wz);
      addBox(group, bronzeTrim, 0.26, 0.22, 1.86, outerX + side * 0.08, PLINTH + 3.0, wz);
      addBox(group, bronzeTrim, 0.26, 0.22, 1.86, outerX + side * 0.08, PLINTH + 11.38, wz);
    }
    // 外侧面竖向洞石肋（窗间）
    for (const wz of [-19, -13, -7, -1]) {
      finItems.push({
        w: 0.62,
        h: 12.4,
        d: 0.34,
        x: side * (wingX + wing.w / 2 + 0.28),
        y: PLINTH + 7.4,
        z: wz + 3,
      });
    }
    // 翼楼屋顶深铜挑檐 + 洞石压顶
    addBox(group, metalDark, wing.w + 3.6, 0.55, wing.d + 3.6, side * wingX, PLINTH + wing.h, wing.z);
    addBox(group, stoneLight, wing.w + 4.0, 0.14, wing.d + 4.0, side * wingX, PLINTH + wing.h + 0.55, wing.z);
    // 翼楼檐口阴影挑边 + 铜质压顶线 + 与幕墙竖梃对位的竖向铜肋（打破平板檐口）
    addBox(group, mullion, wing.w + 3.8, 0.16, 0.16, side * wingX, PLINTH + wing.h, 12.79);
    addBox(group, bronzeTrim, wing.w + 3.94, 0.06, 0.24, side * wingX, PLINTH + wing.h + 0.16, 12.79);
    for (let i = 0; i <= 8; i += 1) {
      addBox(group, bronzeTrim, 0.18, 0.33, 0.12, side * wingX - 11.4 + i * 2.85, PLINTH + wing.h + 0.22, 12.82);
    }
    // 翼楼屋顶设备体块
    addBox(group, stoneMid, 8, 1.6, 10, side * wingX, PLINTH + wing.h + 0.69, wing.z - 4);

    /* 连廊（暗色玻璃连廊，退后形成内凹庭院） */
    const linkGlassH = link.h - 1.2 - 0.42;
    addBox(group, stoneGrey, link.w, 1.2, link.d, side * link.x, PLINTH, link.z);
    addBox(group, glassDeep, link.w - 0.5, linkGlassH, link.d - 0.5, side * link.x, PLINTH + 1.2, link.z);
    addBox(group, metalDark, link.w + 2.0, 0.42, link.d + 2.0, side * link.x, PLINTH + link.h - 0.42, link.z);
    // 连廊正面竖梃与横梃
    const linkFrontZ = link.z + (link.d - 0.5) / 2 + 0.06;
    for (let i = 0; i < 4; i += 1) {
      const lx = side * link.x - (link.w - 0.5) / 2 + (i * (link.w - 0.5)) / 3;
      addBox(group, mullion, 0.14, linkGlassH, 0.16, lx, PLINTH + 1.2, linkFrontZ);
    }
    for (let j = 0; j <= 3; j += 1) {
      const ly = PLINTH + 1.2 + (j * linkGlassH) / 3;
      addBox(group, mullion, link.w - 0.5, 0.12, 0.16, side * link.x, ly, linkFrontZ);
    }
    // 连廊檐下暖色灯带
    addGlowBox(grazingLight, link.w - 1.2, 0.04, 0.06, side * link.x, PLINTH + link.h - 0.5, linkFrontZ + 0.12);
  }

  /* ---------------- 玻璃幕墙系统 ---------------- */
  function addCurtainWall(
    xCenter: number,
    yBottom: number,
    zFace: number,
    width: number,
    height: number,
    cols: number,
    rows: number,
    glass: THREE.Material,
  ): void {
    // 玻璃面板（贴图分格与几何竖梃逐格对齐）
    addBox(group, glass, width, height, 0.26, xCenter, yBottom, zFace + 0.05);
    const zM = zFace + 0.27;
    for (let i = 0; i <= cols; i += 1) {
      const px = xCenter - width / 2 + (i * width) / cols;
      mullionItems.push({ w: 0.12, h: height + 0.08, d: 0.18, x: px, y: yBottom + height / 2, z: zM });
      // 竖梃立体压条：实景校准的浅银灰铝格栅（在深蓝灰玻璃上形成清晰高对比纵向分格）
      mullionAlumItems.push({ w: 0.22, h: height + 0.05, d: 0.24, x: px, y: yBottom + height / 2, z: zFace + 0.4 });
    }
    for (let j = 0; j <= rows; j += 1) {
      const py = yBottom + (j * height) / rows;
      // 浅银灰横梃（与竖梃同色，构成实景连贯通透的格栅）
      mullionAlumItems.push({ w: width + 0.08, h: 0.12, d: 0.16, x: xCenter, y: py, z: zM + 0.02 });
      // 层间窗槛阴影挑板（浅铝）+ 深色阴影凹线：仅在内部分格线设置，形成清晰水平阴影层次
      if (j > 0 && j < rows) {
        mullionAlumItems.push({ w: width + 0.12, h: 0.15, d: 0.44, x: xCenter, y: py, z: zFace + 0.39 });
        mullionItems.push({ w: width + 0.14, h: 0.04, d: 0.12, x: xCenter, y: py + 0.095, z: zFace + 0.56 });
      }
    }
  }

  // 中央大厅：上部大玻璃幕墙（10 × 4 分格）
  addCurtainWall(0, PLINTH + 5.0, 12.0, 26, 10.8, 10, 4, glassBlue);
  // 中央大厅：首层入口大堂玻璃（暖光室内，8 × 2 分格）
  addCurtainWall(0, PLINTH + 0.15, 12.0, 18.5, 4.85, 8, 2, glassLobby);
  // 中央大厅上部百叶带（实景立面特征：浅银灰水平百叶 + 深色背板，位于洞石肋顶之上、檐下暖石带之下）
  addBox(group, metalDark, 28.8, 1.92, 0.12, 0, 18.0, 12.04);
  for (let i = 0; i < 6; i += 1) {
    mullionAlumItems.push({ w: 28.4, h: 0.1, d: 0.28, x: 0, y: 18.2 + i * 0.33, z: 12.28 });
  }
  for (let i = 0; i <= 10; i += 1) {
    mullionAlumItems.push({ w: 0.12, h: 1.88, d: 0.32, x: -13 + i * 2.6, y: 18.96, z: 12.3 });
  }
  // 中央石材横带（实景校准浅暖灰洞石线脚）
  addBox(group, stoneLight, 34.6, 0.56, 40.6, 0, PLINTH + 4.62, central.z);
  addBox(group, stoneLight, 34.6, 0.6, 40.6, 0, PLINTH + 15.6, central.z);

  // 中央大厅竖向洞石肋（13 根）+ 肋侧暖色洗墙灯带
  for (let i = -6; i <= 6; i += 1) {
    const fx = i * 2.1;
    finItems.push({ w: 0.34, h: 11.2, d: 0.9, x: fx, y: PLINTH + 10.55, z: 12.42 });
    // 洗墙灯带嵌于肋条正面靠边位置（肋前沿 z = 12.87）：灯带背部 1.5 cm 埋入肋内，前沿凸出 2.5 cm，杜绝与肋面共面闪烁
    grazingItems.push({ w: 0.055, h: 9.4, d: 0.04, x: fx + 0.1, y: PLINTH + 10.3, z: 12.875 });
  }
  // 中央幕墙暖色上射洗墙（位于竖梃之前 0.10 m、洞石肋之后 0.41 m：被肋遮挡形成明暗竖向节奏）
  addCivicWash(25.8, 9.5, 0, PLINTH + 9.93, 12.46);
  // 幕墙顶部/底部暖色灯槽洗墙
  addGlowBox(grazingLight, 25.2, 0.05, 0.06, 0, PLINTH + 15.52, 12.74);
  // 中央大厅两侧通高洞石壁柱
  for (const side of [-1, 1]) {
    finItems.push({ w: 0.5, h: 11.5, d: 0.95, x: side * 13.72, y: PLINTH + 10.55, z: 12.45 });
    finItems.push({ w: 1.05, h: 15.55, d: 1.55, x: side * 15.95, y: PLINTH + 7.825, z: 12.25 });
  }
  // 入口门套（深铜金属）
  bronzeItems.push({ w: 0.55, h: 5.05, d: 0.9, x: -9.55, y: PLINTH + 2.625, z: 12.45 });
  bronzeItems.push({ w: 0.55, h: 5.05, d: 0.9, x: 9.55, y: PLINTH + 2.625, z: 12.45 });
  bronzeItems.push({ w: 19.65, h: 0.5, d: 0.95, x: 0, y: PLINTH + 5.05, z: 12.45 });
  // 中轴双开门框与门把手
  for (const dx of [-2.25, 0, 2.25]) {
    bronzeItems.push({ w: 0.14, h: 3.2, d: 0.18, x: dx, y: PLINTH + 1.75, z: 12.5 });
  }
  bronzeItems.push({ w: 4.6, h: 0.14, d: 0.18, x: 0, y: PLINTH + 3.3, z: 12.5 });
  for (const hx of [-0.42, 0.42]) {
    bronzeItems.push({ w: 0.05, h: 1.0, d: 0.08, x: hx, y: PLINTH + 1.75, z: 12.56 });
  }

  // 两翼玻璃幕墙（8 × 4 分格）+ 洞石竖肋 + 洗墙灯带
  for (const side of [-1, 1]) {
    addCurtainWall(side * wingX, PLINTH + 1.45, 11.0, 22.8, 10.25, 8, 4, glassWing);
    // 翼楼正面下石材线脚与基座
    addBox(group, stoneLight, 26.4, 0.42, 0.5, side * wingX, PLINTH + 1.05, 11.1);
    addBox(group, stoneMid, 26.2, 0.35, 0.42, side * wingX, PLINTH, 11.06);
    // 翼楼标识牌底带（深铜，15.6 × 1.42 m；下沿 13.57 与洞石肋顶齐平，上沿 14.99 距翼楼檐口 13 cm）
    addBox(group, signBoard, 15.6, 1.42, 0.3, side * wingX, PLINTH + 11.95, 11.17);
    // 标识两侧铜饰条（位于加宽后底带两端，与字面中线 14.28 对齐）
    for (const edge of [-1, 1]) {
      addBox(group, bronzeTrim, 2.6, 0.06, 0.08, side * wingX + edge * 6.1, PLINTH + 12.63, 11.35);
    }
    // 竖向洞石肋（7 根，顶边与翼楼标识带下沿齐平）
    for (let i = -3; i <= 3; i += 1) {
      const fx = side * wingX + i * 3.2;
      finItems.push({ w: 0.3, h: 10.6, d: 0.8, x: fx, y: PLINTH + 6.65, z: 11.35 });
      // 洗墙灯带嵌于肋条正面靠边位置（肋前沿 z = 11.75）：灯具背部埋入肋内 1 cm，前沿凸出 3 cm
      grazingItems.push({ w: 0.05, h: 9.0, d: 0.04, x: fx + 0.09, y: PLINTH + 6.55, z: 11.76 });
    }
    // 翼楼幕墙暖色上射洗墙（位于竖梃之前 0.09 m、洞石肋之后 0.3 m）
    addCivicWash(22.5, 9.4, side * wingX, PLINTH + 6.17, 11.45);
    // 幕墙两端洞石边肋
    for (const edge of [-1, 1]) {
      finItems.push({ w: 0.66, h: 10.8, d: 0.9, x: side * wingX + edge * 11.55, y: PLINTH + 6.75, z: 11.32 });
    }
  }

  // 集中实例化：竖梃、浅铝格栅与百叶、洞石肋、铜构件、洗墙灯带
  addInstancedBoxes(group, mullion, mullionItems);
  addInstancedBoxes(group, mullionAlum, mullionAlumItems);
  addInstancedBoxes(group, finStone, finItems);
  addInstancedBoxes(group, metalDark, bronzeItems);
  const grazingMesh = addInstancedBoxes(group, grazingLight, grazingItems);
  if (grazingMesh) {
    grazingMesh.castShadow = false;
    grazingMesh.receiveShadow = false;
    grazingMesh.userData.preserveShadows = true;
  }

  /* ---------------- 入口雨棚（深铜檐口 + 暖色吊顶 + 线性筒灯） ---------------- */
  addBox(group, metalDark, 32, 0.55, 10.4, 0, PLINTH + 5.45, 16.4);
  addBox(group, stoneLight, 29.6, 0.08, 9.8, 0, PLINTH + 5.37, 16.4);
  addBox(group, bronzeTrim, 32.4, 0.1, 0.26, 0, PLINTH + 6.0, 21.62);
  // 雨棚檐口立面分格：两侧铜质饰带 + 深色凹槽线 + 竖向铜肋 + 侧向回包（打破平板檐口）
  for (const side of [-1, 1]) {
    addBox(group, bronzeTrim, 9.7, 0.16, 0.22, side * 11.05, PLINTH + 5.56, 21.66);
    addBox(group, bronzeTrim, 9.7, 0.05, 0.14, side * 11.05, PLINTH + 5.47, 21.63);
    addBox(group, mullion, 9.6, 0.1, 0.14, side * 11.05, PLINTH + 5.82, 21.63);
    for (const rx of [8.6, 11.05, 13.5]) {
      addBox(group, bronzeTrim, 0.16, 0.5, 0.16, side * rx, PLINTH + 5.47, 21.64);
    }
    // 雨棚侧向回包饰带与竖肋
    addBox(group, bronzeTrim, 0.22, 0.16, 10.1, side * 16.06, PLINTH + 5.56, 16.4);
    for (const rz of [13.3, 16.4, 19.5]) {
      addBox(group, bronzeTrim, 0.16, 0.5, 0.16, side * 16.05, PLINTH + 5.47, rz);
    }
  }
  // 雨棚顶面铜质嵌框（高点机位可读的屋面轮廓收边）
  addBox(group, bronzeTrim, 31.4, 0.045, 0.16, 0, PLINTH + 6.0, 21.36);
  addBox(group, bronzeTrim, 31.4, 0.045, 0.16, 0, PLINTH + 6.0, 11.44);
  for (const side of [-1, 1]) {
    addBox(group, bronzeTrim, 0.16, 0.045, 10.08, side * 15.78, PLINTH + 6.0, 16.4);
  }
  for (const lz of [13.6, 16.4, 19.2]) {
    addGlowBox(lobbyGlow, 23, 0.035, 0.16, 0, PLINTH + 5.335, lz);
  }
  const canopyCols = [-12.6, -7.56, -2.52, 2.52, 7.56, 12.6];
  for (const cx of canopyCols) {
    addCylinder(group, metalMid, 0.2, 0.22, 5.45, cx, PLINTH, 20.3, 12);
    addCylinder(group, metalDark, 0.3, 0.34, 0.22, cx, PLINTH, 20.3, 12);
    addCylinder(group, bronzeTrim, 0.3, 0.24, 0.16, cx, PLINTH + 5.29, 20.3, 12);
    addCylinder(group, bronzeTrim, 0.23, 0.23, 0.06, cx, PLINTH + 0.22, 20.3, 12);
    colliders.push(...rectColliders(cx, 20.3, 0.72, 0.72));
  }

  /* ---------------- 中央屋顶深铜挑檐与采光天窗 ---------------- */
  addBox(group, metalDark, 40.5, 1.2, 46.5, 0, PLINTH + 19, -7.8);
  addBox(group, metalMid, 40.9, 0.14, 46.9, 0, PLINTH + 20.2, -7.8);
  // 檐口下暖石檐壁
  addBox(group, stoneLight, 34.6, 0.6, 40.6, 0, PLINTH + 18.5, central.z);
  // 檐下阴影凹槽 + 檐口底部深色挑边 + 铜质檐口线 + 与竖梃对位的竖向铜肋
  addBox(group, mullion, 34.9, 0.14, 0.14, 0, PLINTH + 18.36, 12.34);
  addBox(group, mullion, 40.7, 0.2, 0.18, 0, PLINTH + 19.0, 15.44);
  addBox(group, bronzeTrim, 40.9, 0.07, 0.26, 0, PLINTH + 19.2, 15.44);
  for (let i = 0; i <= 10; i += 1) {
    addBox(group, bronzeTrim, 0.2, 0.9, 0.14, -13 + i * 2.6, PLINTH + 19.28, 15.47);
  }
  // 采光天窗：玻璃体底面坐于屋面板（PLINTH+20.34），顶面 PLINTH+22.34
  const skylightBase = PLINTH + 20.34;
  const skylightH = 2.0;
  const skylightTop = skylightBase + skylightH; // PLINTH+22.34
  addBox(group, skylightGlass, 22, skylightH, 30, 0, skylightBase, -8);
  addBox(group, metalMid, 23.2, 0.28, 31.2, 0, skylightBase, -8);
  addBox(group, metalMid, 23.2, 0.28, 31.2, 0, skylightTop - 0.28, -8);
  const clerestoryItems: InstancedBoxItem[] = [];
  for (let i = 0; i <= 10; i += 1) {
    const px = -11 + (i * 22) / 10;
    clerestoryItems.push({ w: 0.16, h: skylightH, d: 0.2, x: px, y: skylightBase + skylightH / 2, z: -8 + 15.1 });
  }
  for (let j = 0; j <= 3; j += 1) {
    const py = skylightBase + 0.28 + (j * (skylightH - 0.56)) / 3;
    clerestoryItems.push({ w: 22.2, h: 0.12, d: 0.2, x: 0, y: py, z: -8 + 15.1 });
  }
  addInstancedBoxes(group, mullion, clerestoryItems);
  // 天窗双层压顶：一级浅色压条直接坐在窗顶框上（底面 = 窗顶 PLINTH+22.34，零悬空缝），
  // 二级深铜顶盖压在压条上（顶面 PLINTH+22.84，低于主标识板顶 PLINTH+22.94，不抢标识轮廓）
  addBox(group, metalMid, 24.4, 0.18, 32.6, 0, skylightTop, -8);
  addBox(group, metalDark, 26, 0.32, 34, 0, skylightTop + 0.18, -8);

  // 后立面玻璃横带（北侧）
  addBox(group, glassDeep, 30, 5.2, 0.25, 0, PLINTH + 8.2, central.z - central.d / 2 - 0.05);
  addBox(group, bronzeTrim, 30.6, 0.22, 0.42, 0, PLINTH + 8.2 + 5.2, central.z - central.d / 2 - 0.06);
  for (const side of [-1, 1]) {
    addBox(group, glassDeep, 20, 6.0, 0.25, side * wingX, PLINTH + 5.2, wing.z - wing.d / 2 - 0.05);
  }
  // 中央大厅侧立面竖向窗带 + 铜框
  for (const side of [-1, 1]) {
    for (const cz of [-22, -15, -8, -1]) {
      addBox(group, glassDeep, 0.2, 10.5, 1.6, side * (central.w / 2 + 0.05), PLINTH + 8.2, cz);
      for (const dz of [-0.86, 0.86]) {
        addBox(group, bronzeTrim, 0.28, 10.8, 0.14, side * (central.w / 2 + 0.06), PLINTH + 8.0, cz + dz);
      }
    }
  }

  /* ---------------- 中文标识牌（实景校准：庄重市政深红底 + 金字 + 深铜包边，清晰高对比） ---------------- */
  // 主标识：“鱼台市民中心”——市政深红背板上的鎏金立体字
  // 注意 addBox 的 y 为底面：背板占 PLINTH+20.34 → PLINTH+22.94（板高 2.6，中心 PLINTH+21.64），
  // 字面以板中心对齐（字高 2.0，上下边距各 0.30 m），位于板前 5 cm（板前 15.37 / 字面 15.42）。
  const signZ = 15.12;
  const signBoardH = 2.6;
  const signBoardBottom = PLINTH + 20.34;
  const signBoardCenterY = signBoardBottom + signBoardH / 2; // PLINTH + 21.64
  const signTextH = 2.0;
  addBox(group, signBoard, 27.2, signBoardH, 0.5, 0, signBoardBottom, signZ);
  addBox(group, bronzeTrim, 27.5, 0.08, 0.62, 0, signBoardBottom + signBoardH, signZ);
  // 主标识两端深铜收口（与顶部铜压条相接，完整包边）
  for (const edge of [-1, 1]) {
    addBox(group, bronzeTrim, 0.26, 2.68, 0.58, edge * 13.63, signBoardBottom - 0.08, signZ);
  }
  // 标识板底部暖色灯槽（贴板前 2 cm，位于字面下沿之下 7 cm，两者不相交）
  addGlowBox(grazingLight, 22.8, 0.05, 0.05, 0, signBoardBottom + 0.18, signZ + 0.27);
  addTextPlane(group, '鱼台市民中心', 17.5, signTextH, 0, signBoardCenterY, signZ + 0.3, 0, {
    background: 'transparent',
    color: '#f2d489',
    padding: 8,
    letterSpacing: 18,
    fontFamily: FONT_STACK,
    fontWeight: 800,
    fallbackColor: 0xd8b870,
    textureWidth: 1024,
    textureHeight: 117,
    emissive: 0xf5d69a,
    emissiveIntensity: 0.55,
  });

  // 两翼标识牌：“博物馆” / “图书馆”（市政深红底带上的鎏金大字，9.66 × 1.32 m → 字高 ≈1.21 m，深铜包框强化对比）
  const wingSigns: Array<[number, string]> = [
    [-wingX, '博物馆'],
    [wingX, '图书馆'],
  ];
  for (const [wx, text] of wingSigns) {
    addTextPlane(group, text, 9.66, 1.32, wx, PLINTH + 12.66, 11.36, 0, {
      background: 'transparent',
      color: '#f2d489',
      padding: 4,
      letterSpacing: 18,
      fontFamily: FONT_STACK,
      fontWeight: 800,
      fallbackColor: 0xd8b870,
      textureWidth: 2048,
      textureHeight: 280,
      emissive: 0xf5d69a,
      emissiveIntensity: 0.6,
    });
    // 标识带深铜包框（上下收边 + 两端立框，前凸 6 cm 形成清晰描边与投影）
    addBox(group, bronzeTrim, 16.0, 0.09, 0.4, wx, PLINTH + 13.37, 11.22);
    addBox(group, bronzeTrim, 16.0, 0.09, 0.4, wx, PLINTH + 11.86, 11.22);
    for (const edge of [-1, 1]) {
      addBox(group, bronzeTrim, 0.2, 1.42, 0.4, wx + edge * 7.9, PLINTH + 11.95, 11.22);
    }
    // 标识带下沿暖色灯槽（前嵌于铜包框下沿，增强暗带与字面对比）
    addGlowBox(grazingLight, 15.0, 0.04, 0.05, wx, PLINTH + 11.89, 11.44);
  }
  // 入口雨棚檐口标识：市政深红背板（12.0 × 1.6 m，包覆雨棚前缘并高出雨棚面 0.73 m）
  // + 上下铜压条 + 鎏金大字 10.2 × 1.25 m（字高 ≈1.08 m，Shot 12 机位约 16 px，清晰可读）
  // + 板底暖色灯槽（随全局时段渐变，黄昏点亮），字面贴板前 5 cm。
  const fasciaSignW = 12.0;
  const fasciaSignH = 1.6;
  const fasciaSignBottom = PLINTH + 5.13; // 6.75 → 顶 8.35
  const fasciaSignZ = 21.72; // 板体 z 21.49..21.95，吃住雨棚前沿 21.6，板前 21.95
  addBox(group, signBoard, fasciaSignW, fasciaSignH, 0.46, 0, fasciaSignBottom, fasciaSignZ);
  addBox(group, bronzeTrim, fasciaSignW + 0.3, 0.07, 0.5, 0, fasciaSignBottom - 0.07, fasciaSignZ);
  addBox(group, bronzeTrim, fasciaSignW + 0.3, 0.07, 0.5, 0, fasciaSignBottom + fasciaSignH, fasciaSignZ);
  // 雨棚标识深铜包边：两端立框 + 顶部滴水挑檐
  for (const edge of [-1, 1]) {
    addBox(group, bronzeTrim, 0.18, fasciaSignH, 0.54, edge * 6.06, fasciaSignBottom, fasciaSignZ);
  }
  addBox(group, bronzeTrim, 12.5, 0.08, 0.66, 0, fasciaSignBottom + fasciaSignH + 0.07, fasciaSignZ + 0.02);
  addGlowBox(grazingLight, 10.6, 0.045, 0.06, 0, fasciaSignBottom - 0.115, fasciaSignZ + 0.28);
  addTextPlane(group, '鱼台市民中心', 10.2, 1.25, 0, fasciaSignBottom + fasciaSignH / 2, fasciaSignZ + 0.28, 0, {
    background: 'transparent',
    color: '#f2d489',
    padding: 10,
    letterSpacing: 26,
    fontFamily: FONT_STACK,
    fontWeight: 800,
    fallbackColor: 0xd8b870,
    textureWidth: 2048,
    textureHeight: 256,
    emissive: 0xf5d69a,
    emissiveIntensity: 0.6,
  });

  /* ---------------- 前广场文化雕塑（孝贤之光） ---------------- */
  const sculptureBronze = palette.standard('civic-sculpture-bronze', { color: 0x6c573a, roughness: 0.42, metalness: 0.62 });
  const sculptureGold = palette.standard('civic-sculpture-gold', { color: 0xb08a4e, roughness: 0.34, metalness: 0.7 });
  {
    const cx = 0;
    const cz = 39.4;
    // 圆形石基坛：两级矮台阶（外圈深灰花岗岩 r=4.5、内圈暖洞石 r=4.1），坐于中轴铺装（顶 0.155）上，增添前广场礼序感
    for (const [radius, mat, thick, seg] of [
      [4.5, stoneGrey, 0.02, 56],
      [4.1, travertinePlain, 0.035, 56],
    ] as const) {
      const dais = addCylinder(group, mat, radius, radius, thick, cx, BASE + 0.035, cz, seg);
      dais.castShadow = false;
      dais.receiveShadow = true;
      dais.userData.preserveShadows = true;
    }
    // 基坛外圈铜质嵌环（r 5.04–5.26，平嵌于中轴铺装上：与铜条收边呼应，构图更精致；r < 5.26 远离访客环线）
    const daisRing = new THREE.Mesh(new THREE.RingGeometry(5.04, 5.26, 72), bronzeTrim);
    daisRing.rotation.x = -Math.PI / 2;
    daisRing.position.set(cx, BASE + 0.042, cz);
    daisRing.castShadow = false;
    daisRing.receiveShadow = true;
    daisRing.userData.preserveShadows = true;
    group.add(daisRing);
    addCylinder(group, stoneGrey, 3.3, 3.52, 0.24, cx, BASE, cz, 40);
    addCylinder(group, travertinePlain, 2.32, 2.46, 0.58, cx, BASE + 0.24, cz, 32);
    addCylinder(group, bronzeTrim, 2.38, 2.38, 0.1, cx, BASE + 0.68, cz, 32);
    addCylinder(group, metalDark, 2.1, 2.22, 0.08, cx, BASE + 0.82, cz, 32);
    // 铭牌与题字（放大：背板 2.2×0.52 m，字面 1.94×0.42 m，前移贴板前 2 cm，Shot 12 ~25 px 宽可读）
    addBox(group, signBoard, 2.2, 0.52, 0.06, cx, BASE + 0.29, cz + 2.46);
    // 铭牌深铜细框（四边收口，提升近景精致度）
    addBox(group, bronzeTrim, 2.34, 0.045, 0.09, cx, BASE + 0.81, cz + 2.48);
    addBox(group, bronzeTrim, 2.34, 0.045, 0.09, cx, BASE + 0.245, cz + 2.48);
    for (const edge of [-1, 1]) {
      addBox(group, bronzeTrim, 0.05, 0.52, 0.09, cx + edge * 1.145, BASE + 0.29, cz + 2.48);
    }
    addTextPlane(group, '孝贤之光', 1.94, 0.42, cx, BASE + 0.55, cz + 2.51, 0, {
      background: 'transparent',
      color: '#e8c98c',
      padding: 4,
      letterSpacing: 10,
      fontFamily: FONT_STACK,
      fontWeight: 700,
      fallbackColor: PALETTE.gold,
      textureWidth: 1024,
      textureHeight: 220,
      emissive: 0xf5d28a,
      emissiveIntensity: 0.5,
    });
    // 交错铜环 + 中央金色光柱（抽象莲华 / 孝贤文化）
    const addTorus = (radius: number, tube: number, y: number, rx: number, ry: number, rz: number, mat: THREE.Material): void => {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(radius, tube, 10, 40), mat);
      ring.position.set(cx, y, cz);
      ring.rotation.set(rx, ry, rz);
      ring.castShadow = true;
      ring.receiveShadow = true;
      group.add(ring);
    };
    addTorus(1.55, 0.16, 2.62, 0.16, 0.5, 0.08, sculptureBronze);
    addTorus(1.18, 0.14, 3.5, 0.42, 1.45, 0.24, sculptureBronze);
    addTorus(0.84, 0.11, 4.32, -0.28, 0.95, 0.44, sculptureGold);
    addCylinder(group, sculptureGold, 0.06, 0.24, 4.4, cx, BASE + 0.9, cz, 8);
    const bud = new THREE.Mesh(new THREE.SphereGeometry(0.3, 14, 10), sculptureGold);
    bud.position.set(cx, 5.46, cz);
    bud.castShadow = true;
    bud.receiveShadow = true;
    group.add(bud);
    // 基座四周暖色上射灯
    for (const [ux, uz] of [
      [-1.5, 0],
      [1.5, 0],
      [0, -1.5],
      [0, 1.5],
    ] as const) {
      addGlowBox(grazingLight, 0.26, 0.07, 0.26, cx + ux, BASE + 0.86, cz + uz);
    }
    // 碰撞覆盖到石基坛外缘（r=4.5 → 半宽 4.6）；距访客环线（|x|≥9.2）尚有 4.6 m
    colliders.push(...rectColliders(cx, cz, 9.2, 9.2));
  }

  // 中轴铺装礼序镶块：基坛北侧（台阶与基坛之间，z=32.7）铜质菱形 + 金色小菱形镶心，位于访客环线（z≥36）之外
  {
    const inlayZ = 32.7;
    addBox(group, bronzeTrim, 1.6, 0.028, 1.6, 0, BASE + 0.035, inlayZ, Math.PI / 4);
    addBox(group, sculptureGold, 0.78, 0.02, 0.78, 0, BASE + 0.063, inlayZ, Math.PI / 4);
  }

  // 雕塑两侧石凳（面向雕塑、坐于中轴铺装上；距访客环线最近边 ≥ 3.7 m，零碰撞）
  for (const bx of [-5.05, 5.05]) {
    const benchZ = 39.4;
    for (const sz of [-0.82, 0.82]) {
      addBox(group, stoneGrey, 0.5, 0.34, 0.22, bx, BASE + 0.035, benchZ + sz);
    }
    addBox(group, stoneLight, 0.64, 0.11, 2.4, bx, BASE + 0.375, benchZ);
    colliders.push(...rectColliders(bx, benchZ, 0.74, 2.5));
  }

  /* ---------------- 前广场对称花坛（暖石花池 + 乔木 + 庭院灯） ---------------- */
  // 花坛内收并收窄至 10.4 m：左右外缘均在 Shot 12 画框内（左右各留 ~22 px 边距），不再被画框角裁切
  const planters: Array<[number, number, number, number]> = [
    [-32, 37.5, 10.4, 6.6],
    [32, 37.5, 10.4, 6.6],
  ];
  for (const [px, pz, pw, pd] of planters) {
    constructPlanter(px, pz, pw, pd);
    colliders.push(...rectColliders(px, pz, pw + 0.2, pd + 0.2));
  }

  function constructPlanter(px: number, pz: number, pw: number, pd: number): void {
    const planter = new THREE.Group();
    planter.position.set(px, BASE, pz);
    group.add(planter);
    addBox(planter, travertinePlain, pw, 0.56, pd, 0, 0, 0);
    addBox(planter, metalDark, pw + 0.08, 0.1, pd + 0.08, 0, 0, 0);
    // 分层花岗岩压顶：中部深灰花岗岩腰带 + 下部花岗岩挑檐 + 上部暖石压顶 + 四角花岗岩角墩
    addBox(planter, stoneGrey, pw + 0.1, 0.14, pd + 0.1, 0, 0.3, 0);
    addBox(planter, stoneMid, pw + 0.34, 0.09, pd + 0.34, 0, 0.56, 0);
    addBox(planter, stoneLight, pw + 0.14, 0.1, pd + 0.14, 0, 0.65, 0);
    for (const cx of [-pw / 2 + 0.06, pw / 2 - 0.06]) {
      for (const cz of [-pd / 2 + 0.06, pd / 2 - 0.06]) {
        addBox(planter, stoneGrey, 0.42, 0.56, 0.42, cx, 0, cz);
      }
    }
    // 压顶铜质镶边（嵌于上部压顶侧面，距顶 1.5 cm）
    addBox(planter, bronzeTrim, pw + 0.18, 0.045, 0.09, 0, 0.69, pd / 2 + 0.07);
    addBox(planter, bronzeTrim, pw + 0.18, 0.045, 0.09, 0, 0.69, -pd / 2 - 0.07);
    addBox(planter, bronzeTrim, 0.09, 0.045, pd + 0.1, pw / 2 + 0.07, 0.69, 0);
    addBox(planter, bronzeTrim, 0.09, 0.045, pd + 0.1, -pw / 2 - 0.07, 0.69, 0);
    addBox(planter, soil, pw - 0.9, 0.1, pd - 0.9, 0, 0.66, 0);
    // 绿篱围合（双层修剪：主篱 + 收窄 18 cm 的上层修剪篱带，形成清晰修剪台阶）
    addBox(planter, hedge, pw - 1.2, 0.55, 0.6, 0, 0.74, pd / 2 - 0.65);
    addBox(planter, hedge, pw - 1.2, 0.55, 0.6, 0, 0.74, -pd / 2 + 0.65);
    addBox(planter, hedge, 0.6, 0.55, pd - 2.0, pw / 2 - 0.65, 0.74, 0);
    addBox(planter, hedge, 0.6, 0.55, pd - 2.0, -pw / 2 + 0.65, 0.74, 0);
    addBox(planter, hedge, pw - 1.2, 0.2, 0.42, 0, 1.29, pd / 2 - 0.65);
    addBox(planter, hedge, pw - 1.2, 0.2, 0.42, 0, 1.29, -pd / 2 + 0.65);
    addBox(planter, hedge, 0.42, 0.2, pd - 1.72, pw / 2 - 0.65, 1.29, 0);
    addBox(planter, hedge, 0.42, 0.2, pd - 1.72, -pw / 2 + 0.65, 1.29, 0);
    // 三株乔木（写实叶片簇卡片树冠；株位随花坛宽度自适应，树冠收在花坛外缘之内）
    const treeSpots: Array<[number, number]> = [
      [-pw * 0.285, 0.15],
      [0.05, -0.35],
      [pw * 0.285, 0.2],
    ];
    for (const [tx, tz] of treeSpots) {
      addCylinder(planter, trunk, 0.15, 0.24, 3.0, tx, 0.72, tz, 8);
      const seedBase = Math.round((px + 50) * 5 + (pz + 20) * 3 + tx * 11 + tz * 7);
      addFoliageCluster(planter, foliageCard, tx, 4.15, tz, { radius: 1.65, cards: 3, seed: seedBase });
      addFoliageCluster(planter, foliageCard, tx - 0.72, 3.45, tz + 0.4, { radius: 1.02, cards: 2, seed: seedBase + 13 });
      addFoliageCluster(planter, foliageCard, tx + 0.72, 3.6, tz - 0.35, { radius: 1.06, cards: 2, seed: seedBase + 29 });
      addFoliageCluster(planter, foliageCard, tx, 4.72, tz, { radius: 1.18, cards: 2, seed: seedBase + 47 });
    }
    // 花坛内修剪黄杨灌木球（居中偏后，填补三株乔木之间）
    for (const [sx, sz] of [
      [-1.55, -0.55],
      [1.55, -0.55],
    ] as const) {
      addFoliageCluster(planter, foliageCard, sx, 1.22, sz, { radius: 0.58, cards: 2, seed: Math.round(px * 3 + sx * 17 + 60) });
    }
    // 花带：红黄混植叶片簇（前/后两排 + 中部点缀，按花坛宽度重排，保持密植层次）
    for (let i = 0; i < 7; i += 1) {
      addFoliageCluster(planter, flowerCard, -3.3 + i * 1.1, 0.95 + (i % 3) * 0.02, pd / 2 - 1.38, {
        radius: 0.3,
        cards: 2,
        seed: 700 + Math.round(px) + i * 5,
      });
    }
    for (let i = 0; i < 6; i += 1) {
      addFoliageCluster(planter, flowerCard, -3.1 + i * 1.24, 0.94 + (i % 3) * 0.02, -pd / 2 + 1.38, {
        radius: 0.29,
        cards: 2,
        seed: 760 + Math.round(px) + i * 5,
      });
    }
    for (const [fx, fz] of [
      [-2.1, 0.85],
      [0, 0.85],
      [2.1, 0.85],
    ] as const) {
      addFoliageCluster(planter, flowerCard, fx, 0.97, fz, {
        radius: 0.25,
        cards: 2,
        seed: 800 + Math.round(px) + Math.round(fx * 7),
      });
    }
    // 层叠灌木丛：后缘连续灌木 + 端部灌木 + 树脚灌木 + 交错花带（共享叶片/花带材质）
    for (let i = 0; i < 6; i += 1) {
      addFoliageCluster(planter, foliageCard, -3.5 + i * 1.4, 1.1 + (i % 2) * 0.07, -1.5, {
        radius: 0.5 + (i % 3) * 0.05,
        cards: 2,
        seed: 820 + Math.round(px) + i * 7,
      });
    }
    for (const [sx, sz] of [
      [-3.75, 1.5],
      [3.75, 1.5],
    ] as const) {
      addFoliageCluster(planter, foliageCard, sx, 1.14, sz, {
        radius: 0.58,
        cards: 2,
        seed: 870 + Math.round(px) + Math.round(sx * 13 + sz * 7),
      });
    }
    // 常绿修剪松柏塔（层叠八角绿篱锥，呼应实景广场的常绿松柏与修剪绿篱）
    for (const sx of [-3.85, 3.85]) {
      addCylinder(planter, hedge, 0.42, 0.54, 0.52, sx, 0.78, -0.15, 8);
      addCylinder(planter, hedge, 0.33, 0.42, 0.46, sx, 1.27, -0.15, 8);
      addCylinder(planter, hedge, 0.23, 0.33, 0.42, sx, 1.7, -0.15, 8);
      addCylinder(planter, hedge, 0.05, 0.24, 0.4, sx, 2.09, -0.15, 8);
    }
    for (const [tx, tz] of treeSpots) {
      addFoliageCluster(planter, foliageCard, tx + 0.15, 0.98, tz + 0.95, {
        radius: 0.46,
        cards: 2,
        seed: 900 + Math.round(px) + Math.round(tx * 9 + tz * 5),
      });
    }
    for (let i = 0; i < 4; i += 1) {
      addFoliageCluster(planter, flowerCard, -2.6 + i * 1.73, 0.96, i % 2 === 0 ? 1.68 : -1.68, {
        radius: 0.25,
        cards: 2,
        seed: 940 + Math.round(px) + i * 6,
      });
    }
    // 花坛前缘庭院小灯
    for (const sx of [-pw / 2 + 1.55, pw / 2 - 1.55]) {
      addCylinder(planter, metalDark, 0.09, 0.1, 0.42, sx, 0.68, pd / 2 - 0.45, 8);
      const glow = addCylinder(planter, bollardGlow, 0.075, 0.075, 0.12, sx, 1.1, pd / 2 - 0.45, 8);
      glow.castShadow = false;
      glow.receiveShadow = false;
      glow.userData.preserveShadows = true;
    }
  }

  // 两侧点植乔木（树池 + 铜压边 + 树池灯）
  for (const [tx, tz] of [
    [-50, 31],
    [-50, 42],
    [50, 31],
    [50, 42],
  ] as const) {
    const tree = new THREE.Group();
    tree.position.set(tx, BASE, tz);
    group.add(tree);
    addBox(tree, travertinePlain, 3.1, 0.36, 3.1, 0, 0, 0);
    addBox(tree, bronzeTrim, 3.3, 0.09, 3.3, 0, 0.32, 0);
    addBox(tree, soil, 2.5, 0.1, 2.5, 0, 0.42, 0);
    addCylinder(tree, trunk, 0.17, 0.27, 2.95, 0, 0.44, 0, 8);
    const seedBase = Math.round(tx * 7 + tz * 3 + 90);
    addFoliageCluster(tree, foliageCard, 0, 4.35, 0, { radius: 1.85, cards: 3, seed: seedBase });
    addFoliageCluster(tree, foliageCard, -0.8, 3.6, 0.4, { radius: 1.16, cards: 2, seed: seedBase + 17 });
    addFoliageCluster(tree, foliageCard, 0.85, 3.75, -0.35, { radius: 1.22, cards: 2, seed: seedBase + 31 });
    const uplight = addBox(tree, grazingLight, 0.16, 0.05, 0.16, 0.95, 0.45, 0.95);
    uplight.castShadow = false;
    uplight.receiveShadow = false;
    uplight.userData.preserveShadows = true;
  }

  /* ---------------- 上层平台礼仪展陈（文化展旗 stanchions + 雕塑感花岗岩花瓮） ---------------- */
  // 沿上层平台前缘（z≈25.3–25.4，紧邻台阶顶沿）左右对称布置：中轴净宽 >10 m，
  // 展旗/花瓮彼此净距均 >3 m，为台阶与平台漫步人流留出连续无障碍走廊。
  const bannerGreyItems: InstancedBoxItem[] = [];
  const bannerStoneItems: InstancedBoxItem[] = [];
  const bannerGoldItems: InstancedBoxItem[] = [];
  const bannerBronzeItems: InstancedBoxItem[] = [];
  const bannerPanelItems: InstancedBoxItem[] = [];
  for (const bx of [-9.4, 9.4, -15.2, 15.2]) {
    const bz = 25.3;
    // 阶梯花岗岩基座 + 铜质束环 + 深铜立杆
    bannerGreyItems.push({ w: 0.64, h: 0.14, d: 0.64, x: bx, y: PLINTH + 0.07, z: bz });
    bannerStoneItems.push({ w: 0.46, h: 0.12, d: 0.46, x: bx, y: PLINTH + 0.2, z: bz });
    addCylinder(group, bronzeTrim, 0.075, 0.1, 0.14, bx, PLINTH + 0.26, bz, 12);
    addCylinder(group, bronzeTrim, 0.036, 0.048, 2.68, bx, PLINTH + 0.38, bz, 8);
    // 高对比市政深红展旗面板（复用市政红 signBoard 材质）+ 深铜包框与上下横臂
    bannerPanelItems.push({ w: 1.16, h: 2.1, d: 0.08, x: bx, y: 3.37, z: bz + 0.085 });
    bannerBronzeItems.push({ w: 0.1, h: 2.1, d: 0.13, x: bx - 0.63, y: 3.37, z: bz + 0.08 });
    bannerBronzeItems.push({ w: 0.1, h: 2.1, d: 0.13, x: bx + 0.63, y: 3.37, z: bz + 0.08 });
    bannerBronzeItems.push({ w: 1.36, h: 0.1, d: 0.13, x: bx, y: 4.47, z: bz + 0.08 });
    bannerBronzeItems.push({ w: 1.36, h: 0.1, d: 0.13, x: bx, y: 2.27, z: bz + 0.08 });
    bannerBronzeItems.push({ w: 1.5, h: 0.06, d: 0.1, x: bx, y: 4.55, z: bz + 0.07 });
    bannerBronzeItems.push({ w: 0.82, h: 0.07, d: 0.1, x: bx, y: 2.185, z: bz + 0.07 });
    // 正向鎏金几何徽标（“阙/亭”意象：菱形冠 + 阶檐 + 双立柱 + 菱形心 + 基座 + 三条饰线；红底金字、全几何、不镜像）
    bannerGoldItems.push({ w: 0.26, h: 0.26, d: 0.044, x: bx, y: 3.94, z: bz + 0.12, rz: Math.PI / 4 });
    bannerGoldItems.push({ w: 0.5, h: 0.07, d: 0.044, x: bx, y: 3.69, z: bz + 0.12 });
    bannerBronzeItems.push({ w: 0.74, h: 0.085, d: 0.044, x: bx, y: 3.6125, z: bz + 0.12 });
    bannerGoldItems.push({ w: 0.1, h: 0.59, d: 0.044, x: bx - 0.19, y: 3.275, z: bz + 0.12 });
    bannerGoldItems.push({ w: 0.1, h: 0.59, d: 0.044, x: bx + 0.19, y: 3.275, z: bz + 0.12 });
    bannerBronzeItems.push({ w: 0.16, h: 0.16, d: 0.044, x: bx, y: 3.275, z: bz + 0.12, rz: Math.PI / 4 });
    bannerBronzeItems.push({ w: 0.72, h: 0.085, d: 0.044, x: bx, y: 2.9375, z: bz + 0.12 });
    bannerGoldItems.push({ w: 0.56, h: 0.045, d: 0.044, x: bx, y: 2.7425, z: bz + 0.12 });
    bannerGoldItems.push({ w: 0.4, h: 0.045, d: 0.044, x: bx, y: 2.6125, z: bz + 0.12 });
    bannerBronzeItems.push({ w: 0.3, h: 0.04, d: 0.044, x: bx, y: 2.48, z: bz + 0.12 });
    // 杆顶铜箍 + 鎏金菱形冠饰
    addCylinder(group, bronzeTrim, 0.018, 0.05, 0.14, bx, 4.68, bz, 8);
    bannerGoldItems.push({ w: 0.2, h: 0.2, d: 0.14, x: bx, y: 4.94, z: bz, rz: Math.PI / 4 });
  }
  addInstancedBoxes(group, stoneGrey, bannerGreyItems);
  addInstancedBoxes(group, stoneLight, bannerStoneItems);
  addInstancedBoxes(group, sculptureGold, bannerGoldItems);
  addInstancedBoxes(group, bronzeTrim, bannerBronzeItems);
  addInstancedBoxes(group, signBoard, bannerPanelItems);

  // 雕塑感花岗岩/铜饰花瓮（阶梯基座 + 高足花钵 + 层叠花叶），与展旗等距呼应
  for (const ux of [-19.6, -5.6, 5.6, 19.6]) {
    const uz = 25.38;
    // 阶梯花岗岩基座（深灰底 + 暖石二级 + 铜束环 + 束腰柱）
    addBox(group, stoneGrey, 0.86, 0.16, 0.86, ux, PLINTH, uz);
    addBox(group, stoneLight, 0.66, 0.12, 0.66, ux, PLINTH + 0.16, uz);
    addCylinder(group, bronzeTrim, 0.3, 0.34, 0.09, ux, PLINTH + 0.28, uz, 12);
    addCylinder(group, stoneLight, 0.24, 0.3, 0.34, ux, PLINTH + 0.37, uz, 12);
    addCylinder(group, stoneGrey, 0.36, 0.29, 0.09, ux, PLINTH + 0.71, uz, 12);
    addCylinder(group, bronzeTrim, 0.375, 0.375, 0.045, ux, PLINTH + 0.8, uz, 12);
    // 高足花钵（铜足 + 花岗岩鼓腹 + 外翻铜口沿 + 种植土丘）
    addCylinder(group, bronzeTrim, 0.18, 0.27, 0.11, ux, PLINTH + 0.845, uz, 12);
    addCylinder(group, stoneGrey, 0.29, 0.2, 0.2, ux, PLINTH + 0.955, uz, 12);
    addCylinder(group, stoneLight, 0.44, 0.3, 0.26, ux, PLINTH + 1.155, uz, 12);
    addCylinder(group, bronzeTrim, 0.47, 0.45, 0.055, ux, PLINTH + 1.415, uz, 12);
    addCylinder(group, soil, 0.38, 0.43, 0.16, ux, PLINTH + 1.36, uz, 12);
    // 层叠花叶：3 团常绿灌木 + 7 团红黄花簇（含前缘垂沿花簇）
    addFoliageCluster(group, foliageCard, ux, 3.42, uz, { radius: 0.52, cards: 2, seed: 1010 + Math.round(ux * 5) });
    addFoliageCluster(group, foliageCard, ux - 0.3, 3.34, uz + 0.05, { radius: 0.4, cards: 2, seed: 1020 + Math.round(ux * 5) });
    addFoliageCluster(group, foliageCard, ux + 0.3, 3.36, uz - 0.03, { radius: 0.42, cards: 2, seed: 1030 + Math.round(ux * 5) });
    for (const [fx, fy, fz, fr, fs] of [
      [-0.3, 3.22, 0.22, 0.24, 1],
      [0.28, 3.24, 0.2, 0.26, 2],
      [0, 3.52, 0.12, 0.3, 3],
      [-0.16, 3.36, -0.22, 0.24, 4],
      [0.18, 3.32, -0.2, 0.23, 5],
      [-0.18, 3.04, 0.4, 0.2, 6],
      [0.2, 3.02, 0.38, 0.2, 7],
    ] as const) {
      addFoliageCluster(group, flowerCard, ux + fx, fy, uz + fz, {
        radius: fr,
        cards: 2,
        seed: 1050 + fs * 7 + Math.round(ux * 5),
      });
    }
  }

  // 礼仪旗杆（实景校准：浅银灰旗杆 + 深红国旗 + 金色星徽，位于上层平台两翼 z≈25.3，对称列阵）
  const flagRedItems: InstancedBoxItem[] = [];
  const flagGoldItems: InstancedBoxItem[] = [];
  for (const fx of [-31.0, -24.0, 24.0, 31.0]) {
    const fz = 25.2;
    const dir = Math.sign(fx);
    const base = addCylinder(group, stoneGrey, 0.32, 0.38, 0.16, fx, PLINTH, fz, 8);
    base.rotation.y = -Math.PI / 8;
    const step = addCylinder(group, stoneLight, 0.24, 0.28, 0.12, fx, PLINTH + 0.16, fz, 8);
    step.rotation.y = -Math.PI / 8;
    addCylinder(group, bronzeTrim, 0.09, 0.12, 0.12, fx, PLINTH + 0.28, fz, 12);
    addCylinder(group, mullionAlum, 0.03, 0.05, 5.95, fx, PLINTH + 0.38, fz, 8);
    addCylinder(group, bronzeTrim, 0.015, 0.055, 0.16, fx, 7.95, fz, 8);
    // 旗面（向两侧外展）+ 上角金色星徽（全正向几何，无文字）
    flagRedItems.push({ w: 1.42, h: 0.92, d: 0.05, x: fx + dir * 0.74, y: 7.42, z: fz });
    flagGoldItems.push({ w: 0.17, h: 0.17, d: 0.07, x: fx + dir * 0.27, y: 7.64, z: fz, rz: Math.PI / 4 });
  }
  addInstancedBoxes(group, flagRed, flagRedItems);
  addInstancedBoxes(group, sculptureGold, flagGoldItems);

  // 现代广场灯（深铜横臂式）
  for (const [lx, lz] of [
    [-15, 34],
    [15, 34],
    [-47, 44],
    [47, 44],
  ] as const) {
    const lamp = new THREE.Group();
    lamp.position.set(lx, BASE, lz);
    group.add(lamp);
    addCylinder(lamp, stoneGrey, 0.3, 0.36, 0.26, 0, 0, 0, 12);
    addCylinder(lamp, bronzeTrim, 0.2, 0.24, 0.16, 0, 0.26, 0, 12);
    addCylinder(lamp, lampMetal, 0.075, 0.115, 5.9, 0, 0.42, 0, 10);
    addBox(lamp, lampMetal, 2.0, 0.1, 0.2, 0, 6.28, 0);
    addBox(lamp, lampMetal, 1.1, 0.07, 0.24, 0, 6.38, 0);
    const head = addBox(lamp, lampGlow, 1.72, 0.055, 0.15, 0, 6.23, 0);
    head.castShadow = false;
    head.receiveShadow = false;
    head.userData.preserveShadows = true;
    const subHead = addBox(lamp, lampGlow, 1.2, 0.05, 0.14, 0, 5.78, 0);
    subHead.castShadow = false;
    subHead.receiveShadow = false;
    subHead.userData.preserveShadows = true;
  }

  // 广场庭院灯柱（矮铜灯，暖光灯环：黄昏 / 黄金时刻点亮）
  const bollardPositions: Array<[number, number]> = [];
  for (let i = 0; i < 5; i += 1) {
    const bz = 32.6 + i * 3.1;
    bollardPositions.push([-6.9, bz], [6.9, bz]);
  }
  bollardPositions.push([-44.5, 32.6], [44.5, 32.6], [-29.5, 33.4], [29.5, 33.4], [-44.5, 43.2], [44.5, 43.2]);
  for (const [bx, bz] of bollardPositions) {
    addCylinder(group, metalDark, 0.17, 0.2, 0.08, bx, BASE, bz, 12);
    addCylinder(group, metalDark, 0.105, 0.125, 0.62, bx, BASE + 0.08, bz, 10);
    const glow = addCylinder(group, bollardGlow, 0.098, 0.098, 0.2, bx, BASE + 0.66, bz, 10);
    glow.castShadow = false;
    glow.receiveShadow = false;
    glow.userData.preserveShadows = true;
    addCylinder(group, metalDark, 0.16, 0.12, 0.07, bx, BASE + 0.86, bz, 12);
  }

  // 台基前缘雕石防撞柱（实景校准：深灰绿花岗岩方阵 + 浅花岗岩斜切帽 + 铜饰线；6 根等距列阵）
  // 八角阶梯基座 + 铜束线 + 凹入深色束带 + 凹槽八角柱身 + 铜顶箍 + 斜切柱帽
  for (const [bx, bz] of [
    [-23.4, 33.2],
    [23.4, 33.2],
    [-32.0, 33.2],
    [32.0, 33.2],
    [-40.6, 33.2],
    [40.6, 33.2],
  ] as const) {
    const base = addCylinder(group, stoneBollard, 0.46, 0.52, 0.16, bx, BASE, bz, 8);
    base.rotation.y = -Math.PI / 8;
    const step = addCylinder(group, stoneGrey, 0.38, 0.42, 0.14, bx, BASE + 0.16, bz, 8);
    step.rotation.y = -Math.PI / 8;
    addCylinder(group, bronzeTrim, 0.375, 0.385, 0.045, bx, BASE + 0.3, bz, 12);
    addCylinder(group, mullion, 0.24, 0.26, 0.1, bx, BASE + 0.34, bz, 12);
    const shaft = addCylinder(group, stoneBollard, 0.29, 0.325, 0.46, bx, BASE + 0.44, bz, 8);
    shaft.rotation.y = -Math.PI / 8;
    for (const fx of [-0.1, 0, 0.1]) {
      addBox(group, stoneGrey, 0.05, 0.32, 0.05, bx + fx, BASE + 0.51, bz + 0.285);
    }
    addCylinder(group, bronzeTrim, 0.265, 0.285, 0.05, bx, BASE + 0.9, bz, 12);
    const cap = addCylinder(group, stoneGrey, 0.17, 0.31, 0.18, bx, BASE + 0.95, bz, 8);
    cap.rotation.y = -Math.PI / 8;
    addCylinder(group, bronzeTrim, 0.11, 0.14, 0.035, bx, BASE + 1.13, bz, 12);
  }

  // 台基前缘绿化带（台阶两侧：暖石花池 + 绿篱 + 层叠灌木 + 花带）
  for (const side of [-1, 1]) {
    const gx = side * 36.5;
    addBox(group, travertinePlain, 20.4, 0.58, 2.8, gx, BASE, 29.4);
    addBox(group, stoneGrey, 20.5, 0.14, 2.9, gx, BASE + 0.28, 29.4);
    addBox(group, stoneLight, 20.6, 0.12, 3.0, gx, BASE + 0.58, 29.4);
    addBox(group, soil, 19.2, 0.1, 2.0, gx, BASE + 0.7, 29.4);
    addBox(group, hedge, 18.6, 0.5, 1.75, gx, BASE + 0.78, 29.4);
    for (let i = 0; i < 5; i += 1) {
      const sx = side * (28.2 + i * 4.2);
      addFoliageCluster(group, foliageCard, sx, BASE + 1.52, 29.4, {
        radius: 0.86,
        cards: 2,
        seed: 500 + i * 3 + (side > 0 ? 40 : 0),
      });
    }
    // 绿篱顶缘花带：红黄混植叶片簇（原球体完全埋在绿篱盒体内不可见，现置于篱顶前缘）
    for (let i = 0; i < 8; i += 1) {
      addFoliageCluster(group, flowerCard, side * (27.6 + i * 2.5), BASE + 1.32, 29.4 + 0.58, {
        radius: 0.26,
        cards: 2,
        seed: 640 + i * 4 + (side > 0 ? 20 : 0),
      });
    }
    // 交错灌木与花带：加密绿篱上缘层次（共享叶片/花带材质）
    for (let i = 0; i < 4; i += 1) {
      addFoliageCluster(group, foliageCard, side * (30.3 + i * 4.2), BASE + 1.38, 29.4, {
        radius: 0.62,
        cards: 2,
        seed: 720 + i * 5 + (side > 0 ? 40 : 0),
      });
    }
    for (let i = 0; i < 4; i += 1) {
      addFoliageCluster(group, flowerCard, side * (30.3 + i * 4.2), BASE + 1.34, 29.98, {
        radius: 0.25,
        cards: 2,
        seed: 760 + i * 5 + (side > 0 ? 40 : 0),
      });
    }
  }

  /* ---------------- 碰撞线段 ---------------- */
  colliders.push(...rectColliders(0, -8, 34, 40));
  colliders.push(...rectColliders(-wingX, -6, 26, 34));
  colliders.push(...rectColliders(wingX, -6, 26, 34));
  colliders.push(...rectColliders(-link.x, -8, 6.6, 16));
  colliders.push(...rectColliders(link.x, -8, 6.6, 16));

  // 全部立面洗墙平面合并为一个 InstancedMesh（1 个 draw call 取代 3 个独立平面）
  flushCivicWashes();

  return finishLandmark(group, colliders, '鱼台市民中心·博物馆·图书馆', 'landmark-civic-center');
}
