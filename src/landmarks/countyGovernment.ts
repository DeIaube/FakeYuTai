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
 * 鱼台县人民政府大院（北轴政务核心）。
 *
 * 尺度：院落约 136 m（东西）× 108 m（南北），主楼宽 88 m、进深 22 m、
 * 六层檐口高约 23.6 m（含屋顶红底鎏金大字与桁架总高约 32.0 m）。
 * +Z 朝南：主门楼位于 z = +54，主楼位于 z = -30，中央国旗杆台位于 (0, +22)。
 * 南侧围墙在东西两条 `rd_0031` 环线支路口各留 15.6 m 缺口（x ≈ -44.75 / +52.5），
 * 围墙实体与碰撞线段一致断开，环路可正常穿行。
 *
 * 建筑泛光（柱廊 / 檐口 / 门楼）通过 `onBeforeRender` 读取场景主方向光
 * （`sun-light`）的色温与强度，在黄金时刻 ~0.38、黄昏蓝调时刻 1.0 自动点亮，
 * 午后完全关闭——不依赖外部文件即可响应全局时段切换。
 */
const BASE = 0.12;
/**
 * 院落铺装完成面标高。城市世界的地块/支路层（blocks-* 0.14、rd_0031 人行道/路缘 0.15、
 * 支路车道标线 ≤0.16）在院落范围内高于 BASE，会在前广场上露出细黄“胶带”导向线；
 * 将院落台地抬至 0.18 并以人物/花坛/旗台/庭灯/铺装镶边均坐落其上，即可把世界路网层
 * 完整收进台地之下（围栏、门楼与主楼基部仍自 BASE 起，跨台地边缘脚线不悬空）。
 */
const GROUND_Y = 0.18;

/* ------------------------------------------------------------------ */
/*  时段泛光驱动：据主方向光色温与强度判断 午后 / 黄金 / 黄昏            */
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
 * 0 = 午后（晴暖日光），0.38 = 黄金时刻（琥珀暖阳），1 = 黄昏蓝调时刻（冷色低照度）。
 * Color 以线性空间存储：午后 #FFE8C8 r/b≈1.7；黄金 #FFB56B r/b≈6.8；
 * 黄昏 #E8A982 仍偏暖（r/b≈3.6），但主方向光强度跌至 ~0.22（黄金 ~2.85），
 * 因此黄昏改用强度判别，避免把蓝调时刻误判为黄金时刻。
 * 返回连续系数，时段过渡时由 `bindDuskFlood` 平滑趋近。
 */
function floodlightFactorForScene(scene: THREE.Scene): number {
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

/**
 * 将泛光 / 自发光材质绑定到场景时段：按主方向光变化逐帧平滑趋近目标系数
 * （时间常数约 0.15 s），午后完全熄灭。仅修改材质属性，不产生额外 draw call。
 */
function bindDuskFlood<T extends THREE.Material>(material: T, apply: (material: T, factor: number) => void): T {
  let current = 0;
  let target = 0;
  let lastTime = typeof performance !== 'undefined' ? performance.now() : 0;
  apply(material, 0);
  material.onBeforeRender = (_renderer, scene) => {
    target = floodlightFactorForScene(scene);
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
 * 绑定随时段渐变的自发光材质（灯罩 / 国徽鎏金等）。
 * 标记 `landmarkTextured` 让静态合批保留材质实例，合批后 onBeforeRender 仍生效。
 */
function bindDuskEmissive<T extends THREE.MeshStandardMaterial>(
  material: T,
  day: number,
  golden: number,
  dusk: number,
): T {
  material.userData.landmarkTextured = true;
  return bindDuskFlood(material, (m, factor) => {
    m.emissiveIntensity = sampleDuskRamp(day, golden, dusk, factor);
  });
}

/* ------------------------------------------------------------------ */
/*  512×512 国徽浮雕贴图（程序化：深红漆地 + 鎏金浮雕 + 立体斜光）        */
/* ------------------------------------------------------------------ */

/** 将画布全部通道钳制到 <= 245，杜绝纯白 (255,255,255) 像素。 */
function clampEmblemHighlights(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  try {
    const image = ctx.getImageData(0, 0, width, height);
    const data = image.data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 245) data[i] = 245;
      if (data[i + 1] > 245) data[i + 1] = 245;
      if (data[i + 2] > 245) data[i + 2] = 245;
    }
    ctx.putImageData(image, 0, 0);
  } catch {
    // 受限环境无法读回像素时保持原绘制结果（绘制色均已 <= 245），不中断贴图生成。
  }
}

/**
 * 512×512 国徽圆盘浮雕贴图（正面朝 +Z、UV 正立不镜像）：
 * 深红漆地 + 五颗鎏金五角星 + 天安门城楼剪影 + 齿轮 + 麦穗环 + 红色绶带 + 鎏金外环。
 * 采用投影 + 金属渐变 + 高光压线模拟 2.5D 浮雕斜光；所有通道钳制 <= 245。
 */
function createEmblemMedallionTexture(): THREE.CanvasTexture | null {
  return createCanvasTexture(512, 512, (ctx, w, h) => {
    const cx = w / 2; // 256
    const cy = h / 2; // 256
    const R = 256;

    // 0) 深红漆地（径向渐变 + 边缘暗角）
    ctx.fillStyle = '#4f0e09';
    ctx.fillRect(0, 0, w, h);
    const lacquer = ctx.createRadialGradient(cx - 54, cy - 66, 18, cx, cy, R + 24);
    lacquer.addColorStop(0, '#c63a28');
    lacquer.addColorStop(0.42, '#a32619');
    lacquer.addColorStop(0.78, '#7f1a12');
    lacquer.addColorStop(1, '#5a100b');
    ctx.fillStyle = lacquer;
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fill();
    // 漆面高光柔斑 + 同心车削细纹
    const sheen = ctx.createRadialGradient(cx - 70, cy - 84, 6, cx - 40, cy - 60, 190);
    sheen.addColorStop(0, 'rgba(244,186,140,0.28)');
    sheen.addColorStop(0.45, 'rgba(240,150,110,0.1)');
    sheen.addColorStop(1, 'rgba(240,150,110,0)');
    ctx.fillStyle = sheen;
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(70,14,8,0.22)';
    ctx.lineWidth = 1;
    for (let rr = 40; rr < 232; rr += 14) {
      ctx.beginPath();
      ctx.arc(cx, cy, rr, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 1) 外缘鎏金斜面环（左上受光 / 右下背光）
    const bezelGrad = ctx.createLinearGradient(60, 40, 452, 472);
    bezelGrad.addColorStop(0, '#f0d487');
    bezelGrad.addColorStop(0.32, '#d4ab54');
    bezelGrad.addColorStop(0.62, '#a67c2c');
    bezelGrad.addColorStop(1, '#6f5018');
    ctx.strokeStyle = bezelGrad;
    ctx.lineWidth = 26;
    ctx.beginPath();
    ctx.arc(cx, cy, 242, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(60,38,10,0.6)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(cx, cy, 255, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, 228, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(246,224,150,0.65)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, 250.5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, 232.5, 0, Math.PI * 2);
    ctx.stroke();

    // 中心红漆圆场分界凹槽
    ctx.strokeStyle = 'rgba(56,16,8,0.6)';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(cx, cy, 154, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(236,204,120,0.55)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, 150, 0, Math.PI * 2);
    ctx.stroke();

    // 通用：鎏金浮雕路径（投影 + 暗边 → 金属渐变亮面 → 描边）
    const drawGoldShape = (build: () => void, fill: string | CanvasGradient, lineWidth = 1.6): void => {
      ctx.save();
      ctx.shadowColor = 'rgba(36,10,6,0.52)';
      ctx.shadowBlur = 3.5;
      ctx.shadowOffsetX = 2.5;
      ctx.shadowOffsetY = 2.8;
      ctx.fillStyle = '#7f5c1c';
      ctx.beginPath();
      build();
      ctx.fill();
      ctx.restore();
      ctx.beginPath();
      build();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = 'rgba(80,54,16,0.86)';
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    };

    // 2) 麦穗环（左右对称自下合抱；15 对麦粒沿弧双排交错）
    const drawWheatKernel = (px: number, py: number, angle: number, len: number, wid: number): void => {
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(angle);
      ctx.fillStyle = 'rgba(42,12,6,0.5)';
      ctx.beginPath();
      ctx.ellipse(2.2, 2.6, len, wid, 0, 0, Math.PI * 2);
      ctx.fill();
      const g = ctx.createLinearGradient(-len, 0, len, 0);
      g.addColorStop(0, '#8a6420');
      g.addColorStop(0.45, '#cf9f3e');
      g.addColorStop(1, '#f2dc98');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(0, 0, len, wid, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(88,60,18,0.8)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.ellipse(0, 0, len, wid, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(120,84,26,0.75)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(-len * 0.8, 0);
      ctx.lineTo(len * 0.8, 0);
      ctx.stroke();
      ctx.restore();
    };
    for (const side of [-1, 1] as const) {
      const start = side === 1 ? -1.12 : Math.PI - 1.42;
      const end = side === 1 ? 1.42 : Math.PI + 1.12;
      const stemGrad = ctx.createLinearGradient(80, 420, 430, 90);
      stemGrad.addColorStop(0, '#8e6822');
      stemGrad.addColorStop(0.5, '#cf9f3e');
      stemGrad.addColorStop(1, '#f0d68c');
      ctx.strokeStyle = stemGrad;
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.arc(cx, cy, 196, start, end, false);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(60,38,10,0.55)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, 191, start, end, false);
      ctx.stroke();
      const steps = 15;
      for (let i = 0; i <= steps; i += 1) {
        const t = i / steps;
        const ang = start + (end - start) * t;
        const taper = 0.72 + 0.28 * Math.sin(Math.PI * Math.min(1, t * 1.12));
        const tangent = ang + Math.PI / 2;
        for (const radialOff of [-13, 13]) {
          const rr = 196 + radialOff;
          const kx = cx + Math.cos(ang) * rr;
          const ky = cy + Math.sin(ang) * rr;
          const lean = radialOff < 0 ? tangent - 0.62 : tangent + 0.62;
          drawWheatKernel(kx, ky, lean, 13 * taper, 6.2 * taper);
        }
      }
    }

    // 3) 顶部齿轮（12 齿，鎏金径向渐变 + 倒角 + 红漆轮毂）
    const gearX = cx;
    const gearY = 66;
    const gearTeeth = 12;
    ctx.save();
    ctx.fillStyle = 'rgba(42,12,6,0.5)';
    ctx.beginPath();
    ctx.arc(gearX + 3, gearY + 3, 30, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    const gearGrad = ctx.createRadialGradient(gearX - 12, gearY - 14, 3, gearX, gearY, 40);
    gearGrad.addColorStop(0, '#f3dd95');
    gearGrad.addColorStop(0.45, '#cf9f3e');
    gearGrad.addColorStop(1, '#8b6521');
    for (let i = 0; i < gearTeeth; i += 1) {
      const a = (i / gearTeeth) * Math.PI * 2;
      const da = 0.115;
      ctx.beginPath();
      ctx.moveTo(gearX + Math.cos(a - da) * 27, gearY + Math.sin(a - da) * 27);
      ctx.lineTo(gearX + Math.cos(a - da) * 37, gearY + Math.sin(a - da) * 37);
      ctx.lineTo(gearX + Math.cos(a + da) * 37, gearY + Math.sin(a + da) * 37);
      ctx.lineTo(gearX + Math.cos(a + da) * 27, gearY + Math.sin(a + da) * 27);
      ctx.closePath();
      ctx.fillStyle = gearGrad;
      ctx.fill();
      ctx.strokeStyle = 'rgba(80,54,16,0.85)';
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(gearX, gearY, 31, 0, Math.PI * 2);
    ctx.fillStyle = gearGrad;
    ctx.fill();
    ctx.strokeStyle = 'rgba(78,52,16,0.9)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(gearX, gearY, 23, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(246,228,158,0.75)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(gearX, gearY, 20, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(80,54,16,0.7)';
    ctx.lineWidth = 2;
    ctx.stroke();
    const hubGrad = ctx.createRadialGradient(gearX - 5, gearY - 6, 1, gearX, gearY, 17);
    hubGrad.addColorStop(0, '#d2452e');
    hubGrad.addColorStop(0.55, '#9a2418');
    hubGrad.addColorStop(1, '#5e110b');
    ctx.beginPath();
    ctx.arc(gearX, gearY, 16, 0, Math.PI * 2);
    ctx.fillStyle = hubGrad;
    ctx.fill();
    ctx.strokeStyle = '#d9b25a';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(gearX, gearY, 6, 0, Math.PI * 2);
    ctx.fillStyle = '#e7c66e';
    ctx.fill();

    // 4) 天安门城楼金色浮雕（城台 + 五券门洞 + 重檐歇山殿堂 + 脊饰）
    const tianFill = ctx.createLinearGradient(0, 244, 0, 370);
    tianFill.addColorStop(0, '#f3dd94');
    tianFill.addColorStop(0.45, '#d6a94c');
    tianFill.addColorStop(1, '#a67a28');
    // 城台
    drawGoldShape(() => {
      ctx.moveTo(174, 368);
      ctx.lineTo(338, 368);
      ctx.lineTo(328, 322);
      ctx.lineTo(184, 322);
      ctx.closePath();
    }, tianFill, 1.8);
    // 五座券门（暗红拱洞）
    ctx.fillStyle = '#61120c';
    for (const [ax, aw] of [[201, 11], [229, 11], [256, 13], [283, 11], [311, 11]] as const) {
      ctx.beginPath();
      ctx.moveTo(ax - aw / 2, 368);
      ctx.lineTo(ax - aw / 2, 355);
      ctx.arc(ax, 355, aw / 2, Math.PI, Math.PI * 2, false);
      ctx.lineTo(ax + aw / 2, 368);
      ctx.closePath();
      ctx.fill();
    }
    // 城楼殿身与柱廊
    drawGoldShape(() => {
      ctx.moveTo(194, 322);
      ctx.lineTo(318, 322);
      ctx.lineTo(318, 290);
      ctx.lineTo(194, 290);
      ctx.closePath();
    }, tianFill, 1.6);
    ctx.strokeStyle = 'rgba(92,62,18,0.72)';
    ctx.lineWidth = 1.6;
    for (let x = 205; x <= 307; x += 12.75) {
      ctx.beginPath();
      ctx.moveTo(x, 322);
      ctx.lineTo(x, 294);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(244,224,152,0.8)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(196, 294);
    ctx.lineTo(316, 294);
    ctx.stroke();
    // 下檐屋面
    drawGoldShape(() => {
      ctx.moveTo(168, 292);
      ctx.lineTo(344, 292);
      ctx.lineTo(320, 272);
      ctx.lineTo(192, 272);
      ctx.closePath();
    }, tianFill, 1.8);
    // 上檐屋面
    drawGoldShape(() => {
      ctx.moveTo(200, 272);
      ctx.lineTo(312, 272);
      ctx.lineTo(292, 250);
      ctx.lineTo(220, 250);
      ctx.closePath();
    }, tianFill, 1.8);
    // 正脊
    drawGoldShape(() => {
      ctx.moveTo(212, 252);
      ctx.lineTo(300, 252);
      ctx.lineTo(294, 244);
      ctx.lineTo(218, 244);
      ctx.closePath();
    }, tianFill, 1.4);
    // 檐下阴影与檐角起翘
    ctx.fillStyle = 'rgba(66,20,10,0.42)';
    ctx.fillRect(190, 292, 132, 4);
    ctx.fillRect(198, 272, 116, 4);
    for (const [ex, dir] of [[168, -1], [344, 1]] as const) {
      drawGoldShape(() => {
        ctx.moveTo(ex, 292);
        ctx.lineTo(ex + dir * 12, 282);
        ctx.lineTo(ex - dir * 2, 292);
        ctx.closePath();
      }, tianFill, 1.2);
    }
    // 屋瓦细纹
    ctx.strokeStyle = 'rgba(110,80,30,0.4)';
    ctx.lineWidth = 1;
    for (let x = 196; x <= 316; x += 10) {
      ctx.beginPath();
      ctx.moveTo(x, 288);
      ctx.lineTo(x - 6, 275);
      ctx.stroke();
    }

    // 5) 五颗鎏金五角星（大星居左上、四小星呈弧形环绕，各有一角指向大星中心）
    const drawStarRaised = (sx: number, sy: number, outer: number, inner: number, rotation: number): void => {
      ctx.save();
      ctx.shadowColor = 'rgba(36,10,6,0.55)';
      ctx.shadowBlur = 4;
      ctx.shadowOffsetX = 2.6;
      ctx.shadowOffsetY = 2.8;
      ctx.fillStyle = '#7d5a1c';
      drawStar(ctx, sx, sy, outer, inner, rotation);
      ctx.restore();
      const g = ctx.createLinearGradient(sx - outer, sy - outer, sx + outer, sy + outer);
      g.addColorStop(0, '#f5e09a');
      g.addColorStop(0.5, '#d6aa4b');
      g.addColorStop(1, '#a27829');
      ctx.fillStyle = g;
      drawStar(ctx, sx, sy, outer, inner, rotation);
      ctx.strokeStyle = 'rgba(80,54,16,0.85)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      for (let k = 0; k < 10; k += 1) {
        const rr = k % 2 === 0 ? outer : inner;
        const ang = rotation + (k * Math.PI) / 5;
        const px = sx + Math.cos(ang) * rr;
        const py = sy + Math.sin(ang) * rr;
        if (k === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
    };
    drawStarRaised(204, 168, 27, 10.8, -Math.PI / 2);
    const smallStars: Array<[number, number]> = [[262, 142], [286, 168], [288, 200], [266, 228]];
    for (const [sx, sy] of smallStars) {
      drawStarRaised(sx, sy, 11, 4.4, Math.atan2(168 - sy, 204 - sx));
    }

    // 6) 底部红色绶带（金边 + 折痕高光 + 中央结）
    const ribbonFill = ctx.createLinearGradient(0, 424, 0, 478);
    ribbonFill.addColorStop(0, '#c9372a');
    ribbonFill.addColorStop(0.5, '#9c1f16');
    ribbonFill.addColorStop(1, '#6f130e');
    const drawRibbonBand = (flip: number): void => {
      const path = (): void => {
        ctx.moveTo(cx + flip * 12, 446);
        ctx.bezierCurveTo(cx + flip * 54, 432, cx + flip * 88, 428, cx + flip * 118, 436);
        ctx.lineTo(cx + flip * 108, 448);
        ctx.lineTo(cx + flip * 122, 458);
        ctx.bezierCurveTo(cx + flip * 86, 452, cx + flip * 50, 460, cx + flip * 12, 470);
        ctx.closePath();
      };
      ctx.save();
      ctx.shadowColor = 'rgba(30,8,5,0.6)';
      ctx.shadowBlur = 5;
      ctx.shadowOffsetX = 2.5;
      ctx.shadowOffsetY = 3;
      ctx.fillStyle = '#5e100c';
      ctx.beginPath();
      path();
      ctx.fill();
      ctx.restore();
      ctx.beginPath();
      path();
      ctx.fillStyle = ribbonFill;
      ctx.fill();
      ctx.strokeStyle = '#d9b25a';
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.strokeStyle = 'rgba(246,224,152,0.72)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(cx + flip * 22, 446);
      ctx.bezierCurveTo(cx + flip * 56, 436, cx + flip * 86, 434, cx + flip * 110, 440);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(70,12,8,0.45)';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(cx + flip * 30, 458);
      ctx.bezierCurveTo(cx + flip * 60, 448, cx + flip * 82, 446, cx + flip * 104, 448);
      ctx.stroke();
    };
    drawRibbonBand(-1);
    drawRibbonBand(1);
    // 中央结
    const knotGrad = ctx.createRadialGradient(cx - 5, 450, 2, cx, 458, 26);
    knotGrad.addColorStop(0, '#d24632');
    knotGrad.addColorStop(0.55, '#a32318');
    knotGrad.addColorStop(1, '#6d120d');
    ctx.save();
    ctx.shadowColor = 'rgba(30,8,5,0.6)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetX = 2;
    ctx.shadowOffsetY = 2.5;
    ctx.fillStyle = '#5e100c';
    ctx.beginPath();
    ctx.ellipse(cx, 458, 25, 18, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    ctx.beginPath();
    ctx.ellipse(cx, 458, 25, 18, 0, 0, Math.PI * 2);
    ctx.fillStyle = knotGrad;
    ctx.fill();
    ctx.strokeStyle = '#d9b25a';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = 'rgba(244,190,130,0.35)';
    ctx.beginPath();
    ctx.ellipse(cx - 8, 451, 10, 5, -0.4, 0, Math.PI * 2);
    ctx.fill();

    // 全部通道钳制 <= 245（零纯白像素）
    clampEmblemHighlights(ctx, w, h);
  });
}

export function createCountyGovernmentLandmark(options: LandmarkBuildOptions = {}): LandmarkBuildResult {
  const palette = new MaterialPalette(options.materials);
  const group = new THREE.Group();
  const colliders: ColliderSegment[] = [];

  /**
   * 国旗杆（含护栏、圆台基座与圆形拼花）整体向东偏移 2.2 m。
   * 原因：旗杆位于中轴时，在 Shot 11 机位（pos [28.6, 22, -815] → lookAt [28.6, 7, -876.63]）
   * 与主楼山花上的国徽投影重合，杆身正好纵切国徽中心与大黄星。
   * 偏移后（世界 x = 30.82）：旗杆投影 x ≈ 669 px，国徽投影 x ≈ 629–651 px，净距 ≈ 16 px；
   * 旗面（x ≈ 670–728 px，行 212–252）仍位于红色屋顶标识（行 172–200）之下，互不遮挡。
   * 圆形拼花、护栏圆台与中轴柏树同步偏移/重排，保持构图平衡。
   */
  const FLAGPOLE_X = 2.2;
  const FLAGPOLE_Z = 22;

  /** 所有程序化 CanvasTexture（diffuse / emissive）统一标注 sRGB 色彩空间。 */
  const ensureSrgb = <T extends THREE.Texture | null>(texture: T): T => {
    if (texture) {
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.needsUpdate = true;
    }
    return texture;
  };

  /* ---------------- 材质（写实干挂石材 / 窗格 / 植物卡片） ---------------- */
  const plazaTex = ensureSrgb(createWeatheredStoneTexture({
    base: '#838785',
    mortar: 'rgba(42,45,44,0.5)',
    accent: '#797d7b',
    accentChance: 0.2,
    rows: 4,
    cols: 4,
    grime: 0.5,
    variation: 0.11,
    seed: 41,
  }));
  if (plazaTex) {
    plazaTex.wrapS = THREE.RepeatWrapping;
    plazaTex.wrapT = THREE.RepeatWrapping;
    plazaTex.repeat.set(18, 14);
  }
  const axisTex = ensureSrgb(createWeatheredStoneTexture({
    base: '#767b78',
    mortar: 'rgba(38,42,41,0.52)',
    accent: '#86877f',
    accentChance: 0.24,
    rows: 3,
    cols: 2,
    grime: 0.42,
    seed: 43,
  }));
  if (axisTex) {
    axisTex.wrapS = THREE.RepeatWrapping;
    axisTex.wrapT = THREE.RepeatWrapping;
    axisTex.repeat.set(2, 26);
  }
  const facadeBaseTex = ensureSrgb(createWeatheredStoneTexture({
    base: '#858b8c',
    mortar: 'rgba(42,46,48,0.6)',
    accent: '#777d7f',
    accentChance: 0.24,
    rows: 4,
    cols: 4,
    grime: 0.64,
    seed: 45,
  }));
  if (facadeBaseTex) {
    facadeBaseTex.wrapS = THREE.RepeatWrapping;
    facadeBaseTex.wrapT = THREE.RepeatWrapping;
    facadeBaseTex.repeat.set(8, 2);
  }
  const facadeUpperTex = ensureSrgb(createWeatheredStoneTexture({
    base: '#989e9f',
    mortar: 'rgba(44,48,50,0.58)',
    accent: '#8a9092',
    accentChance: 0.22,
    rows: 6,
    cols: 4,
    grime: 0.62,
    seed: 47,
  }));
  if (facadeUpperTex) {
    facadeUpperTex.wrapS = THREE.RepeatWrapping;
    facadeUpperTex.wrapT = THREE.RepeatWrapping;
    facadeUpperTex.repeat.set(10, 3);
  }
  // 入口深灰大理石台阶
  const marbleStepTex = ensureSrgb(createWeatheredStoneTexture({
    base: '#464b51',
    mortar: 'rgba(20,22,25,0.6)',
    accent: '#3b4147',
    accentChance: 0.25,
    rows: 2,
    cols: 2,
    grime: 0.18,
    variation: 0.06,
    seed: 49,
  }));
  if (marbleStepTex) {
    marbleStepTex.wrapS = THREE.RepeatWrapping;
    marbleStepTex.wrapT = THREE.RepeatWrapping;
    marbleStepTex.repeat.set(4, 1);
  }
  const windowTex = ensureSrgb(createWindowGridTexture({
    cols: 2,
    rows: 2,
    frame: '#2d353c',
    glassTop: '#7f97aa',
    glassBottom: '#1f323f',
    interior: '#16242d',
    lit: '#efd79f',
    litChance: 0.2,
    blindChance: 0.34,
    blind: '#d6ccb6',
    seed: 48,
  }));
  const foliageCard = createFoliageCardMaterial({
    seed: 811,
    palette: ['#1f3a1d', '#2a4a24', '#35592b', '#416733', '#2a4925'],
    roughness: 0.92,
  });
  ensureSrgb(foliageCard.map);
  ensureSrgb(foliageCard.emissiveMap);
  // 花带叶片簇卡片（红黄混植；替代低面数球体“圆点花”，与叶片簇同批处理，不新增材质桶）
  const flowerCard = createFoliageCardMaterial({
    seed: 823,
    // Wave 11 四季花带：绯红 / 鎏金 / 紫罗兰 / 叶绿混植（复用同一花叶卡片材质桶）
    palette: ['#b84a44', '#cc6255', '#d39a45', '#dcb955', '#a63f39', '#8b5fb5', '#a878cf', '#6a8444'],
    leaves: 120,
    roughness: 0.92,
  });
  ensureSrgb(flowerCard.map);
  ensureSrgb(flowerCard.emissiveMap);

  const groundPaving = palette.standard('gov-ground', { color: 0xffffff, roughness: 0.93, map: plazaTex });
  const axisPaving = palette.standard('gov-axis-paving', { color: 0xffffff, roughness: 0.9, map: axisTex });
  // Wave 12 实景校准（2021-07 观鱼大街 / 湖陵二路街景）：山东市政冷灰花岗岩基调，
  // 同亮度替换原暖米色石材，主楼立面/门楼/围墙/花池统一为冷灰白石材面板观感。
  const graniteLight = palette.standard('gov-granite-light', { color: 0xa6acab, roughness: 0.88 });
  const graniteMid = palette.standard('gov-granite-mid', { color: 0x878c8d, roughness: 0.88 });
  const graniteDeep = palette.standard('gov-granite-deep', { color: 0x5d6264, roughness: 0.86 });
  const stoneBeige = palette.standard('gov-stone-beige', { color: 0x979d9c, roughness: 0.86 });
  const stoneWhite = palette.standard('gov-stone-white', { color: 0xb0b5b3, roughness: 0.82 });
  const facadeBase = palette.standard('gov-facade-base', { color: 0xffffff, roughness: 0.85, map: facadeBaseTex });
  const facadeUpper = palette.standard('gov-facade-upper', { color: 0xffffff, roughness: 0.88, map: facadeUpperTex });
  const facadeTrim = palette.standard('gov-facade-trim', { color: 0xa9afac, roughness: 0.8 });
  const facadeAccent = palette.standard('gov-facade-accent', { color: 0x6b7073, roughness: 0.86 });
  const porticoBack = palette.standard('gov-portico-back', { color: 0x6d7375, roughness: 0.9 });
  const soffitStone = palette.standard('gov-soffit-stone', { color: 0x454a4c, roughness: 0.92 });
  const marbleStep = palette.standard('gov-marble-step', { color: 0xffffff, roughness: 0.5, metalness: 0.08, map: marbleStepTex });
  const windowMat = palette.standard('gov-window', { color: 0xffffff, roughness: 0.26, metalness: 0.35, map: windowTex });
  const metalDark = palette.standard('gov-metal-dark', { color: PALETTE.metalDark, roughness: 0.55, metalness: 0.5 });
  const metalLight = palette.standard('gov-metal-light', { color: PALETTE.metalLight, roughness: 0.4, metalness: 0.65 });
  const gold = palette.standard('gov-gold', { color: PALETTE.goldBright, roughness: 0.36, metalness: 0.68 });
  // 国徽：红底与鎏金件独立成材质，黄昏起柔和自发光保证远距离可读（午后无自发光）
  const emblemRed = bindDuskEmissive(
    palette.standard('gov-emblem-red', {
      color: 0xb0221b,
      roughness: 0.48,
      metalness: 0.12,
      emissive: 0x8f1a12,
      emissiveIntensity: 0,
    }),
    0,
    0.25,
    0.7,
  );
  const emblemGold = bindDuskEmissive(
    palette.standard('gov-emblem-gold', {
      color: PALETTE.goldBright,
      roughness: 0.36,
      metalness: 0.68,
      emissive: 0xa87a34,
      emissiveIntensity: 0,
    }),
    0.05,
    0.35,
    0.85,
  );
  // Wave 11 国徽浮雕圆盘：512×512 程序化贴图（深红漆地 + 鎏金浮雕），
  // 阁楼山花 / 屋顶山花 / 门楼三处国徽共用同一贴图与材质实例（合批进既有不透明贴图桶）。
  const emblemMedallionTex = ensureSrgb(createEmblemMedallionTexture());
  const emblemMedallionMat = bindDuskEmissive(
    palette.standard('gov-emblem-medallion', {
      color: 0xffffff,
      roughness: 0.6,
      metalness: 0.05,
      map: emblemMedallionTex,
      emissive: 0x6b2a16,
      emissiveIntensity: 0,
    }),
    0,
    0.2,
    0.55,
  );
  // 屋顶“鱼台县人民政府”标识背板：深红漆面 + 鎏金大字（红金高对比，24 m 外仍可辨）
  const roofSignBack = palette.standard('gov-roof-sign-back', {
    color: 0x8f1e19,
    roughness: 0.62,
    metalness: 0.08,
    emissive: 0x2a0604,
    emissiveIntensity: 0.35,
  });
  const ironDark = palette.standard('gov-iron-dark', { color: 0x262b2f, roughness: 0.5, metalness: 0.62 });
  const soil = palette.standard('gov-soil', { color: 0x4f4031, roughness: 1 });
  const hedge = palette.standard('gov-hedge', { color: 0x2e4a2a, roughness: 0.95, flatShading: true });
  const trunk = palette.standard('gov-trunk', { color: 0x4d3d30, roughness: 0.95 });
  const lampPole = palette.standard('gov-lamp-pole', { color: 0x4c5257, roughness: 0.5, metalness: 0.55 });
  // 庭院灯 / 柱头球灯 / 围栏球灯：白昼几乎不发光，黄昏点亮并进入 bloom
  const lampGlow = bindDuskEmissive(
    palette.standard('gov-lamp-glow', {
      color: 0xfff4de,
      roughness: 0.4,
      emissive: 0xffdca0,
      emissiveIntensity: 0,
    }),
    0.14,
    0.55,
    1.25,
  );
  const glassDoor = palette.standard('gov-glass-door', { color: PALETTE.glassDark, roughness: 0.2, metalness: 0.4 });
  const plaqueIvory = palette.standard('gov-plaque-ivory', { color: 0xe8e1ce, roughness: 0.55 });

  /* ---------------- 建筑泛光：暖色洗墙贴图 + 灯具 ---------------- */
  const uplightWashTex = ensureSrgb(createCanvasTexture(128, 256, (ctx, w, h) => {
    const v = ctx.createLinearGradient(0, 0, 0, h);
    v.addColorStop(0, 'rgba(255,198,120,0)');
    v.addColorStop(0.52, 'rgba(255,200,124,0.2)');
    v.addColorStop(0.86, 'rgba(255,206,134,0.72)');
    v.addColorStop(1, 'rgba(255,216,150,0.95)');
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'destination-in';
    const edge = ctx.createLinearGradient(0, 0, w, 0);
    edge.addColorStop(0, 'rgba(0,0,0,0)');
    edge.addColorStop(0.14, 'rgba(0,0,0,1)');
    edge.addColorStop(0.86, 'rgba(0,0,0,1)');
    edge.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = edge;
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
  }));
  const downlightWashTex = ensureSrgb(createCanvasTexture(128, 256, (ctx, w, h) => {
    const v = ctx.createLinearGradient(0, 0, 0, h);
    v.addColorStop(0, 'rgba(255,214,146,0.95)');
    v.addColorStop(0.42, 'rgba(255,200,124,0.34)');
    v.addColorStop(1, 'rgba(255,192,108,0)');
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'destination-in';
    const edge = ctx.createLinearGradient(0, 0, w, 0);
    edge.addColorStop(0, 'rgba(0,0,0,0)');
    edge.addColorStop(0.1, 'rgba(0,0,0,1)');
    edge.addColorStop(0.9, 'rgba(0,0,0,1)');
    edge.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = edge;
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
  }));
  const washUpMat = bindDuskFlood(
    new THREE.MeshBasicMaterial({
      map: uplightWashTex,
      color: uplightWashTex ? 0xffffff : 0xffc884,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
    (material, factor) => {
      material.opacity = 0.5 * factor;
    },
  );
  const washDownMat = bindDuskFlood(
    new THREE.MeshBasicMaterial({
      map: downlightWashTex,
      color: downlightWashTex ? 0xffffff : 0xffc076,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
    (material, factor) => {
      material.opacity = 0.5 * factor;
    },
  );
  // 柱身洗墙：贴合圆柱外壁的加色壳（底亮顶灭，无横向硬边），沿柱周任意视角都成立
  const columnWashTex = ensureSrgb(createCanvasTexture(64, 256, (ctx, w, h) => {
    const v = ctx.createLinearGradient(0, 0, 0, h);
    v.addColorStop(0, 'rgba(255,198,124,0)');
    v.addColorStop(0.4, 'rgba(255,196,120,0.08)');
    v.addColorStop(0.75, 'rgba(255,200,126,0.34)');
    v.addColorStop(1, 'rgba(255,212,148,0.86)');
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, w, h);
  }));
  const washColumnMat = bindDuskFlood(
    new THREE.MeshBasicMaterial({
      map: columnWashTex,
      color: columnWashTex ? 0xffffff : 0xffc884,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.FrontSide,
    }),
    (material, factor) => {
      material.opacity = 0.5 * factor;
    },
  );
  const floodFixture = bindDuskFlood(
    palette.standard('gov-flood-fixture', {
      color: 0xfff0d6,
      roughness: 0.42,
      emissive: 0xffc070,
      emissiveIntensity: 0,
    }),
    (material, factor) => {
      material.emissiveIntensity = 2.8 * factor;
    },
  );
  // 保留材质实例以便全部灯具合批为一个网格，且合批后 onBeforeRender 仍驱动自发光
  floodFixture.userData.landmarkTextured = true;

  /**
   * 建筑泛光洗墙平面：先按材质归集，再统一合成为 InstancedMesh（每材质 1 个 draw call）。
   * 所有洗墙平面共享 `washUpMat` / `washDownMat`，合批后 onBeforeRender 仍逐帧驱动透明度，
   * 不破坏黄昏渐变；`main` 子组为恒等变换，故平面坐标即地标局部坐标。
   */
  interface WashPlaneItem {
    w: number;
    h: number;
    x: number;
    y: number;
    z: number;
    ry: number;
  }
  const washUpItems: WashPlaneItem[] = [];
  const washDownItems: WashPlaneItem[] = [];
  const addWashPlane = (
    _parent: THREE.Object3D,
    material: THREE.Material,
    width: number,
    height: number,
    x: number,
    yCenter: number,
    z: number,
    rotationY = 0,
  ): void => {
    const item: WashPlaneItem = { w: width, h: height, x, y: yCenter, z, ry: rotationY };
    if (material === washUpMat) washUpItems.push(item);
    else if (material === washDownMat) washDownItems.push(item);
    else {
      // 未登记材质回退为单网格（保留共享材质与 onBeforeRender 驱动）
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), material);
      mesh.position.set(x, yCenter, z);
      mesh.rotation.y = rotationY;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.userData.preserveShadows = true;
      mesh.userData.noMerge = true;
      _parent.add(mesh);
    }
  };
  const flushWashPlanes = (): void => {
    const batches: Array<[THREE.Material, WashPlaneItem[]]> = [
      [washUpMat, washUpItems],
      [washDownMat, washDownItems],
    ];
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const euler = new THREE.Euler();
    const scale = new THREE.Vector3();
    for (const [material, items] of batches) {
      if (items.length === 0) continue;
      const wash = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), material, items.length);
      items.forEach((item, index) => {
        position.set(item.x, item.y, item.z);
        euler.set(0, item.ry, 0);
        quaternion.setFromEuler(euler);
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
    }
    washUpItems.length = 0;
    washDownItems.length = 0;
  };

  const addFloodFixture = (
    parent: THREE.Object3D,
    width: number,
    height: number,
    depth: number,
    x: number,
    yBottom: number,
    z: number,
    rotationY = 0,
  ): THREE.Mesh => {
    const mesh = addBox(parent, floodFixture, width, height, depth, x, yBottom, z, rotationY);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.userData.preserveShadows = true;
    return mesh;
  };

  /* ---------------- 国徽（512×512 浮雕圆盘 + 立体鎏金环 bezel + 深色背板） ---------------- */
  const buildNationalEmblem = (parent: THREE.Object3D, x: number, y: number, z: number, scale: number): THREE.Group => {
    const emblem = new THREE.Group();
    emblem.position.set(x, y, z);
    emblem.scale.setScalar(scale);
    parent.add(emblem);
    // 深色花岗岩背板略大于金环外径，形成一圈深色镶边，衬出红金对比
    const backing = new THREE.Mesh(new THREE.CircleGeometry(1.4, 40), graniteDeep);
    backing.position.z = -0.05;
    emblem.add(backing);
    // 深红漆底（保留 emblemRed 材质桶，同时作为贴图圆盘后方的暖色衬边）
    const disc = new THREE.Mesh(new THREE.CircleGeometry(1.16, 40), emblemRed);
    disc.position.z = 0.015;
    emblem.add(disc);
    // 512×512 国徽浮雕贴图圆盘：正面朝 +Z，CircleGeometry UV 正立（u 向右、v 向上，无镜像）
    const medallion = new THREE.Mesh(new THREE.CircleGeometry(1.16, 48), emblemMedallionMat);
    medallion.position.z = 0.032;
    emblem.add(medallion);
    // 立体鎏金环 bezel：外缘阶梯肋环 + 主环 + 内压边环（三环叠级浮雕感）
    const outerRib = new THREE.Mesh(new THREE.TorusGeometry(1.335, 0.042, 6, 48), emblemGold);
    outerRib.position.z = 0.005;
    emblem.add(outerRib);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(1.24, 0.075, 8, 48), emblemGold);
    ring.position.z = 0.03;
    emblem.add(ring);
    const bezel = new THREE.Mesh(new THREE.TorusGeometry(1.165, 0.028, 6, 48), emblemGold);
    bezel.position.z = 0.052;
    emblem.add(bezel);
    return emblem;
  };

  /* ---------------- 修剪柏树 / 造型松树 ---------------- */
  /** 柱状柏树：石质树池 + 树干 + 四层收分叶片簇（有机树冠，替代刻面圆锥叠层）。 */
  function constructCypress(
    parent: THREE.Object3D,
    x: number,
    z: number,
    height: number,
    radius: number,
    groundY: number,
  ): void {
    const cypress = new THREE.Group();
    cypress.position.set(x, groundY, z);
    parent.add(cypress);
    addBox(cypress, graniteMid, radius * 1.9, 0.18, radius * 1.9, 0, 0, 0);
    addBox(cypress, soil, radius * 1.55, 0.08, radius * 1.55, 0, 0.18, 0);
    addCylinder(cypress, trunk, radius * 0.16, radius * 0.22, height * 0.4, 0, 0.24, 0, 8);
    // 以 4.3 m / r=0.92 为基准，按 height 与 radius 线性缩放四层叶簇中心与半径
    const hs = height / 4.3;
    const rs = radius / 0.92;
    const layers: Array<[number, number]> = [
      [1.58, 1.0],
      [2.45, 0.9],
      [3.25, 0.72],
      [3.88, 0.46],
    ];
    layers.forEach(([ly, lr], index) => {
      addFoliageCluster(cypress, foliageCard, 0, ly * hs, 0, {
        radius: lr * rs,
        cards: 2,
        seed: Math.round(x * 13 + z * 7 + index * 11 + 5),
      });
    });
  }

  function constructPine(
    parent: THREE.Object3D,
    x: number,
    z: number,
    scale: number,
    seed: number,
    groundY: number,
  ): void {
    const pine = new THREE.Group();
    pine.position.set(x, groundY, z);
    pine.scale.setScalar(scale);
    parent.add(pine);
    addBox(pine, graniteMid, 1.9, 0.2, 1.9, 0, 0, 0);
    addBox(pine, soil, 1.55, 0.08, 1.55, 0, 0.2, 0);
    addCylinder(pine, trunk, 0.14, 0.24, 2.9, 0, 0.24, 0, 8);
    // 云片状层叠树冠（造型黑松）
    const pads: Array<[number, number, number, number]> = [
      [0, 4.35, 0, 1.45],
      [-1.35, 3.72, 0.25, 1.22],
      [1.35, 3.84, -0.2, 1.2],
      [0.2, 3.25, 1.05, 1.08],
      [-0.25, 3.35, -1.0, 1.06],
      [0.1, 2.86, 0.05, 0.85],
    ];
    pads.forEach(([px, py, pz, pr], index) => {
      addFoliageCluster(pine, foliageCard, px, py, pz, { radius: pr, cards: 4, seed: seed + index * 23 });
    });
  }

  /* ---------------- 院落地面与中轴铺装 ---------------- */
  // 院落台地顶面抬至 GROUND_Y（0.18 m），压住世界地块/支路层（≤0.16 m），前广场不再露出黄色路标线
  const groundSlab = addBox(group, groundPaving, 134, GROUND_Y, 106, 0, 0, 1);
  groundSlab.castShadow = false;
  groundSlab.userData.preserveShadows = true;
  // 中轴引导铺装（从大门至主楼门廊台阶）
  const axisStrip = addBox(group, axisPaving, 10.4, 0.03, 50, 0, GROUND_Y, 29);
  axisStrip.castShadow = false;
  axisStrip.userData.preserveShadows = true;
  for (const side of [-1, 1]) {
    // 边带在国旗杆圆形拼花处断开（拼花中心已东移至 FLAGPOLE_X=2.2，半径 5.62）：
    // 西侧边带与拼花不相交 → 保持连续；东侧边带在 z ∈ [17.0, 27.0] 断开让出拼花外缘。
    const spans: Array<readonly [number, number]> =
      side < 0
        ? [[4, 54]]
        : [
            [4, 17.0],
            [27.0, 54],
          ];
    for (const [zStart, zEnd] of spans) {
      const edgeBand = addBox(group, graniteMid, 0.75, 0.05, zEnd - zStart, side * 5.58, GROUND_Y, (zStart + zEnd) / 2);
      edgeBand.castShadow = false;
      edgeBand.userData.preserveShadows = true;
    }
  }
  for (let z = 8; z <= 50; z += 7) {
    // 圆形拼花范围内跳过横向分带与金色镶块（避免与拼花顶面共面闪烁；拼花覆盖 z 16.4–27.6）
    if (Math.abs(z - FLAGPOLE_Z) < 5.8) continue;
    const crossBand = addBox(group, graniteMid, 10.4, 0.035, 0.34, 0, GROUND_Y + 0.005, z);
    crossBand.castShadow = false;
    crossBand.userData.preserveShadows = true;
    const inlay = addBox(group, gold, 0.9, 0.045, 0.9, 0, GROUND_Y, z, Math.PI / 4);
    inlay.castShadow = false;
    inlay.userData.preserveShadows = true;
  }
  // 国旗杆台周边圆形石材拼花（随旗杆东移 FLAGPOLE_X，东缘 7.82 m 略探出中轴带压在东侧边带缺口上）
  const medallionRing = addCylinder(group, graniteDeep, 5.62, 5.62, 0.035, FLAGPOLE_X, GROUND_Y, FLAGPOLE_Z, 48);
  medallionRing.castShadow = false;
  medallionRing.userData.preserveShadows = true;
  const medallion = addCylinder(group, graniteMid, 5.22, 5.22, 0.045, FLAGPOLE_X, GROUND_Y, FLAGPOLE_Z, 48);
  medallion.castShadow = false;
  medallion.userData.preserveShadows = true;

  /* ---------------- 共享五星红旗材质（地面旗杆 + 屋顶旗杆复用同一实例） ---------------- */
  // 屋顶双旗杆与地面国旗杆共用同一 CanvasTexture / MeshStandardMaterial 实例，
  // 合批后落入同一材质桶，不新增材质、贴图或 draw call。
  let sharedFlagMaterial: THREE.MeshStandardMaterial | null = null;
  const getSharedFlagMaterial = (): THREE.MeshStandardMaterial => {
    if (sharedFlagMaterial) return sharedFlagMaterial;
    const flagTex = ensureSrgb(createCanvasTexture(512, 341, (ctx, w, h) => {
      const u = h / 20;
      ctx.fillStyle = '#d7241d';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#f3cf46';
      // 大五角星
      drawStar(ctx, 5 * u, 5 * u, 3 * u, 3 * u * 0.382, -Math.PI / 2);
      // 四颗小五角星（各有一角指向大星中心）
      const smallStars: Array<[number, number]> = [
        [10, 2],
        [12, 4],
        [12, 7],
        [10, 9],
      ];
      for (const [gx, gy] of smallStars) {
        const px = gx * u;
        const py = gy * u;
        const rotation = Math.atan2(5 * u - py, 5 * u - px);
        drawStar(ctx, px, py, u, u * 0.382, rotation);
      }
      // 旗面轻微明暗（织物折光）
      const shade = ctx.createLinearGradient(0, 0, 0, h);
      shade.addColorStop(0, 'rgba(245,245,245,0.1)');
      shade.addColorStop(0.5, 'rgba(0,0,0,0)');
      shade.addColorStop(1, 'rgba(0,0,0,0.14)');
      ctx.fillStyle = shade;
      ctx.fillRect(0, 0, w, h);
    }));
    sharedFlagMaterial = new THREE.MeshStandardMaterial({
      color: flagTex ? 0xffffff : PALETTE.redFlag,
      map: flagTex,
      side: THREE.DoubleSide,
      roughness: 0.78,
      metalness: 0,
    });
    return sharedFlagMaterial;
  };

  /* ---------------- 主楼 ---------------- */
  buildMainBuilding();

  function buildMainBuilding(): void {
    const main = new THREE.Group();
    group.add(main);

    // 基座（1–2 层石材）
    addBox(main, facadeBase, 88, 9.0, 22, 0, BASE, -30);
    // 深色花岗岩勒脚（压住建筑底部，形成落地阴影）
    addBox(main, graniteDeep, 88.9, 0.58, 22.9, 0, BASE, -30);
    // 基座横向石材线脚
    for (const y of [3.1, 6.05]) {
      addBox(main, facadeAccent, 88.5, 0.2, 22.4, 0, BASE + y, -30);
    }
    // 基座顶檐口
    addBox(main, facadeTrim, 89.4, 0.5, 23.0, 0, BASE + 8.82, -30);
    addBox(main, facadeAccent, 90.2, 0.24, 23.8, 0, BASE + 8.58, -30);

    // 上部主体（3–6 层）
    const upperZ = -30.2;
    const upperW = 82;
    const upperD = 20.4;
    const upperY = BASE + 9.0;
    const upperH = 14.5;
    const roofY = upperY + upperH;
    addBox(main, facadeUpper, upperW, upperH, upperD, 0, upperY, upperZ);

    // 竖向石材壁柱（中央与两端）
    for (const px of [-39.5, -29, -19, -9.5, 9.5, 19, 29, 39.5]) {
      addBox(main, facadeTrim, 1.15, upperH, 0.5, px, upperY, upperZ + upperD / 2 + 0.14);
    }
    // 每层腰线
    for (const fy of [3.62, 7.25, 10.87]) {
      addBox(main, facadeTrim, upperW + 0.5, 0.26, upperD + 0.6, 0, upperY + fy - 0.12, upperZ);
    }
    // 檐口（顶部庄重挑檐）
    addBox(main, facadeTrim, upperW + 1.6, 0.55, upperD + 1.8, 0, roofY - 0.6, upperZ);
    addBox(main, facadeAccent, upperW + 2.2, 0.24, upperD + 2.4, 0, roofY - 0.82, upperZ);
    // 屋顶板与女儿墙
    addBox(main, graniteMid, upperW, 0.3, upperD, 0, roofY, upperZ);
    addBox(main, stoneBeige, upperW + 0.4, 1.1, 0.5, 0, roofY, upperZ + upperD / 2 - 0.25);
    addBox(main, stoneBeige, upperW + 0.4, 1.1, 0.5, 0, roofY, upperZ - upperD / 2 + 0.25);
    for (const side of [-1, 1]) {
      addBox(main, stoneBeige, 0.5, 1.1, upperD, side * (upperW / 2 - 0.25), roofY, upperZ);
    }
    // 屋顶设备间与楼梯间
    addBox(main, facadeAccent, 13, 2.4, 7.5, 0, roofY + 0.3, upperZ - 3.2);
    addBox(main, facadeTrim, 13.6, 0.24, 8.1, 0, roofY + 2.7, upperZ - 3.2);
    for (const side of [-1, 1]) {
      addBox(main, facadeAccent, 5.2, 2.0, 6.0, side * 27, roofY + 0.3, upperZ - 1.8);
    }

    // 两翼对称翼楼（五层，略前凸）
    for (const side of [-1, 1]) {
      const wx = side * 35;
      const wz = -27;
      // 翼楼基座
      addBox(main, facadeBase, 21, 8.0, 27, wx, BASE, wz);
      addBox(main, graniteDeep, 21.6, 0.5, 27.6, wx, BASE, wz);
      addBox(main, facadeTrim, 21.5, 0.4, 27.6, wx, BASE + 7.82, wz);
      // 翼楼主体
      const wingY = BASE + 8.0;
      const wingH = 12.2;
      const wingTop = wingY + wingH;
      addBox(main, facadeUpper, 19.4, wingH, 25.4, wx, wingY, wz);
      // 翼楼檐口
      addBox(main, facadeTrim, 20.4, 0.48, 26.4, wx, wingTop - 0.5, wz);
      addBox(main, facadeAccent, 20.9, 0.16, 26.9, wx, wingTop - 0.66, wz);
      // 翼楼女儿墙
      addBox(main, stoneBeige, 19.8, 1.0, 0.45, wx, wingTop, wz + 25.4 / 2 - 0.22);
      addBox(main, stoneBeige, 19.8, 1.0, 0.45, wx, wingTop, wz - 25.4 / 2 + 0.22);
      for (const es of [-1, 1]) {
        addBox(main, stoneBeige, 0.45, 1.0, 25.4, wx + es * (19.4 / 2 - 0.22), wingTop, wz);
      }
      // 翼楼腰线
      for (const fy of [3.4, 6.8, 10.2]) {
        addBox(main, facadeTrim, 19.8, 0.22, 25.8, wx, wingY + fy, wz);
      }
      // 翼楼檐口暖色洗墙（位于深色饰带之前，顶边与檐口齐平，不越过檐口轮廓）
      addWashPlane(main, washDownMat, 19.4, 3.0, wx, wingTop - 1.54, wz + 26.4 / 2 + 0.37);
    }

    // 中央挑高门廊（基座、六柱、檐部与山花式阁楼）
    const platformTop = BASE + 1.45;
    addBox(main, stoneBeige, 26.4, 1.45, 8.6, 0, BASE, -14.75);
    addBox(main, graniteDeep, 26.6, 0.16, 8.8, 0, BASE, -14.75);
    // 门前大台阶（5 级深灰大理石踏面，向下展开）
    for (let i = 1; i <= 5; i += 1) {
      const top = platformTop - i * 0.29;
      const w = 26.4 + i * 1.5;
      const zc = -10.45 - 0.26 + i * 0.52;
      addBox(main, marbleStep, w, top - BASE, 0.52, 0, BASE, zc);
      // 踏步前沿浅色防滑条
      addBox(main, graniteLight, w - 0.2, 0.04, 0.08, 0, top - 0.03, zc + 0.23);
    }
    // 门廊台面压顶（深灰大理石收边）
    addBox(main, marbleStep, 26.4, 0.12, 8.6, 0, platformTop - 0.12, -14.75);
    // 台阶两侧石栏板
    for (const side of [-1, 1]) {
      addBox(main, stoneWhite, 0.55, 0.95, 2.9, side * 16.0, BASE, -9.0);
      addBox(main, stoneBeige, 0.78, 0.16, 3.1, side * 16.0, BASE + 0.95, -9.0);
    }

    // 门廊内退深色背墙（形成真实进深阴影，衬托柱廊）
    const colTop = 14.42;
    addBox(main, porticoBack, 23.8, colTop - platformTop - 0.1, 0.26, 0, platformTop, -19.0);
    // 内退门洞深色石材门套 + 玻璃大门与金色门棂
    addBox(main, marbleStep, 11.8, 5.95, 0.32, 0, platformTop, -18.82);
    addBox(main, glassDoor, 9.6, 4.7, 0.18, 0, platformTop + 0.15, -18.62);
    for (const gx of [-3.2, 0, 3.2]) {
      addBox(main, gold, 0.16, 4.7, 0.26, gx, platformTop + 0.15, -18.52);
    }
    addBox(main, gold, 9.6, 0.16, 0.26, 0, platformTop + 4.69, -18.52);
    addBox(main, gold, 9.6, 0.13, 0.26, 0, platformTop + 2.42, -18.52);
    for (const side of [-1, 1]) {
      addBox(main, graniteDeep, 0.72, 6.25, 0.5, side * 6.15, platformTop, -18.7);
    }
    // 门廊背墙暖色上射洗墙（位于金色门棂之前 0.13 m，避免与门棂共面闪烁）
    addWashPlane(main, washUpMat, 23.2, 12.1, 0, platformTop + 6.05, -18.26);

    // 六根通高圆柱（柱础、柱箍、柱头、柱顶石）
    const columnXs = [-11.2, -6.72, -2.24, 2.24, 6.72, 11.2];
    for (const cx of columnXs) {
      addBox(main, stoneBeige, 1.34, 0.5, 1.34, cx, platformTop, -11.7);
      addCylinder(main, graniteLight, 0.62, 0.66, 0.22, cx, platformTop + 0.5, -11.7, 16);
      addCylinder(main, stoneWhite, 0.46, 0.52, colTop - platformTop - 0.72, cx, platformTop + 0.72, -11.7, 16);
      addCylinder(main, graniteMid, 0.57, 0.57, 0.16, cx, colTop - 0.94, -11.7, 16);
      // 柱头（双环收分）
      addBox(main, stoneBeige, 1.32, 0.3, 1.32, cx, colTop - 0.46, -11.7);
      addBox(main, facadeTrim, 1.6, 0.16, 1.6, cx, colTop - 0.16, -11.7);
      // 柱脚地面暖色上射灯
      addBox(main, metalDark, 0.36, 0.2, 0.3, cx, platformTop, -10.74);
      addFloodFixture(main, 0.27, 0.06, 0.2, cx, platformTop + 0.2, -10.74);
      // 檐下筒灯
      addFloodFixture(main, 0.2, 0.05, 0.2, cx, colTop - 0.21, -13.4);
    }
    // 柱身暖色上射洗墙：贴合柱面外径的加色圆柱壳（实例化，单次 draw call），黄昏自柱脚向上渐隐
    const columnWashHeight = 11.46;
    const columnWashGeo = new THREE.CylinderGeometry(0.495, 0.565, columnWashHeight, 16, 1, true);
    const columnWash = new THREE.InstancedMesh(columnWashGeo, washColumnMat, columnXs.length);
    const columnWashMatrix = new THREE.Matrix4();
    const columnWashY = platformTop + 0.72 + columnWashHeight / 2;
    columnXs.forEach((cx, index) => {
      columnWashMatrix.makeTranslation(cx, columnWashY, -11.7);
      columnWash.setMatrixAt(index, columnWashMatrix);
    });
    columnWash.instanceMatrix.needsUpdate = true;
    columnWash.computeBoundingSphere();
    columnWash.castShadow = false;
    columnWash.receiveShadow = false;
    columnWash.userData.preserveShadows = true;
    columnWash.userData.noMerge = true;
    main.add(columnWash);
    // 门廊吊顶（深色石材形成柱廊阴影）
    addBox(main, soffitStone, 26.0, 0.16, 8.4, 0, colTop - 0.16, -14.75);
    // 门廊檐部（额枋 + 深色饰带 + 挑檐）
    addBox(main, stoneBeige, 27.6, 1.55, 9.0, 0, colTop, -14.75);
    addBox(main, facadeAccent, 27.8, 0.42, 9.2, 0, colTop + 0.58, -14.75);
    addBox(main, facadeTrim, 29.0, 0.34, 10.0, 0, colTop + 1.55, -14.75);
    // 阁楼（山花式；加高 0.7 m 以容纳放大的国徽，提升 Shot 11 远距辨识度）
    const atticY = colTop + 1.9; // 16.32
    const atticH = 3.2;
    addBox(main, facadeUpper, 17.5, atticH, 5.2, 0, atticY, -14.3);
    addBox(main, facadeTrim, 18.4, 0.3, 5.9, 0, atticY + atticH, -14.3);
    // 阁楼两侧小立柱
    for (const side of [-1, 1]) {
      addBox(main, stoneWhite, 1.0, atticH - 0.1, 1.0, side * 9.6, atticY, -12.0);
    }
    // 门廊檐口暖色洗墙 + 主楼檐口暖色洗墙（顶边收在挑檐上皮以内，避免悬空光带）
    addWashPlane(main, washDownMat, 27.4, 3.4, 0, colTop + 0.17, -9.63);
    addWashPlane(main, washDownMat, 81.6, 3.6, 0, roofY - 1.87, upperZ + upperD / 2 + 1.34);
    // 山花阁楼国徽龛位暖色上射洗墙（位于国徽背板之后 4.4 cm，随加高后的龛位放大）
    addWashPlane(main, washUpMat, 3.4, 3.08, 0, atticY + atticH / 2 - 0.02, -11.615);

    // 锯齿状齿饰（主楼檐口、翼楼檐口、门廊檐口）
    const dentilItems: InstancedBoxItem[] = [];
    for (let x = -40.2; x <= 40.21; x += 1.15) {
      dentilItems.push({ w: 0.42, h: 0.32, d: 0.42, x, y: roofY - 1.0, z: upperZ + upperD / 2 + 0.98 });
    }
    for (const side of [-1, 1]) {
      const wx = side * 35;
      const wingTop = BASE + 8.0 + 12.2;
      for (let ox = -9.2; ox <= 9.21; ox += 0.95) {
        dentilItems.push({ w: 0.34, h: 0.26, d: 0.36, x: wx + ox, y: wingTop - 0.88, z: -14.12 });
      }
    }
    for (let x = -13.6; x <= 13.61; x += 0.8) {
      dentilItems.push({ w: 0.32, h: 0.3, d: 0.4, x, y: colTop + 1.4, z: -10.1 });
    }
    addInstancedBoxes(main, facadeTrim, dentilItems);

    /* ---------------- 主楼山花阁楼国徽 ---------------- */
    // 国徽直径 2.8 m×1.12≈3.14 m（背板半径 1.4×1.12=1.568 ≤ 阁楼半高 1.6），居中于山花饰面
    buildNationalEmblem(main, 0, atticY + atticH / 2, -14.3 + 2.6 + 0.185, 1.12);

    /* ---------------- 立面窗格（实例化） ---------------- */
    const windowItems: InstancedBoxItem[] = [];
    const frameItems: InstancedBoxItem[] = [];
    const pushFront = (x: number, yCenter: number, faceZ: number, w: number, h: number): void => {
      frameItems.push({ w: w + 0.36, h: h + 0.36, d: 0.1, x, y: yCenter, z: faceZ + 0.04 });
      windowItems.push({ w, h, d: 0.12, x, y: yCenter, z: faceZ + 0.11 });
    };
    const pushSide = (faceX: number, z: number, yCenter: number, w: number, h: number, dir: number): void => {
      frameItems.push({ w: 0.1, h: h + 0.36, d: w + 0.36, x: faceX + dir * 0.04, y: yCenter, z });
      windowItems.push({ w: 0.12, h, d: w, x: faceX + dir * 0.11, y: yCenter, z });
    };

    const mainFrontZ = upperZ + upperD / 2; // -20.0
    const wingFrontZ = -27 + 25.4 / 2; // -14.3
    const wingBaseFrontZ = -27 + 27 / 2; // -13.5
    const baseFrontZ = -30 + 22 / 2; // -19.0

    // 主楼上部正面：4 层窗
    const mainRows = [upperY + 2.3, upperY + 5.93, upperY + 9.55, upperY + 13.0];
    for (let rowIndex = 0; rowIndex < mainRows.length; rowIndex += 1) {
      const wy = mainRows[rowIndex] ?? upperY + 2.3;
      for (let x = -24; x <= 24.01; x += 4) {
        // 下部三层被中央门廊遮挡的区域留空
        if (rowIndex < 3 && Math.abs(x) < 14) continue;
        pushFront(x, wy, mainFrontZ, 1.7, 1.9);
      }
    }
    // 主楼门廊上部两侧窗
    for (const wx of [-19.5, 19.5]) {
      pushFront(wx, upperY + 9.55, mainFrontZ, 2.4, 2.2);
    }

    // 主楼基座正面：两排窗（门廊两侧）
    for (const by of [BASE + 2.2, BASE + 5.4]) {
      for (let x = -40; x <= 40.01; x += 4.4) {
        if (Math.abs(x) < 15) continue;
        pushFront(x, by + 0.9, baseFrontZ, 2.2, 2.4);
      }
    }
    // 主楼侧面（±44 m 基座、±41 m 上部）
    for (const side of [-1, 1]) {
      for (const by of [BASE + 2.2, BASE + 5.4]) {
        for (let z = -38; z <= -22.01; z += 3.6) {
          pushSide(side * 44, z, by + 0.9, 2.0, 2.4, side);
        }
      }
      for (let row = 0; row < 4; row += 1) {
        const wy = (mainRows[row] ?? upperY + 2.3) + 0.1;
        for (let z = -38.5; z <= -21.5; z += 3.6) {
          pushSide(side * 41, z, wy, 1.6, 1.9, side);
        }
      }
    }

    // 翼楼正面与侧窗
    for (const side of [-1, 1]) {
      const cx = side * 35;
      const wingY = BASE + 8.0;
      for (const wy of [wingY + 2.2, wingY + 5.55, wingY + 8.9]) {
        for (const ox of [-6.6, -3.3, 0, 3.3, 6.6]) {
          pushFront(cx + ox, wy, wingFrontZ, 1.55, 1.75);
        }
      }
      for (const wy of [BASE + 2.2, BASE + 5.5]) {
        for (const ox of [-7.2, -3.6, 0, 3.6, 7.2]) {
          pushFront(cx + ox, wy + 0.85, wingBaseFrontZ, 1.85, 2.15);
        }
      }
      const wingOuterX = side * (35 + 9.7);
      for (const wy of [wingY + 2.2, wingY + 5.55, wingY + 8.9]) {
        for (let z = -37; z <= -17.01; z += 3.8) {
          pushSide(wingOuterX, z, wy, 1.6, 1.75, side);
        }
      }
      for (const wy of [BASE + 2.2, BASE + 5.5]) {
        for (let z = -37.5; z <= -16.5; z += 3.8) {
          pushSide(side * (35 + 10.5), z, wy + 0.85, 1.8, 2.15, side);
        }
      }
      // 翼楼朝向主楼的内侧窗
      const wingInnerX = side * (35 - 9.7);
      for (const wy of [wingY + 2.2, wingY + 5.55, wingY + 8.9]) {
        for (const z of [-15.2, -12.5]) {
          pushSide(wingInnerX, z, wy, 1.5, 1.75, -side);
        }
      }
    }
    addInstancedBoxes(main, facadeTrim, frameItems);
    addInstancedBoxes(main, windowMat, windowItems);

    // 基座 / 翼楼基座暖色上射洗墙（居中于可见墙面，底边贴勒脚、顶边收在线脚下）
    for (const side of [-1, 1]) {
      addWashPlane(main, washUpMat, 10.6, 7.7, side * 18.85, BASE + 4.43, -18.55);
      addWashPlane(main, washUpMat, 19.6, 7.0, side * 35, BASE + 4.23, -13.1);
    }
    // 基座前暖色地埋投光灯（中央基座避开中央门廊；翼楼基座前移至立面之外，不再被翼楼体量吞没）
    for (const fx of [-18.5, 18.5]) {
      addBox(main, metalDark, 0.4, 0.22, 0.4, fx, GROUND_Y, -18.25);
      addFloodFixture(main, 0.3, 0.08, 0.3, fx, GROUND_Y + 0.22, -18.25);
    }
    for (const fx of [-41, -33.5, -26, 26, 33.5, 41]) {
      addBox(main, metalDark, 0.4, 0.22, 0.4, fx, GROUND_Y, -12.72);
      addFloodFixture(main, 0.3, 0.08, 0.3, fx, GROUND_Y + 0.22, -12.72);
    }

    /* ---------------- 屋顶红底鎏金大字“鱼台县人民政府”（抬高避让旗面投影） ---------------- */
    // 标高推导（Shot 11 机位 pos y=22、z=-815，焦距≈624 px）：
    //   旗面（y 20.96–23.89、z=-854.63）投影角 tan 0.217–0.291；
    //   牌底取 roofY+4.18=27.80 → 投影角 tan 0.314，高出旗面投影上沿 ≈15 px，旗面不再遮挡任何字；
    //   同时牌底在街面视点（y<10）仍高于旗面投影（tan 0.343–0.397 → 牌 top 31.8 为 tan 0.309），双向无遮挡。
    // 背板为深红漆面（30.8 × 4.0 m），字面 29.6 × 3.7 m（8:1 贴图 2048×256 无拉伸）居中贴板前 5 cm，
    // 鎏金宋体 900 加粗字高 3.26 m；桁架弦杆与斜撑全部收在背板之后 / 板底以下，不压字。
    const signBoardW = 30.8;
    const signBoardH = 4.0;
    const signBottomY = roofY + 4.18; // 27.80
    const signCenterY = signBottomY + signBoardH / 2; // 29.80
    const signZ = upperZ + upperD / 2 - 0.4; // -20.4 字面（位于背板前 5 cm）
    const signBoardZ = signZ - 0.2; // 背板 z -20.6..-20.3，板前 -20.45
    addBox(main, roofSignBack, signBoardW, signBoardH, 0.3, 0, signBottomY, signBoardZ);
    // 上下鎏金压边（位于字面上 / 下沿之外，不压字）
    addBox(main, gold, signBoardW + 0.36, 0.08, 0.36, 0, signBottomY - 0.08, signBoardZ);
    addBox(main, gold, signBoardW + 0.36, 0.08, 0.36, 0, signBottomY + signBoardH, signBoardZ);
    // 钢桁架：立柱（屋面 → 板顶）+ 上下弦杆 + 交叉斜撑
    const trussZ = signBoardZ - 0.3;
    const trussTopY = signBottomY + signBoardH + 0.22;
    const trussItems: InstancedBoxItem[] = [];
    for (let x = -15; x <= 15.01; x += 3.75) {
      trussItems.push({ w: 0.18, h: trussTopY - roofY, d: 0.18, x, y: (roofY + trussTopY) / 2, z: trussZ });
    }
    trussItems.push({ w: signBoardW + 0.2, h: 0.14, d: 0.14, x: 0, y: signBottomY - 0.1, z: trussZ });
    trussItems.push({ w: signBoardW + 0.2, h: 0.14, d: 0.14, x: 0, y: roofY + 2.35, z: trussZ });
    trussItems.push({ w: signBoardW + 0.2, h: 0.14, d: 0.14, x: 0, y: trussTopY - 0.08, z: trussZ });
    const braceTopY = signBottomY - 0.3;
    const braceBottomY = roofY + 0.35;
    const braceSpan = 7.5;
    const braceH = braceTopY - braceBottomY;
    const braceLen = Math.hypot(braceSpan, braceH);
    const braceAngle = Math.atan2(braceH, braceSpan);
    for (const bx of [-11.25, -3.75, 3.75, 11.25]) {
      trussItems.push({ w: braceLen, h: 0.08, d: 0.08, x: bx, y: (braceTopY + braceBottomY) / 2, z: trussZ + 0.02, rz: braceAngle });
      trussItems.push({ w: braceLen, h: 0.08, d: 0.08, x: bx, y: (braceTopY + braceBottomY) / 2, z: trussZ + 0.02, rz: -braceAngle });
    }
    addInstancedBoxes(main, metalDark, trussItems);
    const roofSign = addTextPlane(main, '鱼台县人民政府', 29.6, 3.7, 0, signCenterY, signZ, 0, {
      background: 'transparent',
      color: '#f6d78d',
      padding: 8,
      letterSpacing: 22,
      fontFamily: '"Songti SC", "STSong", "SimSun", "Noto Serif SC", "PingFang SC", serif',
      fontWeight: 900,
      fallbackColor: 0xf0cf82,
      textureWidth: 2048,
      textureHeight: 256,
      emissive: 0xffd27a,
      emissiveIntensity: 0.55,
    });
    const roofSignMat = roofSign.material as THREE.MeshStandardMaterial;
    ensureSrgb(roofSignMat.map);
    ensureSrgb(roofSignMat.emissiveMap);

    /* ---------------- Wave 10 政务冠顶：檐口冠带 · 中央国徽山花 · 屋顶旗杆 · 女儿墙分格 ---------------- */
    // 全部几何复用本文件既有材质桶（facadeTrim / facadeAccent / stoneWhite / stoneBeige / metalLight /
    // gold / emblemRed / emblemGold / graniteDeep / sharedFlagMaterial），全局合批后 0 新增根网格 /
    // draw call；不新增任何碰撞线段。南立面天际线自下而上依次为：
    // 女儿墙分格墩 → 三段式挑檐冠带 → 中央三角山花（内嵌国徽圆盘与鎏金环）→ 屋顶标识红底大字，
    // 冠带两侧 ±19.5 m 立对称五星红旗旗杆（位于标识牌 x∈[-15.4,15.4] 之外，不遮挡字面）。
    const parapetTopY = roofY + 1.1; // 24.72 m：既有女儿墙顶
    const crownFaceFrontZ = upperZ + upperD / 2; // -20.0 m：南侧女儿墙外皮
    const crownFaceBackZ = upperZ - upperD / 2; // -40.4 m：北侧女儿墙外皮
    const crownOuterHalfX = 42.0; // 挑檐冠带外挑至 ±42.0 m（与既有檐口挑檐 42.1 m 收齐）
    const crownGapHalfX = 9.2; // 中央 18.4 m 让位给国徽山花
    const crownRunW = crownOuterHalfX - crownGapHalfX; // 32.8 m
    const crownRunCenterX = (crownOuterHalfX + crownGapHalfX) / 2; // 25.6 m

    // 1) 三段式挑檐冠带：南/北各两段（中央断开），东西各一段贯通
    for (const [face, dir] of [
      [crownFaceFrontZ, 1],
      [crownFaceBackZ, -1],
    ] as const) {
      for (const side of [-1, 1]) {
        const cx = side * crownRunCenterX;
        addBox(main, facadeAccent, crownRunW, 0.14, 0.88, cx, parapetTopY - 0.2, face - dir * 0.1);
        addBox(main, facadeTrim, crownRunW, 0.32, 1.04, cx, parapetTopY, face - dir * 0.08);
        addBox(main, stoneWhite, crownRunW - 0.4, 0.18, 0.66, cx, parapetTopY + 0.32, face - dir * 0.04);
        addBox(main, facadeTrim, crownRunW - 0.2, 0.14, 0.86, cx, parapetTopY + 0.5, face - dir * 0.04);
      }
    }
    const crownSideFaceX = upperW / 2; // 41.0 m：东/西女儿墙外皮
    const crownSideLen = 21.28; // 衔接南/北冠带外缘（z ∈ [-40.84, -19.56]）
    for (const side of [-1, 1]) {
      const face = side * crownSideFaceX;
      const dir = side;
      addBox(main, facadeAccent, 0.88, 0.14, crownSideLen, face - dir * 0.1, parapetTopY - 0.2, upperZ);
      addBox(main, facadeTrim, 1.04, 0.32, crownSideLen, face - dir * 0.08, parapetTopY, upperZ);
      addBox(main, stoneWhite, 0.66, 0.18, crownSideLen, face - dir * 0.04, parapetTopY + 0.32, upperZ);
      addBox(main, facadeTrim, 0.86, 0.14, crownSideLen, face - dir * 0.04, parapetTopY + 0.5, upperZ);
    }
    // Wave 11 冠带齿饰：三段式挑檐跑道下的连续石齿（缩进冠带外缘 2 cm、压出阴影带 8 cm）
    const crownDentils: InstancedBoxItem[] = [];
    for (const [face, dir] of [
      [crownFaceFrontZ, 1],
      [crownFaceBackZ, -1],
    ] as const) {
      for (const side of [-1, 1]) {
        for (let dx = crownGapHalfX + 0.3; dx <= crownOuterHalfX - 0.3; dx += 0.62) {
          crownDentils.push({
            w: 0.28,
            h: 0.14,
            d: 0.16,
            x: side * dx,
            y: parapetTopY - 0.16,
            z: face + dir * 0.34,
          });
        }
      }
    }
    for (const side of [-1, 1]) {
      const face = side * crownSideFaceX;
      const dir = side;
      for (let dz = -39.3; dz <= -21.1; dz += 0.62) {
        crownDentils.push({
          w: 0.16,
          h: 0.14,
          d: 0.28,
          x: face + dir * 0.34,
          y: parapetTopY - 0.16,
          z: dz,
        });
      }
    }

    // 2) 中央国徽山花：石质基座 + 台阶收分 + 三角山花 + 斜檐压顶 + 鎏金顶饰 + 国徽圆盘
    const pedimentZ = crownFaceFrontZ - 0.1; // -20.10 m：山花正面，位于屋顶标识桁架（z≈-20.9）之前
    addBox(main, facadeAccent, 18.0, 0.14, 0.94, 0, parapetTopY - 0.2, crownFaceFrontZ - 0.1);
    addBox(main, facadeTrim, 18.6, 0.28, 1.1, 0, parapetTopY, crownFaceFrontZ - 0.08); // 24.72–25.00
    addBox(main, stoneWhite, 18.0, 0.14, 0.72, 0, parapetTopY + 0.28, crownFaceFrontZ - 0.14); // 25.00–25.14
    const tympanumBaseY = parapetTopY + 0.42; // 25.14 m
    const tympanumApexY = 27.46; // 山花尖顶（低于屋顶标识牌底 27.80 m，留 0.34 m 净空）
    const tympanumHalfW = 8.3; // 山花底宽 16.6 m
    const tympanumShape = new THREE.Shape();
    tympanumShape.moveTo(-tympanumHalfW, tympanumBaseY);
    tympanumShape.lineTo(tympanumHalfW, tympanumBaseY);
    tympanumShape.lineTo(0, tympanumApexY);
    tympanumShape.closePath();
    const tympanum = new THREE.Mesh(
      new THREE.ExtrudeGeometry(tympanumShape, { depth: 0.34, bevelEnabled: false, steps: 1 }),
      facadeTrim,
    );
    tympanum.position.z = pedimentZ - 0.34; // 前面 z=-20.10，背面 z=-20.44
    tympanum.castShadow = true;
    tympanum.receiveShadow = true;
    main.add(tympanum);
    const rakeLen = Math.hypot(tympanumHalfW, tympanumApexY - tympanumBaseY);
    const rakeAngle = Math.atan2(tympanumApexY - tympanumBaseY, tympanumHalfW);
    const rakeMidX = tympanumHalfW / 2 + 0.07;
    const rakeMidY = (tympanumBaseY + tympanumApexY) / 2 + 0.06;
    addInstancedBoxes(main, stoneWhite, [
      { w: rakeLen, h: 0.22, d: 0.54, x: -rakeMidX, y: rakeMidY, z: pedimentZ - 0.13, rz: rakeAngle },
      { w: rakeLen, h: 0.22, d: 0.54, x: rakeMidX, y: rakeMidY, z: pedimentZ - 0.13, rz: -rakeAngle },
    ]);
    // Wave 11 山花额枋齿饰（沿基座正面下沿连续石齿，与冠带齿饰同高同宽节奏）
    for (let dx = -8.6; dx <= 8.61; dx += 0.56) {
      crownDentils.push({ w: 0.3, h: 0.14, d: 0.18, x: dx, y: parapetTopY + 0.13, z: crownFaceFrontZ + 0.55 });
    }
    addInstancedBoxes(main, stoneWhite, crownDentils);
    // 山花尖顶石座 + 鎏金顶饰（基础方板 + 束腰 + 顶珠，总高收在标识牌底 27.80 m 之下）
    addBox(main, stoneWhite, 1.16, 0.12, 0.62, 0, tympanumApexY - 0.02, pedimentZ - 0.13);
    addBox(main, gold, 0.42, 0.04, 0.42, 0, tympanumApexY + 0.1, pedimentZ - 0.13);
    addBox(main, gold, 0.26, 0.05, 0.26, 0, tympanumApexY + 0.14, pedimentZ - 0.13);
    const apexOrb = new THREE.Mesh(new THREE.SphereGeometry(0.07, 8, 6), gold);
    apexOrb.position.set(0, tympanumApexY + 0.19 + 0.07, pedimentZ - 0.13);
    apexOrb.castShadow = true;
    main.add(apexOrb);
    // 国徽圆盘（深灰花岗岩背板半径 1.04 m、红底 + 鎏金环与五星，scale 0.74），
    // 居中于三角山花内，背板位于山花饰面之前 3.3 cm 避免共面。
    buildNationalEmblem(main, 0, 26.34, pedimentZ + 0.07, 0.74);

    // 3) 女儿墙分格墩（南/北各 4 根 + 四角大墩 + 东/西各 1 根），墩帽双阶收分
    //    转角大墩自既有檐口挑檐（y≈23.06）起立，避免角部悬空；其余墩自女儿墙顶起立。
    const crownPiers: InstancedBoxItem[] = [];
    const crownPierCaps: InstancedBoxItem[] = [];
    const pushCrownPier = (x: number, z: number, w: number, d: number, yBase: number, h: number): void => {
      crownPiers.push({ w, h, d, x, y: yBase + h / 2, z });
      crownPierCaps.push({ w: w + 0.24, h: 0.18, d: d + 0.24, x, y: yBase + h + 0.09, z });
      crownPierCaps.push({ w: w * 0.76, h: 0.16, d: d * 0.76, x, y: yBase + h + 0.26, z });
    };
    for (const z of [crownFaceFrontZ - 0.1, crownFaceBackZ + 0.1]) {
      for (const px of [-26.5, -10.9, 10.9, 26.5]) {
        pushCrownPier(px, z, 0.92, 1.3, parapetTopY, 1.5);
      }
    }
    for (const z of [crownFaceFrontZ - 0.1, crownFaceBackZ + 0.1]) {
      for (const side of [-1, 1]) {
        pushCrownPier(side * 41.15, z, 2.3, 2.4, roofY - 0.56, 3.41);
      }
    }
    for (const side of [-1, 1]) {
      pushCrownPier(side * crownSideFaceX - side * 0.04, upperZ, 1.14, 0.92, parapetTopY, 1.5);
    }
    addInstancedBoxes(main, stoneBeige, crownPiers);
    addInstancedBoxes(main, stoneWhite, crownPierCaps);

    // 4) 屋顶双旗杆：立于冠带帽石上皮（y=25.36），位于屋顶标识牌 x∈[-15.4,15.4] 之外，
    //    与地面国旗杆共用同一五星红旗材质实例（0 新增材质 / draw call）。
    //    Wave 11：阶石底座 + 束腰 + 压顶柱础 / 鎏金箍 / 系缆羊角 / 升杆绳 / 顶珠 + 尖饰。
    const roofFlagMat = getSharedFlagMaterial();
    for (const side of [-1, 1]) {
      const poleX = side * 19.5;
      const poleZ = crownFaceFrontZ - 0.04; // -20.04 m（冠带帽石中心线）
      const poleBaseY = parapetTopY + 0.64; // 25.36 冠带帽石上皮
      addBox(main, graniteLight, 0.8, 0.1, 0.8, poleX, poleBaseY, poleZ); // 25.36–25.46 阶石
      addBox(main, stoneWhite, 0.54, 0.26, 0.54, poleX, poleBaseY + 0.1, poleZ); // 25.46–25.72 束腰
      addBox(main, stoneWhite, 0.64, 0.07, 0.64, poleX, poleBaseY + 0.36, poleZ); // 25.72–25.79 柱础压顶
      const poleFootY = poleBaseY + 0.43; // 25.79
      addCylinder(main, metalLight, 0.05, 0.085, 4.4, poleX, poleFootY, poleZ, 10); // 25.79–30.19
      const poleCollar = new THREE.Mesh(new THREE.TorusGeometry(0.1, 0.022, 6, 16), gold);
      poleCollar.rotation.x = Math.PI / 2;
      poleCollar.position.set(poleX, poleFootY + 0.07, poleZ);
      poleCollar.castShadow = true;
      poleCollar.receiveShadow = true;
      main.add(poleCollar);
      // 升杆绳与系缆羊角（东侧）
      addCylinder(main, metalLight, 0.012, 0.012, 4.12, poleX + 0.082, poleFootY + 0.05, poleZ, 6);
      addBox(main, gold, 0.07, 0.2, 0.07, poleX + 0.09, poleFootY + 0.36, poleZ);
      addBox(main, gold, 0.22, 0.05, 0.07, poleX + 0.09, poleFootY + 0.5, poleZ);
      const roofFinial = new THREE.Mesh(new THREE.SphereGeometry(0.1, 8, 6), gold);
      roofFinial.position.set(poleX, poleFootY + 4.4 + 0.1, poleZ); // 30.29 m
      roofFinial.castShadow = true;
      main.add(roofFinial);
      const roofTip = new THREE.Mesh(new THREE.ConeGeometry(0.05, 0.2, 8), gold);
      roofTip.position.set(poleX, poleFootY + 4.4 + 0.2 + 0.1, poleZ); // 顶饰顶 30.59 m
      roofTip.castShadow = true;
      main.add(roofTip);
      const roofFlag = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 1.0), roofFlagMat);
      roofFlag.position.set(poleX + 0.79, poleFootY + 4.4 - 0.62, poleZ + 0.02); // 旗面中心 y=29.57
      roofFlag.castShadow = true;
      main.add(roofFlag);
    }

    // 建筑碰撞
    colliders.push(...rectColliders(0, -30, 88, 22));
    colliders.push(...rectColliders(35, -27, 21, 27));
    colliders.push(...rectColliders(-35, -27, 21, 27));
    colliders.push(...rectColliders(0, -14, 27, 12));
  }

  /* ---------------- 国旗杆台 ---------------- */
  constructFlagpole();

  function constructFlagpole(): void {
    const fx = FLAGPOLE_X;
    const fz = FLAGPOLE_Z;
    const flag = new THREE.Group();
    flag.position.set(fx, GROUND_Y, fz);
    group.add(flag);
    // 三级圆台（花岗岩基座）
    addCylinder(flag, graniteMid, 4.0, 4.25, 0.22, 0, 0, 0, 32);
    addCylinder(flag, graniteLight, 3.25, 3.45, 0.22, 0, 0.22, 0, 32);
    addCylinder(flag, stoneWhite, 2.5, 2.7, 0.26, 0, 0.44, 0, 32);
    addCylinder(flag, graniteMid, 2.15, 2.25, 0.1, 0, 0.7, 0, 32);

    /* ===== Wave 11 前庭喷泉：环形水池 + 三级水柱 + 抛物线水弧 + 同心水花 ===== */
    // 全部复用既有材质桶：glassDoor（水/玻璃桶）与 plaqueIvory（水花高光桶），合批后 0 新增
    // draw call；喷泉全部位于既有 Ø8.2 m 旗台碰撞盒内，0 新增碰撞线段。
    // 水面：四级圆台顶（0.80）之上 3.4 cm，半径 2.07 m，嵌于 r=2.15 m 石质池沿内。
    addCylinder(flag, glassDoor, 2.07, 2.07, 0.022, 0, 0.812, 0, 48);
    // 石质池沿压顶环（石白圆环压住水面外缘，形成下沉水池的清晰收口）
    const basinCoping = new THREE.Mesh(new THREE.TorusGeometry(2.1, 0.06, 6, 48), stoneWhite);
    basinCoping.geometry.rotateX(Math.PI / 2);
    basinCoping.position.y = 0.855;
    basinCoping.castShadow = true;
    basinCoping.receiveShadow = true;
    flag.add(basinCoping);
    const waterY = 0.834; // 水面标高（旗台局部坐标）
    // 喷射水柱：玻璃质感收分柱 + 瓷白水花顶珠
    const addJet = (radial: number, azimuth: number, height: number, baseR: number, tipR: number, foamR: number): void => {
      const jx = Math.sin(azimuth) * radial;
      const jz = Math.cos(azimuth) * radial;
      addCylinder(flag, glassDoor, tipR, baseR, height, jx, waterY, jz, 8);
      const foam = new THREE.Mesh(new THREE.SphereGeometry(foamR, 6, 4), plaqueIvory);
      foam.position.set(jx, waterY + height + foamR * 0.35, jz);
      foam.castShadow = true;
      foam.receiveShadow = true;
      flag.add(foam);
    };
    // 三级水柱：外圈 12 支矮喷（0.52 m）、中圈 8 支（0.92 m）、内圈 6 支高喷（1.34 m）
    for (let k = 0; k < 12; k += 1) {
      addJet(1.86, ((k + 0.5) * Math.PI) / 6, 0.52, 0.055, 0.026, 0.05);
    }
    for (let k = 0; k < 8; k += 1) {
      addJet(1.38, (k * Math.PI) / 4, 0.92, 0.06, 0.028, 0.06);
    }
    for (let k = 0; k < 6; k += 1) {
      addJet(1.08, (k * Math.PI) / 3 + Math.PI / 6, 1.34, 0.065, 0.03, 0.07);
    }
    // 8 道抛物线水弧：竖向径向平面内的上半圆环弧（自池沿 r≈2.04 落向基座 r≈0.80）
    const arcTorus = new THREE.TorusGeometry(0.62, 0.022, 5, 14, Math.PI);
    const arcFoamGeo = new THREE.TorusGeometry(0.62, 0.03, 4, 8, 1.34);
    arcFoamGeo.rotateZ(Math.PI / 2 - 0.67);
    for (let k = 0; k < 8; k += 1) {
      const az = (k * Math.PI) / 4 + Math.PI / 8;
      const arc = new THREE.Mesh(arcTorus, glassDoor);
      arc.position.set(Math.sin(az) * 1.42, waterY, Math.cos(az) * 1.42);
      arc.rotation.y = az - Math.PI / 2;
      arc.castShadow = true;
      arc.receiveShadow = true;
      flag.add(arc);
      const crest = new THREE.Mesh(arcFoamGeo, plaqueIvory);
      crest.position.copy(arc.position);
      crest.rotation.y = arc.rotation.y;
      crest.castShadow = true;
      crest.receiveShadow = true;
      flag.add(crest);
    }
    // 池内同心涟漪环（玻璃环 + 瓷白高光细环）与基座漫水环
    const addFlatRing = (material: THREE.Material, radius: number, tube: number, y: number): void => {
      const geo = new THREE.TorusGeometry(radius, tube, 4, 32);
      geo.rotateX(Math.PI / 2);
      const ring = new THREE.Mesh(geo, material);
      ring.position.y = y;
      ring.castShadow = true;
      ring.receiveShadow = true;
      flag.add(ring);
    };
    for (const r of [1.22, 1.62, 2.0]) addFlatRing(glassDoor, r, 0.018, waterY + 0.006);
    for (const r of [1.48, 1.8]) addFlatRing(plaqueIvory, r, 0.012, waterY + 0.012);
    addFlatRing(glassDoor, 1.06, 0.026, waterY + 0.008);
    addFlatRing(plaqueIvory, 1.0, 0.018, waterY + 0.016);
    // 石护栏（12 根望柱 + 栏板）
    const postR = 3.15;
    for (let k = 0; k < 12; k += 1) {
      const a = (k * Math.PI) / 6 + Math.PI / 12;
      const px = postR * Math.sin(a);
      const pz = postR * Math.cos(a);
      addBox(flag, stoneWhite, 0.24, 0.86, 0.24, px, 0.22, pz, -a);
      const cap = new THREE.Mesh(new THREE.SphereGeometry(0.13, 8, 6), graniteLight);
      cap.position.set(px, 1.18, pz);
      cap.castShadow = true;
      flag.add(cap);
    }
    for (let k = 0; k < 12; k += 1) {
      const mid = (k + 0.5) * (Math.PI / 6) + Math.PI / 12;
      const chord = 2 * postR * Math.sin(Math.PI / 12) - 0.34;
      addBox(flag, graniteLight, chord, 0.36, 0.14, postR * Math.sin(mid), 0.48, postR * Math.cos(mid), mid);
    }
    // 旗杆基座 + 24 m 高旗杆（Wave 11：多层基座线脚 / 鎏金箍 / 升杆绳 / 系缆羊角 / 顶部滑轮）
    addCylinder(flag, graniteLight, 0.9, 0.98, 0.08, 0, 0.8, 0, 24);
    addCylinder(flag, stoneBeige, 0.62, 0.78, 0.47, 0, 0.88, 0, 16);
    const baseGold = new THREE.Mesh(new THREE.TorusGeometry(0.74, 0.035, 6, 24), gold);
    baseGold.rotation.x = Math.PI / 2;
    baseGold.position.y = 1.02;
    baseGold.castShadow = true;
    baseGold.receiveShadow = true;
    flag.add(baseGold);
    addCylinder(flag, metalDark, 0.42, 0.52, 0.22, 0, 1.35, 0, 16);
    const collarGold = new THREE.Mesh(new THREE.TorusGeometry(0.55, 0.035, 6, 24), gold);
    collarGold.rotation.x = Math.PI / 2;
    collarGold.position.y = 1.36;
    collarGold.castShadow = true;
    collarGold.receiveShadow = true;
    flag.add(collarGold);
    addCylinder(flag, metalLight, 0.07, 0.17, 22.6, 0, 1.57, 0, 12);
    // 升杆绳沿杆东侧上行至顶部滑轮，基座侧设鎏金系缆羊角与绕绳圈
    addCylinder(flag, metalDark, 0.016, 0.016, 22.35, 0.185, 1.78, 0.02, 6);
    addBox(flag, gold, 0.3, 0.08, 0.1, 0.24, 2.08, 0.02);
    addBox(flag, gold, 0.1, 0.22, 0.1, 0.19, 2.0, 0.02);
    const ropeCoil = new THREE.Mesh(new THREE.TorusGeometry(0.2, 0.018, 5, 16), metalDark);
    ropeCoil.rotation.x = Math.PI / 2;
    ropeCoil.position.set(0, 2.2, 0);
    ropeCoil.castShadow = true;
    ropeCoil.receiveShadow = true;
    flag.add(ropeCoil);
    const pulley = new THREE.Mesh(new THREE.TorusGeometry(0.1, 0.025, 6, 14), gold);
    pulley.position.set(0.07, 23.86, 0);
    pulley.castShadow = true;
    pulley.receiveShadow = true;
    flag.add(pulley);
    const finial = new THREE.Mesh(new THREE.SphereGeometry(0.22, 12, 10), gold);
    finial.position.set(0, 24.26, 0);
    finial.castShadow = true;
    flag.add(finial);
    // 五星红旗（与屋顶双旗杆共用同一 CanvasTexture / 材质实例）
    const flagMat = getSharedFlagMaterial();
    const flagMesh = new THREE.Mesh(new THREE.PlaneGeometry(4.4, 2.93, 12, 1), flagMat);
    const pos = flagMesh.geometry.getAttribute('position');
    for (let i = 0; i < pos.count; i += 1) {
      const px = pos.getX(i);
      const wave = Math.sin((px + 2.2) * 1.9) * 0.16 * ((px + 2.2) / 4.4);
      pos.setZ(i, wave);
    }
    pos.needsUpdate = true;
    flagMesh.geometry.computeVertexNormals();
    flagMesh.position.set(2.25, 22.3, 0);
    flagMesh.castShadow = true;
    flag.add(flagMesh);

    // 旗台四周暖色地埋投光灯
    for (const [lx, lz] of [
      [-2.9, 3.9],
      [2.9, 3.9],
      [-2.9, -3.9],
      [2.9, -3.9],
    ] as const) {
      addBox(flag, metalDark, 0.44, 0.3, 0.44, lx, 0, lz);
      addFloodFixture(flag, 0.3, 0.12, 0.3, lx, 0.3, lz);
    }

    colliders.push(...rectColliders(fx, fz, 8.2, 8.2));
  }

  /* ---------------- 对称花坛绿化 ---------------- */
  const planters: Array<[number, number, number, number]> = [
    [-26, 12, 13, 8.5],
    [26, 12, 13, 8.5],
    [-26, 33, 13, 8.5],
    [26, 33, 13, 8.5],
  ];
  for (const [px, pz, pw, pd] of planters) {
    constructPlanter(px, pz, pw, pd);
    colliders.push(...rectColliders(px, pz, pw + 0.3, pd + 0.3));
  }

  function constructPlanter(px: number, pz: number, pw: number, pd: number): void {
    const planter = new THREE.Group();
    planter.position.set(px, GROUND_Y, pz);
    group.add(planter);
    // 花岗岩花池 + 压顶（压顶顶面 0.64）+ 种植土（顶面 0.72 高于压顶，避免浅色压顶盖住土面）
    addBox(planter, graniteMid, pw, 0.5, pd, 0, 0, 0);
    addBox(planter, graniteLight, pw + 0.34, 0.14, pd + 0.34, 0, 0.5, 0);
    addBox(planter, soil, pw - 0.8, 0.1, pd - 0.8, 0, 0.62, 0);
    // 环形修剪绿篱
    addBox(planter, hedge, pw - 1.4, 0.42, 0.55, 0, 0.6, pd / 2 - 0.95);
    addBox(planter, hedge, pw - 1.4, 0.42, 0.55, 0, 0.6, -pd / 2 + 0.95);
    addBox(planter, hedge, 0.55, 0.42, pd - 2.44, pw / 2 - 0.95, 0.6, 0);
    addBox(planter, hedge, 0.55, 0.42, pd - 2.44, -pw / 2 + 0.95, 0.6, 0);
    // 中央修剪柏树 + 两株对称造型松
    constructCypress(planter, 0, 0.1, 4.5, 0.95, 0.6);
    const seedBase = Math.round((px + 60) * 5 + (pz + 40) * 3);
    constructPine(planter, -3.75, 0.25, 0.86, seedBase + 31, 0.6);
    constructPine(planter, 3.75, 0.25, 0.86, seedBase + 67, 0.6);
    // 花坛内低矮修剪黄杨球（四角）
    for (const [sx, sz] of [
      [-4.55, -2.15],
      [4.55, -2.15],
      [-4.55, 2.15],
      [4.55, 2.15],
    ] as const) {
      addFoliageCluster(planter, foliageCard, sx, 0.98, sz, {
        radius: 0.52,
        cards: 2,
        seed: Math.round(px * 3 + pz + sx * 17 + sz * 5),
      });
    }
    // 池沿花带（红黄混植叶片簇，替代低面数球体“圆点花”）
    for (const side of [-1, 1]) {
      addBox(planter, hedge, pw - 1.3, 0.24, 0.5, 0, 0.62, side * (pd / 2 - 0.42));
      let index = 0;
      for (let fx = -pw / 2 + 1.15; fx <= pw / 2 - 1.14; fx += 0.72) {
        addFoliageCluster(planter, flowerCard, fx, 0.98, side * (pd / 2 - 0.42) + (index % 3 === 0 ? 0.12 : -0.1), {
          radius: 0.27,
          cards: 2,
          seed: Math.round(px * 7 + pz * 3 + side * 13) + index * 5,
        });
        index += 1;
      }
    }
    /* ===== Wave 11 四季花境：绯红/鎏金/紫罗兰花带 + 修剪黄杨镶边 + 中心花环 ===== */
    // 东西短边花带补齐（四边闭合），全部复用 hedge / flowerCard 既有材质桶。
    for (const side of [-1, 1]) {
      addBox(planter, hedge, 0.5, 0.24, pd - 2.5, side * (pw / 2 - 0.42), 0.62, 0);
      let index = 0;
      for (let fz = -pd / 2 + 1.15; fz <= pd / 2 - 1.14; fz += 0.72) {
        addFoliageCluster(planter, flowerCard, side * (pw / 2 - 0.42) + (index % 3 === 0 ? 0.12 : -0.1), 0.98, fz, {
          radius: 0.27,
          cards: 2,
          seed: Math.round(px * 11 + pz * 5 + side * 23) + index * 7,
        });
        index += 1;
      }
    }
    // 修剪黄杨镶边：花池四边外沿低矮方整绿篱（东西段略高 2 cm，避免与南北段共面闪烁）
    addBox(planter, hedge, pw - 0.6, 0.3, 0.3, 0, 0.62, pd / 2 - 0.15);
    addBox(planter, hedge, pw - 0.6, 0.3, 0.3, 0, 0.62, -pd / 2 + 0.15);
    addBox(planter, hedge, 0.3, 0.32, pd, pw / 2 - 0.15, 0.62, 0);
    addBox(planter, hedge, 0.3, 0.32, pd, -pw / 2 + 0.15, 0.62, 0);
    // 中心柏树外围花环（10 簇四季花团）
    for (let k = 0; k < 10; k += 1) {
      const a = (k * Math.PI) / 5 + Math.PI / 10;
      addFoliageCluster(planter, flowerCard, Math.sin(a) * 1.55, 0.92, Math.cos(a) * 1.55 * 0.82, {
        radius: 0.3,
        cards: 2,
        seed: seedBase + 100 + k * 7,
      });
    }
    // 造型松两侧花境小簇（避开松池与四角黄杨球）
    for (const side of [-1, 1]) {
      for (const bx of [2.35, 3.0]) {
        for (const bz of [-2.25, -1.55, 1.55, 2.25]) {
          addFoliageCluster(planter, flowerCard, side * bx, 0.9, bz, {
            radius: 0.28,
            cards: 2,
            seed: seedBase + 200 + Math.round(bx * 10) + Math.round(bz * 7) + (side > 0 ? 19 : 0),
          });
        }
      }
    }
  }

  /* ---------------- Wave 12 苍翠松柏花坛（前庭中段对称常绿花坛） ---------------- */
  // 2021-07 街景：院内为草坪 + 常绿松柏列植的庄重庭院。在前庭中段对称布置两座 5.2×7.5 m
  // 松柏花坛（中高侧低的锥形柏三株 + 低矮造型松 + 修剪黄杨镶边 + 常绿球与花境小簇），
  // 全部复用既有材质桶；不新增碰撞线段（保持 56 条不变）。
  for (const side of [-1, 1]) {
    const bed = new THREE.Group();
    const bx = side * 16.2;
    const bz = 23.0;
    bed.position.set(bx, GROUND_Y, bz);
    group.add(bed);
    // 冷灰花岗岩池沿 + 压顶 + 种植土
    addBox(bed, graniteMid, 5.2, 0.42, 7.5, 0, 0, 0);
    addBox(bed, graniteLight, 5.54, 0.14, 7.84, 0, 0.42, 0);
    addBox(bed, soil, 4.62, 0.1, 6.92, 0, 0.54, 0);
    // 修剪黄杨镶边（四边低矮方整绿篱，东西段略高 2 cm 避免与南北段共面）
    addBox(bed, hedge, 4.7, 0.34, 0.3, 0, 0.58, 3.55);
    addBox(bed, hedge, 4.7, 0.34, 0.3, 0, 0.58, -3.55);
    addBox(bed, hedge, 0.3, 0.36, 7.16, 2.35, 0.58, 0);
    addBox(bed, hedge, 0.3, 0.36, 7.16, -2.35, 0.58, 0);
    // 三株收分锥形柏（中高两侧略低，常绿骨架）
    constructCypress(bed, 0, 2.15, 3.5, 0.74, 0.62);
    constructCypress(bed, 0, 0, 4.9, 0.96, 0.62);
    constructCypress(bed, 0, -2.15, 3.5, 0.74, 0.62);
    // 两侧低矮造型松
    constructPine(bed, -1.5, 0.05, 0.62, Math.round(bx * 31 + 71), 0.62);
    constructPine(bed, 1.5, 0.05, 0.62, Math.round(bx * 37 + 113), 0.62);
    // 四角常绿球
    for (const [sx, sz] of [
      [-1.65, 2.7],
      [1.65, 2.7],
      [-1.65, -2.7],
      [1.65, -2.7],
    ] as const) {
      addFoliageCluster(bed, foliageCard, sx, 0.98, sz, {
        radius: 0.46,
        cards: 2,
        seed: Math.round(bx * 5 + sz * 9 + sx * 13) + 17,
      });
    }
    // 花境小簇点缀（绯红/鎏金，增添立体层次）
    for (const [fx2, fz2] of [
      [-1.3, 3.2],
      [1.3, 3.2],
      [-1.3, -3.2],
      [1.3, -3.2],
    ] as const) {
      addFoliageCluster(bed, flowerCard, fx2, 0.92, fz2, {
        radius: 0.26,
        cards: 2,
        seed: Math.round(bx * 7 + fz2 * 11 + fx2 * 5) + 41,
      });
    }
  }

  /* ---------------- 中轴与院落对称柏树 / 造型松 ---------------- */
  // 旗杆两侧柏树随旗杆（FLAGPOLE_X）对称排布并让开 Ø11.2 m 圆形拼花（东缘 7.82 m）；
  // 最南一对由 z=44 内移至 z=41.5，使 Shot 11 画面底部不再截断树冠、完整入画。
  const axisTrees: Array<[number, number, 'cypress' | 'pine']> = [
    [-8.9, 3, 'cypress'],
    [8.9, 3, 'cypress'],
    [-8.9, 12, 'pine'],
    [8.9, 12, 'pine'],
    [FLAGPOLE_X - 9.4, 22, 'cypress'],
    [FLAGPOLE_X + 9.4, 22, 'cypress'],
    [-8.9, 33, 'pine'],
    [8.9, 33, 'pine'],
    [-8.9, 41.5, 'cypress'],
    [8.9, 41.5, 'cypress'],
  ];
  for (const [tx, tz, kind] of axisTrees) {
    if (kind === 'cypress') {
      constructCypress(group, tx, tz, 4.3, 0.92, GROUND_Y);
    } else {
      constructPine(group, tx, tz, 0.92, Math.round(tx * 13 + tz * 7 + 120), GROUND_Y);
    }
  }
  // 两侧围墙内整齐的柏树列
  for (const side of [-1, 1]) {
    for (const tz of [-34, -20, -6, 8, 40]) {
      constructCypress(group, side * 55, tz, 5.0, 1.05, GROUND_Y);
    }
  }

  // 主楼与门廊基座前的深绿灌木绿篱带（写实叶片簇）
  for (const side of [-1, 1]) {
    for (const sx of [18.4, 22.2]) {
      addBox(group, hedge, 3.2, 0.58, 0.85, side * sx, GROUND_Y, -17.4);
      addFoliageCluster(group, foliageCard, side * sx - 0.85, GROUND_Y + 0.95, -17.4, {
        radius: 0.68,
        cards: 2,
        seed: 400 + Math.round(sx) + (side > 0 ? 30 : 0),
      });
      addFoliageCluster(group, foliageCard, side * sx + 0.85, GROUND_Y + 0.92, -17.3, {
        radius: 0.64,
        cards: 2,
        seed: 430 + Math.round(sx) + (side > 0 ? 30 : 0),
      });
    }
  }

  // 院落内对称庭院灯
  for (const [lx, lz] of [
    [-11, 6],
    [11, 6],
    [-11, 34],
    [11, 34],
    [-11, 46],
    [11, 46],
    [-42, 12],
    [42, 12],
    [-42, 36],
    [42, 36],
  ] as const) {
    const lamp = new THREE.Group();
    lamp.position.set(lx, GROUND_Y, lz);
    group.add(lamp);
    addCylinder(lamp, graniteMid, 0.32, 0.38, 0.36, 0, 0, 0, 10);
    addCylinder(lamp, lampPole, 0.075, 0.11, 4.62, 0, 0.36, 0, 8);
    addCylinder(lamp, lampPole, 0.16, 0.16, 0.1, 0, 4.92, 0, 8);
    addBox(lamp, lampPole, 0.56, 0.08, 0.56, 0, 4.98, 0);
    addBox(lamp, lampGlow, 0.36, 0.52, 0.36, 0, 5.06, 0);
    addBox(lamp, lampPole, 0.62, 0.12, 0.62, 0, 5.58, 0);
    const finial = new THREE.Mesh(new THREE.SphereGeometry(0.1, 8, 6), lampPole);
    finial.position.set(0, 5.76, 0);
    lamp.add(finial);
  }

  /* ---------------- 通透铁艺石柱围墙 ---------------- */
  const fencePillars: InstancedBoxItem[] = [];
  const fencePlints: InstancedBoxItem[] = [];
  const fenceCaps: InstancedBoxItem[] = [];
  const fenceBases: InstancedBoxItem[] = [];
  const fenceBaseCaps: InstancedBoxItem[] = [];
  const fenceBars: InstancedBoxItem[] = [];
  const fenceRails: InstancedBoxItem[] = [];
  const fenceFinials: InstancedBoxItem[] = [];
  const fenceOrbs: Array<[number, number]> = [];

  // 沿一条直线构造围栏段（a → b，轴对齐）
  function addFenceLine(ax: number, az: number, bx: number, bz: number): void {
    const dx = bx - ax;
    const dz = bz - az;
    const length = Math.hypot(dx, dz);
    const horizontal = Math.abs(dx) >= Math.abs(dz);
    const count = Math.max(1, Math.round(length / 6));
    const step = length / count;
    for (let i = 0; i <= count; i += 1) {
      const t = i / count;
      const px = ax + dx * t;
      const pz = az + dz * t;
      fencePlints.push({ w: 1.02, h: 0.36, d: 1.02, x: px, y: BASE + 0.18, z: pz });
      fencePillars.push({ w: 0.82, h: 2.3, d: 0.82, x: px, y: BASE + 0.36 + 1.15, z: pz });
      fenceCaps.push({ w: 1.02, h: 0.16, d: 1.02, x: px, y: BASE + 2.74, z: pz });
      fenceCaps.push({ w: 0.88, h: 0.14, d: 0.88, x: px, y: BASE + 2.94, z: pz });
      if (i % 3 === 0 || i === count) fenceOrbs.push([px, pz]);
    }
    for (let i = 0; i < count; i += 1) {
      const t0 = i / count;
      const t1 = (i + 1) / count;
      const mx = ax + dx * (t0 + t1) * 0.5;
      const mz = az + dz * (t0 + t1) * 0.5;
      const panelLen = step - 0.86;
      // 石质墙基与压顶
      fenceBases.push({
        w: horizontal ? panelLen : 0.34,
        h: 0.58,
        d: horizontal ? 0.34 : panelLen,
        x: mx,
        y: BASE + 0.29,
        z: mz,
      });
      fenceBaseCaps.push({
        w: horizontal ? panelLen : 0.5,
        h: 0.1,
        d: horizontal ? 0.5 : panelLen,
        x: mx,
        y: BASE + 0.63,
        z: mz,
      });
      // 上中下横杆
      for (const [ry, rh] of [
        [0.88, 0.075],
        [1.52, 0.06],
        [2.26, 0.09],
      ] as const) {
        fenceRails.push({
          w: horizontal ? panelLen : 0.07,
          h: rh,
          d: horizontal ? 0.07 : panelLen,
          x: mx,
          y: BASE + ry,
          z: mz,
        });
      }
      // 竖向铁艺栏杆（每 ~0.36 m）与菱形矛头
      const barCount = Math.max(2, Math.floor(panelLen / 0.36));
      for (let b = 1; b < barCount; b += 1) {
        const frac = b / barCount;
        const bx2 = ax + dx * (t0 + (t1 - t0) * frac);
        const bz2 = az + dz * (t0 + (t1 - t0) * frac);
        fenceBars.push({ w: 0.048, h: 1.55, d: 0.048, x: bx2, y: BASE + 1.475, z: bz2 });
        fenceFinials.push({
          w: 0.112,
          h: 0.112,
          d: 0.046,
          x: bx2,
          y: BASE + 2.38,
          z: bz2,
          rx: horizontal ? 0 : Math.PI / 4,
          rz: horizontal ? Math.PI / 4 : 0,
        });
      }
    }
  }

  // 南侧围墙：主大门留口 x ∈ [-8.2, +8.2]；另在东、西两条 rd_0031 环线穿墙处各留 15.6 m 缺口。
  // IR 实测：环线中心线在局部 z=54 处分别交于 x=-44.75（西）与 x=+52.51（东）；
  // 道路红线 7 m + 两侧人行道各 3 m → 走廊半宽 7.0 m，缺口半宽 7.8 m（柱外缘距人行道边 ≥ 0.7 m）。
  addFenceLine(-66, 54, -53.0, 54);
  addFenceLine(-36.5, 54, -8.2, 54);
  addFenceLine(8.2, 54, 44.2, 54);
  addFenceLine(60.8, 54, 66, 54);
  // 东西两侧围墙
  addFenceLine(-66, -50, -66, 54);
  addFenceLine(66, -50, 66, 54);
  // 北侧围墙
  addFenceLine(-66, -50, 66, -50);

  // Wave 12：透空铁艺 + 冷灰花岗岩柱/勒脚（对齐 2021-07 街景实景石材色调，栏杆通透可望入院内）
  addInstancedBoxes(group, graniteLight, fencePillars);
  addInstancedBoxes(group, graniteMid, fencePlints);
  addInstancedBoxes(group, stoneWhite, fenceCaps);
  addInstancedBoxes(group, graniteMid, fenceBases);
  addInstancedBoxes(group, graniteLight, fenceBaseCaps);
  addInstancedBoxes(group, ironDark, fenceBars);
  addInstancedBoxes(group, ironDark, fenceRails);
  addInstancedBoxes(group, ironDark, fenceFinials);

  // 围墙柱顶暖色球灯（按围栏段均匀分布）
  for (const [px, pz] of fenceOrbs) {
    const orb = new THREE.Mesh(new THREE.SphereGeometry(0.24, 10, 8), lampGlow);
    orb.position.set(px, BASE + 3.18, pz);
    orb.castShadow = true;
    group.add(orb);
  }

  /* ---------------- 主门楼：花岗岩门柱、国徽、竖向名牌与伸缩门 ---------------- */
  const gateZ = 54;
  for (const side of [-1, 1]) {
    const gx = side * 8;
    // 门柱：深色勒脚 + 石材柱身 + 四角石饰 + 层叠柱帽
    addBox(group, graniteDeep, 3.1, 0.7, 3.1, gx, BASE, gateZ);
    addBox(group, facadeBase, 2.4, 4.5, 2.4, gx, BASE + 0.7, gateZ);
    for (const qx of [-1, 1]) {
      for (const qz of [-1, 1]) {
        addBox(group, facadeTrim, 0.36, 4.5, 0.36, gx + qx * 1.04, BASE + 0.7, gateZ + qz * 1.04);
      }
    }
    addBox(group, stoneBeige, 2.8, 0.32, 2.8, gx, BASE + 5.2, gateZ);
    addBox(group, graniteLight, 3.12, 0.24, 3.12, gx, BASE + 5.52, gateZ);
    addBox(group, graniteMid, 2.6, 0.2, 2.6, gx, BASE + 5.76, gateZ);
    // 柱顶灯
    addCylinder(group, lampPole, 0.28, 0.34, 0.28, gx, BASE + 5.96, gateZ, 10);
    const globe = new THREE.Mesh(new THREE.SphereGeometry(0.36, 12, 10), lampGlow);
    globe.position.set(gx, BASE + 6.6, gateZ);
    globe.castShadow = true;
    group.add(globe);
    // Wave 12 实景校准：门柱竖向机构名牌（白底黑字，庄重宋体竖排，正面朝南 +Z、UV 不镜像）：
    // 西柱「中国共产党鱼台县委员会」/ 东柱「鱼台县人民政府」。白底取 #f2f1ec（RGB≤244，零纯白），
    // 不透明贴图材质与既有牌匾同桶（0 新增 post-batch 网格）。
    addBox(group, metalDark, 1.12, 3.72, 0.1, gx, BASE + 1.16, gateZ + 1.24); // 深青铜外框
    addBox(group, plaqueIvory, 1.0, 3.6, 0.1, gx, BASE + 1.22, gateZ + 1.29); // 象牙白衬板
    const institutionName = side < 0 ? '中国共产党鱼台县委员会' : '鱼台县人民政府';
    const institutionPlaque = addTextPlane(group, institutionName, 0.92, 3.52, gx, BASE + 3.02, gateZ + 1.355, 0, {
      vertical: true,
      background: '#f2f1ec',
      color: '#151517',
      borderColor: '#33322e',
      borderWidth: 6,
      padding: 24,
      fontSize: side < 0 ? 92 : 150,
      letterSpacing: side < 0 ? 4 : 8,
      fallbackColor: 0x151517,
      fontFamily: '"Songti SC", "STSong", "SimSun", "Noto Serif SC", serif',
      fontWeight: 900,
      textureWidth: 384,
      textureHeight: 1536,
    });
    const institutionPlaqueMat = institutionPlaque.material as THREE.MeshStandardMaterial;
    ensureSrgb(institutionPlaqueMat.map);
    ensureSrgb(institutionPlaqueMat.emissiveMap);
    // 门柱前地埋投光灯（黄昏自地面洗亮柱身）
    for (const fx of [-1.15, 1.15]) {
      addBox(group, metalDark, 0.38, 0.2, 0.38, gx + fx, BASE, gateZ + 1.86);
      addFloodFixture(group, 0.28, 0.07, 0.28, gx + fx, BASE + 0.2, gateZ + 1.86);
    }
    colliders.push(...rectColliders(gx, gateZ, 3.2, 3.2));
  }

  // 门楼横梁、檐口与中央国徽
  addBox(group, facadeBase, 16.6, 0.95, 1.5, 0, BASE + 4.45, gateZ);
  addBox(group, facadeAccent, 16.9, 0.14, 1.7, 0, BASE + 4.31, gateZ);
  addBox(group, facadeTrim, 17.4, 0.2, 1.9, 0, BASE + 5.4, gateZ);
  addBox(group, stoneBeige, 2.7, 1.85, 1.15, 0, BASE + 5.6, gateZ);
  addBox(group, facadeTrim, 3.1, 0.16, 1.45, 0, BASE + 7.45, gateZ);
  // 国徽居中于山花饰面（上下留边对称），前移 0.2 m 形成浮雕感并与龛位洗墙留出层次
  buildNationalEmblem(group, 0, BASE + 6.525, gateZ + 0.78, 0.64);
  // 门楼横梁暖色下洗（收在横梁立面内，不越檐口）+ 国徽龛位上射洗墙 + 檐下投光灯具
  addWashPlane(group, washDownMat, 15.8, 0.93, 0, BASE + 4.925, gateZ + 0.79);
  addWashPlane(group, washUpMat, 2.35, 1.8, 0, BASE + 6.52, gateZ + 0.645);
  addBox(group, metalDark, 15.2, 0.12, 0.32, 0, BASE + 4.33, gateZ + 0.35);
  for (const lx of [-6.2, -3.7, -1.2, 1.2, 3.7, 6.2]) {
    addFloodFixture(group, 0.42, 0.06, 0.22, lx, BASE + 4.27, gateZ + 0.35);
  }

  // 伸缩门（Wave 12：2021-07 街景同款黑色铁艺折叠门，横跨 x ∈ [-6.3, +6.3]，让开门柱勒脚）
  const retract = new THREE.Group();
  retract.position.set(0, BASE, gateZ);
  group.add(retract);
  const gateBars: InstancedBoxItem[] = [];
  const gateLen = 12.6;
  // 底部轨道轮座
  addBox(retract, metalDark, gateLen, 0.16, 0.34, 0, 0.03, 0);
  // 顶部横梁
  addBox(retract, ironDark, gateLen, 0.1, 0.12, 0, 1.76, 0);
  // 中横梁
  addBox(retract, ironDark, gateLen, 0.08, 0.1, 0, 0.95, 0);
  const bays = 10;
  const bayW = gateLen / bays;
  for (let i = 0; i <= bays; i += 1) {
    const px = -gateLen / 2 + i * bayW;
    gateBars.push({ w: 0.1, h: 1.74, d: 0.14, x: px, y: 0.9, z: 0 });
  }
  for (let i = 0; i < bays; i += 1) {
    const cx = -gateLen / 2 + (i + 0.5) * bayW;
    const diagLen = Math.hypot(bayW, 1.55);
    const angle = Math.atan2(1.55, bayW);
    gateBars.push({ w: diagLen, h: 0.07, d: 0.09, x: cx, y: 0.9, z: 0.02, rz: angle });
    gateBars.push({ w: diagLen, h: 0.07, d: 0.09, x: cx, y: 0.9, z: -0.02, rz: -angle });
    // 底座行走轮
    gateBars.push({ w: 0.34, h: 0.22, d: 0.24, x: cx, y: 0.11, z: 0 });
  }
  addInstancedBoxes(retract, ironDark, gateBars);
  // 伸缩门机头（收在门洞内侧，不再嵌入西侧门柱勒脚）
  const gateHeadX = -gateLen / 2 + 0.75;
  addBox(retract, metalDark, 1.5, 2.0, 0.7, gateHeadX, 0, 0);
  addBox(retract, ironDark, 1.2, 0.5, 0.74, gateHeadX, 1.1, 0);

  colliders.push(segment(-6.5, gateZ, 6.5, gateZ));

  // Wave 12 实景校准：大门东侧冷灰花岗岩门牌墙（街景实景 7 字暗红楷/宋体，嵌于门柱与首根围栏柱之间）
  const nameWallX = 11.77;
  const nameWallZ = 54.12;
  addBox(group, graniteDeep, 4.3, 0.42, 0.62, nameWallX, BASE, nameWallZ); // 深灰勒脚
  addBox(group, graniteMid, 3.98, 2.06, 0.44, nameWallX, BASE + 0.42, nameWallZ); // 冷灰花岗岩墙身
  addBox(group, graniteLight, 4.24, 0.16, 0.62, nameWallX, BASE + 2.48, nameWallZ); // 压顶
  addBox(group, stoneWhite, 3.9, 0.1, 0.5, nameWallX, BASE + 2.64, nameWallZ); // 顶线脚
  addTextPlane(group, '鱼台县人民政府', 3.72, 0.62, nameWallX, 1.66, nameWallZ + 0.235, 0, {
    background: '#878c8d',
    color: '#7d1c15',
    padding: 6,
    fontSize: 176,
    letterSpacing: 14,
    fontWeight: 900,
    fontFamily: '"Songti SC", "STSong", "SimSun", "Noto Serif SC", serif',
    textureWidth: 1536,
    textureHeight: 256,
    fallbackColor: 0x7d1c15,
  });

  // 大门内侧三根黑色车道隔离柱（鎏金箍，街景实景同款；无新增碰撞）
  for (const bx of [-6.2, 0, 6.2]) {
    addCylinder(group, metalDark, 0.09, 0.11, 0.92, bx, BASE, 53.05, 10);
    const laneBand = new THREE.Mesh(new THREE.TorusGeometry(0.108, 0.024, 6, 14), gold);
    laneBand.rotation.x = Math.PI / 2;
    laneBand.position.set(bx, BASE + 0.78, 53.05);
    laneBand.castShadow = true;
    laneBand.receiveShadow = true;
    group.add(laneBand);
  }

  // 岗亭（大门两侧对称门卫房；Wave 12 对照 2021-07 观鱼大街街景重做为灰白装配式门卫房 +
  // 深灰花岗岩勒脚 + 红色 LED 眉屏 + 深框玻璃窗；仅东侧沿用既有碰撞（西侧无新增碰撞））
  constructGuardBooth(12.6, 49.6, true);
  constructGuardBooth(-12.6, 49.6, false);

  function constructGuardBooth(bx: number, bz: number, withCollider: boolean): void {
    const booth = new THREE.Group();
    booth.position.set(bx, GROUND_Y, bz);
    group.add(booth);
    // 深灰花岗岩勒脚
    addBox(booth, graniteDeep, 3.62, 0.36, 3.12, 0, 0, 0);
    // 灰白装配式门卫房主体
    addBox(booth, stoneWhite, 3.36, 2.42, 2.86, 0, 0.36, 0);
    // 水平板缝分格线（冷灰石材/金属板层次）
    for (const sy of [1.02, 1.62, 2.18]) {
      addBox(booth, graniteLight, 3.39, 0.055, 2.89, 0, sy, 0);
    }
    // 正面（+Z 南向）深框玻璃窗 + 中梃（玻璃内凹于窗框 2 cm，避免与框面共面）
    addBox(booth, metalDark, 2.15, 1.42, 0.12, 0.38, 0.62, 1.42);
    addBox(booth, windowMat, 1.95, 1.22, 0.1, 0.38, 0.72, 1.41);
    addBox(booth, metalDark, 0.07, 1.22, 0.12, 0.38, 0.72, 1.45);
    // 西端门扇（门玻璃内凹）
    addBox(booth, metalDark, 0.68, 2.04, 0.1, -1.28, 0.42, 1.42);
    addBox(booth, windowMat, 0.46, 1.16, 0.07, -1.28, 0.92, 1.42);
    addTextPlane(booth, '值班室', 0.58, 0.26, -1.28, 1.88, 1.482, 0, {
      background: '#2f3337',
      color: '#e7e1d2',
      padding: 8,
      letterSpacing: 4,
      fontSize: 90,
      textureWidth: 256,
      textureHeight: 128,
      fallbackColor: PALETTE.stoneWhite,
    });
    // 东侧玻璃窗（玻璃内凹于窗框）
    addBox(booth, metalDark, 0.12, 1.3, 1.8, 1.68, 0.72, -0.1);
    addBox(booth, windowMat, 0.08, 1.1, 1.56, 1.68, 0.82, -0.1);
    // 檐下压条 + 深色檐口 + 挑檐平屋面
    addBox(booth, graniteLight, 3.82, 0.08, 3.28, 0, 2.72, 0);
    addBox(booth, metalDark, 3.98, 0.14, 3.42, 0, 2.8, 0);
    addBox(booth, stoneWhite, 3.7, 0.14, 3.16, 0, 2.94, 0);
    // 红色 LED 眉屏（深红底 + 鎏金宋体字，街景实景同款）
    addBox(booth, roofSignBack, 3.26, 0.48, 0.12, 0, 2.24, 1.44);
    addTextPlane(booth, '鱼台县人民政府', 2.9, 0.36, 0, 2.48, 1.508, 0, {
      background: '#a51e16',
      color: '#f0d689',
      padding: 8,
      fontSize: 100,
      letterSpacing: 10,
      fontWeight: 800,
      textureWidth: 1024,
      textureHeight: 128,
      fallbackColor: 0xf0d689,
    });
    // 檐下暖色照明
    addFloodFixture(booth, 1.8, 0.08, 0.22, 0, 2.7, 1.78);
    if (withCollider) colliders.push(...rectColliders(bx, bz, 3.6, 3.6));
  }

  /* ---------------- 围墙碰撞线段 ---------------- */
  // 南墙与可视围栏同断裂：主门洞 |x|<8.2，环线支路缺口 x ∈ [-53.0, -36.5] 与 [44.2, 60.8]
  // 世界坐标（anchor 28.62,-876.63）：z=-822.63；缺口 = [-24.38,-7.88] 与 [72.82,89.42]，
  // 与 rd_0031 在 z=-822.63 的走廊（[-23.14,-9.12] / [74.12,88.13]）留有 0.7 m 以上净距。
  colliders.push(segment(-66, 54, -53.0, 54));
  colliders.push(segment(-36.5, 54, -8.2, 54));
  colliders.push(segment(8.2, 54, 44.2, 54));
  colliders.push(segment(60.8, 54, 66, 54));
  colliders.push(segment(-66, -50, -66, 54));
  colliders.push(segment(66, -50, 66, 54));
  colliders.push(segment(-66, -50, 66, -50));

  // 全部洗墙平面按材质合成为一个 InstancedMesh（2 个 draw call 取代 12 个独立平面）
  flushWashPlanes();

  return finishLandmark(group, colliders, '鱼台县人民政府', 'landmark-county-government');
}

/* ---------------- 局部工具：五角星路径 ---------------- */
function drawStar(ctx: CanvasRenderingContext2D, cx: number, cy: number, outer: number, inner: number, rotation: number): void {
  ctx.beginPath();
  for (let i = 0; i < 10; i += 1) {
    const r = i % 2 === 0 ? outer : inner;
    const angle = rotation + (i * Math.PI) / 5;
    const px = cx + Math.cos(angle) * r;
    const py = cy + Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
}

function createStarShape(outer: number, inner: number): THREE.Shape {
  const shape = new THREE.Shape();
  for (let i = 0; i < 10; i += 1) {
    const r = i % 2 === 0 ? outer : inner;
    const angle = Math.PI / 2 + (i * Math.PI) / 5;
    const px = Math.cos(angle) * r;
    const py = Math.sin(angle) * r;
    if (i === 0) shape.moveTo(px, py);
    else shape.lineTo(px, py);
  }
  shape.closePath();
  return shape;
}
