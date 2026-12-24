/**
 * Road / intersection / bridge assembler for the Yutai City IR.
 *
 * Output (all batched, low draw-call):
 *  - Carriageway ribbons grouped by `profile_id` (<= 5 meshes) driven by
 *    `src/materials/roadShader.ts` (`uv.x = s metres`, `uv.y = t 0..1`).
 *  - Raised (+0.15 m) Dutch-brick sidewalks with granite curb stones + curb faces.
 *  - Intersection asphalt patches (explicit `polygon` or generated 16-gon).
 *  - Bridge structures for `road.bridge === true`: cosine-arched deck
 *    (`+1.50 m` peak or supplied `centerline_y`), concrete box-girder sides +
 *    soffit, abutments, double-row circular piers with cap beams, railing base
 *    + steel rails.
 *  - Physics / gameplay contracts: `roadElevationCurves`, `colliderSegments`,
 *    `curbEdges`, `trafficPaths`, `roadNameAt`.
 */

import * as THREE from 'three';
import type { IntersectionRecord, RoadClass, RoadProfileId, RoadRecord } from '../ir/schema';
import {
  createRoadMaterial,
  getDefaultFogUniforms,
  type FogUniforms,
  type PbrLibrary,
  type RoadMaterialOptions,
} from '../materials';
import {
  addFrameBox,
  addHorizontalPolygon,
  attachFog,
  clamp,
  computeRibbonFrames,
  GeoAccumulator,
  hashPos,
  hashString32,
  hexToRgb,
  mulberry32,
  pointInRing,
  polylineArcLengths,
  resamplePolyline,
  rgbScale,
  samplePolylineValue,
  sanitizePolyline,
  type CurbEdgeRecord,
  type EdgeFrame,
  type IntersectionRecordExt,
  type PlanarPoint,
  type QuadUVs,
  type RGB,
  type RibbonFrame,
  type RoadCurve,
  type RoadRecordExt,
  type TrafficPath,
  type Vec3,
  type WorldColliderSegment,
} from './geoUtils';

/* -------------------------------------------------------------------------- */
/* Constants & profile table (mirrors data/reference/street_profiles.json)     */
/* -------------------------------------------------------------------------- */

export const CURB_HEIGHT_M = 0.15;
export const BRIDGE_DEFAULT_PEAK_M = 1.5;
const INTERSECTION_Y = 0.015;
const CURB_TOP_WIDTH_M = 0.2;
const BRIDGE_GIRDER_DEPTH_M = 0.85;
const BRIDGE_PIER_BOTTOM_Y = -3.3;
const BRIDGE_PIER_RADIUS_M = 0.72;
const BRIDGE_RAIL_BASE_H = 0.4;
const BRIDGE_RAIL_HEIGHT = 0.8;
const BRIDGE_RESAMPLE_STEP_M = 3.0;
/** Minimum deck elevation for a sub-span to receive bridge structure / piers. */
const BRIDGE_STRUCTURE_MIN_Y = 0.08;
/** Extra flat approach included in the dedicated `isBridge` physics curve. */
const BRIDGE_CURVE_MARGIN_M = 8.0;
const BRIDGE_CURVE_BLEND_M = 8.0;
const FLAT_CURVE_BLEND_M = 2.0;

/** 黄色盲道砖 (directional tactile paving) on widened sidewalks. */
const TACTILE_MIN_SIDEWALK_M = 1.8;
const TACTILE_INSET_M = 0.65;
const TACTILE_WIDTH_M = 0.35;
const TACTILE_LIFT_M = 0.003;
/** Granite curb stone joint period (metres along s). */
const CURB_JOINT_PERIOD_M = 1.2;
/** Curb texture tile period: two 1.2 m alternating granite blocks per tile. */
const CURB_TILE_PERIOD_M = CURB_JOINT_PERIOD_M * 2;
/** Gutter detail mesh lift above the local carriageway surface (metres). */
const GUTTER_DETAIL_Y = 0.016;
const GRATE_LENGTH_M = 0.68;
const GRATE_WIDTH_M = 0.36;
const GRATE_EDGE_INSET_M = 0.08;
const MANHOLE_RADIUS_M = 0.38;
/** Cast-iron cover disc (0.72 m diameter) + concentric metallic rim ring. */
const MANHOLE_INNER_RADIUS_M = 0.36;
const MANHOLE_RIM_RADIUS_M = 0.44;
const MANHOLE_SEGMENTS = 16;
/** Roads at least this wide get gutters / grates / manholes / approaches. */
const DETAIL_MIN_ROAD_WIDTH_M = 6.5;
/**
 * Thermoplastic markings sit this far above the exact local carriageway /
 * ramp surface (small enough to avoid any floating look, large enough plus
 * polygonOffset to prevent z-fighting on flat and sloped roads alike).
 */
const MARKING_LIFT_M = 0.014;
const CROSSWALK_BAR_WIDTH_M = 0.45;
const CROSSWALK_GAP_M = 0.45;
const CROSSWALK_LENGTH_M = 3.2;
const CROSSWALK_EDGE_GAP_M = 0.8;
const STOP_LINE_WIDTH_M = 0.42;
const STOP_LINE_BACK_M = 1.25;
/** Gap (m) between the stop line and the tail of the approach lane arrows. */
const ARROW_STOP_GAP_M = 0.75;
/** Concrete drainage gutter strip: lift, width and light-grey linear tone. */
const GUTTER_STRIP_LIFT_M = 0.006;
const GUTTER_STRIP_WIDTH_M = 0.26;
const GUTTER_STRIP_TONE: RGB = [0.52, 0.5, 0.45];
/* Wave 12 — in-envelope county-seat cross-section markings (curb line fixed). */
/** Crisp white solid motor / non-motor divider width (m). */
const BIKE_DIVIDER_WIDTH_M = 0.19;
/** White solid outer edge line beside the kerb (m). */
const BIKE_OUTER_EDGE_WIDTH_M = 0.12;
/** Inset of the outer edge line centre from the kerb line (m, matches shader). */
const BIKE_OUTER_EDGE_INSET_M = 0.32;
/** Old-town single dashed white centre line geometry (2.4 m / 3.6 m, 0.15 m). */
const OLD_TOWN_CENTER_DASH_LEN_M = 2.4;
const OLD_TOWN_CENTER_DASH_GAP_M = 3.6;
const OLD_TOWN_CENTER_LINE_WIDTH_M = 0.15;
/** Secondary-branch crisp centre dash + shoulder edge line widths. */
const SECONDARY_CENTER_LINE_WIDTH_M = 0.15;
const SECONDARY_EDGE_LINE_WIDTH_M = 0.12;
const SECONDARY_EDGE_LINE_INSET_M = 0.18;
/** Periodic white ground bicycle stencil pitch (m): arterial / old-town. */
const BIKE_STENCIL_PITCH_ARTERIAL_M = 32;
const BIKE_STENCIL_PITCH_OLD_TOWN_M = 40;
/** Extra clearance beyond zebra/stop-line paint gaps for bicycle stencils (m). */
const BIKE_STENCIL_EXCLUSION_PAD_M = 3.0;
/** Sidewalk length (m) over which the curb top ramps flush into an intersection. */
const CURB_RAMP_LEN_M = 1.6;
/** Extra s-margin (m) cut from sidewalks at intersection junction polygons. */
const SIDEWALK_CUT_MARGIN_M = 0.6;
/** Worn shoulder / centre definition for minor cross-streets (no shader paint). */
const MINOR_EDGE_LINE_INSET_M = 0.28;
const MINOR_EDGE_LINE_WIDTH_M = 0.1;
const MINOR_CENTER_DASH_LEN_M = 2.4;
const MINOR_CENTER_DASH_GAP_M = 3.6;
const MINOR_CENTER_DASH_WIDTH_M = 0.1;

/* Dropped-kerb wheelchair/bike ramps at zebra crosswalk landings. */
/** Residual beveled granite kerb-cut lip height (m) at the dropped ramp end. */
const RAMP_DROP_KERB_H_M = 0.015;
/** Length (m) of the flared side-cheek height transition at each ramp end. */
const RAMP_FLARE_LEN_M = 0.55;
/** Maximum width (m) of the sloped sidewalk transition apron behind the kerb. */
const RAMP_MAX_APRON_M = 1.35;
/** Shortest ramp band (m) still worth carving into a sidewalk. */
const RAMP_MIN_LEN_M = 0.9;
/** Search radius (m) for relocating a ramp off a bridge-landmark deck span. */
const RAMP_MAX_SEARCH_M = 8.0;
/**
 * Bridge-landmark zone radius includes a 1.75 m safety margin beyond the
 * actual stone deck/sidewalk extents; shrinking it exposes the real brick
 * kerb-cut landing right up to the hero bridgehead seam.
 */
const RAMP_LANDMARK_DECK_INSET_M = 1.75;
/** Warm granite tone for the sloped kerb-cut apron (linear multipliers). */
const RAMP_APRON_TONE: RGB = [0.86, 0.8, 0.71];
/** Slightly deeper granite for the tapered flare cheek wings. */
const RAMP_CHEEK_TONE: RGB = [0.78, 0.72, 0.63];
/* Municipal yellow tactile blister warning mats (盲道提示砖). */
const TACTILE_MAT_LIFT_M = 0.008;
const TACTILE_MAT_DEPTH_M = 0.6;
const TACTILE_MAT_TILE_M = 0.3;
const TACTILE_MAT_GROOVE_W_M = 0.018;
/** Linear safety-yellow tones (< 1 so nothing clips white under sun). */
const TACTILE_MAT_BASE: RGB = [0.78, 0.62, 0.14];
const TACTILE_MAT_BASE_ALT: RGB = [0.7, 0.55, 0.11];
const TACTILE_MAT_GROOVE: RGB = [0.46, 0.35, 0.06];

/* Warm granite promenade pavers on the named 西支河 canal-side footways. */
/** Slab length (m) along the footway between transverse grout joints. */
const PROMENADE_PAVER_PITCH_M = 1.5;
/** Width (m) of grouted joints (transverse + centre longitudinal). */
const PROMENADE_JOINT_WIDTH_M = 0.055;
/** Finer UV scale turns the brick paver map into subtle granite grain. */
const PROMENADE_UV_SCALE = 2.4;
/** Linear vertex-colour multipliers (< 1 so nothing clips white). */
const PROMENADE_TONE_A: RGB = [0.9, 0.84, 0.74];
const PROMENADE_TONE_B: RGB = [0.85, 0.79, 0.69];
const PROMENADE_JOINT_TONE: RGB = [0.6, 0.56, 0.48];

/**
 * Crosswalk landing band along a road's sidewalk (`s` interval in metres).
 * `sides` bitmask: bit 0 = curb on the `-` side, bit 1 = curb on the `+` side.
 */
interface CrosswalkRampBand {
  minS: number;
  maxS: number;
  sides: number;
}

interface SidewalkRamp extends CrosswalkRampBand {
  /** s-length of the flared height transition at each end of the ramp. */
  flare: number;
}

interface ProfileSpec {
  /** Fallback carriageway width when `RoadRecord.width_m` is unusable. */
  widthHint: number;
  sidewalkWidth: number;
  lanesPerSide: number;
  bikeLaneWidth: number;
  doubleYellow: boolean;
  dashedLanes: boolean;
  crosswalks: boolean;
  /** Traffic metadata */
  laneCount: number;
  laneWidth: number;
  speedLimit: number;
  /** Default crosswalk spacing along s (metres) */
  crosswalkPeriod: number;
  crosswalkOffset: number;
}

const PROFILE_SPECS: Record<RoadProfileId, ProfileSpec> = {
  arterial_4lane: {
    widthHint: 15,
    sidewalkWidth: 5.0,
    lanesPerSide: 2,
    bikeLaneWidth: 3.0,
    doubleYellow: true,
    dashedLanes: true,
    crosswalks: true,
    laneCount: 4,
    laneWidth: 3.5,
    speedLimit: 12.5,
    crosswalkPeriod: 170,
    crosswalkOffset: 55,
  },
  old_town_commercial: {
    widthHint: 7,
    sidewalkWidth: 5.0,
    lanesPerSide: 1,
    bikeLaneWidth: 1.5,
    doubleYellow: false,
    dashedLanes: false,
    crosswalks: true,
    laneCount: 2,
    laneWidth: 3.5,
    speedLimit: 8.5,
    crosswalkPeriod: 130,
    crosswalkOffset: 35,
  },
  secondary_branch: {
    widthHint: 7,
    sidewalkWidth: 3.0,
    lanesPerSide: 1,
    bikeLaneWidth: 0,
    // Old-town secondary lanes are narrow two-way residential streets: no
    // highway-style double-yellow centerline (Shot 13 authentic alley).
    doubleYellow: false,
    dashedLanes: false,
    crosswalks: false,
    laneCount: 2,
    laneWidth: 3.25,
    speedLimit: 8.5,
    crosswalkPeriod: 0,
    crosswalkOffset: 0,
  },
  riverside_trail_alley: {
    widthHint: 4.5,
    sidewalkWidth: 0,
    lanesPerSide: 1,
    bikeLaneWidth: 0,
    doubleYellow: false,
    dashedLanes: false,
    crosswalks: false,
    laneCount: 1,
    laneWidth: 4.0,
    speedLimit: 4.5,
    crosswalkPeriod: 0,
    crosswalkOffset: 0,
  },
  custom: {
    widthHint: 8,
    sidewalkWidth: 2.0,
    lanesPerSide: 1,
    bikeLaneWidth: 0,
    doubleYellow: false,
    dashedLanes: false,
    crosswalks: false,
    laneCount: 2,
    laneWidth: 3.5,
    speedLimit: 7,
    crosswalkPeriod: 0,
    crosswalkOffset: 0,
  },
};

function profileSpecFor(profileId: RoadProfileId | string | undefined): ProfileSpec {
  if (profileId && profileId in PROFILE_SPECS) {
    return PROFILE_SPECS[profileId as RoadProfileId];
  }
  return PROFILE_SPECS.custom;
}

/**
 * In-envelope cross-section layout (Wave 12). The physical curb / sidewalk
 * envelope is owned by the IR width and MUST NOT move (props, pedestrians and
 * buildings are placed against `deck.halfWidth`), so the calibrated county-seat
 * bike band is clamped inside the existing carriageway instead of widening the
 * road outward:
 *  - arterial_4lane (15 m): 2 × 2.25 m motor lanes + 3.0 m side bike band;
 *  - old_town_commercial (7 m): 1 × 2.0 m motor lane + 1.5 m side bike band;
 *  - secondary_branch / riverside / custom: no bike band (bike_lane_w = 0).
 */
interface CrossSectionLayout {
  /** Width of the side non-motorised band (0 when absent). */
  bikeWidth: number;
  /** Lateral offset where the motor lanes end / bike band starts. */
  bikeInner: number;
  /** Lateral centre of the bike band (positive-side magnitude). */
  bikeCenter: number;
  hasBikeLane: boolean;
  /** Width of one motor lane. */
  laneWidth: number;
  lanesPerSide: number;
  /** Periodic white bicycle-stencil pitch (0 disables). */
  stencilPitch: number;
  stencilPhaseNeg: number;
  stencilPhasePos: number;
}

function crossSectionFor(road: RoadRecord, deck: DeckSample, spec: ProfileSpec): CrossSectionLayout {
  const halfWidth = deck.halfWidth;
  const lanesPerSide = Math.max(1, spec.lanesPerSide);
  let bikeWidth = spec.bikeLaneWidth > 0 ? spec.bikeLaneWidth : 0;
  if (bikeWidth > 0) {
    // Keep >= 1.8 m per motor lane inside the existing curb envelope.
    bikeWidth = Math.min(bikeWidth, Math.max(0, halfWidth - lanesPerSide * 1.8));
  }
  const bikeInner = halfWidth - bikeWidth;
  const laneWidth = lanesPerSide > 0 ? (halfWidth - bikeWidth) / lanesPerSide : halfWidth;
  const profileId = road.profile_id ?? 'custom';
  const arterial = profileId === 'arterial_4lane';
  const oldTown = profileId === 'old_town_commercial';
  const stencilPitch = arterial
    ? BIKE_STENCIL_PITCH_ARTERIAL_M
    : oldTown
      ? BIKE_STENCIL_PITCH_OLD_TOWN_M
      : 0;
  return {
    bikeWidth,
    bikeInner,
    bikeCenter: bikeInner + bikeWidth * 0.5,
    hasBikeLane: bikeWidth >= 0.5,
    laneWidth,
    lanesPerSide,
    stencilPitch,
    stencilPhaseNeg: arterial ? 8.0 : 10.0,
    stencilPhasePos: arterial ? 8.0 + BIKE_STENCIL_PITCH_ARTERIAL_M * 0.5 : 30.0,
  };
}

/**
 * Lane count for approach arrows / zebra track shading: cross-section lanes for
 * old-town & secondary profiles (IR `lanes` is noisy on those corridors — e.g.
 * 建设路 rd_0015 = 4, rd_0028 = 5 on a 2-lane 7 m road), IR `lanes` preserved
 * elsewhere (观鱼大道 rd_0005 carves 2 lanes out of the 4-lane profile).
 */
function effectiveLaneCount(road: RoadRecord, spec: ProfileSpec): number {
  const profileId = road.profile_id ?? 'custom';
  if (profileId === 'old_town_commercial' || profileId === 'secondary_branch') {
    return Math.max(2, spec.lanesPerSide * 2);
  }
  return Math.max(2, Math.round(road.lanes ?? spec.laneCount));
}

/**
 * Per-road profile override: every 西支河 canal-side road / arm — the named
 * 北/南/左/右路 trunk segments AND the unnamed short arms the IR splits out of
 * them (`riverside_trail_alley`, no sidewalk in the base profile) — gets a
 * narrow 1.5 m brick footway + granite kerb so all canal arms read as finished
 * streets instead of bare asphalt strips against lawn/apron. The sidewalk
 * emitter still clips each arm at its intersections (corridor cuts + corner
 * returns), so junction mouths and the bridge approaches stay clear.
 */
function profileSpecForRoad(road: RoadRecord): ProfileSpec {
  const spec = profileSpecFor(road.profile_id);
  if (spec.sidewalkWidth > 0.05) return spec;
  const name = (road.name ?? '').trim();
  if (road.profile_id === 'riverside_trail_alley' || name.startsWith('西支河')) {
    return { ...spec, sidewalkWidth: 1.5 };
  }
  return spec;
}

/* -------------------------------------------------------------------------- */
/* Public result contracts                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Footprint of a hero bridge landmark that already supplies its own stone
 * balustrades / piers. Generic road bridge structure (girder, soffit, piers,
 * steel railings) is skipped inside these zones so it doesn't overlap the
 * landmark's geometry.
 */
export interface BridgeLandmarkZone {
  x: number;
  z: number;
  radius: number;
}

/**
 * Default zone: 湖陵二路西支河主桥 (huling2_xizhi_bridge).
 * Centred on the road centre-line (13.10, 197.47) rather than the landmark
 * anchor (14.61, 197.47, 1.51 m east) and widened to 54 m so both hero-deck
 * ends (local z = ±52) — including the first/last frames and the stray
 * generic pier/cross-bay — are fully suppressed for a seamless hand-off.
 */
export const DEFAULT_BRIDGE_LANDMARK_ZONES: readonly BridgeLandmarkZone[] = [
  { x: 13.1, z: 197.47, radius: 54 },
];

/** Extra s-window around each junction polygon where ribbons drop lane paint. */
const JUNCTION_PAINT_GAP_M = 3.4;

export interface RoadBuildOptions {
  pbrLib?: PbrLibrary | null;
  fogUniforms?: FogUniforms | null;
  /** Pass `[]` to disable, or custom zones to suppress generic bridge structure. */
  bridgeLandmarkZones?: readonly BridgeLandmarkZone[];
}

export interface RoadStats {
  drawCalls: number;
  triangles: number;
  roads: number;
  bridges: number;
  intersections: number;
  profileBatches: number;
  sidewalkMeters: number;
  /** White ground bicycle stencils emitted into the merged markings mesh. */
  bikeStencils: number;
}

export interface RoadBuildResult {
  group: THREE.Group;
  /** Centerline elevation curves (bridge decks carry `y` + `isBridge`). */
  roadElevationCurves: RoadCurve[];
  /** Bridge railings and other static barrier segments for `spatialCollision`. */
  colliderSegments: WorldColliderSegment[];
  /** Raised sidewalk curb edges (soft bump impulses, never block). */
  curbEdges: CurbEdgeRecord[];
  /** Main-road centerlines for `TrafficController`. */
  trafficPaths: TrafficPath[];
  /** Closest named road at world (x, z), or ''. */
  roadNameAt: (x: number, z: number) => string;
  stats: RoadStats;
}

/* -------------------------------------------------------------------------- */
/* Deck / elevation helpers                                                    */
/* -------------------------------------------------------------------------- */

interface ElevatedSpan {
  /** Inclusive frame index range covering the raised sub-span (+ ramp feet). */
  i0: number;
  i1: number;
}

interface DeckSample {
  frames: RibbonFrame[];
  ys: number[];
  totalLength: number;
  /** True when the road is bridge-flagged or carries an elevated sub-span. */
  isBridge: boolean;
  /** True when any centerline sample rises above the elevation tolerance. */
  hasElevatedSpan: boolean;
  /** Contiguous raised sub-spans (empty for flat roads). */
  elevatedSpans: ElevatedSpan[];
  width: number;
  halfWidth: number;
  sidewalkWidth: number;
}

function bridgeCosineElevation(s: number, totalLength: number, peak: number): number {
  if (totalLength <= 1e-3 || s <= 0 || s >= totalLength) return 0;
  const ramp = Math.min(26, Math.max(4, totalLength * 0.32));
  if (s < ramp) return peak * 0.5 * (1 - Math.cos((Math.PI * s) / ramp));
  if (s > totalLength - ramp) {
    return peak * 0.5 * (1 - Math.cos((Math.PI * (totalLength - s)) / ramp));
  }
  return peak;
}

/**
 * Binary search for the first frame index `i >= 1` with `frames[i].s >= s`.
 * `frames[].s` is monotonically non-decreasing; callers guarantee `s > frames[0].s`
 * and `s <= frames[last].s`. Matches the pre-existing linear scan semantics exactly.
 */
function findFrameIndex(frames: readonly RibbonFrame[], s: number): number {
  let lo = 1;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid]!.s >= s) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function sampleDeckY(frames: RibbonFrame[], ys: number[], s: number): number {
  const n = frames.length;
  if (n === 0) return 0;
  if (s <= frames[0]!.s) return ys[0] ?? 0;
  const lastIdx = n - 1;
  if (s > frames[lastIdx]!.s) return ys[lastIdx] ?? 0;
  const i = findFrameIndex(frames, s);
  const f = frames[i]!;
  const p = frames[i - 1]!;
  const t = f.s - p.s > 1e-9 ? (s - p.s) / (f.s - p.s) : 0;
  return (ys[i - 1] ?? 0) + ((ys[i] ?? 0) - (ys[i - 1] ?? 0)) * t;
}

function sampleStation(frames: RibbonFrame[], ys: number[], s: number): RibbonFrame & { y: number } {
  const n = frames.length;
  if (n === 0) {
    return { x: 0, z: 0, s: 0, tx: 1, tz: 0, rx: 0, rz: 1, y: 0 };
  }
  if (s <= frames[0]!.s) return { ...frames[0]!, y: ys[0] ?? 0 };
  const lastIdx = n - 1;
  if (s > frames[lastIdx]!.s) {
    const last = frames[lastIdx]!;
    return { ...last, y: ys[lastIdx] ?? 0 };
  }
  const i = findFrameIndex(frames, s);
  const f = frames[i]!;
  const p = frames[i - 1]!;
  const t = f.s - p.s > 1e-9 ? (s - p.s) / (f.s - p.s) : 0;
  return {
    x: p.x + (f.x - p.x) * t,
    z: p.z + (f.z - p.z) * t,
    s,
    tx: p.tx,
    tz: p.tz,
    rx: p.rx,
    rz: p.rz,
    y: (ys[i - 1] ?? 0) + ((ys[i] ?? 0) - (ys[i - 1] ?? 0)) * t,
  };
}

function alignCenterlineY(
  road: RoadRecordExt,
  sanitized: PlanarPoint[],
): { pts: PlanarPoint[]; ys: number[] } | null {
  const rawY = road.centerline_y;
  if (!Array.isArray(rawY) || rawY.length < 2) return null;
  const rawPts = road.centerline ?? [];
  const pts: PlanarPoint[] = [];
  const ys: number[] = [];

  // 1) 1:1 with the raw centerline array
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
      const y = Number(rawY[i]);
      ys.push(Number.isFinite(y) ? y : 0);
    }
  } else if (rawY.length === sanitized.length) {
    // 2) aligned with the sanitized centerline
    for (let i = 0; i < sanitized.length; i++) {
      const p = sanitized[i]!;
      pts.push([p[0], p[1]]);
      const y = Number(rawY[i]);
      ys.push(Number.isFinite(y) ? y : 0);
    }
  }
  if (pts.length < 2) return null;
  return { pts, ys };
}

function findElevatedSpans(ys: readonly number[]): ElevatedSpan[] {
  const spans: ElevatedSpan[] = [];
  const n = ys.length;
  let start = -1;
  for (let i = 0; i < n; i++) {
    const high = (ys[i] ?? 0) > BRIDGE_STRUCTURE_MIN_Y;
    if (high && start < 0) start = i;
    else if (!high && start >= 0) {
      spans.push({ i0: start, i1: i - 1 });
      start = -1;
    }
  }
  if (start >= 0) spans.push({ i0: start, i1: n - 1 });
  // Extend by one frame each side so the ramp feet (y ≈ 0) are included:
  // abutments and railing ends land flush with the ground.
  return spans.map(({ i0, i1 }) => ({
    i0: Math.max(0, i0 - 1),
    i1: Math.min(n - 1, i1 + 1),
  }));
}

function createDeck(road: RoadRecordExt, spec: ProfileSpec): DeckSample | null {
  const rawPoints = sanitizePolyline(road.centerline);
  if (rawPoints.length < 2) return null;

  const widthRaw = Number(road.width_m);
  const width = clamp(Number.isFinite(widthRaw) && widthRaw > 0 ? widthRaw : spec.widthHint, 2.0, 48);
  const halfWidth = width * 0.5;

  const isTunnel = road.tunnel === true;
  const bridgeFlag = road.bridge === true && !isTunnel;
  const provided = isTunnel ? null : alignCenterlineY(road, rawPoints);
  let providedMax = 0;
  if (provided) {
    for (const y of provided.ys) if (y > providedMax) providedMax = y;
  }
  const hasProvidedElevation = !!provided && providedMax > 0.05;
  const elevated = bridgeFlag || hasProvidedElevation;

  if (!elevated) {
    const frames = computeRibbonFrames(rawPoints);
    if (frames.length < 2) return null;
    const totalLength = frames[frames.length - 1]!.s;
    if (totalLength < 1) return null;
    return {
      frames,
      ys: frames.map(() => 0),
      totalLength,
      isBridge: false,
      hasElevatedSpan: false,
      elevatedSpans: [],
      width,
      halfWidth,
      sidewalkWidth: spec.sidewalkWidth,
    };
  }

  // Elevated road: preserve the compiled `centerline_y` profile (or a cosine
  // arch fallback for bridge-flagged roads without elevations).
  const origArc = polylineArcLengths(rawPoints);
  const totalLength = origArc[origArc.length - 1] ?? 0;
  if (totalLength < 4) return null;

  const useProvided = hasProvidedElevation && !!provided;
  const cosinePeak = BRIDGE_DEFAULT_PEAK_M;
  const elevationAtS = (s: number): number => {
    if (useProvided && provided) {
      return clamp(samplePolylineValue(provided.pts, provided.ys, s), -1, 12);
    }
    return bridgeCosineElevation(s, totalLength, cosinePeak);
  };

  // Hybrid resampling: keep original vertices on flat stretches and subdivide
  // only segments that actually carry elevation (max 3 m step), so long roads
  // like 湖陵二路 (~2.3 km, ~150 m raised) stay cheap while the river crossing
  // stays smooth.
  let stations: PlanarPoint[];
  if (useProvided) {
    stations = [rawPoints[0]!];
    for (let i = 0; i < rawPoints.length - 1; i++) {
      const a = rawPoints[i]!;
      const b = rawPoints[i + 1]!;
      const yA = elevationAtS(origArc[i]!);
      const yB = elevationAtS(origArc[i + 1]!);
      const len = origArc[i + 1]! - origArc[i]!;
      const nearElevated = Math.max(yA, yB) > 0.005;
      if (nearElevated && len > BRIDGE_RESAMPLE_STEP_M) {
        const steps = Math.ceil(len / BRIDGE_RESAMPLE_STEP_M);
        for (let k = 1; k <= steps; k++) {
          const t = k / steps;
          stations.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
        }
      } else {
        stations.push(b);
      }
    }
  } else {
    stations =
      totalLength > BRIDGE_RESAMPLE_STEP_M * 2
        ? resamplePolyline(rawPoints, BRIDGE_RESAMPLE_STEP_M)
        : rawPoints.slice();
  }

  const frames = computeRibbonFrames(stations);
  if (frames.length < 2) return null;
  const ys = frames.map((f) => elevationAtS(f.s));
  const elevatedSpans = findElevatedSpans(ys);
  const hasElevatedSpan = elevatedSpans.length > 0;

  return {
    frames,
    ys,
    totalLength,
    isBridge: bridgeFlag || hasElevatedSpan,
    hasElevatedSpan,
    elevatedSpans,
    width,
    halfWidth,
    sidewalkWidth: spec.sidewalkWidth,
  };
}

/* -------------------------------------------------------------------------- */
/* Carriageway, sidewalk & curbs                                               */
/* -------------------------------------------------------------------------- */

const UP: Vec3 = [0, 1, 0];
const DOWN: Vec3 = [0, -1, 0];

/**
 * 车行道带状网格（逐分段输出）。当 `noPaint` 提供时，落在其 `ranges`
 * （路口多边形 + 斑马线 / 停止线区间）内的分段写入 `noPaint.acc`，由关闭
 * 双黄线 / 车道线的同款沥青材质绘制——黄线在斑马线与路口盒前干净收束，
 * 不穿越停止线与路口。
 */
function appendCarriageway(
  deck: DeckSample,
  acc: GeoAccumulator,
  noPaint?: { acc: GeoAccumulator; ranges: readonly SInterval[] },
): void {
  const { frames, ys, halfWidth } = deck;
  const n = frames.length;
  if (n < 2) return;

  // Precompute the legacy per-frame ribbon normals once (identical arithmetic
  // to the previous inline loop, so unsplit segments stay bit-identical).
  const normals = new Float64Array(n * 3);
  for (let j = 0; j < n; j++) {
    const f = frames[j]!;
    const y = ys[j]!;
    const prev = j > 0 ? frames[j - 1]! : f;
    const next = j < n - 1 ? frames[j + 1]! : f;
    const ds = next.s - prev.s;
    const slope = ds > 1e-6 ? ((ys[j < n - 1 ? j + 1 : j] ?? y) - (ys[j > 0 ? j - 1 : j] ?? y)) / ds : 0;
    const rnx = -f.tz;
    const rnz = f.tx;
    const txn = f.tx;
    const tzn = f.tz;
    let nx = -rnz * slope;
    let ny = rnz * txn - rnx * tzn;
    let nz = rnx * slope;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl;
    ny /= nl;
    nz /= nl;
    normals[j * 3] = nx;
    normals[j * 3 + 1] = ny;
    normals[j * 3 + 2] = nz;
  }

  // Ranges are pre-sorted and merged by buildRoads; sub-span mid-s is
  // monotonic, so a single forward cursor classifies painted vs junction spans.
  const gapRanges = noPaint?.ranges ?? [];
  let gapCursor = 0;
  const inGapMid = (midS: number): boolean => {
    if (noPaint === undefined) return false;
    while (gapCursor < gapRanges.length && gapRanges[gapCursor]!.maxS < midS) gapCursor++;
    return gapCursor < gapRanges.length && midS >= gapRanges[gapCursor]!.minS;
  };

  /**
   * Emit one quad of the ribbon for frame segment `i → i+1` between stations
   * (sA, tA) and (sB, tB), where `t` is the linear parameter along the frame
   * segment. Mid-span split points interpolate position / right vector / deck
   * Y / vertex normal linearly from the two frames so shared edges are
   * crack-free and every vertex lands exactly on the legacy ribbon plane.
   */
  const emitSpan = (
    target: GeoAccumulator,
    i: number,
    sA: number,
    tA: number,
    sB: number,
    tB: number,
  ): void => {
    const f0 = frames[i]!;
    const f1 = frames[i + 1]!;
    const y0 = ys[i]!;
    const y1 = ys[i + 1]!;
    const base = target.vertexCount;
    const emitEnd = (s: number, t: number): void => {
      if (t <= 0) {
        const y = y0;
        const nx = normals[i * 3]!;
        const ny = normals[i * 3 + 1]!;
        const nz = normals[i * 3 + 2]!;
        target.addVertex(
          f0.x - f0.rx * halfWidth, y, f0.z - f0.rz * halfWidth,
          nx, ny, nz, f0.s, 0,
        );
        target.addVertex(
          f0.x + f0.rx * halfWidth, y, f0.z + f0.rz * halfWidth,
          nx, ny, nz, f0.s, 1,
        );
        return;
      }
      if (t >= 1) {
        const y = y1;
        const nx = normals[(i + 1) * 3]!;
        const ny = normals[(i + 1) * 3 + 1]!;
        const nz = normals[(i + 1) * 3 + 2]!;
        target.addVertex(
          f1.x - f1.rx * halfWidth, y, f1.z - f1.rz * halfWidth,
          nx, ny, nz, f1.s, 0,
        );
        target.addVertex(
          f1.x + f1.rx * halfWidth, y, f1.z + f1.rz * halfWidth,
          nx, ny, nz, f1.s, 1,
        );
        return;
      }
      const x = f0.x + (f1.x - f0.x) * t;
      const z = f0.z + (f1.z - f0.z) * t;
      const y = y0 + (y1 - y0) * t;
      const rx = f0.rx + (f1.rx - f0.rx) * t;
      const rz = f0.rz + (f1.rz - f0.rz) * t;
      let nx = normals[i * 3]! + (normals[(i + 1) * 3]! - normals[i * 3]!) * t;
      let ny = normals[i * 3 + 1]! + (normals[(i + 1) * 3 + 1]! - normals[i * 3 + 1]!) * t;
      let nz = normals[i * 3 + 2]! + (normals[(i + 1) * 3 + 2]! - normals[i * 3 + 2]!) * t;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl;
      ny /= nl;
      nz /= nl;
      target.addVertex(
        x - rx * halfWidth, y, z - rz * halfWidth,
        nx, ny, nz, s, 0,
      );
      target.addVertex(
        x + rx * halfWidth, y, z + rz * halfWidth,
        nx, ny, nz, s, 1,
      );
    };
    emitEnd(sA, tA);
    emitEnd(sB, tB);
    target.addIndexedTriangle(base, base + 1, base + 2);
    target.addIndexedTriangle(base + 1, base + 3, base + 2);
  };

  for (let i = 0; i < n - 1; i++) {
    const s0 = frames[i]!.s;
    const s1 = frames[i + 1]!.s;
    const segLen = s1 - s0;
    // Collect paint-gap boundaries strictly inside this frame segment. A frame
    // segment spanning across a gap must be split so no painted ribbon
    // triangle ever overlaps a zebra / stop-line paint gap (P1 fix).
    let splits: number[] | null = null;
    if (gapRanges.length > 0 && segLen > 1e-7) {
      for (let g = 0; g < gapRanges.length; g++) {
        const gr = gapRanges[g]!;
        if (gr.maxS <= s0) continue;
        if (gr.minS >= s1) break;
        if (gr.minS > s0 + 1e-7 && gr.minS < s1 - 1e-7) (splits ??= []).push(gr.minS);
        if (gr.maxS > s0 + 1e-7 && gr.maxS < s1 - 1e-7) (splits ??= []).push(gr.maxS);
      }
    }
    if (splits === null) {
      // Fast path: segment lies fully inside or fully outside any gap.
      const target = inGapMid((s0 + s1) * 0.5) ? noPaint!.acc : acc;
      emitSpan(target, i, s0, 0, s1, 1);
      continue;
    }
    splits.sort((a, b) => a - b);
    let prevS = s0;
    let prevT = 0;
    for (let c = 0; c < splits.length; c++) {
      const cut = splits[c]!;
      if (cut - prevS <= 1e-7) continue;
      const t = (cut - s0) / segLen;
      const target = inGapMid((prevS + cut) * 0.5) ? noPaint!.acc : acc;
      emitSpan(target, i, prevS, prevT, cut, t);
      prevS = cut;
      prevT = t;
    }
    if (s1 - prevS > 1e-7) {
      const target = inGapMid((prevS + s1) * 0.5) ? noPaint!.acc : acc;
      emitSpan(target, i, prevS, prevT, s1, 1);
    } else if (prevT < 1) {
      // Degenerate tail guard: keep the last vertex flush with frame i+1.
      const target = inGapMid(prevS) ? noPaint!.acc : acc;
      emitSpan(target, i, prevS, prevT, s1, 1);
    }
  }
}

function appendSidewalksAndCurbs(
  deck: DeckSample,
  sidewalkAcc: GeoAccumulator,
  curbAcc: GeoAccumulator,
  curbEdges: CurbEdgeRecord[],
  cutRanges: readonly SInterval[] = [],
  ramps: readonly CrosswalkRampBand[] = [],
  promenade = false,
  tactileAcc: GeoAccumulator | null = null,
): number {
  const sw = deck.sidewalkWidth;
  if (sw <= 0.05) return 0;
  const { frames, ys, halfWidth } = deck;
  const n = frames.length;
  if (n < 2) return 0;

  const sStart = frames[0]!.s;
  const sEnd = frames[n - 1]!.s;

  // Sidewalks and curbs must never cross an intersection junction polygon
  // (other carriageways / junction mouths). Clip them to the kept s-intervals
  // outside every cut range and ramp the stub ends flush to road level.
  const cuts: SInterval[] = [];
  for (let k = 0; k < cutRanges.length; k++) {
    const r = cutRanges[k]!;
    const lo = Math.max(sStart, r.minS);
    const hi = Math.min(sEnd, r.maxS);
    if (hi > lo) cuts.push({ minS: lo, maxS: hi });
  }
  cuts.sort((a, b) => a.minS - b.minS);
  const mergedCuts: SInterval[] = [];
  for (let k = 0; k < cuts.length; k++) {
    const c = cuts[k]!;
    const last = mergedCuts[mergedCuts.length - 1];
    if (last && c.minS <= last.maxS) last.maxS = Math.max(last.maxS, c.maxS);
    else mergedCuts.push({ minS: c.minS, maxS: c.maxS });
  }
  const kept: SInterval[] = [];
  let cursor = sStart;
  for (let k = 0; k < mergedCuts.length; k++) {
    const c = mergedCuts[k]!;
    if (c.minS > cursor) kept.push({ minS: cursor, maxS: c.minS });
    cursor = Math.max(cursor, c.maxS);
  }
  if (cursor < sEnd) kept.push({ minS: cursor, maxS: sEnd });

  // Clip dropped-kerb ramp bands to the kept sidewalk intervals. Each clipped
  // piece gets its own flared end cheeks so the surface meets full-height
  // pavement exactly at the clip boundary (no step, no z-fighting).
  const rampBands: SidewalkRamp[] = [];
  for (let r = 0; r < ramps.length; r++) {
    const band = ramps[r]!;
    if (band.sides === 0) continue;
    for (let k = 0; k < kept.length; k++) {
      const iv = kept[k]!;
      const a = Math.max(band.minS, iv.minS);
      const b = Math.min(band.maxS, iv.maxS);
      if (b - a < RAMP_MIN_LEN_M) continue;
      const flare = Math.min(RAMP_FLARE_LEN_M, Math.max(0.16, (b - a) * 0.28));
      rampBands.push({ minS: a, maxS: b, sides: band.sides, flare });
    }
  }
  rampBands.sort((a, b) => a.minS - b.minS);

  /**
   * 路缘石保持全高：路口转角由 appendSidewalkCornerReturns 以等高铺装补齐并
   * 沿横穿车行道做竖向路缘石，不再在截断端缓坡到路面（避免转角处等高错台 /
   * 亮白楔形缺口的产生）。斑马线落客点则在下方按 band 局部做无障碍坡道。
   */
  const curbHeightFactor = (_s: number): number => 1;

  const sampleAt = (
    s: number,
  ): { x: number; z: number; y: number; tx: number; tz: number; rx: number; rz: number } => {
    const first = frames[0]!;
    if (s <= first.s) {
      return { x: first.x, z: first.z, y: ys[0] ?? 0, tx: first.tx, tz: first.tz, rx: first.rx, rz: first.rz };
    }
    let i = 1;
    while (i < n - 1 && frames[i]!.s < s) i++;
    const f = frames[i]!;
    const p = frames[i - 1]!;
    const t = f.s - p.s > 1e-9 ? clamp((s - p.s) / (f.s - p.s), 0, 1) : 0;
    let tx = p.tx + (f.tx - p.tx) * t;
    let tz = p.tz + (f.tz - p.tz) * t;
    const tl = Math.hypot(tx, tz) || 1;
    tx /= tl;
    tz /= tl;
    return {
      x: p.x + (f.x - p.x) * t,
      z: p.z + (f.z - p.z) * t,
      y: (ys[i - 1] ?? 0) + ((ys[i] ?? 0) - (ys[i - 1] ?? 0)) * t,
      tx,
      tz,
      rx: -tz,
      rz: tx,
    };
  };

  const stationListFor = (interval: SInterval, withRamps = true): number[] => {
    const pts = new Set<number>();
    const a = interval.minS;
    const b = interval.maxS;
    if (b - a < 1e-4) return [];
    pts.add(a);
    pts.add(b);
    if (a + CURB_RAMP_LEN_M < b) pts.add(a + CURB_RAMP_LEN_M);
    if (b - CURB_RAMP_LEN_M > a) pts.add(b - CURB_RAMP_LEN_M);
    for (let i = 0; i < n; i++) {
      const s = frames[i]!.s;
      if (s > a + 1e-4 && s < b - 1e-4) pts.add(s);
    }
    if (withRamps) {
      for (let i = 0; i < rampBands.length; i++) {
        const r = rampBands[i]!;
        if (r.maxS < a || r.minS > b) continue;
        pts.add(clamp(r.minS, a, b));
        pts.add(clamp(r.maxS, a, b));
        pts.add(clamp(r.minS + r.flare, a, b));
        pts.add(clamp(r.maxS - r.flare, a, b));
      }
    }
    const sorted = [...pts].sort((x, y) => x - y);
    const out: number[] = [];
    for (let k = 0; k < sorted.length; k++) {
      const v = sorted[k]!;
      if (out.length === 0 || v - out[out.length - 1]! > 0.03) out.push(v);
    }
    return out;
  };

  const rampApronW = Math.max(0.2, Math.min(RAMP_MAX_APRON_M, sw - CURB_TOP_WIDTH_M - 0.18));

  /** Height (above local road surface) across the ramp cross-section. */
  const rampH = (latAbs: number, drop: number): number => {
    const rel = latAbs - halfWidth;
    let dropped: number;
    if (rel <= CURB_TOP_WIDTH_M) {
      dropped = RAMP_DROP_KERB_H_M;
    } else {
      const t = clamp((rel - CURB_TOP_WIDTH_M) / rampApronW, 0, 1);
      dropped = RAMP_DROP_KERB_H_M + (CURB_HEIGHT_M - RAMP_DROP_KERB_H_M) * t;
    }
    return CURB_HEIGHT_M + (dropped - CURB_HEIGHT_M) * drop;
  };

  /** 0..1 drop factor at station s (0 = full kerb, 1 = dropped flush). */
  const rampDropAt = (ramp: SidewalkRamp, s: number): number =>
    clamp(Math.min((s - ramp.minS) / ramp.flare, (ramp.maxS - s) / ramp.flare), 0, 1);

  const rampAt = (side: -1 | 1, sMid: number): SidewalkRamp | undefined => {
    const bit = side < 0 ? 1 : 2;
    for (let i = 0; i < rampBands.length; i++) {
      const r = rampBands[i]!;
      if (r.minS > sMid) break;
      if (r.maxS < sMid) continue;
      if ((r.sides & bit) !== 0) return r;
    }
    return undefined;
  };

  const granite: RGB = hexToRgb('#ffffff', '#B9B7B1');
  // Brick colour comes from the procedural county-town paver texture; vertex
  // colour stays neutral white so the map reads cleanly.
  const brick: RGB = [1, 1, 1];
  const tactileActive =
    sw >= TACTILE_MIN_SIDEWALK_M &&
    sw - CURB_TOP_WIDTH_M > TACTILE_INSET_M + TACTILE_WIDTH_M + 0.05;
  const tactileRidge = rgbScale(hexToRgb('#d2a634', '#c5982c'), 2.0);
  const tactileGroove = rgbScale(hexToRgb('#c5982c', '#c5982c'), 1.78);
  const tactileEdge = rgbScale(hexToRgb('#c5982c', '#c5982c'), 1.58);
  // Solid tactile paving tint for the sloped ramp apron (average ridge/groove).
  const tactileRampFace = rgbScale(hexToRgb('#cba132', '#c5982c'), 1.88);
  // 0.35 m wide grooved tactile strip: 4 longitudinal ridges + 3 grooves.
  const tactileBands: ReadonlyArray<{ d0: number; d1: number; color: RGB }> = [
    { d0: 0, d1: 0.035, color: tactileEdge },
    { d0: 0.035, d1: 0.09, color: tactileRidge },
    { d0: 0.09, d1: 0.11, color: tactileGroove },
    { d0: 0.11, d1: 0.165, color: tactileRidge },
    { d0: 0.165, d1: 0.185, color: tactileGroove },
    { d0: 0.185, d1: 0.24, color: tactileRidge },
    { d0: 0.24, d1: 0.26, color: tactileGroove },
    { d0: 0.26, d1: 0.315, color: tactileRidge },
    { d0: 0.315, d1: 0.35, color: tactileEdge },
  ];
  let meters = 0;

  for (let ki = 0; ki < kept.length; ki++) {
    const interval = kept[ki]!;
    const stations = stationListFor(interval, true);
    // Curb-edge physics records keep the original station list so dropped-kerb
    // ramps add zero collider / curb-bump delta.
    const edgeStations = stationListFor(interval, false);
    meters += interval.maxS - interval.minS;

    for (const side of [-1, 1] as const) {
      for (let i = 0; i < stations.length - 1; i++) {
        const s0 = stations[i]!;
        const s1 = stations[i + 1]!;
        if (s1 - s0 < 1e-4) continue;
        const f0 = sampleAt(s0);
        const f1 = sampleAt(s1);
        const oEdge = side * halfWidth;
        const oCurbTop = side * (halfWidth + CURB_TOP_WIDTH_M);
        const oOuter = side * (halfWidth + sw);
        const p = (f: { x: number; z: number; rx: number; rz: number }, y: number, offset: number): Vec3 => [
          f.x + f.rx * offset,
          y,
          f.z + f.rz * offset,
        ];
        const yTop0 = f0.y + CURB_HEIGHT_M * curbHeightFactor(s0);
        const yTop1 = f1.y + CURB_HEIGHT_M * curbHeightFactor(s1);
        const yBot0 = f0.y - 0.08;
        const yBot1 = f1.y - 0.08;
        const inward: Vec3 = [-side * f0.rx, 0, -side * f0.rz];
        const outward: Vec3 = [side * f0.rx, 0, side * f0.rz];

        // ---- Chamfered dropped-kerb ramp at a zebra crosswalk landing ----
        const ramp = rampAt(side, (s0 + s1) * 0.5);
        if (ramp) {
          const d0 = rampDropAt(ramp, s0);
          const d1 = rampDropAt(ramp, s1);
          const latEdge = halfWidth;
          const latCurbBack = halfWidth + CURB_TOP_WIDTH_M;
          const latOuterAbs = halfWidth + sw;
          const latApronEnd = Math.min(latOuterAbs, latCurbBack + rampApronW);
          const isCheek = d0 < 0.999 || d1 < 0.999;
          const apronColor = promenade
            ? PROMENADE_TONE_A
            : isCheek
              ? RAMP_CHEEK_TONE
              : RAMP_APRON_TONE;
          const flatColor = promenade ? PROMENADE_TONE_A : brick;

          const rampBandQuad = (
            target: GeoAccumulator,
            latA: number,
            latB: number,
            col: RGB,
            lift = 0,
          ): void => {
            const h0A = rampH(latA, d0) + lift;
            const h0B = rampH(latB, d0) + lift;
            const h1A = rampH(latA, d1) + lift;
            const h1B = rampH(latB, d1) + lift;
            target.addQuad(
              p(f0, f0.y + h0A, side * latA),
              p(f1, f1.y + h1A, side * latA),
              p(f1, f1.y + h1B, side * latB),
              p(f0, f0.y + h0B, side * latB),
              col,
              [
                [s0, latA],
                [s1, latA],
                [s1, latB],
                [s0, latB],
              ],
              UP,
            );
          };

          // Granite kerb top drops flush to the carriageway over the landing.
          rampBandQuad(curbAcc, latEdge, latCurbBack, granite);
          // Sloped transition apron; the 3-station drop profile at each end of
          // the band forms the flared side cheeks.
          if (tactileActive) {
            const vCurb = halfWidth + CURB_TOP_WIDTH_M;
            const vT0 = vCurb + TACTILE_INSET_M;
            const vT1 = vT0 + TACTILE_WIDTH_M;
            rampBandQuad(sidewalkAcc, latCurbBack, vT0, apronColor);
            // Tactile strip leads down the ramp as one solid grooved-paving
            // band (the 9 fine ridge/groove strips stay on the flat deck).
            rampBandQuad(sidewalkAcc, vT0, vT1, tactileRampFace, TACTILE_LIFT_M);
            if (latApronEnd > vT1 + 1e-4) {
              rampBandQuad(sidewalkAcc, vT1, latApronEnd, apronColor);
            }
            // 3 mm tactile strip lips follow the sloped apron.
            const lipAt = (latAbs: number, normal: Vec3): void => {
              const off = side * latAbs;
              const low0 = f0.y + rampH(latAbs, d0);
              const low1 = f1.y + rampH(latAbs, d1);
              sidewalkAcc.addQuad(
                p(f0, low0, off),
                p(f1, low1, off),
                p(f1, low1 + TACTILE_LIFT_M, off),
                p(f0, low0 + TACTILE_LIFT_M, off),
                tactileEdge,
                [
                  [s0, low0],
                  [s1, low1],
                  [s1, low1 + TACTILE_LIFT_M],
                  [s0, low0 + TACTILE_LIFT_M],
                ],
                normal,
              );
            };
            lipAt(vT0, [-side * f0.rx, 0, -side * f0.rz]);
            lipAt(vT1, [side * f0.rx, 0, side * f0.rz]);
          } else {
            rampBandQuad(sidewalkAcc, latCurbBack, latApronEnd, apronColor);
          }
          // Pavement beyond the apron slope stays at full height.
          if (latOuterAbs - latApronEnd > 1e-4) {
            sidewalkAcc.addQuad(
              p(f0, yTop0, side * latApronEnd),
              p(f1, yTop1, side * latApronEnd),
              p(f1, yTop1, oOuter),
              p(f0, yTop0, oOuter),
              flatColor,
              [
                [s0, latApronEnd],
                [s1, latApronEnd],
                [s1, latOuterAbs],
                [s0, latOuterAbs],
              ],
              UP,
            );
          }
          // ---- Golden-yellow tactile blister warning mat (盲道提示砖) ----
          // Flush on the top edge of the kerb ramp at sidewalkY + 0.008,
          // spanning the ramp landing width and aligned to the zebra end.
          if (tactileAcc) {
            const flatAvail = latOuterAbs - latApronEnd;
            const onApron = flatAvail < TACTILE_MAT_DEPTH_M + 0.04;
            const matA = onApron
              ? Math.max(latCurbBack, latApronEnd - TACTILE_MAT_DEPTH_M)
              : latApronEnd;
            const matB = onApron
              ? latApronEnd
              : Math.min(latOuterAbs - 0.04, latApronEnd + TACTILE_MAT_DEPTH_M);
            if (matB - matA > 0.16 && s1 - s0 > 0.02) {
              const segLenS = s1 - s0;
              const matPt = (sPos: number, latAbs: number, drop: number, lift: number): Vec3 => {
                const t = clamp((sPos - s0) / segLenS, 0, 1);
                const x = f0.x + (f1.x - f0.x) * t;
                const z = f0.z + (f1.z - f0.z) * t;
                const rx = f0.rx + (f1.rx - f0.rx) * t;
                const rz = f0.rz + (f1.rz - f0.rz) * t;
                const yBase = f0.y + (f1.y - f0.y) * t;
                const surfH = onApron
                  ? rampH(latAbs, drop) + TACTILE_MAT_LIFT_M
                  : CURB_HEIGHT_M + TACTILE_MAT_LIFT_M;
                const off = side * latAbs;
                return [x + rx * off, yBase + surfH + lift, z + rz * off];
              };
              const matDropAt = (sPos: number): number =>
                clamp(
                  Math.min((sPos - ramp.minS) / ramp.flare, (ramp.maxS - sPos) / ramp.flare),
                  0,
                  1,
                );
              const matQuad = (
                sa: number,
                sb: number,
                la: number,
                lb: number,
                col: RGB,
                lift: number,
              ): void => {
                tactileAcc.addQuad(
                  matPt(sa, la, matDropAt(sa), lift),
                  matPt(sb, la, matDropAt(sb), lift),
                  matPt(sb, lb, matDropAt(sb), lift),
                  matPt(sa, lb, matDropAt(sa), lift),
                  col,
                  undefined,
                  UP,
                );
              };
              const breaks: number[] = [s0, s1];
              const tStart = Math.ceil((s0 + 1e-4) / TACTILE_MAT_TILE_M) * TACTILE_MAT_TILE_M;
              for (let ts = tStart; ts < s1 - 1e-4; ts += TACTILE_MAT_TILE_M) breaks.push(ts);
              breaks.sort((a, b) => a - b);
              let prev = breaks[0]!;
              for (let bi = 1; bi < breaks.length; bi++) {
                const sa = prev;
                const sb = breaks[bi]!;
                prev = sb;
                if (sb - sa < 1e-4) continue;
                const tileIdx = Math.floor(((sa + sb) * 0.5) / TACTILE_MAT_TILE_M);
                const baseCol =
                  ((tileIdx + (side > 0 ? 1 : 0)) & 1) === 0
                    ? TACTILE_MAT_BASE
                    : TACTILE_MAT_BASE_ALT;
                matQuad(sa, sb, matA, matB, baseCol, 0);
              }
              // Subtle dark-groove blister grid (transverse + centre seam).
              const grooveLift = 0.0025;
              const gw = TACTILE_MAT_GROOVE_W_M;
              for (let bi = 1; bi < breaks.length - 1; bi++) {
                const ts = breaks[bi]!;
                const ga = Math.max(s0, ts - gw * 0.5);
                const gb = Math.min(s1, ts + gw * 0.5);
                if (gb - ga > 1e-4) {
                  matQuad(ga, gb, matA, matB, TACTILE_MAT_GROOVE, grooveLift);
                }
              }
              const midLat = (matA + matB) * 0.5;
              matQuad(
                s0,
                s1,
                midLat - gw * 0.5,
                midLat + gw * 0.5,
                TACTILE_MAT_GROOVE,
                grooveLift,
              );
            }
          }
          // Short dropped-kerb face (still granite, facing the carriageway).
          const yEdge0 = f0.y + rampH(latEdge, d0);
          const yEdge1 = f1.y + rampH(latEdge, d1);
          curbAcc.addQuad(
            p(f0, yBot0, oEdge),
            p(f1, yBot1, oEdge),
            p(f1, yEdge1, oEdge),
            p(f0, yEdge0, oEdge),
            granite,
            [
              [s0, yBot0],
              [s1, yBot1],
              [s1, yEdge1],
              [s0, yEdge0],
            ],
            inward,
          );
          // Outer face stays full height (rampH at the outer edge = 0.15 m).
          curbAcc.addQuad(
            p(f0, yBot0, oOuter),
            p(f1, yBot1, oOuter),
            p(f1, yTop1, oOuter),
            p(f0, yTop0, oOuter),
            granite,
            [
              [s0, yBot0],
              [s1, yBot1],
              [s1, yTop1],
              [s0, yTop0],
            ],
            outward,
          );
          continue;
        }

        // Curb stone top strip (granite)
        curbAcc.addQuad(
          p(f0, yTop0, oEdge),
          p(f1, yTop1, oEdge),
          p(f1, yTop1, oCurbTop),
          p(f0, yTop0, oCurbTop),
          granite,
          [
            [s0, halfWidth],
            [s1, halfWidth],
            [s1, halfWidth + CURB_TOP_WIDTH_M],
            [s0, halfWidth + CURB_TOP_WIDTH_M],
          ],
          UP,
        );

        // Sidewalk top strip (county-town grey/warm-beige brick pavers) — where
        // the yellow tactile strip runs, the brick deck is split around it so
        // the two surfaces never overlap (zero Z-fighting).
        if (tactileActive) {
          const vCurb = halfWidth + CURB_TOP_WIDTH_M;
          const vInnerEnd = vCurb + TACTILE_INSET_M;
          const vOuterStart = vCurb + TACTILE_INSET_M + TACTILE_WIDTH_M;
          const oInnerEnd = side * vInnerEnd;
          const oOuterStart = side * vOuterStart;

          sidewalkAcc.addQuad(
            p(f0, yTop0, oCurbTop),
            p(f1, yTop1, oCurbTop),
            p(f1, yTop1, oInnerEnd),
            p(f0, yTop0, oInnerEnd),
            brick,
            [
              [s0, vCurb],
              [s1, vCurb],
              [s1, vInnerEnd],
              [s0, vInnerEnd],
            ],
            UP,
          );
          sidewalkAcc.addQuad(
            p(f0, yTop0, oOuterStart),
            p(f1, yTop1, oOuterStart),
            p(f1, yTop1, oOuter),
            p(f0, yTop0, oOuter),
            brick,
            [
              [s0, vOuterStart],
              [s1, vOuterStart],
              [s1, halfWidth + sw],
              [s0, halfWidth + sw],
            ],
            UP,
          );

          const yT0 = yTop0 + TACTILE_LIFT_M;
          const yT1 = yTop1 + TACTILE_LIFT_M;
          for (const band of tactileBands) {
            const vA = vCurb + TACTILE_INSET_M + band.d0;
            const vB = vCurb + TACTILE_INSET_M + band.d1;
            const oA = side * vA;
            const oB = side * vB;
            sidewalkAcc.addQuad(
              p(f0, yT0, oA),
              p(f1, yT1, oA),
              p(f1, yT1, oB),
              p(f0, yT0, oB),
              band.color,
              [
                [s0, vA],
                [s1, vA],
                [s1, vB],
                [s0, vB],
              ],
              UP,
            );
          }
          // 3 mm tactile strip lips seal the step down to the brick deck.
          const oStripInner = side * (vCurb + TACTILE_INSET_M);
          const oStripOuter = side * vOuterStart;
          const towardCurb: Vec3 = [-side * f0.rx, 0, -side * f0.rz];
          const towardOuter: Vec3 = [side * f0.rx, 0, side * f0.rz];
          sidewalkAcc.addQuad(
            p(f0, yTop0, oStripInner),
            p(f1, yTop1, oStripInner),
            p(f1, yT1, oStripInner),
            p(f0, yT0, oStripInner),
            tactileEdge,
            [
              [s0, yTop0],
              [s1, yTop1],
              [s1, yT1],
              [s0, yT0],
            ],
            towardCurb,
          );
          sidewalkAcc.addQuad(
            p(f0, yTop0, oStripOuter),
            p(f1, yTop1, oStripOuter),
            p(f1, yT1, oStripOuter),
            p(f0, yT0, oStripOuter),
            tactileEdge,
            [
              [s0, yTop0],
              [s1, yTop1],
              [s1, yT1],
              [s0, yT0],
            ],
            towardOuter,
          );
        } else if (promenade) {
          // ---- Warm granite promenade pavers (西支河 riverside footways) ----
          // 1.5 m x ~0.63 m granite slabs with grouted transverse + centre
          // joints, alternating subtle tonal variation. Emitted straight into
          // the existing brick sidewalk accumulator (same mesh / material; the
          // finer UV scale turns the paver map into subtle granite grain).
          const latA = halfWidth + CURB_TOP_WIDTH_M;
          const latB = halfWidth + sw;
          const latMid = (latA + latB) * 0.5;
          const hasCentreJoint = latB - latA > 0.9;
          const jointW = PROMENADE_JOINT_WIDTH_M;
          const pitch = PROMENADE_PAVER_PITCH_M;
          const segLenS = Math.max(1e-6, s1 - s0);
          const promPt = (sPos: number, latAbs: number): Vec3 => {
            const t = clamp((sPos - s0) / segLenS, 0, 1);
            const x = f0.x + (f1.x - f0.x) * t;
            const z = f0.z + (f1.z - f0.z) * t;
            const rx = f0.rx + (f1.rx - f0.rx) * t;
            const rz = f0.rz + (f1.rz - f0.rz) * t;
            const y = yTop0 + (yTop1 - yTop0) * t;
            const off = side * latAbs;
            return [x + rx * off, y, z + rz * off];
          };
          const emitPromQuad = (sa: number, sb: number, la: number, lb: number, col: RGB): void => {
            sidewalkAcc.addQuad(
              promPt(sa, la),
              promPt(sb, la),
              promPt(sb, lb),
              promPt(sa, lb),
              col,
              [
                [sa * PROMENADE_UV_SCALE, la * PROMENADE_UV_SCALE],
                [sb * PROMENADE_UV_SCALE, la * PROMENADE_UV_SCALE],
                [sb * PROMENADE_UV_SCALE, lb * PROMENADE_UV_SCALE],
                [sa * PROMENADE_UV_SCALE, lb * PROMENADE_UV_SCALE],
              ],
              UP,
            );
          };
          const breaks: number[] = [s0, s1];
          const g0 = Math.floor((s0 - jointW * 0.5) / pitch);
          const g1 = Math.ceil((s1 + jointW * 0.5) / pitch);
          for (let g = g0; g <= g1; g++) {
            const c = g * pitch;
            const ja = c - jointW * 0.5;
            const jb = c + jointW * 0.5;
            if (ja > s0 + 1e-4 && ja < s1 - 1e-4) breaks.push(ja);
            if (jb > s0 + 1e-4 && jb < s1 - 1e-4) breaks.push(jb);
          }
          breaks.sort((a, b) => a - b);
          let prevBreak = breaks[0]!;
          for (let bi = 1; bi < breaks.length; bi++) {
            const sa = prevBreak;
            const sb = breaks[bi]!;
            prevBreak = sb;
            if (sb - sa < 1e-4) continue;
            const mid = (sa + sb) * 0.5;
            const phase = ((mid % pitch) + pitch) % pitch;
            const inJoint =
              phase <= jointW * 0.5 + 1e-3 || phase >= pitch - jointW * 0.5 - 1e-3;
            if (inJoint) {
              emitPromQuad(sa, sb, latA, latB, PROMENADE_JOINT_TONE);
              continue;
            }
            const slabIdx = Math.floor(mid / pitch);
            const pick = hashPos(slabIdx * 0.731 + side * 2.71, 9.3);
            const baseTone = pick < 0.5 ? PROMENADE_TONE_A : PROMENADE_TONE_B;
            const shade = 0.95 + 0.08 * hashPos(slabIdx * 1.91 - side * 1.37, 4.7);
            const slabTone = rgbScale(baseTone, shade);
            if (hasCentreJoint) {
              const j0 = latMid - jointW * 0.5;
              const j1 = latMid + jointW * 0.5;
              emitPromQuad(sa, sb, latA, j0, slabTone);
              emitPromQuad(sa, sb, j0, j1, PROMENADE_JOINT_TONE);
              emitPromQuad(sa, sb, j1, latB, slabTone);
            } else {
              emitPromQuad(sa, sb, latA, latB, slabTone);
            }
          }
        } else {
          sidewalkAcc.addQuad(
            p(f0, yTop0, oCurbTop),
            p(f1, yTop1, oCurbTop),
            p(f1, yTop1, oOuter),
            p(f0, yTop0, oOuter),
            brick,
            [
              [s0, halfWidth + CURB_TOP_WIDTH_M],
              [s1, halfWidth + CURB_TOP_WIDTH_M],
              [s1, halfWidth + sw],
              [s0, halfWidth + sw],
            ],
            UP,
          );
        }

        // Curb face (vertical, facing the carriageway)
        curbAcc.addQuad(
          p(f0, yBot0, oEdge),
          p(f1, yBot1, oEdge),
          p(f1, yTop1, oEdge),
          p(f0, yTop0, oEdge),
          granite,
          [
            [s0, yBot0],
            [s1, yBot1],
            [s1, yTop1],
            [s0, yTop0],
          ],
          inward,
        );

        // Sidewalk outer face (prevents seams where blocks sit slightly lower)
        curbAcc.addQuad(
          p(f0, yBot0, oOuter),
          p(f1, yBot1, oOuter),
          p(f1, yTop1, oOuter),
          p(f0, yTop0, oOuter),
          granite,
          [
            [s0, yBot0],
            [s1, yBot1],
            [s1, yTop1],
            [s0, yTop0],
          ],
          outward,
        );
      }
    }

    // End caps: close the full-height sidewalk slab cross-section at each kept
    // strip end so cut ends never show an open seam against the corner-return
    // paving or the underlying ground.
    for (const side of [-1, 1] as const) {
      for (const end of [
        { s: interval.minS, dir: -1 },
        { s: interval.maxS, dir: 1 },
      ] as const) {
        const f = sampleAt(end.s);
        const yTop = f.y + CURB_HEIGHT_M;
        const yBot = f.y - 0.08;
        const oEdge = side * halfWidth;
        const oOuter = side * (halfWidth + sw);
        const p0: Vec3 = [f.x + f.rx * oEdge, yBot, f.z + f.rz * oEdge];
        const p1: Vec3 = [f.x + f.rx * oOuter, yBot, f.z + f.rz * oOuter];
        const p2: Vec3 = [f.x + f.rx * oOuter, yTop, f.z + f.rz * oOuter];
        const p3: Vec3 = [f.x + f.rx * oEdge, yTop, f.z + f.rz * oEdge];
        const normal: Vec3 = [f.tx * end.dir, 0, f.tz * end.dir];
        curbAcc.addQuad(
          p0,
          p1,
          p2,
          p3,
          granite,
          [
            [oEdge, yBot],
            [oOuter, yBot],
            [oOuter, yTop],
            [oEdge, yTop],
          ],
          normal,
        );
      }
    }

    // Curb edges for physics (soft bump impulses): only along the kept strip,
    // with height scaling down the flush ramps. Uses the original (un-split)
    // station list so ramp carving leaves the physics contract unchanged.
    for (let i = 0; i < edgeStations.length - 1; i++) {
      const s0 = edgeStations[i]!;
      const s1 = edgeStations[i + 1]!;
      if (s1 - s0 < 1e-4) continue;
      const h = CURB_HEIGHT_M * curbHeightFactor((s0 + s1) * 0.5);
      if (h <= 0.01) continue;
      const f0 = sampleAt(s0);
      const f1 = sampleAt(s1);
      for (const side of [-1, 1] as const) {
        const o = side * halfWidth;
        curbEdges.push({
          ax: f0.x + f0.rx * o,
          az: f0.z + f0.rz * o,
          bx: f1.x + f1.rx * o,
          bz: f1.z + f1.rz * o,
          height: side === 1 ? h : -h,
        });
      }
    }
  }
  return meters;
}

/**
 * 地下 / 隧道道路走廊的地表铺装盖板（tunnel corridor cap）。
 *
 * 现行 IR 里 `tunnel: true, layer: -1` 的 6 条无名地下支路（rd_0023 / rd_0024
 * 等，均为沿河路下方的下穿通道）不渲染路面，但街区多边形在生成时已为它们让出
 * 了地表走廊 —— 两者之间留下一条 15–18 m 宽的裸缝，航拍透过缝看到 -3.8 m 处的
 * 深色基底（Shot 14 湖陵三路桥头西北侧的深色三角块即 rd_0023 的走廊）。
 *
 * 本函数沿隧道走廊铺一条砖砌地表盖板，把裸缝封成干净的铺装带：
 *   - 半宽 = 车行道半宽 + max(人行道宽, 3) + 1.5 m（覆盖街区让出的走廊余量）；
 *   - 顶面 +0.145 m（介于街区地面 0.14 与人行道 / 绿化步道 0.15 之间，零共面闪烁）；
 *   - 横向分 16 带分别截断：落入任意地表道路车行道（半宽 + 0.25 m）或路口沥青
 *     多边形的区段被裁掉（盖板边缘可伸到对方路缘 / 人行道 0.15 m 顶面之下而被
 *     自然遮住，绝不压盖沥青路面）；与既有路并行 / 贴边的带不会连累其它带，
 *     保证走廊封满无残留暗缝；
 *   - 写入既有砖砌人行道批次（sidewalkAcc），不新增材质桶 / draw call。
 */
function appendTunnelCorridorCaps(
  tunnels: ReadonlyArray<{ road: RoadRecord; deck: DeckSample }>,
  surfaceDecks: ReadonlyArray<DeckSample>,
  intersections: readonly IntersectionRecord[],
  prepared: Map<IntersectionRecord, PreparedIntersection>,
  sidewalkAcc: GeoAccumulator,
): void {
  if (tunnels.length === 0 || surfaceDecks.length === 0) return;
  const TUNNEL_CAP_LIFT_M = 0.145;
  const CAP_EDGE_EXTRA_M = 1.5;
  const CAP_SAMPLE_STEP_M = 1.0;
  const CAP_CUT_MARGIN_M = 0.35;
  const CAP_QUAD_STEP_M = 4.0;
  /** Lateral bands the corridor cap is split into (cut independently). */
  const CAP_BANDS = 16;
  const brick: RGB = [1, 1, 1];

  // 地表道路车行道走廊（中心线折线 + 车行道半宽 + 包围盒 + 空间索引）。盖板只压到车行道边
  // 缘为止：对方道路的路缘石 / 人行道顶面 (0.15 m) 高于盖板 (0.145 m)，盖板边缘
  // 伸入其下即被自然遮住（无缝且零共面），不会压盖沥青路面。
  const corridors = surfaceDecks.map((deck) => {
    const pts: PlanarPoint[] = deck.frames.map((f): PlanarPoint => [f.x, f.z]);
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i]!;
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minZ) minZ = p[1];
      if (p[1] > maxZ) maxZ = p[1];
    }
    const reach = deck.halfWidth + 0.25;
    return {
      idx: buildPolylineIndex(pts),
      reach,
      minX: minX - reach,
      maxX: maxX + reach,
      minZ: minZ - reach,
      maxZ: maxZ + reach,
    };
  });

  // 路口沥青多边形（含包围盒 + 索引）：盖板不得压盖路口面层。
  const junctionRings: Array<{
    ring: PlanarPoint[];
    idx: PolylineIndex;
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
  }> = [];
  for (const inter of intersections) {
    const prep = prepared.get(inter);
    if (!prep) continue;
    junctionRings.push({
      ring: prep.ring,
      idx: prep.ringIndex,
      minX: prep.minX - 0.4,
      maxX: prep.maxX + 0.4,
      minZ: prep.minZ - 0.4,
      maxZ: prep.maxZ + 0.4,
    });
  }

  for (const { road, deck } of tunnels) {
    const spec = profileSpecForRoad(road);
    const capHalf = deck.halfWidth + Math.max(spec.sidewalkWidth, 3) + CAP_EDGE_EXTRA_M;
    const totalLength = deck.totalLength;
    if (!(totalLength > 1)) continue;

    // 判定（已缓存的测站）(s, 横向偏移 lat) 是否落入任意地表道路车行道 / 路口面层。
    const blockedAtStation = (
      f: RibbonFrame & { y: number },
      lat: number,
    ): boolean => {
      const x = f.x + f.rx * lat;
      const z = f.z + f.rz * lat;
      for (let c = 0; c < corridors.length; c += 1) {
        const corridor = corridors[c]!;
        if (x < corridor.minX || x > corridor.maxX || z < corridor.minZ || z > corridor.maxZ) continue;
        if (polylineWithin(corridor.idx, x, z, corridor.reach)) return true;
      }
      for (let j = 0; j < junctionRings.length; j += 1) {
        const jr = junctionRings[j]!;
        if (x < jr.minX || x > jr.maxX || z < jr.minZ || z > jr.maxZ) continue;
        if (pointInRing(x, z, jr.ring)) return true;
        if (polylineWithin(jr.idx, x, z, 0.35)) return true;
      }
      return false;
    };

    const steps = Math.max(1, Math.ceil(totalLength / CAP_SAMPLE_STEP_M));
    const bandWidth = (2 * capHalf) / CAP_BANDS;

    // 横向分带分别截断：横穿道路走廊整段截断；与既有路并行 / 贴边的带只截该带，
    // 其余带照常铺满，不会因为一条带被挡而把整个断面切掉。
    for (let band = 0; band < CAP_BANDS; band += 1) {
      const latA = -capHalf + bandWidth * band;
      const latB = latA + bandWidth;
      const latEdgeA = latA + Math.min(0.2, bandWidth * 0.25);
      const latEdgeB = latB - Math.min(0.2, bandWidth * 0.25);
      const latMid = (latA + latB) * 0.5;
      const bandBlocked = (s: number): boolean => {
        const f = sampleStation(deck.frames, deck.ys, s);
        return (
          blockedAtStation(f, latEdgeA) ||
          blockedAtStation(f, latMid) ||
          blockedAtStation(f, latEdgeB)
        );
      };

      const cuts: SInterval[] = [];
      let cutStart: number | null = null;
      for (let i = 0; i <= steps; i += 1) {
        const s = (totalLength * i) / steps;
        const blocked = bandBlocked(s);
        if (blocked && cutStart === null) cutStart = s;
        else if (!blocked && cutStart !== null) {
          cuts.push({ minS: cutStart - CAP_CUT_MARGIN_M, maxS: s + CAP_CUT_MARGIN_M });
          cutStart = null;
        }
      }
      if (cutStart !== null) cuts.push({ minS: cutStart - CAP_CUT_MARGIN_M, maxS: totalLength });

      cuts.sort((a, b) => a.minS - b.minS);
      const kept: SInterval[] = [];
      let cursor = 0;
      for (let k = 0; k < cuts.length; k += 1) {
        const lo = Math.max(0, cuts[k]!.minS);
        const hi = Math.min(totalLength, cuts[k]!.maxS);
        if (hi <= cursor) continue;
        if (lo > cursor) kept.push({ minS: cursor, maxS: lo });
        cursor = hi;
      }
      if (cursor < totalLength) kept.push({ minS: cursor, maxS: totalLength });

      for (let k = 0; k < kept.length; k += 1) {
        const interval = kept[k]!;
        if (interval.maxS - interval.minS < 1.0) continue;
        const nSeg = Math.max(1, Math.ceil((interval.maxS - interval.minS) / CAP_QUAD_STEP_M));
        for (let i = 0; i < nSeg; i += 1) {
          const s0 = interval.minS + ((interval.maxS - interval.minS) * i) / nSeg;
          const s1 = interval.minS + ((interval.maxS - interval.minS) * (i + 1)) / nSeg;
          const f0 = sampleStation(deck.frames, deck.ys, s0);
          const f1 = sampleStation(deck.frames, deck.ys, s1);
          const y0 = f0.y + TUNNEL_CAP_LIFT_M;
          const y1 = f1.y + TUNNEL_CAP_LIFT_M;
          sidewalkAcc.addQuad(
            [f0.x + f0.rx * latA, y0, f0.z + f0.rz * latA],
            [f1.x + f1.rx * latA, y1, f1.z + f1.rz * latA],
            [f1.x + f1.rx * latB, y1, f1.z + f1.rz * latB],
            [f0.x + f0.rx * latB, y0, f0.z + f0.rz * latB],
            brick,
            [
              [s0, latA],
              [s1, latA],
              [s1, latB],
              [s0, latB],
            ],
            UP,
          );
        }
      }
    }
  }
}

/**
 * 路口转角人行道补角（corner returns）。
 *
 * 每条带人行道的道路在横穿道路走廊内被截成一段缺口（保留等高路缘石），
 * 缺口内除横穿车行道外的转角地面此前裸露为原始地面（航拍读作深色矩形 /
 * 亮白楔形）。本函数对每对相邻岔路（R 带人行道，O 横穿道路）在 R 的截断
 * 区间内补齐：
 *   - 花岗岩路缘石顶带（[halfWidth, halfWidth + 0.2]）
 *   - 砖砌人行道板（[halfWidth + 0.2, halfWidth + sidewalkWidth]）
 *   - 沿 R 车行道的路缘立面、外侧立面
 *   - 沿 O 车行道边界的竖向路缘石（面向 O 车行道）
 * 相邻两路都有人行道时，转角方块只由道路 id 较小的一方补铺，另一方从
 * `O.halfWidth + O.sidewalkWidth` 起铺，二者在等高铺装线上无缝搭接，零重叠。
 */
function appendSidewalkCornerReturns(
  intersections: readonly IntersectionRecord[],
  roadById: Map<string, RoadRecord>,
  decks: ReadonlyMap<string, DeckSample>,
  sidewalkAcc: GeoAccumulator,
  curbAcc: GeoAccumulator,
  pairCuts: Map<string, Map<string, SInterval[]>>,
  centerlineIdx: Map<string, PolylineIndex>,
): void {
  const granite: RGB = hexToRgb('#ffffff', '#B9B7B1');
  const brick: RGB = [1, 1, 1];
  const EPS = 1e-3;

  for (const inter of intersections) {
    const ids = inter.road_ids ?? [];
    if (ids.length < 2) continue;
    for (const rid of ids) {
      const deck = decks.get(rid);
      if (!deck || deck.frames.length < 2) continue;
      const sw = deck.sidewalkWidth;
      if (sw <= 0.05) continue;
      const halfW = deck.halfWidth;
      const { frames, ys } = deck;
      const sEnd = frames[frames.length - 1]!.s;

      for (const oid of ids) {
        if (oid === rid) continue;
        const other = roadById.get(oid);
        const oDeck = decks.get(oid);
        if (!other || !oDeck || oDeck.frames.length < 2) continue;
        const oIdx = getCenterlineIndex(roadById, centerlineIdx, oid);
        if (!oIdx) continue;
        const oPts = oIdx.pts;
        const oHalf = oDeck.halfWidth;
        const oSw = oDeck.sidewalkWidth > 0.05 ? oDeck.sidewalkWidth : 0;

        // Corridor cut intervals of R against O, shared with buildSidewalkCutRanges
        // (Wave 12 OPT-2: no duplicate 0.5 m scan).
        const cutIntervals = pairCuts.get(rid)?.get(oid) ?? [];
        if (cutIntervals.length === 0) continue;

        // 转角方块只由 id 较小（或对方无侧石）的道路补铺，避免两路铺装共面重叠。
        const coversSquare = oSw <= 0 || rid < oid;
        const lower = coversSquare ? oHalf : oHalf + oSw;
        const wantKerbFace = coversSquare;
        const insideThreshold = lower - EPS;

        /** True when point at (s, lat) is within O's lower reach (strict < threshold). */
        const oInsideAt = (s: number, lat: number): boolean => {
          const st = sampleStation(frames, ys, s);
          return polylineWithin(
            oIdx,
            st.x + st.rx * lat,
            st.z + st.rz * lat,
            insideThreshold,
            true,
          );
        };

        /** Interval within [lo, hi] where dO(s, lat) < lower (O carriageway / 对方补角). */
        const solveBlocked = (lo: number, hi: number, lat: number): { a: number; b: number } | null => {
          const inside = (s: number): boolean => oInsideAt(s, lat);
          const step = 0.4;
          let prevS = lo;
          let prevIn = inside(lo);
          let start: number | null = prevIn ? lo : null;
          let s = lo + step;
          for (;;) {
            const ss = Math.min(s, hi);
            const cur = inside(ss);
            if (cur !== prevIn) {
              let a = prevS;
              let b = ss;
              for (let it = 0; it < 10; it++) {
                const mid = (a + b) * 0.5;
                if (inside(mid) === prevIn) a = mid;
                else b = mid;
              }
              const edge = (a + b) * 0.5;
              if (cur) start = edge;
              else if (start !== null) return { a: start, b: edge };
            }
            prevS = ss;
            prevIn = cur;
            if (ss >= hi) break;
            s += step;
          }
          if (start !== null) return { a: start, b: hi };
          return null;
        };

        type RowStrip = { a: number; b: number; key: 'full' | 'start' | 'end' };
        const splitRow = (lo: number, hi: number, blocked: { a: number; b: number } | null): RowStrip[] => {
          if (!blocked) return [{ a: lo, b: hi, key: 'full' }];
          const out: RowStrip[] = [];
          if (blocked.a - lo > 0.12) out.push({ a: lo, b: blocked.a, key: 'start' });
          if (hi - blocked.b > 0.12) out.push({ a: blocked.b, b: hi, key: 'end' });
          return out;
        };

        const P = (s: number, lat: number, dy: number): Vec3 => {
          const st = sampleStation(frames, ys, s);
          return [st.x + st.rx * lat, st.y + dy, st.z + st.rz * lat];
        };
        const Q = (
          st: RibbonFrame & { y: number },
          lat: number,
          dy: number,
        ): Vec3 => [st.x + st.rx * lat, st.y + dy, st.z + st.rz * lat];

        for (const side of [-1, 1] as const) {
          const latC = side * halfW;
          const latT = side * (halfW + CURB_TOP_WIDTH_M);
          const latO = side * (halfW + sw);
          const topFrac = CURB_TOP_WIDTH_M / sw;

          for (const cut of cutIntervals) {
            const lo = cut.minS;
            const hi = cut.maxS;
            if (hi - lo < 0.25) continue;
            const blockedC = solveBlocked(lo, hi, latC);
            const blockedO = solveBlocked(lo, hi, latO);
            const stripsC = splitRow(lo, hi, blockedC);
            const stripsO = splitRow(lo, hi, blockedO);

            for (const sc of stripsC) {
              const so = stripsO.find((item) => item.key === sc.key);
              if (!so) continue;
              const steps = Math.max(1, Math.ceil(Math.max(sc.b - sc.a, so.b - so.a) / 1.2));
              for (let k = 0; k < steps; k++) {
                const u0 = k / steps;
                const u1 = (k + 1) / steps;
                const sC0 = sc.a + (sc.b - sc.a) * u0;
                const sC1 = sc.a + (sc.b - sc.a) * u1;
                const sO0 = so.a + (so.b - so.a) * u0;
                const sO1 = so.a + (so.b - so.a) * u1;
                const sT0 = sC0 + (sO0 - sC0) * topFrac;
                const sT1 = sC1 + (sO1 - sC1) * topFrac;
                // Sample each unique station once (was 18 sampleStation calls per quad step).
                const stC0 = sampleStation(frames, ys, sC0);
                const stC1 = sampleStation(frames, ys, sC1);
                const stT0 = sampleStation(frames, ys, sT0);
                const stT1 = sampleStation(frames, ys, sT1);
                const stO0 = sampleStation(frames, ys, sO0);
                const stO1 = sampleStation(frames, ys, sO1);

                // 花岗岩路缘石顶带
                curbAcc.addQuad(
                  Q(stC0, latC, CURB_HEIGHT_M),
                  Q(stC1, latC, CURB_HEIGHT_M),
                  Q(stT1, latT, CURB_HEIGHT_M),
                  Q(stT0, latT, CURB_HEIGHT_M),
                  granite,
                  [
                    [sC0, latC],
                    [sC1, latC],
                    [sT1, latT],
                    [sT0, latT],
                  ],
                  UP,
                );
                // 砖砌人行道板
                sidewalkAcc.addQuad(
                  Q(stT0, latT, CURB_HEIGHT_M),
                  Q(stT1, latT, CURB_HEIGHT_M),
                  Q(stO1, latO, CURB_HEIGHT_M),
                  Q(stO0, latO, CURB_HEIGHT_M),
                  brick,
                  [
                    [sT0, latT],
                    [sT1, latT],
                    [sO1, latO],
                    [sO0, latO],
                  ],
                  UP,
                );

                // 沿 R 车行道的路缘立面（面向车行道）
                const inward: Vec3 = [-side * stC0.rx, 0, -side * stC0.rz];
                curbAcc.addQuad(
                  Q(stC0, latC, -0.08),
                  Q(stC1, latC, -0.08),
                  Q(stC1, latC, CURB_HEIGHT_M),
                  Q(stC0, latC, CURB_HEIGHT_M),
                  granite,
                  [
                    [sC0, -0.08],
                    [sC1, -0.08],
                    [sC1, CURB_HEIGHT_M],
                    [sC0, CURB_HEIGHT_M],
                  ],
                  inward,
                );
                // 人行道外侧立面（面向街区 / 地块）
                const outward: Vec3 = [side * stO0.rx, 0, side * stO0.rz];
                curbAcc.addQuad(
                  Q(stO0, latO, -0.08),
                  Q(stO1, latO, -0.08),
                  Q(stO1, latO, CURB_HEIGHT_M),
                  Q(stO0, latO, CURB_HEIGHT_M),
                  granite,
                  [
                    [sO0, -0.08],
                    [sO1, -0.08],
                    [sO1, CURB_HEIGHT_M],
                    [sO0, CURB_HEIGHT_M],
                  ],
                  outward,
                );
              }

              // 沿 O 车行道边界的竖向路缘石（仅当该边界直抵 O 车行道时）
              if (wantKerbFace && sc.key !== 'full') {
                const sCb = sc.key === 'start' ? sc.b : sc.a;
                const sOb = so.key === 'start' ? so.b : so.a;
                const pC0 = P(sCb, latC, -0.08);
                const pO0 = P(sOb, latO, -0.08);
                const pO1 = P(sOb, latO, CURB_HEIGHT_M);
                const pC1 = P(sCb, latC, CURB_HEIGHT_M);
                // Face normal: from the boundary midpoint toward O's centreline.
                const mx = (pC0[0] + pO0[0]) * 0.5;
                const mz = (pC0[2] + pO0[2]) * 0.5;
                let best = Infinity;
                let nx = 0;
                let nz = 0;
                for (let oi = 0; oi < oPts.length - 1; oi++) {
                  const a = oPts[oi]!;
                  const b = oPts[oi + 1]!;
                  const dx = b[0] - a[0];
                  const dz = b[1] - a[1];
                  const l2 = dx * dx + dz * dz;
                  const tproj = l2 > 1e-10 ? clamp(((mx - a[0]) * dx + (mz - a[1]) * dz) / l2, 0, 1) : 0;
                  const qx = a[0] + dx * tproj;
                  const qz = a[1] + dz * tproj;
                  const d = Math.hypot(qx - mx, qz - mz);
                  if (d < best) {
                    best = d;
                    nx = qx - mx;
                    nz = qz - mz;
                  }
                }
                const nl = Math.hypot(nx, nz);
                const faceNormal: Vec3 = nl > 1e-6 ? [nx / nl, 0, nz / nl] : [0, 0, 1];
                curbAcc.addQuad(
                  pC0,
                  pO0,
                  pO1,
                  pC1,
                  granite,
                  [
                    [sCb, latC],
                    [sOb, latO],
                    [sOb, latO],
                    [sCb, latC],
                  ],
                  faceNormal,
                );
              }
            }
          }
        }
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Bridge structures                                                           */
/* -------------------------------------------------------------------------- */

function pointInBridgeLandmarkZone(
  zones: readonly BridgeLandmarkZone[],
  x: number,
  z: number,
): boolean {
  for (let i = 0; i < zones.length; i++) {
    const zone = zones[i]!;
    const dx = x - zone.x;
    const dz = z - zone.z;
    if (dx * dx + dz * dz <= zone.radius * zone.radius) return true;
  }
  return false;
}

function appendBridgeStructure(
  road: RoadRecordExt,
  deck: DeckSample,
  concreteAcc: GeoAccumulator,
  steelAcc: GeoAccumulator,
  colliders: WorldColliderSegment[],
  zones: readonly BridgeLandmarkZone[],
): void {
  for (const span of deck.elevatedSpans) {
    appendBridgeSpan(road, deck, span, concreteAcc, steelAcc, colliders, zones);
  }
}

function appendBridgeSpan(
  road: RoadRecordExt,
  deck: DeckSample,
  span: ElevatedSpan,
  concreteAcc: GeoAccumulator,
  steelAcc: GeoAccumulator,
  colliders: WorldColliderSegment[],
  zones: readonly BridgeLandmarkZone[],
): void {
  const { frames, ys, halfWidth } = deck;
  const n = frames.length;
  const i0 = Math.max(0, span.i0);
  const i1 = Math.min(n - 1, span.i1);
  if (i1 - i0 < 1) return;
  const sidewalkW = deck.sidewalkWidth > 0.05 ? deck.sidewalkWidth : 0.35;
  const outerHalf = halfWidth + sidewalkW;

  const concrete: RGB = hexToRgb('#B8B4AB', '#B8B4AB');
  const concreteDark: RGB = hexToRgb('#94918A', '#94918A');
  const concreteLight: RGB = hexToRgb('#C9C5BC', '#C9C5BC');
  const steel: RGB = hexToRgb('#3E4348', '#3E4348');

  let minDeckY = Infinity;
  let maxDeckY = -Infinity;
  for (let i = i0; i <= i1; i++) {
    const y = ys[i] ?? 0;
    if (y < minDeckY) minDeckY = y;
    if (y > maxDeckY) maxDeckY = y;
  }
  if (!Number.isFinite(minDeckY)) minDeckY = 0;
  if (!Number.isFinite(maxDeckY)) maxDeckY = 0;

  // Segments inside a hero-bridge landmark zone are left to the landmark
  // (stone balustrades, piers, arched girder) to avoid duplicate structures.
  const segmentCovered: boolean[] = new Array(Math.max(0, i1 - i0)).fill(false);
  for (let i = i0; i < i1; i++) {
    const a = frames[i]!;
    const b = frames[i + 1]!;
    segmentCovered[i - i0] =
      pointInBridgeLandmarkZone(zones, (a.x + b.x) * 0.5, (a.z + b.z) * 0.5) ||
      pointInBridgeLandmarkZone(zones, a.x, a.z) ||
      pointInBridgeLandmarkZone(zones, b.x, b.z);
  }

  /* --- Box girder side walls + soffit --- */
  for (let i = i0; i < i1; i++) {
    if (segmentCovered[i - i0]) continue;
    const f0 = frames[i]!;
    const f1 = frames[i + 1]!;
    const y0 = ys[i]!;
    const y1 = ys[i + 1]!;
    for (const side of [-1, 1] as const) {
      const o = side * outerHalf;
      const hint: Vec3 = [side * f0.rx, 0, side * f0.rz];
      concreteAcc.addQuad(
        [f0.x + f0.rx * o, y0 - BRIDGE_GIRDER_DEPTH_M, f0.z + f0.rz * o],
        [f1.x + f1.rx * o, y1 - BRIDGE_GIRDER_DEPTH_M, f1.z + f1.rz * o],
        [f1.x + f1.rx * o, y1 + CURB_HEIGHT_M, f1.z + f1.rz * o],
        [f0.x + f0.rx * o, y0 + CURB_HEIGHT_M, f0.z + f0.rz * o],
        concrete,
        [
          [f0.s, y0 - BRIDGE_GIRDER_DEPTH_M],
          [f1.s, y1 - BRIDGE_GIRDER_DEPTH_M],
          [f1.s, y1 + CURB_HEIGHT_M],
          [f0.s, y0 + CURB_HEIGHT_M],
        ],
        hint,
      );
    }
    // Soffit (underside slab)
    concreteAcc.addQuad(
      [f0.x - f0.rx * outerHalf, y0 - BRIDGE_GIRDER_DEPTH_M, f0.z - f0.rz * outerHalf],
      [f1.x - f1.rx * outerHalf, y1 - BRIDGE_GIRDER_DEPTH_M, f1.z - f1.rz * outerHalf],
      [f1.x + f1.rx * outerHalf, y1 - BRIDGE_GIRDER_DEPTH_M, f1.z + f1.rz * outerHalf],
      [f0.x + f0.rx * outerHalf, y0 - BRIDGE_GIRDER_DEPTH_M, f0.z + f0.rz * outerHalf],
      concreteDark,
      [
        [f0.s, -outerHalf],
        [f1.s, -outerHalf],
        [f1.s, outerHalf],
        [f0.s, outerHalf],
      ],
      DOWN,
    );
  }

  /* --- Abutments at both ends of the elevated sub-span --- */
  const fStart = frames[i0]!;
  const fEnd = frames[i1]!;
  const startFrame: EdgeFrame = {
    ox: fStart.x,
    oz: fStart.z,
    dx: fStart.tx,
    dz: fStart.tz,
    nx: fStart.rx,
    nz: fStart.rz,
    length: 0,
  };
  const endFrame: EdgeFrame = {
    ox: fEnd.x,
    oz: fEnd.z,
    dx: fEnd.tx,
    dz: fEnd.tz,
    nx: fEnd.rx,
    nz: fEnd.rz,
    length: 0,
  };
  // Lowest deck elevation across an abutment footprint — the abutment top
  // must stay buried just under the local road / ramp surface (at the ramp
  // feet the road drops to ground level, so a fixed top would poke through).
  const minDeckYAcross = (sA: number, sB: number): number => {
    const lo = Math.min(sA, sB);
    const hi = Math.max(sA, sB);
    let minY = Infinity;
    for (let k = 0; k <= 8; k++) {
      const y = sampleDeckY(frames, ys, lo + ((hi - lo) * k) / 8);
      if (y < minY) minY = y;
    }
    return Number.isFinite(minY) ? minY : 0;
  };
  if (!pointInBridgeLandmarkZone(zones, fStart.x, fStart.z)) {
    const abutTop = Math.min(0.14, minDeckYAcross(fStart.s - 2.6, fStart.s + 0.25) - 0.03);
    if (abutTop - (-3.2) > 0.05) {
      addFrameBox(concreteAcc, startFrame, -2.6, 0.25, -outerHalf, outerHalf, -3.2, abutTop, concreteDark, {
        skipInner: true,
        skipTop: true,
      });
    }
  }
  if (!pointInBridgeLandmarkZone(zones, fEnd.x, fEnd.z)) {
    const abutTop = Math.min(0.14, minDeckYAcross(fEnd.s - 0.25, fEnd.s + 2.6) - 0.03);
    if (abutTop - (-3.2) > 0.05) {
      addFrameBox(concreteAcc, endFrame, -0.25, 2.6, -outerHalf, outerHalf, -3.2, abutTop, concreteDark, {
        skipInner: true,
        skipTop: true,
      });
    }
  }

  /* --- Double-row circular piers + cap beams --- */
  const spanS0 = fStart.s;
  const spanS1 = fEnd.s;
  const spanLen = Math.max(0, spanS1 - spanS0);
  const pierInset = Math.min(10, spanLen * 0.08);
  const pierStart = spanS0 + pierInset;
  const pierEnd = spanS1 - pierInset;
  const rowCount = Math.max(1, Math.round(Math.max(0, pierEnd - pierStart) / 22));
  const colOffset = Math.max(1.2, halfWidth * 0.42);
  for (let r = 0; r < rowCount; r++) {
    const t = rowCount === 1 ? 0.5 : r / (rowCount - 1);
    const s = pierStart + (pierEnd - pierStart) * t;
    const station = sampleStation(frames, ys, s);
    if (pointInBridgeLandmarkZone(zones, station.x, station.z)) continue;
    const girderTop = station.y - BRIDGE_GIRDER_DEPTH_M;
    if (girderTop < -2.0) continue;
    const capBottom = girderTop - 0.45;
    const colTop = girderTop;
    for (const side of [-1, 1] as const) {
      const cx = station.x + station.rx * (side * colOffset);
      const cz = station.z + station.rz * (side * colOffset);
      if (colTop - BRIDGE_PIER_BOTTOM_Y > 0.3) {
        concreteAcc.addCylinder(cx, cz, BRIDGE_PIER_BOTTOM_Y, colTop, BRIDGE_PIER_RADIUS_M, 12, concrete, false);
      }
    }
    const capFrame: EdgeFrame = {
      ox: station.x,
      oz: station.z,
      dx: station.tx,
      dz: station.tz,
      nx: station.rx,
      nz: station.rz,
      length: 0,
    };
    addFrameBox(
      concreteAcc,
      capFrame,
      -0.7,
      0.7,
      -(colOffset + 1.1),
      colOffset + 1.1,
      capBottom,
      girderTop,
      concreteLight,
      { bottomColor: concreteDark, skipTop: true },
    );
  }

  /* --- Bridge railings: concrete base + steel rails + colliders --- */
  const addSlopedBox = (
    acc: GeoAccumulator,
    i0: number,
    i1: number,
    o0: number,
    o1: number,
    dyB: number,
    dyT: number,
    color: RGB,
    skipBottom = true,
  ): void => {
    const a = frames[i0]!;
    const b = frames[i1]!;
    const ya = ys[i0]!;
    const yb = ys[i1]!;
    const pt = (f: RibbonFrame, deckY: number, o: number, dy: number): Vec3 => [
      f.x + f.rx * o,
      deckY + dy,
      f.z + f.rz * o,
    ];
    const rnx = a.rx;
    const rnz = a.rz;
    // faces at o0 (normal -right) and o1 (normal +right)
    acc.addQuad(
      pt(a, ya, o0, dyB),
      pt(b, yb, o0, dyB),
      pt(b, yb, o0, dyT),
      pt(a, ya, o0, dyT),
      color,
      [
        [a.s, dyB],
        [b.s, dyB],
        [b.s, dyT],
        [a.s, dyT],
      ],
      [-rnx, 0, -rnz],
    );
    acc.addQuad(
      pt(a, ya, o1, dyB),
      pt(b, yb, o1, dyB),
      pt(b, yb, o1, dyT),
      pt(a, ya, o1, dyT),
      color,
      [
        [a.s, dyB],
        [b.s, dyB],
        [b.s, dyT],
        [a.s, dyT],
      ],
      [rnx, 0, rnz],
    );
    // top face
    acc.addQuad(
      pt(a, ya, o0, dyT),
      pt(b, yb, o0, dyT),
      pt(b, yb, o1, dyT),
      pt(a, ya, o1, dyT),
      color,
      [
        [a.s, o0],
        [b.s, o0],
        [b.s, o1],
        [a.s, o1],
      ],
      UP,
    );
    if (!skipBottom) {
      acc.addQuad(
        pt(a, ya, o0, dyB),
        pt(b, yb, o0, dyB),
        pt(b, yb, o1, dyB),
        pt(a, ya, o1, dyB),
        hexToRgb('#94918A', '#94918A') as RGB,
        undefined,
        DOWN,
      );
    }
  };

  const addBoxEndCap = (
    acc: GeoAccumulator,
    index: number,
    o0: number,
    o1: number,
    dyB: number,
    dyT: number,
    color: RGB,
    dirSign: 1 | -1,
  ): void => {
    const f = frames[index]!;
    const y = ys[index]!;
    const pt = (o: number, dy: number): Vec3 => [f.x + f.rx * o, y + dy, f.z + f.rz * o];
    acc.addQuad(
      pt(o0, dyB),
      pt(o1, dyB),
      pt(o1, dyT),
      pt(o0, dyT),
      color,
      [
        [o0, dyB],
        [o1, dyB],
        [o1, dyT],
        [o0, dyT],
      ],
      [dirSign * f.tx, 0, dirSign * f.tz],
    );
  };

  for (const side of [-1, 1] as const) {
    const oCenter = side * (outerHalf - 0.15);
    const baseHalfT = 0.13;
    const baseDyB = CURB_HEIGHT_M - 0.02;
    const baseDyT = CURB_HEIGHT_M + BRIDGE_RAIL_BASE_H;
    const railDyB = baseDyT;
    const railDyT = baseDyT + BRIDGE_RAIL_HEIGHT;

    for (let i = i0; i < i1; i++) {
      if (segmentCovered[i - i0]) continue;
      // concrete railing base
      addSlopedBox(
        concreteAcc,
        i,
        i + 1,
        oCenter - baseHalfT,
        oCenter + baseHalfT,
        baseDyB,
        baseDyT,
        concreteLight,
        true,
      );
      // steel top rail + mid rail
      addSlopedBox(
        steelAcc,
        i,
        i + 1,
        oCenter - 0.045,
        oCenter + 0.045,
        railDyT - 0.08,
        railDyT,
        steel,
        false,
      );
      addSlopedBox(
        steelAcc,
        i,
        i + 1,
        oCenter - 0.032,
        oCenter + 0.032,
        railDyB + 0.42,
        railDyB + 0.5,
        steel,
        false,
      );
      // collider along the railing line
      const fa = frames[i]!;
      const fb = frames[i + 1]!;
      colliders.push({
        ax: fa.x + fa.rx * oCenter,
        az: fa.z + fa.rz * oCenter,
        bx: fb.x + fb.rx * oCenter,
        bz: fb.z + fb.rz * oCenter,
        kind: 'railing',
        height: BRIDGE_RAIL_BASE_H + BRIDGE_RAIL_HEIGHT,
        minY: minDeckY - 0.8,
        maxY: maxDeckY + 3.2,
        id: `bridge-${road.id}-rail-${side < 0 ? 'L' : 'R'}-${i}`,
      });
    }

    // End caps for the base + top rail
    if (!segmentCovered[0]) {
      addBoxEndCap(concreteAcc, i0, oCenter - baseHalfT, oCenter + baseHalfT, baseDyB, baseDyT, concreteLight, -1);
    }
    if (!segmentCovered[i1 - i0 - 1]) {
      addBoxEndCap(concreteAcc, i1, oCenter - baseHalfT, oCenter + baseHalfT, baseDyB, baseDyT, concreteLight, 1);
    }

    // Vertical steel posts at every station
    for (let i = i0; i <= i1; i++) {
      const f = frames[i]!;
      if (pointInBridgeLandmarkZone(zones, f.x, f.z)) continue;
      const y = ys[i]!;
      const postFrame: EdgeFrame = {
        ox: f.x,
        oz: f.z,
        dx: f.tx,
        dz: f.tz,
        nx: f.rx,
        nz: f.rz,
        length: 0,
      };
      addFrameBox(
        steelAcc,
        postFrame,
        -0.04,
        0.04,
        oCenter - 0.04,
        oCenter + 0.04,
        y + railDyB,
        y + railDyT,
        steel,
        { topColor: steel, bottomColor: steel, skipBottom: true },
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Intersections                                                               */
/* -------------------------------------------------------------------------- */

function intersectionPolygon(
  inter: IntersectionRecord,
  roadById: Map<string, RoadRecord>,
): PlanarPoint[] | null {
  const ext = inter as IntersectionRecordExt;
  if (Array.isArray(ext.polygon) && ext.polygon.length >= 3) {
    const clean = sanitizePolyline(ext.polygon);
    if (clean.length >= 3) return clean;
  }
  let maxHalf = 4;
  const ids = inter.road_ids ?? [];
  for (const rid of ids) {
    const road = roadById.get(rid);
    if (road && Number.isFinite(road.width_m) && road.width_m > 0) {
      maxHalf = Math.max(maxHalf, road.width_m * 0.5);
    }
  }
  const px = Number(inter.position?.[0]);
  const pz = Number(inter.position?.[1]);
  if (!Number.isFinite(px) || !Number.isFinite(pz)) return null;
  const radius = clamp(maxHalf * 1.15 + 1.5, 6, 22);
  const segments = 16;
  const ring: PlanarPoint[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    ring.push([px + Math.cos(a) * radius, pz + Math.sin(a) * radius]);
  }
  return ring;
}

/* -------------------------------------------------------------------------- */
/* Traffic paths + elevation curves + road name lookup                         */
/* -------------------------------------------------------------------------- */

const TRAFFIC_ROAD_CLASSES: ReadonlySet<RoadClass> = new Set<RoadClass>([
  'trunk',
  'primary',
  'secondary',
  'tertiary',
]);

function projectPointToPolyline(px: number, pz: number, pts: readonly PlanarPoint[]): number {
  let best = Infinity;
  let bestS = 0;
  let acc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len2 = dx * dx + dz * dz;
    const len = Math.sqrt(len2);
    let t = 0;
    if (len2 > 1e-12) {
      t = clamp(((px - a[0]) * dx + (pz - a[1]) * dz) / len2, 0, 1);
    }
    const cx = a[0] + dx * t;
    const cz = a[1] + dz * t;
    const d = Math.hypot(px - cx, pz - cz);
    if (d < best) {
      best = d;
      bestS = acc + len * t;
    }
    acc += len;
  }
  return bestS;
}

function buildTrafficPaths(
  roads: RoadRecord[],
  intersections: IntersectionRecord[],
  decks: Map<string, DeckSample>,
): TrafficPath[] {
  interface RoadPick {
    road: RoadRecord;
    pts: PlanarPoint[];
  }
  const picks: RoadPick[] = [];
  for (const road of roads) {
    const pts = sanitizePolyline(road.centerline);
    if (pts.length < 2) continue;
    if (TRAFFIC_ROAD_CLASSES.has(road.road_class)) picks.push({ road, pts });
  }
  if (picks.length === 0) {
    for (const road of roads) {
      if (!['unclassified', 'residential', 'living_street'].includes(road.road_class)) continue;
      const pts = sanitizePolyline(road.centerline);
      if (pts.length >= 2 && road.length_m >= 35) picks.push({ road, pts });
    }
  }

  const interByRoad = new Map<string, IntersectionRecord[]>();
  for (const inter of intersections) {
    for (const rid of inter.road_ids ?? []) {
      const list = interByRoad.get(rid);
      if (list) list.push(inter);
      else interByRoad.set(rid, [inter]);
    }
  }

  const paths: TrafficPath[] = [];
  for (const { road, pts } of picks) {
    const spec = profileSpecFor(road.profile_id);
    const deck = decks.get(road.id);
    const length = deck ? deck.totalLength : polylineArcLengths(pts)[pts.length - 1] ?? road.length_m;
    if (length < 18) continue;

    const interList = interByRoad.get(road.id) ?? [];
    const seenS: number[] = [];
    const intersectionsDef: Array<{ s: number; radius: number; factor: number }> = [];
    for (const inter of interList) {
      const px = inter.position?.[0];
      const pz = inter.position?.[1];
      if (!Number.isFinite(px) || !Number.isFinite(pz)) continue;
      const s = projectPointToPolyline(px, pz, pts);
      if (seenS.some((existing) => Math.abs(existing - s) < 3)) continue;
      seenS.push(s);
      intersectionsDef.push({ s, radius: 14, factor: 0.45 });
    }
    intersectionsDef.sort((a, b) => a.s - b.s);

    const lanes =
      road.lanes !== null && road.lanes !== undefined && Number.isFinite(road.lanes)
        ? Math.max(2, Math.round(road.lanes))
        : spec.laneCount;

    paths.push({
      id: road.id,
      name: road.name ?? undefined,
      points: pts.map((p): PlanarPoint => [p[0], p[1]]),
      lanes,
      laneWidth: spec.laneWidth,
      speedLimit: spec.speedLimit,
      intersections: intersectionsDef,
      closed: false,
    });
  }
  return paths;
}

interface RoadNameSegment {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  halfWidth: number;
  name: string;
  roadId: string;
}

/**
 * 最近道路名称查询（带“当前道路”滞回）。
 *
 * 候选路段按「超出车行道边缘的距离」`max(0, d - halfWidth)` 排序（而不是裸
 * 中心线距离）：在路口横穿时，横穿支路的中心线正好从骑行者脚下穿过（d→0），
 * 而骑行者其实仍在本路车行道内（4 车道在最右车道中心骑行，距中心线 ≈ 5.6 m，
 * 仍在 7.5 m 半宽内）—— 裸中心线距离比较会在这段 ~10 m 的横穿窗口里把路名
 * 翻到支路再翻回（路口路名闪烁）。改用「越界距离」后，只要骑行者在当前道路
 * 车行道内（得分 0），当前道路就不会被任何横穿道路胜过；再叠加 2.5 m 滞回
 * （当前道路得分 ≤ 最佳得分 + 2.5 m 时保持当前路名），直到真正拐入另一条街、
 * 驶出当前车行道边缘 2.5 m 以上才切换。函数签名 `(x, z) => string` 与所有
 * 既有调用方保持 100% 兼容。
 */
function buildRoadNameLookup(roads: RoadRecord[]): (x: number, z: number) => string {
  const segments: RoadNameSegment[] = [];
  for (const road of roads) {
    const name = (road.name ?? '').trim();
    if (!name) continue;
    const pts = sanitizePolyline(road.centerline);
    const halfWidth = clamp(Number.isFinite(road.width_m) ? road.width_m * 0.5 : 6, 2, 30);
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      segments.push({ ax: a[0], az: a[1], bx: b[0], bz: b[1], halfWidth, name, roadId: road.id });
    }
  }
  /** Current-road hysteresis (metres beyond the carriageway edge). */
  const ROAD_NAME_HYSTERESIS_M = 2.5;
  let currentRoadId = '';
  return (x: number, z: number): string => {
    let bestScore = Infinity;
    let bestName = '';
    let bestId = '';
    let currentScore = Infinity;
    let currentName = '';
    for (const seg of segments) {
      const dx = seg.bx - seg.ax;
      const dz = seg.bz - seg.az;
      const len2 = dx * dx + dz * dz;
      let t = 0;
      if (len2 > 1e-12) {
        t = ((x - seg.ax) * dx + (z - seg.az) * dz) / len2;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
      }
      const d = Math.hypot(x - (seg.ax + dx * t), z - (seg.az + dz * t));
      const reach = seg.halfWidth + 4.0;
      if (d > reach) continue;
      const score = Math.max(0, d - seg.halfWidth);
      if (score < bestScore) {
        bestScore = score;
        bestName = seg.name;
        bestId = seg.roadId;
      }
      if (seg.roadId === currentRoadId && score < currentScore) {
        currentScore = score;
        currentName = seg.name;
      }
    }
    if (currentName && currentScore <= bestScore + ROAD_NAME_HYSTERESIS_M) {
      return currentName;
    }
    currentRoadId = bestName ? bestId : '';
    return bestName;
  };
}

/* -------------------------------------------------------------------------- */
/* Materials                                                                   */
/* -------------------------------------------------------------------------- */

function createAsphaltRibbonMaterial(
  pbrLib: PbrLibrary | null | undefined,
  spec: ProfileSpec,
  representativeWidth: number,
  fog: FogUniforms | null | undefined,
  name: string,
  overrides?: Partial<RoadMaterialOptions>,
): THREE.MeshStandardMaterial {
  const options: RoadMaterialOptions = {
    width: representativeWidth,
    acrossMode: 'normalized',
    lanesPerSide: spec.lanesPerSide,
    bikeLaneWidth: spec.bikeLaneWidth,
    doubleYellow: spec.doubleYellow,
    dashedLaneLines: spec.dashedLanes,
    // Zebra crossings are emitted as geometry (crisp at any distance): the
    // shader's analytic periodic crossing is disabled — it eroded into
    // dotted confetti at grazing angles and duplicated junction crossings.
    crosswalks: false,
    crosswalkPeriod: 0,
    crosswalkOffset: spec.crosswalkOffset,
    textureScaleMeters: 4,
    // Calmer asphalt: no dark rectangular repair patches / tar cracks
    // (patchStrength 0) — clean medium urban slate with texture grain only.
    wear: 0.26,
    patchStrength: 0,
    roughness: 0.92,
    envMapIntensity: 0.8,
    name,
    fogUniforms: fog ?? pbrLib?.fogUniforms ?? getDefaultFogUniforms(),
    ...overrides,
  };
  if (pbrLib) options.textures = pbrLib.getTextures('asphalt');
  return createRoadMaterial(options);
}

/**
 * 路口沥青面层：与车行道 ribbon 共用同一套世界空间道路着色器（4 m 纹理尺度、
 * 同磨损 / 修补 / 骨料噪点），使路口与相邻路面色调无缝一致，不再呈现“暗斑”。
 * 标线全部关闭（路口只铺沥青底，标线由 ribbon 裁剪 + 几何斑马线提供）。
 */
function createIntersectionMaterial(
  pbrLib: PbrLibrary | null | undefined,
  fog: FogUniforms | null | undefined,
): THREE.MeshStandardMaterial {
  const options: RoadMaterialOptions = {
    width: 4,
    acrossMode: 'centered-meters',
    lanesPerSide: 1,
    bikeLaneWidth: 0,
    doubleYellow: false,
    dashedLaneLines: false,
    crosswalks: false,
    crosswalkPeriod: 0,
    textureScaleMeters: 4,
    wear: 0.26,
    patchStrength: 0,
    roughness: 0.92,
    envMapIntensity: 0.8,
    polygonOffset: true,
    name: 'road-intersections-asphalt',
    fogUniforms: fog ?? pbrLib?.fogUniforms ?? getDefaultFogUniforms(),
  };
  if (pbrLib) options.textures = pbrLib.getTextures('asphalt');
  const material = createRoadMaterial(options);
  // 路口多边形的 uv 是世界坐标（x, z，单位米），而道路着色器把 uv.y 当横断面坐标 t：
  // 直接把 roadLateral 归零，避免路缘排水沟压暗项（roadGutter）在整块路口上误触发，
  // 让路口与带状面层共用完全一致的世界空间沥青色调（仅去掉标线）。
  const roadPatch = material.onBeforeCompile;
  const baseKey = material.customProgramCacheKey ? material.customProgramCacheKey.call(material) : '';
  material.onBeforeCompile = (shader, renderer) => {
    roadPatch.call(material, shader, renderer);
    shader.fragmentShader = shader.fragmentShader.replace(
      'float roadAbsLat = abs( roadLateral );',
      'roadLateral = 0.0;\n\t\tfloat roadAbsLat = abs( roadLateral );',
    );
    // Wave 8: junction fill ran ~5 sRGB luma brighter than the flanking
    // foreground carriageway (Shot 08 QA-7 P2c: 96.9 vs 85.5–92) because the
    // zeroed lateral coordinate also sheds the ribbon's wheel-track polish
    // darkening. A gentle 0.88 tone factor blends the junction patch into the
    // sunlit slate asphalt band without touching any road ribbon.
    shader.fragmentShader = shader.fragmentShader.replace(
      'diffuseColor.rgb *= roadTone * roadTint;',
      'diffuseColor.rgb *= roadTone * roadTint * 0.88;',
    );
  };
  material.customProgramCacheKey = () => `${baseKey}::junction-flat-v2`;
  return material;
}

/* -------------------------------------------------------------------------- */
/* Procedural street-surface textures (Canvas / DataTexture-free fallback)     */
/* -------------------------------------------------------------------------- */

interface ProceduralSurfaceTextures {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  owned: THREE.Texture[];
}

/** Small deterministic integer hash -> 0..1 (avoids string allocation per px). */
function hashCell(ix: number, iy: number, seed: number): number {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + Math.imul(seed | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function wrapMod(v: number, m: number): number {
  return ((v % m) + m) % m;
}

function rangeSmoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 === edge0) return x < edge0 ? 0 : 1;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Seamless (periodic) bilinear value noise on an integer lattice. */
function tileValueNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period;
  const y = v * period;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const x0 = wrapMod(ix, period);
  const x1 = wrapMod(ix + 1, period);
  const y0 = wrapMod(iy, period);
  const y1 = wrapMod(iy + 1, period);
  const a = hashCell(x0, y0, seed);
  const b = hashCell(x1, y0, seed);
  const c = hashCell(x0, y1, seed);
  const d = hashCell(x1, y1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function tileFbm(u: number, v: number, basePeriod: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let period = basePeriod;
  for (let i = 0; i < octaves; i++) {
    sum += tileValueNoise(u, v, period, seed + i * 17) * amp;
    norm += amp;
    amp *= 0.5;
    period *= 2;
  }
  return sum / norm;
}

interface Canvas2D {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

function makeCanvas(width: number, height: number): Canvas2D | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  return { canvas, ctx };
}

function makeRepeatingTexture(
  canvas: HTMLCanvasElement,
  colorSpace: THREE.ColorSpace,
  repeatMeters: number,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = colorSpace;
  tex.anisotropy = 8;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.repeat.set(1 / repeatMeters, 1 / repeatMeters);
  tex.needsUpdate = true;
  return tex;
}

/**
 * 512×512 seamless county-town sidewalk paver texture: interlocking
 * grey/warm-beige concrete bricks in running bond, recessed mortar joints,
 * per-brick tonal variation and dirt weathering. Also derives matching bump
 * and roughness maps. One tile covers 1.6 m (bricks 0.4 × 0.2 m).
 */
function createSidewalkTextures(): ProceduralSurfaceTextures | null {
  const size = 512;
  const diffuse = makeCanvas(size, size);
  const bump = makeCanvas(size, size);
  const rough = makeCanvas(size, size);
  if (!diffuse || !bump || !rough) return null;
  const dImg = diffuse.ctx.createImageData(size, size);
  const bImg = bump.ctx.createImageData(size, size);
  const rImg = rough.ctx.createImageData(size, size);
  const d = dImg.data;
  const b = bImg.data;
  const r = rImg.data;
  const cols = 4;
  const rows = 8;

  for (let py = 0; py < size; py++) {
    const v = (py + 0.5) / size;
    for (let px = 0; px < size; px++) {
      const u = (px + 0.5) / size;
      const rowF = v * rows;
      const row = Math.min(rows - 1, Math.floor(rowF));
      const fy = rowF - row;
      const offset = (row % 2) * 0.5;
      const colF = u * cols + offset;
      const colRaw = Math.floor(colF);
      const col = wrapMod(colRaw, cols);
      const fx = colF - colRaw;
      const edgeX = Math.min(fx, 1 - fx) * (size / cols);
      const edgeY = Math.min(fy, 1 - fy) * (size / rows);
      const edgePx = Math.min(edgeX, edgeY);
      const joint = 1 - rangeSmoothstep(1.1, 2.6, edgePx);
      const edgeFade = 1 - rangeSmoothstep(2.4, 8.0, edgePx);
      const brickHash = hashCell(col, row, 3);
      const brickHash2 = hashCell(col, row, 17);
      const grain = (hashCell(px, py, 41) - 0.5) * 2;
      // Seamless dirt / weathering fields.
      const dirtLow = tileFbm(u, v, 3, 3, 7);
      const dirtFine = tileFbm(u, v, 12, 2, 29);
      const grime =
        rangeSmoothstep(0.5, 0.86, dirtLow) * 0.16 + rangeSmoothstep(0.45, 0.9, dirtFine) * 0.05;
      const dirtMul = (1 - grime) * (1 - edgeFade * 0.12);

      // Brick base: cool grey -> warm beige county-town pavers.
      const warm = brickHash2;
      const baseR = 166 + warm * 30;
      const baseG = 164 + warm * 20;
      const baseB = 158 + warm * 6;
      const tone = 0.84 + brickHash * 0.16;
      let br = (baseR * tone + grain * 5.5) * dirtMul;
      let bg = (baseG * tone + grain * 5.5) * dirtMul;
      let bb = (baseB * tone + grain * 4.5) * dirtMul;

      // Recessed mortar / joint dirt.
      const mortarShade = 0.84 + brickHash * 0.08;
      const mr = (106 + grain * 5) * mortarShade;
      const mg = (102 + grain * 5) * mortarShade;
      const mb = (94 + grain * 4) * mortarShade;
      br += (mr - br) * joint;
      bg += (mg - bg) * joint;
      bb += (mb - bb) * joint;

      const o = (py * size + px) * 4;
      d[o] = br;
      d[o + 1] = bg;
      d[o + 2] = bb;
      d[o + 3] = 255;

      // Height / bump: brick faces proud, edges beveled, joints recessed.
      const brickH =
        0.8 - edgeFade * 0.34 + (brickHash - 0.5) * 0.08 + grain * 0.035 + (dirtFine - 0.5) * 0.06;
      const mortarH = 0.14 + grain * 0.03;
      const h = Math.max(0, Math.min(1, brickH + (mortarH - brickH) * joint));
      const hb = h * 255;
      b[o] = hb;
      b[o + 1] = hb;
      b[o + 2] = hb;
      b[o + 3] = 255;

      // Roughness: glazed worn bricks slightly smoother, joints very rough.
      const brickRough = 0.78 + brickHash2 * 0.1 + grime * 0.28 + grain * 0.02;
      const mortarRough = 0.95 + grain * 0.02;
      const ro = Math.max(0, Math.min(1, brickRough + (mortarRough - brickRough) * joint));
      const rb = ro * 255;
      r[o] = rb;
      r[o + 1] = rb;
      r[o + 2] = rb;
      r[o + 3] = 255;
    }
  }

  diffuse.ctx.putImageData(dImg, 0, 0);
  bump.ctx.putImageData(bImg, 0, 0);
  rough.ctx.putImageData(rImg, 0, 0);

  const tileMeters = 1.6;
  const map = makeRepeatingTexture(diffuse.canvas, THREE.SRGBColorSpace, tileMeters);
  const bumpMap = makeRepeatingTexture(bump.canvas, THREE.NoColorSpace, tileMeters);
  const roughnessMap = makeRepeatingTexture(rough.canvas, THREE.NoColorSpace, tileMeters);
  return { map, bumpMap, roughnessMap, owned: [map, bumpMap, roughnessMap] };
}

/**
 * Granite curb stone tile: two alternating 1.2 m blocks (light / mid granite
 * tonal lift) separated by crisp dark mortar joint seams every 1.2 m along U
 * (road `s` UV axis) + speckled granite diffuse/bump/roughness. The texture
 * tile spans 2.4 m (`CURB_TILE_PERIOD_M`) so every kerb citywide picks up a
 * block-joint rhythm with zero extra geometry.
 */
function createCurbTextures(): ProceduralSurfaceTextures | null {
  const size = 256;
  const half = size / 2;
  const diffuse = makeCanvas(size, size);
  const bump = makeCanvas(size, size);
  const rough = makeCanvas(size, size);
  if (!diffuse || !bump || !rough) return null;
  const dImg = diffuse.ctx.createImageData(size, size);
  const bImg = bump.ctx.createImageData(size, size);
  const rImg = rough.ctx.createImageData(size, size);
  const d = dImg.data;
  const b = bImg.data;
  const r = rImg.data;

  for (let py = 0; py < size; py++) {
    const v = (py + 0.5) / size;
    for (let px = 0; px < size; px++) {
      const u = (px + 0.5) / size;
      // Seams sit at u = 0 (tile wrap) and u = 0.5 -> every 1.2 m.
      const pxInBlock = px < half ? px : px - half;
      const distToSeam = Math.min(pxInBlock + 0.5, half - (pxInBlock + 0.5));
      const seam = 1 - rangeSmoothstep(1.6, 3.4, distToSeam);
      // Alternate light / mid granite block tone across the two 1.2 m blocks.
      const blockTone = px < half ? 1.0 : 0.9;
      const blockWarm = px < half ? 0 : 1;
      const n1 = tileFbm(u, v, 4, 3, 13);
      const n2 = tileFbm(u, v, 16, 2, 31);
      const speck = hashCell(px, py, 53);
      let base = (172 + (n1 - 0.5) * 26 + (n2 - 0.5) * 14) * blockTone;
      if (speck > 0.945) base -= 34 + (speck - 0.945) * 400;
      else if (speck < 0.035) base += 20 * blockTone;
      const grime = rangeSmoothstep(0.55, 0.9, tileFbm(u, v, 3, 2, 71)) * 0.12;
      const tone = base * (1 - grime);
      const baseR = tone;
      const baseG = tone * (0.995 - blockWarm * 0.004);
      const baseB = tone * (0.965 - blockWarm * 0.015);
      let rr = baseR;
      let gg = baseG;
      let bb = baseB;
      const seamTone = 84 + (n2 - 0.5) * 14;
      rr += (seamTone - rr) * seam;
      gg += (seamTone * 0.98 - gg) * seam;
      bb += (seamTone * 0.93 - bb) * seam;

      const o = (py * size + px) * 4;
      d[o] = rr;
      d[o + 1] = gg;
      d[o + 2] = bb;
      d[o + 3] = 255;

      const graniteH = 0.68 + (n2 - 0.5) * 0.2 - (speck > 0.945 ? 0.15 : 0);
      const seamH = 0.12;
      const hb = Math.max(0, Math.min(1, graniteH + (seamH - graniteH) * seam)) * 255;
      b[o] = hb;
      b[o + 1] = hb;
      b[o + 2] = hb;
      b[o + 3] = 255;

      const graniteRough = 0.82 + (n1 - 0.5) * 0.12;
      const seamRough = 0.96;
      const rb = Math.max(0, Math.min(1, graniteRough + (seamRough - graniteRough) * seam)) * 255;
      r[o] = rb;
      r[o + 1] = rb;
      r[o + 2] = rb;
      r[o + 3] = 255;
    }
  }

  diffuse.ctx.putImageData(dImg, 0, 0);
  bump.ctx.putImageData(bImg, 0, 0);
  rough.ctx.putImageData(rImg, 0, 0);

  const map = makeRepeatingTexture(diffuse.canvas, THREE.SRGBColorSpace, CURB_TILE_PERIOD_M);
  const bumpMap = makeRepeatingTexture(bump.canvas, THREE.NoColorSpace, CURB_TILE_PERIOD_M);
  const roughnessMap = makeRepeatingTexture(rough.canvas, THREE.NoColorSpace, CURB_TILE_PERIOD_M);
  return { map, bumpMap, roughnessMap, owned: [map, bumpMap, roughnessMap] };
}

/**
 * 512×512 cast-iron detail atlas (flipY = false, clamp):
 *  - top-left  [u 0..0.5, v 0..0.25]: storm drain grate (slotted 雨水箅子)
 *  - top-right circle centered (0.75, 0.25) r≈0.234: cast-iron manhole cover
 */
function createCastIronAtlasTexture(): { map: THREE.CanvasTexture; owned: THREE.Texture[] } | null {
  const size = 512;
  const created = makeCanvas(size, size);
  if (!created) return null;
  const { canvas, ctx } = created;
  const rng = mulberry32(0x5eed1234);

  ctx.fillStyle = '#232527';
  ctx.fillRect(0, 0, size, size);

  // --- Storm drain grate (x 0..256, y 0..128) ---
  ctx.fillStyle = '#3b3f44';
  ctx.fillRect(0, 0, 256, 128);
  ctx.strokeStyle = '#4b5056';
  ctx.lineWidth = 6;
  ctx.strokeRect(4, 4, 248, 120);
  ctx.fillStyle = '#161819';
  ctx.fillRect(12, 12, 232, 104);
  const slots = 4;
  const innerTop = 18;
  const innerH = 92;
  const slotGap = 8;
  const slotH = (innerH - (slots - 1) * slotGap) / slots;
  for (let i = 0; i < slots; i++) {
    const y = innerTop + i * (slotH + slotGap);
    ctx.fillStyle = '#070808';
    ctx.fillRect(24, y, 208, slotH);
    ctx.fillStyle = '#1e2123';
    ctx.fillRect(24, y + slotH - 2, 208, 2);
    ctx.fillStyle = '#2b2e31';
    ctx.fillRect(24, y, 208, 1);
  }
  ctx.fillStyle = '#4a4f55';
  for (const [bx, by] of [
    [10, 10],
    [246, 10],
    [10, 118],
    [246, 118],
  ] as const) {
    ctx.beginPath();
    ctx.arc(bx, by, 3.2, 0, Math.PI * 2);
    ctx.fill();
  }
  for (let i = 0; i < 220; i++) {
    const x = rng() * 256;
    const y = rng() * 128;
    ctx.fillStyle = rng() > 0.5 ? 'rgba(92,74,52,0.22)' : 'rgba(10,10,10,0.22)';
    ctx.fillRect(x, y, 1 + rng() * 2, 1 + rng() * 2);
  }

  // --- Cast-iron manhole cover (centered 384, 128; radius 120) ---
  const cx = 384;
  const cy = 128;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, 120, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();
  ctx.fillStyle = '#2c2f32';
  ctx.fillRect(cx - 120, cy - 120, 240, 240);
  ctx.beginPath();
  ctx.arc(cx, cy, 120, 0, Math.PI * 2);
  ctx.lineWidth = 10;
  ctx.strokeStyle = '#454a50';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, 105, 0, Math.PI * 2);
  ctx.fillStyle = '#363a3e';
  ctx.fill();
  for (const rr of [88, 68, 42]) {
    ctx.beginPath();
    ctx.arc(cx, cy, rr, 0, Math.PI * 2);
    ctx.lineWidth = rr === 88 ? 5 : 4;
    ctx.strokeStyle = rr === 88 ? '#25282b' : '#464b51';
    ctx.stroke();
  }
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    ctx.strokeStyle = i % 2 === 0 ? '#26292c' : '#4b5158';
    ctx.lineWidth = i % 2 === 0 ? 4 : 2.4;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * 46, cy + Math.sin(a) * 46);
    ctx.lineTo(cx + Math.cos(a) * 86, cy + Math.sin(a) * 86);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.arc(cx, cy, 20, 0, Math.PI * 2);
  ctx.fillStyle = '#41464c';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, 9, 0, Math.PI * 2);
  ctx.fillStyle = '#25282b';
  ctx.fill();
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
    ctx.beginPath();
    ctx.arc(cx + Math.cos(a) * 112, cy + Math.sin(a) * 112, 4, 0, Math.PI * 2);
    ctx.fillStyle = '#565c63';
    ctx.fill();
  }
  for (let i = 0; i < 260; i++) {
    const a = rng() * Math.PI * 2;
    const rr = Math.sqrt(rng()) * 116;
    ctx.fillStyle = rng() > 0.55 ? 'rgba(92,74,52,0.25)' : 'rgba(8,9,10,0.28)';
    ctx.fillRect(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr, 1 + rng() * 2, 1 + rng() * 2);
  }
  ctx.restore();

  const map = new THREE.CanvasTexture(canvas);
  map.wrapS = THREE.ClampToEdgeWrapping;
  map.wrapT = THREE.ClampToEdgeWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.flipY = false;
  map.anisotropy = 8;
  map.generateMipmaps = true;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.magFilter = THREE.LinearFilter;
  map.needsUpdate = true;
  return { map, owned: [map] };
}

/** Dispose material-owned procedural textures when the material is disposed. */
function bindTextureDisposal(material: THREE.Material, textures: readonly THREE.Texture[]): void {
  if (textures.length === 0) return;
  material.addEventListener('dispose', () => {
    for (const tex of textures) tex.dispose();
  });
}

/* -------------------------------------------------------------------------- */
/* Gutter details + intersection markings                                      */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* Polyline spatial index + squared-distance predicates (Wave 12 OPT-1)        */
/* -------------------------------------------------------------------------- */

interface PolylineIndex {
  pts: readonly PlanarPoint[];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  /** 9 floats per segment: ax, az, dx, dz, invL2, segMinX, segMaxX, segMinZ, segMaxZ */
  seg: Float64Array;
  nSeg: number;
  cell: number;
  gx0: number;
  gz0: number;
  gcols: number;
  grows: number;
  cellStart: Int32Array;
  cellSegs: Int32Array;
  seen: Int32Array;
  stamp: number;
}

const POLY_INDEX_CELL_M = 12;

/**
 * Uniform-grid spatial index over a planar polyline. Exact same segment set as
 * the original `distanceToPolylineXZ` scan (closing edge of a ring is NOT added,
 * matching pre-existing semantics).
 */
function buildPolylineIndex(pts: readonly PlanarPoint[]): PolylineIndex {
  const n = pts.length;
  const nSeg = Math.max(0, n - 1);
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minZ) minZ = p[1];
    if (p[1] > maxZ) maxZ = p[1];
  }
  if (n === 0) {
    minX = 0;
    maxX = 0;
    minZ = 0;
    maxZ = 0;
  }
  const seg = new Float64Array(nSeg * 9);
  const cell = POLY_INDEX_CELL_M;
  const gx0 = minX;
  const gz0 = minZ;
  const gcols = Math.max(1, Math.floor((maxX - gx0) / cell) + 1);
  const grows = Math.max(1, Math.floor((maxZ - gz0) / cell) + 1);
  const cellCount = gcols * grows;
  const counts = new Int32Array(cellCount);
  const cMinX = new Int32Array(nSeg);
  const cMaxX = new Int32Array(nSeg);
  const cMinZ = new Int32Array(nSeg);
  const cMaxZ = new Int32Array(nSeg);
  for (let i = 0; i < nSeg; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const ax = a[0];
    const az = a[1];
    const bx = b[0];
    const bz = b[1];
    const dx = bx - ax;
    const dz = bz - az;
    const l2 = dx * dx + dz * dz;
    const sminX = ax < bx ? ax : bx;
    const smaxX = ax < bx ? bx : ax;
    const sminZ = az < bz ? az : bz;
    const smaxZ = az < bz ? bz : az;
    const o = i * 9;
    seg[o] = ax;
    seg[o + 1] = az;
    seg[o + 2] = dx;
    seg[o + 3] = dz;
    seg[o + 4] = l2 > 1e-10 ? 1 / l2 : 0;
    seg[o + 5] = sminX;
    seg[o + 6] = smaxX;
    seg[o + 7] = sminZ;
    seg[o + 8] = smaxZ;
    const cx0 = Math.max(0, Math.min(gcols - 1, Math.floor((sminX - gx0) / cell)));
    const cx1 = Math.max(0, Math.min(gcols - 1, Math.floor((smaxX - gx0) / cell)));
    const cz0 = Math.max(0, Math.min(grows - 1, Math.floor((sminZ - gz0) / cell)));
    const cz1 = Math.max(0, Math.min(grows - 1, Math.floor((smaxZ - gz0) / cell)));
    cMinX[i] = cx0;
    cMaxX[i] = cx1;
    cMinZ[i] = cz0;
    cMaxZ[i] = cz1;
    for (let cz = cz0; cz <= cz1; cz++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const c = cz * gcols + cx;
        counts[c] = counts[c]! + 1;
      }
    }
  }
  const cellStart = new Int32Array(cellCount + 1);
  let acc = 0;
  for (let c = 0; c < cellCount; c++) {
    cellStart[c] = acc;
    acc += counts[c]!;
  }
  cellStart[cellCount] = acc;
  const cellSegs = new Int32Array(acc);
  const cursor = cellStart.slice(0, cellCount);
  for (let i = 0; i < nSeg; i++) {
    const cx0 = cMinX[i]!;
    const cx1 = cMaxX[i]!;
    const cz0 = cMinZ[i]!;
    const cz1 = cMaxZ[i]!;
    for (let cz = cz0; cz <= cz1; cz++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const c = cz * gcols + cx;
        const at = cursor[c]!;
        cellSegs[at] = i;
        cursor[c] = at + 1;
      }
    }
  }
  return {
    pts,
    minX,
    maxX,
    minZ,
    maxZ,
    seg,
    nSeg,
    cell,
    gx0,
    gz0,
    gcols,
    grows,
    cellStart,
    cellSegs,
    seen: new Int32Array(nSeg),
    stamp: 0,
  };
}

/**
 * Exact predicate equivalent of `distanceToPolylineXZ(x,z,idx.pts) <= reach`
 * (or `< reach` when `strict`). Uses expanded polyline / segment AABBs + grid
 * cells, squared distances only (no `Math.hypot` / `sqrt` in the inner loop).
 */
function polylineWithin(
  idx: PolylineIndex,
  x: number,
  z: number,
  reach: number,
  strict = false,
): boolean {
  if (reach < 0 || idx.nSeg === 0) return false;
  if (x < idx.minX - reach || x > idx.maxX + reach || z < idx.minZ - reach || z > idx.maxZ + reach) {
    return false;
  }
  const r2 = reach * reach;
  const cell = idx.cell;
  const gcols = idx.gcols;
  let ix0 = Math.floor((x - reach - idx.gx0) / cell);
  let ix1 = Math.floor((x + reach - idx.gx0) / cell);
  let iz0 = Math.floor((z - reach - idx.gz0) / cell);
  let iz1 = Math.floor((z + reach - idx.gz0) / cell);
  if (ix1 < 0 || iz1 < 0 || ix0 >= gcols || iz0 >= idx.grows) return false;
  if (ix0 < 0) ix0 = 0;
  if (iz0 < 0) iz0 = 0;
  if (ix1 >= gcols) ix1 = gcols - 1;
  if (iz1 >= idx.grows) iz1 = idx.grows - 1;
  const stamp = ++idx.stamp;
  const seen = idx.seen;
  const seg = idx.seg;
  const cellStart = idx.cellStart;
  const cellSegs = idx.cellSegs;
  for (let cz = iz0; cz <= iz1; cz++) {
    const row = cz * gcols;
    for (let cx = ix0; cx <= ix1; cx++) {
      const c = row + cx;
      const start = cellStart[c]!;
      const end = cellStart[c + 1]!;
      for (let k = start; k < end; k++) {
        const sid = cellSegs[k]!;
        if (seen[sid] === stamp) continue;
        seen[sid] = stamp;
        const o = sid * 9;
        if (
          x < seg[o + 5]! - reach ||
          x > seg[o + 6]! + reach ||
          z < seg[o + 7]! - reach ||
          z > seg[o + 8]! + reach
        ) {
          continue;
        }
        const px = x - seg[o]!;
        const pz = z - seg[o + 1]!;
        const dx = seg[o + 2]!;
        const dz = seg[o + 3]!;
        let t = (px * dx + pz * dz) * seg[o + 4]!;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const ex = px - dx * t;
        const ez = pz - dz * t;
        const d2 = ex * ex + ez * ez;
        if (strict ? d2 < r2 : d2 <= r2) return true;
      }
    }
  }
  return false;
}

interface RingCrossing {
  /** Arc-length station along the deck frames where the centerline crosses. */
  s: number;
  /** True when moving along +s transitions outside -> inside the polygon. */
  entering: boolean;
}

/**
 * All crossings of a deck track (optionally offset laterally from the frames)
 * with a planar ring, ordered by s. Frame segments whose bounding box is fully
 * outside the ring bbox are skipped (mathematically guaranteed to contain no
 * inside samples), keeping the exact 0.5 m sampling + 14-step bisection inside.
 */
function findPolylineRingCrossings(
  frames: readonly RibbonFrame[],
  ring: readonly PlanarPoint[],
  lateralOffset = 0,
): RingCrossing[] {
  const out: RingCrossing[] = [];
  if (frames.length < 2 || ring.length < 3) return out;
  let rMinX = Infinity;
  let rMaxX = -Infinity;
  let rMinZ = Infinity;
  let rMaxZ = -Infinity;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]!;
    if (p[0] < rMinX) rMinX = p[0];
    if (p[0] > rMaxX) rMaxX = p[0];
    if (p[1] < rMinZ) rMinZ = p[1];
    if (p[1] > rMaxZ) rMaxZ = p[1];
  }
  const first = frames[0]!;
  let prevX = lateralOffset === 0 ? first.x : first.x + first.rx * lateralOffset;
  let prevZ = lateralOffset === 0 ? first.z : first.z + first.rz * lateralOffset;
  let prevS = first.s;
  let prevIn = pointInRing(prevX, prevZ, ring);
  for (let i = 1; i < frames.length; i++) {
    const f = frames[i]!;
    const fx = lateralOffset === 0 ? f.x : f.x + f.rx * lateralOffset;
    const fz = lateralOffset === 0 ? f.z : f.z + f.rz * lateralOffset;
    const segMinX = prevX < fx ? prevX : fx;
    const segMaxX = prevX < fx ? fx : prevX;
    const segMinZ = prevZ < fz ? prevZ : fz;
    const segMaxZ = prevZ < fz ? fz : prevZ;
    if (segMaxX < rMinX || segMinX > rMaxX || segMaxZ < rMinZ || segMinZ > rMaxZ) {
      // Segment lies entirely outside the ring bbox: every sample is outside
      // the ring, and the starting point cannot have been inside (a point
      // inside the ring lies inside the ring bbox, which would overlap).
      prevIn = false;
      prevX = fx;
      prevZ = fz;
      prevS = f.s;
      continue;
    }
    const dx = fx - prevX;
    const dz = fz - prevZ;
    const segLen = Math.hypot(dx, dz);
    if (segLen < 1e-5) {
      prevX = fx;
      prevZ = fz;
      prevS = f.s;
      continue;
    }
    const steps = Math.max(1, Math.ceil(segLen / 0.5));
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      const x = prevX + dx * t;
      const z = prevZ + dz * t;
      const inside = pointInRing(x, z, ring);
      if (inside !== prevIn) {
        let lo = (k - 1) / steps;
        let hi = t;
        const loIn = prevIn;
        for (let it = 0; it < 14; it++) {
          const mid = (lo + hi) * 0.5;
          if (pointInRing(prevX + dx * mid, prevZ + dz * mid, ring) === loIn) lo = mid;
          else hi = mid;
        }
        const bt = (lo + hi) * 0.5;
        const sHit = prevS + segLen * bt;
        if (out.length === 0 || Math.abs(sHit - out[out.length - 1]!.s) > 0.25) {
          out.push({ s: sHit, entering: inside });
        }
      }
      prevIn = inside;
    }
    prevX = fx;
    prevZ = fz;
    prevS = f.s;
  }
  return out;
}

interface SInterval {
  minS: number;
  maxS: number;
}

/**
 * Prepared junction polygon (sanitized once) + bbox + ring polyline index.
 * Shared across all intersection clipping / marking / ramp / tunnel passes.
 */
interface PreparedIntersection {
  ring: PlanarPoint[];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  ringIndex: PolylineIndex;
}

function prepareIntersections(
  intersections: readonly IntersectionRecord[],
  roadById: Map<string, RoadRecord>,
): Map<IntersectionRecord, PreparedIntersection> {
  const prepared = new Map<IntersectionRecord, PreparedIntersection>();
  for (const inter of intersections) {
    const ring = intersectionPolygon(inter, roadById);
    if (!ring || ring.length < 3) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i]!;
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minZ) minZ = p[1];
      if (p[1] > maxZ) maxZ = p[1];
    }
    prepared.set(inter, {
      ring,
      minX,
      maxX,
      minZ,
      maxZ,
      ringIndex: buildPolylineIndex(ring),
    });
  }
  return prepared;
}

/** Cached centreline ↔ ring crossings keyed by intersection then road id. */
type CrossingCache = Map<IntersectionRecord, Map<string, RingCrossing[]>>;

function crossingsFor(
  prep: PreparedIntersection,
  cache: CrossingCache,
  inter: IntersectionRecord,
  rid: string,
  deck: DeckSample,
): RingCrossing[] {
  let byRoad = cache.get(inter);
  if (!byRoad) {
    byRoad = new Map<string, RingCrossing[]>();
    cache.set(inter, byRoad);
  }
  let crossings = byRoad.get(rid);
  if (crossings === undefined) {
    crossings = findPolylineRingCrossings(deck.frames, prep.ring, 0);
    byRoad.set(rid, crossings);
  }
  return crossings;
}

/**
 * Single multi-margin intersection-range pass (Wave 12 OPT-3). Computes the
 * ring crossings once per candidate road (including the 5 lateral tracks) and
 * emits one range map per requested margin. Mathematically identical to
 * calling the old `buildRoadIntersectionRanges` once per margin: a road added
 * to the candidate set only by the largest margin cannot produce crossings
 * under a smaller margin (its tracks cannot reach the ring without also
 * overlapping the smaller padded bbox).
 */
function buildRoadIntersectionRangesMulti(
  intersections: readonly IntersectionRecord[],
  decks: ReadonlyMap<string, DeckSample>,
  prepared: Map<IntersectionRecord, PreparedIntersection>,
  margins: readonly number[],
  crossingCache: CrossingCache,
): Map<string, SInterval[]>[] {
  const outMaps: Map<string, SInterval[]>[] = margins.map(() => new Map<string, SInterval[]>());
  if (margins.length === 0) return outMaps;
  let maxMargin = margins[0]!;
  for (let i = 1; i < margins.length; i++) if (margins[i]! > maxMargin) maxMargin = margins[i]!;
  // Planar bounding boxes let us find roads that cross a junction polygon
  // without being listed in its `road_ids` (e.g. stray through-lanes).
  const deckBounds = new Map<string, { minX: number; maxX: number; minZ: number; maxZ: number }>();
  for (const [rid, deck] of decks) {
    if (deck.frames.length < 2) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < deck.frames.length; i++) {
      const f = deck.frames[i]!;
      if (f.x < minX) minX = f.x;
      if (f.x > maxX) maxX = f.x;
      if (f.z < minZ) minZ = f.z;
      if (f.z > maxZ) maxZ = f.z;
    }
    const pad = deck.halfWidth + Math.max(deck.sidewalkWidth, 0.5) + maxMargin;
    deckBounds.set(rid, { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad });
  }
  for (const inter of intersections) {
    const prep = prepared.get(inter);
    if (!prep) continue;
    const ring = prep.ring;
    const rMinX = prep.minX;
    const rMaxX = prep.maxX;
    const rMinZ = prep.minZ;
    const rMaxZ = prep.maxZ;
    const candidateIds = new Set<string>(inter.road_ids ?? []);
    for (const [rid, b] of deckBounds) {
      if (b.maxX < rMinX || b.minX > rMaxX || b.maxZ < rMinZ || b.minZ > rMaxZ) continue;
      candidateIds.add(rid);
    }
    for (const rid of candidateIds) {
      const deck = decks.get(rid);
      if (!deck || deck.frames.length < 2) continue;
      // Intersect the junction polygon with the centreline and both sidewalk
      // edge tracks (carriageway + sidewalk reach). Inline lateral offsets
      // avoid allocating 5 full track frame arrays per candidate road.
      const reach = deck.halfWidth + Math.max(deck.sidewalkWidth, 0.5);
      const offsets: number[] = [0];
      if (deck.sidewalkWidth > 0.05) {
        offsets.push(deck.halfWidth, reach, -deck.halfWidth, -reach);
      }
      const found: SInterval[] = [];
      const lastFrame = deck.frames[deck.frames.length - 1]!;
      for (let t = 0; t < offsets.length; t++) {
        const off = offsets[t]!;
        const crossings =
          off === 0
            ? crossingsFor(prep, crossingCache, inter, rid, deck)
            : findPolylineRingCrossings(deck.frames, ring, off);
        if (crossings.length === 0) continue;
        const first = deck.frames[0]!;
        const fx0 = off === 0 ? first.x : first.x + first.rx * off;
        const fz0 = off === 0 ? first.z : first.z + first.rz * off;
        let inside = pointInRing(fx0, fz0, ring);
        let start = inside ? first.s : 0;
        for (let c = 0; c < crossings.length; c++) {
          const cr = crossings[c]!;
          if (inside && !cr.entering) {
            found.push({ minS: start, maxS: cr.s });
            inside = false;
          } else if (!inside && cr.entering) {
            start = cr.s;
            inside = true;
          }
        }
        if (inside) {
          found.push({ minS: start, maxS: lastFrame.s });
        }
      }
      if (found.length === 0) continue;
      found.sort((a, b) => a.minS - b.minS);
      const merged: SInterval[] = [];
      for (let k = 0; k < found.length; k++) {
        const iv = found[k]!;
        const lastIv = merged[merged.length - 1];
        if (lastIv && iv.minS <= lastIv.maxS + 0.01) {
          lastIv.maxS = Math.max(lastIv.maxS, iv.maxS);
        } else {
          merged.push({ minS: iv.minS, maxS: iv.maxS });
        }
      }
      for (let m = 0; m < margins.length; m++) {
        const ranges = outMaps[m]!;
        const margin = margins[m]!;
        for (let k = 0; k < merged.length; k++) {
          const iv = merged[k]!;
          const entry: SInterval = { minS: iv.minS - margin, maxS: iv.maxS + margin };
          const list = ranges.get(rid);
          if (list) list.push(entry);
          else ranges.set(rid, [entry]);
        }
      }
    }
  }
  return outMaps;
}

function stationInElevatedSpan(deck: DeckSample, s: number, margin = 0): boolean {
  for (const span of deck.elevatedSpans) {
    const s0 = deck.frames[span.i0]?.s ?? 0;
    const s1 = deck.frames[span.i1]?.s ?? deck.totalLength;
    if (s >= s0 - margin && s <= s1 + margin) return true;
  }
  return false;
}

/**
 * Sidewalk / kerb cut ranges around junctions. Unlike the full junction
 * polygon (whose arms stretch ~17 m along every approach and cut pavers far
 * back from the corner — leaving bare asphalt aprons in the foreground of
 * Shot 19), the sidewalk is cut only where another leg of the junction
 * actually opens onto this road: a corridor around each cross-road centreline
 * of `otherHalfWidth + otherSidewalkWidth + margin`. Sidewalks and kerbs then
 * run continuously up to the corner return / flush ramp at the cross-street
 * mouth, and roads whose legs don't intersect the corridor keep the polygon
 * fallback supplied by the caller.
 */
interface DeckBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function deckFrameBounds(decks: ReadonlyMap<string, DeckSample>): Map<string, DeckBounds> {
  const out = new Map<string, DeckBounds>();
  for (const [rid, deck] of decks) {
    if (deck.frames.length < 2) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < deck.frames.length; i++) {
      const f = deck.frames[i]!;
      if (f.x < minX) minX = f.x;
      if (f.x > maxX) maxX = f.x;
      if (f.z < minZ) minZ = f.z;
      if (f.z > maxZ) maxZ = f.z;
    }
    out.set(rid, { minX, maxX, minZ, maxZ });
  }
  return out;
}

/** Lazily sanitized road-centreline PolylineIndex cache (shared by clip passes). */
function getCenterlineIndex(
  roadById: Map<string, RoadRecord>,
  cache: Map<string, PolylineIndex>,
  oid: string,
): PolylineIndex | null {
  const cached = cache.get(oid);
  if (cached) return cached;
  const other = roadById.get(oid);
  if (!other) return null;
  const pts = sanitizePolyline(other.centerline ?? null);
  if (pts.length < 2) return null;
  const idx = buildPolylineIndex(pts);
  cache.set(oid, idx);
  return idx;
}

/**
 * Sidewalk / kerb cut ranges around junctions. Unlike the full junction
 * polygon (whose arms stretch ~17 m along every approach and cut pavers far
 * back from the corner — leaving bare asphalt aprons in the foreground of
 * Shot 19), the sidewalk is cut only where another leg of the junction
 * actually opens onto this road: a corridor around each cross-road centreline
 * of `otherHalfWidth + otherSidewalkWidth + margin`. Sidewalks and kerbs then
 * run continuously up to the corner return / flush ramp at the cross-street
 * mouth, and roads whose legs don't intersect the corridor keep the polygon
 * fallback supplied by the caller.
 *
 * Wave 12 OPT-1/2/5: per-(rid,oid) corridor scans run once, with frame-AABB
 * windowing + grid-indexed squared-distance predicates, and are returned in
 * `pairCuts` for reuse by `appendSidewalkCornerReturns` (previously the same
 * 35.9M-op scan ran a second time in that pass).
 */
function buildSidewalkCutRanges(
  intersections: readonly IntersectionRecord[],
  roadById: Map<string, RoadRecord>,
  decks: ReadonlyMap<string, DeckSample>,
  fallbackRanges: ReadonlyMap<string, SInterval[]>,
  margin: number,
  centerlineIdx: Map<string, PolylineIndex>,
): { ranges: Map<string, SInterval[]>; pairCuts: Map<string, Map<string, SInterval[]>> } {
  const ranges = new Map<string, SInterval[]>();
  const pairCuts = new Map<string, Map<string, SInterval[]>>();
  const deckBounds = deckFrameBounds(decks);
  const pushRange = (rid: string, interval: SInterval): void => {
    const list = ranges.get(rid);
    if (list) list.push(interval);
    else ranges.set(rid, [interval]);
  };

  /** Corridor cut intervals of deck R against cross-road O centreline (one scan per pair). */
  const scanPair = (rid: string, deck: DeckSample, oIdx: PolylineIndex, reach: number): SInterval[] => {
    const intervals: SInterval[] = [];
    const rb = deckBounds.get(rid);
    if (
      !rb ||
      rb.maxX + reach < oIdx.minX ||
      rb.minX - reach > oIdx.maxX ||
      rb.maxZ + reach < oIdx.minZ ||
      rb.minZ - reach > oIdx.maxZ
    ) {
      return intervals;
    }
    const frames = deck.frames;
    let start: number | null = null;
    for (let i = 0; i < frames.length - 1; i++) {
      const a = frames[i]!;
      const b = frames[i + 1]!;
      const segMinX = a.x < b.x ? a.x : b.x;
      const segMaxX = a.x < b.x ? b.x : a.x;
      const segMinZ = a.z < b.z ? a.z : b.z;
      const segMaxZ = a.z < b.z ? b.z : a.z;
      if (
        segMaxX + reach < oIdx.minX ||
        segMinX - reach > oIdx.maxX ||
        segMaxZ + reach < oIdx.minZ ||
        segMinZ - reach > oIdx.maxZ
      ) {
        if (start !== null) {
          intervals.push({ minS: start, maxS: a.s });
          start = null;
        }
        continue;
      }
      const segLen = Math.max(0, b.s - a.s);
      const steps = Math.max(1, Math.ceil(segLen / 0.5));
      for (let k = 0; k < steps; k++) {
        const tMid = (k + 0.5) / steps;
        const x = a.x + (b.x - a.x) * tMid;
        const z = a.z + (b.z - a.z) * tMid;
        const inside = polylineWithin(oIdx, x, z, reach);
        const sEdge = a.s + segLen * (k / steps);
        if (inside) {
          if (start === null) start = sEdge;
        } else if (start !== null) {
          intervals.push({ minS: start, maxS: sEdge });
          start = null;
        }
      }
    }
    if (start !== null) intervals.push({ minS: start, maxS: frames[frames.length - 1]!.s });
    return intervals;
  };

  for (const inter of intersections) {
    const ids = inter.road_ids ?? [];
    if (ids.length < 2) continue;
    for (const rid of ids) {
      const deck = decks.get(rid);
      if (!deck || deck.frames.length < 2) continue;
      const others: Array<{ oid: string; idx: PolylineIndex; reach: number }> = [];
      for (const oid of ids) {
        if (oid === rid) continue;
        const oDeck = decks.get(oid);
        if (!oDeck) continue;
        const idx = getCenterlineIndex(roadById, centerlineIdx, oid);
        if (!idx) continue;
        const reach = oDeck.halfWidth + Math.max(oDeck.sidewalkWidth, 0.5) + margin;
        others.push({ oid, idx, reach });
      }
      if (others.length === 0) continue;

      let pairMap = pairCuts.get(rid);
      if (!pairMap) {
        pairMap = new Map<string, SInterval[]>();
        pairCuts.set(rid, pairMap);
      }
      let found = 0;
      for (let o = 0; o < others.length; o++) {
        const other = others[o]!;
        let pairIntervals = pairMap.get(other.oid);
        if (pairIntervals === undefined) {
          pairIntervals = scanPair(rid, deck, other.idx, other.reach);
          pairMap.set(other.oid, pairIntervals);
        }
        for (let k = 0; k < pairIntervals.length; k++) {
          const iv = pairIntervals[k]!;
          pushRange(rid, { minS: iv.minS, maxS: iv.maxS });
          found++;
        }
      }
      if (found === 0) {
        // Cross roads never come near this leg (malformed / teleport record):
        // fall back to the polygon-derived interval for this junction.
        const fallback = fallbackRanges.get(rid);
        if (fallback) for (const r of fallback) pushRange(rid, { minS: r.minS, maxS: r.maxS });
      }
    }
  }
  return { ranges, pairCuts };
}

/**
 * Crosswalk landing bands for dropped-kerb wheelchair/bike ramps.
 *
 * Mirrors the zebra-crossing placement of `appendIntersectionMarkings` (plus
 * mid-block periodic crossings from `computePeriodicCrossingBands`) so every
 * ramp sits exactly at a painted crosswalk landing. Bands are clipped to the
 * kept sidewalk intervals, and when a bridge-landmark zone (hero bridge deck +
 * stone sidewalks) covers the landing, the ramp is pulled back to the nearest
 * exposed brick footway section so it stays visible instead of hiding beneath
 * the landmark deck.
 */
function buildCrosswalkRampRanges(
  intersections: readonly IntersectionRecord[],
  roads: readonly RoadRecord[],
  roadById: Map<string, RoadRecord>,
  decks: ReadonlyMap<string, DeckSample>,
  intersectionRanges: ReadonlyMap<string, SInterval[]>,
  sidewalkCutRanges: ReadonlyMap<string, SInterval[]>,
  landmarkZones: readonly BridgeLandmarkZone[],
  prepared: Map<IntersectionRecord, PreparedIntersection>,
  crossingCache: CrossingCache,
  periodicBandsByRoad: ReadonlyMap<string, CrosswalkBand[]>,
): Map<string, CrosswalkRampBand[]> {
  interface RawBand {
    minS: number;
    maxS: number;
  }
  const raw = new Map<string, RawBand[]>();
  const pushRaw = (rid: string, minS: number, maxS: number): void => {
    if (maxS - minS < RAMP_MIN_LEN_M) return;
    const list = raw.get(rid);
    if (list) list.push({ minS, maxS });
    else raw.set(rid, [{ minS, maxS }]);
  };

  // 1) Intersection zebra crossings (identical placement to the paint pass).
  for (const inter of intersections) {
    const prep = prepared.get(inter);
    if (!prep) continue;
    for (const rid of inter.road_ids ?? []) {
      const road = roadById.get(rid);
      if (!road) continue;
      const deck = decks.get(rid);
      if (!deck || deck.frames.length < 2 || deck.sidewalkWidth <= 0.05) continue;
      const roadWidth = Number.isFinite(road.width_m) ? road.width_m : deck.width;
      if (roadWidth < 4.5) continue;
      const crossings = crossingsFor(prep, crossingCache, inter, rid, deck);
      if (crossings.length === 0) continue;
      const { frames, ys, totalLength } = deck;
      for (let ci = 0; ci < crossings.length; ci++) {
        const crossing = crossings[ci]!;
        const dir = crossing.entering ? -1 : 1;
        const cwInner = crossing.s + dir * CROSSWALK_EDGE_GAP_M;
        const cwOuter = cwInner + dir * CROSSWALK_LENGTH_M;
        const stopNear = cwOuter + dir * STOP_LINE_BACK_M;
        const stopFar = stopNear + dir * STOP_LINE_WIDTH_M;
        const bandMin = Math.min(cwInner, cwOuter, stopNear, stopFar);
        const bandMax = Math.max(cwInner, cwOuter, stopNear, stopFar);
        if (bandMin < 0.6 || bandMax > totalLength - 0.6) continue;
        const cwMid = (cwInner + cwOuter) * 0.5;
        const stopMid = (stopNear + stopFar) * 0.5;
        let elevated = false;
        for (const sProbe of [cwInner, cwMid, cwOuter, stopMid]) {
          if (sampleDeckY(frames, ys, sProbe) > 0.97) {
            elevated = true;
            break;
          }
        }
        if (elevated) continue;
        pushRaw(rid, Math.min(cwInner, cwOuter), Math.max(cwInner, cwOuter));
      }
    }
  }

  // 2) Mid-block periodic zebra crossings (mirror appendPeriodicCrossings).
  for (const road of roads) {
    if (road.tunnel === true) continue;
    const deck = decks.get(road.id);
    if (!deck || deck.frames.length < 2 || deck.sidewalkWidth <= 0.05) continue;
    const spec = profileSpecFor(road.profile_id);
    const bands =
      periodicBandsByRoad.get(road.id) ??
      computePeriodicCrossingBands(deck, spec, intersectionRanges.get(road.id) ?? []);
    for (let i = 0; i < bands.length; i++) {
      const b = bands[i]!;
      pushRaw(road.id, b.inner, b.outer);
    }
  }

  const result = new Map<string, CrosswalkRampBand[]>();

  for (const [rid, rawBands] of raw) {
    const deck = decks.get(rid);
    if (!deck || deck.frames.length < 2 || deck.sidewalkWidth <= 0.05) continue;
    const { frames, ys, totalLength } = deck;

    // Bridge-landmark decks hide the roadBuilder sidewalk beneath them. Their
    // zone circles are slightly larger than the actual stone deck span, so
    // project each zone onto this road's centreline and use the road-aligned
    // hidden interval (radius shrunk by RAMP_LANDMARK_DECK_INSET_M). This
    // releases the brick kerb-cut landing right up to the hero bridgehead seam
    // instead of relocating ramps onto unrelated sidewalk sections.
    const hiddenZones: Array<{ s0: number; s1: number }> = [];
    if (landmarkZones.length > 0) {
      for (let zi = 0; zi < landmarkZones.length; zi++) {
        const zn = landmarkZones[zi]!;
        let bestD2 = Infinity;
        let bestS = 0;
        for (let i = 1; i < frames.length; i++) {
          const a = frames[i - 1]!;
          const b = frames[i]!;
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const l2 = dx * dx + dz * dz;
          const t = l2 > 1e-9 ? clamp(((zn.x - a.x) * dx + (zn.z - a.z) * dz) / l2, 0, 1) : 0;
          const px = a.x + dx * t;
          const pz = a.z + dz * t;
          const d2 = (px - zn.x) * (px - zn.x) + (pz - zn.z) * (pz - zn.z);
          if (d2 < bestD2) {
            bestD2 = d2;
            bestS = a.s + (b.s - a.s) * t;
          }
        }
        if (Math.sqrt(bestD2) <= zn.radius + 0.5) {
          const half = Math.max(0, zn.radius - RAMP_LANDMARK_DECK_INSET_M);
          hiddenZones.push({ s0: bestS - half, s1: bestS + half });
        }
      }
    }

    rawBands.sort((a, b) => a.minS - b.minS);
    const merged: RawBand[] = [];
    for (let i = 0; i < rawBands.length; i++) {
      const b = rawBands[i]!;
      const last = merged[merged.length - 1];
      if (last && b.minS <= last.maxS + 0.4) last.maxS = Math.max(last.maxS, b.maxS);
      else merged.push({ minS: b.minS, maxS: b.maxS });
    }

    const cuts = sidewalkCutRanges.get(rid) ?? [];
    /** Clip [a,b] by sidewalk cut ranges, returning the longest kept piece. */
    const clipToCuts = (a: number, b: number): RawBand | null => {
      let segments: RawBand[] = [{ minS: a, maxS: b }];
      for (let ci = 0; ci < cuts.length; ci++) {
        const cut = cuts[ci]!;
        const next: RawBand[] = [];
        for (let si = 0; si < segments.length; si++) {
          const seg = segments[si]!;
          if (cut.maxS <= seg.minS || cut.minS >= seg.maxS) {
            next.push(seg);
            continue;
          }
          if (cut.minS - seg.minS >= RAMP_MIN_LEN_M) next.push({ minS: seg.minS, maxS: cut.minS });
          if (seg.maxS - cut.maxS >= RAMP_MIN_LEN_M) next.push({ minS: cut.maxS, maxS: seg.maxS });
        }
        segments = next;
        if (segments.length === 0) break;
      }
      let best: RawBand | null = null;
      for (let si = 0; si < segments.length; si++) {
        const seg = segments[si]!;
        if (!best || seg.maxS - seg.minS > best.maxS - best.minS) best = seg;
      }
      return best;
    };

    const inCut = (s: number): boolean => {
      for (let ci = 0; ci < cuts.length; ci++) {
        const cut = cuts[ci]!;
        if (s > cut.minS && s < cut.maxS) return true;
      }
      return false;
    };

    const nearHiddenZone = (a: number, b: number): boolean => {
      for (let zi = 0; zi < hiddenZones.length; zi++) {
        const h = hiddenZones[zi]!;
        if (b >= h.s0 - RAMP_MAX_SEARCH_M - 0.5 && a <= h.s1 + RAMP_MAX_SEARCH_M + 0.5) {
          return true;
        }
      }
      return false;
    };

    const outBands: CrosswalkRampBand[] = [];
    for (let bi = 0; bi < merged.length; bi++) {
      const band = merged[bi]!;
      // Slight inset keeps the dropped kerb inside the painted zebra bars.
      const baseA = band.minS + 0.04;
      const baseB = band.maxS - 0.04;
      if (baseB - baseA < RAMP_MIN_LEN_M) continue;
      const clipped = clipToCuts(baseA, baseB);
      if (!clipped) continue;

      if (!nearHiddenZone(clipped.minS, clipped.maxS)) {
        outBands.push({ minS: clipped.minS, maxS: clipped.maxS, sides: 3 });
        continue;
      }

      // Locate exposed stretches near the crossing, clear of the landmark
      // deck span and sidewalk cuts.
      const exposedAt = (s: number): boolean => {
        if (inCut(s)) return false;
        for (let zi = 0; zi < hiddenZones.length; zi++) {
          const h = hiddenZones[zi]!;
          if (s > h.s0 - 0.04 && s < h.s1 + 0.04) return false;
        }
        return true;
      };

      const searchA = Math.max(0.6, clipped.minS - RAMP_MAX_SEARCH_M);
      const searchB = Math.min(totalLength - 0.6, clipped.maxS + RAMP_MAX_SEARCH_M);
      const step = 0.25;
      let chosenMin = NaN;
      let chosenMax = NaN;
      let chosenScore = Infinity;
      const consider = (a: number, b: number): void => {
        if (b - a < RAMP_MIN_LEN_M) return;
        const overlap = Math.max(0, Math.min(b, clipped.maxS) - Math.max(a, clipped.minS));
        const dist =
          overlap > 0 ? 0 : Math.min(Math.abs(clipped.minS - b), Math.abs(a - clipped.maxS));
        // Prefer exposed stretches overlapping the crossing, then nearest ones.
        const score = dist - overlap * 2;
        if (score >= chosenScore) return;
        const targetLen = Math.min(clipped.maxS - clipped.minS, b - a);
        let ra: number;
        let rb: number;
        if (overlap > 0) {
          ra = Math.max(a, clipped.minS);
          rb = Math.min(b, clipped.maxS);
        } else if (b <= clipped.minS) {
          rb = b;
          ra = b - targetLen;
        } else {
          ra = a;
          rb = a + targetLen;
        }
        ra = Math.max(ra, a);
        rb = Math.min(rb, b);
        if (rb - ra < RAMP_MIN_LEN_M) return;
        chosenScore = score;
        chosenMin = ra;
        chosenMax = rb;
      };
      let start: number | null = exposedAt(searchA) ? searchA : null;
      for (let s = searchA + step; ; s += step) {
        const ss = Math.min(searchB, s);
        const ex = exposedAt(ss);
        if (ex && start === null) start = ss - step;
        if (!ex && start !== null) {
          consider(start, ss);
          start = null;
        }
        if (ss >= searchB) break;
      }
      if (start !== null) consider(start, searchB);
      if (Number.isFinite(chosenMin) && Number.isFinite(chosenMax)) {
        outBands.push({ minS: chosenMin, maxS: chosenMax, sides: 3 });
      }
    }

    if (outBands.length > 0) {
      outBands.sort((a, b) => a.minS - b.minS);
      const mergedOut: CrosswalkRampBand[] = [];
      for (let i = 0; i < outBands.length; i++) {
        const b = outBands[i]!;
        const last = mergedOut[mergedOut.length - 1];
        if (last && b.minS <= last.maxS + 0.25) {
          last.maxS = Math.max(last.maxS, b.maxS);
          last.sides |= b.sides;
        } else {
          mergedOut.push({ minS: b.minS, maxS: b.maxS, sides: b.sides });
        }
      }
      result.set(rid, mergedOut);
    }
  }
  return result;
}

function stationBlockedForDetails(
  deck: DeckSample,
  ranges: readonly SInterval[],
  s: number,
): boolean {
  if (stationInElevatedSpan(deck, s, 2.0)) return true;
  if (sampleDeckY(deck.frames, deck.ys, s) > 0.03) return true;
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]!;
    if (s >= r.minS && s <= r.maxS) return true;
  }
  return false;
}

/**
 * Batched cast-iron gutter details (single atlas mesh, zero extra draw calls):
 *  - recessed slotted storm-drain grates (0.68 × 0.36 m) along both gutters,
 *    including junction-corner and bridge-approach placements;
 *  - concentric cast-iron manhole covers (0.72 m cover disc + metallic rim
 *    ring) in carriageway motor lanes and major junction interiors.
 */
function appendGutterDetails(
  roads: readonly RoadRecord[],
  decks: ReadonlyMap<string, DeckSample>,
  intersectionRanges: ReadonlyMap<string, SInterval[]>,
  intersections: readonly IntersectionRecord[],
  roadById: Map<string, RoadRecord>,
  acc: GeoAccumulator,
): void {
  // Grate atlas region (flipY=false): canvas x 0..256, y 0..128.
  const u0 = 2 / 512;
  const u1 = 254 / 512;
  const v0 = 2 / 512;
  const v1 = 126 / 512;
  // Manhole atlas circle: centre (384, 128), radius 120 px.
  const circleU = 384 / 512;
  const circleV = 128 / 512;
  const circleRuv = 120 / 512;
  const innerRuv = circleRuv * (MANHOLE_INNER_RADIUS_M / MANHOLE_RADIUS_M) * 0.97;
  const rimRuv = circleRuv * (MANHOLE_RIM_RADIUS_M / MANHOLE_RADIUS_M) * 1.03;

  /** Concentric cast-iron manhole: cover disc proud + slightly recessed rim ring. */
  const emitManholeAt = (
    cx: number,
    cz: number,
    yAt: (dx: number, dz: number) => number,
    shade: number,
    rimShade: number,
  ): void => {
    const coverCol: RGB = [shade, shade, shade];
    const rimCol: RGB = [rimShade, rimShade, rimShade];
    const yCenter = yAt(0, 0) + 0.0015;
    for (let k = 0; k < MANHOLE_SEGMENTS; k++) {
      const a0 = (k / MANHOLE_SEGMENTS) * Math.PI * 2;
      const a1 = ((k + 1) / MANHOLE_SEGMENTS) * Math.PI * 2;
      const c0 = Math.cos(a0);
      const s0 = Math.sin(a0);
      const c1 = Math.cos(a1);
      const s1 = Math.sin(a1);
      const in0x = c0 * MANHOLE_INNER_RADIUS_M;
      const in0z = s0 * MANHOLE_INNER_RADIUS_M;
      const in1x = c1 * MANHOLE_INNER_RADIUS_M;
      const in1z = s1 * MANHOLE_INNER_RADIUS_M;
      const out0x = c0 * MANHOLE_RIM_RADIUS_M;
      const out0z = s0 * MANHOLE_RIM_RADIUS_M;
      const out1x = c1 * MANHOLE_RIM_RADIUS_M;
      const out1z = s1 * MANHOLE_RIM_RADIUS_M;
      // Concentric metallic rim ring (slightly recessed below the cover).
      acc.addQuad(
        [cx + in0x, yAt(in0x, in0z) + 0.0005, cz + in0z],
        [cx + in1x, yAt(in1x, in1z) + 0.0005, cz + in1z],
        [cx + out1x, yAt(out1x, out1z) + 0.0005, cz + out1z],
        [cx + out0x, yAt(out0x, out0z) + 0.0005, cz + out0z],
        rimCol,
        [
          [circleU + c0 * innerRuv, circleV + s0 * innerRuv],
          [circleU + c1 * innerRuv, circleV + s1 * innerRuv],
          [circleU + c1 * rimRuv, circleV + s1 * rimRuv],
          [circleU + c0 * rimRuv, circleV + s0 * rimRuv],
        ],
        UP,
      );
      // Cover disc.
      acc.addTriangle(
        [cx, yCenter, cz],
        [cx + in0x, yAt(in0x, in0z) + 0.0015, cz + in0z],
        [cx + in1x, yAt(in1x, in1z) + 0.0015, cz + in1z],
        coverCol,
        UP,
        [
          [circleU, circleV],
          [circleU + c0 * innerRuv, circleV + s0 * innerRuv],
          [circleU + c1 * innerRuv, circleV + s1 * innerRuv],
        ],
      );
    }
  };

  for (const road of roads) {
    if (road.tunnel === true) continue;
    const deck = decks.get(road.id);
    if (!deck || deck.width < DETAIL_MIN_ROAD_WIDTH_M) continue;
    if (deck.sidewalkWidth <= 0.05) continue;
    const { frames, ys, halfWidth, totalLength } = deck;
    if (frames.length < 2 || totalLength < 20) continue;
    const spec = profileSpecFor(road.profile_id);
    const ranges = intersectionRanges.get(road.id) ?? [];

    // --- Storm drain grates just inside the curb on both gutters ---
    const grateLat = Math.max(0.8, halfWidth - GRATE_EDGE_INSET_M - GRATE_WIDTH_M * 0.5);
    const grateHalfL = GRATE_LENGTH_M * 0.5;
    const grateHalfW = GRATE_WIDTH_M * 0.5;
    const gratePos: Record<string, number[]> = { '-1': [], '1': [] };
    const emitGrateAt = (s: number, side: -1 | 1, shade: number): void => {
      const station = sampleStation(frames, ys, s);
      const lat = side * grateLat;
      const cx = station.x + station.rx * lat;
      const cz = station.z + station.rz * lat;
      // Each vertex follows the exact local road elevation (slopes/ramps).
      const yFront = sampleDeckY(frames, ys, s - grateHalfL) + GUTTER_DETAIL_Y;
      const yBack = sampleDeckY(frames, ys, s + grateHalfL) + GUTTER_DETAIL_Y;
      const tx = station.tx;
      const tz = station.tz;
      const rx = station.rx;
      const rz = station.rz;
      const tint: RGB = [shade, shade, shade];
      acc.addQuad(
        [cx - tx * grateHalfL - rx * grateHalfW, yFront, cz - tz * grateHalfL - rz * grateHalfW],
        [cx + tx * grateHalfL - rx * grateHalfW, yBack, cz + tz * grateHalfL - rz * grateHalfW],
        [cx + tx * grateHalfL + rx * grateHalfW, yBack, cz + tz * grateHalfL + rz * grateHalfW],
        [cx - tx * grateHalfL + rx * grateHalfW, yFront, cz - tz * grateHalfL + rz * grateHalfW],
        tint,
        [
          [u0, v0],
          [u1, v0],
          [u1, v1],
          [u0, v1],
        ],
        UP,
      );
    };
    const grateAllowed = (s: number): boolean => {
      if (s - grateHalfL < 0.8 || s + grateHalfL > totalLength - 0.8) return false;
      for (let k = 0; k < ranges.length; k++) {
        const r = ranges[k]!;
        if (s + grateHalfL > r.minS && s - grateHalfL < r.maxS) return false;
      }
      // Flat or low bridgehead-ramp approaches only (hero bridge crest excluded).
      if (
        sampleDeckY(frames, ys, s - grateHalfL) > 0.97 ||
        sampleDeckY(frames, ys, s) > 0.97 ||
        sampleDeckY(frames, ys, s + grateHalfL) > 0.97
      ) {
        return false;
      }
      return true;
    };
    const tryGrate = (side: -1 | 1, s: number, shade: number): void => {
      const a = s - grateHalfL;
      const b = s + grateHalfL;
      const list = side < 0 ? gratePos['-1']! : gratePos['1']!;
      for (let k = 0; k < list.length; k++) {
        const other = list[k]!;
        if (other + grateHalfL > a - 0.9 && other - grateHalfL < b + 0.9) return;
      }
      if (!grateAllowed(s)) return;
      emitGrateAt(s, side, shade);
      list.push(s);
    };

    for (let si = 0; si < 2; si++) {
      const side: -1 | 1 = si === 0 ? -1 : 1;
      const rng = mulberry32(hashString32(`gutter:${road.id}:${side}`));
      let s = 8 + rng() * 16;
      while (s < totalLength - 4) {
        const spacing = 28 + rng() * 8;
        const shade = 0.84 + rng() * 0.14;
        if (
          !stationBlockedForDetails(deck, ranges, s - grateHalfL) &&
          !stationBlockedForDetails(deck, ranges, s + grateHalfL)
        ) {
          emitGrateAt(s, side, shade);
          (side < 0 ? gratePos['-1']! : gratePos['1']!).push(s);
        }
        s += spacing;
      }
      // Junction-corner grates tucked just outside every junction box.
      for (let k = 0; k < ranges.length; k++) {
        const r = ranges[k]!;
        tryGrate(side, r.minS - 1.35, 0.84 + 0.14 * hashPos(r.minS * 0.7 + side, road.id.length));
        tryGrate(side, r.maxS + 1.35, 0.84 + 0.14 * hashPos(r.maxS * 0.7 - side, road.id.length));
      }
      // Bridge-approach grates at the foot of every elevated span.
      if (deck.hasElevatedSpan) {
        for (let k = 0; k < deck.elevatedSpans.length; k++) {
          const span = deck.elevatedSpans[k]!;
          const s0 = frames[span.i0]?.s ?? 0;
          const s1 = frames[span.i1]?.s ?? totalLength;
          tryGrate(side, s0 - 2.2, 0.88);
          tryGrate(side, s1 + 2.2, 0.88);
        }
      }
    }

    // --- Circular cast-iron manhole covers along motor lanes ---
    const rngM = mulberry32(hashString32(`manhole:${road.id}`));
    const laneCount = effectiveLaneCount(road, spec);
    const lanesPerSide = Math.max(1, Math.floor(laneCount / 2));
    const bikeLaneW = spec.bikeLaneWidth > 0 ? Math.min(spec.bikeLaneWidth, halfWidth - 1.2) : 0;
    const motorHalf = Math.max(1.0, halfWidth - bikeLaneW);
    const laneW = motorHalf / lanesPerSide;
    const laneCenters: number[] = [0];
    for (let sign = -1; sign <= 1; sign += 2) {
      for (let j = 0; j < lanesPerSide; j++) {
        const c = sign * laneW * (j + 0.5);
        if (Math.abs(c) > 0.7 && Math.abs(c) < halfWidth - 0.75) laneCenters.push(c);
      }
    }
    let sm = 14 + rngM() * 18;
    while (sm < totalLength - 4) {
      const spacing = 38 + rngM() * 20;
      if (
        !stationBlockedForDetails(deck, ranges, sm - MANHOLE_RADIUS_M) &&
        !stationBlockedForDetails(deck, ranges, sm) &&
        !stationBlockedForDetails(deck, ranges, sm + MANHOLE_RADIUS_M)
      ) {
        const station = sampleStation(frames, ys, sm);
        const pick = laneCenters[Math.floor(rngM() * laneCenters.length) % laneCenters.length] ?? 0;
        const lat = clamp(pick, -(halfWidth - 0.8), halfWidth - 0.8);
        const cx = station.x + station.rx * lat;
        const cz = station.z + station.rz * lat;
        const yAt = (dx: number, dz: number): number => {
          const ds = dx * station.tx + dz * station.tz;
          return sampleDeckY(frames, ys, sm + ds) + GUTTER_DETAIL_Y;
        };
        emitManholeAt(cx, cz, yAt, 0.86 + rngM() * 0.1, 0.9 + rngM() * 0.08);
      }
      sm += spacing;
    }
  }

  // --- Junction-interior manholes on major approaches ---
  for (const inter of intersections) {
    const ring = intersectionPolygon(inter, roadById);
    if (!ring || ring.length < 3) continue;
    let mainDeck: DeckSample | null = null;
    let mainRoad: RoadRecord | null = null;
    let mainWidth = 0;
    for (const rid of inter.road_ids ?? []) {
      const d = decks.get(rid);
      const r = roadById.get(rid);
      if (!d || !r || d.frames.length < 2 || d.sidewalkWidth <= 0.05) continue;
      const w = Number.isFinite(r.width_m) ? r.width_m : d.width;
      if (w > mainWidth) {
        mainWidth = w;
        mainDeck = d;
        mainRoad = r;
      }
    }
    if (!mainDeck || !mainRoad || mainWidth < 9.5) continue;
    const { frames, ys, halfWidth, totalLength } = mainDeck;
    let cx = 0;
    let cz = 0;
    for (let i = 0; i < ring.length; i++) {
      cx += ring[i]![0];
      cz += ring[i]![1];
    }
    cx /= ring.length;
    cz /= ring.length;
    let bestD2 = Infinity;
    let bestS = 0;
    for (let i = 1; i < frames.length; i++) {
      const a = frames[i - 1]!;
      const b = frames[i]!;
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const l2 = dx * dx + dz * dz;
      const t = l2 > 1e-9 ? clamp(((cx - a.x) * dx + (cz - a.z) * dz) / l2, 0, 1) : 0;
      const px = a.x + dx * t;
      const pz = a.z + dz * t;
      const d2 = (px - cx) * (px - cx) + (pz - cz) * (pz - cz);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestS = a.s + (b.s - a.s) * t;
      }
    }
    if (Math.sqrt(bestD2) > halfWidth + 2) continue;
    const mainSpec = profileSpecFor(mainRoad.profile_id);
    const mainLanes = effectiveLaneCount(mainRoad, mainSpec);
    const mainLanesPerSide = Math.max(1, Math.floor(mainLanes / 2));
    const mainBikeW =
      mainSpec.bikeLaneWidth > 0 ? Math.min(mainSpec.bikeLaneWidth, halfWidth - 1.2) : 0;
    const mainLaneW = Math.max(1.4, (halfWidth - mainBikeW) / mainLanesPerSide);
    const candidates: Array<[number, number]> = [
      [bestS - 2.4, mainLaneW * 0.5],
      [bestS + 2.6, -mainLaneW * 0.5],
      [bestS + 0.5, mainLaneW * 1.5],
      [bestS - 0.7, -mainLaneW * 1.5],
    ];
    let placed = 0;
    for (let ci = 0; ci < candidates.length && placed < 2; ci++) {
      const sPos = candidates[ci]![0];
      const lat = candidates[ci]![1];
      if (sPos < 1 || sPos > totalLength - 1) continue;
      const st = sampleStation(frames, ys, sPos);
      const px = st.x + st.rx * lat;
      const pz = st.z + st.rz * lat;
      if (!pointInRing(px, pz, ring)) continue;
      // Keep clear of the polygon edge so the rim never overhangs the kerb.
      let edgeClear = true;
      const minEdge = MANHOLE_RIM_RADIUS_M + 0.3;
      for (let k = 0; k < ring.length; k++) {
        const a = ring[k]!;
        const b = ring[(k + 1) % ring.length]!;
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const l2 = dx * dx + dz * dz;
        const t = l2 > 1e-9 ? clamp(((px - a[0]) * dx + (pz - a[1]) * dz) / l2, 0, 1) : 0;
        const qx = a[0] + dx * t;
        const qz = a[1] + dz * t;
        if (Math.hypot(px - qx, pz - qz) < minEdge) {
          edgeClear = false;
          break;
        }
      }
      if (!edgeClear) continue;
      const yAt = (dx: number, dz: number): number => {
        const sSample = sPos + dx * st.tx + dz * st.tz;
        return (
          Math.max(sampleDeckY(frames, ys, sSample), INTERSECTION_Y) + GUTTER_DETAIL_Y
        );
      };
      emitManholeAt(px, pz, yAt, 0.9, 0.95);
      placed++;
    }
  }
}

type SurfacePointFn = (sPos: number, lat: number) => Vec3;

/**
 * Emit a flat thermoplastic paint quad subdivided along s (`<= 0.8 m` steps)
 * so the marking follows the local road / ramp surface closely instead of a
 * single 3.2 m chord that dips under the road's triangulation at grazing angles.
 */
function emitPaintQuad(
  acc: GeoAccumulator,
  surfacePoint: SurfacePointFn,
  sA: number,
  sB: number,
  lat0: number,
  lat1: number,
  col: RGB,
  maxStep = 0.8,
): void {
  const len = Math.abs(sB - sA);
  const steps = Math.max(1, Math.ceil(len / maxStep));
  for (let k = 0; k < steps; k++) {
    const s0 = sA + ((sB - sA) * k) / steps;
    const s1 = sA + ((sB - sA) * (k + 1)) / steps;
    acc.addQuad(
      surfacePoint(s0, lat0),
      surfacePoint(s1, lat0),
      surfacePoint(s1, lat1),
      surfacePoint(s0, lat1),
      col,
      undefined,
      UP,
    );
  }
}

/** Zebra crosswalk bars across the carriageway between sInner → sOuter. */
function emitZebraBars(
  acc: GeoAccumulator,
  surfacePoint: SurfacePointFn,
  sInner: number,
  sOuter: number,
  halfWidth: number,
  laneCount: number,
  paintBase: RGB,
  seed: number,
): void {
  const barPitch = CROSSWALK_BAR_WIDTH_M + CROSSWALK_GAP_M;
  const cwMid = (sInner + sOuter) * 0.5;
  const laneW = (halfWidth * 2) / Math.max(2, laneCount);
  const trackOffset = Math.min(0.8, laneW * 0.27);
  const trackHalf = Math.max(0.22, Math.min(0.4, laneW * 0.12));
  const lateralLimit = Math.max(0.9, halfWidth - 0.3);
  const barCount = Math.floor((2 * lateralLimit + CROSSWALK_GAP_M) / barPitch + 1e-6);
  if (barCount < 1) return;
  const totalAcross = barCount * CROSSWALK_BAR_WIDTH_M + (barCount - 1) * CROSSWALK_GAP_M;
  const startLat = -totalAcross * 0.5 + CROSSWALK_BAR_WIDTH_M * 0.5;
  for (let b = 0; b < barCount; b++) {
    const latC = startLat + b * barPitch;
    // Subtle tire-track darkening under wheel paths.
    let track = 0;
    for (let l = 0; l < laneCount; l++) {
      const laneCenter = -halfWidth + (l + 0.5) * laneW;
      const near = Math.min(
        Math.abs(latC - (laneCenter - trackOffset)),
        Math.abs(latC - (laneCenter + trackOffset)),
      );
      const t = clamp(1 - near / trackHalf, 0, 1);
      if (t > track) track = t;
    }
    const weather = 0.94 + 0.06 * hashPos(cwMid * 1.7 + latC * 3.1 + seed, latC * 5.3 - cwMid * 0.9);
    const shade = 0.98 * (1 - 0.16 * track) * weather;
    const col = rgbScale(paintBase, shade);
    const lat0 = latC - CROSSWALK_BAR_WIDTH_M * 0.5;
    const lat1 = latC + CROSSWALK_BAR_WIDTH_M * 0.5;
    emitPaintQuad(acc, surfacePoint, sInner, sOuter, lat0, lat1, col);
  }
}

/** 0.42 m transverse stop line across one approach half of the carriageway. */
function emitStopLine(
  acc: GeoAccumulator,
  surfacePoint: SurfacePointFn,
  sNear: number,
  sFar: number,
  halfWidth: number,
  positiveHalf: boolean,
  paintBase: RGB,
  seed: number,
): void {
  const latExtent = Math.max(0.9, halfWidth - 0.25);
  const innerEdge = 0.15;
  // Traffic keeps right: the stop line only covers the approaching half.
  const latA = positiveHalf ? innerEdge : -latExtent;
  const latB = positiveHalf ? latExtent : -innerEdge;
  const stopMid = (sNear + sFar) * 0.5;
  const stopShade = 0.88 + 0.06 * hashPos(stopMid * 1.3 + seed, 1.7);
  emitPaintQuad(acc, surfacePoint, sNear, sFar, latA, latB, rgbScale(paintBase, stopShade));
}

type LaneArrowKind = 'straight' | 'left' | 'right' | 'straight_left' | 'straight_right';

/**
 * Crisp thermoplastic direction arrow (`直行 / 左转 / 右转 / 直左 / 直右`) in
 * one approach lane. Geometry is authored in driver-local coordinates
 * (u along travel, v to the driver's right) and mapped to world (s, lat), so
 * both intersection approach directions orient correctly.
 */
function emitLaneArrow(
  acc: GeoAccumulator,
  surfacePoint: SurfacePointFn,
  sCenter: number,
  travelDir: 1 | -1,
  latCenter: number,
  laneW: number,
  kind: LaneArrowKind,
  col: RGB,
): void {
  const fitLaneW = Math.min(laneW, 2.6);
  const L = clamp(fitLaneW * 1.18, 2.2, 2.9);
  const headLen = Math.min(0.82, L * 0.34);
  const headHalf = Math.min(0.36, fitLaneW * 0.17);
  const shaftHalf = Math.min(0.11, fitLaneW * 0.05);
  const branchOut = Math.min(0.44, fitLaneW * 0.19);
  const armHeadLen = Math.min(0.42, fitLaneW * 0.18);
  const branchW = Math.max(0.075, shaftHalf * 1.05);
  const headBaseHalf = Math.min(0.28, fitLaneW * 0.12);

  const pt = (u: number, v: number): Vec3 =>
    surfacePoint(sCenter + travelDir * (u - L * 0.5), latCenter + travelDir * v);

  const emitRectU = (uA: number, uB: number, vA: number, vB: number): void => {
    if (uB - uA < 1e-4 || vB - vA < 1e-4) return;
    const steps = Math.max(1, Math.ceil((uB - uA) / 0.8));
    for (let k = 0; k < steps; k++) {
      const u0 = uA + ((uB - uA) * k) / steps;
      const u1 = uA + ((uB - uA) * (k + 1)) / steps;
      acc.addQuad(pt(u0, vA), pt(u1, vA), pt(u1, vB), pt(u0, vB), col, undefined, UP);
    }
  };
  const emitRectV = (uA: number, uB: number, vA: number, vB: number): void => {
    const lvA = Math.min(vA, vB);
    const lvB = Math.max(vA, vB);
    if (uB - uA < 1e-4 || lvB - lvA < 1e-4) return;
    acc.addQuad(pt(uA, lvA), pt(uA, lvB), pt(uB, lvB), pt(uB, lvA), col, undefined, UP);
  };
  const emitTri = (
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    u2: number,
    v2: number,
  ): void => {
    acc.addTriangle(pt(u0, v0), pt(u1, v1), pt(u2, v2), col, UP);
  };
  const emitStraightHead = (): void => {
    emitRectU(0, L - headLen, -shaftHalf, shaftHalf);
    emitTri(L - headLen, -headHalf, L - headLen, headHalf, L, 0);
  };
  const emitBranch = (sign: 1 | -1, uMid: number): void => {
    const uA = Math.max(0, uMid - branchW);
    const uB = Math.min(L - headLen, uMid + branchW);
    emitRectV(uA, uB, 0, sign * branchOut);
    const uC = (uA + uB) * 0.5;
    emitTri(
      uC - headBaseHalf,
      sign * branchOut,
      uC + headBaseHalf,
      sign * branchOut,
      uC,
      sign * (branchOut + armHeadLen),
    );
  };

  if (kind === 'straight') {
    emitStraightHead();
  } else if (kind === 'straight_left' || kind === 'straight_right') {
    emitStraightHead();
    emitBranch(kind === 'straight_right' ? 1 : -1, L * 0.48);
  } else {
    // Dedicated turn arrow: forward stem + lateral arm + arrowhead.
    const sign: 1 | -1 = kind === 'right' ? 1 : -1;
    const stemLen = L * 0.8;
    emitRectU(0, stemLen, -shaftHalf, shaftHalf);
    const uA = stemLen - 2 * branchW;
    const uB = stemLen;
    emitRectV(uA, uB, 0, sign * branchOut);
    const uC = (uA + uB) * 0.5;
    emitTri(
      uC - headBaseHalf,
      sign * branchOut,
      uC + headBaseHalf,
      sign * branchOut,
      uC,
      sign * (branchOut + armHeadLen),
    );
  }
}

/**
 * Batched thermoplastic intersection markings: zebra crosswalk bars
 * (0.45 m × 3.2 m, 0.45 m gap) + 0.42 m stop line 1.25 m behind the crosswalk
 * + directional lane arrows (直行 / 左转 / 右转 / 直左 / 直右) upstream of the
 * stop line on every qualifying approach, placed just outside the junction
 * polygon and clamped inside the carriageway. Includes narrow cross-streets
 * (e.g. 西支河北路 / 西支河南路) and bridgehead ramp crossings (low ramps only
 * — the hero bridge crest stays unmarked).
 */
function appendIntersectionMarkings(
  intersections: readonly IntersectionRecord[],
  roadById: Map<string, RoadRecord>,
  decks: ReadonlyMap<string, DeckSample>,
  acc: GeoAccumulator,
  prepared: Map<IntersectionRecord, PreparedIntersection>,
  crossingCache: CrossingCache,
): void {
  const paintBase = hexToRgb('#dcdad2', '#dcdad2');

  for (const inter of intersections) {
    const prep = prepared.get(inter);
    if (!prep) continue;
    for (const rid of inter.road_ids ?? []) {
      const road = roadById.get(rid);
      if (!road) continue;
      const deck = decks.get(rid);
      if (!deck || deck.frames.length < 2) continue;
      const spec = profileSpecFor(road.profile_id);
      const roadWidth = Number.isFinite(road.width_m) ? road.width_m : deck.width;
      // Every real junction approach gets a crossing — including 5 m cross
      // streets (西支河北/南路) that use the riverside_trail_alley profile.
      if (roadWidth < 4.5) continue;
      const crossings = crossingsFor(prep, crossingCache, inter, rid, deck);
      if (crossings.length === 0) continue;

      const { frames, ys, halfWidth, totalLength } = deck;
      const laneCount = effectiveLaneCount(road, spec);
      /** Marking vertex conforming to the exact local road / ramp surface. */
      const surfacePoint: SurfacePointFn = (sPos, lat) => {
        const st = sampleStation(frames, ys, sPos);
        return [st.x + st.rx * lat, st.y + MARKING_LIFT_M, st.z + st.rz * lat];
      };

      for (let ci = 0; ci < crossings.length; ci++) {
        const crossing = crossings[ci]!;
        // Outside of the junction polygon lies toward -s for an entry crossing.
        const dir = crossing.entering ? -1 : 1;
        const cwInner = crossing.s + dir * CROSSWALK_EDGE_GAP_M;
        const cwOuter = cwInner + dir * CROSSWALK_LENGTH_M;
        const stopNear = cwOuter + dir * STOP_LINE_BACK_M;
        const stopFar = stopNear + dir * STOP_LINE_WIDTH_M;
        const bandMin = Math.min(cwInner, cwOuter, stopNear, stopFar);
        const bandMax = Math.max(cwInner, cwOuter, stopNear, stopFar);
        if (bandMin < 0.6 || bandMax > totalLength - 0.6) continue;

        const cwMid = (cwInner + cwOuter) * 0.5;
        const stopMid = (stopNear + stopFar) * 0.5;
        // Skip crossings placed high on a bridge deck / bridge crest; low
        // bridgehead ramps (y <= 0.97 m — the south approach of int_0089 and
        // the north bridgehead side of int_0094) keep their zebra crossing so
        // every bridgehead reads as a full four-approach junction.
        let elevated = false;
        for (const sProbe of [cwInner, cwMid, cwOuter, stopMid]) {
          if (sampleDeckY(frames, ys, sProbe) > 0.97) {
            elevated = true;
            break;
          }
        }
        if (elevated) continue;

        // --- Zebra crosswalk bars across the approach ---
        emitZebraBars(acc, surfacePoint, cwInner, cwOuter, halfWidth, laneCount, paintBase, ci * 0.41);

        // --- 0.42 m transverse stop line 1.25 m behind the crosswalk ---
        emitStopLine(acc, surfacePoint, stopNear, stopFar, halfWidth, dir < 0, paintBase, ci);

        // --- Directional lane arrows upstream of the stop line ---
        if (roadWidth >= 6.5) {
          const lanesPerSide = Math.max(1, Math.floor(laneCount / 2));
          const bikeW =
            spec.bikeLaneWidth > 0 ? Math.min(spec.bikeLaneWidth, halfWidth - 1.2) : 0;
          const motorHalf = Math.max(1.2, halfWidth - bikeW);
          const laneW = motorHalf / lanesPerSide;
          if (laneW >= 1.6) {
            const fitLaneW = Math.min(laneW, 2.6);
            const arrowLen = clamp(fitLaneW * 1.18, 2.2, 2.9);
            const travelDir: 1 | -1 = crossing.entering ? 1 : -1;
            const arrowCenterS = stopFar - travelDir * (ARROW_STOP_GAP_M + arrowLen * 0.5);
            const a0 = arrowCenterS - arrowLen * 0.5 - 0.2;
            const a1 = arrowCenterS + arrowLen * 0.5 + 0.2;
            const minArrowS = Math.min(a0, a1);
            const maxArrowS = Math.max(a0, a1);
            let arrowOk = minArrowS > 0.8 && maxArrowS < totalLength - 0.8;
            if (arrowOk) {
              for (const sp of [minArrowS, arrowCenterS, maxArrowS]) {
                if (sampleDeckY(frames, ys, sp) > 0.97) {
                  arrowOk = false;
                  break;
                }
              }
            }
            if (arrowOk && spec.dashedLanes) {
              // Keep clear of the road shader's periodic straight arrows
              // (64 m period, 4.2 m long, starting at s ≡ 26 m).
              const k0 = Math.floor((minArrowS - 30.2) / 64);
              const k1 = Math.floor(maxArrowS / 64);
              for (let k = k0; k <= k1; k++) {
                const w0 = 26 + k * 64;
                const w1 = w0 + 4.2;
                if (maxArrowS > w0 - 0.25 && minArrowS < w1 + 0.25) {
                  arrowOk = false;
                  break;
                }
              }
            }
            if (arrowOk) {
              const approachSign = travelDir;
              const pattern = (ci + rid.length) % 3;
              for (let j = 0; j < lanesPerSide; j++) {
                let kind: LaneArrowKind;
                if (lanesPerSide === 1) {
                  kind = pattern === 1 ? 'straight_left' : 'straight';
                } else if (j === 0) {
                  kind = pattern === 1 ? 'straight_left' : 'left';
                } else if (j === lanesPerSide - 1) {
                  kind = pattern === 0 ? 'straight' : 'straight_right';
                } else {
                  kind = 'straight';
                }
                const latC = approachSign * laneW * (j + 0.5);
                const shade = 0.9 + 0.06 * hashPos(arrowCenterS * 0.7 + j, ci + 1.3);
                emitLaneArrow(
                  acc,
                  surfacePoint,
                  arrowCenterS,
                  travelDir,
                  latC,
                  laneW,
                  kind,
                  rgbScale(paintBase, shade),
                );
              }
            }
          }
        }
      }
    }
  }
}

interface CrosswalkBand {
  inner: number;
  outer: number;
}

/**
 * Periodic mid-block zebra crossings for flat roads whose profile enables
 * crosswalks. The road shader's analytic crossings are switched off (they
 * erode into confetti at distance); these bands are emitted as crisp geometry
 * and matched by a no-paint window on the ribbon (double-yellow / lane lines
 * break cleanly around each crossing).
 */
function computePeriodicCrossingBands(
  deck: DeckSample,
  spec: ProfileSpec,
  junctionRanges: readonly SInterval[],
): CrosswalkBand[] {
  const bands: CrosswalkBand[] = [];
  if (!spec.crosswalks || spec.crosswalkPeriod <= 0) return bands;
  const { frames, ys, totalLength } = deck;
  const period = spec.crosswalkPeriod;
  const offset = Math.max(0, spec.crosswalkOffset);
  for (let s0 = offset; s0 + CROSSWALK_LENGTH_M + 3.5 < totalLength; s0 += period) {
    const inner = s0;
    const outer = s0 + CROSSWALK_LENGTH_M;
    // Keep clear of junction approaches (their own crossings / stop lines live there).
    let nearJunction = false;
    for (let k = 0; k < junctionRanges.length; k++) {
      const r = junctionRanges[k]!;
      if (inner <= r.maxS + 9.5 && outer >= r.minS - 9.5) {
        nearJunction = true;
        break;
      }
    }
    if (nearJunction) continue;
    // Flat ground only: bridge decks / ramps stay unmarked.
    let elevated = false;
    for (const probe of [inner - 1.2, inner, (inner + outer) * 0.5, outer, outer + 1.2]) {
      if (probe < 0 || probe > totalLength || sampleDeckY(frames, ys, probe) > 0.03) {
        elevated = true;
        break;
      }
    }
    if (elevated) continue;
    bands.push({ inner, outer });
  }
  return bands;
}

function appendPeriodicCrossings(
  roads: readonly RoadRecord[],
  decks: ReadonlyMap<string, DeckSample>,
  intersectionRanges: ReadonlyMap<string, SInterval[]>,
  acc: GeoAccumulator,
  periodicBandsByRoad: ReadonlyMap<string, CrosswalkBand[]>,
): void {
  const paintBase = hexToRgb('#dcdad2', '#dcdad2');
  for (const road of roads) {
    if (road.tunnel === true) continue;
    const deck = decks.get(road.id);
    if (!deck || deck.frames.length < 2) continue;
    const spec = profileSpecFor(road.profile_id);
    const bands =
      periodicBandsByRoad.get(road.id) ??
      computePeriodicCrossingBands(deck, spec, intersectionRanges.get(road.id) ?? []);
    if (bands.length === 0) continue;
    const { frames, ys, halfWidth } = deck;
    const laneCount = effectiveLaneCount(road, spec);
    const surfacePoint: SurfacePointFn = (sPos, lat) => {
      const st = sampleStation(frames, ys, sPos);
      return [st.x + st.rx * lat, st.y + MARKING_LIFT_M, st.z + st.rz * lat];
    };
    for (let i = 0; i < bands.length; i++) {
      const b = bands[i]!;
      emitZebraBars(acc, surfacePoint, b.inner, b.outer, halfWidth, laneCount, paintBase, 10 + i * 0.37);
      // Stop lines 1.25 m upstream of the zebra bars (0.42 m thick):
      // right half before the crossing / left half after it.
      emitStopLine(
        acc,
        surfacePoint,
        b.inner - STOP_LINE_BACK_M - STOP_LINE_WIDTH_M,
        b.inner - STOP_LINE_BACK_M,
        halfWidth,
        true,
        paintBase,
        i,
      );
      emitStopLine(
        acc,
        surfacePoint,
        b.outer + STOP_LINE_BACK_M,
        b.outer + STOP_LINE_BACK_M + STOP_LINE_WIDTH_M,
        halfWidth,
        false,
        paintBase,
        i,
      );
    }
  }
}

/** Minor profiles without shader lane paint (get worn shoulder / centre marks). */
const MINOR_MARKING_PROFILES: ReadonlySet<string> = new Set([
  'riverside_trail_alley',
  'secondary_branch',
  'custom',
]);

/**
 * Subtle worn shoulder edge lines + (where no shader double-yellow exists)
 * a faded dashed centre line for secondary / minor cross-streets, so they
 * read as paved roadways rather than flat featureless ribbons from the air.
 * Every vertex conforms to the exact local carriageway elevation.
 */
function appendMinorRoadMarkings(
  roads: readonly RoadRecord[],
  decks: ReadonlyMap<string, DeckSample>,
  paintGapsByRoad: ReadonlyMap<string, SInterval[]>,
  acc: GeoAccumulator,
): void {
  const paintBase = hexToRgb('#dcdad2', '#dcdad2');

  for (const road of roads) {
    if (road.tunnel === true) continue;
    const profileId = road.profile_id ?? 'custom';
    if (!MINOR_MARKING_PROFILES.has(profileId)) continue;
    const deck = decks.get(road.id);
    if (!deck || deck.frames.length < 2) continue;
    const spec = profileSpecFor(profileId);
    const { frames, ys, halfWidth, totalLength } = deck;
    if (totalLength < 14) continue;
    const gaps = paintGapsByRoad.get(road.id) ?? [];
    const open = clipOpenIntervals(gaps, 1.5, totalLength - 1.5);

    const surfacePoint = (sPos: number, lat: number): Vec3 => {
      const st = sampleStation(frames, ys, sPos);
      return [st.x + st.rx * lat, st.y + MARKING_LIFT_M, st.z + st.rz * lat];
    };
    const isFlatSpan = (a: number, b: number): boolean => {
      const mid = (a + b) * 0.5;
      if (
        sampleDeckY(frames, ys, a) > 0.03 ||
        sampleDeckY(frames, ys, mid) > 0.03 ||
        sampleDeckY(frames, ys, b) > 0.03
      ) {
        return false;
      }
      if (stationInElevatedSpan(deck, a, 1.0) || stationInElevatedSpan(deck, b, 1.0)) return false;
      return true;
    };
    // Split open intervals into flat (non-bridge) spans at <= 2.5 m chunks.
    const flatOpen: SInterval[] = [];
    for (let k = 0; k < open.length; k++) {
      const iv = open[k]!;
      const len = iv.maxS - iv.minS;
      if (len <= 0.05) continue;
      const chunks = Math.max(1, Math.ceil(len / 2.5));
      let curStart: number | null = null;
      for (let c = 0; c < chunks; c++) {
        const a = iv.minS + (len * c) / chunks;
        const b = iv.minS + (len * (c + 1)) / chunks;
        if (isFlatSpan(a, b)) {
          if (curStart === null) curStart = a;
        } else if (curStart !== null) {
          flatOpen.push({ minS: curStart, maxS: a });
          curStart = null;
        }
      }
      if (curStart !== null) flatOpen.push({ minS: curStart, maxS: iv.maxS });
    }
    const isSecondary = profileId === 'secondary_branch';

    if (isSecondary) {
      // --- Crisp shoulder edge lines (0.12 m) ---
      const edgeLat = Math.max(0.4, halfWidth - SECONDARY_EDGE_LINE_INSET_M);
      if (edgeLat > 0.35) {
        for (const side of [-1, 1] as const) {
          const latC = side * edgeLat;
          const halfW = SECONDARY_EDGE_LINE_WIDTH_M * 0.5;
          for (let k = 0; k < flatOpen.length; k++) {
            const iv = flatOpen[k]!;
            if (iv.maxS - iv.minS < 0.2) continue;
            const weather = 0.88 + 0.08 * hashPos(iv.minS * 0.31 + side * 7.1, iv.maxS * 0.43);
            const col = rgbScale(paintBase, 0.92 * weather);
            emitPaintQuad(acc, surfacePoint, iv.minS, iv.maxS, latC - halfW, latC + halfW, col, 2.5);
          }
        }
      }
      // --- Crisp dashed centre line (2.4 m / 3.6 m, 0.15 m) ---
      const dashLen = MINOR_CENTER_DASH_LEN_M;
      const pitch = dashLen + MINOR_CENTER_DASH_GAP_M;
      const halfW = SECONDARY_CENTER_LINE_WIDTH_M * 0.5;
      for (let s = 3.0; s + dashLen < totalLength - 3.0; s += pitch) {
        const dashA = s;
        const dashB = s + dashLen;
        const weather = 0.9 + 0.06 * hashPos(s * 0.71, 2.3);
        const col = rgbScale(paintBase, 0.92 * weather);
        for (let k = 0; k < flatOpen.length; k++) {
          const iv = flatOpen[k]!;
          const a = Math.max(dashA, iv.minS);
          const b = Math.min(dashB, iv.maxS);
          if (b - a < 0.25) continue;
          emitPaintQuad(acc, surfacePoint, a, b, -halfW, halfW, col, 1.5);
        }
      }
    } else {
      // --- Riverside / custom: previous worn shoulder + faded centre look,
      // now exact-clipped against the shared paint gaps ---
      const edgeLat = Math.max(0.4, halfWidth - MINOR_EDGE_LINE_INSET_M);
      if (edgeLat > 0.35) {
        for (const side of [-1, 1] as const) {
          const latC = side * edgeLat;
          const halfW = MINOR_EDGE_LINE_WIDTH_M * 0.5;
          for (let k = 0; k < flatOpen.length; k++) {
            const iv = flatOpen[k]!;
            if (iv.maxS - iv.minS < 0.2) continue;
            const weather = 0.78 + 0.12 * hashPos(iv.minS * 0.31 + side * 7.1, iv.maxS * 0.43);
            const col = rgbScale(paintBase, 0.92 * weather);
            emitPaintQuad(acc, surfacePoint, iv.minS, iv.maxS, latC - halfW, latC + halfW, col, 2.5);
          }
        }
      }
      if (!spec.doubleYellow) {
        const dashLen = MINOR_CENTER_DASH_LEN_M;
        const pitch = dashLen + MINOR_CENTER_DASH_GAP_M;
        const halfW = MINOR_CENTER_DASH_WIDTH_M * 0.5;
        for (let s = 3.0; s + dashLen < totalLength - 3.0; s += pitch) {
          const dashA = s;
          const dashB = s + dashLen;
          const weather = 0.7 + 0.14 * hashPos(s * 0.71, 2.3);
          const col = rgbScale(paintBase, 0.9 * weather);
          for (let k = 0; k < flatOpen.length; k++) {
            const iv = flatOpen[k]!;
            const a = Math.max(dashA, iv.minS);
            const b = Math.min(dashB, iv.maxS);
            if (b - a < 0.25) continue;
            emitPaintQuad(acc, surfacePoint, a, b, -halfW, halfW, col, 1.5);
          }
        }
      }
    }
  }
}

/**
 * Light-grey concrete drainage gutter strips (边沟 / 平石) tucked flush along
 * the kerb bases of arterial / old-town main corridors. Emitted into the
 * existing thermoplastic marking accumulator (same mesh / draw call) at a
 * lower lift than paint so white lines remain crisp on top.
 */
function appendGutterStrips(
  roads: readonly RoadRecord[],
  decks: ReadonlyMap<string, DeckSample>,
  intersectionRanges: ReadonlyMap<string, SInterval[]>,
  acc: GeoAccumulator,
): void {
  for (const road of roads) {
    if (road.tunnel === true) continue;
    const profileId = road.profile_id ?? 'custom';
    if (profileId !== 'arterial_4lane' && profileId !== 'old_town_commercial') continue;
    const deck = decks.get(road.id);
    if (!deck || deck.frames.length < 2 || deck.sidewalkWidth <= 0.05) continue;
    const { frames, ys, halfWidth } = deck;
    if (halfWidth < 2.4) continue;
    const ranges = intersectionRanges.get(road.id) ?? [];
    const latCurbAbs = halfWidth - 0.03;
    const latRoadAbs = Math.max(0.6, latCurbAbs - GUTTER_STRIP_WIDTH_M);
    for (let sideIdx = 0; sideIdx < 2; sideIdx++) {
      const side = sideIdx === 0 ? -1 : 1;
      const latCurb = side * latCurbAbs;
      const latRoad = side * latRoadAbs;
      for (let i = 0; i < frames.length - 1; i++) {
        const f0 = frames[i]!;
        const f1 = frames[i + 1]!;
        const s0 = f0.s;
        const s1 = f1.s;
        if (s1 - s0 < 0.05) continue;
        let segs: SInterval[] = [{ minS: s0, maxS: s1 }];
        for (let k = 0; k < ranges.length; k++) {
          const r = ranges[k]!;
          const next: SInterval[] = [];
          for (let j = 0; j < segs.length; j++) {
            const seg = segs[j]!;
            if (r.maxS <= seg.minS || r.minS >= seg.maxS) {
              next.push(seg);
              continue;
            }
            if (r.minS > seg.minS) next.push({ minS: seg.minS, maxS: r.minS });
            if (r.maxS < seg.maxS) next.push({ minS: r.maxS, maxS: seg.maxS });
          }
          segs = next;
          if (segs.length === 0) break;
        }
        const segLen = Math.max(1e-6, s1 - s0);
        for (let j = 0; j < segs.length; j++) {
          const seg = segs[j]!;
          if (seg.maxS - seg.minS < 0.15) continue;
          const pointAt = (sPos: number, lat: number): Vec3 => {
            const t = clamp((sPos - s0) / segLen, 0, 1);
            const x = f0.x + (f1.x - f0.x) * t;
            const z = f0.z + (f1.z - f0.z) * t;
            const rx = f0.rx + (f1.rx - f0.rx) * t;
            const rz = f0.rz + (f1.rz - f0.rz) * t;
            const y = (ys[i] ?? 0) + ((ys[i + 1] ?? 0) - (ys[i] ?? 0)) * t + GUTTER_STRIP_LIFT_M;
            return [x + rx * lat, y, z + rz * lat];
          };
          const weather = 0.9 + 0.16 * hashPos(seg.minS * 0.37 + side * 5.3, seg.maxS * 0.21);
          const col = rgbScale(GUTTER_STRIP_TONE, weather);
          acc.addQuad(
            pointAt(seg.minS, latCurb),
            pointAt(seg.maxS, latCurb),
            pointAt(seg.maxS, latRoad),
            pointAt(seg.minS, latRoad),
            col,
            undefined,
            UP,
          );
        }
      }
    }
  }
}

/** Open sub-intervals of [lo, hi] outside the sorted merged `gaps`. */
function clipOpenIntervals(gaps: readonly SInterval[], lo: number, hi: number): SInterval[] {
  const out: SInterval[] = [];
  if (hi <= lo) return out;
  let cursor = lo;
  for (let i = 0; i < gaps.length; i++) {
    const g = gaps[i]!;
    if (g.maxS <= cursor) continue;
    if (g.minS >= hi) break;
    const gs = Math.max(g.minS, lo);
    if (gs > cursor) out.push({ minS: cursor, maxS: gs });
    if (g.maxS > cursor) cursor = g.maxS;
    if (cursor >= hi) break;
  }
  if (cursor < hi) out.push({ minS: cursor, maxS: hi });
  return out;
}

/**
 * Stencil quads use flat vertex colours (no texture map), so UVs are unused;
 * constant (0,0) corners mark stencil triangles for the winding audit and
 * avoid per-quad default-UV bookkeeping.
 */
const STENCIL_UV: QuadUVs = [
  [0, 0],
  [0, 0],
  [0, 0],
  [0, 0],
];

/** Flat-capped tube quad in stencil-local (u, v) coordinates. */
function emitStencilTube(
  acc: GeoAccumulator,
  mapPt: (u: number, v: number) => Vec3,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  halfW: number,
  col: RGB,
): void {
  const du = u1 - u0;
  const dv = v1 - v0;
  const len = Math.hypot(du, dv) || 1;
  const nx = (-dv / len) * halfW;
  const ny = (du / len) * halfW;
  acc.addQuad(
    mapPt(u0 + nx, v0 + ny),
    mapPt(u1 + nx, v1 + ny),
    mapPt(u1 - nx, v1 - ny),
    mapPt(u0 - nx, v0 - ny),
    col,
    STENCIL_UV,
    UP,
  );
}

/** Wheel ring (annulus) in stencil-local (u, v) coordinates. */
function emitStencilRing(
  acc: GeoAccumulator,
  mapPt: (u: number, v: number) => Vec3,
  cu: number,
  cv: number,
  rIn: number,
  rOut: number,
  segs: number,
  col: RGB,
): void {
  for (let k = 0; k < segs; k++) {
    const a0 = (k / segs) * Math.PI * 2;
    const a1 = ((k + 1) / segs) * Math.PI * 2;
    const c0 = Math.cos(a0);
    const s0 = Math.sin(a0);
    const c1 = Math.cos(a1);
    const s1 = Math.sin(a1);
    acc.addQuad(
      mapPt(cu + c0 * rIn, cv + s0 * rIn),
      mapPt(cu + c1 * rIn, cv + s1 * rIn),
      mapPt(cu + c1 * rOut, cv + s1 * rOut),
      mapPt(cu + c0 * rOut, cv + s0 * rOut),
      col,
      STENCIL_UV,
      UP,
    );
  }
}

/**
 * Crisp white ground bicycle stencil (自行车地面标识): two wheel rings +
 * diamond frame + saddle + handlebar, drawn as side-view geometry in the
 * driver-local (u along travel, v driver-right) plane so it stays crisp at
 * grazing angles and orients with each side's travel direction.
 *
 * Geometry is mapped through ONE orthonormal tangent frame at `sCenter`
 * (frame-segment forward + perpendicular right, flat plane at the interpolated
 * deck Y) instead of re-sampling the centreline per vertex. This keeps every
 * stencil quad exactly planar even across road kinks, so both triangles of
 * each `addQuad` always keep the same upward winding (0 twisted quads).
 */
function emitBicycleStencil(
  acc: GeoAccumulator,
  frames: readonly RibbonFrame[],
  ys: readonly number[],
  sCenter: number,
  travelDir: 1 | -1,
  laneCenterLat: number,
  col: RGB,
): void {
  const idx = findFrameIndex(frames, sCenter);
  const f1 = frames[idx]!;
  const f0 = frames[idx - 1]!;
  const span = f1.s - f0.s;
  const t = span > 1e-9 ? clamp((sCenter - f0.s) / span, 0, 1) : 0;
  // Lane-centre origin on the actual ribbon cross-section (interpolated right
  // vector matches the ribbon mesh vertices at `sCenter`).
  const rx = f0.rx + (f1.rx - f0.rx) * t;
  const rz = f0.rz + (f1.rz - f0.rz) * t;
  const originX = f0.x + (f1.x - f0.x) * t + rx * laneCenterLat;
  const originZ = f0.z + (f1.z - f0.z) * t + rz * laneCenterLat;
  const y0 = ys[idx - 1] ?? 0;
  const y1 = ys[idx] ?? 0;
  const originY = y0 + (y1 - y0) * t + MARKING_LIFT_M;
  // Orthonormal forward / driver-right basis from the straight frame segment.
  let fdx = f1.x - f0.x;
  let fdz = f1.z - f0.z;
  const fl = Math.hypot(fdx, fdz) || 1;
  fdx /= fl;
  fdz /= fl;
  const rdx = -fdz;
  const rdz = fdx;
  const mapPt = (u: number, v: number): Vec3 => {
    const along = travelDir * u;
    const lat = travelDir * v;
    return [
      originX + along * fdx + lat * rdx,
      originY,
      originZ + along * fdz + lat * rdz,
    ];
  };
  const WHEEL_SEGS = 10;
  const R_IN = 0.23;
  const R_OUT = 0.32;
  // Wheels (rear at -u, front at +u).
  emitStencilRing(acc, mapPt, -0.55, 0, R_IN, R_OUT, WHEEL_SEGS, col);
  emitStencilRing(acc, mapPt, 0.55, 0, R_IN, R_OUT, WHEEL_SEGS, col);
  // Diamond frame joints.
  const bbU = -0.1;
  const bbV = -0.12;
  const seatU = -0.28;
  const seatV = 0.16;
  const headU = 0.3;
  const headV = 0.2;
  emitStencilTube(acc, mapPt, seatU, seatV, headU, headV, 0.045, col); // top tube
  emitStencilTube(acc, mapPt, headU, headV, bbU, bbV, 0.05, col); // down tube
  emitStencilTube(acc, mapPt, seatU, seatV, bbU, bbV, 0.045, col); // seat tube
  emitStencilTube(acc, mapPt, bbU, bbV, -0.55, 0, 0.04, col); // chainstay
  emitStencilTube(acc, mapPt, headU, headV, 0.55, 0, 0.04, col); // fork
  // Seat post + saddle.
  emitStencilTube(acc, mapPt, seatU, seatV, -0.29, 0.22, 0.035, col);
  acc.addQuad(
    mapPt(-0.38, 0.22),
    mapPt(-0.2, 0.22),
    mapPt(-0.2, 0.28),
    mapPt(-0.38, 0.28),
    col,
    STENCIL_UV,
    UP,
  );
  // Handlebar stem + bar.
  emitStencilTube(acc, mapPt, headU, headV, 0.34, 0.26, 0.035, col);
  emitStencilTube(acc, mapPt, 0.28, 0.29, 0.44, 0.27, 0.045, col);
}

/**
 * Wave 12 bike-lane markings (merged into the existing road-markings mesh —
 * 0 additional draw calls):
 *  - crisp white solid motor / non-motor divider (0.19 m) + kerb-side outer
 *    edge line (0.12 m) on arterial & old-town corridors, exact-clipped to the
 *    shared per-road paint gaps so they terminate at zebra / stop lines;
 *  - old-town single dashed white centre line (2.4 m dash / 3.6 m gap, 0.15 m);
 *  - periodic white bicycle ground stencils at 32 m (arterial) / 40 m
 *    (old-town) staggered pitch, strictly excluded from intersections, zebra
 *    crosswalks, stop-line buffers, periodic crossings and bridge transitions.
 *  Returns the number of stencils emitted.
 */
function appendBikeLaneMarkings(
  roads: readonly RoadRecord[],
  decks: ReadonlyMap<string, DeckSample>,
  intersectionRanges: ReadonlyMap<string, SInterval[]>,
  periodicBandsByRoad: ReadonlyMap<string, CrosswalkBand[]>,
  paintGapsByRoad: ReadonlyMap<string, SInterval[]>,
  acc: GeoAccumulator,
): number {
  const paintBase = hexToRgb('#dcdad2', '#dcdad2');
  let stencilCount = 0;
  for (const road of roads) {
    if (road.tunnel === true) continue;
    const profileId = road.profile_id ?? 'custom';
    if (profileId !== 'arterial_4lane' && profileId !== 'old_town_commercial') continue;
    const deck = decks.get(road.id);
    if (!deck || deck.frames.length < 2 || deck.sidewalkWidth <= 0.05) continue;
    const spec = profileSpecFor(road.profile_id);
    const layout = crossSectionFor(road, deck, spec);
    if (!layout.hasBikeLane) continue;
    const { frames, ys, halfWidth, totalLength } = deck;
    if (totalLength < 12) continue;
    const surfacePoint: SurfacePointFn = (sPos, lat) => {
      const st = sampleStation(frames, ys, sPos);
      return [st.x + st.rx * lat, st.y + MARKING_LIFT_M, st.z + st.rz * lat];
    };
    const gaps = paintGapsByRoad.get(road.id) ?? [];
    const open = clipOpenIntervals(gaps, 0.6, totalLength - 0.6);

    // Solid white motor/non-motor divider + outer kerb-side edge line.
    // Shader twin lines (read-only roadShader): roadEdgeSolid at ±(halfW − bikeW)
    // 0.15 m wide; roadBikeEdgeLine at ±max(halfW − 0.32, motorHalf + 0.35)
    // 0.096 m wide. Geometric lines share the exact lateral centres and are
    // slightly wider (0.19 m / 0.12 m), cleanly covering them with no ghosting.
    const shaderMotorHalf = Math.max(halfWidth - spec.bikeLaneWidth, 0.75);
    const outerLat = Math.max(
      halfWidth - BIKE_OUTER_EDGE_INSET_M,
      shaderMotorHalf + 0.35,
    );
    for (const side of [-1, 1] as const) {
      for (let k = 0; k < open.length; k++) {
        const iv = open[k]!;
        if (iv.maxS - iv.minS < 0.2) continue;
        const wDiv = 0.9 + 0.08 * hashPos(iv.minS * 0.37 + side * 5.3, iv.maxS * 0.21);
        const colDiv = rgbScale(paintBase, 0.94 * wDiv);
        const divMid = side * shaderMotorHalf;
        emitPaintQuad(
          acc,
          surfacePoint,
          iv.minS,
          iv.maxS,
          divMid - BIKE_DIVIDER_WIDTH_M * 0.5,
          divMid + BIKE_DIVIDER_WIDTH_M * 0.5,
          colDiv,
          2.5,
        );
        const wEdge = 0.88 + 0.08 * hashPos(iv.minS * 0.31 + side * 7.1, iv.maxS * 0.43);
        const colEdge = rgbScale(paintBase, 0.9 * wEdge);
        const edgeMid = side * outerLat;
        emitPaintQuad(
          acc,
          surfacePoint,
          iv.minS,
          iv.maxS,
          edgeMid - BIKE_OUTER_EDGE_WIDTH_M * 0.5,
          edgeMid + BIKE_OUTER_EDGE_WIDTH_M * 0.5,
          colEdge,
          2.5,
        );
      }
    }

    // Old-town single dashed white centre line (no shader double yellow).
    if (profileId === 'old_town_commercial') {
      const dashLen = OLD_TOWN_CENTER_DASH_LEN_M;
      const pitch = dashLen + OLD_TOWN_CENTER_DASH_GAP_M;
      const halfW = OLD_TOWN_CENTER_LINE_WIDTH_M * 0.5;
      for (let sDash = 1.5; sDash + dashLen < totalLength - 1.5; sDash += pitch) {
        const dashA = sDash;
        const dashB = sDash + dashLen;
        const weather = 0.9 + 0.06 * hashPos(sDash * 0.71, 2.3);
        const col = rgbScale(paintBase, 0.92 * weather);
        for (let k = 0; k < open.length; k++) {
          const iv = open[k]!;
          const a = Math.max(dashA, iv.minS);
          const b = Math.min(dashB, iv.maxS);
          if (b - a < 0.25) continue;
          emitPaintQuad(acc, surfacePoint, a, b, -halfW, halfW, col, 1.5);
        }
      }
    }

    // Periodic white bicycle ground stencils (strictly clear of all crossings).
    if (layout.stencilPitch <= 0) continue;
    const junctionRanges = intersectionRanges.get(road.id) ?? [];
    const periodicBands = periodicBandsByRoad.get(road.id) ?? [];
    const junctionPad = JUNCTION_PAINT_GAP_M + BIKE_STENCIL_EXCLUSION_PAD_M;
    const periodicPad =
      STOP_LINE_BACK_M + STOP_LINE_WIDTH_M + 0.15 + BIKE_STENCIL_EXCLUSION_PAD_M;
    const stencilOpen = (s: number): boolean => {
      if (s < 8.0 || s > totalLength - 8.0) return false;
      if (
        sampleDeckY(frames, ys, s - 1.1) > 0.03 ||
        sampleDeckY(frames, ys, s) > 0.03 ||
        sampleDeckY(frames, ys, s + 1.1) > 0.03
      ) {
        return false;
      }
      if (stationInElevatedSpan(deck, s, 3.0)) return false;
      for (let k = 0; k < junctionRanges.length; k++) {
        const r = junctionRanges[k]!;
        if (s > r.minS - junctionPad && s < r.maxS + junctionPad) return false;
      }
      for (let k = 0; k < periodicBands.length; k++) {
        const b = periodicBands[k]!;
        if (s > b.inner - periodicPad && s < b.outer + periodicPad) return false;
      }
      return true;
    };
    const pitch = layout.stencilPitch;
    for (const side of [-1, 1] as const) {
      const travelDir: 1 | -1 = side > 0 ? 1 : -1;
      const laneCenterLat = side * layout.bikeCenter;
      const start = side < 0 ? layout.stencilPhaseNeg : layout.stencilPhasePos;
      for (let sC = start; sC <= totalLength; sC += pitch) {
        if (!stencilOpen(sC)) continue;
        const weather = 0.86 + 0.1 * hashPos(sC * 0.71 + side * 3.7, 2.9);
        const col = rgbScale(paintBase, 0.95 * weather);
        emitBicycleStencil(acc, frames, ys, sC, travelDir, laneCenterLat, col);
        stencilCount++;
      }
    }
  }
  return stencilCount;
}

/**
 * Dashed white lane-divider / centre guide lines across the interior of
 * major junction polygons, so wide asphalt boxes read as engineered
 * intersections instead of blank asphalt. Emitted into the existing marking
 * accumulator (zero extra draw calls) at a lift above the junction patch.
 */
function appendJunctionGuideLines(
  intersections: readonly IntersectionRecord[],
  roadById: Map<string, RoadRecord>,
  decks: ReadonlyMap<string, DeckSample>,
  acc: GeoAccumulator,
  prepared: Map<IntersectionRecord, PreparedIntersection>,
  crossingCache: CrossingCache,
): void {
  const paintBase = hexToRgb('#dcdad2', '#dcdad2');
  for (const inter of intersections) {
    const prep = prepared.get(inter);
    if (!prep) continue;
    for (const rid of inter.road_ids ?? []) {
      const road = roadById.get(rid);
      if (!road) continue;
      const deck = decks.get(rid);
      if (!deck || deck.frames.length < 2 || deck.sidewalkWidth <= 0.05) continue;
      const roadWidth = Number.isFinite(road.width_m) ? road.width_m : deck.width;
      if (roadWidth < 4.5) continue;
      const crossings = crossingsFor(prep, crossingCache, inter, rid, deck);
      if (crossings.length < 2) continue;
      const { frames, ys, halfWidth } = deck;
      const spec = profileSpecFor(road.profile_id);
      const laneCount = effectiveLaneCount(road, spec);
      const lanesPerSide = Math.max(1, Math.floor(laneCount / 2));
      const bikeW = spec.bikeLaneWidth > 0 ? Math.min(spec.bikeLaneWidth, halfWidth - 1.2) : 0;
      const motorHalf = Math.max(1.0, halfWidth - bikeW);
      const laneW = motorHalf / lanesPerSide;

      const surfacePoint: SurfacePointFn = (sPos, lat) => {
        const st = sampleStation(frames, ys, sPos);
        return [
          st.x + st.rx * lat,
          Math.max(st.y, INTERSECTION_Y) + MARKING_LIFT_M,
          st.z + st.rz * lat,
        ];
      };

      for (let ci = 0; ci < crossings.length - 1; ci++) {
        const a = crossings[ci]!;
        const b = crossings[ci + 1]!;
        if (!(a.entering && !b.entering)) continue;
        const sLo = Math.min(a.s, b.s) + 1.7;
        const sHi = Math.max(a.s, b.s) - 1.7;
        if (sHi - sLo < 4.0) continue;
        let maxY = 0;
        for (let k = 0; k <= 4; k++) {
          const yProbe = sampleDeckY(frames, ys, sLo + ((sHi - sLo) * k) / 4);
          if (yProbe > maxY) maxY = yProbe;
        }
        if (maxY > 1.2) continue;

        const tracks: number[] = [];
        if (lanesPerSide >= 2 && laneW >= 1.6) {
          for (let j = 1; j < lanesPerSide; j++) {
            tracks.push(laneW * j, -laneW * j);
          }
        } else if (!spec.doubleYellow) {
          tracks.push(0);
        }
        const dashLen = 1.35;
        const pitch = 3.1;
        const halfW = 0.065;
        for (let ti = 0; ti < tracks.length; ti++) {
          const lat = tracks[ti]!;
          if (Math.abs(lat) > halfWidth - 0.65) continue;
          let s = sLo + 0.3;
          while (s + dashLen <= sHi) {
            const s1 = s + dashLen;
            const weather = 0.86 + 0.08 * hashPos(s * 0.53 + lat * 1.7, ti + ci * 2.1);
            const col = rgbScale(paintBase, 0.94 * weather);
            emitPaintQuad(acc, surfacePoint, s, s1, lat - halfW, lat + halfW, col);
            s += pitch;
          }
        }
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Main builder                                                                */
/* -------------------------------------------------------------------------- */

export function buildRoads(
  roadsInput: RoadRecord[] = [],
  intersectionsInput: IntersectionRecord[] = [],
  options: RoadBuildOptions = {},
): RoadBuildResult {
  const roads = Array.isArray(roadsInput) ? roadsInput : [];
  const intersections = Array.isArray(intersectionsInput) ? intersectionsInput : [];
  const pbrLib = options.pbrLib ?? null;
  const fog = options.fogUniforms ?? pbrLib?.fogUniforms ?? null;
  const bridgeLandmarkZones = options.bridgeLandmarkZones ?? DEFAULT_BRIDGE_LANDMARK_ZONES;

  const group = new THREE.Group();
  group.name = 'yutai-roads';

  const roadById = new Map<string, RoadRecord>();
  for (const road of roads) roadById.set(road.id, road);

  // Per-profile carriageway batches
  interface ProfileBatch {
    acc: GeoAccumulator;
    /** 路口 / 斑马线 / 停止线区间内的车行道（无黄线 / 无车道线材质）。 */
    accNoPaint: GeoAccumulator;
    widths: Array<{ width: number; weight: number }>;
    roads: number;
    bridges: number;
  }
  const profileBatches = new Map<string, ProfileBatch>();
  const sidewalkAcc = new GeoAccumulator(true);
  const curbAcc = new GeoAccumulator(true);
  const intersectionAcc = new GeoAccumulator(false);
  const bridgeConcreteAcc = new GeoAccumulator(true);
  const bridgeSteelAcc = new GeoAccumulator(true);
  const gutterDetailAcc = new GeoAccumulator(true);
  const markingAcc = new GeoAccumulator(true);
  const colliderSegments: WorldColliderSegment[] = [];
  const curbEdges: CurbEdgeRecord[] = [];
  const roadElevationCurves: RoadCurve[] = [];
  const decks = new Map<string, DeckSample>();
  let bridgeCount = 0;
  let sidewalkMeters = 0;
  let bikeStencilCount = 0;

  // Pass 1: build every road deck first so intersection footprints can be
  // resolved before any sidewalk / curb / marking geometry is emitted.
  interface RoadEntry {
    road: RoadRecord;
    ext: RoadRecordExt;
    deck: DeckSample;
  }
  const roadEntries: RoadEntry[] = [];
  // Tunnel roads (`tunnel: true`, layer -1) get no carriageway / markings, but
  // their reserved surface corridor is capped with a paved strip later so no
  // raw void shows through between the surrounding blocks.
  const tunnelEntries: Array<{ road: RoadRecord; deck: DeckSample }> = [];
  for (const road of roads) {
    const ext = road as RoadRecordExt;
    const spec = profileSpecForRoad(road);
    if (road.tunnel === true) {
      const tunnelDeck = createDeck(ext, spec);
      if (tunnelDeck) tunnelEntries.push({ road, deck: tunnelDeck });
      continue;
    }
    const deck = createDeck(ext, spec);
    if (!deck) continue;
    decks.set(road.id, deck);
    roadEntries.push({ road, ext, deck });
  }

  const preparedIntersections = prepareIntersections(intersections, roadById);
  const crossingCache: CrossingCache = new Map();
  // Wave 12 OPT-3: one multi-margin intersection pass (junction ranges for
  // paint gaps + polygon-margin ranges for sidewalk cut fallback), computing
  // each ring crossing once and caching it for the marking/ramp/guide passes.
  const [intersectionRanges, polygonSidewalkRanges] = buildRoadIntersectionRangesMulti(
    intersections,
    decks,
    preparedIntersections,
    [3.0, SIDEWALK_CUT_MARGIN_M],
    crossingCache,
  ) as [Map<string, SInterval[]>, Map<string, SInterval[]>];
  const centerlineIdx = new Map<string, PolylineIndex>();
  // Sidewalk / kerb cuts follow the cross-road corridors (corner returns) rather
  // than the full elongated junction polygon — keeps pavers + kerbs continuous
  // along the approaches right up to the cross-street mouth.
  const { ranges: sidewalkCutRanges, pairCuts } = buildSidewalkCutRanges(
    intersections,
    roadById,
    decks,
    polygonSidewalkRanges,
    SIDEWALK_CUT_MARGIN_M + 1.6,
    centerlineIdx,
  );
  // Cache periodic zebra bands + per-road merged paint gaps once (OPT-6).
  const periodicBandsByRoad = new Map<string, CrosswalkBand[]>();
  const paintGapsByRoad = new Map<string, SInterval[]>();
  const periodicGapPad = STOP_LINE_BACK_M + STOP_LINE_WIDTH_M + 0.15;
  for (const { road, deck } of roadEntries) {
    const junctionRanges = intersectionRanges.get(road.id) ?? [];
    const periodicBands = computePeriodicCrossingBands(
      deck,
      profileSpecFor(road.profile_id),
      junctionRanges,
    );
    periodicBandsByRoad.set(road.id, periodicBands);
    const gaps: SInterval[] = junctionRanges.map((r) => ({
      minS: r.minS - JUNCTION_PAINT_GAP_M,
      maxS: r.maxS + JUNCTION_PAINT_GAP_M,
    }));
    for (const b of periodicBands) {
      gaps.push({ minS: b.inner - periodicGapPad, maxS: b.outer + periodicGapPad });
    }
    gaps.sort((a, b) => a.minS - b.minS);
    const merged: SInterval[] = [];
    for (let k = 0; k < gaps.length; k++) {
      const g = gaps[k]!;
      const last = merged[merged.length - 1];
      if (last && g.minS <= last.maxS) last.maxS = Math.max(last.maxS, g.maxS);
      else merged.push({ minS: g.minS, maxS: g.maxS });
    }
    paintGapsByRoad.set(road.id, merged);
  }
  // Dropped-kerb wheelchair/bike ramps at every zebra crosswalk landing
  // (later clipped to the kept sidewalk intervals during emission).
  const crosswalkRampRanges = buildCrosswalkRampRanges(
    intersections,
    roads,
    roadById,
    decks,
    intersectionRanges,
    sidewalkCutRanges,
    bridgeLandmarkZones,
    preparedIntersections,
    crossingCache,
    periodicBandsByRoad,
  );

  // Pass 2: emit geometry.
  for (const { road, ext, deck } of roadEntries) {
    // Carriageway ribbon into the profile batch
    const profileKey: string = road.profile_id && road.profile_id in PROFILE_SPECS ? road.profile_id : 'custom';
    let batch = profileBatches.get(profileKey);
    if (!batch) {
      batch = { acc: new GeoAccumulator(false), accNoPaint: new GeoAccumulator(false), widths: [], roads: 0, bridges: 0 };
      profileBatches.set(profileKey, batch);
    }
    // Junction polygons (+ margin) extended over the zebra-crossing / stop-line
    // approach band: lane paint is cut there so the double-yellow line stops
    // cleanly before crosswalks & intersection boxes instead of running through.
    const paintGapRanges = paintGapsByRoad.get(road.id) ?? [];
    appendCarriageway(deck, batch.acc, { acc: batch.accNoPaint, ranges: paintGapRanges });
    batch.widths.push({ width: deck.width, weight: Math.max(1, deck.totalLength) });
    batch.roads++;
    if (deck.isBridge) {
      batch.bridges++;
      bridgeCount++;
    }

    // Sidewalks + curb stones (cut cleanly at intersections with flush ramps,
    // carved with dropped-kerb ramps at zebra landings; the named 西支河
    // canal-side footways get warm granite promenade paver jointing).
    const isPromenadeRoad =
      road.profile_id === 'riverside_trail_alley' &&
      (road.name ?? '').trim().startsWith('西支河');
    sidewalkMeters += appendSidewalksAndCurbs(
      deck,
      sidewalkAcc,
      curbAcc,
      curbEdges,
      sidewalkCutRanges.get(road.id) ?? [],
      crosswalkRampRanges.get(road.id) ?? [],
      isPromenadeRoad,
      markingAcc,
    );

    // Bridge structures — built only along contiguous elevated sub-spans.
    if (deck.hasElevatedSpan) {
      appendBridgeStructure(ext, deck, bridgeConcreteAcc, bridgeSteelAcc, colliderSegments, bridgeLandmarkZones);
    }

    // Elevation curves for physics.
    // Dedicated `isBridge` curves are pushed BEFORE the full-road curve so
    // ElevationField (which keeps the first curve on equal weight/distance)
    // flags `isBridge` over the raised span while the flat parts stay quiet.
    if (deck.hasElevatedSpan) {
      const bridgeHalfWidth =
        deck.halfWidth + (deck.sidewalkWidth > 0 ? deck.sidewalkWidth : 0.5) + 0.5;
      for (let k = 0; k < deck.elevatedSpans.length; k++) {
        const span = deck.elevatedSpans[k]!;
        let c0 = span.i0;
        let c1 = span.i1;
        const minS = (deck.frames[span.i0]?.s ?? 0) - BRIDGE_CURVE_MARGIN_M;
        while (c0 > 0 && (deck.frames[c0 - 1]?.s ?? 0) >= minS) c0--;
        const maxS = (deck.frames[span.i1]?.s ?? 0) + BRIDGE_CURVE_MARGIN_M;
        while (c1 < deck.frames.length - 1 && (deck.frames[c1 + 1]?.s ?? 0) <= maxS) c1++;
        if (c1 - c0 < 1) continue;
        const points: Array<{ x: number; z: number; y: number }> = [];
        for (let i = c0; i <= c1; i++) {
          const f = deck.frames[i]!;
          points.push({ x: f.x, z: f.z, y: deck.ys[i] ?? 0 });
        }
        roadElevationCurves.push({
          id: `${road.id}:bridge-${k}`,
          name: road.name ?? undefined,
          points,
          halfWidth: bridgeHalfWidth,
          blendWidth: BRIDGE_CURVE_BLEND_M,
          isBridge: true,
        });
      }
    }
    roadElevationCurves.push({
      id: road.id,
      name: road.name ?? undefined,
      points: deck.frames.map((f, i) => ({ x: f.x, z: f.z, y: deck.ys[i] ?? 0 })),
      halfWidth: deck.halfWidth + 0.5,
      // Non-bridge curves must keep a positive blend so the physics
      // ElevationField smoothly decays their weight outside the carriageway
      // (a zero blend produces a negative smoothstep parameter -> huge weight).
      blendWidth: FLAT_CURVE_BLEND_M,
      isBridge: false,
    });
  }

  // Gutter details (storm drain grates + manhole covers), crisp intersection
  // markings (zebra crosswalks + stop lines) and subtle worn shoulder /
  // centre definition for minor cross-streets.
  appendSidewalkCornerReturns(
    intersections,
    roadById,
    decks,
    sidewalkAcc,
    curbAcc,
    pairCuts,
    centerlineIdx,
  );
  // Paved corridor caps over tunnel roads (fills the reserved corridor void).
  appendTunnelCorridorCaps(
    tunnelEntries,
    roadEntries.map((entry) => entry.deck),
    intersections,
    preparedIntersections,
    sidewalkAcc,
  );
  appendGutterDetails(roads, decks, intersectionRanges, intersections, roadById, gutterDetailAcc);
  appendIntersectionMarkings(
    intersections,
    roadById,
    decks,
    markingAcc,
    preparedIntersections,
    crossingCache,
  );
  appendJunctionGuideLines(
    intersections,
    roadById,
    decks,
    markingAcc,
    preparedIntersections,
    crossingCache,
  );
  appendPeriodicCrossings(roads, decks, intersectionRanges, markingAcc, periodicBandsByRoad);
  appendMinorRoadMarkings(roads, decks, paintGapsByRoad, markingAcc);
  appendGutterStrips(roads, decks, intersectionRanges, markingAcc);
  bikeStencilCount = appendBikeLaneMarkings(
    roads,
    decks,
    intersectionRanges,
    periodicBandsByRoad,
    paintGapsByRoad,
    markingAcc,
  );

  // Build carriageway meshes
  let profileBatchCount = 0;
  for (const [profileKey, batch] of profileBatches) {
    if (batch.acc.isEmpty && batch.accNoPaint.isEmpty) continue;
    // Length-weighted median width for road-shader lateral uniforms
    const sorted = [...batch.widths].sort((a, b) => a.width - b.width);
    let totalWeight = 0;
    for (const w of sorted) totalWeight += w.weight;
    let acc = 0;
    let medianWidth = sorted[sorted.length - 1]?.width ?? 7;
    for (const w of sorted) {
      acc += w.weight;
      if (acc >= totalWeight * 0.5) {
        medianWidth = w.width;
        break;
      }
    }
    const spec = profileSpecFor(profileKey);
    if (!batch.acc.isEmpty) {
      const material = createAsphaltRibbonMaterial(pbrLib, spec, medianWidth, fog, `roads-${profileKey}`);
      const mesh = new THREE.Mesh(batch.acc.toGeometry(), material);
      mesh.name = `roads-${profileKey}`;
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);
      profileBatchCount++;
    }
    if (!batch.accNoPaint.isEmpty) {
      // Same asphalt shader as the ribbon, only lane paint switched off.
      const junctionMaterial = createAsphaltRibbonMaterial(
        pbrLib,
        spec,
        medianWidth,
        fog,
        `roads-${profileKey}-junction`,
        {
          doubleYellow: false,
          dashedLaneLines: false,
          crosswalks: false,
          crosswalkPeriod: 0,
          bikeLaneWidth: 0,
        },
      );
      const junctionMesh = new THREE.Mesh(batch.accNoPaint.toGeometry(), junctionMaterial);
      junctionMesh.name = `roads-${profileKey}-junction`;
      junctionMesh.receiveShadow = true;
      junctionMesh.castShadow = false;
      junctionMesh.matrixAutoUpdate = false;
      junctionMesh.updateMatrix();
      group.add(junctionMesh);
      profileBatchCount++;
    }
  }

  // Sidewalk mesh (procedural county-town brick pavers + yellow tactile strip)
  if (!sidewalkAcc.isEmpty) {
    const textures = createSidewalkTextures();
    const material = attachFog(
      new THREE.MeshStandardMaterial({
        name: 'road-sidewalk-brick',
        color: textures ? '#ffffff' : '#bdb6a8',
        map: textures?.map ?? null,
        bumpMap: textures?.bumpMap ?? null,
        bumpScale: 0.035,
        roughnessMap: textures?.roughnessMap ?? null,
        roughness: 0.92,
        metalness: 0,
        vertexColors: true,
      }),
      fog,
    );
    if (textures) bindTextureDisposal(material, textures.owned);
    const mesh = new THREE.Mesh(sidewalkAcc.toGeometry(), material);
    mesh.name = 'road-sidewalks';
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
  }

  // Curbs mesh (granite with dark joint seams every 1.2 m)
  if (!curbAcc.isEmpty) {
    const textures = createCurbTextures();
    const material = attachFog(
      new THREE.MeshStandardMaterial({
        name: 'road-curbs-granite',
        color: textures ? '#ffffff' : '#B9B7B1',
        map: textures?.map ?? null,
        bumpMap: textures?.bumpMap ?? null,
        bumpScale: 0.02,
        roughnessMap: textures?.roughnessMap ?? null,
        roughness: 0.88,
        metalness: 0,
        vertexColors: true,
      }),
      fog,
    );
    if (textures) bindTextureDisposal(material, textures.owned);
    const mesh = new THREE.Mesh(curbAcc.toGeometry(), material);
    mesh.name = 'road-curbs';
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
  }

  // Intersection patches
  let intersectionMeshCount = 0;
  for (const inter of intersections) {
    const prep = preparedIntersections.get(inter);
    if (!prep) continue;
    addHorizontalPolygon(intersectionAcc, prep.ring, [], INTERSECTION_Y, [1, 1, 1], 1);
  }
  if (!intersectionAcc.isEmpty) {
    const material = createIntersectionMaterial(pbrLib, fog);
    const mesh = new THREE.Mesh(intersectionAcc.toGeometry(), material);
    mesh.name = 'road-intersections';
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
    intersectionMeshCount = 1;
  }

  // Gutter details (cast-iron storm drain grates + manhole covers)
  if (!gutterDetailAcc.isEmpty) {
    const atlas = createCastIronAtlasTexture();
    const material = attachFog(
      new THREE.MeshStandardMaterial({
        name: 'road-gutter-details',
        color: atlas ? '#ffffff' : '#3f4245',
        map: atlas?.map ?? null,
        roughness: 0.62,
        metalness: atlas ? 0.35 : 0.15,
        vertexColors: true,
      }),
      fog,
    );
    if (atlas) bindTextureDisposal(material, atlas.owned);
    const mesh = new THREE.Mesh(gutterDetailAcc.toGeometry(), material);
    mesh.name = 'road-gutter-details';
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
  }

  // Intersection markings (thermoplastic zebra crosswalks + stop lines)
  if (!markingAcc.isEmpty) {
    const material = attachFog(
      new THREE.MeshStandardMaterial({
        name: 'road-markings',
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.82,
        metalness: 0,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -4,
      }),
      fog,
    );
    const mesh = new THREE.Mesh(markingAcc.toGeometry(), material);
    mesh.name = 'road-markings';
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
  }

  // Bridge concrete (girder, piers, abutments, railing base)
  if (!bridgeConcreteAcc.isEmpty) {
    const material = attachFog(
      new THREE.MeshStandardMaterial({
        name: 'bridge-concrete',
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.92,
        metalness: 0.0,
      }),
      fog,
    );
    const mesh = new THREE.Mesh(bridgeConcreteAcc.toGeometry(), material);
    mesh.name = 'bridge-concrete';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
  }

  // Bridge steel rails
  if (!bridgeSteelAcc.isEmpty) {
    const material = attachFog(
      new THREE.MeshStandardMaterial({
        name: 'bridge-steel',
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.5,
        metalness: 0.45,
      }),
      fog,
    );
    const mesh = new THREE.Mesh(bridgeSteelAcc.toGeometry(), material);
    mesh.name = 'bridge-steel';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
  }

  const trafficPaths = buildTrafficPaths(roads, intersections, decks);
  const roadNameAt = buildRoadNameLookup(roads);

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

  const stats: RoadStats = {
    drawCalls: group.children.length,
    triangles: Math.floor(triangles),
    roads: decks.size,
    bridges: bridgeCount,
    intersections: intersections.length,
    profileBatches: profileBatchCount,
    sidewalkMeters: Math.round(sidewalkMeters),
    bikeStencils: bikeStencilCount,
  };

  void intersectionMeshCount;

  return {
    group,
    roadElevationCurves,
    colliderSegments,
    curbEdges,
    trafficPaths,
    roadNameAt,
    stats,
  };
}
