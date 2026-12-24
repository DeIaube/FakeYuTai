/**
 * 鱼台县城街道资产工厂 —— 活态行人系统（Living County-Town Pedestrians）
 *
 * 为县城核心街道补充「生活气息」：140 名行人沿真实人行道 / 河堤步道 / 广场与
 * 商圈前广场漫步，全部压在 **1 个 InstancedMesh / 1 个 Draw Call** 内：
 *
 *  - **真实步行路径提取**：从 City IR 读取 `湖陵二路`、`鱼新一路`、`三贤路`、`古亭老街`
 *    的 `roads.centerline`，按 `halfWidth + 1.8~2.65 m`（始终位于人行道内、绝不进入
 *    机动车道）向两侧偏移；`西支河` 由 `water.railing_chains` 沿河岸栏杆向陆侧内退 1.5 m
 *    形成河堤步道；`孝贤广场`（x∈[15,95], z∈[-45,45]）与 `人民商场` 前广场/周边步行街
 *    （`road_class === 'pedestrian'`）各有独立环线/横穿步道；所有路径按其它机动车道
 *    车行道做裁剪，路口处自然断开，避免行人站在横穿马路车行道里。
 *  - **高程**：人行道 `y = +0.15 m`（与路面工程一致）、广场 `y = +0.36 m`；桥梁
 *    依 `centerline_y`（或调用方传入的 `sampleY(x, z)` 甲板高程采样器）平滑抬升。
 *  - **角色几何**：程序化低模写实人形（约 1.71 m 高，约 520 三角面）：按真实人体比例
 *    缩放的头/颈/肩/腰/胯、圆润肩线与 5 边四肢、可选前臂露肤（夏季短袖，约 58%）、
 *    夏日连衣裙（约 22%，裙身取主衣色 + 裸露小腿）、长裤或短裤色下装、鞋、
 *    可选购物袋（约 25%）与遮阳伞（约 16%，圆顶伞面带伞里）。
 *    衣服主色走 `InstancedMesh.setColorAt`（县城夏季日常低饱和色板：雾蓝短袖、石板蓝
 *    polo、鼠尾草绿上衣、亚麻砂色衬衫、陶土色上衣……），下装与随身道具走额外实例
 *    属性 `aCloth2` / `aGear`；肤色 / 发色色板索引打包在 `aCloth2.w`（skinIdx +
 *    hairIdx * 8），着色器用 `uPedSkin` / `uPedHair` uniform 数组取色（自然黑、深棕、
 *    栗棕、灰黑、花白；白皙到晒黑），不额外占用顶点属性槽位。
 *  - **GPU 步态动画**：`aPhase`（相位）+ `aStride`（角频率/摆幅）+ `aFlags` 实例属性 +
 *    `uPedTime` uniform，在 `onBeforeCompile` 顶点着色器中完成双腿摆胯/屈膝（smoothstep
 *    平滑屈伸）、与同侧腿反相的摆臂 + 肘部微屈（袖口顶部带肩部软权重）、二倍频重心
 *    起伏、上身反向扭转、裙摆摆动与道具随动；暂停时摆幅平滑归零，无需逐帧重建几何
 *    或骨骼矩阵。深度材质同步注入相同动画，阴影随步态摆动。
 *  - **行为**：步速 1.0–1.5 m/s（河堤/广场/商圈略有步速差异），开放路径端点平滑转身
 *    （先减速停步、原地转向再折返），在商铺街/广场/商圈随机短暂停留。
 *  - 全部随机由 `seed` 确定性驱动，与 `applyDirectionalHeightFog` 的 `onBeforeCompile`
 *    链式补丁完全兼容。
 *
 * 坐标约定：+X = 东，+Y = 上，+Z = 南；本地模型朝向 +Z，`rotation.y = atan2(dx, dz)`
 * 使行人面向行进方向。
 */
import * as THREE from 'three';
import type {
  CityIR,
  LandmarkRecord,
  RoadRecord,
  WaterRecord,
} from '../ir/schema';
import { applyDirectionalHeightFog, getDefaultFogUniforms } from '../materials';

type RGB = [number, number, number];
type Tint4 = [number, number, number, number];
type P2 = [number, number];

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const _tmpColor = new THREE.Color();
const _tmpPos = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _tmpScale = new THREE.Vector3();
const _tmpMat = new THREE.Matrix4();

/** sRGB hex → 线性工作空间 RGB（与 Three 顶点色/实例色管线一致） */
function rgb(hex: number): RGB {
  _tmpColor.setHex(hex);
  return [_tmpColor.r, _tmpColor.g, _tmpColor.b];
}

function colorWithJitter(hex: number, jitter: number): RGB {
  _tmpColor.setHex(hex);
  return [
    clamp(_tmpColor.r * jitter, 0, 1),
    clamp(_tmpColor.g * jitter, 0, 1),
    clamp(_tmpColor.b * jitter, 0, 1),
  ];
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

// ===========================================================================
// 公共类型
// ===========================================================================

export interface PedestrianSystemOptions {
  /** 行人数（默认 140，最高 400）。 */
  count?: number;
  /** 可选材质雾化补丁回调，如 `(mat) => applyDirectionalHeightFog(mat, fogUniforms)`。 */
  patchFog?: (mat: THREE.Material) => void;
  /**
   * 可选甲板/地面高程采样器（米，相对 y=0，如桥梁引坡 +1.5 m）。返回值叠加在
   * 人行道/广场/河堤表面高度之上；与 `centerline_y` 取较大值，平整路面返回 0 即可。
   */
  sampleY?: (x: number, z: number) => number;
  /** 确定性随机种子（默认 0x5eed1e5）。 */
  seed?: number;
  /** 是否投射阴影（默认 true；深度材质带同步步态动画）。 */
  castShadow?: boolean;
  /** 是否接收阴影（默认 true）。 */
  receiveShadow?: boolean;
}

export interface PedestrianSystemStats {
  /** 实际放置的行人数。 */
  count: number;
  /** 提取到的步行路径段数。 */
  paths: number;
  /** 步行路径总长度（米）。 */
  pathLengthM: number;
  /** 单人几何三角面数。 */
  triangles: number;
  /** 主 pass Draw Call 数（恒为 1 或 0）。 */
  drawCalls: number;
  /** 按场景分区的行人数。 */
  byZone: Record<string, number>;
}

export interface PedestrianSystemResult {
  group: THREE.Group;
  count: number;
  stats: PedestrianSystemStats;
  /** 推进行人位置与 GPU 步态时间（秒）。 */
  update(dt: number, elapsedSec: number): void;
  /** 释放几何、材质与深度材质。 */
  dispose(): void;
}

// ===========================================================================
// 常量：表面高度 / 色板 / 路径参数
// ===========================================================================

const DEFAULT_WALKER_COUNT = 140;
const DEFAULT_SEED = 0x5eed1e5;

/** 人行道 / 河堤顶面高度（与 roadBuilder CURB_HEIGHT_M、waterBuilder BANK_TOP_Y 一致）。 */
const SIDEWALK_Y = 0.15;
/** 孝贤广场铺装顶面高度（地标平台三级铺装总高）。 */
const PLAZA_DECK_Y = 0.36;
/** 孝贤广场可步行区域（任务书给定范围）。 */
const PLAZA_RECT = { minX: 15, maxX: 95, minZ: -45, maxZ: 45 };

const PATH_SAMPLE_STEP_M = 2.0;
const MIN_PATH_LENGTH_M = 14;
const CARRIAGE_MARGIN_M = 0.45;

/** 目标街道人行道参数（curbOffset 从路缘起算，恒在 +1.8..+3.0 m 内）。 */
interface TargetRoadSpec {
  match: string;
  weight: number;
  curbOffset: number;
  laneHalf: number;
}

const TARGET_ROADS: readonly TargetRoadSpec[] = [
  { match: '湖陵二路', weight: 1.5, curbOffset: 2.3, laneHalf: 0.32 },
  { match: '鱼新一路', weight: 1.15, curbOffset: 2.0, laneHalf: 0.2 },
  { match: '古亭老街', weight: 1.0, curbOffset: 2.0, laneHalf: 0.2 },
  { match: '三贤路', weight: 0.55, curbOffset: 1.95, laneHalf: 0.1 },
];

/** 行活动热点：长路径上的初始落点会向这些区域聚集，保证核心片区行人密度自然。 */
interface ActivityAnchor {
  x: number;
  z: number;
  radius: number;
}

const DEFAULT_ANCHORS: readonly ActivityAnchor[] = [
  { x: 55, z: 0, radius: 150 }, // 孝贤广场
  { x: 14.6, z: 197.5, radius: 120 }, // 湖陵二路西支河主桥
  { x: 50, z: 652, radius: 110 }, // 湖陵二路 × 鱼新一路口
  { x: 480.18, z: 741.07, radius: 130 }, // 人民商场 / 飞跃时代广场
  { x: 90, z: 325, radius: 120 }, // 古亭老街西段
  { x: 360, z: 455, radius: 140 }, // 古亭老街中段
];

/**
 * 上衣 / 短袖 / polo / 连衣裙主色：2021-07 鲁西南县城实景街拍校准（`/tmp/w12-sv-12/`
 * 孝贤大道 / 湖陵二路 / 建设路 z=3 实景）：7 月正午多云强散射光下，县城居民以浅色
 * 短袖 / 浅色 polo / 米白亚麻衬衫为主，配少量中灰蓝、鼠尾草绿、豆沙粉等低饱和色。
 * 全数夹在 ≤ 0xD2（210）：比 W11 整体提亮一档贴近实景，同时远离 0xF4 白爆阈值。
 */
const CLOTHING_PRIMARY: readonly number[] = [
  0x9fb4c4, // 浅雾蓝短袖
  0x6d8496, // 石板蓝 polo
  0xa9bba0, // 浅鼠尾草绿上衣
  0xd2c6ae, // 浅亚麻米白衬衫
  0xc7b89d, // 暖石色 T 恤
  0x8f9e7e, // 橄榄绿 polo
  0xb98278, // 陶土/珊瑚色上衣
  0x7d92a8, // 牛仔蓝衬衫
  0xa598b0, // 灰紫上衣
  0xcec3b0, // 燕麦色针织短袖
  0x6c7a82, // 炭青 T 恤
  0xb2a184, // 卡其 polo
  0xc2989a, // 豆沙粉上衣（呼应实景粉色电动车罩 / 遮阳伞）
  0x8a7460, // 咖啡色亚麻衬衫
  0x8ea8a2, // 浅灰绿短袖
  0xa4866a, // 驼色上衣
  0x76866d, // 田野绿 T 恤
  0xbab3a8, // 浅暖灰短袖
  0xa88074, // 轻锈红上衣
  0x7c94a8, // 钢蓝上衣
];

/** 下装（长裤 / 七分裤 / 短裤）色板：实景以黑色 / 藏青 / 深炭灰长裤为主，少量浅灰卡其。 */
const CLOTHING_SECONDARY: readonly number[] = [
  0x34455a, // 深石板蓝
  0x3f4348, // 炭黑灰
  0x2f3136, // 石墨黑
  0x8f846d, // 卡其
  0x64705c, // 灰绿
  0x4c6580, // 牛仔蓝
  0x5c4a3a, // 深棕
  0x9a9284, // 浅石灰长裤
  0x3a4a42, // 墨绿灰
  0x4f4148, // 梅子灰
  0x6a5a4a, // 灰褐
  0x3c4a58, // 灰蓝
];

/** 购物袋 / 挎包（帆布 / 牛皮纸 / 深色皮革）颜色（无漂白帆布，避免日照过曝）。 */
const BAG_COLORS: readonly number[] = [
  0xb3a487, 0x9c7a6e, 0x7e8a72, 0x5f7080, 0xc2b69c, 0x7a5347,
];

/**
 * 遮阳伞伞面颜色：实景 7 月县城多见玫粉 / 淡紫 / 天蓝 / 薄荷等粉彩防晒伞
 * （配少量米白、深灰、雾蓝），最高 0xD0（208）不泛白。
 */
const UMBRELLA_COLORS: readonly number[] = [
  0xc9949b, 0xb8a9c8, 0x9fb8cf, 0xa6c4b5, 0xd0c3a6, 0x5d626a, 0x7c94ab,
];

/** 肤色色板（白皙暖调 → 小麦 → 晒黑）与出现权重（最高 0xE0，避免强光高光漂白）。 */
const SKIN_TONES: readonly number[] = [
  0xdcb392, 0xd3a785, 0xcc9b79, 0xc28e6b, 0xb37f5f, 0xe0bb9b,
];
const SKIN_TONE_WEIGHTS: readonly number[] = [0.22, 0.28, 0.22, 0.13, 0.07, 0.08];

/** 发色色板（自然黑 / 深棕黑 / 栗棕 / 暖棕 / 灰黑 / 花白）与出现权重（深发色占绝对多数）。 */
const HAIR_TONES: readonly number[] = [
  0x1c1917, 0x2b2420, 0x3d2c22, 0x523c2c, 0x5c5550, 0x8f8a84,
];
const HAIR_TONE_WEIGHTS: readonly number[] = [0.38, 0.26, 0.16, 0.1, 0.07, 0.03];

/** 线性工作空间肤色 / 发色 uniform 数组（着色器按实例打包索引取值，避免额外顶点属性）。 */
function linearToneVectors(hexes: readonly number[]): THREE.Vector3[] {
  return hexes.map((hex) => {
    const c = rgb(hex);
    return new THREE.Vector3(c[0], c[1], c[2]);
  });
}
const SKIN_TONE_UNIFORM: THREE.Vector3[] = linearToneVectors(SKIN_TONES);
const HAIR_TONE_UNIFORM: THREE.Vector3[] = linearToneVectors(HAIR_TONES);

const ZERO_TINT: Tint4 = [0, 0, 0, 0];
const TINT_PRIMARY: Tint4 = [1, 0, 0, 0];
const TINT_SECONDARY: Tint4 = [0, 1, 0, 0];
const TINT_GEAR: Tint4 = [0, 0, 1, 0];

// ===========================================================================
// 路径数据结构与 IR 提取
// ===========================================================================

export type PedestrianZone =
  | 'sidewalk'
  | 'riverside'
  | 'plaza'
  | 'mall'
  | 'pedestrian_street';

interface PathPoint {
  x: number;
  y: number;
  z: number;
}

interface WalkPath {
  id: string;
  zone: PedestrianZone;
  closed: boolean;
  /** 本地表面高度（人行道 0.15 / 广场 0.36）。 */
  baseY: number;
  /** 步道内横向微偏移幅度（米）。 */
  laneHalf: number;
  speedScale: number;
  pauseLikelihood: number;
  weight: number;
  length: number;
  sampleCount: number;
  segStep: number;
  xs: Float32Array;
  zs: Float32Array;
  ys: Float32Array;
  tx: Float32Array;
  tz: Float32Array;
  hotspots: number[];
}

interface PathOptions {
  id: string;
  zone: PedestrianZone;
  closed: boolean;
  baseY: number;
  laneHalf: number;
  speedScale: number;
  pauseLikelihood: number;
  weightMultiplier: number;
}

interface PathSample {
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
}

const _pathSample: PathSample = { x: 0, y: 0, z: 0, tx: 1, tz: 0 };

const NON_MOTOR_CLASSES = new Set([
  'pedestrian',
  'footway',
  'path',
  'cycleway',
  'steps',
]);

interface CarriagewaySeg {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  half: number;
  roadId: string;
}

function cellKey(cx: number, cz: number): number {
  return (cx + 4096) * 8192 + (cz + 4096);
}

function distPointSegSq(
  x: number,
  z: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  let t = lenSq > 1e-12 ? ((x - ax) * dx + (z - az) * dz) / lenSq : 0;
  t = clamp(t, 0, 1);
  const cx = ax + dx * t;
  const cz = az + dz * t;
  return (x - cx) * (x - cx) + (z - cz) * (z - cz);
}

/** 机动车车行道空间索引：确保行人不落在任何车行道内（含路口横穿段）。 */
class CarriagewayIndex {
  private readonly cellSize = 40;
  private readonly cells = new Map<number, CarriagewaySeg[]>();
  private segCount = 0;

  addRoad(road: RoadRecord): void {
    if (!road || typeof road !== 'object') return;
    if (road.road_class && NON_MOTOR_CLASSES.has(road.road_class)) return;
    const width = Number(road.width_m);
    if (!Number.isFinite(width) || width <= 0.5) return;
    const half = width * 0.5;
    const pts = Array.isArray(road.centerline) ? road.centerline : [];
    const roadId = typeof road.id === 'string' ? road.id : '';
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (!a || !b) continue;
      const ax = Number(a[0]);
      const az = Number(a[1]);
      const bx = Number(b[0]);
      const bz = Number(b[1]);
      if (
        !Number.isFinite(ax) ||
        !Number.isFinite(az) ||
        !Number.isFinite(bx) ||
        !Number.isFinite(bz)
      ) {
        continue;
      }
      if (Math.hypot(bx - ax, bz - az) < 1e-3) continue;
      this.insert({ ax, az, bx, bz, half, roadId });
      this.segCount++;
    }
  }

  private insert(seg: CarriagewaySeg): void {
    const cs = this.cellSize;
    const pad = seg.half + 1.2;
    const x0 = Math.floor((Math.min(seg.ax, seg.bx) - pad) / cs);
    const x1 = Math.floor((Math.max(seg.ax, seg.bx) + pad) / cs);
    const z0 = Math.floor((Math.min(seg.az, seg.bz) - pad) / cs);
    const z1 = Math.floor((Math.max(seg.az, seg.bz) + pad) / cs);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = cellKey(cx, cz);
        let list = this.cells.get(key);
        if (!list) {
          list = [];
          this.cells.set(key, list);
        }
        list.push(seg);
      }
    }
  }

  contains(
    x: number,
    z: number,
    margin: number,
    skipRoadId: string | null = null,
  ): boolean {
    if (this.segCount === 0) return false;
    const cs = this.cellSize;
    const list = this.cells.get(cellKey(Math.floor(x / cs), Math.floor(z / cs)));
    if (!list) return false;
    for (const seg of list) {
      if (skipRoadId && seg.roadId === skipRoadId) continue;
      if (distPointSegSq(x, z, seg.ax, seg.az, seg.bx, seg.bz) <= (seg.half + margin) * (seg.half + margin)) {
        return true;
      }
    }
    return false;
  }
}

/** 射线法点在多边形内判定（+X 东、+Z 南平面）。 */
function pointInPolygon(x: number, z: number, ring: readonly P2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const pi = ring[i];
    const pj = ring[j];
    if (!pi || !pj) continue;
    const xi = pi[0];
    const zi = pi[1];
    const xj = pj[0];
    const zj = pj[1];
    const intersect =
      zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function readPolyline(raw: unknown): PathPoint[] {
  const out: PathPoint[] = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const x = Number(item[0]);
    const z = Number(item[1]);
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    const prev = out[out.length - 1];
    if (prev && Math.hypot(prev.x - x, prev.z - z) < 0.05) continue;
    out.push({ x, y: 0, z });
  }
  return out;
}

function readRing(raw: unknown): P2[] | null {
  if (!Array.isArray(raw) || raw.length < 3) return null;
  const ring: P2[] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const x = Number(item[0]);
    const z = Number(item[1]);
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    ring.push([x, z]);
  }
  return ring.length >= 3 ? ring : null;
}

/** 读取道路中心线及逐顶点高程（`centerline_y` 与 `centerline` 一一对齐）。 */
function readRoadCenterline(road: RoadRecord, includeElevation: boolean): PathPoint[] {
  const cl = Array.isArray(road.centerline) ? road.centerline : [];
  const ys = Array.isArray(road.centerline_y) ? road.centerline_y : null;
  const aligned = !!ys && ys.length === cl.length;
  const out: PathPoint[] = [];
  for (let i = 0; i < cl.length; i++) {
    const p = cl[i];
    if (!p) continue;
    const x = Number(p[0]);
    const z = Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    const prev = out[out.length - 1];
    if (prev && Math.hypot(prev.x - x, prev.z - z) < 0.05) continue;
    let y = 0;
    if (includeElevation && aligned && ys) {
      const yy = Number(ys[i]);
      if (Number.isFinite(yy)) y = clamp(yy, 0, 12);
    }
    out.push({ x, y, z });
  }
  return out;
}

/**
 * 沿折线法向偏移（右侧法向 n = (-tz, tx)），拐点采用斜接（miter）并限幅，
 * 保留逐顶点 y 高程。
 */
function offsetPolyline(points: readonly PathPoint[], lateral: number): PathPoint[] {
  const n = points.length;
  if (n < 2) return points.map((p) => ({ ...p }));
  const segNx: number[] = [];
  const segNz: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) {
      segNx.push(1);
      segNz.push(0);
    } else {
      segNx.push(-dz / len);
      segNz.push(dx / len);
    }
  }
  const out: PathPoint[] = [];
  for (let i = 0; i < n; i++) {
    const ia = Math.max(0, i - 1);
    const ib = Math.min(n - 2, i);
    let nx = segNx[ia]! + segNx[ib]!;
    let nz = segNz[ia]! + segNz[ib]!;
    const nl = Math.hypot(nx, nz);
    if (nl < 1e-6) {
      nx = segNx[ib]!;
      nz = segNz[ib]!;
    } else {
      nx /= nl;
      nz /= nl;
    }
    const dot = Math.max(0.45, nx * segNx[ib]! + nz * segNz[ib]!);
    const miter = Math.min(1.8, 1 / dot);
    const p = points[i]!;
    out.push({
      x: p.x + nx * lateral * miter,
      y: p.y,
      z: p.z + nz * lateral * miter,
    });
  }
  return out;
}

function polylineLength(points: readonly PathPoint[]): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    len += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.z - points[i - 1]!.z);
  }
  return len;
}

/**
 * 对已偏移路径做 1.5 m 加密并按车行道净空裁剪：落在任意机动车道内的采样点被剔除，
 * 因此路口/横穿路段自然断开；保留 ≥ MIN_PATH_LENGTH_M 的连续段。
 */
function densifyAndClip(
  points: readonly PathPoint[],
  index: CarriagewayIndex,
  skipRoadId: string | null,
  margin: number = CARRIAGE_MARGIN_M,
): PathPoint[][] {
  if (points.length < 2) return [];
  const dense: PathPoint[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const segLen = Math.hypot(b.x - a.x, b.z - a.z);
    const steps = Math.max(1, Math.ceil(segLen / 1.5));
    for (let k = 0; k < steps; k++) {
      const t = k / steps;
      dense.push({
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
        z: a.z + (b.z - a.z) * t,
      });
    }
  }
  dense.push({ ...points[points.length - 1]! });

  const runs: PathPoint[][] = [];
  let current: PathPoint[] = [];
  const flush = (): void => {
    if (current.length >= 2 && polylineLength(current) >= MIN_PATH_LENGTH_M) runs.push(current);
    current = [];
  };
  for (const p of dense) {
    if (index.contains(p.x, p.z, margin, skipRoadId)) {
      flush();
      continue;
    }
    const last = current[current.length - 1];
    if (last && Math.hypot(last.x - p.x, last.z - p.z) < 0.25) continue;
    current.push(p);
  }
  flush();
  return runs;
}

/** 将折线按固定 2 m 步长重采样为运行时采样表（含法向切线）。 */
function resampleAndBuildPath(
  polyline: readonly PathPoint[],
  options: PathOptions,
): WalkPath | null {
  if (polyline.length < 2) return null;
  const src: PathPoint[] = [];
  for (const p of polyline) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.z) || !Number.isFinite(p.y)) continue;
    const last = src[src.length - 1];
    if (last && Math.hypot(last.x - p.x, last.z - p.z) < 0.05) continue;
    src.push({ x: p.x, y: p.y, z: p.z });
  }
  if (src.length < 2) return null;
  if (options.closed) {
    const first = src[0]!;
    const last = src[src.length - 1]!;
    if (Math.hypot(first.x - last.x, first.z - last.z) < 0.15) src.pop();
    if (src.length < 2) return null;
  }

  const ext: PathPoint[] = options.closed
    ? [...src, { x: src[0]!.x, y: src[0]!.y, z: src[0]!.z }]
    : src;
  const cum: number[] = [0];
  for (let i = 1; i < ext.length; i++) {
    const a = ext[i - 1]!;
    const b = ext[i]!;
    cum.push(cum[i - 1]! + Math.hypot(b.x - a.x, b.z - a.z));
  }
  const length = cum[cum.length - 1]!;
  if (!Number.isFinite(length) || length < MIN_PATH_LENGTH_M) return null;

  const sampleCount = options.closed
    ? Math.max(8, Math.round(length / PATH_SAMPLE_STEP_M))
    : Math.max(2, Math.ceil(length / PATH_SAMPLE_STEP_M) + 1);
  const segStep = length / (options.closed ? sampleCount : sampleCount - 1);

  const xs = new Float32Array(sampleCount);
  const zs = new Float32Array(sampleCount);
  const ys = new Float32Array(sampleCount);
  const tx = new Float32Array(sampleCount);
  const tz = new Float32Array(sampleCount);

  let seg = 0;
  for (let k = 0; k < sampleCount; k++) {
    const s = k * segStep;
    while (seg < ext.length - 2 && cum[seg + 1]! < s) seg++;
    const a = ext[seg]!;
    const b = ext[seg + 1]!;
    const segLen = cum[seg + 1]! - cum[seg]!;
    const t = segLen > 1e-9 ? clamp((s - cum[seg]!) / segLen, 0, 1) : 0;
    xs[k] = a.x + (b.x - a.x) * t;
    ys[k] = a.y + (b.y - a.y) * t;
    zs[k] = a.z + (b.z - a.z) * t;
  }

  for (let k = 0; k < sampleCount; k++) {
    const prev = options.closed
      ? (k - 1 + sampleCount) % sampleCount
      : Math.max(0, k - 1);
    const next = options.closed
      ? (k + 1) % sampleCount
      : Math.min(sampleCount - 1, k + 1);
    let dx = xs[next]! - xs[prev]!;
    let dz = zs[next]! - zs[prev]!;
    let l = Math.hypot(dx, dz);
    if (!(l > 1e-6)) {
      dx = 1;
      dz = 0;
      l = 1;
    }
    tx[k] = dx / l;
    tz[k] = dz / l;
  }

  return {
    id: options.id,
    zone: options.zone,
    closed: options.closed,
    baseY: options.baseY,
    laneHalf: options.laneHalf,
    speedScale: options.speedScale,
    pauseLikelihood: options.pauseLikelihood,
    weight: length * options.weightMultiplier,
    length,
    sampleCount,
    segStep,
    xs,
    zs,
    ys,
    tx,
    tz,
    hotspots: [],
  };
}

function samplePathAt(path: WalkPath, sRaw: number): PathSample {
  let s = sRaw;
  if (path.closed) {
    s = s % path.length;
    if (s < 0) s += path.length;
  } else {
    s = clamp(s, 0, path.length);
  }
  const f = s / path.segStep;
  const i0raw = Math.floor(f);
  const t = f - i0raw;
  let i0: number;
  let i1: number;
  if (path.closed) {
    i0 = ((i0raw % path.sampleCount) + path.sampleCount) % path.sampleCount;
    i1 = (i0 + 1) % path.sampleCount;
  } else {
    i0 = Math.min(Math.max(i0raw, 0), path.sampleCount - 1);
    i1 = Math.min(i0 + 1, path.sampleCount - 1);
  }
  const out = _pathSample;
  const x0 = path.xs[i0]!;
  const x1 = path.xs[i1]!;
  const z0 = path.zs[i0]!;
  const z1 = path.zs[i1]!;
  const y0 = path.ys[i0]!;
  const y1 = path.ys[i1]!;
  out.x = x0 + (x1 - x0) * t;
  out.z = z0 + (z1 - z0) * t;
  out.y = y0 + (y1 - y0) * t;
  let ttx = path.tx[i0]! + (path.tx[i1]! - path.tx[i0]!) * t;
  let ttz = path.tz[i0]! + (path.tz[i1]! - path.tz[i0]!) * t;
  const tl = Math.hypot(ttx, ttz);
  if (tl > 1e-5) {
    ttx /= tl;
    ttz /= tl;
  } else {
    ttx = path.tx[i0]!;
    ttz = path.tz[i0]!;
  }
  out.tx = ttx;
  out.tz = ttz;
  return out;
}

// ---------------------------------------------------------------------------
// 各类步行路径提取
// ---------------------------------------------------------------------------

function findRoadSpec(name: string | null | undefined): TargetRoadSpec | null {
  if (typeof name !== 'string' || name.length === 0) return null;
  for (const spec of TARGET_ROADS) {
    if (name.includes(spec.match)) return spec;
  }
  return null;
}

/** 指定街道两侧人行道（halfWidth + 1.8..2.65 m，人行道高度 +0.15 m）。 */
function buildRoadSidewalks(
  road: RoadRecord,
  spec: TargetRoadSpec,
  cw: CarriagewayIndex,
): WalkPath[] {
  const raw = readRoadCenterline(road, true);
  if (raw.length < 2) return [];
  const widthRaw = Number(road.width_m);
  const halfWidth = clamp(
    Number.isFinite(widthRaw) && widthRaw > 0 ? widthRaw * 0.5 : 3.5,
    1.5,
    24,
  );
  const swRaw = Number(road.sidewalk_w);
  const sidewalkW = Number.isFinite(swRaw) && swRaw > 0 ? swRaw : 3.0;
  // 步道中心保持在整个 [1.8, 3.0] m 人行道带内，同时给行道树/灯杆留出净距
  const maxCurbOffset = Math.max(1.8, Math.min(3.0, sidewalkW - 0.55));
  const curbOffset = clamp(spec.curbOffset, 1.8, maxCurbOffset);
  const laneHalf = Math.max(
    0.04,
    Math.min(spec.laneHalf, curbOffset - 1.8, 3.0 - curbOffset),
  );

  const out: WalkPath[] = [];
  const sides: Array<{ tag: string; lateral: number }> = [
    { tag: 'L', lateral: halfWidth + curbOffset },
    { tag: 'R', lateral: -(halfWidth + curbOffset) },
  ];
  for (const side of sides) {
    const offsetPts = offsetPolyline(raw, side.lateral);
    const runs = densifyAndClip(offsetPts, cw, road.id, CARRIAGE_MARGIN_M);
    for (let i = 0; i < runs.length; i++) {
      const path = resampleAndBuildPath(runs[i]!, {
        id: `${road.id}-${side.tag}-${i}`,
        zone: 'sidewalk',
        closed: false,
        baseY: SIDEWALK_Y,
        laneHalf,
        speedScale: 1.0,
        pauseLikelihood: 0.45,
        weightMultiplier: spec.weight,
      });
      if (path) out.push(path);
    }
  }
  return out;
}

function isXizhiRiverWater(water: WaterRecord): boolean {
  const chains = water.railing_chains;
  if (!Array.isArray(chains) || chains.length === 0) return false;
  const name = typeof water.name === 'string' ? water.name : '';
  return name.includes('西支河') || water.embankment === true;
}

/** 河岸栏杆链的陆侧符号：+1 表示沿 n=(-tz, tx) 偏移为陆地，-1 相反。 */
function chainLandSign(pts: readonly PathPoint[], ring: readonly P2[] | null): number {
  if (!ring || ring.length < 3) return 1;
  let votes = 0;
  const samples = Math.min(pts.length - 1, 6);
  for (let s = 0; s < samples; s++) {
    const i = Math.floor((s / samples) * (pts.length - 1));
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 1e-4) continue;
    const nx = -dz / len;
    const nz = dx / len;
    const mx = (a.x + b.x) * 0.5;
    const mz = (a.z + b.z) * 0.5;
    const leftOut = !pointInPolygon(mx + nx * 2.4, mz + nz * 2.4, ring);
    const rightOut = !pointInPolygon(mx - nx * 2.4, mz - nz * 2.4, ring);
    if (leftOut && !rightOut) votes++;
    else if (rightOut && !leftOut) votes--;
  }
  return votes >= 0 ? 1 : -1;
}

/** 西支河两岸河堤步道：沿 `railing_chains` 向陆侧内退 1.5 m（河堤顶 y=+0.15）。 */
function buildRiverPromenades(water: WaterRecord, cw: CarriagewayIndex): WalkPath[] {
  const chains = water.railing_chains;
  if (!Array.isArray(chains)) return [];
  const ring = readRing(water.polygon);
  const out: WalkPath[] = [];
  let index = 0;
  for (const chainRaw of chains) {
    const pts = readPolyline(chainRaw);
    if (pts.length < 2) continue;
    const sign = chainLandSign(pts, ring);
    const inland = offsetPolyline(pts, sign * 1.5);
    const runs = densifyAndClip(inland, cw, null, 0.35);
    for (const run of runs) {
      const path = resampleAndBuildPath(run, {
        id: `xizhi-river-${index++}`,
        zone: 'riverside',
        closed: false,
        baseY: SIDEWALK_Y,
        laneHalf: 0.32,
        speedScale: 0.82,
        pauseLikelihood: 0.7,
        weightMultiplier: 0.85,
      });
      if (path) out.push(path);
    }
  }
  return out;
}

/** 孝贤广场步道网络：外圈环线 + 两条横向（z=±18）与两条纵向（x=50/86）步道。 */
function buildPlazaPaths(): WalkPath[] {
  const cx = (PLAZA_RECT.minX + PLAZA_RECT.maxX) * 0.5; // 55
  const cz = (PLAZA_RECT.minZ + PLAZA_RECT.maxZ) * 0.5; // 0
  const minX = PLAZA_RECT.minX + 7; // 22
  const maxX = PLAZA_RECT.maxX - 3; // 92
  const minZ = PLAZA_RECT.minZ + 11; // -34
  const maxZ = PLAZA_RECT.maxZ - 11; // 34
  const laneOpts = {
    zone: 'plaza' as const,
    baseY: PLAZA_DECK_Y,
    laneHalf: 0.45,
    speedScale: 0.85,
    pauseLikelihood: 0.85,
    weightMultiplier: 5.5,
  };
  const out: WalkPath[] = [];
  const pt = (x: number, z: number): PathPoint => ({ x, y: 0, z });

  const ring = resampleAndBuildPath(
    [pt(minX, minZ), pt(maxX, minZ), pt(maxX, maxZ), pt(minX, maxZ)],
    {
      ...laneOpts,
      id: 'xiaoxian-plaza-ring',
      closed: true,
    },
  );
  if (ring) out.push(ring);

  const crossZ = [cz - 18, cz + 18];
  for (let i = 0; i < crossZ.length; i++) {
    const z = crossZ[i]!;
    const p = resampleAndBuildPath([pt(minX, z), pt(maxX, z)], {
      ...laneOpts,
      id: `xiaoxian-plaza-cross-${i}`,
      closed: false,
    });
    if (p) out.push(p);
  }
  const laneX = [cx - 5, cx + 31]; // 50, 86（避开中轴雕塑与孝贤阁台基）
  for (let i = 0; i < laneX.length; i++) {
    const x = laneX[i]!;
    const p = resampleAndBuildPath([pt(x, minZ), pt(x, maxZ)], {
      ...laneOpts,
      id: `xiaoxian-plaza-lane-${i}`,
      closed: false,
    });
    if (p) out.push(p);
  }
  return out;
}

/**
 * 人民商场（飞跃时代广场）前广场环线：沿主体建筑（41×28 m、东南角 R=18 m 圆弧）
 * 外扩 3.2 m 闭环绕行，并纳入商圈附近 `pedestrian` 步行街。
 */
function buildMallPaths(
  roads: readonly RoadRecord[],
  landmarks: readonly LandmarkRecord[],
  cw: CarriagewayIndex,
): WalkPath[] {
  const out: WalkPath[] = [];
  let cx = 480.18;
  let cz = 741.07;
  let yaw = 0;
  let found = false;
  for (const lm of landmarks) {
    const id = typeof lm.id === 'string' ? lm.id : '';
    const name = typeof lm.name === 'string' ? lm.name : '';
    if (id === 'renmin_plaza_feiyue_era' || name.includes('人民商场') || name.includes('飞跃时代广场')) {
      const px = Number(lm.position?.[0]);
      const pz = Number(lm.position?.[1]);
      if (Number.isFinite(px) && Number.isFinite(pz)) {
        cx = px;
        cz = pz;
      }
      const yawRaw = Number(lm.yaw_rad);
      if (Number.isFinite(yawRaw)) yaw = yawRaw;
      found = true;
      break;
    }
  }
  if (!found) {
    // 仍尝试在步行街附近生成；无地标时用默认锚点兜底
    cx = 480.18;
    cz = 741.07;
    yaw = 0;
  }

  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const toWorld = (lx: number, lz: number): PathPoint => ({
    x: cx + lx * cosY + lz * sinY,
    y: 0,
    z: cz - lx * sinY + lz * cosY,
  });

  // 主体建筑：x∈[-41,41], z∈[-28,28]，东南转角为圆心 (23,10)、半径 18 的 1/4 圆
  const off = 3.2;
  const hx = 41 + off;
  const hz = 28 + off;
  const arcCx = 23;
  const arcCz = 10;
  const arcR = 18 + off;
  const loopLocal: P2[] = [
    [-hx, -hz],
    [hx, -hz],
    [hx, arcCz],
  ];
  const arcSteps = 6;
  for (let i = 1; i <= arcSteps; i++) {
    const a = (i / arcSteps) * (Math.PI / 2);
    loopLocal.push([arcCx + Math.cos(a) * arcR, arcCz + Math.sin(a) * arcR]);
  }
  loopLocal.push([-hx, hz]);
  const loopPts = loopLocal.map(([lx, lz]) => toWorld(lx, lz));
  const loopPath = resampleAndBuildPath(loopPts, {
    id: 'renmin-mall-forecourt-loop',
    zone: 'mall',
    closed: true,
    baseY: SIDEWALK_Y,
    laneHalf: 0.55,
    speedScale: 0.82,
    pauseLikelihood: 0.9,
    weightMultiplier: 5.5,
  });
  if (loopPath) out.push(loopPath);

  // 商圈周边真实步行街（road_class === 'pedestrian'）
  for (const road of roads) {
    if (road.road_class !== 'pedestrian') continue;
    const raw = readRoadCenterline(road, false);
    if (raw.length < 2) continue;
    let minDistSq = Infinity;
    for (const p of raw) {
      const dx = p.x - cx;
      const dz = p.z - cz;
      const d2 = dx * dx + dz * dz;
      if (d2 < minDistSq) minDistSq = d2;
    }
    if (Math.sqrt(minDistSq) > 140) continue;

    const widthRaw = Number(road.width_m);
    const width = Number.isFinite(widthRaw) && widthRaw > 0 ? widthRaw : 4;
    const laneHalf = clamp(width * 0.22, 0.5, 1.4);
    const runs = densifyAndClip(raw, cw, road.id, 0.3);
    for (let i = 0; i < runs.length; i++) {
      const path = resampleAndBuildPath(runs[i]!, {
        id: `${road.id}-ped-${i}`,
        zone: 'pedestrian_street',
        closed: false,
        baseY: SIDEWALK_Y,
        laneHalf,
        speedScale: 0.9,
        pauseLikelihood: 0.75,
        weightMultiplier: 1.8,
      });
      if (path) out.push(path);
    }
  }
  return out;
}

function buildFallbackPath(): WalkPath | null {
  const pts: PathPoint[] = [
    { x: -22, y: 0, z: -22 },
    { x: 22, y: 0, z: -22 },
    { x: 22, y: 0, z: 22 },
    { x: -22, y: 0, z: 22 },
  ];
  return resampleAndBuildPath(pts, {
    id: 'fallback-loop',
    zone: 'plaza',
    closed: true,
    baseY: SIDEWALK_Y,
    laneHalf: 0.4,
    speedScale: 0.85,
    pauseLikelihood: 0.7,
    weightMultiplier: 1,
  });
}

function buildActivityAnchors(ir: CityIR, landmarks: readonly LandmarkRecord[]): ActivityAnchor[] {
  const anchors = DEFAULT_ANCHORS.map((a) => ({ ...a }));
  for (const lm of landmarks) {
    const id = typeof lm.id === 'string' ? lm.id : '';
    const name = typeof lm.name === 'string' ? lm.name : '';
    const px = Number(lm.position?.[0]);
    const pz = Number(lm.position?.[1]);
    if (!Number.isFinite(px) || !Number.isFinite(pz)) continue;
    if (id === 'huling2_xizhi_bridge' || name.includes('西支河桥')) {
      anchors[1] = { x: px, z: pz, radius: 120 };
    } else if (id === 'renmin_plaza_feiyue_era' || name.includes('人民商场')) {
      anchors[3] = { x: px, z: pz, radius: 130 };
    }
  }
  const intersections = Array.isArray(ir.intersections) ? ir.intersections : [];
  for (const inter of intersections) {
    const name = typeof inter.name === 'string' ? inter.name : '';
    if (name.includes('湖陵二路') && name.includes('鱼新一路')) {
      const px = Number(inter.position?.[0]);
      const pz = Number(inter.position?.[1]);
      if (Number.isFinite(px) && Number.isFinite(pz)) {
        anchors[2] = { x: px, z: pz, radius: 110 };
      }
      break;
    }
  }
  return anchors;
}

function computeHotspots(path: WalkPath, anchors: readonly ActivityAnchor[]): number[] {
  const out: number[] = [];
  for (const anchor of anchors) {
    let bestSq = Infinity;
    let bestIdx = 0;
    for (let i = 0; i < path.sampleCount; i++) {
      const dx = path.xs[i]! - anchor.x;
      const dz = path.zs[i]! - anchor.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestSq) {
        bestSq = d2;
        bestIdx = i;
      }
    }
    if (Math.sqrt(bestSq) <= anchor.radius) out.push(bestIdx * path.segStep);
  }
  return out;
}

function buildWalkPaths(ir: CityIR): WalkPath[] {
  const roads = Array.isArray(ir.roads) ? ir.roads : [];
  const waters = Array.isArray(ir.water) ? ir.water : [];
  const landmarks = Array.isArray(ir.landmarks) ? ir.landmarks : [];
  const cw = new CarriagewayIndex();
  for (const road of roads) cw.addRoad(road);

  const paths: WalkPath[] = [];

  // 1) 指定街道两侧人行道
  for (const road of roads) {
    const spec = findRoadSpec(road.name);
    if (!spec) continue;
    paths.push(...buildRoadSidewalks(road, spec, cw));
  }

  // 2) 西支河河堤步道
  for (const water of waters) {
    if (!isXizhiRiverWater(water)) continue;
    paths.push(...buildRiverPromenades(water, cw));
  }

  // 3) 孝贤广场步道网络
  paths.push(...buildPlazaPaths());

  // 4) 人民商场前广场环线 + 周边步行街
  paths.push(...buildMallPaths(roads, landmarks, cw));

  const anchors = buildActivityAnchors(ir, landmarks);
  for (const path of paths) path.hotspots = computeHotspots(path, anchors);

  if (paths.length === 0) {
    const fallback = buildFallbackPath();
    if (fallback) paths.push(fallback);
  }
  return paths;
}

// ===========================================================================
// 行人几何：程序化写实低模人形（约 1.71 m，约 500 tris）
// ===========================================================================

// 顶点着色器骨架分区编码
// 0..9 为既有运动分区（躯干/腿/臂/伞/手提袋/裙），10..17 为 Wave 11 多形态部件：
// 每一形态部件由实例样式位（aGear.w）在顶点着色器内按需显示 / 折叠为一点，
// 几何仍是单一共享 BufferGeometry（0 新增材质、0 新增 Draw Call）。
const PED_PART_BODY = 0;
const PED_PART_L_THIGH = 1;
const PED_PART_L_SHIN = 2;
const PED_PART_R_THIGH = 3;
const PED_PART_R_SHIN = 4;
const PED_PART_L_ARM = 5;
const PED_PART_R_ARM = 6;
const PED_PART_UMBRELLA = 7;
const PED_PART_BAG = 8;
const PED_PART_SKIRT = 9;
const PED_PART_LONG_HAIR = 10;
const PED_PART_BUN = 11;
const PED_PART_SUNHAT = 12;
const PED_PART_CAP = 13;
const PED_PART_BACKPACK = 14;
const PED_PART_HANDBAG = 15;
const PED_PART_JACKET = 16;
const PED_PART_SHIRT = 17;

const WHITE: RGB = [1, 1, 1];
/**
 * 衣料明暗梯度（线性乘法系数，仅作用于被实例色遮罩的衣片顶点色）：
 * 下摆 / 裤脚压暗、腰胸微提、肩线留亮，让低模人形在日光下有体积过渡，
 * 去掉平涂「黏土人偶」感；数值克制（≥ 0.8），不改变色相与整体明度。
 */
const SHADE_HEM: RGB = [0.82, 0.82, 0.84];
const SHADE_LOW: RGB = [0.9, 0.9, 0.92];
const SHADE_MID: RGB = [0.96, 0.96, 0.97];
const SHADE_COLLAR: RGB = [0.84, 0.84, 0.86];
const EYE_DARK: RGB = rgb(0x2e2622);
const STRAP: RGB = rgb(0x6b5b45);
const METAL_DARK: RGB = rgb(0x4a4c50);
/** 伞里（背光面）灰：线性空间约 sRGB 0.66，避免在强光下泛白。 */
const UMBRELLA_UNDER: RGB = [0.4, 0.4, 0.42];

/**
 * 实例样式编码（打包进 `aGear.w`，不新增顶点属性槽位）：
 *   style = head + bag * 8 + jacket * 32 + shoe * 128 + leg * 512
 *   head   : 0 短发 / 1 及肩长发 / 2 发髻 / 3 草编遮阳帽 / 4 棒球帽
 *   bag    : 0 无 / 1 手提帆布袋 / 2 双肩包 / 3 单肩挎包
 *   jacket : 0 素色上衣 / 1 双色开襟外套（对比前片 + 翻领 + 袖口）/ 2 对比领衬衫（领 + 门襟 + 袖口）
 *   shoe   : 0 深色便鞋 / 1 帆布鞋（浅橡胶底）/ 2 凉鞋（露肤鞋面 + 薄底）
 *   leg    : 0 长裤 / 1 及膝短裤（小腿露肤，仅非裙装）
 */
const STYLE_BAG_STRIDE = 8;
const STYLE_JACKET_STRIDE = 32;
const STYLE_SHOE_STRIDE = 128;
const STYLE_LEG_STRIDE = 512;

function encodeWalkerStyle(
  headStyle: number,
  bagStyle: number,
  jacketStyle: number,
  shoeStyle: number,
  legStyle: number,
): number {
  return (
    headStyle +
    bagStyle * STYLE_BAG_STRIDE +
    jacketStyle * STYLE_JACKET_STRIDE +
    shoeStyle * STYLE_SHOE_STRIDE +
    legStyle * STYLE_LEG_STRIDE
  );
}

/**
 * 从既有 per-walker `rngState` 派生外观样式（独立局部 PRNG，不消耗共享 `rng` 序列、
 * 不改写 walker.rngState）→ 既有步道位置 / 朝向 / 步态 / 身高 / 配色逐字节不变。
 */
function deriveWalkerStyle(
  hasSkirt: boolean,
  hasBag: boolean,
  hasUmbrella: boolean,
  rngState: number,
): number {
  const styleRng = mulberry32((rngState ^ 0x5f356495) >>> 0);
  // 2021-07 实景：7 月正午防晒帽 / 棒球帽比例明显高于长发披肩；女性遮阳草帽更常见。
  const hRoll = styleRng();
  let headStyle: number;
  if (hasSkirt) {
    headStyle = hRoll < 0.4 ? 1 : hRoll < 0.56 ? 2 : hRoll < 0.8 ? 3 : hRoll < 0.86 ? 4 : 0;
  } else {
    headStyle = hRoll < 0.44 ? 0 : hRoll < 0.66 ? 4 : hRoll < 0.8 ? 1 : hRoll < 0.93 ? 3 : hRoll < 0.96 ? 2 : 0;
  }
  // 撑遮阳伞时不再叠戴遮阳帽（避免双层伞影），改用长发 / 短发
  if (hasUmbrella && headStyle === 3) headStyle = hRoll < 0.6 ? 1 : 0;

  // 实用包袋：女性买菜 / 逛街多为单肩斜挎小包，男性以帆布袋 / 双肩包为主。
  let bagStyle = 0;
  if (hasBag) {
    const bRoll = styleRng();
    if (hasSkirt) bagStyle = bRoll < 0.68 ? 3 : bRoll < 0.9 ? 1 : 2;
    else bagStyle = bRoll < 0.35 ? 1 : bRoll < 0.6 ? 2 : 3;
  }

  // 7 月清凉着装：浅色 polo / 对比领短袖衬衫最普遍，开襟薄外套较少。
  let jacketStyle = 0;
  if (!hasSkirt) {
    const jRoll = styleRng();
    jacketStyle = jRoll < 0.45 ? 0 : jRoll < 0.6 ? 1 : 2;
  }

  // 鞋型：帆布 / 网面运动鞋最多，深色便鞋次之，凉鞋较少。
  const sRoll = styleRng();
  const shoeStyle = sRoll < 0.34 ? 0 : sRoll < 0.86 ? 1 : 2;

  let legStyle = 0;
  if (!hasSkirt) {
    const lRoll = styleRng();
    if (lRoll < 0.34) legStyle = 1;
  }
  return encodeWalkerStyle(headStyle, bagStyle, jacketStyle, shoeStyle, legStyle);
}

/** 顶点色分区标记（aTint.w）。 */
const TONE_SKIN = 1;
const TONE_HAIR = 2;
const TONE_ARM_LOWER = 3;
const TONE_SOLE = 4;
const TONE_SHOE_UPPER = 5;
const TONE_CUFF = 6;
const TONE_HAT = 7;
const TINT_SKIN: Tint4 = [0, 0, 0, TONE_SKIN];
const TINT_HAIR: Tint4 = [0, 0, 0, TONE_HAIR];
const TINT_ARM_LOWER: Tint4 = [0, 0, 0, TONE_ARM_LOWER];
const TINT_SOLE: Tint4 = [0, 0, 0, TONE_SOLE];
const TINT_SHOE_UPPER: Tint4 = [0, 0, 0, TONE_SHOE_UPPER];
const TINT_CUFF: Tint4 = [0, 0, 0, TONE_CUFF];
const TINT_HAT: Tint4 = [0, 0, 0, TONE_HAT];

interface LoftRing {
  y: number;
  /** 半宽（X 方向） */
  hw: number;
  /** 半深（Z 方向） */
  hd: number;
  cx?: number;
  cz?: number;
  color: RGB;
  tint?: Tint4;
}

class PedestrianBuilder {
  private readonly pos: number[] = [];
  private readonly nor: number[] = [];
  private readonly col: number[] = [];
  private readonly tint: number[] = [];
  private readonly part: number[] = [];
  private readonly idx: number[] = [];

  get triangleCount(): number {
    return this.idx.length / 3;
  }

  private vertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    color: RGB,
    part: number,
    tint: Tint4,
  ): number {
    const index = this.pos.length / 3;
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.col.push(color[0], color[1], color[2]);
    this.tint.push(tint[0], tint[1], tint[2], tint[3]);
    this.part.push(part);
    return index;
  }

  /** 椭圆截面放样；rings 必须自下而上排列。 */
  addLoft(
    rings: readonly LoftRing[],
    sides: number,
    part: number,
    caps: { top?: boolean; bottom?: boolean } = {},
  ): void {
    const ringCount = rings.length;
    if (ringCount < 2 || sides < 3) return;
    const rows: number[][] = [];
    for (let i = 0; i < ringCount; i++) {
      const r = rings[i]!;
      const prev = rings[Math.max(0, i - 1)]!;
      const next = rings[Math.min(ringCount - 1, i + 1)]!;
      const spanY = next.y - prev.y;
      const invSpan = Math.abs(spanY) > 1e-6 ? 1 / spanY : 0;
      const dhw = (next.hw - prev.hw) * invSpan;
      const dhd = (next.hd - prev.hd) * invSpan;
      const cx = r.cx ?? 0;
      const cz = r.cz ?? 0;
      const tint = r.tint ?? ZERO_TINT;
      const row: number[] = [];
      for (let j = 0; j < sides; j++) {
        const a = (j / sides) * Math.PI * 2;
        const sa = Math.sin(a);
        const ca = Math.cos(a);
        const x = cx + r.hw * sa;
        const z = cz + r.hd * ca;
        const nx = r.hd * sa;
        const ny = -(r.hd * dhw * sa * sa + r.hw * dhd * ca * ca);
        const nz = r.hw * ca;
        const l = Math.hypot(nx, ny, nz) || 1;
        row.push(
          this.vertex(x, r.y, z, nx / l, ny / l, nz / l, r.color, part, tint),
        );
      }
      rows.push(row);
    }
    for (let i = 0; i < ringCount - 1; i++) {
      const lower = rows[i]!;
      const upper = rows[i + 1]!;
      for (let j = 0; j < sides; j++) {
        const j1 = (j + 1) % sides;
        const a = lower[j]!;
        const b = lower[j1]!;
        const c = upper[j1]!;
        const d = upper[j]!;
        this.idx.push(a, b, c, a, c, d);
      }
    }
    if (caps.bottom) this.addCap(rings[0]!, sides, part, -1);
    if (caps.top) this.addCap(rings[ringCount - 1]!, sides, part, 1);
  }

  private addCap(ring: LoftRing, sides: number, part: number, dir: 1 | -1): void {
    const cx = ring.cx ?? 0;
    const cz = ring.cz ?? 0;
    const tint = ring.tint ?? ZERO_TINT;
    const rim: number[] = [];
    for (let j = 0; j < sides; j++) {
      const a = (j / sides) * Math.PI * 2;
      rim.push(
        this.vertex(
          cx + ring.hw * Math.sin(a),
          ring.y,
          cz + ring.hd * Math.cos(a),
          0,
          dir,
          0,
          ring.color,
          part,
          tint,
        ),
      );
    }
    for (let j = 1; j < sides - 1; j++) {
      if (dir === 1) this.idx.push(rim[0]!, rim[j]!, rim[j + 1]!);
      else this.idx.push(rim[0]!, rim[j + 1]!, rim[j]!);
    }
  }

  addBox(
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    color: RGB,
    part: number,
    tint: Tint4 = ZERO_TINT,
    opts: { top?: boolean; bottom?: boolean } = {},
  ): void {
    const hx = sx * 0.5;
    const hy = sy * 0.5;
    const hz = sz * 0.5;
    const faces: Array<{
      n: [number, number, number];
      corners: Array<[number, number, number]>;
    }> = [
      { n: [0, 0, 1], corners: [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]] },
      { n: [0, 0, -1], corners: [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]] },
      { n: [1, 0, 0], corners: [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]] },
      { n: [-1, 0, 0], corners: [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]] },
      { n: [0, 1, 0], corners: [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]] },
      { n: [0, -1, 0], corners: [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]] },
    ];
    for (const face of faces) {
      if (face.n[1] === 1 && opts.top === false) continue;
      if (face.n[1] === -1 && opts.bottom === false) continue;
      const base = this.pos.length / 3;
      for (const c of face.corners) {
        this.vertex(cx + c[0], cy + c[1], cz + c[2], face.n[0], face.n[1], face.n[2], color, part, tint);
      }
      this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }

  /** 平面四边形（按给定顶点顺序 a→b→c→d 逆时针朝向正面）。 */
  addQuad(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
    color: RGB,
    part: number,
    tint: Tint4 = ZERO_TINT,
  ): void {
    const e1x = b[0] - a[0];
    const e1y = b[1] - a[1];
    const e1z = b[2] - a[2];
    const e2x = c[0] - a[0];
    const e2y = c[1] - a[1];
    const e2z = c[2] - a[2];
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    const base = this.pos.length / 3;
    for (const p of [a, d, c, b]) {
      this.vertex(p[0], p[1], p[2], nx, ny, nz, color, part, tint);
    }
    this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  /** 细圆杆（三棱柱），用于伞杆。 */
  addTube(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    radius: number,
    sides: number,
    color: RGB,
    part: number,
    tint: Tint4 = ZERO_TINT,
  ): void {
    let dx = bx - ax;
    let dy = by - ay;
    let dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (!(len > 1e-5)) return;
    dx /= len;
    dy /= len;
    dz /= len;
    let rx = 0;
    let ry = 1;
    let rz = 0;
    if (Math.abs(dy) > 0.92) {
      rx = 1;
      ry = 0;
      rz = 0;
    }
    let s1x = dy * rz - dz * ry;
    let s1y = dz * rx - dx * rz;
    let s1z = dx * ry - dy * rx;
    const l1 = Math.hypot(s1x, s1y, s1z) || 1;
    s1x /= l1;
    s1y /= l1;
    s1z /= l1;
    let s2x = dy * s1z - dz * s1y;
    let s2y = dz * s1x - dx * s1z;
    let s2z = dx * s1y - dy * s1x;
    const l2 = Math.hypot(s2x, s2y, s2z) || 1;
    s2x /= l2;
    s2y /= l2;
    s2z /= l2;
    const start: number[] = [];
    const end: number[] = [];
    for (let j = 0; j < sides; j++) {
      const a = (j / sides) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const ox = s1x * ca + s2x * sa;
      const oy = s1y * ca + s2y * sa;
      const oz = s1z * ca + s2z * sa;
      start.push(this.vertex(ax + ox * radius, ay + oy * radius, az + oz * radius, ox, oy, oz, color, part, tint));
      end.push(this.vertex(bx + ox * radius, by + oy * radius, bz + oz * radius, ox, oy, oz, color, part, tint));
    }
    for (let j = 0; j < sides; j++) {
      const j1 = (j + 1) % sides;
      const a = start[j]!;
      const b = start[j1]!;
      const c = end[j1]!;
      const d = end[j]!;
      this.idx.push(a, b, c, a, c, d);
    }
  }

  /** 遮阳伞伞面：两段折线圆顶（伞尖-中圈-伞沿）+ 深色伞里（双面可见）。 */
  addCanopy(
    hubX: number,
    hubY: number,
    hubZ: number,
    rimY: number,
    radius: number,
    sides: number,
    topColor: RGB,
    underColor: RGB,
    part: number,
    tint: Tint4,
  ): void {
    const apex = this.vertex(hubX, hubY, hubZ, 0, 1, 0, topColor, part, tint);
    const midColor: RGB = [topColor[0] * 0.97, topColor[1] * 0.97, topColor[2] * 0.97];
    const rimColor: RGB = [topColor[0] * 0.9, topColor[1] * 0.9, topColor[2] * 0.9];
    const midR = radius * 0.52;
    const midY = rimY + (hubY - rimY) * 0.68;
    const midRim: number[] = [];
    const topRim: number[] = [];
    for (let j = 0; j < sides; j++) {
      const a = (j / sides) * Math.PI * 2;
      const sa = Math.sin(a);
      const ca = Math.cos(a);
      midRim.push(
        this.vertex(hubX + sa * midR, midY, hubZ + ca * midR, sa * 0.34, 0.94, ca * 0.34, midColor, part, tint),
      );
      topRim.push(
        this.vertex(hubX + sa * radius, rimY, hubZ + ca * radius, sa * 0.5, 0.86, ca * 0.5, rimColor, part, tint),
      );
    }
    for (let j = 0; j < sides; j++) {
      const j1 = (j + 1) % sides;
      this.idx.push(apex, midRim[j]!, midRim[j1]!);
      this.idx.push(midRim[j]!, topRim[j]!, topRim[j1]!);
      this.idx.push(midRim[j]!, topRim[j1]!, midRim[j1]!);
    }

    const underCenter = this.vertex(hubX, rimY + 0.05, hubZ, 0, -1, 0, underColor, part, tint);
    const underRim: number[] = [];
    const r2 = radius * 0.97;
    for (let j = 0; j < sides; j++) {
      const a = (j / sides) * Math.PI * 2;
      const sa = Math.sin(a);
      const ca = Math.cos(a);
      let nx = sa * 0.3;
      let ny = -0.95;
      let nz = ca * 0.3;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l;
      ny /= l;
      nz /= l;
      underRim.push(
        this.vertex(hubX + sa * r2, rimY - 0.005, hubZ + ca * r2, nx, ny, nz, underColor, part, tint),
      );
    }
    for (let j = 0; j < sides; j++) {
      const j1 = (j + 1) % sides;
      this.idx.push(underCenter, underRim[j1]!, underRim[j]!);
    }
  }

  /**
   * 环形扁片（遮阳帽檐等）：顶面 (+Y) / 底面 (-Y) 独立法线与绕序，
   * FrontSide 材质下从上方、平视、下仰均不露洞。
   */
  addAnnulus(
    cx: number,
    cy: number,
    cz: number,
    innerHw: number,
    innerHd: number,
    outerHw: number,
    outerHd: number,
    sides: number,
    topColor: RGB,
    bottomColor: RGB,
    part: number,
    tint: Tint4,
  ): void {
    const build = (color: RGB, ny: number, flip: boolean): void => {
      const inner: number[] = [];
      const outer: number[] = [];
      for (let j = 0; j < sides; j++) {
        const a = (j / sides) * Math.PI * 2;
        const sa = Math.sin(a);
        const ca = Math.cos(a);
        inner.push(
          this.vertex(cx + sa * innerHw, cy, cz + ca * innerHd, sa * 0.16, ny, ca * 0.16, color, part, tint),
        );
        outer.push(
          this.vertex(
            cx + sa * outerHw,
            cy - 0.012,
            cz + ca * outerHd,
            sa * 0.3,
            ny * 0.94,
            ca * 0.3,
            color,
            part,
            tint,
          ),
        );
      }
      for (let j = 0; j < sides; j++) {
        const j1 = (j + 1) % sides;
        if (flip) {
          this.idx.push(inner[j]!, outer[j1]!, outer[j]!, inner[j]!, inner[j1]!, outer[j1]!);
        } else {
          this.idx.push(inner[j]!, outer[j]!, outer[j1]!, inner[j]!, outer[j1]!, inner[j1]!);
        }
      }
    };
    build(topColor, 1, false);
    build(bottomColor, -1, true);
  }

  toGeometry(): THREE.BufferGeometry {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geom.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geom.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geom.setAttribute('aTint', new THREE.Float32BufferAttribute(this.tint, 4));
    geom.setAttribute('aPart', new THREE.Float32BufferAttribute(this.part, 1));
    geom.setIndex(this.idx);
    return geom;
  }
}

/** 构建共享人形几何（本地原点在双脚中点地面，面向 +Z，总高约 1.71 m）。 */
function buildPedestrianGeometry(): { geometry: THREE.BufferGeometry; triangles: number } {
  const b = new PedestrianBuilder();

  // 躯干放样截面表（与下方躯干 / 裙装环一致），用于生成贴体饰片（翻领 / 门襟 / 外套前片）
  const torsoSections: ReadonlyArray<readonly [number, number, number]> = [
    [0.83, 0.168, 0.116],
    [1.0, 0.15, 0.104],
    [1.2, 0.172, 0.118],
    [1.37, 0.192, 0.108],
    [1.412, 0.128, 0.088],
    [1.452, 0.072, 0.06],
  ];
  const torsoRingAt = (y: number): { hw: number; hd: number } => {
    const first = torsoSections[0]!;
    const last = torsoSections[torsoSections.length - 1]!;
    if (y <= first[0]) return { hw: first[1], hd: first[2] };
    if (y >= last[0]) return { hw: last[1], hd: last[2] };
    for (let i = 0; i < torsoSections.length - 1; i++) {
      const a = torsoSections[i]!;
      const bSec = torsoSections[i + 1]!;
      if (y <= bSec[0]) {
        const t = (y - a[0]) / (bSec[0] - a[0]);
        return { hw: a[1] + (bSec[1] - a[1]) * t, hd: a[2] + (bSec[2] - a[2]) * t };
      }
    }
    return { hw: last[1], hd: last[2] };
  };
  /** 躯干正面椭圆表面上的点（外推 push 米，保证饰片不没入躯干）。 */
  const torsoFrontPoint = (y: number, x: number, push: number): [number, number, number] => {
    const ring = torsoRingAt(y);
    const u = clamp(x / ring.hw, -0.94, 0.94);
    const z = ring.hd * Math.sqrt(1 - u * u);
    return [x, y, z + push];
  };
  /** 贴体前片：窄列 + 分段横梁，避免弦线切进躯干椭圆。 */
  const addTorsoPanel = (
    x0: number,
    x1: number,
    ys: readonly number[],
    push: number,
    color: RGB,
    part: number,
    tint: Tint4,
  ): void => {
    for (let r = 0; r < ys.length - 1; r++) {
      const yb = ys[r]!;
      const yt = ys[r + 1]!;
      b.addQuad(
        torsoFrontPoint(yb, x0, push),
        torsoFrontPoint(yb, x1, push),
        torsoFrontPoint(yt, x1, push),
        torsoFrontPoint(yt, x0, push),
        color,
        part,
        tint,
      );
    }
  };

  // 躯干 / 上衣（8 边放样：胯-腰-胸-肩-斜方肌-领口；主色由 instanceColor 决定；
  // 顶点色带由下摆到肩线的微弱明暗梯度，打破人偶式平涂）
  b.addLoft(
    [
      { y: 0.83, hw: 0.168, hd: 0.116, color: SHADE_HEM, tint: TINT_PRIMARY },
      { y: 1.0, hw: 0.15, hd: 0.104, color: SHADE_LOW, tint: TINT_PRIMARY },
      { y: 1.2, hw: 0.172, hd: 0.118, color: SHADE_MID, tint: TINT_PRIMARY },
      { y: 1.37, hw: 0.192, hd: 0.108, color: WHITE, tint: TINT_PRIMARY },
      { y: 1.412, hw: 0.128, hd: 0.088, color: SHADE_MID, tint: TINT_PRIMARY },
      { y: 1.452, hw: 0.072, hd: 0.06, color: SHADE_COLLAR, tint: TINT_PRIMARY },
    ],
    8,
    PED_PART_BODY,
  );

  // 领口罗纹（略高于肩线的一圈小立领，近景下区分 T 恤领口 / 颈部，避免光滑卵石轮廓）
  b.addLoft(
    [
      { y: 1.448, hw: 0.082, hd: 0.074, color: SHADE_COLLAR, tint: TINT_PRIMARY },
      { y: 1.474, hw: 0.066, hd: 0.06, color: SHADE_LOW, tint: TINT_PRIMARY },
    ],
    8,
    PED_PART_BODY,
  );

  // ── Wave 11 双色上衣 / 衬衫饰片（按 aGear.w jacketStyle 显示） ──
  // 双色开襟外套（part 16，jacketStyle 1）：左右对比前片 + V 形翻领（取对比下装色 aCloth2）
  for (const side of [1, -1] as const) {
    const xInnerA = side * 0.056;
    const xInnerB = side * 0.1;
    const xOuter = side * 0.15;
    addTorsoPanel(
      Math.min(xInnerA, xInnerB),
      Math.max(xInnerA, xInnerB),
      [0.86, 1.0, 1.2, 1.38],
      0.006,
      SHADE_LOW,
      PED_PART_JACKET,
      TINT_SECONDARY,
    );
    addTorsoPanel(
      Math.min(xInnerB, xOuter),
      Math.max(xInnerB, xOuter),
      [0.86, 1.0, 1.2, 1.38],
      0.005,
      SHADE_MID,
      PED_PART_JACKET,
      TINT_SECONDARY,
    );
    // 翻领：自颈侧斜向胸口的分叉领条
    const lTopIn = torsoFrontPoint(1.41, side * 0.024, 0.011);
    const lTopOut = torsoFrontPoint(1.4, side * 0.074, 0.011);
    const lBotOut = torsoFrontPoint(1.26, side * 0.062, 0.01);
    const lBotIn = torsoFrontPoint(1.27, side * 0.014, 0.01);
    if (side > 0) {
      b.addQuad(lBotIn, lBotOut, lTopOut, lTopIn, WHITE, PED_PART_JACKET, TINT_SECONDARY);
    } else {
      b.addQuad(lBotOut, lBotIn, lTopIn, lTopOut, WHITE, PED_PART_JACKET, TINT_SECONDARY);
    }
  }
  // 对比领衬衫（part 17，jacketStyle 2）：对比色翻领 + 居中门襟条
  b.addLoft(
    [
      { y: 1.438, hw: 0.094, hd: 0.082, color: SHADE_LOW, tint: TINT_SECONDARY },
      { y: 1.492, hw: 0.068, hd: 0.058, color: WHITE, tint: TINT_SECONDARY },
    ],
    8,
    PED_PART_SHIRT,
  );
  addTorsoPanel(
    -0.014,
    0.014,
    [0.86, 1.0, 1.2, 1.37, 1.43],
    0.005,
    SHADE_MID,
    PED_PART_SHIRT,
    TINT_SECONDARY,
  );

  // 颈部（肤色由实例色板 aCloth2.w 决定）
  b.addLoft(
    [
      { y: 1.415, hw: 0.05, hd: 0.052, color: WHITE, tint: TINT_SKIN },
      { y: 1.505, hw: 0.046, hd: 0.05, color: WHITE, tint: TINT_SKIN },
    ],
    6,
    PED_PART_BODY,
  );

  // 头部（8 边放样：颌-颊-额；顶面被头发覆盖）
  b.addLoft(
    [
      { y: 1.49, hw: 0.046, hd: 0.052, cz: 0.012, color: WHITE, tint: TINT_SKIN },
      { y: 1.565, hw: 0.074, hd: 0.085, cz: 0.006, color: WHITE, tint: TINT_SKIN },
      { y: 1.645, hw: 0.079, hd: 0.086, cz: 0.0, color: WHITE, tint: TINT_SKIN },
      { y: 1.695, hw: 0.045, hd: 0.052, cz: -0.002, color: WHITE, tint: TINT_SKIN },
    ],
    8,
    PED_PART_BODY,
  );
  // 双耳（贴颅侧薄盒，侧面轮廓不再是一颗光滑卵石）
  for (const side of [1, -1] as const) {
    b.addBox(
      side * 0.079,
      1.592,
      0.004,
      0.016,
      0.042,
      0.026,
      WHITE,
      PED_PART_BODY,
      TINT_SKIN,
      { top: false, bottom: false },
    );
  }
  // 鼻梁（小体积侧面轮廓，避免正面完全平板）
  b.addBox(0, 1.585, 0.092, 0.022, 0.042, 0.03, WHITE, PED_PART_BODY, TINT_SKIN);
  // 眼窝暗部：贴合面部椭圆曲率的小四边形（每眼 2 三角），远看为眉眼下沉的
  // 自然阴影，消除空白「人偶脸」；深棕顶点色（aTint.w = 0）不受肤色遮罩影响
  const headRingAt = (y: number): { hw: number; hd: number; cz: number } => {
    const t = clamp((y - 1.565) / (1.645 - 1.565), 0, 1);
    return {
      hw: 0.074 + (0.079 - 0.074) * t,
      hd: 0.085 + (0.086 - 0.085) * t,
      cz: 0.006 - 0.006 * t,
    };
  };
  const eyePoint = (
    y: number,
    a: number,
    ring: { hw: number; hd: number; cz: number },
  ): [number, number, number] => {
    const sa = Math.sin(a);
    const ca = Math.cos(a);
    let nx = sa / ring.hw;
    let nz = ca / ring.hd;
    const nl = Math.hypot(nx, nz) || 1;
    nx /= nl;
    nz /= nl;
    return [ring.hw * sa + nx * 0.0025, y, ring.cz + ring.hd * ca + nz * 0.0025];
  };
  for (const side of [1, -1] as const) {
    const aLeft = side > 0 ? 0.24 : -0.6;
    const aRight = side > 0 ? 0.6 : -0.24;
    const bot = headRingAt(1.596);
    const top = headRingAt(1.612);
    b.addQuad(
      eyePoint(1.596, aLeft, bot),
      eyePoint(1.596, aRight, bot),
      eyePoint(1.612, aRight, top),
      eyePoint(1.612, aLeft, top),
      EYE_DARK,
      PED_PART_BODY,
    );
  }

  // 头发（贴合颅顶 / 后脑，前额发际线自然露出面部）
  b.addLoft(
    [
      { y: 1.545, hw: 0.073, hd: 0.074, cz: -0.022, color: WHITE, tint: TINT_HAIR },
      { y: 1.6, hw: 0.085, hd: 0.09, cz: -0.024, color: WHITE, tint: TINT_HAIR },
      { y: 1.668, hw: 0.081, hd: 0.09, cz: -0.008, color: WHITE, tint: TINT_HAIR },
      { y: 1.712, hw: 0.038, hd: 0.05, cz: -0.006, color: WHITE, tint: TINT_HAIR },
    ],
    8,
    PED_PART_BODY,
    { top: true },
  );

  // ── Wave 11 头部多形态（均按 aGear.w headStyle 在着色器内按需显示） ──
  // 及肩长发 / 波波头（part 10，headStyle 1）：覆盖后脑与颈侧的垂发外壳，
  // 正面让出发际线（前沿 z < 0.05 不遮脸）
  b.addLoft(
    [
      { y: 1.45, hw: 0.088, hd: 0.068, cz: -0.05, color: WHITE, tint: TINT_HAIR },
      { y: 1.55, hw: 0.096, hd: 0.084, cz: -0.036, color: WHITE, tint: TINT_HAIR },
      { y: 1.655, hw: 0.09, hd: 0.092, cz: -0.016, color: WHITE, tint: TINT_HAIR },
      { y: 1.72, hw: 0.06, hd: 0.068, cz: -0.008, color: WHITE, tint: TINT_HAIR },
    ],
    8,
    PED_PART_LONG_HAIR,
    { top: true, bottom: true },
  );
  // 发髻（part 11，headStyle 2）：后脑上方的圆发团，高于颅顶形成侧影
  b.addLoft(
    [
      { y: 1.6, hw: 0.034, hd: 0.038, cz: -0.1, color: WHITE, tint: TINT_HAIR },
      { y: 1.64, hw: 0.058, hd: 0.054, cz: -0.112, color: WHITE, tint: TINT_HAIR },
      { y: 1.69, hw: 0.052, hd: 0.048, cz: -0.106, color: WHITE, tint: TINT_HAIR },
      { y: 1.73, hw: 0.026, hd: 0.026, cz: -0.098, color: WHITE, tint: TINT_HAIR },
    ],
    6,
    PED_PART_BUN,
    { top: true, bottom: true },
  );
  // 草编遮阳帽（part 12，headStyle 3）：宽帽檐（双面）+ 帽冠 + 对比缎带
  b.addAnnulus(
    0,
    1.668,
    -0.004,
    0.08,
    0.084,
    0.175,
    0.195,
    12,
    WHITE,
    SHADE_HEM,
    PED_PART_SUNHAT,
    TINT_HAT,
  );
  b.addLoft(
    [
      { y: 1.66, hw: 0.086, hd: 0.09, cz: -0.004, color: SHADE_LOW, tint: TINT_HAT },
      { y: 1.72, hw: 0.082, hd: 0.086, cz: -0.004, color: SHADE_MID, tint: TINT_HAT },
      { y: 1.785, hw: 0.062, hd: 0.066, cz: -0.002, color: WHITE, tint: TINT_HAT },
    ],
    8,
    PED_PART_SUNHAT,
    { top: true },
  );
  b.addLoft(
    [
      { y: 1.672, hw: 0.088, hd: 0.092, cz: -0.004, color: SHADE_LOW, tint: TINT_SECONDARY },
      { y: 1.7, hw: 0.086, hd: 0.09, cz: -0.004, color: SHADE_MID, tint: TINT_SECONDARY },
    ],
    8,
    PED_PART_SUNHAT,
  );
  // 棒球帽（part 13，headStyle 4）：贴合头顶的帽冠 + 前伸帽舌
  b.addLoft(
    [
      { y: 1.635, hw: 0.09, hd: 0.095, cz: -0.008, color: SHADE_LOW, tint: TINT_SECONDARY },
      { y: 1.7, hw: 0.088, hd: 0.092, cz: -0.006, color: SHADE_MID, tint: TINT_SECONDARY },
      { y: 1.762, hw: 0.058, hd: 0.062, cz: -0.002, color: WHITE, tint: TINT_SECONDARY },
    ],
    8,
    PED_PART_CAP,
    { top: true },
  );
  b.addBox(
    0,
    1.645,
    0.142,
    0.15,
    0.018,
    0.13,
    SHADE_LOW,
    PED_PART_CAP,
    TINT_SECONDARY,
  );

  // 双腿（5 边放样）：大腿（part 1/3）、小腿 + 鞋（part 2/4）；+X 为人物左侧
  const legSides: Array<{ side: 1 | -1; thigh: number; shin: number }> = [
    { side: 1, thigh: PED_PART_L_THIGH, shin: PED_PART_L_SHIN },
    { side: -1, thigh: PED_PART_R_THIGH, shin: PED_PART_R_SHIN },
  ];
  for (const leg of legSides) {
    b.addLoft(
      [
        { y: 0.45, hw: 0.052, hd: 0.06, cx: leg.side * 0.085, color: SHADE_LOW, tint: TINT_SECONDARY },
        { y: 0.67, hw: 0.063, hd: 0.073, cx: leg.side * 0.085, color: SHADE_MID, tint: TINT_SECONDARY },
        { y: 0.86, hw: 0.074, hd: 0.085, cx: leg.side * 0.083, color: WHITE, tint: TINT_SECONDARY },
      ],
      5,
      leg.thigh,
    );
    b.addLoft(
      [
        { y: 0.07, hw: 0.032, hd: 0.038, cx: leg.side * 0.088, color: SHADE_HEM, tint: TINT_SECONDARY },
        { y: 0.27, hw: 0.042, hd: 0.05, cx: leg.side * 0.087, color: SHADE_LOW, tint: TINT_SECONDARY },
        // 0.42 环为及膝短裤 / 卷边裤的裤脚边界（着色器按 legStyle 把其下小腿染成肤色）
        { y: 0.42, hw: 0.048, hd: 0.055, cx: leg.side * 0.086, color: SHADE_MID, tint: TINT_SECONDARY },
        { y: 0.48, hw: 0.05, hd: 0.058, cx: leg.side * 0.085, color: SHADE_MID, tint: TINT_SECONDARY },
      ],
      5,
      leg.shin,
    );
    // 两段式鞋：橡胶鞋底（底面精确落在 y = 0.0000）+ 鞋面，按 shoeStyle 着色两色分层
    b.addBox(
      leg.side * 0.088,
      0.014,
      0.036,
      0.094,
      0.028,
      0.252,
      WHITE,
      leg.shin,
      TINT_SOLE,
      { bottom: false },
    );
    b.addBox(
      leg.side * 0.088,
      0.058,
      0.03,
      0.086,
      0.06,
      0.236,
      WHITE,
      leg.shin,
      TINT_SHOE_UPPER,
      { bottom: false },
    );
  }

  // 双臂：上臂袖筒（主衣色）+ 前臂（短袖露肤 / 长袖主衣色）+ 手（肤色）
  const armSides: Array<{ side: 1 | -1; part: number }> = [
    { side: 1, part: PED_PART_L_ARM },
    { side: -1, part: PED_PART_R_ARM },
  ];
  for (const arm of armSides) {
    b.addLoft(
      [
        { y: 1.265, hw: 0.048, hd: 0.054, cx: arm.side * 0.208, cz: 0.01, color: SHADE_LOW, tint: TINT_PRIMARY },
        { y: 1.325, hw: 0.049, hd: 0.057, cx: arm.side * 0.196, cz: 0.005, color: SHADE_MID, tint: TINT_PRIMARY },
        { y: 1.378, hw: 0.047, hd: 0.058, cx: arm.side * 0.17, cz: 0.0, color: WHITE, tint: TINT_PRIMARY },
      ],
      5,
      arm.part,
      { top: true, bottom: true },
    );
    // 袖口饰边环（TONE_CUFF）：双色外套 / 衬衫取对比下装色，素色短袖取主衣色压暗
    b.addLoft(
      [
        { y: 1.255, hw: 0.051, hd: 0.057, cx: arm.side * 0.209, cz: 0.011, color: SHADE_LOW, tint: TINT_CUFF },
        { y: 1.305, hw: 0.052, hd: 0.059, cx: arm.side * 0.204, cz: 0.008, color: SHADE_MID, tint: TINT_CUFF },
      ],
      5,
      arm.part,
    );
    b.addLoft(
      [
        { y: 0.9, hw: 0.027, hd: 0.033, cx: arm.side * 0.218, cz: 0.032, color: WHITE, tint: TINT_ARM_LOWER },
        { y: 1.02, hw: 0.034, hd: 0.04, cx: arm.side * 0.216, cz: 0.022, color: WHITE, tint: TINT_ARM_LOWER },
        { y: 1.15, hw: 0.038, hd: 0.044, cx: arm.side * 0.211, cz: 0.01, color: WHITE, tint: TINT_ARM_LOWER },
        { y: 1.275, hw: 0.041, hd: 0.047, cx: arm.side * 0.21, cz: 0.009, color: WHITE, tint: TINT_ARM_LOWER },
      ],
      5,
      arm.part,
    );
    b.addLoft(
      [
        { y: 0.815, hw: 0.022, hd: 0.038, cx: arm.side * 0.218, cz: 0.04, color: WHITE, tint: TINT_SKIN },
        { y: 0.905, hw: 0.027, hd: 0.034, cx: arm.side * 0.218, cz: 0.032, color: WHITE, tint: TINT_SKIN },
      ],
      5,
      arm.part,
      { bottom: true },
    );
  }

  // 夏日连衣裙（part 9，可选；裙色取主衣色，配裸露小腿；裙摆压暗、腰线提亮）
  b.addLoft(
    [
      { y: 0.5, hw: 0.23, hd: 0.21, color: SHADE_HEM, tint: TINT_SECONDARY },
      { y: 0.78, hw: 0.198, hd: 0.152, color: SHADE_MID, tint: TINT_SECONDARY },
      { y: 1.0, hw: 0.148, hd: 0.106, color: WHITE, tint: TINT_SECONDARY },
    ],
    8,
    PED_PART_SKIRT,
  );

  // 购物袋（part 8，可选）：左手侧帆布袋，随左臂 / 左肘同步摆动（袋底略沉）
  b.addLoft(
    [
      { y: 0.57, hw: 0.045, hd: 0.125, cx: 0.275, cz: 0.03, color: SHADE_HEM, tint: TINT_GEAR },
      { y: 0.83, hw: 0.04, hd: 0.115, cx: 0.268, cz: 0.03, color: WHITE, tint: TINT_GEAR },
    ],
    4,
    PED_PART_BAG,
    { top: true, bottom: true },
  );
  b.addQuad(
    [0.27, 0.825, -0.02],
    [0.24, 0.872, -0.028],
    [0.24, 0.872, 0.055],
    [0.27, 0.825, 0.085],
    STRAP,
    PED_PART_BAG,
  );

  // ── Wave 11 包袋多形态（按 aGear.w bagStyle 显示，均取 aGear 包袋色） ──
  // 双肩包（part 14，bagStyle 2）：贴合后背的圆角包体 + 外袋 + 双肩带
  b.addLoft(
    [
      { y: 0.93, hw: 0.105, hd: 0.062, cz: -0.178, color: SHADE_HEM, tint: TINT_GEAR },
      { y: 1.02, hw: 0.128, hd: 0.082, cz: -0.188, color: SHADE_LOW, tint: TINT_GEAR },
      { y: 1.24, hw: 0.134, hd: 0.084, cz: -0.19, color: SHADE_MID, tint: TINT_GEAR },
      { y: 1.36, hw: 0.112, hd: 0.066, cz: -0.182, color: SHADE_LOW, tint: TINT_GEAR },
    ],
    6,
    PED_PART_BACKPACK,
    { top: true, bottom: true },
  );
  b.addBox(
    0,
    1.08,
    -0.268,
    0.15,
    0.15,
    0.05,
    SHADE_LOW,
    PED_PART_BACKPACK,
    TINT_GEAR,
  );
  for (const side of [1, -1] as const) {
    // 肩带过肩段（贴斜方肌表面，前后端均收在躯干 / 包体轮廓内）
    b.addBox(
      side * 0.092,
      1.42,
      0.0,
      0.03,
      0.022,
      0.15,
      SHADE_HEM,
      PED_PART_BACKPACK,
      TINT_GEAR,
    );
    // 肩带后段：自肩后斜落到包体顶面
    b.addTube(
      side * 0.092,
      1.41,
      -0.075,
      side * 0.085,
      1.31,
      -0.195,
      0.011,
      4,
      SHADE_HEM,
      PED_PART_BACKPACK,
      TINT_GEAR,
    );
  }
  // 单肩斜挎小包（part 15，bagStyle 3）：实景县城女性常见的小号实用挎包，贴近左胯外侧
  b.addLoft(
    [
      { y: 0.74, hw: 0.036, hd: 0.082, cx: 0.3, cz: -0.02, color: SHADE_HEM, tint: TINT_GEAR },
      { y: 0.85, hw: 0.04, hd: 0.092, cx: 0.304, cz: -0.02, color: SHADE_MID, tint: TINT_GEAR },
      { y: 0.97, hw: 0.028, hd: 0.07, cx: 0.298, cz: -0.02, color: WHITE, tint: TINT_GEAR },
    ],
    6,
    PED_PART_HANDBAG,
    { top: true, bottom: true },
  );
  b.addTube(
    0.12,
    1.385,
    -0.068,
    0.296,
    0.975,
    -0.075,
    0.011,
    4,
    STRAP,
    PED_PART_HANDBAG,
  );

  // 遮阳伞（part 7，可选）：右手前举握伞，伞杆自手部锚点斜向上支撑圆顶伞面
  b.addTube(
    -0.218,
    1.1,
    0.43,
    -0.03,
    2.04,
    0.1,
    0.012,
    4,
    METAL_DARK,
    PED_PART_UMBRELLA,
  );
  b.addCanopy(
    -0.03,
    2.06,
    0.1,
    1.92,
    0.56,
    10,
    WHITE,
    UMBRELLA_UNDER,
    PED_PART_UMBRELLA,
    TINT_GEAR,
  );

  return { geometry: b.toGeometry(), triangles: b.triangleCount };
}

// ===========================================================================
// GPU 步态着色器（onBeforeCompile 注入，兼容 applyDirectionalHeightFog）
// ===========================================================================

const PED_VERTEX_COMMON = /* glsl */ `
attribute float aPart;
attribute vec4 aTint;
attribute vec4 aCloth2;
attribute vec4 aGear;
attribute float aPhase;
attribute vec2 aStride;
attribute vec4 aFlags;
uniform float uPedTime;
uniform vec3 uPedSkin[6];
uniform vec3 uPedHair[6];

vec3 yutaiPedRotX( vec3 v, float a ) {
  float c = cos( a );
  float s = sin( a );
  return vec3( v.x, c * v.y - s * v.z, s * v.y + c * v.z );
}
`;

// 替换 #include <color_vertex>：顶点色 × 主衣色(instanceColor) × 下装色 × 道具色
// + 顶点分区（aTint.w）决定皮肤 / 头发 / 短袖前臂 / 鞋底 / 鞋面 / 袖口饰边 / 草编帽
// + 实例样式（aGear.w）决定鞋型、裤长、外套对比色等；连衣裙裙身取主衣色、腿部露肤
const PED_VERTEX_COLOR = /* glsl */ `
{
  vec3 pedColor = vec3( 1.0 );
  #if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )
    pedColor = color.rgb;
  #endif
  vec3 pedCloth = vec3( 1.0 );
  #ifdef USE_INSTANCING_COLOR
    pedCloth = instanceColor.rgb;
  #endif
  pedColor *= mix( vec3( 1.0 ), pedCloth, aTint.x );
  pedColor *= mix( vec3( 1.0 ), aCloth2.rgb, aTint.y );
  pedColor *= mix( vec3( 1.0 ), aGear.rgb, aTint.z );

  // aCloth2.w 打包肤色 / 发色色板索引（skinIdx + hairIdx * 8），按实例取色
  float pedSkinIdx = mod( aCloth2.w, 8.0 );
  float pedHairIdx = floor( aCloth2.w / 8.0 );
  vec3 pedSkin = uPedSkin[ int( pedSkinIdx + 0.5 ) ];
  vec3 pedHair = uPedHair[ int( pedHairIdx + 0.5 ) ];

  // aGear.w 打包外观样式（编码见 JS encodeWalkerStyle）
  float pedStyleRaw = floor( aGear.w + 0.5 );
  float pedJacketStyle = mod( floor( pedStyleRaw / 32.0 ), 4.0 );
  float pedShoeStyle = mod( floor( pedStyleRaw / 128.0 ), 4.0 );
  float pedLegStyle = mod( floor( pedStyleRaw / 512.0 ), 4.0 );

  // aTint.w：1 皮肤 / 2 头发 / 3 前臂（短袖露肤/长袖取衣色）/ 4 鞋底 / 5 鞋面 /
  //          6 袖口饰边 / 7 草编遮阳帽
  if ( aTint.w > 0.5 && aTint.w < 1.5 ) {
    pedColor = pedSkin;
  } else if ( aTint.w > 1.5 && aTint.w < 2.5 ) {
    pedColor = pedHair;
  } else if ( aTint.w > 2.5 && aTint.w < 3.5 ) {
    pedColor = mix( pedCloth, pedSkin, step( 0.5, aFlags.w ) );
  } else if ( aTint.w > 3.5 && aTint.w < 4.5 ) {
    // 鞋底：深色便鞋深橡胶 / 帆布鞋浅橡胶 / 凉鞋薄底
    if ( pedShoeStyle > 1.5 ) {
      pedColor = vec3( 0.07, 0.058, 0.042 );
    } else if ( pedShoeStyle > 0.5 ) {
      pedColor = vec3( 0.44, 0.42, 0.36 );
    } else {
      pedColor = vec3( 0.045, 0.045, 0.05 );
    }
  } else if ( aTint.w > 4.5 && aTint.w < 5.5 ) {
    // 鞋面：深色皮面 / 浅灰褐帆布（实景帆布鞋最多）/ 凉鞋露肤
    if ( pedShoeStyle > 1.5 ) {
      pedColor = pedSkin;
    } else if ( pedShoeStyle > 0.5 ) {
      pedColor = vec3( 0.25, 0.24, 0.22 );
    } else {
      pedColor = vec3( 0.038, 0.04, 0.045 );
    }
  } else if ( aTint.w > 5.5 && aTint.w < 6.5 ) {
    // 袖口饰边：双色外套 / 衬衫取对比下装色，素色短袖取主衣色压暗
    pedColor = mix( pedCloth * 0.9, aCloth2.rgb, step( 0.5, pedJacketStyle ) );
  } else if ( aTint.w > 6.5 && aTint.w < 7.5 ) {
    // 草编遮阳帽：浅麦秆米白与主衣色轻混（实景防晒草帽），保留顶点色明暗梯度
    vec3 pedHatShade = vec3( 1.0 );
    #if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )
      pedHatShade = color.rgb;
    #endif
    pedColor = mix( vec3( 0.52, 0.45, 0.32 ), pedCloth, 0.26 ) * pedHatShade;
  }

  // 夏日连衣裙：裙身用主衣色并保留顶点色明暗梯度（裙摆压暗 / 腰线提亮），
  // 裙下双腿露肤（鞋 aTint.y = 0，保持原色）
  if ( aFlags.x > 0.5 ) {
    if ( aPart > 8.5 && aPart < 9.5 ) {
      vec3 pedSkirtShade = vec3( 1.0 );
      #if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )
        pedSkirtShade = color.rgb;
      #endif
      pedColor = pedCloth * pedSkirtShade;
    } else if ( aPart > 0.5 && aPart < 4.5 && aTint.y > 0.5 ) {
      pedColor = pedSkin;
    }
  } else if ( pedLegStyle > 0.5 ) {
    // 及膝短裤 / 卷边裤：小腿下段露肤（aTint.y 区分裤装与鞋）
    bool pedShinPart = ( aPart > 1.5 && aPart < 2.5 ) || ( aPart > 3.5 && aPart < 4.5 );
    if ( pedShinPart && aTint.y > 0.5 && position.y < 0.43 ) {
      pedColor = pedSkin;
    }
  }
  vColor = vec4( pedColor, 1.0 );
}
`;

// 替换 #include <begin_vertex>：GPU 步态（双腿摆胯/屈膝、反相摆臂 + 肘屈、躯干起伏扭转、
// 道具随动与隐藏折叠；全部使用 C1 连续曲线，避免折点抖动）
const PED_VERTEX_ANIM = /* glsl */ `
#include <begin_vertex>
{
  float pedPart = aPart;
  float pedAmp = aStride.y;
  float pedCycle = uPedTime * aStride.x + aPhase;
  float pedSin = sin( pedCycle );
  float pedUmbrella = step( 0.5, aFlags.z );
  float pedSkirt = step( 0.5, aFlags.x );

  // aGear.w 打包外观样式（编码见 JS encodeWalkerStyle）
  float pedStyleRaw = floor( aGear.w + 0.5 );
  float pedHeadStyle = mod( pedStyleRaw, 8.0 );
  float pedBagStyle = mod( floor( pedStyleRaw / 8.0 ), 4.0 );
  float pedJacketStyle = mod( floor( pedStyleRaw / 32.0 ), 4.0 );

  // 可选 / 多形态部件按样式显隐：隐藏时全部顶点折叠为一点（零面积不可见）
  float pedShow = 1.0;
  vec3 pedFold = vec3( 0.0, 0.96, 0.0 );
  if ( pedPart > 8.5 && pedPart < 9.5 ) {
    pedShow = pedSkirt;
    pedFold = vec3( 0.0, 0.96, 0.0 );
  } else if ( pedPart > 9.5 && pedPart < 10.5 ) {
    pedShow = step( 0.5, pedHeadStyle ) * step( pedHeadStyle, 1.5 );
    pedFold = vec3( 0.0, 1.72, -0.02 );
  } else if ( pedPart > 10.5 && pedPart < 11.5 ) {
    pedShow = step( 1.5, pedHeadStyle ) * step( pedHeadStyle, 2.5 );
    pedFold = vec3( 0.0, 1.72, -0.02 );
  } else if ( pedPart > 11.5 && pedPart < 12.5 ) {
    pedShow = step( 2.5, pedHeadStyle ) * step( pedHeadStyle, 3.5 );
    pedFold = vec3( 0.0, 1.72, -0.02 );
  } else if ( pedPart > 12.5 && pedPart < 13.5 ) {
    pedShow = step( 3.5, pedHeadStyle );
    pedFold = vec3( 0.0, 1.72, -0.02 );
  } else if ( pedPart > 13.5 && pedPart < 14.5 ) {
    pedShow = step( 1.5, pedBagStyle ) * step( pedBagStyle, 2.5 );
    pedFold = vec3( 0.0, 1.15, -0.18 );
  } else if ( pedPart > 14.5 && pedPart < 15.5 ) {
    pedShow = step( 2.5, pedBagStyle );
    pedFold = vec3( 0.24, 0.9, 0.0 );
  } else if ( pedPart > 15.5 && pedPart < 16.5 ) {
    pedShow = step( 0.5, pedJacketStyle ) * step( pedJacketStyle, 1.5 );
    pedFold = vec3( 0.0, 1.15, 0.1 );
  } else if ( pedPart > 16.5 && pedPart < 18.5 ) {
    pedShow = step( 1.5, pedJacketStyle ) * step( pedJacketStyle, 2.5 );
    pedFold = vec3( 0.0, 1.15, 0.1 );
  } else if ( pedPart > 6.5 && pedPart < 7.5 ) {
    pedShow = pedUmbrella;
    pedFold = vec3( -0.218, 1.10, 0.43 );
  } else if ( pedPart > 7.5 && pedPart < 8.5 ) {
    pedShow = step( 0.5, pedBagStyle ) * step( pedBagStyle, 1.5 );
    pedFold = vec3( 0.245, 0.88, 0.035 );
  }
  transformed = mix( pedFold, transformed, pedShow );

  // 全身步态起伏：二倍频平滑重心（双腿并拢时最高、前后分腿支撑时最低）
  transformed.y += 0.016 * cos( 2.0 * pedCycle ) * pedAmp;

  if ( pedPart < 0.5 || pedPart > 9.5 ) {
    // 躯干：轻微左右重心转移 + 上身随步伐反向扭转
    transformed.x += pedSin * 0.009 * pedAmp;
    float twW = smoothstep( 0.82, 1.30, transformed.y );
    float twist = -pedSin * 0.06 * pedAmp * twW;
    float ct = cos( twist );
    float st = sin( twist );
    transformed.xz = vec2( ct * transformed.x - st * transformed.z, st * transformed.x + ct * transformed.z );
  } else if ( pedPart < 4.5 ) {
    // 双腿：1/2 左腿（大腿/小腿+鞋），3/4 右腿，左右相位差 π
    bool pedLeft = pedPart < 2.5;
    float legCycle = pedLeft ? pedCycle : pedCycle + 3.14159265;
    float legSin = sin( legCycle );
    float legCos = cos( legCycle );
    float sideX = pedLeft ? 0.085 : -0.085;
    // 叠加二次谐波整形摆胯曲线，在前后极限处更平缓、过渡更接近真实步态
    float hipAng = -( legSin * 0.36 + legSin * abs( legSin ) * 0.05 ) * pedAmp;
    // 摆动腿过垂直位时屈膝最大，触地前平滑伸直
    float kneeAng = ( 0.05 + 0.62 * smoothstep( 0.0, 1.0, legCos ) ) * pedAmp;
    vec3 hip = vec3( sideX, 0.865, 0.0 );
    vec3 knee = vec3( sideX, 0.47, 0.0 );
    bool isThigh = pedLeft ? ( pedPart < 1.5 ) : ( pedPart < 3.5 );
    if ( isThigh ) {
      transformed = hip + yutaiPedRotX( transformed - hip, hipAng );
    } else {
      vec3 kneeRot = hip + yutaiPedRotX( knee - hip, hipAng );
      transformed = kneeRot + yutaiPedRotX( transformed - knee, hipAng + kneeAng );
    }
    transformed.x += pedSin * 0.004 * pedAmp;
  } else if ( pedPart < 6.5 ) {
    // 双臂：5 左臂（+X），6 右臂（-X）；与同侧腿反相摆动，前摆时肘部自然微屈
    bool pedLeftArm = pedPart < 5.5;
    float armSin = pedLeftArm ? pedSin : -pedSin;
    float sideSign = pedLeftArm ? 1.0 : -1.0;
    float armAmp = 0.38;
    float baseLift = 0.0;
    if ( !pedLeftArm ) {
      baseLift = -0.95 * pedUmbrella;
      armAmp = mix( 0.38, 0.05, pedUmbrella );
    }
    float armAng = armSin * armAmp * pedAmp + baseLift;
    float elbowAng = ( 0.14 + 0.22 * max( 0.0, -armSin ) ) * pedAmp * ( 1.0 - pedUmbrella );
    vec3 local = transformed;
    vec3 elbow = vec3( sideSign * 0.209, 1.15, 0.008 );
    if ( local.y < elbow.y ) {
      local = elbow + yutaiPedRotX( local - elbow, -elbowAng );
    }
    // 袖口顶部随肩部做软权重过渡（类似蒙皮），摆臂 / 举伞时肩线不脱开躯干
    float shoulderW = mix( 1.0, 0.22, smoothstep( 1.30, 1.38, local.y ) );
    vec3 shoulder = vec3( sideSign * 0.185, 1.36, 0.0 );
    transformed = shoulder + yutaiPedRotX( local - shoulder, armAng * shoulderW );
    transformed.x += pedSin * 0.006 * pedAmp;
  } else if ( pedPart < 7.5 ) {
    // 遮阳伞：绕握持手部锚点轻微摇曳（与右手抬起握伞姿态一致）
    vec3 hand = vec3( -0.218, 1.10, 0.43 );
    float sway = sin( pedCycle * 0.5 + aPhase ) * 0.04 * pedAmp;
    transformed = hand + yutaiPedRotX( transformed - hand, sway );
    transformed.x += pedSin * 0.006 * pedAmp;
  } else if ( pedPart < 8.5 ) {
    // 购物袋：跟随左臂 + 左肘同步摆动
    float armAng = pedSin * 0.38 * pedAmp;
    float elbowAng = ( 0.14 + 0.22 * max( 0.0, -pedSin ) ) * pedAmp;
    vec3 local = transformed;
    vec3 elbow = vec3( 0.209, 1.15, 0.008 );
    if ( local.y < elbow.y ) {
      local = elbow + yutaiPedRotX( local - elbow, -elbowAng );
    }
    vec3 shoulder = vec3( 0.185, 1.36, 0.0 );
    transformed = shoulder + yutaiPedRotX( local - shoulder, armAng );
    transformed.x += pedSin * 0.006 * pedAmp;
  } else {
    // 夏日连衣裙：下摆随步伐前后（二倍频）/ 侧向轻摆，越接近裙摆摆幅越大
    float hem = max( 0.0, 1.15 - transformed.y );
    transformed.x += pedSin * 0.010 * pedAmp * hem;
    transformed.z += sin( 2.0 * pedCycle ) * 0.012 * pedAmp * hem;
  }
}
`;

// ===========================================================================
// 行人 CPU 状态与行为
// ===========================================================================

interface Walker {
  path: WalkPath;
  s: number;
  dir: 1 | -1;
  lateral: number;
  speed: number;
  strideFreq: number;
  phase: number;
  gait: number;
  targetGait: number;
  yaw: number;
  pauseT: number;
  pendingFlip: boolean;
  nextPauseT: number;
  turnPause: number;
  heightScale: number;
  girthScale: number;
  rngState: number;
  primary: RGB;
  secondary: RGB;
  gear: RGB;
  skinIndex: number;
  hairIndex: number;
  hasSkirt: boolean;
  hasBag: boolean;
  hasUmbrella: boolean;
  shortSleeve: boolean;
  /** Wave 11 外观样式打包值（写入 aGear.w；独立局部 PRNG 派生，不扰动共享 rng 序列）。 */
  styleCode: number;
}

function nextWalkerRand(w: Walker): number {
  let a = (w.rngState + 0x6d2b79f5) >>> 0;
  w.rngState = a;
  let t = a;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function pickColor(hex: number, rng: () => number): RGB {
  return colorWithJitter(hex, 0.9 + rng() * 0.16);
}

function pickWeighted(weights: readonly number[], rng: () => number): number {
  let total = 0;
  for (const w of weights) total += w;
  let r = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i]!;
    if (r <= 0) return i;
  }
  return weights.length - 1;
}

function createWalker(
  path: WalkPath,
  indexOnPath: number,
  totalOnPath: number,
  rng: () => number,
): Walker {
  const speed = 1.0 + rng() * 0.5; // 1.0–1.5 m/s
  const phase = rng() * Math.PI * 2;
  const strideFreq = ((speed * path.speedScale) / 1.35) * Math.PI * 2;
  const dir: 1 | -1 = path.closed ? 1 : rng() < 0.5 ? -1 : 1;
  const lateral = (rng() * 2 - 1) * path.laneHalf;

  // 初始沿路径位置：均匀分层 + 68% 概率向活动热点聚集
  let s: number;
  const stratified = ((indexOnPath + rng()) / Math.max(1, totalOnPath)) * path.length;
  if (path.hotspots.length > 0 && rng() < 0.68) {
    const hs = path.hotspots[Math.floor(rng() * path.hotspots.length)] ?? 0;
    s = hs + (rng() * 2 - 1) * 75;
    if (path.closed) s = ((s % path.length) + path.length) % path.length;
    else s = clamp(s, 0, path.length);
  } else {
    s = stratified;
  }

  const hasSkirt = rng() < 0.22;
  const hasUmbrella = rng() < 0.16;
  const hasBag = !hasUmbrella && rng() < 0.34;
  const shortSleeve = hasSkirt ? rng() < 0.82 : rng() < 0.7;

  const primaryHex =
    CLOTHING_PRIMARY[Math.floor(rng() * CLOTHING_PRIMARY.length)] ?? 0x7f95a3;
  const secondaryHex =
    CLOTHING_SECONDARY[Math.floor(rng() * CLOTHING_SECONDARY.length)] ?? 0x3d4b5c;
  let gearHex: number = 0xb8a889;
  if (hasUmbrella) {
    gearHex = UMBRELLA_COLORS[Math.floor(rng() * UMBRELLA_COLORS.length)] ?? 0xc4bca9;
  } else if (hasBag) {
    gearHex = BAG_COLORS[Math.floor(rng() * BAG_COLORS.length)] ?? 0xb8a889;
  }
  const skinIndex = pickWeighted(SKIN_TONE_WEIGHTS, rng);
  const hairIndex = pickWeighted(HAIR_TONE_WEIGHTS, rng);

  const walker: Walker = {
    path,
    s,
    dir,
    lateral,
    speed,
    strideFreq,
    phase,
    gait: 1,
    targetGait: 1,
    yaw: 0,
    pauseT: 0,
    pendingFlip: false,
    nextPauseT: 6 + rng() * 16,
    turnPause: 0.8 + rng() * 0.4,
    heightScale: 0.93 + rng() * 0.13,
    girthScale: 0.92 + rng() * 0.13,
    rngState: Math.floor(rng() * 0xffffffff) >>> 0,
    primary: pickColor(primaryHex, rng),
    secondary: pickColor(secondaryHex, rng),
    gear: pickColor(gearHex, rng),
    skinIndex,
    hairIndex,
    hasSkirt,
    hasBag,
    hasUmbrella,
    shortSleeve,
    styleCode: 0,
  };
  // 在全部既有 rng 调用完成之后，仅用 walker.rngState 派生外观样式 →
  // 共享 rng 序列、初始 s / lateral / yaw / phase / 身高 / 配色逐字节不变。
  walker.styleCode = deriveWalkerStyle(hasSkirt, hasBag, hasUmbrella, walker.rngState);

  // 初始朝向直接对齐路径切线（避免初始化时原地旋转）
  const sample = samplePathAt(path, s);
  walker.yaw = Math.atan2(dir * sample.tx, dir * sample.tz);
  return walker;
}

function allocateWalkers(
  paths: readonly WalkPath[],
  count: number,
  rng: () => number,
): Walker[] {
  const walkers: Walker[] = [];
  if (count <= 0 || paths.length === 0) return walkers;
  const weights = paths.map((p) => Math.max(0, p.weight));
  let totalWeight = weights.reduce((a, b) => a + b, 0);
  if (!(totalWeight > 0)) {
    totalWeight = paths.length;
    weights.fill(1);
  }
  const exact = weights.map((w) => (w / totalWeight) * count);
  const counts = exact.map((v) => Math.floor(v));
  let assigned = counts.reduce((a, b) => a + b, 0);
  const order = paths
    .map((_, i) => i)
    .sort((a, b) => exact[b]! - counts[b]! - (exact[a]! - counts[a]!));
  let cursor = 0;
  while (assigned < count && order.length > 0) {
    const idx = order[cursor % order.length]!;
    counts[idx] = counts[idx]! + 1;
    assigned++;
    cursor++;
  }
  for (let p = 0; p < paths.length; p++) {
    const n = counts[p]!;
    const path = paths[p]!;
    for (let k = 0; k < n; k++) {
      walkers.push(createWalker(path, k, n, rng));
    }
  }
  return walkers;
}

// ===========================================================================
// 主入口：createPedestrianSystem
// ===========================================================================

export function createPedestrianSystem(
  ir: CityIR,
  options: PedestrianSystemOptions = {},
): PedestrianSystemResult {
  const group = new THREE.Group();
  group.name = 'pedestrians';

  const requested = Number(options.count);
  const count = Number.isFinite(requested)
    ? clamp(Math.floor(requested), 0, 400)
    : DEFAULT_WALKER_COUNT;
  const seedRaw = Number(options.seed);
  const seed = Number.isFinite(seedRaw) ? seedRaw >>> 0 : DEFAULT_SEED;
  const sampleY = typeof options.sampleY === 'function' ? options.sampleY : null;
  const castShadow = options.castShadow !== false;
  const receiveShadow = options.receiveShadow !== false;
  const patchFog =
    options.patchFog ??
    ((material: THREE.Material) => {
      applyDirectionalHeightFog(material, getDefaultFogUniforms());
    });

  const timeUniform = { value: 0 };
  let mesh: THREE.InstancedMesh | null = null;
  let geometry: THREE.BufferGeometry | null = null;
  let material: THREE.MeshStandardMaterial | null = null;
  let depthMaterial: THREE.MeshDepthMaterial | null = null;
  let strideAttr: THREE.InstancedBufferAttribute | null = null;
  let walkers: Walker[] = [];
  let clock = 0;
  let disposed = false;

  const paths = buildWalkPaths(ir ?? {});
  const pathLengthM = paths.reduce((sum, p) => sum + p.length, 0);
  const rng = mulberry32(seed);
  walkers = allocateWalkers(paths, count, rng);

  const placedCount = walkers.length;
  const byZone: Record<string, number> = {};
  for (const w of walkers) {
    byZone[w.path.zone] = (byZone[w.path.zone] ?? 0) + 1;
  }

  let triangles = 0;
  if (placedCount > 0) {
    const built = buildPedestrianGeometry();
    geometry = built.geometry;
    triangles = built.triangles;

    material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.82,
      metalness: 0,
      // 压低 IBL 漫反射权重，让衣料在午后强光下不过曝、入夜时随环境同步变暗不着光晕
      envMapIntensity: 0.8,
      side: THREE.FrontSide,
    });
    material.name = 'yutai-pedestrian-material';
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uPedTime = timeUniform;
      shader.uniforms.uPedSkin = { value: SKIN_TONE_UNIFORM };
      shader.uniforms.uPedHair = { value: HAIR_TONE_UNIFORM };
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${PED_VERTEX_COMMON}`)
        .replace('#include <color_vertex>', PED_VERTEX_COLOR)
        .replace('#include <begin_vertex>', PED_VERTEX_ANIM);
    };
    material.customProgramCacheKey = () => 'yutai-pedestrian-v4';
    patchFog(material);

    // 阴影深度材质：注入同一套步态顶点变形，投影随步态摆动
    depthMaterial = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
    });
    depthMaterial.onBeforeCompile = (shader) => {
      shader.uniforms.uPedTime = timeUniform;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${PED_VERTEX_COMMON}`)
        .replace('#include <begin_vertex>', PED_VERTEX_ANIM);
    };
    depthMaterial.customProgramCacheKey = () => 'yutai-pedestrian-depth-v3';

    // 实例属性（每实例 1 份）。
    // WebGL2 顶点属性槽位预算（MAX_VERTEX_ATTRIBS = 16）：
    //   几何属性 position / normal / color / aTint / aPart            = 5 槽
    //   实例属性 aCloth2 / aGear(vec4) / aPhase / aStride / aFlags     = 5 槽
    //   InstancedMesh 内置 instanceMatrix(mat4 = 4) + instanceColor    = 5 槽
    //   合计 15 槽 ≤ 16（仅余 1 槽）。Wave 11 的头部 / 包袋 / 衣领 / 鞋型样式
    //   打包进 aGear.w（vec4 仍占 1 槽，不新增属性槽位）；新增实例属性前务必
    //   先合并到现有槽位，如复用 aFlags / aStride 的未用分量或 aCloth2.w 打包位。
    const phaseArr = new Float32Array(placedCount);
    const strideArr = new Float32Array(placedCount * 2);
    const flagsArr = new Float32Array(placedCount * 4);
    const cloth2Arr = new Float32Array(placedCount * 4);
    const gearArr = new Float32Array(placedCount * 4);

    const phaseAttr = new THREE.InstancedBufferAttribute(phaseArr, 1);
    strideAttr = new THREE.InstancedBufferAttribute(strideArr, 2);
    strideAttr.setUsage(THREE.DynamicDrawUsage);
    const flagsAttr = new THREE.InstancedBufferAttribute(flagsArr, 4);
    const cloth2Attr = new THREE.InstancedBufferAttribute(cloth2Arr, 4);
    const gearAttr = new THREE.InstancedBufferAttribute(gearArr, 4);

    geometry.setAttribute('aPhase', phaseAttr);
    geometry.setAttribute('aStride', strideAttr);
    geometry.setAttribute('aFlags', flagsAttr);
    geometry.setAttribute('aCloth2', cloth2Attr);
    geometry.setAttribute('aGear', gearAttr);

    mesh = new THREE.InstancedMesh(geometry, material, placedCount);
    mesh.name = 'pedestrians-instanced';
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;
    if (depthMaterial) mesh.customDepthMaterial = depthMaterial;

    for (let i = 0; i < placedCount; i++) {
      const w = walkers[i]!;
      phaseArr[i] = w.phase;
      strideArr[i * 2] = w.strideFreq;
      strideArr[i * 2 + 1] = 1;
      flagsArr[i * 4] = w.hasSkirt ? 1 : 0;
      flagsArr[i * 4 + 1] = w.hasBag ? 1 : 0;
      flagsArr[i * 4 + 2] = w.hasUmbrella ? 1 : 0;
      flagsArr[i * 4 + 3] = w.shortSleeve ? 1 : 0;
      cloth2Arr[i * 4] = w.secondary[0];
      cloth2Arr[i * 4 + 1] = w.secondary[1];
      cloth2Arr[i * 4 + 2] = w.secondary[2];
      cloth2Arr[i * 4 + 3] = w.skinIndex + w.hairIndex * 8;
      gearArr[i * 4] = w.gear[0];
      gearArr[i * 4 + 1] = w.gear[1];
      gearArr[i * 4 + 2] = w.gear[2];
      gearArr[i * 4 + 3] = w.styleCode;
      _tmpColor.setRGB(w.primary[0], w.primary[1], w.primary[2]);
      mesh.setColorAt(i, _tmpColor);
    }
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;

    group.add(mesh);
  }

  function update(dt: number, elapsedSec: number): void {
    const safeDt = Number.isFinite(dt) ? clamp(dt, 0, 0.1) : 0;
    const elapsed = Number.isFinite(elapsedSec) ? elapsedSec : clock + safeDt;
    clock = elapsed;
    timeUniform.value = elapsed;

    const targetMesh = mesh;
    const gaitBuf = strideAttr;
    if (disposed || !targetMesh || !gaitBuf || walkers.length === 0) return;
    const gaitArray = gaitBuf.array as Float32Array;

    for (let i = 0; i < walkers.length; i++) {
      const w = walkers[i]!;
      // --- 状态机：行走 / 短暂停留 / 端点平滑折返 ---
      if (w.pauseT > 0) {
        w.pauseT -= safeDt;
        w.targetGait = 0;
        if (w.pauseT <= 0) {
          w.pauseT = 0;
          if (w.pendingFlip) {
            w.dir = w.dir === 1 ? -1 : 1;
            w.pendingFlip = false;
          }
          w.targetGait = 1;
        }
      } else {
        w.targetGait = 1;
        w.s += w.dir * w.speed * w.path.speedScale * safeDt;
        if (w.path.closed) {
          if (w.s >= w.path.length) w.s -= w.path.length;
          else if (w.s < 0) w.s += w.path.length;
        } else if (w.s >= w.path.length || w.s <= 0) {
          w.s = clamp(w.s, 0, w.path.length);
          w.pendingFlip = true;
          w.pauseT = w.turnPause;
          w.targetGait = 0;
        }
        if (w.pauseT <= 0 && !w.pendingFlip) {
          w.nextPauseT -= safeDt;
          if (w.nextPauseT <= 0) {
            w.nextPauseT = 7 + nextWalkerRand(w) * 15;
            if (nextWalkerRand(w) < w.path.pauseLikelihood) {
              w.pauseT = 2.2 + nextWalkerRand(w) * 3.2;
              w.targetGait = 0;
            }
          }
        }
      }

      // --- 路径采样 + 横向微偏移 + 高程 ---
      const sample = samplePathAt(w.path, w.s);
      const nx = -sample.tz;
      const nz = sample.tx;
      const x = sample.x + nx * w.lateral;
      const z = sample.z + nz * w.lateral;
      // 路径自身高程（centerline_y / 桥梁引坡）与外部地面采样分别叠加到各自基面：
      //  - 人行道 / 河堤 / 商场环线（baseY = SIDEWALK_Y）：SIDEWALK_Y + 采样抬升；
      //  - 广场铺装路径（baseY = PLAZA_DECK_Y）：与 SIDEWALK_Y + 采样抬升取较高者，
      //    避免按「人行道面 + 抬升」约定传入的 sampleY（如广场访客层的 +0.24 m）
      //    在已经位于广场顶面的路径上被二次叠加而悬空。
      const pathElevation = Number.isFinite(sample.y) ? Math.max(0, sample.y) : 0;
      let surfaceLift = 0;
      if (sampleY) {
        const sy = sampleY(x, z);
        if (Number.isFinite(sy) && sy > 0) surfaceLift = Math.min(sy, 12);
      }
      const y = Math.max(w.path.baseY + pathElevation, SIDEWALK_Y + surfaceLift);

      // --- 朝向平滑 ---
      const dirSign = w.pendingFlip ? -w.dir : w.dir;
      const targetYaw = Math.atan2(dirSign * sample.tx, dirSign * sample.tz);
      let dyaw = targetYaw - w.yaw;
      while (dyaw > Math.PI) dyaw -= Math.PI * 2;
      while (dyaw < -Math.PI) dyaw += Math.PI * 2;
      const maxTurn = safeDt > 0 ? 7.5 * safeDt : Math.PI * 2;
      if (Math.abs(dyaw) <= maxTurn) w.yaw = targetYaw;
      else w.yaw += Math.sign(dyaw) * maxTurn;

      // --- 步态幅度平滑 + 写 GPU 实例属性 ---
      const ease = safeDt > 0 ? Math.min(1, safeDt * 9) : 1;
      w.gait += (w.targetGait - w.gait) * ease;
      gaitArray[i * 2] = w.strideFreq;
      gaitArray[i * 2 + 1] = w.gait;

      _tmpQuat.setFromAxisAngle(Y_AXIS, w.yaw);
      _tmpPos.set(x, y, z);
      _tmpScale.set(w.girthScale, w.heightScale, w.girthScale);
      _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
      targetMesh.setMatrixAt(i, _tmpMat);
    }

    targetMesh.instanceMatrix.needsUpdate = true;
    gaitBuf.needsUpdate = true;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (mesh) {
      group.remove(mesh);
      mesh.dispose();
    }
    if (material) material.dispose();
    if (depthMaterial) depthMaterial.dispose();
    if (geometry) geometry.dispose();
    mesh = null;
    material = null;
    depthMaterial = null;
    geometry = null;
    strideAttr = null;
    walkers = [];
  }

  // 初始化实例矩阵与朝向（时间 0）
  if (placedCount > 0) update(0, 0);

  const stats: PedestrianSystemStats = {
    count: placedCount,
    paths: paths.length,
    pathLengthM: Math.round(pathLengthM),
    triangles,
    drawCalls: mesh ? 1 : 0,
    byZone,
  };

  return {
    group,
    count: placedCount,
    stats,
    update,
    dispose,
  };
}
