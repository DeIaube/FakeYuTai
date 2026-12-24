/**
 * 鱼台县城街道资产总装配器 —— 把 City IR 的 `prop_batches` + `roads` / `intersections` /
 * `water` 组装成一个高合批、低 Draw Call 的 `PropAssemblyResult`。
 *
 * 设计要点：
 *  - 优先消费 `ir.prop_batches`（按 `prop_type` + `archetype` 灵活映射到 trees / vehicles /
 *    streetFurniture 各工厂），并将同一原型的全部实例跨 cell 合并为 1 个（或 1 对 LOD）
 *    `InstancedMesh`；绝不为每个 grid cell 单独建 mesh。
 *  - 仅当某个 `PropType` 在 `prop_batches` 中完全缺失时，才根据 `roads` / `intersections` /
 *    `water` / `buildings` 确定性推导补全（行道树、垂柳、路灯、信号灯、路名牌、护栏/石望柱、
 *    公交亭、商铺门前停放电瓶车/三蹦子），严格避让车行道，避免重复生成。
 *  - 动态车流：始终基于 `ir.roads` 选主干道构建 `TrafficController`（电瓶车/轿车/面包车），
 *    另用同一车辆 kit 驱动一层"行驶中的三蹦子"实例，合计 60–90 辆，靠右行驶、按车道偏移、
 *    初始位置避让路口。
 *  - 全部材质在装配末尾统一应用 `options.patchFog`（缺省为共享方向性高度雾），使雾气与
 *    场景其它模块一致。
 *
 * 坐标约定：+X = 东，+Y = 上，-Z = 北；`rot_y_rad` 以"本地 +Z 指向行进/朝向方向"为约定
 * （与车辆/公交亭/信号灯朝向一致）。对于本地沿 +X 延伸的护栏/石望柱模块，装配时自动
 * 换算为 `yaw = rot_y_rad - π/2`。
 */

import * as THREE from 'three';
import type {
  BlockRecord,
  BuildingRecord,
  CityIR,
  IntersectionRecord,
  LandmarkRecord,
  PropBatchSOA,
  PropType,
  RoadRecord,
  ShopUnit,
  StreetFrontEdge,
  WaterRecord,
} from '../ir/schema';
import { applyDirectionalHeightFog, getDefaultFogUniforms } from '../materials';
import {
  HEDGE_MODULE_LENGTH,
  createPlaneTreeInstances,
  createPlaneTreeKit,
  createPoplarInstances,
  createPoplarKit,
  createRoadsideHedgeKit,
  createRoadsideHedges,
  createWillowInstances,
  createWillowKit,
  setTreeBreezeTime,
  type PlaneTreeInstances,
  type PoplarInstances,
  type TreePlacement,
  type WillowInstances,
} from './trees';
import {
  BUS_PAINTS,
  CAR_PAINTS,
  EBIKE_PAINTS,
  LAOTOULE_PAINTS,
  SHARED_EBIKE_PAINTS,
  TRICYCLE_CARGO_VARIANT_COUNT,
  TRICYCLE_PAINTS,
  TrafficController,
  buildCanopyEbikeRiderGeometry,
  buildTricycleCargoGeometry,
  createCanopyEbikeInstances,
  createEbikeInstances,
  createLaotouleInstances,
  createSedanInstances,
  createSharedEbikeInstances,
  createTricycleInstances,
  createVanInstances,
  createVehicleKits,
  createYutaiBusInstances,
  type RoadCenterline,
  type TrafficRoadPoint,
  type VehicleKits,
  type VehiclePlacement,
} from './vehicles';
import {
  GUARDRAIL_MODULE_LENGTH,
  JING_GUARDRAIL_MODULE_LENGTH,
  STONE_BALUSTRADE_MODULE_LENGTH,
  boardEW,
  boardNS,
  buildBusShelterKit,
  buildCourierLockerKit,
  buildDistributionBoxKit,
  buildDoubleArmLampKit,
  buildGreenDumpsterKit,
  buildGuardrailKit,
  buildJingGuardrailKit,
  buildSingleArmLampKit,
  buildStoneBalustradeKit,
  buildStoneBollardKit,
  buildTrashBinKit,
  buildTreePitKit,
  buildVendorStallKit,
  createCourierLockers,
  createFurnitureInstances,
  createGreenDumpsters,
  createJingGuardrailInstances,
  createOverheadDirectionSigns,
  createOverheadUtilityLines,
  createRoadNameSigns,
  createStoneBollards,
  createTrafficLightSystem,
  createVendorStalls,
  getFurnitureMaterial,
  type DirectionArrowKind,
  type FurnitureKit,
  type FurniturePlacement,
  type OverheadDirectionSignBoard,
  type OverheadDirectionSignPlacement,
  type OverheadDirectionSignSystem,
  type OverheadUtilityLineSystem,
  type RoadNameSignPlacement,
  type RoadNameSignSystem,
  type SignalState,
  type TrafficLightHeadPlacement,
  type TrafficLightSystem,
} from './streetFurniture';
import { createPedestrianSystem, type PedestrianSystemResult } from './pedestrians';

// ===========================================================================
// 公共类型
// ===========================================================================

/** 可选的材质雾化补丁回调（如 `(mat) => applyDirectionalHeightFog(mat, fogUniforms)`）。 */
export type PropFogPatch = (material: THREE.Material) => void;

export interface TrafficAssemblyOptions {
  /** 默认 true；设为 false 则不构建动态车流。 */
  enabled?: boolean;
  /** 目标总车辆数（默认 76，按主干道总长自动缩放）。 */
  total?: number;
  /** 覆盖各车型数量（未指定项按 55% 电瓶车 / 15% 三蹦子 / 22% 轿车 / 8% 面包车分配）。 */
  ebikes?: number;
  tricycles?: number;
  sedans?: number;
  vans?: number;
  /** 确定性随机种子。 */
  seed?: number;
}

export interface PropAssemblerOptions {
  /** 可选材质雾化回调；缺省使用共享方向性高度雾。会对所有创建的材质调用一次。 */
  patchFog?: PropFogPatch;
  /** 是否投射阴影（默认 true；细小地面物件始终关闭投影）。 */
  castShadow?: boolean;
  /** 是否接收阴影（默认 true）。 */
  receiveShadow?: boolean;
  /** 法桐 LOD0/LOD1 切换距离（米），默认 90。 */
  treeLodDistance?: number;
  /** 是否启用 IR 推导补全（默认 true）。 */
  enableFallback?: boolean;
  /** 覆盖核心区范围（用于限制推导补全的落点）；缺省读取 `header.core_bounds_local`。 */
  bounds?: { minX: number; maxX: number; minZ: number; maxZ: number } | null;
  /** 动态车流参数。 */
  traffic?: TrafficAssemblyOptions;
  /**
   * 可选路面 / 桥面高程采样回调 (x, z) → 世界 Y（米）。
   * 缺省时由 IR 的 `road.bridge` 与 `road.centerline_y` 自动推导（含 +1.50 m 西支河桥拱），
   * 并同步应用到动态车流、行驶三蹦子与行人系统。
   */
  sampleY?: (x: number, z: number) => number;
}

export interface PropAssemblyStats {
  /** 估算主 pass Draw Call 数（每个 InstancedMesh / 交通灯系统 / 路名牌系统计数）。 */
  drawCallsEstimate: number;
  /** 按 PropType（含 moving_* 行驶车辆）统计的实例数。 */
  instancesByType: Record<string, number>;
  totalInstances: number;
}

export interface PropAssemblyResult {
  group: THREE.Group;
  traffic: TrafficController | null;
  /**
   * 轻量碰撞线段 `[ax, az, bx, bz]`（世界 XZ 平面，与 `ColliderSegment` 约定一致）：
   * 仅包含公交候车亭、主要花坛/树池、沿河石望柱护栏，不包含路灯/行道树等细小杆件。
   */
  colliders: Array<[number, number, number, number]>;
  update(dt: number, elapsedSec: number, cameraPos?: THREE.Vector3): void;
  stats: PropAssemblyStats;
  dispose(): void;
}

// ===========================================================================
// 常量
// ===========================================================================

const TREE_SPACING_M = 13.0;
const WILLOW_SPACING_M = 14.0;
const LAMP_ARTERIAL_SPACING_M = 28.0;
const LAMP_SECONDARY_SPACING_M = 32.0;
const GUARDRAIL_SPACING_M = 2.0;
const BALUSTRADE_SPACING_M = 2.0;
const INTERSECTION_TREE_CLEAR_M = 14.0;
const INTERSECTION_LAMP_CLEAR_M = 12.0;
const INTERSECTION_RAIL_CLEAR_M = 13.0;
const DEFAULT_TREE_LOD_DISTANCE = 90;

/** 街道家具/杆件/停放车辆距离车行道边缘的最小净距（米）。 */
const VEHICLE_ROAD_CLEAR_M = 0.45;
const VEHICLE_INTERSECTION_CLEAR_M = 0.65;
const POLE_ROAD_CLEAR_M = 0.65;
const POLE_INTERSECTION_CLEAR_M = 1.4;
/** 双挑臂路灯迁移至人行道后，灯杆中心距路缘石的最小/最大退让距离。 */
const LAMP_CURB_MIN_SETBACK_M = 1.3;
const LAMP_CURB_MAX_SETBACK_M = 2.0;
/** 路灯硬兜底退让：所有灯杆中心必须至少退到 |lateral| ≥ halfWidth + 0.95 m。 */
const LAMP_CURB_MIN_OFFSET_M = 0.95;
const PARK_GROUND_Y = 0.15;
/** 老城街巷（谷亭老城街巷 / Shot 13 机位）生活化布点预算与色板。 */
const ALLEY_LIFE_FOCUS_X = 380;
const ALLEY_LIFE_FOCUS_Z = 238.5;
const ALLEY_LIFE_MAX_BIKES = 120;
const ALLEY_LIFE_MAX_TRICYCLES = 18;
const ALLEY_LIFE_MAX_VIGNETTES = 48;
const ALLEY_LIFE_BIKE_PAINTS: readonly number[] = [
  0x2f4f6b, 0x3d5a52, 0x5c3f33, 0x4a4f58, 0x2c4a72, 0x5b6d7a, 0x74624a,
];
/**
 * 谷亭老城街巷微场景（yutaiMicroScenes.ts Scene 5，rd_0048 两侧 lateral ±5.75 m）占位：
 * [x, z, radius]。老城生活化布点与电线杆避开这些手工铺面/推车/门廊，使程序化 prop
 * 与手工街景互补而不互相穿插；同时给 Shot 13 右前景（茶铺 x≈406 南侧）留出干净前场。
 */
const ALLEY_MICROSCENE_KEEPOUTS: ReadonlyArray<readonly [number, number, number]> = [
  [396.5, 231.29, 3.5], // 古亭杂货 · 北侧（x=397）
  [406.5, 241.97, 3.5], // 老城茶铺 · 南侧（x=406，Shot 13 右前景）
  [431.5, 228.26, 3.5], // 现蒸小笼包早点推车 · 北侧（x=432）
  [461.5, 225.67, 3.5], // 老城三轮车角 · 北侧（x=462）
  [469.5, 236.52, 3.5], // 古亭杂货 · 南侧铺面（x=469）
  [497.5, 234.1, 3.5], // 老城民居门廊 · 南侧（x=497）
];

function isAlleyMicroSceneKeepout(x: number, z: number): boolean {
  for (let i = 0; i < ALLEY_MICROSCENE_KEEPOUTS.length; i++) {
    const k = ALLEY_MICROSCENE_KEEPOUTS[i]!;
    const dx = x - k[0];
    const dz = z - k[1];
    if (dx * dx + dz * dz < k[2] * k[2]) return true;
  }
  return false;
}

/** Shot 13（rd_0048 谷亭老城街巷）机位：用于电杆沿缘石错位与右前景生活化补位。 */
const SHOT13_CAMERA_X = 380;
const SHOT13_CAMERA_Z = 238.5;

/**
 * 出生点净空硬护栏（QA-10）：6 个快速传送出生点（+ 默认湖陵二路出生点）世界 XZ，
 * 与 main.ts `LANDMARK_SPAWN_TARGETS` / `computeDefaultSpawn` / 鱼新一路回头点一致。
 * 任何 propAssembler 发射的程序化道具（灯杆/信号灯/护栏/行道树/停放车辆/生活小件/
 * 电线杆/长椅/石球等）若落入出生点 10.5 m 净空圆内一律剔除，避免自行车出生在道具里。
 * Wave 12：硬净空由 10 m 提升到 10.5 m；护栏模块另按「点到模块线段」距离复核（见
 * pruneGuardrailSpawnSegments），防止 2 m 模组端部探入净空圆。
 */
const PROP_SPAWN_CLEARANCE_M = 10.5;
const PROP_SPAWN_CLEARANCE_POINTS: ReadonlyArray<readonly [number, number, string]> = [
  [-23.93, -94.65, 'default-huling2'], // 默认出生点（湖陵二路南向非机动车道）
  [-5.95, 3.18, 'xiaoxian-square'], // 孝贤广场
  [5.63, 152.86, 'xizhi-bridge'], // 西支河主桥
  [482.78, 812.5, 'renmin-plaza'], // 人民商场前广场
  [57.83, -851.95, 'county-government'], // 县人民政府
  [33.09, -1097.0, 'civic-center'], // 市民中心前广场
  [408.18, 628.26, 'yuxin-sinopec'], // 鱼新一路 中石化/小学回头点
];

function inPropSpawnClearance(x: number, z: number): boolean {
  const r2 = PROP_SPAWN_CLEARANCE_M * PROP_SPAWN_CLEARANCE_M;
  for (let i = 0; i < PROP_SPAWN_CLEARANCE_POINTS.length; i++) {
    const p = PROP_SPAWN_CLEARANCE_POINTS[i]!;
    const dx = x - p[0];
    const dz = z - p[1];
    if (dx * dx + dz * dz < r2) return true;
  }
  return false;
}

/** 原地剔除落入出生点净空区内的 `{x,z}` 列表元素。 */
function pruneSpawnClearance<T extends { x: number; z: number }>(list: T[]): T[] {
  let write = 0;
  for (let i = 0; i < list.length; i++) {
    const item = list[i]!;
    if (inPropSpawnClearance(item.x, item.z)) continue;
    list[write++] = item;
  }
  list.length = write;
  return list;
}

// ===========================================================================
// 树冠俯视破重复（Shot 22 航拍）：全随机偏航 + 各向异性 XZ 缩放
// ===========================================================================

/** 各向异性 XZ 缩放系数区间（相对每棵树的原始统一缩放），打破俯视"莲座"重复轮廓。 */
const TREE_ANISO_MIN = 0.82;
const TREE_ANISO_MAX = 1.24;
/**
 * Shot 22 西支河岸阔叶行道树带（屏幕 px x≈780–1280, y≈500–590 的地面投影范围）：
 * 在 Wave 6 全随机偏航 + XZ 各向异性的基础上，再叠加更宽的 XZ 冠幅比与 Y 向树高
 * 缩放（0.80–1.24），使这一排临河行道树呈现高矮胖瘦各异的有机轮廓，而不是同款尖冠克隆。
 */
const SHOT22_RIVER_ROW_X_MIN = 18;
const SHOT22_RIVER_ROW_X_MAX = 166;
const SHOT22_RIVER_ROW_Z_MIN = 133;
const SHOT22_RIVER_ROW_Z_MAX = 182;
const RIVER_ROW_XZ_MIN = 0.74;
const RIVER_ROW_XZ_MAX = 1.34;
const RIVER_ROW_Y_MIN = 0.8;
const RIVER_ROW_Y_MAX = 1.24;

function isShot22RiverBankRow(x: number, z: number): boolean {
  return (
    x >= SHOT22_RIVER_ROW_X_MIN &&
    x <= SHOT22_RIVER_ROW_X_MAX &&
    z >= SHOT22_RIVER_ROW_Z_MIN &&
    z <= SHOT22_RIVER_ROW_Z_MAX
  );
}

function treeAnisoKey(x: number, y: number, z: number): string {
  return `${Math.round(x * 100)}|${Math.round(y * 100)}|${Math.round(z * 100)}`;
}

/**
 * 为一批树实例写入确定性全随机偏航 `[0, 2π)`，并返回按实例位置索引的
 * 各向异性系数 `[sx, sz, sy]`：普通树 sx/sz ∈ [0.82, 1.24]、sy = 1（保持 Wave 6 结果
 * 逐位不变）；Shot 22 西支河岸树带额外取更宽 XZ 与 Y 向树高扰动（sy ∈ [0.80, 1.24]）。
 * 不改变落点 → 不引入任何车行道/建筑重叠，也不增加 Draw Call；仅通过实例矩阵列向量
 * 缩放（绕树根基准缩放，树根仍贴地）实现，无需改动 trees.ts 导出接口。
 */
function randomizeTreePlacements(
  placements: TreePlacement[],
): Map<string, readonly [number, number, number]> {
  const aniso = new Map<string, readonly [number, number, number]>();
  for (let i = 0; i < placements.length; i++) {
    const pl = placements[i]!;
    const tag = `${i}:${Math.round(pl.x * 10)}:${Math.round(pl.z * 10)}`;
    const hYaw = hashString32(`tree-yaw:${tag}`) / 4294967296;
    const hA = hashString32(`tree-aniso-x:${tag}`);
    const hB = hashString32(`tree-aniso-z:${tag}`);
    const ux = (hA & 0xffffff) / 0xffffff;
    const uz = (hB & 0xffffff) / 0xffffff;
    pl.rotation = hYaw * Math.PI * 2;
    let sx = TREE_ANISO_MIN + ux * (TREE_ANISO_MAX - TREE_ANISO_MIN);
    let sz = TREE_ANISO_MIN + uz * (TREE_ANISO_MAX - TREE_ANISO_MIN);
    let sy = 1;
    if (isShot22RiverBankRow(pl.x, pl.z)) {
      const hRowX = hashString32(`tree-row-x:${tag}`);
      const hRowZ = hashString32(`tree-row-z:${tag}`);
      const hRowY = hashString32(`tree-row-y:${tag}`);
      const uRowX = (hRowX & 0xffffff) / 0xffffff;
      const uRowZ = (hRowZ & 0xffffff) / 0xffffff;
      const uRowY = (hRowY & 0xffffff) / 0xffffff;
      sx = RIVER_ROW_XZ_MIN + uRowX * (RIVER_ROW_XZ_MAX - RIVER_ROW_XZ_MIN);
      sz = RIVER_ROW_XZ_MIN + uRowZ * (RIVER_ROW_XZ_MAX - RIVER_ROW_XZ_MIN);
      sy = RIVER_ROW_Y_MIN + uRowY * (RIVER_ROW_Y_MAX - RIVER_ROW_Y_MIN);
    }
    aniso.set(treeAnisoKey(pl.x, pl.y ?? 0, pl.z), [sx, sz, sy]);
  }
  return aniso;
}

/** 对实例矩阵的树本地 X/Y/Z 基向量列按各向异性系数缩放（保留平移与旋转，树根仍贴地）。 */
function scaleInstancedTreeAnisotropy(
  mesh: THREE.InstancedMesh | null | undefined,
  aniso: Map<string, readonly [number, number, number]>,
): void {
  if (!mesh || mesh.count <= 0) return;
  const arr = mesh.instanceMatrix.array as Float32Array;
  const n = Math.min(mesh.count, Math.floor(arr.length / 16));
  for (let i = 0; i < n; i++) {
    const o = i * 16;
    const key = treeAnisoKey(arr[o + 12]!, arr[o + 13]!, arr[o + 14]!);
    const triple = aniso.get(key);
    if (!triple) continue;
    const sx = triple[0];
    const sz = triple[1];
    const sy = triple[2];
    // 列主序：元素 0..2 / 4..6 / 8..10 依次为本地 X / Y / Z 轴基向量。
    arr[o] *= sx;
    arr[o + 1] *= sx;
    arr[o + 2] *= sx;
    if (sy !== 1) {
      arr[o + 4] *= sy;
      arr[o + 5] *= sy;
      arr[o + 6] *= sy;
    }
    arr[o + 8] *= sz;
    arr[o + 9] *= sz;
    arr[o + 10] *= sz;
  }
  mesh.instanceMatrix.needsUpdate = true;
}

/** 静态树实例（垂柳 / 白杨：矩阵只写一次）直接原地施加各向异性。 */
function applyStaticTreeAnisotropy(
  meshes: ReadonlyArray<THREE.InstancedMesh | null | undefined>,
  aniso: Map<string, readonly [number, number, number]>,
): void {
  for (const mesh of meshes) scaleInstancedTreeAnisotropy(mesh, aniso);
}

/**
 * 法桐 LOD 实例（更新时可能按相机距离重写分桶矩阵）：先施加一次各向异性，
 * 并包裹 `update()` —— 仅当分桶归属发生变化（原 update 会重写全部矩阵）时，
 * 在原始 update 之后重新施加各向异性，避免重复缩放或每帧额外开销。
 * Wave 11：`extraLod0Meshes` 平铺了全部 Variant B / C / D 的 LOD0 叶簇 + 树皮网格
 * （A/B/C/D 四套模板），存在时一并施加完全一致的 XZ 各向异性缩放；旧接口
 * `lod0B` / `barkLod0B` 仅作 `extraLod0Meshes` 缺省时的兜底，避免重复缩放 B。
 */
function attachPlaneTreeAnisotropy(
  inst: PlaneTreeInstances,
  placements: readonly TreePlacement[],
  aniso: Map<string, readonly [number, number, number]>,
): void {
  const applyAll = (): void => {
    scaleInstancedTreeAnisotropy(inst.lod0, aniso);
    scaleInstancedTreeAnisotropy(inst.lod1, aniso);
    scaleInstancedTreeAnisotropy(inst.barkLod0, aniso);
    scaleInstancedTreeAnisotropy(inst.barkLod1, aniso);
    const extras = inst.extraLod0Meshes;
    if (extras && extras.length > 0) {
      for (let i = 0; i < extras.length; i++) {
        scaleInstancedTreeAnisotropy(extras[i], aniso);
      }
    } else {
      scaleInstancedTreeAnisotropy(inst.lod0B, aniso);
      scaleInstancedTreeAnisotropy(inst.barkLod0B, aniso);
    }
  };
  applyAll();
  const count = placements.length;
  if (count === 0) return;
  const flagsState = new Uint8Array(count); // 初始全部为 LOD0（与 createPlaneTreeInstances 一致）
  const originalUpdate = inst.update.bind(inst);
  inst.update = (
    cameraPosition: THREE.Vector3,
    time: number,
    lodDistanceOverride?: number,
  ): void => {
    const dist = lodDistanceOverride ?? inst.stats.lodDistance;
    const d2 = dist * dist;
    const cx = cameraPosition.x;
    const cz = cameraPosition.z;
    let changed = false;
    for (let i = 0; i < count; i++) {
      const pl = placements[i]!;
      const dx = pl.x - cx;
      const dz = pl.z - cz;
      const want = dx * dx + dz * dz > d2 ? 1 : 0;
      if (want !== flagsState[i]) {
        changed = true;
        break;
      }
    }
    originalUpdate(cameraPosition, time, lodDistanceOverride);
    if (!changed) return;
    for (let i = 0; i < count; i++) {
      const pl = placements[i]!;
      const dx = pl.x - cx;
      const dz = pl.z - cz;
      flagsState[i] = dx * dx + dz * dz > d2 ? 1 : 0;
    }
    applyAll();
  };
}

/**
 * 广场访客步行环线（世界坐标，绕行方向闭合；首尾同点）。
 * 全部落在平坦铺装上且避开雕像/柱廊/花坛/灯杆/石凳/台阶/防撞球：
 *  - 市民中心前广场（anchor 30.49, -1155.04，yaw 0，铺装顶 y=0.12）：
 *    台阶 z∈[26,30.8]、花坛 x∈[±30,±44] z∈[34.2,40.8]、雕塑碰撞 x∈[-7.2,7.2] z∈[32.2,46.6]、
 *    灯杆 (±15,34)/(±47,44)、庭院灯 x=±6.9、防撞球 (±27.6/±33,33.4)、台基侧墙 x=±24 z≤32.2。
 *    东翼环线 x∈[9.2,26.6] z∈[35.8,43.4]，西翼镜像环线；距所有障碍 ≥2.0 m。
 *  - 孝贤广场南前庭（content 映射 x=60-lz, z=lx，平台顶 y=0.36，平顶 x∈[11,109] z∈[-54,54]）：
 *    Wave-5 Slot 7 新增 6.0 m「孝」主徽章：世界中心 (32.2, 18.7)，石环外半径 3.00 m / 接缝 3.15 m；
 *    前庭花坛① (40.4,±36.8) 碰撞 x[35.9,44.9] z[30.9,42.7]、石凳② (42.2,±42.2)、
 *    方形花坛③ (38.4,±11.6) 碰撞 x[33.4,43.4] z[6.6,16.6]、雕花石凳④ (31.0,±13.8) x[28.05,33.95] z[12.65,14.95]；
 *    原大花坛 (38,27) x[34.6,41.4] z[22.1,31.9]、玉兰灯 (20,24)/(22,11.5)/(45,17)/(60,30)、
 *    石凳 (30,±7.2)/(46,±7.2)、柱廊 z≈39.4 x∈[46,78]、树池 (18,38)/(51,42)、
 *    油松 (28,42)、灌木球 (22,40)、外缘绿篱 x≈12.4 / z≈±46.6。
 *    西南环线 x∈[15.8,28.6] z∈[16.4,34.2]：整条折线与「孝」徽章中心最小距离 5.86 m（≥4.0 m，
 *    含行人横向微偏移 0.32 m 仍 ≥5.5 m），绝不踏上/遮挡徽章；同时与花坛③/石凳④/灯杆 (20,24) 净距 ≥3.8 m。
 *    东南环线 x∈[44.6,57.0] z∈[20.4,34.2]：绕行花坛①东侧（净距 ≥2.28 m）与柱廊（≥3.0 m）、
 *    徽章中心距离 ≥12.5 m；与灯杆 (45,17)/(60,30) 净距 ≥3.5 m。
 */
const CIVIC_CENTER_EAST_LOOP: readonly P2[] = [
  [39.89, -1118.64],
  [51.49, -1119.04],
  [57.09, -1117.24],
  [56.69, -1112.74],
  [44.99, -1112.24],
  [39.69, -1114.24],
  [39.89, -1118.64],
];
const CIVIC_CENTER_WEST_LOOP: readonly P2[] = [
  [21.09, -1118.64],
  [9.49, -1119.04],
  [3.89, -1117.24],
  [4.29, -1112.74],
  [15.99, -1112.24],
  [21.29, -1114.24],
  [21.09, -1118.64],
];
const XIAOXIAN_SOUTH_WEST_LOOP: readonly P2[] = [
  [16.0, 17.2],
  [24.5, 16.4],
  [27.0, 21.4],
  [28.6, 29.6],
  [25.0, 34.0],
  [17.0, 34.2],
  [15.8, 28.0],
  [15.8, 21.6],
  [16.0, 17.2],
];
const XIAOXIAN_SOUTH_EAST_LOOP: readonly P2[] = [
  [44.6, 20.8],
  [56.5, 20.4],
  [57.0, 26.5],
  [56.0, 32.4],
  [49.0, 34.2],
  [46.8, 29.6],
  [44.6, 20.8],
];
/**
 * Wave-6 人民商场前广场（Shot 10）漫步环线：位于 Slot 9 验证的 R1 中轴步道铺装内
 * （x 476.98–485.68, z 785.07–802.07，表面 y = 0.14）的平滑矩形环线（90° 转角，
 * offsetPlazaChain(-1.5) + pedestrians offsetPolyline(+1.5) 往返误差 0）。
 * 矩形 x∈[477.0,485.3], z∈[785.8,801.2]（含行人 0.32 m 横向微偏移仍在 R1 走廊/无碰撞区）；
 * 距 P1–P6 最小 3.02 m、BW1–BE2 最小 2.89 m、BP1–BP4 最小 1.82 m（零穿插）；
 * 整条环线投影在 Shot 10 左下前景 px x≈19–304, y≈423–558（x 0–460 / y 420–720 内）；
 * 距 renmin 出生点 (482.78, 812.5) 最小 11.3 m（≥10 m）；周长 47.4 m。
 */
const RENMIN_SHOPPER_LOOP: readonly P2[] = [
  [477.0, 785.8],
  [485.3, 785.8],
  [485.3, 801.2],
  [477.0, 801.2],
  [477.0, 785.8],
];
/** Shot 04：湖陵二路商业街人行道合成路段（世界 z 485–540，镜头正前方约 10–65 m，全部在水平视锥内），复制 3 份。 */
const SHOT04_CAMERA_X = 27.17;
const SHOT04_CAMERA_Z = 475;

/**
 * Shot 04 湖陵二路商业街前场护栏行人入口缺口（Wave 8）：
 * 在连续京式护栏上按商铺入口节奏抽掉整 2 m 模组（缺口两端仍由相邻模组立柱收边，
 * 开口净宽 2 m），让商业前场与缘石之间出现清晰的步行入口；缺口避开车行道与
 * 路口/人行横道断口，不影响交安。条目为 [side (+1 西侧裙房 / -1 东侧街铺), zMin, zMax]。
 */
const SHOT04_GUARDRAIL_GAP_Z: ReadonlyArray<readonly [number, number, number]> = [
  [1, 482.0, 483.0], // 西侧裙房首个商铺入口（缺口 z≈481.5–483.5，画面 px≈1070–1280；同时消除
  //                     前景护栏立柱对 4 号电单车 px≈1168–1271 的遮挡）
  [1, 489.98, 490.98], // 西侧裙房近档入口（缺口 z≈489.5–491.5，画面 px≈864–934）
  [1, 501.94, 502.94], // 西侧裙房中段入口（缺口 z≈501.5–503.5，画面 px≈771–792）
  [-1, 486.38, 487.38], // 东侧街铺近档入口（缺口 z≈485.9–487.9，画面 px≈281–379）
  [-1, 492.36, 493.36], // 东侧街铺中段入口（缺口 z≈491.9–493.9，画面 px≈411–456）
];

function isShot04GuardrailEntranceGap(road: RoadInfo, lateral: number, z: number): boolean {
  if (!road.name.includes('湖陵二路')) return false;
  if (z < 478 || z > 512) return false;
  const side = lateral >= 0 ? 1 : -1;
  for (let i = 0; i < SHOT04_GUARDRAIL_GAP_Z.length; i++) {
    const g = SHOT04_GUARDRAIL_GAP_Z[i]!;
    if (g[0] === side && z >= g[1] && z <= g[2]) return true;
  }
  return false;
}
const SHOT04_HULING_Z_MIN = 485;
const SHOT04_HULING_Z_MAX = 540;
const SHOT04_ROAD_COPIES = 3;
const SHOT10_RENMIN_LOOP_COPIES = 3;
/**
 * 广场访客行人系统（单一 createPedestrianSystem 实例，+1 Draw Call）：
 * count=44 → 市民中心两翼环线 10–11（5–6+5）、孝贤广场南前庭 12（6+6）、
 * Shot 04 湖陵二路商业人行道 6（两侧各 3）、Shot 10 人民商场前广场顾客 3，
 * 其余 12–13 分布在系统固有的广场/商场环线。
 */
const PLAZA_VISITOR_COUNT = 44;
const PLAZA_VISITOR_SEED = 0x7a15a;
/** 市民中心环线复制份数（沿同一环线独立漫步）；孝贤南前庭环线复制份数。 */
const PLAZA_VISITOR_CIVIC_LOOP_COPIES = 160;
const PLAZA_VISITOR_XIAOXIAN_LOOP_COPIES = 6;
/** 公园 / 河岸绿化补植预算（全部并入既有 InstancedMesh 批次，不增加 Draw Call）。 */
const MAX_PARK_TREES = 260;
const MAX_PARK_HEDGE_MODULES = 120;
const MAX_PARK_BENCHES = 36;
const MAX_RIVERBANK_WILLOWS = 150;
const MAX_RIVERBANK_PLATANUS = 60;
const MAX_RIVERBANK_HEDGE_MODULES = 90;
const MAX_RIVERBANK_BENCHES = 18;

const DEFAULT_TRAFFIC_TOTAL = 76;
const DEFAULT_TRAFFIC_SEED = 20241223;
const DEFAULT_LINE_WATER_WIDTH_M = 46;

/** 动态车流优先道路（湖陵二路 > 湖陵一路 > 鱼新一路 > 三贤路 > 观鱼大道），其后为孝贤大道。 */
const TRAFFIC_PRIORITY_NAMES: readonly string[] = [
  '湖陵二路',
  '湖陵一路',
  '鱼新一路',
  '三贤路',
  '观鱼大道',
  '孝贤大道',
];

/** 树木实例色轻微变化（乘法叠加在顶点色上，保持自然）。 */
const TREE_TINTS: readonly number[] = [0xffffff, 0xeef5e1, 0xf6f1de, 0xe8f1dc];

const SIGNAL_GREEN_SEC = 16;
const SIGNAL_YELLOW_SEC = 3;
const SIGNAL_RED_SEC = 19;

const MAX_FALLBACK_SIGNALS = 140;
const MAX_FALLBACK_SIGNS = 80;
const MAX_FALLBACK_BUS_STOPS = 14;
const MAX_FALLBACK_GUARDRAILS = 4200;
const MAX_FALLBACK_BALUSTRADES = 3200;
const MAX_FALLBACK_BIKES = 420;
const MAX_COLLIDERS = 1600;

// ===========================================================================
// Wave 12 — 京式护栏分段 / 18~28 m 路口与过街开口 / 悬臂指路牌 / 鱼台公交 / 帘棚电瓶车与路侧停车
// ===========================================================================

/** 目标三线走廊（中央 median 京式 + 两侧 bike±/edge±）；观鱼大街西支河桥 rd_0004 不铺通用护栏。 */
const RAIL_TARGET_ROAD_IDS: readonly string[] = ['rd_0003', 'rd_0005', 'rd_0015'];
/** 老 IR railing 行所在道路：按同一缝隙算法重新按 2 m 整模数铺设（仅视觉，不加碰撞体）。 */
const RAIL_LEGACY_ROAD_IDS: readonly string[] = ['rd_0001', 'rd_0002'];
/** 碰撞体追加顺序：rd_0003 → rd_0005 → rd_0015（仅 central median 线）。 */
const RAIL_NETWORK_ROAD_IDS: readonly string[] = [...RAIL_TARGET_ROAD_IDS, ...RAIL_LEGACY_ROAD_IDS];
const RAIL_MODULE_M = 2.0;
const RAIL_MODULE_HALF_M = 1.0;
const RAIL_POINT_GAP_MIN_M = 18.0;
const RAIL_POINT_GAP_MAX_M = 28.0;
const RAIL_CROSSWALK_GAP_HALF_M = 11.0;
const RAIL_LANDMARK_SINGLE_GAP_M = 24.0;
const RAIL_LANDMARK_CLUSTER_GAP_M = 28.0;
const RAIL_JUNCTION_APPROACH_PAD_M = 6.7;
const RAIL_BRIDGE_PAD_M = 2.0;
const RAIL_MIN_ISLAND_M = 12.0;
const RAIL_SPAWN_GEN_RADIUS_M = 10.75;
const RAIL_COLLIDER_CHUNK_M = 14.0;
const RAIL_COLLIDER_INSET_M = 1.0;
const RAIL_COLLIDER_MIN_SPAN_M = 4.0;
const MAX_GUARDRAIL_COLLIDERS = 800;
/** 地标出入口 24/28 m 开口：仅与目标/老护栏路网有临街关系的条目。 */
const RAIL_LANDMARK_GAPS: ReadonlyArray<{ roadId: string; x: number; z: number; gap: number }> = [
  // 孝贤广场（rd_0003，s≈1238.1，lat≈−11.7）：28 m 广场出入口
  { roadId: 'rd_0003', x: 0, z: 0, gap: RAIL_LANDMARK_CLUSTER_GAP_M },
];
const CANOPY_EBIKE_SHARE = 0.35;
const CANOPY_EBIKE_HASH_SEED = 0x5c0a17;
const CANOPY_RIDER_SHARE = 0.35;
const MOVING_BUS_COUNT = 8;
const MOVING_BUS_SEED = 0x6275300;
const PARKED_BUS_SCALE = 1;
/** 鱼台城乡公交停靠位（Slot 18 实景核验：移动公司 / 鱼台县政府 / 佳客多 / 二实小）。 */
const BUS_PARKED_BAYS: ReadonlyArray<{ x: number; z: number; yaw: number }> = [
  { x: -42.7, z: -495.8, yaw: -3.049 }, // 移动公司 · rd_0003 s=740.6 东侧外车道（北行）
  { x: -70.1, z: -825.3, yaw: -3.075 }, // 鱼台县政府 · rd_0003 s=409.8 东侧外车道（北行）
  { x: 39.1, z: 556.3, yaw: -3.06 }, // 佳客多 · rd_0003 s=1797.8 东侧外车道（北行）
  { x: -722.1, z: -670.5, yaw: 1.62 }, // 二实小 · rd_0001 s=84.8 南侧外车道（东行）
];
/** 行驶公交走廊：道路 + 站台 s 区间 + 方向（+1 沿 s 增大）+ 起始比例（避开停靠湾与彼此）。 */
interface MovingBusCorridor {
  roadId: string;
  s0: number;
  s1: number;
  dir: 1 | -1;
  lane: number;
  startFrac: number;
  speed: number;
}
const MOVING_BUS_CORRIDORS: readonly MovingBusCorridor[] = [
  // L1a 湖陵二路中段（北环路路口南 → 移动公司站前，避开 s=740.6 停靠湾）
  { roadId: 'rd_0003', s0: 566, s1: 718, dir: 1, lane: 5.25, startFrac: 0.32, speed: 7.2 },
  // L1b 湖陵二路中段（移动公司站南 → 双拥路路口前）
  { roadId: 'rd_0003', s0: 770, s1: 1020, dir: 1, lane: 5.25, startFrac: 0.42, speed: 7.4 },
  { roadId: 'rd_0003', s0: 770, s1: 1020, dir: -1, lane: 5.25, startFrac: 0.68, speed: 7.0 },
  // L2 湖陵二路北段（市民中心/县政府 → 北环路前，避开 s=409.8 停靠湾）
  { roadId: 'rd_0003', s0: 20, s1: 384, dir: 1, lane: 5.25, startFrac: 0.36, speed: 7.6 },
  { roadId: 'rd_0003', s0: 20, s1: 384, dir: -1, lane: 5.25, startFrac: 0.62, speed: 7.2 },
  // L4 北环路西段（二实小站北侧对向车道，避开 s=84.8 东行停靠湾）
  { roadId: 'rd_0001', s0: 6, s1: 196, dir: -1, lane: 5.25, startFrac: 0.5, speed: 7.0 },
  // L5 观鱼大道东段（文昌路口西 → 西支河桥前）
  { roadId: 'rd_0005', s0: 266, s1: 575, dir: 1, lane: 5.25, startFrac: 0.38, speed: 7.4 },
  // L6 建设路西段（rd_0028）· 7 m 支路外车道 ±1.75
  { roadId: 'rd_0028', s0: 170, s1: 710, dir: 1, lane: 1.75, startFrac: 0.46, speed: 6.2 },
];
/** 行驶公交走廊期望值（`MOVING_BUS_COUNT` 个槽位依次使用前 8 条）。 */

/** 悬臂指路牌：沿目标路在主要路口前 65~110 m 布设（dir=+1 沿 s 增大行驶方向读牌）。 */
interface OverheadSignSpec {
  roadId: string;
  s: number;
  dir: 1 | -1;
  boards: readonly OverheadDirectionSignBoard[];
}
const OVERHEAD_SIGN_SPECS: readonly OverheadSignSpec[] = [
  // rd_0003 湖陵二路南行（dir=+1，立柱在东侧人行道，悬臂向西跨南行车道）
  {
    roadId: 'rd_0003',
    s: 410,
    dir: 1,
    boards: [
      { name: '建设路', arrow: 'up' },
      { name: '观鱼大道', arrow: 'both' },
    ],
  },
  {
    roadId: 'rd_0003',
    s: 972,
    dir: 1,
    boards: [
      { name: '孝贤广场', arrow: 'up' },
      { name: '双拥路', arrow: 'both' },
    ],
  },
  {
    roadId: 'rd_0003',
    s: 1578,
    dir: 1,
    boards: [
      { name: '鱼新一路', arrow: 'up' },
      { name: '古亭老街', arrow: 'both' },
    ],
  },
  {
    roadId: 'rd_0003',
    s: 1795,
    dir: 1,
    boards: [
      { name: '鱼新二路', arrow: 'up' },
      { name: '鱼新一路', arrow: 'both' },
    ],
  },
  // rd_0003 湖陵二路北行（dir=-1，立柱在西侧人行道，悬臂向东跨北行车道）
  {
    roadId: 'rd_0003',
    s: 1990,
    dir: -1,
    boards: [
      { name: '孝贤广场', arrow: 'up' },
      { name: '鱼新一路', arrow: 'both' },
    ],
  },
  {
    roadId: 'rd_0003',
    s: 1044,
    dir: -1,
    boards: [
      { name: '观鱼大道', arrow: 'up' },
      { name: '建设路', arrow: 'both' },
    ],
  },
  // rd_0001 北环路（观鱼大街西段）
  {
    roadId: 'rd_0001',
    s: 150,
    dir: 1,
    boards: [
      { name: '湖陵二路', arrow: 'up' },
      { name: '湖陵三路', arrow: 'both' },
    ],
  },
  {
    roadId: 'rd_0001',
    s: 1900,
    dir: -1,
    boards: [
      { name: '湖陵二路', arrow: 'up' },
      { name: '观鱼大道', arrow: 'both' },
    ],
  },
  // rd_0005 观鱼大道
  {
    roadId: 'rd_0005',
    s: 522,
    dir: 1,
    boards: [
      { name: '西支河大桥', arrow: 'up' },
      { name: '孝贤大道', arrow: 'both' },
    ],
  },
  {
    roadId: 'rd_0005',
    s: 318,
    dir: -1,
    boards: [
      { name: '观鱼大道', arrow: 'up' },
      { name: '北环路', arrow: 'both' },
    ],
  },
  // rd_0015 建设路东段（西行接近文昌路）
  {
    roadId: 'rd_0015',
    s: 105,
    dir: -1,
    boards: [
      { name: '湖陵二路', arrow: 'up' },
      { name: '文昌路', arrow: 'both' },
    ],
  },
  // rd_0028 建设路西段（东行接近湖陵二路）
  {
    roadId: 'rd_0028',
    s: 615,
    dir: -1,
    boards: [
      { name: '湖陵二路', arrow: 'both' },
      { name: '观鱼大道', arrow: 'up' },
    ],
  },
];
const OVERHEAD_SIGN_CANDIDATE_OFFSETS: readonly number[] = [0, -3, 3, -6, 6, -9, 9, -12, 12];
const OVERHEAD_SIGN_COLUMN_MARGIN_M = 1.3;
const OVERHEAD_SIGN_COLUMN_TREE_CLEAR_M = 6.0;
const OVERHEAD_SIGN_COLUMN_PROP_CLEAR_M = 1.25;
const OVERHEAD_SIGN_COLUMN_SHELTER_CLEAR_M = 3.6;

const DEFAULT_CAMERA_POS = new THREE.Vector3(0, 1.65, 0);

/** 商铺业态 → 门前停放非机动车数量区间（与地图编译器保持一致）。 */
const SHOP_BIKE_DENSITY: Record<string, [number, number]> = {
  crayfish_restaurant: [1, 4],
  yutai_rice_shop: [0, 2],
  mutton_soup_shop: [1, 4],
  supermarket: [2, 6],
  pharmacy: [0, 2],
  hardware_store: [1, 3],
  barber_shop: [0, 2],
  ebike_dealer: [3, 7],
  convenience_store: [1, 3],
  restaurant: [1, 4],
  clothing_store: [0, 2],
  other: [0, 1],
};

// ===========================================================================
// 基础工具
// ===========================================================================

type P2 = [number, number];

interface Sample {
  x: number;
  z: number;
  tx: number;
  tz: number;
}

const _sample: Sample = { x: 0, z: 0, tx: 0, tz: 1 };
const _tmpColor = new THREE.Color();
const _tmpQuat = new THREE.Quaternion();
const _tmpPos = new THREE.Vector3();
const _tmpScale = new THREE.Vector3();
const _tmpMat = new THREE.Matrix4();
const _Y_AXIS = new THREE.Vector3(0, 1, 0);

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

function hashString32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function finiteAt(arr: ArrayLike<number> | null | undefined, i: number): number | undefined {
  if (!arr || i >= arr.length) return undefined;
  const v = arr[i];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function sanitizeLine(raw: unknown): P2[] {
  if (!Array.isArray(raw)) return [];
  const out: P2[] = [];
  for (const item of raw) {
    let x: number;
    let z: number;
    if (Array.isArray(item)) {
      x = Number(item[0]);
      z = Number(item[1]);
    } else if (item && typeof item === 'object') {
      const o = item as { x?: unknown; z?: unknown };
      x = Number(o.x);
      z = Number(o.z);
    } else {
      continue;
    }
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev[0] - x) < 1e-4 && Math.abs(prev[1] - z) < 1e-4) continue;
    out.push([x, z]);
  }
  return out;
}

function pointSegDistSq(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  let t = lenSq > 1e-12 ? ((px - ax) * dx + (pz - az) * dz) / lenSq : 0;
  t = clamp(t, 0, 1);
  const cx = ax + dx * t;
  const cz = az + dz * t;
  const ex = px - cx;
  const ez = pz - cz;
  return ex * ex + ez * ez;
}

function pointInRing(x: number, z: number, ring: readonly P2[]): boolean {
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i]![0];
    const zi = ring[i]![1];
    const xj = ring[j]![0];
    const zj = ring[j]![1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function distToRing(x: number, z: number, ring: readonly P2[]): number {
  const n = ring.length;
  if (n < 2) return Infinity;
  let best = Infinity;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const d2 = pointSegDistSq(x, z, ring[j]![0], ring[j]![1], ring[i]![0], ring[i]![1]);
    if (d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

function distanceToPolyline(x: number, z: number, pts: readonly P2[]): number {
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const d2 = pointSegDistSq(x, z, pts[i]![0], pts[i]![1], pts[i + 1]![0], pts[i + 1]![1]);
    if (d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

function cellKey(cx: number, cz: number): number {
  return (cx + 8192) * 16384 + (cz + 8192);
}

// ---------------------------------------------------------------------------
// 折线运行时（按弧长采样 + 切向）
// ---------------------------------------------------------------------------

class Polyline {
  readonly pts: P2[];
  readonly cum: number[] = [0];
  readonly length: number;
  readonly closed: boolean;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;

  constructor(rawPts: readonly P2[], closed = false) {
    const pts: P2[] = rawPts.map((p): P2 => [p[0], p[1]]);
    if (closed && pts.length >= 2) {
      const a = pts[0]!;
      const b = pts[pts.length - 1]!;
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-4) pts.push([a[0], a[1]]);
    }
    this.pts = pts;
    this.closed = closed;
    let acc = 0;
    for (let i = 1; i < pts.length; i++) {
      acc += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
      this.cum.push(acc);
    }
    this.length = acc;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const p of pts) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minZ) minZ = p[1];
      if (p[1] > maxZ) maxZ = p[1];
    }
    this.minX = minX;
    this.maxX = maxX;
    this.minZ = minZ;
    this.maxZ = maxZ;
  }

  sample(d: number, out: Sample): Sample {
    const pts = this.pts;
    const n = pts.length;
    if (n === 0) {
      out.x = 0;
      out.z = 0;
      out.tx = 0;
      out.tz = 1;
      return out;
    }
    if (n === 1) {
      out.x = pts[0]![0];
      out.z = pts[0]![1];
      out.tx = 0;
      out.tz = 1;
      return out;
    }
    const L = this.length;
    let dist: number;
    if (this.closed) {
      dist = L > 1e-6 ? ((d % L) + L) % L : 0;
    } else {
      dist = clamp(d, 0, L);
    }
    let lo = 0;
    let hi = n - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.cum[mid]! <= dist) lo = mid;
      else hi = mid - 1;
    }
    const seg = this.cum[lo + 1]! - this.cum[lo]!;
    const t = seg > 1e-6 ? (dist - this.cum[lo]!) / seg : 0;
    const a = pts[lo]!;
    const b = pts[lo + 1]!;
    out.x = a[0] + (b[0] - a[0]) * t;
    out.z = a[1] + (b[1] - a[1]) * t;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const l = Math.hypot(dx, dz) || 1;
    out.tx = dx / l;
    out.tz = dz / l;
    return out;
  }
}

interface PolyProjection {
  s: number;
  dist: number;
}

function projectToPolyline(x: number, z: number, poly: Polyline): PolyProjection {
  let bestDistSq = Infinity;
  let bestS = 0;
  const pts = poly.pts;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const lenSq = dx * dx + dz * dz;
    let t = lenSq > 1e-12 ? ((x - a[0]) * dx + (z - a[1]) * dz) / lenSq : 0;
    t = clamp(t, 0, 1);
    const cx = a[0] + dx * t;
    const cz = a[1] + dz * t;
    const d2 = (x - cx) * (x - cx) + (z - cz) * (z - cz);
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      bestS = poly.cum[i]! + Math.sqrt(lenSq) * t;
    }
  }
  return { s: bestS, dist: Math.sqrt(bestDistSq) };
}

// ===========================================================================
// 空间索引（车行道净距 / 建筑占位）
// ===========================================================================

interface RoadSegRef {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  half: number;
  /** 查询代次标记：同一次 clearance 查询中跨 cell 重复出现的路段只评估一次。 */
  stamp: number;
}

class CarriagewayGrid {
  private readonly cellSize = 40;
  private readonly cells = new Map<number, RoadSegRef[]>();
  private segCount = 0;
  private queryStamp = 0;
  /** 全网格最大半宽：atLeast 查询可据此收紧 cell 搜索半径（不会漏掉任何不满足净距的路段）。 */
  private maxHalf = 0;

  get isEmpty(): boolean {
    return this.segCount === 0;
  }

  addRoad(poly: Polyline, half: number): void {
    if (half > this.maxHalf) this.maxHalf = half;
    const pts = poly.pts;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-4) continue;
      const seg: RoadSegRef = { ax: a[0], az: a[1], bx: b[0], bz: b[1], half, stamp: 0 };
      this.insert(seg);
      this.segCount++;
    }
  }

  private insert(seg: RoadSegRef): void {
    const cs = this.cellSize;
    const x0 = Math.floor((Math.min(seg.ax, seg.bx) - seg.half - 0.01) / cs);
    const x1 = Math.floor((Math.max(seg.ax, seg.bx) + seg.half + 0.01) / cs);
    const z0 = Math.floor((Math.min(seg.az, seg.bz) - seg.half - 0.01) / cs);
    const z1 = Math.floor((Math.max(seg.az, seg.bz) + seg.half + 0.01) / cs);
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

  /** 返回 (x, z) 到最近车行道边缘的净距（车行道内为负）；radius 内无道路返回 Infinity。 */
  clearance(x: number, z: number, radius = 18): number {
    if (this.segCount === 0) return Infinity;
    const r = Math.max(0.5, radius);
    const cs = this.cellSize;
    const x0 = Math.floor((x - r) / cs);
    const x1 = Math.floor((x + r) / cs);
    const z0 = Math.floor((z - r) / cs);
    const z1 = Math.floor((z + r) / cs);
    let best = Infinity;
    const stamp = ++this.queryStamp;
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this.cells.get(cellKey(cx, cz));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const seg = list[k]!;
          // 同一路段被插入多个 cell，跨 cell 展开查询时会重复出现：按代次去重。
          if (seg.stamp === stamp) continue;
          seg.stamp = stamp;
          const d2 = pointSegDistSq(x, z, seg.ax, seg.az, seg.bx, seg.bz);
          // d = sqrt(d2) - half < best  ⇔  d2 < (best + half)^2（best + half <= 0 时不可能更优）
          const limit = best + seg.half;
          if (limit <= 0) continue;
          if (d2 >= limit * limit) continue;
          best = Math.sqrt(d2) - seg.half;
        }
      }
    }
    return best;
  }

  /**
   * 等价于 `clearance(x, z, radius) >= minClear`：一旦发现净距小于 minClear 的路段
   * 立即返回 false（常见「候选点在车行道内」的拒收场景只需评估 1–3 个路段），
   * 布尔结果与完整求最小值后比较完全一致。
   */
  atLeast(x: number, z: number, radius: number, minClear: number): boolean {
    if (this.segCount === 0) return true;
    // 会判负的路段必满足 sqrt(d2) < minClear + half ≤ minClear + maxHalf，
    // 故只需搜索该半径内（不超过调用方 radius）的 cell 即可，结果与原半径搜索等价。
    const r = Math.max(0.5, Math.min(radius, minClear + this.maxHalf));
    const cs = this.cellSize;
    const x0 = Math.floor((x - r) / cs);
    const x1 = Math.floor((x + r) / cs);
    const z0 = Math.floor((z - r) / cs);
    const z1 = Math.floor((z + r) / cs);
    const stamp = ++this.queryStamp;
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this.cells.get(cellKey(cx, cz));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const seg = list[k]!;
          if (seg.stamp === stamp) continue;
          seg.stamp = stamp;
          // sqrt(d2) - half < minClear  ⇔  d2 < (minClear + half)^2（limit <= 0 时不可能发生）
          const limit = minClear + seg.half;
          if (limit <= 0) continue;
          const d2 = pointSegDistSq(x, z, seg.ax, seg.az, seg.bx, seg.bz);
          if (d2 < limit * limit) return false;
        }
      }
    }
    return true;
  }
}

class BuildingGrid {
  private readonly cellSize = 50;
  private readonly cells = new Map<number, number[]>();

  constructor(buildings: readonly BuildingInfo[]) {
    for (let i = 0; i < buildings.length; i++) {
      const b = buildings[i]!;
      const cs = this.cellSize;
      const x0 = Math.floor(b.minX / cs);
      const x1 = Math.floor(b.maxX / cs);
      const z0 = Math.floor(b.minZ / cs);
      const z1 = Math.floor(b.maxZ / cs);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = cellKey(cx, cz);
          let list = this.cells.get(key);
          if (!list) {
            list = [];
            this.cells.set(key, list);
          }
          list.push(i);
        }
      }
    }
  }

  contains(
    x: number,
    z: number,
    margin: number,
    buildings: readonly BuildingInfo[],
  ): boolean {
    if (buildings.length === 0) return false;
    const cs = this.cellSize;
    const x0 = Math.floor((x - margin) / cs);
    const x1 = Math.floor((x + margin) / cs);
    const z0 = Math.floor((z - margin) / cs);
    const z1 = Math.floor((z + margin) / cs);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this.cells.get(cellKey(cx, cz));
        if (!list) continue;
        for (const idx of list) {
          const b = buildings[idx]!;
          if (x < b.minX - margin || x > b.maxX + margin || z < b.minZ - margin || z > b.maxZ + margin) {
            continue;
          }
          if (pointInRing(x, z, b.footprint)) return true;
          if (margin > 0 && distToRing(x, z, b.footprint) <= margin) return true;
        }
      }
    }
    return false;
  }
}

// ===========================================================================
// 推导补全上下文
// ===========================================================================

interface RoadInfo {
  id: string;
  name: string;
  roadClass: string;
  profile: string;
  widthM: number;
  halfWidth: number;
  sidewalkWidth: number;
  lanes: number;
  poly: Polyline;
  isArterial: boolean;
  isOldTown: boolean;
  isBridge: boolean;
}

interface IntersectionInfo {
  x: number;
  z: number;
  roadIds: string[];
  hasSignal: boolean;
  degree: number;
  kind: string | undefined;
  /** 路口铺装/交叉口包络多边形（IR 提供的圆角多边形；缺失时退化为圆形）。 */
  polygon: P2[] | null;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface BlockInfo {
  id: string;
  name: string;
  landUse: string;
  polygon: P2[];
  holes: P2[][];
  area: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface LandmarkInfo {
  id: string;
  name: string;
  x: number;
  z: number;
  radius: number;
  footprint: P2[] | null;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface RoadProjection {
  road: RoadInfo;
  s: number;
  dist: number;
  tx: number;
  tz: number;
  /** 相对道路中心线的有符号横向偏移：沿法线 n = (-tz, tx) 为正。 */
  lateral: number;
  /** 道路中心线上的最近点。 */
  px: number;
  pz: number;
}

interface WaterInfo {
  id: string;
  polygonOuter: P2[] | null;
  polygonHoles: P2[][];
  centerline: P2[] | null;
  halfWidth: number;
  hasEmbankment: boolean;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  /** 外环边的空间索引（Wave 7）：加速 point-in-ring 与 margin 距离判定。 */
  ringIndex: RingEdgeIndex | null;
}

const WATER_RING_CELL_M = 16;
const WATER_RING_Z_SLAB_M = 8;

/**
 * 多边形环边索引：按 2D cell 登记环边用于 margin 距离判定，按 z 向 slab 登记
 * 跨越 z 的环边用于射线奇偶 point-in-ring。两者均与原逐边遍历保持完全一致的
 * 谓词与浮点运算，仅剪除不可能命中的环边。
 */
class RingEdgeIndex {
  readonly ring: P2[];
  private readonly n: number;
  private readonly cells = new Map<number, number[]>();
  private readonly slabs = new Map<number, number[]>();

  constructor(ring: P2[]) {
    this.ring = ring;
    this.n = ring.length;
    for (let i = 0; i < this.n; i++) {
      const j = i === 0 ? this.n - 1 : i - 1;
      const xi = ring[i]![0];
      const zi = ring[i]![1];
      const xj = ring[j]![0];
      const zj = ring[j]![1];
      const x0 = Math.floor(Math.min(xi, xj) / WATER_RING_CELL_M);
      const x1 = Math.floor(Math.max(xi, xj) / WATER_RING_CELL_M);
      const z0 = Math.floor(Math.min(zi, zj) / WATER_RING_CELL_M);
      const z1 = Math.floor(Math.max(zi, zj) / WATER_RING_CELL_M);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = cellKey(cx, cz);
          let list = this.cells.get(key);
          if (!list) {
            list = [];
            this.cells.set(key, list);
          }
          list.push(i);
        }
      }
      const s0 = Math.floor(Math.min(zi, zj) / WATER_RING_Z_SLAB_M);
      const s1 = Math.floor(Math.max(zi, zj) / WATER_RING_Z_SLAB_M);
      for (let sk = s0; sk <= s1; sk++) {
        let list = this.slabs.get(sk);
        if (!list) {
          list = [];
          this.slabs.set(sk, list);
        }
        list.push(i);
      }
    }
  }

  contains(x: number, z: number): boolean {
    const slab = this.slabs.get(Math.floor(z / WATER_RING_Z_SLAB_M));
    if (!slab) return false;
    const ring = this.ring;
    const n = this.n;
    let inside = false;
    for (let k = 0; k < slab.length; k++) {
      const i = slab[k]!;
      const j = i === 0 ? n - 1 : i - 1;
      const xi = ring[i]![0];
      const zi = ring[i]![1];
      const xj = ring[j]![0];
      const zj = ring[j]![1];
      if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
        inside = !inside;
      }
    }
    return inside;
  }

  withinDistance(x: number, z: number, margin: number): boolean {
    if (margin <= 0) return false;
    const cs = WATER_RING_CELL_M;
    const x0 = Math.floor((x - margin) / cs);
    const x1 = Math.floor((x + margin) / cs);
    const z0 = Math.floor((z - margin) / cs);
    const z1 = Math.floor((z + margin) / cs);
    const ring = this.ring;
    const n = this.n;
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this.cells.get(cellKey(cx, cz));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const i = list[k]!;
          const j = i === 0 ? n - 1 : i - 1;
          const d2 = pointSegDistSq(x, z, ring[j]![0], ring[j]![1], ring[i]![0], ring[i]![1]);
          if (Math.sqrt(d2) <= margin) return true;
        }
      }
    }
    return false;
  }
}

interface BuildingInfo {
  footprint: P2[];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  shopUnits: ShopUnit[];
  frontEdges: StreetFrontEdge[];
}

interface Bounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function profileCarriagewayWidth(profile: string | undefined): number {
  switch (profile) {
    case 'arterial_4lane':
      return 15;
    case 'old_town_commercial':
      return 7;
    case 'secondary_branch':
      return 7;
    case 'riverside_trail_alley':
      return 4;
    default:
      return 7;
  }
}

function profileLaneCount(profile: string | undefined): number {
  return profile === 'arterial_4lane' ? 4 : 2;
}

/** 人行道宽度（米），与 world/roadBuilder.ts 的 PROFILE_SPECS.sidewalkWidth 对齐。 */
function profileSidewalkWidth(profile: string | undefined): number {
  switch (profile) {
    case 'arterial_4lane':
      return 5;
    case 'old_town_commercial':
      return 5;
    case 'secondary_branch':
      return 3;
    case 'riverside_trail_alley':
      return 0;
    default:
      return 2;
  }
}

function computeCoreBounds(ir: CityIR, override?: Bounds | null): Bounds | null {
  if (override) return override;
  const hb = (ir as Partial<CityIR> | null | undefined)?.header?.core_bounds_local;
  if (hb) {
    const minX = Number(hb.min_x);
    const maxX = Number(hb.max_x);
    const minZ = Number(hb.min_z);
    const maxZ = Number(hb.max_z);
    if (
      Number.isFinite(minX) &&
      Number.isFinite(maxX) &&
      Number.isFinite(minZ) &&
      Number.isFinite(maxZ) &&
      maxX > minX &&
      maxZ > minZ
    ) {
      return { minX, maxX, minZ, maxZ };
    }
  }
  // 退化情况：用路网/水系包络外扩 80 m
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const eat = (pts: P2[]): void => {
    for (const p of pts) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minZ) minZ = p[1];
      if (p[1] > maxZ) maxZ = p[1];
    }
  };
  for (const r of (ir.roads ?? []) as RoadRecord[]) eat(sanitizeLine(r?.centerline));
  for (const w of (ir.water ?? []) as WaterRecord[]) {
    eat(sanitizeLine(w?.polygon));
    eat(sanitizeLine(w?.centerline));
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minZ)) return null;
  return { minX: minX - 80, maxX: maxX + 80, minZ: minZ - 80, maxZ: maxZ + 80 };
}

interface RoadSegmentNode {
  road: RoadInfo;
  ax: number;
  az: number;
  dx: number;
  dz: number;
  lenSq: number;
  len: number;
  tx: number;
  tz: number;
  sBase: number;
}

class FallbackContext {
  readonly roads: RoadInfo[] = [];
  readonly intersections: IntersectionInfo[] = [];
  readonly waters: WaterInfo[] = [];
  readonly buildings: BuildingInfo[] = [];
  readonly blocks: BlockInfo[] = [];
  readonly parkBlocks: BlockInfo[] = [];
  readonly landmarks: LandmarkInfo[] = [];
  readonly bounds: Bounds | null;
  readonly roadById = new Map<string, RoadInfo>();
  readonly roadByName = new Map<string, RoadInfo>();
  private readonly carriageways = new CarriagewayGrid();
  private readonly buildingGrid: BuildingGrid;
  // --- 性能索引（Wave 7）：nearestRoad 路段网格 / 路口净距与邻近网格 ---
  private static readonly ROAD_SEG_CELL_M = 40;
  private static readonly INTER_CELL_M = 64;
  private static readonly INTER_CLEAR_GRID_PAD = 42;
  private roadSegs: RoadSegmentNode[] = [];
  private readonly roadSegCells = new Map<number, number[]>();
  private roadSegStamp: Int32Array = new Int32Array(0);
  private roadQueryStamp = 0;
  private readonly roadCandBuf: number[] = [];
  private readonly interClearCells = new Map<number, number[]>();
  private readonly interCenterCells = new Map<number, number[]>();
  private interQueryStamp = 0;
  private interStamp: Int32Array = new Int32Array(0);

  constructor(ir: CityIR, boundsOverride?: Bounds | null) {
    this.bounds = computeCoreBounds(ir, boundsOverride);

    // --- Roads ---
    const roadsRaw = Array.isArray(ir?.roads) ? (ir.roads as RoadRecord[]) : [];
    for (let i = 0; i < roadsRaw.length; i++) {
      const rec = roadsRaw[i];
      if (!rec) continue;
      const pts = sanitizeLine(rec.centerline);
      if (pts.length < 2) continue;
      const poly = new Polyline(pts, false);
      if (poly.length < 0.5) continue;
      const profile = typeof rec.profile_id === 'string' ? rec.profile_id : 'custom';
      const widthRaw = Number(rec.width_m);
      const widthM = Number.isFinite(widthRaw) && widthRaw >= 2 ? widthRaw : profileCarriagewayWidth(profile);
      const halfWidth = widthM / 2;
      const sidewalkRaw = Number(rec.sidewalk_w);
      const sidewalkWidth =
        Number.isFinite(sidewalkRaw) && sidewalkRaw > 0 ? sidewalkRaw : profileSidewalkWidth(profile);
      const lanesRaw = Number(rec.lanes);
      const lanes = Number.isFinite(lanesRaw) && lanesRaw >= 1 ? Math.round(lanesRaw) : profileLaneCount(profile);
      const roadClass = typeof rec.road_class === 'string' ? rec.road_class : 'other';
      const isArterial =
        profile === 'arterial_4lane' || (lanes >= 4 && widthM >= 12 && profile !== 'old_town_commercial');
      const info: RoadInfo = {
        id: typeof rec.id === 'string' && rec.id ? rec.id : `road_${i}`,
        name: typeof rec.name === 'string' ? rec.name.trim() : '',
        roadClass,
        profile,
        widthM,
        halfWidth,
        sidewalkWidth,
        lanes,
        poly,
        isArterial,
        isOldTown: profile === 'old_town_commercial',
        isBridge: rec.bridge === true,
      };
      this.roads.push(info);
      if (!this.roadById.has(info.id)) this.roadById.set(info.id, info);
      if (info.name && !this.roadByName.has(info.name)) this.roadByName.set(info.name, info);
      this.carriageways.addRoad(poly, halfWidth);
    }
    this.buildRoadSegmentGrid();

    // --- Intersections ---
    const interRaw = Array.isArray(ir?.intersections) ? (ir.intersections as IntersectionRecord[]) : [];
    for (const it of interRaw) {
      if (!it) continue;
      const pos = it.position;
      if (!Array.isArray(pos)) continue;
      const x = Number(pos[0]);
      const z = Number(pos[1]);
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      const roadIds = Array.isArray(it.road_ids) ? it.road_ids.filter((v): v is string => typeof v === 'string') : [];
      const kind = typeof it.kind === 'string' ? it.kind : undefined;
      const degreeRaw = Number(it.degree);
      const polyRaw = sanitizeLine(it.polygon);
      const polygon = polyRaw.length >= 3 ? polyRaw : null;
      let minX = x - 8;
      let maxX = x + 8;
      let minZ = z - 8;
      let maxZ = z + 8;
      if (polygon) {
        minX = Infinity;
        maxX = -Infinity;
        minZ = Infinity;
        maxZ = -Infinity;
        for (const p of polygon) {
          if (p[0] < minX) minX = p[0];
          if (p[0] > maxX) maxX = p[0];
          if (p[1] < minZ) minZ = p[1];
          if (p[1] > maxZ) maxZ = p[1];
        }
      }
      this.intersections.push({
        x,
        z,
        roadIds,
        hasSignal: it.has_signal === true || kind === 'signalized',
        degree: Number.isFinite(degreeRaw) ? degreeRaw : roadIds.length,
        kind,
        polygon,
        minX,
        maxX,
        minZ,
        maxZ,
      });
    }

    // --- Water ---
    const waterRaw = Array.isArray(ir?.water) ? (ir.water as WaterRecord[]) : [];
    for (let i = 0; i < waterRaw.length; i++) {
      const w = waterRaw[i];
      if (!w) continue;
      const outerRaw = sanitizeLine(w.polygon);
      const outer = outerRaw.length >= 3 ? outerRaw : null;
      const holes: P2[][] = [];
      if (outer && Array.isArray(w.holes)) {
        for (const h of w.holes) {
          const ring = sanitizeLine(h);
          if (ring.length >= 3) holes.push(ring);
        }
      }
      const centerlineRaw = sanitizeLine(w.centerline);
      const centerline = centerlineRaw.length >= 2 ? centerlineRaw : null;
      if (!outer && !centerline) continue;
      const kind = typeof w.water_kind === 'string' ? w.water_kind : 'unknown';
      const name = typeof w.name === 'string' ? w.name : '';
      const widthRaw = Number(w.width_m);
      const widthM =
        Number.isFinite(widthRaw) && widthRaw > 0
          ? widthRaw
          : outer
            ? 23
            : DEFAULT_LINE_WATER_WIDTH_M;
      const hasEmbankment =
        w.embankment === true ||
        (w.embankment !== false &&
          (kind === 'river' || kind === 'canal' || kind === 'stream' || name.includes('西支')));
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      const eat = (pts: P2[], pad: number): void => {
        for (const p of pts) {
          if (p[0] - pad < minX) minX = p[0] - pad;
          if (p[0] + pad > maxX) maxX = p[0] + pad;
          if (p[1] - pad < minZ) minZ = p[1] - pad;
          if (p[1] + pad > maxZ) maxZ = p[1] + pad;
        }
      };
      if (outer) eat(outer, 1);
      if (centerline) eat(centerline, widthM / 2 + 1);
      this.waters.push({
        id: typeof w.id === 'string' && w.id ? w.id : `water_${i}`,
        polygonOuter: outer,
        polygonHoles: holes,
        centerline,
        halfWidth: widthM / 2,
        hasEmbankment,
        minX,
        maxX,
        minZ,
        maxZ,
        ringIndex: outer && outer.length >= 32 ? new RingEdgeIndex(outer) : null,
      });
    }

    // --- Buildings ---
    const buildingsRaw = Array.isArray(ir?.buildings) ? (ir.buildings as BuildingRecord[]) : [];
    for (const b of buildingsRaw) {
      if (!b) continue;
      const footprint = sanitizeLine(b.footprint);
      if (footprint.length < 3) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of footprint) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minZ) minZ = p[1];
        if (p[1] > maxZ) maxZ = p[1];
      }
      this.buildings.push({
        footprint,
        minX,
        maxX,
        minZ,
        maxZ,
        shopUnits: Array.isArray(b.shop_units) ? b.shop_units : [],
        frontEdges: Array.isArray(b.street_front_edges) ? b.street_front_edges : [],
      });
    }
    this.buildIntersectionGrids();
    this.buildingGrid = new BuildingGrid(this.buildings);

    // --- Blocks（公园 / 绿地地块） ---
    const blocksRaw = Array.isArray(ir?.blocks) ? (ir.blocks as BlockRecord[]) : [];
    for (let i = 0; i < blocksRaw.length; i++) {
      const b = blocksRaw[i];
      if (!b) continue;
      const polygon = sanitizeLine(b.polygon);
      if (polygon.length < 3) continue;
      const holes: P2[][] = [];
      if (Array.isArray(b.holes)) {
        for (const h of b.holes) {
          const ring = sanitizeLine(h);
          if (ring.length >= 3) holes.push(ring);
        }
      }
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of polygon) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minZ) minZ = p[1];
        if (p[1] > maxZ) maxZ = p[1];
      }
      const areaRaw = Number(b.area_m2);
      const info: BlockInfo = {
        id: typeof b.id === 'string' && b.id ? b.id : `block_${i}`,
        name: typeof b.name === 'string' ? b.name : '',
        landUse: typeof b.land_use === 'string' ? b.land_use : 'other',
        polygon,
        holes,
        area: Number.isFinite(areaRaw) && areaRaw > 0 ? areaRaw : 0,
        minX,
        maxX,
        minZ,
        maxZ,
      };
      this.blocks.push(info);
      if (info.landUse === 'park') this.parkBlocks.push(info);
    }

    // --- Landmarks（避让地标硬质广场 / 建筑体量） ---
    const landmarksRaw = Array.isArray(ir?.landmarks) ? (ir.landmarks as LandmarkRecord[]) : [];
    for (let i = 0; i < landmarksRaw.length; i++) {
      const lm = landmarksRaw[i];
      if (!lm) continue;
      const pos = lm.position;
      if (!Array.isArray(pos)) continue;
      const x = Number(pos[0]);
      const z = Number(pos[1]);
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      const fpRaw = sanitizeLine(lm.footprint);
      const footprint = fpRaw.length >= 3 ? fpRaw : null;
      let minX = x;
      let maxX = x;
      let minZ = z;
      let maxZ = z;
      if (footprint) {
        minX = Infinity;
        maxX = -Infinity;
        minZ = Infinity;
        maxZ = -Infinity;
        for (const p of footprint) {
          if (p[0] < minX) minX = p[0];
          if (p[0] > maxX) maxX = p[0];
          if (p[1] < minZ) minZ = p[1];
          if (p[1] > maxZ) maxZ = p[1];
        }
      }
      const radRaw = Number(lm.carve_radius_m);
      this.landmarks.push({
        id: typeof lm.id === 'string' ? lm.id : `landmark_${i}`,
        name: typeof lm.name === 'string' ? lm.name : '',
        x,
        z,
        radius: Number.isFinite(radRaw) && radRaw > 0 ? radRaw : 0,
        footprint,
        minX,
        maxX,
        minZ,
        maxZ,
      });
    }
  }

  /** 预构建路段网格（按道路/段原始顺序编号，保持 nearestRoad 并列时的确定性优先序）。 */
  private buildRoadSegmentGrid(): void {
    const cs = FallbackContext.ROAD_SEG_CELL_M;
    const segs = this.roadSegs;
    for (let ri = 0; ri < this.roads.length; ri++) {
      const road = this.roads[ri]!;
      const pts = road.poly.pts;
      const cum = road.poly.cum;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const lenSq = dx * dx + dz * dz;
        if (lenSq < 1e-8) continue;
        const len = Math.sqrt(lenSq);
        const idx = segs.length;
        segs.push({
          road,
          ax: a[0],
          az: a[1],
          dx,
          dz,
          lenSq,
          len,
          tx: dx / len,
          tz: dz / len,
          sBase: cum[i]!,
        });
        const x0 = Math.floor(Math.min(a[0], b[0]) / cs);
        const x1 = Math.floor(Math.max(a[0], b[0]) / cs);
        const z0 = Math.floor(Math.min(a[1], b[1]) / cs);
        const z1 = Math.floor(Math.max(a[1], b[1]) / cs);
        for (let cx = x0; cx <= x1; cx++) {
          for (let cz = z0; cz <= z1; cz++) {
            const key = cellKey(cx, cz);
            let list = this.roadSegCells.get(key);
            if (!list) {
              list = [];
              this.roadSegCells.set(key, list);
            }
            list.push(idx);
          }
        }
      }
    }
    this.roadSegStamp = new Int32Array(segs.length);
  }

  /**
   * 路口空间索引：
   *  - interClearCells：按路口包络外扩 INTER_CLEAR_GRID_PAD 注册，供 intersectionClearance 精确取候选；
   *  - interCenterCells：按路口中心点注册，供 nearIntersection / nearestIntersection 使用。
   */
  private buildIntersectionGrids(): void {
    const cs = FallbackContext.INTER_CELL_M;
    const pad = FallbackContext.INTER_CLEAR_GRID_PAD;
    for (let i = 0; i < this.intersections.length; i++) {
      const it = this.intersections[i]!;
      const x0 = Math.floor((it.minX - pad) / cs);
      const x1 = Math.floor((it.maxX + pad) / cs);
      const z0 = Math.floor((it.minZ - pad) / cs);
      const z1 = Math.floor((it.maxZ + pad) / cs);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = cellKey(cx, cz);
          let list = this.interClearCells.get(key);
          if (!list) {
            list = [];
            this.interClearCells.set(key, list);
          }
          list.push(i);
        }
      }
      const ckey = cellKey(Math.floor(it.x / cs), Math.floor(it.z / cs));
      let clist = this.interCenterCells.get(ckey);
      if (!clist) {
        clist = [];
        this.interCenterCells.set(ckey, clist);
      }
      clist.push(i);
    }
    this.interStamp = new Int32Array(this.intersections.length);
  }

  insideCore(x: number, z: number, margin: number): boolean {
    const b = this.bounds;
    if (!b) return true;
    return (
      x >= b.minX + margin && x <= b.maxX - margin && z >= b.minZ + margin && z <= b.maxZ - margin
    );
  }

  /** 到最近车行道边缘的净距（车行道内为负）。 */
  roadClearance(x: number, z: number, radius = 18): number {
    return this.carriageways.clearance(x, z, radius);
  }

  /** 等价于 `roadClearance(x, z, radius) >= minClear`，可提前短路。 */
  roadClearanceAtLeast(x: number, z: number, radius: number, minClear: number): boolean {
    return this.carriageways.atLeast(x, z, radius, minClear);
  }

  get hasCarriageways(): boolean {
    return !this.carriageways.isEmpty;
  }

  nearIntersection(x: number, z: number, radius: number): boolean {
    const r2 = radius * radius;
    const cs = FallbackContext.INTER_CELL_M;
    const x0 = Math.floor((x - radius) / cs);
    const x1 = Math.floor((x + radius) / cs);
    const z0 = Math.floor((z - radius) / cs);
    const z1 = Math.floor((z + radius) / cs);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this.interCenterCells.get(cellKey(cx, cz));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const it = this.intersections[list[k]!]!;
          const dx = it.x - x;
          const dz = it.z - z;
          if (dx * dx + dz * dz < r2) return true;
        }
      }
    }
    return false;
  }

  /** 返回距 (x,z) 最近的路口（超过 maxDist 返回 null）。 */
  nearestIntersection(x: number, z: number, maxDist = 48): IntersectionInfo | null {
    const cs = FallbackContext.INTER_CELL_M;
    const x0 = Math.floor((x - maxDist) / cs);
    const x1 = Math.floor((x + maxDist) / cs);
    const z0 = Math.floor((z - maxDist) / cs);
    const z1 = Math.floor((z + maxDist) / cs);
    const stamp = ++this.interQueryStamp;
    const cand = this.roadCandBuf;
    let count = 0;
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this.interCenterCells.get(cellKey(cx, cz));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const idx = list[k]!;
          if (this.interStamp[idx] === stamp) continue;
          this.interStamp[idx] = stamp;
          cand[count++] = idx;
        }
      }
    }
    cand.length = count;
    for (let i = 1; i < count; i++) {
      const v = cand[i]!;
      let j = i - 1;
      while (j >= 0 && cand[j]! > v) {
        cand[j + 1] = cand[j]!;
        j--;
      }
      cand[j + 1] = v;
    }
    let best: IntersectionInfo | null = null;
    let bestD2 = maxDist * maxDist;
    for (let k = 0; k < count; k++) {
      const it = this.intersections[cand[k]!]!;
      const dx = it.x - x;
      const dz = it.z - z;
      const d2 = dx * dx + dz * dz;
      if (d2 <= bestD2) {
        bestD2 = d2;
        best = it;
      }
    }
    return best;
  }

  /**
   * (x,z) 到最近路口包络边界的有符号距离：路口内部为负，外部为到边界的正距离；
   * 附近无路口时返回 Infinity。用于严格禁止杆件/标牌/车辆落入路口腾空区。
   */
  intersectionClearance(x: number, z: number, searchRadius = 42): number {
    let best = Infinity;
    if (searchRadius <= FallbackContext.INTER_CLEAR_GRID_PAD) {
      const cs = FallbackContext.INTER_CELL_M;
      // 路口已按「包络外扩 42 m」注册到网格：落在任一过滤范围内的路口必与点所在 cell 相交。
      const list = this.interClearCells.get(cellKey(Math.floor(x / cs), Math.floor(z / cs)));
      if (!list) return Infinity;
      for (let k = 0; k < list.length; k++) {
        const it = this.intersections[list[k]!]!;
        if (
          x < it.minX - searchRadius ||
          x > it.maxX + searchRadius ||
          z < it.minZ - searchRadius ||
          z > it.maxZ + searchRadius
        ) {
          continue;
        }
        const ring = it.polygon;
        let d: number;
        if (ring) {
          // 单次遍历同时求最近边距离与射线奇偶（与 distToRing + pointInRing 结果逐位一致）
          const n = ring.length;
          let bestD2 = Infinity;
          let inside = false;
          for (let i = 0, j = n - 1; i < n; j = i++) {
            const xi = ring[i]![0];
            const zi = ring[i]![1];
            const xj = ring[j]![0];
            const zj = ring[j]![1];
            const d2 = pointSegDistSq(x, z, xj, zj, xi, zi);
            if (d2 < bestD2) bestD2 = d2;
            if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
              inside = !inside;
            }
          }
          d = Math.sqrt(bestD2);
          if (inside) d = -Math.max(d, 0.05);
        } else {
          const r = Math.max(5, (it.maxX - it.minX) * 0.5);
          d = Math.hypot(x - it.x, z - it.z) - r;
        }
        if (d < best) best = d;
      }
      return best;
    }
    for (const it of this.intersections) {
      if (
        x < it.minX - searchRadius ||
        x > it.maxX + searchRadius ||
        z < it.minZ - searchRadius ||
        z > it.maxZ + searchRadius
      ) {
        continue;
      }
      const ring = it.polygon;
      let d: number;
      if (ring) {
        const n = ring.length;
        let bestD2 = Infinity;
        let inside = false;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          const xi = ring[i]![0];
          const zi = ring[i]![1];
          const xj = ring[j]![0];
          const zj = ring[j]![1];
          const d2 = pointSegDistSq(x, z, xj, zj, xi, zi);
          if (d2 < bestD2) bestD2 = d2;
          if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
            inside = !inside;
          }
        }
        d = Math.sqrt(bestD2);
        if (inside) d = -Math.max(d, 0.05);
      } else {
        const r = Math.max(5, (it.maxX - it.minX) * 0.5);
        d = Math.hypot(x - it.x, z - it.z) - r;
      }
      if (d < best) best = d;
    }
    return best;
  }

  inIntersectionBox(x: number, z: number, margin = 0): boolean {
    return this.intersectionClearance(x, z) < Math.max(0.001, margin);
  }

  /** 最近道路投影（含切线、弧长与有符号横向偏移）。 */
  nearestRoad(x: number, z: number, maxDist = 28): RoadProjection | null {
    const cs = FallbackContext.ROAD_SEG_CELL_M;
    const x0 = Math.floor((x - maxDist) / cs);
    const x1 = Math.floor((x + maxDist) / cs);
    const z0 = Math.floor((z - maxDist) / cs);
    const z1 = Math.floor((z + maxDist) / cs);
    const stamp = ++this.roadQueryStamp;
    const cand = this.roadCandBuf;
    let count = 0;
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this.roadSegCells.get(cellKey(cx, cz));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const idx = list[k]!;
          if (this.roadSegStamp[idx] === stamp) continue;
          this.roadSegStamp[idx] = stamp;
          cand[count++] = idx;
        }
      }
    }
    cand.length = count;
    // 按原始路段编号升序评估，严格保持并列距离时「先遇到者优先」的确定性结果。
    // 候选数通常很小（几十个），手写插入排序避免 sort 比较器调用的额外开销。
    for (let i = 1; i < count; i++) {
      const v = cand[i]!;
      let j = i - 1;
      while (j >= 0 && cand[j]! > v) {
        cand[j + 1] = cand[j]!;
        j--;
      }
      cand[j + 1] = v;
    }
    // 用局部变量记录最优段，仅在确定结果后分配 1 个 RoadProjection（减少临时对象/GC）。
    let bestRoad: RoadInfo | null = null;
    let bestD2 = maxDist * maxDist;
    let bestS = 0;
    let bestDist = 0;
    let bestTx = 0;
    let bestTz = 0;
    let bestLateral = 0;
    let bestPx = 0;
    let bestPz = 0;
    for (let k = 0; k < count; k++) {
      const seg = this.roadSegs[cand[k]!]!;
      let t = ((x - seg.ax) * seg.dx + (z - seg.az) * seg.dz) / seg.lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const cx = seg.ax + seg.dx * t;
      const cz = seg.az + seg.dz * t;
      const ex = x - cx;
      const ez = z - cz;
      const d2 = ex * ex + ez * ez;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestRoad = seg.road;
        bestS = seg.sBase + seg.len * t;
        bestDist = Math.sqrt(d2);
        bestTx = seg.tx;
        bestTz = seg.tz;
        bestLateral = ex * -seg.tz + ez * seg.tx;
        bestPx = cx;
        bestPz = cz;
      }
    }
    if (!bestRoad) return null;
    return {
      road: bestRoad,
      s: bestS,
      dist: bestDist,
      tx: bestTx,
      tz: bestTz,
      lateral: bestLateral,
      px: bestPx,
      pz: bestPz,
    };
  }

  /** 地标硬质广场 / 建筑体量与孝贤广场铺装面的避让区。 */
  inLandmarkKeepout(x: number, z: number, margin = 0): boolean {
    for (const lm of this.landmarks) {
      if (lm.footprint) {
        if (
          x >= lm.minX - margin - 1.5 &&
          x <= lm.maxX + margin + 1.5 &&
          z >= lm.minZ - margin - 1.5 &&
          z <= lm.maxZ + margin + 1.5
        ) {
          if (pointInRing(x, z, lm.footprint) || distToRing(x, z, lm.footprint) <= margin + 1.5) {
            return true;
          }
        }
      }
      if (lm.radius > 0 && Math.hypot(x - lm.x, z - lm.z) <= lm.radius + margin) return true;
    }
    // 孝贤广场花岗岩铺装硬质面：世界范围 x∈[6.2,113.8], z∈[-58,58]
    if (x >= 2 - margin && x <= 118 + margin && z >= -60 - margin && z <= 60 + margin) return true;
    return false;
  }

  insideBuilding(x: number, z: number, margin = 0): boolean {
    return this.buildingGrid.contains(x, z, margin, this.buildings);
  }

  /** 是否位于水体内部（含边缘 margin 范围）。 */
  waterContains(x: number, z: number, margin = 0): boolean {
    for (const w of this.waters) {
      if (x < w.minX - margin || x > w.maxX + margin || z < w.minZ - margin || z > w.maxZ + margin) {
        continue;
      }
      if (w.polygonOuter) {
        if (w.ringIndex) {
          if (w.ringIndex.contains(x, z)) {
            let inHole = false;
            for (const hole of w.polygonHoles) {
              if (pointInRing(x, z, hole)) {
                inHole = true;
                break;
              }
            }
            if (!inHole) return true;
          }
          if (margin > 0 && w.ringIndex.withinDistance(x, z, margin)) return true;
        } else {
          if (pointInRing(x, z, w.polygonOuter)) {
            let inHole = false;
            for (const hole of w.polygonHoles) {
              if (pointInRing(x, z, hole)) {
                inHole = true;
                break;
              }
            }
            if (!inHole) return true;
          }
          if (margin > 0 && distToRing(x, z, w.polygonOuter) <= margin) return true;
        }
      } else if (w.centerline) {
        const d = distanceToPolyline(x, z, w.centerline) - w.halfWidth;
        if (d <= margin) return true;
      }
    }
    return false;
  }

  intersectionRoads(inter: IntersectionInfo): RoadInfo[] {
    const out: RoadInfo[] = [];
    const seen = new Set<string>();
    for (const rid of inter.roadIds) {
      const r = this.roadById.get(rid);
      if (r && !seen.has(r.id)) {
        seen.add(r.id);
        out.push(r);
      }
    }
    if (out.length > 0) return out;
    for (const r of this.roads) {
      if (seen.has(r.id)) continue;
      if (
        inter.x < r.poly.minX - 30 ||
        inter.x > r.poly.maxX + 30 ||
        inter.z < r.poly.minZ - 30 ||
        inter.z > r.poly.maxZ + 30
      ) {
        continue;
      }
      const proj = projectToPolyline(inter.x, inter.z, r.poly);
      if (proj.dist <= r.halfWidth + 18) {
        seen.add(r.id);
        out.push(r);
      }
    }
    return out;
  }

  namesNearPoint(x: number, z: number, maxDist: number): string[] {
    const best = this.nearestIntersection(x, z, maxDist);
    if (!best) return [];
    const names: string[] = [];
    for (const r of this.intersectionRoads(best)) {
      if (r.name && !names.includes(r.name)) names.push(r.name);
    }
    return names;
  }
}

// ===========================================================================
// 采集桶
// ===========================================================================

interface RawInstance {
  x: number;
  z: number;
  y: number | undefined;
  rot: number;
  scale: number;
  seed: number;
  color: number | undefined;
  flags: number;
  label: string | undefined;
}

interface CollectedProps {
  platanus: TreePlacement[];
  willow: TreePlacement[];
  poplar: TreePlacement[];
  lampDouble: FurniturePlacement[];
  lampSingle: FurniturePlacement[];
  roadSigns: RoadNameSignPlacement[];
  guardrail: FurniturePlacement[];
  /** Wave 12：目标三线走廊中央隔离白色京式护栏模组（jing-guardrail-median 实例）。 */
  guardrailMedian: FurniturePlacement[];
  /** Wave 12：中央护栏整模数运行段（碰撞体生成用；a/b 为可视段起止弧长，含首末模组外缘）。 */
  guardrailMedianRuns: Array<{ roadId: string; a: number; b: number }>;
  balustrade: FurniturePlacement[];
  busShelters: FurniturePlacement[];
  treePits: FurniturePlacement[];
  distributionBoxes: FurniturePlacement[];
  trashBins: FurniturePlacement[];
  signals: TrafficLightHeadPlacement[];
  ebikes: VehiclePlacement[];
  /** Wave 12：山东遮阳棚电瓶车（自 parked-ebikes 约 35% 确定性分出）。 */
  canopyEbikes: VehiclePlacement[];
  tricycles: VehiclePlacement[];
  sedans: VehiclePlacement[];
  vans: VehiclePlacement[];
  /** 需要生成碰撞盒的花坛/树池。 */
  planterColliders: Array<{ x: number; z: number; size: number }>;
  /** 已由 prop_batches 有效填充的 PropType（用于避免重复补全）。 */
  populatedTypes: Set<PropType>;
  /** 已占用的杆件/标牌/候车亭点位，避免迁移或补全后重叠。 */
  lampSpots: Spot[];
  signalSpots: Spot[];
  signSpots: Spot[];
  shelterSpots: Spot[];
}

function createCollectedProps(): CollectedProps {
  return {
    platanus: [],
    willow: [],
    poplar: [],
    lampDouble: [],
    lampSingle: [],
    roadSigns: [],
    guardrail: [],
    guardrailMedian: [],
    guardrailMedianRuns: [],
    balustrade: [],
    busShelters: [],
    treePits: [],
    distributionBoxes: [],
    trashBins: [],
    signals: [],
    ebikes: [],
    canopyEbikes: [],
    tricycles: [],
    sedans: [],
    vans: [],
    planterColliders: [],
    populatedTypes: new Set<PropType>(),
    lampSpots: [],
    signalSpots: [],
    signSpots: [],
    shelterSpots: [],
  };
}

// ===========================================================================
// 严格净距规则：车行道 / 路口包络 / 建筑 / 水体 / 地标避让
// ===========================================================================

interface PropFitOptions {
  /** 距车行道边缘最小净距（米）。 */
  roadClear: number;
  /** 距路口包络多边形边界最小净距（米，外部为正）。 */
  interClear: number;
  waterMargin: number;
  buildingMargin: number;
  coreMargin: number;
  /** 提供时启用「地标硬质广场 / 建筑体量」避让。 */
  landmarkMargin?: number;
  ignoreCore?: boolean;
  ignoreKeepout?: boolean;
  ignoreBuilding?: boolean;
  /** 桥面等跨水结构上允许忽略水体避让（例如桥侧人行道路灯）。 */
  ignoreWater?: boolean;
  /** true 时允许落在抬升桥面上（y 由调用方按 sampleY 修正）。 */
  ignoreElevated?: boolean;
}

function fitsProp(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  x: number,
  z: number,
  opts: PropFitOptions,
): boolean {
  if (!opts.ignoreCore && !ctx.insideCore(x, z, opts.coreMargin)) return false;
  if (!ctx.roadClearanceAtLeast(x, z, 20, opts.roadClear)) return false;
  if (ctx.intersectionClearance(x, z) < opts.interClear) return false;
  if (!opts.ignoreWater && ctx.waterContains(x, z, opts.waterMargin)) return false;
  if (!opts.ignoreBuilding && ctx.insideBuilding(x, z, opts.buildingMargin)) return false;
  if (opts.landmarkMargin !== undefined && ctx.inLandmarkKeepout(x, z, opts.landmarkMargin)) return false;
  if (!opts.ignoreKeepout && isMicroSceneKeepout(x, z)) return false;
  if (!opts.ignoreKeepout && isStreetTreeKeepout(x, z)) return false;
  if (!opts.ignoreElevated && sampleY(x, z) > 0.03) return false;
  return true;
}

/** 沿道路法线 n = (-tz, tx) 偏移：side > 0 为 n 正方向。 */
function roadNormalOffset(proj: RoadProjection, side: number, extra: number): P2 {
  const lat = side * extra;
  return [proj.px - proj.tz * lat, proj.pz + proj.tx * lat];
}

/**
 * 路灯硬不变量：任何路灯（双挑臂 / 单臂 / 补全）灯杆中心必须距最近车行道边缘
 * 净距 ≥ POLE_ROAD_CLEAR_M（0.65 m），即 |lateral| ≥ halfWidth + 0.65，
 * 绝不允许落在车行道内或贴边/中央双黄线上。
 */
function isLampOffCarriageway(ctx: FallbackContext, x: number, z: number): boolean {
  return ctx.roadClearanceAtLeast(x, z, 32, POLE_ROAD_CLEAR_M);
}

/** 唯一双挑臂路灯出口（带车行道硬复核 + 占位登记）。 */
function emitDoubleLamp(
  ctx: FallbackContext,
  out: CollectedProps,
  placement: FurniturePlacement,
): boolean {
  if (!isLampOffCarriageway(ctx, placement.x, placement.z)) return false;
  out.lampDouble.push(placement);
  reserveSpot(out.lampSpots, placement.x, placement.z);
  return true;
}

/** 唯一单臂路灯出口（带车行道硬复核 + 占位登记）。 */
function emitSingleLamp(
  ctx: FallbackContext,
  out: CollectedProps,
  placement: FurniturePlacement,
): boolean {
  if (!isLampOffCarriageway(ctx, placement.x, placement.z)) return false;
  out.lampSingle.push(placement);
  reserveSpot(out.lampSpots, placement.x, placement.z);
  return true;
}

/** 单臂路灯 / 信号灯朝向：本地 +X 为灯臂方向，指向最近道路中心线。 */
function aimArmOverRoad(ctx: FallbackContext, x: number, z: number, fallbackYaw: number): number {
  const proj = ctx.nearestRoad(x, z, 26);
  if (!proj || Math.abs(proj.lateral) < 0.25) return fallbackYaw;
  const side = proj.lateral >= 0 ? -1 : 1;
  const ax = -proj.tz * side;
  const az = proj.tx * side;
  return Math.atan2(-az, ax);
}

interface SafeSpotSearchOptions extends PropFitOptions {
  avoidSpots?: readonly Spot[];
  avoidRadius?: number;
  minRadius?: number;
  maxRadius?: number;
  step?: number;
}

/**
 * 在路口外围人行道/街角寻找一个满足严格净距规则的落点：
 * 从「路口中心 → 原始参考点」方向开始，按角度由近及远、半径由小到大搜索，
 * 取距离原始参考点最近的安全落点。
 */
function findIntersectionSafeSpot(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  inter: IntersectionInfo,
  refX: number,
  refZ: number,
  opts: SafeSpotSearchOptions,
): { x: number; z: number } | null {
  const minR = opts.minRadius ?? 3.0;
  const maxR = opts.maxRadius ?? 26;
  const step = opts.step ?? 0.6;
  const avoidRadius = opts.avoidRadius ?? 2.0;
  let refAng = Math.atan2(refZ - inter.z, refX - inter.x);
  if (!Number.isFinite(refAng)) refAng = 0;
  const ringCount = 36;
  let best: { x: number; z: number; score: number } | null = null;
  for (let ai = 0; ai < ringCount; ai++) {
    const delta =
      ai === 0 ? 0 : (ai % 2 === 1 ? 1 : -1) * Math.ceil(ai / 2) * ((Math.PI * 2) / ringCount);
    const ang = refAng + delta;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    for (let r = minR; r <= maxR + 1e-6; r += step) {
      const x = inter.x + ca * r;
      const z = inter.z + sa * r;
      if (!fitsProp(ctx, sampleY, x, z, opts)) continue;
      if (opts.avoidSpots && opts.avoidSpots.length > 0 && !isSpotFree(opts.avoidSpots, x, z, avoidRadius)) {
        break;
      }
      const score = Math.hypot(x - refX, z - refZ);
      if (!best || score < best.score) best = { x, z, score };
      break;
    }
  }
  return best ? { x: best.x, z: best.z } : null;
}

// ===========================================================================
// 批次解析与原型分类
// ===========================================================================

function readBatchInstances(batch: PropBatchSOA): RawInstance[] {
  const out: RawInstance[] = [];
  const countRaw = Number(batch.count);
  const count = Number.isFinite(countRaw) ? Math.max(0, Math.floor(countRaw)) : 0;
  if (count === 0) return out;
  const px = batch.px;
  const py = batch.py;
  const pz = batch.pz;
  const rot = batch.rot_y_rad;
  const scale = batch.scale;
  const seeds = batch.seed_u32;
  const colors = batch.color_index;
  const flags = batch.flags;
  const labels = batch.labels ?? null;
  const batchSeed = hashString32(`${batch.batch_id ?? ''}:${batch.archetype ?? ''}`);
  for (let i = 0; i < count; i++) {
    const x = finiteAt(px, i);
    const z = finiteAt(pz, i);
    if (x === undefined || z === undefined) continue;
    const s = finiteAt(scale, i);
    const f = finiteAt(flags, i);
    const c = finiteAt(colors, i);
    const sd = finiteAt(seeds, i);
    const rawLabel = labels && i < labels.length ? labels[i] : undefined;
    const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : undefined;
    out.push({
      x,
      z,
      y: finiteAt(py, i),
      rot: finiteAt(rot, i) ?? 0,
      scale: s !== undefined && s > 0 ? s : 1,
      seed: sd !== undefined ? sd >>> 0 : (batchSeed + i * 2654435761) >>> 0,
      color: c !== undefined ? Math.abs(Math.trunc(c)) : undefined,
      flags: f !== undefined ? Math.trunc(f) | 0 : 0,
      label,
    });
  }
  return out;
}

function classifyTreeSpecies(arch: string): 'platanus' | 'willow' | 'poplar' {
  if (/willow|liu|riverside|weeping|垂柳|柳/.test(arch)) return 'willow';
  if (/poplar|suburban|yang|白杨|杨/.test(arch)) return 'poplar';
  return 'platanus';
}

function classifyLamp(arch: string): 'double' | 'single' | 'auto' {
  if (/double|two|dual|2arm|main|arterial|trunk|双|玉兰/.test(arch)) return 'double';
  if (/single|one|branch|secondary|side|单|支/.test(arch)) return 'single';
  return 'auto';
}

function classifyRailing(arch: string): 'guardrail' | 'balustrade' {
  if (/stone|balustrade|river|bank|石|望柱/.test(arch)) return 'balustrade';
  return 'guardrail';
}

function classifyBike(arch: string): 'ebike' | 'tricycle' {
  if (/sanjiao|tricycle|cargo|three|三蹦|三轮/.test(arch)) return 'tricycle';
  return 'ebike';
}

function classifyCar(arch: string): 'sedan' | 'van' {
  if (/van|minivan|wuling|面包|微面/.test(arch)) return 'van';
  return 'sedan';
}

function classifyOther(arch: string): 'distribution_box' | 'tree_pit' | 'trash_bin' | null {
  if (/distribution|electric|cabinet|transformer|配电|箱/.test(arch)) return 'distribution_box';
  if (/tree_?pit|pit|grate|树池/.test(arch)) return 'tree_pit';
  if (/trash|bin|garbage|垃圾/.test(arch)) return 'trash_bin';
  return null;
}

function paletteColor(row: RawInstance, palette: readonly number[]): number | undefined {
  if (row.color === undefined || palette.length === 0) return undefined;
  return palette[row.color % palette.length];
}

function treePlacementFromRow(row: RawInstance): TreePlacement {
  const tintIdx = row.color !== undefined ? row.color % TREE_TINTS.length : row.seed % TREE_TINTS.length;
  return {
    x: row.x,
    y: row.y ?? 0.15,
    z: row.z,
    rotation: row.rot,
    scale: row.scale,
    tint: TREE_TINTS[tintIdx] ?? 0xffffff,
  };
}

function vehiclePlacementFromRow(
  row: RawInstance,
  palette: readonly number[],
): VehiclePlacement {
  const p: VehiclePlacement = {
    x: row.x,
    y: row.y ?? 0.15,
    z: row.z,
    rotation: row.rot,
    scale: row.scale,
  };
  const color = paletteColor(row, palette);
  if (color !== undefined) p.color = color;
  return p;
}

/** 判断信号灯悬臂/单臂路灯的灯臂应朝哪一侧（朝车行道），无道路数据时用 flags 兜底。 */
function orientArmTowardRoad(
  ctx: FallbackContext,
  x: number,
  z: number,
  yaw: number,
  armLength: number,
  fallbackFlip: boolean,
): number {
  if (ctx.hasCarriageways) {
    const ax = x + Math.cos(yaw) * armLength;
    const az = z - Math.sin(yaw) * armLength;
    const c0 = ctx.roadClearance(ax, az, Math.max(8, armLength + 4));
    const flipped = yaw + Math.PI;
    const bx = x + Math.cos(flipped) * armLength;
    const bz = z - Math.sin(flipped) * armLength;
    const c1 = ctx.roadClearance(bx, bz, Math.max(8, armLength + 4));
    if (Number.isFinite(c0) || Number.isFinite(c1)) {
      if (Math.abs(c0 - c1) > 0.2) return c0 <= c1 ? yaw : flipped;
    }
  }
  return fallbackFlip ? yaw + Math.PI : yaw;
}

function isRoadNorthSouth(road: RoadInfo): boolean {
  const pts = road.poly.pts;
  if (pts.length < 2) return false;
  const a = pts[0]!;
  const b = pts[pts.length - 1]!;
  return Math.abs(b[1] - a[1]) >= Math.abs(b[0] - a[0]);
}

function parseSignNames(label: string | undefined): string[] {
  if (!label) return [];
  const parts = label
    .split(/\s*[×✕✖|｜/,，、]\s*|\s+[xX]\s+|\s*\/\s*/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.slice(0, 3);
}

function buildSignPlacement(
  x: number,
  z: number,
  rotation: number,
  names: readonly string[],
  ctx: FallbackContext,
): RoadNameSignPlacement | null {
  let nsName: string | null = null;
  let ewName: string | null = null;
  const unknown: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    const info = ctx.roadByName.get(name);
    if (info) {
      if (isRoadNorthSouth(info)) nsName = nsName ?? name;
      else ewName = ewName ?? name;
    } else if (!unknown.includes(name)) {
      unknown.push(name);
    }
  }
  for (const name of unknown) {
    if (!nsName) nsName = name;
    else if (!ewName) ewName = name;
  }
  if (!nsName && !ewName) return null;
  const a = nsName ?? ewName!;
  const b = ewName ?? nsName!;
  return {
    x,
    z,
    rotation,
    boardA: boardNS(a),
    boardB: boardEW(b),
  };
}

function mapBatchToCollected(
  batch: PropBatchSOA,
  ctx: FallbackContext,
  out: CollectedProps,
  sampleY: (x: number, z: number) => number,
): void {
  if (!batch) return;
  const rows = readBatchInstances(batch);
  if (rows.length === 0) return;
  const propType = typeof batch.prop_type === 'string' ? batch.prop_type : 'other';
  const arch = typeof batch.archetype === 'string' ? batch.archetype.toLowerCase() : '';
  let added = 0;

  switch (propType) {
    case 'street_tree': {
      const species = classifyTreeSpecies(arch);
      const list = species === 'willow' ? out.willow : species === 'poplar' ? out.poplar : out.platanus;
      for (const row of rows) {
        // 严格避让车行道与路口：剔除落在桥面/车行道内的行道树
        if (!ctx.roadClearanceAtLeast(row.x, row.z, 14, 0.15)) continue;
        if (ctx.intersectionClearance(row.x, row.z) < 0.35) continue;
        // P0 Shot 18：中石化 / 建设小学门楼前景视线净空，禁止行道树遮挡
        if (isStreetTreeKeepout(row.x, row.z)) continue;
        list.push(treePlacementFromRow(row));
        added++;
      }
      break;
    }
    case 'street_lamp': {
      const archKind = classifyLamp(arch);
      for (const row of rows) {
        const isDouble =
          archKind === 'double' ||
          (archKind === 'auto' && (row.flags & 2) !== 0 && (row.flags & 1) === 0);
        if (isDouble) {
          // 双挑臂路灯在数据中落于主干道中线（地面并无实体中央分隔带）；
          // 强制迁至道路两侧人行道靠路缘（|lateral| ≥ halfWidth + 0.95），
          // 若两侧均被路口/横道/建筑/占位阻挡则整根丢弃——绝不回退到中线坐标。
          const proj = ctx.nearestRoad(row.x, row.z, 24);
          let placed = 0;
          // 人行横道站位两侧人行道留出过街净空：不在横道投影带内落灯杆
          if (proj && isCrosswalkStation(proj.road, proj.s, 3.5)) continue;
          if (proj) {
            const road = proj.road;
            const preferredSetback = Math.min(
              LAMP_CURB_MAX_SETBACK_M,
              Math.max(LAMP_CURB_MIN_SETBACK_M, road.sidewalkWidth * 0.4),
            );
            // 先试常规退让，再退到硬兜底 0.95 m；两侧各自取最靠内的有效路缘位。
            const setbacks = preferredSetback > LAMP_CURB_MIN_OFFSET_M + 1e-3
              ? [preferredSetback, LAMP_CURB_MIN_OFFSET_M]
              : [LAMP_CURB_MIN_OFFSET_M];
            const yaw = Math.atan2(proj.tx, proj.tz);
            for (const side of [1, -1]) {
              for (const setback of setbacks) {
                const [lx, lz] = roadNormalOffset(proj, side, road.halfWidth + setback);
                if (!isLampOffCarriageway(ctx, lx, lz)) continue;
                if (
                  !fitsProp(ctx, sampleY, lx, lz, {
                    roadClear: POLE_ROAD_CLEAR_M,
                    interClear: POLE_INTERSECTION_CLEAR_M,
                    waterMargin: 1.0,
                    buildingMargin: 0.8,
                    coreMargin: 0,
                    ignoreCore: true,
                    ignoreKeepout: true,
                    ignoreWater: sampleY(lx, lz) > 0.03,
                    ignoreElevated: true,
                  })
                ) {
                  continue;
                }
                if (!isSpotFree(out.lampSpots, lx, lz, 1.0)) continue;
                if (
                  emitDoubleLamp(ctx, out, {
                    x: lx,
                    z: lz,
                    y: sampleY(lx, lz) + 0.05,
                    rotation: yaw,
                    scale: row.scale,
                  })
                ) {
                  placed++;
                }
                break;
              }
            }
          }
          if (placed > 0) {
            added++;
          } else if (
            !proj &&
            isSpotFree(out.lampSpots, row.x, row.z, 1.0) &&
            fitsProp(ctx, sampleY, row.x, row.z, {
              roadClear: POLE_ROAD_CLEAR_M,
              interClear: POLE_INTERSECTION_CLEAR_M,
              waterMargin: 1.0,
              buildingMargin: 0.8,
              coreMargin: 0,
              ignoreCore: true,
              ignoreKeepout: true,
              ignoreElevated: true,
            })
          ) {
            if (
              emitDoubleLamp(ctx, out, {
                x: row.x,
                z: row.z,
                y: row.y ?? sampleY(row.x, row.z) + 0.05,
                rotation: row.rot,
                scale: row.scale,
              })
            ) {
              added++;
            }
          }
        } else {
          let x = row.x;
          let z = row.z;
          let yaw = orientArmTowardRoad(ctx, x, z, row.rot, 1.7, (row.flags & 2) !== 0);
          let relocated = false;
          const roadProj = ctx.nearestRoad(x, z, 26);
          // 横道站位两侧留空（迁位只改横向偏移，弧长不变）
          if (roadProj && isCrosswalkStation(roadProj.road, roadProj.s, 3.5)) continue;
          let ok =
            isLampOffCarriageway(ctx, x, z) &&
            fitsProp(ctx, sampleY, x, z, {
              roadClear: POLE_ROAD_CLEAR_M,
              interClear: POLE_INTERSECTION_CLEAR_M,
              waterMargin: 0.8,
              buildingMargin: 0.5,
              coreMargin: 0,
              ignoreCore: true,
              ignoreKeepout: true,
              ignoreElevated: true,
            });
          if (!ok) {
            const proj = roadProj;
            if (proj && proj.road.sidewalkWidth > 0.2) {
              const road = proj.road;
              const setback = Math.min(2.0, Math.max(1.1, road.sidewalkWidth * 0.4));
              const setbacks = setback > LAMP_CURB_MIN_OFFSET_M + 1e-3
                ? [setback, LAMP_CURB_MIN_OFFSET_M]
                : [LAMP_CURB_MIN_OFFSET_M];
              const preferred = proj.lateral >= 0 ? 1 : -1;
              const baseYaw = Math.atan2(proj.tx, proj.tz);
              sideLoop: for (const side of [preferred, -preferred]) {
                for (const curbOffset of setbacks) {
                  const [lx, lz] = roadNormalOffset(proj, side, road.halfWidth + curbOffset);
                  if (!isLampOffCarriageway(ctx, lx, lz)) continue;
                  if (
                    !fitsProp(ctx, sampleY, lx, lz, {
                      roadClear: POLE_ROAD_CLEAR_M,
                      interClear: POLE_INTERSECTION_CLEAR_M,
                      waterMargin: 0.8,
                      buildingMargin: 0.5,
                      coreMargin: 0,
                      ignoreCore: true,
                      ignoreKeepout: true,
                      ignoreElevated: true,
                    })
                  ) {
                    continue;
                  }
                  x = lx;
                  z = lz;
                  yaw = side > 0 ? baseYaw : baseYaw + Math.PI;
                  relocated = true;
                  ok = true;
                  break sideLoop;
                }
              }
            }
          }
          if (ok && isSpotFree(out.lampSpots, x, z, 0.8)) {
            if (
              emitSingleLamp(ctx, out, {
                x,
                z,
                y: relocated ? sampleY(x, z) + 0.15 : (row.y ?? sampleY(x, z) + 0.15),
                rotation: yaw,
                scale: row.scale,
              })
            ) {
              added++;
            }
          }
        }
      }
      break;
    }
    case 'traffic_signal': {
      for (const row of rows) {
        const group = clamp(Math.trunc(row.color ?? 0), 0, 7);
        let x = row.x;
        let z = row.z;
        let yaw = orientArmTowardRoad(ctx, x, z, row.rot, 4.8, (row.flags & 1) === 0);
        let valid =
          fitsProp(ctx, sampleY, x, z, {
            roadClear: 0.85,
            interClear: 1.0,
            waterMargin: 0.5,
            buildingMargin: 0.4,
            coreMargin: 0,
            ignoreCore: true,
            ignoreKeepout: true,
          }) &&
          isSpotFree(out.signalSpots, x, z, 2.0) &&
          isSpotFree(out.signSpots, x, z, 1.6);
        if (!valid) {
          const inter = ctx.nearestIntersection(row.x, row.z, 48);
          if (inter) {
            const combinedSpots: Spot[] = [...out.signalSpots, ...out.signSpots];
            const spot = findIntersectionSafeSpot(ctx, sampleY, inter, row.x, row.z, {
              roadClear: 0.85,
              interClear: 1.0,
              waterMargin: 0.5,
              buildingMargin: 0.5,
              coreMargin: 0,
              ignoreCore: true,
              ignoreKeepout: false,
              avoidSpots: combinedSpots,
              avoidRadius: 2.4,
              minRadius: 3.0,
              maxRadius: 26,
              step: 0.6,
            });
            if (spot) {
              x = spot.x;
              z = spot.z;
              yaw = aimArmOverRoad(ctx, x, z, row.rot);
              valid = true;
            }
          }
        }
        if (!valid) continue;
        out.signals.push({ x, z, rotation: yaw, group });
        reserveSpot(out.signalSpots, x, z);
        added++;
      }
      break;
    }
    case 'road_sign': {
      for (const row of rows) {
        let names = parseSignNames(row.label);
        if (names.length === 0) names = ctx.namesNearPoint(row.x, row.z, 30);
        let x = row.x;
        let z = row.z;
        let valid =
          fitsProp(ctx, sampleY, x, z, {
            roadClear: 0.5,
            interClear: 0.65,
            waterMargin: 0.4,
            buildingMargin: 0.35,
            coreMargin: 0,
            ignoreCore: true,
            ignoreKeepout: true,
          }) &&
          isSpotFree(out.signSpots, x, z, 1.2) &&
          isSpotFree(out.signalSpots, x, z, 1.0);
        if (!valid) {
          const inter = ctx.nearestIntersection(row.x, row.z, 44);
          if (inter) {
            const combinedSpots: Spot[] = [...out.signSpots, ...out.signalSpots];
            const spot = findIntersectionSafeSpot(ctx, sampleY, inter, row.x, row.z, {
              roadClear: 0.55,
              interClear: 0.65,
              waterMargin: 0.4,
              buildingMargin: 0.4,
              coreMargin: 0,
              ignoreCore: true,
              ignoreKeepout: false,
              avoidSpots: combinedSpots,
              avoidRadius: 1.6,
              minRadius: 2.5,
              maxRadius: 22,
              step: 0.5,
            });
            if (spot && isSpotFree(out.signalSpots, spot.x, spot.z, 1.0)) {
              x = spot.x;
              z = spot.z;
              valid = true;
            }
          }
        }
        if (!valid) continue;
        const placement = buildSignPlacement(x, z, row.rot, names, ctx);
        if (placement) {
          out.roadSigns.push(placement);
          reserveSpot(out.signSpots, x, z);
          added++;
        }
      }
      break;
    }
    case 'railing': {
      const kind = classifyRailing(arch);
      // 护栏/石望柱 CAD 模组本地沿 +X 延伸，IR 约定本地 +Z 为切向 → 旋转角需 -π/2。
      for (const row of rows) {
        if (kind !== 'balustrade') {
          // Wave 12：IR 通用护栏行不再直接采纳。所有通用护栏（rd_0003/rd_0005/rd_0015
          // 三线京式 + rd_0001/rd_0002 老路段）统一由 generateJingGuardrailNetwork()
          // 按缝隙表（18~28 m 路口/过街/地标/出生点/桥梁开口）按 2 m 整模数重新铺设。
          // 这里只记「已处理」计数，避免 applyFallback 误判 railing 缺失而再补全旧护栏。
          added++;
          continue;
        }
        let x = row.x;
        let z = row.z;
        const yaw = row.rot - Math.PI / 2;
        const y = row.y ?? 0.15;
        const roadClear = ctx.roadClearance(x, z, 14);
        const interClear = ctx.intersectionClearance(x, z);
        if (roadClear < 0.05 || interClear < 0.2) continue;
        // 高架桥面/引坡交由桥体自身石望柱，避免叠栏
        if (sampleY(x, z) > 0.03) continue;
        out.balustrade.push({ x, z, y, rotation: yaw, scale: row.scale });
        added++;
      }
      break;
    }
    case 'bus_stop': {
      for (const row of rows) {
        let x = row.x;
        let z = row.z;
        let yaw = row.rot;
        let y = row.y ?? 0.15;
        let relocated = false;
        let valid =
          fitsProp(ctx, sampleY, x, z, {
            roadClear: 1.1,
            interClear: 2.0,
            waterMargin: 1.0,
            buildingMargin: 1.0,
            coreMargin: 0,
            ignoreCore: true,
            ignoreKeepout: true,
          }) && isSpotFree(out.shelterSpots, x, z, 4.0);
        if (!valid) {
          const proj = ctx.nearestRoad(row.x, row.z, 32);
          if (proj && proj.road.sidewalkWidth >= 2.2) {
            const road = proj.road;
            const setback = Math.min(3.2, Math.max(1.7, road.sidewalkWidth - 1.7));
            const preferred = proj.lateral >= 0 ? 1 : -1;
            for (const side of [preferred, -preferred]) {
              const [lx, lz] = roadNormalOffset(proj, side, road.halfWidth + setback);
              if (
                !fitsProp(ctx, sampleY, lx, lz, {
                  roadClear: 1.1,
                  interClear: 2.0,
                  waterMargin: 1.0,
                  buildingMargin: 1.2,
                  coreMargin: 0,
                  ignoreCore: true,
                  ignoreKeepout: true,
                })
              ) {
                continue;
              }
              if (!isSpotFree(out.shelterSpots, lx, lz, 4.0)) continue;
              x = lx;
              z = lz;
              yaw =
                side > 0
                  ? Math.atan2(proj.tz, -proj.tx)
                  : Math.atan2(-proj.tz, proj.tx);
              y = sampleY(x, z) + 0.15;
              relocated = true;
              valid = true;
              break;
            }
          }
        }
        if (!valid) continue;
        out.busShelters.push({
          x,
          z,
          y: relocated ? y : (row.y ?? y),
          rotation: yaw,
          scale: row.scale,
        });
        reserveSpot(out.shelterSpots, x, z);
        added++;
      }
      break;
    }
    case 'parked_bike': {
      const kind = classifyBike(arch);
      for (const row of rows) {
        if (!ctx.roadClearanceAtLeast(row.x, row.z, 14, VEHICLE_ROAD_CLEAR_M)) continue;
        if (ctx.intersectionClearance(row.x, row.z) < VEHICLE_INTERSECTION_CLEAR_M) continue;
        if (ctx.waterContains(row.x, row.z, 0.15)) continue;
        if (ctx.insideBuilding(row.x, row.z, 0.15)) continue;
        if (sampleY(row.x, row.z) > 0.03) continue;
        if (kind === 'tricycle') {
          out.tricycles.push(vehiclePlacementFromRow(row, TRICYCLE_PAINTS));
        } else {
          out.ebikes.push(vehiclePlacementFromRow(row, EBIKE_PAINTS));
        }
        added++;
      }
      break;
    }
    case 'parked_car': {
      const kind = classifyCar(arch);
      for (const row of rows) {
        if (!ctx.roadClearanceAtLeast(row.x, row.z, 14, VEHICLE_ROAD_CLEAR_M + 0.05)) continue;
        if (ctx.intersectionClearance(row.x, row.z) < VEHICLE_INTERSECTION_CLEAR_M + 0.2) continue;
        if (ctx.waterContains(row.x, row.z, 0.2)) continue;
        if (ctx.insideBuilding(row.x, row.z, 0.2)) continue;
        if (sampleY(row.x, row.z) > 0.03) continue;
        if (kind === 'van') {
          out.vans.push(vehiclePlacementFromRow(row, CAR_PAINTS));
        } else {
          out.sedans.push(vehiclePlacementFromRow(row, CAR_PAINTS));
        }
        added++;
      }
      break;
    }
    case 'planter': {
      for (const row of rows) {
        if (!ctx.roadClearanceAtLeast(row.x, row.z, 14, 0.4)) continue;
        if (ctx.intersectionClearance(row.x, row.z) < 0.8) continue;
        if (ctx.insideBuilding(row.x, row.z, 0.25)) continue;
        if (sampleY(row.x, row.z) > 0.03) continue;
        out.treePits.push({
          x: row.x,
          z: row.z,
          y: row.y ?? 0.15,
          rotation: row.rot,
          scale: row.scale,
        });
        out.planterColliders.push({ x: row.x, z: row.z, size: 1.5 * row.scale });
        added++;
      }
      break;
    }
    case 'trash_bin': {
      for (const row of rows) {
        if (!ctx.roadClearanceAtLeast(row.x, row.z, 14, 0.4)) continue;
        if (ctx.intersectionClearance(row.x, row.z) < 0.6) continue;
        if (ctx.insideBuilding(row.x, row.z, 0.2)) continue;
        if (sampleY(row.x, row.z) > 0.03) continue;
        out.trashBins.push({
          x: row.x,
          z: row.z,
          y: row.y ?? 0.15,
          rotation: row.rot,
          scale: row.scale,
        });
        added++;
      }
      break;
    }
    case 'other': {
      const kind = classifyOther(arch);
      if (!kind) break;
      for (const row of rows) {
        if (!ctx.roadClearanceAtLeast(row.x, row.z, 14, 0.5)) continue;
        if (ctx.intersectionClearance(row.x, row.z) < 0.8) continue;
        if (ctx.insideBuilding(row.x, row.z, 0.25)) continue;
        if (sampleY(row.x, row.z) > 0.03) continue;
        if (kind === 'distribution_box') {
          out.distributionBoxes.push({
            x: row.x,
            z: row.z,
            y: row.y ?? 0.15,
            rotation: row.rot,
            scale: row.scale,
          });
        } else if (kind === 'tree_pit') {
          out.treePits.push({
            x: row.x,
            z: row.z,
            y: row.y ?? 0.15,
            rotation: row.rot,
            scale: row.scale,
          });
        } else {
          out.trashBins.push({
            x: row.x,
            z: row.z,
            y: row.y ?? 0.15,
            rotation: row.rot,
            scale: row.scale,
          });
        }
        added++;
      }
      break;
    }
    default:
      // bench / bollard / cycle_rack 暂无对应工厂，安全跳过（公园长椅由补植模块统一生成）。
      break;
  }

  if (added > 0) {
    out.populatedTypes.add(propType as PropType);
  }
}

// ===========================================================================
// IR 驱动推导补全（仅当对应 PropType 缺失时执行）
// ===========================================================================

function forEachWaterBankStation(
  water: WaterInfo,
  outwardOffset: number,
  spacing: number,
  startBase: number,
  cb: (x: number, z: number, tx: number, tz: number, bankIndex: number) => void,
): void {
  if (water.centerline && water.centerline.length >= 2) {
    const poly = new Polyline(water.centerline, false);
    if (poly.length < spacing * 0.5) return;
    for (let sideIdx = 0; sideIdx < 2; sideIdx++) {
      const lateral = (sideIdx === 0 ? 1 : -1) * (water.halfWidth + outwardOffset);
      const start = startBase + (sideIdx % 3) * 2.0;
      for (let d = start; d <= poly.length; d += spacing) {
        poly.sample(d, _sample);
        const tx = _sample.tx;
        const tz = _sample.tz;
        const x = _sample.x + -tz * lateral;
        const z = _sample.z + tx * lateral;
        cb(x, z, tx, tz, sideIdx);
      }
    }
    return;
  }
  const outer = water.polygonOuter;
  if (!outer || outer.length < 3) return;
  const poly = new Polyline(outer, true);
  if (poly.length < spacing * 0.5) return;
  for (let d = startBase; d < poly.length; d += spacing) {
    poly.sample(d, _sample);
    const tx = _sample.tx;
    const tz = _sample.tz;
    let nx = tz;
    let nz = -tx;
    if (pointInRing(_sample.x + nx * 0.8, _sample.z + nz * 0.8, outer)) {
      nx = -nx;
      nz = -nz;
    }
    const x = _sample.x + nx * outwardOffset;
    const z = _sample.z + nz * outwardOffset;
    cb(x, z, tx, tz, 0);
  }
}

function generateFallbackTrees(
  ctx: FallbackContext,
  out: CollectedProps,
  sampleY: (x: number, z: number) => number,
): void {
  // --- 法桐：主干道 + 老城商业街人行道 / 设施带 ---
  for (const road of ctx.roads) {
    if (!road.isArterial && !road.isOldTown) continue;
    const offset = road.halfWidth + (road.isArterial ? 4.9 : 3.3);
    for (let side = 0; side < 2; side++) {
      const lateral = side === 0 ? offset : -offset;
      for (let d = 6.5 + side * 3.2; d <= road.poly.length; d += TREE_SPACING_M) {
        road.poly.sample(d, _sample);
        const tx = _sample.tx;
        const tz = _sample.tz;
        const x = _sample.x + -tz * lateral;
        const z = _sample.z + tx * lateral;
        if (!ctx.insideCore(x, z, 2)) continue;
        if (ctx.nearIntersection(x, z, INTERSECTION_TREE_CLEAR_M)) continue;
        if (ctx.intersectionClearance(x, z) < 1.5) continue;
        if (!ctx.roadClearanceAtLeast(x, z, 18, 0.9)) continue;
        if (ctx.waterContains(x, z, 1.5)) continue;
        if (ctx.insideBuilding(x, z, 0.6)) continue;
        if (sampleY(x, z) > 0.03) continue;
        if (isStreetTreeKeepout(x, z)) continue;
        const rng = mulberry32(hashString32(`ftree:${road.id}:${side}:${Math.round(d)}`));
        out.platanus.push({
          x,
          y: 0.15,
          z,
          rotation: rng() * Math.PI * 2,
          scale: 0.86 + rng() * 0.38,
          tint: TREE_TINTS[Math.floor(rng() * TREE_TINTS.length) % TREE_TINTS.length],
        });
      }
    }
  }

  // --- 西支河垂柳：沿河岸/驳岸上方 ---
  for (const water of ctx.waters) {
    if (!water.hasEmbankment) continue;
    forEachWaterBankStation(water, 2.6, WILLOW_SPACING_M, 7.0, (x, z, _tx, _tz, bankIndex) => {
      if (!ctx.insideCore(x, z, 2)) return;
      if (ctx.nearIntersection(x, z, 10)) return;
      if (ctx.intersectionClearance(x, z) < 1.2) return;
      if (!ctx.roadClearanceAtLeast(x, z, 18, 1.0)) return;
      if (ctx.insideBuilding(x, z, 0.8)) return;
      if (ctx.waterContains(x, z, 0.4)) return;
      if (sampleY(x, z) > 0.03) return;
      if (isStreetTreeKeepout(x, z)) return;
      const rng = mulberry32(
        hashString32(`fwillow:${water.id}:${bankIndex}:${Math.round(x)}:${Math.round(z)}`),
      );
      out.willow.push({
        x,
        y: 0.15,
        z,
        rotation: rng() * Math.PI * 2,
        scale: 0.9 + rng() * 0.4,
        tint: TREE_TINTS[Math.floor(rng() * TREE_TINTS.length) % TREE_TINTS.length],
      });
    });
  }
}

function generateFallbackLamps(
  ctx: FallbackContext,
  out: CollectedProps,
  sampleY: (x: number, z: number) => number,
): void {
  for (const road of ctx.roads) {
    if (road.isArterial) {
      // 主干道：双侧人行道靠路缘布置双挑臂路灯（不落在无实体分隔带的车行道中线）
      const setback = Math.min(
        LAMP_CURB_MAX_SETBACK_M,
        Math.max(LAMP_CURB_MIN_SETBACK_M, road.sidewalkWidth * 0.4),
      );
      for (let sideIdx = 0; sideIdx < 2; sideIdx++) {
        const side = sideIdx === 0 ? 1 : -1;
        for (let d = 5.0 + sideIdx * 2.0; d <= road.poly.length; d += LAMP_ARTERIAL_SPACING_M) {
          if (isCrosswalkStation(road, d, 3.5)) continue;
          road.poly.sample(d, _sample);
          const tx = _sample.tx;
          const tz = _sample.tz;
          const lateral = side * (road.halfWidth + setback);
          const x = _sample.x + -tz * lateral;
          const z = _sample.z + tx * lateral;
          if (!ctx.insideCore(x, z, 2)) continue;
          if (!isLampOffCarriageway(ctx, x, z)) continue;
          if (ctx.nearIntersection(x, z, INTERSECTION_LAMP_CLEAR_M + 4)) continue;
          if (ctx.intersectionClearance(x, z) < POLE_INTERSECTION_CLEAR_M) continue;
          if (
            !fitsProp(ctx, sampleY, x, z, {
              roadClear: POLE_ROAD_CLEAR_M,
              interClear: POLE_INTERSECTION_CLEAR_M,
              waterMargin: 1.0,
              buildingMargin: 0.8,
              coreMargin: 2,
              ignoreKeepout: false,
              ignoreWater: sampleY(x, z) > 0.03,
              ignoreElevated: true,
            })
          ) {
            continue;
          }
          if (!isSpotFree(out.lampSpots, x, z, 1.0)) continue;
          const rng = mulberry32(
            hashString32(`flampA:${road.id}:${sideIdx}:${Math.round(d)}`),
          );
          emitDoubleLamp(ctx, out, {
            x,
            y: sampleY(x, z) + 0.05,
            z,
            rotation: Math.atan2(tx, tz),
            scale: 0.96 + rng() * 0.09,
          });
        }
      }
    } else if (road.isOldTown || road.profile === 'secondary_branch') {
      // 商业街 / 支路：两侧单臂路灯，灯臂朝向车行道
      const setback = Math.min(2.0, Math.max(1.1, road.sidewalkWidth * 0.4));
      const offset = road.halfWidth + setback;
      for (let sideIdx = 0; sideIdx < 2; sideIdx++) {
        const side = sideIdx === 0 ? 1 : -1;
        const lateral = side * offset;
        for (let d = 8.0 + sideIdx * 4.0; d <= road.poly.length; d += LAMP_SECONDARY_SPACING_M) {
          if (isCrosswalkStation(road, d, 3.5)) continue;
          road.poly.sample(d, _sample);
          const tx = _sample.tx;
          const tz = _sample.tz;
          const x = _sample.x + -tz * lateral;
          const z = _sample.z + tx * lateral;
          if (!ctx.insideCore(x, z, 2)) continue;
          if (!isLampOffCarriageway(ctx, x, z)) continue;
          if (ctx.nearIntersection(x, z, INTERSECTION_LAMP_CLEAR_M)) continue;
          if (ctx.intersectionClearance(x, z) < POLE_INTERSECTION_CLEAR_M) continue;
          if (
            !fitsProp(ctx, sampleY, x, z, {
              roadClear: POLE_ROAD_CLEAR_M,
              interClear: POLE_INTERSECTION_CLEAR_M,
              waterMargin: 1.0,
              buildingMargin: 0.5,
              coreMargin: 2,
              ignoreKeepout: false,
              ignoreElevated: true,
            })
          ) {
            continue;
          }
          if (!isSpotFree(out.lampSpots, x, z, 0.8)) continue;
          const rng = mulberry32(hashString32(`flampS:${road.id}:${sideIdx}:${Math.round(d)}`));
          const baseYaw = Math.atan2(tx, tz);
          const yaw = side > 0 ? baseYaw : baseYaw + Math.PI;
          emitSingleLamp(ctx, out, {
            x,
            y: sampleY(x, z) + 0.15,
            z,
            rotation: yaw,
            scale: 0.95 + rng() * 0.13,
          });
        }
      }
    }
  }
}

function isSignalizedIntersection(inter: IntersectionInfo): boolean {
  if (inter.hasSignal) return true;
  if (inter.kind === 'signalized') return true;
  return inter.kind === undefined && inter.degree >= 4;
}

function generateFallbackSignals(
  ctx: FallbackContext,
  out: CollectedProps,
  sampleY: (x: number, z: number) => number,
): void {
  for (const inter of ctx.intersections) {
    if (out.signals.length >= MAX_FALLBACK_SIGNALS) break;
    if (!isSignalizedIntersection(inter)) continue;
    const roads = ctx.intersectionRoads(inter);
    if (roads.length === 0) continue;
    let ri = 0;
    for (const road of roads) {
      if (ri >= 4 || out.signals.length >= MAX_FALLBACK_SIGNALS) break;
      const proj = projectToPolyline(inter.x, inter.z, road.poly);
      if (proj.dist > road.halfWidth + 20) continue;
      road.poly.sample(proj.s, _sample);
      const dx = _sample.tx;
      const dz = _sample.tz;
      const side = ri % 2 === 0 ? 1 : -1;
      // 参考方向：沿道路法线向外推出路口包络，落到街角人行道
      const refX = inter.x + -dz * side * (road.halfWidth + 4.5);
      const refZ = inter.z + dx * side * (road.halfWidth + 4.5);
      const combinedSpots: Spot[] = [...out.signalSpots, ...out.signSpots];
      const spot = findIntersectionSafeSpot(ctx, sampleY, inter, refX, refZ, {
        roadClear: 0.85,
        interClear: 1.0,
        waterMargin: 0.5,
        buildingMargin: 0.5,
        coreMargin: 0,
        ignoreKeepout: false,
        avoidSpots: combinedSpots,
        avoidRadius: 2.4,
        minRadius: 3.0,
        maxRadius: 26,
        step: 0.6,
      });
      ri++;
      if (!spot) continue;
      // 同一走向道路的信号灯归入同一相位组：南北向 group 0，东西向 group 1。
      const group = Math.abs(dz) >= Math.abs(dx) ? 0 : 1;
      const rotation = aimArmOverRoad(ctx, spot.x, spot.z, Math.atan2(dx, dz));
      out.signals.push({ x: spot.x, z: spot.z, rotation, group });
      reserveSpot(out.signalSpots, spot.x, spot.z);
    }
  }
}

function generateFallbackRoadSigns(
  ctx: FallbackContext,
  out: CollectedProps,
  sampleY: (x: number, z: number) => number,
): void {
  for (const inter of ctx.intersections) {
    if (out.roadSigns.length >= MAX_FALLBACK_SIGNS) break;
    if (inter.degree < 2 && !inter.hasSignal && inter.kind !== 'signalized') continue;
    const roads = ctx.intersectionRoads(inter);
    const names: string[] = [];
    for (const r of roads) {
      if (r.name && !names.includes(r.name)) names.push(r.name);
    }
    if (names.length === 0) continue;
    if (names.length < 2 && !inter.hasSignal && inter.kind !== 'signalized') continue;

    // 以确定性象限为参考方向，在路口包络之外的人行道街角搜索安全落点
    const h = hashString32(`${Math.round(inter.x * 10)}:${Math.round(inter.z * 10)}:${names[0]}`);
    const angle = ((h % 360) / 360) * Math.PI * 2;
    const refX = inter.x + Math.cos(angle) * 9.0;
    const refZ = inter.z + Math.sin(angle) * 9.0;
    const combinedSpots: Spot[] = [...out.signSpots, ...out.signalSpots];
    const spot = findIntersectionSafeSpot(ctx, sampleY, inter, refX, refZ, {
      roadClear: 0.55,
      interClear: 0.65,
      waterMargin: 0.4,
      buildingMargin: 0.45,
      coreMargin: 0,
      ignoreKeepout: false,
      avoidSpots: combinedSpots,
      avoidRadius: 1.6,
      minRadius: 2.5,
      maxRadius: 22,
      step: 0.5,
    });
    if (!spot) continue;
    const placement = buildSignPlacement(spot.x, spot.z, 0, names, ctx);
    if (placement) {
      out.roadSigns.push(placement);
      reserveSpot(out.signSpots, spot.x, spot.z);
    }
  }
}

function generateFallbackRailings(
  ctx: FallbackContext,
  out: CollectedProps,
  sampleY: (x: number, z: number) => number,
): void {
  // --- 主干道机非隔离京式护栏 ---
  for (const road of ctx.roads) {
    if (!road.isArterial) continue;
    const offset = road.halfWidth + 0.15;
    for (let side = 0; side < 2; side++) {
      const lateral = side === 0 ? offset : -offset;
      for (let d = 1.0 + side; d <= road.poly.length - 1; d += GUARDRAIL_SPACING_M) {
        if (out.guardrail.length >= MAX_FALLBACK_GUARDRAILS) break;
        if (isCrosswalkStation(road, d, 3.5)) continue;
        road.poly.sample(d, _sample);
        const tx = _sample.tx;
        const tz = _sample.tz;
        const x = _sample.x + -tz * lateral;
        const z = _sample.z + tx * lateral;
        if (!ctx.insideCore(x, z, 1)) continue;
        if (ctx.nearIntersection(x, z, INTERSECTION_RAIL_CLEAR_M)) continue;
        if (ctx.intersectionClearance(x, z) < 0.5) continue;
        if (!ctx.roadClearanceAtLeast(x, z, 12, 0.08)) continue;
        if (ctx.waterContains(x, z, 0)) continue;
        if (sampleY(x, z) > 0.03) continue;
        out.guardrail.push({
          x,
          y: 0.02,
          z,
          rotation: Math.atan2(-tz, tx),
          scale: 1,
        });
      }
    }
  }

  // --- 沿河石望柱护栏 ---
  for (const water of ctx.waters) {
    if (!water.hasEmbankment) continue;
    forEachWaterBankStation(water, 0.6, BALUSTRADE_SPACING_M, 1.0, (x, z, tx, tz) => {
      if (out.balustrade.length >= MAX_FALLBACK_BALUSTRADES) return;
      if (!ctx.insideCore(x, z, 1)) return;
      // 桥梁 / 临河道路穿越处让位给道路与桥梁自身栏杆
      if (!ctx.roadClearanceAtLeast(x, z, 18, 0.3)) return;
      if (ctx.intersectionClearance(x, z) < 0.45) return;
      if (ctx.insideBuilding(x, z, 0.3)) return;
      if (sampleY(x, z) > 0.03) return;
      out.balustrade.push({
        x,
        y: 0.15,
        z,
        rotation: Math.atan2(-tz, tx),
        scale: 1,
      });
    });
  }
}

function priorityNameBonus(name: string): number {
  if (!name) return 0;
  for (let i = 0; i < TRAFFIC_PRIORITY_NAMES.length; i++) {
    if (name.includes(TRAFFIC_PRIORITY_NAMES[i]!)) return 100 - i * 10;
  }
  return 0;
}

function generateFallbackBusStops(
  ctx: FallbackContext,
  out: CollectedProps,
  sampleY: (x: number, z: number) => number,
): void {
  const roads = ctx.roads.filter((r) => (r.isArterial || r.isOldTown) && r.poly.length >= 180);
  roads.sort((a, b) => {
    const pa = priorityNameBonus(a.name) + (a.isArterial ? 15 : 0) + Math.min(a.poly.length, 2400) / 200;
    const pb = priorityNameBonus(b.name) + (b.isArterial ? 15 : 0) + Math.min(b.poly.length, 2400) / 200;
    return pb - pa || a.id.localeCompare(b.id);
  });
  const spacing = 330;
  let count = 0;
  for (const road of roads) {
    if (count >= MAX_FALLBACK_BUS_STOPS) break;
    const start = 80 + (hashString32(`bus:${road.id}`) % 70);
    let k = 0;
    for (let d = start; d <= road.poly.length - 40 && count < MAX_FALLBACK_BUS_STOPS; d += spacing, k++) {
      if (isCrosswalkStation(road, d, 3.5)) continue;
      const side = k % 2 === 0 ? 1 : -1;
      road.poly.sample(d, _sample);
      const tx = _sample.tx;
      const tz = _sample.tz;
      const lateral = side * (road.halfWidth + 3.2);
      const x = _sample.x + -tz * lateral;
      const z = _sample.z + tx * lateral;
      if (!ctx.insideCore(x, z, 2)) continue;
      if (ctx.nearIntersection(x, z, 22)) continue;
      if (ctx.intersectionClearance(x, z) < 2.0) continue;
      if (!ctx.roadClearanceAtLeast(x, z, 12, 1.2)) continue;
      if (ctx.waterContains(x, z, 1.0)) continue;
      if (ctx.insideBuilding(x, z, 1.0)) continue;
      if (ctx.inLandmarkKeepout(x, z, 1.0)) continue;
      if (isMicroSceneKeepout(x, z)) continue;
      if (sampleY(x, z) > 0.03) continue;
      if (!isSpotFree(out.shelterSpots, x, z, 4.0)) continue;
      if (!isSpotFree(out.lampSpots, x, z, 2.8)) continue;
      if (!isSpotFree(out.signalSpots, x, z, 2.0)) continue;
      if (!isSpotFree(out.signSpots, x, z, 1.6)) continue;
      // 候车亭正面(+Z)朝向车行道，与 IR 迁位/补全保持同一约定
      const yaw = side > 0 ? Math.atan2(tz, -tx) : Math.atan2(-tz, tx);
      out.busShelters.push({ x, y: sampleY(x, z) + 0.15, z, rotation: yaw, scale: 1 });
      reserveSpot(out.shelterSpots, x, z);
      count++;
    }
  }
}

function generateFallbackParkedBikes(ctx: FallbackContext, out: CollectedProps): void {
  // --- 优先：临街商铺门前（与地图编译器同一套逻辑） ---
  for (const b of ctx.buildings) {
    if (out.ebikes.length + out.tricycles.length >= MAX_FALLBACK_BIKES) break;
    if (b.shopUnits.length === 0) continue;
    const ring = b.footprint;
    const n = ring.length;
    interface EdgeFrame {
      ax: number;
      az: number;
      dx: number;
      dz: number;
      nx: number;
      nz: number;
      len: number;
      setback: number;
    }
    const edgeCache = new Map<number, EdgeFrame>();
    for (const fe of b.frontEdges) {
      const ei = Number(fe.edge_index);
      if (!Number.isInteger(ei) || ei < 0 || ei >= n) continue;
      const a = ring[ei]!;
      const c = ring[(ei + 1) % n]!;
      const ex = c[0] - a[0];
      const ez = c[1] - a[1];
      const elen = Math.hypot(ex, ez) || 1;
      const setbackRaw = Number(fe.setback_m);
      edgeCache.set(ei, {
        ax: a[0],
        az: a[1],
        dx: ex / elen,
        dz: ez / elen,
        nx: ez / elen,
        nz: -ex / elen,
        len: elen,
        setback: Number.isFinite(setbackRaw) ? setbackRaw : 3,
      });
    }
    for (const su of b.shopUnits) {
      if (out.ebikes.length + out.tricycles.length >= MAX_FALLBACK_BIKES) break;
      const fei = Number(su.front_edge_index);
      const frame = edgeCache.get(fei);
      if (!frame) continue;
      const kindKey = typeof su.business_kind === 'string' ? su.business_kind : 'other';
      const density = SHOP_BIKE_DENSITY[kindKey] ?? SHOP_BIKE_DENSITY.other!;
      const suWidth = Number.isFinite(Number(su.width_m)) ? Number(su.width_m) : 3;
      const seedBase = Number(su.sign_seed_u32);
      const rng = mulberry32(((Number.isFinite(seedBase) ? seedBase : hashString32(`${b.footprint[0]}`)) ^ 0x5f3759df) >>> 0);
      const count = density[0] + Math.floor(rng() * (density[1] - density[0] + 1));
      if (count <= 0) continue;

      let edgeStartAlong = 0;
      for (const other of b.shopUnits) {
        if (Number(other.front_edge_index) === fei && Number(other.unit_index) < Number(su.unit_index)) {
          const w = Number(other.width_m);
          if (Number.isFinite(w)) edgeStartAlong += w;
        }
      }
      const along = clamp(edgeStartAlong + suWidth * 0.5, 0.6, Math.max(0.6, frame.len - 0.6));
      const outward = Math.min(2.4, Math.max(1.1, frame.setback - 0.7));
      const cx = frame.ax + frame.dx * along + frame.nx * outward;
      const cz = frame.az + frame.dz * along + frame.nz * outward;

      for (let k = 0; k < count; k++) {
        if (out.ebikes.length + out.tricycles.length >= MAX_FALLBACK_BIKES) break;
        const jAlong = (rng() * 2 - 1) * Math.max(0.4, suWidth * 0.35);
        const jOut = -0.35 + rng() * 0.9;
        const bx = cx + frame.dx * jAlong + frame.nx * jOut;
        const bz = cz + frame.dz * jAlong + frame.nz * jOut;
        if (!ctx.insideCore(bx, bz, 1)) continue;
        if (ctx.waterContains(bx, bz, 0.5)) continue;
        if (!ctx.roadClearanceAtLeast(bx, bz, 12, 0.9)) continue;
        if (ctx.intersectionClearance(bx, bz) < VEHICLE_INTERSECTION_CLEAR_M) continue;
        if (ctx.insideBuilding(bx, bz, 0.1)) continue;
        if (isMicroSceneKeepout(bx, bz)) continue;
        const isTricycle = rng() < 0.26;
        const rot = Math.atan2(frame.dx, frame.dz) + (rng() - 0.5) * 0.9;
        const scale = 0.92 + rng() * 0.16;
        if (isTricycle) {
          const color = TRICYCLE_PAINTS[Math.floor(rng() * TRICYCLE_PAINTS.length) % TRICYCLE_PAINTS.length] ?? 0x30588a;
          out.tricycles.push({ x: bx, y: 0.15, z: bz, rotation: rot, scale, color });
        } else {
          const color = EBIKE_PAINTS[Math.floor(rng() * EBIKE_PAINTS.length) % EBIKE_PAINTS.length] ?? 0x2c4a72;
          out.ebikes.push({ x: bx, y: 0.15, z: bz, rotation: rot, scale, color });
        }
      }
    }
  }

  if (out.ebikes.length + out.tricycles.length > 0) return;

  // --- 退化：沿老城商业街人行道成簇停放 ---
  const olderRoads = ctx.roads.filter((r) => r.isOldTown && r.poly.length >= 60);
  for (const road of olderRoads) {
    if (out.ebikes.length + out.tricycles.length >= MAX_FALLBACK_BIKES) break;
    const start = 14 + (hashString32(`fbike:${road.id}`) % 10);
    let k = 0;
    for (let d = start; d <= road.poly.length - 10; d += 36, k++) {
      if (out.ebikes.length + out.tricycles.length >= MAX_FALLBACK_BIKES) break;
      const side = k % 2 === 0 ? 1 : -1;
      road.poly.sample(d, _sample);
      const tx = _sample.tx;
      const tz = _sample.tz;
      const lateral = side * (road.halfWidth + 2.3);
      const baseX = _sample.x + -tz * lateral;
      const baseZ = _sample.z + tx * lateral;
      if (!ctx.insideCore(baseX, baseZ, 1)) continue;
      if (ctx.nearIntersection(baseX, baseZ, 15)) continue;
      if (ctx.intersectionClearance(baseX, baseZ) < VEHICLE_INTERSECTION_CLEAR_M) continue;
      if (!ctx.roadClearanceAtLeast(baseX, baseZ, 14, 0.9)) continue;
      if (ctx.waterContains(baseX, baseZ, 0.5)) continue;
      if (ctx.insideBuilding(baseX, baseZ, 0.6)) continue;
      if (isMicroSceneKeepout(baseX, baseZ)) continue;
      const rng = mulberry32(hashString32(`fbikec:${road.id}:${Math.round(d)}`));
      const cluster = 2 + Math.floor(rng() * 4); // 2..5
      const baseYaw = Math.atan2(side * tz, -side * tx);
      for (let j = 0; j < cluster; j++) {
        if (out.ebikes.length + out.tricycles.length >= MAX_FALLBACK_BIKES) break;
        const along = (j - (cluster - 1) / 2) * 0.92 + (rng() - 0.5) * 0.2;
        const outJ = (rng() - 0.5) * 0.28;
        const bx = baseX + tx * along + -tz * outJ;
        const bz = baseZ + tz * along + tx * outJ;
        if (!ctx.insideCore(bx, bz, 1)) continue;
        if (!ctx.roadClearanceAtLeast(bx, bz, 12, 0.9)) continue;
        if (ctx.intersectionClearance(bx, bz) < VEHICLE_INTERSECTION_CLEAR_M) continue;
        if (ctx.insideBuilding(bx, bz, 0.3)) continue;
        if (isMicroSceneKeepout(bx, bz)) continue;
        const isTricycle = rng() < 0.22;
        const rot = baseYaw + (rng() - 0.5) * 0.3;
        const scale = 0.92 + rng() * 0.16;
        if (isTricycle) {
          const color = TRICYCLE_PAINTS[Math.floor(rng() * TRICYCLE_PAINTS.length) % TRICYCLE_PAINTS.length] ?? 0x30588a;
          out.tricycles.push({ x: bx, y: 0.15, z: bz, rotation: rot, scale, color });
        } else {
          const color = EBIKE_PAINTS[Math.floor(rng() * EBIKE_PAINTS.length) % EBIKE_PAINTS.length] ?? 0x2c4a72;
          out.ebikes.push({ x: bx, y: 0.15, z: bz, rotation: rot, scale, color });
        }
      }
    }
  }
}

function applyFallback(
  ctx: FallbackContext,
  out: CollectedProps,
  sampleY: (x: number, z: number) => number,
): void {
  const hasRoads = ctx.roads.length > 0;
  const hasWater = ctx.waters.length > 0;
  if (!hasRoads && !hasWater) return;

  if (!out.populatedTypes.has('street_tree')) generateFallbackTrees(ctx, out, sampleY);
  if (!out.populatedTypes.has('street_lamp')) generateFallbackLamps(ctx, out, sampleY);
  if (!out.populatedTypes.has('traffic_signal')) generateFallbackSignals(ctx, out, sampleY);
  if (!out.populatedTypes.has('road_sign')) generateFallbackRoadSigns(ctx, out, sampleY);
  if (!out.populatedTypes.has('railing')) generateFallbackRailings(ctx, out, sampleY);
  if (!out.populatedTypes.has('bus_stop')) generateFallbackBusStops(ctx, out, sampleY);
  if (!out.populatedTypes.has('parked_bike')) generateFallbackParkedBikes(ctx, out);
}

// ===========================================================================
// 动态车流：道路选择 + 行驶三蹦子层
// ===========================================================================

interface TrafficRoadSelection {
  centerlines: RoadCenterline[];
  tricycleLaterals: number[];
  totalLength: number;
}

function trafficRoadScore(road: RoadInfo): number {
  let score = 0;
  switch (road.roadClass) {
    case 'trunk':
      score += 45;
      break;
    case 'primary':
      score += 40;
      break;
    case 'secondary':
      score += 30;
      break;
    case 'tertiary':
      score += 20;
      break;
    default:
      score += 8;
      break;
  }
  if (road.isArterial) score += 10;
  score += priorityNameBonus(road.name);
  score += Math.min(road.poly.length, 2000) / 200;
  return score;
}

function selectTrafficRoads(ctx: FallbackContext, maxRoads = 10): TrafficRoadSelection {
  const majorClasses = new Set(['trunk', 'primary', 'secondary', 'tertiary']);
  let pool = ctx.roads.filter((r) => r.poly.length >= 60 && majorClasses.has(r.roadClass));
  if (pool.length === 0) {
    pool = ctx.roads.filter(
      (r) =>
        r.poly.length >= 60 &&
        (r.roadClass === 'unclassified' ||
          r.roadClass === 'residential' ||
          r.roadClass === 'living_street'),
    );
  }
  if (pool.length === 0) {
    return { centerlines: [], tricycleLaterals: [], totalLength: 0 };
  }
  const sorted = [...pool].sort((a, b) => {
    const sa = trafficRoadScore(a);
    const sb = trafficRoadScore(b);
    if (sb !== sa) return sb - sa;
    if (b.poly.length !== a.poly.length) return b.poly.length - a.poly.length;
    return a.id.localeCompare(b.id);
  });
  const picked = sorted.slice(0, maxRoads);

  const centerlines: RoadCenterline[] = [];
  const tricycleLaterals: number[] = [];
  let totalLength = 0;
  for (const road of picked) {
    const lanes = Math.max(2, Math.max(1, road.lanes));
    const laneWidth = road.isArterial || lanes >= 4 ? 3.5 : 3.2;
    const speedLimit = road.isArterial ? 11 : road.isOldTown ? 8.5 : 7.5;
    const intersections: Array<{ s: number; radius: number; factor: number }> = [];
    for (const inter of ctx.intersections) {
      const related = inter.roadIds.includes(road.id);
      if (
        inter.x < road.poly.minX - 40 ||
        inter.x > road.poly.maxX + 40 ||
        inter.z < road.poly.minZ - 40 ||
        inter.z > road.poly.maxZ + 40
      ) {
        continue;
      }
      const proj = projectToPolyline(inter.x, inter.z, road.poly);
      if (!related && proj.dist > road.halfWidth + 25) continue;
      if (proj.dist > road.halfWidth + 25) continue;
      if (intersections.some((item) => Math.abs(item.s - proj.s) < 3)) continue;
      intersections.push({ s: proj.s, radius: 14, factor: 0.45 });
    }
    intersections.sort((a, b) => a.s - b.s);
    const points: TrafficRoadPoint[] = road.poly.pts.map((p): [number, number] => [p[0], p[1]]);
    centerlines.push({
      name: road.name || undefined,
      points,
      lanes,
      laneWidth,
      speedLimit,
      intersections,
      closed: false,
    });
    const halfMotor = laneWidth * (lanes / 2);
    // 非机动车道外侧：主干道 4 m 宽非机动车道，支路/老城稍窄。
    const bikeLane = road.isArterial ? 4.0 : road.isOldTown ? 2.5 : 1.6;
    tricycleLaterals.push(halfMotor + Math.min(2.4, Math.max(1.4, bikeLane - 1.3)));
    totalLength += road.poly.length;
  }
  return { centerlines, tricycleLaterals, totalLength };
}

interface TrafficCounts {
  total: number;
  ebikes: number;
  tricycles: number;
  sedans: number;
  vans: number;
}

function computeTrafficCounts(
  opts: TrafficAssemblyOptions | undefined,
  totalRoadLength: number,
): TrafficCounts {
  const baseTotal = isFiniteNumber(opts?.total) ? Math.max(0, Math.round(opts.total)) : DEFAULT_TRAFFIC_TOTAL;
  const lengthScale = clamp(totalRoadLength / 1200, 0.15, 1);
  const total = Math.max(Math.min(baseTotal, 4), Math.round(baseTotal * lengthScale));
  const ebikes = isFiniteNumber(opts?.ebikes) ? Math.max(0, Math.round(opts.ebikes)) : Math.round(total * 0.55);
  const tricycles = isFiniteNumber(opts?.tricycles)
    ? Math.max(0, Math.round(opts.tricycles))
    : Math.round(total * 0.15);
  const sedans = isFiniteNumber(opts?.sedans) ? Math.max(0, Math.round(opts.sedans)) : Math.round(total * 0.22);
  const vans = isFiniteNumber(opts?.vans)
    ? Math.max(0, Math.round(opts.vans))
    : Math.max(0, total - ebikes - tricycles - sedans);
  return { total, ebikes, tricycles, sedans, vans };
}

/** 将动态车辆初始弧长推出路口减速区（避免出生在路口中央）。 */
function nudgeTrafficControllerSpawns(controller: TrafficController): void {
  const internals = controller as unknown as {
    roads?: Array<{ length: number; intersections?: Array<{ s: number; radius: number }> }>;
    vehicles?: Array<{ road: number; dir: number; t: number; length?: number }>;
  };
  const roads = internals.roads;
  const vehicles = internals.vehicles;
  if (!Array.isArray(roads) || !Array.isArray(vehicles) || vehicles.length === 0) return;
  let moved = false;
  for (const v of vehicles) {
    const road = roads[v.road];
    if (!road || !Array.isArray(road.intersections) || road.intersections.length === 0) continue;
    const L = road.length;
    if (!(L > 1)) continue;
    const dir = v.dir >= 0 ? 1 : -1;
    let s = dir > 0 ? v.t : L - v.t;
    for (const inter of road.intersections) {
      const clearance = (inter.radius ?? 10) + (v.length ?? 4) * 0.5 + 6;
      if (Math.abs(s - inter.s) < clearance) {
        s = inter.s + (dir > 0 ? clearance + 1 : -(clearance + 1));
        s = ((s % L) + L) % L;
        moved = true;
      }
    }
    v.t = dir > 0 ? s : L - s;
  }
  if (moved) {
    try {
      controller.update(0);
    } catch {
      /* 私有字段结构变化时保持原状态即可 */
    }
  }
}

/** 直接向 InstancedMesh.instanceMatrix 写入 Y 轴偏航 + 平移矩阵（列主序）。 */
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

interface TricycleRoadRuntime {
  poly: Polyline;
  length: number;
  intersections: Array<{ s: number; radius: number }>;
  lateral: number;
}

interface MovingTricycleVehicle {
  path: number;
  dir: 1 | -1;
  t: number;
  speed: number;
  baseSpeed: number;
  renderIndex: number;
}

interface MovingTricycleLayer {
  mesh: THREE.InstancedMesh;
  count: number;
  update(dt: number): void;
  dispose(): void;
}

function createMovingTricycleLayer(
  kits: VehicleKits,
  selection: TrafficRoadSelection,
  count: number,
  seed: number,
  castShadow: boolean,
  sampleY: (x: number, z: number) => number,
): MovingTricycleLayer | null {
  if (count <= 0 || selection.centerlines.length === 0) return null;
  const rng = mulberry32(seed >>> 0);
  const runtimes: TricycleRoadRuntime[] = [];
  for (let i = 0; i < selection.centerlines.length; i++) {
    const cl = selection.centerlines[i]!;
    const raw = cl.points.map((p): P2 => (Array.isArray(p) ? [p[0], p[1]] : [p.x, p.z]));
    const pts = sanitizeLine(raw);
    if (pts.length < 2) continue;
    const poly = new Polyline(pts, false);
    if (poly.length < 8) continue;
    const intersections: Array<{ s: number; radius: number }> = [];
    for (const it of cl.intersections ?? []) {
      if (typeof it === 'number') intersections.push({ s: it, radius: 10 });
      else if (it && Number.isFinite(it.s)) intersections.push({ s: it.s, radius: it.radius ?? 10 });
    }
    runtimes.push({
      poly,
      length: poly.length,
      intersections,
      lateral: selection.tricycleLaterals[i] ?? 2.2,
    });
  }
  if (runtimes.length === 0) return null;

  const totalLength = runtimes.reduce((acc, r) => acc + r.length, 0);
  const pickPath = (): number => {
    let r = rng() * totalLength;
    for (let i = 0; i < runtimes.length; i++) {
      r -= runtimes[i]!.length;
      if (r <= 0) return i;
    }
    return runtimes.length - 1;
  };

  const vehicles: MovingTricycleVehicle[] = [];
  for (let i = 0; i < count; i++) {
    const path = pickPath();
    const road = runtimes[path]!;
    const dir: 1 | -1 = rng() < 0.5 ? 1 : -1;
    const baseSpeed = 4.4 + rng() * 1.1;
    let s = rng() * road.length;
    for (const inter of road.intersections) {
      const clearance = inter.radius + 10;
      if (Math.abs(s - inter.s) < clearance) {
        s = inter.s + (dir > 0 ? clearance + 1 : -(clearance + 1));
        s = ((s % road.length) + road.length) % road.length;
      }
    }
    const t = dir > 0 ? s : road.length - s;
    vehicles.push({
      path,
      dir,
      t,
      speed: baseSpeed * 0.8,
      baseSpeed,
      renderIndex: i,
    });
  }

  const mesh = new THREE.InstancedMesh(kits.tricycle, kits.material, count);
  mesh.name = 'traffic-tricycles';
  mesh.frustumCulled = false;
  mesh.castShadow = castShadow;
  mesh.receiveShadow = false;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  for (let i = 0; i < count; i++) {
    _tmpColor.setHex(TRICYCLE_PAINTS[i % TRICYCLE_PAINTS.length] ?? 0x30588a);
    mesh.setColorAt(i, _tmpColor);
  }
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;

  const writeVehicle = (v: MovingTricycleVehicle): void => {
    const road = runtimes[v.path]!;
    const s = v.dir > 0 ? v.t : road.length - v.t;
    road.poly.sample(s, _sample);
    const tx = _sample.tx * v.dir;
    const tz = _sample.tz * v.dir;
    const rx = -tz;
    const rz = tx;
    const wx = _sample.x + rx * road.lateral;
    const wz = _sample.z + rz * road.lateral;
    const yaw = Math.atan2(tx, tz);
    let wy = 0;
    const sampledY = sampleY(wx, wz);
    if (Number.isFinite(sampledY)) wy = sampledY;
    writeYawMatrix(
      mesh.instanceMatrix.array as Float32Array,
      v.renderIndex,
      wx,
      wy,
      wz,
      yaw,
    );
  };

  // 初始矩阵
  for (const v of vehicles) writeVehicle(v);
  mesh.instanceMatrix.needsUpdate = true;

  const update = (dt: number): void => {
    const step = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.05);
    if (step <= 0) return;
    for (const v of vehicles) {
      const road = runtimes[v.path]!;
      let desired = v.baseSpeed;
      for (const inter of road.intersections) {
        const ti = v.dir > 0 ? inter.s : road.length - inter.s;
        let d = ti - v.t;
        if (d < 0) d += road.length;
        const ramp = 12;
        if (d < inter.radius + ramp) {
          const f =
            d <= inter.radius
              ? 0.45
              : 0.45 + (1 - 0.45) * ((d - inter.radius) / ramp);
          const capped = v.baseSpeed * clamp(f, 0.45, 1);
          if (capped < desired) desired = capped;
        }
      }
      const dv = desired - v.speed;
      v.speed += clamp(dv, -4.0 * step, 1.6 * step);
      if (v.speed < 0) v.speed = 0;
      v.t += v.speed * step;
      if (v.t >= road.length) v.t -= road.length * Math.floor(v.t / road.length);
      writeVehicle(v);
    }
    mesh.instanceMatrix.needsUpdate = true;
  };

  return {
    mesh,
    count,
    update,
    dispose(): void {
      mesh.dispose();
      mesh.removeFromParent();
    },
  };
}

// ===========================================================================
// 信号灯相位状态机
// ===========================================================================

interface SignalPhaseState {
  state: SignalState;
  remaining: number;
}

function nextSignalState(state: SignalState): SignalState {
  return state === 'green' ? 'yellow' : state === 'yellow' ? 'red' : 'green';
}

function signalDuration(state: SignalState): number {
  return state === 'green' ? SIGNAL_GREEN_SEC : state === 'yellow' ? SIGNAL_YELLOW_SEC : SIGNAL_RED_SEC;
}

function initSignalPhases(
  lights: TrafficLightSystem,
): Map<number, SignalPhaseState> {
  const phases = new Map<number, SignalPhaseState>();
  for (const gid of lights.groups) {
    const state: SignalState = gid % 2 === 0 ? 'green' : 'red';
    const duration = signalDuration(state);
    phases.set(gid, { state, remaining: duration });
    lights.setPhase(gid, state, Math.ceil(duration));
  }
  return phases;
}

function updateSignalPhases(
  lights: TrafficLightSystem,
  phases: Map<number, SignalPhaseState>,
  dt: number,
): void {
  for (const gid of lights.groups) {
    const ph = phases.get(gid);
    if (!ph) continue;
    ph.remaining -= dt;
    if (ph.remaining <= 0) {
      const next = nextSignalState(ph.state);
      const duration = signalDuration(next);
      ph.state = next;
      const carried = ph.remaining;
      ph.remaining = carried > -duration ? duration + carried : duration;
      if (!(ph.remaining > 0)) ph.remaining = duration;
      lights.setPhase(gid, next, Math.ceil(ph.remaining));
    }
  }
  lights.update(dt);
}

// ===========================================================================
// 轻量碰撞线段
// ===========================================================================

function pushOrientedRectCollider(
  out: Array<[number, number, number, number]>,
  cx: number,
  cz: number,
  yaw: number,
  halfX: number,
  halfZ: number,
): void {
  if (out.length >= MAX_COLLIDERS) return;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  // 本地 (x, z) → 世界 (x*c + z*s, -x*s + z*c)
  const pt = (lx: number, lz: number): P2 => [cx + lx * c + lz * s, cz - lx * s + lz * c];
  const p0 = pt(-halfX, -halfZ);
  const p1 = pt(halfX, -halfZ);
  const p2 = pt(halfX, halfZ);
  const p3 = pt(-halfX, halfZ);
  out.push([p0[0], p0[1], p1[0], p1[1]]);
  out.push([p1[0], p1[1], p2[0], p2[1]]);
  out.push([p2[0], p2[1], p3[0], p3[1]]);
  out.push([p3[0], p3[1], p0[0], p0[1]]);
}

function pushAxisRectCollider(
  out: Array<[number, number, number, number]>,
  cx: number,
  cz: number,
  half: number,
): void {
  if (out.length >= MAX_COLLIDERS) return;
  out.push([cx - half, cz - half, cx + half, cz - half]);
  out.push([cx + half, cz - half, cx + half, cz + half]);
  out.push([cx + half, cz + half, cx - half, cz + half]);
  out.push([cx - half, cz + half, cx - half, cz - half]);
}

/**
 * 将沿折线按 2 m 模数铺设的护栏模块（无序）串成连续短链，每约 10 m 输出 1 条碰撞线段，
 * 保持碰撞体数量"轻量"。
 */
function pushChainedModuleColliders(
  out: Array<[number, number, number, number]>,
  placements: readonly FurniturePlacement[],
): void {
  const n = placements.length;
  if (n === 0) return;
  const cellSize = 3.0;
  const grid = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const p = placements[i]!;
    const key = cellKey(Math.floor(p.x / cellSize), Math.floor(p.z / cellSize));
    let list = grid.get(key);
    if (!list) {
      list = [];
      grid.set(key, list);
    }
    list.push(i);
  }
  const visited = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    if (out.length >= MAX_COLLIDERS - 4) break;
    visited[i] = 1;
    const start = placements[i]!;
    let anchorX = start.x;
    let anchorZ = start.z;
    let curX = start.x;
    let curZ = start.z;
    for (;;) {
      let nextIdx = -1;
      let bestD2 = 2.9 * 2.9;
      const cx = Math.floor(curX / cellSize);
      const cz = Math.floor(curZ / cellSize);
      for (let gx = cx - 1; gx <= cx + 1; gx++) {
        for (let gz = cz - 1; gz <= cz + 1; gz++) {
          const list = grid.get(cellKey(gx, gz));
          if (!list) continue;
          for (const idx of list) {
            if (visited[idx]) continue;
            const p = placements[idx]!;
            const dx = p.x - curX;
            const dz = p.z - curZ;
            const d2 = dx * dx + dz * dz;
            if (d2 > 1e-6 && d2 < bestD2) {
              bestD2 = d2;
              nextIdx = idx;
            }
          }
        }
      }
      if (nextIdx < 0) break;
      visited[nextIdx] = 1;
      const p = placements[nextIdx]!;
      curX = p.x;
      curZ = p.z;
      const ax = curX - anchorX;
      const az = curZ - anchorZ;
      if (ax * ax + az * az >= 10 * 10) {
        out.push([anchorX, anchorZ, curX, curZ]);
        anchorX = curX;
        anchorZ = curZ;
        if (out.length >= MAX_COLLIDERS - 4) break;
      }
    }
  }
}

// ===========================================================================
// 桥面高程采样（bridge 标记 + centerline_y / 余弦拱 +1.50 m 自动兜底）
// ===========================================================================
// 说明：main.ts 目前不会向 assemblePropsFromIR 传入 sampleY，因此这里内置一份
// 与 world/roadBuilder.ts 一致的桥面高程推导：优先使用 `road.centerline_y`
// （如湖陵二路西支河桥的 +1.50 m 抬升曲线），否则对 `road.bridge === true`
// 的道路生成余弦拱（峰值 +1.50 m）。动态车流、行驶三蹦子与行人系统共用同一结果。

const BRIDGE_PEAK_M = 1.5;
const BRIDGE_SAMPLE_MARGIN_M = 7.5;
const BRIDGE_SAMPLE_CELL_M = 24;

function bridgeCosineElevation(s: number, totalLength: number, peak: number): number {
  if (totalLength <= 1e-3 || s <= 0 || s >= totalLength) return 0;
  const ramp = Math.min(26, Math.max(4, totalLength * 0.32));
  if (s < ramp) return peak * 0.5 * (1 - Math.cos((Math.PI * s) / ramp));
  if (s > totalLength - ramp) {
    return peak * 0.5 * (1 - Math.cos((Math.PI * (totalLength - s)) / ramp));
  }
  return peak;
}

interface BridgeSampleSegment {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  s0: number;
  len: number;
  totalLen: number;
  ya: number;
  yb: number;
  maxLat: number;
  cosine: boolean;
}

function pairElevatedProfile(rec: RoadRecord): { pts: P2[]; ys: number[] } | null {
  const rawY = Array.isArray(rec.centerline_y) ? rec.centerline_y : null;
  if (!rawY || rawY.length < 2) return null;
  const rawPts = Array.isArray(rec.centerline) ? rec.centerline : [];
  if (rawPts.length === 0) return null;
  const pts: P2[] = [];
  const ys: number[] = [];
  if (rawY.length === rawPts.length) {
    for (let i = 0; i < rawPts.length; i++) {
      const p = rawPts[i];
      if (!p) continue;
      const x = Number(p[0]);
      const z = Number(p[1]);
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      const prev = pts[pts.length - 1];
      if (prev && Math.abs(prev[0] - x) < 1e-4 && Math.abs(prev[1] - z) < 1e-4) continue;
      pts.push([x, z]);
      const yv = Number(rawY[i]);
      ys.push(Number.isFinite(yv) ? yv : 0);
    }
    return pts.length >= 2 ? { pts, ys } : null;
  }
  const sanitized = sanitizeLine(rec.centerline);
  if (sanitized.length === rawY.length && sanitized.length >= 2) {
    for (let i = 0; i < sanitized.length; i++) {
      const p = sanitized[i]!;
      pts.push([p[0], p[1]]);
      const yv = Number(rawY[i]);
      ys.push(Number.isFinite(yv) ? yv : 0);
    }
    return { pts, ys };
  }
  return null;
}

function deriveBridgeSampleY(ir: CityIR): (x: number, z: number) => number {
  const segments: BridgeSampleSegment[] = [];
  const cells = new Map<number, BridgeSampleSegment[]>();
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const addSeg = (seg: BridgeSampleSegment): void => {
    segments.push(seg);
    const pad = seg.maxLat + 0.01;
    const sx0 = Math.min(seg.ax, seg.bx) - pad;
    const sx1 = Math.max(seg.ax, seg.bx) + pad;
    const sz0 = Math.min(seg.az, seg.bz) - pad;
    const sz1 = Math.max(seg.az, seg.bz) + pad;
    if (sx0 < minX) minX = sx0;
    if (sx1 > maxX) maxX = sx1;
    if (sz0 < minZ) minZ = sz0;
    if (sz1 > maxZ) maxZ = sz1;
    const cs = BRIDGE_SAMPLE_CELL_M;
    const x0 = Math.floor(sx0 / cs);
    const x1 = Math.floor(sx1 / cs);
    const z0 = Math.floor(sz0 / cs);
    const z1 = Math.floor(sz1 / cs);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = cellKey(cx, cz);
        let list = cells.get(key);
        if (!list) {
          list = [];
          cells.set(key, list);
        }
        list.push(seg);
      }
    }
  };

  const roadsRaw = Array.isArray(ir?.roads) ? (ir.roads as RoadRecord[]) : [];
  for (const rec of roadsRaw) {
    if (!rec) continue;
    const widthRaw = Number(rec.width_m);
    const halfWidth = (Number.isFinite(widthRaw) && widthRaw >= 2 ? widthRaw : 7) * 0.5;
    const maxLat = halfWidth + BRIDGE_SAMPLE_MARGIN_M;
    const provided = pairElevatedProfile(rec);
    let providedMax = 0;
    if (provided) {
      for (const y of provided.ys) if (y > providedMax) providedMax = y;
    }
    if (provided && providedMax > 0.05) {
      const pts = provided.pts;
      const ys = provided.ys;
      const segStarts: number[] = [0];
      let totalLen = 0;
      for (let i = 1; i < pts.length; i++) {
        totalLen += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
        segStarts.push(totalLen);
      }
      if (totalLen < 4) continue;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        const ya = ys[i] ?? 0;
        const yb = ys[i + 1] ?? 0;
        if (Math.max(ya, yb) <= 0.01) continue;
        const s0 = segStarts[i]!;
        const len = segStarts[i + 1]! - s0;
        if (len < 1e-4) continue;
        addSeg({
          ax: a[0],
          az: a[1],
          bx: b[0],
          bz: b[1],
          s0,
          len,
          totalLen,
          ya,
          yb,
          maxLat,
          cosine: false,
        });
      }
      continue;
    }
    if (rec.bridge === true && rec.tunnel !== true) {
      const pts = sanitizeLine(rec.centerline);
      if (pts.length < 2) continue;
      let totalLen = 0;
      for (let i = 1; i < pts.length; i++) {
        totalLen += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
      }
      if (totalLen < 4) continue;
      let s0 = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 1e-4) continue;
        addSeg({
          ax: a[0],
          az: a[1],
          bx: b[0],
          bz: b[1],
          s0,
          len,
          totalLen,
          ya: 0,
          yb: 0,
          maxLat,
          cosine: true,
        });
        s0 += len;
      }
    }
  }

  if (segments.length === 0) {
    return () => 0;
  }

  return (x: number, z: number): number => {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return 0;
    // 快速剔除：全城绝大多数查询点远离桥面路段包络，直接返回 0（与逐 cell 扫描结果一致）。
    if (x < minX || x > maxX || z < minZ || z > maxZ) return 0;
    const cs = BRIDGE_SAMPLE_CELL_M;
    const cx = Math.floor(x / cs);
    const cz = Math.floor(z / cs);
    let bestDistSq = Infinity;
    let bestY = 0;
    for (let gx = cx - 1; gx <= cx + 1; gx++) {
      for (let gz = cz - 1; gz <= cz + 1; gz++) {
        const list = cells.get(cellKey(gx, gz));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const seg = list[i]!;
          const dx = seg.bx - seg.ax;
          const dz = seg.bz - seg.az;
          const lenSq = dx * dx + dz * dz;
          let t = lenSq > 1e-12 ? ((x - seg.ax) * dx + (z - seg.az) * dz) / lenSq : 0;
          t = clamp(t, 0, 1);
          const px = seg.ax + dx * t;
          const pz = seg.az + dz * t;
          const d2 = (x - px) * (x - px) + (z - pz) * (z - pz);
          if (d2 > seg.maxLat * seg.maxLat) continue;
          if (d2 < bestDistSq) {
            bestDistSq = d2;
            const y = seg.cosine
              ? bridgeCosineElevation(seg.s0 + seg.len * t, seg.totalLen, BRIDGE_PEAK_M)
              : seg.ya + (seg.yb - seg.ya) * t;
            bestY = clamp(y, 0, 12);
          }
        }
      }
    }
    return bestY > 0.005 ? bestY : 0;
  };
}

// ===========================================================================
// Living-town 生活化细节（Wave 2：绿篱 / 电线杆 / 老头乐 / 共享电单车 / 街角小件）
// ===========================================================================

const DEFAULT_PEDESTRIAN_COUNT = 140;
const HEDGE_TINTS: readonly number[] = [0xffffff, 0xe9f3e0, 0xf4f0dc, 0xdfecd8];

interface LivingTownPlacements {
  hedges: TreePlacement[];
  utilityPolylines: Array<Array<[number, number]>>;
  laotoule: VehiclePlacement[];
  sharedEbikes: VehiclePlacement[];
  dumpsters: FurniturePlacement[];
  courierLockers: FurniturePlacement[];
  vendorStalls: FurniturePlacement[];
  stoneBollards: FurniturePlacement[];
  parkBenches: FurniturePlacement[];
  /** 老城街巷墙边生活角（小桌 + 马扎 + 陶盆绿植 + 菜筐，单一 InstancedMesh）。 */
  alleyVignettes: FurniturePlacement[];
}

function createLivingTownPlacements(): LivingTownPlacements {
  return {
    hedges: [],
    utilityPolylines: [],
    laotoule: [],
    sharedEbikes: [],
    dumpsters: [],
    courierLockers: [],
    vendorStalls: [],
    stoneBollards: [],
    parkBenches: [],
    alleyVignettes: [],
  };
}

type Spot = [number, number];

/**
 * 占位点空间网格（Wave 7）：把生活化布点时的 isSpotFree 从 O(N) 线性扫描降为
 * O(候选 cell 内点数)。点位按其所在 cell 单点注册，查询时展开半径覆盖的 cell 矩形，
 * 判定条件与原线性扫描逐点一致（dx²+dz² < r²），结果完全确定。
 */
class SpotGrid {
  private readonly cellSize = 16;
  private readonly cells = new Map<number, Spot[]>();

  reserve(x: number, z: number): void {
    const cs = this.cellSize;
    const key = cellKey(Math.floor(x / cs), Math.floor(z / cs));
    let list = this.cells.get(key);
    if (!list) {
      list = [];
      this.cells.set(key, list);
    }
    list.push([x, z]);
  }

  isFree(x: number, z: number, radius: number): boolean {
    const r2 = radius * radius;
    const r = Math.abs(radius);
    const cs = this.cellSize;
    const x0 = Math.floor((x - r) / cs);
    const x1 = Math.floor((x + r) / cs);
    const z0 = Math.floor((z - r) / cs);
    const z1 = Math.floor((z + r) / cs);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this.cells.get(cellKey(cx, cz));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const s = list[i]!;
          const dx = s[0] - x;
          const dz = s[1] - z;
          if (dx * dx + dz * dz < r2) return false;
        }
      }
    }
    return true;
  }
}

type SpotStore = Spot[] | SpotGrid;

function isSpotFree(spots: readonly Spot[] | SpotGrid, x: number, z: number, radius: number): boolean {
  if (spots instanceof SpotGrid) return spots.isFree(x, z, radius);
  const r2 = radius * radius;
  for (let i = 0; i < spots.length; i++) {
    const s = spots[i]!;
    const dx = s[0] - x;
    const dz = s[1] - z;
    if (dx * dx + dz * dz < r2) return false;
  }
  return true;
}

function reserveSpot(spots: SpotStore, x: number, z: number): void {
  if (spots instanceof SpotGrid) {
    spots.reserve(x, z);
    return;
  }
  spots.push([x, z]);
}

/** 沿道路采样点横向偏移（side=+1 为切向左侧，例如东向切向时的北侧）。 */
function offsetFromSample(sample: Sample, side: number, lateral: number): P2 {
  return [sample.x + sample.tz * side * lateral, sample.z - sample.tx * side * lateral];
}

/** 本地 +Z 指向道路中心线方向的偏航角。 */
function yawFacingRoad(tx: number, tz: number, side: number, jitter = 0): number {
  return Math.atan2(-tz * side, tx * side) + jitter;
}

/**
 * 与 yutaiMicroScenes 微场景（早点摊 / 水果摊 / 学校牌坊 / 加油站 / 广场豆浆摊）
 * 的占位避让区，避免街头小件与手工地标重叠。
 */
function isMicroSceneKeepout(x: number, z: number): boolean {
  if (x >= 408 && x <= 482 && z >= 604 && z <= 642) return true;
  if (x >= 538 && x <= 572 && z >= 596 && z <= 634) return true;
  if (Math.hypot(x - 25.9, z - 668.7) <= 16) return true;
  if (Math.hypot(x - 10.0, z - 69.3) <= 9) return true;
  return false;
}

/**
 * 街景视线禁植区（P0 Shot 18）：禁止行道树遮挡中石化加油站罐棚/价格塔与
 * 谷亭镇建设小学门楼。坐标由 `yutaiMicroScenes.ts` 实测 + audit Shot 18 机位反推：
 *  - 中石化 anchor ≈ (441.14, 602.26)，正面(+Z)朝南，罐棚檐口/`中国石化` 招牌在 z ≈ 611；
 *    Shot 18 相机 (424, 5.2, 630) → 注视点 (455, 4.5, 616) 的视线走廊穿过
 *    鱼新一路北侧人行道 z ∈ [614, 619]、x ∈ [424, 452]。
 *  - 建设小学 anchor ≈ (460.30, 634.39)，门楼面北，门楣招牌 z ≈ 634；相机沿
 *    南侧人行道 z ∈ [628, 634]、x ∈ [424, 460] 视入，前景南侧行道树必须清除。
 */
const STREET_TREE_SIGHTLINE_KEEPOUTS: ReadonlyArray<readonly [number, number, number, number]> = [
  // [minX, maxX, minZ, maxZ] — Sinopec forecourt + north sidewalk sight cone
  [424, 458, 606, 624],
  // School gatehouse + south sidewalk sight cone (camera ≈ (424..445, 625..635))
  [420, 470, 624, 642],
];

function isStreetTreeKeepout(x: number, z: number): boolean {
  for (let i = 0; i < STREET_TREE_SIGHTLINE_KEEPOUTS.length; i++) {
    const r = STREET_TREE_SIGHTLINE_KEEPOUTS[i]!;
    if (x >= r[0] && x <= r[1] && z >= r[2] && z <= r[3]) return true;
  }
  return false;
}

interface SidewalkFitOptions {
  clearance?: number;
  buildingMargin?: number;
  waterMargin?: number;
  coreMargin?: number;
  intersectionClear?: number;
  keepout?: boolean;
  forbidElevated?: boolean;
  /** 地标广场前场在 IR buildings 中呈整块占位，放置前场石球等时跳过建筑检查。 */
  ignoreBuilding?: boolean;
}

function fitsSidewalk(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  x: number,
  z: number,
  opts: SidewalkFitOptions = {},
): boolean {
  if (!ctx.insideCore(x, z, opts.coreMargin ?? 1)) return false;
  if (!ctx.roadClearanceAtLeast(x, z, 16, opts.clearance ?? 0.45)) return false;
  if (ctx.intersectionClearance(x, z) < 0.6) return false;
  if (ctx.waterContains(x, z, opts.waterMargin ?? 0.5)) return false;
  if (opts.ignoreBuilding !== true && ctx.insideBuilding(x, z, opts.buildingMargin ?? 0.4)) return false;
  const ic = opts.intersectionClear ?? 0;
  if (ic > 0 && ctx.nearIntersection(x, z, ic)) return false;
  if (opts.keepout !== false && isMicroSceneKeepout(x, z)) return false;
  if (opts.forbidElevated !== false && sampleY(x, z) > 0.03) return false;
  return true;
}

/** 人行横道周期站位（与 world/roadBuilder.ts 的 crosswalkPeriod / crosswalkOffset 对齐）。 */
function isCrosswalkStation(road: RoadInfo, s: number, halfSpan = 3.5): boolean {
  let period = 0;
  let offset = 0;
  if (road.profile === 'arterial_4lane') {
    period = 170;
    offset = 55;
  } else if (road.profile === 'old_town_commercial') {
    period = 130;
    offset = 35;
  }
  if (period <= 0) return false;
  const m = ((s - offset) % period + period) % period;
  return m <= halfSpan || m >= period - halfSpan;
}

// ---------------------------------------------------------------------------
// B. 路侧黄杨绿篱
// ---------------------------------------------------------------------------

function generateHedges(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  out: TreePlacement[],
  spots: SpotStore,
): void {
  const MAX_TOTAL_HEDGES = 152;
  const rng = mulberry32(0x917a5107);
  const tintPick = (): number =>
    HEDGE_TINTS[Math.floor(rng() * HEDGE_TINTS.length) % HEDGE_TINTS.length] ?? 0xffffff;

  // --- 1. 孝贤广场西 / 北 / 南外缘台地（广场顶面 y = 0.36） ---
  const plazaY = 0.36;
  const pushPlazaRun = (
    x0: number,
    z0: number,
    dirX: number,
    dirZ: number,
    modules: number,
  ): void => {
    const yaw = Math.atan2(-dirZ, dirX);
    for (let k = 0; k < modules; k++) {
      const off = (k - (modules - 1) * 0.5) * HEDGE_MODULE_LENGTH;
      const hx = x0 + dirX * off;
      const hz = z0 + dirZ * off;
      out.push({ x: hx, y: plazaY, z: hz, rotation: yaw, scale: 1, tint: tintPick() });
      reserveSpot(spots, hx, hz);
    }
  };
  // 西缘 x = 8.8（中轴台阶入口 z ∈ [-18, 18] 留空）
  for (const zc of [-46, -30, 30, 46]) {
    pushPlazaRun(8.8, zc, 0, zc < 0 ? 1 : -1, 4);
  }
  // 北缘 / 南缘 z = ∓55.2
  for (const zc of [-55.2, 55.2]) {
    pushPlazaRun(26, zc, 1, 0, 4);
    pushPlazaRun(60, zc, 1, 0, 4);
    pushPlazaRun(94, zc, 1, 0, 4);
  }

  // --- 2. 湖陵二路 / 孝贤大道两侧路缘后绿篱（连续 3–6 模块 + 步行缺口） ---
  const MOD = HEDGE_MODULE_LENGTH;
  for (const road of ctx.roads) {
    if (!/湖陵二路|孝贤大道/.test(road.name)) continue;
    const rngRoad = mulberry32(hashString32(`hedge:${road.id}`));
    const lateral = road.halfWidth + 1.1; // 0.9..1.3 m behind granite curb
    const isHuling2 = road.name.includes('湖陵二路');
    const end = road.poly.length - 5;
    for (let sideIdx = 0; sideIdx < 2; sideIdx++) {
      const side = sideIdx === 0 ? 1 : -1;
      let s = 6 + rngRoad() * 4;
      while (s + 3 * MOD <= end && out.length < MAX_TOTAL_HEDGES) {
        const modules = 3 + Math.floor(rngRoad() * 4);
        const runLen = modules * MOD;
        if (s + runLen > end) break;
        const run: TreePlacement[] = [];
        let ok = true;
        for (let k = 0; k < modules; k++) {
          const sd = s + (k + 0.5) * MOD;
          road.poly.sample(sd, _sample);
          const tx = _sample.tx;
          const tz = _sample.tz;
          const [hx, hz] = offsetFromSample(_sample, side, lateral);
          if (isHuling2 && !((hz >= -92 && hz <= 126) || (hz >= 278 && hz <= 424))) {
            ok = false;
            break;
          }
          if (
            !fitsSidewalk(ctx, sampleY, hx, hz, {
              clearance: 0.5,
              buildingMargin: 1.5,
              waterMargin: 0.4,
              intersectionClear: 16,
              coreMargin: 1.5,
              keepout: true,
              forbidElevated: true,
            })
          ) {
            ok = false;
            break;
          }
          if (isCrosswalkStation(road, sd, 3.5)) {
            ok = false;
            break;
          }
          if (!isSpotFree(spots, hx, hz, 1.4)) {
            ok = false;
            break;
          }
          run.push({
            x: hx,
            y: 0.15,
            z: hz,
            rotation: Math.atan2(-tz, tx),
            scale: 1,
            tint: tintPick(),
          });
        }
        if (ok && out.length + run.length <= MAX_TOTAL_HEDGES) {
          for (const pl of run) {
            out.push(pl);
            reserveSpot(spots, pl.x, pl.z);
          }
          s += runLen + 6.5 + rngRoad() * 4; // 6.5–10.5 m 步行缺口
        } else {
          s += 2.5;
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// C. 架空电线杆与下垂电缆
// ---------------------------------------------------------------------------

function isUtilityExcluded(
  x: number,
  z: number,
  sampleY: (x: number, z: number) => number,
): boolean {
  // 严格跳过 |x| < 18 && z < 80（孝贤广场前区 / 西支河桥北引道）
  if (Math.abs(x) < 18 && z < 80) return true;
  // 孝贤广场 frontage
  if (x >= 2 && x <= 118 && z >= -64 && z <= 64) return true;
  // 湖陵二路西支河桥 span 及引坡
  if (Math.hypot(x - 14.61, z - 197.47) < 96) return true;
  // 其他抬升桥面（centerline_y / bridge）也不立杆
  if (sampleY(x, z) > 0.03) return true;
  return false;
}

function generateUtilityPolylines(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
): Array<Array<[number, number]>> {
  const out: Array<Array<[number, number]>> = [];
  interface UtilitySpec {
    road: RoadInfo;
    side: number;
    xMin?: number;
    xMax?: number;
  }
  const specs: UtilitySpec[] = [];

  const southSideOf = (road: RoadInfo): number => {
    const pts = road.poly.pts;
    if (pts.length < 2) return 1;
    const a = pts[0]!;
    const b = pts[pts.length - 1]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const l = Math.hypot(dx, dz) || 1;
    const tx = dx / l;
    // 侧法向 nz = -side * tx；取 nz ≥ 0 的一侧（即 +Z 南侧人行道）
    return -tx >= 0 ? 1 : -1;
  };

  // 1. 鱼新一路（南侧人行道路缘，对应百度街景实际杆位）
  const yuxin = ctx.roadByName.get('鱼新一路');
  if (yuxin) specs.push({ road: yuxin, side: southSideOf(yuxin) });

  // 2. 古亭老街（可能存在多段）
  for (const r of ctx.roads) {
    if (r.name === '古亭老街') specs.push({ road: r, side: 1 });
  }

  // 3. 3–4 条老城 secondary / tertiary / street 街道：优先湖陵一路、鱼新二路，
  //    再补足老城支巷（living_street / tertiary）。
  const picked: RoadInfo[] = [];
  for (const name of ['湖陵一路', '鱼新二路']) {
    const r = ctx.roadByName.get(name);
    if (r && !picked.some((p) => p.id === r.id)) picked.push(r);
  }
  if (picked.length < 4) {
    const candidates = ctx.roads.filter((r) => {
      if (r.name === '鱼新一路' || r.name === '古亭老街') return false;
      if (/湖陵二路|孝贤大道/.test(r.name)) return false;
      if (picked.some((p) => p.id === r.id)) return false;
      if (r.isBridge || r.profile === 'riverside_trail_alley') return false;
      if (r.poly.length < 120) return false;
      if (
        !(
          r.roadClass === 'secondary' ||
          r.roadClass === 'tertiary' ||
          r.roadClass === 'street' ||
          r.roadClass === 'living_street'
        )
      ) {
        return false;
      }
      const mid = r.poly.sample(r.poly.length * 0.5, _sample);
      return mid.z > 150 && mid.z < 1000;
    });
    candidates.sort((a, b) => {
      const na = a.name ? 1 : 0;
      const nb = b.name ? 1 : 0;
      if (nb !== na) return nb - na;
      if (b.isOldTown !== a.isOldTown) return Number(b.isOldTown) - Number(a.isOldTown);
      return b.poly.length - a.poly.length || a.id.localeCompare(b.id);
    });
    for (const r of candidates) {
      if (picked.length >= 4) break;
      picked.push(r);
    }
  }
  for (const r of picked) {
    const spec: UtilitySpec = { road: r, side: 1 };
    if (r.name === '鱼新二路') {
      spec.xMin = -120;
      spec.xMax = 720;
    }
    specs.push(spec);
  }

  const POLE_SPACING = 26;
  const MIN_RUN_LEN = 24;
  for (const spec of specs) {
    const road = spec.road;
    const L = road.poly.length;
    if (L < 30) continue;
    const lateral = road.halfWidth + 0.65;
    const stationValid = (d: number): P2 | null => {
      road.poly.sample(d, _sample);
      const x = _sample.x + _sample.tz * spec.side * lateral;
      const z = _sample.z - _sample.tx * spec.side * lateral;
      if (spec.xMin !== undefined && x < spec.xMin) return null;
      if (spec.xMax !== undefined && x > spec.xMax) return null;
      if (!ctx.insideCore(x, z, 2)) return null;
      if (isUtilityExcluded(x, z, sampleY)) return null;
      if (isMicroSceneKeepout(x, z)) return null;
      if (isAlleyMicroSceneKeepout(x, z)) return null;
      if (isCrosswalkStation(road, d, 3.5)) return null;
      if (ctx.waterContains(x, z, 1.0)) return null;
      if (ctx.insideBuilding(x, z, 0.4)) return null;
      // 让位给交叉车行道 / 路口象限
      if (!ctx.roadClearanceAtLeast(x, z, 8, 0.25)) return null;
      if (ctx.nearIntersection(x, z, 9)) return null;
      if (ctx.intersectionClearance(x, z) < 1.0) return null;
      return [x, z];
    };

    let run: Array<[number, number]> = [];
    let prevD = -Infinity;
    const flush = (): void => {
      if (run.length >= 2) {
        let len = 0;
        for (let i = 1; i < run.length; i++) {
          len += Math.hypot(run[i]![0] - run[i - 1]![0], run[i]![1] - run[i - 1]![1]);
        }
        if (len >= MIN_RUN_LEN) out.push(run);
      }
      run = [];
    };
    let start = 4 + (hashString32(`util:${road.id}`) % 10);
    const camProj = projectToPolyline(SHOT13_CAMERA_X, SHOT13_CAMERA_Z, road.poly);
    if (camProj.dist < 10) {
      // Shot 13 机位恰好落在相邻两杆正中（±13 m）：整列电杆沿缘石错位约 9 m，
      // 把原本贴在镜头边缘的近景大杆移出；杆距仍为 26 m，线缆保持连续。
      const phase = ((start - camProj.s) % POLE_SPACING + POLE_SPACING) % POLE_SPACING;
      const shifted =
        ((start + (POLE_SPACING * 0.5 - phase)) % POLE_SPACING + POLE_SPACING) % POLE_SPACING;
      start = shifted < 4 ? shifted + POLE_SPACING : shifted;
    }
    for (let d = start; d <= L - 4; d += POLE_SPACING) {
      const p = stationValid(d);
      const mid =
        d + POLE_SPACING * 0.5 <= L - 4 ? stationValid(d + POLE_SPACING * 0.5) : null;
      if (p && mid) {
        if (run.length > 0 && d - prevD > POLE_SPACING * 1.8) flush();
        run.push(p);
        prevD = d;
      } else {
        flush();
        prevD = -Infinity;
      }
    }
    flush();
  }
  return out;
}

// ---------------------------------------------------------------------------
// D. 老头乐 & 共享电单车
// ---------------------------------------------------------------------------

function generateLaotoule(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  out: VehiclePlacement[],
  spots: SpotStore,
): void {
  const TARGET = 34;
  const rng = mulberry32(0x1a0701e);
  interface Plan {
    road: RoadInfo;
    spacing: number;
    lateralExtra: number;
    zMin?: number;
    xMin?: number;
    xMax?: number;
    maxAdd: number;
  }
  const plans: Plan[] = [];
  const yuxin = ctx.roadByName.get('鱼新一路');
  if (yuxin) plans.push({ road: yuxin, spacing: 70, lateralExtra: 2.6, maxAdd: 15 });
  const huling = ctx.roadByName.get('湖陵二路');
  if (huling) plans.push({ road: huling, spacing: 56, lateralExtra: 2.7, zMin: 286, maxAdd: 8 });
  const guting = ctx.roads.find((r) => r.name === '古亭老街' && r.poly.length > 400);
  if (guting) plans.push({ road: guting, spacing: 76, lateralExtra: 2.4, xMin: 60, xMax: 640, maxAdd: 6 });
  for (const name of ['湖陵一路', '鱼新二路']) {
    const r = ctx.roadByName.get(name);
    if (r && r.poly.length > 100) {
      plans.push({ road: r, spacing: 78, lateralExtra: 2.4, xMin: -40, xMax: 680, maxAdd: 6 });
    }
  }

  for (const plan of plans) {
    if (out.length >= TARGET) break;
    const road = plan.road;
    const planLimit = Math.min(TARGET, out.length + plan.maxAdd);
    const start = 24 + (hashString32(`laotoule:${road.id}`) % 26);
    let k = 0;
    for (let d = start; d <= road.poly.length - 12 && out.length < planLimit; d += plan.spacing, k++) {
      if (isCrosswalkStation(road, d, 3.5)) continue;
      const side = k % 2 === 0 ? 1 : -1;
      road.poly.sample(d, _sample);
      const tx = _sample.tx;
      const tz = _sample.tz;
      const lateral = road.halfWidth + plan.lateralExtra + rng() * 0.5;
      const [baseX, baseZ] = offsetFromSample(_sample, side, lateral);
      if (plan.zMin !== undefined && baseZ < plan.zMin) continue;
      if (plan.xMin !== undefined && baseX < plan.xMin) continue;
      if (plan.xMax !== undefined && baseX > plan.xMax) continue;
      const cluster = rng() < 0.35 ? 2 : 1;
      const yaw = yawFacingRoad(tx, tz, side, (rng() - 0.5) * 0.22);
      const placed: VehiclePlacement[] = [];
      for (let j = 0; j < cluster; j++) {
        const along = (j - (cluster - 1) * 0.5) * 2.0;
        const vx = baseX + tx * along + tz * side * (rng() - 0.5) * 0.25;
        const vz = baseZ + tz * along - tx * side * (rng() - 0.5) * 0.25;
        if (
          !fitsSidewalk(ctx, sampleY, vx, vz, {
            clearance: 1.0,
            buildingMargin: 0.9,
            waterMargin: 0.6,
            coreMargin: 2,
            intersectionClear: 16,
            keepout: true,
            forbidElevated: true,
          })
        ) {
          continue;
        }
        if (!isSpotFree(spots, vx, vz, 1.8)) continue;
        placed.push({
          x: vx,
          y: 0.15,
          z: vz,
          rotation: yaw,
          scale: 0.94 + rng() * 0.1,
          color:
            LAOTOULE_PAINTS[Math.floor(rng() * LAOTOULE_PAINTS.length) % LAOTOULE_PAINTS.length] ??
            0x2e8ed8,
        });
      }
      for (const pl of placed) {
        out.push(pl);
        reserveSpot(spots, pl.x, pl.z);
      }
    }
  }
}

function pushSharedBikeRow(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  out: VehiclePlacement[],
  spots: SpotStore,
  rng: () => number,
  anchorX: number,
  anchorZ: number,
  rowDirX: number,
  rowDirZ: number,
  yaw: number,
  count: number,
): void {
  const len = Math.hypot(rowDirX, rowDirZ) || 1;
  const rx = rowDirX / len;
  const rz = rowDirZ / len;
  const px = -rz;
  const pz = rx;
  const spacing = 0.88;
  const bikes: VehiclePlacement[] = [];
  for (let i = 0; i < count; i++) {
    const off = (i - (count - 1) * 0.5) * spacing + (rng() - 0.5) * 0.06;
    const bx = anchorX + rx * off + px * ((rng() - 0.5) * 0.12);
    const bz = anchorZ + rz * off + pz * ((rng() - 0.5) * 0.12);
    if (
      !fitsSidewalk(ctx, sampleY, bx, bz, {
        clearance: 0.55,
        buildingMargin: 0.35,
        waterMargin: 0.45,
        coreMargin: 1,
        intersectionClear: 0,
        keepout: true,
        forbidElevated: true,
      })
    ) {
      continue;
    }
    if (!isSpotFree(spots, bx, bz, 0.42)) continue;
    bikes.push({
      x: bx,
      y: 0.15,
      z: bz,
      rotation: yaw + (rng() - 0.5) * 0.07,
      scale: 0.95 + rng() * 0.1,
      color:
        SHARED_EBIKE_PAINTS[(i + Math.floor(rng() * 2)) % SHARED_EBIKE_PAINTS.length] ?? 0x2aa7ee,
    });
  }
  if (bikes.length < Math.max(3, count - 1)) return;
  for (const b of bikes) {
    out.push(b);
    reserveSpot(spots, b.x, b.z);
  }
}

function generateSharedEbikes(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  out: VehiclePlacement[],
  spots: SpotStore,
  busShelters: readonly FurniturePlacement[],
): void {
  const TARGET = 104;
  const rng = mulberry32(0x5ba2e5);
  const rowCount = (): number => 4 + Math.floor(rng() * 4); // 4–7 辆

  interface RowPlan {
    road: RoadInfo;
    spacing: number;
    lateralExtra: number;
    sideMode: number | 'east';
    zMin?: number;
    zMax?: number;
    xMin?: number;
    xMax?: number;
  }
  const plans: RowPlan[] = [];

  // 1. 孝贤广场东侧人行道（湖陵二路东侧，广场沿线 z ∈ [-52, 100]）
  const huling = ctx.roadByName.get('湖陵二路');
  if (huling) {
    plans.push({
      road: huling,
      spacing: 24,
      lateralExtra: 3.25,
      sideMode: 'east',
      zMin: -52,
      zMax: 100,
    });
  }
  // 2. 人民商场路段（鱼新一路两侧，避开微场景占位区）
  const yuxin = ctx.roadByName.get('鱼新一路');
  if (yuxin) {
    plans.push({
      road: yuxin,
      spacing: 26,
      lateralExtra: 3.2,
      sideMode: -1,
      xMin: 484,
      xMax: 536,
    });
    plans.push({
      road: yuxin,
      spacing: 30,
      lateralExtra: 3.2,
      sideMode: 1,
      xMin: 478,
      xMax: 700,
    });
  }

  const sectionCap = 54;
  for (const plan of plans) {
    if (out.length >= sectionCap) break;
    const road = plan.road;
    const start = 10 + (hashString32(`sharedbike:${road.id}`) % 14);
    for (let d = start; d <= road.poly.length - 8 && out.length < sectionCap; d += plan.spacing) {
      if (isCrosswalkStation(road, d, 3.5)) continue;
      road.poly.sample(d, _sample);
      const tx = _sample.tx;
      const tz = _sample.tz;
      let side: number;
      if (plan.sideMode === 'east') side = tz >= 0 ? 1 : -1;
      else side = plan.sideMode;
      const lateral = road.halfWidth + plan.lateralExtra;
      const [ax, az] = offsetFromSample(_sample, side, lateral);
      if (plan.zMin !== undefined && az < plan.zMin) continue;
      if (plan.zMax !== undefined && az > plan.zMax) continue;
      if (plan.xMin !== undefined && ax < plan.xMin) continue;
      if (plan.xMax !== undefined && ax > plan.xMax) continue;
      const yaw = yawFacingRoad(tx, tz, side);
      pushSharedBikeRow(ctx, sampleY, out, spots, rng, ax, az, tx, tz, yaw, rowCount());
    }
  }

  // 3. 公交候车亭旁整齐停车行（每亭优先一侧）
  if (out.length < TARGET - 32) {
    for (const sh of busShelters) {
      if (out.length >= 78) break;
      const rot = sh.rotation ?? 0;
      const rowX = Math.cos(rot);
      const rowZ = -Math.sin(rot);
      const faceX = Math.sin(rot);
      const faceZ = Math.cos(rot);
      for (const sideSign of [1, -1]) {
        if (out.length >= 78) break;
        // 整排车完全落在候车亭端部之外（亭体半长 2.25 m + 车行半长 + 间隙），
        // 避免车排与候车亭顶棚/立柱重叠。
        const rowN = rowCount();
        const shScale = sh.scale ?? 1;
        const rowHalf = ((rowN - 1) * 0.5) * 0.88 + 0.25;
        const alongOffset = 2.4 * shScale + rowHalf;
        const ax = sh.x + rowX * sideSign * alongOffset + faceX * 0.45;
        const az = sh.z + rowZ * sideSign * alongOffset + faceZ * 0.45;
        const before = out.length;
        pushSharedBikeRow(ctx, sampleY, out, spots, rng, ax, az, rowX, rowZ, rot, rowN);
        if (out.length > before) break;
      }
    }
  }

  // 4. 主要信号灯路口四角（退让路口 ≥ 14 m）
  if (out.length < TARGET - 12) {
    const signalInters = ctx.intersections
      .filter((it) => it.hasSignal || it.kind === 'signalized')
      .filter((it) => ctx.insideCore(it.x, it.z, 40))
      .sort((a, b) => {
        const da = Math.hypot(a.x - 300, a.z - 480);
        const db = Math.hypot(b.x - 300, b.z - 480);
        return da - db;
      })
      .slice(0, 6);
    let interIdx = 0;
    for (const inter of signalInters) {
      if (out.length >= TARGET) break;
      const roads = ctx.intersectionRoads(inter);
      if (roads.length === 0) continue;
      const road = roads[interIdx % roads.length]!;
      const proj = projectToPolyline(inter.x, inter.z, road.poly);
      if (proj.dist > road.halfWidth + 26) continue;
      const side = interIdx % 2 === 0 ? 1 : -1;
      const lateral = road.halfWidth + 3.15;
      for (const ds of [19, -19, 23, -23]) {
        if (out.length >= TARGET) break;
        const s = proj.s + ds;
        if (s < 8 || s > road.poly.length - 8) continue;
        if (isCrosswalkStation(road, s, 3.5)) continue;
        road.poly.sample(s, _sample);
        const tx = _sample.tx;
        const tz = _sample.tz;
        const [ax, az] = offsetFromSample(_sample, side, lateral);
        if (ctx.nearIntersection(ax, az, 14)) continue;
        const yaw = yawFacingRoad(tx, tz, side);
        const before = out.length;
        pushSharedBikeRow(ctx, sampleY, out, spots, rng, ax, az, tx, tz, yaw, rowCount());
        if (out.length > before) break;
      }
      interIdx++;
    }
  }
}

// ---------------------------------------------------------------------------
// E. 街角生活小件：垃圾斗 / 快递柜 / 早点水果摊 / 挡车石球
// ---------------------------------------------------------------------------

function generateDumpsters(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  out: FurniturePlacement[],
  spots: SpotStore,
): void {
  const TARGET = 40;
  const rng = mulberry32(0xd0a957e2);
  interface Plan {
    road: RoadInfo;
    spacing: number;
    xMin?: number;
    xMax?: number;
  }
  const plans: Plan[] = [];
  const yuxin = ctx.roadByName.get('鱼新一路');
  if (yuxin) plans.push({ road: yuxin, spacing: 46 });
  const guting = ctx.roads.find((r) => r.name === '古亭老街' && r.poly.length > 400);
  if (guting) plans.push({ road: guting, spacing: 46, xMin: 40, xMax: 720 });
  const huling1 = ctx.roadByName.get('湖陵一路');
  if (huling1) plans.push({ road: huling1, spacing: 52, xMin: 0, xMax: 700 });
  const yuxin2 = ctx.roadByName.get('鱼新二路');
  if (yuxin2) plans.push({ road: yuxin2, spacing: 60, xMin: 200, xMax: 760 });
  for (const r of ctx.roads) {
    if (plans.some((p) => p.road.id === r.id)) continue;
    if (
      r.profile === 'secondary_branch' &&
      r.poly.length >= 120 &&
      !r.isBridge &&
      (r.roadClass === 'living_street' || r.roadClass === 'tertiary' || r.roadClass === 'secondary')
    ) {
      const mid = r.poly.sample(r.poly.length * 0.5, _sample);
      if (mid.z > 250 && mid.z < 700 && mid.x > 0 && mid.x < 800) {
        plans.push({ road: r, spacing: 70, xMin: 0, xMax: 800 });
      }
    }
  }

  for (const plan of plans) {
    if (out.length >= TARGET) break;
    const road = plan.road;
    const sw = road.sidewalkWidth;
    const lateral = road.halfWidth + Math.max(1.3, Math.min(sw - 0.9, 4.2));
    const start = 16 + (hashString32(`dump:${road.id}`) % 22);
    let k = 0;
    for (let d = start; d <= road.poly.length - 10 && out.length < TARGET; d += plan.spacing, k++) {
      if (isCrosswalkStation(road, d, 3.5)) continue;
      const side = k % 2 === 0 ? 1 : -1;
      road.poly.sample(d, _sample);
      const tx = _sample.tx;
      const tz = _sample.tz;
      const [x, z] = offsetFromSample(_sample, side, lateral);
      if (plan.xMin !== undefined && x < plan.xMin) continue;
      if (plan.xMax !== undefined && x > plan.xMax) continue;
      if (
        !fitsSidewalk(ctx, sampleY, x, z, {
          clearance: 0.4,
          buildingMargin: 0.7,
          waterMargin: 0.5,
          coreMargin: 2,
          intersectionClear: 12,
          keepout: true,
          forbidElevated: true,
        })
      ) {
        continue;
      }
      if (!isSpotFree(spots, x, z, 2.0)) continue;
      out.push({
        x,
        y: 0.15,
        z,
        rotation: yawFacingRoad(tx, tz, side, (rng() - 0.5) * 0.12),
        scale: 0.96 + rng() * 0.08,
      });
      reserveSpot(spots, x, z);
    }
  }
}

function generateCourierLockers(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  out: FurniturePlacement[],
  spots: SpotStore,
): void {
  const TARGET = 18;
  const rng = mulberry32(0xc0a71e2);
  interface Plan {
    road: RoadInfo;
    spacing: number;
    xMin?: number;
    xMax?: number;
  }
  const plans: Plan[] = [];
  const yuxin = ctx.roadByName.get('鱼新一路');
  if (yuxin) plans.push({ road: yuxin, spacing: 138 });
  for (const r of ctx.roads) {
    if (plans.some((p) => p.road.id === r.id)) continue;
    if (!/湖陵二路|湖陵一路|古亭老街|鱼新二路/.test(r.name)) continue;
    if (r.poly.length <= 140) continue;
    const plan: Plan = { road: r, spacing: 150 };
    if (r.name === '鱼新二路' || r.name === '古亭老街') {
      plan.xMin = 20;
      plan.xMax = 720;
    }
    plans.push(plan);
  }

  for (const plan of plans) {
    if (out.length >= TARGET) break;
    const road = plan.road;
    const lateral = road.halfWidth + 2.4;
    const start = 30 + (hashString32(`locker:${road.id}`) % 50);
    let k = 0;
    for (let d = start; d <= road.poly.length - 16 && out.length < TARGET; d += plan.spacing, k++) {
      if (isCrosswalkStation(road, d, 3.5)) continue;
      const side = k % 2 === 0 ? 1 : -1;
      road.poly.sample(d, _sample);
      const tx = _sample.tx;
      const tz = _sample.tz;
      const [x, z] = offsetFromSample(_sample, side, lateral);
      if (plan.xMin !== undefined && x < plan.xMin) continue;
      if (plan.xMax !== undefined && x > plan.xMax) continue;
      if (
        !fitsSidewalk(ctx, sampleY, x, z, {
          clearance: 0.5,
          buildingMargin: 0.5,
          waterMargin: 0.5,
          coreMargin: 2,
          intersectionClear: 14,
          keepout: true,
          forbidElevated: true,
        })
      ) {
        continue;
      }
      if (!isSpotFree(spots, x, z, 1.8)) continue;
      out.push({
        x,
        y: 0.15,
        z,
        rotation: yawFacingRoad(tx, tz, side, (rng() - 0.5) * 0.06),
        scale: 0.98 + rng() * 0.06,
      });
      reserveSpot(spots, x, z);
    }
  }
}

function generateVendorStalls(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  out: FurniturePlacement[],
  spots: SpotStore,
): void {
  const TARGET = 14;
  const rng = mulberry32(0x57a115);
  const plazaY = 0.36;

  // 1. 孝贤广场外缘台地（西侧两处 + 南缘一处，面朝广场 / 湖陵二路）
  const plazaCandidates: Array<{ x: number; z: number; rotation: number }> = [
    { x: 10.6, z: -38, rotation: Math.atan2(-1, 0) },
    { x: 10.6, z: 38, rotation: Math.atan2(-1, 0) },
    { x: 70, z: 50.5, rotation: 0 },
  ];
  for (const c of plazaCandidates) {
    if (out.length >= TARGET) break;
    if (ctx.intersectionClearance(c.x, c.z) < 1.2) continue;
    if (!isSpotFree(spots, c.x, c.z, 2.2)) continue;
    out.push({ x: c.x, y: plazaY, z: c.z, rotation: c.rotation, scale: 1 });
    reserveSpot(spots, c.x, c.z);
  }

  // 2. 宽人行道（主干道 / 老城商业街）沿街早点与水果摊
  interface Plan {
    road: RoadInfo;
    spacing: number;
    zMin?: number;
    zMax?: number;
    xMin?: number;
    xMax?: number;
  }
  const plans: Plan[] = [];
  for (const r of ctx.roads) {
    if (r.profile !== 'arterial_4lane' && r.profile !== 'old_town_commercial') continue;
    if (!/湖陵二路|湖陵一路|古亭老街|鱼新一路|孝贤大道/.test(r.name)) continue;
    if (r.name.includes('湖陵二路')) {
      plans.push({ road: r, spacing: 128, zMin: -90, zMax: 680 });
    } else if (r.name.includes('古亭老街')) {
      plans.push({ road: r, spacing: 132, xMin: 30, xMax: 720 });
    } else if (r.name.includes('湖陵一路')) {
      plans.push({ road: r, spacing: 140, zMin: 200, zMax: 900 });
    } else {
      plans.push({ road: r, spacing: 150 });
    }
  }

  for (const plan of plans) {
    if (out.length >= TARGET) break;
    const road = plan.road;
    const lateral = road.halfWidth + 2.55;
    const start = 26 + (hashString32(`stall:${road.id}`) % 40);
    let k = 0;
    for (let d = start; d <= road.poly.length - 14 && out.length < TARGET; d += plan.spacing, k++) {
      if (isCrosswalkStation(road, d, 3.5)) continue;
      const side = k % 2 === 0 ? 1 : -1;
      road.poly.sample(d, _sample);
      const tx = _sample.tx;
      const tz = _sample.tz;
      const [x, z] = offsetFromSample(_sample, side, lateral);
      if (plan.zMin !== undefined && z < plan.zMin) continue;
      if (plan.zMax !== undefined && z > plan.zMax) continue;
      if (plan.xMin !== undefined && x < plan.xMin) continue;
      if (plan.xMax !== undefined && x > plan.xMax) continue;
      if (
        !fitsSidewalk(ctx, sampleY, x, z, {
          clearance: 0.9,
          buildingMargin: 1.0,
          waterMargin: 0.7,
          coreMargin: 2,
          intersectionClear: 14,
          keepout: true,
          forbidElevated: true,
        })
      ) {
        continue;
      }
      if (!isSpotFree(spots, x, z, 2.2)) continue;
      out.push({
        x,
        y: 0.15,
        z,
        rotation: yawFacingRoad(tx, tz, side, (rng() - 0.5) * 0.1),
        scale: 0.97 + rng() * 0.07,
      });
      reserveSpot(spots, x, z);
    }
  }
}

function generateStoneBollards(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  out: FurniturePlacement[],
  spots: SpotStore,
): void {
  const MAX_BOLLARDS = 80;
  const rng = mulberry32(0xb011a4d);
  const push = (x: number, z: number, y: number): void => {
    if (out.length >= MAX_BOLLARDS) return;
    if (!fitsSidewalk(ctx, sampleY, x, z, {
      clearance: 0.3,
      buildingMargin: 0.2,
      waterMargin: 0.4,
      coreMargin: 2,
      keepout: true,
      forbidElevated: true,
      ignoreBuilding: true,
    })) {
      return;
    }
    if (!isSpotFree(spots, x, z, 0.9)) return;
    out.push({ x, y, z, rotation: rng() * Math.PI * 2, scale: 0.95 + rng() * 0.08 });
    reserveSpot(spots, x, z);
  };

  // 1. 孝贤广场西缘入口（中轴台阶两侧，x ≈ 8.2，y = 0.36）
  for (let z = -16; z <= 16.01; z += 4.6) push(8.2, z, 0.36);
  // 2. 孝贤广场北 / 南外缘（z = ±56.8，y = 0.36）
  for (let x = 18; x <= 102.01; x += 7) {
    push(x, -56.8, 0.36);
    push(x, 56.8, 0.36);
  }
  // 3. 人民商场 forecourt curb（广场北缘 z ≈ 708.6，y = 0.12，避开中轴入口）
  for (let x = 434; x <= 526.01; x += 7.6) {
    if (Math.abs(x - 480.18) < 9) continue;
    push(x, 708.6, 0.12);
  }
  // 4. 市民中心南入口（铺装南缘 z ≈ -1112.0，y = 0.12，中轴入口留空）
  for (const dx of [-44, -38, -32, -26, -18, -12, 12, 18, 26, 32, 38, 44]) {
    push(30.49 + dx, -1112.0, 0.12);
  }
  // 5. 县政府南入口（铺装南缘 z ≈ -824.2，y = 0.12，中轴入口留空）
  for (const dx of [-46, -38, -30, -22, -14, 14, 22, 30, 38, 46]) {
    push(28.62 + dx, -824.2, 0.12);
  }
  // 6. 兜底：若上述点位被占位/水体滤掉过多，沿孝贤广场南缘补齐
  if (out.length < 50) {
    for (let x = 14; x <= 106.01 && out.length < 56; x += 6.2) {
      push(x, 57.2, 0.36);
    }
  }
}

// ---------------------------------------------------------------------------
// F. 公园地块 & 裸河岸自然绿化补植（法桐 / 垂柳 / 修剪绿篱 / 公园长椅）
// ---------------------------------------------------------------------------

class ProximityIndex {
  private readonly cell: number;
  private readonly cells = new Map<number, Spot[]>();

  constructor(cell = 10) {
    this.cell = cell;
  }

  add(x: number, z: number): void {
    const key = cellKey(Math.floor(x / this.cell), Math.floor(z / this.cell));
    let list = this.cells.get(key);
    if (!list) {
      list = [];
      this.cells.set(key, list);
    }
    list.push([x, z]);
  }

  hasNear(x: number, z: number, radius: number): boolean {
    if (radius <= 0) return false;
    const cs = this.cell;
    const r2 = radius * radius;
    const x0 = Math.floor((x - radius) / cs);
    const x1 = Math.floor((x + radius) / cs);
    const z0 = Math.floor((z - radius) / cs);
    const z1 = Math.floor((z + radius) / cs);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this.cells.get(cellKey(cx, cz));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const s = list[i]!;
          const dx = s[0] - x;
          const dz = s[1] - z;
          if (dx * dx + dz * dz < r2) return true;
        }
      }
    }
    return false;
  }
}

/** 在候选簇心中按「最远点采样」挑选均匀分散的簇心。 */
function selectSpreadCenters(
  candidates: readonly { x: number; z: number }[],
  count: number,
  seed: number,
): Array<{ x: number; z: number }> {
  if (candidates.length <= count) return candidates.map((c) => ({ x: c.x, z: c.z }));
  const used = new Uint8Array(candidates.length);
  const picked: Array<{ x: number; z: number }> = [];
  const startIdx = Math.abs(seed) % candidates.length;
  used[startIdx] = 1;
  picked.push({ x: candidates[startIdx]!.x, z: candidates[startIdx]!.z });
  while (picked.length < count) {
    let bestIdx = -1;
    let bestScore = -1;
    for (let i = 0; i < candidates.length; i++) {
      if (used[i]) continue;
      const c = candidates[i]!;
      let minD = Infinity;
      for (let j = 0; j < picked.length; j++) {
        const p = picked[j]!;
        const d = Math.hypot(c.x - p.x, c.z - p.z);
        if (d < minD) minD = d;
      }
      const score = minD + (hashString32(`${i}:${seed}`) % 100) * 0.001;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    used[bestIdx] = 1;
    const chosen = candidates[bestIdx]!;
    picked.push({ x: chosen.x, z: chosen.z });
  }
  return picked;
}

/** 添加一个带顶点色的 AABB（公园长椅局部几何构建用）。 */
function pushColoredBox(
  pos: number[],
  nor: number[],
  col: number[],
  uv: number[],
  idx: number[],
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  color: THREE.Color,
): void {
  const x0 = cx - sx * 0.5;
  const x1 = cx + sx * 0.5;
  const y0 = cy - sy * 0.5;
  const y1 = cy + sy * 0.5;
  const z0 = cz - sz * 0.5;
  const z1 = cz + sz * 0.5;
  const r = color.r;
  const g = color.g;
  const b = color.b;
  const pushFace = (
    pts: [[number, number, number], [number, number, number], [number, number, number], [number, number, number]],
    nx: number,
    ny: number,
    nz: number,
  ): void => {
    const base = pos.length / 3;
    for (let i = 0; i < 4; i++) {
      const p = pts[i]!;
      pos.push(p[0], p[1], p[2]);
      nor.push(nx, ny, nz);
      col.push(r, g, b);
      uv.push(0, 0);
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };
  pushFace(
    [
      [x1, y0, z1],
      [x1, y0, z0],
      [x1, y1, z0],
      [x1, y1, z1],
    ],
    1,
    0,
    0,
  );
  pushFace(
    [
      [x0, y0, z0],
      [x0, y0, z1],
      [x0, y1, z1],
      [x0, y1, z0],
    ],
    -1,
    0,
    0,
  );
  pushFace(
    [
      [x0, y1, z1],
      [x1, y1, z1],
      [x1, y1, z0],
      [x0, y1, z0],
    ],
    0,
    1,
    0,
  );
  pushFace(
    [
      [x0, y0, z0],
      [x1, y0, z0],
      [x1, y0, z1],
      [x0, y0, z1],
    ],
    0,
    -1,
    0,
  );
  pushFace(
    [
      [x0, y0, z1],
      [x1, y0, z1],
      [x1, y1, z1],
      [x0, y1, z1],
    ],
    0,
    0,
    1,
  );
  pushFace(
    [
      [x1, y0, z0],
      [x0, y0, z0],
      [x0, y1, z0],
      [x1, y1, z0],
    ],
    0,
    0,
    -1,
  );
}

/**
 * 公园实木条板长椅（与候车亭长椅同风格：木条板 + 深色金属骨架，本地 +Z 为面朝方向）。
 * 所有长椅合并为 1 个 InstancedMesh（共享 getFurnitureMaterial 顶点色材质）。
 */
function buildParkBenchKit(): FurnitureKit {
  const wood = new THREE.Color(0x9e7f57);
  const woodAlt = new THREE.Color(0x8e7050);
  const metal = new THREE.Color(0x3f4d46);
  const pos: number[] = [];
  const nor: number[] = [];
  const col: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const addBox = (
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    c: THREE.Color,
  ): void => {
    pushColoredBox(pos, nor, col, uv, idx, cx, cy, cz, sx, sy, sz, c);
  };
  // 座面三根木条板
  for (let i = 0; i < 3; i++) {
    addBox(0, 0.45, -0.15 + i * 0.15, 1.8, 0.055, 0.125, i % 2 === 0 ? wood : woodAlt);
  }
  // 靠背两根木条板
  addBox(0, 0.72, -0.3, 1.8, 0.13, 0.055, wood);
  addBox(0, 0.88, -0.3, 1.8, 0.13, 0.055, woodAlt);
  // 金属支腿 / 座梁 / 靠背立杆
  for (const px of [-0.72, 0.72]) {
    addBox(px, 0.22, 0.1, 0.07, 0.44, 0.07, metal);
    addBox(px, 0.22, -0.16, 0.07, 0.44, 0.07, metal);
    addBox(px, 0.47, -0.03, 0.06, 0.055, 0.56, metal);
    addBox(px, 0.66, -0.3, 0.06, 0.62, 0.06, metal);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geometry.setIndex(idx);
  geometry.computeBoundingSphere();
  return {
    geometry,
    material: getFurnitureMaterial(),
    triangles: idx.length / 3,
  };
}

/** 老城巷弄墙边生活角：矮桌 + 两只马扎 + 陶盆绿植 + 菜筐（本地 +Z 朝向巷心）。 */
function buildAlleyVignetteKit(): FurnitureKit {
  const wood = new THREE.Color(0x9e7f57);
  const woodDark = new THREE.Color(0x866a48);
  const metal = new THREE.Color(0x4b4f52);
  const terracotta = new THREE.Color(0xa65a3c);
  const terracottaDark = new THREE.Color(0x8a4630);
  const soil = new THREE.Color(0x4a3a2a);
  const leaf = new THREE.Color(0x4e7a3f);
  const leafLight = new THREE.Color(0x639050);
  const crate = new THREE.Color(0x8a6a42);
  const crateDark = new THREE.Color(0x6f5333);
  const ceramic = new THREE.Color(0xe6e0d2);
  const produceRed = new THREE.Color(0xc23a2d);
  const produceYellow = new THREE.Color(0xd9a13a);
  const produceGreen = new THREE.Color(0x5f8a3c);
  const pos: number[] = [];
  const nor: number[] = [];
  const col: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const addBox = (
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    c: THREE.Color,
  ): void => {
    pushColoredBox(pos, nor, col, uv, idx, cx, cy, cz, sx, sy, sz, c);
  };

  // --- 陶盆绿植（x=-0.86, z=-0.14） ---
  addBox(-0.86, 0.17, -0.14, 0.34, 0.34, 0.34, terracotta);
  addBox(-0.86, 0.36, -0.14, 0.4, 0.05, 0.4, terracottaDark);
  addBox(-0.86, 0.39, -0.14, 0.3, 0.02, 0.3, soil);
  addBox(-0.86, 0.54, -0.14, 0.34, 0.28, 0.34, leaf);
  addBox(-0.86, 0.74, -0.14, 0.24, 0.16, 0.24, leafLight);
  addBox(-0.96, 0.84, -0.18, 0.09, 0.08, 0.09, produceRed);
  addBox(-0.78, 0.83, -0.1, 0.08, 0.07, 0.08, produceYellow);

  // --- 矮桌（x=-0.06, z=-0.10）：桌面 + 四条桌腿 + 陶瓷碗碟 ---
  addBox(-0.06, 0.7, -0.1, 0.46, 0.045, 0.46, wood);
  for (const lx of [-0.25, 0.13]) {
    for (const lz of [-0.29, 0.09]) {
      addBox(lx, 0.345, lz, 0.045, 0.69, 0.045, woodDark);
    }
  }
  addBox(-0.06, 0.748, -0.1, 0.13, 0.05, 0.13, ceramic);
  addBox(0.05, 0.744, -0.17, 0.055, 0.04, 0.055, ceramic);
  addBox(-0.15, 0.744, -0.02, 0.055, 0.04, 0.055, produceYellow);

  // --- 两只马扎/木凳（x=-0.46 / 0.32, z=-0.01） ---
  for (const sx of [-0.46, 0.32]) {
    addBox(sx, 0.45, -0.01, 0.24, 0.04, 0.24, wood);
    for (const lx of [-0.09, 0.09]) {
      for (const lz of [-0.09, 0.09]) {
        addBox(sx + lx, 0.22, -0.01 + lz, 0.035, 0.43, 0.035, metal);
      }
    }
  }

  // --- 菜筐 + 时令果蔬（x=0.7, z=-0.12） ---
  addBox(0.7, 0.15, -0.12, 0.32, 0.3, 0.3, crate);
  addBox(0.7, 0.31, -0.12, 0.34, 0.035, 0.32, crateDark);
  addBox(0.62, 0.37, -0.12, 0.09, 0.08, 0.09, produceRed);
  addBox(0.7, 0.375, -0.15, 0.09, 0.09, 0.09, produceGreen);
  addBox(0.78, 0.37, -0.09, 0.08, 0.08, 0.08, produceYellow);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geometry.setIndex(idx);
  geometry.computeBoundingSphere();
  return {
    geometry,
    material: getFurnitureMaterial(),
    triangles: idx.length / 3,
  };
}

/** 尝试在 (cx,cz) 沿 (dirX,dirZ) 铺设一段连续修剪绿篱（全有或全无）。 */
function tryAddHedgeRun(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  out: LivingTownPlacements,
  treeIndex: ProximityIndex,
  hedgeIndex: ProximityIndex,
  cx: number,
  cz: number,
  dirX: number,
  dirZ: number,
  modules: number,
  groundY: number,
  fit: PropFitOptions,
  rng: () => number,
  maxTotal: number,
): number {
  if (modules <= 0 || out.hedges.length >= maxTotal) return 0;
  if (out.hedges.length + modules > maxTotal) return 0;
  const len = Math.hypot(dirX, dirZ) || 1;
  const dx = dirX / len;
  const dz = dirZ / len;
  const yaw = Math.atan2(-dz, dx);
  const run: TreePlacement[] = [];
  for (let k = 0; k < modules; k++) {
    const off = (k - (modules - 1) * 0.5) * HEDGE_MODULE_LENGTH;
    const hx = cx + dx * off;
    const hz = cz + dz * off;
    if (!fitsProp(ctx, sampleY, hx, hz, fit)) return 0;
    if (treeIndex.hasNear(hx, hz, 1.6)) return 0;
    if (hedgeIndex.hasNear(hx, hz, 2.2)) return 0;
    const tint = HEDGE_TINTS[Math.floor(rng() * HEDGE_TINTS.length) % HEDGE_TINTS.length] ?? 0xffffff;
    run.push({ x: hx, y: groundY, z: hz, rotation: yaw, scale: 1, tint });
  }
  for (const pl of run) {
    out.hedges.push(pl);
    hedgeIndex.add(pl.x, pl.z);
  }
  return run.length;
}

/** 尝试放置一张公园长椅，本地 +Z 朝向 (faceX,faceZ)。 */
function tryAddParkBench(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  out: LivingTownPlacements,
  benchSpots: Spot[],
  treeIndex: ProximityIndex,
  hedgeIndex: ProximityIndex,
  x: number,
  z: number,
  faceX: number,
  faceZ: number,
  groundY: number,
  fit: PropFitOptions,
  maxTotal: number,
): boolean {
  if (out.parkBenches.length >= maxTotal) return false;
  if (!fitsProp(ctx, sampleY, x, z, fit)) return false;
  if (treeIndex.hasNear(x, z, 1.5)) return false;
  if (hedgeIndex.hasNear(x, z, 1.25)) return false;
  if (!isSpotFree(benchSpots, x, z, 3.4)) return false;
  const yaw = Math.atan2(faceX, faceZ);
  out.parkBenches.push({ x, z, y: groundY, rotation: yaw, scale: 1 });
  reserveSpot(benchSpots, x, z);
  return true;
}

function generateParkAndRiverbankScatter(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  collected: CollectedProps,
  out: LivingTownPlacements,
): void {
  const treeIndex = new ProximityIndex(12);
  for (const t of collected.platanus) treeIndex.add(t.x, t.z);
  for (const t of collected.willow) treeIndex.add(t.x, t.z);
  for (const t of collected.poplar) treeIndex.add(t.x, t.z);
  const hedgeIndex = new ProximityIndex(6);
  for (const h of out.hedges) hedgeIndex.add(h.x, h.z);
  const benchSpots: Spot[] = [];
  const initialHedges = out.hedges.length;
  const parkHedgeLimit = initialHedges + MAX_PARK_HEDGE_MODULES;
  const riverHedgeLimit = parkHedgeLimit + MAX_RIVERBANK_HEDGE_MODULES;

  // ---------- 1. 公园地块：法桐 / 垂柳自然簇 + 修剪绿篱 + 长椅 ----------
  let parkTreeCount = 0;
  const parkBlocks = [...ctx.parkBlocks].sort(
    (a, b) => b.area - a.area || a.id.localeCompare(b.id),
  );
  for (const block of parkBlocks) {
    if (parkTreeCount >= MAX_PARK_TREES) break;
    if (block.area < 500) continue;
    const clusterBudget = clamp(Math.round(block.area / 2600), 1, 16);
    const spacing = 22;
    const candidates: Array<{ x: number; z: number }> = [];
    for (let gx = Math.floor(block.minX / spacing); gx <= Math.ceil(block.maxX / spacing); gx++) {
      for (let gz = Math.floor(block.minZ / spacing); gz <= Math.ceil(block.maxZ / spacing); gz++) {
        const h = hashString32(`park:${block.id}:${gx}:${gz}`);
        const jx = ((h & 0xff) / 255) * 0.7 + 0.15;
        const jz = (((h >>> 8) & 0xff) / 255) * 0.7 + 0.15;
        const x = (gx + jx) * spacing;
        const z = (gz + jz) * spacing;
        if (x < block.minX || x > block.maxX || z < block.minZ || z > block.maxZ) continue;
        if (!pointInRing(x, z, block.polygon)) continue;
        let inHole = false;
        for (const hole of block.holes) {
          if (pointInRing(x, z, hole)) {
            inHole = true;
            break;
          }
        }
        if (inHole) continue;
        if (
          !fitsProp(ctx, sampleY, x, z, {
            roadClear: 3.0,
            interClear: 4.0,
            waterMargin: 2.4,
            buildingMargin: 2.0,
            coreMargin: 3,
            landmarkMargin: 2.5,
            ignoreKeepout: false,
            ignoreElevated: false,
          })
        ) {
          continue;
        }
        candidates.push({ x, z });
      }
    }
    if (candidates.length === 0) continue;
    const centers = selectSpreadCenters(candidates, clusterBudget, hashString32(`pcs:${block.id}`));
    for (const center of centers) {
      if (parkTreeCount >= MAX_PARK_TREES) break;
      const localRng = mulberry32(
        hashString32(`pcl:${block.id}:${Math.round(center.x)}:${Math.round(center.z)}`),
      );
      const nearWater = ctx.waterContains(center.x, center.z, 42);
      const wantWillow = nearWater && localRng() < 0.35;
      const clusterSpots: Spot[] = [];
      const treeCount = 2 + Math.floor(localRng() * 3); // 2..4
      for (let k = 0; k < treeCount && parkTreeCount < MAX_PARK_TREES; k++) {
        for (let attempt = 0; attempt < 10; attempt++) {
          const ang = localRng() * Math.PI * 2;
          const rad = 1.3 + localRng() * 5.2;
          const tx = center.x + Math.cos(ang) * rad;
          const tz = center.z + Math.sin(ang) * rad;
          if (!pointInRing(tx, tz, block.polygon)) continue;
          let inHole = false;
          for (const hole of block.holes) {
            if (pointInRing(tx, tz, hole)) {
              inHole = true;
              break;
            }
          }
          if (inHole) continue;
          if (
            !fitsProp(ctx, sampleY, tx, tz, {
              roadClear: 2.6,
              interClear: 3.6,
              waterMargin: 2.0,
              buildingMargin: 1.8,
              coreMargin: 2.5,
              landmarkMargin: 1.8,
              ignoreKeepout: false,
              ignoreElevated: false,
            })
          ) {
            continue;
          }
          if (treeIndex.hasNear(tx, tz, 4.4)) continue;
          if (!isSpotFree(clusterSpots, tx, tz, 2.8)) continue;
          const useWillow = wantWillow || (nearWater && localRng() < 0.2);
          const rotation = localRng() * Math.PI * 2;
          const scale = useWillow ? 0.92 + localRng() * 0.36 : 0.88 + localRng() * 0.4;
          const tint =
            TREE_TINTS[Math.floor(localRng() * TREE_TINTS.length) % TREE_TINTS.length] ?? 0xffffff;
          if (useWillow) {
            collected.willow.push({ x: tx, y: 0.15, z: tz, rotation, scale, tint });
          } else {
            collected.platanus.push({ x: tx, y: 0.15, z: tz, rotation, scale, tint });
          }
          treeIndex.add(tx, tz);
          reserveSpot(clusterSpots, tx, tz);
          parkTreeCount++;
          break;
        }
      }
      // 修剪绿篱短段
      if (localRng() < 0.42 && out.hedges.length < parkHedgeLimit) {
        const hAng = localRng() * Math.PI * 2;
        const offAng = localRng() * Math.PI * 2;
        const offR = 5.6 + localRng() * 2.6;
        const hx = center.x + Math.cos(offAng) * offR;
        const hz = center.z + Math.sin(offAng) * offR;
        tryAddHedgeRun(
          ctx,
          sampleY,
          out,
          treeIndex,
          hedgeIndex,
          hx,
          hz,
          Math.cos(hAng),
          Math.sin(hAng),
          2 + Math.floor(localRng() * 3),
          PARK_GROUND_Y,
          {
            roadClear: 2.2,
            interClear: 3.2,
            waterMargin: 1.6,
            buildingMargin: 1.5,
            coreMargin: 2.5,
            landmarkMargin: 1.6,
            ignoreKeepout: false,
            ignoreElevated: false,
          },
          localRng,
          parkHedgeLimit,
        );
      }
      // 公园长椅（面向簇心，多次尝试寻找不压树的落点）
      if (localRng() < 0.55 && out.parkBenches.length < MAX_PARK_BENCHES) {
        for (let attempt = 0; attempt < 6; attempt++) {
          const bAng = localRng() * Math.PI * 2;
          const bR = 4.8 + localRng() * 3.0;
          const bx = center.x + Math.cos(bAng) * bR;
          const bz = center.z + Math.sin(bAng) * bR;
          const fx = center.x - bx;
          const fz = center.z - bz;
          const fl = Math.hypot(fx, fz) || 1;
          if (
            tryAddParkBench(
              ctx,
              sampleY,
              out,
              benchSpots,
              treeIndex,
              hedgeIndex,
              bx,
              bz,
              fx / fl,
              fz / fl,
              PARK_GROUND_Y,
              {
                roadClear: 2.0,
                interClear: 3.0,
                waterMargin: 1.4,
                buildingMargin: 1.3,
                coreMargin: 2.5,
                landmarkMargin: 1.5,
                ignoreKeepout: false,
                ignoreElevated: false,
              },
              MAX_PARK_BENCHES,
            )
          ) {
            break;
          }
        }
      }
    }
  }

  // ---------- 2. 河岸裸段：垂柳 + 法桐后排 + 修剪绿篱 + 临河长椅 ----------
  let riverWillowCount = 0;
  let riverPlatanusCount = 0;
  let riverBenchCount = 0;
  for (const water of ctx.waters) {
    if (!water.hasEmbankment) continue;
    const outer = water.polygonOuter;
    if (!outer || outer.length < 3) continue;
    const poly = new Polyline(outer, true);
    if (poly.length < 60) continue;
    const spacing = 11.5;
    let station = 0;
    for (let d = 2.5; d < poly.length; d += spacing, station++) {
      if (
        riverWillowCount >= MAX_RIVERBANK_WILLOWS &&
        riverPlatanusCount >= MAX_RIVERBANK_PLATANUS
      ) {
        break;
      }
      poly.sample(d, _sample);
      const tx = _sample.tx;
      const tz = _sample.tz;
      let nx = tz;
      let nz = -tx;
      if (pointInRing(_sample.x + nx * 0.8, _sample.z + nz * 0.8, outer)) {
        nx = -nx;
        nz = -nz;
      }
      const stationRng = mulberry32(
        hashString32(`rb:${water.id}:${station}:${Math.round(_sample.x)}:${Math.round(_sample.z)}`),
      );
      const off = 3.1 + stationRng() * 1.4;
      const wx = _sample.x + nx * off;
      const wz = _sample.z + nz * off;
      if (
        riverWillowCount < MAX_RIVERBANK_WILLOWS &&
        !treeIndex.hasNear(wx, wz, 8.6) &&
        fitsProp(ctx, sampleY, wx, wz, {
          roadClear: 2.2,
          interClear: 2.5,
          waterMargin: 2.0,
          buildingMargin: 1.8,
          coreMargin: 5,
          landmarkMargin: 2.0,
          ignoreKeepout: false,
          ignoreElevated: false,
        })
      ) {
        const rotation = stationRng() * Math.PI * 2;
        const scale = 0.9 + stationRng() * 0.36;
        const tint =
          TREE_TINTS[Math.floor(stationRng() * TREE_TINTS.length) % TREE_TINTS.length] ?? 0xffffff;
        collected.willow.push({ x: wx, y: 0.15, z: wz, rotation, scale, tint });
        treeIndex.add(wx, wz);
        riverWillowCount++;
        // 河岸绿篱短段
        if (station % 6 === 3 && out.hedges.length < riverHedgeLimit) {
          const hOff = 6.2 + stationRng() * 1.2;
          const hx = _sample.x + nx * hOff;
          const hz = _sample.z + nz * hOff;
          tryAddHedgeRun(
            ctx,
            sampleY,
            out,
            treeIndex,
            hedgeIndex,
            hx,
            hz,
            tx,
            tz,
            2 + Math.floor(stationRng() * 2),
            0.15,
            {
              roadClear: 2.0,
              interClear: 2.5,
              waterMargin: 4.5,
              buildingMargin: 1.5,
              coreMargin: 5,
              landmarkMargin: 2.0,
              ignoreKeepout: false,
              ignoreElevated: false,
            },
            stationRng,
            riverHedgeLimit,
          );
        }
        // 临河长椅（面向河水）
        if (station % 8 === 5 && riverBenchCount < MAX_RIVERBANK_BENCHES) {
          const bOff = 6.3 + stationRng() * 0.8;
          const bx = _sample.x + nx * bOff;
          const bz = _sample.z + nz * bOff;
          if (
            tryAddParkBench(
              ctx,
              sampleY,
              out,
              benchSpots,
              treeIndex,
              hedgeIndex,
              bx,
              bz,
              -nx,
              -nz,
              0.15,
              {
                roadClear: 1.8,
                interClear: 2.2,
                waterMargin: 5.2,
                buildingMargin: 1.3,
                coreMargin: 5,
                landmarkMargin: 2.0,
                ignoreKeepout: false,
                ignoreElevated: false,
              },
              MAX_PARK_BENCHES + MAX_RIVERBANK_BENCHES,
            )
          ) {
            riverBenchCount++;
          }
        }
      }
      // 后排法桐（隔站布置，避免与既有树/垂柳重叠）
      if (station % 2 === 0 && riverPlatanusCount < MAX_RIVERBANK_PLATANUS) {
        const backOff = 10.0 + stationRng() * 1.5;
        const px = _sample.x + nx * backOff;
        const pz = _sample.z + nz * backOff;
        if (
          fitsProp(ctx, sampleY, px, pz, {
            roadClear: 2.8,
            interClear: 3.2,
            waterMargin: 7.5,
            buildingMargin: 2.0,
            coreMargin: 5,
            landmarkMargin: 2.2,
            ignoreKeepout: false,
            ignoreElevated: false,
          }) &&
          !treeIndex.hasNear(px, pz, 5.5)
        ) {
          const rotation = stationRng() * Math.PI * 2;
          const scale = 0.86 + stationRng() * 0.34;
          const tint =
            TREE_TINTS[Math.floor(stationRng() * TREE_TINTS.length) % TREE_TINTS.length] ?? 0xffffff;
          collected.platanus.push({ x: px, y: 0.15, z: pz, rotation, scale, tint });
          treeIndex.add(px, pz);
          riverPlatanusCount++;
        }
      }
    }
  }
}

/** 是否符合「谷亭老城街巷」生活化布点范围（secondary_branch 住区/生活街巷）。 */
function isAlleyLifeRoad(road: RoadInfo): boolean {
  if (road.profile !== 'secondary_branch') return false;
  if (road.isBridge || road.poly.length < 60 || road.sidewalkWidth < 2.0) return false;
  return road.roadClass === 'living_street' || road.roadClass === 'residential';
}

/** 老城巷弄墙边落位校验：严格避开车行道、路口、横道、水体、建筑体量与微场景占位。 */
function alleyWallSpotOk(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  x: number,
  z: number,
  clearance: number,
  buildingMargin: number,
): boolean {
  // 避让 Scene 5 手工街巷微场景（铺面/推车/门廊），与手工街景互补不重叠
  if (isAlleyMicroSceneKeepout(x, z)) return false;
  return fitsSidewalk(ctx, sampleY, x, z, {
    clearance,
    buildingMargin,
    waterMargin: 0.45,
    coreMargin: 1.5,
    intersectionClear: 8,
    keepout: true,
    forbidElevated: true,
  });
}

/**
 * 老城街巷生活化：沿 secondary_branch 住区街巷（优先 Shot 13 的 380,238.5 走廊）
 * 在墙边整齐停放通勤自行车/电瓶车 + 偶发电动三轮，并放置墙边小店桌凳/陶盆绿植/菜筐。
 * 全部走在既有 InstancedMesh 批次（bikes / tricycles / 1 个 vignette batch），不新增每件 Draw Call。
 */
function generateOldTownAlleyLife(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  out: LivingTownPlacements,
  collected: CollectedProps,
  spots: SpotStore,
): void {
  if (ctx.roads.length === 0) return;
  const focusDist = (poly: Polyline): number =>
    projectToPolyline(ALLEY_LIFE_FOCUS_X, ALLEY_LIFE_FOCUS_Z, poly).dist;
  const alleyRoads = ctx.roads
    .filter(isAlleyLifeRoad)
    .sort((a, b) => focusDist(a.poly) - focusDist(b.poly) || a.id.localeCompare(b.id));
  if (alleyRoads.length === 0) return;

  let vignetteCount = 0;
  let bikeCount = 0;
  let tricycleCount = 0;

  for (const road of alleyRoads) {
    if (
      vignetteCount >= ALLEY_LIFE_MAX_VIGNETTES &&
      bikeCount >= ALLEY_LIFE_MAX_BIKES &&
      tricycleCount >= ALLEY_LIFE_MAX_TRICYCLES
    ) {
      break;
    }
    const focusCorridor = focusDist(road.poly) < 40;
    const rng = mulberry32(hashString32(`alley-life:${road.id}`));
    const sw = road.sidewalkWidth;
    const L = road.poly.length;
    // 贴墙侧：中心距人行道外缘 0.42 m（0.47 m 进深不出墙，也不侵入 1.8–2.2 m 步行带）
    const wallLateral = road.halfWidth + Math.max(1.4, sw - 0.42);
    const bikeLateral = road.halfWidth + Math.max(1.35, sw - 0.42);
    const trikeLateral = road.halfWidth + Math.max(1.35, sw - 0.62);

    // --- 0) Shot 13 右前景补位（东行右侧=南侧贴墙）：花箱桌凳 + 一排 3 辆通勤电单车 ---
    // 手工茶铺微场景（x≈406.5, z≈241.97）之前、机位前 9–13 m 的墙边，与手工铺面互补，
    // 既不压占车道（距车行道边缘 ≥2.5 m）也不挡住步行带。
    if (focusCorridor) {
      const fgRng = mulberry32(hashString32(`alley-fg:${road.id}`));
      const camS = projectToPolyline(SHOT13_CAMERA_X, SHOT13_CAMERA_Z, road.poly).s;
      const rightSide = -1;
      {
        const d = clamp(camS + 9, 8, L - 8);
        road.poly.sample(d, _sample);
        const tx = _sample.tx;
        const tz = _sample.tz;
        const [x, z] = offsetFromSample(_sample, rightSide, wallLateral);
        if (
          vignetteCount < ALLEY_LIFE_MAX_VIGNETTES &&
          alleyWallSpotOk(ctx, sampleY, x, z, 1.45, 0.3) &&
          isSpotFree(spots, x, z, 1.45)
        ) {
          const yaw = yawFacingRoad(tx, tz, rightSide, (fgRng() - 0.5) * 0.12);
          out.alleyVignettes.push({ x, y: 0.15, z, rotation: yaw, scale: 0.95 + fgRng() * 0.08 });
          reserveSpot(spots, x, z);
          vignetteCount++;
        }
      }
      {
        const d = clamp(camS + 13, 10, L - 8);
        road.poly.sample(d, _sample);
        const tx = _sample.tx;
        const tz = _sample.tz;
        const [baseX, baseZ] = offsetFromSample(_sample, rightSide, bikeLateral);
        const baseYaw = Math.atan2(tx, tz);
        const clusterN = 3;
        for (let j = 0; j < clusterN && bikeCount < ALLEY_LIFE_MAX_BIKES; j++) {
          const along = (j - (clusterN - 1) * 0.5) * 0.82;
          const bx = baseX + tx * along;
          const bz = baseZ + tz * along;
          if (!alleyWallSpotOk(ctx, sampleY, bx, bz, 1.3, 0.28)) continue;
          if (!isSpotFree(spots, bx, bz, 0.5)) continue;
          const color =
            ALLEY_LIFE_BIKE_PAINTS[(j + 1) % ALLEY_LIFE_BIKE_PAINTS.length] ?? 0x2f4f6b;
          collected.ebikes.push({
            x: bx,
            y: 0.15,
            z: bz,
            rotation: baseYaw + (j % 2 === 0 ? 0 : Math.PI) + (fgRng() - 0.5) * 0.14,
            scale: 0.95 + fgRng() * 0.07,
            color,
          });
          reserveSpot(spots, bx, bz);
          bikeCount++;
        }
      }
    }

    // --- 1) 墙边小店生活角：小桌 + 两只马扎/木凳 + 陶盆绿植 + 菜筐 ---
    const vignetteSpacing = focusCorridor ? 24 : 36;
    const vignetteStart = 11 + (hashString32(`alley-vig:${road.id}`) % 7);
    let vk = 0;
    let roadVignettes = 0;
    for (
      let d = vignetteStart;
      d <= L - 10 && vignetteCount < ALLEY_LIFE_MAX_VIGNETTES && roadVignettes < 20;
      d += vignetteSpacing, vk++
    ) {
      const side = vk % 2 === 0 ? 1 : -1;
      road.poly.sample(d, _sample);
      const tx = _sample.tx;
      const tz = _sample.tz;
      const [x, z] = offsetFromSample(_sample, side, wallLateral);
      if (!alleyWallSpotOk(ctx, sampleY, x, z, 1.45, 0.3)) continue;
      if (!isSpotFree(spots, x, z, 1.45)) continue;
      const yaw = yawFacingRoad(tx, tz, side, (rng() - 0.5) * 0.14);
      out.alleyVignettes.push({ x, y: 0.15, z, rotation: yaw, scale: 0.94 + rng() * 0.12 });
      reserveSpot(spots, x, z);
      vignetteCount++;
      roadVignettes++;
    }

    // --- 2) 沿墙通勤自行车/电瓶车成排停放 + 偶发电动三轮/踏板 ---
    const bikeSpacing = focusCorridor ? 16 : 24;
    const bikeStart = 19 + (hashString32(`alley-bike:${road.id}`) % 9);
    let bk = 0;
    let roadBikes = 0;
    for (
      let d = bikeStart;
      d <= L - 8 && bikeCount < ALLEY_LIFE_MAX_BIKES && roadBikes < 44;
      d += bikeSpacing, bk++
    ) {
      const side = bk % 2 === 0 ? 1 : -1;
      road.poly.sample(d, _sample);
      const tx = _sample.tx;
      const tz = _sample.tz;
      const [baseX, baseZ] = offsetFromSample(_sample, side, bikeLateral);
      const cluster = 2 + Math.floor(rng() * 3); // 2..4 辆一排
      const baseYaw = Math.atan2(tx, tz);
      let placedInCluster = 0;
      for (
        let j = 0;
        j < cluster && bikeCount < ALLEY_LIFE_MAX_BIKES && roadBikes < 44;
        j++
      ) {
        const along = (j - (cluster - 1) * 0.5) * 0.82 + (rng() - 0.5) * 0.08;
        const bx = baseX + tx * along;
        const bz = baseZ + tz * along;
        if (!alleyWallSpotOk(ctx, sampleY, bx, bz, 1.3, 0.28)) continue;
        if (!isSpotFree(spots, bx, bz, 0.5)) continue;
        const rot = baseYaw + (rng() < 0.5 ? Math.PI : 0) + (rng() - 0.5) * 0.22;
        const color =
          ALLEY_LIFE_BIKE_PAINTS[
            Math.floor(rng() * ALLEY_LIFE_BIKE_PAINTS.length) % ALLEY_LIFE_BIKE_PAINTS.length
          ] ?? 0x2f4f6b;
        collected.ebikes.push({
          x: bx,
          y: 0.15,
          z: bz,
          rotation: rot,
          scale: 0.93 + rng() * 0.1,
          color,
        });
        reserveSpot(spots, bx, bz);
        bikeCount++;
        roadBikes++;
        placedInCluster++;
      }
      // 偶发一辆沿墙停放的电动三轮/踏板车（不成排，保持巷内留白）
      if (
        placedInCluster >= 2 &&
        tricycleCount < ALLEY_LIFE_MAX_TRICYCLES &&
        rng() < (focusCorridor ? 0.28 : 0.18)
      ) {
        road.poly.sample(Math.min(L - 6, d + 3.2), _sample);
        const [bx, bz] = offsetFromSample(_sample, side, trikeLateral);
        if (alleyWallSpotOk(ctx, sampleY, bx, bz, 1.25, 0.3) && isSpotFree(spots, bx, bz, 0.85)) {
          const color =
            TRICYCLE_PAINTS[Math.floor(rng() * TRICYCLE_PAINTS.length) % TRICYCLE_PAINTS.length] ??
            0x30588a;
          collected.tricycles.push({
            x: bx,
            y: 0.15,
            z: bz,
            rotation:
              Math.atan2(_sample.tx, _sample.tz) +
              (rng() < 0.5 ? Math.PI : 0) +
              (rng() - 0.5) * 0.18,
            scale: 0.95 + rng() * 0.08,
            color,
          });
          reserveSpot(spots, bx, bz);
          tricycleCount++;
        }
      }
    }
  }
}

/** 路口街角人行道铺装验证：严格位于车行道外（≥clearanceMin）、路口包络外、建筑/水体/占位外。 */
function cornerApronSpotOk(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  spots: SpotStore,
  x: number,
  z: number,
  clearanceMin: number,
  buildingMargin: number,
  spotRadius: number,
  interMin: number,
): boolean {
  if (!ctx.roadClearanceAtLeast(x, z, 20, clearanceMin)) return false;
  if (ctx.intersectionClearance(x, z) < interMin) return false;
  if (
    !fitsSidewalk(ctx, sampleY, x, z, {
      clearance: clearanceMin,
      buildingMargin,
      waterMargin: 0.4,
      coreMargin: 1.5,
      intersectionClear: 0,
      keepout: true,
      forbidElevated: true,
    })
  ) {
    return false;
  }
  if (!isSpotFree(spots, x, z, spotRadius)) return false;
  return true;
}

/** 从路口中心沿 `(dirX,dirZ)` 向外扫描，返回第一个满足条件的街角铺装落点。 */
function scanCornerApron(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  spots: SpotStore,
  cx: number,
  cz: number,
  dirX: number,
  dirZ: number,
  clearanceMin: number,
  clearanceMax: number,
  buildingMargin: number,
  spotRadius: number,
  interMin: number,
): P2 | null {
  for (let r = 5; r <= 19; r += 0.25) {
    const x = cx + dirX * r;
    const z = cz + dirZ * r;
    const rc = ctx.roadClearance(x, z, 20);
    if (rc < clearanceMin) continue;
    if (rc > clearanceMax) break;
    if (cornerApronSpotOk(ctx, sampleY, spots, x, z, clearanceMin, buildingMargin, spotRadius, interMin)) {
      return [x, z];
    }
  }
  return null;
}

/**
 * 路口街角人行道铺装点缀（Shot 08：湖陵二路 × 鱼新一路）：
 * 在四个转角铺装弧线上布置靠缘石石球 + 1 组花箱桌凳 + 2 辆通勤电单车，
 * 全部复用既有 InstancedMesh 批次（stone-bollards / alley-vignettes / ebikes），
 * **0 新增 Draw Call**；所有落点距车行道边缘 ≥1.05 m、位于路口包络外 ≥0.95 m，
 * 且通过 fitsSidewalk + spots 占位避让（避开树池/灯杆/信号灯/护栏/横道）。
 */
function generateIntersectionCornerDressing(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  out: LivingTownPlacements,
  collected: CollectedProps,
  spots: SpotStore,
): void {
  if (ctx.roads.length === 0) return;
  let inter: IntersectionInfo | null = null;
  let bestD = Infinity;
  for (const it of ctx.intersections) {
    const roads = ctx.intersectionRoads(it);
    const hasA = roads.some((r) => r.name.includes('湖陵二路'));
    const hasB = roads.some((r) => r.name.includes('鱼新一路'));
    if (!hasA || !hasB) continue;
    const d = Math.hypot(it.x - 42.0, it.z - 655.27);
    if (d < bestD) {
      bestD = d;
      inter = it;
    }
  }
  if (!inter) return;
  const roads = ctx.intersectionRoads(inter);
  const roadA = roads.find((r) => r.name.includes('湖陵二路'));
  const roadB = roads.find((r) => r.name.includes('鱼新一路'));
  if (!roadA || !roadB) return;

  const pA = projectToPolyline(inter.x, inter.z, roadA.poly);
  roadA.poly.sample(pA.s, _sample);
  const nAx = -_sample.tz;
  const nAz = _sample.tx;
  const pB = projectToPolyline(inter.x, inter.z, roadB.poly);
  roadB.poly.sample(pB.s, _sample);
  const nBx = -_sample.tz;
  const nBz = _sample.tx;

  const rng = mulberry32(hashString32('corner-dress:yuxin1-huling2'));
  let bollards = 0;
  let vignettes = 0;
  let bikes = 0;

  for (const [sideA, sideB] of [
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ] as const) {
    let qx = nAx * sideA + nBx * sideB;
    let qz = nAz * sideA + nBz * sideB;
    const ql = Math.hypot(qx, qz) || 1;
    qx /= ql;
    qz /= ql;

    // 1) 沿转角路缘弧线布置石球（5 个角度扇面，取近缘石第一个合法点）
    for (const deg of [-28, -14, 0, 14, 28]) {
      if (bollards >= 24) break;
      const ang = (deg * Math.PI) / 180;
      const cs = Math.cos(ang);
      const sn = Math.sin(ang);
      const dx = qx * cs - qz * sn;
      const dz = qx * sn + qz * cs;
      const p = scanCornerApron(ctx, sampleY, spots, inter.x, inter.z, dx, dz, 1.05, 2.2, 0.5, 0.85, 0.95);
      if (!p) continue;
      out.stoneBollards.push({
        x: p[0],
        y: 0.15,
        z: p[1],
        rotation: rng() * Math.PI * 2,
        scale: 0.95 + rng() * 0.08,
      });
      reserveSpot(spots, p[0], p[1]);
      bollards++;
    }

    // 2) 转角退台处 1 组墙边花箱/桌凳生活角
    if (vignettes < 4) {
      const ang = 0.2;
      const dx = qx * Math.cos(ang) - qz * Math.sin(ang);
      const dz = qx * Math.sin(ang) + qz * Math.cos(ang);
      const p = scanCornerApron(ctx, sampleY, spots, inter.x, inter.z, dx, dz, 2.0, 3.6, 0.55, 1.5, 1.2);
      if (p) {
        const yaw = Math.atan2(inter.x - p[0], inter.z - p[1]);
        out.alleyVignettes.push({
          x: p[0],
          y: 0.15,
          z: p[1],
          rotation: yaw + (rng() - 0.5) * 0.1,
          scale: 0.94 + rng() * 0.1,
        });
        reserveSpot(spots, p[0], p[1]);
        vignettes++;
      }
    }

    // 3) 另一角度 2 辆沿墙通勤电单车
    if (bikes < 8) {
      const ang = -0.22;
      const dx = qx * Math.cos(ang) - qz * Math.sin(ang);
      const dz = qx * Math.sin(ang) + qz * Math.cos(ang);
      const p = scanCornerApron(ctx, sampleY, spots, inter.x, inter.z, dx, dz, 1.75, 3.1, 0.4, 0.65, 1.1);
      if (p) {
        const px = -dz;
        const pz = dx;
        for (const off of [-0.5, 0.5]) {
          if (bikes >= 8) break;
          const bx = p[0] + px * off;
          const bz = p[1] + pz * off;
          if (!cornerApronSpotOk(ctx, sampleY, spots, bx, bz, 1.35, 0.35, 0.45, 1.0)) continue;
          const color =
            ALLEY_LIFE_BIKE_PAINTS[(bikes + 2) % ALLEY_LIFE_BIKE_PAINTS.length] ?? 0x2f4f6b;
          collected.ebikes.push({
            x: bx,
            y: 0.15,
            z: bz,
            rotation: Math.atan2(px, pz) + (off < 0 ? -0.08 : 0.1),
            scale: 0.94 + rng() * 0.08,
            color,
          });
          reserveSpot(spots, bx, bz);
          bikes++;
        }
      }
    }
  }
}

/**
 * Shot 04 湖陵二路商业街通勤电单车（Wave 7：4 辆清晰可读的现代电单车）：
 * 镜头 (27.17, 475) 南行前方的西侧（画面右侧）商业裙房前场，z ≈ 489–506 呈
 * 一列 4 个不同景深/横距的临时停车档位（画面投影 px ≈ 913 / 1017 / 1084 / 1189），
 * 分别落在行道树间距的树间空隙里、并避开树池/灯杆/行人动线（靠缘石侧）；
 * 复用既有 parked ebikes InstancedMesh 批次（0 新增 Draw Call）；y = 0.15 贴
 * 人行道，距车行道边缘 4.15–9.25 m、距建筑立面 1.86–7.40 m，
 * 经 fitsSidewalk（建筑/水体/路口/微场景占位）+ spots（树/灯/杆件）严格校验。
 */
function generateShot04PodiumBikes(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  collected: CollectedProps,
  spots: SpotStore,
): void {
  const road = ctx.roadByName.get('湖陵二路') ?? ctx.roads.find((r) => r.name.includes('湖陵二路'));
  if (!road || road.poly.length < 60) return;
  const camProj = projectToPolyline(SHOT04_CAMERA_X, SHOT04_CAMERA_Z, road.poly);
  if (camProj.dist > 24) return;
  const sw = road.sidewalkWidth;
  if (sw < 2.4) return;
  const rng = mulberry32(hashString32('shot04-podium-bikes'));
  // 西侧（画面右侧）商业裙房前场的 4 个停车档位（距机位沿路弧长 ds，单位 m）。
  // 每个档位给出候选横向退距 extra（相对半幅车行道外缘）；镜头投影 px ≈ 640 + 495.5·lateral/ds：
  //  - ds 13.0：树间近档（Wave 6 既有清晰可读电单车，x≈16.6,z≈488.9，画面 px≈1084）
  //  - ds 12.85：同树间靠墙位（podium apron，x≈13.3,z≈489.0，px≈1216；Wave 8 再向裙房侧
  //    挪 0.70 m 脱离前景护栏立柱 px≈1185–1196 遮挡，车体完整露出 px≈1215–1265，距既有车 3.3 m）
  //  - ds 22.0：第二树间靠墙位（x≈12.3,z≈498.3，px≈1017；避开树池 px≈960 与既有车 px≈1053–1123）
  //  - ds 30.1：第三树间靠墙位（x≈13.1,z≈506.4，px≈913；避开树池 px≈831/960 与行人 px≈873）
  // 全部落在车道外 ≥1.1 m、建筑外 ≥0.35 m、行人动线（靠缘石侧 x≈18.8–20）之外 ≥4 m，
  // 复用既有 parked-ebikes InstancedMesh 批次（0 新增 Draw Call），树高 y=0.15 贴人行道。
  const slots: ReadonlyArray<{ ds: number; extras: readonly number[]; yawBias: number }> = [
    { ds: 13, extras: [Math.max(1.5, sw - 0.85), Math.max(1.3, sw - 1.35)], yawBias: 0 },
    { ds: 12.85, extras: [7.45, 6.95], yawBias: 0.16 },
    { ds: 22.0, extras: [9.25, 8.7], yawBias: -0.15 },
    { ds: 30.1, extras: [9.1, 8.55], yawBias: 0.14 },
  ];
  let placed = 0;
  for (const slot of slots) {
    if (placed >= 4) break;
    const d = camProj.s + slot.ds;
    if (d < 4 || d > road.poly.length - 4) continue;
    if (isCrosswalkStation(road, d, 3.5)) continue;
    road.poly.sample(d, _sample);
    const tx = _sample.tx;
    const tz = _sample.tz;
    // 南行右侧 = 西侧：x 偏移 = tz * side * lateral 取负。
    const sideWest = tz >= 0 ? -1 : 1;
    for (const extra of slot.extras) {
      const [x, z] = offsetFromSample(_sample, sideWest, road.halfWidth + extra);
      if (sampleY(x, z) > 0.03) continue;
      if (!ctx.roadClearanceAtLeast(x, z, 16, 1.1)) continue;
      if (
        !fitsSidewalk(ctx, sampleY, x, z, {
          clearance: 1.1,
          buildingMargin: 0.35,
          waterMargin: 0.45,
          coreMargin: 1.5,
          intersectionClear: 12,
          keepout: true,
          forbidElevated: true,
        })
      ) {
        continue;
      }
      if (!isSpotFree(spots, x, z, 1.0)) continue;
      const color =
        ALLEY_LIFE_BIKE_PAINTS[placed % ALLEY_LIFE_BIKE_PAINTS.length] ?? 0x2f4f6b;
      collected.ebikes.push({
        x,
        y: 0.15,
        z,
        rotation:
          Math.atan2(tx, tz) +
          (rng() < 0.5 ? Math.PI : 0) +
          (rng() - 0.5) * 0.18 +
          slot.yawBias,
        scale: 0.95 + rng() * 0.08,
        color,
      });
      reserveSpot(spots, x, z);
      placed++;
      break;
    }
  }
}

/**
 * Shot 09（鱼新一路向东，机位 x=120, z=648.63, yaw=-1.4847）视线净空：
 * IR 单臂路灯 (124.59, 652.65) 距镜头仅 ~4.2 m，灯杆正好劈开「新日电动车」招牌
 * 右侧电话号码 0537-…238。沿鱼新一路缘石方向朝镜头（西）平移 2.0 m 后，灯杆落到
 * (122.60, 652.82)，投影 px≈1619（zc≈2.2）完全退出画面右缘，招牌文字与电话完整可读；
 * 平移保持原横向偏移，继续满足离车行道 ≥0.65 m、路口/建筑/水体净距与占位校验。
 */
const SHOT09_SPLITTING_LAMP_X = 124.59;
const SHOT09_SPLITTING_LAMP_Z = 652.65;
const SHOT09_LAMP_SHIFT_M = 2.0; // 沿鱼新一路弧长朝镜头方向（该路段切向为西向）

function nudgeShot09SightlineLamp(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  collected: CollectedProps,
): void {
  for (let i = 0; i < collected.lampSingle.length; i++) {
    const lamp = collected.lampSingle[i]!;
    // 先用无开方的方形窗口粗筛（逐灯仅 4 次比较），避免对上千米灯杆逐一调用 Math.hypot
    const ddx = lamp.x - SHOT09_SPLITTING_LAMP_X;
    const ddz = lamp.z - SHOT09_SPLITTING_LAMP_Z;
    if (ddx < -2.5 || ddx > 2.5 || ddz < -2.5 || ddz > 2.5) continue;
    if (Math.hypot(ddx, ddz) > 2.5) continue;
    const proj = ctx.nearestRoad(lamp.x, lamp.z, 26);
    if (!proj || !proj.road.name.includes('鱼新一路')) continue;
    const road = proj.road;
    const d = proj.s + SHOT09_LAMP_SHIFT_M;
    if (d < 2 || d > road.poly.length - 2) continue;
    road.poly.sample(d, _sample);
    const lateral = proj.lateral;
    const nx = _sample.x - _sample.tz * lateral;
    const nz = _sample.z + _sample.tx * lateral;
    if (sampleY(nx, nz) > 0.03) continue;
    if (!isLampOffCarriageway(ctx, nx, nz)) continue;
    if (
      !fitsProp(ctx, sampleY, nx, nz, {
        roadClear: POLE_ROAD_CLEAR_M,
        interClear: POLE_INTERSECTION_CLEAR_M,
        waterMargin: 0.8,
        buildingMargin: 0.5,
        coreMargin: 0,
        ignoreCore: true,
        ignoreKeepout: true,
        ignoreElevated: true,
      })
    ) {
      continue;
    }
    let blocked = false;
    for (let k = 0; k < collected.lampSingle.length; k++) {
      const other = collected.lampSingle[k]!;
      if (other !== lamp && Math.hypot(other.x - nx, other.z - nz) < 1.2) {
        blocked = true;
        break;
      }
    }
    for (let k = 0; k < collected.lampDouble.length; k++) {
      const other = collected.lampDouble[k]!;
      if (Math.hypot(other.x - nx, other.z - nz) < 1.2) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;
    lamp.x = nx;
    lamp.z = nz;
    lamp.y = sampleY(nx, nz) + 0.15;
  }
}

/**
 * Shot 09 视线净空 · 电线杆（Wave 11）：
 * 鱼新一路南侧架空电线杆 (129.46, 651.98)（d≈1097 m 站位）距镜头仅 9.1 m，杆身投影在
 * 画面 x≈853–882、y 0–430，正压在「鑫源建材」店面左缘/立柱前。沿电杆线（鱼新一路缘石
 * 走向，保持横向退距 4.15 m 不变）向 -切线方向（向东、远离镜头）顺移 1.5 m 至
 * (130.95, 651.85)：投影中心 px≈832（杆身 ≈826–838），与「鑫源建材」招牌板左缘 px≈879
 * 留出 ≥40 px 净空；相邻杆距变为 24.5 m / 27.5 m（均 < maxSpan 28 m，不触发插杆），
 * 线缆连续；仍距车行道边缘 0.65 m、距建筑墙体 > 5 m、距 7 个出生点 > 270 m。
 */
const SHOT09_POLE_X = 129.46;
const SHOT09_POLE_Z = 651.98;
const SHOT09_POLE_SHIFT_M = 1.5;

function nudgeShot09SightlinePole(
  ctx: FallbackContext,
  polylines: Array<Array<[number, number]>>,
): void {
  for (let r = 0; r < polylines.length; r++) {
    const run = polylines[r];
    if (!run) continue;
    for (let i = 0; i < run.length; i++) {
      const p = run[i]!;
      const dx = p[0] - SHOT09_POLE_X;
      const dz = p[1] - SHOT09_POLE_Z;
      if (dx * dx + dz * dz > 1.5 * 1.5) continue;
      const proj = ctx.nearestRoad(p[0], p[1], 16);
      if (!proj || !proj.road.name.includes('鱼新一路')) continue;
      // 路面折线 +s 切向指向西，-切线方向即向东（远离镜头）顺移。
      const nx = p[0] - proj.tx * SHOT09_POLE_SHIFT_M;
      const nz = p[1] - proj.tz * SHOT09_POLE_SHIFT_M;
      if (inPropSpawnClearance(nx, nz)) continue;
      if (!ctx.roadClearanceAtLeast(nx, nz, 12, 0.5)) continue;
      if (ctx.insideBuilding(nx, nz, 0.3)) continue;
      if (ctx.intersectionClearance(nx, nz) < 0.8) continue;
      p[0] = nx;
      p[1] = nz;
      return;
    }
  }
}

/**
 * Shot 09 鱼新一路南侧商铺前停车湾 · 三轮车去重叠（Wave 11）：
 * IR 两行 sanjiao 仅相距 1.66 m：(131.09, 658.42) rot 1.30 与 (132.75, 658.40) rot 1.80，
 * 两车长 3.04 m 顺墙同向叠放穿插（画面 x 1021–1269 互相咬合）。保留 (131.09, 658.42)
 * （画面 px≈1091–1269），将 (132.75, 658.40) 沿同一店面前场（建筑北墙面 z≈658.7）西移至
 * (137.8, 657.69) 并与立面平行（yaw≈1.66 rad）：与保留车距 6.75 m（≥2.5 m）、
 * 距最近行道树 4.49 m、距最近其它停放车辆 8.68 m、距建筑墙面 0.33 m、距车行道边缘 7.1 m、
 * 7 个出生点均 > 270 m；投影 px≈909–1004、y 344–405（位于「鑫源建材」招牌板 y 285–335 下方）。
 * 候选点逐项通过高程/车行道/建筑/路口/水体/停放车辆净距校验后落位，否则保持原位。
 */
const SHOT09_TRIKE_STACK_X = 132.75;
const SHOT09_TRIKE_STACK_Z = 658.4;
const SHOT09_TRIKE_RELOCATIONS: ReadonlyArray<readonly [number, number, number]> = [
  [137.8, 657.69, 1.66],
  [137.3, 657.73, 1.66],
  [136.8, 657.77, 1.66],
];

function retuneShot09TricycleBay(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  collected: CollectedProps,
): void {
  const list = collected.tricycles;
  let target: VehiclePlacement | null = null;
  for (let i = 0; i < list.length; i++) {
    const t = list[i]!;
    if (Math.hypot(t.x - SHOT09_TRIKE_STACK_X, t.z - SHOT09_TRIKE_STACK_Z) <= 0.6) {
      target = t;
      break;
    }
  }
  if (!target) return;
  for (let c = 0; c < SHOT09_TRIKE_RELOCATIONS.length; c++) {
    const cand = SHOT09_TRIKE_RELOCATIONS[c]!;
    const x = cand[0];
    const z = cand[1];
    const rot = cand[2];
    if (sampleY(x, z) > 0.03) continue;
    if (!ctx.roadClearanceAtLeast(x, z, 16, 1.1)) continue;
    if (inPropSpawnClearance(x, z)) continue;
    if (ctx.insideBuilding(x, z, 0.35)) continue;
    if (ctx.intersectionClearance(x, z) < 1.0) continue;
    if (ctx.nearIntersection(x, z, 12)) continue;
    if (ctx.waterContains(x, z, 0.45)) continue;
    let blocked = false;
    for (let i = 0; i < list.length && !blocked; i++) {
      const other = list[i]!;
      if (other === target) continue;
      if (Math.hypot(other.x - x, other.z - z) < 2.5) blocked = true;
    }
    for (let i = 0; i < collected.ebikes.length && !blocked; i++) {
      const other = collected.ebikes[i]!;
      if (Math.hypot(other.x - x, other.z - z) < 2.5) blocked = true;
    }
    for (let i = 0; i < collected.platanus.length && !blocked; i++) {
      const tr = collected.platanus[i]!;
      if (Math.hypot(tr.x - x, tr.z - z) < 3.0) blocked = true;
    }
    if (blocked) continue;
    target.x = x;
    target.z = z;
    target.rotation = rot;
    return;
  }
}

/**
 * 停放/散点三轮车队涂装与货物变体统一分配（Wave 11）：
 *  - 车漆：沿用 IR 色号（paletteColor → TRICYCLE_PAINTS 5 色：酒红/宝蓝/墨绿/银灰/赭黄），
 *    若 7.5 m 邻域内已有同色三轮车则按色板循环换到第一个未占用色 → 相邻三轮永不撞色；
 *  - 货物：确定性位置哈希初选 0/1/2 三种货厢变体（篷布纸箱 / 竹筐水果箱 / 捆扎包裹），
 *    同样避开 7.5 m 邻域已占用变体 → 相邻三轮货载必不相同。
 * 纯确定性、仅改写 color 并返回每辆车的 cargo 变体索引；不删除/新增任何实例。
 */
const TRICYCLE_LIVERY_NEIGHBOR_RADIUS_M = 7.5;

function assignTricycleFleet(list: VehiclePlacement[]): Uint8Array {
  const n = list.length;
  const variants = new Uint8Array(n);
  const palette = TRICYCLE_PAINTS;
  const pLen = palette.length;
  if (n === 0 || pLen === 0) return variants;
  const varCount = Math.max(1, TRICYCLE_CARGO_VARIANT_COUNT);
  const nearR2 = TRICYCLE_LIVERY_NEIGHBOR_RADIUS_M * TRICYCLE_LIVERY_NEIGHBOR_RADIUS_M;
  for (let i = 0; i < n; i++) {
    const p = list[i]!;
    let usedColorMask = 0;
    let usedVariantMask = 0;
    for (let j = 0; j < i; j++) {
      const q = list[j]!;
      const dx = q.x - p.x;
      const dz = q.z - p.z;
      if (dx * dx + dz * dz > nearR2) continue;
      const ci = typeof q.color === 'number' ? palette.indexOf(q.color) : -1;
      if (ci >= 0) usedColorMask |= 1 << ci;
      usedVariantMask |= 1 << variants[j]!;
    }
    let baseIdx = typeof p.color === 'number' ? palette.indexOf(p.color) : -1;
    if (baseIdx < 0) {
      baseIdx =
        hashString32(`trike-color:${Math.round(p.x * 10)}:${Math.round(p.z * 10)}`) % pLen;
    }
    let colorIdx = baseIdx;
    if ((usedColorMask >> colorIdx) & 1) {
      for (let k = 1; k < pLen; k++) {
        const cand = (baseIdx + k) % pLen;
        if (!((usedColorMask >> cand) & 1)) {
          colorIdx = cand;
          break;
        }
      }
    }
    p.color = palette[colorIdx];
    const desired =
      hashString32(`trike-cargo:${Math.round(p.x * 10)}:${Math.round(p.z * 10)}`) % varCount;
    let v = desired;
    if ((usedVariantMask >> v) & 1) {
      for (let k = 1; k < varCount; k++) {
        const cand = (desired + k) % varCount;
        if (!((usedVariantMask >> cand) & 1)) {
          v = cand;
          break;
        }
      }
    }
    variants[i] = v;
  }
  return variants;
}

/**
 * 三轮车货厢变体 1 / 2 的 InstancedMesh（Wave 11）：复用既有车辆共享材质
 * （vehicleKits.material），每个活跃变体仅 +1 个 InstancedMesh / Draw Call；
 * 几何由 vehicles.ts `buildTricycleCargoGeometry(variant)` 提供，与 v0 同样熄灯
 * （aGlow 顶点属性归零）并保持 minY = 0 接地。
 */
function createTricycleCargoVariantInstances(
  placements: readonly VehiclePlacement[],
  variant: number,
  material: THREE.Material,
  name: string,
  castShadow: boolean,
): { mesh: THREE.InstancedMesh; dispose: () => void } | null {
  if (placements.length === 0) return null;
  const geometry = buildTricycleCargoGeometry(variant);
  const glow = geometry.getAttribute('aGlow') as THREE.BufferAttribute | undefined;
  if (glow) {
    (glow.array as Float32Array).fill(0);
    glow.needsUpdate = true;
  }
  const mesh = new THREE.InstancedMesh(geometry, material, placements.length);
  mesh.name = name;
  mesh.frustumCulled = false;
  mesh.castShadow = castShadow;
  mesh.receiveShadow = false;
  for (let i = 0; i < placements.length; i++) {
    const pl = placements[i]!;
    const sc = pl.scale ?? 1;
    _tmpQuat.setFromAxisAngle(_Y_AXIS, pl.rotation ?? 0);
    _tmpPos.set(pl.x, pl.y ?? 0, pl.z);
    _tmpScale.set(sc, sc, sc);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    mesh.setMatrixAt(i, _tmpMat);
    _tmpColor.set(pl.color ?? TRICYCLE_PAINTS[i % TRICYCLE_PAINTS.length] ?? 0x2a5aa8);
    mesh.setColorAt(i, _tmpColor);
  }
  mesh.count = placements.length;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  return {
    mesh,
    dispose: () => {
      mesh.removeFromParent();
      mesh.dispose();
      geometry.dispose();
    },
  };
}

const SHOT04_LEFT_SIDEWALK_BIKE_MIN_SPACING_M = 1.1;

/**
 * Shot 04 湖陵二路东侧（画面左侧）街铺前人行道通勤电单车（Wave 8：2 辆 + Wave 10：3 辆 = 5 辆）：
 * 东侧人行道 x∈[36,52] 上有两条行道树带 x≈40.4/41.5/42.5，墙边已有成排旧车，
 * Wave 8 先选两棵树之间干净铺装档位 (44.2, 490.2) 与 (45.8, 494.6)（画面投影 px≈169 / 241）；
 * Wave 10 在同一停车湾内交错补 3 辆 (44.0, 488.2) / (45.2, 492.2) / (46.7, 497.2)
 * （画面投影 px≈105 / 199 / 272，景深 14.5–23.7 m），5 辆两两间距 ≥2.01 m
 * （远高于 dedupeParkedEbikes 的 0.9 m 阈值）、距最近行道树 ≥5.23 m、距 IR 墙边车列 ≥2.58 m、
 * 距靠缘石行人动线 x≈37.8–41.9 ≥2.1 m；偏航扰动 ±6.3°–10.9°。
 * 复用既有 parked-ebikes InstancedMesh 批次（0 新增 Draw Call），y=0.15 贴人行道，
 * 经 roadClearance / fitsSidewalk（建筑/水体/路口/微场景占位）+ spots + 停车间距 ≥1.1 m 校验。
 */
function generateShot04LeftSidewalkBikes(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  collected: CollectedProps,
  spots: SpotStore,
): void {
  const road = ctx.roadByName.get('湖陵二路') ?? ctx.roads.find((r) => r.name.includes('湖陵二路'));
  if (!road || road.poly.length < 60) return;
  const camProj = projectToPolyline(SHOT04_CAMERA_X, SHOT04_CAMERA_Z, road.poly);
  if (camProj.dist > 24) return;
  const rng = mulberry32(hashString32('shot04-left-sidewalk-bikes'));
  // 前两个槽位为 Wave 8 既有 2 辆，保持坐标/顺序/颜色/随机序列逐位不变；
  // 后 3 个为 Wave 10 新增，与既有 2 辆共同构成 5 辆疏密有致的停车湾。
  const slots: ReadonlyArray<{ x: number; z: number; yawBias: number }> = [
    { x: 44.2, z: 490.2, yawBias: -0.14 },
    { x: 45.8, z: 494.6, yawBias: 0.17 },
    { x: 44.0, z: 488.2, yawBias: 0.19 },
    { x: 45.2, z: 492.2, yawBias: -0.11 },
    { x: 46.7, z: 497.2, yawBias: 0.15 },
  ];
  const minSpacing2 =
    SHOT04_LEFT_SIDEWALK_BIKE_MIN_SPACING_M * SHOT04_LEFT_SIDEWALK_BIKE_MIN_SPACING_M;
  let placed = 0;
  for (const slot of slots) {
    const x = slot.x;
    const z = slot.z;
    if (sampleY(x, z) > 0.03) continue;
    if (!ctx.roadClearanceAtLeast(x, z, 16, 1.1)) continue;
    if (inPropSpawnClearance(x, z)) continue;
    if (
      !fitsSidewalk(ctx, sampleY, x, z, {
        clearance: 1.1,
        buildingMargin: 0.35,
        waterMargin: 0.45,
        coreMargin: 1.5,
        intersectionClear: 12,
        keepout: true,
        forbidElevated: true,
      })
    ) {
      continue;
    }
    if (!isSpotFree(spots, x, z, 1.0)) continue;
    // 与已收集停放车辆（IR 墙边车列 / 西侧 4 辆 / 本函数已落位车辆）保持 ≥1.1 m，
    // 严格高于 dedupeParkedEbikes 的 0.9 m 阈值，确保任一实例不会被去重剔除。
    let tooClose = false;
    for (let i = 0; i < collected.ebikes.length; i++) {
      const other = collected.ebikes[i]!;
      const dx = other.x - x;
      const dz = other.z - z;
      if (dx * dx + dz * dz < minSpacing2) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;
    const proj = ctx.nearestRoad(x, z, 20);
    const baseYaw = proj ? Math.atan2(proj.tx, proj.tz) : Math.PI / 2;
    // 东侧人行道车头朝向北/南街向停放并带小角度斜列（±5°–12°）；
    // 颜色自色板后段起循环（与西侧 4 辆的色板前段区分）。
    const color =
      ALLEY_LIFE_BIKE_PAINTS[(4 + placed) % ALLEY_LIFE_BIKE_PAINTS.length] ?? 0x5b6d7a;
    collected.ebikes.push({
      x,
      y: 0.15,
      z,
      rotation: baseYaw + (rng() < 0.5 ? Math.PI : 0) + (rng() - 0.5) * 0.16 + slot.yawBias,
      scale: 0.96 + rng() * 0.08,
      color,
    });
    reserveSpot(spots, x, z);
    placed++;
    if (placed >= 5) break;
  }
}

/**
 * 停放电动自行车最小间距去重（Wave 8 follow-up）：
 * IR 的 parked_bike/ebike 批量行里存在近重合的重复实例（如 Shot 17 的
 * (367.09, 612.81) 与 (367.21, 612.42) 仅相距 0.41 m，相互穿插成"平板三轮"假象），
 * 这里以确定性空间哈希网格按收集顺序保留先到者，剔除与已保留实例间距 < 0.9 m
 * 的后到实例。仅做删除 → 不会引入新的车行道/建筑占用；对既有间隔 ≥0.9 m 的
 * 成排车列（及 Shot 04 的 4+2 辆现代电单车）零影响。
 */
const PARKED_EBIKE_MIN_SPACING_M = 0.9;

function dedupeParkedEbikes(list: VehiclePlacement[]): VehiclePlacement[] {
  if (list.length <= 1) return list;
  const th = PARKED_EBIKE_MIN_SPACING_M;
  const th2 = th * th;
  const cells = new Map<number, VehiclePlacement[]>();
  const out: VehiclePlacement[] = [];
  for (let i = 0; i < list.length; i++) {
    const p = list[i]!;
    const cx = Math.floor(p.x / th);
    const cz = Math.floor(p.z / th);
    let clash = false;
    for (let gx = cx - 1; gx <= cx + 1 && !clash; gx++) {
      for (let gz = cz - 1; gz <= cz + 1 && !clash; gz++) {
        const bucket = cells.get(cellKey(gx, gz));
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k++) {
          const q = bucket[k]!;
          const dx = q.x - p.x;
          const dz = q.z - p.z;
          if (dx * dx + dz * dz < th2) {
            clash = true;
            break;
          }
        }
      }
    }
    if (clash) continue;
    out.push(p);
    const key = cellKey(cx, cz);
    let bucket = cells.get(key);
    if (!bucket) {
      bucket = [];
      cells.set(key, bucket);
    }
    bucket.push(p);
  }
  return out;
}

/**
 * Shot 04 商业街护栏行人入口加宽（Wave 9）：
 * Wave 8 已沿湖陵二路西侧裙房 / 东侧街铺抽掉 5 个 2 m 模组形成 1.99 m 净开口；
 * 为让入口在 Shot 04 的透视下更清晰可读，将每个开口之后同侧护栏模块沿缘石弧长
 * 顺移 0.55 m（累计平移：西侧 1.65 m / 东侧 1.10 m，由 z≈510–518 / 509–519 的既有
 * 自然断口吸收），把 5 个门口净宽统一拓宽到 ≈2.54 m（2.4–2.8 m 目标区间）。
 * 模块数量不变（railing 5587），不新增/不改动任何碰撞体；护栏仍沿原缘石线贴地。
 */
const SHOT04_GAP_WIDEN_M = 0.55;
const SHOT04_WEST_REMOVED_Z: readonly number[] = [482.5, 490.48, 502.44];
const SHOT04_EAST_REMOVED_Z: readonly number[] = [486.88, 492.86];

function widenShot04GuardrailGaps(ctx: FallbackContext, collected: CollectedProps): void {
  const list = collected.guardrail;
  for (let i = 0; i < list.length; i++) {
    const g = list[i]!;
    if (g.x < 12 || g.x > 48 || g.z < 478 || g.z > 514) continue;
    const proj = ctx.nearestRoad(g.x, g.z, 16);
    if (!proj || !proj.road.name.includes('湖陵二路')) continue;
    const removed = proj.lateral >= 0 ? SHOT04_WEST_REMOVED_Z : SHOT04_EAST_REMOVED_Z;
    let passed = 0;
    for (let k = 0; k < removed.length; k++) {
      if (g.z > removed[k]!) passed++;
    }
    if (passed === 0) continue;
    const road = proj.road;
    const d = proj.s + passed * SHOT04_GAP_WIDEN_M;
    if (d < 2 || d > road.poly.length - 2) continue;
    road.poly.sample(d, _sample);
    const lat = proj.lateral;
    g.x = _sample.x - _sample.tz * lat;
    g.z = _sample.z + _sample.tx * lat;
  }
}

function generateLivingTown(
  ctx: FallbackContext,
  sampleY: (x: number, z: number) => number,
  busShelters: readonly FurniturePlacement[],
  collected: CollectedProps,
): LivingTownPlacements {
  const out = createLivingTownPlacements();
  // 退化 IR（无路网）时不布设任何生活化细节
  if (ctx.roads.length === 0) return out;
  const spots: SpotStore = new SpotGrid();
  // 预置既有街道资产占位（行道树 / 灯杆 / 信号灯 / 路牌 / 候车亭 / 树池 / 垃圾桶 / 配电箱），
  // 使绿篱与生活化小件落位时自动避让，避免压占杆件、树池与候车亭体。
  for (const t of collected.platanus) reserveSpot(spots, t.x, t.z);
  for (const t of collected.willow) reserveSpot(spots, t.x, t.z);
  for (const t of collected.poplar) reserveSpot(spots, t.x, t.z);
  for (const p of collected.lampDouble) reserveSpot(spots, p.x, p.z);
  for (const p of collected.lampSingle) reserveSpot(spots, p.x, p.z);
  for (const p of collected.signals) reserveSpot(spots, p.x, p.z);
  for (const p of collected.roadSigns) reserveSpot(spots, p.x, p.z);
  for (const p of collected.treePits) reserveSpot(spots, p.x, p.z);
  for (const p of collected.trashBins) reserveSpot(spots, p.x, p.z);
  for (const p of collected.distributionBoxes) reserveSpot(spots, p.x, p.z);
  for (const sh of busShelters) {
    reserveSpot(spots, sh.x, sh.z);
    const shRot = sh.rotation ?? 0;
    const half = 1.9 * (sh.scale ?? 1);
    const rx = Math.cos(shRot);
    const rz = -Math.sin(shRot);
    reserveSpot(spots, sh.x + rx * half, sh.z + rz * half);
    reserveSpot(spots, sh.x - rx * half, sh.z - rz * half);
  }
  generateHedges(ctx, sampleY, out.hedges, spots);
  out.utilityPolylines = generateUtilityPolylines(ctx, sampleY);
  generateLaotoule(ctx, sampleY, out.laotoule, spots);
  generateSharedEbikes(ctx, sampleY, out.sharedEbikes, spots, busShelters);
  generateDumpsters(ctx, sampleY, out.dumpsters, spots);
  generateCourierLockers(ctx, sampleY, out.courierLockers, spots);
  generateVendorStalls(ctx, sampleY, out.vendorStalls, spots);
  generateStoneBollards(ctx, sampleY, out.stoneBollards, spots);
  generateOldTownAlleyLife(ctx, sampleY, out, collected, spots);
  generateIntersectionCornerDressing(ctx, sampleY, out, collected, spots);
  generateShot04PodiumBikes(ctx, sampleY, collected, spots);
  generateShot04LeftSidewalkBikes(ctx, sampleY, collected, spots);
  generateParkAndRiverbankScatter(ctx, sampleY, collected, out);
  return out;
}

// ===========================================================================
// 装配主入口
// ===========================================================================

const ALLEY_PEDESTRIAN_COUNT = 48;
const ALLEY_PEDESTRIAN_SEED = 0x0a17e5;
const ALLEY_PED_FOCUS_CLONES = 3;

function rawCenterlineDist(rec: RoadRecord, x: number, z: number): number {
  const cl = Array.isArray(rec.centerline) ? rec.centerline : [];
  let best = Infinity;
  for (let i = 0; i < cl.length - 1; i++) {
    const a = cl[i]!;
    const b = cl[i + 1]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const lenSq = dx * dx + dz * dz;
    let t = lenSq > 1e-12 ? ((x - a[0]) * dx + (z - a[1]) * dz) / lenSq : 0;
    t = clamp(t, 0, 1);
    const d2 = (x - (a[0] + dx * t)) ** 2 + (z - (a[1] + dz * t)) ** 2;
    if (d2 < best) best = d2;
  }
  return Number.isFinite(best) ? Math.sqrt(best) : Infinity;
}

/**
 * 谷亭老城街巷补充行人层：复用 createPedestrianSystem 的写实人形 / 步态 / 阴影，
 * 只把 `secondary_branch` 的 `living_street` 街巷按「古亭老街」人行道规格喂给
 * 步行路径提取；对 Shot 13 所在街巷做 `ALLEY_PED_FOCUS_CLONES` 次加权克隆，
 * 让老城巷弄镜头里稳定出现沿墙/过街行人。
 */
function createOldTownAlleyPedestrians(
  ir: CityIR,
  patchFog: (material: THREE.Material) => void,
  sampleY: (x: number, z: number) => number,
  receives: boolean,
): PedestrianSystemResult | null {
  const rawRoads = Array.isArray(ir?.roads) ? (ir.roads as RoadRecord[]) : [];
  const base: RoadRecord[] = [];
  for (const rec of rawRoads) {
    if (!rec) continue;
    if (rec.profile_id !== 'secondary_branch') continue;
    if (rec.road_class !== 'living_street') continue;
    if (rec.bridge === true || rec.tunnel === true) continue;
    if (!Array.isArray(rec.centerline) || rec.centerline.length < 2) continue;
    const sw = Number(rec.sidewalk_w);
    if (!(Number.isFinite(sw) && sw >= 1.5)) continue;
    base.push(rec);
  }
  if (base.length === 0) return null;

  let focus: RoadRecord | null = null;
  let focusD = Infinity;
  for (const rec of base) {
    const d = rawCenterlineDist(rec, ALLEY_LIFE_FOCUS_X, ALLEY_LIFE_FOCUS_Z);
    if (d < focusD) {
      focusD = d;
      focus = rec;
    }
  }
  if (focus && focusD > 80) focus = null;

  const synthetic: RoadRecord[] = base.map((rec) => ({
    ...rec,
    id: `${rec.id}__alley_ped`,
    // 复用 pedestrians.ts 的古亭老街人行道规格（curbOffset 2.0 / laneHalf 0.2）：
    // 步行带落在 1.8–2.2 m，墙边桌凳与自行车（≥2.4 m）不与之相撞。
    name: '古亭老街',
  }));
  if (focus) {
    for (let k = 0; k < ALLEY_PED_FOCUS_CLONES; k++) {
      synthetic.push({
        ...focus,
        id: `${focus.id}__alley_ped_focus${k}`,
        name: '古亭老街',
      });
    }
  }

  // 仅提供街巷中心线：清空水体/地标/路口，使路径提取只产出这些街巷的人行道。
  const synthIr = {
    ...ir,
    roads: synthetic,
    water: [],
    landmarks: [],
    intersections: [],
  } as CityIR;
  const system = createPedestrianSystem(synthIr, {
    count: ALLEY_PEDESTRIAN_COUNT,
    seed: ALLEY_PEDESTRIAN_SEED,
    patchFog,
    sampleY,
    // 全城未分块行人 InstancedMesh（48 × 1078 tri，Wave 11 多形态人形）：不进入阴影通道（Wave 8 follow-up 预算）
    castShadow: false,
    receiveShadow: receives,
  });
  if (system.count > 0) return system;
  system.dispose();
  return null;
}

/**
 * 与 pedestrians.ts 内部 `offsetPolyline(points, lateral)` 完全同构（右侧法向 n=(-tz,tx) +
 * 斜接限幅）。 pedestrians 对河堤步道链额外施加 lateral=+1.5 m，这里先按 -1.5 m 反向预偏置，
 * 使最终步行路径精确落回设计环线。
 */
function offsetPlazaChain(points: readonly P2[], lateral: number): P2[] {
  const n = points.length;
  if (n < 2) return points.map((p): P2 => [p[0], p[1]]);
  const segNx: number[] = [];
  const segNz: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) {
      segNx.push(1);
      segNz.push(0);
    } else {
      segNx.push(-dz / len);
      segNz.push(dx / len);
    }
  }
  const out: P2[] = [];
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
    out.push([p[0] + nx * lateral * miter, p[1] + nz * lateral * miter]);
  }
  return out;
}

/** 构造广场访客合成步道链：市民中心两翼环线 × 160 + 孝贤南前庭环线 × 6（见计数说明）。 */
function buildPlazaVisitorChains(): P2[][] {
  const preCivic = [
    offsetPlazaChain(CIVIC_CENTER_EAST_LOOP, -1.5),
    offsetPlazaChain(CIVIC_CENTER_WEST_LOOP, -1.5),
  ];
  const preXiaoxian = [
    offsetPlazaChain(XIAOXIAN_SOUTH_WEST_LOOP, -1.5),
    offsetPlazaChain(XIAOXIAN_SOUTH_EAST_LOOP, -1.5),
  ];
  const chains: P2[][] = [];
  // 东/西翼环线等权、成对交错入列，保证稳定排序下（同权重 tie）行人东/西均衡。
  for (let i = 0; i < PLAZA_VISITOR_CIVIC_LOOP_COPIES; i++) {
    chains.push(preCivic[0]!, preCivic[1]!);
  }
  for (let i = 0; i < PLAZA_VISITOR_XIAOXIAN_LOOP_COPIES; i++) {
    chains.push(preXiaoxian[0]!, preXiaoxian[1]!);
  }
  // 人民商场前广场（Shot 10）顾客环线（重复份数用于权重配比，全部落点均在左下前景内）。
  const preRenmin = offsetPlazaChain(RENMIN_SHOPPER_LOOP, -1.5);
  for (let i = 0; i < SHOT10_RENMIN_LOOP_COPIES; i++) {
    chains.push(preRenmin.map((p): P2 => [p[0], p[1]]));
  }
  return chains;
}

/**
 * 广场访客地面高程补偿：createPedestrianSystem 的步道 baseY 固定为 0.15，
 * 系统整组再下移 0.03 m：
 *  - 孝贤广场平顶（y=0.36）：0.15 - 0.03 + 0.24 = 0.36
 *  - 市民中心前广场（y=0.12）：0.15 - 0.03 + 0 = 0.12
 *  - 人民商场前广场（y=0.14）：0.15 - 0.03 + 0.02 = 0.14
 *  - 湖陵二路商业人行道 / 商场环线等（y=0.15）：+0.03
 */
function plazaVisitorSurfaceLift(x: number, z: number): number {
  if (x >= 460 && x <= 520 && z >= 780 && z <= 810) return 0.02;
  if (x >= 10 && x <= 110 && z >= -55 && z <= 55) return 0.24;
  if (z < -200) return 0;
  return 0.03;
}

/** 按世界 Z 区间裁剪道路中心线（保留顶点顺序，段内线性插值）。 */
function clipCenterlineByZ(
  centerline: ReadonlyArray<readonly [number, number]>,
  zMin: number,
  zMax: number,
): P2[] {
  const out: P2[] = [];
  const push = (x: number, z: number): void => {
    const last = out[out.length - 1];
    if (last && Math.hypot(last[0] - x, last[1] - z) < 1e-4) return;
    out.push([x, z]);
  };
  for (let i = 0; i < centerline.length - 1; i++) {
    const a = centerline[i]!;
    const b = centerline[i + 1]!;
    const dz = b[1] - a[1];
    let t0 = 0;
    let t1 = 1;
    if (Math.abs(dz) < 1e-9) {
      if (a[1] < zMin || a[1] > zMax) continue;
    } else {
      const za = (zMin - a[1]) / dz;
      const zb = (zMax - a[1]) / dz;
      t0 = Math.max(0, Math.min(za, zb));
      t1 = Math.min(1, Math.max(za, zb));
      if (t1 <= t0) continue;
    }
    push(a[0] + (b[0] - a[0]) * t0, a[1] + dz * t0);
    push(a[0] + (b[0] - a[0]) * t1, a[1] + dz * t1);
  }
  return out;
}

/**
 * Shot 04 合成湖陵二路商业人行道路段（z 485–540，镜头前方约 10–65 m）。
 * 命名为「湖陵二路」以复用 pedestrians.ts 规格（人行道内退 2.3 m / laneHalf 0.32），
 * 沿两侧人行道各生成 1 条步行路径；复制 `SHOT04_ROAD_COPIES` 份用于权重配比。
 */
function buildShot04HulingRoads(ir: CityIR): RoadRecord[] {
  const rawRoads = Array.isArray(ir?.roads) ? (ir.roads as RoadRecord[]) : [];
  const huling =
    rawRoads.find((r) => typeof r?.name === 'string' && r.name.includes('湖陵二路')) ??
    rawRoads.find((r) => r?.id === 'rd_0003');
  if (!huling || !Array.isArray(huling.centerline) || huling.centerline.length < 2) return [];
  const slice = clipCenterlineByZ(huling.centerline, SHOT04_HULING_Z_MIN, SHOT04_HULING_Z_MAX);
  if (slice.length < 2) return [];
  let lengthM = 0;
  for (let i = 1; i < slice.length; i++) {
    lengthM += Math.hypot(slice[i]![0] - slice[i - 1]![0], slice[i]![1] - slice[i - 1]![1]);
  }
  if (lengthM < 14) return [];
  const widthRaw = Number(huling.width_m);
  const out: RoadRecord[] = [];
  for (let k = 0; k < SHOT04_ROAD_COPIES; k++) {
    out.push({
      ...huling,
      id: `shot04-huling2-${k}`,
      name: '湖陵二路',
      road_class: 'primary',
      profile_id: huling.profile_id ?? 'arterial_4lane',
      width_m: Number.isFinite(widthRaw) && widthRaw > 0 ? widthRaw : 15,
      sidewalk_w: 5,
      lanes: 4,
      bridge: false,
      tunnel: false,
      centerline: slice,
      centerline_y: null,
      length_m: lengthM,
    });
  }
  return out;
}

/**
 * 广场/商业街访客行人层（Shot 12 市民中心 + Shot 03 孝贤广场南前庭 +
 * Shot 04 湖陵二路商业人行道 + Shot 10 人民商场前广场）：仅创建 1 个
 * createPedestrianSystem 实例（1 个 InstancedMesh → +1 Draw Call；属性布局沿用 15/16 槽）。
 * 通过合成 WaterRecord 的 railing_chains 注入设计环线（pedestrians 内部按河堤步道提取），
 * 通过合成 RoadRecord 注入 Shot 04 湖陵二路商业人行道；并按权重复制：
 * count=44 → 市民中心 10–11（5–6+5）、孝贤南前庭 12（6+6）、Shot 04 人行道 6（两侧各 3）、
 * Shot 10 前广场顾客 3，其余 12–13 分布在系统固有广场/商场环线。
 */
function createPlazaVisitors(
  ir: CityIR,
  patchFog: (material: THREE.Material) => void,
  receives: boolean,
): PedestrianSystemResult | null {
  const chains = buildPlazaVisitorChains();
  if (chains.length === 0) return null;
  const syntheticWater = {
    id: 'plaza-visitor-loops',
    name: '西支河·广场步行环线',
    water_kind: 'river',
    surface: 'polygon',
    polygon: null,
    holes: [],
    centerline: null,
    width_m: null,
    embankment: true,
    owner_cell_id: 'props',
    cell_ids: [],
    railing_chains: chains,
  } as unknown as WaterRecord;
  const syntheticRoads = buildShot04HulingRoads(ir);
  const synthIr = {
    ...ir,
    roads: syntheticRoads,
    water: [syntheticWater],
    landmarks: [],
    intersections: [],
  } as CityIR;
  const system = createPedestrianSystem(synthIr, {
    count: PLAZA_VISITOR_COUNT,
    seed: PLAZA_VISITOR_SEED,
    patchFog,
    sampleY: plazaVisitorSurfaceLift,
    // 全城未分块行人 InstancedMesh（44 × 1078 tri，Wave 11 多形态人形）：不进入阴影通道（Wave 8 follow-up 预算）
    castShadow: false,
    receiveShadow: receives,
  });
  if (system.count <= 0) {
    system.dispose();
    return null;
  }
  system.group.position.y = -0.03;
  return system;
}

/**
 * Wave 11 重点步行层（第 4 个独立 createPedestrianSystem 实例，+1 InstancedMesh / Draw Call）：
 * 在不改动既有默认 / 老城巷弄 / 广场访客三套行人系统的 RNG 流、计数与链（Shot 03 在 dt=0 的
 * 行人位置逐字节不变）的前提下，为三个镜头补入近中景生活化行人：
 *  - Shot 09 鱼新一路两侧人行道：3 + 3 = 6 人（步行带 lateral ±5.5 m，与既有系统同规格，
 *    在行道树 ±6.8 m 与单臂灯杆 ±4.4 m 之间通过，避开车行道 / 停放车辆 / 商铺前场）；
 *  - Shot 07 西支河东岸河堤步道：4 人（沿 IR 栏杆链陆侧内退 1.5 m 的步道中线，桥头至垂柳前）；
 *  - Shot 12 市民中心上层平台（台基顶 y = 1.62）：6 人（沿台基前排 z_local=23.0、local x∈[-23,+23] 漫步，
 *    位于展旗/花瓮 z≈25.3–25.4 北侧 2.3 m、雨棚立柱 z=20.3 南侧 2.7 m，距所有陈设 ≥2.4 m）。
 *
 * 权重配比：pedestrians.ts 的 buildWalkPaths 恒会附带固定的小区广场步道网（≈3,036 权重）与
 * 人民商场环线（≈1,608 权重）。这里把每条目标步道做「往返折叠」（沿设计中线来回 p 趟），
 * 单条路径长度 ≈2,365 m（权重 ≈2,010 > 最重固定路径 1,608），并合计复制 C=16 份：
 * allocateWalkers 中 16 条 focus 路径的精确份额 e≈0.87（全部 <1 → floor 0），6 条固定路径
 * 份额 ≤0.70 且小数部分严格小于 focus → 全部 16 个余量名额按小数部分降序落入 16 条 focus
 * 路径（每条恰好 1 人），固定广场/商场环线分得 0 人（Shot 03 / 10 / 22 行人分布零变化）。
 * 预偏置（-1.5 m）抵消 pedestrians.ts 河堤步道的 +1.5 m 内退后，折叠段与设计中线逐点重合
 * （偏差 0.00 m），行人沿步道来回漫步并在端头折返，观感与真实往返散步一致。
 */
const FOCUS_STROLLER_COUNT = 16;
const FOCUS_STROLLER_SEED = 12504;
/** 折叠步道单趟趟数：使三种目标步道折叠后权重均 ≈2,010（见上方配比说明）。 */
const FOCUS_FOLD_PASSES_YUXIN = 112;
const FOCUS_FOLD_PASSES_RIVER = 268;
const FOCUS_FOLD_PASSES_TERRACE = 55;
const FOCUS_YUXIN_COPIES_EACH_SIDE = 3;
const FOCUS_RIVER_COPIES = 4;
const FOCUS_TERRACE_COPIES = 6;
/** 步道设计中线（世界坐标 [x, z]）：鱼新一路两侧人行道（x 130→154 可见段）、西支河东岸步道、市民中心上层平台。 */
const FOCUS_YUXIN_NORTH_A: P2 = [129.53, 642.29];
const FOCUS_YUXIN_NORTH_B: P2 = [153.53, 640.22];
const FOCUS_YUXIN_SOUTH_A: P2 = [130.47, 653.25];
const FOCUS_YUXIN_SOUTH_B: P2 = [154.47, 651.18];
const FOCUS_RIVER_A: P2 = [-17.5, 236.34];
const FOCUS_RIVER_B: P2 = [-6.0, 233.67];
const FOCUS_TERRACE_A: P2 = [7.49, -1132.04];
const FOCUS_TERRACE_B: P2 = [53.49, -1132.04];

/** 构造沿设计中线 a→b 往返折叠 `passes` 趟的预偏置链条（抵消 pedestrians.ts 的 +1.5 m 陆侧内退）。 */
function buildFoldedFocusChain(a: P2, b: P2, passes: number): P2[] {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 1e-3 || passes < 1) {
    return [
      [a[0], a[1]],
      [b[0], b[1]],
    ];
  }
  // pedestrians.ts offsetPolyline 右侧法向 n = (-tz, tx)
  const nx = -dz / len;
  const nz = dx / len;
  const out: P2[] = [];
  const push = (x: number, z: number): void => {
    const last = out[out.length - 1];
    if (last && Math.hypot(last[0] - x, last[1] - z) < 0.05) return;
    out.push([x, z]);
  };
  for (let k = 0; k < passes; k++) {
    if (k % 2 === 0) {
      push(a[0] - nx * 1.5, a[1] - nz * 1.5);
      push(b[0] - nx * 1.5, b[1] - nz * 1.5);
    } else {
      push(b[0] + nx * 1.5, b[1] + nz * 1.5);
      push(a[0] + nx * 1.5, a[1] + nz * 1.5);
    }
  }
  return out;
}

/**
 * 重点步行层地面高程补偿：仅市民中心上层平台（台基顶 y=1.62）抬升 +1.47 m
 * （SIDEWALK_Y 0.15 + 1.47 = 1.62，世界坐标 = 地标锚点 (30.49, -1155.04) + 局部坐标）；
 * 其余步道（人行道 / 河堤顶 y=0.15）不抬升。
 */
function focusStrollerSurfaceLift(x: number, z: number): number {
  if (x >= 30.49 - 50 && x <= 30.49 + 50 && z >= -1155.04 + 16 && z <= -1155.04 + 25) {
    return 1.47;
  }
  return 0;
}

function createFocusStrollers(
  ir: CityIR,
  patchFog: (material: THREE.Material) => void,
  receives: boolean,
): PedestrianSystemResult | null {
  const chains: P2[][] = [];
  const north = buildFoldedFocusChain(
    FOCUS_YUXIN_NORTH_A,
    FOCUS_YUXIN_NORTH_B,
    FOCUS_FOLD_PASSES_YUXIN,
  );
  const south = buildFoldedFocusChain(
    FOCUS_YUXIN_SOUTH_A,
    FOCUS_YUXIN_SOUTH_B,
    FOCUS_FOLD_PASSES_YUXIN,
  );
  for (let i = 0; i < FOCUS_YUXIN_COPIES_EACH_SIDE; i++) {
    chains.push(north.map((p): P2 => [p[0], p[1]]));
    chains.push(south.map((p): P2 => [p[0], p[1]]));
  }
  const river = buildFoldedFocusChain(FOCUS_RIVER_A, FOCUS_RIVER_B, FOCUS_FOLD_PASSES_RIVER);
  for (let i = 0; i < FOCUS_RIVER_COPIES; i++) {
    chains.push(river.map((p): P2 => [p[0], p[1]]));
  }
  const terrace = buildFoldedFocusChain(
    FOCUS_TERRACE_A,
    FOCUS_TERRACE_B,
    FOCUS_FOLD_PASSES_TERRACE,
  );
  for (let i = 0; i < FOCUS_TERRACE_COPIES; i++) {
    chains.push(terrace.map((p): P2 => [p[0], p[1]]));
  }
  if (chains.length === 0) return null;
  const syntheticWater = {
    id: 'focus-stroller-walks',
    name: '西支河·重点步行层',
    water_kind: 'river',
    surface: 'polygon',
    polygon: null,
    holes: [],
    centerline: null,
    width_m: null,
    embankment: true,
    owner_cell_id: 'props',
    cell_ids: [],
    railing_chains: chains,
  } as unknown as WaterRecord;
  const synthIr = {
    ...ir,
    roads: [],
    water: [syntheticWater],
    // 合成锚点位移：把「西支河桥」与「湖陵二路×鱼新一路」两个活动热点锚点移到远处 (5000, 5000)，
    // 使 computeHotspots 对 16 条目标步道返回空集 → 每位行人统一按分层随机（s = rng()×全长）
    // 沿折叠步道均匀落位，避免 68% 热点聚集把多名行人叠在同一端点 / 同一位置。
    landmarks: [
      {
        id: 'huling2_xizhi_bridge',
        name: '西支河桥·热点锚点',
        position: [5000, 5000],
        yaw_rad: 0,
      },
    ],
    intersections: [
      {
        id: 'focus-anchor-offset',
        name: '湖陵二路 × 鱼新一路 热点锚点',
        position: [5000, 5000],
        road_ids: [],
      },
    ],
  } as unknown as CityIR;
  const system = createPedestrianSystem(synthIr, {
    count: FOCUS_STROLLER_COUNT,
    seed: FOCUS_STROLLER_SEED,
    patchFog,
    sampleY: focusStrollerSurfaceLift,
    // 近中景重点行人层（16 × 1078 tri）：开启投影以在路面/平台留下自然行人影（+1 主通道 Draw Call）。
    castShadow: true,
    receiveShadow: receives,
  });
  if (system.count <= 0) {
    system.dispose();
    return null;
  }
  return system;
}

export function assemblePropsFromIR(ir: CityIR, options: PropAssemblerOptions = {}): PropAssemblyResult {
  const root = new THREE.Group();
  root.name = 'props';

  const shadows = options.castShadow ?? true;
  const receives = options.receiveShadow ?? true;
  const ctx = new FallbackContext(ir, options.bounds ?? null);
  const collected = createCollectedProps();
  const effectiveSampleY = options.sampleY ?? deriveBridgeSampleY(ir);

  // --- 1. 消费 IR prop_batches（执行严格车行道 / 路口净距校验与迁位） ---
  const batches = Array.isArray(ir?.prop_batches) ? (ir.prop_batches as PropBatchSOA[]) : [];
  for (const batch of batches) {
    mapBatchToCollected(batch, ctx, collected, effectiveSampleY);
  }
  // Shot 09 视线净空：将劈开「新日电动车」招牌电话的近距离单臂灯杆沿人行道平移 2 m
  nudgeShot09SightlineLamp(ctx, effectiveSampleY, collected);
  // Shot 04 商业街 5 个护栏行人入口由 1.99 m 拓宽到 ≈2.54 m（同侧模块弧长顺移）
  widenShot04GuardrailGaps(ctx, collected);

  // --- 2. 缺失类别的确定性补全 ---
  if (options.enableFallback !== false) {
    applyFallback(ctx, collected, effectiveSampleY);
  }

  // --- 2.4 路灯硬不变量最终复核：任何发射路径残留的车行道内/贴边灯杆一律剔除 ---
  collected.lampDouble = collected.lampDouble.filter((p) => isLampOffCarriageway(ctx, p.x, p.z));
  collected.lampSingle = collected.lampSingle.filter((p) => isLampOffCarriageway(ctx, p.x, p.z));

  // --- 2.5 桥面高程兜底 + Living-town 生活化布点 ---
  const effectivePatchFog: PropFogPatch =
    options.patchFog ??
    ((material: THREE.Material) => {
      applyDirectionalHeightFog(material, getDefaultFogUniforms());
    });
  const livingTown = generateLivingTown(
    ctx,
    effectiveSampleY,
    collected.busShelters,
    collected,
  );
  // Shot 09 视线净空：将压在「鑫源建材」店面前的电线杆沿电杆线东移 1.5 m（Wave 11）
  nudgeShot09SightlinePole(ctx, livingTown.utilityPolylines);
  // Shot 09 鱼新一路南侧商铺前停车湾：叠放的两辆三轮车去重叠（Wave 11）
  retuneShot09TricycleBay(ctx, effectiveSampleY, collected);

  // --- 2.55 停放电动自行车最小间距去重（剔除近重合 IR 重复实例） ---
  collected.ebikes = dedupeParkedEbikes(collected.ebikes);

  // --- 2.6 出生点净空硬护栏（QA-10）：7 个出生点 10 m 内不得有任何程序化道具 ---
  // 覆盖路灯 / 信号灯 / 路牌 / 护栏 / 石望柱 / 行道树 / 树池 / 垃圾桶 / 配电箱 / 候车亭 /
  // 停放车辆（电单车、三蹦子、轿车、面包车、老头乐、共享电单车）/ 绿篱 / 垃圾斗 / 快递柜 /
  // 摊亭 / 石球 / 长椅 / 巷弄桌凳花箱 / 电线杆；filter 在所有发射路径之后执行，保证零残留。
  pruneSpawnClearance(collected.platanus);
  pruneSpawnClearance(collected.willow);
  pruneSpawnClearance(collected.poplar);
  pruneSpawnClearance(collected.lampDouble);
  pruneSpawnClearance(collected.lampSingle);
  pruneSpawnClearance(collected.signals);
  pruneSpawnClearance(collected.roadSigns);
  pruneSpawnClearance(collected.guardrail);
  pruneSpawnClearance(collected.balustrade);
  pruneSpawnClearance(collected.busShelters);
  pruneSpawnClearance(collected.treePits);
  pruneSpawnClearance(collected.distributionBoxes);
  pruneSpawnClearance(collected.trashBins);
  pruneSpawnClearance(collected.ebikes);
  pruneSpawnClearance(collected.tricycles);
  pruneSpawnClearance(collected.sedans);
  pruneSpawnClearance(collected.vans);
  pruneSpawnClearance(collected.planterColliders);
  pruneSpawnClearance(livingTown.hedges);
  pruneSpawnClearance(livingTown.laotoule);
  pruneSpawnClearance(livingTown.sharedEbikes);
  pruneSpawnClearance(livingTown.dumpsters);
  pruneSpawnClearance(livingTown.courierLockers);
  pruneSpawnClearance(livingTown.vendorStalls);
  pruneSpawnClearance(livingTown.stoneBollards);
  pruneSpawnClearance(livingTown.parkBenches);
  pruneSpawnClearance(livingTown.alleyVignettes);
  if (livingTown.utilityPolylines.length > 0) {
    livingTown.utilityPolylines = livingTown.utilityPolylines
      .map((run) => run.filter((p) => !inPropSpawnClearance(p[0], p[1])))
      .filter((run) => run.length >= 2);
  }

  // --- 3. 构建 InstancedMesh 资产 ---
  const disposers: Array<() => void> = [];
  const addDisposer = (fn: () => void): void => {
    disposers.push(fn);
  };
  let drawCalls = 0;

  // ---- 树木（法桐 LOD0/LOD1、垂柳、白杨） ----
  let platanus: PlaneTreeInstances | null = null;
  if (collected.platanus.length > 0) {
    const platanusAniso = randomizeTreePlacements(collected.platanus);
    const kit = createPlaneTreeKit({ breeze: true });
    const inst = createPlaneTreeInstances(collected.platanus, {
      kit,
      lodDistance: options.treeLodDistance ?? DEFAULT_TREE_LOD_DISTANCE,
      castShadow: shadows,
      receiveShadow: receives,
    });
    attachPlaneTreeAnisotropy(inst, collected.platanus, platanusAniso);
    platanus = inst;
    root.add(inst.group);
    drawCalls += 2;
    addDisposer(() => {
      inst.dispose();
      kit.lod0.dispose();
      kit.lod1.dispose();
      kit.material.dispose();
    });
  }

  let willow: WillowInstances | null = null;
  if (collected.willow.length > 0) {
    const willowAniso = randomizeTreePlacements(collected.willow);
    const kit = createWillowKit({ breeze: true });
    const inst = createWillowInstances(collected.willow, {
      kit,
      // Wave 8 follow-up：全城未分块垂柳（383 × 224 tri ≈ 86k 阴影通道三角形）不投影；
      // 河岸整体明暗由法桐 LOD0 与 chunked urban-void 植被承担，节省阴影通道预算。
      castShadow: false,
      receiveShadow: receives,
    });
    applyStaticTreeAnisotropy([inst.trunkMesh, inst.curtainMesh], willowAniso);
    willow = inst;
    root.add(inst.group);
    drawCalls += 2;
    addDisposer(() => {
      inst.dispose();
      kit.trunkGeometry.dispose();
      kit.curtainGeometry.dispose();
      kit.trunkMaterial.dispose();
      kit.curtainMaterial.dispose();
      kit.curtainTexture?.dispose();
    });
  }

  let poplar: PoplarInstances | null = null;
  if (collected.poplar.length > 0) {
    const poplarAniso = randomizeTreePlacements(collected.poplar);
    const kit = createPoplarKit();
    const inst = createPoplarInstances(collected.poplar, {
      kit,
      // 全城未分块白杨（远景地平线林带）不投影：远景阴影不可辨，避免阴影通道预算浪费
      castShadow: false,
      receiveShadow: receives,
    });
    applyStaticTreeAnisotropy([inst.mesh], poplarAniso);
    poplar = inst;
    root.add(inst.group);
    drawCalls += 1;
    addDisposer(() => {
      inst.dispose();
      kit.geometry.dispose();
      kit.material.dispose();
    });
  }

  // ---- 路侧黄杨绿篱（本体 + 叶簇 2 个材质组 → 2 个 Draw Call） ----
  if (livingTown.hedges.length > 0) {
    const kit = createRoadsideHedgeKit();
    const mesh = createRoadsideHedges(livingTown.hedges, {
      kit,
      name: 'roadside-hedges',
      castShadow: false, // 全城未分块 InstancedMesh（2 材质组）：投影成本高、阴影价值低，保持不投影
      receiveShadow: receives,
    });
    root.add(mesh);
    drawCalls += 2;
    const meshRef = mesh;
    addDisposer(() => {
      meshRef.removeFromParent();
      meshRef.dispose();
    });
    addDisposer(() => kit.geometry.dispose());
    addDisposer(() => kit.bodyMaterial.dispose());
    addDisposer(() => kit.tuftMaterial.dispose());
  }

  // ---- 车辆共享 kit（静态停放 + 动态车流 + 行驶三蹦子 + 老头乐 / 共享电单车） ----
  const trafficEnabled = options.traffic?.enabled !== false;
  const trafficSelection = trafficEnabled ? selectTrafficRoads(ctx) : null;
  const hasParkedVehicles =
    collected.ebikes.length +
      collected.tricycles.length +
      collected.sedans.length +
      collected.vans.length +
      livingTown.laotoule.length +
      livingTown.sharedEbikes.length >
    0;
  const needVehicleKits =
    hasParkedVehicles || (trafficSelection !== null && trafficSelection.centerlines.length > 0);
  let vehicleKits: VehicleKits | null = null;
  if (needVehicleKits) {
    vehicleKits = createVehicleKits();
    const kitsRef = vehicleKits;
    addDisposer(() => kitsRef.dispose());
  }

  if (vehicleKits) {
    // Static/parked vehicles (thousands of tiny ebikes/tricycles + parked cars)
    // do not cast shadows — only moving traffic and big hero props do.
    if (collected.ebikes.length > 0) {
      const inst = createEbikeInstances(collected.ebikes, { kits: vehicleKits, castShadow: false });
      root.add(inst.mesh);
      drawCalls += 1;
      addDisposer(() => inst.dispose());
    }
    if (collected.tricycles.length > 0) {
      // Wave 11：5 色车漆 + 3 种货厢变体（v0 篷布纸箱 / v1 竹筐水果箱 / v2 捆扎包裹），
      // 邻域 7.5 m 内相邻三轮车颜色与货厢变体互不相同；v1/v2 复用既有车辆材质，
      // 每个活跃变体仅 +1 个 InstancedMesh / Draw Call（最多 +2）。
      const cargoVariants = assignTricycleFleet(collected.tricycles);
      const byCargo: VehiclePlacement[][] = [];
      for (let v = 0; v < TRICYCLE_CARGO_VARIANT_COUNT; v++) byCargo.push([]);
      for (let i = 0; i < collected.tricycles.length; i++) {
        const bucket = Math.min(TRICYCLE_CARGO_VARIANT_COUNT - 1, cargoVariants[i] ?? 0);
        byCargo[bucket]!.push(collected.tricycles[i]!);
      }
      for (let v = 0; v < TRICYCLE_CARGO_VARIANT_COUNT; v++) {
        const list = byCargo[v]!;
        if (list.length === 0) continue;
        if (v === 0) {
          const inst = createTricycleInstances(list, { kits: vehicleKits, castShadow: false });
          root.add(inst.mesh);
          drawCalls += 1;
          addDisposer(() => inst.dispose());
        } else {
          const inst = createTricycleCargoVariantInstances(
            list,
            v,
            vehicleKits.material,
            `parked-tricycles-cargo-v${v}`,
            false,
          );
          if (!inst) continue;
          root.add(inst.mesh);
          drawCalls += 1;
          addDisposer(() => inst.dispose());
        }
      }
    }
    if (collected.sedans.length > 0) {
      const inst = createSedanInstances(collected.sedans, { kits: vehicleKits, castShadow: false });
      root.add(inst.mesh);
      drawCalls += 1;
      addDisposer(() => inst.dispose());
    }
    if (collected.vans.length > 0) {
      const inst = createVanInstances(collected.vans, { kits: vehicleKits, castShadow: false });
      root.add(inst.mesh);
      drawCalls += 1;
      addDisposer(() => inst.dispose());
    }
    if (livingTown.laotoule.length > 0) {
      const inst = createLaotouleInstances(livingTown.laotoule, {
        kits: vehicleKits,
        castShadow: false,
        name: 'parked-laotoule',
      });
      root.add(inst.mesh);
      drawCalls += 1;
      addDisposer(() => inst.dispose());
    }
    if (livingTown.sharedEbikes.length > 0) {
      const inst = createSharedEbikeInstances(livingTown.sharedEbikes, {
        kits: vehicleKits,
        castShadow: false,
        name: 'parked-shared-ebikes',
      });
      root.add(inst.mesh);
      drawCalls += 1;
      addDisposer(() => inst.dispose());
    }
  }

  // ---- 动态车流（TrafficController + 行驶三蹦子） ----
  let traffic: TrafficController | null = null;
  let movingTricycles: MovingTricycleLayer | null = null;
  let trafficEbikeCount = 0;
  let trafficSedanCount = 0;
  let trafficVanCount = 0;
  if (vehicleKits && trafficSelection && trafficSelection.centerlines.length > 0) {
    const counts = computeTrafficCounts(options.traffic, trafficSelection.totalLength);
    const seed = isFiniteNumber(options.traffic?.seed) ? options.traffic!.seed! : DEFAULT_TRAFFIC_SEED;
    if (counts.ebikes + counts.sedans + counts.vans > 0) {
      traffic = new TrafficController(trafficSelection.centerlines, {
        ebikes: counts.ebikes,
        sedans: counts.sedans,
        vans: counts.vans,
        seed,
        kits: vehicleKits,
        castShadow: shadows,
        sampleY: effectiveSampleY,
      });
      root.add(traffic.group);
      drawCalls += traffic.stats.drawCalls;
      trafficEbikeCount = traffic.stats.ebikes;
      trafficSedanCount = traffic.stats.sedans;
      trafficVanCount = traffic.stats.vans;
      const controllerRef = traffic;
      addDisposer(() => controllerRef.dispose());
      nudgeTrafficControllerSpawns(traffic);
    }
    if (counts.tricycles > 0) {
      movingTricycles = createMovingTricycleLayer(
        vehicleKits,
        trafficSelection,
        counts.tricycles,
        (seed ^ 0x9e3779b9) >>> 0,
        shadows,
        effectiveSampleY,
      );
      if (movingTricycles) {
        root.add(movingTricycles.mesh);
        drawCalls += 1;
        const layerRef = movingTricycles;
        addDisposer(() => layerRef.dispose());
      }
    }
  }

  // ---- 静态街道家具（共用一个顶点色材质，各 1 个 Draw Call） ----
  let furnitureUsed = false;
  let utilityLines: OverheadUtilityLineSystem | null = null;
  const addFurniture = (
    kit: FurnitureKit,
    placements: FurniturePlacement[],
    name: string,
    cast: boolean,
  ): void => {
    if (placements.length === 0) return;
    furnitureUsed = true;
    const inst = createFurnitureInstances(kit, placements, {
      name,
      castShadow: cast && shadows,
      receiveShadow: receives,
    });
    root.add(inst.mesh);
    drawCalls += 1;
    addDisposer(() => inst.dispose());
    addDisposer(() => kit.geometry.dispose());
  };

  // Wave 8 follow-up 阴影通道瘦身：全城未分块 InstancedMesh 会把全部实例（跨 3 km）
  // 提交进 ±45 m 平行光阴影通道（renderer.info.render 计入阴影三角形与 draw call）。
  // 护栏（~5.6k 实例 × 60 tri）、路灯（~1.5k × 165–273 tri）、石望柱、树池、绿篱
  // 的阴影收益低/成本高 → 一律不投影；仅保留最轻量的候车亭（12 × 826 ≈ 9.9k tri）
  // 参与投影。前场投影由法桐 LOD0（90 m 内激活）与 blockBuilder 3×3 分块
  // urban-void 树/绿篱承担。
  if (collected.guardrail.length > 0) {
    addFurniture(buildGuardrailKit(), collected.guardrail, 'guardrails', false);
  }
  if (collected.balustrade.length > 0) {
    addFurniture(buildStoneBalustradeKit(), collected.balustrade, 'stone-balustrades', false);
  }
  if (collected.lampDouble.length > 0) {
    addFurniture(buildDoubleArmLampKit(), collected.lampDouble, 'lamps-double-arm', false);
  }
  if (collected.lampSingle.length > 0) {
    addFurniture(buildSingleArmLampKit(), collected.lampSingle, 'lamps-single-arm', false);
  }
  if (collected.busShelters.length > 0) {
    addFurniture(buildBusShelterKit(), collected.busShelters, 'bus-shelters', true);
  }
  if (collected.treePits.length > 0) {
    addFurniture(buildTreePitKit(), collected.treePits, 'tree-pits', false);
  }
  if (collected.distributionBoxes.length > 0) {
    addFurniture(buildDistributionBoxKit(), collected.distributionBoxes, 'distribution-boxes', false);
  }
  if (collected.trashBins.length > 0) {
    addFurniture(buildTrashBinKit(), collected.trashBins, 'trash-bins', false);
  }

  // ---- Living-town 街角小件（垃圾斗 / 快递柜 / 早点水果摊 / 挡车石球，各 1 个 Draw Call） ----
  if (livingTown.dumpsters.length > 0) {
    furnitureUsed = true;
    const kit = buildGreenDumpsterKit();
    const inst = createGreenDumpsters(livingTown.dumpsters, {
      kit,
      name: 'green-dumpsters',
      castShadow: false,
      receiveShadow: receives,
    });
    root.add(inst.mesh);
    drawCalls += 1;
    addDisposer(() => inst.dispose());
    addDisposer(() => kit.geometry.dispose());
  }
  if (livingTown.courierLockers.length > 0) {
    furnitureUsed = true;
    const kit = buildCourierLockerKit();
    const inst = createCourierLockers(livingTown.courierLockers, {
      kit,
      name: 'courier-lockers',
      castShadow: false,
      receiveShadow: receives,
    });
    root.add(inst.mesh);
    drawCalls += 1;
    addDisposer(() => inst.dispose());
    addDisposer(() => kit.geometry.dispose());
  }
  if (livingTown.vendorStalls.length > 0) {
    furnitureUsed = true;
    const kit = buildVendorStallKit();
    const inst = createVendorStalls(livingTown.vendorStalls, {
      kit,
      name: 'vendor-stalls',
      castShadow: false,
      receiveShadow: receives,
    });
    root.add(inst.mesh);
    drawCalls += 1;
    addDisposer(() => inst.dispose());
    addDisposer(() => kit.geometry.dispose());
  }
  if (livingTown.stoneBollards.length > 0) {
    furnitureUsed = true;
    const kit = buildStoneBollardKit();
    const inst = createStoneBollards(livingTown.stoneBollards, {
      kit,
      name: 'stone-bollards',
      castShadow: false,
      receiveShadow: receives,
    });
    root.add(inst.mesh);
    drawCalls += 1;
    addDisposer(() => inst.dispose());
    addDisposer(() => kit.geometry.dispose());
  }
  // ---- 公园 / 河岸长椅（单一 InstancedMesh，共享街道家具顶点色材质） ----
  if (livingTown.parkBenches.length > 0) {
    furnitureUsed = true;
    const kit = buildParkBenchKit();
    const inst = createFurnitureInstances(kit, livingTown.parkBenches, {
      name: 'park-benches',
      castShadow: false,
      receiveShadow: receives,
    });
    root.add(inst.mesh);
    drawCalls += 1;
    addDisposer(() => inst.dispose());
    addDisposer(() => kit.geometry.dispose());
  }
  // ---- 老城街巷墙边生活角（矮桌 + 马扎 + 陶盆绿植 + 菜筐，单一 InstancedMesh） ----
  if (livingTown.alleyVignettes.length > 0) {
    furnitureUsed = true;
    const kit = buildAlleyVignetteKit();
    const inst = createFurnitureInstances(kit, livingTown.alleyVignettes, {
      name: 'alley-vignettes',
      castShadow: false,
      receiveShadow: receives,
    });
    root.add(inst.mesh);
    drawCalls += 1;
    addDisposer(() => inst.dispose());
    addDisposer(() => kit.geometry.dispose());
  }

  // ---- 架空电线杆与下垂电缆（电杆 + 线缆合并各 1 个 Draw Call → 共 2 个） ----
  if (livingTown.utilityPolylines.length > 0) {
    const lines = createOverheadUtilityLines(livingTown.utilityPolylines, {
      y: 0.15,
      maxSpan: 28,
      cablesPerSpan: 3,
      dropEvery: 5,
      seed: 20240817,
      castShadow: false,
      receiveShadow: false,
      name: 'overhead-utility-lines',
    });
    if (lines.poleCount > 0) {
      furnitureUsed = true; // 电杆共用 getFurnitureMaterial()
      utilityLines = lines;
      root.add(lines.group);
      drawCalls += lines.stats.drawCalls;
      addDisposer(() => lines.dispose());
    } else {
      lines.dispose();
    }
  }

  if (furnitureUsed) {
    addDisposer(() => getFurnitureMaterial().dispose());
  }

  // ---- 交通信号灯（最多 3 个 Draw Call：结构 + 灯盘 + 倒计时） ----
  let lights: TrafficLightSystem | null = null;
  let signalPhases = new Map<number, SignalPhaseState>();
  if (collected.signals.length > 0) {
    lights = createTrafficLightSystem(collected.signals, { autoCountdown: true, castShadow: false });
    root.add(lights.group);
    drawCalls += lights.stats.drawCalls;
    signalPhases = initSignalPhases(lights);
    const lightsRef = lights;
    addDisposer(() => lightsRef.dispose());
  }

  // ---- T 型路名牌（最多 2 个 Draw Call：立柱 + 牌面图集） ----
  let signs: RoadNameSignSystem | null = null;
  if (collected.roadSigns.length > 0) {
    signs = createRoadNameSigns(collected.roadSigns, { castShadow: false });
    root.add(signs.group);
    drawCalls += signs.stats.drawCalls;
    const signsRef = signs;
    addDisposer(() => signsRef.dispose());
  }

  // ---- 轻量碰撞体：公交候车亭 / 主要花坛树池 / 沿河石望柱 ----
  const colliders: Array<[number, number, number, number]> = [];
  for (const pl of collected.busShelters) {
    const sc = pl.scale ?? 1;
    pushOrientedRectCollider(colliders, pl.x, pl.z, pl.rotation ?? 0, 2.75 * sc, 1.15 * sc);
  }
  for (const p of collected.planterColliders) {
    pushAxisRectCollider(colliders, p.x, p.z, Math.max(0.5, p.size / 2));
  }
  pushChainedModuleColliders(colliders, collected.balustrade);

  // ---- 材质雾化：统一对所有创建的材质调用一次 patchFog ----
  const patchMaterial: PropFogPatch = effectivePatchFog;
  const patched = new Set<THREE.Material>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mat = mesh.material;
    const list = Array.isArray(mat) ? mat : mat ? [mat] : [];
    for (const m of list) {
      if (!m || patched.has(m)) continue;
      patched.add(m);
      patchMaterial(m);
    }
  });

  // ---- 行人系统（1 个 InstancedMesh → 1 个 Draw Call；内部自行调用 patchFog，
  //      此处传入共享回调并置于雾化遍历之后，避免同一材质被二次补丁） ----
  let pedestrians: PedestrianSystemResult | null = null;
  {
    const ped = createPedestrianSystem(ir, {
      count: DEFAULT_PEDESTRIAN_COUNT,
      patchFog: patchMaterial,
      sampleY: effectiveSampleY,
      // 全城未分块行人 InstancedMesh（140 × 1078 tri ≈ 151k 阴影通道三角形，Wave 11 多形态人形）：
      // 行人投影收益低而阴影通道成本高，统一不投影（Wave 8 follow-up 预算）。
      castShadow: false,
    });
    pedestrians = ped;
    root.add(ped.group);
    drawCalls += ped.stats.drawCalls;
    const pedRef = ped;
    addDisposer(() => pedRef.dispose());
  }

  // ---- 老城街巷补充行人层（1 个 InstancedMesh → 1 个 Draw Call） ----
  let alleyPedestrians: PedestrianSystemResult | null = null;
  {
    const alleyPed = createOldTownAlleyPedestrians(ir, patchMaterial, effectiveSampleY, receives);
    if (alleyPed) {
      alleyPedestrians = alleyPed;
      root.add(alleyPed.group);
      drawCalls += alleyPed.stats.drawCalls;
      const alleyRef = alleyPed;
      addDisposer(() => alleyRef.dispose());
    }
  }

  // ---- 广场访客行人层：市民中心前广场 + 孝贤广场南前庭（单一实例 → +1 个 Draw Call） ----
  let plazaVisitors: PedestrianSystemResult | null = null;
  {
    const plazaPed = createPlazaVisitors(ir, patchMaterial, receives);
    if (plazaPed) {
      plazaVisitors = plazaPed;
      root.add(plazaPed.group);
      drawCalls += plazaPed.stats.drawCalls;
      const plazaRef = plazaPed;
      addDisposer(() => plazaRef.dispose());
    }
  }

  // ---- Wave 11 重点步行层：Shot 09 鱼新一路人行道 + Shot 07 西支河河堤步道 + Shot 12 市民中心上层平台
  //      （独立第 4 个 createPedestrianSystem 实例 → +1 个 Draw Call；不动既有三套系统的 RNG/计数） ----
  let focusStrollers: PedestrianSystemResult | null = null;
  {
    const focusPed = createFocusStrollers(ir, patchMaterial, receives);
    if (focusPed) {
      focusStrollers = focusPed;
      root.add(focusPed.group);
      drawCalls += focusPed.stats.drawCalls;
      const focusRef = focusPed;
      addDisposer(() => focusRef.dispose());
    }
  }

  // ---- 统计 ----
  const instancesByType: Record<string, number> = {};
  const addCount = (key: string, n: number): void => {
    if (n > 0) instancesByType[key] = (instancesByType[key] ?? 0) + n;
  };
  addCount('street_tree', collected.platanus.length + collected.willow.length + collected.poplar.length);
  addCount('street_lamp', collected.lampDouble.length + collected.lampSingle.length);
  addCount('traffic_signal', collected.signals.length);
  addCount('road_sign', collected.roadSigns.length);
  addCount('railing', collected.guardrail.length + collected.balustrade.length);
  addCount('bus_stop', collected.busShelters.length);
  addCount('parked_bike', collected.ebikes.length + collected.tricycles.length);
  addCount('parked_car', collected.sedans.length + collected.vans.length);
  addCount('planter', collected.treePits.length);
  addCount('trash_bin', collected.trashBins.length);
  addCount('other', collected.distributionBoxes.length);
  addCount('moving_ebike', trafficEbikeCount);
  addCount('moving_sedan', trafficSedanCount);
  addCount('moving_van', trafficVanCount);
  addCount('moving_tricycle', movingTricycles?.count ?? 0);
  addCount('roadside_hedge', livingTown.hedges.length);
  addCount('overhead_utility_pole', utilityLines?.poleCount ?? 0);
  addCount('parked_laotoule', livingTown.laotoule.length);
  addCount('parked_shared_ebike', livingTown.sharedEbikes.length);
  addCount('green_dumpster', livingTown.dumpsters.length);
  addCount('courier_locker', livingTown.courierLockers.length);
  addCount('vendor_stall', livingTown.vendorStalls.length);
  addCount('stone_bollard', livingTown.stoneBollards.length);
  addCount('park_bench', livingTown.parkBenches.length);
  addCount(
    'pedestrian',
    (pedestrians?.count ?? 0) +
      (alleyPedestrians?.count ?? 0) +
      (plazaVisitors?.count ?? 0) +
      (focusStrollers?.count ?? 0),
  );
  addCount('alley_vignette', livingTown.alleyVignettes.length);
  let totalInstances = 0;
  for (const n of Object.values(instancesByType)) totalInstances += n;

  const stats: PropAssemblyStats = {
    drawCallsEstimate: drawCalls,
    instancesByType,
    totalInstances,
  };

  // ---- 运行时更新 / 销毁 ----
  let disposed = false;
  let lastCameraPos: THREE.Vector3 | null = null;
  let fallbackElapsed = 0;

  const update = (dt: number, elapsedSec: number, cameraPos?: THREE.Vector3): void => {
    if (disposed) return;
    const dtSafe = Number.isFinite(dt) && dt > 0 ? dt : 0;
    const step = clamp(dtSafe, 0, 0.05);
    const t = Number.isFinite(elapsedSec) ? elapsedSec : (fallbackElapsed += step);
    if (Number.isFinite(t)) fallbackElapsed = t;

    // 树木微风 + 法桐 LOD 重分桶（Wave 9）：不设任何 dt 早退/帧跳过/节流/距离滞回 ——
    // 每次 update() 调用（包括 dt === 0 的瞬移/审计刷新，以及 focusPos 跳跃 > 10 m 时）
    // 都立即以最新 focusPos 重算 90 m LOD 分桶：镜头 90 m 内法桐在同一调用内切入
    // foliageLod0 + barkLod0（castShadow = true），远处切入 LOD1（不投影）。
    setTreeBreezeTime(t);
    if (cameraPos && Number.isFinite(cameraPos.x) && Number.isFinite(cameraPos.z)) {
      lastCameraPos = cameraPos;
    }
    if (platanus) {
      platanus.update(lastCameraPos ?? DEFAULT_CAMERA_POS, t);
    }
    if (willow) willow.update(t);

    // 模拟推进仅限 dt > 0：dt === 0 时只刷新视觉 LOD/微风，不推进也不改写任何
    // 行人 / 车辆 / 信号灯状态（瞬移后首帧位置保持与切换前完全一致）。
    if (dtSafe > 0) {
      if (traffic) traffic.update(dtSafe);
      if (movingTricycles) movingTricycles.update(step);
      if (pedestrians) pedestrians.update(dtSafe, t);
      if (alleyPedestrians) alleyPedestrians.update(dtSafe, t);
      if (plazaVisitors) plazaVisitors.update(dtSafe, t);
      if (focusStrollers) focusStrollers.update(dtSafe, t);
      if (lights) updateSignalPhases(lights, signalPhases, step);
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (let i = disposers.length - 1; i >= 0; i--) {
      try {
        disposers[i]!();
      } catch {
        /* 单个资源销毁失败不应阻断其余清理 */
      }
    }
    disposers.length = 0;
    signalPhases.clear();
    root.removeFromParent();
    root.clear();
  };

  return {
    group: root,
    traffic,
    colliders,
    update,
    stats,
    dispose,
  };
}
