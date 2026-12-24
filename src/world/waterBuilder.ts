/**
 * Water system assembler for the Yutai City IR (核心：西支河).
 *
 * - Water surfaces (polygon via earcut, or smooth ribbon for `surface='line'`)
 *   at `water_level_m ?? -1.80`, shaded by `createWaterMaterial` (flowing ripple
 *   normals, Fresnel sky reflection, warm sun glints, directional height fog).
 * - Riverbed at `riverbed_m ?? -3.20` so the water is never transparent into
 *   the void.
 * - 青石浆砌驳岸: sloped revetment walls from `-2.25 m` up to `+0.15 m` with a
 *   projecting stone ledge near the waterline (`-1.72 m`), an overhanging
 *   coping lip, baked vertex-colour damp/algae staining around the water level
 *   and a `pbrLibrary.createStoneWallMaterial` binding (which adds the wet
 *   waterline darkening + gloss).
 * - 岸边芦苇水草带: one batched alpha-tested Mesh of crossed reed / sedge /
 *   cattail cards along shallow water margins, wind-swung in the vertex shader.
 * - 鱼台荷叶点缀: one batched flat Mesh of floating lotus / lily-pad patches
 *   with gentle vertex bobbing on quiet canal margins.
 * - 滨水花岗岩护栏: continuous stone plinth + low granite post-and-rail parapet
 *   merged into the revetment mesh along the bank-top edge (openings at bridges
 *   and the sightseeing-boat dock), zero extra draw calls.
 * - Optional `railing_chains` -> low stone bank railings + colliders.
 * - `update(timeSeconds)` drives the water shader + vegetation sway; `waterBounds`
 *   answers "am I near the water?" for the soundscape / physics layers.
 */

import * as THREE from 'three';
import type { WaterRecord } from '../ir/schema';
import {
  createWaterMaterial,
  getWaterUniforms,
  updateWaterUniforms,
  type FogUniforms,
  type PbrLibrary,
  type WaterUpdateParams,
} from '../materials';
import {
  addFrameBox,
  attachFog,
  clamp,
  clamp01,
  computeRibbonFrames,
  distanceToPolyline,
  distanceToRing,
  disposeGroup,
  GeoAccumulator,
  hexToRgb,
  pointInPolygonWithHoles,
  polygonSignedArea,
  sanitizePolyline,
  sanitizeRing,
  triangulatePolygon,
  type EdgeFrame,
  type PlanarPoint,
  type RGB,
  type RibbonFrame,
  type Vec3,
  type WaterRecordExt,
  type WorldColliderSegment,
} from './geoUtils';

/* -------------------------------------------------------------------------- */
/* Constants                                                                   */
/* -------------------------------------------------------------------------- */

export const DEFAULT_WATER_LEVEL_M = -1.8;
export const DEFAULT_RIVERBED_M = -3.2;
export const DEFAULT_LINE_WATER_WIDTH_M = 46;
const BANK_TOP_Y = 0.15;
const BANK_BOTTOM_Y = -2.25;
const BANK_MID_Y = -1.2;
const BANK_SLOPE_RUN_M = 0.7;
const BANK_COPING_WIDTH_M = 0.4;
/** Projecting stone ledge just above the -1.80 m waterline. */
const BANK_LEDGE_Y = -1.72;
const BANK_LEDGE_DROP_M = 0.05;
const BANK_LEDGE_PROJECT_M = 0.16;
// (Wave 11: the old 9 cm lip / 16 cm fascia was replaced by the sculpted coping
// cornice — see CORNICE_* constants below.)
/** Damp / algae vertex-colour stain band around the water level. */
const BANK_WET_MIN_Y = -1.95;
const BANK_WET_MAX_Y = -1.45;

/* --- Waterside vegetation tuning --- */
const REED_CLUMP_TARGET = 286;
const REED_CLUMP_MAX = 324;
const LOTUS_CLUSTER_TARGET = 74;
const VEGETATION_TEXTURE_SIZE = 512;
/** Natural summer greens: deep shadowed olive → fresh sunlit leaf. */
const REED_PALETTE = {
  deep: '#2f5a24',
  mid: '#4f7c32',
  light: '#8aa94f',
  cattail: '#6b4c30',
} as const;

/* --- Riverside granite parapet tuning (merged into the revetment mesh) --- */
const PARAPET_POST_SPACING_M = 3.2;
/** Plinth / kerb seated on the landward half of the stone coping slab. */
const PARAPET_PLINTH_OUT0 = -0.42;
const PARAPET_PLINTH_OUT1 = -0.14;
const PARAPET_PLINTH_H = 0.22;
/** Granite post centre line and section, clear of any railing_chains boxes. */
const PARAPET_POST_OUT = -0.28;
const PARAPET_POST_SIZE = 0.26;
const PARAPET_POST_H = 0.8;
const PARAPET_POST_CAP_H = 0.1;
/** Continuous top rail + lower rail between posts. */
const PARAPET_RAIL_OUT0 = -0.35;
const PARAPET_RAIL_OUT1 = -0.21;
const PARAPET_LOWER_RAIL_Y0 = 0.44;
const PARAPET_LOWER_RAIL_Y1 = 0.54;
const PARAPET_TOP_RAIL_Y0 = 0.64;
const PARAPET_TOP_RAIL_Y1 = 0.78;
const PARAPET_PLINTH_COLOR: RGB = hexToRgb('#d2cec2', '#d2cec2');
const PARAPET_POST_COLOR: RGB = hexToRgb('#dedacd', '#dedacd');
const PARAPET_POST_CAP_COLOR: RGB = hexToRgb('#e8e4d8', '#e8e4d8');
const PARAPET_RAIL_COLOR: RGB = hexToRgb('#e3dfd3', '#e3dfd3');

/* --- Wave 11: sculpted granite coping cornice + warm-stone quay apron --- */
/** Projecting cap overhang of the sculpted coping cornice (past the bank-top edge). */
const CORNICE_CAP_OUT_M = 0.18;
/** Vertical cap fascia height (BANK_TOP_Y → BANK_TOP_Y − 0.085). */
const CORNICE_CAP_HEIGHT_M = 0.085;
/** Chamfered under-bevel foot offset (inward from the cap edge). */
const CORNICE_BEVEL_IN_M = 0.12;
/** Total cornice drop below BANK_TOP_Y (chamfer + lower fascia + soffit). */
const CORNICE_DROP_M = 0.18;
/** Cap slab extends this far landward of the bank-top edge (covers the parapet plinth base). */
const CORNICE_SLAB_IN_M = 0.44;
/** Warm-stone promenade apron width behind the coping on the east-channel quay. */
const QUAY_APRON_W_M = 2.27;
/** Apron overlap onto the park / promenade ground landward of the original bank line. */
const QUAY_APRON_BACK_M = 0.5;
/** Apron surface height: above block beds (0.157), sidewalks (0.15) and block ground (0.14). */
const QUAY_APRON_Y = 0.164;
/** Apron outer edge abuts the parapet plinth back face (landward of the bank-top edge). */
const QUAY_APRON_OUT_M = 0.42;
/** East-channel quay reach (Shot 06 right bank / Shot 07 upstream basin). */
const QUAY_REACH_MIN_X = 32;
const QUAY_REACH_MAX_X = 560;
const QUAY_REACH_MIN_Z = -90;
const QUAY_REACH_MAX_Z = 240;

/* --- Wave 11: revetment granite shader part ids (per-vertex aBankPart) --- */
const REVETMENT_PART_PARAPET = 0;
const REVETMENT_PART_WALL = 1;
const REVETMENT_PART_CORNICE = 2;
const REVETMENT_PART_APRON = 3;

/* --- Wave 11: upstream channel bend (Shot 07) --- */
/**
 * The 西支河 north bank east of the main bridge originally ran as one long
 * straight segment (5.5,178.6) → (298.2,127.0) → (383.5,95.0) → (631.7,−104.9),
 * which read from Shot 07 as a boxy rectangular canal ending in a hard weir line
 * at the footway bridge. The bend shifts the north bank southward (+z, into the
 * water) along x — smoothly from x = 150 m up to 30 m at x = 298.2 m, held to
 * 383.5 m and tapered back to 0 at 631.7 m — sweeping the upstream channel into a
 * natural gently curving reach that narrows to ~20 m around the bend. The vacated
 * wedge is filled with the warm-stone quay apron (same revetment mesh).
 */
const CHANNEL_BEND_START_X = 150;
const CHANNEL_BEND_FULL_X = 298.2;
const CHANNEL_BEND_HOLD_X = 383.5;
const CHANNEL_BEND_END_X = 631.7;
const CHANNEL_BEND_AMP_M = 30;
/** Original north-bank chain of the 西支河 ring (wat_00001), used to find bank edges. */
const XIZHI_NORTH_CHAIN: ReadonlyArray<PlanarPoint> = [
  [5.5, 178.6],
  [298.2, 127.0],
  [383.5, 95.0],
  [631.7, -104.9],
];
/** Original south-bank chain of the 西支河 ring (wat_00001). */
const XIZHI_SOUTH_CHAIN: ReadonlyArray<PlanarPoint> = [
  [16.2, 227.0],
  [313.4, 174.2],
  [405.3, 139.7],
];

/* --- Wave 9/10: aerial-view blue-jade body grade (chained on the water material) --- */
/**
 * Fragment snippet appended right after `outgoingLight = min( waterSurface, vec3( 1.65 ) );`
 * inside waterShader's reflection block (same lexical scope: `waterHighAlt`,
 * `waterViewDir`, `cameraPosition` and `outgoingLight` are all in scope there).
 *
 * - `waterHighAlt` is exactly 0 below 120 m camera height and at golden / dusk, so
 *   the uniform branch is skipped entirely for Shots 05/06/07/15/20/21 -> those
 *   low-angle water renders stay bit-identical.
 * - Inside high-altitude afternoon views the grade is split by view elevation:
 *   oblique aerial (Shot 14, cam ≈ 220 m, viewDir.y ≈ 0.25–0.58) calms the
 *   lime-teal toward a deeper, cooler blue-jade plus an oblique-only blue-channel
 *   lift (camera y ≥ 185–210 m AND non-steep view); steep top-down aerial (Shot 22,
 *   cam ≈ 170 m, viewDir.y ≈ 0.74–0.98) deepens the body to rich blue-jade (red
 *   absorbed harder, green held, blue lifted) and receives exactly 0 blue lift.
 */
const WATER_AERIAL_JADE_FRAGMENT = /* glsl */ `
		// Wave 9/10 steep-angle aerial blue-jade body grade (waterBuilder.ts).
		if ( waterHighAlt > 0.001 ) {
			// 0 for oblique aerial views (viewDir.y <= 0.60), 1 for near-top-down
			// aerial views (viewDir.y >= 0.74) — the two aerial shots sit cleanly on
			// opposite sides of this ramp.
			float waterAerialSteep = smoothstep( 0.60, 0.74, waterViewDir.y );
			// Oblique aerial (Shot 14): calmer, deeper, cooler blue-jade (less lime-teal cast).
			vec3 waterAerialOblique = outgoingLight * vec3( 0.94, 0.84, 1.12 );
			// Wave 10: oblique-only blue-channel lift. Fully on at camera y >= 210 m and
			// strictly 0 at the Shot 22 nadir (camera y ~170 m -> smoothstep(185,210,170) = 0
			// and steep view -> 1 - waterAerialSteep = 0), so Shot 22 stays byte-identical.
			float waterAerialObliqueLift = smoothstep( 185.0, 210.0, cameraPosition.y ) * ( 1.0 - waterAerialSteep );
			waterAerialOblique.b += 0.018 * waterAerialObliqueLift;
			// Near-top-down aerial (Shot 22): rich deep blue-jade river body.
			vec3 waterAerialTop = outgoingLight * vec3( 0.64, 1.035, 1.21 );
			vec3 waterAerialTar = mix( waterAerialOblique, waterAerialTop, waterAerialSteep );
			outgoingLight = mix( outgoingLight, waterAerialTar, waterHighAlt );
		}
`;

/** Cache-key suffix appended to waterShader's key so the patched program is distinct. */
const WATER_AERIAL_JADE_CACHE_KEY_SUFFIX = '::aerial-jade-v2';

/**
 * Bridge / road crossings of 西支河 (world XZ centreline spans inside the water
 * polygon, from `bridge_road_ids`). The parapet leaves a clean opening around
 * each crossing instead of clipping bridge decks and abutments.
 */
interface ParapetOpening {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  halfWidth: number;
}

const PARAPET_OPENING_SEGMENTS: readonly ParapetOpening[] = [
  // rd_0001 北环路
  { ax: 378.3, az: -746.5, bx: 425.2, bz: -749.6, halfWidth: 9.6 },
  // rd_0002 湖陵三路
  { ax: -485.5, az: 293.8, bx: -479.5, bz: 347.3, halfWidth: 9.6 },
  // rd_0004 西支河桥
  { ax: 382.0, az: -733.2, bx: 429.8, bz: -736.4, halfWidth: 9.6 },
  // rd_0043
  { ax: 368.7, az: -784.3, bx: 385.5, bz: -724.0, halfWidth: 5.6 },
  // rd_0045
  { ax: 433.3, az: -726.2, bx: 442.4, bz: -707.9, halfWidth: 6.0 },
  // rd_0084 footway bridge
  { ax: 267.1, az: 131.0, bx: 271.7, bz: 181.8, halfWidth: 4.6 },
  // rd_0040 (north tip crossing; was missing and left the parapet across the road approach)
  { ax: 256.8, az: -1180.0, bx: 272.8, bz: -1238.0, halfWidth: 5.6 },
];

/**
 * Bridge landmark keep-out frame.
 *
 * `src/landmarks/xizhiRiverBridge.ts` authors the main bridge, its piers and
 * the NW sightseeing-boat dock in a construction frame whose origin sits at
 * world `(14.61, 197.47) + X_SHIFT (-1.51)` = `(13.10, 197.47)`. The keep-out
 * limits are the landmark-local ones (`|x| < 18 && |z| < 42` for the main
 * bridge; dock `x ∈ [-52, -16], z ∈ [-36, 8]` — extended south to cover the
 * moored boats at local z ≈ -4.9..+2) mapped into world space so cards never
 * clip bridge piers or the boat dock.
 */
const BRIDGE_FRAME_X = 14.61 - 1.51;
const BRIDGE_FRAME_Z = 197.47;
const REED_BRIDGE_HALF_X = 18;
const REED_BRIDGE_HALF_Z = 42;
const REED_DOCK_MIN_X = -52;
const REED_DOCK_MAX_X = -10;
const REED_DOCK_MIN_Z = -36;
const REED_DOCK_MAX_Z = 8;

/* -------------------------------------------------------------------------- */
/* Water bounds (soundscape / physics proximity query)                         */
/* -------------------------------------------------------------------------- */

export interface WaterBoundsEntry {
  id: string;
  name?: string;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  /** Outer ring followed by hole rings (polygon water). Empty for line water. */
  polygons: PlanarPoint[][];
  /** Centerline (line water). Null for polygon water. */
  centerline: PlanarPoint[] | null;
  /** Half channel width (line water); 0 for polygon water. */
  halfWidth: number;
}

/**
 * Proximity index for water bodies. `isNearWater(x, z, margin)` is cheap
 * enough to call every physics tick (bbox rejection + exact polygon / line
 * distance).
 */
export class WaterBounds {
  readonly entries: readonly WaterBoundsEntry[];
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;

  constructor(entries: readonly WaterBoundsEntry[]) {
    this.entries = entries;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const e of entries) {
      if (e.minX < minX) minX = e.minX;
      if (e.maxX > maxX) maxX = e.maxX;
      if (e.minZ < minZ) minZ = e.minZ;
      if (e.maxZ > maxZ) maxZ = e.maxZ;
    }
    if (!Number.isFinite(minX)) {
      this.minX = 0;
      this.maxX = 0;
      this.minZ = 0;
      this.maxZ = 0;
    } else {
      this.minX = minX;
      this.maxX = maxX;
      this.minZ = minZ;
      this.maxZ = maxZ;
    }
  }

  get isEmpty(): boolean {
    return this.entries.length === 0;
  }

  private entryDistance(entry: WaterBoundsEntry, x: number, z: number): number {
    let best = Infinity;
    if (entry.polygons.length > 0) {
      const outer = entry.polygons[0]!;
      const holes = entry.polygons.slice(1);
      if (pointInPolygonWithHoles(x, z, outer, holes)) return 0;
      best = Math.min(best, distanceToRing(x, z, outer));
      for (const hole of holes) best = Math.min(best, distanceToRing(x, z, hole));
    }
    if (entry.centerline && entry.centerline.length >= 1) {
      const d = Math.max(0, distanceToPolyline(x, z, entry.centerline) - entry.halfWidth);
      if (d < best) best = d;
    }
    return best;
  }

  /** Distance to the nearest water edge (0 when inside a water body). */
  distanceToWater(x: number, z: number): number {
    let best = Infinity;
    for (const entry of this.entries) {
      if (
        x < entry.minX - 80 ||
        x > entry.maxX + 80 ||
        z < entry.minZ - 80 ||
        z > entry.maxZ + 80
      ) {
        continue;
      }
      const d = this.entryDistance(entry, x, z);
      if (d < best) best = d;
    }
    return best;
  }

  /** True when (x, z) is within `margin` metres of any water body (or inside). */
  isNearWater(x: number, z: number, margin = 24): boolean {
    for (const entry of this.entries) {
      if (
        x < entry.minX - margin ||
        x > entry.maxX + margin ||
        z < entry.minZ - margin ||
        z > entry.maxZ + margin
      ) {
        continue;
      }
      if (this.entryDistance(entry, x, z) <= margin) return true;
    }
    return false;
  }

  /** True when (x, z) is inside (or within `margin` of) water. */
  contains(x: number, z: number, margin = 0): boolean {
    return this.isNearWater(x, z, margin);
  }
}

/* -------------------------------------------------------------------------- */
/* Result contract                                                             */
/* -------------------------------------------------------------------------- */

export interface WaterBuildOptions {
  pbrLib?: PbrLibrary | null;
  fogUniforms?: FogUniforms | null;
}

export interface WaterStats {
  drawCalls: number;
  triangles: number;
  waterBodies: number;
  surfaces: number;
  revetmentLengthM: number;
  railingLengthM: number;
}

export interface WaterBuildResult {
  group: THREE.Group;
  /** Advance the water shader (call once per frame with elapsed seconds). */
  update: (timeSeconds: number, params?: WaterUpdateParams) => void;
  /** Proximity queries for soundscape / physics. */
  waterBounds: WaterBounds;
  /** Bank railing colliders (railing_chains). */
  colliderSegments: WorldColliderSegment[];
  stats: WaterStats;
  /** Release every geometry, material and procedural CanvasTexture owned here. */
  dispose: () => void;
}

/* -------------------------------------------------------------------------- */
/* Geometry helpers                                                            */
/* -------------------------------------------------------------------------- */

function appendWaterPolygon(
  acc: GeoAccumulator,
  outer: readonly PlanarPoint[],
  holes: readonly PlanarPoint[][],
  y: number,
  uvY: number,
): number {
  const tri = triangulatePolygon(outer, holes);
  if (!tri) return 0;
  let count = 0;
  const verts = tri.vertices;
  for (let i = 0; i < tri.triangles.length; i += 3) {
    const ia = tri.triangles[i]!;
    const ib = tri.triangles[i + 1]!;
    const ic = tri.triangles[i + 2]!;
    const a = verts[ia];
    const b = verts[ib];
    const c = verts[ic];
    if (!a || !b || !c) continue;
    // (b - a) x (c - a) has Y component -crossY in three.js' right-handed frame,
    // so swap when crossY > 0 to keep every triangle CCW seen from above (+Y).
    const crossY = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(crossY) < 1e-5) continue;
    const pb = crossY < 0 ? b : c;
    const pc = crossY < 0 ? c : b;
    const base = acc.vertexCount;
    acc.addVertex(a[0], y, a[1], 0, 1, 0, a[0] * 0.1, uvY);
    acc.addVertex(pb[0], y, pb[1], 0, 1, 0, pb[0] * 0.1, uvY);
    acc.addVertex(pc[0], y, pc[1], 0, 1, 0, pc[0] * 0.1, uvY);
    acc.addIndexedTriangle(base, base + 1, base + 2);
    count++;
  }
  return count;
}

function appendWaterRibbon(
  acc: GeoAccumulator,
  frames: readonly RibbonFrame[],
  halfWidth: number,
  y: number,
  shoreFromUv: boolean,
): void {
  const n = frames.length;
  if (n < 2) return;
  const base = acc.vertexCount;
  for (let i = 0; i < n; i++) {
    const f = frames[i]!;
    const lx = f.x - f.rx * halfWidth;
    const lz = f.z - f.rz * halfWidth;
    const rx = f.x + f.rx * halfWidth;
    const rz = f.z + f.rz * halfWidth;
    // uv.y = 0..1 across the channel -> shallow-water tint near both banks
    acc.addVertex(lx, y, lz, 0, 1, 0, f.s, shoreFromUv ? 0 : 0.5);
    acc.addVertex(rx, y, rz, 0, 1, 0, f.s, shoreFromUv ? 1 : 0.5);
  }
  for (let i = 0; i < n - 1; i++) {
    const li = base + i * 2;
    const ri = li + 1;
    const ln = li + 2;
    const rn = ri + 2;
    acc.addIndexedTriangle(li, ri, ln);
    acc.addIndexedTriangle(ri, rn, ln);
  }
}

function bankOffsetAt(y: number): number {
  const t = (BANK_TOP_Y - y) / (BANK_TOP_Y - BANK_BOTTOM_Y);
  return BANK_SLOPE_RUN_M * clamp(t, 0, 1);
}

interface BankColors {
  bottom: RGB;
  mid: RGB;
  top: RGB;
}

function makeBankColors(usePbrTexture: boolean): BankColors {
  const base: RGB = usePbrTexture ? [1, 1, 1] : hexToRgb('#BDB8AE', '#BDB8AE');
  const scale = (f: number): RGB => [base[0] * f, base[1] * f, base[2] * f];
  return {
    bottom: scale(0.6),
    mid: scale(0.8),
    top: scale(1.0),
  };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep01(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Vertical vertex-colour profile for the 青石浆砌驳岸:
 *  - bottom → mid → top ambient gradient;
 *  - damp algae / moss stain band (`BANK_WET_MIN_Y .. BANK_WET_MAX_Y`) where
 *    the stone meets the olive-jade canal water — darker and slightly green.
 */
function bankColorAt(y: number, colors: BankColors): RGB {
  let base: RGB;
  if (y <= BANK_MID_Y) {
    const t = clamp01((y - BANK_BOTTOM_Y) / (BANK_MID_Y - BANK_BOTTOM_Y));
    base = [
      lerp(colors.bottom[0], colors.mid[0], t),
      lerp(colors.bottom[1], colors.mid[1], t),
      lerp(colors.bottom[2], colors.mid[2], t),
    ];
  } else {
    const t = clamp01((y - BANK_MID_Y) / (BANK_TOP_Y - BANK_MID_Y));
    base = [
      lerp(colors.mid[0], colors.top[0], t),
      lerp(colors.mid[1], colors.top[1], t),
      lerp(colors.mid[2], colors.top[2], t),
    ];
  }
  const wet = 1 - smoothstep01(BANK_WET_MIN_Y, BANK_WET_MAX_Y, y);
  if (wet <= 0.001) return base;
  // Damp stone: darkened and tinted toward olive-green algae.
  return [
    base[0] * lerp(1, 0.56, wet),
    base[1] * lerp(1, 0.66, wet),
    base[2] * lerp(1, 0.52, wet),
  ];
}

/* -------------------------------------------------------------------------- */
/* Wave 11: upstream channel bend + warm-stone quay apron helpers              */
/* -------------------------------------------------------------------------- */

function chainZAtX(chain: ReadonlyArray<PlanarPoint>, x: number): number {
  const n = chain.length;
  let i = 0;
  while (i < n - 2 && x > chain[i + 1]![0]) i++;
  const a = chain[i]!;
  const b = chain[i + 1]!;
  return a[1] + ((b[1] - a[1]) * (x - a[0])) / (b[0] - a[0]);
}

function chainSlopeAtX(chain: ReadonlyArray<PlanarPoint>, x: number): number {
  const n = chain.length;
  let i = 0;
  while (i < n - 2 && x > chain[i + 1]![0]) i++;
  const a = chain[i]!;
  const b = chain[i + 1]!;
  return (b[1] - a[1]) / (b[0] - a[0]);
}

/** Original 西支河 north-bank line z at x. */
function northBankLineZ(x: number): number {
  return chainZAtX(XIZHI_NORTH_CHAIN, x);
}

/** Original 西支河 north-bank slope dz/dx at x. */
function northBankLineSlope(x: number): number {
  return chainSlopeAtX(XIZHI_NORTH_CHAIN, x);
}

/** Smooth southward (+z, into the water) shift of the north bank at x (metres). */
function northBendShift(x: number): number {
  if (x <= CHANNEL_BEND_START_X || x >= CHANNEL_BEND_END_X) return 0;
  if (x <= CHANNEL_BEND_FULL_X) {
    const t = (x - CHANNEL_BEND_START_X) / (CHANNEL_BEND_FULL_X - CHANNEL_BEND_START_X);
    return CHANNEL_BEND_AMP_M * t * t * (3 - 2 * t);
  }
  if (x <= CHANNEL_BEND_HOLD_X) return CHANNEL_BEND_AMP_M;
  const u = (CHANNEL_BEND_END_X - x) / (CHANNEL_BEND_END_X - CHANNEL_BEND_HOLD_X);
  return CHANNEL_BEND_AMP_M * u * u * (3 - 2 * u);
}

/** d(northBendShift)/dx. */
function northBendSlope(x: number): number {
  if (x <= CHANNEL_BEND_START_X || x >= CHANNEL_BEND_END_X) return 0;
  if (x <= CHANNEL_BEND_FULL_X) {
    const t = (x - CHANNEL_BEND_START_X) / (CHANNEL_BEND_FULL_X - CHANNEL_BEND_START_X);
    return (CHANNEL_BEND_AMP_M * 6 * t * (1 - t)) / (CHANNEL_BEND_FULL_X - CHANNEL_BEND_START_X);
  }
  if (x <= CHANNEL_BEND_HOLD_X) return 0;
  const u = (CHANNEL_BEND_END_X - x) / (CHANNEL_BEND_END_X - CHANNEL_BEND_HOLD_X);
  return -(CHANNEL_BEND_AMP_M * 6 * u * (1 - u)) / (CHANNEL_BEND_END_X - CHANNEL_BEND_HOLD_X);
}

function distanceToChain(x: number, z: number, chain: ReadonlyArray<PlanarPoint>): number {
  let best = Infinity;
  for (let i = 0; i < chain.length - 1; i++) {
    const a = chain[i]!;
    const b = chain[i + 1]!;
    const d = distancePointToSegment2D(x, z, a[0], a[1], b[0], b[1]);
    if (d < best) best = d;
  }
  return best;
}

/** True when (x, z) sits on the original 西支河 north-bank chain (within 0.6 m). */
function isOnNorthChain(x: number, z: number): boolean {
  return x >= 5 && x <= 640 && distanceToChain(x, z, XIZHI_NORTH_CHAIN) < 0.6;
}

/** True when the bank-margin segment lies on the original north-bank chain. */
function isNorthChainSeg(seg: { ax: number; az: number; bx: number; bz: number }): boolean {
  return isOnNorthChain(seg.ax, seg.az) && isOnNorthChain(seg.bx, seg.bz);
}

/**
 * Rebuild the 西支河 ring with the upstream north-bank bend: every edge of the
 * north-bank chain is subdivided (≤ 12 m pieces) and each new vertex is shifted
 * south (+z) by northBendShift(x). All other edges pass through untouched.
 */
function bendChannelRing(ring: readonly PlanarPoint[]): {
  ring: PlanarPoint[];
  /** Original edge index that each bent vertex / outgoing edge came from. */
  edgeTags: number[];
} {
  const out: PlanarPoint[] = [];
  const edgeTags: number[] = [];
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    const midX = (a[0] + b[0]) * 0.5;
    const midZ = (a[1] + b[1]) * 0.5;
    const onChain =
      len > 0.05 &&
      isOnNorthChain(a[0], a[1]) &&
      isOnNorthChain(b[0], b[1]) &&
      isOnNorthChain(midX, midZ);
    // Wave 12 Campaign D: only vertices that actually sit on the north-bank
    // chain are displaced. The shift is a function of x alone, so applying it
    // to every ring vertex also dragged the south bank, the downstream east
    // reach and the northern loop up to 30 m south — misaligning the bridge
    // openings (rd_0001/0004/0040/0043/0045/0084), railing chains and blocks,
    // and stranding the south-bank riparian reeds mid-channel. Non-chain
    // vertices stay exactly on the IR shoreline.
    const vertexShift = isOnNorthChain(a[0], a[1]) ? northBendShift(a[0]) : 0;
    out.push([a[0], a[1] + vertexShift]);
    edgeTags.push(i);
    if (!onChain) continue;
    const steps = Math.max(1, Math.ceil(len / 12));
    for (let k = 1; k < steps; k++) {
      const t = k / steps;
      const x = a[0] + dx * t;
      const z = a[1] + dz * t;
      out.push([x, z + northBendShift(x)]);
      edgeTags.push(i);
    }
  }
  return { ring: out, edgeTags };
}

interface ChannelBendRiparianEdge {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  nx: number;
  nz: number;
  len: number;
}

interface ChannelBendInfo {
  changed: boolean;
  yWater: number;
  /** Riparian cluster frames along the bent north bank + far south bank. */
  riparianEdges: ChannelBendRiparianEdge[];
}

/**
 * Apply the upstream bend to the 西支河 polygon record and collect the riparian
 * planting frames along the new bent banks. Other water records are copied as-is.
 */
function bendUpstreamChannelRecords(
  records: readonly WaterRecord[],
): { records: WaterRecord[]; bend: ChannelBendInfo; edgeTags: Map<object, number[]> } {
  const bend: ChannelBendInfo = { changed: false, yWater: DEFAULT_WATER_LEVEL_M, riparianEdges: [] };
  const edgeTags = new Map<object, number[]>();
  let changed = false;
  const out = records.map((raw) => {
    const rec = raw as WaterRecordExt;
    if (rec.surface === 'line' || !rec.polygon || rec.polygon.length < 12) return raw;
    const ring = sanitizeRing(rec.polygon ?? null);
    if (ring.length < 12) return raw;
    const hasNorthJog = ring.some((p) => Math.hypot(p[0] - 298.2, p[1] - 127.0) < 1.5);
    const hasSouthJog = ring.some((p) => Math.hypot(p[0] - 313.4, p[1] - 174.2) < 1.5);
    if (!hasNorthJog || !hasSouthJog) return raw;
    const bent = bendChannelRing(ring);
    const bentRing = bent.ring;
    changed = true;
    bend.changed = true;
    bend.yWater = Number.isFinite(rec.water_level_m)
      ? (rec.water_level_m as number)
      : DEFAULT_WATER_LEVEL_M;
    // Riparian frames along the bent north bank (x 150..475).
    const northPts: PlanarPoint[] = [];
    for (const p of bentRing) {
      const x = p[0];
      if (x < 145 || x > 475) continue;
      if (Math.abs(p[1] - (northBankLineZ(x) + northBendShift(x))) < 0.6) northPts.push(p);
    }
    for (let i = 0; i < northPts.length - 1; i++) {
      const a = northPts[i]!;
      const b = northPts[i + 1]!;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      if (len < 0.5 || dx <= 0) continue;
      const tx = dx / len;
      const tz = dz / len;
      bend.riparianEdges.push({ ax: a[0], az: a[1], bx: b[0], bz: b[1], nx: -tz, nz: tx, len });
    }
    // Riparian frames along the far south bank (x 210..400).
    for (let c = 0; c < XIZHI_SOUTH_CHAIN.length - 1; c++) {
      const s0 = XIZHI_SOUTH_CHAIN[c]!;
      const s1 = XIZHI_SOUTH_CHAIN[c + 1]!;
      const dx = s1[0] - s0[0];
      const dz = s1[1] - s0[1];
      const len = Math.hypot(dx, dz);
      const tx = dx / len;
      const tz = dz / len;
      const steps = Math.max(1, Math.ceil(len / 12));
      for (let k = 0; k < steps; k++) {
        const tA = k / steps;
        const tB = (k + 1) / steps;
        const ax = s0[0] + dx * tA;
        const bx = s0[0] + dx * tB;
        if ((ax + bx) * 0.5 < 210 || (ax + bx) * 0.5 > 400) continue;
        bend.riparianEdges.push({
          ax,
          az: s0[1] + dz * tA,
          bx,
          bz: s0[1] + dz * tB,
          nx: tz,
          nz: -tx,
          len: len * (tB - tA),
        });
      }
    }
    const bentRec = { ...(raw as unknown as Record<string, unknown>), polygon: bentRing } as unknown as WaterRecord;
    edgeTags.set(bentRec as unknown as object, bent.edgeTags);
    return bentRec;
  });
  return { records: changed ? out : (records as WaterRecord[]), bend, edgeTags };
}

/** Displacement of the bent north bank at a bank-top point (0 for all other banks). */
function northBankBendShiftAt(x: number, z: number): number {
  const s = northBendShift(x);
  if (s <= 0.001) return 0;
  return Math.abs(z - (northBankLineZ(x) + s)) <= 0.6 ? s : 0;
}

/**
 * Wave 12 Campaign D: remap a bank-top railing chain (and its collider) onto
 * the bent north bank. Chain segments that lie on the original north-bank
 * chain are resampled to a <= 6 m step (finer than the <= 12 m revetment step
 * so the railing hugs the curve) and displaced by `northBendShift(x)`; every
 * other chain (south bank, downstream east reach, west reach) passes through
 * untouched, so neither railings nor colliders drift off their shoreline.
 */
function remapRailingChainForBend(chain: readonly PlanarPoint[]): PlanarPoint[] {
  const n = chain.length;
  if (n < 2) return chain.slice();
  let needsBend = false;
  for (const p of chain) {
    if (isOnNorthChain(p[0], p[1]) && northBendShift(p[0]) > 0.001) {
      needsBend = true;
      break;
    }
  }
  if (!needsBend) return chain.slice();
  const out: PlanarPoint[] = [];
  for (let i = 0; i < n; i++) {
    const a = chain[i]!;
    if (i === n - 1) {
      out.push([a[0], a[1] + (isOnNorthChain(a[0], a[1]) ? northBendShift(a[0]) : 0)]);
      break;
    }
    const b = chain[i + 1]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    const onChain =
      len > 0.05 &&
      isOnNorthChain(a[0], a[1]) &&
      isOnNorthChain(b[0], b[1]) &&
      isOnNorthChain((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5);
    const steps = onChain ? Math.max(1, Math.ceil(len / 6)) : 1;
    for (let k = 0; k < steps; k++) {
      const t = k / steps;
      const x = a[0] + dx * t;
      const z = a[1] + dz * t;
      const shift = isOnNorthChain(x, z) ? northBendShift(x) : 0;
      out.push([x, z + shift]);
    }
  }
  return out;
}

function isQuayReachEdge(midX: number, midZ: number): boolean {
  return (
    midX >= QUAY_REACH_MIN_X &&
    midX <= QUAY_REACH_MAX_X &&
    midZ >= QUAY_REACH_MIN_Z &&
    midZ <= QUAY_REACH_MAX_Z
  );
}

/**
 * Wave 11: warm-stone promenade apron behind the sculpted coping cornice.
 * Spans from the parapet plinth back face (0.42 m landward of the bank-top
 * edge) inland: normally 2.27 m wide; on the upstream bend's vacated wedge the
 * apron widens to cover the whole wedge back to 0.5 m past the original bank
 * line (d = bank displacement in metres). Merged into the revetment mesh.
 */
function appendQuayApron(
  acc: GeoAccumulator,
  parts: number[],
  aTop: PlanarPoint,
  bTop: PlanarPoint,
  wtAx: number,
  wtAz: number,
  wtBx: number,
  wtBz: number,
  u0: number,
  u1: number,
  dA: number,
  dB: number,
): void {
  const outer = QUAY_APRON_OUT_M;
  const innerA = Math.max(QUAY_APRON_W_M, dA + QUAY_APRON_BACK_M);
  const innerB = Math.max(QUAY_APRON_W_M, dB + QUAY_APRON_BACK_M);
  const from = acc.vertexCount;
  const OA: Vec3 = [aTop[0] - wtAx * outer, QUAY_APRON_Y, aTop[1] - wtAz * outer];
  const OB: Vec3 = [bTop[0] - wtBx * outer, QUAY_APRON_Y, bTop[1] - wtBz * outer];
  const IB: Vec3 = [bTop[0] - wtBx * innerB, QUAY_APRON_Y, bTop[1] - wtBz * innerB];
  const IA: Vec3 = [aTop[0] - wtAx * innerA, QUAY_APRON_Y, aTop[1] - wtAz * innerA];
  const apronColor: RGB = [0.62, 0.54, 0.43];
  acc.addQuad(
    OA,
    OB,
    IB,
    IA,
    apronColor,
    [
      [u0, 0],
      [u1, 0],
      [u1, innerB - outer],
      [u0, innerA - outer],
    ],
    [0, 1, 0],
  );
  for (let i = from; i < acc.vertexCount; i++) parts[i] = REVETMENT_PART_APRON;
}

/* -------------------------------------------------------------------------- */
/* Wave 11: procedural coursed-granite revetment shader                       */
/* -------------------------------------------------------------------------- */

const REVETMENT_GRANITE_VERT_DECL = /* glsl */ `
attribute float aBankPart;
varying float vBankPart;
`;

const REVETMENT_GRANITE_VERT_BODY = /* glsl */ `
	vBankPart = aBankPart;
`;

const REVETMENT_GRANITE_FRAG_DECL = /* glsl */ `
varying float vBankPart;
float yhHash1( float n ) { return fract( sin( n * 127.1 + 311.7 ) * 43758.5453 ); }
float yhHash2( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
float yhNoise( vec2 p ) {
	vec2 i = floor( p );
	vec2 f = fract( p );
	f = f * f * ( 3.0 - 2.0 * f );
	float a = yhHash2( i );
	float b = yhHash2( i + vec2( 1.0, 0.0 ) );
	float c = yhHash2( i + vec2( 0.0, 1.0 ) );
	float d = yhHash2( i + vec2( 1.0, 1.0 ) );
	return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}
`;

const REVETMENT_GRANITE_FRAGMENT = /* glsl */ `
	{
		// Wave 11: procedural coursed granite revetment (waterBuilder.ts).
		// vBankPart: 0 = granite parapet (plinth / posts / caps / rails),
		// 1 = coursed ashlar wall face, 2 = cut-granite cornice / coping slabs,
		// 3 = warm-stone quay apron pavers.
		#ifdef USE_MAP
		vec3 yhCol;
		float yhRough;
		float yhWy = vYutaiPbrWorldPos.y;
		float yhWx = vYutaiPbrWorldPos.x * 0.71 + vYutaiPbrWorldPos.z;
		if ( vBankPart < 0.5 ) {
			// ---- granite parapet: smooth cut granite (world-space grain) ----
			float yhWz = vYutaiPbrWorldPos.x * 0.83 - vYutaiPbrWorldPos.z * 0.57;
			float yhWpx = max( fwidth( yhWz ), fwidth( yhWy ) ) + 1e-4;
			float yhWSpeck = 1.0 - smoothstep( 0.02, 0.09, yhWpx );
			vec3 pgA = vec3( 0.480, 0.445, 0.382 );
			vec3 pgB = vec3( 0.415, 0.384, 0.328 );
			vec3 par = mix( pgA, pgB, yhNoise( vec2( yhWz * 0.55, yhWy * 0.55 + 3.0 ) ) );
			par *= 0.95 + 0.10 * yhNoise( vec2( yhWz * 4.5 + 2.0, yhWy * 4.5 ) );
			float psp = yhHash2( floor( vec2( yhWz, yhWy ) * 55.0 ) );
			par *= 1.0 + ( psp - 0.5 ) * 0.14 * yhWSpeck;
			// subtle ground-damp darkening at the base, cleaner light stone above
			par *= 0.92 + 0.10 * smoothstep( 0.15, 0.9, yhWy );
			yhCol = par;
			yhRough = 0.78;
		} else {
			vec2 yhUv = vMapUv;
			float yhU = yhUv.x;
			float yhV = yhUv.y;
			float yhPx = max( fwidth( yhU ), fwidth( yhV ) ) + 1e-4;
			float yhFade = 1.0 - smoothstep( 0.045, 0.15, yhPx );
			float yhSpeckFade = 1.0 - smoothstep( 0.015, 0.07, yhPx );
			if ( vBankPart < 1.5 ) {
				// ---- coursed ashlar granite wall: 0.34 m courses, staggered blocks ----
				float cH = 0.34;
				float row = floor( yhV / cH );
				float vf = yhV - row * cH;
				float rH = yhHash1( row * 3.71 + 11.0 );
				float bLen = 0.62 + 0.48 * rH;
				float uo = yhU + row * 0.43 + rH * 1.37;
				float colI = floor( uo / bLen );
				float uf = uo - colI * bLen;
				float bHa = yhHash2( vec2( colI + 7.0, row * 1.37 + 3.0 ) );
				float bHb = yhHash2( vec2( colI * 1.91 + 21.0, row * 2.11 + 9.0 ) );
				float dV = min( vf, cH - vf );
				float dU = min( uf, bLen - uf );
				float jw = max( 0.012, yhPx * 0.7 );
				float joint = ( 1.0 - smoothstep( jw, jw + max( yhPx * 0.8, 0.006 ), min( dV, dU ) ) ) * yhFade;
				vec3 gA = vec3( 0.430, 0.396, 0.332 );
				vec3 gB = vec3( 0.352, 0.324, 0.272 );
				vec3 blk = mix( gA, gB, bHa );
				blk *= 0.90 + 0.22 * bHb;
				blk += ( bHb - 0.5 ) * vec3( 0.030, 0.015, -0.012 );
				float sp = yhHash2( floor( vec2( yhU, yhV ) * 58.0 ) );
				blk *= 1.0 + ( sp - 0.5 ) * 0.18 * yhSpeckFade;
				blk *= 0.93 + 0.14 * yhNoise( vec2( yhU * 8.0, yhV * 2.6 ) );
				float topBand = smoothstep( cH * 0.76, cH, vf );
				float botBand = 1.0 - smoothstep( 0.0, cH * 0.24, vf );
				blk *= 1.0 + 0.10 * topBand * ( 1.0 - joint ) - 0.11 * botBand * ( 1.0 - joint );
				vec3 mortar = vec3( 0.072, 0.068, 0.058 );
				yhCol = mix( blk, mortar, joint );
				// wet patina strictly near the waterline (world y ~ -1.80)
				float yhWave = 0.045 * sin( yhWx * 2.3 );
				float yhWet = 1.0 - smoothstep( -1.80, -1.46, yhWy + yhWave );
				float yhLow = 1.0 - smoothstep( -1.92, -1.66, yhWy + yhWave );
				yhCol = mix( yhCol, yhCol * vec3( 0.42, 0.47, 0.41 ), yhWet );
				yhCol = mix( yhCol, yhCol * vec3( 0.60, 0.68, 0.50 ), yhLow * 0.5 );
				yhRough = mix( 0.86, 0.30, yhWet );
			} else if ( vBankPart < 2.5 ) {
				// ---- sculpted cornice / coping: cut granite slabs (u = arc, v = profile wrap) ----
				float sl = 1.32;
				float uu = yhU / sl + 0.5;
				float scol = floor( uu );
				float suf = ( uu - scol ) * sl;
				float sHash = yhHash1( scol * 2.63 + 5.0 );
				float sHashB = yhHash1( scol * 5.17 + 13.0 );
				float dS = min( suf, sl - suf );
				float jw2 = max( 0.009, yhPx * 0.6 );
				float joint2 = ( 1.0 - smoothstep( jw2, jw2 + max( yhPx * 0.7, 0.005 ), dS ) ) * yhFade;
				vec3 gA2 = vec3( 0.500, 0.464, 0.396 );
				vec3 gB2 = vec3( 0.412, 0.381, 0.320 );
				vec3 slab = mix( gA2, gB2, sHash );
				slab *= 0.94 + 0.12 * sHashB;
				slab *= 0.94 + 0.12 * yhNoise( vec2( yhU * 7.0 + 3.0, yhV * 9.0 ) );
				float sp2 = yhHash2( floor( vec2( yhU, yhV ) * 64.0 ) );
				slab *= 1.0 + ( sp2 - 0.5 ) * 0.14 * yhSpeckFade;
				float face = 1.0;
				if ( yhV > 0.825 ) face = 0.60;
				else if ( yhV > 0.79 ) face = 0.90;
				else if ( yhV > 0.705 ) face = 0.87;
				else if ( yhV > 0.62 ) face = 0.96;
				slab *= face;
				if ( yhV < 0.62 ) {
					slab *= 1.0 + 0.06 * smoothstep( 0.45, 0.62, yhV );
				}
				yhCol = mix( slab, vec3( 0.085, 0.080, 0.070 ), joint2 );
				yhRough = 0.80;
			} else {
				// ---- warm-stone promenade apron pavers (u = bank arc, v = metres inland) ----
				float pW = 0.46;
				float pL = 0.74;
				float prow = floor( yhV / pW );
				float vf2 = yhV - prow * pW;
				float pu = yhU / pL + 0.5 * mod( prow, 2.0 );
				float pcol = floor( pu );
				float uf2 = ( pu - pcol ) * pL;
				float pHa = yhHash2( vec2( pcol + 13.0, prow * 1.93 + 5.0 ) );
				float pHb = yhHash2( vec2( pcol * 1.77 + 31.0, prow * 2.57 + 17.0 ) );
				float dV2 = min( vf2, pW - vf2 );
				float dU2 = min( uf2, pL - uf2 );
				float joint3 = ( 1.0 - smoothstep( 0.010, 0.010 + max( yhPx * 0.8, 0.005 ), min( dV2, dU2 ) ) ) * yhFade;
				vec3 pA = vec3( 0.470, 0.398, 0.296 );
				vec3 pB = vec3( 0.395, 0.332, 0.242 );
				vec3 paver = mix( pA, pB, pHa );
				paver *= 0.92 + 0.16 * pHb;
				paver *= 0.93 + 0.14 * yhNoise( vec2( yhU * 5.0 + 9.0, yhV * 5.0 + 2.0 ) );
				float sp3 = yhHash2( floor( vec2( yhU, yhV ) * 46.0 ) );
				paver *= 1.0 + ( sp3 - 0.5 ) * 0.16 * yhSpeckFade;
				float topB2 = smoothstep( pW * 0.72, pW, vf2 );
				paver *= 1.0 + 0.05 * topB2 * ( 1.0 - joint3 );
				yhCol = mix( paver, vec3( 0.11, 0.098, 0.080 ), joint3 );
				yhRough = 0.84;
			}
		}
		diffuseColor.rgb = yhCol;
		roughnessFactor = yhRough;
		#endif
	}
`;

/**
 * Append one revetment wall strip between two bank-top points.
 * `wt` points from the bank edge toward the water (unit horizontal).
 *
 * Profile (bottom → top):
 *  - sloped 浆砌块石 wall from -2.25 m up to a projecting stone ledge at
 *    -1.72 m (16 cm shelf + short front face) near the waterline;
 *  - sloped upper wall to the bank top (+0.15 m) with baked vertex-colour
 *    damp / algae staining around the -1.95..-1.45 m water zone;
 *  - stone coping slab with an overhanging lip (+9 cm past the water edge),
 *    a short fascia and a closed underside soffit.
 */
function appendBankSegment(
  acc: GeoAccumulator,
  parts: number[],
  aTop: PlanarPoint,
  bTop: PlanarPoint,
  wtAx: number,
  wtAz: number,
  wtBx: number,
  wtBz: number,
  u0: number,
  u1: number,
  colors: BankColors,
): void {
  const wtMidX = (wtAx + wtBx) * 0.5;
  const wtMidZ = (wtAz + wtBz) * 0.5;
  const slopeHint: Vec3 = [wtMidX, 0.65, wtMidZ];
  const waterHint: Vec3 = [wtMidX, 0.25, wtMidZ];
  const upHint: Vec3 = [0, 1, 0];
  const vOf = (y: number): number => y - BANK_BOTTOM_Y;
  const wallStart = acc.vertexCount;

  /** Quad strip between two horizontal profile rows (each with its own slope offset). */
  const addProfileStrip = (
    yLower: number,
    yUpper: number,
    offLower: number,
    offUpper: number,
    hint: Vec3,
  ): void => {
    const A0: Vec3 = [aTop[0] + wtAx * offLower, yLower, aTop[1] + wtAz * offLower];
    const B0: Vec3 = [bTop[0] + wtBx * offLower, yLower, bTop[1] + wtBz * offLower];
    const B1: Vec3 = [bTop[0] + wtBx * offUpper, yUpper, bTop[1] + wtBz * offUpper];
    const A1: Vec3 = [aTop[0] + wtAx * offUpper, yUpper, aTop[1] + wtAz * offUpper];
    const cLower = bankColorAt(yLower, colors);
    const cUpper = bankColorAt(yUpper, colors);
    acc.addQuad(
      A0,
      B0,
      B1,
      A1,
      [cLower, cLower, cUpper, cUpper],
      [
        [u0, vOf(yLower)],
        [u1, vOf(yLower)],
        [u1, vOf(yUpper)],
        [u0, vOf(yUpper)],
      ],
      hint,
    );
  };

  /* --- Lower wall: riverbed → waterline ledge seat --- */
  const ledgeSeatY = BANK_LEDGE_Y - BANK_LEDGE_DROP_M;
  const ledgeSeatOffset = bankOffsetAt(ledgeSeatY);
  const ledgeInnerOffset = bankOffsetAt(BANK_LEDGE_Y);
  const ledgeOuterOffset = ledgeInnerOffset + BANK_LEDGE_PROJECT_M;
  const lowerRows: Array<[number, number]> = [
    [BANK_BOTTOM_Y, bankOffsetAt(BANK_BOTTOM_Y)],
    [-2.05, bankOffsetAt(-2.05)],
    [BANK_WET_MIN_Y, bankOffsetAt(BANK_WET_MIN_Y)],
    [ledgeSeatY, ledgeSeatOffset],
  ];
  for (let i = 0; i < lowerRows.length - 1; i++) {
    const [yl, ol] = lowerRows[i]!;
    const [yu, ou] = lowerRows[i + 1]!;
    addProfileStrip(yl, yu, ol, ou, slopeHint);
  }

  /* --- Projecting stone ledge just above the waterline (y ≈ -1.72 m) --- */
  // underside soffit closing the projection against the lower wall
  addProfileStrip(ledgeSeatY, ledgeSeatY, ledgeSeatOffset, ledgeOuterOffset, [wtMidX, -0.6, wtMidZ]);
  // short vertical front face
  addProfileStrip(ledgeSeatY, BANK_LEDGE_Y, ledgeOuterOffset, ledgeOuterOffset, waterHint);
  // horizontal ledge shelf
  addProfileStrip(BANK_LEDGE_Y, BANK_LEDGE_Y, ledgeInnerOffset, ledgeOuterOffset, upHint);

  /* --- Upper wall: ledge → bank top --- */
  const upperRows: Array<[number, number]> = [
    [BANK_LEDGE_Y, ledgeInnerOffset],
    [BANK_WET_MAX_Y, bankOffsetAt(BANK_WET_MAX_Y)],
    [BANK_MID_Y, bankOffsetAt(BANK_MID_Y)],
    [-0.4, bankOffsetAt(-0.4)],
    [BANK_TOP_Y, bankOffsetAt(BANK_TOP_Y)],
  ];
  for (let i = 0; i < upperRows.length - 1; i++) {
    const [yl, ol] = upperRows[i]!;
    const [yu, ou] = upperRows[i + 1]!;
    addProfileStrip(yl, yu, ol, ou, slopeHint);
  }
  // Tag every wall-face vertex so the granite shader can render coursed ashlar
  // blocks on the wall while treating the cornice below as cut granite slabs.
  for (let i = wallStart; i < acc.vertexCount; i++) parts[i] = REVETMENT_PART_WALL;

  /* --- Wave 11: sculpted projecting granite coping cornice --- */
  // Profile (waterward = +offset, all relative to the bank-top edge):
  //   P5 (-0.44, TOP) ─── cap top slab (0.62 m wide) ─── P0 (+0.18, TOP)
  //   P0 → P1 (+0.18, TOP−0.085)    vertical cap fascia
  //   P1 → P2 (+0.12, TOP−0.145)    45° chamfered under-bevel
  //   P2 → P3 (+0.12, TOP−0.18)     lower fascia
  //   P3 → P4 (wall face at TOP−0.18) closed underside soffit
  const corniceStart = acc.vertexCount;
  const topY = BANK_TOP_Y;
  const capOut = CORNICE_CAP_OUT_M;
  const capBottomY = topY - CORNICE_CAP_HEIGHT_M;
  const bottomY = topY - CORNICE_DROP_M;
  const bevelFootY = bottomY + 0.035;
  const wallAtBottom = bankOffsetAt(bottomY);
  const slabIn = -CORNICE_SLAB_IN_M;
  const wTopOut = CORNICE_SLAB_IN_M + capOut;
  const wCapBot = wTopOut + CORNICE_CAP_HEIGHT_M;
  const wBevel = wCapBot + Math.hypot(capOut - CORNICE_BEVEL_IN_M, capBottomY - bevelFootY);
  const wLowBot = wBevel + (bevelFootY - bottomY);
  const wSoffit = wLowBot + (CORNICE_BEVEL_IN_M - wallAtBottom);
  const addCorniceStrip = (
    offA: number,
    yA: number,
    wA: number,
    offB: number,
    yB: number,
    wB: number,
    color: RGB,
    hint: Vec3,
  ): void => {
    acc.addQuad(
      [aTop[0] + wtAx * offA, yA, aTop[1] + wtAz * offA],
      [bTop[0] + wtBx * offA, yA, bTop[1] + wtBz * offA],
      [bTop[0] + wtBx * offB, yB, bTop[1] + wtBz * offB],
      [aTop[0] + wtAx * offB, yB, aTop[1] + wtAz * offB],
      color,
      [
        [u0, wA],
        [u1, wA],
        [u1, wB],
        [u0, wB],
      ],
      hint,
    );
  };
  // Fallback vertex colours (used only when no pbrLib is bound; the granite
  // shader overrides the albedo for parts 1..3 when the stone texture is bound).
  const cCapTop: RGB = [0.8, 0.77, 0.7];
  const cCapFace: RGB = [0.74, 0.71, 0.645];
  const cBevel: RGB = [0.64, 0.61, 0.555];
  const cLowFace: RGB = [0.7, 0.67, 0.61];
  const cSoffit: RGB = [0.46, 0.44, 0.4];
  const underHint: Vec3 = [wtMidX * 0.6, -0.55, wtMidZ * 0.6];
  const soffitHint: Vec3 = [-wtMidX, -0.65, -wtMidZ];
  // cap top slab: outer lip edge (w = wTopOut) → landward inner edge (w = 0)
  addCorniceStrip(capOut, topY, wTopOut, slabIn, topY, 0, cCapTop, upHint);
  // vertical cap fascia
  addCorniceStrip(capOut, topY, wTopOut, capOut, capBottomY, wCapBot, cCapFace, waterHint);
  // chamfered under-bevel
  addCorniceStrip(capOut, capBottomY, wCapBot, CORNICE_BEVEL_IN_M, bevelFootY, wBevel, cBevel, underHint);
  // lower fascia
  addCorniceStrip(CORNICE_BEVEL_IN_M, bevelFootY, wBevel, CORNICE_BEVEL_IN_M, bottomY, wLowBot, cLowFace, waterHint);
  // closed underside soffit back to the wall face
  addCorniceStrip(CORNICE_BEVEL_IN_M, bottomY, wLowBot, wallAtBottom, bottomY, wSoffit, cSoffit, soffitHint);
  for (let i = corniceStart; i < acc.vertexCount; i++) parts[i] = REVETMENT_PART_CORNICE;
}

function unitHorizontal(x: number, z: number): [number, number] {
  const len = Math.hypot(x, z);
  if (len < 1e-6) return [1, 0];
  return [x / len, z / len];
}

/* -------------------------------------------------------------------------- */
/* Willow-green bank reflection ribbons                                        */
/* -------------------------------------------------------------------------- */

interface BankReflectionBuffers {
  positions: number[];
  colors: number[];
  indices: number[];
}

/**
 * Append one translucent RGBA quad hugging a revetment waterline: a dark
 * willow-green reflection band 3.2 m wide, strongest right at the bank
 * (alpha 0.54–0.66, varied per edge so both banks read dense and organic)
 * and fading to zero into the river. The outer edge starts just inside the
 * sloped revetment/water intersection so it never floats over stone.
 */
function appendBankReflectionQuad(
  buf: BankReflectionBuffers,
  a: PlanarPoint,
  b: PlanarPoint,
  nx: number,
  nz: number,
  yWater: number,
  edgeIndex: number,
): void {
  const laneStart = Math.max(0.12, bankOffsetAt(yWater) - 0.03);
  const laneEnd = laneStart + 3.2;
  const yRib = yWater + 0.012;
  const shade = (((edgeIndex * 37) % 7) - 3) * 0.016;
  const cr = Math.max(0.008, 0.018 + shade * 0.3);
  const cg = Math.max(0.03, 0.066 + shade);
  const cb = Math.max(0.016, 0.038 + shade * 0.4);
  const alpha = 0.54 + (((edgeIndex * 53) % 5) * 0.03);
  const base = buf.positions.length / 3;
  buf.positions.push(
    a[0] + nx * laneStart, yRib, a[1] + nz * laneStart,
    b[0] + nx * laneStart, yRib, b[1] + nz * laneStart,
    b[0] + nx * laneEnd, yRib, b[1] + nz * laneEnd,
    a[0] + nx * laneEnd, yRib, a[1] + nz * laneEnd,
  );
  buf.colors.push(
    cr, cg, cb, alpha,
    cr, cg, cb, alpha,
    cr * 0.65, cg * 0.65, cb * 0.65, 0.0,
    cr * 0.65, cg * 0.65, cb * 0.65, 0.0,
  );
  buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

/* -------------------------------------------------------------------------- */
/* Riverside granite parapet (merged into the revetment mesh = 0 draw calls)  */
/* -------------------------------------------------------------------------- */

function distancePointToSegment2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz;
  if (l2 < 1e-8) return Math.hypot(px - ax, pz - az);
  const t = clamp(((px - ax) * dx + (pz - az) * dz) / l2, 0, 1);
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

/** True where the bank-top parapet must leave a clean opening (bridges / boat dock). */
function isParapetOpening(x: number, z: number): boolean {
  // 湖陵二路西支河主桥 spans bridge-local x ±12.5 (+ 牌坊 pylons at ±15.4).
  if (inBridgeLocalBox(x, z, -17.2, 17.2, -60, 60)) return true;
  // 西支河游船码头: floating dock + moored boats along the NW shore (widened
  // to the bank line so the dock opening meets the bridge opening cleanly).
  if (inBridgeLocalBox(x, z, -42, -12, -22, 12)) return true;
  for (const seg of PARAPET_OPENING_SEGMENTS) {
    if (distancePointToSegment2D(x, z, seg.ax, seg.az, seg.bx, seg.bz) <= seg.halfWidth) {
      return true;
    }
  }
  return false;
}

/** One uninterrupted run (between openings) of plinth + rails + granite posts. */
function appendParapetRun(
  acc: GeoAccumulator,
  frame: EdgeFrame,
  s0: number,
  s1: number,
): void {
  const runLen = s1 - s0;
  if (runLen < 0.5) return;

  // Continuous granite kerb / plinth seated on the coping slab.
  addFrameBox(
    acc,
    frame,
    s0,
    s1,
    PARAPET_PLINTH_OUT0,
    PARAPET_PLINTH_OUT1,
    BANK_TOP_Y,
    BANK_TOP_Y + PARAPET_PLINTH_H,
    PARAPET_PLINTH_COLOR,
    { skipBottom: true },
  );

  // Lower + top continuous rails threaded through the posts.
  addFrameBox(
    acc,
    frame,
    s0,
    s1,
    PARAPET_RAIL_OUT0,
    PARAPET_RAIL_OUT1,
    BANK_TOP_Y + PARAPET_LOWER_RAIL_Y0,
    BANK_TOP_Y + PARAPET_LOWER_RAIL_Y1,
    PARAPET_RAIL_COLOR,
    { skipBottom: true },
  );
  addFrameBox(
    acc,
    frame,
    s0,
    s1,
    PARAPET_RAIL_OUT0,
    PARAPET_RAIL_OUT1,
    BANK_TOP_Y + PARAPET_TOP_RAIL_Y0,
    BANK_TOP_Y + PARAPET_TOP_RAIL_Y1,
    PARAPET_RAIL_COLOR,
    { skipBottom: true },
  );

  // Granite posts with wider cap stones, evenly spaced along the run.
  const inset = Math.min(0.32, runLen * 0.25);
  const first = s0 + inset;
  const last = s1 - inset;
  const span = last - first;
  const count = span < 0.4 ? 1 : Math.max(2, Math.round(span / PARAPET_POST_SPACING_M) + 1);
  const step = count > 1 ? span / (count - 1) : 0;
  const half = PARAPET_POST_SIZE * 0.5;
  const capHalf = half + 0.05;
  for (let i = 0; i < count; i++) {
    const s = count > 1 ? first + i * step : s0 + runLen * 0.5;
    addFrameBox(
      acc,
      frame,
      s - half,
      s + half,
      PARAPET_POST_OUT - half,
      PARAPET_POST_OUT + half,
      BANK_TOP_Y,
      BANK_TOP_Y + PARAPET_POST_H,
      PARAPET_POST_COLOR,
      { skipBottom: true },
    );
    addFrameBox(
      acc,
      frame,
      s - capHalf,
      s + capHalf,
      PARAPET_POST_OUT - capHalf,
      PARAPET_POST_OUT + capHalf,
      BANK_TOP_Y + PARAPET_POST_H,
      BANK_TOP_Y + PARAPET_POST_H + PARAPET_POST_CAP_H,
      PARAPET_POST_CAP_COLOR,
      { skipBottom: true },
    );
  }
}

/**
 * Walk one bank-top edge `a → b` (normal `(nx, nz)` pointing into the water)
 * and emit parapet runs wherever no bridge / dock opening applies.
 */
function appendParapetForEdge(
  acc: GeoAccumulator,
  a: PlanarPoint,
  b: PlanarPoint,
  nx: number,
  nz: number,
): void {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 0.5) return;
  const frame: EdgeFrame = {
    ox: a[0],
    oz: a[1],
    dx: dx / len,
    dz: dz / len,
    nx,
    nz,
    length: len,
  };
  // 0.4 m sampling resolves the opening boundaries cleanly enough at 1:1.
  const sampleCount = Math.max(1, Math.ceil(len / 0.4));
  const ds = len / sampleCount;
  let runStart: number | null = null;
  let runEnd = 0;
  const flush = (): void => {
    if (runStart !== null) {
      appendParapetRun(acc, frame, runStart, runEnd);
      runStart = null;
    }
  };
  for (let i = 0; i <= sampleCount; i++) {
    const s = i * ds;
    const x = a[0] + frame.dx * s;
    const z = a[1] + frame.dz * s;
    if (isParapetOpening(x, z)) {
      flush();
      continue;
    }
    if (runStart === null) runStart = s;
    runEnd = s;
  }
  flush();
}

/* -------------------------------------------------------------------------- */
/* Flow direction detection                                                    */
/* -------------------------------------------------------------------------- */

function computeFlowDirection(records: readonly WaterRecord[]): [number, number] {
  let longest = 0;
  let dir: [number, number] = [0, 1];
  for (const rec of records) {
    const pts = sanitizePolyline(rec.centerline ?? null);
    if (pts.length < 2) continue;
    let length = 0;
    for (let i = 1; i < pts.length; i++) {
      length += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
    }
    if (length > longest) {
      longest = length;
      const a = pts[0]!;
      const b = pts[pts.length - 1]!;
      let dx = b[0] - a[0];
      let dz = b[1] - a[1];
      if (Math.hypot(dx, dz) < 1) {
        const p = pts[pts.length - 2]!;
        dx = b[0] - p[0];
        dz = b[1] - p[1];
      }
      dir = unitHorizontal(dx, dz);
    }
  }
  if (longest > 0) return dir;

  // Fallback: longest edge of the largest polygon water body
  let bestArea = 0;
  for (const rec of records) {
    const ring = sanitizeRing(rec.polygon ?? null);
    if (ring.length < 3) continue;
    const area = Math.abs(polygonSignedArea(ring));
    if (area <= bestArea) continue;
    bestArea = area;
    let bestLen = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % ring.length]!;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len > bestLen) {
        bestLen = len;
        dir = unitHorizontal(b[0] - a[0], b[1] - a[1]);
      }
    }
  }
  return dir;
}

/* -------------------------------------------------------------------------- */
/* Waterside vegetation (reeds + lotus)                                        */
/* -------------------------------------------------------------------------- */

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

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

interface CanvasSurface {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  ctx: Ctx2D;
}

function createCanvasSurface(width: number, height: number): CanvasSurface | null {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) return { canvas, ctx };
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (ctx) return { canvas, ctx };
  }
  return null;
}

function createVegetationTexture(surface: CanvasSurface, name: string): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(surface.canvas as HTMLCanvasElement);
  texture.name = name;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.flipY = false; // V grows downwards, matching canvas pixel rows
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.premultiplyAlpha = false;
  texture.needsUpdate = true;
  return texture;
}

/** Release owned textures whenever the material is disposed (`disposeGroup`-safe). */
function attachTextureDisposal(material: THREE.Material, textures: readonly THREE.Texture[]): void {
  material.addEventListener('dispose', () => {
    for (const texture of textures) texture.dispose();
  });
}

/** 512×512 reed / sedge / cattail clump texture: arching green-olive blades + warm-brown spikes. */
function createReedTexture(): THREE.CanvasTexture | null {
  const size = VEGETATION_TEXTURE_SIZE;
  const surface = createCanvasSurface(size, size);
  if (!surface) return null;
  const { ctx } = surface;
  const rng = mulberry32(0x7e3d0a11);
  ctx.clearRect(0, 0, size, size);

  interface BladeSpec {
    x0: number;
    y0: number;
    cx: number;
    cy: number;
    x1: number;
    y1: number;
    width: number;
    dark: string;
    light: string;
  }

  const drawBlade = (b: BladeSpec): void => {
    const steps = 10;
    const left: Array<[number, number]> = [];
    const right: Array<[number, number]> = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const u = 1 - t;
      const x = u * u * b.x0 + 2 * u * t * b.cx + t * t * b.x1;
      const y = u * u * b.y0 + 2 * u * t * b.cy + t * t * b.y1;
      const dx = 2 * u * (b.cx - b.x0) + 2 * t * (b.x1 - b.cx);
      const dy = 2 * u * (b.cy - b.y0) + 2 * t * (b.y1 - b.cy);
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      // Broad along the stem, tapering to a sharp arching tip.
      const taper = t < 0.72 ? 1 - t * 0.28 : ((1 - t) / 0.28) * 0.8;
      const half = Math.max(0.35, b.width * 0.5 * taper);
      left.push([x + nx * half, y + ny * half]);
      right.push([x - nx * half, y - ny * half]);
    }
    const gradient = ctx.createLinearGradient(b.x0, b.y0, b.x1, b.y1);
    gradient.addColorStop(0, b.dark);
    gradient.addColorStop(1, b.light);
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(left[0]![0], left[0]![1]);
    for (let i = 1; i <= steps; i++) ctx.lineTo(left[i]![0], left[i]![1]);
    for (let i = steps; i >= 0; i--) ctx.lineTo(right[i]![0], right[i]![1]);
    ctx.closePath();
    ctx.fill();
  };

  const rootX = (spread: number): number => size * 0.5 + (rng() - 0.5) * spread;

  // Back layer: deep-shadowed tall reeds for depth.
  for (let i = 0; i < 32; i++) {
    const x0 = rootX(240);
    const h = 300 + rng() * 180;
    const arch = (rng() - 0.5) * 260 + (x0 - size * 0.5) * 0.9;
    drawBlade({
      x0,
      y0: size + 6,
      cx: x0 + arch * 0.25,
      cy: size + 6 - h * 0.62,
      x1: x0 + arch,
      y1: size + 6 - h,
      width: 6 + rng() * 5,
      dark: '#254a1c',
      light: i % 3 === 0 ? REED_PALETTE.deep : '#40682b',
    });
  }

  // Main arching reed blades (deep → fresh summer green).
  for (let i = 0; i < 50; i++) {
    const x0 = rootX(230);
    const h = 250 + rng() * 210;
    const lean = (rng() - 0.5) * 200 + (x0 - size * 0.5) * 1.0;
    const arch = lean + (rng() < 0.5 ? -1 : 1) * (35 + rng() * 95);
    drawBlade({
      x0,
      y0: size + 6,
      cx: x0 + arch * 0.3,
      cy: size + 6 - h * 0.6,
      x1: x0 + arch,
      y1: size + 6 - h,
      width: 7 + rng() * 6,
      dark: i % 4 === 0 ? '#2b5221' : REED_PALETTE.deep,
      light: i % 3 === 0 ? REED_PALETTE.light : REED_PALETTE.mid,
    });
  }

  // Slender sedge leaves (mid / sunlit summer green).
  for (let i = 0; i < 60; i++) {
    const x0 = rootX(250);
    const h = 160 + rng() * 260;
    const lean = (rng() - 0.5) * 210 + (x0 - size * 0.5) * 0.9;
    drawBlade({
      x0,
      y0: size + 6,
      cx: x0 + lean * 0.2,
      cy: size + 6 - h * 0.68,
      x1: x0 + lean * 0.85,
      y1: size + 6 - h,
      width: 2.8 + rng() * 3.0,
      dark: i % 2 === 0 ? REED_PALETTE.mid : '#446d2c',
      light: i % 3 === 0 ? REED_PALETTE.light : '#6a8c3f',
    });
  }

  // Occasional warm-brown cattail spikes (#6b4c30).
  for (let i = 0; i < 16; i++) {
    const x0 = rootX(190);
    const topY = 70 + rng() * 130;
    const lean = (rng() - 0.5) * 36;
    const sx = x0 + lean;
    // Slender stalk.
    ctx.strokeStyle = '#4a6330';
    ctx.lineWidth = 3.6 + rng() * 1.4;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x0, size + 6);
    ctx.quadraticCurveTo(x0 + lean * 0.3, (size + 6 + topY) * 0.5, sx, topY);
    ctx.stroke();

    // Sausage-shaped spike at the top of the stalk.
    const spikeLen = 68 + rng() * 30;
    const spikeRadius = 7.5 + rng() * 2.5;
    const spikeTop = topY - spikeLen * 0.25;
    const spikeBottom = spikeTop + spikeLen;
    const spikeGrad = ctx.createLinearGradient(sx - spikeRadius, 0, sx + spikeRadius, 0);
    spikeGrad.addColorStop(0, '#4c3421');
    spikeGrad.addColorStop(0.42, REED_PALETTE.cattail);
    spikeGrad.addColorStop(0.68, '#87603f');
    spikeGrad.addColorStop(1, '#553a24');
    ctx.fillStyle = spikeGrad;
    ctx.beginPath();
    ctx.arc(sx, spikeTop + spikeRadius, spikeRadius, Math.PI, 0);
    ctx.lineTo(sx + spikeRadius, spikeBottom - spikeRadius);
    ctx.arc(sx, spikeBottom - spikeRadius, spikeRadius, 0, Math.PI);
    ctx.closePath();
    ctx.fill();

    // Thin dry tip above the spike.
    ctx.strokeStyle = REED_PALETTE.cattail;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(sx, spikeTop);
    ctx.lineTo(sx + lean * 0.06, spikeTop - 18 - rng() * 10);
    ctx.stroke();
  }

  return createVegetationTexture(surface, 'xizhi-reed-clump');
}

/** 512×512 floating lotus / lily-pad patch: notched veined leaves + pale-pink buds. */
function createLotusTexture(): THREE.CanvasTexture | null {
  const size = VEGETATION_TEXTURE_SIZE;
  const surface = createCanvasSurface(size, size);
  if (!surface) return null;
  const { ctx } = surface;
  const rng = mulberry32(0x10a7e5c3);
  ctx.clearRect(0, 0, size, size);

  const rgbString = (c: RGB, f: number): string =>
    `rgb(${Math.round(clamp(c[0] * f, 0, 255))}, ${Math.round(clamp(c[1] * f, 0, 255))}, ${Math.round(clamp(c[2] * f, 0, 255))})`;

  const drawLeaf = (cx: number, cy: number, radius: number): void => {
    const shade = rng();
    const base: RGB = shade < 0.34 ? [42, 96, 48] : shade < 0.68 ? [58, 122, 56] : [80, 146, 66];
    const notchAngle = rng() * Math.PI * 2;
    const notchHalf = 0.11 + rng() * 0.1;

    const gradient = ctx.createRadialGradient(cx, cy, radius * 0.06, cx, cy, radius);
    gradient.addColorStop(0, rgbString(base, 1.18));
    gradient.addColorStop(0.72, rgbString(base, 1.0));
    gradient.addColorStop(1, rgbString(base, 0.78));
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, radius, notchAngle + notchHalf, notchAngle + Math.PI * 2 - notchHalf);
    ctx.closePath();
    ctx.fill();

    // Dark rim for a crisp silhouette.
    ctx.strokeStyle = 'rgba(18, 40, 22, 0.55)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Radial veins.
    const veinCount = 11 + Math.floor(rng() * 4);
    const sweep = Math.PI * 2 - notchHalf * 2;
    ctx.strokeStyle = 'rgba(156, 194, 124, 0.42)';
    ctx.lineWidth = 1.6;
    for (let i = 0; i < veinCount; i++) {
      const angle = notchAngle + notchHalf + ((i + 0.5) / veinCount) * sweep;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      ctx.beginPath();
      ctx.moveTo(cx + cos * radius * 0.1, cy + sin * radius * 0.1);
      ctx.lineTo(cx + cos * radius * 0.88, cy + sin * radius * 0.88);
      ctx.stroke();
    }

    // Pale centre knot.
    ctx.fillStyle = 'rgba(140, 176, 108, 0.55)';
    ctx.beginPath();
    ctx.arc(cx, cy, radius * 0.065, 0, Math.PI * 2);
    ctx.fill();
  };

  const drawBud = (bx: number, by: number, rotation: number, scale: number): void => {
    ctx.save();
    ctx.translate(bx, by);
    ctx.rotate(rotation);
    ctx.scale(scale, scale);
    const petal = (
      dx: number,
      tilt: number,
      halfW: number,
      height: number,
      fill: string,
      stroke: string,
    ): void => {
      ctx.save();
      ctx.translate(dx, 0);
      ctx.rotate(tilt);
      ctx.beginPath();
      ctx.moveTo(0, 20);
      ctx.bezierCurveTo(-halfW, 10, -halfW, -height * 0.55, 0, -height);
      ctx.bezierCurveTo(halfW, -height * 0.55, halfW, 10, 0, 20);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.restore();
    };
    petal(-7, -0.42, 10.5, 35, '#e9a9bd', '#c97e97');
    petal(7, 0.42, 10.5, 35, '#efb8ca', '#c97e97');
    petal(0, 0, 12.5, 41, '#f8dfe7', '#dfa3b6');
    // Soft pink blush at the bud tip.
    const blush = ctx.createLinearGradient(0, 18, 0, -41);
    blush.addColorStop(0, 'rgba(255, 255, 255, 0)');
    blush.addColorStop(1, 'rgba(230, 150, 178, 0.55)');
    ctx.fillStyle = blush;
    ctx.beginPath();
    ctx.ellipse(0, -22, 6, 15, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  // Overlapping round leaves, back (larger) to front.
  const leafCount = 12;
  for (let i = 0; i < leafCount; i++) {
    const angle = rng() * Math.PI * 2;
    const distance = i === 0 ? 0 : 30 + rng() * 118;
    const cx = size * 0.5 + Math.cos(angle) * distance;
    const cy = size * 0.5 + Math.sin(angle) * distance * 0.94;
    const radius = i < 3 ? 74 + rng() * 20 : 44 + rng() * 38;
    drawLeaf(cx, cy, radius);
  }

  // One or two small pale-pink lotus buds per cluster.
  const budCount = 2;
  for (let i = 0; i < budCount; i++) {
    const angle = rng() * Math.PI * 2;
    const distance = 55 + rng() * 95;
    const bx = size * 0.5 + Math.cos(angle) * distance;
    const by = size * 0.5 + Math.sin(angle) * distance;
    drawBud(bx, by, rng() * Math.PI * 2, 1.05 + rng() * 0.34);
  }

  return createVegetationTexture(surface, 'xizhi-lotus-patch');
}

interface BankMarginSegment {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  /** Unit horizontal normal pointing into the water. */
  nx: number;
  nz: number;
  len: number;
  yWater: number;
  /** Sampling weight: boosts the bridge / promenade core where the player looks. */
  weight: number;
  /** Polygon membership (null for line water). */
  outer: PlanarPoint[] | null;
  holes: PlanarPoint[][] | null;
  /** Line-water membership (null for polygon water). */
  lineCenter: PlanarPoint[] | null;
  lineHalfWidth: number;
}

function coreMarginWeight(x: number, z: number): number {
  const dx = x - BRIDGE_FRAME_X;
  const dz = z - BRIDGE_FRAME_Z;
  const d2 = dx * dx + dz * dz;
  // Concentrate the showpiece banks around the bridge / promenade core while
  // still seeding the outer river reaches and ponds with lighter cover.
  if (d2 < 260 * 260) return 5.0;
  if (d2 < 600 * 600) return 2.2;
  return 0.7;
}

function collectBankMarginSegments(records: readonly WaterRecord[]): BankMarginSegment[] {
  const segments: BankMarginSegment[] = [];
  for (const raw of records) {
    const rec = raw as WaterRecordExt;
    const yWater = Number.isFinite(rec.water_level_m) ? (rec.water_level_m as number) : DEFAULT_WATER_LEVEL_M;
    const isLine = rec.surface === 'line' || !rec.polygon || rec.polygon.length < 3;
    if (!isLine) {
      const outer = sanitizeRing(rec.polygon ?? null);
      if (outer.length < 3) continue;
      const holes = (rec.holes ?? []).map((h) => sanitizeRing(h)).filter((h) => h.length >= 3);
      for (const ring of [outer, ...holes]) {
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i]!;
          const b = ring[(i + 1) % ring.length]!;
          const dx = b[0] - a[0];
          const dz = b[1] - a[1];
          const len = Math.hypot(dx, dz);
          if (len < 0.05) continue;
          const mx = (a[0] + b[0]) * 0.5;
          const mz = (a[1] + b[1]) * 0.5;
          let nx = dz / len;
          let nz = -dx / len;
          if (!pointInPolygonWithHoles(mx + nx * 0.9, mz + nz * 0.9, outer, holes)) {
            nx = -nx;
            nz = -nz;
          }
          segments.push({
            ax: a[0],
            az: a[1],
            bx: b[0],
            bz: b[1],
            nx,
            nz,
            len,
            yWater,
            weight: coreMarginWeight(mx, mz),
            outer,
            holes,
            lineCenter: null,
            lineHalfWidth: 0,
          });
        }
      }
    } else {
      const line = sanitizePolyline(rec.centerline ?? null);
      if (line.length < 2) continue;
      const widthRaw = Number(rec.width_m);
      const width = clamp(Number.isFinite(widthRaw) && widthRaw > 0 ? widthRaw : DEFAULT_LINE_WATER_WIDTH_M, 3, 400);
      const halfW = width * 0.5;
      const frames = computeRibbonFrames(line);
      if (frames.length < 2) continue;
      for (let i = 0; i < frames.length - 1; i++) {
        const f0 = frames[i]!;
        const f1 = frames[i + 1]!;
        const segLen = f1.s - f0.s;
        if (segLen < 1e-3) continue;
        const [r0x, r0z] = unitHorizontal(f0.rx, f0.rz);
        const [r1x, r1z] = unitHorizontal(f1.rx, f1.rz);
        const [inx, inz] = unitHorizontal((r0x + r1x) * 0.5, (r0z + r1z) * 0.5);
        const lA: PlanarPoint = [f0.x - f0.rx * halfW, f0.z - f0.rz * halfW];
        const lB: PlanarPoint = [f1.x - f1.rx * halfW, f1.z - f1.rz * halfW];
        const rA: PlanarPoint = [f0.x + f0.rx * halfW, f0.z + f0.rz * halfW];
        const rB: PlanarPoint = [f1.x + f1.rx * halfW, f1.z + f1.rz * halfW];
        // Left bank (toward water = +right normal).
        segments.push({
          ax: lA[0],
          az: lA[1],
          bx: lB[0],
          bz: lB[1],
          nx: inx,
          nz: inz,
          len: segLen,
          yWater,
          weight: coreMarginWeight((lA[0] + lB[0]) * 0.5, (lA[1] + lB[1]) * 0.5),
          outer: null,
          holes: null,
          lineCenter: line,
          lineHalfWidth: halfW,
        });
        // Right bank (toward water = -right normal).
        segments.push({
          ax: rA[0],
          az: rA[1],
          bx: rB[0],
          bz: rB[1],
          nx: -inx,
          nz: -inz,
          len: segLen,
          yWater,
          weight: coreMarginWeight((rA[0] + rB[0]) * 0.5, (rA[1] + rB[1]) * 0.5),
          outer: null,
          holes: null,
          lineCenter: line,
          lineHalfWidth: halfW,
        });
      }
    }
  }
  return segments;
}

function sampleMarginSegment(
  segments: readonly BankMarginSegment[],
  rng: () => number,
): BankMarginSegment | null {
  let total = 0;
  for (const seg of segments) total += seg.len * seg.weight;
  if (total <= 0) return null;
  let roll = rng() * total;
  for (const seg of segments) {
    roll -= seg.len * seg.weight;
    if (roll <= 0) return seg;
  }
  return segments[segments.length - 1] ?? null;
}

function isPointInSegmentWater(seg: BankMarginSegment, x: number, z: number): boolean {
  if (seg.outer) return pointInPolygonWithHoles(x, z, seg.outer, seg.holes ?? []);
  if (seg.lineCenter) return distanceToPolyline(x, z, seg.lineCenter) <= seg.lineHalfWidth - 0.05;
  return false;
}

function inBridgeLocalBox(
  x: number,
  z: number,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): boolean {
  const lx = x - BRIDGE_FRAME_X;
  const lz = z - BRIDGE_FRAME_Z;
  return lx >= minX && lx <= maxX && lz >= minZ && lz <= maxZ;
}

function isReedKeepOut(x: number, z: number): boolean {
  const pad = 1.8;
  if (
    inBridgeLocalBox(
      x,
      z,
      -REED_BRIDGE_HALF_X - pad,
      REED_BRIDGE_HALF_X + pad,
      -REED_BRIDGE_HALF_Z - pad,
      REED_BRIDGE_HALF_Z + pad,
    )
  ) {
    return true;
  }
  return inBridgeLocalBox(
    x,
    z,
    REED_DOCK_MIN_X - pad,
    REED_DOCK_MAX_X + pad,
    REED_DOCK_MIN_Z - pad,
    REED_DOCK_MAX_Z + pad,
  );
}

function isLotusKeepOut(x: number, z: number): boolean {
  const pad = 6.5;
  if (
    inBridgeLocalBox(
      x,
      z,
      -REED_BRIDGE_HALF_X - pad,
      REED_BRIDGE_HALF_X + pad,
      -REED_BRIDGE_HALF_Z - pad,
      REED_BRIDGE_HALF_Z + pad,
    )
  ) {
    return true;
  }
  return inBridgeLocalBox(
    x,
    z,
    REED_DOCK_MIN_X - pad,
    REED_DOCK_MAX_X + pad,
    REED_DOCK_MIN_Z - pad,
    REED_DOCK_MAX_Z + pad,
  );
}

interface ReedGeometryBuffers {
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[];
  sway: number[];
  indices: number[];
}

function appendReedCard(
  buf: ReedGeometryBuffers,
  cx: number,
  cz: number,
  baseY: number,
  angle: number,
  width: number,
  height: number,
  tint: RGB,
  flipU: boolean,
): void {
  const dirX = Math.cos(angle);
  const dirZ = Math.sin(angle);
  // Blend the card normal toward +Y so both card faces catch sky / sun light.
  const nLen = Math.hypot(dirZ * 0.62, 0.78, dirX * 0.62) || 1;
  const nx = (-dirZ * 0.62) / nLen;
  const ny = 0.78 / nLen;
  const nz = (dirX * 0.62) / nLen;
  const halfW = width * 0.5;
  // 3 rows: base (rooted, no sway) → mid bend → arching top (full sway).
  const rows: ReadonlyArray<{ t: number; sway: number; shade: number; v: number }> = [
    { t: 0, sway: 0, shade: 0.72, v: 1 },
    { t: 0.42, sway: 0.4, shade: 0.9, v: 0.58 },
    { t: 1, sway: 1, shade: 1, v: 0 },
  ];
  const base = buf.positions.length / 3;
  for (const row of rows) {
    const y = baseY + row.t * height;
    const sx = cx - dirX * halfW;
    const sz = cz - dirZ * halfW;
    const ex = cx + dirX * halfW;
    const ez = cz + dirZ * halfW;
    const r = tint[0] * row.shade;
    const g = tint[1] * row.shade;
    const b = tint[2] * row.shade;
    buf.positions.push(sx, y, sz, ex, y, ez);
    buf.normals.push(nx, ny, nz, nx, ny, nz);
    buf.uvs.push(flipU ? 1 : 0, row.v, flipU ? 0 : 1, row.v);
    buf.colors.push(r, g, b, r, g, b);
    buf.sway.push(row.sway, row.sway);
  }
  for (let r = 0; r < rows.length - 1; r++) {
    const i0 = base + r * 2;
    buf.indices.push(i0, i0 + 1, i0 + 2, i0 + 1, i0 + 3, i0 + 2);
  }
}

/* -------------------------------------------------------------------------- */
/* Wave 10: reed-root mud / stone bank shelf + cobble collar                   */
/* -------------------------------------------------------------------------- */

/**
 * Append a low tapered dark-silt bank shelf under one reed clump plus a small
 * collar of embedded cobbles around its root. The geometry is written straight
 * into the riverbed accumulator (`water-riverbed`, the existing matte dark
 * #3a3932 bank/bed material bucket -> 0 new draw calls, 0 colliders). That
 * bucket is used instead of the wet stone-wall shell because the pbrLibrary
 * stone-wall wet-line turns any up-facing wet surface into a pale sky-reflection
 * slab; the matte riverbed material reads as true dark mud/silt.
 *
 * The shelf starts tucked against the projecting stone ledge, crests just above
 * the waterline under the clump root and tapers down below the waterline both
 * along the bank and toward the channel, so every reed cluster reads as rooted
 * bank growth instead of a floating tuft.
 */
interface ShelfFrame {
  /** Bank-top line point at the clump's along-bank position. */
  ox: number;
  oz: number;
  /** Unit tangent along the bank. */
  tx: number;
  tz: number;
  /** Unit normal pointing into the water. */
  nx: number;
  nz: number;
}

function appendReedShelf(
  acc: GeoAccumulator,
  frame: ShelfFrame,
  u0: number,
  oCenter: number,
  width: number,
  uNegMax: number,
  uPosMax: number,
  yWater: number,
  rng: () => number,
): void {
  const { ox, oz, tx, tz, nx, nz } = frame;
  const yW = yWater;
  const at = (u: number, o: number): [number, number] => [
    ox + tx * (u0 + u) + nx * o,
    oz + tz * (u0 + u) + nz * o,
  ];

  const ledgeOuter = bankOffsetAt(BANK_LEDGE_Y) + BANK_LEDGE_PROJECT_M;
  const oIn = ledgeOuter - 0.015;
  const oCrest = Math.max(oCenter, oIn + 0.26);
  const oOuter = Math.max(oCenter + width * 0.5, oCrest + 0.52);
  const halfLen = width * 0.72 + 0.24;
  const uNeg = Math.min(halfLen, Math.max(0.32, uNegMax));
  const uPos = Math.min(halfLen, Math.max(0.32, uPosMax));
  const offs: readonly [number, number, number] = [oIn, oCrest, oOuter];
  const us: readonly [number, number, number] = [-uNeg, 0, uPos];
  // Column heights: centre column crests just above the waterline (roots emerge
  // from wet silt), both end columns taper below the waterline into the river.
  const crestY = yW + 0.048 + rng() * 0.015;
  const ys: ReadonlyArray<readonly [number, number, number]> = [
    [yW + 0.006, yW - 0.085, yW - 0.14],
    [yW + 0.032, crestY, yW - 0.125],
    [yW + 0.006, yW - 0.085, yW - 0.14],
  ];

  for (let c = 0; c < 2; c++) {
    for (let r = 0; r < 2; r++) {
      const ua = us[c]!;
      const ub = us[c + 1]!;
      const o0 = offs[r]!;
      const o1 = offs[r + 1]!;
      const y00 = ys[c]![r]!;
      const y10 = ys[c + 1]![r]!;
      const y11 = ys[c + 1]![r + 1]!;
      const y01 = ys[c]![r + 1]!;
      const p00 = at(ua, o0);
      const p10 = at(ub, o0);
      const p11 = at(ub, o1);
      const p01 = at(ua, o1);
      acc.addQuad(
        [p00[0], y00, p00[1]],
        [p10[0], y10, p10[1]],
        [p11[0], y11, p11[1]],
        [p01[0], y01, p01[1]],
        undefined,
        undefined,
        [0, 1, 0],
      );
    }
  }

  // Embedded cobble collar around the clump root: 3-4 low faceted wet stones
  // half-sunk into the silt shelf, their caps breaking the waterline by ~6-12 cm.
  const cobbleCount = 3 + (rng() < 0.55 ? 1 : 0);
  const ringY = yW - 0.03;
  for (let k = 0; k < cobbleCount; k++) {
    const ang = (k / cobbleCount) * Math.PI * 2 + (rng() - 0.5) * 0.9;
    const rad = 0.18 + rng() * 0.22;
    const cu = Math.cos(ang) * rad;
    const co = Math.sin(ang) * rad * 0.7;
    const oC = clamp(oCenter + co, oIn + 0.16, Math.max(oIn + 0.2, oCrest + 0.2));
    const [cx, cz] = at(cu, oC);
    const rc = 0.09 + rng() * 0.085;
    const h = 0.085 + rng() * 0.06;
    const sides = 5;
    const rot = rng() * Math.PI;
    const ring: Vec3[] = [];
    for (let i = 0; i < sides; i++) {
      const a2 = rot + (i / sides) * Math.PI * 2;
      const rr = rc * (0.82 + rng() * 0.36);
      ring.push([cx + Math.cos(a2) * rr, ringY, cz + Math.sin(a2) * rr]);
    }
    const apex: Vec3 = [
      cx + (rng() - 0.5) * rc * 0.35,
      ringY + h,
      cz + (rng() - 0.5) * rc * 0.35,
    ];
    for (let i = 0; i < sides; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % sides]!;
      acc.addTriangle(a, b, apex, undefined, [(a[0] + b[0]) * 0.5 - cx, 0.7, (a[2] + b[2]) * 0.5 - cz]);
    }
  }
}

/** Build the single batched reed / sedge / cattail Mesh (1 draw call). */
function buildReedMesh(
  segments: readonly BankMarginSegment[],
  fog: FogUniforms | null,
  timeUniform: { value: number },
  ownedTextures: THREE.Texture[],
  shelfAcc: GeoAccumulator | null = null,
  bendRiparian: { edges: readonly ChannelBendRiparianEdge[]; yWater: number } | null = null,
): THREE.Mesh | null {
  if (segments.length === 0) return null;
  const texture = createReedTexture();
  if (!texture) return null;
  ownedTextures.push(texture);

  const rng = mulberry32(0x5eed1eaf);
  // Independent stream for the bank shelf / cobble collar so the existing clump
  // layout (and every other reed/shot pixel) stays exactly where it was.
  const shelfRng = mulberry32(0x5eed1eaf ^ 0x51e1f00d);
  const buf: ReedGeometryBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    sway: [],
    indices: [],
  };
  let clumpCount = 0;
  let attempts = 0;
  while (clumpCount < REED_CLUMP_TARGET && attempts < 6000) {
    attempts++;
    const seg = sampleMarginSegment(segments, rng);
    if (!seg) break;
    // Natural, non-uniform clumping: 1–4 neighbouring clumps per burst so
    // the reed belt reads as lush organic stands rather than scattered tufts.
    const clusterSize = 1 + (rng() < 0.56 ? 1 : 0) + (rng() < 0.32 ? 1 : 0) + (rng() < 0.14 ? 1 : 0);
    const baseAlong = rng() * seg.len;
    for (let k = 0; k < clusterSize && clumpCount < REED_CLUMP_MAX; k++) {
      const offsetAlong = k === 0 ? 0 : (k % 2 === 1 ? 1 : -1) * (0.7 + rng() * 1.3);
      const t = clamp((baseAlong + offsetAlong) / seg.len, 0.02, 0.98);
      // 0.08–1.05 m into the shallow water measured from the waterline (the
      // sloped revetment meets the water bankOffsetAt(yWater) from the top edge):
      // hug the wall so reed stands read as rooted bank growth rather than
      // detached clumps floating mid-channel in wide afternoon views.
      const inset = bankOffsetAt(seg.yWater) + 0.08 + rng() * 0.97;
      const px = seg.ax + (seg.bx - seg.ax) * t + seg.nx * inset;
      const pz = seg.az + (seg.bz - seg.az) * t + seg.nz * inset;
      if (!isPointInSegmentWater(seg, px, pz)) continue;
      if (isReedKeepOut(px, pz)) continue;

      const baseY = seg.yWater - 0.05;
      const width = 1.05 + rng() * 0.6;
      // Tall summer reeds (1.25–1.95 m) rise toward the coping edge and frame the bank.
      const height = 1.25 + rng() * 0.7;
      const cardCount = rng() < 0.4 ? 2 : 3;
      const baseAngle = rng() * Math.PI;
      const fresh = rng() < 0.4;
      const tint: RGB = fresh
        ? [0.82 + rng() * 0.12, 0.98 + rng() * 0.1, 0.78 + rng() * 0.12]
        : [0.88 + rng() * 0.14, 0.94 + rng() * 0.12, 0.82 + rng() * 0.12];

      // Wave 10 (QA-4 P2-5 wall-sprig check) + Wave 11 upstream bend remap.
      // Bank-margin segments on the original 西支河 north-bank chain inside the
      // upstream bend are shifted south (+z) by northBendShift(x) onto the bent
      // channel line, and their clearance is measured against the local bent-bank
      // frame (tangent / normal of the curved line). Every other clump keeps its
      // exact Wave-10 position; the placement rng stream is untouched.
      let clumpX = px;
      let clumpZ = pz;
      const ledgeOuter = bankOffsetAt(BANK_LEDGE_Y) + BANK_LEDGE_PROJECT_M;
      let frame: ShelfFrame;
      let frameU0 = 0;
      let frameUNeg = t * seg.len;
      let frameUPos = seg.len - t * seg.len;
      let oPerp = inset;
      const rShift = isNorthChainSeg(seg) ? northBendShift(px) : 0;
      if (rShift > 0.001) {
        const slope = northBankLineSlope(px) + northBendSlope(px);
        const tl = Math.hypot(1, slope);
        const tx2 = 1 / tl;
        const tz2 = slope / tl;
        const nx2 = -tz2;
        const nz2 = tx2;
        const bx = px;
        const bz = northBankLineZ(px) + rShift;
        clumpZ = pz + rShift;
        const rx = clumpX - bx;
        const rz = clumpZ - bz;
        oPerp = rx * nx2 + rz * nz2;
        frame = { ox: bx, oz: bz, tx: tx2, tz: tz2, nx: nx2, nz: nz2 };
        frameU0 = rx * tx2 + rz * tz2;
        frameUNeg = 100;
        frameUPos = 100;
      } else {
        const invLen = seg.len > 1e-6 ? 1 / seg.len : 0;
        const tX = (seg.bx - seg.ax) * invLen;
        const tZ = (seg.bz - seg.az) * invLen;
        frame = {
          ox: seg.ax + tX * t * seg.len,
          oz: seg.az + tZ * t * seg.len,
          tx: tX,
          tz: tZ,
          nx: seg.nx,
          nz: seg.nz,
        };
      }
      let maxReach = 0;
      for (let c = 0; c < cardCount; c++) {
        const theta = baseAngle + (c * Math.PI) / cardCount;
        const reach = Math.abs(Math.cos(theta) * frame.nx + Math.sin(theta) * frame.nz);
        if (reach > maxReach) maxReach = reach;
      }
      const minClearInset = ledgeOuter + 0.03 + width * 0.53 * maxReach;
      if (oPerp < minClearInset) {
        const push = minClearInset - oPerp;
        oPerp = minClearInset;
        clumpX += frame.nx * push;
        clumpZ += frame.nz * push;
      }

      // Wave 10: ground the clump on a tapered dark-silt bank shelf + cobble
      // collar merged into the riverbed mesh; the culm base sits inside the shelf
      // crest so no reed clump ever reads as floating off the bank.
      if (shelfAcc) {
        appendReedShelf(shelfAcc, frame, frameU0, oPerp, width, frameUNeg, frameUPos, seg.yWater, shelfRng);
      }

      for (let c = 0; c < cardCount; c++) {
        appendReedCard(
          buf,
          clumpX,
          clumpZ,
          baseY,
          baseAngle + (c * Math.PI) / cardCount,
          width * (0.9 + rng() * 0.16),
          height,
          tint,
          rng() < 0.5,
        );
      }
      clumpCount++;
    }
  }

  // Wave 11: lush riparian reed / sedge clusters framing the new upstream channel
  // bend (bent north-bank quay + the far south-bank reach). A separate
  // deterministic rng stream keeps the main reed layout byte-identical elsewhere.
  if (bendRiparian && bendRiparian.edges.length > 0) {
    const bendRng = mulberry32(0x51e1b00b ^ 0x9e3779b9);
    const edgeRng = (edge: ChannelBendRiparianEdge): ShelfFrame => {
      const tx = (edge.bx - edge.ax) / edge.len;
      const tz = (edge.bz - edge.az) / edge.len;
      return { ox: edge.ax, oz: edge.az, tx, tz, nx: edge.nx, nz: edge.nz };
    };
    const bendY = bendRiparian.yWater;
    const ledgeOuterBend = bankOffsetAt(BANK_LEDGE_Y) + BANK_LEDGE_PROJECT_M;
    let extraClumps = 0;
    const EXTRA_CLUMP_MAX = 160;
    for (const edge of bendRiparian.edges) {
      if (edge.len < 1.0) continue;
      const frame = edgeRng(edge);
      let s = 0.7 + bendRng() * 2.4;
      while (s < edge.len - 0.4 && extraClumps < EXTRA_CLUMP_MAX) {
        const clusterSize = 2 + (bendRng() < 0.55 ? 1 : 0) + (bendRng() < 0.25 ? 1 : 0);
        for (let k = 0; k < clusterSize && extraClumps < EXTRA_CLUMP_MAX; k++) {
          const offsetAlong = k === 0 ? 0 : (k % 2 === 1 ? 1 : -1) * (0.55 + bendRng() * 1.15);
          const sClump = clamp(s + offsetAlong, 0.35, edge.len - 0.35);
          const width = 0.95 + bendRng() * 0.62;
          const cardCount = bendRng() < 0.45 ? 2 : 3;
          const baseAngle = bendRng() * Math.PI;
          const fresh = bendRng() < 0.5;
          const tint: RGB = fresh
            ? [0.8 + bendRng() * 0.12, 0.97 + bendRng() * 0.1, 0.76 + bendRng() * 0.12]
            : [0.86 + bendRng() * 0.14, 0.93 + bendRng() * 0.12, 0.8 + bendRng() * 0.12];
          // sedge / reed mix: shorter sedge near the waterline, taller reeds behind.
          const tall = bendRng() < 0.5;
          const height = tall ? 1.35 + bendRng() * 0.55 : 0.82 + bendRng() * 0.42;
          let oPerp = bankOffsetAt(bendY) + 0.1 + bendRng() * (tall ? 1.25 : 0.72);
          let maxReach = 0;
          for (let c = 0; c < cardCount; c++) {
            const theta = baseAngle + (c * Math.PI) / cardCount;
            const reach = Math.abs(Math.cos(theta) * frame.nx + Math.sin(theta) * frame.nz);
            if (reach > maxReach) maxReach = reach;
          }
          const minClear = ledgeOuterBend + 0.035 + width * 0.53 * maxReach;
          if (oPerp < minClear) oPerp = minClear;
          const cx = edge.ax + frame.tx * sClump + frame.nx * oPerp;
          const cz = edge.az + frame.tz * sClump + frame.nz * oPerp;
          if (shelfAcc) {
            appendReedShelf(shelfAcc, frame, sClump, oPerp, width, sClump, edge.len - sClump, bendY, bendRng);
          }
          const baseY = bendY - 0.05;
          for (let c = 0; c < cardCount; c++) {
            appendReedCard(
              buf,
              cx,
              cz,
              baseY,
              baseAngle + (c * Math.PI) / cardCount,
              width * (0.9 + bendRng() * 0.16),
              height,
              tint,
              bendRng() < 0.5,
            );
          }
          extraClumps++;
        }
        s += 6.6 + bendRng() * 4.2;
      }
    }
  }

  if (buf.indices.length === 0) {
    texture.dispose();
    ownedTextures.pop();
    return null;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(buf.positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(buf.normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(buf.colors, 3));
  geometry.setAttribute('aSway', new THREE.Float32BufferAttribute(buf.sway, 1));
  geometry.setIndex(buf.indices);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  const material = new THREE.MeshStandardMaterial({
    name: 'xizhi-reeds',
    map: texture,
    color: 0xffffff,
    vertexColors: true,
    alphaTest: 0.42,
    side: THREE.DoubleSide,
    roughness: 0.88,
    metalness: 0,
    transparent: false,
    depthWrite: true,
  });
  // Wind sway in the vertex shader (chained before attachFog so both compile).
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uReedTime = timeUniform;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute float aSway;
uniform float uReedTime;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
{
  float reedPhase = transformed.x * 0.23 + transformed.z * 0.31;
  float reedGust = 0.72 + 0.28 * sin( uReedTime * 0.37 + transformed.x * 0.045 + transformed.z * 0.03 );
  float reedWave = sin( uReedTime * 1.45 + reedPhase ) + 0.45 * sin( uReedTime * 2.7 + reedPhase * 1.9 + 1.3 );
  transformed.x += ( reedWave * 0.075 + 0.035 ) * aSway * reedGust;
  transformed.z += cos( uReedTime * 1.15 + reedPhase * 1.3 ) * 0.05 * aSway * reedGust;
}`,
      );
  };
  material.customProgramCacheKey = () => 'yutai-xizhi-reeds-wind-v1';
  attachFog(material, fog);
  attachTextureDisposal(material, [texture]);

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'xizhi-reeds';
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  return mesh;
}

interface LotusGeometryBuffers {
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[];
  bobPhase: number[];
  indices: number[];
}

function appendLotusCard(
  buf: LotusGeometryBuffers,
  cx: number,
  cz: number,
  y: number,
  angle: number,
  width: number,
  depth: number,
  tint: RGB,
  bobPhase: number,
): void {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const hw = width * 0.5;
  const hd = depth * 0.5;
  const corners: Array<[number, number]> = [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd],
  ];
  const uvs: Array<[number, number]> = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const base = buf.positions.length / 3;
  for (let i = 0; i < corners.length; i++) {
    const [lx, lz] = corners[i]!;
    const x = cx + lx * cos - lz * sin;
    const z = cz + lx * sin + lz * cos;
    buf.positions.push(x, y, z);
    buf.normals.push(0, 1, 0);
    buf.uvs.push(uvs[i]![0], uvs[i]![1]);
    buf.colors.push(tint[0], tint[1], tint[2]);
    buf.bobPhase.push(bobPhase);
  }
  // Up-facing (+Y) winding.
  buf.indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
}

/** Build the single batched floating lotus / lily-pad Mesh (1 draw call). */
function buildLotusMesh(
  segments: readonly BankMarginSegment[],
  fog: FogUniforms | null,
  timeUniform: { value: number },
  ownedTextures: THREE.Texture[],
): THREE.Mesh | null {
  if (segments.length === 0) return null;
  const texture = createLotusTexture();
  if (!texture) return null;
  ownedTextures.push(texture);

  const rng = mulberry32(0x10a7fab1);
  const buf: LotusGeometryBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    bobPhase: [],
    indices: [],
  };
  let clusterCount = 0;
  let attempts = 0;
  while (clusterCount < LOTUS_CLUSTER_TARGET && attempts < 3000) {
    attempts++;
    const seg = sampleMarginSegment(segments, rng);
    if (!seg) break;
    // Quiet sunlit margin: 2.4–5.0 m out from the waterline, card stays in water.
    const inset = bankOffsetAt(seg.yWater) + 2.4 + rng() * 2.6;
    const t = clamp(rng(), 0.04, 0.96);
    const px = seg.ax + (seg.bx - seg.ax) * t + seg.nx * inset;
    const pz = seg.az + (seg.bz - seg.az) * t + seg.nz * inset;
    if (!isPointInSegmentWater(seg, px, pz)) continue;
    if (isLotusKeepOut(px, pz)) continue;
    // Narrow line-water channels cannot fit a ~3 m drift clear of both banks.
    if (seg.lineCenter && seg.lineHalfWidth < inset + 2.0) continue;

    // Wave 11: lotus on the original north-bank chain follow the upstream bend
    // (same +z displacement as the bank remap) so no pad strands on the new quay.
    const lotusShift = isNorthChainSeg(seg) ? northBendShift(px) : 0;
    const lx = px;
    const lz = pz + lotusShift;

    const width = 2.4 + rng() * 1.4;
    const depth = width * (0.88 + rng() * 0.24);
    const tint: RGB = [0.84 + rng() * 0.14, 0.96 + rng() * 0.1, 0.8 + rng() * 0.12];
    appendLotusCard(
      buf,
      lx,
      lz,
      seg.yWater + 0.035,
      rng() * Math.PI * 2,
      width,
      depth,
      tint,
      rng() * Math.PI * 2,
    );
    clusterCount++;
  }

  if (buf.indices.length === 0) {
    texture.dispose();
    ownedTextures.pop();
    return null;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(buf.positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(buf.normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(buf.colors, 3));
  geometry.setAttribute('aBobPhase', new THREE.Float32BufferAttribute(buf.bobPhase, 1));
  geometry.setIndex(buf.indices);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  const material = new THREE.MeshStandardMaterial({
    name: 'xizhi-lotus',
    map: texture,
    color: 0xffffff,
    vertexColors: true,
    alphaTest: 0.45,
    side: THREE.DoubleSide,
    roughness: 0.65,
    metalness: 0,
    transparent: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  // Gentle vertical bobbing (chained before attachFog so both compile).
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uLotusTime = timeUniform;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute float aBobPhase;
uniform float uLotusTime;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
transformed.y += sin( uLotusTime * 0.85 + aBobPhase ) * 0.008;`,
      );
  };
  material.customProgramCacheKey = () => 'yutai-xizhi-lotus-bob-v1';
  attachFog(material, fog);
  attachTextureDisposal(material, [texture]);

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'xizhi-lotus';
  mesh.renderOrder = 3;
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  return mesh;
}

/* -------------------------------------------------------------------------- */
/* Main builder                                                                */
/* -------------------------------------------------------------------------- */

export function buildWater(
  waterInput: WaterRecord[] = [],
  options: WaterBuildOptions = {},
): WaterBuildResult {
  const rawRecords = Array.isArray(waterInput) ? waterInput : [];
  // Wave 11: bend the 西支河 upstream north bank into a gentle curving reach (all
  // water surfaces, riverbed, revetment, parapets, bank reflections, bounds and
  // reed/lotus remaps follow the bent ring; other records pass through untouched).
  const bentChannel = bendUpstreamChannelRecords(rawRecords);
  const records = bentChannel.records;
  const pbrLib = options.pbrLib ?? null;
  const fog = options.fogUniforms ?? pbrLib?.fogUniforms ?? null;

  const group = new THREE.Group();
  group.name = 'yutai-water';

  const waterAcc = new GeoAccumulator(false);
  const bedAcc = new GeoAccumulator(false);
  const revetmentAcc = new GeoAccumulator(true);
  /** Per-vertex part ids for the granite revetment shader (aBankPart). */
  const revetmentParts: number[] = [];
  const bankReflect: BankReflectionBuffers = { positions: [], colors: [], indices: [] };
  const bankColors = makeBankColors(!!pbrLib);
  const colliderSegments: WorldColliderSegment[] = [];
  const boundsEntries: WaterBoundsEntry[] = [];

  let surfaceCount = 0;
  let revetmentLength = 0;
  let railingLength = 0;

  for (const raw of records) {
    const rec = raw as WaterRecordExt;
    const yWater = Number.isFinite(rec.water_level_m) ? (rec.water_level_m as number) : DEFAULT_WATER_LEVEL_M;
    let yBed = Number.isFinite(rec.riverbed_m) ? (rec.riverbed_m as number) : DEFAULT_RIVERBED_M;
    if (yBed > yWater - 0.3) yBed = yWater - 1.2;

    const kind = rec.water_kind ?? 'unknown';
    const isLine = rec.surface === 'line' || !rec.polygon || rec.polygon.length < 3;
    // Wave 12 Campaign D: the promenade parapet + willow-green bank reflection
    // follow the IR embankment flag. 西支河 (embankment=true) keeps the full
    // granite quay; open ponds stay natural; 惠河 (wat_00006, line river,
    // embankment=false) is a rural fringe channel like the real 2016
    // streetview — no granite parapet line across its banks.
    const parapetEnabled = rec.embankment === true;

    if (!isLine) {
      const outer = sanitizeRing(rec.polygon ?? null);
      if (outer.length < 3) continue;
      const holes = (rec.holes ?? []).map((h) => sanitizeRing(h)).filter((h) => h.length >= 3);

      const tris = appendWaterPolygon(waterAcc, outer, holes, yWater, 0.5);
      if (tris > 0) surfaceCount++;
      // Same up-facing triangulation for the riverbed (+Y front face).
      appendWaterPolygon(bedAcc, outer, holes, yBed, 0.5);

      // Revetment: outer ring + any island (hole) banks
      const polygonEdgeTags = bentChannel.edgeTags.get(rec as unknown as object) ?? null;
      const rings: PlanarPoint[][] = [outer, ...holes];
      for (const ring of rings) {
        let uAcc = 0;
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i]!;
          const b = ring[(i + 1) % ring.length]!;
          const dx = b[0] - a[0];
          const dz = b[1] - a[1];
          const len = Math.hypot(dx, dz);
          if (len < 0.05) continue;
          const mx = (a[0] + b[0]) * 0.5;
          const mz = (a[1] + b[1]) * 0.5;
          // candidate normal pointing into the water?
          let nx = dz / len;
          let nz = -dx / len;
          const probeX = mx + nx * 0.9;
          const probeZ = mz + nz * 0.9;
          const inWater = pointInPolygonWithHoles(probeX, probeZ, outer, holes);
          if (!inWater) {
            nx = -nx;
            nz = -nz;
          }
          appendBankSegment(
            revetmentAcc,
            revetmentParts,
            a,
            b,
            nx,
            nz,
            nx,
            nz,
            uAcc,
            uAcc + len,
            bankColors,
          );
          if (parapetEnabled) {
            appendParapetForEdge(revetmentAcc, a, b, nx, nz);
            // Keep the original polygon edge index for the bank-reflection
            // shade/alpha sequence so bent-ring edge renumbering never changes
            // the warm-stone reflection tint of unchanged banks.
            const edgeTag = polygonEdgeTags ? (polygonEdgeTags[i] ?? i) : i;
            appendBankReflectionQuad(bankReflect, a, b, nx, nz, yWater, edgeTag);
          }
          // Wave 11: warm-stone quay apron behind the coping on the east-channel
          // reach + full wedge fill wherever the upstream bend displaced the bank.
          const bendDA = northBankBendShiftAt(a[0], a[1]);
          const bendDB = northBankBendShiftAt(b[0], b[1]);
          if (isQuayReachEdge(mx, mz) || bendDA > 0 || bendDB > 0) {
            appendQuayApron(revetmentAcc, revetmentParts, a, b, nx, nz, nx, nz, uAcc, uAcc + len, bendDA, bendDB);
          }
          uAcc += len;
          revetmentLength += len;
        }
      }

      // Water bounds entry
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of outer) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minZ) minZ = p[1];
        if (p[1] > maxZ) maxZ = p[1];
      }
      boundsEntries.push({
        id: rec.id,
        name: rec.name ?? undefined,
        minX,
        maxX,
        minZ,
        maxZ,
        polygons: [outer, ...holes],
        centerline: null,
        halfWidth: 0,
      });
    } else {
      const line = sanitizePolyline(rec.centerline ?? null);
      if (line.length < 2) continue;
      const widthRaw = Number(rec.width_m);
      const width = clamp(Number.isFinite(widthRaw) && widthRaw > 0 ? widthRaw : DEFAULT_LINE_WATER_WIDTH_M, 3, 400);
      const halfW = width * 0.5;
      const frames = computeRibbonFrames(line);
      if (frames.length < 2) continue;

      appendWaterRibbon(waterAcc, frames, halfW, yWater, true);
      appendWaterRibbon(bedAcc, frames, halfW, yBed, false);
      surfaceCount++;

      // Bank revetment walls along both edges
      let uAcc = 0;
      for (let i = 0; i < frames.length - 1; i++) {
        const f0 = frames[i]!;
        const f1 = frames[i + 1]!;
        const segLen = f1.s - f0.s;
        if (segLen < 1e-3) continue;
        const [r0x, r0z] = unitHorizontal(f0.rx, f0.rz);
        const [r1x, r1z] = unitHorizontal(f1.rx, f1.rz);

        // Left bank (toward water = +right normal)
        const lA: PlanarPoint = [f0.x - f0.rx * halfW, f0.z - f0.rz * halfW];
        const lB: PlanarPoint = [f1.x - f1.rx * halfW, f1.z - f1.rz * halfW];
        appendBankSegment(revetmentAcc, revetmentParts, lA, lB, r0x, r0z, r1x, r1z, uAcc, uAcc + segLen, bankColors);
        if (parapetEnabled) appendParapetForEdge(revetmentAcc, lA, lB, r0x, r0z);

        // Right bank (toward water = -right normal)
        const rA: PlanarPoint = [f0.x + f0.rx * halfW, f0.z + f0.rz * halfW];
        const rB: PlanarPoint = [f1.x + f1.rx * halfW, f1.z + f1.rz * halfW];
        appendBankSegment(revetmentAcc, revetmentParts, rA, rB, -r0x, -r0z, -r1x, -r1z, uAcc, uAcc + segLen, bankColors);
        if (parapetEnabled) appendParapetForEdge(revetmentAcc, rA, rB, -r0x, -r0z);

        uAcc += segLen;
        revetmentLength += segLen * 2;
      }

      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of line) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minZ) minZ = p[1];
        if (p[1] > maxZ) maxZ = p[1];
      }
      boundsEntries.push({
        id: rec.id,
        name: rec.name ?? undefined,
        minX: minX - halfW,
        maxX: maxX + halfW,
        minZ: minZ - halfW,
        maxZ: maxZ + halfW,
        polygons: [],
        centerline: line,
        halfWidth: halfW,
      });
    }

    // Optional bank railings / fences (`railing_chains`)
    const railings = rec.railing_chains;
    if (Array.isArray(railings) && railings.length > 0) {
      const railColor = hexToRgb('#ffffff', '#ffffff');
      for (const chainRaw of railings) {
        // Wave 12 Campaign D: north-bank chains follow the upstream bend so the
        // railing boxes and their colliders stay on the actual bank edge.
        const chain = remapRailingChainForBend(sanitizePolyline(chainRaw));
        if (chain.length < 2) continue;
        for (let i = 0; i < chain.length - 1; i++) {
          const a = chain[i]!;
          const b = chain[i + 1]!;
          const dx = b[0] - a[0];
          const dz = b[1] - a[1];
          const len = Math.hypot(dx, dz);
          if (len < 0.2) continue;
          const ux = dx / len;
          const uz = dz / len;
          const frame: EdgeFrame = {
            ox: a[0],
            oz: a[1],
            dx: ux,
            dz: uz,
            nx: -uz,
            nz: ux,
            length: len,
          };
          addFrameBox(revetmentAcc, frame, 0, len, -0.11, 0.11, BANK_TOP_Y, BANK_TOP_Y + 0.9, railColor, {
            skipBottom: true,
          });
          colliderSegments.push({
            ax: a[0],
            az: a[1],
            bx: b[0],
            bz: b[1],
            kind: 'railing',
            height: 1.05,
            id: `water-rail-${rec.id}-${i}`,
          });
          railingLength += len;
        }
      }
    }

    void kind;
  }

  const waterBounds = new WaterBounds(boundsEntries);

  /* --- Water surface mesh --- */
  let waterMaterial: THREE.MeshStandardMaterial | null = null;
  if (!waterAcc.isEmpty) {
    const [flowX, flowZ] = computeFlowDirection(records);
    waterMaterial = createWaterMaterial({
      name: 'yutai-water-xizhi',
      flowDirXZ: [flowX, flowZ],
      flowSpeed: 0.3,
      waveAmplitude: 1.22,
      waveFrequency: 0.9,
      color: '#2d5866',
      opacity: 0.94,
      // Soften the standard GGX highlight (the custom sun path below owns the
      // river's warm glitter) and temper the untinted sky env reflection so the
      // jade body stays dominant instead of washing out to pale blue-white.
      roughness: 0.14,
      metalness: 0,
      envMapIntensity: 0.14,
      shoreFromUv: true,
      shoreBlendWidth: 0.1,
      shallowColor: '#4a7878',
      shallowStrength: 0.55,
      sunColor: '#FFE2B8',
      sunSpecularPower: 220,
      sunSpecularIntensity: 2.2,
      reflectionStrength: 0.62,
      side: THREE.FrontSide,
      fogUniforms: fog ?? undefined,
    });

    // Wave 9: chain the aerial blue-jade grade onto the water material without
    // touching waterShader.ts. The previous (waterShader) compile runs first and
    // the grade snippet is injected after its `outgoingLight` write; the cache key
    // keeps the base key and appends our suffix so the patched program is distinct.
    const previousWaterCompile = waterMaterial.onBeforeCompile;
    const previousWaterCacheKey = waterMaterial.customProgramCacheKey();
    waterMaterial.onBeforeCompile = (shader, renderer) => {
      previousWaterCompile.call(waterMaterial, shader, renderer);
      const outgoingMarker = 'outgoingLight = min( waterSurface, vec3( 1.65 ) );';
      if (shader.fragmentShader.includes(outgoingMarker)) {
        shader.fragmentShader = shader.fragmentShader.replace(
          outgoingMarker,
          `${outgoingMarker}\n${WATER_AERIAL_JADE_FRAGMENT}`,
        );
      }
    };
    waterMaterial.customProgramCacheKey = () =>
      `${previousWaterCacheKey}${WATER_AERIAL_JADE_CACHE_KEY_SUFFIX}`;

    const mesh = new THREE.Mesh(waterAcc.toGeometry(), waterMaterial);
    mesh.name = 'water-surfaces';
    mesh.renderOrder = 2;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
  }

  /* --- Willow-green bank reflection ribbons (1 translucent draw call) --- */
  if (bankReflect.indices.length > 0) {
    const reflectGeo = new THREE.BufferGeometry();
    reflectGeo.setAttribute('position', new THREE.Float32BufferAttribute(bankReflect.positions, 3));
    reflectGeo.setAttribute('color', new THREE.Float32BufferAttribute(bankReflect.colors, 4));
    reflectGeo.setIndex(bankReflect.indices);
    reflectGeo.computeBoundingSphere();
    const reflectMat = new THREE.MeshBasicMaterial({
      name: 'xizhi-bank-reflection',
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: true,
      fog: true,
    });
    const reflectMesh = new THREE.Mesh(reflectGeo, reflectMat);
    reflectMesh.name = 'water-bank-reflection';
    reflectMesh.renderOrder = 3;
    reflectMesh.matrixAutoUpdate = false;
    reflectMesh.updateMatrix();
    group.add(reflectMesh);
  }

  /* --- Waterside vegetation: build the reed mesh first so its reed-root dark-silt
     bank shelf + cobble collar merge into the riverbed accumulator (`bedAcc`, the
     existing matte riverbed material bucket -> 0 extra draw calls, 0 colliders).
     The meshes are still added to the group in the original order below. --- */
  const vegetationTime = { value: 0 };
  const ownedTextures: THREE.Texture[] = [];
  // Main reed/lotus layout is sampled from the ORIGINAL bank segments (unchanged
  // RNG stream); clumps in the upstream bend are remapped onto the bent bank and
  // extra riparian clusters frame the bend itself.
  const marginSegments = collectBankMarginSegments(rawRecords);
  const reedMesh = buildReedMesh(
    marginSegments,
    fog,
    vegetationTime,
    ownedTextures,
    bedAcc,
    bentChannel.bend.changed
      ? { edges: bentChannel.bend.riparianEdges, yWater: bentChannel.bend.yWater }
      : null,
  );

  /* --- Riverbed mesh (incl. reed-root dark-silt bank shelves + cobbles) --- */
  if (!bedAcc.isEmpty) {
    const bedMaterial = attachFog(
      new THREE.MeshStandardMaterial({
        name: 'riverbed',
        color: '#3a3932',
        roughness: 1.0,
        metalness: 0.0,
      }),
      fog,
    );
    const mesh = new THREE.Mesh(bedAcc.toGeometry(), bedMaterial);
    mesh.name = 'water-riverbed';
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
  }

  /* --- Revetment / stone banks mesh (Wave 11: coursed granite material) --- */
  if (!revetmentAcc.isEmpty) {
    const revetmentMaterial = pbrLib
      ? pbrLib.createStoneWallMaterial({
          vertexColors: true,
          repeat: 1 / 2.4,
          // The procedural coursed-granite shader replaces the stone-wall albedo
          // on parts 1..3; damp the rounded-cobble normal map way down so the
          // ashlar courses stay crisp.
          normalScale: 0.25,
          roughness: 0.94,
          polygonOffset: true,
          polygonOffsetFactor: -2,
          polygonOffsetUnits: -4,
          fogUniforms: fog ?? pbrLib.fogUniforms,
          name: 'xizhi-revetment-stone',
        })
      : attachFog(
          new THREE.MeshStandardMaterial({
            name: 'xizhi-revetment-stone',
            color: '#ffffff',
            vertexColors: true,
            roughness: 0.94,
            metalness: 0.0,
            polygonOffset: true,
            polygonOffsetFactor: -2,
            polygonOffsetUnits: -4,
          }),
          fog,
        );
    // Per-vertex part ids for the granite shader (0 = parapet, 1 = wall face,
    // 2 = cornice / coping slabs, 3 = warm-stone quay apron pavers).
    const revetmentGeometry = revetmentAcc.toGeometry();
    const partAttr = new Float32Array(revetmentAcc.vertexCount);
    for (let i = 0; i < partAttr.length; i++) {
      const p = revetmentParts[i];
      partAttr[i] = p === undefined ? REVETMENT_PART_PARAPET : p;
    }
    revetmentGeometry.setAttribute('aBankPart', new THREE.BufferAttribute(partAttr, 1));
    // Chain the granite shader after the pbrLibrary stone-wall wet-line + fog hooks.
    const previousRevCompile = revetmentMaterial.onBeforeCompile;
    const previousRevCacheKey = revetmentMaterial.customProgramCacheKey();
    revetmentMaterial.onBeforeCompile = (shader, renderer) => {
      previousRevCompile.call(revetmentMaterial, shader, renderer);
      if (shader.vertexShader.includes('#include <common>')) {
        shader.vertexShader = shader.vertexShader.replace(
          '#include <common>',
          `#include <common>\n${REVETMENT_GRANITE_VERT_DECL}`,
        );
      }
      if (shader.vertexShader.includes('#include <begin_vertex>')) {
        shader.vertexShader = shader.vertexShader.replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>\n${REVETMENT_GRANITE_VERT_BODY}`,
        );
      }
      if (shader.fragmentShader.includes('#include <common>')) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <common>',
          `#include <common>\n${REVETMENT_GRANITE_FRAG_DECL}`,
        );
      }
      if (shader.fragmentShader.includes('#include <roughnessmap_fragment>')) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>\n${REVETMENT_GRANITE_FRAGMENT}`,
        );
      }
    };
    revetmentMaterial.customProgramCacheKey = () =>
      `${previousRevCacheKey}::granite-revet-v1`;
    const mesh = new THREE.Mesh(revetmentGeometry, revetmentMaterial);
    mesh.name = 'water-revetment';
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
  }

  /* --- Waterside vegetation meshes: swaying reeds + floating lotus (+2 draw calls) --- */
  if (reedMesh) group.add(reedMesh);
  const lotusMesh = buildLotusMesh(marginSegments, fog, vegetationTime, ownedTextures);
  if (lotusMesh) group.add(lotusMesh);

  let triangles = 0;
  for (const child of group.children) {
    const mesh = child as THREE.Mesh;
    const geometry = mesh.geometry as THREE.BufferGeometry | undefined;
    if (!geometry) continue;
    if (geometry.index) triangles += geometry.index.count / 3;
    else {
      const pos = geometry.getAttribute('position');
      if (pos) triangles += pos.count / 3;
    }
  }

  const waterUniforms = waterMaterial ? getWaterUniforms(waterMaterial) : null;
  const update = (timeSeconds: number, params?: WaterUpdateParams): void => {
    const t = Number.isFinite(timeSeconds) ? timeSeconds : 0;
    vegetationTime.value = t;
    if (waterUniforms) {
      updateWaterUniforms(waterUniforms, t, params);
    }
  };

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    disposeGroup(group);
    for (const texture of ownedTextures) texture.dispose();
  };

  const stats: WaterStats = {
    drawCalls: group.children.length,
    triangles: Math.floor(triangles),
    waterBodies: records.length,
    surfaces: surfaceCount,
    revetmentLengthM: Math.round(revetmentLength),
    railingLengthM: Math.round(railingLength),
  };

  return {
    group,
    update,
    waterBounds,
    colliderSegments,
    stats,
    dispose,
  };
}
