import * as THREE from 'three';
import {
  MaterialPalette,
  PALETTE,
  addBox,
  addCylinder,
  addFoliageCluster,
  addTextPlane,
  createCanvasTexture,
  createFoliageCardMaterial,
  createGlazedRoofTileTexture,
  createWeatheredStoneTexture,
  finishLandmark,
  rectColliders,
  segment,
  type ColliderSegment,
  type LandmarkBuildOptions,
  type LandmarkBuildResult,
  type TextPlaneOptions,
} from './types';

/**
 * 广场内容容器沿 +X 的落位偏移（米）：将 116 m × 106 m 的广场整体移到湖陵二路东侧
 * （道路东侧人行道外缘在 z∈[-58, 58] 段最大约 x≈+5.3 m），西侧最近台阶顶点约 x≈+6.2 m。
 */
export const PLAZA_OFFSET_X = 60;

/* ------------------------------------------------------------------ */
/* 程序化贴图（全部显式写入 SRGBColorSpace，匹配渲染管线输出色彩空间）    */
/* ------------------------------------------------------------------ */

/** 显式标记漫反射 / 自发光贴图为 sRGB。 */
function markSrgbTexture<T extends THREE.Texture | null>(texture: T): T {
  if (texture) {
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.needsUpdate = true;
  }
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

function hexToRgba(hex: string, alpha: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

/**
 * 高细节青铜包浆贴图（闵子骞立像 / 铜构件）：
 * 深褐铜胎渐变 + 青绿铜锈晕染 + 雨蚀垂流 + 棱角磨亮古铜光 + 铸造砂眼。
 */
function createFinePatinaTexture(): THREE.CanvasTexture | null {
  const size = 512;
  const rand = mulberry32(8841);
  return markSrgbTexture(
    createCanvasTexture(size, size, (ctx) => {
      const base = ctx.createLinearGradient(0, 0, 0, size);
      base.addColorStop(0, '#7d6742');
      base.addColorStop(0.4, '#665334');
      base.addColorStop(0.75, '#51432a');
      base.addColorStop(1, '#3c3525');
      ctx.fillStyle = base;
      ctx.fillRect(0, 0, size, size);

      // 大块铜绿晕染（青绿 / 石绿 / 铜青）
      const verdigris = ['#4f8a74', '#5d9a83', '#3f7364', '#6ea892', '#44786a', '#7da58e'];
      for (let i = 0; i < 110; i += 1) {
        const bx = rand() * size;
        const by = rand() * size;
        const br = 14 + rand() * 64;
        const col = verdigris[Math.floor(rand() * verdigris.length)] ?? '#4f8a74';
        const g = ctx.createRadialGradient(bx, by, br * 0.08, bx, by, br);
        g.addColorStop(0, hexToRgba(col, 0.32 + rand() * 0.3));
        g.addColorStop(0.65, hexToRgba(col, 0.12));
        g.addColorStop(1, hexToRgba(col, 0));
        ctx.fillStyle = g;
        ctx.fillRect(bx - br, by - br, br * 2, br * 2);
      }

      // 雨蚀垂流：自上而下的铜绿细痕
      for (let i = 0; i < 46; i += 1) {
        const sx = rand() * size;
        const sy = rand() * size * 0.6;
        const sw = 2 + rand() * 7;
        const sh = size * (0.18 + rand() * 0.45);
        const g = ctx.createLinearGradient(0, sy, 0, sy + sh);
        g.addColorStop(0, hexToRgba('#2f5246', 0.24));
        g.addColorStop(0.55, hexToRgba('#3f7364', 0.12));
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(sx, sy, sw, sh);
      }

      // 磨亮的古铜高光（棱角受摩擦处）
      for (let i = 0; i < 60; i += 1) {
        const bx = rand() * size;
        const by = rand() * size;
        const bl = 6 + rand() * 26;
        const g = ctx.createRadialGradient(bx, by, 0, bx, by, bl);
        g.addColorStop(0, hexToRgba('#c9a969', 0.22 + rand() * 0.16));
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(bx - bl, by - bl, bl * 2, bl * 2);
      }

      // 铜锈斑点与细颗粒
      for (let i = 0; i < 1400; i += 1) {
        ctx.fillStyle = rand() > 0.55 ? 'rgba(196,224,196,0.08)' : 'rgba(24,30,22,0.12)';
        ctx.beginPath();
        ctx.arc(rand() * size, rand() * size, 0.8 + rand() * 2.2, 0, Math.PI * 2);
        ctx.fill();
      }

      // 铸造砂眼
      for (let i = 0; i < 90; i += 1) {
        const px = rand() * size;
        const py = rand() * size;
        const pr = 1.5 + rand() * 3.5;
        ctx.fillStyle = 'rgba(22,20,14,0.28)';
        ctx.beginPath();
        ctx.ellipse(px, py, pr, pr * 0.6, rand() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      }
    }),
  );
}

/**
 * 花岗岩浅浮雕贴图（雕像须弥座束腰）：
 * 回纹边饰 + 16 瓣莲花团花 + 两侧祥云卷草 + 中心阴刻“孝”字 + 四角乳钉。
 */
function createCarvedReliefTexture(): THREE.CanvasTexture | null {
  const width = 640;
  const height = 320;
  const rand = mulberry32(6133);
  return markSrgbTexture(
    createCanvasTexture(width, height, (ctx) => {
      // 花岗岩基面与矿物颗粒
      ctx.fillStyle = '#a9a08b';
      ctx.fillRect(0, 0, width, height);
      for (let i = 0; i < 2600; i += 1) {
        ctx.fillStyle = rand() > 0.5 ? 'rgba(255,250,236,0.07)' : 'rgba(52,46,36,0.08)';
        ctx.fillRect(rand() * width, rand() * height, 1 + rand() * 2.2, 1 + rand() * 2.2);
      }
      // 凹陷底面与外框线脚
      ctx.fillStyle = 'rgba(84,76,62,0.34)';
      ctx.fillRect(26, 26, width - 52, height - 52);
      ctx.strokeStyle = 'rgba(214,206,184,0.5)';
      ctx.lineWidth = 4;
      ctx.strokeRect(24, 24, width - 48, height - 48);
      ctx.strokeStyle = 'rgba(62,55,44,0.45)';
      ctx.lineWidth = 2;
      ctx.strokeRect(18, 18, width - 36, height - 36);

      // 回纹边饰
      const drawMeander = (x0: number, y0: number, total: number, unit: number, horizontal: boolean): void => {
        const drawPass = (dx: number, dy: number, stroke: string, lineWidth: number): void => {
          ctx.save();
          ctx.translate(x0 + dx, y0 + dy);
          if (!horizontal) ctx.rotate(Math.PI / 2);
          ctx.strokeStyle = stroke;
          ctx.lineWidth = lineWidth;
          const band = unit * 0.82;
          const count = Math.max(0, Math.floor(total / unit));
          ctx.beginPath();
          for (let i = 0; i < count; i += 1) {
            const ox = i * unit;
            ctx.moveTo(ox + unit * 0.08, 0);
            ctx.lineTo(ox + unit * 0.08, band);
            ctx.lineTo(ox + unit * 0.86, band);
            ctx.lineTo(ox + unit * 0.86, band * 0.28);
            ctx.lineTo(ox + unit * 0.32, band * 0.28);
            ctx.lineTo(ox + unit * 0.32, band * 0.62);
            ctx.lineTo(ox + unit * 0.62, band * 0.62);
          }
          ctx.stroke();
          ctx.restore();
        };
        drawPass(2.5, 3, 'rgba(54,47,36,0.55)', 3.4);
        drawPass(0, 0, 'rgba(222,214,192,0.6)', 3.4);
      };
      drawMeander(46, 34, width - 92, 34, true);
      drawMeander(46, height - 62, width - 92, 34, true);
      drawMeander(34, 70, height - 140, 34, false);
      drawMeander(width - 62, 70, height - 140, 34, false);

      // 中心莲瓣团花
      const cx = width / 2;
      const cy = height / 2;
      const carveCircle = (radius: number, lineWidth: number, stroke: string, ox: number, oy: number): void => {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = lineWidth;
        ctx.beginPath();
        ctx.arc(cx + ox, cy + oy, radius, 0, Math.PI * 2);
        ctx.stroke();
      };
      carveCircle(112, 9, 'rgba(52,45,34,0.55)', 2.5, 3);
      carveCircle(112, 9, 'rgba(220,212,190,0.62)', 0, 0);
      carveCircle(96, 4, 'rgba(52,45,34,0.45)', 1.5, 2);
      carveCircle(96, 4, 'rgba(210,202,178,0.5)', 0, 0);
      for (let i = 0; i < 16; i += 1) {
        const a = (i / 16) * Math.PI * 2;
        const px = cx + Math.cos(a) * 84;
        const py = cy + Math.sin(a) * 72;
        const petal = (ox: number, oy: number, stroke: string, lw: number): void => {
          ctx.save();
          ctx.translate(px + ox, py + oy);
          ctx.rotate(a);
          ctx.strokeStyle = stroke;
          ctx.lineWidth = lw;
          ctx.beginPath();
          ctx.ellipse(0, 0, 20, 8, 0, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        };
        petal(1.5, 2, 'rgba(50,44,33,0.5)', 3);
        petal(0, 0, 'rgba(218,210,186,0.55)', 3);
      }

      // 两侧祥云卷草
      const drawCloud = (ox: number, oy: number, dir: number): void => {
        const strokeCloud = (dx: number, dy: number, color: string, lw: number): void => {
          ctx.strokeStyle = color;
          ctx.lineWidth = lw;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.arc(ox + dir * 14 + dx, oy - 10 + dy, 16, Math.PI * 0.15, Math.PI * 1.55);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(ox + dir * 46 + dx, oy + 6 + dy, 22, Math.PI * 0.2, Math.PI * 1.6);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(ox + dir * 86 + dx, oy - 12 + dy, 14, Math.PI * 0.35, Math.PI * 1.7);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(ox + dir * 4 + dx, oy + 28 + dy);
          ctx.quadraticCurveTo(ox + dir * 54 + dx, oy + 44 + dy, ox + dir * 96 + dx, oy + 14 + dy);
          ctx.stroke();
        };
        strokeCloud(2.5, 3.5, 'rgba(52,45,34,0.5)', 6);
        strokeCloud(0, 0, 'rgba(216,208,184,0.55)', 5);
      };
      drawCloud(cx - 210, cy - 12, -1);
      drawCloud(cx + 210, cy - 12, 1);
      drawCloud(cx - 190, cy + 62, -1);
      drawCloud(cx + 190, cy + 62, 1);

      // 中心“孝”字（阴刻：深色字 + 右下受光）
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '700 112px "Kaiti SC", "STKaiti", "KaiTi", "Songti SC", serif';
      ctx.fillStyle = 'rgba(46,40,30,0.55)';
      ctx.fillText('孝', cx + 3, cy + 5);
      ctx.fillStyle = 'rgba(224,216,192,0.78)';
      ctx.fillText('孝', cx, cy + 2);
      ctx.fillStyle = 'rgba(120,110,92,0.5)';
      ctx.fillText('孝', cx + 1.5, cy + 3.5);

      // 四角乳钉
      for (const bx of [64, width - 64]) {
        for (const by of [64, height - 64]) {
          ctx.fillStyle = 'rgba(50,44,33,0.5)';
          ctx.beginPath();
          ctx.arc(bx + 2, by + 3, 10, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = 'rgba(220,212,188,0.6)';
          ctx.beginPath();
          ctx.arc(bx, by, 9, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }),
  );
}

/** 传统青绿彩画额枋贴图：石青石绿底 + 金线旋子团花 + 朱红箍头。 */
function createPaintedBeamTexture(): THREE.CanvasTexture | null {
  const width = 1024;
  const height = 128;
  return markSrgbTexture(
    createCanvasTexture(width, height, (ctx) => {
      ctx.fillStyle = '#173a3a';
      ctx.fillRect(0, 0, width, height);
      const g = ctx.createLinearGradient(0, 0, 0, height);
      g.addColorStop(0, 'rgba(6,16,16,0.55)');
      g.addColorStop(0.35, 'rgba(88,150,140,0.2)');
      g.addColorStop(1, 'rgba(4,12,12,0.6)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, width, height);
      // 上下金边
      for (const y of [10, height - 16]) {
        ctx.fillStyle = '#c9a352';
        ctx.fillRect(0, y, width, 5);
        ctx.fillStyle = 'rgba(60,42,16,0.6)';
        ctx.fillRect(0, y + 5, width, 2);
      }
      // 箍头（两端朱红 + 金回纹框）
      for (const x of [0, width - 84]) {
        ctx.fillStyle = '#8f352d';
        ctx.fillRect(x, 0, 84, height);
        ctx.strokeStyle = '#d8b468';
        ctx.lineWidth = 4;
        ctx.strokeRect(x + 10, 16, 64, height - 32);
        ctx.strokeStyle = 'rgba(40,20,12,0.55)';
        ctx.lineWidth = 2;
        ctx.strokeRect(x + 17, 23, 50, height - 46);
      }
      // 旋子团花带
      for (let cx = 120; cx < width - 120; cx += 92) {
        ctx.save();
        ctx.translate(cx, height / 2);
        ctx.strokeStyle = '#c9a352';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.arc(0, 0, 34, 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(30,20,10,0.5)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(1.5, 2, 34, 0, Math.PI * 2);
        ctx.stroke();
        for (let p = 0; p < 8; p += 1) {
          const a = (p / 8) * Math.PI * 2;
          ctx.fillStyle = p % 2 === 0 ? '#5fa39a' : '#96382f';
          ctx.beginPath();
          ctx.ellipse(Math.cos(a) * 20, Math.sin(a) * 20, 11, 6, a, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#d8b468';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        ctx.fillStyle = '#d8b468';
        ctx.beginPath();
        ctx.arc(0, 0, 8, 0, Math.PI * 2);
        ctx.fill();
        // 连接卷草
        ctx.strokeStyle = '#c9a352';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(36, 0);
        ctx.quadraticCurveTo(46, -18, 56, 0);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(36, 0);
        ctx.quadraticCurveTo(46, 18, 56, 0);
        ctx.stroke();
        ctx.restore();
      }
    }),
  );
}

/** 修剪黄杨绿篱叶片贴图：深绿底 + 密集叶片笔触与叶脉高光。 */
function createHedgeTexture(): THREE.CanvasTexture | null {
  const size = 256;
  const rand = mulberry32(9317);
  return markSrgbTexture(
    createCanvasTexture(size, size, (ctx) => {
      ctx.fillStyle = '#22391d';
      ctx.fillRect(0, 0, size, size);
      const leafColors = ['#2c4a24', '#355a2b', '#3f6832', '#497638', '#26421f', '#54823f', '#1e341a'];
      for (let i = 0; i < 1600; i += 1) {
        const lx = rand() * size;
        const ly = rand() * size;
        const len = 5 + rand() * 7;
        const wid = len * (0.36 + rand() * 0.2);
        const col = leafColors[Math.floor(rand() * leafColors.length)] ?? '#355a2b';
        ctx.save();
        ctx.translate(lx, ly);
        ctx.rotate(rand() * Math.PI);
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.ellipse(0, 0, len, wid, 0, 0, Math.PI * 2);
        ctx.fill();
        if (rand() < 0.28) {
          ctx.strokeStyle = 'rgba(150,190,120,0.34)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(-len * 0.7, 0);
          ctx.lineTo(len * 0.7, 0);
          ctx.stroke();
        }
        ctx.restore();
      }
      // 深层阴影缝隙
      for (let i = 0; i < 160; i += 1) {
        ctx.fillStyle = 'rgba(10,20,10,0.28)';
        ctx.beginPath();
        ctx.ellipse(rand() * size, rand() * size, 3 + rand() * 8, 2 + rand() * 4, rand() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      }
    }),
  );
}

/**
 * 青铜须弥座铭文碑面贴图：深黑青铜底（磨砂渐变 + 拉丝 + 斑驳铜锈微点）
 * + 暖金楷书「闵子骞」（深凿刻阴影 → 深褐勾边 → 金面渐变 → 上缘受光高光），
 * 高对比度以保证 Shot 03 英雄机位远距清晰可读。
 */
function createBronzeTabletTexture(): THREE.CanvasTexture | null {
  const width = 768;
  const height = 320;
  const rand = mulberry32(4217);
  return markSrgbTexture(
    createCanvasTexture(width, height, (ctx) => {
      const base = ctx.createLinearGradient(0, 0, 0, height);
      base.addColorStop(0, '#241c12');
      base.addColorStop(0.45, '#15110c');
      base.addColorStop(1, '#0b0907');
      ctx.fillStyle = base;
      ctx.fillRect(0, 0, width, height);
      // 横向磨砂拉丝
      for (let i = 0; i < 420; i += 1) {
        const y = rand() * height;
        ctx.fillStyle = rand() > 0.5 ? 'rgba(255, 226, 170, 0.045)' : 'rgba(0, 0, 0, 0.16)';
        ctx.fillRect(0, y, width, 1 + rand() * 1.4);
      }
      // 斑驳铜锈微点
      for (let i = 0; i < 90; i += 1) {
        ctx.fillStyle = 'rgba(70, 108, 84, 0.10)';
        ctx.beginPath();
        ctx.ellipse(rand() * width, rand() * height, 4 + rand() * 12, 2 + rand() * 6, rand() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      }
      // 内凹金线双边框
      ctx.strokeStyle = 'rgba(214, 170, 86, 0.85)';
      ctx.lineWidth = 7;
      ctx.strokeRect(15, 15, width - 30, height - 30);
      ctx.strokeStyle = 'rgba(96, 70, 30, 0.9)';
      ctx.lineWidth = 3;
      ctx.strokeRect(26, 26, width - 52, height - 52);

      // 暖金楷书「闵子骞」
      const chars = Array.from('闵子骞');
      const fontSize = 190;
      const letterSpacing = 44;
      ctx.font = `900 ${fontSize}px "Kaiti SC", "STKaiti", "KaiTi", "Songti SC", "SimSun", serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const totalWidth = chars.length * fontSize + (chars.length - 1) * letterSpacing;
      const startX = (width - totalWidth) / 2 + fontSize / 2;
      const cy = height / 2 + 6;
      const xs = chars.map((_, i) => startX + i * (fontSize + letterSpacing));
      const drawAll = (draw: (ch: string, x: number) => void): void => {
        chars.forEach((ch, i) => draw(ch, xs[i] ?? startX));
      };
      // 1) 深凿刻阴影（右下偏移）
      ctx.fillStyle = 'rgba(0, 0, 0, 0.82)';
      drawAll((ch, x) => ctx.fillText(ch, x + 6, cy + 7));
      // 2) 深褐粗勾边，压住铜底、提升笔画锐度
      ctx.strokeStyle = 'rgba(46, 30, 10, 0.95)';
      ctx.lineWidth = 14;
      ctx.lineJoin = 'round';
      drawAll((ch, x) => ctx.strokeText(ch, x, cy));
      // 3) 金面纵向渐变
      const gold = ctx.createLinearGradient(0, cy - fontSize * 0.55, 0, cy + fontSize * 0.55);
      // Wave 10：高光通道钳制在 ≤245（#f5e6b0 / rgba(245,236,204)），杜绝纯白/过曝高光像素
      gold.addColorStop(0, '#f5e6b0');
      gold.addColorStop(0.35, '#f2cf70');
      gold.addColorStop(0.72, '#d9a944');
      gold.addColorStop(1, '#a8762a');
      ctx.fillStyle = gold;
      drawAll((ch, x) => ctx.fillText(ch, x, cy));
      // 4) 字面受光高光细边（≤245）
      ctx.strokeStyle = 'rgba(245, 236, 204, 0.55)';
      ctx.lineWidth = 2.5;
      drawAll((ch, x) => ctx.strokeText(ch, x - 1, cy - 1.5));
    }),
  );
}

/**
 * 孝贤阁主立面竖排楹联贴图（Wave 11：御笔赤金大字）：
 * 320×1156 透明底画布（与 1.33 × 4.80 m 题字平面同比例、像素正方形），四字楷书自上而下逐字居中铺满联板；
 * 字号 274 px（≥205），单字金墨高约 251 px（含描边 267 px）→ 联板上约 1.04–1.11 m，
 * 1280×800 英雄机位单字 ≈ 11.3–11.9 px（含古铜描边 11.8–12.5 px），满足 ≥11 px/glyph。
 * 逐字七层「赤金浮雕」绘制：深色凿刻投影 → 深古铜粗勾边（26 px）→ 古铜金过渡描边（16 px）→
 * 御金粗描边（10 px）→ 御金纵向渐变字面（#f5e09a→#f3d072→#dcab3e→#b07f2e）→ 亮金复描 → 左上暖白细线受光。
 * 全部颜色通道 ≤ 245（无 255 纯白高光像素）。透明底由黑漆联板承托；
 * PlaneGeometry 默认 UV（v=1 为画布顶行）→ 首字在上、末字在下，正向不镜像。
 */
function createCoupletSignTexture(text: string): THREE.CanvasTexture | null {
  const width = 320;
  const height = 1156;
  const chars = Array.from(text);
  const fontSize = 274;
  const padding = 16;
  const step = (height - padding * 2) / Math.max(chars.length, 1);
  const centerX = width / 2;
  return markSrgbTexture(
    createCanvasTexture(width, height, (ctx) => {
      ctx.font = `900 ${fontSize}px "Kaiti SC", "STKaiti", "KaiTi", "Songti SC", serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      const gold = ctx.createLinearGradient(0, 0, 0, height);
      gold.addColorStop(0, '#f5e09a');
      gold.addColorStop(0.32, '#f3d072');
      gold.addColorStop(0.68, '#dcab3e');
      gold.addColorStop(1, '#b07f2e');
      chars.forEach((ch, index) => {
        const cy = padding + step * (index + 0.5);
        // 1) 右下深色凿刻投影（压出浮雕厚度并加大字形墨量）
        ctx.fillStyle = 'rgba(10, 7, 4, 0.95)';
        ctx.strokeStyle = 'rgba(10, 7, 4, 0.95)';
        ctx.lineWidth = 22;
        ctx.strokeText(ch, centerX + 5, cy + 6);
        ctx.fillText(ch, centerX + 5, cy + 6);
        // 2) 深古铜粗勾边：与黑漆底板形成明确字形轮廓
        ctx.strokeStyle = '#2a1806';
        ctx.lineWidth = 26;
        ctx.strokeText(ch, centerX, cy);
        // 3) 古铜金过渡描边（浮雕斜边层次）
        ctx.strokeStyle = '#7a4a12';
        ctx.lineWidth = 16;
        ctx.strokeText(ch, centerX, cy);
        // 4) 御金粗描边增厚笔画（≤245），再填御金纵向渐变字面
        ctx.strokeStyle = '#e9b64a';
        ctx.lineWidth = 10;
        ctx.strokeText(ch, centerX, cy);
        ctx.fillStyle = gold;
        ctx.fillText(ch, centerX, cy);
        ctx.strokeStyle = gold;
        ctx.lineWidth = 4;
        ctx.strokeText(ch, centerX, cy);
        // 5) 左上受光细线（暖白 ≤245，不产生纯白像素）
        ctx.strokeStyle = 'rgba(245, 233, 186, 0.55)';
        ctx.lineWidth = 3;
        ctx.strokeText(ch, centerX - 2, cy - 2);
      });
    }),
  );
}

/**
 * 中轴铜雕文化徽章 —— 共享矢量绘制（albedo 古铜彩绘 / relief 灰度浮雕高度图）。
 * 构图（自外向内）：凸起铜缘 → 48 连珠环 → 24 单元回纹带 → 16 瓣仰莲环 → 8 朵如意祥云 →
 * 中心「孝」字圆印。所有线脚均以“右下阴刻暗影 + 凸起亮面”双程绘出，形成凿刻浮雕层次；
 * 配色取低饱和古铜（暗褐绿铜胎 + 磨亮古铜线脚），杜绝扁平高饱和黄/芥末色块。
 */
function drawAxisMedallion(ctx: CanvasRenderingContext2D, size: number, mode: 'albedo' | 'relief'): void {
  const cx = size / 2;
  const cy = size / 2;
  const R = size / 2;
  const rand = mulberry32(9427);
  const relief = mode === 'relief';
  const groove = relief ? 'rgba(0,0,0,0.92)' : 'rgba(9,10,8,0.86)';
  const raised = relief ? '#8a8a8a' : '#726348';
  const raisedHi = relief ? '#e8e8e8' : '#ad986e';

  // 1) 暗古铜底面（浮雕模式为中灰基准高度）
  const bg = ctx.createRadialGradient(cx, cy, R * 0.05, cx, cy, R);
  if (relief) {
    bg.addColorStop(0, '#4a4a4a');
    bg.addColorStop(0.72, '#383838');
    bg.addColorStop(1, '#2a2a2a');
  } else {
    bg.addColorStop(0, '#3d3d31');
    bg.addColorStop(0.55, '#2f3128');
    bg.addColorStop(1, '#1f221c');
  }
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, size, size);

  // 2) 铜锈晕染 / 磨亮古铜斑（albedo）+ 细颗粒噪声（颗粒密度随画布分辨率归一）
  const grainDensity = (size / 768) ** 2;
  if (!relief) {
    for (let i = 0; i < Math.round(70 * grainDensity); i += 1) {
      const a = rand() * Math.PI * 2;
      const r = Math.sqrt(rand()) * R * 0.94;
      const bx = cx + Math.cos(a) * r;
      const by = cy + Math.sin(a) * r;
      const br = R * (0.04 + rand() * 0.1);
      const g = ctx.createRadialGradient(bx, by, br * 0.1, bx, by, br);
      g.addColorStop(0, rand() > 0.45 ? 'rgba(86,112,94,0.30)' : 'rgba(118,100,66,0.26)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(bx - br, by - br, br * 2, br * 2);
    }
  }
  const grainCount = Math.round(900 * grainDensity);
  for (let i = 0; i < grainCount; i += 1) {
    ctx.fillStyle = relief
      ? rand() > 0.5
        ? 'rgba(245,245,245,0.05)'
        : 'rgba(0,0,0,0.08)'
      : rand() > 0.5
        ? 'rgba(200,186,140,0.06)'
        : 'rgba(10,12,8,0.10)';
    ctx.beginPath();
    ctx.arc(rand() * size, rand() * size, 0.7 + rand() * (relief ? 1.6 : 2.4), 0, Math.PI * 2);
    ctx.fill();
  }

  // 双程凿刻笔触：先阴刻暗影，再凸起亮面
  const carveStroke = (draw: () => void, width: number, bright = true): void => {
    ctx.save();
    ctx.translate(R * 0.008, R * 0.011);
    ctx.strokeStyle = groove;
    ctx.lineWidth = width + R * 0.008;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    draw();
    ctx.restore();
    ctx.save();
    ctx.strokeStyle = bright ? raisedHi : raised;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    draw();
    ctx.restore();
  };
  const carveFill = (draw: () => void, fill: string): void => {
    ctx.save();
    ctx.translate(R * 0.008, R * 0.011);
    ctx.fillStyle = groove;
    draw();
    ctx.restore();
    ctx.fillStyle = fill;
    draw();
  };
  const circlePath = (radius: number): void => {
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  };

  // 3) 外缘凸起铜边 + 内圈凹槽
  carveStroke(() => circlePath(R * 0.955), R * 0.036, true);
  carveStroke(() => circlePath(R * 0.905), R * 0.012, false);

  // 4) 连珠环（48 颗凸珠）
  for (let i = 0; i < 48; i += 1) {
    const a = (i / 48) * Math.PI * 2;
    const bxp = cx + Math.cos(a) * R * 0.868;
    const byp = cy + Math.sin(a) * R * 0.868;
    carveFill(
      () => {
        ctx.beginPath();
        ctx.arc(bxp, byp, R * 0.018, 0, Math.PI * 2);
        ctx.fill();
      },
      raised,
    );
  }

  // 5) 回纹带（24 单元，环绕半径 0.792R）
  carveStroke(() => circlePath(R * 0.842), R * 0.01, false);
  carveStroke(() => circlePath(R * 0.742), R * 0.01, false);
  carveStroke(() => {
    ctx.beginPath();
    for (let i = 0; i < 24; i += 1) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate((i / 24) * Math.PI * 2);
      ctx.translate(0, -R * 0.792);
      ctx.moveTo(-R * 0.036, R * 0.046);
      ctx.lineTo(-R * 0.036, -R * 0.046);
      ctx.lineTo(R * 0.036, -R * 0.046);
      ctx.lineTo(R * 0.036, R * 0.012);
      ctx.lineTo(-R * 0.012, R * 0.012);
      ctx.lineTo(-R * 0.012, -R * 0.018);
      ctx.restore();
    }
  }, R * 0.018, true);

  // 6) 仰莲环：16 瓣莲瓣（r 0.54R → 0.72R）
  carveStroke(() => {
    ctx.beginPath();
    for (let i = 0; i < 16; i += 1) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate((i / 16) * Math.PI * 2);
      ctx.moveTo(0, -R * 0.54);
      ctx.quadraticCurveTo(R * 0.078, -R * 0.61, 0, -R * 0.72);
      ctx.quadraticCurveTo(-R * 0.078, -R * 0.61, 0, -R * 0.54);
      ctx.closePath();
      ctx.restore();
    }
  }, R * 0.015, true);
  carveStroke(() => {
    ctx.beginPath();
    for (let i = 0; i < 16; i += 1) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate((i / 16) * Math.PI * 2);
      ctx.moveTo(0, -R * 0.56);
      ctx.lineTo(0, -R * 0.68);
      ctx.restore();
    }
  }, R * 0.009, false);
  carveStroke(() => circlePath(R * 0.53), R * 0.014, true);
  carveStroke(() => circlePath(R * 0.512), R * 0.008, false);

  // 7) 如意祥云环：8 朵云头（r ≈ 0.455R，径向 0.42–0.49R）
  carveStroke(() => {
    ctx.beginPath();
    for (let i = 0; i < 8; i += 1) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate((i / 8) * Math.PI * 2 + Math.PI / 8);
      ctx.translate(0, -R * 0.455);
      ctx.moveTo(-R * 0.0468, R * 0.0359);
      ctx.quadraticCurveTo(-R * 0.0702, R * 0.0031, -R * 0.039, -R * 0.025);
      ctx.moveTo(-R * 0.0374, -R * 0.0156);
      ctx.arc(-R * 0.0156, -R * 0.0156, R * 0.0218, Math.PI * 0.9, Math.PI * 2.15, false);
      ctx.moveTo(R * 0.039, -R * 0.014);
      ctx.arc(R * 0.0203, -R * 0.014, R * 0.0187, Math.PI * 1.1, Math.PI * 0.28, true);
      ctx.moveTo(R * 0.0562, R * 0.0156);
      ctx.quadraticCurveTo(R * 0.0437, R * 0.039, R * 0.0062, R * 0.0406);
      ctx.restore();
    }
  }, R * 0.014, true);

  // 8) 中心「孝」字圆印（加宽印面：外环 0.398R / 细环 0.372R / 印底 0.36R；楷体字放大至 0.56R em，
  //    深凿刻阴影 + 深色粗勾边 + 凸起金面，保证 15–20 m 距离下仍清晰可读）
  carveStroke(() => circlePath(R * 0.398), R * 0.018, true);
  carveStroke(() => circlePath(R * 0.372), R * 0.009, false);
  ctx.fillStyle = relief ? '#303030' : 'rgba(14,16,12,0.55)';
  ctx.beginPath();
  ctx.arc(cx, cy, R * 0.36, 0, Math.PI * 2);
  ctx.fill();
  const glyphY = cy + R * 0.01;
  ctx.font = `900 ${Math.round(R * 0.56)}px "Kaiti SC", "STKaiti", "KaiTi", "Songti SC", "SimSun", serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // 1) 深凿刻阴影（右下偏移）
  ctx.fillStyle = groove;
  ctx.fillText('孝', cx + R * 0.012, glyphY + R * 0.016);
  // 2) 深色粗勾边，压住印底提升笔画锐度
  ctx.save();
  ctx.strokeStyle = relief ? '#141414' : 'rgba(12, 12, 9, 0.95)';
  ctx.lineWidth = Math.max(4, R * 0.03);
  ctx.lineJoin = 'round';
  ctx.strokeText('孝', cx, glyphY);
  ctx.restore();
  // 3) 凸起金面
  ctx.fillStyle = relief ? '#f4f4f4' : '#c3ac76';
  ctx.fillText('孝', cx, glyphY);
}

/** 铜雕文化徽章 —— 古铜彩绘 albedo 贴图（1024²，sRGB，共享于 6 枚中轴小徽章与南前庭 6.0 m 主徽章）。 */
function createAxisMedallionTexture(): THREE.CanvasTexture | null {
  const size = 1024;
  return markSrgbTexture(createCanvasTexture(size, size, (ctx) => drawAxisMedallion(ctx, size, 'albedo')));
}

/**
 * 铜雕文化徽章 —— 通道打包数据贴图（768²，线性）：
 *   R = 浮雕高度（bumpMap 采样 .x：亮 = 凸起）
 *   G = 粗糙度（roughnessMap 采样 .g：反相高度 → 凸起线脚磨亮更光润、凹处铜锈更哑光）
 *   B = 浮雕高度（备用）
 */
function createAxisMedallionDataTexture(): THREE.CanvasTexture | null {
  // 512² 通道打包数据贴图（bump / roughness）：与 1024² albedo 解耦，仅驱动浮雕明暗与粗糙度，
  // 像素数较 768² 减少 56%，构建耗时相应下降（视觉与 768² 一致，徽章字面清晰度由 albedo 决定）。
  const size = 512;
  return createCanvasTexture(size, size, (ctx) => {
    if (typeof document === 'undefined') return;
    const heightCanvas = document.createElement('canvas');
    heightCanvas.width = size;
    heightCanvas.height = size;
    const hctx = heightCanvas.getContext('2d');
    if (!hctx) return;
    drawAxisMedallion(hctx, size, 'relief');
    const src = hctx.getImageData(0, 0, size, size).data;
    const out = ctx.createImageData(size, size);
    for (let i = 0; i < size * size; i += 1) {
      const o = i * 4;
      const lum = src[o] * 0.2126 + src[o + 1] * 0.7152 + src[o + 2] * 0.0722;
      const height = Math.round(lum);
      out.data[o] = height;
      out.data[o + 1] = Math.round(255 - lum * 0.85);
      out.data[o + 2] = height;
      out.data[o + 3] = 255;
    }
    ctx.putImageData(out, 0, 0);
  });
}

/**
 * 斜边石环回转几何（徽章花岗岩边框环）：
 * 底环 → 外壁 → 外斜面 → 顶面 → 内斜面 → 内壁闭合；LatheGeometry 按此剖面顺序法线朝外。
 */
function createChamferedRingGeometry(
  innerR: number,
  outerR: number,
  height: number,
  chamfer: number,
  radialSegments = 44,
): THREE.BufferGeometry {
  const profile: THREE.Vector2[] = [
    new THREE.Vector2(innerR, 0),
    new THREE.Vector2(outerR, 0),
    new THREE.Vector2(outerR, height - chamfer),
    new THREE.Vector2(outerR - chamfer, height),
    new THREE.Vector2(innerR + chamfer, height),
    new THREE.Vector2(innerR, height - chamfer),
    new THREE.Vector2(innerR, 0),
  ];
  const geometry = new THREE.LatheGeometry(profile, radialSegments);
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * 层叠垂褶袍摆回转面：下摆外展、摆边波浪起伏、竖向衣褶自腰间向下渐深；
 * 环绕顶点共享（无接缝法线），可随常规静态网格合批。
 */
function createDrapedRobeGeometry(options: {
  height: number;
  radiusBottom: number;
  radiusTop: number;
  flare?: number;
  flutes?: number;
  fluteDepth?: number;
  hemWave?: number;
  waveLobes?: number;
  radialSegments?: number;
  heightSegments?: number;
  phase?: number;
}): THREE.BufferGeometry {
  const height = options.height;
  const radiusBottom = options.radiusBottom;
  const radiusTop = options.radiusTop;
  const flare = options.flare ?? 1.5;
  const flutes = options.flutes ?? 9;
  const fluteDepth = options.fluteDepth ?? 0.055;
  const hemWave = options.hemWave ?? 0.045;
  const waveLobes = options.waveLobes ?? 5;
  const radialSegments = options.radialSegments ?? 28;
  const heightSegments = options.heightSegments ?? 10;
  const phase = options.phase ?? 0;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let iy = 0; iy <= heightSegments; iy += 1) {
    const v = iy / heightSegments; // 0 = 下摆, 1 = 腰间
    const t = 1 - v;
    const baseR = radiusTop + (radiusBottom - radiusTop) * Math.pow(t, flare);
    const depth = fluteDepth * (0.25 + 0.75 * t);
    for (let ix = 0; ix < radialSegments; ix += 1) {
      const theta = (ix / radialSegments) * Math.PI * 2;
      const r = baseR * (1 + depth * Math.cos(flutes * theta + phase));
      const y = height * v + hemWave * Math.pow(t, 3) * Math.cos(waveLobes * theta + phase * 1.7);
      positions.push(Math.sin(theta) * r, y, Math.cos(theta) * r);
      uvs.push(ix / radialSegments, v);
    }
  }
  for (let iy = 0; iy < heightSegments; iy += 1) {
    for (let ix = 0; ix < radialSegments; ix += 1) {
      const a = iy * radialSegments + ix;
      const b = iy * radialSegments + ((ix + 1) % radialSegments);
      const c = (iy + 1) * radialSegments + ix;
      const d = (iy + 1) * radialSegments + ((ix + 1) % radialSegments);
      indices.push(a, b, c, b, d, c);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

/** 在两点之间添加圆柱（垂脊 / 斗拱挑臂 / 飞檐端部 / 灯臂等）。 */
function addBeamBetween(
  parent: THREE.Object3D,
  material: THREE.Material,
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
  radius: number,
  radialSegments = 6,
): THREE.Mesh {
  const start = new THREE.Vector3(x1, y1, z1);
  const end = new THREE.Vector3(x2, y2, z2);
  const dir = end.clone().sub(start);
  const len = Math.max(0.001, dir.length());
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.82, radius, len, radialSegments), material);
  mesh.position.copy(start).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

/** 举折屋面曲线幂指数（r ∝ t^exp：檐口舒展平缓、近脊陡峭收尖）。 */
const ROOF_CURVE_EXP = 0.7;

/** 举折曲面：t=0 为檐口、t=1 为屋脊，返回对应屋面半径。 */
function roofRadiusAt(bottomR: number, topR: number, t: number): number {
  const clamped = Math.min(1, Math.max(0, t));
  return bottomR - (bottomR - topR) * Math.pow(clamped, ROOF_CURVE_EXP);
}

/**
 * 八角攒尖举折屋面：用 4–5 段共棱八角锥台拼出凹曲屋面（替代直坡圆锥）。
 * 最底段封闭以保留檐底封板，上段开口避免段间共面闪面；
 * 各段 UV 纵向按段数归一，保持琉璃瓦行距与原整顶贴图一致。
 */
function addCurvedOctagonalRoof(
  parent: THREE.Object3D,
  material: THREE.Material,
  bottomR: number,
  topR: number,
  height: number,
  yBottom: number,
  bands = 4,
): void {
  const bandHeight = height / bands;
  for (let i = 0; i < bands; i += 1) {
    const t0 = i / bands;
    const t1 = (i + 1) / bands;
    const band = addCylinder(
      parent,
      material,
      roofRadiusAt(bottomR, topR, t1),
      roofRadiusAt(bottomR, topR, t0),
      bandHeight,
      0,
      yBottom + height * t0,
      0,
      8,
      i > 0,
    );
    band.rotation.y = Math.PI / 8;
    const uv = band.geometry.getAttribute('uv');
    if (uv) {
      for (let j = 0; j < uv.count; j += 1) uv.setY(j, uv.getY(j) / bands);
      uv.needsUpdate = true;
    }
  }
}

/** 沿举折曲面铺设垂脊：按 t∈[tStart, tEnd] 分段贴合屋面，避免直梁悬浮或穿出曲面。 */
function addCurvedRoofRidge(
  parent: THREE.Object3D,
  material: THREE.Material,
  angle: number,
  bottomR: number,
  topR: number,
  height: number,
  yBottom: number,
  tStart: number,
  tEnd: number,
  radius: number,
  segments = 4,
): void {
  const dx = Math.sin(angle);
  const dz = Math.cos(angle);
  let prevX = 0;
  let prevY = 0;
  let prevZ = 0;
  for (let i = 0; i <= segments; i += 1) {
    const t = tStart + ((tEnd - tStart) * i) / segments;
    const r = roofRadiusAt(bottomR, topR, t);
    const x = dx * r;
    const y = yBottom + height * t;
    const z = dz * r;
    if (i > 0) addBeamBetween(parent, material, prevX, prevY, prevZ, x, y, z, radius, 6);
    prevX = x;
    prevY = y;
    prevZ = z;
  }
}

/**
 * 孝贤广场 & 孝贤阁（南北轴核心起点）。
 *
 * 尺度：约 116 m × 106 m，广场抬高 0.36 m。
 * 落位：湖陵二路（arterial，宽 15 m + 双侧 5 m 人行道，中心线在 z∈[-58,58] 段约 x∈[-15.4,-7.2]）
 *   东侧紧邻孝贤文化主题公园（blk_00066）。地标内容整体平移 +60 m 至道路东侧并绕 Y 轴
 *   旋转 -90°，使原局部 +Z（孝贤阁匾额、楹联、登台石阶与中轴入口）朝向正西直对湖陵二路：
 *     - 世界范围：x ∈ [6.2, 113.8]，z ∈ [-58, +58]（西缘严格位于湖陵二路东侧人行道之外）；
 *     - 孝贤阁位于世界 (68, 0)，重檐八角双层飞檐，总高约 17.6 m；
 *     - 主入口三步台阶与石牌坊柱位于西缘 x ≈ 6.2–9.0、z ∈ [-18, +18]，面向湖陵二路；
 *     - 闵子骞孝贤主题雕塑位于中轴 (38, 0)（入口与孝贤阁之间）；
 *     - 南北对称文化景墙柱廊沿 z = ±40 布置（本地 x = ±40，z ∈ [-18, +14]）；
 *     - 玉兰灯、对称花坛树池、中轴引导铺装均在道路东侧广场范围内。
 */
export function createXiaoxianPlazaLandmark(options: LandmarkBuildOptions = {}): LandmarkBuildResult {
  const palette = new MaterialPalette(options.materials);
  const group = new THREE.Group();
  // 地标内容容器：整体移动到湖陵二路东侧并旋转使主朝向（匾额/台阶/入口）面向正西道路。
  const content = new THREE.Group();
  content.position.set(PLAZA_OFFSET_X, 0, 0);
  content.rotation.y = -Math.PI / 2;
  group.add(content);
  const colliders: ColliderSegment[] = [];

  const TOP = 0.36;

  /* ---------------- 黄昏灯光联动（dusk / golden 时段驱动自发光强度） ---------------- */
  type DuskPreset = 'afternoon' | 'golden' | 'dusk';
  interface DuskIntensity {
    afternoon: number;
    golden: number;
    dusk: number;
  }

  const duskMaterials: Array<{ material: THREE.MeshStandardMaterial; intensity: DuskIntensity }> = [];
  let activeDuskPreset: DuskPreset | null = null;

  function readDuskPreset(): DuskPreset {
    if (typeof window === 'undefined') return 'afternoon';
    const api = (window as unknown as { __YUTAI_APP__?: { getTimeOfDay?: () => unknown } }).__YUTAI_APP__;
    const preset = api?.getTimeOfDay?.();
    return preset === 'golden' || preset === 'dusk' ? preset : 'afternoon';
  }

  function syncDuskLighting(force = false): void {
    const preset = readDuskPreset();
    if (!force && preset === activeDuskPreset) return;
    activeDuskPreset = preset;
    for (const entry of duskMaterials) {
      entry.material.emissiveIntensity = entry.intensity[preset];
    }
  }

  /**
   * 注册随时段调节自发光强度的材质：
   * - 用 `landmarkTextured` 标记，确保静态合批走“材质保留”分支（不克隆材质）；
   * - 在 `onBeforeRender` 中轮询 `__YUTAI_APP__.getTimeOfDay()`，跨文件零耦合；
   * - 仅在时段切换时批量更新 `emissiveIntensity`（每帧开销可忽略）。
   */
  function registerDuskMaterial(material: THREE.MeshStandardMaterial, intensity: DuskIntensity): THREE.MeshStandardMaterial {
    material.userData.landmarkTextured = true;
    material.emissiveIntensity = intensity.afternoon;
    duskMaterials.push({ material, intensity });
    const previous = material.onBeforeRender;
    material.onBeforeRender = (...args: Parameters<THREE.MeshStandardMaterial['onBeforeRender']>): void => {
      if (typeof previous === 'function') previous.apply(material, args);
      syncDuskLighting();
    };
    return material;
  }

  const PLAQUE_GLOW: DuskIntensity = { afternoon: 0.3, golden: 0.95, dusk: 1.85 };

  /* ---------------- 材质（写实风化花岗岩 + 琉璃瓦 + 植物叶片卡片） ---------------- */
  // 前庭主铺装：暖中性花岗岩大板，略加深灰缝并提高暖灰异色板比例（B−R ≤ 0，无青偏），
  // 让近景铺装在侧光下呈现更清晰的分缝与板块明暗层次。
  // Wave 9（QA-2 P2-3）：整体石色暖调校正 —— R +2.4% / G −1.5% / B +2.5%，抵消英雄机位画面
  // 偏绿的 G−R 色偏；亮度基本不变，石面保持暖中性（B−R 仍在 −3…−12 区间，零青偏）。
  const granitePavingTex = markSrgbTexture(
    createWeatheredStoneTexture({
      base: '#baada4',
      mortar: 'rgba(74,65,56,0.52)',
      accent: '#ab9a86',
      accentChance: 0.3,
      rows: 4,
      cols: 4,
      grime: 0.52,
      seed: 21,
    }),
  );
  if (granitePavingTex) {
    granitePavingTex.wrapS = THREE.RepeatWrapping;
    granitePavingTex.wrapT = THREE.RepeatWrapping;
    granitePavingTex.repeat.set(15, 13);
  }
  const axisPavingTex = markSrgbTexture(
    createWeatheredStoneTexture({
      base: '#b0a297',
      mortar: 'rgba(74,66,57,0.48)',
      accent: '#b8976f',
      accentChance: 0.3,
      rows: 3,
      cols: 2,
      grime: 0.36,
      seed: 7,
    }),
  );
  if (axisPavingTex) {
    axisPavingTex.wrapS = THREE.RepeatWrapping;
    axisPavingTex.wrapT = THREE.RepeatWrapping;
    axisPavingTex.repeat.set(2, 48);
  }
  // 台地浅色石 / 暖色石（栏板、花池压顶、石凳、阁基）：与主铺装同向暖调 +2.4%R / −1.5%G / +2.5%B。
  const lightStoneTex = markSrgbTexture(
    createWeatheredStoneTexture({
      base: '#c2b3a9',
      mortar: 'rgba(84,75,66,0.45)',
      accent: '#b7a799',
      accentChance: 0.2,
      rows: 4,
      cols: 3,
      grime: 0.5,
      seed: 23,
    }),
  );
  if (lightStoneTex) {
    lightStoneTex.wrapS = THREE.RepeatWrapping;
    lightStoneTex.wrapT = THREE.RepeatWrapping;
    lightStoneTex.repeat.set(2, 2);
  }
  const warmStoneTex = markSrgbTexture(
    createWeatheredStoneTexture({
      base: '#bca897',
      mortar: 'rgba(80,69,57,0.48)',
      accent: '#ad967f',
      accentChance: 0.26,
      rows: 4,
      cols: 3,
      grime: 0.55,
      seed: 27,
    }),
  );
  if (warmStoneTex) {
    warmStoneTex.wrapS = THREE.RepeatWrapping;
    warmStoneTex.wrapT = THREE.RepeatWrapping;
    warmStoneTex.repeat.set(2, 2);
  }
  // 孝贤阁重檐八角攒尖深炭灰琉璃瓦
  const roofTileTex = markSrgbTexture(
    createGlazedRoofTileTexture({
      columns: 8,
      rows: 4,
      base: '#2c3238',
      highlight: '#606c75',
      groove: '#14181c',
      accent: '#3a4148',
      seed: 29,
    }),
  );
  if (roofTileTex) {
    roofTileTex.wrapS = THREE.RepeatWrapping;
    roofTileTex.wrapT = THREE.RepeatWrapping;
    roofTileTex.repeat.set(8, 2);
  }
  const roofWallTex = markSrgbTexture(
    createGlazedRoofTileTexture({
      columns: 4,
      rows: 3,
      base: '#2b3137',
      highlight: '#5b6770',
      groove: '#14181c',
      accent: '#384047',
      seed: 37,
    }),
  );
  if (roofWallTex) {
    roofWallTex.wrapS = THREE.RepeatWrapping;
    roofWallTex.wrapT = THREE.RepeatWrapping;
    roofWallTex.repeat.set(2, 18);
    roofWallTex.center.set(0.5, 0.5);
    roofWallTex.rotation = Math.PI / 2;
  }

  // 高细节青铜包浆 / 须弥座浅浮雕 / 青绿彩画 / 黄杨绿篱贴图（均显式 sRGB）
  const patinaFineTex = createFinePatinaTexture();
  if (patinaFineTex) {
    patinaFineTex.wrapS = THREE.RepeatWrapping;
    patinaFineTex.wrapT = THREE.RepeatWrapping;
    patinaFineTex.repeat.set(1, 2);
  }
  const reliefTex = createCarvedReliefTexture();
  if (reliefTex) {
    reliefTex.wrapS = THREE.ClampToEdgeWrapping;
    reliefTex.wrapT = THREE.ClampToEdgeWrapping;
  }
  const paintedBeamTex = createPaintedBeamTexture();
  if (paintedBeamTex) {
    paintedBeamTex.wrapS = THREE.RepeatWrapping;
    paintedBeamTex.wrapT = THREE.ClampToEdgeWrapping;
  }
  const hedgeTex = createHedgeTexture();
  if (hedgeTex) {
    hedgeTex.wrapS = THREE.RepeatWrapping;
    hedgeTex.wrapT = THREE.RepeatWrapping;
    hedgeTex.repeat.set(3, 1);
  }

  // 深色松柏 / 阔叶叶片卡片（修正泛白偏灰的叶色，提升饱和纵深）
  const foliageCard = createFoliageCardMaterial({
    seed: 709,
    palette: ['#27441f', '#315126', '#3c602c', '#487234', '#2c4b24', '#23401d'],
    leaves: 170,
    roughness: 0.92,
  });
  if (foliageCard.map) foliageCard.map.colorSpace = THREE.SRGBColorSpace;
  foliageCard.color.setHex(0xe2ecd6);
  const pineCard = createFoliageCardMaterial({
    seed: 911,
    palette: ['#1d3520', '#264428', '#2f5230', '#385f37', '#203a22', '#182f1b'],
    leaves: 190,
    roughness: 0.93,
  });
  if (pineCard.map) pineCard.map.colorSpace = THREE.SRGBColorSpace;
  pineCard.color.setHex(0xdbe8dd);

  // 前庭花境季相花团卡片（朱绯 / 金橙两组）：同为多卡片有机叶簇材质，替代球状几何花头
  const bloomCrimson = createFoliageCardMaterial({
    seed: 1301,
    palette: ['#b8423f', '#c9534d', '#d97e78', '#9c3335', '#e8bfb4', '#d3a05c'],
    leaves: 120,
    roughness: 0.88,
    fallbackColor: 0xb8423f,
  });
  if (bloomCrimson.map) bloomCrimson.map.colorSpace = THREE.SRGBColorSpace;
  bloomCrimson.color.setHex(0xf4efe6);
  const bloomGold = createFoliageCardMaterial({
    seed: 1409,
    palette: ['#cf9f3f', '#dbb257', '#e8cd86', '#b8862f', '#f0e0b4', '#a78bc4'],
    leaves: 120,
    roughness: 0.88,
    fallbackColor: 0xd4b45a,
  });
  if (bloomGold.map) bloomGold.map.colorSpace = THREE.SRGBColorSpace;
  bloomGold.color.setHex(0xf4efe6);

  // 合并静态网格按 (roughness, metalness, emissive…) 签名分批 → 让全部石材/铺装共用同一
  // 粗糙度签名、漆木共用一档、瓦顶共用一档、金属共用一档，显著减少 Draw Call。
  const ROUGH = 0.9; // 花岗岩 / 石雕 / 植被
  const LACQUER = 0.65; // 朱红漆柱 / 木构件
  const TILE_METAL = 0.12; // 瓦面微金属光泽
  const METAL_ROUGH = 0.48; // 金 / 铜 / 灯杆金属
  const METALNESS = 0.55;

  const granitePaving = palette.standard('plaza-granite', {
    color: 0xffffff,
    roughness: ROUGH,
    metalness: 0.02,
    map: granitePavingTex,
  });
  const axisPaving = palette.standard('plaza-axis', {
    color: 0xffffff,
    roughness: ROUGH,
    metalness: 0.02,
    map: axisPavingTex,
  });
  const graniteLight = palette.standard('plaza-granite-light', {
    color: 0xffffff,
    roughness: ROUGH,
    metalness: 0.02,
    map: lightStoneTex,
  });
  const graniteWarm = palette.standard('plaza-granite-warm', {
    color: 0xffffff,
    roughness: ROUGH,
    metalness: 0.02,
    map: warmStoneTex,
  });
  // Wave 9（QA-2 P2-3）：素色台地石材（栏板基座、凳腿、横向分格带、台地底层）同步微暖：
  // graniteMid 0xa8a59d → 0xaca29f、graniteDark 0x7c7a74 → 0x7f7876（暖灰，B−R 仍为负、无青偏）。
  const graniteMid = palette.standard('plaza-granite-mid', { color: 0xaca29f, roughness: ROUGH, metalness: 0.02 });
  const graniteDark = palette.standard('plaza-granite-dark', { color: 0x7f7876, roughness: ROUGH, metalness: 0.02 });
  const stoneWhite = palette.standard('plaza-stone-white', { color: 0xd4c6bf, roughness: ROUGH, metalness: 0.02 });
  const vermilion = palette.standard('plaza-vermilion', { color: PALETTE.vermilion, roughness: LACQUER, metalness: 0.02 });
  const vermilionDark = palette.standard('plaza-vermilion-dark', { color: PALETTE.vermilionDark, roughness: LACQUER, metalness: 0.02 });
  const roofTile = palette.standard('plaza-roof-tile', {
    color: 0xffffff,
    roughness: LACQUER,
    metalness: TILE_METAL,
    flatShading: true,
    map: roofTileTex,
  });
  const roofTileWall = palette.standard('plaza-roof-tile-wall', {
    color: 0xffffff,
    roughness: LACQUER,
    metalness: TILE_METAL,
    map: roofWallTex,
  });
  const roofRidge = palette.standard('plaza-roof-ridge', {
    color: PALETTE.roofRidge,
    roughness: LACQUER,
    metalness: TILE_METAL,
  });
  const gold = palette.standard('plaza-gold', { color: PALETTE.gold, roughness: METAL_ROUGH, metalness: METALNESS });
  const bronze = palette.standard('plaza-bronze', {
    color: patinaFineTex ? 0xffffff : PALETTE.bronze,
    roughness: 0.44,
    metalness: 0.6,
    map: patinaFineTex,
  });
  const bronzeDark = palette.standard('plaza-bronze-dark', {
    color: patinaFineTex ? 0x9d8e76 : 0x4e4130,
    roughness: 0.5,
    metalness: 0.55,
    map: patinaFineTex,
  });
  const woodDark = palette.standard('plaza-wood-dark', { color: 0x33241a, roughness: LACQUER, metalness: 0.02 });
  // Wave 10：远景公园花架 / 坐凳暖色樟子松木（与 woodDark / vermilion 同 LACQUER 签名纯色材质，
  // 颜色烘焙进顶点色并入既有合批桶 → 0 新增网格 / 0 新增 draw call）
  const parkWood = palette.standard('plaza-park-wood', { color: 0xb07f46, roughness: LACQUER, metalness: 0.02 });
  const plaqueBlack = palette.standard('plaza-plaque-black', { color: 0x0d0c0b, roughness: 0.36, metalness: 0.08 });
  const paintedBeam = palette.standard('plaza-painted-beam', {
    color: paintedBeamTex ? 0xffffff : 0x244746,
    roughness: 0.58,
    metalness: 0.06,
    map: paintedBeamTex,
  });
  const reliefStone = palette.standard('plaza-relief-stone', {
    color: reliefTex ? 0xffffff : 0xb0a894,
    roughness: 0.84,
    metalness: 0.02,
    map: reliefTex,
  });
  if (reliefTex) {
    // 同一张浮雕贴图兼作凹凸贴图：侧光与黄昏上照时阴刻线脚产生真实凿刻明暗起伏
    reliefStone.bumpMap = reliefTex;
    reliefStone.bumpScale = 0.035;
    reliefStone.needsUpdate = true;
  }
  const soil = palette.standard('plaza-soil', { color: 0x5d4d3c, roughness: ROUGH, metalness: 0.02 });
  const hedge = palette.standard('plaza-hedge', {
    color: hedgeTex ? 0xc8d6b8 : 0x33502c,
    roughness: 0.94,
    metalness: 0.02,
    map: hedgeTex,
  });
  const hedgeTop = palette.standard('plaza-hedge-top', {
    color: hedgeTex ? 0xf0f6e4 : 0x466b3d,
    roughness: 0.92,
    metalness: 0.02,
    map: hedgeTex,
  });
  const trunk = palette.standard('plaza-trunk', { color: PALETTE.trunk, roughness: ROUGH, metalness: 0.02 });
  const lampMetal = palette.standard('plaza-lamp-metal', { color: 0x6f757a, roughness: METAL_ROUGH, metalness: METALNESS });

  // 玉兰灯灯球 / 檐下灯笼：白天常亮，黄昏 / 黄金时段提升自发光进入 Bloom
  const lampGlow = registerDuskMaterial(
    palette.standard('plaza-lamp-glow', {
      color: 0xfff4e0,
      roughness: 0.35,
      emissive: 0xffe0a8,
      emissiveIntensity: 0.62,
    }),
    { afternoon: 0.62, golden: 1.45, dusk: 2.5 },
  );
  // 檐下暖金色内透光顶棚（藻井）：午后保持低亮，黄金时段微暖，入夜跨过泛光阈值形成柔和檐底光晕
  const soffitGlow = registerDuskMaterial(
    palette.standard('plaza-soffit-glow', {
      color: 0xf3e3c4,
      roughness: 0.72,
      emissive: 0xffc174,
      emissiveIntensity: 0.34,
    }),
    { afternoon: 0.34, golden: 0.95, dusk: 1.7 },
  );
  // 暖色建筑洗墙 / 灯槽 / 柱脚埋地灯 / 花几灯室
  const uplightWarm = registerDuskMaterial(
    palette.standard('plaza-uplight-warm', {
      color: 0xffd9a6,
      roughness: 0.4,
      emissive: 0xffad4f,
      emissiveIntensity: 0.03,
    }),
    { afternoon: 0.03, golden: 0.9, dusk: 2.05 },
  );
  // 孝贤阁上层槛窗（黄昏透出暖光）
  const windowWarm = registerDuskMaterial(
    palette.standard('plaza-window-warm', {
      color: 0x2a2118,
      roughness: 0.42,
      metalness: 0.08,
      emissive: 0xffb45a,
      emissiveIntensity: 0.02,
    }),
    { afternoon: 0.02, golden: 0.5, dusk: 1.3 },
  );

  const flowerRed = palette.standard('plaza-flower-red', { color: 0xc2514a, roughness: ROUGH, metalness: 0.02, flatShading: true });
  const flowerYellow = palette.standard('plaza-flower-yellow', { color: 0xd4b45a, roughness: ROUGH, metalness: 0.02, flatShading: true });
  const flowerPurple = palette.standard('plaza-flower-purple', { color: 0x8a63a6, roughness: ROUGH, metalness: 0.02, flatShading: true });
  const flowerPink = palette.standard('plaza-flower-pink', { color: 0xd98c9a, roughness: ROUGH, metalness: 0.02, flatShading: true });

  // 中轴铜雕文化徽章（低饱和古铜浮雕：albedo + 通道打包凹凸/粗糙度数据贴图；黄昏随暖光微泛）
  const axisMedallionAlbedo = markSrgbTexture(createAxisMedallionTexture());
  if (axisMedallionAlbedo) {
    axisMedallionAlbedo.wrapS = THREE.ClampToEdgeWrapping;
    axisMedallionAlbedo.wrapT = THREE.ClampToEdgeWrapping;
  }
  const axisMedallionData = createAxisMedallionDataTexture();
  if (axisMedallionData) {
    axisMedallionData.colorSpace = THREE.NoColorSpace;
    axisMedallionData.wrapS = THREE.ClampToEdgeWrapping;
    axisMedallionData.wrapT = THREE.ClampToEdgeWrapping;
    axisMedallionData.needsUpdate = true;
  }
  const axisMedallion = registerDuskMaterial(
    palette.standard('plaza-axis-medallion', {
      color: axisMedallionAlbedo ? 0xffffff : 0x7c6d4c,
      roughness: 1.0,
      metalness: 0.5,
      map: axisMedallionAlbedo,
      emissive: 0xffb45c,
      emissiveIntensity: 0,
    }),
    { afternoon: 0, golden: 0.12, dusk: 0.36 },
  );
  if (axisMedallionData) {
    axisMedallion.bumpMap = axisMedallionData;
    axisMedallion.bumpScale = 0.09;
    axisMedallion.roughnessMap = axisMedallionData;
  }
  if (axisMedallionAlbedo) axisMedallion.emissiveMap = axisMedallionAlbedo;
  axisMedallion.needsUpdate = true;

  /** 添加带文字牌匾平面，并确保其 map / emissiveMap 显式标记 sRGB。 */
  function addPlaqueText(
    parent: THREE.Object3D,
    text: string,
    width: number,
    height: number,
    x: number,
    yCenter: number,
    z: number,
    rotationY: number,
    style: TextPlaneOptions,
    glowIntensity?: DuskIntensity,
  ): THREE.Mesh {
    const mesh = addTextPlane(parent, text, width, height, x, yCenter, z, rotationY, style);
    const material = mesh.material as THREE.MeshStandardMaterial;
    if (material.map) material.map.colorSpace = THREE.SRGBColorSpace;
    if (material.emissiveMap) material.emissiveMap.colorSpace = THREE.SRGBColorSpace;
    if (glowIntensity) {
      // 牌匾不参与图集合批，保留独立材质以便黄昏动态增强字面自发光
      mesh.userData.noMerge = true;
      registerDuskMaterial(material, glowIntensity);
    }
    return mesh;
  }

  /* ---------------- 广场基座与铺装 ---------------- */
  // 三层微抬升台地（形成广场周边的细台阶；地面铺装不投射阴影）
  for (const slab of [
    addBox(content, graniteMid, 116, 0.12, 106, 0, 0, 0),
    addBox(content, graniteLight, 112, 0.12, 102, 0, 0.12, 0),
    addBox(content, granitePaving, 108, 0.12, 98, 0, 0.24, 0),
  ]) {
    slab.castShadow = false;
    slab.userData.preserveShadows = true;
  }

  // 中轴引导铺装（5.6 m 宽）
  const axisStrip = addBox(content, axisPaving, 5.6, 0.03, 95, 0, TOP, 0);
  axisStrip.castShadow = false;
  axisStrip.userData.preserveShadows = true;
  // 中轴两侧金色花岗岩嵌条
  for (const side of [-1, 1]) {
    addBox(content, graniteWarm, 0.42, 0.035, 95, side * 3.25, TOP, 0);
    // 横向分格带
    for (let z = -44; z <= 44; z += 8) {
      addBox(content, graniteMid, 9.6, 0.02, 0.34, side * 7.1, TOP, z);
    }
  }
  /**
   * 铜雕文化徽章嵌地节点：斜边花岗岩边框石环 + 下沉式古铜浮雕圆牌（按 outerR 等比缩放）。
   * 比例：石环内径 0.8202·R、环高 0.0421·R、斜边 0.0281·R、铜面半径 0.828·R、暗色石缝压边 1.86–1.87·R/1.78；
   * 石环底缘嵌入表面 1.2 cm，铜面高出表面 1.6 cm 且低于石环顶面形成下沉石井。
   * 铜面共享程序化 1024² 古铜彩绘 + 768² 通道打包高度/粗糙度贴图（连珠 / 回纹 / 仰莲 / 如意祥云 / 「孝」字印）。
   */
  function constructCarvedMedallion(lx: number, lz: number, outerR: number, surfaceY: number, radialSegments = 44): void {
    const scale = outerR / 1.78;
    const innerR = 1.46 * scale;
    const faceR = 1.475 * scale;
    // 环高 / 斜边按比例放大，但封顶避免大徽章石环过高成路缘（R=3.0 → 环高 0.11 m、斜边 0.08 m）
    const ringHeight = Math.min(0.075 * scale, 0.11);
    const chamfer = Math.min(0.05 * scale, 0.08);
    // 外缘暗色石缝压边（细暗环收口，压住石环与铺装接缝；顶面 y = surfaceY + 0.014）
    const edging = addCylinder(content, graniteDark, 1.86 * scale, 1.87 * scale, 0.014, lx, surfaceY, lz, radialSegments);
    edging.castShadow = false;
    edging.receiveShadow = true;
    edging.userData.preserveShadows = true;
    // 斜边花岗岩边框环（底缘嵌入表面 1.2 cm，顶面 y = surfaceY - 0.012 + ringHeight）
    const ringMesh = new THREE.Mesh(createChamferedRingGeometry(innerR, outerR, ringHeight, chamfer, radialSegments), graniteMid);
    ringMesh.position.set(lx, surfaceY - 0.012, lz);
    ringMesh.castShadow = false;
    ringMesh.receiveShadow = true;
    ringMesh.userData.preserveShadows = true;
    content.add(ringMesh);
    // 下沉式古铜浮雕徽章盘面（法线 +Y；贴图顶向指向内容本地 -Z = world +X，自西侧来向正视）
    const face = new THREE.Mesh(new THREE.CircleGeometry(faceR, 48), axisMedallion);
    face.rotation.x = -Math.PI / 2;
    face.position.set(lx, surfaceY + 0.016, lz);
    face.castShadow = false;
    face.receiveShadow = true;
    face.userData.preserveShadows = true;
    content.add(face);
  }
  // 中轴铜雕文化徽章节点（外径 3.56 m，坐落于中轴铺装带面 y=TOP+0.03；替代原扁平金色菱形嵌块）
  for (let z = -40; z <= 44; z += 12) {
    if (Math.abs(z + 8) < 14) continue; // 孝贤阁台基范围内跳过
    constructCarvedMedallion(0, z, 1.78, TOP + 0.03, 44);
  }
  // 南前庭「孝」主徽章：放大至外径 6.0 m（R=3.00 m），坐落于南前庭中央铺装面 y=TOP，
  // 内容本地 (lx=18.7, lz=27.8) → 世界中心 (32.2, 18.7)。石环外半径 2.80→3.00 m，
  // 石环+压边占用世界 x[29.05, 35.35] × z[15.55, 21.85]；石环顶高出铺装 9.8 cm，铜面低于环顶 8.2 cm。
  // Shot 03 英雄机位（世界 [24.2,10.2,32.5]→[67.85,0.66,10.07]）前景左中完整入画：屏幕 x 228–461 / y 537–670（232×133 px）。
  constructCarvedMedallion(18.7, 27.8, 3.0, TOP, 64);

  // Wave 9（QA-2 P2-4）：南前庭「孝」主徽章外圈暖花岗岩八边形嵌地环（呼应孝贤阁八角形制，
  // 为左下—中下前景铺装增加几何镶边层次）：
  //   · 主带：graniteWarm 0.34 m 宽，内切半径 3.55 m（距徽章石环压边 3.152 m 净距 0.40 m，不触碰徽章）；
  //   · 外圈细线：graniteDark 0.10 m 宽，径向 3.93–4.03 m；
  //   · 8 枚顶点菱形石钉：graniteDark 0.46 m 见方（旋转 45°），位于八边形 8 个斜接角。
  // 全部平嵌铺装面（厚 1.6–2.0 cm，castShadow=false），仅复用既有材质并入既有顶点色合批
  // → 0 新增网格 / 0 新增材质 / 0 新增碰撞体；屏幕投影在 px≈307–531 × 516–673 内完整入画。
  {
    const inlayCx = 18.7;
    const inlayCz = 27.8;
    const tan22 = Math.tan(Math.PI / 8);
    for (let k = 0; k < 8; k += 1) {
      const ang = (k * Math.PI) / 4;
      const sx = Math.sin(ang);
      const cz = Math.cos(ang);
      // 主带（径向 3.55–3.89，切线向长度按外切半径斜接闭合）
      const bandOuter = 3.89;
      const band = addBox(content, graniteWarm, bandOuter * tan22 * 2, 0.016, 0.34, inlayCx + sx * (bandOuter - 0.17), TOP, inlayCz + cz * (bandOuter - 0.17), ang);
      band.castShadow = false;
      band.receiveShadow = true;
      band.userData.preserveShadows = true;
      // 外圈细线（径向 3.93–4.03）
      const lineOuter = 4.03;
      const line = addBox(content, graniteDark, lineOuter * tan22 * 2, 0.012, 0.1, inlayCx + sx * (lineOuter - 0.05), TOP, inlayCz + cz * (lineOuter - 0.05), ang);
      line.castShadow = false;
      line.receiveShadow = true;
      line.userData.preserveShadows = true;
      // 顶点菱形石钉（八边形斜接角处，随角平分线方向旋转 45°）
      const va = ang + Math.PI / 8;
      const stud = addBox(content, graniteDark, 0.46, 0.02, 0.46, inlayCx + Math.sin(va) * 4.12, TOP, inlayCz + Math.cos(va) * 4.12, va + Math.PI / 4);
      stud.castShadow = false;
      stud.receiveShadow = true;
      stud.userData.preserveShadows = true;
    }
  }

  // 南北入口三步微台阶
  for (const dir of [-1, 1]) {
    const edge = dir > 0 ? 51 : -51;
    addBox(content, graniteMid, 36, 0.24, 1.4, 0, 0, edge + dir * 0.7);
    addBox(content, graniteLight, 36, 0.12, 1.4, 0, 0, edge + dir * 2.1);
    // 入口两侧石墩（须弥座 + 莲头望柱）
    for (const side of [-1, 1]) {
      addBox(content, graniteDark, 1.56, 0.24, 1.56, side * 18.6, 0, edge + dir * 0.7);
      addBox(content, graniteWarm, 1.36, 0.86, 1.36, side * 18.6, 0.24, edge + dir * 0.7);
      addBox(content, graniteLight, 1.5, 0.16, 1.5, side * 18.6, 1.1, edge + dir * 0.7);
      const cap = new THREE.Mesh(new THREE.SphereGeometry(0.42, 12, 10), stoneWhite);
      cap.position.set(side * 18.6, 1.56, edge + dir * 0.7);
      cap.castShadow = true;
      content.add(cap);
    }
  }

  /* ---------------- 孝贤阁（重檐八角亭台） ---------------- */
  const PAV = { x: 0, z: -8 };
  constructPavilion();

  function constructPavilion(): void {
    const baseTop = 2.0;
    const pav = new THREE.Group();
    pav.position.set(PAV.x, 0, PAV.z);
    content.add(pav);

    // 八角台基（须弥座线脚：下枋 + 束腰 + 压面石）
    addCylinder(pav, graniteDark, 13.3, 13.5, 0.12, 0, TOP, 0, 8).rotation.y = Math.PI / 8;
    addCylinder(pav, graniteMid, 12.7, 12.9, 0.14, 0, TOP + 0.12, 0, 8).rotation.y = Math.PI / 8;
    addCylinder(pav, graniteLight, 12.1, 12.3, 0.22, 0, TOP + 0.26, 0, 8).rotation.y = Math.PI / 8;
    addCylinder(pav, graniteWarm, 11.3, 11.6, 1.04, 0, TOP + 0.48, 0, 8).rotation.y = Math.PI / 8;
    addCylinder(pav, graniteDark, 11.42, 11.42, 0.06, 0, baseTop - 0.12, 0, 8).rotation.y = Math.PI / 8;
    addCylinder(pav, graniteLight, 11.5, 11.5, 0.06, 0, baseTop - 0.06, 0, 8).rotation.y = Math.PI / 8;

    // 须弥座转角埋地上照灯（8 盏，置于三层台明转角，黄昏自下洗亮束腰与上枋）
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4 + Math.PI / 8;
      const ux = Math.sin(angle) * 11.85;
      const uz = Math.cos(angle) * 11.85;
      addCylinder(pav, gold, 0.18, 0.21, 0.06, ux, 0.84, uz, 10);
      addCylinder(pav, uplightWarm, 0.12, 0.12, 0.075, ux, 0.84, uz, 10);
    }
    // 束腰顶部压面石下暖光灯槽（细暖光带环抱须弥座，入夜点亮）
    const pedestalCove = addCylinder(pav, uplightWarm, 11.36, 11.36, 0.05, 0, baseTop - 0.17, 0, 8);
    pedestalCove.rotation.y = Math.PI / 8;
    pedestalCove.castShadow = false;
    pedestalCove.receiveShadow = true;
    pedestalCove.userData.preserveShadows = true;

    // 南侧登台石阶（5 级）+ 垂带石 + 御路石
    for (let i = 0; i < 5; i += 1) {
      const stepTop = baseTop - (i + 1) * 0.27;
      const depth = 0.55;
      const z = 10.15 + depth * (i + 0.5);
      addBox(pav, i % 2 === 0 ? graniteLight : graniteWarm, 7.2, stepTop, depth, 0, 0, z);
    }
    for (const side of [-1, 1]) {
      addBox(pav, graniteMid, 0.65, baseTop, 3.0, side * 3.9, 0, 11.45);
      addBox(pav, graniteDark, 0.36, baseTop + 0.08, 0.36, side * 3.9, 0, 13.0);
      addCylinder(pav, stoneWhite, 0.22, 0.26, 0.18, side * 3.9, baseTop + 0.08, 13.0, 10);
    }

    // 八角顶点（与旋转 π/8 的圆柱体对齐）
    const R = 11.35;
    const octPoints: Array<[number, number]> = [];
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4 + Math.PI / 8;
      octPoints.push([R * Math.sin(angle), R * Math.cos(angle)]);
    }

    // 石栏杆：8 边，正南面（+Z，k=7 边，正对登台石阶口）留空，其余 7 面围合
    for (let k = 0; k < 8; k += 1) {
      if (k === 7) continue; // 南侧正对入口（octPoints[7] → octPoints[0] 为 +Z 面）
      const a = octPoints[k];
      const b = octPoints[(k + 1) % 8];
      if (!a || !b) continue;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      const midX = (a[0] + b[0]) / 2;
      const midZ = (a[1] + b[1]) / 2;
      const rotY = Math.atan2(-dz, dx);
      // 地栿（下槛石）：托住栏板底缘，使栏板落在台明上不悬空
      addBox(pav, graniteMid, len - 0.4, 0.16, 0.24, midX, baseTop, midZ, rotY);
      // 栏板 + 雕花内嵌板
      addBox(pav, stoneWhite, len - 0.55, 0.62, 0.14, midX, baseTop + 0.16, midZ, rotY);
      addBox(pav, graniteMid, len - 1.3, 0.34, 0.18, midX, baseTop + 0.28, midZ, rotY);
      // 压顶扶手
      addBox(pav, graniteWarm, len - 0.3, 0.12, 0.24, midX, baseTop + 0.78, midZ, rotY);
      // 望柱：两端 + 中间
      for (const t of [0.04, 0.5, 0.96]) {
        const px = a[0] + dx * t;
        const pz = a[1] + dz * t;
        addBox(pav, graniteWarm, 0.3, 1.05, 0.3, px, baseTop, pz, rotY);
        addBox(pav, graniteDark, 0.36, 0.1, 0.36, px, baseTop + 1.05, pz, rotY);
        const cap = new THREE.Mesh(new THREE.SphereGeometry(0.2, 8, 6), graniteLight);
        cap.position.set(px, baseTop + 1.24, pz);
        cap.castShadow = true;
        pav.add(cap);
      }
    }
    // 南侧入口两根望柱
    for (const side of [-1, 1]) {
      const px = side * 3.85;
      addBox(pav, graniteWarm, 0.42, 1.2, 0.42, px, baseTop, 10.3);
      addBox(pav, graniteDark, 0.5, 0.1, 0.5, px, baseTop + 1.2, 10.3);
      const cap = new THREE.Mesh(new THREE.SphereGeometry(0.26, 10, 8), graniteLight);
      cap.position.set(px, baseTop + 1.42, 10.3);
      cap.castShadow = true;
      pav.add(cap);
    }

    // Wave 11：台明石栏杆雕刻深化 —— 栏板上下暗石凹槽 + 双面菱形莲花浮雕团花（石心嵌珠）+
    // 望柱仰莲座 / 金箍 / 暖光莲珠 + 压顶扶手下方暖光灯带；全部复用既有材质并入既有合批桶（0 新增网格/材质/碰撞体）。
    const addStoneDiamond = (
      material: THREE.Material,
      size: number,
      depth: number,
      x: number,
      y: number,
      z: number,
      yaw: number,
    ): void => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(size, size, depth), material);
      m.position.set(x, y, z);
      m.rotation.order = 'YXZ';
      m.rotation.y = yaw;
      m.rotation.z = Math.PI / 4;
      m.castShadow = true;
      m.receiveShadow = true;
      pav.add(m);
    };
    for (let k = 0; k < 8; k += 1) {
      if (k === 7) continue;
      const a = octPoints[k];
      const b = octPoints[(k + 1) % 8];
      if (!a || !b) continue;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      const midX = (a[0] + b[0]) / 2;
      const midZ = (a[1] + b[1]) / 2;
      const rotY = Math.atan2(-dz, dx);
      // 栏板上下暗石凹槽（深阴影线，双面凸出 3 cm）
      addBox(pav, graniteDark, len - 0.7, 0.055, 0.2, midX, baseTop + 0.225, midZ, rotY);
      addBox(pav, graniteDark, len - 0.7, 0.055, 0.2, midX, baseTop + 0.62, midZ, rotY);
      // 栏板菱形莲花浮雕：4 枚 / 面（graniteWarm 菱座 + stoneWhite 莲心，双面凸起）
      for (const t of [0.16, 0.32, 0.68, 0.84]) {
        const px = a[0] + dx * t;
        const pz = a[1] + dz * t;
        addStoneDiamond(graniteWarm, 0.24, 0.22, px, baseTop + 0.46, pz, rotY);
        addStoneDiamond(stoneWhite, 0.11, 0.25, px, baseTop + 0.46, pz, rotY);
      }
      // 望柱仰莲座 + 金箍 + 暖光莲珠（黄昏点亮）
      for (const t of [0.04, 0.5, 0.96]) {
        const px = a[0] + dx * t;
        const pz = a[1] + dz * t;
        addCylinder(pav, stoneWhite, 0.31, 0.2, 0.1, px, baseTop + 0.95, pz, 8);
        addCylinder(pav, gold, 0.19, 0.17, 0.05, px, baseTop + 1.15, pz, 8);
        const glowBead = new THREE.Mesh(new THREE.SphereGeometry(0.07, 8, 6), lampGlow);
        glowBead.position.set(px, baseTop + 1.46, pz);
        glowBead.castShadow = true;
        pav.add(glowBead);
      }
      // 压顶扶手下方暖光灯带（黄昏自下洗亮栏板浮雕）
      addBox(pav, uplightWarm, len - 1.0, 0.035, 0.18, midX, baseTop + 0.745, midZ, rotY);
    }
    // 南侧入口望柱莲座 / 金箍 / 暖光莲珠
    for (const side of [-1, 1]) {
      const px = side * 3.85;
      addCylinder(pav, stoneWhite, 0.38, 0.26, 0.1, px, baseTop + 1.1, 10.3, 10);
      addCylinder(pav, gold, 0.24, 0.21, 0.05, px, baseTop + 1.3, 10.3, 10);
      const glowBead = new THREE.Mesh(new THREE.SphereGeometry(0.085, 8, 6), lampGlow);
      glowBead.position.set(px, baseTop + 1.74, 10.3);
      glowBead.castShadow = true;
      pav.add(glowBead);
      // 垂带石（石阶两侧斜帮）浮雕板：外侧 + 内侧双面青石暗槽框、3 枚菱形莲花浮雕 + 莲座金箍望柱头 + 阶侧暖光灯带
      const faceX = side * (3.9 + 0.335);
      addBox(pav, graniteDark, 0.06, 0.56, 2.3, faceX, 1.1, 11.5);
      addBox(pav, graniteDark, 0.06, 0.56, 2.3, side * (3.9 - 0.335), 1.1, 11.5);
      for (const bz of [10.7, 11.5, 12.3]) {
        addStoneDiamond(graniteWarm, 0.24, 0.09, side * (3.9 + 0.345), 1.38, bz, side > 0 ? 0 : Math.PI);
        addStoneDiamond(stoneWhite, 0.105, 0.11, side * (3.9 + 0.36), 1.38, bz, side > 0 ? 0 : Math.PI);
        addStoneDiamond(graniteWarm, 0.24, 0.09, side * (3.9 - 0.345), 1.38, bz, side > 0 ? 0 : Math.PI);
        addStoneDiamond(stoneWhite, 0.105, 0.11, side * (3.9 - 0.36), 1.38, bz, side > 0 ? 0 : Math.PI);
      }
      addBox(pav, uplightWarm, 0.04, 0.05, 2.5, side * (3.9 - 0.34), baseTop - 0.12, 11.45);
      addCylinder(pav, stoneWhite, 0.3, 0.22, 0.1, side * 3.9, baseTop + 0.26, 13.0, 10);
      addCylinder(pav, gold, 0.225, 0.19, 0.05, side * 3.9, baseTop + 0.36, 13.0, 10);
      const stepGlow = new THREE.Mesh(new THREE.SphereGeometry(0.085, 8, 6), lampGlow);
      stepGlow.position.set(side * 3.9, baseTop + 0.52, 13.0);
      stepGlow.castShadow = true;
      pav.add(stepGlow);
    }

    // 朱红柱廊：8 根外柱 + 4 根内柱
    const columnR = 8.25;
    const columnH = 5.5;
    const columnTop = baseTop + columnH;
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4 + Math.PI / 8;
      const cx = columnR * Math.sin(angle);
      const cz = columnR * Math.cos(angle);
      // 雕花花岗岩柱础：方形须弥座 + 圆形鼓墩 + 金箍
      addBox(pav, graniteMid, 1.0, 0.24, 1.0, cx, baseTop, cz, angle);
      addBox(pav, graniteDark, 0.82, 0.08, 0.82, cx, baseTop + 0.24, cz, angle);
      const plinth = addCylinder(pav, stoneWhite, 0.52, 0.62, 0.26, cx, baseTop + 0.32, cz, 10);
      plinth.rotation.y = Math.PI / 8;
      addCylinder(pav, gold, 0.4, 0.4, 0.08, cx, baseTop + 0.6, cz, 12);
      // 朱红漆柱
      const col = addCylinder(pav, vermilion, 0.33, 0.36, columnH - 0.58, cx, baseTop + 0.58, cz, 12);
      col.rotation.y = Math.PI / 8;
      // 柱头金色箍头 + 斗座
      addCylinder(pav, gold, 0.38, 0.38, 0.1, cx, columnTop - 0.62, cz, 12);
      addBox(pav, gold, 0.82, 0.2, 0.82, cx, columnTop - 0.42, cz, Math.PI / 8);
      // 柱脚埋地暖光洗墙灯（黄昏点亮）
      addCylinder(pav, gold, 0.2, 0.22, 0.06, cx * 1.13, baseTop, cz * 1.13, 10);
      addCylinder(pav, uplightWarm, 0.13, 0.13, 0.085, cx * 1.13, baseTop, cz * 1.13, 10);
    }

    // 柱间额枋（8 边）：朱红额枋 + 青绿彩画带 + 挂落 + 雀替
    for (let k = 0; k < 8; k += 1) {
      const a0 = (k * Math.PI) / 4 + Math.PI / 8;
      const a1 = ((k + 1) * Math.PI) / 4 + Math.PI / 8;
      const ax = columnR * Math.sin(a0);
      const az = columnR * Math.cos(a0);
      const bx = columnR * Math.sin(a1);
      const bz = columnR * Math.cos(a1);
      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.hypot(dx, dz);
      const rotY = Math.atan2(-dz, dx);
      const midX = (ax + bx) / 2;
      const midZ = (az + bz) / 2;
      const midR = Math.hypot(midX, midZ) || 1;
      const ux = midX / midR;
      const uz = midZ / midR;
      // 上方额枋
      addBox(pav, vermilionDark, len, 0.56, 0.44, midX, columnTop - 1.0, midZ, rotY);
      // 外立面青绿彩画带（略微外凸）
      addBox(pav, paintedBeam, len - 0.34, 0.4, 0.07, midX + ux * 0.245, columnTop - 0.92, midZ + uz * 0.245, rotY);
      // 下方挂落
      addBox(pav, vermilion, len - 0.2, 0.16, 0.22, midX, columnTop - 1.42, midZ, rotY);
      // 雀替（金色小托木 + 深红卷草）
      for (const [px, pz] of [
        [ax, az],
        [bx, bz],
      ] as const) {
        addBox(pav, gold, 0.62, 0.3, 0.18, px * 0.97, columnTop - 1.32, pz * 0.97, rotY);
        addBox(pav, vermilionDark, 0.34, 0.18, 0.16, px * 0.97, columnTop - 1.12, pz * 0.97, rotY);
      }
    }
    // 内圈 4 根朱红柱（石础 + 鼓墩 + 金箍，落地生根并顶至檐下顶棚）
    for (const [ix, iz] of [
      [-2.6, -2.6],
      [2.6, -2.6],
      [2.6, 2.6],
      [-2.6, 2.6],
    ] as const) {
      addBox(pav, graniteMid, 0.86, 0.18, 0.86, ix, baseTop, iz);
      addCylinder(pav, stoneWhite, 0.44, 0.5, 0.16, ix, baseTop + 0.18, iz, 10);
      addCylinder(pav, gold, 0.36, 0.36, 0.07, ix, baseTop + 0.34, iz, 12);
      // 柱身直抵檐下顶棚底面（columnTop + 0.42），柱头金箍
      addCylinder(pav, vermilion, 0.3, 0.33, columnTop + 0.42 - (baseTop + 0.41), ix, baseTop + 0.41, iz, 10);
      addCylinder(pav, gold, 0.37, 0.37, 0.09, ix, columnTop + 0.24, iz, 12);
    }

    // 斗拱（下层檐下）：转角三跳斗拱 + 补间二跳斗拱，金斗 + 朱红拱臂 + 青绿昂头
    // 转角斗拱骑于八角环转角（柱顶正上方），三跳逐层外挑承托飞檐
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4 + Math.PI / 8;
      const dirX = Math.sin(angle);
      const dirZ = Math.cos(angle);
      const tanX = Math.cos(angle);
      const tanZ = -Math.sin(angle);
      const cx = dirX * 8.58;
      const cz = dirZ * 8.58;
      // 坐斗
      addBox(pav, gold, 0.62, 0.26, 0.62, cx, columnTop + 0.02, cz, angle);
      // 第一跳：切向瓜拱 + 径向翘
      addBox(pav, vermilionDark, 1.4, 0.2, 0.34, cx, columnTop + 0.28, cz, angle);
      addBox(pav, vermilionDark, 0.34, 0.2, 1.25, cx + dirX * 0.12, columnTop + 0.28, cz + dirZ * 0.12, angle);
      for (const s of [-1, 1]) {
        addBox(pav, gold, 0.3, 0.18, 0.3, cx + tanX * s * 0.62, columnTop + 0.48, cz + tanZ * s * 0.62, angle);
      }
      // 第二跳：加长横拱 + 青绿昂头
      addBox(pav, vermilion, 1.78, 0.18, 0.3, cx, columnTop + 0.52, cz, angle);
      addBox(pav, paintedBeam, 0.3, 0.16, 0.7, cx + dirX * 0.52, columnTop + 0.54, cz + dirZ * 0.52, angle);
      for (const s of [-1, 1]) {
        addBox(pav, gold, 0.28, 0.16, 0.28, cx + tanX * s * 0.82, columnTop + 0.7, cz + tanZ * s * 0.82, angle);
      }
      // 挑檐枋端头斗（压低 0.06 m 贴合举折檐底）
      addBox(pav, gold, 0.4, 0.22, 0.4, cx + dirX * 0.55, columnTop + 0.62, cz + dirZ * 0.55, angle);
    }
    // 补间斗拱（每面正中一攒，二跳，坐于八角环额枋面上）
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4;
      const dirX = Math.sin(angle);
      const dirZ = Math.cos(angle);
      const tanX = Math.cos(angle);
      const tanZ = -Math.sin(angle);
      const cx = dirX * 7.95;
      const cz = dirZ * 7.95;
      addBox(pav, gold, 0.5, 0.24, 0.5, cx, columnTop + 0.04, cz, angle);
      addBox(pav, vermilionDark, 1.15, 0.18, 0.3, cx, columnTop + 0.28, cz, angle);
      for (const s of [-1, 1]) {
        addBox(pav, gold, 0.24, 0.15, 0.24, cx + tanX * s * 0.48, columnTop + 0.46, cz + tanZ * s * 0.48, angle);
      }
      addBox(pav, vermilion, 0.95, 0.16, 0.28, cx + dirX * 0.18, columnTop + 0.5, cz + dirZ * 0.18, angle);
      addBox(pav, gold, 0.34, 0.2, 0.34, cx + dirX * 0.42, columnTop + 0.62, cz + dirZ * 0.42, angle);
    }
    // 八角额枋环（下压柱顶与额枋、上承斗拱与檐底，转角/面心分别咬合柱头与彩画额枋）
    const ring = addCylinder(pav, vermilionDark, 8.35, 8.55, 0.5, 0, columnTop, 0, 8);
    ring.rotation.y = Math.PI / 8;

    // Wave 11：下层檐下斗拱加密增层（每面补 2 攒补间斗拱，共 16 攒）+ 柱头枋 / 挑檐枋串联成连续叠层斗拱带。
    // 金坐斗 + 朱红瓜拱/翘 + 青绿昂头 + 端头金斗，三层出跳自八角额枋环承托下层飞檐；全部复用既有材质并入既有合批桶。
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4;
      const dirX = Math.sin(angle);
      const dirZ = Math.cos(angle);
      const tanX = Math.cos(angle);
      const tanZ = -Math.sin(angle);
      for (const s of [-1, 1]) {
        const ox = dirX * 7.95 + tanX * s * 1.72;
        const oz = dirZ * 7.95 + tanZ * s * 1.72;
        // 坐斗 + 第一跳（切向瓜拱 + 径向翘）
        addBox(pav, gold, 0.46, 0.22, 0.46, ox, columnTop + 0.04, oz, angle);
        addBox(pav, vermilionDark, 1.02, 0.17, 0.28, ox, columnTop + 0.26, oz, angle);
        addBox(pav, vermilionDark, 0.28, 0.17, 0.92, ox + dirX * 0.22, columnTop + 0.26, oz + dirZ * 0.22, angle);
        for (const ts of [-1, 1]) {
          addBox(pav, gold, 0.22, 0.14, 0.22, ox + tanX * ts * 0.44, columnTop + 0.43, oz + tanZ * ts * 0.44, angle);
        }
        // 第二跳：慢拱 + 青绿昂头 + 端头金斗
        addBox(pav, vermilion, 1.34, 0.15, 0.26, ox, columnTop + 0.48, oz, angle);
        addBox(pav, paintedBeam, 0.26, 0.14, 0.92, ox + dirX * 0.62, columnTop + 0.5, oz + dirZ * 0.62, angle);
        addBox(pav, gold, 0.3, 0.18, 0.3, ox + dirX * 0.82, columnTop + 0.6, oz + dirZ * 0.82, angle);
      }
      // 柱头枋（内层通长）+ 挑檐枋（外层串联各攒端头金斗）+ 枋端金箍头
      addBox(pav, vermilionDark, 5.14, 0.14, 0.16, dirX * 8.08, columnTop + 0.44, dirZ * 8.08, angle);
      addBox(pav, vermilionDark, 4.72, 0.15, 0.2, dirX * 8.37, columnTop + 0.72, dirZ * 8.37, angle);
      for (const ts of [-1, 1]) {
        addBox(pav, gold, 0.18, 0.17, 0.24, dirX * 8.37 + tanX * ts * 2.4, columnTop + 0.71, dirZ * 8.37 + tanZ * ts * 2.4, angle);
      }
    }

    // 下层飞檐屋顶（八角攒尖，四段举折凹曲屋面：檐口平缓外展、近脊陡峭收尖）
    const lowerEaveY = columnTop + 0.5;
    addCurvedOctagonalRoof(pav, roofTile, 11.4, 5.7, 1.75, lowerEaveY, 4);
    // 下层檐口金色封檐板（开口斜面，顶缘与檐口齐平，不遮挡檐底）+ 檐下暖光灯槽环 + 内透光顶棚
    const eaveTrim = addCylinder(pav, gold, 11.4, 11.52, 0.12, 0, lowerEaveY - 0.12, 0, 8, true);
    eaveTrim.rotation.y = Math.PI / 8;
    const eaveCove = addCylinder(pav, uplightWarm, 10.86, 10.62, 0.12, 0, lowerEaveY - 0.12, 0, 8, true);
    eaveCove.rotation.y = Math.PI / 8;
    // 檐下暖金色内透光顶棚（自下而上的暖光藻井，底面 7.92 完整可见）
    const soffit = addCylinder(pav, soffitGlow, 5.9, 8.62, 0.1, 0, lowerEaveY - 0.08, 0, 8);
    soffit.rotation.y = Math.PI / 8;

    // 下层垂脊（8 道，贴合举折曲面自屋脊放射至檐角）
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4 + Math.PI / 8;
      addCurvedRoofRidge(pav, roofRidge, angle, 11.4, 5.7, 1.75, lowerEaveY, 0.026, 0.965, 0.17, 4);
    }

    // Wave 11：屋脊吻兽 / 走兽剪影构件（须弥座 + 兽身 + 御金昂首 + 双角 + 上扬两段龙尾 + 卷尖金珠）。
    // 沿垂脊方向朝外端坐，全部使用既有 roofRidge / gold 材质并入既有合批桶（0 新增网格/材质/碰撞体）。
    function addRidgeCreature(angle: number, radius: number, yBase: number, size: number, tailUp: number): void {
      const dx = Math.sin(angle);
      const dz = Math.cos(angle);
      const tx = Math.cos(angle);
      const tz = -Math.sin(angle);
      const cx = dx * radius;
      const cz = dz * radius;
      // 兽座 + 兽身（深炭灰瓦脊色）
      addBox(pav, roofRidge, 0.34 * size, 0.12 * size, 0.46 * size, cx, yBase, cz, angle);
      addBox(pav, roofRidge, 0.28 * size, 0.34 * size, 0.36 * size, cx + dx * 0.02 * size, yBase + 0.12 * size, cz + dz * 0.02 * size, angle);
      // 昂首（御金）+ 吻部 + 双角
      addBox(pav, gold, 0.26 * size, 0.24 * size, 0.3 * size, cx + dx * 0.17 * size, yBase + 0.44 * size, cz + dz * 0.17 * size, angle);
      addBox(pav, gold, 0.16 * size, 0.12 * size, 0.2 * size, cx + dx * 0.33 * size, yBase + 0.5 * size, cz + dz * 0.33 * size, angle);
      for (const s of [-1, 1]) {
        addBox(pav, gold, 0.06 * size, 0.16 * size, 0.07 * size, cx + dx * 0.14 * size + tx * s * 0.09 * size, yBase + 0.68 * size, cz + dz * 0.14 * size + tz * s * 0.09 * size, angle);
      }
      // 上扬龙尾（两段折线翘尾 + 卷尖金珠）
      const tailMidY = yBase + (0.42 + tailUp * 0.6) * size;
      const tailTipY = yBase + (0.44 + tailUp) * size;
      addBeamBetween(pav, roofRidge, cx - dx * 0.14 * size, yBase + 0.42 * size, cz - dz * 0.14 * size, cx - dx * 0.38 * size, tailMidY, cz - dz * 0.38 * size, 0.11 * size, 5);
      addBeamBetween(pav, roofRidge, cx - dx * 0.38 * size, tailMidY, cz - dz * 0.38 * size, cx - dx * 0.28 * size, tailTipY, cz - dz * 0.28 * size, 0.075 * size, 5);
      const bead = new THREE.Mesh(new THREE.SphereGeometry(0.075 * size, 7, 5), gold);
      bead.position.set(cx - dx * 0.27 * size, tailTipY + 0.02 * size, cz - dz * 0.27 * size);
      bead.castShadow = true;
      pav.add(bead);
    }
    // 下层垂脊走兽：每道垂脊檐端 1 尊吻兽（t≈0.045）+ 3 尊递减蹲兽（t=0.11 / 0.18 / 0.25）
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4 + Math.PI / 8;
      for (const [t, size, tail] of [
        [0.045, 0.95, 0.78],
        [0.11, 0.68, 0.56],
        [0.18, 0.6, 0.52],
        [0.25, 0.53, 0.48],
      ] as const) {
        addRidgeCreature(angle, roofRadiusAt(11.4, 5.7, t), lowerEaveY + 1.75 * t + 0.06, size, tail);
      }
    }

    // 檐下悬挂宫灯（7 盏暖光灯笼 + 朱红流苏：挂在额枋底面正中，正南面留给匾额楹联不设灯）
    for (let k = 1; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4;
      const lx = 7.62 * Math.sin(angle);
      const lz = 7.62 * Math.cos(angle);
      const hangTop = columnTop - 1.0; // 额枋底面 6.5，吊杆上端与额枋底面齐平
      addCylinder(pav, woodDark, 0.022, 0.022, 0.46, lx, hangTop - 0.46, lz, 5);
      addCylinder(pav, gold, 0.27, 0.27, 0.07, lx, hangTop - 0.52, lz, 8);
      addCylinder(pav, lampGlow, 0.2, 0.24, 0.36, lx, hangTop - 0.88, lz, 10);
      addCylinder(pav, gold, 0.27, 0.27, 0.06, lx, hangTop - 0.94, lz, 8);
      addCylinder(pav, vermilion, 0.03, 0.05, 0.34, lx, hangTop - 1.28, lz, 5);
    }

    // 下层飞檐翘角（8 个，两段式上翘飞檐，根部嵌入封檐板与举折檐口）
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4 + Math.PI / 8;
      addEaveHorn(pav, 11.15, lowerEaveY + 0.12, angle, roofRidge);
    }

    // 上层楼身（暗层）与 8 面槛窗
    const upperBaseY = lowerEaveY + 1.7;
    const drum = addCylinder(pav, vermilionDark, 5.0, 5.35, 1.65, 0, upperBaseY - 0.05, 0, 8);
    drum.rotation.y = Math.PI / 8;
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4;
      const dirX = Math.sin(angle);
      const dirZ = Math.cos(angle);
      const wx = dirX * 5.16;
      const wz = dirZ * 5.16;
      // 木质窗框 + 暖光窗纸 + 金色窗棂
      addBox(pav, woodDark, 1.7, 1.06, 0.14, wx, upperBaseY + 0.32, wz, angle);
      addBox(pav, windowWarm, 1.36, 0.86, 0.06, wx + dirX * 0.07, upperBaseY + 0.42, wz + dirZ * 0.07, angle);
      addBox(pav, gold, 0.07, 0.86, 0.05, wx + dirX * 0.11, upperBaseY + 0.42, wz + dirZ * 0.11, angle);
      for (const hy of [0.71, 0.99]) {
        addBox(pav, gold, 1.36, 0.055, 0.05, wx + dirX * 0.11, upperBaseY + hy, wz + dirZ * 0.11, angle);
      }
    }
    // 平座栏杆环：沿八角边逐面连接转角望柱（金栏板 + 白石寻杖扶手）
    const deck = addCylinder(pav, graniteLight, 5.65, 5.75, 0.18, 0, upperBaseY, 0, 8);
    deck.rotation.y = Math.PI / 8;
    const deckR = 5.55;
    const deckPts: Array<[number, number]> = [];
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4 + Math.PI / 8;
      deckPts.push([deckR * Math.sin(angle), deckR * Math.cos(angle)]);
    }
    for (let k = 0; k < 8; k += 1) {
      const a = deckPts[k];
      const b = deckPts[(k + 1) % 8];
      if (!a || !b) continue;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      const midX = (a[0] + b[0]) / 2;
      const midZ = (a[1] + b[1]) / 2;
      const rotY = Math.atan2(-dz, dx);
      addBox(pav, gold, len - 0.08, 0.53, 0.14, midX, upperBaseY + 0.42, midZ, rotY);
      addBox(pav, stoneWhite, len, 0.08, 0.16, midX, upperBaseY + 0.95, midZ, rotY);
    }
    // 平座转角望柱（8 角）
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4 + Math.PI / 8;
      const px = deckR * Math.sin(angle);
      const pz = deckR * Math.cos(angle);
      addBox(pav, gold, 0.14, 1.0, 0.14, px, upperBaseY + 0.18, pz, angle);
      const postCap = new THREE.Mesh(new THREE.SphereGeometry(0.1, 8, 6), gold);
      postCap.position.set(px, upperBaseY + 1.24, pz);
      pav.add(postCap);
    }

    // 上层飞檐屋顶（五段举折凹曲屋面，收尖至宝顶）
    const upperEaveY = upperBaseY + 1.55;
    addCurvedOctagonalRoof(pav, roofTile, 7.4, 0.4, 2.85, upperEaveY, 5);
    const upperTrim = addCylinder(pav, gold, 7.4, 7.5, 0.12, 0, upperEaveY - 0.12, 0, 8, true);
    upperTrim.rotation.y = Math.PI / 8;
    // 上层檐下暖光灯槽环（开口斜面朝下内展，不遮挡檐底）+ 上层内透光顶棚
    const upperCove = addCylinder(pav, uplightWarm, 6.9, 6.66, 0.1, 0, upperEaveY - 0.1, 0, 8, true);
    upperCove.rotation.y = Math.PI / 8;
    const upperSoffit = addCylinder(pav, soffitGlow, 5.35, 6.66, 0.08, 0, upperEaveY - 0.08, 0, 8);
    upperSoffit.rotation.y = Math.PI / 8;
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4 + Math.PI / 8;
      addCurvedRoofRidge(pav, roofRidge, angle, 7.4, 0.4, 2.85, upperEaveY, 0.01, 0.98, 0.13, 4);
      addEaveHorn(pav, 7.2, upperEaveY + 0.14, angle, roofRidge);
    }

    // Wave 11：上层檐下叠层斗拱带 —— 青绿彩画额枋环 + 暖光灯槽 + 每面 3 攒（面心 1 + 补间 2）二跳斗拱（共 24 攒），
    // 紧贴上层檐口内收檐底（顶面 ≤ upperEaveY − 0.10，不与上层檐槽/顶棚穿插）；全部复用既有材质并入既有合批桶。
    {
      const uRingR = 5.86;
      const faceLen = 2 * uRingR * Math.tan(Math.PI / 8);
      for (let k = 0; k < 8; k += 1) {
        const angle = (k * Math.PI) / 4;
        const dirX = Math.sin(angle);
        const dirZ = Math.cos(angle);
        const tanX = Math.cos(angle);
        const tanZ = -Math.sin(angle);
        // 额枋 + 青绿彩画带 + 暖光灯槽（承托上层斗拱，黄昏点亮双层檐下）
        addBox(pav, vermilionDark, faceLen, 0.14, 0.22, dirX * uRingR, upperBaseY + 0.88, dirZ * uRingR, angle);
        addBox(pav, paintedBeam, faceLen - 0.36, 0.11, 0.05, dirX * (uRingR + 0.135), upperBaseY + 0.895, dirZ * (uRingR + 0.135), angle);
        addBox(pav, uplightWarm, faceLen - 0.8, 0.035, 0.06, dirX * (uRingR + 0.1), upperBaseY + 0.855, dirZ * (uRingR + 0.1), angle);
        // 3 攒二跳斗拱（切向 −1.55 / 0 / +1.55）
        for (const tOff of [-1.55, 0, 1.55]) {
          const sc = tOff === 0 ? 1.0 : 0.88;
          const bx = dirX * 5.98 + tanX * tOff;
          const bz = dirZ * 5.98 + tanZ * tOff;
          // 坐斗 + 第一跳（切向瓜拱 + 径向翘）+ 升
          addBox(pav, gold, 0.4 * sc, 0.13, 0.4 * sc, bx, upperBaseY + 1.02, bz, angle);
          addBox(pav, vermilionDark, 0.9 * sc, 0.12, 0.24, bx, upperBaseY + 1.15, bz, angle);
          addBox(pav, vermilionDark, 0.24, 0.12, 0.78 * sc, bx + dirX * 0.16, upperBaseY + 1.15, bz + dirZ * 0.16, angle);
          for (const ts of [-1, 1]) {
            addBox(pav, gold, 0.2, 0.1, 0.2, bx + tanX * ts * 0.38 * sc, upperBaseY + 1.27, bz + tanZ * ts * 0.38 * sc, angle);
          }
          // 第二跳：慢拱 + 青绿昂头 + 端头金斗
          addBox(pav, vermilion, 1.08 * sc, 0.11, 0.2, bx, upperBaseY + 1.27, bz, angle);
          addBox(pav, paintedBeam, 0.22, 0.11, 0.86 * sc, bx + dirX * 0.44, upperBaseY + 1.28, bz + dirZ * 0.44, angle);
          addBox(pav, gold, 0.26, 0.13, 0.26, bx + dirX * 0.7, upperBaseY + 1.28, bz + dirZ * 0.7, angle);
        }
      }
    }
    // 上层垂脊走兽：檐端吻兽（t≈0.045）+ 2 尊蹲兽（t=0.11 / 0.18）+ 宝顶基座 8 尊大吻兽（t≈0.86，环抱宝顶）
    for (let k = 0; k < 8; k += 1) {
      const angle = (k * Math.PI) / 4 + Math.PI / 8;
      for (const [t, size, tail] of [
        [0.045, 0.85, 0.7],
        [0.11, 0.58, 0.52],
        [0.18, 0.5, 0.48],
        [0.86, 0.95, 0.95],
      ] as const) {
        addRidgeCreature(angle, roofRadiusAt(7.4, 0.4, t), upperEaveY + 2.85 * t + 0.05, size, tail);
      }
    }
    // 宝顶与塔刹（莲座 + 宝珠 + 相轮 + 刹尖）
    const finialBaseY = upperEaveY + 2.85;
    addCylinder(pav, gold, 0.78, 0.96, 0.14, 0, finialBaseY - 0.14, 0, 12);
    addCylinder(pav, gold, 0.58, 0.74, 0.28, 0, finialBaseY - 0.02, 0, 12);
    addCylinder(pav, gold, 0.44, 0.54, 0.16, 0, finialBaseY + 0.26, 0, 12);
    const orb = new THREE.Mesh(new THREE.SphereGeometry(0.62, 16, 12), gold);
    orb.position.set(0, finialBaseY + 0.8, 0);
    orb.castShadow = true;
    pav.add(orb);
    addCylinder(pav, gold, 0.12, 0.2, 2.1, 0, finialBaseY + 1.05, 0, 8);
    for (const [ringY, ringR] of [
      [finialBaseY + 1.55, 0.32],
      [finialBaseY + 2.05, 0.26],
      [finialBaseY + 2.5, 0.2],
    ] as const) {
      const ringBall = new THREE.Mesh(new THREE.SphereGeometry(ringR, 10, 8), gold);
      ringBall.position.set(0, ringY, 0);
      ringBall.castShadow = true;
      pav.add(ringBall);
    }
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.22, 10, 8), gold);
    tip.position.set(0, finialBaseY + 3.2, 0);
    tip.castShadow = true;
    pav.add(tip);
    addCylinder(pav, gold, 0.02, 0.07, 0.45, 0, finialBaseY + 3.38, 0, 6);

    /* 匾额与楹联（黑漆金字） */
    const plaqueChordR = columnR * Math.cos(Math.PI / 8);
    const plaqueZ = plaqueChordR + 0.46;
    const plaqueY = columnTop - 1.1;
    // 外金框 + 黑漆匾面
    addBox(pav, gold, 5.36, 2.28, 0.22, 0, plaqueY - 1.14, plaqueZ - 0.12);
    addBox(pav, plaqueBlack, 5.06, 1.98, 0.18, 0, plaqueY - 0.99, plaqueZ - 0.08);
    // 四角金钉
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        addBox(pav, gold, 0.14, 0.14, 0.14, sx * 2.46, plaqueY + sy * 0.96 - 0.07, plaqueZ + 0.02, Math.PI / 4);
      }
    }
    // 匾额上下暖色灯槽（金灯槽 + 暖光灯带）
    for (const sy of [-1, 1]) {
      addBox(pav, gold, 4.7, 0.1, 0.14, 0, plaqueY + sy * 1.24 - 0.05, plaqueZ + 0.0);
      addBox(pav, uplightWarm, 4.42, 0.05, 0.06, 0, plaqueY + sy * 1.24 - 0.025, plaqueZ + 0.09);
    }
    addPlaqueText(
      pav,
      '孝贤阁',
      4.72,
      1.66,
      0,
      plaqueY,
      plaqueZ + 0.035,
      0,
      {
        background: 'transparent',
        color: '#f4d47c',
        borderColor: '#c9a24e',
        borderWidth: 10,
        padding: 24,
        fontFamily: '"Kaiti SC", "STKaiti", "KaiTi", "Songti SC", serif',
        letterSpacing: 26,
        fallbackColor: PALETTE.gold,
        emissive: 0xffc86a,
        emissiveIntensity: 0.3,
      },
      PLAQUE_GLOW,
    );

    const coupletX = columnR * Math.sin(Math.PI / 8) + 0.393;
    const coupletZ = plaqueChordR + 0.4;
    const couplets: Array<[number, string]> = [
      [-1, '孝行天下'],
      [1, '贤润湖陵'],
    ];
    // Wave 11：竖排楹联再放大并改御笔赤金大字 —— 黑漆联板 1.08×4.56 → 1.46×4.86 m（金框 1.18×4.68 → 1.56×4.98，
    // 底缘 2.01、顶缘 6.99；板面面积 ×1.44、宽度 ×1.35、字高 ×1.35）。联板中心 x 由 ±3.297 外移至 ±3.550：
    // 与「孝贤阁」匾额金框（半宽 2.68）3D 净距 9 cm，屏幕左右净空均衡（各约 1.1–1.2 px），
    // 顶缘 6.99 低于前柱坐斗底面 7.08（9 cm）且低于上方檐口金线，零碰檐、零切柱。
    // 题字面 1.33×4.80 m、画布 320×1156、字号 274 px，四字楷书「孝行天下 / 贤润湖陵」（取原七言联首四字，对仗工整）：
    // 御金渐变 + 古铜双勾边 + 亮金复描，1280×800 单字金墨 ≈ 11.3–11.9 px（含描边 11.8–12.5 px），
    // 亮金/暖白全部通道 ≤245（无纯白高光）；题字平面绕 Y 旋转 0、法线朝本地 +Z（世界 −X）正对英雄机位，
    // PlaneGeometry 默认正向 UV → 首字在上、末字在下，正向不镜像。
    const COUPLET_GLOW: DuskIntensity = { afternoon: 0.55, golden: 1.1, dusk: 1.7 };
    for (const [side, text] of couplets) {
      addBox(pav, gold, 1.56, 4.98, 0.08, side * coupletX, 2.01, coupletZ - 0.05);
      addBox(pav, plaqueBlack, 1.46, 4.86, 0.08, side * coupletX, 2.07, coupletZ);
      // 楹联顶部御金灯檐 + 暖光灯带（随联板升至 6.87–6.99，顶面低于坐斗底 7.08）
      addBox(pav, gold, 0.92, 0.08, 0.16, side * coupletX, 6.91, coupletZ + 0.02);
      addBox(pav, uplightWarm, 0.74, 0.04, 0.06, side * coupletX, 6.87, coupletZ + 0.1);
      // 楹联贴字平面：自绘御金浮雕贴图（与 addPlaqueText 同规格独立材质 + 黄昏联动，1 网格 / 1 贴图，不增 draw call）
      const coupletTex = createCoupletSignTexture(text);
      const coupletMat = registerDuskMaterial(
        new THREE.MeshStandardMaterial({
          color: coupletTex ? 0xffffff : PALETTE.gold,
          map: coupletTex,
          transparent: true,
          roughness: 0.6,
          metalness: 0.05,
          emissive: 0xf2c25e,
          emissiveIntensity: 0.55,
          side: THREE.FrontSide,
        }),
        COUPLET_GLOW,
      );
      if (coupletTex) coupletMat.emissiveMap = coupletTex;
      coupletMat.userData.signage = true;
      coupletMat.needsUpdate = true;
      const coupletMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.33, 4.8), coupletMat);
      coupletMesh.position.set(side * coupletX, 4.5, coupletZ + 0.07);
      coupletMesh.castShadow = false;
      coupletMesh.receiveShadow = false;
      coupletMesh.userData.signage = true;
      coupletMesh.userData.preserveShadows = true;
      coupletMesh.userData.noMerge = true;
      pav.add(coupletMesh);
    }

    // 阁内中心石案与香炉剪影
    addBox(pav, graniteWarm, 2.2, 0.9, 1.3, 0, baseTop, 0);
    addBox(pav, graniteLight, 2.5, 0.16, 1.6, 0, baseTop + 0.9, 0);
    addBox(pav, gold, 2.56, 0.04, 1.66, 0, baseTop + 1.06, 0);
    addCylinder(pav, bronzeDark, 0.42, 0.3, 0.7, 0, baseTop + 1.06, 0, 12);
    addCylinder(pav, bronze, 0.52, 0.5, 0.18, 0, baseTop + 1.72, 0, 12);
    addCylinder(pav, bronze, 0.14, 0.2, 0.42, 0, baseTop + 1.9, 0, 8);
    addCylinder(pav, gold, 0.22, 0.26, 0.06, 0, baseTop + 2.32, 0, 10);

    // 碰撞：八角台基 8 边（取半径 12.2 略放大）
    for (let k = 0; k < 8; k += 1) {
      const a0 = (k * Math.PI) / 4 + Math.PI / 8;
      const a1 = ((k + 1) * Math.PI) / 4 + Math.PI / 8;
      const rr = 12.2;
      colliders.push(
        segment(
          PAV.x + rr * Math.sin(a0),
          PAV.z + rr * Math.cos(a0),
          PAV.x + rr * Math.sin(a1),
          PAV.z + rr * Math.cos(a1),
        ),
      );
    }
  }

  function addEaveHorn(parent: THREE.Object3D, radius: number, y: number, angle: number, material: THREE.Material): void {
    const dx = Math.sin(angle);
    const dz = Math.cos(angle);
    const baseX = dx * (radius + 0.12);
    const baseZ = dz * (radius + 0.12);
    const midX = dx * (radius + 0.78);
    const midZ = dz * (radius + 0.78);
    const tipX = dx * (radius + 1.28);
    const tipZ = dz * (radius + 1.28);
    // 两段式上翘飞檐：厚根部斜挑，细尖部再向上卷起
    addBeamBetween(parent, material, baseX, y + 0.06, baseZ, midX, y + 0.5, midZ, 0.22, 6);
    addBeamBetween(parent, material, midX, y + 0.5, midZ, tipX, y + 1.12, tipZ, 0.11, 6);
    // 檐角金色脊兽结 + 暖光风铃灯珠
    const bead = new THREE.Mesh(new THREE.SphereGeometry(0.17, 8, 6), gold);
    bead.position.set(tipX, y + 1.2, tipZ);
    bead.castShadow = true;
    parent.add(bead);
    const glow = new THREE.Mesh(new THREE.SphereGeometry(0.075, 6, 5), uplightWarm);
    glow.position.set(tipX - dx * 0.16, y + 1.02, tipZ - dz * 0.16);
    parent.add(glow);
  }

  /* ---------------- 闵子骞孝贤主题雕塑 ---------------- */
  constructSculpture();

  function constructStoneLantern(parent: THREE.Object3D, x: number, y: number, z: number): void {
    const g = new THREE.Group();
    g.position.set(x, y, z);
    parent.add(g);
    addBox(g, graniteMid, 0.5, 0.14, 0.5, 0, 0, 0);
    addCylinder(g, graniteLight, 0.14, 0.2, 0.42, 0, 0.14, 0, 8);
    addBox(g, graniteDark, 0.44, 0.1, 0.44, 0, 0.56, 0);
    // 灯室（四面暖光窗纸，黄昏点亮）
    addBox(g, stoneWhite, 0.34, 0.34, 0.34, 0, 0.66, 0);
    addBox(g, uplightWarm, 0.37, 0.2, 0.24, 0, 0.73, 0);
    addBox(g, uplightWarm, 0.24, 0.2, 0.37, 0, 0.73, 0);
    // 四坡石顶 + 宝珠
    const cap = new THREE.Mesh(new THREE.ConeGeometry(0.42, 0.3, 4), graniteDark);
    cap.position.set(0, 1.12, 0);
    cap.rotation.y = Math.PI / 4;
    cap.castShadow = true;
    cap.receiveShadow = true;
    g.add(cap);
    const bead = new THREE.Mesh(new THREE.SphereGeometry(0.075, 8, 6), stoneWhite);
    bead.position.set(0, 1.31, 0);
    bead.castShadow = true;
    g.add(bead);
  }

  function constructSculpture(): void {
    const sx = 0;
    const sz = 22;
    const sc = new THREE.Group();
    sc.position.set(sx, 0, sz);
    content.add(sc);

    // 三级八角台基
    addCylinder(sc, graniteDark, 3.95, 4.15, 0.16, 0, TOP, 0, 8).rotation.y = Math.PI / 8;
    addCylinder(sc, graniteMid, 3.55, 3.75, 0.2, 0, TOP + 0.16, 0, 8).rotation.y = Math.PI / 8;
    addCylinder(sc, graniteLight, 3.15, 3.35, 0.22, 0, TOP + 0.36, 0, 8).rotation.y = Math.PI / 8;

    // 须弥座式方台：下枋 / 束腰（浅浮雕）/ 上枋
    addBox(sc, graniteMid, 3.12, 0.26, 2.72, 0, TOP + 0.58, 0);
    addBox(sc, graniteWarm, 2.74, 1.32, 2.34, 0, TOP + 0.84, 0);
    // 束腰四角角柱
    for (const cx of [-1, 1]) {
      for (const cz of [-1, 1]) {
        addBox(sc, graniteLight, 0.26, 1.32, 0.26, cx * 1.26, TOP + 0.84, cz * 1.08);
      }
    }
    // 须弥座束腰浅浮雕面板（前 / 后 / 左 / 右）
    const reliefY = TOP + 0.84;
    addBox(sc, reliefStone, 2.0, 1.0, 0.07, 0, reliefY + 0.16, 1.17);
    addBox(sc, reliefStone, 2.0, 1.0, 0.07, 0, reliefY + 0.16, -1.17);
    for (const side of [-1, 1]) {
      addBox(sc, reliefStone, 0.07, 1.0, 1.7, side * 1.37, reliefY + 0.16, 0);
    }
    // 上枋与压顶线脚（压面石略外挑，承托拱环立柱柱脚）
    addBox(sc, graniteLight, 3.16, 0.18, 2.76, 0, TOP + 2.16, 0);
    addBox(sc, graniteDark, 2.94, 0.1, 2.54, 0, TOP + 2.34, 0);
    addBox(sc, graniteLight, 3.6, 0.14, 3.1, 0, TOP + 2.44, 0);
    // 顶部承托座与青铜莲花座
    addCylinder(sc, graniteWarm, 1.45, 1.62, 0.18, 0, TOP + 2.58, 0, 8).rotation.y = Math.PI / 8;
    addCylinder(sc, bronzeDark, 1.08, 1.18, 0.14, 0, TOP + 2.76, 0, 16);
    addCylinder(sc, bronze, 0.86, 1.0, 0.14, 0, TOP + 2.9, 0, 16);
    const statueBase = TOP + 3.04;

    // 正面青铜铭文碑（高对比：近黑青铜底 + 暖金楷书「闵子骞」）
    // 自后向前严格分层（局部 +Z 为正面，朝世界 -X 面向观者）：
    //   浮雕面板(z=1.205) → 青铜背板(z 1.20–1.30) → 金框四边条框(z 1.19–1.31，中空开口避让铭文)
    //   → 碑面铭文(z 1.275–1.325，前表面 = 背板前表面 1.30 + 2.5 cm)。
    // 金框改为四边条框且开口(1.82×0.82)完全包在铭文面(1.70×0.68)之外，任何角度均不遮挡「闵子骞」。
    const tabletTex = createBronzeTabletTexture();
    const tabletFace = registerDuskMaterial(
      palette.standard('plaza-pedestal-tablet', {
        color: tabletTex ? 0xffffff : 0x17120c,
        roughness: 0.46,
        metalness: 0.28,
        map: tabletTex,
        emissive: 0xffc86a,
        emissiveIntensity: 0.2,
      }),
      { afternoon: 0.2, golden: 0.75, dusk: 1.5 },
    );
    if (tabletTex) {
      tabletFace.emissiveMap = tabletTex;
      tabletFace.needsUpdate = true;
    }
    // 青铜背板：y 1.36–2.34，z 1.20–1.30（前表面 z=1.30）
    addBox(sc, plaqueBlack, 1.86, 0.98, 0.1, 0, TOP + 1.0, 1.25);
    // 金框（四边条框，z 1.19–1.31；上/下枋与竖枋仅共享棱边，无重叠面）
    addBox(sc, gold, 1.98, 0.08, 0.12, 0, TOP + 1.9, 1.25); // 上枋 y 2.26–2.34
    addBox(sc, gold, 1.98, 0.08, 0.12, 0, TOP + 1.0, 1.25); // 下枋 y 1.36–1.44
    for (const fx of [-1, 1]) {
      addBox(sc, gold, 0.08, 0.82, 0.12, fx * 0.95, TOP + 1.08, 1.25); // 竖枋 y 1.44–2.26，x ±0.91–0.99
    }
    // 碑面铭文：y 1.51–2.19（金框开口 1.44–2.26 内），x ±0.85（开口 ±0.91 内），z 1.275–1.325 → 凸出背板 +2.5 cm
    addBox(sc, tabletFace, 1.7, 0.68, 0.05, 0, TOP + 1.15, 1.3);
    // 下枋前缘暖光灯带（y 1.37–1.415，位于铭文面下方，不进入铭文 XY 投影）
    addBox(sc, uplightWarm, 1.5, 0.045, 0.04, 0, TOP + 1.01, 1.315);

    // 台基两侧石灯笼（黄昏点亮）
    for (const side of [-1, 1]) {
      constructStoneLantern(sc, side * 2.1, TOP + 0.58, 1.55);
    }

    // —— 青铜立像：闵子骞拱手揖礼立像（层叠垂褶袍摆 + 广袖揖礼 + 学者进贤冠） ——
    const SB = statueBase;
    // 双层圆形铜座 + 金箍（与上方莲座自然衔接）
    addCylinder(sc, bronzeDark, 0.96, 1.06, 0.1, 0, SB, 0, 24);
    addCylinder(sc, bronze, 0.9, 0.98, 0.1, 0, SB + 0.1, 0, 24);
    addCylinder(sc, gold, 0.99, 0.99, 0.035, 0, SB + 0.085, 0, 24);

    // 长袍下层下摆（外展落地、波浪摆边、竖向垂褶）
    const underRobe = new THREE.Mesh(
      createDrapedRobeGeometry({
        height: 1.95,
        radiusBottom: 0.88,
        radiusTop: 0.44,
        flare: 1.55,
        flutes: 11,
        fluteDepth: 0.05,
        hemWave: 0.04,
        waveLobes: 5,
        phase: 0.6,
      }),
      bronze,
    );
    underRobe.position.set(0, SB + 0.2, 0);
    underRobe.castShadow = true;
    underRobe.receiveShadow = true;
    sc.add(underRobe);

    // 外褂中层袍摆（略短、深铜色，层叠衣摆）
    const outerRobe = new THREE.Mesh(
      createDrapedRobeGeometry({
        height: 1.45,
        radiusBottom: 0.78,
        radiusTop: 0.48,
        flare: 1.5,
        flutes: 9,
        fluteDepth: 0.06,
        hemWave: 0.045,
        waveLobes: 4,
        phase: 1.8,
      }),
      bronzeDark,
    );
    outerRobe.position.set(0, SB + 0.88, 0);
    outerRobe.castShadow = true;
    outerRobe.receiveShadow = true;
    sc.add(outerRobe);

    // 上身袍身（自腰间收分至胸肩）
    addCylinder(sc, bronze, 0.48, 0.43, 0.8, 0, SB + 2.2, 0, 18);
    // 腰带 + 金带扣 + 垂绅（两侧前垂绅带，贴合外褂曲面）
    addCylinder(sc, bronzeDark, 0.475, 0.485, 0.16, 0, SB + 2.2, 0, 18);
    addBox(sc, gold, 0.17, 0.12, 0.08, 0, SB + 2.22, 0.47);
    for (const s of [-1, 1]) {
      const sashPts: Array<[number, number, number]> = [
        [s * 0.07, SB + 2.22, 0.47],
        [s * 0.1, SB + 1.55, 0.59],
        [s * 0.13, SB + 0.95, 0.745],
      ];
      for (let i = 0; i < sashPts.length - 1; i += 1) {
        const p0 = sashPts[i];
        const p1 = sashPts[i + 1];
        if (p0 && p1) addBeamBetween(sc, bronzeDark, p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], 0.05, 6);
      }
    }

    // 自然肩背与交领（右衽交领 + 内襟金缘细线）
    const shoulders = new THREE.Mesh(new THREE.SphereGeometry(0.44, 18, 12), bronze);
    shoulders.position.set(0, SB + 3.02, 0);
    shoulders.scale.set(1.55, 0.68, 0.82);
    shoulders.castShadow = true;
    sc.add(shoulders);
    const trapezius = new THREE.Mesh(new THREE.SphereGeometry(0.3, 14, 10), bronze);
    trapezius.position.set(0, SB + 3.14, -0.03);
    trapezius.scale.set(1.36, 0.55, 0.82);
    trapezius.castShadow = true;
    sc.add(trapezius);
    addBeamBetween(sc, bronzeDark, -0.25, SB + 3.24, 0.2, 0.06, SB + 2.58, 0.47, 0.05, 6);
    addBeamBetween(sc, bronzeDark, 0.25, SB + 3.24, 0.2, 0.02, SB + 2.76, 0.46, 0.045, 6);
    addBeamBetween(sc, gold, -0.205, SB + 3.2, 0.23, 0.075, SB + 2.62, 0.49, 0.016, 5);

    // 广袖揖礼双臂：肩 → 肘 → 胸前合拱，袖口金缘，宽袖垂摆
    for (const s of [-1, 1]) {
      addBeamBetween(sc, bronze, s * 0.52, SB + 2.96, 0.02, s * 0.56, SB + 2.46, 0.16, 0.2, 10);
      addBeamBetween(sc, bronze, s * 0.56, SB + 2.46, 0.16, s * 0.1, SB + 2.69, 0.5, 0.18, 10);
      // 袖口金缘
      addBeamBetween(sc, gold, s * 0.27, SB + 2.61, 0.42, s * 0.09, SB + 2.7, 0.585, 0.205, 10);
      // 宽袖垂摆（自肘前垂落的层次袖袋）
      const sleeveDrape = new THREE.Mesh(
        createDrapedRobeGeometry({
          height: 0.84,
          radiusBottom: 0.36,
          radiusTop: 0.2,
          flare: 1.35,
          flutes: 5,
          fluteDepth: 0.045,
          hemWave: 0.035,
          waveLobes: 3,
          radialSegments: 18,
          heightSegments: 6,
          phase: s > 0 ? 0.9 : 2.4,
        }),
        bronzeDark,
      );
      sleeveDrape.position.set(s * 0.38, SB + 1.78, 0.3);
      sleeveDrape.scale.set(0.68, 1, 1);
      sleeveDrape.rotation.y = s * 0.28;
      sleeveDrape.castShadow = true;
      sleeveDrape.receiveShadow = true;
      sc.add(sleeveDrape);
    }
    // 拱手（双手交叠藏于袖中，仅露指节团块）
    const claspedHands = new THREE.Mesh(new THREE.SphereGeometry(0.165, 12, 10), bronze);
    claspedHands.position.set(0, SB + 2.69, 0.66);
    claspedHands.scale.set(1.32, 0.86, 0.78);
    claspedHands.castShadow = true;
    sc.add(claspedHands);

    // 颈部与头部（自然比例）
    addCylinder(sc, bronze, 0.145, 0.17, 0.24, 0, SB + 3.26, 0.02, 14);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.26, 18, 14), bronze);
    head.position.set(0, SB + 3.66, 0.04);
    head.scale.set(0.9, 1.08, 0.95);
    head.castShadow = true;
    sc.add(head);
    // 双耳 / 鼻梁 / 长须 / 髭
    for (const s of [-1, 1]) {
      const ear = new THREE.Mesh(new THREE.SphereGeometry(0.05, 8, 6), bronze);
      ear.position.set(s * 0.225, SB + 3.64, 0.02);
      ear.scale.set(0.55, 1.3, 0.8);
      ear.castShadow = true;
      sc.add(ear);
    }
    const nose = new THREE.Mesh(new THREE.SphereGeometry(0.055, 8, 6), bronze);
    nose.position.set(0, SB + 3.62, 0.29);
    nose.scale.set(0.8, 1.5, 0.9);
    nose.castShadow = true;
    sc.add(nose);
    const beard = new THREE.Mesh(new THREE.ConeGeometry(0.15, 0.46, 10), bronzeDark);
    beard.position.set(0, SB + 3.28, 0.26);
    beard.rotation.x = Math.PI;
    beard.scale.set(1.1, 1, 0.55);
    beard.castShadow = true;
    sc.add(beard);
    for (const s of [-1, 1]) {
      addBeamBetween(sc, bronzeDark, s * 0.015, SB + 3.54, 0.285, s * 0.11, SB + 3.45, 0.26, 0.018, 5);
    }

    // 束发 + 学者进贤冠（冠座金箍 + 后倾冠身 + 帽正金饰 + 横贯金簪）
    const hair = new THREE.Mesh(new THREE.SphereGeometry(0.24, 16, 12), bronzeDark);
    hair.position.set(0, SB + 3.8, -0.04);
    hair.scale.set(1.0, 0.8, 1.0);
    hair.castShadow = true;
    sc.add(hair);
    addCylinder(sc, gold, 0.24, 0.25, 0.05, 0, SB + 3.83, -0.02, 16);
    addBox(sc, gold, 0.17, 0.12, 0.045, 0, SB + 3.835, 0.225);
    const crown = addCylinder(sc, bronzeDark, 0.17, 0.24, 0.3, 0, SB + 3.875, -0.03, 16);
    crown.rotation.x = -0.16;
    const hairpin = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.78, 8), gold);
    hairpin.position.set(0, SB + 4.02, -0.02);
    hairpin.rotation.z = Math.PI / 2;
    hairpin.castShadow = true;
    sc.add(hairpin);
    for (const s of [-1, 1]) {
      const knob = new THREE.Mesh(new THREE.SphereGeometry(0.05, 8, 6), gold);
      knob.position.set(s * 0.4, SB + 4.02, -0.02);
      knob.castShadow = true;
      sc.add(knob);
    }

    colliders.push(...rectColliders(sx, sz, 8.6, 8.2));
  }

  /* ---------------- 东西对称文化景墙柱廊 ---------------- */
  const wallTexts = ['孝贤文化', '芦衣顺母', '孝感动天', '孝德载物'];
  for (const side of [-1, 1]) {
    const wx = side * 40;
    const wall = new THREE.Group();
    wall.position.set(wx, 0, -2);
    content.add(wall);

    // 台基与基础线脚（台明顶面 TOP+0.5 与墙身、柱础底面齐平）
    addBox(wall, graniteDark, 2.35, 0.2, 34.4, 0, TOP - 0.12, 0);
    addBox(wall, graniteMid, 2.1, 0.5, 34, 0, TOP, 0);
    // 主墙体（浅米石）+ 墙裙
    addBox(wall, palette.standard('plaza-wall-stone', { color: 0xddcfc4, roughness: ROUGH, metalness: 0.02 }), 0.42, 2.8, 32.6, side * 0.25, TOP + 0.5, 0);
    addBox(wall, graniteWarm, 0.46, 0.5, 32.7, side * 0.25, TOP + 0.5, 0);
    // 墙顶压顶
    addBox(wall, graniteLight, 0.74, 0.18, 33.0, side * 0.25, TOP + 3.3, 0);
    addBox(wall, graniteDark, 0.86, 0.1, 33.2, side * 0.25, TOP + 3.48, 0);

    // 朱红柱列（每 4 m 一根，共 9 根）
    for (let i = 0; i < 9; i += 1) {
      const pz = -16 + i * 4;
      addBox(wall, graniteDark, 0.92, 0.16, 0.92, -side * 0.55, TOP + 0.5, pz);
      addCylinder(wall, stoneWhite, 0.36, 0.4, 0.24, -side * 0.55, TOP + 0.66, pz, 10);
      addCylinder(wall, vermilion, 0.23, 0.25, 3.66, -side * 0.55, TOP + 0.76, pz, 10);
      addCylinder(wall, gold, 0.27, 0.27, 0.08, -side * 0.55, TOP + 3.48, pz, 10);
      addBox(wall, gold, 0.56, 0.16, 0.56, -side * 0.55, TOP + 4.3, pz);
    }
    // 额枋与青绿彩画带（内侧柱列顶）
    addBox(wall, vermilionDark, 0.34, 0.46, 33.8, -side * 0.55, TOP + 3.86, 0);
    addBox(wall, paintedBeam, 0.06, 0.36, 33.2, -side * 0.75, TOP + 3.91, 0);
    // 补间斗拱（8 攒，坐于额枋顶面 TOP+4.32 承托檐口）
    for (let i = 0; i < 8; i += 1) {
      const zMid = -16 + i * 4 + 2;
      addBox(wall, gold, 0.4, 0.22, 0.4, -side * 0.55, TOP + 4.32, zMid);
      addBox(wall, vermilionDark, 0.86, 0.16, 0.24, -side * 0.55, TOP + 4.52, zMid);
      for (const bz of [-0.3, 0.3]) {
        addBox(wall, gold, 0.2, 0.14, 0.2, -side * 0.55, TOP + 4.68, zMid + bz);
      }
    }

    // 双坡瓦顶（沿 Z 向）
    const roofMat = roofTileWall;
    for (const dir of [-1, 1]) {
      const slab = new THREE.Mesh(new THREE.BoxGeometry(1.62, 0.14, 34.4), roofMat);
      slab.position.set(side * 0.25 + dir * 0.66, TOP + 4.95, 0);
      slab.rotation.z = -dir * 0.52;
      slab.castShadow = true;
      slab.receiveShadow = true;
      wall.add(slab);
    }
    addBox(wall, roofRidge, 0.28, 0.24, 34.6, side * 0.25, TOP + 5.32, 0);
    // 檐口金色装饰条 + 内侧檐下暖光灯槽
    for (const dir of [-1, 1]) {
      addBox(wall, gold, 0.08, 0.1, 34.3, side * 0.25 + dir * 1.32, TOP + 4.55, 0);
    }
    addBox(wall, uplightWarm, 0.08, 0.07, 33.8, -side * 1.04, TOP + 4.49, 0);
    // 檐口两端上翘翘角
    for (const end of [-1, 1]) {
      addBeamBetween(wall, roofRidge, side * 0.25, TOP + 5.14, end * 16.95, side * 0.25, TOP + 5.66, end * 18.25, 0.13, 6);
      const hornBead = new THREE.Mesh(new THREE.SphereGeometry(0.12, 8, 6), gold);
      hornBead.position.set(side * 0.25, TOP + 5.74, end * 18.34);
      wall.add(hornBead);
    }

    // 内侧面（朝向广场）景墙故事碑：厚体青石碑座自墙面整体前移并骑固于中柱与柱础之上。
    // 出挑深度 d（沿墙外法线 -side·x，d 越大越朝向广场）严格分层：
    //   青石座 d=-0.04–0.84 → 黑漆背板 d=0.84–0.89 → 金框四边条框 d=0.82–0.90（中空开口避让铭文）
    //   → 金字题字平面 d=0.915（＝黑漆背板前表面 0.89 + 2.5 cm，且位于金框前表面 0.90 之前 1.5 cm）。
    // 红柱外皮恒在 d=0.80，位于全部碑面层之后；金框开口(5.08×1.52)完全包住题字面(4.56×1.44)，零遮挡零共面。
    const faceRotationY = side > 0 ? -Math.PI / 2 : Math.PI / 2;
    // Wave 8：四方故事碑整体绕自身竖轴朝 Shot 03 英雄机位（世界 [23.4,14.2,33.8]）方向缓偏 7.5°：
    // 东墙（本地 side=+1，世界 z≈+39，原与镜头视线夹角约 81° 而严重透视压缩）偏转后题字横向
    // 投影宽度约 +70%，四碑均可读；西墙对称反向同偏 7.5°（略更正面且保持南北对称观感）。
    // 旋转轴取碑体中线（本地 x=-side·0.4，z=pz）：碑座底面 y 不变（仍稳落于柱础鼓墩顶面 1.26），
    // 碑背角略嵌入墙体（隐藏），碑背中线仍包住朱红柱身（柱轴线相对碑轴偏移仅 0.15 m < 半厚 0.44 m），
    // 碑面金框/碑文平面同步偏转，相邻碑座端距仍 ≥ 2.6 m；景墙碰撞线相应外移至碑面最前缘之外。
    const steleCant = side * THREE.MathUtils.degToRad(7.5);
    wallTexts.forEach((text, index) => {
      const pz = -12 + index * 8;
      const stele = new THREE.Group();
      stele.position.set(-side * 0.4, 0, pz);
      stele.rotation.y = steleCant;
      wall.add(stele);
      // 青石碑座（后背抵墙面、底缘落于柱础鼓墩顶面 1.26、前表面 d=0.84）
      addBox(stele, graniteDark, 0.88, 2.06, 5.24, 0, TOP + 0.9, 0);
      // 黑漆背板（嵌于金框开口内，前表面 d=0.89；y 1.56–3.04，z ±2.52）
      addBox(stele, plaqueBlack, 0.05, 1.48, 5.04, -side * 0.465, TOP + 1.2, 0);
      // 金框四边条框（d 0.82–0.90；开口 5.08 × 1.52，仅共享棱边无重叠面）
      addBox(stele, gold, 0.08, 0.14, 5.36, -side * 0.46, TOP + 2.7, 0); // 上枋 y 3.06–3.20
      addBox(stele, gold, 0.08, 0.14, 5.36, -side * 0.46, TOP + 1.04, 0); // 下枋 y 1.40–1.54
      for (const end of [-1, 1]) {
        addBox(stele, gold, 0.08, 1.52, 0.14, -side * 0.46, TOP + 1.18, end * 2.61); // 竖枋 y 1.54–3.06，z ±2.54–2.68
      }
      // 金字题字平面：yCenter 2.30（y 1.58–3.02，背板内），z ±2.28（背板内），d=0.915（凸出背板 +2.5 cm），法线朝广场
      addPlaqueText(
        stele,
        text,
        4.56,
        1.44,
        -side * 0.515,
        TOP + 1.94,
        0,
        faceRotationY,
        {
          background: 'transparent',
          color: '#f2d27c',
          padding: 12,
          letterSpacing: 12,
          fontFamily: '"Kaiti SC", "STKaiti", "KaiTi", "Songti SC", serif',
          fallbackColor: PALETTE.gold,
          emissive: 0xffc86a,
          emissiveIntensity: 0.3,
        },
        PLAQUE_GLOW,
      );
      // 碑额上下暖色灯槽（贴石座前表面 d=0.84，位于金框之外的上下石枋面上，不进入题字 XY 投影）
      for (const wy of [TOP + 2.85, TOP + 0.92]) {
        addBox(stele, gold, 0.06, 0.1, 5.0, -side * 0.47, wy, 0);
        addBox(stele, uplightWarm, 0.04, 0.05, 4.72, -side * 0.505, wy + 0.025, 0);
      }
    });

    // 碰撞：景墙沿内侧一条线段（外移至偏转后碑面/碑座最前缘之外，最前角 d≈1.21 m）
    colliders.push(segment(wx - side * 1.25, -19, wx - side * 1.25, 15));
  }

  /* ---------------- 玉兰灯（对称布置） ---------------- */
  // 注：前庭中轴两侧首对玉兰灯由 (±11.5, 13.5) 外移至 (±17, 15)，
  // 避开 Shot 03 英雄机位（世界 [22,14,26] → [68,8,0]）望向「孝贤阁」匾额的视线。
  // Wave 8：东侧 (+17, 15)（世界 45, 17）恰好落在 Shot 03 机位 [23.4,14.2,33.8] → 孝贤阁中心
  // (68, 0) 的视线正中，灯球组遮住阁体右侧台阶/柱础；将其沿景墙方向横移至 (28, 17)
  // （世界 43, 28）开阔铺装湾区：灯头屏幕投影移至 px≈(778,329)–(762,514)（阁体轮廓右缘 719 px 之外
  // ≥ 20 px），与东南访客环线净距 4.1 m、与西侧大花坛碰撞外缘净距 1.6 m，匾额与左缘均不受影响。
  // Wave 9（QA-2 P2-5）：北侧景墙前玉兰灯 (-30, 0)（世界 60, −30）灯球组原投影 px≈363–387 × 238–253，
  // 压在「芦衣顺母」碑左缘（369–402 px）上方；沿景墙方向（content lz 0 → +2.6 m，即世界 x 60 → 57.4）
  // 平移 2.6 m 至 (2·3) 与 (3·4) 两碑之间的墙柱开间：灯球组投影 344–368 px 居中于碑间净空（351–369 px），
  // 零遮挡碑文/碑框；该灯无碰撞体（玉兰灯不产生 collider），场坪无其他设施，碰撞体计数不变。
  const lampPositions: Array<[number, number]> = [
    [-17, 15],
    [28, 17],
    [-11.5, 38],
    [11.5, 38],
    [-24, 40],
    [24, 40],
    [-24, -34],
    [24, -34],
    [-30, 2.6],
    [30, 0],
    [-30, -20],
    [30, -20],
  ];
  for (const [lx, lz] of lampPositions) {
    constructMagnoliaLamp(lx, lz);
  }

  function constructMagnoliaLamp(x: number, z: number): void {
    const lamp = new THREE.Group();
    lamp.position.set(x, TOP, z);
    content.add(lamp);
    // 分层花岗岩基座 + 金箍
    addCylinder(lamp, graniteDark, 0.66, 0.76, 0.2, 0, 0, 0, 12);
    addCylinder(lamp, graniteLight, 0.46, 0.56, 0.22, 0, 0.2, 0, 12);
    addCylinder(lamp, graniteMid, 0.32, 0.4, 0.2, 0, 0.42, 0, 12);
    addCylinder(lamp, gold, 0.22, 0.26, 0.12, 0, 0.62, 0, 12);
    // 灯杆（微收分）
    addCylinder(lamp, lampMetal, 0.085, 0.15, 7.6, 0, 0.74, 0, 10);
    // 灯杆装饰金箍
    for (const ringY of [2.6, 5.1, 7.0]) {
      addCylinder(lamp, gold, 0.15, 0.17, 0.1, 0, ringY, 0, 10);
    }
    // 顶部主灯球：玉兰花瓣托 + 暖光托环 + 灯球 + 宝珠顶
    addCylinder(lamp, gold, 0.52, 0.3, 0.26, 0, 8.08, 0, 12);
    addCylinder(lamp, uplightWarm, 0.3, 0.34, 0.09, 0, 7.99, 0, 12);
    const topOrb = new THREE.Mesh(new THREE.SphereGeometry(0.52, 14, 12), lampGlow);
    topOrb.position.set(0, 8.86, 0);
    topOrb.castShadow = true;
    lamp.add(topOrb);
    const finial = new THREE.Mesh(new THREE.SphereGeometry(0.13, 8, 6), gold);
    finial.position.set(0, 9.46, 0);
    finial.castShadow = true;
    lamp.add(finial);
    addCylinder(lamp, gold, 0.02, 0.06, 0.32, 0, 9.56, 0, 6);
    // 四臂玉兰灯：弯臂 + 花瓣托 + 副灯球
    for (let i = 0; i < 4; i += 1) {
      const angle = (i * Math.PI) / 2 + Math.PI / 4;
      const dx = Math.sin(angle);
      const dz = Math.cos(angle);
      addBeamBetween(lamp, lampMetal, 0, 7.22, 0, dx * 0.56, 7.7, dz * 0.56, 0.05, 6);
      addBeamBetween(lamp, lampMetal, dx * 0.56, 7.7, dz * 0.56, dx * 1.2, 7.72, dz * 1.2, 0.045, 6);
      // 玉兰花瓣托 + 暖光托环
      addCylinder(lamp, gold, 0.32, 0.16, 0.24, dx * 1.18, 7.44, dz * 1.18, 10);
      addCylinder(lamp, uplightWarm, 0.2, 0.16, 0.08, dx * 1.18, 7.37, dz * 1.18, 10);
      const orb = new THREE.Mesh(new THREE.SphereGeometry(0.38, 12, 10), lampGlow);
      orb.position.set(dx * 1.18, 7.88, dz * 1.18);
      orb.castShadow = true;
      lamp.add(orb);
    }
  }

  /* ---------------- 对称花坛树池 ---------------- */
  const planterPositions: Array<[number, number]> = [
    [-27, 22],
    [27, 22],
    [-30, -28],
    [30, -28],
    [-17, -36],
    [17, -36],
  ];
  for (const [px, pz] of planterPositions) {
    constructPlanter(px, pz);
    colliders.push(...rectColliders(px, pz, 9.8, 6.8));
  }

  /** 层叠松冠：树干 + 4 层递减半径的针叶叶片簇。 */
  function constructPine(parent: THREE.Object3D, x: number, yBase: number, z: number, height: number, seed: number): void {
    addCylinder(parent, trunk, 0.1, 0.2, height * 0.5, x, yBase, z, 8);
    const tiers = 4;
    for (let i = 0; i < tiers; i += 1) {
      const t = i / (tiers - 1);
      const tierY = yBase + height * (0.34 + t * 0.56);
      const radius = 1.28 - t * 0.9;
      addFoliageCluster(parent, pineCard, x, tierY, z, { radius, cards: 2, seed: seed + i * 31 });
    }
  }

  function constructPlanter(x: number, z: number): void {
    const planter = new THREE.Group();
    planter.position.set(x, TOP, z);
    content.add(planter);
    // 花岗岩池壁 + 压顶石 + 四角角柱
    addBox(planter, graniteMid, 9.3, 0.2, 6.3, 0, 0, 0);
    addBox(planter, graniteLight, 9.0, 0.46, 6.0, 0, 0.2, 0);
    addBox(planter, graniteWarm, 9.16, 0.12, 6.16, 0, 0.66, 0);
    for (const cx of [-1, 1]) {
      for (const cz of [-1, 1]) {
        addBox(planter, graniteDark, 0.36, 0.86, 0.36, cx * 4.45, 0, cz * 2.95);
      }
    }
    addBox(planter, soil, 8.3, 0.14, 5.3, 0, 0.56, 0);
    // 四周修剪绿篱（写实黄杨叶贴图）+ 顶部修边
    for (const side of [-1, 1]) {
      addBox(planter, hedge, 7.8, 0.52, 0.6, 0, 0.68, side * 2.26);
      addBox(planter, hedgeTop, 7.6, 0.14, 0.46, 0, 1.2, side * 2.26);
      addBox(planter, hedge, 0.6, 0.52, 3.4, side * 3.5, 0.68, 0);
      addBox(planter, hedgeTop, 0.46, 0.14, 3.2, side * 3.5, 1.2, 0);
    }
    // 阔叶乔木 + 油松组合（深绿叶片簇，修正泛白偏灰）
    addCylinder(planter, trunk, 0.15, 0.26, 2.8, -2.2, 0.66, 0.1, 8);
    const seedBase = Math.round((x + 40) * 7 + (z + 40) * 3);
    addFoliageCluster(planter, foliageCard, -2.2, 3.85, 0.1, { radius: 1.55, cards: 3, seed: seedBase });
    addFoliageCluster(planter, foliageCard, -2.9, 3.2, 0.45, { radius: 1.02, cards: 2, seed: seedBase + 11 });
    addFoliageCluster(planter, foliageCard, -1.5, 3.35, -0.35, { radius: 1.06, cards: 2, seed: seedBase + 23 });
    constructPine(planter, 2.05, 0.66, 0.05, 4.65, seedBase + 37);
    // 林下黄杨灌木球
    for (const [bx, bz] of [
      [-3.0, -1.55],
      [0.2, -1.75],
      [3.0, 1.5],
    ] as const) {
      addFoliageCluster(planter, pineCard, bx, 0.98, bz, { radius: 0.52, cards: 2, seed: seedBase + Math.round((bx + 4) * 13 + (bz + 3) * 7) });
    }
    // 花境：红 / 黄 / 紫 / 粉花卉成丛点缀
    const flowerMats = [flowerRed, flowerYellow, flowerPurple, flowerPink];
    for (let i = 0; i < 26; i += 1) {
      const fmat = flowerMats[i % flowerMats.length] ?? flowerRed;
      const fx = -3.25 + ((i * 1.13) % 6.5);
      const fz = 0.75 + (i % 2 === 0 ? 0.72 : -0.66) + (((i * 0.71) % 1.1) - 0.5) * 0.5;
      const flower = new THREE.Mesh(new THREE.SphereGeometry(0.14 + (i % 3) * 0.03, 6, 5), fmat);
      // 花头压低贴合种植土面（土壤顶 0.70），避免花球悬空
      flower.position.set(fx, 0.82 + (i % 4) * 0.035, fz);
      flower.castShadow = true;
      planter.add(flower);
    }
    // 花境底叶（低矮叶片簇）
    for (let i = 0; i < 5; i += 1) {
      const fx = -2.8 + i * 1.4;
      addFoliageCluster(planter, foliageCard, fx, 0.82, i % 2 === 0 ? 1.15 : -1.1, { radius: 0.45, cards: 2, seed: seedBase + 90 + i });
    }
  }

  /* ---------------- 石凳（中轴两侧点缀） ---------------- */
  for (const [bx, bz] of [
    [-7.2, 30],
    [7.2, 30],
    [-7.2, 14],
    [7.2, 14],
  ] as const) {
    const benchYaw = 0.12;
    addBox(content, graniteLight, 2.6, 0.14, 0.62, bx, TOP + 0.42, bz, benchYaw);
    addBox(content, graniteWarm, 2.3, 0.03, 0.44, bx, TOP + 0.56, bz, benchYaw);
    // 凳腿随凳面同角旋转并落在对应位置，避免斜凳腿错出凳面边缘
    for (const s of [-1, 1]) {
      addBox(
        content,
        graniteMid,
        0.38,
        0.42,
        0.52,
        bx + s * 0.85 * Math.cos(benchYaw),
        TOP,
        bz - s * 0.85 * Math.sin(benchYaw),
        benchYaw,
      );
    }
  }

  /* ---------------- 南前庭对称花坛与雕花石凳（避开广场访客漫步环线） ---------------- */
  /**
   * 前庭石砌花坛：三层花岗岩池体（基座线脚 / 束腰雕带 / 压顶石）+ 雕花角柱莲珠 +
   * 有机层叠多卡片绿篱 / 阔叶丛 / 季相花团（全部为 alphaTest 叶片卡片簇，无任何球状/多面体几何绿植）。
   */
  function constructForecourtPlanter(x: number, z: number, sizeX: number, sizeZ: number, seed: number): void {
    const planter = new THREE.Group();
    planter.position.set(x, TOP, z);
    content.add(planter);
    const hx = sizeX / 2;
    const hz = sizeZ / 2;
    const large = sizeX >= 5;
    // 基础线脚 / 池壁 / 束腰雕带 / 压顶石
    addBox(planter, graniteDark, sizeX + 0.34, 0.14, sizeZ + 0.34, 0, 0, 0);
    addBox(planter, graniteLight, sizeX, 0.5, sizeZ, 0, 0.14, 0);
    addBox(planter, graniteMid, sizeX + 0.06, 0.13, sizeZ + 0.06, 0, 0.33, 0);
    addBox(planter, graniteWarm, sizeX + 0.2, 0.1, sizeZ + 0.2, 0, 0.64, 0);
    // 四角雕花角柱 + 柱帽 + 莲珠石顶
    for (const cx of [-1, 1]) {
      for (const cz of [-1, 1]) {
        const px = cx * (hx + 0.04);
        const pz = cz * (hz + 0.04);
        addBox(planter, graniteDark, 0.36, 0.74, 0.36, px, 0, pz);
        addBox(planter, graniteWarm, 0.44, 0.1, 0.44, px, 0.74, pz);
        const bud = new THREE.Mesh(new THREE.SphereGeometry(0.13, 10, 8), stoneWhite);
        bud.position.set(px, 0.97, pz);
        bud.scale.set(1, 1.15, 1);
        bud.castShadow = true;
        planter.add(bud);
      }
    }
    // 种植土（压顶石内侧下沉 8 cm）
    addBox(planter, soil, sizeX - 0.46, 0.12, sizeZ - 0.46, 0, 0.54, 0);

    // 池沿黄杨镶边：沿四边内缩 0.5 m 一圈深绿叶片卡簇
    const innerX = hx - 0.5;
    const innerZ = hz - 0.5;
    const edgePoints: Array<[number, number]> = [];
    const stepsX = Math.max(2, Math.round(innerX / 0.62));
    const stepsZ = Math.max(2, Math.round(innerZ / 0.62));
    for (let i = 0; i <= stepsX; i += 1) {
      const px = -innerX + (2 * innerX * i) / stepsX;
      edgePoints.push([px, innerZ], [px, -innerZ]);
    }
    for (let i = 1; i < stepsZ; i += 1) {
      const pz = -innerZ + (2 * innerZ * i) / stepsZ;
      edgePoints.push([innerX, pz], [-innerX, pz]);
    }
    const edgeRadius = large ? 0.46 : 0.4;
    edgePoints.forEach(([px, pz], i) => {
      addFoliageCluster(planter, pineCard, px, 0.97, pz, { radius: edgeRadius, cards: 2, seed: seed + 13 * i });
    });
    // 中层阔叶花叶丛（错落半径，形成起伏层次）
    const midCount = large ? 4 : 3;
    for (let i = 0; i < midCount; i += 1) {
      const t = i / (midCount - 1);
      const px = -innerX + 0.5 + (2 * innerX - 1.0) * t;
      const pz = (i % 2 === 0 ? 1 : -1) * innerZ * 0.34;
      const radius = (large ? 0.56 : 0.46) + (i % 2) * 0.07;
      addFoliageCluster(planter, foliageCard, px, large ? 1.08 : 1.03, pz, { radius, cards: 2, seed: seed + 101 + i * 17 });
    }
    // 季相花团：朱绯 / 金橙交替环绕簇生（叶片卡片材质，非几何球体）
    const blooms: THREE.Material[] = [bloomCrimson, bloomGold];
    const bloomCount = large ? 7 : 5;
    const ringX = Math.max(0.42, innerX - 0.58);
    const ringZ = Math.max(0.42, innerZ - 0.54);
    for (let i = 0; i < bloomCount; i += 1) {
      const a = (i / bloomCount) * Math.PI * 2 + seed * 0.37;
      const radius = (large ? 0.34 : 0.3) + (i % 3) * 0.045;
      const mat = blooms[i % blooms.length] ?? bloomCrimson;
      addFoliageCluster(planter, mat, Math.cos(a) * ringX * 0.86, large ? 1.12 : 1.07, Math.sin(a) * ringZ * 0.86, {
        radius,
        cards: 2,
        seed: seed + 211 + i * 29,
      });
    }
    // 丛心主景：阔叶丛 + 顶花团（控制总高 ≤ 1.85 m，保持对孝贤阁斗拱与雕像须弥座的通透视线）
    addFoliageCluster(planter, foliageCard, 0, large ? 1.18 : 1.1, 0, { radius: large ? 0.62 : 0.5, cards: 3, seed: seed + 307 });
    addFoliageCluster(planter, bloomCrimson, 0.14, large ? 1.28 : 1.17, -0.1, { radius: large ? 0.36 : 0.3, cards: 2, seed: seed + 331 });
  }

  /**
   * 前庭雕花石凳：须弥座石基 + 双鼓形石墩（束腰石箍）+ 卷云石牙子 + 斜边座面石板 + 温润石面嵌板。
   * yaw 为长轴方向（0 = 长轴沿本地 x；π/2 = 长轴沿本地 z）。凳面顶 = TOP + 0.76 m。
   */
  function constructCarvedStoneBench(x: number, z: number, yaw: number): void {
    const bench = new THREE.Group();
    bench.position.set(x, TOP, z);
    bench.rotation.y = yaw;
    content.add(bench);
    // 石基座
    addBox(bench, graniteDark, 2.72, 0.08, 0.92, 0, 0, 0);
    // 双鼓形石墩 + 束腰石箍
    for (const sx of [-1, 1]) {
      addCylinder(bench, graniteMid, 0.25, 0.29, 0.5, sx * 0.86, 0.08, 0, 14);
      addCylinder(bench, graniteWarm, 0.3, 0.3, 0.08, sx * 0.86, 0.29, 0, 14);
    }
    // 卷云石牙子（座面下两端雕花托木 + 端头卷云块）
    for (const sx of [-1, 1]) {
      addBox(bench, graniteWarm, 0.22, 0.16, 0.56, sx * 1.06, 0.42, 0);
      addBox(bench, graniteLight, 0.12, 0.1, 0.62, sx * 1.16, 0.5, 0);
    }
    // 座面石板（微挑）+ 石面嵌板
    addBox(bench, graniteLight, 2.48, 0.15, 0.7, 0, 0.58, 0);
    addBox(bench, graniteWarm, 2.38, 0.03, 0.6, 0, 0.73, 0);
  }

  // 布局：南北镜像对称（本地 lx=world z，lz=60-world x）。
  // Slot 1 广场访客环线在本地坐标的包络矩形：
  //   西南环线 lx∈[16.2,35.2] lz∈[28.6,44.2]；东南环线 lx∈[20.0,33.4] lz∈[2.8,16.8]。
  // 以下 4 组花坛/石凳的碰撞矩形与两条环线包络完全不相交，且与环线折线最小净距 ≥ 3.1 m。
  // ★ 南前庭「孝」主徽章（6.0 m 直径，石环外半径 3.00 m）位于本地 (18.7, 27.8) → 世界中心 (32.2, 18.7)，
  //   占用世界 x[29.05, 35.35] × z[15.55, 21.85]；与既有大花坛/石凳/新花坛均保持 ≥ 1.44 m 净距。
  //   原③方形花坛已由 (15.0, 23.8) 后移至 (11.6, 21.6)（世界 (38.4, ±11.6)）让出徽章位。
  //   西南访客环线原拐角本地 (21.2, 28.6)（世界 (31.4, 21.2)）距徽章中心仅 2.63 m，位于石环内；
  //   Slot 1 需将该拐角外移至本地 (21.5, 32.0)（世界 (28.0, 21.5)，距徽章中心 5.05 m）绕行。
  for (const side of [-1, 1]) {
    // ① 柱廊西端外侧中型花坛（5.2 × 3.8 m）——位于两条环线之间的空档，正对南/北柱廊西端
    constructForecourtPlanter(side * 36.8, 19.6, 5.2, 3.8, side > 0 ? 811 : 823);
    colliders.push(...rectColliders(side * 36.8, 19.6, 5.9, 4.5));
    // ② 柱廊端头雕花石凳（长轴沿本地 x，面向广场；位于双层台地内侧，避让柱廊与绿篱）
    constructCarvedStoneBench(side * 42.2, 17.8, 0);
    colliders.push(...rectColliders(side * 42.2, 17.8, 2.95, 1.15));
    // ③ 中轴侧方形花坛（4.4 × 4.4 m）——后移至闵子骞雕像东南侧（本地 (11.6, 21.6)），
    //    把南前庭中央让给 6.0 m「孝」主徽章（与徽章石环净距 3.09 m）
    constructForecourtPlanter(side * 11.6, 21.6, 4.4, 4.4, side > 0 ? 829 : 839);
    colliders.push(...rectColliders(side * 11.6, 21.6, 5.0, 5.0));
    // ④ 中轴侧雕花石凳（长轴沿本地 z，位于主徽章西侧，与徽章石环净距 1.44 m）
    constructCarvedStoneBench(side * 13.8, 29.0, Math.PI / 2);
    colliders.push(...rectColliders(side * 13.8, 29.0, 1.15, 2.95));
  }

  // ⑤ 西南角（Shot 03 左下前景空白铺装三角区）景石花坛 + 雕花石凳：
  //    花坛中心本地 (9.2, 33.6)（世界 26.4, 9.2），3.6×3.6 m；石凳本地 (13.5, 34.6)（世界 25.4, 13.5），
  //    yaw 0.55 rad 使凳面长轴横向迎向 Shot 03 机位。屏幕投影：花坛底座 px≈60–230 × 530–633，
  //    石凳 px≈95–204 × 632–657（距左缘 ≥ 60 px、距底缘 ≥ 63 px，无出画裁切）。
  //    与既有石凳 (7.2,30) 净距 1.17 m、与雕花石凳④ (13.8,29) 净距 ≥ 3.4 m、
  //    与 6.0 m「孝」主徽章石环（中心 (18.7,27.8)、外径 3.15 m）净距 ≥ 4.0 m，
  //    与西南访客环线净距：花坛 ≥ 5.2 m、石凳 ≥ 1.9 m（含行人 0.32 m 横向微偏移仍 ≥ 1.6 m）。
  constructForecourtPlanter(9.2, 33.6, 3.6, 3.6, 853);
  colliders.push(...rectColliders(9.2, 33.6, 4.2, 4.2));
  constructCarvedStoneBench(13.5, 34.6, 0.55);
  colliders.push(...rectColliders(13.5, 34.6, 2.95, 2.3));

  /* ---------------- Wave 10（QA-2 P2-4）：Shot 03 下缘前庭进路补景（0 新增碰撞体 / 0 新增网格） ---------------- */
  /**
   * 南前庭低矮雕花暖花岗岩路缘石带（balustrade accent strip）：
   * 双层基座（graniteDark 0.10 高）→ 暖石束腰（graniteWarm）→ 暗石内嵌雕带（graniteDark）→
   * 压顶石（graniteLight，顶高 0.335）+ 顶面收边条；两端/中段立低矮莲珠小望柱
   * （须弥座 + 束腰 + 暗石箍 + 压顶石 + stoneWhite 莲珠顶，总高约 1.15 m）。
   * 仅用既有石材材质（全部并入既有顶点色合批桶），不注册碰撞体；低矮通透，不遮挡行人与「孝」主徽章。
   */
  function constructForecourtKerb(cx: number, cz: number, length: number, yaw: number, posts: readonly number[]): void {
    const kerb = new THREE.Group();
    kerb.position.set(cx, TOP, cz);
    kerb.rotation.y = yaw;
    content.add(kerb);
    addBox(kerb, graniteDark, length, 0.1, 0.52, 0, 0, 0);
    addBox(kerb, graniteWarm, length - 0.16, 0.16, 0.36, 0, 0.1, 0);
    addBox(kerb, graniteDark, length - 0.56, 0.055, 0.39, 0, 0.16, 0);
    addBox(kerb, graniteLight, length - 0.08, 0.075, 0.48, 0, 0.26, 0);
    addBox(kerb, graniteWarm, length - 0.24, 0.03, 0.38, 0, 0.335, 0);
    for (const t of posts) {
      const px = t * (length / 2 - 0.26);
      addBox(kerb, graniteDark, 0.48, 0.12, 0.48, px, 0, 0);
      addBox(kerb, graniteWarm, 0.36, 0.3, 0.36, px, 0.12, 0);
      addBox(kerb, graniteDark, 0.42, 0.05, 0.42, px, 0.42, 0);
      addBox(kerb, graniteLight, 0.44, 0.07, 0.44, px, 0.47, 0);
      const bud = new THREE.Mesh(new THREE.SphereGeometry(0.12, 10, 8), stoneWhite);
      bud.position.set(px, 0.66, 0);
      bud.scale.set(1, 1.18, 1);
      bud.castShadow = true;
      bud.receiveShadow = true;
      kerb.add(bud);
    }
  }

  /**
   * 传统青铜香炉 / 花缸石须弥座（前庭进路两侧成对点缀）：
   * 花岗岩须弥座（基座 / 束腰 / 八角鼓墩 / 承露盘）+ 包浆青铜三足鼎炉
   * （三鼎足 / 炉腹 / 金箍 / 炉沿 / 双立耳与金耳帽）+ 炉口红叶花团
   * （既有 bloomCrimson / bloomGold / foliageCard 叶片卡片簇，并入既有图集桶）。
   * 坐落于下缘前景空白铺装，不注册碰撞体。
   */
  function constructFloralUrnPedestal(cx: number, cz: number, seed: number): void {
    const ped = new THREE.Group();
    ped.position.set(cx, TOP, cz);
    content.add(ped);
    // 花岗岩须弥座（下枋 / 束腰 / 上枋 / 八角鼓墩 / 承露盘）
    addBox(ped, graniteDark, 0.94, 0.14, 0.94, 0, 0, 0);
    addBox(ped, graniteLight, 0.8, 0.12, 0.8, 0, 0.14, 0);
    addBox(ped, graniteWarm, 0.64, 0.1, 0.64, 0, 0.26, 0);
    addBox(ped, graniteMid, 0.56, 0.06, 0.56, 0, 0.36, 0);
    addCylinder(ped, graniteLight, 0.3, 0.37, 0.5, 0, 0.42, 0, 10);
    addCylinder(ped, graniteDark, 0.34, 0.34, 0.05, 0, 0.62, 0, 12);
    addCylinder(ped, graniteWarm, 0.44, 0.34, 0.1, 0, 0.92, 0, 12).rotation.y = Math.PI / 8;
    addCylinder(ped, graniteLight, 0.48, 0.48, 0.06, 0, 1.02, 0, 12);
    // 包浆青铜三足香炉：鼎足 + 炉腹 + 金箍 + 炉沿 + 双立耳
    for (let k = 0; k < 3; k += 1) {
      const a = (k / 3) * Math.PI * 2 + 0.5;
      addCylinder(ped, bronzeDark, 0.085, 0.06, 0.18, Math.sin(a) * 0.28, 1.06, Math.cos(a) * 0.28, 8);
    }
    addCylinder(ped, bronze, 0.5, 0.34, 0.42, 0, 1.24, 0, 16);
    addCylinder(ped, gold, 0.53, 0.53, 0.035, 0, 1.62, 0, 16);
    addCylinder(ped, bronzeDark, 0.54, 0.54, 0.07, 0, 1.655, 0, 16);
    for (const s of [-1, 1]) {
      addBox(ped, bronzeDark, 0.09, 0.3, 0.16, s * 0.54, 1.36, 0);
      addBox(ped, gold, 0.12, 0.055, 0.18, s * 0.54, 1.62, 0);
    }
    // 炉口花丛：深绿叶片球 + 绯红 / 金橙花团（沿用既有叶片卡片材质与图集桶）
    addFoliageCluster(ped, foliageCard, 0, 1.94, 0, { radius: 0.46, cards: 3, seed });
    addFoliageCluster(ped, bloomCrimson, 0.17, 2.06, 0.12, { radius: 0.3, cards: 2, seed: seed + 11 });
    addFoliageCluster(ped, bloomGold, -0.18, 2.0, -0.1, { radius: 0.27, cards: 2, seed: seed + 23 });
    addFoliageCluster(ped, bloomCrimson, 0.02, 2.18, -0.16, { radius: 0.23, cards: 2, seed: seed + 37 });
  }

  // 成对青铜香炉石须弥座（前庭进路两侧）：本地 (15.2, 32.2) 与 (33.0, 23.6)；
  // 屏幕投影约 px 251–281 × 545–632 与 px 846–886 × 606–690，落入下缘空白铺装；
  // 距「孝」主徽章嵌地环外缘 ≥ 0.6 m、距访客环线 ≥ 3.4 m、距花坛/石凳碰撞体 ≥ 0.5 m。
  constructFloralUrnPedestal(15.2, 32.2, 2017);
  constructFloralUrnPedestal(33.0, 23.6, 2029);
  // 低矮雕花暖花岗岩路缘石带：
  //  K1：27×22 大花坛前缘（本地 lz=26.5，lx 23.6→29.2，5.6 m，三望柱）——距花坛碰撞外缘 0.86 m、主徽章外环 0.9 m；
  //  K2：① 号花坛前缘（本地 lz=22.7，lx 34.2→36.8，2.6 m，两端望柱）——距花坛碰撞外缘 0.51 m、紧邻香炉底座右侧。
  constructForecourtKerb(26.4, 26.5, 5.6, 0, [-1, 0, 1]);
  constructForecourtKerb(35.5, 22.7, 2.6, 0, [-1, 1]);

  // 广场中央地面装饰圆环（孝贤徽记）
  const medallionPieces: THREE.Mesh[] = [
    addCylinder(content, graniteDark, 4.72, 4.72, 0.02, 0, TOP + 0.032, 4, 32),
    addCylinder(content, graniteWarm, 4.45, 4.45, 0.02, 0, TOP + 0.05, 4, 32),
    addCylinder(content, gold, 4.58, 4.58, 0.016, 0, TOP + 0.045, 4, 32),
    addCylinder(content, graniteMid, 2.15, 2.15, 0.02, 0, TOP + 0.055, 4, 24),
    addCylinder(content, gold, 1.45, 1.45, 0.02, 0, TOP + 0.06, 4, 24),
  ];
  for (const piece of medallionPieces) {
    piece.castShadow = false;
    piece.receiveShadow = true;
    piece.userData.preserveShadows = true;
  }
  for (let k = 0; k < 8; k += 1) {
    const a = (k * Math.PI) / 4;
    const marker = addBox(content, gold, 0.48, 0.024, 0.48, Math.sin(a) * 3.4, TOP + 0.05, 4 + Math.cos(a) * 3.4, a + Math.PI / 4);
    marker.castShadow = false;
    marker.userData.preserveShadows = true;
  }

  // 广场南北入口石牌坊式标识柱
  for (const dir of [-1, 1]) {
    const z = dir * 50.4;
    for (const side of [-1, 1]) {
      const pillar = new THREE.Group();
      pillar.position.set(side * 12.5, 0, z);
      content.add(pillar);
      addBox(pillar, graniteDark, 1.56, 0.24, 1.56, 0, TOP, 0);
      addBox(pillar, graniteWarm, 1.1, 3.2, 1.1, 0, TOP + 0.24, 0);
      addBox(pillar, gold, 1.18, 0.08, 1.18, 0, TOP + 1.92, 0);
      addBox(pillar, graniteLight, 1.4, 0.3, 1.4, 0, TOP + 3.4, 0);
      addBox(pillar, uplightWarm, 1.46, 0.05, 1.46, 0, TOP + 3.35, 0);
      const cap = new THREE.Mesh(new THREE.SphereGeometry(0.34, 10, 8), gold);
      cap.position.set(0, TOP + 4.05, 0);
      cap.castShadow = true;
      pillar.add(cap);
      colliders.push(...rectColliders(side * 12.5, z, 1.3, 1.3));
    }
  }

  /* ---------------- 广场外围雕花石望柱（莲蕾头石墩） ---------------- */
  function constructOrnamentalBollard(parent: THREE.Object3D, x: number, z: number, yBase: number): void {
    addBox(parent, graniteDark, 0.56, 0.16, 0.56, x, yBase, z, Math.PI / 4);
    addCylinder(parent, graniteLight, 0.25, 0.3, 0.14, x, yBase + 0.16, z, 10);
    addCylinder(parent, graniteMid, 0.16, 0.21, 0.56, x, yBase + 0.3, z, 10);
    addCylinder(parent, graniteWarm, 0.24, 0.2, 0.1, x, yBase + 0.86, z, 10);
    const bud = new THREE.Mesh(new THREE.SphereGeometry(0.19, 10, 8), stoneWhite);
    bud.position.set(x, yBase + 1.1, z);
    bud.scale.set(1, 1.18, 1);
    bud.castShadow = true;
    bud.receiveShadow = true;
    parent.add(bud);
  }
  // 东西两侧列柱（x = ±52.1）
  for (const side of [-1, 1]) {
    for (let i = 0; i < 13; i += 1) {
      constructOrnamentalBollard(content, side * 52.1, -45 + i * 7.5, TOP);
    }
  }
  // 南北两侧列柱（z = ±48.55，中轴入口 |x| < 18 留空）
  for (const dir of [-1, 1]) {
    for (const side of [-1, 1]) {
      for (const x of [20, 26, 32, 38, 44, 50]) {
        constructOrnamentalBollard(content, side * x, dir * 48.55, TOP);
      }
    }
  }

  /* ---------------- 广场外围深绿黄杨绿篱与落叶乔木 ---------------- */
  const hedgeRuns: Array<[number, number, number, number]> = [
    // 南北外缘（中轴入口预留 20 m 缺口）
    [-27, 47.6, 34, 0.9],
    [27, 47.6, 34, 0.9],
    [-27, -47.6, 34, 0.9],
    [27, -47.6, 34, 0.9],
    // 东西外缘（中段留通道）
    [-46.6, 24, 0.9, 34],
    [-46.6, -24, 0.9, 34],
    [46.6, 24, 0.9, 34],
    [46.6, -24, 0.9, 34],
  ];
  for (const [hx, hz, hw, hd] of hedgeRuns) {
    // 花岗岩石基 + 压顶石条 + 双层修剪绿篱
    addBox(content, graniteDark, hw + 0.34, 0.1, hd + 0.34, hx, TOP, hz);
    addBox(content, graniteWarm, hw + 0.18, 0.16, hd + 0.18, hx, TOP + 0.1, hz);
    addBox(content, hedge, hw, 0.66, hd, hx, TOP + 0.26, hz);
    addBox(content, hedgeTop, hw * 0.94, 0.16, hd * 0.72 + 0.12, hx, TOP + 0.92, hz);
  }
  // 外围列植乔木（带石质树池）
  const edgeTrees: Array<[number, number]> = [
    [-38, 42],
    [38, 42],
    [-38, -42],
    [38, -42],
    [-42, 9],
    [42, 9],
    [-42, -17],
    [42, -17],
  ];
  edgeTrees.forEach(([tx, tz], index) => {
    addBox(content, graniteDark, 1.5, 0.16, 1.5, tx, TOP, tz);
    addBox(content, graniteMid, 1.3, 0.2, 1.3, tx, TOP + 0.16, tz);
    addBox(content, soil, 0.98, 0.1, 0.98, tx, TOP + 0.36, tz);
    addCylinder(content, trunk, 0.16, 0.28, 3.0, tx, TOP + 0.44, tz, 8);
    addFoliageCluster(content, foliageCard, tx, TOP + 4.2, tz, { radius: 1.65, cards: 3, seed: 120 + index * 7 });
    addFoliageCluster(content, foliageCard, tx + 0.55, TOP + 3.55, tz - 0.35, { radius: 1.05, cards: 2, seed: 220 + index * 7 });
  });
  // 广场四角油松（层叠松冠，更深的松柏绿）
  for (const [px, pz, ph, pseed] of [
    [-42, 32, 5.2, 411],
    [42, 32, 5.2, 421],
    [-42, -32, 5.2, 431],
    [42, -32, 5.2, 441],
  ] as const) {
    addBox(content, graniteDark, 1.7, 0.16, 1.7, px, TOP, pz);
    addBox(content, graniteMid, 1.5, 0.2, 1.5, px, TOP + 0.16, pz);
    addBox(content, soil, 1.14, 0.1, 1.14, px, TOP + 0.36, pz);
    constructPine(content, px, TOP + 0.44, pz, ph, pseed);
  }
  // 广场四角低矮灌木球（黄杨修剪球）
  for (const [bx, bz] of [
    [-40, 38],
    [40, 38],
    [-40, -38],
    [40, -38],
    [-42, 14],
    [42, 14],
    [-42, -14],
    [42, -14],
  ] as const) {
    addFoliageCluster(content, pineCard, bx, TOP + 0.72, bz, { radius: 0.72, cards: 2, seed: 320 + bx + bz });
  }

  /* ---------------- Wave 10（QA-2 P2-4）：Shot 03 右缘公园草坪（暖木花架 + 坐凳 + 绯红/金橙花丛） ---------------- */
  // 落位：孝贤广场东侧公园草坪（本地中心 (63.8, −65.2) → 世界 (124.8, 63.8)，海拔 y=0.14 = 公园草坪地面），
  // 正对 Shot 03 右缘 far-right 草坪视线（屏幕上缘远处开阔草带 px≈1145–1275 × 274–315，花架/花丛完整入画），
  // 位于东侧列植花池 (x≈131.5) 与湖滨亭 (x≈121–143, z≈79–93) 之间的空地，不与既有树木/路径重叠。
  // 全部并入既有合批桶：parkWood 为 LACQUER 纯色材质（与 woodDark / vermilion 同桶并烘焙进顶点色），
  // 叶片卡片复用 foliageCard / pineCard / bloomCrimson / bloomGold 既有材质与图集桶 → 0 新增 draw call；
  // 位于地标碰撞与访客环线之外，不注册碰撞体（碰撞体总数保持 94）。
  {
    const pg = new THREE.Group();
    pg.position.set(63.8, 0, -65.2);
    content.add(pg);
    const GY = 0.14; // 公园草坪地面高程（BLOCK_GROUND_Y）
    // 3 开间 × 2 排：花岗岩柱础 + 暖木立柱 + 柱头金箍 + 朱红坐斗
    for (const sx of [-3.9, 0, 3.9]) {
      for (const sz of [-1.42, 1.42]) {
        addBox(pg, graniteDark, 0.52, 0.2, 0.52, sx, GY - 0.06, sz);
        addBox(pg, graniteLight, 0.42, 0.12, 0.42, sx, GY + 0.14, sz);
        addBox(pg, parkWood, 0.24, 2.85, 0.24, sx, GY + 0.26, sz);
        addBox(pg, gold, 0.3, 0.08, 0.3, sx, GY + 3.03, sz);
        addBox(pg, vermilionDark, 0.4, 0.14, 0.4, sx, GY + 3.11, sz);
      }
    }
    // 两排纵向额枋 + 压顶木条
    for (const sz of [-1.42, 1.42]) {
      addBox(pg, parkWood, 9.4, 0.24, 0.2, 0, GY + 3.25, sz);
      addBox(pg, parkWood, 9.7, 0.12, 0.26, 0, GY + 3.49, sz);
    }
    // 9 根横向花架椽条（两端挑出）+ 5 根纵向遮阳格栅
    for (let i = 0; i < 9; i += 1) {
      addBox(pg, parkWood, 0.14, 0.16, 4.0, -4.4 + i * 1.1, GY + 3.49, 0);
    }
    for (const dz of [-1.5, -0.75, 0, 0.75, 1.5]) {
      addBox(pg, parkWood, 9.8, 0.07, 0.1, 0, GY + 3.65, dz);
    }
    // 花架下两组暖木长凳（花岗岩墩腿 + 座板 + 靠背横板）
    for (const bx of [-2.05, 2.05]) {
      addBox(pg, parkWood, 2.5, 0.09, 0.52, bx, GY + 0.42, 0.2);
      for (const end of [-0.95, 0.95]) {
        addBox(pg, graniteMid, 0.26, 0.42, 0.46, bx + end, GY, 0.2);
      }
      addBox(pg, parkWood, 2.5, 0.34, 0.08, bx, GY + 0.74, -0.04);
      for (const end of [-0.95, 0.95]) {
        addBox(pg, parkWood, 0.09, 0.46, 0.09, bx + end, GY + 0.51, -0.06);
      }
    }
    // 绯红 / 金橙花树丛 + 深绿灌木：环绕花架两端、后侧与前缘花池
    const shrubPlan: Array<[number, number, number, number]> = [
      // [x, z, radius, kind]  kind 0=绯红花团 1=金橙花团 2=深绿灌木
      [-5.3, 1.3, 1.0, 0],
      [-5.75, 0.0, 0.9, 1],
      [-5.1, -1.25, 0.85, 0],
      [5.25, 1.3, 0.9, 1],
      [5.65, 0.05, 1.0, 0],
      [5.1, -1.2, 0.82, 1],
      [-1.9, -2.45, 0.95, 0],
      [0.0, -2.35, 0.82, 2],
      [1.65, -2.5, 0.9, 1],
      [-3.5, 2.35, 0.72, 0],
      [3.5, 2.35, 0.72, 1],
    ];
    shrubPlan.forEach(([sx, sz, radius, kind], i) => {
      const seed = 520 + i * 37;
      if (kind === 2) {
        addFoliageCluster(pg, pineCard, sx, GY + radius * 0.9, sz, { radius, cards: 3, seed });
        return;
      }
      addFoliageCluster(pg, foliageCard, sx, GY + radius * 0.82, sz, { radius: radius * 0.92, cards: 2, seed });
      addFoliageCluster(pg, kind === 0 ? bloomCrimson : bloomGold, sx, GY + radius * 1.12, sz, {
        radius: radius * 0.78,
        cards: 3,
        seed: seed + 17,
      });
    });
    // 前缘两段低矮暖石镶边花池（贴地 0.22 m，承托绯红/金橙花团，不遮挡草坪视线）
    for (const side of [-1, 1]) {
      addBox(pg, graniteDark, 2.3, 0.1, 0.42, side * 3.5, GY - 0.04, 2.45);
      addBox(pg, graniteWarm, 2.1, 0.12, 0.32, side * 3.5, GY + 0.06, 2.45);
      addBox(pg, soil, 1.8, 0.08, 0.22, side * 3.5, GY + 0.14, 2.45);
    }
  }

  /* ---------------- Wave 12：2021-07 孝贤广场实景还原（临街赤陶砖台带 / 石球阻车桩 / 入口花带 / 树阵坐凳石灯） ---------------- */
  // 参考 2021-07-06 百度全景（孝贤大道 0901630012210706175350648HM / …419525HM / …352242HM，TimeLine 最大 202107）：
  //  · 临街外圈为赤陶红砖铺装的下沉台带（0.12 m / 0.24 m 两级台明外环），内场为浅暖灰花岗岩大板；
  //  · 沿街边界为白色花岗岩石球阻车桩（圆鼓石座 + 扁圆石球 + 顶置品红花钵），入口中轴处留 12.8 m 人行缺口；
  //  · 入口中轴两侧赤陶镶边带 + 低矮绯红花带；内缘列植遮荫乔木（花岗岩树池）+ 石凳 + 石灯。
  // 全部复用既有石材 / 叶片卡片材质并并入既有合批桶（terracotta 两色为 ROUGH 0.9 纯色 → 与花岗岩同桶烘焙顶点色）；
  // 不注册碰撞体（碰撞体总数保持 94，0 新增 post-batch 网格 / draw call）。
  const terracotta = palette.standard('plaza-terracotta', { color: 0xb47a61, roughness: ROUGH, metalness: 0.02 });
  const terracottaDeep = palette.standard('plaza-terracotta-deep', { color: 0x96594a, roughness: ROUGH, metalness: 0.02 });
  const addApronPiece = (
    material: THREE.Material,
    w: number,
    h: number,
    d: number,
    lx: number,
    yBottom: number,
    lz: number,
  ): void => {
    const piece = addBox(content, material, w, h, d, lx, yBottom, lz);
    piece.castShadow = false;
    piece.receiveShadow = true;
    piece.userData.preserveShadows = true;
  };

  // 1) 赤陶砖台带：外环（y 0.12，宽 1.9 m）+ 中环（y 0.24，宽 1.9 m），四边围合、四角不叠面
  for (const s of [-1, 1]) {
    // 外环（含四角）：西 / 东通长 116 m，北 / 南中段 102.2 m
    addApronPiece(terracotta, 116, 0.015, 1.9, 0, 0.12, s * 52.05);
    addApronPiece(terracotta, 1.9, 0.015, 102.2, s * 57.05, 0.12, 0);
    // 中环：西 / 东通长 112 m，北 / 南中段 98.2 m
    addApronPiece(terracotta, 112, 0.015, 1.9, 0, 0.24, s * 50.05);
    addApronPiece(terracotta, 1.9, 0.015, 98.2, s * 55.05, 0.24, 0);
  }
  // 深赤陶砖缝压线（每 4 m 一道，形成砖铺模数；高于砖面 11 mm，长度避开路缘石带不叠面）
  for (let t = -48; t <= 48; t += 4) {
    addApronPiece(terracottaDeep, 0.09, 0.026, 1.8, t, 0.12, 52.05);
    addApronPiece(terracottaDeep, 0.09, 0.026, 1.8, t, 0.12, -52.05);
    addApronPiece(terracottaDeep, 0.09, 0.026, 1.74, t, 0.24, 50.05);
    addApronPiece(terracottaDeep, 0.09, 0.026, 1.74, t, 0.24, -50.05);
  }
  for (let t = -40; t <= 40; t += 4) {
    addApronPiece(terracottaDeep, 1.8, 0.026, 0.09, -57.05, 0.12, t);
    addApronPiece(terracottaDeep, 1.8, 0.026, 0.09, 57.05, 0.12, t);
    addApronPiece(terracottaDeep, 1.72, 0.026, 0.09, -55.05, 0.24, t);
    addApronPiece(terracottaDeep, 1.72, 0.026, 0.09, 55.05, 0.24, t);
  }
  // 浅花岗岩路缘石线：台明顶边（中环内缘）+ 两级台带交界压边
  for (const s of [-1, 1]) {
    addApronPiece(graniteLight, 107.7, 0.025, 0.16, 0, 0.24, s * 49.08);
    addApronPiece(graniteLight, 0.16, 0.025, 98.0, s * 54.08, 0.24, 0);
    addApronPiece(graniteLight, 111.7, 0.06, 0.16, 0, 0.12, s * 51.08);
    addApronPiece(graniteLight, 0.16, 0.06, 102.2, s * 56.08, 0.12, 0);
  }
  // 2) 入口中轴赤陶镶边带（对仗既有金色嵌条）+ 深赤陶压线 + 浅石路缘；在雕像台基前后分段铺陈
  for (const side of [-1, 1]) {
    for (const [lzA, lzB] of [
      [-47, 13],
      [31, 47],
    ] as const) {
      const len = lzB - lzA;
      const mid = (lzA + lzB) / 2;
      addApronPiece(graniteLight, 0.14, 0.02, len, side * 3.62, TOP, mid);
      addApronPiece(terracotta, 0.9, 0.012, len, side * 4.15, TOP, mid);
      addApronPiece(terracottaDeep, 0.1, 0.024, len, side * 4.66, TOP, mid);
    }
  }
  // 3) 入口中轴绯红/品红花带（2021-07 实景：入口步道两侧低矮品红茶梅花带）
  for (const side of [-1, 1]) {
    for (let i = 0; i < 11; i += 1) {
      const lz = 38 + i * 0.88;
      const isGold = i % 5 === 4;
      addFoliageCluster(content, isGold ? bloomGold : bloomCrimson, side * 5.36, TOP + 0.08, lz, {
        radius: 0.46,
        cards: 3,
        seed: 8100 + (side > 0 ? 50 : 0) + i * 7,
      });
      addFoliageCluster(content, pineCard, side * 5.36, TOP, lz + 0.22, {
        radius: 0.32,
        cards: 2,
        seed: 8300 + (side > 0 ? 50 : 0) + i * 5,
      });
    }
  }
  // 4) 临街花岗岩石球阻车桩（石球阻车桩 + 顶置品红花钵）：白色圆鼓石座 + 扁圆石球 + 暖石花钵与绯红花团
  function constructStoneSphereBollard(lx: number, lz: number, baseY: number, index: number): void {
    // 深石垫座（旋转 45° 菱形）+ 花岗岩鼓座 + 浅色扁圆石球
    addBox(content, graniteDark, 0.56, 0.08, 0.56, lx, baseY - 0.04, lz, Math.PI / 4);
    addCylinder(content, graniteMid, 0.27, 0.33, 0.1, lx, baseY + 0.02, lz, 8);
    const ball = new THREE.Mesh(new THREE.SphereGeometry(0.3, 10, 7), graniteLight);
    ball.position.set(lx, baseY + 0.34, lz);
    ball.scale.set(1, 0.92, 1);
    ball.castShadow = true;
    ball.receiveShadow = true;
    content.add(ball);
    // 顶置暖石花钵 + 种植土 + 绯红/金橙花团（沿用既有叶片卡片材质与合批桶）
    addCylinder(content, graniteWarm, 0.26, 0.16, 0.08, lx, baseY + 0.54, lz, 8);
    addCylinder(content, soil, 0.21, 0.21, 0.03, lx, baseY + 0.61, lz, 8);
    const flowerMat = index % 6 === 5 ? bloomGold : bloomCrimson;
    addFoliageCluster(content, flowerMat, lx, baseY + 0.72, lz, {
      radius: 0.29,
      cards: 3,
      seed: 9100 + index * 13,
    });
  }
  // 西缘（正对孝贤大道，本地 lz=52.55 → 世界 x≈7.45）沿街石球桩列，入口中轴留 12.8 m 缺口（|lx|<5）
  let bollardIndex = 0;
  for (let i = -15; i <= 15; i += 1) {
    const lx = i * 3.2;
    if (Math.abs(lx) < 5) continue;
    constructStoneSphereBollard(lx, 52.55, 0.12, bollardIndex);
    bollardIndex += 1;
  }
  // 北缘 / 南缘（本地 lx=±56.95 → 世界 z≈±56.95）沿街石球桩列，中轴处各留 12.8 m 缺口
  for (const side of [-1, 1]) {
    for (let i = -15; i <= 15; i += 1) {
      const lz = i * 3.2;
      if (Math.abs(lz) < 5) continue;
      constructStoneSphereBollard(side * 56.95, lz, 0.12, bollardIndex);
      bollardIndex += 1;
    }
  }
  // 5) 临街遮荫树阵（花岗岩树池 + 双层阔叶冠）：西缘 lz=46.0、北/南缘 lx=±44.8，与访客环线 / 景墙 / 绿篱净距 ≥0.7 m
  const frontageTrees: Array<[number, number]> = [
    [-44, 46], [-34, 46], [-28, 46], [-22, 46], [22, 46], [28, 46], [34, 46], [44, 46],
    [-44.8, -36], [-44.8, -24], [-44.8, -12], [-44.8, 0], [-44.8, 12], [-44.8, 24], [-44.8, 36],
    [44.8, -36], [44.8, -24], [44.8, -12], [44.8, 0], [44.8, 12], [44.8, 24], [44.8, 36],
  ];
  frontageTrees.forEach(([tx, tz], index) => {
    addBox(content, graniteDark, 1.4, 0.14, 1.4, tx, TOP, tz);
    addBox(content, graniteMid, 1.2, 0.14, 1.2, tx, TOP + 0.14, tz);
    addBox(content, soil, 0.94, 0.08, 0.94, tx, TOP + 0.28, tz);
    addCylinder(content, trunk, 0.15, 0.27, 2.9, tx, TOP + 0.34, tz, 8);
    const seed = 7100 + index * 23;
    addFoliageCluster(content, foliageCard, tx, TOP + 4.05, tz, { radius: 1.75, cards: 3, seed });
    addFoliageCluster(content, foliageCard, tx + 0.5, TOP + 3.4, tz - 0.35, { radius: 1.05, cards: 2, seed: seed + 11 });
  });
  // 6) 临街雕花石凳（西缘绿篱前，正对广场内场；避开访客环线）
  for (const [bx, bz] of [
    [-31.2, 46.05],
    [-25.2, 46.05],
    [25.2, 46.05],
    [31.2, 46.05],
  ] as const) {
    addBox(content, graniteDark, 2.44, 0.04, 0.66, bx, TOP, bz);
    addBox(content, graniteLight, 2.4, 0.14, 0.62, bx, TOP + 0.42, bz);
    addBox(content, graniteWarm, 2.1, 0.03, 0.44, bx, TOP + 0.56, bz);
    for (const s of [-1, 1]) {
      addBox(content, graniteMid, 0.38, 0.38, 0.52, bx + s * 0.8, TOP + 0.04, bz);
    }
  }
  // 7) 临街石灯（暖光窗纸，黄昏由 uplightWarm 联动点亮）；入口石牌坊柱下补花岗岩基座（填补 0.24 m 台明与柱底间的高差）
  for (const dir of [-1, 1]) {
    for (const side of [-1, 1]) {
      addBox(content, graniteDark, 1.66, 0.12, 1.66, side * 12.5, 0.24, dir * 50.4);
    }
  }
  for (const [lx, lz] of [
    [-9.2, 45.95],
    [9.2, 45.95],
    [-19, 45.95],
    [19, 45.95],
    [-37.6, 45.95],
    [37.6, 45.95],
  ] as const) {
    constructStoneLantern(content, lx, TOP, lz);
  }

  // 局部碰撞线段（local x, z）→ content 容器世界坐标：
  // content.rotation.y = -π/2 使 (lx, lz) → (PLAZA_OFFSET_X - lz, lx)。
  const placedColliders: ColliderSegment[] = colliders.map(([ax, az, bx, bz]) => [
    PLAZA_OFFSET_X - az,
    ax,
    PLAZA_OFFSET_X - bz,
    bx,
  ]);

  // 构建完成时同步一次当前时段的自发光强度（默认 afternoon）
  syncDuskLighting(true);

  return finishLandmark(group, placedColliders, '孝贤广场·孝贤阁', 'landmark-xiaoxian-plaza');
}
