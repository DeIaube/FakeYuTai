import * as THREE from 'three';
import { createXiaoxianPlazaLandmark } from './xiaoxianPlaza';
import { createXizhiRiverBridgeLandmark } from './xizhiRiverBridge';
import { createCountyGovernmentLandmark } from './countyGovernment';
import { createCivicCenterLandmark } from './civicCenter';
import { createFeiyueCommercialHubLandmark } from './feiyueCommercialHub';
import {
  rotateXZ,
  type ColliderSegment,
  type LandmarkBuildOptions,
  type LandmarkBuildResult,
  type LandmarkFactory,
  type LandmarkMaterialMap,
  type LandmarkRecord,
  type LandmarkStats,
} from './types';
import { measureLandmarks } from './types';

export * from './types';
export { createXiaoxianPlazaLandmark } from './xiaoxianPlaza';
export { createXizhiRiverBridgeLandmark } from './xizhiRiverBridge';
export { createCountyGovernmentLandmark } from './countyGovernment';
export { createCivicCenterLandmark } from './civicCenter';
export { createFeiyueCommercialHubLandmark } from './feiyueCommercialHub';

export interface LandmarkRegistryEntry {
  kind: string;
  labelZh: string;
  /** 用于匹配 record.kind / id / name_zh / name 的关键词（小写）。 */
  aliases: string[];
  factory: LandmarkFactory;
}

/**
 * 5 大核心视觉锚点注册表（鱼台南北轴）。
 * 键名与数据管线中的 overrides.geojson 地标 kind 建议保持一致。
 */
export const LANDMARK_REGISTRY: Record<string, LandmarkRegistryEntry> = {
  xiaoxian_plaza: {
    kind: 'xiaoxian_plaza',
    labelZh: '孝贤广场·孝贤阁',
    // 兼容 IR 中的 id 'xiaoxian_square'、geometry_module 'landmark.xiaoxian_square'
    aliases: ['xiaoxian', '孝贤', 'xiaoxian_square'],
    factory: createXiaoxianPlazaLandmark,
  },
  xizhi_river_bridge: {
    kind: 'xizhi_river_bridge',
    labelZh: '湖陵二路西支河桥',
    aliases: ['xizhi', '西支', 'huling2', '湖陵二路西支河'],
    factory: createXizhiRiverBridgeLandmark,
  },
  county_government: {
    kind: 'county_government',
    labelZh: '鱼台县人民政府',
    aliases: ['government', '政府', 'county_gov', 'yutai_county_government'],
    factory: createCountyGovernmentLandmark,
  },
  civic_center: {
    kind: 'civic_center',
    labelZh: '鱼台市民中心·博物馆·图书馆',
    aliases: ['civic', '市民中心', '博物馆', '图书馆', 'museum', 'library', 'yutai_civic_center'],
    factory: createCivicCenterLandmark,
  },
  feiyue_commercial_hub: {
    kind: 'feiyue_commercial_hub',
    labelZh: '飞跃时代广场·人民商场',
    // 兼容 IR 中的 id 'renmin_plaza_feiyue_era' 与“飞跃时代广场”建筑名
    aliases: ['feiyue', '飞跃', '人民商场', 'commercial', '商圈', 'renmin_plaza'],
    factory: createFeiyueCommercialHubLandmark,
  },
};

/** kind → 工厂函数 的扁平映射，便于按 key 直接调用。 */
export const LANDMARK_FACTORIES: Record<string, LandmarkFactory> = Object.fromEntries(
  Object.values(LANDMARK_REGISTRY).map((entry) => [entry.kind, entry.factory]),
);

function normalizeKey(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** 根据 LandmarkRecord 的 kind / id / name_zh / name 解析对应地标条目。 */
export function resolveLandmarkEntry(record: LandmarkRecord | undefined | null): LandmarkRegistryEntry | null {
  if (!record) return null;
  const candidates = [record.kind, record.id, record.name_zh, record.name, record.geometry_module, ...(Array.isArray(record.tags) ? record.tags : [])]
    .map(normalizeKey)
    .filter((key) => key.length > 0);
  for (const candidate of candidates) {
    for (const entry of Object.values(LANDMARK_REGISTRY)) {
      if (candidate === entry.kind) return entry;
      if (entry.aliases.some((alias) => candidate.includes(alias.toLowerCase()))) return entry;
    }
  }
  return null;
}

export interface BuiltLandmark {
  kind: string;
  record?: LandmarkRecord;
  labelZh: string;
  result: LandmarkBuildResult;
  stats: LandmarkStats;
}

export interface LandmarksAssemblyResult {
  group: THREE.Group;
  /** 世界坐标下的碰撞线段 [x1, z1, x2, z2]（已按 anchor_xyz 与 yaw_rad 变换）。 */
  colliders: ColliderSegment[];
  labels: string[];
  landmarks: BuiltLandmark[];
  /** 未匹配到注册表的地标记录（调用方可自行兜底处理）。 */
  skipped: LandmarkRecord[];
}

function toFiniteNumber(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * 一键装配函数：遍历 LandmarkRecord[]，按 anchor_xyz + yaw_rad 落位创建 5 大地标，
 * 并把各地标的局部碰撞线段变换到世界坐标 XZ 平面。
 */
export function buildLandmarks(
  records: LandmarkRecord[] = [],
  materials?: LandmarkMaterialMap,
): LandmarksAssemblyResult {
  const root = new THREE.Group();
  root.name = 'yutai-landmarks';
  const colliders: ColliderSegment[] = [];
  const labels: string[] = [];
  const landmarks: BuiltLandmark[] = [];
  const skipped: LandmarkRecord[] = [];

  for (const record of records) {
    const entry = resolveLandmarkEntry(record);
    if (!entry) {
      skipped.push(record);
      continue;
    }

    const options: LandmarkBuildOptions = { record, materials };
    const result = entry.factory(options);

    const anchor = record.anchor_xyz;
    let anchorX = 0;
    let anchorY = 0;
    let anchorZ = 0;
    if (Array.isArray(anchor)) {
      anchorX = toFiniteNumber(anchor[0], 0);
      anchorY = toFiniteNumber(anchor[1], 0);
      anchorZ = toFiniteNumber(anchor[2], 0);
    } else if (Array.isArray(record.position)) {
      // 兼容 City IR LandmarkRecord.position: [x_east, z_south]
      anchorX = toFiniteNumber(record.position[0], 0);
      anchorZ = toFiniteNumber(record.position[1], 0);
    }
    const yaw = toFiniteNumber(record.yaw_rad ?? record.yaw, 0);

    result.group.position.set(anchorX, anchorY, anchorZ);
    result.group.rotation.y = yaw;
    result.group.updateMatrixWorld(true);
    root.add(result.group);

    // 局部碰撞线段 → 世界坐标
    for (const seg of result.colliders) {
      const [x1, z1] = rotateXZ(seg[0], seg[1], yaw);
      const [x2, z2] = rotateXZ(seg[2], seg[3], yaw);
      colliders.push([x1 + anchorX, z1 + anchorZ, x2 + anchorX, z2 + anchorZ]);
    }

    labels.push(result.labelZh);
    landmarks.push({
      kind: entry.kind,
      record,
      labelZh: result.labelZh,
      result,
      stats: measureLandmarks(result),
    });
  }

  return { group: root, colliders, labels, landmarks, skipped };
}

/** 按 kind 创建单个地标（不落位，直接返回局部坐标结果）。 */
export function createLandmarkByKind(kind: string, options: LandmarkBuildOptions = {}): LandmarkBuildResult | null {
  const entry = LANDMARK_REGISTRY[kind];
  if (!entry) return null;
  return entry.factory(options);
}

/** 返回 5 大地标的统计信息（面数、网格数、碰撞线段数），用于汇报与性能预算。 */
export function measureAllLandmarks(materials?: LandmarkMaterialMap): Array<{ kind: string; labelZh: string; stats: LandmarkStats }> {
  return Object.values(LANDMARK_REGISTRY).map((entry) => {
    const result = entry.factory({ materials });
    return { kind: entry.kind, labelZh: result.labelZh, stats: measureLandmarks(result) };
  });
}
