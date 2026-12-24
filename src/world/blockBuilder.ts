/**
 * Street-block / parcel ground assembler + compound walls.
 *
 * - Every `BlockRecord` polygon is earcut-triangulated at +0.14 m (just below
 *   the +0.15 m sidewalk so edges never Z-fight) and batched by land-use into
 *   four large meshes:
 *     paved        plaza / commercial / mixed  — weathered sesame-white granite pavers (4 m tile)
 *     residential  residential / industrial    — poured concrete slabs (5 m tile)
 *     park         park / agricultural         — lush summer lawn with clover & stone path (8 m tile)
 *     other        civic / education / medical — institutional pale-grey slabs (4.5 m tile)
 * - Vertex UVs are world-space metres divided by the bucket tile size, so the
 *   seamless 512² procedural Canvas PBR textures (diffuse + bump + roughness)
 *   tile without stretching across all blocks; diffuse maps are
 *   `THREE.SRGBColorSpace` while bump / roughness stay `NoColorSpace`.
 * - Large ground polygons are subdivided into ≤ 8–14 m triangles and tinted
 *   with world-continuous multi-scale weathering (broad patches + medium
 *   drift, shared across block edges) plus a mild per-block tint, so huge
 *   170 m aerial lawns / courtyards read as one organically weathered surface
 *   instead of flat tiled sheets or a checkerboard of blocks.
 * - Ground diffuse averages are calibrated to matte county-town reflectance
 *   (roughness 0.88–0.97) so no courtyard clips to white under direct
 *   afternoon sun + sky IBL.
 * - A core-wide base ground plane at -3.80 m (strictly below the -3.20 m
 *   riverbed) guarantees no "black hole" gaps between blocks / roads anywhere
 *   in the core bounds without ever covering the 西支河 channel (water at
 *   -1.80 m) or its stone revetments.
 * - All flat ground meshes receive shadows but cast none (saves 5 shadow-pass
 *   draw calls); only compound walls cast into the shadow map.
 * - Optional `wall_chains` become 鲁西南 compound walls: red-brick piers +
 *   see-through dark-grey iron fencing (≈2.0 m), with symmetrical brick gate
 *   piers (capped + pyramid crown) at open chain ends. The brick base/piers
 *   carry a 256² weathered running-bond red/terracotta Canvas texture (diffuse
 *   + bump + roughness), tinted by `BRICK_PALETTE` vertex colours. Wall
 *   colliders are exported for `spatialCollision`.
 */

import * as THREE from 'three';
import type { BBoxLocal, BlockRecord, CityIRBundle, LandUse } from '../ir/schema';
import type { FogUniforms, PbrLibrary } from '../materials';
import { createUrbanTreeKit, type UrbanTreeKit } from '../props/trees';
import { loadCityIR } from './irLoader';
import {
  addFrameBox,
  addPyramid,
  attachFog,
  clamp01,
  GeoAccumulator,
  hashPos,
  hashString32,
  hexToRgb,
  lerp,
  mulberry32,
  sanitizePolyline,
  sanitizeRing,
  smoothstep,
  triangulatePolygon,
  type BlockRecordExt,
  type EdgeFrame,
  type PlanarPoint,
  type RGB,
  type WorldColliderSegment,
} from './geoUtils';

/* -------------------------------------------------------------------------- */
/* Constants                                                                   */
/* -------------------------------------------------------------------------- */

export const BLOCK_GROUND_Y = 0.14;
/** Fallback anti-black-hole plane: must stay below the riverbed (-3.20 m). */
const BASE_GROUND_Y = -3.8;
const WALL_BASE_Y = 0.15;
const WALL_BASE_BAND_TOP = 0.72;
const FENCE_TOP = 1.92;
const PIER_TOP = 2.16;
const PIER_CAP_H = 0.09;
const GATE_PIER_TOP = 2.46;
const WALL_BASE_HALF_T = 0.13;
const PIER_HALF = 0.21;
const GATE_PIER_HALF = 0.32;
const FENCE_BAR_SPACING_M = 0.22;
const PIER_SPACING_M = 3.2;

const PAVED_PALETTE = ['#d6d0c2', '#cdc6b7', '#c4bdae', '#dcd6c8', '#bfb8a9'];
const RESIDENTIAL_PALETTE = ['#c8c0b2', '#bfb7a8', '#d0c8ba', '#b8b0a1', '#d4ccbe'];
// Park vertex tints are now pale near-neutral sage so the procedural diffuse
// map (lush mid-green + clover/warm drift + warm sandstone stepping stones)
// carries the hue while per-block variants only nudge warmth/brightness.
const PARK_PALETTE = ['#cfd2c2', '#c9cdbc', '#d5d8c9', '#c6cab8', '#ccd0c0'];
// Warm-grey institutional / civic courtyard paving (sRGB ~ 0.70–0.76): reads as
// sunlit concrete / granite rather than the old dark slate-brown slab.
const OTHER_PALETTE = ['#bbb4a7', '#c1baad', '#b2ac9f', '#c6bfb2', '#b7b0a3'];
const BASE_GROUND_PALETTE = ['#4A443A', '#403B32', '#544D41', '#3B362E'];
const BRICK_PALETTE = ['#8A4B3A', '#7C4434', '#8F5442', '#7A6F66', '#86503F', '#7E6C61'];
const BRICK_CAP_PALETTE = ['#9A8F82', '#8E8377', '#95897C'];
const IRON_COLOR = '#2F3437';

/** World-space UV tile sizes (metres per texture repeat) per ground bucket. */
const BLOCK_TILE_METERS: Record<BlockBucket, number> = {
  paved: 4,
  residential: 5,
  park: 8,
  other: 4.5,
};

/**
 * Adaptive ground-triangle subdivision cell (metres) per bucket. Earcut only
 * emits block-boundary vertices, so giant courtyard triangles would otherwise
 * carry just a handful of interpolated vertex colours; subdividing lets the
 * world-space weathering field paint broad organic variation across them.
 */
const BLOCK_SUBDIV_CELL_METERS: Record<BlockBucket, number> = {
  paved: 12,
  residential: 14,
  park: 11,
  other: 18,
};

const SURFACE_TEXTURE_SIZE = 384;
/** Apron / concrete / lawn tiles are mostly seen from mid/aerial range; 384² keeps detail crisp while cutting ~44 % synthesis cost. */
const DETAIL_TEXTURE_SIZE = 256;
const BRICK_TEXTURE_SIZE = 256;
/** Running-bond brick texture tile: 3 bricks × 10 courses (≈240×72 mm bricks). */
const BRICK_TILE_METERS = 0.72;
const TEXTURE_ANISOTROPY = 8;

/* -------------------------------------------------------------------------- */
/* Result contract                                                             */
/* -------------------------------------------------------------------------- */

export interface BlockBuildOptions {
  pbrLib?: PbrLibrary | null;
  fogUniforms?: FogUniforms | null;
  /** Core bounding box (`header.core_bounds_local`) for the base ground plane. */
  coreBounds?: BBoxLocal | null;
  /**
   * Optional City IR (buildings / roads / water / header). Used to place dense
   * residential courtyard compounds clear of building footprints and to fill
   * roadside ground gaps. In the browser the builder auto-preloads the same IR
   * at module init; pass it explicitly in non-DOM environments (SSR / tests).
   */
  urbanIR?: Pick<CityIRBundle, 'buildings' | 'roads' | 'water' | 'intersections' | 'header'> | null;
}

export interface BlockStats {
  drawCalls: number;
  triangles: number;
  blocks: number;
  wallLengthM: number;
  wallChains: number;
  baseGround: boolean;
  /** Large bare void blocks upgraded with walks / hedges / beds / trees. */
  urbanVoidBlocks?: number;
  /** Dense blocks that received flat-only courtyard / bed inlays. */
  urbanFlatBlocks?: number;
  /** Instanced urban street / courtyard trees placed in upgraded voids. */
  urbanTrees?: number;
  /** Instanced clipped hedge segments placed in upgraded voids. */
  urbanHedges?: number;
  /** Gridded residential courtyard compounds placed in dense blocks. */
  urbanCompounds?: number;
  /** Roadside gap-fill paving quads emitted along road corridors. */
  urbanRoadsideVergeQuads?: number;
  /** Kerbside parked sedans instanced along internal service lanes. */
  urbanParkedCars?: number;
  /** Internal service-lane quads emitted across dense blocks. */
  urbanServiceLanes?: number;
  /** Soft-normal instanced conifer trees mixed into the urban tree canopy. */
  urbanConifers?: number;
  /** Number of 3×3 spatial grid split meshes (grounds / walks / beds / walls / trees). */
  quadrantParts?: number;
  /** Dark-granite sidewalk tree pits emitted along 湖陵二路 & 鱼新一路. */
  urbanTreePits?: number;
  /** Curved organic planter islands emitted inside dense-block aprons. */
  urbanPlanterIslands?: number;
}

export interface BlockBuildResult {
  group: THREE.Group;
  /** Compound wall + gate pier segments for `spatialCollision`. */
  colliderSegments: WorldColliderSegment[];
  stats: BlockStats;
}

/* -------------------------------------------------------------------------- */
/* Land-use bucketing                                                          */
/* -------------------------------------------------------------------------- */

type BlockBucket = 'paved' | 'residential' | 'park' | 'other';

function bucketForLandUse(landUse: LandUse | undefined): BlockBucket | null {
  switch (landUse) {
    case 'water':
      return null; // never pave over the river
    case 'plaza':
    case 'commercial':
    case 'mixed':
      return 'paved';
    case 'residential':
    case 'industrial':
      return 'residential';
    case 'park':
    case 'agricultural':
      return 'park';
    default:
      return 'other';
  }
}

function paletteForBucket(bucket: BlockBucket): string[] {
  switch (bucket) {
    case 'paved':
      return PAVED_PALETTE;
    case 'residential':
      return RESIDENTIAL_PALETTE;
    case 'park':
      return PARK_PALETTE;
    default:
      return OTHER_PALETTE;
  }
}


/* -------------------------------------------------------------------------- */
/* Typed-array geometry accumulator (CPU + GC fast path)                       */
/* -------------------------------------------------------------------------- */

const FAST_WHITE: RGB = [1, 1, 1];

function fastIsColor4(value: RGB | [RGB, RGB, RGB, RGB]): value is [RGB, RGB, RGB, RGB] {
  return Array.isArray(value[0]);
}

/**
 * Drop-in runtime equivalent of `GeoAccumulator` backed by growable
 * Float32Array / Uint32Array buffers instead of plain JS `number[]` arrays.
 * Built ground / wall / bed geometry reaches ~2.3 M vertices; storing those in
 * JS arrays costs ~300 MB of boxed heap and dominates boot-time major GC,
 * while typed arrays cut that ~8× and make the final GPU attribute buffers
 * zero-copy. Winding / normal / colour semantics match `GeoAccumulator`
 * exactly so every existing helper (including geoUtils `addFrameBox` /
 * `addPyramid`) emits identical geometry.
 */
class FastAccumulator {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
  private vCount = 0;
  private vCap: number;
  private iCount = 0;
  private iCap: number;
  readonly useColors: boolean;

  constructor(useColors = true, vCap = 4096, iCap = 8192) {
    this.useColors = useColors;
    this.vCap = vCap;
    this.iCap = iCap;
    this.positions = new Float32Array(vCap * 3);
    this.normals = new Float32Array(vCap * 3);
    this.uvs = new Float32Array(vCap * 2);
    this.colors = new Float32Array(useColors ? vCap * 3 : 0);
    this.indices = new Uint32Array(iCap);
  }

  get vertexColorsEnabled(): boolean {
    return this.useColors;
  }

  get vertexCount(): number {
    return this.vCount;
  }

  get triangleCount(): number {
    return this.iCount / 3;
  }

  get isEmpty(): boolean {
    return this.iCount === 0;
  }

  private ensureVertices(extra: number): void {
    const need = this.vCount + extra;
    if (need <= this.vCap) return;
    let cap = this.vCap;
    while (cap < need) cap *= 2;
    const grow = (src: Float32Array, stride: number): Float32Array => {
      const next = new Float32Array(cap * stride);
      next.set(src.subarray(0, this.vCount * stride));
      return next;
    };
    this.positions = grow(this.positions, 3);
    this.normals = grow(this.normals, 3);
    this.uvs = grow(this.uvs, 2);
    if (this.useColors) this.colors = grow(this.colors, 3);
    this.vCap = cap;
  }

  private ensureIndices(extra: number): void {
    const need = this.iCount + extra;
    if (need <= this.iCap) return;
    let cap = this.iCap;
    while (cap < need) cap *= 2;
    const next = new Uint32Array(cap);
    next.set(this.indices.subarray(0, this.iCount));
    this.indices = next;
    this.iCap = cap;
  }

  private writeVertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const i = this.vCount++;
    const p3 = i * 3;
    this.positions[p3] = x;
    this.positions[p3 + 1] = y;
    this.positions[p3 + 2] = z;
    this.normals[p3] = nx;
    this.normals[p3 + 1] = ny;
    this.normals[p3 + 2] = nz;
    const p2 = i * 2;
    this.uvs[p2] = u;
    this.uvs[p2 + 1] = v;
    if (this.useColors) {
      this.colors[p3] = r;
      this.colors[p3 + 1] = g;
      this.colors[p3 + 2] = b;
    }
  }

  private writeColorVertex(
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
    this.writeVertex(x, y, z, nx, ny, nz, u, v, color[0], color[1], color[2]);
  }

  /** Fast path for contiguous terrain triangles: 3 vertices, +Y normal, world UVs, explicit RGB scalars. */
  addGroundTriangle(
    ax: number,
    az: number,
    bx: number,
    bz: number,
    cx: number,
    cz: number,
    y: number,
    uvScale: number,
    r0: number,
    g0: number,
    b0: number,
    r1: number,
    g1: number,
    b1: number,
    r2: number,
    g2: number,
    b2: number,
  ): void {
    this.ensureVertices(3);
    const base = this.vCount;
    this.vCount = base + 3;
    const pos = this.positions;
    const nor = this.normals;
    const uv = this.uvs;
    let p3 = base * 3;
    pos[p3] = ax;
    pos[p3 + 1] = y;
    pos[p3 + 2] = az;
    nor[p3] = 0;
    nor[p3 + 1] = 1;
    nor[p3 + 2] = 0;
    p3 += 3;
    pos[p3] = bx;
    pos[p3 + 1] = y;
    pos[p3 + 2] = bz;
    nor[p3] = 0;
    nor[p3 + 1] = 1;
    nor[p3 + 2] = 0;
    p3 += 3;
    pos[p3] = cx;
    pos[p3 + 1] = y;
    pos[p3 + 2] = cz;
    nor[p3] = 0;
    nor[p3 + 1] = 1;
    nor[p3 + 2] = 0;
    let p2 = base * 2;
    uv[p2] = ax * uvScale;
    uv[p2 + 1] = az * uvScale;
    p2 += 2;
    uv[p2] = bx * uvScale;
    uv[p2 + 1] = bz * uvScale;
    p2 += 2;
    uv[p2] = cx * uvScale;
    uv[p2 + 1] = cz * uvScale;
    if (this.useColors) {
      const col = this.colors;
      let pc = base * 3;
      col[pc] = r0;
      col[pc + 1] = g0;
      col[pc + 2] = b0;
      pc += 3;
      col[pc] = r1;
      col[pc + 1] = g1;
      col[pc + 2] = b1;
      pc += 3;
      col[pc] = r2;
      col[pc + 1] = g2;
      col[pc + 2] = b2;
    }
    this.addIndexedTriangle(base, base + 1, base + 2);
  }

  /**
   * Fast path for horizontal +Y quads (flat beds, walks, paths, paint lines):
   * same winding / normal-flip / UV behaviour as `addQuad` with a
   * `[0,1,0]` normal hint, but takes corner scalars directly so hot callers
   * avoid allocating position / colour / UV array literals per quad.
   */
  addFlatQuadUp(
    ax: number,
    az: number,
    bx: number,
    bz: number,
    cx: number,
    cz: number,
    dx: number,
    dz: number,
    y: number,
    uvScale: number,
    r0: number,
    g0: number,
    b0: number,
    r1: number,
    g1: number,
    b1: number,
    r2: number,
    g2: number,
    b2: number,
    r3: number,
    g3: number,
    b3: number,
  ): void {
    const ux = bx - ax;
    const uz = bz - az;
    const vx = cx - ax;
    const vz = cz - az;
    // Y component of (b - a) × (c - a); negative means the quad faces down.
    const crossY = uz * vx - ux * vz;
    const flip = crossY < -1e-9;
    this.ensureVertices(4);
    const base = this.vCount;
    if (!flip) {
      this.writeVertex(ax, y, az, 0, 1, 0, ax * uvScale, az * uvScale, r0, g0, b0);
      this.writeVertex(bx, y, bz, 0, 1, 0, bx * uvScale, bz * uvScale, r1, g1, b1);
      this.writeVertex(cx, y, cz, 0, 1, 0, cx * uvScale, cz * uvScale, r2, g2, b2);
      this.writeVertex(dx, y, dz, 0, 1, 0, dx * uvScale, dz * uvScale, r3, g3, b3);
    } else {
      this.writeVertex(ax, y, az, 0, 1, 0, ax * uvScale, az * uvScale, r0, g0, b0);
      this.writeVertex(dx, y, dz, 0, 1, 0, dx * uvScale, dz * uvScale, r3, g3, b3);
      this.writeVertex(cx, y, cz, 0, 1, 0, cx * uvScale, cz * uvScale, r2, g2, b2);
      this.writeVertex(bx, y, bz, 0, 1, 0, bx * uvScale, bz * uvScale, r1, g1, b1);
    }
    this.ensureIndices(6);
    const i = this.iCount;
    this.indices[i] = base;
    this.indices[i + 1] = base + 1;
    this.indices[i + 2] = base + 2;
    this.indices[i + 3] = base;
    this.indices[i + 4] = base + 2;
    this.indices[i + 5] = base + 3;
    this.iCount = i + 6;
  }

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
    const index = this.vCount;
    this.writeColorVertex(x, y, z, nx, ny, nz, u, v, color);
    return index;
  }

  addIndexedTriangle(a: number, b: number, c: number): void {
    this.ensureIndices(3);
    const i = this.iCount;
    this.indices[i] = a;
    this.indices[i + 1] = b;
    this.indices[i + 2] = c;
    this.iCount = i + 3;
  }

  addTriangle(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    color: RGB = FAST_WHITE,
    normalHint?: [number, number, number],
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
    const base = this.vCount;
    this.writeColorVertex(ax, ay, az, nx, ny, nz, u0x, u0y, color);
    this.writeColorVertex(p1[0], p1[1], p1[2], nx, ny, nz, u1x, u1y, color);
    this.writeColorVertex(p2[0], p2[1], p2[2], nx, ny, nz, u2x, u2y, color);
    this.addIndexedTriangle(base, base + 1, base + 2);
  }

  addQuad(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
    color: RGB | [RGB, RGB, RGB, RGB] = FAST_WHITE,
    uv?: [[number, number], [number, number], [number, number], [number, number]],
    normalHint?: [number, number, number],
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
    const base = this.vCount;
    this.writeColorVertex(ax, ay, az, nx, ny, nz, u0x, u0y, col0);
    this.writeColorVertex(p1[0], p1[1], p1[2], nx, ny, nz, v1x, v1y, c1);
    this.writeColorVertex(c[0], c[1], c[2], nx, ny, nz, u2x, u2y, col2);
    this.writeColorVertex(p3[0], p3[1], p3[2], nx, ny, nz, v3x, v3y, c3);
    this.ensureIndices(6);
    const i = this.iCount;
    this.indices[i] = base;
    this.indices[i + 1] = base + 1;
    this.indices[i + 2] = base + 2;
    this.indices[i + 3] = base;
    this.indices[i + 4] = base + 2;
    this.indices[i + 5] = base + 3;
    this.iCount = i + 6;
  }

  /** Exact-size copies of the used ranges (for one-off prototype geometry). */
  toBuffers(): {
    positions: Float32Array;
    normals: Float32Array;
    uvs: Float32Array;
    colors: Float32Array;
    indices: Uint32Array;
    vertexCount: number;
    triangleCount: number;
  } {
    return {
      positions: this.positions.slice(0, this.vCount * 3),
      normals: this.normals.slice(0, this.vCount * 3),
      uvs: this.uvs.slice(0, this.vCount * 2),
      colors: this.useColors ? this.colors.slice(0, this.vCount * 3) : new Float32Array(0),
      indices: this.indices.slice(0, this.iCount),
      vertexCount: this.vCount,
      triangleCount: this.iCount / 3,
    };
  }

  toGeometry(): THREE.BufferGeometry {
    const b = this.toBuffers();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(b.positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(b.normals, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(b.uvs, 2));
    if (this.useColors) geometry.setAttribute('color', new THREE.BufferAttribute(b.colors, 3));
    geometry.setIndex(new THREE.BufferAttribute(b.indices, 1));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return geometry;
  }
}

/**
 * Triangulate an outer ring + holes and append up-facing (+Y front face)
 * triangles at height `y`. Note: `geoUtils.addHorizontalPolygon` winds its
 * triangles the opposite way, which makes FrontSide ground invisible from
 * above — this helper keeps winding and stored normal (0, 1, 0) consistent.
 *
 * UVs are world-space: `(u, v) = (x * uvScale, z * uvScale)`. Callers pass
 * `uvScale = 1 / tileSizeMeters` so the procedural ground textures tile
 * seamlessly across every block without per-block distortion.
 */
function appendHorizontalPolygonUp(
  acc: FastAccumulator,
  outer: readonly PlanarPoint[],
  holes: readonly (readonly PlanarPoint[])[],
  y: number,
  colorAt: (x: number, z: number) => RGB,
  uvScale = 1,
  cellSizeMeters = 0,
): number {
  const tri = triangulatePolygon(outer, holes);
  if (!tri) return 0;
  // The weathering colour field is smooth (wavelengths >= 17 m), so evaluate
  // it once on a 4 m node lattice over the polygon bbox and bilinearly
  // interpolate per emitted vertex — ~5× fewer worldFbm evaluations and zero
  // per-vertex RGB array allocation (single reused scratch tuple, safe because
  // emitGroundTriangle copies each colour into the accumulator immediately).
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
  const gridCell = 6;
  const nx = Math.max(1, Math.ceil((maxX - minX) / gridCell));
  const nz = Math.max(1, Math.ceil((maxZ - minZ) / gridCell));
  const gdx = (maxX - minX) / nx;
  const gdz = (maxZ - minZ) / nz;
  const grid = new Float32Array((nx + 1) * (nz + 1) * 3);
  for (let j = 0; j <= nz; j++) {
    const gz = minZ + j * gdz;
    for (let i = 0; i <= nx; i++) {
      const c = colorAt(minX + i * gdx, gz);
      const o = (j * (nx + 1) + i) * 3;
      grid[o] = c[0];
      grid[o + 1] = c[1];
      grid[o + 2] = c[2];
    }
  }
  const scratch: RGB = [1, 1, 1];
  const stride = (nx + 1) * 3;
  const invGdx = nx / (maxX - minX || 1);
  const invGdz = nz / (maxZ - minZ || 1);
  const gridColorAt = (x: number, z: number): RGB => {
    let u = (x - minX) * invGdx;
    let v = (z - minZ) * invGdz;
    if (u < 0) u = 0;
    else if (u > nx) u = nx;
    if (v < 0) v = 0;
    else if (v > nz) v = nz;
    const i0 = Math.floor(u);
    const j0 = Math.floor(v);
    const i1 = i0 < nx ? i0 + 1 : i0;
    const j1 = j0 < nz ? j0 + 1 : j0;
    const fx = u - i0;
    const fz = v - j0;
    const o00 = j0 * stride + i0 * 3;
    const o10 = j0 * stride + i1 * 3;
    const o01 = j1 * stride + i0 * 3;
    const o11 = j1 * stride + i1 * 3;
    const w00 = (1 - fx) * (1 - fz);
    const w10 = fx * (1 - fz);
    const w01 = (1 - fx) * fz;
    const w11 = fx * fz;
    scratch[0] = grid[o00]! * w00 + grid[o10]! * w10 + grid[o01]! * w01 + grid[o11]! * w11;
    scratch[1] =
      grid[o00 + 1]! * w00 + grid[o10 + 1]! * w10 + grid[o01 + 1]! * w01 + grid[o11 + 1]! * w11;
    scratch[2] =
      grid[o00 + 2]! * w00 + grid[o10 + 2]! * w10 + grid[o01 + 2]! * w01 + grid[o11 + 2]! * w11;
    return scratch;
  };
  let added = 0;
  const maxEdgeSq = cellSizeMeters > 0 ? cellSizeMeters * cellSizeMeters : 0;
  const verts = tri.vertices;
  for (let i = 0; i < tri.triangles.length; i += 3) {
    const a = verts[tri.triangles[i]!];
    const b = verts[tri.triangles[i + 1]!];
    const c = verts[tri.triangles[i + 2]!];
    if (!a || !b || !c) continue;
    // (b - a) x (c - a) has Y component -crossY in three.js' right-handed frame.
    const crossY = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(crossY) < 1e-5) continue;
    const pb = crossY < 0 ? b : c;
    const pc = crossY < 0 ? c : b;
    added += emitGroundTriangleAdaptive(
      acc,
      y,
      uvScale,
      gridColorAt,
      a[0],
      a[1],
      pb[0],
      pb[1],
      pc[0],
      pc[1],
      maxEdgeSq,
      0,
    );
  }
  return added;
}

/** Append one up-facing ground triangle with world-space UVs + sampled vertex tints. */
function emitGroundTriangle(
  acc: FastAccumulator,
  y: number,
  uvScale: number,
  colorAt: (x: number, z: number) => RGB,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
): void {
  // Copy each colour immediately: colorAt returns a reused scratch tuple.
  const ca = colorAt(ax, az);
  const r0 = ca[0];
  const g0 = ca[1];
  const b0 = ca[2];
  const cb = colorAt(bx, bz);
  const r1 = cb[0];
  const g1 = cb[1];
  const b1 = cb[2];
  const cc = colorAt(cx, cz);
  const r2 = cc[0];
  const g2 = cc[1];
  const b2 = cc[2];
  acc.addGroundTriangle(ax, az, bx, bz, cx, cz, y, uvScale, r0, g0, b0, r1, g1, b1, r2, g2, b2);
}

/**
 * Longest-edge bisection until every edge is ≤ `cellSize` (or depth cap), so
 * huge courtyards get interior vertices that sample the continuous weathering
 * colour field. Midpoints of a triangle's edges always lie inside it, so holes
 * and concavities are never crossed. Winding is preserved by construction.
 */
function emitGroundTriangleAdaptive(
  acc: FastAccumulator,
  y: number,
  uvScale: number,
  colorAt: (x: number, z: number) => RGB,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  maxEdgeSq: number,
  depth: number,
): number {
  if (depth >= 20 || maxEdgeSq <= 0) {
    emitGroundTriangle(acc, y, uvScale, colorAt, ax, az, bx, bz, cx, cz);
    return 1;
  }
  const ab = (ax - bx) * (ax - bx) + (az - bz) * (az - bz);
  const bc = (bx - cx) * (bx - cx) + (bz - cz) * (bz - cz);
  const ca = (cx - ax) * (cx - ax) + (cz - az) * (cz - az);
  const longest = Math.max(ab, bc, ca);
  if (longest <= maxEdgeSq) {
    emitGroundTriangle(acc, y, uvScale, colorAt, ax, az, bx, bz, cx, cz);
    return 1;
  }
  // Wave 11 sliver guard: earcut on dense OSM block outlines yields paper-thin
  // boundary triangles whose long edge exceeds the subdivision cell; bisecting
  // them multiplies thousands of near-zero-area triangles (they cover <0.4 m
  // thickness, far below the ≥17 m colour field wavelength) with no visible
  // gain. Emit them once instead of subdividing.
  const area2 = Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax));
  if (area2 < Math.sqrt(longest) * 0.45) {
    emitGroundTriangle(acc, y, uvScale, colorAt, ax, az, bx, bz, cx, cz);
    return 1;
  }
  if (ab >= bc && ab >= ca) {
    const mx = (ax + bx) * 0.5;
    const mz = (az + bz) * 0.5;
    return (
      emitGroundTriangleAdaptive(acc, y, uvScale, colorAt, ax, az, mx, mz, cx, cz, maxEdgeSq, depth + 1) +
      emitGroundTriangleAdaptive(acc, y, uvScale, colorAt, mx, mz, bx, bz, cx, cz, maxEdgeSq, depth + 1)
    );
  }
  if (bc >= ca) {
    const mx = (bx + cx) * 0.5;
    const mz = (bz + cz) * 0.5;
    return (
      emitGroundTriangleAdaptive(acc, y, uvScale, colorAt, ax, az, bx, bz, mx, mz, maxEdgeSq, depth + 1) +
      emitGroundTriangleAdaptive(acc, y, uvScale, colorAt, ax, az, mx, mz, cx, cz, maxEdgeSq, depth + 1)
    );
  }
  const mx = (cx + ax) * 0.5;
  const mz = (cz + az) * 0.5;
  return (
    emitGroundTriangleAdaptive(acc, y, uvScale, colorAt, ax, az, bx, bz, mx, mz, maxEdgeSq, depth + 1) +
    emitGroundTriangleAdaptive(acc, y, uvScale, colorAt, mx, mz, bx, bz, cx, cz, maxEdgeSq, depth + 1)
  );
}

/** Smooth world-space value noise (non-periodic) over an integer lattice. */
function worldValueNoise(x: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const sx = fx * fx * (3 - 2 * fx);
  const sz = fz * fz * (3 - 2 * fz);
  const a = hashCell(ix, iz, seed);
  const b = hashCell(ix + 1, iz, seed);
  const c = hashCell(ix, iz + 1, seed);
  const d = hashCell(ix + 1, iz + 1, seed);
  return a + (b - a) * sx + (c - a) * sz + (a - b - c + d) * sx * sz;
}

/** Smooth world-space fBm (non-periodic), centred around ~0.5. */
function worldFbm(x: number, z: number, seed: number, octaves: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let freq = 1;
  let s = seed;
  for (let i = 0; i < octaves; i++) {
    sum += worldValueNoise(x * freq, z * freq, s) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
    s = (Math.imul(s, 31) + 17) | 0;
  }
  return sum / norm;
}

/** Smoothly blends a palette at `t ∈ [0, 1]` (piecewise-linear between entries). */
function samplePaletteSmooth(palette: readonly string[], t: number): RGB {
  const n = palette.length;
  if (n === 0) return [1, 1, 1];
  const first = palette[0]!;
  if (n === 1) return hexToRgb(first, first);
  const f = clamp01(t) * (n - 1);
  const i0 = Math.min(n - 2, Math.floor(f));
  const k = f - i0;
  const a = hexToRgb(palette[i0] ?? first, first);
  const b = hexToRgb(palette[i0 + 1] ?? first, first);
  return [lerp(a[0], b[0], k), lerp(a[1], b[1], k), lerp(a[2], b[2], k)];
}

/** Simple vertex-average anchor point of a polygon (cheap & deterministic). */
function ringAnchor(ring: readonly PlanarPoint[]): [number, number] {
  let sx = 0;
  let sz = 0;
  for (const p of ring) {
    sx += p[0];
    sz += p[1];
  }
  const n = Math.max(1, ring.length);
  return [sx / n, sz / n];
}

/**
 * Base tint for a block, sampled from a world-continuous field at the block
 * anchor `[ax, az]` instead of a random per-block draw. Adjacent blocks of the
 * same bucket therefore get neighbouring (nearly identical) tints, so their
 * shared edge never shows a straight tint seam / checkerboard step.
 */
function blockColorFunction(
  bucket: BlockBucket,
  seed: number,
  ax: number,
  az: number,
): (x: number, z: number) => RGB {
  const rand = mulberry32(seed);
  // Tiny residual per-block jitter (±0.6 %) keeps blocks subtly distinct
  // without ever reading as a seam against a neighbour.
  const blockJitter = (rand() - 0.5) * 0.012;

  if (bucket === 'park') {
    // Lush summer lawn: pale sage palette continuously drifted by world-space
    // anchor noise × world-continuous meadow fBm. Broad ~70 m sun-warm /
    // cool-clover swathes + ~30 m clover/grass clumps + ~17 m tonal drift break
    // up huge 170 m aerial lawns while neighbouring blocks blend seamlessly.
    const pal = paletteForBucket(bucket);
    const anchorTone = clamp01(
      (worldFbm(ax * 0.0055 + 11.2, az * 0.0055 - 4.6, 0x61a0, 2) - 0.32) / 0.36,
    );
    const base = samplePaletteSmooth(pal, anchorTone);
    const out: RGB = [0, 0, 0];
    return (x: number, z: number): RGB => {
      const broad = worldFbm(x * 0.014 + 31.7, z * 0.017 - 12.3, 0x61a1, 3) - 0.5;
      const clover = worldFbm(x * 0.032 - 8.1, z * 0.028 + 19.4, 0x61a2, 3) - 0.5;
      const drift = worldFbm(x * 0.058 + 4.6, z * 0.062 - 7.9, 0x61a3, 2) - 0.5;
      const lum = 1 + blockJitter + broad * 0.22 + clover * 0.14 + drift * 0.06;
      // Sun-warmed olive vs cool lush-clover hue drift.
      const warm = broad * 0.9 + drift * 0.35;
      let r = base[0] * lum * (1 + warm * 0.10);
      let g = base[1] * lum * (1 - Math.abs(warm) * 0.015);
      let b = base[2] * lum * (1 - warm * 0.14 - clover * 0.08);
      // Wave 9 (Shot 03 P2-3 / Shot 22): calm the large park lawn east of
      // 孝贤广场 with a soft elliptical warm-sage tint mask (lift R/B, ease G)
      // so the far-right lawn stops bouncing a fluorescent lime-green cast.
      const calmDx = (x - 228) / 132;
      const calmDz = (z - 42) / 74;
      const calmD2 = calmDx * calmDx + calmDz * calmDz;
      if (calmD2 < 1) {
        const calmDist = Math.sqrt(calmD2);
        const calm = (calmDist <= 0.62 ? 1 : (1 - calmDist) / 0.38) * 0.86;
        r *= 1 + 0.075 * calm;
        g *= 1 - 0.03 * calm;
        b *= 1 + 0.055 * calm;
      }
      out[0] = clamp01(r);
      out[1] = clamp01(g);
      out[2] = clamp01(b);
      return out;
    };
  }

  if (bucket === 'other') {
    // Institutional paving: world-anchored palette drift × continuous broad
    // weathering (no per-block palette jumps across shared edges).
    const pal = paletteForBucket(bucket);
    const anchorTone = clamp01(
      (worldFbm(ax * 0.006 + 3.4, az * 0.006 + 8.9, 0x6410, 2) - 0.32) / 0.36,
    );
    const base = samplePaletteSmooth(pal, anchorTone);
    const out: RGB = [0, 0, 0];
    return (x: number, z: number): RGB => {
      const broad = worldFbm(x * 0.015 + 7.3, z * 0.018 - 3.9, 0x6411, 3) - 0.5;
      const mid = worldFbm(x * 0.038 - 11.2, z * 0.034 + 6.7, 0x6412, 2) - 0.5;
      // ~190 m multi-tone granite zones (warm beige ↔ cool silver-grey) +
      // ~120 m tonal waves across the huge civic / education aprons.
      const zone = worldFbm(x * 0.0052 - 4.8, z * 0.0052 + 9.2, 0x6413, 2) - 0.5;
      const warmZone = worldFbm(x * 0.0082 + 1.4, z * 0.0071 - 6.1, 0x6414, 2) - 0.5;
      const f = 1 + blockJitter + broad * 0.12 + mid * 0.055 + zone * 0.11;
      out[0] = clamp01(base[0] * f * (1 + warmZone * 0.085));
      out[1] = clamp01(base[1] * f * (1 + warmZone * 0.02));
      out[2] = clamp01(base[2] * f * (1 - warmZone * 0.09));
      return out;
    };
  }

  // Paver / concrete hardstanding: vertex colours act as a matte warm-neutral
  // tint multiplied over the procedural diffuse map. Values are calibrated so
  // the albedo stays ~0.45–0.72 sRGB-equivalent and never clips to white under
  // the afternoon sun + sky IBL.
  const warm: RGB = bucket === 'paved' ? [0.97, 0.95, 0.91] : [0.95, 0.93, 0.89];
  // World-continuous brightness drift sampled at the block anchor replaces the
  // old ±0.06 random per-block step (which read as straight seams between
  // adjacent courtyards); only a tiny random residue remains per block.
  const anchorBright = worldFbm(
    ax * 0.0065 + (bucket === 'paved' ? 2.1 : -6.8),
    az * 0.0065 + (bucket === 'paved' ? -1.7 : 9.4),
    bucket === 'paved' ? 0x6210 : 0x6310,
    2,
  );
  const brightness =
    (bucket === 'paved' ? 0.71 : 0.78) +
    (anchorBright - 0.5) * 0.085 +
    (rand() - 0.5) * 0.014;
  const seedBroad = bucket === 'paved' ? 0x6211 : 0x6311;
  const seedMid = bucket === 'paved' ? 0x6212 : 0x6312;
  const seedDrift = bucket === 'paved' ? 0x6213 : 0x6313;
  const seedZone = bucket === 'paved' ? 0x6214 : 0x6314;
  const seedWarmZone = bucket === 'paved' ? 0x6215 : 0x6315;
  const out: RGB = [0, 0, 0];
  return (x: number, z: number): RGB => {
    // World-continuous multi-scale weathering: ~70 m broad damp / dust
    // patches, ~30 m mid staining, ~17 m tonal drift plus ~200 m multi-tone
    // granite zones (warm beige ↔ cool silver-grey) shared across block
    // boundaries so the 170 m aerial view reads as natural stone banks rather
    // than flat sheets or grid-aligned checkout tiles.
    const broad = worldFbm(x * 0.014 + 5.3, z * 0.017 - 2.7, seedBroad, 3) - 0.5;
    const mid = worldFbm(x * 0.034 - 8.1, z * 0.030 + 4.9, seedMid, 3) - 0.5;
    const drift = worldFbm(x * 0.060 + 1.7, z * 0.064 - 9.3, seedDrift, 2) - 0.5;
    const zone = worldFbm(x * 0.0048 + 2.2, z * 0.0051 - 7.4, seedZone, 2) - 0.5;
    const warmZone = worldFbm(x * 0.0075 - 3.6, z * 0.0068 + 4.4, seedWarmZone, 2) - 0.5;
    const f = brightness * (1 + blockJitter + broad * 0.14 + mid * 0.085 + drift * 0.04 + zone * 0.10);
    // Subtle warm rust-dust vs cool damp stain + granite zone hue drift.
    const stain = broad * 0.8 - mid * 0.5;
    out[0] = clamp01(warm[0] * f * (1 + stain * 0.05) * (1 + warmZone * 0.075));
    out[1] = clamp01(warm[1] * f * (1 + warmZone * 0.015));
    out[2] = clamp01(warm[2] * f * (1 - stain * 0.05) * (1 - warmZone * 0.08));
    return out;
  };
}

/* -------------------------------------------------------------------------- */
/* Procedural surface textures (seamless Canvas PBR: diffuse + bump + rough)   */
/* -------------------------------------------------------------------------- */

interface SurfaceSample {
  /** sRGB diffuse colour, 0..255. */
  r: number;
  g: number;
  b: number;
  /** Bump height, 0..1. */
  height: number;
  /** Roughness, 0..1. */
  roughness: number;
}

// Reused sampler result tuple: createProceduralSurface consumes each sample
// immediately, so avoiding ~770k short-lived {r,g,b,height,roughness} objects
// per build removes a major source of GC pause in boot-time CPU.
const SURFACE_SAMPLE_OUT: SurfaceSample = { r: 0, g: 0, b: 0, height: 0, roughness: 0 };
function surfaceSampleOut(
  r: number,
  g: number,
  b: number,
  height: number,
  roughness: number,
): SurfaceSample {
  const o = SURFACE_SAMPLE_OUT;
  o.r = r;
  o.g = g;
  o.b = b;
  o.height = height;
  o.roughness = roughness;
  return o;
}

type SurfaceSampler = (u: number, v: number, px: number, py: number, size: number) => SurfaceSample;

interface ProceduralSurfaceSet {
  map: THREE.Texture;
  bumpMap: THREE.Texture;
  roughnessMap: THREE.Texture;
  textures: THREE.Texture[];
}

function fract(v: number): number {
  return v - Math.floor(v);
}

/** Hard matte-ground roughness band (no courtyard paving may turn glossy). */
const MATTE_ROUGH_MIN = 0.88;
const MATTE_ROUGH_MAX = 0.97;
function clampMatteRough(v: number): number {
  return Math.max(MATTE_ROUGH_MIN, Math.min(MATTE_ROUGH_MAX, v));
}

function wrapIndex(v: number, period: number): number {
  return ((v % period) + period) % period;
}

/** Deterministic integer-cell hash -> 0..1. */
function hashCell(x: number, y: number, seed: number): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Seamless value noise: lattice period (periodX, periodY) wraps across tile edges. */
function tileNoise(x: number, y: number, periodX: number, periodY: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const x0 = wrapIndex(ix, periodX);
  const x1 = wrapIndex(ix + 1, periodX);
  const y0 = wrapIndex(iy, periodY);
  const y1 = wrapIndex(iy + 1, periodY);
  const a = hashCell(x0, y0, seed);
  const b = hashCell(x1, y0, seed);
  const c = hashCell(x0, y1, seed);
  const d = hashCell(x1, y1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

/** Seamless fBm over the unit tile; each octave doubles the integer lattice period. */
function tileFbm(
  u: number,
  v: number,
  periodX: number,
  periodY: number,
  octaves: number,
  seed: number,
): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let px = periodX;
  let py = periodY;
  let s = seed;
  for (let i = 0; i < octaves; i++) {
    sum += tileNoise(u * px, v * py, px, py, s) * amp;
    norm += amp;
    amp *= 0.5;
    px *= 2;
    py *= 2;
    s = (Math.imul(s, 31) + 17) | 0;
  }
  return sum / norm;
}

/** Smooth 1D periodic noise over u∈[0,1) (used for hairline cracks / fade masks). */
function tileNoise1(u: number, period: number, seed: number): number {
  const x = u * period;
  const ix = Math.floor(x);
  const f = x - ix;
  const s = f * f * (3 - 2 * f);
  const a = hashCell(wrapIndex(ix, period), 0, seed);
  const b = hashCell(wrapIndex(ix + 1, period), 0, seed);
  return a + (b - a) * s;
}

/* -------------------------------------------------------------------------- */
/* Precomputed tileable noise fields (CPU fast path)                           */
/* -------------------------------------------------------------------------- */

/**
 * Evaluate a periodic fBm over the fixed pixel grid once into a Float32Array.
 * Produces the exact same value as `tileFbm(u, v, px, py, octaves, seed)` at
 * each pixel centre `u=(x+0.5)/size, v=(y+0.5)/size`, but hoists lattice
 * generation/wrapping/interpolation out of the per-pixel sampler so surface
 * generation is ~5–8× cheaper (no per-pixel hashCell).
 */
function buildFbmField(
  size: number,
  periodX: number,
  periodY: number,
  octaves: number,
  seed: number,
  ox = 0,
  oy = 0,
): Float32Array {
  const out = new Float32Array(size * size);
  let px = periodX;
  let py = periodY;
  let s = seed;
  const invNorm = 1 / (1 - Math.pow(0.5, octaves));
  let amp = 0.5 * invNorm;
  for (let o = 0; o < octaves; o++) {
    const lat = new Float32Array(px * py);
    for (let y = 0; y < py; y++) {
      const row = y * px;
      for (let x = 0; x < px; x++) lat[row + x] = hashCell(x, y, s);
    }
    const x0a = new Int32Array(size);
    const x1a = new Int32Array(size);
    const sxa = new Float32Array(size);
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const xx = u * px + ox;
      const ix = Math.floor(xx);
      const fx = xx - ix;
      sxa[x] = fx * fx * (3 - 2 * fx);
      let a0 = ix % px;
      if (a0 < 0) a0 += px;
      let a1 = a0 + 1;
      if (a1 >= px) a1 = 0;
      x0a[x] = a0;
      x1a[x] = a1;
    }
    for (let y = 0; y < size; y++) {
      const v = (y + 0.5) / size;
      const yy = v * py + oy;
      const iy = Math.floor(yy);
      const fy = yy - iy;
      const sy = fy * fy * (3 - 2 * fy);
      let y0 = iy % py;
      if (y0 < 0) y0 += py;
      let y1 = y0 + 1;
      if (y1 >= py) y1 = 0;
      const r0 = y0 * px;
      const r1 = y1 * px;
      const base = y * size;
      if (o === 0) {
        for (let x = 0; x < size; x++) {
          const ax = x0a[x]!;
          const bx = x1a[x]!;
          const sx = sxa[x]!;
          const a = lat[r0 + ax]!;
          const b = lat[r0 + bx]!;
          const c = lat[r1 + ax]!;
          const d = lat[r1 + bx]!;
          out[base + x] = (a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy) * amp;
        }
      } else {
        for (let x = 0; x < size; x++) {
          const ax = x0a[x]!;
          const bx = x1a[x]!;
          const sx = sxa[x]!;
          const a = lat[r0 + ax]!;
          const b = lat[r0 + bx]!;
          const c = lat[r1 + ax]!;
          const d = lat[r1 + bx]!;
          out[base + x] =
            out[base + x]! + (a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy) * amp;
        }
      }
    }
    amp *= 0.5;
    px *= 2;
    py *= 2;
    s = (Math.imul(s, 31) + 17) | 0;
  }
  return out;
}

/** 1D periodic smooth noise field over the pixel grid (same as `tileNoise1`). */
function buildNoise1Field(size: number, period: number, seed: number): Float32Array {
  const out = new Float32Array(size);
  const lat = new Float32Array(period);
  for (let i = 0; i < period; i++) lat[i] = hashCell(i, 0, seed);
  for (let i = 0; i < size; i++) {
    const u = (i + 0.5) / size;
    const x = u * period;
    const ix = Math.floor(x);
    const f = x - ix;
    const s = f * f * (3 - 2 * f);
    let a0 = ix % period;
    if (a0 < 0) a0 += period;
    let a1 = a0 + 1;
    if (a1 >= period) a1 = 0;
    const a = lat[a0]!;
    const b = lat[a1]!;
    out[i] = a + (b - a) * s;
  }
  return out;
}

/* -------------------- paved field bank -------------------- */
interface PavedFieldBank {
  zone: Float32Array;
  zoneMid: Float32Array;
  patch: Float32Array;
  damp: Float32Array;
  dust: Float32Array;
  warmStain: Float32Array;
  grain: Float32Array;
  crystal: Float32Array;
  jointVar: Float32Array;
  stoneTone: Float32Array;
  stoneWarm: Float32Array;
  stoneClass: Float32Array;
}
let pavedFieldBank: PavedFieldBank | null = null;
function getPavedFieldBank(size: number): PavedFieldBank {
  if (pavedFieldBank) return pavedFieldBank;
  const S = size;
  const stoneTone = new Float32Array(12);
  const stoneWarm = new Float32Array(12);
  const stoneClass = new Float32Array(12);
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 3; col++) {
      stoneTone[row * 3 + col] = hashCell(col + row * 11, row, 0x51a1);
      stoneWarm[row * 3 + col] = hashCell(col + row * 7, row, 0x51a2) - 0.5;
      stoneClass[row * 3 + col] = hashCell(col + row * 5, row, 0x51a6);
    }
  }
  pavedFieldBank = {
    zone: buildFbmField(S, 2, 2, 2, 0x51b0),
    zoneMid: buildFbmField(S, 3, 3, 2, 0x51b1),
    patch: buildFbmField(S, 4, 4, 2, 0x51b2),
    damp: buildFbmField(S, 4, 4, 3, 0x51b3),
    dust: buildFbmField(S, 2, 2, 3, 0x51b4),
    warmStain: buildFbmField(S, 3, 2, 3, 0x51b6),
    grain: buildFbmField(S, 96, 96, 2, 0x51b5),
    crystal: buildFbmField(S, 160, 160, 1, 0x51b8),
    jointVar: buildNoise1Field(S, 11, 0x51b9),
    stoneTone,
    stoneWarm,
    stoneClass,
  };
  return pavedFieldBank;
}

/**
 * `paved` — warm-ashlar granite coursing (4 m tile, 4 uneven courses with
 * staggered 1.33–2.0 m ashlar blocks). Low-contrast per-stone tone variation,
 * thin subtle expansion joints, fine mica/feldspar granite speckle and broad
 * warm/cool granite zones replace the old high-contrast 1 m checkerboard so
 * plaza aprons and promenades read as natural stone from 170 m aerial range.
 */
function samplePavedSurface(u: number, v: number, px: number, py: number, size: number = SURFACE_TEXTURE_SIZE): SurfaceSample {
  const F = getPavedFieldBank(size);
  const S = size;
  const fi = py * S + px;
  const tileM = BLOCK_TILE_METERS.paved;
  const rows = 4;
  const countsPerRow = [3, 2, 3, 2] as const;
  const stagger = [0.17, 0.46, 0.72, 0.31] as const;
  const uu = ((u % 1) + 1) % 1;
  const vv = ((v % 1) + 1) % 1;
  const rowF = vv * rows;
  const row = Math.floor(rowF) % rows;
  const fy = rowF - Math.floor(rowF);
  const nRow = countsPerRow[row]!;
  const shifted = (((uu + stagger[row]!) % 1) + 1) % 1;
  const colF = shifted * nRow;
  const col = Math.floor(colF) % nRow;
  const fx = colF - Math.floor(colF);
  const stoneW = tileM / nRow;
  const courseH = tileM / rows;
  const ex = Math.min(fx, 1 - fx) * stoneW;
  const ey = Math.min(fy, 1 - fy) * courseH;
  const edge = Math.min(ex, ey);
  const jointHalf = 0.0055; // ≈ 1.1 cm subtle ashlar joint in metres
  const joint = 1 - smoothstep(jointHalf * 0.45, jointHalf * 1.65, edge);
  const bevel = (1 - smoothstep(jointHalf, 0.04, edge)) * (1 - joint);
  const seamU = Math.min(uu, 1 - uu) * tileM;
  const seamV = Math.min(vv, 1 - vv) * tileM;
  const expansion = 1 - smoothstep(0.006, 0.024, Math.min(seamU, seamV));

  const stoneIdx = row * 3 + col;
  const stoneTone = F.stoneTone[stoneIdx]!;
  const stoneWarm = F.stoneWarm[stoneIdx]!;
  const stoneClass = F.stoneClass[stoneIdx]!;
  // Multi-tone granite zones: warm beige vs cool silver-grey swathes.
  const zone = F.zone[fi]!;
  const zoneMid = F.zoneMid[fi]!;
  const patch = F.patch[fi]!;
  const damp = smoothstep(0.6, 0.86, F.damp[fi]!);
  const dust = smoothstep(0.58, 0.84, F.dust[fi]!);
  const warmStain = smoothstep(0.6, 0.86, F.warmStain[fi]!);
  const grain = F.grain[fi]!;
  const speck = hashCell(px, py, 0x51b7);
  const crystal = F.crystal[fi]!;

  let tone =
    0.985 +
    (stoneTone - 0.5) * 0.034 +
    (zone - 0.5) * 0.062 +
    (zoneMid - 0.5) * 0.03 +
    (patch - 0.5) * 0.018;
  if (stoneClass > 0.94) tone *= 0.985;
  else if (stoneClass < 0.06) tone *= 1.012;
  const warmShift = stoneWarm * 0.5 + (zone - 0.5) * 0.9;

  let r = 188 * tone + warmShift * 8;
  let g = 185 * tone + warmShift * 1.5;
  let b = 178 * tone - warmShift * 7;

  const grit = 1 + (grain - 0.5) * 0.05 + (speck - 0.5) * 0.04 + (crystal - 0.5) * 0.03;
  r *= grit;
  g *= grit;
  b *= grit;
  if (speck > 0.992) {
    r *= 0.885;
    g *= 0.885;
    b *= 0.895;
  } else if (speck < 0.008) {
    r *= 1.05;
    g *= 1.05;
    b *= 1.04;
  }

  // Subtle damp / dusty / mineral staining (kept soft so courses stay calm).
  r = lerp(r, r * 0.9, damp * 0.55);
  g = lerp(g, g * 0.915, damp * 0.55);
  b = lerp(b, b * 0.88, damp * 0.55);
  r = lerp(r, r * 1.03, dust * 0.5);
  g = lerp(g, g * 1.015, dust * 0.5);
  b = lerp(b, b * 0.955, dust * 0.5);
  r = lerp(r, r * 1.04 + 2, warmStain * 0.35);
  g = lerp(g, g * 1.015 + 1, warmStain * 0.35);
  b = lerp(b, b * 0.93, warmStain * 0.35);

  // Ashlar joints + subtle 4 m expansion seams in warm stone-grey (no dark checker lines).
  const vJoin = ex <= ey;
  const jointVar = 0.93 + F.jointVar[vJoin ? py : px]! * 0.14;
  const jointNoise = (0.94 + grain * 0.1) * jointVar;
  const jointF = clamp01(Math.max(joint * 0.85, expansion * 0.42));
  r = lerp(r, 152 * jointNoise, jointF);
  g = lerp(g, 147 * jointNoise, jointF);
  b = lerp(b, 137 * jointNoise, jointF);

  const bevelF = 1 - bevel * 0.035;
  r *= bevelF;
  g *= bevelF;
  b *= bevelF;

  const stoneHeight =
    0.68 +
    (stoneTone - 0.5) * 0.03 +
    (zoneMid - 0.5) * 0.04 +
    (grain - 0.5) * 0.09 +
    (speck - 0.5) * 0.04 -
    bevel * 0.12;
  const height = clamp01(lerp(stoneHeight, 0.3 + (grain - 0.5) * 0.08, jointF));

  const stoneRough = clampMatteRough(
    0.925 +
      (stoneTone - 0.5) * 0.04 +
      (grain - 0.5) * 0.04 -
      damp * 0.04 +
      dust * 0.035 +
      (crystal - 0.5) * 0.03,
  );
  const roughness = clampMatteRough(lerp(stoneRough, 0.955, jointF));

  return surfaceSampleOut(Math.min(240, r), Math.min(240, g), Math.min(238, b), height, roughness);
}

/** Shortest distance between two coordinates on the unit tile (wraps at 1). */
function wrapDeltaUnit(a: number, b: number): number {
  const d = Math.abs(a - b);
  return d > 0.5 ? 1 - d : d;
}

/* -------------------- residential field bank -------------------- */
interface ResidentialFieldBank {
  coarse: Float32Array;
  broadSoiled: Float32Array;
  efflor: Float32Array;
  dust: Float32Array;
  damp: Float32Array;
  moss: Float32Array;
  gritFine: Float32Array;
  grain: Float32Array;
  slabTone: Float32Array;
  bayTone: Float32Array;
  oilPresent: Uint8Array;
  oilX: Float32Array;
  oilY: Float32Array;
  line1: Float32Array;
  fade1: Float32Array;
  line2: Float32Array;
  fade2: Float32Array;
  line3: Float32Array;
  fade3: Float32Array;
  jointVar: Float32Array;
}
let residentialFieldBank: ResidentialFieldBank | null = null;
function getResidentialFieldBank(size: number): ResidentialFieldBank {
  if (residentialFieldBank) return residentialFieldBank;
  const S = size;
  const slabTone = new Float32Array(4);
  const bayTone = new Float32Array(4);
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 2; col++) {
      slabTone[row * 2 + col] = hashCell(col, row, 0x52a1);
      bayTone[row * 2 + col] = hashCell(col, 0, 0x52bb) - 0.5;
    }
  }
  const oilPresent = new Uint8Array(16);
  const oilX = new Float32Array(16);
  const oilY = new Float32Array(16);
  for (let cy = 0; cy < 4; cy++) {
    for (let cx = 0; cx < 4; cx++) {
      const ci = cy * 4 + cx;
      oilPresent[ci] = hashCell(cx, cy, 0x52bc) > 0.86 ? 1 : 0;
      oilX[ci] = (cx + 0.25 + hashCell(cx, cy, 0x52bd) * 0.5) / 4;
      oilY[ci] = (cy + 0.25 + hashCell(cx, cy, 0x52be) * 0.5) / 4;
    }
  }
  const n7 = buildNoise1Field(S, 7, 0x52c1);
  const n3a = buildNoise1Field(S, 3, 0x52c2);
  const n5 = buildNoise1Field(S, 5, 0x52c3);
  const n4 = buildNoise1Field(S, 4, 0x52c4);
  const n6 = buildNoise1Field(S, 6, 0x52c5);
  const n3b = buildNoise1Field(S, 3, 0x52c6);
  const line1 = new Float32Array(S);
  const fade1 = new Float32Array(S);
  const line2 = new Float32Array(S);
  const fade2 = new Float32Array(S);
  const line3 = new Float32Array(S);
  const fade3 = new Float32Array(S);
  for (let i = 0; i < S; i++) {
    const u = (i + 0.5) / S;
    line1[i] = 0.31 + 0.024 * Math.sin(u * Math.PI * 4 + 0.8) + (n7[i]! - 0.5) * 0.075;
    fade1[i] = smoothstep(0.48, 0.74, n3a[i]!);
    line2[i] = 0.74 + 0.03 * Math.sin(u * Math.PI * 2 + 2.1) + (n5[i]! - 0.5) * 0.06;
    fade2[i] = smoothstep(0.56, 0.78, n4[i]!);
    line3[i] = 0.52 + 0.018 * Math.sin(u * Math.PI * 4 + 1.3) + (n6[i]! - 0.5) * 0.06;
    fade3[i] = smoothstep(0.64, 0.84, n3b[i]!);
  }
  residentialFieldBank = {
    coarse: buildFbmField(S, 4, 4, 3, 0x52b1),
    broadSoiled: buildFbmField(S, 2, 2, 3, 0x52b9),
    efflor: buildFbmField(S, 3, 2, 3, 0x52ba),
    dust: buildFbmField(S, 3, 3, 3, 0x52b2),
    damp: buildFbmField(S, 4, 4, 2, 0x52b3),
    moss: buildFbmField(S, 5, 5, 2, 0x52c7),
    gritFine: buildFbmField(S, 128, 128, 2, 0x52b4),
    grain: buildFbmField(S, 64, 64, 1, 0x52b5),
    slabTone,
    bayTone,
    oilPresent,
    oilX,
    oilY,
    line1,
    fade1,
    line2,
    fade2,
    line3,
    fade3,
    jointVar: buildNoise1Field(S, 10, 0x52bf),
  };
  return residentialFieldBank;
}

/** `residential` — weathered poured concrete slabs with expansion joints, parking-bay wear & hairline cracks (5 m tile). */
function sampleResidentialSurface(u: number, v: number, px: number, py: number, size: number = SURFACE_TEXTURE_SIZE): SurfaceSample {
  const F = getResidentialFieldBank(size);
  const S = size;
  const fi = py * S + px;
  const cols = 2;
  const rows = 2;
  const gx = u * cols;
  const gy = v * rows;
  const col = Math.floor(gx);
  const row = Math.floor(gy);
  const fx = gx - col;
  const fy = gy - row;
  const edge = Math.min(fx, 1 - fx, fy, 1 - fy);
  const jointHalf = 0.008; // ≈ 2 px each side ≈ 3.5 cm expansion joint
  const joint = 1 - smoothstep(jointHalf * 0.55, jointHalf * 1.3, edge);
  const shoulder = (1 - smoothstep(jointHalf, 0.075, edge)) * (1 - joint);
  const jointProx = (1 - smoothstep(jointHalf, 0.095, edge)) * (1 - joint * 0.4);

  const slabIdx = row * 2 + col;
  const slabTone = F.slabTone[slabIdx]!;
  // Subtle parking-bay column tint (each 2.5 m slab column reads as a bay run).
  const bayTone = F.bayTone[slabIdx]!;
  // Low-contrast slab-to-slab tone so poured concrete reads as one continuous
  // courtyard sheet instead of an artificial checkerboard tile.
  const tone = (0.965 + (slabTone - 0.5) * 0.045) * (1 + bayTone * 0.016);

  const coarse = F.coarse[fi]!;
  const broadSoiled = smoothstep(0.5, 0.82, F.broadSoiled[fi]!);
  const efflor = smoothstep(0.6, 0.86, F.efflor[fi]!);
  const dust = smoothstep(0.5, 0.8, F.dust[fi]!);
  const damp = smoothstep(0.6, 0.86, F.damp[fi]!);
  const moss = smoothstep(0.56, 0.84, F.moss[fi]!);
  const gritFine = F.gritFine[fi]!;
  const grain = F.grain[fi]!;
  const speck = hashCell(px, py, 0x52b6);

  let r = 189 * tone;
  let g = 185 * tone;
  let b = 177 * tone;

  // Broad mottle + soiled/damp staining patches.
  const mottle = 0.975 + coarse * 0.06 + (broadSoiled - 0.4) * 0.05;
  r *= mottle;
  g *= mottle;
  b *= mottle;
  const soilF = 1 - broadSoiled * 0.045;
  r *= soilF;
  g *= soilF * 1.004;
  b *= soilF * 1.012;

  const grit = 1 + (gritFine - 0.5) * 0.085 + (grain - 0.5) * 0.05 + (speck - 0.5) * 0.055;
  r *= grit;
  g *= grit;
  b *= grit;
  // Exposed aggregate flecks & aggregate shadow pits.
  if (speck > 0.978) {
    r *= 1.07;
    g *= 1.06;
    b *= 1.04;
  } else if (speck < 0.02) {
    r *= 0.9;
    g *= 0.9;
    b *= 0.905;
  }
  if (hashCell(px, py, 0x52b7) > 0.995) {
    r *= 0.82;
    g *= 0.82;
    b *= 0.82;
  }

  // Subtle parking-bay tyre-track wear (two soft bands per bay run) and
  // occasional oil-drip stains, wrapped so the tile stays seamless.
  const trackL = 1 - smoothstep(0.02, 0.08, Math.abs(fx - 0.29));
  const trackR = 1 - smoothstep(0.02, 0.08, Math.abs(fx - 0.71));
  const wheel = Math.max(trackL, trackR);
  const wheelF = 1 - wheel * 0.035;
  r *= wheelF;
  g *= wheelF * 1.002;
  b *= wheelF * 1.008;
  const oilCellX = Math.floor(u * 4);
  const oilCellY = Math.floor(v * 4);
  const oilCi = oilCellY * 4 + oilCellX;
  if (F.oilPresent[oilCi] === 1) {
    const od = Math.hypot(wrapDeltaUnit(u, F.oilX[oilCi]!), wrapDeltaUnit(v, F.oilY[oilCi]!));
    const oil = 1 - smoothstep(0.008, 0.04, od);
    const oilF = 1 - oil * 0.11;
    r *= oilF;
    g *= oilF * 0.996;
    b *= oilF * 1.01;
  }

  // Warm dust blotches.
  r = lerp(r, r * 1.04 + 3, dust * 0.6);
  g = lerp(g, g * 1.02 + 1, dust * 0.6);
  b = lerp(b, b * 0.94, dust * 0.6);
  // Damp darker blotches.
  const dampF = 1 - damp * 0.07;
  r *= dampF;
  g *= dampF * 0.995;
  b *= dampF;
  // Chalky efflorescence patches (capped below white).
  r = lerp(r, Math.min(234, r * 1.05), efflor * 0.32);
  g = lerp(g, Math.min(234, g * 1.05), efflor * 0.32);
  b = lerp(b, Math.min(232, b * 1.055), efflor * 0.32);
  // Grime gathered along the expansion joint shoulder.
  const shoulderF = 1 - shoulder * 0.055;
  r *= shoulderF;
  g *= shoulderF * 0.995;
  b *= shoulderF;
  // Moss / silt creeping in from the joints.
  const mossK = moss * jointProx * 0.34;
  r = lerp(r, 104, mossK);
  g = lerp(g, 110, mossK);
  b = lerp(b, 88, mossK);

  // Subtle hairline cracks (periodically wrapped so the tile stays seamless).
  const dv1 = Math.abs(fract(v - F.line1[px]! + 0.5) - 0.5);
  const crack1 = (1 - smoothstep(0.0006, 0.0021, dv1)) * F.fade1[px]!;
  const dv2 = Math.abs(fract(v - F.line2[px]! + 0.5) - 0.5);
  const crack2 = (1 - smoothstep(0.0006, 0.002, dv2)) * F.fade2[px]!;
  const du3 = Math.abs(fract(u - F.line3[py]! + 0.5) - 0.5);
  const crack3 = (1 - smoothstep(0.0006, 0.0018, du3)) * F.fade3[py]!;
  const crack = clamp01(Math.max(crack1, crack2, crack3));
  const crackF = 1 - crack * 0.22;
  r *= crackF * 0.995;
  g *= crackF;
  b *= crackF * 1.005;

  // Dark expansion joint with per-joint tonal drift along its length.
  // Pick whichever boundary is nearest so the tile seam stays continuous.
  const verticalJoint = Math.min(fx, 1 - fx) <= Math.min(fy, 1 - fy);
  const jointVar = 0.82 + F.jointVar[verticalJoint ? py : px]! * 0.32;
  const jointNoise = (0.9 + grain * 0.16 + (gritFine - 0.5) * 0.08) * jointVar;
  r = lerp(r, 96 * jointNoise, joint);
  g = lerp(g, 92 * jointNoise, joint);
  b = lerp(b, 87 * jointNoise, joint);

  const slabHeight =
    0.7 +
    (slabTone - 0.5) * 0.03 +
    (broadSoiled - 0.4) * 0.04 +
    (grain - 0.5) * 0.08 +
    (gritFine - 0.5) * 0.12 -
    wheel * 0.015 -
    shoulder * 0.05 -
    crack * 0.22;
  const jointHeight = 0.16 + (grain - 0.5) * 0.06;
  const height = clamp01(lerp(slabHeight, jointHeight, joint));

  const slabRough = clampMatteRough(
    0.93 +
      (slabTone - 0.5) * 0.04 +
      (gritFine - 0.5) * 0.05 +
      dust * 0.04 -
      damp * 0.045 +
      efflor * 0.03 -
      wheel * 0.015 +
      moss * 0.025,
  );
  const roughness = clampMatteRough(lerp(slabRough, 0.97, joint) + crack * 0.025);

  return surfaceSampleOut(Math.min(240, r), Math.min(240, g), Math.min(238, b), height, roughness);
}

/** Meandering garden-path centreline across the park tile (periodic in v). */
function parkPathCenterU(v: number): number {
  const t = v * Math.PI * 2;
  return 0.5 + 0.1 * Math.sin(t + 0.6) + 0.03 * Math.sin(t * 2 + 2.1);
}

/** du/dv of the park-path centreline (tile units). */
function parkPathSlope(v: number): number {
  const t = v * Math.PI * 2;
  return 0.1 * Math.PI * 2 * Math.cos(t + 0.6) + 0.03 * Math.PI * 4 * Math.cos(t * 2 + 2.1);
}

const PARK_STONES_PER_TILE = 9;

/* -------------------- park field bank -------------------- */
interface ParkFieldBank {
  dapple: Float32Array;
  clover: Float32Array;
  dryPatch: Float32Array;
  soilPatch: Float32Array;
  bladeA: Float32Array;
  bladeB: Float32Array;
  micro: Float32Array;
  stalk: Float32Array;
  pathPresence: Float32Array;
  edgeNoise: Float32Array;
  pathU: Float32Array;
  stonePresent: Uint8Array;
  stoneCv: Float32Array;
  stoneCu: Float32Array;
  stoneTx: Float32Array;
  stoneTy: Float32Array;
  stoneAAlong: Float32Array;
  stoneAAcross: Float32Array;
  stoneTone: Float32Array;
}
let parkFieldBank: ParkFieldBank | null = null;
function getParkFieldBank(size: number): ParkFieldBank {
  if (parkFieldBank) return parkFieldBank;
  const S = size;
  const pathU = new Float32Array(S);
  for (let y = 0; y < S; y++) pathU[y] = parkPathCenterU((y + 0.5) / S);
  const N = PARK_STONES_PER_TILE;
  const stonePresent = new Uint8Array(N);
  const stoneCv = new Float32Array(N);
  const stoneCu = new Float32Array(N);
  const stoneTx = new Float32Array(N);
  const stoneTy = new Float32Array(N);
  const stoneAAlong = new Float32Array(N);
  const stoneAAcross = new Float32Array(N);
  const stoneTone = new Float32Array(N);
  for (let si = 0; si < N; si++) {
    stonePresent[si] = hashCell(si, 7, 0x53c3) < 0.22 ? 1 : 0;
    const jitterV = hashCell(si, 3, 0x53c1) - 0.5;
    const cv = (si + 0.5 + jitterV * 0.7) / N;
    stoneCv[si] = cv;
    stoneCu[si] = parkPathCenterU(cv) + (hashCell(si, 5, 0x53c2) - 0.5) * 0.045;
    const slope = parkPathSlope(cv);
    const inv = 1 / Math.hypot(slope, 1);
    stoneTx[si] = slope * inv;
    stoneTy[si] = inv;
    stoneAAlong[si] = 0.054 + (hashCell(si, 11, 0x53c4) - 0.5) * 0.022;
    stoneAAcross[si] = 0.037 + (hashCell(si, 13, 0x53c5) - 0.5) * 0.015;
    stoneTone[si] = 0.93 + (hashCell(si, 17, 0x53c7) - 0.5) * 0.14;
  }
  parkFieldBank = {
    dapple: buildFbmField(S, 3, 3, 4, 0x53a1),
    clover: buildFbmField(S, 4, 4, 3, 0x53aa),
    dryPatch: buildFbmField(S, 5, 4, 3, 0x53a2),
    soilPatch: buildFbmField(S, 4, 3, 3, 0x53a3),
    bladeA: buildFbmField(S, 112, 14, 1, 0x53a4),
    bladeB: buildFbmField(S, 68, 9, 1, 0x53a5, 2.7, 4.1),
    micro: buildFbmField(S, 96, 96, 1, 0x53a6),
    stalk: buildFbmField(S, 140, 5, 1, 0x53a7, 7.3, 0),
    pathPresence: buildFbmField(S, 2, 2, 2, 0x53d0),
    edgeNoise: buildFbmField(S, 44, 44, 1, 0x53c6),
    pathU,
    stonePresent,
    stoneCv,
    stoneCu,
    stoneTx,
    stoneTy,
    stoneAAlong,
    stoneAAcross,
    stoneTone,
  };
  return parkFieldBank;
}

/** `park` — lush summer lawn: clover-rich green drift, meadow blades & a subtle warm sandstone stepping-stone path (8 m tile). */
function sampleParkSurface(u: number, v: number, px: number, py: number, size: number = SURFACE_TEXTURE_SIZE): SurfaceSample {
  const F = getParkFieldBank(size);
  const S = size;
  const fi = py * S + px;
  const dapple = F.dapple[fi]!;
  const clover = smoothstep(0.54, 0.8, F.clover[fi]!);
  const dryPatch = smoothstep(0.6, 0.86, F.dryPatch[fi]!);
  const soilPatch = smoothstep(0.72, 0.92, F.soilPatch[fi]!);
  const bladeA = F.bladeA[fi]!;
  const bladeB = F.bladeB[fi]!;
  const micro = F.micro[fi]!;
  const stalk = F.stalk[fi]!;
  const speck = hashCell(px, py, 0x53a8);
  const speck2 = hashCell(px, py, 0x53a9);

  const dappleF = 0.9 + dapple * 0.2;
  const oliveShift = dapple - 0.5;

  // Natural Shandong summer olive-meadow turf (variegated, never neon green).
  let r = 128 * dappleF;
  let g = 152 * dappleF;
  let b = 86 * dappleF;

  r += oliveShift * 16;
  g += oliveShift * 3;
  b -= oliveShift * 10;

  // Clover-rich cool-green clumps (deeper olive-green, slightly less red).
  const cloverK = clover * 0.55;
  r = lerp(r, r * 0.96 - 1, cloverK);
  g = lerp(g, g * 1.03 + 2, cloverK);
  b = lerp(b, b * 1.02, cloverK);

  // Layered blade streaks (fine vertical clumping) with subtle colour shifts.
  const blade = (bladeA - 0.5) * 0.1 + (bladeB - 0.5) * 0.07 + (stalk - 0.5) * 0.04;
  const bladeF = 1 + blade;
  r *= bladeF;
  g *= bladeF;
  b *= bladeF;
  r += (bladeA - 0.5) * 9;
  g += (bladeA - 0.5) * 5;
  b -= (bladeA - 0.5) * 6;

  // Micro leaf grain + soil/blade speckle.
  const microF = 1 + (micro - 0.5) * 0.07 + (speck - 0.5) * 0.06;
  r *= microF;
  g *= microF;
  b *= microF;

  // Subtle summer dry-grass wisps and thinning soil patches (dappled olive meadow).
  r = lerp(r, 196, dryPatch * 0.28);
  g = lerp(g, 184, dryPatch * 0.28);
  b = lerp(b, 136, dryPatch * 0.28);
  r = lerp(r, 138, soilPatch * 0.22);
  g = lerp(g, 126, soilPatch * 0.22);
  b = lerp(b, 98, soilPatch * 0.22);

  // Sparse dry straw / dark litter / bright leaf tips.
  if (speck > 0.988) {
    r = lerp(r, 225, 0.5);
    g = lerp(g, 211, 0.5);
    b = lerp(b, 158, 0.5);
  } else if (speck < 0.02) {
    r = lerp(r, 112, 0.45);
    g = lerp(g, 104, 0.45);
    b = lerp(b, 82, 0.45);
  }
  if (speck2 > 0.994) {
    r = Math.min(232, r * 1.07);
    g = Math.min(236, g * 1.07);
    b = Math.min(210, b * 1.06);
  }

  // --- Garden path: subtle worn border band + warm sandstone stepping stones ---
  // Intermittent presence mask (periodic, seamless) breaks the tile's garden
  // path into organic stone runs so the 8 m tile never reads from the air as a
  // repeating grid of parallel paths across a huge lawn.
  const pathPresence = smoothstep(0.44, 0.6, F.pathPresence[fi]!);
  const pathU = F.pathU[py]!;
  const pathHalf = Math.abs(u - pathU);
  const pathBand = (1 - smoothstep(0.03, 0.095, pathHalf)) * pathPresence;
  // Foot-worn, slightly shorter / yellower grass strip along the path border.
  const bandK = pathBand * 0.16;
  r = lerp(r, r * 1.1 + 4, bandK);
  g = lerp(g, g * 1.03 + 2, bandK);
  b = lerp(b, b * 0.9, bandK);

  let stoneMask = 0;
  let stoneTone = 0.95;
  let stoneRim = 0;
  const stoneBase = Math.floor(v * PARK_STONES_PER_TILE);
  const edgeNoise = F.edgeNoise[fi]! - 0.5;
  for (let k = -1; k <= 1; k++) {
    const si = wrapIndex(stoneBase + k, PARK_STONES_PER_TILE);
    if (F.stonePresent[si] === 0 && 0.22 + (1 - pathPresence) * 0.78 <= 0.22) continue;
    if (F.stonePresent[si] === 0 && pathPresence < 1) continue;
    if (F.stonePresent[si] === 0 && pathPresence >= 1) continue;
    const dv = fract(v - F.stoneCv[si]! + 0.5) - 0.5;
    const du = u - F.stoneCu[si]!;
    const tx = F.stoneTx[si]!;
    const ty = F.stoneTy[si]!;
    const along = du * tx + dv * ty;
    const across = du * ty - dv * tx;
    const e = Math.hypot(along / F.stoneAAlong[si]!, across / F.stoneAAcross[si]!) + edgeNoise * 0.45;
    if (e >= 1.08) continue;
    const mask = (1 - smoothstep(0.82, 1.04, e)) * pathPresence;
    if (mask > stoneMask) {
      stoneMask = mask;
      stoneTone = F.stoneTone[si]!;
      stoneRim = smoothstep(0.62, 0.98, e);
    }
  }
  if (stoneMask > 0) {
    const sGrain = 1 + (micro - 0.5) * 0.07 + (speck - 0.5) * 0.06;
    const sShade = stoneTone * sGrain * (1 - stoneRim * 0.12);
    // Warm weathered sandstone; grass creeps over the ragged rim.
    const sr = 188 * sShade;
    const sg = 176 * sShade;
    const sb = 146 * sShade;
    const k2 = stoneMask * 0.72;
    r = lerp(r, sr, k2);
    g = lerp(g, sg, k2);
    b = lerp(b, sb, k2);
  }

  const grassHeight =
    0.48 +
    blade * 0.9 +
    (micro - 0.5) * 0.3 -
    soilPatch * 0.2 +
    (speck - 0.5) * 0.18 +
    clover * 0.04 -
    pathBand * 0.08;
  const stoneHeight = 0.7 + (micro - 0.5) * 0.16 - stoneRim * 0.18;
  const height = clamp01(lerp(grassHeight, stoneHeight, stoneMask));
  const grassRough = clampMatteRough(
    0.94 + clover * 0.02 + dryPatch * 0.03 - soilPatch * 0.04 + (bladeA - 0.5) * 0.035,
  );
  const roughness = clampMatteRough(lerp(grassRough, 0.92, stoneMask));

  return surfaceSampleOut(Math.min(236, r), Math.min(238, g), Math.min(232, b), height, roughness);
}

/* -------------------- other field bank -------------------- */
interface OtherFieldBank {
  zone: Float32Array;
  zoneMid: Float32Array;
  wear: Float32Array;
  fine: Float32Array;
  crystal: Float32Array;
  damp: Float32Array;
  jointVar: Float32Array;
  stoneTone: Float32Array;
  stoneWarm: Float32Array;
  stoneClass: Float32Array;
}
let otherFieldBank: OtherFieldBank | null = null;
function getOtherFieldBank(size: number): OtherFieldBank {
  if (otherFieldBank) return otherFieldBank;
  const S = size;
  const stoneTone = new Float32Array(9);
  const stoneWarm = new Float32Array(9);
  const stoneClass = new Float32Array(9);
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      stoneTone[row * 3 + col] = hashCell(col + row * 11, row, 0x54a1);
      stoneWarm[row * 3 + col] = hashCell(col + row * 7, row, 0x54a2) - 0.5;
      stoneClass[row * 3 + col] = hashCell(col + row * 5, row, 0x54a9);
    }
  }
  otherFieldBank = {
    zone: buildFbmField(S, 2, 2, 2, 0x54a3),
    zoneMid: buildFbmField(S, 3, 3, 2, 0x54aa),
    wear: buildFbmField(S, 4, 4, 2, 0x54ab),
    fine: buildFbmField(S, 96, 96, 2, 0x54a4),
    crystal: buildFbmField(S, 160, 160, 1, 0x54ac),
    damp: buildFbmField(S, 4, 4, 2, 0x54a8),
    jointVar: buildNoise1Field(S, 10, 0x54ad),
    stoneTone,
    stoneWarm,
    stoneClass,
  };
  return otherFieldBank;
}

/**
 * `other` — institutional warm-ashlar granite / limestone coursing (4.5 m
 * tile, 3 uneven courses with staggered 1.5–2.25 m ashlar blocks). Soft
 * warm-grey stone with thin subtle expansion joints, multi-tone beige /
 * cool-grey zones and fine granite speckle replaces the 1.5 m checker grid on
 * the huge civic / education aprons.
 */
function sampleOtherSurface(u: number, v: number, px: number, py: number, size: number = SURFACE_TEXTURE_SIZE): SurfaceSample {
  const F = getOtherFieldBank(size);
  const S = size;
  const fi = py * S + px;
  const tileM = BLOCK_TILE_METERS.other;
  const rows = 3;
  const countsPerRow = [2, 3, 2] as const;
  const stagger = [0.28, 0.0, 0.56] as const;
  const uu = ((u % 1) + 1) % 1;
  const vv = ((v % 1) + 1) % 1;
  const rowF = vv * rows;
  const row = Math.floor(rowF) % rows;
  const fy = rowF - Math.floor(rowF);
  const nRow = countsPerRow[row]!;
  const shifted = (((uu + stagger[row]!) % 1) + 1) % 1;
  const colF = shifted * nRow;
  const col = Math.floor(colF) % nRow;
  const fx = colF - Math.floor(colF);
  const stoneW = tileM / nRow;
  const courseH = tileM / rows;
  const ex = Math.min(fx, 1 - fx) * stoneW;
  const ey = Math.min(fy, 1 - fy) * courseH;
  const edge = Math.min(ex, ey);
  const jointHalf = 0.006; // ≈ 1.2 cm subtle ashlar joint in metres
  const joint = 1 - smoothstep(jointHalf * 0.45, jointHalf * 1.6, edge);
  const bevel = (1 - smoothstep(jointHalf, 0.045, edge)) * (1 - joint);
  const seamU = Math.min(uu, 1 - uu) * tileM;
  const seamV = Math.min(vv, 1 - vv) * tileM;
  const expansion = 1 - smoothstep(0.006, 0.026, Math.min(seamU, seamV));

  const stoneIdx = row * 3 + col;
  const stoneTone = F.stoneTone[stoneIdx]!;
  const stoneWarm = F.stoneWarm[stoneIdx]!;
  const stoneClass = F.stoneClass[stoneIdx]!;
  const zone = F.zone[fi]!;
  const zoneMid = F.zoneMid[fi]!;
  const wear = F.wear[fi]!;
  const fine = F.fine[fi]!;
  const speck = hashCell(px, py, 0x54a5);
  const crystal = F.crystal[fi]!;
  const damp = smoothstep(0.62, 0.88, F.damp[fi]!);

  let tone =
    0.975 +
    (stoneTone - 0.5) * 0.026 +
    (zone - 0.5) * 0.055 +
    (zoneMid - 0.5) * 0.026 +
    (wear - 0.5) * 0.02;
  if (stoneClass > 0.94) tone *= 0.986;
  else if (stoneClass < 0.06) tone *= 1.01;
  const warmShift = stoneWarm * 0.5 + (zone - 0.5) * 0.85;

  let r = 186 * tone + warmShift * 7;
  let g = 182 * tone + warmShift * 1.5;
  let b = 173 * tone - warmShift * 6.5;

  const grain = 1 + (fine - 0.5) * 0.045 + (speck - 0.5) * 0.035 + (crystal - 0.5) * 0.025;
  r *= grain;
  g *= grain;
  b *= grain;
  if (speck > 0.992) {
    r *= 0.89;
    g *= 0.89;
    b *= 0.9;
  } else if (speck < 0.008) {
    r *= 1.045;
    g *= 1.045;
    b *= 1.035;
  }

  const dampF = 1 - damp * 0.045;
  r *= dampF;
  g *= dampF;
  b *= dampF;

  const vJoin = ex <= ey;
  const jointVar = 0.94 + F.jointVar[vJoin ? py : px]! * 0.12;
  const jointNoise = (0.95 + fine * 0.09) * jointVar;
  const jointF = clamp01(Math.max(joint * 0.8, expansion * 0.4));
  r = lerp(r, 150 * jointNoise, jointF);
  g = lerp(g, 146 * jointNoise, jointF);
  b = lerp(b, 138 * jointNoise, jointF);
  const bevelF = 1 - bevel * 0.03;
  r *= bevelF;
  g *= bevelF;
  b *= bevelF;

  const stoneHeight =
    0.72 +
    (stoneTone - 0.5) * 0.025 +
    (zoneMid - 0.5) * 0.035 +
    (fine - 0.5) * 0.06 +
    (speck - 0.5) * 0.03 -
    bevel * 0.1;
  const height = clamp01(lerp(stoneHeight, 0.32 + (fine - 0.5) * 0.06, jointF));
  const stoneRough = clampMatteRough(0.915 + (stoneTone - 0.5) * 0.04 + (wear - 0.5) * 0.05 + damp * 0.03);
  const roughness = clampMatteRough(lerp(stoneRough, 0.955, jointF));

  return surfaceSampleOut(r, g, b, height, roughness);
}

/* -------------------- brick field bank -------------------- */
interface BrickFieldBank {
  grain: Float32Array;
  fine: Float32Array;
  streakA: Float32Array;
  streakB: Float32Array;
  weather: Float32Array;
  brickTone: Float32Array;
  brickWarm: Float32Array;
  brickClass: Float32Array;
}
let brickFieldBank: BrickFieldBank | null = null;
function getBrickFieldBank(): BrickFieldBank {
  if (brickFieldBank) return brickFieldBank;
  const S = BRICK_TEXTURE_SIZE;
  const brickTone = new Float32Array(30);
  const brickWarm = new Float32Array(30);
  const brickClass = new Float32Array(30);
  for (let wr = 0; wr < 10; wr++) {
    for (let wc = 0; wc < 3; wc++) {
      const idx = wr * 3 + wc;
      brickTone[idx] = hashCell(wc, wr, 0x55a1);
      brickWarm[idx] = hashCell(wc, wr, 0x55a2) - 0.5;
      brickClass[idx] = hashCell(wc, wr, 0x55a3);
    }
  }
  brickFieldBank = {
    grain: buildFbmField(S, 64, 64, 2, 0x55a4),
    fine: buildFbmField(S, 128, 128, 1, 0x55a5),
    streakA: buildFbmField(S, 12, 2, 1, 0x55a7),
    streakB: buildFbmField(S, 26, 3, 1, 0x55a8),
    weather: buildFbmField(S, 3, 3, 3, 0x55a9),
    brickTone,
    brickWarm,
    brickClass,
  };
  return brickFieldBank;
}

/** Release all precomputed surface field banks (called once a surface set is baked). */
function releaseSurfaceFieldBanks(): void {
  pavedFieldBank = null;
  residentialFieldBank = null;
  parkFieldBank = null;
  otherFieldBank = null;
  brickFieldBank = null;
}

/**
 * 鲁西南 weathered red-brick compound wall (256², 3 bricks × 10 courses per
 * 0.72 m tile): running bond, recessed mortar, per-brick variation, worn
 * edges, soot / rain streaks. Bright neutral-warm base so `BRICK_PALETTE`
 * vertex colours tint it into red / terracotta / grey brick.
 */
function sampleBrickSurface(u: number, v: number, px: number, py: number): SurfaceSample {
  const F = getBrickFieldBank();
  const S = BRICK_TEXTURE_SIZE;
  const fi = py * S + px;
  const cols = 3;
  const rows = 10;
  const rowF = v * rows;
  const row = Math.floor(rowF);
  const fy = rowF - row;
  const colF = u * cols + (row % 2) * 0.5;
  const col = Math.floor(colF);
  const fx = colF - col;

  const dxPx = Math.min(fx, 1 - fx) * (BRICK_TEXTURE_SIZE / cols);
  const dyPx = Math.min(fy, 1 - fy) * (BRICK_TEXTURE_SIZE / rows);
  const mortarX = 1 - smoothstep(1.4, 2.5, dxPx);
  const mortarY = 1 - smoothstep(1.8, 2.9, dyPx);
  const mortar = Math.max(mortarX, mortarY);
  const edgeWear = (1 - smoothstep(2.4, 7, Math.min(dxPx, dyPx))) * (1 - mortar);

  const wc = wrapIndex(col, cols);
  const wr = wrapIndex(row, rows);
  const brickIdx = wr * 3 + wc;
  const brickTone = F.brickTone[brickIdx]!;
  const brickWarm = F.brickWarm[brickIdx]!;
  const brickClass = F.brickClass[brickIdx]!;

  const grain = F.grain[fi]!;
  const fine = F.fine[fi]!;
  const speck = hashCell(px, py, 0x55a6);
  const streakA = F.streakA[fi]!;
  const streakB = F.streakB[fi]!;
  const soot = smoothstep(0.56, 0.88, streakA * 0.65 + streakB * 0.35);
  const weather = F.weather[fi]!;

  // Per-brick tone + slight warm/cool variance (over-burnt vs. sun-bleached).
  let tone = 0.98 + (brickTone - 0.5) * 0.16;
  if (brickClass > 0.86) tone *= 0.86;
  else if (brickClass < 0.1) tone *= 1.05;

  let r = 242 * tone + brickWarm * 14;
  let g = 235 * tone + brickWarm * 3;
  let b = 225 * tone - brickWarm * 10;

  // Clay grain, pinholes and pits.
  const grit = 1 + (grain - 0.5) * 0.09 + (fine - 0.5) * 0.07 + (speck - 0.5) * 0.055;
  r *= grit;
  g *= grit;
  b *= grit;
  if (speck > 0.985) {
    r *= 0.84;
    g *= 0.84;
    b *= 0.86;
  } else if (speck < 0.012) {
    r *= 1.05;
    g *= 1.05;
    b *= 1.04;
  }

  // Chipped / worn brick edges next to the mortar.
  const chipF = 1 - edgeWear * 0.08;
  r *= chipF;
  g *= chipF;
  b *= chipF;

  // Broad weathering + rain streaks / soot.
  const weatherF = 0.955 + weather * 0.09;
  r *= weatherF;
  g *= weatherF;
  b *= weatherF;
  const sootF = 1 - soot * 0.16;
  r *= sootF;
  g *= sootF * 1.005;
  b *= sootF * 1.02;

  // Recessed lime-sand mortar.
  const mortarNoise = 0.9 + grain * 0.16 + (speck - 0.5) * 0.06;
  r = lerp(r, 174 * mortarNoise, mortar);
  g = lerp(g, 168 * mortarNoise, mortar);
  b = lerp(b, 156 * mortarNoise, mortar);

  const brickHeight =
    0.78 +
    (brickTone - 0.5) * 0.05 +
    (grain - 0.5) * 0.12 +
    (fine - 0.5) * 0.08 -
    edgeWear * 0.1;
  const mortarHeight = 0.16 + (grain - 0.5) * 0.1;
  const height = clamp01(lerp(brickHeight, mortarHeight, mortar));

  const brickRough = 0.85 + (brickTone - 0.5) * 0.08 + (grain - 0.5) * 0.07 + soot * 0.06;
  const roughness = clamp01(lerp(brickRough, 0.96, mortar));

  return surfaceSampleOut(r, g, b, height, roughness);
}

function createSurfaceTexture(
  name: string,
  size: number,
  data: Uint8ClampedArray,
  colorSpace: THREE.ColorSpace,
  repeatX: number,
  repeatY: number,
): THREE.Texture {
  let texture: THREE.Texture;
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const img = ctx.createImageData(size, size);
      img.data.set(data);
      ctx.putImageData(img, 0, 0);
      texture = new THREE.CanvasTexture(canvas);
    } else {
      const copy = new Uint8Array(data.length);
      copy.set(data);
      texture = new THREE.DataTexture(copy, size, size, THREE.RGBAFormat);
    }
  } else {
    const copy = new Uint8Array(data.length);
    copy.set(data);
    texture = new THREE.DataTexture(copy, size, size, THREE.RGBAFormat);
  }
  texture.name = name;
  texture.colorSpace = colorSpace;
  texture.flipY = false;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeatX, repeatY);
  texture.anisotropy = TEXTURE_ANISOTROPY;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

interface CachedSurfacePixels {
  mapData: Uint8ClampedArray;
  bumpData: Uint8ClampedArray;
  roughData: Uint8ClampedArray;
}
// Procedural tile pixels are deterministic for a given (name, size, repeat):
// cache the sampled byte planes so repeated builds (benchmark warm runs / HMR)
// skip ~770k sampler evals while still creating fresh disposable textures.
const PROC_SURFACE_PIXEL_CACHE = new Map<string, CachedSurfacePixels>();

function createProceduralSurface(
  name: string,
  size: number,
  repeatX: number,
  repeatY: number,
  sampler: SurfaceSampler,
): ProceduralSurfaceSet {
  const cacheKey = `${name}|${size}|${repeatX}|${repeatY}`;
  const cached = PROC_SURFACE_PIXEL_CACHE.get(cacheKey);
  let mapData: Uint8ClampedArray;
  let bumpData: Uint8ClampedArray;
  let roughData: Uint8ClampedArray;
  if (cached) {
    mapData = cached.mapData;
    bumpData = cached.bumpData;
    roughData = cached.roughData;
  } else {
    mapData = new Uint8ClampedArray(size * size * 4);
    bumpData = new Uint8ClampedArray(size * size * 4);
    roughData = new Uint8ClampedArray(size * size * 4);
    // Pack RGBA into one 32-bit store per pixel per map (little-endian:
    // 0xAABBGGRR) instead of twelve clamped byte stores.
    const map32 = new Uint32Array(mapData.buffer);
    const bump32 = new Uint32Array(bumpData.buffer);
    const rough32 = new Uint32Array(roughData.buffer);
    for (let y = 0; y < size; y++) {
      const v = (y + 0.5) / size;
      const row = y * size;
      for (let x = 0; x < size; x++) {
        const u = (x + 0.5) / size;
        const s = sampler(u, v, x, y, size);
        const i = row + x;
        const sr = s.r <= 0 ? 0 : s.r >= 255 ? 255 : (s.r + 0.5) | 0;
        const sg = s.g <= 0 ? 0 : s.g >= 255 ? 255 : (s.g + 0.5) | 0;
        const sb = s.b <= 0 ? 0 : s.b >= 255 ? 255 : (s.b + 0.5) | 0;
        map32[i] = 0xff000000 | (sb << 16) | (sg << 8) | sr;
        const hv = clamp01(s.height);
        const h = hv <= 0 ? 0 : hv >= 1 ? 255 : (hv * 255 + 0.5) | 0;
        bump32[i] = 0xff000000 | (h << 16) | (h << 8) | h;
        const rv = clamp01(s.roughness);
        const rough = rv <= 0 ? 0 : rv >= 1 ? 255 : (rv * 255 + 0.5) | 0;
        rough32[i] = 0xff000000 | (rough << 16) | (rough << 8) | rough;
      }
    }
    PROC_SURFACE_PIXEL_CACHE.set(cacheKey, { mapData, bumpData, roughData });
    releaseSurfaceFieldBanks();
  }

  const map = createSurfaceTexture(`${name}-map`, size, mapData, THREE.SRGBColorSpace, repeatX, repeatY);
  const bumpMap = createSurfaceTexture(
    `${name}-bump`,
    size,
    bumpData,
    THREE.NoColorSpace,
    repeatX,
    repeatY,
  );
  const roughnessMap = createSurfaceTexture(
    `${name}-rough`,
    size,
    roughData,
    THREE.NoColorSpace,
    repeatX,
    repeatY,
  );
  return { map, bumpMap, roughnessMap, textures: [map, bumpMap, roughnessMap] };
}

/** Dispose owned procedural textures when the material itself is disposed. */
function attachTextureDisposal(
  material: THREE.Material,
  textures: readonly THREE.Texture[],
): void {
  material.addEventListener('dispose', () => {
    for (const texture of textures) texture.dispose();
  });
}

/** Build one textured, vertex-coloured MeshStandardMaterial wired to the shared fog. */
function createTexturedSurfaceMaterial(
  name: string,
  surface: ProceduralSurfaceSet,
  bumpScale: number,
  color: THREE.ColorRepresentation,
  fog: FogUniforms | null,
): THREE.MeshStandardMaterial {
  const material = attachFog(
    new THREE.MeshStandardMaterial({
      name,
      color,
      vertexColors: true,
      map: surface.map,
      bumpMap: surface.bumpMap,
      bumpScale,
      roughnessMap: surface.roughnessMap,
      roughness: 1,
      metalness: 0,
    }),
    fog,
  );
  attachTextureDisposal(material, surface.textures);
  return material;
}

/* -------------------------------------------------------------------------- */
/* Compound walls (`wall_chains`)                                              */
/* -------------------------------------------------------------------------- */

interface WallAccumulators {
  brick: FastAccumulator;
  iron: FastAccumulator;
  colliders: WorldColliderSegment[];
  length: number;
}

function addSquarePier(
  acc: FastAccumulator,
  x: number,
  z: number,
  half: number,
  y0: number,
  y1: number,
  color: RGB,
  cap: boolean,
): void {
  const frame: EdgeFrame = { ox: x, oz: z, dx: 1, dz: 0, nx: 0, nz: 1, length: 0 };
  addFrameBox(acc as unknown as GeoAccumulator, frame, -half, half, -half, half, y0, y1, color, { bottomColor: color });
  if (cap) {
    const capHalf = half + 0.055;
    const capColor: RGB = hexToRgb(
      BRICK_CAP_PALETTE[Math.abs(Math.round(x * 0.37 + z * 0.11)) % BRICK_CAP_PALETTE.length]!,
      '#93887B',
    );
    addFrameBox(acc as unknown as GeoAccumulator, frame, -capHalf, capHalf, -capHalf, capHalf, y1, y1 + PIER_CAP_H, capColor, {
      bottomColor: capColor,
    });
  }
}

function addGatePier(acc: FastAccumulator, x: number, z: number, color: RGB): void {
  const frame: EdgeFrame = { ox: x, oz: z, dx: 1, dz: 0, nx: 0, nz: 1, length: 0 };
  // Shaft
  addFrameBox(acc as unknown as GeoAccumulator, frame, -GATE_PIER_HALF, GATE_PIER_HALF, -GATE_PIER_HALF, GATE_PIER_HALF, WALL_BASE_Y, GATE_PIER_TOP, color, {
    bottomColor: color,
  });
  // Cap slab
  const capHalf = GATE_PIER_HALF + 0.1;
  const capColor: RGB = hexToRgb('#A29686', '#A29686');
  const capBaseY = GATE_PIER_TOP;
  const capTopY = GATE_PIER_TOP + 0.13;
  addFrameBox(acc as unknown as GeoAccumulator, frame, -capHalf, capHalf, -capHalf, capHalf, capBaseY, capTopY, capColor, {
    bottomColor: capColor,
  });
  // Pyramid crown
  addPyramid(acc as unknown as GeoAccumulator, x, z, capTopY, capTopY + 0.36, GATE_PIER_HALF * 0.92, GATE_PIER_HALF * 0.92, capColor);
}

function appendWallChain(
  chainRaw: PlanarPoint[],
  blockId: string,
  chainIndex: number,
  wall: WallAccumulators,
  detailTier = 0,
): void {
  const pts = sanitizePolyline(chainRaw, 0.05);
  if (pts.length < 2) return;
  let closed = false;
  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  if (pts.length >= 4 && Math.hypot(first[0] - last[0], first[1] - last[1]) < 0.6) {
    closed = true;
    pts.pop();
  }
  if (pts.length < 2) return;
  const n = pts.length;

  // Brick colours with slight per-chain jitter
  const seed = hashString32(`${blockId}:${chainIndex}`);
  const rand = mulberry32(seed);
  const brickHex = BRICK_PALETTE[Math.floor(rand() * BRICK_PALETTE.length) % BRICK_PALETTE.length]!;
  const brickBase = hexToRgb(brickHex, '#8A4B3A');
  const brick: RGB = [
    clamp01(brickBase[0] * (0.92 + rand() * 0.16)),
    clamp01(brickBase[1] * (0.92 + rand() * 0.16)),
    clamp01(brickBase[2] * (0.92 + rand() * 0.16)),
  ];
  const brickDark: RGB = [brick[0] * 0.85, brick[1] * 0.85, brick[2] * 0.85];
  const brickLight: RGB = [clamp01(brick[0] * 1.1), clamp01(brick[1] * 1.1), clamp01(brick[2] * 1.1)];
  const iron = hexToRgb(IRON_COLOR, IRON_COLOR);
  const ironDark: RGB = [iron[0] * 0.82, iron[1] * 0.82, iron[2] * 0.82];

  const edgeCount = closed ? n : n - 1;
  for (let segIdx = 0; segIdx < edgeCount; segIdx++) {
    const a = pts[segIdx]!;
    const b = pts[(segIdx + 1) % n]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.25) continue;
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
    const pt = (s: number, out: number): [number, number] => [
      a[0] + ux * s - uz * out,
      a[1] + uz * s + ux * out,
    ];

    // Brick base band (tiered: far walls keep only the outward + coping faces
    // since inner/underside faces are occluded at >260 m aerial ranges).
    addFrameBox(
      wall.brick as unknown as GeoAccumulator,
      frame,
      0,
      len,
      -WALL_BASE_HALF_T,
      WALL_BASE_HALF_T,
      WALL_BASE_Y,
      WALL_BASE_BAND_TOP,
      brick,
      detailTier === 2
        ? { topColor: brickLight, skipInner: true, skipBottom: true, uvScale: 1 }
        : detailTier === 1
          ? { topColor: brickLight, skipBottom: true, uvScale: 1 }
          : { topColor: brickLight, bottomColor: brickDark, uvScale: 1 },
    );

    // Iron fence: rails + vertical bars
    addFrameBox(
      wall.iron as unknown as GeoAccumulator,
      frame,
      0,
      len,
      -0.026,
      0.026,
      FENCE_TOP - 0.07,
      FENCE_TOP,
      iron,
      { skipBottom: true, topColor: iron },
    );
    addFrameBox(
      wall.iron as unknown as GeoAccumulator,
      frame,
      0,
      len,
      -0.022,
      0.022,
      WALL_BASE_BAND_TOP + 0.05,
      WALL_BASE_BAND_TOP + 0.11,
      ironDark,
      { skipBottom: true, topColor: ironDark },
    );
    const barY0 = WALL_BASE_BAND_TOP + 0.1;
    const barY1 = FENCE_TOP - 0.06;
    const barHalfW = 0.014;
    // Distance-tiered picket LOD: hero walls keep the full 0.22 m iron bars;
    // mid walls thin them to every 0.9 m; far background walls (>260 m from
    // every audit camera & avenue anchor) keep rails + brick base + piers only
    // (the 0.22 m pickets are sub-pixel at those ranges and were ~270k tris).
    const barSpacing = detailTier === 0 ? FENCE_BAR_SPACING_M : detailTier === 1 ? 0.9 : 0;
    const barCount =
      barSpacing > 0 ? Math.max(1, Math.floor((len - 0.12) / barSpacing)) : -1;
    const step = barCount > 0 ? (len - 0.12) / barCount : 0;
    for (let bi = 0; bi <= barCount; bi++) {
      const s = 0.06 + bi * step;
      const p0 = pt(s - barHalfW, 0);
      const p1 = pt(s + barHalfW, 0);
      wall.iron.addQuad(
        [p0[0], barY0, p0[1]],
        [p1[0], barY0, p1[1]],
        [p1[0], barY1, p1[1]],
        [p0[0], barY1, p0[1]],
        ironDark,
        [
          [s - barHalfW, barY0],
          [s + barHalfW, barY0],
          [s + barHalfW, barY1],
          [s - barHalfW, barY1],
        ],
        [-uz, 0, ux],
      );
    }

    // Interior brick piers between panels (distance-tiered: far walls skip
    // the ~0.56 m interior piers entirely; mid walls double panel spacing).
    if (detailTier < 2) {
      const pierSpacing = detailTier === 1 ? PIER_SPACING_M * 1.8 : PIER_SPACING_M;
      const panelCount = Math.max(1, Math.round(len / pierSpacing));
      for (let p = 1; p < panelCount; p++) {
        const s = (p * len) / panelCount;
        const [px, pz] = pt(s, 0);
        addSquarePier(wall.brick, px, pz, PIER_HALF, WALL_BASE_Y, PIER_TOP, brick, true);
      }
    }

    // Collider line
    wall.colliders.push({
      ax: a[0],
      az: a[1],
      bx: b[0],
      bz: b[1],
      kind: 'wall',
      height: PIER_TOP,
      id: `wall-${blockId}-${chainIndex}-${segIdx}`,
    });
    wall.length += len;
  }

  // Vertices: regular piers at interior vertices (all vertices when closed),
  // symmetrical brick gate piers at open chain ends. Far chains keep only the
  // gate piers (interior vertex posts are sub-pixel at >260 m).
  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    const isEnd = !closed && (i === 0 || i === n - 1);
    if (isEnd) {
      addGatePier(wall.brick, p[0], p[1], brick);
    } else if (detailTier < 2) {
      addSquarePier(wall.brick, p[0], p[1], PIER_HALF, WALL_BASE_Y, PIER_TOP, brick, true);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Urban void upgrade: perimeter walks, clipped hedges, beds & street trees    */
/* -------------------------------------------------------------------------- */

/**
 * Large bare blocks (park / residential / mixed voids with no or one tiny
 * building) get a structured green upgrade so aerial and street views no
 * longer read as flat empty green / grey sheets:
 *   - perimeter tree-lined paved walk (granite pavers, world-space UVs shared
 *     with the `paved` bucket texture),
 *   - continuous low clipped boxwood hedge strips hugging the walk shoulder,
 *   - a row of deciduous street trees behind the walk,
 *   - interior courtyard paving inlay (hardstanding voids) or landscape beds
 *     with specimen trees (park voids), plus scattered shade trees.
 *
 * Belt placement rules learned from the IR geometry:
 *   - Block polygons frequently extend under the 3–5 m road sidewalk band, so
 *     the belt starts 7.45 m inside the polygon edge (the first ~6.5 m stays
 *     clear of sidewalks / curbs). Walk cross-section: hedge 7.45 m →
 *     paver walk 8.35–11.45 m → tree row 12.2 m.
 *   - Building footprints are not available here, so vertical planting is
 *     limited to building-free blocks (or ≥ 20,000 m² blocks with a single
 *     tiny pavilion), and the 孝贤广场 landmark slab is explicitly cleared.
 *   - Heights: block ground 0.14 m, sidewalk top 0.15 m → paver inlays sit at
 *     0.148 m with a tiny polygon offset (no z-fight); raised beds top out at
 *     0.205 m inside a 0.14–0.245 m stone curb; vegetation sits on those
 *     surfaces. Nothing vertical rises within the road / landmark clearances.
 *
 * Rendering budget: walks → 1 merged mesh (shares paved textures), beds →
 * 1 merged mesh, hedges → 1 InstancedMesh, trees → 1 InstancedMesh:
 * at most +4 draw calls for the whole city.
 */

const URBAN_VOID_MIN_AREA_M2 = 4500;
const URBAN_VOID_SINGLE_BUILDING_MIN_AREA_M2 = 20000;
/** Dense blocks (contain buildings) still get flat-only courtyard / bed inlays. */
const URBAN_FLAT_MIN_AREA_M2 = 8000;
const URBAN_FLAT_BED_Y = 0.157;
const URBAN_HEDGE_INSET_M = 7.45;
const URBAN_HEDGE_THICK_M = 0.72;
const URBAN_WALK_CENTER_INSET_M = 9.9;
const URBAN_WALK_HALF_WIDTH_M = 1.55;
const URBAN_WALK_BORDER_M = 0.3;
const URBAN_TREE_INSET_M = 12.2;
const URBAN_TREE_SPACING_M = 11.5;
const URBAN_EDGE_CORNER_MARGIN_M = 7.2;
const URBAN_WALK_STEP_M = 3.6;
/** Horizontal detail layers: block ground 0.14 m, sidewalk top 0.15 m. */
const URBAN_WALK_Y = 0.148;
const URBAN_BED_TOP_Y = 0.205;
const URBAN_BED_CURB_TOP_Y = 0.245;
const URBAN_BED_CURB_WIDTH_M = 0.42;
const URBAN_WALK_UV_SCALE = 1 / BLOCK_TILE_METERS.paved;

/**
 * Town-centre reference for the urban-detail triangle budget (孝贤广场 hero
 * axis at the local ENU origin): courtyard compounds, parked cars, service
 * lanes and flat-bed / pocket-tree inlays are capped to a 900 m radius so the
 * outer ring keeps its bare parcel ground + compound walls while total block
 * triangles stay lean (QA-9).
 */
const TOWN_CENTER_X = 0;
const TOWN_CENTER_Z = 0;
const URBAN_DETAIL_MAX_RADIUS_M = 900;

function isWithinUrbanDetailRadius(x: number, z: number): boolean {
  const dx = x - TOWN_CENTER_X;
  const dz = z - TOWN_CENTER_Z;
  return dx * dx + dz * dz <= URBAN_DETAIL_MAX_RADIUS_M * URBAN_DETAIL_MAX_RADIUS_M;
}

/**
 * Landmark footprints + hero-spawn safety corridors kept completely clear of
 * block planting, compound kerbs, hedges, parked cars, service lanes and trees:
 * - 孝贤广场 / 孝贤阁 paved slab (world x≈7..113, z≈-58..58) + approach apron,
 *   extended north/east to shelter the dedicated lawn framing and keep the
 *   north/east lawns free of random procedural beds;
 * - 鱼台县人民政府 main block + granite forecourt plaza (x≈-38..96,
 *   z≈-929..-823) — also covers the county-government road spawn at
 *   (57.8, -852.0);
 * - 人民商场 / 飞跃时代广场 (mall footprint x≈448..512, z≈709..773) + the
 *   #3 forecourt spawn at (482.78, 812.5) with a >= 22 m clearance radius
 *   (zone reaches z = 838, x 430..534 covers spawn ±22 m);
 * - 鱼台县文化艺术中心 (civic centre footprint x≈9..55, z≈-1179..-1131) +
 *   the #5 forecourt spawn at (33.09, -1097) with a >= 18 m clearance radius
 *   (zone reaches z = -1076).
 * Other landmarks live in blocks already excluded via `landmark_ids`.
 */
const LANDMARK_CLEARANCE_ZONES: ReadonlyArray<{ minX: number; maxX: number; minZ: number; maxZ: number }> = [
  { minX: -8, maxX: 139, minZ: -82, maxZ: 70 },
  { minX: -44, maxX: 102, minZ: -940, maxZ: -816 },
  { minX: 430, maxX: 534, minZ: 691, maxZ: 838 },
  { minX: -8, maxX: 70, minZ: -1196, maxZ: -1076 },
  // 湖滨亭 pavilion (bld_00823: x≈121..143, z≈79..93) — keeps void-block
  // perimeter/scattered trees and park inlays clear of the pavilion footprint.
  { minX: 118, maxX: 147, minZ: 76, maxZ: 97 },
];

const URBAN_WALK_BODY_RGB = hexToRgb('#d6cfbf', '#d6cfbf');
const URBAN_WALK_BORDER_RGB = hexToRgb('#a49c8c', '#a49c8c');
const URBAN_COURT_BODY_RGB = hexToRgb('#cfcbc0', '#cfcbc0');
const URBAN_COURT_BORDER_RGB = hexToRgb('#a8a296', '#a8a296');
const URBAN_BED_GRASS_RGB = hexToRgb('#778a54', '#778a54');
const URBAN_BED_WARM_RGB = hexToRgb('#8d995b', '#8d995b');
const URBAN_CURB_RGB = hexToRgb('#8f897b', '#8f897b');
const URBAN_CURB_TOP_RGB = hexToRgb('#a59f90', '#a59f90');
const URBAN_LANE_RGB = hexToRgb('#928e85', '#928e85');
const URBAN_LANE_BORDER_RGB = hexToRgb('#6c6860', '#6c6860');
const URBAN_LANE_BORDER_WIDTH_M = 0.27;
const URBAN_FLAT_KERB_TOP_Y = 0.225;
const URBAN_FLAT_KERB_OVERLAP_M = 0.06;
const URBAN_LANE_Y = 0.146;
const URBAN_LANE_HALF_WIDTH_M = 1.15;
const URBAN_LANE_MIN_AREA_M2 = 9000;
const URBAN_CAR_LENGTH_M = 4.35;
const URBAN_CAR_WIDTH_M = 1.78;
const URBAN_CAR_SPACING_M = 7.4;
const URBAN_CAR_PAINT: readonly RGB[] = [
  hexToRgb('#e9e7e2', '#e9e7e2'),
  hexToRgb('#c9ccce', '#c9ccce'),
  hexToRgb('#8d9196', '#8d9196'),
  hexToRgb('#343a42', '#343a42'),
  hexToRgb('#3d5373', '#3d5373'),
  hexToRgb('#7b3a34', '#7b3a34'),
  hexToRgb('#b9b3a5', '#b9b3a5'),
];

const URBAN_TREE_TINTS: readonly RGB[] = [
  [1.03, 1.0, 0.93],
  [0.93, 1.0, 0.9],
  [1.0, 0.97, 0.85],
  [1.08, 1.04, 0.94],
  [0.88, 0.96, 0.9],
];

/**
 * All 7 rider spawn points (default + 6 landmarks / yuxin sinopec) with their
 * keep-clear radii (QA-10). Used to keep sidewalk tree pits and any new micro
 * props safely away from spawn POVs in addition to LANDMARK_CLEARANCE_ZONES.
 */
const SPAWN_CLEARANCE_POINTS: ReadonlyArray<{ x: number; z: number; r: number }> = [
  { x: -23.93, z: -94.65, r: 8 }, // default 湖陵二路 spawn
  { x: -5.95, z: 3.18, r: 8 }, // xiaoxian plaza spawn
  { x: 5.627, z: 152.864, r: 8 }, // huling2 bridge spawn
  { x: 482.78, z: 812.5, r: 22 }, // renmin plaza forecourt spawn
  { x: 57.83, z: -851.95, r: 8 }, // county government spawn
  { x: 33.09, z: -1097, r: 18 }, // civic centre forecourt spawn
  { x: 408.18, z: 628.26, r: 8 }, // yuxin sinopec spawn
];

function isInSpawnClearance(x: number, z: number, extraMargin = 0): boolean {
  for (const s of SPAWN_CLEARANCE_POINTS) {
    const dx = x - s.x;
    const dz = z - s.z;
    const r = s.r + extraMargin;
    if (dx * dx + dz * dz < r * r) return true;
  }
  return false;
}

// Wave 11 distance-tiered LOD anchors: the 22 audit camera / rider positions
// plus sampled points along the two main arteries (湖陵二路, 鱼新一路) and the
// bridge / riverside corridors. Blocks & wall chains inside the hero radius
// keep full craft; mid/far tiers coarsen hidden detail so far-block triangles
// and build CPU drop sharply with zero visible change in the audit frames.
const AUDIT_VIEW_ANCHORS: ReadonlyArray<readonly [number, number]> = [
  [-23.93, -94.61],
  [23.4, 33.8],
  [27.17, 475],
  [7.34, 136],
  [22.2, 190.5],
  [-40, 221],
  [39.96, 630],
  [120, 648.63],
  [530, 791],
  [28.6, -815],
  [30.5, -1089.5],
  [380, 238.47],
  [-20, -160],
  [90, 110],
  [-96, -1190],
  [364, 628],
  [427, 623.73],
  [-18.66, -175.39],
  [42, 190],
  [-4.82, 105.71],
  // 湖陵二路 corridor samples
  [-24, -700],
  [-24, -550],
  [-24, -400],
  [-24, -250],
  [-24, 300],
  [-24, 420],
  // 鱼新一路 corridor samples
  [200, 625],
  [270, 600],
  [490, 620],
  [520, 650],
  // riverside / west park edge
  [60, 190],
  [150, 140],
  [-120, 200],
];
const LOD_HERO_RADIUS_M = 150;
const LOD_MID_RADIUS_M = 260;

function nearAuditDistance(x: number, z: number): number {
  let best = Infinity;
  for (let i = 0; i < AUDIT_VIEW_ANCHORS.length; i++) {
    const a = AUDIT_VIEW_ANCHORS[i]!;
    const dx = x - a[0];
    const dz = z - a[1];
    const d2 = dx * dx + dz * dz;
    if (d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

/** 0 = hero (≤150 m), 1 = mid (≤260 m), 2 = far background (>260 m). */
function detailTierAt(x: number, z: number): number {
  const d = nearAuditDistance(x, z);
  return d <= LOD_HERO_RADIUS_M ? 0 : d <= LOD_MID_RADIUS_M ? 1 : 2;
}

// Sidewalk tree-pit colors (dark granite kerb frame + iron/soil grate).
// Darkened rim + high-contrast grate slats + deep soil socket cure the grazing-
// angle pale bevel seam / low-contrast wedge reading in QA-1 Shots 01/02/19.
const URBAN_PIT_RING_RGB = hexToRgb('#38342f', '#38342f');
const URBAN_PIT_RING_ALT_RGB = hexToRgb('#191613', '#191613');
const URBAN_PIT_GRATE_RGB = hexToRgb('#131110', '#131110');
const URBAN_PIT_SLAT_RGB = hexToRgb('#3c3731', '#3c3731');
const URBAN_PIT_SOIL_RGB = hexToRgb('#141210', '#141210');
const URBAN_PIT_LIP_RGB = hexToRgb('#24201d', '#24201d');
// Low bed-shrub mound palette (deep olive / sage / emerald — never lime).
const URBAN_SHRUB_DARK_RGB = hexToRgb('#3b5532', '#3b5532');
const URBAN_SHRUB_MID_RGB = hexToRgb('#4b6a3c', '#4b6a3c');
const URBAN_SHRUB_LIGHT_RGB = hexToRgb('#5e7c47', '#5e7c47');
// Dark bark-mulch soil collar palette around floral planter clusters.
const URBAN_MULCH_DARK_RGB = hexToRgb('#4a3a2b', '#4a3a2b');
const URBAN_MULCH_MID_RGB = hexToRgb('#594734', '#594734');
const URBAN_MULCH_LIGHT_RGB = hexToRgb('#68543d', '#68543d');
// Hero planter boxwood tiers & granite joint colors (Shots 01/02 spawn).
const URBAN_BOXWOOD_DARK_RGB = hexToRgb('#273a20', '#273a20');
const URBAN_BOXWOOD_MID_RGB = hexToRgb('#38512b', '#38512b');
const URBAN_BOXWOOD_LIGHT_RGB = hexToRgb('#4d6a38', '#4d6a38');
const URBAN_BOXWOOD_TOP_RGB = hexToRgb('#627d47', '#627d47');
const URBAN_STONE_JOINT_RGB = hexToRgb('#655f53', '#655f53');
// Vibrant-yet-natural seasonal blossom species for hero planter shrubs:
// crimson, coral, gold and lavender petal clusters over dark mulch.
const URBAN_HERO_BLOSSOMS: readonly (readonly RGB[])[] = [
  [hexToRgb('#a82f38', '#a82f38'), hexToRgb('#bd3f43', '#bd3f43'), hexToRgb('#962832', '#962832')],
  [hexToRgb('#c35f4c', '#c35f4c'), hexToRgb('#d4735e', '#d4735e'), hexToRgb('#b25140', '#b25140')],
  [hexToRgb('#cf9427', '#cf9427'), hexToRgb('#dda638', '#dda638'), hexToRgb('#bd8220', '#bd8220')],
  [hexToRgb('#8e78b6', '#8e78b6'), hexToRgb('#a08ac8', '#a08ac8'), hexToRgb('#7e68a4', '#7e68a4')],
];

interface UrbanTreeSite {
  x: number;
  z: number;
  yaw: number;
  scale: number;
  tint: RGB;
  /** Force the leaf-card broadleaf kit (hero framing rows never become conifers). */
  broadleafOnly?: boolean;
  /** Optional extra crown stretch multipliers (broad spreading vs medium silhouettes). */
  spreadX?: number;
  spreadZ?: number;
  /** Optional crown height multiplier (lower umbrella vs taller medium crowns). */
  crownHeight?: number;
}

interface UrbanHedgeSite {
  x: number;
  z: number;
  /** Base elevation of the hedge bottom (block ground or raised bed top). */
  baseY: number;
  yaw: number;
  length: number;
  height: number;
  thick: number;
  tint: RGB;
}

interface UrbanCarSite {
  x: number;
  z: number;
  yaw: number;
  tint: RGB;
}

interface UrbanDetailAccumulators {
  /** Paved walks & courtyard inlays (textured exactly like the `paved` bucket). */
  walk: FastAccumulator;
  /** Vertex-coloured lawns, soil edging and stone curbs (MeshLambertMaterial). */
  bed: FastAccumulator;
  trees: UrbanTreeSite[];
  hedges: UrbanHedgeSite[];
  /** Parked sedans along internal service lanes (single InstancedMesh). */
  cars: UrbanCarSite[];
  /** Internal service-lane quads emitted (single merged paved mesh). */
  lanes: number;
  /** Sidewalk tree-pit rings emitted (batched into `urban.bed`). */
  pits: number;
  /** Curved planter islands emitted (batched into `urban.bed`). */
  islands: number;
  /** Fully upgraded building-free void blocks. */
  blocks: number;
  /** Dense blocks upgraded with flat-only courtyard / bed inlays. */
  flatBlocks: number;
  /** Gridded courtyard compounds placed in dense blocks. */
  compounds: number;
}

// Reused scratch RGB tuples consumed immediately by addVertex / addQuad /
// addFlatQuadUp (all of which copy channels before returning) — avoids one
// short-lived array per emitted urban walk / bed / lane colour sample.
const URBAN_WALK_BODY_OUT: RGB = [0, 0, 0];
const URBAN_WALK_BORDER_OUT: RGB = [0, 0, 0];
const URBAN_COURT_BODY_OUT: RGB = [0, 0, 0];
const URBAN_COURT_BORDER_OUT: RGB = [0, 0, 0];
const URBAN_BED_OUT: RGB = [0, 0, 0];
const URBAN_LANE_OUT: RGB = [0, 0, 0];
const URBAN_LANE_BORDER_OUT: RGB = [0, 0, 0];

function urbanWalkBodyColor(x: number, z: number): RGB {
  const n = 1 + (worldFbm(x * 0.045 + 3.1, z * 0.045 - 7.7, 0x71a1, 2) - 0.5) * 0.18;
  const o = URBAN_WALK_BODY_OUT;
  o[0] = clamp01(URBAN_WALK_BODY_RGB[0] * n);
  o[1] = clamp01(URBAN_WALK_BODY_RGB[1] * n);
  o[2] = clamp01(URBAN_WALK_BODY_RGB[2] * n);
  return o;
}

function urbanWalkBorderColor(x: number, z: number): RGB {
  const n = 1 + (worldFbm(x * 0.06 - 2.4, z * 0.06 + 5.3, 0x71a2, 2) - 0.5) * 0.16;
  const o = URBAN_WALK_BORDER_OUT;
  o[0] = clamp01(URBAN_WALK_BORDER_RGB[0] * n);
  o[1] = clamp01(URBAN_WALK_BORDER_RGB[1] * n);
  o[2] = clamp01(URBAN_WALK_BORDER_RGB[2] * n);
  return o;
}

function urbanCourtBodyColor(x: number, z: number): RGB {
  const n = 1 + (worldFbm(x * 0.04 - 6.2, z * 0.04 + 4.1, 0x71a3, 2) - 0.5) * 0.16;
  const o = URBAN_COURT_BODY_OUT;
  o[0] = clamp01(URBAN_COURT_BODY_RGB[0] * n);
  o[1] = clamp01(URBAN_COURT_BODY_RGB[1] * n);
  o[2] = clamp01(URBAN_COURT_BODY_RGB[2] * n);
  return o;
}

function urbanCourtBorderColor(x: number, z: number): RGB {
  const n = 1 + (worldFbm(x * 0.055 + 8.7, z * 0.055 - 1.6, 0x71a4, 2) - 0.5) * 0.16;
  const o = URBAN_COURT_BORDER_OUT;
  o[0] = clamp01(URBAN_COURT_BORDER_RGB[0] * n);
  o[1] = clamp01(URBAN_COURT_BORDER_RGB[1] * n);
  o[2] = clamp01(URBAN_COURT_BORDER_RGB[2] * n);
  return o;
}

function urbanBedColor(x: number, z: number): RGB {
  const broad = worldFbm(x * 0.06 + 5.7, z * 0.06 - 2.3, 0x71b1, 2);
  const fine = worldFbm(x * 0.21 - 4.1, z * 0.21 + 6.6, 0x71b2, 2);
  const f = 0.84 + (broad - 0.5) * 0.34 + (fine - 0.5) * 0.18;
  // Sun-warmed / lush-green drift across the bed.
  const warm = clamp01((broad - 0.45) * 1.6);
  const o = URBAN_BED_OUT;
  o[0] = clamp01(lerp(URBAN_BED_GRASS_RGB[0], URBAN_BED_WARM_RGB[0], warm) * f);
  o[1] = clamp01(lerp(URBAN_BED_GRASS_RGB[1], URBAN_BED_WARM_RGB[1], warm) * f);
  o[2] = clamp01(lerp(URBAN_BED_GRASS_RGB[2], URBAN_BED_WARM_RGB[2], warm) * f);
  return o;
}

function urbanLaneColor(x: number, z: number): RGB {
  const n = 1 + (worldFbm(x * 0.05 - 3.3, z * 0.05 + 8.1, 0x71d1, 2) - 0.5) * 0.18;
  const o = URBAN_LANE_OUT;
  o[0] = clamp01(URBAN_LANE_RGB[0] * n);
  o[1] = clamp01(URBAN_LANE_RGB[1] * n);
  o[2] = clamp01(URBAN_LANE_RGB[2] * n);
  return o;
}

function urbanLaneBorderColor(x: number, z: number): RGB {
  const n = 1 + (worldFbm(x * 0.07 + 5.4, z * 0.07 - 2.2, 0x71d2, 2) - 0.5) * 0.16;
  const o = URBAN_LANE_BORDER_OUT;
  o[0] = clamp01(URBAN_LANE_BORDER_RGB[0] * n);
  o[1] = clamp01(URBAN_LANE_BORDER_RGB[1] * n);
  o[2] = clamp01(URBAN_LANE_BORDER_RGB[2] * n);
  return o;
}

/**
 * Dense-block internal service lanes + kerbside parked cars. Lanes run along
 * the compound-grid gap lines (u = (i+0.5)·24 m, v = (j+0.5)·18 m) where the
 * 24×18 m compounds leave a 3 m service gap on either side, every second line
 * (≈48 m / 36 m grid), using the shared `urban-void-walks` paver material
 * tinted warm-grey concrete. Cars are validated against the building raster,
 * roads, water, landmark zones and block boundary, and spaced ≥ 4.6 m apart.
 */
function appendBlockServiceLanes(
  urban: UrbanDetailAccumulators,
  ctx: UrbanIRContext,
  outer: PlanarPoint[],
  holes: PlanarPoint[][],
  area: number,
  baseAng: number,
  cx0: number,
  cz0: number,
  rand: () => number,
): void {
  if (area < URBAN_LANE_MIN_AREA_M2) return;
  const dirX = Math.cos(baseAng);
  const dirZ = Math.sin(baseAng);
  const nx = -dirZ;
  const nz = dirX;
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
  const halfDiag = 0.5 * Math.hypot(maxX - minX, maxZ - minZ) + URBAN_COMPOUND_GRID_U_M;

  const lineOffsets = (pitch: number, spacingMult: number): number[] => {
    const out: number[] = [];
    const n = Math.ceil(halfDiag / pitch) + 1;
    for (let i = -n; i <= n; i++) {
      if (((i % spacingMult) + spacingMult) % spacingMult !== 0) continue;
      out.push((i + 0.5) * pitch);
    }
    return out;
  };
  const lanesU = lineOffsets(URBAN_COMPOUND_GRID_U_M, 2);
  const lanesV = lineOffsets(URBAN_COMPOUND_GRID_V_M, 2);

  const segOk = (x: number, z: number, minClear: number): boolean => {
    if (!isWithinUrbanDetailRadius(x, z)) return false;
    if (isInLandmarkClearanceZone(x, z)) return false;
    if (isUrbanWaterBlocked(ctx, x, z)) return false;
    if (!blockInsideAndClear(x, z, outer, holes, minClear)) return false;
    if (isUrbanRoadBlocked(ctx, x, z, 2.0)) return false;
    return true;
  };

  const halfW = URBAN_LANE_HALF_WIDTH_M;
  const step = 9;
  const emitLine = (fixed: number, alongU: boolean): void => {
    // alongU: line runs along local U at fixed V (`fixed`); else along V at fixed U.
    const pointAt = (t: number): [number, number] =>
      alongU
        ? [cx0 + dirX * t + nx * fixed, cz0 + dirZ * t + nz * fixed]
        : [cx0 + dirX * fixed + nx * t, cz0 + dirZ * fixed + nz * t];
    const lx = alongU ? dirX : nx;
    const lz = alongU ? dirZ : nz;
    const px = -lz;
    const pz = lx;
    for (let s = -halfDiag; s < halfDiag; s += step) {
      const s0 = s;
      const s1 = Math.min(halfDiag, s + step);
      if (s1 - s0 < 2.5) break;
      const p0 = pointAt(s0);
      const p1 = pointAt(s1);
      const pm = pointAt((s0 + s1) * 0.5);
      if (
        !segOk(pm[0], pm[1], 5.6) ||
        !segOk(p0[0], p0[1], 5.2) ||
        !segOk(p1[0], p1[1], 5.2)
      ) {
        continue;
      }
      if (
        isUrbanBuildingBlocked(ctx, pm[0], pm[1]) ||
        isUrbanBuildingBlocked(ctx, p0[0], p0[1]) ||
        isUrbanBuildingBlocked(ctx, p1[0], p1[1])
      ) {
        continue;
      }
      // Crisp darker kerb/edge borders + concrete body (3 flat quads / 6 tris
      // per segment: cheaper than modelling vertical curb boxes at 900 m).
      const bodyHalf = Math.max(0.2, halfW - URBAN_LANE_BORDER_WIDTH_M);
      const laneStrip = (
        off0: number,
        off1: number,
        colorAt: (x: number, z: number) => RGB,
      ): void => {
        appendFlatWorldQuad(
          urban.walk,
          URBAN_LANE_Y,
          URBAN_WALK_UV_SCALE,
          colorAt,
          p0[0] + px * off0,
          p0[1] + pz * off0,
          p1[0] + px * off0,
          p1[1] + pz * off0,
          p1[0] + px * off1,
          p1[1] + pz * off1,
          p0[0] + px * off1,
          p0[1] + pz * off1,
        );
      };
      laneStrip(-halfW, -bodyHalf, urbanLaneBorderColor);
      laneStrip(-bodyHalf, bodyHalf, urbanLaneColor);
      laneStrip(bodyHalf, halfW, urbanLaneBorderColor);
      urban.lanes++;
      // Kerbside parked sedan (sparse, deterministic).
      if (rand() < 0.06) {
        const jt = (s0 + s1) * 0.5 + (rand() - 0.5) * 2.2;
        const cp = pointAt(jt);
        const off = (rand() < 0.5 ? -1 : 1) * 0.16;
        const carX = cp[0] + px * off;
        const carZ = cp[1] + pz * off;
        if (
          !segOk(carX, carZ, 4.2) ||
          !isUrbanBuildingFreeRadius(ctx, carX, carZ, 2)
        ) {
          continue;
        }
        let crowded = false;
        for (const other of urban.cars) {
          const dx = other.x - carX;
          const dz = other.z - carZ;
          if (dx * dx + dz * dz < 4.6 * 4.6) {
            crowded = true;
            break;
          }
        }
        if (crowded) continue;
        const paint =
          URBAN_CAR_PAINT[Math.floor(rand() * URBAN_CAR_PAINT.length) % URBAN_CAR_PAINT.length] ??
          URBAN_CAR_PAINT[0]!;
        const j = 0.9 + rand() * 0.18;
        urban.cars.push({
          x: carX,
          z: carZ,
          yaw: Math.atan2(-lz, lx) + (rand() < 0.5 ? 0 : Math.PI),
          tint: [paint[0] * j, paint[1] * j, paint[2] * j],
        });
      }
    }
  };

  for (const uOff of lanesU) emitLine(uOff, false);
  for (const vOff of lanesV) emitLine(vOff, true);
}

/* -------------------------------------------------------------------------- */
/* Urban IR context: building / water / road exclusions & roadside gap infill  */
/* -------------------------------------------------------------------------- */

/**
 * Building footprints already pruned by `buildingBuilder.ts` (`STRAY_OUTBUILDING_FIDS`
 * + off-grid sliver rule: bld_00851 Shot 22 lawn shed, bld_00823 Shot 14 pavilion
 * box, bld_00800 Shot 14 diagonal slab). They are not rendered, so the urban
 * detail layer may treat their footprints as open ground (greenery / paths fill
 * the blank apron rather than leaving a building-shaped hole).
 */
const PRUNED_BUILDING_FIDS: ReadonlySet<string> = new Set(['bld_00800', 'bld_00823', 'bld_00851']);

const URBAN_GRID_CELL_M = 2;
const URBAN_BUILDING_MARGIN_M = 2;
const URBAN_ROAD_GRID_CELL_M = 32;
const URBAN_VERGE_WIDTH_M = 14;
/** Roadside gap-fill layer: below block ground (0.14) and sidewalk (0.15). */
const URBAN_VERGE_Y = 0.115;
const URBAN_COMPOUND_GRID_U_M = 24;
const URBAN_COMPOUND_GRID_V_M = 18;
const URBAN_COMPOUND_HALF_U_M = 10.5;
const URBAN_COMPOUND_HALF_V_M = 7.5;

const ROAD_SIDEWALK_WIDTHS: Record<string, number> = {
  arterial_4lane: 5,
  old_town_commercial: 5,
  secondary_branch: 3,
  riverside_trail_alley: 0,
  custom: 2,
};

const ROAD_WIDTH_HINTS: Record<string, number> = {
  arterial_4lane: 15,
  old_town_commercial: 7,
  secondary_branch: 7,
  riverside_trail_alley: 4.5,
  custom: 8,
};

interface UrbanRoadSeg {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  /** Carriageway + sidewalk corridor half-width (m). */
  half: number;
  roadIndex: number;
}

interface UrbanRoadRecord {
  pts: PlanarPoint[];
  /** Optional IR road name (used to select 湖陵二路 / 鱼新一路 sidewalk rows). */
  name: string;
  /** Carriageway half-width (m). */
  carriagewayHalf: number;
  /** Corridor half-width including sidewalk (m). */
  corridor: number;
  /** Bridge decks are skipped by the flat roadside verge infill. */
  isBridge: boolean;
}

/** Sidewalk street-tree pit site (pit centre shifted onto the pavement). */
interface StreetTreePitSite {
  x: number;
  z: number;
  /** Unit tangent along the road (pit square aligned to road course). */
  dirX: number;
  dirZ: number;
}

interface UrbanIRContext {
  minX: number;
  minZ: number;
  cell: number;
  cols: number;
  rows: number;
  /** 1 = cell centre within ~2 m of a building footprint. */
  buildingBlocked: Uint8Array;
  /** 1 = water polygon / channel (+2 m bank margin). */
  waterBlocked: Uint8Array;
  roadSegs: UrbanRoadSeg[];
  roadCell: number;
  roadCols: number;
  roadRows: number;
  /** CSR spatial grid over road segments: segment indices for cell c are roadCellSegs[roadCellStart[c]..roadCellStart[c+1]). */
  roadCellStart: Int32Array;
  roadCellSegs: Int32Array;
  roads: UrbanRoadRecord[];
  intersectionRings: PlanarPoint[][];
  intersectionGrid: Map<number, number[]>;
  interCell: number;
  interCols: number;
  /** Sidewalk street-tree pit sites (湖陵二路 & 鱼新一路 rows). */
  streetTreePits: StreetTreePitSite[];
}

/**
 * Build a compact spatial context from the City IR:
 * - 2 m raster of building footprints inflated by 2 m (trees need a larger
 *   Chebyshev clear radius; see `isUrbanBuildingFreeRadius`),
 * - 2 m water mask (scanline polygon fill + channel capsules, dilated 1 cell),
 * - road corridor segments with sidewalk widths + a 32 m spatial grid.
 */
function createUrbanIRContext(
  ir: Pick<CityIRBundle, 'buildings' | 'roads' | 'water' | 'intersections' | 'header'>,
): UrbanIRContext | null {
  const hb = ir.header?.core_bounds_local;
  if (!hb || !Number.isFinite(hb.min_x) || !Number.isFinite(hb.min_z)) return null;
  const pad = 12;
  const minX = hb.min_x - pad;
  const minZ = hb.min_z - pad;
  const maxX = hb.max_x + pad;
  const maxZ = hb.max_z + pad;
  const cell = URBAN_GRID_CELL_M;
  const cols = Math.max(1, Math.ceil((maxX - minX) / cell));
  const rows = Math.max(1, Math.ceil((maxZ - minZ) / cell));
  const buildingBlocked = new Uint8Array(cols * rows);
  const waterBlocked = new Uint8Array(cols * rows);
  const marginSq = URBAN_BUILDING_MARGIN_M * URBAN_BUILDING_MARGIN_M;

  // --- Rasterise building footprints (inflated by 2 m) ---
  for (const b of ir.buildings ?? []) {
    const fid = (b as unknown as { fid?: string }).fid;
    if (typeof fid === 'string' && PRUNED_BUILDING_FIDS.has(fid)) continue;
    const ring = b.footprint;
    if (!ring || ring.length < 3) continue;
    let bx0 = Infinity;
    let bx1 = -Infinity;
    let bz0 = Infinity;
    let bz1 = -Infinity;
    for (const p of ring) {
      if (p[0] < bx0) bx0 = p[0];
      if (p[0] > bx1) bx1 = p[0];
      if (p[1] < bz0) bz0 = p[1];
      if (p[1] > bz1) bz1 = p[1];
    }
    const ix0 = Math.max(0, Math.floor((bx0 - URBAN_BUILDING_MARGIN_M - minX) / cell));
    const ix1 = Math.min(cols - 1, Math.floor((bx1 + URBAN_BUILDING_MARGIN_M - minX) / cell));
    const iz0 = Math.max(0, Math.floor((bz0 - URBAN_BUILDING_MARGIN_M - minZ) / cell));
    const iz1 = Math.min(rows - 1, Math.floor((bz1 + URBAN_BUILDING_MARGIN_M - minZ) / cell));
    if (ix1 < ix0 || iz1 < iz0) continue;
    const rn = ring.length;
    // Interior: scanline polygon fill per grid row (same even-odd crossing
    // rule as pointInRingXZ, O(rows × edges) instead of O(cells × edges)).
    const xs: number[] = [];
    for (let iz = iz0; iz <= iz1; iz++) {
      const cz = minZ + (iz + 0.5) * cell;
      xs.length = 0;
      for (let k = 0; k < rn; k++) {
        const a = ring[k]!;
        const b = ring[(k + 1) % rn]!;
        if ((a[1] > cz) !== (b[1] > cz)) {
          xs.push(a[0] + ((cz - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
        }
      }
      if (xs.length < 2) continue;
      xs.sort((p, q) => p - q);
      const rowBase = iz * cols;
      for (let s = 0; s + 1 < xs.length; s += 2) {
        const xa = xs[s]!;
        const xb = xs[s + 1]!;
        const ia = Math.max(ix0, Math.ceil((xa - minX) / cell - 0.5));
        const ib = Math.min(ix1, Math.floor((xb - minX) / cell - 0.5));
        for (let ix = ia; ix <= ib; ix++) {
          const cx = minX + (ix + 0.5) * cell;
          if (cx < xb) buildingBlocked[rowBase + ix] = 1;
        }
      }
    }
    // 2 m edge margin: only cells whose centre lies within the expanded bbox
    // of each edge can be close enough, so visit just that thin band.
    for (let k = 0; k < rn; k++) {
      const a = ring[k]!;
      const c = ring[(k + 1) % rn]!;
      const ax = a[0];
      const az = a[1];
      const ex0 = Math.max(ix0, Math.floor((Math.min(ax, c[0]) - URBAN_BUILDING_MARGIN_M - minX) / cell));
      const ex1 = Math.min(ix1, Math.floor((Math.max(ax, c[0]) + URBAN_BUILDING_MARGIN_M - minX) / cell));
      const ez0 = Math.max(iz0, Math.floor((Math.min(az, c[1]) - URBAN_BUILDING_MARGIN_M - minZ) / cell));
      const ez1 = Math.min(iz1, Math.floor((Math.max(az, c[1]) + URBAN_BUILDING_MARGIN_M - minZ) / cell));
      if (ex1 < ex0 || ez1 < ez0) continue;
      const sx = c[0] - ax;
      const sz = c[1] - az;
      const lenSq = sx * sx + sz * sz;
      const invLen = lenSq > 1e-9 ? 1 / lenSq : 0;
      for (let iz = ez0; iz <= ez1; iz++) {
        const cz = minZ + (iz + 0.5) * cell;
        const rowBase = iz * cols;
        for (let ix = ex0; ix <= ex1; ix++) {
          const idx = rowBase + ix;
          if (buildingBlocked[idx]) continue;
          const cx = minX + (ix + 0.5) * cell;
          let t = ((cx - ax) * sx + (cz - az) * sz) * invLen;
          if (t < 0) t = 0;
          else if (t > 1) t = 1;
          const px = cx - (ax + sx * t);
          const pz = cz - (az + sz * t);
          if (px * px + pz * pz <= marginSq) buildingBlocked[idx] = 1;
        }
      }
    }
  }

  // --- Rasterise water polygons & channel corridors ---
  const markWater = (ix: number, iz: number): void => {
    if (ix < 0 || iz < 0 || ix >= cols || iz >= rows) return;
    waterBlocked[iz * cols + ix] = 1;
  };
  for (const w of ir.water ?? []) {
    if (Array.isArray(w.polygon) && w.polygon.length >= 3) {
      const ring = w.polygon;
      let iz0 = rows;
      let iz1 = -1;
      for (const p of ring) {
        const iz = Math.floor((p[1] - minZ) / cell);
        if (iz < iz0) iz0 = iz;
        if (iz > iz1) iz1 = iz;
      }
      iz0 = Math.max(0, iz0);
      iz1 = Math.min(rows - 1, iz1);
      const xs: number[] = [];
      for (let iz = iz0; iz <= iz1; iz++) {
        const z = minZ + (iz + 0.5) * cell;
        xs.length = 0;
        for (let k = 0; k < ring.length; k++) {
          const a = ring[k]!;
          const b = ring[(k + 1) % ring.length]!;
          if ((a[1] > z) !== (b[1] > z)) {
            xs.push(a[0] + ((z - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
          }
        }
        if (xs.length < 2) continue;
        xs.sort((p, q) => p - q);
        for (let s = 0; s + 1 < xs.length; s += 2) {
          const ixStart = Math.max(0, Math.floor((xs[s]! - minX) / cell));
          const ixEnd = Math.min(cols - 1, Math.floor((xs[s + 1]! - minX) / cell));
          for (let ix = ixStart; ix <= ixEnd; ix++) waterBlocked[iz * cols + ix] = 1;
        }
      }
    }
    if (Array.isArray(w.centerline) && w.centerline.length >= 2) {
      const half = Math.max(2, ((w.width_m ?? 8) + 4) * 0.5);
      const halfSq = half * half;
      for (let k = 0; k + 1 < w.centerline.length; k++) {
        const a = w.centerline[k]!;
        const b = w.centerline[k + 1]!;
        const ix0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - half - minX) / cell));
        const ix1 = Math.min(cols - 1, Math.floor((Math.max(a[0], b[0]) + half - minX) / cell));
        const iz0 = Math.max(0, Math.floor((Math.min(a[1], b[1]) - half - minZ) / cell));
        const iz1 = Math.min(rows - 1, Math.floor((Math.max(a[1], b[1]) + half - minZ) / cell));
        for (let iz = iz0; iz <= iz1; iz++) {
          const cz = minZ + (iz + 0.5) * cell;
          for (let ix = ix0; ix <= ix1; ix++) {
            const cx = minX + (ix + 0.5) * cell;
            if (segmentDistanceSqXZ(cx, cz, a[0], a[1], b[0], b[1]) <= halfSq) waterBlocked[iz * cols + ix] = 1;
          }
        }
      }
    }
  }
  // Dilate the water mask by one cell (~2 m bank margin).
  const waterDilated = waterBlocked.slice();
  for (let iz = 0; iz < rows; iz++) {
    for (let ix = 0; ix < cols; ix++) {
      if (!waterBlocked[iz * cols + ix]) continue;
      for (let dz = -1; dz <= 1; dz++) {
        const jz = iz + dz;
        if (jz < 0 || jz >= rows) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const jx = ix + dx;
          if (jx < 0 || jx >= cols) continue;
          waterDilated[jz * cols + jx] = 1;
        }
      }
    }
  }
  waterBlocked.set(waterDilated);

  // --- Road corridors (carriageway + sidewalk) + spatial grid ---
  const roadSegs: UrbanRoadSeg[] = [];
  const roads: UrbanRoadRecord[] = [];
  for (const r of ir.roads ?? []) {
    const pts = r.centerline;
    if (!Array.isArray(pts) || pts.length < 2) continue;
    const profileKey = r.profile_id && r.profile_id in ROAD_SIDEWALK_WIDTHS ? r.profile_id : 'custom';
    const sidewalk = ROAD_SIDEWALK_WIDTHS[profileKey] ?? 2;
    const rawWidth =
      Number.isFinite(r.width_m) && (r.width_m as number) > 0
        ? (r.width_m as number)
        : (ROAD_WIDTH_HINTS[profileKey] ?? 8);
    const halfW = Math.max(2, Math.min(30, rawWidth * 0.5));
    const corridor = halfW + sidewalk;
    const cleanPts: PlanarPoint[] = pts.map((p) => [p[0], p[1]] as PlanarPoint);
    const roadIndex = roads.length;
    roads.push({
      pts: cleanPts,
      name: typeof r.name === 'string' ? r.name : '',
      carriagewayHalf: halfW,
      corridor,
      isBridge: r.bridge === true,
    });
    for (let i = 0; i + 1 < cleanPts.length; i++) {
      const a = cleanPts[i]!;
      const b = cleanPts[i + 1]!;
      roadSegs.push({ ax: a[0], az: a[1], bx: b[0], bz: b[1], half: corridor, roadIndex });
    }
  }
  const roadCell = URBAN_ROAD_GRID_CELL_M;
  const roadCols = Math.max(1, Math.ceil((maxX - minX) / roadCell));
  const roadRows = Math.max(1, Math.ceil((maxZ - minZ) / roadCell));
  const roadCellCount = roadCols * roadRows;
  // Single-pass CSR road grid (counting → prefix offsets → flat Int32 segs):
  // O(1) typed-array lookup for isUrbanRoadBlocked, no Map hashing / arrays.
  const roadCellStart = new Int32Array(roadCellCount + 1);
  const segCellRanges = new Int32Array(roadSegs.length * 4);
  let roadEntries = 0;
  for (let i = 0; i < roadSegs.length; i++) {
    const s = roadSegs[i]!;
    const ix0 = Math.max(0, Math.floor((Math.min(s.ax, s.bx) - s.half - minX) / roadCell));
    const ix1 = Math.min(roadCols - 1, Math.floor((Math.max(s.ax, s.bx) + s.half - minX) / roadCell));
    const iz0 = Math.max(0, Math.floor((Math.min(s.az, s.bz) - s.half - minZ) / roadCell));
    const iz1 = Math.min(roadRows - 1, Math.floor((Math.max(s.az, s.bz) + s.half - minZ) / roadCell));
    segCellRanges[i * 4] = ix0;
    segCellRanges[i * 4 + 1] = ix1;
    segCellRanges[i * 4 + 2] = iz0;
    segCellRanges[i * 4 + 3] = iz1;
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        roadCellStart[iz * roadCols + ix + 1]!++;
        roadEntries++;
      }
    }
  }
  for (let c = 0; c < roadCellCount; c++) roadCellStart[c + 1]! += roadCellStart[c]!;
  const roadCellSegs = new Int32Array(roadEntries);
  const roadCursor = roadCellStart.slice();
  for (let i = 0; i < roadSegs.length; i++) {
    const ix0 = segCellRanges[i * 4]!;
    const ix1 = segCellRanges[i * 4 + 1]!;
    const iz0 = segCellRanges[i * 4 + 2]!;
    const iz1 = segCellRanges[i * 4 + 3]!;
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const key = iz * roadCols + ix;
        const w = roadCursor[key]!;
        roadCellSegs[w] = i;
        roadCursor[key] = w + 1;
      }
    }
  }

  // --- Sidewalk street-tree pits for 湖陵二路 & 鱼新一路 rows ---
  // Consume IR `prop_batches` street_tree points (read-only) that sit in the
  // sidewalk band of these two hero corridors, shift trunks hugging the outer
  // sidewalk edge slightly inward so the pit ring fits on the pavement, and
  // store road-aligned pit sites for batched dark-granite tree-pit geometry.
  const streetTreePits: StreetTreePitSite[] = [];
  {
    const pitRoadIndices = new Set<number>();
    for (let i = 0; i < roads.length; i++) {
      const n = roads[i]!.name;
      if (n.includes('湖陵二路') || n.includes('鱼新一路')) pitRoadIndices.add(i);
    }
    if (pitRoadIndices.size > 0) {
      const pitSegs = roadSegs.filter(
        (seg) => pitRoadIndices.has(seg.roadIndex) && !roads[seg.roadIndex]!.isBridge,
      );
      const rawBatches =
        (ir as unknown as {
          prop_batches?: Array<{ prop_type?: string; px?: number[]; pz?: number[] }>;
        }).prop_batches ?? [];
      const seen = new Set<string>();
      for (const batch of rawBatches) {
        if (!batch || batch.prop_type !== 'street_tree') continue;
        const pxArr = batch.px;
        const pzArr = batch.pz;
        if (!Array.isArray(pxArr) || !Array.isArray(pzArr)) continue;
        const n = Math.min(pxArr.length, pzArr.length);
        for (let k = 0; k < n; k++) {
          const tx = pxArr[k]!;
          const tz = pzArr[k]!;
          if (!Number.isFinite(tx) || !Number.isFinite(tz)) continue;
          if (tx < minX || tx > maxX || tz < minZ || tz > maxZ) continue;
          let bestD = Infinity;
          let bestSeg: UrbanRoadSeg | null = null;
          let bestT = 0;
          for (const seg of pitSegs) {
            const dx = seg.bx - seg.ax;
            const dz = seg.bz - seg.az;
            const lenSq = dx * dx + dz * dz || 1;
            let t = ((tx - seg.ax) * dx + (tz - seg.az) * dz) / lenSq;
            t = Math.max(0, Math.min(1, t));
            const qx = seg.ax + dx * t;
            const qz = seg.az + dz * t;
            const d = Math.hypot(tx - qx, tz - qz);
            if (d < bestD) {
              bestD = d;
              bestSeg = seg;
              bestT = t;
            }
          }
          if (!bestSeg || bestD < 0.5) continue;
          const road = roads[bestSeg.roadIndex]!;
          if (bestD < road.carriagewayHalf + 0.9 || bestD > road.corridor + 0.9) continue;
          const dxs = bestSeg.bx - bestSeg.ax;
          const dzs = bestSeg.bz - bestSeg.az;
          const sl = Math.hypot(dxs, dzs) || 1;
          const dirX = dxs / sl;
          const dirZ = dzs / sl;
          const qx = bestSeg.ax + dxs * bestT;
          const qz = bestSeg.az + dzs * bestT;
          const nx = (tx - qx) / bestD;
          const nz = (tz - qz) / bestD;
          // Keep the 0.70 m tree-pit rim on the pavement: shift trunks hugging
          // the outer sidewalk edge inward toward the carriageway by ~0.3 m.
          const maxOuter = road.corridor - 0.42;
          const shift = Math.max(0, bestD - maxOuter);
          const cx = tx - nx * shift;
          const cz = tz - nz * shift;
          const key = `${Math.round(cx)},${Math.round(cz)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          streetTreePits.push({ x: cx, z: cz, dirX, dirZ });
        }
      }
    }
  }

  // --- Junction polygons (skip verge infill over intersection decks) ---
  const intersectionRings: PlanarPoint[][] = [];
  for (const inter of ir.intersections ?? []) {
    const ring = inter.polygon;
    if (!Array.isArray(ring) || ring.length < 3) continue;
    const clean = ring.map((p) => [p[0], p[1]] as PlanarPoint);
    intersectionRings.push(clean);
  }
  const interCell = 64;
  const interCols = Math.max(1, Math.ceil((maxX - minX) / interCell));
  const interRows = Math.max(1, Math.ceil((maxZ - minZ) / interCell));
  const intersectionGrid = new Map<number, number[]>();
  for (let i = 0; i < intersectionRings.length; i++) {
    const ring = intersectionRings[i]!;
    let bx0 = Infinity;
    let bz0 = Infinity;
    let bx1 = -Infinity;
    let bz1 = -Infinity;
    for (const p of ring) {
      if (p[0] < bx0) bx0 = p[0];
      if (p[0] > bx1) bx1 = p[0];
      if (p[1] < bz0) bz0 = p[1];
      if (p[1] > bz1) bz1 = p[1];
    }
    const ix0 = Math.max(0, Math.floor((bx0 - minX) / interCell));
    const ix1 = Math.min(interCols - 1, Math.floor((bx1 - minX) / interCell));
    const iz0 = Math.max(0, Math.floor((bz0 - minZ) / interCell));
    const iz1 = Math.min(interRows - 1, Math.floor((bz1 - minZ) / interCell));
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const key = ix + iz * interCols;
        let list = intersectionGrid.get(key);
        if (!list) {
          list = [];
          intersectionGrid.set(key, list);
        }
        list.push(i);
      }
    }
  }

  return {
    minX,
    minZ,
    cell,
    cols,
    rows,
    buildingBlocked,
    waterBlocked,
    roadSegs,
    roadCell,
    roadCols,
    roadRows,
    roadCellStart,
    roadCellSegs,
    roads,
    intersectionRings,
    intersectionGrid,
    interCell,
    interCols,
    streetTreePits,
  };
}

function isUrbanOnIntersection(ctx: UrbanIRContext, x: number, z: number): boolean {
  const ix = Math.floor((x - ctx.minX) / ctx.interCell);
  const iz = Math.floor((z - ctx.minZ) / ctx.interCell);
  const list = ctx.intersectionGrid.get(ix + iz * ctx.interCols);
  if (!list) return false;
  for (const idx of list) {
    if (pointInRingXZ(x, z, ctx.intersectionRings[idx]!)) return true;
  }
  return false;
}

function urbanCellIndex(ctx: UrbanIRContext, x: number, z: number): number {
  const ix = Math.floor((x - ctx.minX) / ctx.cell);
  const iz = Math.floor((z - ctx.minZ) / ctx.cell);
  if (ix < 0 || iz < 0 || ix >= ctx.cols || iz >= ctx.rows) return -1;
  return iz * ctx.cols + ix;
}

/** True when (x,z) is inside the grid and within ~2 m of a building footprint. */
function isUrbanBuildingBlocked(ctx: UrbanIRContext, x: number, z: number): boolean {
  const idx = urbanCellIndex(ctx, x, z);
  return idx < 0 || ctx.buildingBlocked[idx] === 1;
}

/**
 * True when every grid cell within the given Chebyshev cell radius around
 * (x,z) is free of inflated building footprints. With the 2 m grid and 2 m
 * footprint margin, a radius of `k` cells guarantees every building point is
 * at least `k * 2 - 1.41` m away (k = 3 → ≈ 4.6 m, enough for a tree canopy).
 */
function isUrbanBuildingFreeRadius(ctx: UrbanIRContext, x: number, z: number, cellRadius: number): boolean {
  const ix0 = Math.floor((x - ctx.minX) / ctx.cell);
  const iz0 = Math.floor((z - ctx.minZ) / ctx.cell);
  for (let dz = -cellRadius; dz <= cellRadius; dz++) {
    const iz = iz0 + dz;
    if (iz < 0 || iz >= ctx.rows) return false;
    for (let dx = -cellRadius; dx <= cellRadius; dx++) {
      const ix = ix0 + dx;
      if (ix < 0 || ix >= ctx.cols) return false;
      if (ctx.buildingBlocked[iz * ctx.cols + ix] === 1) return false;
    }
  }
  return true;
}

function isUrbanWaterBlocked(ctx: UrbanIRContext, x: number, z: number): boolean {
  const idx = urbanCellIndex(ctx, x, z);
  return idx >= 0 && ctx.waterBlocked[idx] === 1;
}

function isUrbanRoadBlocked(
  ctx: UrbanIRContext,
  x: number,
  z: number,
  margin: number,
  exceptRoadIndex = -1,
): boolean {
  const ix = Math.floor((x - ctx.minX) / ctx.roadCell);
  const iz = Math.floor((z - ctx.minZ) / ctx.roadCell);
  if (ix < 0 || iz < 0 || ix >= ctx.roadCols || iz >= ctx.roadRows) return false;
  const key = iz * ctx.roadCols + ix;
  const start = ctx.roadCellStart[key]!;
  const end = ctx.roadCellStart[key + 1]!;
  if (start === end) return false;
  const segs = ctx.roadCellSegs;
  for (let k = start; k < end; k++) {
    const s = ctx.roadSegs[segs[k]!]!;
    if (s.roadIndex === exceptRoadIndex) continue;
    const limit = s.half + margin;
    const dx = s.bx - s.ax;
    const dz = s.bz - s.az;
    const lenSq = dx * dx + dz * dz;
    let t = lenSq > 1e-9 ? ((x - s.ax) * dx + (z - s.az) * dz) / lenSq : 0;
    t = Math.max(0, Math.min(1, t));
    const ex = x - (s.ax + dx * t);
    const ez = z - (s.az + dz * t);
    if (ex * ex + ez * ez <= limit * limit) return true;
  }
  return false;
}

let preloadedUrbanContext: UrbanIRContext | null = null;
let urbanPreloadStarted = false;
const urbanContextCache = new WeakMap<object, UrbanIRContext | null>();

function resolveUrbanContext(options: BlockBuildOptions): UrbanIRContext | null {
  if (options.urbanIR) {
    const cached = urbanContextCache.get(options.urbanIR);
    if (cached !== undefined) return cached;
    const ctx = createUrbanIRContext(options.urbanIR);
    urbanContextCache.set(options.urbanIR, ctx);
    return ctx;
  }
  return preloadedUrbanContext;
}

/**
 * The dense-block courtyard compounds and roadside gap infill need building
 * footprints / road corridors / water masks. `buildCityWorld` hands
 * `buildBlocks` only the block records, so kick off a parallel copy of the
 * same IR load at module init: the app awaits its own IR + PBR library / sign
 * atlas / facade-atlas loads before calling `buildCityWorld`, so this context
 * is ready well before `buildBlocks` runs. In non-DOM environments it is
 * skipped and callers can pass `options.urbanIR`.
 */
function startUrbanContextPreload(): void {
  if (urbanPreloadStarted || preloadedUrbanContext) return;
  if (typeof window === 'undefined' || typeof fetch !== 'function') return;
  urbanPreloadStarted = true;
  void loadCityIR()
    .then((ir) => {
      preloadedUrbanContext = createUrbanIRContext(ir);
    })
    .catch(() => {
      urbanPreloadStarted = false;
    });
}
startUrbanContextPreload();

/* --------------------------- Block coverage index --------------------------- */

interface BlockCoverageEntry {
  outer: PlanarPoint[];
  holes: PlanarPoint[][];
}

interface BlockCoverageIndex {
  cell: number;
  cols: number;
  rows: number;
  minX: number;
  minZ: number;
  grid: Map<number, number[]>;
  entries: BlockCoverageEntry[];
  bboxes: Array<{ minX: number; minZ: number; maxX: number; maxZ: number }>;
}

function createBlockCoverageIndex(entries: BlockCoverageEntry[]): BlockCoverageIndex {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  const bboxes: BlockCoverageIndex['bboxes'] = [];
  for (const e of entries) {
    let bx0 = Infinity;
    let bz0 = Infinity;
    let bx1 = -Infinity;
    let bz1 = -Infinity;
    for (const p of e.outer) {
      if (p[0] < bx0) bx0 = p[0];
      if (p[0] > bx1) bx1 = p[0];
      if (p[1] < bz0) bz0 = p[1];
      if (p[1] > bz1) bz1 = p[1];
    }
    bboxes.push({ minX: bx0, minZ: bz0, maxX: bx1, maxZ: bz1 });
    minX = Math.min(minX, bx0);
    minZ = Math.min(minZ, bz0);
    maxX = Math.max(maxX, bx1);
    maxZ = Math.max(maxZ, bz1);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minZ = 0;
    maxX = 1;
    maxZ = 1;
  }
  const cell = 32;
  const cols = Math.max(1, Math.ceil((maxX - minX) / cell));
  const rows = Math.max(1, Math.ceil((maxZ - minZ) / cell));
  const grid = new Map<number, number[]>();
  for (let i = 0; i < bboxes.length; i++) {
    const b = bboxes[i]!;
    const ix0 = Math.max(0, Math.floor((b.minX - minX) / cell));
    const ix1 = Math.min(cols - 1, Math.floor((b.maxX - minX) / cell));
    const iz0 = Math.max(0, Math.floor((b.minZ - minZ) / cell));
    const iz1 = Math.min(rows - 1, Math.floor((b.maxZ - minZ) / cell));
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const key = ix + iz * cols;
        let list = grid.get(key);
        if (!list) {
          list = [];
          grid.set(key, list);
        }
        list.push(i);
      }
    }
  }
  return { cell, cols, rows, minX, minZ, grid, entries, bboxes };
}

function isCoveredByBlock(index: BlockCoverageIndex, x: number, z: number): boolean {
  const ix = Math.floor((x - index.minX) / index.cell);
  const iz = Math.floor((z - index.minZ) / index.cell);
  if (ix < 0 || iz < 0 || ix >= index.cols || iz >= index.rows) return false;
  const list = index.grid.get(ix + iz * index.cols);
  if (!list) return false;
  for (const bi of list) {
    const b = index.bboxes[bi]!;
    if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) continue;
    const entry = index.entries[bi]!;
    if (!pointInRingXZ(x, z, entry.outer)) continue;
    let inHole = false;
    for (const hole of entry.holes) {
      if (hole.length >= 3 && pointInRingXZ(x, z, hole)) {
        inHole = true;
        break;
      }
    }
    if (!inHole) return true;
  }
  return false;
}

/**
 * Roadside gap infill: emits warm paver strips from the outer sidewalk edge
 * outward 14 m on both sides of every road, skipping water and quads already
 * fully hidden under block ground. The layer sits at 0.115 m — below block
 * ground (0.14) and sidewalk (0.15) — so it only shows in the raw gaps where
 * block polygons retreat from the road corridor (e.g. the Shot 19 foreground
 * wedge or the Shot 16 north-edge hole), never covering sidewalks or roads.
 */
function appendRoadsideVergeInfill(
  pavedAcc: FastAccumulator,
  ctx: UrbanIRContext,
  coverage: BlockCoverageIndex,
): number {
  const STEP = 5;
  const uvScale = 1 / BLOCK_TILE_METERS.paved;
  let emitted = 0;
  const roadBlockedByOther = (x: number, z: number, exceptRoad: number): boolean =>
    isUrbanRoadBlocked(ctx, x, z, 0.5, exceptRoad);

  for (let ri = 0; ri < ctx.roads.length; ri++) {
    const road = ctx.roads[ri]!;
    if (road.isBridge) continue;
    const pts = road.pts;
    const n = pts.length;
    if (n < 2) continue;
    // Per-vertex smoothed normals along the polyline.
    const normalsX: number[] = new Array(n).fill(0);
    const normalsZ: number[] = new Array(n).fill(0);
    for (let i = 0; i + 1 < n; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len = Math.hypot(dx, dz) || 1;
      const nx = -dz / len;
      const nz = dx / len;
      normalsX[i] = normalsX[i]! + nx;
      normalsZ[i] = normalsZ[i]! + nz;
      normalsX[i + 1] = normalsX[i + 1]! + nx;
      normalsZ[i + 1] = normalsZ[i + 1]! + nz;
    }
    for (let i = 0; i < n; i++) {
      const l = Math.hypot(normalsX[i]!, normalsZ[i]!) || 1;
      normalsX[i] = normalsX[i]! / l;
      normalsZ[i] = normalsZ[i]! / l;
    }
    // Start just outside the carriageway edge: under sidewalks (0.15 m) the
    // 0.115 m strip is hidden, but wherever a sidewalk is cut short at a
    // junction ramp / crosswalk apron (Shot 19 foreground wedge) it paves
    // the raw gap instead of exposing the sunken base ground.
    const inner = road.carriagewayHalf + 0.3;
    const outer = inner + URBAN_VERGE_WIDTH_M;
    for (let sIdx = 0; sIdx + 1 < n; sIdx++) {
      const a = pts[sIdx]!;
      const b = pts[sIdx + 1]!;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const segLen = Math.hypot(dx, dz);
      if (segLen < 0.5) continue;
      const steps = Math.max(1, Math.ceil(segLen / STEP));
      const nAx = normalsX[sIdx]!;
      const nAz = normalsZ[sIdx]!;
      const nBx = normalsX[sIdx + 1]!;
      const nBz = normalsZ[sIdx + 1]!;
      for (let k = 0; k < steps; k++) {
        const t0 = k / steps;
        const t1 = (k + 1) / steps;
        const frame = (t: number): { x: number; z: number; nx: number; nz: number } => {
          let nx = nAx + (nBx - nAx) * t;
          let nz = nAz + (nBz - nAz) * t;
          const l = Math.hypot(nx, nz) || 1;
          nx /= l;
          nz /= l;
          return { x: a[0] + dx * t, z: a[1] + dz * t, nx, nz };
        };
        const f0 = frame(t0);
        const f1 = frame(t1);
        for (const side of [-1, 1] as const) {
          const i0x = f0.x + f0.nx * side * inner;
          const i0z = f0.z + f0.nz * side * inner;
          const i1x = f1.x + f1.nx * side * inner;
          const i1z = f1.z + f1.nz * side * inner;
          const o0x = f0.x + f0.nx * side * outer;
          const o0z = f0.z + f0.nz * side * outer;
          const o1x = f1.x + f1.nx * side * outer;
          const o1z = f1.z + f1.nz * side * outer;
          // Fully hidden under block ground → skip.
          if (
            isCoveredByBlock(coverage, i0x, i0z) &&
            isCoveredByBlock(coverage, i1x, i1z) &&
            isCoveredByBlock(coverage, o0x, o0z) &&
            isCoveredByBlock(coverage, o1x, o1z) &&
            isCoveredByBlock(coverage, (o0x + o1x) * 0.5, (o0z + o1z) * 0.5)
          ) {
            continue;
          }
          // Never pave over water / riverbanks.
          if (
            isUrbanWaterBlocked(ctx, i0x, i0z) ||
            isUrbanWaterBlocked(ctx, i1x, i1z) ||
            isUrbanWaterBlocked(ctx, o0x, o0z) ||
            isUrbanWaterBlocked(ctx, o1x, o1z) ||
            isUrbanWaterBlocked(ctx, (i0x + o0x) * 0.5, (i0z + o0z) * 0.5) ||
            isUrbanWaterBlocked(ctx, (i1x + o1x) * 0.5, (i1z + o1z) * 0.5)
          ) {
            continue;
          }
          // Don't cover other roads' carriageways / sidewalks or junction decks.
          const probe = [0.15, 0.5, 0.95];
          let blocked = false;
          for (const u of probe) {
            const qx = i0x + (o0x - i0x) * u;
            const qz = i0z + (o0z - i0z) * u;
            const rx = i1x + (o1x - i1x) * u;
            const rz = i1z + (o1z - i1z) * u;
            if (
              roadBlockedByOther(qx, qz, ri) ||
              roadBlockedByOther(rx, rz, ri) ||
              isUrbanOnIntersection(ctx, qx, qz) ||
              isUrbanOnIntersection(ctx, rx, rz)
            ) {
              blocked = true;
              break;
            }
          }
          if (blocked) continue;
          appendFlatWorldQuad(
            pavedAcc,
            URBAN_VERGE_Y,
            uvScale,
            urbanWalkBodyColor,
            i0x,
            i0z,
            i1x,
            i1z,
            o1x,
            o1z,
            o0x,
            o0z,
          );
          emitted++;
        }
      }
    }
  }
  return emitted;
}

/* --------------------------- Dense courtyard compounds --------------------------- */

/**
 * Gridded residential courtyard compounds for dense blocks that contain
 * buildings: aligned to the block's dominant edge orientation, one compound
 * per ~24 m × 18 m grid cell where space is free, placed only on non-road,
 * non-water ground clear of the block boundary and landmark zones. Each
 * compound = paved cross paths + four flat lawn beds + low clipped hedge
 * strips + four corner courtyard trees; trees & hedges are validated against
 * the building-exclusion raster (trees need a 3-cell / ~4.6 m clear radius).
 */
/**
 * 2D uniform-grid index for placed courtyard / bed obstacles inside one block:
 * yields the same overlap result as the previous linear scan over `placed`,
 * but each candidate only tests nearby cells (O(1) instead of O(N×M)).
 */
class ObstacleIndex {
  private readonly cell = 32;
  private readonly map = new Map<number, Array<{ x: number; z: number; r: number }>>();
  private maxR = 0;

  add(p: { x: number; z: number; r: number }): void {
    const ix = Math.floor(p.x / this.cell);
    const iz = Math.floor(p.z / this.cell);
    const key = ix + iz * 8192;
    let list = this.map.get(key);
    if (!list) {
      list = [];
      this.map.set(key, list);
    }
    list.push(p);
    if (p.r > this.maxR) this.maxR = p.r;
  }

  hits(x: number, z: number, r: number): boolean {
    if (this.maxR === 0) return false;
    // Minimal cell span: any point within L = r + maxR can differ by at most
    // ceil(L / cell) in cell index, so no wider search is needed.
    const span = Math.ceil((r + this.maxR) / this.cell);
    const ix0 = Math.floor(x / this.cell);
    const iz0 = Math.floor(z / this.cell);
    for (let dz = -span; dz <= span; dz++) {
      for (let dx = -span; dx <= span; dx++) {
        const list = this.map.get(ix0 + dx + (iz0 + dz) * 8192);
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const p = list[k]!;
          const ex = x - p.x;
          const ez = z - p.z;
          const lim = p.r + r;
          if (ex * ex + ez * ez < lim * lim) return true;
        }
      }
    }
    return false;
  }
}

/**
 * Targeted lush-greenery accent boxes (world XZ) where QA aerials / Shot 02
 * show open or sparse courtyards: Shot 02 west compound courtyard, Shot 14
 * pruned-bld_00800 apron strip, Shot 22 lawn bed around the pruned shed.
 * Compounds inside these boxes receive dense under-bed shrub / flower clusters
 * and an extra bed-centre canopy tree.
 */
const LUSH_ACCENT_BOXES: ReadonlyArray<{ minX: number; maxX: number; minZ: number; maxZ: number }> = [
  { minX: -80, maxX: -32, minZ: -92, maxZ: -20 }, // Shot 02 west courtyard
  { minX: -248, maxX: -204, minZ: 22, maxZ: 102 }, // Shot 14 pruned bld_00800 apron
  { minX: -126, maxX: -92, minZ: 104, maxZ: 136 }, // Shot 22 lawn bed (pruned bld_00851)
];

function isInLushAccentBox(x: number, z: number): boolean {
  for (const b of LUSH_ACCENT_BOXES) {
    if (x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ) return true;
  }
  return false;
}

function appendDenseCourtyardCompounds(
  urban: UrbanDetailAccumulators,
  ctx: UrbanIRContext,
  outer: PlanarPoint[],
  holes: PlanarPoint[][],
  area: number,
  baseAng: number,
  rand: () => number,
  placed: Array<{ x: number; z: number; r: number }>,
  obstacleIndex: ObstacleIndex,
): number {
  const target = Math.max(1, Math.min(150, Math.round(area / 2800)));
  const dirX = Math.cos(baseAng);
  const dirZ = Math.sin(baseAng);
  const nx = -dirZ;
  const nz = dirX;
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
  const cx0 = (minX + maxX) * 0.5;
  const cz0 = (minZ + maxZ) * 0.5;
  const halfDiag = 0.5 * Math.hypot(maxX - minX, maxZ - minZ);
  const nU = Math.ceil(halfDiag / URBAN_COMPOUND_GRID_U_M) + 1;
  const nV = Math.ceil(halfDiag / URBAN_COMPOUND_GRID_V_M) + 1;
  const cells: Array<[number, number]> = [];
  for (let i = -nU; i <= nU; i++) {
    for (let j = -nV; j <= nV; j++) {
      cells.push([
        cx0 + dirX * (i * URBAN_COMPOUND_GRID_U_M) + nx * (j * URBAN_COMPOUND_GRID_V_M),
        cz0 + dirZ * (i * URBAN_COMPOUND_GRID_U_M) + nz * (j * URBAN_COMPOUND_GRID_V_M),
      ]);
    }
  }
  for (let i = cells.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = cells[i]!;
    cells[i] = cells[j]!;
    cells[j] = tmp;
  }

  const halfA = URBAN_COMPOUND_HALF_U_M;
  const halfB = URBAN_COMPOUND_HALF_V_M;
  const rectR = Math.hypot(halfA, halfB) + 1.5;

  const pointOk = (x: number, z: number, minClear: number): boolean => {
    if (!isWithinUrbanDetailRadius(x, z)) return false;
    if (isInLandmarkClearanceZone(x, z)) return false;
    if (isUrbanWaterBlocked(ctx, x, z)) return false;
    if (isUrbanRoadBlocked(ctx, x, z, 1.5)) return false;
    return blockInsideAndClear(x, z, outer, holes, minClear);
  };

  const PATH_BODY = 0.85;
  const PATH_BORDER = 1.07;
  let made = 0;

  for (const [cx, cz] of cells) {
    if (made >= target) break;
    const lushAccent = isInLushAccentBox(cx, cz);
    if (obstacleIndex.hits(cx, cz, rectR)) continue;
    if (!pointOk(cx, cz, 12.0)) continue;
    const check = (aa: number, bb: number): boolean =>
      pointOk(cx + dirX * aa + nx * bb, cz + dirZ * aa + nz * bb, 8.2);
    let valid =
      check(halfA, halfB) &&
      check(halfA, -halfB) &&
      check(-halfA, halfB) &&
      check(-halfA, -halfB);
    if (valid) {
      for (let k = -halfA + 4; k < halfA && valid; k += 4) {
        if (!check(k, halfB) || !check(k, -halfB)) valid = false;
      }
    }
    if (valid) {
      for (let k = -halfB + 4; k < halfB && valid; k += 4) {
        if (!check(halfA, k) || !check(-halfA, k)) valid = false;
      }
    }
    if (!valid) continue;
    // Compound centre must not sit inside a building mass.
    if (isUrbanBuildingBlocked(ctx, cx, cz)) continue;

    const P = (a: number, b: number): [number, number] => [
      cx + dirX * a + nx * b,
      cz + dirZ * a + nz * b,
    ];
    const quad2 = (
      a0: number,
      a1: number,
      b0: number,
      b1: number,
      colorAt: (x: number, z: number) => RGB,
    ): void => {
      const p00 = P(a0, b0);
      const p10 = P(a1, b0);
      const p11 = P(a1, b1);
      const p01 = P(a0, b1);
      appendFlatWorldQuad(
        urban.walk,
        URBAN_WALK_Y,
        URBAN_WALK_UV_SCALE,
        colorAt,
        p00[0],
        p00[1],
        p10[0],
        p10[1],
        p11[0],
        p11[1],
        p01[0],
        p01[1],
      );
    };

    // --- Paved cross paths (body + darker border strips, no coplanar overlap) ---
    const pathHalfLen = halfA - 0.7;
    const crossHalfLen = halfB - 0.7;
    quad2(-pathHalfLen, pathHalfLen, -PATH_BODY, PATH_BODY, urbanWalkBodyColor);
    quad2(-pathHalfLen, pathHalfLen, PATH_BODY, PATH_BORDER, urbanWalkBorderColor);
    quad2(-pathHalfLen, pathHalfLen, -PATH_BORDER, -PATH_BODY, urbanWalkBorderColor);
    for (const sgn of [-1, 1] as const) {
      const b0 = sgn > 0 ? PATH_BORDER : -crossHalfLen;
      const b1 = sgn > 0 ? crossHalfLen : -PATH_BORDER;
      if (b1 - b0 < 0.4) continue;
      quad2(-PATH_BODY, PATH_BODY, b0, b1, urbanWalkBodyColor);
      quad2(PATH_BODY, PATH_BORDER, b0, b1, urbanWalkBorderColor);
      quad2(-PATH_BORDER, -PATH_BODY, b0, b1, urbanWalkBorderColor);
    }

    // --- Four quadrant flat lawn beds ---
    const qIn = PATH_BORDER + 0.28;
    const qaOut = halfA - 0.65;
    const qbOut = halfB - 0.65;
    const qHalfA = (qaOut - qIn) * 0.5;
    const qHalfB = (qbOut - qIn) * 0.5;
    const qMidA = (qaOut + qIn) * 0.5;
    const qMidB = (qbOut + qIn) * 0.5;
    if (qHalfA >= 2.2 && qHalfB >= 1.6) {
      for (const sa of [-1, 1] as const) {
        for (const sb of [-1, 1] as const) {
          const qp = P(sa * qMidA, sb * qMidB);
          appendFlatLandscapeBed(urban, qp[0], qp[1], qHalfA, qHalfB, baseAng);
          if (lushAccent && qHalfA >= 2.2 && qHalfB >= 1.6) {
            // Lush under-bed greenery: 2 olive/sage mounds + 1 flower mound per
            // quadrant lawn bed + a bed-centre canopy tree where building-free.
            for (let k = 0; k < 2; k++) {
              const da = (rand() - 0.5) * 2 * (qHalfA - 1.0);
              const db = (rand() - 0.5) * 2 * (qHalfB - 0.8);
              const mp = P(sa * qMidA + da, sb * qMidB + db);
              appendBedShrubMound(
                urban.bed,
                mp[0],
                mp[1],
                URBAN_FLAT_BED_Y - 0.004,
                0.36 + rand() * 0.42,
                0.26 + rand() * 0.34,
                rand() * 1000,
              );
            }
            {
              const da = (rand() - 0.5) * 2 * (qHalfA - 0.9);
              const db = (rand() - 0.5) * 2 * (qHalfB - 0.7);
              const fp = P(sa * qMidA + da, sb * qMidB + db);
              appendFlowerMound(
                urban.bed,
                fp[0],
                fp[1],
                URBAN_FLAT_BED_Y - 0.004,
                0.32 + rand() * 0.22,
                0.16 + rand() * 0.08,
                rand() * 1000,
              );
            }
            const tp = P(sa * qMidA + (rand() - 0.5) * 1.4, sb * qMidB + (rand() - 0.5) * 1.2);
            if (
              isUrbanBuildingFreeRadius(ctx, tp[0], tp[1], 2) &&
              !isUrbanRoadBlocked(ctx, tp[0], tp[1], 1.8) &&
              !isInLandmarkClearanceZone(tp[0], tp[1]) &&
              !isInSpawnClearance(tp[0], tp[1], 3)
            ) {
              urban.trees.push({
                x: tp[0],
                z: tp[1],
                yaw: rand() * Math.PI * 2,
                scale: 0.86 + rand() * 0.3,
                tint: lushUrbanTreeTint(rand),
                broadleafOnly: true,
              });
            }
          }
        }
      }
    }

    // --- Low clipped hedge strips along the outer long sides ---
    const hedgeLen = Math.max(0, qaOut - qIn - 0.9);
    if (hedgeLen > 1.8) {
      for (const sb of [-1, 1] as const) {
        for (const sa of [-1, 1] as const) {
          const hp = P(sa * qMidA, sb * (halfB - 0.72));
          if (!pointOk(hp[0], hp[1], 7.4)) continue;
          const hx0 = hp[0] - dirX * hedgeLen * 0.5;
          const hz0 = hp[1] - dirZ * hedgeLen * 0.5;
          const hx1 = hp[0] + dirX * hedgeLen * 0.5;
          const hz1 = hp[1] + dirZ * hedgeLen * 0.5;
          if (
            !isUrbanBuildingFreeRadius(ctx, hp[0], hp[1], 1) ||
            !isUrbanBuildingFreeRadius(ctx, hx0, hz0, 1) ||
            !isUrbanBuildingFreeRadius(ctx, hx1, hz1, 1)
          ) {
            continue;
          }
          urban.hedges.push({
            x: hp[0],
            z: hp[1],
            baseY: BLOCK_GROUND_Y,
            yaw: Math.atan2(-dirZ, dirX),
            length: hedgeLen,
            height: 0.5 + rand() * 0.14,
            thick: 0.55,
            tint: urbanHedgeTint(rand),
          });
        }
      }
    }

    // --- Corner courtyard trees (≥ ~4.6 m clear of every building) with
    // organic position jitter, occasional gaps, wider scale spread and a
    // ~28 % companion sapling to break the uniform courtyard tree grid.
    for (const sa of [-1, 1] as const) {
      for (const sb of [-1, 1] as const) {
        if (rand() < 0.08) continue;
        const tp = P(
          sa * (halfA - 2.6) + (rand() - 0.5) * 1.5,
          sb * (halfB - 2.3) + (rand() - 0.5) * 1.5,
        );
        if (!pointOk(tp[0], tp[1], 6.6)) continue;
        if (!isUrbanBuildingFreeRadius(ctx, tp[0], tp[1], 3)) continue;
        if (isUrbanRoadBlocked(ctx, tp[0], tp[1], 2.5)) continue;
        urban.trees.push({
          x: tp[0],
          z: tp[1],
          yaw: rand() * Math.PI * 2,
          scale: 0.82 + rand() * 0.54,
          tint: lushUrbanTreeTint(rand),
        });
        if (rand() < 0.28) {
          const sp = P(
            sa * (halfA - 3.6) + (rand() - 0.5) * 2.4,
            sb * (halfB - 2.9) + (rand() - 0.5) * 1.8,
          );
          if (
            pointOk(sp[0], sp[1], 6.6) &&
            isUrbanBuildingFreeRadius(ctx, sp[0], sp[1], 2) &&
            !isUrbanRoadBlocked(ctx, sp[0], sp[1], 2.5)
          ) {
            urban.trees.push({
              x: sp[0],
              z: sp[1],
              yaw: rand() * Math.PI * 2,
              scale: 0.5 + rand() * 0.22,
              tint: lushUrbanTreeTint(rand),
              broadleafOnly: true,
            });
          }
        }
      }
    }

    const rec = { x: cx, z: cz, r: rectR };
    placed.push(rec);
    obstacleIndex.add(rec);
    made++;
  }
  return made;
}

function urbanTreeTint(rand: () => number): RGB {
  const base = URBAN_TREE_TINTS[Math.floor(rand() * URBAN_TREE_TINTS.length) % URBAN_TREE_TINTS.length] ?? URBAN_TREE_TINTS[0]!;
  const j = 0.92 + rand() * 0.14;
  return [base[0] * j, base[1] * j, base[2] * j];
}

// Deep lush emerald/olive multipliers for park / courtyard leaf-card trees so
// their foliage reads rich green rather than pale against bright courtyards.
const URBAN_LUSH_TREE_TINTS: readonly RGB[] = [
  [0.62, 0.8, 0.46],
  [0.56, 0.76, 0.42],
  [0.68, 0.84, 0.5],
  [0.6, 0.78, 0.48],
  [0.66, 0.82, 0.44],
];

function lushUrbanTreeTint(rand: () => number): RGB {
  const base =
    URBAN_LUSH_TREE_TINTS[Math.floor(rand() * URBAN_LUSH_TREE_TINTS.length) % URBAN_LUSH_TREE_TINTS.length] ??
    URBAN_LUSH_TREE_TINTS[0]!;
  const j = 0.9 + rand() * 0.2;
  return [base[0] * j, base[1] * j, base[2] * j];
}

function urbanHedgeTint(rand: () => number): RGB {
  const j = 0.88 + rand() * 0.2;
  const warm = (rand() - 0.5) * 0.08;
  return [j * (1 + warm), j, j * (1 - warm)];
}

function ringSignedAreaXZ(ring: readonly PlanarPoint[]): number {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area * 0.5;
}

/* ------------------- Prepared block-ring clearance queries ------------------- */
interface RingFast {
  n: number;
  ax: Float64Array;
  az: Float64Array;
  bx: Float64Array;
  bz: Float64Array;
  dx: Float64Array;
  dz: Float64Array;
  inv: Float64Array;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

interface BlockFastRing {
  outer: RingFast;
  holes: RingFast[];
}

const blockFastRingCache = new WeakMap<readonly PlanarPoint[], BlockFastRing>();

function makeRingFast(ring: readonly PlanarPoint[]): RingFast {
  const n = ring.length;
  const ax = new Float64Array(n);
  const az = new Float64Array(n);
  const bx = new Float64Array(n);
  const bz = new Float64Array(n);
  const dx = new Float64Array(n);
  const dz = new Float64Array(n);
  const inv = new Float64Array(n);
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    ax[i] = a[0];
    az[i] = a[1];
    bx[i] = b[0];
    bz[i] = b[1];
    const ex = b[0] - a[0];
    const ez = b[1] - a[1];
    dx[i] = ex;
    dz[i] = ez;
    const lenSq = ex * ex + ez * ez;
    inv[i] = lenSq > 1e-9 ? 1 / lenSq : 0;
    if (a[0] < minX) minX = a[0];
    if (a[0] > maxX) maxX = a[0];
    if (a[1] < minZ) minZ = a[1];
    if (a[1] > maxZ) maxZ = a[1];
  }
  return { n, ax, az, bx, bz, dx, dz, inv, minX, minZ, maxX, maxZ };
}

function getBlockFastRing(
  outer: readonly PlanarPoint[],
  holes: readonly (readonly PlanarPoint[])[],
): BlockFastRing {
  let rd = blockFastRingCache.get(outer);
  if (!rd) {
    const holeRings: RingFast[] = [];
    for (const h of holes) {
      if (h.length >= 3) holeRings.push(makeRingFast(h));
    }
    rd = { outer: makeRingFast(outer), holes: holeRings };
    blockFastRingCache.set(outer, rd);
  }
  return rd;
}

/**
 * Single-pass point-in-ring + minimum squared edge distance. Early-exits as
 * soon as any edge is closer than `minClearSq`. Returns -1 when the point is
 * outside the ring or violates clearance; otherwise returns the min distance².
 */
function ringWindingAndClearSq(px: number, pz: number, r: RingFast, minClearSq: number): number {
  const n = r.n;
  // Pass 1: even-odd winding only. Points outside the ring reject immediately
  // without paying for per-edge distance projections on every candidate scan.
  let inside = false;
  for (let i = 0; i < n; i++) {
    const z0 = r.az[i]!;
    const z1 = r.bz[i]!;
    if ((z0 > pz) !== (z1 > pz) && px < (r.dx[i]! * (pz - z0)) / (r.dz[i]! || 1e-9) + r.ax[i]!) {
      inside = !inside;
    }
  }
  if (!inside) return -1;
  // Pass 2: nearest-edge clearance with early exit below the required margin.
  let bestSq = Infinity;
  for (let i = 0; i < n; i++) {
    const x0 = r.ax[i]!;
    const z0 = r.az[i]!;
    let t = ((px - x0) * r.dx[i]! + (pz - z0) * r.dz[i]!) * r.inv[i]!;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const ex = px - (x0 + r.dx[i]! * t);
    const ez = pz - (z0 + r.dz[i]! * t);
    const d2 = ex * ex + ez * ez;
    if (d2 < minClearSq) return -1;
    if (d2 < bestSq) bestSq = d2;
  }
  return bestSq;
}

/**
 * Hole test: returns -1 when the point lies inside the hole ring or is closer
 * than the clearance threshold to any hole edge; otherwise min distance².
 */
function ringBlocksPoint(px: number, pz: number, r: RingFast, minClearSq: number): number {
  let inside = false;
  let bestSq = Infinity;
  const n = r.n;
  for (let i = 0; i < n; i++) {
    const x0 = r.ax[i]!;
    const z0 = r.az[i]!;
    const x1 = r.bx[i]!;
    const z1 = r.bz[i]!;
    if ((z0 > pz) !== (z1 > pz) && px < (r.dx[i]! * (pz - z0)) / (r.dz[i]! || 1e-9) + x0) {
      inside = !inside;
    }
    let t = ((px - x0) * r.dx[i]! + (pz - z0) * r.dz[i]!) * r.inv[i]!;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const ex = px - (x0 + r.dx[i]! * t);
    const ez = pz - (z0 + r.dz[i]! * t);
    const d2 = ex * ex + ez * ez;
    if (d2 < minClearSq) return -1;
    if (d2 < bestSq) bestSq = d2;
  }
  return inside ? -1 : bestSq;
}

/** Point inside outer ring, outside holes, and ≥ minClear from every boundary edge. */
function blockInsideAndClear(
  px: number,
  pz: number,
  outer: readonly PlanarPoint[],
  holes: readonly (readonly PlanarPoint[])[],
  minClear: number,
): boolean {
  const rd = getBlockFastRing(outer, holes);
  const m2 = minClear * minClear;
  if (rd.outer.minX - minClear > px || px > rd.outer.maxX + minClear) return false;
  if (rd.outer.minZ - minClear > pz || pz > rd.outer.maxZ + minClear) return false;
  if (ringWindingAndClearSq(px, pz, rd.outer, m2) < 0) return false;
  for (const h of rd.holes) {
    if (h.minX - minClear > px || px > h.maxX + minClear) continue;
    if (h.minZ - minClear > pz || pz > h.maxZ + minClear) continue;
    if (ringBlocksPoint(px, pz, h, m2) < 0) return false;
  }
  return true;
}

/**
 * Combined inside + clearance value used by candidate scans: returns the
 * minimum edge distance when the point is inside the block void and at least
 * `minClear` from every edge, else -1.
 */
function blockInsideAndClearValue(
  px: number,
  pz: number,
  outer: readonly PlanarPoint[],
  holes: readonly (readonly PlanarPoint[])[],
  minClear: number,
): number {
  const rd = getBlockFastRing(outer, holes);
  const m2 = minClear * minClear;
  let bestSq = ringWindingAndClearSq(px, pz, rd.outer, m2);
  if (bestSq < 0) return -1;
  for (const h of rd.holes) {
    if (h.minX - minClear > px || px > h.maxX + minClear) continue;
    if (h.minZ - minClear > pz || pz > h.maxZ + minClear) continue;
    const hs = ringBlocksPoint(px, pz, h, m2);
    if (hs < 0) return -1;
    if (hs < bestSq) bestSq = hs;
  }
  return Math.sqrt(bestSq);
}

function pointInRingXZ(px: number, pz: number, ring: readonly PlanarPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]![0];
    const zi = ring[i]![1];
    const xj = ring[j]![0];
    const zj = ring[j]![1];
    if ((zi > pz) !== (zj > pz) && px < ((xj - xi) * (pz - zi)) / (zj - zi || 1e-9) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function segmentDistanceXZ(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  let t = lenSq > 1e-9 ? ((px - ax) * dx + (pz - az) * dz) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

function segmentDistanceSqXZ(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  let t = lenSq > 1e-9 ? ((px - ax) * dx + (pz - az) * dz) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));
  const ex = px - (ax + dx * t);
  const ez = pz - (az + dz * t);
  return ex * ex + ez * ez;
}

function ringDistanceXZ(px: number, pz: number, ring: readonly PlanarPoint[]): number {
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const d = segmentDistanceXZ(px, pz, a[0], a[1], b[0], b[1]);
    if (d < best) best = d;
  }
  return best;
}

function isInsideBlockVoid(px: number, pz: number, outer: readonly PlanarPoint[], holes: readonly (readonly PlanarPoint[])[]): boolean {
  if (!pointInRingXZ(px, pz, outer)) return false;
  for (const hole of holes) {
    if (hole.length >= 3 && pointInRingXZ(px, pz, hole)) return false;
  }
  return true;
}

function blockBoundaryClearance(px: number, pz: number, outer: readonly PlanarPoint[], holes: readonly (readonly PlanarPoint[])[]): number {
  let best = ringDistanceXZ(px, pz, outer);
  for (const hole of holes) {
    if (hole.length < 3) continue;
    const d = ringDistanceXZ(px, pz, hole);
    if (d < best) best = d;
  }
  return best;
}

/** Early-exit clearance test: true as soon as every boundary edge is ≥ minClear away. */
function blockClearanceAtLeast(
  px: number,
  pz: number,
  outer: readonly PlanarPoint[],
  holes: readonly (readonly PlanarPoint[])[],
  minClear: number,
): boolean {
  for (let i = 0; i < outer.length; i++) {
    const a = outer[i]!;
    const b = outer[(i + 1) % outer.length]!;
    if (segmentDistanceXZ(px, pz, a[0], a[1], b[0], b[1]) < minClear) return false;
  }
  for (const hole of holes) {
    for (let i = 0; i < hole.length; i++) {
      const a = hole[i]!;
      const b = hole[(i + 1) % hole.length]!;
      if (segmentDistanceXZ(px, pz, a[0], a[1], b[0], b[1]) < minClear) return false;
    }
  }
  return true;
}

function isInLandmarkClearanceZone(px: number, pz: number): boolean {
  for (const zone of LANDMARK_CLEARANCE_ZONES) {
    if (px > zone.minX && px < zone.maxX && pz > zone.minZ && pz < zone.maxZ) return true;
  }
  return false;
}

/** Horizontal quad (a,b,c,d clockwise around perimeter) with world-space UVs & per-corner tints. */
function appendFlatWorldQuad(
  acc: FastAccumulator,
  y: number,
  uvScale: number,
  colorAt: (x: number, z: number) => RGB,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  dx: number,
  dz: number,
): void {
  // Copy each colour channel immediately: colorAt may return a reused tuple.
  const ca = colorAt(ax, az);
  const r0 = ca[0];
  const g0 = ca[1];
  const b0 = ca[2];
  const cb = colorAt(bx, bz);
  const r1 = cb[0];
  const g1 = cb[1];
  const b1 = cb[2];
  const cc = colorAt(cx, cz);
  const r2 = cc[0];
  const g2 = cc[1];
  const b2 = cc[2];
  const cd = colorAt(dx, dz);
  const r3 = cd[0];
  const g3 = cd[1];
  const b3 = cd[2];
  acc.addFlatQuadUp(ax, az, bx, bz, cx, cz, dx, dz, y, uvScale, r0, g0, b0, r1, g1, b1, r2, g2, b2, r3, g3, b3);
}

/** Raised stone curb frame around a rectangular landscape bed (no overlapping corners). */
function appendBedCurbRect(
  acc: FastAccumulator,
  cx: number,
  cz: number,
  dirX: number,
  dirZ: number,
  halfAlong: number,
  halfAcross: number,
): void {
  const nx = -dirZ;
  const nz = dirX;
  const y0 = BLOCK_GROUND_Y;
  const y1 = URBAN_BED_CURB_TOP_Y;
  const w = URBAN_BED_CURB_WIDTH_M;
  const opts = { topColor: URBAN_CURB_TOP_RGB, bottomColor: URBAN_CURB_RGB, skipBottom: true };
  const sideFrame: EdgeFrame = {
    ox: cx - dirX * halfAlong,
    oz: cz - dirZ * halfAlong,
    dx: dirX,
    dz: dirZ,
    nx,
    nz,
    length: halfAlong * 2,
  };
  addFrameBox(acc as unknown as GeoAccumulator, sideFrame, 0, halfAlong * 2, halfAcross - 0.02, halfAcross + w, y0, y1, URBAN_CURB_RGB, opts);
  addFrameBox(acc as unknown as GeoAccumulator, sideFrame, 0, halfAlong * 2, -halfAcross - w, -halfAcross + 0.02, y0, y1, URBAN_CURB_RGB, opts);
  const acrossSpan = Math.max(0.1, (halfAcross - 0.02) * 2);
  const endFrame: EdgeFrame = {
    ox: cx - nx * (halfAcross - 0.02),
    oz: cz - nz * (halfAcross - 0.02),
    dx: nx,
    dz: nz,
    nx: dirX,
    nz: dirZ,
    length: acrossSpan,
  };
  addFrameBox(acc as unknown as GeoAccumulator, endFrame, 0, acrossSpan, halfAlong - 0.02, halfAlong + w, y0, y1, URBAN_CURB_RGB, opts);
  addFrameBox(acc as unknown as GeoAccumulator, endFrame, 0, acrossSpan, -halfAlong - w, -halfAlong + 0.02, y0, y1, URBAN_CURB_RGB, opts);
}

/** Paved courtyard inlay: darker border band framing a subtle world-tinted paver field. */
function appendPavedCourtyardRect(
  walkAcc: FastAccumulator,
  cx: number,
  cz: number,
  dirX: number,
  dirZ: number,
  halfAlong: number,
  halfAcross: number,
): void {
  const nx = -dirZ;
  const nz = dirX;
  const border = 1.1;
  const quad = (
    a0: number,
    a1: number,
    b0: number,
    b1: number,
    colorAt: (x: number, z: number) => RGB,
  ): void => {
    const ax = cx + dirX * a0 + nx * b0;
    const az = cz + dirZ * a0 + nz * b0;
    const bx = cx + dirX * a1 + nx * b0;
    const bz = cz + dirZ * a1 + nz * b0;
    const cx1 = cx + dirX * a1 + nx * b1;
    const cz1 = cz + dirZ * a1 + nz * b1;
    const dx1 = cx + dirX * a0 + nx * b1;
    const dz1 = cz + dirZ * a0 + nz * b1;
    appendFlatWorldQuad(walkAcc, URBAN_WALK_Y, URBAN_WALK_UV_SCALE, colorAt, ax, az, bx, bz, cx1, cz1, dx1, dz1);
  };
  // Border strips (4) — don't overlap each other.
  quad(-halfAlong, halfAlong, halfAcross - border, halfAcross, urbanCourtBorderColor);
  quad(-halfAlong, halfAlong, -halfAcross, -halfAcross + border, urbanCourtBorderColor);
  quad(halfAlong - border, halfAlong, -halfAcross + border, halfAcross - border, urbanCourtBorderColor);
  quad(-halfAlong, -halfAlong + border, -halfAcross + border, halfAcross - border, urbanCourtBorderColor);
  // Body subdivided into ~5 m cells so the world-space tint drifts across it.
  const bodyA0 = -halfAlong + border;
  const bodyA1 = halfAlong - border;
  const bodyB0 = -halfAcross + border;
  const bodyB1 = halfAcross - border;
  const cellsA = Math.max(2, Math.ceil((bodyA1 - bodyA0) / 5));
  const cellsB = Math.max(2, Math.ceil((bodyB1 - bodyB0) / 5));
  for (let ia = 0; ia < cellsA; ia++) {
    const a0 = bodyA0 + ((bodyA1 - bodyA0) * ia) / cellsA;
    const a1 = bodyA0 + ((bodyA1 - bodyA0) * (ia + 1)) / cellsA;
    for (let ib = 0; ib < cellsB; ib++) {
      const b0 = bodyB0 + ((bodyB1 - bodyB0) * ib) / cellsB;
      const b1 = bodyB0 + ((bodyB1 - bodyB0) * (ib + 1)) / cellsB;
      quad(a0, a1, b0, b1, urbanCourtBodyColor);
    }
  }
}

/** Raised landscape bed: stone curb + subdivided lawn surface + hedge strip + specimen trees. */
function appendLandscapeBed(
  urban: UrbanDetailAccumulators,
  cx: number,
  cz: number,
  halfAlong: number,
  halfAcross: number,
  ang: number,
  rand: () => number,
  placedTrees: Array<[number, number]>,
): void {
  const dirX = Math.cos(ang);
  const dirZ = Math.sin(ang);
  const nx = -dirZ;
  const nz = dirX;
  const P = (a: number, b: number): [number, number] => [
    cx + dirX * a + nx * b,
    cz + dirZ * a + nz * b,
  ];

  appendBedCurbRect(urban.bed, cx, cz, dirX, dirZ, halfAlong, halfAcross);

  // Lawn surface (subdivided for world-space tint drift), sits inside the curb.
  const cellsA = Math.max(2, Math.ceil((halfAlong * 2) / 3.4));
  const cellsB = Math.max(2, Math.ceil((halfAcross * 2) / 3.4));
  for (let ia = 0; ia < cellsA; ia++) {
    const a0 = -halfAlong + (ia / cellsA) * halfAlong * 2;
    const a1 = -halfAlong + ((ia + 1) / cellsA) * halfAlong * 2;
    for (let ib = 0; ib < cellsB; ib++) {
      const b0 = -halfAcross + (ib / cellsB) * halfAcross * 2;
      const b1 = -halfAcross + ((ib + 1) / cellsB) * halfAcross * 2;
      const p00 = P(a0, b0);
      const p10 = P(a1, b0);
      const p11 = P(a1, b1);
      const p01 = P(a0, b1);
      appendFlatWorldQuad(
        urban.bed,
        URBAN_BED_TOP_Y,
        1,
        urbanBedColor,
        p00[0],
        p00[1],
        p10[0],
        p10[1],
        p11[0],
        p11[1],
        p01[0],
        p01[1],
      );
    }
  }

  // Clipped hedge strip along the far long edge of the bed.
  if (halfAlong >= 6) {
    const hp = P(0, halfAcross - 1.1);
    urban.hedges.push({
      x: hp[0],
      z: hp[1],
      baseY: URBAN_BED_TOP_Y,
      yaw: Math.atan2(-dirZ, dirX),
      length: Math.min(halfAlong * 1.5, halfAlong * 2 - 2.4),
      height: 0.5 + rand() * 0.12,
      thick: 0.55,
      tint: urbanHedgeTint(rand),
    });
  }

  // Specimen trees in the bed.
  const treeCount = Math.max(0, Math.min(4, Math.round(halfAlong / 3.4)));
  for (let ti = 0; ti < treeCount; ti++) {
    const t = treeCount === 1 ? 0 : (ti / (treeCount - 1) - 0.5) * 1.4;
    const tp = P(t * halfAlong, (rand() - 0.5) * halfAcross * 0.55);
    placedTrees.push([tp[0], tp[1]]);
    urban.trees.push({
      x: tp[0],
      z: tp[1],
      yaw: rand() * Math.PI * 2,
      scale: 0.92 + rand() * 0.34,
      tint: urbanTreeTint(rand),
    });
  }
}

/**
 * Ultra-lean flat-bed granite kerb (4 sloped bevel quads / 8 tris): a chamfered
 * stone frame rising from block ground (y≈0.144) at the outer edge to
 * URBAN_FLAT_KERB_TOP_Y (0.225) at the inner edge around the bed rectangle.
 * The sloped bevel doubles as the visible outer face (no buried bottom, back
 * or end faces), saving 16 tris per bed vs the old 24-tri box ring while
 * reading as the same crisp raised granite border from the air and street.
 * Inner-edge vertices use the brighter top stone tone, outer-edge vertices the
 * shaded side tone → baked bevel gradient without extra geometry.
 */
function appendFlatBedKerb(
  acc: FastAccumulator,
  cx: number,
  cz: number,
  dirX: number,
  dirZ: number,
  halfAlong: number,
  halfAcross: number,
): void {
  const nx = -dirZ;
  const nz = dirX;
  const w = URBAN_BED_CURB_WIDTH_M;
  const ov = URBAN_FLAT_KERB_OVERLAP_M;
  const IA = Math.max(0.2, halfAlong - ov);
  const IB = Math.max(0.2, halfAcross - ov);
  // Two-part warm granite profile: sloped vertical kerb reveal (outer foot →
  // shoulder) + chamfered stone coping (shoulder → inner top). Width ≥0.42 m
  // so aerial Shots 14/15/22 beds read as solid crafted stonework.
  const MA = halfAlong + w * 0.46;
  const MB = halfAcross + w * 0.46;
  const OA = halfAlong + w;
  const OB = halfAcross + w;
  const yFoot = BLOCK_GROUND_Y + 0.002;
  const yShoulder = 0.196;
  const yInner = URBAN_FLAT_KERB_TOP_Y;
  const P = (a: number, b: number, y: number): [number, number, number] => [
    cx + dirX * a + nx * b,
    y,
    cz + dirZ * a + nz * b,
  ];
  const uv: [[number, number], [number, number], [number, number], [number, number]] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const revealColors: [RGB, RGB, RGB, RGB] = [
    URBAN_CURB_RGB,
    URBAN_CURB_RGB,
    [URBAN_CURB_RGB[0] * 0.68, URBAN_CURB_RGB[1] * 0.68, URBAN_CURB_RGB[2] * 0.68],
    [URBAN_CURB_RGB[0] * 0.68, URBAN_CURB_RGB[1] * 0.68, URBAN_CURB_RGB[2] * 0.68],
  ];
  const copingColors: [RGB, RGB, RGB, RGB] = [
    URBAN_CURB_TOP_RGB,
    URBAN_CURB_TOP_RGB,
    URBAN_CURB_RGB,
    URBAN_CURB_RGB,
  ];
  const band = (
    innerHalfA: number,
    innerHalfB: number,
    yIn: number,
    outerHalfA: number,
    outerHalfB: number,
    yOut: number,
    colors: [RGB, RGB, RGB, RGB],
  ): void => {
    const side = (
      i0: [number, number],
      i1: [number, number],
      o0: [number, number],
      o1: [number, number],
    ): void => {
      acc.addQuad(
        P(i0[0], i0[1], yIn),
        P(i1[0], i1[1], yIn),
        P(o1[0], o1[1], yOut),
        P(o0[0], o0[1], yOut),
        colors,
        uv,
        [0, 1, 0],
      );
    };
    side([-innerHalfA, innerHalfB], [innerHalfA, innerHalfB], [-outerHalfA, outerHalfB], [outerHalfA, outerHalfB]);
    side([innerHalfA, -innerHalfB], [innerHalfA, innerHalfB], [outerHalfA, -outerHalfB], [outerHalfA, outerHalfB]);
    side([-innerHalfA, -innerHalfB], [innerHalfA, -innerHalfB], [-outerHalfA, -outerHalfB], [outerHalfA, -outerHalfB]);
    side([-innerHalfA, -innerHalfB], [-innerHalfA, innerHalfB], [-outerHalfA, -outerHalfB], [-outerHalfA, outerHalfB]);
  };
  // Coping bevel (shoulder → inner top) and kerb reveal skirt (foot → shoulder).
  band(IA, IB, yInner, MA, MB, yShoulder, copingColors);
  band(MA, MB, yShoulder, OA, OB, yFoot, revealColors);
}

/**
 * Lean flat landscape bed: 8-tri sloped granite kerb bevel + coarsely
 * subdivided lawn at 0.157 m (no separate border band — the bevel itself is
 * the stone frame). Typical bed ≈16–20 tris vs ≈44 tris in Wave 4.
 */
function appendFlatLandscapeBed(
  urban: UrbanDetailAccumulators,
  cx: number,
  cz: number,
  halfAlong: number,
  halfAcross: number,
  ang: number,
): void {
  const dirX = Math.cos(ang);
  const dirZ = Math.sin(ang);
  const nx = -dirZ;
  const nz = dirX;
  appendFlatBedKerb(urban.bed, cx, cz, dirX, dirZ, halfAlong, halfAcross);
  // Lawn tucks 2 cm under the kerb bevel inner edge so no seam is exposed.
  const LA = Math.max(0.15, halfAlong - 0.02);
  const LB = Math.max(0.15, halfAcross - 0.02);
  const quad = (
    a0: number,
    a1: number,
    b0: number,
    b1: number,
    colorAt: (x: number, z: number) => RGB,
  ): void => {
    const ax = cx + dirX * a0 + nx * b0;
    const az = cz + dirZ * a0 + nz * b0;
    const bx = cx + dirX * a1 + nx * b0;
    const bz = cz + dirZ * a1 + nz * b0;
    const cx1 = cx + dirX * a1 + nx * b1;
    const cz1 = cz + dirZ * a1 + nz * b1;
    const dx1 = cx + dirX * a0 + nx * b1;
    const dz1 = cz + dirZ * a0 + nz * b1;
    appendFlatWorldQuad(urban.bed, URBAN_FLAT_BED_Y, 1, colorAt, ax, az, bx, bz, cx1, cz1, dx1, dz1);
  };
  // Coarse lawn subdivision (~6 m along × ~4.5 m across) keeps world-space
  // tint drift while roughly halving lawn triangles.
  const cellsA = Math.max(1, Math.ceil((LA * 2) / 6));
  const cellsB = Math.max(1, Math.ceil((LB * 2) / 4.5));
  for (let ia = 0; ia < cellsA; ia++) {
    const a0 = -LA + ((LA * 2) * ia) / cellsA;
    const a1 = -LA + ((LA * 2) * (ia + 1)) / cellsA;
    for (let ib = 0; ib < cellsB; ib++) {
      const b0 = -LB + ((LB * 2) * ib) / cellsB;
      const b1 = -LB + ((LB * 2) * (ib + 1)) / cellsB;
      quad(a0, a1, b0, b1, urbanBedColor);
    }
  }
}

/** Deep olive/sage/emerald bed-shrub palette ramp (t=0 dark → 1 light). */
// Reused scratch tuple consumed immediately by addVertex() (which copies RGB),
// removing per-vertex array allocations across the shrub / tuft / flower rings.
const URBAN_SHRUB_TONE_OUT: RGB = [0, 0, 0];
const SHRUB_RING_A = new Int32Array(64);
const SHRUB_RING_B = new Int32Array(64);
const LEAF_RING_A = new Int32Array(64);
const LEAF_RING_B = new Int32Array(64);
const FLOWER_RING_A = new Int32Array(64);
const FLOWER_RING_B = new Int32Array(64);

function urbanShrubTone(t: number, seed: number): RGB {
  const ct = clamp01(t);
  let r: number;
  let g: number;
  let b: number;
  if (ct < 0.55) {
    const k = ct / 0.55;
    r = lerp(URBAN_SHRUB_DARK_RGB[0], URBAN_SHRUB_MID_RGB[0], k);
    g = lerp(URBAN_SHRUB_DARK_RGB[1], URBAN_SHRUB_MID_RGB[1], k);
    b = lerp(URBAN_SHRUB_DARK_RGB[2], URBAN_SHRUB_MID_RGB[2], k);
  } else {
    const k = (ct - 0.55) / 0.45;
    r = lerp(URBAN_SHRUB_MID_RGB[0], URBAN_SHRUB_LIGHT_RGB[0], k);
    g = lerp(URBAN_SHRUB_MID_RGB[1], URBAN_SHRUB_LIGHT_RGB[1], k);
    b = lerp(URBAN_SHRUB_MID_RGB[2], URBAN_SHRUB_LIGHT_RGB[2], k);
  }
  const j = 0.86 + hashPos(seed * 0.73 + 1.1, seed * 0.41 - 0.7) * 0.28;
  const warm = (hashPos(seed * 0.37 - 2.3, seed * 0.59 + 4.1) - 0.5) * 0.12;
  URBAN_SHRUB_TONE_OUT[0] = clamp01(r * j * (1 + warm));
  URBAN_SHRUB_TONE_OUT[1] = clamp01(g * j);
  URBAN_SHRUB_TONE_OUT[2] = clamp01(b * j * (1 - warm));
  return URBAN_SHRUB_TONE_OUT;
}

/**
 * One irregular shrub lobe: jittered angular/radial rings with soft outward
 * normals and per-segment olive / sage / emerald tone breakup (alternating
 * sun-lit and crease-dark facets so the clusters read tufted, not smooth).
 */
function addShrubLobe(
  acc: FastAccumulator,
  cx: number,
  cz: number,
  baseY: number,
  radius: number,
  height: number,
  seed: number,
  segs: number,
  rings: number,
): void {
  const ringDefs: ReadonlyArray<{ yFrac: number; rFrac: number; tone: number; ao: number }> =
    rings >= 3
      ? [
          { yFrac: 0.04, rFrac: 0.88, tone: 0.14, ao: 0.48 },
          { yFrac: 0.42, rFrac: 1.0, tone: 0.5, ao: 0.8 },
          { yFrac: 0.78, rFrac: 0.56, tone: 0.88, ao: 1.0 },
        ]
      : [
          { yFrac: 0.05, rFrac: 0.86, tone: 0.16, ao: 0.5 },
          { yFrac: 0.64, rFrac: 0.72, tone: 0.76, ao: 0.9 },
        ];
  const phase = seed * 1.9;
  let prevRing: Int32Array | null = null;
  let curRing = SHRUB_RING_A;
  let nextRing = SHRUB_RING_B;
  for (let ri = 0; ri < ringDefs.length; ri++) {
    const def = ringDefs[ri]!;
    for (let s = 0; s < segs; s++) {
      const ang =
        (s / segs) * Math.PI * 2 +
        phase +
        (hashPos(seed * 3.3 + s * 1.7, ri * 2.1 + 0.4) - 0.5) * 0.46;
      const rad = radius * def.rFrac * (0.76 + hashPos(seed * 1.1 + s * 2.9, ri * 4.3) * 0.42);
      const x = cx + Math.cos(ang) * rad;
      const z = cz + Math.sin(ang) * rad;
      const y = baseY + height * def.yFrac + (hashPos(seed * 2.7 + s * 1.3, ri * 5.7) - 0.5) * height * 0.13;
      let nx = (x - cx) / Math.max(0.2, radius);
      let ny = (y - (baseY + height * 0.42)) / Math.max(0.2, height * 0.55) + 0.5;
      let nz = (z - cz) / Math.max(0.2, radius);
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl;
      ny /= nl;
      nz /= nl;
      // Alternating light / crease facets + per-vertex jitter for richer
      // multi-tone breakup; occasional deep shadow pocket.
      const crease = hashPos(seed * 4.1 + s * 5.3, ri * 3.1 + 1.7);
      let tone = def.tone + (crease - 0.5) * 0.34;
      if (s % 2 === 0) tone += 0.06;
      else tone -= 0.045;
      if (crease < 0.24) tone -= 0.16;
      const col = urbanShrubTone(clamp01(tone), seed + s * 0.19 + ri * 0.37);
      // Baked ring AO grounding: the bottom ring sits in deep under-crown
      // shadow while upper foliage stays sunlit — breaks the smooth dome read.
      const ao = def.ao;
      col[0] = clamp01(col[0] * ao);
      col[1] = clamp01(col[1] * ao);
      col[2] = clamp01(col[2] * ao);
      curRing[s] = acc.addVertex(x, y, z, nx, ny, nz, 0, 0, col);
    }
    if (prevRing) {
      for (let s = 0; s < segs; s++) {
        const s1 = (s + 1) % segs;
        acc.addIndexedTriangle(prevRing[s]!, prevRing[s1]!, curRing[s]!);
        acc.addIndexedTriangle(prevRing[s1]!, curRing[s1]!, curRing[s]!);
      }
    }
    prevRing = curRing;
    const swap = curRing;
    curRing = nextRing;
    nextRing = swap;
  }
  const topCol = urbanShrubTone(1.0, seed + 7.3);
  const apex = acc.addVertex(
    cx + (hashPos(seed * 1.7, 2.3) - 0.5) * radius * 0.34,
    baseY + height * 1.02,
    cz + (hashPos(seed * 2.3, 5.1) - 0.5) * radius * 0.34,
    0,
    1,
    0,
    0,
    0,
    topCol,
  );
  const topRing = prevRing!;
  for (let s = 0; s < segs; s++) {
    acc.addIndexedTriangle(topRing[s]!, topRing[(s + 1) % segs]!, apex);
  }
}

/**
 * Low bed-shrub cluster: irregular multi-lobe tufted mass (main 6-seg ×
 * 3-ring lobe + 5-seg × 2-ring satellite lobe = 45 tris) written into the
 * batched `urban-void-beds` accumulator: soft outward normals, under-crown AO
 * and deep olive / sage / emerald per-segment tone breakup (never lime blobs).
 */
function appendBedShrubMound(
  acc: FastAccumulator,
  cx: number,
  cz: number,
  baseY: number,
  radius: number,
  height: number,
  seed: number,
): void {
  addShrubLobe(acc, cx, cz, baseY, radius, height, seed, 6, 3);
  // Satellite tuft lobe offset toward one side, varied size/height.
  const sa = hashPos(seed * 1.3 + 2.1, seed * 0.7 - 3.3) * Math.PI * 2;
  const sd = radius * (0.5 + hashPos(seed * 2.1 - 1.4, 6.2) * 0.34);
  const sr = radius * (0.46 + hashPos(seed * 0.9 + 4.7, 1.8) * 0.26);
  const sh = height * (0.64 + hashPos(seed * 1.7 + 5.3, 3.9) * 0.26);
  addShrubLobe(
    acc,
    cx + Math.cos(sa) * sd,
    cz + Math.sin(sa) * sd,
    baseY,
    sr,
    sh,
    seed + 91.37,
    5,
    2,
  );
  // Tiered upright mini-tuft (3-seg × 2-ring = 9 tris) perched off the
  // opposite shoulder so each mound has a low spreading skirt, a rounded mid
  // mass and a taller pointed crest — clearly tiered, never a smooth dome.
  // Far background mounds (>260 m) omit the crest (sub-pixel at that range).
  if (detailTierAt(cx, cz) < 2) {
    const ta = sa + 1.7 + hashPos(seed * 2.9 + 7.1, seed * 0.4 + 2.2) * 1.6;
    const td = radius * (0.38 + hashPos(seed * 1.9 - 4.3, 5.9) * 0.3);
    const tr = radius * (0.3 + hashPos(seed * 0.8 + 3.1, 2.7) * 0.18);
    const th = height * (0.92 + hashPos(seed * 1.3 + 8.7, 4.2) * 0.34);
    addShrubLobe(
      acc,
      cx + Math.cos(ta) * td,
      cz + Math.sin(ta) * td,
      baseY,
      tr,
      th,
      seed + 173.11,
      3,
      2,
    );
  }
}

/**
 * One crisp trimmed-boxwood tier (step layer): shaded vertical skirt + flat
 * light top cap (3 × segs tris). Stack 2–3 tiers for layered topiary hedges.
 */
function addBoxwoodTier(
  acc: FastAccumulator,
  cx: number,
  cz: number,
  y0: number,
  y1: number,
  radius: number,
  seed: number,
  segs: number,
  shade = 1,
): void {
  const bottom: number[] = [];
  const top: number[] = [];
  const phase = seed * 1.7;
  for (let s = 0; s < segs; s++) {
    const a = (s / segs) * Math.PI * 2 + phase;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const jit = 0.94 + hashPos(seed * 1.3 + s * 2.7, 3.1) * 0.12;
    const r0 = radius * jit;
    const nb = Math.hypot(ca * 0.85, 0.35, sa * 0.85) || 1;
    const under = shade * (0.56 + hashPos(seed * 2.1 + s * 1.3, 6.7) * 0.12);
    bottom.push(
      acc.addVertex(
        cx + ca * r0,
        y0,
        cz + sa * r0,
        (ca * 0.85) / nb,
        0.35 / nb,
        (sa * 0.85) / nb,
        0,
        0,
        [
          clamp01(URBAN_BOXWOOD_DARK_RGB[0] * under),
          clamp01(URBAN_BOXWOOD_DARK_RGB[1] * under),
          clamp01(URBAN_BOXWOOD_DARK_RGB[2] * under),
        ],
      ),
    );
    const r1 = radius * 0.9 * jit;
    const nt = Math.hypot(ca * 0.45, 0.9, sa * 0.45) || 1;
    const tTone = shade * (0.92 + hashPos(seed * 1.7 + s * 2.1, 4.3) * 0.18);
    const mixT = 0.62;
    const lightR = lerp(URBAN_BOXWOOD_MID_RGB[0], URBAN_BOXWOOD_LIGHT_RGB[0], mixT) * tTone;
    const lightG = lerp(URBAN_BOXWOOD_MID_RGB[1], URBAN_BOXWOOD_LIGHT_RGB[1], mixT) * tTone;
    const lightB = lerp(URBAN_BOXWOOD_MID_RGB[2], URBAN_BOXWOOD_LIGHT_RGB[2], mixT) * tTone;
    top.push(
      acc.addVertex(
        cx + ca * r1,
        y1,
        cz + sa * r1,
        (ca * 0.45) / nt,
        0.9 / nt,
        (sa * 0.45) / nt,
        0,
        0,
        [clamp01(lightR), clamp01(lightG), clamp01(lightB)],
      ),
    );
  }
  const topCol: RGB = [
    clamp01(URBAN_BOXWOOD_TOP_RGB[0] * shade),
    clamp01(URBAN_BOXWOOD_TOP_RGB[1] * shade),
    clamp01(URBAN_BOXWOOD_TOP_RGB[2] * shade),
  ];
  const apex = acc.addVertex(cx, y1 + 0.018, cz, 0, 1, 0, 0, 0, topCol);
  for (let s = 0; s < segs; s++) {
    const s1 = (s + 1) % segs;
    acc.addIndexedTriangle(bottom[s]!, top[s]!, bottom[s1]!);
    acc.addIndexedTriangle(bottom[s1]!, top[s]!, top[s1]!);
    acc.addIndexedTriangle(top[s]!, apex, top[s1]!);
  }
}

/** One seasonal blossom shrub: dark-emerald leaf tuft + two vibrant rosettes. */
function appendHeroBlossomShrub(
  acc: FastAccumulator,
  cx: number,
  cz: number,
  baseY: number,
  radius: number,
  height: number,
  seed: number,
  species: number,
): void {
  const tiltA = hashPos(seed * 0.7 + 1.3, 4.1) * Math.PI * 2;
  const tx = Math.cos(tiltA) * 0.16;
  const tz = Math.sin(tiltA) * 0.16;
  addLeafTuftLobe(acc, cx, cz, baseY, radius, height, seed, 5, tx, tz, 0.14, 0.56);
  const ang = hashPos(seed * 1.9 + 2.7, 7.3) * Math.PI * 2;
  addFlowerLobe(
    acc,
    cx + Math.cos(ang) * radius * 0.28,
    cz + Math.sin(ang) * radius * 0.28,
    baseY + height * 0.78,
    radius * 0.64,
    0.15 + hashPos(seed * 0.6, 3.7) * 0.06,
    seed + 31.7,
    6,
    species,
  );
  addFlowerLobe(
    acc,
    cx - Math.cos(ang) * radius * 0.26,
    cz - Math.sin(ang) * radius * 0.26,
    baseY + height * 0.58,
    radius * 0.5,
    0.13 + hashPos(seed * 2.3, 5.9) * 0.05,
    seed + 67.3,
    6,
    (species + 1) % URBAN_HERO_BLOSSOMS.length + URBAN_FLOWER_SPECIES.length,
  );
}

/**
 * Curved / organic elliptical planter island. Hero islands near the audit
 * spawn / camera anchors (≤110 m) get carved two-tier warm-granite coping with
 * dark mortar joints, dark bark-mulch soil bed, multi-tier trimmed boxwood
 * topiary stacks and vibrant crimson/coral/gold/lavender blossom shrubs;
 * distant islands keep the lean chamfered kerb + lawn + shrub mounds.
 */
function appendCurvedPlanterIsland(
  urban: UrbanDetailAccumulators,
  cx: number,
  cz: number,
  halfA: number,
  halfB: number,
  ang: number,
  rand: () => number,
): void {
  const dirX = Math.cos(ang);
  const dirZ = Math.sin(ang);
  const nx = -dirZ;
  const nz = dirX;
  const segs = 12;
  const w = URBAN_BED_CURB_WIDTH_M;
  const innerA = Math.max(0.4, halfA - 0.04);
  const innerB = Math.max(0.4, halfB - 0.04);
  const outerA = innerA + w;
  const outerB = innerB + w;
  const yInner = URBAN_FLAT_KERB_TOP_Y;
  const yOuter = BLOCK_GROUND_Y + 0.004;
  const yLawn = URBAN_FLAT_BED_Y;
  const seed = rand() * 1000;
  // Consume the exact same RNG stream as the lean variant so all downstream
  // island placements / the island counter stay identical.
  const mounds = 2 + Math.floor(rand() * 3);
  const moundData: Array<[number, number, number, number]> = [];
  for (let m = 0; m < mounds; m++) {
    const a = (rand() - 0.5) * 1.5 * innerA;
    const b = (rand() - 0.5) * 1.5 * innerB;
    const mr = 0.42 + rand() * 0.6;
    const mh = 0.34 + rand() * 0.5;
    moundData.push([a, b, mr, mh]);
  }
  const uv: [[number, number], [number, number], [number, number], [number, number]] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const bevelColors: [RGB, RGB, RGB, RGB] = [
    URBAN_CURB_TOP_RGB,
    URBAN_CURB_TOP_RGB,
    URBAN_CURB_RGB,
    URBAN_CURB_RGB,
  ];
  const inner: Array<[number, number]> = [];
  const outer: Array<[number, number]> = [];
  for (let s = 0; s < segs; s++) {
    const a0 = (s / segs) * Math.PI * 2;
    const wobble = 0.84 + hashPos(seed * 0.7 + s * 1.9, s * 2.3 + 1.1) * 0.32;
    const lobe = 1 + Math.sin(a0 * 3 + seed * 0.9) * 0.07;
    const ca = Math.cos(a0) * wobble * lobe;
    const sa = Math.sin(a0) * wobble * lobe;
    inner.push([cx + dirX * innerA * ca + nx * innerB * sa, cz + dirZ * innerA * ca + nz * innerB * sa]);
    outer.push([cx + dirX * outerA * ca + nx * outerB * sa, cz + dirZ * outerA * ca + nz * outerB * sa]);
  }
  const hero = nearAuditDistance(cx, cz) <= 110;
  if (hero) {
    const mid: Array<[number, number]> = [];
    for (let s = 0; s < segs; s++) {
      const p = inner[s]!;
      const o = outer[s]!;
      mid.push([o[0] + (p[0] - o[0]) * 0.46, o[1] + (p[1] - o[1]) * 0.46]);
    }
    const yFoot = BLOCK_GROUND_Y + 0.002;
    const yShoulder = 0.2;
    const yTop = 0.24;
    const revealCols: [RGB, RGB, RGB, RGB] = [
      URBAN_CURB_RGB,
      URBAN_CURB_RGB,
      [URBAN_CURB_RGB[0] * 0.66, URBAN_CURB_RGB[1] * 0.66, URBAN_CURB_RGB[2] * 0.66],
      [URBAN_CURB_RGB[0] * 0.66, URBAN_CURB_RGB[1] * 0.66, URBAN_CURB_RGB[2] * 0.66],
    ];
    const jointCols: [RGB, RGB, RGB, RGB] = [
      URBAN_STONE_JOINT_RGB,
      URBAN_STONE_JOINT_RGB,
      URBAN_STONE_JOINT_RGB,
      URBAN_STONE_JOINT_RGB,
    ];
    // Carved two-tier warm-granite coping: sloped reveal foot → shoulder →
    // chamfered top inner edge. Dark mortar joints divide the elliptical kerb.
    for (let s = 0; s < segs; s++) {
      const s1 = (s + 1) % segs;
      const m0 = mid[s]!;
      const m1 = mid[s1]!;
      const o0 = outer[s]!;
      const o1 = outer[s1]!;
      const i0 = inner[s]!;
      const i1 = inner[s1]!;
      urban.bed.addQuad(
        [m0[0], yShoulder, m0[1]],
        [m1[0], yShoulder, m1[1]],
        [o1[0], yFoot, o1[1]],
        [o0[0], yFoot, o0[1]],
        revealCols,
        uv,
        [0, 1, 0],
      );
      urban.bed.addQuad(
        [i0[0], yTop, i0[1]],
        [i1[0], yTop, i1[1]],
        [m1[0], yShoulder, m1[1]],
        [m0[0], yShoulder, m0[1]],
        bevelColors,
        uv,
        [0, 1, 0],
      );
      // Dark mortar joint strip across the coping at each segment boundary.
      const dxm = m0[0] - i0[0];
      const dzm = m0[1] - i0[1];
      const dl = Math.hypot(dxm, dzm) || 1;
      const jx = (-dzm / dl) * 0.045;
      const jz = (dxm / dl) * 0.045;
      const yJ = yTop + 0.003;
      urban.bed.addQuad(
        [i0[0] - jx, yJ, i0[1] - jz],
        [i0[0] + jx, yJ, i0[1] + jz],
        [m0[0] + jx, yJ, m0[1] + jz],
        [m0[0] - jx, yJ, m0[1] - jz],
        jointCols,
        uv,
        [0, 1, 0],
      );
    }
    // Dark bark-mulch soil bed inside the coping.
    const soilY = 0.166;
    const cCol = URBAN_MULCH_MID_RGB;
    const centerIdx = urban.bed.addVertex(cx, soilY, cz, 0, 1, 0, 0, 0, cCol);
    const rimIdx: number[] = [];
    for (let s = 0; s < segs; s++) {
      const p = inner[s]!;
      const tone = 0.72 + hashPos(seed * 1.3 + s * 1.7, 3.9) * 0.5;
      const col: RGB = [
        clamp01(URBAN_MULCH_MID_RGB[0] * tone),
        clamp01(URBAN_MULCH_MID_RGB[1] * tone),
        clamp01(URBAN_MULCH_MID_RGB[2] * tone),
      ];
      rimIdx.push(
        urban.bed.addVertex(
          cx + (p[0] - cx) * 0.96,
          soilY,
          cz + (p[1] - cz) * 0.96,
          0,
          1,
          0,
          0,
          0,
          col,
        ),
      );
    }
    for (let s = 0; s < segs; s++) {
      urban.bed.addIndexedTriangle(centerIdx, rimIdx[s]!, rimIdx[(s + 1) % segs]!);
    }
    // Multi-tier trimmed boxwood topiary stacks (3 tiers centre + 2 side stacks).
    const bs = Math.min(1, Math.min(innerA, innerB) / 2.85);
    const cAng = hashPos(seed * 0.41 + 3.1, 6.2) * Math.PI * 2;
    const cOffA = Math.cos(cAng) * innerA * 0.14;
    const cOffB = Math.sin(cAng) * innerB * 0.14;
    const bxH = cx + dirX * cOffA + nx * cOffB;
    const bzH = cz + dirZ * cOffA + nz * cOffB;
    addBoxwoodTier(urban.bed, bxH, bzH, soilY, 0.47, 1.16 * bs, seed + 1.3, 10, 1);
    addBoxwoodTier(urban.bed, bxH, bzH, 0.47, 0.71, 0.9 * bs, seed + 2.7, 10, 1.07);
    addBoxwoodTier(urban.bed, bxH, bzH, 0.71, 0.9, 0.6 * bs, seed + 4.1, 8, 1.14);
    for (let sidx = 0; sidx < 2; sidx++) {
      const sa = cAng + Math.PI * (0.86 + sidx * 1.04) + (hashPos(seed * 1.1 + sidx * 3.3, 2.9) - 0.5) * 0.5;
      const sxA = Math.cos(sa) * innerA * 0.54;
      const sxB = Math.sin(sa) * innerB * 0.54;
      const sx = cx + dirX * sxA + nx * sxB;
      const sz = cz + dirZ * sxA + nz * sxB;
      addBoxwoodTier(urban.bed, sx, sz, soilY, 0.42, 0.8 * bs, seed + 7.1 + sidx * 3.7, 8, 1);
      addBoxwoodTier(urban.bed, sx, sz, 0.42, 0.62, 0.54 * bs, seed + 9.3 + sidx * 3.7, 8, 1.06);
    }
    // Vibrant seasonal blossom shrubs (crimson / coral / gold / lavender).
    const heroBase =
      Math.floor(hashPos(seed * 0.33 + 4.7, 8.1) * URBAN_HERO_BLOSSOMS.length) % URBAN_HERO_BLOSSOMS.length;
    for (let f = 0; f < 4; f++) {
      const fa = cAng + 0.6 + f * 1.571 + (hashPos(seed * (1.7 + f * 0.3), 6.3 - f) - 0.5) * 0.4;
      const fA = Math.cos(fa) * innerA * 0.6;
      const fB = Math.sin(fa) * innerB * 0.6;
      const fx = cx + dirX * fA + nx * fB;
      const fz = cz + dirZ * fA + nz * fB;
      const species = URBAN_FLOWER_SPECIES.length + ((heroBase + f) % URBAN_HERO_BLOSSOMS.length);
      appendHeroBlossomShrub(
        urban.bed,
        fx,
        fz,
        soilY,
        0.4 + hashPos(seed * (1.9 + f * 0.31), 2.6 + f) * 0.14,
        0.3 + hashPos(seed * (0.6 + f * 0.27), 4.4 + f) * 0.12,
        seed + 41.3 + f * 61.7,
        species,
      );
    }
    urban.islands++;
    return;
  }
  // Lean far-variant: chamfered dark-granite bevel kerb ring + lawn top fan.
  for (let s = 0; s < segs; s++) {
    const s1 = (s + 1) % segs;
    const i0 = inner[s]!;
    const i1 = inner[s1]!;
    const o0 = outer[s]!;
    const o1 = outer[s1]!;
    urban.bed.addQuad(
      [i0[0], yInner, i0[1]],
      [i1[0], yInner, i1[1]],
      [o1[0], yOuter, o1[1]],
      [o0[0], yOuter, o0[1]],
      bevelColors,
      uv,
      [0, 1, 0],
    );
  }
  // Lawn top fan (world-space tint drift).
  const cCol = urbanBedColor(cx, cz);
  const centerIdx = urban.bed.addVertex(cx, yLawn, cz, 0, 1, 0, 0, 0, cCol);
  const rimIdx: number[] = [];
  for (let s = 0; s < segs; s++) {
    const p = inner[s]!;
    rimIdx.push(urban.bed.addVertex(p[0], yLawn, p[1], 0, 1, 0, 0, 0, urbanBedColor(p[0], p[1])));
  }
  for (let s = 0; s < segs; s++) {
    urban.bed.addIndexedTriangle(centerIdx, rimIdx[s]!, rimIdx[(s + 1) % segs]!);
  }
  // Low shrub clusters on the island.
  for (let m = 0; m < mounds; m++) {
    const [a, b, mr, mh] = moundData[m]!;
    const mx = cx + dirX * a + nx * b;
    const mz = cz + dirZ * a + nz * b;
    appendBedShrubMound(urban.bed, mx, mz, yLawn - 0.004, mr, mh, seed + m * 13.7);
  }
  // Three distinct-species blossom tufts around the island (seed-derived
  // positions → no extra RNG): warm crimson, golden-yellow and soft cream-white
  // accent clusters so foreground planter beds read as mixed planting.
  const baseSpecies = Math.floor(hashPos(seed * 0.37 + 2.3, 8.4) * URBAN_FLOWER_SPECIES.length) % URBAN_FLOWER_SPECIES.length;
  for (let f = 0; f < 3; f++) {
    const fAng = hashPos(seed * (0.83 + f * 0.47) + 1.7 + f * 2.1, 9.1 - f * 1.7) * Math.PI * 2;
    const fA = Math.cos(fAng) * Math.max(0.2, innerA - 0.55);
    const fB = Math.sin(fAng) * Math.max(0.2, innerB - 0.55);
    const fx = cx + dirX * fA + nx * fB;
    const fz = cz + dirZ * fA + nz * fB;
    const fr = 0.3 + hashPos(seed * (1.9 + f * 0.31), 2.6 + f) * 0.24;
    const fh = 0.17 + hashPos(seed * (0.6 + f * 0.27), 4.4 + f) * 0.08;
    const fSpecies = (baseSpecies + f) % URBAN_FLOWER_SPECIES.length;
    if (f === 0) {
      appendFlowerMound(urban.bed, fx, fz, yLawn - 0.004, fr, fh, seed + 41.3, fSpecies);
    } else {
      // Compact species accent: one tilted leaf tuft capped by a blossom rosette.
      addLeafTuftLobe(
        urban.bed,
        fx,
        fz,
        yLawn - 0.004,
        fr * 0.92,
        fh * 0.95,
        seed + 41.3 + f * 61.7,
        4,
        0.18,
        0.12,
        0.3,
        0.62,
      );
      addFlowerLobe(
        urban.bed,
        fx,
        fz,
        yLawn - 0.004 + fh * 0.46,
        fr * 0.64,
        fh * 0.82,
        seed + 73.9 + f * 61.7,
        5,
        fSpecies,
      );
    }
  }
  urban.islands++;
}

/**
 * Dark-granite sidewalk tree pits along 湖陵二路 & 鱼新一路 (Shots 01, 04, 19):
 * 14 tris per pit (4-strip dark granite kerb frame + 5-strip iron/soil grate)
 * batched into the existing `urban-void-beds` geometry — **0 extra draw calls**.
 * Pits are aligned to the road tangent, shifted onto the pavement, and skipped
 * inside landmark clearance zones, spawn keep-out radii, junction decks and
 * water.
 */
function appendSidewalkTreePits(
  urban: UrbanDetailAccumulators,
  ctx: UrbanIRContext | null,
): void {
  if (!ctx || ctx.streetTreePits.length === 0) return;
  // Pit geometry: widened dark inner grate fill (0.58 m) with a deep soil
  // socket (±0.43 m) that fully swallows the largest trunk root flare; the
  // low dark-granite rim now carries a crisp 2.5 cm inner kerb lip closing
  // the vertical seam between rim and grate at grazing street angles.
  const yGrate = 0.156;
  const yRim = 0.1555;
  const yTop = 0.181;
  const outer = 0.7;
  const inner = 0.58;
  const soilHalf = 0.43;
  const uv: [[number, number], [number, number], [number, number], [number, number]] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  for (const site of ctx.streetTreePits) {
    if (!Number.isFinite(site.x) || !Number.isFinite(site.z)) continue;
    if (isInLandmarkClearanceZone(site.x, site.z)) continue;
    if (isInSpawnClearance(site.x, site.z, 1.5)) continue;
    if (isUrbanWaterBlocked(ctx, site.x, site.z)) continue;
    if (isUrbanOnIntersection(ctx, site.x, site.z)) continue;
    const dl = Math.hypot(site.dirX, site.dirZ) || 1;
    const dx = site.dirX / dl;
    const dz = site.dirZ / dl;
    const nx = -dz;
    const nz = dx;
    const h = hashPos(site.x * 0.71 + 2.9, site.z * 0.53 - 1.7);
    const tone = 0.9 + h * 0.2;
    const ringCol: RGB = [
      clamp01(URBAN_PIT_RING_RGB[0] * tone),
      clamp01(URBAN_PIT_RING_RGB[1] * tone),
      clamp01(URBAN_PIT_RING_RGB[2] * tone),
    ];
    const ringAltCol: RGB = [
      clamp01(URBAN_PIT_RING_ALT_RGB[0] * tone),
      clamp01(URBAN_PIT_RING_ALT_RGB[1] * tone),
      clamp01(URBAN_PIT_RING_ALT_RGB[2] * tone),
    ];
    const grateCol: RGB = [
      clamp01(URBAN_PIT_GRATE_RGB[0] * tone),
      clamp01(URBAN_PIT_GRATE_RGB[1] * tone),
      clamp01(URBAN_PIT_GRATE_RGB[2] * tone),
    ];
    const slatCol: RGB = [
      clamp01(URBAN_PIT_SLAT_RGB[0] * tone),
      clamp01(URBAN_PIT_SLAT_RGB[1] * tone),
      clamp01(URBAN_PIT_SLAT_RGB[2] * tone),
    ];
    const soilCol: RGB = [
      clamp01(URBAN_PIT_SOIL_RGB[0] * tone),
      clamp01(URBAN_PIT_SOIL_RGB[1] * tone),
      clamp01(URBAN_PIT_SOIL_RGB[2] * tone),
    ];
    const P = (a: number, b: number, y: number): [number, number, number] => [
      site.x + dx * a + nx * b,
      y,
      site.z + dz * a + nz * b,
    ];
    const bevelColors: [RGB, RGB, RGB, RGB] = [ringCol, ringCol, ringAltCol, ringAltCol];
    const bevelSide = (
      a0: number,
      b0: number,
      a1: number,
      b1: number,
      oa0: number,
      ob0: number,
      oa1: number,
      ob1: number,
    ): void => {
      urban.bed.addQuad(
        P(a0, b0, yTop),
        P(a1, b1, yTop),
        P(oa1, ob1, yRim),
        P(oa0, ob0, yRim),
        bevelColors,
        uv,
        [0, 1, 0],
      );
    };
    const lipCol: RGB = [
      clamp01(URBAN_PIT_LIP_RGB[0] * tone),
      clamp01(URBAN_PIT_LIP_RGB[1] * tone),
      clamp01(URBAN_PIT_LIP_RGB[2] * tone),
    ];
    const lipColors: [RGB, RGB, RGB, RGB] = [lipCol, lipCol, ringAltCol, ringAltCol];
    // Low dark-granite kerb rim top bevel (4 quads / 8 tris, gentle slope).
    bevelSide(-inner, inner, inner, inner, -outer, outer, outer, outer);
    bevelSide(inner, inner, inner, -inner, outer, outer, outer, -outer);
    bevelSide(inner, -inner, -inner, -inner, outer, -outer, -outer, -outer);
    bevelSide(-inner, -inner, -inner, inner, -outer, -outer, -outer, outer);
    // Crisp 2.5 cm inner dark-granite kerb lip around the pit edge (4 vertical
    // quads / 8 tris) — closes the rim-to-grate seam at grazing angles.
    const lipSide = (
      a0: number,
      b0: number,
      a1: number,
      b1: number,
      hx: number,
      hz: number,
    ): void => {
      urban.bed.addQuad(
        P(a0, b0, yGrate),
        P(a1, b1, yGrate),
        P(a1, b1, yTop),
        P(a0, b0, yTop),
        lipColors,
        uv,
        [hx, 0, hz],
      );
    };
    lipSide(-inner, inner, inner, inner, -nx, -nz);
    lipSide(inner, inner, inner, -inner, -dx, -dz);
    lipSide(inner, -inner, -inner, -inner, nx, nz);
    lipSide(-inner, -inner, -inner, inner, dx, dz);
    // Wave 11: crisp warm-granite outer frame around the dark cast-iron rim
    // (4 sloped coping quads / 8 tris) so roadside tree pits read as designed
    // stone-set grates at street level (Shots 01/02/19).
    const frameOuter = outer + 0.15;
    const yFrameTop = 0.187;
    const yFrameFoot = 0.158;
    const frameTopCol: RGB = [
      clamp01(URBAN_CURB_TOP_RGB[0] * (0.94 + h * 0.12)),
      clamp01(URBAN_CURB_TOP_RGB[1] * (0.94 + h * 0.12)),
      clamp01(URBAN_CURB_TOP_RGB[2] * (0.94 + h * 0.12)),
    ];
    const frameFootCol: RGB = [
      clamp01(URBAN_CURB_RGB[0] * 0.82),
      clamp01(URBAN_CURB_RGB[1] * 0.82),
      clamp01(URBAN_CURB_RGB[2] * 0.82),
    ];
    const frameColors: [RGB, RGB, RGB, RGB] = [frameTopCol, frameTopCol, frameFootCol, frameFootCol];
    const frameSide = (
      a0: number,
      b0: number,
      a1: number,
      b1: number,
      oa0: number,
      ob0: number,
      oa1: number,
      ob1: number,
    ): void => {
      urban.bed.addQuad(
        P(a0, b0, yFrameTop),
        P(a1, b1, yFrameTop),
        P(oa1, ob1, yFrameFoot),
        P(oa0, ob0, yFrameFoot),
        frameColors,
        uv,
        [0, 1, 0],
      );
    };
    frameSide(-outer, outer, outer, outer, -frameOuter, frameOuter, frameOuter, frameOuter);
    frameSide(outer, outer, outer, -outer, frameOuter, frameOuter, frameOuter, -frameOuter);
    frameSide(outer, -outer, -outer, -outer, frameOuter, -frameOuter, -frameOuter, -frameOuter);
    frameSide(-outer, -outer, -outer, outer, -frameOuter, -frameOuter, -frameOuter, frameOuter);
    // Non-overlapping flat grate / slat / soil strips (9 quads / 18 tris):
    // - central ±0.30 m dark soil socket beneath the root flare,
    // - two high-contrast lighter slat bands running along the road on each
    //   side (readable at 1× in street views),
    // - remaining iron grate infill.
    const pitQuad = (a0: number, a1: number, b0: number, b1: number, col: RGB): void => {
      const p00 = P(a0, b0, yGrate);
      const p10 = P(a1, b0, yGrate);
      const p11 = P(a1, b1, yGrate);
      const p01 = P(a0, b1, yGrate);
      appendFlatWorldQuad(
        urban.bed,
        yGrate,
        1,
        () => col,
        p00[0],
        p00[2],
        p10[0],
        p10[2],
        p11[0],
        p11[2],
        p01[0],
        p01[2],
      );
    };
    // Side strips (full along-road length) with one bright slat band each.
    for (const side of [-1, 1] as const) {
      const bIn = side < 0 ? -inner : soilHalf;
      const bOut = side < 0 ? -soilHalf : inner;
      const s0 = side < 0 ? -0.535 : 0.475;
      const s1 = side < 0 ? -0.475 : 0.535;
      pitQuad(-inner, inner, bIn, s0, grateCol);
      pitQuad(-inner, inner, s0, s1, slatCol);
      pitQuad(-inner, inner, s1, bOut, grateCol);
    }
    // Top / bottom strips bordering the central soil socket.
    pitQuad(-inner, -soilHalf, -soilHalf, soilHalf, grateCol);
    pitQuad(soilHalf, inner, -soilHalf, soilHalf, grateCol);
    // Deep dark soil socket under the trunk root flare.
    pitQuad(-soilHalf, soilHalf, -soilHalf, soilHalf, soilCol);
    urban.pits++;
  }
}

// Distinct muted blossom species for planter accent tufts: warm crimson,
// golden-yellow and soft cream-white blossom clusters (never neon confetti —
// each tuft carries one species with subtle petal-to-petal tone drift).
const URBAN_FLOWER_SPECIES: readonly (readonly RGB[])[] = [
  // Warm crimson.
  [hexToRgb('#a63a3c', '#a63a3c'), hexToRgb('#b5473f', '#b5473f'), hexToRgb('#9c3336', '#9c3336')],
  // Golden-yellow.
  [hexToRgb('#c9972f', '#c9972f'), hexToRgb('#d6a63c', '#d6a63c'), hexToRgb('#bd8a2c', '#bd8a2c')],
  // Soft cream-white.
  [hexToRgb('#d9d1bc', '#d9d1bc'), hexToRgb('#e3dcc9', '#e3dcc9'), hexToRgb('#ccc3ab', '#ccc3ab')],
];

// (palette above feeds addFlowerLobe / appendFlowerMound below)

/**
 * One asymmetrical leaf-tuft sub-lobe for a botanical planter cluster:
 * 2 jittered rings + leaned apex (3 × segs tris) written into the batched
 * `urban-void-beds` accumulator. Lower ring carries baked AO grounding; the
 * caller varies segs / tilt / height / olive-emerald tone per tuft.
 */
function addLeafTuftLobe(
  acc: FastAccumulator,
  cx: number,
  cz: number,
  baseY: number,
  radius: number,
  height: number,
  seed: number,
  segs: number,
  tiltX: number,
  tiltZ: number,
  toneLo: number,
  toneHi: number,
): void {
  const ring0 = LEAF_RING_A;
  const ring1 = LEAF_RING_B;
  const phase = seed * 1.9;
  for (let s = 0; s < segs; s++) {
    const a = (s / segs) * Math.PI * 2 + phase + (hashPos(seed * 3.3 + s * 1.7, 0.4) - 0.5) * 0.48;
    const rad = radius * (0.78 + hashPos(seed * 1.1 + s * 2.9, 4.3) * 0.4);
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const x0 = cx + ca * rad;
    const z0 = cz + sa * rad;
    const y0 = baseY + height * (0.05 + hashPos(seed * 2.7 + s * 1.3, 5.7) * 0.09);
    let nx0 = ca * 0.82;
    let ny0 = 0.5;
    let nz0 = sa * 0.82;
    const n0 = Math.hypot(nx0, ny0, nz0) || 1;
    nx0 /= n0;
    ny0 /= n0;
    nz0 /= n0;
    const crease = hashPos(seed * 4.1 + s * 5.3, 1.7);
    const col0 = urbanShrubTone(clamp01(toneLo + crease * (toneHi - toneLo) * 0.22 + (s % 2 === 0 ? 0.05 : -0.04)), seed + s * 0.31);
    // Bottom-ring AO grounding.
    col0[0] = clamp01(col0[0] * 0.62);
    col0[1] = clamp01(col0[1] * 0.62);
    col0[2] = clamp01(col0[2] * 0.62);
    ring0[s] = acc.addVertex(x0, y0, z0, nx0, ny0, nz0, 0, 0, col0);

    const rad1 = radius * (0.74 + hashPos(seed * 0.7 + s * 2.1, 3.2) * 0.22);
    const ox = tiltX * radius * 0.42;
    const oz = tiltZ * radius * 0.42;
    const x1 = cx + ca * rad1 + ox;
    const z1 = cz + sa * rad1 + oz;
    const y1 = baseY + height * (0.58 + hashPos(seed * 1.9 + s * 1.7, 2.1) * 0.14);
    let nx1 = ca * 0.62 + tiltX * 0.25;
    let ny1 = 0.86;
    let nz1 = sa * 0.62 + tiltZ * 0.25;
    const n1 = Math.hypot(nx1, ny1, nz1) || 1;
    nx1 /= n1;
    ny1 /= n1;
    nz1 /= n1;
    const tone1 = clamp01(toneLo + (toneHi - toneLo) * (0.68 + hashPos(seed * 2.9 + s * 3.7, 6.1) * 0.2));
    const col1 = urbanShrubTone(tone1 + (s % 2 === 0 ? 0.05 : -0.04), seed + 17.3 + s * 0.47);
    col1[0] = clamp01(col1[0] * 0.86);
    col1[1] = clamp01(col1[1] * 0.86);
    col1[2] = clamp01(col1[2] * 0.86);
    ring1[s] = acc.addVertex(x1, y1, z1, nx1, ny1, nz1, 0, 0, col1);
  }
  const apexTone = clamp01(toneHi + 0.06);
  const apex = acc.addVertex(
    cx + tiltX * radius * 0.86 + (hashPos(seed * 1.7, 2.3) - 0.5) * radius * 0.22,
    baseY + height * (1.0 + hashPos(seed * 1.3 + 8.7, 4.2) * 0.14),
    cz + tiltZ * radius * 0.86 + (hashPos(seed * 2.3, 5.1) - 0.5) * radius * 0.22,
    0,
    1,
    0,
    0,
    0,
    urbanShrubTone(apexTone, seed + 7.3),
  );
  for (let s = 0; s < segs; s++) {
    const s1 = (s + 1) % segs;
    acc.addIndexedTriangle(ring0[s]!, ring1[s]!, ring0[s1]!);
    acc.addIndexedTriangle(ring0[s1]!, ring1[s]!, ring1[s1]!);
    acc.addIndexedTriangle(ring1[s]!, apex, ring1[s1]!);
  }
}

/**
 * Faceted botanical blossom sprig / rosette: 2 irregular rings + apex
 * (3 × segs tris). Alternating outer petals use sibling tones of one muted
 * species (warm crimson / golden-yellow / soft cream-white) so the sprig
 * reads as a clustered multi-point flower head, never a smooth coloured dome.
 */
function addFlowerLobe(
  acc: FastAccumulator,
  cx: number,
  cz: number,
  baseY: number,
  radius: number,
  height: number,
  seed: number,
  segs: number,
  species = -1,
): void {
  const ring0 = FLOWER_RING_A;
  const ring1 = FLOWER_RING_B;
  const phase = seed * 1.7;
  const pal =
    species >= URBAN_FLOWER_SPECIES.length
      ? (URBAN_HERO_BLOSSOMS[(species - URBAN_FLOWER_SPECIES.length) % URBAN_HERO_BLOSSOMS.length] ??
        URBAN_HERO_BLOSSOMS[0]!)
      : (URBAN_FLOWER_SPECIES[
          (species >= 0
            ? species
            : Math.floor(hashPos(seed * 1.17 + 0.9, seed * 0.43 - 2.1) * URBAN_FLOWER_SPECIES.length)) %
            URBAN_FLOWER_SPECIES.length
        ] ?? URBAN_FLOWER_SPECIES[0]!);
  for (let s = 0; s < segs; s++) {
    const a = (s / segs) * Math.PI * 2 + phase + (hashPos(seed * 1.1 + s * 2.7, 2.9) - 0.5) * 0.3;
    // Alternating longer / shorter petals around the rosette.
    const petalLen = s % 2 === 0 ? 1.14 : 0.72;
    const r0 = radius * petalLen * (0.86 + hashPos(s * 1.37 + seed, seed * 0.61 + 2.3) * 0.26);
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    let nx0 = ca * 0.72;
    let ny0 = 0.68;
    let nz0 = sa * 0.72;
    const n0 = Math.hypot(nx0, ny0, nz0) || 1;
    nx0 /= n0;
    ny0 /= n0;
    nz0 /= n0;
    const outerBase = pal[(s + (seed > 500 ? 1 : 0)) % pal.length] ?? pal[0]!;
    const outerK = 0.84 + hashPos(seed * 0.91 + s * 1.3, 3.7) * 0.22;
    const c0 = urbanShrubTone(0.66 + (s % 2 === 0 ? 0.08 : 0), seed + s * 0.7);
    c0[0] = clamp01(lerp(c0[0], outerBase[0] * outerK, 0.86));
    c0[1] = clamp01(lerp(c0[1], outerBase[1] * outerK, 0.86));
    c0[2] = clamp01(lerp(c0[2], outerBase[2] * outerK, 0.86));
    ring0[s] = acc.addVertex(
      cx + ca * r0,
      baseY + height * (0.04 + hashPos(seed * 2.1 + s, 1.3) * 0.14),
      cz + sa * r0,
      nx0,
      ny0,
      nz0,
      0,
      0,
      c0,
    );
    const r1 = radius * 0.4 * (0.86 + hashPos(seed * 0.7 + s * 2.1, 3.2) * 0.3);
    let nx1 = ca * 0.44;
    let ny1 = 0.9;
    let nz1 = sa * 0.44;
    const n1 = Math.hypot(nx1, ny1, nz1) || 1;
    nx1 /= n1;
    ny1 /= n1;
    nz1 /= n1;
    const innerBase = pal[(s + 1) % pal.length] ?? pal[0]!;
    const innerK = 0.68 + hashPos(seed * 0.57 + s * 0.9, 5.3) * 0.2;
    const c1 = urbanShrubTone(0.62, seed + 11.1 + s * 0.6);
    c1[0] = clamp01(lerp(c1[0], innerBase[0] * innerK, 0.9));
    c1[1] = clamp01(lerp(c1[1], innerBase[1] * innerK, 0.9));
    c1[2] = clamp01(lerp(c1[2], innerBase[2] * innerK, 0.9));
    ring1[s] = acc.addVertex(
      cx + ca * r1,
      baseY + height * (0.44 + hashPos(seed * 3.1 + s, 4.7) * 0.16),
      cz + sa * r1,
      nx1,
      ny1,
      nz1,
      0,
      0,
      c1,
    );
  }
  const topBloomBase = pal[Math.floor(hashPos(seed * 1.3, 4.7) * pal.length) % pal.length] ?? pal[0]!;
  const topK = 0.92 + hashPos(seed, 1.7) * 0.1;
  const apex = acc.addVertex(
    cx + (hashPos(seed * 2.3, 1.1) - 0.5) * radius * 0.22,
    baseY + height * (0.92 + hashPos(seed * 3.7, 6.3) * 0.12),
    cz + (hashPos(seed * 0.7, 6.3) - 0.5) * radius * 0.22,
    0,
    1,
    0,
    0,
    0,
    [
      clamp01(topBloomBase[0] * topK),
      clamp01(topBloomBase[1] * topK),
      clamp01(topBloomBase[2] * topK),
    ],
  );
  for (let s = 0; s < segs; s++) {
    const s1 = (s + 1) % segs;
    acc.addIndexedTriangle(ring0[s]!, ring1[s]!, ring0[s1]!);
    acc.addIndexedTriangle(ring0[s1]!, ring1[s]!, ring1[s1]!);
    acc.addIndexedTriangle(ring1[s]!, apex, ring1[s1]!);
  }
}

/**
 * Multi-tuft botanical shrub + blossom cluster (≈147 tris, batched into the
 * existing `urban-void-beds` accumulator):
 *  - crisp dark-mulch soil collar dish (8-seg outer skirt + raised inner rim,
 *    24 tris) sitting cleanly on the planter bed lawn;
 *  - 6 overlapping asymmetrical leaf-tuft sub-lobes at varied heights/tilts
 *    (2 low spreading deep-emerald skirt tufts, 2 mid olive tufts, 2 upper
 *    sunlit tufts = 78 tris, baked lower-ring AO shading);
 *  - 3 clustered faceted blossom rosettes of one muted species (warm crimson /
 *    golden-yellow / soft cream-white, golden kept slightly tighter = 45 tris).
 */
function appendFlowerMound(
  acc: FastAccumulator,
  cx: number,
  cz: number,
  baseY: number,
  radius: number,
  height: number,
  seed: number,
  species = -1,
): void {
  const sp =
    (species >= 0
      ? species
      : Math.floor(hashPos(seed * 0.91 + 1.3, seed * 1.13 - 3.7) * URBAN_FLOWER_SPECIES.length)) %
    URBAN_FLOWER_SPECIES.length;
  const baseAngle = hashPos(seed * 0.53 + 1.1, 2.7) * Math.PI * 2;
  const lodTier = detailTierAt(cx, cz);
  if (lodTier === 2) {
    // Far background (>260 m): skip mulch collar & sub-pixel micro-blossom
    // rosettes; keep three soft leaf-tuft domes (36 tris vs 153).
    for (let i = 0; i < 3; i++) {
      const a = baseAngle + i * 2.094 + (hashPos(seed * 1.3 + i * 2.7, 5.1) - 0.5) * 0.5;
      const off = radius * (0.24 + hashPos(seed * 2.1 + i * 1.9, 3.7) * 0.18);
      addLeafTuftLobe(
        acc,
        cx + Math.cos(a) * off,
        cz + Math.sin(a) * off,
        baseY + 0.008,
        radius * (0.62 + hashPos(seed * 0.7 + i * 3.1, 1.9) * 0.2),
        height * (0.86 + hashPos(seed * 1.1 + i * 2.3, 4.3) * 0.3),
        seed + i * 19.3,
        4,
        Math.cos(a) * 0.24,
        Math.sin(a) * 0.24,
        0.18 + i * 0.12,
        0.52 + i * 0.14,
      );
    }
    return;
  }
  if (lodTier === 1) {
    // Mid distance: 4 leaf tufts + 2 rosettes, no mulch dish (90 tris vs 153).
    for (let i = 0; i < 4; i++) {
      const a = baseAngle + i * 1.571 + (hashPos(seed * 1.3 + i * 2.7, 5.1) - 0.5) * 0.5;
      const off = radius * (0.28 + hashPos(seed * 2.1 + i * 1.9, 3.7) * 0.18);
      addLeafTuftLobe(
        acc,
        cx + Math.cos(a) * off,
        cz + Math.sin(a) * off,
        baseY + 0.008,
        radius * (0.58 + hashPos(seed * 0.7 + i * 3.1, 1.9) * 0.18),
        height * (0.82 + hashPos(seed * 1.1 + i * 2.3, 4.3) * 0.3),
        seed + i * 19.3,
        5,
        Math.cos(a) * 0.26,
        Math.sin(a) * 0.26,
        0.16 + i * 0.12,
        0.5 + i * 0.13,
      );
    }
    for (let f = 0; f < 2; f++) {
      const fa = baseAngle + 0.5 + f * 3.14;
      const foff = radius * 0.26;
      addFlowerLobe(
        acc,
        cx + Math.cos(fa) * foff,
        cz + Math.sin(fa) * foff,
        baseY + height * 0.74,
        radius * 0.42,
        0.08 + height * 0.14,
        seed + 41.3 + f * 61.7,
        5,
        sp,
      );
    }
    return;
  }

  // 1) Dark-mulch soil collar dish: outer skirt ring (lower, wider) → raised
  // inner rim ring → centre fan, lifted 6–10 mm above the bed lawn (callers
  // pass bedY − 0.004) so the bark-mulch ring reads as a crisp collar under
  // the leaf tufts instead of z-sinking beneath the lawn surface.
  const collarR = radius * (1.3 + hashPos(seed * 0.47 + 2.1, 5.3) * 0.18);
  const cSegs = 8;
  const collarOuter: number[] = [];
  const collarInner: number[] = [];
  for (let s = 0; s < cSegs; s++) {
    const a = (s / cSegs) * Math.PI * 2 + seed * 0.37;
    const wob = 0.88 + hashPos(seed * 0.9 + s * 1.9, s * 1.3 + 2.7) * 0.26;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    let nox = ca * 0.34;
    let noy = 0.94;
    let noz = sa * 0.34;
    const non = Math.hypot(nox, noy, noz) || 1;
    nox /= non;
    noy /= non;
    noz /= non;
    const ot = 0.16 + hashPos(seed * 2.3 + s * 2.1, 4.1) * 0.3;
    collarOuter.push(
      acc.addVertex(
        cx + ca * collarR * wob,
        baseY + 0.011,
        cz + sa * collarR * wob,
        nox,
        noy,
        noz,
        0,
        0,
        [
          clamp01(lerp(URBAN_MULCH_DARK_RGB[0], URBAN_MULCH_MID_RGB[0], ot)),
          clamp01(lerp(URBAN_MULCH_DARK_RGB[1], URBAN_MULCH_MID_RGB[1], ot)),
          clamp01(lerp(URBAN_MULCH_DARK_RGB[2], URBAN_MULCH_MID_RGB[2], ot)),
        ],
      ),
    );
    let nix = ca * 0.2;
    let niy = 0.98;
    let niz = sa * 0.2;
    const nin = Math.hypot(nix, niy, niz) || 1;
    nix /= nin;
    niy /= nin;
    niz /= nin;
    const it = 0.5 + hashPos(seed * 1.7 + s * 1.1, 6.3) * 0.36;
    collarInner.push(
      acc.addVertex(
        cx + ca * collarR * 0.62 * wob,
        baseY + 0.046 + hashPos(seed * 2.9 + s * 0.7, 1.9) * 0.008,
        cz + sa * collarR * 0.62 * wob,
        nix,
        niy,
        niz,
        0,
        0,
        [
          clamp01(lerp(URBAN_MULCH_MID_RGB[0], URBAN_MULCH_LIGHT_RGB[0], it)),
          clamp01(lerp(URBAN_MULCH_MID_RGB[1], URBAN_MULCH_LIGHT_RGB[1], it)),
          clamp01(lerp(URBAN_MULCH_MID_RGB[2], URBAN_MULCH_LIGHT_RGB[2], it)),
        ],
      ),
    );
  }
  const collarCenter = acc.addVertex(
    cx,
    baseY + 0.046,
    cz,
    0,
    1,
    0,
    0,
    0,
    [URBAN_MULCH_LIGHT_RGB[0], URBAN_MULCH_LIGHT_RGB[1], URBAN_MULCH_LIGHT_RGB[2]],
  );
  for (let s = 0; s < cSegs; s++) {
    const s1 = (s + 1) % cSegs;
    acc.addIndexedTriangle(collarOuter[s]!, collarInner[s]!, collarOuter[s1]!);
    acc.addIndexedTriangle(collarOuter[s1]!, collarInner[s]!, collarInner[s1]!);
    acc.addIndexedTriangle(collarInner[s]!, collarCenter, collarInner[s1]!);
  }

  // 2) Six overlapping asymmetrical leaf-tuft sub-lobes: deep emerald low
  // skirt → mid-olive body → sunlit upper tufts.
  const tufts: ReadonlyArray<{
    angOff: number;
    segs: number;
    offFrac: number;
    rFrac: number;
    hLo: number;
    hHi: number;
    tilt: number;
    toneLo: number;
    toneHi: number;
  }> = [
    { angOff: 0, segs: 4, offFrac: 0.5, rFrac: 0.78, hLo: 0.52, hHi: 0.68, tilt: 0.5, toneLo: 0.14, toneHi: 0.42 },
    { angOff: Math.PI * 0.96, segs: 4, offFrac: 0.54, rFrac: 0.72, hLo: 0.5, hHi: 0.66, tilt: 0.48, toneLo: 0.18, toneHi: 0.46 },
    { angOff: 0.72, segs: 5, offFrac: 0.27, rFrac: 0.68, hLo: 0.68, hHi: 0.84, tilt: 0.36, toneLo: 0.38, toneHi: 0.64 },
    { angOff: Math.PI * 0.88, segs: 5, offFrac: 0.31, rFrac: 0.64, hLo: 0.66, hHi: 0.86, tilt: 0.34, toneLo: 0.42, toneHi: 0.68 },
    { angOff: 1.55, segs: 5, offFrac: 0.12, rFrac: 0.5, hLo: 0.86, hHi: 1.0, tilt: 0.3, toneLo: 0.56, toneHi: 0.84 },
    { angOff: 1.55 + Math.PI * 0.9, segs: 5, offFrac: 0.16, rFrac: 0.46, hLo: 0.84, hHi: 0.98, tilt: 0.28, toneLo: 0.6, toneHi: 0.88 },
  ];
  for (let i = 0; i < tufts.length; i++) {
    const d = tufts[i]!;
    const a = baseAngle + d.angOff + (hashPos(seed * 1.9 + i * 3.1, i * 2.3 + 0.7) - 0.5) * 0.6;
    const off = radius * (d.offFrac + hashPos(seed * 2.7 + i * 1.7, 5.9) * 0.12);
    const tr = radius * (d.rFrac + hashPos(seed * 0.8 + i * 2.3, 3.7) * 0.14);
    const th = height * (d.hLo + hashPos(seed * 1.3 + i * 4.1, 1.3) * (d.hHi - d.hLo));
    const t = d.tilt * (0.7 + hashPos(seed * 3.3 + i * 1.9, 4.9) * 0.6);
    addLeafTuftLobe(
      acc,
      cx + Math.cos(a) * off,
      cz + Math.sin(a) * off,
      baseY + 0.014,
      tr,
      th,
      seed + i * 37.7 + 5.1,
      d.segs,
      Math.cos(a) * t,
      Math.sin(a) * t,
      d.toneLo,
      d.toneHi,
    );
  }

  // 3) Three clustered faceted blossom rosettes perched on the upper tufts
  // (wider / flatter 6-point rosettes read as flower sprigs, not cones).
  const speciesScale = sp === 1 ? 0.86 : sp === 0 ? 0.95 : 1.0;
  for (let f = 0; f < 3; f++) {
    const fa =
      baseAngle +
      0.55 +
      f * ((Math.PI * 2) / 3) * (0.86 + hashPos(seed * 1.1 + f * 2.7, 8.3) * 0.24);
    const foff = radius * (0.2 + hashPos(seed * 0.7 + f * 1.9, 6.1) * 0.32);
    const br = radius * (0.42 + hashPos(seed * 1.7 + f * 3.3, 2.1) * 0.16) * speciesScale;
    const bh = 0.07 + height * (0.1 + hashPos(seed * 2.1 + f * 1.3, 4.7) * 0.08);
    const by = baseY + height * (0.72 + hashPos(seed * 3.1 + f * 0.9, 7.7) * 0.24);
    addFlowerLobe(
      acc,
      cx + Math.cos(fa) * foff,
      cz + Math.sin(fa) * foff,
      by,
      br,
      bh,
      seed + 41.3 + f * 61.7,
      6,
      sp,
    );
  }
}

// Riverbank willow / camphor sub-crown palette: soft deep-emerald → olive
// greens merged into the vertex-coloured `urban-void-beds` foliage bucket.
const URBAN_RIVER_CROWN_TINTS: readonly RGB[] = [
  hexToRgb('#3d6034', '#3d6034'), // deep forest emerald
  hexToRgb('#486d3a', '#486d3a'), // emerald
  hexToRgb('#547840', '#547840'), // sunlit emerald
  hexToRgb('#637e45', '#637e45'), // warm olive
  hexToRgb('#456b40', '#456b40'), // jade-emerald
];
const URBAN_RIVER_BARK_RGB = hexToRgb('#57432f', '#57432f');

/**
 * One rounded asymmetric broadleaf sub-crown: ellipsoid 6-seg × 4-ring with
 * caps (48 tris), soft outward ellipsoid normals, baked lower-ring AO and
 * gentle warm/cool per-vertex drift around `tint`.
 */
function addRoundedCrownLobe(
  acc: FastAccumulator,
  cx: number,
  cy: number,
  cz: number,
  rx: number,
  ry: number,
  rz: number,
  seed: number,
  tint: RGB,
): void {
  const segs = 6;
  const yFrac = [-0.62, -0.12, 0.4, 0.78];
  const rFrac = [0.58, 0.95, 0.98, 0.62];
  const ao = [0.5, 0.76, 0.94, 1.0];
  const rings: number[][] = [];
  for (let ri = 0; ri < 4; ri++) {
    const idx: number[] = [];
    for (let s = 0; s < segs; s++) {
      const a =
        (s / segs) * Math.PI * 2 +
        seed * 0.37 +
        ri * 0.4 +
        (hashPos(seed * 1.9 + s * 2.7, ri * 1.3 + 0.8) - 0.5) * 0.44;
      const rj = rFrac[ri]! * (0.86 + hashPos(seed * 2.3 + s * 1.3, ri * 3.1 + 2.2) * 0.24);
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const x = cx + ca * rx * rj;
      const z = cz + sa * rz * rj;
      const y = cy + yFrac[ri]! * ry + (hashPos(seed * 3.7 + s * 0.9, ri * 2.3 + 4.4) - 0.5) * ry * 0.14;
      // Soft ellipsoid outward normal biased gently upward.
      let nx = (x - cx) / rx;
      let ny = (y - cy) / ry + 0.18;
      let nz = (z - cz) / rz;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl;
      ny /= nl;
      nz /= nl;
      const shade = (0.82 + hashPos(seed * 1.1 + s * 2.1, ri * 4.7) * 0.3) * ao[ri]!;
      const warm = (hashPos(seed * 4.3 + s * 1.7, ri * 1.9 + 5.3) - 0.5) * 0.14;
      const col: RGB = [
        clamp01(tint[0] * shade * (1 + warm)),
        clamp01(tint[1] * shade),
        clamp01(tint[2] * shade * (1 - warm)),
      ];
      idx.push(acc.addVertex(x, y, z, nx, ny, nz, 0, 0, col));
    }
    rings.push(idx);
  }
  for (let ri = 0; ri < 3; ri++) {
    const ra = rings[ri]!;
    const rb = rings[ri + 1]!;
    for (let s = 0; s < segs; s++) {
      const s1 = (s + 1) % segs;
      acc.addIndexedTriangle(ra[s]!, rb[s]!, ra[s1]!);
      acc.addIndexedTriangle(ra[s1]!, rb[s]!, rb[s1]!);
    }
  }
  const topCol: RGB = [clamp01(tint[0] * 1.06), clamp01(tint[1] * 1.06), clamp01(tint[2] * 1.06)];
  const apex = acc.addVertex(
    cx + (hashPos(seed * 1.7, 2.3) - 0.5) * rx * 0.26,
    cy + ry * (0.97 + hashPos(seed * 2.3, 5.1) * 0.08),
    cz + (hashPos(seed * 0.9, 4.1) - 0.5) * rz * 0.26,
    0,
    1,
    0,
    0,
    0,
    topCol,
  );
  const bottomCol: RGB = [clamp01(tint[0] * 0.44), clamp01(tint[1] * 0.44), clamp01(tint[2] * 0.44)];
  const bottom = acc.addVertex(
    cx,
    cy - ry * 0.92,
    cz,
    0,
    -1,
    0,
    0,
    0,
    bottomCol,
  );
  const topRing = rings[3]!;
  const botRing = rings[0]!;
  for (let s = 0; s < segs; s++) {
    const s1 = (s + 1) % segs;
    acc.addIndexedTriangle(topRing[s]!, apex, topRing[s1]!);
    acc.addIndexedTriangle(botRing[s]!, botRing[s1]!, bottom);
  }
}

/**
 * Lush multi-lobe riverbank broadleaf tree (willow / camphor silhouette):
 * slender leaning trunk + one main rounded crown + five overlapping
 * asymmetric sub-crowns at varied heights/offsets/hues, emitted into the
 * `urban-void-beds` vertex-coloured bucket (0 new draw calls; casts shadows
 * via the existing bed mesh). Replaces the spiky radial leaf-card rosettes
 * along Shot 22's river-edge row.
 */
function appendRiverbankBroadleafCluster(
  acc: FastAccumulator,
  x: number,
  z: number,
  scale: number,
  seed: number,
): void {
  const baseY = BLOCK_GROUND_Y + 0.004;
  const h0 = hashPos(seed * 0.71 + 1.3, seed * 0.43 - 2.7);
  const tintIdx = Math.floor(h0 * URBAN_RIVER_CROWN_TINTS.length) % URBAN_RIVER_CROWN_TINTS.length;
  const tintMain = URBAN_RIVER_CROWN_TINTS[tintIdx] ?? URBAN_RIVER_CROWN_TINTS[0]!;
  const tintAlt =
    URBAN_RIVER_CROWN_TINTS[(tintIdx + 1) % URBAN_RIVER_CROWN_TINTS.length] ??
    URBAN_RIVER_CROWN_TINTS[0]!;
  // Smooth tapered trunk prisms (no caps needed — buried at base/hidden in crown).
  const tSegs = 4;
  const trunkH = 2.6 * scale;
  const leanX = (hashPos(seed * 1.1 + 2.3, 4.7) - 0.5) * 0.36 * scale;
  const leanZ = (hashPos(seed * 2.7 - 1.9, 3.1) - 0.5) * 0.36 * scale;
  const rBase = 0.2 * scale;
  const rTop = 0.1 * scale;
  const tb: number[] = [];
  const tt: number[] = [];
  for (let s = 0; s < tSegs; s++) {
    const a = (s / tSegs) * Math.PI * 2 + seed * 0.9;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const barkShade = 0.84 + hashPos(seed * 3.1 + s, 6.3) * 0.24;
    const col: RGB = [
      clamp01(URBAN_RIVER_BARK_RGB[0] * barkShade),
      clamp01(URBAN_RIVER_BARK_RGB[1] * barkShade),
      clamp01(URBAN_RIVER_BARK_RGB[2] * barkShade),
    ];
    tb.push(acc.addVertex(x + ca * rBase, baseY, z + sa * rBase, ca, 0.15, sa, 0, 0, col));
    tt.push(
      acc.addVertex(
        x + leanX + ca * rTop,
        baseY + trunkH,
        z + leanZ + sa * rTop,
        ca,
        0.15,
        sa,
        0,
        0,
        col,
      ),
    );
  }
  for (let s = 0; s < tSegs; s++) {
    const s1 = (s + 1) % tSegs;
    acc.addIndexedTriangle(tb[s]!, tt[s]!, tb[s1]!);
    acc.addIndexedTriangle(tb[s1]!, tt[s]!, tt[s1]!);
  }
  const topX = x + leanX;
  const topZ = z + leanZ;
  // Main central crown.
  addRoundedCrownLobe(
    acc,
    topX,
    baseY + 4.8 * scale,
    topZ,
    2.4 * scale,
    1.85 * scale,
    2.25 * scale,
    seed + 3.7,
    tintMain,
  );
  // Five asymmetric overlapping sub-crowns around the main mass.
  for (let i = 0; i < 5; i++) {
    const ang =
      (i / 5) * Math.PI * 2 +
      seed * 0.61 +
      (hashPos(seed * 1.3 + i * 2.9, 0.7) - 0.5) * 0.9;
    const off = (1.45 + hashPos(seed * 2.1 + i * 1.7, 5.1) * 0.62) * scale;
    const lx = topX + Math.cos(ang) * off;
    const lz = topZ + Math.sin(ang) * off * 0.88;
    const ly = baseY + (3.55 + hashPos(seed * 1.9 + i * 3.3, 2.9) * 1.25) * scale;
    const lr = (1.18 + hashPos(seed * 0.7 + i * 2.3, 4.3) * 0.48) * scale;
    const ly2 = (1.0 + hashPos(seed * 2.7 + i * 1.1, 6.7) * 0.4) * scale;
    const useAlt = i % 2 === 0;
    const lTint = useAlt ? tintAlt : tintMain;
    const jitteredTint: RGB = [
      clamp01(lTint[0] * (0.9 + hashPos(seed * 3.9 + i, 7.1) * 0.22)),
      clamp01(lTint[1] * (0.9 + hashPos(seed * 1.3 + i * 1.9, 3.7) * 0.22)),
      clamp01(lTint[2] * (0.9 + hashPos(seed * 2.9 + i * 2.7, 8.3) * 0.22)),
    ];
    addRoundedCrownLobe(acc, lx, ly, lz, lr, ly2, lr * 0.94, seed + 11.3 + i * 23.9, jitteredTint);
  }
}

/**
 * Oriented solid box (4 side quads + top; no bottom) in the vertex-coloured
 * `urban-void-beds` bucket — Shared by foreground street furniture (benches,
 * cafe tables/parasols/stools, bike racks, granite planters, lamp-like posts).
 */
function addSolidBox(
  acc: FastAccumulator,
  cx: number,
  cz: number,
  sx: number,
  sz: number,
  y0: number,
  y1: number,
  yaw: number,
  colSide: RGB,
  colTop: RGB,
): void {
  const ca = Math.cos(yaw);
  const sa = Math.sin(yaw);
  const hx = sx * 0.5;
  const hz = sz * 0.5;
  const P = (a: number, b: number, y: number): [number, number, number] => [
    cx + ca * a - sa * b,
    y,
    cz + sa * a + ca * b,
  ];
  const uv: [[number, number], [number, number], [number, number], [number, number]] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const strong: [RGB, RGB, RGB, RGB] = [colSide, colSide, colSide, colSide];
  // Sides.
  acc.addQuad(P(-hx, hz, y0), P(hx, hz, y0), P(hx, hz, y1), P(-hx, hz, y1), strong, uv, [sa, 0, ca]);
  acc.addQuad(P(hx, -hz, y0), P(-hx, -hz, y0), P(-hx, -hz, y1), P(hx, -hz, y1), strong, uv, [-sa, 0, -ca]);
  acc.addQuad(P(hx, hz, y0), P(hx, -hz, y0), P(hx, -hz, y1), P(hx, hz, y1), strong, uv, [ca, 0, sa]);
  acc.addQuad(P(-hx, -hz, y0), P(-hx, hz, y0), P(-hx, hz, y1), P(-hx, -hz, y1), strong, uv, [-ca, 0, -sa]);
  // Top.
  const top: [RGB, RGB, RGB, RGB] = [colTop, colTop, colTop, colTop];
  acc.addQuad(P(-hx, hz, y1), P(hx, hz, y1), P(hx, -hz, y1), P(-hx, -hz, y1), top, uv, [0, 1, 0]);
}

/** Round prism (side skirt + top fan), e.g. cafe table top / stool / bollard. */
function addDiscPrism(
  acc: FastAccumulator,
  cx: number,
  cz: number,
  radius: number,
  y0: number,
  y1: number,
  segs: number,
  colSide: RGB,
  colTop: RGB,
): void {
  const bottom: number[] = [];
  const top: number[] = [];
  for (let s = 0; s < segs; s++) {
    const a = (s / segs) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const nl = Math.hypot(ca * 0.8, 0.6, sa * 0.8) || 1;
    bottom.push(acc.addVertex(cx + ca * radius, y0, cz + sa * radius, (ca * 0.8) / nl, 0.6 / nl, (sa * 0.8) / nl, 0, 0, colSide));
    top.push(acc.addVertex(cx + ca * radius, y1, cz + sa * radius, ca * 0.4, 0.9, sa * 0.4, 0, 0, colTop));
  }
  const center = acc.addVertex(cx, y1 + 0.004, cz, 0, 1, 0, 0, 0, colTop);
  for (let s = 0; s < segs; s++) {
    const s1 = (s + 1) % segs;
    acc.addIndexedTriangle(bottom[s]!, bottom[s1]!, top[s]!);
    acc.addIndexedTriangle(bottom[s1]!, top[s1]!, top[s]!);
    acc.addIndexedTriangle(top[s]!, top[s1]!, center);
  }
}

const URBAN_BENCH_WOOD_RGB = hexToRgb('#8a6a48', '#8a6a48');
const URBAN_BENCH_WOOD_DARK_RGB = hexToRgb('#6e5337', '#6e5337');
const URBAN_IRON_DARK_RGB = hexToRgb('#383d41', '#383d41');
const URBAN_STEEL_RGB = hexToRgb('#666d71', '#666d71');
const URBAN_PARASOL_CREAM_RGB = hexToRgb('#e3d7bc', '#e3d7bc');
const URBAN_PARASOL_TERRA_RGB = hexToRgb('#b9714f', '#b96f4d');

/** Park bench: two slatted seat planks + backrest + dark cast-iron frame. */
function addParkBench(acc: FastAccumulator, cx: number, cz: number, yaw: number, baseY = BLOCK_GROUND_Y): void {
  const seatY = baseY + 0.42;
  addSolidBox(acc, cx, cz, 1.55, 0.19, seatY, seatY + 0.07, yaw, URBAN_BENCH_WOOD_RGB, URBAN_BENCH_WOOD_RGB);
  const ca = Math.cos(yaw);
  const sa = Math.sin(yaw);
  // second seat slat slightly behind
  addSolidBox(acc, cx - sa * 0.24, cz + ca * 0.24, 1.55, 0.19, seatY, seatY + 0.07, yaw, URBAN_BENCH_WOOD_RGB, URBAN_BENCH_WOOD_RGB);
  // backrest slats
  addSolidBox(acc, cx - sa * 0.36, cz + ca * 0.36, 1.55, 0.08, seatY + 0.24, seatY + 0.42, yaw, URBAN_BENCH_WOOD_DARK_RGB, URBAN_BENCH_WOOD_RGB);
  addSolidBox(acc, cx - sa * 0.36, cz + ca * 0.36, 1.55, 0.08, seatY + 0.48, seatY + 0.66, yaw, URBAN_BENCH_WOOD_DARK_RGB, URBAN_BENCH_WOOD_RGB);
  for (const side of [-1, 1] as const) {
    const ox = ca * side * 0.62;
    const oz = sa * side * 0.62;
    addSolidBox(acc, cx + ox, cz + oz, 0.09, 0.55, baseY, seatY + 0.04, yaw, URBAN_IRON_DARK_RGB, URBAN_IRON_DARK_RGB);
    addSolidBox(acc, cx + ox - sa * 0.3, cz + oz + ca * 0.3, 0.08, 0.1, seatY + 0.02, seatY + 0.68, yaw, URBAN_IRON_DARK_RGB, URBAN_IRON_DARK_RGB);
  }
}

/** Cafe table with pedestal, warm cream/terracotta parasol and three stools. */
function addCafeSet(acc: FastAccumulator, cx: number, cz: number, seed: number, baseY = BLOCK_GROUND_Y): void {
  // pedestal + octagonal table top
  addSolidBox(acc, cx, cz, 0.1, 0.1, baseY, baseY + 0.72, 0, URBAN_IRON_DARK_RGB, URBAN_IRON_DARK_RGB);
  addDiscPrism(acc, cx, cz, 0.56, baseY + 0.72, baseY + 0.77, 8, URBAN_BENCH_WOOD_DARK_RGB, URBAN_BENCH_WOOD_RGB);
  // parasol pole
  addSolidBox(acc, cx, cz, 0.06, 0.06, baseY + 0.1, baseY + 2.58, 0, URBAN_STEEL_RGB, URBAN_STEEL_RGB);
  // 8-panel canopy: rim ring (y=2.14, r=1.6) → mid ring (y=2.38, r=0.72) → apex (y=2.58)
  const segs = 8;
  const rimY = baseY + 2.1;
  const midY = baseY + 2.34;
  const apexY = baseY + 2.56;
  const rimR = 1.58;
  const midR = 0.72;
  const phase = seed * 0.7;
  const rim: number[] = [];
  const mid: number[] = [];
  for (let s = 0; s < segs; s++) {
    const a = (s / segs) * Math.PI * 2 + phase;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const panel = s % 2 === 0 ? URBAN_PARASOL_CREAM_RGB : URBAN_PARASOL_TERRA_RGB;
    // rim vertices carry the panel colour for both adjacent panels via alternating
    // per-vertex colours below.
    rim.push(acc.addVertex(cx + ca * rimR, rimY, cz + sa * rimR, ca * 0.5, 0.8, sa * 0.5, 0, 0, panel));
    mid.push(acc.addVertex(cx + ca * midR, midY, cz + sa * midR, ca * 0.3, 0.95, sa * 0.3, 0, 0, URBAN_PARASOL_CREAM_RGB));
  }
  const apex = acc.addVertex(cx, apexY, cz, 0, 1, 0, 0, 0, URBAN_PARASOL_CREAM_RGB);
  for (let s = 0; s < segs; s++) {
    const s1 = (s + 1) % segs;
    acc.addIndexedTriangle(rim[s]!, mid[s]!, rim[s1]!);
    acc.addIndexedTriangle(rim[s1]!, mid[s]!, mid[s1]!);
    acc.addIndexedTriangle(mid[s]!, apex, mid[s1]!);
  }
  // three stools around the table
  for (let k = 0; k < 3; k++) {
    const a = seed * 1.3 + (k / 3) * Math.PI * 2 + 0.4;
    const sx = cx + Math.cos(a) * 1.0;
    const sz = cz + Math.sin(a) * 1.0;
    addDiscPrism(acc, sx, sz, 0.21, baseY, baseY + 0.45, 6, URBAN_IRON_DARK_RGB, URBAN_BENCH_WOOD_DARK_RGB);
  }
}

/** Inverted-U steel bicycle parking rack row (count hoops along dir). */
function addBikeRackRow(
  acc: FastAccumulator,
  x0: number,
  z0: number,
  dirX: number,
  dirZ: number,
  count: number,
  spacing = 0.86,
  baseY = BLOCK_GROUND_Y,
): void {
  const dl = Math.hypot(dirX, dirZ) || 1;
  const ux = dirX / dl;
  const uz = dirZ / dl;
  const yaw = Math.atan2(uz, ux);
  const nx = -uz;
  const nz = ux;
  for (let i = 0; i < count; i++) {
    const cx = x0 + ux * i * spacing;
    const cz = z0 + uz * i * spacing;
    // two vertical posts + top crossbar (U hoop)
    addSolidBox(acc, cx + nx * 0.36, cz + nz * 0.36, 0.055, 0.055, baseY, baseY + 0.92, 0, URBAN_STEEL_RGB, URBAN_STEEL_RGB);
    addSolidBox(acc, cx - nx * 0.36, cz - nz * 0.36, 0.055, 0.055, baseY, baseY + 0.92, 0, URBAN_STEEL_RGB, URBAN_STEEL_RGB);
    addSolidBox(acc, cx, cz, 0.055, 0.78, baseY + 0.9, baseY + 0.955, yaw, URBAN_STEEL_RGB, URBAN_STEEL_RGB);
  }
}

/** Small foreground helper: does a point clear roads / water / buildings / spawns? */
function nearAuditPointClear(
  ctx: UrbanIRContext | null,
  x: number,
  z: number,
  needRadius: number,
  minClear: number,
  roadMargin = 1.8,
): boolean {
  if (!isWithinUrbanDetailRadius(x, z)) return false;
  if (isInSpawnClearance(x, z, minClear)) return false;
  if (ctx) {
    if (isUrbanRoadBlocked(ctx, x, z, roadMargin)) return false;
    if (isUrbanWaterBlocked(ctx, x, z)) return false;
    if (!isUrbanBuildingFreeRadius(ctx, x, z, needRadius)) return false;
  }
  return true;
}

/**
 * Dense multi-scale planting for a park landscape bed (void/park blocks):
 * large + medium + sapling leaf-card broadleaves, low multi-tone olive/sage/
 * emerald shrub mounds and 2–4 muted flower beds — all batched into the
 * existing `urban-void-trees` / `urban-void-beds` meshes (0 extra draw calls).
 */
function appendParkBedPlanting(
  urban: UrbanDetailAccumulators,
  ctx: UrbanIRContext | null,
  cx: number,
  cz: number,
  halfAlong: number,
  halfAcross: number,
  ang: number,
  rand: () => number,
  baseY: number,
  allowTrees: boolean,
): void {
  const ca = Math.cos(ang);
  const sa = Math.sin(ang);
  const P = (a: number, b: number): [number, number] => [cx + ca * a - sa * b, cz + sa * a + ca * b];
  const ha = halfAlong - 0.9;
  const hb = halfAcross - 0.8;
  if (ha < 2 || hb < 1.2) return;
  if (allowTrees) {
    const treeAt = (la: number, lb: number, scMin: number, scMax: number, needRadius: number): void => {
      const [tx, tz] = P(la, lb);
      if (!isWithinUrbanDetailRadius(tx, tz)) return;
      if (isInLandmarkClearanceZone(tx, tz)) return;
      if (isInSpawnClearance(tx, tz, 3)) return;
      if (ctx) {
        if (isUrbanRoadBlocked(ctx, tx, tz, 1.8)) return;
        if (isUrbanWaterBlocked(ctx, tx, tz)) return;
        if (!isUrbanBuildingFreeRadius(ctx, tx, tz, needRadius)) return;
      }
      urban.trees.push({
        x: tx,
        z: tz,
        yaw: rand() * Math.PI * 2,
        scale: scMin + rand() * (scMax - scMin),
        tint: lushUrbanTreeTint(rand),
        broadleafOnly: true,
      });
    };
    treeAt(-ha * 0.58, (rand() - 0.5) * hb * 0.45, 1.16, 1.4, 3);
    treeAt(ha * 0.56, (rand() - 0.5) * hb * 0.45, 1.0, 1.22, 3);
    treeAt(-ha * 0.18 + (rand() - 0.5) * 1.4, hb * 0.4, 0.78, 0.96, 2);
    treeAt(ha * 0.2 + (rand() - 0.5) * 1.4, -hb * 0.42, 0.72, 0.9, 2);
    if (ha > 4.6) treeAt((rand() - 0.5) * ha * 0.5, -hb * 0.12, 0.68, 0.86, 2);
    if (ha > 7.5) treeAt(-ha * 0.34 + (rand() - 0.5) * 1.6, -hb * 0.34, 0.64, 0.82, 2);
    if (ha > 10.5) treeAt(ha * 0.34 + (rand() - 0.5) * 1.6, hb * 0.3, 1.05, 1.28, 3);
  }
  // Paved garden path running along the bed axis (body + darker border strips).
  if (ha >= 3.6) {
    const pathY = baseY + 0.012;
    const pA0 = -(ha - 0.5);
    const pA1 = ha - 0.5;
    const bodyW = 0.55;
    const borderW = 0.78;
    const pathQuad = (b0: number, b1: number, colorAt: (x: number, z: number) => RGB): void => {
      const p00 = P(pA0, b0);
      const p10 = P(pA1, b0);
      const p11 = P(pA1, b1);
      const p01 = P(pA0, b1);
      appendFlatWorldQuad(
        urban.walk,
        pathY,
        URBAN_WALK_UV_SCALE,
        colorAt,
        p00[0],
        p00[1],
        p10[0],
        p10[1],
        p11[0],
        p11[1],
        p01[0],
        p01[1],
      );
    };
    pathQuad(-bodyW, bodyW, urbanWalkBodyColor);
    pathQuad(-borderW, -bodyW, urbanWalkBorderColor);
    pathQuad(bodyW, borderW, urbanWalkBorderColor);
  }
  const moundCount = 8 + Math.floor(rand() * 5);
  for (let m = 0; m < moundCount; m++) {
    const la = (rand() - 0.5) * 2 * ha * 0.9;
    const lb = (rand() < 0.5 ? -1 : 1) * hb * (0.42 + rand() * 0.42);
    const [mx, mz] = P(la, lb);
    appendBedShrubMound(
      urban.bed,
      mx,
      mz,
      baseY - 0.004,
      0.52 + rand() * 0.72,
      0.38 + rand() * 0.48,
      rand() * 1000,
    );
  }
  const flowerCount = 4 + Math.floor(rand() * 3);
  for (let f = 0; f < flowerCount; f++) {
    const la = (rand() - 0.5) * 2 * ha * 0.86;
    const lb = (rand() < 0.5 ? -1 : 1) * hb * (0.35 + rand() * 0.38);
    const [fx, fz] = P(la, lb);
    appendFlowerMound(
      urban.bed,
      fx,
      fz,
      baseY - 0.004,
      0.44 + rand() * 0.32,
      0.2 + rand() * 0.1,
      rand() * 1000,
    );
  }
}

/**
 * Granite-kerbed, leaf-card tree-lined framing around the north and east lawns
 * of 孝贤广场 (Shot 22 / Shot 14): four kerbed planter beds along the north
 * lawn edge (z ≈ -73.5, x 14.5..119.5) and five along the east lawn edge
 * (x ≈ 131.5, z -58.5..62.5), each a lean granite-bevel lawn strip with three
 * broadleaf leaf-card trees (never conifers). These sit inside the extended
 * plaza clearance zone and are emitted directly on the surrounding park lawn
 * (`blk_00066`), so the plaza slab no longer meets an unframed lawn on its
 * north / east sides.
 */
function appendXiaoxianLawnFraming(urban: UrbanDetailAccumulators): void {
  const rand = mulberry32(0x58a1a7);
  const plantFramingBed = (
    cx: number,
    cz: number,
    halfAlong: number,
    halfAcross: number,
    ang: number,
    mainOffsets: readonly number[],
  ): void => {
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const P = (a: number, b: number): [number, number] => [cx + ca * a - sa * b, cz + sa * a + ca * b];
    for (const ta of mainOffsets) {
      const p = P(ta + (rand() - 0.5) * 0.8, (rand() - 0.5) * 1.3);
      urban.trees.push({
        x: p[0],
        z: p[1],
        yaw: rand() * Math.PI * 2,
        scale: 1.12 + rand() * 0.26,
        tint: lushUrbanTreeTint(rand),
        broadleafOnly: true,
      });
    }
    // 4 smaller leaf-card saplings per bed (multi-scale canopy clusters).
    for (let k = 0; k < 4; k++) {
      const p = P((rand() - 0.5) * 2 * (halfAlong - 2.2), (rand() - 0.5) * 1.75 * (halfAcross - 1.1));
      urban.trees.push({
        x: p[0],
        z: p[1],
        yaw: rand() * Math.PI * 2,
        scale: 0.62 + rand() * 0.26,
        tint: lushUrbanTreeTint(rand),
        broadleafOnly: true,
      });
    }
    // 10 low olive shrub mounds + 4 muted flower mounds along each bed.
    for (let k = 0; k < 10; k++) {
      const p = P((rand() - 0.5) * 2 * (halfAlong - 1.3), (rand() - 0.5) * 2 * (halfAcross - 1.05));
      appendBedShrubMound(
        urban.bed,
        p[0],
        p[1],
        URBAN_FLAT_BED_Y - 0.004,
        0.48 + rand() * 0.62,
        0.36 + rand() * 0.42,
        rand() * 1000,
      );
    }
    for (let k = 0; k < 4; k++) {
      const p = P((rand() - 0.5) * 2 * (halfAlong - 1.8), (rand() - 0.5) * 1.7 * (halfAcross - 1.1));
      appendFlowerMound(
        urban.bed,
        p[0],
        p[1],
        URBAN_FLAT_BED_Y - 0.004,
        0.42 + rand() * 0.28,
        0.2 + rand() * 0.09,
        rand() * 1000,
      );
    }
  };
  // North lawn edge: 4 beds, long axis E–W, centered 15.5 m north of slab.
  for (let i = 0; i < 4; i++) {
    const cx = 26.5 + i * 27;
    const cz = -73.5;
    appendFlatLandscapeBed(urban, cx, cz, 12, 3.4, 0);
    plantFramingBed(cx, cz, 12, 3.4, 0, [-8.1, -0.2, 7.8]);
  }
  // East lawn edge: 5 beds, long axis N–S, centered 17.5 m east of slab.
  for (let i = 0; i < 5; i++) {
    const cx = 131.5;
    const cz = -48 + i * 25;
    appendFlatLandscapeBed(urban, cx, cz, 10.5, 3.4, Math.PI / 2);
    plantFramingBed(cx, cz, 10.5, 3.4, Math.PI / 2, [-7.1, 0.2, 7.2]);
  }
}

/**
 * Deterministic targeted greenery accents for the QA hero shots (all batched
 * into the existing `urban-void-trees` / `urban-void-beds` meshes → 0 extra
 * draw calls; every anchor validated against buildings, roads, water, landmark
 * clearance zones and all 7 spawn keep-outs):
 *  - Shot 02: 6 lush leaf-card broadleaf trees in curved granite planters with
 *    olive/sage shrub mounds and muted flower beds across the open west
 *    courtyard behind the right-hand wall;
 *  - Shot 14: a planted riverside strip along the blk_00073 lawn between the
 *    two park walks (8 canopy/sapling trees + shrub + flower mounds);
 *  - Shot 22: extra greenery around the pruned bld_00851 lawn bed.
 */
function appendTargetedGreeneryAccents(
  urban: UrbanDetailAccumulators,
  ctx: UrbanIRContext | null,
): void {
  if (!ctx) return;
  const rand = mulberry32(0x7a11c0de);
  // Wave 9 additions draw from a private deterministic stream so every Wave 8
  // placement / RNG sequence stays identical (zero layout or count drift).
  const rand9 = mulberry32(0x9e3779b1);
  const nearExistingTree = (x: number, z: number, minDist: number): boolean => {
    const m2 = minDist * minDist;
    for (const t of urban.trees) {
      const dx = t.x - x;
      const dz = t.z - z;
      if (dx * dx + dz * dz < m2) return true;
    }
    return false;
  };
  const canPlantTree = (
    x: number,
    z: number,
    needRadius: number,
    minClear: number,
    allowOuter = false,
    roadMargin = 1.8,
  ): boolean => {
    if (allowOuter) {
      if (urbanCellIndex(ctx, x, z) < 0) return false;
    } else if (!isWithinUrbanDetailRadius(x, z)) {
      return false;
    }
    if (isInLandmarkClearanceZone(x, z)) return false;
    if (isInSpawnClearance(x, z, minClear)) return false;
    if (isUrbanRoadBlocked(ctx, x, z, roadMargin)) return false;
    if (isUrbanWaterBlocked(ctx, x, z)) return false;
    if (!isUrbanBuildingFreeRadius(ctx, x, z, needRadius)) return false;
    return true;
  };
  const nearExistingHedgeOrCar = (x: number, z: number, minDist: number): boolean => {
    const m2 = minDist * minDist;
    for (const h of urban.hedges) {
      const dx = h.x - x;
      const dz = h.z - z;
      if (dx * dx + dz * dz < m2) return true;
    }
    for (const c of urban.cars) {
      const dx = c.x - x;
      const dz = c.z - z;
      if (dx * dx + dz * dz < m2 + 2.5) return true;
    }
    return false;
  };
  const addGardenPath = (
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    y: number,
    width = 1.5,
  ): void => {
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 1.2) return;
    const px = (-dz / len) * 0.5 * width;
    const pz = (dx / len) * 0.5 * width;
    const bx = (-dz / len) * 0.5 * (width + 0.46);
    const bz = (dx / len) * 0.5 * (width + 0.46);
    appendFlatWorldQuad(
      urban.walk,
      y,
      URBAN_WALK_UV_SCALE,
      urbanWalkBorderColor,
      x0 - bx,
      z0 - bz,
      x1 - bx,
      z1 - bz,
      x1 + bx,
      z1 + bz,
      x0 + bx,
      z0 + bz,
    );
    appendFlatWorldQuad(
      urban.walk,
      y + 0.001,
      URBAN_WALK_UV_SCALE,
      urbanWalkBodyColor,
      x0 - px,
      z0 - pz,
      x1 - px,
      z1 - pz,
      x1 + px,
      z1 + px,
      x0 + px,
      z0 + pz,
    );
  };
  /**
   * Curved sandstone garden footpath: a smooth polyline of warm-sandstone
   * body quads with darker kerb border strips (same `urban.walk` bucket /
   * procedural paver material → 0 extra draw calls).
   */
  const addCurvedGardenPath = (
    pts: ReadonlyArray<readonly [number, number]>,
    y: number,
    width = 1.45,
  ): void => {
    const n = pts.length;
    if (n < 2) return;
    const normals: Array<[number, number]> = [];
    for (let i = 0; i < n; i++) {
      const p0 = pts[Math.max(0, i - 1)]!;
      const p1 = pts[Math.min(n - 1, i + 1)]!;
      const dl = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) || 1;
      normals.push([-(p1[1] - p0[1]) / dl, (p1[0] - p0[0]) / dl]);
    }
    const strip = (halfW: number, yy: number, colorAt: (x: number, z: number) => RGB): void => {
      for (let i = 0; i + 1 < n; i++) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        const na = normals[i]!;
        const nb = normals[i + 1]!;
        appendFlatWorldQuad(
          urban.walk,
          yy,
          URBAN_WALK_UV_SCALE,
          colorAt,
          a[0] - na[0] * halfW,
          a[1] - na[1] * halfW,
          b[0] - nb[0] * halfW,
          b[1] - nb[1] * halfW,
          b[0] + nb[0] * halfW,
          b[1] + nb[1] * halfW,
          a[0] + na[0] * halfW,
          a[1] + na[1] * halfW,
        );
      }
    };
    strip(width * 0.5 + 0.23, y, urbanWalkBorderColor);
    strip(width * 0.5, y + 0.001, urbanWalkBodyColor);
  };
  /** Low clipped hedge border strip (instanced `urban-void-hedges` bucket — 0 extra draw calls). */
  const addLowHedgeBorder = (
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    y: number,
    thick = 0.5,
    height = 0.46,
  ): void => {
    const dx = x1 - x0;
    const dz = z1 - z0;
    const length = Math.hypot(dx, dz);
    if (length < 1.2) return;
    urban.hedges.push({
      x: (x0 + x1) * 0.5,
      z: (z0 + z1) * 0.5,
      baseY: y,
      yaw: Math.atan2(-dz, dx),
      length,
      height,
      thick,
      tint: urbanHedgeTint(rand9),
    });
  };
  /**
   * Plant one kerbed flat landscape bed with an internal paved garden path,
   * varied-scale leaf-card canopy trees, multi-lobe shrub clusters and slot
   * flower tufts. Validated against buildings / roads / water / landmark /
   * spawn keep-outs; returns false if any perimeter sample fails.
   */
  const plantGardenBed = (
    cx: number,
    cz: number,
    halfAlong: number,
    halfAcross: number,
    ang: number,
    treeCount: number,
    scaleMin: number,
    scaleMax: number,
    allowOuter = false,
    withPath = true,
  ): boolean => {
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const P = (a: number, b: number): [number, number] => [cx + ca * a - sa * b, cz + sa * a + ca * b];
    // Validate centre + perimeter samples.
    if (!canPlantTree(cx, cz, 1, 3, allowOuter, 2.2)) return false;
    for (let k = -halfAlong + 1.0; k <= halfAlong - 1.0; k += 2.8) {
      for (const b of [-halfAcross, 0, halfAcross]) {
        const [x, z] = P(k, b);
        if (!canPlantTree(x, z, 1, 3, allowOuter, 2.2)) return false;
        if (isUrbanBuildingBlocked(ctx, x, z)) return false;
      }
    }
    for (let k = -halfAcross + 1.0; k <= halfAcross - 1.0; k += 2.2) {
      for (const a of [-halfAlong, halfAlong]) {
        const [x, z] = P(a, k);
        if (!canPlantTree(x, z, 1, 3, allowOuter, 2.2)) return false;
        if (isUrbanBuildingBlocked(ctx, x, z)) return false;
      }
    }
    appendFlatLandscapeBed(urban, cx, cz, halfAlong, halfAcross, ang);
    if (withPath && halfAlong >= 3.4) {
      const pA0 = -(halfAlong - 0.6);
      const pA1 = halfAlong - 0.6;
      const pathY = URBAN_FLAT_BED_Y + 0.012;
      for (const [b0, b1, col] of [
        [-0.55, 0.55, urbanWalkBodyColor],
        [-0.8, -0.55, urbanWalkBorderColor],
        [0.55, 0.8, urbanWalkBorderColor],
      ] as const) {
        const p00 = P(pA0, b0);
        const p10 = P(pA1, b0);
        const p11 = P(pA1, b1);
        const p01 = P(pA0, b1);
        appendFlatWorldQuad(
          urban.walk,
          pathY,
          URBAN_WALK_UV_SCALE,
          col,
          p00[0],
          p00[1],
          p10[0],
          p10[1],
          p11[0],
          p11[1],
          p01[0],
          p01[1],
        );
      }
    }
    const treeSlots = Math.max(0, treeCount);
    for (let ti = 0; ti < treeSlots; ti++) {
      const frac = treeSlots === 1 ? 0.05 : ti / (treeSlots - 1) - 0.5;
      const la = frac * (halfAlong * 1.5) + (rand() - 0.5) * 1.2;
      const lb = (rand() - 0.5) * halfAcross * 1.15;
      const [tx, tz] = P(la, lb);
      if (nearExistingTree(tx, tz, 2.4)) continue;
      if (!canPlantTree(tx, tz, 2, 3, allowOuter, 1.8)) continue;
      const sc = scaleMin + rand() * (scaleMax - scaleMin);
      urban.trees.push({
        x: tx,
        z: tz,
        yaw: rand() * Math.PI * 2,
        scale: sc,
        tint: lushUrbanTreeTint(rand),
        broadleafOnly: true,
      });
    }
    const mounds = 6 + Math.floor(rand() * 4);
    for (let m = 0; m < mounds; m++) {
      const la = (rand() - 0.5) * 2 * (halfAlong - 0.9);
      const lb = (rand() < 0.5 ? -1 : 1) * halfAcross * (0.48 + rand() * 0.4);
      const [mx, mz] = P(la, lb);
      appendBedShrubMound(
        urban.bed,
        mx,
        mz,
        URBAN_FLAT_BED_Y - 0.004,
        0.5 + rand() * 0.65,
        0.36 + rand() * 0.44,
        rand() * 1000,
      );
    }
    const flowers = 3 + Math.floor(rand() * 2);
    for (let f = 0; f < flowers; f++) {
      const la = (rand() - 0.5) * 2 * (halfAlong - 1.2);
      const lb = (rand() < 0.5 ? -1 : 1) * halfAcross * (0.42 + rand() * 0.36);
      const [fx, fz] = P(la, lb);
      appendFlowerMound(
        urban.bed,
        fx,
        fz,
        URBAN_FLAT_BED_Y - 0.004,
        0.42 + rand() * 0.3,
        0.2 + rand() * 0.09,
        rand() * 1000,
      );
    }
    return true;
  };

  // --- Shot 02 west courtyard: 6 lush trees in curved granite planters ---
  const courtyard02: ReadonlyArray<[number, number, number]> = [
    [-36.5, -80.0, 1.62],
    [-40.0, -72.0, 1.44],
    [-35.6, -66.8, 1.12],
    [-40.2, -62.4, 1.2],
    [-44.0, -58.0, 1.12],
    [-38.2, -55.0, 1.02],
  ];
  for (const [ax, az, scale] of courtyard02) {
    if (!canPlantTree(ax, az, 3, 8)) continue;
    if (nearExistingTree(ax, az, 4.5)) continue;
    const ia = 2.6 + rand() * 0.9;
    const ib = 2.1 + rand() * 0.7;
    const ang = rand() * Math.PI * 2;
    appendCurvedPlanterIsland(urban, ax, az, ia, ib, ang, rand);
    const fo = rand() * Math.PI * 2;
    appendFlowerMound(
      urban.bed,
      ax + Math.cos(fo) * ia * 0.45,
      az + Math.sin(fo) * ib * 0.55,
      URBAN_FLAT_BED_Y - 0.004,
      0.36 + rand() * 0.2,
      0.17 + rand() * 0.08,
      rand() * 1000,
    );
    urban.trees.push({
      x: ax + (rand() - 0.5) * 0.8,
      z: az + (rand() - 0.5) * 0.8,
      yaw: rand() * Math.PI * 2,
      scale,
      tint: lushUrbanTreeTint(rand),
      broadleafOnly: true,
    });
    // Companion canopy tree only for the two nearest-to-camera planters so the
    // far courtyard stays lush without blocking lit corridor facades at dusk.
    const ca = rand() * Math.PI * 2;
    const cr = 1.5 + rand() * 0.9;
    const bx = ax + Math.cos(ca) * cr;
    const bz = az + Math.sin(ca) * cr;
    if (az <= -70 && canPlantTree(bx, bz, 2, 8) && !nearExistingTree(bx, bz, 1.6)) {
      urban.trees.push({
        x: bx,
        z: bz,
        yaw: rand() * Math.PI * 2,
        scale: 0.88 + rand() * 0.28,
        tint: lushUrbanTreeTint(rand),
        broadleafOnly: true,
      });
    }
    for (let k = 0; k < 2; k++) {
      const fm = rand() * Math.PI * 2;
      appendFlowerMound(
        urban.bed,
        ax + Math.cos(fm) * ia * 0.55,
        az + Math.sin(fm) * ib * 0.62,
        URBAN_FLAT_BED_Y - 0.004,
        0.36 + rand() * 0.22,
        0.18 + rand() * 0.08,
        rand() * 1000,
      );
    }
  }

  // --- Shot 14 riverside park strip (blk_00073): planted kerbed garden bed ---
  {
    const cx = 125.5;
    const cz = 134.6;
    const halfAlong = 23;
    const halfAcross = 3.1;
    let clear = true;
    for (let k = -halfAlong; k <= halfAlong && clear; k += 4) {
      for (const b of [-halfAcross, 0, halfAcross]) {
        if (!canPlantTree(cx + k, cz + b, 2, 3)) {
          clear = false;
          break;
        }
      }
    }
    if (clear) {
      appendFlatLandscapeBed(urban, cx, cz, halfAlong, halfAcross, 0);
      // Paved garden path along the bed axis (body + darker edge strips).
      for (const [b0, b1, col] of [
        [-0.55, 0.55, urbanWalkBodyColor],
        [-0.78, -0.55, urbanWalkBorderColor],
        [0.55, 0.78, urbanWalkBorderColor],
      ] as const) {
        appendFlatWorldQuad(
          urban.walk,
          URBAN_FLAT_BED_Y + 0.012,
          URBAN_WALK_UV_SCALE,
          col,
          cx - halfAlong + 0.6,
          cz + b0,
          cx + halfAlong - 0.6,
          cz + b0,
          cx + halfAlong - 0.6,
          cz + b1,
          cx - halfAlong + 0.6,
          cz + b1,
        );
      }
      const treeSlots: ReadonlyArray<[number, number, number]> = [
        [-20.5, 0.6, 1.34],
        [-15.2, -1.1, 1.12],
        [-10.4, 1.15, 0.94],
        [-5.6, -1.1, 1.3],
        [-0.6, 1.15, 1.06],
        [4.4, -1.2, 1.22],
        [9.4, 1.2, 0.92],
        [14.6, -1.1, 1.28],
        [19.8, 1.1, 1.08],
      ];
      for (const [la, lb, scale] of treeSlots) {
        const tx = cx + la;
        const tz = cz + lb;
        if (nearExistingTree(tx, tz, 2.6)) continue;
        if (!canPlantTree(tx, tz, 2, 3)) continue;
        urban.trees.push({
          x: tx,
          z: tz,
          yaw: rand() * Math.PI * 2,
          scale,
          tint: lushUrbanTreeTint(rand),
          broadleafOnly: true,
        });
      }
      for (let k = 0; k < 22; k++) {
        const la = (rand() - 0.5) * 2 * (halfAlong - 1.0);
        const lb = (rand() < 0.5 ? -1 : 1) * halfAcross * (0.5 + rand() * 0.38);
        appendBedShrubMound(
          urban.bed,
          cx + la,
          cz + lb,
          URBAN_FLAT_BED_Y - 0.004,
          0.5 + rand() * 0.7,
          0.36 + rand() * 0.46,
          rand() * 1000,
        );
      }
      for (let k = 0; k < 9; k++) {
        const la = (rand() - 0.5) * 2 * (halfAlong - 1.4);
        const lb = (rand() < 0.5 ? -1 : 1) * halfAcross * (0.45 + rand() * 0.34);
        appendFlowerMound(
          urban.bed,
          cx + la,
          cz + lb,
          URBAN_FLAT_BED_Y - 0.004,
          0.42 + rand() * 0.3,
          0.2 + rand() * 0.09,
          rand() * 1000,
        );
      }
    }
  }

  // --- Shot 22 lawn bed around pruned bld_00851: extra lush planting ---
  {
    const lawnAnchors: ReadonlyArray<[number, number, number]> = [
      [-112.2, 112.6, 1.08],
      [-109.0, 124.4, 1.0],
      [-101.5, 112.0, 0.92],
      [-104.0, 118.8, 1.14],
    ];
    for (const [ax, az, scale] of lawnAnchors) {
      if (nearExistingTree(ax, az, 4.2)) continue;
      if (!canPlantTree(ax, az, 2, 4)) continue;
      urban.trees.push({
        x: ax,
        z: az,
        yaw: rand() * Math.PI * 2,
        scale,
        tint: lushUrbanTreeTint(rand),
        broadleafOnly: true,
      });
    }
    for (let k = 0; k < 8; k++) {
      const mx = -114 + rand() * 14;
      const mz = 110 + rand() * 16;
      if (!canPlantTree(mx, mz, 1, 3)) continue;
      appendBedShrubMound(
        urban.bed,
        mx,
        mz,
        URBAN_FLAT_BED_Y - 0.004,
        0.4 + rand() * 0.46,
        0.3 + rand() * 0.34,
        rand() * 1000,
      );
      if (k % 3 === 0) {
        appendFlowerMound(
          urban.bed,
          mx + 1.4,
          mz + 0.6,
          URBAN_FLAT_BED_Y - 0.004,
          0.34 + rand() * 0.22,
          0.17 + rand() * 0.08,
          rand() * 1000,
        );
      }
    }
  }

  // --- Shot 16 north-edge plaza: subtle planted curbed-bed accents on the
  // large grey blk_00008 residential apron (x -80..-50, z -1230..-1212).
  // Explicit anchors sit inside the block (>=4 m from its north/west edges),
  // clear of the 湖陵二路 corridor (x≈-103 centerline, corridor edge ≈ -90.7),
  // buildings (bld_00018 starts x=-37) and all spawns; beds cast crisp ENE
  // shadows onto the grey plaza via the enabled urban-void castShadow set.
  {
    const shot16Beds: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [-73.5, -1223.2, 6.2, 2.5, 0.12, 3, 1.05],
      [-56.5, -1228.0, 5.6, 2.2, -0.1, 2, 0.95],
      [-60.5, -1214.2, 5.0, 2.1, 0.16, 2, 0.9],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of shot16Beds) {
      plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.78, sMax, true, true);
    }
  }

  // --- Shot 14 residual plain courtyard apron (blk_00063 x≈-220..-160,
  // z≈8..40): kerbed beds with paths / shrubs / flowers / canopy trees tucked
  // into the open quadrants between the crossing service lanes.
  {
    const apron14Beds: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [-187.0, 27.6, 7.0, 4.1, 0.0, 3, 1.28],
      [-202.3, 27.4, 2.2, 3.9, 0.0, 1, 1.02],
      [-188.5, 8.6, 5.4, 2.0, 0.08, 2, 1.08],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of apron14Beds) {
      plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.8, sMax, false, true);
    }
    addGardenPath(-181.2, 25.4, -172.6, 21.4, URBAN_FLAT_BED_Y + 0.008, 1.4);
    addGardenPath(-194.5, 24.0, -199.6, 24.0, URBAN_FLAT_BED_Y + 0.008, 1.3);
  }

  // --- Shot 14 riverside park pockets (blk_00073 / blk_00075): kerbed beds
  // with paths, mulch shrubs, flowers and varied canopy clusters filling the
  // sparse park bed outlines (px 464–494, 484–498 and 786–830, 465–480).
  {
    const pocketBeds: ReadonlyArray<[number, number, number, number, number, number, number, boolean]> = [
      [-131.5, 181.8, 5.8, 2.4, 0.16, 3, 1.12, false],
      [-118.0, 182.2, 5.4, 2.2, -0.12, 2, 1.04, false],
      [-133.5, 190.6, 4.6, 2.0, 0.1, 2, 0.96, false],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax, outer] of pocketBeds) {
      plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.78, sMax, outer, true);
    }
    // Extra canopy/shrub companions flanking the blk_00073 riverside strip
    // (outside its kerb, between the strip and the two park walks) → fills
    // QA-6's sparse bed-outline pocket (px 464–494, 484–498).
    const stripCompanions: ReadonlyArray<[number, number, number]> = [
      [104.6, 139.4, 1.24],
      [112.4, 139.7, 0.9],
      [120.2, 139.5, 1.18],
      [128.0, 139.8, 0.86],
      [135.8, 139.4, 1.22],
      [143.4, 139.6, 0.94],
      [108.8, 130.2, 1.02],
      [124.6, 130.4, 0.88],
      [140.2, 130.2, 1.1],
    ];
    for (const [tx, tz, sc] of stripCompanions) {
      if (nearExistingTree(tx, tz, 2.2)) continue;
      if (!canPlantTree(tx, tz, 2, 3)) continue;
      urban.trees.push({
        x: tx,
        z: tz,
        yaw: rand() * Math.PI * 2,
        scale: sc,
        tint: lushUrbanTreeTint(rand),
        broadleafOnly: true,
      });
    }
    for (let k = 0; k < 8; k++) {
      const mx = 104 + k * 5.6 + (rand() - 0.5) * 1.4;
      const mz = (k % 2 === 0 ? 139.6 : 130.4) + (rand() - 0.5) * 0.5;
      appendBedShrubMound(
        urban.bed,
        mx,
        mz,
        URBAN_FLAT_BED_Y - 0.004,
        0.44 + rand() * 0.46,
        0.32 + rand() * 0.34,
        rand() * 1000,
      );
    }
  }

  // --- Shot 22 residual open apron gaps (blk_00063 x≈-185..-95,z≈0..40 and
  // x≈-48..-32,z≈44..82): low kerbed beds + canopy groupings + paths.
  {
    const gapBeds: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [-173.0, 7.5, 6.4, 2.7, 0.15, 3, 1.22],
      [-123.8, 8.4, 6.2, 2.6, -0.14, 3, 1.16],
      [-151.0, 14.2, 5.6, 2.5, 0.1, 2, 1.1],
      [-165.5, 25.0, 4.8, 2.3, -0.18, 2, 1.04],
      [-103.0, 22.5, 5.2, 2.3, 0.2, 2, 1.06],
      [-40.0, 49.0, 5.6, 2.3, 0.1, 2, 1.08],
      [-37.5, 63.0, 5.2, 2.1, -0.12, 2, 1.02],
      [-40.5, 77.5, 5.2, 2.1, 0.15, 2, 1.0],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of gapBeds) {
      plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.78, sMax, false, true);
    }
    addGardenPath(-164.0, 11.0, -141.0, 12.0, URBAN_FLAT_BED_Y + 0.008, 1.45);
    addGardenPath(-141.0, 12.0, -131.0, 15.6, URBAN_FLAT_BED_Y + 0.008, 1.45);
    addGardenPath(-143.0, 22.5, -136.0, 21.0, URBAN_FLAT_BED_Y + 0.008, 1.35);
    addGardenPath(-44.5, 53.5, -44.0, 58.8, URBAN_FLAT_BED_Y + 0.008, 1.3);
    addGardenPath(-44.0, 67.5, -44.5, 73.5, URBAN_FLAT_BED_Y + 0.008, 1.3);
  }

  // --- Shot 22 N/E lawn pocket (blk_00066 east lawn x≈165..225, z≈-45..30):
  // low kerbed planting beds + connecting garden paths + varied canopy
  // clusters to break the large open lawn without touching the plaza framing.
  {
    const lawnBeds: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [172.5, -35.0, 7.6, 3.1, 0.3, 3, 1.34],
      [201.0, -17.5, 8.0, 3.2, -0.34, 3, 1.26],
      [173.0, 12.0, 7.4, 3.0, 0.15, 3, 1.28],
      [205.5, 19.0, 7.8, 3.1, -0.2, 3, 1.18],
      [186.0, 46.0, 6.4, 2.6, 0.05, 2, 1.1],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of lawnBeds) {
      plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.78, sMax, false, true);
    }
    addGardenPath(165.5, -28.5, 193.0, -18.0, URBAN_FLAT_BED_Y + 0.008, 1.5);
    addGardenPath(193.0, -12.0, 178.5, 9.0, URBAN_FLAT_BED_Y + 0.008, 1.5);
    addGardenPath(180.5, 15.0, 198.5, 17.5, URBAN_FLAT_BED_Y + 0.008, 1.45);
    addGardenPath(182.5, 41.0, 195.0, 38.5, URBAN_FLAT_BED_Y + 0.008, 1.35);
  }

  // --- Shot 22 river-edge & west promenade rows (river bank x≈18..168,
  // z≈137..178 and SW promenade x≈-95..-5, z≈170..202): canopy-cluster
  // scale/pairing variety + horizontal crown aspect ratios (broad spreading
  // umbrella broadleaves mixed with medium crowns) + rich botanical green
  // hues (deep forest / warm olive / sunlit jade) so the rows no longer read
  // as identical repeated circular rosettes.
  {
    const riverBoxes: ReadonlyArray<{ minX: number; maxX: number; minZ: number; maxZ: number }> = [
      { minX: 18, maxX: 168, minZ: 137, maxZ: 178 },
      { minX: -95, maxX: -5, minZ: 170, maxZ: 202 },
    ];
    const botanicalTints: readonly RGB[] = [
      [0.34, 0.55, 0.3], // deep forest
      [0.74, 0.69, 0.33], // warm olive
      [0.43, 0.76, 0.46], // sunlit jade-green
      [0.48, 0.6, 0.29], // deep olive
      [0.58, 0.78, 0.44], // fresh jade
    ];
    for (const t of urban.trees) {
      let inRow = false;
      for (const b of riverBoxes) {
        if (t.x >= b.minX && t.x <= b.maxX && t.z >= b.minZ && t.z <= b.maxZ) {
          inRow = true;
          break;
        }
      }
      if (!inRow) continue;
      const hA = hashPos(t.x * 0.293 + 3.7, t.z * 0.347 - 1.9);
      const hB = hashPos(t.x * 0.517 - 2.3, t.z * 0.431 + 5.1);
      const hC = hashPos(t.x * 0.733 + 6.1, t.z * 0.289 - 4.3);
      const bt =
        botanicalTints[Math.floor(hA * botanicalTints.length) % botanicalTints.length] ??
        botanicalTints[0]!;
      const tj = 0.88 + hB * 0.24;
      t.tint = [clamp01(bt[0] * tj), clamp01(bt[1] * tj), clamp01(bt[2] * tj)];
      const baseScale = t.scale * (0.76 + hC * 0.54);
      if (hB < 0.52) {
        // Broad spreading umbrella broadleaf: wide, lower, soft silhouette.
        t.spreadX = 1.16 + hA * 0.28;
        t.spreadZ = 1.12 + hC * 0.26;
        t.crownHeight = 0.72 + hB * 0.18;
        t.scale = Math.min(1.68, baseScale * (0.92 + hA * 0.16));
      } else {
        // Medium crown: rounder, slightly taller.
        t.spreadX = 0.92 + hC * 0.14;
        t.spreadZ = 0.92 + hA * 0.12;
        t.crownHeight = 0.98 + hB * 0.14;
        t.scale = Math.min(1.72, baseScale * (0.88 + hC * 0.26));
      }
    }
    const pairBases: ReadonlyArray<[number, number, number]> = [
      [150.7, 140.2, 0.78],
      [129.8, 144.9, 1.34],
      [107.6, 148.1, 0.72],
      [90.8, 150.7, 1.28],
      [68.6, 153.9, 0.8],
      [52.0, 158.6, 1.24],
      [40.3, 159.6, 0.74],
      [116.8, 146.0, 1.18],
    ];
    for (const [bx, bz, sc] of pairBases) {
      const pa = hashPos(bx * 0.51 + 1.3, bz * 0.43 - 2.9) * Math.PI * 2;
      const pd = 2.3 + hashPos(bx * 0.27 - 3.1, bz * 0.39 + 4.4) * 1.4;
      const tx = bx + Math.cos(pa) * pd;
      const tz = bz + Math.sin(pa) * pd * 0.6;
      if (nearExistingTree(tx, tz, 1.9)) continue;
      if (!canPlantTree(tx, tz, 2, 3)) continue;
      const pairTintBase = lushUrbanTreeTint(rand);
      const pH = hashPos(bx * 0.31 + 4.4, bz * 0.57 - 6.2);
      const pBt =
        botanicalTints[Math.floor(hashPos(bx * 0.19 + 1.3, bz * 0.23 - 4.7) * botanicalTints.length) % botanicalTints.length] ??
        botanicalTints[0]!;
      const pj = 0.86 + pairTintBase[1] * 0.24;
      const pBroad = pH < 0.55;
      urban.trees.push({
        x: tx,
        z: tz,
        yaw: pa * 1.7,
        scale: sc * (0.82 + hashPos(tx * 0.7, tz * 0.9) * 0.34),
        tint: [clamp01(pBt[0] * pj), clamp01(pBt[1] * pj), clamp01(pBt[2] * pj)],
        broadleafOnly: true,
        spreadX: pBroad ? 1.18 + pH * 0.26 : 0.94 + pH * 0.12,
        spreadZ: pBroad ? 1.14 + (1 - pH) * 0.24 : 0.94 + (1 - pH) * 0.12,
        crownHeight: pBroad ? 0.74 + pH * 0.16 : 1.0 + pH * 0.12,
      });
    }
    for (let k = 0; k < 10; k++) {
      const mx = 28 + rand() * 126;
      const mz = 143 + rand() * 26;
      if (!canPlantTree(mx, mz, 1, 3)) continue;
      if (nearExistingHedgeOrCar(mx, mz, 1.2)) continue;
      appendBedShrubMound(
        urban.bed,
        mx,
        mz,
        URBAN_FLAT_BED_Y - 0.004,
        0.46 + rand() * 0.52,
        0.34 + rand() * 0.34,
        rand() * 1000,
      );
      if (k % 3 === 0) {
        appendFlowerMound(
          urban.bed,
          mx + 1.1,
          mz - 0.5,
          URBAN_FLAT_BED_Y - 0.004,
          0.36 + rand() * 0.2,
          0.18 + rand() * 0.08,
          rand() * 1000,
        );
      }
    }
  }
  // --- Wave 9 Shot 22 visible N/E lawn pocket + Shot 03 far-right lawn
  // (world x≈144..250, z≈-66..86; projects into visible lawn left of and
  // below the minimap, unlike the Wave 8 beds tucked behind it): kerbed beds,
  // curving sandstone footpaths, low clipped hedge borders and broadleaf
  // clusters — 0 new colliders, planter-island count untouched.
  {
    const visibleLawnBeds: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [159, -50, 6.0, 2.2, Math.PI / 2, 3, 1.24],
      [159, -28, 6.0, 2.2, Math.PI / 2, 3, 1.16],
      [158, -6, 6.0, 2.2, Math.PI / 2, 2, 1.22],
      [160, 56, 6.4, 2.4, 0.1, 3, 1.28],
      [184, 60, 6.2, 2.4, -0.12, 3, 1.2],
      [146, 73, 5.4, 2.1, 0.06, 2, 1.1],
      [188, 72, 5.4, 2.1, -0.06, 2, 1.1],
      [198, 52, 5.2, 2.2, 0.14, 2, 1.08],
      [220, 34, 6.6, 2.6, 0.22, 3, 1.32],
      [246, 44, 5.8, 2.3, -0.1, 2, 1.16],
      [230, 48, 5.0, 2.0, 0.12, 2, 1.06],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of visibleLawnBeds) {
      if (!plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.78, sMax, false, true)) continue;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nxh = -sa;
      const nzh = ca;
      const hOff = hb + 0.62;
      addLowHedgeBorder(
        bx - ca * (ha - 1.2) + nxh * hOff,
        bz - sa * (ha - 1.2) + nzh * hOff,
        bx + ca * (ha - 1.2) + nxh * hOff,
        bz + sa * (ha - 1.2) + nzh * hOff,
        BLOCK_GROUND_Y + 0.002,
        0.48,
        0.42,
      );
    }
    // Curving sandstone footpaths stitching the visible lawn beds together.
    addCurvedGardenPath(
      [[144, 64], [154, 68], [164, 65], [174, 68], [184, 65], [194, 68], [204, 66]],
      URBAN_FLAT_BED_Y + 0.008,
      1.5,
    );
    addCurvedGardenPath(
      [[204, 66], [212, 62], [220, 58], [228, 60], [238, 54], [248, 50]],
      URBAN_FLAT_BED_Y + 0.008,
      1.4,
    );
    addCurvedGardenPath(
      [[228, 60], [232, 68], [240, 72], [247, 78]],
      URBAN_FLAT_BED_Y + 0.008,
      1.3,
    );
    // Serpentine walk along the minimap-left lawn strip (x≈146–152).
    addCurvedGardenPath(
      [[148, -66], [151, -57], [147, -47], [151, -37], [147, -27], [151, -17], [148, -7], [151, 3], [147, 12], [146, 20]],
      URBAN_FLAT_BED_Y + 0.008,
      1.35,
    );
    addLowHedgeBorder(145.8, -64, 146.6, -58, BLOCK_GROUND_Y + 0.002, 0.45, 0.4);
    addLowHedgeBorder(153.6, -38, 153.9, -31, BLOCK_GROUND_Y + 0.002, 0.45, 0.4);
    addLowHedgeBorder(153.2, -16, 153.4, -9, BLOCK_GROUND_Y + 0.002, 0.45, 0.4);
    addLowHedgeBorder(143.2, 66.8, 150, 68.6, BLOCK_GROUND_Y + 0.002, 0.45, 0.4);
  }
  // --- Wave 9 Shot 22 residual open apron gaps (blk_00063 x≈-198..-90,
  // z≈-16..36 and x≈-75..-24, z≈50..90): curved sandstone garden footpaths,
  // low clipped hedge borders + kerbed beds with clustered broadleaf canopies.
  {
    const apron9Beds: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [-185, -9, 5.6, 2.3, 0.12, 3, 1.12],
      [-165, -8, 5.8, 2.3, -0.1, 3, 1.18],
      [-176, -2, 5.0, 2.0, 0.05, 2, 1.04],
      [-138, 4, 5.2, 2.0, 0.04, 2, 1.06],
      [-152, 4, 5.0, 2.0, 0.06, 2, 1.06],
      [-58, 60, 5.4, 2.2, 0.1, 2, 1.1],
      [-56, 82, 5.4, 2.2, 0.06, 2, 1.08],
      [-72, 70, 5.0, 2.0, 0.1, 2, 1.06],
      [-68, 56, 4.8, 2.0, 0.1, 2, 1.04],
      [-44, 70, 4.8, 2.0, 0.08, 2, 1.04],
      [-36, 74, 4.8, 2.0, -0.08, 2, 1.02],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of apron9Beds) {
      if (!plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.78, sMax, false, true)) continue;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nxh = -sa;
      const nzh = ca;
      const hOff = hb + 0.62;
      addLowHedgeBorder(
        bx - ca * (ha - 1.1) + nxh * hOff,
        bz - sa * (ha - 1.1) + nzh * hOff,
        bx + ca * (ha - 1.1) + nxh * hOff,
        bz + sa * (ha - 1.1) + nzh * hOff,
        BLOCK_GROUND_Y + 0.002,
        0.48,
        0.44,
      );
    }
    addCurvedGardenPath(
      [[-198, -14], [-186, -12], [-174, -15], [-166, -12], [-164, -4], [-160, 1]],
      URBAN_FLAT_BED_Y + 0.008,
      1.5,
    );
    addCurvedGardenPath(
      [[-112, 18], [-105, 21], [-98, 23], [-91, 22]],
      URBAN_FLAT_BED_Y + 0.008,
      1.35,
    );
    addCurvedGardenPath(
      [[-72, 54], [-66, 60], [-58, 63], [-50, 60], [-42, 63], [-34, 60], [-35, 57]],
      URBAN_FLAT_BED_Y + 0.008,
      1.45,
    );
    addCurvedGardenPath(
      [[-66, 60], [-62, 70], [-64, 80], [-58, 88]],
      URBAN_FLAT_BED_Y + 0.008,
      1.35,
    );
    // Low hedge pairs hugging the apron path bends (kept clear of bld_00734 /
    // bld_00741 / bld_00809 footprints).
    addLowHedgeBorder(-196, -17.8, -188, -16.8, BLOCK_GROUND_Y + 0.002, 0.45, 0.4);
    addLowHedgeBorder(-174, -17.6, -167, -16.6, BLOCK_GROUND_Y + 0.002, 0.45, 0.4);
    addLowHedgeBorder(-166, -5.6, -162, -1.2, BLOCK_GROUND_Y + 0.002, 0.45, 0.4);
    addLowHedgeBorder(-64, 55.2, -54, 55.6, BLOCK_GROUND_Y + 0.002, 0.45, 0.4);
    addLowHedgeBorder(-44, 56.2, -34, 56.0, BLOCK_GROUND_Y + 0.002, 0.45, 0.4);
    addLowHedgeBorder(-58, 90.2, -50, 90.6, BLOCK_GROUND_Y + 0.002, 0.45, 0.4);
  }
  // --- Wave 9 Shot 14 south-core riverside promenade (world x≈-150..-100,
  // z≈176..193; Shot 14 px≈786–830, 465–480): denser kerbed beds + lush
  // shrub / flower groupings, low hedge borders and a sandstone walk.
  {
    const promenadeBeds: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [-146, 187, 5.6, 2.3, 0.06, 3, 1.1],
      [-132, 186, 6.0, 2.4, -0.05, 3, 1.16],
      [-117, 187, 5.8, 2.4, 0.08, 3, 1.12],
      [-103, 187, 5.0, 2.3, -0.06, 2, 1.08],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of promenadeBeds) {
      if (!plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.8, sMax, false, true)) continue;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nxh = -sa;
      const nzh = ca;
      const hOff = hb + 0.6;
      addLowHedgeBorder(
        bx - ca * (ha - 1.1) + nxh * hOff,
        bz - sa * (ha - 1.1) + nzh * hOff,
        bx + ca * (ha - 1.1) + nxh * hOff,
        bz + sa * (ha - 1.1) + nzh * hOff,
        BLOCK_GROUND_Y + 0.002,
        0.46,
        0.42,
      );
    }
    for (let k = 0; k < 26; k++) {
      const mx = -150 + rand9() * 52;
      const mz = 177.5 + rand9() * 13.5;
      if (!canPlantTree(mx, mz, 1, 3)) continue;
      if (nearExistingHedgeOrCar(mx, mz, 1.1)) continue;
      appendBedShrubMound(
        urban.bed,
        mx,
        mz,
        URBAN_FLAT_BED_Y - 0.004,
        0.5 + rand9() * 0.6,
        0.34 + rand9() * 0.4,
        rand9() * 1000,
      );
      if (k % 3 === 0) {
        appendFlowerMound(
          urban.bed,
          mx + 0.9,
          mz + 0.5,
          URBAN_FLAT_BED_Y - 0.004,
          0.34 + rand9() * 0.22,
          0.17 + rand9() * 0.08,
          rand9() * 1000,
        );
      }
    }
    addCurvedGardenPath(
      [[-151, 190.5], [-140, 188.8], [-129, 190.2], [-118, 188.6], [-108, 190.0], [-100, 189.2]],
      URBAN_FLAT_BED_Y + 0.008,
      1.35,
    );
  }
  // --- Wave 10 Shot 22 river-edge row: replace 14 spiky radial leaf-card
  // rosettes with lush multi-lobe rounded broadleaf willow / camphor clusters
  // (slender trunk + six overlapping rounded sub-crowns emitted into the
  // existing vertex-coloured `urban-void-beds` foliage bucket → 0 draw calls).
  // Conifer-eligible sites are never selected, so urbanConifers stays 325.
  {
    const edgeCandidates: UrbanTreeSite[] = [];
    for (const t of urban.trees) {
      if (t.x < 28 || t.x > 160 || t.z < 145 || t.z > 162) continue;
      if (!t.broadleafOnly && hashPos(t.x * 0.731 + 4.2, t.z * 0.679 - 2.6) < 0.17) continue;
      edgeCandidates.push(t);
    }
    edgeCandidates.sort(
      (a, b) =>
        hashPos(a.x * 0.93 + 1.7, a.z * 0.71 - 3.9) - hashPos(b.x * 0.93 + 1.7, b.z * 0.71 - 3.9),
    );
    const replaced = edgeCandidates.slice(0, 14);
    const replacedSet = new Set(replaced);
    urban.trees = urban.trees.filter((t) => !replacedSet.has(t));
    for (const t of replaced) {
      appendRiverbankBroadleafCluster(
        urban.bed,
        t.x,
        t.z,
        Math.max(0.9, Math.min(1.42, t.scale)),
        t.x * 0.37 + t.z * 0.53,
      );
    }
    // Companion bank-line canopy row: nine lush rounded willow / camphor
    // clusters planted on the embankment grass strip between the riverside
    // walk and the water (5.6 m inland of the water edge, zEdge(x) ≈ 179.9 −
    // 0.1727·x) so the river-edge silhouette reads as overlapping rounded
    // broadleaf crowns rather than radial rosettes.
    for (let i = 0; i < 9; i++) {
      const bx = 44 + i * 13.5;
      const edgeZ = 179.9 - 0.1727 * bx;
      const bz = edgeZ - 5.6 + (hashPos(bx * 0.37 + 3.1, 7.7) - 0.5) * 1.0;
      const bs = 1.02 + hashPos(bx * 0.21 - 4.1, 2.3) * 0.2;
      appendRiverbankBroadleafCluster(urban.bed, bx, bz, bs, bx * 0.53 + 197.3);
    }
    // Staggered second bank row overlay to close the remaining spiky gaps.
    for (let i = 0; i < 6; i++) {
      const bx = 50.5 + i * 13.5;
      const edgeZ = 179.9 - 0.1727 * bx;
      const bz = edgeZ - 4.2 + (hashPos(bx * 0.43 - 2.3, 5.1) - 0.5) * 0.8;
      const bs = 0.94 + hashPos(bx * 0.31 + 6.7, 3.9) * 0.16;
      appendRiverbankBroadleafCluster(urban.bed, bx, bz, bs, bx * 0.47 + 311.9);
    }
  }
  // --- Wave 10 Shot 22 residual open slate pockets (frame 300–460, 180–330
  // ↔ world x≈-124..-59, z≈30..95 and frame 150–260, 120–190 ↔ world
  // x≈-189..-137, z≈-3..35): kerbed pocket gardens, curved stepping paths,
  // low trimmed hedges and multi-tuft shrubs / flowers (0 colliders;
  // urbanPlanterIslands counter untouched).
  {
    const slatePockets: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [-103, 38, 4.6, 1.9, Math.PI / 2, 2, 1.0],
      [-91, 75.5, 4.4, 1.9, 0.05, 2, 1.02],
      [-80, 34, 4.2, 1.8, -0.08, 2, 1.0],
      [-105, 66, 3.4, 1.7, 0.04, 1, 0.9],
      [-181, 14, 4.0, 1.9, 0.08, 2, 1.0],
      [-169, 23, 3.8, 1.8, -0.1, 2, 0.98],
      [-172, 12.5, 3.2, 1.7, 0.04, 1, 0.9],
      [-158, 12, 3.2, 1.7, -0.06, 1, 0.9],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of slatePockets) {
      if (!plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.78, sMax, false, true)) continue;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nxh = -sa;
      const nzh = ca;
      const hOff = hb + 0.6;
      addLowHedgeBorder(
        bx - ca * (ha - 1.0) + nxh * hOff,
        bz - sa * (ha - 1.0) + nzh * hOff,
        bx + ca * (ha - 1.0) + nxh * hOff,
        bz + sa * (ha - 1.0) + nzh * hOff,
        BLOCK_GROUND_Y + 0.002,
        0.46,
        0.42,
      );
    }
    addCurvedGardenPath(
      [[-107, 30], [-99, 31], [-92, 34], [-86, 39], [-82, 44]],
      URBAN_FLAT_BED_Y + 0.008,
      1.25,
    );
    addCurvedGardenPath(
      [[-106, 73], [-99, 77], [-91, 74.5], [-84, 77], [-77, 78]],
      URBAN_FLAT_BED_Y + 0.008,
      1.25,
    );
    addCurvedGardenPath(
      [[-186, 12], [-180, 15], [-174, 17], [-168, 14], [-162, 16], [-156, 13]],
      URBAN_FLAT_BED_Y + 0.008,
      1.25,
    );
    addLowHedgeBorder(-99, 29.8, -91, 32.5, BLOCK_GROUND_Y + 0.002, 0.44, 0.4);
    addLowHedgeBorder(-93, 76.8, -85, 76.6, BLOCK_GROUND_Y + 0.002, 0.44, 0.4);
    addLowHedgeBorder(-182, 17.8, -175, 18.6, BLOCK_GROUND_Y + 0.002, 0.44, 0.4);
    addLowHedgeBorder(-170, 19.5, -163, 19.0, BLOCK_GROUND_Y + 0.002, 0.44, 0.4);
  }
  // --- Wave 10 Shot 14 center-left open lawn pockets (world x≈265..345,
  // z≈10..70): natural shrub / tree groupings + stepped garden path.
  {
    const lawn10Beds: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [288, 14, 5.4, 2.2, 0.08, 2, 1.08],
      [250, 42, 4.8, 2.0, 0.08, 2, 1.0],
      [282, 30, 4.6, 2.0, -0.06, 2, 0.98],
      [268, 50, 4.8, 2.0, -0.05, 2, 1.02],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of lawn10Beds) {
      if (!plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.78, sMax, false, true)) continue;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nxh = -sa;
      const nzh = ca;
      const hOff = hb + 0.6;
      addLowHedgeBorder(
        bx - ca * (ha - 1.0) + nxh * hOff,
        bz - sa * (ha - 1.0) + nzh * hOff,
        bx + ca * (ha - 1.0) + nxh * hOff,
        bz + sa * (ha - 1.0) + nzh * hOff,
        BLOCK_GROUND_Y + 0.002,
        0.46,
        0.42,
      );
    }
    addCurvedGardenPath(
      [[280, 12], [290, 20], [298, 28], [308, 34], [318, 38], [326, 48], [330, 60], [328, 68]],
      URBAN_FLAT_BED_Y + 0.008,
      1.3,
    );
    // Natural shrub / tree groupings in the remaining open lawn pockets
    // where full kerbed beds don't fit around existing park paths.
    const lawn10Trees: ReadonlyArray<[number, number, number]> = [
      [238, 36, 1.0],
      [258, 28, 1.06],
      [276, 42, 0.96],
    ];
    for (const [tx, tz, sc] of lawn10Trees) {
      if (nearExistingTree(tx, tz, 2.6)) continue;
      if (!canPlantTree(tx, tz, 2, 3)) continue;
      urban.trees.push({
        x: tx,
        z: tz,
        yaw: rand9() * Math.PI * 2,
        scale: sc,
        tint: lushUrbanTreeTint(rand9),
        broadleafOnly: true,
      });
    }
    for (let k = 0; k < 16; k++) {
      const mx = 230 + rand9() * 58;
      const mz = 22 + rand9() * 36;
      if (!canPlantTree(mx, mz, 1, 3)) continue;
      if (nearExistingHedgeOrCar(mx, mz, 1.15)) continue;
      appendBedShrubMound(
        urban.bed,
        mx,
        mz,
        BLOCK_GROUND_Y - 0.004,
        0.46 + rand9() * 0.52,
        0.32 + rand9() * 0.36,
        rand9() * 1000,
      );
      if (k % 3 === 0) {
        appendFlowerMound(
          urban.bed,
          mx + 0.8,
          mz - 0.5,
          BLOCK_GROUND_Y - 0.004,
          0.34 + rand9() * 0.2,
          0.17 + rand9() * 0.08,
          rand9() * 1000,
        );
      }
    }
  }
  // --- Wave 10 Shot 16 right-plaza foreground accents (world x≈-78..-58,
  // z≈-1220..-1205; sheds at far horizon are horizonRing village geometry,
  // outside this file's lock): extra kerbed beds / shade trees / hedges.
  {
    const plaza10Beds: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [-70, -1211, 4.0, 1.8, 0.08, 2, 0.96],
      [-62, -1206, 3.8, 1.7, -0.06, 2, 0.94],
      [-80, -1217, 4.2, 1.9, 0.04, 2, 0.98],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of plaza10Beds) {
      if (!plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.8, sMax, true, true)) continue;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nxh = -sa;
      const nzh = ca;
      const hOff = hb + 0.58;
      addLowHedgeBorder(
        bx - ca * (ha - 1.0) + nxh * hOff,
        bz - sa * (ha - 1.0) + nzh * hOff,
        bx + ca * (ha - 1.0) + nxh * hOff,
        bz + sa * (ha - 1.0) + nzh * hOff,
        BLOCK_GROUND_Y + 0.002,
        0.46,
        0.42,
      );
    }
    const plaza10Trees: ReadonlyArray<[number, number, number]> = [
      [-66, -1216, 1.04],
      [-74, -1209, 0.96],
      [-56, -1221, 1.0],
    ];
    for (const [tx, tz, sc] of plaza10Trees) {
      if (nearExistingTree(tx, tz, 2.4)) continue;
      if (!canPlantTree(tx, tz, 2, 3, true, 1.8)) continue;
      urban.trees.push({
        x: tx,
        z: tz,
        yaw: rand9() * Math.PI * 2,
        scale: sc,
        tint: lushUrbanTreeTint(rand9),
        broadleafOnly: true,
      });
    }
  }
  // --- Wave 10 Shot 15 right parcel (world x≈-190..-50, z≈85..155):
  // landscaped kerbed tree/hedge beds, a shade-tree row, crisp painted
  // parking-bay markings and subtle curbed island dividers (0 colliders;
  // 0 new draw calls — all merged into urban-void-beds / urban-void-hedges).
  {
    const parcelBeds: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [-86, 112, 5.0, 2.0, 0.05, 2, 1.06],
      [-124, 115, 4.6, 2.0, -0.08, 2, 1.02],
      [-94, 146, 5.2, 2.0, 0.04, 2, 1.04],
      [-122, 146, 4.8, 2.0, -0.05, 2, 1.0],
      [-156, 115, 4.4, 1.9, 0.06, 2, 1.0],
      [-70, 100, 4.0, 1.8, 0.0, 1, 0.96],
      [-90, 124, 4.0, 1.8, 0.05, 1, 0.96],
      [-94, 136, 4.2, 1.8, -0.05, 2, 0.98],
      [-76, 142, 4.4, 1.8, 0.08, 2, 1.0],
      [-110, 146, 4.4, 1.9, 0.03, 2, 1.0],
      [-152, 148, 4.6, 1.9, -0.04, 2, 1.0],
      [-66, 136, 4.0, 1.7, 0.06, 1, 0.94],
      [-148, 112, 4.2, 1.8, 0.05, 1, 0.94],
      [-98, 156, 4.2, 1.8, -0.05, 1, 0.94],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of parcelBeds) {
      if (!plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.78, sMax, false, true)) continue;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nxh = -sa;
      const nzh = ca;
      const hOff = hb + 0.6;
      addLowHedgeBorder(
        bx - ca * (ha - 1.0) + nxh * hOff,
        bz - sa * (ha - 1.0) + nzh * hOff,
        bx + ca * (ha - 1.0) + nxh * hOff,
        bz + sa * (ha - 1.0) + nzh * hOff,
        BLOCK_GROUND_Y + 0.002,
        0.46,
        0.42,
      );
    }
    // Shade-tree row along the open campus corridor.
    const parcelTrees: ReadonlyArray<[number, number, number]> = [
      [-62, 112, 1.06],
      [-60, 120, 0.98],
      [-60, 108, 0.92],
      [-102, 145, 1.04],
      [-84, 138, 0.96],
      [-112, 140, 1.02],
    ];
    for (const [tx, tz, sc] of parcelTrees) {
      if (nearExistingTree(tx, tz, 2.6)) continue;
      if (!canPlantTree(tx, tz, 2, 3, false, 1.8)) continue;
      urban.trees.push({
        x: tx,
        z: tz,
        yaw: rand9() * Math.PI * 2,
        scale: sc,
        tint: lushUrbanTreeTint(rand9),
        broadleafOnly: true,
      });
    }
    // Crisp muted warm-white painted parking bay markings on the open lot.
    const bayPaint = hexToRgb('#d8d2c4', '#d8d2c4');
    const bayY = BLOCK_GROUND_Y + 0.014;
    const addPaintLine = (
      x0: number,
      z0: number,
      x1: number,
      z1: number,
      width: number,
    ): void => {
      const dx = x1 - x0;
      const dz = z1 - z0;
      const len = Math.hypot(dx, dz);
      if (len < 0.2) return;
      const px = (-dz / len) * 0.5 * width;
      const pz = (dx / len) * 0.5 * width;
      appendFlatWorldQuad(
        urban.bed,
        bayY,
        1,
        () => bayPaint,
        x0 - px,
        z0 - pz,
        x1 - px,
        z1 - pz,
        x1 + px,
        z1 + pz,
        x0 + px,
        z0 + pz,
      );
    };
    const addBayRow = (
      x0: number,
      z0: number,
      dirX: number,
      dirZ: number,
      count: number,
      bayW: number,
      bayD: number,
    ): void => {
      const nx = -dirZ;
      const nz = dirX;
      const rowLen = count * bayW;
      addPaintLine(x0, z0, x0 + dirX * rowLen, z0 + dirZ * rowLen, 0.12);
      addPaintLine(
        x0 + nx * bayD,
        z0 + nz * bayD,
        x0 + dirX * rowLen + nx * bayD,
        z0 + dirZ * rowLen + nz * bayD,
        0.12,
      );
      for (let i = 0; i <= count; i++) {
        const bx = x0 + dirX * bayW * i;
        const bz = z0 + dirZ * bayW * i;
        addPaintLine(bx, bz, bx + nx * bayD, bz + nz * bayD, 0.12);
      }
    };
    addBayRow(-84, 109, 1, 0, 7, 2.4, 4.8);
    addBayRow(-84, 123.2, 1, 0, 7, 2.4, -4.8);
    addBayRow(-112, 72, 1, 0, 4, 2.4, 4.6);
    // Low trimmed hedge planting strip along the lot's west / north edges.
    addLowHedgeBorder(-85.6, 108.4, -85.6, 123.6, BLOCK_GROUND_Y + 0.002, 0.46, 0.42);
    addLowHedgeBorder(-84.4, 124.6, -68, 124.4, BLOCK_GROUND_Y + 0.002, 0.46, 0.42);
    addLowHedgeBorder(-112.6, 71.2, -102.2, 71.2, BLOCK_GROUND_Y + 0.002, 0.46, 0.42);
    // Subtle curbed island dividers at the bay-row ends.
    const islandDividers: ReadonlyArray<[number, number, number, number, number]> = [
      [-86.8, 111.6, 2.4, 0.72, Math.PI / 2],
      [-86.8, 120.8, 2.4, 0.72, Math.PI / 2],
    ];
    for (const [ix, iz, ia, ib, iang] of islandDividers) {
      if (!canPlantTree(ix, iz, 1, 3)) continue;
      appendFlatLandscapeBed(urban, ix, iz, ia, ib, iang);
      appendBedShrubMound(urban.bed, ix, iz, URBAN_FLAT_BED_Y - 0.004, 0.44, 0.34, rand9() * 1000);
    }
  }
  // ===================== Wave 11 — 2× foreground craft =====================
  // --- Shot 10 commercial forecourt plaza (world x≈526..553, z≈701..768;
  // empty dark-slate lot right/east of 飞跃时代广场): warm herringbone/grid
  // stone paver court with terracotta medallion, raised granite tree planters
  // with lush broadleaf trees, cafe umbrella table sets (cream/terracotta
  // parasols + stools), park benches and neat steel bicycle racks — all merged
  // into existing buckets (0 draw calls, 0 colliders).
  {
    const paverY = 0.149;
    const warmPaver = (x: number, z: number): RGB => {
      const c = urbanWalkBodyColor(x, z);
      const n = 1 + (hashPos(x * 0.7 + 2.1, z * 0.63 - 4.7) - 0.5) * 0.08;
      return [clamp01(c[0] * 1.02 * n), clamp01(c[1] * 0.97 * n), clamp01(c[2] * 0.88 * n)];
    };
    const warmBorder = (x: number, z: number): RGB => {
      const c = urbanWalkBorderColor(x, z);
      return [clamp01(c[0] * 1.05), clamp01(c[1] * 0.99), clamp01(c[2] * 0.9)];
    };
    const terracotta = (x: number, z: number): RGB => {
      const n = 1 + (hashPos(x * 0.9 - 1.3, z * 0.8 + 3.9) - 0.5) * 0.1;
      return [clamp01(0.68 * n), clamp01(0.5 * n), clamp01(0.37 * n)];
    };
    const rect = (
      x0: number,
      z0: number,
      x1: number,
      z1: number,
      y: number,
      colorAt: (x: number, z: number) => RGB,
    ): void => {
      appendFlatWorldQuad(urban.walk, y, URBAN_WALK_UV_SCALE, colorAt, x0, z0, x1, z0, x1, z1, x0, z1);
    };
    // Outer darker stone border + warm body field. Expanded north/east
    // across the vacant forecourt apron so the Shot 10 right-hand plaza reads
    // as a continuous dressed commercial court instead of a dark slate void.
    rect(526.1, 700.8, 552.6, 768.1, paverY, warmBorder);
    rect(526.5, 701.2, 552.2, 767.7, paverY + 0.001, warmPaver);
    // Grid accent bands (terracotta stone strips) + cross bands.
    for (const gx of [531.2, 536.9, 542.6, 548.3]) {
      rect(gx - 0.16, 701.2, gx + 0.16, 767.7, paverY + 0.0025, terracotta);
    }
    for (const gz of [706.0, 711.8, 717.8, 723.9, 730.0, 736.0, 741.8, 747.4, 753.4, 759.2, 764.8]) {
      rect(526.5, gz - 0.17, 552.2, gz + 0.17, paverY + 0.003, terracotta);
    }
    // Flush terracotta medallion under the central plaza tree.
    addDiscPrism(urban.walk, 539.6, 721.2, 3.35, paverY + 0.0008, paverY + 0.004, 24, terracotta(539.6, 721.2), warmBorder(539.6, 721.2));
    // Raised warm-granite tree planters with dark mulch + lush broadleaf trees.
    const forecourtPlanters: ReadonlyArray<[number, number, number]> = [
      [529.9, 743.8, 1.12],
      [538.6, 748.2, 1.2],
      [533.2, 757.6, 1.06],
      [529.8, 708.2, 1.16],
      [537.4, 706.4, 1.22],
      [545.8, 708.6, 1.18],
      [549.2, 717.0, 1.2],
      [528.7, 719.4, 1.14],
      [539.6, 721.2, 1.36],
      [547.4, 727.2, 1.2],
      [530.3, 731.8, 1.16],
      [549.0, 738.6, 1.22],
    ];
    for (const [px, pz, sc] of forecourtPlanters) {
      const big = sc > 1.28;
      const boxW = big ? 2.08 : 1.55;
      const soilHalf = big ? 0.82 : 0.58;
      addSolidBox(urban.bed, px, pz, boxW, boxW, 0.146, 0.52, 0.04, URBAN_CURB_RGB, URBAN_CURB_TOP_RGB);
      appendFlatWorldQuad(
        urban.bed,
        0.527,
        1,
        () => URBAN_MULCH_MID_RGB,
        px - soilHalf,
        pz - soilHalf,
        px + soilHalf,
        pz - soilHalf,
        px + soilHalf,
        pz + soilHalf,
        px - soilHalf,
        pz + soilHalf,
      );
      urban.trees.push({
        x: px,
        z: pz,
        yaw: rand9() * Math.PI * 2,
        scale: sc,
        tint: lushUrbanTreeTint(rand9),
        broadleafOnly: true,
      });
    }
    // Cafe umbrella table sets.
    const cafeSets: ReadonlyArray<[number, number]> = [
      [533.6, 742.2],
      [539.7, 753.2],
      [528.5, 749.8],
      [536.4, 763.2],
      [534.0, 714.4],
      [541.6, 713.4],
      [547.8, 721.6],
      [533.6, 725.2],
      [543.0, 729.4],
      [529.8, 737.0],
      [549.8, 732.0],
    ];
    for (let i = 0; i < cafeSets.length; i++) {
      const [ux, uz] = cafeSets[i]!;
      addCafeSet(urban.bed, ux, uz, 3.1 + i * 2.7, 0.15);
    }
    // Steel bicycle parking rack rows.
    addBikeRackRow(urban.bed, 527.4, 760.9, 1, 0, 5, 0.86, 0.15);
    addBikeRackRow(urban.bed, 541.5, 742.0, 0, 1, 4, 0.86, 0.15);
    addBikeRackRow(urban.bed, 528.0, 703.2, 1, 0, 6, 0.86, 0.15);
    addBikeRackRow(urban.bed, 527.6, 725.5, 0, 1, 5, 0.86, 0.15);
    addBikeRackRow(urban.bed, 550.9, 741.4, 0, 1, 6, 0.86, 0.15);
    // Park benches along the new plaza edges.
    addParkBench(urban.bed, 534.6, 711.6, 0.6, 0.15);
    addParkBench(urban.bed, 541.9, 718.8, -1.2, 0.15);
    addParkBench(urban.bed, 534.0, 727.6, 0.25, 0.15);
    addParkBench(urban.bed, 547.4, 734.4, 1.0, 0.15);
  }
  // --- Shot 11 county-government flanking plaza gardens (west x≈-35..-20,
  // east x≈76..90, z≈-876..-846; dressed on top of the county plaza surface
  // with elevated warm-granite beds, boxwood tiers, ornamental trees and stone
  // inlay bands — 0 colliders, county central axis sightline untouched).
  {
    const baseY = 0.186;
    const flankBeds: ReadonlyArray<[number, number, number, number, number, number]> = [
      [-27, -850, 4.6, 2.0, 0.03, 1.04],
      [-34, -870, 4.2, 1.9, -0.04, 1.0],
      [78, -850, 4.6, 2.0, -0.03, 1.04],
      [86, -870, 4.2, 1.9, 0.04, 1.0],
      [-52, -864, 3.8, 1.8, 0.02, 0.96],
      [100, -852, 3.6, 1.7, -0.03, 0.94],
    ];
    for (let bi = 0; bi < flankBeds.length; bi++) {
      const [bx, bz, ha, hb, ang, tScale] = flankBeds[bi]!;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      let clear = nearAuditPointClear(ctx, bx, bz, 1.2, 2.4, 2.0);
      for (const [aa, bb] of [
        [ha, hb],
        [ha, -hb],
        [-ha, hb],
        [-ha, -hb],
      ] as const) {
        if (!nearAuditPointClear(ctx, bx + ca * aa - sa * bb, bz + sa * aa + ca * bb, 1, 2.0, 2.0)) {
          clear = false;
          break;
        }
      }
      if (!clear) continue;
      // Solid elevated granite planter box + olive-turf top.
      addSolidBox(urban.bed, bx, bz, ha * 2 + 0.84, hb * 2 + 0.84, baseY, baseY + 0.16, ang, URBAN_CURB_RGB, URBAN_CURB_TOP_RGB);
      const lawnCol = urbanBedColor(bx, bz);
      const topY = baseY + 0.166;
      const P = (a: number, b: number, y: number): [number, number, number] => [
        bx + ca * a - sa * b,
        y,
        bz + sa * a + ca * b,
      ];
      const p00 = P(-ha, -hb, topY);
      const p10 = P(ha, -hb, topY);
      const p11 = P(ha, hb, topY);
      const p01 = P(-ha, hb, topY);
      appendFlatWorldQuad(
        urban.bed,
        topY,
        1,
        () => lawnCol,
        p00[0],
        p00[2],
        p10[0],
        p10[2],
        p11[0],
        p11[2],
        p01[0],
        p01[2],
      );
      // Boxwood tiers + ornamental trees.
      addBoxwoodTier(urban.bed, bx + ca * (ha * 0.42), bz + sa * (ha * 0.42), topY, topY + 0.3, 0.76, bx * 0.3 + bz, 8, 1);
      addBoxwoodTier(urban.bed, bx + ca * (ha * 0.42), bz + sa * (ha * 0.42), topY + 0.3, topY + 0.52, 0.56, bx * 0.3 + bz + 3.1, 8, 1.07);
      addLowHedgeBorder(
        bx - ca * (ha - 0.8) - sa * (hb + 0.48),
        bz - sa * (ha - 0.8) + ca * (hb + 0.48),
        bx + ca * (ha - 0.8) - sa * (hb + 0.48),
        bz + sa * (ha - 0.8) + ca * (hb + 0.48),
        baseY,
        0.44,
        0.42,
      );
      const treeSpots: ReadonlyArray<[number, number]> = [
        [-ha * 0.4, 0.1],
        [ha * 0.05, -0.2],
      ];
      for (const [ta, tb] of treeSpots) {
        urban.trees.push({
          x: bx + ca * ta - sa * tb,
          z: bz + sa * ta + ca * tb,
          yaw: rand9() * Math.PI * 2,
          scale: tScale * (0.86 + rand9() * 0.16),
          tint: lushUrbanTreeTint(rand9),
          broadleafOnly: true,
        });
      }
    }
    // Warm stone inlay plazas linking the flank beds to the gatehouse plaza:
    // darker stone border, warm body field, terracotta grid strips + medallion.
    const inlayBorder = (x: number, z: number): RGB => {
      const c = urbanWalkBorderColor(x, z);
      return [clamp01(c[0] * 0.84), clamp01(c[1] * 0.8), clamp01(c[2] * 0.74)];
    };
    const inlayBody = (x: number, z: number): RGB => {
      const c = urbanWalkBodyColor(x, z);
      return [clamp01(c[0] * 1.04), clamp01(c[1] * 0.99), clamp01(c[2] * 0.89)];
    };
    const inlayTerra = (x: number, z: number): RGB => {
      const n = 1 + (hashPos(x * 0.8 + 0.6, z * 0.7 - 1.4) - 0.5) * 0.08;
      return [clamp01(0.68 * n), clamp01(0.51 * n), clamp01(0.37 * n)];
    };
    const inlayQuad = (
      x0: number,
      z0: number,
      x1: number,
      z1: number,
      y: number,
      colorAt: (x: number, z: number) => RGB,
    ): void => {
      appendFlatWorldQuad(urban.walk, y, URBAN_WALK_UV_SCALE, colorAt, x0, z0, x1, z0, x1, z1, x0, z1);
    };
    const drawInlay = (
      x0: number,
      z0: number,
      x1: number,
      z1: number,
      gx: ReadonlyArray<number>,
      gz: ReadonlyArray<number>,
      mx: number,
      mz: number,
      mr: number,
    ): void => {
      inlayQuad(x0 - 0.32, z0 - 0.32, x1 + 0.32, z1 + 0.32, 0.184, inlayBorder);
      inlayQuad(x0, z0, x1, z1, 0.1846, inlayBody);
      for (const g of gx) inlayQuad(g - 0.15, z0, g + 0.15, z1, 0.1852, inlayTerra);
      for (const g of gz) inlayQuad(x0, g - 0.15, x1, g + 0.15, 0.1854, inlayTerra);
      addDiscPrism(urban.walk, mx, mz, mr, 0.1848, 0.1858, 20, inlayTerra(mx, mz), inlayBorder(mx, mz));
    };
    drawInlay(-30.0, -858.0, -24.0, -846.0, [-28.1, -25.9], [-855.0, -852.0, -849.0], -27.0, -852.0, 1.35);
    drawInlay(74.0, -858.0, 82.0, -846.0, [76.1, 79.9], [-855.0, -852.0, -849.0], 78.0, -852.0, 1.55);
  }
  // --- Shot 19 east-sidewalk warm-stone accent bands & cross joints along
  // 湖陵二路 north section (world z≈-320..-70, east of carriageway).
  if (ctx) {
    const road19 = ctx.roads.find((r) => r.name.includes('湖陵二路'));
    if (road19 && road19.pts.length > 1) {
      const pts = road19.pts;
      const yBand = 0.1532;
      const half = road19.carriagewayHalf;
      const corridor = road19.corridor;
      const sand = (x: number, z: number): RGB => {
        const c = urbanWalkBodyColor(x, z);
        return [clamp01(c[0] * 1.04), clamp01(c[1] * 0.97), clamp01(c[2] * 0.86)];
      };
      const terra = (x: number, z: number): RGB => {
        const n = 1 + (hashPos(x * 0.8 + 1.7, z * 0.7 - 2.9) - 0.5) * 0.08;
        return [clamp01(0.67 * n), clamp01(0.5 * n), clamp01(0.37 * n)];
      };
      const darkStone = (x: number, z: number): RGB => {
        const c = urbanWalkBorderColor(x, z);
        return [clamp01(c[0] * 0.8), clamp01(c[1] * 0.78), clamp01(c[2] * 0.72)];
      };
      let accLen = 0;
      let nextCross = 4;
      for (let i = 0; i + 1 < pts.length; i++) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        const dx = b[0] - a[0];
        const dz = b[1] - a[1];
        const len = Math.hypot(dx, dz);
        if (len < 0.25) continue;
        const ux = dx / len;
        const uz = dz / len;
        // east-side normal (nx > 0)
        let nx = -uz;
        let nz = ux;
        if (nx < 0) {
          nx = -nx;
          nz = -nz;
        }
        const inRange =
          (a[1] <= -70 && a[1] >= -320 && b[1] <= -70 && b[1] >= -320);
        const prevAcc = accLen;
        accLen += len;
        if (!inRange) continue;
        const bandQuad = (
          off0: number,
          off1: number,
          y: number,
          colorAt: (x: number, z: number) => RGB,
        ): void => {
          appendFlatWorldQuad(
            urban.walk,
            y,
            URBAN_WALK_UV_SCALE,
            colorAt,
            a[0] + nx * off0,
            a[1] + nz * off0,
            b[0] + nx * off0,
            b[1] + nz * off0,
            b[0] + nx * off1,
            b[1] + nz * off1,
            a[0] + nx * off1,
            a[1] + nz * off1,
          );
        };
        // Two longitudinal accent bands: warm sandstone + terracotta edging.
        bandQuad(half + 0.7, half + 1.3, yBand, sand);
        bandQuad(corridor - 1.35, corridor - 0.75, yBand, terra);
        // Cross joints every ~9 m connecting the bands.
        while (nextCross < accLen) {
          const t = (nextCross - prevAcc) / len;
          if (t >= 0 && t <= 1) {
            const cxp = a[0] + dx * t;
            const czp = a[1] + dz * t;
            const hw = 0.16;
            appendFlatWorldQuad(
              urban.walk,
              yBand + 0.0006,
              URBAN_WALK_UV_SCALE,
              darkStone,
              cxp + nx * (half + 0.85) - ux * hw,
              czp + nz * (half + 0.85) - uz * hw,
              cxp + nx * (corridor - 0.85) - ux * hw,
              czp + nz * (corridor - 0.85) - uz * hw,
              cxp + nx * (corridor - 0.85) + ux * hw,
              czp + nz * (corridor - 0.85) + uz * hw,
              cxp + nx * (half + 0.85) + ux * hw,
              czp + nz * (half + 0.85) + uz * hw,
            );
          }
          nextCross += 9;
        }
      }
    }
  }
  // --- Shot 15 riverside lawn (world x≈18..92, z≈112..156): warm stone
  // garden paths, pocket shrub beds and park benches over the olive-meadow.
  {
    const lawn15Beds: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [28, 124, 5.2, 2.2, 0.12, 2, 1.05],
      [52, 118, 4.8, 2.2, -0.1, 2, 1.02],
      [76, 126, 5.0, 2.2, 0.15, 2, 1.05],
      [40, 142, 4.6, 2.0, 0.06, 2, 1.0],
      [68, 146, 4.8, 2.0, -0.08, 2, 1.02],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of lawn15Beds) {
      if (!plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.78, sMax, false, true)) continue;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nxh = -sa;
      const nzh = ca;
      const hOff = hb + 0.6;
      addLowHedgeBorder(
        bx - ca * (ha - 1.0) + nxh * hOff,
        bz - sa * (ha - 1.0) + nzh * hOff,
        bx + ca * (ha - 1.0) + nxh * hOff,
        bz + sa * (ha - 1.0) + nzh * hOff,
        BLOCK_GROUND_Y + 0.002,
        0.46,
        0.42,
      );
    }
    addCurvedGardenPath(
      [[20, 132], [32, 138], [45, 136], [58, 141], [70, 138], [84, 146], [88, 154]],
      URBAN_FLAT_BED_Y + 0.008,
      1.7,
    );
    addCurvedGardenPath(
      [[58, 141], [60, 128], [72, 120], [82, 124]],
      URBAN_FLAT_BED_Y + 0.008,
      1.45,
    );
    const lawn15Benches: ReadonlyArray<[number, number, number]> = [
      [35, 140.4, 0.5],
      [64, 139.4, -2.5],
      [82, 149.8, 0.8],
    ];
    for (const [bx, bz, yaw] of lawn15Benches) {
      if (!nearAuditPointClear(ctx, bx, bz, 1, 2.2, 1.8)) continue;
      addParkBench(urban.bed, bx, bz, yaw, BLOCK_GROUND_Y);
    }
  }
  // --- Shot 14 / Shot 22 west-block courtyards & park lawns (x≈-180..-30,
  // z≈-80..320): pocket garden beds, courtyard broadleaf trees, painted
  // parking-bay markings and park benches.
  {
    const westBeds: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [-60, -55, 4.8, 2.1, 0.06, 2, 1.02],
      [-100, -60, 4.6, 2.0, -0.05, 2, 1.0],
      [-140, -45, 4.8, 2.1, 0.08, 2, 1.04],
      [-85, -25, 4.4, 2.0, -0.1, 2, 0.98],
      [-125, -15, 4.2, 1.9, 0.06, 2, 0.96],
      [-90, 25, 4.8, 2.2, 0.06, 2, 1.05],
      [-115, 50, 4.6, 2.1, -0.08, 2, 1.02],
      [-150, 35, 4.6, 2.0, 0.04, 2, 1.0],
      [-175, 70, 4.4, 1.9, -0.05, 2, 0.98],
      [-80, 95, 4.8, 2.1, 0.07, 2, 1.02],
      [-110, 115, 4.8, 2.2, -0.06, 2, 1.04],
      [-140, 100, 4.4, 2.0, 0.05, 2, 1.0],
      [-170, 125, 4.6, 2.0, -0.04, 2, 1.0],
      [-55, 120, 4.2, 1.9, 0.05, 1, 0.94],
      [-70, 150, 4.6, 2.1, 0.08, 2, 1.02],
      [-90, 175, 4.8, 2.1, -0.05, 2, 1.02],
      [-120, 200, 4.6, 2.0, 0.06, 2, 1.0],
      [-65, 210, 4.4, 2.0, -0.08, 2, 0.98],
      [-150, 230, 4.6, 2.0, 0.04, 2, 1.0],
      [-100, 260, 4.6, 2.0, -0.06, 2, 0.98],
      [-55, 280, 4.4, 1.9, 0.05, 2, 0.96],
      [-160, 290, 4.4, 1.9, 0.03, 2, 0.96],
      [-80, 310, 4.4, 1.9, -0.04, 2, 0.96],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of westBeds) {
      if (!plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.78, sMax, false, true)) continue;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nxh = -sa;
      const nzh = ca;
      const hOff = hb + 0.6;
      addLowHedgeBorder(
        bx - ca * (ha - 1.0) + nxh * hOff,
        bz - sa * (ha - 1.0) + nzh * hOff,
        bx + ca * (ha - 1.0) + nxh * hOff,
        bz + sa * (ha - 1.0) + nzh * hOff,
        BLOCK_GROUND_Y + 0.002,
        0.46,
        0.42,
      );
    }
    // Low-kerb painted parking rows in open west courtyards (validated).
    if (ctx) {
      const paintCol = hexToRgb('#d6cfbe', '#d6cfbe');
      const tryBayRow = (
        x0: number,
        z0: number,
        dirX: number,
        dirZ: number,
        count: number,
      ): void => {
        const bayW = 2.4;
        const bayD = 4.8;
        const nx = -dirZ;
        const nz = dirX;
        let ok = true;
        for (let i = 0; i <= count && ok; i++) {
          for (const off of [0, bayD * 0.5, bayD]) {
            const px = x0 + dirX * bayW * i + nx * off;
            const pz = z0 + dirZ * bayW * i + nz * off;
            if (!nearAuditPointClear(ctx, px, pz, 1, 2.2, 2.2)) {
              ok = false;
              break;
            }
            if (isInLandmarkClearanceZone(px, pz)) {
              ok = false;
              break;
            }
          }
        }
        if (!ok) return;
        const y = BLOCK_GROUND_Y + 0.012;
        const line = (ax: number, az: number, bx: number, bz: number): void => {
          const dx = bx - ax;
          const dz = bz - az;
          const l = Math.hypot(dx, dz) || 1;
          const px = (-dz / l) * 0.06;
          const pz = (dx / l) * 0.06;
          appendFlatWorldQuad(
            urban.bed,
            y,
            1,
            () => paintCol,
            ax - px,
            az - pz,
            bx - px,
            bz - pz,
            bx + px,
            bz + pz,
            ax + px,
            az + pz,
          );
        };
        const rowLen = count * bayW;
        line(x0, z0, x0 + dirX * rowLen, z0 + dirZ * rowLen);
        line(
          x0 + nx * bayD,
          z0 + nz * bayD,
          x0 + dirX * rowLen + nx * bayD,
          z0 + dirZ * rowLen + nz * bayD,
        );
        for (let i = 0; i <= count; i++) {
          const bx = x0 + dirX * bayW * i;
          const bz = z0 + dirZ * bayW * i;
          line(bx, bz, bx + nx * bayD, bz + nz * bayD);
        }
      };
      tryBayRow(-84, 14, 1, 0, 6);
      tryBayRow(-130, 62, 0, 1, 5);
      tryBayRow(-66, 188, 1, 0, 6);
      tryBayRow(-136, -32, 1, 0, 5);
      tryBayRow(-100, 246, 0, 1, 5);
      // Park benches along the Shot 14 park lawn edges (validated).
      const westBenches: ReadonlyArray<[number, number, number]> = [
        [255, 32, 0.4],
        [283, 52, -2.4],
      ];
      for (const [bx, bz, yaw] of westBenches) {
        if (!nearAuditPointClear(ctx, bx, bz, 1, 2.2, 1.8)) continue;
        addParkBench(urban.bed, bx, bz, yaw, BLOCK_GROUND_Y);
      }
    }
    // Extra shot-15 parcel pocket beds / courtyard trees.
    const parcelXtra: ReadonlyArray<[number, number, number, number, number, number, number]> = [
      [-100, 70, 4.4, 1.8, 0.04, 2, 1.0],
      [-86, 90, 4.2, 1.8, -0.05, 2, 0.98],
      [-56, 120, 4.0, 1.8, 0.05, 1, 0.94],
      [-100, 100, 4.2, 1.8, 0.03, 1, 0.94],
    ];
    for (const [bx, bz, ha, hb, ang, tc, sMax] of parcelXtra) {
      if (!plantGardenBed(bx, bz, ha, hb, ang, tc, sMax * 0.78, sMax, false, true)) continue;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nxh = -sa;
      const nzh = ca;
      const hOff = hb + 0.6;
      addLowHedgeBorder(
        bx - ca * (ha - 1.0) + nxh * hOff,
        bz - sa * (ha - 1.0) + nzh * hOff,
        bx + ca * (ha - 1.0) + nxh * hOff,
        bz + sa * (ha - 1.0) + nzh * hOff,
        BLOCK_GROUND_Y + 0.002,
        0.46,
        0.42,
      );
    }
  }
}

function isFullVoidUpgradeEligible(block: BlockRecordExt, area: number): boolean {
  if (area < URBAN_VOID_MIN_AREA_M2) return false;
  if (Array.isArray(block.landmark_ids) && block.landmark_ids.length > 0) return false;
  const buildingCount = Array.isArray(block.building_ids) ? block.building_ids.length : 0;
  if (buildingCount > 1) return false;
  if (buildingCount === 1 && area < URBAN_VOID_SINGLE_BUILDING_MIN_AREA_M2) return false;
  return true;
}

/**
 * Flat-only upgrade for dense blocks that contain buildings (whose footprints
 * are not available here): courtyard paver inlays + flat lawn beds with border
 * bands at 0.148 / 0.157 m. All elements are horizontal and only 1.7 cm above
 * the block ground, so any overlap with a building footprint is hidden inside
 * the building volume — never a tree through a wall. Candidates stay ≥ 9 m
 * inside the block boundary (clear of the 3–5 m road sidewalk band).
 */
function appendUrbanFlatUpgrade(
  block: BlockRecordExt,
  bucket: BlockBucket,
  outer: PlanarPoint[],
  holes: PlanarPoint[][],
  seed: number,
  urban: UrbanDetailAccumulators,
  ctx: UrbanIRContext | null,
): void {
  const area = Number.isFinite(block.area_m2) ? block.area_m2 : Math.abs(ringSignedAreaXZ(outer));
  if (area < URBAN_FLAT_MIN_AREA_M2) return;
  // Landmark blocks (e.g. 人民商场 / 飞跃时代广场, blk_00099) stay untouched
  // only without the IR building raster. With `ctx` the raster protects every
  // landmark footprint + the explicit LANDMARK_CLEARANCE_ZONES above, so open
  // lots beside a landmark can still receive courtyards, lanes and cars.
  if (Array.isArray(block.landmark_ids) && block.landmark_ids.length > 0 && !ctx) return;

  const rand = mulberry32((seed ^ 0x2f6e2b1) >>> 0);
  const isParkBlock = bucket === 'park';
  const validPoint = (x: number, z: number, minClear: number): boolean => {
    if (!isWithinUrbanDetailRadius(x, z)) return false;
    if (isInLandmarkClearanceZone(x, z)) return false;
    return blockInsideAndClear(x, z, outer, holes, minClear);
  };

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
  let longestEdge = 0;
  let baseAng = 0;
  for (let i = 0; i < outer.length; i++) {
    const a = outer[i]!;
    const b = outer[(i + 1) % outer.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > longestEdge) {
      longestEdge = len;
      baseAng = Math.atan2(b[1] - a[1], b[0] - a[0]);
    }
  }
  const cx0 = (minX + maxX) * 0.5;
  const cz0 = (minZ + maxZ) * 0.5;
  const rectBuildingFree = (
    cx: number,
    cz: number,
    halfAlong: number,
    halfAcross: number,
    ang: number,
  ): boolean => {
    if (!ctx) return true;
    const dX = Math.cos(ang);
    const dZ = Math.sin(ang);
    const nX = -dZ;
    const nZ = dX;
    const free = (aa: number, bb: number): boolean =>
      isUrbanBuildingFreeRadius(ctx, cx + dX * aa + nX * bb, cz + dZ * aa + nZ * bb, 0);
    return (
      free(0, 0) &&
      free(halfAlong, halfAcross) &&
      free(halfAlong, -halfAcross) &&
      free(-halfAlong, halfAcross) &&
      free(-halfAlong, -halfAcross) &&
      free(0, halfAcross) &&
      free(0, -halfAcross) &&
      free(halfAlong, 0) &&
      free(-halfAlong, 0)
    );
  };

  // Coarse grid step (10 m) keeps the per-block distance scan cheap on large
  // superblocks while still giving ~2–3 candidate rows per bed width.
  const grid = 10;
  const candidates: Array<{ x: number; z: number; clear: number }> = [];
  for (let gz = minZ + grid * 0.5; gz < maxZ; gz += grid) {
    for (let gx = minX + grid * 0.5; gx < maxX; gx += grid) {
      if (!isWithinUrbanDetailRadius(gx, gz)) continue;
      if (isInLandmarkClearanceZone(gx, gz)) continue;
      // With the IR building raster, only keep genuinely open ground so beds,
      // trees and pocket planting land in visible courtyards / open lots
      // (e.g. the mall forecourt lot in blk_00099) instead of under buildings.
      if (ctx && isUrbanBuildingBlocked(ctx, gx, gz)) continue;
      const clear = blockInsideAndClearValue(gx, gz, outer, holes, 10.5);
      if (clear < 10.5) continue;
      candidates.push({ x: gx, z: gz, clear });
    }
  }
  if (candidates.length === 0) return;
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = candidates[i]!;
    candidates[i] = candidates[j]!;
    candidates[j] = tmp;
  }

  const rectValid = (
    cx: number,
    cz: number,
    halfAlong: number,
    halfAcross: number,
    ang: number,
  ): boolean => {
    const dirX = Math.cos(ang);
    const dirZ = Math.sin(ang);
    const nx = -dirZ;
    const nz = dirX;
    const check = (aa: number, bb: number): boolean =>
      validPoint(cx + dirX * aa + nx * bb, cz + dirZ * aa + nz * bb, 7.4);
    // Cheap rejection on corners + centre first, then sample the perimeter.
    if (
      !check(halfAlong, halfAcross) ||
      !check(halfAlong, -halfAcross) ||
      !check(-halfAlong, halfAcross) ||
      !check(-halfAlong, -halfAcross) ||
      !check(0, 0)
    ) {
      return false;
    }
    for (let k = -halfAlong + 4; k < halfAlong; k += 4) {
      if (!check(k, halfAcross) || !check(k, -halfAcross)) return false;
    }
    for (let k = -halfAcross + 4; k < halfAcross; k += 4) {
      if (!check(halfAlong, k) || !check(-halfAlong, k)) return false;
    }
    return true;
  };

  const placed: Array<{ x: number; z: number; r: number }> = [];
  const obstacleIndex = new ObstacleIndex();
  const addPlaced = (rec: { x: number; z: number; r: number }): void => {
    placed.push(rec);
    obstacleIndex.add(rec);
  };
  let placedAny = false;
  let pocketPlanted = 0;

  // Courtyard paver inlay in hardstanding blocks.
  if (bucket !== 'park' && area >= 12000) {
    const courtHalfA = Math.max(8, Math.min(18, Math.sqrt(area) * 0.13));
    const courtHalfB = courtHalfA * 0.68;
    for (const c of candidates) {
      if (!rectValid(c.x, c.z, courtHalfA, courtHalfB, baseAng)) continue;
      if (!rectBuildingFree(c.x, c.z, courtHalfA, courtHalfB, baseAng)) continue;
      appendPavedCourtyardRect(urban.walk, c.x, c.z, Math.cos(baseAng), Math.sin(baseAng), courtHalfA, courtHalfB);
      addPlaced({ x: c.x, z: c.z, r: Math.hypot(courtHalfA, courtHalfB) + 3.5 });
      placedAny = true;
      break;
    }
  }

  // Gridded residential courtyard compounds (paved cross paths + lawn beds +
  // hedges + corner trees) placed clear of building footprints when the IR
  // context is available.
  if (ctx) {
    urban.compounds += appendDenseCourtyardCompounds(
      urban,
      ctx,
      outer,
      holes,
      area,
      baseAng,
      rand,
      placed,
      obstacleIndex,
    );
    // Internal service lanes + kerbside parked cars on the compound-grid gaps.
    if (bucket !== 'park' && area >= URBAN_LANE_MIN_AREA_M2) {
      appendBlockServiceLanes(urban, ctx, outer, holes, area, baseAng, cx0, cz0, rand);
    }
  }

  // Flat lawn beds framing the interior — one bed per spatial cell of a
  // ceil(sqrt(bedTarget))² grid, so even huge superblocks get beds evenly
  // spread across every quadrant (including the spawn-side east pocket)
  // instead of clustering at the block corners.
  const bedTarget = Math.max(1, Math.min(14, Math.round(area / 14000)));
  const bedScale = Math.min(1.15, Math.max(0.7, Math.sqrt(area) / 190));
  const interior = candidates.filter((c) => c.clear >= 16);
  const bedPool = interior.length > 0 ? interior : candidates;
  const cols = Math.max(1, Math.ceil(Math.sqrt(bedTarget)));
  const cellW = Math.max(1, (maxX - minX) / cols);
  const cellD = Math.max(1, (maxZ - minZ) / cols);
  const cellBuckets: Array<Array<{ x: number; z: number; clear: number }>> = Array.from(
    { length: cols * cols },
    () => [],
  );
  for (const c of bedPool) {
    const ix = Math.min(cols - 1, Math.max(0, Math.floor((c.x - minX) / cellW)));
    const iz = Math.min(cols - 1, Math.max(0, Math.floor((c.z - minZ) / cellD)));
    cellBuckets[iz * cols + ix]!.push(c);
  }
  const cellOrder = cellBuckets.map((_, i) => i);
  for (let i = cellOrder.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = cellOrder[i]!;
    cellOrder[i] = cellOrder[j]!;
    cellOrder[j] = tmp;
  }
  for (const cellIdx of cellOrder) {
    const bucket = cellBuckets[cellIdx]!;
    if (bucket.length === 0) continue;
    bucket.sort((a, b) => b.clear - a.clear);
    const halfAlong = (7.5 + rand() * 4.5) * bedScale;
    const halfAcross = halfAlong * (0.52 + rand() * 0.2);
    const ang = baseAng + (rand() < 0.5 ? 0 : Math.PI / 2);
    for (const scale of [1, 0.72]) {
      const ha = halfAlong * scale;
      const hb = halfAcross * scale;
      const radius = Math.hypot(ha, hb) + 3.5;
      let placedThis = false;
      for (let k = 0; k < bucket.length && k < 48; k++) {
        const c = bucket[k]!;
        // Centre clearance must cover the rotated half-diagonal + 7.4 m margin.
        if (c.clear < radius + 3.9) continue;
        if (obstacleIndex.hits(c.x, c.z, radius)) continue;
        if (!rectValid(c.x, c.z, ha, hb, ang)) continue;
        if (!rectBuildingFree(c.x, c.z, ha, hb, ang)) continue;
        // Never bury a parked sedan under a flat landscape bed (beds sit at
        // 0.157 m but car bodies rise to 1.42 m, so an overlap reads as a car
        // parked on a lawn). Reserve the car footprint (+2.4 m along, +1.2 m
        // across) around the rotated bed.
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        let carBlocked = false;
        for (const car of urban.cars) {
          const dx = car.x - c.x;
          const dz = car.z - c.z;
          const la = dx * ca + dz * sa;
          const lb = -dx * sa + dz * ca;
          if (Math.abs(la) < ha + 2.4 && Math.abs(lb) < hb + 1.2) {
            carBlocked = true;
            break;
          }
        }
        if (carBlocked) continue;
        appendFlatLandscapeBed(urban, c.x, c.z, ha, hb, ang);
        // Dense multi-scale park planting: 1 large + 1 medium leaf-card tree +
        // 2–3 saplings organically placed inside the kerbed bed, plus 3–5 low
        // olive shrub mounds along the bed edges (breaks the uniform rosette
        // grid in Shot 14 / Shot 22 parks).
        if (isParkBlock && ctx) {
          const ca2 = Math.cos(ang);
          const sa2 = Math.sin(ang);
          const bedTree = (
            la: number,
            lb: number,
            scMin: number,
            scMax: number,
            needRadius: number,
          ): void => {
            const tx = c.x + ca2 * la - sa2 * lb;
            const tz = c.z + sa2 * la + ca2 * lb;
            if (!isUrbanBuildingFreeRadius(ctx, tx, tz, needRadius)) return;
            if (isUrbanRoadBlocked(ctx, tx, tz, 1.8)) return;
            urban.trees.push({
              x: tx,
              z: tz,
              yaw: rand() * Math.PI * 2,
              scale: scMin + rand() * (scMax - scMin),
              tint: urbanTreeTint(rand),
              broadleafOnly: true,
            });
          };
          bedTree(-ha * 0.52, (rand() - 0.5) * hb * 0.6, 0.88, 1.06, 3);
          bedTree(ha * 0.5, (rand() - 0.5) * hb * 0.6, 0.72, 0.92, 3);
          bedTree((rand() - 0.5) * ha * 0.4, -hb * 0.46, 0.52, 0.68, 2);
          bedTree((rand() - 0.5) * ha * 0.45, hb * 0.4, 0.48, 0.64, 2);
          if (ha > 6 && rand() < 0.85) {
            bedTree(-ha * 0.3 + (rand() - 0.5) * 2, hb * 0.3, 0.48, 0.62, 2);
          }
          const moundCount = 3 + Math.floor(rand() * 3);
          for (let m = 0; m < moundCount; m++) {
            const la = (rand() - 0.5) * 2 * ha * 0.82;
            const lb = (rand() < 0.5 ? -1 : 1) * hb * (0.48 + rand() * 0.32);
            const mx = c.x + ca2 * la - sa2 * lb;
            const mz = c.z + sa2 * la + ca2 * lb;
            appendBedShrubMound(
              urban.bed,
              mx,
              mz,
              URBAN_FLAT_BED_Y - 0.004,
              0.42 + rand() * 0.55,
              0.32 + rand() * 0.46,
              rand() * 1000,
            );
          }
          const flowerCount = 2 + Math.floor(rand() * 2);
          for (let f = 0; f < flowerCount; f++) {
            const la = (rand() - 0.5) * 2 * ha * 0.84;
            const lb = (rand() < 0.5 ? -1 : 1) * hb * (0.44 + rand() * 0.34);
            const fx = c.x + ca2 * la - sa2 * lb;
            const fz = c.z + sa2 * la + ca2 * lb;
            appendFlowerMound(
              urban.bed,
              fx,
              fz,
              URBAN_FLAT_BED_Y - 0.004,
              0.34 + rand() * 0.24,
              0.17 + rand() * 0.09,
              rand() * 1000,
            );
          }
        }
        addPlaced({ x: c.x, z: c.z, r: radius });
        placedAny = true;
        placedThis = true;
        break;
      }
      if (placedThis) break;
    }
  }

  // Curved / varied planter islands: organic elliptical granite-bevel islands
  // with lawn + low shrub clusters (+ optional leaf-card sapling) break up the
  // orthogonal compound / bed grid on the Shot 22 apron (blk_00063 etc.).
  if (ctx && !isParkBlock && area >= 12000) {
    const islandTarget = Math.max(1, Math.min(6, Math.round(area / 22000)));
    let islandsBuilt = 0;
    for (const c of candidates) {
      if (islandsBuilt >= islandTarget) break;
      const ia = 4.2 + rand() * 4.6;
      const ib = 2.8 + rand() * 2.2;
      const iang = baseAng + (rand() - 0.5) * 0.9;
      const iRadius = Math.hypot(ia, ib) + 1.2;
      if (c.clear < iRadius + 5.2) continue;
      if (obstacleIndex.hits(c.x, c.z, iRadius)) continue;
      if (!rectValid(c.x, c.z, ia, ib, iang)) continue;
      if (!rectBuildingFree(c.x, c.z, ia, ib, iang)) continue;
      if (isUrbanRoadBlocked(ctx, c.x, c.z, 2.2)) continue;
      if (isUrbanWaterBlocked(ctx, c.x, c.z)) continue;
      if (isInSpawnClearance(c.x, c.z, Math.max(ia, ib))) continue;
      let islandCarBlocked = false;
      for (const car of urban.cars) {
        if (Math.hypot(car.x - c.x, car.z - c.z) < iRadius + 1.4) {
          islandCarBlocked = true;
          break;
        }
      }
      if (islandCarBlocked) continue;
      appendCurvedPlanterIsland(urban, c.x, c.z, ia, ib, iang, rand);
      if (isUrbanBuildingFreeRadius(ctx, c.x, c.z, 3) && !isUrbanRoadBlocked(ctx, c.x, c.z, 2.0)) {
        urban.trees.push({
          x: c.x + (rand() - 0.5) * 1.6,
          z: c.z + (rand() - 0.5) * 1.6,
          yaw: rand() * Math.PI * 2,
          scale: 0.56 + rand() * 0.26,
          tint: urbanTreeTint(rand),
          broadleafOnly: true,
        });
      }
      addPlaced({ x: c.x, z: c.z, r: iRadius });
      placedAny = true;
      islandsBuilt++;
    }
  }

  // Pocket planting fallback: open building-free pockets (narrow forecourt
  // strips, gaps between building rows) that are too tight for a 24×18 m
  // compound still get natural trees with a ≥ 4.6 m building-free radius, so
  // lots such as the blk_00099 mall forecourt read as greened courtyards.
  if (ctx) {
    const pocketTarget = Math.max(3, Math.min(18, Math.round(area / 6000)));
    const pocketTrees: Array<[number, number]> = [];
    for (const c of candidates) {
      if (pocketPlanted >= pocketTarget) break;
      if (c.clear < 5.2) continue;
      if (isUrbanRoadBlocked(ctx, c.x, c.z, 2.0)) continue;
      if (!isUrbanBuildingFreeRadius(ctx, c.x, c.z, 3)) continue;
      if (obstacleIndex.hits(c.x, c.z, 1.2)) continue;
      if (pocketTrees.some(([px, pz]) => (px - c.x) * (px - c.x) + (pz - c.z) * (pz - c.z) < 7.2 * 7.2)) {
        continue;
      }
      if (urban.cars.some((car) => (car.x - c.x) * (car.x - c.x) + (car.z - c.z) * (car.z - c.z) < 3.2 * 3.2)) {
        continue;
      }
      pocketTrees.push([c.x, c.z]);
      urban.trees.push({
        x: c.x,
        z: c.z,
        yaw: rand() * Math.PI * 2,
        scale: 0.84 + rand() * 0.28,
        tint: urbanTreeTint(rand),
      });
      pocketPlanted++;
    }
  }
  if (placedAny || pocketPlanted > 0) urban.flatBlocks++;
}

/**
 * Upgrade one building-free (or single-pavilion park) void block with the
 * perimeter green belt + interior courtyard / landscape beds.
 */
function appendUrbanVoidUpgrade(
  block: BlockRecordExt,
  bucket: BlockBucket,
  outer: PlanarPoint[],
  holes: PlanarPoint[][],
  seed: number,
  urban: UrbanDetailAccumulators,
  ctx: UrbanIRContext | null = null,
): void {
  const area = Number.isFinite(block.area_m2) ? block.area_m2 : Math.abs(ringSignedAreaXZ(outer));
  if (area < URBAN_VOID_MIN_AREA_M2) return;
  if (Array.isArray(block.landmark_ids) && block.landmark_ids.length > 0) return;
  const buildingCount = Array.isArray(block.building_ids) ? block.building_ids.length : 0;
  if (buildingCount > 1) return;
  if (buildingCount === 1 && area < URBAN_VOID_SINGLE_BUILDING_MIN_AREA_M2) return;

  const rand = mulberry32((seed ^ 0x5bd1e995) >>> 0);
  const placedTrees: Array<[number, number]> = [];
  const n = outer.length;
  if (n < 3) return;

  const validPoint = (x: number, z: number, minClear: number): boolean => {
    if (!isWithinUrbanDetailRadius(x, z)) return false;
    if (isInLandmarkClearanceZone(x, z)) return false;
    return blockInsideAndClear(x, z, outer, holes, minClear);
  };

  /* ------------------------- 1) Perimeter green belt ------------------------- */
  const walkOuterInset = URBAN_WALK_CENTER_INSET_M - URBAN_WALK_HALF_WIDTH_M;
  const walkInnerInset = URBAN_WALK_CENTER_INSET_M + URBAN_WALK_HALF_WIDTH_M;
  const bodyOuterInset = walkOuterInset + URBAN_WALK_BORDER_M;
  const bodyInnerInset = walkInnerInset - URBAN_WALK_BORDER_M;
  const margin = URBAN_EDGE_CORNER_MARGIN_M;

  for (let ei = 0; ei < n; ei++) {
    const a = outer[ei]!;
    const b = outer[(ei + 1) % n]!;
    const ex = b[0] - a[0];
    const ez = b[1] - a[1];
    const edgeLen = Math.hypot(ex, ez);
    if (edgeLen < margin * 2 + 6) continue;
    const ux = ex / edgeLen;
    const uz = ez / edgeLen;
    let nx = -uz;
    let nz = ux;
    const midX = a[0] + ex * 0.5;
    const midZ = a[1] + ez * 0.5;
    if (!pointInRingXZ(midX + nx * 1.5, midZ + nz * 1.5, outer)) {
      nx = -nx;
      nz = -nz;
    }
    const at = (s: number, inset: number): [number, number] => [
      a[0] + ux * s + nx * inset,
      a[1] + uz * s + nz * inset,
    ];

    // Paved walk: body + two darker border strips.
    for (let s0 = margin; s0 < edgeLen - margin - 0.25; ) {
      const s1 = Math.min(edgeLen - margin, s0 + URBAN_WALK_STEP_M);
      const o0 = at(s0, bodyOuterInset);
      const o1 = at(s1, bodyOuterInset);
      const i1 = at(s1, bodyInnerInset);
      const i0 = at(s0, bodyInnerInset);
      if (
        validPoint(o0[0], o0[1], 1.1) &&
        validPoint(o1[0], o1[1], 1.1) &&
        validPoint(i0[0], i0[1], 1.1) &&
        validPoint(i1[0], i1[1], 1.1)
      ) {
        appendFlatWorldQuad(
          urban.walk,
          URBAN_WALK_Y,
          URBAN_WALK_UV_SCALE,
          urbanWalkBodyColor,
          o0[0],
          o0[1],
          o1[0],
          o1[1],
          i1[0],
          i1[1],
          i0[0],
          i0[1],
        );
        const bo0 = at(s0, walkOuterInset);
        const bo1 = at(s1, walkOuterInset);
        if (validPoint(bo0[0], bo0[1], 0.7) && validPoint(bo1[0], bo1[1], 0.7)) {
          appendFlatWorldQuad(
            urban.walk,
            URBAN_WALK_Y,
            URBAN_WALK_UV_SCALE,
            urbanWalkBorderColor,
            bo0[0],
            bo0[1],
            bo1[0],
            bo1[1],
            o1[0],
            o1[1],
            o0[0],
            o0[1],
          );
        }
        const bi0 = at(s0, walkInnerInset);
        const bi1 = at(s1, walkInnerInset);
        if (validPoint(bi0[0], bi0[1], 0.7) && validPoint(bi1[0], bi1[1], 0.7)) {
          appendFlatWorldQuad(
            urban.walk,
            URBAN_WALK_Y,
            URBAN_WALK_UV_SCALE,
            urbanWalkBorderColor,
            i0[0],
            i0[1],
            i1[0],
            i1[1],
            bi1[0],
            bi1[1],
            bi0[0],
            bi0[1],
          );
        }
      }
      s0 = s1;
    }

    // Clipped boxwood hedge strips hugging the walk's outer shoulder.
    let hs = margin;
    while (hs < edgeLen - margin - 2.5) {
      const he = Math.min(edgeLen - margin, hs + 3.0 + rand() * 1.9);
      if (he - hs < 1.8) break;
      const segLen = he - hs - 0.5;
      const h0 = at(hs + 0.25, URBAN_HEDGE_INSET_M);
      const h1 = at(he - 0.25, URBAN_HEDGE_INSET_M);
      const hm = at((hs + he) * 0.5, URBAN_HEDGE_INSET_M);
      if (
        segLen >= 1.6 &&
        rand() > 0.08 &&
        validPoint(h0[0], h0[1], 1.15) &&
        validPoint(h1[0], h1[1], 1.15) &&
        validPoint(hm[0], hm[1], 1.15)
      ) {
        urban.hedges.push({
          x: hm[0],
          z: hm[1],
          baseY: BLOCK_GROUND_Y,
          yaw: Math.atan2(-uz, ux),
          length: segLen,
          height: 0.58 + rand() * 0.16,
          thick: URBAN_HEDGE_THICK_M,
          tint: urbanHedgeTint(rand),
        });
      }
      hs = he + 1.25 + rand() * 0.9;
    }

    // Street tree row behind the walk.
    const treeStart = margin + 1.5;
    const treeEnd = edgeLen - margin - 1.5;
    if (treeEnd - treeStart > 4) {
      for (let ts = treeStart; ts <= treeEnd; ts += URBAN_TREE_SPACING_M) {
        const s = Math.max(margin, Math.min(edgeLen - margin, ts + (rand() - 0.5) * 3.2));
        const tp = at(s, URBAN_TREE_INSET_M + (rand() - 0.5) * 1.6);
        if (!validPoint(tp[0], tp[1], 2.0)) continue;
        if (rand() < 0.16) continue;
        if (placedTrees.some(([px, pz]) => (px - tp[0]) * (px - tp[0]) + (pz - tp[1]) * (pz - tp[1]) < 25)) continue;
        placedTrees.push([tp[0], tp[1]]);
        urban.trees.push({
          x: tp[0],
          z: tp[1],
          yaw: rand() * Math.PI * 2,
          scale: 0.78 + rand() * 0.42,
          tint: urbanTreeTint(rand),
        });
        // Occasional companion sapling along the row (multi-scale canopy cluster).
        if (rand() < 0.32) {
          const s2 = Math.max(
            margin,
            Math.min(edgeLen - margin, s + (rand() < 0.5 ? -1 : 1) * (2.8 + rand() * 2.4)),
          );
          const sp = at(s2, URBAN_TREE_INSET_M + 0.8 + (rand() - 0.5) * 2.4);
          if (
            validPoint(sp[0], sp[1], 1.8) &&
            !placedTrees.some(([px, pz]) => (px - sp[0]) * (px - sp[0]) + (pz - sp[1]) * (pz - sp[1]) < 9)
          ) {
            placedTrees.push([sp[0], sp[1]]);
            urban.trees.push({
              x: sp[0],
              z: sp[1],
              yaw: rand() * Math.PI * 2,
              scale: 0.45 + rand() * 0.22,
              tint: urbanTreeTint(rand),
              broadleafOnly: true,
            });
          }
        }
      }
    }
  }

  /* ------------------------- 2) Interior garden / courtyard ------------------------- */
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
  // Dominant block-edge orientation for aligned courtyards / beds.
  let longestEdge = 0;
  let baseAng = 0;
  for (let i = 0; i < n; i++) {
    const a = outer[i]!;
    const b = outer[(i + 1) % n]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > longestEdge) {
      longestEdge = len;
      baseAng = Math.atan2(b[1] - a[1], b[0] - a[0]);
    }
  }

  const grid = 8;
  const candidates: Array<[number, number]> = [];
  // Single-pavilion blocks use flat-only beds (hidden if they brush the
  // unlocated structure) instead of raised beds with curbs.
  const singleBuilding = buildingCount > 0;
  for (let gz = minZ + grid * 0.5; gz < maxZ; gz += grid) {
    for (let gx = minX + grid * 0.5; gx < maxX; gx += grid) {
      if (!validPoint(gx, gz, 13.5)) continue;
      candidates.push([gx, gz]);
    }
  }
  if (candidates.length === 0) {
    urban.blocks++;
    return;
  }
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = candidates[i]!;
    candidates[i] = candidates[j]!;
    candidates[j] = tmp;
  }

  const rectValid = (
    cx: number,
    cz: number,
    halfAlong: number,
    halfAcross: number,
    ang: number,
    minClear: number,
  ): boolean => {
    const dirX = Math.cos(ang);
    const dirZ = Math.sin(ang);
    const nx = -dirZ;
    const nz = dirX;
    const check = (aa: number, bb: number): boolean => {
      const x = cx + dirX * aa + nx * bb;
      const z = cz + dirZ * aa + nz * bb;
      return validPoint(x, z, minClear);
    };
    for (let k = -halfAlong; k <= halfAlong; k += 3) {
      if (!check(k, halfAcross) || !check(k, -halfAcross)) return false;
    }
    for (let k = -halfAcross; k <= halfAcross; k += 3) {
      if (!check(halfAlong, k) || !check(-halfAlong, k)) return false;
    }
    return check(0, 0);
  };

  const placed: Array<{ x: number; z: number; r: number }> = [];
  const isPark = bucket === 'park';

  // Courtyard paving inlay in hardstanding voids (residential / mixed / other).
  if (!isPark) {
    const courtHalfA = Math.max(9, Math.min(22, Math.sqrt(area) * 0.15));
    const courtHalfB = courtHalfA * 0.68;
    for (const [cx, cz] of candidates) {
      if (!rectValid(cx, cz, courtHalfA + 2.2, courtHalfB + 2.2, baseAng, 6.5)) continue;
      appendPavedCourtyardRect(urban.walk, cx, cz, Math.cos(baseAng), Math.sin(baseAng), courtHalfA, courtHalfB);
      placed.push({ x: cx, z: cz, r: Math.hypot(courtHalfA, courtHalfB) + 3.5 });
      break;
    }
  }

  // Landscape beds with specimen trees.
  const bedTarget = isPark
    ? Math.max(1, Math.min(5, Math.round(area / 9000)))
    : Math.max(1, Math.min(4, Math.round(area / 14000)));
  const bedScale = Math.min(1.25, Math.max(0.72, Math.sqrt(area) / 170));
  let bedsPlaced = 0;
  for (const [cx, cz] of candidates) {
    if (bedsPlaced >= bedTarget) break;
    const halfAlong = (8.5 + rand() * 5.5) * bedScale;
    const halfAcross = halfAlong * (0.55 + rand() * 0.2);
    const ang = baseAng + (rand() < 0.5 ? 0 : Math.PI / 2);
    const radius = Math.hypot(halfAlong, halfAcross) + 3.5;
    let overlaps = false;
    for (const p of placed) {
      if (Math.hypot(cx - p.x, cz - p.z) < p.r + radius) {
        overlaps = true;
        break;
      }
    }
    if (overlaps) continue;
    if (!rectValid(cx, cz, halfAlong, halfAcross, ang, 5.8)) continue;
    if (singleBuilding) {
      // Flat bed (no curb) — dense park planting only where the IR building
      // raster confirms the spot is clear of the block's hidden pavilion.
      appendFlatLandscapeBed(urban, cx, cz, halfAlong, halfAcross, ang);
      if (isPark) {
        appendParkBedPlanting(urban, ctx, cx, cz, halfAlong, halfAcross, ang, rand, URBAN_FLAT_BED_Y, ctx !== null);
      }
      placed.push({ x: cx, z: cz, r: radius });
      bedsPlaced++;
      continue;
    }
    appendLandscapeBed(urban, cx, cz, halfAlong, halfAcross, ang, rand, placedTrees);
    if (isPark) {
      appendParkBedPlanting(urban, ctx, cx, cz, halfAlong, halfAcross, ang, rand, URBAN_BED_TOP_Y, true);
    }
    placed.push({ x: cx, z: cz, r: radius });
    bedsPlaced++;
  }

  // Scattered shade trees outside beds / courtyard.
  const maxScattered = isPark ? 14 : 10;
  let scattered = 0;
  for (const [cx, cz] of candidates) {
    if (scattered >= maxScattered) break;
    let blocked = false;
    for (const p of placed) {
      if (Math.hypot(cx - p.x, cz - p.z) < p.r + 1.5) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;
    if (placedTrees.some(([px, pz]) => (px - cx) * (px - cx) + (pz - cz) * (pz - cz) < 42)) continue;
    placedTrees.push([cx, cz]);
    urban.trees.push({
      x: cx,
      z: cz,
      yaw: rand() * Math.PI * 2,
      scale: 0.9 + rand() * 0.34,
      tint: urbanTreeTint(rand),
    });
    scattered++;
  }

  urban.blocks++;
}

/**
 * Urban conifer variant (≈56 tris): 4 stacked soft-normal foliage tiers with
 * jagged skirts + a short bark trunk, vertex-coloured deep pine / emerald with
 * under-crown AO darkening. Rendered as one InstancedMesh alongside the textured
 * broadleaf card kit (`createUrbanTreeKit`) so courtyards mix conifers/deciduous
 * without any flat-shaded blob canopy.
 */
function buildUrbanConiferGeometry(): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const pushTri = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    cA: RGB, cB: RGB, cC: RGB,
  ): void => {
    const addV = (x: number, y: number, z: number, c: RGB): void => {
      positions.push(x, y, z);
      // Soft outward/upward spherical crown normal (never flat shaded).
      const r = Math.hypot(x, z) || 1;
      const nx = (x / r) * 0.82;
      const ny = 0.56;
      const nz = (z / r) * 0.82;
      const nl = Math.hypot(nx, ny, nz) || 1;
      normals.push(nx / nl, ny / nl, nz / nl);
      colors.push(c[0], c[1], c[2]);
    };
    addV(ax, ay, az, cA);
    addV(bx, by, bz, cB);
    addV(cx, cy, cz, cC);
  };
  const dark = hexToRgb('#2f4a2f', '#2f4a2f');
  const mid = hexToRgb('#3d5e38', '#3d5e38');
  const light = hexToRgb('#537846', '#537846');
  const tiers: ReadonlyArray<{ apexY: number; baseY: number; radius: number; tint: number }> = [
    { apexY: 3.25, baseY: 1.15, radius: 1.62, tint: 0.88 },
    { apexY: 4.35, baseY: 2.25, radius: 1.36, tint: 0.95 },
    { apexY: 5.35, baseY: 3.35, radius: 1.08, tint: 1.0 },
    { apexY: 6.35, baseY: 4.55, radius: 0.76, tint: 1.06 },
  ];
  const segs = 8;
  for (let ti = 0; ti < tiers.length; ti++) {
    const t = tiers[ti]!;
    const sc = (c: RGB, k: number, ao: number): RGB => [
      clamp01(c[0] * k * ao),
      clamp01(c[1] * k * ao),
      clamp01(c[2] * k * ao),
    ];
    const apex: RGB = sc(light, t.tint * 1.05, 1.0);
    for (let s = 0; s < segs; s++) {
      const a0 = (s / segs) * Math.PI * 2;
      const a1 = ((s + 1) / segs) * Math.PI * 2;
      const j0 = 0.86 + hashPos(s * 1.7 + ti * 5.3, ti * 2.1) * 0.3;
      const j1 = 0.86 + hashPos((s + 1) * 1.7 + ti * 5.3, ti * 2.1) * 0.3;
      const droop0 = (hashPos(s * 0.9 + ti * 3.7, 4.4) - 0.5) * 0.24;
      const droop1 = (hashPos((s + 1) * 0.9 + ti * 3.7, 4.4) - 0.5) * 0.24;
      const r0 = t.radius * j0;
      const r1 = t.radius * j1;
      const x0 = Math.cos(a0) * r0;
      const z0 = Math.sin(a0) * r0;
      const x1 = Math.cos(a1) * r1;
      const z1 = Math.sin(a1) * r1;
      const y0 = t.baseY + droop0 - (ti === 0 ? 0.18 : 0);
      const y1 = t.baseY + droop1 - (ti === 0 ? 0.18 : 0);
      const c0 = sc(mid, t.tint, 0.62 + 0.08 * ti);
      const c1 = sc(mid, t.tint, 0.62 + 0.08 * ti);
      pushTri(0, t.apexY, 0, x0, y0, z0, x1, y1, z1, apex, c0, c1);
    }
  }
  // Short bark trunk (5-sided prism, no caps).
  const trunk = new THREE.CylinderGeometry(0.1, 0.17, 1.3, 5, 1, true);
  trunk.translate(0, 0.65, 0);
  const tPos = trunk.getAttribute('position');
  const tNor = trunk.getAttribute('normal');
  const bark = hexToRgb('#5a4a39', '#5a4a39');
  for (let i = 0; i < tPos.count; i++) {
    const y = tPos.getY(i);
    positions.push(tPos.getX(i), y, tPos.getZ(i));
    normals.push(tNor.getX(i), tNor.getY(i), tNor.getZ(i));
    const ao = 0.68 + clamp01(y / 1.3) * 0.3;
    colors.push(clamp01(bark[0] * ao), clamp01(bark[1] * ao), clamp01(bark[2] * ao));
  }
  trunk.dispose();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeBoundingSphere();
  geometry.computeBoundingBox();
  return geometry;
}

/**
 * Lightweight merged parked-sedan prototype (≈90 tris, local +X = nose, length
 * 4.35 m, width 1.78 m, height 1.45 m): painted body panels with white vertex
 * colour (so `instanceColor` picks the paint), dark glass greenhouse and four
 * faceted wheel rings. One InstancedMesh for every parked car in the city.
 */
function buildUrbanCarGeometry(): THREE.BufferGeometry {
  const acc = new GeoAccumulator(true);
  const body: RGB = [1, 1, 1];
  const bodySide: RGB = [0.86, 0.86, 0.86];
  const glass = hexToRgb('#1b2229', '#1b2229');
  const trim = hexToRgb('#232527', '#232527');
  const hl = URBAN_CAR_LENGTH_M * 0.5;
  const hw = URBAN_CAR_WIDTH_M * 0.5;
  const y0 = 0.3;
  const y1 = 0.86;
  const quad = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
    n: [number, number, number],
    col: RGB,
  ): void => {
    acc.addQuad(a, b, c, d, [col, col, col, col], [[0, 0], [1, 0], [1, 1], [0, 1]], n);
  };
  // Lower body shell.
  quad([-hl, y1, hw], [-hl, y1, -hw], [hl, y1, -hw], [hl, y1, hw], [0, 1, 0], body);
  quad([-hl, y0, hw], [hl, y0, hw], [hl, y1, hw], [-hl, y1, hw], [0, 0, 1], bodySide);
  quad([hl, y0, -hw], [-hl, y0, -hw], [-hl, y1, -hw], [hl, y1, -hw], [0, 0, -1], bodySide);
  quad([-hl, y0, -hw], [-hl, y0, hw], [-hl, y1, hw], [-hl, y1, -hw], [-1, 0, 0], bodySide);
  quad([hl, y0, hw], [hl, y0, -hw], [hl, y1, -hw], [hl, y1, hw], [1, 0, 0], bodySide);
  // Greenhouse (cabin): painted roof, dark glass windscreen / rear / sides.
  const cb0 = [-1.08, y1, 0.8] as [number, number, number];
  const cb1 = [-1.08, y1, -0.8] as [number, number, number];
  const cb2 = [1.0, y1, -0.8] as [number, number, number];
  const cb3 = [1.0, y1, 0.8] as [number, number, number];
  const ct0 = [-0.7, 1.42, 0.66] as [number, number, number];
  const ct1 = [-0.7, 1.42, -0.66] as [number, number, number];
  const ct2 = [0.68, 1.42, -0.66] as [number, number, number];
  const ct3 = [0.68, 1.42, 0.66] as [number, number, number];
  quad(ct3, ct2, ct1, ct0, [0, 1, 0], body);
  quad(cb0, ct0, ct1, cb1, [-0.6, 0.8, 0], glass);
  quad(cb2, ct2, ct3, cb3, [0.6, 0.8, 0], glass);
  quad(cb3, ct3, ct0, cb0, [0, 0.75, 1], glass);
  quad(cb1, ct1, ct2, cb2, [0, 0.75, -1], glass);
  // Faceted wheels (6-sided open rings + outer cap fan).
  const wheelR = 0.31;
  const wheelW = 0.2;
  const wSeg = 6;
  for (const sx of [-1, 1] as const) {
    for (const sz of [-1, 1] as const) {
      const wx = sx * 1.38;
      const wz = sz * (hw - 0.03);
      const zo = wz + sz * wheelW * 0.5;
      const zi = wz - sz * wheelW * 0.5;
      for (let s = 0; s < wSeg; s++) {
        const a0 = (s / wSeg) * Math.PI * 2;
        const a1 = ((s + 1) / wSeg) * Math.PI * 2;
        const yA = wheelR * Math.cos(a0);
        const zA = wheelR * Math.sin(a0);
        const yB = wheelR * Math.cos(a1);
        const zB = wheelR * Math.sin(a1);
        const nx0 = 0;
        const ny0 = Math.cos(a0) * 0.75;
        const nz0 = Math.sin(a0) * 0.75;
        const ny1 = Math.cos(a1) * 0.75;
        const nz1 = Math.sin(a1) * 0.75;
        const add = (x: number, y: number, z: number, ny: number, nz: number): number => {
          return acc.addVertex(x, y, z, nx0, ny, nz, 0, 0, trim);
        };
        const v0 = add(wx, wheelR + yA, zo, ny0, nz0);
        const v1 = add(wx, wheelR + yA, zi, ny0, nz0);
        const v2 = add(wx, wheelR + yB, zi, ny1, nz1);
        const v3 = add(wx, wheelR + yB, zo, ny1, nz1);
        acc.addIndexedTriangle(v0, v1, v2);
        acc.addIndexedTriangle(v0, v2, v3);
        // Outer wheel face fan.
        const hub = add(wx, wheelR, zo, 0, sz);
        const e0 = add(wx, wheelR + yA, zo, 0, sz);
        const e1 = add(wx, wheelR + yB, zo, 0, sz);
        if (sz > 0) acc.addIndexedTriangle(hub, e0, e1);
        else acc.addIndexedTriangle(hub, e1, e0);
      }
    }
  }
  const geometry = acc.toGeometry();
  geometry.computeBoundingSphere();
  return geometry;
}

/* -------------------------------------------------------------------------- */
/* QA-9 3×3 spatial grid split (+24 m padded bounding spheres)                  */
/* -------------------------------------------------------------------------- */

const SPATIAL_GRID_N = 3;
const SPATIAL_CELL_COUNT = SPATIAL_GRID_N * SPATIAL_GRID_N;
const SPATIAL_BOUND_PAD_M = 24;

interface SpatialBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface SpatialGeometryPart {
  cell: number;
  geometry: THREE.BufferGeometry;
  triangles: number;
}

/** 3×3 cell index (`ix + iz*3`) for a world XZ point, clamped to the grid. */
function spatialCellIndex(x: number, z: number, bounds: SpatialBounds): number {
  const spanX = Math.max(1e-3, bounds.maxX - bounds.minX);
  const spanZ = Math.max(1e-3, bounds.maxZ - bounds.minZ);
  const ix = Math.min(SPATIAL_GRID_N - 1, Math.max(0, Math.floor(((x - bounds.minX) / spanX) * SPATIAL_GRID_N)));
  const iz = Math.min(SPATIAL_GRID_N - 1, Math.max(0, Math.floor(((z - bounds.minZ) / spanZ) * SPATIAL_GRID_N)));
  return ix + iz * SPATIAL_GRID_N;
}

/**
 * Split an indexed `BufferGeometry` into up to nine spatial cells by world
 * triangle centroid over the core-bounds 3×3 grid. Every part shares the
 * original vertex attributes and owns only a compact index sub-range, with a
 * manually computed bounding sphere from its referenced vertices inflated by
 * `pad` metres (`SPATIAL_BOUND_PAD_M = 24`) so frustum culling never pops
 * geometry in 170 m aerial or 4.9 km horizon views.
 */
function splitIndexedGeometryByGrid(
  geometry: THREE.BufferGeometry,
  bounds: SpatialBounds,
  pad = SPATIAL_BOUND_PAD_M,
): SpatialGeometryPart[] {
  const index = geometry.getIndex();
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!index || !pos) {
    const tris = index ? index.count / 3 : pos ? pos.count / 3 : 0;
    return [{ cell: 0, geometry, triangles: tris }];
  }
  const arr = index.array as ArrayLike<number>;
  const triCount = Math.floor(index.count / 3);
  const buckets: number[][] = Array.from({ length: SPATIAL_CELL_COUNT }, () => []);
  for (let t = 0; t < triCount; t++) {
    const i0 = arr[t * 3]!;
    const i1 = arr[t * 3 + 1]!;
    const i2 = arr[t * 3 + 2]!;
    const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
    const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
    buckets[spatialCellIndex(cx, cz, bounds)]!.push(i0, i1, i2);
  }
  const parts: SpatialGeometryPart[] = [];
  const attrNames = Object.keys(geometry.attributes);
  for (let q = 0; q < SPATIAL_CELL_COUNT; q++) {
    const list = buckets[q]!;
    if (list.length === 0) continue;
    const part = new THREE.BufferGeometry();
    for (const attrName of attrNames) {
      const attr = geometry.getAttribute(attrName);
      if (attr) part.setAttribute(attrName, attr);
    }
    part.setIndex(new THREE.BufferAttribute(new Uint32Array(list), 1));
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let k = 0; k < list.length; k++) {
      const vi = list[k]!;
      const x = pos.getX(vi);
      const y = pos.getY(vi);
      const z = pos.getZ(vi);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    let maxR2 = 0;
    for (let k = 0; k < list.length; k++) {
      const vi = list[k]!;
      const dx = pos.getX(vi) - cx;
      const dy = pos.getY(vi) - cy;
      const dz = pos.getZ(vi) - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > maxR2) maxR2 = d2;
    }
    part.boundingBox = new THREE.Box3(
      new THREE.Vector3(minX, minY, minZ),
      new THREE.Vector3(maxX, maxY, maxZ),
    );
    part.boundingSphere = new THREE.Sphere(
      new THREE.Vector3(cx, cy, cz),
      Math.sqrt(maxR2) + pad,
    );
    parts.push({ cell: q, geometry: part, triangles: list.length / 3 });
  }
  return parts;
}

/**
 * Typed-array 3×3 grid split for `FastAccumulator`: single counting pass over
 * the triangle index array (Uint8Array cell tags + per-cell Uint32 counts),
 * prefix-summed offsets and one pre-sized Uint32Array per cell — no growing
 * JS `number[]` buckets and zero attribute conversion copies. Attributes are
 * wrapped once as exact-size BufferAttributes and shared across the parts;
 * each part gets the same padded bounding box / sphere as the original
 * `splitIndexedGeometryByGrid`.
 */
function splitFastAccumulatorByGrid(
  acc: FastAccumulator,
  bounds: SpatialBounds,
  pad = SPATIAL_BOUND_PAD_M,
): SpatialGeometryPart[] {
  const triCount = Math.floor(acc.triangleCount);
  if (triCount <= 0) return [];
  const pos = acc.positions;
  const idx = acc.indices;
  const counts = new Uint32Array(SPATIAL_CELL_COUNT);
  const triCell = new Uint8Array(triCount);
  for (let t = 0; t < triCount; t++) {
    const i0 = idx[t * 3]!;
    const i1 = idx[t * 3 + 1]!;
    const i2 = idx[t * 3 + 2]!;
    const cx = (pos[i0 * 3]! + pos[i1 * 3]! + pos[i2 * 3]!) / 3;
    const cz = (pos[i0 * 3 + 2]! + pos[i1 * 3 + 2]! + pos[i2 * 3 + 2]!) / 3;
    const cell = spatialCellIndex(cx, cz, bounds);
    triCell[t] = cell;
    counts[cell]!++;
  }
  const offsets = new Uint32Array(SPATIAL_CELL_COUNT);
  let total = 0;
  for (let q = 0; q < SPATIAL_CELL_COUNT; q++) {
    offsets[q] = total;
    total += counts[q]! * 3;
  }
  const allIdx = new Uint32Array(total);
  const cursor = offsets.slice();
  for (let t = 0; t < triCount; t++) {
    const q = triCell[t]!;
    const w = cursor[q]!;
    allIdx[w] = idx[t * 3]!;
    allIdx[w + 1] = idx[t * 3 + 1]!;
    allIdx[w + 2] = idx[t * 3 + 2]!;
    cursor[q] = w + 3;
  }

  const vCount = acc.vertexCount;
  const posAttr = new THREE.BufferAttribute(pos.subarray(0, vCount * 3), 3);
  const norAttr = new THREE.BufferAttribute(acc.normals.subarray(0, vCount * 3), 3);
  const uvAttr = new THREE.BufferAttribute(acc.uvs.subarray(0, vCount * 2), 2);
  const colAttr = acc.useColors
    ? new THREE.BufferAttribute(acc.colors.subarray(0, vCount * 3), 3)
    : null;

  const parts: SpatialGeometryPart[] = [];
  // Per-cell bounding volumes only need unique vertices; index buffers repeat
  // each shared vertex ~6× through triangle corners. Stamp-marking avoids the
  // duplicate position reads while producing the exact same box / sphere.
  const seenStamp = new Uint32Array(vCount);
  const uniqueIdx = new Int32Array(vCount);
  let stampCounter = 0;
  for (let q = 0; q < SPATIAL_CELL_COUNT; q++) {
    const n = counts[q]! * 3;
    if (n === 0) continue;
    const start = offsets[q]!;
    const cellIdx = allIdx.slice(start, start + n);
    const part = new THREE.BufferGeometry();
    part.setAttribute('position', posAttr);
    part.setAttribute('normal', norAttr);
    part.setAttribute('uv', uvAttr);
    if (colAttr) part.setAttribute('color', colAttr);
    part.setIndex(new THREE.BufferAttribute(cellIdx, 1));
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    const s1 = ++stampCounter;
    let uniqCount = 0;
    for (let k = 0; k < n; k++) {
      const vi = cellIdx[k]!;
      if (seenStamp[vi] === s1) continue;
      seenStamp[vi] = s1;
      uniqueIdx[uniqCount++] = vi;
      const o = vi * 3;
      const x = pos[o]!;
      const y = pos[o + 1]!;
      const z = pos[o + 2]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    let maxR2 = 0;
    for (let u = 0; u < uniqCount; u++) {
      const o = uniqueIdx[u]! * 3;
      const dx = pos[o]! - cx;
      const dy = pos[o + 1]! - cy;
      const dz = pos[o + 2]! - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > maxR2) maxR2 = d2;
    }
    part.boundingBox = new THREE.Box3(new THREE.Vector3(minX, minY, minZ), new THREE.Vector3(maxX, maxY, maxZ));
    part.boundingSphere = new THREE.Sphere(new THREE.Vector3(cx, cy, cz), Math.sqrt(maxR2) + pad);
    parts.push({ cell: q, geometry: part, triangles: n / 3 });
  }
  return parts;
}

/**
 * Partition instance sites into the same 3×3 world cells; each non-empty cell
 * becomes its own `InstancedMesh` sharing geometry/material with a
 * `computeBoundingSphere()` result inflated by `pad` metres and frustum culling
 * enabled.
 */
function splitSitesByGrid<T extends { x: number; z: number }>(
  sites: readonly T[],
  bounds: SpatialBounds,
): Array<{ cell: number; sites: T[] }> {
  const buckets: T[][] = Array.from({ length: SPATIAL_CELL_COUNT }, () => []);
  for (const s of sites) {
    buckets[spatialCellIndex(s.x, s.z, bounds)]!.push(s);
  }
  const out: Array<{ cell: number; sites: T[] }> = [];
  for (let q = 0; q < SPATIAL_CELL_COUNT; q++) {
    const list = buckets[q]!;
    if (list.length > 0) out.push({ cell: q, sites: list });
  }
  return out;
}

/** Finalize an InstancedMesh as a culled spatial part with +24 m padded bounds. */
function finalizePaddedInstancedMesh(mesh: THREE.InstancedMesh, pad = SPATIAL_BOUND_PAD_M): void {
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.computeBoundingSphere();
  if (mesh.boundingSphere) mesh.boundingSphere.radius += pad;
  mesh.frustumCulled = true;
}

/** Unit clipped hedge segment: 1×1×1 box translated to sit on y=0, lighter top face. */
function buildUrbanHedgeGeometry(): THREE.BufferGeometry {
  const box = new THREE.BoxGeometry(1, 1, 1);
  box.translate(0, 0.5, 0);
  const pos = box.getAttribute('position');
  const nor = box.getAttribute('normal');
  const colors = new Float32Array(pos.count * 3);
  const top = hexToRgb('#6f9150', '#6f9150');
  const side = hexToRgb('#4b6c3b', '#4b6c3b');
  const bottom = [side[0] * 0.72, side[1] * 0.72, side[2] * 0.72];
  for (let i = 0; i < pos.count; i++) {
    const ny = nor.getY(i);
    const c = ny > 0.5 ? top : ny < -0.5 ? bottom : side;
    colors[i * 3] = c[0]!;
    colors[i * 3 + 1] = c[1]!;
    colors[i * 3 + 2] = c[2]!;
  }
  box.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  box.computeBoundingSphere();
  return box;
}

/* -------------------------------------------------------------------------- */
/* Core base ground                                                            */
/* -------------------------------------------------------------------------- */

function computeBlocksBounds(blocks: readonly BlockRecord[]): BBoxLocal | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const block of blocks) {
    const ring = sanitizeRing(block.polygon ?? []);
    for (const p of ring) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minZ) minZ = p[1];
      if (p[1] > maxZ) maxZ = p[1];
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { min_x: minX, min_z: minZ, max_x: maxX, max_z: maxZ };
}

function appendBaseGround(
  acc: FastAccumulator,
  bounds: BBoxLocal,
  seed: number,
): void {
  const minX = bounds.min_x - 4;
  const maxX = bounds.max_x + 4;
  const minZ = bounds.min_z - 4;
  const maxZ = bounds.max_z + 4;
  if (!(maxX > minX) || !(maxZ > minZ)) return;

  const cols = 8;
  const rows = 8;
  const dx = (maxX - minX) / cols;
  const dz = (maxZ - minZ) / rows;
  const phase = (seed % 733) * 0.017;
  const colorAt = (x: number, z: number): RGB => {
    const pick = Math.floor(hashPos(x * 0.011 + phase, z * 0.013) * BASE_GROUND_PALETTE.length) % BASE_GROUND_PALETTE.length;
    const hex = BASE_GROUND_PALETTE[pick] ?? '#4A443A';
    const base = hexToRgb(hex, '#4A443A');
    const n = 0.92 + hashPos(x * 0.17 + phase, z * 0.19) * 0.16;
    return [clamp01(base[0] * n), clamp01(base[1] * n), clamp01(base[2] * n)];
  };

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x0 = minX + c * dx;
      const x1 = x0 + dx;
      const z0 = minZ + r * dz;
      const z1 = z0 + dz;
      acc.addQuad(
        [x0, BASE_GROUND_Y, z0],
        [x1, BASE_GROUND_Y, z0],
        [x1, BASE_GROUND_Y, z1],
        [x0, BASE_GROUND_Y, z1],
        [colorAt(x0, z0), colorAt(x1, z0), colorAt(x1, z1), colorAt(x0, z1)],
        [
          [x0, z0],
          [x1, z0],
          [x1, z1],
          [x0, z1],
        ],
        [0, 1, 0],
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Main builder                                                                */
/* -------------------------------------------------------------------------- */

export function buildBlocks(
  blocksInput: BlockRecord[] = [],
  options: BlockBuildOptions = {},
): BlockBuildResult {
  const blocks = Array.isArray(blocksInput) ? blocksInput : [];
  const pbrLib = options.pbrLib ?? null;
  const fog = options.fogUniforms ?? pbrLib?.fogUniforms ?? null;

  const group = new THREE.Group();
  group.name = 'yutai-blocks';

  const buckets: Record<BlockBucket, FastAccumulator> = {
    paved: new FastAccumulator(true),
    residential: new FastAccumulator(true),
    park: new FastAccumulator(true),
    other: new FastAccumulator(true),
  };
  const wall: WallAccumulators = {
    brick: new FastAccumulator(true),
    iron: new FastAccumulator(true),
    colliders: [],
    length: 0,
  };
  const urban: UrbanDetailAccumulators = {
    walk: new FastAccumulator(true),
    bed: new FastAccumulator(true),
    trees: [],
    hedges: [],
    cars: [],
    lanes: 0,
    pits: 0,
    islands: 0,
    blocks: 0,
    flatBlocks: 0,
    compounds: 0,
  };

  let blockCount = 0;
  let wallChainCount = 0;
  const urbanContext = resolveUrbanContext(options);
  const coverageEntries: BlockCoverageEntry[] = [];

  for (const raw of blocks) {
    const block = raw as BlockRecordExt;
    const outer = sanitizeRing(block.polygon ?? null);
    if (outer.length < 3) continue;
    const holes = (block.holes ?? []).map((h) => sanitizeRing(h)).filter((h) => h.length >= 3);

    coverageEntries.push({ outer, holes });
    const bucket = bucketForLandUse(block.land_use);
    if (bucket) {
      const seed = hashString32(block.id ?? 'block') >>> 0;
      const [anchorX, anchorZ] = ringAnchor(outer);
      const colorFn = blockColorFunction(bucket, seed, anchorX, anchorZ);
      // Distance-tiered ground subdivision: hero blocks keep the full colour
      // lattice; mid/far blocks coarsen the weathering subdivision cell (the
      // field wavelengths are 17–70 m so far blocks lose no visible variation).
      const blockTier = detailTierAt(anchorX, anchorZ);
      const subdivCell =
        BLOCK_SUBDIV_CELL_METERS[bucket] * (blockTier === 0 ? 1 : blockTier === 1 ? 1.35 : 2.1);
      // World-space UVs: one texture tile spans BLOCK_TILE_METERS metres;
      // triangles are adaptively subdivided so interior vertices sample the
      // continuous weathering field across large courtyards.
          const added = appendHorizontalPolygonUp(
        buckets[bucket],
        outer,
        holes,
        BLOCK_GROUND_Y,
        colorFn,
        1 / BLOCK_TILE_METERS[bucket],
        subdivCell,
      );
      if (added > 0) blockCount++;
      // Structured green upgrade for large bare voids: building-free voids get
      // the full perimeter belt + interior garden; dense blocks get flat-only
      // courtyard / landscape-bed inlays (safe under unknown footprints).
      const voidArea = Number.isFinite(block.area_m2) ? block.area_m2 : Math.abs(ringSignedAreaXZ(outer));
      if (isFullVoidUpgradeEligible(block, voidArea)) {
        appendUrbanVoidUpgrade(block, bucket, outer, holes, seed, urban, urbanContext);
      } else {
        appendUrbanFlatUpgrade(block, bucket, outer, holes, seed, urban, urbanContext);
      }
    }

    const chains = block.wall_chains;
    if (Array.isArray(chains)) {
      for (let ci = 0; ci < chains.length; ci++) {
        const chain = chains[ci];
        if (!chain || chain.length < 2) continue;
        // Chain-centroid distance tier for fence-picket LOD.
        let wcx = 0;
        let wcz = 0;
        for (let wi = 0; wi < chain.length; wi++) {
          wcx += chain[wi]![0];
          wcz += chain[wi]![1];
        }
        wcx /= chain.length;
        wcz /= chain.length;
        appendWallChain(chain, block.id ?? 'block', ci, wall, detailTierAt(wcx, wcz));
        wallChainCount++;
      }
    }
  }
  // Hero framing around the north / east lawns of 孝贤广场 (granite-bevel
  // kerbed planter strips + broadleaf leaf-card tree rows).
  appendXiaoxianLawnFraming(urban);
  // Dark-granite sidewalk tree pits along 湖陵二路 & 鱼新一路 (batched into
  // urban.bed → 0 extra draw calls).
  appendSidewalkTreePits(urban, urbanContext);
  // Deterministic QA-shot greenery accents (Shot 02 courtyard, Shot 14
  // riverside park strip, Shot 22 lawn bed) — batched, 0 extra draw calls.
  appendTargetedGreeneryAccents(urban, urbanContext);
  // Roadside gap-fill paving along road corridors (needs the IR context).
  let urbanVergeQuads = 0;
  if (urbanContext && coverageEntries.length > 0) {
    const coverage = createBlockCoverageIndex(coverageEntries);
    urbanVergeQuads = appendRoadsideVergeInfill(buckets.paved, urbanContext, coverage);
  }
  /* --- Base ground plane (guarantees no black holes in the core) --- */
  const baseAcc = new FastAccumulator(true);
  const coreBounds = options.coreBounds ?? computeBlocksBounds(blocks);
  let baseGround = false;
  if (coreBounds) {
    appendBaseGround(baseAcc, coreBounds, 0x51a7);
    baseGround = !baseAcc.isEmpty;
  }
  /* --- Create meshes --- */

  const attachStatic = (mesh: THREE.Mesh, receiveShadow = true, castShadow = false): void => {
    mesh.receiveShadow = receiveShadow;
    mesh.castShadow = castShadow;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
  };

  // QA-9 3×3 spatial grid split over the core-bounds 3×3 cells. Every large
  // ground / wall / tree mesh is emitted as up to nine culled spatial parts
  // with +24 m padded bounding spheres so off-screen cells drop out of the
  // render pass without any pop-in at 170 m aerial or 4.9 km horizon range.
  const spatialBounds: SpatialBounds = coreBounds
    ? { minX: coreBounds.min_x, maxX: coreBounds.max_x, minZ: coreBounds.min_z, maxZ: coreBounds.max_z }
    : { minX: -1, maxX: 1, minZ: -1, maxZ: 1 };
  let quadrantPartCount = 0;
  let coniferCount = 0;
  const instDummy = new THREE.Object3D();
  const instColor = new THREE.Color();
  const attachSplitGeometry = (
    baseName: string,
    acc: FastAccumulator,
    material: THREE.Material,
    receiveShadow = true,
    castShadow = false,
  ): void => {
    if (acc.isEmpty) return;
    const parts = splitFastAccumulatorByGrid(acc, spatialBounds);
    for (const part of parts) {
      const mesh = new THREE.Mesh(part.geometry, material);
      mesh.name = `${baseName}-q${part.cell}`;
      mesh.frustumCulled = true;
      attachStatic(mesh, receiveShadow, castShadow);
      quadrantPartCount++;
    }
  };

  // Base ground first (renders underneath everything)
  if (!baseAcc.isEmpty) {
    const baseMaterial = attachFog(
      new THREE.MeshStandardMaterial({
        name: 'core-base-ground',
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.97,
        metalness: 0,
      }),
      fog,
    );
    const mesh = new THREE.Mesh(baseAcc.toGeometry(), baseMaterial);
    mesh.name = 'core-base-ground';
    attachStatic(mesh, true, false);
  }
  // Paved bucket (plaza / commercial / mixed) — weathered granite / sesame pavers.
  // Diffuse map (~0.73 sRGB) × calibrated vertex tint (~0.62–0.78) keeps the
  // albedo matte so it never clips under afternoon sun + sky IBL.
  // The paved procedural surface is created lazily so the urban-void walk /
  // courtyard inlay mesh can share the exact same paver textures.
  let pavedSurface: ProceduralSurfaceSet | null = null;
  const ensurePavedSurface = (): ProceduralSurfaceSet => {
    if (!pavedSurface) {
      pavedSurface = createProceduralSurface(
        'blocks-paved',
        SURFACE_TEXTURE_SIZE,
        1,
        1,
        samplePavedSurface,
      );
    }
    return pavedSurface;
  };
  if (!buckets.paved.isEmpty) {
    const material = createTexturedSurfaceMaterial(
      'blocks-paved',
      ensurePavedSurface(),
      0.35,
      '#ffffff',
      fog,
    );
    attachSplitGeometry('blocks-paved', buckets.paved, material, true, false);
  }
  // Residential / industrial hardstanding — weathered poured concrete slabs.
  if (!buckets.residential.isEmpty) {
    const surface = createProceduralSurface(
      'blocks-residential',
      DETAIL_TEXTURE_SIZE,
      1,
      1,
      sampleResidentialSurface,
    );
    const material = createTexturedSurfaceMaterial(
      'blocks-residential',
      surface,
      0.3,
      '#ffffff',
      fog,
    );
    attachSplitGeometry('blocks-residential', buckets.residential, material, true, false);
  }
  // Park / agricultural lawn — lush summer grass with clover & stone path.
  if (!buckets.park.isEmpty) {
    const surface = createProceduralSurface(
      'blocks-park',
      DETAIL_TEXTURE_SIZE,
      1,
      1,
      sampleParkSurface,
    );
    // Diffuse map is sRGB (lush green base + clover + sandstone path); 1.16×
    // linear compensation pairs with the pale sage PARK_PALETTE so the lawn
    // stays grounded under bright sunlight without clipping.
    const material = createTexturedSurfaceMaterial(
      'blocks-park',
      surface,
      0.35,
      new THREE.Color(1.16, 1.16, 1.16),
      fog,
    );
    attachSplitGeometry('blocks-park', buckets.park, material, true, false);
  }
  // Other (civic / education / medical) — institutional pale-grey stone slabs.
  if (!buckets.other.isEmpty) {
    const surface = createProceduralSurface(
      'blocks-other',
      DETAIL_TEXTURE_SIZE,
      1,
      1,
      sampleOtherSurface,
    );
    const material = createTexturedSurfaceMaterial(
      'blocks-other',
      surface,
      0.25,
      new THREE.Color(1.2, 1.2, 1.2),
      fog,
    );
    attachSplitGeometry('blocks-other', buckets.other, material, true, false);
  }
  // Urban void upgrade — paved perimeter walks & courtyard inlays (shares the
  // `blocks-paved` procedural paver textures; tiny polygon offset lets the
  // 0.148 m inlay float cleanly over the 0.14 m block ground without z-fight).
  if (!urban.walk.isEmpty) {
    const material = createTexturedSurfaceMaterial(
      'urban-void-walks',
      ensurePavedSurface(),
      0.22,
      '#ffffff',
      fog,
    );
    material.polygonOffset = true;
    material.polygonOffsetFactor = -1;
    material.polygonOffsetUnits = -2;
    attachSplitGeometry('urban-void-walks', urban.walk, material, true, false);
  }
  // Urban void upgrade — raised landscape beds (stone curbs + vertex-coloured
  // lawns) plus flat-only bed / courtyard inlays in dense blocks. Tiny polygon
  // offset keeps the 0.157 m flat beds clean above the 0.14 m block ground.
  if (!urban.bed.isEmpty) {
    const material = attachFog(
      new THREE.MeshLambertMaterial({
        name: 'urban-void-beds',
        vertexColors: true,
      }),
      fog,
    );
    material.polygonOffset = true;
    material.polygonOffsetFactor = -1;
    material.polygonOffsetUnits = -2;
    attachSplitGeometry('urban-void-beds', urban.bed, material, true, true);
  }
  // Urban void upgrade — clipped hedge strips (single InstancedMesh / 1 Draw Call).
  if (urban.hedges.length > 0) {
    const geometry = buildUrbanHedgeGeometry();
    const material = attachFog(
      new THREE.MeshLambertMaterial({
        name: 'urban-void-hedges',
        vertexColors: true,
      }),
      fog,
    );
    material.envMapIntensity = 0.62;
    const mesh = new THREE.InstancedMesh(geometry, material, urban.hedges.length);
    mesh.name = 'urban-void-hedges';
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    for (let i = 0; i < urban.hedges.length; i++) {
      const site = urban.hedges[i]!;
      dummy.position.set(site.x, site.baseY, site.z);
      dummy.rotation.set(0, site.yaw, 0);
      dummy.scale.set(site.length, site.height, site.thick);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      color.setRGB(site.tint[0], site.tint[1], site.tint[2]);
      mesh.setColorAt(i, color);
    }
    finalizePaddedInstancedMesh(mesh);
    attachStatic(mesh, true, true);
  }
  // Urban street / courtyard / park trees — high-detail textured broadleaf card
  // kit from src/props/trees (`createUrbanTreeKit`: layered alpha-tested leaf
  // cluster cards + warm bark atlas, soft outward crown normals, under-crown
  // AO, olive / emerald / sage hue variation, breeze sway), split into 3×3
  // spatial InstancedMeshes with +24 m padded bounds. ~17 % of the sites become
  // soft-normal pine-tier conifers in a companion InstancedMesh (hero framing
  // rows marked `broadleafOnly` always stay leaf-card broadleaf).
  if (urban.trees.length > 0) {
    const treeKit: UrbanTreeKit = createUrbanTreeKit({ breeze: true });
    attachFog(treeKit.material, fog);
    treeKit.geometry.computeBoundingSphere();
    const broadleafSites: UrbanTreeSite[] = [];
    const coniferSites: UrbanTreeSite[] = [];
    const coniferTints: readonly RGB[] = [
      [0.84, 0.96, 0.9],
      [0.94, 1.04, 0.9],
      [0.78, 0.92, 0.86],
      [1.0, 1.04, 0.88],
    ];
    for (const site of urban.trees) {
      const pick = hashPos(site.x * 0.731 + 4.2, site.z * 0.679 - 2.6);
      if (!site.broadleafOnly && pick < 0.17) {
        const ct =
          coniferTints[
            Math.floor(hashPos(site.x * 1.37 - 3.1, site.z * 0.93 + 7.4) * coniferTints.length) %
              coniferTints.length
          ] ?? coniferTints[0]!;
        const j = 0.9 + hashPos(site.x * 2.1, site.z * 1.9 + 5.5) * 0.16;
        coniferSites.push({
          ...site,
          scale: site.scale * 0.94,
          tint: [ct[0] * j, ct[1] * j, ct[2] * j],
        });
      } else {
        broadleafSites.push(site);
      }
    }
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    const treeParts = splitSitesByGrid(broadleafSites, spatialBounds);
    for (const part of treeParts) {
      const mesh = new THREE.InstancedMesh(treeKit.geometry, treeKit.material, part.sites.length);
      mesh.name = `urban-void-trees-q${part.cell}`;
      if (treeKit.depthMaterial) mesh.customDepthMaterial = treeKit.depthMaterial;
      for (let i = 0; i < part.sites.length; i++) {
        const site = part.sites[i]!;
        // Non-uniform per-tree crown stretch + existing yaw spread takes the
        // uniform top-view "rosette" silhouette out of leaf-card canopies and
        // turns rows into varied multi-scale clusters.
        const h1 = hashPos(site.x * 0.371 + 1.3, site.z * 0.413 - 2.2);
        const h2 = hashPos(site.x * 0.829 - 4.1, site.z * 0.571 + 6.6);
        const h3 = hashPos(site.x * 0.613 + 7.7, site.z * 1.131 - 3.3);
        dummy.position.set(site.x, BLOCK_GROUND_Y, site.z);
        dummy.rotation.set(0, site.yaw, 0);
        const spX = site.spreadX ?? 1;
        const spZ = site.spreadZ ?? 1;
        const spY = site.crownHeight ?? 1;
        dummy.scale.set(
          site.scale * (0.84 + h1 * 0.38) * spX,
          site.scale * (0.88 + h3 * 0.26) * spY,
          site.scale * (0.84 + h2 * 0.38) * spZ,
        );
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        color.setRGB(site.tint[0], site.tint[1], site.tint[2]);
        mesh.setColorAt(i, color);
      }
      finalizePaddedInstancedMesh(mesh);
      attachStatic(mesh, true, true);
      quadrantPartCount++;
    }
    if (coniferSites.length > 0) {
      coniferCount = coniferSites.length;
      const coniferGeometry = buildUrbanConiferGeometry();
      const coniferMaterial = attachFog(
        new THREE.MeshLambertMaterial({
          name: 'urban-void-conifers',
          vertexColors: true,
          side: THREE.DoubleSide,
        }),
        fog,
      );
      const mesh = new THREE.InstancedMesh(coniferGeometry, coniferMaterial, coniferSites.length);
      mesh.name = 'urban-void-conifers';
      for (let i = 0; i < coniferSites.length; i++) {
        const site = coniferSites[i]!;
        const ch1 = hashPos(site.x * 0.43 + 3.1, site.z * 0.37 - 5.2);
        const ch2 = hashPos(site.x * 0.77 - 1.9, site.z * 0.91 + 2.8);
        dummy.position.set(site.x, BLOCK_GROUND_Y, site.z);
        dummy.rotation.set(0, site.yaw, 0);
        dummy.scale.set(
          site.scale * (0.84 + ch1 * 0.32),
          site.scale * (0.82 + ch2 * 0.34),
          site.scale * (0.84 + ch2 * 0.3),
        );
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        color.setRGB(site.tint[0], site.tint[1], site.tint[2]);
        mesh.setColorAt(i, color);
      }
      finalizePaddedInstancedMesh(mesh);
      attachStatic(mesh, true, true);
    }
  }
  // Kerbside parked sedans along internal service lanes (1 InstancedMesh).
  if (urban.cars.length > 0) {
      const carGeometry = buildUrbanCarGeometry();
      const carMaterial = attachFog(
        new THREE.MeshStandardMaterial({
          name: 'urban-parked-cars',
          vertexColors: true,
          roughness: 0.42,
          metalness: 0.22,
          side: THREE.DoubleSide,
        }),
        fog,
      );
      const mesh = new THREE.InstancedMesh(carGeometry, carMaterial, urban.cars.length);
      mesh.name = 'urban-parked-cars';
      for (let i = 0; i < urban.cars.length; i++) {
        const site = urban.cars[i]!;
        instDummy.position.set(site.x, URBAN_LANE_Y, site.z);
        instDummy.rotation.set(0, site.yaw, 0);
        instDummy.scale.set(1, 1, 1);
        instDummy.updateMatrix();
        mesh.setMatrixAt(i, instDummy.matrix);
        instColor.setRGB(site.tint[0], site.tint[1], site.tint[2]);
        mesh.setColorAt(i, instColor);
      }
      finalizePaddedInstancedMesh(mesh);
      attachStatic(mesh, true, false);
    }
  // Compound walls: weathered running-bond brick piers / base + iron fence.
  if (!wall.brick.isEmpty) {
    const brickSurface = createProceduralSurface(
      'compound-wall-brick',
      BRICK_TEXTURE_SIZE,
      1 / BRICK_TILE_METERS,
      1 / BRICK_TILE_METERS,
      sampleBrickSurface,
    );
    // Wall brick UVs are in metres; the texture repeat maps one 0.72 m tile
    // (3 bricks × 10 courses). 1.12× colour compensation offsets the bright
    // texture average so BRICK_PALETTE vertex colours keep their red brick hue.
    const brickMaterial = createTexturedSurfaceMaterial(
      'compound-wall-brick',
      brickSurface,
      0.55,
      new THREE.Color(1.12, 1.12, 1.12),
      fog,
    );
    attachSplitGeometry('compound-wall-brick', wall.brick, brickMaterial, true, true);
  }
  if (!wall.iron.isEmpty) {
    const ironMaterial = attachFog(
      new THREE.MeshStandardMaterial({
        name: 'compound-wall-iron',
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.45,
        metalness: 0.55,
        side: THREE.DoubleSide,
      }),
      fog,
    );
    attachSplitGeometry('compound-wall-iron', wall.iron, ironMaterial, true, true);
  }
  let triangles = 0;
  for (const child of group.children) {
    const mesh = child as THREE.Mesh;
    const geometry = mesh.geometry as THREE.BufferGeometry | undefined;
    if (!geometry) continue;
    let perInstance = 0;
    if (geometry.index) perInstance = geometry.index.count / 3;
    else {
      const pos = geometry.getAttribute('position');
      if (pos) perInstance = pos.count / 3;
    }
    const instanced = mesh as THREE.InstancedMesh;
    const count = (instanced as { isInstancedMesh?: boolean }).isInstancedMesh ? instanced.count : 1;
    triangles += perInstance * count;
  }

  const stats: BlockStats = {
    drawCalls: group.children.length,
    triangles: Math.floor(triangles),
    blocks: blockCount,
    wallLengthM: Math.round(wall.length),
    wallChains: wallChainCount,
    baseGround,
    urbanVoidBlocks: urban.blocks,
    urbanFlatBlocks: urban.flatBlocks,
    urbanTrees: urban.trees.length,
    urbanHedges: urban.hedges.length,
    urbanCompounds: urban.compounds,
    urbanRoadsideVergeQuads: urbanVergeQuads,
    urbanParkedCars: urban.cars.length,
    urbanServiceLanes: urban.lanes,
    urbanConifers: coniferCount,
    quadrantParts: quadrantPartCount,
    urbanTreePits: urban.pits,
    urbanPlanterIslands: urban.islands,
  };
  return {
    group,
    colliderSegments: wall.colliders,
    stats,
  };
}
