/**
 * Yutai city world assembler — unified entry point.
 *
 * ```ts
 * const ir = await loadCityIR();
 * const world = buildCityWorld(ir, pbrLib, signAtlas);
 * scene.add(world.group);
 *
 * // each frame:
 * world.update(dt, elapsedSeconds);
 *
 * // physics:
 * const physicsWorld = createPhysicsWorldData({
 *   bounds: world.bounds,
 *   colliders: world.colliders,
 *   curbs: world.curbEdges,
 *   roadCurves: world.roadCurves,
 *   roadNameAt: world.roadNameAt,
 *   isNearWater: world.isNearWater,
 * });
 * ```
 */

import * as THREE from 'three';
import type { CityIRBundle } from '../ir/schema';
import type { FogUniforms, PbrLibrary, RealFacadeAtlas } from '../materials';
import type { SignAtlas } from '../signage';
import {
  buildRoads,
  type RoadBuildResult,
  type RoadStats,
} from './roadBuilder';
import {
  buildWater,
  type WaterBounds,
  type WaterBuildResult,
  type WaterStats,
} from './waterBuilder';
import {
  buildBlocks,
  type BlockBuildResult,
  type BlockStats,
} from './blockBuilder';
import {
  buildBuildings,
  type BuildingBuildResult,
  type BuildingBuildStats,
} from './buildingBuilder';
import {
  disposeGroup,
  type Bounds2D,
  type CurbEdgeRecord,
  type PlanarPoint,
  type RoadCurve,
  type TrafficPath,
  type WorldColliderSegment,
} from './geoUtils';
import { loadCityIR } from './irLoader';

export * from './geoUtils';
export * from './irLoader';
export * from './roadBuilder';
export * from './waterBuilder';
export * from './blockBuilder';
export * from './buildingBuilder';

/* -------------------------------------------------------------------------- */
/* World assembly                                                              */
/* -------------------------------------------------------------------------- */

export interface CityWorldOptions {
  /** Shared fog uniforms (defaults to the PBR library's fog bundle). */
  fogUniforms?: FogUniforms | null;
  /**
   * Split building batches into a 3×3 band grid derived from `owner_cell_id`
   * so the camera frustum can drop off-screen / behind-viewer chunks (default
   * true — set false for one global building batch).
   */
  groupByCell?: boolean;
  /** Legacy option (ignored): spatial grouping is fixed at 3×3 bands. */
  cellCluster?: number;
  /**
   * Extra hero road centerlines for facade trim LOD (in addition to the
   * hero roads derived from the IR and landmark discs).
   */
  heroCorridors?: PlanarPoint[][];
  includeRoads?: boolean;
  includeWater?: boolean;
  includeBlocks?: boolean;
  includeBuildings?: boolean;
  /**
   * Real Baidu street-view facade atlas bundle (owned by the caller; the
   * world neither disposes it nor transfers ownership). Supports any atlas
   * count `N` (the loader shares one glow uniform and iterates every page).
   * A null / empty / malformed bundle degrades cleanly to procedural facades.
   */
  realFacadeAtlas?: RealFacadeAtlas | null;
  /** Renderer used for anisotropy on the procedural facade textures. */
  renderer?: THREE.WebGLRenderer | null;
}

/**
 * Per-builder wall-clock breakdown for `buildCityWorld()` (milliseconds,
 * `performance.now()`; rounded to 2 decimals). Exposed through
 * `window.__YUTAI_APP__.stats.world.timings` so the Wave 11 `worldMs` budget
 * can be attributed to each assembly stage without extra instrumentation.
 *
 * Sum of `roadsMs + waterMs + blocksMs + buildingsMs + collidersMs + statsMs`
 * estimates `totalMs`; the small residual is the surrounding group/result
 * bookkeeping.
 */
export interface WorldBuildTimings {
  /** `buildRoads()` (roads, bridges, intersections, sidewalks, curbs). */
  roadsMs: number;
  /** `buildWater()` (river/pond surfaces, revetments, rails, water bounds). */
  waterMs: number;
  /** `buildBlocks()` (grounds, walls, urban void upgrades, instanced props). */
  blocksMs: number;
  /** Hero-corridor derivation + `buildBuildings()` (see `stats.buildings.timings` for its internal split). */
  buildingsMs: number;
  /** Collider aggregation into one pre-sized array (roads → water → blocks → buildings). */
  collidersMs: number;
  /** `countTriangles()` scene-graph traversal + `computeWorldBounds()`. */
  statsMs: number;
  /** Whole `buildCityWorld()` wall-clock up to result assembly. */
  totalMs: number;
}

export interface CityWorldStats {
  drawCalls: number;
  triangles: number;
  colliders: number;
  curbEdges: number;
  roadCurves: number;
  trafficPaths: number;
  roads: RoadStats;
  water: WaterStats;
  blocks: BlockStats;
  buildings: BuildingBuildStats;
  /** Per-builder wall-clock breakdown (see `WorldBuildTimings`). */
  timings: WorldBuildTimings;
}

export interface CityWorldResult {
  /** Root group containing roads / water / blocks / buildings sub-groups. */
  group: THREE.Group;
  roads: RoadBuildResult;
  water: WaterBuildResult;
  blocks: BlockBuildResult;
  buildings: BuildingBuildResult;
  /** Merged collider segments (buildings + compound walls + bridge rails + bank rails). */
  colliders: WorldColliderSegment[];
  /** Alias of `colliders` (contract name used by roadBuilder). */
  colliderSegments: WorldColliderSegment[];
  /** Curbs for soft bump impulses (from road sidewalks). */
  curbEdges: CurbEdgeRecord[];
  /** Road centerline elevation curves (bridge decks carry `y` + `isBridge`). */
  roadCurves: RoadCurve[];
  /** Main-road centerlines for `TrafficController`. */
  trafficPaths: TrafficPath[];
  /** Water proximity queries for the soundscape / physics layers. */
  waterBounds: WaterBounds;
  isNearWater: (x: number, z: number, margin?: number) => boolean;
  roadNameAt: (x: number, z: number) => string;
  /** Rideable / core bounds derived from the IR header plus geometry extents. */
  bounds: Bounds2D;
  /** Advance animated materials (water flow). `elapsed` overrides internal accumulation. */
  update: (deltaSeconds: number, elapsedSeconds?: number) => void;
  /**
   * Drive dusk/night emissive glow on building facades (windows, horizontal &
   * vertical signs, warm shopfront interiors) and, when present, the optional
   * caller-owned `realFacadeAtlas.setEmissiveIntensity` hook. 0 = afternoon
   * (all glow off), ~0.38 = golden hour, 1 = dusk. Non-finite / negative input
   * is treated as 0; input is clamped to <= 1.5.
   *
   * Blocks, water and micro-scenes expose no emissive dusk hook (blocks/water
   * have no dusk controller; micro-scenes auto-ramp from the shared fog
   * uniforms and are assembled separately), so buildings are the sole owner.
   */
  setDuskGlow: (intensity: number) => void;
  stats: CityWorldStats;
  dispose: () => void;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Defensive pass-through for the caller-owned real-facade atlas bundle.
 *
 * The facade loader (`facadeAtlasLoader.ts`) is N-generic: `manifest.atlases`
 * may list any N pages (bounded only by `MAX_ATLAS_COUNT = 64`), one material
 * per loaded page, and `setEmissiveIntensity` loops every material behind one
 * shared glow uniform — so 12–20+ atlases / 450–700+ entries need no special
 * handling here. This guard only shields the builders from partially-formed
 * bundles: `buildingBuilder` requires an `entries` Map and a `materials` array
 * (reads `entries.size`, `entries.get`, `materials.map`). Null / missing
 * entries / empty-or-missing materials degrade to procedural facades instead
 * of throwing mid-build. Valid bundles are returned by reference untouched.
 */
function normalizeRealFacadeAtlas(
  atlas: RealFacadeAtlas | null | undefined,
): RealFacadeAtlas | null {
  if (!atlas || typeof atlas !== 'object') return null;
  const entries = atlas.entries as Map<string, unknown> | undefined;
  if (!entries || typeof entries.get !== 'function' || typeof entries.size !== 'number') {
    return null;
  }
  if (!Array.isArray(atlas.materials) || atlas.materials.length === 0) return null;
  return atlas;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function countTriangles(root: THREE.Object3D): { drawCalls: number; triangles: number } {
  let drawCalls = 0;
  let triangles = 0;
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    drawCalls++;
    const geometry = mesh.geometry as THREE.BufferGeometry | undefined;
    if (!geometry) return;
    if (geometry.index) triangles += geometry.index.count / 3;
    else {
      const pos = geometry.getAttribute('position');
      if (pos) triangles += pos.count / 3;
    }
  });
  return { drawCalls, triangles: Math.floor(triangles) };
}

function computeWorldBounds(ir: CityIRBundle, children: readonly THREE.Group[]): Bounds2D {
  const core = ir.header?.core_bounds_local;
  if (
    core &&
    Number.isFinite(core.min_x) &&
    Number.isFinite(core.max_x) &&
    Number.isFinite(core.min_z) &&
    Number.isFinite(core.max_z)
  ) {
    return { minX: core.min_x, maxX: core.max_x, minZ: core.min_z, maxZ: core.max_z };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const child of children) {
    const box = new THREE.Box3().setFromObject(child);
    if (box.isEmpty()) continue;
    if (box.min.x < minX) minX = box.min.x;
    if (box.max.x > maxX) maxX = box.max.x;
    if (box.min.z < minZ) minZ = box.min.z;
    if (box.max.z > maxZ) maxZ = box.max.z;
  }
  if (!Number.isFinite(minX)) {
    return { minX: -1000, maxX: 1000, minZ: -1170, maxZ: 1170 };
  }
  return { minX, maxX, minZ, maxZ };
}

/**
 * Assemble the complete city world from a compiled City IR bundle.
 *
 * @param ir        City IR bundle (`loadCityIR()` or a dev JSON fixture).
 * @param pbrLib    Shared PBR material library (optional; plain fallbacks used when null).
 * @param signAtlas Sign atlas from `initSignage()` (optional; signs skipped when null).
 */
export function buildCityWorld(
  ir: CityIRBundle,
  pbrLib: PbrLibrary | null = null,
  signAtlas: SignAtlas | null = null,
  options: CityWorldOptions = {},
): CityWorldResult {
  if (!ir || typeof ir !== 'object') {
    throw new TypeError('[world] buildCityWorld expects a City IR bundle object');
  }
  const fog = options.fogUniforms ?? pbrLib?.fogUniforms ?? null;
  const realFacadeAtlas = normalizeRealFacadeAtlas(options.realFacadeAtlas);
  const tTotal0 = nowMs();

  const tRoads0 = nowMs();
  const roads = buildRoads(ir.roads ?? [], ir.intersections ?? [], {
    pbrLib,
    fogUniforms: fog,
  });
  const roadsMs = roundMs(nowMs() - tRoads0);

  const tWater0 = nowMs();
  const water = buildWater(ir.water ?? [], {
    pbrLib,
    fogUniforms: fog,
  });
  const waterMs = roundMs(nowMs() - tWater0);

  const tBlocks0 = nowMs();
  const blocks = buildBlocks(ir.blocks ?? [], {
    pbrLib,
    fogUniforms: fog,
    coreBounds: ir.header?.core_bounds_local ?? null,
  });
  const blocksMs = roundMs(nowMs() - tBlocks0);

  const tBuildings0 = nowMs();
  const HERO_CORRIDOR_NAMES = new Set(['湖陵二路', '鱼新一路', '古亭老街', '湖陵三路']);
  const irHeroCorridors: PlanarPoint[][] = (ir.roads ?? [])
    .filter((r) => typeof r.name === 'string' && HERO_CORRIDOR_NAMES.has(r.name))
    .map((r) => (Array.isArray(r.centerline) ? (r.centerline as PlanarPoint[]) : []))
    .filter((line) => line.length > 1);
  const heroCorridors = options.heroCorridors
    ? [...irHeroCorridors, ...options.heroCorridors]
    : irHeroCorridors;

  const buildings = buildBuildings(ir.buildings ?? [], {
    pbrLib,
    signAtlas,
    fogUniforms: fog,
    groupByCell: options.groupByCell !== false,
    cellCluster: options.cellCluster,
    heroCorridors,
    realFacadeAtlas,
    renderer: options.renderer ?? null,
  });
  const buildingsMs = roundMs(nowMs() - tBuildings0);

  const group = new THREE.Group();
  group.name = 'yutai-city-world';

  const subGroups: THREE.Group[] = [];
  if (options.includeBlocks !== false) {
    group.add(blocks.group);
    subGroups.push(blocks.group);
  }
  if (options.includeRoads !== false) {
    group.add(roads.group);
    subGroups.push(roads.group);
  }
  if (options.includeWater !== false) {
    group.add(water.group);
    subGroups.push(water.group);
  }
  if (options.includeBuildings !== false) {
    group.add(buildings.group);
    subGroups.push(buildings.group);
  }

  // Pre-sized single-allocation merge: identical order and contents to
  // `[...roads, ...water, ...blocks, ...buildings]` without the intermediate
  // spread-iterator growth churn.
  const tColliders0 = nowMs();
  const colliderParts: readonly WorldColliderSegment[][] = [
    roads.colliderSegments,
    water.colliderSegments,
    blocks.colliderSegments,
    buildings.colliderSegments,
  ];
  let colliderCount = 0;
  for (const part of colliderParts) colliderCount += part.length;
  const colliders: WorldColliderSegment[] = new Array(colliderCount);
  let colliderWrite = 0;
  for (const part of colliderParts) {
    for (let i = 0; i < part.length; i++) {
      colliders[colliderWrite++] = part[i]!;
    }
  }
  const collidersMs = roundMs(nowMs() - tColliders0);

  const waterBounds = water.waterBounds;
  const isNearWater = (x: number, z: number, margin = 24): boolean =>
    waterBounds.isNearWater(x, z, margin);

  let elapsedAccum = 0;
  const update = (deltaSeconds: number, elapsedSeconds?: number): void => {
    const dt = Number.isFinite(deltaSeconds) ? deltaSeconds : 0;
    let t: number;
    if (elapsedSeconds !== undefined && Number.isFinite(elapsedSeconds)) {
      t = elapsedSeconds;
      elapsedAccum = elapsedSeconds;
    } else {
      elapsedAccum += dt;
      t = elapsedAccum;
    }
    water.update(t);
  };

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    // Dispose building geometry/materials + procedural facade texture sets
    // first; this also detaches caller-owned real-facade meshes so the
    // `disposeGroup` pass below cannot dispose the shared atlas materials.
    buildings.dispose();
    disposeGroup(group);
  };

  const tStats0 = nowMs();
  const counts = countTriangles(group);
  const bounds = computeWorldBounds(ir, subGroups);
  const statsMs = roundMs(nowMs() - tStats0);

  const timings: WorldBuildTimings = {
    roadsMs,
    waterMs,
    blocksMs,
    buildingsMs,
    collidersMs,
    statsMs,
    totalMs: roundMs(nowMs() - tTotal0),
  };

  const stats: CityWorldStats = {
    drawCalls: counts.drawCalls,
    triangles: counts.triangles,
    colliders: colliders.length,
    curbEdges: roads.curbEdges.length,
    roadCurves: roads.roadElevationCurves.length,
    trafficPaths: roads.trafficPaths.length,
    roads: roads.stats,
    water: water.stats,
    blocks: blocks.stats,
    buildings: buildings.stats,
    timings,
  };

  return {
    group,
    roads,
    water,
    blocks,
    buildings,
    colliders,
    colliderSegments: colliders,
    curbEdges: roads.curbEdges,
    roadCurves: roads.roadElevationCurves,
    trafficPaths: roads.trafficPaths,
    waterBounds,
    isNearWater,
    roadNameAt: roads.roadNameAt,
    bounds,
    update,
    setDuskGlow: (intensity: number) => {
      const level = Number.isFinite(intensity) ? Math.min(1.5, Math.max(0, intensity)) : 0;
      buildings.setDuskGlow(level);
    },
    stats,
    dispose,
  };
}

/**
 * Convenience async entry: load the IR bundle from `url` (and optional horizon
 * footprints) before assembling the world. `pbrLib` and `signAtlas` are
 * created by the caller (or pass null to build with fallback materials).
 */
export async function loadAndBuildCityWorld(
  pbrLib: PbrLibrary | null = null,
  signAtlas: SignAtlas | null = null,
  options: CityWorldOptions & { irUrl?: string } = {},
): Promise<CityWorldResult> {
  const ir = await loadCityIR(options.irUrl ?? './data/yutai-ir.json.gz');
  return buildCityWorld(ir, pbrLib, signAtlas, options);
}
