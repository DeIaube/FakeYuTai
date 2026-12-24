import * as THREE from 'three';
import {
  MaterialPalette,
  PALETTE,
  addBox,
  addCylinder,
  addInstancedBoxes,
  addTextPlane,
  createCanvasTexture,
  createWeatheredConcreteTexture,
  createWeatheredStoneTexture,
  finishLandmark,
  rectColliders,
  segment,
  type ColliderSegment,
  type InstancedBoxItem,
  type LandmarkBuildOptions,
  type LandmarkBuildResult,
} from './types';

/**
 * 湖陵二路西支河主桥。
 *
 * 与 `rd_0003`（湖陵二路）编译数据对齐：
 *  - 峰值 `+1.50 m`，河面跨径约 53 m 平坡，两侧 48 m 升余弦引坡；
 *  - IR 地标锚点 [14.61, 197.47] 位于道路中心线以东 1.51 m，因此几何体先在
 *    「以道路中心线为 x=0」的施工坐标系中构建，再整体平移 `X_SHIFT` 落位；
 *  - 桥面沿 `rd_0003` 实际平面曲线（本地中心线折线）放样，横断面与道路
 *    15 m 车行道 + 两侧 5 m 人行道完全一致；
 *  - 桥面沥青 / 标线由 `roadBuilder` 的连续道路着色器提供，本模块只保留
 *    下沉 0.06 m 的结构板、石材人行道与路缘石、石望柱栏板、箱梁、圆墩、
 *    桥头石柱牌坊（“西支河大桥”）与景观路灯。
 */

const RISE = 1.5;
/** 地标锚点相对 rd_0003 中心线的横向偏移（本地 x，负值 = 向西）。 */
const X_SHIFT = -1.51;
/** 桥体结构范围本地 z ∈ [-52, +52]（与 roadBuilder 地标跳过区半径一致）。 */
const HALF_LEN = 52;
const ROAD_HALF_W = 7.5;
const SIDEWALK_OUTER = 12.5;
/** 抬起石材人行道顶面（道路砖砌人行道为 +0.15 m，避免共面闪烁）。 */
const SIDEWALK_TOP = 0.2;
/** 结构混凝土板顶相对路面下沉量。 */
const DECK_RECESS = 0.06;
const GIRDER_DEPTH = 1.0;
const RIVERBED_Y = -3.2;
const DECK_SEGMENT_STEP_M = 2.0;
const RAIL_SEGMENT_STEP_M = 2.4;
const BALUSTRADE_OFFSET = 12.06;
const LAMP_OFFSET = 11.35;
const PYLON_OFFSET = 15.4;

/* ---------------- 时段发光驱动（午后 0 → 黄金 → 黄昏 1.0，与主场景同步） ---------------- */

type DuskPreset = 'afternoon' | 'golden' | 'dusk';
interface DuskGlowCurve {
  afternoon: number;
  golden: number;
  dusk: number;
}

/** 读取主场景当前时段（跨文件零耦合；无宿主 / 审计环境回退为午后）。 */
function readDuskPreset(): DuskPreset {
  if (typeof window === 'undefined') return 'afternoon';
  const api = (window as unknown as { __YUTAI_APP__?: { getTimeOfDay?: () => unknown } }).__YUTAI_APP__;
  const preset = api?.getTimeOfDay?.();
  return preset === 'golden' || preset === 'dusk' ? preset : 'afternoon';
}

/**
 * rd_0003 centerline near the bridge, converted to the construction frame
 * (x relative to the road centerline plateau, z = landmark-local z, y = IR
 * `centerline_y`). Derived from `public/data/yutai-ir.json.gz`.
 */
const ROAD_CENTERLINE: ReadonlyArray<readonly [number, number, number]> = [
  [-7.604, -77.081, 0.0],
  [-6.625, -72.185, 0.0],
  [-5.984, -68.998, 0.0],
  [-5.567, -67.297, 0.005],
  [-4.397, -62.436, 0.072],
  [-3.348, -57.559, 0.211],
  [-2.35, -52.662, 0.407],
  [-1.352, -47.766, 0.639],
  [-0.343, -42.869, 0.883],
  [0.003, -37.909, 1.113],
  [-0.001, -32.908, 1.305],
  [0.005, -27.916, 1.438],
  [0.0, -22.915, 1.497],
  [-0.002, -21.634, 1.5],
  [0.006, -17.923, 1.5],
  [0.001, -12.922, 1.5],
  [-0.003, -7.93, 1.5],
  [0.002, -2.928, 1.5],
  [-0.002, 2.073, 1.5],
  [0.004, 7.065, 1.5],
  [-0.001, 12.066, 1.5],
  [0.005, 17.058, 1.5],
  [0.0, 22.059, 1.5],
  [-0.004, 27.051, 1.5],
  [0.005, 31.512, 1.5],
  [0.002, 32.052, 1.5],
  [-0.003, 37.044, 1.451],
  [-0.077, 42.034, 1.329],
  [-1.348, 46.863, 1.145],
  [-2.609, 51.703, 0.919],
  [-3.879, 56.533, 0.675],
  [-5.15, 61.373, 0.44],
  [-4.944, 66.35, 0.237],
  [-4.658, 71.339, 0.088],
  [-4.372, 76.327, 0.01],
  [-4.234, 78.811, 0.0],
  [-4.086, 81.316, 0.0],
];

interface RoadFrame {
  x: number;
  z: number;
  y: number;
  s: number;
  /** Unit tangent along the road (A → B). */
  tx: number;
  tz: number;
  /** Unit right-hand normal in XZ (matches roadBuilder ribbon convention). */
  nx: number;
  nz: number;
}

const ROAD_ARC: number[] = (() => {
  const out: number[] = [0];
  for (let i = 1; i < ROAD_CENTERLINE.length; i++) {
    const a = ROAD_CENTERLINE[i - 1]!;
    const b = ROAD_CENTERLINE[i]!;
    out.push(out[i - 1]! + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  return out;
})();

const ROAD_TOTAL_ARC = ROAD_ARC[ROAD_ARC.length - 1] ?? 0;

function sampleRoadAtS(s: number): RoadFrame {
  const n = ROAD_CENTERLINE.length;
  const clamped = Math.max(0, Math.min(ROAD_TOTAL_ARC, s));
  let i = 0;
  while (i < n - 2 && (ROAD_ARC[i + 1] ?? 0) < clamped) i++;
  const a = ROAD_CENTERLINE[i]!;
  const b = ROAD_CENTERLINE[i + 1]!;
  const sa = ROAD_ARC[i] ?? 0;
  const sb = ROAD_ARC[i + 1] ?? sa;
  const segLen = Math.max(1e-9, sb - sa);
  const t = Math.min(1, Math.max(0, (clamped - sa) / segLen));
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len2d = Math.hypot(dx, dz) || 1e-9;
  return {
    x: a[0] + dx * t,
    z: a[1] + dz * t,
    y: a[2] + (b[2] - a[2]) * t,
    s: sa + (sb - sa) * t,
    tx: dx / len2d,
    tz: dz / len2d,
    nx: -dz / len2d,
    nz: dx / len2d,
  };
}

function sampleRoadAtZ(z: number): RoadFrame {
  const n = ROAD_CENTERLINE.length;
  const first = ROAD_CENTERLINE[0]!;
  const last = ROAD_CENTERLINE[n - 1]!;
  if (z <= first[1]) return sampleRoadAtS(0);
  if (z >= last[1]) return sampleRoadAtS(ROAD_TOTAL_ARC);
  let i = 0;
  while (i < n - 2 && (ROAD_CENTERLINE[i + 1]?.[1] ?? 0) < z) i++;
  const a = ROAD_CENTERLINE[i]!;
  const b = ROAD_CENTERLINE[i + 1]!;
  const dz = b[1] - a[1];
  const t = dz > 1e-9 ? (z - a[1]) / dz : 0;
  const sa = ROAD_ARC[i] ?? 0;
  const sb = ROAD_ARC[i + 1] ?? sa;
  return sampleRoadAtS(sa + (sb - sa) * t);
}

function sAtZ(z: number): number {
  return sampleRoadAtZ(z).s;
}

/**
 * Deck elevation at landmark-local z (metres above ground). Matches
 * `rd_0003.centerline_y` at the bridge centerline (peak +1.50 m).
 */
export function deckElevation(z: number): number {
  return sampleRoadAtZ(z).y;
}

/** Resample the embedded centerline between sStart..sEnd, keeping every
 * original IR vertex and subdividing to <= maxStep (matches roadBuilder). */
function buildSpanFrames(sStart: number, sEnd: number, maxStep: number): RoadFrame[] {
  const s0 = Math.max(0, Math.min(ROAD_TOTAL_ARC, sStart));
  const s1 = Math.max(s0, Math.min(ROAD_TOTAL_ARC, sEnd));
  const stations: number[] = [s0];
  for (let i = 0; i < ROAD_CENTERLINE.length - 1; i++) {
    const a = ROAD_ARC[i] ?? 0;
    const b = ROAD_ARC[i + 1] ?? a;
    const lo = Math.max(a, s0);
    const hi = Math.min(b, s1);
    if (hi <= lo + 1e-6) continue;
    const steps = Math.max(1, Math.ceil((hi - lo) / maxStep));
    for (let k = 1; k <= steps; k++) stations.push(lo + ((hi - lo) * k) / steps);
  }
  const frames: RoadFrame[] = [];
  let prevS = -Infinity;
  for (const s of stations) {
    if (s - prevS < 1e-4) continue;
    frames.push(sampleRoadAtS(s));
    prevS = s;
  }
  return frames;
}

function headingOf(frame: RoadFrame): number {
  return Math.atan2(frame.tx, frame.tz);
}

/* ---------------- Oriented box placement helpers ---------------- */

const _basisMatrix = new THREE.Matrix4();
const _axisX = new THREE.Vector3();
const _axisY = new THREE.Vector3();
const _axisZ = new THREE.Vector3();
const _euler = new THREE.Euler();

function segmentOrientation(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  nx: number,
  nz: number,
): { rx: number; ry: number; rz: number } {
  _axisZ.set(bx - ax, by - ay, bz - az);
  if (_axisZ.lengthSq() < 1e-12) return { rx: 0, ry: 0, rz: 0 };
  _axisZ.normalize();
  _axisX.set(nx, 0, nz);
  _axisX.addScaledVector(_axisZ, -_axisX.dot(_axisZ));
  if (_axisX.lengthSq() < 1e-9) _axisX.set(1, 0, 0);
  _axisX.normalize();
  // 右手基（Y = Z × X）：X 为水平横断面、Y 为竖直向上（随纵坡微倾）。若误用 X × Z 会得到
  // 反射基（det = -1），Euler 分解会把盒体横向滚转约 1°，使桥面板在引坡段一侧翘出路面。
  _axisY.crossVectors(_axisZ, _axisX).normalize();
  _basisMatrix.makeBasis(_axisX, _axisY, _axisZ);
  _euler.setFromRotationMatrix(_basisMatrix, 'XYZ');
  return { rx: _euler.x, ry: _euler.y, rz: _euler.z };
}

/** Append a box spanning frame a→b at lateral offset `offset`, centred `dy`
 * above the deck surface. */
function addSegmentBox(
  items: InstancedBoxItem[],
  a: RoadFrame,
  b: RoadFrame,
  offset: number,
  dy: number,
  w: number,
  h: number,
  lenExtra = 0.04,
): void {
  const ax = a.x + a.nx * offset;
  const ay = a.y + dy;
  const az = a.z + a.nz * offset;
  const bx = b.x + b.nx * offset;
  const by = b.y + dy;
  const bz = b.z + b.nz * offset;
  const len = Math.hypot(bx - ax, by - ay, bz - az);
  if (len < 1e-4) return;
  const mnx = (a.nx + b.nx) * 0.5;
  const mnz = (a.nz + b.nz) * 0.5;
  const oriented = segmentOrientation(ax, ay, az, bx, by, bz, mnx, mnz);
  items.push({
    w,
    h,
    d: Math.max(0.01, len + lenExtra),
    x: (ax + bx) * 0.5,
    y: (ay + by) * 0.5,
    z: (az + bz) * 0.5,
    rx: oriented.rx,
    ry: oriented.ry,
    rz: oriented.rz,
  });
}

function offsetPoint(frame: RoadFrame, offset: number, dy: number): [number, number, number] {
  return [frame.x + frame.nx * offset, frame.y + dy, frame.z + frame.nz * offset];
}

/* ---------------- 程序化贴图辅助（石板浮雕 / 栈桥木条板） ---------------- */

/** 确定性伪随机数（与 types.ts 的 mulberry32 同构，保证各端贴图一致）。 */
function reliefRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 显式标记为 sRGB 漫反射 / 自发光贴图（Three r152+ 颜色管理）。 */
function tagSRGB<T extends THREE.Texture | null>(tex: T): T {
  if (tex) {
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
  }
  return tex;
}

/** 栈桥实木条板贴图（横向铺板、木纹、板缝与风化污渍）。 */
function createDockPlankTexture(): THREE.CanvasTexture | null {
  const tex = createCanvasTexture(512, 256, (ctx, w, h) => {
    const rand = reliefRandom(611);
    const planks = 8;
    const ph = h / planks;
    for (let i = 0; i < planks; i += 1) {
      const y = i * ph;
      const tone = (rand() - 0.5) * 26;
      const r = Math.round(138 + tone);
      const g = Math.round(112 + tone * 0.8);
      const b = Math.round(82 + tone * 0.6);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(0, y, w, ph);
      // 木纹丝缕
      for (let k = 0; k < 22; k += 1) {
        const gy = y + 2 + rand() * (ph - 4);
        const gx = rand() * w;
        const gw = 30 + rand() * 140;
        ctx.strokeStyle = rand() > 0.5 ? 'rgba(58,42,26,0.22)' : 'rgba(212,182,142,0.14)';
        ctx.lineWidth = 1 + rand();
        ctx.beginPath();
        ctx.moveTo(gx, gy);
        ctx.lineTo(gx + gw, gy + (rand() - 0.5) * 2);
        ctx.stroke();
      }
      // 板缝阴影 + 受光棱边
      ctx.fillStyle = 'rgba(26,20,14,0.72)';
      ctx.fillRect(0, y, w, 3);
      ctx.fillStyle = 'rgba(230,205,170,0.18)';
      ctx.fillRect(0, y + 3, w, 1.5);
      // 端头拼缝
      const joint = (0.18 + rand() * 0.64) * w;
      ctx.fillStyle = 'rgba(30,24,18,0.55)';
      ctx.fillRect(joint, y, 2, ph);
    }
    // 潮湿风化斑
    for (let i = 0; i < 12; i += 1) {
      const bx = rand() * w;
      const by = rand() * h;
      const br = 20 + rand() * 50;
      const g = ctx.createRadialGradient(bx, by, 0, bx, by, br);
      g.addColorStop(0, 'rgba(42,36,26,0.22)');
      g.addColorStop(1, 'rgba(42,36,26,0)');
      ctx.fillStyle = g;
      ctx.fillRect(bx - br, by - br, br * 2, br * 2);
    }
  });
  if (tex) {
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(4, 1);
    tex.needsUpdate = true;
  }
  return tex;
}

interface ReliefTextureSet {
  map: THREE.CanvasTexture | null;
  normalMap: THREE.CanvasTexture | null;
}

/**
 * 鲁西南 / 鱼台传统栏板四题材浅浮雕贴图组（2×2 图集，单材质零新增 draw call）：
 *   0 荷花（莲瓣 + 莲蓬）  1 鱼台鲤鱼（跃鲤 + 水花）
 *   2 水波纹（叠浪卷涡）    3 祥云（如意云头 + 拖尾）
 * 逐格绘制灰度高度场（含外框跌级），再派生暖灰花岗岩漫反射贴图（缝隙深色 +
 * 石质颗粒 + 雨痕）与切线空间法线贴图（Sobel 求导按单元格钳制，杜绝跨格渗色）。
 */
function createLotusCloudReliefTextures(): ReliefTextureSet {
  if (typeof document === 'undefined') return { map: null, normalMap: null };
  const CW = 512;
  const CH = 160;
  const W = CW * 2;
  const H = CH * 2;
  const heightCanvas = document.createElement('canvas');
  heightCanvas.width = W;
  heightCanvas.height = H;
  const hctx = heightCanvas.getContext('2d');
  if (!hctx) return { map: null, normalMap: null };

  const tone = (v: number): string => {
    const c = Math.max(0, Math.min(255, Math.round(v)));
    return `rgb(${c},${c},${c})`;
  };

  /** 单元格外框跌级：宽边框 + 内缘暗槽 + 受光细棱 + 内凹板心。 */
  const drawPanelFrame = (): void => {
    // 凹入板心（深色底）
    hctx.fillStyle = tone(88);
    hctx.fillRect(0, 0, CW, CH);
    // 外框宽边（高起受光带）
    hctx.fillStyle = tone(212);
    hctx.fillRect(0, 0, CW, 11);
    hctx.fillRect(0, CH - 11, CW, 11);
    hctx.fillRect(0, 0, 11, CH);
    hctx.fillRect(CW - 11, 0, 11, CH);
    // 外框内缘受光高棱（倒角亮线）
    hctx.fillStyle = tone(240);
    hctx.fillRect(11, 11, CW - 22, 2.5);
    hctx.fillRect(11, CH - 13.5, CW - 22, 2.5);
    hctx.fillRect(11, 11, 2.5, CH - 22);
    hctx.fillRect(CW - 13.5, 11, 2.5, CH - 22);
    // 深阴刻槽（跌级阴影线：最低高度 → 漫反射深槽 + 法线锐利倒角，压出石框厚度）
    hctx.fillStyle = tone(6);
    hctx.fillRect(13.5, 13.5, CW - 27, 3.5);
    hctx.fillRect(13.5, CH - 17, CW - 27, 3.5);
    hctx.fillRect(13.5, 13.5, 3.5, CH - 27);
    hctx.fillRect(CW - 17, 13.5, 3.5, CH - 27);
    // 内框凸棱（二级跌级圆角线脚）
    hctx.fillStyle = tone(184);
    hctx.fillRect(17, 17, CW - 34, 4);
    hctx.fillRect(17, CH - 21, CW - 34, 4);
    hctx.fillRect(17, 17, 4, CH - 34);
    hctx.fillRect(CW - 21, 17, 4, CH - 34);
    // 内凹板心（比外框低 3 级，浅浮雕浮起其上）
    hctx.fillStyle = tone(88);
    hctx.fillRect(21, 21, CW - 42, CH - 42);
  };

  /** 透雕收尾：四角镂空孔洞（深孔 + 受光孔缘），增强栏板透雕石框的通透层次。 */
  const drawFramePiercings = (): void => {
    for (const [hx, hy] of [
      [42, 34],
      [CW - 42, 34],
      [42, CH - 34],
      [CW - 42, CH - 34],
    ] as const) {
      hctx.fillStyle = tone(4);
      hctx.beginPath();
      hctx.ellipse(hx, hy, 8.5, 4.8, 0, 0, Math.PI * 2);
      hctx.fill();
      hctx.strokeStyle = tone(198);
      hctx.lineWidth = 2.4;
      hctx.stroke();
      // 孔缘内侧高光小弧
      hctx.strokeStyle = tone(236);
      hctx.lineWidth = 1.2;
      hctx.beginPath();
      hctx.ellipse(hx, hy, 10.6, 6.2, 0, Math.PI * 0.15, Math.PI * 0.85);
      hctx.stroke();
    }
  };

  // 莲瓣绘制（长度向尖瓣、带中脉凹槽）
  const drawPetal = (cx: number, cy: number, angle: number, length: number, width: number, bright: number): void => {
    hctx.save();
    hctx.translate(cx, cy);
    hctx.rotate(angle);
    const grad = hctx.createLinearGradient(0, 0, length, 0);
    grad.addColorStop(0, tone(bright - 70));
    grad.addColorStop(0.55, tone(bright));
    grad.addColorStop(1, tone(Math.min(246, bright + 18)));
    hctx.fillStyle = grad;
    hctx.beginPath();
    hctx.moveTo(0, 0);
    hctx.quadraticCurveTo(length * 0.55, -width, length, 0);
    hctx.quadraticCurveTo(length * 0.55, width, 0, 0);
    hctx.closePath();
    hctx.fill();
    hctx.strokeStyle = tone(bright - 96);
    hctx.lineWidth = 2;
    hctx.stroke();
    hctx.strokeStyle = tone(bright - 56);
    hctx.lineWidth = 1.5;
    hctx.beginPath();
    hctx.moveTo(length * 0.16, 0);
    hctx.lineTo(length * 0.78, 0);
    hctx.stroke();
    hctx.restore();
  };

  // 卷云纹（祥云）：拖尾云气 + 主涡卷 + 小副卷
  const drawCloudCurl = (ox: number, oy: number, r: number, dir: number, bright: number): void => {
    hctx.save();
    hctx.translate(ox, oy);
    hctx.scale(dir, 1);
    hctx.lineCap = 'round';
    // 拖尾
    const tail = (lineWidth: number, color: number): void => {
      hctx.strokeStyle = tone(color);
      hctx.lineWidth = lineWidth;
      hctx.beginPath();
      hctx.moveTo(-r * 2.4, r * 0.72);
      hctx.bezierCurveTo(-r * 1.5, r * 0.95, -r * 0.6, r * 0.35, -r * 0.1, r * 0.1);
      hctx.stroke();
    };
    tail(15, bright - 72);
    tail(9, bright);
    // 涡卷
    const spiral = (lineWidth: number, color: number): void => {
      hctx.strokeStyle = tone(color);
      hctx.lineWidth = lineWidth;
      hctx.beginPath();
      for (let k = 0; k <= 56; k += 1) {
        const t = k / 56;
        const ang = t * Math.PI * 2.5;
        const rad = r * (1 - t * 0.82);
        const px = Math.cos(ang) * rad;
        const py = Math.sin(ang) * rad;
        if (k === 0) hctx.moveTo(px, py);
        else hctx.lineTo(px, py);
      }
      hctx.stroke();
    };
    spiral(13, bright - 78);
    spiral(8, bright);
    // 副卷
    hctx.strokeStyle = tone(bright - 40);
    hctx.lineWidth = 7;
    hctx.beginPath();
    hctx.arc(r * 1.35, -r * 0.55, r * 0.52, Math.PI * 0.2, Math.PI * 1.6);
    hctx.stroke();
    hctx.restore();
  };

  // 水波卷涡：浪脊拖尾 + 主卷 + 小副卷（减浪浮雕）
  const drawWaveCurl = (ox: number, oy: number, r: number, dir: number, bright: number): void => {
    hctx.save();
    hctx.translate(ox, oy);
    hctx.scale(dir, 1);
    hctx.lineCap = 'round';
    // 浪脊拖尾
    const crest = (lineWidth: number, color: number): void => {
      hctx.strokeStyle = tone(color);
      hctx.lineWidth = lineWidth;
      hctx.beginPath();
      hctx.moveTo(-r * 2.5, r * 0.8);
      hctx.quadraticCurveTo(-r * 1.15, r * 0.95, r * 0.12, r * 0.24);
      hctx.stroke();
    };
    crest(14, bright - 74);
    crest(8, bright);
    // 卷涡
    const spiral = (lineWidth: number, color: number, scale: number): void => {
      hctx.strokeStyle = tone(color);
      hctx.lineWidth = lineWidth;
      hctx.beginPath();
      for (let k = 0; k <= 48; k += 1) {
        const t = k / 48;
        const ang = t * Math.PI * 2.25;
        const rad = r * scale * (1 - t * 0.86);
        const px = Math.cos(ang) * rad;
        const py = Math.sin(ang) * rad;
        if (k === 0) hctx.moveTo(px, py);
        else hctx.lineTo(px, py);
      }
      hctx.stroke();
    };
    spiral(12, bright - 76, 1);
    spiral(7, bright, 1);
    spiral(5, bright - 26, 0.58);
    // 浪花小副卷
    hctx.strokeStyle = tone(bright - 38);
    hctx.lineWidth = 6;
    hctx.beginPath();
    hctx.arc(r * 1.25, -r * 0.5, r * 0.46, Math.PI * 0.15, Math.PI * 1.5);
    hctx.stroke();
    hctx.restore();
  };

  /** 题材 0：荷花（外圈 9 瓣 + 内圈 6 瓣 + 莲蓬 + 两侧莲苞）。 */
  const drawLotusMotif = (): void => {
    const cx = CW * 0.5;
    const cy = CH * 0.5;
    for (let i = 0; i < 9; i += 1) {
      drawPetal(cx, cy, (i / 9) * Math.PI * 2, 58, 15, 190);
    }
    for (let i = 0; i < 6; i += 1) {
      drawPetal(cx, cy, (i / 6) * Math.PI * 2 + Math.PI / 6, 42, 12, 212);
    }
    const podGrad = hctx.createRadialGradient(cx - 4, cy - 4, 2, cx, cy, 22);
    podGrad.addColorStop(0, tone(242));
    podGrad.addColorStop(0.7, tone(196));
    podGrad.addColorStop(1, tone(128));
    hctx.fillStyle = podGrad;
    hctx.beginPath();
    hctx.arc(cx, cy, 22, 0, Math.PI * 2);
    hctx.fill();
    hctx.strokeStyle = tone(70);
    hctx.lineWidth = 2;
    hctx.stroke();
    for (let i = 0; i < 7; i += 1) {
      const a = (i / 7) * Math.PI * 2;
      hctx.fillStyle = tone(112);
      hctx.beginPath();
      hctx.arc(cx + Math.cos(a) * 10, cy + Math.sin(a) * 10, 3.1, 0, Math.PI * 2);
      hctx.fill();
    }
    hctx.fillStyle = tone(120);
    hctx.beginPath();
    hctx.arc(cx, cy, 3.4, 0, Math.PI * 2);
    hctx.fill();
    // 两侧小莲苞
    for (const dx of [-200, 200]) {
      drawPetal(cx + dx, cy, 0, 21, 9, 168);
      drawPetal(cx + dx, cy, Math.PI, 21, 9, 168);
      drawPetal(cx + dx, cy, -Math.PI / 2, 19, 8, 158);
      drawPetal(cx + dx, cy, Math.PI / 2, 19, 8, 158);
    }
  };

  /** 题材 1：鱼台鲤鱼（跃鲤 + 鳞片 + 尾鳍 + 水花涟漪）。 */
  const drawCarpMotif = (): void => {
    const cx = CW * 0.5;
    const cy = CH * 0.5;
    // 底部水花涟漪
    hctx.strokeStyle = tone(148);
    hctx.lineWidth = 6;
    for (const [ox, rw] of [
      [-118, 58],
      [46, 86],
      [150, 44],
    ] as const) {
      hctx.beginPath();
      hctx.ellipse(cx + ox, cy + 44, rw, 13, 0, 0, Math.PI * 2);
      hctx.stroke();
    }
    // 鲤身（头左尾右的弧形叶状）
    const body = hctx.createLinearGradient(0, cy - 46, 0, cy + 46);
    body.addColorStop(0, tone(226));
    body.addColorStop(0.5, tone(200));
    body.addColorStop(1, tone(158));
    hctx.fillStyle = body;
    hctx.beginPath();
    hctx.moveTo(cx - 150, cy + 4);
    hctx.bezierCurveTo(cx - 108, cy - 52, cx + 30, cy - 58, cx + 138, cy - 8);
    hctx.bezierCurveTo(cx + 66, cy + 4, cx + 16, cy + 28, cx - 40, cy + 44);
    hctx.bezierCurveTo(cx - 96, cy + 52, cx - 140, cy + 30, cx - 150, cy + 4);
    hctx.closePath();
    hctx.fill();
    hctx.strokeStyle = tone(78);
    hctx.lineWidth = 4;
    hctx.stroke();
    // 背鳍（锯齿状）
    hctx.fillStyle = tone(192);
    hctx.beginPath();
    hctx.moveTo(cx - 62, cy - 34);
    hctx.quadraticCurveTo(cx - 34, cy - 72, cx - 16, cy - 50);
    hctx.quadraticCurveTo(cx, cy - 78, cx + 14, cy - 52);
    hctx.quadraticCurveTo(cx + 30, cy - 72, cx + 44, cy - 44);
    hctx.quadraticCurveTo(cx - 10, cy - 38, cx - 62, cy - 34);
    hctx.closePath();
    hctx.fill();
    hctx.strokeStyle = tone(90);
    hctx.lineWidth = 3;
    hctx.stroke();
    // 尾鳍（双叶）
    hctx.fillStyle = tone(208);
    hctx.beginPath();
    hctx.moveTo(cx + 130, cy - 8);
    hctx.bezierCurveTo(cx + 172, cy - 52, cx + 214, cy - 58, cx + 226, cy - 44);
    hctx.bezierCurveTo(cx + 202, cy - 24, cx + 190, cy - 10, cx + 176, cy - 2);
    hctx.bezierCurveTo(cx + 192, cy + 14, cx + 204, cy + 34, cx + 224, cy + 52);
    hctx.bezierCurveTo(cx + 208, cy + 64, cx + 164, cy + 46, cx + 130, cy + 10);
    hctx.closePath();
    hctx.fill();
    hctx.strokeStyle = tone(88);
    hctx.lineWidth = 3.5;
    hctx.stroke();
    hctx.strokeStyle = tone(120);
    hctx.lineWidth = 2.5;
    for (const [ty] of [[-34], [-6], [34]] as const) {
      hctx.beginPath();
      hctx.moveTo(cx + 140, cy - 2);
      hctx.lineTo(cx + 212, cy + ty);
      hctx.stroke();
    }
    // 胸鳍（腹侧）
    hctx.fillStyle = tone(190);
    hctx.beginPath();
    hctx.moveTo(cx - 110, cy + 22);
    hctx.quadraticCurveTo(cx - 128, cy + 52, cx - 102, cy + 66);
    hctx.quadraticCurveTo(cx - 86, cy + 44, cx - 74, cy + 26);
    hctx.closePath();
    hctx.fill();
    hctx.strokeStyle = tone(90);
    hctx.lineWidth = 3;
    hctx.stroke();
    // 鳞片（半圆叠瓦）
    hctx.strokeStyle = tone(128);
    hctx.lineWidth = 2.4;
    for (let row = 0; row < 5; row += 1) {
      for (let col = 0; col < 9; col += 1) {
        const sx = cx - 54 + col * 20 + (row % 2) * 10;
        const sy = cy - 28 + row * 13;
        const nx = (sx - (cx - 6)) / 118;
        const ny = (sy - (cy - 8)) / 38;
        if (nx * nx + ny * ny > 0.78) continue;
        hctx.beginPath();
        hctx.arc(sx, sy, 9, Math.PI * 0.12, Math.PI * 0.95);
        hctx.stroke();
      }
    }
    // 鳃盖 + 眼 + 鲤须
    hctx.strokeStyle = tone(96);
    hctx.lineWidth = 3.5;
    hctx.beginPath();
    hctx.arc(cx - 86, cy - 2, 25, Math.PI * 0.58, Math.PI * 1.42);
    hctx.stroke();
    hctx.fillStyle = tone(236);
    hctx.beginPath();
    hctx.arc(cx - 118, cy - 10, 10, 0, Math.PI * 2);
    hctx.fill();
    hctx.strokeStyle = tone(70);
    hctx.lineWidth = 3;
    hctx.stroke();
    hctx.fillStyle = tone(58);
    hctx.beginPath();
    hctx.arc(cx - 120, cy - 10, 4.5, 0, Math.PI * 2);
    hctx.fill();
    hctx.strokeStyle = tone(92);
    hctx.lineWidth = 3;
    hctx.beginPath();
    hctx.moveTo(cx - 148, cy + 2);
    hctx.quadraticCurveTo(cx - 164, cy + 10, cx - 158, cy + 22);
    hctx.stroke();
    // 气泡水珠
    for (const [bx, by, br] of [
      [cx - 132, cy - 40, 8],
      [cx - 108, cy - 52, 5],
      [cx - 146, cy - 56, 4],
    ] as const) {
      hctx.fillStyle = tone(214);
      hctx.beginPath();
      hctx.arc(bx, by, br, 0, Math.PI * 2);
      hctx.fill();
      hctx.strokeStyle = tone(122);
      hctx.lineWidth = 2;
      hctx.stroke();
    }
  };

  /** 题材 2：水波纹（三行叠浪卷涡，前后错位）。 */
  const drawWaveMotif = (): void => {
    const cx = CW * 0.5;
    const cy = CH * 0.5;
    const rows = [
      { y: cy + 30, x0: cx - 188, step: 94, r: 20, dir: 1 },
      { y: cy + 4, x0: cx - 141, step: 94, r: 22, dir: -1 },
      { y: cy - 22, x0: cx - 188, step: 94, r: 19, dir: 1 },
    ] as const;
    for (const row of rows) {
      for (let k = 0; k < 5; k += 1) {
        const wx = row.x0 + k * row.step;
        // 波脊弧线（暗底 + 亮棱双描边 → 浮雕高度）
        const ridge = (lineWidth: number, color: number): void => {
          hctx.strokeStyle = tone(color);
          hctx.lineWidth = lineWidth;
          hctx.beginPath();
          hctx.moveTo(wx - 40, row.y + 22);
          hctx.quadraticCurveTo(wx - 6, row.y - 32, wx + 38, row.y + 16);
          hctx.stroke();
        };
        ridge(13, 74);
        ridge(7, 176);
        drawWaveCurl(wx - 4, row.y - 8, row.r, row.dir, 212);
      }
    }
  };

  /** 题材 3：祥云（双主云头 + 如意小云 + 四角云尾）。 */
  const drawCloudMotif = (): void => {
    const cx = CW * 0.5;
    const cy = CH * 0.5;
    drawCloudCurl(cx - 66, cy + 4, 34, 1, 202);
    drawCloudCurl(cx + 66, cy + 4, 34, -1, 202);
    drawCloudCurl(cx - 18, cy - 30, 16, 1, 196);
    drawCloudCurl(cx + 18, cy - 30, 16, -1, 196);
    for (const sx of [-1, 1]) {
      drawCloudCurl(cx + sx * 178, cy - 32, 12, sx, 172);
      drawCloudCurl(cx + sx * 178, cy + 34, 12, -sx, 172);
    }
  };

  // 2×2 图集逐格绘制：0 荷（左上）1 鲤（右上）2 波（左下）3 云（右下）
  const motifPainters = [drawLotusMotif, drawCarpMotif, drawWaveMotif, drawCloudMotif] as const;
  for (let motif = 0; motif < motifPainters.length; motif += 1) {
    const col = motif % 2;
    const row = Math.floor(motif / 2);
    hctx.save();
    hctx.translate(col * CW, row * CH);
    hctx.beginPath();
    hctx.rect(0, 0, CW, CH);
    hctx.clip();
    drawPanelFrame();
    motifPainters[motif]!();
    drawFramePiercings();
    hctx.restore();
  }

  const heightData = hctx.getImageData(0, 0, W, H).data;
  // 高度场预平滑（[1,2,1] 可分离卷积）：把 Canvas 硬边化为 2–3 px 柔和倒角，
  // 避免 Sobel 法线在 1 px 边界处产生近乎 90° 的尖锐噪点（浮雕更干净利落）。
  // 卷积在各自 512×160 单元格内钳制，2×2 图集四格之间互不渗色。
  const rawHeight = new Float32Array(W * H);
  for (let i = 0; i < W * H; i += 1) rawHeight[i] = (heightData[i * 4] ?? 128) / 255;
  const blurH = new Float32Array(W * H);
  for (let y = 0; y < H; y += 1) {
    const row = y * W;
    for (let col = 0; col < 2; col += 1) {
      const x0 = col * CW;
      const x1 = x0 + CW - 1;
      for (let x = x0; x <= x1; x += 1) {
        const l = rawHeight[row + Math.max(x0, x - 1)]!;
        const c = rawHeight[row + x]!;
        const r = rawHeight[row + Math.min(x1, x + 1)]!;
        blurH[row + x] = (l + 2 * c + r) * 0.25;
      }
    }
  }
  const heightField = new Float32Array(W * H);
  for (let rowIdx = 0; rowIdx < 2; rowIdx += 1) {
    const y0 = rowIdx * CH;
    const y1 = y0 + CH - 1;
    for (let y = y0; y <= y1; y += 1) {
      const up = Math.max(y0, y - 1) * W;
      const mid = y * W;
      const down = Math.min(y1, y + 1) * W;
      for (let x = 0; x < W; x += 1) {
        heightField[mid + x] = (blurH[up + x]! + 2 * blurH[mid + x]! + blurH[down + x]!) * 0.25;
      }
    }
  }
  const heightAt = (x: number, y: number): number => {
    const c0 = x < CW ? 0 : CW;
    const r0 = y < CH ? 0 : CH;
    const px = Math.max(c0, Math.min(c0 + CW - 1, x));
    const py = Math.max(r0, Math.min(r0 + CH - 1, y));
    return heightField[py * W + px] ?? 0.5;
  };

  // 漫反射：高度 → 花岗岩明暗（凹槽冷灰暗影 / 凸面暖石灰 / 高光棱边）+ 石质颗粒 + 竖向雨痕
  const map = createCanvasTexture(W, H, (ctx) => {
    const img = ctx.createImageData(W, H);
    const out = img.data;
    const rand = reliefRandom(733);
    for (let y = 0; y < H; y += 1) {
      const grimeY = (y % CH) / CH;
      for (let x = 0; x < W; x += 1) {
        const hv = heightAt(x, y);
        let r: number;
        let g: number;
        let b: number;
        if (hv < 0.46) {
          const k = hv / 0.46;
          r = 72 + (196 - 72) * k;
          g = 67 + (187 - 67) * k;
          b = 58 + (167 - 58) * k;
        } else {
          const k = (hv - 0.46) / 0.54;
          r = 196 + (226 - 196) * k;
          g = 187 + (218 - 187) * k;
          b = 167 + (198 - 167) * k;
        }
        const grain = (rand() - 0.5) * 16;
        const streak = Math.sin(x * 0.071 + 1.3) * 3 + (rand() - 0.5) * 4;
        const cellX = x % CW;
        const edgeAO = 1 - 0.14 * Math.max(0, 1 - Math.min(cellX, CW - 1 - cellX) / 26);
        const bottomDamp = 1 - (0.1 * Math.max(0, grimeY - 0.55)) / 0.45;
        const f = edgeAO * bottomDamp;
        const idx = (y * W + x) * 4;
        // 颜色钳制 ≤ 244：任何时刻不产生纯白 (255,255,255) 浮雕高光
        out[idx] = Math.max(0, Math.min(244, (r + grain + streak) * f));
        out[idx + 1] = Math.max(0, Math.min(244, (g + grain * 0.95 + streak) * f));
        out[idx + 2] = Math.max(0, Math.min(244, (b + grain * 0.85 + streak) * f));
        out[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  });
  if (map) {
    map.colorSpace = THREE.SRGBColorSpace;
    map.wrapS = THREE.ClampToEdgeWrapping;
    map.wrapT = THREE.ClampToEdgeWrapping;
    map.anisotropy = 8;
    map.needsUpdate = true;
  }

  // 法线：Sobel 求导（切线空间，+Y 向上，Canvas y 向下且 flipY=true 故 ny = +dy；
  // 颜色空间必须为 NoColorSpace，数据纹理不经 sRGB 解码）
  const normalMap = createCanvasTexture(W, H, (ctx) => {
    const img = ctx.createImageData(W, H);
    const out = img.data;
    const strength = 2.2;
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const tl = heightAt(x - 1, y - 1);
        const tc = heightAt(x, y - 1);
        const tr = heightAt(x + 1, y - 1);
        const ml = heightAt(x - 1, y);
        const mr = heightAt(x + 1, y);
        const bl = heightAt(x - 1, y + 1);
        const bc = heightAt(x, y + 1);
        const br = heightAt(x + 1, y + 1);
        const dx = tr + 2 * mr + br - (tl + 2 * ml + bl);
        const dy = bl + 2 * bc + br - (tl + 2 * tc + tr);
        let nx = -dx * strength;
        let ny = dy * strength;
        let nz = 1;
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len;
        ny /= len;
        nz /= len;
        const idx = (y * W + x) * 4;
        out[idx] = Math.round((nx * 0.5 + 0.5) * 255);
        out[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
        out[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
        out[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  });
  if (normalMap) {
    normalMap.colorSpace = THREE.NoColorSpace;
    normalMap.wrapS = THREE.ClampToEdgeWrapping;
    normalMap.wrapT = THREE.ClampToEdgeWrapping;
    normalMap.anisotropy = 8;
    normalMap.needsUpdate = true;
  }

  return { map, normalMap };
}

export function createXizhiRiverBridgeLandmark(options: LandmarkBuildOptions = {}): LandmarkBuildResult {
  const palette = new MaterialPalette(options.materials);
  const group = new THREE.Group();
  const bridge = new THREE.Group();
  bridge.name = 'xizhi-bridge-aligned';
  bridge.position.x = X_SHIFT;
  group.add(bridge);
  const colliders: ColliderSegment[] = [];

  /* ---------------- 时段发光注册（轮廓 LED / 路灯 / 码头 / 牌匾） ---------------- */
  const duskMaterials: Array<{ material: THREE.MeshStandardMaterial; curve: DuskGlowCurve }> = [];
  let activeDuskPreset: DuskPreset | null = null;

  function syncDuskLighting(force = false): void {
    const preset = readDuskPreset();
    if (!force && preset === activeDuskPreset) return;
    activeDuskPreset = preset;
    for (const entry of duskMaterials) {
      entry.material.emissiveIntensity = entry.curve[preset];
    }
  }

  /**
   * 注册随时段调节自发光强度的材质：
   * - `landmarkTextured` 标记让合批走“材质保留”分支（非贴图自发光材质也保留实例与钩子）；
   * - `onBeforeRender` 轮询时段，仅在切换时批量写入 emissiveIntensity（每帧开销可忽略）；
   * - 午后曲线值为 0，确保午后 / 审计截图零自发光泄漏。
   */
  function registerDuskMaterial(material: THREE.MeshStandardMaterial, curve: DuskGlowCurve): THREE.MeshStandardMaterial {
    material.userData.landmarkTextured = true;
    material.emissiveIntensity = curve.afternoon;
    duskMaterials.push({ material, curve });
    const previous = material.onBeforeRender;
    material.onBeforeRender = (...args: Parameters<THREE.MeshStandardMaterial['onBeforeRender']>): void => {
      if (typeof previous === 'function') previous.apply(material, args);
      syncDuskLighting();
    };
    return material;
  }

  /** 牌匾文字等 signage 平面：禁止合批以保留独立材质与发光钩子。 */
  function registerDuskMesh(mesh: THREE.Mesh, curve: DuskGlowCurve): THREE.Mesh {
    mesh.userData.noMerge = true;
    mesh.userData.preserveShadows = true;
    registerDuskMaterial(mesh.material as THREE.MeshStandardMaterial, curve);
    return mesh;
  }

  // 黄昏发光曲线：午后 0 → 黄金时刻微亮 → 黄昏满亮（亮度曲线单调平滑）
  const DUSK_LED: DuskGlowCurve = { afternoon: 0, golden: 0.62, dusk: 2.05 };
  const DUSK_LAMP: DuskGlowCurve = { afternoon: 0, golden: 0.6, dusk: 1.75 };
  const DUSK_KIOSK: DuskGlowCurve = { afternoon: 0, golden: 0.5, dusk: 1.55 };
  const DUSK_PLATE: DuskGlowCurve = { afternoon: 0, golden: 0.35, dusk: 1.0 };
  const DUSK_PLAQUE_TEXT: DuskGlowCurve = { afternoon: 0, golden: 0.55, dusk: 1.8 };
  const DUSK_SIDE_TEXT: DuskGlowCurve = { afternoon: 0, golden: 0.58, dusk: 1.9 };
  const DUSK_DOCK_TEXT: DuskGlowCurve = { afternoon: 0, golden: 0.46, dusk: 1.4 };
  const DUSK_KIOSK_TEXT: DuskGlowCurve = { afternoon: 0, golden: 0.4, dusk: 1.2 };

  /* ---------------- 材质（写实风化贴图） ---------------- */
  // 实景（2021-07 孝贤大道）人行道：暖米色 / 浅赭色石材铺装（非冷灰白）
  const sidewalkTex = tagSRGB(
    createWeatheredStoneTexture({
      base: '#c9b79d',
      mortar: 'rgba(84,74,62,0.44)',
      accent: '#b7a487',
      accentChance: 0.22,
      rows: 4,
      cols: 3,
      grime: 0.4,
      seed: 31,
    }),
  );
  if (sidewalkTex) {
    sidewalkTex.wrapS = THREE.RepeatWrapping;
    sidewalkTex.wrapT = THREE.RepeatWrapping;
    sidewalkTex.repeat.set(2, 2);
  }
  // 桥台 / 翼墙 / 拱肩 / 驳岸：鲁西南暖浅灰花岗岩条石（对应 2016/2021 街景河岸
  // 与桥台石砌——浅暖灰褐条石，而非冷青灰）
  const ashlarTex = tagSRGB(
    createWeatheredStoneTexture({
      base: '#a79e8f',
      mortar: 'rgba(58,54,47,0.6)',
      accent: '#978e7f',
      accentChance: 0.32,
      rows: 6,
      cols: 3,
      grime: 0.74,
      seed: 131,
    }),
  );
  if (ashlarTex) {
    ashlarTex.wrapS = THREE.RepeatWrapping;
    ashlarTex.wrapT = THREE.RepeatWrapping;
    ashlarTex.repeat.set(4, 2);
  }
  // 桥名牌底板：深色细凿花岗岩（微颗粒，非纯色塑料板）
  const plaqueGraniteTex = tagSRGB(
    createWeatheredStoneTexture({
      base: '#2f3336',
      mortar: 'rgba(14,16,18,0.55)',
      accent: '#3a3f43',
      accentChance: 0.22,
      rows: 2,
      cols: 4,
      grime: 0.18,
      seed: 151,
    }),
  );
  if (plaqueGraniteTex) {
    plaqueGraniteTex.wrapS = THREE.RepeatWrapping;
    plaqueGraniteTex.wrapT = THREE.RepeatWrapping;
    plaqueGraniteTex.repeat.set(3, 1);
  }
  // 桥头石柱 / 石栏板：实景暖灰褐风化花岗岩（街景实测：阴面 ≈182,149,113，阳面更浅）
  const carvedStoneTex = tagSRGB(
    createWeatheredStoneTexture({
      base: '#c4b79f',
      mortar: 'rgba(86,76,62,0.5)',
      accent: '#b0a189',
      accentChance: 0.26,
      rows: 4,
      cols: 3,
      grime: 0.64,
      seed: 33,
    }),
  );
  if (carvedStoneTex) {
    carvedStoneTex.wrapS = THREE.RepeatWrapping;
    carvedStoneTex.wrapT = THREE.RepeatWrapping;
    carvedStoneTex.repeat.set(2, 2);
  }
  // 箱梁底板（仰视面）：暖灰风化混凝土 #b8b6ae，无水位线（悬空构件）
  const girderSoffitTex = tagSRGB(
    createWeatheredConcreteTexture({
      base: '#b8b6ae',
      forms: 2,
      streaks: 16,
      waterline: 0,
      moss: '#46523f',
      seed: 71,
    }),
  );
  if (girderSoffitTex) {
    girderSoffitTex.wrapS = THREE.RepeatWrapping;
    girderSoffitTex.wrapT = THREE.RepeatWrapping;
    girderSoffitTex.repeat.set(1, 1);
  }
  // 箱梁腹板 / 檐口侧壁：暖灰风化混凝土，带横向模板拼缝与竖向雨痕
  const girderFasciaTex = tagSRGB(
    createWeatheredConcreteTexture({
      base: '#b8b6ae',
      forms: 1,
      streaks: 26,
      waterline: 0,
      moss: '#46523f',
      seed: 59,
    }),
  );
  if (girderFasciaTex) {
    girderFasciaTex.wrapS = THREE.RepeatWrapping;
    girderFasciaTex.wrapT = THREE.RepeatWrapping;
    girderFasciaTex.repeat.set(1, 1);
  }
  // 盖梁：暖灰风化混凝土 + 底部潮湿暗带
  const pierCapTex = tagSRGB(
    createWeatheredConcreteTexture({
      base: '#b4b1a8',
      forms: 1,
      streaks: 28,
      waterline: 0.34,
      moss: '#46523f',
      seed: 83,
    }),
  );
  if (pierCapTex) {
    pierCapTex.wrapS = THREE.RepeatWrapping;
    pierCapTex.wrapT = THREE.RepeatWrapping;
    pierCapTex.repeat.set(2, 1);
  }
  // 墩柱：风化混凝土，水位线湿痕 / 苔藓带对应西支河水面（-1.80 m，约柱高 58%）
  const columnTex = tagSRGB(
    createWeatheredConcreteTexture({
      base: '#b0ada4',
      forms: 3,
      streaks: 22,
      waterline: 0.58,
      moss: '#46523f',
      seed: 97,
    }),
  );
  if (columnTex) {
    columnTex.wrapS = THREE.RepeatWrapping;
    columnTex.wrapT = THREE.RepeatWrapping;
    columnTex.repeat.set(1, 1);
  }
  // 桥台 / 水下承台：浸水暗色调风化混凝土
  const abutmentTex = tagSRGB(
    createWeatheredConcreteTexture({
      base: '#a19e95',
      forms: 2,
      streaks: 24,
      waterline: 0.42,
      moss: '#3f4b3a',
      seed: 103,
    }),
  );
  if (abutmentTex) {
    abutmentTex.wrapS = THREE.RepeatWrapping;
    abutmentTex.wrapT = THREE.RepeatWrapping;
    abutmentTex.repeat.set(2, 1);
  }
  const dockPlankTex = createDockPlankTexture();
  const reliefTextures = createLotusCloudReliefTextures();

  // 人行道：暖米色铺装；路缘石：街景中清晰的浅灰白花岗岩条石（车行道 ↔ 人行道分界）
  const sidewalk = palette.standard('bridge-sidewalk', { color: 0xf2e6d2, roughness: 0.9, map: sidewalkTex });
  const curb = palette.standard('bridge-curb', { color: 0xd9d3c4, roughness: 0.86 });
  // 箱梁腹板 / 侧壁：压暖的 #b8b6ae 风化混凝土，避免日光下泛惨白
  const girderFascia = palette.standard('bridge-girder-fascia', {
    color: 0xe9e0cf,
    roughness: 0.94,
    map: girderFasciaTex,
  });
  const girderSoffit = palette.standard('bridge-girder-soffit', {
    color: 0xe8decb,
    roughness: 0.97,
    map: girderSoffitTex,
  });
  // 盖梁：压暗为风化的中灰混凝土（原浅色在逆光/黄昏画面里读成“浅色楔块”）
  const pierCapConcrete = palette.standard('bridge-pier-cap', {
    color: 0xb9b6ac,
    roughness: 0.95,
    map: pierCapTex,
  });
  const pierCapTrim = palette.standard('bridge-pier-cap-trim', {
    color: 0x908d84,
    roughness: 0.96,
    map: pierCapTex,
  });
  const columnConcrete = palette.standard('bridge-column', {
    color: 0xe8e4da,
    roughness: 0.95,
    map: columnTex,
  });
  const submergedConcrete = palette.standard('bridge-submerged-concrete', {
    color: 0x9b988f,
    roughness: 0.97,
    map: abutmentTex,
  });
  const concreteLight = palette.standard('bridge-concrete-light', {
    color: 0xe8dfce,
    roughness: 0.9,
    map: girderFasciaTex,
  });
  const dripGroove = palette.standard('bridge-drip-groove', { color: 0x56534c, roughness: 0.97 });
  // 暖色桥面轮廓 LED 灯带：午后 0 → 黄金 0.62 → 黄昏 2.05
  // （黄昏线性亮度 ≈1.1，略高于 bloom 阈值 0.90 形成柔和暖晕；午后完全熄灭、零泛光泄漏）
  const deckLedWarm = registerDuskMaterial(
    palette.standard('bridge-deck-led-warm', {
      color: 0x8a6f46,
      roughness: 0.42,
      metalness: 0.15,
      emissive: 0xffb25a,
      emissiveIntensity: 0,
    }),
    DUSK_LED,
  );
  // 桥台 / 翼墙 / 拱肩 / 拱腹：青灰色风化花岗岩条石 + 柔和暖色水面反光补光
  // （emissive 量级很小，仅把拱腹背光面的暗部抬到可读石材层次，受光面几乎无变化）
  const abutmentAshlar = palette.standard('bridge-abutment-ashlar', {
    color: 0xf5ead8,
    roughness: 0.93,
    map: ashlarTex,
    emissive: 0x553f26,
    emissiveIntensity: 0.4,
  });
  const wingCapStone = palette.standard('bridge-wing-cap-stone', {
    color: 0xd0c8b6,
    roughness: 0.9,
    map: ashlarTex,
  });
  // 桥下两岸石砌驳岸裙坡：青灰花岗岩条石（上段干砌 + 下段水线苔湿）
  const bankSkirtAshlar = palette.standard('bridge-bank-skirt-ashlar', {
    color: 0xe9dec6,
    roughness: 0.93,
    map: ashlarTex,
    side: THREE.DoubleSide,
  });
  const bankSkirtWet = palette.standard('bridge-bank-skirt-wet', {
    color: 0x82836f,
    roughness: 0.86,
    map: ashlarTex,
    side: THREE.DoubleSide,
  });
  const quayCoping = palette.standard('bridge-quay-coping', {
    color: 0xd4cbb7,
    roughness: 0.9,
    map: ashlarTex,
  });
  const stoneWhite = palette.standard('bridge-stone-white', { color: 0xf4eee2, roughness: 0.88, map: carvedStoneTex });
  const stoneBeige = palette.standard('bridge-stone-beige', { color: 0xe6d8bd, roughness: 0.88, map: carvedStoneTex });
  const stoneMid = palette.standard('bridge-stone-mid', { color: 0x7f7a71, roughness: 0.85 });
  // 栏板通长石压顶：深暖灰花岗岩（高对比剪影线，170 m 鸟瞰仍清晰可辨；
  // 无贴图哑光材质并入既有 plain 顶点色合批桶，零新增 draw call）
  const balustradeCopingStone = palette.standard('bridge-balustrade-coping', {
    color: 0x625d54,
    roughness: 0.86,
    metalness: 0.0,
  });
  const ironDark = palette.standard('bridge-iron-dark', { color: 0x2f3438, roughness: 0.58, metalness: 0.5 });
  const lampMetal = palette.standard('bridge-lamp-metal', { color: 0x5d6469, roughness: 0.5, metalness: 0.55 });
  const lampGlow = registerDuskMaterial(
    palette.standard('bridge-lamp-glow', {
      color: 0xfff1d4,
      roughness: 0.35,
      emissive: 0xffd28a,
      emissiveIntensity: 0,
    }),
    DUSK_LAMP,
  );
  const plaquePlate = registerDuskMaterial(
    palette.standard('bridge-plaque-plate', {
      color: 0xf2f2f2,
      roughness: 0.58,
      metalness: 0.18,
      map: plaqueGraniteTex,
      emissive: 0x3a2d18,
      emissiveIntensity: 0,
    }),
    DUSK_PLATE,
  );
  // 桥头石柱青铜浮雕凹板：回纹边框 + 莲瓣圆环 + 如意云纹（避免大块空白铜板）
  const bronzePanelTex = tagSRGB(
    createCanvasTexture(256, 512, (ctx) => {
      const g = ctx.createLinearGradient(0, 0, 0, 512);
      g.addColorStop(0, '#6d5527');
      g.addColorStop(0.5, '#5a441e');
      g.addColorStop(1, '#4a3817');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 256, 512);
      ctx.strokeStyle = 'rgba(214,180,104,0.55)';
      ctx.lineWidth = 6;
      ctx.strokeRect(14, 14, 228, 484);
      ctx.strokeStyle = 'rgba(40,28,10,0.6)';
      ctx.lineWidth = 3;
      ctx.strokeRect(24, 24, 208, 464);
      ctx.save();
      ctx.translate(128, 250);
      ctx.strokeStyle = 'rgba(226,193,116,0.72)';
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.arc(0, 0, 60, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, 40, 0, Math.PI * 2);
      ctx.stroke();
      for (let k = 0; k < 12; k += 1) {
        const a = (k / 12) * Math.PI * 2;
        ctx.beginPath();
        ctx.ellipse(Math.cos(a) * 50, Math.sin(a) * 50, 9, 22, a + Math.PI / 2, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(0, 0, 14, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(226,193,116,0.5)';
      ctx.fill();
      ctx.restore();
      ctx.strokeStyle = 'rgba(214,180,104,0.5)';
      ctx.lineWidth = 4;
      for (const cy of [80, 420]) {
        ctx.beginPath();
        ctx.moveTo(52, cy);
        ctx.bezierCurveTo(84, cy - 26, 108, cy + 18, 128, cy);
        ctx.bezierCurveTo(148, cy + 18, 172, cy - 26, 204, cy);
        ctx.stroke();
      }
    }),
  );
  const bronze = palette.standard('bridge-bronze', {
    color: 0xffffff,
    roughness: 0.5,
    metalness: 0.55,
    map: bronzePanelTex,
  });
  const gold = palette.standard('bridge-gold', { color: PALETTE.gold, roughness: 0.45, metalness: 0.5 });
  const waterlineMoss = palette.standard('bridge-waterline-moss', { color: 0x44503c, roughness: 0.97 });
  const wetConcrete = palette.standard('bridge-wet-concrete', { color: 0x8a867c, roughness: 0.82 });
  const boatBlue = palette.standard('bridge-boat-blue', { color: 0x3578a3, roughness: 0.52, metalness: 0.08 });
  const boatWood = palette.standard('bridge-boat-wood', { color: 0x8a7253, roughness: 0.88 });
  // 木船 / 码头顶棚：深色舷缘压条（做旧深木）+ 天然竹 / 帆布遮阳棚双色，
  // 均为无贴图高粗糙哑光（与 boatWood 同量化桶，零新增 batch 桶 / draw call）。
  const boatGunwale = palette.standard('bridge-boat-gunwale', { color: 0x362c22, roughness: 0.86, metalness: 0.0 });
  const boatCanvas = palette.standard('bridge-boat-canvas', { color: 0xc4ab7c, roughness: 0.92, metalness: 0.0 });
  const boatCanvasShade = palette.standard('bridge-boat-canvas-shade', { color: 0xa38b62, roughness: 0.93, metalness: 0.0 });
  const dockPlank = palette.standard('bridge-dock-plank', { color: 0xffffff, roughness: 0.9, map: dockPlankTex });
  const dockPost = palette.standard('bridge-dock-post', { color: 0x3d4b52, roughness: 0.55, metalness: 0.45 });
  const canopyMembrane = palette.standard('bridge-dock-canopy', { color: 0xe6dcc4, roughness: 0.68 });
  const kioskGlow = registerDuskMaterial(
    palette.standard('bridge-kiosk-glow', {
      color: 0xffe9bd,
      roughness: 0.4,
      emissive: 0xffc878,
      emissiveIntensity: 0,
    }),
    DUSK_KIOSK,
  );
  const safetyOrange = palette.standard('bridge-safety-orange', { color: 0xd9662e, roughness: 0.6 });
  const boatGlass = palette.standard('bridge-boat-glass', { color: 0x4d6c7e, roughness: 0.22, metalness: 0.35 });

  /* ---------------- 沿道路中心线放样桥面分段 ---------------- */
  const sSpan0 = sAtZ(-HALF_LEN);
  const sSpan1 = sAtZ(HALF_LEN);
  const deckFrames = buildSpanFrames(sSpan0, sSpan1, DECK_SEGMENT_STEP_M);
  const railFrames = buildSpanFrames(sSpan0, sSpan1, RAIL_SEGMENT_STEP_M);

  /* ---------------- 桥面结构板 / 箱梁 / 人行道 / 路缘石 ---------------- */
  const deckConcrete: InstancedBoxItem[] = [];
  const deckConcreteDark: InstancedBoxItem[] = [];
  const deckConcreteLight: InstancedBoxItem[] = [];
  const deckSidewalk: InstancedBoxItem[] = [];
  const deckCurb: InstancedBoxItem[] = [];
  const deckGrooves: InstancedBoxItem[] = [];
  const deckLedItems: InstancedBoxItem[] = [];
  const deckSoffitJoints: InstancedBoxItem[] = [];

  for (let i = 0; i < deckFrames.length - 1; i++) {
    const a = deckFrames[i]!;
    const b = deckFrames[i + 1]!;
    // 结构混凝土板：顶面位于路面以下 0.06 m，沥青由 rd_0003 道路着色器提供；
    // 宽度 24.84 m 使其侧缘退入腹板内（12.42 < 腹板外面 12.50），杜绝共面闪烁
    addSegmentBox(deckConcrete, a, b, 0, -DECK_RECESS - 0.12, 24.84, 0.24, 0.04);
    // 箱梁底板（暖灰风化混凝土底板，压暗原刺眼亮白底面）；
    // 宽 24.2 m 贴合腹板内缘（12.08），消除底板与腹板之间的镂空缝
    addSegmentBox(deckConcreteDark, a, b, 0, -GIRDER_DEPTH - 0.09, 24.2, 0.18, 0.02);
    for (const side of [-1, 1] as const) {
      // 石材人行道板（顶面 +0.20 m，覆盖道路砖砌人行道 +0.15 m，避免共面闪烁）
      addSegmentBox(deckSidewalk, a, b, side * 10.05, SIDEWALK_TOP - 0.2, 4.86, 0.4, 0.04);
      // 车行道内路缘石：街景中清晰的浅灰白花岗岩高缘石（顶 +0.26 m，露出人行道 6 cm，
      // 宽 0.38 m；内缘与 7.5 m 车行道边线齐平，构成车行道 ↔ 人行道石质分界线）
      addSegmentBox(deckCurb, a, b, side * (ROAD_HALF_W + 0.19), 0.01, 0.38, 0.5, 0.04);
      // 外侧压顶石（顶 +0.28 m，宽 0.36 m；外挑腹板面 6 cm 形成压顶阴影线）
      addSegmentBox(deckCurb, a, b, side * (SIDEWALK_OUTER - 0.12), 0.08, 0.36, 0.4, 0.04);
      // 箱梁外侧墙（暖灰风化混凝土腹板；顶面 +0.14 退入人行道板内，避免顶面共面闪烁）
      addSegmentBox(deckConcrete, a, b, side * (SIDEWALK_OUTER - 0.21), -0.43, 0.42, 1.14, 0.02);
      // 箱梁侧壁装饰条带（压暗为暖灰混凝土肋，不再刺眼）
      addSegmentBox(deckConcreteLight, a, b, side * (SIDEWALK_OUTER + 0.03), -0.42, 0.06, 0.52, 0.02);
      // 檐口腹板滴水凹槽（装饰肋下缘两道纵向暗缝，形成阴影分界）
      addSegmentBox(deckGrooves, a, b, side * (SIDEWALK_OUTER + 0.004), -0.72, 0.045, 0.05, 0.02);
      addSegmentBox(deckGrooves, a, b, side * (SIDEWALK_OUTER + 0.004), -0.88, 0.045, 0.06, 0.02);
      // 箱梁底面纵向滴水槽（底板内缩边缘 + 腹板下纵肋）
      addSegmentBox(deckGrooves, a, b, side * 11.4, -GIRDER_DEPTH - 0.18, 0.08, 0.04, 0.02);
      addSegmentBox(deckGrooves, a, b, side * 5.6, -GIRDER_DEPTH - 0.18, 0.06, 0.035, 0.02);
      // 暖色桥面边缘轮廓 LED 灯带（装饰肋外缘上缘灯槽 + 腹板底缘灯线，均凸出表面 ≥2 cm 可见）
      addSegmentBox(deckLedItems, a, b, side * (SIDEWALK_OUTER + 0.065), -0.285, 0.03, 0.05, 0.02);
      addSegmentBox(deckLedItems, a, b, side * (SIDEWALK_OUTER + 0.016), -0.955, 0.03, 0.04, 0.02);
    }
    // 腹板竖向滴水缝（每 2 段一道，位于装饰肋下方）+ 箱梁底面横向滴水缝
    if (i % 2 === 0) {
      const heading = headingOf(a);
      for (const side of [-1, 1] as const) {
        const [gx, , gz] = offsetPoint(a, side * (SIDEWALK_OUTER + 0.002), 0);
        deckGrooves.push({ w: 0.045, h: 0.26, d: 0.06, x: gx, y: a.y - 0.81, z: gz, ry: heading });
      }
      deckSoffitJoints.push({
        w: 24.0,
        h: 0.04,
        d: 0.07,
        x: a.x,
        y: a.y - GIRDER_DEPTH - 0.18,
        z: a.z,
        ry: heading,
      });
    }
  }
  addInstancedBoxes(bridge, girderFascia, deckConcrete);
  addInstancedBoxes(bridge, girderSoffit, deckConcreteDark);
  addInstancedBoxes(bridge, concreteLight, deckConcreteLight);
  addInstancedBoxes(bridge, sidewalk, deckSidewalk);
  addInstancedBoxes(bridge, curb, deckCurb);
  addInstancedBoxes(bridge, dripGroove, deckGrooves);
  addInstancedBoxes(bridge, deckLedWarm, deckLedItems);
  addInstancedBoxes(bridge, dripGroove, deckSoffitJoints);
  // 桥面伸缩缝：两端与引坡沥青衔接处的钢缝（暗色橡胶填缝 + 两侧磨光钢护边，
  // 高出路面 ≤ 8 mm，仅轻断标线而不形成粗黑横杠）
  const jointSteel = palette.standard('bridge-joint-steel', {
    color: 0xaeb4b8,
    roughness: 0.42,
    metalness: 0.6,
  });
  for (const endFrame of [deckFrames[0]!, deckFrames[deckFrames.length - 1]!]) {
    const heading = headingOf(endFrame);
    addBox(bridge, ironDark, 14.9, 0.02, 0.11, endFrame.x, endFrame.y - 0.015, endFrame.z, heading);
    for (const along of [-0.085, 0.085]) {
      addBox(
        bridge,
        jointSteel,
        14.9,
        0.018,
        0.065,
        endFrame.x + endFrame.tx * along,
        endFrame.y - 0.010,
        endFrame.z + endFrame.tz * along,
        heading,
      );
    }
  }

  /* ---------------- 石材望柱栏板（外侧 ±12.06 m） ---------------- */
  const balustradePosts: InstancedBoxItem[] = [];
  const balustradeCaps: InstancedBoxItem[] = [];
  const balustradeLotusInner: InstancedBoxItem[] = [];
  const balustradePanels: InstancedBoxItem[] = [];
  const balustradeRails: InstancedBoxItem[] = [];
  const balustradeCoping: InstancedBoxItem[] = [];
  const reliefFrameItems: InstancedBoxItem[] = [];
  const finialBallGeometry = new THREE.SphereGeometry(0.17, 8, 6);
  const finialBudGeometry = new THREE.SphereGeometry(0.132, 8, 6);

  /** 仰莲瓣放射朝向：绕切向轴外倾 tilt，返回 XYZ 欧拉角（供 InstancedBoxItem 使用）。 */
  const lotusPetalEuler = (angle: number, tilt: number): { rx: number; ry: number; rz: number } => {
    const sa = Math.sin(angle);
    const ca = Math.cos(angle);
    const ct = Math.cos(tilt);
    const st = Math.sin(tilt);
    _axisX.set(ca, 0, -sa); // 花瓣切向（宽）
    _axisY.set(sa * st, ct, ca * st); // 花瓣长轴（向上并外倾）
    _axisZ.set(sa * ct, -st, ca * ct); // 花瓣厚度方向（径向）
    _basisMatrix.makeBasis(_axisX, _axisY, _axisZ);
    _euler.setFromRotationMatrix(_basisMatrix, 'XYZ');
    return { rx: _euler.x, ry: _euler.y, rz: _euler.z };
  };

  for (const side of [-1, 1] as const) {
    const o = side * BALUSTRADE_OFFSET;
    for (let i = 0; i < railFrames.length; i++) {
      const f = railFrames[i]!;
      const [px, , pz] = offsetPoint(f, o, 0);
      // 望柱：柱脚位于桥面标高（与 rd_0003 路面高程一致）
      balustradePosts.push({ w: 0.26, h: 1.27, d: 0.26, x: px, y: f.y + 0.635, z: pz });
      // 多级石雕莲座望柱头：柱帽 → 仰莲盘 → 外圈 8 瓣仰莲 → 内圈 8 瓣小莲瓣 → 莲蓬/宝珠
      balustradeCaps.push({ w: 0.36, h: 0.13, d: 0.36, x: px, y: f.y + 1.335, z: pz });
      balustradeCaps.push({ w: 0.43, h: 0.055, d: 0.43, x: px, y: f.y + 1.425, z: pz });
      for (let k = 0; k < 8; k += 1) {
        const angle = (k / 8) * Math.PI * 2;
        const outer = lotusPetalEuler(angle, 0.42);
        balustradeCaps.push({
          w: 0.112,
          h: 0.25,
          d: 0.058,
          x: px + Math.sin(angle) * 0.152,
          y: f.y + 1.575,
          z: pz + Math.cos(angle) * 0.152,
          rx: outer.rx,
          ry: outer.ry,
          rz: outer.rz,
        });
        const innerAngle = angle + Math.PI / 8;
        const inner = lotusPetalEuler(innerAngle, 0.24);
        balustradeLotusInner.push({
          w: 0.086,
          h: 0.18,
          d: 0.048,
          x: px + Math.sin(innerAngle) * 0.088,
          y: f.y + 1.6,
          z: pz + Math.cos(innerAngle) * 0.088,
          rx: inner.rx,
          ry: inner.ry,
          rz: inner.rz,
        });
      }
      if (i % 2 === 0) {
        const ball = new THREE.Mesh(finialBallGeometry, stoneBeige);
        ball.position.set(px, f.y + 1.52, pz);
        ball.castShadow = true;
        bridge.add(ball);
      } else {
        // 奇数望柱：略小的莲蓬顶珠，与仰莲瓣构成第二级收头（同样多级剪影）
        const bud = new THREE.Mesh(finialBudGeometry, stoneBeige);
        bud.position.set(px, f.y + 1.585, pz);
        bud.castShadow = true;
        bridge.add(bud);
      }
      if (i < railFrames.length - 1) {
        const g = railFrames[i + 1]!;
        // 栏板
        addSegmentBox(balustradePanels, f, g, o, 0.65, 0.14, 0.72, -0.3);
        // 压顶扶手
        addSegmentBox(balustradeRails, f, g, o, 1.06, 0.25, 0.13, 0.04);
        // 栏板下缘地栿
        addSegmentBox(balustradeRails, f, g, o, 0.255, 0.24, 0.11, 0.04);
        // 通长深暖灰石压顶（栏板上缘连续剪影线：170 m 鸟瞰下清晰勾出桥体边线）
        addSegmentBox(balustradeCoping, f, g, o, 1.135, 0.46, 0.11, 0.03);
      }
    }
  }
  addInstancedBoxes(bridge, stoneWhite, balustradePosts);
  addInstancedBoxes(bridge, stoneBeige, balustradeCaps);
  addInstancedBoxes(bridge, stoneWhite, balustradeLotusInner);
  addInstancedBoxes(bridge, stoneWhite, balustradePanels);
  addInstancedBoxes(bridge, stoneBeige, balustradeRails);
  addInstancedBoxes(bridge, balustradeCopingStone, balustradeCoping);

  // 栏板浮雕（鲁西南 / 鱼台传统四题材石雕：荷花 → 鱼台鲤鱼 → 水波纹 → 祥云）：
  // 2×2 图集单材质，逐段循环换题材并把平面 UV 映射进对应图集格（仍合并为同一网格，
  // 零新增材质桶 / draw call）。粗糙无金属的高粗糙度砂岩参数，避免浅浮雕出现塑料高光；
  // 法线尺度 1.0 与平滑后的 Sobel 强度 2.2 匹配，边缘呈倒角状干净利落而非噪点。
  const reliefMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.9,
    metalness: 0.0,
    map: reliefTextures.map,
    normalMap: reliefTextures.normalMap,
  });
  if (reliefTextures.normalMap) reliefMaterial.normalScale.set(1.25, 1.25);
  if (!reliefTextures.map) reliefMaterial.color.setHex(0xc6bda9);
  reliefMaterial.userData.landmarkTextured = true;
  const reliefGeometries = new Map<string, THREE.PlaneGeometry>();
  const reliefGeometryFor = (width: number, height: number, motif: number): THREE.PlaneGeometry => {
    const key = `${width.toFixed(2)}x${height.toFixed(2)}@${motif}`;
    let geom = reliefGeometries.get(key);
    if (!geom) {
      geom = new THREE.PlaneGeometry(width, height);
      // CanvasTexture flipY=true：图集首行（荷花 / 鲤鱼）对应 v ∈ [0.5, 1]，次行（水波 / 祥云）对应 v ∈ [0, 0.5]
      const col = motif % 2;
      const vOff = motif < 2 ? 0.5 : 0;
      const uv = geom.getAttribute('uv') as THREE.BufferAttribute;
      for (let k = 0; k < uv.count; k += 1) {
        uv.setXY(k, (uv.getX(k) + col) * 0.5, (uv.getY(k) + vOff) * 0.5);
      }
      uv.needsUpdate = true;
      reliefGeometries.set(key, geom);
    }
    return geom;
  };
  for (const side of [-1, 1] as const) {
    const o = side * BALUSTRADE_OFFSET;
    let panelIndex = 0;
    for (let i = 0; i < railFrames.length - 1; i += 1) {
      const f = railFrames[i]!;
      const g = railFrames[i + 1]!;
      const segLen = Math.hypot(g.x - f.x, g.z - f.z);
      if (segLen < 0.5) continue;
      const nx = (f.nx + g.nx) * 0.5;
      const nz = (f.nz + g.nz) * 0.5;
      const reliefW = Math.max(0.8, segLen - 0.46);
      const reliefH = 0.58;
      // 沿桥跨循环 4 题材（荷花 / 鲤鱼 / 水波纹 / 祥云），两侧错开两格避免左右对称重复
      const motif = (panelIndex + (side < 0 ? 2 : 0)) % 4;
      panelIndex += 1;
      const geom = reliefGeometryFor(Number(reliefW.toFixed(2)), reliefH, motif);
      const midX = (f.x + f.nx * o + g.x + g.nx * o) * 0.5;
      const midY = (f.y + g.y) * 0.5 + 0.66;
      const midZ = (f.z + f.nz * o + g.z + g.nz * o) * 0.5;
      for (const face of [1, -1] as const) {
        const dirX = face * side * nx;
        const dirZ = face * side * nz;
        const dirLen = Math.hypot(dirX, dirZ) || 1;
        const fx = dirX / dirLen;
        const fz = dirZ / dirLen;
        const mesh = new THREE.Mesh(geom, reliefMaterial);
        mesh.position.set(midX + fx * 0.074, midY, midZ + fz * 0.074);
        mesh.rotation.y = Math.atan2(dirX, dirZ);
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        mesh.userData.preserveShadows = true;
        bridge.add(mesh);
        // 立体石雕框：上下压边 + 两侧立梃 + 四角透雕压角花块，凸出浮雕面 3.5–4.5 cm，
        // 在斜光下压出清晰凹框阴影（并入既有 stoneBeige 实例桶，零新增节点 / draw call）
        const frameCx = midX + fx * 0.085;
        const frameCz = midZ + fz * 0.085;
        const bx = fz; // 局部 X 沿栏板切向（垂直面法线）
        const bz = -fx;
        const ry = Math.atan2(fx, fz);
        const railLen = reliefW + 0.14;
        reliefFrameItems.push({ w: railLen, h: 0.06, d: 0.055, x: frameCx, y: midY + 0.315, z: frameCz, ry });
        reliefFrameItems.push({ w: railLen, h: 0.06, d: 0.055, x: frameCx, y: midY - 0.315, z: frameCz, ry });
        const stileOff = reliefW / 2 + 0.02;
        reliefFrameItems.push({
          w: 0.055,
          h: 0.69,
          d: 0.055,
          x: frameCx + bx * stileOff,
          y: midY,
          z: frameCz + bz * stileOff,
          ry,
        });
        reliefFrameItems.push({
          w: 0.055,
          h: 0.69,
          d: 0.055,
          x: frameCx - bx * stileOff,
          y: midY,
          z: frameCz - bz * stileOff,
          ry,
        });
        for (const sx of [-1, 1] as const) {
          for (const sy of [-1, 1] as const) {
            reliefFrameItems.push({
              w: 0.095,
              h: 0.085,
              d: 0.07,
              x: frameCx + bx * sx * stileOff,
              y: midY + sy * 0.315,
              z: frameCz + bz * sx * stileOff,
              ry,
            });
          }
        }
      }
    }
  }
  addInstancedBoxes(bridge, stoneBeige, reliefFrameItems);

  /* ---------------- 桥墩（双排圆墩柱 + 盖梁） ---------------- */
  const pierFrames = [-13, 4.8, 22].map((z) => sampleRoadAtZ(z));
  for (const frame of pierFrames) {
    const heading = headingOf(frame);
    const capTop = frame.y - GIRDER_DEPTH;
    const capBottom = capTop - 0.95;
    // 盖梁（暖灰风化混凝土）
    addBox(bridge, pierCapConcrete, 24.6, 0.95, 5.0, frame.x, capBottom, frame.z, heading);
    // 盖梁下缘阴影倒角（压暗的暖灰收边，替代原亮白薄板）
    addBox(bridge, pierCapTrim, 24.9, 0.16, 5.14, frame.x, capBottom - 0.12, frame.z, heading);
    // 盖梁顶缘压顶线（柔和阴影分界）
    addBox(bridge, pierCapTrim, 24.74, 0.1, 5.12, frame.x, capTop - 0.12, frame.z, heading);
    // 盖梁侧面滴水凹槽（纵向暗缝 + 端部竖向缝）
    for (const side of [-1, 1] as const) {
      const grooveX = frame.x + frame.nx * side * 12.33;
      const grooveZ = frame.z + frame.nz * side * 12.33;
      addBox(bridge, dripGroove, 0.045, 0.06, 5.06, grooveX, capBottom + 0.2, grooveZ, heading);
      addBox(bridge, dripGroove, 0.045, 0.07, 5.06, grooveX, capBottom + 0.72, grooveZ, heading);
      for (const along of [-1.9, 1.9]) {
        const jointX = frame.x + frame.nx * side * 12.33 + frame.tx * along;
        const jointZ = frame.z + frame.nz * side * 12.33 + frame.tz * along;
        addBox(bridge, dripGroove, 0.04, 0.42, 0.06, jointX, capBottom + 0.28, jointZ, heading);
      }
    }
    const columnBottom = RIVERBED_Y - 0.6; // 墩柱延伸至 -3.8 m，确保基座低于 -3.2 m 水位
    const columnHeight = capBottom - columnBottom;
    // 双排墩柱收拢至 ±0.95 m（柱缘 ±1.73 m < 石砌墩身半宽 1.75 m），使石拱券体系
    // 的石砌墩身完全包裹既有混凝土墩柱，斜角透过拱孔不会露出混凝土柱身。
    for (const along of [-0.95, 0.95]) {
      for (const cross of [-8.5, -3.9, 3.9, 8.5]) {
        const cx = frame.x + frame.nx * cross + frame.tx * along;
        const cz = frame.z + frame.nz * cross + frame.tz * along;
        if (columnHeight > 0.3) {
          addCylinder(bridge, columnConcrete, 0.72, 0.78, columnHeight, cx, columnBottom, cz, 14);
          // 水下承台（延伸至河床以下，基座底面 -4.15 m 低于 -3.2 m）
          addCylinder(bridge, submergedConcrete, 1.1, 1.28, 0.95, cx, RIVERBED_Y - 0.95, cz, 14);
          // 水位线湿混凝土暗带（紧贴水面附近）
          addCylinder(bridge, wetConcrete, 0.756, 0.786, 0.46, cx, -2.03, cz, 14);
          // 水位线苔藓环（subtle collar：紧贴柱身，低饱和湿苔）
          addCylinder(bridge, waterlineMoss, 0.772, 0.798, 0.2, cx, -1.9, cz, 14);
          // 墩柱顶帽
          addCylinder(bridge, concreteLight, 0.92, 0.92, 0.26, cx, capBottom - 0.26, cz, 14);
        }
      }
    }
    // 系梁（双排墩柱之间，没入水下）
    addBox(bridge, submergedConcrete, 21.0, 0.7, 0.9, frame.x, RIVERBED_Y - 0.55, frame.z, heading);
  }

  /* ---------------- 桥台、翼墙（桥头与两岸引坡衔接） ---------------- */
  for (const end of [
    { frame: deckFrames[0]!, outward: -1 },
    { frame: deckFrames[deckFrames.length - 1]!, outward: 1 },
  ]) {
    const { frame, outward } = end;
    const heading = headingOf(frame);
    // 桥台实体：顶面按 4.2 m 进深内最低路面标高落位（引坡沿纵坡下降，避免桥台顶在水下
    // 以上“穿出”路面形成横向白板）；基部延伸至河床以下，外包青灰花岗岩条石。
    const abutmentReach = 4.2;
    const outerRoadY = deckElevation(frame.z + outward * abutmentReach);
    const abutmentTop = Math.min(frame.y, outerRoadY) - DECK_RECESS - 0.04;
    const abutmentBottom = RIVERBED_Y - 0.5;
    const abutmentHeight = Math.max(0.5, abutmentTop - abutmentBottom);
    const abCx = frame.x + frame.tx * outward * 2.0;
    const abCz = frame.z + frame.tz * outward * 2.0;
    addBox(bridge, abutmentAshlar, 24.8, abutmentHeight, 4.0, abCx, abutmentBottom, abCz, heading);
    // 翼墙：按实景桥头（2021-07 孝贤大道北桥头）校准为三级跌落的八字石砌翼墙——
    // 自桥头人行道外缘向外逐级收低（顶面 ≈ 路缘 +0.36 / +0.22 / +0.05 m），暖灰条石墙身 +
    // 条石压顶，起端设方形石墩（抱角石）与路缘 / 望柱衔接。全部并入既有合批桶。
    const wallBottom = RIVERBED_Y - 0.2;
    for (const side of [-1, 1] as const) {
      const dirX = frame.tx * outward + frame.nx * side * 0.32;
      const dirZ = frame.tz * outward + frame.nz * side * 0.32;
      const dirLen = Math.hypot(dirX, dirZ) || 1;
      const ux = dirX / dirLen;
      const uz = dirZ / dirLen;
      const wallHeading = Math.atan2(ux, uz);
      const baseX = frame.x + frame.nx * side * 12.96 + frame.tx * outward * 0.6;
      const baseZ = frame.z + frame.nz * side * 12.96 + frame.tz * outward * 0.6;
      // 桥头角方形抱角石墩（约 0.95 m 高，压顶石收头）
      const cornerRoadY = deckElevation(baseZ);
      const newelTop = cornerRoadY + 0.58;
      addBox(bridge, abutmentAshlar, 0.98, Math.max(0.5, newelTop - wallBottom), 0.98, baseX, wallBottom, baseZ, wallHeading);
      addBox(bridge, wingCapStone, 1.14, 0.14, 1.14, baseX, newelTop, baseZ, wallHeading);
      for (let k = 0; k < 3; k += 1) {
        const segLen = 2.2;
        const dist = 0.5 + 1.1 + k * 2.2;
        const cx = baseX + ux * dist;
        const cz = baseZ + uz * dist;
        const roadY = deckElevation(cz);
        const wallTop = Math.max(0.34, roadY + 0.36 - k * 0.14);
        const wallHeight = Math.max(0.5, wallTop - wallBottom);
        addBox(bridge, abutmentAshlar, 0.82, wallHeight, segLen + 0.04, cx, wallBottom, cz, wallHeading);
        addBox(bridge, wingCapStone, 1.0, 0.14, segLen + 0.1, cx, wallTop, cz, wallHeading);
      }
    }
  }

  /* ---------------- 三孔石拱券（花岗岩拱圈 / 拱顶石 / 拱肩墙 / 石砌墩台） ---------------- */
  // 桥下原为平直箱梁 + 盖梁 + 圆墩，Shot 07 河面斜侧机位读不出“石拱桥”。在混凝土
  // 梁底 (y = 0.50) 以下至水面以下 (-2.10) 的三孔净跨内加建石砌拱券体系：
  //   · 三道花岗岩拱圈（独立拱石楔块沿圆弧精确放样 + 龙门石 / 拱顶石）——北孔 14.3 m、
  //     中孔 13.7 m 主拱与南侧 4.7 m 跨岸坡边拱；起拱线 y = -1.58（高于水面 0.20 m），
  //     外弧顶接梁底 0.50，拱脚落于石砌墩身 / 桥台；
  //   · 拱肩墙（青灰条石）填满拱背与梁底之间的三角区，正面退入拱圈 8 cm 形成影线；
  //   · 石砌墩身 / 桥台包裹既有混凝土盖梁与圆墩，起拱线设条石拱脚枕梁；
  //   · 拱腹筒拱曲面封闭三孔顶部，斜角视点不会看穿到梁底。
  // 仅复用既有材质（abutmentAshlar / quayCoping / stoneWhite / stoneBeige /
  // wingCapStone），零新增材质桶；网格 cast/receive 与同材质既有网格一致，合批后
  // 不新增 draw call。所有构件顶面 ≤ 0.50，不遮挡腹板下缘 LED 灯线 (0.525+)。
  {
    const ARCH_INNER_X = SIDEWALK_OUTER; // 12.50 — 与混凝土腹板外缘齐平
    const ARCH_RING_X = SIDEWALK_OUTER + 0.12; // 拱圈中心（外表面 12.74，外挑拱肩 8 cm）
    const ARCH_RING_D = 0.24;
    const ARCH_SPANDREL_X = SIDEWALK_OUTER + 0.16; // 12.66
    const ARCH_PIER_X = SIDEWALK_OUTER + 0.22; // 12.72
    const ARCH_TOP_Y = 0.5; // 与混凝土梁底缘齐平
    const ARCH_BOTTOM_Y = -2.1; // 沉入水面 (-1.78) 以下，杜绝悬空缝
    const ARCH_SPRING_Y = -1.58; // 起拱线，高于水面 0.20 m
    const ARCH_CROWN_Y = 0.04; // 拱腹顶
    const PIER_HALF_W = 1.75;
    const PIER_Z = [-13, 4.8, 22] as const;
    const NORTH_ABUT_Z = [-22.8, -14.75] as const;
    const SOUTH_ABUT_Z = [28.45, 32.8] as const;
    // 三孔净跨（墩台间 z 区间）：北孔 / 中孔为主拱，南孔为跨岸坡边拱
    const arches = [
      { zA: -11.25, zB: 3.05, ringT: 0.44, voussoirs: 17 },
      { zA: 6.55, zB: 20.25, ringT: 0.44, voussoirs: 17 },
      { zA: 23.75, zB: 28.45, ringT: 0.36, voussoirs: 11 },
    ] as const;

    /** 圆弧拱几何：拱腹圆通过两端起拱点与拱顶 (zM, ARCH_CROWN_Y)。 */
    const archCurve = (
      zA: number,
      zB: number,
    ): { zM: number; R: number; theta: number; yCtr: number } => {
      const zM = (zA + zB) / 2;
      const half = (zB - zA) / 2;
      const rise = ARCH_CROWN_Y - ARCH_SPRING_Y;
      const R = (half * half + rise * rise) / (2 * rise);
      const theta = Math.asin(Math.min(1, half / R));
      return { zM, R, theta, yCtr: ARCH_CROWN_Y - R };
    };

    const voussoirItems: InstancedBoxItem[] = [];
    const keystoneItems: InstancedBoxItem[] = [];
    const impostItems: InstancedBoxItem[] = [];

    // 石砌墩身（包裹既有盖梁 + 圆墩）+ 起拱条石枕梁（外挑拱圈面 14 cm）
    for (const pz of PIER_Z) {
      addBox(
        bridge,
        quayCoping,
        2 * ARCH_PIER_X,
        ARCH_TOP_Y - ARCH_BOTTOM_Y,
        2 * PIER_HALF_W,
        0,
        ARCH_BOTTOM_Y,
        pz,
      );
      impostItems.push({
        w: 2 * (SIDEWALK_OUTER + 0.38),
        h: 0.18,
        d: 2 * PIER_HALF_W + 0.36,
        x: 0,
        y: ARCH_SPRING_Y - 0.07,
        z: pz,
      });
    }
    // 南北桥台石砌台身（压入两岸驳岸裙坡，封住梁底与岸顶之间的缝隙）
    for (const [za, zb] of [NORTH_ABUT_Z, SOUTH_ABUT_Z] as const) {
      addBox(
        bridge,
        quayCoping,
        2 * ARCH_PIER_X,
        ARCH_TOP_Y - ARCH_BOTTOM_Y,
        zb - za,
        0,
        ARCH_BOTTOM_Y,
        (za + zb) / 2,
      );
    }
    // 南侧边拱桥台起拱线处的拱脚枕石（暖灰条石，衔接拱圈 / 桥台正面 / 驳岸压顶）
    impostItems.push({
      w: 2 * (SIDEWALK_OUTER + 0.36),
      h: 0.2,
      d: 0.56,
      x: 0,
      y: ARCH_SPRING_Y - 0.08,
      z: SOUTH_ABUT_Z[0] - 0.21,
    });
    addInstancedBoxes(bridge, wingCapStone, impostItems);

    // 拱石楔块 + 龙门石（拱顶石）
    for (const side of [-1, 1] as const) {
      for (const arch of arches) {
        const { zM, R, theta, yCtr } = archCurve(arch.zA, arch.zB);
        const ringT = arch.ringT;
        const nv = arch.voussoirs;
        const Rm = R + ringT / 2;
        const dAlpha = (2 * theta) / nv;
        const tang = Rm * dAlpha - 0.034;
        for (let i = 0; i < nv; i += 1) {
          const a = -theta + (i + 0.5) * dAlpha;
          voussoirItems.push({
            w: ARCH_RING_D,
            h: ringT,
            d: tang,
            x: side * ARCH_RING_X,
            y: yCtr + Rm * Math.cos(a),
            z: zM + Rm * Math.sin(a),
            rx: a,
          });
        }
        // 龙门石（拱顶石）比两侧拱石更高更厚、外挑拱圈面 8 cm，并带浮雕凸台
        keystoneItems.push({
          w: 0.32,
          h: 0.52,
          d: 1.02,
          x: side * (SIDEWALK_OUTER + 0.16),
          y: 0.24,
          z: zM,
        });
        keystoneItems.push({
          w: 0.06,
          h: 0.28,
          d: 0.32,
          x: side * (SIDEWALK_OUTER + 0.35),
          y: 0.24,
          z: zM,
        });
        // 暖石拱券圆环浮雕（全部并入既有 stoneBeige 实例桶，零新增材质 / 网格节点）：
        // 内、外两道券边珠带 + 隔块凸起的拱石面板，在拱圈正面压出清晰的暖砂岩浮雕层次。
        const beadInR = R + 0.075;
        const beadOutR = R + ringT - 0.075;
        const panelH = Math.max(0.12, ringT - 0.24);
        for (let i = 0; i < nv; i += 1) {
          const a = -theta + (i + 0.5) * dAlpha;
          keystoneItems.push({
            w: 0.105,
            h: 0.09,
            d: beadInR * dAlpha - 0.018,
            x: side * (SIDEWALK_OUTER + 0.245),
            y: yCtr + beadInR * Math.cos(a),
            z: zM + beadInR * Math.sin(a),
            rx: a,
          });
          keystoneItems.push({
            w: 0.105,
            h: 0.09,
            d: beadOutR * dAlpha - 0.018,
            x: side * (SIDEWALK_OUTER + 0.245),
            y: yCtr + beadOutR * Math.cos(a),
            z: zM + beadOutR * Math.sin(a),
            rx: a,
          });
          if (i % 2 === 0) {
            keystoneItems.push({
              w: 0.075,
              h: panelH,
              d: tang - 0.1,
              x: side * (SIDEWALK_OUTER + 0.275),
              y: yCtr + Rm * Math.cos(a),
              z: zM + Rm * Math.sin(a),
              rx: a,
            });
          }
        }
      }
    }
    addInstancedBoxes(bridge, stoneWhite, voussoirItems);
    addInstancedBoxes(bridge, stoneBeige, keystoneItems);

    // 拱肩墙（正面 + 顶面压顶台）与拱腹筒拱曲面（程序化 BufferGeometry，UV 与驳岸
    // 条石同尺度 1.6 m/格，贴图连续；材质复用 abutmentAshlar，合批并入既有网格）
    type V3 = [number, number, number];
    const spandrelPos: number[] = [];
    const spandrelNor: number[] = [];
    const spandrelUv: number[] = [];
    const spandrelIdx: number[] = [];
    const pushSpandrelQuad = (
      a: V3,
      b: V3,
      c: V3,
      d: V3,
      n: V3,
      ua: [number, number],
      ub: [number, number],
      uc: [number, number],
      ud: [number, number],
    ): void => {
      const base = spandrelPos.length / 3;
      spandrelPos.push(...a, ...b, ...c, ...d);
      for (let k = 0; k < 4; k += 1) spandrelNor.push(...n);
      spandrelUv.push(...ua, ...ub, ...uc, ...ud);
      spandrelIdx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };

    const barrelPos: number[] = [];
    const barrelNor: number[] = [];
    const barrelUv: number[] = [];
    const barrelIdx: number[] = [];
    const SPANDREL_STEPS = 20;

    for (const side of [-1, 1] as const) {
      const xf = side * ARCH_SPANDREL_X;
      const xi = side * ARCH_INNER_X;
      for (const arch of arches) {
        const { zM, R, theta, yCtr } = archCurve(arch.zA, arch.zB);
        // 拱肩墙：下端嵌入拱圈背后 6 cm，上端接梁底 0.50
        const Re = R + arch.ringT - 0.06;
        const pts: Array<{ z: number; y: number }> = [];
        for (let i = 0; i <= SPANDREL_STEPS; i += 1) {
          const a = -theta + (2 * theta * i) / SPANDREL_STEPS;
          pts.push({ z: zM + Re * Math.sin(a), y: yCtr + Re * Math.cos(a) });
        }
        for (let i = 0; i < SPANDREL_STEPS; i += 1) {
          const p = pts[i]!;
          const q = pts[i + 1]!;
          if (side > 0) {
            pushSpandrelQuad(
              [xf, p.y, p.z],
              [xf, ARCH_TOP_Y, p.z],
              [xf, ARCH_TOP_Y, q.z],
              [xf, q.y, q.z],
              [1, 0, 0],
              [p.z / 6.4, p.y / 3.2],
              [p.z / 6.4, ARCH_TOP_Y / 3.2],
              [q.z / 6.4, ARCH_TOP_Y / 3.2],
              [q.z / 6.4, q.y / 3.2],
            );
            pushSpandrelQuad(
              [xi, ARCH_TOP_Y, p.z],
              [xi, ARCH_TOP_Y, q.z],
              [xf, ARCH_TOP_Y, q.z],
              [xf, ARCH_TOP_Y, p.z],
              [0, 1, 0],
              [p.z / 6.4, 0],
              [q.z / 6.4, 0],
              [q.z / 6.4, 0.05],
              [p.z / 6.4, 0.05],
            );
          } else {
            pushSpandrelQuad(
              [xf, p.y, p.z],
              [xf, q.y, q.z],
              [xf, ARCH_TOP_Y, q.z],
              [xf, ARCH_TOP_Y, p.z],
              [-1, 0, 0],
              [p.z / 6.4, p.y / 3.2],
              [q.z / 6.4, q.y / 3.2],
              [q.z / 6.4, ARCH_TOP_Y / 3.2],
              [p.z / 6.4, ARCH_TOP_Y / 3.2],
            );
            pushSpandrelQuad(
              [xi, ARCH_TOP_Y, p.z],
              [xf, ARCH_TOP_Y, p.z],
              [xf, ARCH_TOP_Y, q.z],
              [xi, ARCH_TOP_Y, q.z],
              [0, 1, 0],
              [p.z / 6.4, 0],
              [p.z / 6.4, 0.05],
              [q.z / 6.4, 0.05],
              [q.z / 6.4, 0],
            );
          }
        }
      }
    }

    // 拱腹筒拱：沿拱腹圆弧贯通桥宽 (±12.50)，法线指向孔内（向下）
    const BARREL_STEPS = 18;
    for (const arch of arches) {
      const { zM, R, theta, yCtr } = archCurve(arch.zA, arch.zB);
      const base = barrelPos.length / 3;
      for (let i = 0; i <= BARREL_STEPS; i += 1) {
        const a = -theta + (2 * theta * i) / BARREL_STEPS;
        const y = yCtr + R * Math.cos(a);
        const z = zM + R * Math.sin(a);
        const ny = -Math.cos(a);
        const nz = -Math.sin(a);
        const arc = i * ((2 * theta * R) / BARREL_STEPS);
        for (const x of [-ARCH_INNER_X, ARCH_INNER_X]) {
          barrelPos.push(x, y, z);
          barrelNor.push(0, ny, nz);
          barrelUv.push(arc / 6.4, (x + ARCH_INNER_X) / 3.2);
        }
      }
      for (let i = 0; i < BARREL_STEPS; i += 1) {
        const a = base + i * 2;
        barrelIdx.push(a, a + 1, a + 3, a, a + 3, a + 2);
      }
    }

    // 桥台 / 桥墩细条石贴面（并入同一拱肩网格，材质与 1.6 m/格 UV 尺度同拱肩墙）：
    // 原桥台 / 墩身盒体 UV 为整面 4×2 重复（石块尺度放大约 4 倍），在南侧边拱、
    // 桥墩侧壁与驳岸裙坡交汇处形成突兀的粗石拼缝；统一贴面后桥台、墩身、拱券、
    // 拱肩与驳岸压顶石缝尺度连续，接缝干净收口，且全部外挑盒体表面 1.5–2 cm 无共面。
    {
      const pushFacingQuad = (
        p0: V3,
        p1: V3,
        p2: V3,
        p3: V3,
        n: V3,
        u0: [number, number],
        u1: [number, number],
        u2: [number, number],
        u3: [number, number],
      ): void => {
        // 依目标法线自动校正绕序，确保 FrontSide 下无反面 / 坏绕序
        const ax = p1[0] - p0[0];
        const ay = p1[1] - p0[1];
        const az = p1[2] - p0[2];
        const bx = p2[0] - p0[0];
        const by = p2[1] - p0[1];
        const bz = p2[2] - p0[2];
        const cx = ay * bz - az * by;
        const cy = az * bx - ax * bz;
        const cz = ax * by - ay * bx;
        if (cx * n[0] + cy * n[1] + cz * n[2] < 0) {
          pushSpandrelQuad(p0, p3, p2, p1, n, u0, u3, u2, u1);
        } else {
          pushSpandrelQuad(p0, p1, p2, p3, n, u0, u1, u2, u3);
        }
      };
      // 朝 ±Z 的立面（沿桥宽 x），UV 与拱肩墙同尺度 1.6 m/格
      const zFace = (z: number, nzSign: 1 | -1): void => {
        const x0 = -ARCH_PIER_X;
        const x1 = ARCH_PIER_X;
        const yB = ARCH_BOTTOM_Y;
        const yT = ARCH_TOP_Y;
        pushFacingQuad(
          [x0, yB, z],
          [x1, yB, z],
          [x1, yT, z],
          [x0, yT, z],
          [0, 0, nzSign],
          [x0 / 6.4, yB / 3.2],
          [x1 / 6.4, yB / 3.2],
          [x1 / 6.4, yT / 3.2],
          [x0 / 6.4, yT / 3.2],
        );
      };
      // 朝 ±X 的侧立面（沿 z 区间 za..zb）
      const xFace = (x: number, nxSign: 1 | -1, za: number, zb: number): void => {
        const yB = ARCH_BOTTOM_Y;
        const yT = ARCH_TOP_Y;
        pushFacingQuad(
          [x, yB, za],
          [x, yB, zb],
          [x, yT, zb],
          [x, yT, za],
          [nxSign, 0, 0],
          [za / 6.4, yB / 3.2],
          [zb / 6.4, yB / 3.2],
          [zb / 6.4, yT / 3.2],
          [za / 6.4, yT / 3.2],
        );
      };
      const xE = ARCH_PIER_X + 0.01;
      // 南桥台：正面（河侧 -Z）+ 背面（+Z）+ 东西两侧
      const sF = SOUTH_ABUT_Z[0] - 0.02;
      const sB = SOUTH_ABUT_Z[1] + 0.015;
      zFace(sF, -1);
      zFace(sB, 1);
      xFace(xE, 1, sF, sB);
      xFace(-xE, -1, sF, sB);
      // 北桥台：背面（-Z）+ 河侧面（+Z）+ 东西两侧
      const nB = NORTH_ABUT_Z[0] - 0.015;
      const nF = NORTH_ABUT_Z[1] + 0.015;
      zFace(nB, -1);
      zFace(nF, 1);
      xFace(xE, 1, nB, nF);
      xFace(-xE, -1, nB, nF);
      // 三座石砌墩身：两侧 z 立面 + 东西侧立面
      for (const pz of PIER_Z) {
        const zHalf = PIER_HALF_W + 0.015;
        zFace(pz - zHalf, -1);
        zFace(pz + zHalf, 1);
        xFace(xE, 1, pz - zHalf, pz + zHalf);
        xFace(-xE, -1, pz - zHalf, pz + zHalf);
      }
    }

    const spandrelGeo = new THREE.BufferGeometry();
    spandrelGeo.setAttribute('position', new THREE.Float32BufferAttribute(spandrelPos, 3));
    spandrelGeo.setAttribute('normal', new THREE.Float32BufferAttribute(spandrelNor, 3));
    spandrelGeo.setAttribute('uv', new THREE.Float32BufferAttribute(spandrelUv, 2));
    spandrelGeo.setIndex(spandrelIdx);
    spandrelGeo.computeBoundingSphere();
    const spandrelMesh = new THREE.Mesh(spandrelGeo, abutmentAshlar);
    spandrelMesh.name = 'xizhi-arch-spandrel';
    bridge.add(spandrelMesh);

    const barrelGeo = new THREE.BufferGeometry();
    barrelGeo.setAttribute('position', new THREE.Float32BufferAttribute(barrelPos, 3));
    barrelGeo.setAttribute('normal', new THREE.Float32BufferAttribute(barrelNor, 3));
    barrelGeo.setAttribute('uv', new THREE.Float32BufferAttribute(barrelUv, 2));
    barrelGeo.setIndex(barrelIdx);
    barrelGeo.computeBoundingSphere();
    const barrelMesh = new THREE.Mesh(barrelGeo, abutmentAshlar);
    barrelMesh.name = 'xizhi-arch-barrel';
    bridge.add(barrelMesh);

    // 拱腹横向石肋（与拱体同材质 abutmentAshlar，并入既有精确合批桶）：
    // 三孔各 5 道、沿拱腹圆弧分段下沉 7.5 cm，表现石拱筒拱的券肋砌筑工艺；
    // 配合条石材质的柔和暖色水面反光补光，拱底不再是一片死黑阴影。
    const barrelRibItems: InstancedBoxItem[] = [];
    const RIB_XS = [-8.4, -4.2, 0, 4.2, 8.4] as const;
    const RIB_STEPS = 10;
    for (const arch of arches) {
      const { zM, R, theta, yCtr } = archCurve(arch.zA, arch.zB);
      const Rr = R - 0.02;
      const dA = (2 * theta) / RIB_STEPS;
      for (const ribX of RIB_XS) {
        for (let i = 0; i < RIB_STEPS; i += 1) {
          const a = -theta + (i + 0.5) * dA;
          barrelRibItems.push({
            w: 0.52,
            h: 0.11,
            d: Rr * dA + 0.02,
            x: ribX,
            y: yCtr + Rr * Math.cos(a),
            z: zM + Rr * Math.sin(a),
            rx: a,
          });
        }
      }
    }
    addInstancedBoxes(bridge, abutmentAshlar, barrelRibItems);
  }

  /* ---------------- 桥下两岸石砌驳岸裙坡（护坡锚固边墩 / 消除水面“孤立盖梁”） ---------------- */
  {
    const SKIRT_HALF_W = 17.4;
    const SKIRT_TOP_Y = 0.16;
    const SKIRT_TOE_Y = -2.85; // 低于 -1.9 m 水位并沉入河床方向
    const SKIRT_RUN = 15.5; // 自岸线顶缘向河中水平延伸
    const SKIRT_LANDWARD = 0.55; // 顶缘向岸上（栈道铺装）压边
    const SKIRT_COLS = 12;
    const slopeLen = Math.hypot(SKIRT_RUN, SKIRT_TOP_Y - SKIRT_TOE_Y);
    // 水线湿石带分界：y = -1.64（略高于 -1.78 m 水面，苔湿带收窄贴近水线，减少坡面硬色块）
    const WET_START_Y = -1.64;
    const wetT = (SKIRT_TOP_Y - WET_START_Y) / (SKIRT_TOP_Y - SKIRT_TOE_Y);
    // 两岸岸线（构造坐标系，取自西支河水面多边形在桥位附近的两条岸线）
    const banks = [
      { s: 1, z0: 30.07, dzdx: -0.1628 }, // 南岸（水面位于其北侧 -z）
      { s: -1, z0: -20.125, dzdx: -0.15 }, // 北岸（水面位于其南侧 +z）
    ] as const;
    for (const bank of banks) {
      const { s, z0, dzdx } = bank;
      const zBank = (lx: number): number => z0 + dzdx * lx;
      const zOf = (lx: number, t: number): number => zBank(lx) + s * (SKIRT_LANDWARD - t * SKIRT_RUN);
      const yOf = (t: number): number => SKIRT_TOP_Y + t * (SKIRT_TOE_Y - SKIRT_TOP_Y);
      const nLen = Math.hypot(SKIRT_RUN, SKIRT_TOP_Y - SKIRT_TOE_Y);
      const nX = 0;
      const nY = SKIRT_RUN / nLen;
      const nZ = (-s * (SKIRT_TOP_Y - SKIRT_TOE_Y)) / nLen;

      const addSkirtStrip = (tA: number, tB: number, material: THREE.MeshStandardMaterial): void => {
        const positions: number[] = [];
        const normals: number[] = [];
        const uvs: number[] = [];
        const indices: number[] = [];
        for (let i = 0; i <= SKIRT_COLS; i += 1) {
          const lx = -SKIRT_HALF_W + (2 * SKIRT_HALF_W * i) / SKIRT_COLS;
          for (const t of [tA, tB]) {
            positions.push(lx, yOf(t), zOf(lx, t));
            normals.push(nX, nY, nZ);
            // ashlarTex.repeat = (4, 2)：UV 预除以 repeat，使贴图物理尺度 ≈ 1.6 m/格
            uvs.push((lx + SKIRT_HALF_W) / 6.4, (t * slopeLen) / 3.2);
          }
        }
        for (let i = 0; i < SKIRT_COLS; i += 1) {
          const a = i * 2;
          const b = a + 1;
          const c = a + 2;
          const d = a + 3;
          if (s > 0) indices.push(a, c, b, b, c, d);
          else indices.push(a, b, c, b, d, c);
        }
        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
        geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
        geom.setIndex(indices);
        const mesh = new THREE.Mesh(geom, material);
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        mesh.userData.preserveShadows = true;
        bridge.add(mesh);
      };
      // 上段：干砌青灰条石斜坡；下段：水线苔湿暗化（沉入水面以下至 -2.85 m）
      addSkirtStrip(0, wetT, bankSkirtAshlar);
      addSkirtStrip(wetT, 1, bankSkirtWet);
      // 岸线压顶条石带（河侧立面 + 顶面 + 背侧收边 + 端头封边）：与岸坡 / 拱肩墙
      // 同 1.6 m/格条石纹理尺度（修正原长条盒体 UV 被拉伸成巨型石块的接缝感）。
      // 顶面 y = 0.42、河侧前缘在岸线向河侧 0.42 m 处压住坡顶边缘；在桥台处与桥台
      // 正面 (z = 28.45) 基本齐平并埋入台身，跨过台体后在两侧连续延伸，把桥台、
      // 栏板基座、南侧护坡裙板与河岸收成一条干净的暖灰石压顶线。
      {
        const CAP_FRONT = 0.42;
        const CAP_BACK = 1.86;
        const CAP_BOTTOM = 0.14;
        const CAP_TOP = 0.42;
        const CAP_STEPS = 8;
        const CAP_L = SKIRT_HALF_W + 0.15;
        const tLen = Math.hypot(1, dzdx) || 1;
        const tx = 1 / tLen;
        const tz = dzdx / tLen;
        // 河侧法线（垂直岸线、指向水面一侧）
        const rvx = s * tz;
        const rvz = -s * tx;
        const capPos: number[] = [];
        const capNor: number[] = [];
        const capUv: number[] = [];
        const capIdx: number[] = [];
        type CapV3 = [number, number, number];
        const pushCapQuad = (
          p0: CapV3,
          p1: CapV3,
          p2: CapV3,
          p3: CapV3,
          n: CapV3,
          uv0: [number, number],
          uv1: [number, number],
          uv2: [number, number],
          uv3: [number, number],
        ): void => {
          // 依目标法线自动校正绕序，确保 FrontSide 下无反面 / 坏绕序
          const ux = p1[0] - p0[0];
          const uy = p1[1] - p0[1];
          const uz = p1[2] - p0[2];
          const vx = p2[0] - p0[0];
          const vy = p2[1] - p0[1];
          const vz = p2[2] - p0[2];
          const fx = uy * vz - uz * vy;
          const fy = uz * vx - ux * vz;
          const fz = ux * vy - uy * vx;
          const flip = fx * n[0] + fy * n[1] + fz * n[2] < 0;
          const pts = flip ? [p0, p3, p2, p1] : [p0, p1, p2, p3];
          const tuv = flip ? [uv0, uv3, uv2, uv1] : [uv0, uv1, uv2, uv3];
          const base = capPos.length / 3;
          for (let k = 0; k < 4; k += 1) {
            capPos.push(...pts[k]!);
            capNor.push(...n);
            capUv.push(...tuv[k]!);
          }
          capIdx.push(base, base + 1, base + 2, base, base + 2, base + 3);
        };
        for (let i = 0; i < CAP_STEPS; i += 1) {
          const lx0 = -CAP_L + (2 * CAP_L * i) / CAP_STEPS;
          const lx1 = -CAP_L + (2 * CAP_L * (i + 1)) / CAP_STEPS;
          const zf0 = zBank(lx0) + s * CAP_FRONT;
          const zf1 = zBank(lx1) + s * CAP_FRONT;
          const zb0 = zBank(lx0) + s * CAP_BACK;
          const zb1 = zBank(lx1) + s * CAP_BACK;
          const u0 = lx0 / 6.4;
          const u1 = lx1 / 6.4;
          // 河侧立面
          pushCapQuad(
            [lx0, CAP_BOTTOM, zf0],
            [lx1, CAP_BOTTOM, zf1],
            [lx1, CAP_TOP, zf1],
            [lx0, CAP_TOP, zf0],
            [rvx, 0, rvz],
            [u0, CAP_BOTTOM / 3.2],
            [u1, CAP_BOTTOM / 3.2],
            [u1, CAP_TOP / 3.2],
            [u0, CAP_TOP / 3.2],
          );
          // 顶面
          pushCapQuad(
            [lx0, CAP_TOP, zf0],
            [lx0, CAP_TOP, zb0],
            [lx1, CAP_TOP, zb1],
            [lx1, CAP_TOP, zf1],
            [0, 1, 0],
            [u0, zf0 / 3.2],
            [u0, zb0 / 3.2],
            [u1, zb1 / 3.2],
            [u1, zf1 / 3.2],
          );
          // 背侧收边（朝岸内侧）
          pushCapQuad(
            [lx0, CAP_BOTTOM, zb0],
            [lx1, CAP_BOTTOM, zb1],
            [lx1, CAP_TOP, zb1],
            [lx0, CAP_TOP, zb0],
            [-rvx, 0, -rvz],
            [u0, CAP_BOTTOM / 3.2],
            [u1, CAP_BOTTOM / 3.2],
            [u1, CAP_TOP / 3.2],
            [u0, CAP_TOP / 3.2],
          );
        }
        // 两端封头
        for (const [lx, dir] of [
          [-CAP_L, -1],
          [CAP_L, 1],
        ] as const) {
          const zf = zBank(lx) + s * CAP_FRONT;
          const zb = zBank(lx) + s * CAP_BACK;
          pushCapQuad(
            [lx, CAP_BOTTOM, zf],
            [lx, CAP_BOTTOM, zb],
            [lx, CAP_TOP, zb],
            [lx, CAP_TOP, zf],
            [dir * tx, 0, dir * tz],
            [zf / 6.4, CAP_BOTTOM / 3.2],
            [zb / 6.4, CAP_BOTTOM / 3.2],
            [zb / 6.4, CAP_TOP / 3.2],
            [zf / 6.4, CAP_TOP / 3.2],
          );
        }
        const capGeo = new THREE.BufferGeometry();
        capGeo.setAttribute('position', new THREE.Float32BufferAttribute(capPos, 3));
        capGeo.setAttribute('normal', new THREE.Float32BufferAttribute(capNor, 3));
        capGeo.setAttribute('uv', new THREE.Float32BufferAttribute(capUv, 2));
        capGeo.setIndex(capIdx);
        capGeo.computeBoundingSphere();
        const capMesh = new THREE.Mesh(capGeo, quayCoping);
        capMesh.name = 'xizhi-bank-cap';
        capMesh.castShadow = true;
        capMesh.receiveShadow = true;
        capMesh.userData.preserveShadows = true;
        bridge.add(capMesh);
      }
    }
  }

  /* ---------------- 桥头四座雕塑石柱（“西支河大桥”） ---------------- */
  for (const endZ of [-(HALF_LEN - 5.6), HALF_LEN - 5.6]) {
    const frame = sampleRoadAtZ(endZ);
    const heading = headingOf(frame);
    for (const side of [-1, 1] as const) {
      const px = frame.x + frame.nx * side * PYLON_OFFSET;
      const pz = frame.z + frame.nz * side * PYLON_OFFSET;
      constructBridgeheadPylon(px, pz, heading);
      // 碰撞体在地标本地坐标（含 X_SHIFT）
      colliders.push(...rectColliders(px + X_SHIFT, pz, 3.0, 3.0));
    }
  }

  function constructBridgeheadPylon(px: number, pz: number, heading: number): void {
    const pylon = new THREE.Group();
    pylon.position.set(px, 0, pz);
    pylon.rotation.y = heading;
    bridge.add(pylon);
    const facesSouth = pz > 0;

    // 实景桥头石柱比例校准（2021-07 孝贤大道北桥头实拍：桥头为宽厚基座 + 收分石柱，
    // 总高约为车高的 3.5–4 倍 ≈ 6.2 m，而非原 8.2 m 高塔——缩短并加宽基座 / 柱头，
    // 同时将“西支河大桥”牌匾下移至 2.84 m 中心，更贴近行人视角且更清晰）
    // 台座两级（加宽加厚）
    addBox(pylon, stoneMid, 3.22, 0.62, 3.22, 0, 0, 0);
    addBox(pylon, stoneBeige, 2.66, 0.5, 2.66, 0, 0.62, 0);
    // 柱身（1.66 m 见方 × 2.6 m 高，粗壮收分）
    addBox(pylon, stoneWhite, 1.66, 2.6, 1.66, 0, 1.12, 0);
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        addBox(pylon, stoneBeige, 0.24, 2.5, 0.24, sx * 0.745, 1.17, sz * 0.745);
      }
    }
    // 柱身四面浮雕凹板（0.94 × 1.95 m）+ 正面鎏金团花（位于牌匾下方，避免遮挡）
    for (let i = 0; i < 4; i += 1) {
      const angle = (i * Math.PI) / 2;
      const dx = Math.sin(angle) * 0.85;
      const dz = Math.cos(angle) * 0.85;
      addBox(pylon, bronze, 0.94, 1.95, 0.07, dx, 1.66, dz, angle);
      if (i === 0) {
        addBox(pylon, gold, 0.56, 0.56, 0.05, dx * 1.03, 1.86, dz * 1.03, angle);
      }
    }
    // 柱头叠涩（两级放大檐口，更沉稳）
    addBox(pylon, stoneBeige, 2.22, 0.24, 2.22, 0, 3.72, 0);
    addBox(pylon, stoneMid, 1.86, 0.2, 1.86, 0, 3.96, 0);
    // 莲花座与石球雕塑
    addCylinder(pylon, stoneBeige, 0.5, 0.66, 0.28, 0, 4.16, 0, 12);
    const orb = new THREE.Mesh(new THREE.SphereGeometry(0.42, 14, 10), stoneWhite);
    orb.position.set(0, 4.84, 0);
    orb.castShadow = true;
    pylon.add(orb);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.5, 0.06, 6, 16), gold);
    ring.position.set(0, 4.84, 0);
    ring.rotation.x = Math.PI / 2;
    ring.castShadow = true;
    pylon.add(ring);
    // 顶部小灯柱
    addCylinder(pylon, stoneBeige, 0.14, 0.22, 0.46, 0, 5.26, 0, 8);
    addCylinder(pylon, lampGlow, 0.16, 0.16, 0.26, 0, 5.72, 0, 8);
    addCylinder(pylon, stoneMid, 0.02, 0.3, 0.26, 0, 5.98, 0, 8);

    // 花岗岩牌心 + 鎏金黄铜边框“西支河大桥”牌匾（朝向引桥来车方向，暖光背投 + 下缘灯带）
    // 牌匾整体外挑：板心 0.81–0.93、凸字面 0.945、灯带 0.935；与青铜浮雕板（0.885 面）
    // 及柱身（0.83 面）分层 4.5–10 cm，杜绝共面闪烁
    const signZ = facesSouth ? 0.9 : -0.9;
    const rotY = facesSouth ? 0 : Math.PI;
    const plaqueZ = facesSouth ? 0.87 : -0.87;
    const plaqueFaceZ = facesSouth ? 0.935 : -0.935;
    addBox(pylon, plaquePlate, 1.9, 0.68, 0.12, 0, 2.5, plaqueZ, rotY);
    addBox(pylon, gold, 1.98, 0.08, 0.16, 0, 3.18, plaqueZ, rotY);
    addBox(pylon, gold, 1.98, 0.08, 0.16, 0, 2.42, plaqueZ, rotY);
    for (const gx of [-0.95, 0.95]) {
      addBox(pylon, gold, 0.08, 0.84, 0.16, gx, 2.42, plaqueZ, rotY);
    }
    // 牌匾上下缘暖色洗墙灯带（黄昏 / 黄金时刻勾勒牌匾轮廓）
    addBox(pylon, deckLedWarm, 1.74, 0.05, 0.08, 0, 2.34, plaqueFaceZ, rotY);
    addBox(pylon, deckLedWarm, 1.74, 0.04, 0.08, 0, 3.28, plaqueFaceZ, rotY);
    registerDuskMesh(
      addTextPlane(pylon, '西支河大桥', 1.7, 0.54, 0, 2.84, signZ + (facesSouth ? 0.045 : -0.045), rotY, {
        background: 'transparent',
        color: '#f4e0aa',
        padding: 10,
        letterSpacing: 5,
        textureWidth: 1280,
        textureHeight: 400,
        emissive: 0xffd18a,
        emissiveIntensity: 0,
        fallbackColor: PALETTE.gold,
        fontWeight: 900,
      }),
      DUSK_PLAQUE_TEXT,
    );
  }

  /* ---------------- 桥侧桥名牌（跨中两侧，挂于箱梁侧壁） ---------------- */
  // Wave 11：加大加清的石雕“西支河大桥”桥名牌 —— 8.0×1.58 m 深色花岗岩牌心 +
  // 0.26 m 宽暖砂岩凸框 + 细金线脚 + 顶 / 底 LED 洗墙灯带；主书 7.45×1.44 m（字高 ≈1.3 m，
  // 1600×310 贴图，粗黑体 900 字重），去掉 4 px 不可读的拉丁副标题，改为纯书法主字；
  // 牌面朝外按 side 镜像摆放（rotationY = atan2(side·nx, side·nz)），两侧均不镜像。
  const midFrame = sampleRoadAtZ(4.8);
  const midHeading = headingOf(midFrame);
  const plaqueH = 1.58;
  const plaqueLen = 8.0;
  const plaqueBottom = midFrame.y - 1.15;
  const plaqueTop = plaqueBottom + plaqueH;
  for (const side of [-1, 1] as const) {
    const rotY = Math.atan2(side * midFrame.nx, side * midFrame.nz);
    const offX = (d: number): number => midFrame.x + midFrame.nx * side * d;
    const offZ = (d: number): number => midFrame.z + midFrame.nz * side * d;
    const faceX = offX(12.66);
    const faceZ = offZ(12.66);
    const frameX = offX(12.69);
    const frameZ = offZ(12.69);
    const goldX = offX(12.775);
    const goldZ = offZ(12.775);
    const textX = offX(12.79);
    const textZ = offZ(12.79);
    const ledX = offX(12.7);
    const ledZ = offZ(12.7);
    // 深色细凿花岗岩牌心（黄昏时微弱暖光背投）
    addBox(bridge, plaquePlate, 0.2, plaqueH, plaqueLen, faceX, plaqueBottom, faceZ, midHeading);
    // 暖砂岩凸框：上下横枋 + 两侧立枋（外挑牌面 6 cm，形成深凹石框与清晰投影）
    const frameTopY = plaqueTop - 0.07;
    const frameBottomY = plaqueBottom - 0.08;
    addBox(bridge, stoneBeige, 0.26, 0.15, plaqueLen + 0.34, frameX, frameTopY, frameZ, midHeading);
    addBox(bridge, stoneBeige, 0.26, 0.15, plaqueLen + 0.34, frameX, frameBottomY, frameZ, midHeading);
    const frameSideH = plaqueH + 0.16;
    for (const along of [-(plaqueLen / 2 + 0.015), plaqueLen / 2 + 0.015]) {
      addBox(
        bridge,
        stoneBeige,
        0.26,
        frameSideH,
        0.15,
        frameX + midFrame.tx * along,
        frameBottomY,
        frameZ + midFrame.tz * along,
        midHeading,
      );
    }
    // 牌心内侧细金线脚（上下横线 + 两侧竖线，压出嵌金边；紧贴凸框内缘，留出最大主书区）
    addBox(bridge, gold, 0.05, 0.05, plaqueLen - 0.3, goldX, plaqueTop - 0.125, goldZ, midHeading);
    addBox(bridge, gold, 0.05, 0.05, plaqueLen - 0.3, goldX, plaqueBottom + 0.075, goldZ, midHeading);
    for (const along of [-(plaqueLen / 2 - 0.13), plaqueLen / 2 - 0.13]) {
      addBox(
        bridge,
        gold,
        0.05,
        plaqueH - 0.2,
        0.05,
        goldX + midFrame.tx * along,
        plaqueBottom + 0.075,
        goldZ + midFrame.tz * along,
        midHeading,
      );
    }
    // 牌匾上下暖色 LED 洗墙灯带
    addBox(bridge, deckLedWarm, 0.12, 0.04, plaqueLen + 0.3, ledX, plaqueTop + 0.075, ledZ, midHeading);
    addBox(bridge, deckLedWarm, 0.12, 0.055, plaqueLen + 0.3, ledX, plaqueBottom - 0.145, ledZ, midHeading);
    registerDuskMesh(
      addTextPlane(bridge, '西支河大桥', 7.45, 1.44, textX, (plaqueBottom + plaqueTop) / 2, textZ, rotY, {
        background: 'transparent',
        color: '#f4e2b3',
        padding: 8,
        letterSpacing: 14,
        textureWidth: 1600,
        textureHeight: 310,
        emissive: 0xffd18a,
        emissiveIntensity: 0,
        fallbackColor: PALETTE.stoneWhite,
        fontWeight: 900,
      }),
      DUSK_SIDE_TEXT,
    );
  }

  /* ---------------- 桥侧对称景观路灯 ---------------- */
  const lampCount = 9;
  for (let k = 0; k < lampCount; k++) {
    const t = k / (lampCount - 1);
    const s = sSpan0 + 5 + (sSpan1 - sSpan0 - 10) * t;
    const frame = sampleRoadAtS(s);
    const heading = headingOf(frame);
    for (const side of [-1, 1] as const) {
      const [lx, , lz] = offsetPoint(frame, side * LAMP_OFFSET, SIDEWALK_TOP);
      constructBridgeLamp(lx, frame.y + SIDEWALK_TOP, lz, heading);
    }
  }

  function constructBridgeLamp(x: number, baseY: number, z: number, heading: number): void {
    const lamp = new THREE.Group();
    lamp.position.set(x, baseY, z);
    lamp.rotation.y = heading;
    bridge.add(lamp);
    addCylinder(lamp, stoneMid, 0.3, 0.38, 0.34, 0, 0, 0, 10);
    addCylinder(lamp, lampMetal, 0.09, 0.14, 7.0, 0, 0.34, 0, 10);
    // 双挑灯臂（沿桥面横向 ±X）
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.07, 2.5, 8), lampMetal);
    arm.position.set(0, 7.15, 0);
    arm.rotation.z = Math.PI / 2;
    arm.castShadow = true;
    lamp.add(arm);
    for (const dir of [-1, 1]) {
      addBox(lamp, lampMetal, 0.86, 0.15, 0.38, dir * 1.08, 7.32, 0);
      addBox(lamp, lampGlow, 0.66, 0.06, 0.28, dir * 1.08, 7.26, 0);
      const brace = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.72, 6), lampMetal);
      brace.position.set(dir * 0.62, 7.02, 0);
      brace.rotation.z = dir * 0.75;
      lamp.add(brace);
    }
    addCylinder(lamp, gold, 0.1, 0.16, 0.28, 0, 7.34, 0, 8);
    // 灯头下暖色 LED 灯环（黄昏时勾勒灯头光晕）
    addCylinder(lamp, deckLedWarm, 0.105, 0.115, 0.06, 0, 7.24, 0, 8);
  }

  /* ---------------- 西支河游船码头（桥西北岸停泊的观光游船） ---------------- */
  // 参考实景照片：西支河桥西北侧岸边停靠一排蓝白顶棚小型游船，配浮动栈桥、
  // 钢结构双坡膜顶棚、售票亭与系缆桩。
  const WATER_Y = -1.78;
  constructBoatHarbor();

  function constructBoatHarbor(): void {
    const deckTop = WATER_Y + 0.32;
    // 泊位整体沿河心方向内移 4.7 m（-4.9 → -9.6）：原第二排游船（dockZ + 5.8）
    // 恰好压在 Shot 22「170 m 高空鸟瞰」底边（世界 z ≈ 199.4）上被裁切；整组
    // 浮码头 / 顶棚 / 售票亭 / 两排游船 / 系缆桩与缆绳均相对 dockZ 定位，一次北移
    // 即让全部船体在 Shot 22 内留出 ≈ 20 px 余量，同时仍距北岸驳岸 ≥ 1.4 m、
    // 岸上引桥（gangZ0 不动）自然缩短并保持衔接。Shot 06/07/15/20 视角不变。
    const dockZ = -9.6;
    const dockCx = -26.5;
    const dockLen = 21.5;
    // 浮动栈桥实木条板面层 + 深色钢结构侧梁
    addBox(bridge, dockPlank, dockLen, 0.22, 2.3, dockCx, deckTop - 0.22, dockZ);
    for (const pz of [-1.16, 1.16]) {
      addBox(bridge, dockPost, dockLen, 0.16, 0.07, dockCx, deckTop - 0.26, dockZ + pz);
    }
    // 蓝色防撞护舷条
    addBox(bridge, boatBlue, dockLen, 0.08, 0.1, dockCx, deckTop - 0.14, dockZ - 1.18);
    addBox(bridge, boatBlue, dockLen, 0.08, 0.1, dockCx, deckTop - 0.14, dockZ + 1.18);
    // 水下浮筒
    for (let i = 0; i < 5; i += 1) {
      const px = dockCx - dockLen / 2 + 2.2 + i * ((dockLen - 4.4) / 4);
      addBox(bridge, ironDark, 2.0, 0.5, 1.9, px, WATER_Y - 0.38, dockZ);
    }
    // 系缆木桩 + 蓝色桩帽
    for (const mx of [-36.2, -31.4, -26.5, -21.6, -16.8]) {
      addCylinder(bridge, boatWood, 0.1, 0.12, 1.5, mx, WATER_Y - 0.2, dockZ - 1.02, 8);
      addCylinder(bridge, boatBlue, 0.13, 0.13, 0.12, mx, WATER_Y + 1.28, dockZ - 1.02, 8);
    }
    // 登船跳板（位于两泊位之间）
    const ramp = addBox(bridge, dockPlank, 1.45, 0.08, 2.35, dockCx + 4.35, deckTop - 0.34, dockZ + 2.3);
    ramp.rotation.x = 0.18;

    /* ---- 栈桥细部：木包边梁、系缆桩与缆绳、救生圈、岸上引桥 ---- */
    // 栈桥南北两侧实木包边梁（压住条板端头，勾出清晰木构边缘）
    for (const pz of [-1.15, 1.15]) {
      addBox(bridge, boatWood, dockLen + 0.08, 0.075, 0.12, dockCx, deckTop, dockZ + pz);
    }
    // 栈桥南缘（泊位侧）矮木系缆桩 + 铁箍桩帽
    const berthXs = [-34.5, -29.6, -24.7, -19.8];
    const bollardXs = [-34.5, -29.6, -24.7, -19.8, -31.8, -26.9];
    for (const bx of bollardXs) {
      addCylinder(bridge, boatWood, 0.075, 0.092, 0.42, bx, deckTop, dockZ + 0.92, 8);
      addCylinder(bridge, ironDark, 0.1, 0.1, 0.06, bx, deckTop + 0.42, dockZ + 0.92, 8);
    }
    // 系缆绳（细圆柱，木麻色）：由系缆桩斜拉至第一排游船的船艏 / 船艉
    const ropeTie = (ax: number, ay: number, az: number, bx: number, by: number, bz: number): void => {
      const dx = bx - ax;
      const dy = by - ay;
      const dz = bz - az;
      const len = Math.hypot(dx, dy, dz);
      if (len < 0.1) return;
      const rope = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, len, 5, 1, true), boatWood);
      rope.position.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
      rope.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(dx / len, dy / len, dz / len),
      );
      rope.castShadow = true;
      rope.receiveShadow = true;
      bridge.add(rope);
    };
    for (let i = 0; i < berthXs.length; i += 1) {
      const bx0 = berthXs[i]!;
      const boatZ = dockZ + 2.6;
      const yaw = i % 2 === 0 ? 0.04 : -0.05;
      const bowX = bx0 + 1.78 * Math.cos(yaw);
      const bowZ = boatZ + 1.78 * Math.sin(yaw) + 0.34;
      const sternX = bx0 - 1.6 * Math.cos(yaw);
      const sternZ = boatZ - 1.6 * Math.sin(yaw) - 0.36;
      ropeTie(bx0, deckTop + 0.47, dockZ + 0.92, bowX, WATER_Y + 0.84, bowZ);
      ropeTie(bx0 - 0.06, deckTop + 0.44, dockZ + 0.92, sternX, WATER_Y + 0.84, sternZ);
    }
    // 登船口旁救生圈立柱（橙环醒目，面向泊位）
    addCylinder(bridge, dockPost, 0.055, 0.062, 1.38, -16.55, deckTop, dockZ + 0.92, 8);
    const dockRing = new THREE.Mesh(new THREE.TorusGeometry(0.25, 0.06, 6, 16), safetyOrange);
    dockRing.position.set(-16.55, deckTop + 1.02, dockZ + 0.99);
    dockRing.castShadow = true;
    bridge.add(dockRing);
    // 栈桥东端导视牌（“游船码头”）：加大 + 深蓝内牌 + 金色描边 + 2048 级高清文字贴图，
    // 1280 原生分辨率下单字 ≥ 10 px，笔画清晰可读；正面法线 / 平面 UV 不镜像。
    addBox(bridge, boatBlue, 1.68, 0.56, 0.06, -16.55, deckTop + 1.34, dockZ + 0.72);
    addBox(bridge, gold, 1.76, 0.055, 0.075, -16.55, deckTop + 1.9, dockZ + 0.72);
    addBox(bridge, gold, 1.76, 0.055, 0.075, -16.55, deckTop + 1.34, dockZ + 0.72);
    registerDuskMesh(
      addTextPlane(bridge, '游船码头', 1.48, 0.4, -16.55, deckTop + 1.62, dockZ + 0.76, 0, {
        background: '#1a465e',
        color: '#f2e7cc',
        borderColor: '#c9a45c',
        borderWidth: 8,
        padding: 8,
        letterSpacing: 3,
        emissive: 0xffcf86,
        emissiveIntensity: 0,
        fallbackColor: PALETTE.gold,
        fontWeight: 700,
        textureWidth: 1024,
        textureHeight: 280,
      }),
      DUSK_DOCK_TEXT,
    );

    /* ---- 岸上木引桥：北岸滨河步道 → 栈桥北缘（kiosk 旁） ---- */
    const gangwayX = -18.55;
    const gangTopY = 0.16;
    const gangBotY = deckTop;
    const gangZ0 = -16.75; // 岸上端（压入北岸滨河步道铺装）
    const gangZ1 = dockZ - 1.12; // 栈桥北缘
    const gangRun = gangZ1 - gangZ0;
    const gangDrop = gangTopY - gangBotY;
    const gangAngle = Math.atan2(gangDrop, gangRun);
    const gangLen = Math.hypot(gangRun, gangDrop);
    const gangMidY = (gangTopY + gangBotY) / 2;
    const gangMidZ = (gangZ0 + gangZ1) / 2;
    // 条板桥面（倾斜整体）
    const gangDeck = addBox(bridge, dockPlank, 1.5, 0.1, gangLen + 0.08, gangwayX, 0, 0);
    gangDeck.rotation.x = gangAngle;
    gangDeck.position.set(
      gangwayX,
      gangMidY - Math.cos(gangAngle) * 0.055,
      gangMidZ - Math.sin(gangAngle) * 0.055,
    );
    for (const sx of [-0.73, 0.73]) {
      // 钢侧梁
      const stringer = addBox(bridge, dockPost, 0.06, 0.16, gangLen + 0.14, gangwayX + sx, 0, 0);
      stringer.rotation.x = gangAngle;
      stringer.position.set(
        gangwayX + sx,
        gangMidY - Math.cos(gangAngle) * 0.13,
        gangMidZ - Math.sin(gangAngle) * 0.13,
      );
      // 栏杆立柱（6 档）
      for (let k = 0; k <= 5; k += 1) {
        const t = k / 5;
        addCylinder(bridge, dockPost, 0.027, 0.032, 0.94, gangwayX + sx, gangTopY - gangDrop * t, gangZ0 + gangRun * t, 6);
      }
      // 上下横杆（木质扶手 + 钢中杆）
      for (const [hy, mat] of [
        [0.9, boatWood],
        [0.48, dockPost],
      ] as const) {
        const rail = addBox(bridge, mat, 0.055, 0.055, gangLen + 0.1, gangwayX + sx, 0, 0);
        rail.rotation.x = gangAngle;
        rail.position.set(
          gangwayX + sx,
          gangMidY + Math.cos(gangAngle) * hy,
          gangMidZ + Math.sin(gangAngle) * hy,
        );
      }
    }
    // 岸上木平台 + 入口导视牌（“游船码头”，加大加清：深蓝内牌 + 金色描边 +
    // 金色顶 / 底压边，朝北岸步道一侧，rotationY=π 后正面法线与文字阅读方向均正确）
    addBox(bridge, dockPlank, 2.15, 0.1, 1.35, gangwayX, 0.07, gangZ0 - 0.52);
    const signZ = gangZ0 - 1.05;
    for (const sx of [-0.78, 0.78]) {
      addBox(bridge, dockPost, 0.08, 1.88, 0.08, gangwayX + sx, 0.15, signZ);
    }
    addBox(bridge, boatBlue, 2.02, 0.62, 0.07, gangwayX, 1.38, signZ);
    addBox(bridge, gold, 2.1, 0.06, 0.085, gangwayX, 2.0, signZ);
    addBox(bridge, gold, 2.1, 0.06, 0.085, gangwayX, 1.38, signZ);
    registerDuskMesh(
      addTextPlane(bridge, '游船码头', 1.86, 0.46, gangwayX, 1.69, signZ - 0.045, Math.PI, {
        background: '#1a465e',
        color: '#f2e7cc',
        borderColor: '#c9a45c',
        borderWidth: 8,
        padding: 8,
        letterSpacing: 4,
        emissive: 0xffcf86,
        emissiveIntensity: 0,
        fallbackColor: PALETTE.gold,
        fontWeight: 700,
        textureWidth: 1024,
        textureHeight: 254,
      }),
      DUSK_DOCK_TEXT,
    );

    constructDockCanopy(deckTop, dockZ);
    constructDockKiosk(deckTop, dockZ);

    // 第一排：紧靠栈桥南侧泊位（4 艘）
    for (let i = 0; i < 4; i += 1) {
      constructSightseeingBoat(-34.5 + i * 4.9, dockZ + 2.6, i % 2 === 0 ? 0.04 : -0.05, i % 2 === 0);
    }
    // 第二排：外侧泊位（3 艘）
    for (let i = 0; i < 3; i += 1) {
      constructSightseeingBoat(-31.8 + i * 4.9, dockZ + 5.8, i % 2 === 0 ? -0.06 : 0.05, i % 2 !== 0);
    }
    // 东侧河面：2–3 艘传统雪松木渔船 / 乌篷船（远离桥墩与码头泊位 4.5 m 以上，
    // 位于桥东侧河面，Shot 20 前景水域与 Shot 22 鸟瞰河面均可清晰辨认）
    constructWoodenSampan(16.2, -4.6, 1.57, 'wupeng', 0.84);
    constructWoodenSampan(16.9, -0.9, 1.72, 'wupeng', 0.82);
    constructWoodenSampan(18.75, -0.2, 1.3, 'open', 0.7);
  }

  function constructDockCanopy(deckTop: number, dockZ: number): void {
    const canopyCx = -31.2;
    const canopyLen = 11.8;
    const eaveY = deckTop + 2.55;
    const ridgeY = eaveY + 0.72;
    // 钢立柱（双排）+ 柱脚法兰 + 横向钢梁
    for (const px of [-36.6, -33.9, -31.2, -28.5, -25.8]) {
      for (const pz of [-1.0, 1.0]) {
        addBox(bridge, dockPost, 0.1, 2.55, 0.1, px, deckTop, dockZ + pz);
        addBox(bridge, stoneMid, 0.24, 0.1, 0.24, px, deckTop, dockZ + pz);
      }
      addBox(bridge, dockPost, 0.09, 0.14, 2.28, px, eaveY - 0.14, dockZ);
    }
    // 纵向檐口钢梁
    for (const pz of [-1.05, 1.05]) {
      addBox(bridge, dockPost, canopyLen, 0.16, 0.1, canopyCx, eaveY - 0.16, dockZ + pz);
    }
    // 檐口底缘暖色线性灯槽（黄昏勾勒膜顶轮廓，午后完全熄灭、零泄漏）
    for (const pz of [-1.05, 1.05]) {
      addBox(bridge, deckLedWarm, canopyLen - 0.6, 0.035, 0.05, canopyCx, eaveY - 0.195, dockZ + pz);
    }
    // 双坡竹 / 帆布遮阳棚屋面 + 蓝色檐口封边 + 深色木屋脊压条 + 深色木椽条 / 山墙博风板
    // （暖竹帆布 + 深木骨架替代原亮白膜面 + 蓝色密格栅：Shot 20 黄金时刻 720p 远观
    //  不再读成一块惨白“色团”，而是暖木色双坡棚，与木栈桥 / 木游船色调统一）
    const slopeAngle = Math.atan2(ridgeY - eaveY, 1.35);
    const slopeLen = Math.hypot(ridgeY - eaveY, 1.35);
    const roofY = (eaveY + ridgeY) / 2 + 0.05;
    const roofX = canopyLen + 0.5;
    for (const side of [-1, 1] as const) {
      const roof = addBox(bridge, boatCanvas, roofX, 0.09, slopeLen + 0.14, canopyCx, 0, dockZ + side * 0.675);
      roof.rotation.x = side * slopeAngle;
      roof.position.set(canopyCx, roofY, dockZ + side * 0.675);
      addBox(bridge, boatBlue, canopyLen + 0.56, 0.2, 0.08, canopyCx, eaveY - 0.08, dockZ + side * 1.42);
      // 深色木椽条（沿 5 档钢柱轴线，压在棚面上 3.5 cm）
      for (const px of [-36.6, -33.9, -31.2, -28.5, -25.8]) {
        const rafter = addBox(bridge, boatGunwale, 0.11, 0.065, slopeLen + 0.12, px, 0, dockZ + side * 0.675);
        rafter.rotation.x = side * slopeAngle;
        rafter.position.set(px, roofY + 0.055, dockZ + side * 0.675);
      }
      // 山墙端博风板（两端各一道，深色木勾勒双坡端面轮廓）
      for (const endX of [-1, 1] as const) {
        const gx = canopyCx + endX * (roofX / 2 + 0.02);
        const barge = addBox(bridge, boatGunwale, 0.12, 0.14, slopeLen + 0.2, gx, 0, dockZ + side * 0.675);
        barge.rotation.x = side * slopeAngle;
        barge.position.set(gx, roofY + 0.01, dockZ + side * 0.675);
      }
    }
    addBox(bridge, boatGunwale, canopyLen + 0.56, 0.16, 0.34, canopyCx, ridgeY - 0.03, dockZ);
    // 檐口串灯（暖光小灯珠，悬于檐口封边下缘，黄昏时点亮）
    const bulbGeometry = new THREE.SphereGeometry(0.08, 6, 5);
    const stringZ = 1.44;
    for (const side of [-1, 1] as const) {
      addBox(bridge, ironDark, canopyLen - 0.5, 0.025, 0.025, canopyCx, eaveY - 1.315, dockZ + side * stringZ);
      // 串灯两端吊杆（上端搭入蓝色檐口封边底面，避免悬空）
      for (const endX of [-1, 1] as const) {
        const hx = canopyCx + endX * ((canopyLen - 0.5) / 2);
        addBox(bridge, ironDark, 0.022, 1.255, 0.022, hx, eaveY - 1.315, dockZ + side * stringZ);
      }
      for (let k = 0; k < 11; k += 1) {
        const lx = canopyCx - canopyLen / 2 + 0.4 + (k * (canopyLen - 0.8)) / 10;
        const bulb = new THREE.Mesh(bulbGeometry, lampGlow);
        bulb.position.set(lx, eaveY - 1.3, dockZ + side * stringZ);
        bulb.castShadow = false;
        bulb.receiveShadow = false;
        bulb.userData.preserveShadows = true;
        bridge.add(bulb);
      }
    }
    // 码头双面门楣招牌（“西支河游船码头”，加大加清）：深蓝内牌 + 金色四边框 +
    // 2048×236 高清文字贴图（单字 ≈ 200 px 源字高），前挑出檐口封边 8 cm 杜绝共面闪烁；
    // 正面 rotationY = 0、背面 rotationY = π，双面文字阅读方向均不镜像。
    const bannerBoardW = 7.9;
    const bannerBoardH = 1.02;
    const signY = eaveY - 0.52;
    for (const facing of [1, -1] as const) {
      addBox(bridge, boatBlue, bannerBoardW, bannerBoardH, 0.09, canopyCx, signY - bannerBoardH / 2, dockZ + facing * 1.54);
      addBox(bridge, gold, bannerBoardW + 0.08, 0.07, 0.115, canopyCx, signY + bannerBoardH / 2, dockZ + facing * 1.54);
      addBox(bridge, gold, bannerBoardW + 0.08, 0.07, 0.115, canopyCx, signY - bannerBoardH / 2 - 0.07, dockZ + facing * 1.54);
      for (const gx of [-bannerBoardW / 2 - 0.04, bannerBoardW / 2 + 0.04]) {
        addBox(bridge, gold, 0.07, bannerBoardH + 0.14, 0.115, canopyCx + gx, signY - bannerBoardH / 2 - 0.07, dockZ + facing * 1.54);
      }
      registerDuskMesh(
        addTextPlane(
          bridge,
          '西支河游船码头',
          7.8,
          0.9,
          canopyCx,
          signY,
          dockZ + facing * 1.6,
          facing > 0 ? 0 : Math.PI,
          {
            background: '#1a465e',
            color: '#f2e7cc',
            borderColor: '#c9a45c',
            borderWidth: 10,
            padding: 12,
            letterSpacing: 8,
            emissive: 0xffcf86,
            emissiveIntensity: 0,
            fallbackColor: PALETTE.gold,
            fontWeight: 700,
            textureWidth: 2048,
            textureHeight: 236,
          },
        ),
        DUSK_DOCK_TEXT,
      );
    }
    // 立柱救生圈
    const ringGeometry = new THREE.TorusGeometry(0.17, 0.048, 6, 14);
    for (const px of [-33.9, -28.5]) {
      const ring = new THREE.Mesh(ringGeometry, safetyOrange);
      ring.position.set(px, deckTop + 1.32, dockZ + 1.09);
      ring.castShadow = true;
      bridge.add(ring);
    }
  }

  function constructDockKiosk(deckTop: number, dockZ: number): void {
    const kx = -18.55;
    const kw = 2.3;
    const kd = 1.9;
    const kh = 2.25;
    // 亭身（白色板材 + 蓝色勒脚 + 四角钢柱）
    addBox(bridge, canopyMembrane, kw, kh, kd, kx, deckTop, dockZ);
    addBox(bridge, boatBlue, kw + 0.04, 0.36, kd + 0.04, kx, deckTop, dockZ);
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        addBox(bridge, dockPost, 0.12, kh, 0.12, kx + sx * (kw / 2 - 0.04), deckTop, dockZ + sz * (kd / 2 - 0.04));
      }
    }
    // 南向售票窗（暖光玻璃）+ 窗框
    addBox(bridge, kioskGlow, 1.25, 0.85, 0.05, kx - 0.25, deckTop + 1.05, dockZ + kd / 2 + 0.01);
    addBox(bridge, dockPost, 1.4, 0.07, 0.09, kx - 0.25, deckTop + 1.9, dockZ + kd / 2 + 0.02);
    addBox(bridge, dockPost, 1.4, 0.07, 0.09, kx - 0.25, deckTop + 1.0, dockZ + kd / 2 + 0.02);
    // 候船长凳
    addBox(bridge, boatWood, 1.5, 0.09, 0.42, kx + 0.4, deckTop + 0.42, dockZ + kd / 2 + 0.42);
    for (const bx of [-0.6, 0.6]) {
      addBox(bridge, dockPost, 0.08, 0.42, 0.36, kx + 0.4 + bx, deckTop, dockZ + kd / 2 + 0.42);
    }
    // 蓝色收分小亭顶 + 白檐带 + 旗杆橙旗
    const roofBaseY = deckTop + kh;
    addBox(bridge, boatBlue, kw + 1.0, 0.14, kd + 1.0, kx, roofBaseY, dockZ);
    addBox(bridge, canopyMembrane, kw + 0.72, 0.16, kd + 0.72, kx, roofBaseY + 0.14, dockZ);
    addBox(bridge, boatBlue, kw * 0.45, 0.24, kd * 0.45, kx, roofBaseY + 0.3, dockZ);
    addCylinder(bridge, dockPost, 0.02, 0.03, 0.9, kx, roofBaseY + 0.54, dockZ, 6);
    addBox(bridge, safetyOrange, 0.36, 0.22, 0.03, kx + 0.2, roofBaseY + 1.22, dockZ);
    // 亭眉招牌“游船码头”（加大加清：独立深蓝底板 + 金色上下压边 + 1024×248 高清贴图）
    const browBottomY = roofBaseY - 0.6;
    addBox(bridge, boatBlue, 1.98, 0.58, 0.06, kx, browBottomY, dockZ + kd / 2 + 0.02);
    addBox(bridge, gold, 2.06, 0.055, 0.075, kx, browBottomY + 0.54, dockZ + kd / 2 + 0.02);
    addBox(bridge, gold, 2.06, 0.055, 0.075, kx, browBottomY, dockZ + kd / 2 + 0.02);
    registerDuskMesh(
      addTextPlane(bridge, '游船码头', 1.82, 0.44, kx, browBottomY + 0.29, dockZ + kd / 2 + 0.07, 0, {
        background: '#1a465e',
        color: '#f2e7cc',
        borderColor: '#c9a45c',
        borderWidth: 8,
        padding: 8,
        letterSpacing: 3,
        emissive: 0xffcf86,
        emissiveIntensity: 0,
        fallbackColor: PALETTE.gold,
        fontWeight: 700,
        textureWidth: 1024,
        textureHeight: 248,
      }),
      DUSK_KIOSK_TEXT,
    );
  }

  function constructSightseeingBoat(x: number, z: number, yaw: number, blueCanopy: boolean): void {
    const boat = new THREE.Group();
    boat.position.set(x, WATER_Y, z);
    boat.rotation.y = yaw;
    bridge.add(boat);
    // 暖色风化雪松木板船体（复用码头条板贴图：板缝 + 木纹，零新增贴图桶）+
    // 深色舷缘压条 + 天然竹 / 帆布遮阳棚（两款暖色交替）；替换原蓝白塑料感
    // 船壳与惨白顶棚，720p 远观与黄金时刻不再读成“苍白船团”。
    const awningMat = blueCanopy ? boatCanvas : boatCanvasShade;
    const awningTrim = blueCanopy ? boatCanvasShade : boatCanvas;
    // 吃水线以下的深色船底（做旧深木）
    addBox(boat, boatGunwale, 3.95, 0.34, 1.48, 0, -0.2, 0);
    // 雪松木板船壳 + 船头收尖（带木板板缝与木纹）
    addBox(boat, dockPlank, 4.1, 0.42, 1.58, 0, 0.0, 0);
    addBox(boat, dockPlank, 1.05, 0.42, 1.05, 2.05, 0.0, 0, Math.PI / 4);
    // 深色舷缘压条（船壳上缘通长压条 + 两舷压顶 + 船艏羊角）
    addBox(boat, boatGunwale, 4.14, 0.1, 1.62, 0, 0.3, 0);
    for (const pz of [-0.82, 0.82]) {
      addBox(boat, boatGunwale, 4.08, 0.09, 0.08, 0, 0.34, pz);
    }
    addBox(boat, boatGunwale, 0.16, 0.07, 0.075, 1.72, 0.42, 0);
    // 木护舷条
    for (const pz of [-0.81, 0.81]) {
      addBox(boat, boatWood, 4.06, 0.08, 0.06, 0, 0.14, pz);
    }
    // 雪松船尾挡板 + 舷外挂机
    addBox(boat, dockPlank, 0.14, 0.46, 1.42, -2.02, 0.04, 0);
    addBox(boat, ironDark, 0.24, 0.52, 0.32, -2.16, 0.2, 0);
    // 木甲板与座凳（木凳 + 帆布软垫条 + 木靠背，乘坐细节更清晰）
    addBox(boat, boatWood, 3.5, 0.06, 1.26, -0.05, 0.38, 0);
    for (const bx of [-0.95, 0.2]) {
      addBox(boat, boatWood, 0.34, 0.3, 1.12, bx, 0.44, 0);
      addBox(boat, awningTrim, 0.34, 0.045, 1.06, bx, 0.74, 0);
      addBox(boat, boatWood, 0.055, 0.26, 1.06, bx - 0.2, 0.6, 0);
    }
    // 驾驶台 + 倾斜挡风玻璃 + 船头护栏
    addBox(boat, boatWood, 0.36, 0.36, 1.0, 1.12, 0.42, 0);
    const windshield = addBox(boat, boatGlass, 0.06, 0.5, 1.1, 1.42, 0.44, 0);
    windshield.rotation.z = -0.24;
    for (const pz of [-0.36, 0.36]) {
      addCylinder(boat, ironDark, 0.02, 0.022, 0.38, 1.9, 0.42, pz, 6);
    }
    addBox(boat, ironDark, 0.04, 0.04, 0.78, 1.9, 0.79, 0);
    // 遮阳棚立柱（深色木杆）
    for (const px of [-1.35, 1.25]) {
      for (const pz of [-0.66, 0.66]) {
        addCylinder(boat, boatGunwale, 0.035, 0.04, 1.12, px, 0.44, pz, 6);
      }
    }
    // 竹 / 帆布遮阳棚顶 + 深木压顶 + 双色帆布檐口围边
    addBox(boat, awningMat, 2.95, 0.13, 1.78, 0, 1.54, 0);
    addBox(boat, boatGunwale, 3.02, 0.05, 1.86, 0, 1.67, 0);
    addBox(boat, boatGunwale, 2.9, 0.045, 0.06, 0, 1.55, 0.9);
    addBox(boat, boatGunwale, 2.9, 0.045, 0.06, 0, 1.55, -0.9);
    for (const pz of [-0.86, 0.86]) {
      addBox(boat, awningTrim, 2.86, 0.18, 0.06, 0, 1.37, pz);
    }
    // 棚顶竹肋 / 木椽（3 道横肋 + 1 道纵脊，深木色，清晰分格）
    for (const px of [-0.9, 0, 0.9]) {
      addBox(boat, boatGunwale, 0.06, 0.032, 1.7, px, 1.73, 0);
    }
    addBox(boat, boatGunwale, 2.9, 0.03, 0.075, 0, 1.73, 0);
    // 遮阳棚两侧橙色救生圈
    const ringGeometry = new THREE.TorusGeometry(0.16, 0.042, 6, 12);
    for (const pz of [-0.93, 0.93]) {
      const ring = new THREE.Mesh(ringGeometry, safetyOrange);
      ring.position.set(-0.7, 1.08, pz);
      ring.castShadow = true;
      boat.add(ring);
    }
    // 船头小旗杆 + 蓝色小旗（码头品牌色小面积点缀）
    addCylinder(boat, ironDark, 0.02, 0.025, 0.9, 1.92, 0.42, 0, 6);
    addBox(boat, boatBlue, 0.34, 0.22, 0.03, 2.12, 1.06, 0);
  }

  /* ---------------- 东侧河面传统雪松木渔船 / 乌篷船（Shot 20 D20-01 / Shot 22） ---------------- */
  type SampanV3 = [number, number, number];

  /**
   * 微山湖 / 鱼台传统木船（乌篷船 / 敞篷渔船）：
   *  · 弧形搭接木板船体（首尾上翘，复用 dockPlank 雪松条板贴图 + 深色内舱衬板）；
   *  · 深色舷缘压条 + 水线护舷木带；
   *  · 深色竹编半椭圆乌篷（boatGunwale 壳 + boatWood 竹篾拱肋 + 端面封板），
   *    敞篷船改用较矮的帆布 / 竹席棚；
   *  · 木桨（桨杆 + 桨叶 + 握把）、横坐板、系缆桩与盘绳、水中小木桩与缆绳。
   * 全部复用既有材质桶（dockPlank / boatWood / boatGunwale / boatCanvasShade），
   * 合批后零新增网格节点 / draw call，亦不添加任何碰撞体。
   */
  function constructWoodenSampan(x: number, z: number, yaw: number, kind: 'wupeng' | 'open', scale: number): void {
    const boat = new THREE.Group();
    boat.position.set(x, WATER_Y, z);
    boat.rotation.y = yaw;
    boat.scale.setScalar(scale);
    bridge.add(boat);

    const L = kind === 'wupeng' ? 4.2 : 3.3;
    const half = L / 2;
    const STATIONS = 12;
    interface HullStation {
      x: number;
      wg: number;
      yg: number;
      wc: number;
      yc: number;
      yk: number;
    }
    const stations: HullStation[] = [];
    for (let i = 0; i <= STATIONS; i += 1) {
      const t = i / STATIONS;
      const u = t * 2 - 1; // -1 船艉 → +1 船艏
      const au = Math.abs(u);
      const taper = Math.pow(Math.max(0, 1 - Math.pow(au, 2.6)), 0.62);
      const up = u > 0 ? 1.0 : 0.82; // 船艏上翘更高
      stations.push({
        x: -half + L * t,
        wg: 0.048 + 0.64 * taper,
        yg: 0.4 + 0.52 * Math.pow(au, 3.0) * up + 0.05 * au * au,
        wc: 0.03 + 0.37 * Math.pow(taper, 0.85),
        yc: -0.06 + 0.34 * Math.pow(au, 3.0) * up,
        yk: -0.2 + 0.42 * Math.pow(au, 3.4) * (u > 0 ? 1.0 : 0.85),
      });
    }

    /** 自动按参考外向法线校正绕序的四边形写入（杜绝坏绕序 / 反面）。 */
    const appendQuad = (
      pos: number[],
      uv: number[],
      idx: number[],
      p0: SampanV3,
      p1: SampanV3,
      p2: SampanV3,
      p3: SampanV3,
      ref: SampanV3,
      u0: [number, number],
      u1: [number, number],
      u2: [number, number],
      u3: [number, number],
    ): void => {
      const ax = p1[0] - p0[0];
      const ay = p1[1] - p0[1];
      const az = p1[2] - p0[2];
      const bx = p2[0] - p0[0];
      const by = p2[1] - p0[1];
      const bz = p2[2] - p0[2];
      const cx = ay * bz - az * by;
      const cy = az * bx - ax * bz;
      const cz = ax * by - ay * bx;
      const flip = cx * ref[0] + cy * ref[1] + cz * ref[2] < 0;
      const base = pos.length / 3;
      if (!flip) {
        pos.push(...p0, ...p1, ...p2, ...p3);
        uv.push(...u0, ...u1, ...u2, ...u3);
      } else {
        pos.push(...p0, ...p3, ...p2, ...p1);
        uv.push(...u0, ...u3, ...u2, ...u1);
      }
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };

    const finishGeometry = (pos: number[], uv: number[], idx: number[]): THREE.BufferGeometry => {
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geom.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      geom.setIndex(idx);
      geom.computeVertexNormals();
      return geom;
    };

    /** 船壳 / 内衬网格：5 顶点截面（舷缘+ → 折角+ → 龙骨 → 折角- → 舷缘-），外法线朝外。 */
    const buildHullGeometry = (inset: number, reverse: boolean, uScale: number): THREE.BufferGeometry => {
      const pos: number[] = [];
      const uv: number[] = [];
      const idx: number[] = [];
      for (const s of stations) {
        const yOff = inset > 0 ? -0.025 : 0;
        const wg = Math.max(0.02, s.wg - inset);
        const wc = Math.max(0.015, s.wc - inset);
        const yg = s.yg + yOff;
        const yc = s.yc + yOff;
        const yk = s.yk + yOff;
        pos.push(s.x, yg, wg, s.x, yc, wc, s.x, yk, 0, s.x, yc, -wc, s.x, yg, -wg);
        const u = s.x / uScale;
        uv.push(u, 0, u, 0.4, u, 0.58, u, 0.4, u, 0);
      }
      for (let i = 0; i < STATIONS; i += 1) {
        for (let band = 0; band < 4; band += 1) {
          const a = i * 5 + band;
          const b = a + 1;
          const c = (i + 1) * 5 + band;
          const d = c + 1;
          if (!reverse) idx.push(a, b, c, b, d, c);
          else idx.push(a, c, b, b, c, d);
        }
      }
      return finishGeometry(pos, uv, idx);
    };

    const hullMesh = new THREE.Mesh(buildHullGeometry(0, false, 4.6), dockPlank);
    hullMesh.name = 'xizhi-sampan-hull';
    hullMesh.castShadow = true;
    hullMesh.receiveShadow = true;
    boat.add(hullMesh);
    const linerMesh = new THREE.Mesh(buildHullGeometry(0.055, true, 4.6), boatWood);
    linerMesh.name = 'xizhi-sampan-liner';
    linerMesh.castShadow = true;
    linerMesh.receiveShadow = true;
    boat.add(linerMesh);

    // 深色舷缘压条（两舷通长压顶 + 外侧面，跟随舷弧上翘）
    const gunPos: number[] = [];
    const gunUv: number[] = [];
    const gunIdx: number[] = [];
    for (const sgn of [1, -1] as const) {
      for (let i = 0; i < STATIONS; i += 1) {
        const a = stations[i]!;
        const b = stations[i + 1]!;
        const capOut = 0.05;
        const capIn = 0.095;
        const capH = 0.035;
        const yA = a.yg + capH;
        const yB = b.yg + capH;
        const zOutA = sgn * (a.wg + capOut);
        const zOutB = sgn * (b.wg + capOut);
        const zInA = sgn * (a.wg - capIn);
        const zInB = sgn * (b.wg - capIn);
        appendQuad(
          gunPos,
          gunUv,
          gunIdx,
          [a.x, yA, zInA],
          [a.x, yA, zOutA],
          [b.x, yB, zOutB],
          [b.x, yB, zInB],
          [0, 1, 0],
          [a.x / 3, 0.1],
          [a.x / 3, 0.16],
          [b.x / 3, 0.16],
          [b.x / 3, 0.1],
        );
        appendQuad(
          gunPos,
          gunUv,
          gunIdx,
          [a.x, a.yg - 0.1, zOutA],
          [b.x, b.yg - 0.1, zOutB],
          [b.x, yB, zOutB],
          [a.x, yA, zOutA],
          [0, 0, sgn],
          [a.x / 3, 0.16],
          [b.x / 3, 0.16],
          [b.x / 3, 0.26],
          [a.x / 3, 0.26],
        );
      }
    }
    const gunMesh = new THREE.Mesh(finishGeometry(gunPos, gunUv, gunIdx), boatGunwale);
    gunMesh.name = 'xizhi-sampan-gunwale';
    gunMesh.castShadow = true;
    gunMesh.receiveShadow = true;
    boat.add(gunMesh);

    // 水线 / 舷侧护舷木带（暖色木条，自水线附近沿舷弧通长）
    const wlPos: number[] = [];
    const wlUv: number[] = [];
    const wlIdx: number[] = [];
    for (const sgn of [1, -1] as const) {
      for (let i = 0; i < STATIONS; i += 1) {
        const a = stations[i]!;
        const b = stations[i + 1]!;
        const mk = (s: HullStation, f: number): SampanV3 => {
          const z = s.wg + (s.wc - s.wg) * f;
          const y = s.yg + (s.yc - s.yg) * f;
          return [s.x, y, sgn * (z + 0.022)];
        };
        appendQuad(
          wlPos,
          wlUv,
          wlIdx,
          mk(a, 0.78),
          mk(b, 0.78),
          mk(b, 0.9),
          mk(a, 0.9),
          [0, 0, sgn],
          [a.x / 3, 0.2],
          [b.x / 3, 0.2],
          [b.x / 3, 0.27],
          [a.x / 3, 0.27],
        );
      }
    }
    const wlMesh = new THREE.Mesh(finishGeometry(wlPos, wlUv, wlIdx), boatWood);
    wlMesh.name = 'xizhi-sampan-waterline';
    wlMesh.castShadow = true;
    wlMesh.receiveShadow = true;
    boat.add(wlMesh);

    // 船艏 / 船艉封板（深色木）
    addBox(boat, boatGunwale, 0.16, 0.78, 0.14, half - 0.04, 0.2, 0);
    addBox(boat, boatGunwale, 0.14, 0.74, 0.14, -half + 0.04, 0.12, 0);
    // 内舱底板 + 船艏小平台 + 横坐板
    addBox(boat, boatWood, L * 0.54, 0.045, 0.62, -0.08, 0.09, 0);
    addBox(boat, boatWood, 0.42, 0.045, 0.66, half - 0.52, 0.4, 0);
    const thwartXs = kind === 'wupeng' ? [-0.92, 0.5, 1.05] : [-0.86, 0.12, 0.92];
    const thwartDepth = kind === 'wupeng' ? 1.0 : 0.92;
    for (const tx of thwartXs) {
      addBox(boat, boatWood, 0.24, 0.055, thwartDepth, tx, 0.33, 0);
    }

    /** 半椭圆拱形竹 / 帆布棚：壳面 + 两端封板 + 竹篾拱肋（全部复用既有材质桶）。 */
    const addArchedCanopy = (
      x0: number,
      x1: number,
      archA: number,
      archB: number,
      baseY: number,
      shellMat: THREE.Material,
      ribCount: number,
    ): void => {
      const ARCH_STEPS = 10;
      const X_STEPS = 6;
      const cabPos: number[] = [];
      const cabUv: number[] = [];
      const cabIdx: number[] = [];
      for (let xi = 0; xi <= X_STEPS; xi += 1) {
        const cx = x0 + ((x1 - x0) * xi) / X_STEPS;
        for (let k = 0; k <= ARCH_STEPS; k += 1) {
          const th = Math.PI * (k / ARCH_STEPS);
          cabPos.push(cx, baseY + archB * Math.sin(th), -archA * Math.cos(th));
          cabUv.push((cx - x0) / 2.2, k / ARCH_STEPS);
        }
      }
      for (let xi = 0; xi < X_STEPS; xi += 1) {
        for (let k = 0; k < ARCH_STEPS; k += 1) {
          const a = xi * (ARCH_STEPS + 1) + k;
          const b = a + 1;
          const c = a + ARCH_STEPS + 1;
          const d = c + 1;
          cabIdx.push(a, b, c, b, d, c);
        }
      }
      const cabMesh = new THREE.Mesh(finishGeometry(cabPos, cabUv, cabIdx), shellMat);
      cabMesh.name = 'xizhi-sampan-canopy';
      cabMesh.castShadow = true;
      cabMesh.receiveShadow = true;
      boat.add(cabMesh);
      // 两端半椭圆封板（按端面法线 ±X 自动校正绕序）
      const capPos: number[] = [];
      for (const [cxEnd, nx] of [
        [x0, -1],
        [x1, 1],
      ] as const) {
        for (let k = 0; k < ARCH_STEPS; k += 1) {
          const th0 = (Math.PI * k) / ARCH_STEPS;
          const th1 = (Math.PI * (k + 1)) / ARCH_STEPS;
          const c: SampanV3 = [cxEnd, baseY, 0];
          const p0: SampanV3 = [cxEnd, baseY + archB * Math.sin(th0), -archA * Math.cos(th0)];
          const p1: SampanV3 = [cxEnd, baseY + archB * Math.sin(th1), -archA * Math.cos(th1)];
          const e1y = p0[1] - c[1];
          const e1z = p0[2] - c[2];
          const e2y = p1[1] - c[1];
          const e2z = p1[2] - c[2];
          const cxSign = e1y * e2z - e1z * e2y;
          if (cxSign * nx >= 0) capPos.push(...c, ...p0, ...p1);
          else capPos.push(...c, ...p1, ...p0);
        }
      }
      const capGeo = new THREE.BufferGeometry();
      capGeo.setAttribute('position', new THREE.Float32BufferAttribute(capPos, 3));
      capGeo.computeVertexNormals();
      const capMesh = new THREE.Mesh(capGeo, boatGunwale);
      capMesh.name = 'xizhi-sampan-canopy-cap';
      capMesh.castShadow = true;
      capMesh.receiveShadow = true;
      boat.add(capMesh);
      // 竹篾拱肋（沿棚面等距拱弧，小方木段逐段贴合半椭圆）
      const ribItems: InstancedBoxItem[] = [];
      const RIB_ARC_STEPS = 8;
      for (let r = 0; r < ribCount; r += 1) {
        const rx = x0 + ((x1 - x0) * r) / Math.max(1, ribCount - 1);
        for (let k = 0; k < RIB_ARC_STEPS; k += 1) {
          const th0 = (Math.PI * k) / RIB_ARC_STEPS;
          const th1 = (Math.PI * (k + 1)) / RIB_ARC_STEPS;
          const th = (th0 + th1) / 2;
          const y0 = archB * Math.sin(th0);
          const z0 = -archA * Math.cos(th0);
          const y1 = archB * Math.sin(th1);
          const z1 = -archA * Math.cos(th1);
          const nyRaw = Math.sin(th) / archB;
          const nzRaw = -Math.cos(th) / archA;
          const nLen = Math.hypot(nyRaw, nzRaw) || 1;
          const ny = nyRaw / nLen;
          const nz = nzRaw / nLen;
          ribItems.push({
            w: 0.075,
            h: 0.052,
            d: Math.hypot(y1 - y0, z1 - z0) + 0.035,
            x: rx,
            y: baseY + archB * Math.sin(th) + ny * 0.012,
            z: -archA * Math.cos(th) + nz * 0.012,
            rx: Math.atan2(nz, ny),
          });
        }
      }
      addInstancedBoxes(boat, boatWood, ribItems);
    };

    if (kind === 'wupeng') {
      // 乌篷：深色竹编半椭圆长篷（覆盖船中舱，两端留出船艏 / 船艉操作位）
      addArchedCanopy(-1.05, 0.82, 0.56, 0.72, 0.4, boatGunwale, 5);
    } else {
      // 敞篷渔船：船艉较矮的竹席 / 帆布遮阳棚 + 鱼篓
      addArchedCanopy(-1.12, -0.12, 0.5, 0.44, 0.38, boatCanvasShade, 3);
      addCylinder(boat, boatCanvasShade, 0.16, 0.2, 0.24, 0.9, 0.42, 0.18, 8);
      addCylinder(boat, boatCanvasShade, 0.13, 0.16, 0.2, 0.62, 0.42, -0.26, 8);
    }

    // 木桨（桨杆 + 桨叶 + 握把，斜搭船舷 / 平放舱内）
    const addOar = (ox: number, oy: number, oz: number, oarYaw: number, oarTilt: number): void => {
      const oar = new THREE.Group();
      oar.position.set(ox, oy, oz);
      oar.rotation.set(0, oarYaw, oarTilt);
      boat.add(oar);
      addBox(oar, boatWood, 2.2, 0.055, 0.075, 0, -0.0275, 0);
      addBox(oar, boatWood, 0.62, 0.04, 0.18, 1.33, -0.02, 0);
      addBox(oar, boatGunwale, 0.12, 0.075, 0.1, -1.12, -0.0375, 0);
    };
    if (kind === 'wupeng') {
      addOar(-half + 0.55, 0.56, 0.44, 0.16, -0.15);
      addOar(-0.15, 0.49, -0.3, -0.08, 0.05);
    } else {
      addOar(-0.7, 0.55, 0.46, 0.34, -0.18);
      addOar(0.42, 0.46, -0.28, -0.22, 0.06);
    }

    // 船艏系缆桩 + 盘绳（暖麻色盘绳，船艏平台 / 坐板各一盘）
    addCylinder(boat, boatGunwale, 0.055, 0.072, 0.5, half - 0.52, 0.445, 0, 8);
    const coilGeo = new THREE.TorusGeometry(0.15, 0.034, 5, 12);
    const coilPositions: Array<[number, number, number]> =
      kind === 'wupeng'
        ? [
            [half - 0.78, 0.49, 0.02],
            [-0.92, 0.42, 0.08],
          ]
        : [
            [half - 0.78, 0.49, 0.02],
            [-0.3, 0.17, 0.05],
          ];
    for (let c = 0; c < coilPositions.length; c += 1) {
      const [cx, cy, cz] = coilPositions[c]!;
      const coil = new THREE.Mesh(coilGeo, boatCanvasShade);
      coil.rotation.x = Math.PI / 2;
      coil.position.set(cx, cy + c * 0.016, cz);
      coil.castShadow = true;
      coil.receiveShadow = true;
      boat.add(coil);
    }

    // 水中小木桩 + 缆绳（从船艏系缆桩拉至右舷侧小桩，避开桥墩）
    const toBridgeLocal = (bx: number, bz: number): [number, number] => {
      const c = Math.cos(yaw);
      const s = Math.sin(yaw);
      return [x + (bx * c + bz * s) * scale, z + (-bx * s + bz * c) * scale];
    };
    const [stakeX, stakeZ] = toBridgeLocal(half + 1.25, 0.7);
    addCylinder(bridge, boatWood, 0.06, 0.078, 1.28, stakeX, WATER_Y - 0.62, stakeZ, 8);
    addCylinder(bridge, boatWood, 0.085, 0.085, 0.06, stakeX, WATER_Y + 0.58, stakeZ, 8);
    const [ropeAx, ropeAz] = toBridgeLocal(half - 0.52, 0);
    const ropeAY = WATER_Y + 0.9 * scale;
    const ropeBY = WATER_Y + 0.56;
    const rd = new THREE.Vector3(stakeX - ropeAx, ropeBY - ropeAY, stakeZ - ropeAz);
    const ropeLen = rd.length();
    if (ropeLen > 0.1) {
      const rope = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, ropeLen, 5, 1, true), boatWood);
      rope.position.set((ropeAx + stakeX) / 2, (ropeAY + ropeBY) / 2, (ropeAz + stakeZ) / 2);
      rope.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), rd.normalize());
      rope.castShadow = true;
      rope.receiveShadow = true;
      bridge.add(rope);
    }
  }

  /* ---------------- 碰撞线段：仅外侧石材栏板（车行道/非机动车道完全畅通） ---------------- */
  for (const side of [-1, 1] as const) {
    const o = side * BALUSTRADE_OFFSET;
    for (let i = 0; i < railFrames.length - 1; i++) {
      const a = railFrames[i]!;
      const b = railFrames[i + 1]!;
      const ax = a.x + a.nx * o + X_SHIFT;
      const az = a.z + a.nz * o;
      const bx = b.x + b.nx * o + X_SHIFT;
      const bz = b.z + b.nz * o;
      colliders.push(segment(ax, az, bx, bz));
    }
  }

  return finishLandmark(group, colliders, '湖陵二路西支河主桥', 'landmark-xizhi-river-bridge');
}

/** Unused reference kept for tree-shaking clarity (exact IR peak). */
export const XIZHI_BRIDGE_PEAK_M = RISE;
