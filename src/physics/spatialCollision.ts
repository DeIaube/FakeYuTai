/**
 * 2.5D spatial collision + road/bridge elevation sampling for the Yutai cycling demo.
 *
 * Coordinate convention (must match the rest of the project):
 *   Three.js right-handed Local ENU, metres.
 *   +X = East, +Y = Up, -Z = North (so +Z = South).
 *   yaw = 0 faces North (-Z); positive yaw is counter-clockwise around +Y.
 *   forward = (-sin(yaw), 0, -cos(yaw)); right = (cos(yaw), 0, -sin(yaw)).
 *
 * World layout:
 *   - Collision / curb line segments live on a 250 m logical grid (10 m cells by default).
 *   - Road centerlines carry optional elevation `y`, used for river-bridge decks and ramps.
 *   - The rideable area is an axis-aligned rectangle with a soft-damped margin.
 *
 * Hot-path notes (120 Hz fixed step):
 *   - Grid buckets are packed CSR `Uint32Array`s; per-segment / per-curb invariants
 *     (`dx`, `dz`, `lenSq`, `invLenSq`, unit normal, AABB) are precomputed once at
 *     construction time so narrowphase checks require zero redundant divisions/sqrts.
 *   - Queries dedupe with reusable `Uint32Array` stamp tables and write into reusable
 *     scratch buffers — steady-state stepping allocates nothing.
 *   - `ElevationField` precomputes curve segment invariants and samples without closures
 *     or per-call object allocations.
 */

export type ColliderKind = 'wall' | 'railing' | 'fence' | 'building' | 'obstacle';

/** One collision line segment in the XZ plane (world metres). */
export interface ColliderSegment {
  /** Start point (X east, Z south). */
  ax: number;
  az: number;
  /** End point (X east, Z south). */
  bx: number;
  bz: number;
  kind?: ColliderKind;
  /** Visual height of the barrier (not used by the 2.5D solver). */
  height?: number;
  /**
   * Optional vertical range in which this collider is active. Riders whose
   * smooth base elevation is below `minY` or above `maxY` ignore it, which
   * lets a bridge deck pass over a barrier on the ground below.
   */
  minY?: number;
  maxY?: number;
  id?: string | number;
}

/**
 * A curb edge. Crossing it never blocks the rider — it emits a soft suspension
 * bump pulse. `height` is the signed curb step in metres (default 0.15 m);
 * positive means the right-hand side of a→b (normal (-dz, dx)) is higher.
 */
export interface CurbEdge {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  height?: number;
}

/** Axis-aligned rideable rectangle in world XZ metres. */
export interface RideableBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export const CORE_GRID_SIZE = 250;
export const DEFAULT_CELL_SIZE = 10;
export const RIDER_RADIUS = 0.45;
export const CURB_HEIGHT = 0.15;
export const DEFAULT_SOFT_MARGIN = 25;
export const WALL_SLIDE_ROUNDS = 3;

/** Minimum squared length for a collider segment to participate in collision. */
const SEG_MIN_LEN_SQ = 1e-8;
/** Minimum squared length for a curb edge (matches `testCurbCrossing`). */
const CURB_MIN_LEN_SQ = 1e-10;

/* ------------------------------------------------------------------ */
/* 250 m logical grid index                                            */
/* ------------------------------------------------------------------ */

export interface SpatialGridConfig {
  /** South-west corner of the grid in world metres (X east, Z south). */
  originX: number;
  originZ: number;
  /** Grid extent in X (metres). Default 250. */
  sizeX?: number;
  /** Grid extent in Z (metres). Default 250. */
  sizeZ?: number;
  /** Cell size in metres. Default 10 (→ 25 × 25 cells for a 250 m grid). */
  cellSize?: number;
}

interface PackedCellGrid {
  offsets: Uint32Array;
  indices: Uint32Array;
  overflow: Uint32Array;
}

/**
 * Rasterise valid AABBs into packed CSR cell buckets (build-time only).
 * `invLenSq[i] === 0` marks degenerate / non-finite entries, which are
 * filtered out of the broad-phase entirely.
 */
function packGridAabbs(
  count: number,
  originX: number,
  originZ: number,
  sizeX: number,
  sizeZ: number,
  cols: number,
  rows: number,
  cellSize: number,
  invLenSq: Float64Array,
  minX: Float64Array,
  maxX: Float64Array,
  minZ: Float64Array,
  maxZ: Float64Array,
): PackedCellGrid {
  const cellCount = cols * rows;
  const offsets = new Uint32Array(cellCount + 1);
  const gx1 = originX + sizeX;
  const gz1 = originZ + sizeZ;
  const overflowList: number[] = [];

  // Pass 1: count entries per cell (stored at offsets[cell + 1] pre-prefix-sum).
  for (let i = 0; i < count; i++) {
    if (invLenSq[i] === 0) continue;
    const loX = minX[i]!;
    const hiX = maxX[i]!;
    const loZ = minZ[i]!;
    const hiZ = maxZ[i]!;
    if (hiX < originX || loX > gx1 || hiZ < originZ || loZ > gz1) {
      overflowList.push(i);
      continue;
    }
    const ix0 = clampInt(Math.floor((loX - originX) / cellSize), 0, cols - 1);
    const ix1 = clampInt(Math.floor((hiX - originX) / cellSize), 0, cols - 1);
    const iz0 = clampInt(Math.floor((loZ - originZ) / cellSize), 0, rows - 1);
    const iz1 = clampInt(Math.floor((hiZ - originZ) / cellSize), 0, rows - 1);
    for (let iz = iz0; iz <= iz1; iz++) {
      const row = iz * cols;
      for (let ix = ix0; ix <= ix1; ix++) {
        offsets[row + ix + 1]!++;
      }
    }
  }

  // Prefix sum → cell c owns [offsets[c], offsets[c + 1]).
  for (let c = 0; c < cellCount; c++) {
    offsets[c + 1] = offsets[c + 1]! + offsets[c]!;
  }
  const total = offsets[cellCount]!;
  const indices = new Uint32Array(total);
  const cursor = new Uint32Array(offsets);

  // Pass 2: scatter indices into packed buckets.
  for (let i = 0; i < count; i++) {
    if (invLenSq[i] === 0) continue;
    const loX = minX[i]!;
    const hiX = maxX[i]!;
    const loZ = minZ[i]!;
    const hiZ = maxZ[i]!;
    if (hiX < originX || loX > gx1 || hiZ < originZ || loZ > gz1) continue;
    const ix0 = clampInt(Math.floor((loX - originX) / cellSize), 0, cols - 1);
    const ix1 = clampInt(Math.floor((hiX - originX) / cellSize), 0, cols - 1);
    const iz0 = clampInt(Math.floor((loZ - originZ) / cellSize), 0, rows - 1);
    const iz1 = clampInt(Math.floor((hiZ - originZ) / cellSize), 0, rows - 1);
    for (let iz = iz0; iz <= iz1; iz++) {
      const row = iz * cols;
      for (let ix = ix0; ix <= ix1; ix++) {
        const cell = row + ix;
        const pos = cursor[cell]!;
        indices[pos] = i;
        cursor[cell] = pos + 1;
      }
    }
  }

  return { offsets, indices, overflow: new Uint32Array(overflowList) };
}

/**
 * Uniform 2D grid broad-phase over collider segments and curb edges.
 * Segments are rasterised into every cell their AABB touches; a circle query
 * collects unique segment indices from the overlapping cells (deduped with a
 * 32-bit generation stamp — no per-query allocation).
 */
export class SpatialGridIndex {
  readonly originX: number;
  readonly originZ: number;
  readonly sizeX: number;
  readonly sizeZ: number;
  readonly cellSize: number;
  readonly cols: number;
  readonly rows: number;
  readonly segments: readonly ColliderSegment[];
  readonly curbs: readonly CurbEdge[];

  private readonly segCellOffsets: Uint32Array;
  private readonly segCellIndices: Uint32Array;
  private readonly curbCellOffsets: Uint32Array;
  private readonly curbCellIndices: Uint32Array;
  private readonly overflowSegments: Uint32Array;
  private readonly overflowCurbs: Uint32Array;

  private readonly segVisited: Uint32Array;
  private readonly curbVisited: Uint32Array;
  private segStamp = 0;
  private curbStamp = 0;

  // Per-segment precomputed invariants, indexed by original segment index.
  private readonly segAx: Float64Array;
  private readonly segAz: Float64Array;
  private readonly segDx: Float64Array;
  private readonly segDz: Float64Array;
  private readonly segLenSq: Float64Array;
  private readonly segInvLenSq: Float64Array;
  private readonly segNx: Float64Array;
  private readonly segNz: Float64Array;
  private readonly segMinX: Float64Array;
  private readonly segMaxX: Float64Array;
  private readonly segMinZ: Float64Array;
  private readonly segMaxZ: Float64Array;
  private readonly segMinY: Float64Array;
  private readonly segMaxY: Float64Array;

  // Per-curb precomputed invariants, indexed by original curb index.
  private readonly curbDx: Float64Array;
  private readonly curbDz: Float64Array;
  private readonly curbLenSq: Float64Array;
  private readonly curbInvLenSq: Float64Array;
  private readonly curbNx: Float64Array;
  private readonly curbNz: Float64Array;
  private readonly curbMinX: Float64Array;
  private readonly curbMaxX: Float64Array;
  private readonly curbMinZ: Float64Array;
  private readonly curbMaxZ: Float64Array;

  constructor(
    segments: readonly ColliderSegment[] = [],
    curbs: readonly CurbEdge[] = [],
    config: SpatialGridConfig = { originX: 0, originZ: 0 },
  ) {
    this.originX = config.originX;
    this.originZ = config.originZ;
    this.sizeX = Math.max(1, config.sizeX ?? CORE_GRID_SIZE);
    this.sizeZ = Math.max(1, config.sizeZ ?? CORE_GRID_SIZE);
    this.cellSize = Math.max(1, config.cellSize ?? DEFAULT_CELL_SIZE);
    this.cols = Math.max(1, Math.ceil(this.sizeX / this.cellSize));
    this.rows = Math.max(1, Math.ceil(this.sizeZ / this.cellSize));
    this.segments = segments;
    this.curbs = curbs;

    const segCount = segments.length;
    const curbCount = curbs.length;

    this.segAx = new Float64Array(segCount);
    this.segAz = new Float64Array(segCount);
    this.segDx = new Float64Array(segCount);
    this.segDz = new Float64Array(segCount);
    this.segLenSq = new Float64Array(segCount);
    this.segInvLenSq = new Float64Array(segCount);
    this.segNx = new Float64Array(segCount);
    this.segNz = new Float64Array(segCount);
    this.segMinX = new Float64Array(segCount);
    this.segMaxX = new Float64Array(segCount);
    this.segMinZ = new Float64Array(segCount);
    this.segMaxZ = new Float64Array(segCount);
    this.segMinY = new Float64Array(segCount).fill(NaN);
    this.segMaxY = new Float64Array(segCount).fill(NaN);

    for (let i = 0; i < segCount; i++) {
      const seg = segments[i]!;
      const dx = seg.bx - seg.ax;
      const dz = seg.bz - seg.az;
      const lenSq = dx * dx + dz * dz;
      this.segAx[i] = seg.ax;
      this.segAz[i] = seg.az;
      this.segDx[i] = dx;
      this.segDz[i] = dz;
      this.segLenSq[i] = lenSq;
      if (lenSq >= SEG_MIN_LEN_SQ) {
        const invLen = 1 / Math.sqrt(lenSq);
        this.segInvLenSq[i] = 1 / lenSq;
        this.segNx[i] = -dz * invLen;
        this.segNz[i] = dx * invLen;
      } else {
        this.segInvLenSq[i] = 0;
        this.segNx[i] = 1;
        this.segNz[i] = 0;
      }
      this.segMinX[i] = seg.ax < seg.bx ? seg.ax : seg.bx;
      this.segMaxX[i] = seg.ax > seg.bx ? seg.ax : seg.bx;
      this.segMinZ[i] = seg.az < seg.bz ? seg.az : seg.bz;
      this.segMaxZ[i] = seg.az > seg.bz ? seg.az : seg.bz;
      if (seg.minY !== undefined) this.segMinY[i] = seg.minY;
      if (seg.maxY !== undefined) this.segMaxY[i] = seg.maxY;
    }

    this.curbDx = new Float64Array(curbCount);
    this.curbDz = new Float64Array(curbCount);
    this.curbLenSq = new Float64Array(curbCount);
    this.curbInvLenSq = new Float64Array(curbCount);
    this.curbNx = new Float64Array(curbCount);
    this.curbNz = new Float64Array(curbCount);
    this.curbMinX = new Float64Array(curbCount);
    this.curbMaxX = new Float64Array(curbCount);
    this.curbMinZ = new Float64Array(curbCount);
    this.curbMaxZ = new Float64Array(curbCount);

    for (let i = 0; i < curbCount; i++) {
      const curb = curbs[i]!;
      const dx = curb.bx - curb.ax;
      const dz = curb.bz - curb.az;
      const lenSq = dx * dx + dz * dz;
      this.curbDx[i] = dx;
      this.curbDz[i] = dz;
      this.curbLenSq[i] = lenSq;
      if (lenSq >= CURB_MIN_LEN_SQ) {
        const invLen = 1 / Math.sqrt(lenSq);
        this.curbInvLenSq[i] = 1 / lenSq;
        this.curbNx[i] = -dz * invLen;
        this.curbNz[i] = dx * invLen;
      } else {
        this.curbInvLenSq[i] = 0;
        this.curbNx[i] = 1;
        this.curbNz[i] = 0;
      }
      this.curbMinX[i] = curb.ax < curb.bx ? curb.ax : curb.bx;
      this.curbMaxX[i] = curb.ax > curb.bx ? curb.ax : curb.bx;
      this.curbMinZ[i] = curb.az < curb.bz ? curb.az : curb.bz;
      this.curbMaxZ[i] = curb.az > curb.bz ? curb.az : curb.bz;
    }

    const packedSegments = packGridAabbs(
      segCount,
      this.originX,
      this.originZ,
      this.sizeX,
      this.sizeZ,
      this.cols,
      this.rows,
      this.cellSize,
      this.segInvLenSq,
      this.segMinX,
      this.segMaxX,
      this.segMinZ,
      this.segMaxZ,
    );
    this.segCellOffsets = packedSegments.offsets;
    this.segCellIndices = packedSegments.indices;
    this.overflowSegments = packedSegments.overflow;

    const packedCurbs = packGridAabbs(
      curbCount,
      this.originX,
      this.originZ,
      this.sizeX,
      this.sizeZ,
      this.cols,
      this.rows,
      this.cellSize,
      this.curbInvLenSq,
      this.curbMinX,
      this.curbMaxX,
      this.curbMinZ,
      this.curbMaxZ,
    );
    this.curbCellOffsets = packedCurbs.offsets;
    this.curbCellIndices = packedCurbs.indices;
    this.overflowCurbs = packedCurbs.overflow;

    this.segVisited = new Uint32Array(segCount);
    this.curbVisited = new Uint32Array(curbCount);
  }

  /** Collect unique collider indices whose cells overlap the circle around (x, z). */
  queryColliderIndices(x: number, z: number, radius: number, out: number[] = []): number[] {
    out.length = 0;
    let stamp = ++this.segStamp;
    if (stamp === 0xffffffff) {
      this.segVisited.fill(0);
      stamp = 1;
      this.segStamp = 1;
    }
    const gx1 = this.originX + this.sizeX;
    const gz1 = this.originZ + this.sizeZ;
    if (x + radius >= this.originX && x - radius <= gx1 && z + radius >= this.originZ && z - radius <= gz1) {
      const ix0 = clampInt(Math.floor((x - radius - this.originX) / this.cellSize), 0, this.cols - 1);
      const ix1 = clampInt(Math.floor((x + radius - this.originX) / this.cellSize), 0, this.cols - 1);
      const iz0 = clampInt(Math.floor((z - radius - this.originZ) / this.cellSize), 0, this.rows - 1);
      const iz1 = clampInt(Math.floor((z + radius - this.originZ) / this.cellSize), 0, this.rows - 1);
      const cols = this.cols;
      const offsets = this.segCellOffsets;
      const cellIndices = this.segCellIndices;
      const visited = this.segVisited;
      for (let iz = iz0; iz <= iz1; iz++) {
        const rowOffset = iz * cols;
        for (let ix = ix0; ix <= ix1; ix++) {
          const cell = rowOffset + ix;
          const start = offsets[cell]!;
          const end = offsets[cell + 1]!;
          for (let p = start; p < end; p++) {
            const idx = cellIndices[p]!;
            if (visited[idx] !== stamp) {
              visited[idx] = stamp;
              out.push(idx);
            }
          }
        }
      }
    }
    const overflow = this.overflowSegments;
    for (let k = 0; k < overflow.length; k++) {
      const idx = overflow[k]!;
      if (this.segVisited[idx] !== stamp) {
        this.segVisited[idx] = stamp;
        out.push(idx);
      }
    }
    return out;
  }

  /** Collect unique curb-edge indices whose cells overlap the circle around (x, z). */
  queryCurbIndices(x: number, z: number, radius: number, out: number[] = []): number[] {
    out.length = 0;
    let stamp = ++this.curbStamp;
    if (stamp === 0xffffffff) {
      this.curbVisited.fill(0);
      stamp = 1;
      this.curbStamp = 1;
    }
    const gx1 = this.originX + this.sizeX;
    const gz1 = this.originZ + this.sizeZ;
    if (x + radius >= this.originX && x - radius <= gx1 && z + radius >= this.originZ && z - radius <= gz1) {
      const ix0 = clampInt(Math.floor((x - radius - this.originX) / this.cellSize), 0, this.cols - 1);
      const ix1 = clampInt(Math.floor((x + radius - this.originX) / this.cellSize), 0, this.cols - 1);
      const iz0 = clampInt(Math.floor((z - radius - this.originZ) / this.cellSize), 0, this.rows - 1);
      const iz1 = clampInt(Math.floor((z + radius - this.originZ) / this.cellSize), 0, this.rows - 1);
      const cols = this.cols;
      const offsets = this.curbCellOffsets;
      const cellIndices = this.curbCellIndices;
      const visited = this.curbVisited;
      for (let iz = iz0; iz <= iz1; iz++) {
        const rowOffset = iz * cols;
        for (let ix = ix0; ix <= ix1; ix++) {
          const cell = rowOffset + ix;
          const start = offsets[cell]!;
          const end = offsets[cell + 1]!;
          for (let p = start; p < end; p++) {
            const idx = cellIndices[p]!;
            if (visited[idx] !== stamp) {
              visited[idx] = stamp;
              out.push(idx);
            }
          }
        }
      }
    }
    const overflow = this.overflowCurbs;
    for (let k = 0; k < overflow.length; k++) {
      const idx = overflow[k]!;
      if (this.curbVisited[idx] !== stamp) {
        this.curbVisited[idx] = stamp;
        out.push(idx);
      }
    }
    return out;
  }

  /**
   * Fast-path collider broadphase for the 120 Hz narrowphase: writes unique
   * collider indices into a preallocated typed buffer (`out.length` must be
   * >= `segments.length`) and returns the count. Zero heap allocation.
   */
  private collectColliderIndices(x: number, z: number, radius: number, out: Uint32Array): number {
    let count = 0;
    let stamp = ++this.segStamp;
    if (stamp === 0xffffffff) {
      this.segVisited.fill(0);
      stamp = 1;
      this.segStamp = 1;
    }
    const gx1 = this.originX + this.sizeX;
    const gz1 = this.originZ + this.sizeZ;
    const visited = this.segVisited;
    if (x + radius >= this.originX && x - radius <= gx1 && z + radius >= this.originZ && z - radius <= gz1) {
      const ix0 = clampInt(Math.floor((x - radius - this.originX) / this.cellSize), 0, this.cols - 1);
      const ix1 = clampInt(Math.floor((x + radius - this.originX) / this.cellSize), 0, this.cols - 1);
      const iz0 = clampInt(Math.floor((z - radius - this.originZ) / this.cellSize), 0, this.rows - 1);
      const iz1 = clampInt(Math.floor((z + radius - this.originZ) / this.cellSize), 0, this.rows - 1);
      const cols = this.cols;
      const offsets = this.segCellOffsets;
      const cellIndices = this.segCellIndices;
      for (let iz = iz0; iz <= iz1; iz++) {
        const rowOffset = iz * cols;
        for (let ix = ix0; ix <= ix1; ix++) {
          const cell = rowOffset + ix;
          const start = offsets[cell]!;
          const end = offsets[cell + 1]!;
          for (let p = start; p < end; p++) {
            const idx = cellIndices[p]!;
            if (visited[idx] !== stamp) {
              visited[idx] = stamp;
              out[count++] = idx;
            }
          }
        }
      }
    }
    const overflow = this.overflowSegments;
    for (let k = 0; k < overflow.length; k++) {
      const idx = overflow[k]!;
      if (visited[idx] !== stamp) {
        visited[idx] = stamp;
        out[count++] = idx;
      }
    }
    return count;
  }
}

/** Module-private view of `SpatialGridIndex` internals for the standalone narrowphase. */
interface SpatialGridInternals {
  readonly segAx: Float64Array;
  readonly segAz: Float64Array;
  readonly segDx: Float64Array;
  readonly segDz: Float64Array;
  readonly segInvLenSq: Float64Array;
  readonly segNx: Float64Array;
  readonly segNz: Float64Array;
  readonly segMinX: Float64Array;
  readonly segMaxX: Float64Array;
  readonly segMinZ: Float64Array;
  readonly segMaxZ: Float64Array;
  readonly segMinY: Float64Array;
  readonly segMaxY: Float64Array;
  collectColliderIndices(x: number, z: number, radius: number, out: Uint32Array): number;
}

/* ------------------------------------------------------------------ */
/* Circle vs. line-segment collision (3-round projection relaxation)   */
/* ------------------------------------------------------------------ */

export interface CircleCollisionResult {
  /** Resolved position. */
  x: number;
  z: number;
  hit: boolean;
  /** Number of push-out resolutions applied across all rounds. */
  contacts: number;
  /** Outward contact normals (obstacle → rider), flat [nx, nz, nx, nz, ...]. */
  normals: number[];
  /** Largest single push-out distance in this resolve. */
  maxPush: number;
  /** Unit net blocking outward normal (0, 0 when there is no contact). */
  normalX?: number;
  normalZ?: number;
}

/** Reusable query buffer and crease-state scratch (queries are synchronous, never interleaved). */
let collisionQueryScratch = new Uint32Array(256);
const MAX_TRACKED_CONTACTS = 32;
const trackedKind = new Uint8Array(MAX_TRACKED_CONTACTS); // 0 = face plane, 1 = vertex
const trackedNx = new Float64Array(MAX_TRACKED_CONTACTS);
const trackedNz = new Float64Array(MAX_TRACKED_CONTACTS);
const trackedPx = new Float64Array(MAX_TRACKED_CONTACTS);
const trackedPz = new Float64Array(MAX_TRACKED_CONTACTS);

/**
 * Push a rider circle out of nearby collider segments.
 *
 * Three rounds of projection relaxation: every round re-queries the 250 m grid
 * and pushes out of any still-penetrating segment, so corners and thin gaps
 * converge instead of jittering. Within each round, face-interior contacts
 * (`0 < t < 1`) are resolved before endpoint/vertex contacts (`t <= 0 || t >= 1`),
 * so a face push-out separates shared polyline vertices and they never kick the
 * rider backward against its motion. When two contacts form an acute corner
 * (outward normals pointing toward each other), both planes are solved together
 * and the circle is pushed out along the combined crease normal instead of
 * ping-ponging between walls.
 */
export function resolveCircleCollisions(
  grid: SpatialGridIndex,
  x: number,
  z: number,
  radius: number,
  baseY: number,
  rounds: number = WALL_SLIDE_ROUNDS,
  out?: CircleCollisionResult,
): CircleCollisionResult {
  const result: CircleCollisionResult =
    out ?? { x: 0, z: 0, hit: false, contacts: 0, normals: [], maxPush: 0, normalX: 0, normalZ: 0 };
  result.normals.length = 0;
  result.hit = false;
  result.contacts = 0;
  result.maxPush = 0;
  result.normalX = 0;
  result.normalZ = 0;

  let px = x;
  let pz = z;
  const radiusSq = radius * radius;
  const queryRadius = radius + 0.05;

  const segCount = grid.segments.length;
  if (collisionQueryScratch.length < segCount) {
    collisionQueryScratch = new Uint32Array(Math.max(segCount, collisionQueryScratch.length * 2));
  }
  const scratch = collisionQueryScratch;
  const g = grid as unknown as SpatialGridInternals;

  let trackedCount = 0;
  let netPushX = 0;
  let netPushZ = 0;

  for (let round = 0; round < rounds; round++) {
    const count = g.collectColliderIndices(px, pz, queryRadius, scratch);
    if (count === 0) break;
    let roundHits = 0;

    // Pass 0: face-interior contacts first. Pass 1: endpoint/vertex contacts.
    for (let pass = 0; pass < 2; pass++) {
      for (let k = 0; k < count; k++) {
        const idx = scratch[k]!;
        const invLenSq = g.segInvLenSq[idx]!;
        if (invLenSq === 0) continue; // degenerate segment guard

        const minY = g.segMinY[idx]!;
        if (minY === minY && baseY < minY - 0.35) continue;
        const maxY = g.segMaxY[idx]!;
        if (maxY === maxY && baseY > maxY + 0.35) continue;

        // AABB + radius early reject (avoids projection math for segments in the same cell).
        if (
          px <= g.segMinX[idx]! - radius ||
          px >= g.segMaxX[idx]! + radius ||
          pz <= g.segMinZ[idx]! - radius ||
          pz >= g.segMaxZ[idx]! + radius
        ) {
          continue;
        }

        const ax = g.segAx[idx]!;
        const az = g.segAz[idx]!;
        const dx = g.segDx[idx]!;
        const dz = g.segDz[idx]!;
        const rawT = ((px - ax) * dx + (pz - az) * dz) * invLenSq;
        const isInterior = rawT > 0 && rawT < 1;
        if (pass === 0) {
          if (!isInterior) continue;
        } else if (isInterior) {
          continue;
        }

        const t = rawT <= 0 ? 0 : rawT >= 1 ? 1 : rawT;
        const cx = ax + dx * t;
        const cz = az + dz * t;
        const ox = px - cx;
        const oz = pz - cz;
        const distSq = ox * ox + oz * oz;
        if (distSq >= radiusSq) continue;

        let nx: number;
        let nz: number;
        let push: number;
        if (distSq > 1e-12) {
          const dist = Math.sqrt(distSq);
          const invDist = 1 / dist;
          nx = ox * invDist;
          nz = oz * invDist;
          push = radius - dist;
        } else {
          // Degenerate: centre exactly on the segment — use the segment's right normal.
          nx = g.segNx[idx]!;
          nz = g.segNz[idx]!;
          push = radius;
        }

        // Acute-corner crease check against prior constraints in this resolve call.
        // For normals pointing toward each other (c = n1·n2 < 0), a naive push along
        // n2 would push back into plane 1; solve both planes together instead.
        let bestJ = -1;
        let bestConflict = 0;
        let bestN1x = 0;
        let bestN1z = 0;
        let bestC = 0;
        let bestD1 = 0;
        for (let j = 0; j < trackedCount; j++) {
          let n1x: number;
          let n1z: number;
          let d1: number;
          if (trackedKind[j] === 0) {
            const rnx = trackedNx[j]!;
            const rnz = trackedNz[j]!;
            d1 = radius - ((px - trackedPx[j]!) * rnx + (pz - trackedPz[j]!) * rnz);
            n1x = rnx;
            n1z = rnz;
          } else {
            const vdx = px - trackedPx[j]!;
            const vdz = pz - trackedPz[j]!;
            const vdSq = vdx * vdx + vdz * vdz;
            if (vdSq > 1e-12) {
              const vd = Math.sqrt(vdSq);
              n1x = vdx / vd;
              n1z = vdz / vd;
              d1 = radius - vd;
            } else {
              n1x = trackedNx[j]!;
              n1z = trackedNz[j]!;
              d1 = radius;
            }
          }
          const c = n1x * nx + n1z * nz;
          // Genuine acute crease (normals toward each other, interior angle > ~8°);
          // skip near-antiparallel pairs to avoid an ill-conditioned solve.
          if (c < -1e-4 && c > -0.99) {
            const conflict = d1 - c * push;
            if (conflict > 1e-7 && conflict > bestConflict) {
              bestConflict = conflict;
              bestJ = j;
              bestN1x = n1x;
              bestN1z = n1z;
              bestC = c;
              bestD1 = d1;
            }
          }
        }

        let appliedPushX: number;
        let appliedPushZ: number;
        let appliedPushLen: number;
        if (bestJ >= 0) {
          const det = 1 - bestC * bestC;
          const alpha = (bestD1 - bestC * push) / det;
          const beta = (push - bestC * bestD1) / det;
          const moveX = alpha * bestN1x + beta * nx;
          const moveZ = alpha * bestN1z + beta * nz;
          const moveSq = moveX * moveX + moveZ * moveZ;
          if (moveSq > 1e-12) {
            appliedPushX = moveX;
            appliedPushZ = moveZ;
            appliedPushLen = Math.sqrt(moveSq);
          } else {
            appliedPushX = nx * push;
            appliedPushZ = nz * push;
            appliedPushLen = push;
          }
        } else {
          appliedPushX = nx * push;
          appliedPushZ = nz * push;
          appliedPushLen = push;
        }

        px += appliedPushX;
        pz += appliedPushZ;
        result.hit = true;
        result.contacts++;
        if (appliedPushLen > result.maxPush) result.maxPush = appliedPushLen;
        if (result.normals.length < 24) {
          result.normals.push(nx, nz);
        }
        netPushX += appliedPushX;
        netPushZ += appliedPushZ;
        roundHits++;

        // Remember this constraint so later contacts / rounds can detect creases.
        if (trackedCount < MAX_TRACKED_CONTACTS) {
          const pKind = isInterior ? 0 : 1;
          let duplicate = false;
          for (let j = 0; j < trackedCount; j++) {
            if (trackedKind[j] !== pKind) continue;
            const pnx = trackedNx[j]!;
            const pnz = trackedNz[j]!;
            if (nx * pnx + nz * pnz < 1 - 1e-6) continue;
            if (pKind === 0) {
              const off = nx * cx + nz * cz;
              const offPrev = pnx * trackedPx[j]! + pnz * trackedPz[j]!;
              if (Math.abs(off - offPrev) < 1e-4) {
                duplicate = true;
                break;
              }
            } else {
              const ddx = cx - trackedPx[j]!;
              const ddz = cz - trackedPz[j]!;
              if (ddx * ddx + ddz * ddz < 1e-8) {
                duplicate = true;
                break;
              }
            }
          }
          if (!duplicate) {
            trackedKind[trackedCount] = pKind;
            trackedNx[trackedCount] = nx;
            trackedNz[trackedCount] = nz;
            trackedPx[trackedCount] = cx;
            trackedPz[trackedCount] = cz;
            trackedCount++;
          }
        }
      }
    }
    if (roundHits === 0) break;
  }

  result.x = px;
  result.z = pz;
  if (result.hit) {
    const netLenSq = netPushX * netPushX + netPushZ * netPushZ;
    if (netLenSq > 1e-12) {
      const invNet = 1 / Math.sqrt(netLenSq);
      result.normalX = netPushX * invNet;
      result.normalZ = netPushZ * invNet;
    } else if (result.normals.length >= 2) {
      result.normalX = result.normals[0]!;
      result.normalZ = result.normals[1]!;
    }
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Curb crossing test                                                  */
/* ------------------------------------------------------------------ */

export interface CurbCrossing {
  /** Crossing parameter along prev → current, in (0, 1]. */
  t: number;
  /** +1 when moving toward the right-hand side of a→b, −1 the other way. */
  direction: number;
  /** Unit right-hand normal of the curb edge: (-dz, dx) / len. */
  nx: number;
  nz: number;
}

/**
 * Test whether the movement segment prev → cur crosses a curb edge.
 * Returns null when there is no proper crossing. `direction` tells which side
 * the rider moves toward (+1 = right side of a→b, which is the "up" side when
 * `edge.height > 0`).
 */
export function testCurbCrossing(
  prevX: number,
  prevZ: number,
  curX: number,
  curZ: number,
  edge: CurbEdge,
  out?: CurbCrossing,
): CurbCrossing | null {
  const ax = edge.ax;
  const az = edge.az;
  const ex = edge.bx - ax;
  const ez = edge.bz - az;
  const edgeLen2 = ex * ex + ez * ez;
  if (!(edgeLen2 >= CURB_MIN_LEN_SQ) || !Number.isFinite(edgeLen2)) return null;

  // Unnormalised right-hand normal (-ez, ex): avoids sqrt on all non-crossing
  // (parallel, same-side) curb edges in the 120 Hz hot path.
  const rnx = -ez;
  const rnz = ex;
  const c0 = (prevX - ax) * rnx + (prevZ - az) * rnz;
  const c1 = (curX - ax) * rnx + (curZ - az) * rnz;
  if (!Number.isFinite(c0) || !Number.isFinite(c1)) return null;

  // Same side of the curb line → no crossing.
  if ((c0 > 0 && c1 > 0) || (c0 < 0 && c1 < 0)) return null;

  // Riding parallel / grazing within floating-point epsilon (|s0 - s1| < 1e-5 m):
  // reject before computing sqrt or intersection.
  const delta = c1 - c0;
  if (delta * delta < 1e-10 * edgeLen2) return null;

  const t = c0 / (c0 - c1);
  if (!(t > 0 && t <= 1)) return null;

  const ix = prevX + (curX - prevX) * t;
  const iz = prevZ + (curZ - prevZ) * t;
  const u = ((ix - ax) * ex + (iz - az) * ez) / edgeLen2;
  // Half-open [0, 1) ownership (with tiny endpoint tolerance): a shared curb
  // endpoint belongs to the outgoing edge (u ≈ 0), never to the incoming edge
  // (u ≈ 1) of the adjacent edge, preventing double/false bumps at joints.
  if (!(u >= -1e-9 && u < 1 - 1e-9)) return null;

  const edgeLen = Math.sqrt(edgeLen2);
  const invLen = 1 / edgeLen;
  const nx = rnx * invLen;
  const nz = rnz * invLen;
  const result = out ?? { t: 0, direction: 0, nx: 0, nz: 0 };
  result.t = t;
  result.direction = c1 > c0 ? 1 : -1;
  result.nx = nx;
  result.nz = nz;
  return result;
}

/* ------------------------------------------------------------------ */
/* Road centerline / bridge deck elevation field                       */
/* ------------------------------------------------------------------ */

export interface RoadCurvePoint {
  x: number;
  z: number;
  /** Deck elevation in metres. Defaults to 0. */
  y?: number;
}

/**
 * Road centerline with optional elevation profile. Elevated curves represent
 * bridge decks and approach ramps (e.g., 湖陵二路西支河桥).
 */
export interface RoadCurve {
  id: string;
  name?: string;
  points: readonly RoadCurvePoint[];
  /** Half width of the elevated deck / grade (full weight inside). Default 7 m. */
  halfWidth?: number;
  /** Extra blend distance beyond halfWidth fading down to the base elevation. Default 8 m. */
  blendWidth?: number;
  /** Marks a river bridge deck for slope prompts and audio. */
  isBridge?: boolean;
}

export interface ElevationSample {
  /** Blended ground/deck elevation at the queried point (metres). */
  y: number;
  /** Distance from the queried point to the closest centerline (metres). */
  distance: number;
  /** Closest curve, or null when outside every curve's influence. */
  curve: RoadCurve | null;
  curveId: string | null;
  curveName: string | null;
  isBridge: boolean;
  /** 0..1 weight of the deck elevation at this point. */
  weight: number;
  /** Signed dY/ds slope along the nearest curve's a→b direction. */
  slope: number;
  /** Unit a→b direction of the nearest curve segment in XZ (0,0 when unavailable). */
  dirX: number;
  dirZ: number;
}

export const DEFAULT_CURVE_HALF_WIDTH = 7;
export const DEFAULT_CURVE_BLEND_WIDTH = 8;

/**
 * Evaluates blended elevation from a set of road centerline curves.
 * Elevated bridge curves dominate near their deck; elsewhere the field falls
 * back to `baseY`. Closest-point searches use a small per-curve segment cache
 * with a guaranteed full-scan fallback, so sequential queries stay cheap.
 */
export class ElevationField {
  private readonly curves: readonly RoadCurve[];
  private readonly baseY: number;
  /** Per curve: [minX, maxX, minZ, maxZ] expanded by influence radius. */
  private readonly bboxes: Float64Array;
  /** Per curve cached closest segment index. */
  private readonly hints: Int32Array;

  /** Per curve: [halfWidth, blendWidth, influence] and flat segment offsets. */
  private readonly curveHalfWidths: Float64Array;
  private readonly curveBlendWidths: Float64Array;
  private readonly curveInfluences: Float64Array;
  private readonly curveSegOffsets: Int32Array;

  /** Single-point curves (n === 1). */
  private readonly pointXs: Float64Array;
  private readonly pointZs: Float64Array;
  private readonly pointYs: Float64Array;

  /** Flat precomputed curve-segment invariants across all curves. */
  private readonly segAx: Float64Array;
  private readonly segAz: Float64Array;
  private readonly segDx: Float64Array;
  private readonly segDz: Float64Array;
  private readonly segInvLenSq: Float64Array;
  private readonly segYa: Float64Array;
  private readonly segDy: Float64Array;
  private readonly segSlope: Float64Array;
  private readonly segDirX: Float64Array;
  private readonly segDirZ: Float64Array;

  private readonly scratch: ElevationSample = {
    y: 0,
    distance: Infinity,
    curve: null,
    curveId: null,
    curveName: null,
    isBridge: false,
    weight: 0,
    slope: 0,
    dirX: 0,
    dirZ: 0,
  };

  constructor(curves: readonly RoadCurve[] = [], baseY = 0) {
    this.curves = curves;
    this.baseY = baseY;
    const curveCount = curves.length;
    this.bboxes = new Float64Array(curveCount * 4);
    this.hints = new Int32Array(curveCount).fill(-1);
    this.curveHalfWidths = new Float64Array(curveCount);
    this.curveBlendWidths = new Float64Array(curveCount);
    this.curveInfluences = new Float64Array(curveCount);
    this.curveSegOffsets = new Int32Array(curveCount + 1);
    this.pointXs = new Float64Array(curveCount);
    this.pointZs = new Float64Array(curveCount);
    this.pointYs = new Float64Array(curveCount);

    let totalSegments = 0;
    for (let ci = 0; ci < curveCount; ci++) {
      const n = curves[ci]!.points.length;
      if (n > 1) totalSegments += n - 1;
    }
    this.segAx = new Float64Array(totalSegments);
    this.segAz = new Float64Array(totalSegments);
    this.segDx = new Float64Array(totalSegments);
    this.segDz = new Float64Array(totalSegments);
    this.segInvLenSq = new Float64Array(totalSegments);
    this.segYa = new Float64Array(totalSegments);
    this.segDy = new Float64Array(totalSegments);
    this.segSlope = new Float64Array(totalSegments);
    this.segDirX = new Float64Array(totalSegments);
    this.segDirZ = new Float64Array(totalSegments);

    let segCursor = 0;
    for (let ci = 0; ci < curveCount; ci++) {
      const curve = curves[ci]!;
      const pts = curve.points;
      const n = pts.length;
      const halfWidth = curve.halfWidth ?? DEFAULT_CURVE_HALF_WIDTH;
      const blendWidth = curve.blendWidth ?? DEFAULT_CURVE_BLEND_WIDTH;
      const radius = halfWidth + blendWidth;
      this.curveHalfWidths[ci] = halfWidth;
      this.curveBlendWidths[ci] = blendWidth;
      this.curveInfluences[ci] = radius;
      this.curveSegOffsets[ci] = segCursor;

      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < n; i++) {
        const p = pts[i]!;
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      if (!Number.isFinite(minX)) {
        minX = 0;
        maxX = 0;
        minZ = 0;
        maxZ = 0;
      }
      const o = ci * 4;
      this.bboxes[o] = minX - radius;
      this.bboxes[o + 1] = maxX + radius;
      this.bboxes[o + 2] = minZ - radius;
      this.bboxes[o + 3] = maxZ + radius;

      if (n === 1) {
        const p = pts[0]!;
        this.pointXs[ci] = p.x;
        this.pointZs[ci] = p.z;
        this.pointYs[ci] = p.y ?? 0;
      } else if (n > 1) {
        for (let i = 0; i < n - 1; i++) {
          const a = pts[i]!;
          const b = pts[i + 1]!;
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const len2 = dx * dx + dz * dz;
          const ya = a.y ?? 0;
          const yb = b.y ?? 0;
          const j = segCursor++;
          this.segAx[j] = a.x;
          this.segAz[j] = a.z;
          this.segDx[j] = dx;
          this.segDz[j] = dz;
          this.segYa[j] = ya;
          this.segDy[j] = yb - ya;
          if (len2 > 1e-12) {
            this.segInvLenSq[j] = 1 / len2;
            const len = Math.sqrt(len2);
            if (len > 1e-6) {
              const invLen = 1 / len;
              this.segSlope[j] = (yb - ya) * invLen;
              this.segDirX[j] = dx * invLen;
              this.segDirZ[j] = dz * invLen;
            }
          } else {
            this.segInvLenSq[j] = 0;
          }
        }
      }
    }
    this.curveSegOffsets[curveCount] = segCursor;
  }

  /** Blended elevation at (x, z). Returned sample object is reused per field. */
  sample(x: number, z: number, out?: ElevationSample): ElevationSample {
    const res = out ?? this.scratch;
    let bestWeight = 0;
    let bestDist = Infinity;
    let bestY = this.baseY;
    let bestSlope = 0;
    let bestDirX = 0;
    let bestDirZ = 0;
    let bestCurve: RoadCurve | null = null;

    const curveCount = this.curves.length;
    for (let ci = 0; ci < curveCount; ci++) {
      const curve = this.curves[ci]!;
      const n = curve.points.length;
      if (n === 0) continue;
      const o = ci * 4;
      if (x < this.bboxes[o]! || x > this.bboxes[o + 1]! || z < this.bboxes[o + 2]! || z > this.bboxes[o + 3]!) continue;

      const halfWidth = this.curveHalfWidths[ci]!;
      const blendWidth = this.curveBlendWidths[ci]!;
      const influence = this.curveInfluences[ci]!;

      let localDist = Infinity;
      let localY = 0;
      let localSlope = 0;
      let localDirX = 0;
      let localDirZ = 0;
      let localSeg = -1;

      if (n === 1) {
        const dxp = x - this.pointXs[ci]!;
        const dzp = z - this.pointZs[ci]!;
        localDist = Math.sqrt(dxp * dxp + dzp * dzp);
        localY = this.pointYs[ci]!;
      } else {
        const segStart = this.curveSegOffsets[ci]!;
        const segCount = this.curveSegOffsets[ci + 1]! - segStart;
        const hint = this.hints[ci]!;
        const hasHint = hint >= 0 && hint < segCount;
        let lo = 0;
        let hi = segCount - 1;
        if (hasHint) {
          lo = hint > 6 ? hint - 6 : 0;
          hi = hint + 6 < segCount ? hint + 6 : segCount - 1;
        }
        // Pass 0: cached hint window; pass 1 (only if window wasn't conclusive): full scan.
        const passes = hasHint ? 2 : 1;
        for (let pass = 0; pass < passes; pass++) {
          const from = segStart + (pass === 0 ? lo : 0);
          const to = segStart + (pass === 0 ? hi : segCount - 1);
          for (let j = from; j <= to; j++) {
            const ax = this.segAx[j]!;
            const az = this.segAz[j]!;
            const dx = this.segDx[j]!;
            const dz = this.segDz[j]!;
            const invLenSq = this.segInvLenSq[j]!;
            let t = 0;
            if (invLenSq > 0) {
              t = ((x - ax) * dx + (z - az) * dz) * invLenSq;
              if (t < 0) t = 0;
              else if (t > 1) t = 1;
            }
            const px = ax + dx * t;
            const pz = az + dz * t;
            const ox = x - px;
            const oz = z - pz;
            const d = Math.sqrt(ox * ox + oz * oz);
            if (d < localDist) {
              localDist = d;
              localY = this.segYa[j]! + this.segDy[j]! * t;
              localSlope = this.segSlope[j]!;
              localDirX = this.segDirX[j]!;
              localDirZ = this.segDirZ[j]!;
              localSeg = j - segStart;
            }
          }
          if (pass === 0 && hasHint) {
            // Accept the local result when the best segment is strictly inside the window.
            if ((localSeg > lo && localSeg < hi) || (lo === 0 && hi === segCount - 1)) break;
            localDist = Infinity;
            localSeg = -1;
          }
        }
        if (localSeg >= 0) this.hints[ci] = localSeg;
      }

      if (localDist > influence) continue;
      let weight = 1;
      if (localDist > halfWidth) {
        const u = 1 - (localDist - halfWidth) / Math.max(1e-6, blendWidth);
        weight = u * u * (3 - 2 * u);
      }
      if (weight <= 0) continue;
      // Prefer higher weight, then closer curves.
      if (weight > bestWeight + 1e-6 || (Math.abs(weight - bestWeight) <= 1e-6 && localDist < bestDist)) {
        bestWeight = weight;
        bestDist = localDist;
        bestY = this.baseY + (localY - this.baseY) * weight;
        bestSlope = localSlope;
        bestDirX = localDirX;
        bestDirZ = localDirZ;
        bestCurve = curve;
      }
    }

    res.y = bestCurve ? bestY : this.baseY;
    res.distance = bestDist;
    res.curve = bestCurve;
    res.curveId = bestCurve ? bestCurve.id : null;
    res.curveName = bestCurve?.name ?? null;
    res.isBridge = !!bestCurve?.isBridge && bestWeight > 0.05;
    res.weight = bestWeight;
    res.slope = bestSlope;
    res.dirX = bestDirX;
    res.dirZ = bestDirZ;
    return res;
  }

  /** Convenience: blended elevation only. */
  heightAt(x: number, z: number): number {
    return this.sample(x, z, this.scratch).y;
  }
}

/* ------------------------------------------------------------------ */
/* PhysicsWorldData — decoupled input contract for BikePhysics         */
/* ------------------------------------------------------------------ */

export interface PhysicsWorldData {
  /** Collision line segments (guardrails, walls, building fronts, bridge rails). */
  colliders: readonly ColliderSegment[];
  /** Curb edges that produce soft bump impulses instead of blocking. */
  curbs: readonly CurbEdge[];
  /** 250 m logical grid broad-phase index built over colliders & curbs. */
  grid: SpatialGridIndex;
  /** Road centerlines / bridge elevation curves. */
  roadCurves: readonly RoadCurve[];
  /** Rideable rectangle; soft damping starts `softMargin` metres inside it. */
  bounds: RideableBounds;
  /** Current road / place name at a world XZ point (e.g. "湖陵二路"). */
  roadNameAt: (x: number, z: number) => string;
  /** Optional river proximity query for ambience / HUD hints. */
  isNearWater?: (x: number, z: number) => boolean;
  /** Optional extra ground elevation (plazas, sidewalks) added on top of curves. */
  groundHeightAt?: (x: number, z: number) => number;
  /** Soft boundary margin in metres. Default 25. */
  softMargin?: number;
  /** Base ground elevation outside elevated curves. Default 0. */
  baseElevation?: number;
}

export interface PhysicsWorldDataInput {
  colliders?: readonly ColliderSegment[];
  curbs?: readonly CurbEdge[];
  roadCurves?: readonly RoadCurve[];
  bounds: RideableBounds;
  roadNameAt?: (x: number, z: number) => string;
  isNearWater?: (x: number, z: number) => boolean;
  groundHeightAt?: (x: number, z: number) => number;
  softMargin?: number;
  baseElevation?: number;
  /** Optional grid override; by default the grid covers the bounds (min 250 m). */
  grid?: Partial<SpatialGridConfig>;
}

/** Build a complete PhysicsWorldData, constructing the 250 m spatial grid. */
export function createPhysicsWorldData(input: PhysicsWorldDataInput): PhysicsWorldData {
  const colliders = input.colliders ?? [];
  const curbs = input.curbs ?? [];
  const width = Math.max(1, input.bounds.maxX - input.bounds.minX);
  const depth = Math.max(1, input.bounds.maxZ - input.bounds.minZ);
  const grid = new SpatialGridIndex(colliders, curbs, {
    originX: input.grid?.originX ?? input.bounds.minX,
    originZ: input.grid?.originZ ?? input.bounds.minZ,
    sizeX: input.grid?.sizeX ?? Math.max(CORE_GRID_SIZE, width),
    sizeZ: input.grid?.sizeZ ?? Math.max(CORE_GRID_SIZE, depth),
    cellSize: input.grid?.cellSize ?? DEFAULT_CELL_SIZE,
  });
  return {
    colliders,
    curbs,
    grid,
    roadCurves: input.roadCurves ?? [],
    bounds: input.bounds,
    roadNameAt: input.roadNameAt ?? (() => ''),
    isNearWater: input.isNearWater,
    groundHeightAt: input.groundHeightAt,
    softMargin: input.softMargin ?? DEFAULT_SOFT_MARGIN,
    baseElevation: input.baseElevation ?? 0,
  };
}

/* ------------------------------------------------------------------ */
/* Small numeric helpers                                               */
/* ------------------------------------------------------------------ */

export function clampInt(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}
