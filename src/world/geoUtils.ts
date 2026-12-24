/**
 * Shared geometry / math / colour helpers for the `src/world/**` city assembler.
 *
 * Coordinate convention: Three.js right-handed Local ENU, metres.
 *   +X = East, +Y = Up, -Z = North (so +Z = South).
 * A planar point is `[x_east, z_south]`.
 *
 * The accumulator is deliberately lightweight (plain arrays -> BufferGeometry)
 * so thousands of buildings / road segments can be merged into a handful of
 * draw calls without intermediate Object3D graphs.
 */

import * as THREE from 'three';
import earcut from 'earcut';
import type {
  BlockRecord,
  BuildingRecord,
  IntersectionRecord,
  LandmarkRecord,
  RoadRecord,
  WaterRecord,
} from '../ir/schema';
import {
  applyDirectionalHeightFog,
  getDefaultFogUniforms,
  type FogUniforms,
} from '../materials';

/** [x_east_m, z_south_m] */
export type PlanarPoint = [number, number];
/** Linear RGB tuple in 0..1 working colour space. */
export type RGB = [number, number, number];
export type Vec3 = [number, number, number];

/* -------------------------------------------------------------------------- */
/* Extended record types: optional fields appended by the offline compiler     */
/* -------------------------------------------------------------------------- */

export type RoadRecordExt = RoadRecord & {
  /** Per-centerline-vertex deck elevation (metres), bridge roads only. */
  centerline_y?: number[];
};

export type IntersectionRecordExt = IntersectionRecord & {
  /** Optional explicit junction asphalt patch ring. */
  polygon?: PlanarPoint[];
};

export type WaterRecordExt = WaterRecord & {
  /** Optional bank railing / fence polylines around the water body. */
  railing_chains?: PlanarPoint[][];
};

export type BlockRecordExt = BlockRecord & {
  /** Optional compound wall polylines around a block (residential / civic compound). */
  wall_chains?: PlanarPoint[][];
};

export type LandmarkRecordExt = LandmarkRecord & {
  yaw_rad?: number;
};

/* -------------------------------------------------------------------------- */
/* Physics / traffic / render exchange contracts                               */
/* (structurally compatible with src/physics and src/props/vehicles)           */
/* -------------------------------------------------------------------------- */

export type WorldColliderKind = 'wall' | 'railing' | 'fence' | 'building' | 'obstacle';

export interface WorldColliderSegment {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  kind?: WorldColliderKind;
  height?: number;
  minY?: number;
  maxY?: number;
  id?: string | number;
}

export interface CurbEdgeRecord {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  height?: number;
}

export interface TrafficPath {
  id: string;
  name?: string;
  points: PlanarPoint[];
  lanes: number;
  laneWidth?: number;
  speedLimit?: number;
  intersections?: Array<{ s: number; radius?: number; factor?: number }>;
  closed?: boolean;
}

export interface RoadCurvePoint {
  x: number;
  z: number;
  y?: number;
}

export interface RoadCurve {
  id: string;
  name?: string;
  points: RoadCurvePoint[];
  halfWidth?: number;
  blendWidth?: number;
  isBridge?: boolean;
}

export interface Bounds2D {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/* -------------------------------------------------------------------------- */
/* Scalar / hash helpers                                                       */
/* -------------------------------------------------------------------------- */

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 === edge0) return x < edge0 ? 0 : 1;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** Deterministic PRNG (mulberry32) returning 0..1. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Integer avalanche mix of two uint32 inputs. */
export function hashU32(a: number, b: number): number {
  let h = (a >>> 0) ^ Math.imul((b >>> 0) + 0x9e3779b9, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  h = Math.imul(h ^ (h >>> 16), 0x1b873593);
  return h >>> 0;
}

/** Deterministic hash of two integers -> 0..1. */
export function hash01(a: number, b: number): number {
  return hashU32(a, b) / 4294967296;
}

/** Position hash (0..1) for mottling / per-vertex colour noise. */
export function hashPos(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453123;
  return s - Math.floor(s);
}

/** Deterministic string hash (FNV-1a, uint32). */
export function hashString32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/* -------------------------------------------------------------------------- */
/* Colour helpers (hex sRGB -> linear working-space RGB)                       */
/* -------------------------------------------------------------------------- */

const _colorScratch = new THREE.Color();
const HEX_RE = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export function isValidHexColor(value: string | null | undefined): value is string {
  return typeof value === 'string' && HEX_RE.test(value.trim());
}

/**
 * Memoised hex → linear RGB lookup (normalised key → immutable tuple). City
 * builders re-query the same few hundred palette hexes for every building; the
 * cache skips the repeated string normalisation + THREE.Color sRGB→linear
 * conversion while callers still receive a fresh RGB copy.
 */
const _rgbCache = new Map<string, RGB>();

/** Parse a hex colour into linear RGB; returns a copy of `fallback` on bad input. */
export function hexToRgb(
  hex: string | null | undefined,
  fallback: string | RGB = '#C8C2B6',
): RGB {
  if (isValidHexColor(hex)) {
    const raw = hex.trim();
    const normalized =
      raw.length === 4
        ? `#${raw.slice(1, 2)}${raw.slice(1, 2)}${raw.slice(2, 3)}${raw.slice(2, 3)}${raw.slice(3, 4)}${raw.slice(3, 4)}`
        : raw.startsWith('#')
          ? raw
          : `#${raw}`;
    const cached = _rgbCache.get(normalized);
    if (cached) return [cached[0], cached[1], cached[2]];
    _colorScratch.set(normalized);
    const rgb: RGB = [_colorScratch.r, _colorScratch.g, _colorScratch.b];
    _rgbCache.set(normalized, rgb);
    return [rgb[0], rgb[1], rgb[2]];
  }
  if (Array.isArray(fallback)) return [fallback[0], fallback[1], fallback[2]];
  const cachedFallback = _rgbCache.get(fallback);
  if (cachedFallback) return [cachedFallback[0], cachedFallback[1], cachedFallback[2]];
  _colorScratch.set(fallback);
  const rgb: RGB = [_colorScratch.r, _colorScratch.g, _colorScratch.b];
  _rgbCache.set(fallback, rgb);
  return [rgb[0], rgb[1], rgb[2]];
}

export function rgbScale(c: RGB, f: number): RGB {
  return [c[0] * f, c[1] * f, c[2] * f];
}

export function rgbMix(a: RGB, b: RGB, t: number): RGB {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

/** Brightness + tiny per-channel jitter around an RGB colour. */
export function rgbJitter(c: RGB, rand: () => number, brightness = 0.06, chroma = 0.025): RGB {
  const b = 1 + (rand() - 0.5) * 2 * brightness;
  const dr = (rand() - 0.5) * 2 * chroma;
  const dg = (rand() - 0.5) * 2 * chroma;
  const db = (rand() - 0.5) * 2 * chroma;
  return [clamp01(c[0] * (b + dr)), clamp01(c[1] * (b + dg)), clamp01(c[2] * (b + db))];
}

/** True when a hex colour reads as a saturated steel-blue roof / wall. */
export function isBlueColor(hex: string | null | undefined): boolean {
  if (!isValidHexColor(hex)) return false;
  _colorScratch.set(hex.trim());
  const r = _colorScratch.r;
  const g = _colorScratch.g;
  const b = _colorScratch.b;
  return b > r * 1.35 && b > g * 1.12 && b > 0.06;
}

/* -------------------------------------------------------------------------- */
/* 2D ring / polygon helpers (XZ plane)                                        */
/* -------------------------------------------------------------------------- */

/** Remove non-finite / consecutive duplicate points and a closing duplicate. */
export function sanitizeRing(ring: readonly PlanarPoint[] | null | undefined, eps = 1e-3): PlanarPoint[] {
  if (!ring || ring.length === 0) return [];
  const out: PlanarPoint[] = [];
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    if (!p) continue;
    const x = typeof p[0] === 'number' ? p[0] : Number(p[0]);
    const z = typeof p[1] === 'number' ? p[1] : Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev[0] - x) < eps && Math.abs(prev[1] - z) < eps) continue;
    out.push([x, z]);
  }
  if (out.length > 1) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.abs(first[0] - last[0]) < eps && Math.abs(first[1] - last[1]) < eps) out.pop();
  }
  return out.length >= 3 ? out : [];
}

/** Same as sanitizeRing but for an open polyline (closing duplicate not required). */
export function sanitizePolyline(points: readonly PlanarPoint[] | null | undefined, eps = 1e-3): PlanarPoint[] {
  if (!points || points.length === 0) return [];
  const out: PlanarPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p) continue;
    const x = typeof p[0] === 'number' ? p[0] : Number(p[0]);
    const z = typeof p[1] === 'number' ? p[1] : Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev[0] - x) < eps && Math.abs(prev[1] - z) < eps) continue;
    out.push([x, z]);
  }
  return out;
}

/** Signed area in (x, z): > 0 means CCW in the x-z plane. */
export function polygonSignedArea(ring: readonly PlanarPoint[]): number {
  const n = ring.length;
  if (n < 3) return 0;
  let a = 0;
  let prev = ring[n - 1]!;
  for (let i = 0; i < n; i++) {
    const curr = ring[i]!;
    a += prev[0] * curr[1] - curr[0] * prev[1];
    prev = curr;
  }
  return a * 0.5;
}

export function polygonCentroid(ring: readonly PlanarPoint[]): PlanarPoint {
  if (ring.length === 0) return [0, 0];
  const a = polygonSignedArea(ring);
  if (Math.abs(a) < 1e-6) {
    let sx = 0;
    let sz = 0;
    for (const p of ring) {
      sx += p[0];
      sz += p[1];
    }
    return [sx / ring.length, sz / ring.length];
  }
  let cx = 0;
  let cz = 0;
  let p = ring[ring.length - 1]!;
  for (let i = 0; i < ring.length; i++) {
    const q = ring[i]!;
    const cross = p[0] * q[1] - q[0] * p[1];
    cx += (p[0] + q[0]) * cross;
    cz += (p[1] + q[1]) * cross;
    p = q;
  }
  const f = 1 / (6 * a);
  return [cx * f, cz * f];
}

export function pointInRing(x: number, z: number, ring: readonly PlanarPoint[]): boolean {
  const n = ring.length;
  if (n < 3) return false;
  let inside = false;
  const last = ring[n - 1]!;
  let bx = last[0];
  let bz = last[1];
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const ax = a[0];
    const az = a[1];
    if (az > z !== bz > z && x < ((bx - ax) * (z - az)) / (bz - az + 1e-12) + ax) {
      inside = !inside;
    }
    bx = ax;
    bz = az;
  }
  return inside;
}

export function pointInPolygonWithHoles(
  x: number,
  z: number,
  outer: readonly PlanarPoint[],
  holes: readonly (readonly PlanarPoint[])[] = [],
): boolean {
  if (!pointInRing(x, z, outer)) return false;
  for (const hole of holes) {
    if (hole.length >= 3 && pointInRing(x, z, hole)) return false;
  }
  return true;
}

export function distancePointToSegment(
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
  let t = 0;
  if (len2 > 1e-12) {
    t = ((px - ax) * dx + (pz - az) * dz) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const ex = px - (ax + dx * t);
  const ez = pz - (az + dz * t);
  return Math.sqrt(ex * ex + ez * ez);
}

export function distanceToRing(px: number, pz: number, ring: readonly PlanarPoint[]): number {
  const n = ring.length;
  if (n === 0) return Infinity;
  let best = Infinity;
  let a = ring[n - 1]!;
  for (let i = 0; i < n; i++) {
    const b = ring[i]!;
    const d = distancePointToSegment(px, pz, a[0], a[1], b[0], b[1]);
    if (d < best) best = d;
    a = b;
  }
  return best;
}

export function distanceToPolyline(px: number, pz: number, line: readonly PlanarPoint[]): number {
  if (line.length === 0) return Infinity;
  if (line.length === 1) {
    const ex = px - line[0]![0];
    const ez = pz - line[0]![1];
    return Math.sqrt(ex * ex + ez * ez);
  }
  let best = Infinity;
  let a = line[0]!;
  for (let i = 1; i < line.length; i++) {
    const b = line[i]!;
    const d = distancePointToSegment(px, pz, a[0], a[1], b[0], b[1]);
    if (d < best) best = d;
    a = b;
  }
  return best;
}

export function ringBounds(ring: readonly PlanarPoint[]): Bounds2D {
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
  if (!Number.isFinite(minX)) return { minX: 0, maxX: 0, minZ: 0, maxZ: 0 };
  return { minX, maxX, minZ, maxZ };
}

/* -------------------------------------------------------------------------- */
/* earcut triangulation                                                        */
/* -------------------------------------------------------------------------- */

export interface TriangulatedPolygon {
  /** All vertices: outer ring followed by each hole ring. */
  vertices: PlanarPoint[];
  /** Triangle indices (triplets) into `vertices`, in earcut's 2D winding. */
  triangles: number[];
}

/** Triangulate an outer ring + holes with earcut. Returns null when degenerate. */
export function triangulatePolygon(
  outer: readonly PlanarPoint[],
  holes: readonly (readonly PlanarPoint[])[] = [],
): TriangulatedPolygon | null {
  const cleanOuter = sanitizeRing(outer);
  if (cleanOuter.length < 3) return null;
  const data: number[] = [];
  const vertices: PlanarPoint[] = [];
  const holeIndices: number[] = [];

  const pushRing = (ring: readonly PlanarPoint[]): void => {
    for (const p of ring) {
      data.push(p[0], p[1]);
      vertices.push([p[0], p[1]]);
    }
  };

  pushRing(cleanOuter);
  for (const holeRaw of holes) {
    const hole = sanitizeRing(holeRaw);
    if (hole.length < 3) continue;
    holeIndices.push(vertices.length);
    pushRing(hole);
  }

  let triangles: number[];
  try {
    triangles = earcut(data, holeIndices.length > 0 ? holeIndices : null, 2);
  } catch {
    return null;
  }
  if (!triangles || triangles.length < 3) return null;
  return { vertices, triangles };
}

/* -------------------------------------------------------------------------- */
/* Polyline frames + resampling                                                */
/* -------------------------------------------------------------------------- */

export interface RibbonFrame {
  x: number;
  z: number;
  /** Cumulative arc length at this station (metres). */
  s: number;
  /** Unit tangent along the polyline direction. */
  tx: number;
  tz: number;
  /** Right-hand offset vector (unit normal, miter-scaled at corners). */
  rx: number;
  rz: number;
}

/**
 * Compute miter-aware ribbon frames along a polyline. `rx, rz` is the right
 * normal of the travel direction (rotate direction -90° in the x-z plane).
 */
export function computeRibbonFrames(points: readonly PlanarPoint[]): RibbonFrame[] {
  const pts = sanitizePolyline(points);
  const n = pts.length;
  if (n < 2) return [];
  const segDx = new Float64Array(n - 1);
  const segDz = new Float64Array(n - 1);
  const segLen = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.sqrt(dx * dx + dz * dz) || 1e-9;
    segDx[i] = dx / len;
    segDz[i] = dz / len;
    segLen[i] = len;
  }

  const frames: RibbonFrame[] = [];
  let s = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0) s += segLen[i - 1]!;
    const p = pts[i]!;
    if (i === 0) {
      const tx = segDx[0]!;
      const tz = segDz[0]!;
      frames.push({ x: p[0], z: p[1], s, tx, tz, rx: -tz, rz: tx });
    } else if (i === n - 1) {
      const tx = segDx[n - 2]!;
      const tz = segDz[n - 2]!;
      frames.push({ x: p[0], z: p[1], s, tx, tz, rx: -tz, rz: tx });
    } else {
      const pDx = segDx[i - 1]!;
      const pDz = segDz[i - 1]!;
      const nDx = segDx[i]!;
      const nDz = segDz[i]!;
      const rpx = -pDz;
      const rpz = pDx;
      const rnx = -nDz;
      const rnz = nDx;
      let mx = rpx + rnx;
      let mz = rpz + rnz;
      const mlen = Math.sqrt(mx * mx + mz * mz);
      let rx: number;
      let rz: number;
      if (mlen < 1e-4) {
        rx = rnx;
        rz = rnz;
      } else {
        mx /= mlen;
        mz /= mlen;
        const cosHalf = mx * rnx + mz * rnz;
        const scale = clamp(1 / Math.max(cosHalf, 0.35), 1, 2.2);
        rx = mx * scale;
        rz = mz * scale;
      }
      let tx = pDx + nDx;
      let tz = pDz + nDz;
      const tlen = Math.sqrt(tx * tx + tz * tz);
      if (tlen < 1e-4) {
        tx = nDx;
        tz = nDz;
      } else {
        tx /= tlen;
        tz /= tlen;
      }
      frames.push({ x: p[0], z: p[1], s, tx, tz, rx, rz });
    }
  }
  return frames;
}

/** Insert interpolated vertices so no segment is longer than `maxStep` metres. */
export function resamplePolyline(points: readonly PlanarPoint[], maxStep: number): PlanarPoint[] {
  const pts = sanitizePolyline(points);
  if (pts.length < 2 || !(maxStep > 0)) return pts;
  const out: PlanarPoint[] = [pts[0]!];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const lx = b[0] - a[0];
    const lz = b[1] - a[1];
    const len = Math.sqrt(lx * lx + lz * lz);
    const n = Math.max(1, Math.ceil(len / maxStep));
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

/** Arc-length at each vertex of a polyline. */
export function polylineArcLengths(points: readonly PlanarPoint[]): number[] {
  const out: number[] = [0];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const lx = b[0] - a[0];
    const lz = b[1] - a[1];
    out.push(out[i - 1]! + Math.sqrt(lx * lx + lz * lz));
  }
  return out;
}

/** Piecewise-linear sample of `values` (aligned with `points`) at arc length `s`. */
export function samplePolylineValue(
  points: readonly PlanarPoint[],
  values: readonly number[],
  s: number,
): number {
  if (values.length === 0) return 0;
  if (values.length === 1 || points.length < 2) return values[0] ?? 0;
  let acc = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const lx = b[0] - a[0];
    const lz = b[1] - a[1];
    const len = Math.sqrt(lx * lx + lz * lz);
    if (s <= acc + len || i === points.length - 2) {
      const t = len > 1e-9 ? clamp01((s - acc) / len) : 0;
      const va = values[Math.min(i, values.length - 1)] ?? 0;
      const vb = values[Math.min(i + 1, values.length - 1)] ?? va;
      return va + (vb - va) * t;
    }
    acc += len;
  }
  return values[values.length - 1] ?? 0;
}

/* -------------------------------------------------------------------------- */
/* Geometry accumulator                                                         */
/* -------------------------------------------------------------------------- */

const _UP: Vec3 = [0, 1, 0];
const _DOWN: Vec3 = [0, -1, 0];

const _WHITE: RGB = [1, 1, 1];

export type ColorSpec = RGB | [RGB, RGB, RGB, RGB];
export type QuadUVs = [PlanarPoint, PlanarPoint, PlanarPoint, PlanarPoint];

function isColor4(value: ColorSpec): value is [RGB, RGB, RGB, RGB] {
  return Array.isArray(value[0]);
}

/**
 * Indexed triangle accumulator with per-quad auto normals, optional vertex
 * colours and UVs. All quads accept a `normalHint`; winding is flipped
 * automatically when the computed normal points the wrong way.
 *
 * Hot-path methods (`addTriangle` / `addQuad` / `addCylinder` / `addFrameBox`)
 * avoid per-call and per-corner temporary objects; scratch tuples are reused.
 */
const EMPTY_F32 = new Float32Array(0);
const EMPTY_U32 = new Uint32Array(0);
const INITIAL_VERTEX_CAPACITY = 64;
const INITIAL_INDEX_CAPACITY = 96;

/**
 * `THREE.BufferGeometry` whose `computeBoundingBox()` / `computeBoundingSphere()`
 * run tight typed-array loops instead of three's per-vertex scratch-Vector3
 * loops. Accumulation order and formulas mirror `Box3.setFromBufferAttribute`,
 * `Box3.getCenter` and `Sphere`/`Vector3.distanceToSquared` exactly (including
 * `Math.min` / `Math.max` NaN semantics), so the computed box/sphere are
 * bit-for-bit identical to the base implementation — just 3–5× faster on the
 * multi-million-vertex city batches produced by `GeoAccumulator`.
 */
class FastBoundsBufferGeometry extends THREE.BufferGeometry {
  computeBoundingBox(): void {
    if (this.morphAttributes.position) {
      super.computeBoundingBox();
      return;
    }
    let box = this.boundingBox;
    if (box === null) {
      box = new THREE.Box3();
      this.boundingBox = box;
    }
    const position = this.attributes.position as THREE.BufferAttribute | undefined;
    if (!position) {
      box.makeEmpty();
      return;
    }
    const arr = position.array as Float32Array;
    const len = position.count * 3;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < len; i += 3) {
      const x = arr[i];
      const y = arr[i + 1];
      const z = arr[i + 2];
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
    box.min.set(minX, minY, minZ);
    box.max.set(maxX, maxY, maxZ);
  }

  computeBoundingSphere(): void {
    if (this.morphAttributes.position) {
      super.computeBoundingSphere();
      return;
    }
    let sphere = this.boundingSphere;
    if (sphere === null) {
      sphere = new THREE.Sphere();
      this.boundingSphere = sphere;
    }
    const position = this.attributes.position as THREE.BufferAttribute | undefined;
    if (!position) return;
    const arr = position.array as Float32Array;
    const len = position.count * 3;
    // Same centre derivation as three: fresh AABB over `position`, then midpoint.
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < len; i += 3) {
      const x = arr[i];
      const y = arr[i + 1];
      const z = arr[i + 2];
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    sphere.center.set(cx, cy, cz);
    let maxRadiusSq = 0;
    for (let i = 0; i < len; i += 3) {
      const dx = arr[i] - cx;
      const dy = arr[i + 1] - cy;
      const dz = arr[i + 2] - cz;
      maxRadiusSq = Math.max(maxRadiusSq, dx * dx + dy * dy + dz * dz);
    }
    sphere.radius = Math.sqrt(maxRadiusSq);
  }
}

/**
 * Indexed triangle accumulator with per-quad auto normals, optional vertex
 * colours and UVs. All quads accept a `normalHint`; winding is flipped
 * automatically when the computed normal points the wrong way.
 *
 * Storage is dual-mode for both speed and 100 % API compatibility:
 *  - **Typed mode (default)** — vertices / indices are appended straight into
 *    growable `Float32Array` / `Uint32Array` backing buffers (exponential
 *    capacity growth, no JS boxing). `toGeometry()` wraps exact-length
 *    `subarray` views into `BufferAttribute`s — zero intermediate
 *    `new Float32Array(number[])` conversion copies.
 *  - **Array mode (lazily promoted)** — a few hot callers (e.g.
 *    `buildingBuilder`'s fast wall/trim/roof writers) read the public
 *    `positions` / `normals` / `uvs` / `colors` / `indices` arrays directly and
 *    push into them / truncate via `.length = n`. On first access those fields
 *    materialise as plain `number[]` snapshots and every method switches to
 *    direct-index array writes. All further reads of the fields return the same
 *    persistent array instances, so external direct writes stay visible to
 *    `vertexCount`, `triangleCount`, `isEmpty` and `toGeometry()`.
 *
 * Hot-path methods (`addTriangle` / `addQuad` / `addCylinder` / `addFrameBox`)
 * avoid per-call and per-corner temporary objects; scratch tuples are reused.
 */
export class GeoAccumulator {
  private readonly useColors: boolean;
  private arraysMode = false;
  private arrPositions: number[] | null = null;
  private arrNormals: number[] | null = null;
  private arrUvs: number[] | null = null;
  private arrColors: number[] | null = null;
  private arrIndices: number[] | null = null;
  private bufPositions: Float32Array = EMPTY_F32;
  private bufNormals: Float32Array = EMPTY_F32;
  private bufUvs: Float32Array = EMPTY_F32;
  private bufColors: Float32Array = EMPTY_F32;
  private bufIndices: Uint32Array = EMPTY_U32;
  private vertexCountTyped = 0;
  private indexCountTyped = 0;
  private vertexCapacity = 0;
  private indexCapacity = 0;

  constructor(useVertexColors = false) {
    this.useColors = useVertexColors;
  }

  /** Plain `number[]` vertex positions (x, y, z interleaved). Promotes the accumulator to array mode. */
  get positions(): number[] {
    if (!this.arraysMode) this.promoteToArrays();
    return this.arrPositions as number[];
  }

  /** Plain `number[]` vertex normals (nx, ny, nz interleaved). Promotes the accumulator to array mode. */
  get normals(): number[] {
    if (!this.arraysMode) this.promoteToArrays();
    return this.arrNormals as number[];
  }

  /** Plain `number[]` UVs (u, v interleaved). Promotes the accumulator to array mode. */
  get uvs(): number[] {
    if (!this.arraysMode) this.promoteToArrays();
    return this.arrUvs as number[];
  }

  /** Plain `number[]` linear RGB vertex colours (empty when vertex colours are disabled). Promotes the accumulator to array mode. */
  get colors(): number[] {
    if (!this.arraysMode) this.promoteToArrays();
    return this.arrColors as number[];
  }

  /** Plain `number[]` triangle indices. Promotes the accumulator to array mode. */
  get indices(): number[] {
    if (!this.arraysMode) this.promoteToArrays();
    return this.arrIndices as number[];
  }

  get vertexColorsEnabled(): boolean {
    return this.useColors;
  }

  get vertexCount(): number {
    return this.arraysMode ? (this.arrPositions as number[]).length / 3 : this.vertexCountTyped;
  }

  get triangleCount(): number {
    return this.arraysMode ? (this.arrIndices as number[]).length / 3 : this.indexCountTyped / 3;
  }

  get isEmpty(): boolean {
    return this.arraysMode ? (this.arrIndices as number[]).length === 0 : this.indexCountTyped === 0;
  }

  /** Materialise the public plain-array views once, then stay in array mode. */
  private promoteToArrays(): void {
    const vc = this.vertexCountTyped;
    this.arrPositions = Array.from(this.bufPositions.subarray(0, vc * 3));
    this.arrNormals = Array.from(this.bufNormals.subarray(0, vc * 3));
    this.arrUvs = Array.from(this.bufUvs.subarray(0, vc * 2));
    this.arrColors = this.useColors ? Array.from(this.bufColors.subarray(0, vc * 3)) : [];
    this.arrIndices = Array.from(this.bufIndices.subarray(0, this.indexCountTyped));
    this.bufPositions = EMPTY_F32;
    this.bufNormals = EMPTY_F32;
    this.bufUvs = EMPTY_F32;
    this.bufColors = EMPTY_F32;
    this.bufIndices = EMPTY_U32;
    this.vertexCountTyped = 0;
    this.indexCountTyped = 0;
    this.vertexCapacity = 0;
    this.indexCapacity = 0;
    this.arraysMode = true;
  }

  /** Grow the typed vertex channels (exponential doubling) so `extra` more vertices fit. */
  private ensureVertexCapacity(extra: number): void {
    const need = this.vertexCountTyped + extra;
    if (need <= this.vertexCapacity) return;
    let cap = this.vertexCapacity === 0 ? INITIAL_VERTEX_CAPACITY : this.vertexCapacity;
    while (cap < need) cap *= 2;
    const pos = new Float32Array(cap * 3);
    pos.set(this.bufPositions);
    this.bufPositions = pos;
    const nor = new Float32Array(cap * 3);
    nor.set(this.bufNormals);
    this.bufNormals = nor;
    const uv = new Float32Array(cap * 2);
    uv.set(this.bufUvs);
    this.bufUvs = uv;
    if (this.useColors) {
      const col = new Float32Array(cap * 3);
      col.set(this.bufColors);
      this.bufColors = col;
    }
    this.vertexCapacity = cap;
  }

  /** Grow the typed index channel (exponential doubling) so `extra` more indices fit. */
  private ensureIndexCapacity(extra: number): void {
    const need = this.indexCountTyped + extra;
    if (need <= this.indexCapacity) return;
    let cap = this.indexCapacity === 0 ? INITIAL_INDEX_CAPACITY : this.indexCapacity;
    while (cap < need) cap *= 2;
    const idx = new Uint32Array(cap);
    idx.set(this.bufIndices);
    this.bufIndices = idx;
    this.indexCapacity = cap;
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
    color: RGB = _WHITE,
  ): number {
    if (this.arraysMode) {
      const pos = this.arrPositions as number[];
      const nor = this.arrNormals as number[];
      const uv = this.arrUvs as number[];
      const index = pos.length / 3;
      const p = pos.length;
      pos[p] = x;
      pos[p + 1] = y;
      pos[p + 2] = z;
      nor[p] = nx;
      nor[p + 1] = ny;
      nor[p + 2] = nz;
      const q = uv.length;
      uv[q] = u;
      uv[q + 1] = v;
      if (this.useColors) {
        const col = this.arrColors as number[];
        col[p] = color[0];
        col[p + 1] = color[1];
        col[p + 2] = color[2];
      }
      return index;
    }
    const vCount = this.vertexCountTyped;
    if (vCount + 1 > this.vertexCapacity) this.ensureVertexCapacity(1);
    const p = vCount * 3;
    const pos = this.bufPositions;
    const nor = this.bufNormals;
    const uv = this.bufUvs;
    pos[p] = x;
    pos[p + 1] = y;
    pos[p + 2] = z;
    nor[p] = nx;
    nor[p + 1] = ny;
    nor[p + 2] = nz;
    const q = vCount * 2;
    uv[q] = u;
    uv[q + 1] = v;
    if (this.useColors) {
      const col = this.bufColors;
      col[p] = color[0];
      col[p + 1] = color[1];
      col[p + 2] = color[2];
    }
    this.vertexCountTyped = vCount + 1;
    return vCount;
  }

  /** Append an explicit triangle by vertex indices. */
  addIndexedTriangle(a: number, b: number, c: number): void {
    if (this.arraysMode) {
      const idx = this.arrIndices as number[];
      const i = idx.length;
      idx[i] = a;
      idx[i + 1] = b;
      idx[i + 2] = c;
      return;
    }
    const iCount = this.indexCountTyped;
    if (iCount + 3 > this.indexCapacity) this.ensureIndexCapacity(3);
    const idx = this.bufIndices;
    idx[iCount] = a;
    idx[iCount + 1] = b;
    idx[iCount + 2] = c;
    this.indexCountTyped = iCount + 3;
  }

  /** Add a flat triangle. Winding is auto-oriented toward `normalHint` when given. */
  addTriangle(
    a: Vec3,
    b: Vec3,
    c: Vec3,
    color: RGB = _WHITE,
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
    const c0 = color[0];
    const c1 = color[1];
    const c2 = color[2];
    const p1x = p1[0];
    const p1y = p1[1];
    const p1z = p1[2];
    const p2x = p2[0];
    const p2y = p2[1];
    const p2z = p2[2];
    if (this.arraysMode) {
      const pos = this.arrPositions as number[];
      const nor = this.arrNormals as number[];
      const uv = this.arrUvs as number[];
      const idx = this.arrIndices as number[];
      const base = pos.length / 3;
      let p = pos.length;
      pos[p] = ax;
      pos[p + 1] = ay;
      pos[p + 2] = az;
      pos[p + 3] = p1x;
      pos[p + 4] = p1y;
      pos[p + 5] = p1z;
      pos[p + 6] = p2x;
      pos[p + 7] = p2y;
      pos[p + 8] = p2z;
      nor[p] = nx;
      nor[p + 1] = ny;
      nor[p + 2] = nz;
      nor[p + 3] = nx;
      nor[p + 4] = ny;
      nor[p + 5] = nz;
      nor[p + 6] = nx;
      nor[p + 7] = ny;
      nor[p + 8] = nz;
      const q = uv.length;
      uv[q] = u0x;
      uv[q + 1] = u0y;
      uv[q + 2] = u1x;
      uv[q + 3] = u1y;
      uv[q + 4] = u2x;
      uv[q + 5] = u2y;
      if (this.useColors) {
        const col = this.arrColors as number[];
        col[p] = c0;
        col[p + 1] = c1;
        col[p + 2] = c2;
        col[p + 3] = c0;
        col[p + 4] = c1;
        col[p + 5] = c2;
        col[p + 6] = c0;
        col[p + 7] = c1;
        col[p + 8] = c2;
      }
      p = idx.length;
      idx[p] = base;
      idx[p + 1] = base + 1;
      idx[p + 2] = base + 2;
      return;
    }
    const vCount = this.vertexCountTyped;
    if (vCount + 3 > this.vertexCapacity) this.ensureVertexCapacity(3);
    const p = vCount * 3;
    const pos = this.bufPositions;
    const nor = this.bufNormals;
    const uv = this.bufUvs;
    pos[p] = ax;
    pos[p + 1] = ay;
    pos[p + 2] = az;
    pos[p + 3] = p1x;
    pos[p + 4] = p1y;
    pos[p + 5] = p1z;
    pos[p + 6] = p2x;
    pos[p + 7] = p2y;
    pos[p + 8] = p2z;
    nor[p] = nx;
    nor[p + 1] = ny;
    nor[p + 2] = nz;
    nor[p + 3] = nx;
    nor[p + 4] = ny;
    nor[p + 5] = nz;
    nor[p + 6] = nx;
    nor[p + 7] = ny;
    nor[p + 8] = nz;
    const q = vCount * 2;
    uv[q] = u0x;
    uv[q + 1] = u0y;
    uv[q + 2] = u1x;
    uv[q + 3] = u1y;
    uv[q + 4] = u2x;
    uv[q + 5] = u2y;
    if (this.useColors) {
      const col = this.bufColors;
      col[p] = c0;
      col[p + 1] = c1;
      col[p + 2] = c2;
      col[p + 3] = c0;
      col[p + 4] = c1;
      col[p + 5] = c2;
      col[p + 6] = c0;
      col[p + 7] = c1;
      col[p + 8] = c2;
    }
    this.vertexCountTyped = vCount + 3;
    this.addIndexedTriangle(vCount, vCount + 1, vCount + 2);
  }

  /**
   * Add a flat quad (a, b, c, d in order around the perimeter). Per-corner
   * colours / UVs are preserved if winding is flipped to satisfy `normalHint`.
   * Allocation-free: corner/uv/colour values are selected by scalar locals.
   */
  addQuad(
    a: Vec3,
    b: Vec3,
    c: Vec3,
    d: Vec3,
    color: ColorSpec = _WHITE,
    uv?: QuadUVs,
    normalHint?: Vec3,
  ): void {
    const color4 = isColor4(color) ? color : null;
    const flat = color4 ? _WHITE : (color as RGB);
    // Per-corner colours/UVs in perimeter order.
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
    // Output corner order: 0 = a, 1 = (flip ? d : b), 2 = c, 3 = (flip ? b : d).
    const p1x = flip ? dx : bx;
    const p1y = flip ? dy : by;
    const p1z = flip ? dz : bz;
    const p3x = flip ? bx : dx;
    const p3y = flip ? by : dy;
    const p3z = flip ? bz : dz;
    const c1 = flip ? col3 : col1;
    const c3 = flip ? col1 : col3;
    const v1x = flip ? u3x : u1x;
    const v1y = flip ? u3y : u1y;
    const v3x = flip ? u1x : u3x;
    const v3y = flip ? u1y : u3y;
    const r0 = col0[0];
    const g0 = col0[1];
    const b0 = col0[2];
    const r1 = c1[0];
    const g1 = c1[1];
    const b1 = c1[2];
    const r2 = col2[0];
    const g2 = col2[1];
    const b2 = col2[2];
    const r3 = c3[0];
    const g3 = c3[1];
    const b3 = c3[2];
    if (this.arraysMode) {
      const pos = this.arrPositions as number[];
      const nor = this.arrNormals as number[];
      const uvArr = this.arrUvs as number[];
      const idx = this.arrIndices as number[];
      const base = pos.length / 3;
      const p = pos.length;
      pos[p] = ax;
      pos[p + 1] = ay;
      pos[p + 2] = az;
      pos[p + 3] = p1x;
      pos[p + 4] = p1y;
      pos[p + 5] = p1z;
      pos[p + 6] = cx;
      pos[p + 7] = cy;
      pos[p + 8] = cz;
      pos[p + 9] = p3x;
      pos[p + 10] = p3y;
      pos[p + 11] = p3z;
      nor[p] = nx;
      nor[p + 1] = ny;
      nor[p + 2] = nz;
      nor[p + 3] = nx;
      nor[p + 4] = ny;
      nor[p + 5] = nz;
      nor[p + 6] = nx;
      nor[p + 7] = ny;
      nor[p + 8] = nz;
      nor[p + 9] = nx;
      nor[p + 10] = ny;
      nor[p + 11] = nz;
      const q = uvArr.length;
      uvArr[q] = u0x;
      uvArr[q + 1] = u0y;
      uvArr[q + 2] = v1x;
      uvArr[q + 3] = v1y;
      uvArr[q + 4] = u2x;
      uvArr[q + 5] = u2y;
      uvArr[q + 6] = v3x;
      uvArr[q + 7] = v3y;
      if (this.useColors) {
        const col = this.arrColors as number[];
        col[p] = r0;
        col[p + 1] = g0;
        col[p + 2] = b0;
        col[p + 3] = r1;
        col[p + 4] = g1;
        col[p + 5] = b1;
        col[p + 6] = r2;
        col[p + 7] = g2;
        col[p + 8] = b2;
        col[p + 9] = r3;
        col[p + 10] = g3;
        col[p + 11] = b3;
      }
      const k = idx.length;
      idx[k] = base;
      idx[k + 1] = base + 1;
      idx[k + 2] = base + 2;
      idx[k + 3] = base;
      idx[k + 4] = base + 2;
      idx[k + 5] = base + 3;
      return;
    }
    const vCount = this.vertexCountTyped;
    if (vCount + 4 > this.vertexCapacity) this.ensureVertexCapacity(4);
    const p = vCount * 3;
    const pos = this.bufPositions;
    const nor = this.bufNormals;
    const uvBuf = this.bufUvs;
    pos[p] = ax;
    pos[p + 1] = ay;
    pos[p + 2] = az;
    pos[p + 3] = p1x;
    pos[p + 4] = p1y;
    pos[p + 5] = p1z;
    pos[p + 6] = cx;
    pos[p + 7] = cy;
    pos[p + 8] = cz;
    pos[p + 9] = p3x;
    pos[p + 10] = p3y;
    pos[p + 11] = p3z;
    nor[p] = nx;
    nor[p + 1] = ny;
    nor[p + 2] = nz;
    nor[p + 3] = nx;
    nor[p + 4] = ny;
    nor[p + 5] = nz;
    nor[p + 6] = nx;
    nor[p + 7] = ny;
    nor[p + 8] = nz;
    nor[p + 9] = nx;
    nor[p + 10] = ny;
    nor[p + 11] = nz;
    const q = vCount * 2;
    uvBuf[q] = u0x;
    uvBuf[q + 1] = u0y;
    uvBuf[q + 2] = v1x;
    uvBuf[q + 3] = v1y;
    uvBuf[q + 4] = u2x;
    uvBuf[q + 5] = u2y;
    uvBuf[q + 6] = v3x;
    uvBuf[q + 7] = v3y;
    if (this.useColors) {
      const col = this.bufColors;
      col[p] = r0;
      col[p + 1] = g0;
      col[p + 2] = b0;
      col[p + 3] = r1;
      col[p + 4] = g1;
      col[p + 5] = b1;
      col[p + 6] = r2;
      col[p + 7] = g2;
      col[p + 8] = b2;
      col[p + 9] = r3;
      col[p + 10] = g3;
      col[p + 11] = b3;
    }
    this.vertexCountTyped = vCount + 4;
    this.addIndexedTriangle(vCount, vCount + 1, vCount + 2);
    this.addIndexedTriangle(vCount, vCount + 2, vCount + 3);
  }

  /** Add a horizontal (XZ) triangle guaranteed to face +Y. */
  addHorizontalTriangle(
    a: PlanarPoint,
    b: PlanarPoint,
    c: PlanarPoint,
    y: number,
    color: RGB = _WHITE,
    uvScale = 1,
  ): void {
    this.pushHorizontalTriangle(a, b, c, y, color, color, color, uvScale);
  }

  /**
   * Same as `addHorizontalTriangle` with per-corner colours (used by
   * `addHorizontalPolygon` for colour callbacks without a rewrite pass).
   */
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
    let pb = b;
    let pc = c;
    let cb = colorB;
    let cc = colorC;
    if (crossY > 0) {
      pb = c;
      pc = b;
      cb = colorC;
      cc = colorB;
    }
    const ax = a[0];
    const az = a[1];
    const bx = pb[0];
    const bz = pb[1];
    const cx = pc[0];
    const cz = pc[1];
    if (this.arraysMode) {
      const pos = this.arrPositions as number[];
      const nor = this.arrNormals as number[];
      const uv = this.arrUvs as number[];
      const idx = this.arrIndices as number[];
      const base = pos.length / 3;
      const p = pos.length;
      pos[p] = ax;
      pos[p + 1] = y;
      pos[p + 2] = az;
      pos[p + 3] = bx;
      pos[p + 4] = y;
      pos[p + 5] = bz;
      pos[p + 6] = cx;
      pos[p + 7] = y;
      pos[p + 8] = cz;
      nor[p] = 0;
      nor[p + 1] = 1;
      nor[p + 2] = 0;
      nor[p + 3] = 0;
      nor[p + 4] = 1;
      nor[p + 5] = 0;
      nor[p + 6] = 0;
      nor[p + 7] = 1;
      nor[p + 8] = 0;
      const q = uv.length;
      uv[q] = ax * uvScale;
      uv[q + 1] = az * uvScale;
      uv[q + 2] = bx * uvScale;
      uv[q + 3] = bz * uvScale;
      uv[q + 4] = cx * uvScale;
      uv[q + 5] = cz * uvScale;
      if (this.useColors) {
        const col = this.arrColors as number[];
        col[p] = colorA[0];
        col[p + 1] = colorA[1];
        col[p + 2] = colorA[2];
        col[p + 3] = cb[0];
        col[p + 4] = cb[1];
        col[p + 5] = cb[2];
        col[p + 6] = cc[0];
        col[p + 7] = cc[1];
        col[p + 8] = cc[2];
      }
      const k = idx.length;
      idx[k] = base;
      idx[k + 1] = base + 1;
      idx[k + 2] = base + 2;
      return;
    }
    const vCount = this.vertexCountTyped;
    if (vCount + 3 > this.vertexCapacity) this.ensureVertexCapacity(3);
    const p = vCount * 3;
    const pos = this.bufPositions;
    const nor = this.bufNormals;
    const uvBuf = this.bufUvs;
    pos[p] = ax;
    pos[p + 1] = y;
    pos[p + 2] = az;
    pos[p + 3] = bx;
    pos[p + 4] = y;
    pos[p + 5] = bz;
    pos[p + 6] = cx;
    pos[p + 7] = y;
    pos[p + 8] = cz;
    nor[p] = 0;
    nor[p + 1] = 1;
    nor[p + 2] = 0;
    nor[p + 3] = 0;
    nor[p + 4] = 1;
    nor[p + 5] = 0;
    nor[p + 6] = 0;
    nor[p + 7] = 1;
    nor[p + 8] = 0;
    const q = vCount * 2;
    uvBuf[q] = ax * uvScale;
    uvBuf[q + 1] = az * uvScale;
    uvBuf[q + 2] = bx * uvScale;
    uvBuf[q + 3] = bz * uvScale;
    uvBuf[q + 4] = cx * uvScale;
    uvBuf[q + 5] = cz * uvScale;
    if (this.useColors) {
      const col = this.bufColors;
      col[p] = colorA[0];
      col[p + 1] = colorA[1];
      col[p + 2] = colorA[2];
      col[p + 3] = cb[0];
      col[p + 4] = cb[1];
      col[p + 5] = cb[2];
      col[p + 6] = cc[0];
      col[p + 7] = cc[1];
      col[p + 8] = cc[2];
    }
    this.vertexCountTyped = vCount + 3;
    this.addIndexedTriangle(vCount, vCount + 1, vCount + 2);
  }

  /** Vertical cylinder side walls (+ optional top cap). */
  addCylinder(
    cx: number,
    cz: number,
    yBottom: number,
    yTop: number,
    radius: number,
    segments: number,
    color: RGB = _WHITE,
    capTop = true,
  ): void {
    const segs = Math.max(3, Math.floor(segments));
    const height = yTop - yBottom;
    if (height <= 1e-4) return;
    // Reused scratch tuples: `addQuad` / `addTriangle` copy values immediately.
    const qa: Vec3 = [0, 0, 0];
    const qb: Vec3 = [0, 0, 0];
    const qc: Vec3 = [0, 0, 0];
    const qd: Vec3 = [0, 0, 0];
    const quv0: PlanarPoint = [0, 0];
    const quv1: PlanarPoint = [0, 0];
    const quv2: PlanarPoint = [0, 0];
    const quv3: PlanarPoint = [0, 0];
    const quvs: QuadUVs = [quv0, quv1, quv2, quv3];
    const hint: Vec3 = [0, 0, 0];
    const ta: Vec3 = [0, 0, 0];
    const tb: Vec3 = [0, 0, 0];
    const tc: Vec3 = [0, 0, 0];
    const tuv0: PlanarPoint = [0, 0];
    const tuv1: PlanarPoint = [0, 0];
    const tuv2: PlanarPoint = [0, 0];
    const tuvs: [PlanarPoint, PlanarPoint, PlanarPoint] = [tuv0, tuv1, tuv2];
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
      qa[0] = x0;
      qa[1] = yBottom;
      qa[2] = z0;
      qb[0] = x1;
      qb[1] = yBottom;
      qb[2] = z1;
      qc[0] = x1;
      qc[1] = yTop;
      qc[2] = z1;
      qd[0] = x0;
      qd[1] = yTop;
      qd[2] = z0;
      quv0[0] = u0;
      quv0[1] = yBottom;
      quv1[0] = u1;
      quv1[1] = yBottom;
      quv2[0] = u1;
      quv2[1] = yTop;
      quv3[0] = u0;
      quv3[1] = yTop;
      hint[0] = (x0 + x1) * 0.5 - cx;
      hint[1] = 0;
      hint[2] = (z0 + z1) * 0.5 - cz;
      this.addQuad(qa, qb, qc, qd, color, quvs, hint);
      if (capTop) {
        ta[0] = cx;
        ta[1] = yTop;
        ta[2] = cz;
        tb[0] = x0;
        tb[1] = yTop;
        tb[2] = z0;
        tc[0] = x1;
        tc[1] = yTop;
        tc[2] = z1;
        tuv0[0] = 0;
        tuv0[1] = 0;
        tuv1[0] = u0;
        tuv1[1] = 0;
        tuv2[0] = u1;
        tuv2[1] = 0;
        this.addTriangle(ta, tb, tc, color, _UP, tuvs);
      }
    }
  }

  /**
   * Convert into an indexed `THREE.BufferGeometry`.
   *  - Array mode: single tight conversion pass per channel (≈2.7× faster than
   *    the `Float32Array(jsArray)` constructor) with the AABB fused into the
   *    position pass; index buffer typed from the vertex count (no extra scan).
   *  - Typed mode: zero-copy `subarray` views directly onto the backing buffers.
   */
  toGeometry(): THREE.BufferGeometry {
    const geometry = new FastBoundsBufferGeometry();
    if (this.arraysMode) {
      const posSrc = this.arrPositions as number[];
      const norSrc = this.arrNormals as number[];
      const uvSrc = this.arrUvs as number[];
      const idxSrc = this.arrIndices as number[];
      const pLen = posSrc.length;
      const pos = new Float32Array(pLen);
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < pLen; i += 3) {
        const x = (pos[i] = posSrc[i]);
        const y = (pos[i + 1] = posSrc[i + 1]);
        const z = (pos[i + 2] = posSrc[i + 2]);
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
        minZ = Math.min(minZ, z);
        maxZ = Math.max(maxZ, z);
      }
      const nLen = norSrc.length;
      const nor = new Float32Array(nLen);
      for (let i = 0; i < nLen; i++) nor[i] = norSrc[i];
      const uLen = uvSrc.length;
      const uv = new Float32Array(uLen);
      for (let i = 0; i < uLen; i++) uv[i] = uvSrc[i];
      let col: Float32Array | null = null;
      if (this.useColors) {
        const colSrc = this.arrColors as number[];
        const cLen = colSrc.length;
        col = new Float32Array(cLen);
        for (let i = 0; i < cLen; i++) col[i] = colSrc[i];
      }
      const iLen = idxSrc.length;
      // Every appended vertex is referenced in order, so max index = vertexCount - 1:
      // ≤ 65535 vertices → Uint16 (same choice as THREE's arrayNeedsUint32 scan), else Uint32.
      let index: Uint16Array | Uint32Array;
      if (pLen / 3 > 65536) {
        const ia = new Uint32Array(iLen);
        for (let i = 0; i < iLen; i++) ia[i] = idxSrc[i];
        index = ia;
      } else {
        const ia = new Uint16Array(iLen);
        for (let i = 0; i < iLen; i++) ia[i] = idxSrc[i];
        index = ia;
      }
      geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geometry.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      if (col) geometry.setAttribute('color', new THREE.BufferAttribute(col, 3));
      geometry.setIndex(new THREE.BufferAttribute(index, 1));
      geometry.boundingBox = new THREE.Box3(
        new THREE.Vector3(minX, minY, minZ),
        new THREE.Vector3(maxX, maxY, maxZ),
      );
      geometry.computeBoundingSphere();
      return geometry;
    }
    const vc = this.vertexCountTyped;
    geometry.setAttribute('position', new THREE.BufferAttribute(this.bufPositions.subarray(0, vc * 3), 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(this.bufNormals.subarray(0, vc * 3), 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(this.bufUvs.subarray(0, vc * 2), 2));
    if (this.useColors) {
      geometry.setAttribute('color', new THREE.BufferAttribute(this.bufColors.subarray(0, vc * 3), 3));
    }
    const iCount = this.indexCountTyped;
    if (vc > 65536) {
      geometry.setIndex(new THREE.BufferAttribute(this.bufIndices.subarray(0, iCount), 1));
    } else {
      // Mirror THREE's arrayNeedsUint32 choice (Uint16 when every index ≤ 65535).
      geometry.setIndex(new THREE.BufferAttribute(new Uint16Array(this.bufIndices.subarray(0, iCount)), 1));
    }
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return geometry;
  }
}

/* -------------------------------------------------------------------------- */
/* Horizontal polygon fill                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Triangulate an outer ring + holes and append it to `acc` as up-facing
 * triangles at height `y`. `color` may be a constant or a per-vertex function.
 */
export function addHorizontalPolygon(
  acc: GeoAccumulator,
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
    const pa = a;
    let pb = b;
    let pc = c;
    if (crossY > 0) {
      pb = c;
      pc = b;
    }
    if (typeof color === 'function') {
      // pa/pb/pc are already wound so the normal faces +Y (crossY <= 0).
      acc.addHorizontalTriangleRGB(
        pa,
        pb,
        pc,
        y,
        color(pa[0], pa[1]),
        color(pb[0], pb[1]),
        color(pc[0], pc[1]),
        uvScale,
      );
    } else {
      acc.addHorizontalTriangle(pa, pb, pc, y, color, uvScale);
    }
    added++;
  }
  return added;
}

/* -------------------------------------------------------------------------- */
/* Oriented rectangular boxes in an edge-local frame                            */
/* -------------------------------------------------------------------------- */

/**
 * Local frame along a wall / edge:
 *   P(s, out, y) = (ox + dx*s + nx*out, y, oz + dz*s + nz*out)
 * where `d = (dx, dz)` runs along the edge and `n = (nx, nz)` is its right
 * normal (outward for a CCW ring).
 */
export interface EdgeFrame {
  ox: number;
  oz: number;
  dx: number;
  dz: number;
  nx: number;
  nz: number;
  length: number;
}

export interface FrameBoxOptions {
  topColor?: RGB;
  bottomColor?: RGB;
  innerColor?: RGB;
  skipInner?: boolean;
  skipBottom?: boolean;
  skipTop?: boolean;
  skipOuter?: boolean;
  /** UV multiplier applied to metre coordinates (default 1). */
  uvScale?: number;
}

/**
 * Append an axis-aligned box inside an edge frame (spanning s0..s1 along the
 * edge, out0..out1 perpendicular, y0..y1 vertically).
 */
export function addFrameBox(
  acc: GeoAccumulator,
  frame: EdgeFrame,
  s0: number,
  s1: number,
  out0: number,
  out1: number,
  y0: number,
  y1: number,
  color: RGB,
  options: FrameBoxOptions = {},
): void {
  if (s1 - s0 < 1e-5 || y1 - y0 < 1e-5) return;
  const { ox, oz, dx, dz, nx, nz } = frame;
  const uv = options.uvScale ?? 1;
  const topColor = options.topColor ?? color;
  const bottomColor = options.bottomColor ?? rgbScale(color, 0.82);
  const innerColor = options.innerColor ?? color;
  const hasDepth = Math.abs(out1 - out0) > 1e-5;

  // Scratch tuples reused across all faces; `addQuad` copies values eagerly.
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

  // Outer face (out = out1)
  if (!options.skipOuter) {
    setPoint(qa, s0, out1, y0);
    setPoint(qb, s1, out1, y0);
    setPoint(qc, s1, out1, y1);
    setPoint(qd, s0, out1, y1);
    setUV(s0, s1, y0, y1);
    hint[0] = nx;
    hint[1] = 0;
    hint[2] = nz;
    acc.addQuad(qa, qb, qc, qd, color, quv, hint);
  }
  // Inner face (out = out0)
  if (!options.skipInner && hasDepth) {
    setPoint(qa, s0, out0, y0);
    setPoint(qb, s1, out0, y0);
    setPoint(qc, s1, out0, y1);
    setPoint(qd, s0, out0, y1);
    setUV(s0, s1, y0, y1);
    hint[0] = -nx;
    hint[1] = 0;
    hint[2] = -nz;
    acc.addQuad(qa, qb, qc, qd, innerColor, quv, hint);
  }
  // Left end (s = s0)
  if (hasDepth) {
    setPoint(qa, s0, out0, y0);
    setPoint(qb, s0, out1, y0);
    setPoint(qc, s0, out1, y1);
    setPoint(qd, s0, out0, y1);
    setUV(out0, out1, y0, y1);
    hint[0] = -dx;
    hint[1] = 0;
    hint[2] = -dz;
    acc.addQuad(qa, qb, qc, qd, color, quv, hint);
    // Right end (s = s1)
    setPoint(qa, s1, out0, y0);
    setPoint(qb, s1, out1, y0);
    setPoint(qc, s1, out1, y1);
    setPoint(qd, s1, out0, y1);
    setUV(out0, out1, y0, y1);
    hint[0] = dx;
    hint[1] = 0;
    hint[2] = dz;
    acc.addQuad(qa, qb, qc, qd, color, quv, hint);
  }
  // Top face (y = y1)
  if (!options.skipTop) {
    setPoint(qa, s0, out0, y1);
    setPoint(qb, s1, out0, y1);
    setPoint(qc, s1, out1, y1);
    setPoint(qd, s0, out1, y1);
    setUV(s0, s1, out0, out1);
    acc.addQuad(qa, qb, qc, qd, topColor, quv, _UP);
  }
  // Bottom face (y = y0)
  if (!options.skipBottom && hasDepth) {
    setPoint(qa, s0, out0, y0);
    setPoint(qb, s1, out0, y0);
    setPoint(qc, s1, out1, y0);
    setPoint(qd, s0, out1, y0);
    setUV(s0, s1, out0, out1);
    acc.addQuad(qa, qb, qc, qd, bottomColor, quv, _DOWN);
  }
}

/** Add a 4-sided pyramid cap (e.g. brick gate-pier crown). */
export function addPyramid(
  acc: GeoAccumulator,
  cx: number,
  cz: number,
  yBase: number,
  yApex: number,
  halfBase: number,
  halfDepth: number,
  color: RGB,
  rotationY = 0,
): void {
  const cos = Math.cos(rotationY);
  const sin = Math.sin(rotationY);
  const corners: Vec3[] = [
    [-halfBase, -halfDepth],
    [halfBase, -halfDepth],
    [halfBase, halfDepth],
    [-halfBase, halfDepth],
  ].map(([x, z]) => [cx + x * cos - z * sin, yBase, cz + x * sin + z * cos] as Vec3);
  const apex: Vec3 = [cx, yApex, cz];
  for (let i = 0; i < 4; i++) {
    const a = corners[i]!;
    const b = corners[(i + 1) % 4]!;
    const midX = (a[0] + b[0]) * 0.5 - cx;
    const midZ = (a[2] + b[2]) * 0.5 - cz;
    acc.addTriangle(a, b, apex, color, [midX, 0.3, midZ]);
  }
}

/* -------------------------------------------------------------------------- */
/* Material helpers                                                             */
/* -------------------------------------------------------------------------- */

/** Attach the shared directional height fog to any built-in material. */
export function attachFog<T extends THREE.Material>(
  material: T,
  fogUniforms?: FogUniforms | null,
): T {
  applyDirectionalHeightFog(material, fogUniforms ?? getDefaultFogUniforms());
  return material;
}

/** Dispose a group's geometries and materials (used by `dispose()`). */
export function disposeGroup(root: THREE.Object3D): void {
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(material)) {
      for (const m of material) m.dispose();
    } else if (material) {
      material.dispose();
    }
  });
}
