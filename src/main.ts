import * as THREE from 'three';
import './style.css';
import type { CityIRBundle, RoadRecord } from './ir/schema';
import {
  disposeGroup,
  loadCityIR,
  loadHorizonData,
  buildCityWorld,
  type CityWorldResult,
  type CityWorldStats,
} from './world';
import {
  applyDirectionalHeightFog,
  createPbrLibrary,
  getDefaultFogUniforms,
  getMaterialFogUniforms,
  loadRealFacadeAtlas,
  updateFogUniforms,
  updateFogSunFromLight,
  type FogUniforms,
  type PbrLibrary,
  type RealFacadeAtlas,
  type WaterUpdateParams,
} from './materials';
import { loadRealFacadeManifestFast } from './materials/facadeAtlasLoader';
import { PBR_CATEGORIES } from './materials/pbrLibrary';
import { createSignAtlas, loadSignFont, type SignAtlas } from './signage';
import {
  ATMOSPHERE,
  TIME_OF_DAY_ORDER,
  TIME_OF_DAY_PRESETS,
  createDefaultExits,
  createHorizonRing,
  createPostPipeline,
  createSkyAndLighting,
  type CoreBounds,
  type HorizonExit,
  type HorizonFootprint,
  type HorizonRingHandle,
  type PostPipeline,
  type SkyAndLighting,
  type TimeOfDayPreset,
} from './environment';
import {
  buildLandmarks,
  type LandmarkRecord as LandmarkInputRecord,
  type LandmarksAssemblyResult,
} from './landmarks';
import {
  assemblePropsFromIR,
  type PropAssemblyResult,
  type PropAssemblyStats,
} from './props';
import { getStreetLampMaterial, setStreetLampGlow } from './props/streetFurniture';
import {
  buildYutaiMicroScenes,
  type YutaiMicroScenesResult,
} from './world/yutaiMicroScenes';
import {
  BikeKeyboardInput,
  BikePhysics,
  FIXED_DT,
  MAX_FRAME_DT,
  MAX_SUBSTEPS,
  createPhysicsWorldData,
  type BikeControl,
  type ColliderKind,
  type ColliderSegment,
} from './physics';
import {
  createCameraRig,
  type CameraRig,
  type HandlebarFrame,
} from './camera';
import {
  createHud,
  createMinimap,
  type Hud,
  type HudLandmark,
  type HudUpdateData,
  type Minimap,
  type MinimapData,
} from './ui';
import {
  createSoundscape,
  type Soundscape,
  type SoundscapeState,
} from './audio';

/* -------------------------------------------------------------------------- */
/*  Types & constant configuration                                            */
/* -------------------------------------------------------------------------- */

type BotMode = 'audit' | 'bench' | null;
type PublicCameraMode = 'first' | 'third';
type P2 = [number, number];

interface RendererInfo {
  vendor: string;
  renderer: string;
  calls: number;
  triangles: number;
  geometries: number;
  textures: number;
}

interface YutaiDebugApi {
  ready: boolean;
  getRendererInfo: () => RendererInfo;
  teleport: (x: number, z: number, yaw: number) => void;
  renderOnce: () => void;
}

interface AppRenderState {
  calls: number;
  triangles: number;
  geometries: number;
  textures: number;
}

interface AppStateSnapshot {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  speed: number;
  speedKmh: number;
  /** Live sprint engagement (ShiftLeft / ShiftRight or bot sprint input / physics sprint state). */
  isSprinting: boolean;
  roadName: string;
  nearWater: boolean;
  onBridge: boolean;
  cameraMode: PublicCameraMode;
  render: AppRenderState;
}

interface AppLandmarkInfo {
  id: string;
  name: string;
  x: number;
  z: number;
  spawnX: number;
  spawnZ: number;
  spawnYaw: number;
}

interface BootStageTimings {
  irMs: number;
  assetsMs: number;
  worldMs: number;
  prewarmMs: number;
  firstFrameMs: number;
}

interface BridgeLampGeometryTintBinding {
  emissiveAttr: THREE.BufferAttribute;
  colorAttr: THREE.BufferAttribute | null;
  vertexIndices: number[];
  emissiveBase: Float32Array;
  colorBase: Float32Array | null;
}

interface BridgeLampMaterialTintBinding {
  material: THREE.MeshStandardMaterial;
  colorBase: THREE.Color;
  emissiveBase: THREE.Color;
}

interface AppStats {
  world: CityWorldStats;
  props: PropAssemblyStats;
  landmarks: {
    count: number;
    items: Array<{ kind: string; labelZh: string; triangles: number; meshes: number; colliders: number }>;
  };
  horizonCount: number;
  microScenes: {
    drawCalls: number;
    triangles: number;
    sceneCount: number;
  };
  realFacadeCount: number;
  /** Total facade atlas pages (current 3-page bundle, or 12–20+ full city). */
  facadeAtlasCount: number;
  /** Facade atlas pages decoded / streamed in so far (advances in background). */
  facadeAtlasesLoaded: number;
  bootMs: number;
  bootStages: BootStageTimings;
  /** Unique textures upgraded to maxAnisotropy across boot + background streaming. */
  anisotropyTexturesUpgraded: number;
}

/**
 * Optional duck-typed progressive streaming surface that the 12–20+ WebP
 * full-city facade loader may expose. Every field is optional, so `main.ts`
 * works unchanged with both the current 3-atlas loader and the upcoming
 * progressive streaming loader (zero hard dependency on unmerged exports).
 */
interface ProgressiveFacadeAtlasHooks {
  /** Core-corridor priority readiness barrier: first paint only awaits this. */
  coreReady?: Promise<unknown>;
  priorityReady?: Promise<unknown>;
  initialReady?: Promise<unknown>;
  /** Full-bundle readiness barrier (every atlas page decoded + swapped in). */
  texturesReady?: Promise<unknown>;
  /** Total atlas pages planned / discovered (telemetry aliases). */
  atlasCount?: number;
  totalAtlases?: number;
  atlasTotal?: number;
  totalPages?: number;
  /** Atlas pages already decoded / streamed in (telemetry aliases). */
  loadedAtlases?: number;
  atlasesLoaded?: number;
  loadedAtlasCount?: number;
  loadedPages?: number;
  readyAtlases?: number;
  /** Optional streaming subscriptions; each returns an unsubscribe fn if any. */
  onAtlasLoaded?: (listener: (payload?: unknown) => void) => unknown;
  onPageReady?: (listener: (payload?: unknown) => void) => unknown;
  onTextureReady?: (listener: (payload?: unknown) => void) => unknown;
  /** Optional per-page records that may carry late-bound textures / materials. */
  atlasPages?: readonly unknown[];
  pages?: readonly unknown[];
}

/** Live player pose fed to the HUD / real-streetview comparison window. */
interface PlayerPoseSnapshot {
  x: number;
  z: number;
  heading: number;
  roadName: string;
}

/**
 * `HudUpdateData` plus the real-world coordinate feed `(x, z, heading,
 * roadName)`. Extra properties ride along on the reusable `hudScratch` object
 * so the upcoming real-streetview HUD window reads them with zero per-frame
 * allocation; older `hud.ts` builds simply ignore them.
 */
type HudRealtimeUpdateData = HudUpdateData & {
  /** Real-world planar player position (metres, +X east / +Z south). */
  x: number;
  z: number;
  /** Live player heading yaw (radians, 0 = north, positive CCW). */
  heading: number;
  /** Live resolved road name (matches `getState().roadName`). */
  roadName: string;
};

interface BotInput {
  throttle?: number;
  brake?: number;
  steer?: number;
  sprint?: boolean;
}

interface YutaiAppApi {
  ready: boolean;
  stats: AppStats;
  getState: () => AppStateSnapshot;
  teleport: (x: number, z: number, yawRad?: number) => void;
  setFreeCamera: (pos: [number, number, number], lookAt: [number, number, number]) => void;
  resumeBikeCamera: () => void;
  setCameraMode: (mode: PublicCameraMode) => void;
  setAerialMode: (enabled: boolean) => void;
  setTimeOfDay: (preset: TimeOfDayPreset) => void;
  getTimeOfDay: () => TimeOfDayPreset;
  getRealFacadeCount: () => number;
  /** Live `(x, z, heading, roadName)` pose for the real-streetview HUD window. */
  getPlayerPose: () => PlayerPoseSnapshot;
  setBotInput: (input: BotInput | null) => void;
  stepFrame: (dtSec?: number) => void;
  ringBell: () => void;
  getLandmarks: () => AppLandmarkInfo[];
  getSliceRoute: () => P2[];
}

declare global {
  interface Window {
    __YUTAI_DEBUG__?: YutaiDebugApi;
    __YUTAI_APP__?: YutaiAppApi;
  }
}

interface LandmarkEntry extends AppLandmarkInfo {
  shortName: string;
  color: string;
}

interface RoadProjection {
  x: number;
  z: number;
  /** Continuous polyline coordinate: segIndex + t. */
  u: number;
  segIndex: number;
  t: number;
  dist: number;
}

interface SpawnPoint {
  x: number;
  z: number;
  yaw: number;
}

const CAMERA_FOV_DEG = 72;
const CAMERA_NEAR = 0.1;
const CAMERA_FAR = 12000;
/**
 * 默认出生点沿湖陵二路的目标 z（米，+Z 向南）：位于孝贤广场（x∈[6.2,113.8]，z∈[-58,58]）
 * 北侧约 35 m 的双黄线南行右车道，南望西支河主桥，孝贤广场与孝贤阁（世界 (68, 0)）斜列左前方。
 */
const DEFAULT_SPAWN_Z = -95;
/**
 * 4 车道主干道右侧非机动车道中心距道路中心线的偏移（米）。
 * 湖陵二路路面宽 15 m：双黄线居中，机动车道半宽 4.5 m，机动车与非机动车分界白线在 4.5 m 处，
 * 非机动车道为 4.5–7.5 m（宽 3.0 m），中心 6.0 m。取 5.5 m 让车把与车轮稳居非机动车道内、
 * 不压白线，并远离中央分隔带双挑臂路灯杆（灯杆位于中心线上）。
 */
const RIGHT_LANE_OFFSET_M = 5.5;
/** 达到该路面宽度的道路视为设双黄线/中央灯杆的 4 车道主干道。 */
const ARTERIAL_LANE_MIN_WIDTH_M = 12;
const MINIMAP_SIZE = 180;
const MINIMAP_VIEW_RADIUS = 80;
const GAME_KEY_DIGIT = /^(?:Digit|Numpad)([1-6])$/;
/**
 * Hard cap for the first-paint facade-atlas barrier. With the core-corridor
 * priority promise (progressive 12–20+ loader) this resolves early; for the
 * current 3-atlas bundle it resolves well under 1 s. The cap guarantees
 * `bootMs <= 4,500 ms` even if a full-city multi-atlas bundle is slow.
 */
const FIRST_PAINT_ATLAS_BARRIER_CAP_MS = 2200;
/** Max streamed atlas textures upgraded per rendered frame (zero work if empty). */
const FACADE_UPGRADE_BUDGET_PER_FRAME = 2;

/** HUD / minimap order: 1–6 teleport keys follow this list (yuxin_sinopec appended below). */
const LANDMARK_ORDER = [
  'xiaoxian_square',
  'huling2_xizhi_bridge',
  'renmin_plaza_feiyue_era',
  'yutai_county_government',
  'yutai_civic_center',
] as const;

const LANDMARK_META: Record<string, { name: string; shortName: string; color: string }> = {
  xiaoxian_square: { name: '孝贤广场', shortName: '孝贤广场', color: '#ffd166' },
  huling2_xizhi_bridge: { name: '湖陵二路西支河桥', shortName: '西支河桥', color: '#6fd6ff' },
  renmin_plaza_feiyue_era: {
    name: '人民商场 / 飞跃时代广场商圈',
    shortName: '人民商场',
    color: '#ff9f7a',
  },
  yutai_county_government: { name: '鱼台县人民政府', shortName: '县政府', color: '#ff6b6b' },
  yutai_civic_center: { name: '鱼台市民中心', shortName: '市民中心', color: '#a7f3a0' },
  yuxin_sinopec: { name: '鱼新一路 · 中石化', shortName: '鱼新一路 · 中石化', color: '#ffb56b' },
};

/** Extra (non-IR) landmark id: eastbound 鱼新一路 corridor with the real streetview shophouses. */
const YUXIN_SINOPEC_ID = 'yuxin_sinopec';

/** Compact HUD toast labels for time-of-day cycling (matches hud.ts pill labels). */
const TIME_OF_DAY_LABELS: Readonly<Record<TimeOfDayPreset, string>> = Object.freeze({
  afternoon: '☀ 午后暖阳',
  golden: '🌇 黄金落日',
  dusk: '🌆 华灯初上',
});

/* -------------------------------------------------------------------------- */
/*  Small utilities                                                           */
/* -------------------------------------------------------------------------- */

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function clamp01(v: number): number {
  return clamp(v, 0, 1);
}

function readBotMode(): BotMode {
  const bot = new URLSearchParams(window.location.search).get('bot');
  return bot === 'audit' || bot === 'bench' ? bot : null;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => resolve());
    } else {
      window.setTimeout(resolve, 0);
    }
  });
}

/* -------------------------------------------------------------------------- */
/*  Polyline / road helpers                                                   */
/* -------------------------------------------------------------------------- */

function findRoadByName(ir: CityIRBundle, name: string): RoadRecord | undefined {
  return (ir.roads ?? []).find((road) => road.name === name);
}

function projectOntoPolyline(points: readonly P2[], px: number, pz: number): RoadProjection {
  if (!points || points.length === 0) {
    return { x: px, z: pz, u: 0, segIndex: 0, t: 0, dist: Infinity };
  }
  if (points.length === 1) {
    const p = points[0]!;
    return { x: p[0], z: p[1], u: 0, segIndex: 0, t: 0, dist: Math.hypot(px - p[0], pz - p[1]) };
  }
  let best: RoadProjection = {
    x: points[0]![0],
    z: points[0]![1],
    u: 0,
    segIndex: 0,
    t: 0,
    dist: Infinity,
  };
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const l2 = dx * dx + dz * dz;
    let t = l2 > 1e-9 ? ((px - a[0]) * dx + (pz - a[1]) * dz) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const x = a[0] + dx * t;
    const z = a[1] + dz * t;
    const dist = Math.hypot(px - x, pz - z);
    if (dist < best.dist) {
      best = { x, z, u: i + t, segIndex: i, t, dist };
    }
  }
  return best;
}

function evalPolylineU(points: readonly P2[], u: number): P2 {
  if (points.length === 0) return [0, 0];
  if (points.length === 1) return [points[0]![0], points[0]![1]];
  const maxU = points.length - 1;
  const cu = clamp(u, 0, maxU);
  const i = Math.min(points.length - 2, Math.floor(cu));
  const t = cu - i;
  const a = points[i]!;
  const b = points[i + 1]!;
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/** Extract the sub-polyline between two continuous polyline coordinates. */
function slicePolyline(points: readonly P2[], startU: number, endU: number): P2[] {
  if (points.length < 2) return [];
  const out: P2[] = [];
  const startPt = evalPolylineU(points, startU);
  const endPt = evalPolylineU(points, endU);
  out.push(startPt);
  if (endU > startU) {
    for (let u = Math.floor(startU) + 1; u < endU - 1e-6; u++) {
      const p = points[u];
      if (p) out.push([p[0], p[1]]);
    }
  } else if (endU < startU) {
    for (let u = Math.ceil(startU) - 1; u > endU + 1e-6; u--) {
      const p = points[u];
      if (p) out.push([p[0], p[1]]);
    }
  }
  const last = out[out.length - 1]!;
  if (out.length === 1 || Math.hypot(last[0] - endPt[0], last[1] - endPt[1]) > 0.05) {
    out.push(endPt);
  }
  return out;
}

function isDrivableRoad(road: RoadRecord): boolean {
  if (!road.centerline || road.centerline.length < 2) return false;
  if (!Number.isFinite(road.width_m) || road.width_m < 5) return false;
  switch (road.road_class) {
    case 'footway':
    case 'path':
    case 'pedestrian':
    case 'steps':
    case 'cycleway':
      return false;
    default:
      return true;
  }
}

function findNearestRoadProjection(
  ir: CityIRBundle,
  px: number,
  pz: number,
  predicate: (road: RoadRecord) => boolean,
): { road: RoadRecord; proj: RoadProjection } | null {
  let best: { road: RoadRecord; proj: RoadProjection } | null = null;
  for (const road of ir.roads ?? []) {
    if (!predicate(road)) continue;
    const proj = projectOntoPolyline(road.centerline, px, pz);
    if (!best || proj.dist < best.proj.dist) best = { road, proj };
  }
  return best;
}

/** 右侧骑行车道中心相对道路中心线的横向偏移（米）；窄路自动收窄保持在路缘线内。 */
function rightLaneOffsetForRoad(road: Pick<RoadRecord, 'width_m'> | undefined): number {
  const raw = Number(road?.width_m);
  const width = Number.isFinite(raw) && raw > 0 ? raw : 7;
  if (width >= ARTERIAL_LANE_MIN_WIDTH_M) return RIGHT_LANE_OFFSET_M;
  return Math.max(1.6, Math.min(RIGHT_LANE_OFFSET_M, width * 0.5 - 0.7));
}

/**
 * 将折线按行进方向向右平移 offset 米（右侧法线 = (-tz, tx)：在 +X=东 / +Z=南 坐标系中，
 * 南行时右侧为 -X 西侧，东行时右侧为 +Z 南侧）。折点处采用斜接，平顺过渡。
 */
function offsetPolylineRight(points: readonly P2[], offset: number): P2[] {
  const n = points.length;
  if (n < 2 || offset === 0) return points.map(([x, z]) => [x, z] as P2);
  const out: P2[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = points[Math.max(0, i - 1)]!;
    const cur = points[i]!;
    const next = points[Math.min(n - 1, i + 1)]!;
    let inX = cur[0] - prev[0];
    let inZ = cur[1] - prev[1];
    let inLen = Math.hypot(inX, inZ);
    if (inLen < 1e-6) {
      inX = next[0] - cur[0];
      inZ = next[1] - cur[1];
      inLen = Math.hypot(inX, inZ) || 1;
    }
    inX /= inLen;
    inZ /= inLen;
    let outX = next[0] - cur[0];
    let outZ = next[1] - cur[1];
    let outLen = Math.hypot(outX, outZ);
    if (outLen < 1e-6) {
      outX = inX;
      outZ = inZ;
      outLen = 1;
    }
    outX /= outLen;
    outZ /= outLen;
    const rInX = -inZ;
    const rInZ = inX;
    const rOutX = -outZ;
    const rOutZ = outX;
    let miterX = rInX + rOutX;
    let miterZ = rInZ + rOutZ;
    const miterLen = Math.hypot(miterX, miterZ);
    if (miterLen < 1e-6) {
      miterX = rInX;
      miterZ = rInZ;
    } else {
      miterX /= miterLen;
      miterZ /= miterLen;
    }
    const cosHalf = Math.max(0.35, miterX * rInX + miterZ * rInZ);
    const shift = Math.min(offset / cosHalf, offset * 1.6);
    out.push([cur[0] + miterX * shift, cur[1] + miterZ * shift]);
  }
  return out;
}

/**
 * Verified safe spawn: 湖陵二路 southbound right-hand (west) cycling lane,
 * ~5.5 m to the right of the double-yellow centerline (centre of the 3 m
 * cycling lane between the 4.5 m solid line and the 7.5 m curb) — clear of
 * the median dual-arm street lamps that stand on the centerline — beside
 * 孝贤广场 / 孝贤阁 (now east of the road), facing south down the open
 * carriageway toward the 湖陵二路西支河主桥 at [14.61, 197.47].
 */
function computeDefaultSpawn(ir: CityIRBundle): SpawnPoint {
  const huling = findRoadByName(ir, '湖陵二路');
  const pts = huling?.centerline as P2[] | undefined;
  if (!huling || !pts || pts.length < 2) {
    return { x: -23.93, z: -94.67, yaw: -3.0714 };
  }
  let cx = pts[0]![0];
  let cz = pts[0]![1];
  let tx = 0;
  let tz = 1;
  let bestScore = Infinity;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const dz = b[1] - a[1];
    // Southbound (+Z) segments only; interpolate the exact station at DEFAULT_SPAWN_Z.
    if (dz <= 1e-6) continue;
    if (DEFAULT_SPAWN_Z < a[1] || DEFAULT_SPAWN_Z > b[1]) continue;
    const t = (DEFAULT_SPAWN_Z - a[1]) / dz;
    const score = Math.abs(t - 0.5);
    if (score < bestScore) {
      bestScore = score;
      cx = a[0] + (b[0] - a[0]) * t;
      cz = DEFAULT_SPAWN_Z;
      const len = Math.hypot(b[0] - a[0], dz) || 1;
      tx = (b[0] - a[0]) / len;
      tz = dz / len;
    }
  }
  const lateral = rightLaneOffsetForRoad(huling);
  // Right-hand side when travelling along the southbound tangent (tx, tz): right = (-tz, tx).
  const x = cx - tz * lateral;
  const z = cz + tx * lateral;
  const yaw = Math.atan2(-tx, -tz);
  return { x, z, yaw };
}

/**
 * Per-landmark hero focal point + approach lane configuration.
 *
 * `focal` is the visible landmark front / hero structure used for `spawnYaw`
 * and for the HUD/minimap landmark anchor; each spawn is positioned in the
 * right-hand lane along the approach direction so the rider teleports cleanly
 * onto asphalt (or the landmark's forecourt approach lane when the hero
 * structure sits deeper than 60 m inside a plaza with no IR carriageway) at a
 * 35–60 m hero viewing distance.
 */
interface LandmarkSpawnTarget {
  /** Visible hero focal point [x_east, z_south]. */
  focal: readonly [number, number];
  /** IR carriageway id providing the approach lane; omitted for forecourt lanes. */
  roadId?: string;
  /** Reference [x, z] projected onto `roadId` to pick the spawn station; defaults to `focal`. */
  stationPoint?: readonly [number, number];
  /** Travel direction along the road polyline at the station: +1 follows vertices, -1 reverses. */
  travel?: 1 | -1;
  /** Step back this many metres along the road from the focal projection (bridge approach). */
  stepBackM?: number;
  /** Right-hand lane offset from the centerline (m); defaults to `rightLaneOffsetForRoad`. */
  laneOffset?: number;
  /**
   * Forecourt approach lane for deep-set hero complexes whose visible front sits
   * >60 m behind its plaza edge (no IR carriageway within hero range):
   * `center` = lane centerline [x, z], `dir` = travel direction [dx, dz].
   */
  forecourtLane?: {
    center: readonly [number, number];
    dir: readonly [number, number];
  };
}

interface LandmarkSpawnResult {
  spawnX: number;
  spawnZ: number;
  spawnYaw: number;
  focalX: number;
  focalZ: number;
}

const LANDMARK_SPAWN_TARGETS: Readonly<Record<string, LandmarkSpawnTarget>> = Object.freeze({
  xiaoxian_square: {
    // 孝贤广场 content sits east of 湖陵二路 (plaza x∈[6.2,113.8]; 闵子骞像
    // x=38 on the main axis, 孝贤阁 x=68 behind it): project the plaza hero
    // axis onto 湖陵二路 and spawn ~44 m back in the northbound right-hand
    // (east) cycle lane — never on the 0.0 m double-yellow centerline.
    focal: [38, 0],
    roadId: 'rd_0003',
  },
  huling2_xizhi_bridge: {
    // Bridge span center (14.61, 197.47): step back 46 m north along 湖陵二路
    // in the southbound right-hand (west, 5.5 m off-centerline) riding lane,
    // facing south down the span & bridgehead stone pylons (~45.5 m away).
    focal: [14.61, 197.47],
    roadId: 'rd_0003',
    stepBackM: 46,
    travel: 1,
  },
  renmin_plaza_feiyue_era: {
    // Hero south entrance (480.18, 770.0) sits ~120 m south of 鱼新一路 inside
    // the pedestrian commercial block: approach north along the forecourt
    // axis, spawning 42.6 m back in the right-hand (east) lane (+2.6 m).
    focal: [480.18, 770.0],
    forecourtLane: { center: [480.18, 812.5], dir: [0, -1] },
    laneOffset: 2.6,
  },
  yutai_county_government: {
    // Main south facade (28.62, -895.63) faces the rd_0031 loop: stand on its
    // north segment at x≈58 riding westbound (right-hand lane = north side,
    // 2.8 m off-centerline), ~52.5 m from the facade / ~38 m from the anchor.
    focal: [28.62, -895.63],
    roadId: 'rd_0031',
    stationPoint: [58, -849],
    travel: 1,
  },
  yutai_civic_center: {
    // Main south facade (30.49, -1143.04) sits ~130 m east of 湖陵二路: use
    // the civic forecourt approach axis heading north, spawning 46.1 m back
    // in the right-hand (east) lane (+2.6 m), clear of the plaza sculpture.
    focal: [30.49, -1143.04],
    forecourtLane: { center: [30.49, -1097], dir: [0, -1] },
    laneOffset: 2.6,
  },
});

/** Evaluate a polyline frame (position + unit tangent) at continuous index `u`. */
function polylineFrameAtU(
  points: readonly P2[],
  u: number,
): { x: number; z: number; tx: number; tz: number } {
  const maxU = points.length - 1;
  const cu = clamp(u, 0, maxU);
  const i = Math.min(points.length - 2, Math.floor(cu));
  const t = cu - i;
  const a = points[i]!;
  const b = points[i + 1] ?? a;
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.hypot(dx, dz) || 1;
  return {
    x: a[0] + dx * t,
    z: a[1] + dz * t,
    tx: dx / len,
    tz: dz / len,
  };
}

/** Cumulative arc length of a projection returned by `projectOntoPolyline`. */
function polylineArcLengthAt(points: readonly P2[], proj: RoadProjection): number {
  let s = 0;
  for (let i = 0; i < proj.segIndex; i += 1) {
    const a = points[i]!;
    const b = points[i + 1] ?? a;
    s += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  const a = points[proj.segIndex]!;
  const b = points[proj.segIndex + 1] ?? a;
  return s + proj.t * Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/** Sample position + unit tangent at an arc-length distance along a polyline. */
function samplePolylineAtDistance(
  points: readonly P2[],
  distance: number,
): { x: number; z: number; tx: number; tz: number } {
  if (points.length === 0) return { x: 0, z: 0, tx: 1, tz: 0 };
  if (points.length === 1) {
    const p = points[0]!;
    return { x: p[0], z: p[1], tx: 1, tz: 0 };
  }
  let remaining = Math.max(0, distance);
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const segLen = Math.hypot(dx, dz);
    if (segLen < 1e-9) continue;
    if (remaining <= segLen || i === points.length - 2) {
      const t = clamp01(remaining / segLen);
      return {
        x: a[0] + dx * t,
        z: a[1] + dz * t,
        tx: dx / segLen,
        tz: dz / segLen,
      };
    }
    remaining -= segLen;
  }
  const last = points[points.length - 1]!;
  return { x: last[0], z: last[1], tx: 1, tz: 0 };
}

/** Safe landmark viewpoint in the right-hand lane, facing the visible hero focal point. */
function computeLandmarkSpawn(
  ir: CityIRBundle,
  record: { id?: string; position?: [number, number] },
): LandmarkSpawnResult {
  const spec = record.id ? LANDMARK_SPAWN_TARGETS[record.id] : undefined;

  if (spec) {
    const [focalX, focalZ] = spec.focal;
    if (spec.forecourtLane) {
      const { center, dir } = spec.forecourtLane;
      const dirLen = Math.hypot(dir[0], dir[1]) || 1;
      const tx = dir[0] / dirLen;
      const tz = dir[1] / dirLen;
      // Right-hand normal for travel direction (tx, tz) in +X east / +Z south.
      const rx = -tz;
      const rz = tx;
      const lateral = spec.laneOffset ?? 2.6;
      const spawnX = center[0] + rx * lateral;
      const spawnZ = center[1] + rz * lateral;
      const spawnYaw = Math.atan2(-(focalX - spawnX), -(focalZ - spawnZ));
      return { spawnX, spawnZ, spawnYaw, focalX, focalZ };
    }

    const road = spec.roadId
      ? (ir.roads ?? []).find((item) => item.id === spec.roadId)
      : undefined;
    const pts = road?.centerline as P2[] | undefined;
    if (road && pts && pts.length >= 2) {
      let frame: { x: number; z: number; tx: number; tz: number };
      let lateral: number;
      if (spec.stepBackM !== undefined) {
        const proj = projectOntoPolyline(pts, focalX, focalZ);
        const s = polylineArcLengthAt(pts, proj) - spec.stepBackM;
        frame = samplePolylineAtDistance(pts, s);
        if ((spec.travel ?? 1) < 0) {
          frame.tx = -frame.tx;
          frame.tz = -frame.tz;
        }
        lateral = spec.laneOffset ?? rightLaneOffsetForRoad(road);
      } else {
        const station = spec.stationPoint ?? spec.focal;
        const proj = projectOntoPolyline(pts, station[0], station[1]);
        frame = polylineFrameAtU(pts, proj.u);
        let side = 1;
        if (spec.travel === undefined) {
          // Auto-pick the right-hand lane on the landmark side of the road.
          const rx = -frame.tz;
          const rz = frame.tx;
          side = (focalX - frame.x) * rx + (focalZ - frame.z) * rz >= 0 ? 1 : -1;
        } else if (spec.travel < 0) {
          frame.tx = -frame.tx;
          frame.tz = -frame.tz;
        }
        lateral = (spec.laneOffset ?? rightLaneOffsetForRoad(road)) * side;
      }
      const rx = -frame.tz;
      const rz = frame.tx;
      const spawnX = frame.x + rx * lateral;
      const spawnZ = frame.z + rz * lateral;
      const spawnYaw = Math.atan2(-(focalX - spawnX), -(focalZ - spawnZ));
      return { spawnX, spawnZ, spawnYaw, focalX, focalZ };
    }

    // Road data unavailable: keep the hero anchor as the fallback spawn.
    return { spawnX: focalX, spawnZ: focalZ, spawnYaw: 0, focalX, focalZ };
  }

  // Generic fallback for any extra IR landmark not covered by the table above.
  const pos = record.position;
  if (!pos) return { spawnX: 0, spawnZ: 0, spawnYaw: 0, focalX: 0, focalZ: 0 };
  const [lx, lz] = pos;
  const near = findNearestRoadProjection(ir, lx, lz, isDrivableRoad);
  if (!near) return { spawnX: lx, spawnZ: lz, spawnYaw: 0, focalX: lx, focalZ: lz };
  const { road, proj } = near;
  const a = road.centerline[proj.segIndex]!;
  const b = road.centerline[proj.segIndex + 1] ?? a;
  const tx = b[0] - a[0];
  const tz = b[1] - a[1];
  const tlen = Math.hypot(tx, tz) || 1;
  const rx = -tz / tlen;
  const rz = tx / tlen;
  const lateral = rightLaneOffsetForRoad(road) * ((lx - proj.x) * rx + (lz - proj.z) * rz >= 0 ? 1 : -1);
  const sx = proj.x + rx * lateral;
  const sz = proj.z + rz * lateral;
  const spawnYaw = Math.atan2(-(lx - sx), -(lz - sz));
  return { spawnX: sx, spawnZ: sz, spawnYaw, focalX: lx, focalZ: lz };
}

/**
 * Quick-jump spawn on 鱼新一路 at x ≈ 408: the eastbound right-hand lane
 * (~2.8 m south of the 7 m centerline, safely on asphalt and ~18 m clear of
 * the watermelon stall / Sinopec / school colliders) facing east-northeast
 * toward the 中石化 SINOPEC ↔ 谷亭镇建设小学 corridor midpoint
 * (451.0, 622.35) — 43.2 m away, with Sinopec ~37.8 m and the school gate
 * ~52.4 m to either side of the approach lane.
 */
function computeYuxinSinopecSpawn(ir: CityIRBundle): {
  viewX: number;
  viewZ: number;
  spawnX: number;
  spawnZ: number;
  spawnYaw: number;
} {
  const viewX = 451.0;
  const viewZ = 622.35;
  const fallback = {
    viewX,
    viewZ,
    spawnX: 408.18,
    spawnZ: 628.26,
    spawnYaw: -1.4337,
  };
  const yuxin = findRoadByName(ir, '鱼新一路');
  const pts = yuxin?.centerline as P2[] | undefined;
  if (!yuxin || !pts || pts.length < 2) return fallback;
  const targetX = 408;
  let cx = NaN;
  let cz = NaN;
  let tx = 0;
  let tz = -1;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const lo = Math.min(a[0], b[0]);
    const hi = Math.max(a[0], b[0]);
    if (targetX < lo - 1e-6 || targetX > hi + 1e-6 || Math.abs(b[0] - a[0]) < 1e-9) continue;
    const t = (targetX - a[0]) / (b[0] - a[0]);
    cx = targetX;
    cz = a[1] + (b[1] - a[1]) * t;
    let dx = b[0] - a[0];
    let dz = b[1] - a[1];
    const len = Math.hypot(dx, dz) || 1;
    dx /= len;
    dz /= len;
    // Orient the tangent eastbound (+X) toward the Sinopec school corridor.
    if (dx < 0) {
      dx = -dx;
      dz = -dz;
    }
    tx = dx;
    tz = dz;
    break;
  }
  if (!Number.isFinite(cx) || !Number.isFinite(cz)) return fallback;
  // Eastbound right-hand side = (-tz, tx) = south side (+Z) in local ENU.
  const lateral = rightLaneOffsetForRoad(yuxin);
  const spawnX = cx - tz * lateral;
  const spawnZ = cz + tx * lateral;
  const spawnYaw = Math.atan2(-(viewX - spawnX), -(viewZ - spawnZ));
  return {
    viewX,
    viewZ,
    spawnX,
    spawnZ,
    spawnYaw,
  };
}

/**
 * Real 1.14 km vertical slice route computed from `ir.roads`:
 * 湖陵二路 southbound right-hand (west) cycling lane from the default spawn
 * beside 孝贤广场 across 西支河主桥 to the 湖陵二路 × 鱼新一路 intersection,
 * then east along 鱼新一路's right-hand (south) lane to 人民商场.
 */
function computeSliceRoute(ir: CityIRBundle, spawn: SpawnPoint): P2[] {
  const huling = findRoadByName(ir, '湖陵二路');
  const yuxin = findRoadByName(ir, '鱼新一路');
  const renmin = (ir.landmarks ?? []).find((lm) => lm.id === 'renmin_plaza_feiyue_era');
  if (!huling || !yuxin || !renmin) return [];
  const hPts = huling.centerline as P2[];
  const yPts = yuxin.centerline as P2[];
  if (hPts.length < 2 || yPts.length < 2) return [];

  const inter = (ir.intersections ?? []).find(
    (item) => (item.name ?? '').includes('湖陵二路') && (item.name ?? '').includes('鱼新一路'),
  );
  const interPos: P2 = inter?.position ? [inter.position[0], inter.position[1]] : [42, 655.27];

  // Trace the whole slice corridor from north of 孝贤广场: include the default
  // spawn station when it lies north of the landmark origin so the benchmark
  // route starts exactly at the spawn.
  const xiaoxian = (ir.landmarks ?? []).find((lm) => lm.id === 'xiaoxian_square');
  const spawnProj = projectOntoPolyline(hPts, spawn.x, spawn.z);
  const originProj = xiaoxian?.position
    ? projectOntoPolyline(hPts, xiaoxian.position[0], xiaoxian.position[1])
    : spawnProj;
  const startProj = originProj.u <= spawnProj.u ? originProj : spawnProj;
  const hEndProj = projectOntoPolyline(hPts, interPos[0], interPos[1]);
  // Southbound leg on the right-hand (west) cycling lane.
  const route: P2[] = offsetPolylineRight(
    slicePolyline(hPts, startProj.u, hEndProj.u),
    rightLaneOffsetForRoad(huling),
  );

  const yStartProj = projectOntoPolyline(yPts, interPos[0], interPos[1]);
  const renminPos = renmin.position;
  const yEndProj = projectOntoPolyline(yPts, renminPos[0], renminPos[1]);
  const eastRoute = slicePolyline(yPts, yStartProj.u, yEndProj.u);
  if (eastRoute.length >= 2) {
    // Sanity: the 鱼新一路 leg should head east (+X) toward 人民商场.
    const first = eastRoute[0]!;
    const last = eastRoute[eastRoute.length - 1]!;
    const oriented = last[0] >= first[0] - 1 ? eastRoute : [...eastRoute].reverse();
    // Eastbound leg on the right-hand (south, +Z) cycling lane.
    for (const p of offsetPolylineRight(oriented, rightLaneOffsetForRoad(yuxin))) {
      route.push(p);
    }
  }

  // Drop consecutive duplicates.
  const deduped: P2[] = [];
  for (const p of route) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.hypot(prev[0] - p[0], prev[1] - p[1]) < 0.05) continue;
    deduped.push(p);
  }
  return deduped;
}

/** Accurate horizon exits from real IR primary/secondary road endpoints + river exits. */
function buildHorizonExits(ir: CityIRBundle, coreBounds: CoreBounds): HorizonExit[] {
  const exits: HorizonExit[] = [];
  const TOL = 12;
  for (const road of ir.roads ?? []) {
    if (!road.name) continue;
    if (road.road_class !== 'primary' && road.road_class !== 'secondary') continue;
    const pts = road.centerline as P2[];
    if (!pts || pts.length < 2) continue;
    const endpoints: Array<[number, number]> = [
      [0, 1],
      [pts.length - 1, pts.length - 2],
    ];
    for (const [idx, otherIdx] of endpoints) {
      const p = pts[idx]!;
      const q = pts[otherIdx]!;
      const dMinX = Math.abs(p[0] - coreBounds.minX);
      const dMaxX = Math.abs(p[0] - coreBounds.maxX);
      const dMinZ = Math.abs(p[1] - coreBounds.minZ);
      const dMaxZ = Math.abs(p[1] - coreBounds.maxZ);
      const d = Math.min(dMinX, dMaxX, dMinZ, dMaxZ);
      if (d > TOL) continue;
      let px = p[0];
      let pz = p[1];
      let ox = p[0] - q[0];
      let oz = p[1] - q[1];
      if (d === dMinX) {
        px = coreBounds.minX;
        ox = Math.min(ox, -1);
      } else if (d === dMaxX) {
        px = coreBounds.maxX;
        ox = Math.max(ox, 1);
      } else if (d === dMinZ) {
        pz = coreBounds.minZ;
        oz = Math.min(oz, -1);
      } else {
        pz = coreBounds.maxZ;
        oz = Math.max(oz, 1);
      }
      const len = Math.hypot(ox, oz) || 1;
      exits.push({
        id: `${road.id}-${idx === 0 ? 'a' : 'b'}`,
        name: road.name,
        kind: 'road',
        position: [px, pz],
        direction: [ox / len, oz / len],
        width: Math.max(7, road.width_m),
      });
    }
  }

  const defaults = createDefaultExits(coreBounds);
  for (const exit of defaults) {
    if (exit.kind === 'river') exits.push(exit);
  }
  if (!exits.some((exit) => exit.kind === 'road')) return defaults;
  return exits;
}

/* -------------------------------------------------------------------------- */
/*  Landmark fog patch (transparent / signage materials left untouched)       */
/* -------------------------------------------------------------------------- */

function patchLandmarkFog(root: THREE.Object3D, fogUniforms: FogUniforms): void {
  const seen = new Set<THREE.Material>();
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    const material = mesh.material;
    const list = Array.isArray(material) ? material : material ? [material] : [];
    for (const mat of list) {
      if (!mat || seen.has(mat)) continue;
      seen.add(mat);
      const standard = mat as THREE.MeshStandardMaterial;
      if (!standard.isMeshStandardMaterial) continue;
      // Keep alpha / glass / LED signage materials untouched.
      if (standard.transparent || standard.opacity < 0.999) continue;
      if (standard.depthWrite === false) continue;
      if (standard.alphaTest > 0) continue;
      const userData = standard.userData as Record<string, unknown> | undefined;
      if (userData && userData.signage === true) continue;
      applyDirectionalHeightFog(standard, fogUniforms);
    }
  });
}

function normalizeColliderKind(kind: string | undefined): ColliderKind {
  switch (kind) {
    case 'wall':
    case 'railing':
    case 'fence':
    case 'building':
    case 'obstacle':
      return kind;
    default:
      return 'obstacle';
  }
}

/* -------------------------------------------------------------------------- */
/*  Xizhi River Bridge deck road-name resolution                              */
/* -------------------------------------------------------------------------- */

const XIZHI_BRIDGE_ROAD_NAME = '西支河大桥';
/** IR landmark anchor / yaw for `huling2_xizhi_bridge` (group transform). */
const XIZHI_BRIDGE_ANCHOR_X = 14.61;
const XIZHI_BRIDGE_ANCHOR_Z = 197.47;
const XIZHI_BRIDGE_YAW_RAD = 0.0249;
const XIZHI_BRIDGE_YAW_COS = Math.cos(XIZHI_BRIDGE_YAW_RAD);
const XIZHI_BRIDGE_YAW_SIN = Math.sin(XIZHI_BRIDGE_YAW_RAD);
/** Bridge child-group X offset (`X_SHIFT` in xizhiRiverBridge.ts). */
const XIZHI_BRIDGE_LOCAL_X_SHIFT = -1.51;
/** Deck span bounds from xizhiRiverBridge.ts (`HALF_LEN` / `SIDEWALK_OUTER`). */
const XIZHI_BRIDGE_DECK_HALF_LEN = 52;
const XIZHI_BRIDGE_DECK_HALF_WIDTH = 12.5;
/**
 * Hero landmark approach corridors whose authored avenue name differs from
 * the nearest IR carriageway lookup (both riders stand ~50–125 m off-road on
 * the landmark forecourt / plaza axis):
 *  - 人民商场 / 飞跃时代广场 hub + forecourt (Shot 10) -> 鱼新二路
 *  - 鱼台县人民政府 civic avenue + forecourt (Shot 11) -> 北环路
 */
const FEIYUE_HUB_ROAD_NAME = '鱼新二路';
const FEIYUE_HUB_ZONE_MIN_X = 420;
const FEIYUE_HUB_ZONE_MAX_X = 560;
const FEIYUE_HUB_ZONE_MIN_Z = 690;
const FEIYUE_HUB_ZONE_MAX_Z = 900;
const COUNTY_GOV_ROAD_NAME = '北环路';
const COUNTY_GOV_ZONE_MIN_X = -35;
const COUNTY_GOV_ZONE_MAX_X = 105;
const COUNTY_GOV_ZONE_MIN_Z = -940;
const COUNTY_GOV_ZONE_MAX_Z = -780;
/**
 * Bridge-local road centerline samples (local x, local z) within the deck span,
 * derived from `ROAD_CENTERLINE` in xizhiRiverBridge.ts. The deck is a curved
 * strip ±12.5 m wide around this centerline for local z ∈ [-52, +52].
 */
const XIZHI_BRIDGE_CENTERLINE_SAMPLES: ReadonlyArray<readonly [number, number]> = [
  [-52, -2.24],
  [-47.766, -1.352],
  [-42.869, -0.343],
  [-37.909, 0.003],
  [37.044, -0.003],
  [42.034, -0.077],
  [46.863, -1.348],
  [51.703, -2.609],
  [52, -2.69],
];

function xizhiBridgeCenterX(localZ: number): number {
  const samples = XIZHI_BRIDGE_CENTERLINE_SAMPLES;
  const first = samples[0]!;
  if (localZ <= first[0]) return first[1];
  for (let i = 1; i < samples.length; i += 1) {
    const a = samples[i - 1]!;
    const b = samples[i]!;
    if (localZ <= b[0]) {
      const span = b[0] - a[0];
      const t = span > 1e-9 ? (localZ - a[0]) / span : 0;
      return a[1] + (b[1] - a[1]) * t;
    }
  }
  return samples[samples.length - 1]![1];
}

/** True when a world XZ point lies on the 西支河大桥 bridge deck span. */
function isOnXizhiBridgeDeck(worldX: number, worldZ: number): boolean {
  const dx = worldX - XIZHI_BRIDGE_ANCHOR_X;
  const dz = worldZ - XIZHI_BRIDGE_ANCHOR_Z;
  // Inverse of landmark-group rotation.y = yaw (rotateXZ: x'=x cos+z sin, z'=-x sin+z cos).
  // Precomputed cos/sin keeps the per-frame resolver allocation/trig free.
  const localX = dx * XIZHI_BRIDGE_YAW_COS - dz * XIZHI_BRIDGE_YAW_SIN;
  const localZ = dx * XIZHI_BRIDGE_YAW_SIN + dz * XIZHI_BRIDGE_YAW_COS;
  if (
    localZ < -XIZHI_BRIDGE_DECK_HALF_LEN ||
    localZ > XIZHI_BRIDGE_DECK_HALF_LEN
  ) {
    return false;
  }
  const bridgeLocalX = localX - XIZHI_BRIDGE_LOCAL_X_SHIFT;
  return (
    Math.abs(bridgeLocalX - xizhiBridgeCenterX(localZ)) <=
    XIZHI_BRIDGE_DECK_HALF_WIDTH
  );
}

/* -------------------------------------------------------------------------- */
/*  Zone road-name resolver (hero landmark forecourts + bridge deck)          */
/* -------------------------------------------------------------------------- */

/** Resolve the displayed road name with zero allocations on the 60 Hz path. */
function resolveZoneRoadName(worldX: number, worldZ: number, baseRoadName: string): string {
  if (isOnXizhiBridgeDeck(worldX, worldZ)) return XIZHI_BRIDGE_ROAD_NAME;
  if (
    worldX >= FEIYUE_HUB_ZONE_MIN_X &&
    worldX <= FEIYUE_HUB_ZONE_MAX_X &&
    worldZ >= FEIYUE_HUB_ZONE_MIN_Z &&
    worldZ <= FEIYUE_HUB_ZONE_MAX_Z
  ) {
    return FEIYUE_HUB_ROAD_NAME;
  }
  if (
    worldX >= COUNTY_GOV_ZONE_MIN_X &&
    worldX <= COUNTY_GOV_ZONE_MAX_X &&
    worldZ >= COUNTY_GOV_ZONE_MIN_Z &&
    worldZ <= COUNTY_GOV_ZONE_MAX_Z
  ) {
    return COUNTY_GOV_ROAD_NAME;
  }
  return baseRoadName;
}

/* -------------------------------------------------------------------------- */
/*  Boot                                                                      */
/* -------------------------------------------------------------------------- */

async function boot(): Promise<void> {
  const bootStartedAt = performance.now();
  const searchParams = new URLSearchParams(window.location.search);
  const botMode = readBotMode();
  const dprLocked = searchParams.get('dpr') === '1' || botMode === 'bench';
  document.documentElement.dataset.bot = botMode ?? 'interactive';

  const statusEl = document.getElementById('boot-status');
  const progressEl = document.getElementById('boot-progress');
  const splashEl = document.getElementById('boot-splash');

  function setBootStep(text: string, progress: number): void {
    if (statusEl) statusEl.textContent = text;
    if (progressEl) progressEl.style.width = `${progress}%`;
  }

  function hideSplashInstant(): void {
    if (splashEl) (splashEl as HTMLElement).style.display = 'none';
  }

  function hideSplashGracefully(): void {
    if (!splashEl) return;
    splashEl.classList.add('is-hiding');
    window.setTimeout(() => splashEl.classList.add('is-hidden'), 850);
  }

  if (botMode) hideSplashInstant();
  setBootStep('加载鱼台城市数据', 10);

  const container = document.querySelector<HTMLElement>('#app');
  if (!container) throw new Error('Missing #app container.');

  function targetPixelRatio(): number {
    if (dprLocked) return 1;
    return Math.min(window.devicePixelRatio || 1, 2);
  }

  /* ------------------------------ Renderer ------------------------------- */
  // When post-processing is active (default) the scene renders through the
  // post pipeline's 4× MSAA render target, so the canvas backbuffer does not
  // need a redundant hardware MSAA allocation; `?nopost=1` (direct
  // `renderer.render` path) keeps native canvas antialiasing.
  const disablePost = searchParams.get('nopost') === '1';
  const renderer = new THREE.WebGLRenderer({
    antialias: disablePost,
    powerPreference: 'high-performance',
  });
  const gl = renderer.getContext();
  if (typeof WebGL2RenderingContext === 'undefined' || !(gl instanceof WebGL2RenderingContext)) {
    throw new Error('WebGL2 is required to run Bike Around Yutai.');
  }
  renderer.setPixelRatio(targetPixelRatio());
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.shadowMap.enabled = true;
  // r188: PCFShadowMap only — PCFSoftShadowMap is removed / deprecated.
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.domElement.setAttribute('aria-label', 'Bike Around Yutai WebGL 场景');
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(
    CAMERA_FOV_DEG,
    window.innerWidth / Math.max(1, window.innerHeight),
    CAMERA_NEAR,
    CAMERA_FAR,
  );
  camera.rotation.order = 'YXZ';

  /* --------------------------- Atmosphere base --------------------------- */
  const atmosphere: SkyAndLighting = createSkyAndLighting({
    renderer,
    scene,
    exposure: 1.0,
  });
  renderer.toneMappingExposure = 1.0;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  /* ---------------------- Selective bloom post-processing ----------------- */
  const postPipeline: PostPipeline = createPostPipeline(renderer, scene, camera, {
    enabled: !disablePost,
    timeOfDay: 'afternoon',
  });
  // Accumulate renderer.info across every composer pass (scene + bloom + output)
  // instead of letting each internal render call reset the counters, so
  // getState().render.calls reports true per-frame draw calls.
  renderer.info.autoReset = false;

  /* ---------------------- Parallel boot bootstrap ------------------------- */
  // Zero-clamp macrotask yield: MessageChannel posts a task without
  // setTimeout's 1–4 ms clamp, so pending fetch / blob / createImageBitmap /
  // img.onload / img.decode / XHR callbacks flush before long CPU blocks.
  const bootYieldChannel =
    typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
  let bootYieldResolve: (() => void) | null = null;
  if (bootYieldChannel) {
    bootYieldChannel.port1.onmessage = () => {
      const resolve = bootYieldResolve;
      bootYieldResolve = null;
      resolve?.();
    };
  }
  function yieldMacrotask(): Promise<void> {
    if (!bootYieldChannel) {
      return new Promise((resolve) => {
        window.setTimeout(resolve, 0);
      });
    }
    return new Promise<void>((resolve) => {
      bootYieldResolve = resolve;
      bootYieldChannel.port2.postMessage(null);
    });
  }
  function closeBootYieldChannel(): void {
    if (!bootYieldChannel) return;
    bootYieldChannel.port1.onmessage = null;
    bootYieldChannel.port1.close();
    bootYieldChannel.port2.close();
  }

  // Kick off every independent network + decode task before awaiting the IR,
  // so PBR textures, sign font, the facade manifest + WebP decodes and the HDR
  // sky IBL decode run in parallel with IR/horizon loading and IR-only CPU
  // construction.
  //
  // Shared fog is created & sun-synced BEFORE the PBR/facade loaders start so
  // every material built during the overlap window binds the exact same
  // FogUniforms object from the start (no defensive re-patch needed).
  const sharedFogUniforms: FogUniforms = getDefaultFogUniforms();
  updateFogSunFromLight(sharedFogUniforms, atmosphere.sunLight);

  const stageMark = performance.now();
  const irPromise = loadCityIR('./data/yutai-ir.json.gz');
  const horizonDataPromise = loadHorizonData('./data/yutai-horizon.json');
  const pbrPromise = createPbrLibrary(renderer, {
    loadEnvironment: false,
    fogUniforms: sharedFogUniforms,
  });
  // THREE.TextureLoader resolves on img.onload without decompressing the 21
  // 1024² PBR JPEGs; img.decode() offloads that decode to Chromium's background
  // raster worker threads while buildCityWorld + assemblePropsFromIR run.
  const pbrDecodePromise: Promise<void> = pbrPromise.then(async (lib) => {
    try {
      const decodes: Array<Promise<void | undefined>> = [];
      for (const category of PBR_CATEGORIES) {
        const textures = lib.getTextures(category);
        for (const texture of [textures.diffuse, textures.normal, textures.arm]) {
          const image = texture.image as unknown;
          const decodable = image as { decode?: () => Promise<void> } | null | undefined;
          if (decodable && typeof decodable.decode === 'function') {
            decodes.push(decodable.decode().catch(() => undefined));
          }
        }
      }
      await Promise.all(decodes);
    } catch {
      // Non-fatal: textures still upload lazily on their first draw.
    }
  });
  const signFontPromise = loadSignFont();
  const facadeAtlasPromise = loadRealFacadeManifestFast({
    renderer,
    fogUniforms: sharedFogUniforms,
  }).catch(() => null);

  const bootStages: BootStageTimings = {
    irMs: 0,
    assetsMs: 0,
    worldMs: 0,
    prewarmMs: 0,
    firstFrameMs: 0,
  };
  const elapsedMs = (since: number): number => Math.round((performance.now() - since) * 10) / 10;

  /* ------------------------------- Data ---------------------------------- */
  const [ir, horizonFootprints] = await Promise.all([irPromise, horizonDataPromise]);
  bootStages.irMs = elapsedMs(stageMark);
  await yieldMacrotask();

  scene.fog = new THREE.Fog(ATMOSPHERE.fogColor, ATMOSPHERE.fogNear, ATMOSPHERE.fogFar);

  setBootStep('加载 PBR 材质与店招图集', 36);
  if (!botMode) await nextPaint();
  const irCpuStart = performance.now();

  // Real POI names lifted from the compiled City IR storefront units.
  const realPoiNames = new Set<string>();
  for (const building of ir.buildings ?? []) {
    for (const unit of building.shop_units ?? []) {
      const text = unit.sign_text?.trim();
      if (text) realPoiNames.add(text);
    }
  }
  const customSignNames = Array.from(realPoiNames);

  /* ----------------------------- Horizon ring ---------------------------- */
  const coreBounds: CoreBounds = {
    minX: ir.header.core_bounds_local.min_x,
    maxX: ir.header.core_bounds_local.max_x,
    minZ: ir.header.core_bounds_local.min_z,
    maxZ: ir.header.core_bounds_local.max_z,
  };
  const horizonExits = buildHorizonExits(ir, coreBounds);
  const horizon: HorizonRingHandle = createHorizonRing({
    coreBounds,
    exits: horizonExits,
    footprints: horizonFootprints,
    sunDirection: atmosphere.sunDirection,
  });

  /* ------------------------------ Landmarks ------------------------------ */
  const landmarkInputs: LandmarkInputRecord[] = (ir.landmarks ?? []).map((record) => ({
    ...record,
    yaw_rad: record.yaw_rad ?? undefined,
  }));
  const landmarksResult: LandmarksAssemblyResult = buildLandmarks(landmarkInputs);
  patchLandmarkFog(landmarksResult.group, sharedFogUniforms);

  const defaultSpawn = computeDefaultSpawn(ir);

  /* --------------------------- Safe UI entities -------------------------- */
  const landmarkRecords = ir.landmarks ?? [];
  const orderedIds: string[] = [...LANDMARK_ORDER];
  for (const lm of landmarkRecords) {
    if (!orderedIds.includes(lm.id)) orderedIds.push(lm.id);
  }

  const landmarkEntries: LandmarkEntry[] = [];
  for (const id of orderedIds) {
    const record = landmarkRecords.find((lm) => lm.id === id);
    if (!record) continue;
    const meta = LANDMARK_META[id] ?? {
      name: record.name,
      shortName: record.name,
      color: '#ffd166',
    };
    const spawn = computeLandmarkSpawn(ir, record);
    landmarkEntries.push({
      id,
      name: meta.name || record.name,
      shortName: meta.shortName,
      color: meta.color,
      x: spawn.focalX,
      z: spawn.focalZ,
      spawnX: spawn.spawnX,
      spawnZ: spawn.spawnZ,
      spawnYaw: spawn.spawnYaw,
    });
  }

  // Extra quick-jump pill: eastbound 鱼新一路 corridor with the real Baidu
  // streetview shophouses, 中石化 SINOPEC and 谷亭镇建设小学 gate scenes.
  const yuxinSinopecSpawn = computeYuxinSinopecSpawn(ir);
  const yuxinSinopecMeta = LANDMARK_META[YUXIN_SINOPEC_ID]!;
  landmarkEntries.push({
    id: YUXIN_SINOPEC_ID,
    name: yuxinSinopecMeta.name,
    shortName: yuxinSinopecMeta.shortName,
    color: yuxinSinopecMeta.color,
    x: yuxinSinopecSpawn.viewX,
    z: yuxinSinopecSpawn.viewZ,
    spawnX: yuxinSinopecSpawn.spawnX,
    spawnZ: yuxinSinopecSpawn.spawnZ,
    spawnYaw: yuxinSinopecSpawn.spawnYaw,
  });

  const sliceRoute = computeSliceRoute(ir, defaultSpawn);

  /* ------------------------------- Audio --------------------------------- */
  // Soundscape auto-unlocks on first pointerdown/keydown; Space bell is routed
  // through BikePhysics so the handlebar and audio ring in sync.
  const soundscape: Soundscape = createSoundscape({ bindSpaceKey: false });

  /* ------------------------- Yutai street micro-scenes ------------------- */
  // Build micro-scenes during the overlap window too: all IR-only CPU
  // construction runs while PBR/font/facade/HDR decodes are still in flight.
  const microScenes: YutaiMicroScenesResult = buildYutaiMicroScenes(ir, {
    fogUniforms: sharedFogUniforms,
  });
  const irCpuMs = performance.now() - irCpuStart;

  /* ---------------------- Sign atlas + PBR library ----------------------- */
  // Await only the web font first and paint the 2048² + 1024² Canvas2D sign
  // atlases while the 21 PBR JPEGs are still loading / decoding off-thread.
  const signFontWaitStart = performance.now();
  await signFontPromise;
  let assetsWaitMs = performance.now() - signFontWaitStart;

  const signAtlasStart = performance.now();
  const signAtlas: SignAtlas = createSignAtlas(renderer, customSignNames);
  const signAtlasMs = performance.now() - signAtlasStart;

  const pbrWaitStart = performance.now();
  const [pbrLib, realFacadeAtlas] = await Promise.all([pbrPromise, facadeAtlasPromise]);
  assetsWaitMs += performance.now() - pbrWaitStart;

  const fogUniforms: FogUniforms = pbrLib.fogUniforms;
  if (fogUniforms !== sharedFogUniforms) {
    // Defensive: keep every fog-patched material bound to the active bundle.
    updateFogSunFromLight(fogUniforms, atmosphere.sunLight);
    patchLandmarkFog(landmarksResult.group, fogUniforms);
    if (realFacadeAtlas) {
      for (const material of realFacadeAtlas.materials) {
        applyDirectionalHeightFog(material, fogUniforms);
      }
    }
  }

  setBootStep(
    `装配 ${(ir.buildings?.length ?? 0).toLocaleString('en-US')} 栋建筑与 ${ir.landmarks?.length ?? 0} 大地标`,
    62,
  );
  if (!botMode) await nextPaint();
  const worldAfterAssetsStart = performance.now();
  await yieldMacrotask();

  /* ----------------------------- City world ------------------------------ */
  const world: CityWorldResult = buildCityWorld(ir, pbrLib, signAtlas, {
    fogUniforms,
    realFacadeAtlas,
    renderer,
  });
  await yieldMacrotask();

  /* --------------------------- Props & traffic --------------------------- */
  const props: PropAssemblyResult = assemblePropsFromIR(ir, {
    patchFog: (material: THREE.Material) => {
      applyDirectionalHeightFog(material, fogUniforms);
    },
    bounds: world.bounds,
  });

  // Keep the exact original scene graph order: horizon → world → landmarks →
  // props → micro-scenes.
  scene.add(horizon.group);
  scene.add(world.group);
  scene.add(landmarksResult.group);
  scene.add(props.group);
  scene.add(microScenes.group);

  /* ---------------------- Max anisotropy texture pass -------------------- */
  // One-time (never per-frame) texture upgrade: oblique road / sidewalk /
  // facade / signage surfaces get the full hardware anisotropy budget (≤16).
  // Pass 1 runs after the scene graph is assembled; pass 2 re-runs after the
  // async facade texturesReady / PBR decode barriers to catch late textures.
  const rawMaxAnisotropy =
    typeof renderer.capabilities?.getMaxAnisotropy === 'function'
      ? renderer.capabilities.getMaxAnisotropy()
      : 1;
  const maxAnisotropy = Math.min(
    16,
    Number.isFinite(rawMaxAnisotropy) ? Math.max(1, Math.floor(rawMaxAnisotropy)) : 1,
  );
  const anisoSeenTextures = new Set<THREE.Texture>();
  const ANISO_TEXTURE_SLOTS = [
    'map',
    'normalMap',
    'roughnessMap',
    'metalnessMap',
    'aoMap',
    'emissiveMap',
    'bumpMap',
    'alphaMap',
    'lightMap',
    'specularMap',
    'displacementMap',
  ] as const;
  let anisotropyTexturesUpgraded = 0;

  function applyMaxAnisotropyToSceneTextures(): number {
    if (maxAnisotropy <= 1) return 0;
    anisoSeenTextures.clear();
    let upgraded = 0;
    const upgradeTexture = (candidate: unknown): void => {
      const texture = candidate as THREE.Texture | null | undefined;
      if (!texture || texture.isTexture !== true || anisoSeenTextures.has(texture)) return;
      anisoSeenTextures.add(texture);
      if (texture.anisotropy < maxAnisotropy) {
        texture.anisotropy = maxAnisotropy;
        texture.needsUpdate = true;
        upgraded += 1;
      }
    };
    const visitMaterial = (candidate: unknown): void => {
      const material = candidate as THREE.Material | null | undefined;
      if (!material) return;
      const record = material as unknown as Record<string, unknown>;
      for (const slot of ANISO_TEXTURE_SLOTS) upgradeTexture(record[slot]);
    };
    for (const root of [
      horizon.group,
      world.group,
      landmarksResult.group,
      props.group,
      microScenes.group,
    ]) {
      root.traverse((object) => {
        const host = object as THREE.Object3D & {
          material?: THREE.Material | THREE.Material[] | null;
        };
        const material = host.material;
        if (!material) return;
        if (Array.isArray(material)) {
          for (const item of material) visitMaterial(item);
        } else {
          visitMaterial(material);
        }
      });
    }
    for (const texture of realFacadeAtlas?.textures ?? []) upgradeTexture(texture);
    for (const material of realFacadeAtlas?.materials ?? []) visitMaterial(material);
    upgradeTexture(signAtlas.texture);
    upgradeTexture(signAtlas.emissiveTexture);
    anisotropyTexturesUpgraded += upgraded;
    return upgraded;
  }

  /* ------------- Progressive multi-atlas (12–20+ WebP) streaming ---------- */
  // Optional duck-typed hooks on the real facade atlas handle. The current
  // 3-atlas loader exposes only `texturesReady`; the upcoming 12–20+ full-city
  // loader may additionally expose a core-corridor priority barrier, page
  // subscriptions and loaded/total counters. All accessors are guarded so
  // nothing here is a hard dependency on unmerged exports.
  const progressiveHooks = (realFacadeAtlas ?? null) as unknown as
    | ProgressiveFacadeAtlasHooks
    | null;
  const facadeUpgradeQueue: THREE.Texture[] = [];
  let facadeUpgradeCursor = 0;
  const anisoScheduledTextures = new Set<THREE.Texture>();
  const progressivePatchedMaterials = new Set<THREE.Material>();
  const facadeAtlasUnsubscribers: Array<() => void> = [];
  let statsRef: AppStats | null = null;
  let facadeAtlasPageTotal = 0;
  let facadeAtlasPagesLoaded = 0;
  let facadeAtlasReadyResolved = false;
  let lastFacadeEntryCount = realFacadeAtlas?.count ?? 0;

  function firstFiniteCount(candidates: unknown[]): number | null {
    for (const value of candidates) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        return Math.floor(value);
      }
    }
    return null;
  }

  function resolveFacadeAtlasPageTotal(): number {
    const explicit = firstFiniteCount([
      progressiveHooks?.atlasCount,
      progressiveHooks?.totalAtlases,
      progressiveHooks?.atlasTotal,
      progressiveHooks?.totalPages,
    ]);
    if (explicit !== null) return explicit;
    const pageRecords = progressiveHooks?.atlasPages ?? progressiveHooks?.pages;
    if (Array.isArray(pageRecords) && pageRecords.length > 0) return pageRecords.length;
    // Current loader: one material per atlas page (textures also hold relief maps).
    return realFacadeAtlas?.materials?.length ?? 0;
  }

  function resolveFacadeAtlasLoadedCount(): number | null {
    return firstFiniteCount([
      progressiveHooks?.loadedAtlases,
      progressiveHooks?.atlasesLoaded,
      progressiveHooks?.loadedAtlasCount,
      progressiveHooks?.readyAtlases,
      progressiveHooks?.loadedPages,
    ]);
  }

  /** Queue one atlas texture for a budgeted, frame-spaced anisotropy upgrade. */
  function enqueueFacadeTextureUpgrade(candidate: unknown): void {
    if (maxAnisotropy <= 1) return;
    const texture = candidate as THREE.Texture | null | undefined;
    if (!texture || texture.isTexture !== true) return;
    if (anisoScheduledTextures.has(texture)) return;
    anisoScheduledTextures.add(texture);
    if (texture.anisotropy < maxAnisotropy) {
      facadeUpgradeQueue.push(texture);
    }
  }

  /**
   * Ensure a late-arriving facade material is fog-patched once and queue its
   * texture slots (map / bumpMap / roughnessMap / ...) for anisotropy upgrades.
   */
  function enqueueFacadeMaterialTextures(candidate: unknown): void {
    const material = candidate as THREE.Material | null | undefined;
    if (!material || material.isMaterial !== true) return;
    if (!progressivePatchedMaterials.has(material)) {
      progressivePatchedMaterials.add(material);
      if (!getMaterialFogUniforms(material)) {
        try {
          applyDirectionalHeightFog(material, fogUniforms);
        } catch {
          // Non-fatal: late material keeps its own fog until re-patch.
        }
      }
    }
    const record = material as unknown as Record<string, unknown>;
    for (const slot of ANISO_TEXTURE_SLOTS) {
      const value = record[slot];
      if (value) enqueueFacadeTextureUpgrade(value);
    }
  }

  /** Recursively mine a page-event payload for textures / materials. */
  function enqueueProgressivePayload(payload: unknown, depth = 0): void {
    if (payload === null || payload === undefined || depth > 4) return;
    if (Array.isArray(payload)) {
      for (const item of payload) enqueueProgressivePayload(item, depth + 1);
      return;
    }
    if (typeof payload !== 'object') return;
    const texture = payload as THREE.Texture;
    if (texture.isTexture === true) {
      enqueueFacadeTextureUpgrade(texture);
      return;
    }
    const material = payload as THREE.Material;
    if (material.isMaterial === true) {
      enqueueFacadeMaterialTextures(material);
      return;
    }
    const record = payload as Record<string, unknown>;
    for (const key of [
      'texture',
      'textures',
      'map',
      'bumpMap',
      'roughnessMap',
      'material',
      'materials',
      'page',
      'pages',
      'atlas',
      'atlases',
      'entry',
      'entries',
    ]) {
      if (record[key] !== undefined) enqueueProgressivePayload(record[key], depth + 1);
    }
  }

  /** Diff every currently-visible atlas texture / material against the queue. */
  function scanFacadeAtlasForNewTextures(): void {
    if (!realFacadeAtlas) return;
    for (const texture of realFacadeAtlas.textures ?? []) {
      enqueueFacadeTextureUpgrade(texture);
    }
    for (const material of realFacadeAtlas.materials ?? []) {
      enqueueFacadeMaterialTextures(material);
    }
    const atlasPages = progressiveHooks?.atlasPages;
    if (Array.isArray(atlasPages)) {
      for (const page of atlasPages) enqueueProgressivePayload(page);
    }
    const pages = progressiveHooks?.pages;
    if (Array.isArray(pages)) {
      for (const page of pages) enqueueProgressivePayload(page);
    }
  }

  /** Keep `stats` + HUD facade counts in sync with progressive streaming. */
  function syncFacadeAtlasTelemetry(
    incrementLoaded = false,
    pageCountHint?: number,
  ): void {
    facadeAtlasPageTotal = Math.max(facadeAtlasPageTotal, resolveFacadeAtlasPageTotal());
    const explicitLoaded = resolveFacadeAtlasLoadedCount();
    if (facadeAtlasReadyResolved) {
      facadeAtlasPagesLoaded = facadeAtlasPageTotal;
    } else if (explicitLoaded !== null) {
      facadeAtlasPagesLoaded = explicitLoaded;
    } else if (incrementLoaded) {
      const step = pageCountHint !== undefined && pageCountHint > 0 ? pageCountHint : 1;
      facadeAtlasPagesLoaded += step;
    }
    if (facadeAtlasPagesLoaded > facadeAtlasPageTotal) {
      facadeAtlasPagesLoaded = facadeAtlasPageTotal;
    }
    const entryCount = realFacadeAtlas?.count ?? 0;
    const entriesChanged = entryCount !== lastFacadeEntryCount;
    lastFacadeEntryCount = entryCount;
    if (statsRef) {
      statsRef.facadeAtlasCount = facadeAtlasPageTotal;
      statsRef.facadeAtlasesLoaded = facadeAtlasPagesLoaded;
      if (entriesChanged || statsRef.realFacadeCount !== entryCount) {
        statsRef.realFacadeCount = entryCount;
      }
    }
    // Hud.setRealFacadeCount is diffed internally (no DOM write when unchanged).
    if (hud) hud.setRealFacadeCount(entryCount);
  }

  /** One streamed atlas page arrived: queue its textures + update counters. */
  function handleFacadeAtlasStreamEvent(payload?: unknown, pageCountHint?: number): void {
    enqueueProgressivePayload(payload);
    scanFacadeAtlasForNewTextures();
    syncFacadeAtlasTelemetry(true, pageCountHint);
  }

  /** The full multi-atlas bundle finished decoding in the background. */
  function handleFacadeAtlasesFullyReady(): void {
    facadeAtlasReadyResolved = true;
    scanFacadeAtlasForNewTextures();
    syncFacadeAtlasTelemetry(false);
  }

  /**
   * Per-rendered-frame budgeted upgrade drain: at most
   * `FACADE_UPGRADE_BUDGET_PER_FRAME` (2) textures get `anisotropy` +
   * `needsUpdate` per tick. When the queue is empty this is a single compare
   * and zero allocations, so `avgFps` stays at 60.00 with no streaming dip.
   */
  function drainFacadeUpgradeQueue(): void {
    if (facadeUpgradeCursor >= facadeUpgradeQueue.length) {
      if (facadeUpgradeQueue.length !== 0) facadeUpgradeQueue.length = 0;
      facadeUpgradeCursor = 0;
      return;
    }
    let budget = FACADE_UPGRADE_BUDGET_PER_FRAME;
    let upgraded = 0;
    while (budget > 0 && facadeUpgradeCursor < facadeUpgradeQueue.length) {
      const texture = facadeUpgradeQueue[facadeUpgradeCursor]!;
      facadeUpgradeCursor += 1;
      budget -= 1;
      if (texture.anisotropy < maxAnisotropy) {
        texture.anisotropy = maxAnisotropy;
        texture.needsUpdate = true;
        upgraded += 1;
      }
    }
    if (facadeUpgradeCursor >= facadeUpgradeQueue.length) {
      facadeUpgradeQueue.length = 0;
      facadeUpgradeCursor = 0;
    }
    if (upgraded > 0) {
      anisotropyTexturesUpgraded += upgraded;
      if (statsRef) statsRef.anisotropyTexturesUpgraded = anisotropyTexturesUpgraded;
    }
  }

  /** First-paint barrier: prefer the core-corridor priority promise if present. */
  function resolveFirstPaintFacadeBarrier(): {
    promise: Promise<void>;
    isCorePriority: boolean;
  } {
    const coreBarrier =
      progressiveHooks?.coreReady ??
      progressiveHooks?.priorityReady ??
      progressiveHooks?.initialReady;
    if (coreBarrier && typeof (coreBarrier as Promise<unknown>).then === 'function') {
      return {
        promise: Promise.resolve(coreBarrier).then(
          () => undefined,
          () => undefined,
        ),
        isCorePriority: true,
      };
    }
    const fullBarrier = realFacadeAtlas?.texturesReady;
    return {
      promise: fullBarrier
        ? Promise.resolve(fullBarrier).then(
            () => undefined,
            () => undefined,
          )
        : Promise.resolve(),
      isCorePriority: false,
    };
  }

  /** Resolve `true` when the barrier settled, `false` when the cap elapsed. */
  function waitForAtlasBarrierWithTimeout(
    barrier: Promise<void>,
    capMs: number,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, capMs);
      barrier.then(
        () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve(true);
        },
        () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve(true);
        },
      );
    });
  }

  /** Subscribe to progressive per-page hooks (`onAtlasLoaded` / `onPageReady` / `onTextureReady`). */
  function attachProgressiveFacadeAtlasHooks(): void {
    const register = (
      hook: ((listener: (payload?: unknown) => void) => unknown) | undefined,
    ): void => {
      if (typeof hook !== 'function') return;
      const listener = (payload?: unknown): void => {
        handleFacadeAtlasStreamEvent(payload);
      };
      try {
        const result = hook.call(progressiveHooks, listener);
        if (typeof result === 'function') {
          facadeAtlasUnsubscribers.push(result as () => void);
        }
      } catch {
        // Non-fatal: full `texturesReady` completion still scans in background.
      }
    };
    register(progressiveHooks?.onAtlasLoaded);
    register(progressiveHooks?.onPageReady);
    register(progressiveHooks?.onTextureReady);
  }

  facadeAtlasPageTotal = resolveFacadeAtlasPageTotal();

  // Pass 1: complete scene graph (roads / sidewalks / landmarks / props / signs).
  applyMaxAnisotropyToSceneTextures();

  /* -------------------------- Physics & colliders ------------------------ */
  const colliders: ColliderSegment[] = [
    ...world.colliders.map((seg) => ({
      ax: seg.ax,
      az: seg.az,
      bx: seg.bx,
      bz: seg.bz,
      kind: normalizeColliderKind(seg.kind),
      height: seg.height,
      minY: seg.minY,
      maxY: seg.maxY,
      id: seg.id,
    })),
    ...landmarksResult.colliders.map(([ax, az, bx, bz]) => ({
      ax,
      az,
      bx,
      bz,
      kind: 'building' as const,
    })),
    ...props.colliders.map(([ax, az, bx, bz]) => ({
      ax,
      az,
      bx,
      bz,
      kind: 'obstacle' as const,
    })),
    ...microScenes.colliders.map(([ax, az, bx, bz]) => ({
      ax,
      az,
      bx,
      bz,
      kind: 'obstacle' as const,
    })),
  ];

  const physicsWorld = createPhysicsWorldData({
    bounds: world.bounds,
    colliders,
    curbs: world.curbEdges,
    roadCurves: world.roadCurves,
    roadNameAt: world.roadNameAt,
    isNearWater: (x, z) => world.isNearWater(x, z),
  });

  /* ------------------------------ Physics -------------------------------- */
  const physics = new BikePhysics(physicsWorld, {
    start: { x: defaultSpawn.x, z: defaultSpawn.z, yaw: defaultSpawn.yaw, speed: 0 },
    onBell: () => {
      pendingBell = false;
      soundscape.triggerBell();
    },
  });
  const keyboard = new BikeKeyboardInput();

  let pendingBell = false;
  let botInput: BotInput | null = null;
  /** Latest live sprint input flag (keyboard Shift / botInput.sprint) for telemetry. */
  let currentInputSprint = false;
  // Persistent scratch objects reused across frames to avoid 60 Hz GC churn.
  const botInputState: Required<BotInput> = { throttle: 0, brake: 0, steer: 0, sprint: false };
  const controlScratch: BikeControl = {
    throttle: 0,
    brake: 0,
    steer: 0,
    sprint: false,
    bell: false,
  };
  const soundScratch: SoundscapeState = {
    speed: 0,
    isCoasting: false,
    surface: 'asphalt',
    nearWater: false,
    timeOfDay: 'afternoon',
  };
  const hudScratch: HudRealtimeUpdateData = {
    state: physics.state,
    cameraMode: 'first',
    fps: undefined,
    x: physics.state.x,
    z: physics.state.z,
    heading: physics.state.yaw,
    roadName: physics.state.roadName,
  };
  let accumulator = 0;
  let elapsed = 0;
  let freeCamera = false;
  let disposed = false;
  let rafId = 0;
  const riderPos = new THREE.Vector3(physics.state.x, physics.state.y, physics.state.z);
  const freeCameraTarget = new THREE.Vector3(0, 0, 0);
  const freeCameraShadowFocus = new THREE.Vector3();

  /**
   * Anchor the ±45 m sun shadow frustum near the visible foreground when a
   * low free camera looks far ahead.
   *
   * Only Shot 16 matches `camera.position.y <= 60 && horizDist > 200` across
   * all 22 audit shots: pos = [-96, 14, -1190], lookAt = [-110, 10, -2300],
   * y = 14 <= 60, horizDist = 1110.1 m > 200. All closer / aerial free-cam
   * poses (Shot 20 at posY 7.5 / horizDist 135.09 m; Shots 07/10/11/12 at
   * 53..66 m; aerials at posY > 60) keep the original look-at focus unchanged.
   *
   * Verified light-space bounds for the 40 m offset (afternoon sun azimuth
   * 245°, elevation 26°, sunDir ≈ [-0.8146, 0.4384, 0.3798]; 90 m (±45 m)
   * orthographic directional shadow frustum; shadowDistance 260 m, near 1,
   * far 400, bias -0.0001, normalBias ≈ 0.0114 m):
   * - The orthographic shadow camera looks along -sunDir, so any sunward
   *   caster (12–18 m poplars/conifers, 0.8 m hedges, lamps, kerbed beds)
   *   has the exact same (lx, ly) as the ground point where its shadow
   *   lands, shifting only lz by +h / sin(26°) <= +41.1 m.
   * - At 40 m ahead (focus = (-96.50, 0, -1230.00)), every visible foreground
   *   region in Shot 16 — bottom edge y=719, road (450..640, 620..700), left
   *   sidewalk (280..500, 560..640), right plaza (760..1280, 500..550) and
   *   hedge row (860..1150, 458..486) — plus all sunward 12–18 m casters
   *   project to lx ∈ [-14.2, +29.2] m (>= 15.8 m margin inside ±45 m),
   *   ly ∈ [-13.7, +33.9] m (>= 11.1 m margin inside ±45 m), and
   *   depth = 260 - lz ∈ [190.9, 329.5] m (> 70 m margin inside [1, 400]).
   * - Therefore 40 m is minimax-optimal across all 4 frustum edges with zero
   *   near/top clipping and zero normalBias washout; keep the 40 m offset and
   *   all 22 shots' camera/shadow math 100% preserved.
   */
  function resolveFreeCameraShadowFocus(): THREE.Vector3 {
    if (camera.position.y <= 60) {
      const dx = freeCameraTarget.x - camera.position.x;
      const dz = freeCameraTarget.z - camera.position.z;
      const horizDist = Math.hypot(dx, dz);
      if (horizDist > 200) {
        return freeCameraShadowFocus.set(
          camera.position.x + (dx / horizDist) * 40,
          0,
          camera.position.z + (dz / horizDist) * 40,
        );
      }
    }
    return freeCameraTarget;
  }

  /* ---------------------------- Camera rig ------------------------------- */
  let hud: Hud;
  let minimap: Minimap;

  const cameraRig: CameraRig = createCameraRig({
    camera,
    domElement: renderer.domElement,
    getElevation: (x, z) => physics.groundElevationAt(x, z),
    auditMode: botMode === 'audit',
    initialMode: 'first',
    bindKeys: true,
    onModeChange: (mode) => {
      if (!hud) return;
      hud.setAerialMode(mode === 'aerial');
      // Keep ?bot=audit hero screenshots clean (no transient "视角：车把" badge).
      if (botMode !== 'audit') {
        hud.showToast(
          mode === 'aerial'
            ? '视角：鸟瞰大地图'
            : mode === 'orbit'
              ? '视角：自由巡航'
              : '视角：车把',
        );
      }
    },
    scene,
  });
  cameraRig.handlebar.setVisible(true);

  /* ---------------------- Handlebar heading refresh ---------------------- */
  // Static audit / camera-preset paths (teleport, free-cam, mode switches,
  // zero-dt stepFrame, renderOnce) never accumulate positive frame dt, and
  // bikeHandlebar's phone-screen redraw is gated on `screenTimer >= 0.08 s`.
  // Drive `bikeHandlebar.update` with the exact current bike/camera heading
  // using a reusable scratch frame; `update` clamps each step to 0.05 s, so
  // two zero-allocation calls guarantee the 0.08 s redraw threshold is met
  // and the cycle-computer compass always reflects the live yaw.
  const handlebarHeadingScratch = new THREE.Vector3();
  const handlebarFrameScratch: HandlebarFrame = {
    steerAngle: 0,
    leanAngle: 0,
    pedalPhase: 0,
    curbBump: 0,
    curbImpulse: 0,
    speed: 0,
    brake: 0,
    heading: 0,
  };
  const HANDLEBAR_COMPASS_REFRESH_DT = 0.05;

  function refreshBikeHandlebarHeading(): void {
    const state = physics.state;
    let heading = state.yaw;
    if (freeCamera) {
      camera.getWorldDirection(handlebarHeadingScratch);
      const cameraHeading = Math.atan2(
        -handlebarHeadingScratch.x,
        -handlebarHeadingScratch.z,
      );
      if (Number.isFinite(cameraHeading)) heading = cameraHeading;
    }
    handlebarFrameScratch.steerAngle = state.steerAngle;
    handlebarFrameScratch.leanAngle = state.leanAngle;
    handlebarFrameScratch.pedalPhase = state.pedalPhase;
    handlebarFrameScratch.curbBump = state.curbBump;
    handlebarFrameScratch.curbImpulse = state.curbImpulse;
    handlebarFrameScratch.speed = state.speed;
    handlebarFrameScratch.brake = state.isBraking ? 1 : 0;
    handlebarFrameScratch.heading = heading;
    cameraRig.handlebar.update(HANDLEBAR_COMPASS_REFRESH_DT, handlebarFrameScratch);
    cameraRig.handlebar.update(HANDLEBAR_COMPASS_REFRESH_DT, handlebarFrameScratch);
  }

  /* ------------------------------ UI ------------------------------------- */
  const hudLandmarks: HudLandmark[] = landmarkEntries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    shortName: entry.shortName,
    x: entry.x,
    z: entry.z,
    yaw: entry.spawnYaw,
    color: entry.color,
  }));

  hud = createHud({
    auditMode: botMode === 'audit',
    landmarks: hudLandmarks,
    onTeleport: (landmark) => {
      teleportToLandmark(landmark.id);
    },
    onMuteChange: (muted) => {
      soundscape.setMuted(muted);
    },
    onToggleTimeOfDay: () => {
      cycleTimeOfDay();
    },
    onToggleAerial: () => {
      if (freeCamera) resumeBikeCamera();
      cameraRig.toggleAerialMap();
      hud.setAerialMode(cameraRig.isAerialMode());
    },
    initialMuted: false,
    initialTimeOfDay: 'afternoon',
    initialAerial: false,
  });
  hud.setRealFacadeCount(realFacadeAtlas?.count ?? 0);

  /* -------------------- Golden-hour streetlamp tint ---------------------- */
  // Shot 20 (golden) cosmetic only: warm-shift streetlamp heads from pale
  // cream-white bowls to amber-gold (sRGB peak <= 236) without touching the
  // afternoon or dusk (Shot 21) baselines. Covers:
  //  - streetFurniture shared street-lamp material: HEAD-ONLY tint via
  //    `emissive` (masked to lamp heads by `emissiveMap`); `color` stays
  //    untouched so shared poles/bases are never darkened.
  //  - xizhiRiverBridge landmark `bridge-lamp-glow` material: its emissive
  //    colour is baked per-vertex into the landmark global batch (aEmissive)
  //    and base colour into `color`, so both attributes are tinted in place
  //    and restored bit-for-bit for non-golden presets. Also covers the 22
  //    dock canopy string bulbs (y ≈ -0.21..-0.13) that share this material.
  // Vertex/material discovery is LAZY: it runs on the first golden call only,
  // so initial afternoon boot pays 0.000 ms for it.
  const goldenStreetLampEmissive = new THREE.Color(0xec9e3e);
  const goldenStreetLampEmissiveIntensity = 0.34;
  const goldenBridgeLampEmissive = new THREE.Color(0xd8842a);
  const goldenBridgeLampDiffuseTint = new THREE.Color(0xbc8450);

  // Bridge-region geometry AABB pre-filter (x ∈ [-18, 46], z ∈ [136, 260])
  // so unrelated landmark batch geometries are skipped before any vertex scan.
  const BRIDGE_LAMP_BBOX_MIN_X = -18;
  const BRIDGE_LAMP_BBOX_MAX_X = 46;
  const BRIDGE_LAMP_BBOX_MIN_Z = 136;
  const BRIDGE_LAMP_BBOX_MAX_Z = 260;

  const bridgeLampGeometryBindings: BridgeLampGeometryTintBinding[] = [];
  const bridgeLampMaterialBindings: BridgeLampMaterialTintBinding[] = [];
  const bridgeLampExpectedEmissive = new THREE.Color(0xffd28a);
  const seenBridgeEmissiveAttrs = new Set<THREE.BufferAttribute>();
  let bridgeLampDiscoveryDone = false;

  function discoverBridgeLampBindings(): void {
    if (bridgeLampDiscoveryDone) return;
    bridgeLampDiscoveryDone = true;
    landmarksResult.group.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      const materialRaw = mesh.material;
      const materials = Array.isArray(materialRaw)
        ? materialRaw
        : materialRaw
          ? [materialRaw]
          : [];
      for (const item of materials) {
        const standard = item as THREE.MeshStandardMaterial;
        if (
          standard.isMeshStandardMaterial === true &&
          standard.color.getHex() === 0xfff1d4 &&
          standard.emissive.getHex() === 0xffd28a &&
          Math.abs(standard.roughness - 0.35) < 1e-4 &&
          !bridgeLampMaterialBindings.some((binding) => binding.material === standard)
        ) {
          bridgeLampMaterialBindings.push({
            material: standard,
            colorBase: standard.color.clone(),
            emissiveBase: standard.emissive.clone(),
          });
        }
      }
      const geometry = mesh.geometry as THREE.BufferGeometry | undefined;
      if (!geometry) return;
      const emissiveAttr = geometry.getAttribute('aEmissive') as
        | THREE.BufferAttribute
        | undefined;
      const positionAttr = geometry.getAttribute('position') as
        | THREE.BufferAttribute
        | undefined;
      if (!emissiveAttr || !positionAttr || seenBridgeEmissiveAttrs.has(emissiveAttr)) {
        return;
      }
      const interleaved =
        (emissiveAttr as unknown as { isInterleavedBufferAttribute?: boolean })
          .isInterleavedBufferAttribute === true ||
        (positionAttr as unknown as { isInterleavedBufferAttribute?: boolean })
          .isInterleavedBufferAttribute === true;
      if (interleaved) return;
      // Geometry AABB pre-filter: compute lazily if absent, then skip any
      // geometry that cannot overlap the bridge-lamp region.
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      const bbox = geometry.boundingBox;
      if (
        !bbox ||
        bbox.max.x < BRIDGE_LAMP_BBOX_MIN_X ||
        bbox.min.x > BRIDGE_LAMP_BBOX_MAX_X ||
        bbox.max.z < BRIDGE_LAMP_BBOX_MIN_Z ||
        bbox.min.z > BRIDGE_LAMP_BBOX_MAX_Z
      ) {
        return;
      }
      const emissiveArray = emissiveAttr.array as Float32Array;
      const positionArray = positionAttr.array as Float32Array;
      const er = bridgeLampExpectedEmissive.r;
      const eg = bridgeLampExpectedEmissive.g;
      const eb = bridgeLampExpectedEmissive.b;
      const vertexIndices: number[] = [];
      for (let v = 0; v < emissiveAttr.count; v += 1) {
        const o4 = v * 4;
        if (
          Math.abs(emissiveArray[o4]! - er) > 0.004 ||
          Math.abs(emissiveArray[o4 + 1]! - eg) > 0.004 ||
          Math.abs(emissiveArray[o4 + 2]! - eb) > 0.004
        ) {
          continue;
        }
        const o3 = v * 3;
        const px = positionArray[o3]!;
        const py = positionArray[o3 + 1]!;
        const pz = positionArray[o3 + 2]!;
        // Bridge landmark region only (excludes civic-centre text planes).
        // Y floor -1.5 also captures the 22 dock canopy string bulbs
        // (y ≈ -0.21..-0.13) that share the bridge-lamp-glow emissive.
        if (px < -80 || px > 60 || pz < 120 || pz > 280 || py < -1.5 || py > 14) {
          continue;
        }
        vertexIndices.push(v);
      }
      if (vertexIndices.length === 0) return;
      seenBridgeEmissiveAttrs.add(emissiveAttr);
      const emissiveBase = new Float32Array(vertexIndices.length * 3);
      vertexIndices.forEach((v, k) => {
        emissiveBase[k * 3] = emissiveArray[v * 4]!;
        emissiveBase[k * 3 + 1] = emissiveArray[v * 4 + 1]!;
        emissiveBase[k * 3 + 2] = emissiveArray[v * 4 + 2]!;
      });
      let colorAttr: THREE.BufferAttribute | null = null;
      let colorBase: Float32Array | null = null;
      const colorCandidate = geometry.getAttribute('color') as
        | THREE.BufferAttribute
        | undefined;
      if (
        colorCandidate &&
        colorCandidate.count === emissiveAttr.count &&
        (colorCandidate as unknown as { isInterleavedBufferAttribute?: boolean })
          .isInterleavedBufferAttribute !== true
      ) {
        colorAttr = colorCandidate;
        const colorArray = colorCandidate.array as Float32Array;
        colorBase = new Float32Array(vertexIndices.length * 3);
        vertexIndices.forEach((v, k) => {
          colorBase![k * 3] = colorArray[v * 3]!;
          colorBase![k * 3 + 1] = colorArray[v * 3 + 1]!;
          colorBase![k * 3 + 2] = colorArray[v * 3 + 2]!;
        });
      }
      bridgeLampGeometryBindings.push({
        emissiveAttr,
        colorAttr,
        vertexIndices,
        emissiveBase,
        colorBase,
      });
    });
  }

  const streetLampMaterial = getStreetLampMaterial();
  const streetLampEmissiveBase = streetLampMaterial.emissive.clone();
  let goldenLampTintActive = false;

  function applyGoldenStreetLampTint(golden: boolean): void {
    if (golden) {
      // Lazy discovery: only the first golden-hour call pays the vertex scan.
      discoverBridgeLampBindings();
      // Head-only tint: emissive is masked to the lamp heads via emissiveMap,
      // so `color` (shared poles/bases) is intentionally left untouched.
      streetLampMaterial.emissive.copy(goldenStreetLampEmissive);
      streetLampMaterial.emissiveIntensity = goldenStreetLampEmissiveIntensity;
      for (const binding of bridgeLampMaterialBindings) {
        binding.material.color
          .copy(binding.colorBase)
          .multiply(goldenBridgeLampDiffuseTint);
        binding.material.emissive.copy(goldenBridgeLampEmissive);
      }
      for (const binding of bridgeLampGeometryBindings) {
        const emissiveArray = binding.emissiveAttr.array as Float32Array;
        const colorArray = binding.colorAttr
          ? (binding.colorAttr.array as Float32Array)
          : null;
        for (let k = 0; k < binding.vertexIndices.length; k += 1) {
          const v = binding.vertexIndices[k]!;
          emissiveArray[v * 4] = goldenBridgeLampEmissive.r;
          emissiveArray[v * 4 + 1] = goldenBridgeLampEmissive.g;
          emissiveArray[v * 4 + 2] = goldenBridgeLampEmissive.b;
          if (colorArray && binding.colorBase) {
            colorArray[v * 3] =
              binding.colorBase[k * 3]! * goldenBridgeLampDiffuseTint.r;
            colorArray[v * 3 + 1] =
              binding.colorBase[k * 3 + 1]! * goldenBridgeLampDiffuseTint.g;
            colorArray[v * 3 + 2] =
              binding.colorBase[k * 3 + 2]! * goldenBridgeLampDiffuseTint.b;
          }
        }
        binding.emissiveAttr.needsUpdate = true;
        if (binding.colorAttr) binding.colorAttr.needsUpdate = true;
      }
      goldenLampTintActive = true;
      return;
    }
    if (!goldenLampTintActive) return;
    streetLampMaterial.emissive.copy(streetLampEmissiveBase);
    for (const binding of bridgeLampMaterialBindings) {
      binding.material.color.copy(binding.colorBase);
      binding.material.emissive.copy(binding.emissiveBase);
    }
    for (const binding of bridgeLampGeometryBindings) {
      const emissiveArray = binding.emissiveAttr.array as Float32Array;
      const colorArray = binding.colorAttr
        ? (binding.colorAttr.array as Float32Array)
        : null;
      for (let k = 0; k < binding.vertexIndices.length; k += 1) {
        const v = binding.vertexIndices[k]!;
        emissiveArray[v * 4] = binding.emissiveBase[k * 3]!;
        emissiveArray[v * 4 + 1] = binding.emissiveBase[k * 3 + 1]!;
        emissiveArray[v * 4 + 2] = binding.emissiveBase[k * 3 + 2]!;
        if (colorArray && binding.colorBase) {
          colorArray[v * 3] = binding.colorBase[k * 3]!;
          colorArray[v * 3 + 1] = binding.colorBase[k * 3 + 1]!;
          colorArray[v * 3 + 2] = binding.colorBase[k * 3 + 2]!;
        }
      }
      binding.emissiveAttr.needsUpdate = true;
      if (binding.colorAttr) binding.colorAttr.needsUpdate = true;
    }
    goldenLampTintActive = false;
  }

  /* ------------------------- Time-of-day control -------------------------- */
  let currentTimeOfDay: TimeOfDayPreset = 'afternoon';

  /**
   * Re-sync every height-fog-patched material to the shared fog bundle.
   * `applyDirectionalHeightFog` clones uniform values on first patch; calling
   * it again with the bundle copies fresh values into each material's patched
   * uniforms (no shader recompile).
   */
  function syncSceneFogUniforms(): void {
    const seen = new Set<THREE.Material>();
    scene.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      const material = mesh.material;
      const list = Array.isArray(material) ? material : material ? [material] : [];
      for (const mat of list) {
        if (!mat || seen.has(mat)) continue;
        seen.add(mat);
        if (!getMaterialFogUniforms(mat)) continue;
        applyDirectionalHeightFog(mat, fogUniforms);
      }
    });
  }

  /** Synchronize sky/lighting, bloom, emissive dusk glow, fog, water and HUD to one preset. */
  function applyTimeOfDay(
    preset: TimeOfDayPreset,
    options?: { initialBoot?: boolean },
  ): void {
    const cfg = TIME_OF_DAY_PRESETS[preset];
    if (!cfg) return;
    currentTimeOfDay = preset;

    // Sky, sun/moon, hemisphere, clouds, exposure, scene.fog + shared fog.
    atmosphere.setTimeOfDay(preset);
    // Selective bloom grading (threshold / strength / radius).
    postPipeline.setTimeOfDay(preset);

    // Emissive dusk glow ramp: afternoon 0 → golden 0.38 → dusk 1.0.
    const duskIntensity = preset === 'dusk' ? 1.0 : preset === 'golden' ? 0.38 : 0.0;
    world.setDuskGlow(duskIntensity);
    horizon.setDuskGlow?.(duskIntensity);
    setStreetLampGlow(duskIntensity);
    applyGoldenStreetLampTint(preset === 'golden');
    realFacadeAtlas?.setEmissiveIntensity?.(duskIntensity);

    // Sync handlebar auto-headlight (and camera pose) after atmosphere updated the
    // scene lights, so audit-mode setTimeOfDay() + renderOnce() reflects the preset.
    if (!freeCamera) cameraRig.update(0, physics.state);
    if (options?.initialBoot !== true) refreshBikeHandlebarHeading();

    // Height fog: update the shared bundle so every patch reference (which shares
    // these live uniform objects) picks up the new sun/back colors immediately.
    updateFogUniforms(fogUniforms, {
      sunDirection: atmosphere.sunDirection,
      sunColor: cfg.fogSunColor,
      backColor: cfg.fogBackColor,
    });
    // On initial boot every material was just created and patched with the exact
    // shared fog bundle and createSkyAndLighting already applied 'afternoon', so
    // the full-scene re-patch traversal is redundant when sharing one bundle.
    const skipInitialFogResync =
      options?.initialBoot === true && fogUniforms === sharedFogUniforms;
    if (!skipInitialFogResync) syncSceneFogUniforms();

    // Water reflections + sun glints track the TOD sky palette.
    const waterParams: WaterUpdateParams = {
      sunDirection: atmosphere.sunDirection,
      sunColor: cfg.sunColor,
      skyZenithColor: cfg.zenithColor,
      skyHorizonColor: cfg.horizonColor,
      sunSpecularIntensity: preset === 'dusk' ? 0.9 : preset === 'golden' ? 2.8 : 2.2,
      reflectionStrength: preset === 'dusk' ? 0.52 : preset === 'golden' ? 0.72 : 0.62,
    };
    world.water.update(elapsed, waterParams);

    // Keep sky/cloud dome + shadow framing in sync immediately.
    atmosphere.update(
      0,
      freeCamera ? resolveFreeCameraShadowFocus() : riderPos,
      camera.position,
    );
    hud.setTimeOfDay(preset);
  }

  function cycleTimeOfDay(): void {
    const idx = TIME_OF_DAY_ORDER.indexOf(currentTimeOfDay);
    const next = TIME_OF_DAY_ORDER[(idx + 1) % TIME_OF_DAY_ORDER.length] ?? 'afternoon';
    applyTimeOfDay(next);
    if (botMode !== 'audit') hud.showToast(`时段 → ${TIME_OF_DAY_LABELS[next]}`);
  }

  // Apply the initial afternoon preset so every subsystem starts synchronized.
  applyTimeOfDay(currentTimeOfDay, { initialBoot: true });

  const minimapData: MinimapData = {
    roads: (ir.roads ?? [])
      .filter((road) => (road.centerline?.length ?? 0) >= 2)
      .map((road) => ({
        points: road.centerline.map(([x, z]) => ({ x, z })),
        width: road.width_m,
        kind: road.bridge ? 'bridge' : road.road_class,
        name: road.name ?? undefined,
      })),
    waterPolygons: (ir.water ?? [])
      .filter((water) => (water.polygon?.length ?? 0) >= 3)
      .map((water) => ({
        points: (water.polygon ?? []).map(([x, z]) => ({ x, z })),
        kind: water.water_kind ?? 'water',
      })),
    waterLines: (ir.water ?? [])
      .filter((water) => (water.centerline?.length ?? 0) >= 2)
      .map((water) => ({
        points: (water.centerline ?? []).map(([x, z]) => ({ x, z })),
        width: water.width_m ?? 10,
        kind: water.water_kind ?? 'river',
        name: water.name ?? undefined,
      })),
    landmarks: landmarkEntries.map((entry) => ({
      id: entry.id,
      name: entry.shortName,
      x: entry.x,
      z: entry.z,
      color: entry.color,
    })),
    bounds: world.bounds,
  };

  minimap = createMinimap({
    data: minimapData,
    size: MINIMAP_SIZE,
    viewRadius: MINIMAP_VIEW_RADIUS,
    headingUp: false,
    showLabels: true,
    auditMode: botMode === 'audit',
  });

  // Click a minimap landmark marker to teleport to its safe road viewpoint.
  minimap.element.style.pointerEvents = 'auto';
  minimap.canvas.style.cursor = 'pointer';
  minimap.canvas.addEventListener('click', (event: MouseEvent) => {
    const rect = minimap.canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    const s = MINIMAP_SIZE / (2 * MINIMAP_VIEW_RADIUS);
    const half = MINIMAP_SIZE * 0.5;
    const state = physics.state;
    const wx = state.x + (sx - half) / s;
    const wz = state.z + (sy - half) / s;
    let best: LandmarkEntry | null = null;
    let bestPx = Infinity;
    for (const entry of landmarkEntries) {
      const px = Math.hypot((entry.x - wx) * s, (entry.z - wz) * s);
      if (px < bestPx) {
        bestPx = px;
        best = entry;
      }
    }
    if (best && bestPx <= 12) {
      teleportToLandmark(best.id);
    }
  });

  /* ------------------------------ Rendering ------------------------------ */
  function renderFrame(dt = 1 / 60): void {
    // Budgeted background atlas streaming: at most 2 texture upgrades per
    // rendered frame (single compare + zero allocations when queue is empty).
    drainFacadeUpgradeQueue();
    // Manual reset + postPipeline.render: accumulates RenderPass + bloom +
    // OutputPass statistics in `renderer.info` for true per-frame draw calls.
    renderer.info.reset();
    postPipeline.render(dt);
  }

  function syncUi(fps?: number): void {
    const state = physics.state;
    // HUD/state road chip: bridge deck + hero landmark forecourt zones.
    // Resolved BEFORE hud.update so getState().roadName === hudRoadName.
    const resolvedRoadName = resolveZoneRoadName(state.x, state.z, state.roadName);
    if (resolvedRoadName !== state.roadName) {
      state.roadName = resolvedRoadName;
    }
    minimap.update(state.x, state.z, state.yaw);
    hud.setAerialMode(cameraRig.isAerialMode());
    hudScratch.state = state;
    hudScratch.cameraMode = cameraRig.mode;
    hudScratch.fps = fps;
    // Real-world coordinate feed (x, z, heading, roadName) for the HUD /
    // upcoming real-streetview comparison window — zero allocation (reusable
    // scratch fields; current hud.ts ignores the extra properties).
    hudScratch.x = state.x;
    hudScratch.z = state.z;
    hudScratch.heading = state.yaw;
    hudScratch.roadName = resolvedRoadName;
    hud.update(hudScratch);
  }

  function simulate(dt: number, fps?: number): void {
    const frameDt = Number.isFinite(dt) ? Math.max(0, dt) : 0;
    elapsed += frameDt;

    let throttle: number;
    let brake: number;
    let steer: number;
    let sprint: boolean;
    if (botInput) {
      // Bot/bench path: skip the keyboard sample (avoids its per-frame object).
      throttle = clamp01(botInput.throttle ?? 0);
      brake = clamp01(botInput.brake ?? 0);
      steer = clamp(botInput.steer ?? 0, -1, 1);
      sprint = !!botInput.sprint;
    } else {
      const kb = keyboard.sample();
      if (kb.bell) pendingBell = true;
      throttle = kb.throttle;
      brake = kb.brake;
      steer = kb.steer;
      sprint = kb.sprint;
    }
    currentInputSprint = sprint;
    controlScratch.throttle = throttle;
    controlScratch.brake = brake;
    controlScratch.steer = steer;
    controlScratch.sprint = sprint;
    controlScratch.bell = pendingBell;

    // Fixed-step 1/120 s physics with a capped accumulator.
    accumulator += Math.min(frameDt, MAX_FRAME_DT);
    let steps = 0;
    while (accumulator >= FIXED_DT && steps < MAX_SUBSTEPS) {
      physics.stepFixed(FIXED_DT, controlScratch);
      accumulator -= FIXED_DT;
      steps++;
    }
    if (steps >= MAX_SUBSTEPS) accumulator = 0;

    const state = physics.state;
    riderPos.set(state.x, state.y, state.z);

    if (!freeCamera) {
      cameraRig.update(frameDt, state);
    }
    atmosphere.update(
      frameDt,
      freeCamera ? resolveFreeCameraShadowFocus() : riderPos,
      camera.position,
    );
    world.update(frameDt, elapsed);
    props.update(frameDt, elapsed, camera.position);
    horizon.update(frameDt, camera.position);
    soundScratch.speed = Math.abs(state.speed);
    soundScratch.isCoasting = state.isCoasting;
    soundScratch.surface = state.onBridge ? 'bridge' : 'asphalt';
    soundScratch.nearWater = world.isNearWater(state.x, state.z);
    soundScratch.timeOfDay = currentTimeOfDay;
    soundscape.update(soundScratch, frameDt);
    syncUi(fps);
  }

  /* --------------------------- App debug methods ------------------------- */

  function teleport(x: number, z: number, yawRad?: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
      throw new TypeError('teleport(x, z, yawRad?) expects finite numbers.');
    }
    const yaw =
      yawRad !== undefined && Number.isFinite(yawRad) ? yawRad : physics.state.yaw;
    freeCamera = false;
    physics.teleport(x, z, yaw, 0);
    accumulator = 0;
    const state = physics.state;

    if (cameraRig.mode === 'first') {
      cameraRig.teleport(state.x, state.z, state.yaw, { hold: false, mode: 'first' });
    } else {
      cameraRig.clearTeleport();
      // Drive the orbit rig to a settled pose immediately (no smoothing lag).
      for (let i = 0; i < 8; i++) cameraRig.update(0.1, state);
    }

    riderPos.set(state.x, state.y, state.z);
    atmosphere.update(0, riderPos, camera.position);
    props.update(0, elapsed, camera.position);
    refreshBikeHandlebarHeading();
    syncUi();
    renderFrame();
  }

  function setFreeCamera(
    pos: [number, number, number],
    lookAt: [number, number, number],
  ): void {
    if (pos.length !== 3 || lookAt.length !== 3) {
      throw new TypeError('setFreeCamera(pos, lookAt) expects two [x, y, z] tuples.');
    }
    freeCamera = true;
    camera.position.set(pos[0], pos[1], pos[2]);
    camera.up.set(0, 1, 0);
    camera.lookAt(lookAt[0], lookAt[1], lookAt[2]);
    camera.updateMatrixWorld(true);
    cameraRig.handlebar.setVisible(false);
    freeCameraTarget.set(lookAt[0], lookAt[1], lookAt[2]);
    atmosphere.update(0, resolveFreeCameraShadowFocus(), camera.position);
    props.update(0, elapsed, camera.position);
    refreshBikeHandlebarHeading();
    renderFrame();
  }

  function resumeBikeCamera(): void {
    freeCamera = false;
    cameraRig.clearTeleport();
    cameraRig.update(0.016, physics.state);
    atmosphere.update(0, riderPos, camera.position);
    props.update(0, elapsed, camera.position);
    refreshBikeHandlebarHeading();
    syncUi();
    renderFrame();
  }

  function setCameraMode(mode: PublicCameraMode): void {
    const target = mode === 'third' || (mode as string) === 'orbit' ? 'orbit' : 'first';
    if (cameraRig.mode === target) {
      if (!freeCamera) refreshBikeHandlebarHeading();
      return;
    }
    cameraRig.setMode(target);
    if (cameraRig.mode === 'first') {
      cameraRig.teleport(physics.state.x, physics.state.z, physics.state.yaw, {
        hold: false,
        mode: 'first',
      });
    } else {
      cameraRig.clearTeleport();
      for (let i = 0; i < 8; i++) cameraRig.update(0.1, physics.state);
    }
    refreshBikeHandlebarHeading();
    if (botMode === 'audit' && !freeCamera) {
      riderPos.set(physics.state.x, physics.state.y, physics.state.z);
      atmosphere.update(0, riderPos, camera.position);
      props.update(0, elapsed, camera.position);
      renderFrame();
    }
  }

  function setAerialMode(enabled: boolean): void {
    const next = !!enabled;
    cameraRig.setAerialMode(next);
    if (botMode === 'audit' && !freeCamera) {
      // External audit stepping: settle the 1.4 s aerial transition immediately.
      for (let i = 0; i < 18; i++) cameraRig.update(0.1, physics.state);
      refreshBikeHandlebarHeading();
      atmosphere.update(0, riderPos, camera.position);
      props.update(0, elapsed, camera.position);
      syncUi();
      renderFrame();
    } else if (!freeCamera) {
      refreshBikeHandlebarHeading();
      syncUi();
    } else {
      refreshBikeHandlebarHeading();
    }
  }

  function setTimeOfDay(preset: TimeOfDayPreset): void {
    if (preset !== 'afternoon' && preset !== 'golden' && preset !== 'dusk') return;
    applyTimeOfDay(preset);
    if (botMode === 'audit') renderFrame();
  }

  function getTimeOfDay(): TimeOfDayPreset {
    return currentTimeOfDay;
  }

  function getRealFacadeCount(): number {
    return realFacadeAtlas?.count ?? 0;
  }

  /** Live `(x, z, heading, roadName)` pose for the real-streetview HUD window. */
  function getPlayerPose(): PlayerPoseSnapshot {
    const state = physics.state;
    return {
      x: state.x,
      z: state.z,
      heading: state.yaw,
      roadName: resolveZoneRoadName(state.x, state.z, state.roadName),
    };
  }

  function setBotInput(input: BotInput | null): void {
    if (!input) {
      botInput = null;
      currentInputSprint = false;
      return;
    }
    botInputState.throttle = input.throttle ?? 0;
    botInputState.brake = input.brake ?? 0;
    botInputState.steer = input.steer ?? 0;
    botInputState.sprint = !!input.sprint;
    currentInputSprint = botInputState.sprint;
    botInput = botInputState;
  }

  function stepFrame(dtSec?: number): void {
    if (dtSec !== undefined && Number.isFinite(dtSec) && dtSec > 0) {
      simulate(dtSec);
    } else {
      if (!freeCamera) {
        cameraRig.update(0, physics.state);
        riderPos.set(physics.state.x, physics.state.y, physics.state.z);
        syncUi();
      }
      atmosphere.update(
        0,
        freeCamera ? resolveFreeCameraShadowFocus() : riderPos,
        camera.position,
      );
      props.update(0, elapsed, camera.position);
      refreshBikeHandlebarHeading();
    }
    renderFrame();
  }

  function ringBell(): void {
    cameraRig.handlebar.ringBell();
    soundscape.triggerBell();
  }

  function getState(): AppStateSnapshot {
    const state = physics.state;
    const info = renderer.info;
    return {
      x: state.x,
      y: state.y,
      z: state.z,
      yaw: state.yaw,
      pitch: state.pitch,
      speed: state.speed,
      speedKmh: state.speedKmh,
      isSprinting: Boolean(
        state.isSprinting ||
          ((currentInputSprint || botInput?.sprint === true) &&
            !state.isBraking &&
            state.speed > 0.3),
      ),
      roadName: state.roadName,
      nearWater: state.nearWater,
      onBridge: state.onBridge,
      cameraMode: cameraRig.mode === 'orbit' ? 'third' : 'first',
      render: {
        calls: info.render.calls,
        triangles: info.render.triangles,
        geometries: info.memory.geometries,
        textures: info.memory.textures,
      },
    };
  }

  function getLandmarks(): AppLandmarkInfo[] {
    return landmarkEntries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      x: entry.x,
      z: entry.z,
      spawnX: entry.spawnX,
      spawnZ: entry.spawnZ,
      spawnYaw: entry.spawnYaw,
    }));
  }

  function getSliceRoute(): P2[] {
    return sliceRoute.map(([x, z]) => [x, z] as P2);
  }

  function teleportToLandmark(id: string): void {
    const entry = landmarkEntries.find((item) => item.id === id);
    if (!entry) return;
    teleport(entry.spawnX, entry.spawnZ, entry.spawnYaw);
    if (botMode !== 'audit') hud.showToast(`传送 → ${entry.name}`);
  }

  function getRendererInfo(): RendererInfo {
    const context = renderer.getContext();
    const debugInfo = context.getExtension('WEBGL_debug_renderer_info');
    const vendor = debugInfo
      ? context.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL)
      : context.getParameter(context.VENDOR);
    const rendererName = debugInfo
      ? context.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)
      : context.getParameter(context.RENDERER);
    return {
      vendor: String(vendor),
      renderer: String(rendererName),
      calls: renderer.info.render.calls,
      triangles: renderer.info.render.triangles,
      geometries: renderer.info.memory.geometries,
      textures: renderer.info.memory.textures,
    };
  }

  /* --------------------------- Public API objects ------------------------ */

  const debugApi: YutaiDebugApi = {
    ready: false,
    getRendererInfo,
    teleport: (x: number, z: number, yaw: number) => {
      teleport(x, z, yaw);
    },
    renderOnce: () => {
      atmosphere.update(
        0,
        freeCamera ? resolveFreeCameraShadowFocus() : riderPos,
        camera.position,
      );
      props.update(0, elapsed, camera.position);
      refreshBikeHandlebarHeading();
      renderFrame();
    },
  };
  window.__YUTAI_DEBUG__ = debugApi;

  const stats: AppStats = {
    world: world.stats,
    props: props.stats,
    landmarks: {
      count: landmarksResult.landmarks.length,
      items: landmarksResult.landmarks.map((item) => ({
        kind: item.kind,
        labelZh: item.labelZh,
        triangles: item.stats.triangles,
        meshes: item.stats.meshes,
        colliders: item.stats.colliders,
      })),
    },
    horizonCount: horizonFootprints.length,
    microScenes: {
      drawCalls: microScenes.stats.drawCalls,
      triangles: microScenes.stats.triangles,
      sceneCount: microScenes.stats.sceneCount,
    },
    realFacadeCount: realFacadeAtlas?.count ?? 0,
    facadeAtlasCount: 0,
    facadeAtlasesLoaded: 0,
    bootMs: 0,
    bootStages,
    anisotropyTexturesUpgraded: 0,
  };

  const appApi: YutaiAppApi = {
    ready: false,
    stats,
    getState,
    teleport,
    setFreeCamera,
    resumeBikeCamera,
    setCameraMode,
    setAerialMode,
    setTimeOfDay,
    getTimeOfDay,
    getRealFacadeCount,
    getPlayerPose,
    setBotInput,
    stepFrame,
    ringBell,
    getLandmarks,
    getSliceRoute,
  };
  window.__YUTAI_APP__ = appApi;

  // Progressive 12–20+ atlas streaming wiring: bind telemetry + optional page
  // subscriptions now that `stats` / `hud` exist; boot continues below.
  statsRef = stats;
  attachProgressiveFacadeAtlasHooks();
  syncFacadeAtlasTelemetry(false);

  /* ----------------------------- Event wiring ---------------------------- */

  function onKeyDown(event: KeyboardEvent): void {
    if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
    if (isEditableTarget(event.target)) return;
    if (event.code === 'KeyB') {
      pendingBell = true;
      event.preventDefault();
      return;
    }
    if (event.code === 'KeyR') {
      if (freeCamera) resumeBikeCamera();
      teleport(defaultSpawn.x, defaultSpawn.z, defaultSpawn.yaw);
      hud.showToast('返回起点 · 湖陵二路');
      event.preventDefault();
      return;
    }
    if (event.code === 'KeyT') {
      cycleTimeOfDay();
      event.preventDefault();
      return;
    }
    const digitMatch = GAME_KEY_DIGIT.exec(event.code);
    if (digitMatch) {
      const index = Number(digitMatch[1]) - 1;
      const entry = landmarkEntries[index];
      if (entry) {
        if (freeCamera) resumeBikeCamera();
        teleportToLandmark(entry.id);
        event.preventDefault();
      }
    }
  }

  function onResize(): void {
    const width = Math.max(1, window.innerWidth);
    const height = Math.max(1, window.innerHeight);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(targetPixelRatio());
    renderer.setSize(width, height);
    postPipeline.setSize(width, height);
    renderFrame();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(rafId);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('beforeunload', dispose);
    window.removeEventListener('pagehide', dispose);
    keyboard.dispose();
    cameraRig.dispose();
    hud.dispose();
    minimap.dispose();
    soundscape.dispose();
    props.dispose();
    microScenes.dispose();
    microScenes.group.removeFromParent();
    world.dispose();
    for (const unsubscribe of facadeAtlasUnsubscribers) {
      try {
        unsubscribe();
      } catch {
        /* ignore unsubscribe failures */
      }
    }
    facadeAtlasUnsubscribers.length = 0;
    facadeUpgradeQueue.length = 0;
    facadeUpgradeCursor = 0;
    anisoScheduledTextures.clear();
    progressivePatchedMaterials.clear();
    statsRef = null;
    realFacadeAtlas?.dispose();
    horizon.dispose();
    disposeGroup(landmarksResult.group);
    landmarksResult.group.removeFromParent();
    atmosphere.dispose();
    postPipeline.dispose();
    signAtlas.dispose();
    pbrLib.dispose();
    scene.clear();
    renderer.dispose();
    renderer.domElement.remove();
  }

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('resize', onResize);
  window.addEventListener('beforeunload', dispose);
  window.addEventListener('pagehide', dispose);

  /* ------------------------------ GPU pre-warm --------------------------- */

  /**
   * Single-pass GPU pre-warm: upload every material texture, then let the post
   * pipeline warm all geometry / instance VBOs, shadow-caster depth programs
   * and the real RGBA16Float samples=4 MSAA scene PSOs through one unculled
   * pass, instead of compiling throwaway 8-bit / samples=1 programs first.
   */
  function prewarmSceneGpuResources(): void {
    // (a) Explicit GPU texture upload: material maps + facade atlases + IBL env.
    const warmTextureKeys = [
      'map',
      'normalMap',
      'roughnessMap',
      'metalnessMap',
      'aoMap',
      'emissiveMap',
      'bumpMap',
      'alphaMap',
    ] as const;
    const uploadedTextures = new Set<THREE.Texture>();
    const inspectedMaterials = new Set<THREE.Material>();
    const uploadTexture = (candidate: unknown): void => {
      const texture = candidate as THREE.Texture | null | undefined;
      if (!texture || texture.isTexture !== true || uploadedTextures.has(texture)) return;
      uploadedTextures.add(texture);
      try {
        renderer.initTexture(texture);
      } catch {
        // Non-fatal: a texture skipped here will upload lazily on its first draw.
      }
    };
    scene.traverse((object) => {
      const host = object as THREE.Object3D & {
        material?: THREE.Material | THREE.Material[] | null;
      };
      const material = host.material;
      if (!material) return;
      const materials = Array.isArray(material) ? material : [material];
      for (const item of materials) {
        if (!item || inspectedMaterials.has(item)) continue;
        inspectedMaterials.add(item);
        const textureRecord = item as unknown as Record<string, unknown>;
        for (const key of warmTextureKeys) uploadTexture(textureRecord[key]);
      }
    });
    for (const texture of realFacadeAtlas?.textures ?? []) uploadTexture(texture);
    uploadTexture(scene.environment);

    // (b) Temporarily disable frustum culling so the prewarm pass touches every
    //     renderable in the scene (all building cells, landmarks, props, micro-scenes).
    const savedFrustumCulled: Array<{ object: THREE.Object3D; value: boolean }> = [];
    scene.traverse((object) => {
      if (object.frustumCulled !== true) return;
      const renderable = object as THREE.Object3D & {
        isMesh?: boolean;
        isInstancedMesh?: boolean;
        isSkinnedMesh?: boolean;
        isPoints?: boolean;
        isLine?: boolean;
      };
      if (
        renderable.isMesh === true ||
        renderable.isInstancedMesh === true ||
        renderable.isSkinnedMesh === true ||
        renderable.isPoints === true ||
        renderable.isLine === true
      ) {
        savedFrustumCulled.push({ object, value: object.frustumCulled });
        object.frustumCulled = false;
      }
    });

    try {
      // Warm geometry / instance VBOs, shadow depth programs and the real MSAA
      // scene PSOs in one pass through the post-processing pipeline.
      postPipeline.prewarm(scene, camera);
    } finally {
      // Restore exact original frustumCulled flags and drop scratch references.
      for (const entry of savedFrustumCulled) entry.object.frustumCulled = entry.value;
      savedFrustumCulled.length = 0;
      uploadedTextures.clear();
      inspectedMaterials.clear();
    }
  }

  /* --------------------------- Ready / warmup ---------------------------- */

  setBootStep('就绪', 100);

  // Run the exact spawn initialization ONCE while WebP ImageBitmap decodes,
  // PBR JPEG img.decode() and the HDR PMREM finish in the background.
  // (prewarmSceneGpuResources() never mutates camera / physics / HUD / minimap,
  // so the old second teleport + simulate(0) before renderFrame was pure waste.)
  freeCamera = false;
  cameraRig.teleport(physics.state.x, physics.state.z, physics.state.yaw, {
    hold: false,
    mode: 'first',
  });
  cameraRig.clearTeleport();
  simulate(0);
  const worldAfterAssetsMs = performance.now() - worldAfterAssetsStart;

  // Right before GPU pre-warm, wait for the first-paint facade barrier:
  //  - progressive 12–20+ atlas loader: only the core-corridor priority
  //    barrier (coreReady / priorityReady / initialReady) is awaited so boot
  //    never blocks on every full-city WebP page;
  //  - current 3-atlas loader: the full `texturesReady` barrier (fast, local).
  // A hard cap (FIRST_PAINT_ATLAS_BARRIER_CAP_MS) guarantees bootMs stays well
  // under 4,500 ms even on a slow / offline multi-atlas bundle; anything still
  // streaming is picked up in the background with zero frame stutter.
  const tailAssetsStart = performance.now();
  const firstPaintBarrier = resolveFirstPaintFacadeBarrier();
  const [firstPaintBarrierSettled] = await Promise.all([
    waitForAtlasBarrierWithTimeout(
      firstPaintBarrier.promise,
      FIRST_PAINT_ATLAS_BARRIER_CAP_MS,
    ),
    atmosphere.ready,
    pbrDecodePromise,
  ]);
  assetsWaitMs += performance.now() - tailAssetsStart;
  bootStages.assetsMs = Math.round(assetsWaitMs * 10) / 10;
  bootStages.worldMs =
    Math.round((irCpuMs + signAtlasMs + worldAfterAssetsMs) * 10) / 10;

  // Background completion: the full bundle barrier resolves after first paint
  // for the progressive loader (or immediately for the awaited 3-atlas path),
  // enqueueing any remaining textures for the budgeted per-frame upgrade queue.
  if (firstPaintBarrierSettled && !firstPaintBarrier.isCorePriority) {
    handleFacadeAtlasesFullyReady();
  }
  const fullAtlasReady = realFacadeAtlas?.texturesReady;
  if (fullAtlasReady) {
    void Promise.resolve(fullAtlasReady).then(
      () => {
        if (disposed) return;
        handleFacadeAtlasesFullyReady();
      },
      () => undefined,
    );
  }

  // Pass 2: re-scan after the first-paint facade barrier / PBR JPEG decode.
  applyMaxAnisotropyToSceneTextures();
  stats.anisotropyTexturesUpgraded = anisotropyTexturesUpgraded;
  scanFacadeAtlasForNewTextures();
  syncFacadeAtlasTelemetry(false);

  // Single-pass GPU pre-warm through the post-processing pipeline.
  const prewarmStartedAt = performance.now();
  prewarmSceneGpuResources();
  bootStages.prewarmMs = elapsedMs(prewarmStartedAt);

  // Render the single full-resolution post-pipeline frame from the already
  // settled spawn pose: compiles the MSAA RenderPass + OutputPass, leaves true
  // spawn draw calls/triangles in renderer.info and the crisp spawn frame on
  // the canvas for ?bot=audit.
  const firstFrameStartedAt = performance.now();
  renderFrame(1 / 60);
  bootStages.firstFrameMs = elapsedMs(firstFrameStartedAt);

  if (!botMode) {
    hideSplashGracefully();
  } else {
    hideSplashInstant();
  }

  stats.bootMs = Math.round(performance.now() - bootStartedAt);
  debugApi.ready = true;
  appApi.ready = true;
  closeBootYieldChannel();

  // ?bot=audit stays externally stepped (renderOnce / stepFrame / teleport).
  if (botMode !== 'audit') {
    let lastRafTime = 0;
    let rafWarmupTicks = 0;
    let smoothedFps = 60;
    const frame = (now: number): void => {
      if (disposed) return;
      let dt: number;
      if (rafWarmupTicks < 2) {
        // First two rAF callbacks after ready: clamp to a nominal 1/60 s so
        // boot→first-frame / post-ready settle gaps never inject >20 ms steps.
        dt = 1 / 60;
        lastRafTime = now;
        rafWarmupTicks += 1;
      } else {
        dt = Math.min(0.1, Math.max(0, (now - lastRafTime) / 1000));
        lastRafTime = now;
      }
      if (dt > 0.0001) {
        smoothedFps = smoothedFps * 0.92 + (1 / dt) * 0.08;
      }
      simulate(dt, smoothedFps);
      renderFrame(dt);
      rafId = window.requestAnimationFrame(frame);
    };
    rafId = window.requestAnimationFrame(frame);
  }
}

boot().catch((error: unknown) => {
  console.error('[Bike Around Yutai] boot failed:', error);
  const statusEl = document.getElementById('boot-status');
  if (statusEl) {
    statusEl.textContent = `启动失败：${error instanceof Error ? error.message : String(error)}`;
  }
});
