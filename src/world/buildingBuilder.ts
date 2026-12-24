/**
 * Core visual engine: procedural county-town buildings from City IR.
 *
 * 2,200+ `BuildingRecord`s are batched by material bucket into < 18 draw calls
 * (11 procedural buckets + up to one real-facade mesh per atlas):
 *
 *   wallPlaster  | wallOldTiles | wallOldPlaster | corrugated (walls + roofs)
 *   roofFlat     | roofTiles    | windows        | shopfront
 *   trim (awnings, AC units, security cages, balconies, cornices, brackets)
 *   signs (horizontal lightboxes) | verticalSigns (竖牌灯箱)
 *
 * V2 facade pipeline:
 *  - Real Baidu street-view facades (`options.realFacadeAtlas`) replace the
 *    procedural wall, windows, shopfront, signs and podium on matched edges
 *    (`fid:edgeIndex`, raw footprint edge index) with a photo-textured quad
 *    (`u0` at raw footprint point A, `u1` at B, `v0` top / `v1` bottom,
 *    `flipY = false`) plus a slim 3D cornice for parallax.
 *  - Procedural walls use weathered `map` + `bumpMap` sets (modern stucco,
 *    old brick plaster, ceramic tile) at metric world UVs (`u = m / 4`).
 *  - Windows map to a 4×4 bay atlas (`map` + `roughnessMap` + `emissiveMap`);
 *    40 % of non-photographed commercial bays also carry protruding double-sided
 *    vertical shop lightboxes (竖牌灯箱) from a 16-sign atlas. At dusk the bay
 *    selector biases upper floors toward the warm lit-room variants (clustered
 *    per floor) so apartment windows glow with warm evening variety.
 *  - `setDuskGlow(intensity)` drives window / sign / vertical-sign emissives,
 *    warm shopfront interior glow (a small emissive-only interior atlas with
 *    six lit palettes, a dim half-closed cell and a black shutter cell) and the
 *    optional caller-owned `realFacadeAtlas.setEmissiveIntensity` hook.
 *
 * Facade grammar (拒绝千楼一面):
 *  - Street-front ground floor (`street_front_edges` / `shop_units`, 4.0 m):
 *    individually split shop bays with recessed dark glass / half-closed roller
 *    shutters, a 0.45 m projecting awning and a 0.75 m Chinese sign lightbox
 *    mapped into `signAtlas.getSlotUV(slotId)` (real `sign_text` POI match
 *    first, otherwise deterministic 0..115 selection -> 30 % chain / 70 % local
 *    plus half-closed & vacant boards). Every sign slot is validated against
 *    the painted atlas cells so no sign face can sample a blank white gutter.
 *  - Upper floors: atlas window bays; highrise residential gets concrete-tone
 *    balconies with balustrades + a dark-grey 1–2F stone podium (podium floors
 *    stay clean: hidden windows and balconies are skipped over the skirt);
 *    street shophouses get AC units / security window cages.
 *  - Gable walls (short non-street sides) stay clean blank plaster / old tile.
 *  - Roofs: flat slab + crisp concrete-coping parapet rim + rooftop add-ons
 *    (stairwell penthouses, solar water heaters, AC units, water tanks — all
 *    merged into existing buckets), gabled/hipped tile roofs (red or grey),
 *    blue corrugated steel shed roofs (shed / blue roof_color).
 *  - Low-saturation 鲁西南 palette + satellite-sampled `roof_color` and a
 *    0.68x -> 1.0 vertex-colour ground-contact AO in the bottom 1.8 m.
 *
 * Every non-landmark building outline is exported as collider segments for
 * `spatialCollision`. `groupByCell` enables per-250m-cell batching when a
 * caller wants cell-level culling instead of global batching.
 */

import * as THREE from 'three';
import type { BuildingRecord, ShopUnit, StreetFrontEdge } from '../ir/schema';
import { getSlotUV, type SignAtlas } from '../signage';
import { HERO_ROOFTOP_SIGN_SLOTS, pickHeroRooftopSignTile } from '../signage/signAtlas';
import type { SignStatus } from '../signage/signTemplates';
import {
  createVerticalSignAtlas,
  createWeatheredWallTextures,
  createWindowTextureSet,
  getVerticalSignUV,
  getWindowBayUV,
  realFacadeKey,
  type FogUniforms,
  type PbrLibrary,
  type RealFacadeAtlas,
  type RealFacadeEntry,
  type VerticalSignAtlas,
  type WallTextureSet,
  type WeatheredWallTextureSet,
  type WindowTextureSet,
} from '../materials';
import {
  attachFog,
  clamp,
  clamp01,
  disposeGroup,
  hash01,
  hashString32,
  hashU32,
  hexToRgb,
  isBlueColor,
  isValidHexColor,
  lerp,
  mulberry32,
  pointInRing,
  polygonCentroid,
  polygonSignedArea,
  rgbJitter,
  rgbScale,
  sanitizeRing,
  triangulatePolygon,
  type ColorSpec,
  type EdgeFrame,
  type PlanarPoint,
  type QuadUVs,
  type RGB,
  type Vec3,
  type WorldColliderSegment,
} from './geoUtils';

/* -------------------------------------------------------------------------- */
/* Constants                                                                   */
/* -------------------------------------------------------------------------- */

export const BUILDING_BASE_Y = 0.15;
const AO_HEIGHT_M = 1.8;
const AO_BOTTOM_FACTOR = 0.68;
const GROUND_FLOOR_H_M = 4.0;
const SHOP_BAY_MODULE_M = 3.8;
const SIGN_HEIGHT_M = 0.75;
const AWNING_DEPTH_M = 0.45;
const AWNING_DROP_M = 0.18;
/** Number of painted slots laid out in the 4×32 sign atlas (`0..127`). */
const SIGN_SLOT_COUNT = 128;
/** Procedural wall textures tile once per 4 m in world space. */
const WALL_UV_METERS = 4.0;
const WALL_UV_SCALE = 1 / WALL_UV_METERS;
/** Real street-view facades: gentle ground-contact AO in the bottom 1.2 m. */
const REAL_FACADE_AO_HEIGHT_M = 1.2;
const REAL_FACADE_AO_BOTTOM = 0.86;
/** Fraction of non-photographed commercial bays carrying a 竖牌灯箱. */
const VERTICAL_SIGN_CHANCE = 0.4;

/* ---- Hero landmark keepout zones ---------------------------------------- */
/**
 * World-space AABB keepouts around the 5 hero landmark footprints plus their
 * visual plazas / forecourts. Generic IR buildings intersecting these boxes
 * are suppressed so stray procedural trims (flat-roof parapet copings,
 * balconies, rooftop add-ons) never intrude on hero-landmark sightlines —
 * e.g. the pale flat-roof coping slab of the old-town block that used to
 * cross the 鱼台市民中心 front-plaza sightline at z ≈ -1083, y ≈ 9.
 * Anchors/plazas mirror the IR landmark records (anchor + local extents).
 */
interface HeroLandmarkKeepout {
  id: string;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

const HERO_LANDMARK_KEEPOUTS: readonly HeroLandmarkKeepout[] = Object.freeze([
  // 孝贤广场 / 孝贤阁 — 116 m × 106 m east-of-road plaza (x 6.2..113.8, z ±58).
  { id: 'xiaoxian_square', minX: 6.2, maxX: 113.8, minZ: -58, maxZ: 58 },
  // 湖陵二路西支河主桥 — bridge deck + abutment carving radius.
  { id: 'huling2_xizhi_bridge', minX: -12, maxX: 41, minZ: 171, maxZ: 224 },
  // 人民商场 / 飞跃时代广场 — 104 m × 74 m forecourt around (480.18, 741.07).
  { id: 'renmin_plaza_feiyue_era', minX: 435, maxX: 525, minZ: 695, maxZ: 785 },
  // 鱼台县人民政府 — 134 m × 106 m plaza + south approach around (28.62, -876.63).
  { id: 'yutai_county_government', minX: -23.4, maxX: 80.7, minZ: -910.7, maxZ: -824 },
  // 鱼台市民中心 — 108 m × 72 m front plaza (world z -1182..-1110) plus a
  // 30 m forecourt apron to z ≈ -1080 so the opposite old-town row can never
  // read across the plaza sightline.
  { id: 'yutai_civic_center', minX: -23.51, maxX: 84.49, minZ: -1189.04, maxZ: -1080 },
]);

/**
 * True when the building footprint's XZ bounds intersect any hero-landmark
 * keepout box. Used to drop generic IR buildings that would overlap (or
 * visually clip into) a hero landmark plaza / forecourt.
 */
function intersectsHeroLandmarkKeepout(ring: readonly PlanarPoint[]): boolean {
  if (ring.length === 0) return false;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of ring) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minZ) minZ = p[1];
    if (p[1] > maxZ) maxZ = p[1];
  }
  for (const k of HERO_LANDMARK_KEEPOUTS) {
    if (maxX > k.minX && minX < k.maxX && maxZ > k.minZ && minZ < k.maxZ) return true;
  }
  return false;
}

/* ---- Spatial chunk grouping (3×3 cell frustum culling) ------------------- */
/**
 * `groupByCell` coalesces buildings into a 3×3 band split derived from the
 * occupied IR `owner_cell_id` range (col/row min..max divided into thirds).
 * 3×3 bands stay under the wide-view draw-call ceiling (~≤248) while giving
 * tighter frustum culling at spawn / street level than a 2×2 quadrant split
 * (recovering active triangles) — 9 chunks max, fewer when a band is empty.
 */
interface CellBandRange {
  minCol: number;
  maxCol: number;
  minRow: number;
  maxRow: number;
}

function computeCellBandRange(buildings: readonly BuildingRecord[]): CellBandRange {
  let minCol = Infinity;
  let maxCol = -Infinity;
  let minRow = Infinity;
  let maxRow = -Infinity;
  for (const b of buildings) {
    const m = typeof b.owner_cell_id === 'string' ? /gc_c(\d+)_r(\d+)/.exec(b.owner_cell_id) : null;
    if (!m) continue;
    const col = Number(m[1]);
    const row = Number(m[2]);
    if (col < minCol) minCol = col;
    if (col > maxCol) maxCol = col;
    if (row < minRow) minRow = row;
    if (row > maxRow) maxRow = row;
  }
  if (!Number.isFinite(minCol)) return { minCol: 0, maxCol: 19, minRow: 0, maxRow: 19 };
  return { minCol, maxCol, minRow, maxRow };
}

/** Deterministic culling-chunk key (3×3 bands) derived from an IR cell id. */
function spatialChunkKey(cellId: string | undefined, range: CellBandRange): string {
  const raw = cellId && cellId.length > 0 ? cellId : 'unknown';
  const m = /gc_c(\d+)_r(\d+)/.exec(raw);
  if (!m) return raw;
  const col = Number(m[1]);
  const row = Number(m[2]);
  const spanC = Math.max(1, range.maxCol - range.minCol + 1);
  const spanR = Math.max(1, range.maxRow - range.minRow + 1);
  const ci = Math.min(2, Math.max(0, Math.floor(((col - range.minCol) * 3) / spanC)));
  const ri = Math.min(2, Math.max(0, Math.floor(((row - range.minRow) * 3) / spanR)));
  return `gc_band_${ci}_${ri}`;
}

/* ---- Overlapping footprint dedupe --------------------------------------- */
/** True when segments ab and cd properly cross (not touching / collinear). */
function properSegmentCross(
  a: PlanarPoint,
  b: PlanarPoint,
  c: PlanarPoint,
  d: PlanarPoint,
): boolean {
  const cross = (p: PlanarPoint, q: PlanarPoint, r: PlanarPoint): number =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const o1 = cross(a, b, c);
  const o2 = cross(a, b, d);
  const o3 = cross(c, d, a);
  const o4 = cross(c, d, b);
  return ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0));
}

/** Interior sample lattice (n×n over the footprint bbox) for overlap ratios. */
function sampleFootprintInterior(ring: readonly PlanarPoint[], n = 5): PlanarPoint[] {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of ring) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minZ) minZ = p[1];
    if (p[1] > maxZ) maxZ = p[1];
  }
  const pts: PlanarPoint[] = [];
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < n; k++) {
      const x = minX + ((i + 0.5) / n) * (maxX - minX);
      const z = minZ + ((k + 0.5) / n) * (maxZ - minZ);
      if (pointInRing(x, z, ring)) pts.push([x, z]);
    }
  }
  if (pts.length === 0) pts.push(polygonCentroid(ring));
  return pts;
}

/**
 * Isolated stray outbuildings that sit alone in park / lawn beds and read as
 * orphan sheds from the aerial cameras:
 *  - bld_00851 (6×4 m corrugated warehouse in Shot 22's lawn bed)
 *  - bld_00823 (single-storey flat pavilion box in Shot 14's riverside park)
 * Never pruned when the building hosts real-facade manifest entries.
 */
const STRAY_OUTBUILDING_FIDS: ReadonlySet<string> = new Set(['bld_00851', 'bld_00823']);

/**
 * Prune interpenetrating OSM/Overture footprints (off-grid duplicates): when
 * two polygons overlap heavily / one sits inside the other, keep the
 * higher-fidelity footprint and skip the conflicting duplicate.
 * Priority: real street-view facade coverage → road-aligned street frontage /
 * shop units → larger footprint area. Adjacent rowhouses that merely touch
 * edges are preserved (their interior sample lattices do not overlap).
 */
function pruneOverlappingFootprints(
  buildings: readonly BuildingRecord[],
  realFacadeAtlas: RealFacadeAtlas | null,
): Set<number> {
  const skip = new Set<number>();
  if (buildings.length < 2) return skip;

  const facadeCounts = new Map<string, number>();
  if (realFacadeAtlas && realFacadeAtlas.entries.size > 0) {
    for (const entry of realFacadeAtlas.entries.values()) {
      if (entry && typeof entry.fid === 'string') {
        facadeCounts.set(entry.fid, (facadeCounts.get(entry.fid) ?? 0) + 1);
      }
    }
  }

  interface FootprintEntry {
    index: number;
    ring: readonly PlanarPoint[];
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
    boxArea: number;
    /** Interior sample lattice, computed lazily on first polygon test. */
    samples: PlanarPoint[] | null;
    realCount: number;
    roadAligned: number;
    area: number;
  }
  const getSamples = (e: FootprintEntry): PlanarPoint[] => {
    if (!e.samples) e.samples = sampleFootprintInterior(e.ring, 5);
    return e.samples;
  };

  const entries: FootprintEntry[] = [];
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i]!;
    if (
      b.landmark_override_id !== null &&
      b.landmark_override_id !== undefined &&
      String(b.landmark_override_id).length > 0
    ) {
      continue;
    }
    const ring = sanitizeBuildingRing(b.footprint as PlanarPoint[] | undefined);
    if (!ring) continue;
    const area = Math.abs(polygonSignedArea(ring.pts));
    if (area < 4) continue;
    if (intersectsHeroLandmarkKeepout(ring.pts)) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const p of ring.pts) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minZ) minZ = p[1];
      if (p[1] > maxZ) maxZ = p[1];
    }
    const fronts = b.street_front_edges?.length ?? 0;
    const units = b.shop_units?.length ?? 0;
    const realCount = typeof b.fid === 'string' ? facadeCounts.get(b.fid) ?? 0 : 0;
    const archetype = b.archetype ?? 'generic';
    // Stray outbuildings alone in park / lawn beds (never real-facade hosts).
    if (realCount === 0 && typeof b.fid === 'string' && STRAY_OUTBUILDING_FIDS.has(b.fid)) {
      skip.add(i);
      continue;
    }
    // Off-grid sliver footprints (Shot 14's diagonal 78 m × 10 m tan slab,
    // bld_00800): thin, long, low off-grid slivers cut across lane grids —
    // prune non-real-facade slivers so the block alignment stays clean.
    const longSide = Math.max(maxX - minX, maxZ - minZ);
    const shortSide = Math.min(maxX - minX, maxZ - minZ);
    if (
      realCount === 0 &&
      (archetype === 'old_town_house' || archetype === 'industrial_warehouse') &&
      shortSide > 0 &&
      longSide / shortSide > 6 &&
      shortSide < 11 &&
      area >= 120 &&
      area < 700 &&
      (b.height_m ?? 0) <= 12
    ) {
      skip.add(i);
      continue;
    }
    entries.push({
      index: i,
      ring: ring.pts,
      minX,
      maxX,
      minZ,
      maxZ,
      boxArea: (maxX - minX) * (maxZ - minZ),
      samples: null,
      realCount,
      roadAligned: fronts > 0 || units > 0 ? 1 : 0,
      area,
    });
  }

  entries.sort(
    (a, b) =>
      b.realCount - a.realCount ||
      b.area - a.area ||
      b.roadAligned - a.roadAligned ||
      a.index - b.index,
  );

  // 2D uniform-grid AABB bucket index (48 m cells, packed numeric keys).
  // Each surviving footprint is registered only in the cells its AABB
  // touches, so conflict tests only touch spatially adjacent candidates
  // instead of all N footprints.
  const CELL = 48;
  const CELL_STRIDE = 1024;
  const CELL_OFFSET = 512;
  const grid = new Map<number, FootprintEntry[]>();

  const conflicts = (a: FootprintEntry, b: FootprintEntry): boolean => {
    if (!(a.maxX > b.minX && a.minX < b.maxX && a.maxZ > b.minZ && a.minZ < b.maxZ)) return false;
    // Axis-aligned bounding-box overlap (> 15 % of the smaller footprint box):
    // Overture/OSM off-grid duplicates & tightly interpenetrating masses
    // (e.g. bld_00702/00710, bld_00818/00825, bld_00818/00844) read as
    // overlapping roofs/walls from the aerial camera — prune the lower-priority
    // one (real-facade building wins, else the larger primary building).
    const ix = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
    const iz = Math.min(a.maxZ, b.maxZ) - Math.max(a.minZ, b.minZ);
    if (ix > 0 && iz > 0) {
      const interBox = ix * iz;
      const ratio = interBox / Math.max(1e-6, Math.min(a.boxArea, b.boxArea));
      if (ratio > 0.15) return true;
    }
    // Plus true polygon-overlap fallback (interior sample containment).
    const aSamples = getSamples(a);
    let aInB = 0;
    for (const p of aSamples) if (pointInRing(p[0], p[1], b.ring)) aInB++;
    const bSamples = getSamples(b);
    let bInA = 0;
    for (const p of bSamples) if (pointInRing(p[0], p[1], a.ring)) bInA++;
    const ra = aInB / aSamples.length;
    const rb = bInA / bSamples.length;
    if (ra >= 0.15 || rb >= 0.15) return true;
    return false;
  };

  for (const e of entries) {
    const cx0 = Math.floor(e.minX / CELL);
    const cx1 = Math.floor(e.maxX / CELL);
    const cz0 = Math.floor(e.minZ / CELL);
    const cz1 = Math.floor(e.maxZ / CELL);
    // Manifest parity: NEVER prune a building that hosts real-facade entries
    // (bld_01655, bld_01151, …) — keep the photo host and prune the non-real
    // conflicting footprint instead so 100 % of manifest edges realize.
    let duplicate = false;
    if (e.realCount === 0) {
      scan: for (let cx = cx0; cx <= cx1; cx++) {
        const cxKey = (cx + CELL_OFFSET) * CELL_STRIDE;
        for (let cz = cz0; cz <= cz1; cz++) {
          const list = grid.get(cxKey + cz + CELL_OFFSET);
          if (!list) continue;
          for (const other of list) {
            if (conflicts(e, other)) {
              duplicate = true;
              break scan;
            }
          }
        }
      }
    }
    if (duplicate) {
      skip.add(e.index);
      continue;
    }
    for (let cx = cx0; cx <= cx1; cx++) {
      const cxKey = (cx + CELL_OFFSET) * CELL_STRIDE;
      for (let cz = cz0; cz <= cz1; cz++) {
        const key = cxKey + cz + CELL_OFFSET;
        let list = grid.get(key);
        if (!list) {
          list = [];
          grid.set(key, list);
        }
        list.push(e);
      }
    }
  }
  return skip;
}

/* ---- Oversized slab wing segmentation ----------------------------------- */
const SLAB_WING_ROOF_PALETTE = ['#8f8877', '#7d7a74', '#969289', '#a1998d', '#857365', '#767a73', '#899382'];

/**
 * Break up huge monolithic slab footprints (Shot 03's 108 m × 35.7 m highrise
 * backdrop slab, Shot 11/08 oversized old-town slabs, etc.) into stepped
 * 3–7 storey residential wings with varied heights & roof/colour tones:
 *  - highrise_residential slabs (area ≥ 1800 m², rectangularity ≥ 0.72) are
 *    re-expressed as 4–7 storey warm old-town walkup wings (loggia/stringcourse
 *    articulation + rooftop solar heaters) instead of one extruded monolith;
 *  - old_town_house slabs (area ≥ 1000 m², long side ≥ 44 m, rectangularity
 *    ≥ 0.72) split into 3–6 storey wings along their long axis.
 * Returns a map from original building index → synthetic wing records.
 */
function expandOversizedSlabs(
  buildings: readonly BuildingRecord[],
  skipIndices: ReadonlySet<number>,
  realFacadeAtlas: RealFacadeAtlas | null,
): Map<number, BuildingRecord[]> {
  const wings = new Map<number, BuildingRecord[]>();
  // Real-facade hosts are never split: `#w*` wings would lose `fid:edgeIndex`
  // binding and the manifest edge would never realize on a 3D wall.
  const realFacadeHosts = new Set<string>();
  if (realFacadeAtlas && realFacadeAtlas.entries.size > 0) {
    for (const entry of realFacadeAtlas.entries.values()) {
      if (entry && typeof entry.fid === 'string' && entry.fid.length > 0) {
        realFacadeHosts.add(entry.fid);
      }
    }
  }
  for (let i = 0; i < buildings.length; i++) {
    if (skipIndices.has(i)) continue;
    const b = buildings[i]!;
    if (
      b.landmark_override_id !== null &&
      b.landmark_override_id !== undefined &&
      String(b.landmark_override_id).length > 0
    ) {
      continue;
    }
    if (typeof b.fid === 'string' && realFacadeHosts.has(b.fid)) continue;
    const archetype = b.archetype ?? 'generic';
    const isHighriseSlab = archetype === 'highrise_residential';
    const isOldTownSlab = archetype === 'old_town_house';
    if (!isHighriseSlab && !isOldTownSlab) continue;
    const ring = sanitizeBuildingRing(b.footprint as PlanarPoint[] | undefined);
    if (!ring) continue;
    if (intersectsHeroLandmarkKeepout(ring.pts)) continue;
    const area = Math.abs(polygonSignedArea(ring.pts));
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const p of ring.pts) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minZ) minZ = p[1];
      if (p[1] > maxZ) maxZ = p[1];
    }
    const w = maxX - minX;
    const d = maxZ - minZ;
    if (w < 12 || d < 12) continue;
    const rectRatio = area / Math.max(1, w * d);
    if (rectRatio < 0.72) continue;

    let nx = 1;
    let nz = 1;
    if (isHighriseSlab) {
      if (area < 1800) continue;
      nx = clamp(Math.round(w / 40), 1, 4);
      nz = clamp(Math.round(d / 40), 1, 3);
      if (nx * nz < 2) {
        if (w >= d) nx = clamp(Math.max(nx, 2), 1, 4);
        else nz = clamp(Math.max(nz, 2), 1, 3);
      }
    } else {
      if (area < 1000 || Math.max(w, d) < 44) continue;
      nx = clamp(Math.round(w / 30), 1, 4);
      nz = clamp(Math.round(d / 26), 1, 2);
      if (nx * nz < 2) {
        if (w >= d) nx = clamp(Math.max(nx, 2), 1, 4);
        else nz = 2;
      }
    }
    const cellW = w / nx;
    const cellD = d / nz;
    const seed = (Number.isFinite(b.seed_u32) ? b.seed_u32 : hashString32(b.fid ?? 'slab')) >>> 0;
    const floorsPattern = isHighriseSlab
      ? [4, 6, 7, 5, 6, 4, 7, 5, 6, 5, 4, 6]
      : [3, 5, 6, 4, 5, 3, 4, 6, 5, 4, 6, 3];
    const offset = (seed >>> 3) % floorsPattern.length;
    const out: BuildingRecord[] = [];
    let idx = 0;
    for (let ix = 0; ix < nx; ix++) {
      for (let iz = 0; iz < nz; iz++) {
        const x0 = minX + ix * cellW;
        const x1 = ix === nx - 1 ? maxX : x0 + cellW;
        const z0 = minZ + iz * cellD;
        const z1 = iz === nz - 1 ? maxZ : z0 + cellD;
        const wingSeed = hashU32(seed, ix * 73 + iz * 29 + 5);
        const wingFloors = floorsPattern[(idx + offset) % floorsPattern.length]!;
        const wingHeight = wingFloors * 3.0;
        const roofColor = SLAB_WING_ROOF_PALETTE[(idx + ix + offset) % SLAB_WING_ROOF_PALETTE.length]!;
        out.push({
          fid: `${b.fid ?? 'slab'}#w${ix}_${iz}`,
          seed_u32: wingSeed,
          archetype: 'old_town_house',
          roof_type: 'flat',
          footprint: [
            [x0, z0],
            [x1, z0],
            [x1, z1],
            [x0, z1],
          ],
          centroid: [(x0 + x1) * 0.5, (z0 + z1) * 0.5],
          area_m2: (x1 - x0) * (z1 - z0),
          height_m: wingHeight,
          floors: wingFloors,
          floor_height_m: 3,
          facade_material: 'painted_plaster',
          facade_color: null,
          roof_color: roofColor,
          street_front_edges: [],
          shop_units: [],
          detail_flags: ['ac_unit', 'security_grille', 'solar_water_heater', 'water_tank', 'rooftop_addon'],
          landmark_override_id: null,
          owner_cell_id: b.owner_cell_id,
        });
        idx++;
      }
    }
    if (out.length > 1) wings.set(i, out);
  }
  return wings;
}

/* ---- Hero corridor proximity (trim LOD) --------------------------------- */
/** Hard-coded hero landmark / camera-region discs (cx, cz, radius m). */
const HERO_ANCHORS: readonly [number, number, number][] = [
  [68, 0, 150], // 孝贤广场 + Shot 03/22 foreground
  [14.61, 197.47, 85], // 西支河主桥
  [480.18, 741.07, 110], // 人民商场 / 飞跃广场
  [28.62, -876.63, 130], // 县政府 + Shot 11 backdrop
  [30.49, -1155.04, 130], // 市民中心
  [380, 238.47, 90], // 古亭老街巷 (Shot 13)
  [-62, -38, 115], // 湖陵二路 spawn 西侧 backdrop (Shots 01/02)
  [110, -230, 175], // 孝贤广场北侧 stepped backdrop wings (Shot 03)
  [172, -892, 115], // 县政府东侧 backdrop wings (Shot 11)
  [215, 692, 140], // 鱼新一路 left mid-block wings (Shot 08)
  [513, 652, 95], // 鱼新一路 east slab (Shot 17 white slab)
  [1015, 770, 135], // 鱼新一路 far skyline highrises (Shot 17 white gable slabs)
];

function pointSegmentDistance2(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  let t = len2 > 1e-8 ? ((px - ax) * dx + (pz - az) * dz) / len2 : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = ax + dx * t;
  const cz = az + dz * t;
  return Math.hypot(px - cx, pz - cz);
}

/**
 * True when a building sits on / near a hero corridor (within ~55 m of a hero
 * road centerline or inside a hero landmark disc). Buildings > 4 blocks off
 * hero corridors drop micro-trims (loggias, pilasters, shelf goods, second
 * towers) to keep the triangle budget lean without any visible hero loss.
 */
function isHeroCorridorBuilding(
  cx: number,
  cz: number,
  corridors: readonly (readonly PlanarPoint[])[] | undefined,
): boolean {
  for (const [ax, az, r] of HERO_ANCHORS) {
    if (Math.hypot(cx - ax, cz - az) <= r) return true;
  }
  if (!corridors) return false;
  for (const line of corridors) {
    for (let i = 0; i + 1 < line.length; i++) {
      const a = line[i]!;
      const b = line[i + 1]!;
      if (pointSegmentDistance2(cx, cz, a[0], a[1], b[0], b[1]) <= 55) return true;
    }
  }
  return false;
}

/* ---- Distance-tiered architectural LOD ---------------------------------- */
/** Audit camera / landmark focal points for the hero distance metric. */
const LOD_FOCI: readonly (readonly [number, number])[] = [
  [-24, -95], // spawn (Shots 01/02/21)
  [53, 15], // 孝贤广场 (Shot 03 / Shot 22)
  [110, -230], // 孝贤广场北侧 stepped backdrop wings (Shot 03)
  [13, 197], // 西支河主桥 (Shots 06/07/20)
  [27, 475], // 湖陵二路南段 (Shot 04)
  [40, 630], // 鱼新一路 × 湖陵二路 (Shot 08)
  [120, 648], // 鱼新一路商业街 (Shot 09)
  [364, 628], // 鱼新一路实景商铺 (Shot 17)
  [450, 615], // 中石化 / 小学门楼 (Shot 18)
  [491, 751], // 飞跃时代广场 (Shot 10)
  [28, -876], // 县政府 (Shot 11)
  [30, -1155], // 市民中心 (Shot 12)
  [380, 238], // 古亭老街 (Shot 13)
  [-100, -1190], // 北缘地平线 (Shot 16)
  [0, 100], // 航拍核心 (Shot 14/22)
  [0, 260],
  [0, 420],
  [-20, -160], // Shot 14 camera
  [22.2, 190.5], // Shot 06 camera
  [-5, 220.7], // Shot 22 aerial camera
  [-18.7, -175.4], // Shot 19 camera
  [42, 190], // Shot 20 camera
  [23.4, 33.8], // Shot 03 camera
  [-40, 221], // Shot 07 camera
  [7.3, 136], // Shot 05 camera
  [90, 110], // Shot 15 camera
  [530, 791], // Shot 10 camera
  [28.6, -815], // Shot 11 camera
  [30.5, -1089.5], // Shot 12 camera
  [-96, -1190], // Shot 16 camera
];

/** Hero avenue polylines: 湖陵二路 / 鱼新一路 / 观鱼大道 / 古亭老街. */
const LOD_AVENUES: readonly (readonly (readonly [number, number])[])[] = [
  [[-104, -1234], [-16, -58], [73, 1096]], // 湖陵二路
  [[-140, 700], [120, 655], [306, 633], [560, 640]], // 鱼新一路 (audit stretch)
  [[476, -740], [700, -755], [990, -774], [1201, -743]], // 观鱼大道
  [[340, 200], [440, 280]], // 古亭老街 hero strip
  [[14, 319], [284, 325]], // 古亭老街 centerline
];

/** Audit cameras with blank side-gable exposure: Shot 04, Shot 08, Shot 13. */
function nearGableDressTarget(cx: number, cz: number): boolean {
  return (
    Math.hypot(cx - 27.2, cz - 475) <= 85 ||
    Math.hypot(cx - 40, cz - 630) <= 85 ||
    Math.hypot(cx - 380, cz - 238) <= 120
  );
}

/** Minimum distance (m) from a footprint centroid to the hero avenue / camera network. */
function distanceToHeroNetwork(cx: number, cz: number): number {
  let d2 = Infinity;
  for (let i = 0; i < LOD_FOCI.length; i++) {
    const p = LOD_FOCI[i]!;
    const dx = cx - p[0];
    const dz = cz - p[1];
    const dd = dx * dx + dz * dz;
    if (dd < d2) d2 = dd;
  }
  let best = Math.sqrt(d2);
  if (best <= 240) return best;
  for (let a = 0; a < LOD_AVENUES.length; a++) {
    const line = LOD_AVENUES[a]!;
    for (let i = 0; i + 1 < line.length; i++) {
      const p0 = line[i]!;
      const p1 = line[i + 1]!;
      const dd = pointSegmentDistance2(cx, cz, p0[0], p0[1], p1[0], p1[1]);
      if (dd < best) best = dd;
    }
  }
  return best;
}

/* ---- 鲁西南 residential facade palettes --------------------------------- */
/** Warm ivory / sandstone course-town residential wall palette. */
const YUTAI_IVORY_SANDSTONE_PALETTE = [
  '#EFE6D3', '#EADFC9', '#E5D8C0', '#E2D3B8', '#DCCAA9',
  '#D8C6A4', '#E8D5B5', '#D5C3A2', '#F0E7D6', '#E3D4B7',
];
/** Sparing warm terracotta accents (≈14 % of old-town / shophouse walls). */
const YUTAI_TERRACOTTA_ACCENT_PALETTE = ['#E0B08F', '#DBA684', '#D8AC92', '#D49C7E', '#E2BA9E'];

/* ---- Warm storefront interior glow atlas (`shopfront` emissiveMap) ------- */
/** 2×4 grid of 256×128 cells (2:1 landscape, shaped like a shop window). */
const SHOP_GLOW_ATLAS_SIZE = 512;
const SHOP_GLOW_COLS = 2;
const SHOP_GLOW_ROWS = 4;
const SHOP_GLOW_CELL_COUNT = SHOP_GLOW_COLS * SHOP_GLOW_ROWS; // 8
const SHOP_GLOW_CELL_W = SHOP_GLOW_ATLAS_SIZE / SHOP_GLOW_COLS; // 256
const SHOP_GLOW_CELL_H = SHOP_GLOW_ATLAS_SIZE / SHOP_GLOW_ROWS; // 128
const SHOP_GLOW_BLEED = 4;
/** Cells 0..5 = lit shop interiors, 6 = dim (half-closed), 7 = black (unlit). */
const SHOP_GLOW_OPEN_CELLS = 6;
const SHOP_GLOW_DIM_CELL = 6;
const SHOP_GLOW_DARK_CELL = 7;

/* ---- Dusk window illumination bias -------------------------------------- */
/** Chance a residential upper-floor window picks a warm lit bay (dusk). */
const WINDOW_LIT_BAY_CHANCE_RESIDENTIAL = 0.78;
/** Chance a commercial / mixed-use window picks a warm lit bay (dusk). */
const WINDOW_LIT_BAY_CHANCE_COMMERCIAL = 0.68;
/** Chance an industrial / civic window picks a warm lit bay (dusk). */
const WINDOW_LIT_BAY_CHANCE_SPARSE = 0.44;

/* -------------------------------------------------------------------------- */
/* Public result contract                                                      */
/* -------------------------------------------------------------------------- */

export interface BuildingBuildOptions {
  pbrLib?: PbrLibrary | null;
  signAtlas?: SignAtlas | null;
  fogUniforms?: FogUniforms | null;
  /**
   * When true, batches are split into a 3×3 band grid derived from
   * `owner_cell_id` so the camera frustum can cull off-screen / behind-viewer
   * chunks independently. Default false keeps the whole city in one batch.
   */
  groupByCell?: boolean;
  /** Legacy option (ignored): spatial grouping is fixed at 3×3 bands. */
  cellCluster?: number;
  /**
   * Hero corridor centerlines (湖陵二路 / 鱼新一路 / 古亭老街 …). Buildings near
   * these corridors keep full facade articulation; buildings > 4 blocks off
   * hero corridors get simplified trims to keep the triangle budget lean.
   */
  heroCorridors?: PlanarPoint[][];
  /** Real Baidu street-view facade atlas bundle (caller-owned; never disposed). */
  realFacadeAtlas?: RealFacadeAtlas | null;
  /** Renderer used for texture anisotropy on the procedural facade textures. */
  renderer?: THREE.WebGLRenderer | null;
}

export interface BuildingBuildStats {
  drawCalls: number;
  triangles: number;
  buildings: number;
  skippedLandmarks: number;
  signs: number;
  shops: number;
  windows: number;
  balconies: number;
  acUnits: number;
  securityCages: number;
  cells: number;
  /** Number of wall edges textured with a real street-view facade photo. */
  realFacadeEdgesCount: number;
  /** Number of protruding double-sided vertical shop signs (竖牌灯箱). */
  verticalSigns: number;
  buckets: Record<string, { meshes: number; triangles: number }>;
  /**
   * CPU timing breakdown of the build (milliseconds, `performance.now()`):
   * footprint pruning, oversized-slab expansion, per-building geometry
   * accumulation, bucket mesh merge/emit, and the wall-clock total.
   */
  timings: {
    pruneMs: number;
    expandMs: number;
    geometryMs: number;
    mergeMs: number;
    totalMs: number;
    /** Per-section geometry-loop profile (ms). */
    sectionsMs?: Record<string, number>;
  };
}

export interface BuildingBuildResult {
  group: THREE.Group;
  /** Footprint outlines of every non-landmark building. */
  colliderSegments: WorldColliderSegment[];
  stats: BuildingBuildStats;
  /**
   * Drive dusk/night emissive glow on procedural facades: windows, horizontal
   * signs, vertical lightboxes and warm shopfront interiors.
   */
  setDuskGlow: (intensity: number) => void;
  /**
   * Release building geometries, materials and the procedural facade texture
   * sets. The caller-owned `realFacadeAtlas` is left untouched.
   */
  dispose: () => void;
}

/* -------------------------------------------------------------------------- */
/* Buckets & materials                                                         */
/* -------------------------------------------------------------------------- */

type BucketKey =
  | 'wallPlaster'
  | 'wallOldTiles'
  | 'wallOldPlaster'
  | 'corrugated'
  | 'roofFlat'
  | 'roofTiles'
  | 'windows'
  | 'shopfront'
  | 'trim'
  | 'signs'
  | 'verticalSigns';

const BUCKET_KEYS: readonly BucketKey[] = [
  'wallPlaster',
  'wallOldTiles',
  'wallOldPlaster',
  'corrugated',
  'roofFlat',
  'roofTiles',
  'windows',
  'shopfront',
  'trim',
  'signs',
  'verticalSigns',
];

/**
 * Buckets split per 3×3 cell band (frustum-cullable heavy trim geometry).
 * Every other bucket accumulates straight into one shared global accumulator
 * as buildings are generated, so no cross-cell buffer merge is needed.
 */
const CHUNKED_BUCKET_KEYS: ReadonlySet<BucketKey> = new Set<BucketKey>(['trim']);

/* -------------------------------------------------------------------------- */
/* Fast typed-array geometry accumulator                                      */
/* -------------------------------------------------------------------------- */

const FAST_WHITE: RGB = [1, 1, 1];

function fastIsColor4(value: ColorSpec): value is [RGB, RGB, RGB, RGB] {
  return Array.isArray(value[0]);
}

/**
 * Growable typed-array geometry accumulator (Float32Array positions / normals
 * / uvs / colours + Uint32Array indices). Drop-in replacement for
 * `FastAccumulator` inside the building builder: no JS `number[]` `.push()`
 * heap churn, exponential doubling with pre-sized buffers, and zero-copy
 * `subarray` views straight into the final BufferGeometry attributes.
 * Winding / normal / colour / UV semantics match `FastAccumulator` exactly.
 */
class FastAccumulator {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
  vertexCount = 0;
  indexCount = 0;
  readonly vertexColorsEnabled: boolean;
  private vCap: number;
  private iCap: number;

  constructor(useColors = true, vCap = 2048, iCap = 3072) {
    this.vertexColorsEnabled = useColors;
    this.vCap = vCap;
    this.iCap = iCap;
    this.positions = new Float32Array(vCap * 3);
    this.normals = new Float32Array(vCap * 3);
    this.uvs = new Float32Array(vCap * 2);
    this.colors = new Float32Array(useColors ? vCap * 3 : 0);
    this.indices = new Uint32Array(iCap);
  }

  get isEmpty(): boolean {
    return this.indexCount === 0;
  }

  get triangleCount(): number {
    return this.indexCount / 3;
  }

  ensureVertices(extra: number): void {
    const need = this.vertexCount + extra;
    if (need <= this.vCap) return;
    let cap = this.vCap;
    while (cap < need) cap *= 2;
    const vc = this.vertexCount;
    const grow3 = (src: Float32Array): Float32Array => {
      const next = new Float32Array(cap * 3);
      next.set(src.subarray(0, vc * 3));
      return next;
    };
    const grow2 = (src: Float32Array): Float32Array => {
      const next = new Float32Array(cap * 2);
      next.set(src.subarray(0, vc * 2));
      return next;
    };
    this.positions = grow3(this.positions);
    this.normals = grow3(this.normals);
    this.uvs = grow2(this.uvs);
    if (this.vertexColorsEnabled) this.colors = grow3(this.colors);
    this.vCap = cap;
  }

  ensureIndices(extra: number): void {
    const need = this.indexCount + extra;
    if (need <= this.iCap) return;
    let cap = this.iCap;
    while (cap < need) cap *= 2;
    const next = new Uint32Array(cap);
    next.set(this.indices.subarray(0, this.indexCount));
    this.indices = next;
    this.iCap = cap;
  }

  /** Roll the accumulator back to an earlier vertex / index count (roof sanity fallback). */
  truncate(vCount: number, iCount: number): void {
    if (vCount < this.vertexCount) this.vertexCount = vCount;
    if (iCount < this.indexCount) this.indexCount = iCount;
  }

  /** Append a single vertex (explicit normal / uv / colour) and return its index. */
  addVertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
    color: RGB = FAST_WHITE,
  ): number {
    this.ensureVertices(1);
    const i = this.vertexCount++;
    const p = i * 3;
    this.positions[p] = x;
    this.positions[p + 1] = y;
    this.positions[p + 2] = z;
    this.normals[p] = nx;
    this.normals[p + 1] = ny;
    this.normals[p + 2] = nz;
    const q = i * 2;
    this.uvs[q] = u;
    this.uvs[q + 1] = v;
    if (this.vertexColorsEnabled) {
      this.colors[p] = color[0];
      this.colors[p + 1] = color[1];
      this.colors[p + 2] = color[2];
    }
    return i;
  }

  addIndexedTriangle(a: number, b: number, c: number): void {
    this.ensureIndices(3);
    const i = this.indexCount;
    this.indices[i] = a;
    this.indices[i + 1] = b;
    this.indices[i + 2] = c;
    this.indexCount = i + 3;
  }

  /**
   * Raw quad fast path: explicit oriented corners + shared normal + per-corner
   * UVs + single colour. Used by the allocation-free wall / frame-box emitters.
   */
  emitRawQuad(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    dx: number, dy: number, dz: number,
    nx: number, ny: number, nz: number,
    u0: number, v0: number,
    u1: number, v1: number,
    u2: number, v2: number,
    u3: number, v3: number,
    r: number, g: number, b: number,
  ): void {
    this.ensureVertices(4);
    this.ensureIndices(6);
    const v = this.vertexCount;
    const p = v * 3;
    const pos = this.positions;
    pos[p] = ax; pos[p + 1] = ay; pos[p + 2] = az;
    pos[p + 3] = bx; pos[p + 4] = by; pos[p + 5] = bz;
    pos[p + 6] = cx; pos[p + 7] = cy; pos[p + 8] = cz;
    pos[p + 9] = dx; pos[p + 10] = dy; pos[p + 11] = dz;
    const nor = this.normals;
    nor[p] = nx; nor[p + 1] = ny; nor[p + 2] = nz;
    nor[p + 3] = nx; nor[p + 4] = ny; nor[p + 5] = nz;
    nor[p + 6] = nx; nor[p + 7] = ny; nor[p + 8] = nz;
    nor[p + 9] = nx; nor[p + 10] = ny; nor[p + 11] = nz;
    const q = v * 2;
    const uv = this.uvs;
    uv[q] = u0; uv[q + 1] = v0;
    uv[q + 2] = u1; uv[q + 3] = v1;
    uv[q + 4] = u2; uv[q + 5] = v2;
    uv[q + 6] = u3; uv[q + 7] = v3;
    if (this.vertexColorsEnabled) {
      const col = this.colors;
      col[p] = r; col[p + 1] = g; col[p + 2] = b;
      col[p + 3] = r; col[p + 4] = g; col[p + 5] = b;
      col[p + 6] = r; col[p + 7] = g; col[p + 8] = b;
      col[p + 9] = r; col[p + 10] = g; col[p + 11] = b;
    }
    const k = this.indexCount;
    const idx = this.indices;
    idx[k] = v; idx[k + 1] = v + 1; idx[k + 2] = v + 2;
    idx[k + 3] = v; idx[k + 4] = v + 2; idx[k + 5] = v + 3;
    this.vertexCount = v + 4;
    this.indexCount = k + 6;
  }

  /** Flat (untextured) triangle fast path with explicit normal + colour. */
  emitRawTriangle(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    nx: number, ny: number, nz: number,
    r: number, g: number, b: number,
  ): void {
    this.ensureVertices(3);
    this.ensureIndices(3);
    const v = this.vertexCount;
    const p = v * 3;
    const pos = this.positions;
    pos[p] = ax; pos[p + 1] = ay; pos[p + 2] = az;
    pos[p + 3] = bx; pos[p + 4] = by; pos[p + 5] = bz;
    pos[p + 6] = cx; pos[p + 7] = cy; pos[p + 8] = cz;
    const nor = this.normals;
    nor[p] = nx; nor[p + 1] = ny; nor[p + 2] = nz;
    nor[p + 3] = nx; nor[p + 4] = ny; nor[p + 5] = nz;
    nor[p + 6] = nx; nor[p + 7] = ny; nor[p + 8] = nz;
    if (this.vertexColorsEnabled) {
      const col = this.colors;
      col[p] = r; col[p + 1] = g; col[p + 2] = b;
      col[p + 3] = r; col[p + 4] = g; col[p + 5] = b;
      col[p + 6] = r; col[p + 7] = g; col[p + 8] = b;
    }
    const k = this.indexCount;
    const idx = this.indices;
    idx[k] = v; idx[k + 1] = v + 1; idx[k + 2] = v + 2;
    this.vertexCount = v + 3;
    this.indexCount = k + 3;
  }

  /** Add a flat triangle. Winding is auto-oriented toward `normalHint` when given. */
  addTriangle(
    a: Vec3,
    b: Vec3,
    c: Vec3,
    color: RGB = FAST_WHITE,
    normalHint?: Vec3,
    uvs?: [PlanarPoint, PlanarPoint, PlanarPoint],
  ): void {
    let p1 = b;
    let p2 = c;
    let u0x = 0;
    let u0y = 0;
    let u1x = 1;
    let u1y = 0;
    let u2x = 0;
    let u2y = 1;
    if (uvs) {
      const uv0 = uvs[0];
      const uv1 = uvs[1];
      const uv2 = uvs[2];
      u0x = uv0[0];
      u0y = uv0[1];
      u1x = uv1[0];
      u1y = uv1[1];
      u2x = uv2[0];
      u2y = uv2[1];
    }
    const ax = a[0];
    const ay = a[1];
    const az = a[2];
    const ux = b[0] - ax;
    const uy = b[1] - ay;
    const uz = b[2] - az;
    const vx = c[0] - ax;
    const vy = c[1] - ay;
    const vz = c[2] - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (len < 1e-9) {
      nx = 0;
      ny = 1;
      nz = 0;
    } else {
      nx /= len;
      ny /= len;
      nz /= len;
    }
    if (normalHint && nx * normalHint[0] + ny * normalHint[1] + nz * normalHint[2] < 0) {
      p1 = c;
      p2 = b;
      const tu = u1x;
      const tv = u1y;
      u1x = u2x;
      u1y = u2y;
      u2x = tu;
      u2y = tv;
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    this.ensureVertices(3);
    this.ensureIndices(3);
    const v = this.vertexCount;
    this.addVertexAt(v, ax, ay, az, nx, ny, nz, u0x, u0y, color);
    this.addVertexAt(v + 1, p1[0], p1[1], p1[2], nx, ny, nz, u1x, u1y, color);
    this.addVertexAt(v + 2, p2[0], p2[1], p2[2], nx, ny, nz, u2x, u2y, color);
    const k = this.indexCount;
    this.indices[k] = v;
    this.indices[k + 1] = v + 1;
    this.indices[k + 2] = v + 2;
    this.vertexCount = v + 3;
    this.indexCount = k + 3;
  }

  private addVertexAt(
    i: number,
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
    color: RGB,
  ): void {
    const p = i * 3;
    this.positions[p] = x;
    this.positions[p + 1] = y;
    this.positions[p + 2] = z;
    this.normals[p] = nx;
    this.normals[p + 1] = ny;
    this.normals[p + 2] = nz;
    const q = i * 2;
    this.uvs[q] = u;
    this.uvs[q + 1] = v;
    if (this.vertexColorsEnabled) {
      this.colors[p] = color[0];
      this.colors[p + 1] = color[1];
      this.colors[p + 2] = color[2];
    }
  }

  /**
   * Add a flat quad (a, b, c, d in order around the perimeter). Per-corner
   * colours / UVs are preserved if winding is flipped to satisfy `normalHint`.
   */
  addQuad(
    a: Vec3,
    b: Vec3,
    c: Vec3,
    d: Vec3,
    color: ColorSpec = FAST_WHITE,
    uv?: QuadUVs,
    normalHint?: Vec3,
  ): void {
    const color4 = fastIsColor4(color) ? color : null;
    const flat = color4 ? FAST_WHITE : (color as RGB);
    const col0 = color4 ? color4[0] : flat;
    const col1 = color4 ? color4[1] : flat;
    const col2 = color4 ? color4[2] : flat;
    const col3 = color4 ? color4[3] : flat;
    let u0x = 0;
    let u0y = 0;
    let u1x = 1;
    let u1y = 0;
    let u2x = 1;
    let u2y = 1;
    let u3x = 0;
    let u3y = 1;
    if (uv) {
      u0x = uv[0][0];
      u0y = uv[0][1];
      u1x = uv[1][0];
      u1y = uv[1][1];
      u2x = uv[2][0];
      u2y = uv[2][1];
      u3x = uv[3][0];
      u3y = uv[3][1];
    }
    const ax = a[0];
    const ay = a[1];
    const az = a[2];
    const bx = b[0];
    const by = b[1];
    const bz = b[2];
    const cx = c[0];
    const cy = c[1];
    const cz = c[2];
    const dx = d[0];
    const dy = d[1];
    const dz = d[2];
    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (len < 1e-9) {
      nx = 0;
      ny = 1;
      nz = 0;
    } else {
      nx /= len;
      ny /= len;
      nz /= len;
    }
    const flip = normalHint !== undefined && nx * normalHint[0] + ny * normalHint[1] + nz * normalHint[2] < 0;
    if (flip) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    const p1 = flip ? d : b;
    const p3 = flip ? b : d;
    const c1 = flip ? col3 : col1;
    const c3 = flip ? col1 : col3;
    const v1x = flip ? u3x : u1x;
    const v1y = flip ? u3y : u1y;
    const v3x = flip ? u1x : u3x;
    const v3y = flip ? u1y : u3y;
    this.ensureVertices(4);
    this.ensureIndices(6);
    const v = this.vertexCount;
    this.addVertexAt(v, ax, ay, az, nx, ny, nz, u0x, u0y, col0);
    this.addVertexAt(v + 1, p1[0], p1[1], p1[2], nx, ny, nz, v1x, v1y, c1);
    this.addVertexAt(v + 2, cx, cy, cz, nx, ny, nz, u2x, u2y, col2);
    this.addVertexAt(v + 3, p3[0], p3[1], p3[2], nx, ny, nz, v3x, v3y, c3);
    const k = this.indexCount;
    const idx = this.indices;
    idx[k] = v;
    idx[k + 1] = v + 1;
    idx[k + 2] = v + 2;
    idx[k + 3] = v;
    idx[k + 4] = v + 2;
    idx[k + 5] = v + 3;
    this.vertexCount = v + 4;
    this.indexCount = k + 6;
  }

  /** Add a horizontal (XZ) triangle guaranteed to face +Y. */
  addHorizontalTriangle(
    a: PlanarPoint,
    b: PlanarPoint,
    c: PlanarPoint,
    y: number,
    color: RGB = FAST_WHITE,
    uvScale = 1,
  ): void {
    this.pushHorizontalTriangle(a, b, c, y, color, color, color, uvScale);
  }

  /** Horizontal triangle with per-corner colours (used by `appendHorizontalPolygonFast`). */
  addHorizontalTriangleRGB(
    a: PlanarPoint,
    b: PlanarPoint,
    c: PlanarPoint,
    y: number,
    colorA: RGB,
    colorB: RGB,
    colorC: RGB,
    uvScale = 1,
  ): void {
    this.pushHorizontalTriangle(a, b, c, y, colorA, colorB, colorC, uvScale);
  }

  private pushHorizontalTriangle(
    a: PlanarPoint,
    b: PlanarPoint,
    c: PlanarPoint,
    y: number,
    colorA: RGB,
    colorB: RGB,
    colorC: RGB,
    uvScale: number,
  ): void {
    const crossY = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(crossY) < 1e-6) return;
    const pb = crossY > 0 ? c : b;
    const pc = crossY > 0 ? b : c;
    const cb = crossY > 0 ? colorC : colorB;
    const cc = crossY > 0 ? colorB : colorC;
    const ax = a[0];
    const az = a[1];
    const bx = pb[0];
    const bz = pb[1];
    const cx = pc[0];
    const cz = pc[1];
    this.ensureVertices(3);
    this.ensureIndices(3);
    const v = this.vertexCount;
    const p = v * 3;
    const pos = this.positions;
    const nor = this.normals;
    const uv = this.uvs;
    pos[p] = ax; pos[p + 1] = y; pos[p + 2] = az;
    pos[p + 3] = bx; pos[p + 4] = y; pos[p + 5] = bz;
    pos[p + 6] = cx; pos[p + 7] = y; pos[p + 8] = cz;
    nor[p] = 0; nor[p + 1] = 1; nor[p + 2] = 0;
    nor[p + 3] = 0; nor[p + 4] = 1; nor[p + 5] = 0;
    nor[p + 6] = 0; nor[p + 7] = 1; nor[p + 8] = 0;
    const q = v * 2;
    uv[q] = ax * uvScale; uv[q + 1] = az * uvScale;
    uv[q + 2] = bx * uvScale; uv[q + 3] = bz * uvScale;
    uv[q + 4] = cx * uvScale; uv[q + 5] = cz * uvScale;
    if (this.vertexColorsEnabled) {
      const col = this.colors;
      col[p] = colorA[0]; col[p + 1] = colorA[1]; col[p + 2] = colorA[2];
      col[p + 3] = cb[0]; col[p + 4] = cb[1]; col[p + 5] = cb[2];
      col[p + 6] = cc[0]; col[p + 7] = cc[1]; col[p + 8] = cc[2];
    }
    const k = this.indexCount;
    this.indices[k] = v;
    this.indices[k + 1] = v + 1;
    this.indices[k + 2] = v + 2;
    this.vertexCount = v + 3;
    this.indexCount = k + 3;
  }

  /** Vertical cylinder side walls (+ optional top cap). */
  addCylinder(
    cx: number,
    cz: number,
    yBottom: number,
    yTop: number,
    radius: number,
    segments: number,
    color: RGB = FAST_WHITE,
    capTop = true,
  ): void {
    const segs = Math.max(3, Math.floor(segments));
    const height = yTop - yBottom;
    if (height <= 1e-4) return;
    const step = (Math.PI * 2) / segs;
    const circumference = radius * Math.PI * 2;
    for (let i = 0; i < segs; i++) {
      const a0 = i * step;
      const a1 = a0 + step;
      const x0 = cx + Math.cos(a0) * radius;
      const z0 = cz + Math.sin(a0) * radius;
      const x1 = cx + Math.cos(a1) * radius;
      const z1 = cz + Math.sin(a1) * radius;
      const u0 = (i / segs) * circumference;
      const u1 = ((i + 1) / segs) * circumference;
      let hx = (x0 + x1) * 0.5 - cx;
      let hz = (z0 + z1) * 0.5 - cz;
      const hl = Math.hypot(hx, hz) || 1;
      hx /= hl;
      hz /= hl;
      this.emitRawQuad(
        x0, yBottom, z0,
        x1, yBottom, z1,
        x1, yTop, z1,
        x0, yTop, z0,
        hx, 0, hz,
        u0, yBottom, u1, yBottom, u1, yTop, u0, yTop,
        color[0], color[1], color[2],
      );
      if (capTop) {
        this.addTriangle(
          [cx, yTop, cz],
          [x0, yTop, z0],
          [x1, yTop, z1],
          color,
          [0, 1, 0],
          [
            [0, 0],
            [u0, 0],
            [u1, 0],
          ],
        );
      }
    }
  }

  /** Zero-copy BufferGeometry: attribute views are subarrays onto the backing buffers. */
  toGeometry(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    const vc = this.vertexCount;
    const ic = this.indexCount;
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions.subarray(0, vc * 3), 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(this.normals.subarray(0, vc * 3), 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(this.uvs.subarray(0, vc * 2), 2));
    if (this.vertexColorsEnabled) {
      geometry.setAttribute('color', new THREE.BufferAttribute(this.colors.subarray(0, vc * 3), 3));
    }
    geometry.setIndex(new THREE.BufferAttribute(this.indices.subarray(0, ic), 1));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return geometry;
  }
}

/** Local horizontal-polygon fill (typed-accumulator twin of geoUtils.addHorizontalPolygon). */
function appendHorizontalPolygonFast(
  acc: FastAccumulator,
  outer: readonly PlanarPoint[],
  holes: readonly (readonly PlanarPoint[])[],
  y: number,
  color: RGB | ((x: number, z: number) => RGB),
  uvScale = 1,
): number {
  const tri = triangulatePolygon(outer, holes);
  if (!tri) return 0;
  let added = 0;
  const verts = tri.vertices;
  for (let i = 0; i < tri.triangles.length; i += 3) {
    const ia = tri.triangles[i]!;
    const ib = tri.triangles[i + 1]!;
    const ic = tri.triangles[i + 2]!;
    const a = verts[ia];
    const b = verts[ib];
    const c = verts[ic];
    if (!a || !b || !c) continue;
    const crossY = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(crossY) < 1e-5) continue;
    let pb = b;
    let pc = c;
    if (crossY > 0) {
      pb = c;
      pc = b;
    }
    if (typeof color === 'function') {
      acc.addHorizontalTriangleRGB(a, pb, pc, y, color(a[0], a[1]), color(pb[0], pb[1]), color(pc[0], pc[1]), uvScale);
    } else {
      acc.addHorizontalTriangle(a, pb, pc, y, color, uvScale);
    }
    added++;
  }
  return added;
}

/** Textured frame-box helper (UV-mapped twin of geoUtils.addFrameBox for typed accumulators). */
function appendFrameBoxUV(
  acc: FastAccumulator,
  frame: EdgeFrame,
  s0: number,
  s1: number,
  out0: number,
  out1: number,
  y0: number,
  y1: number,
  color: RGB,
  options: {
    topColor?: RGB;
    bottomColor?: RGB;
    innerColor?: RGB;
    skipInner?: boolean;
    skipBottom?: boolean;
    skipTop?: boolean;
    skipOuter?: boolean;
    uvScale?: number;
  } = {},
): void {
  if (s1 - s0 < 1e-5 || y1 - y0 < 1e-5) return;
  const { ox, oz, dx, dz, nx, nz } = frame;
  const uv = options.uvScale ?? 1;
  const topColor = options.topColor ?? color;
  const bottomColor = options.bottomColor ?? rgbScale(color, 0.82);
  const innerColor = options.innerColor ?? color;
  const hasDepth = Math.abs(out1 - out0) > 1e-5;
  const qa: Vec3 = [0, 0, 0];
  const qb: Vec3 = [0, 0, 0];
  const qc: Vec3 = [0, 0, 0];
  const qd: Vec3 = [0, 0, 0];
  const quv: QuadUVs = [
    [0, 0],
    [0, 0],
    [0, 0],
    [0, 0],
  ];
  const hint: Vec3 = [0, 0, 0];
  const setPoint = (target: Vec3, s: number, out: number, y: number): void => {
    target[0] = ox + dx * s + nx * out;
    target[1] = y;
    target[2] = oz + dz * s + nz * out;
  };
  const setUV = (s0v: number, s1v: number, v0: number, v1: number): void => {
    quv[0][0] = s0v * uv;
    quv[0][1] = v0 * uv;
    quv[1][0] = s1v * uv;
    quv[1][1] = v0 * uv;
    quv[2][0] = s1v * uv;
    quv[2][1] = v1 * uv;
    quv[3][0] = s0v * uv;
    quv[3][1] = v1 * uv;
  };
  if (!options.skipOuter) {
    setPoint(qa, s0, out1, y0);
    setPoint(qb, s1, out1, y0);
    setPoint(qc, s1, out1, y1);
    setPoint(qd, s0, out1, y1);
    setUV(s0, s1, y0, y1);
    hint[0] = nx; hint[1] = 0; hint[2] = nz;
    acc.addQuad(qa, qb, qc, qd, color, quv, hint);
  }
  if (!options.skipInner && hasDepth) {
    setPoint(qa, s0, out0, y0);
    setPoint(qb, s1, out0, y0);
    setPoint(qc, s1, out0, y1);
    setPoint(qd, s0, out0, y1);
    setUV(s0, s1, y0, y1);
    hint[0] = -nx; hint[1] = 0; hint[2] = -nz;
    acc.addQuad(qa, qb, qc, qd, innerColor, quv, hint);
  }
  if (hasDepth) {
    setPoint(qa, s0, out0, y0);
    setPoint(qb, s0, out1, y0);
    setPoint(qc, s0, out1, y1);
    setPoint(qd, s0, out0, y1);
    setUV(out0, out1, y0, y1);
    hint[0] = -dx; hint[1] = 0; hint[2] = -dz;
    acc.addQuad(qa, qb, qc, qd, color, quv, hint);
    setPoint(qa, s1, out0, y0);
    setPoint(qb, s1, out1, y0);
    setPoint(qc, s1, out1, y1);
    setPoint(qd, s1, out0, y1);
    setUV(out0, out1, y0, y1);
    hint[0] = dx; hint[1] = 0; hint[2] = dz;
    acc.addQuad(qa, qb, qc, qd, color, quv, hint);
  }
  if (!options.skipTop) {
    setPoint(qa, s0, out0, y1);
    setPoint(qb, s1, out0, y1);
    setPoint(qc, s1, out1, y1);
    setPoint(qd, s0, out1, y1);
    setUV(s0, s1, out0, out1);
    hint[0] = 0; hint[1] = 1; hint[2] = 0;
    acc.addQuad(qa, qb, qc, qd, topColor, quv, hint);
  }
  if (!options.skipBottom && hasDepth) {
    setPoint(qa, s0, out0, y0);
    setPoint(qb, s1, out0, y0);
    setPoint(qc, s1, out1, y0);
    setPoint(qd, s0, out1, y0);
    setUV(s0, s1, out0, out1);
    hint[0] = 0; hint[1] = -1; hint[2] = 0;
    acc.addQuad(qa, qb, qc, qd, bottomColor, quv, hint);
  }
}

interface BucketSet {
  accs: Map<BucketKey, FastAccumulator>;
}

function createBucketSet(): BucketSet {
  return { accs: new Map<BucketKey, FastAccumulator>() };
}

function bucketAcc(set: BucketSet, key: BucketKey): FastAccumulator {
  let acc = set.accs.get(key);
  if (!acc) {
    acc = new FastAccumulator(key !== 'signs' && key !== 'verticalSigns');
    set.accs.set(key, acc);
  }
  return acc;
}

interface BuildingMaterials {
  materials: Record<BucketKey, THREE.Material | null>;
  /** Builder-owned warm shop-interior emissive atlas (bound to `shopfront`). */
  shopGlowTexture: THREE.CanvasTexture | null;
}

interface FacadeTextureSets {
  windowTex: WindowTextureSet;
  wallTex: WeatheredWallTextureSet;
  vSignAtlas: VerticalSignAtlas;
}

function createWeatheredWallMaterial(
  name: string,
  texSet: WallTextureSet,
  roughness: number,
  fog: FogUniforms | null,
): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    name,
    color: '#ffffff',
    vertexColors: true,
    map: texSet.map,
    bumpMap: texSet.bumpMap,
    bumpScale: 0.04,
    roughness,
    metalness: 0,
  });
  applyFog(material, fog);
  return material;
}

/* -------------------------------------------------------------------------- */
/* Warm storefront interior glow atlas                                         */
/* -------------------------------------------------------------------------- */

interface ShopGlowPalette {
  top: string;
  mid: string;
  bottom: string;
  lamp: string;
  shelf: string;
  goods: string;
}

/** Six warm 鲁西南 evening shop-interior colour temperatures. */
const SHOP_GLOW_PALETTES: readonly ShopGlowPalette[] = [
  // golden / warm white (general store)
  { top: '#ffe7b8', mid: '#ffcd86', bottom: '#c98d4a', lamp: '#fff6dc', shelf: '#7a4b22', goods: '#ffb45e' },
  // amber-orange (small restaurant / 小吃)
  { top: '#ffc97e', mid: '#f4a95c', bottom: '#a86a34', lamp: '#fff0c2', shelf: '#5c3418', goods: '#ffd489' },
  // warm white (clothing / daily goods)
  { top: '#fff0d2', mid: '#ffd898', bottom: '#d19c5c', lamp: '#fffaf0', shelf: '#7f5a34', goods: '#ffe2a8' },
  // rosy amber (tea / snack shop)
  { top: '#ffd29c', mid: '#f7b173', bottom: '#b97345', lamp: '#fff1da', shelf: '#6e3f28', goods: '#ffd9ae' },
  // fluorescent green-white (pharmacy / supermarket)
  { top: '#ecf8e6', mid: '#cfe9c8', bottom: '#8fae8d', lamp: '#f8fff4', shelf: '#3f5c43', goods: '#dff3d6' },
  // cool white (convenience store / electronics)
  { top: '#e8f2ff', mid: '#cfe1f5', bottom: '#8ca2b8', lamp: '#f6fbff', shelf: '#3c4c5e', goods: '#dcebff' },
];

/* ---- Storefront interior detail palette (trim, untextured vertex colour) -- */
const SHOP_FRAME_ALU = hexToRgb('#C9CED2', '#C9CED2');
const SHOP_FRAME_DARK = hexToRgb('#2B2E30', '#2B2E30');
const SHOP_COUNTER_WOOD = hexToRgb('#A9784A', '#A9784A');
const SHOP_SHELF_WOOD = hexToRgb('#6B5236', '#6B5236');
/** Warm ceiling lamp strip inside open shop bays (afternoon-readable glow). */
const SHOP_LAMP_WARM: RGB = [0.98, 0.88, 0.66];
const SHOP_AWNING_STRIPE = hexToRgb('#F2EAD8', '#F2EAD8');
const SHOP_GOODS_PALETTE = [
  '#C8513F', '#EFE2C4', '#4F8E5B', '#3E6FA3', '#E2B93E', '#D9895B', '#F2F0E8', '#7C5CA8',
];
/** Warm lit-interior back tones (linear RGB) used behind open shop bays in daylight. */
const SHOP_INTERIOR_TONES: readonly RGB[] = [
  [0.32, 0.25, 0.16],
  [0.36, 0.28, 0.17],
  [0.28, 0.25, 0.19],
  [0.34, 0.31, 0.24],
  [0.3, 0.23, 0.15],
];

/**
 * Allocation-free axis-aligned wall quad emitters (hot paths: windows, shop
 * interior details). Equivalent to `acc.addQuad(edgePoint(...), ...)` in the
 * CCW outward-normal convention, but writes straight into the accumulator
 * buffers (no corner Vec3 / UV tuple / method-call overhead per quad).
 */
function addWallQuadFlat(
  acc: FastAccumulator,
  f: EdgeFrame,
  sa: number,
  sb: number,
  ya: number,
  yb: number,
  out: number,
  color: RGB,
): void {
  if (sb - sa < 1e-4 || yb - ya < 1e-4) return;
  const nx = f.nx;
  const nz = f.nz;
  const xa = f.ox + nx * out + f.dx * sa;
  const za = f.oz + nz * out + f.dz * sa;
  const xb = f.ox + nx * out + f.dx * sb;
  const zb = f.oz + nz * out + f.dz * sb;
  acc.emitRawQuad(
    xa, ya, za,
    xa, yb, za,
    xb, yb, zb,
    xb, ya, zb,
    nx, 0, nz,
    0, 0, 0, 1, 1, 1, 1, 0,
    color[0], color[1], color[2],
  );
}

type FastBoxOptions = {
  skipInner?: boolean;
  skipTop?: boolean;
  skipBottom?: boolean;
  skipOuter?: boolean;
  topColor?: RGB;
  bottomColor?: RGB;
  innerColor?: RGB;
  uvScale?: number;
};

/**
 * Allocation-free trim-bucket box (outer / inner / end / top / bottom faces)
 * — same geometry contract as `geoUtils.addFrameBox`, but writes straight
 * into the accumulator buffers. Used for hot trim features (balconies, AC
 * units, shop pilasters, signs, roof add-ons); the trim material is untextured
 * so UVs are zero-filled.
 */
function addFrameBoxFast(
  acc: FastAccumulator,
  frame: EdgeFrame,
  s0: number,
  s1: number,
  out0: number,
  out1: number,
  y0: number,
  y1: number,
  color: RGB,
  options: FastBoxOptions = {},
): void {
  if (s1 - s0 < 1e-5 || y1 - y0 < 1e-5) return;
  const { ox, oz, dx, dz, nx, nz } = frame;
  const hasDepth = Math.abs(out1 - out0) > 1e-5;
  const topColor = options.topColor ?? color;
  const bottomColor = options.bottomColor ?? rgbScale(color, 0.82);
  const innerColor = options.innerColor ?? color;
  const fq = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    ex: number, ey: number, ez: number,
    hx: number, hy: number, hz: number,
    c: RGB,
  ): void => {
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const flip = (uy * vz - uz * vy) * hx + (uz * vx - ux * vz) * hy + (ux * vy - uy * vx) * hz < 0;
    const p1x = flip ? ex : bx, p1y = flip ? ey : by, p1z = flip ? ez : bz;
    const p3x = flip ? bx : ex, p3y = flip ? by : ey, p3z = flip ? bz : ez;
    acc.emitRawQuad(
      ax, ay, az,
      p1x, p1y, p1z,
      cx, cy, cz,
      p3x, p3y, p3z,
      hx, hy, hz,
      0, 0, 0, 0, 0, 0, 0, 0,
      c[0], c[1], c[2],
    );
  };
  const xs0 = ox + dx * s0, zs0 = oz + dz * s0;
  const xs1 = ox + dx * s1, zs1 = oz + dz * s1;
  const lo0 = nx * out0, lz0 = nz * out0;
  const lo1 = nx * out1, lz1 = nz * out1;
  // Outer face (out = out1)
  if (!options.skipOuter) {
    fq(xs0 + lo1, y0, zs0 + lz1, xs1 + lo1, y0, zs1 + lz1, xs1 + lo1, y1, zs1 + lz1, xs0 + lo1, y1, zs0 + lz1, nx, 0, nz, color);
  }
  // Inner face (out = out0)
  if (!options.skipInner && hasDepth) {
    fq(xs0 + lo0, y0, zs0 + lz0, xs1 + lo0, y0, zs1 + lz0, xs1 + lo0, y1, zs1 + lz0, xs0 + lo0, y1, zs0 + lz0, -nx, 0, -nz, innerColor);
  }
  if (hasDepth) {
    // Left end (s = s0)
    fq(xs0 + lo0, y0, zs0 + lz0, xs0 + lo1, y0, zs0 + lz1, xs0 + lo1, y1, zs0 + lz1, xs0 + lo0, y1, zs0 + lz0, -dx, 0, -dz, color);
    // Right end (s = s1)
    fq(xs1 + lo0, y0, zs1 + lz0, xs1 + lo1, y0, zs1 + lz1, xs1 + lo1, y1, zs1 + lz1, xs1 + lo0, y1, zs1 + lz0, dx, 0, dz, color);
  }
  // Top face (y = y1)
  if (!options.skipTop) {
    fq(xs0 + lo0, y1, zs0 + lz0, xs1 + lo0, y1, zs1 + lz0, xs1 + lo1, y1, zs1 + lz1, xs0 + lo1, y1, zs0 + lz1, 0, 1, 0, topColor);
  }
  // Bottom face (y = y0)
  if (!options.skipBottom && hasDepth) {
    fq(xs0 + lo0, y0, zs0 + lz0, xs1 + lo0, y0, zs1 + lz0, xs1 + lo1, y0, zs1 + lz1, xs0 + lo1, y0, zs0 + lz1, 0, -1, 0, bottomColor);
  }
}

/**
 * Allocation-free UV + numeric-RGB wall quad (hot window path: avoids the
 * per-window RGB array allocation of `addWallQuadUVF`).
 */
function addWallQuadUVF3(
  acc: FastAccumulator,
  f: EdgeFrame,
  sa: number,
  sb: number,
  ya: number,
  yb: number,
  out: number,
  r: number,
  g: number,
  b: number,
  uA: number,
  vA: number,
  uB: number,
  vB: number,
  uC: number,
  vC: number,
  uD: number,
  vD: number,
): void {
  const nx = f.nx;
  const nz = f.nz;
  const xa = f.ox + nx * out + f.dx * sa;
  const za = f.oz + nz * out + f.dz * sa;
  const xb = f.ox + nx * out + f.dx * sb;
  const zb = f.oz + nz * out + f.dz * sb;
  acc.emitRawQuad(
    xa, ya, za,
    xa, yb, za,
    xb, yb, zb,
    xb, ya, zb,
    nx, 0, nz,
    uA, vA, uD, vD, uC, vC, uB, vB,
    r, g, b,
  );
}

/** UV-mapped variant: `uvA`=(sa,ya), `uvB`=(sb,ya), `uvC`=(sb,yb), `uvD`=(sa,yb). */
function addWallQuadUVF(
  acc: FastAccumulator,
  f: EdgeFrame,
  sa: number,
  sb: number,
  ya: number,
  yb: number,
  out: number,
  color: RGB,
  uA: number,
  vA: number,
  uB: number,
  vB: number,
  uC: number,
  vC: number,
  uD: number,
  vD: number,
): void {
  const nx = f.nx;
  const nz = f.nz;
  const xa = f.ox + nx * out + f.dx * sa;
  const za = f.oz + nz * out + f.dz * sa;
  const xb = f.ox + nx * out + f.dx * sb;
  const zb = f.oz + nz * out + f.dz * sb;
  // Winding for (sa,ya)-(sb,ya)-(sb,yb)-(sa,yb) with an outward hint flips,
  // so the emitted perimeter order is A -> D -> C -> B with hint normals.
  acc.emitRawQuad(
    xa, ya, za,
    xa, yb, za,
    xb, yb, zb,
    xb, ya, zb,
    nx, 0, nz,
    uA, vA, uD, vD, uC, vC, uB, vB,
    color[0], color[1], color[2],
  );
}

/**
 * Three deterministic storefront interior palettes (per-bay / per-kind):
 *   0 Pharmacy / Convenience  — crisp cool-white ceiling, bright counter,
 *      tiered multicolour goods + price strips & promo stickers.
 *   1 Bakery / Tea / Dining   — warm amber pendant/soffit glow, dark wood /
 *      terracotta counter, warm menu board & light poster on the back wall.
 *   2 Scooter / Apparel / Hardware — deep cool-slate showroom back, warm
 *      track-light spots, metal display racks/plinths and bright glass door.
 */
interface ShopInteriorPalette {
  ceiling: RGB;
  ceilingHi: RGB;
  soffit: RGB;
  counter: RGB;
  counterTop: RGB;
  shelf: RGB;
  goods: readonly string[];
  poster: readonly string[];
  doorGlass: readonly [RGB, RGB, RGB];
  /** Warm bounce-lit upper back wall (ceiling / ambient bounce). */
  backUpper: RGB;
  /** Lit amber / honey mid back wall. */
  backWarm: RGB;
  /** Deeper warm lower silhouette tone. */
  backDeep: RGB;
  /** Subtle warm glass specular sheen stripe. */
  sheen: RGB;
  accent: RGB;
}

const SHOP_INTERIOR_PALETTES: readonly ShopInteriorPalette[] = [
  {
    // 0 Pharmacy / Convenience — warm cream ceiling bounce over honey/amber
    // back wall, pale counter, colourful tiered goods.
    ceiling: [1.0, 0.84, 0.56],
    ceilingHi: [1.0, 0.9, 0.64],
    soffit: [0.075, 0.09, 0.115],
    counter: [0.84, 0.66, 0.42],
    counterTop: [0.95, 0.76, 0.42],
    shelf: [0.6, 0.36, 0.15],
    goods: ['#C8513F', '#EFE2C4', '#4F8E5B', '#3E6FA3', '#E2B93E', '#F2F0E8', '#7C5CA8', '#E58A9A'],
    poster: ['#F1E8D2', '#C8513F', '#E2B93E'],
    doorGlass: [
      [0.145, 0.175, 0.205],
      [0.185, 0.22, 0.255],
      [0.24, 0.28, 0.32],
    ],
    backUpper: [0.9, 0.54, 0.18],
    backWarm: [0.74, 0.38, 0.11],
    backDeep: [0.46, 0.24, 0.08],
    sheen: [0.88, 0.72, 0.4],
    accent: [0.88, 0.24, 0.19],
  },
  {
    // 1 Bakery / Tea / Dining — rich amber pendant glow over terracotta /
    // dark-wood counters, warm menu board.
    ceiling: [1.0, 0.8, 0.46],
    ceilingHi: [1.0, 0.88, 0.6],
    soffit: [0.1, 0.07, 0.05],
    counter: [0.58, 0.32, 0.16],
    counterTop: [0.86, 0.48, 0.2],
    shelf: [0.48, 0.24, 0.1],
    goods: ['#D9A05B', '#EFE0C2', '#B5653A', '#8C4A2F', '#F0C987', '#6B8E5A', '#C8513F', '#E8D2A8'],
    poster: ['#F0E2C4', '#B5653A', '#3F5A6B'],
    doorGlass: [
      [0.14, 0.14, 0.145],
      [0.175, 0.175, 0.18],
      [0.225, 0.222, 0.222],
    ],
    backUpper: [0.94, 0.54, 0.16],
    backWarm: [0.78, 0.38, 0.1],
    backDeep: [0.48, 0.23, 0.07],
    sheen: [0.93, 0.74, 0.38],
    accent: [0.72, 0.42, 0.22],
  },
  {
    // 2 Scooter / Apparel / Hardware — warm cream ceiling bounce over a
    // deeper ochre back wall with cool-slate counters / racks.
    ceiling: [1.0, 0.84, 0.56],
    ceilingHi: [1.0, 0.9, 0.64],
    soffit: [0.065, 0.085, 0.11],
    counter: [0.46, 0.4, 0.34],
    counterTop: [0.88, 0.68, 0.4],
    shelf: [0.48, 0.3, 0.15],
    goods: ['#3E6FA3', '#C8513F', '#D9D9D4', '#2F3438', '#E2B93E', '#4F8E5B', '#8A93A0', '#F2F0E8'],
    poster: ['#E8E2D4', '#3E6FA3', '#C8513F'],
    doorGlass: [
      [0.16, 0.195, 0.23],
      [0.205, 0.245, 0.285],
      [0.265, 0.305, 0.35],
    ],
    backUpper: [0.9, 0.54, 0.19],
    backWarm: [0.74, 0.38, 0.12],
    backDeep: [0.44, 0.24, 0.09],
    sheen: [0.88, 0.72, 0.42],
    accent: [0.22, 0.42, 0.64],
  },
];

/** Deterministic interior palette pick: business kind when known, else hash. */
function pickShopInteriorPalette(seed: number, businessKind?: string): number {
  const k = (businessKind ?? '').toLowerCase();
  if (k.includes('ebike') || k.includes('scooter') || k.includes('clothing') || k.includes('apparel') || k.includes('hardware') || k.includes('electronic') || k.includes('appliance') || k.includes('phone') || k.includes('furniture')) {
    return 2;
  }
  if (k.includes('restaurant') || k.includes('soup') || k.includes('crayfish') || k.includes('tea') || k.includes('bakery') || k.includes('cafe') || k.includes('food') || k.includes('noodle') || k.includes('snack') || k.includes('mutton')) {
    return 1;
  }
  if (k.includes('convenience') || k.includes('pharmacy') || k.includes('supermarket') || k.includes('rice') || k.includes('medical')) {
    return 0;
  }
  return Math.floor(hash01(seed, 0x6c8e9cf5) * 3) % 3;
}

/**
 * Storefront bay detail overlay (all merged into the static `trim` bucket, so
 * 0 extra draw calls). Drawn in front of the bay's back glazing quad (which
 * carries the shop-glow atlas UV for dusk):
 *  - 2-step upper soffit drop shadow + inner shadow jamb reveals,
 *  - warm 3-plane parallax interior: amber/honey/cream back wall (emitted into
 *    `shopAcc` mapped proportionally into the open bay's glow-atlas cell so it
 *    both shows warm by day and emits the warm shop interior glow at dusk;
 *    skipped when `openGlowUV` is null so half-closed shutters stay crisp)
 *    behind a dark mid-depth counter / shelving / booth silhouette, foreground
 *    frame + subtle diagonal glass specular sheen,
 *  - dark-anodised transom + crisp dark mullions + recessed-frame glass door
 *    leaf (3-step palette glass gradient, mid rail, inner frame edge, sheen),
 *  - three brick-free furniture layouts hashed per bay (multi-tier
 *    convenience shelving with colourful goods; dining/tea pendant lamps +
 *    booths + menu board; service counter display case + wall display rack),
 *    coloured by one of three warm business-kind palettes.
 */
function appendShopInteriorDetail(
  trimAcc: FastAccumulator,
  f: EdgeFrame,
  hint: Vec3,
  s0: number,
  s1: number,
  y0: number,
  y1: number,
  outBase: number,
  seed: number,
  detailLevel: number,
  businessKind?: string,
  shopAcc?: FastAccumulator | null,
  openGlowUV?: { u0: number; v0: number; u1: number; v1: number } | null,
): void {
  const w = s1 - s0;
  const h = y1 - y0;
  if (w < 0.9 || h < 1.2) return;
  const quad = (sa: number, sb: number, ya: number, yb: number, out: number, color: RGB): void => {
    if (sb - sa < 0.03 || yb - ya < 0.02) return;
    addWallQuadFlat(trimAcc, f, sa, sb, ya, yb, out, color);
  };
  const paletteIdx = pickShopInteriorPalette(seed, businessKind);
  const pal = SHOP_INTERIOR_PALETTES[paletteIdx]!;
  const transomDark = rgbScale(SHOP_FRAME_DARK, 1.35);
  const qTransom = transomYOf(y0, h);
  // Full-width dark-anodised transom bar with a thin aluminium top edge.
  quad(s0, s1, qTransom - 0.05, qTransom + 0.05, outBase + 0.02, transomDark);
  quad(s0, s1, qTransom + 0.05, qTransom + 0.075, outBase + 0.021, SHOP_FRAME_ALU);
  // Level 0 (off hero corridor): minimal two-bar glazing frame only.
  if (detailLevel <= 0) {
    const mid = (s0 + s1) * 0.5;
    quad(mid - 0.03, mid + 0.03, y0, qTransom, outBase + 0.02, transomDark);
    return;
  }
  // 2-step recessed upper soffit drop shadow: deepest step against the
  // transom, softer step below, then inner side-jamb reveals behind the pane.
  quad(s0, s1, qTransom - 0.16, qTransom - 0.05, outBase + 0.019, pal.soffit);
  quad(s0, s1, qTransom - 0.27, qTransom - 0.16, outBase + 0.0175, rgbScale(pal.soffit, 1.7));
  quad(s0, s0 + 0.07, y0, qTransom - 0.05, outBase + 0.018, rgbScale(SHOP_FRAME_DARK, 0.88));
  quad(s1 - 0.07, s1, y0, qTransom - 0.05, outBase + 0.018, rgbScale(SHOP_FRAME_DARK, 0.88));
  quad(s0 + 0.07, s0 + 0.125, y0, qTransom - 0.05, outBase + 0.0165, rgbScale(pal.soffit, 1.35));
  quad(s1 - 0.125, s1 - 0.07, y0, qTransom - 0.05, outBase + 0.0165, rgbScale(pal.soffit, 1.35));

  const doorW = Math.min(0.95, Math.max(0.62, w * 0.32));
  const doorOnLeft = hash01(seed, 0x51ed270b) < 0.5;
  const dS0 = doorOnLeft ? s0 : s1 - doorW;
  const dS1 = dS0 + doorW;
  const kickTop = y0 + Math.min(0.18, h * 0.09);
  // Door leaf: recessed dark outer frame, crisp inner frame edge, 3-step
  // palette glass gradient, mid rail, diagonal reflection highlight, push
  // handle + kickplate (reads as a framed glazed aluminium door, never a flat
  // grey rectangle at zoom).
  quad(dS0, dS0 + 0.032, y0, qTransom, outBase + 0.025, SHOP_FRAME_DARK);
  quad(dS1 - 0.032, dS1, y0, qTransom, outBase + 0.025, SHOP_FRAME_DARK);
  quad(dS0 + 0.032, dS1 - 0.032, qTransom - 0.11, qTransom - 0.06, outBase + 0.025, SHOP_FRAME_DARK);
  {
    // Door glass: palette-tinted blue-slate/sky gradient (3 steps, never a
    // flat dark block) + mid rail + inner dark frame edge + subtle sheen.
    const dgS0 = dS0 + 0.032;
    const dgS1 = dS1 - 0.032;
    const dgY0 = kickTop;
    const dgY1 = qTransom - 0.11;
    if (dgY1 - dgY0 > 0.25) {
      const gh = dgY1 - dgY0;
      for (let gi = 0; gi < 3; gi++) {
        const gy0 = dgY0 + (gh * gi) / 3;
        const gy1 = dgY0 + (gh * (gi + 1)) / 3;
        quad(dgS0, dgS1, gy0, gy1, outBase + 0.0215, pal.doorGlass[gi]!);
      }
      quad(dgS0, dgS1, dgY0 + gh * 0.48, dgY0 + gh * 0.515, outBase + 0.026, SHOP_FRAME_DARK);
      if (detailLevel >= 2) {
        // Crisp recessed dark inner frame edge inside the glass leaf.
        const edgeC = rgbScale(SHOP_FRAME_DARK, 0.9);
        quad(dgS0, dgS1, dgY1 - 0.045, dgY1, outBase + 0.0225, edgeC);
        quad(dgS0, dgS0 + 0.03, dgY0, dgY1, outBase + 0.0225, edgeC);
        quad(dgS1 - 0.03, dgS1, dgY0, dgY1, outBase + 0.0225, edgeC);
        // Subtle diagonal glass reflection highlight.
        const hl0 = dgS0 + 0.07;
        const hl1 = dgS0 + 0.07 + (dgS1 - dgS0 - 0.14) * 0.52;
        const hy = dgY0 + gh * 0.52;
        trimAcc.addQuad(
          edgePoint(f, hl0, outBase + 0.023, hy),
          edgePoint(f, hl1, outBase + 0.023, hy + gh * 0.2),
          edgePoint(f, hl1, outBase + 0.023, hy + gh * 0.2 + 0.11),
          edgePoint(f, hl0, outBase + 0.023, hy + 0.11),
          rgbMix(pal.doorGlass[2]!, pal.ceilingHi, 0.42),
          undefined,
          hint,
        );
      }
    }
  }
  quad(
    doorOnLeft ? dS1 - 0.14 : dS0 + 0.075,
    doorOnLeft ? dS1 - 0.075 : dS0 + 0.14,
    y0 + h * 0.34,
    y0 + h * 0.41,
    outBase + 0.036,
    SHOP_FRAME_ALU,
  );
  quad(dS0 + 0.032, dS1 - 0.032, y0, kickTop, outBase + 0.022, SHOP_FRAME_DARK);

  // Display window (larger side): warm 3-plane parallax interior — amber
  // back wall (bounce-lit upper + honey mid), dark mid-depth counter /
  // shelving / booth silhouettes, foreground frame + subtle diagonal glass
  // sheen. Furniture layouts vary deterministically across adjacent bays.
  const dispS0 = doorOnLeft ? dS1 + 0.06 : s0;
  const dispS1 = doorOnLeft ? s1 : dS0 - 0.06;
  const dw = dispS1 - dispS0;
  if (dw > 0.5) {
    const counterY = y0 + h * 0.26;
    const backTop = qTransom - 0.27;
    const backBottom = counterY + 0.31;
    // Back plane: warm lit interior wall behind the furniture, emitted into
    // `shopAcc` mapped proportionally into the open bay's glow-atlas cell so
    // it reads warm by day AND emits the warm shop-interior glow at dusk (an
    // opaque trim plane here would cover the shopfront emissive glass).
    // Half-closed bays pass `openGlowUV = null` and skip the back wall so the
    // roller shutter stays crisp.
    if (shopAcc && openGlowUV && backTop - backBottom > 0.2) {
      const invW = 1 / (s1 - s0);
      const invH = 1 / (y1 - y0);
      const backUV = (
        sa: number,
        sb: number,
        ya: number,
        yb: number,
        out: number,
        color: RGB,
      ): void => {
        if (sb - sa < 0.03 || yb - ya < 0.02) return;
        const uA = openGlowUV.u0 + (openGlowUV.u1 - openGlowUV.u0) * ((sa - s0) * invW);
        const uB = openGlowUV.u0 + (openGlowUV.u1 - openGlowUV.u0) * ((sb - s0) * invW);
        const vT = openGlowUV.v0 + (openGlowUV.v1 - openGlowUV.v0) * ((y1 - yb) * invH);
        const vB = openGlowUV.v0 + (openGlowUV.v1 - openGlowUV.v0) * ((y1 - ya) * invH);
        addWallQuadUVF(shopAcc, f, sa, sb, ya, yb, out, color, uA, vB, uB, vB, uB, vT, uA, vT);
      };
      const backMid = backBottom + (backTop - backBottom) * 0.55;
      backUV(dispS0 + 0.02, dispS1 - 0.02, backBottom, backMid, outBase + 0.006, pal.backWarm);
      backUV(dispS0 + 0.02, dispS1 - 0.02, backMid, backTop, outBase + 0.006, pal.backUpper);
      // Soft transom drop shadow at the top of the back wall.
      const shTop = backTop;
      const shBot = Math.max(backMid + 0.02, shTop - Math.min(0.26, (backTop - backBottom) * 0.22));
      if (shTop - shBot > 0.04) {
        backUV(dispS0 + 0.02, dispS1 - 0.02, shBot, shTop, outBase + 0.007, rgbMix(pal.backWarm, pal.soffit, 0.42));
      }
    }
    // Crisp dark display mullions + slim aluminium edge highlight.
    quad(dispS0, dispS0 + 0.04, y0, qTransom - 0.05, outBase + 0.024, SHOP_FRAME_DARK);
    quad(dispS1 - 0.04, dispS1, y0, qTransom - 0.05, outBase + 0.024, SHOP_FRAME_DARK);
    if (dw > 1.4) {
      const mid = (dispS0 + dispS1) * 0.5;
      quad(mid - 0.032, mid + 0.032, y0, qTransom - 0.05, outBase + 0.024, SHOP_FRAME_DARK);
      quad(mid + 0.032, mid + 0.052, y0, qTransom - 0.05, outBase + 0.022, SHOP_FRAME_ALU);
    }
    if (dw > 3.2) {
      for (const frac of [1 / 3, 2 / 3]) {
        const ms = dispS0 + dw * frac;
        quad(ms - 0.028, ms + 0.028, y0, qTransom - 0.05, outBase + 0.024, SHOP_FRAME_DARK);
      }
    }
    // Mid plane: counter band + lighter counter top + shadow under the lip.
    quad(dispS0, dispS1, counterY - 0.045, counterY, outBase + 0.011, rgbScale(pal.counter, 0.62));
    quad(dispS0, dispS1, counterY, counterY + 0.26, outBase + 0.012, pal.counter);
    quad(dispS0, dispS1, counterY + 0.26, counterY + 0.31, outBase + 0.014, pal.counterTop);

    if (paletteIdx === 2) {
      // Showroom: warm track-light spots along the soffit instead of a strip,
      // plus a slim dark lighting track.
      quad(dispS0 + 0.1, dispS1 - 0.1, qTransom - 0.095, qTransom - 0.06, outBase + 0.0195, rgbScale(SHOP_FRAME_DARK, 0.9));
      const spots = dw > 2.2 ? 3 : 2;
      for (let si = 0; si < spots; si++) {
        const ss = dispS0 + dw * ((si + 0.5) / spots);
        quad(ss - 0.09, ss + 0.09, qTransom - 0.145, qTransom - 0.075, outBase + 0.03, pal.ceilingHi);
      }
    } else {
      // Warm ceiling lamp strip just below the transom.
      quad(dispS0 + 0.08, dispS1 - 0.08, qTransom - 0.17, qTransom - 0.09, outBase + 0.03, pal.ceilingHi);
    }
    // Subtle recessed counter-glow strip just above the counter lip.
    quad(
      dispS0 + 0.1,
      dispS1 - 0.1,
      counterY + 0.31,
      counterY + 0.365,
      outBase + 0.019,
      rgbMix(pal.ceilingHi, pal.counter, 0.38),
    );
    // Foreground glass: subtle diagonal specular sheen strips across the warm
    // interior (in front of shelves / counter, behind the lamp strip).
    if (backTop - backBottom > 0.35) {
      const sx0 = dispS0 + 0.08;
      const sx1 = dispS1 - 0.08;
      const bh = backTop - backBottom;
      for (let gi = 0; gi < 2; gi++) {
        const gy = backBottom + bh * (gi === 0 ? 0.36 : 0.6);
        const slant = 0.14 * bh;
        trimAcc.addQuad(
          edgePoint(f, sx0, outBase + 0.0255, gy),
          edgePoint(f, sx1, outBase + 0.0255, gy + slant),
          edgePoint(f, sx1, outBase + 0.0255, gy + slant + 0.12),
          edgePoint(f, sx0, outBase + 0.0255, gy + 0.12),
          pal.sheen,
          undefined,
          hint,
        );
      }
    }
    if (detailLevel >= 2) {
      const layoutIdx = Math.floor(hash01(seed, 0x85ebca6b) * 3) % 3;
      if (layoutIdx === 0) {
        // Layout 0 — multi-tier convenience shelving with colourful goods.
        const shelfYs = [y0 + h * 0.46, y0 + h * 0.58, y0 + h * 0.7];
        for (let si = 0; si < shelfYs.length; si++) {
          const shelfY = shelfYs[si]!;
          if (shelfY + 0.26 > qTransom - 0.05) continue;
          quad(dispS0 + 0.07, dispS1 - 0.07, shelfY, shelfY + 0.06, outBase + 0.012, pal.shelf);
          const blocks = dw > 2.6 ? Math.min(5, Math.max(3, Math.round(dw / 1.5))) : 3;
          const usable = Math.max(0.2, dw - 0.28);
          for (let k = 0; k < blocks; k++) {
            const r1 = hash01(seed ^ hiMix(17 + k + si * 7, Math.round(shelfY * 100)), 0x27d4eb2f);
            const r2 = hash01(seed ^ hiMix(31 + k + si * 5, Math.round(shelfY * 100)), 0x165667b1);
            const bw = Math.min(0.4, usable / blocks - 0.08) * (0.7 + r1 * 0.55);
            if (bw < 0.08) continue;
            const bx0 = dispS0 + 0.1 + (k / blocks) * usable + r1 * 0.08;
            const bx1 = Math.min(dispS1 - 0.07, bx0 + bw);
            if (bx1 - bx0 < 0.07) continue;
            const bh2 = 0.14 + r2 * 0.17;
            const col = hexToRgb(
              pal.goods[Math.floor(hash01(seed ^ (k * 31 + si * 7 + 3), 0x9e3779b9) * pal.goods.length) % pal.goods.length]!,
              '#E2B93E',
            );
            quad(bx0, bx1, shelfY + 0.06, Math.min(qTransom - 0.05, shelfY + 0.06 + bh2), outBase + 0.018, col);
          }
        }
        // Bright price rail + promo window sticker.
        quad(dispS0 + 0.12, dispS1 - 0.12, counterY + 0.38, counterY + 0.43, outBase + 0.021, rgbScale(pal.ceilingHi, 0.96));
        const stW = Math.min(0.44, dw * 0.27);
        quad(
          Math.max(dispS0 + 0.08, dispS1 - 0.14 - stW),
          dispS1 - 0.14,
          qTransom - 0.7,
          qTransom - 0.42,
          outBase + 0.0225,
          hexToRgb(pal.poster[Math.floor(hash01(seed, 0x7f4a7c15) * pal.poster.length) % pal.poster.length]!, '#F1E8D2'),
        );
      } else if (layoutIdx === 1) {
        // Layout 1 — dining / tea: hanging warm pendant lamps, table / booth
        // silhouettes and a warm menu board on the upper back wall.
        for (let k = 0; k < 2; k++) {
          const ps = dispS0 + dw * (0.28 + k * 0.44);
          quad(ps - 0.018, ps + 0.018, qTransom - 0.44, qTransom - 0.14, outBase + 0.024, pal.shelf);
          quad(ps - 0.14, ps + 0.14, qTransom - 0.58, qTransom - 0.44, outBase + 0.028, pal.ceilingHi);
        }
        const boothW = Math.min(0.46, dw * 0.2);
        const boothTop = Math.min(backTop - 0.05, counterY + 0.78);
        quad(dispS0 + 0.12, Math.min(dispS1 - 0.12, dispS0 + 0.12 + boothW), counterY + 0.31, boothTop, outBase + 0.019, rgbScale(pal.shelf, 0.86));
        quad(Math.max(dispS0 + 0.12, dispS1 - 0.12 - boothW), dispS1 - 0.12, counterY + 0.31, boothTop, outBase + 0.019, rgbScale(pal.shelf, 0.78));
        quad(dispS0 + dw * 0.34, dispS1 - dw * 0.34, counterY + 0.31, counterY + 0.37, outBase + 0.0205, pal.counterTop);
        const mbW = Math.min(1.1, dw * 0.4);
        const mbX0 = dispS0 + 0.12;
        const mbX1 = Math.min(dispS1 - 0.14, mbX0 + mbW);
        const mbY1 = qTransom - 0.34;
        const mbY0 = Math.max(y0 + h * 0.68, mbY1 - 0.58);
        if (mbX1 - mbX0 > 0.4 && mbY1 - mbY0 > 0.3) {
          quad(mbX0, mbX1, mbY0, mbY1, outBase + 0.0205, hexToRgb(pal.poster[0]!, '#F0E2C4'));
          quad(mbX0, mbX1, mbY1 - 0.16, mbY1, outBase + 0.0215, pal.accent);
          for (let li = 0; li < 2; li++) {
            const ly = mbY1 - 0.27 - li * 0.15;
            if (ly < mbY0 + 0.07) break;
            const lw = (0.55 + hash01(seed ^ (li * 53 + 5), 0x7f4a7c15) * 0.3) * (mbX1 - mbX0);
            quad(mbX0 + 0.08, mbX0 + 0.08 + lw, ly, ly + 0.048, outBase + 0.021, rgbScale(pal.shelf, 0.78));
          }
        }
      } else {
        // Layout 2 — service counter with glass display case + wall display
        // rack (uprights, rails, product blocks).
        const caseS0 = dispS0 + 0.16;
        const caseS1 = dispS1 - 0.16;
        if (caseS1 - caseS0 > 0.5) {
          quad(caseS0, caseS1, counterY + 0.31, counterY + 0.56, outBase + 0.0225, rgbMix(pal.counterTop, pal.backDeep, 0.42));
          quad(caseS0, caseS1, counterY + 0.54, counterY + 0.59, outBase + 0.024, pal.ceilingHi);
          const items = Math.min(4, Math.max(2, Math.round((caseS1 - caseS0) / 0.7)));
          for (let k = 0; k < items; k++) {
            const ix0 = caseS0 + 0.12 + ((caseS1 - caseS0 - 0.24) * k) / items;
            const iw = Math.min(0.34, ((caseS1 - caseS0 - 0.24) / items) * 0.62);
            const icol = hexToRgb(
              pal.goods[Math.floor(hash01(seed ^ (k * 29 + 11), 0x517cc1b7) * pal.goods.length) % pal.goods.length]!,
              '#D9A05B',
            );
            quad(ix0, ix0 + iw, counterY + 0.35, counterY + 0.5, outBase + 0.0235, icol);
          }
        }
        const rS0 = dispS0 + 0.22;
        const rS1 = dispS1 - 0.22;
        const rackTop = qTransom - 0.4;
        const rackBot = counterY + 0.34;
        if (rS1 - rS0 > 0.6 && rackTop - rackBot > 0.35) {
          for (const rs of [rS0, rS1]) quad(rs - 0.026, rs + 0.026, rackBot, rackTop, outBase + 0.018, pal.shelf);
          const rails = [rackBot + (rackTop - rackBot) * 0.4, rackBot + (rackTop - rackBot) * 0.78];
          for (let ri = 0; ri < rails.length; ri++) {
            const ry = rails[ri]!;
            quad(rS0, rS1, ry - 0.028, ry + 0.028, outBase + 0.019, pal.shelf);
            const pBlocks = Math.min(4, Math.max(2, Math.round((rS1 - rS0) / 0.7)));
            for (let k = 0; k < pBlocks; k++) {
              const bx0 = rS0 + 0.1 + ((rS1 - rS0 - 0.2) * k) / pBlocks;
              const bw2 = Math.min(0.34, ((rS1 - rS0 - 0.2) / pBlocks) * 0.66);
              const bcol = hexToRgb(
                pal.goods[Math.floor(hash01(seed ^ (k * 19 + ri * 13 + 5), 0x2545f491) * pal.goods.length) % pal.goods.length]!,
                '#3E6FA3',
              );
              quad(bx0, bx0 + bw2, ry + 0.03, ry + 0.28, outBase + 0.0205, bcol);
            }
          }
        }
      }
    }
  }

}

/** Transom line helper (kept outside so the transom bar stays orthogonal). */
function transomYOf(y0: number, h: number): number {
  return y0 + h * 0.72;
}

/** UV rectangle of one shop-glow cell (`v0` = top edge, texture flipY = false). */
function getShopGlowUV(cellIndex: number): { u0: number; v0: number; u1: number; v1: number } {
  const cell =
    ((Math.floor(cellIndex) % SHOP_GLOW_CELL_COUNT) + SHOP_GLOW_CELL_COUNT) % SHOP_GLOW_CELL_COUNT;
  const col = cell % SHOP_GLOW_COLS;
  const row = Math.floor(cell / SHOP_GLOW_COLS);
  const x0 = col * SHOP_GLOW_CELL_W + SHOP_GLOW_BLEED;
  const y0 = row * SHOP_GLOW_CELL_H + SHOP_GLOW_BLEED;
  const x1 = (col + 1) * SHOP_GLOW_CELL_W - SHOP_GLOW_BLEED;
  const y1 = (row + 1) * SHOP_GLOW_CELL_H - SHOP_GLOW_BLEED;
  const inv = 1 / SHOP_GLOW_ATLAS_SIZE;
  return { u0: x0 * inv, v0: y0 * inv, u1: x1 * inv, v1: y1 * inv };
}

/**
 * Paint a tiny emissive-only atlas of warm shop interiors (shelves, counter
 * silhouettes, ceiling lamp strips) used as `emissiveMap` on the `shopfront`
 * material. Cells 0..5 are lit interiors, cell 6 is the muted residual glow
 * of a half-closed bay and cell 7 is pure black (vacant roller shutters never
 * glow). Returns null when no 2D canvas is available.
 */
function createShopInteriorGlowTexture(): THREE.CanvasTexture | null {
  let canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      const c = new OffscreenCanvas(SHOP_GLOW_ATLAS_SIZE, SHOP_GLOW_ATLAS_SIZE);
      const g = c.getContext('2d', { alpha: false }) as unknown as CanvasRenderingContext2D | null;
      if (g) {
        canvas = c;
        ctx = g;
      }
    }
  } catch {
    /* fall through to DOM canvas */
  }
  if (!ctx && typeof document !== 'undefined') {
    try {
      const c = document.createElement('canvas');
      c.width = SHOP_GLOW_ATLAS_SIZE;
      c.height = SHOP_GLOW_ATLAS_SIZE;
      const g = c.getContext('2d', { alpha: false });
      if (g) {
        canvas = c;
        ctx = g;
      }
    } catch {
      /* no canvas available */
    }
  }
  if (!canvas || !ctx) return null;

  const paint = ctx;
  paint.fillStyle = '#000000';
  paint.fillRect(0, 0, SHOP_GLOW_ATLAS_SIZE, SHOP_GLOW_ATLAS_SIZE);

  const CW = SHOP_GLOW_CELL_W;
  const CH = SHOP_GLOW_CELL_H;
  for (let cell = 0; cell < SHOP_GLOW_CELL_COUNT; cell++) {
    if (cell === SHOP_GLOW_DARK_CELL) continue; // stays pure black
    const ox = (cell % SHOP_GLOW_COLS) * CW;
    const oy = Math.floor(cell / SHOP_GLOW_COLS) * CH;
    const dim = cell === SHOP_GLOW_DIM_CELL;
    const pal = SHOP_GLOW_PALETTES[cell % SHOP_GLOW_PALETTES.length]!;
    const rng = mulberry32(hashString32(`yutai-shop-glow-${cell}`));

    paint.save();
    paint.beginPath();
    paint.rect(ox, oy, CW, CH);
    paint.clip();

    // Warm interior falloff: bright ceiling, warmer floor.
    const grad = paint.createLinearGradient(0, oy, 0, oy + CH);
    grad.addColorStop(0, pal.top);
    grad.addColorStop(0.45, pal.mid);
    grad.addColorStop(1, pal.bottom);
    paint.fillStyle = grad;
    paint.fillRect(ox, oy, CW, CH);

    // Ceiling lamp strip.
    paint.globalAlpha = dim ? 0.5 : 0.94;
    paint.fillStyle = pal.lamp;
    paint.fillRect(ox + CW * 0.12, oy + CH * 0.055, CW * 0.76, CH * 0.05);
    paint.fillRect(ox + CW * 0.26, oy + CH * 0.13, CW * 0.48, CH * 0.022);

    // Two or three shelf bands with goods blocks (silhouettes against the glow).
    const shelfCount = 2 + Math.floor(rng() * 2);
    for (let s = 0; s < shelfCount; s++) {
      const sy = oy + CH * (0.42 + s * 0.17 + rng() * 0.03);
      paint.globalAlpha = dim ? 0.26 : 0.42;
      paint.fillStyle = pal.shelf;
      paint.fillRect(ox + CW * 0.06, sy, CW * 0.88, CH * 0.045);
      const blocks = 4 + Math.floor(rng() * 4);
      paint.globalAlpha = dim ? 0.18 : 0.36;
      paint.fillStyle = pal.goods;
      for (let k = 0; k < blocks; k++) {
        const bw = CW * (0.045 + rng() * 0.075);
        const bx = ox + CW * (0.08 + (k / blocks) * 0.8 + rng() * 0.02);
        paint.fillRect(bx, sy - CH * (0.028 + rng() * 0.04), bw, CH * 0.044);
      }
    }

    // Counter / base silhouette along the floor.
    paint.globalAlpha = dim ? 0.3 : 0.5;
    paint.fillStyle = pal.shelf;
    paint.fillRect(ox, oy + CH * 0.86, CW, CH * 0.14);

    // Frame reveal falloff on both jambs.
    const side = paint.createLinearGradient(ox, 0, ox + CW, 0);
    side.addColorStop(0, 'rgba(0,0,0,0.55)');
    side.addColorStop(0.12, 'rgba(0,0,0,0)');
    side.addColorStop(0.88, 'rgba(0,0,0,0)');
    side.addColorStop(1, 'rgba(0,0,0,0.55)');
    paint.globalAlpha = 1;
    paint.fillStyle = side;
    paint.fillRect(ox, oy, CW, CH);

    if (dim) {
      // Half-closed bays only leak a muted residual glow.
      paint.fillStyle = 'rgba(0,0,0,0.48)';
      paint.fillRect(ox, oy, CW, CH);
    }
    paint.restore();
  }

  const texture = new THREE.CanvasTexture(canvas as HTMLCanvasElement);
  texture.name = 'buildings-shop-interior-glow';
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.flipY = false;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

function createBuildingMaterials(
  pbrLib: PbrLibrary | null,
  signAtlas: SignAtlas | null,
  fog: FogUniforms | null,
  hasPbr: boolean,
  textures: FacadeTextureSets,
): BuildingMaterials {
  const f = fog ?? pbrLib?.fogUniforms ?? undefined;
  const plain = (params: THREE.MeshStandardMaterialParameters): THREE.MeshStandardMaterial =>
    attachFog(new THREE.MeshStandardMaterial(params), fog);

  // Weathered procedural wall sets (metric world-scale UVs, `u = m / 4`).
  const wallPlaster = createWeatheredWallMaterial(
    'buildings-wall-plaster',
    textures.wallTex.modern_stucco,
    0.92,
    fog,
  );
  const wallOldTiles = createWeatheredWallMaterial(
    'buildings-wall-old-tiles',
    textures.wallTex.ceramic_tile,
    0.78,
    fog,
  );
  const wallOldPlaster = createWeatheredWallMaterial(
    'buildings-wall-old-plaster',
    textures.wallTex.old_brick_plaster,
    0.93,
    fog,
  );

  const corrugated = hasPbr && pbrLib
    ? pbrLib.createCorrugatedIronMaterial({
        vertexColors: true,
        repeat: 1 / 1.5,
        normalScale: 1.0,
        roughness: 0.46,
        metalness: 0.52,
        fogUniforms: f,
        name: 'buildings-corrugated',
      })
    : plain({ name: 'buildings-corrugated', color: '#ffffff', vertexColors: true, roughness: 0.5, metalness: 0.4 });

  const roofTiles = hasPbr && pbrLib
    ? pbrLib.createRoofTilesMaterial({
        vertexColors: true,
        repeat: 1 / 2.5,
        normalScale: 1.0,
        roughness: 0.86,
        fogUniforms: f,
        name: 'buildings-roof-tiles',
      })
    : plain({ name: 'buildings-roof-tiles', color: '#ffffff', vertexColors: true, roughness: 0.86, metalness: 0 });

  const roofFlat = plain({
    name: 'buildings-roof-flat',
    color: '#ffffff',
    vertexColors: true,
    roughness: 0.9,
    metalness: 0,
  });

  // 4×4 window-bay atlas: map + roughness + lit-room emissive (driven by setDuskGlow).
  // The emissive colour is a touch warmer than white so the lit-room atlas
  // reads as amber lamp light instead of a neutral glow.
  const windows = applyFog(
    new THREE.MeshStandardMaterial({
      name: 'buildings-windows',
      color: '#ffffff',
      vertexColors: true,
      map: textures.windowTex.map,
      roughnessMap: textures.windowTex.roughnessMap,
      emissiveMap: textures.windowTex.emissiveMap,
      emissive: new THREE.Color(0xffdfa8),
      emissiveIntensity: 0,
      // roughnessMap stores absolute values (glass 0.12 / matte 0.85): keep base 1.
      roughness: 1.0,
      metalness: 0.15,
      envMapIntensity: 1.2,
    }),
    fog,
  );

  // Warm shop-interior glow atlas (emissive-only; daytime stays unlit).
  const shopGlowTexture = createShopInteriorGlowTexture();
  const shopfront = plain({
    name: 'buildings-shopfront',
    color: '#ffffff',
    vertexColors: true,
    // Glazing-grade response: sky reflection carries the dark glass in
    // daylight while the warm shop-interior emissive atlas takes over at dusk.
    roughness: 0.28,
    metalness: 0.14,
    envMapIntensity: 0.95,
    // When the glow atlas is unavailable fall back to the buff emissive tone.
    emissive: new THREE.Color(shopGlowTexture ? 0xffffff : 0xffd9a6),
    emissiveMap: shopGlowTexture,
    emissiveIntensity: 0,
  });

  const trim = plain({
    name: 'buildings-trim',
    color: '#ffffff',
    vertexColors: true,
    roughness: 0.78,
    metalness: 0.08,
  });

  let signs: THREE.Material | null = null;
  if (signAtlas) {
    const emissiveTex =
      (signAtlas as { emissiveTexture?: THREE.Texture | null }).emissiveTexture ?? null;
    const signMat = new THREE.MeshStandardMaterial({
      name: 'buildings-signs',
      color: '#ffffff',
      map: signAtlas.texture,
      emissive: new THREE.Color(emissiveTex ? 0xfff1d6 : 0xffe9c2),
      ...(emissiveTex ? { emissiveMap: emissiveTex } : {}),
      emissiveIntensity: 0,
      roughness: 0.52,
      metalness: 0.0,
      side: THREE.FrontSide,
    });
    applyFog(signMat, fog);
    signs = signMat;
  }

  const verticalSigns = applyFog(
    new THREE.MeshStandardMaterial({
      name: 'buildings-vertical-signs',
      color: '#ffffff',
      map: textures.vSignAtlas.map,
      emissive: new THREE.Color(0xffffff),
      emissiveMap: textures.vSignAtlas.emissiveMap,
      emissiveIntensity: 0,
      roughness: 0.5,
      metalness: 0.0,
      side: THREE.DoubleSide,
    }),
    fog,
  );

  return {
    materials: {
      wallPlaster,
      wallOldTiles,
      wallOldPlaster,
      corrugated,
      roofFlat,
      roofTiles,
      windows,
      shopfront,
      trim,
      signs,
      verticalSigns,
    },
    shopGlowTexture,
  };
}

function applyFog<T extends THREE.Material>(material: T, fog: FogUniforms | null): T {
  if (fog) attachFog(material, fog);
  else attachFog(material, null);
  return material;
}

/* -------------------------------------------------------------------------- */
/* Palettes                                                                    */
/* -------------------------------------------------------------------------- */

const FACADE_PLASTER_PALETTE = [
  '#D8C3A0', '#DCCFB8', '#D9DAD6', '#CFCAC0', '#D2BEA0',
  '#C9C3B6', '#E0D8C8', '#CDBFAA', '#D4C7B2', '#DAD3C5',
];
const FACADE_OLD_TILE_PALETTE = [
  '#D2CBC0', '#CFC8BA', '#C8C2B6', '#DDD6C8', '#BDB5A8', '#B48E7E',
];
const FACADE_CIVIC_PALETTE = ['#D8D6CF', '#CFCCC3', '#E0DDD5', '#C7C4BB', '#D3D1CA'];
const FACADE_INDUSTRIAL_PALETTE = ['#D4D6D6', '#C3C9CC', '#A9B4BB', '#CBC8BF', '#9DB0BE'];
const FACADE_BRICK_PALETTE = ['#A85A48', '#9B4F3E', '#B06550', '#96503F'];
const WINDOW_PALETTE = ['#3C4F5A', '#435A66', '#374A55', '#4A5C63', '#3F5462', '#445863'];
const FLAT_ROOF_PALETTE = ['#8E8A83', '#7D7A74', '#969289', '#6F6D68', '#88847C'];
const RED_TILE_PALETTE = ['#9E4735', '#A4523F', '#8E4030', '#9A4A38'];
const GREY_TILE_PALETTE = ['#585C60', '#4E5256', '#62666A', '#55585B'];
const CORRUGATED_BLUE_PALETTE = ['#1E5AA8', '#225F9E', '#2A6C8E', '#2F6A86', '#3A6E86'];
const CORRUGATED_GREY_PALETTE = ['#7C858B', '#8E969B', '#6E777D', '#9AA2A6'];
const AWNING_PALETTE = ['#9E3A2C', '#2F5A78', '#3F6B57', '#C4AF85', '#7A3F4A', '#385A50', '#8C4A32'];
const PODIUM_COLOR = '#585855';

function pickHex(palette: readonly string[], rand: () => number): string {
  return palette[Math.floor(rand() * palette.length) % palette.length] ?? palette[0] ?? '#CCCCCC';
}

/** Boost a colour before multiplying over a PBR diffuse map. */
function boostForTexture(c: RGB, amount = 1.24): RGB {
  return [clamp01(c[0] * amount), clamp01(c[1] * amount), clamp01(c[2] * amount)];
}

/* -------------------------------------------------------------------------- */
/* Ring / edge helpers                                                         */
/* -------------------------------------------------------------------------- */

interface BuildingRing {
  /** Sanitised ring points, guaranteed CCW in (x, z) plane (signed area > 0). */
  pts: PlanarPoint[];
  /** Original footprint vertex index for each sanitised point. */
  origIdx: number[];
  /** True when the source footprint winding was reversed during sanitisation. */
  reversed: boolean;
}

function sanitizeBuildingRing(footprint: readonly PlanarPoint[] | null | undefined): BuildingRing | null {
  if (!footprint || footprint.length < 3) return null;
  const pts: PlanarPoint[] = [];
  const origIdx: number[] = [];
  for (let i = 0; i < footprint.length; i++) {
    const raw = footprint[i];
    if (!raw) continue;
    const x = Number(raw[0]);
    const z = Number(raw[1]);
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    const prev = pts[pts.length - 1];
    if (prev && Math.abs(prev[0] - x) < 1e-3 && Math.abs(prev[1] - z) < 1e-3) continue;
    pts.push([x, z]);
    origIdx.push(i);
  }
  if (pts.length > 1) {
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    if (Math.abs(first[0] - last[0]) < 1e-3 && Math.abs(first[1] - last[1]) < 1e-3) {
      pts.pop();
      origIdx.pop();
    }
  }
  if (pts.length < 3) return null;
  const area = polygonSignedArea(pts);
  if (Math.abs(area) < 0.5) return null;
  let reversed = false;
  if (area < 0) {
    pts.reverse();
    origIdx.reverse();
    reversed = true;
  }
  return { pts, origIdx, reversed };
}

interface BuildingEdge {
  index: number;
  frame: EdgeFrame;
  len: number;
  /** Cumulative perimeter arc length at the start of this edge. */
  arcStart: number;
  front?: StreetFrontEdge;
  units: ShopUnit[];
  isFront: boolean;
  isGable: boolean;
}

function buildEdges(
  ring: BuildingRing,
  origFootprint: readonly PlanarPoint[],
  frontEdges: readonly StreetFrontEdge[] | undefined,
  shopUnits: readonly ShopUnit[] | undefined,
): BuildingEdge[] {
  const n = ring.pts.length;
  // map original vertex index -> sanitised index
  const origToClean = new Map<number, number>();
  for (let j = 0; j < n; j++) origToClean.set(ring.origIdx[j]!, j);

  const resolveCleanIndex = (origEdgeIndex: number): number => {
    const direct = origToClean.get(origEdgeIndex);
    if (direct !== undefined) return direct;
    const origPoint = origFootprint?.[origEdgeIndex];
    if (!origPoint) return -1;
    const ox = Number(origPoint[0]);
    const oz = Number(origPoint[1]);
    let best = -1;
    let bestD = Infinity;
    for (let j = 0; j < n; j++) {
      const p = ring.pts[j]!;
      const d = Math.hypot(p[0] - ox, p[1] - oz);
      if (d < bestD) {
        bestD = d;
        best = j;
      }
    }
    return bestD < 0.05 ? best : -1;
  };

  const frontByClean = new Map<number, StreetFrontEdge>();
  for (const fe of frontEdges ?? []) {
    const idx = resolveCleanIndex(fe.edge_index);
    if (idx >= 0 && !frontByClean.has(idx)) frontByClean.set(idx, fe);
  }
  const unitsByClean = new Map<number, ShopUnit[]>();
  for (const unit of shopUnits ?? []) {
    const idx = resolveCleanIndex(unit.front_edge_index);
    if (idx < 0) continue;
    const list = unitsByClean.get(idx);
    if (list) list.push(unit);
    else unitsByClean.set(idx, [unit]);
  }

  const edges: BuildingEdge[] = [];
  let arc = 0;
  let longestLen = 0;
  for (let j = 0; j < n; j++) {
    const a = ring.pts[j]!;
    const b = ring.pts[(j + 1) % n]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-4) continue;
    const ux = dx / len;
    const uz = dz / len;
    // Outward normal for a CCW (area > 0) ring: (dz, -dx) = (uz, -ux)
    const frame: EdgeFrame = {
      ox: a[0],
      oz: a[1],
      dx: ux,
      dz: uz,
      nx: uz,
      nz: -ux,
      length: len,
    };
    const front = frontByClean.get(j);
    const units = unitsByClean.get(j) ?? [];
    edges.push({
      index: j,
      frame,
      len,
      arcStart: arc,
      front,
      units,
      isFront: !!front,
      isGable: false,
    });
    arc += len;
    if (len > longestLen) longestLen = len;
  }
  for (const e of edges) {
    e.isGable = !e.isFront && e.len < Math.max(5.0, longestLen * 0.42);
  }
  return edges;
}

function edgePoint(frame: EdgeFrame, s: number, out: number, y: number): Vec3 {
  return [frame.ox + frame.dx * s + frame.nx * out, y, frame.oz + frame.dz * s + frame.nz * out];
}

function edgePoint2(frame: EdgeFrame, s: number, out: number): PlanarPoint {
  return [frame.ox + frame.dx * s + frame.nx * out, frame.oz + frame.dz * s + frame.nz * out];
}

/**
 * Resolve the raw `building.footprint` edge index for a sanitised edge so the
 * real facade manifest lookup (`edgeIndex` indexes the raw footprint ring)
 * stays correct even if the sanitised ring was reversed to CCW winding.
 */
function resolveRawEdgeIndex(ring: BuildingRing, cleanEdgeIndex: number): number {
  const n = ring.pts.length;
  if (n === 0) return -1;
  const rawIdx = ring.reversed
    ? ring.origIdx[(cleanEdgeIndex + 1) % n]
    : ring.origIdx[cleanEdgeIndex];
  return rawIdx ?? -1;
}

/**
 * Emit a real street-view facade wall quad spanning `baseY..topY`.
 *
 * Manifest UV contract (`flipY = false`, `v` grows downwards):
 *  - `entry.u0` is the atlas column at raw footprint point A (`footprint[i]`),
 *    `entry.u1` at raw point B (`footprint[i+1]`).
 *  - `entry.v0` is the top of the wall (`topY`), `entry.v1` the bottom (`baseY`).
 *
 * The sanitised ring is CCW, so along an unreversed ring `s = 0` is raw A and
 * `s = len` is raw B. `uAtStart` / `uAtEnd` swap when the ring was reversed so
 * `u0` always lands on the quad endpoint equal to raw point A.
 */
function appendRealFacadeWall(
  acc: FastAccumulator,
  frame: EdgeFrame,
  len: number,
  baseY: number,
  topY: number,
  entry: RealFacadeEntry,
  reversed: boolean,
): void {
  const height = Math.max(0.01, topY - baseY);
  const uAtStart = reversed ? entry.u1 : entry.u0;
  const uAtEnd = reversed ? entry.u0 : entry.u1;
  const vTop = entry.v0;
  const vBottom = entry.v1;
  const hint: Vec3 = [frame.nx, 0, frame.nz];
  // Small outward offset keeps the photo quad clear of the wall plane.
  const out = 0.02;
  const aoColor: RGB = [REAL_FACADE_AO_BOTTOM, REAL_FACADE_AO_BOTTOM, REAL_FACADE_AO_BOTTOM];
  const fullColor: RGB = [1, 1, 1];
  const aoH = Math.min(REAL_FACADE_AO_HEIGHT_M, height);

  // lower AO band: ground contact 0.86 -> 1.0
  const vAo = vBottom + (vTop - vBottom) * (aoH / height);
  acc.addQuad(
    edgePoint(frame, 0, out, baseY),
    edgePoint(frame, len, out, baseY),
    edgePoint(frame, len, out, baseY + aoH),
    edgePoint(frame, 0, out, baseY + aoH),
    [aoColor, aoColor, fullColor, fullColor],
    [
      [uAtStart, vBottom],
      [uAtEnd, vBottom],
      [uAtEnd, vAo],
      [uAtStart, vAo],
    ],
    hint,
  );

  if (height > aoH + 1e-3) {
    acc.addQuad(
      edgePoint(frame, 0, out, baseY + aoH),
      edgePoint(frame, len, out, baseY + aoH),
      edgePoint(frame, len, out, topY),
      edgePoint(frame, 0, out, topY),
      fullColor,
      [
        [uAtStart, vAo],
        [uAtEnd, vAo],
        [uAtEnd, vTop],
        [uAtStart, vTop],
      ],
      hint,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Shop bay layout                                                             */
/* -------------------------------------------------------------------------- */

interface ShopBay {
  s0: number;
  s1: number;
  unit?: ShopUnit;
  seed: number;
}

function buildShopBays(
  edge: BuildingEdge,
  buildingSeed: number,
): Array<{ s0: number; s1: number; unit?: ShopUnit; seed: number }> {
  const len = edge.len;
  const units = [...edge.units].sort((a, b) => a.unit_index - b.unit_index);
  const bays: ShopBay[] = [];
  if (units.length > 0) {
    let total = 0;
    for (const u of units) {
      const w = Number.isFinite(u.width_m) && u.width_m > 0 ? u.width_m : len / units.length;
      total += w;
    }
    const scale = total > 1e-3 ? len / total : 1;
    let s = 0;
    for (let i = 0; i < units.length; i++) {
      const u = units[i]!;
      const w = (Number.isFinite(u.width_m) && u.width_m > 0 ? u.width_m : len / units.length) * scale;
      const s0 = s;
      const s1 = i === units.length - 1 ? len : Math.min(len, s + w);
      s = s1;
      if (s1 - s0 < 0.4) continue;
      const seed = (Number.isFinite(u.sign_seed_u32) ? u.sign_seed_u32 : 0) >>> 0;
      // Under-reported IR units (1 narrow unit stretched over a 14 m frontage,
      // e.g. bld_01640's 新日电动车 band) are subdivided into real ~3.8 m shop
      // bays so every bay gets its own mullions / recessed interior detail.
      const bayW = s1 - s0;
      if (bayW > 13.5) {
        const parts = Math.min(4, Math.max(2, Math.round(bayW / 6.2)));
        for (let part = 0; part < parts; part++) {
          const ps0 = s0 + (bayW * part) / parts;
          const ps1 = part === parts - 1 ? s1 : s0 + (bayW * (part + 1)) / parts;
          const pSeed =
            part === 0
              ? seed || hashU32(buildingSeed, i + 1)
              : hashU32(seed || buildingSeed, part * 131 + 7) || hashU32(buildingSeed, i + part + 1);
          bays.push({ s0: ps0, s1: ps1, unit: part === 0 ? u : undefined, seed: pSeed });
        }
      } else {
        bays.push({ s0, s1, unit: u, seed: seed || hashU32(buildingSeed, i + 1) });
      }
    }
    return bays;
  }
  const n = Math.max(1, Math.round(len / SHOP_BAY_MODULE_M));
  const w = len / n;
  for (let i = 0; i < n; i++) {
    const seed = hashU32(buildingSeed, hiMix(edge.index, i));
    bays.push({ s0: i * w, s1: (i + 1) * w, seed });
  }
  return bays;
}

function hiMix(a: number, b: number): number {
  return (Math.imul(a | 0, 73856093) ^ Math.imul(b | 0, 19349663)) >>> 0;
}

/**
 * Precomputed window-bay / vertical-sign atlas UV tables (16 cells each).
 * Avoids ~175k per-window UV object allocations in the hot window loop.
 */
const WINDOW_BAY_UV_TABLE: ReadonlyArray<{ u0: number; v0: number; u1: number; v1: number }> = Array.from(
  { length: 16 },
  (_, i) => getWindowBayUV(i),
);
const VERTICAL_SIGN_UV_TABLE: ReadonlyArray<{ u0: number; v0: number; u1: number; v1: number }> = Array.from(
  { length: 16 },
  (_, i) => getVerticalSignUV(i),
);

/* -------------------------------------------------------------------------- */
/* Sign slot selection                                                         */
/* -------------------------------------------------------------------------- */

interface ChosenSign {
  slotId: number;
  status: SignStatus;
  matchedRealPoi: boolean;
}

/**
 * True when `slotId` addresses a real, painted cell of the sign atlas. Guards
 * sign quads against NaN / out-of-range / missing descriptors so no storefront
 * sign face can ever sample an unpainted atlas gutter (a blank white quad).
 */
function isValidSignSlot(signAtlas: SignAtlas, slotId: number): boolean {
  if (!Number.isFinite(slotId)) return false;
  const id = Math.floor(slotId);
  if (id < 0 || id >= SIGN_SLOT_COUNT) return false;
  const slots = signAtlas.slots;
  if (slots && slots.length > 0) {
    if (id >= slots.length) return false;
    if (!slots[id]) return false;
  }
  return true;
}

/** Deterministic clamp into one of the 100 lit open-shop slots (`0..99`). */
function openSignSlotFallback(seed: number): number {
  const r = hash01(seed, 0x7f4a7c15);
  const n = Math.floor(r * 100) % 100;
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function chooseSignSlot(
  unit: ShopUnit | undefined,
  seed: number,
  signAtlas: SignAtlas | null,
): ChosenSign {
  if (signAtlas && unit?.sign_text) {
    const text = unit.sign_text.trim();
    if (text) {
      const slot = signAtlas.findSlotByName(text);
      if (slot && isValidSignSlot(signAtlas, slot.slotId)) {
        return { slotId: Math.floor(slot.slotId), status: slot.status, matchedRealPoi: true };
      }
    }
  }
  const r = hash01(seed, 0x9e3779b1);
  const r2 = hash01(hashU32(seed, 0x27d4eb2f), 0x85ebca6b);
  // Slots 0..99 already interleave 30 % chain : 70 % local in the atlas;
  // 100..107 are half-closed shutters, 108..115 vacant / 旺铺招租.
  if (r < 0.08) {
    return { slotId: 108 + (Math.floor(r2 * 8) % 8), status: 'vacant', matchedRealPoi: false };
  }
  if (r < 0.22) {
    return { slotId: 100 + (Math.floor(r2 * 8) % 8), status: 'half_closed', matchedRealPoi: false };
  }
  return { slotId: Math.floor(r2 * 100) % 100, status: 'open', matchedRealPoi: false };
}

/* -------------------------------------------------------------------------- */
/* Roof classification                                                         */
/* -------------------------------------------------------------------------- */

type RoofKind = 'flat' | 'gable' | 'hip' | 'shed';
type RoofBucket = 'flat' | 'tiles' | 'corrugated';

interface RoofPlan {
  kind: RoofKind;
  bucket: RoofBucket;
  color: RGB;
}

function decideRoof(
  b: BuildingRecord,
  archetype: string,
  rand: () => number,
  textured: boolean,
): RoofPlan {
  const rt = b.roof_type ?? 'unknown';
  const blueRoof = isBlueColor(b.roof_color);
  const facadeMat = (b.facade_material ?? '').toLowerCase();
  const steelHint = blueRoof || facadeMat.includes('彩钢');

  let kind: RoofKind;
  let bucket: RoofBucket;

  if (rt === 'shed' || (steelHint && (rt === 'flat' || rt === 'unknown'))) {
    kind = 'shed';
    bucket = 'corrugated';
  } else if (rt === 'pitched' || rt === 'gabled') {
    kind = 'gable';
    bucket = steelHint ? 'corrugated' : 'tiles';
  } else if (rt === 'hipped') {
    kind = 'hip';
    bucket = steelHint ? 'corrugated' : 'tiles';
  } else if (rt === 'flat') {
    kind = 'flat';
    bucket = steelHint ? 'corrugated' : 'flat';
  } else {
    // unknown roof type -> archetype-driven default
    switch (archetype) {
      case 'old_town_house':
        kind = rand() < 0.78 ? 'gable' : 'hip';
        bucket = steelHint ? 'corrugated' : 'tiles';
        break;
      case 'riverside_pavilion':
        kind = 'hip';
        bucket = steelHint ? 'corrugated' : 'tiles';
        break;
      case 'industrial_warehouse':
        if (steelHint || rand() < 0.72) {
          kind = 'shed';
          bucket = 'corrugated';
        } else {
          kind = 'flat';
          bucket = 'flat';
        }
        break;
      default:
        kind = 'flat';
        bucket = steelHint ? 'corrugated' : 'flat';
        break;
    }
  }

  // Fallback colour
  let color: RGB;
  if (isValidHexColor(b.roof_color)) {
    color = hexToRgb(b.roof_color, '#8E8A83');
    color = rgbJitter(color, rand, 0.025, 0.01);
  } else if (bucket === 'tiles') {
    const preferGrey = archetype === 'riverside_pavilion' || rand() < 0.38;
    color = hexToRgb(pickHex(preferGrey ? GREY_TILE_PALETTE : RED_TILE_PALETTE, rand));
  } else if (bucket === 'corrugated') {
    const useBlue = archetype === 'industrial_warehouse' ? rand() < 0.72 : rand() < 0.5;
    color = hexToRgb(pickHex(useBlue ? CORRUGATED_BLUE_PALETTE : CORRUGATED_GREY_PALETTE, rand));
  } else {
    color = hexToRgb(pickHex(FLAT_ROOF_PALETTE, rand));
  }
  if (textured) {
    if (bucket === 'tiles') color = boostForTexture(color, 1.2);
    else if (bucket === 'corrugated') color = boostForTexture(color, 1.1);
  }
  return { kind, bucket, color };
}

/* -------------------------------------------------------------------------- */
/* Roof builders                                                               */
/* -------------------------------------------------------------------------- */

interface RoofContext {
  ring: PlanarPoint[];
  topY: number;
  wallColor: RGB;
  plan: RoofPlan;
  rand: () => number;
  wallAcc: FastAccumulator;
  roofBucketAcc: FastAccumulator;
  /** Untextured trim bucket for rooftop accents (parapet copings, AC, tanks, solar frames). */
  trimAcc: FastAccumulator;
  /** Building archetype — tunes the rooftop add-on mix. */
  archetype: string;
  /** IR `detail_flags` (solar_water_heater / water_tank / rooftop_addon / ac_unit). */
  detailFlags: readonly string[];
  /** Hero corridor proximity (enables second stepped roof tower). */
  heroCorridor?: boolean;
  /** Synthetic stepped slab wing (`fid#w*`) — boosts rooftop equipment scale. */
  isWing?: boolean;
  /** Spawn-corridor walkup in Shot 01/02/19/22 region — medium roof-kit boost. */
  spawnWalkup?: boolean;
  /** Far-skyline highrise: contrasting bright coping, dark drip band, taller
   *  parapet, varied crown tones and pitched roof caps. */
  farSkyline?: boolean;
  /** Distance-tiered LOD tier (0 hero, 1 mid, 2 far background). */
  lodTier?: 0 | 1 | 2;
}

function computeObb(ring: readonly PlanarPoint[]): {
  ux: number;
  uz: number;
  vx: number;
  vz: number;
  minU: number;
  maxU: number;
  minV: number;
  maxV: number;
  obbArea: number;
} | null {
  const n = ring.length;
  if (n < 3) return null;
  let bestLen = 0;
  let bux = 1;
  let buz = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len > bestLen) {
      bestLen = len;
      bux = dx / len;
      buz = dz / len;
    }
  }
  if (bestLen < 1e-4) return null;
  // ensure U is the longest axis: try both edge directions projected; use edge U
  const vx = -buz;
  const vz = bux;
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const p of ring) {
    const u = p[0] * bux + p[1] * buz;
    const v = p[0] * vx + p[1] * vz;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  let obbArea = (maxU - minU) * (maxV - minV);
  // if the chosen edge is actually shorter than the footprint's extent along V,
  // swap axes to keep the ridge along the long direction
  if (maxV - minV > maxU - minU) {
    return computeObbSwapped(ring, bux, buz);
  }
  if (!(obbArea > 0)) obbArea = 1;
  return { ux: bux, uz: buz, vx, vz, minU, maxU, minV, maxV, obbArea };
}

function computeObbSwapped(
  ring: readonly PlanarPoint[],
  ux: number,
  uz: number,
): ReturnType<typeof computeObb> {
  // Rotate the orthonormal basis 90 degrees: new U = old V = (-uz, ux),
  // new V = -old U = (-ux, -uz). The two axes MUST stay perpendicular —
  // sharing a direction with old V would collapse the OBB onto a line.
  const nux = -uz;
  const nuz = ux;
  const nvx = -ux;
  const nvz = -uz;
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const p of ring) {
    const u = p[0] * nux + p[1] * nuz;
    const v = p[0] * nvx + p[1] * nvz;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const obbArea = Math.max(1, (maxU - minU) * (maxV - minV));
  return { ux: nux, uz: nuz, vx: nvx, vz: nvz, minU, maxU, minV, maxV, obbArea };
}

/** Max metres a roof vertex may extend past its building's footprint AABB. */
const ROOF_SANITY_MARGIN_M = 3.0;
/** Targeted eave overhang budget for oriented gable / shed roofs. */
const EAVE_MAX_OVERHANG_M = 1.5;

interface RoofBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function computeRingBounds(ring: readonly PlanarPoint[]): RoofBounds | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of ring) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return null;
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minZ) minZ = p[1];
    if (p[1] > maxZ) maxZ = p[1];
  }
  if (!(maxX >= minX && maxZ >= minZ)) return null;
  return { minX, maxX, minZ, maxZ };
}

/** True when every vertex appended since `startPos` is finite and inside bounds. */
function appendedVerticesWithinBounds(
  acc: FastAccumulator,
  startVertex: number,
  bounds: RoofBounds,
  margin: number,
): boolean {
  const pos = acc.positions;
  const end = acc.vertexCount * 3;
  const loX = bounds.minX - margin;
  const hiX = bounds.maxX + margin;
  const loZ = bounds.minZ - margin;
  const hiZ = bounds.maxZ + margin;
  for (let i = startVertex * 3; i < end; i += 3) {
    const x = pos[i]!;
    const y = pos[i + 1]!;
    const z = pos[i + 2]!;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
    if (x < loX || x > hiX || z < loZ || z > hiZ) return false;
  }
  return true;
}

function truncateAccumulator(acc: FastAccumulator, vCount: number, iCount: number): void {
  acc.truncate(vCount, iCount);
}

/**
 * Builds a roof for one building. Any stray vertex (outside the footprint AABB
 * expanded by `ROOF_SANITY_MARGIN_M`) rolls the roof back to a plain flat slab
 * so a malformed footprint or roof math regression can never produce giant
 * polygons spanning across the city.
 */
function appendRoof(ctx: RoofContext): 'flat' | 'gable' | 'hip' | 'shed' {
  const { ring, topY, plan, wallAcc, roofBucketAcc } = ctx;
  const bounds = computeRingBounds(ring);
  if (!bounds) {
    // Footprint is degenerate; add the up-facing slab directly (sanitised ring
    // vertices are guaranteed finite, so this is always safe).
    appendHorizontalPolygonFast(roofBucketAcc, ring, [], topY + 0.02, plan.color, 1);
    return 'flat';
  }
  const roofPos0 = roofBucketAcc.vertexCount;
  const roofIdx0 = roofBucketAcc.indexCount;
  const wallPos0 = wallAcc.vertexCount;
  const wallIdx0 = wallAcc.indexCount;
  const trimPos0 = ctx.trimAcc.vertexCount;
  const trimIdx0 = ctx.trimAcc.indexCount;

  const kind = appendRoofGeometry(ctx);

  const safe =
    appendedVerticesWithinBounds(roofBucketAcc, roofPos0, bounds, ROOF_SANITY_MARGIN_M) &&
    appendedVerticesWithinBounds(wallAcc, wallPos0, bounds, ROOF_SANITY_MARGIN_M) &&
    appendedVerticesWithinBounds(ctx.trimAcc, trimPos0, bounds, ROOF_SANITY_MARGIN_M);
  if (safe) return kind;

  // Roll back the offending roof + gable-wall geometry, then fall back to a
  // flat slab that lies exactly on the footprint.
  truncateAccumulator(roofBucketAcc, roofPos0, roofIdx0);
  truncateAccumulator(wallAcc, wallPos0, wallIdx0);
  truncateAccumulator(ctx.trimAcc, trimPos0, trimIdx0);
  appendHorizontalPolygonFast(roofBucketAcc, ring, [], topY + 0.02, plan.color, 1);
  return 'flat';
}

function appendRoofGeometry(ctx: RoofContext): 'flat' | 'gable' | 'hip' | 'shed' {
  const { ring, topY, wallColor, plan, rand, wallAcc } = ctx;
  const trimAcc = ctx.trimAcc;
  const roofAcc = ctx.roofBucketAcc;
  const roofColor = plan.color;
  const n = ring.length;

  if (plan.kind === 'hip') {
    // Inset polygon hip roof — robust for arbitrary footprints
    const centroid = polygonCentroid(ring);
    let avgR = 0;
    for (const p of ring) avgR += Math.hypot(p[0] - centroid[0], p[1] - centroid[1]);
    avgR /= Math.max(1, n);
    const rise = clamp(avgR * 0.42, 0.9, 3.0);
    const ridgeY = topY + rise;
    const eaveY = topY + 0.01;
    const inner = ring.map((p): PlanarPoint => [lerp(p[0], centroid[0], 0.42), lerp(p[1], centroid[1], 0.42)]);
    let uAcc = 0;
    for (let i = 0; i < n; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % n]!;
      const ai = inner[i]!;
      const bi = inner[(i + 1) % n]!;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const slope = Math.hypot(ai[0] - a[0], ai[1] - a[1], rise);
      roofAcc.addQuad(
        [a[0], eaveY, a[1]],
        [b[0], eaveY, b[1]],
        [bi[0], ridgeY, bi[1]],
        [ai[0], ridgeY, ai[1]],
        roofColor,
        [
          [uAcc, 0],
          [uAcc + len, 0],
          [uAcc + len, slope],
          [uAcc, slope],
        ],
        [0, 1, 0],
      );
      uAcc += len;
    }
    // cap the inner ring
    appendHorizontalPolygonFast(roofAcc, inner, [], ridgeY, roofColor, 1);
    return 'hip';
  }

  if (plan.kind === 'flat') {
    // Roof slab
    appendHorizontalPolygonFast(roofAcc, ring, [], topY + 0.02, roofColor, 1);
    // Crisp parapet rim (女儿墙): textured outer wall face + light concrete
    // coping cap + shaded inner reveal face. Coping and reveal live in the
    // untextured trim bucket so the rim stays crisp concrete from aerial views
    // regardless of the roof material.
    const farCrown = ctx.farSkyline === true;
    const walkupRim = ctx.spawnWalkup === true && !farCrown;
    const copingColor = farCrown
      ? rgbMix(rgbScale(wallColor, 0.7), [0.95, 0.93, 0.87], 0.84)
      : walkupRim
        ? rgbMix(rgbScale(wallColor, 0.72), [0.94, 0.92, 0.86], 0.74)
        : rgbMix(rgbScale(wallColor, 0.82), [0.9, 0.88, 0.82], 0.68);
    const revealColor = rgbScale(wallColor, farCrown ? 0.5 : 0.68);
    const paraH = ctx.isWing ? 0.72 : ctx.spawnWalkup ? 0.72 : farCrown ? 0.92 : 0.62;
    const copingW = ctx.isWing ? 0.36 : ctx.spawnWalkup ? 0.42 : farCrown ? 0.46 : 0.32;
    for (let i = 0; i < n; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % n]!;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      if (len < 1e-4) continue;
      const ux = dx / len;
      const uz = dz / len;
      const frame: EdgeFrame = { ox: a[0], oz: a[1], dx: ux, dz: uz, nx: uz, nz: -ux, length: len };
      const outY0 = topY;
      const outY1 = topY + paraH;
      // outer face (wall texture, no extra AO)
      wallAcc.addQuad(
        edgePoint(frame, 0, 0, outY0),
        edgePoint(frame, len, 0, outY0),
        edgePoint(frame, len, 0, outY1),
        edgePoint(frame, 0, 0, outY1),
        wallColor,
        [
          [0, topY * WALL_UV_SCALE],
          [len * WALL_UV_SCALE, topY * WALL_UV_SCALE],
          [len * WALL_UV_SCALE, outY1 * WALL_UV_SCALE],
          [0, outY1 * WALL_UV_SCALE],
        ],
        [frame.nx, 0, frame.nz],
      );
      // bright concrete coping cap (inwards copingW)
      trimAcc.addQuad(
        edgePoint(frame, 0, 0, outY1),
        edgePoint(frame, len, 0, outY1),
        edgePoint(frame, len, -copingW, outY1),
        edgePoint(frame, 0, -copingW, outY1),
        copingColor,
        [
          [0, 0],
          [len, 0],
          [len, copingW],
          [0, copingW],
        ],
        [0, 1, 0],
      );
      if (ctx.lodTier === 2) continue;
      // shaded inner reveal face dropping to the roof slab (gives the rim depth)
      trimAcc.addQuad(
        edgePoint(frame, 0, -copingW, topY + 0.02),
        edgePoint(frame, len, -copingW, topY + 0.02),
        edgePoint(frame, len, -copingW, outY1),
        edgePoint(frame, 0, -copingW, outY1),
        revealColor,
        undefined,
        [-frame.nx, 0, -frame.nz],
      );
      // crisp outer parapet lip / moulded drip band protruding 6 cm so the
      // roofline reads as an articulated architectural parapet from the air
      trimAcc.addQuad(
        edgePoint(frame, 0, 0.06, outY1 - 0.12),
        edgePoint(frame, len, 0.06, outY1 - 0.12),
        edgePoint(frame, len, 0.06, outY1 + 0.02),
        edgePoint(frame, 0, 0.06, outY1 + 0.02),
        rgbScale(copingColor, 1.06),
        undefined,
        [frame.nx, 0, frame.nz],
      );
      if (farCrown) {
        // Far-skyline highrise: dark drip shadow band under the bright coping
        // + a second stepped crown band so tower rims read crisply.
        addWallQuadFlat(trimAcc, frame, 0, len, outY1 - 0.38, outY1 - 0.14, 0.034, rgbScale(wallColor, 0.48));
        addWallQuadFlat(trimAcc, frame, 0, len, outY1 - 0.56, outY1 - 0.38, 0.07, rgbScale(copingColor, 0.86));
      } else if (walkupRim) {
        // Walkup: dark reveal line under the light-stone coping so the rim
        // pops against the flat slab from Shot 22 aerial views.
        addWallQuadFlat(trimAcc, frame, 0, len, outY1 - 0.26, outY1 - 0.1, 0.034, rgbScale(wallColor, 0.54));
      }
    }
    // Rooftop stairwell penthouses / solar heaters / AC units / water tanks
    appendRooftopAddons(ctx, rand);
    return 'flat';
  }

  // Gable / shed via oriented bounding box
  const obb = computeObb(ring);
  if (!obb) {
    // degenerate: fall back to a flat slab
    appendHorizontalPolygonFast(roofAcc, ring, [], topY + 0.02, roofColor, 1);
    return 'flat';
  }
  const { ux, uz, vx, vz, minU, maxU, minV, maxV, obbArea } = obb;
  const area = Math.abs(polygonSignedArea(ring));
  const rectangularity = area / obbArea;
  const L = maxU - minU;
  const W = maxV - minV;
  const world = (u: number, v: number, y: number): Vec3 => [u * ux + v * vx, y, u * uz + v * vz];

  // An oriented roof box on a rotated footprint can poke its corners past the
  // axis-aligned footprint AABB. Only use the OBB roof when the expanded
  // rectangle stays within the eave overhang budget; otherwise fall through
  // to the inset hip roof that follows the ring exactly.
  const ringBounds = computeRingBounds(ring);
  const obbRectFitsFootprint = (overhang: number): boolean => {
    if (!ringBounds) return false;
    const loX = ringBounds.minX - EAVE_MAX_OVERHANG_M;
    const hiX = ringBounds.maxX + EAVE_MAX_OVERHANG_M;
    const loZ = ringBounds.minZ - EAVE_MAX_OVERHANG_M;
    const hiZ = ringBounds.maxZ + EAVE_MAX_OVERHANG_M;
    for (const u of [minU - overhang, maxU + overhang]) {
      for (const v of [minV - overhang, maxV + overhang]) {
        const x = u * ux + v * vx;
        const z = u * uz + v * vz;
        if (x < loX || x > hiX || z < loZ || z > hiZ) return false;
      }
    }
    return true;
  };

  if (plan.kind === 'gable' && rectangularity > 0.58 && obbRectFitsFootprint(0.3)) {
    const O = 0.3;
    const eaveY = topY + 0.04;
    const rise = clamp(W * 0.27, 0.85, 3.4);
    const ridgeY = eaveY + rise;
    const halfW = W * 0.5 + O;
    const slopeLen = Math.hypot(halfW, rise);
    // OBB coordinates are raw world projections (p · u, p · v), so the ridge
    // sits at the midpoint of [minV, maxV] — NOT at v = 0 (which is the world
    // origin projected on the V axis, hundreds of metres away).
    const midV = (minV + maxV) * 0.5;
    // +v slope
    roofAcc.addQuad(
      world(minU - O, maxV + O, eaveY),
      world(maxU + O, maxV + O, eaveY),
      world(maxU + O, midV, ridgeY),
      world(minU - O, midV, ridgeY),
      roofColor,
      [
        [minU - O, 0],
        [maxU + O, 0],
        [maxU + O, slopeLen],
        [minU - O, slopeLen],
      ],
      [0, 1, 0],
    );
    // -v slope
    roofAcc.addQuad(
      world(minU - O, minV - O, eaveY),
      world(maxU + O, minV - O, eaveY),
      world(maxU + O, midV, ridgeY),
      world(minU - O, midV, ridgeY),
      roofColor,
      [
        [minU - O, 0],
        [maxU + O, 0],
        [maxU + O, slopeLen],
        [minU - O, slopeLen],
      ],
      [0, 1, 0],
    );
    // Gable end triangles (wall colour)
    const yG0 = topY;
    const yG1 = ridgeY;
    wallAcc.addTriangle(
      world(minU, minV, yG0),
      world(minU, maxV, yG0),
      world(minU, midV, yG1),
      wallColor,
      [-ux, 0, -uz],
      [
        [minV * WALL_UV_SCALE, yG0 * WALL_UV_SCALE],
        [maxV * WALL_UV_SCALE, yG0 * WALL_UV_SCALE],
        [midV * WALL_UV_SCALE, yG1 * WALL_UV_SCALE],
      ],
    );
    wallAcc.addTriangle(
      world(maxU, minV, yG0),
      world(maxU, maxV, yG0),
      world(maxU, midV, yG1),
      wallColor,
      [ux, 0, uz],
      [
        [minV * WALL_UV_SCALE, yG0 * WALL_UV_SCALE],
        [maxV * WALL_UV_SCALE, yG0 * WALL_UV_SCALE],
        [midV * WALL_UV_SCALE, yG1 * WALL_UV_SCALE],
      ],
    );
    return 'gable';
  }

  if (plan.kind === 'shed' && rectangularity > 0.5 && obbRectFitsFootprint(0.25)) {
    const O = 0.25;
    const lowY = topY + 0.04;
    const rise = clamp(W * 0.17, 0.65, 2.2);
    const highY = lowY + rise;
    const slopeLen = Math.hypot(W + O * 2, rise);
    roofAcc.addQuad(
      world(minU - O, minV - O, lowY),
      world(maxU + O, minV - O, lowY),
      world(maxU + O, maxV + O, highY),
      world(minU - O, maxV + O, highY),
      roofColor,
      [
        [minU - O, 0],
        [maxU + O, 0],
        [maxU + O, slopeLen],
        [minU - O, slopeLen],
      ],
      [0, 1, 0],
    );
    // end triangles + high-side clerestory wall
    wallAcc.addTriangle(
      world(minU, minV, topY),
      world(minU, maxV, topY),
      world(minU, maxV, highY),
      wallColor,
      [-ux, 0, -uz],
      [
        [minV * WALL_UV_SCALE, topY * WALL_UV_SCALE],
        [maxV * WALL_UV_SCALE, topY * WALL_UV_SCALE],
        [maxV * WALL_UV_SCALE, highY * WALL_UV_SCALE],
      ],
    );
    wallAcc.addTriangle(
      world(maxU, minV, topY),
      world(maxU, maxV, topY),
      world(maxU, maxV, highY),
      wallColor,
      [ux, 0, uz],
      [
        [minV * WALL_UV_SCALE, topY * WALL_UV_SCALE],
        [maxV * WALL_UV_SCALE, topY * WALL_UV_SCALE],
        [maxV * WALL_UV_SCALE, highY * WALL_UV_SCALE],
      ],
    );
    wallAcc.addQuad(
      world(minU, maxV, topY),
      world(maxU, maxV, topY),
      world(maxU, maxV, highY),
      world(minU, maxV, highY),
      wallColor,
      [
        [minU * WALL_UV_SCALE, topY * WALL_UV_SCALE],
        [maxU * WALL_UV_SCALE, topY * WALL_UV_SCALE],
        [maxU * WALL_UV_SCALE, highY * WALL_UV_SCALE],
        [minU * WALL_UV_SCALE, highY * WALL_UV_SCALE],
      ],
      [vx, 0, vz],
    );
    return 'shed';
  }

  // Fallback: hip inset (also covers non-rectangular gable/shed footprints)
  const centroid = polygonCentroid(ring);
  let avgR = 0;
  for (const p of ring) avgR += Math.hypot(p[0] - centroid[0], p[1] - centroid[1]);
  avgR /= Math.max(1, n);
  const rise = clamp(avgR * 0.42, 0.9, 3.0);
  const ridgeY = topY + rise;
  const eaveY = topY + 0.01;
  const inner = ring.map((p): PlanarPoint => [lerp(p[0], centroid[0], 0.42), lerp(p[1], centroid[1], 0.42)]);
  let uAcc = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const ai = inner[i]!;
    const bi = inner[(i + 1) % n]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const slope = Math.hypot(ai[0] - a[0], ai[1] - a[1], rise);
    roofAcc.addQuad(
      [a[0], eaveY, a[1]],
      [b[0], eaveY, b[1]],
      [bi[0], ridgeY, bi[1]],
      [ai[0], ridgeY, ai[1]],
      roofColor,
      [
        [uAcc, 0],
        [uAcc + len, 0],
        [uAcc + len, slope],
        [uAcc, slope],
      ],
      [0, 1, 0],
    );
    uAcc += len;
  }
  appendHorizontalPolygonFast(roofAcc, inner, [], ridgeY, roofColor, 1);
  void L;
  return 'hip';
}

/** Axis-aligned frame along +x for a rectangle with corner (ox, oz) and depth `d`. */
function frame0Of(ox: number, oz: number, d: number): EdgeFrame {
  return { ox, oz, dx: 1, dz: 0, nx: 0, nz: 1, length: d };
}

function appendRooftopAddons(ctx: RoofContext, rand: () => number): void {
  const { ring, topY, wallColor, trimAcc, archetype, detailFlags, isWing } = ctx;
  const wingBoost = isWing === true;
  const spawnBoost = ctx.spawnWalkup === true && !wingBoost;
  const farCrown = ctx.farSkyline === true;
  const roofKit = spawnBoost;
  const lodFar = ctx.lodTier === 2;
  const lodHero = ctx.lodTier === 0;
  const farLite = lodFar && !spawnBoost && !wingBoost;
  const bounds = computeRingBounds(ring);
  if (!bounds) return;
  const width = bounds.maxX - bounds.minX;
  const depth = bounds.maxZ - bounds.minZ;
  if (width < 3.6 || depth < 3.6) return;
  const centroid = polygonCentroid(ring);
  const hasFlag = (flag: string): boolean => detailFlags.includes(flag);

  // Rectangular footprints (~80 % of IR buildings, usually rotated) skip the
  // 9-point point-in-ring test in `place()` — an oriented-box test is exact.
  const rectObb = ring.length === 4 ? computeObb(ring) : null;
  let rectRing = false;
  if (rectObb) {
    let area2 = 0;
    for (let i = 0; i < 4; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % 4]!;
      area2 += a[0] * b[1] - b[0] * a[1];
    }
    rectRing = Math.abs(area2 * 0.5) / rectObb.obbArea > 0.96;
  }

  // Non-overlapping placement inside the actual roof polygon (not just the
  // bounding box, so L-shaped roofs never get add-ons hanging over a notch).
  const placed: Array<{ x: number; z: number; r: number }> = [];
  const staysInside = (
    cx: number,
    cz: number,
    halfW: number,
    halfD: number,
    margin: number,
  ): boolean => {
    const x0 = cx - halfW - margin;
    const x1 = cx + halfW + margin;
    const z0 = cz - halfD - margin;
    const z1 = cz + halfD + margin;
    if (rectRing && rectObb) {
      const { ux, uz, vx, vz, minU, maxU, minV, maxV } = rectObb;
      const eps = 0.02;
      const uA = x0 * ux + z0 * uz;
      const uB = x1 * ux + z0 * uz;
      const uC = x1 * ux + z1 * uz;
      const uD = x0 * ux + z1 * uz;
      const vA = x0 * vx + z0 * vz;
      const vB = x1 * vx + z0 * vz;
      const vC = x1 * vx + z1 * vz;
      const vD = x0 * vx + z1 * vz;
      const uMin = Math.min(uA, uB, uC, uD);
      const uMax = Math.max(uA, uB, uC, uD);
      const vMin = Math.min(vA, vB, vC, vD);
      const vMax = Math.max(vA, vB, vC, vD);
      return uMin >= minU + eps && uMax <= maxU - eps && vMin >= minV + eps && vMax <= maxV - eps;
    }
    return (
      pointInRing(cx, cz, ring) &&
      pointInRing(x0, z0, ring) &&
      pointInRing(x1, z0, ring) &&
      pointInRing(x1, z1, ring) &&
      pointInRing(x0, z1, ring) &&
      pointInRing((x0 + x1) * 0.5, z0, ring) &&
      pointInRing((x0 + x1) * 0.5, z1, ring) &&
      pointInRing(x0, (z0 + z1) * 0.5, ring) &&
      pointInRing(x1, (z0 + z1) * 0.5, ring)
    );
  };
  const place = (w: number, d: number, pad = 0.32): { cx: number; cz: number } | null => {
    const spanX = Math.max(0, width - w - 1.2);
    const spanZ = Math.max(0, depth - d - 1.2);
    const radius = Math.hypot(w, d) * 0.5;
    const minCx = bounds.minX + w * 0.5 + 0.6;
    const maxCx = bounds.maxX - w * 0.5 - 0.6;
    const minCz = bounds.minZ + d * 0.5 + 0.6;
    const maxCz = bounds.maxZ - d * 0.5 - 0.6;
    if (minCx > maxCx || minCz > maxCz) return null;
    for (let attempt = 0; attempt < 6; attempt++) {
      const cx = clamp(centroid[0] + (rand() - 0.5) * spanX, minCx, maxCx);
      const cz = clamp(centroid[1] + (rand() - 0.5) * spanZ, minCz, maxCz);
      if (!staysInside(cx, cz, w * 0.5, d * 0.5, pad)) continue;
      let overlaps = false;
      for (const p of placed) {
        if (Math.hypot(cx - p.x, cz - p.z) < radius + p.r + 0.35) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;
      placed.push({ x: cx, z: cz, r: radius });
      return { cx, cz };
    }
    return null;
  };

  /* ---- Stairwell / elevator machine-room penthouses ---- */
  // Large flat roofs (long residential slabs) get a second, taller stair /
  // roof-pavilion tower so distant rooflines step and vary in height.
  const penthouseChance = wingBoost ? 0.97 : spawnBoost ? 0.95 : farCrown ? 0.84 : hasFlag('rooftop_addon') ? 0.9 : 0.68;
  const largeRoof =
    wingBoost ||
    (spawnBoost && (width >= 10 || depth >= 10)) ||
    (farCrown && width * depth >= 260) ||
    (ctx.heroCorridor === true && (width * depth >= 150 || width >= 13 || depth >= 13));
  const towerLevels = largeRoof ? 2 : 1;
  for (let towerIdx = 0; towerIdx < towerLevels; towerIdx++) {
    if (!(topY >= 5.5 && width >= 5.0 && depth >= 4.6)) break;
    const towerChance = towerIdx === 0 ? penthouseChance : wingBoost || spawnBoost ? 0.86 : farCrown ? 0.66 : 0.62;
    if (rand() >= towerChance) continue;
    const sx = wingBoost
      ? clamp(width * (towerIdx === 0 ? 0.36 : 0.3), 3.6, towerIdx === 0 ? 5.6 : 4.8)
      : spawnBoost
        ? clamp(width * (towerIdx === 0 ? 0.28 : 0.24), 2.4, towerIdx === 0 ? 3.9 : 3.3)
        : farCrown
          ? clamp(width * (towerIdx === 0 ? 0.26 : 0.22), 2.6, towerIdx === 0 ? 4.4 : 3.6)
          : clamp(width * (towerIdx === 0 ? 0.24 : 0.2), 1.8, towerIdx === 0 ? 3.2 : 2.8);
    const sz = wingBoost
      ? clamp(depth * 0.36, 3.2, towerIdx === 0 ? 4.6 : 3.8)
      : spawnBoost
        ? clamp(depth * 0.27, 2.2, towerIdx === 0 ? 3.3 : 2.8)
        : farCrown
          ? clamp(depth * 0.25, 2.4, towerIdx === 0 ? 3.6 : 3.0)
          : clamp(depth * 0.22, 1.7, towerIdx === 0 ? 2.8 : 2.5);
    const spot = place(sx, sz, 0.38);
    if (!spot) continue;
    {
      const frame: EdgeFrame = {
        ox: spot.cx - sx * 0.5,
        oz: spot.cz - sz * 0.5,
        dx: 1,
        dz: 0,
        nx: 0,
        nz: 1,
        length: 0,
      };
      const wallTint = wingBoost
        ? rgbMix(rgbScale(wallColor, 0.98), hexToRgb('#EFE8D8', '#EFE8D8'), 0.32)
        : rgbScale(wallColor, 0.94);
      const pentBase = topY + 0.02;
      const pentH = wingBoost
        ? towerIdx === 0
          ? 5.0 + rand() * 0.8
          : 6.4 + rand() * 0.8
        : spawnBoost
          ? towerIdx === 0
            ? 3.3 + rand() * 0.5
            : 4.0 + rand() * 0.6
          : farCrown
            ? towerIdx === 0
              ? 3.0 + rand() * 0.6
              : 3.8 + rand() * 0.6
            : towerIdx === 0
              ? 2.55 + rand() * 0.5
              : 3.05 + rand() * 0.45;
      appendFrameBoxUV(ctx.wallAcc, frame, 0, sx, 0, sz, pentBase, pentBase + pentH, wallTint, {
        bottomColor: wallTint,
        topColor: wallTint,
        skipBottom: true,
        uvScale: WALL_UV_SCALE,
      });
      // Overhanging concrete roof cap — crisp light rim against the flat slab.
      const capColor = rgbMix(rgbScale(wallColor, 0.82), [0.9, 0.88, 0.82], 0.48);
      const capOver = wingBoost ? 0.24 : 0.16;
      if (!farLite) {
        addFrameBoxFast(
          trimAcc,
          frame,
          -capOver,
          sx + capOver,
          -capOver,
          sz + capOver,
          pentBase + pentH,
          pentBase + pentH + (wingBoost ? 0.2 : 0.15),
          capColor,
          {
            bottomColor: rgbScale(capColor, 0.68),
            topColor: rgbScale(capColor, 1.05),
            skipInner: true,
          },
        );
      }
      // Steel stairwell door on the +z face.
      const doorColor = hexToRgb('#474C4F', '#474C4F');
      const dS0 = sx * 0.5 - 0.42;
      const dS1 = sx * 0.5 + 0.42;
      if (!farLite) {
        trimAcc.addQuad(
          edgePoint(frame, dS0, sz + 0.012, pentBase + 0.02),
          edgePoint(frame, dS1, sz + 0.012, pentBase + 0.02),
          edgePoint(frame, dS1, sz + 0.012, pentBase + 2.04),
          edgePoint(frame, dS0, sz + 0.012, pentBase + 2.04),
          doorColor,
          undefined,
          [0, 0, 1],
        );
      }
      if (roofKit) {
        // Recessed dark door frame + pale lintel / threshold and a small
        // dark-revealed side window with a light stone sill.
        const trimCol = rgbMix(capColor, [0.95, 0.93, 0.87], 0.55);
        const recessC = hexToRgb('#2C3134', '#2C3134');
        addWallQuadFlat(trimAcc, frame, dS0 - 0.08, dS1 + 0.08, pentBase + 0.02, pentBase + 2.14, sz + 0.006, recessC);
        addWallQuadFlat(trimAcc, frame, dS0 - 0.12, dS1 + 0.12, pentBase + 2.14, pentBase + 2.24, sz + 0.03, trimCol);
        addWallQuadFlat(trimAcc, frame, dS0 - 0.12, dS1 + 0.12, pentBase + 0.02, pentBase + 0.1, sz + 0.03, rgbScale(trimCol, 0.82));
        if (sz >= 1.8) {
          const sideF: EdgeFrame = {
            ox: spot.cx + sx * 0.5,
            oz: spot.cz - sz * 0.5,
            dx: 0,
            dz: 1,
            nx: 1,
            nz: 0,
            length: sz,
          };
          const ws0 = sz * 0.5 - 0.36;
          const ws1 = sz * 0.5 + 0.36;
          addWallQuadFlat(trimAcc, sideF, ws0 - 0.07, ws1 + 0.07, pentBase + 0.92, pentBase + 1.84, 0.012, recessC);
          addWallQuadFlat(trimAcc, sideF, ws0, ws1, pentBase + 1.02, pentBase + 1.74, 0.018, rgbMix(hexToRgb('#3C4F5A', '#3C4F5A'), [0.5, 0.55, 0.6], 0.35));
          addWallQuadFlat(trimAcc, sideF, ws0 - 0.1, ws1 + 0.1, pentBase + 0.86, pentBase + 0.94, 0.036, trimCol);
        }
      }
    }
  }

  /* ---- Courtyard pitched / hipped roof caps (warm-grey / terracotta) ---- */
  const capChance = wingBoost ? 0 : spawnBoost ? 0.42 : farCrown ? 0.3 : 0;
  if (topY >= 5 && width >= 5.2 && depth >= 4.4 && rand() < capChance) {
    const cw = spawnBoost ? clamp(width * 0.34, 2.4, 3.8) : clamp(width * 0.3, 3.2, 5.2);
    const cd = spawnBoost ? clamp(depth * 0.3, 2.0, 3.0) : clamp(depth * 0.26, 2.6, 4.0);
    const spot = place(cw, cd, 0.34);
    if (spot) {
      const tileCols = ['#9E5B45', '#A8674E', '#8F8577', '#7C7A74', '#B06A4E', '#8A8274'];
      const tileIdx = Math.floor(rand() * tileCols.length) % tileCols.length;
      const tileCol = rgbJitter(hexToRgb(tileCols[tileIdx]!, '#8A8274'), rand, 0.04, 0.015);
      const capWallTint = rgbMix(rgbScale(wallColor, 0.96), hexToRgb('#E8DFCF', '#E8DFCF'), 0.3);
      const eaveY = topY + (spawnBoost ? 0.5 : 0.6);
      const cx = spot.cx;
      const cz = spot.cz;
      const plinthFrame: EdgeFrame = {
        ox: cx - cw * 0.5,
        oz: cz - cd * 0.5,
        dx: 1,
        dz: 0,
        nx: 0,
        nz: 1,
        length: 0,
      };
      addFrameBoxFast(trimAcc, plinthFrame, 0, cw, 0, cd, topY + 0.02, eaveY, capWallTint, {
        skipBottom: true,
        topColor: rgbScale(capWallTint, 0.78),
        bottomColor: rgbScale(capWallTint, 0.7),
      });
      const hw = cw * 0.5;
      const hd = cd * 0.5;
      const rh = Math.max(0.12, hw - hd * 0.95);
      const ridgeY = eaveY + Math.min(1.35, Math.max(0.55, cd * 0.32));
      const endCol = rgbScale(tileCol, 0.82);
      trimAcc.addQuad([cx - hw, eaveY, cz + hd], [cx + hw, eaveY, cz + hd], [cx + rh, ridgeY, cz], [cx - rh, ridgeY, cz], tileCol, undefined, [0, 0.55, 0.83]);
      trimAcc.addQuad([cx - hw, eaveY, cz - hd], [cx + hw, eaveY, cz - hd], [cx + rh, ridgeY, cz], [cx - rh, ridgeY, cz], tileCol, undefined, [0, 0.55, -0.83]);
      trimAcc.addTriangle([cx + hw, eaveY, cz - hd], [cx + hw, eaveY, cz + hd], [cx + rh, ridgeY, cz], endCol, [0.85, 0.4, 0]);
      trimAcc.addTriangle([cx - hw, eaveY, cz - hd], [cx - hw, eaveY, cz + hd], [cx - rh, ridgeY, cz], endCol, [-0.85, 0.4, 0]);
      // dark eave fascia strips front + back so the cap reads crisply from above
      addWallQuadFlat(trimAcc, plinthFrame, 0, cw, eaveY - 0.13, eaveY, cd + 0.025, rgbScale(endCol, 0.82));
      const backFrame: EdgeFrame = {
        ox: cx + cw * 0.5,
        oz: cz - cd * 0.5,
        dx: -1,
        dz: 0,
        nx: 0,
        nz: -1,
        length: 0,
      };
      addWallQuadFlat(trimAcc, backFrame, 0, cw, eaveY - 0.13, eaveY, 0.025, rgbScale(endCol, 0.78));
    }
  }

  /* ---- Solar water heaters (tilted evacuated-tube panel + tank on legs) ---- */
  const heroWalkup = ctx.heroCorridor === true && archetype === 'old_town_house' && topY >= 9;
  const solarChance = wingBoost
    ? 0.96
    : spawnBoost
      ? 0.92
      : farCrown
        ? 0.62
        : hasFlag('solar_water_heater')
          ? 0.86
          : heroWalkup
            ? 0.84
            : 0.56;
  if (topY >= 4.5 && width >= 4.0 && depth >= 3.4 && rand() < solarChance) {
    const count = wingBoost
      ? width > 12
        ? 3
        : 2
      : (spawnBoost && width > 11 && rand() < 0.32) ||
          (hasFlag('solar_water_heater') && width > 8.5 && rand() < 0.62) ||
          (heroWalkup && width > 7 && rand() < 0.68) ||
          (spawnBoost && width > 6 && rand() < 0.8) ||
          (farCrown && width > 8.5 && rand() < 0.55)
        ? 2
        : 1;
    const panelColor = rgbJitter(hexToRgb('#1E3248', '#1E3248'), rand, 0.05, 0.02);
    const tankColor = rgbJitter(hexToRgb('#D4D8DA', '#D4D8DA'), rand, 0.03, 0.01);
    const legColor = hexToRgb('#6C7174', '#6C7174');
    for (let h = 0; h < count; h++) {
      const w = wingBoost ? 2.5 : 2.0;
      const d = wingBoost ? 1.5 : 1.24;
      const spot = place(w + 0.24, d + 0.24, 0.3);
      if (!spot) break;
      // Slight random yaw so neighbouring heaters do not all align.
      const angle = (rand() - 0.5) * 0.55 + (rand() < 0.5 ? 0 : Math.PI);
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const ux = w * 0.5;
      const vz = d * 0.5;
      const yLow = topY + (wingBoost ? 0.72 : 0.34);
      const yHigh = topY + (wingBoost ? 2.7 : 1.08);
      // Tilted collector panel: low edge on +v (south), high edge on -v (north).
      trimAcc.addQuad(
        [spot.cx - ux * cos - vz * sin, yLow, spot.cz - ux * sin + vz * cos],
        [spot.cx + ux * cos - vz * sin, yLow, spot.cz + ux * sin + vz * cos],
        [spot.cx + ux * cos + vz * sin, yHigh, spot.cz + ux * sin - vz * cos],
        [spot.cx - ux * cos + vz * sin, yHigh, spot.cz - ux * sin - vz * cos],
        panelColor,
        [
          [0, 0],
          [w, 0],
          [w, d * 1.25],
          [0, d * 1.25],
        ],
        [0, 0.65, 0.75],
      );
      // Bright cobalt vacuum-tube highlight stripe across the collector panel
      // (reads as glass tubes along the slope from aerial views).
      {
        const tHi0 = 0.22;
        const tHi1 = 0.36;
        const c0x = spot.cx - ux * cos - vz * sin;
        const c0z = spot.cz - ux * sin + vz * cos;
        const c1x = spot.cx + ux * cos - vz * sin;
        const c1z = spot.cz + ux * sin + vz * cos;
        const sHi0 = 0.26;
        const sHi1 = 0.42;
        // interpolate along the slope (low -> high) at two s fractions
        const ax0 = c0x + (spot.cx - ux * cos + vz * sin - c0x) * sHi0;
        const az0 = c0z + (spot.cz - ux * sin - vz * cos - c0z) * sHi0;
        const bx0 = c1x + (spot.cx + ux * cos + vz * sin - c1x) * sHi0;
        const bz0 = c1z + (spot.cz + ux * sin - vz * cos - c1z) * sHi0;
        const ax1 = c0x + (spot.cx - ux * cos + vz * sin - c0x) * 0.62;
        const az1 = c0z + (spot.cz - ux * sin - vz * cos - c0z) * 0.62;
        const bx1 = c1x + (spot.cx + ux * cos + vz * sin - c1x) * 0.62;
        const bz1 = c1z + (spot.cz + ux * sin - vz * cos - c1z) * 0.62;
        const yHi0 = yLow + (yHigh - yLow) * sHi0;
        const yHi1 = yLow + (yHigh - yLow) * 0.62;
        trimAcc.addQuad(
          [ax0, yHi0, az0],
          [bx0, yHi0, bz0],
          [bx1, yHi1, bz1],
          [ax1, yHi1, az1],
          rgbMix(panelColor, [0.22, 0.46, 0.86], 0.58),
          undefined,
          [0, 0.65, 0.75],
        );
        void tHi0;
        void tHi1;
      }
      // Local frame for the insulated tank box + support legs (u = tangent, v = normal).
      const tankFrame: EdgeFrame = {
        ox: spot.cx + (-ux - 0.08) * cos - (-vz - 0.16) * sin,
        oz: spot.cz + (-ux - 0.08) * sin + (-vz - 0.16) * cos,
        dx: cos,
        dz: sin,
        nx: -sin,
        nz: cos,
        length: 0,
      };
      if (lodHero || spawnBoost) {
        addFrameBoxFast(
          trimAcc,
          tankFrame,
          0,
          w + 0.16,
          0,
          0.38,
          yHigh - 0.04,
          yHigh + 0.34,
          tankColor,
          {
            skipBottom: true,
            topColor: rgbScale(tankColor, 1.05),
            bottomColor: rgbScale(tankColor, 0.72),
          },
        );
      } else {
        // Lean tank silhouette for mid/far roofs: front + top strips only.
        addWallQuadFlat(trimAcc, tankFrame, 0, w + 0.16, yHigh - 0.04, yHigh + 0.34, 0.38, tankColor);
        addWallQuadFlat(trimAcc, tankFrame, 0, w + 0.16, yHigh + 0.28, yHigh + 0.34, 0.4, rgbScale(tankColor, 1.08));
      }
      // Slim steel A-frame support legs under the high (tank) edge: two
      // slanted flat quads (lighter than 5-face leg boxes, crisper silhouette).
      for (const legS of [0.08, w + 0.02]) {
        trimAcc.addQuad(
          [spot.cx + (legS - w * 0.5 - 0.03) * cos - (-vz - 0.02) * sin, topY + 0.02, spot.cz + (legS - w * 0.5 - 0.03) * sin + (-vz - 0.02) * cos],
          [spot.cx + (legS - w * 0.5 + 0.03) * cos - (-vz - 0.02) * sin, topY + 0.02, spot.cz + (legS - w * 0.5 + 0.03) * sin + (-vz - 0.02) * cos],
          [spot.cx + (legS - w * 0.5 + 0.03) * cos - (0.12) * sin, yHigh - 0.04, spot.cz + (legS - w * 0.5 + 0.03) * sin + (0.12) * cos],
          [spot.cx + (legS - w * 0.5 - 0.03) * cos - (0.12) * sin, yHigh - 0.04, spot.cz + (legS - w * 0.5 - 0.03) * sin + (0.12) * cos],
          legColor,
          undefined,
          [sin, 0, -cos],
        );
      }
    }
  }

  /* ---- Rooftop AC / condenser units ---- */
  const acRoofChance = farLite
    ? 0
    : spawnBoost
      ? 0.66
      : archetype === 'highrise_residential'
        ? 0.66
        : archetype === 'street_shophouse'
          ? 0.5
          : archetype === 'industrial_warehouse'
            ? 0.22
            : 0.48;
  if (topY >= 6 && width >= 4.8 && depth >= 3.8 && rand() < acRoofChance) {
    const count = 1 + Math.floor(rand() * 3);
    for (let k = 0; k < count; k++) {
      const w = 0.82;
      const d = 0.56;
      const spot = place(w, d, 0.22);
      if (!spot) break;
      const acColor = rgbJitter(hexToRgb('#C4C7C8', '#C4C7C8'), rand, 0.05, 0.02);
      // Lean 3-quad rooftop condenser: front face + top + dark fan grille.
      addWallQuadFlat(trimAcc, frame0Of(spot.cx - w * 0.5, spot.cz - d * 0.5, d), 0, w, topY + 0.02, topY + 0.66, d, acColor);
      trimAcc.addQuad(
        [spot.cx - w * 0.5, topY + 0.66, spot.cz - d * 0.5],
        [spot.cx + w * 0.5, topY + 0.66, spot.cz - d * 0.5],
        [spot.cx + w * 0.5, topY + 0.66, spot.cz + d * 0.5],
        [spot.cx - w * 0.5, topY + 0.66, spot.cz + d * 0.5],
        rgbScale(acColor, 0.86),
        undefined,
        [0, 1, 0],
      );
      trimAcc.addQuad(
        [spot.cx - w * 0.3, topY + 0.675, spot.cz - d * 0.28],
        [spot.cx + w * 0.3, topY + 0.675, spot.cz - d * 0.28],
        [spot.cx + w * 0.3, topY + 0.675, spot.cz + d * 0.28],
        [spot.cx - w * 0.3, topY + 0.675, spot.cz + d * 0.28],
        hexToRgb('#585D60', '#585D60'),
        undefined,
        [0, 1, 0],
      );
    }
  }

  /* ---- Rooftop AC condenser rack silhouette (steel frame + row of units) ---- */
  if (roofKit && topY >= 6 && width >= 5.5 && depth >= 4.2 && rand() < 0.5) {
    const units = width > 9 ? 3 : 2;
    const rackW = units * 0.92 + 24 * 0.01;
    const rackD = 0.84;
    const spot = place(rackW, rackD, 0.28);
    if (spot) {
      const railCol = hexToRgb('#4A4F52', '#4A4F52');
      const rackFrame: EdgeFrame = {
        ox: spot.cx - rackW * 0.5,
        oz: spot.cz - rackD * 0.5,
        dx: 1,
        dz: 0,
        nx: 0,
        nz: 1,
        length: 0,
      };
      addFrameBoxFast(trimAcc, rackFrame, 0, rackW, 0, rackD, topY + 0.02, topY + 0.14, railCol, {
        skipBottom: true,
        skipInner: true,
        topColor: rgbScale(railCol, 0.86),
      });
      for (let k = 0; k < units; k++) {
        const uS0 = 0.12 + k * 0.92;
        const uCol = rgbJitter(hexToRgb('#C8CBCB', '#C8CBCB'), rand, 0.05, 0.02);
        addFrameBoxFast(trimAcc, rackFrame, uS0, uS0 + 0.8, 0.06, 0.62, topY + 0.14, topY + 0.74, uCol, {
          skipBottom: true,
          skipInner: true,
          topColor: rgbScale(uCol, 0.82),
        });
      }
    }
  }

  /* ---- Stainless rooftop water tank on a steel stand ---- */
  const tankChance = farLite ? 0 : wingBoost ? 0.46 : spawnBoost ? 0.42 : farCrown ? 0.3 : hasFlag('water_tank') ? 0.6 : ctx.heroCorridor ? 0.3 : 0.22;
  if (topY >= 6.5 && width >= 4.6 && depth >= 4.4 && rand() < tankChance) {
    const spot = place(1.3, 1.3, 0.3);
    if (spot) {
      const standColor = hexToRgb('#696D70', '#696D70');
      const frame: EdgeFrame = {
        ox: spot.cx - 0.5,
        oz: spot.cz - 0.5,
        dx: 1,
        dz: 0,
        nx: 0,
        nz: 1,
        length: 0,
      };
      addFrameBoxFast(trimAcc, frame, 0, 1.0, 0, 1.0, topY + 0.02, topY + 0.42, standColor, {
        skipBottom: true,
      });
      const tankColor = rgbJitter(hexToRgb('#B9BEC2', '#B9BEC2'), rand, 0.03, 0.01);
      trimAcc.addCylinder(spot.cx, spot.cz, topY + 0.42, topY + 1.62, 0.55, 10, tankColor, true);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Main builder                                                                */
/* -------------------------------------------------------------------------- */

export function buildBuildings(
  buildingsInput: BuildingRecord[] = [],
  pbrLibOrOptions: PbrLibrary | BuildingBuildOptions | null = null,
  signAtlasArg: SignAtlas | null = null,
  optionsArg: BuildingBuildOptions = {},
): BuildingBuildResult {
  // Support both (buildings, pbrLib, signAtlas, options?) and (buildings, { pbrLib, signAtlas, ... })
  let pbrLib: PbrLibrary | null = null;
  let signAtlas: SignAtlas | null = null;
  let options: BuildingBuildOptions;
  if (pbrLibOrOptions && typeof pbrLibOrOptions === 'object' && 'pbrLib' in pbrLibOrOptions) {
    options = pbrLibOrOptions as BuildingBuildOptions;
    pbrLib = options.pbrLib ?? null;
    signAtlas = options.signAtlas ?? null;
  } else {
    pbrLib = (pbrLibOrOptions as PbrLibrary | null) ?? null;
    signAtlas = signAtlasArg ?? null;
    options = optionsArg ?? {};
  }
  const fog = options.fogUniforms ?? pbrLib?.fogUniforms ?? null;
  const hasPbr = !!pbrLib;
  const groupByCell = options.groupByCell === true;
  const realFacadeAtlas = options.realFacadeAtlas ?? null;
  const renderer = options.renderer ?? null;
  const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const tTotal0 = nowMs();

  const buildings = Array.isArray(buildingsInput) ? buildingsInput : [];
  // Off-grid OSM/Overture duplicates: prune heavily overlapping footprints
  // (keep real-facade-covered / road-aligned / larger footprint).
  const tPrune0 = nowMs();
  const duplicateFootprintIndices = pruneOverlappingFootprints(buildings, realFacadeAtlas);
  const pruneMs = nowMs() - tPrune0;
  const tExpand0 = nowMs();
  const slabWingMap = expandOversizedSlabs(buildings, duplicateFootprintIndices, realFacadeAtlas);
  const expandMs = nowMs() - tExpand0;
  const heroCorridors = options.heroCorridors;
  const group = new THREE.Group();
  group.name = 'yutai-buildings';

  // Procedural facade texture atlases (renderer only informs anisotropy).
  const windowTex = createWindowTextureSet(renderer);
  const wallTex = createWeatheredWallTextures(renderer);
  const vSignAtlas = createVerticalSignAtlas(renderer);

  const { materials, shopGlowTexture } = createBuildingMaterials(pbrLib, signAtlas, fog, hasPbr, {
    windowTex,
    wallTex,
    vSignAtlas,
  });

  // Unlit window bays = complement of the lit bays, so the dusk lit-variant
  // selector below can bias apartments toward warm windows without touching
  // the daytime map (lit bays only differ in the emissive atlas).
  const litBaySet = new Set<number>(windowTex.litBayIndices);
  const unlitWindowBays: number[] = [];
  for (let i = 0; i < windowTex.bayCount; i++) {
    if (!litBaySet.has(i)) unlitWindowBays.push(i);
  }
  if (unlitWindowBays.length === 0) {
    for (let i = 0; i < windowTex.bayCount; i++) unlitWindowBays.push(i);
  }

  // `disposeGroup` disposes meshes' geometries + materials but not their maps.
  // Bind the builder-owned facade texture sets to material disposal as well so
  // either `result.dispose()` or a bare `disposeGroup(result.group)` frees them.
  let facadeTexturesDisposed = false;
  const releaseFacadeTextures = (): void => {
    if (facadeTexturesDisposed) return;
    facadeTexturesDisposed = true;
    windowTex.dispose();
    for (const wallSet of Object.values(wallTex)) wallSet.dispose();
    vSignAtlas.dispose();
    shopGlowTexture?.dispose();
  };
  for (const texturedMaterial of [
    materials.windows,
    materials.verticalSigns,
    materials.shopfront,
    materials.wallPlaster,
    materials.wallOldTiles,
    materials.wallOldPlaster,
  ]) {
    texturedMaterial?.addEventListener('dispose', releaseFacadeTextures);
  }

  // One real-facade accumulator per atlas material (white vertex colour + AO).
  const realFacadeAccs: FastAccumulator[] = realFacadeAtlas
    ? realFacadeAtlas.materials.map(() => new FastAccumulator(true))
    : [];

  // Bucket sets: non-chunked buckets share one global accumulator (no
  // post-build merge); only the heavy `trim` bucket is split per cell band.
  const globalSet = createBucketSet();
  const cellSets = new Map<string, BucketSet>();
  const cellBandRange = computeCellBandRange(buildings);
  const getSet = (cellId: string | undefined): BucketSet => {
    if (!groupByCell) return globalSet;
    const key = spatialChunkKey(cellId, cellBandRange);
    let set = cellSets.get(key);
    if (!set) {
      set = createBucketSet();
      // Route every non-chunked bucket to the shared global accumulator.
      for (const k of BUCKET_KEYS) {
        if (CHUNKED_BUCKET_KEYS.has(k)) continue;
        set.accs.set(k, bucketAcc(globalSet, k));
      }
      cellSets.set(key, set);
    }
    return set;
  };

  const colliderSegments: WorldColliderSegment[] = [];
  let builtCount = 0;
  let skippedLandmarks = 0;
  let signCount = 0;
  let shopCount = 0;
  let windowCount = 0;
  let balconyCount = 0;
  let acCount = 0;
  let cageCount = 0;
  let realFacadeEdgesCount = 0;
  let verticalSignCount = 0;
  /** Hero rooftop landmark board placements (x, z, slotId) — keeps nearby
   *  south-core / riverside roofs on distinct landmark names so the same
   *  hero board never repeats right next to itself in Shots 14 & 06. */
  const heroRooftopBoardPlacements: Array<{ x: number; z: number; slotId: number }> = [];

  const glassPalette: RGB[] = WINDOW_PALETTE.map((hex) => hexToRgb(hex, '#3C4F5A'));

  const tGeo0 = nowMs();
  const prof = {
    setupMs: 0,
    windowsMs: 0,
    shopfrontMs: 0,
    fallbackMs: 0,
    reliefMs: 0,
    podiumMs: 0,
    roofMs: 0,
    signageMs: 0,
  };
  for (let buildingIndex = 0; buildingIndex < buildings.length; buildingIndex++) {
    let segT = nowMs();
    const rootBuilding = buildings[buildingIndex]!;
    if (rootBuilding.landmark_override_id !== null && rootBuilding.landmark_override_id !== undefined && String(rootBuilding.landmark_override_id).length > 0) {
      skippedLandmarks++;
      continue;
    }
    if (duplicateFootprintIndices.has(buildingIndex)) continue;
    const slabWings = slabWingMap.get(buildingIndex);
    const instances: readonly BuildingRecord[] = slabWings ?? [rootBuilding];
    for (let instanceIndex = 0; instanceIndex < instances.length; instanceIndex++) {
    const b = instances[instanceIndex]!;
    const ring = sanitizeBuildingRing(b.footprint as PlanarPoint[] | undefined);
    if (!ring) continue;
    const area = Math.abs(polygonSignedArea(ring.pts));
    if (area < 4) continue;
    // Hero landmark keepout: generic IR buildings overlapping a landmark
    // plaza / forecourt are suppressed (no walls, roofs, trims or colliders).
    if (intersectsHeroLandmarkKeepout(ring.pts)) {
      skippedLandmarks++;
      continue;
    }
    // Hero-corridor flag drives trim LOD: full articulation near hero roads /
    // landmarks, simplified micro-trims for buildings > 4 blocks off-corridor.
    const ringCentroid = polygonCentroid(ring.pts);
    const isHeroCorridor = isHeroCorridorBuilding(ringCentroid[0], ringCentroid[1], heroCorridors);
    // Distance-tiered architectural LOD (0 = hero <=210 m, 1 = 210-240 m,
    // 2 = far background >240 m: strip sub-pixel trim so the texture atlas
    // carries distant detail; hero tier gets richer 3D relief).
    const heroDist = distanceToHeroNetwork(ringCentroid[0], ringCentroid[1]);
    const lodTier: 0 | 1 | 2 = heroDist <= 210 ? 0 : heroDist <= 240 ? 1 : 2;
    const lodHero = lodTier === 0;
    const lodFar = lodTier === 2;

    const set = getSet(b.owner_cell_id);
    const seed = (Number.isFinite(b.seed_u32) ? b.seed_u32 : hashString32(b.fid ?? 'bld')) >>> 0;
    const rand = mulberry32(seed);
    const archetype = b.archetype ?? 'generic';
    const height = clamp(Number.isFinite(b.height_m) ? b.height_m : 9, 2.4, 220);
    const floors = Math.max(1, Math.round(Number.isFinite(b.floors) && b.floors >= 1 ? b.floors : height / 3));
    const baseY = BUILDING_BASE_Y;
    const topY = baseY + height;

    /* ---- palette & buckets ---- */
    const facadeMat = (b.facade_material ?? '').toLowerCase();
    const isBrickFacade = facadeMat.includes('红砖') || facadeMat.includes('brick');
    const isOldTownResidential = archetype === 'old_town_house';
    const isApartmentSlab = isOldTownResidential && (floors >= 4 || height >= 10);
    const isWing = typeof b.fid === 'string' && b.fid.includes('#w');
    // Far north-skyline highrises framing Shot 03 (bld_00545 / 00580 / 00578 /
    // 00573 / 00544 / 00248): receive the full rooftop kit (parapets, stair
    // penthouses, solar heater banks, varied roof tones) even off-corridor.
    const isShot03Skyline =
      archetype === 'highrise_residential' &&
      height >= 30 &&
      typeof b.fid === 'string' &&
      (b.fid === 'bld_00545' ||
        b.fid === 'bld_00580' ||
        b.fid === 'bld_00578' ||
        b.fid === 'bld_00573' ||
        b.fid === 'bld_00544' ||
        b.fid === 'bld_00248');
    // 湖陵二路 spawn / Shot 01-02-19-22 corridor region.
    const inSpawnCore =
      ringCentroid[0] > -260 &&
      ringCentroid[0] < 260 &&
      ringCentroid[1] > -260 &&
      ringCentroid[1] < 260;
    const inSpawnCorridor =
      ringCentroid[0] > -150 &&
      ringCentroid[0] < 130 &&
      ringCentroid[1] > -260 &&
      ringCentroid[1] < 150;
    // Shot 22 aerial-map west / top-left walkup district (x -480..80,
    // z -250..240) and the north 湖陵二路 streetscape corridor visible in
    // Shot 19 (z -560..-200): these walkups receive the richer roof kit and
    // balcony / loggia articulation even though they sit outside spawn core.
    const inAerialWest =
      ringCentroid[0] > -480 &&
      ringCentroid[0] < 80 &&
      ringCentroid[1] > -250 &&
      ringCentroid[1] < 240;
    const inNorthWalkup =
      ringCentroid[0] > -60 &&
      ringCentroid[0] < 170 &&
      ringCentroid[1] > -560 &&
      ringCentroid[1] < -200;
    const walkupView = inSpawnCore || inAerialWest || inNorthWalkup;
    const spawnWalkupBoost =
      walkupView &&
      height >= 5.5 &&
      height <= 30 &&
      (isWing ||
        archetype === 'old_town_house' ||
        archetype === 'street_shophouse' ||
        archetype === 'commercial_mall');
    // Far-skyline highrise articulation: all highrises get varied facade /
    // roof tones + a crisp crown band + contrasting flat-roof coping; a
    // targeted subset (Shots 03/07/15/19/20 skyline towers) also gets floor
    // stringcourses and vertical pilaster bays.
    const isHighrise = archetype === 'highrise_residential';
    const farSkyline = isHighrise;
    const farSkylineRich =
      isHighrise &&
      ((ringCentroid[0] > -300 && ringCentroid[0] < 60 && ringCentroid[1] > 280 && ringCentroid[1] < 640) ||
        (ringCentroid[0] > 240 && ringCentroid[0] < 520 && ringCentroid[1] > -350 && ringCentroid[1] < -150) ||
        (ringCentroid[0] > 100 && ringCentroid[0] < 270 && ringCentroid[1] > -680 && ringCentroid[1] < -215) ||
        (ringCentroid[0] > 680 && ringCentroid[0] < 1250 && ringCentroid[1] > 330 && ringCentroid[1] < 760) ||
        (ringCentroid[0] > -880 && ringCentroid[0] < -580 && ringCentroid[1] > -80 && ringCentroid[1] < 320));
    const isWalkupFacade =
      isApartmentSlab ||
      ((archetype === 'street_shophouse' || archetype === 'commercial_mall') && floors >= 2) ||
      (isOldTownResidential && (floors >= 3 || area >= 260 || isHeroCorridor));
    let wallBucket: 'wallPlaster' | 'wallOldTiles' | 'wallOldPlaster' | 'corrugated';
    if (facadeMat.includes('彩钢') || facadeMat.includes('corrugated') || archetype === 'industrial_warehouse') {
      wallBucket = 'corrugated';
    } else if (archetype === 'street_shophouse') {
      // Striped 1990s tile slabs read as brown planks at distance: use clean
      // warm stucco for most street shophouses, keeping tile on a minority.
      const shRoll = hash01(seed, 0x3c6ef372);
      wallBucket = shRoll < 0.88 ? 'wallPlaster' : 'wallOldTiles';
    } else if (facadeMat.includes('瓷砖') || facadeMat.includes('tile')) {
      wallBucket = 'wallOldTiles';
    } else if (isBrickFacade || facadeMat.includes('水泥') || facadeMat.includes('灰泥')) {
      wallBucket = 'wallOldPlaster';
    } else if (isOldTownResidential) {
      // 鲁西南 course-town walkups: clean warm stucco facades; only a
      // minority of low-rise houses keep weathered tile / old plaster.
      const oldTownRoll = hash01(seed, 0x6c3f51a7);
      wallBucket = isApartmentSlab
        ? 'wallPlaster'
        : oldTownRoll < 0.86
          ? 'wallPlaster'
          : oldTownRoll < 0.94
            ? 'wallOldTiles'
            : 'wallOldPlaster';
    } else if (archetype === 'generic') {
      const wallRoll = rand();
      if (wallRoll < 0.16) wallBucket = 'wallOldTiles';
      else if (wallRoll < 0.4) wallBucket = 'wallOldPlaster';
      else wallBucket = 'wallPlaster';
    } else {
      wallBucket = 'wallPlaster';
    }

    let wallColor: RGB;
    const usesWarmResidentialPalette =
      (isOldTownResidential || archetype === 'street_shophouse') && wallBucket !== 'corrugated';
    if (usesWarmResidentialPalette) {
      // Crisp warm-ivory / sandstone 鲁西南 residential palette with sparse
      // warm-terracotta accents (replaces the dull brown OSM facade_color).
      const accentRoll = hash01(seed, 0x7b1d3c5f);
      const pickRoll = hash01(seed, 0x5f3759df);
      const palette =
        accentRoll < (isWing ? 0.32 : 0.12)
          ? YUTAI_TERRACOTTA_ACCENT_PALETTE
          : YUTAI_IVORY_SANDSTONE_PALETTE;
      const pickIdx = Math.floor(pickRoll * palette.length) % palette.length;
      wallColor = rgbJitter(hexToRgb(palette[pickIdx]!, '#E4D6BC'), rand, 0.03, 0.012);
    } else if (isValidHexColor(b.facade_color)) {
      wallColor = rgbJitter(hexToRgb(b.facade_color, '#D8C3A0'), rand, 0.035, 0.015);
    } else {
      let palette: readonly string[];
      if (wallBucket === 'corrugated') palette = FACADE_INDUSTRIAL_PALETTE;
      else if (isBrickFacade) palette = FACADE_BRICK_PALETTE;
      else if (wallBucket === 'wallOldTiles' || wallBucket === 'wallOldPlaster') palette = FACADE_OLD_TILE_PALETTE;
      else if (archetype === 'civic_compound' || archetype === 'commercial_mall') {
        palette = FACADE_CIVIC_PALETTE;
      } else {
        palette = FACADE_PLASTER_PALETTE;
      }
      wallColor = rgbJitter(hexToRgb(pickHex(palette, rand)), rand, 0.05, 0.02);
    }
    // Warm up commercial-mall stucco (Shot 08 left mid-block slab): cool pale
    // glass-curtain-wall sample colours read as chalky grey — pull them toward
    // warm sandstone cream.
    if (archetype === 'commercial_mall' && wallBucket !== 'corrugated') {
      wallColor = rgbMix(wallColor, hexToRgb('#D9C6A5', '#D9C6A5'), 0.5);
    }
    if (wallBucket === 'corrugated') {
      if (hasPbr) wallColor = boostForTexture(wallColor, 1.1);
    } else {
      // Weathered procedural wall maps always modulate vertex colour.
      wallColor = boostForTexture(wallColor, 1.26);
      // Lift warm residential stucco slightly past 1.0: vertex colours are
      // linear multipliers, so the ivory/sandstone palette stays crisp and
      // warm instead of collapsing into dull tan in shade.
      if (usesWarmResidentialPalette) wallColor = rgbScale(wallColor, 1.2);
    }
    // Shot 03 far-skyline highrises: break the uniform tan window grid with
    // varied warm-stone / terracotta / cream facade tones (bld_00545/00580/
    // 00578/00573/00544/00248).
    if (isShot03Skyline) {
      const skylineTones = ['#B08050', '#9A6A42', '#C09A6A', '#A8845C', '#8A6248', '#B08A62', '#C6A87A'];
      const toneIdx = Math.floor(hash01(seed, 0x51f15e6d) * skylineTones.length) % skylineTones.length;
      wallColor = rgbMix(rgbScale(wallColor, 0.72), hexToRgb(skylineTones[toneIdx]!, '#A8845C'), 0.86);
      wallColor = rgbScale(wallColor, 1.0 + hash01(seed, 0x7a3d1f65) * 0.1);
    } else if (farSkyline) {
      // Break up uniform pale-tan / monotone-brown highrise slabs: varied
      // warm-stone / sand / terracotta / warm-grey tones + value jitter.
      const hrTones = ['#B08050', '#9A6A42', '#C09A6A', '#8A6248', '#A8845C', '#C6A87A', '#7E604C', '#B08A62', '#9C7854', '#C2A27C'];
      const hrIdx = Math.floor(hash01(seed, 0x2c1b3c6d) * hrTones.length) % hrTones.length;
      const hrScale = 0.94 + hash01(seed, 0x5bd1e995) * 0.16;
      wallColor = rgbMix(rgbScale(wallColor, 0.68), hexToRgb(hrTones[hrIdx]!, '#A8845C'), 0.86);
      wallColor = rgbScale(wallColor, hrScale);
    }

    // Trim tones derived from the facade colour (the trim bucket has no map):
    // cornice / stringcourse / window-sill bands and balcony loggia frames.
    const stringcourseColor = rgbMix(rgbScale(wallColor, 0.76), hexToRgb('#D8CCB4', '#D8CCB4'), 0.42);
    // Traditional grey-brick trim & red-brick dado tones for 鲁西南 walkups.
    const brickTrimColor = hexToRgb('#8C8B84', '#8C8B84');
    const brickDadoColor = hexToRgb('#8A5741', '#8A5741');
    const brickDadoMortar = hexToRgb('#5E3B2C', '#5E3B2C');
    const corniceBandColor = rgbMix(rgbScale(wallColor, 0.82), hexToRgb('#EFE7D5', '#EFE7D5'), 0.52);
    // Secondary articulated facade tones: warm sandstone / terracotta accent
    // bands + recessed reveal shadow strips for two-tone slab bays.
    const facadeAccentColor = rgbMix(rgbScale(wallColor, 0.9), hexToRgb('#C98A63', '#C98A63'), 0.42);
    const facadeRevealColor: RGB = [0.19, 0.165, 0.14];
    const loggiaFrameColor = rgbMix(rgbScale(wallColor, 0.8), hexToRgb('#EBE2CE', '#EBE2CE'), 0.48);
    const loggiaShadowColor: RGB = [0.058, 0.07, 0.085];
    const loggiaGlassColor: RGB = [0.105, 0.135, 0.165];
    const loggiaRailColor = hexToRgb('#3C4144', '#3C4144');

    const wallAcc = bucketAcc(set, wallBucket);
    const roofPlan = decideRoof(b, archetype, rand, hasPbr);
    if (roofPlan.kind === 'flat' && (isShot03Skyline || isWing || archetype === 'highrise_residential' || archetype === 'commercial_mall')) {
      const toneHex =
        SLAB_WING_ROOF_PALETTE[
          Math.floor(hash01(seed, 0x7c3aed1f) * SLAB_WING_ROOF_PALETTE.length) %
            SLAB_WING_ROOF_PALETTE.length
        ] ?? '#8f8877';
      roofPlan.color = rgbMix(roofPlan.color, hexToRgb(toneHex, '#8f8877'), isShot03Skyline ? 0.62 : farSkyline ? 0.58 : 0.42);
      if (isShot03Skyline) {
        // Shot 03 far-skyline blocks: darker warm-grey / terracotta roof tones
        // so the pale crowns read against the horizon haze.
        const skyRoofTones = ['#6E6252', '#7C5A45', '#857F73', '#8E6B50', '#5C5852', '#9A7658'];
        const srIdx = Math.floor(hash01(seed, 0x68e31da4) * skyRoofTones.length) % skyRoofTones.length;
        roofPlan.color = rgbMix(roofPlan.color, hexToRgb(skyRoofTones[srIdx]!, '#7C5A45'), 0.72);
      }
      // Far-skyline highrises: darker / varied roof tones so crowns read
      // against the pale facades from aerial and skyline views.
      if (farSkyline && !isShot03Skyline) {
        const hrRoofTones = ['#6E6557', '#7A5F4C', '#807A6E', '#8C6A52', '#6A625C', '#93755C', '#776F63'];
        const rIdx = Math.floor(hash01(seed, 0x4f1bbcdc) * hrRoofTones.length) % hrRoofTones.length;
        roofPlan.color = rgbMix(roofPlan.color, hexToRgb(hrRoofTones[rIdx]!, '#7A6F60'), 0.46);
      }
    }
    let roofBucketAcc: FastAccumulator;
    if (roofPlan.bucket === 'flat') roofBucketAcc = bucketAcc(set, 'roofFlat');
    else if (roofPlan.bucket === 'tiles') roofBucketAcc = bucketAcc(set, 'roofTiles');
    else roofBucketAcc = bucketAcc(set, 'corrugated');
    const windowAcc = bucketAcc(set, 'windows');
    const shopAcc = bucketAcc(set, 'shopfront');
    const trimAcc = bucketAcc(set, 'trim');
    const signAcc = bucketAcc(set, 'signs');
    const vSignAcc = bucketAcc(set, 'verticalSigns');
    const wallOldTileAcc = bucketAcc(set, 'wallOldTiles');

    /* ---- edges ---- */
    const origFootprint = (b.footprint ?? []) as PlanarPoint[];
    let edges = buildEdges(ring, origFootprint, b.street_front_edges, b.shop_units);
    if (edges.length === 0) continue;

    // Buildings with a shop archetype but no explicit street front edges:
    // use the longest edge as the street front.
    const wantsShopsArchetype = archetype === 'street_shophouse' || archetype === 'commercial_mall';
    if (wantsShopsArchetype && !edges.some((e) => e.isFront)) {
      let longest = edges[0]!;
      for (const e of edges) if (e.len > longest.len) longest = e;
      longest.isFront = true;
      longest.isGable = false;
      longest.front = {
        edge_index: ring.origIdx[longest.index] ?? longest.index,
        facing_deg: 0,
        frontage_m: longest.len,
        has_shopfront: true,
        shop_units: 0,
      };
    }

    // Real street-view facades: match each wall edge to the manifest by raw
    // footprint edge index (`fid:edgeIndex`).
    const realFacadeByEdge = new Map<number, RealFacadeEntry>();
    if (realFacadeAtlas && realFacadeAtlas.entries.size > 0 && typeof b.fid === 'string' && b.fid.length > 0) {
      for (const e of edges) {
        const rawIdx = resolveRawEdgeIndex(ring, e.index);
        if (rawIdx < 0) continue;
        const entry = realFacadeAtlas.entries.get(realFacadeKey(b.fid, rawIdx));
        if (entry && entry.atlasIndex >= 0 && entry.atlasIndex < realFacadeAccs.length) {
          realFacadeByEdge.set(e.index, entry);
        }
      }
    }

    // Shopfront edges
    const shopEdges = edges.filter(
      (e) =>
        e.isFront &&
        (wantsShopsArchetype || (e.front?.has_shopfront ?? false) || e.units.length > 0),
    );
    const hasShops = shopEdges.length > 0;
    const groundH = hasShops ? Math.min(GROUND_FLOOR_H_M, Math.max(2.8, height * 0.62)) : 0;

    // Floor layout
    let upperBaseY = baseY;
    let upperFloors = floors;
    let floorStep = height / floors;
    if (hasShops) {
      const upperHeight = Math.max(0, height - groundH);
      upperBaseY = baseY + groundH;
      upperFloors = floors > 1 ? floors - 1 : upperHeight > 2.6 ? 1 : 0;
      floorStep = upperFloors > 0 ? upperHeight / upperFloors : upperHeight;
    } else {
      upperFloors = Math.max(1, floors);
      floorStep = height / upperFloors;
    }

    /* ---- collider outline ---- */
    for (let i = 0; i < ring.pts.length; i++) {
      const pa = ring.pts[i]!;
      const pb = ring.pts[(i + 1) % ring.pts.length]!;
      colliderSegments.push({
        ax: pa[0],
        az: pa[1],
        bx: pb[0],
        bz: pb[1],
        kind: 'building',
        height,
        id: `${b.fid ?? 'bld'}-${i}`,
      });
    }

    /* ---- walls with ground-contact AO gradient ---- */
    const aoH = Math.min(AO_HEIGHT_M, height);
    const wallBottomColor = rgbScale(wallColor, AO_BOTTOM_FACTOR);
    const aoTopColor = wallColor;
    const wallTopColor = wallColor;

    for (const e of edges) {
      const f = e.frame;
      const len = e.len;
      const hint: Vec3 = [f.nx, 0, f.nz];

      // Real Baidu street-view facade: replace the procedural wall (and all
      // overlapping procedural facade dressing on this edge) with the photo.
      const realEntry = realFacadeByEdge.get(e.index);
      if (realEntry) {
        const realAcc = realFacadeAccs[realEntry.atlasIndex];
        if (realAcc) {
          appendRealFacadeWall(realAcc, f, len, baseY, topY, realEntry, ring.reversed);
          // Slim 3D cornice band above the photo for parallax.
          const corniceColor = hexToRgb('#CBC4B4', '#CBC4B4');
          addFrameBoxFast(trimAcc, f, 0, len, 0.0, 0.16, topY - 0.14, topY + 0.06, corniceColor, {
            skipInner: true,
            skipBottom: true,
            topColor: corniceColor,
          });
          realFacadeEdgesCount++;
        }
        continue;
      }

      // Metric world-scale UVs: one wall texture tile per 4 m.
      const u0 = e.arcStart * WALL_UV_SCALE;
      const u1 = (e.arcStart + len) * WALL_UV_SCALE;
      const vAo = aoH * WALL_UV_SCALE;
      const vTop = height * WALL_UV_SCALE;
      if (height > AO_HEIGHT_M) {
        // lower AO band
        wallAcc.addQuad(
          edgePoint(f, 0, 0, baseY),
          edgePoint(f, len, 0, baseY),
          edgePoint(f, len, 0, baseY + aoH),
          edgePoint(f, 0, 0, baseY + aoH),
          [wallBottomColor, wallBottomColor, aoTopColor, aoTopColor],
          [
            [u0, 0],
            [u1, 0],
            [u1, vAo],
            [u0, vAo],
          ],
          hint,
        );
        // upper band
        wallAcc.addQuad(
          edgePoint(f, 0, 0, baseY + aoH),
          edgePoint(f, len, 0, baseY + aoH),
          edgePoint(f, len, 0, topY),
          edgePoint(f, 0, 0, topY),
          wallTopColor,
          [
            [u0, vAo],
            [u1, vAo],
            [u1, vTop],
            [u0, vTop],
          ],
          hint,
        );
      } else {
        wallAcc.addQuad(
          edgePoint(f, 0, 0, baseY),
          edgePoint(f, len, 0, baseY),
          edgePoint(f, len, 0, topY),
          edgePoint(f, 0, 0, topY),
          [wallBottomColor, wallBottomColor, wallTopColor, wallTopColor],
          [
            [u0, 0],
            [u1, 0],
            [u1, vTop],
            [u0, vTop],
          ],
          hint,
        );
      }
    }

    /* ---- highrise: dark-grey 1–2F stone podium skirt ---- */
    let podiumTopY = baseY;
    if (archetype === 'highrise_residential') {
      const podiumH = Math.min(height * 0.42, Math.max(3.0, floorStep * 1.85));
      const podiumColor = hexToRgb(PODIUM_COLOR, '#585855');
      const podiumColorBoosted = boostForTexture(podiumColor, 1.25);
      const podiumCapColor = hexToRgb('#7A7873', '#7A7873');
      podiumTopY = baseY + Math.min(podiumH, height * 0.55);
      for (const e of edges) {
        // Real street-view photos already include the podium storeys.
        if (realFacadeByEdge.has(e.index)) continue;
        const f = e.frame;
        const len = e.len;
        const u0 = e.arcStart * WALL_UV_SCALE;
        const u1 = (e.arcStart + len) * WALL_UV_SCALE;
        const yP = podiumTopY;
        wallOldTileAcc.addQuad(
          edgePoint(f, 0, 0.06, baseY),
          edgePoint(f, len, 0.06, baseY),
          edgePoint(f, len, 0.06, yP),
          edgePoint(f, 0, 0.06, yP),
          [podiumColorBoosted, podiumColorBoosted, podiumColorBoosted, podiumColorBoosted],
          [
            [u0, 0],
            [u1, 0],
            [u1, (yP - baseY) * WALL_UV_SCALE],
            [u0, (yP - baseY) * WALL_UV_SCALE],
          ],
          [f.nx, 0, f.nz],
        );
        // podium cap ledge
        if (lodHero) {
          addFrameBoxFast(trimAcc, f, 0, len, 0.06, 0.2, yP, yP + 0.14, podiumCapColor, {
            skipBottom: true,
            skipInner: true,
            topColor: podiumCapColor,
            uvScale: WALL_UV_SCALE,
          });
        } else {
          addWallQuadFlat(trimAcc, f, 0, len, yP, yP + 0.14, 0.14, podiumCapColor);
        }
      }
    }

    prof.setupMs += nowMs() - segT; segT = nowMs();
    /* ---- upper-floor windows + facade details ---- */
    const hasFrontEdges = edges.some((e) => e.isFront);
    const windowBaseColor = glassPalette[Math.floor(rand() * glassPalette.length) % glassPalette.length]!;

    // Highrise balconies: front edges when known, otherwise the two longest
    // non-gable edges (keeps the other sides calmer).
    const balconyEdgeIndices = new Set<number>();
    if (archetype === 'highrise_residential') {
      if (hasFrontEdges) {
        for (const e of edges) if (e.isFront) balconyEdgeIndices.add(e.index);
      } else {
        const sorted = [...edges].filter((e) => !e.isGable).sort((a, b) => b.len - a.len);
        for (const e of sorted.slice(0, 2)) balconyEdgeIndices.add(e.index);
      }
    }

    // 鲁西南 walkup apartment slabs: recessed balcony loggias on street-facing
    // (else the two longest non-gable) edges, interleaved bay by bay per floor.
    // Fallback street-level dressing for non-shop low-rise old-town houses and
    // workshops (e.g. bld_01578 / bld_01585 / alley houses): every road-facing
    // front edge gets a plinth, fascia band and door / shop-window / shutter
    // bays so there are 0 blank ground-floor boxes.
    const streetDressedEdgeIndices = new Set<number>();
    const isFallbackLowrise =
      !hasShops &&
      archetype !== 'highrise_residential' &&
      ((isOldTownResidential && !isApartmentSlab) || archetype === 'industrial_warehouse');
    if (isFallbackLowrise) {
      for (const e of edges) {
        if (e.isFront && !realFacadeByEdge.has(e.index) && e.len >= 2.2) {
          streetDressedEdgeIndices.add(e.index);
        }
      }
      // Hero-corridor side / back walls: long non-gable walls facing the
      // camera (Shot 02 ochre compound wall) also receive plinth, brick
      // pilasters, tile eave coping + door/window bays instead of blank stucco.
      if (isHeroCorridor) {
        for (const e of edges) {
          if (!e.isGable && !realFacadeByEdge.has(e.index) && e.len >= 5) {
            streetDressedEdgeIndices.add(e.index);
          }
        }
      }
      if (streetDressedEdgeIndices.size === 0 && !hasFrontEdges) {
        const sorted = [...edges]
          .filter((e) => !e.isGable && !realFacadeByEdge.has(e.index) && e.len >= 3.0)
          .sort((a, b) => b.len - a.len);
        if (sorted.length > 0) streetDressedEdgeIndices.add(sorted[0]!.index);
      }
    }

    const loggiaEdgeIndices = new Set<number>();
    const liteLoggiaEdgeIndices = new Set<number>();
    const protrudingBalconyEdges = new Set<number>();
    // Recessed loggias: old-town apartment slabs everywhere + hero-corridor
    // multi-storey street shophouses (residential balconies along 湖陵二路 /
    // 鱼新一路 upper floors).
    const wantsLoggia =
      isApartmentSlab ||
      (archetype === 'street_shophouse' && floors >= 4 && isHeroCorridor);
    if (wantsLoggia) {
      if (hasFrontEdges) {
        for (const e of edges) if (e.isFront) loggiaEdgeIndices.add(e.index);
        // Spawn-corridor street shophouses (bld_00740 in Shots 01/02/19):
        // long side walls receive protruding balconies (slab + rail in front
        // of the existing windows so the dusk lit-window bays stay intact).
        if (archetype === 'street_shophouse' && isHeroCorridor && inSpawnCorridor) {
          for (const e of edges) {
            if (!e.isFront && !e.isGable && !realFacadeByEdge.has(e.index) && e.len >= 10) {
              protrudingBalconyEdges.add(e.index);
            }
          }
        }
      } else {
        const sorted = [...edges].filter((e) => !e.isGable).sort((a, b) => b.len - a.len);
        // One primary facade off-corridor; hero slabs/wings take the two
        // longest faces so balcony loggias read from every hero sightline.
        const take = isHeroCorridor ? 2 : 1;
        for (const e of sorted.slice(0, take)) loggiaEdgeIndices.add(e.index);
        // Remaining long faces of hero apartment slabs / synthetic wings get
        // a lighter recessed balcony band + thin railing so Shot 19's right
        // block and Shot 03/22 west-cluster walkups show balcony rhythm from
        // every sightline.
        if (isHeroCorridor && inSpawnCore && isOldTownResidential && (isApartmentSlab || isWing)) {
          for (const e of edges) {
            if (e.isGable || realFacadeByEdge.has(e.index) || loggiaEdgeIndices.has(e.index)) continue;
            if (e.len >= 9) liteLoggiaEdgeIndices.add(e.index);
          }
        }
      }
    }

    const baseLitChance =
      archetype === 'highrise_residential' || archetype === 'old_town_house' || archetype === 'riverside_pavilion'
        ? Math.min(1, WINDOW_LIT_BAY_CHANCE_RESIDENTIAL + 0.16)
        : archetype === 'industrial_warehouse' || archetype === 'civic_compound'
          ? Math.min(1, WINDOW_LIT_BAY_CHANCE_SPARSE + 0.16)
          : Math.min(1, WINDOW_LIT_BAY_CHANCE_COMMERCIAL + 0.18);
    const litBays = windowTex.litBayIndices;
    if (upperFloors > 0 && floorStep > 1.2) {
      for (const e of edges) {
        // Hero-corridor highrise / walkup end walls: otherwise blank white
        // gable slabs at street level (Shot 17 white slab: bld_01719 /
        // bld_01731 / bld_01755 / bld_01760 / bld_01771). Dress them like
        // narrow apartment facades with casement windows, brick dado,
        // storey stringcourses and a cornice.
        const gableDress =
          e.isGable && isHeroCorridor && !lodFar && (archetype === 'highrise_residential' || isApartmentSlab);
        if (e.isGable && !gableDress) {
          // Side / gable dressing (Shots 04/08/13 blank side walls + hero
          // Tier-0 gables): vertical brick / plaster pilaster strips, stairwell
          // casement windows (window atlas panes), AC louver grille and cornice
          // returns so no blank concrete slab faces the camera.
          if (
            !lodFar &&
            !realFacadeByEdge.has(e.index) &&
            e.len >= 2.4 &&
            (nearGableDressTarget(ringCentroid[0], ringCentroid[1]) || (isHeroCorridor && lodHero))
          ) {
            const sf = e.frame;
            const slen = e.len;
            const pTop = Math.max(baseY + 1.2, topY - 0.62);
            const pCol =
              wallBucket === 'wallOldTiles' || isBrickFacade
                ? brickTrimColor
                : rgbMix(rgbScale(wallColor, 0.84), stringcourseColor, 0.5);
            addWallQuadFlat(trimAcc, sf, 0.02, Math.min(0.34, slen * 0.12), baseY, pTop, 0.065, pCol);
            addWallQuadFlat(trimAcc, sf, Math.max(0.34, slen - 0.34), slen - 0.02, baseY, pTop, 0.065, pCol);
            if (slen >= 6.5) {
              const pm = slen * 0.5;
              addWallQuadFlat(trimAcc, sf, pm - 0.17, pm + 0.17, baseY, pTop, 0.06, pCol);
            }
            // cornice return band + pale lip under the roofline
            const rc0 = Math.max(baseY + 2.0, topY - 0.56);
            const rc1 = Math.min(topY - 0.18, rc0 + 0.2);
            if (rc1 - rc0 > 0.08) {
              addWallQuadFlat(trimAcc, sf, 0, slen, rc0, rc1, 0.095, stringcourseColor);
              addWallQuadFlat(trimAcc, sf, 0, slen, rc1 - 0.04, rc1 + 0.03, 0.125, rgbScale(corniceBandColor, 1.05));
            }
            // stairwell casement windows on upper storeys (window atlas pane
            // + dark reveal frame + pale sill).
            const gFloors = Math.max(1, Math.min(upperFloors, Math.floor((topY - baseY) / 3.0)));
            const nWG = slen >= 5.4 ? 2 : 1;
            for (let gfi = 0; gfi < gFloors; gfi++) {
              if (gfi === 0 && slen < 3.4) continue;
              const fy0 = baseY + 2.55 + gfi * Math.max(2.6, Math.min(3.4, floorStep || 3.0));
              const fy1 = fy0 + 1.22;
              if (fy1 > topY - 0.72) break;
              for (let wi = 0; wi < nWG; wi++) {
                const wc0 = nWG === 1 ? slen * 0.5 : slen * (wi === 0 ? 0.28 : 0.72);
                const wS0 = Math.max(0.42, wc0 - 0.62);
                const wS1 = Math.min(slen - 0.42, wc0 + 0.62);
                if (wS1 - wS0 < 0.7) continue;
                addWallQuadFlat(trimAcc, sf, wS0 - 0.1, wS1 + 0.1, fy0 - 0.09, fy1 + 0.1, 0.045, rgbScale(facadeRevealColor, 0.92));
                addWallQuadFlat(trimAcc, sf, wS0 - 0.12, wS1 + 0.12, fy0 - 0.16, fy0 - 0.08, 0.07, stringcourseColor);
                const wVarG = hash01(seed ^ hiMix(e.index + 41, gfi * 7 + wi * 3), 0x3c6ef372);
                const vIdxG =
                  litBays.length > 0 && wVarG < 0.42
                    ? litBays[Math.floor(((wVarG * 7.31) % 1) * litBays.length) % litBays.length]!
                    : unlitWindowBays[Math.floor(((wVarG * 7.31) % 1) * unlitWindowBays.length) % unlitWindowBays.length]!;
                const wuvG = WINDOW_BAY_UV_TABLE[vIdxG & 15]!;
                addWallQuadUVF3(
                  windowAcc,
                  sf,
                  wS0,
                  wS1,
                  fy0,
                  fy1,
                  0.05,
                  0.87,
                  0.89,
                  0.93,
                  wuvG.u1,
                  wuvG.v1,
                  wuvG.u0,
                  wuvG.v1,
                  wuvG.u0,
                  wuvG.v0,
                  wuvG.u1,
                  wuvG.v0,
                );
              }
            }
            // AC louver grille low on the side wall
            const grS0 = Math.min(slen - 1.1, Math.max(0.5, slen * 0.52));
            const grS1 = grS0 + 0.86;
            const grY0 = baseY + 1.12;
            const grY1 = grY0 + 0.72;
            if (grS1 - grS0 > 0.5 && grY1 < pTop - 0.1 && grS1 < slen - 0.3) {
              addWallQuadFlat(trimAcc, sf, grS0, grS1, grY0, grY1, 0.06, hexToRgb('#6C7276', '#6C7276'));
              for (let li = 0; li < 3; li++) {
                const ly = grY0 + 0.13 + li * 0.19;
                addWallQuadFlat(trimAcc, sf, grS0 + 0.07, grS1 - 0.07, ly, ly + 0.06, 0.075, hexToRgb('#383D40', '#383D40'));
              }
            }
          }
          continue;
        }
        // Real street-view facade carries its own windows / balconies / AC units.
        if (realFacadeByEdge.has(e.index)) continue;
        // Far-skyline highrise roof crown: crisp pale cornice crown band +
        // dark drip shadow line + light fillet wrapping every edge (including
        // gable ends) so distant towers read as finished highrises, never
        // flat slabs.
        if (farSkyline && !isShot03Skyline && e.len >= 2.4) {
          const crF = e.frame;
          const crPale = rgbMix(rgbScale(wallColor, 0.86), [0.96, 0.93, 0.86], 0.68);
          const crX = Math.max(podiumTopY + 0.5, topY - 0.92);
          const crY = Math.min(topY - 0.24, crX + 0.3);
          if (crY - crX > 0.12) {
            addWallQuadFlat(trimAcc, crF, 0, e.len, crX - 0.09, crX, 0.085, rgbScale(wallColor, 0.5));
            addWallQuadFlat(trimAcc, crF, 0, e.len, crX, crY, 0.13, crPale);
            addWallQuadFlat(trimAcc, crF, 0, e.len, crY - 0.05, crY + 0.03, 0.16, rgbScale(crPale, 1.06));
          }
        }
        const len = e.len;
        if (len < 2.4) continue;
        const moduleW = gableDress
          ? 2.9
          : archetype === 'old_town_house'
            ? 3.4
            : archetype === 'highrise_residential'
              ? lodHero
                ? 3.4
                : 4.9 // wider window bays on mid/far skyline towers (texture carries detail)
              : 3.0;
        const bays = Math.max(1, Math.floor(len / moduleW));
        const spacing = len / bays;
        let winW = Math.min(1.9, spacing * 0.6);
        if (archetype === 'old_town_house') winW = Math.min(winW, 1.15);
        if (archetype === 'highrise_residential') winW = Math.min(2.0, spacing * 0.64);
        if (gableDress) winW = Math.min(winW, 1.45);
        if (spacing - winW < 0.36) winW = Math.max(0.6, spacing - 0.5);
        const winH = clamp(floorStep * 0.46, 0.95, 1.6);
        const isBalconyEdge = balconyEdgeIndices.has(e.index);
        const isLoggiaEdge = loggiaEdgeIndices.has(e.index);
        const isLiteLoggiaEdge = liteLoggiaEdgeIndices.has(e.index);
        const isProtrudingBalconyEdge = protrudingBalconyEdges.has(e.index);
        const f = e.frame;
        const hint: Vec3 = [f.nx, 0, f.nz];
        const skyPale = rgbMix(rgbScale(wallColor, 0.86), [0.96, 0.93, 0.86], 0.68);
        const skyShadow: RGB = [0.17, 0.145, 0.12];
        // Per-edge hash bases (equivalent to `seed ^ hiMix(e.index + k, ·)`,
        // hoisting the imul on the edge index out of the per-bay hot loop).
        const hw1 = seed ^ Math.imul(e.index + 1, 73856093);
        const hw9 = seed ^ Math.imul(e.index + 9, 73856093);
        const hw13 = seed ^ Math.imul(e.index + 13, 73856093);
        const hw17 = seed ^ Math.imul(e.index + 17, 73856093);

        // Gable-end dressing (hero highrise / walkup end walls): brick dado
        // plinth + mortar bed, storey stringcourses and a pale moulded
        // cornice so the end wall reads as a finished facade, not a blank
        // white slab.
        if (gableDress) {
          const dadoTop = Math.min(baseY + 1.05, topY - 1.6);
          if (dadoTop > baseY + 0.45) {
            addWallQuadFlat(trimAcc, f, 0, len, baseY, dadoTop, 0.095, brickDadoColor);
            const mortarY = baseY + (dadoTop - baseY) * 0.52;
            addWallQuadFlat(trimAcc, f, 0, len, mortarY - 0.014, mortarY + 0.014, 0.1, brickDadoMortar);
            addWallQuadFlat(trimAcc, f, 0, len, dadoTop - 0.07, dadoTop + 0.01, 0.105, loggiaFrameColor);
          }
          for (let fl = 1; fl < upperFloors; fl++) {
            const lineY = upperBaseY + fl * floorStep - 0.05;
            if (lineY > topY - 0.6 || lineY < podiumTopY + 0.35) continue;
            addWallQuadFlat(trimAcc, f, 0, len, lineY, lineY + 0.12, 0.1, stringcourseColor);
          }
          const gCorniceY0 = Math.max(podiumTopY + 0.4, topY - 0.46);
          const gCorniceY1 = Math.min(topY - 0.12, gCorniceY0 + 0.24);
          if (gCorniceY1 - gCorniceY0 > 0.08) {
            addWallQuadFlat(trimAcc, f, 0, len, gCorniceY0, gCorniceY1, 0.13, corniceBandColor);
            addWallQuadFlat(trimAcc, f, 0, len, gCorniceY0 - 0.05, gCorniceY0, 0.12, stringcourseColor);
            addWallQuadFlat(trimAcc, f, 0, len, gCorniceY1 - 0.04, gCorniceY1 + 0.02, 0.15, rgbScale(corniceBandColor, 1.06));
          }
        }

        // Horizontal stringcourses between storeys + a crisp cornice band
        // under the roofline (鲁西南 walkup apartment articulation).
        if (isWalkupFacade && !gableDress) {
          const cY0 = Math.max(upperBaseY + 0.4, topY - 0.36);
          const cY1 = Math.min(topY - 0.12, cY0 + 0.2);
          if (cY1 - cY0 > 0.08) {
            // cornice band (pale stone)
            addWallQuadFlat(trimAcc, f, 0, len, cY0, cY1, 0.12, corniceBandColor);
            // thin shadow reveal under the cornice
            addWallQuadFlat(trimAcc, f, 0, len, cY0 - 0.05, cY0, 0.12, stringcourseColor);
            if (!lodFar) {
              // Moulded upper cornice fillet (second projecting step) — hero
              // corridors only; off-corridor buildings keep the single cornice.
              if (isHeroCorridor) {
                addWallQuadFlat(trimAcc, f, 0, len, cY1 - 0.05, cY1 + 0.03, 0.165, rgbScale(corniceBandColor, 1.08));
                // Frieze frieze band + bracket blocks (hero Tier 0 relief)
                if (lodHero && len >= 8) {
                  addWallQuadFlat(trimAcc, f, 0, len, cY0 - 0.2, cY0 - 0.06, 0.105, rgbScale(corniceBandColor, 0.9));
                  const nBr = clamp(Math.round(len / 4.2), 2, 7);
                  for (let k = 0; k < nBr; k++) {
                    const bs = ((k + 0.5) / nBr) * len;
                    addWallQuadFlat(trimAcc, f, bs - 0.12, bs + 0.12, cY0 - 0.34, cY0 - 0.05, 0.14, rgbScale(corniceBandColor, 1.04));
                  }
                }
              }
            }
          }
          if (!lodFar && isHeroCorridor) {
            for (let fl = 1; fl < upperFloors; fl++) {
              const lineY = upperBaseY + fl * floorStep - 0.05;
              if (lineY > topY - 0.5 || lineY < upperBaseY + 0.3) continue;
              addWallQuadFlat(trimAcc, f, 0, len, lineY, lineY + 0.12, 0.1, stringcourseColor);
              // Relief: recessed shadow band under the stringcourse + pale light
              // catch line on top (hero corridors only) so floor bands read as
              // projecting mouldings instead of flat stripes.
              addWallQuadFlat(trimAcc, f, 0, len, lineY - 0.055, lineY, 0.095, facadeRevealColor);
            }
            // Break up long monolithic slabs: vertical break-up pilasters,
            // recessed reveal shadow strips and alternating warm accent bands
            // create two-tone bays across the facade (hero corridors only —
            // off-corridor buildings drop these micro-trims for the tri budget).
            if (len >= 11 && isHeroCorridor) {
              const segments = Math.max(2, Math.round(len / 8.5));
              const segW = len / segments;
              const pTop = Math.max(upperBaseY + 0.6, topY - 0.42);
              const pBot = baseY;
              for (let k = 1; k < segments; k++) {
                const sP = k * segW;
                // recessed reveal shadow strip
                addWallQuadFlat(trimAcc, f, sP - 0.36, sP - 0.26, pBot, pTop, 0.095, facadeRevealColor);
                // break-up pilaster (pale cream stone)
                addWallQuadFlat(trimAcc, f, sP - 0.24, sP + 0.26, pBot, pTop, 0.125, corniceBandColor);
                // alternate bays get a warm sandstone / terracotta accent band
                if (k % 2 === 1) {
                  addWallQuadFlat(trimAcc, f, sP + 0.34, sP + 1.08, pBot, pTop, 0.09, facadeAccentColor);
                }
              }
            }
          }
        }

        // Shot 03 far-skyline highrise articulation: stronger cornice + floor
        // stringcourse contrast, recessed reveal bands and vertical break-up
        // pilasters so the horizon blocks lose their uniform tan grid look.
        if (isShot03Skyline && !gableDress) {
          const sC0 = Math.max(podiumTopY + 0.5, topY - 0.62);
          const sC1 = Math.min(topY - 0.16, sC0 + 0.34);
          if (sC1 - sC0 > 0.1) {
            addWallQuadFlat(trimAcc, f, 0, len, sC0 - 0.08, sC0, 0.105, skyShadow);
            addWallQuadFlat(trimAcc, f, 0, len, sC0, sC1, 0.145, skyPale);
            addWallQuadFlat(trimAcc, f, 0, len, sC1 - 0.05, sC1 + 0.03, 0.175, rgbScale(skyPale, 1.06));
          }
          for (let fl = 1; fl < upperFloors; fl++) {
            const lineY = upperBaseY + fl * floorStep - 0.07;
            if (lineY > topY - 0.8 || lineY < podiumTopY + 0.4) continue;
            addWallQuadFlat(trimAcc, f, 0, len, lineY - 0.07, lineY, 0.095, skyShadow);
            addWallQuadFlat(trimAcc, f, 0, len, lineY, lineY + 0.17, 0.12, skyPale);
          }
          if (len >= 18) {
            const segs = Math.max(2, Math.round(len / 11));
            const segW = len / segs;
            const pTop = Math.max(podiumTopY + 0.6, topY - 0.7);
            for (let k = 1; k < segs; k++) {
              const sP = k * segW;
              addWallQuadFlat(trimAcc, f, sP - 0.32, sP - 0.22, podiumTopY, pTop, 0.09, skyShadow);
              addWallQuadFlat(trimAcc, f, sP - 0.2, sP + 0.22, podiumTopY, pTop, 0.125, skyPale);
            }
          }
        }

        // Far-skyline rich clusters (Shots 03/07/15/19/20 towers): storey
        // stringcourse pairs + vertical pilaster / bay contrast so the brown
        // and tan towers stop reading as identical window grids.
        if (farSkylineRich && !gableDress && !isShot03Skyline) {
          for (let fl = 1; fl < upperFloors; fl++) {
            const lineY = upperBaseY + fl * floorStep - 0.06;
            if (lineY > topY - 0.95 || lineY < podiumTopY + 0.4) continue;
            addWallQuadFlat(trimAcc, f, 0, len, lineY - 0.05, lineY, 0.075, rgbScale(wallColor, 0.5));
            addWallQuadFlat(trimAcc, f, 0, len, lineY, lineY + 0.14, 0.095, skyPale);
          }
          if (len >= 18) {
            const segs = Math.max(2, Math.round(len / 12));
            const segW = len / segs;
            const pTop = Math.max(podiumTopY + 0.7, topY - 0.98);
            for (let k = 1; k < segs; k++) {
              const sP = k * segW;
              addWallQuadFlat(trimAcc, f, sP - 0.24, sP + 0.24, podiumTopY, pTop, 0.105, skyPale);
            }
          }
        }

        // Red-brick dado base + mortar bed + pale stone cap on hero walkup /
        // apartment edges not already dressed by a shopfront or fallback strip
        // (dresses blank side walls e.g. Shot 17 white slab / Shot 02 wall).
        if (
          isOldTownResidential &&
          isHeroCorridor &&
          !lodFar &&
          !streetDressedEdgeIndices.has(e.index) &&
          !realFacadeByEdge.has(e.index)
        ) {
          const dadoTop = Math.min(baseY + 0.95, topY - 1.4);
          if (dadoTop > baseY + 0.4) {
            addWallQuadFlat(trimAcc, f, 0, len, baseY, dadoTop, 0.085, brickDadoColor);
            const mortarY = baseY + (dadoTop - baseY) * 0.5;
            addWallQuadFlat(trimAcc, f, 0, len, mortarY - 0.012, mortarY + 0.012, 0.09, brickDadoMortar);
            addWallQuadFlat(trimAcc, f, 0, len, dadoTop - 0.06, dadoTop + 0.02, 0.1, loggiaFrameColor);
          }
        }

        for (let fl = 0; fl < upperFloors; fl++) {
          if (fl === 0 && streetDressedEdgeIndices.has(e.index)) continue;
          const floorBottom = upperBaseY + fl * floorStep;
          const centerY = floorBottom + floorStep * 0.53;
          const winBottom = centerY - winH * 0.5;
          const winTop = centerY + winH * 0.5;
          if (winTop > topY - 0.25) continue;
          // Floors sitting behind the highrise stone podium skirt: the skirt
          // (out 0.06) covers the wall plane, so skip the hidden windows and
          // keep the podium base clean (no balconies / window slivers).
          if (winBottom < podiumTopY - 0.1) continue;
          const floorLitBias = hash01(hw17 ^ Math.imul(fl * 13 + 1, 19349663), 0x6a09e667);
          // Dusk warm-window lift: a modest upward nudge of the lit-pool draw
          // probability with a steeper per-floor spread, so "lit" storeys reach
          // the full warm pool while others keep natural dark-room variation.
          const litChance = clamp01(baseLitChance * (0.44 + floorLitBias * 1.02) + 0.18);

          for (let bay = 0; bay < bays; bay++) {
            const sC = (bay + 0.5) * spacing;
            const sA = sC - winW * 0.5;
            const sB = sC + winW * 0.5;
            if (sA < 0.25 || sB > len - 0.25) continue;
            const loggiaBay =
              isLoggiaEdge && !lodFar && floorStep >= 2.4 && bay % 2 === 0 && spacing >= 2.2;
            const liteLoggiaBay =
              isLiteLoggiaEdge && !lodFar && floorStep >= 2.4 && bay % 3 === 0 && spacing >= 2.4;
            if (loggiaBay) {
              // Recessed balcony loggia (鲁西南 walkup apartment): dark recessed
              // interior, glazed sliding-door opening, light concrete slab /
              // lintel / side piers and a slim steel rail — all merged into the
              // trim bucket (no extra draw calls).
              const lw = Math.min(spacing * 0.78, 2.8);
              const lS0 = Math.max(0.12, sC - lw * 0.5);
              const lS1 = Math.min(len - 0.12, sC + lw * 0.5);
              const lY0 = floorBottom + 0.16;
              const lY1 = Math.min(topY - 0.3, floorBottom + floorStep - 0.1);
              if (lS1 - lS0 > 1.4 && lY1 - lY0 > 1.1) {
                addWallQuadFlat(trimAcc, f, lS0, lS1, lY0, lY1, 0.036, loggiaShadowColor);
                const dS0 = lS0 + (lS1 - lS0) * 0.16;
                const dS1 = lS1 - (lS1 - lS0) * 0.16;
                const dY0 = lY0 + 0.06;
                const dY1 = lY1 - 0.44;
                if (dY1 - dY0 > 0.6) {
                  // Per-bay interior warmth: some loggias read as warm
                  // curtained / amber-lit rooms, others cool slate glass.
                  const lgR = hash01(seed ^ hiMix(e.index + 23, fl * 37 + bay * 11), 0x6f4f2c1b);
                  const warmLog = lgR < 0.42;
                  const lGlass = warmLog
                    ? rgbMix(loggiaGlassColor, hexToRgb(lgR < 0.18 ? '#E2C08E' : '#C79E6C', '#C79E6C'), 0.4 + lgR * 0.45)
                    : rgbMix(loggiaGlassColor, hexToRgb('#9FB4C2', '#9FB4C2'), 0.15 + lgR * 0.3);
                  // Non-hero loggias (beyond the recess quad already emitted):
                  // single glazing quad; hero corridors keep the full framed
                  // sliding-door unit below.
                  if (isHeroCorridor) addWallQuadFlat(trimAcc, f, dS0, dS1, dY0, dY1, 0.05, lGlass);
                  const dm = (dS0 + dS1) * 0.5;
                  const dwLog = dS1 - dS0;
                  const frameCol = rgbScale(loggiaFrameColor, 0.94);
                  if (isHeroCorridor) {
                    addWallQuadFlat(trimAcc, f, dm - 0.035, dm + 0.035, dY0, dY1, 0.062, frameCol);
                    // Deep slab lip underside (hero Tier 0 double-detail).
                    if (lodHero) {
                      addWallQuadFlat(trimAcc, f, lS0 - 0.16, lS1 + 0.16, lY0 - 0.22, lY0 - 0.16, 0.07, rgbScale(loggiaFrameColor, 0.72));
                    }
                  }
                  // Hero old-town apartment loggias: pale roller-blind / rail
                  // shadow band at the head of the glazing.
                  if (isHeroCorridor && lodHero && inSpawnCore && archetype === 'old_town_house' && dwLog > 0.9 && dY1 - dY0 > 1.2) {
                    const lBlindH = Math.min(0.32, (dY1 - dY0) * 0.2);
                    addWallQuadFlat(
                      trimAcc,
                      f,
                      dS0,
                      dS1,
                      dY1 - lBlindH,
                      dY1,
                      0.056,
                      rgbMix(lGlass, loggiaFrameColor, warmLog ? 0.55 : 0.42),
                    );
                  }
                  // Mullion subdivisions + transom + pale roller-blind band so
                  // the recessed glazing reads as a framed sliding-door /
                  // window unit, not a 2-storey black picture box.
                  if (isHeroCorridor && lodHero && archetype === 'street_shophouse' && dwLog > 0.9) {
                    for (const frac of [0.27, 0.73]) {
                      const ms = dS0 + dwLog * frac;
                      addWallQuadFlat(trimAcc, f, ms - 0.028, ms + 0.028, dY0, dY1, 0.062, frameCol);
                    }
                    const ty = dY0 + (dY1 - dY0) * 0.62;
                    addWallQuadFlat(trimAcc, f, dS0, dS1, ty - 0.03, ty + 0.03, 0.062, frameCol);
                    const blindH = Math.min(0.34, (dY1 - dY0) * 0.22);
                    if (dY1 - dY0 > 1.2) {
                      addWallQuadFlat(trimAcc, f, dS0, dS1, dY1 - blindH, dY1, 0.056, rgbMix(loggiaGlassColor, loggiaFrameColor, 0.42));
                    }
                  }
                }
                // light concrete slab, lintel and side piers (hero only —
                // off-corridor loggias keep recess + glazing only).
                if (isHeroCorridor) {
                  addWallQuadFlat(trimAcc, f, lS0, lS1, lY0 - 0.16, lY0, 0.08, loggiaFrameColor);
                  addWallQuadFlat(trimAcc, f, lS0, lS1, lY1, lY1 + 0.16, 0.08, loggiaFrameColor);
                  // slim steel balcony rail across the loggia opening
                  const railY = lY0 + 0.62;
                  addWallQuadFlat(trimAcc, f, lS0, lS1, railY, railY + 0.06, 0.085, loggiaRailColor);
                  if (archetype === 'old_town_house' && lodHero) {
                    // Vertical rail posts + mid rail give the recessed balcony
                    // real railing depth on hero walkups (Shots 01/19).
                    const postTop = railY + 0.06;
                    const postBot = lY0 + 0.02;
                    for (const frac of [0.1, 0.9]) {
                      const ps = lS0 + (lS1 - lS0) * frac;
                      addWallQuadFlat(trimAcc, f, ps - 0.028, ps + 0.028, postBot, postTop, 0.09, loggiaRailColor);
                    }
                  }
                }
                balconyCount++;
              }
            } else if (liteLoggiaBay) {
              // Lightweight recessed balcony band: dark recess + glazing +
              // pale slab lip + thin steel rail with 2 posts (6 quads).
              const lw = Math.min(spacing * 0.76, 2.5);
              const lS0 = Math.max(0.12, sC - lw * 0.5);
              const lS1 = Math.min(len - 0.12, sC + lw * 0.5);
              const lY0 = floorBottom + 0.16;
              const lY1 = Math.min(topY - 0.28, floorBottom + floorStep - 0.12);
              if (lS1 - lS0 > 1.3 && lY1 - lY0 > 1.1) {
                const lgR2 = hash01(seed ^ hiMix(e.index + 29, fl * 41 + bay * 13), 0x3b9e2c4d);
                const lGlass2 = lgR2 < 0.42
                  ? rgbMix(loggiaGlassColor, hexToRgb(lgR2 < 0.18 ? '#E2C08E' : '#C79E6C', '#C79E6C'), 0.4 + lgR2 * 0.42)
                  : rgbMix(loggiaGlassColor, hexToRgb('#9FB4C2', '#9FB4C2'), 0.15 + lgR2 * 0.28);
                addWallQuadFlat(trimAcc, f, lS0, lS1, lY0, lY1, 0.038, loggiaShadowColor);
                addWallQuadFlat(trimAcc, f, lS0 + 0.1, lS1 - 0.1, lY0 + 0.04, lY1 - 0.3, 0.048, lGlass2);
                addWallQuadFlat(trimAcc, f, lS0 - 0.08, lS1 + 0.08, lY0 - 0.14, lY0, 0.075, loggiaFrameColor);
                const railY = lY0 + 0.62;
                addWallQuadFlat(trimAcc, f, lS0, lS1, railY, railY + 0.055, 0.082, loggiaRailColor);
                balconyCount++;
              }
            } else {
              // window pane mapped to one 4×4 atlas bay (v0 = top, v1 = bottom;
              // u0 at the viewer-left sB end, u1 at the viewer-right sA end)
              // Dusk illumination: bias upper-floor bays toward the warm lit-room
              // variants (6 of 16 bays carry emissive windows) and cluster them
              // per floor so some storeys glow warmly while others stay dark.
              const wVarHash = hash01(hw9 ^ Math.imul(fl * 43 + bay * 17, 19349663), 0x3c6ef372);
              const wLitHash = hash01(hw13 ^ Math.imul(fl * 29 + bay * 5, 19349663), 0x2545f491);
              const wb = 0.9 + wVarHash * 0.1;
              const wcR = clamp01(wb * (0.94 + windowBaseColor[0] * 0.15));
              const wcG = clamp01(wb * (0.96 + windowBaseColor[1] * 0.15));
              const wcB = clamp01(wb * (0.98 + windowBaseColor[2] * 0.15));
              let variantIndex: number;
              if (litBays.length > 0 && wLitHash < litChance) {
                variantIndex = litBays[Math.floor(wVarHash * litBays.length) % litBays.length]!;
              } else {
                variantIndex =
                  unlitWindowBays[Math.floor(wVarHash * unlitWindowBays.length) % unlitWindowBays.length]!;
              }
              const wuv = WINDOW_BAY_UV_TABLE[variantIndex & 15]!;
              addWallQuadUVF3(
                windowAcc,
                f,
                sA,
                sB,
                winBottom,
                winTop,
                0.035,
                wcR,
                wcG,
                wcB,
                wuv.u1,
                wuv.v1,
                wuv.u0,
                wuv.v1,
                wuv.u0,
                wuv.v0,
                wuv.u1,
                wuv.v0,
              );
              windowCount++;
              if (isShot03Skyline) {
                // Crisp recessed frame: dark reveal border behind the pane +
                // pale stone sill band for depth on the far skyline blocks.
                addWallQuadFlat(trimAcc, f, sA - 0.16, sB + 0.16, winBottom - 0.1, winTop + 0.16, 0.032, skyShadow);
                addWallQuadFlat(trimAcc, f, sA - 0.22, sB + 0.22, winBottom - 0.22, winBottom - 0.07, 0.058, skyPale);
              }
              // Window surrounds (hero corridors only — off-corridor windows
              // rely on the window atlas frame to keep triangles lean):
              //  - low-rise old-town houses: traditional grey-brick lintel /
              //    sill / jamb trim (Shot 13 upper wall);
              //  - apartment slabs / wings: dark recessed reveal shadow + pale
              //    sill & lintel bands (Shot 17 white slab / Shot 03 wings).
              if (isOldTownResidential && !isApartmentSlab && isHeroCorridor && !lodFar) {
                const bOut = 0.06;
                const brickQuad = (
                  sa: number,
                  sb: number,
                  ya: number,
                  yb: number,
                ): void => {
                  addWallQuadFlat(trimAcc, f, sa, sb, ya, yb, bOut, brickTrimColor);
                };
                brickQuad(sA - 0.15, sB + 0.15, winTop + 0.03, winTop + 0.23); // lintel
                brickQuad(sA - 0.15, sB + 0.15, winBottom - 0.19, winBottom - 0.04); // sill
                if (lodHero) {
                  brickQuad(sA - 0.17, sA - 0.02, winBottom - 0.04, winTop + 0.03); // left jamb
                  brickQuad(sB + 0.02, sB + 0.17, winBottom - 0.04, winTop + 0.03); // right jamb
                }
              } else if ((isWalkupFacade || gableDress) && isHeroCorridor && !lodFar) {
                if (isApartmentSlab || gableDress) {
                  // recessed dark reveal behind the window (reads as depth)
                  addWallQuadFlat(trimAcc, f, sA - 0.16, sB + 0.16, winBottom - 0.16, winTop + 0.16, 0.03, [0.075, 0.07, 0.06]);
                }
                addWallQuadFlat(trimAcc, f, sA - 0.1, sB + 0.1, winBottom - 0.1, winBottom - 0.03, 0.07, loggiaFrameColor);
                if (lodHero && fl === 0) {
                  // crisp 3D projecting sill band + rain-hood eyebrow on the
                  // first upper storey (street-level hero relief)
                  addWallQuadFlat(trimAcc, f, sA - 0.12, sB + 0.12, winBottom - 0.12, winBottom - 0.03, 0.115, rgbScale(loggiaFrameColor, 0.94));
                  addWallQuadFlat(trimAcc, f, sA - 0.14, sB + 0.14, winTop + 0.05, winTop + 0.15, 0.105, rgbScale(loggiaFrameColor, 1.05));
                }
                if (fl === 0 && archetype === 'street_shophouse') {
                  // protruding-sill drop shadow on the first upper floor of
                  // hero shop rows (Shots 01/02/08/13/19).
                  addWallQuadFlat(trimAcc, f, sA - 0.1, sB + 0.1, winBottom - 0.16, winBottom - 0.1, 0.058, rgbScale(stringcourseColor, 0.68));
                }
              }
              // Protruding balcony band in front of the existing window bay
              // (spawn-corridor street shophouses, Shots 01/02/19): slab +
              // parapet + thin rail, windows/emissive stay intact for dusk.
              if (
                isProtrudingBalconyEdge &&
                !lodFar &&
                floorStep >= 2.5 &&
                bay % 2 === 0 &&
                floorBottom >= podiumTopY - 0.05
              ) {
                const bw = Math.min(spacing * 0.78, 2.85);
                const bS0 = Math.max(0.15, sC - bw * 0.5);
                const bS1 = Math.min(len - 0.15, sC + bw * 0.5);
                if (bS1 - bS0 > 1.4) {
                  const baseWall = rgbScale(wallColor, 0.78);
                  const slabC = rgbMix(baseWall, hexToRgb('#A8A296', '#A8A296'), 0.42);
                  const paraC = rgbMix(baseWall, hexToRgb('#8B8579', '#8B8579'), 0.5);
                  const copC = rgbMix(paraC, hexToRgb('#D9D3C5', '#D9D3C5'), 0.5);
                  const railC = hexToRgb('#3C4144', '#3C4144');
                  addWallQuadFlat(trimAcc, f, bS0, bS1, floorBottom, floorBottom + 0.12, 0.62, slabC);
                  addWallQuadFlat(trimAcc, f, bS0, bS1, floorBottom + 0.12, floorBottom + 0.46, 0.62, paraC);
                  addWallQuadFlat(trimAcc, f, bS0, bS1, floorBottom + 0.46, floorBottom + 0.5, 0.63, copC);
                  addWallQuadFlat(trimAcc, f, bS0, bS1, floorBottom + 0.92, floorBottom + 0.98, 0.63, railC);
                  for (const frac of [0.14, 0.86]) {
                    const ps = bS0 + (bS1 - bS0) * frac;
                    addWallQuadFlat(trimAcc, f, ps - 0.028, ps + 0.028, floorBottom + 0.46, floorBottom + 0.92, 0.63, railC);
                  }
                  balconyCount++;
                }
              }
            }

            // Highrise balconies: protruding slab + low solid parapet lip +
            // steel balustrade bars + coping handrail. Skipped over the stone
            // podium skirt (podium stays a clean entrance base) and coloured
            // from the un-boosted facade tone so no blank near-white panels
            // ever appear against the podium wall.
            if (
              isBalconyEdge &&
              !lodFar &&
              floorStep >= 2.5 &&
              bay % 2 === 0 &&
              floorBottom >= podiumTopY - 0.05
            ) {
              const bw = Math.min(spacing * 0.78, 2.9);
              const bS0 = Math.max(0.15, sC - bw * 0.5);
              const bS1 = Math.min(len - 0.15, sC + bw * 0.5);
              if (bS1 - bS0 > 1.4) {
                // `wallColor` is pre-boosted 1.26x for the textured wall map;
                // the trim bucket has no map, so derive concrete tones from
                // the un-boosted facade colour.
                const baseWall =
                  wallBucket === 'corrugated' ? rgbScale(wallColor, 0.9) : rgbScale(wallColor, 0.78);
                const slabColor = rgbMix(baseWall, hexToRgb('#A8A296', '#A8A296'), 0.42);
                const parapetColor = rgbMix(baseWall, hexToRgb('#8B8579', '#8B8579'), 0.5);
                const copingColor = rgbMix(parapetColor, hexToRgb('#D9D3C5', '#D9D3C5'), 0.5);
                const railColor = hexToRgb('#3C4144', '#3C4144');
                if (isHeroCorridor && !lodFar) {
                  // Hero highrise balcony kit (lean 10-quad build): slab front
                  // edge + soffit, solid parapet lip + pale coping strip, two
                  // cheek returns, steel balustrade bars and a top handrail.
                  const span = bS1 - bS0;
                  addWallQuadFlat(trimAcc, f, bS0, bS1, floorBottom, floorBottom + 0.13, 0.86, rgbScale(slabColor, 0.82));
                  addWallQuadFlat(trimAcc, f, bS0, bS1, floorBottom + 0.13, floorBottom + 0.42, 0.86, parapetColor);
                  addWallQuadFlat(trimAcc, f, bS0, bS1, floorBottom + 0.42, floorBottom + 0.47, 0.88, copingColor);
                  // Side cheek returns give the balcony real 3-D depth from
                  // oblique street angles.
                  trimAcc.addQuad(
                    edgePoint(f, bS0, 0.02, floorBottom),
                    edgePoint(f, bS0, 0.86, floorBottom),
                    edgePoint(f, bS0, 0.86, floorBottom + 1.04),
                    edgePoint(f, bS0, 0.02, floorBottom + 1.04),
                    rgbScale(parapetColor, 0.84),
                    undefined,
                    [-f.dx, 0, -f.dz],
                  );
                  trimAcc.addQuad(
                    edgePoint(f, bS1, 0.02, floorBottom),
                    edgePoint(f, bS1, 0.86, floorBottom),
                    edgePoint(f, bS1, 0.86, floorBottom + 1.04),
                    edgePoint(f, bS1, 0.02, floorBottom + 1.04),
                    rgbScale(parapetColor, 0.9),
                    undefined,
                    [f.dx, 0, f.dz],
                  );
                  // Steel balustrade bars between the lip and the handrail.
                  const bars = 2;
                  for (let k = 0; k < bars; k++) {
                    const sb = bS0 + ((k + 0.5) / bars) * span;
                    addWallQuadFlat(trimAcc, f, sb - 0.03, sb + 0.03, floorBottom + 0.47, floorBottom + 1.04, 0.85, railColor);
                  }
                  // Top handrail / concrete coping bar.
                  addWallQuadFlat(trimAcc, f, bS0, bS1, floorBottom + 1.04, floorBottom + 1.13, 0.88, copingColor);
                } else if (farSkyline) {
                  // Distant-skyline highrise LOD: one crisp band per balcony
                  // (mixed parapet/coping tone) keeps the horizontal rhythm at
                  // far distance while saving 4 tris per balcony.
                  addWallQuadFlat(trimAcc, f, bS0, bS1, floorBottom + 0.05, floorBottom + 1.14, 0.86, rgbMix(parapetColor, copingColor, 0.5));
                } else {
                  // Off-corridor LOD: two flush quads (solid balustrade +
                  // bright coping strip) replace the 5-box slab/parapet/
                  // handrail kit — saves ~15 tris per balcony on distant
                  // highrises while keeping the horizontal band readable.
                  addWallQuadFlat(trimAcc, f, bS0, bS1, floorBottom + 0.05, floorBottom + 1.04, 0.86, parapetColor);
                  addWallQuadFlat(trimAcc, f, bS0, bS1, floorBottom + 1.04, floorBottom + 1.14, 0.86, copingColor);
                }
                balconyCount++;
              }
            }

            // Street shophouse / hero walkup details: AC outdoor unit +
            // security grille cage (AC boxes on ~30 % bays, cages ~36 %).
            const wantsFacadeFixtures =
              (((archetype === 'street_shophouse' && height <= 28) || isApartmentSlab) &&
                isHeroCorridor &&
                !lodFar);
            if (wantsFacadeFixtures && !loggiaBay) {
              const acRoll = hash01(seed ^ hiMix(e.index + 3, fl * 53 + bay * 11), 0x2f9a);
              if (acRoll < 0.3) {
                const unitW = 0.78;
                const unitH = 0.54;
                const acColor = rgbJitter(hexToRgb('#D2D1CA', '#D2D1CA'), rand, 0.04, 0.01);
                const rightS = sC + winW * 0.5 + 0.08;
                const leftS = sC - winW * 0.5 - 0.08 - unitW;
                const acS0 = rightS + unitW <= len - 0.15 ? rightS : leftS >= 0.15 ? leftS : -1;
                if (acS0 >= 0) {
                  const acY0 = winBottom + 0.04;
                  // Lean 3-quad outdoor unit: front louvre face + top + bottom.
                  addWallQuadFlat(trimAcc, f, acS0, acS0 + unitW, acY0, acY0 + unitH, 0.32, acColor);
                  trimAcc.addQuad(
                    edgePoint(f, acS0, 0.02, acY0 + unitH),
                    edgePoint(f, acS0 + unitW, 0.02, acY0 + unitH),
                    edgePoint(f, acS0 + unitW, 0.32, acY0 + unitH),
                    edgePoint(f, acS0, 0.32, acY0 + unitH),
                    acColor,
                    undefined,
                    [0, 1, 0],
                  );
                  acCount++;
                }
              }
              const cageRoll = hash01(seed ^ hiMix(e.index + 5, fl * 67 + bay * 13), 0x7a31);
              if (cageRoll < 0.22) {
                const cageOut = 0.14;
                const cageColor = hexToRgb('#4C5154', '#4C5154');
                const g0 = winBottom + 0.02;
                const g1 = winTop - 0.02;
                const gA = Math.max(0.08, sA + 0.04);
                const gB = Math.min(len - 0.08, sB - 0.04);
                const bar = 0.03;
                if (gB - gA < 0.35 || g1 - g0 < 0.5) {
                  // window too small for an inset cage — skip cleanly
                } else {
                // top rail + left/right vertical bars (3 quads keep the cage
                // outline strictly inside the window frame at low cost)
                addWallQuadFlat(trimAcc, f, gA, gB, g1 - bar, g1, cageOut, cageColor);
                for (const vx of [gA, gB - bar]) {
                  addWallQuadFlat(trimAcc, f, vx, vx + bar, g0, g1, cageOut, cageColor);
                }
                cageCount++;
                }
              }
            }
          }
        }
      }
    }

    prof.windowsMs += nowMs() - segT; segT = nowMs();
    /* ---- ground-floor shopfronts on street-front edges ---- */
    if (hasShops) {
      const floorLimit = baseY + groundH;
      const signTop = floorLimit - 0.16;
      const signBottom = signTop - SIGN_HEIGHT_M;
      const awningY = signBottom - 0.06;
      const panelBottom = baseY + 0.34;
      const panelTop = awningY - 0.12;
      const signFrameColor = hexToRgb('#2B2E30', '#2B2E30');
      const mullionColor = hexToRgb('#23282B', '#23282B');
      const shutterOpenColor = hexToRgb('#9A9B94', '#9A9B94');
      const shutterClosedColor = hexToRgb('#82837E', '#82837E');
      // Warm stone pilaster piers + dark stone stall riser under the glazing:
      // frame every ground-floor commercial bay so no bare wall strip or
      // unpainted gap panel ever shows between / below the shop bays.
      const shopPilasterColor = hexToRgb('#867E6F', '#867E6F');
      const shopStallRiserColor = hexToRgb('#4C4A44', '#4C4A44');

      for (const e of shopEdges) {
        // Real street-view facade: no procedural shopfront glass, horizontal
        // lightbox, awning or vertical sign overlays on photographed edges.
        if (realFacadeByEdge.has(e.index)) continue;
        const f = e.frame;
        const hint: Vec3 = [f.nx, 0, f.nz];
        const bays = buildShopBays(e, seed);

        for (let bi = 0; bi < bays.length; bi++) {
          const bay = bays[bi]!;
          const bayLen = bay.s1 - bay.s0;
          if (bayLen < 0.9) continue;
          const chosen = chooseSignSlot(bay.unit, bay.seed, signAtlas);
          const status = chosen.status;
          const glassBase = glassPalette[Math.floor(hash01(bay.seed, 0xabc1) * glassPalette.length) % glassPalette.length]!;
          // Lift the glass tint a touch so afternoon glazing reads as blue-grey
          // glass with sky reflection instead of a solid black hole.
          const glassTint = rgbMix(glassBase, [0.09, 0.12, 0.14], 0.22);
          shopCount++;
          const farShop = lodFar;

          // Panel area (with margins so wall piers stay visible between bays)
          const pS0 = bay.s0 + 0.14;
          const pS1 = bay.s1 - 0.14;
          const pS = Math.max(0.5, pS1 - pS0);
          const panelH = Math.max(0.8, panelTop - panelBottom);
          const panelLen = pS;

          // Stone pilaster piers on each bay boundary + a dark stone stall
          // riser under the glazing: every commercial ground bay is framed by
          // masonry so no bare wall strip or blank panel shows between bays.
          {
            const pierTop = bayLen >= 1.6 ? awningY - 0.1 : signBottom - 0.04;
            const pierY0 = baseY;
            const pierY1 = Math.max(pierY0 + 0.5, pierTop);
            const pierBounds: Array<[number, number]> = [[bay.s0 - 0.11, bay.s0 + 0.11]];
            if (bi === bays.length - 1) pierBounds.push([bay.s1 - 0.11, bay.s1 + 0.11]);
            for (const [rawS0, rawS1] of pierBounds) {
              const s0c = Math.max(0, rawS0);
              const s1c = Math.min(e.len, rawS1);
              if (s1c - s0c < 0.08) continue;
              addWallQuadFlat(trimAcc, f, s0c, s1c, pierY0, pierY1, 0.13, shopPilasterColor);
              if (!farShop && lodHero) {
                // shaded top cap strip (crisp pilaster depth vs flat strip)
                addWallQuadFlat(trimAcc, f, s0c, s1c, pierY1 - 0.1, pierY1, 0.16, rgbScale(shopPilasterColor, 1.08));
              }
            }
            addWallQuadUVF(
              trimAcc,
              f,
              pS0,
              pS0 + panelLen,
              baseY,
              panelBottom + 0.02,
              0.055,
              shopStallRiserColor,
              pS0,
              0,
              pS0 + panelLen,
              0,
              pS0 + panelLen,
              panelBottom + 0.02 - baseY,
              pS0,
              panelBottom + 0.02 - baseY,
            );
          }

          // Warm storefront interior glow: each shopfront quad maps into the
          // emissive glow atlas (flipY = false, v0 = top edge). Open bays use
          // one of the six lit interior cells, the glass under a half-closed
          // shutter uses the dim cell and closed roller shutters use the black
          // cell so they never glow at dusk.
          const openGlowCell =
            Math.floor(hash01(bay.seed, 0x5bd1e995) * SHOP_GLOW_OPEN_CELLS) % SHOP_GLOW_OPEN_CELLS;
          const openGlowUV = getShopGlowUV(openGlowCell);
          const dimGlowUV = getShopGlowUV(SHOP_GLOW_DIM_CELL);
          const darkGlowUV = getShopGlowUV(SHOP_GLOW_DARK_CELL);

          if (status === 'open') {
            // Warm lit shop interior back plane (still mapped into the glow
            // atlas so it emits warmly at dusk): reads as a convenience-store
            // interior in afternoon daylight instead of a slate-blue slab.
            const toneRoll = hash01(bay.seed, 0x3c6ef372);
            const warmTone =
              SHOP_INTERIOR_TONES[Math.floor(toneRoll * SHOP_INTERIOR_TONES.length) % SHOP_INTERIOR_TONES.length]!;
            const backTint = rgbMix([0.025, 0.042, 0.062], warmTone, 0.36);
            shopAcc.addQuad(
              edgePoint(f, pS0, 0.035, panelBottom),
              edgePoint(f, pS0 + panelLen, 0.035, panelBottom),
              edgePoint(f, pS0 + panelLen, 0.035, panelTop),
              edgePoint(f, pS0, 0.035, panelTop),
              backTint,
              [
                [openGlowUV.u0, openGlowUV.v1],
                [openGlowUV.u1, openGlowUV.v1],
                [openGlowUV.u1, openGlowUV.v0],
                [openGlowUV.u0, openGlowUV.v0],
              ],
              hint,
            );
            // Framed recess: aluminium mullions/transom, glazed door leaf +
            // handle, counter + lit shelving with goods and a poster strip.
            // Far-background bays (LOD tier 2) keep only the glow-atlas pane.
            if (!farShop) {
              appendShopInteriorDetail(
                trimAcc,
                f,
                hint,
                pS0,
                pS0 + panelLen,
                panelBottom,
                panelTop,
                0.05,
                bay.seed,
                isHeroCorridor ? 2 : 0,
                bay.unit?.business_kind,
                shopAcc,
                openGlowUV,
              );
            }
          } else if (status === 'half_closed') {
            // Half-closed bay: shutter ribs + transom frame + door jamb.
            if (!farShop) {
              appendShopInteriorDetail(
                trimAcc,
                f,
                hint,
                pS0,
                pS0 + panelLen,
                panelBottom,
                panelTop,
                0.05,
                bay.seed,
                isHeroCorridor ? 1 : 0,
                bay.unit?.business_kind,
                shopAcc,
                null,
              );
            }
            // Roller shutter down over the top ~62 %, glass below
            const splitY = panelBottom + panelH * 0.38;
            shopAcc.addQuad(
              edgePoint(f, pS0, 0.035, splitY),
              edgePoint(f, pS0 + panelLen, 0.035, splitY),
              edgePoint(f, pS0 + panelLen, 0.035, panelTop),
              edgePoint(f, pS0, 0.035, panelTop),
              rgbJitter(shutterOpenColor, rand, 0.04, 0.01),
              [
                [darkGlowUV.u0, darkGlowUV.v1],
                [darkGlowUV.u1, darkGlowUV.v1],
                [darkGlowUV.u1, darkGlowUV.v0],
                [darkGlowUV.u0, darkGlowUV.v0],
              ],
              hint,
            );
            shopAcc.addQuad(
              edgePoint(f, pS0, 0.035, panelBottom),
              edgePoint(f, pS0 + panelLen, 0.035, panelBottom),
              edgePoint(f, pS0 + panelLen, 0.035, splitY),
              edgePoint(f, pS0, 0.035, splitY),
              glassTint,
              [
                [dimGlowUV.u0, dimGlowUV.v1],
                [dimGlowUV.u1, dimGlowUV.v1],
                [dimGlowUV.u1, dimGlowUV.v0],
                [dimGlowUV.u0, dimGlowUV.v0],
              ],
              hint,
            );
          } else {
            // Vacant: full roller shutter (no emissive)
            shopAcc.addQuad(
              edgePoint(f, pS0, 0.035, panelBottom),
              edgePoint(f, pS0 + panelLen, 0.035, panelBottom),
              edgePoint(f, pS0 + panelLen, 0.035, panelTop),
              edgePoint(f, pS0, 0.035, panelTop),
              rgbJitter(shutterClosedColor, rand, 0.04, 0.01),
              [
                [darkGlowUV.u0, darkGlowUV.v1],
                [darkGlowUV.u1, darkGlowUV.v1],
                [darkGlowUV.u1, darkGlowUV.v0],
                [darkGlowUV.u0, darkGlowUV.v0],
              ],
              hint,
            );
          }

          // Sign lightbox backing frame
          const signS0 = bay.s0 + 0.1;
          const signS1 = bay.s1 - 0.1;
          const signLen = Math.max(0.5, signS1 - signS0);
          addWallQuadFlat(trimAcc, f, signS0, signS1, signBottom - 0.04, signTop + 0.04, 0.1, signFrameColor);
          if (!farShop && lodHero) {
            addWallQuadFlat(trimAcc, f, signS0, signS1, signTop + 0.04, signTop + 0.07, 0.13, rgbScale(signFrameColor, 1.5));
          }

          // Sign face mapped into the sign atlas (viewer reads left -> right:
          // viewer-left is the larger-s end of the edge)
          if (signAtlas) {
            // Clamp into a real, painted sign-atlas cell. A matched POI slot or
            // a deterministic open-shop fallback keeps every sign face on a
            // coloured atlas cell (never an unpainted / blank white quad).
            const slotId = isValidSignSlot(signAtlas, chosen.slotId)
              ? Math.floor(chosen.slotId)
              : openSignSlotFallback(bay.seed);
            const uv = getSlotUV(slotId);
            const sL = bay.s1 - 0.14;
            const sR = bay.s0 + 0.14;
            const outSign = 0.127;
            signAcc.addQuad(
              edgePoint(f, sL, outSign, signTop), // TL
              edgePoint(f, sR, outSign, signTop), // TR
              edgePoint(f, sR, outSign, signBottom), // BR
              edgePoint(f, sL, outSign, signBottom), // BL
              [1, 1, 1],
              [
                [uv.u0, uv.v0],
                [uv.u1, uv.v0],
                [uv.u1, uv.v1],
                [uv.u0, uv.v1],
              ],
              hint,
            );
            signCount++;
          }

          // 0.45 m projecting awning
          if (bayLen >= 1.6 && !farShop) {
            const aS0 = bay.s0 + 0.06;
            const aS1 = bay.s1 - 0.06;
            const aColor = rgbJitter(hexToRgb(pickHex(AWNING_PALETTE, rand), '#9E3A2C'), rand, 0.05, 0.02);
            const underColor = rgbScale(aColor, 0.72);
            const yTop = awningY;
            const yOut = yTop - AWNING_DROP_M;
            const o0 = 0.03;
            const o1 = AWNING_DEPTH_M;
            // top face
            trimAcc.addQuad(
              edgePoint(f, aS0, o0, yTop),
              edgePoint(f, aS1, o0, yTop),
              edgePoint(f, aS1, o1, yOut),
              edgePoint(f, aS0, o1, yOut),
              aColor,
              [
                [aS0, 0],
                [aS1, 0],
                [aS1, o1],
                [aS0, o1],
              ],
              [0, 1, 0],
            );
            // underside
            trimAcc.addQuad(
              edgePoint(f, aS0, o0, yTop - 0.04),
              edgePoint(f, aS1, o0, yTop - 0.04),
              edgePoint(f, aS1, o1, yOut - 0.04),
              edgePoint(f, aS0, o1, yOut - 0.04),
              underColor,
              undefined,
              [0, -1, 0],
            );
            // front valance — striped on ~60 % of bays (café / convenience
            // store awning stripes) else a plain solid band.
            const striped = hash01(bay.seed, 0x5be0cd19) < 0.6;
            if (striped) {
              const stripes = 3;
              for (let k = 0; k < stripes; k++) {
                const sA = aS0 + ((aS1 - aS0) * k) / stripes;
                const sB = aS0 + ((aS1 - aS0) * (k + 1)) / stripes;
                addWallQuadFlat(trimAcc, f, sA, sB, yOut - 0.15, yOut, o1, k % 2 === 0 ? aColor : SHOP_AWNING_STRIPE);
              }
            } else {
              addWallQuadFlat(trimAcc, f, aS0, aS1, yOut - 0.14, yOut, o1, aColor);
            }
            // slim dark steel end brackets under the awning (hero Tier 0)
            for (const bS of lodHero ? [aS0 + 0.06, aS1 - 0.06] : []) {
              trimAcc.addQuad(
                edgePoint(f, bS - 0.025, o0, yTop - 0.06),
                edgePoint(f, bS + 0.025, o0, yTop - 0.06),
                edgePoint(f, bS + 0.025, o1, yOut - 0.06),
                edgePoint(f, bS - 0.025, o1, yOut - 0.06),
                mullionColor,
                undefined,
                [0, -0.6, 0.8],
              );
            }
          }

          // Protruding double-sided vertical shop lightbox (竖牌灯箱) on
          // non-photographed commercial street-front bays.
          const vSignRoll = hash01(bay.seed, 0x1c9dc5e3);
          if (!farShop && vSignRoll < VERTICAL_SIGN_CHANCE && bayLen >= 1.5) {
            const topLimit = Math.min(6.0, topY - 0.12);
            const maxSpan = topLimit - 3.6;
            if (maxSpan >= 1.6) {
              const rA = hash01(bay.seed, 0x6a09e667);
              const rB = hash01(bay.seed, 0xbb67ae85);
              const rC = hash01(bay.seed, 0x3c6ef372);
              const rD = hash01(bay.seed, 0xa54ff53a);
              const rE = hash01(bay.seed, 0x510e527f);
              const sSign = clamp(
                rD < 0.5 ? bay.s0 + 0.22 : bay.s1 - 0.22,
                0.2,
                Math.max(0.2, e.len - 0.2),
              );
              const vsH = Math.min(1.6 + rA * 0.8, maxSpan); // 1.6 .. 2.4 m
              const vsBottom = 3.6 + rB * Math.max(0, maxSpan - vsH);
              const vsTop = vsBottom + vsH;
              const outInner = 0.15;
              const outOuter = 0.45 + rC * 0.5; // 0.45 .. 0.95 m protrusion
              const thickness = 0.09;
              const s0 = sSign - thickness * 0.5;
              const s1 = sSign + thickness * 0.5;
              const boxColor = hexToRgb('#26292C', '#26292C');
              const bracketColor = hexToRgb('#3A3E42', '#3A3E42');
              // Lightbox body (dark steel frame).
              addFrameBoxFast(trimAcc, f, s0, s1, outInner, outOuter, vsBottom, vsTop, boxColor, {
                skipInner: true,
                topColor: rgbScale(boxColor, 1.08),
                bottomColor: rgbScale(boxColor, 0.78),
              });
              // Thin dark steel mounting brackets back to the wall.
              addFrameBoxFast(
                trimAcc,
                f,
                s0 + 0.01,
                s1 - 0.01,
                0.0,
                outInner + 0.03,
                vsTop - 0.14,
                vsTop - 0.06,
                bracketColor,
                { skipBottom: true },
              );
              addFrameBoxFast(
                trimAcc,
                f,
                s0 + 0.01,
                s1 - 0.01,
                0.0,
                outInner + 0.03,
                vsBottom + 0.06,
                vsBottom + 0.14,
                bracketColor,
                { skipBottom: true },
              );

              // Two readable faces (DoubleSide material), 6 mm off the body
              // so they never z-fight with the frame box.
              const variant = Math.floor(rE * vSignAtlas.count) % vSignAtlas.count;
              const uv = VERTICAL_SIGN_UV_TABLE[variant & 15]!;
              const faceEps = 0.006;
              const sMinus = s0 - faceEps;
              const sPlus = s1 + faceEps;
              // Face at sMinus faces -tangent: viewer-left = outer edge.
              vSignAcc.addQuad(
                edgePoint(f, sMinus, outOuter, vsBottom),
                edgePoint(f, sMinus, outInner, vsBottom),
                edgePoint(f, sMinus, outInner, vsTop),
                edgePoint(f, sMinus, outOuter, vsTop),
                [1, 1, 1],
                [
                  [uv.u0, uv.v1],
                  [uv.u1, uv.v1],
                  [uv.u1, uv.v0],
                  [uv.u0, uv.v0],
                ],
                [-f.dx, 0, -f.dz],
              );
              // Face at sPlus faces +tangent: viewer-left = wall side.
              vSignAcc.addQuad(
                edgePoint(f, sPlus, outInner, vsBottom),
                edgePoint(f, sPlus, outOuter, vsBottom),
                edgePoint(f, sPlus, outOuter, vsTop),
                edgePoint(f, sPlus, outInner, vsTop),
                [1, 1, 1],
                [
                  [uv.u0, uv.v1],
                  [uv.u1, uv.v1],
                  [uv.u1, uv.v0],
                  [uv.u0, uv.v0],
                ],
                [f.dx, 0, f.dz],
              );
              verticalSignCount++;
            }
          }
        }
      }
    }

    prof.shopfrontMs += nowMs() - segT; segT = nowMs();
    /* ---- fallback street-level dressing (non-shop low-rise / workshops) ---- */
    // Non-shop old-town houses (bld_01578, Shot 13 right-foreground house) and
    // workshops (bld_01585) previously showed blank ground-floor walls. Every
    // road-facing front edge now gets a brick/stone plinth, a dark fascia band
    // with a pale cornice lip, framed bays and a door / shop window / roller
    // shutter / office window so there are 0 blank ground-floor boxes.
    if (streetDressedEdgeIndices.size > 0) {
      const bandH = Math.min(3.0, Math.max(1.9, height * 0.6));
      const gfTop = Math.min(topY - 0.18, baseY + bandH);
      const plinthTop = baseY + Math.min(0.4, bandH * 0.22);
      const fasciaTopF = gfTop;
      const fasciaBotF = Math.max(plinthTop + 0.8, gfTop - 0.36);
      const panelY0 = plinthTop + 0.03;
      const panelY1 = fasciaBotF - 0.04;
      const panelH = panelY1 - panelY0;
      const oldTown = isOldTownResidential;
      // Brick dado base (warm red-brown) with pale stone cap; darker timber /
      // glazed courtyard doors and tiled eave canopy for old-town houses.
      const plinthColor = oldTown
        ? hexToRgb('#8A5741', '#8A5741')
        : hexToRgb('#6C6A64', '#6C6A64');
      const dadoMortar = hexToRgb('#5E3B2C', '#5E3B2C');
      const dadoCapColor = hexToRgb('#D8CCB4', '#D8CCB4');
      const fasciaBand = oldTown
        ? hexToRgb('#3E372F', '#3E372F')
        : hexToRgb('#34383B', '#34383B');
      const doorWood = hexToRgb('#4A3020', '#4A3020');
      const doorGreen = hexToRgb('#28463B', '#28463B');
      const shutterCol = hexToRgb('#8A8C86', '#8A8C86');
      const eaveTileColor = hexToRgb('#4D5150', '#4D5150');
      const eaveTileLight = hexToRgb('#6A6E6B', '#6A6E6B');
      const eaveSoffitColor = hexToRgb('#3A2E24', '#3A2E24');
      const darkUV = getShopGlowUV(SHOP_GLOW_DARK_CELL);
      const dimUV = getShopGlowUV(SHOP_GLOW_DIM_CELL);

      for (const e of edges) {
        if (!streetDressedEdgeIndices.has(e.index)) continue;
        const f = e.frame;
        const len = e.len;
        const hint: Vec3 = [f.nx, 0, f.nz];

        const bandQuad = (
          sa: number,
          sb: number,
          ya: number,
          yb: number,
          out: number,
          color: RGB,
        ): void => {
          if (sb - sa < 0.03 || yb - ya < 0.02) return;
          addWallQuadFlat(trimAcc, f, sa, sb, ya, yb, out, color);
        };

        // Continuous plinth, dark fascia band and pale cornice lip.
        bandQuad(0, len, baseY, plinthTop, 0.075, plinthColor);
        bandQuad(0, len, fasciaBotF, fasciaTopF, 0.1, fasciaBand);
        bandQuad(
          0,
          len,
          fasciaTopF,
          Math.min(topY - 0.06, fasciaTopF + 0.07),
          0.115,
          rgbScale(fasciaBand, 1.6),
        );
        if (oldTown && !lodFar) {
          // Brick dado: horizontal mortar beds + pale stone cap along the base.
          bandQuad(0, len, baseY + (plinthTop - baseY) * 0.36, baseY + (plinthTop - baseY) * 0.36 + 0.025, 0.08, dadoMortar);
          bandQuad(0, len, baseY + (plinthTop - baseY) * 0.7, baseY + (plinthTop - baseY) * 0.7 + 0.025, 0.08, dadoMortar);
          bandQuad(0, len, plinthTop - 0.05, plinthTop + 0.02, 0.1, dadoCapColor);
          // Tiled eave canopy (projecting 0.58 m): grey tile slope + timber
          // soffit + front drip edge + timber brackets, hero Tier 0 only.
          if (isHeroCorridor && lodHero) {
            const cY0 = Math.min(topY - 0.14, fasciaTopF + 0.1);
            const cY1 = cY0 + 0.24;
            const oBack = 0.11;
            const oFront = 0.68;
            // tile slope (top face)
            trimAcc.addQuad(
              edgePoint(f, 0, oBack, cY1),
              edgePoint(f, len, oBack, cY1),
              edgePoint(f, len, oFront, cY0),
              edgePoint(f, 0, oFront, cY0),
              eaveTileColor,
              undefined,
              [0, 1, 0],
            );
            // one light tile row rib along the slope
            for (const frac of [0.5]) {
              const oo = oBack + (oFront - oBack) * frac;
              const yy = cY1 + (cY0 - cY1) * frac;
              trimAcc.addQuad(
                edgePoint(f, 0, oo - 0.02, yy + 0.022),
                edgePoint(f, len, oo - 0.02, yy + 0.022),
                edgePoint(f, len, oo + 0.02, yy - 0.022),
                edgePoint(f, 0, oo + 0.02, yy - 0.022),
                eaveTileLight,
                undefined,
                [0, 1, 0],
              );
            }
            // timber soffit (underside)
            trimAcc.addQuad(
              edgePoint(f, 0, oBack, cY1 - 0.05),
              edgePoint(f, len, oBack, cY1 - 0.05),
              edgePoint(f, len, oFront, cY0 - 0.05),
              edgePoint(f, 0, oFront, cY0 - 0.05),
              eaveSoffitColor,
              undefined,
              [0, -1, 0],
            );
            // front eave fascia lip
            addWallQuadFlat(trimAcc, f, 0, len, cY0 - 0.1, cY0, oFront, eaveTileColor);
            // timber brackets every ~3.2 m
            const brackets = clamp(Math.round(len / 3.2), 2, 5);
            for (let k = 0; k <= brackets; k++) {
              const bs = (len * k) / brackets;
              const bs0 = Math.max(0, Math.min(len - 0.08, bs - 0.04));
              trimAcc.addQuad(
                edgePoint(f, bs0, oBack, cY0 - 0.06),
                edgePoint(f, bs0 + 0.08, oBack, cY0 - 0.06),
                edgePoint(f, bs0 + 0.08, oFront - 0.08, cY0 - 0.45),
                edgePoint(f, bs0, oFront - 0.08, cY0 - 0.45),
                eaveSoffitColor,
                undefined,
                hint,
              );
            }
          }
          // Cultural relief frieze panels set into the fascia band on side /
          // compound walls (Shot 02 backdrop wall dressing, hero Tier 0).
          if (!e.isFront && lodHero) {
            const panels = clamp(Math.round(len / 2.6), 1, 10);
            for (let k = 0; k < panels; k++) {
              const pc = ((k + 0.5) / panels) * len;
              const pw = Math.min(0.9, (len / panels) * 0.5);
              bandQuad(pc - pw * 0.5, pc + pw * 0.5, fasciaBotF + 0.04, fasciaTopF - 0.04, 0.112, dadoCapColor);
              bandQuad(
                pc - pw * 0.5 + 0.06,
                pc + pw * 0.5 - 0.06,
                fasciaBotF + 0.08,
                fasciaTopF - 0.08,
                0.114,
                k % 2 === 0 ? rgbScale(brickDadoColor, 0.85) : rgbScale(fasciaBand, 1.35),
              );
            }
          }
        }

        let s = 0;
        let bi = 0;
        while (s < len - 0.6) {
          const baySeed = hashU32(seed, hiMix(e.index + 113, bi * 17 + 3));
          const target = 3.4 + hash01(baySeed, 0x9e3779b9) * 2.0;
          const remaining = len - s;
          let w = remaining <= target + 1.1 ? remaining : target;
          if (remaining - w < 1.6) w = remaining;
          if (w < 1.1) break;
          const s0 = s;
          const s1 = s + w;
          s = s1;
          bi++;
          const p0 = s0 + 0.14;
          const p1 = s1 - 0.14;
          const pLen = p1 - p0;
          if (pLen < 0.6 || panelH < 0.9) continue;

          // Side piers framing every bay.
          // Brick pilasters on side / compound walls, pale stone piers on the
          // main street frontage.
          const pierCol = oldTown
            ? e.isFront
              ? loggiaFrameColor
              : brickDadoColor
            : SHOP_FRAME_ALU;
          if (!lodFar && lodHero) {
            for (const [fs0, fs1] of [
              [Math.max(0, s0 - 0.09), Math.min(len, s0 + 0.09)],
              [Math.max(0, s1 - 0.09), Math.min(len, s1 + 0.09)],
            ] as Array<[number, number]>) {
              bandQuad(fs0, fs1, plinthTop, fasciaBotF, 0.115, pierCol);
            }
          }

          // Short road-facing ends (e.g. bld_01578's 4.2 m south face) always
          // become a timber / glazed courtyard entrance bay.
          const r = oldTown && len < 6 ? 0.15 : hash01(baySeed, 0x5bd1e995);
          if (lodFar) {
            // Far-background cortex: one flat recessed glazing / shutter quad
            // per bay (the ground floor is sub-pixel from audit cameras).
            const farBayCol = !oldTown
              ? r < 0.52
                ? shutterCol
                : r < 0.78
                  ? doorGreen
                  : rgbMix([0.065, 0.085, 0.105], SHOP_INTERIOR_TONES[3]!, 0.35)
              : r < 0.42
                ? doorWood
                : r < 0.72
                  ? rgbMix([0.028, 0.045, 0.064], SHOP_INTERIOR_TONES[0]!, 0.3)
                  : shutterCol;
            bandQuad(p0, p1, panelY0, panelY1, 0.06, farBayCol);
            continue;
          }
          if (!oldTown) {
            // Workshop / warehouse bay: roll-up shutter, steel door or office window.
            if (r < 0.52) {
              const shCol = rgbJitter(shutterCol, rand, 0.04, 0.01);
              shopAcc.addQuad(
                edgePoint(f, p0, 0.06, panelY0),
                edgePoint(f, p1, 0.06, panelY0),
                edgePoint(f, p1, 0.06, panelY1),
                edgePoint(f, p0, 0.06, panelY1),
                shCol,
                [
                  [darkUV.u0, darkUV.v1],
                  [darkUV.u1, darkUV.v1],
                  [darkUV.u1, darkUV.v0],
                  [darkUV.u0, darkUV.v0],
                ],
                hint,
              );
              // Roller-shutter slat ribs + side guide rails.
              const ribCol = rgbScale(shCol, 0.68);
              const ribs = clamp(Math.round(panelH / 0.6), 2, 3);
              for (let k = 1; k <= ribs; k++) {
                const ry = panelY0 + (panelH * k) / (ribs + 1);
                bandQuad(p0, p1, ry - 0.018, ry + 0.018, 0.075, ribCol);
              }
              bandQuad(p0, p0 + 0.06, panelY0, panelY1, 0.08, SHOP_FRAME_DARK);
              bandQuad(p1 - 0.06, p1, panelY0, panelY1, 0.08, SHOP_FRAME_DARK);
              bandQuad(p0, p1, panelY1 - 0.12, panelY1, 0.08, SHOP_FRAME_DARK);
            } else if (r < 0.78) {
              // Steel personnel door with frame + handle.
              const dW = Math.min(0.95, pLen * 0.6);
              const dS0 = p0 + (pLen - dW) * 0.5;
              const dS1 = dS0 + dW;
              bandQuad(dS0 - 0.06, dS0, panelY0, panelY1, 0.07, SHOP_FRAME_DARK);
              bandQuad(dS1, dS1 + 0.06, panelY0, panelY1, 0.07, SHOP_FRAME_DARK);
              bandQuad(dS0 - 0.06, dS1 + 0.06, panelY1, panelY1 + 0.07, 0.07, SHOP_FRAME_DARK);
              bandQuad(dS0, dS1, panelY0, panelY1, 0.055, doorGreen);
              bandQuad(
                dS1 - 0.18,
                dS1 - 0.11,
                panelY0 + panelH * 0.42,
                panelY0 + panelH * 0.55,
                0.07,
                SHOP_FRAME_ALU,
              );
            } else {
              // Office window with cross frame.
              const glassCol = rgbMix([0.065, 0.085, 0.105], SHOP_INTERIOR_TONES[3]!, 0.35);
              shopAcc.addQuad(
                edgePoint(f, p0, 0.055, panelY0 + panelH * 0.22),
                edgePoint(f, p1, 0.055, panelY0 + panelH * 0.22),
                edgePoint(f, p1, 0.055, panelY1),
                edgePoint(f, p0, 0.055, panelY1),
                glassCol,
                [
                  [dimUV.u0, dimUV.v1],
                  [dimUV.u1, dimUV.v1],
                  [dimUV.u1, dimUV.v0],
                  [dimUV.u0, dimUV.v0],
                ],
                hint,
              );
              const mid = (p0 + p1) * 0.5;
              bandQuad(mid - 0.025, mid + 0.025, panelY0 + panelH * 0.22, panelY1, 0.07, SHOP_FRAME_ALU);
              bandQuad(p0, p1, panelY0 + panelH * 0.56, panelY0 + panelH * 0.61, 0.07, SHOP_FRAME_ALU);
            }
            continue;
          }

          // Old-town house bay: doorway / open shop window / shutter / plain window.
          if (r < 0.42) {
            const dW = Math.min(1.1, pLen * (pLen > 2.2 ? 0.5 : 0.72));
            const doorLeft = hash01(baySeed, 0x51ed270b) < 0.5;
            const dS0 = doorLeft ? p0 : p1 - dW;
            const dS1 = dS0 + dW;
            const dTop = panelY1 - 0.22;
            const doorCol = rgbJitter(doorLeft ? doorWood : doorGreen, rand, 0.05, 0.015);
            // Frame + leaf + upper transom glass + handle.
            bandQuad(dS0 - 0.07, dS0, panelY0, panelY1, 0.075, SHOP_FRAME_DARK);
            bandQuad(dS1, dS1 + 0.07, panelY0, panelY1, 0.075, SHOP_FRAME_DARK);
            bandQuad(dS0 - 0.07, dS1 + 0.07, dTop, panelY1, 0.075, SHOP_FRAME_DARK);
            bandQuad(dS0, dS1, panelY0, dTop, 0.055, doorCol);
            // dark vertical plank grooves on the timber door leaf
            const plankCol = rgbScale(doorCol, 0.62);
            void plankCol;
            // stone door step / threshold
            bandQuad(dS0 - 0.1, dS1 + 0.1, panelY0 - 0.02, panelY0 + 0.06, 0.09, dadoCapColor);
            bandQuad(
              dS0,
              dS1,
              dTop,
              panelY1 - 0.02,
              0.05,
              rgbMix([0.035, 0.05, 0.065], SHOP_INTERIOR_TONES[0]!, 0.32),
            );
            bandQuad(
              doorLeft ? dS1 - 0.16 : dS0 + 0.1,
              doorLeft ? dS1 - 0.1 : dS0 + 0.16,
              panelY0 + (dTop - panelY0) * 0.42,
              panelY0 + (dTop - panelY0) * 0.52,
              0.072,
              SHOP_FRAME_ALU,
            );
            // Flanking glazed shop window on wider bays.
            const gS0 = doorLeft ? dS1 + 0.12 : p0;
            const gS1 = doorLeft ? p1 : dS0 - 0.12;
            if (gS1 - gS0 > 0.7) {
              const gR = hash01(baySeed, 0x3c6ef372);
              if (gR < 0.55) {
                // Warm open shop window (glow atlas UV + interior detail).
                const openUV = getShopGlowUV(
                  Math.floor(hash01(baySeed, 0x9e3779b9) * SHOP_GLOW_OPEN_CELLS) %
                    SHOP_GLOW_OPEN_CELLS,
                );
                const warmTone =
                  SHOP_INTERIOR_TONES[Math.floor(gR * 9.7) % SHOP_INTERIOR_TONES.length]!;
                const backTint = rgbMix([0.035, 0.05, 0.065], warmTone, 0.34);
                shopAcc.addQuad(
                  edgePoint(f, gS0, 0.04, panelY0),
                  edgePoint(f, gS1, 0.04, panelY0),
                  edgePoint(f, gS1, 0.04, panelY1 - 0.3),
                  edgePoint(f, gS0, 0.04, panelY1 - 0.3),
                  backTint,
                  [
                    [openUV.u0, openUV.v1],
                    [openUV.u1, openUV.v1],
                    [openUV.u1, openUV.v0],
                    [openUV.u0, openUV.v0],
                  ],
                  hint,
                );
                appendShopInteriorDetail(
                  trimAcc,
                  f,
                  hint,
                  gS0,
                  gS1,
                  panelY0,
                  panelY1 - 0.3,
                  0.06,
                  baySeed,
                  isHeroCorridor ? (gS1 - gS0 > 1.5 ? 2 : 1) : 0,
                  undefined,
                  shopAcc,
                  openUV,
                );
                bandQuad(gS0, gS1, panelY1 - 0.3, panelY1, 0.07, fasciaBand);
              } else {
                // Closed half-shutter / shuttered window.
                const shCol = rgbJitter(shutterCol, rand, 0.04, 0.01);
                shopAcc.addQuad(
                  edgePoint(f, gS0, 0.045, panelY0),
                  edgePoint(f, gS1, 0.045, panelY0),
                  edgePoint(f, gS1, 0.045, panelY1),
                  edgePoint(f, gS0, 0.045, panelY1),
                  shCol,
                  [
                    [darkUV.u0, darkUV.v1],
                    [darkUV.u1, darkUV.v1],
                    [darkUV.u1, darkUV.v0],
                    [darkUV.u0, darkUV.v0],
                  ],
                  hint,
                );
                const ribCol = rgbScale(shCol, 0.7);
                for (const frac of [0.33, 0.67]) {
                  const ry = panelY0 + panelH * frac;
                  bandQuad(gS0, gS1, ry - 0.018, ry + 0.018, 0.06, ribCol);
                }
              }
            }
          } else if (r < 0.72) {
            // Open shop window / small storefront bay.
            const openUV = getShopGlowUV(
              Math.floor(hash01(baySeed, 0x9e3779b9) * SHOP_GLOW_OPEN_CELLS) % SHOP_GLOW_OPEN_CELLS,
            );
            const warmTone =
              SHOP_INTERIOR_TONES[Math.floor(hash01(baySeed, 0x3c6ef372) * 7.3) % SHOP_INTERIOR_TONES.length]!;
            const backTint = rgbMix([0.028, 0.045, 0.064], warmTone, 0.27);
            shopAcc.addQuad(
              edgePoint(f, p0, 0.04, panelY0),
              edgePoint(f, p1, 0.04, panelY0),
              edgePoint(f, p1, 0.04, panelY1),
              edgePoint(f, p0, 0.04, panelY1),
              backTint,
              [
                [openUV.u0, openUV.v1],
                [openUV.u1, openUV.v1],
                [openUV.u1, openUV.v0],
                [openUV.u0, openUV.v0],
              ],
              hint,
            );
            appendShopInteriorDetail(
              trimAcc,
              f,
              hint,
              p0,
              p1,
              panelY0,
              panelY1,
              0.06,
              baySeed,
              isHeroCorridor ? (pLen > 1.6 ? 2 : 1) : 0,
              undefined,
              shopAcc,
              openUV,
            );
          } else if (r < 0.88) {
            // Closed roller shutter with slat ribs.
            const shCol = rgbJitter(shutterCol, rand, 0.04, 0.01);
            shopAcc.addQuad(
              edgePoint(f, p0, 0.045, panelY0),
              edgePoint(f, p1, 0.045, panelY0),
              edgePoint(f, p1, 0.045, panelY1),
              edgePoint(f, p0, 0.045, panelY1),
              shCol,
              [
                [darkUV.u0, darkUV.v1],
                [darkUV.u1, darkUV.v1],
                [darkUV.u1, darkUV.v0],
                [darkUV.u0, darkUV.v0],
              ],
              hint,
            );
            const ribCol = rgbScale(shCol, 0.7);
            const ribs = clamp(Math.round(panelH / 0.6), 2, 3);
            for (let k = 1; k <= ribs; k++) {
              const ry = panelY0 + (panelH * k) / (ribs + 1);
              bandQuad(p0, p1, ry - 0.018, ry + 0.018, 0.06, ribCol);
            }
          } else {
            // Plain framed casement window.
            const gw0 = Math.min(0.45, pLen * 0.16);
            const wS0 = p0 + gw0;
            const wS1 = p1 - gw0;
            const wY0 = panelY0 + panelH * 0.18;
            const wY1 = panelY1 - panelH * 0.12;
            shopAcc.addQuad(
              edgePoint(f, wS0, 0.045, wY0),
              edgePoint(f, wS1, 0.045, wY0),
              edgePoint(f, wS1, 0.045, wY1),
              edgePoint(f, wS0, 0.045, wY1),
              rgbMix([0.04, 0.055, 0.07], SHOP_INTERIOR_TONES[2]!, 0.28),
              [
                [dimUV.u0, dimUV.v1],
                [dimUV.u1, dimUV.v1],
                [dimUV.u1, dimUV.v0],
                [dimUV.u0, dimUV.v0],
              ],
              hint,
            );
            const mid = (wS0 + wS1) * 0.5;
            bandQuad(wS0, wS1, wY0 - 0.07, wY0, 0.065, SHOP_FRAME_ALU);
            bandQuad(wS0 - 0.05, wS0, wY0, wY1, 0.065, SHOP_FRAME_ALU);
            bandQuad(wS1, wS1 + 0.05, wY0, wY1, 0.065, SHOP_FRAME_ALU);
            bandQuad(mid - 0.025, mid + 0.025, wY0, wY1, 0.065, SHOP_FRAME_ALU);
          }
        }
      }
    }

    prof.fallbackMs += nowMs() - segT; segT = nowMs();
    /* ---- ground-floor relief wall strip (non-shop side / rear walls) ---- */
    // Long side / rear ground-floor walls of hero-corridor commercial buildings
    // carry no shop bays (bld_00740's 54 m ochre wall on Shot 02): dress them
    // with a grey-brick base dado, brick pilasters and framed cultural / notice
    // boards so no blank ochre band shows at street level.
    if (
      hasShops &&
      isHeroCorridor &&
      lodHero &&
      inSpawnCore &&
      groundH >= 3.0 &&
      (archetype === 'street_shophouse' || archetype === 'commercial_mall')
    ) {
      const dressEdges = edges.filter(
        (e) =>
          !e.isFront &&
          !e.isGable &&
          !realFacadeByEdge.has(e.index) &&
          e.len >= 8 &&
          !streetDressedEdgeIndices.has(e.index),
      );
      if (dressEdges.length > 0) {
        const bwFrame = hexToRgb('#3B3229', '#3B3229');
        const bwBoards = [
          hexToRgb('#E7DCC2', '#E7DCC2'),
          hexToRgb('#DCCFAE', '#DCCFAE'),
          hexToRgb('#E3D8BE', '#E3D8BE'),
        ];
        const bwHeaders = [
          hexToRgb('#8C3B2C', '#8C3B2C'),
          hexToRgb('#3F5A6B', '#3F5A6B'),
          hexToRgb('#5A4A36', '#5A4A36'),
        ];
        const bwText = hexToRgb('#5B4B38', '#5B4B38');
        const bwPosterHex = ['#C8513F', '#EFE6D0', '#4F8E5B', '#3E6FA3', '#D9B54A'];
        const dressTop = baseY + groundH;
        for (const e of dressEdges) {
          const f = e.frame;
          const len = e.len;
          const hint: Vec3 = [f.nx, 0, f.nz];
          const q = (
            sa: number,
            sb: number,
            ya: number,
            yb: number,
            out: number,
            color: RGB,
          ): void => {
            if (sb - sa < 0.03 || yb - ya < 0.02) return;
            addWallQuadFlat(trimAcc, f, sa, sb, ya, yb, out, color);
          };
          // Grey-brick base dado + mortar bed + pale stone cap.
          const dadoTop = baseY + 0.95;
          q(0, len, baseY, dadoTop, 0.085, brickDadoColor);
          const mortarY = baseY + (dadoTop - baseY) * 0.52;
          q(0, len, mortarY - 0.014, mortarY + 0.014, 0.09, brickDadoMortar);
          q(0, len, dadoTop - 0.07, dadoTop + 0.02, 0.1, loggiaFrameColor);
          // Brick pilasters + framed notice/cultural panels per bay.
          const nb = Math.max(1, Math.round(len / 4.8));
          const bayW = len / nb;
          for (let k = 0; k <= nb; k++) {
            const sP = k * bayW;
            const pS0 = Math.max(0, sP - 0.27);
            const pS1 = Math.min(len, sP + 0.27);
            if (pS1 - pS0 > 0.1) {
              q(pS0, pS1, baseY, dressTop, 0.115, brickDadoColor);
              q(pS0, pS1, mortarY - 0.012, mortarY + 0.012, 0.12, brickDadoMortar);
              q(pS0 - 0.04, pS1 + 0.04, dressTop - 0.16, dressTop + 0.02, 0.13, loggiaFrameColor);
            }
          }
          for (let k = 0; k < nb; k++) {
            const bSeed = hashU32(seed, hiMix(e.index + 31, k * 17 + 3));
            const bayS0 = k * bayW;
            const bayS1 = (k + 1) * bayW;
            const pS0 = bayS0 + 0.5;
            const pS1 = bayS1 - 0.5;
            if (pS1 - pS0 < 1.2) continue;
            const py0 = baseY + 1.22;
            const py1 = dressTop - 0.34;
            if (py1 - py0 < 1.2) continue;
            const boardCol = bwBoards[Math.floor(hash01(bSeed, 0x51ed270b) * bwBoards.length) % bwBoards.length]!;
            const headerCol = bwHeaders[Math.floor(hash01(bSeed, 0x2545f491) * bwHeaders.length) % bwHeaders.length]!;
            // Dark timber frame (top / bottom / left / right).
            q(pS0 - 0.09, pS1 + 0.09, py1, py1 + 0.1, 0.1, bwFrame);
            q(pS0 - 0.09, pS1 + 0.09, py0 - 0.1, py0, 0.1, bwFrame);
            q(pS0 - 0.09, pS0, py0, py1, 0.1, bwFrame);
            q(pS1, pS1 + 0.09, py0, py1, 0.1, bwFrame);
            // Parchment board fill.
            q(pS0, pS1, py0, py1, 0.095, boardCol);
            // Coloured header strip.
            const hdrH = Math.min(0.44, (py1 - py0) * 0.24);
            q(pS0, pS1, py1 - hdrH, py1, 0.099, headerCol);
            // Poster blocks + notice text lines.
            const innerW = pS1 - pS0;
            const posters = 1 + (Math.floor(hash01(bSeed, 0x9e3779b9) * 2) % 2);
            for (let pi = 0; pi < posters; pi++) {
              const r1 = hash01(bSeed ^ (pi * 131 + 7), 0x27d4eb2f);
              const r2 = hash01(bSeed ^ (pi * 71 + 11), 0x16565771);
              const pw = Math.min(0.72, innerW * 0.28);
              const px0 = pS0 + 0.2 + ((innerW - pw - 0.4) * ((pi + r1 * 0.7) / posters));
              const ph = Math.min(1.05, (py1 - py0 - hdrH) * (0.55 + r2 * 0.25));
              const pCol = hexToRgb(bwPosterHex[Math.floor(r1 * bwPosterHex.length) % bwPosterHex.length]!, '#C8513F');
              q(px0, Math.min(pS1 - 0.12, px0 + pw), py0 + 0.16, py0 + 0.16 + ph, 0.1, pCol);
            }
            const lineN = Math.max(2, Math.round((py1 - py0 - hdrH) / 0.42));
            for (let li = 0; li < lineN; li++) {
              const ly = py0 + 0.2 + li * 0.4;
              if (ly + 0.06 > py1 - hdrH - 0.08) break;
              const lw = (0.34 + hash01(bSeed ^ (li * 53 + 5), 0x7f4a7c15) * 0.42) * innerW * 0.5;
              q(pS0 + innerW - lw - 0.18, pS0 + innerW - 0.18, ly, ly + 0.055, 0.1, bwText);
            }
          }
        }
      }
    }

    prof.reliefMs += nowMs() - segT; segT = nowMs();
    /* ---- highrise / commercial podium storefront strip ---- */
    // Highrise podiums carry no IR shop_units, so the grey tiled podium skirt
    // would otherwise read as a blank ground-floor wall (with stray glass
    // columns). Dress every street-facing bay with a stone stall riser,
    // stone pilasters, framed glazing mapped into the shop-interior glow
    // atlas (shared `shopfront` material → proper dusk warm glow) and a dark
    // fascia band with an optional painted sign lightbox.
    if (!hasShops && archetype === 'highrise_residential' && podiumTopY - baseY >= 2.8) {
      const riserTop = baseY + 0.44;
      const glazingTop = Math.min(podiumTopY - 0.6, baseY + 3.18);
      const fasciaBottom = glazingTop;
      const fasciaTop = Math.min(podiumTopY - 0.16, fasciaBottom + 0.62);
      const stonePilaster = hexToRgb('#8A8272', '#8A8272');
      const stoneRiser = hexToRgb('#4F4C45', '#4F4C45');
      const fasciaColor = hexToRgb('#2F3234', '#2F3234');
      const podiumMullion = hexToRgb('#23282B', '#23282B');
      const podiumShutter = hexToRgb('#6F716B', '#6F716B');
      const podiumVacantShutter = hexToRgb('#5E605B', '#5E605B');
      const podiumGlassBase: RGB = [0.065, 0.085, 0.105];

      let podiumFrontEdges: typeof edges;
      if (hasFrontEdges) {
        const selected = new Set<number>();
        for (const e of edges) if (e.isFront && e.len >= 2.0) selected.add(e.index);
        // Expand across short adjacent footprint jogs so stepped street walls
        // stay continuous (e.g. the jagged east frontage of bld_01368).
        let changed = true;
        while (changed) {
          changed = false;
          const nEdges = edges.length;
          for (let pos = 0; pos < nEdges; pos++) {
            const e = edges[pos]!;
            if (selected.has(e.index) || e.len > 12) continue;
            const prev = edges[(pos - 1 + nEdges) % nEdges]!;
            const next = edges[(pos + 1) % nEdges]!;
            if (selected.has(prev.index) || selected.has(next.index)) {
              selected.add(e.index);
              changed = true;
            }
          }
        }
        podiumFrontEdges = edges.filter((e) => selected.has(e.index) && e.len >= 2.0);
      } else {
        podiumFrontEdges = [...edges]
          .filter((e) => !e.isGable && e.len >= 4.0)
          .sort((a, b) => b.len - a.len)
          .slice(0, 2);
      }

      const farPodium = lodFar;
      const leanPodium = true;
      for (const e of podiumFrontEdges) {
        if (realFacadeByEdge.has(e.index)) continue;
        const f = e.frame;
        const len = e.len;
        const hint: Vec3 = [f.nx, 0, f.nz];
        // Variable-width bays (2.7–4.6 m) so podium frontages do not read as
        // one uniform row of identical panels / sign strips.
        const podiumBays: Array<{ s0: number; s1: number; seed: number }> = [];
        {
          let s = 0;
          let bi = 0;
          while (s < len - 0.5) {
            const baySeedTmp = hashU32(seed, hiMix(e.index + 71, bi * 13 + 17));
            const target = 2.7 + hash01(baySeedTmp, 0xdeadbeef) * 1.9;
            const remaining = len - s;
            let w = remaining <= target + 1.2 ? remaining : target;
            if (remaining - w < 1.8) w = remaining;
            if (w < 1.2) {
              if (podiumBays.length > 0) podiumBays[podiumBays.length - 1]!.s1 = len;
              break;
            }
            podiumBays.push({ s0: s, s1: s + w, seed: baySeedTmp });
            s += w;
            bi++;
          }
          if (podiumBays.length === 0) {
            podiumBays.push({ s0: 0, s1: len, seed: hashU32(seed, hiMix(e.index + 71, 17)) });
          }
        }
        const bays = podiumBays.length;

        // Continuous stone stall riser + dark metal fascia band.
        addWallQuadUVF(
          trimAcc,
          f,
          0,
          len,
          baseY,
          riserTop,
          0.09,
          stoneRiser,
          0,
          0,
          len,
          0,
          len,
          riserTop - baseY,
          0,
          riserTop - baseY,
        );
        if (farPodium || leanPodium) {
          addWallQuadFlat(trimAcc, f, 0, len, fasciaBottom, fasciaTop, 0.12, fasciaColor);
        } else {
          addFrameBoxFast(trimAcc, f, 0, len, 0.07, 0.16, fasciaBottom, fasciaTop, fasciaColor, {
            skipInner: true,
            skipBottom: true,
            topColor: rgbScale(fasciaColor, 1.06),
            bottomColor: rgbScale(fasciaColor, 0.72),
          });
        }

        for (let bi = 0; bi < bays; bi++) {
          const bayEntry = podiumBays[bi]!;
          const s0 = bayEntry.s0;
          const s1 = bayEntry.s1;
          if (s1 - s0 < 0.9) continue;
          const baySeed = bayEntry.seed;
          const bayLen = s1 - s0;
          const padS0 = s0 + 0.17;
          const padS1 = s1 - 0.17;
          const panelLen = padS1 - padS0;
          if (panelLen < 0.5) continue;

          // Stone pilaster pier on the bay's left boundary (the final bay
          // also closes the right boundary so the run ends cleanly).
          if (farPodium || leanPodium) {
            addWallQuadFlat(trimAcc, f, Math.max(0, s0 - 0.12), Math.min(len, s0 + 0.12), baseY, fasciaTop, 0.13, stonePilaster);
            if (bi === bays - 1) {
              addWallQuadFlat(trimAcc, f, Math.max(0, s1 - 0.12), Math.min(len, s1 + 0.12), baseY, fasciaTop, 0.13, stonePilaster);
            }
          } else {
            addFrameBoxFast(trimAcc, f, Math.max(0, s0 - 0.12), Math.min(len, s0 + 0.12), 0.07, 0.18, baseY, fasciaTop, stonePilaster, {
              skipInner: true,
              topColor: rgbScale(stonePilaster, 1.05),
              bottomColor: rgbScale(stonePilaster, 0.74),
            });
            if (bi === bays - 1) {
              addFrameBoxFast(trimAcc, f, Math.max(0, s1 - 0.12), Math.min(len, s1 + 0.12), 0.07, 0.18, baseY, fasciaTop, stonePilaster, {
                skipInner: true,
                topColor: rgbScale(stonePilaster, 1.05),
                bottomColor: rgbScale(stonePilaster, 0.74),
              });
            }
          }
          const gx0 = padS0;
          const gx1 = padS1;

          // Glazing / shutter mapped into the shop-glow atlas: open bays glow
          // warm at dusk (one of six lit interior cells), half-closed bays
          // keep a muted residual glow and vacant shutters stay black.
          // Mixed statuses (~62/20/18) keep the podium frontage lively.
          const roll = hash01(baySeed, 0x5bd1e995);
          const status = roll < 0.62 ? 0 : roll < 0.82 ? 1 : 2;
          const openCell =
            Math.floor(hash01(baySeed, 0x9e3779b9) * SHOP_GLOW_OPEN_CELLS) % SHOP_GLOW_OPEN_CELLS;
          const openUV = getShopGlowUV(openCell);
          const dimUV = getShopGlowUV(SHOP_GLOW_DIM_CELL);
          const darkUV = getShopGlowUV(SHOP_GLOW_DARK_CELL);
          const jitter = 0.86 + hash01(baySeed, 0x51ed270b) * 0.26;
          const glassTint: RGB = [
            clamp01(podiumGlassBase[0] * jitter),
            clamp01(podiumGlassBase[1] * jitter),
            clamp01(podiumGlassBase[2] * jitter),
          ];

          const ribQuad = (frac: number, color: RGB, out: number): void => {
            const ry = riserTop + (glazingTop - riserTop) * frac;
            addWallQuadFlat(trimAcc, f, gx0, gx1, ry - 0.018, ry + 0.018, out, color);
          };

          if (status === 0) {
            // Warm convenience-store interior back plane (glow atlas UV kept
            // for dusk) + framed mullioned door / counter / shelving detail.
            const warmTone =
              SHOP_INTERIOR_TONES[
                Math.floor(hash01(baySeed, 0x3c6ef372) * SHOP_INTERIOR_TONES.length) %
                  SHOP_INTERIOR_TONES.length
              ]!;
            const backTint = rgbMix([0.025, 0.042, 0.062], warmTone, 0.38);
            shopAcc.addQuad(
              edgePoint(f, gx0, 0.095, riserTop),
              edgePoint(f, gx1, 0.095, riserTop),
              edgePoint(f, gx1, 0.095, glazingTop),
              edgePoint(f, gx0, 0.095, glazingTop),
              backTint,
              [
                [openUV.u0, openUV.v1],
                [openUV.u1, openUV.v1],
                [openUV.u1, openUV.v0],
                [openUV.u0, openUV.v0],
              ],
              hint,
            );
            // Podium glazing carries the glow-atlas interior pane only (no
            // framed bay fit-out: podiums are distant base storeys in the
            // audit cameras; hero detail lives on the low-rise street bays).
            // Striped / solid fabric awning below the fascia on ~42 % of bays.
            if (!farPodium && lodHero && bayLen >= 1.5 && hash01(baySeed, 0x1f83d9ab) < 0.42) {
              const aS0 = s0 + 0.14;
              const aS1 = s1 - 0.14;
              const aColor = rgbJitter(
                hexToRgb(pickHex(AWNING_PALETTE, rand), '#9E3A2C'),
                rand,
                0.05,
                0.02,
              );
              const yTop = fasciaBottom - 0.03;
              const yOut = yTop - 0.2;
              const o0 = 0.17;
              const o1 = 0.62;
              trimAcc.addQuad(
                edgePoint(f, aS0, o0, yTop),
                edgePoint(f, aS1, o0, yTop),
                edgePoint(f, aS1, o1, yOut),
                edgePoint(f, aS0, o1, yOut),
                aColor,
                undefined,
                [0, 1, 0],
              );
              trimAcc.addQuad(
                edgePoint(f, aS0, o0, yTop - 0.035),
                edgePoint(f, aS1, o0, yTop - 0.035),
                edgePoint(f, aS1, o1, yOut - 0.035),
                edgePoint(f, aS0, o1, yOut - 0.035),
                rgbScale(aColor, 0.72),
                undefined,
                [0, -1, 0],
              );
              const striped = hash01(baySeed, 0x5be0cd19) < 0.6;
              if (striped) {
                const stripes = clamp(Math.round((aS1 - aS0) / 0.62), 3, 5);
                for (let k = 0; k < stripes; k++) {
                  const sA = aS0 + ((aS1 - aS0) * k) / stripes;
                  const sB = aS0 + ((aS1 - aS0) * (k + 1)) / stripes;
                  addWallQuadFlat(trimAcc, f, sA, sB, yOut - 0.14, yOut, o1, k % 2 === 0 ? aColor : SHOP_AWNING_STRIPE);
                }
              } else {
                addWallQuadFlat(trimAcc, f, aS0, aS1, yOut - 0.13, yOut, o1, aColor);
              }
              // soft awning shadow band across the top of the glazed bay
              addWallQuadFlat(trimAcc, f, gx0, gx1, glazingTop - 0.16, glazingTop, 0.106, [0.05, 0.05, 0.058]);
            }
          } else if (status === 1) {
            const splitY = riserTop + (glazingTop - riserTop) * 0.42;
            shopAcc.addQuad(
              edgePoint(f, gx0, 0.095, splitY),
              edgePoint(f, gx1, 0.095, splitY),
              edgePoint(f, gx1, 0.095, glazingTop),
              edgePoint(f, gx0, 0.095, glazingTop),
              podiumShutter,
              [
                [darkUV.u0, darkUV.v1],
                [darkUV.u1, darkUV.v1],
                [darkUV.u1, darkUV.v0],
                [darkUV.u0, darkUV.v0],
              ],
              hint,
            );
            shopAcc.addQuad(
              edgePoint(f, gx0, 0.095, riserTop),
              edgePoint(f, gx1, 0.095, riserTop),
              edgePoint(f, gx1, 0.095, splitY),
              edgePoint(f, gx0, 0.095, splitY),
              rgbMix(glassTint, [0.1, 0.13, 0.16], 0.3),
              [
                [dimUV.u0, dimUV.v1],
                [dimUV.u1, dimUV.v1],
                [dimUV.u1, dimUV.v0],
                [dimUV.u0, dimUV.v0],
              ],
              hint,
            );
            // Roller-shutter slat ribs + transom on the closed upper part.
            if (!farPodium) {
              const slatCol = rgbScale(podiumShutter, 0.68);
              for (const frac of [0.6, 0.85]) {
                const ry = splitY + (glazingTop - splitY) * frac;
                addWallQuadFlat(trimAcc, f, gx0, gx1, ry - 0.016, ry + 0.016, 0.104, slatCol);
              }
            }
          } else {
            shopAcc.addQuad(
              edgePoint(f, gx0, 0.095, riserTop),
              edgePoint(f, gx1, 0.095, riserTop),
              edgePoint(f, gx1, 0.095, glazingTop),
              edgePoint(f, gx0, 0.095, glazingTop),
              podiumVacantShutter,
              [
                [darkUV.u0, darkUV.v1],
                [darkUV.u1, darkUV.v1],
                [darkUV.u1, darkUV.v0],
                [darkUV.u0, darkUV.v0],
              ],
              hint,
            );
            // Closed roller-shutter slat ribs read as corrugated steel.
            if (!farPodium) {
              const slatCol = rgbScale(podiumVacantShutter, 0.64);
              for (const frac of [0.33, 0.67]) ribQuad(frac, slatCol, 0.104);
            }
          }

          // Painted fascia sign lightbox (validated atlas cell, never blank).
          // Varied sign strip widths / vertical insets + ~14 % fascia-only bays.
          const signRoll = hash01(baySeed, 0x6a09e667);
          if (signAtlas && bayLen >= 1.7 && fasciaTop - fasciaBottom >= 0.4 && signRoll < 0.86) {
            const slotId = openSignSlotFallback(baySeed);
            if (isValidSignSlot(signAtlas, slotId)) {
              const uv = getSlotUV(slotId);
              const insetS = 0.16 + signRoll * 0.14;
              const insetY = 0.06 + hash01(baySeed, 0xbb67ae85) * 0.06;
              const sL = s1 - insetS;
              const sR = s0 + insetS;
              const signTopY = fasciaTop - insetY;
              const signBottomY = fasciaBottom + insetY;
              signAcc.addQuad(
                edgePoint(f, sL, 0.176, signTopY),
                edgePoint(f, sR, 0.176, signTopY),
                edgePoint(f, sR, 0.176, signBottomY),
                edgePoint(f, sL, 0.176, signBottomY),
                [1, 1, 1],
                [
                  [uv.u0, uv.v0],
                  [uv.u1, uv.v0],
                  [uv.u1, uv.v1],
                  [uv.u0, uv.v1],
                ],
                hint,
              );
              signCount++;
            }
          }
        }
      }
    }

    prof.podiumMs += nowMs() - segT; segT = nowMs();
    /* ---- roof ---- */
    appendRoof({
      ring: ring.pts,
      topY,
      wallColor,
      plan: roofPlan,
      rand,
      wallAcc,
      roofBucketAcc,
      trimAcc,
      archetype,
      detailFlags: Array.isArray(b.detail_flags) ? b.detail_flags : [],
      heroCorridor: isHeroCorridor,
      isWing: isWing || isShot03Skyline,
      spawnWalkup: spawnWalkupBoost,
      farSkyline: farSkyline,
      lodTier: lodTier,
    });

    prof.roofMs += nowMs() - segT; segT = nowMs();
    /* ---- Hero 4-character rooftop landmark boards (Shots 14 & 06) ---- */
    // Shot 14's 220 m aerial looks across the south-core commercial roofs
    // and 西支河; Shot 06 looks east along the riverfront commercial skyline.
    // Give high-prominence south-core & riverside flat/mid-rise commercial
    // roofs a bold 4-character hero landmark board (sign-atlas slots 122..127)
    // on the camera-facing roof edge — dark steel rear frame + clean steel
    // posts/trusses — all in existing buckets, 0 extra draw calls. Neighboring
    // roofs pick distinct landmark names via the placement ledger below.
    const signSouthCorridor =
      (archetype === 'street_shophouse' || archetype === 'commercial_mall') &&
      height >= 8 &&
      height <= 26 &&
      area >= 150 &&
      ringCentroid[0] > -160 &&
      ringCentroid[0] < 200 &&
      ringCentroid[1] > -40 &&
      ringCentroid[1] < 440;
    const signSouthCoreWalkup =
      (archetype === 'old_town_house' || archetype === 'street_shophouse') &&
      roofPlan.kind === 'flat' &&
      height >= 8.5 &&
      height <= 22 &&
      area >= 150 &&
      ringCentroid[0] > -340 &&
      ringCentroid[0] < -25 &&
      ringCentroid[1] > -40 &&
      ringCentroid[1] < 210;
    // Shot 06 riverfront commercial skyline: south bank east of 西支河主桥.
    const signRiversideSkyline =
      (archetype === 'street_shophouse' ||
        archetype === 'commercial_mall' ||
        archetype === 'old_town_house') &&
      height >= 8.5 &&
      height <= 26 &&
      area >= 150 &&
      ringCentroid[0] > 30 &&
      ringCentroid[0] < 360 &&
      ringCentroid[1] > 215 &&
      ringCentroid[1] < 470 &&
      (archetype !== 'old_town_house' || roofPlan.kind === 'flat');
    const signHeroRooftop =
      signSouthCorridor || signSouthCoreWalkup || signRiversideSkyline;
    if (signHeroRooftop && hash01(seed, 0x4cf5ad43) < 0.95) {
      // Camera directions (ground-projected): Shot 14 at (-20, -160), Shot 06
      // at (22.2, 190.5). Pick the long camera-facing roof edge that reads
      // best across both the oblique aerial and riverfront views.
      const view14X = -20 - ringCentroid[0];
      const view14Z = -160 - ringCentroid[1];
      const view14Len = Math.hypot(view14X, view14Z) || 1;
      const v14x = view14X / view14Len;
      const v14z = view14Z / view14Len;
      const view06X = 22.2 - ringCentroid[0];
      const view06Z = 190.5 - ringCentroid[1];
      const view06Len = Math.hypot(view06X, view06Z) || 1;
      const v06x = view06X / view06Len;
      const v06z = view06Z / view06Len;
      let signEdge: BuildingEdge | null = null;
      let signEdgeScore = -1;
      for (const e of edges) {
        // 13 m+ eave: keeps hero boards wide landmark strips (bw >= 11.4 m,
        // 3:1+ aspect) instead of clunky near-square boxes.
        if (e.isGable || e.len < 13) continue;
        const face14 = e.frame.nx * v14x + e.frame.nz * v14z;
        const face06 = e.frame.nx * v06x + e.frame.nz * v06z;
        const facing = signRiversideSkyline ? Math.max(face14, face06) : face14;
        if (facing <= 0.42) continue;
        const score = e.len * (Math.max(face14, 0) + Math.max(face06, 0));
        if (score > signEdgeScore) {
          signEdgeScore = score;
          signEdge = e;
        }
      }
      if (signEdge) {
        const f = signEdge.frame;
        const el = signEdge.len;
        // Wave 11: hero rooftop boards enlarged ~1.45× area (15–23 m wide ×
        // 4.0–4.6 m tall) so the 4-character landmark names read at 12–14 px.
        const bw = Math.min(el * 0.9, 23.0);
        const bh = clamp(bw * 0.25, 4.0, 4.6);
        const s0 = (el - bw) * 0.5;
        const s1 = s0 + bw;
        const y0 = topY + 1.04;
        const y1 = y0 + bh;
        const hint: Vec3 = [f.nx, 0, f.nz];
        const boardCol = hexToRgb('#1F2428', '#1F2428');
        const frameCol = hexToRgb('#2F353A', '#2F353A');
        const frameHi = hexToRgb('#B4BBC0', '#B4BBC0');
        const postCol = hexToRgb('#565D62', '#565D62');
        const trussCol = hexToRgb('#3E454A', '#3E454A');
        // Dark steel rear backing board behind the sign face.
        addWallQuadFlat(trimAcc, f, s0, s1, y0, y1, 0.1, boardCol);
        // Crisp dark steel frame around the board (top / bottom / end caps).
        const bd = 0.22;
        addWallQuadFlat(trimAcc, f, s0 - bd, s1 + bd, y1, y1 + bd, 0.14, frameCol);
        addWallQuadFlat(trimAcc, f, s0 - bd, s1 + bd, y0 - bd, y0, 0.14, frameCol);
        addWallQuadFlat(trimAcc, f, s0 - bd, s0, y0, y1, 0.14, frameCol);
        addWallQuadFlat(trimAcc, f, s1, s1 + bd, y0, y1, 0.14, frameCol);
        // Subtle pale steel rim accent along the top / bottom frame edges.
        addWallQuadFlat(trimAcc, f, s0 - bd, s1 + bd, y1 + bd - 0.05, y1 + bd, 0.145, frameHi);
        addWallQuadFlat(trimAcc, f, s0 - bd, s1 + bd, y0 - bd, y0 - bd + 0.05, 0.145, frameHi);
        // Clean steel support truss: bottom chord + two outer posts + inner struts.
        addWallQuadFlat(trimAcc, f, s0 + 0.5, s1 - 0.5, y0 - 0.62, y0 - 0.46, 0.12, trussCol);
        const postInset = Math.max(0.9, bw * 0.08);
        for (const ps of [s0 + postInset, s1 - postInset]) {
          addWallQuadFlat(trimAcc, f, ps, ps + 0.18, topY + 0.04, y0 - 0.2, 0.13, postCol);
        }
        for (const ts of [s0 + bw * 0.32, s0 + bw * 0.68]) {
          addWallQuadFlat(trimAcc, f, ts, ts + 0.1, topY + 0.04, y0 - 0.46, 0.12, trussCol);
        }
        // Hero 4-character sign face (slots 122..127): exact slot UV rect,
        // viewer-left -> (u0,v0) / viewer-right -> (u1,v0), TL/TR/BR/BL.
        if (signAtlas) {
          const baseSlot = pickHeroRooftopSignTile(seed);
          let boardSlot = -1;
          let bestDist = -1;
          const heroSlots = HERO_ROOFTOP_SIGN_SLOTS;
          const baseIdx = Math.max(0, heroSlots.indexOf(baseSlot));
          for (let off = 0; off < heroSlots.length; off++) {
            const cand = heroSlots[(baseIdx + off) % heroSlots.length]!;
            if (!isValidSignSlot(signAtlas, cand)) continue;
            let minDist = Infinity;
            for (const placed of heroRooftopBoardPlacements) {
              if (placed.slotId !== cand) continue;
              const d = Math.hypot(placed.x - ringCentroid[0], placed.z - ringCentroid[1]);
              if (d < minDist) minDist = d;
            }
            // Small bonus keeps the hash pick unless another landmark name
            // is clearly farther from its nearest twin.
            const score = minDist + (off === 0 ? 8 : 0);
            if (score > bestDist) {
              bestDist = score;
              boardSlot = cand;
            }
          }
          if (boardSlot >= 0) {
            heroRooftopBoardPlacements.push({
              x: ringCentroid[0],
              z: ringCentroid[1],
              slotId: boardSlot,
            });
            const uv = getSlotUV(boardSlot);
            const insetX = 0.24;
            const insetY = 0.16;
            // CCW outward-normal convention (matches the verified shop-front
            // sign quads above): viewer-left is the LARGER-s end, mapped to
            // u0; viewer-right is the smaller-s end, mapped to u1.
            const sL = s1 - insetX;
            const sR = s0 + insetX;
            signAcc.addQuad(
              edgePoint(f, sL, 0.16, y1 - insetY), // TL
              edgePoint(f, sR, 0.16, y1 - insetY), // TR
              edgePoint(f, sR, 0.16, y0 + insetY), // BR
              edgePoint(f, sL, 0.16, y0 + insetY), // BL
              [1, 1, 1],
              [
                [uv.u0, uv.v0],
                [uv.u1, uv.v0],
                [uv.u1, uv.v1],
                [uv.u0, uv.v1],
              ],
              hint,
            );
            signCount++;
          }
        }
      }
    }

    prof.signageMs += nowMs() - segT;
    builtCount++;
    }
  }

  /* ---- Build meshes ---- */
  const geometryMs = nowMs() - tGeo0;
  const tMerge0 = nowMs();
  interface MeshEntry {
    mesh: THREE.Mesh;
    bucket: string;
  }
  const entries: MeshEntry[] = [];

  const emitBucketMesh = (acc: FastAccumulator, key: BucketKey, suffix: string): void => {
    const material = materials[key];
    if (!material) return;
    const geometry = acc.toGeometry();
    if (suffix) {
      // Generous chunk bounding sphere (AABB center + full 3D diagonal +
      // margin) so frustum culling can drop off-screen / behind-viewer
      // chunks while visible chunks never pop out at any FOV / altitude.
      geometry.computeBoundingBox();
      const bb = geometry.boundingBox;
      if (bb) {
        const cx = (bb.min.x + bb.max.x) * 0.5;
        const cy = (bb.min.y + bb.max.y) * 0.5;
        const cz = (bb.min.z + bb.max.z) * 0.5;
        const dx = bb.max.x - bb.min.x;
        const dy = bb.max.y - bb.min.y;
        const dz = bb.max.z - bb.min.z;
        const radius = Math.hypot(dx, dy, dz) * 0.5 + 24;
        geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(cx, cy, cz), radius);
      }
    }
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = suffix ? `buildings-${key}-${suffix}` : `buildings-${key}`;
    mesh.frustumCulled = true;
    mesh.receiveShadow = true;
    // Signs, vertical lightboxes, windows, shopfronts and trim (AC units,
    // security cages, awnings, thin window trims) sit flush on walls or are
    // tiny facade details — skipping them in the shadow map pass saves draw
    // calls + ~1.3M shadow-pass triangles while walls/roofs still cast full
    // building shadows.
    mesh.castShadow =
      key !== 'signs' &&
      key !== 'verticalSigns' &&
      key !== 'windows' &&
      key !== 'shopfront' &&
      key !== 'trim';
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
    entries.push({ mesh, bucket: key });
  };

  const addBucketMeshes = (set: BucketSet, suffix: string): void => {
    for (const key of BUCKET_KEYS) {
      const acc = set.accs.get(key);
      if (!acc || acc.isEmpty) continue;
      emitBucketMesh(acc, key, suffix);
    }
  };

  if (groupByCell) {
    // Smart chunking: `trim` alone carries ~83 % of all building triangles
    // (balconies, loggias, awnings, shopfront details, cornices) — split it
    // per 3×3 band so the frustum culls the heavy geometry; the remaining 10
    // buckets already accumulated into one shared global accumulator per
    // bucket (zero cross-cell buffer copying), keeping wide-view building
    // draw calls at ~9 + 10 while recovering the active-triangle budget.
    for (const [chunkKey, set] of cellSets) {
      const acc = set.accs.get('trim');
      if (acc && !acc.isEmpty) emitBucketMesh(acc, 'trim', chunkKey);
    }
    for (const key of BUCKET_KEYS) {
      if (CHUNKED_BUCKET_KEYS.has(key)) continue;
      const acc = globalSet.accs.get(key);
      if (!acc || acc.isEmpty) continue;
      emitBucketMesh(acc, key, '');
    }
  } else {
    addBucketMeshes(globalSet, '');
  }

  // Real Baidu street-view facade meshes — one per atlas material in use.
  if (realFacadeAtlas) {
    for (let i = 0; i < realFacadeAccs.length; i++) {
      const acc = realFacadeAccs[i]!;
      if (acc.isEmpty) continue;
      const material = realFacadeAtlas.materials[i] as THREE.MeshStandardMaterial | undefined;
      if (!material) continue;
      // The accumulator carries a gentle ground-contact AO in vertex colour.
      if (material.vertexColors !== true) {
        material.vertexColors = true;
        material.needsUpdate = true;
      }
      const mesh = new THREE.Mesh(acc.toGeometry(), material);
      mesh.name = `buildings-realFacade-${i}`;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);
      entries.push({ mesh, bucket: `realFacade-${i}` });
    }
  }

  let triangles = 0;
  const buckets: Record<string, { meshes: number; triangles: number }> = {};
  for (const { mesh, bucket } of entries) {
    const geometry = mesh.geometry as THREE.BufferGeometry;
    let tris = 0;
    if (geometry.index) tris = geometry.index.count / 3;
    else {
      const pos = geometry.getAttribute('position');
      if (pos) tris = pos.count / 3;
    }
    triangles += tris;
    const entry = buckets[bucket] ?? { meshes: 0, triangles: 0 };
    entry.meshes++;
    entry.triangles += Math.floor(tris);
    buckets[bucket] = entry;
  }

  const stats: BuildingBuildStats = {
    drawCalls: group.children.length,
    triangles: Math.floor(triangles),
    buildings: builtCount,
    skippedLandmarks,
    signs: signCount,
    shops: shopCount,
    windows: windowCount,
    balconies: balconyCount,
    acUnits: acCount,
    securityCages: cageCount,
    cells: groupByCell ? cellSets.size : 1,
    realFacadeEdgesCount,
    verticalSigns: verticalSignCount,
    buckets,
    timings: {
      pruneMs: Math.round(pruneMs * 100) / 100,
      expandMs: Math.round(expandMs * 100) / 100,
      geometryMs: Math.round(geometryMs * 100) / 100,
      mergeMs: Math.round((nowMs() - tMerge0) * 100) / 100,
      totalMs: Math.round((nowMs() - tTotal0) * 100) / 100,
      sectionsMs: {
        setupMs: Math.round(prof.setupMs * 10) / 10,
        windowsMs: Math.round(prof.windowsMs * 10) / 10,
        shopfrontMs: Math.round(prof.shopfrontMs * 10) / 10,
        fallbackMs: Math.round(prof.fallbackMs * 10) / 10,
        reliefMs: Math.round(prof.reliefMs * 10) / 10,
        podiumMs: Math.round(prof.podiumMs * 10) / 10,
        roofMs: Math.round(prof.roofMs * 10) / 10,
        signageMs: Math.round(prof.signageMs * 10) / 10,
      },
    },
  };

  // Dusk / night emissive controller: smoothly drive every procedural glow.
  // Warm window lamps, glowing shop interiors, horizontal sign lightboxes and
  // the projecting vertical 竖牌灯箱 all lift at dusk so the street feels alive.
  //
  // `intensity` follows the scene's time-of-day ramp (afternoon 0 → golden
  // 0.38 → dusk 1.0). Inputs are clamped to a safe [0, 1.5] window so garbage
  // can never produce NaN/extreme emissive intensities, and the 0..1 range is
  // eased with a smoothstep so lamps "come on" gradually through golden hour
  // instead of snapping on linearly. Values above 1 extend linearly (overdrive).
  const DUSK_GLOW_MAX = 1.5;
  const setDuskGlow = (intensity: number): void => {
    const clamped = Number.isFinite(intensity) ? clamp(intensity, 0, DUSK_GLOW_MAX) : 0;
    const t = clamp01(clamped);
    const ramp = t * t * (3 - 2 * t) + (clamped - t);
    const drive = (material: THREE.Material | null, factor: number): void => {
      if (!material) return;
      const std = material as THREE.MeshStandardMaterial;
      if (std.isMeshStandardMaterial) std.emissiveIntensity = factor * ramp;
    };
    // Warm upper-floor window lamps — the emissive atlas only paints the lit
    // bays, so unlit bays / closed rooms stay dark at any intensity.
    drive(materials.windows, 1.66);
    // Projecting double-sided 竖牌灯箱 lightboxes — the brightest street cue.
    drive(materials.verticalSigns, 1.45);
    // Horizontal shop sign lightboxes.
    drive(materials.signs, 0.9);
    // Warm shop interiors (six lit palettes, dim half-closed, black shutters).
    drive(materials.shopfront, 1.24);
    // Caller-owned real street-view facade atlas: optional hook so a caller
    // that only drives `world.setDuskGlow` still gets dusk glow on photos.
    // Uses the clamped linear level so it matches main.ts's direct
    // `realFacadeAtlas.setEmissiveIntensity(duskIntensity)` call; safe no-op
    // when the atlas has no hook.
    if (realFacadeAtlas && typeof realFacadeAtlas.setEmissiveIntensity === 'function') {
      realFacadeAtlas.setEmissiveIntensity(clamped);
    }
  };

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    // Caller owns the real-facade atlas materials/textures: detach the meshes
    // that reference them so `disposeGroup` never disposes those materials.
    const transferred = new Set<THREE.Material>(realFacadeAtlas?.materials ?? []);
    const realFacadeMeshes: THREE.Mesh[] = [];
    if (transferred.size > 0) {
      group.traverse((child) => {
        const mesh = child as THREE.Mesh;
        if (!mesh.isMesh) return;
        const mat = mesh.material;
        const isTransferred = Array.isArray(mat)
          ? mat.some((m) => transferred.has(m))
          : !!mat && transferred.has(mat);
        if (isTransferred) realFacadeMeshes.push(mesh);
      });
      for (const mesh of realFacadeMeshes) {
        mesh.geometry.dispose();
        mesh.removeFromParent();
      }
    }
    disposeGroup(group);
    releaseFacadeTextures();
  };

  return {
    group,
    colliderSegments,
    stats,
    setDuskGlow,
    dispose,
  };
}

/* -------------------------------------------------------------------------- */
/* Small local colour helper (kept here to avoid pulling another module)      */
/* -------------------------------------------------------------------------- */

function rgbMix(a: RGB, b: RGB, t: number): RGB {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}
