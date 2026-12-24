/**
 * 鱼台县城街道资产工厂 —— 车辆模块
 *
 * 全部为程序化低模车辆，采用「顶点色 + aPaint 顶点属性 + InstancedMesh instanceColor」方案：
 *  - 车身涂装顶点 aPaint = 1：instanceColor 只作用于这些顶点，实现写实低饱和车漆（白/银/深灰/黑/藏青）；
 *  - 车灯/玻璃/轮胎/塑料件 aPaint = 0：颜色由顶点色固定，不被实例色污染；
 *  - 骑手夹克 aPaint ≈ 0.82：随车色板轻微变化，得到县城常见的深蓝/灰红/灰黑朴素外套；
 *  - 车灯顶点 aGlow > 0：跟随黄昏斜坡（由场景雾色亮度自动推导，午后 0 / 金辉约 0.34 / 入夜 1）
 *    按 HDR 强度自发光（暖白前大灯 + 红色尾灯），仅行驶车辆点亮，停放车辆使用 aGlow 归零的变体；
 *  - TrafficController 额外合并 1 个加法混合的贴地光斑 InstancedMesh（前照灯暖白扇形 + 尾灯红色光晕），
 *    黄昏自动显隐，只在入夜/金辉多出 1 个 Draw Call，形成流动的车灯光带。
 * 因此同一种车型只需 1 个 InstancedMesh / 1 个 Draw Call。
 *
 * 车辆清单（对齐鲁西南县城街拍实景，Wave 12 含 2021-07 百度街景实测升级）：
 *  - 电瓶车（两轮电动车）：≤ 320 tris，流线腿挡 + 弧形前挡泥瓦 + 前车筐 + 圆大灯 + 后货架/载人软垫 +
 *    山东挡风被（绗缝护腿围裙）+ 后尾箱（ABS 储物箱 / 锁扣 / 反光条）；可选遮阳棚变体（≤ 350 tris，拱形蓝帆布篷）；
 *  - 电瓶车 + 骑手：≤ 400 tris（骑手 80 tris），供动态车流使用，停放车辆保持无人；可选遮阳棚 + 骑手变体；
 *  - 棚式三蹦子（电动三轮货车）：≤ 610 tris（可选货物变体 1/2 各 ≤ 660 tris，见 TRICYCLE_CARGO_VARIANT_COUNT）
 *    + 5 色货厢（酒红 / 宝蓝 / 墨绿 / 银灰 / 赭黄）+ 3 种货厢载荷（篷布卷纸箱 / 竹编筐水果箱 / 捆扎帆布包裹）；
 *  - 山东封闭式电动三轮篷车（金彭 / 宗申“老头乐”，单前轮 + 双后轮）：≤ 700 tris，5 色车漆（枣红 / 宝蓝 / 银灰 / 墨绿 / 香槟）+
 *    全景前风挡 / 雨刷 + 双侧车门 / 车窗与银色门把手 + 五辐银合金轮辋 + 后行李保险杠 + 贯通红尾灯条 + 鲁H 绿牌；
 *  - 鱼台城乡公交 / 济宁交运（9.2 m 县域公交，buildYutaiBusGeometry）：≤ 950 tris，黄裙边 / 绿腰线 / 白车身 +
 *    全景风挡 + 发光线路牌箱 + 大侧窗黑窗棂 + 前/中折叠门 + 顶置空调 + 四轮合金轮辋 + 鲁H 蓝牌；
 *  - 共享电单车（哈啰蓝 / 美团黄）：≤ 180 tris；
 *  - 社会轿车：≤ 720 tris，流畅低模车身 + 雕刻感 A/B/C 立柱 + 后视镜（镜壳 / 支臂 / 深色镜面）+ 五辐银合金轮辋 + 机盖隆起折线 + 腰线 / 门缝折线 + 双色车顶 / 全景天窗 + 鲁H 蓝牌（白边 + 鲁H·5 位序号高对比字符）；
 *  - 五菱系微面（厢式车）：≤ 770 tris，内凹框景前风挡（A 柱 + 遮阳檐 + 雨刷）+ 深色 B/C 柱窗棂 + 雕塑立柱 / 镜组 / 五辐合金轮辋 / 机盖隆起 + 鲁H 蓝牌；
 *  - TrafficController：给定道路中心线，按靠右行驶驱动动态轿车/面包车/电瓶车（带骑手）循环巡航，
 *    含安全跟车间距、路口减速与可选地形高程回调（如 +1.50 m 西支河桥面），每帧仅更新 InstancedMesh 矩阵。
 */
import * as THREE from 'three';

type RGB = [number, number, number];
type V3 = [number, number, number];

const _tmpColor = new THREE.Color();
const _tmpPos = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _tmpQuatB = new THREE.Quaternion();
const _tmpQuatC = new THREE.Quaternion();
const _tmpScale = new THREE.Vector3();
const _tmpEuler = new THREE.Euler();
const _tmpMat = new THREE.Matrix4();
const _axisX = new THREE.Vector3(1, 0, 0);
const _axisZ = new THREE.Vector3(0, 0, 1);

function rgb(hex: number): RGB {
  _tmpColor.setHex(hex);
  return [_tmpColor.r, _tmpColor.g, _tmpColor.b];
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
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 色板（sRGB hex）
// ---------------------------------------------------------------------------

const WHITE: RGB = rgb(0xffffff);
const TIRE: RGB = rgb(0x141517);
const HUB: RGB = rgb(0xb4b9bd);
const HUB_DARK: RGB = rgb(0x3a3f44);
const HUB_BRIGHT: RGB = rgb(0xd3d7da);
const GLASS: RGB = rgb(0x13232f);
const GLASS_SHEEN: RGB = rgb(0xa6c7dd);
const GLASS_SHEEN_SOFT: RGB = rgb(0x3f6076);
const DARK_PLASTIC: RGB = rgb(0x2f3337);
const SHEET_METAL: RGB = rgb(0x565b61);
const HEADLIGHT: RGB = rgb(0xfff2d2);
const TAILLIGHT: RGB = rgb(0xc82c26);
const REFLECTOR: RGB = rgb(0xc0352b);
const AMBER: RGB = rgb(0xe39433);
const BASKET_GRAY: RGB = rgb(0x9ea5a8);
const BASKET_DARK: RGB = rgb(0x3f4448);
const LEATHER: RGB = rgb(0x1d1e20);
const CHROME: RGB = rgb(0xc4c9cd);
const TARP: RGB = rgb(0x80848a);
const CARD: RGB = rgb(0xb18b5c);
const CARD_TAPE: RGB = rgb(0xdbc8a3);
const ROPE: RGB = rgb(0x4a4034);
const BED_INNER: RGB = rgb(0x2c3034);
const BED_FLOOR: RGB = rgb(0x393d41);
const MULLION: RGB = rgb(0x3a4147);
const GLASS_TINT: RGB = rgb(0x1b3040);
// 风挡上沿深色黑边带（遮阳带）/ 车顶双色调（aPaint = 1 时作为车漆乘色，压暗且略偏冷）
const GLASS_HEADER: RGB = rgb(0x0c151d);
const ROOF_TINT: RGB = rgb(0xdfe3e6);
// 高光黑 B 柱 / 窗棂饰板
const GLOSS_BLACK: RGB = rgb(0x15191d);
// 五辐银色合金轮辋：深色轮腔底 + 亮银辐条 / 中心盖
const ALLOY_BED: RGB = rgb(0x171a1d);
const ALLOY_SILVER: RGB = rgb(0xd7dbde);
// 车漆 multiply 折线阴影色（aPaint = 1 时约 0.88× 车漆）
const CREASE_TINT: RGB = rgb(0xdfe3e7);
// 三轮车货厢多样化货物色：竹编筐 / 木果箱 / 水果
const BAMBOO: RGB = rgb(0xb99e63);
const BAMBOO_DARK: RGB = rgb(0x7e653b);
const CRATE_WOOD: RGB = rgb(0xa98251);
const PRODUCE_RED: RGB = rgb(0xb8422f);
const PRODUCE_ORANGE: RGB = rgb(0xd0832f);
const PRODUCE_GREEN: RGB = rgb(0x5f8f45);
// 山东电瓶车：绗缝挡风被（深蓝灰）与缝线 / 遮阳棚蓝帆布 + 深色棚骨
const WIND_APRON: RGB = rgb(0x263850);
const QUILT_SEAM: RGB = rgb(0x162338);
const CANOPY_BLUE: RGB = rgb(0x2b4a73);
const CANOPY_UNDER: RGB = rgb(0x1f3754);
const CANOPY_RIB: RGB = rgb(0x1a2028);
const TRUNK_ABS: RGB = rgb(0x262b30);
// 鱼台城乡公交（济宁交运）：固定黄裙边 + 绿腰线 + 白色车顶 / 空调机组
const BUS_YELLOW: RGB = rgb(0xe0b23a);
const BUS_GREEN: RGB = rgb(0x3f7d55);
const BUS_LED: RGB = rgb(0xf2a63a);
const BUS_ROOF_UNIT: RGB = rgb(0xd4d8da);
const PLATE_BLUE: RGB = rgb(0x2a4f9a);
const PLATE_GREEN: RGB = rgb(0x33a46e);
const PLATE_WHITE: RGB = rgb(0xeef2f4);
const JACKET_BASE: RGB = rgb(0xa39d94);
const SKIN: RGB = rgb(0xc99c7f);
const HAIR: RGB = rgb(0x1c1a19);
const TROUSERS: RGB = rgb(0x34383c);

// 车灯 HDR 自发光强度（入夜满亮时的线性亮度；与街灯同一套黄昏斜坡）
const GLOW_HEADLIGHT = 4.5;
const GLOW_TAILLIGHT = 5.2;
const GLOW_EBIKE = 3.8;
const GLOW_DRL = 1.5;

/** 写实低饱和车漆：白 / 银 / 深灰 / 黑 / 藏青 */
export const CAR_PAINTS: readonly number[] = [
  0xe7e8e9, 0xbabec1, 0x4b4f53, 0x1e2022, 0x1f2d45,
];
/** 电瓶车车身/挡风件变体：深蓝 / 灰红 / 深灰 / 灰蓝 */
export const EBIKE_PAINTS: readonly number[] = [
  0x2c4a72, 0x8c4a44, 0x4a4f55, 0x5f6f7c,
];
/**
 * 三蹦子货厢与驾驶棚：5 色（酒红 / 宝蓝 / 墨绿 / 银灰 / 赭黄）。
 * propAssembler 的停放排布、散点生成与行驶三轮车均按本数组长度取模循环取色，
 * 因此扩展为 5 色后无需改动 propAssembler 即可自动覆盖全部 5 种车漆。
 */
export const TRICYCLE_PAINTS: readonly number[] = [
  0x7d2f34, // 酒红
  0x2a5aa8, // 宝蓝
  0x2e5a44, // 墨绿
  0xb9bec3, // 银灰
  0xb68a3c, // 赭黄
];
/**
 * 三蹦子货厢货物变体数：
 *  - 0 = 帆布篷布卷 + 纸箱（默认，buildTricycleGeometry）
 *  - 1 = 竹编筐 + 叠放水果木箱
 *  - 2 = 捆扎帆布包裹 + 竹筐 + 纸箱
 * 供 propAssembler 按需选用（见 buildTricycleCargoGeometry）。
 */
export const TRICYCLE_CARGO_VARIANT_COUNT = 3;
/**
 * 山东封闭式电动三轮篷车（金彭 / 宗申“老头乐”）：5 色
 * 枣红 / 宝蓝 / 银灰 / 墨绿 / 香槟。
 */
export const ENCLOSED_TRIKE_PAINTS: readonly number[] = [
  0x7b252c, // 枣红
  0x23529e, // 宝蓝
  0xb6bcc2, // 银灰
  0x295340, // 墨绿
  0xc5ab7c, // 香槟
];
/** 老头乐（封闭电动三轮篷车）：与 ENCLOSED_TRIKE_PAINTS 同源（向后兼容旧导出名） */
export const LAOTOULE_PAINTS: readonly number[] = ENCLOSED_TRIKE_PAINTS;
/** 鱼台城乡公交 / 济宁交运涂装：白 / 银白 / 米白 / 城乡绿（配固定黄裙边 + 绿腰线） */
export const BUS_PAINTS: readonly number[] = [
  0xe9eae6, 0xdfe2de, 0xe6d7a6, 0x3d8457, 0x2d6b4a,
];
/** 共享电单车：哈啰蓝 / 美团黄 */
export const SHARED_EBIKE_PAINTS: readonly number[] = [0x2aa7ee, 0xffc82e];
/** 五菱系微面：银灰 / 鹅黄 / 白 / 银 / 深灰 */
export const VAN_PAINTS: readonly number[] = [
  0xcfd3d6, 0xe2b52f, 0xe7e8e9, 0xbabec1, 0x4b4f53,
];

// ---------------------------------------------------------------------------
// 带 aPaint 的几何拼装器
// ---------------------------------------------------------------------------

class VehicleBuilder {
  readonly pos: number[] = [];
  readonly nor: number[] = [];
  readonly col: number[] = [];
  readonly paint: number[] = [];
  readonly glow: number[] = [];
  readonly idx: number[] = [];

  get vertexCount(): number {
    return this.pos.length / 3;
  }

  add(
    geom: THREE.BufferGeometry,
    matrix: THREE.Matrix4 | null,
    color: RGB,
    paint = 0,
    glow = 0,
    colorAt?: (x: number, y: number, z: number, base: RGB) => RGB,
  ): void {
    const posAttr = geom.getAttribute('position') as THREE.BufferAttribute;
    const norAttr = geom.getAttribute('normal') as THREE.BufferAttribute | undefined;
    const base = this.vertexCount;
    const nm = new THREE.Matrix3();
    if (matrix) nm.getNormalMatrix(matrix);
    const v = new THREE.Vector3();
    const n = new THREE.Vector3();

    for (let i = 0; i < posAttr.count; i++) {
      v.fromBufferAttribute(posAttr, i);
      if (matrix) v.applyMatrix4(matrix);
      if (norAttr) {
        n.fromBufferAttribute(norAttr, i);
        if (matrix) n.applyMatrix3(nm).normalize();
        else n.normalize();
      } else {
        n.set(0, 1, 0);
      }
      this.pos.push(v.x, v.y, v.z);
      this.nor.push(n.x, n.y, n.z);
      const c = colorAt ? colorAt(v.x, v.y, v.z, color) : color;
      this.col.push(c[0], c[1], c[2]);
      this.paint.push(paint);
      this.glow.push(glow);
    }

    const index = geom.getIndex();
    if (index) {
      for (let i = 0; i < index.count; i++) this.idx.push(base + index.getX(i));
    } else {
      for (let i = 0; i < posAttr.count; i++) this.idx.push(base + i);
    }
  }

  toGeometry(): THREE.BufferGeometry {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geom.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geom.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geom.setAttribute('aPaint', new THREE.Float32BufferAttribute(this.paint, 1));
    geom.setAttribute('aGlow', new THREE.Float32BufferAttribute(this.glow, 1));
    geom.setIndex(this.idx);
    geom.computeBoundingSphere();
    return geom;
  }

  get triangles(): number {
    return this.idx.length / 3;
  }
}

// 共享单位图元（避免逐车重复分配 / 释放）
const UNIT_BOX = new THREE.BoxGeometry(1, 1, 1);
const CIRCLE_5 = new THREE.CircleGeometry(1, 5);
const CIRCLE_8 = new THREE.CircleGeometry(1, 8);
const ICO_UNIT = new THREE.IcosahedronGeometry(1, 0);
const _cylCache = new Map<number, THREE.CylinderGeometry>();

function getCylinder(radial: number): THREE.CylinderGeometry {
  let g = _cylCache.get(radial);
  if (!g) {
    g = new THREE.CylinderGeometry(1, 1, 1, radial, 1, false);
    _cylCache.set(radial, g);
  }
  return g;
}

function addBox(
  b: VehicleBuilder,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  color: RGB,
  paint = 0,
  rx = 0,
  ry = 0,
  rz = 0,
): void {
  _tmpEuler.set(rx, ry, rz);
  _tmpQuat.setFromEuler(_tmpEuler);
  _tmpPos.set(cx, cy, cz);
  _tmpScale.set(sx, sy, sz);
  _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
  b.add(UNIT_BOX, _tmpMat, color, paint);
}

/**
 * 使轮心位于 y = radius 时多边形轮胎最低顶点恰好落在 y = 0 的绕轴滚转角：
 * 未旋转时 6 边形轮胎以平底边触地，底部会离地 radius * (1 - cos(π/radial)) ≈ 3~4 cm；
 * 旋转后在保持轮心 / 轮拱同心与全部顶点半径不变的前提下让最低顶点正对 -Y 触地。
 */
function wheelGroundRoll(radial: number): number {
  let bestTheta = 0;
  let bestSin = Infinity;
  for (let k = 0; k < radial; k += 1) {
    const theta = ((k / radial) * Math.PI) * 2;
    const s = Math.sin(theta);
    if (s < bestSin - 1e-9) {
      bestSin = s;
      bestTheta = theta;
    }
  }
  return bestTheta - Math.PI * 1.5;
}

/**
 * 五辐银色合金轮辋面（单侧）：深色轮腔底盘 + 5 根放射状亮银辐条 + 中心盖。
 * 位于轮胎侧面外侧（x = x ± halfThick 之外），最大半径 0.62r 严格小于轮胎半径，
 * 因此最低点仍由轮胎接地边决定（minY 恒为 0）。
 * 三角面数：底盘 8 + 辐条 5×2 + 中心盖 5 = 23 tris / 侧。
 */
function addAlloyWheelFace(
  b: VehicleBuilder,
  x: number,
  y: number,
  z: number,
  side: -1 | 1,
  halfThick: number,
  radius: number,
  spokeColor: RGB = ALLOY_SILVER,
): void {
  const face: 'left' | 'right' = side > 0 ? 'right' : 'left';
  // 深色轮腔底（衬托亮银辐条）
  addDisc(b, x + side * (halfThick + 0.009), y, z, radius * 0.62, face, ALLOY_BED, 8);
  // 5 根径向辐条（银灰，沿轮面 YZ 平面从内圈 0.14r 伸到 0.58r，外端略放宽）
  const px = x + side * (halfThick + 0.016);
  const rIn = radius * 0.14;
  const rOut = radius * 0.58;
  const wIn = radius * 0.042;
  const wOut = radius * 0.082;
  for (let k = 0; k < 5; k++) {
    const phi = Math.PI / 2 + (k * Math.PI * 2) / 5;
    const ry = Math.sin(phi);
    const rz = Math.cos(phi);
    const ty = Math.cos(phi);
    const tz = -Math.sin(phi);
    const inA: V3 = [px, y + rIn * ry - wIn * ty, z + rIn * rz - wIn * tz];
    const inB: V3 = [px, y + rIn * ry + wIn * ty, z + rIn * rz + wIn * tz];
    const outA: V3 = [px, y + rOut * ry - wOut * ty, z + rOut * rz - wOut * tz];
    const outB: V3 = [px, y + rOut * ry + wOut * ty, z + rOut * rz + wOut * tz];
    if (side > 0) {
      addQuad(b, inA, inB, outB, outA, spokeColor);
    } else {
      addQuad(b, inA, outA, outB, inB, spokeColor);
    }
  }
  // 中心轮毂盖
  addDisc(b, x + side * (halfThick + 0.022), y, z, radius * 0.17, face, HUB_BRIGHT, 5);
}

/**
 * 车轮：轮轴沿 X 方向；黑色橡胶胎 + 两侧浅色轮毂盖（略微凸出胎面）。
 * 轮毂盖使用 5 边圆片（每片 5 tris），比整段圆柱便宜一半。
 * outerSide（0/-1/+1）：车身两侧车轮只需绘制朝外一侧的轮毂盖（内侧轮毂盖
 * 在车底几乎不可见），把省下的三角面数让给可见的雕塑细节。
 * alloy = true：改为五辐银色合金轮辋面（深色轮腔 + 5 银辐条 + 中心盖）。
 */
function addWheel(
  b: VehicleBuilder,
  x: number,
  y: number,
  z: number,
  radius: number,
  thickness: number,
  radial: number,
  hub = false,
  hubColor: RGB = HUB,
  hubInner?: RGB,
  outerSide: 0 | -1 | 1 = 0,
  alloy = false,
): void {
  const tire = getCylinder(radial);
  // 先绕圆柱轴（建模时为 Y 轴）滚转，使最低顶点朝下，再绕 Z 轴转 90° 让轮轴沿 X。
  _tmpQuatC.setFromAxisAngle(_axisZ, Math.PI / 2);
  _tmpQuatB.setFromAxisAngle(_axisX, wheelGroundRoll(radial));
  _tmpQuat.copy(_tmpQuatB).multiply(_tmpQuatC);
  _tmpPos.set(x, y, z);
  _tmpScale.set(radius, thickness, radius);
  _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
  b.add(tire, _tmpMat, TIRE, 0);

  const hubSides: readonly (-1 | 1)[] = outerSide === 0 ? [-1, 1] : [outerSide];
  if (alloy) {
    for (const side of hubSides) {
      addAlloyWheelFace(b, x, y, z, side, thickness * 0.5, radius, hubColor);
    }
    return;
  }

  if (hub) {
    const disc = radius * 0.55;
    const off = thickness * 0.5 + 0.012;
    for (const side of hubSides) {
      _tmpEuler.set(0, (Math.PI / 2) * side, 0);
      _tmpQuat.setFromEuler(_tmpEuler);
      _tmpPos.set(x + side * off, y, z);
      _tmpScale.set(disc, disc, 1);
      _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
      b.add(CIRCLE_5, _tmpMat, hubColor, 0);
    }
    // 双色轮毂：外圈银灰轮辐盘 + 内圈深色中心盖（每侧再 5 tris）
    if (hubInner) {
      const inner = disc * 0.44;
      const off2 = thickness * 0.5 + 0.026;
      for (const side of hubSides) {
        _tmpEuler.set(0, (Math.PI / 2) * side, 0);
        _tmpQuat.setFromEuler(_tmpEuler);
        _tmpPos.set(x + side * off2, y, z);
        _tmpScale.set(inner, inner, 1);
        _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
        b.add(CIRCLE_5, _tmpMat, hubInner, 0);
      }
    }
  }
}

/** 四边形面片（法线由逆时针绕序 cross(p1-p0, p2-p0) 给出） */
function addQuad(
  b: VehicleBuilder,
  p0: V3,
  p1: V3,
  p2: V3,
  p3: V3,
  color: RGB,
  paint = 0,
  glow = 0,
): void {
  const ax = p1[0] - p0[0];
  const ay = p1[1] - p0[1];
  const az = p1[2] - p0[2];
  const bx = p2[0] - p0[0];
  const by = p2[1] - p0[1];
  const bz = p2[2] - p0[2];
  let nx = ay * bz - az * by;
  let ny = az * bx - ax * bz;
  let nz = ax * by - ay * bx;
  const l = Math.hypot(nx, ny, nz) || 1;
  nx /= l;
  ny /= l;
  nz /= l;
  const base = b.vertexCount;
  const pts = [p0, p1, p2, p3];
  for (const p of pts) {
    b.pos.push(p[0], p[1], p[2]);
    b.nor.push(nx, ny, nz);
    b.col.push(color[0], color[1], color[2]);
    b.paint.push(paint);
    b.glow.push(glow);
  }
  b.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

/** 双面四边形（风挡玻璃从驾驶棚内外都可见） */
function addDoubleQuad(
  b: VehicleBuilder,
  p0: V3,
  p1: V3,
  p2: V3,
  p3: V3,
  color: RGB,
  paint = 0,
): void {
  addQuad(b, p0, p1, p2, p3, color, paint);
  addQuad(b, p3, p2, p1, p0, color, paint);
}

/** 朝 +Z 的平面灯组/格栅面片（2 tris） */
function addFrontQuad(
  b: VehicleBuilder,
  cx: number,
  cy: number,
  z: number,
  w: number,
  h: number,
  color: RGB,
  paint = 0,
  glow = 0,
): void {
  const hw = w * 0.5;
  const hh = h * 0.5;
  addQuad(
    b,
    [cx - hw, cy - hh, z],
    [cx + hw, cy - hh, z],
    [cx + hw, cy + hh, z],
    [cx - hw, cy + hh, z],
    color,
    paint,
    glow,
  );
}

/** 朝 -Z 的尾灯/牌照面片（2 tris） */
function addRearQuad(
  b: VehicleBuilder,
  cx: number,
  cy: number,
  z: number,
  w: number,
  h: number,
  color: RGB,
  paint = 0,
  glow = 0,
): void {
  const hw = w * 0.5;
  const hh = h * 0.5;
  addQuad(
    b,
    [cx + hw, cy - hh, z],
    [cx - hw, cy - hh, z],
    [cx - hw, cy + hh, z],
    [cx + hw, cy + hh, z],
    color,
    paint,
    glow,
  );
}

function lerpV3(a: V3, b: V3, t: number): V3 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function shiftV3(p: V3, d: V3): V3 {
  return [p[0] + d[0], p[1] + d[1], p[2] + d[2]];
}

/**
 * 风挡玻璃反射高光带：在四边形（p0 下左、p1 下右、p2 上右、p3 上左）内
 * 从下沿 uA..uB 斜向上切一条高光带，营造蓝灰玻璃的天空反光。
 */
function addGlassSheen(
  b: VehicleBuilder,
  p0: V3,
  p1: V3,
  p2: V3,
  p3: V3,
  uA: number,
  uB: number,
  skew: number,
  offset: V3,
  color: RGB = GLASS_SHEEN,
): void {
  // 宽幅柔和天空反光底带（略宽、略退后，避免与高光带共面闪烁）
  const softA = Math.max(0, uA - 0.09);
  const softB = Math.min(1, uB + 0.1);
  const softOffset: V3 = [offset[0] * 0.55, offset[1] * 0.55, offset[2] * 0.55];
  addQuad(
    b,
    shiftV3(lerpV3(p0, p1, softA), softOffset),
    shiftV3(lerpV3(p0, p1, softB), softOffset),
    shiftV3(lerpV3(p3, p2, softB - skew), softOffset),
    shiftV3(lerpV3(p3, p2, softA - skew), softOffset),
    GLASS_SHEEN_SOFT,
  );
  // 窄亮高光带（斜切反光）
  const bl = shiftV3(lerpV3(p0, p1, uA), offset);
  const br = shiftV3(lerpV3(p0, p1, uB), offset);
  const tr = shiftV3(lerpV3(p3, p2, uB - skew), offset);
  const tl = shiftV3(lerpV3(p3, p2, uA - skew), offset);
  addQuad(b, bl, br, tr, tl, color);
}

/**
 * 山东济宁 鲁H 牌照（蓝牌：轿车 / 微面 / 三轮货车 / 城乡公交；绿牌：老头乐新能源）：
 * 白色外边框 + 内嵌蓝/绿底板 + 高对比白色 “鲁 H·xxxxx” 字符组合
 * （鲁 = 三横块，H = 两竖一横，圆点 + 5 位序号块）。
 * 前牌照观察者右手为 +X、后牌照观察者右手为 -X，字符按观察方向排布 → 前后均 0 镜像。
 * 总 28 tris（边框 2 + 底板 2 + 鲁 6 + H 6 + 点 2 + 5 位序号 10）。
 */
function addPlate(
  b: VehicleBuilder,
  face: 'front' | 'rear',
  cx: number,
  cy: number,
  z: number,
  w: number,
  h: number,
  base: RGB = PLATE_BLUE,
  accent: RGB = PLATE_WHITE,
): void {
  const quad = face === 'front' ? addFrontQuad : addRearQuad;
  const out = face === 'front' ? 0.002 : -0.002;
  // 白色外边框（整幅）→ 内嵌蓝/绿底板（留白边）
  quad(b, cx, cy, z, w, h, accent);
  const margin = Math.min(w, h) * 0.05;
  const fw = w - margin * 2;
  const fh = h - margin * 2;
  quad(b, cx, cy, z + out * 0.4, fw, fh, base);
  // 阅读方向：前牌照 +X 向右；后牌照 -X 向右（防止字符顺序镜像）
  const dir = face === 'front' ? 1 : -1;
  const zG = z + out * 0.85;
  const gh = fh * 0.54;
  const gy = cy + fh * 0.02;
  const glyph = (rel: number, dy: number, gw: number, ghh: number): void => {
    quad(b, cx + dir * rel * fw, gy + dy, zG, gw * fw, ghh, accent);
  };
  // “鲁”：上横 + 下宽横 + 中竖
  glyph(-0.35, gh * 0.28, 0.13, gh * 0.2);
  glyph(-0.35, -gh * 0.18, 0.16, gh * 0.26);
  glyph(-0.35, gh * 0.03, 0.036, gh * 0.64);
  // “H”：左竖 + 右竖 + 中横
  glyph(-0.205, 0, 0.032, gh);
  glyph(-0.135, 0, 0.032, gh);
  glyph(-0.17, 0, 0.12, gh * 0.22);
  // 分隔圆点 “·”
  glyph(-0.06, -gh * 0.28, 0.026, gh * 0.15);
  // 5 位序号块，居中均布
  const gw = 0.065;
  const gap = 0.027;
  for (let i = 0; i < 5; i++) {
    const rel = -0.01 + gw * 0.5 + i * (gw + gap);
    glyph(rel, 0, gw, gh * 0.92);
  }
}

/**
 * 后视镜深色镜面（朝车尾 -Z）：深色 GLASS 面 + 斜向柔和天空反光细条（4 tris）。
 * 位于镜壳后立面 zRear 略前处，左右两侧通用。
 */
function addMirrorGlass(
  b: VehicleBuilder,
  cx: number,
  cy: number,
  zRear: number,
  w: number,
  h: number,
): void {
  addRearQuad(b, cx, cy, zRear, w, h, GLASS);
  addRearQuad(b, cx - w * 0.16, cy + h * 0.2, zRear - 0.0008, w * 0.38, h * 0.24, GLASS_SHEEN_SOFT);
}

/**
 * 机盖中央隆起（power bulge）顶面片：朝上四边形，从车头 zFront 到 zRear。
 * 顶点顺序 (-x, zFront) → (+x, zFront) → (+x, zRear) → (-x, zRear) 保证法线 +Y。
 */
function addHoodTopQuad(
  b: VehicleBuilder,
  xHalf: number,
  yFront: number,
  zFront: number,
  yRear: number,
  zRear: number,
  color: RGB,
  paint = 1,
): void {
  addQuad(
    b,
    [-xHalf, yFront, zFront],
    [xHalf, yFront, zFront],
    [xHalf, yRear, zRear],
    [-xHalf, yRear, zRear],
    color,
    paint,
  );
}

/**
 * 机盖隆起侧翼斜面（朝上 + 朝外，作为折线阴影面）：
 * side=-1 为左侧斜面，+1 为右侧斜面；从内缘 (xIn, yIn) 斜落到外缘 (xOut, yOut)。
 */
function addHoodBevelQuad(
  b: VehicleBuilder,
  side: -1 | 1,
  xIn: number,
  xOut: number,
  yInFront: number,
  yOutFront: number,
  zFront: number,
  yInRear: number,
  yOutRear: number,
  zRear: number,
  color: RGB,
  paint = 1,
): void {
  if (side < 0) {
    addQuad(
      b,
      [-xOut, yOutFront, zFront],
      [-xIn, yInFront, zFront],
      [-xIn, yInRear, zRear],
      [-xOut, yOutRear, zRear],
      color,
      paint,
    );
  } else {
    addQuad(
      b,
      [xIn, yInFront, zFront],
      [xOut, yOutFront, zFront],
      [xOut, yOutRear, zRear],
      [xIn, yInRear, zRear],
      color,
      paint,
    );
  }
}

/**
 * 车身侧面四边形（朝外 ±X）。xb/xt 均为半宽正值，side = -1 为车身左侧（-X）。
 * 底边 zRear→zFront，顶边 ztRear→ztFront，可形成梯形车窗 / 立柱。
 */
function addSidePatch(
  b: VehicleBuilder,
  side: -1 | 1,
  xb: number,
  yb: number,
  zbRear: number,
  zbFront: number,
  xt: number,
  yt: number,
  ztRear: number,
  ztFront: number,
  color: RGB,
  paint = 0,
  glow = 0,
): void {
  const bx = xb * side;
  const tx = xt * side;
  if (side < 0) {
    addQuad(
      b,
      [bx, yb, zbRear],
      [bx, yb, zbFront],
      [tx, yt, ztFront],
      [tx, yt, ztRear],
      color,
      paint,
      glow,
    );
  } else {
    addQuad(
      b,
      [bx, yb, zbFront],
      [bx, yb, zbRear],
      [tx, yt, ztRear],
      [tx, yt, ztFront],
      color,
      paint,
      glow,
    );
  }
}

/** 朝指定方向的圆片（车灯光学镜面，8 边 = 8 tris） */
function addDisc(
  b: VehicleBuilder,
  x: number,
  y: number,
  z: number,
  radius: number,
  face: 'front' | 'back' | 'left' | 'right',
  color: RGB,
  segments: 5 | 8 = 8,
  glow = 0,
): void {
  let ry = 0;
  if (face === 'back') ry = Math.PI;
  else if (face === 'left') ry = -Math.PI / 2;
  else if (face === 'right') ry = Math.PI / 2;
  _tmpEuler.set(0, ry, 0);
  _tmpQuat.setFromEuler(_tmpEuler);
  _tmpPos.set(x, y, z);
  _tmpScale.set(radius, radius, 1);
  _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
  b.add(segments === 8 ? CIRCLE_8 : CIRCLE_5, _tmpMat, color, 0, glow);
}

/** 低模头部（正二十面体，20 tris） */
function addHeadIco(
  b: VehicleBuilder,
  x: number,
  y: number,
  z: number,
  sx: number,
  sy: number,
  sz: number,
  color: RGB,
  paint = 0,
): void {
  _tmpEuler.set(0, 0.35, 0);
  _tmpQuat.setFromEuler(_tmpEuler);
  _tmpPos.set(x, y, z);
  _tmpScale.set(sx, sy, sz);
  _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
  b.add(ICO_UNIT, _tmpMat, color, paint);
}

/**
 * 沿车轮外沿的弧形挡泥瓦 / 轮拱（每段 2 tris）。
 * 角度单位为度，从 +Z（车头方向）向 +Y（天顶）递增；90° 为正上方。
 * 中心在 (cy, cz) 的 YZ 平面内，宽 width 沿 X 轴居中于 cx。
 */
function addFenderArc(
  b: VehicleBuilder,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  width: number,
  degStart: number,
  degEnd: number,
  segments: number,
  color: RGB,
  paint = 0,
): void {
  const a0 = (degStart * Math.PI) / 180;
  const a1 = (degEnd * Math.PI) / 180;
  const hw = width * 0.5;
  for (let i = 0; i < segments; i++) {
    const t0 = a0 + ((a1 - a0) * i) / segments;
    const t1 = a0 + ((a1 - a0) * (i + 1)) / segments;
    const y0 = cy + Math.sin(t0) * radius;
    const z0 = cz + Math.cos(t0) * radius;
    const y1 = cy + Math.sin(t1) * radius;
    const z1 = cz + Math.cos(t1) * radius;
    addQuad(
      b,
      [cx - hw, y0, z0],
      [cx + hw, y0, z0],
      [cx + hw, y1, z1],
      [cx - hw, y1, z1],
      color,
      paint,
    );
  }
}

/**
 * 可见轮拱饰环：位于固定侧平面 x = sideX 的半环形深色轮眉（内径 rIn、外径 rOut，
 * 角度从 +Z 向 +Y 递增）。与 addFenderArc（沿 X 轴向的窄胎面瓦）不同，该环面正对
 * 车侧视角，从侧面 / 3/4 视角都能读出清晰的轮拱轮廓，三角面数与 addFenderArc 相同。
 */
function addWheelArchRing(
  b: VehicleBuilder,
  side: -1 | 1,
  x: number,
  cy: number,
  cz: number,
  rIn: number,
  rOut: number,
  degStart: number,
  degEnd: number,
  segments: number,
  color: RGB,
  paint = 0,
): void {
  const a0 = (degStart * Math.PI) / 180;
  const a1 = (degEnd * Math.PI) / 180;
  const px = x * side;
  for (let i = 0; i < segments; i += 1) {
    const t0 = a0 + ((a1 - a0) * i) / segments;
    const t1 = a0 + ((a1 - a0) * (i + 1)) / segments;
    const s0 = Math.sin(t0);
    const c0 = Math.cos(t0);
    const s1 = Math.sin(t1);
    const c1 = Math.cos(t1);
    const i0: V3 = [px, cy + s0 * rIn, cz + c0 * rIn];
    const i1: V3 = [px, cy + s1 * rIn, cz + c1 * rIn];
    const o0: V3 = [px, cy + s0 * rOut, cz + c0 * rOut];
    const o1: V3 = [px, cy + s1 * rOut, cz + c1 * rOut];
    if (side > 0) {
      addQuad(b, i0, i1, o1, o0, color, paint);
    } else {
      addQuad(b, i0, o0, o1, i1, color, paint);
    }
  }
}

/**
 * 轮拱环形带：沿轮眉角度从内径 rInner 铺到外径 rOuter 的四边形带。
 * xInner / xOuter 为内、外径所在侧平面 X（可相等 = 平贴，也可外移 = 外翻倒角），
 * 三角面数 = segments × 2，与 addWheelArchRing 相同。
 */
function addArchBand(
  b: VehicleBuilder,
  side: -1 | 1,
  xInner: number,
  rInner: number,
  xOuter: number,
  rOuter: number,
  cy: number,
  cz: number,
  degStart: number,
  degEnd: number,
  segments: number,
  color: RGB,
  paint = 0,
): void {
  const a0 = (degStart * Math.PI) / 180;
  const a1 = (degEnd * Math.PI) / 180;
  const xi = xInner * side;
  const xo = xOuter * side;
  for (let i = 0; i < segments; i += 1) {
    const t0 = a0 + ((a1 - a0) * i) / segments;
    const t1 = a0 + ((a1 - a0) * (i + 1)) / segments;
    const s0 = Math.sin(t0);
    const c0 = Math.cos(t0);
    const s1 = Math.sin(t1);
    const c1 = Math.cos(t1);
    const i0: V3 = [xi, cy + s0 * rInner, cz + c0 * rInner];
    const i1: V3 = [xi, cy + s1 * rInner, cz + c1 * rInner];
    const o0: V3 = [xo, cy + s0 * rOuter, cz + c0 * rOuter];
    const o1: V3 = [xo, cy + s1 * rOuter, cz + c1 * rOuter];
    if (side > 0) {
      addQuad(b, i0, i1, o1, o0, color, paint);
    } else {
      addQuad(b, i0, o0, o1, i1, color, paint);
    }
  }
}

/**
 * 轮拱外沿唇边（翼子板外翻饰边）：在既有深色轮眉环外径 rInner 处接出两段倒角——
 * ① 外翻面（由 xBody 外倾到 xBody + xProud，面朝车外略朝下）；
 * ② 回收高光唇（回收到 xBody + 0.3·xProud，面朝车外上方，午后阳光自然打亮）。
 * 让轮胎嵌在雕塑感轮拱内，而不是从平板车侧直接探出。每拱 2 × segments 个四边形。
 */
function addWheelArchFlare(
  b: VehicleBuilder,
  side: -1 | 1,
  xBody: number,
  rInner: number,
  cy: number,
  cz: number,
  degStart: number,
  degEnd: number,
  segments: number,
  color: RGB,
  lipColor: RGB,
  paint = 0,
  xProud = 0.02,
  flareWidth = 0.045,
  lipWidth = 0.025,
): void {
  const rMid = rInner + flareWidth;
  const rOuter = rMid + lipWidth;
  addArchBand(
    b,
    side,
    xBody,
    rInner,
    xBody + xProud,
    rMid,
    cy,
    cz,
    degStart,
    degEnd,
    segments,
    color,
    paint,
  );
  addArchBand(
    b,
    side,
    xBody + xProud,
    rMid,
    xBody + xProud * 0.3,
    rOuter,
    cy,
    cz,
    degStart,
    degEnd,
    segments,
    lipColor,
    paint,
  );
}

interface LoftSection {
  z: number;
  /** 半宽 */
  w: number;
  /** 底面高度 */
  y0: number;
  /** 顶面高度 */
  y1: number;
}

/**
 * 沿 Z 轴放样的 8 边倒角车身截面（用于轿车/面包车/老头乐流畅车身）。
 * 8 点截面：底左 → 左腰 → 左肩 → 左顶 → 右顶 → 右肩 → 右腰 → 底右。
 */
function buildLoftGeometry(sections: LoftSection[]): THREE.BufferGeometry {
  const RING = 8;
  const pos: number[] = [];
  const idx: number[] = [];

  for (const s of sections) {
    const w = s.w;
    const y0 = s.y0;
    const y1 = s.y1;
    const h = y1 - y0;
    const yb = y0 + Math.min(0.24, h * 0.4);
    const yt = y1 - Math.min(0.15, h * 0.3);
    const sh = w * 0.99;
    const top = w * 0.78;
    const pts: Array<[number, number]> = [
      [-w * 0.8, y0],
      [-w, yb],
      [-sh, yt],
      [-top, y1],
      [top, y1],
      [sh, yt],
      [w, yb],
      [w * 0.8, y0],
    ];
    for (const [px, py] of pts) pos.push(px, py, s.z);
  }

  for (let i = 0; i < sections.length - 1; i++) {
    for (let j = 0; j < RING; j++) {
      const j1 = (j + 1) % RING;
      const a = i * RING + j;
      const b = i * RING + j1;
      const c = (i + 1) * RING + j1;
      const d = (i + 1) * RING + j;
      idx.push(a, c, b, a, d, c);
    }
  }

  const addCap = (secIdx: number, front: boolean): void => {
    const s = sections[secIdx];
    const center = pos.length / 3;
    pos.push(0, (s.y0 + s.y1) * 0.5, s.z);
    const ringStart = secIdx * RING;
    for (let j = 0; j < RING; j++) {
      const j1 = (j + 1) % RING;
      if (front) idx.push(center, ringStart + j1, ringStart + j);
      else idx.push(center, ringStart + j, ringStart + j1);
    }
  };
  addCap(0, false);
  addCap(sections.length - 1, true);

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geom.setIndex(idx);
  geom.computeVertexNormals();
  return geom;
}

// ---------------------------------------------------------------------------
// 共享材质：顶点色 + aPaint 选择性实例色 + aGlow 黄昏车灯自发光
// ---------------------------------------------------------------------------

/** 最近一帧观测到的黄昏车灯斜坡（0 午后 / 0.34 金辉 / 1 入夜），供动态车流贴地光斑同步显隐 */
let observedLampRamp = 0;
/** 已注册的贴地车灯光斑网格：车辆材质在每次绘制前按黄昏斜坡切换显隐（不依赖每帧 update） */
const activeTrafficGlowMeshes = new Set<THREE.Object3D>();
let glowMeshesVisible = false;

function setTrafficGlowVisibility(visible: boolean): void {
  if (visible === glowMeshesVisible) return;
  glowMeshesVisible = visible;
  for (const mesh of activeTrafficGlowMeshes) mesh.visible = visible;
}

/**
 * 由场景雾色亮度推导黄昏斜坡：main.ts 的 applyTimeOfDay 会把 scene.fog.color
 * 切到午后 `#d3e0ee`（亮）→ 金辉 `#d8ab7c`（中）→ 入夜 `#1d2542`（暗），
 * 因此无需 main.ts 额外调用即可让车灯随昼夜自动点亮。
 */
function computeDuskLampRamp(
  scene: THREE.Scene | null | undefined,
  renderer?: THREE.WebGLRenderer,
): number {
  const fog = scene?.fog as THREE.Fog | undefined;
  if (fog && fog.color) {
    const c = fog.color;
    const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    return clamp((0.62 - lum) / 0.5, 0, 1);
  }
  const exposure = renderer?.toneMappingExposure;
  if (typeof exposure === 'number' && Number.isFinite(exposure)) {
    return clamp((0.62 - exposure) / 0.11, 0, 1);
  }
  return 0;
}

function createPaintAwareMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.52,
    metalness: 0.18,
  });
  const lampGlowUniform = { value: 0 };
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uLampGlow = lampGlowUniform;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute float aPaint;\nattribute float aGlow;\nvarying vec3 vLampGlow;',
      )
      .replace(
        '#include <color_vertex>',
        `vColor = vec4( 1.0 );
        #ifdef USE_COLOR
          vColor.rgb *= color;
        #endif
        #ifdef USE_INSTANCING_COLOR
          vColor.rgb *= mix( vec3( 1.0 ), instanceColor.rgb, aPaint );
        #endif
        vLampGlow = color.rgb * aGlow;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nuniform float uLampGlow;\nvarying vec3 vLampGlow;',
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        totalEmissiveRadiance += vLampGlow * uLampGlow;`,
      );
  };
  material.customProgramCacheKey = () => 'yutai-vehicle-paint-mask-glow';
  // 全车材质共享一个斜坡 uniform：每帧首次绘制该材质时由 three 上传最新值
  material.onBeforeRender = (renderer, scene) => {
    const ramp = computeDuskLampRamp(scene, renderer);
    observedLampRamp = ramp;
    lampGlowUniform.value = ramp;
    setTrafficGlowVisibility(ramp > 0.02);
  };
  return material;
}

/** 供高级用法直接创建车辆实例色材质（内部已缓存共享） */
export function createVehicleMaterial(): THREE.MeshStandardMaterial {
  return createPaintAwareMaterial();
}

// ---------------------------------------------------------------------------
// 停放车辆变体几何：aGlow 归零（熄灯），行驶车辆继续使用原几何（点灯）
// ---------------------------------------------------------------------------

const _parkedGeometryCache = new WeakMap<THREE.BufferGeometry, THREE.BufferGeometry>();

/** 获取某车型的“熄灯版”几何（共享克隆并按需缓存），用于静态停放实例 */
function getParkedGeometry(geom: THREE.BufferGeometry): THREE.BufferGeometry {
  let parked = _parkedGeometryCache.get(geom);
  if (!parked) {
    parked = geom.clone();
    const glow = parked.getAttribute('aGlow') as THREE.BufferAttribute | undefined;
    if (glow) {
      (glow.array as Float32Array).fill(0);
      glow.needsUpdate = true;
    }
    parked.name = `${geom.name || 'vehicle'}-parked`;
    _parkedGeometryCache.set(geom, parked);
  }
  return parked;
}

// ===========================================================================
// 电瓶车（两轮电动车，目标 ≤ 320 tris；遮阳棚变体 ≤ 350 tris）
// 车头朝 +Z，原点位于两轮中点地面。
// 对齐实景：流线腿挡 + 弧形前挡泥瓦 + 前车筐 + 圆大灯 + 后货架/载人软垫 + 后视镜 + 脚撑。
// ===========================================================================

function addEbikeBody(b: VehicleBuilder): void {
  // 车轮（黑色橡胶胎 + 合金轮毂盖）
  addWheel(b, 0, 0.24, 0.58, 0.24, 0.085, 7, true, HUB_BRIGHT);
  addWheel(b, 0, 0.24, -0.5, 0.24, 0.085, 7, true, HUB_BRIGHT);

  // 踏板 / 底盘
  addBox(b, 0, 0.3, 0.06, 0.3, 0.06, 0.56, DARK_PLASTIC, 0);

  // 后车身（座桶 + 电池仓，可染色）
  addBox(b, 0, 0.54, -0.42, 0.3, 0.32, 0.54, WHITE, 1);

  // 流线腿挡（前护板，可染色）
  addBox(b, 0, 0.68, 0.32, 0.38, 0.68, 0.07, WHITE, 1, -0.22, 0, 0);

  // 弧形前挡泥瓦（可染色）
  addFenderArc(b, 0, 0.24, 0.58, 0.285, 0.12, 35, 155, 4, WHITE, 1);

  // 山东街头挡风被（绗缝护腿围裙：上 / 下两片折面 + 两道深色绗缝线）
  addQuad(
    b,
    [-0.24, 0.66, 0.455],
    [0.24, 0.66, 0.455],
    [0.21, 0.98, 0.395],
    [-0.21, 0.98, 0.395],
    WIND_APRON,
    0,
  );
  addQuad(
    b,
    [-0.22, 0.38, 0.375],
    [0.22, 0.38, 0.375],
    [0.24, 0.66, 0.455],
    [-0.24, 0.66, 0.455],
    WIND_APRON,
    0,
  );
  addQuad(
    b,
    [-0.235, 0.76, 0.4403],
    [0.235, 0.76, 0.4403],
    [0.235, 0.8, 0.4328],
    [-0.235, 0.8, 0.4328],
    QUILT_SEAM,
    0,
  );
  addQuad(
    b,
    [-0.23, 0.52, 0.419],
    [0.23, 0.52, 0.419],
    [0.23, 0.56, 0.4304],
    [-0.23, 0.56, 0.4304],
    QUILT_SEAM,
    0,
  );

  // 前叉（踏板车单中叉）
  addBox(b, 0, 0.48, 0.54, 0.055, 0.42, 0.055, DARK_PLASTIC, 0, 0.2, 0, 0);

  // 车把 + 立管
  addBox(b, 0, 1.04, 0.34, 0.56, 0.045, 0.05, DARK_PLASTIC, 0);
  addBox(b, 0, 0.9, 0.36, 0.065, 0.3, 0.07, DARK_PLASTIC, 0, -0.15, 0, 0);

  // 圆形镀铬大灯（灯罩 + 高亮圆灯面，黄昏自发光）
  addBox(b, 0, 0.86, 0.405, 0.15, 0.15, 0.07, CHROME, 0);
  addDisc(b, 0, 0.86, 0.445, 0.068, 'front', HEADLIGHT, 8, GLOW_EBIKE);

  // 前钢丝车筐（浅灰金属筐 + 深色内胆）
  addBox(b, 0, 0.9, 0.56, 0.34, 0.24, 0.27, BASKET_GRAY, 0);
  addBox(b, 0, 0.985, 0.56, 0.29, 0.045, 0.22, BASKET_DARK, 0);

  // 坐垫
  addBox(b, 0, 0.74, -0.26, 0.28, 0.09, 0.46, LEATHER, 0);

  // 后货架 + 载人软垫
  addBox(b, 0, 0.8, -0.66, 0.3, 0.035, 0.34, DARK_PLASTIC, 0);
  addBox(b, 0, 0.865, -0.63, 0.25, 0.075, 0.28, rgb(0x2a2224), 0);

  // 后尾箱（山东电瓶车常见 ABS 储物箱：箱体 + 箱盖缝 + 镀铬锁扣 + 红色反光条）
  addBox(b, 0, 1.0, -0.72, 0.34, 0.2, 0.28, TRUNK_ABS, 0);
  addRearQuad(b, 0, 1.06, -0.861, 0.3, 0.016, rgb(0x444b52));
  addRearQuad(b, 0, 1.025, -0.8612, 0.05, 0.03, CHROME);
  addRearQuad(b, 0, 0.945, -0.8612, 0.16, 0.028, REFLECTOR);

  // 左右后视镜
  addBox(b, -0.31, 1.1, 0.35, 0.085, 0.065, 0.025, DARK_PLASTIC, 0);
  addBox(b, 0.31, 1.1, 0.35, 0.085, 0.065, 0.025, DARK_PLASTIC, 0);

  // 脚撑
  addBox(b, -0.17, 0.16, -0.08, 0.025, 0.32, 0.025, DARK_PLASTIC, 0, 0, 0, 0.35);

  // 尾灯 / 反光片（红，黄昏自发光）
  addRearQuad(b, 0, 0.66, -0.692, 0.12, 0.05, REFLECTOR, 0, GLOW_EBIKE);
}

export function buildEbikeGeometry(): THREE.BufferGeometry {
  const b = new VehicleBuilder();
  addEbikeBody(b);
  return b.toGeometry();
}

/**
 * 电瓶车 + 坐姿本地骑手（80 tris）：夹克/袖子随实例色板微调（aPaint = 0.82），
 * 双手落在车把上，深色长发/短发 + 灰棕肤色，供动态车流使用。
 */
function addEbikeRider(b: VehicleBuilder): void {
  // 躯干（夹克）
  addBox(b, 0, 1.02, -0.19, 0.34, 0.46, 0.25, JACKET_BASE, 0.82, 0.14, 0, 0);
  // 头（低模正二十面体）
  addHeadIco(b, 0, 1.36, -0.085, 0.1, 0.12, 0.105, SKIN, 0);
  // 头发 / 帽顶
  addBox(b, 0, 1.435, -0.1, 0.205, 0.075, 0.215, HAIR, 0);
  // 双臂（袖子，握车把）
  addBox(b, -0.185, 1.115, 0.1, 0.085, 0.09, 0.48, JACKET_BASE, 0.82, 0.28, 0, 0);
  addBox(b, 0.185, 1.115, 0.1, 0.085, 0.09, 0.48, JACKET_BASE, 0.82, 0.28, 0, 0);
  // 双腿并拢踩踏板
  addBox(b, 0, 0.64, -0.03, 0.3, 0.15, 0.56, TROUSERS, 0, 0.86, 0, 0);
}

export function buildEbikeRiderGeometry(): THREE.BufferGeometry {
  const b = new VehicleBuilder();
  addEbikeBody(b);
  addEbikeRider(b);
  return b.toGeometry();
}

/**
 * 山东遮阳棚电瓶车：拱形蓝帆布遮阳棚（双弧面顶 / 底面 + 深色棚骨 + 前后檐帘 + 前后支杆）。
 * 棚顶最高 y ≈ 1.66（避让骑手头部 y ≈ 1.47），全部杆件自车把 / 后货架起，minY 保持 0。
 * 三角面数：顶面 8 + 底面 8 + 棚骨 12 + 檐帘 4 + 支杆 8 = 40 tris。
 */
function addEbikeCanopy(b: VehicleBuilder): void {
  const stations = [
    { z: 0.46, edge: 1.48, crown: 1.6 },
    { z: -0.2, edge: 1.54, crown: 1.66 },
    { z: -0.86, edge: 1.48, crown: 1.6 },
  ] as const;
  for (let i = 0; i < 2; i++) {
    const A = stations[i];
    const B = stations[i + 1];
    // 顶面（左弧面 / 右弧面）
    addQuad(b, [-0.36, A.edge, A.z], [0, A.crown, A.z], [0, B.crown, B.z], [-0.36, B.edge, B.z], CANOPY_BLUE, 0);
    addQuad(b, [0, A.crown, A.z], [0.36, A.edge, A.z], [0.36, B.edge, B.z], [0, B.crown, B.z], CANOPY_BLUE, 0);
    // 底面（深一号蓝，仰视 / 侧 3/4 可见）
    addQuad(b, [0, B.crown, B.z], [0, A.crown, A.z], [-0.36, A.edge, A.z], [-0.36, B.edge, B.z], CANOPY_UNDER, 0);
    addQuad(b, [0, B.crown, B.z], [0.36, B.edge, B.z], [0.36, A.edge, A.z], [0, A.crown, A.z], CANOPY_UNDER, 0);
  }
  // 三道深色弧形棚骨（前 / 中 / 后）
  for (const S of stations) {
    const zf = S.z + 0.018;
    const zr = S.z - 0.018;
    addQuad(b, [-0.36, S.edge + 0.004, zf], [0, S.crown + 0.004, zf], [0, S.crown + 0.004, zr], [-0.36, S.edge + 0.004, zr], CANOPY_RIB, 0);
    addQuad(b, [0, S.crown + 0.004, zf], [0.36, S.edge + 0.004, zf], [0.36, S.edge + 0.004, zr], [0, S.crown + 0.004, zr], CANOPY_RIB, 0);
  }
  // 前 / 后檐帘
  addFrontQuad(b, 0, 1.5, 0.466, 0.68, 0.055, CANOPY_UNDER);
  addRearQuad(b, 0, 1.455, -0.872, 0.68, 0.07, CANOPY_UNDER);
  // 前后支杆（自车把 / 后货架斜撑到棚沿，双面折片）
  for (const side of [-1, 1] as const) {
    addSidePatch(b, side, 0.3, 1.02, 0.35, 0.385, 0.32, 1.48, 0.43, 0.465, CANOPY_RIB, 0);
    addSidePatch(b, side, 0.3, 0.88, -0.74, -0.7, 0.32, 1.48, -0.88, -0.84, CANOPY_RIB, 0);
  }
}

/** 山东遮阳棚电瓶车（原装车体 + 挡风被 + 拱形蓝帆布遮阳棚），供 propAssembler 可选实例化 */
export function buildCanopyEbikeGeometry(): THREE.BufferGeometry {
  const b = new VehicleBuilder();
  addEbikeBody(b);
  addEbikeCanopy(b);
  return b.toGeometry();
}

/** 山东遮阳棚电瓶车 + 骑手（供动态车流可选使用） */
export function buildCanopyEbikeRiderGeometry(): THREE.BufferGeometry {
  const b = new VehicleBuilder();
  addEbikeBody(b);
  addEbikeRider(b);
  addEbikeCanopy(b);
  return b.toGeometry();
}

// ===========================================================================
// 鲁西南棚式三蹦子（电动三轮货车，目标 ≤ 610 tris；货物变体 1/2 各 ≤ 660 tris）
// 车头朝 +Z：前单轮 + 蓝色前挡泥瓦 + 内凹风挡驾驶棚（A/B 柱 + 顶棚遮阳檐）
// + 双矩形大灯（暗色灯框）+ 瓦楞蓝/红槽钢货厢（顶轨 / 防擦条 / 后保险杠）
// + 双后轮（后轮拱）+ 篷布卷与货箱 + 后视镜。
// ===========================================================================

/**
 * 三轮车货厢载荷变体 0：捆扎篷布卷 + 暖色瓦楞纸箱（局部高出栏板，打破平顶方盒轮廓）。
 * （Wave 10 默认货物，保持既有 buildTricycleGeometry 外观不变）
 */
function addTricycleCargoTarpBoxes(b: VehicleBuilder): void {
  addBox(b, 0, 0.89, -1.15, 0.86, 0.31, 0.42, TARP, 0);
  // 篷布卷捆扎绳带（顶面两道 + 后立面两道）
  for (const zc of [-1.28, -1.02] as const) {
    addQuad(
      b,
      [-0.42, 1.046, zc + 0.0175],
      [0.42, 1.046, zc + 0.0175],
      [0.42, 1.046, zc - 0.0175],
      [-0.42, 1.046, zc - 0.0175],
      ROPE,
      0,
    );
  }
  addRearQuad(b, -0.22, 0.89, -1.361, 0.035, 0.3, ROPE);
  addRearQuad(b, 0.22, 0.89, -1.361, 0.035, 0.3, ROPE);
  // 大纸箱 + 封箱胶带 / 白色货运标签
  addBox(b, 0.18, 1.04, -0.42, 0.46, 0.55, 0.48, CARD, 0);
  addQuad(
    b,
    [0.145, 1.3165, -0.19],
    [0.215, 1.3165, -0.19],
    [0.215, 1.3165, -0.65],
    [0.145, 1.3165, -0.65],
    CARD_TAPE,
    0,
  );
  addRearQuad(b, 0.18, 1.2, -0.6608, 0.05, 0.23, CARD_TAPE);
  addRearQuad(b, 0.3, 1.08, -0.6612, 0.1, 0.085, PLATE_WHITE);
  // 小纸箱
  addBox(b, -0.24, 0.96, -0.8, 0.34, 0.45, 0.38, CARD, 0);
}

/** 竹编筐（方口编织篮：竹色箱体 + 顶部深色内口 + 深色竹筐沿 / 编织带） */
function addBambooBasket(
  b: VehicleBuilder,
  cx: number,
  cz: number,
  w: number,
  h: number,
  d: number,
): void {
  const cy = 0.735 + h * 0.5;
  const top = 0.735 + h;
  addBox(b, cx, cy, cz, w, h, d, BAMBOO, 0);
  // 顶部筐沿（深一号竹色，略宽）+ 深色内口（俯视可见的中空感）
  addQuad(
    b,
    [cx - w * 0.52, top + 0.001, cz + d * 0.52],
    [cx + w * 0.52, top + 0.001, cz + d * 0.52],
    [cx + w * 0.52, top + 0.001, cz - d * 0.52],
    [cx - w * 0.52, top + 0.001, cz - d * 0.52],
    BAMBOO_DARK,
    0,
  );
  const iw = w * 0.38;
  const id = d * 0.38;
  addQuad(
    b,
    [cx - iw, top + 0.003, cz + id],
    [cx + iw, top + 0.003, cz + id],
    [cx + iw, top + 0.003, cz - id],
    [cx - iw, top + 0.003, cz - id],
    BED_INNER,
    0,
  );
  // 后立面两道深色编织带
  addRearQuad(b, cx, cy + h * 0.18, cz - d * 0.5 - 0.001, w * 0.86, h * 0.09, BAMBOO_DARK);
  addRearQuad(b, cx, cy - h * 0.18, cz - d * 0.5 - 0.001, w * 0.86, h * 0.09, BAMBOO_DARK);
}

/** 水果木箱（木色箱体 + 顶部 2~3 块水果色块 + 后立面深色板条） */
function addFruitCrate(
  b: VehicleBuilder,
  baseY: number,
  cx: number,
  cz: number,
  w: number,
  h: number,
  d: number,
  fruits: readonly RGB[],
): void {
  const cy = baseY + h * 0.5;
  const top = baseY + h;
  addBox(b, cx, cy, cz, w, h, d, CRATE_WOOD, 0);
  // 顶部水果（小方块，颜色区分苹果 / 柑橘 / 青果）
  const fw = w * 0.24;
  const fd = d * 0.3;
  const fh = 0.016;
  const n = fruits.length;
  for (let i = 0; i < n; i++) {
    const fx = cx - w * 0.28 + (i * w * 0.56) / Math.max(1, n - 1);
    const fz = cz + (i % 2 === 0 ? d * 0.12 : -d * 0.12);
    addQuad(
      b,
      [fx - fw * 0.5, top + 0.002, fz + fd * 0.5],
      [fx + fw * 0.5, top + 0.002, fz + fd * 0.5],
      [fx + fw * 0.5, top + 0.002, fz - fd * 0.5],
      [fx - fw * 0.5, top + 0.002, fz - fd * 0.5],
      fruits[i],
      0,
    );
  }
  // 后立面木条板缝
  addRearQuad(b, cx, cy + h * 0.16, cz - d * 0.5 - 0.001, w * 0.88, h * 0.07, BAMBOO_DARK);
  addRearQuad(b, cx, cy - h * 0.2, cz - d * 0.5 - 0.001, w * 0.88, h * 0.07, BAMBOO_DARK);
}

/** 捆扎帆布包裹（TARP 方包 + 十字捆扎绳带） */
function addWrappedParcel(
  b: VehicleBuilder,
  baseY: number,
  cx: number,
  cz: number,
  w: number,
  h: number,
  d: number,
  ropes: number,
): void {
  const cy = baseY + h * 0.5;
  const top = baseY + h;
  addBox(b, cx, cy, cz, w, h, d, TARP, 0);
  for (let i = 0; i < ropes; i++) {
    const t = ropes === 1 ? 0 : -0.5 + i / (ropes - 1);
    const zc = cz + t * d * 0.46;
    addQuad(
      b,
      [cx - w * 0.5 + 0.01, top + 0.002, zc + 0.018],
      [cx + w * 0.5 - 0.01, top + 0.002, zc + 0.018],
      [cx + w * 0.5 - 0.01, top + 0.002, zc - 0.018],
      [cx - w * 0.5 + 0.01, top + 0.002, zc - 0.018],
      ROPE,
      0,
    );
  }
  addRearQuad(b, cx, cy, cz - d * 0.5 - 0.001, 0.04, h * 0.82, ROPE);
}

/**
 * 三轮车货厢载荷变体 1：竹编筐 + 叠放水果木箱（苹果 / 柑橘 / 青果）。
 */
function addTricycleCargoFruit(b: VehicleBuilder): void {
  // 左后高身竹编筐（筐口略高于栏板，侧面可见竹编轮廓）
  addBambooBasket(b, -0.26, -1.22, 0.36, 0.5, 0.36);
  // 右后下层水果木箱（柑橘）+ 上层小木箱（苹果，顶面水果高出栏板）
  addFruitCrate(b, 0.735, 0.2, -1.15, 0.42, 0.24, 0.34, [PRODUCE_ORANGE, PRODUCE_RED, PRODUCE_GREEN]);
  addFruitCrate(b, 0.975, 0.2, -1.15, 0.32, 0.3, 0.26, [PRODUCE_RED, PRODUCE_GREEN]);
  // 左前竹编小筐（露出竹编筐形状，前方紧邻货厢前挡板）
  addBambooBasket(b, -0.22, -0.42, 0.32, 0.26, 0.32);
  // 右前水果木箱
  addFruitCrate(b, 0.735, 0.24, -0.5, 0.36, 0.26, 0.32, [PRODUCE_GREEN, PRODUCE_ORANGE]);
}

/**
 * 三轮车货厢载荷变体 2：捆扎帆布包裹（一大一小叠放）+ 竹编筐 + 纸箱。
 */
function addTricycleCargoParcels(b: VehicleBuilder): void {
  // 后部大帆布包裹 + 顶部小包裹
  addWrappedParcel(b, 0.735, -0.08, -1.15, 0.72, 0.32, 0.44, 2);
  addWrappedParcel(b, 1.055, 0.04, -1.12, 0.46, 0.24, 0.34, 1);
  // 左前高身竹编筐（筐口略高于栏板）
  addBambooBasket(b, -0.24, -0.36, 0.34, 0.5, 0.34);
  // 右前暖色纸箱 + 封箱胶带 / 白色标签
  addBox(b, 0.24, 0.885, -0.4, 0.36, 0.3, 0.34, CARD, 0);
  addQuad(
    b,
    [0.2, 1.0365, -0.24],
    [0.28, 1.0365, -0.24],
    [0.28, 1.0365, -0.56],
    [0.2, 1.0365, -0.56],
    CARD_TAPE,
    0,
  );
  addRearQuad(b, 0.24, 0.9, -0.5712, 0.09, 0.08, PLATE_WHITE);
}

/** 按变体号选用货厢载荷（越界 / 非整数自动取模） */
function addTricycleCargo(b: VehicleBuilder, variant: number): void {
  const v =
    ((Math.floor(Number.isFinite(variant) ? variant : 0) % TRICYCLE_CARGO_VARIANT_COUNT) +
      TRICYCLE_CARGO_VARIANT_COUNT) %
    TRICYCLE_CARGO_VARIANT_COUNT;
  if (v === 1) {
    addTricycleCargoFruit(b);
  } else if (v === 2) {
    addTricycleCargoParcels(b);
  } else {
    addTricycleCargoTarpBoxes(b);
  }
}

/**
 * 三轮车车身与货厢（不含厢内货物）。cargoVariant 传入 addTricycleCargo 选用 3 种货物。
 */
function addTricycleBody(b: VehicleBuilder, cargoVariant: number): void {
  // --- 前单轮 + 前挡泥瓦 + 前叉 ---
  addWheel(b, 0, 0.26, 1.1, 0.26, 0.1, 6, true, HUB_BRIGHT);
  addFenderArc(b, 0, 0.26, 1.1, 0.315, 0.17, 18, 162, 4, WHITE, 1);
  // 前叉（左右各一片薄板，2 tris/片）
  for (const side of [-1, 1] as const) {
    addSidePatch(
      b,
      side,
      0.085,
      0.18,
      1.05,
      1.11,
      0.085,
      0.86,
      1.13,
      1.19,
      DARK_PLASTIC,
      0,
    );
  }

  // --- 车头鼻板 + 双矩形大灯（内嵌暗色灯框）+ 中网 + 转向灯 + 前牌照 ---
  addBox(b, 0, 0.64, 1.23, 0.78, 0.42, 0.14, WHITE, 1);
  // 大灯暗色灯框（比灯面大 2~3 cm，形成内嵌灯组观感）
  addFrontQuad(b, -0.23, 0.68, 1.301, 0.25, 0.145, DARK_PLASTIC);
  addFrontQuad(b, 0.23, 0.68, 1.301, 0.25, 0.145, DARK_PLASTIC);
  addFrontQuad(b, -0.23, 0.68, 1.302, 0.2, 0.11, HEADLIGHT, 0, GLOW_HEADLIGHT);
  addFrontQuad(b, 0.23, 0.68, 1.302, 0.2, 0.11, HEADLIGHT, 0, GLOW_HEADLIGHT);
  addFrontQuad(b, 0, 0.68, 1.302, 0.18, 0.1, DARK_PLASTIC);
  // 中网镀铬横条 + 前保险杠防擦条（深色，牌照叠挂其前）
  addFrontQuad(b, 0, 0.7, 1.3025, 0.16, 0.018, CHROME);
  addFrontQuad(b, 0, 0.43, 1.3015, 0.74, 0.05, DARK_PLASTIC);
  addFrontQuad(b, -0.36, 0.56, 1.302, 0.05, 0.05, AMBER);
  addFrontQuad(b, 0.36, 0.56, 1.302, 0.05, 0.05, AMBER);
  addPlate(b, 'front', 0, 0.47, 1.302, 0.3, 0.085, PLATE_BLUE);
  // 牌照凹槽 + 下进气格栅 / 镀铬饰条 + 两侧导流口（带雾灯罩）+ 大灯镀铬眉条
  addFrontQuad(b, 0, 0.47, 1.3012, 0.36, 0.115, DARK_PLASTIC);
  addFrontQuad(b, 0, 0.585, 1.3018, 0.5, 0.035, DARK_PLASTIC);
  addFrontQuad(b, 0, 0.585, 1.3024, 0.44, 0.012, CHROME);
  for (const sx of [-1, 1] as const) {
    addFrontQuad(b, sx * 0.3, 0.48, 1.3018, 0.12, 0.04, DARK_PLASTIC);
    addFrontQuad(b, sx * 0.3, 0.48, 1.3024, 0.055, 0.02, HEADLIGHT, 0, GLOW_DRL);
    addFrontQuad(b, sx * 0.23, 0.762, 1.3018, 0.22, 0.012, CHROME);
  }

  // --- 驾驶棚 ---
  // 驾驶区底板
  addBox(b, 0, 0.52, 0.82, 0.86, 0.08, 0.8, SHEET_METAL, 0);
  // 驾驶区侧挡板 / 车门（可染色）
  addBox(b, -0.435, 0.82, 0.82, 0.045, 0.54, 0.76, WHITE, 1);
  addBox(b, 0.435, 0.82, 0.82, 0.045, 0.54, 0.76, WHITE, 1);
  // 车窗下沿饰条（黑色）+ 门把手 + 驾驶棚侧窗（深色玻璃 + 斜向天空反光带）
  for (const side of [-1, 1] as const) {
    addSidePatch(b, side, 0.459, 1.088, 0.44, 1.2, 0.459, 1.122, 0.44, 1.2, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.46, 0.885, 0.64, 0.82, 0.46, 0.935, 0.64, 0.82, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.447, 1.122, 0.51, 1.235, 0.441, 1.582, 0.5, 1.14, GLASS, 0);
    addSidePatch(b, side, 0.451, 1.17, 0.74, 0.88, 0.445, 1.55, 0.64, 0.77, GLASS_SHEEN, 0);
    // 侧窗下沿镀铬压条 + B 柱灰黑对比窗棂（清晰框出驾驶棚侧窗）
    addSidePatch(b, side, 0.462, 1.122, 0.505, 1.231, 0.456, 1.142, 0.504, 1.231, CHROME, 0);
    addSidePatch(b, side, 0.462, 1.05, 0.445, 0.495, 0.462, 1.6, 0.445, 0.495, MULLION, 0);
  }
  // 驾驶室后隔板（连通至顶棚）
  addBox(b, 0, 1.055, 0.46, 0.88, 1.05, 0.05, WHITE, 1);

  // 风挡下沿前围 / 仪表台（前立面可染色 + 深色上沿，形成风挡凹槽下框）
  addQuad(
    b,
    [-0.43, 0.85, 1.33],
    [0.43, 0.85, 1.33],
    [0.43, 0.905, 1.33],
    [-0.43, 0.905, 1.33],
    WHITE,
    1,
  );
  addQuad(
    b,
    [-0.43, 0.905, 1.33],
    [0.43, 0.905, 1.33],
    [0.43, 0.905, 1.2],
    [-0.43, 0.905, 1.2],
    DARK_PLASTIC,
  );

  // 内凹风挡：外框开口（下沿 y=0.905,z=1.33，半宽 0.40 → 上沿 y=1.585,z=1.17，半宽 0.38）
  // 与后退约 5 cm 的玻璃面（下沿 y=0.93,z=1.275，半宽 0.385 → 上沿 y=1.555,z=1.13，半宽 0.365）
  // 之间用深色凹槽内壁连接：下槽 / 上槽 / 左槽 / 右槽
  addQuad(
    b,
    [-0.4, 0.905, 1.33],
    [0.4, 0.905, 1.33],
    [0.385, 0.93, 1.275],
    [-0.385, 0.93, 1.275],
    DARK_PLASTIC,
  );
  addQuad(
    b,
    [-0.365, 1.555, 1.13],
    [0.365, 1.555, 1.13],
    [0.38, 1.585, 1.17],
    [-0.38, 1.585, 1.17],
    DARK_PLASTIC,
  );
  addQuad(
    b,
    [-0.4, 0.905, 1.33],
    [-0.385, 0.93, 1.275],
    [-0.365, 1.555, 1.13],
    [-0.38, 1.585, 1.17],
    DARK_PLASTIC,
  );
  addQuad(
    b,
    [0.4, 0.905, 1.33],
    [0.38, 1.585, 1.17],
    [0.365, 1.555, 1.13],
    [0.385, 0.93, 1.275],
    DARK_PLASTIC,
  );
  // 风挡玻璃（双面可见）+ 蓝灰天空反光带（位于凹槽内，不遮挡外框）
  addDoubleQuad(
    b,
    [-0.385, 0.93, 1.275],
    [0.385, 0.93, 1.275],
    [0.365, 1.555, 1.13],
    [-0.365, 1.555, 1.13],
    GLASS,
    0,
  );
  addGlassSheen(
    b,
    [-0.385, 0.93, 1.275],
    [0.385, 0.93, 1.275],
    [0.365, 1.555, 1.13],
    [-0.365, 1.555, 1.13],
    0.56,
    0.67,
    0.08,
    [0, 0.006, 0.01],
  );

  // 顶棚（可染色）+ 顶棚前檐遮阳板（顶面 / 底面 / 前缘三片）
  addBox(b, 0, 1.62, 0.88, 0.9, 0.07, 0.84, WHITE, 1);
  addQuad(
    b,
    [-0.44, 1.629, 1.4],
    [0.44, 1.629, 1.4],
    [0.44, 1.629, 1.29],
    [-0.44, 1.629, 1.29],
    ROOF_TINT,
    1,
  );
  addQuad(
    b,
    [-0.44, 1.601, 1.29],
    [0.44, 1.601, 1.29],
    [0.44, 1.601, 1.4],
    [-0.44, 1.601, 1.4],
    DARK_PLASTIC,
  );
  addQuad(
    b,
    [-0.44, 1.601, 1.4],
    [0.44, 1.601, 1.4],
    [0.44, 1.629, 1.4],
    [-0.44, 1.629, 1.4],
    ROOF_TINT,
    1,
  );
  // 双色车顶：顶棚上表面深色压光饰面（可染色，略压暗偏冷）+ 风挡上沿深色遮阳带
  addQuad(
    b,
    [-0.43, 1.6565, 1.27],
    [0.43, 1.6565, 1.27],
    [0.43, 1.6565, 0.49],
    [-0.43, 1.6565, 0.49],
    ROOF_TINT,
    1,
  );
  addQuad(
    b,
    [-0.366, 1.446, 1.1604],
    [0.366, 1.446, 1.1604],
    [0.363, 1.556, 1.1349],
    [-0.363, 1.556, 1.1349],
    GLASS_HEADER,
  );
  // 顶棚下沿（风挡上框阴影面）
  addQuad(
    b,
    [-0.43, 1.582, 1.17],
    [0.43, 1.582, 1.17],
    [0.43, 1.582, 1.3],
    [-0.43, 1.582, 1.3],
    DARK_PLASTIC,
  );
  // 前棚柱 / A 柱（微后倾；每侧 2 片折面：外侧面 + 正面，代替 12-tri 箱体）
  for (const side of [-1, 1] as const) {
    const xa = side * 0.4225;
    const xb = side * 0.3775;
    addSidePatch(b, side, 0.4225, 0.835, 1.246, 1.295, 0.4225, 1.61, 1.125, 1.174, DARK_PLASTIC, 0);
    addQuad(
      b,
      [Math.min(xa, xb), 0.835, 1.295],
      [Math.max(xa, xb), 0.835, 1.295],
      [Math.max(xa, xb), 1.61, 1.174],
      [Math.min(xa, xb), 1.61, 1.174],
      DARK_PLASTIC,
    );
  }
  // B 柱（后隔板前缘，连接门顶与顶棚；每侧 2 tris）
  for (const side of [-1, 1] as const) {
    addSidePatch(b, side, 0.46, 1.05, 0.44, 0.5, 0.46, 1.6, 0.44, 0.5, DARK_PLASTIC, 0);
  }
  // 左右后视镜（薄板双面片）
  for (const side of [-1, 1] as const) {
    const mx = side * 0.53;
    addDoubleQuad(
      b,
      [mx - 0.05, 1.125, 1.18],
      [mx + 0.05, 1.125, 1.18],
      [mx + 0.05, 1.275, 1.18],
      [mx - 0.05, 1.275, 1.18],
      DARK_PLASTIC,
    );
  }
  // 车把（顶面 + 正面两片，省去不可见的底面/背面）+ 座椅
  addQuad(
    b,
    [-0.29, 1.045, 1.065],
    [0.29, 1.045, 1.065],
    [0.29, 1.045, 1.015],
    [-0.29, 1.045, 1.015],
    DARK_PLASTIC,
  );
  addQuad(
    b,
    [-0.29, 0.995, 1.065],
    [0.29, 0.995, 1.065],
    [0.29, 1.045, 1.065],
    [-0.29, 1.045, 1.065],
    DARK_PLASTIC,
  );
  addBox(b, 0, 0.8, 0.78, 0.52, 0.1, 0.4, LEATHER, 0);
  addBox(b, 0, 1.06, 0.56, 0.5, 0.44, 0.08, LEATHER, 0);

  // --- 瓦楞槽钢货厢（可染色） ---
  // 厢底
  addBox(b, 0, 0.7, -0.71, 1.1, 0.07, 1.82, WHITE, 1);
  // 前挡板与后挡板
  addBox(b, 0, 1.01, 0.22, 1.08, 0.54, 0.05, WHITE, 1);
  addBox(b, 0, 0.95, -1.62, 1.1, 0.44, 0.05, WHITE, 1);
  // 左右瓦楞侧板：外壁 4 段折线（8 tris/侧）+ 深色内衬平板（2 tris/侧）
  const bedSegs = 4;
  const zRear = -1.6;
  const zFront = 0.2;
  const y0 = 0.735;
  const y1 = 1.17;
  for (const side of [-1, 1] as const) {
    for (let i = 0; i < bedSegs; i++) {
      const zA = zRear + ((zFront - zRear) * i) / bedSegs;
      const zB = zRear + ((zFront - zRear) * (i + 1)) / bedSegs;
      const xA = (i % 2 === 0 ? 0.545 : 0.58) * side;
      const xB = (i % 2 === 0 ? 0.58 : 0.545) * side;
      if (side > 0) {
        addQuad(b, [xB, y0, zB], [xA, y0, zA], [xA, y1, zA], [xB, y1, zB], WHITE, 1);
      } else {
        addQuad(b, [xA, y0, zA], [xB, y0, zB], [xB, y1, zB], [xA, y1, zA], WHITE, 1);
      }
    }
    // 深色内衬平板（内部背光阴影，不像外板那样随车漆泛亮）
    if (side > 0) {
      addQuad(
        b,
        [0.52, y0, zRear],
        [0.52, y0, zFront],
        [0.52, y1, zFront],
        [0.52, y1, zRear],
        BED_INNER,
        0,
      );
    } else {
      addQuad(
        b,
        [-0.52, y0, zFront],
        [-0.52, y0, zRear],
        [-0.52, y1, zRear],
        [-0.52, y1, zFront],
        BED_INNER,
        0,
      );
    }
  }
  // 深色厢底钢板 + 前挡板内侧深色衬面
  addQuad(
    b,
    [-0.51, 0.736, 0.19],
    [0.51, 0.736, 0.19],
    [0.51, 0.736, -1.59],
    [-0.51, 0.736, -1.59],
    BED_FLOOR,
    0,
  );
  addQuad(
    b,
    [0.52, 0.735, 0.194],
    [-0.52, 0.735, 0.194],
    [-0.52, 1.17, 0.194],
    [0.52, 1.17, 0.194],
    BED_INNER,
    0,
  );
  // 货厢上沿护轨（左右外立面 + 两侧窄顶沿，中空敞口便于看到货物 / 打破平顶方盒感）
  addSidePatch(b, -1, 0.62, 1.17, -1.62, 0.22, 0.62, 1.215, -1.62, 0.22, SHEET_METAL, 0);
  addSidePatch(b, 1, 0.62, 1.17, -1.62, 0.22, 0.62, 1.215, -1.62, 0.22, SHEET_METAL, 0);
  addQuad(
    b,
    [-0.62, 1.215, 0.22],
    [-0.52, 1.215, 0.22],
    [-0.52, 1.215, -1.62],
    [-0.62, 1.215, -1.62],
    SHEET_METAL,
  );
  addQuad(
    b,
    [0.52, 1.215, 0.22],
    [0.62, 1.215, 0.22],
    [0.62, 1.215, -1.62],
    [0.52, 1.215, -1.62],
    SHEET_METAL,
  );
  addSidePatch(b, -1, 0.59, 0.93, -1.56, 0.16, 0.59, 0.975, -1.56, 0.16, SHEET_METAL, 0);
  addSidePatch(b, 1, 0.59, 0.93, -1.56, 0.16, 0.59, 0.975, -1.56, 0.16, SHEET_METAL, 0);
  // 货厢侧板竖向加强筋（位于瓦楞脊线处）
  for (const side of [-1, 1] as const) {
    addSidePatch(b, side, 0.584, 0.76, -1.175, -1.125, 0.584, 1.16, -1.175, -1.125, SHEET_METAL, 0);
    addSidePatch(b, side, 0.584, 0.76, -0.275, -0.225, 0.584, 1.16, -0.275, -0.225, SHEET_METAL, 0);
    // 金属包角立柱（前 / 后）+ 顶沿镀铬细饰条
    addSidePatch(b, side, 0.598, 0.735, 0.17, 0.24, 0.598, 1.215, 0.17, 0.24, SHEET_METAL, 0);
    addSidePatch(b, side, 0.598, 0.735, -1.65, -1.58, 0.598, 1.215, -1.65, -1.58, SHEET_METAL, 0);
    const xIn = side > 0 ? 0.585 : -0.62;
    const xOut = side > 0 ? 0.62 : -0.585;
    addQuad(
      b,
      [xIn, 1.217, 0.21],
      [xOut, 1.217, 0.21],
      [xOut, 1.217, -1.61],
      [xIn, 1.217, -1.61],
      CHROME,
      0,
    );
  }

  // 双后轮（仅外侧轮毂盖）+ 后轮拱（轮胎净空 5.5 cm，低于厢底沿）
  addWheel(b, -0.5, 0.28, -0.8, 0.28, 0.11, 6, true, HUB_BRIGHT, undefined, -1);
  addWheel(b, 0.5, 0.28, -0.8, 0.28, 0.11, 6, true, HUB_BRIGHT, undefined, 1);
  addWheelArchRing(b, -1, 0.572, 0.28, -0.8, 0.3, 0.355, 15, 165, 3, DARK_PLASTIC, 0);
  addWheelArchRing(b, 1, 0.572, 0.28, -0.8, 0.3, 0.355, 15, 165, 3, DARK_PLASTIC, 0);
  // 后轮拱外翻唇边（黑色塑料轮眉倒角，轮胎嵌入雕塑感拱唇）
  addWheelArchFlare(b, -1, 0.572, 0.355, 0.28, -0.8, 15, 165, 3, DARK_PLASTIC, DARK_PLASTIC, 0, 0.018, 0.025, 0.015);
  addWheelArchFlare(b, 1, 0.572, 0.355, 0.28, -0.8, 15, 165, 3, DARK_PLASTIC, DARK_PLASTIC, 0, 0.018, 0.025, 0.015);
  // 前后挡泥板（深色）
  addRearQuad(b, 0, 0.15, 0.83, 0.17, 0.16, DARK_PLASTIC);
  addRearQuad(b, -0.5, 0.16, -1.1, 0.18, 0.18, DARK_PLASTIC);
  addRearQuad(b, 0.5, 0.16, -1.1, 0.18, 0.18, DARK_PLASTIC);

  // 尾门框（上下横梁 + 左右立柱）+ 中置锁扣（暗底 + 镀铬拉手）
  addRearQuad(b, 0, 1.15, -1.646, 1.06, 0.035, SHEET_METAL);
  addRearQuad(b, 0, 0.75, -1.646, 1.06, 0.035, SHEET_METAL);
  addRearQuad(b, -0.522, 0.95, -1.646, 0.05, 0.4, SHEET_METAL);
  addRearQuad(b, 0.522, 0.95, -1.646, 0.05, 0.4, SHEET_METAL);
  addRearQuad(b, 0, 1.02, -1.6465, 0.24, 0.085, DARK_PLASTIC);
  addRearQuad(b, 0, 1.025, -1.6475, 0.16, 0.035, CHROME);
  // 后保险杠横梁（深色）+ 金属防擦条 + 红色反光片 + 尾灯暗框 + 尾灯（黄昏自发光）+ 后牌照
  addBox(b, 0, 0.62, -1.675, 1.04, 0.085, 0.07, DARK_PLASTIC, 0);
  addRearQuad(b, 0, 0.648, -1.7105, 0.96, 0.016, SHEET_METAL);
  addRearQuad(b, -0.36, 0.61, -1.7105, 0.11, 0.035, REFLECTOR);
  addRearQuad(b, 0.36, 0.61, -1.7105, 0.11, 0.035, REFLECTOR);
  addRearQuad(b, -0.45, 0.86, -1.647, 0.16, 0.11, DARK_PLASTIC);
  addRearQuad(b, 0.45, 0.86, -1.647, 0.16, 0.11, DARK_PLASTIC);
  addRearQuad(b, -0.45, 0.86, -1.648, 0.12, 0.08, TAILLIGHT, 0, GLOW_TAILLIGHT);
  addRearQuad(b, 0.45, 0.86, -1.648, 0.12, 0.08, TAILLIGHT, 0, GLOW_TAILLIGHT);
  // 尾灯上方琥珀色后反光片
  addRearQuad(b, -0.44, 1.075, -1.6465, 0.07, 0.04, AMBER);
  addRearQuad(b, 0.44, 1.075, -1.6465, 0.07, 0.04, AMBER);
  addPlate(b, 'rear', 0, 0.9, -1.648, 0.34, 0.1, PLATE_BLUE);
  // 后牌照凹槽 + 后保险杠镀铬饰条
  addRearQuad(b, 0, 0.9, -1.6468, 0.38, 0.13, DARK_PLASTIC);
  addRearQuad(b, 0, 0.6, -1.7108, 0.94, 0.012, CHROME);

  // --- 厢内货物：3 种载荷变体（篷布卷纸箱 / 果箱竹筐 / 捆扎帆布包） ---
  addTricycleCargo(b, cargoVariant);
}

/** 默认三蹦子（货物变体 0：帆布篷布卷 + 纸箱），导出签名与既有调用完全兼容 */
export function buildTricycleGeometry(): THREE.BufferGeometry {
  const b = new VehicleBuilder();
  addTricycleBody(b, 0);
  return b.toGeometry();
}

/**
 * 按货物变体构建三蹦子几何（variant 0 / 1 / 2，见 TRICYCLE_CARGO_VARIANT_COUNT）。
 * 仅供 propAssembler 可选扩展：每种变体若单独建 InstancedMesh 则 +1 Draw Call；
 * 不调用则默认 Draw Call 增量为 0。所有变体共享车身、车轮与 minY = 0.0000 接地。
 */
export function buildTricycleCargoGeometry(variant: number): THREE.BufferGeometry {
  const b = new VehicleBuilder();
  addTricycleBody(b, variant);
  return b.toGeometry();
}

// ===========================================================================
// 山东封闭式电动三轮篷车（金彭 / 宗申“老头乐”，单前轮 + 双后轮，目标 ≤ 700 tris）
// 车头朝 +Z，车长约 2.75 m，高约 1.7 m：全景前风挡 + 雨刷、双侧车门 / 车窗 +
// 镀铬窗框与银色门把手、前单轮挡泥瓦 / 前叉、后双轮轮拱唇边、车顶遮阳檐、
// 后行李保险杠 + 贯通红尾灯条、鲁H 绿牌（新能源）与五辐银合金轮辋，minY = 0.0000。
// ===========================================================================

export function buildLaotouleGeometry(): THREE.BufferGeometry {
  const b = new VehicleBuilder();

  // --- 一体式封闭座舱壳（可染色；双色车顶 + 下裙压暗顶点色） ---
  const hull = buildLoftGeometry([
    { z: -1.22, w: 0.44, y0: 0.34, y1: 1.5 },
    { z: -1.08, w: 0.52, y0: 0.3, y1: 1.62 },
    { z: -0.35, w: 0.55, y0: 0.28, y1: 1.68 },
    { z: 0.42, w: 0.55, y0: 0.28, y1: 1.66 },
    { z: 0.8, w: 0.52, y0: 0.3, y1: 1.54 },
    { z: 1.04, w: 0.42, y0: 0.44, y1: 1.18 },
  ]);
  b.add(hull, null, WHITE, 1, 0, (_x, y, _z, base) => {
    // 顶点色双色调：车顶 / 上肩随高度平滑压暗（略偏冷），下裙 / 门槛微暗
    const low = 1 - 0.055 * clamp((0.75 - y) / 0.45, 0, 1);
    const t = clamp((y - 1.45) / 0.2, 0, 1);
    return [
      base[0] * low * (1 - 0.12 * t),
      base[1] * low * (1 - 0.115 * t),
      base[2] * low * (1 - 0.1 * t),
    ];
  });
  hull.dispose();

  // --- 前鼻（封闭式篷车小机盖 + 鼻板 + 侧腮）：车漆 ---
  addQuad(b, [-0.34, 0.86, 1.3], [0.34, 0.86, 1.3], [0.4, 1.18, 1.04], [-0.4, 1.18, 1.04], WHITE, 1);
  addQuad(b, [-0.36, 0.5, 1.3], [0.36, 0.5, 1.3], [0.34, 0.86, 1.3], [-0.34, 0.86, 1.3], WHITE, 1);
  addQuad(b, [0.36, 0.5, 1.3], [0.43, 0.5, 0.98], [0.4, 1.18, 1.04], [0.34, 0.86, 1.3], WHITE, 1);
  addQuad(b, [-0.36, 0.5, 1.3], [-0.34, 0.86, 1.3], [-0.4, 1.18, 1.04], [-0.43, 0.5, 0.98], WHITE, 1);
  // 鼻底深色护板
  addQuad(b, [-0.36, 0.5, 0.96], [0.36, 0.5, 0.96], [0.36, 0.5, 1.3], [-0.36, 0.5, 1.3], DARK_PLASTIC, 0);

  // --- 全景前风挡 + 遮阳带 + 反光 + 双雨刷 + A 柱黑边 ---
  addQuad(b, [-0.42, 1.18, 1.03], [0.42, 1.18, 1.03], [0.38, 1.62, 0.48], [-0.38, 1.62, 0.48], GLASS, 0);
  addGlassSheen(
    b,
    [-0.42, 1.18, 1.03],
    [0.42, 1.18, 1.03],
    [0.38, 1.62, 0.48],
    [-0.38, 1.62, 0.48],
    0.56,
    0.67,
    0.08,
    [0, 0.01, 0.01],
  );
  // 风挡上沿深色遮阳带
  addQuad(b, [-0.393, 1.48, 0.665], [0.393, 1.48, 0.665], [0.38, 1.624, 0.484], [-0.38, 1.624, 0.484], GLASS_HEADER, 0);
  // 风挡两侧 A 柱黑边
  addQuad(b, [-0.42, 1.18, 1.035], [-0.37, 1.18, 1.035], [-0.33, 1.62, 0.485], [-0.38, 1.62, 0.485], DARK_PLASTIC, 0);
  addQuad(b, [0.37, 1.18, 1.035], [0.42, 1.18, 1.035], [0.38, 1.62, 0.485], [0.33, 1.62, 0.485], DARK_PLASTIC, 0);
  // 风挡下沿双雨刷
  addQuad(b, [-0.34, 1.235, 0.9655], [-0.06, 1.235, 0.9655], [-0.06, 1.25, 0.9465], [-0.34, 1.25, 0.9465], DARK_PLASTIC, 0);
  addQuad(b, [0.04, 1.235, 0.9655], [0.32, 1.235, 0.9655], [0.32, 1.25, 0.9465], [0.04, 1.25, 0.9465], DARK_PLASTIC, 0);
  // 风挡下沿前围密封条
  addQuad(b, [-0.43, 1.14, 1.075], [0.43, 1.14, 1.075], [0.42, 1.18, 1.035], [-0.42, 1.18, 1.035], DARK_PLASTIC, 0);

  // --- 车顶双色饰面 + 前遮阳檐（略外挑的顶棚） ---
  addQuad(b, [-0.4, 1.665, 0.4], [0.4, 1.665, 0.4], [0.4, 1.638, -0.92], [-0.4, 1.638, -0.92], ROOF_TINT, 1);
  addQuad(b, [-0.43, 1.645, 0.64], [0.43, 1.645, 0.64], [0.4, 1.645, 0.44], [-0.4, 1.645, 0.44], ROOF_TINT, 1);
  addQuad(b, [-0.43, 1.625, 0.64], [-0.4, 1.625, 0.44], [0.4, 1.625, 0.44], [0.43, 1.625, 0.64], DARK_PLASTIC, 0);
  addQuad(b, [-0.43, 1.625, 0.64], [0.43, 1.625, 0.64], [0.43, 1.645, 0.64], [-0.43, 1.645, 0.64], ROOF_TINT, 1);

  // --- 双侧车门 / 车窗 / 立柱 / 把手 / 腰线 / 裙边 ---
  for (const side of [-1, 1] as const) {
    // 前门窗 / 后门窗玻璃 + 顶部蓝灰渐变 + 斜向柔和天空反光
    addSidePatch(b, side, 0.556, 1.0, 0.16, 0.62, 0.55, 1.52, 0.14, 0.34, GLASS, 0);
    addSidePatch(b, side, 0.556, 1.0, -0.95, 0.0, 0.55, 1.52, -0.9, -0.02, GLASS, 0);
    addSidePatch(b, side, 0.5565, 1.36, 0.15, 0.58, 0.5505, 1.515, 0.14, 0.33, GLASS_TINT, 0);
    addSidePatch(b, side, 0.5565, 1.36, -0.92, 0.0, 0.5505, 1.515, -0.895, -0.02, GLASS_TINT, 0);
    addSidePatch(b, side, 0.557, 1.04, 0.42, 0.52, 0.551, 1.46, 0.26, 0.36, GLASS_SHEEN_SOFT, 0);
    addSidePatch(b, side, 0.557, 1.04, -0.62, -0.44, 0.551, 1.46, -0.76, -0.62, GLASS_SHEEN_SOFT, 0);
    // 雕塑感 A / B / C 窗柱 + 高光黑 B 柱饰板（清晰分隔前后门窗）
    addSidePatch(b, side, 0.558, 1.0, 0.62, 0.68, 0.552, 1.52, 0.34, 0.4, MULLION, 0);
    addSidePatch(b, side, 0.558, 1.0, -0.02, 0.16, 0.552, 1.52, -0.02, 0.14, MULLION, 0);
    addSidePatch(b, side, 0.558, 1.0, -0.98, -0.95, 0.552, 1.52, -0.94, -0.9, MULLION, 0);
    addSidePatch(b, side, 0.559, 1.0, 0.0, 0.14, 0.553, 1.52, 0.0, 0.12, GLOSS_BLACK, 0);
    // 窗框上沿 / 下沿镀铬压条 + 黑色腰线密封条
    addSidePatch(b, side, 0.5515, 1.502, -0.94, 0.36, 0.5465, 1.545, -0.94, 0.36, CHROME, 0);
    addSidePatch(b, side, 0.558, 0.975, -0.97, 0.65, 0.556, 1.006, -0.97, 0.65, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.559, 1.006, -0.95, 0.63, 0.557, 1.03, -0.95, 0.63, CHROME, 0);
    // 前后门缝（深色细线）+ 银色门把手（双门各一）
    addSidePatch(b, side, 0.5575, 0.55, 0.16, 0.18, 0.557, 0.975, 0.155, 0.175, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.5575, 0.55, -0.02, 0.0, 0.557, 0.975, -0.02, 0.0, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.553, 0.885, 0.26, 0.42, 0.553, 0.925, 0.26, 0.42, CHROME, 0);
    addSidePatch(b, side, 0.553, 0.885, -0.22, -0.06, 0.553, 0.925, -0.22, -0.06, CHROME, 0);
    // 腰线折线阴影 + 下裙边黑色护板
    addSidePatch(b, side, 0.5515, 0.66, -0.35, 0.6, 0.5515, 0.685, -0.35, 0.6, CREASE_TINT, 1);
    addSidePatch(b, side, 0.47, 0.3, -0.95, 0.85, 0.556, 0.52, -0.95, 0.85, DARK_PLASTIC, 0);
  }

  // --- 前单轮（挡泥瓦 + 前叉 + 双面五辐银轮辋） ---
  addWheel(b, 0, 0.24, 1.14, 0.24, 0.11, 6, false, ALLOY_SILVER, undefined, 0, true);
  addFenderArc(b, 0, 0.24, 1.14, 0.3, 0.15, 20, 160, 4, WHITE, 1);
  addSidePatch(b, -1, 0.085, 0.24, 1.09, 1.16, 0.085, 0.56, 1.08, 1.15, DARK_PLASTIC, 0);
  addSidePatch(b, 1, 0.085, 0.24, 1.09, 1.16, 0.085, 0.56, 1.08, 1.15, DARK_PLASTIC, 0);

  // --- 后双轮（五辐银轮辋 + 深色轮拱 + 车漆轮眉唇边） ---
  addWheel(b, -0.47, 0.25, -0.72, 0.25, 0.12, 6, false, ALLOY_SILVER, undefined, -1, true);
  addWheel(b, 0.47, 0.25, -0.72, 0.25, 0.12, 6, false, ALLOY_SILVER, undefined, 1, true);
  for (const side of [-1, 1] as const) {
    addWheelArchRing(b, side, 0.546, 0.25, -0.72, 0.265, 0.325, 0, 180, 3, DARK_PLASTIC);
    addWheelArchFlare(b, side, 0.546, 0.325, 0.25, -0.72, 0, 180, 3, WHITE, WHITE, 1, 0.02, 0.035, 0.02);
  }

  // --- 前脸：大灯组 / 转向灯 / 下进气 + 镀铬格栅 + 前保险杠 / 扰流唇 / 绿牌 ---
  addBox(b, 0, 0.46, 1.28, 0.72, 0.13, 0.1, DARK_PLASTIC, 0);
  addBox(b, 0, 0.385, 1.24, 0.66, 0.032, 0.08, DARK_PLASTIC, 0);
  addFrontQuad(b, 0, 0.515, 1.3308, 0.66, 0.012, CHROME);
  // 大灯暗框 + 大灯 + 日行灯条 + 琥珀转向灯
  addFrontQuad(b, -0.21, 0.72, 1.3005, 0.22, 0.14, DARK_PLASTIC);
  addFrontQuad(b, 0.21, 0.72, 1.3005, 0.22, 0.14, DARK_PLASTIC);
  addFrontQuad(b, -0.21, 0.72, 1.3012, 0.17, 0.1, HEADLIGHT, 0, GLOW_HEADLIGHT);
  addFrontQuad(b, 0.21, 0.72, 1.3012, 0.17, 0.1, HEADLIGHT, 0, GLOW_HEADLIGHT);
  addFrontQuad(b, -0.21, 0.632, 1.3016, 0.16, 0.02, HEADLIGHT, 0, GLOW_DRL);
  addFrontQuad(b, 0.21, 0.632, 1.3016, 0.16, 0.02, HEADLIGHT, 0, GLOW_DRL);
  addFrontQuad(b, -0.32, 0.72, 1.3008, 0.045, 0.06, AMBER);
  addFrontQuad(b, 0.32, 0.72, 1.3008, 0.045, 0.06, AMBER);
  // 中网槽 + 镀铬横条 + 车标
  addFrontQuad(b, 0, 0.6, 1.3006, 0.26, 0.055, DARK_PLASTIC);
  addFrontQuad(b, 0, 0.6, 1.301, 0.22, 0.014, CHROME);
  addFrontQuad(b, 0, 0.6, 1.3014, 0.07, 0.03, CHROME);
  // 前牌照凹槽 + 新能源绿牌
  addFrontQuad(b, 0, 0.46, 1.3306, 0.4, 0.125, DARK_PLASTIC);
  addPlate(b, 'front', 0, 0.46, 1.332, 0.34, 0.095, PLATE_GREEN);

  // --- 尾部：后窗 + 贯通红尾灯条 + 高位刹车灯 + 后行李保险杠 / 绿牌 ---
  addRearQuad(b, 0, 1.14, -1.226, 0.62, 0.26, GLASS);
  addGlassSheen(
    b,
    [0.31, 1.01, -1.226],
    [-0.31, 1.01, -1.226],
    [-0.31, 1.27, -1.226],
    [0.31, 1.27, -1.226],
    0.62,
    0.72,
    0.06,
    [0, 0.004, -0.004],
  );
  addRearQuad(b, 0, 1.25, -1.2266, 0.6, 0.045, GLASS_HEADER);
  addRearQuad(b, 0, 1.285, -1.227, 0.68, 0.025, DARK_PLASTIC);
  addRearQuad(b, 0, 0.995, -1.227, 0.68, 0.025, DARK_PLASTIC);
  // 贯穿式红色尾灯条 + 琥珀端段 + 暗底 + 镀铬饰条
  addRearQuad(b, 0, 0.92, -1.2268, 0.84, 0.1, DARK_PLASTIC);
  addRearQuad(b, 0, 0.92, -1.2274, 0.68, 0.055, TAILLIGHT, 0, GLOW_TAILLIGHT);
  addRearQuad(b, -0.368, 0.92, -1.2274, 0.055, 0.055, AMBER);
  addRearQuad(b, 0.368, 0.92, -1.2274, 0.055, 0.055, AMBER);
  addRearQuad(b, 0, 0.855, -1.2268, 0.86, 0.012, CHROME);
  addRearQuad(b, 0, 1.4, -1.224, 0.3, 0.025, TAILLIGHT, 0, GLOW_TAILLIGHT);
  // 后行李保险杠（深色横梁 + 镀铬顶条 + 红色反光片）+ 后牌照凹槽 / 绿牌
  addBox(b, 0, 0.47, -1.28, 1.0, 0.13, 0.12, DARK_PLASTIC, 0);
  addRearQuad(b, 0, 0.525, -1.3406, 0.92, 0.012, CHROME);
  addRearQuad(b, -0.38, 0.47, -1.3408, 0.12, 0.03, REFLECTOR);
  addRearQuad(b, 0.38, 0.47, -1.3408, 0.12, 0.03, REFLECTOR);
  addRearQuad(b, 0, 0.47, -1.3406, 0.4, 0.125, DARK_PLASTIC);
  addPlate(b, 'rear', 0, 0.47, -1.342, 0.34, 0.095, PLATE_GREEN);

  // --- 后视镜（随车漆镜壳 + 雕塑感深色支臂 + 深色镜面 / 高光条） ---
  for (const side of [-1, 1] as const) {
    addBox(b, side * 0.655, 1.24, 0.72, 0.14, 0.1, 0.06, WHITE, 1);
    addMirrorGlass(b, side * 0.655, 1.24, 0.6885, 0.11, 0.075);
    addBox(b, side * 0.555, 1.17, 0.7325, 0.085, 0.04, 0.065, DARK_PLASTIC, 0);
  }

  return b.toGeometry();
}

/** 兼容别名：山东封闭式电动三轮篷车（同 buildLaotouleGeometry） */
export function buildEnclosedTrikeGeometry(): THREE.BufferGeometry {
  return buildLaotouleGeometry();
}

// ===========================================================================
// 共享电单车（哈啰蓝 / 美团黄，目标 ≤ 180 tris）
// 车头朝 +Z，轻量化单车身 + 前车筐 + 品牌色后轮罩/腿挡/前挡泥瓦。
// ===========================================================================

export function buildSharedEbikeGeometry(): THREE.BufferGeometry {
  const b = new VehicleBuilder();

  // 车轮
  addWheel(b, 0, 0.22, 0.55, 0.22, 0.085, 6, true, HUB_BRIGHT);
  addWheel(b, 0, 0.22, -0.46, 0.22, 0.085, 6, true, HUB_BRIGHT);

  // 踏板
  addBox(b, 0, 0.27, 0.03, 0.26, 0.055, 0.56, DARK_PLASTIC, 0);
  // 后轮罩 / 电池仓（品牌色）
  addBox(b, 0, 0.46, -0.44, 0.26, 0.38, 0.5, WHITE, 1);
  // 腿挡（品牌色）
  addBox(b, 0, 0.6, 0.36, 0.34, 0.66, 0.06, WHITE, 1, -0.22, 0, 0);
  // 前挡泥瓦（品牌色）
  addFenderArc(b, 0, 0.22, 0.55, 0.25, 0.11, 40, 150, 3, WHITE, 1);
  // 后挡泥瓦（品牌色）
  addFenderArc(b, 0, 0.22, -0.46, 0.25, 0.1, 45, 135, 3, WHITE, 1);
  // 前叉立管 + 车把
  addBox(b, 0, 0.72, 0.43, 0.055, 0.72, 0.065, DARK_PLASTIC, 0, -0.18, 0, 0);
  addBox(b, 0, 1.06, 0.36, 0.54, 0.04, 0.05, DARK_PLASTIC, 0);
  // 前车筐
  addBox(b, 0, 0.9, 0.5, 0.3, 0.2, 0.24, BASKET_GRAY, 0);
  // 坐垫
  addBox(b, 0, 0.72, -0.24, 0.26, 0.09, 0.42, LEATHER, 0);
  // 脚撑
  addBox(b, -0.15, 0.14, -0.12, 0.02, 0.28, 0.02, DARK_PLASTIC, 0, 0, 0, 0.3);

  // 车灯（黄昏自发光）
  addFrontQuad(b, 0, 0.84, 0.428, 0.1, 0.07, HEADLIGHT, 0, GLOW_EBIKE);
  addRearQuad(b, 0, 0.56, -0.692, 0.09, 0.04, REFLECTOR, 0, GLOW_EBIKE);

  return b.toGeometry();
}

// ===========================================================================
// 社会轿车（低模流畅车身 + 深色双反光玻璃带 + 窗框饰条 + 内凹轮拱 + 轮拱唇边，目标 ≤ 720 tris）
// 车头朝 +Z，车长约 4.5 m。
// ===========================================================================

export function buildSedanGeometry(): THREE.BufferGeometry {
  const b = new VehicleBuilder();

  // --- 车身下壳（白色基底 → 实例色车漆） ---
  const hull = buildLoftGeometry([
    { z: -2.24, w: 0.76, y0: 0.46, y1: 0.86 },
    { z: -2.02, w: 0.88, y0: 0.34, y1: 0.99 },
    { z: -1.05, w: 0.89, y0: 0.32, y1: 1.01 },
    { z: 0.95, w: 0.89, y0: 0.32, y1: 0.97 },
    { z: 1.8, w: 0.87, y0: 0.35, y1: 0.85 },
    { z: 2.26, w: 0.72, y0: 0.46, y1: 0.7 },
  ]);
  b.add(hull, null, WHITE, 1, 0, (_x, y, _z, base) => {
    // 顶点色车侧明暗：门槛 / 下裙微暗，肩线以上渐亮（配合腰线折线 / 门缝形成雕塑感）
    const k = 0.93 + 0.07 * clamp((y - 0.5) / 0.34, 0, 1);
    return [base[0] * k, base[1] * k, base[2] * k];
  });
  hull.dispose();

  // 机盖中央隆起（power bulge）：微抬顶面 + 两侧折线阴影斜面（分两段贴合机盖折面）
  addHoodTopQuad(b, 0.33, 0.856, 1.8, 0.9605, 1.06, WHITE, 1);
  addHoodTopQuad(b, 0.33, 0.7451, 2.14, 0.856, 1.8, WHITE, 1);
  for (const side of [-1, 1] as const) {
    addHoodBevelQuad(b, side, 0.33, 0.5, 0.856, 0.85, 1.8, 0.9605, 0.9545, 1.06, CREASE_TINT, 1);
    addHoodBevelQuad(b, side, 0.33, 0.5, 0.7451, 0.7391, 2.14, 0.856, 0.85, 1.8, CREASE_TINT, 1);
  }

  // --- 座舱：车顶（车漆）+ 前后风挡 + 侧窗玻璃带 + B 柱 ---
  addQuad(
    b,
    [-0.64, 1.01, 0.98],
    [0.64, 1.01, 0.98],
    [0.56, 1.43, 0.44],
    [-0.56, 1.43, 0.44],
    GLASS,
    0,
  );
  addGlassSheen(
    b,
    [-0.64, 1.01, 0.98],
    [0.64, 1.01, 0.98],
    [0.56, 1.43, 0.44],
    [-0.56, 1.43, 0.44],
    0.56,
    0.67,
    0.09,
    [0, 0.01, 0.008],
  );
  addQuad(
    b,
    [0.64, 1.0, -1.18],
    [-0.64, 1.0, -1.18],
    [-0.57, 1.42, -0.84],
    [0.57, 1.42, -0.84],
    GLASS,
    0,
  );
  addGlassSheen(
    b,
    [0.64, 1.0, -1.18],
    [-0.64, 1.0, -1.18],
    [-0.57, 1.42, -0.84],
    [0.57, 1.42, -0.84],
    0.62,
    0.72,
    0.06,
    [0, 0.01, -0.008],
  );
  addQuad(
    b,
    [-0.58, 1.44, 0.44],
    [0.56, 1.44, 0.44],
    [0.58, 1.44, -0.84],
    [-0.58, 1.44, -0.84],
    ROOF_TINT,
    1,
  );
  // 双色车顶：深色全景天窗玻璃 + 斜向天空反光带
  addQuad(
    b,
    [-0.34, 1.4415, 0.3],
    [0.34, 1.4415, 0.3],
    [0.34, 1.4415, -0.62],
    [-0.34, 1.4415, -0.62],
    GLASS_TINT,
    0,
  );
  addQuad(
    b,
    [-0.28, 1.4425, 0.05],
    [-0.08, 1.4425, 0.05],
    [0.24, 1.4425, -0.3],
    [0.04, 1.4425, -0.3],
    GLASS_SHEEN_SOFT,
    0,
  );
  // 风挡上沿深色遮阳带（前风挡 / 后风挡顶端 12 cm 黑边带）
  addQuad(
    b,
    [-0.579, 1.334, 0.5726],
    [0.579, 1.334, 0.5726],
    [0.56, 1.434, 0.444],
    [-0.56, 1.434, 0.444],
    GLASS_HEADER,
    0,
  );
  addQuad(
    b,
    [0.588, 1.315, -0.933],
    [-0.588, 1.315, -0.933],
    [-0.57, 1.424, -0.844],
    [0.57, 1.424, -0.844],
    GLASS_HEADER,
    0,
  );
  for (const side of [-1, 1] as const) {
    // 侧窗玻璃带（前/后门窗连成一条暗色带）
    addSidePatch(b, side, 0.7, 1.02, -0.98, 0.76, 0.6, 1.4, -0.82, 0.42, GLASS, 0);
    // A / C 柱（车漆）
    addSidePatch(b, side, 0.705, 1.02, 0.76, 0.98, 0.605, 1.42, 0.42, 0.52, WHITE, 1);
    addSidePatch(b, side, 0.705, 1.02, -1.14, -0.98, 0.605, 1.42, -0.94, -0.82, WHITE, 1);
    // 窗框上沿黑色雨槽 + 下沿腰线密封条
    addSidePatch(b, side, 0.604, 1.388, -0.86, 0.44, 0.578, 1.432, -0.86, 0.44, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.704, 1.004, -1.0, 0.78, 0.699, 1.036, -0.98, 0.76, DARK_PLASTIC, 0);
    // B 柱（车漆）
    addSidePatch(b, side, 0.712, 1.02, -0.16, -0.06, 0.612, 1.4, -0.16, -0.06, WHITE, 1);
    // 高光黑 B 柱饰板（压在车漆 B 柱外，清晰分隔前后门窗）+ 窗框上下沿镀铬压条
    addSidePatch(b, side, 0.714, 1.02, -0.168, -0.062, 0.614, 1.4, -0.168, -0.062, GLOSS_BLACK, 0);
    addSidePatch(b, side, 0.706, 1.012, -0.985, 0.765, 0.7005, 1.03, -0.985, 0.765, CHROME, 0);
    addSidePatch(b, side, 0.611, 1.366, -0.85, 0.43, 0.606, 1.39, -0.85, 0.43, CHROME, 0);
    // 侧窗斜向天空反光带（前门窗 / 后门窗）
    addSidePatch(b, side, 0.704, 1.06, 0.35, 0.5, 0.604, 1.36, 0.15, 0.27, GLASS_SHEEN, 0);
    addSidePatch(b, side, 0.704, 1.06, -0.82, -0.68, 0.604, 1.36, -0.6, -0.48, GLASS_SHEEN, 0);
    // 雕塑感立柱：A / C 柱玻璃内缘深色凹槽阴影带 + 立柱外缘车漆折线暗面
    addSidePatch(b, side, 0.703, 1.03, 0.735, 0.755, 0.607, 1.39, 0.401, 0.421, GLOSS_BLACK, 0);
    addSidePatch(b, side, 0.703, 1.03, -0.98, -0.96, 0.607, 1.39, -0.82, -0.80, GLOSS_BLACK, 0);
    addSidePatch(b, side, 0.707, 1.02, 0.865, 0.905, 0.607, 1.42, 0.455, 0.495, CREASE_TINT, 1);
    addSidePatch(b, side, 0.707, 1.02, -1.07, -1.03, 0.607, 1.42, -0.895, -0.855, CREASE_TINT, 1);
  }

  // --- 车轮（五辐银色合金轮辋 + 深色轮腔；仅绘制朝外一侧轮面）+ 内凹轮拱 ---
  addWheel(b, -0.8, 0.32, 1.38, 0.32, 0.2, 6, false, ALLOY_SILVER, undefined, -1, true);
  addWheel(b, 0.8, 0.32, 1.38, 0.32, 0.2, 6, false, ALLOY_SILVER, undefined, 1, true);
  addWheel(b, -0.8, 0.32, -1.38, 0.32, 0.2, 6, false, ALLOY_SILVER, undefined, -1, true);
  addWheel(b, 0.8, 0.32, -1.38, 0.32, 0.2, 6, false, ALLOY_SILVER, undefined, 1, true);
  for (const side of [-1, 1] as const) {
    addWheelArchRing(b, side, 0.897, 0.32, 1.38, 0.335, 0.395, 0, 180, 3, DARK_PLASTIC);
    addWheelArchRing(b, side, 0.897, 0.32, -1.38, 0.335, 0.395, 0, 180, 3, DARK_PLASTIC);
    // 轮拱外沿车漆唇边（外翻 + 回收高光倒角，轮胎嵌入雕塑感轮拱）
    addWheelArchFlare(b, side, 0.897, 0.395, 0.32, 1.38, 0, 180, 3, WHITE, WHITE, 1, 0.026, 0.042, 0.024);
    addWheelArchFlare(b, side, 0.897, 0.395, 0.32, -1.38, 0, 180, 3, WHITE, WHITE, 1, 0.026, 0.042, 0.024);
  }

  // --- 保险杠 / 格栅 / 灯组 / 后视镜 / 侧裙 ---
  addBox(b, 0, 0.44, 2.24, 1.7, 0.18, 0.12, DARK_PLASTIC, 0);
  addBox(b, 0, 0.46, -2.24, 1.66, 0.18, 0.12, DARK_PLASTIC, 0);
  // 前下扰流唇 / 后下扩散器（雕塑感前后杠下缘轮廓）
  addBox(b, 0, 0.34, 2.25, 1.56, 0.032, 0.12, DARK_PLASTIC, 0);
  addRearQuad(b, 0, 0.372, -2.301, 1.2, 0.028, DARK_PLASTIC);
  addFrontQuad(b, 0, 0.6, 2.266, 0.52, 0.11, DARK_PLASTIC);
  // 格栅镀铬饰条 + 两道横向格栅亮条
  addFrontQuad(b, 0, 0.675, 2.267, 0.56, 0.022, CHROME);
  addFrontQuad(b, 0, 0.625, 2.2672, 0.46, 0.014, CHROME);
  addFrontQuad(b, 0, 0.588, 2.2672, 0.46, 0.014, CHROME);
  // 大灯暗色灯框（比灯面大一圈，形成内嵌灯组观感）
  addFrontQuad(b, -0.44, 0.61, 2.2654, 0.3, 0.125, DARK_PLASTIC);
  addFrontQuad(b, 0.44, 0.61, 2.2654, 0.3, 0.125, DARK_PLASTIC);
  // 前大灯 + 日行灯条（黄昏自发光）
  addFrontQuad(b, -0.44, 0.61, 2.266, 0.26, 0.095, HEADLIGHT, 0, GLOW_HEADLIGHT);
  addFrontQuad(b, 0.44, 0.61, 2.266, 0.26, 0.095, HEADLIGHT, 0, GLOW_HEADLIGHT);
  addFrontQuad(b, -0.44, 0.548, 2.267, 0.2, 0.022, HEADLIGHT, 0, GLOW_DRL);
  addFrontQuad(b, 0.44, 0.548, 2.267, 0.2, 0.022, HEADLIGHT, 0, GLOW_DRL);
  // 转向灯（琥珀色小灯）
  addFrontQuad(b, -0.62, 0.61, 2.266, 0.07, 0.075, AMBER);
  addFrontQuad(b, 0.62, 0.61, 2.266, 0.07, 0.075, AMBER);
  // 前杠下进气口 + 两侧导流口（带雾灯罩）+ 前杠镀铬饰条
  addFrontQuad(b, 0, 0.366, 2.301, 1.1, 0.024, DARK_PLASTIC);
  addFrontQuad(b, 0, 0.522, 2.3012, 1.24, 0.014, CHROME);
  for (const sx of [-1, 1] as const) {
    addFrontQuad(b, sx * 0.58, 0.445, 2.301, 0.26, 0.075, DARK_PLASTIC);
    addFrontQuad(b, sx * 0.58, 0.445, 2.3016, 0.07, 0.03, HEADLIGHT, 0, GLOW_DRL);
  }
  // 尾灯暗色灯框 + 尾灯（黄昏自发光）
  addRearQuad(b, -0.52, 0.78, -2.2454, 0.34, 0.13, DARK_PLASTIC);
  addRearQuad(b, 0.52, 0.78, -2.2454, 0.34, 0.13, DARK_PLASTIC);
  addRearQuad(b, -0.52, 0.78, -2.246, 0.3, 0.1, TAILLIGHT, 0, GLOW_TAILLIGHT);
  addRearQuad(b, 0.52, 0.78, -2.246, 0.3, 0.1, TAILLIGHT, 0, GLOW_TAILLIGHT);
  // 后备箱镀铬饰条 + 后杠镀铬条 / 红色反光片
  addRearQuad(b, 0, 0.845, -2.246, 0.86, 0.014, CHROME);
  addRearQuad(b, 0, 0.53, -2.3012, 1.25, 0.014, CHROME);
  addRearQuad(b, -0.62, 0.455, -2.3012, 0.13, 0.032, REFLECTOR);
  addRearQuad(b, 0.62, 0.455, -2.3012, 0.13, 0.032, REFLECTOR);
  // 后视镜（车漆镜壳 + 雕塑感深色支臂 + 深色镜面 / 高光条）
  for (const side of [-1, 1] as const) {
    addBox(b, side * 0.93, 1.1, 0.62, 0.14, 0.075, 0.06, WHITE, 1);
    addMirrorGlass(b, side * 0.93, 1.1, 0.5885, 0.11, 0.056);
    addBox(b, side * 0.78, 1.085, 0.672, 0.18, 0.04, 0.095, DARK_PLASTIC, 0);
  }
  // 下裙边黑色护板（贴合壳体下缘斜面）+ 门缝 / 门把手 / 轮后挡泥板
  for (const side of [-1, 1] as const) {
    addSidePatch(b, side, 0.726, 0.335, -1.02, 1.02, 0.884, 0.56, -1.02, 1.02, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.894, 0.42, -0.125, -0.095, 0.894, 1.0, -0.125, -0.095, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.894, 0.42, -0.995, -0.965, 0.894, 1.0, -0.995, -0.965, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.895, 0.855, 0.08, 0.26, 0.895, 0.9, 0.08, 0.26, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.895, 0.855, -0.82, -0.64, 0.895, 0.9, -0.82, -0.64, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.892, 0.05, 1.04, 1.14, 0.892, 0.2, 1.04, 1.14, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.892, 0.05, -1.72, -1.62, 0.892, 0.2, -1.72, -1.62, DARK_PLASTIC, 0);
    // 腰线折线阴影 + 前门缝深色细线
    addSidePatch(b, side, 0.888, 0.705, -0.92, 0.92, 0.888, 0.735, -0.92, 0.92, CREASE_TINT, 1);
    addSidePatch(b, side, 0.894, 0.42, 0.755, 0.78, 0.894, 1.0, 0.755, 0.78, DARK_PLASTIC, 0);
  }
  // 蓝牌（鲁H 风格字符带）+ 前后牌照凹槽
  addFrontQuad(b, 0, 0.44, 2.3012, 0.46, 0.145, DARK_PLASTIC);
  addRearQuad(b, 0, 0.46, -2.3012, 0.46, 0.145, DARK_PLASTIC);
  addPlate(b, 'front', 0, 0.44, 2.302, 0.42, 0.12, PLATE_BLUE);
  addPlate(b, 'rear', 0, 0.46, -2.302, 0.42, 0.12, PLATE_BLUE);

  return b.toGeometry();
}

// ===========================================================================
// 五菱系微面（银灰/黄色方正微面，目标 ≤ 770 tris）
// 车头朝 +Z，车长约 4.35 m。
// ===========================================================================

export function buildVanGeometry(): THREE.BufferGeometry {
  const b = new VehicleBuilder();

  const hull = buildLoftGeometry([
    { z: -2.18, w: 0.77, y0: 0.44, y1: 1.8 },
    { z: -2.02, w: 0.84, y0: 0.36, y1: 1.89 },
    { z: -0.3, w: 0.85, y0: 0.34, y1: 1.92 },
    { z: 1.28, w: 0.85, y0: 0.34, y1: 1.88 },
    { z: 1.88, w: 0.82, y0: 0.36, y1: 1.42 },
    { z: 2.18, w: 0.77, y0: 0.43, y1: 1.12 },
  ]);
  b.add(hull, null, WHITE, 1, 0, (_x, y, _z, base) => {
    // 顶点色双色调：车顶 / 上肩随高度平滑压暗（略偏冷），下裙 / 门槛微暗
    const low = 1 - 0.06 * clamp((0.95 - y) / 0.5, 0, 1);
    const t = clamp((y - 1.7) / 0.2, 0, 1);
    return [
      base[0] * low * (1 - 0.13 * t),
      base[1] * low * (1 - 0.125 * t),
      base[2] * low * (1 - 0.11 * t),
    ];
  });
  hull.dispose();

  // 机盖中央隆起（power bulge）：微抬顶面 + 两侧折线阴影斜面（位于风挡根部至车鼻之间）
  addHoodTopQuad(b, 0.28, 1.206, 2.1, 1.376, 1.93, WHITE, 1);
  for (const side of [-1, 1] as const) {
    addHoodBevelQuad(b, side, 0.28, 0.43, 1.206, 1.201, 2.1, 1.376, 1.371, 1.93, CREASE_TINT, 1);
  }

  // 前风挡（贴合前倾风挡面，略微外凸）+ 反光高光带
  addQuad(
    b,
    [-0.65, 1.44, 1.86],
    [0.65, 1.44, 1.86],
    [0.66, 1.85, 1.36],
    [-0.66, 1.85, 1.36],
    GLASS,
    0,
  );
  addGlassSheen(
    b,
    [-0.65, 1.44, 1.86],
    [0.65, 1.44, 1.86],
    [0.66, 1.85, 1.36],
    [-0.66, 1.85, 1.36],
    0.56,
    0.67,
    0.08,
    [0, 0.01, 0.01],
  );
  // 风挡上沿深色遮阳带（黑边带，压出风挡与车顶的层次）
  addQuad(
    b,
    [-0.6566, 1.715, 1.5345],
    [0.6566, 1.715, 1.5345],
    [0.66, 1.854, 1.364],
    [-0.66, 1.854, 1.364],
    GLASS_HEADER,
    0,
  );
  // 风挡外框：A 柱 / 上檐 / 下框（沿风挡法线外移 (0, 0.012, 0.010)），
  // 再用四周深色凹槽内壁回接玻璃边缘 → 形成真实内凹框景
  const vp = (x: number, y: number): V3 => [x, y + 0.012, 1.86 - 1.2195 * (y - 1.44) + 0.01];
  // 左 / 右 A 柱
  addQuad(b, vp(-0.71, 1.44), vp(-0.65, 1.44), vp(-0.66, 1.85), vp(-0.72, 1.85), DARK_PLASTIC);
  addQuad(b, vp(0.65, 1.44), vp(0.71, 1.44), vp(0.72, 1.85), vp(0.66, 1.85), DARK_PLASTIC);
  // 上檐
  addQuad(b, vp(-0.72, 1.85), vp(0.72, 1.85), vp(0.72, 1.905), vp(-0.72, 1.905), DARK_PLASTIC);
  // 下框（风挡根部饰条）
  addQuad(b, vp(-0.69, 1.44), vp(0.69, 1.44), vp(0.69, 1.49), vp(-0.69, 1.49), DARK_PLASTIC);
  // 凹槽内壁（上 / 下 / 左 / 右）
  addQuad(b, [-0.66, 1.85, 1.36], [0.66, 1.85, 1.36], [0.66, 1.862, 1.37], [-0.66, 1.862, 1.37], DARK_PLASTIC);
  addQuad(b, [-0.65, 1.452, 1.87], [0.65, 1.452, 1.87], [0.65, 1.44, 1.86], [-0.65, 1.44, 1.86], DARK_PLASTIC);
  addQuad(b, [-0.66, 1.85, 1.36], [-0.66, 1.862, 1.37], [-0.65, 1.452, 1.87], [-0.65, 1.44, 1.86], DARK_PLASTIC);
  addQuad(b, [0.65, 1.44, 1.86], [0.65, 1.452, 1.87], [0.66, 1.862, 1.37], [0.66, 1.85, 1.36], DARK_PLASTIC);
  // 风挡下沿雨刷（两条贴玻璃深色刮臂）
  addQuad(b, [-0.52, 1.496, 1.7997], [-0.08, 1.496, 1.7997], [-0.08, 1.521, 1.7692], [-0.52, 1.521, 1.7692], DARK_PLASTIC);
  addQuad(b, [0.04, 1.496, 1.7997], [0.42, 1.496, 1.7997], [0.42, 1.521, 1.7692], [0.04, 1.521, 1.7692], DARK_PLASTIC);
  // 顶棚前檐遮阳板（顶面 / 底面 / 前缘三片；顶面走深色双色调车顶色）
  addQuad(b, [-0.73, 1.912, 1.43], [0.73, 1.912, 1.43], [0.73, 1.912, 1.3], [-0.73, 1.912, 1.3], ROOF_TINT, 1);
  addQuad(b, [-0.73, 1.888, 1.3], [0.73, 1.888, 1.3], [0.73, 1.888, 1.43], [-0.73, 1.888, 1.43], DARK_PLASTIC);
  addQuad(b, [-0.73, 1.888, 1.43], [0.73, 1.888, 1.43], [0.73, 1.912, 1.43], [-0.73, 1.912, 1.43], ROOF_TINT, 1);
  // 机盖两侧棚线（深色细缝，强化机盖与翼子板的雕塑过渡）
  addQuad(b, [-0.525, 1.394, 1.91], [-0.525, 1.174, 2.13], [-0.495, 1.174, 2.13], [-0.495, 1.394, 1.91], DARK_PLASTIC, 0);
  addQuad(b, [0.495, 1.394, 1.91], [0.495, 1.174, 2.13], [0.525, 1.174, 2.13], [0.525, 1.394, 1.91], DARK_PLASTIC, 0);
  // 侧窗（每侧 3 片：驾驶 / 中排 / 后排）
  const sideWindows: Array<[number, number]> = [
    [-1.86, -1.04],
    [-0.94, 0.2],
    [0.28, 1.28],
  ];
  for (const side of [-1, 1] as const) {
    for (const [z0, z1] of sideWindows) {
      addSidePatch(b, side, 0.856, 1.16, z0, z1, 0.85, 1.66, z0, z1, GLASS, 0);
      // 低对比蓝灰上沿渐变带（每片侧窗顶部）
      addSidePatch(b, side, 0.857, 1.42, z0 + 0.02, z1 - 0.02, 0.851, 1.64, z0 + 0.02, z1 - 0.02, GLASS_TINT, 0);
    }
    // 深色 B / C 柱窗棂（炭灰，较深玻璃略亮以读出三片窗格）+ 上 / 下窗框饰条
    addSidePatch(b, side, 0.859, 1.16, -1.075, -0.905, 0.853, 1.66, -1.075, -0.905, MULLION, 0);
    addSidePatch(b, side, 0.859, 1.16, 0.155, 0.325, 0.853, 1.66, 0.155, 0.325, MULLION, 0);
    addSidePatch(b, side, 0.858, 1.655, -1.86, 1.3, 0.852, 1.695, -1.86, 1.3, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.859, 1.13, -1.87, 1.29, 0.853, 1.17, -1.87, 1.29, DARK_PLASTIC, 0);
    // 窗框上下沿镀铬压条 + B / C 柱高光黑衬条（在原灰黑窗棂内嵌，清晰分隔三片侧窗）
    addSidePatch(b, side, 0.862, 1.168, -1.87, 1.29, 0.858, 1.19, -1.87, 1.29, CHROME, 0);
    addSidePatch(b, side, 0.861, 1.638, -1.86, 1.3, 0.857, 1.657, -1.86, 1.3, CHROME, 0);
    addSidePatch(b, side, 0.862, 1.16, -1.068, -0.912, 0.856, 1.66, -1.068, -0.912, GLOSS_BLACK, 0);
    addSidePatch(b, side, 0.862, 1.16, 0.162, 0.318, 0.856, 1.66, 0.162, 0.318, GLOSS_BLACK, 0);
    // 侧窗斜向柔和天空反光带（前门窗 / 中门窗，低对比）
    addSidePatch(b, side, 0.86, 1.2, 0.74, 0.97, 0.854, 1.62, 0.62, 0.84, GLASS_SHEEN_SOFT, 0);
    addSidePatch(b, side, 0.86, 1.2, -0.39, -0.16, 0.854, 1.62, -0.51, -0.29, GLASS_SHEEN_SOFT, 0);
    // 侧滑门导轨（深色细条）
    addSidePatch(b, side, 0.857, 1.06, -1.2, 0.95, 0.857, 1.095, -1.2, 0.95, DARK_PLASTIC, 0);
    // 前门 / 滑门门缝（止于防擦条下沿）+ 门把手 + 下裙边黑色护板
    addSidePatch(b, side, 0.855, 0.58, 0.225, 0.245, 0.853, 0.955, 0.225, 0.245, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.855, 0.58, -1.01, -0.99, 0.853, 0.955, -1.01, -0.99, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.858, 0.885, 0.0, 0.18, 0.855, 0.93, 0.0, 0.18, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.858, 0.885, -0.94, -0.78, 0.855, 0.93, -0.94, -0.78, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.69, 0.35, -0.97, 0.97, 0.80, 0.52, -0.97, 0.97, DARK_PLASTIC, 0);
    // 下裙边金属饰条（清晰门槛线）
    addSidePatch(b, side, 0.862, 0.365, -1.0, 1.0, 0.862, 0.42, -1.0, 1.0, SHEET_METAL, 0);
    // 雕塑感立柱：前后侧窗玻璃内缘深色凹槽阴影带 + 车身腰线折线阴影
    addSidePatch(b, side, 0.860, 1.17, 1.26, 1.279, 0.854, 1.65, 1.26, 1.279, GLOSS_BLACK, 0);
    addSidePatch(b, side, 0.860, 1.17, -1.86, -1.841, 0.854, 1.65, -1.86, -1.841, GLOSS_BLACK, 0);
    addSidePatch(b, side, 0.850, 1.105, -1.5, 1.25, 0.850, 1.125, -1.5, 1.25, CREASE_TINT, 1);
  }
  // 后窗 + 反光高光带
  addRearQuad(b, 0, 1.36, -2.186, 1.16, 0.5, GLASS);
  addGlassSheen(
    b,
    [0.58, 1.11, -2.186],
    [-0.58, 1.11, -2.186],
    [-0.58, 1.61, -2.186],
    [0.58, 1.61, -2.186],
    0.62,
    0.72,
    0.06,
    [0, 0.01, -0.01],
  );
  // 后窗窗框黑色饰条（上 / 下 / 左 / 右）
  addRearQuad(b, 0, 1.625, -2.187, 1.22, 0.03, DARK_PLASTIC);
  addRearQuad(b, 0, 1.095, -2.187, 1.22, 0.03, DARK_PLASTIC);
  addRearQuad(b, -0.595, 1.36, -2.187, 0.03, 0.56, DARK_PLASTIC);
  addRearQuad(b, 0.595, 1.36, -2.187, 0.03, 0.56, DARK_PLASTIC);
  // 后窗上沿深色遮阳带
  addRearQuad(b, 0, 1.555, -2.1875, 1.14, 0.11, GLASS_HEADER);

  // 车轮（五辐银色合金轮辋 + 深色轮腔；只保留朝外一侧轮面，省下隐藏内侧面数）
  addWheel(b, -0.76, 0.3, 1.32, 0.3, 0.19, 6, false, ALLOY_SILVER, undefined, -1, true);
  addWheel(b, 0.76, 0.3, 1.32, 0.3, 0.19, 6, false, ALLOY_SILVER, undefined, 1, true);
  addWheel(b, -0.76, 0.3, -1.32, 0.3, 0.19, 6, false, ALLOY_SILVER, undefined, -1, true);
  addWheel(b, 0.76, 0.3, -1.32, 0.3, 0.19, 6, false, ALLOY_SILVER, undefined, 1, true);
  // 轮拱（深色轮眉，与胎面净空 4.5 cm）+ 轮拱外沿车漆唇边（外翻 + 回收高光倒角）
  for (const side of [-1, 1] as const) {
    addWheelArchRing(b, side, 0.862, 0.3, 1.32, 0.315, 0.385, 0, 180, 3, DARK_PLASTIC, 0);
    addWheelArchRing(b, side, 0.862, 0.3, -1.32, 0.315, 0.385, 0, 180, 3, DARK_PLASTIC, 0);
    addWheelArchFlare(b, side, 0.862, 0.385, 0.3, 1.32, 0, 180, 3, WHITE, WHITE, 1, 0.024, 0.045, 0.026);
    addWheelArchFlare(b, side, 0.862, 0.385, 0.3, -1.32, 0, 180, 3, WHITE, WHITE, 1, 0.024, 0.045, 0.026);
  }

  // 保险杠 / 格栅 / 灯组 / 后视镜 / 侧饰条 / 牌照
  addBox(b, 0, 0.46, 2.2, 1.6, 0.18, 0.12, DARK_PLASTIC, 0);
  addBox(b, 0, 0.47, -2.2, 1.58, 0.18, 0.12, DARK_PLASTIC, 0);
  // 前下扰流唇 / 后下扩散器（雕塑感前后杠下缘轮廓）
  addBox(b, 0, 0.36, 2.19, 1.44, 0.032, 0.1, DARK_PLASTIC, 0);
  addRearQuad(b, 0, 0.385, -2.261, 1.25, 0.028, DARK_PLASTIC);
  // 下进气口 + 格栅（加宽）+ 镀铬饰条 / 车标 + 两道横向格栅亮条
  addFrontQuad(b, 0, 0.61, 2.186, 0.84, 0.065, DARK_PLASTIC);
  addFrontQuad(b, 0, 0.8, 2.186, 0.52, 0.15, DARK_PLASTIC);
  addFrontQuad(b, 0, 0.8, 2.187, 0.4, 0.02, CHROME);
  addFrontQuad(b, 0, 0.8, 2.188, 0.13, 0.055, CHROME);
  addFrontQuad(b, 0, 0.845, 2.1868, 0.44, 0.012, CHROME);
  addFrontQuad(b, 0, 0.755, 2.1868, 0.44, 0.012, CHROME);
  // 前大灯暗色灯框 + 前大灯（加大）+ 日行灯条（黄昏自发光）
  addFrontQuad(b, -0.43, 0.8, 2.1854, 0.36, 0.2, DARK_PLASTIC);
  addFrontQuad(b, 0.43, 0.8, 2.1854, 0.36, 0.2, DARK_PLASTIC);
  addFrontQuad(b, -0.43, 0.8, 2.186, 0.31, 0.16, HEADLIGHT, 0, GLOW_HEADLIGHT);
  addFrontQuad(b, 0.43, 0.8, 2.186, 0.31, 0.16, HEADLIGHT, 0, GLOW_HEADLIGHT);
  addFrontQuad(b, -0.43, 0.69, 2.187, 0.25, 0.026, HEADLIGHT, 0, GLOW_DRL);
  addFrontQuad(b, 0.43, 0.69, 2.187, 0.25, 0.026, HEADLIGHT, 0, GLOW_DRL);
  // 转向灯（琥珀色小灯）
  addFrontQuad(b, -0.66, 0.8, 2.186, 0.055, 0.1, AMBER);
  addFrontQuad(b, 0.66, 0.8, 2.186, 0.055, 0.1, AMBER);
  // 微面标志性竖条尾灯暗框 + 琥珀转向段 + 尾灯（黄昏自发光）
  addRearQuad(b, -0.66, 1.05, -2.1845, 0.15, 0.56, DARK_PLASTIC);
  addRearQuad(b, 0.66, 1.05, -2.1845, 0.15, 0.56, DARK_PLASTIC);
  addRearQuad(b, -0.66, 0.815, -2.186, 0.1, 0.075, AMBER);
  addRearQuad(b, 0.66, 0.815, -2.186, 0.1, 0.075, AMBER);
  addRearQuad(b, -0.66, 1.07, -2.186, 0.1, 0.42, TAILLIGHT, 0, GLOW_TAILLIGHT);
  addRearQuad(b, 0.66, 1.07, -2.186, 0.1, 0.42, TAILLIGHT, 0, GLOW_TAILLIGHT);
  // 后保险杠镀铬饰条 + 两侧红色反光片
  addRearQuad(b, 0, 0.545, -2.261, 1.3, 0.014, CHROME);
  addRearQuad(b, -0.46, 0.47, -2.261, 0.16, 0.045, REFLECTOR);
  addRearQuad(b, 0.46, 0.47, -2.261, 0.16, 0.045, REFLECTOR);
  // 前杠下进气口 + 两侧导流口（带雾灯罩）+ 前杠镀铬饰条
  addFrontQuad(b, 0, 0.385, 2.261, 1.05, 0.024, DARK_PLASTIC);
  addFrontQuad(b, 0, 0.541, 2.2612, 1.3, 0.012, CHROME);
  for (const sx of [-1, 1] as const) {
    addFrontQuad(b, sx * 0.62, 0.46, 2.261, 0.24, 0.075, DARK_PLASTIC);
    addFrontQuad(b, sx * 0.62, 0.46, 2.2616, 0.085, 0.032, HEADLIGHT, 0, GLOW_DRL);
  }
  // 后视镜（车漆外壳 + 深色镜面 / 高光条 + 雕塑感深色支臂）
  for (const side of [-1, 1] as const) {
    addBox(b, side * 0.93, 1.27, 1.42, 0.15, 0.15, 0.075, WHITE, 1);
    addMirrorGlass(b, side * 0.93, 1.27, 1.3815, 0.11, 0.11);
    addBox(b, side * 0.88, 1.19, 1.43, 0.075, 0.045, 0.065, DARK_PLASTIC, 0);
    addSidePatch(b, side, 0.858, 1.2, 1.38, 1.48, 0.853, 1.3, 1.38, 1.48, DARK_PLASTIC, 0);
  }
  // 侧防擦饰条（贴面细条，取代原 12-tri 箱体）
  for (const side of [-1, 1] as const) {
    addSidePatch(b, side, 0.862, 0.958, -1.4, 1.3, 0.862, 1.002, -1.4, 1.3, DARK_PLASTIC, 0);
  }
  // 对开尾门中缝（深色竖条）
  addRearQuad(b, 0, 0.84, -2.185, 0.035, 0.52, DARK_PLASTIC);
  // 蓝牌（鲁H 风格字符带）+ 前后牌照凹槽
  addFrontQuad(b, 0, 0.46, 2.2612, 0.46, 0.145, DARK_PLASTIC);
  addRearQuad(b, 0, 0.47, -2.2612, 0.46, 0.145, DARK_PLASTIC);
  addPlate(b, 'front', 0, 0.46, 2.262, 0.42, 0.12, PLATE_BLUE);
  addPlate(b, 'rear', 0, 0.47, -2.262, 0.42, 0.12, PLATE_BLUE);

  return b.toGeometry();
}

// ===========================================================================
// 鱼台城乡公交 / 济宁交运（约 9.2 m 县域公交，目标 ≤ 950 tris）
// 车头朝 +Z，全长 9.2 m（z -4.6..4.6），宽 2.5 m（x ±1.25），含顶置空调高约 3.34 m：
// 圆角车头 + 全景深色风挡 + 发光线路牌箱、双 LED 大灯、鲁H 蓝牌、大侧窗 + 黑色窗棂、
// 前 / 中折叠乘客门（车身右侧 -X）、顶置空调机组、四轮五辐银合金轮辋 + 深色轮拱、
// 固定涂装黄裙边 / 绿腰线 / 银饰条 + 白车身（可随 BUS_PAINTS 实例色变化），后发动机格栅 + 尾灯。
// 复用现有 VehicleKits.material（0 新材质 / 0 新着色器开销）。
// ===========================================================================

export function buildYutaiBusGeometry(): THREE.BufferGeometry {
  const b = new VehicleBuilder();

  // --- 车身主壳（8 边放样截面，车漆可染色；车顶压暗偏冷 / 下裙微暗） ---
  const hull = buildLoftGeometry([
    { z: -4.6, w: 1.18, y0: 0.62, y1: 2.92 },
    { z: -4.38, w: 1.25, y0: 0.5, y1: 3.06 },
    { z: -2.2, w: 1.25, y0: 0.46, y1: 3.1 },
    { z: 0.6, w: 1.25, y0: 0.46, y1: 3.1 },
    { z: 3.4, w: 1.25, y0: 0.46, y1: 3.08 },
    { z: 4.34, w: 1.248, y0: 0.5, y1: 3.02 },
    { z: 4.6, w: 1.16, y0: 0.64, y1: 2.72 },
  ]);
  b.add(hull, null, WHITE, 1, 0, (_x, y, _z, base) => {
    const low = 1 - 0.06 * clamp((0.95 - y) / 0.5, 0, 1);
    const t = clamp((y - 2.9) / 0.2, 0, 1);
    return [
      base[0] * low * (1 - 0.1 * t),
      base[1] * low * (1 - 0.095 * t),
      base[2] * low * (1 - 0.08 * t),
    ];
  });
  hull.dispose();

  // --- 侧围固定涂装 + 侧窗玻璃带 + 黑色窗棂 ---
  const mullions: ReadonlyArray<readonly [number, number]> = [
    [1.38, 1.52],
    [0.25, 0.39],
    [-0.89, -0.75],
    [-2.13, -1.99],
    [-3.35, -3.21],
  ];
  for (const side of [-1, 1] as const) {
    // 黄裙边（下 1/3）+ 绿腰线 + 银色防擦饰条
    addSidePatch(b, side, 1.11, 0.56, -4.28, 4.28, 1.25, 1.02, -4.28, 4.28, BUS_YELLOW, 0);
    addSidePatch(b, side, 1.25, 1.03, -4.28, 4.28, 1.249, 1.09, -4.28, 4.28, BUS_GREEN, 0);
    addSidePatch(b, side, 1.2505, 1.1, -4.28, 4.28, 1.2495, 1.125, -4.28, 4.28, CHROME, 0);
    // 大侧窗深色玻璃带 + 顶部蓝灰渐变 + 斜向柔和天空反光
    addSidePatch(b, side, 1.25, 1.46, -4.18, 4.12, 1.242, 2.54, -4.18, 4.12, GLASS, 0);
    addSidePatch(b, side, 1.2502, 2.1, -4.16, 4.1, 1.2422, 2.52, -4.16, 4.1, GLASS_TINT, 0);
    addSidePatch(b, side, 1.2512, 1.55, 1.08, 1.6, 1.2436, 2.4, 0.56, 1.08, GLASS_SHEEN_SOFT, 0);
    // 黑色窗棂（立柱）+ 上下黑窗框
    for (const [z0, z1] of mullions) {
      addSidePatch(b, side, 1.2508, 1.46, z0, z1, 1.2428, 2.54, z0, z1, GLOSS_BLACK, 0);
    }
    addSidePatch(b, side, 1.2428, 2.54, -4.2, 4.14, 1.2426, 2.62, -4.2, 4.14, GLOSS_BLACK, 0);
    addSidePatch(b, side, 1.2506, 1.4, -4.2, 4.14, 1.2504, 1.47, -4.2, 4.14, GLOSS_BLACK, 0);
    // 车身侧转向灯 / 示廓灯（琥珀色小条）
    addSidePatch(b, side, 1.2504, 0.94, 1.85, 1.97, 1.2504, 0.98, 1.85, 1.97, AMBER, 0);
    addSidePatch(b, side, 1.2504, 0.94, -1.97, -1.85, 1.2504, 0.98, -1.97, -1.85, AMBER, 0);
    // 线路牌侧贴（白底红条，位于前门窗前下角）
    addSidePatch(b, side, 1.2506, 1.3, -1.95, -1.55, 1.2504, 1.44, -1.95, -1.55, PLATE_WHITE, 0);
  }

  // --- 前 / 中折叠乘客门（车身右侧 -X：深色门框 + 双扇深色玻璃 + 中缝 + 上下银色把手） ---
  for (const [z0, z1] of [
    [3.45, 4.2],
    [-0.82, 0.34],
  ] as const) {
    const zc = (z0 + z1) * 0.5;
    addSidePatch(b, -1, 1.2512, 0.98, z0, z1, 1.2452, 2.56, z0, z1, GLOSS_BLACK, 0);
    addSidePatch(b, -1, 1.2525, 1.16, z0 + 0.06, zc - 0.03, 1.2475, 2.42, z0 + 0.06, zc - 0.03, GLASS_TINT, 0);
    addSidePatch(b, -1, 1.2525, 1.16, zc + 0.03, z1 - 0.06, 1.2475, 2.42, zc + 0.03, z1 - 0.06, GLASS_TINT, 0);
    addSidePatch(b, -1, 1.2522, 0.98, zc - 0.02, zc + 0.02, 1.2462, 2.56, zc - 0.02, zc + 0.02, GLOSS_BLACK, 0);
    addSidePatch(b, -1, 1.2538, 1.3, zc - 0.1, zc - 0.03, 1.2536, 1.72, zc - 0.1, zc - 0.03, CHROME, 0);
    addSidePatch(b, -1, 1.2538, 1.3, zc + 0.03, zc + 0.1, 1.2536, 1.72, zc + 0.03, zc + 0.1, CHROME, 0);
  }

  // --- 车头：全景风挡 + 发光线路牌箱 + 双 LED 大灯 + 格栅 + 黄色前杠 / 鲁H 蓝牌 ---
  addQuad(b, [-1.02, 1.28, 4.62], [1.02, 1.28, 4.62], [0.98, 2.52, 4.606], [-0.98, 2.52, 4.606], GLASS, 0);
  addGlassSheen(
    b,
    [-1.02, 1.28, 4.62],
    [1.02, 1.28, 4.62],
    [0.98, 2.52, 4.606],
    [-0.98, 2.52, 4.606],
    0.56,
    0.67,
    0.08,
    [0, 0.01, 0.006],
  );
  // 风挡上沿深色遮阳带 + A 柱黑边 + 双雨刷
  addQuad(b, [-0.99, 2.4, 4.612], [0.99, 2.4, 4.612], [0.98, 2.52, 4.606], [-0.98, 2.52, 4.606], GLASS_HEADER, 0);
  addQuad(b, [-1.05, 1.28, 4.616], [-1.0, 1.28, 4.621], [-0.96, 2.52, 4.607], [-1.01, 2.52, 4.606], DARK_PLASTIC, 0);
  addQuad(b, [1.0, 1.28, 4.621], [1.05, 1.28, 4.616], [1.01, 2.52, 4.606], [0.96, 2.52, 4.607], DARK_PLASTIC, 0);
  addQuad(b, [-0.78, 1.3, 4.625], [-0.22, 1.3, 4.625], [-0.22, 1.34, 4.62], [-0.78, 1.34, 4.62], DARK_PLASTIC, 0);
  addQuad(b, [0.12, 1.3, 4.625], [0.68, 1.3, 4.625], [0.68, 1.34, 4.62], [0.12, 1.34, 4.62], DARK_PLASTIC, 0);
  // 车顶前檐发光线路牌箱（“3 路” 黑色数字块嵌在琥珀色 LED 屏上）
  addBox(b, 0, 2.92, 4.5, 1.4, 0.36, 0.12, DARK_PLASTIC, 0);
  addFrontQuad(b, 0, 2.92, 4.5615, 1.12, 0.18, BUS_LED, 0, GLOW_DRL);
  for (const gx of [-0.36, -0.12, 0.12]) {
    addFrontQuad(b, gx, 2.92, 4.563, 0.11, 0.1, DARK_PLASTIC);
  }
  // 大灯暗框 + 大灯 + 日行灯条 + 琥珀转向灯
  addFrontQuad(b, -0.76, 1.12, 4.612, 0.46, 0.2, DARK_PLASTIC);
  addFrontQuad(b, 0.76, 1.12, 4.612, 0.46, 0.2, DARK_PLASTIC);
  addFrontQuad(b, -0.76, 1.12, 4.614, 0.36, 0.14, HEADLIGHT, 0, GLOW_HEADLIGHT);
  addFrontQuad(b, 0.76, 1.12, 4.614, 0.36, 0.14, HEADLIGHT, 0, GLOW_HEADLIGHT);
  addFrontQuad(b, -0.76, 0.99, 4.615, 0.32, 0.028, HEADLIGHT, 0, GLOW_DRL);
  addFrontQuad(b, 0.76, 0.99, 4.615, 0.32, 0.028, HEADLIGHT, 0, GLOW_DRL);
  addFrontQuad(b, -1.03, 1.12, 4.612, 0.06, 0.14, AMBER);
  addFrontQuad(b, 1.03, 1.12, 4.612, 0.06, 0.14, AMBER);
  // 前格栅 + 镀铬横条 + 车标
  addFrontQuad(b, 0, 1.12, 4.611, 0.36, 0.1, DARK_PLASTIC);
  addFrontQuad(b, 0, 1.12, 4.612, 0.32, 0.02, CHROME);
  addFrontQuad(b, 0, 1.12, 4.613, 0.1, 0.045, CHROME);
  // 前雾灯（暗框 + 暖白灯面）
  addFrontQuad(b, -0.93, 0.64, 4.612, 0.14, 0.06, DARK_PLASTIC);
  addFrontQuad(b, 0.93, 0.64, 4.612, 0.14, 0.06, DARK_PLASTIC);
  addFrontQuad(b, -0.93, 0.64, 4.613, 0.09, 0.03, HEADLIGHT);
  addFrontQuad(b, 0.93, 0.64, 4.613, 0.09, 0.03, HEADLIGHT);
  // 黄色前保险杠（深色下唇 + 镀铬饰条 + 琥珀反光片 + 鲁H 蓝牌）
  addBox(b, 0, 0.64, 4.6, 2.24, 0.26, 0.16, BUS_YELLOW, 0);
  addFrontQuad(b, 0, 0.762, 4.681, 1.9, 0.014, CHROME);
  addFrontQuad(b, 0, 0.64, 4.6812, 0.5, 0.15, DARK_PLASTIC);
  addPlate(b, 'front', 0, 0.64, 4.683, 0.46, 0.13, PLATE_BLUE);
  addFrontQuad(b, -0.82, 0.64, 4.6814, 0.12, 0.035, AMBER);
  addFrontQuad(b, 0.82, 0.64, 4.6814, 0.12, 0.035, AMBER);

  // --- 车尾：后窗 + 发动机格栅 + 竖条尾灯 / 琥珀转向 / 反光片 + 后杠 / 鲁H 蓝牌 ---
  addRearQuad(b, 0, 2.02, -4.606, 1.7, 0.62, GLASS);
  addGlassSheen(
    b,
    [0.83, 1.71, -4.606],
    [-0.83, 1.71, -4.606],
    [-0.83, 2.33, -4.606],
    [0.83, 2.33, -4.606],
    0.62,
    0.72,
    0.06,
    [0, 0.01, -0.01],
  );
  addRearQuad(b, 0, 2.285, -4.607, 1.66, 0.09, GLASS_HEADER);
  addRearQuad(b, 0, 2.37, -4.608, 1.78, 0.03, DARK_PLASTIC);
  addRearQuad(b, 0, 1.67, -4.608, 1.78, 0.03, DARK_PLASTIC);
  addRearQuad(b, -0.86, 2.02, -4.608, 0.03, 0.66, DARK_PLASTIC);
  addRearQuad(b, 0.86, 2.02, -4.608, 0.03, 0.66, DARK_PLASTIC);
  // 后发动机散热格栅 + 4 道镀铬横条
  addRearQuad(b, 0, 1.28, -4.607, 1.5, 0.42, DARK_PLASTIC);
  for (const gy of [1.42, 1.32, 1.22, 1.12]) {
    addRearQuad(b, 0, gy, -4.608, 1.42, 0.028, SHEET_METAL);
  }
  // 竖条尾灯：暗框 + 尾灯 + 琥珀转向段 + 红色反光片
  addRearQuad(b, -0.95, 1.12, -4.6065, 0.22, 0.44, DARK_PLASTIC);
  addRearQuad(b, 0.95, 1.12, -4.6065, 0.22, 0.44, DARK_PLASTIC);
  addRearQuad(b, -0.95, 1.17, -4.607, 0.15, 0.28, TAILLIGHT, 0, GLOW_TAILLIGHT);
  addRearQuad(b, 0.95, 1.17, -4.607, 0.15, 0.28, TAILLIGHT, 0, GLOW_TAILLIGHT);
  addRearQuad(b, -0.95, 0.97, -4.607, 0.15, 0.07, AMBER);
  addRearQuad(b, 0.95, 0.97, -4.607, 0.15, 0.07, AMBER);
  addRearQuad(b, -0.62, 0.9, -4.6074, 0.14, 0.035, REFLECTOR);
  addRearQuad(b, 0.62, 0.9, -4.6074, 0.14, 0.035, REFLECTOR);
  // 高位刹车灯条
  addRearQuad(b, 0, 2.66, -4.605, 0.6, 0.04, TAILLIGHT, 0, GLOW_TAILLIGHT);
  // 后保险杠（深色）+ 镀铬饰条 + 牌照凹槽 + 鲁H 蓝牌 + 红色反光片
  addBox(b, 0, 0.64, -4.58, 2.2, 0.24, 0.14, DARK_PLASTIC, 0);
  addRearQuad(b, 0, 0.735, -4.651, 1.7, 0.014, CHROME);
  addRearQuad(b, 0, 0.64, -4.6512, 0.5, 0.15, DARK_PLASTIC);
  addPlate(b, 'rear', 0, 0.64, -4.653, 0.46, 0.13, PLATE_BLUE);
  addRearQuad(b, -0.72, 0.64, -4.6514, 0.14, 0.035, REFLECTOR);
  addRearQuad(b, 0.72, 0.64, -4.6514, 0.14, 0.035, REFLECTOR);

  // --- 顶置空调机组（车顶中后段）+ 顶部 / 侧面散热格栅 ---
  addBox(b, 0, 3.22, -0.75, 1.6, 0.24, 2.6, BUS_ROOF_UNIT, 0);
  addQuad(b, [-0.55, 3.342, 0.15], [0.55, 3.342, 0.15], [0.55, 3.342, 0.02], [-0.55, 3.342, 0.02], DARK_PLASTIC, 0);
  addQuad(b, [-0.55, 3.342, 0.45], [0.55, 3.342, 0.45], [0.55, 3.342, 0.32], [-0.55, 3.342, 0.32], DARK_PLASTIC, 0);
  addSidePatch(b, 1, 0.802, 3.14, -1.65, -1.45, 0.802, 3.29, -1.65, -1.45, DARK_PLASTIC, 0);
  addSidePatch(b, -1, 0.802, 3.14, -1.65, -1.45, 0.802, 3.29, -1.65, -1.45, DARK_PLASTIC, 0);

  // --- 四轮：五辐银色合金轮辋（radial 8）+ 深色轮拱 + 黄色轮眉唇边 ---
  addWheel(b, -1.13, 0.5, 2.95, 0.5, 0.28, 8, false, ALLOY_SILVER, undefined, -1, true);
  addWheel(b, 1.13, 0.5, 2.95, 0.5, 0.28, 8, false, ALLOY_SILVER, undefined, 1, true);
  addWheel(b, -1.13, 0.5, -2.65, 0.5, 0.28, 8, false, ALLOY_SILVER, undefined, -1, true);
  addWheel(b, 1.13, 0.5, -2.65, 0.5, 0.28, 8, false, ALLOY_SILVER, undefined, 1, true);
  for (const side of [-1, 1] as const) {
    addWheelArchRing(b, side, 1.253, 0.5, 2.95, 0.46, 0.64, 0, 180, 4, DARK_PLASTIC);
    addWheelArchRing(b, side, 1.253, 0.5, -2.65, 0.46, 0.64, 0, 180, 4, DARK_PLASTIC);
    addWheelArchFlare(b, side, 1.253, 0.64, 0.5, 2.95, 0, 180, 4, BUS_YELLOW, BUS_YELLOW, 0, 0.018, 0.05, 0.03);
    addWheelArchFlare(b, side, 1.253, 0.64, 0.5, -2.65, 0, 180, 4, BUS_YELLOW, BUS_YELLOW, 0, 0.018, 0.05, 0.03);
  }

  // --- 长臂外摆后视镜（深色支臂 + 竖向镜壳 + 深色镜面） ---
  for (const side of [-1, 1] as const) {
    addBox(b, side * 1.36, 2.12, 4.15, 0.3, 0.05, 0.06, DARK_PLASTIC, 0);
    addBox(b, side * 1.44, 2.0, 4.12, 0.08, 0.34, 0.1, DARK_PLASTIC, 0);
    addMirrorGlass(b, side * 1.44, 2.0, 4.069, 0.06, 0.28);
  }

  return b.toGeometry();
}

// ===========================================================================
// 车辆共享 kit
// ===========================================================================

export interface VehicleKits {
  material: THREE.MeshStandardMaterial;
  sedan: THREE.BufferGeometry;
  van: THREE.BufferGeometry;
  ebike: THREE.BufferGeometry;
  /** 带坐姿骑手的电瓶车（动态车流使用） */
  ebikeRider: THREE.BufferGeometry;
  tricycle: THREE.BufferGeometry;
  /** 老头乐（山东封闭式电动三轮篷车，单前轮 + 双后轮） */
  laotoule: THREE.BufferGeometry;
  /** 共享电单车（哈啰蓝 / 美团黄） */
  sharedEbike: THREE.BufferGeometry;
  /**
   * 可选扩展几何（默认不构建、0 额外 Draw Call）：
   * Slot 10 可按需挂载 buildYutaiBusGeometry() / buildCanopyEbikeGeometry() /
   * buildCanopyEbikeRiderGeometry() 后交给对应 create*Instances 助手。
   */
  yutaiBus?: THREE.BufferGeometry;
  canopyEbike?: THREE.BufferGeometry;
  canopyEbikeRider?: THREE.BufferGeometry;
  triangles: {
    sedan: number;
    van: number;
    ebike: number;
    ebikeRider: number;
    tricycle: number;
    laotoule: number;
    sharedEbike: number;
  };
  dispose(): void;
}

function triCount(geom: THREE.BufferGeometry): number {
  return (geom.getIndex()?.count ?? 0) / 3;
}

/** 一次性构建全部车辆共享几何 + 涂装材质 */
export function createVehicleKits(): VehicleKits {
  const material = createPaintAwareMaterial();
  const sedan = buildSedanGeometry();
  const van = buildVanGeometry();
  const ebike = buildEbikeGeometry();
  const ebikeRider = buildEbikeRiderGeometry();
  const tricycle = buildTricycleGeometry();
  const laotoule = buildLaotouleGeometry();
  const sharedEbike = buildSharedEbikeGeometry();
  return {
    material,
    sedan,
    van,
    ebike,
    ebikeRider,
    tricycle,
    laotoule,
    sharedEbike,
    triangles: {
      sedan: triCount(sedan),
      van: triCount(van),
      ebike: triCount(ebike),
      ebikeRider: triCount(ebikeRider),
      tricycle: triCount(tricycle),
      laotoule: triCount(laotoule),
      sharedEbike: triCount(sharedEbike),
    },
    dispose(): void {
      const disposeGeom = (geom: THREE.BufferGeometry): void => {
        const parked = _parkedGeometryCache.get(geom);
        if (parked) {
          parked.dispose();
          _parkedGeometryCache.delete(geom);
        }
        geom.dispose();
      };
      disposeGeom(sedan);
      disposeGeom(van);
      disposeGeom(ebike);
      disposeGeom(ebikeRider);
      disposeGeom(tricycle);
      disposeGeom(laotoule);
      disposeGeom(sharedEbike);
      material.dispose();
    },
  };
}

// ---------------------------------------------------------------------------
// 静态停放实例
// ---------------------------------------------------------------------------

export interface VehiclePlacement {
  x: number;
  z: number;
  y?: number;
  /** 绕 Y 轴旋转（弧度），车头本地 +Z */
  rotation?: number;
  scale?: number;
  /** 实例色（车漆/挡风被/货厢），默认取色板首个 */
  color?: number | string;
}

export interface VehicleInstances {
  mesh: THREE.InstancedMesh;
  count: number;
  stats: {
    count: number;
    trianglesPerVehicle: number;
    triangles: number;
    drawCalls: number;
  };
  dispose(): void;
}

function createStaticVehicleInstances(
  geometry: THREE.BufferGeometry,
  material: THREE.MeshStandardMaterial,
  placements: VehiclePlacement[],
  defaultPalette: readonly number[],
  name: string,
  castShadow: boolean,
): VehicleInstances {
  const count = placements.length;
  const capacity = Math.max(1, count);
  // 停放车辆熄灯：使用 aGlow 归零的变体几何，黄昏不会点亮车灯
  const mesh = new THREE.InstancedMesh(getParkedGeometry(geometry), material, capacity);
  mesh.name = name;
  mesh.frustumCulled = false;
  mesh.castShadow = castShadow;
  mesh.receiveShadow = false;

  for (let i = 0; i < count; i++) {
    const pl = placements[i];
    const sc = pl.scale ?? 1;
    _tmpEuler.set(0, pl.rotation ?? 0, 0);
    _tmpQuat.setFromEuler(_tmpEuler);
    _tmpPos.set(pl.x, pl.y ?? 0, pl.z);
    _tmpScale.set(sc, sc, sc);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    mesh.setMatrixAt(i, _tmpMat);
    const color = pl.color ?? defaultPalette[i % defaultPalette.length];
    _tmpColor.set(color);
    mesh.setColorAt(i, _tmpColor);
  }
  mesh.count = count;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;

  const tris = triCount(geometry);
  return {
    mesh,
    count,
    stats: {
      count,
      trianglesPerVehicle: tris,
      triangles: count * tris,
      drawCalls: 1,
    },
    dispose(): void {
      mesh.dispose();
      mesh.removeFromParent();
    },
  };
}

export interface VehicleInstanceOptions {
  kits?: VehicleKits;
  castShadow?: boolean;
  /** 覆盖默认实例色板 */
  paints?: readonly number[];
  /** 覆盖实例 mesh 名称 */
  name?: string;
}

function wrapOwnedKits(inst: VehicleInstances, owns: boolean, kits: VehicleKits): VehicleInstances {
  if (!owns) return inst;
  const prevDispose = inst.dispose;
  inst.dispose = (): void => {
    prevDispose();
    kits.dispose();
  };
  return inst;
}

export function createSedanInstances(
  placements: VehiclePlacement[],
  options: VehicleInstanceOptions = {},
): VehicleInstances {
  const owns = !options.kits;
  const kits = options.kits ?? createVehicleKits();
  const inst = createStaticVehicleInstances(
    kits.sedan,
    kits.material,
    placements,
    options.paints ?? CAR_PAINTS,
    options.name ?? 'parked-sedans',
    options.castShadow ?? false,
  );
  return wrapOwnedKits(inst, owns, kits);
}

export function createVanInstances(
  placements: VehiclePlacement[],
  options: VehicleInstanceOptions = {},
): VehicleInstances {
  const owns = !options.kits;
  const kits = options.kits ?? createVehicleKits();
  const inst = createStaticVehicleInstances(
    kits.van,
    kits.material,
    placements,
    options.paints ?? VAN_PAINTS,
    options.name ?? 'parked-vans',
    options.castShadow ?? false,
  );
  return wrapOwnedKits(inst, owns, kits);
}

export function createEbikeInstances(
  placements: VehiclePlacement[],
  options: VehicleInstanceOptions = {},
): VehicleInstances {
  const owns = !options.kits;
  const kits = options.kits ?? createVehicleKits();
  const inst = createStaticVehicleInstances(
    kits.ebike,
    kits.material,
    placements,
    options.paints ?? EBIKE_PAINTS,
    options.name ?? 'parked-ebikes',
    options.castShadow ?? false,
  );
  return wrapOwnedKits(inst, owns, kits);
}

/** 带骑手的电瓶车静态实例（一般动态车流内建，此处供特殊摆放使用） */
export function createEbikeRiderInstances(
  placements: VehiclePlacement[],
  options: VehicleInstanceOptions = {},
): VehicleInstances {
  const owns = !options.kits;
  const kits = options.kits ?? createVehicleKits();
  const inst = createStaticVehicleInstances(
    kits.ebikeRider,
    kits.material,
    placements,
    options.paints ?? EBIKE_PAINTS,
    options.name ?? 'ebike-riders',
    options.castShadow ?? false,
  );
  return wrapOwnedKits(inst, owns, kits);
}

export function createTricycleInstances(
  placements: VehiclePlacement[],
  options: VehicleInstanceOptions = {},
): VehicleInstances {
  const owns = !options.kits;
  const kits = options.kits ?? createVehicleKits();
  const inst = createStaticVehicleInstances(
    kits.tricycle,
    kits.material,
    placements,
    options.paints ?? TRICYCLE_PAINTS,
    options.name ?? 'parked-tricycles',
    options.castShadow ?? false,
  );
  return wrapOwnedKits(inst, owns, kits);
}

/** 老头乐（山东封闭式电动三轮篷车：单前轮 + 双后轮，5 色车漆）静态停放实例 */
export function createLaotouleInstances(
  placements: VehiclePlacement[],
  options: VehicleInstanceOptions = {},
): VehicleInstances {
  const owns = !options.kits;
  const kits = options.kits ?? createVehicleKits();
  const inst = createStaticVehicleInstances(
    kits.laotoule,
    kits.material,
    placements,
    options.paints ?? LAOTOULE_PAINTS,
    options.name ?? 'parked-laotoule',
    options.castShadow ?? false,
  );
  return wrapOwnedKits(inst, owns, kits);
}

/** 共享电单车（哈啰蓝 / 美团黄）静态停放实例 */
export function createSharedEbikeInstances(
  placements: VehiclePlacement[],
  options: VehicleInstanceOptions = {},
): VehicleInstances {
  const owns = !options.kits;
  const kits = options.kits ?? createVehicleKits();
  const inst = createStaticVehicleInstances(
    kits.sharedEbike,
    kits.material,
    placements,
    options.paints ?? SHARED_EBIKE_PAINTS,
    options.name ?? 'parked-shared-ebikes',
    options.castShadow ?? false,
  );
  return wrapOwnedKits(inst, owns, kits);
}

/** 释放独立构建的几何及其熄灯克隆缓存（配合可选几何助手使用） */
function wrapOwnedGeometry(
  inst: VehicleInstances,
  geom: THREE.BufferGeometry,
  ownsGeom: boolean,
): VehicleInstances {
  if (!ownsGeom) return inst;
  const prev = inst.dispose;
  inst.dispose = (): void => {
    prev();
    const parked = _parkedGeometryCache.get(geom);
    if (parked) {
      parked.dispose();
      _parkedGeometryCache.delete(geom);
    }
    geom.dispose();
  };
  return inst;
}

/**
 * 鱼台城乡公交 / 济宁交运静态实例（默认 BUS_PAINTS；与现有车辆共用 kits.material，
 * 不新建材质 / 着色器；仅在调用时创建 1 个 InstancedMesh = +1 Draw Call）。
 * 可配合 `{ kits: { ...kits, yutaiBus: buildYutaiBusGeometry() } }` 复用外部几何。
 */
export function createYutaiBusInstances(
  placements: VehiclePlacement[],
  options: VehicleInstanceOptions = {},
): VehicleInstances {
  const owns = !options.kits;
  const kits = options.kits ?? createVehicleKits();
  const geom = kits.yutaiBus ?? buildYutaiBusGeometry();
  const ownsGeom = !kits.yutaiBus;
  const inst = createStaticVehicleInstances(
    geom,
    kits.material,
    placements,
    options.paints ?? BUS_PAINTS,
    options.name ?? 'parked-yutai-bus',
    options.castShadow ?? false,
  );
  return wrapOwnedGeometry(wrapOwnedKits(inst, owns, kits), geom, ownsGeom);
}

/**
 * 山东遮阳棚电瓶车静态实例（原装车体 + 挡风被 + 拱形蓝帆布遮阳棚；默认 EBIKE_PAINTS）。
 * 可选向 propAssembler 暴露：不调用则 0 新 Draw Call，调用时为 +1 InstancedMesh。
 */
export function createCanopyEbikeInstances(
  placements: VehiclePlacement[],
  options: VehicleInstanceOptions = {},
): VehicleInstances {
  const owns = !options.kits;
  const kits = options.kits ?? createVehicleKits();
  const geom = kits.canopyEbike ?? buildCanopyEbikeGeometry();
  const ownsGeom = !kits.canopyEbike;
  const inst = createStaticVehicleInstances(
    geom,
    kits.material,
    placements,
    options.paints ?? EBIKE_PAINTS,
    options.name ?? 'parked-canopy-ebikes',
    options.castShadow ?? false,
  );
  return wrapOwnedGeometry(wrapOwnedKits(inst, owns, kits), geom, ownsGeom);
}

/** 山东遮阳棚电瓶车 + 骑手静态实例（供特殊摆放 / 动态车流可选使用） */
export function createCanopyEbikeRiderInstances(
  placements: VehiclePlacement[],
  options: VehicleInstanceOptions = {},
): VehicleInstances {
  const owns = !options.kits;
  const kits = options.kits ?? createVehicleKits();
  const geom = kits.canopyEbikeRider ?? buildCanopyEbikeRiderGeometry();
  const ownsGeom = !kits.canopyEbikeRider;
  const inst = createStaticVehicleInstances(
    geom,
    kits.material,
    placements,
    options.paints ?? EBIKE_PAINTS,
    options.name ?? 'canopy-ebike-riders',
    options.castShadow ?? false,
  );
  return wrapOwnedGeometry(wrapOwnedKits(inst, owns, kits), geom, ownsGeom);
}

export interface ParkedRowOptions {
  /** 车位间距（米），默认 0.85 */
  spacing?: number;
  /** 起点方向沿线随机抖动（米），默认 0.12 */
  jitter?: number;
  /** 朝向随机偏转（弧度），默认 0.07 */
  rotationJitter?: number;
  /** 确定性随机种子，默认 1 */
  seed?: number;
  /** 实例色板，默认按车型取色板 */
  paints?: readonly number[];
  kits?: VehicleKits;
  castShadow?: boolean;
  /** 车辆所在路面高度 */
  y?: number;
}

export interface ParkedRowResult extends VehicleInstances {
  placements: VehiclePlacement[];
}

export type ParkedRowKind = 'ebike' | 'tricycle' | 'laotoule' | 'sharedEbike';

const ROW_DEFAULT_SPACING: Record<ParkedRowKind, number> = {
  ebike: 0.85,
  tricycle: 1.35,
  laotoule: 1.15,
  sharedEbike: 0.7,
};

const ROW_DEFAULT_PAINTS: Record<ParkedRowKind, readonly number[]> = {
  ebike: EBIKE_PAINTS,
  tricycle: TRICYCLE_PAINTS,
  laotoule: LAOTOULE_PAINTS,
  sharedEbike: SHARED_EBIKE_PAINTS,
};

/**
 * 沿人行道外缘折线（from → to）成排停放车辆，默认电瓶车，按 spacing 间距与朝向自动生成实例。
 * 车头朝道路一侧（垂直于排布方向）。
 */
export function createParkedVehicleRow(
  from: [number, number],
  to: [number, number],
  options: ParkedRowOptions = {},
  kind: ParkedRowKind = 'ebike',
): ParkedRowResult {
  const spacing = options.spacing ?? ROW_DEFAULT_SPACING[kind];
  const jitter = options.jitter ?? 0.12;
  const rotJitter = options.rotationJitter ?? 0.07;
  const rng = mulberry32(options.seed ?? 1);
  const dx = to[0] - from[0];
  const dz = to[1] - from[1];
  const length = Math.hypot(dx, dz);
  const dirX = length > 1e-4 ? dx / length : 0;
  const dirZ = length > 1e-4 ? dz / length : 1;
  const count = length > 0.01 ? Math.floor(length / spacing) + 1 : 1;
  const baseYaw = Math.atan2(dirX, dirZ) + Math.PI / 2;
  const palette = options.paints ?? ROW_DEFAULT_PAINTS[kind];

  const placements: VehiclePlacement[] = [];
  for (let i = 0; i < count; i++) {
    const along = i * spacing + (rng() - 0.5) * jitter * 2;
    const placement: VehiclePlacement = {
      x: from[0] + dirX * along,
      z: from[1] + dirZ * along,
      rotation: baseYaw + (rng() - 0.5) * rotJitter * 2,
      // 按序循环取色，保证各色变体在整排中均匀出现
      color: palette[(i + (options.seed ?? 1)) % palette.length],
    };
    if (options.y !== undefined) placement.y = options.y;
    placements.push(placement);
  }

  const opts: VehicleInstanceOptions = {
    kits: options.kits,
    castShadow: options.castShadow,
  };
  let inst: VehicleInstances;
  switch (kind) {
    case 'tricycle':
      inst = createTricycleInstances(placements, opts);
      break;
    case 'laotoule':
      inst = createLaotouleInstances(placements, opts);
      break;
    case 'sharedEbike':
      inst = createSharedEbikeInstances(placements, opts);
      break;
    default:
      inst = createEbikeInstances(placements, opts);
      break;
  }
  return { ...inst, placements };
}

/** 电瓶车成排停放（同 createParkedVehicleRow，kind = ebike） */
export function createParkedEbikeRow(
  from: [number, number],
  to: [number, number],
  options: ParkedRowOptions = {},
): ParkedRowResult {
  return createParkedVehicleRow(from, to, options, 'ebike');
}

/** 三轮车成排停放 */
export function createParkedTricycleRow(
  from: [number, number],
  to: [number, number],
  options: ParkedRowOptions = {},
): ParkedRowResult {
  return createParkedVehicleRow(from, to, options, 'tricycle');
}

/** 老头乐成排停放 */
export function createParkedLaotouleRow(
  from: [number, number],
  to: [number, number],
  options: ParkedRowOptions = {},
): ParkedRowResult {
  return createParkedVehicleRow(from, to, options, 'laotoule');
}

/** 共享电单车成排停放（哈啰蓝 / 美团黄） */
export function createParkedSharedEbikeRow(
  from: [number, number],
  to: [number, number],
  options: ParkedRowOptions = {},
): ParkedRowResult {
  return createParkedVehicleRow(from, to, options, 'sharedEbike');
}

// ===========================================================================
// TrafficController —— 动态车流（靠右行驶 / 安全跟车 / 路口减速 / 高程贴合）
// ===========================================================================

export type TrafficRoadPoint = [number, number] | { x: number; z: number };

export interface RoadIntersection {
  /** 沿中心线的弧长（m） */
  s: number;
  /** 减速半径（m），默认 10 */
  radius?: number;
  /** 路口中心速度系数（相对限速），默认 0.45 */
  factor?: number;
}

export interface RoadCenterline {
  name?: string;
  /** 道路中心线折线（x, z），车流可双向行驶 */
  points: TrafficRoadPoint[];
  /** 双向总车道数，默认 2（每向 1 条） */
  lanes?: number;
  /** 单车道宽（m），默认 3.5 */
  laneWidth?: number;
  /** 限速（m/s），默认 9（≈ 32 km/h） */
  speedLimit?: number;
  /** 路口位置（沿中心线弧长），用于平滑减速 */
  intersections?: Array<number | RoadIntersection>;
  /** 是否闭合环线，默认 false（非闭合道路车辆到端点后回绕循环） */
  closed?: boolean;
}

export interface TrafficOptions {
  /** 动态轿车数，默认 26 */
  sedans?: number;
  /** 动态面包车数，默认 4 */
  vans?: number;
  /** 动态电瓶车（带骑手）数，默认 12 */
  ebikes?: number;
  /** 电瓶车基准速度（m/s），默认 5.2 */
  ebikeSpeed?: number;
  /** 确定性随机种子，默认 20241223 */
  seed?: number;
  carPaints?: readonly number[];
  ebikePaints?: readonly number[];
  kits?: VehicleKits;
  castShadow?: boolean;
  /**
   * 可选路面高程回调（如 +1.50 m 西支河桥面）：返回世界坐标 (x, z) 处的路面 Y，
   * 动态车辆将贴合该高度行驶，避免穿入桥体或悬空。
   */
  sampleY?: (x: number, z: number) => number;
}

export interface TrafficStats {
  vehicles: number;
  sedans: number;
  vans: number;
  ebikes: number;
  triangles: number;
  drawCalls: number;
}

type VehicleKind = 'sedan' | 'van' | 'ebike';

interface RoadRuntime {
  x: Float32Array;
  z: Float32Array;
  cum: Float32Array;
  length: number;
  lanes: number;
  laneWidth: number;
  speedLimit: number;
  intersections: Array<{ s: number; radius: number; factor: number }>;
}

interface TrafficVehicle {
  road: number;
  dir: 1 | -1;
  kind: VehicleKind;
  t: number;
  speed: number;
  baseSpeed: number;
  lateral: number;
  length: number;
  colorIndex: number;
  renderIndex: number;
  glowIndex: number;
}

interface SampleOut {
  x: number;
  z: number;
  tx: number;
  tz: number;
}

const _sample: SampleOut = { x: 0, z: 0, tx: 0, tz: 1 };

function toPoint(p: TrafficRoadPoint): [number, number] {
  return Array.isArray(p) ? [p[0], p[1]] : [p.x, p.z];
}

function buildRoadRuntime(road: RoadCenterline): RoadRuntime {
  const pts = road.points.map(toPoint);
  if (road.closed && pts.length > 1) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) > 1e-4) {
      pts.push([first[0], first[1]]);
    }
  }
  const n = Math.max(1, pts.length);
  const x = new Float32Array(n);
  const z = new Float32Array(n);
  const cum = new Float32Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const p = pts[Math.min(i, pts.length - 1)];
    x[i] = p[0];
    z[i] = p[1];
    if (i > 0) acc += Math.hypot(x[i] - x[i - 1], z[i] - z[i - 1]);
    cum[i] = acc;
  }
  const intersections: Array<{ s: number; radius: number; factor: number }> = [];
  for (const it of road.intersections ?? []) {
    if (typeof it === 'number') {
      intersections.push({ s: it, radius: 10, factor: 0.45 });
    } else {
      intersections.push({
        s: it.s,
        radius: it.radius ?? 10,
        factor: it.factor ?? 0.45,
      });
    }
  }
  return {
    x,
    z,
    cum,
    length: Math.max(acc, 1),
    lanes: Math.max(2, Math.round(road.lanes ?? 2)),
    laneWidth: road.laneWidth ?? 3.5,
    speedLimit: road.speedLimit ?? 9,
    intersections,
  };
}

function sampleRoad(road: RoadRuntime, s: number, out: SampleOut): void {
  const L = road.length;
  let d = s % L;
  if (d < 0) d += L;
  const cum = road.cum;
  let lo = 0;
  let hi = cum.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid] <= d) lo = mid;
    else hi = mid - 1;
  }
  if (hi < 0) hi = 0;
  const segLen = cum[lo + 1] - cum[lo];
  const t = segLen > 1e-6 ? (d - cum[lo]) / segLen : 0;
  const x0 = road.x[lo];
  const z0 = road.z[lo];
  const x1 = road.x[lo + 1];
  const z1 = road.z[lo + 1];
  out.x = x0 + (x1 - x0) * t;
  out.z = z0 + (z1 - z0) * t;
  const dx = x1 - x0;
  const dz = z1 - z0;
  const l = Math.hypot(dx, dz) || 1;
  out.tx = dx / l;
  out.tz = dz / l;
}

/** 直接向 InstancedMesh 的 instanceMatrix 数组写入 Y 轴偏航 + 平移矩阵（列主序） */
function writeYawMatrix(
  arr: Float32Array,
  index: number,
  x: number,
  y: number,
  z: number,
  yaw: number,
): void {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const o = index * 16;
  arr[o] = c;
  arr[o + 1] = 0;
  arr[o + 2] = -s;
  arr[o + 3] = 0;
  arr[o + 4] = 0;
  arr[o + 5] = 1;
  arr[o + 6] = 0;
  arr[o + 7] = 0;
  arr[o + 8] = s;
  arr[o + 9] = 0;
  arr[o + 10] = c;
  arr[o + 11] = 0;
  arr[o + 12] = x;
  arr[o + 13] = y;
  arr[o + 14] = z;
  arr[o + 15] = 1;
}

/** 同上，但绕 Y 轴缩放水平尺寸（用于不同车型复用同一份车灯光斑几何） */
function writeYawScaledMatrix(
  arr: Float32Array,
  index: number,
  x: number,
  y: number,
  z: number,
  yaw: number,
  scale: number,
): void {
  const c = Math.cos(yaw) * scale;
  const s = Math.sin(yaw) * scale;
  const o = index * 16;
  arr[o] = c;
  arr[o + 1] = 0;
  arr[o + 2] = -s;
  arr[o + 3] = 0;
  arr[o + 4] = 0;
  arr[o + 5] = 1;
  arr[o + 6] = 0;
  arr[o + 7] = 0;
  arr[o + 8] = s;
  arr[o + 9] = 0;
  arr[o + 10] = c;
  arr[o + 11] = 0;
  arr[o + 12] = x;
  arr[o + 13] = y;
  arr[o + 14] = z;
  arr[o + 15] = 1;
}

/**
 * 贴地车灯光斑相对路面的抬升量（m）。路面标线抬升 0.014 m、路口叠加层 0.015 m、
 * 排水沟细节 0.016 m，因此 0.04 m 既有足够净空避免深度冲突（材质 depthWrite = false，
 * 不做深度写入，只做深度测试），又贴近路面、不产生悬浮感。
 */
const TRAFFIC_POOL_LIFT_M = 0.04;

/**
 * 共享车灯光斑几何（贴地、法线朝上、局部 +Z 为车头方向）：
 *  - aKind = 0：前照灯暖白扇形（保险杠前方，近亮远暗）；
 *  - aKind = 1：尾灯红色光晕（车尾后方）。
 * 所有动态车辆共用 1 个 InstancedMesh + 1 次 Draw Call。
 */
function buildTrafficLightPoolGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const uv: number[] = [];
  const kind: number[] = [];
  const idx: number[] = [];
  const addStrip = (
    zNear: number,
    zFar: number,
    hwNear: number,
    hwFar: number,
    k: number,
  ): void => {
    const base = pos.length / 3;
    pos.push(
      -hwNear, 0, zNear,
      hwNear, 0, zNear,
      hwFar, 0, zFar,
      -hwFar, 0, zFar,
    );
    uv.push(0, 0, 1, 0, 1, 1, 0, 1);
    kind.push(k, k, k, k);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };
  addStrip(2.2, 9.5, 0.5, 2.1, 0);
  addStrip(-2.3, -5.0, 0.85, 1.25, 1);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geom.setAttribute('aKind', new THREE.Float32BufferAttribute(kind, 1));
  geom.setIndex(idx);
  return geom;
}

/** 动态车流贴地光斑材质：加法混合、零深度写入、随黄昏斜坡自动显隐 */
function createTrafficLightPoolMaterial(): THREE.ShaderMaterial {
  const material = new THREE.ShaderMaterial({
    uniforms: {
      uHeadColor: { value: new THREE.Color(0xffe6b8) },
      uTailColor: { value: new THREE.Color(0xff3a26) },
      uOpacity: { value: 0 },
    },
    vertexShader: `
      attribute float aKind;
      varying vec2 vUv;
      varying float vKind;
      void main() {
        vUv = uv;
        vKind = aKind;
        vec4 worldPos = modelMatrix * instanceMatrix * vec4( position, 1.0 );
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uHeadColor;
      uniform vec3 uTailColor;
      uniform float uOpacity;
      varying vec2 vUv;
      varying float vKind;
      void main() {
        float across = 1.0 - abs( vUv.x * 2.0 - 1.0 );
        float along = 1.0 - vUv.y;
        float a;
        if ( vKind < 0.5 ) {
          // 前照灯光锥：近灯头最亮，向前渐隐、横向余弦衰减
          a = pow( across, 1.7 ) * pow( along, 1.45 ) * 0.42;
        } else {
          // 尾灯光晕：车尾后方短促红光
          a = pow( across, 2.1 ) * pow( along, 1.6 ) * 0.34;
        }
        float alpha = a * uOpacity;
        if ( alpha < 0.003 ) discard;
        gl_FragColor = vec4( vKind < 0.5 ? uHeadColor : uTailColor, alpha );
        // 与路灯贴地光斑（streetFurniture）一致的输出色彩空间转换：
        // 线性工作空间颜色 → sRGB 帧缓冲，避免金辉/入夜光带发暗发脏。
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    forceSinglePass: true,
    fog: false,
    toneMapped: false,
  });
  material.onBeforeRender = (renderer, scene) => {
    const ramp = computeDuskLampRamp(scene, renderer);
    material.uniforms.uOpacity.value = ramp * ramp;
  };
  return material;
}

interface VehicleBucket {
  road: number;
  dir: 1 | -1;
  list: TrafficVehicle[];
}

/**
 * 轻量动态车流控制器：
 *  - 输入若干道路中心线；车辆按「靠右行驶」规则分配右侧车道（电瓶车贴外侧非机动车道）；
 *  - 电瓶车使用带骑手版本几何（ebikeRider），轿车/面包车使用各自涂装几何；
 *  - 同向车辆按弧长排序并保持安全跟车间距（2.2 m + 1.15 s 时距），路口附近平滑减速；
 *  - 可选 sampleY(x, z) 高程回调，让车辆贴合桥面等起伏路面；
 *  - 每帧只做少量数值积分并直接写入 InstancedMesh.instanceMatrix，不产生任何新对象分配。
 *  - 轿车 / 面包车 / 电瓶车各 1 个 InstancedMesh，合计 ≤ 3 个 Draw Call。
 */
export class TrafficController {
  readonly group: THREE.Group;
  readonly stats: TrafficStats;
  private readonly roads: RoadRuntime[];
  private readonly vehicles: TrafficVehicle[] = [];
  private readonly buckets: VehicleBucket[] = [];
  private readonly kits: VehicleKits;
  private readonly ownsKits: boolean;
  private readonly meshes: Partial<Record<VehicleKind, THREE.InstancedMesh>> = {};
  private readonly countsByKind: Record<VehicleKind, number>;
  private readonly sampleY: ((x: number, z: number) => number) | undefined;
  /** 黄昏贴地车灯光斑（所有动态车辆合并 1 个 InstancedMesh） */
  private readonly glowMesh: THREE.InstancedMesh | null;
  private readonly glowMaterial: THREE.ShaderMaterial | null;
  private paused = false;

  constructor(roads: RoadCenterline[], options: TrafficOptions = {}) {
    const rng = mulberry32(options.seed ?? 20241223);
    this.ownsKits = !options.kits;
    this.kits = options.kits ?? createVehicleKits();
    this.sampleY = typeof options.sampleY === 'function' ? options.sampleY : undefined;
    this.group = new THREE.Group();
    this.group.name = 'traffic';

    this.roads = roads
      .filter((r) => r.points && r.points.length >= 2)
      .map(buildRoadRuntime);

    const sedans = Math.max(0, Math.floor(options.sedans ?? 26));
    const vans = Math.max(0, Math.floor(options.vans ?? 4));
    const ebikes = Math.max(0, Math.floor(options.ebikes ?? 12));
    const ebikeSpeed = options.ebikeSpeed ?? 5.2;
    const carPaints = options.carPaints ?? CAR_PAINTS;
    const ebikePaints = options.ebikePaints ?? EBIKE_PAINTS;

    const roadWeights: number[] = [];
    let totalWeight = 0;
    for (const r of this.roads) {
      const w = Math.max(1, r.length);
      roadWeights.push(w);
      totalWeight += w;
    }
    const pickRoad = (): number => {
      if (this.roads.length === 0) return 0;
      let r = rng() * totalWeight;
      for (let i = 0; i < this.roads.length; i++) {
        r -= roadWeights[i];
        if (r <= 0) return i;
      }
      return this.roads.length - 1;
    };

    const kindList: VehicleKind[] = [];
    for (let i = 0; i < sedans; i++) kindList.push('sedan');
    for (let i = 0; i < vans; i++) kindList.push('van');
    for (let i = 0; i < ebikes; i++) kindList.push('ebike');

    if (this.roads.length > 0) {
      for (const kind of kindList) {
        const roadIdx = pickRoad();
        const road = this.roads[roadIdx];
        const dir: 1 | -1 = rng() < 0.5 ? 1 : -1;
        let lateral: number;
        let baseSpeed: number;
        let length: number;
        let colorIndex: number;
        if (kind === 'ebike') {
          // 非机动车道：紧贴机动车道外侧
          lateral = road.laneWidth * (road.lanes / 2) + 0.85;
          baseSpeed = Math.min(
            ebikeSpeed * (0.88 + rng() * 0.24),
            road.speedLimit * 0.68,
          );
          length = 1.85;
          colorIndex = Math.floor(rng() * ebikePaints.length);
        } else {
          const lanesPerDir = Math.max(1, Math.floor(road.lanes / 2));
          const laneIdx = Math.floor(rng() * lanesPerDir);
          lateral = road.laneWidth * (0.5 + laneIdx);
          const factor = kind === 'van' ? 0.86 : 0.9 + rng() * 0.16;
          baseSpeed = road.speedLimit * factor;
          length = kind === 'van' ? 4.35 : 4.5;
          colorIndex = Math.floor(rng() * carPaints.length);
        }
        this.vehicles.push({
          road: roadIdx,
          dir,
          kind,
          t: rng() * road.length,
          speed: baseSpeed * 0.8,
          baseSpeed,
          lateral,
          length,
          colorIndex,
          renderIndex: 0,
          glowIndex: this.vehicles.length,
        });
      }
    }

    // 按 道路 + 方向 分桶，并按弧长排序（跟车逻辑保持顺序不超车）
    const bucketMap = new Map<string, VehicleBucket>();
    for (const v of this.vehicles) {
      const key = `${v.road}:${v.dir}`;
      let bucket = bucketMap.get(key);
      if (!bucket) {
        bucket = { road: v.road, dir: v.dir, list: [] };
        bucketMap.set(key, bucket);
        this.buckets.push(bucket);
      }
      bucket.list.push(v);
    }
    for (const bucket of this.buckets) {
      bucket.list.sort((a, b) => a.t - b.t);
      const L = this.roads[bucket.road].length;
      // 沿整条道路等距铺开（保留确定的小抖动），避免随机出生聚簇造成长段空路，
      // 让黄昏时湖陵二路 / 鱼新一路始终有连续的车灯光带。
      const n = bucket.list.length;
      const slot = L / Math.max(1, n);
      const phase = rng() * slot;
      for (let i = 0; i < n; i++) {
        const v = bucket.list[i];
        const jitter = (rng() - 0.5) * Math.min(18, slot * 0.3);
        v.t = ((((i + 0.5) * slot + phase + jitter) % L) + L) % L;
      }
      bucket.list.sort((a, b) => a.t - b.t);
      // 简单的初始间距修正，避免出生时重叠
      for (let i = 1; i < bucket.list.length; i++) {
        const prev = bucket.list[i - 1];
        const cur = bucket.list[i];
        const minT = prev.t + (prev.length + cur.length) * 0.5 + 2.5;
        if (cur.t < minT) cur.t = Math.min(L - 0.5, minT);
      }
    }

    // 按车型建立实例槽位
    const byKind: Record<VehicleKind, TrafficVehicle[]> = {
      sedan: [],
      van: [],
      ebike: [],
    };
    for (const v of this.vehicles) byKind[v.kind].push(v);
    this.countsByKind = {
      sedan: byKind.sedan.length,
      van: byKind.van.length,
      ebike: byKind.ebike.length,
    };

    const paletteFor = (kind: VehicleKind): readonly number[] =>
      kind === 'ebike' ? ebikePaints : kind === 'van' && !options.carPaints ? VAN_PAINTS : carPaints;

    const createMesh = (
      kind: VehicleKind,
      geometry: THREE.BufferGeometry,
      name: string,
    ): void => {
      const list = byKind[kind];
      if (list.length === 0) return;
      const mesh = new THREE.InstancedMesh(geometry, this.kits.material, list.length);
      mesh.name = name;
      mesh.frustumCulled = false;
      mesh.castShadow = options.castShadow ?? false;
      mesh.receiveShadow = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      const palette = paletteFor(kind);
      for (let i = 0; i < list.length; i++) {
        list[i].renderIndex = i;
        _tmpColor.set(palette[list[i].colorIndex % palette.length]);
        mesh.setColorAt(i, _tmpColor);
      }
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      this.meshes[kind] = mesh;
      this.group.add(mesh);
    };

    createMesh('sedan', this.kits.sedan, 'traffic-sedans');
    createMesh('van', this.kits.van, 'traffic-vans');
    createMesh('ebike', this.kits.ebikeRider, 'traffic-ebikes');

    // 黄昏车灯光斑：所有动态车辆共用 1 个追加混合 InstancedMesh（午后隐藏，0 额外绘制）
    if (this.vehicles.length > 0) {
      const glowGeometry = buildTrafficLightPoolGeometry();
      const glowMaterial = createTrafficLightPoolMaterial();
      const glowMesh = new THREE.InstancedMesh(
        glowGeometry,
        glowMaterial,
        this.vehicles.length,
      );
      glowMesh.name = 'traffic-light-pools';
      glowMesh.frustumCulled = false;
      glowMesh.castShadow = false;
      glowMesh.receiveShadow = false;
      glowMesh.renderOrder = 3;
      glowMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      glowMesh.visible = false;
      this.glowMesh = glowMesh;
      this.glowMaterial = glowMaterial;
      this.group.add(glowMesh);
      this.registerGlowMesh(glowMesh);
    } else {
      this.glowMesh = null;
      this.glowMaterial = null;
    }

    const totalTriangles =
      this.countsByKind.sedan * this.kits.triangles.sedan +
      this.countsByKind.van * this.kits.triangles.van +
      this.countsByKind.ebike * this.kits.triangles.ebikeRider;
    const drawCalls =
      (this.countsByKind.sedan > 0 ? 1 : 0) +
      (this.countsByKind.van > 0 ? 1 : 0) +
      (this.countsByKind.ebike > 0 ? 1 : 0);

    this.stats = {
      vehicles: this.vehicles.length,
      sedans: this.countsByKind.sedan,
      vans: this.countsByKind.van,
      ebikes: this.countsByKind.ebike,
      triangles: totalTriangles,
      drawCalls,
    };

    // 写入初始矩阵
    this.update(0);
  }

  /** 暂停/恢复动态车流（暂停时不再更新矩阵） */
  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  /** 把观测到的黄昏斜坡同步到贴地光斑的显隐/透明度（午后完全隐藏，零额外绘制） */
  private syncGlow(): void {
    const mesh = this.glowMesh;
    const mat = this.glowMaterial;
    if (!mesh || !mat) return;
    const ramp = observedLampRamp;
    mesh.visible = ramp > 0.02;
    mat.uniforms.uOpacity.value = ramp * ramp;
  }

  /** 注册/注销贴地光斑网格（车辆材质绘制前会自动切换其显隐） */
  private registerGlowMesh(mesh: THREE.Object3D | null): void {
    if (!mesh) return;
    activeTrafficGlowMeshes.add(mesh);
    mesh.visible = glowMeshesVisible;
  }

  /**
   * 每帧调用：推进车流模拟并直接写入 InstancedMesh 矩阵。
   * dt 单位为秒（内部钳制到 [0, 0.05] 防止卡顿跳跃）。
   */
  update(dt: number): void {
    this.syncGlow();
    if (this.paused || this.vehicles.length === 0) return;
    const step = clamp(dt, 0, 0.05);
    const glowArr = this.glowMesh
      ? (this.glowMesh.instanceMatrix.array as Float32Array)
      : null;

    for (let bi = 0; bi < this.buckets.length; bi++) {
      const bucket = this.buckets[bi];
      const list = bucket.list;
      const n = list.length;
      if (n === 0) continue;
      const road = this.roads[bucket.road];
      const L = road.length;
      const dir = bucket.dir;
      const intersections = road.intersections;

      for (let i = 0; i < n; i++) {
        const v = list[i];
        const ahead = list[(i + 1) % n];

        let gap = ahead.t - v.t;
        if (gap <= 0) gap += L;
        if (n === 1) gap = L;
        gap -= (v.length + ahead.length) * 0.5;

        let desired = v.baseSpeed;

        // 路口平滑减速
        if (intersections.length > 0) {
          for (let k = 0; k < intersections.length; k++) {
            const inter = intersections[k];
            const tInt = dir > 0 ? inter.s : L - inter.s;
            let d = tInt - v.t;
            if (d < 0) d += L;
            const ramp = 14;
            if (d < inter.radius + ramp) {
              const f =
                d <= inter.radius
                  ? inter.factor
                  : inter.factor +
                    (1 - inter.factor) * ((d - inter.radius) / ramp);
              const capped = v.baseSpeed * clamp(f, 0.1, 1);
              if (capped < desired) desired = capped;
            }
          }
        }

        // 安全跟车：2.2 m 硬间距 + 1.15 s 时距
        if (gap < 2.2 + v.speed * 1.15) {
          const f = clamp((gap - 1.6) / 4.5, 0, 1);
          const capped = ahead.speed * f;
          if (capped < desired) desired = capped;
        }

        const accel = v.kind === 'ebike' ? 2.2 : 1.7;
        const brake = 5.5;
        const dv = desired - v.speed;
        v.speed += clamp(dv, -brake * step, accel * step);
        if (v.speed < 0) v.speed = 0;

        v.t += v.speed * step;
        if (v.t >= L) v.t -= L * Math.floor(v.t / L);

        // 写入实例矩阵：采样中心线 → 靠右偏移 → 偏航角 → 高程
        const s = dir > 0 ? v.t : L - v.t;
        sampleRoad(road, s, _sample);
        const tx = _sample.tx * dir;
        const tz = _sample.tz * dir;
        // 右手系下 forward × up = (-tz, 0, tx) 即行进方向右侧
        const rx = -tz;
        const rz = tx;
        const wx = _sample.x + rx * v.lateral;
        const wz = _sample.z + rz * v.lateral;
        const yaw = Math.atan2(tx, tz);
        let wy = 0;
        if (this.sampleY) {
          const sampled = this.sampleY(wx, wz);
          if (Number.isFinite(sampled)) wy = sampled;
        }
        const mesh = this.meshes[v.kind];
        if (mesh) {
          writeYawMatrix(
            mesh.instanceMatrix.array as Float32Array,
            v.renderIndex,
            wx,
            wy,
            wz,
            yaw,
          );
        }
        if (glowArr) {
          const gs = v.kind === 'ebike' ? 0.42 : v.kind === 'van' ? 1.05 : 1.0;
          writeYawScaledMatrix(
            glowArr,
            v.glowIndex,
            wx,
            wy + TRAFFIC_POOL_LIFT_M,
            wz,
            yaw,
            gs,
          );
        }
      }
    }

    const sedanMesh = this.meshes.sedan;
    if (sedanMesh) sedanMesh.instanceMatrix.needsUpdate = true;
    const vanMesh = this.meshes.van;
    if (vanMesh) vanMesh.instanceMatrix.needsUpdate = true;
    const ebikeMesh = this.meshes.ebike;
    if (ebikeMesh) ebikeMesh.instanceMatrix.needsUpdate = true;
    if (this.glowMesh && glowArr) this.glowMesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    for (const kind of ['sedan', 'van', 'ebike'] as const) {
      const mesh = this.meshes[kind];
      if (mesh) {
        mesh.dispose();
        this.group.remove(mesh);
      }
    }
    if (this.glowMesh) {
      activeTrafficGlowMeshes.delete(this.glowMesh);
      this.glowMesh.geometry.dispose();
      this.glowMesh.dispose();
      this.group.remove(this.glowMesh);
    }
    if (this.glowMaterial) this.glowMaterial.dispose();
    if (this.ownsKits) this.kits.dispose();
    this.group.removeFromParent();
  }
}
