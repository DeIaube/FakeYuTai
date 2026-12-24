/**
 * Photo-faithful Yutai street hero micro-scenes (Wave 1 module).
 *
 * Four real, photo-grounded local Yutai street vignettes, all placed in the
 * compiled City IR local ENU frame (`+X = East`, `+Y = Up`, `+Z = South`):
 *
 *  1. `中国石化 SINOPEC · EASY JOY 易捷` gas station — 鱼新一路 north side,
 *     directly from Baidu panorama `09016300011604121221108555H`
 *     (`sample_facade_yuxin_left_north.jpg`, pano camera at ENU ~(468.41, 622.41),
 *     heading 82.05°, centre view facing the north side). The station is shifted
 *     26 m west along the road and set back 4 m behind the north sidewalk edge:
 *     giant cantilevered red/silver canopy, exposed dark steel space-frame truss,
 *     two thick grey columns, two glowing red/white pump islands and the
 *     `EASY JOY 易捷便利店` service building tucked under/behind the canopy.
 *
 *  2. `谷亭镇建设小学` gate archway — 鱼新一路 south side, opposite the
 *     station, directly from `sample_facade_yuxin_right_south.jpg` (same pano,
 *     yaw 180° facing south): weathered white-tile gate pillars, flanking yard
 *     walls, elevated red steel-frame signboard over the school lane + a
 *     two-storey white-tile teaching wing set back behind the gate.
 *
 *  3. Southwest-bank yellow-blue riverside pavilion (`西支河南岸临水彩楼`) —
 *     from `sample_facade_left.jpg` (湖陵二路西支河桥 pano looking west along
 *     西支河): ochre-yellow upper storey, cobalt-blue colonnade / balcony,
 *     red pitched tile roof, placed on the south bank promenade right behind
 *     the existing `西支河` railing chain, ~40 m clear of 湖陵二路 & the bridge.
 *
 *  4. Curated living street corner vignettes (5) on wide sidewalk corners /
 *     plaza aprons along 湖陵二路 & 鱼新一路:
 *       - watermelon & fruit stall (`本地西瓜 1.5元/斤`) near the school/station
 *       - 鱼台龙虾 + 现蒸小笼包 breakfast stall cluster at 湖陵二路×鱼新一路 SW corner
 *       - bench + chess table corner on the 西支河 promenade beside the bridge
 *       - 鱼台大米 / 现磨豆浆 stall on the 湖陵二路 plaza apron by 孝贤广场
 *       - seasonal fruit stand on 鱼新一路 south sidewalk toward 人民商场
 *
 *  5. 谷亭老城街巷 (rd_0048) living-alley vignettes (6) tucked between the
 *     street lamps at lateral ±5.75 m along the Shot 13 ride corridor:
 *       - 古亭杂货 shopfront bays (striped awnings, red lanterns, produce
 *         baskets, crates, planters, lattice windows with warm glow)
 *       - 老城茶铺 tea-house bay (blue/cream awning, tea jars produce)
 *       - 现蒸小笼包 steamed-bun cart with canopy, dining table & stools
 *       - cargo tricycle corner with clothesline & planters
 *       - old-town doorway with eave lanterns, stone bench & tea thermos
 *
 * Every anchor is derived at build time from the IR road centerlines / river
 * railing chain (with hard-coded ENU fallbacks), so every scene sits behind a
 * sidewalk / railing and NEVER blocks a road carriageway.
 *
 * Batching: all static geometry is merged into four
 * material buckets (vertex-coloured matte, vertex-coloured gloss, emissive,
 * single CanvasTexture sign atlas) => 4 draw calls in the browser (3 headless).
 */

import * as THREE from 'three';
import type { CityIR, RoadRecord, WaterRecord } from '../ir/schema';
import {
  applyDirectionalHeightFog,
  getDefaultFogUniforms,
  type FogUniforms,
} from '../materials';

/* -------------------------------------------------------------------------- */
/* Public contract                                                             */
/* -------------------------------------------------------------------------- */

/** XZ collider segment [x1, z1, x2, z2] in world local-planar metres. */
export type MicroSceneCollider = [number, number, number, number];

export interface YutaiMicroScenesOptions {
  /** Shared directional height-fog uniforms (defaults to the global defaults). */
  fogUniforms?: FogUniforms | null;
  /**
   * Paint the CanvasTexture sign atlas (Sinopec fascia, EASY JOY, school
   * board, chalkboards...). Automatically disabled when `document` is absent
   * (Node / SSR verification) — signs degrade to their painted backing panels.
   */
  includeSigns?: boolean;
}

export interface YutaiMicroScenePlacement {
  id: string;
  name: string;
  /** World ENU anchor [x_east, z_south] in metres. */
  anchor: [number, number];
  /** Rotation about +Y (radians); local +Z is the scene's front facing. */
  yawRad: number;
}

export interface YutaiMicroSceneStats {
  drawCalls: number;
  triangles: number;
  sceneCount: number;
}

export interface YutaiMicroScenesResult {
  group: THREE.Group;
  colliders: MicroSceneCollider[];
  stats: YutaiMicroSceneStats;
  /** Metadata for debugging / diagnostics (not required by the contract). */
  placements: YutaiMicroScenePlacement[];
  dispose(): void;
}

/* -------------------------------------------------------------------------- */
/* Small math helpers                                                          */
/* -------------------------------------------------------------------------- */

type Vec3 = [number, number, number];
type ColorFn = (x: number, y: number, z: number, nx: number, ny: number, nz: number) => THREE.ColorRepresentation;
type ColorSpec = THREE.ColorRepresentation | ColorFn;

const ONE = new THREE.Vector3(1, 1, 1);
const _euler = new THREE.Euler();
const _quat = new THREE.Quaternion();
const _pos = new THREE.Vector3();
const _col = new THREE.Color();
const COLOR_CACHE = new Map<string, [number, number, number]>();

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Scale a `#rrggbb` colour in sRGB space (mul < 1 → shaded, `lift` → highlight),
 * clamping every channel to ≤ 245 so derived trim tones never burn to pure white.
 */
function tintHex(hex: string, mul: number, lift = 0): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const ch = (v: number): string => {
    const o = Math.round(clamp(v * mul + lift, 0, 245));
    return o.toString(16).padStart(2, '0');
  };
  return `#${ch((n >> 16) & 255)}${ch((n >> 8) & 255)}${ch(n & 255)}`;
}

function linearRGB(spec: THREE.ColorRepresentation): [number, number, number] {
  if (typeof spec === 'string' || typeof spec === 'number') {
    const key = typeof spec === 'number' ? `n:${spec}` : spec;
    let rgb = COLOR_CACHE.get(key);
    if (!rgb) {
      _col.set(spec as THREE.ColorRepresentation);
      rgb = [_col.r, _col.g, _col.b];
      COLOR_CACHE.set(key, rgb);
    }
    return rgb;
  }
  _col.set(spec as THREE.ColorRepresentation);
  return [_col.r, _col.g, _col.b];
}

function yawFromDir(dx: number, dz: number): number {
  // Three.js rotation.y = yaw maps local +Z to (sin(yaw), cos(yaw)) in XZ.
  return Math.atan2(dx, dz);
}

/* -------------------------------------------------------------------------- */
/* Geometry bucket (per material)                                              */
/* -------------------------------------------------------------------------- */

/**
 * Canonical non-indexed unit-cube template (36 vertices: 6 faces × 2 triangles,
 * same triangle order / winding / normals as THREE.BoxGeometry(1,1,1)). Built
 * once so axis-aligned / rotated boxes can be written straight into typed
 * arrays without allocating a BoxGeometry and round-tripping through
 * `toNonIndexed()` / `applyMatrix4()` (Wave 7 CPU build-profile optimisation).
 */
const BOX_TEMPLATE: { pos: Float32Array; nor: Float32Array } = (() => {
  const g = new THREE.BoxGeometry(1, 1, 1);
  const ng = g.toNonIndexed();
  const pos = (ng.getAttribute('position').array as Float32Array).slice();
  const nor = (ng.getAttribute('normal').array as Float32Array).slice();
  g.dispose();
  ng.dispose();
  return { pos, nor };
})();

/**
 * Accumulates non-indexed, consistently attributed (position / normal / uv /
 * colour) geometries and merges them into a single BufferGeometry. Vertex
 * colours are baked in linear space; an optional ground-contact AO darkens
 * geometry below ~1.75 m.
 *
 * Boxes (the bulk of the micro-scene geometry) take a lean fast path: their
 * 36-vertex cubes are written straight into three Float32Array chunks (no
 * BoxGeometry / BufferGeometry / BufferAttribute objects per box) and merged
 * into the final BufferGeometry in a single pre-sized pass. Spheres,
 * cylinders, prisms and atlas quads keep the generic BufferGeometry path.
 */
class GeometryBucket {
  /** Generic-path batch geometries (spheres / cylinders / prisms / sign quads). */
  readonly geos: THREE.BufferGeometry[] = [];
  /** Fast-path box chunks: positions / normals / colours (36 vertices each, uv = 0). */
  private boxPos: Float32Array[] = [];
  private boxNor: Float32Array[] = [];
  private boxCol: Float32Array[] = [];

  constructor(readonly defaultAo = true) {}

  push(
    geo: THREE.BufferGeometry,
    color: ColorSpec,
    opts: { matrix?: THREE.Matrix4; ao?: boolean } = {},
  ): void {
    // Fast path: unsegmented BoxGeometry → write the 36-vertex cube directly.
    const boxGeo = geo as THREE.BoxGeometry;
    const bp = boxGeo.type === 'BoxGeometry' ? boxGeo.parameters : undefined;
    if (bp && bp.widthSegments === 1 && bp.heightSegments === 1 && bp.depthSegments === 1) {
      geo.dispose();
      this.pushBox(bp.width, bp.height, bp.depth, color, opts);
      return;
    }

    let g = geo.index ? geo.toNonIndexed() : geo;
    if (g !== geo) geo.dispose();
    if (opts.matrix) g.applyMatrix4(opts.matrix);
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const pos = g.getAttribute('position');
    const nor = g.getAttribute('normal');
    if (!g.getAttribute('uv')) {
      g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(pos.count * 2), 2));
    }
    for (const name of Object.keys(g.attributes)) {
      if (name !== 'position' && name !== 'normal' && name !== 'uv' && name !== 'color') {
        g.deleteAttribute(name);
      }
    }
    g.clearGroups();

    const count = pos.count;
    const colors = new Float32Array(count * 3);
    const useAo = opts.ao ?? this.defaultAo;
    const isFn = typeof color === 'function';
    for (let i = 0; i < count; i += 1) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      const spec = isFn
        ? (color as ColorFn)(x, y, z, nor.getX(i), nor.getY(i), nor.getZ(i))
        : (color as THREE.ColorRepresentation);
      const rgb = linearRGB(spec);
      const f = useAo ? 0.8 + 0.2 * clamp((y - 0.05) / 1.7, 0, 1) : 1;
      colors[i * 3] = rgb[0] * f;
      colors[i * 3 + 1] = rgb[1] * f;
      colors[i * 3 + 2] = rgb[2] * f;
    }
    g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    this.geos.push(g);
  }

  /**
   * Fast-path box writer: identical output to the generic path for
   * BoxGeometry(w, h, d) (unit template scaled by w/h/d, matrix-transformed,
   * vertex-coloured, AO-shaded) written into three Float32Array chunks with no
   * intermediate three.js geometry / attribute objects.
   */
  pushBox(
    w: number,
    h: number,
    d: number,
    color: ColorSpec,
    opts: { matrix?: THREE.Matrix4; ao?: boolean } = {},
  ): void {
    const tplPos = BOX_TEMPLATE.pos;
    const tplNor = BOX_TEMPLATE.nor;
    const e = opts.matrix ? opts.matrix.elements : null;
    const count = 36;
    const positions = new Float32Array(count * 3);
    const normals = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const useAo = opts.ao ?? this.defaultAo;
    const isFn = typeof color === 'function';
    const flat = isFn ? null : linearRGB(color as THREE.ColorRepresentation);
    for (let i = 0; i < count; i += 1) {
      const i3 = i * 3;
      let x = tplPos[i3]! * w;
      let y = tplPos[i3 + 1]! * h;
      let z = tplPos[i3 + 2]! * d;
      let nx = tplNor[i3]!;
      let ny = tplNor[i3 + 1]!;
      let nz = tplNor[i3 + 2]!;
      if (e) {
        const tx = e[0]! * x + e[4]! * y + e[8]! * z + e[12]!;
        const ty = e[1]! * x + e[5]! * y + e[9]! * z + e[13]!;
        const tz = e[2]! * x + e[6]! * y + e[10]! * z + e[14]!;
        x = tx;
        y = ty;
        z = tz;
        const tnx = e[0]! * nx + e[4]! * ny + e[8]! * nz;
        const tny = e[1]! * nx + e[5]! * ny + e[9]! * nz;
        const tnz = e[2]! * nx + e[6]! * ny + e[10]! * nz;
        const nl = Math.hypot(tnx, tny, tnz) || 1;
        nx = tnx / nl;
        ny = tny / nl;
        nz = tnz / nl;
      }
      positions[i3] = x;
      positions[i3 + 1] = y;
      positions[i3 + 2] = z;
      normals[i3] = nx;
      normals[i3 + 1] = ny;
      normals[i3 + 2] = nz;
      const rgb = isFn ? linearRGB((color as ColorFn)(x, y, z, nx, ny, nz)) : flat!;
      const f = useAo ? 0.8 + 0.2 * clamp((y - 0.05) / 1.7, 0, 1) : 1;
      colors[i3] = rgb[0] * f;
      colors[i3 + 1] = rgb[1] * f;
      colors[i3 + 2] = rgb[2] * f;
    }
    this.boxPos.push(positions);
    this.boxNor.push(normals);
    this.boxCol.push(colors);
  }

  /** Transform every queued geometry (generic geos + box chunks) in place. */
  applyMatrix(m: THREE.Matrix4): void {
    for (let i = 0; i < this.geos.length; i += 1) this.geos[i]!.applyMatrix4(m);
    const e = m.elements;
    const e0 = e[0]!, e1 = e[1]!, e2 = e[2]!;
    const e4 = e[4]!, e5 = e[5]!, e6 = e[6]!;
    const e8 = e[8]!, e9 = e[9]!, e10 = e[10]!;
    const e12 = e[12]!, e13 = e[13]!, e14 = e[14]!;
    for (let k = 0; k < this.boxPos.length; k += 1) {
      const p = this.boxPos[k]!;
      const n = this.boxNor[k]!;
      for (let i = 0; i < p.length; i += 3) {
        const x = p[i]!;
        const y = p[i + 1]!;
        const z = p[i + 2]!;
        p[i] = e0 * x + e4 * y + e8 * z + e12;
        p[i + 1] = e1 * x + e5 * y + e9 * z + e13;
        p[i + 2] = e2 * x + e6 * y + e10 * z + e14;
        const nx = n[i]!;
        const ny = n[i + 1]!;
        const nz = n[i + 2]!;
        const tnx = e0 * nx + e4 * ny + e8 * nz;
        const tny = e1 * nx + e5 * ny + e9 * nz;
        const tnz = e2 * nx + e6 * ny + e10 * nz;
        const nl = Math.hypot(tnx, tny, tnz) || 1;
        n[i] = tnx / nl;
        n[i + 1] = tny / nl;
        n[i + 2] = tnz / nl;
      }
    }
  }

  /** Move every queued geometry from `src` onto this bucket (ownership transfer). */
  append(src: GeometryBucket): void {
    for (const g of src.geos) this.geos.push(g);
    src.geos.length = 0;
    for (let k = 0; k < src.boxPos.length; k += 1) {
      this.boxPos.push(src.boxPos[k]!);
      this.boxNor.push(src.boxNor[k]!);
      this.boxCol.push(src.boxCol[k]!);
    }
    src.boxPos.length = 0;
    src.boxNor.length = 0;
    src.boxCol.length = 0;
  }

  /** Drop all queued geometry (used by dispose). */
  clear(): void {
    this.geos.length = 0;
    this.boxPos.length = 0;
    this.boxNor.length = 0;
    this.boxCol.length = 0;
  }

  build(): THREE.BufferGeometry | null {
    const n = this.geos.length;
    const bn = this.boxPos.length;
    if (n === 0 && bn === 0) return null;
    // Fast single-pass merge: every queued geometry is non-indexed with
    // position / normal / uv / color Float32Array attributes (guaranteed by
    // `push` / `pushBox`), so pre-size four arrays and copy each chunk directly.
    let total = 0;
    for (let i = 0; i < n; i += 1) total += this.geos[i]!.getAttribute('position').count;
    for (let i = 0; i < bn; i += 1) total += this.boxPos[i]!.length / 3;
    const positions = new Float32Array(total * 3);
    const normals = new Float32Array(total * 3);
    const uvs = new Float32Array(total * 2);
    const colors = new Float32Array(total * 3);
    let v = 0;
    for (let i = 0; i < n; i += 1) {
      const g = this.geos[i]!;
      const p = g.getAttribute('position');
      const nn = g.getAttribute('normal');
      const u = g.getAttribute('uv');
      const c = g.getAttribute('color');
      const cnt = p.count;
      positions.set(p.array as ArrayLike<number>, v * 3);
      if (nn) normals.set(nn.array as ArrayLike<number>, v * 3);
      if (u) uvs.set(u.array as ArrayLike<number>, v * 2);
      if (c) colors.set(c.array as ArrayLike<number>, v * 3);
      g.dispose();
      v += cnt;
    }
    for (let i = 0; i < bn; i += 1) {
      const p = this.boxPos[i]!;
      positions.set(p, v * 3);
      normals.set(this.boxNor[i]!, v * 3);
      colors.set(this.boxCol[i]!, v * 3);
      v += p.length / 3;
    }
    this.clear();
    if (total === 0) return null;
    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    merged.computeBoundingBox();
    merged.computeBoundingSphere();
    return merged;
  }
}

/* -------------------------------------------------------------------------- */
/* Primitive helpers (scene-local coordinates)                                 */
/* -------------------------------------------------------------------------- */

interface RotOpts {
  rx?: number;
  ry?: number;
  rz?: number;
  ao?: boolean;
}

function addBoxC(
  bucket: GeometryBucket,
  w: number,
  h: number,
  d: number,
  cx: number,
  cy: number,
  cz: number,
  color: ColorSpec,
  opts: RotOpts = {},
): void {
  _euler.set(opts.rx ?? 0, opts.ry ?? 0, opts.rz ?? 0, 'YXZ');
  _quat.setFromEuler(_euler);
  _pos.set(cx, cy, cz);
  const m = new THREE.Matrix4().compose(_pos, _quat, ONE);
  bucket.pushBox(w, h, d, color, { matrix: m, ao: opts.ao });
}

/** Axis-aligned (or Y/X/Z rotated about its centre) box with `yBottom` base. */
function addBox(
  bucket: GeometryBucket,
  w: number,
  h: number,
  d: number,
  x: number,
  yBottom: number,
  z: number,
  color: ColorSpec,
  opts: RotOpts = {},
): void {
  addBoxC(bucket, w, h, d, x, yBottom + h / 2, z, color, opts);
}

interface CylOpts extends RotOpts {
  seg?: number;
  open?: boolean;
}

/** Vertical cylinder with `yBottom` base. */
function addCyl(
  bucket: GeometryBucket,
  rTop: number,
  rBottom: number,
  h: number,
  x: number,
  yBottom: number,
  z: number,
  color: ColorSpec,
  opts: CylOpts = {},
): void {
  addCylC(bucket, rTop, rBottom, h, x, yBottom + h / 2, z, color, opts);
}

/** Cylinder centred at (cx, cy, cz) — used for wheels / rotated parts. */
function addCylC(
  bucket: GeometryBucket,
  rTop: number,
  rBottom: number,
  h: number,
  cx: number,
  cy: number,
  cz: number,
  color: ColorSpec,
  opts: CylOpts = {},
): void {
  const geo = new THREE.CylinderGeometry(rTop, rBottom, h, opts.seg ?? 10, 1, opts.open ?? false);
  _euler.set(opts.rx ?? 0, opts.ry ?? 0, opts.rz ?? 0, 'YXZ');
  _quat.setFromEuler(_euler);
  _pos.set(cx, cy, cz);
  const m = new THREE.Matrix4().compose(_pos, _quat, ONE);
  bucket.push(geo, color, { matrix: m, ao: opts.ao });
}

interface SphereOpts {
  ws?: number;
  hs?: number;
  sx?: number;
  sy?: number;
  sz?: number;
  ry?: number;
  ao?: boolean;
}

function addSphere(
  bucket: GeometryBucket,
  r: number,
  x: number,
  y: number,
  z: number,
  color: ColorSpec,
  opts: SphereOpts = {},
): void {
  const geo = new THREE.SphereGeometry(r, opts.ws ?? 9, opts.hs ?? 6);
  const scale = new THREE.Vector3(opts.sx ?? 1, opts.sy ?? 1, opts.sz ?? 1);
  _euler.set(0, opts.ry ?? 0, 0, 'YXZ');
  _quat.setFromEuler(_euler);
  _pos.set(x, y, z);
  const m = new THREE.Matrix4().compose(_pos, _quat, scale);
  bucket.push(geo, color, { matrix: m, ao: opts.ao });
}

/** Vertical prism extruded from an XZ polygon between yBottom..yTop. */
function addPrism(
  bucket: GeometryBucket,
  ptsXZ: Array<[number, number]>,
  yBottom: number,
  yTop: number,
  sideColor: ColorSpec,
  topColor?: ColorSpec,
  ao = true,
): void {
  const shape = new THREE.Shape();
  ptsXZ.forEach(([x, z], i) => {
    if (i === 0) shape.moveTo(x, -z);
    else shape.lineTo(x, -z);
  });
  shape.closePath();
  const height = Math.max(0.001, yTop - yBottom);
  const geo = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false, steps: 1, curveSegments: 1 });
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, yBottom, 0);
  if (topColor) {
    const sideFn: ColorFn | null = typeof sideColor === 'function' ? sideColor : null;
    const sideFlat: THREE.ColorRepresentation = typeof sideColor === 'function' ? '#ffffff' : sideColor;
    const topFn: ColorFn | null = typeof topColor === 'function' ? topColor : null;
    const topFlat: THREE.ColorRepresentation = typeof topColor === 'function' ? '#ffffff' : topColor;
    bucket.push(
      geo,
      (x, y, z, nx, ny, nz): THREE.ColorRepresentation => {
        if (ny > 0.5) return topFn ? topFn(x, y, z, nx, ny, nz) : topFlat;
        return sideFn ? sideFn(x, y, z, nx, ny, nz) : sideFlat;
      },
      { ao },
    );
  } else {
    bucket.push(geo, sideColor, { ao });
  }
}

/** Extrude a ZY profile (points [z, y]) along X from xMin..xMax. */
function extrudeZY(
  bucket: GeometryBucket,
  ptsZY: Array<[number, number]>,
  xMin: number,
  xMax: number,
  color: ColorSpec,
): void {
  const shape = new THREE.Shape();
  ptsZY.forEach(([z, y], i) => {
    if (i === 0) shape.moveTo(-z, y);
    else shape.lineTo(-z, y);
  });
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(0.001, xMax - xMin),
    bevelEnabled: false,
    steps: 1,
    curveSegments: 1,
  });
  geo.rotateY(Math.PI / 2);
  geo.translate(xMin, 0, 0);
  bucket.push(geo, color);
}

function addTri(bucket: GeometryBucket, a: Vec3, b: Vec3, c: Vec3, color: ColorSpec): void {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1], 2));
  geo.computeVertexNormals();
  bucket.push(geo, color);
}

/* -------------------------------------------------------------------------- */
/* CanvasTexture sign atlas                                                    */
/* -------------------------------------------------------------------------- */

const ATLAS_W = 2048;
// 1536 tall (was 1024): the extra bottom shelf (y 1024–1536) holds the tall
// wall-mounted chalk menu slate (alleyMenu 224×480) with 8 px gutters while
// every pre-existing shelf keeps its exact pixel rectangle below y 1024.
const ATLAS_H = 1536;

type SignKey =
  | 'sinopecFront'
  | 'sinopecSide'
  | 'easyJoy'
  | 'sinopecPromo'
  | 'priceTotem'
  | 'pumpGrades'
  | 'easyJoyPoster'
  | 'schoolSign'
  | 'schoolPlaque'
  | 'schoolSlogan'
  | 'pavilionHoriz'
  | 'pavilionVert'
  | 'stallCrayfish'
  | 'stallWatermelon'
  | 'stallRice'
  | 'stallFruit'
  | 'chessLabel'
  | 'alleyShop'
  | 'alleyTea'
  | 'alleyNoodle'
  | 'alleyMenu'
  | 'alleyBoard'
  | 'alleyDepot'
  | 'alleyFu'
  | 'plateLuH'
  | 'flagWine'
  | 'flagTea'
  | 'schoolLedBanner'
  | 'schoolWarnSign'
  | 'policePost';

interface SignRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Packed layout — no two regions overlap, ≥ 8 px gutters, every rect inside
 * 2048×1536. Wave 12 repacked all 30 regions (MaxRects) to make room for the
 * school-gate LED banner, roadside warning board and 校园警务室 lightbox;
 * all draw routines are region-relative, so only this table moves.
 */
const SIGN_LAYOUT: Record<SignKey, SignRegion> = {
  sinopecFront: { x: 0, y: 0, w: 1536, h: 128 }, // 12:1 -> plane 10.6 x 0.883 (trimmed front)
  easyJoy: { x: 0, y: 136, w: 960, h: 116 }, // 8.28:1 -> plane 7.2 x 0.87
  schoolLedBanner: { x: 968, y: 136, w: 960, h: 72 }, // 13.33:1 -> plane 8.6 x 0.645 (校门红色 LED 滚动横幅)
  schoolSign: { x: 0, y: 260, w: 1280, h: 160 }, // 8:1 -> plane 9.1 x 1.14
  priceTotem: { x: 0, y: 428, w: 576, h: 960 }, // 2x high-DPI 0.6:1 -> plane 2.04 x 3.40 (92#/95#/0#)
  sinopecSide: { x: 0, y: 1396, w: 640, h: 128 }, // 5:1 -> plane 6.6 x 1.32
  schoolSlogan: { x: 1288, y: 216, w: 592, h: 128 }, // 4.625:1 -> plane 3.4 x 0.735
  policePost: { x: 1544, y: 0, w: 448, h: 112 }, // 4:1 -> plane 1.44 x 0.36 (校园警务室 booth lightbox)
  chessLabel: { x: 1288, y: 352, w: 400, h: 272 },
  stallFruit: { x: 648, y: 428, w: 400, h: 272 },
  pumpGrades: { x: 584, y: 708, w: 400, h: 120 }, // 3.33:1 -> plane 0.56 x 0.168
  sinopecPromo: { x: 584, y: 836, w: 400, h: 128 }, // 3.125:1 -> plane 2.25 x 0.72
  pavilionVert: { x: 1888, y: 216, w: 128, h: 512 },
  stallWatermelon: { x: 584, y: 972, w: 400, h: 272 },
  flagWine: { x: 1696, y: 352, w: 144, h: 280 }, // 0.514:1 -> plane 0.46 x 0.89 (酒旗)
  alleyMenu: { x: 992, y: 736, w: 224, h: 480 }, // 0.467:1 -> plane 0.64 x 1.38 (chalk menu slate)
  stallCrayfish: { x: 648, y: 1252, w: 400, h: 272 },
  alleyDepot: { x: 1224, y: 640, w: 560, h: 160 }, // 3.5:1 -> plane 1.82 x 0.52 (古亭供销社 depot board)
  stallRice: { x: 1056, y: 1224, w: 400, h: 272 },
  schoolPlaque: { x: 1224, y: 808, w: 304, h: 128 }, // 2.375:1 -> plane 0.88 x 0.37
  alleyBoard: { x: 1464, y: 944, w: 560, h: 160 }, // 3.5:1 -> plane 1.26 x 0.36 (古亭酒坊 timber shop board)
  plateLuH: { x: 1792, y: 736, w: 240, h: 80 }, // 3:1 -> plane 0.42 x 0.14 (鲁H blue plate)
  schoolWarnSign: { x: 1464, y: 1112, w: 256, h: 256 }, // 1:1 -> plane 0.94 x 0.94 (前方学校 减速慢行)
  pavilionHoriz: { x: 1464, y: 1376, w: 512, h: 96 },
  alleyShop: { x: 1536, y: 808, w: 240, h: 80 }, // 3:1 -> plane 2.7 x 0.9 (old-town shopfront)
  easyJoyPoster: { x: 1728, y: 1112, w: 304, h: 224 }, // 1.357:1 -> plane 0.66 x 0.49
  alleyTea: { x: 1784, y: 824, w: 232, h: 80 }, // 2.9:1 -> plane 2.61 x 0.9 (old-town tea house)
  flagTea: { x: 1056, y: 428, w: 144, h: 280 }, // 0.514:1 -> plane 0.46 x 0.89 (茶旗)
  alleyNoodle: { x: 1224, y: 944, w: 220, h: 80 }, // 2.75:1 -> plane 2.475 x 0.9 (old-town noodle shop)
  alleyFu: { x: 1224, y: 1032, w: 128, h: 128 }, // 1:1 -> plane 0.36 x 0.36 (red paper-cut 福 diamond)
};

/**
 * Per-region emissive gain painted into the dusk emissive atlas (0 = stays
 * dark; 1 = full brightness backlit lightbox). Sign faces whose real-world
 * counterparts are internally lit (Sinopec fascia, price totem, EasyJoy
 * lightbox) bloom at dusk / golden hour; matte chalkboards stay dark.
 */
const SIGN_EMISSIVE_GAIN: Partial<Record<SignKey, number>> = {
  sinopecFront: 1.0,
  sinopecSide: 1.0,
  easyJoy: 0.9,
  sinopecPromo: 0.85,
  priceTotem: 1.0,
  pumpGrades: 0.8,
  easyJoyPoster: 0.7,
  schoolSign: 0.4,
  schoolPlaque: 0.35,
  schoolSlogan: 0.2,
  schoolLedBanner: 1.0,
  policePost: 0.85,
  pavilionHoriz: 0.6,
  pavilionVert: 0.6,
  alleyShop: 0.45,
  alleyTea: 0.45,
  alleyNoodle: 0.45,
  alleyBoard: 0.4,
  alleyDepot: 0.4,
};

const FONT_CN =
  '"PingFang SC", "Hiragino Sans GB", "Heiti SC", "Microsoft YaHei", "Noto Sans CJK SC", "WenQuanYi Micro Hei", sans-serif';

interface SignAtlas {
  texture: THREE.CanvasTexture;
  /** Black-masked dusk emissive companion for the same atlas layout. */
  emissiveTexture: THREE.CanvasTexture | null;
  regions: Record<SignKey, SignRegion>;
}

function measureSpacedText(ctx: CanvasRenderingContext2D, text: string, tracking: number): number {
  const chars = Array.from(text);
  let total = 0;
  for (const ch of chars) total += ctx.measureText(ch).width + tracking;
  return Math.max(0, total - tracking);
}

function drawSpacedText(ctx: CanvasRenderingContext2D, text: string, xLeft: number, y: number, tracking: number): void {
  const chars = Array.from(text);
  let x = xLeft;
  const prevAlign = ctx.textAlign;
  ctx.textAlign = 'left';
  for (const ch of chars) {
    ctx.fillText(ch, x, y);
    x += ctx.measureText(ch).width + tracking;
  }
  ctx.textAlign = prevAlign;
}

function drawSpacedCentered(ctx: CanvasRenderingContext2D, text: string, cx: number, y: number, tracking: number): void {
  const chars = Array.from(text);
  let total = 0;
  const widths = chars.map((ch) => {
    const w = ctx.measureText(ch).width;
    total += w;
    return w;
  });
  total += tracking * Math.max(0, chars.length - 1);
  drawSpacedText(ctx, text, cx - total / 2, y, tracking);
  void widths;
}

function drawSinopecEmblem(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = '#c01f26';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.78, 0, Math.PI * 2);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = Math.max(2, r * 0.1);
  ctx.stroke();
  // Stylised "S" swirl
  ctx.beginPath();
  ctx.moveTo(cx + r * 0.36, cy - r * 0.32);
  ctx.bezierCurveTo(cx + r * 0.05, cy - r * 0.58, cx - r * 0.42, cy - r * 0.35, cx - r * 0.34, cy - r * 0.06);
  ctx.bezierCurveTo(cx - r * 0.28, cy + r * 0.16, cx + r * 0.34, cy + r * 0.02, cx + r * 0.36, cy + r * 0.28);
  ctx.bezierCurveTo(cx + r * 0.36, cy + r * 0.52, cx - r * 0.1, cy + r * 0.58, cx - r * 0.36, cy + r * 0.34);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = Math.max(2.5, r * 0.15);
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx + r * 0.46, cy - r * 0.46, r * 0.13, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.restore();
}

function drawSinopecFront(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#d3343a');
  g.addColorStop(0.34, '#be2229');
  g.addColorStop(0.8, '#a51a21');
  g.addColorStop(1, '#8c141a');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);

  // Panel seams + top gloss + bottom silver line
  for (let i = 1; i < 6; i += 1) {
    const x = (i / 6) * w;
    ctx.fillStyle = 'rgba(55,6,8,0.20)';
    ctx.fillRect(x, 0, 2, h);
    ctx.fillStyle = 'rgba(255,255,255,0.10)';
    ctx.fillRect(x + 2, 0, 1, h);
  }
  ctx.fillStyle = 'rgba(255,255,255,0.15)';
  ctx.fillRect(0, 0, w, 10);
  ctx.fillStyle = 'rgba(255,250,245,0.28)';
  ctx.fillRect(0, h - 13, w, 3);

  // Left silver logo panel
  const panelW = Math.round(h * 1.55);
  const pg = ctx.createLinearGradient(0, 0, 0, h);
  pg.addColorStop(0, '#e8e9e6');
  pg.addColorStop(0.5, '#cfd1cf');
  pg.addColorStop(1, '#aeb1af');
  ctx.fillStyle = pg;
  ctx.fillRect(0, 0, panelW, h);
  ctx.fillStyle = 'rgba(110,18,20,0.6)';
  ctx.fillRect(panelW - 4, 0, 4, h);
  drawSinopecEmblem(ctx, panelW / 2, h * 0.4, h * 0.27);
  ctx.fillStyle = '#b31f26';
  ctx.font = `800 ${Math.round(h * 0.2)}px "Helvetica Neue", Arial, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('Sinopec', panelW / 2, h * 0.84);

  // Main lettering: lay out 中国石化 + SINOPEC as one centred lockup inside
  // the red field right of the silver logo panel; auto-shrink to fit so the
  // two wordmarks never overlap or clip.
  const pad = Math.round(h * 0.18);
  const avail = w - panelW - pad * 2;
  let cnSize = h * 0.62;
  let enSize = h * 0.46;
  let cnTrack = h * 0.08;
  let enTrack = h * 0.085;
  let gap = h * 0.62;
  ctx.font = `900 ${Math.round(cnSize)}px ${FONT_CN}`;
  let cnW = measureSpacedText(ctx, '中国石化', cnTrack);
  ctx.font = `800 ${Math.round(enSize)}px "Helvetica Neue", Arial, sans-serif`;
  let enW = measureSpacedText(ctx, 'SINOPEC', enTrack);
  const total = cnW + gap + enW;
  if (total > avail) {
    const k = avail / total;
    cnSize *= k;
    enSize *= k;
    cnTrack *= k;
    enTrack *= k;
    gap *= k;
    ctx.font = `900 ${Math.round(cnSize)}px ${FONT_CN}`;
    cnW = measureSpacedText(ctx, '中国石化', cnTrack);
    ctx.font = `800 ${Math.round(enSize)}px "Helvetica Neue", Arial, sans-serif`;
    enW = measureSpacedText(ctx, 'SINOPEC', enTrack);
  }
  const x0 = panelW + pad + Math.max(0, (avail - (cnW + gap + enW)) / 2);
  ctx.fillStyle = '#f6f3ee';
  ctx.shadowColor = 'rgba(55,6,8,0.55)';
  ctx.shadowOffsetY = 3;
  ctx.shadowBlur = 2;
  ctx.font = `900 ${Math.round(cnSize)}px ${FONT_CN}`;
  drawSpacedCentered(ctx, '中国石化', x0 + cnW / 2, h * 0.52, cnTrack);
  ctx.font = `800 ${Math.round(enSize)}px "Helvetica Neue", Arial, sans-serif`;
  drawSpacedCentered(ctx, 'SINOPEC', x0 + cnW + gap + enW / 2, h * 0.54, enTrack);
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetY = 0;
  ctx.shadowBlur = 0;
}

function drawSinopecSide(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#d3343a');
  g.addColorStop(0.4, '#bd2128');
  g.addColorStop(1, '#8f161c');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = 'rgba(255,255,255,0.14)';
  ctx.fillRect(0, 0, w, 8);
  ctx.fillStyle = 'rgba(255,250,245,0.25)';
  ctx.fillRect(0, h - 10, w, 3);

  const panelW = Math.round(h * 1.3);
  const pg = ctx.createLinearGradient(0, 0, 0, h);
  pg.addColorStop(0, '#e8e9e6');
  pg.addColorStop(0.5, '#cfd1cf');
  pg.addColorStop(1, '#aeb1af');
  ctx.fillStyle = pg;
  ctx.fillRect(0, 0, panelW, h);
  drawSinopecEmblem(ctx, panelW / 2, h * 0.42, h * 0.28);
  ctx.fillStyle = '#b31f26';
  ctx.font = `800 ${Math.round(h * 0.19)}px "Helvetica Neue", Arial, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('Sinopec', panelW / 2, h * 0.84);

  // Centred lockup in the narrower red field; auto-shrink so neither wordmark
  // overlaps the other or clips at the right edge of the canopy side sign.
  const pad = Math.round(h * 0.18);
  const avail = w - panelW - pad * 2;
  let cnSize = h * 0.44;
  let enSize = h * 0.33;
  let cnTrack = h * 0.04;
  let enTrack = h * 0.055;
  let gap = h * 0.28;
  ctx.font = `900 ${Math.round(cnSize)}px ${FONT_CN}`;
  let cnW = measureSpacedText(ctx, '中国石化', cnTrack);
  ctx.font = `800 ${Math.round(enSize)}px "Helvetica Neue", Arial, sans-serif`;
  let enW = measureSpacedText(ctx, 'SINOPEC', enTrack);
  const total = cnW + gap + enW;
  if (total > avail) {
    const k = avail / total;
    cnSize *= k;
    enSize *= k;
    cnTrack *= k;
    enTrack *= k;
    gap *= k;
    ctx.font = `900 ${Math.round(cnSize)}px ${FONT_CN}`;
    cnW = measureSpacedText(ctx, '中国石化', cnTrack);
    ctx.font = `800 ${Math.round(enSize)}px "Helvetica Neue", Arial, sans-serif`;
    enW = measureSpacedText(ctx, 'SINOPEC', enTrack);
  }
  const x0 = panelW + pad + Math.max(0, (avail - (cnW + gap + enW)) / 2);
  ctx.fillStyle = '#f6f3ee';
  ctx.shadowColor = 'rgba(55,6,8,0.5)';
  ctx.shadowOffsetY = 2;
  ctx.font = `900 ${Math.round(cnSize)}px ${FONT_CN}`;
  drawSpacedCentered(ctx, '中国石化', x0 + cnW / 2, h * 0.52, cnTrack);
  ctx.font = `800 ${Math.round(enSize)}px "Helvetica Neue", Arial, sans-serif`;
  drawSpacedCentered(ctx, 'SINOPEC', x0 + cnW + gap + enW / 2, h * 0.54, enTrack);
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetY = 0;
}

function drawEasyJoy(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.fillStyle = '#f3f1ea';
  ctx.fillRect(0, 0, w, h);
  // Signature green fascia band with amber pinstripe along the top edge.
  ctx.fillStyle = '#1f7a45';
  ctx.fillRect(0, 0, w, Math.round(h * 0.105));
  ctx.fillStyle = '#e6a93a';
  ctx.fillRect(0, Math.round(h * 0.105), w, Math.max(3, Math.round(h * 0.028)));
  ctx.fillStyle = 'rgba(0,0,0,0.08)';
  ctx.fillRect(0, h - 3, w, 3);

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  const enSize = Math.round(h * 0.4);
  ctx.font = `italic 900 ${enSize}px "Helvetica Neue", Arial, sans-serif`;
  ctx.fillStyle = '#1f7a45';
  ctx.fillText('EASY', 24, h * 0.37);
  const easyW = ctx.measureText('EASY ').width;
  ctx.fillStyle = '#c8202a';
  ctx.fillText('JOY', 24 + easyW, h * 0.37);
  const joyEnd = 24 + easyW + ctx.measureText('JOY').width;

  ctx.fillStyle = '#17553a';
  ctx.font = `900 ${Math.round(h * 0.46)}px ${FONT_CN}`;
  drawSpacedText(ctx, '易捷便利店', joyEnd + 24, h * 0.37, 5);

  // Red promise strip: larger bold white 易捷万店无假货 + amber 24小时便利店
  // so both read at native 1280×720 (previously a 24 px 1-line 700-weight strip).
  const bandX = Math.round(w * 0.2);
  const bandY = Math.round(h * 0.63);
  const bandW = w - bandX - Math.round(w * 0.015);
  const bandH = h - bandY - 6;
  ctx.fillStyle = '#c22228';
  ctx.fillRect(bandX, bandY, bandW, bandH);
  ctx.fillStyle = '#e6a93a';
  ctx.fillRect(bandX, bandY, bandW, 3);
  ctx.fillStyle = '#fff6ec';
  ctx.font = `900 ${Math.round(h * 0.29)}px ${FONT_CN}`;
  ctx.textAlign = 'left';
  ctx.fillText('易捷万店无假货', bandX + 18, bandY + bandH * 0.56);
  ctx.fillStyle = '#ffe27a';
  ctx.font = `800 ${Math.round(h * 0.225)}px ${FONT_CN}`;
  ctx.textAlign = 'right';
  ctx.fillText('24小时便利店', bandX + bandW - 16, bandY + bandH * 0.56);
}

function drawSinopecPromo(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#cf2a30');
  g.addColorStop(1, '#a61920');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(255,225,150,0.9)';
  ctx.lineWidth = 5;
  ctx.strokeRect(6, 6, w - 12, h - 12);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffe27a';
  ctx.font = `900 ${Math.round(h * 0.42)}px ${FONT_CN}`;
  ctx.fillText('周三惠油日', w / 2, h * 0.40);
  ctx.fillStyle = '#fff3e4';
  ctx.font = `700 ${Math.round(h * 0.2)}px ${FONT_CN}`;
  ctx.fillText('加油满200元 立减20元', w / 2, h * 0.78);
}

/** Tall roadside price pylon: Sinopec header + 92# / 95# / 0# price rows. */
/**
 * 2x high-DPI illuminated digital fuel-price totem (576×960 atlas slot, 0.6:1
 * → plane 2.04 × 3.40 m): red-white 中国石化 SINOPEC header with emblem,
 * three dark LED readout panels (92# / 95# / 0#) with oversized glowing LED
 * price digits + 元/升 units, and the green EASY JOY 易捷 footer. No pure-white
 * paint is used; the atlas multiply pass clamps every texel ≤ 245.
 */
function drawPriceTotem(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  // Brushed-silver cabinet ground.
  ctx.fillStyle = '#efebe1';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#8f959a';
  ctx.lineWidth = 16;
  ctx.strokeRect(8, 8, w - 16, h - 16);
  ctx.strokeStyle = 'rgba(244,242,236,0.6)';
  ctx.lineWidth = 4;
  ctx.strokeRect(20, 20, w - 40, h - 40);
  ctx.strokeStyle = 'rgba(90,96,100,0.35)';
  ctx.lineWidth = 3;
  ctx.strokeRect(28, 28, w - 56, h - 56);

  // Sinopec red header band (emblem + wordmark).
  const headY = 40;
  const headH = 132;
  const hg = ctx.createLinearGradient(0, headY, 0, headY + headH);
  hg.addColorStop(0, '#d3343a');
  hg.addColorStop(1, '#a51a21');
  ctx.fillStyle = hg;
  ctx.fillRect(40, headY, w - 80, headH);
  drawSinopecEmblem(ctx, 112, headY + headH / 2, 50);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#fbf1e6';
  ctx.font = `900 66px ${FONT_CN}`;
  ctx.fillText('中国石化', 182, headY + 48);
  ctx.font = `800 30px "Helvetica Neue", Arial, sans-serif`;
  ctx.fillText('SINOPEC', 184, headY + 102);

  // Three illuminated LED fuel-grade / price rows.
  const rows = [
    { grade: '92#', price: '7.68', col: '#c02328', led: '#ff6a55' },
    { grade: '95#', price: '8.12', col: '#b8871f', led: '#ffc04a' },
    { grade: '0#', price: '7.35', col: '#2468a8', led: '#6cc8ff' },
  ];
  const bodyTop = 196;
  const footH = 74;
  const gap = 22;
  const rowH = (h - bodyTop - footH - 34 - gap * 2) / rows.length;
  rows.forEach((row, i) => {
    const y = bodyTop + i * (rowH + gap);
    // Cabinet bezel + dark recessed LED display panel.
    ctx.fillStyle = '#d6d2c7';
    ctx.fillRect(36, y, w - 72, rowH);
    ctx.fillStyle = '#1a1f24';
    ctx.fillRect(46, y + 10, w - 92, rowH - 20);
    ctx.fillStyle = 'rgba(244,242,236,0.08)';
    ctx.fillRect(46, y + 10, w - 92, 5);
    // Colour-coded grade pill (left).
    const pillW = 138;
    const pillH = rowH - 56;
    const px = 60;
    const py = y + 28;
    ctx.fillStyle = row.col;
    ctx.fillRect(px, py, pillW, pillH);
    ctx.fillStyle = 'rgba(244,242,236,0.24)';
    ctx.fillRect(px, py, pillW, 7);
    ctx.fillStyle = '#f7f1e4';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 64px "Helvetica Neue", Arial, sans-serif`;
    ctx.fillText(row.grade, px + pillW / 2, py + pillH / 2 + 3);
    // Oversized LED price digits with colour-keyed glow.
    ctx.save();
    ctx.textAlign = 'right';
    ctx.fillStyle = row.led;
    ctx.shadowColor = row.led;
    ctx.shadowBlur = 20;
    ctx.font = `900 106px "DIN Alternate", "Helvetica Neue", Arial, sans-serif`;
    ctx.fillText(row.price, w - 62, y + 94);
    ctx.restore();
    // Faint scanline texture across the digit field.
    ctx.fillStyle = 'rgba(18,22,26,0.22)';
    for (let sl = 0; sl < 5; sl += 1) {
      ctx.fillRect(214, y + 44 + sl * 26, w - 276, 2);
    }
    // Units + fresh-price caption.
    ctx.fillStyle = '#d8d2c2';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.font = `700 30px ${FONT_CN}`;
    ctx.fillText('元/升', w - 64, y + rowH - 36);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#b8b3a6';
    ctx.font = `700 25px ${FONT_CN}`;
    ctx.fillText('今日油价 · 国VI标准', 322, y + rowH - 36);
  });

  // Green EasyJoy footer strip.
  const fy = h - footH - 28;
  ctx.fillStyle = '#1f7a45';
  ctx.fillRect(40, fy, w - 80, footH);
  ctx.fillStyle = '#e6a93a';
  ctx.fillRect(40, fy, w - 80, 6);
  ctx.fillStyle = '#f6efe2';
  ctx.font = `800 36px ${FONT_CN}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('EASY JOY 易捷 · 24小时', w / 2, fy + footH / 2 + 6);
}

/** Three-colour fuel grade strip mounted on the pump dispenser head. */
function drawPumpGrades(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.fillStyle = '#f0ede4';
  ctx.fillRect(0, 0, w, h);
  const cols = [
    { label: '92#', col: '#c9242b' },
    { label: '95#', col: '#b8871f' },
    { label: '0#', col: '#2468a8' },
  ];
  const segW = w / cols.length;
  cols.forEach((c, i) => {
    const x = i * segW;
    ctx.fillStyle = c.col;
    ctx.fillRect(x + 5, 6, segW - 10, h - 12);
    ctx.fillStyle = 'rgba(255,255,255,0.25)';
    ctx.fillRect(x + 5, 6, segW - 10, 5);
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 62px "Helvetica Neue", Arial, sans-serif`;
    ctx.fillText(c.label, x + segW / 2, h * 0.52);
  });
  ctx.strokeStyle = '#8f959a';
  ctx.lineWidth = 3;
  ctx.strokeRect(2, 2, w - 4, h - 4);
}

/** Promotional coffee / convenience poster stuck on the EasyJoy glass door. */
function drawEasyJoyPoster(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#fbf6e8');
  g.addColorStop(1, '#efe4c8');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#1f7a45';
  ctx.fillRect(0, 0, w, Math.round(h * 0.24));
  ctx.fillStyle = '#fff6ec';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.font = `italic 900 34px "Helvetica Neue", Arial, sans-serif`;
  ctx.fillText('EASY JOY', w * 0.42, h * 0.125);
  ctx.fillStyle = '#f3d36a';
  ctx.font = `900 28px ${FONT_CN}`;
  ctx.fillText('易捷', w * 0.82, h * 0.125);
  // Big red accent circle with coffee cup doodle
  ctx.beginPath();
  ctx.arc(w * 0.26, h * 0.55, h * 0.19, 0, Math.PI * 2);
  ctx.fillStyle = '#c8202a';
  ctx.fill();
  ctx.fillStyle = '#fff5e8';
  ctx.fillRect(w * 0.26 - h * 0.09, h * 0.5, h * 0.15, h * 0.16);
  ctx.beginPath();
  ctx.arc(w * 0.26 + h * 0.065, h * 0.58, h * 0.05, 0, Math.PI * 2);
  ctx.strokeStyle = '#fff5e8';
  ctx.lineWidth = 4;
  ctx.stroke();
  // Headline
  ctx.fillStyle = '#1c5a3c';
  ctx.textAlign = 'left';
  ctx.font = `900 36px ${FONT_CN}`;
  ctx.fillText('现磨咖啡', w * 0.45, h * 0.48);
  ctx.fillStyle = '#c8202a';
  ctx.font = `800 26px ${FONT_CN}`;
  ctx.fillText('第二杯半价', w * 0.45, h * 0.66);
  ctx.fillStyle = '#6b6456';
  ctx.font = `700 16px ${FONT_CN}`;
  ctx.fillText('关东煮 · 鲜食 · 24H', w * 0.45, h * 0.84);
  ctx.strokeStyle = '#c8202a';
  ctx.lineWidth = 5;
  ctx.strokeRect(3, 3, w - 6, h - 6);
}

/** White marble name plaque mounted on the school gate pillar. */
function drawSchoolPlaque(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#efebe0');
  g.addColorStop(0.5, '#e2ddd0');
  g.addColorStop(1, '#cfc9ba');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  // Bevel
  ctx.strokeStyle = '#f8f5ec';
  ctx.lineWidth = 4;
  ctx.strokeRect(4, 4, w - 8, h - 8);
  ctx.strokeStyle = '#a8a294';
  ctx.lineWidth = 2;
  ctx.strokeRect(10, 10, w - 20, h - 20);
  ctx.fillStyle = '#a9221e';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(60,20,14,0.28)';
  ctx.shadowOffsetY = 2;
  ctx.font = `900 36px ${FONT_CN}`;
  drawSpacedCentered(ctx, '谷亭镇建设小学', w / 2, h * 0.54, 4);
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetY = 0;
}

/** Red-lettered school motto panel (好好学习 天天向上) on the yard wall. */
function drawSchoolSlogan(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#f1ede1');
  g.addColorStop(1, '#e0dbcd');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  for (let i = 0; i < 8; i += 1) {
    const sx = 20 + ((i * 173) % (w - 60));
    const sg = ctx.createLinearGradient(0, 0, 0, 46);
    sg.addColorStop(0, 'rgba(95,90,78,0.16)');
    sg.addColorStop(1, 'rgba(95,90,78,0)');
    ctx.fillStyle = sg;
    ctx.fillRect(sx, 0, 7 + (i % 3) * 3, 46);
  }
  ctx.strokeStyle = '#a9221e';
  ctx.lineWidth = 5;
  ctx.strokeRect(5, 5, w - 10, h - 10);
  ctx.fillStyle = '#b1221e';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 56px ${FONT_CN}`;
  drawSpacedCentered(ctx, '好好学习 天天向上', w / 2, h * 0.54, 6);
}

function drawSchoolSign(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#eeeadd');
  g.addColorStop(0.5, '#e6e1d3');
  g.addColorStop(1, '#d6d0c0');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  // Tile seams
  for (let x = 80; x < w; x += 80) {
    ctx.fillStyle = 'rgba(105,100,88,0.2)';
    ctx.fillRect(x, 0, 2, h);
  }
  for (let y = 40; y < h; y += 40) {
    ctx.fillStyle = 'rgba(105,100,88,0.14)';
    ctx.fillRect(0, y, w, 1.5);
  }
  // Weathering streaks
  for (let i = 0; i < 16; i += 1) {
    const sx = ((i * 197) % 1180) + 30;
    const sh = 30 + ((i * 53) % 100);
    const sg = ctx.createLinearGradient(0, 0, 0, sh);
    sg.addColorStop(0, 'rgba(70,66,56,0.22)');
    sg.addColorStop(1, 'rgba(70,66,56,0)');
    ctx.fillStyle = sg;
    ctx.fillRect(sx, 0, 8 + (i % 4) * 3, sh);
  }
  // Red frame + lettering
  ctx.strokeStyle = '#a9221e';
  ctx.lineWidth = 6;
  ctx.strokeRect(8, 8, w - 16, h - 16);
  ctx.fillStyle = '#b1221e';
  ctx.shadowColor = 'rgba(70,14,10,0.35)';
  ctx.shadowOffsetY = 3;
  ctx.shadowBlur = 1;
  ctx.textBaseline = 'middle';
  ctx.font = `900 ${Math.round(h * 0.74)}px ${FONT_CN}`;
  drawSpacedCentered(ctx, '谷亭镇建设小学', w / 2, h * 0.54, h * 0.07);
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetY = 0;
  ctx.shadowBlur = 0;
}

function drawPavilionHoriz(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#e2af36');
  g.addColorStop(1, '#c9941f');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#8c2118';
  ctx.lineWidth = 5;
  ctx.strokeRect(5, 5, w - 10, h - 10);
  ctx.fillStyle = '#8c2118';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 ${Math.round(h * 0.56)}px ${FONT_CN}`;
  drawSpacedCentered(ctx, '西支河临水茶楼', w / 2, h * 0.54, 5);
  // Blue corner diamonds
  for (const dx of [26, w - 26]) {
    ctx.save();
    ctx.translate(dx, h / 2);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#1d5ca6';
    ctx.fillRect(-9, -9, 18, 18);
    ctx.restore();
  }
}

function drawPavilionVert(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#e0ac32');
  g.addColorStop(1, '#c38f1d');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#8c2118';
  ctx.lineWidth = 5;
  ctx.strokeRect(5, 5, w - 10, h - 10);
  ctx.fillStyle = '#931f17';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 ${Math.round(w * 0.62)}px ${FONT_CN}`;
  const chars = Array.from('西支河鲜鱼馆');
  const top = 52;
  const step = (h - top * 2) / Math.max(1, chars.length - 1);
  chars.forEach((ch, i) => ctx.fillText(ch, w / 2, top + i * step));
}

/** Old-town timber shop board: weathered brown planks, gold frame + cream 古亭杂货. */
function drawAlleyShop(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#5d3c22');
  g.addColorStop(0.5, '#4a2d18');
  g.addColorStop(1, '#3a2211');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  for (let i = 1; i < 4; i += 1) {
    ctx.fillStyle = 'rgba(22,11,4,0.35)';
    ctx.fillRect(0, (i * h) / 4, w, 2);
  }
  // Subtle grain streaks
  for (let i = 0; i < 10; i += 1) {
    ctx.fillStyle = 'rgba(255,220,170,0.05)';
    ctx.fillRect((i * 71) % w, 8 + ((i * 37) % (h - 20)), 26 + (i % 3) * 12, 2);
  }
  ctx.strokeStyle = '#c9a45c';
  ctx.lineWidth = 5;
  ctx.strokeRect(5, 5, w - 10, h - 10);
  ctx.strokeStyle = 'rgba(255,236,196,0.32)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(11, 11, w - 22, h - 22);
  ctx.fillStyle = '#f4dfae';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(12,5,2,0.55)';
  ctx.shadowOffsetY = 2;
  ctx.font = `900 44px ${FONT_CN}`;
  drawSpacedCentered(ctx, '古亭杂货', w / 2, h * 0.53, 5);
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetY = 0;
  for (const dx of [15, w - 15]) {
    ctx.save();
    ctx.translate(dx, h / 2);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#c9a45c';
    ctx.fillRect(-6, -6, 12, 12);
    ctx.restore();
  }
}

/** Old-town tea-house board: deep lacquer green, gold frame + warm gold 老城茶铺. */
function drawAlleyTea(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#26443a');
  g.addColorStop(0.55, '#1c352c');
  g.addColorStop(1, '#13271f');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  for (let i = 0; i < 9; i += 1) {
    ctx.fillStyle = 'rgba(200,240,215,0.05)';
    ctx.fillRect((i * 67) % w, 10 + ((i * 29) % (h - 22)), 20 + (i % 3) * 10, 2);
  }
  ctx.strokeStyle = '#d3ae63';
  ctx.lineWidth = 5;
  ctx.strokeRect(5, 5, w - 10, h - 10);
  ctx.strokeStyle = 'rgba(255,236,196,0.28)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(11, 11, w - 22, h - 22);
  ctx.fillStyle = '#f2d592';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(6,12,8,0.6)';
  ctx.shadowOffsetY = 2;
  ctx.font = `900 42px ${FONT_CN}`;
  drawSpacedCentered(ctx, '老城茶铺', w / 2, h * 0.53, 5);
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetY = 0;
  for (const dx of [14, w - 14]) {
    ctx.save();
    ctx.translate(dx, h / 2);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#d3ae63';
    ctx.fillRect(-6, -6, 12, 12);
    ctx.restore();
  }
}

/** 古亭面馆: warm lacquer-red timber board with cream/gold lettering. */
function drawAlleyNoodle(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#7a2b1e');
  g.addColorStop(0.55, '#611f16');
  g.addColorStop(1, '#48150f');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  for (let i = 1; i < 4; i += 1) {
    ctx.fillStyle = 'rgba(30,8,4,0.28)';
    ctx.fillRect(0, (i * h) / 4, w, 2);
  }
  ctx.strokeStyle = '#e2bd72';
  ctx.lineWidth = 5;
  ctx.strokeRect(5, 5, w - 10, h - 10);
  ctx.strokeStyle = 'rgba(255,236,196,0.3)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(11, 11, w - 22, h - 22);
  ctx.fillStyle = '#f6e0a8';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(18,5,2,0.6)';
  ctx.shadowOffsetY = 2;
  ctx.font = `900 44px ${FONT_CN}`;
  drawSpacedCentered(ctx, '古亭面馆', w / 2, h * 0.53, 4);
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetY = 0;
  for (const dx of [10, w - 10]) {
    ctx.save();
    ctx.translate(dx, h / 2);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#e2bd72';
    ctx.fillRect(-5, -5, 10, 10);
    ctx.restore();
  }
}

/**
 * Wall-mounted old-town chalk menu slate (Shot 13): worn dark-green slate with
 * a red lacquer header (今日菜单) and three crisp white chalk menu lines —
 * 羊肉泡馍 / 手擀面 / 卤味小菜 — plus a chalk bowl doodle and a bottom tagline.
 * Drawn at 224×480 so each 4-glyph row gets enough pixels to read at 8–12 m.
 */
function drawAlleyMenu(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  // Worn slate with soft chalk-dust clouds.
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#24302b');
  g.addColorStop(0.55, '#1c2622');
  g.addColorStop(1, '#151d1a');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  for (let i = 0; i < 26; i += 1) {
    const dustX = (((i * 73) % 100) / 100) * w;
    const dustY = (((i * 37 + 11) % 100) / 100) * h;
    const dustR = 16 + ((i * 13) % 24);
    const rg = ctx.createRadialGradient(dustX, dustY, 0, dustX, dustY, dustR);
    rg.addColorStop(0, 'rgba(226,236,226,0.06)');
    rg.addColorStop(1, 'rgba(226,236,226,0)');
    ctx.fillStyle = rg;
    ctx.fillRect(dustX - dustR, dustY - dustR, dustR * 2, dustR * 2);
  }
  // Faint chalk frame just inside the slate edges.
  ctx.strokeStyle = 'rgba(222,214,192,0.55)';
  ctx.lineWidth = 3;
  ctx.strokeRect(7, 7, w - 14, h - 14);

  // Red lacquer header band with cream 今日菜单.
  ctx.fillStyle = '#b4291f';
  ctx.fillRect(14, 14, w - 28, 60);
  ctx.fillStyle = 'rgba(255,236,196,0.22)';
  ctx.fillRect(14, 70, w - 28, 2);
  ctx.strokeStyle = '#e2bd72';
  ctx.lineWidth = 2;
  ctx.strokeRect(19, 19, w - 38, 50);
  ctx.fillStyle = '#f6e0a8';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 31px ${FONT_CN}`;
  drawSpacedCentered(ctx, '今日菜单', w / 2, 45, 5);

  // Crisp white chalk rows: soft dust halo first, then the clean stroke.
  const rows: Array<[string, number, number, number]> = [
    ['羊肉泡馍', 128, 43, 2],
    ['手擀面', 210, 46, 6],
    ['卤味小菜', 292, 43, 2],
  ];
  for (const [text, cy, size, tracking] of rows) {
    ctx.font = `900 ${size}px ${FONT_CN}`;
    ctx.shadowColor = 'rgba(240,244,236,0.45)';
    ctx.shadowBlur = 4;
    ctx.fillStyle = 'rgba(244,242,232,0.92)';
    drawSpacedCentered(ctx, text, w / 2, cy, tracking);
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#f8f6ec';
    drawSpacedCentered(ctx, text, w / 2, cy, tracking);
    // Underline chalk stroke.
    ctx.fillStyle = 'rgba(232,228,210,0.55)';
    ctx.fillRect(26, cy + size * 0.62, w - 52, 3);
  }
  // Chalk bowl doodle with rising steam curls.
  ctx.strokeStyle = 'rgba(244,242,232,0.9)';
  ctx.lineWidth = 3.4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(w / 2, 356, 34, 0.12 * Math.PI, 0.88 * Math.PI);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(w / 2 - 42, 357);
  ctx.lineTo(w / 2 + 42, 357);
  ctx.stroke();
  for (const sx of [-16, 0, 16]) {
    ctx.beginPath();
    ctx.moveTo(w / 2 + sx, 336);
    ctx.bezierCurveTo(w / 2 + sx - 8, 346, w / 2 + sx + 8, 352, w / 2 + sx, 362);
    ctx.stroke();
  }
  // Bottom tagline.
  ctx.fillStyle = 'rgba(240,238,226,0.86)';
  ctx.font = `700 18px ${FONT_CN}`;
  drawSpacedCentered(ctx, '老城风味 现做现卖', w / 2, 442, 1);
}

function drawChalkBase(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.fillStyle = '#1e231f';
  ctx.fillRect(0, 0, w, h);
  const g = ctx.createRadialGradient(w * 0.35, h * 0.3, 10, w * 0.5, h * 0.5, w * 0.75);
  g.addColorStop(0, 'rgba(255,255,255,0.08)');
  g.addColorStop(1, 'rgba(0,0,0,0.22)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  // Faint chalk smudges
  for (let i = 0; i < 18; i += 1) {
    const x = (i * 97) % w;
    const y = (i * 151) % h;
    ctx.fillStyle = 'rgba(235,230,215,0.05)';
    ctx.fillRect(x, y, 26 + (i % 4) * 8, 6);
  }
  ctx.strokeStyle = 'rgba(232,226,208,0.5)';
  ctx.lineWidth = 3;
  ctx.setLineDash([10, 7]);
  ctx.strokeRect(13, 13, w - 26, h - 26);
  ctx.setLineDash([]);
}

function drawChalkWatermelon(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  drawChalkBase(ctx, w, h);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f2d35f';
  ctx.font = `900 66px ${FONT_CN}`;
  drawSpacedCentered(ctx, '本地西瓜', w / 2, 70, 6);
  ctx.fillStyle = '#f08a6a';
  ctx.font = `900 68px ${FONT_CN}`;
  ctx.fillText('1.5元/斤', w / 2, 152);
  ctx.fillStyle = '#eee9dc';
  ctx.font = `700 27px ${FONT_CN}`;
  ctx.fillText('沙瓤 · 现切现卖', w / 2, 216);
  // Watermelon slice doodle (bottom-left gutter, clear of title & price text)
  ctx.beginPath();
  ctx.arc(42, 242, 21, 0, Math.PI);
  ctx.closePath();
  ctx.fillStyle = '#e55555';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(42, 242, 23, 0, Math.PI);
  ctx.strokeStyle = '#7cc06a';
  ctx.lineWidth = 5;
  ctx.stroke();
}

function drawChalkCrayfish(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  drawChalkBase(ctx, w, h);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f3cf5a';
  ctx.font = `900 64px ${FONT_CN}`;
  drawSpacedCentered(ctx, '鱼台龙虾', w / 2, 62, 6);
  ctx.fillStyle = '#f1ece0';
  ctx.font = `800 48px ${FONT_CN}`;
  drawSpacedCentered(ctx, '现蒸小笼包', w / 2, 130, 4);
  ctx.fillStyle = '#f0a56f';
  ctx.font = `700 25px ${FONT_CN}`;
  ctx.fillText('10元/笼 · 现做现卖', w / 2, 190);
  // Crayfish doodle
  ctx.strokeStyle = '#e8744c';
  ctx.lineWidth = 6;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.ellipse(66, 228, 26, 13, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(40, 222);
  ctx.lineTo(22, 214);
  ctx.moveTo(40, 234);
  ctx.lineTo(22, 242);
  ctx.moveTo(92, 228);
  ctx.lineTo(112, 218);
  ctx.lineTo(122, 228);
  ctx.stroke();
}

function drawChalkRice(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  drawChalkBase(ctx, w, h);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f2d35f';
  ctx.font = `900 64px ${FONT_CN}`;
  drawSpacedCentered(ctx, '鱼台大米', w / 2, 62, 6);
  ctx.fillStyle = '#f1ece0';
  ctx.font = `800 48px ${FONT_CN}`;
  drawSpacedCentered(ctx, '现磨豆浆', w / 2, 130, 4);
  ctx.fillStyle = '#b9e0a8';
  ctx.font = `700 25px ${FONT_CN}`;
  ctx.fillText('新米上市 · 2.5元/斤', w / 2, 190);
  // Wheat stalk doodle
  ctx.strokeStyle = '#e8cf73';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(60, 250);
  ctx.lineTo(66, 196);
  ctx.stroke();
  ctx.fillStyle = '#e8cf73';
  for (let i = 0; i < 4; i += 1) {
    ctx.beginPath();
    ctx.ellipse(58, 240 - i * 14, 6, 10, -0.5, 0, Math.PI * 2);
    ctx.ellipse(70, 234 - i * 14, 6, 10, 0.5, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawChalkFruit(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  drawChalkBase(ctx, w, h);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f2d35f';
  ctx.font = `900 58px ${FONT_CN}`;
  drawSpacedCentered(ctx, '时令水果', w / 2, 62, 6);
  ctx.fillStyle = '#f1ece0';
  ctx.font = `800 40px ${FONT_CN}`;
  ctx.fillText('本地甜瓜 · 蜜桃', w / 2, 128);
  ctx.fillStyle = '#f08a6a';
  ctx.font = `800 40px ${FONT_CN}`;
  ctx.fillText('新鲜便宜', w / 2, 180);
  ctx.fillStyle = '#8fd07c';
  ctx.font = `700 23px ${FONT_CN}`;
  ctx.fillText('自产自销 · 欢迎品尝', w / 2, 228);
  // Fruit dots doodle
  const dots: Array<[number, number, string]> = [
    [52, 86, '#e8744c'],
    [44, 150, '#f3cf5a'],
    [352, 88, '#8fd07c'],
    [336, 168, '#e8744c'],
  ];
  for (const [x, y, c] of dots) {
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.arc(x, y, 15, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawChalkChess(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  drawChalkBase(ctx, w, h);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#b9e0a8';
  ctx.font = `800 42px ${FONT_CN}`;
  drawSpacedCentered(ctx, '西支河', w / 2, 56, 6);
  ctx.fillStyle = '#f2d35f';
  ctx.font = `900 62px ${FONT_CN}`;
  drawSpacedCentered(ctx, '棋牌角', w / 2, 124, 8);
  ctx.fillStyle = '#f1ece0';
  ctx.font = `700 24px ${FONT_CN}`;
  ctx.fillText('以棋会友 · 免费落座', w / 2, 194);
  // Chess grid doodle
  for (let i = 0; i < 4; i += 1) {
    for (let j = 0; j < 4; j += 1) {
      if ((i + j) % 2 === 0) {
        ctx.fillStyle = 'rgba(242,211,95,0.75)';
        ctx.fillRect(42 + i * 14, 216 + j * 10, 14, 10);
      }
    }
  }
  ctx.fillStyle = '#f08a6a';
  ctx.beginPath();
  ctx.arc(w - 62, 236, 11, 0, Math.PI * 2);
  ctx.fill();
}

/** Old-town wine-shop board: weathered oak planks, gold frame + cream 古亭酒坊. */
function drawAlleyBoard(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#5a3b22');
  g.addColorStop(0.5, '#472b17');
  g.addColorStop(1, '#35200f');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  for (let i = 1; i < 5; i += 1) {
    ctx.fillStyle = 'rgba(20,10,4,0.34)';
    ctx.fillRect(0, (i * h) / 5, w, 2);
  }
  for (let i = 0; i < 14; i += 1) {
    ctx.fillStyle = 'rgba(255,220,170,0.05)';
    ctx.fillRect((i * 83) % w, 8 + ((i * 41) % (h - 20)), 30 + (i % 3) * 14, 2);
  }
  ctx.strokeStyle = '#c9a45c';
  ctx.lineWidth = 6;
  ctx.strokeRect(5, 5, w - 10, h - 10);
  ctx.strokeStyle = 'rgba(255,232,190,0.3)';
  ctx.lineWidth = 2;
  ctx.strokeRect(13, 13, w - 26, h - 26);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f4dfae';
  ctx.shadowColor = 'rgba(12,5,2,0.6)';
  ctx.shadowOffsetY = 3;
  ctx.font = `900 84px ${FONT_CN}`;
  drawSpacedCentered(ctx, '古亭酒坊', w / 2, h * 0.44, 10);
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetY = 0;
  ctx.fillStyle = '#e3c07a';
  ctx.font = `700 22px ${FONT_CN}`;
  drawSpacedCentered(ctx, '老酒 · 米酒 · 酱醋', w / 2, h * 0.865, 3);
  for (const dx of [26, w - 26]) {
    ctx.save();
    ctx.translate(dx, h / 2);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#c9a45c';
    ctx.fillRect(-7, -7, 14, 14);
    ctx.restore();
  }
}

/** 古亭供销社: deep lacquer-red co-op shop board with gold frame + cream lettering. */
function drawAlleyDepot(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#7c2a1d');
  g.addColorStop(0.55, '#621f15');
  g.addColorStop(1, '#47150e');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  for (let i = 1; i < 4; i += 1) {
    ctx.fillStyle = 'rgba(28,8,4,0.3)';
    ctx.fillRect(0, (i * h) / 4, w, 2);
  }
  for (let i = 0; i < 12; i += 1) {
    ctx.fillStyle = 'rgba(255,214,170,0.05)';
    ctx.fillRect((i * 79) % w, 10 + ((i * 37) % (h - 22)), 28 + (i % 3) * 12, 2);
  }
  ctx.strokeStyle = '#e2bd72';
  ctx.lineWidth = 6;
  ctx.strokeRect(5, 5, w - 10, h - 10);
  ctx.strokeStyle = 'rgba(255,232,190,0.3)';
  ctx.lineWidth = 2;
  ctx.strokeRect(13, 13, w - 26, h - 26);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f6e0a8';
  ctx.shadowColor = 'rgba(18,5,2,0.6)';
  ctx.shadowOffsetY = 3;
  ctx.font = `900 74px ${FONT_CN}`;
  drawSpacedCentered(ctx, '古亭供销社', w / 2, h * 0.44, 8);
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetY = 0;
  ctx.fillStyle = '#e6c47f';
  ctx.font = `700 22px ${FONT_CN}`;
  drawSpacedCentered(ctx, '老城仓库 · 粮油副食', w / 2, h * 0.865, 3);
  for (const dx of [26, w - 26]) {
    ctx.save();
    ctx.translate(dx, h / 2);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#e2bd72';
    ctx.fillRect(-7, -7, 14, 14);
    ctx.restore();
  }
}

/**
 * Red paper-cut 福 diamond pasted on a dark timber door leaf (128×128 tile).
 * The ground matches the door plank tone (#3a2a1e) so the square quad blends
 * into the leaf; the diamond is a red cut-paper lozenge with a gold border,
 * four cardinal cut-out lozenges and an upright cream-gold 福 character.
 */
function drawAlleyFu(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.fillStyle = '#3a2a1e';
  ctx.fillRect(0, 0, w, h);
  for (let i = 0; i < 4; i += 1) {
    ctx.fillStyle = 'rgba(20,12,6,0.35)';
    ctx.fillRect(0, 14 + i * 33, w, 2);
  }
  const cx = w / 2;
  const cy = h / 2;
  const diamond = (r: number): void => {
    ctx.beginPath();
    ctx.moveTo(cx, cy - r);
    ctx.lineTo(cx + r, cy);
    ctx.lineTo(cx, cy + r);
    ctx.lineTo(cx - r, cy);
    ctx.closePath();
  };
  diamond(58);
  ctx.fillStyle = '#c62b20';
  ctx.fill();
  diamond(51);
  ctx.strokeStyle = '#e8c86a';
  ctx.lineWidth = 3;
  ctx.stroke();
  for (const [dx, dy] of [[0, -45], [45, 0], [0, 45], [-45, 0]] as Array<[number, number]>) {
    ctx.save();
    ctx.translate(cx + dx, cy + dy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#e8c86a';
    ctx.fillRect(-4, -4, 8, 8);
    ctx.restore();
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f2dd98';
  ctx.font = `900 46px ${FONT_CN}`;
  ctx.fillText('福', cx, cy + 2);
}

/** 鲁H blue civil licence plate (240×80, 3:1 → plane 0.42 × 0.14 m). */
function drawPlateLuH(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.fillStyle = '#1d4f96';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#e9e6dc';
  ctx.lineWidth = 4;
  ctx.strokeRect(5, 5, w - 10, h - 10);
  ctx.fillStyle = '#f2f0e8';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `800 44px ${FONT_CN}`;
  ctx.fillText('鲁', 30, h / 2 + 2);
  ctx.font = `800 34px "Helvetica Neue", Arial, sans-serif`;
  ctx.fillText('H', 66, h / 2 + 2);
  ctx.beginPath();
  ctx.arc(90, h / 2, 4.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.font = `800 42px "Helvetica Neue", Arial, sans-serif`;
  ctx.fillText('Y6821', 160, h / 2 + 2);
}

/** Hanging cloth 酒旗 (wine-shop banner, 144×280): ochre silk, red header & bold 酒. */
function drawFlagWine(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, w, 0);
  g.addColorStop(0, '#c9a45c');
  g.addColorStop(0.45, '#e2c078');
  g.addColorStop(0.75, '#cfa65c');
  g.addColorStop(1, '#b98f4c');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  // Deep red header + gold trim bands.
  ctx.fillStyle = '#b02622';
  ctx.fillRect(0, 0, w, 54);
  ctx.fillStyle = '#e2bd6a';
  ctx.fillRect(0, 54, w, 6);
  ctx.fillRect(0, h - 10, w, 10);
  // Inner stitched 回纹 border.
  ctx.strokeStyle = 'rgba(140,38,28,0.75)';
  ctx.lineWidth = 4;
  ctx.strokeRect(10, 70, w - 20, h - 92);
  // Hanging rod eyelets.
  ctx.fillStyle = '#f2dd98';
  for (const dx of [26, w / 2, w - 26]) {
    ctx.beginPath();
    ctx.arc(dx, 27, 6, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#5c1d16';
  ctx.font = `900 92px ${FONT_CN}`;
  ctx.fillText('酒', w / 2, 146);
  ctx.fillStyle = '#7a2b1e';
  ctx.font = `800 20px ${FONT_CN}`;
  drawSpacedCentered(ctx, '老酒陈酿', w / 2, 224, 2);
  ctx.save();
  ctx.translate(w / 2, 250);
  ctx.rotate(Math.PI / 4);
  ctx.fillStyle = '#b02622';
  ctx.fillRect(-8, -8, 16, 16);
  ctx.restore();
}

/** Hanging cloth 茶旗 (tea-house banner, 144×280): indigo-green silk, gold header & bold 茶. */
function drawFlagTea(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, w, 0);
  g.addColorStop(0, '#1c4a44');
  g.addColorStop(0.45, '#2f7263');
  g.addColorStop(0.75, '#245c50');
  g.addColorStop(1, '#173d37');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#d3ae63';
  ctx.fillRect(0, 0, w, 12);
  ctx.fillStyle = '#1a2f2a';
  ctx.fillRect(0, 12, w, 40);
  ctx.fillStyle = '#d3ae63';
  ctx.fillRect(0, 52, w, 6);
  ctx.fillRect(0, h - 10, w, 10);
  ctx.strokeStyle = 'rgba(226,200,140,0.65)';
  ctx.lineWidth = 4;
  ctx.strokeRect(10, 68, w - 20, h - 90);
  ctx.fillStyle = '#f2dd98';
  for (const dx of [26, w / 2, w - 26]) {
    ctx.beginPath();
    ctx.arc(dx, 32, 6, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f2dd98';
  ctx.font = `900 92px ${FONT_CN}`;
  ctx.fillText('茶', w / 2, 144);
  ctx.fillStyle = '#e2c078';
  ctx.font = `800 20px ${FONT_CN}`;
  drawSpacedCentered(ctx, '老城茶铺', w / 2, 222, 2);
  ctx.save();
  ctx.translate(w / 2, 250);
  ctx.rotate(Math.PI / 4);
  ctx.fillStyle = '#d3ae63';
  ctx.fillRect(-8, -8, 16, 16);
  ctx.restore();
}

/**
 * 校门电子滚动红字横幅 (960×72): dark LED matrix bar with crisp red LED text
 * "热烈欢迎同学们平安返校 · 文明礼貌 勤奋好学", glow + hot core + scanlines.
 * No pure-white paint; the atlas multiply pass clamps every texel ≤ 245.
 */
function drawSchoolLedBanner(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.fillStyle = '#0d0f12';
  ctx.fillRect(0, 0, w, h);
  // LED cabinet seams + unlit dot-matrix grid.
  ctx.fillStyle = 'rgba(56,60,66,0.85)';
  for (let x = 120; x < w; x += 120) ctx.fillRect(x, 0, 2, h);
  ctx.fillStyle = 'rgba(92,30,28,0.24)';
  for (let y = 5; y < h; y += 6) ctx.fillRect(0, y, w, 1);
  // Scrolling chevrons at both ends.
  ctx.fillStyle = '#b0251e';
  ctx.beginPath();
  ctx.moveTo(15, h * 0.26);
  ctx.lineTo(5, h * 0.52);
  ctx.lineTo(15, h * 0.78);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(w - 15, h * 0.26);
  ctx.lineTo(w - 5, h * 0.52);
  ctx.lineTo(w - 15, h * 0.78);
  ctx.closePath();
  ctx.fill();
  // Text lockup auto-fitted between the chevrons.
  const text = '热烈欢迎同学们平安返校 · 文明礼貌 勤奋好学';
  const track = 3;
  let size = 46;
  const avail = w - 104;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 ${size}px ${FONT_CN}`;
  let tw = measureSpacedText(ctx, text, track);
  if (tw > avail) {
    size = Math.max(18, Math.floor((size * avail) / tw));
    ctx.font = `900 ${size}px ${FONT_CN}`;
    tw = measureSpacedText(ctx, text, track);
  }
  // Outer red glow pass, then bright LED core pass.
  ctx.save();
  ctx.shadowColor = 'rgba(245,54,36,0.9)';
  ctx.shadowBlur = 9;
  ctx.fillStyle = '#e22c26';
  drawSpacedCentered(ctx, text, w / 2, h * 0.52, track);
  ctx.restore();
  ctx.fillStyle = '#f56a4f';
  drawSpacedCentered(ctx, text, w / 2, h * 0.52, track);
  // LED row scanlines cut across the lit glyphs (dot-matrix look).
  ctx.fillStyle = 'rgba(8,9,11,0.42)';
  for (let y = 0; y < h; y += 4) ctx.fillRect(0, y, w, 1);
  // Thin red inner bezel top/bottom.
  ctx.fillStyle = 'rgba(150,32,26,0.85)';
  ctx.fillRect(0, 0, w, 3);
  ctx.fillRect(0, h - 3, w, 3);
}

/**
 * Roadside school warning board (256×256): yellow ground, black border,
 * black-bordered triangle with two children crossing, and the two-line
 * black legend 前方学校 / 减速慢行. No pure white.
 */
function drawSchoolWarnSign(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#f0bf2e');
  g.addColorStop(0.55, '#e6b01f');
  g.addColorStop(1, '#d49c15');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  // Outer black retro-reflective border.
  ctx.strokeStyle = '#151515';
  ctx.lineWidth = 10;
  ctx.strokeRect(5, 5, w - 10, h - 10);
  // Warning triangle (yellow field, heavy black border).
  const triPath = (): void => {
    ctx.beginPath();
    ctx.moveTo(128, 22);
    ctx.lineTo(202, 146);
    ctx.lineTo(54, 146);
    ctx.closePath();
  };
  triPath();
  ctx.fillStyle = '#edb921';
  ctx.fill();
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#151515';
  ctx.lineWidth = 11;
  ctx.stroke();
  // Two children crossing silhouettes clipped inside the triangle.
  ctx.save();
  triPath();
  ctx.clip();
  ctx.fillStyle = '#151515';
  ctx.strokeStyle = '#151515';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // Taller child (left, striding).
  ctx.beginPath();
  ctx.arc(108, 76, 8.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = 9;
  ctx.beginPath();
  ctx.moveTo(108, 88);
  ctx.lineTo(104, 108);
  ctx.stroke();
  ctx.lineWidth = 6.5;
  ctx.beginPath();
  ctx.moveTo(107, 93);
  ctx.lineTo(92, 101);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(106, 93);
  ctx.lineTo(122, 98);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(104, 108);
  ctx.lineTo(92, 130);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(104, 108);
  ctx.lineTo(118, 128);
  ctx.stroke();
  // Smaller child (right, hand raised).
  ctx.beginPath();
  ctx.arc(146, 88, 7.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.moveTo(146, 98);
  ctx.lineTo(143, 116);
  ctx.stroke();
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(144, 103);
  ctx.lineTo(158, 94);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(142, 104);
  ctx.lineTo(129, 110);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(143, 116);
  ctx.lineTo(134, 130);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(143, 116);
  ctx.lineTo(153, 130);
  ctx.stroke();
  ctx.restore();
  // Two-line black legend.
  ctx.fillStyle = '#151515';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 42px ${FONT_CN}`;
  drawSpacedCentered(ctx, '前方学校', w / 2, 177, 6);
  drawSpacedCentered(ctx, '减速慢行', w / 2, 224, 6);
}

/**
 * 校园警务室 blue fascia lightbox (448×112): police-blue gradient, gold
 * shield emblem, bold white 校园警务室 title and the bottom line
 * 建设小学 · 保安室 / CAMPUS POLICE. Every fill channel stays ≤ 245.
 */
function drawPolicePost(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#2359b3');
  g.addColorStop(0.5, '#1a4796');
  g.addColorStop(1, '#123472');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  // White keyline frame + thin gold pinstripe.
  ctx.strokeStyle = '#eef0f2';
  ctx.lineWidth = 5;
  ctx.strokeRect(4, 4, w - 8, h - 8);
  ctx.strokeStyle = '#e6b23a';
  ctx.lineWidth = 2;
  ctx.strokeRect(10, 10, w - 20, h - 20);
  // Gold shield emblem on the left.
  const cx = 56;
  const cy = h / 2;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(cx - 24, cy - 30);
  ctx.lineTo(cx + 24, cy - 30);
  ctx.lineTo(cx + 24, cy + 2);
  ctx.bezierCurveTo(cx + 24, cy + 20, cx + 10, cy + 30, cx, cy + 36);
  ctx.bezierCurveTo(cx - 10, cy + 30, cx - 24, cy + 20, cx - 24, cy + 2);
  ctx.closePath();
  ctx.fillStyle = '#e6b23a';
  ctx.fill();
  ctx.strokeStyle = '#0e2b5c';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx - 16, cy - 22);
  ctx.lineTo(cx + 16, cy - 22);
  ctx.lineTo(cx + 16, cy);
  ctx.bezierCurveTo(cx + 16, cy + 14, cx + 7, cy + 21, cx, cy + 26);
  ctx.bezierCurveTo(cx - 7, cy + 21, cx - 16, cy + 14, cx - 16, cy);
  ctx.closePath();
  ctx.fillStyle = '#1c4a96';
  ctx.fill();
  ctx.beginPath();
  const starR = 11;
  for (let i = 0; i < 10; i += 1) {
    const rr = i % 2 === 0 ? starR : starR * 0.42;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const px = cx + Math.cos(a) * rr;
    const py = cy - 2 + Math.sin(a) * rr;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = '#ee4a3c';
  ctx.fill();
  ctx.restore();
  // Main title 校园警务室.
  const x0 = 96;
  let size = 54;
  const track = 6;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = `900 ${size}px ${FONT_CN}`;
  let tw = measureSpacedText(ctx, '校园警务室', track);
  const availW = w - x0 - 16;
  if (tw > availW) {
    size = Math.floor((size * availW) / tw);
    ctx.font = `900 ${size}px ${FONT_CN}`;
    tw = measureSpacedText(ctx, '校园警务室', track);
  }
  ctx.fillStyle = '#f1f3f5';
  ctx.shadowColor = 'rgba(6,20,50,0.65)';
  ctx.shadowOffsetY = 2;
  drawSpacedText(ctx, '校园警务室', x0, 43, track);
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetY = 0;
  // Bottom line: 建设小学 · 保安室 + CAMPUS POLICE.
  ctx.fillStyle = '#cfe0f4';
  ctx.font = `700 19px ${FONT_CN}`;
  drawSpacedText(ctx, '建设小学 · 保安室', x0, 86, 1);
  ctx.fillStyle = '#9fc0e8';
  ctx.font = `800 15px "Helvetica Neue", Arial, sans-serif`;
  ctx.textAlign = 'right';
  ctx.fillText('CAMPUS POLICE', w - 20, 86);
  void tw;
}

function drawSign(key: SignKey, ctx: CanvasRenderingContext2D, w: number, h: number): void {
  switch (key) {
    case 'sinopecFront':
      drawSinopecFront(ctx, w, h);
      break;
    case 'sinopecSide':
      drawSinopecSide(ctx, w, h);
      break;
    case 'easyJoy':
      drawEasyJoy(ctx, w, h);
      break;
    case 'sinopecPromo':
      drawSinopecPromo(ctx, w, h);
      break;
    case 'priceTotem':
      drawPriceTotem(ctx, w, h);
      break;
    case 'pumpGrades':
      drawPumpGrades(ctx, w, h);
      break;
    case 'easyJoyPoster':
      drawEasyJoyPoster(ctx, w, h);
      break;
    case 'schoolSign':
      drawSchoolSign(ctx, w, h);
      break;
    case 'schoolPlaque':
      drawSchoolPlaque(ctx, w, h);
      break;
    case 'schoolSlogan':
      drawSchoolSlogan(ctx, w, h);
      break;
    case 'pavilionHoriz':
      drawPavilionHoriz(ctx, w, h);
      break;
    case 'pavilionVert':
      drawPavilionVert(ctx, w, h);
      break;
    case 'stallCrayfish':
      drawChalkCrayfish(ctx, w, h);
      break;
    case 'stallWatermelon':
      drawChalkWatermelon(ctx, w, h);
      break;
    case 'stallRice':
      drawChalkRice(ctx, w, h);
      break;
    case 'stallFruit':
      drawChalkFruit(ctx, w, h);
      break;
    case 'chessLabel':
      drawChalkChess(ctx, w, h);
      break;
    case 'alleyShop':
      drawAlleyShop(ctx, w, h);
      break;
    case 'alleyTea':
      drawAlleyTea(ctx, w, h);
      break;
    case 'alleyNoodle':
      drawAlleyNoodle(ctx, w, h);
      break;
    case 'alleyMenu':
      drawAlleyMenu(ctx, w, h);
      break;
    case 'alleyBoard':
      drawAlleyBoard(ctx, w, h);
      break;
    case 'alleyDepot':
      drawAlleyDepot(ctx, w, h);
      break;
    case 'alleyFu':
      drawAlleyFu(ctx, w, h);
      break;
    case 'plateLuH':
      drawPlateLuH(ctx, w, h);
      break;
    case 'flagWine':
      drawFlagWine(ctx, w, h);
      break;
    case 'flagTea':
      drawFlagTea(ctx, w, h);
      break;
    case 'schoolLedBanner':
      drawSchoolLedBanner(ctx, w, h);
      break;
    case 'schoolWarnSign':
      drawSchoolWarnSign(ctx, w, h);
      break;
    case 'policePost':
      drawPolicePost(ctx, w, h);
      break;
    default:
      break;
  }
}

/** Create a crisp procedural CanvasTexture; colour maps always use sRGB. */
function makeCanvasTexture(canvas: HTMLCanvasElement, name: string): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  texture.name = name;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

function createSignAtlas(enabled: boolean): SignAtlas | null {
  if (!enabled) return null;
  if (typeof document === 'undefined') return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = ATLAS_W;
    canvas.height = ATLAS_H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#2a2a2a';
    ctx.fillRect(0, 0, ATLAS_W, ATLAS_H);

    // Dusk emissive companion: same packed layout, black where the sign stays
    // matte and a dimmed copy of the face where it is internally lit.
    const emissiveCanvas = document.createElement('canvas');
    emissiveCanvas.width = ATLAS_W;
    emissiveCanvas.height = ATLAS_H;
    const ectx = emissiveCanvas.getContext('2d');
    if (ectx) {
      ectx.fillStyle = '#000000';
      ectx.fillRect(0, 0, ATLAS_W, ATLAS_H);
    }

    for (const key of Object.keys(SIGN_LAYOUT) as SignKey[]) {
      const r = SIGN_LAYOUT[key];
      const sub = document.createElement('canvas');
      sub.width = r.w;
      sub.height = r.h;
      const sctx = sub.getContext('2d');
      if (!sctx) continue;
      drawSign(key, sctx, r.w, r.h);
      ctx.drawImage(sub, r.x, r.y);
      const gain = SIGN_EMISSIVE_GAIN[key] ?? 0;
      if (ectx && gain > 0) {
        ectx.globalAlpha = gain;
        ectx.drawImage(sub, r.x, r.y);
        ectx.globalAlpha = 1;
      }
    }
    // Hard pure-white guard: a multiply pass with #f5f5f5 (245) clamps every
    // atlas texel to RGB <= 245 with zero hue shift (255 → 245, others scaled
    // ≤ 4 %), so neither atlas can ever contribute a (255,255,255) texel.
    for (const c2d of [ctx, ectx]) {
      if (!c2d) continue;
      c2d.save();
      c2d.globalCompositeOperation = 'multiply';
      c2d.fillStyle = '#f5f5f5';
      c2d.fillRect(0, 0, ATLAS_W, ATLAS_H);
      c2d.restore();
    }
    const texture = makeCanvasTexture(canvas, 'yutai-micro-scenes-sign-atlas');
    const emissiveTexture = ectx
      ? makeCanvasTexture(emissiveCanvas, 'yutai-micro-scenes-sign-emissive-atlas')
      : null;
    return { texture, emissiveTexture, regions: SIGN_LAYOUT };
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Scene-local context                                                         */
/* -------------------------------------------------------------------------- */

class SceneLocal {
  readonly matte = new GeometryBucket(true);
  readonly gloss = new GeometryBucket(true);
  readonly emissive = new GeometryBucket(false);
  readonly sign: GeometryBucket | null;
  readonly colliders: MicroSceneCollider[] = [];

  constructor(readonly atlas: SignAtlas | null) {
    this.sign = atlas ? new GeometryBucket(false) : null;
  }

  /** Add an XZ rectangle outline (4 collider segments, CCW). */
  rect(x0: number, z0: number, x1: number, z1: number): void {
    this.colliders.push([x0, z0, x1, z0], [x1, z0, x1, z1], [x1, z1, x0, z1], [x0, z1, x0, z0]);
  }

  /** Add an atlas-mapped quad (local XY plane, facing +Z) with a full matrix. */
  signQuad(key: SignKey, width: number, height: number, matrix: THREE.Matrix4): void {
    if (!this.sign || !this.atlas) return;
    const r = this.atlas.regions[key];
    const inset = 2;
    const u0 = (r.x + inset) / ATLAS_W;
    const u1 = (r.x + r.w - inset) / ATLAS_W;
    const vTop = 1 - (r.y + inset) / ATLAS_H;
    const vBottom = 1 - (r.y + r.h - inset) / ATLAS_H;
    const hw = width / 2;
    const hh = height / 2;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-hw, -hh, 0, hw, -hh, 0, hw, hh, 0, -hw, hh, 0], 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute([u0, vBottom, u1, vBottom, u1, vTop, u0, vTop], 2));
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    this.sign.push(geo, '#ffffff', { matrix, ao: false });
  }

  /** Add a vertical sign plane (default facing +Z) at (x, yCenter, z). */
  signPlane(
    key: SignKey,
    width: number,
    height: number,
    x: number,
    yCenter: number,
    z: number,
    ry = 0,
    extra?: THREE.Matrix4,
  ): void {
    _euler.set(0, ry, 0, 'YXZ');
    _quat.setFromEuler(_euler);
    _pos.set(x, yCenter, z);
    const m = new THREE.Matrix4().compose(_pos, _quat, ONE);
    if (extra) m.premultiply(extra);
    this.signQuad(key, width, height, m);
  }
}

function commitScene(
  local: SceneLocal,
  worldMatrix: THREE.Matrix4,
  world: { matte: GeometryBucket; gloss: GeometryBucket; emissive: GeometryBucket; sign: GeometryBucket },
  colliders: MicroSceneCollider[],
): void {
  const apply = (src: GeometryBucket, dst: GeometryBucket): void => {
    src.applyMatrix(worldMatrix);
    dst.append(src);
  };
  apply(local.matte, world.matte);
  apply(local.gloss, world.gloss);
  apply(local.emissive, world.emissive);
  if (local.sign) apply(local.sign, world.sign);

  // Transform local collider segments into world XZ.
  const ox = worldMatrix.elements[12] ?? 0;
  const oz = worldMatrix.elements[14] ?? 0;
  const cos = worldMatrix.elements[0] ?? 1;
  const sin = worldMatrix.elements[8] ?? 0;
  const tx = (lx: number, lz: number): [number, number] => [ox + lx * cos + lz * sin, oz - lx * sin + lz * cos];
  for (const [x1, z1, x2, z2] of local.colliders) {
    const a = tx(x1, z1);
    const b = tx(x2, z2);
    colliders.push([a[0], a[1], b[0], b[1]]);
  }
}

/* -------------------------------------------------------------------------- */
/* Dusk emissive response (auto-derived from the shared fog uniforms)          */
/* -------------------------------------------------------------------------- */

const MICRO_GLOW_PATCH_KEY = 'yutai-micro-scenes-dusk-glow-v2';

type MicroGlowMode = 'emissive' | 'sign';

/**
 * The micro-scene module is not touched by `main.ts`'s `applyTimeOfDay`, but
 * every material is patched with the shared directional height fog whose
 * `uFogBackColor` already tracks the preset (afternoon ≈ 0.37 linear →
 * golden ≈ 0.23 → dusk ≈ 0.02). That gives the same auto ramp used by the
 * real photo facade atlas (afternoon 0 / golden ≈ 0.39 / dusk 1):
 *
 *   - `emissive` bucket (canopy recessed LEDs, pump displays, lit shop glass,
 *     school classroom windows, red lanterns, stall bulbs): tinted by the
 *     per-vertex albedo so white LEDs stay white, red lanterns stay red, etc.
 *     A dim daylight base keeps bulbs readable by day; golden ≈ 1.5× and dusk
 *     ≈ 3.4× match the street-lamp ramp (3.6× at dusk) for the bloom pass.
 *   - `sign` bucket (Sinopec fascia, EasyJoy / price-totem / school lightboxes):
 *     sampled from the black-masked emissive atlas and multiplied by a zero-at-
 *     afternoon ramp (golden ≈ 0.5×, dusk ≈ 2.1×) with a 1.55 soft peak cap
 *     so the lightbox faces glow warmly without clipping their lettering.
 */
function microGlowFragmentBody(mode: MicroGlowMode): string {
  const body =
    mode === 'sign'
      ? /* glsl */ `
	float yutaiSignBoost = yutaiDusk * ( 0.78 + 1.32 * yutaiDusk );
	vec3 yutaiSignE = totalEmissiveRadiance * yutaiSignBoost;
	float yutaiSignPeak = max( yutaiSignE.r, max( yutaiSignE.g, yutaiSignE.b ) );
	float yutaiSignCap = 1.55;
	totalEmissiveRadiance = yutaiSignPeak > yutaiSignCap ? yutaiSignE * ( yutaiSignCap / yutaiSignPeak ) : yutaiSignE;
	`
      : /* glsl */ `
	float yutaiBulbBoost = 0.55 + 2.85 * pow( yutaiDusk, 1.15 );
	totalEmissiveRadiance += diffuseColor.rgb * yutaiBulbBoost;
	`;
  return /* glsl */ `
	{
		float yutaiFogBackLum = dot( uFogBackColor, vec3( 0.2126, 0.7152, 0.0722 ) );
		float yutaiDusk = clamp( 1.0 - smoothstep( 0.06, 0.35, yutaiFogBackLum ), 0.0, 1.0 );
		${body}
	}
	`;
}

function applyMicroDuskGlow(material: THREE.MeshStandardMaterial, mode: MicroGlowMode): void {
  const previousOnBeforeCompile = material.onBeforeCompile;
  const previousCacheKey = material.customProgramCacheKey
    ? material.customProgramCacheKey.call(material)
    : '';

  material.onBeforeCompile = (shader, renderer) => {
    if (typeof previousOnBeforeCompile === 'function') {
      previousOnBeforeCompile.call(material, shader, renderer);
    }
    if (shader.fragmentShader.includes('#include <emissivemap_fragment>')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>\n${microGlowFragmentBody(mode)}`,
      );
    }
  };

  material.customProgramCacheKey = () => `${previousCacheKey}::${MICRO_GLOW_PATCH_KEY}-${mode}`;
  material.needsUpdate = true;
}

/* -------------------------------------------------------------------------- */
/* IR grounding helpers (road frames + river railing)                          */
/* -------------------------------------------------------------------------- */

interface RoadFrame {
  x: number;
  z: number;
  tx: number;
  tz: number;
}

function findRoad(ir: CityIR, name: string): RoadRecord | null {
  const roads = ir.roads ?? [];
  return roads.find((r) => (r.name ?? '').trim() === name) ?? roads.find((r) => (r.name ?? '').includes(name)) ?? null;
}

function findIntersection(ir: CityIR, names: [string, string]): [number, number] | null {
  const roads = ir.roads ?? [];
  const ids = roads.filter((r) => names.includes((r.name ?? '').trim())).map((r) => r.id);
  for (const it of ir.intersections ?? []) {
    if ((it.road_ids ?? []).some((id) => ids.includes(id)) && (it.road_ids ?? []).length >= 2) {
      const matchesAll = names.every((n) => {
        const rid = roads.find((r) => (r.name ?? '').trim() === n)?.id;
        return rid ? (it.road_ids ?? []).includes(rid) : false;
      });
      if (matchesAll) return it.position;
    }
  }
  return null;
}

/** Frame on a road centreline at a given x (tangent oriented eastward, tx > 0). */
function frameAtX(road: RoadRecord | null, x: number, fallback: RoadFrame): RoadFrame {
  if (!road) return fallback;
  const cl = road.centerline;
  for (let i = 0; i < cl.length - 1; i += 1) {
    const a = cl[i]!;
    const b = cl[i + 1]!;
    const lo = Math.min(a[0], b[0]);
    const hi = Math.max(a[0], b[0]);
    if (x < lo - 1e-6 || x > hi + 1e-6 || Math.abs(b[0] - a[0]) < 1e-9) continue;
    const t = (x - a[0]) / (b[0] - a[0]);
    const z = a[1] + (b[1] - a[1]) * t;
    let tx = b[0] - a[0];
    let tz = b[1] - a[1];
    const len = Math.hypot(tx, tz) || 1;
    tx /= len;
    tz /= len;
    if (tx < 0) {
      tx = -tx;
      tz = -tz;
    }
    return { x, z, tx, tz };
  }
  return fallback;
}

/** Frame on a road centreline at a given z (tangent oriented southward, tz > 0). */
function frameAtZ(road: RoadRecord | null, z: number, fallback: RoadFrame): RoadFrame {
  if (!road) return fallback;
  const cl = road.centerline;
  for (let i = 0; i < cl.length - 1; i += 1) {
    const a = cl[i]!;
    const b = cl[i + 1]!;
    const lo = Math.min(a[1], b[1]);
    const hi = Math.max(a[1], b[1]);
    if (z < lo - 1e-6 || z > hi + 1e-6 || Math.abs(b[1] - a[1]) < 1e-9) continue;
    const t = (z - a[1]) / (b[1] - a[1]);
    const x = a[0] + (b[0] - a[0]) * t;
    let tx = b[0] - a[0];
    let tz = b[1] - a[1];
    const len = Math.hypot(tx, tz) || 1;
    tx /= len;
    tz /= len;
    if (tz < 0) {
      tx = -tx;
      tz = -tz;
    }
    return { x, z, tx, tz };
  }
  return fallback;
}

function roadHalfWidth(road: RoadRecord | null, fallback: number): number {
  const w = Number(road?.width_m);
  return Number.isFinite(w) && w > 0 ? w * 0.5 : fallback;
}

function roadSidewalkWidth(road: RoadRecord | null, fallback: number): number {
  const sw = Number(road?.sidewalk_w);
  return Number.isFinite(sw) && sw >= 0 ? sw : fallback;
}

function pointInRing(x: number, z: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]![0];
    const zi = ring[i]![1];
    const xj = ring[j]![0];
    const zj = ring[j]![1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

interface RailingFrame {
  x: number;
  z: number;
  tx: number;
  tz: number;
  /** Unit normal pointing away from the river (land side). */
  lx: number;
  lz: number;
}

/**
 * Find the nearest segment of the 西支河 railing/promenade chain to a target
 * point, and derive its tangent + land-side normal. Used to seat the riverside
 * pavilion and chess corner right behind the existing promenade railing.
 */
function findRailingFrame(ir: CityIR, targetX: number, targetZ: number, fallback: RailingFrame): RailingFrame {
  const water: WaterRecord | undefined = (ir.water ?? []).find((w) => (w.name ?? '').includes('西支河'));
  const chains = water?.railing_chains ?? [];
  const ring = (water?.polygon ?? []) as [number, number][];
  let best: { dist: number; x: number; z: number; tx: number; tz: number } | null = null;
  for (const chain of chains) {
    if (!chain || chain.length < 2) continue;
    for (let i = 0; i < chain.length - 1; i += 1) {
      const a = chain[i]!;
      const b = chain[i + 1]!;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len2 = dx * dx + dz * dz;
      if (len2 < 1e-6) continue;
      const t = clamp(((targetX - a[0]) * dx + (targetZ - a[1]) * dz) / len2, 0, 1);
      const px = a[0] + dx * t;
      const pz = a[1] + dz * t;
      const d = Math.hypot(px - targetX, pz - targetZ);
      if (!best || d < best.dist) {
        const len = Math.sqrt(len2);
        best = { dist: d, x: px, z: pz, tx: dx / len, tz: dz / len };
      }
    }
  }
  if (!best) return fallback;
  // Land-side normal: pick the perpendicular side whose probe point is outside the river polygon.
  let lx = -best.tz;
  let lz = best.tx;
  if (ring.length >= 3) {
    const probeA = pointInRing(best.x + lx * 2.5, best.z + lz * 2.5, ring);
    const probeB = pointInRing(best.x - lx * 2.5, best.z - lz * 2.5, ring);
    if (probeA && !probeB) {
      lx = -lx;
      lz = -lz;
    }
  }
  return { x: best.x, z: best.z, tx: best.tx, tz: best.tz, lx, lz };
}

/* -------------------------------------------------------------------------- */
/* Shared micro-scene props                                                    */
/* -------------------------------------------------------------------------- */

function addUmbrella(
  S: SceneLocal,
  cx: number,
  cz: number,
  poleTop: number,
  radius: number,
  colorA: string,
  colorB: string,
  poleColor = '#8c8f93',
): void {
  addCyl(S.matte, 0.035, 0.045, poleTop - 0.15, cx, 0.15, cz, poleColor, { seg: 8 });
  const apexY = poleTop + 0.14;
  const rimY = poleTop - 0.42;
  const segs = 8;
  const rot = Math.PI / 8;
  const apex: Vec3 = [cx, apexY, cz];
  for (let i = 0; i < segs; i += 1) {
    const a0 = rot + (i / segs) * Math.PI * 2;
    const a1 = rot + ((i + 1) / segs) * Math.PI * 2;
    const p0: Vec3 = [cx + Math.cos(a0) * radius, rimY, cz + Math.sin(a0) * radius];
    const p1: Vec3 = [cx + Math.cos(a1) * radius, rimY, cz + Math.sin(a1) * radius];
    const c = i % 2 === 0 ? colorA : colorB;
    addTri(S.matte, apex, p0, p1, c);
    addTri(S.matte, apex, p1, p0, c);
  }
  // Rim valance ring
  for (let i = 0; i < segs; i += 1) {
    const a = rot + ((i + 0.5) / segs) * Math.PI * 2;
    const c = i % 2 === 0 ? colorA : colorB;
    addBoxC(S.matte, (radius * 2 * Math.PI) / segs + 0.03, 0.13, 0.025, cx + Math.cos(a) * (radius - 0.04), rimY - 0.06, cz + Math.sin(a) * (radius - 0.04), c, {
      ry: -a + Math.PI / 2,
      ao: false,
    });
  }
  // Finial
  addSphere(S.matte, 0.075, cx, apexY + 0.06, cz, poleColor, { ws: 6, hs: 4, ao: false });
}

/** Small folding stool (seat + crossed folding legs). */
function addStool(S: SceneLocal, sx: number, sz: number, seatColor: string, height = 0.44): void {
  addBox(S.matte, 0.33, 0.05, 0.33, sx, 0.15 + height, sz, seatColor);
  for (const a of [-0.11, 0.11]) {
    addBoxC(S.matte, 0.04, height + 0.02, 0.04, sx + a, 0.15 + height * 0.5, sz - 0.09, '#3c4045', { rx: 0.2 });
    addBoxC(S.matte, 0.04, height + 0.02, 0.04, sx + a, 0.15 + height * 0.5, sz + 0.09, '#3c4045', { rx: -0.2 });
  }
}

/** Chalkboard A-frame sign with atlas-mapped front board (aspect matches 400×272 region). */
function addChalkboard(S: SceneLocal, key: SignKey, lx: number, lz: number, ry: number): void {
  const M = new THREE.Matrix4().compose(
    new THREE.Vector3(lx, 0.15, lz),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(0, ry, 0)),
    ONE,
  );
  const tilt = new THREE.Matrix4().makeRotationX(-0.12);
  // Front wooden board (1.14 × 0.82 → 1.39 aspect, matches the 400×272 atlas slot)
  const fm = new THREE.Matrix4().multiplyMatrices(
    M,
    new THREE.Matrix4().compose(new THREE.Vector3(0, 0.6, 0.13), new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.12, 0, 0)), ONE),
  );
  S.matte.push(new THREE.BoxGeometry(1.14, 0.82, 0.045), '#6d5238', { matrix: fm });
  // Back dark board
  const bm = new THREE.Matrix4().multiplyMatrices(
    M,
    new THREE.Matrix4().compose(new THREE.Vector3(0, 0.6, -0.13), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.12, 0, 0)), ONE),
  );
  S.matte.push(new THREE.BoxGeometry(1.14, 0.82, 0.045), '#2b2926', { matrix: bm });
  // Side legs (seated flush on the +0.15 m pavement)
  for (const sx of [-0.58, 0.58]) {
    const lm = new THREE.Matrix4().multiplyMatrices(M, new THREE.Matrix4().makeTranslation(sx, 0.47, 0));
    S.matte.push(new THREE.BoxGeometry(0.05, 0.94, 0.05), '#5c442e', { matrix: lm });
  }
  // Sign face coplanar with the front board (1.06 × 0.72 → 1.47 aspect)
  const signLocal = new THREE.Matrix4().multiplyMatrices(
    M,
    new THREE.Matrix4().multiplyMatrices(new THREE.Matrix4().makeTranslation(0, 0.6, 0.157), tilt),
  );
  S.signQuad(key, 1.06, 0.72, signLocal);
}

/** Red plastic produce crate with slats and optional fruit mound. */
function addCrate(
  S: SceneLocal,
  cx: number,
  cyBottom: number,
  cz: number,
  col: string,
  fruitCols?: string[],
): void {
  addBox(S.matte, 0.56, 0.34, 0.42, cx, cyBottom, cz, col);
  addBox(S.matte, 0.6, 0.05, 0.46, cx, cyBottom + 0.32, cz, col, { ao: false });
  for (const yy of [0.11, 0.23]) {
    addBox(S.matte, 0.58, 0.055, 0.02, cx, cyBottom + yy, cz + 0.215, '#8b1d1d', { ao: false });
    addBox(S.matte, 0.58, 0.055, 0.02, cx, cyBottom + yy, cz - 0.215, '#8b1d1d', { ao: false });
  }
  if (fruitCols && fruitCols.length > 0) {
    for (let i = 0; i < 3; i += 1) {
      for (let j = 0; j < 2; j += 1) {
        const fc = fruitCols[(i + j) % fruitCols.length]!;
        addSphere(S.matte, 0.085, cx - 0.17 + i * 0.17, cyBottom + 0.37, cz - 0.09 + j * 0.18, fc, { ws: 7, hs: 5, ao: false });
      }
    }
  }
}

/** Thin box segment between two arbitrary 3D points (cables, hoses, arms). */
function addSegmentBox(
  bucket: GeometryBucket,
  a: Vec3,
  b: Vec3,
  thickness: number,
  color: ColorSpec,
  opts: { ao?: boolean; depth?: number } = {},
): void {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-5) return;
  const dir = new THREE.Vector3(dx / len, dy / len, dz / len);
  const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2),
    quat,
    ONE,
  );
  bucket.pushBox(thickness, len, opts.depth ?? thickness, color, { matrix: m, ao: opts.ao });
}

/**
 * Hanging incandescent bulb (socket + cord + glowing glass). Pushed into the
 * emissive bucket so it is readable in daylight and blooms warmly at dusk.
 */
function addBulb(
  S: SceneLocal,
  x: number,
  y: number,
  z: number,
  color = '#ffd88a',
  r = 0.055,
  cordLen = 0.16,
): void {
  addCyl(S.matte, 0.012, 0.012, cordLen, x, y + r + 0.004, z, '#26282a', { seg: 5, ao: false });
  addCyl(S.matte, 0.03, 0.042, 0.06, x, y + r - 0.008, z, '#3a3d40', { seg: 7, ao: false });
  addSphere(S.emissive, r, x, y, z, color, { ws: 8, hs: 6, ao: false });
}

/** Sagging festoon cable between two points with hanging bulbs along it. */
function addBulbString(
  S: SceneLocal,
  a: Vec3,
  b: Vec3,
  sag: number,
  count: number,
  color = '#ffd88a',
  bulbR = 0.052,
): void {
  const segs = Math.max(4, count * 2);
  let prev: Vec3 = a;
  for (let i = 1; i <= segs; i += 1) {
    const t = i / segs;
    const p: Vec3 = [
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t - sag * 4 * t * (1 - t),
      a[2] + (b[2] - a[2]) * t,
    ];
    addSegmentBox(S.matte, prev, p, 0.014, '#26282a', { ao: false });
    prev = p;
  }
  for (let i = 0; i < count; i += 1) {
    const t = (i + 0.5) / count;
    const x = a[0] + (b[0] - a[0]) * t;
    const y = a[1] + (b[1] - a[1]) * t - sag * 4 * t * (1 - t);
    const z = a[2] + (b[2] - a[2]) * t;
    addBulb(S, x, y - 0.12, z, color, bulbR, 0.13);
  }
}

/** Red lantern with gold caps and a hanging cord. */
function addLantern(S: SceneLocal, x: number, y: number, z: number, r = 0.15, color = '#e2432c'): void {
  addCyl(S.matte, 0.008, 0.008, 0.2, x, y + r * 0.98 + 0.05, z, '#2a2622', { seg: 5, ao: false });
  addCyl(S.matte, r * 0.46, r * 0.52, 0.05, x, y + r * 0.98, z, '#c9a03a', { seg: 8, ao: false });
  addSphere(S.emissive, r, x, y, z, color, { ws: 9, hs: 7, sy: 1.15, ao: false });
  addCyl(S.matte, r * 0.48, r * 0.36, 0.055, x, y - r * 1.2, z, '#c9a03a', { seg: 8, ao: false });
  addCyl(S.matte, 0.014, 0.014, 0.12, x, y - r * 1.2 - 0.12, z, '#c9a03a', { seg: 5, ao: false });
}

/** Thin street-stall lamp post with an outstretched arm + warm bulb/lantern. */
function addLampPost(
  S: SceneLocal,
  x: number,
  z: number,
  baseY: number,
  height: number,
  bulbDx: number,
  bulbDz: number,
  opts: { poleColor?: string; bulbColor?: string; lantern?: boolean; lanternR?: number } = {},
): void {
  const poleColor = opts.poleColor ?? '#4a4f54';
  const bulbColor = opts.bulbColor ?? '#ffd88a';
  addCyl(S.matte, 0.085, 0.105, 0.14, x, baseY, z, '#6b6f72', { seg: 8, ao: false });
  addCyl(S.matte, 0.034, 0.05, height, x, baseY + 0.1, z, poleColor, { seg: 8 });
  const armY = baseY + 0.1 + height;
  const elbow: Vec3 = [x + bulbDx * 0.55, armY + 0.14, z + bulbDz * 0.55];
  const tip: Vec3 = [x + bulbDx, armY + 0.02, z + bulbDz];
  addSegmentBox(S.matte, [x, armY - 0.06, z], elbow, 0.036, poleColor, { ao: false });
  addSegmentBox(S.matte, elbow, tip, 0.03, poleColor, { ao: false });
  if (opts.lantern) {
    addLantern(S, tip[0], tip[1] - 0.22, tip[2], opts.lanternR ?? 0.14, bulbColor);
  } else {
    addCyl(S.matte, 0.05, 0.17, 0.11, tip[0], tip[1] - 0.16, tip[2], '#3b4a3f', { seg: 10, ao: false });
    addSphere(S.emissive, 0.07, tip[0], tip[1] - 0.22, tip[2], bulbColor, { ws: 8, hs: 6, ao: false });
  }
}

/** Potted shrub for doorways, terrace corners and stall edges. */
function addPlanter(S: SceneLocal, x: number, baseY: number, z: number, scale = 1): void {
  const c = '#8e5a3c';
  addCyl(S.matte, 0.16 * scale, 0.12 * scale, 0.3 * scale, x, baseY, z, c, { seg: 10 });
  addCyl(S.matte, 0.18 * scale, 0.18 * scale, 0.05 * scale, x, baseY + 0.3 * scale, z, '#a46a48', { seg: 10, ao: false });
  addSphere(S.matte, 0.22 * scale, x, baseY + 0.52 * scale, z, '#3f6f3a', { ws: 8, hs: 6, sy: 1.15, ao: false });
  addSphere(S.matte, 0.15 * scale, x - 0.14 * scale, baseY + 0.42 * scale, z + 0.08 * scale, '#4f8046', { ws: 7, hs: 5, ao: false });
  addSphere(S.matte, 0.14 * scale, x + 0.15 * scale, baseY + 0.46 * scale, z - 0.06 * scale, '#355f31', { ws: 7, hs: 5, ao: false });
}

/* -------------------------------------------------------------------------- */
/* Parked/refueling sedans & station attendant                                 */
/* -------------------------------------------------------------------------- */

/**
 * Parked / refueling four-door sedan (local +X = nose before `ry` rotation).
 *
 * Wave 8 contour pass: sloped front windshield + rear screen, sculpted
 * nose-down hood with a raised centre bulge and cowl seam, trunk lid with
 * seam, body-coloured upper bumpers over dark lower lips with chrome trim
 * bars, dark grille with chrome bar, head/tail lamps in dark bezels with
 * amber indicators, chrome window sill strips + A/B/C pillars, graded
 * reflection glass, chrome door handles, dark rounded wheel-arch flares and
 * grounded tyres (tread bottom exactly at `groundY`).
 *
 * Wave 10 silhouette pass: deeper wheel-arch wells with segment-built
 * body-coloured arch eyebrows, darker graded glass with blacked-out B /
 * rear-quarter pillars and window seals for cabin contrast, roof drip rails
 * + raised crown, shoulder crease highlight + side skirts, layered grille
 * slats, fog lamps, bumper corner wraps, plate recesses, trunk chrome handle
 * and rear reflectors — all in the existing matte / gloss / emissive buckets
 * → 0 extra draw calls, ground contact unchanged (minY === groundY).
 */
function addSedan(
  S: SceneLocal,
  cx: number,
  cz: number,
  opts: { color: string; dir?: 1 | -1; ry?: number; groundY?: number; glass?: string },
): void {
  const dir = opts.dir ?? 1;
  const ry = opts.ry ?? 0;
  const groundY = opts.groundY ?? 0.16;
  const body = opts.color;
  const glass = opts.glass ?? '#141d24';
  const chrome = '#cfd3d6';
  const darkTrim = '#2b2f33';
  const rubber = '#1e2124';
  const bodyHi = tintHex(body, 1.0, 26);
  const bodyMid = tintHex(body, 0.9);
  const bodyLo = tintHex(body, 0.74);
  const cosR = Math.cos(ry);
  const sinR = Math.sin(ry);
  const at = (lx: number, lz: number): [number, number] => [cx + lx * cosR + lz * sinR, cz - lx * sinR + lz * cosR];
  const box = (
    bucket: GeometryBucket,
    w: number,
    h: number,
    d: number,
    lx: number,
    yBottom: number,
    lz: number,
    color: ColorSpec,
    rz = 0,
  ): void => {
    const [px, pz] = at(lx, lz);
    addBoxC(bucket, w, h, d, px, yBottom + h / 2, pz, color, { ry, rz, ao: false });
  };
  const boxC = (
    bucket: GeometryBucket,
    w: number,
    h: number,
    d: number,
    lx: number,
    yCenter: number,
    lz: number,
    color: ColorSpec,
    rz = 0,
  ): void => {
    const [px, pz] = at(lx, lz);
    addBoxC(bucket, w, h, d, px, yCenter, pz, color, { ry, rz, ao: false });
  };
  const wheel = (lx: number, lz: number, r: number, thick: number, color: string, seg = 14): void => {
    const [px, pz] = at(lx, lz);
    addCylC(S.matte, r, r, thick, px, groundY + r, pz, color, { rx: Math.PI / 2, ry, seg });
  };
  // Graded tinted glass: dark at the belt, lighter sky reflection toward the top.
  const glassGrad = (yBottom: number, yTop: number): ColorFn => {
    const lo = new THREE.Color(glass);
    const hi = new THREE.Color('#3f5b6e');
    const tmp = new THREE.Color();
    return (_x, y) => {
      const t = clamp((y - yBottom) / Math.max(yTop - yBottom, 1e-3), 0, 1);
      return tmp.lerpColors(lo, hi, 0.14 + 0.68 * t);
    };
  };
  // Segment-built wheel-arch eyebrow flare (7 mitred segments hugging the well).
  const archRing = (lx: number, lz: number): void => {
    const cy = groundY + 0.37;
    const rm = 0.392;
    const segs = 7;
    const a0 = 0.14;
    const a1 = Math.PI - 0.14;
    for (let i = 0; i < segs; i += 1) {
      const a = a0 + ((a1 - a0) * (i + 0.5)) / segs;
      const len = 2 * rm * Math.sin((a1 - a0) / (2 * segs)) + 0.014;
      boxC(S.gloss, len, 0.062, 0.07, lx + Math.cos(a) * rm, cy + Math.sin(a) * rm, lz, i % 2 === 0 ? bodyMid : bodyLo, a + Math.PI / 2);
    }
  };
  const shellY = groundY + 0.26; // rocker top / lower body start
  const beltY = shellY + 0.58; // window sill line (groundY + 0.84)
  const roofY = beltY + 0.4; // roof panel underside

  /* ---- wheels, grounded tyres, hub caps + deep arch wells & eyebrows ---- */
  for (const lx of [dir * 1.42, -dir * 1.42]) {
    for (const lz of [-0.84, 0.84]) {
      const [ax, az] = at(lx, lz * 1.055);
      addCylC(S.matte, 0.355, 0.355, 0.05, ax, groundY + 0.37, az, '#17191c', { rx: Math.PI / 2, ry, seg: 16 });
      // Deeper dark well lip tucked just inside the arch.
      addCylC(S.matte, 0.36, 0.36, 0.03, ax, groundY + 0.37, az, '#0f1113', { rx: Math.PI / 2, ry, seg: 16 });
      wheel(lx, lz, 0.32, 0.2, rubber);
      wheel(lx, lz, 0.17, 0.215, '#a5a9ad');
      wheel(lx, lz, 0.07, 0.222, '#6f7478', 10);
      // 5-spoke alloy rim accents + bright centre cap on the outer rim face.
      wheel(lx, lz, 0.035, 0.226, '#d8dcde', 8);
      for (let k = 0; k < 5; k += 1) {
        const a = (k / 5) * Math.PI * 2 + 0.3;
        boxC(S.gloss, 0.13, 0.036, 0.016, lx + Math.cos(a) * 0.088, groundY + 0.32 + Math.sin(a) * 0.088, lz + Math.sign(lz) * 0.113, k % 2 === 0 ? '#e2e6e9' : '#cdd2d5', a);
      }
      archRing(lx, lz * 1.09);
    }
  }

  /* ---- lower body: rocker shadow, tub, beveled shoulder, crease & skirt ---- */
  box(S.matte, 4.34, 0.12, 1.82, 0, shellY - 0.06, 0, '#25282b');
  box(S.gloss, 4.42, 0.46, 1.8, 0, shellY, 0, body);
  box(S.gloss, 4.3, 0.15, 1.72, 0, shellY + 0.44, 0, body);
  // Shoulder crease highlight + body-coloured side skirt between the arches.
  for (const lz of [-0.902, 0.902]) {
    box(S.gloss, 4.24, 0.024, 0.02, 0, shellY + 0.415, lz, bodyHi);
    box(S.gloss, 1.84, 0.075, 0.055, 0, shellY - 0.02, lz + Math.sign(lz) * 0.006, bodyMid);
  }
  // Subtle door shut-lines on both flanks.
  for (const lz of [-0.902, 0.902]) {
    for (const lx of [dir * 0.42, -dir * 0.36]) {
      box(S.matte, 0.018, 0.42, 0.01, lx, shellY + 0.07, lz, '#3a4046');
    }
  }

  /* ---- sculpted hood (nose-down lid + raised centre bulge + cowl seam) ---- */
  boxC(S.gloss, 1.3, 0.075, 1.62, dir * 1.54, beltY + 0.045, 0, body, -dir * 0.045);
  boxC(S.gloss, 1.1, 0.05, 0.44, dir * 1.55, beltY + 0.09, 0, body, -dir * 0.045);
  box(S.matte, 0.03, 0.018, 1.5, dir * 0.88, beltY + 0.005, 0, '#22262a');
  /* ---- trunk lid (slightly tail-down) + seam ---- */
  boxC(S.gloss, 0.95, 0.07, 1.6, -dir * 1.72, beltY + 0.03, 0, body, dir * 0.03);
  box(S.matte, 0.03, 0.018, 1.46, -dir * 1.22, beltY - 0.005, 0, '#22262a');

  /* ---- greenhouse: graded side glass, roof, sloped windscreens, pillars, chrome sills ---- */
  boxC(S.gloss, 1.46, 0.36, 1.44, -dir * 0.16, beltY + 0.21, 0, glassGrad(beltY + 0.03, beltY + 0.39));
  box(S.gloss, 1.52, 0.075, 1.46, -dir * 0.18, roofY, 0, body);
  // Raised roof crown + cap for a contoured (not slab) roofline.
  box(S.gloss, 1.22, 0.05, 1.26, -dir * 0.18, roofY + 0.075, 0, body);
  box(S.gloss, 0.86, 0.03, 0.9, -dir * 0.2, roofY + 0.125, 0, bodyHi);
  // Sloped front windshield (top leans back toward the roof) + sloped rear screen.
  boxC(S.gloss, 0.05, 0.5, 1.42, dir * 0.68, beltY + 0.21, 0, glassGrad(beltY + 0.02, beltY + 0.4), dir * 0.7);
  boxC(S.gloss, 0.05, 0.48, 1.38, -dir * 1.01, beltY + 0.215, 0, glassGrad(beltY + 0.03, beltY + 0.4), -dir * 0.682);
  // Windscreen wipers resting on the glass near the cowl.
  for (const lz of [-0.22, 0.24]) {
    box(S.matte, 0.42, 0.024, 0.03, dir * 0.815, beltY + 0.075, lz, '#171b1e', dir * 0.7);
  }
  // A / B / C pillars (A & C follow the screen rake) + chrome window-sill strips.
  for (const lz of [-0.695, 0.695]) {
    boxC(S.gloss, 0.075, 0.46, 0.075, dir * 0.68, beltY + 0.21, lz, body, dir * 0.7);
    box(S.gloss, 0.085, 0.36, 0.04, -dir * 0.22, beltY + 0.03, lz, body);
    boxC(S.gloss, 0.085, 0.44, 0.08, -dir * 1.01, beltY + 0.215, lz, body, -dir * 0.682);
  }
  // Blacked-out B / rear-quarter pillars, upper window seal and roof drip
  // rails give the cabin glass crisp framing against the body-coloured pillars.
  for (const lz of [-0.722, 0.722]) {
    box(S.gloss, 0.09, 0.35, 0.028, -dir * 0.22, beltY + 0.035, lz, '#14181c');
    box(S.gloss, 0.065, 0.35, 0.028, -dir * 0.7, beltY + 0.035, lz, '#14181c');
    box(S.matte, 1.44, 0.03, 0.03, -dir * 0.17, beltY + 0.375, lz, '#161a1e');
    box(S.matte, 1.5, 0.032, 0.04, -dir * 0.18, roofY + 0.04, lz + Math.sign(lz) * 0.008, '#20252a');
  }
  for (const lz of [-0.73, 0.73]) {
    box(S.gloss, 2.72, 0.022, 0.02, -dir * 0.12, beltY, lz, chrome);
  }

  /* ---- front fascia: body-coloured nose, chrome grille bar, bezelled lamps, chrome-trimmed bumper ---- */
  box(S.gloss, 0.14, 0.52, 1.8, dir * 2.2, shellY + 0.04, 0, body);
  box(S.matte, 0.04, 0.17, 0.72, dir * 2.275, shellY + 0.27, 0, '#16191c'); // grille recess
  box(S.gloss, 0.025, 0.045, 0.74, dir * 2.292, shellY + 0.335, 0, chrome); // chrome grille bar
  box(S.gloss, 0.02, 0.02, 0.74, dir * 2.292, shellY + 0.42, 0, chrome);
  box(S.gloss, 0.022, 0.06, 0.12, dir * 2.296, shellY + 0.32, 0, chrome); // badge
  // Layered dark-steel grille slats flanking the chrome bar.
  box(S.gloss, 0.02, 0.022, 0.66, dir * 2.298, shellY + 0.285, 0, '#596168');
  box(S.gloss, 0.02, 0.022, 0.66, dir * 2.298, shellY + 0.392, 0, '#596168');
  for (const lz of [-0.58, 0.58]) {
    box(S.matte, 0.05, 0.18, 0.42, dir * 2.27, shellY + 0.27, lz, '#22262a'); // lamp bezel
    box(S.emissive, 0.035, 0.12, 0.32, dir * 2.288, shellY + 0.3, lz, '#fff2d6'); // lens
  }
  for (const lz of [-0.84, 0.84]) {
    box(S.matte, 0.04, 0.06, 0.1, dir * 2.275, shellY + 0.3, lz, '#d6a03a'); // indicators
  }
  box(S.gloss, 0.18, 0.15, 1.86, dir * 2.21, shellY + 0.06, 0, body); // upper bumper
  box(S.matte, 0.14, 0.12, 1.88, dir * 2.23, shellY - 0.1, 0, darkTrim); // lower lip
  box(S.gloss, 0.02, 0.03, 1.72, dir * 2.305, shellY + 0.13, 0, chrome); // chrome bumper trim
  box(S.matte, 0.03, 0.135, 0.41, dir * 2.31, shellY + 0.0125, 0, '#2f5a9c'); // plate
  S.signPlane('plateLuH', 0.4, 0.4 / 3, dir * 2.328, shellY + 0.08, 0, (dir * Math.PI) / 2); // 鲁H blue plate face
  box(S.matte, 0.018, 0.14, 0.46, dir * 2.303, shellY + 0.005, 0, '#15181b'); // plate recess
  for (const lz of [-0.73, 0.73]) {
    box(S.matte, 0.03, 0.075, 0.15, dir * 2.31, shellY - 0.085, lz, '#1a1d20'); // fog bezel
    box(S.matte, 0.02, 0.045, 0.09, dir * 2.322, shellY - 0.07, lz, '#d8d2c0'); // fog lens
  }
  for (const lz of [-0.908, 0.908]) {
    box(S.gloss, 0.16, 0.16, 0.055, dir * 2.15, shellY + 0.06, lz, body); // bumper corner wrap
  }

  /* ---- rear fascia: tail-lamp bezels, chrome strip, bumper + exhaust ---- */
  box(S.gloss, 0.14, 0.5, 1.8, -dir * 2.2, shellY + 0.04, 0, body);
  box(S.gloss, 0.025, 0.03, 0.86, -dir * 2.28, shellY + 0.42, 0, chrome);
  for (const lz of [-0.58, 0.58]) {
    box(S.matte, 0.05, 0.16, 0.42, -dir * 2.28, shellY + 0.28, lz, '#22262a'); // bezel
    box(S.emissive, 0.035, 0.11, 0.32, -dir * 2.296, shellY + 0.3, lz, '#d8352a'); // lens
  }
  box(S.gloss, 0.18, 0.15, 1.86, -dir * 2.21, shellY + 0.06, 0, body);
  box(S.matte, 0.14, 0.12, 1.88, -dir * 2.23, shellY - 0.1, 0, darkTrim);
  box(S.gloss, 0.02, 0.03, 1.72, -dir * 2.305, shellY + 0.13, 0, chrome);
  box(S.matte, 0.03, 0.135, 0.41, -dir * 2.31, shellY + 0.0125, 0, '#2f5a9c');
  S.signPlane('plateLuH', 0.4, 0.4 / 3, -dir * 2.328, shellY + 0.08, 0, (-dir * Math.PI) / 2); // 鲁H blue plate face
  box(S.matte, 0.018, 0.14, 0.46, -dir * 2.303, shellY + 0.005, 0, '#15181b'); // plate recess
  // Trunk chrome pull strip + red bumper reflectors + bumper corner wraps.
  box(S.gloss, 0.022, 0.028, 0.46, -dir * 2.282, shellY + 0.36, 0, chrome);
  for (const lz of [-0.7, 0.7]) {
    box(S.matte, 0.022, 0.045, 0.16, -dir * 2.308, shellY - 0.04, lz, '#b5251f');
  }
  for (const lz of [-0.908, 0.908]) {
    box(S.gloss, 0.16, 0.16, 0.055, -dir * 2.15, shellY + 0.06, lz, body);
  }
  {
    const [px, pz] = at(-dir * 2.26, 0.46);
    addCylC(S.gloss, 0.032, 0.032, 0.14, px, shellY - 0.06, pz, '#8f969b', { rx: Math.PI / 2, ry, seg: 10 });
  }

  /* ---- mirrors (with dark glass face + amber repeater), chrome door handles, fuel door ---- */
  for (const lz of [-0.96, 0.96]) {
    box(S.gloss, 0.17, 0.09, 0.14, dir * 0.84, beltY + 0.02, lz, body);
    box(S.matte, 0.1, 0.035, 0.08, dir * 0.82, beltY - 0.03, lz * 0.98, body);
    box(S.gloss, 0.014, 0.068, 0.105, dir * 0.747, beltY + 0.026, lz, '#2a3944'); // mirror glass
    box(S.matte, 0.03, 0.028, 0.09, dir * 0.93, beltY + 0.048, lz, '#d6a03a'); // amber mirror repeater
  }
  for (const lz of [-0.905, 0.905]) {
    for (const lx of [dir * 0.34, -dir * 0.44]) {
      box(S.gloss, 0.2, 0.032, 0.03, lx, shellY + 0.33, lz, chrome);
    }
  }
  box(S.gloss, 0.22, 0.16, 0.02, -dir * 1.46, shellY + 0.26, -0.905, '#bfc4c8');
}

/**
 * Uniformed Sinopec station attendant (red safety vest with wrap-around
 * reflective bands, pale shirt sleeves, navy trousers, red visor cap with
 * white front emblem, clipboard; faces local +Z).
 *
 * Refined (Wave 7) from boxy slabs to contoured, rounded forms: tapered
 * cylinders for calves / thighs / arms / torso, an elliptical vest with
 * rounded shoulder yoke and shoulder caps, ellipsoid head / cap crown /
 * curved visor and grounded rounded boots with soles and ankle shafts.
 * Uses only the existing matte bucket → 0 extra draw calls.
 */
function addAttendant(S: SceneLocal, x: number, z: number, ry = Math.PI): void {
  const cosR = Math.cos(ry);
  const sinR = Math.sin(ry);
  const at = (lx: number, lz: number): [number, number] => [x + lx * cosR + lz * sinR, z - lx * sinR + lz * cosR];
  // Tapered round tube between two body-space points (rA at a → rB at b).
  const tube = (
    a: [number, number, number],
    b: [number, number, number],
    rA: number,
    rB: number,
    color: string,
    seg = 8,
  ): void => {
    const [ax, az] = at(a[0], a[2]);
    const [bx, bz] = at(b[0], b[2]);
    const dx = bx - ax;
    const dy = b[1] - a[1];
    const dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) return;
    const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(dx / len, dy / len, dz / len));
    const m = new THREE.Matrix4().compose(new THREE.Vector3((ax + bx) / 2, (a[1] + b[1]) / 2, (az + bz) / 2), quat, ONE);
    S.matte.push(new THREE.CylinderGeometry(rB, rA, len, seg, 1, false), color, { matrix: m, ao: false });
  };
  // Elliptical vertical tube (torso / vest / reflective rings / collar).
  const oval = (
    lx: number,
    yBottom: number,
    lz: number,
    rTop: number,
    rBottom: number,
    h: number,
    sx: number,
    sz: number,
    color: string,
    seg = 12,
  ): void => {
    const [px, pz] = at(lx, lz);
    _euler.set(0, ry, 0, 'YXZ');
    _quat.setFromEuler(_euler);
    _pos.set(px, yBottom + h / 2, pz);
    const m = new THREE.Matrix4().compose(_pos, _quat, new THREE.Vector3(sx, 1, sz));
    S.matte.push(new THREE.CylinderGeometry(rTop, rBottom, h, seg, 1, false), color, { matrix: m, ao: false });
  };
  // Ellipsoid at a body-space point (rounded shoulders, pelvis, head, cap, boots).
  const blob = (lx: number, y: number, lz: number, sx: number, sy: number, sz: number, color: string, ws = 8, hs = 5): void => {
    const [px, pz] = at(lx, lz);
    addSphere(S.matte, 1, px, y, pz, color, { ws, hs, sx, sy, sz, ry, ao: false });
  };
  // Flat plate (clipboard, placket) rotated in body space.
  const plate = (w: number, h: number, d: number, lx: number, ly: number, lz: number, color: string, rx: number, rz: number): void => {
    const [px, pz] = at(lx, lz);
    addBoxC(S.matte, w, h, d, px, ly, pz, color, { ry, rx, rz, ao: false });
  };
  const g = 0.16;
  const navy = '#26374f';
  const navyDark = '#1d2a3d';
  const vestRed = '#c42b27';
  const visorRed = '#a9221f';
  const shirt = '#d3d7da';
  const skin = '#e0b48e';
  const refl = '#eef2f4';

  /* ---- grounded rounded boots: sole + heel, rounded upper, toe cap, ankle shaft ---- */
  for (const sx of [-0.105, 0.105]) {
    const [zx, zz] = at(sx, 0.05);
    addBoxC(S.matte, 0.132, 0.03, 0.265, zx, g + 0.015, zz, '#16181a', { ry, ao: false });
    const [hx1, hz1] = at(sx, -0.035);
    addBoxC(S.matte, 0.115, 0.05, 0.09, hx1, g + 0.025, hz1, '#1c1f22', { ry, ao: false });
    blob(sx, g + 0.085, 0.03, 0.067, 0.062, 0.125, '#23272b');
    blob(sx, g + 0.075, 0.115, 0.06, 0.05, 0.07, '#2b3034');
    oval(sx, g + 0.09, 0.01, 0.056, 0.062, 0.13, 1, 1, '#23272b', 8);
  }

  /* ---- tapered trouser legs with knee caps, padded pelvis + belt ---- */
  for (const sx of [-0.105, 0.105]) {
    tube([sx, g + 0.2, 0.005], [sx, g + 0.5, 0.015], 0.058, 0.068, navy, 8);
    blob(sx, g + 0.5, 0.015, 0.068, 0.068, 0.068, navy);
    tube([sx, g + 0.51, 0.015], [sx * 0.9, g + 0.86, 0.0], 0.066, 0.093, navy, 8);
  }
  blob(0, g + 0.88, 0, 0.19, 0.115, 0.135, navy);
  oval(0, g + 0.93, 0, 0.172, 0.178, 0.05, 1.06, 0.78, navyDark, 12);

  /* ---- contoured torso: shirt + shoulder yoke, red safety vest, reflective bands ---- */
  oval(0, g + 0.96, 0, 0.186, 0.164, 0.44, 1.12, 0.8, shirt, 12);
  blob(0, g + 1.4, 0, 0.228, 0.085, 0.148, shirt, 10, 6);
  oval(0, g + 0.95, 0, 0.196, 0.172, 0.45, 1.2, 0.84, vestRed, 14);
  oval(0, g + 1.06, 0, 0.186, 0.185, 0.048, 1.21, 0.85, refl, 14);
  oval(0, g + 1.24, 0, 0.196, 0.194, 0.048, 1.21, 0.85, refl, 14);
  // Shirt placket in the vest opening + folded collar at the neck base.
  plate(0.042, 0.4, 0.02, 0, g + 1.165, 0.156, shirt, 0.047, 0);
  oval(0, g + 1.4, 0.01, 0.07, 0.08, 0.06, 1, 0.9, shirt, 10);

  /* ---- rounded shoulder caps + tapered sleeves / forearms (left relaxed, right bent to clipboard) ---- */
  const shY = g + 1.37;
  for (const sx of [-1, 1]) {
    blob(sx * 0.195, shY, 0, 0.082, 0.078, 0.085, vestRed, 8, 5);
  }
  // Left arm (local -X): relaxed at the side.
  tube([-0.235, shY - 0.02, 0.0], [-0.28, g + 1.09, 0.03], 0.064, 0.052, shirt, 8);
  blob(-0.28, g + 1.085, 0.03, 0.052, 0.052, 0.052, skin, 8, 5);
  tube([-0.28, g + 1.08, 0.03], [-0.275, g + 0.86, 0.085], 0.05, 0.04, skin, 8);
  blob(-0.272, g + 0.8, 0.1, 0.042, 0.058, 0.048, skin, 8, 5);
  // Right arm (local +X): bent forward holding the clipboard.
  tube([0.235, shY - 0.02, 0.0], [0.3, g + 1.1, 0.15], 0.064, 0.052, shirt, 8);
  blob(0.3, g + 1.095, 0.15, 0.052, 0.052, 0.052, skin, 8, 5);
  tube([0.3, g + 1.09, 0.16], [0.2, g + 1.0, 0.34], 0.05, 0.04, skin, 8);
  blob(0.175, g + 0.98, 0.37, 0.042, 0.055, 0.046, skin, 8, 5);
  // Clipboard + clip bar.
  plate(0.24, 0.33, 0.022, 0.155, g + 1.03, 0.385, '#f0ece2', -0.28, 0.18);
  plate(0.12, 0.04, 0.03, 0.129, g + 1.153, 0.306, '#4a4f54', -0.28, 0.18);

  /* ---- neck, rounded head, red visor cap (band + domed crown + curved visor + emblem) ---- */
  const headY = g + 1.56;
  oval(0, g + 1.37, 0.005, 0.052, 0.062, 0.1, 1, 0.95, skin, 10);
  blob(0, headY, 0.005, 0.092, 0.112, 0.098, skin, 12, 8);
  blob(0, headY + 0.04, -0.012, 0.095, 0.075, 0.092, '#3a2f27', 10, 6);
  oval(0, headY + 0.072, 0.005, 0.096, 0.099, 0.048, 1, 1.02, vestRed, 12);
  blob(0, headY + 0.125, 0.0, 0.103, 0.06, 0.106, vestRed, 12, 6);
  blob(0, headY + 0.062, 0.105, 0.088, 0.018, 0.075, visorRed, 10, 5);
  blob(0, headY + 0.118, 0.098, 0.026, 0.026, 0.014, '#f2efe8', 8, 5);
}

/* -------------------------------------------------------------------------- */
/* Scene 1 — 中国石化 SINOPEC · EASY JOY 易捷 gas station                       */
/* -------------------------------------------------------------------------- */

function buildSinopecScene(S: SceneLocal): void {
  /* ---- forecourt concrete pad (y 0.04..0.16) ---- */
  addPrism(S.matte, [[-10.5, -12.4], [10.5, -12.4], [10.5, 10.2], [-10.5, 10.2]], 0.04, 0.16, '#87857f', '#958f87');
  for (const zj of [-8.2, -2.4, 3.4, 9.4]) {
    addBox(S.matte, 20.7, 0.025, 0.075, 0, 0.155, zj, '#716f6a', { ao: false });
  }
  addBox(S.matte, 0.075, 0.025, 22.4, -3.6, 0.155, -1.1, '#716f6a', { ao: false });
  addBox(S.matte, 0.075, 0.025, 22.4, 3.6, 0.155, -1.1, '#716f6a', { ao: false });
  // yellow safety line near the front apron
  addBox(S.matte, 19.8, 0.025, 0.16, 0, 0.158, 9.62, '#c8a13c', { ao: false });
  // Painted pump-bay guide lines and forecourt drain grates
  for (const gx of [-4.9, 0, 4.9]) {
    addBox(S.matte, 0.14, 0.02, 8.2, gx, 0.162, 3.0, '#d3b747', { ao: false });
  }
  for (const gx of [-7.9, 7.9]) {
    addBox(S.matte, 1.15, 0.02, 0.36, gx, 0.162, 9.88, '#5a5d5f', { ao: false });
    for (let k = 0; k < 4; k += 1) {
      addBox(S.matte, 0.95, 0.02, 0.045, gx, 0.172, 9.77 + k * 0.075, '#2d3032', { ao: false });
    }
  }

  /* ---- canopy slab with chamfered front corners (Wave 11: west side trimmed
   *      1.5 m east so the west 中国石化 SINOPEC fascia sits fully inside the
   *      Shot 18 left frame edge — projected sign corners x 21.8 … 155.2 px) ---- */
  const WT = 1.5; // west-side trim along local +X
  const WX0 = -9 + WT; // -7.5: trimmed west roof edge
  const FX0 = -6.4 + WT; // -4.9: west chamfer front corner
  const FCX = (FX0 + 6.4) / 2; // 0.75: flat-front centre
  const FW = 6.4 - FX0; // 11.3: flat-front length between chamfers
  const canopyPoly: Array<[number, number]> = [
    [WX0, -4.5],
    [9, -4.5],
    [9, 6.4],
    [6.4, 8.5],
    [FX0, 8.5],
    [WX0, 6.4],
  ];
  addPrism(S.matte, canopyPoly, 6.15, 6.72, '#585d62', '#8b8f93');
  // Standing seams on the canopy roof (outermost ribs stop short of the
  // chamfered front corners so they never overhang the roof edge)
  for (let i = -4; i <= 4; i += 1) {
    const corner = Math.abs(i) === 4;
    const westOuter = i === -4;
    addBox(
      S.matte,
      0.08,
      0.035,
      westOuter ? 10.4 : corner ? 11.2 : 12.2,
      westOuter ? -7.0 : i * 2,
      6.72,
      westOuter ? 1.3 : corner ? 1.4 : 1.9,
      '#767a7e',
      { ao: false },
    );
  }
  // Recessed linear LED ceiling strips on the canopy soffit (dark recessed
  // channel + bright diffuser core, re-fitted to the trimmed roof plan).
  for (const lz of [0.6, 3.8, 6.8]) {
    const x0 = lz > 6.0 ? -4.9 : -6.05;
    const x1 = lz > 6.0 ? 4.9 : 7.4;
    const sw = x1 - x0;
    const scx = (x0 + x1) / 2;
    addBox(S.matte, sw + 0.18, 0.075, 0.36, scx, 5.77, lz, '#565c62', { ao: false });
    addBox(S.emissive, sw, 0.035, 0.2, scx, 5.74, lz, '#e6ecf6', { ao: false });
    addBox(S.emissive, sw - 0.16, 0.02, 0.07, scx, 5.735, lz, '#f2ead8', { ao: false });
  }
  // Two longitudinal LED runs along the soffit flanks.
  for (const lx of [-5.35, 5.35]) {
    addBox(S.matte, 0.34, 0.075, 9.6, lx, 5.77, 1.55, '#565c62', { ao: false });
    addBox(S.emissive, 0.18, 0.035, 9.3, lx, 5.74, 1.55, '#e6ecf6', { ao: false });
    addBox(S.emissive, 0.07, 0.02, 9.14, lx, 5.735, 1.55, '#f2ead8', { ao: false });
  }

  /* ---- red fascia band around the canopy ---- */
  const red = '#b42026';
  const redDark = '#8d171c';
  // All four straight fascia runs + both 45° chamfer boxes share one vertical
  // band: y 5.45–6.75 (centre 6.10, height 1.30, depth 0.24). Authored via
  // addBoxC throughout so front / back / side / chamfer boxes are manifestly
  // aligned (addBox's y is a bottom; addBoxC's y is a centre).
  const fasciaY0 = 5.45;
  const fasciaH = 1.3;
  const fasciaCy = fasciaY0 + fasciaH / 2; // 6.10
  const fasciaD = 0.24;
  addBoxC(S.matte, FW + 0.1, fasciaH, fasciaD, FCX, fasciaCy, 8.36, red); // front (trimmed flat front between chamfers)
  addBoxC(S.matte, 16.62, fasciaH, fasciaD, 0.75, fasciaCy, -4.38, red); // back
  addBoxC(S.matte, fasciaD, fasciaH, 10.9, WX0 + 0.12, fasciaCy, 0.95, red); // west side (trimmed)
  addBoxC(S.matte, fasciaD, fasciaH, 10.9, 8.88, fasciaCy, 0.95, red); // east side
  // Chamfer fascias: (9,6.4)->(6.4,8.5) and the trimmed west mirror
  const chamferLen = Math.hypot(2.6, 2.1);
  const chamferRyW = Math.atan2(-2.1, -2.6);
  const chamferRyE = Math.atan2(-2.1, 2.6);
  addBoxC(S.matte, chamferLen + 0.12, fasciaH, fasciaD, 7.7, fasciaCy, 7.45, red, { ry: chamferRyW });
  addBoxC(S.matte, chamferLen + 0.12, fasciaH, fasciaD, FX0 - 1.3, fasciaCy, 7.45, red, { ry: chamferRyE });
  // Silver trim strips (top 6.72–6.82, bottom 5.41–5.48) carried around both
  // chamfered front corners so the trim ring closes with no corner notch.
  const trimTopCy = fasciaY0 + fasciaH + 0.02; // 6.77 (spans 6.72–6.82)
  const trimBotCy = fasciaY0 - 0.005; // 5.445 (spans 5.41–5.48)
  addBoxC(S.matte, FW + 0.18, 0.1, 0.28, FCX, trimTopCy, 8.36, '#cdd0d3', { ao: false });
  addBoxC(S.matte, FW + 0.18, 0.07, 0.26, FCX, trimBotCy, 8.36, '#cdd0d3', { ao: false });
  addBoxC(S.matte, 16.7, 0.1, 0.28, 0.75, trimTopCy, -4.38, '#cdd0d3', { ao: false });
  addBoxC(S.matte, 0.28, 0.1, 10.96, WX0 + 0.12, trimTopCy, 0.95, '#cdd0d3', { ao: false });
  addBoxC(S.matte, 0.28, 0.1, 10.96, 8.88, trimTopCy, 0.95, '#cdd0d3', { ao: false });
  addBoxC(S.matte, chamferLen + 0.14, 0.1, 0.28, 7.7, trimTopCy, 7.45, '#cdd0d3', { ry: chamferRyW, ao: false });
  addBoxC(S.matte, chamferLen + 0.14, 0.1, 0.28, FX0 - 1.3, trimTopCy, 7.45, '#cdd0d3', { ry: chamferRyE, ao: false });
  addBoxC(S.matte, chamferLen + 0.14, 0.07, 0.26, 7.7, trimBotCy, 7.45, '#cdd0d3', { ry: chamferRyW, ao: false });
  addBoxC(S.matte, chamferLen + 0.14, 0.07, 0.26, FX0 - 1.3, trimBotCy, 7.45, '#cdd0d3', { ry: chamferRyE, ao: false });
  // Warm-white perimeter cove strips tucked under the fascia (dusk glow)
  addBox(S.matte, 11.2, 0.07, 0.12, FCX, 5.3, 8.2, '#5c6267', { ao: false });
  addBox(S.emissive, 11.0, 0.04, 0.06, FCX, 5.275, 8.23, '#fff1d8', { ao: false });
  addBox(S.matte, 0.12, 0.07, 10.6, WX0 + 0.22, 5.3, 0.95, '#5c6267', { ao: false });
  addBox(S.emissive, 0.06, 0.04, 10.4, WX0 + 0.25, 5.275, 0.95, '#fff1d8', { ao: false });
  addBox(S.matte, 0.12, 0.07, 10.6, 8.78, 5.3, 0.95, '#5c6267', { ao: false });
  addBox(S.emissive, 0.06, 0.04, 10.4, 8.75, 5.275, 0.95, '#fff1d8', { ao: false });

  /* ---- crisp CanvasTexture fascia signs ---- */
  // Front sign sits 6 cm proud of the roof slab front face (z = 8.5) — at z = 8.5
  // the slab and the sign were coplanar and z-fought into a grey band above the
  // logo panel. Wave 11: front sign re-scaled (10.6 × 0.8833, 12:1 kept) to the
  // trimmed front run, and the west side sign moved with the west fascia so its
  // projected corners land at x 21.8 … 155.2 px — fully inside shot 18 (x > 14).
  S.signPlane('sinopecFront', 10.6, 10.6 / 12, FCX, 6.1, 8.56); // front (+Z, 12:1 atlas slot)
  S.signPlane('sinopecFront', 15.6, 1.3, 0.75, 6.1, -4.52, Math.PI); // back (-Z)
  S.signPlane('sinopecSide', 6.6, 1.32, WX0 - 0.03, 6.1, 0.95, -Math.PI / 2); // west side (-X, trimmed)
  S.signPlane('sinopecSide', 6.6, 1.32, 9.03, 6.1, 0.95, Math.PI / 2); // east side (+X)

  /* ---- exposed dark steel space-frame truss underside ---- */
  const steel = '#383c41';
  const steelL = '#474c52';
  // Perimeter chords stay inside the chamfered canopy plan (the old 17 m
  // front / 12.3 m side chords poked through the chamfer fascia as dark wedges).
  addBox(S.matte, FW - 0.1, 0.2, 0.16, FCX, 5.82, 8.15, steel);
  addBox(S.matte, 16.6, 0.2, 0.16, 0.7, 5.82, -4.15, steel);
  addBox(S.matte, 0.16, 0.2, 10.4, WX0 + 0.22, 5.82, 1.05, steel);
  addBox(S.matte, 0.16, 0.2, 10.4, 8.6, 5.82, 1.05, steel);
  // Chamfer chords closing the ring along both 45° front corners.
  for (const sx of [-1, 1]) {
    const west = sx < 0;
    const cax = west ? FX0 + 0.2 : 6.2;
    const caz = 8.15;
    const cbx = west ? WX0 + 0.4 : 8.6;
    const cbz = 6.25;
    const clen = Math.hypot(cbx - cax, cbz - caz);
    addBoxC(S.matte, clen, 0.2, 0.16, (cax + cbx) / 2, 5.92, (caz + cbz) / 2, steel, {
      ry: Math.atan2(-(cbz - caz), cbx - cax),
    });
  }
  for (let i = -4; i <= 4; i += 1) {
    // Outer transverse rafters (east x = +7.84 / trimmed west x = -7.0) stop
    // short of the chamfered front corners so they never poke through the red
    // chamfer band, and the west one stays inside the trimmed roof plan.
    const outerRafter = Math.abs(i) === 4;
    const westOuter = i === -4;
    addBox(
      S.matte,
      0.12,
      0.18,
      westOuter ? 10.4 : outerRafter ? 11.0 : 12.2,
      westOuter ? -7.0 : i * 1.96,
      5.9,
      westOuter ? 1.3 : outerRafter ? 1.45 : 2.0,
      i % 2 === 0 ? steel : steelL,
    );
  }
  for (let k = 0; k < 7; k += 1) {
    const z = -3.8 + k * 2.0;
    const w = z > 6.2 ? 11.4 : 16.0;
    const cxCross = z > 6.2 ? FCX : 0.8;
    addBox(S.matte, w, 0.14, 0.1, cxCross, 6.02, z, steelL);
  }
  const diag = (x0: number, z0: number, x1: number, z1: number): void => {
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    addBoxC(S.matte, len, 0.08, 0.08, (x0 + x1) / 2, 5.96, (z0 + z1) / 2, steel, { ry: Math.atan2(-dz, dx) });
  };
  diag(-5.88, -3.8, -1.96, 0.2);
  diag(-1.96, -3.8, 1.96, 0.2);
  diag(1.96, -3.8, 5.88, 0.2);
  diag(-5.88, 2.2, -1.96, 4.2);
  diag(-1.96, 2.2, 1.96, 4.2);
  diag(1.96, 2.2, 5.88, 4.2);
  diag(5.88, -0.8, 1.96, 2.2);
  diag(-5.88, -0.8, -1.96, 2.2);

  // Glowing canopy downlights
  for (const lx of [-6.2, -3.1, 0, 3.1, 6.2]) {
    for (const lz of [0.6, 4.4, 6.8]) {
      if (Math.abs(lx) > 5.8 && lz > 6.5) continue;
      addCyl(S.emissive, 0.16, 0.16, 0.05, lx, 5.83, lz, '#fff0d2', { seg: 10, ao: false });
    }
  }
  // Canopy-edge CCTV domes + soffit rain gutters (tucked under the flat front
  // and along the straight side edges, clear of the chamfered corners; the
  // west dome + gutter follow the trimmed west roof edge).
  for (const sx of [-1, 1]) {
    const dcx = sx < 0 ? FX0 + 0.4 : 5.8;
    addCyl(S.matte, 0.05, 0.06, 0.16, dcx, 5.29, 8.36, '#3c4044', { seg: 8, ao: false });
    addSphere(S.gloss, 0.11, dcx, 5.22, 8.36, '#272c31', { ws: 8, hs: 5, sy: 0.7, ao: false });
    addBox(S.matte, 0.09, 0.09, 10.5, sx < 0 ? WX0 - 0.05 : 9.05, 6.6, 1.07, '#7c8287', { ao: false });
  }

  /* ---- 2 thick grey structural columns ---- */
  for (const sx of [-1, 1]) {
    const cx = sx * 5.4;
    addBox(S.matte, 1.04, 0.9, 1.04, cx, 0.16, 5.0, '#84837e');
    addBox(S.matte, 0.86, 4.82, 0.86, cx, 1.06, 5.0, '#a3a29c');
    addBox(S.matte, 0.06, 4.6, 0.03, cx, 1.16, 5.44, '#8e8d88', { ao: false });
    // Light column capital flush with the shaft tone (was a dark #585c61 block
    // that read as a floating dark slab against the red fascia from street level).
    addBox(S.matte, 0.96, 0.27, 0.96, cx, 5.88, 5.0, '#a8a7a1');
    addBox(S.matte, 0.99, 0.05, 0.99, cx, 5.85, 5.0, '#c9ccce', { ao: false });
    // Sinopec red waist bands + silver collar
    addBox(S.matte, 0.9, 0.14, 0.9, cx, 1.1, 5.0, '#b3262a', { ao: false });
    addBox(S.matte, 0.9, 0.06, 0.9, cx, 3.46, 5.0, '#c9ccce', { ao: false });
    // Fire extinguisher cabinet + label
    addBox(S.matte, 0.34, 0.46, 0.16, cx + sx * 0.24, 1.34, 5.45, '#c12227');
    addBox(S.matte, 0.24, 0.1, 0.03, cx + sx * 0.24, 1.66, 5.535, '#f1ede4', { ao: false });
    // Downpipe along the canopy edge
    addCyl(S.matte, 0.055, 0.055, 4.6, cx - sx * 0.5, 1.06, 4.55, '#7e8286', { seg: 8 });
  }

  /* ---- 2 glowing red/white fuel pump islands ---- */
  for (const sx of [-1, 1]) {
    const ix = sx * 2.5;
    const iz = 4.7;
    // Island kerb (raised concrete plinth + pale cap + foot skirt) + hazard stripes
    addBox(S.matte, 3.1, 0.22, 1.4, ix, 0.16, iz, '#b3b0a8');
    addBox(S.matte, 3.18, 0.06, 1.48, ix, 0.34, iz, '#c9c6bd', { ao: false });
    addBox(S.matte, 3.22, 0.05, 1.52, ix, 0.16, iz, '#8f8d86', { ao: false });
    for (let k = 0; k < 6; k += 1) {
      const col = k % 2 === 0 ? '#d9b13b' : '#2c2c2c';
      const hx = ix - 1.25 + k * 0.5;
      addBox(S.matte, 0.46, 0.14, 0.03, hx, 0.2, iz + 0.715, col, { ao: false });
      addBox(S.matte, 0.46, 0.14, 0.03, hx, 0.2, iz - 0.715, col, { ao: false });
    }
    // Bevelled kerb end caps + island drain grate.
    for (const ex of [-1.52, 1.52]) {
      addBox(S.matte, 0.14, 0.24, 1.42, ix + ex, 0.16, iz, '#a6a39b');
      addBox(S.matte, 0.16, 0.05, 1.46, ix + ex, 0.4, iz, '#c2bfb6', { ao: false });
    }
    addBox(S.matte, 0.7, 0.02, 0.24, ix, 0.4, iz - 0.3, '#5a5d5f', { ao: false });
    for (let kg = 0; kg < 4; kg += 1) {
      addBox(S.matte, 0.6, 0.015, 0.035, ix, 0.42, iz - 0.39 + kg * 0.06, '#2d3032', { ao: false });
    }
    // Yellow protective bollards (south approach) + stainless steel bollards
    // with red collar band + dome caps on the north edge.
    for (const ex of [-1.42, 1.42]) {
      addCyl(S.matte, 0.09, 0.1, 0.62, ix + ex, 0.16, iz + 0.4, '#d8b23a', { seg: 8 });
      addCyl(S.matte, 0.105, 0.105, 0.09, ix + ex, 0.6, iz + 0.4, '#f0ece2', { seg: 8, ao: false });
      addCyl(S.matte, 0.075, 0.075, 0.08, ix + ex, 0.74, iz + 0.4, '#2d2d2d', { seg: 8 });
      addCyl(S.gloss, 0.075, 0.085, 0.62, ix + ex, 0.4, iz - 0.42, '#c3c8cc', { seg: 10 });
      addSphere(S.gloss, 0.078, ix + ex, 1.03, iz - 0.42, '#d2d6d9', { ws: 8, hs: 5, sy: 0.6, ao: false });
      addCyl(S.matte, 0.088, 0.088, 0.07, ix + ex, 0.78, iz - 0.42, '#b02622', { seg: 10, ao: false });
      addCyl(S.matte, 0.1, 0.1, 0.05, ix + ex, 0.4, iz - 0.42, '#8f9498', { seg: 10, ao: false });
    }
    // Dispenser body
    addBox(S.matte, 0.86, 0.22, 0.7, ix, 0.4, iz, '#9d1b20');
    addBox(S.matte, 0.64, 1.62, 0.46, ix, 0.6, iz, '#eae7e0');
    addBox(S.matte, 0.68, 0.1, 0.5, ix, 1.14, iz, '#c9242b', { ao: false });
    addBox(S.matte, 0.74, 0.4, 0.56, ix, 2.22, iz, '#c9242b');
    addBox(S.matte, 0.78, 0.07, 0.6, ix, 2.62, iz, '#9f1c21', { ao: false });
    addBox(S.matte, 0.04, 0.72, 0.4, ix - 0.34, 1.3, iz, '#c12127', { ao: false });
    addBox(S.matte, 0.04, 0.72, 0.4, ix + 0.34, 1.3, iz, '#c12127', { ao: false });
    // 92# / 95# / 0# grade strip on both faces of the head + LED pinstripe
    S.signPlane('pumpGrades', 0.56, 0.168, ix, 2.42, iz + 0.288);
    S.signPlane('pumpGrades', 0.56, 0.168, ix, 2.42, iz - 0.288, Math.PI);
    addBox(S.emissive, 0.64, 0.03, 0.025, ix, 2.6, iz + 0.288, '#fff1d6', { ao: false });
    // Head unit: dark bezel + glossy screen + warm LED readout + green status dot
    addBox(S.matte, 0.56, 0.42, 0.03, ix, 1.72, iz + 0.235, '#2b3137', { ao: false });
    addBox(S.gloss, 0.48, 0.34, 0.04, ix, 1.75, iz + 0.245, '#141b20', { ao: false });
    addBox(S.emissive, 0.36, 0.15, 0.025, ix, 1.86, iz + 0.27, '#ffe2a0', { ao: false });
    addBox(S.emissive, 0.1, 0.06, 0.02, ix - 0.16, 1.78, iz + 0.27, '#9dffc4', { ao: false });
    // Keypad + card reader
    addBox(S.matte, 0.34, 0.2, 0.025, ix, 1.36, iz + 0.235, '#262c31', { ao: false });
    for (let kx = -1; kx <= 1; kx += 1) {
      for (let ky = 0; ky < 2; ky += 1) {
        addBox(S.gloss, 0.07, 0.06, 0.02, ix + kx * 0.09, 1.39 + ky * 0.08, iz + 0.252, '#7d929e', { ao: false });
      }
    }
    addBox(S.gloss, 0.14, 0.2, 0.025, ix + 0.24, 1.36, iz + 0.245, '#3c444a', { ao: false });
    // Red label band on the front
    addBox(S.matte, 0.5, 0.24, 0.03, ix, 1.04, iz + 0.235, '#c12127', { ao: false });
    addBox(S.matte, 0.34, 0.05, 0.02, ix, 1.15, iz + 0.255, '#f3efe6', { ao: false });
    // Back face of the head unit: matching bezel, glossy screen, LED readout,
    // green status dot, keypad + card reader + grade LED pinstripe, so the
    // dispenser reads fully detailed from both approaches.
    addBox(S.matte, 0.56, 0.42, 0.03, ix, 1.72, iz - 0.235, '#2b3137', { ao: false });
    addBox(S.gloss, 0.48, 0.34, 0.04, ix, 1.75, iz - 0.245, '#141b20', { ao: false });
    addBox(S.emissive, 0.36, 0.15, 0.025, ix, 1.86, iz - 0.27, '#ffe2a0', { ao: false });
    addBox(S.emissive, 0.1, 0.06, 0.02, ix - 0.16, 1.78, iz - 0.27, '#9dffc4', { ao: false });
    addBox(S.matte, 0.34, 0.2, 0.025, ix, 1.36, iz - 0.235, '#262c31', { ao: false });
    addBox(S.gloss, 0.14, 0.2, 0.025, ix + 0.24, 1.36, iz - 0.245, '#3c444a', { ao: false });
    addBox(S.matte, 0.5, 0.24, 0.03, ix, 1.04, iz - 0.235, '#c12127', { ao: false });
    addBox(S.matte, 0.34, 0.05, 0.02, ix, 1.15, iz - 0.255, '#f3efe6', { ao: false });
    addBox(S.emissive, 0.64, 0.03, 0.025, ix, 2.6, iz - 0.288, '#fff1d6', { ao: false });
    // Digital amount + litre sub-readouts on both faces (segmented digits).
    for (const face of [1, -1]) {
      const fz = iz + face * 0.272;
      addBox(S.matte, 0.56, 0.075, 0.012, ix, 1.795, fz + face * 0.01, '#101518', { ao: false });
      for (let kd = 0; kd < 4; kd += 1) {
        addBox(S.emissive, 0.07, 0.05, 0.02, ix - 0.09 + kd * 0.06, 1.807, fz + face * 0.016, '#ffd27a', { ao: false });
      }
      addBox(S.emissive, 0.2, 0.035, 0.018, ix + 0.08, 1.755, fz + face * 0.014, '#8ff0b8', { ao: false });
    }
    // Dual-hose loops: two stacked rubber hoses per side sweeping from the head
    // to holstered nozzles with colour-coded grade boots and steel spouts.
    for (const side of [-1, 1]) {
      const hx = ix + side * 0.42;
      const hosePts: Vec3[] = [
        [hx, 2.18, iz + 0.04],
        [hx + side * 0.2, 1.88, iz + 0.15],
        [hx + side * 0.23, 1.32, iz + 0.17],
        [hx + side * 0.06, 1.0, iz + 0.1],
      ];
      for (let hi = 0; hi < hosePts.length - 1; hi += 1) {
        addSegmentBox(S.matte, hosePts[hi]!, hosePts[hi + 1]!, 0.05, '#1f2224', { ao: false });
      }
      const hosePts2: Vec3[] = [
        [hx + side * 0.06, 2.14, iz + 0.02],
        [hx + side * 0.28, 1.84, iz + 0.12],
        [hx + side * 0.32, 1.28, iz + 0.14],
        [hx + side * 0.14, 0.98, iz + 0.08],
      ];
      for (let hi = 0; hi < hosePts2.length - 1; hi += 1) {
        addSegmentBox(S.matte, hosePts2[hi]!, hosePts2[hi + 1]!, 0.042, '#26292c', { ao: false });
      }
      for (const [ny, boot] of [[1.3, '#d6a83a'], [1.6, '#c9242b']] as Array<[number, string]>) {
        addBox(S.matte, 0.09, 0.26, 0.12, hx + side * 0.05, ny, iz + 0.16, '#2c2f31', { ao: false });
        addBox(S.matte, 0.07, 0.15, 0.08, hx + side * 0.05, ny + 0.2, iz + 0.16, boot, { ao: false });
        addCylC(S.matte, 0.02, 0.02, 0.16, hx + side * 0.05, ny + 0.38, iz + 0.13, '#9da1a4', { seg: 6, ao: false });
        addBox(S.matte, 0.035, 0.07, 0.035, hx + side * 0.05, ny + 0.32, iz + 0.105, '#b8bdc1', { ao: false });
      }
    }
    // Red emergency-stop button + twin fire extinguishers on both flanks.
    addBox(S.matte, 0.1, 0.12, 0.05, ix - sx * 0.4, 1.62, iz + 0.2, '#d33a2f', { ao: false });
    addBox(S.matte, 0.16, 0.3, 0.1, ix - sx * 0.49, 0.42, iz - 0.42, '#c62828', { ao: false });
    addBox(S.matte, 0.15, 0.28, 0.1, ix + sx * 0.49, 0.42, iz + 0.42, '#c62828', { ao: false });
    addCyl(S.matte, 0.035, 0.035, 0.08, ix + sx * 0.49, 0.7, iz + 0.42, '#2c2f31', { seg: 6, ao: false });
  }

  /* ---- refueling sedans + uniformed attendant at the pump islands ---- */
  // Both cars park on the south side of their island, parallel to the island
  // edge (z 6.15–7.95; guide lines at x = -4.9 / 0 / 4.9), clear of the canopy
  // columns (z 4.57–5.43) and the forecourt apron.
  addSedan(S, -2.55, 7.05, { color: '#e9eceb', dir: 1 });
  addSedan(S, 2.75, 7.05, { color: '#2f4a63', dir: -1 });
  // Fuel hoses from each pump's outer holster to the car's north-side filler.
  const hoseA: Vec3[] = [
    [-2.03, 1.42, 4.92],
    [-2.16, 1.0, 5.3],
    [-2.8, 0.7, 5.72],
    [-3.6, 0.78, 6.02],
    [-3.98, 1.0, 6.18],
  ];
  for (let i = 0; i < hoseA.length - 1; i += 1) {
    addSegmentBox(S.matte, hoseA[i]!, hoseA[i + 1]!, 0.055, '#191b1d', { ao: false });
  }
  addBox(S.matte, 0.09, 0.22, 0.09, -4.0, 0.98, 6.16, '#2a2d30', { ao: false });
  addBox(S.matte, 0.13, 0.07, 0.12, -4.0, 1.2, 6.16, '#d6a83a', { ao: false });
  const hoseB: Vec3[] = [
    [2.97, 1.42, 4.92],
    [3.12, 1.0, 5.3],
    [3.58, 0.72, 5.74],
    [4.0, 0.8, 6.02],
    [4.2, 1.0, 6.18],
  ];
  for (let i = 0; i < hoseB.length - 1; i += 1) {
    addSegmentBox(S.matte, hoseB[i]!, hoseB[i + 1]!, 0.055, '#191b1d', { ao: false });
  }
  addBox(S.matte, 0.09, 0.22, 0.09, 4.2, 0.98, 6.16, '#2a2d30', { ao: false });
  addBox(S.matte, 0.13, 0.07, 0.12, 4.2, 1.2, 6.16, '#d6a83a', { ao: false });
  // Uniformed Sinopec attendant beside the white sedan, facing the car.
  addAttendant(S, -1.4, 8.42, Math.PI);

  /* ---- 2x high-DPI illuminated digital fuel-price totem (92# / 95# / 0#) ---- */
  {
    const px = 7.7;
    const pz = 9.75;
    // Stepped concrete plinth + cap, brushed-steel column with red collar.
    addBox(S.matte, 1.3, 0.3, 0.86, px, 0.16, pz, '#8d8b85');
    addBox(S.matte, 1.05, 0.12, 0.68, px, 0.46, pz, '#b3b1ab', { ao: false });
    addBox(S.matte, 0.36, 2.56, 0.26, px, 0.58, pz, '#b8bbbe');
    addBox(S.matte, 0.1, 2.56, 0.28, px, 0.58, pz, '#969a9e', { ao: false });
    addBox(S.matte, 0.42, 0.16, 0.3, px, 2.42, pz, '#b02622', { ao: false });
    addBox(S.matte, 0.42, 0.05, 0.3, px, 2.6, pz, '#cdd0d3', { ao: false });
    // Enlarged cabinet (2.2 × 3.6 m) housing the 2x price display faces.
    addBox(S.matte, 2.2, 3.6, 0.36, px, 3.14, pz, '#a51a21');
    addBox(S.matte, 2.28, 0.12, 0.44, px, 3.02, pz, '#cdd0d3', { ao: false });
    addBox(S.matte, 2.28, 0.12, 0.44, px, 6.74, pz, '#cdd0d3', { ao: false });
    addBox(S.matte, 2.24, 0.06, 0.4, px, 6.86, pz, '#9f1c21', { ao: false });
    S.signPlane('priceTotem', 2.04, 3.4, px, 4.94, pz + 0.19);
    S.signPlane('priceTotem', 2.04, 3.4, px, 4.94, pz - 0.19, Math.PI);
    // Illuminated crown strip + slim vertical edge glow bars on both faces.
    addBox(S.emissive, 1.7, 0.05, 0.12, px, 6.9, pz + 0.12, '#fff1d2', { ao: false });
    addBox(S.emissive, 1.7, 0.05, 0.12, px, 6.9, pz - 0.12, '#fff1d2', { ao: false });
    for (const fx of [-1.07, 1.07]) {
      addBox(S.emissive, 0.05, 3.2, 0.06, px + fx, 3.34, pz + 0.12, '#ffd9a8', { ao: false });
      addBox(S.emissive, 0.05, 3.2, 0.06, px + fx, 3.34, pz - 0.12, '#ffd9a8', { ao: false });
    }
    S.rect(px - 0.95, pz - 0.36, px + 0.95, pz + 0.36);
  }

  /* ---- EASY JOY 易捷便利店 service building behind / under canopy ---- */
  const bw = 12.0;
  const bd = 8.6;
  const bzFront = -3.0;
  const bzBack = -11.6;
  const bzMid = (bzFront + bzBack) / 2; // -7.3
  addBox(S.matte, bw, 4.72, bd, 0, 0.16, bzMid, (x, y) => (y < 0.95 ? '#b3b1aa' : '#cbcac4'));
  // Panel seams on the front
  for (const sxx of [-4.4, -2.2, 0, 2.2, 4.4]) {
    addBox(S.matte, 0.05, 3.3, 0.03, sxx, 0.95, bzFront + 0.02, '#b6b4ad', { ao: false });
  }
  // Parapet, roof deck and coping
  addBox(S.matte, bw + 0.3, 0.62, bd + 0.3, 0, 4.88, bzMid, '#b7b5ae');
  addBox(S.matte, bw + 0.5, 0.14, bd + 0.5, 0, 5.5, bzMid, '#97958f');
  addBox(S.matte, bw - 0.6, 0.1, bd - 0.6, 0, 5.5, bzMid, '#8c8a84', { ao: false });
  // Rooftop AC units
  for (const ax of [-3.2, 3.1]) {
    addBox(S.matte, 1.0, 0.55, 0.72, ax, 5.62, -8.2, '#8f9294');
    addCyl(S.matte, 0.28, 0.28, 0.12, ax, 6.17, -8.2, '#5b5e60', { seg: 10 });
  }
  // Upper row of 5 windows
  for (const wx of [-4.5, -2.25, 0, 2.25, 4.5]) {
    addBox(S.matte, 1.36, 0.96, 0.05, wx, 3.78, bzFront + 0.02, '#e8e6e0', { ao: false });
    addBox(S.gloss, 1.2, 0.8, 0.045, wx, 3.86, bzFront + 0.045, '#2c3d4a', { ao: false });
    addBox(S.matte, 0.06, 0.8, 0.03, wx, 3.86, bzFront + 0.07, '#e8e6e0', { ao: false });
  }
  /* ---- EASY JOY storefront: recessed dark-tinted glass display bays, warm-lit
   *      interior shelf / beverage-cooler / counter cues, and signature green &
   *      amber EasyJoy fascia trim. Layer stack in front of the wall plane
   *      z = bzFront (viewer at +Z; nothing here touches the red canopy fascia):
   *        0.000–0.012  gloss backdrop gradient = dark-tinted glass tint
   *        0.013–0.068  warm-lit interior fixtures (shelves, products, cooler, counter)
   *        0.070–0.081  diagonal glass reflection sheen streaks (gloss)
   *        0.090–0.135  window poster / door poster, pull bars, push plate
   *        0.000–0.240  protruding white mullions, green signature pilasters, header rail ---- */
  const ejGreen = '#1f7a45';
  const ejAmber = '#e6a93a';
  const ejAlu = '#d8d6d0';
  const shelfPalette = ['#d43c34', '#e8b23a', '#3c7d9c', '#4b8c48', '#e9e4d6', '#c96a2c'];
  const drinkPalette = ['#d43c34', '#3c7d9c', '#4b8c48', '#e8b23a', '#e9e4d6', '#c96a2c', '#6fb0d6', '#e86a3a'];
  const glassTintTop = new THREE.Color('#0f1c24');
  const glassTintBottom = new THREE.Color('#33505c');

  // Dark-tinted glass backdrop: glossy plate with a top→bottom tint gradient.
  addBox(
    S.gloss,
    10.06,
    1.74,
    0.012,
    0,
    0.70,
    bzFront + 0.006,
    (x, y) => {
      const t = clamp((y - 0.70) / 1.74 + x * 0.018, 0, 1);
      return new THREE.Color().lerpColors(glassTintTop, glassTintBottom, t);
    },
    { ao: false },
  );

  // Diagonal glass reflection sheen streaks + soft top highlight for one bay.
  const addGlassSheen = (x0: number, x1: number, y0: number, y1: number, z: number, seed: number): void => {
    const w = x1 - x0;
    const h = y1 - y0;
    addBoxC(S.gloss, h * 1.02, 0.062, 0.01, x0 + w * 0.26, y0 + h * 0.56, z, '#5d7f94', { rz: 0.58, ao: false });
    addBoxC(S.gloss, h * 0.88, 0.03, 0.01, x0 + w * 0.38, y0 + h * 0.56, z, '#86a6b9', { rz: 0.58, ao: false });
    if (seed % 4 !== 0) {
      addBoxC(S.gloss, h * 0.78, 0.045, 0.01, x0 + w * 0.74, y0 + h * 0.58, z, '#4f6f82', { rz: 0.58, ao: false });
    }
    addBox(S.gloss, w - 0.14, 0.02, 0.01, (x0 + x1) / 2, y1 - 0.08, z, '#55778c', { ao: false });
  };

  // Warm-lit interior shelf display behind the dark glass (x0..x1 = bay edges).
  const addDisplayBay = (x0: number, x1: number, seed: number): void => {
    const cx = (x0 + x1) / 2;
    const w = x1 - x0;
    // Warm back-wash of the lit interior wall + warm ceiling light tube.
    addBox(S.emissive, w - 0.2, 1.2, 0.01, cx, 0.9, bzFront + 0.018, '#8a7350', { ao: false });
    addBox(S.emissive, w - 0.24, 0.075, 0.016, cx, 2.29, bzFront + 0.03, '#fff0d2', { ao: false });
    // Shelf rows with a row of varied cartons / bottles on each.
    const rows = [0.76, 1.08, 1.4, 1.72];
    rows.forEach((ry, r) => {
      addBox(S.matte, w - 0.22, 0.035, 0.042, cx, ry, bzFront + 0.045, '#d9c59b', { ao: false });
      addBox(S.matte, w - 0.22, 0.03, 0.008, cx, ry - 0.04, bzFront + 0.064, '#6d5d43', { ao: false });
      const n = Math.max(2, Math.round((w - 0.3) / 0.24));
      const usable = w - 0.36;
      for (let i = 0; i < n; i += 1) {
        const px = x0 + 0.18 + (usable * (i + 0.5)) / n;
        const bh = 0.14 + (((i * 7 + r * 5 + seed) % 5) * 0.033);
        const bw = Math.min(0.12, (usable / n) * 0.78);
        const col = shelfPalette[(i * 3 + r * 2 + seed) % shelfPalette.length]!;
        addBox(S.matte, bw, bh, 0.03, px, ry + 0.035, bzFront + 0.036, col, { ao: false });
        if ((i + r) % 3 === 0) {
          addBox(S.matte, bw * 0.6, 0.032, 0.034, px, ry + 0.035 + bh, bzFront + 0.036, '#f1ede0', { ao: false });
        } else if ((i + r) % 3 === 1) {
          addBox(S.matte, bw * 0.82, 0.048, 0.034, px, ry + 0.035 + bh * 0.36, bzFront + 0.036, '#f4efe2', { ao: false });
        }
      }
    });
  };

  // Display bays (west→east): A window display, B cooler + shelf, C counter wall, E shelf wall.
  addDisplayBay(-5.03, -3.12, 1);
  // Bay B: tall glass-door beverage cooler (cold-white glow) + shelf sliver.
  {
    const ccx = -2.26;
    addBox(S.matte, 1.34, 1.38, 0.03, ccx, 0.72, bzFront + 0.03, '#39474f', { ao: false });
    addBox(S.emissive, 1.18, 1.2, 0.012, ccx, 0.78, bzFront + 0.048, '#d7edf3', { ao: false });
    addBox(S.matte, 0.045, 1.22, 0.02, ccx, 0.77, bzFront + 0.058, '#2f3a41', { ao: false });
    for (const hx of [-0.08, 0.08]) {
      addBox(S.gloss, 0.02, 0.46, 0.018, ccx + hx, 1.26, bzFront + 0.064, '#cfd3d6', { ao: false });
    }
    for (const ry of [0.86, 1.12, 1.38, 1.64]) {
      addBox(S.matte, 1.16, 0.022, 0.014, ccx, ry, bzFront + 0.056, '#5a6a72', { ao: false });
      for (let i = 0; i < 8; i += 1) {
        const bx = ccx - 0.49 + i * 0.14;
        const col = drinkPalette[(i * 3 + Math.round(ry * 10)) % drinkPalette.length]!;
        addBox(S.matte, 0.085, 0.17, 0.02, bx, ry + 0.022, bzFront + 0.058, col, { ao: false });
        addBox(S.matte, 0.05, 0.03, 0.024, bx, ry + 0.192, bzFront + 0.058, '#f1ede0', { ao: false });
      }
    }
    // Signature green + amber cooler header band.
    addBox(S.matte, 1.34, 0.1, 0.03, ccx, 2.0, bzFront + 0.045, ejGreen, { ao: false });
    addBox(S.matte, 1.2, 0.026, 0.034, ccx, 2.04, bzFront + 0.048, ejAmber, { ao: false });
    addDisplayBay(-1.57, -1.09, 3);
  }
  // Bay C: wall shelving behind the checkout counter + coffee corner.
  addDisplayBay(-0.95, 0.3, 5);
  {
    // Checkout counter (warm timber body with green/amber front stripe).
    addBox(S.matte, 1.14, 0.42, 0.04, -0.32, 0.72, bzFront + 0.045, '#8a6a44');
    addBox(S.matte, 1.2, 0.05, 0.05, -0.32, 1.13, bzFront + 0.05, '#e6dfd0', { ao: false });
    addBox(S.matte, 1.1, 0.055, 0.01, -0.32, 1.02, bzFront + 0.06, ejGreen, { ao: false });
    addBox(S.matte, 1.1, 0.022, 0.012, -0.32, 1.078, bzFront + 0.06, ejAmber, { ao: false });
    // POS register with a lit screen + scanner.
    addBox(S.matte, 0.32, 0.26, 0.04, 0.02, 1.18, bzFront + 0.045, '#3f464c', { ao: false });
    addBox(S.emissive, 0.22, 0.14, 0.012, 0.02, 1.26, bzFront + 0.068, '#bfe8f2', { ao: false });
    addBox(S.matte, 0.16, 0.07, 0.04, 0.02, 1.18, bzFront + 0.07, '#242a2e', { ao: false });
    // Coffee corner: back counter, espresso machine, warm menu lightbox.
    addBox(S.matte, 0.56, 0.4, 0.035, 0.62, 0.72, bzFront + 0.04, '#7a5c3c');
    addBox(S.matte, 0.28, 0.36, 0.14, 0.62, 1.12, bzFront + 0.045, '#31373c', { ao: false });
    addBox(S.emissive, 0.18, 0.06, 0.02, 0.62, 1.4, bzFront + 0.068, '#e8c88a', { ao: false });
    addBox(S.emissive, 0.5, 0.24, 0.012, 0.6, 1.78, bzFront + 0.022, '#ffe6b8', { ao: false });
    addBox(S.matte, 0.54, 0.035, 0.02, 0.6, 2.04, bzFront + 0.05, ejGreen, { ao: false });
    // Hanging aisle sign (green board + amber line).
    addBox(S.matte, 0.62, 0.17, 0.02, 0.3, 2.12, bzFront + 0.06, ejGreen, { ao: false });
    addBox(S.matte, 0.54, 0.03, 0.024, 0.3, 2.165, bzFront + 0.062, ejAmber, { ao: false });
  }
  addDisplayBay(3.12, 5.03, 9);
  // Glass reflection sheen over the display bays (in front of fixtures, behind poster).
  addGlassSheen(-5.03, -3.12, 0.70, 2.44, bzFront + 0.075, 1);
  addGlassSheen(-1.57, -1.09, 0.70, 2.44, bzFront + 0.075, 3);
  addGlassSheen(-0.95, 0.95, 0.70, 2.44, bzFront + 0.075, 5);
  addGlassSheen(3.12, 5.03, 0.70, 2.44, bzFront + 0.075, 9);

  // Recessed double glass entrance door (bay D, x 1.09..2.98) behind a protruding frame.
  {
    // Warm glazed transom strip under the green header.
    addBox(S.emissive, 1.8, 0.07, 0.016, 2.035, 2.37, bzFront + 0.03, '#ffe6b8', { ao: false });
    addBox(S.matte, 1.86, 0.05, 0.1, 2.035, 0.66, bzFront + 0.07, '#4c5054', { ao: false });
    addBox(S.matte, 0.05, 1.66, 0.06, 2.035, 0.7, bzFront + 0.05, '#2a343a', { ao: false });
    for (const side of [-1, 1] as const) {
      const cx = 2.035 + side * 0.475;
      // Aluminium leaf frame: stiles, top rail, steel kick plate.
      addBox(S.matte, 0.055, 1.64, 0.055, cx - 0.425, 0.72, bzFront + 0.045, ejAlu, { ao: false });
      addBox(S.matte, 0.055, 1.64, 0.055, cx + 0.425, 0.72, bzFront + 0.045, ejAlu, { ao: false });
      addBox(S.matte, 0.9, 0.07, 0.055, cx, 2.29, bzFront + 0.045, ejAlu, { ao: false });
      addBox(S.matte, 0.9, 0.25, 0.055, cx, 0.72, bzFront + 0.05, '#848b90', { ao: false });
      addBox(S.gloss, 0.86, 0.03, 0.058, cx, 0.97, bzFront + 0.05, '#c9ccce', { ao: false });
      // Dark-tinted glass with a cool top→bottom gradient.
      addBox(
        S.gloss,
        0.8,
        1.3,
        0.028,
        cx,
        1.0,
        bzFront + 0.045,
        (x, y) => {
          const t = clamp((y - 1.0) / 1.3 + (x - cx) * 0.05, 0, 1);
          return new THREE.Color().lerpColors(glassTintTop, glassTintBottom, 0.25 + t * 0.75);
        },
        { ao: false },
      );
      // Warm-lit interior cues seen through the tinted glass: ceiling glow,
      // counter silhouette, two shelf lines with muted products.
      addBox(S.emissive, 0.62, 0.05, 0.012, cx, 2.17, bzFront + 0.066, '#ffdfa8', { ao: false });
      addBox(S.matte, 0.72, 0.14, 0.01, cx, 1.0, bzFront + 0.064, '#5c4a34', { ao: false });
      for (const ry of [1.2, 1.46]) {
        addBox(S.matte, 0.68, 0.028, 0.01, cx, ry, bzFront + 0.064, '#6f5b3f', { ao: false });
        for (let i = 0; i < 4; i += 1) {
          const bx = cx - 0.27 + i * 0.18;
          const col = shelfPalette[(i * 2 + (side > 0 ? 1 : 0) + Math.round(ry * 10)) % shelfPalette.length]!;
          addBox(S.matte, 0.11, 0.13 + ((i + (ry > 1.3 ? 1 : 0)) % 2) * 0.035, 0.01, bx, ry + 0.03, bzFront + 0.065, col, { ao: false });
        }
      }
      // Diagonal glass reflection streaks over the door pane.
      addBoxC(S.gloss, 1.05, 0.048, 0.01, cx, 1.38, bzFront + 0.074, '#65879c', { rz: 0.58, ao: false });
      addBoxC(S.gloss, 0.62, 0.026, 0.01, cx + 0.24, 1.66, bzFront + 0.074, '#8cacbe', { rz: 0.58, ao: false });
      // Vertical stainless pull handle on standoffs near the meeting stiles.
      const hx = cx - side * 0.33;
      addBox(S.matte, 0.018, 0.66, 0.014, hx, 0.96, bzFront + 0.09, '#2c3a42', { ao: false });
      addCyl(S.gloss, 0.028, 0.028, 0.64, hx, 0.97, bzFront + 0.125, '#e4e7e9', { seg: 8, ao: false });
      addBox(S.gloss, 0.034, 0.034, 0.08, hx, 1.03, bzFront + 0.092, '#c4c8cb', { ao: false });
      addBox(S.gloss, 0.034, 0.034, 0.08, hx, 1.55, bzFront + 0.092, '#c4c8cb', { ao: false });
    }
    // Door closer, green push plate with amber line, poster on the left leaf.
    addBox(S.matte, 0.36, 0.08, 0.1, 2.52, 2.36, bzFront + 0.06, '#b9bcc0', { ao: false });
    addBox(S.matte, 0.26, 0.1, 0.012, 2.54, 1.46, bzFront + 0.068, ejGreen, { ao: false });
    addBox(S.matte, 0.18, 0.032, 0.014, 2.54, 1.494, bzFront + 0.068, ejAmber, { ao: false });
    S.signPlane('easyJoyPoster', 0.56, 0.42, 1.56, 1.78, bzFront + 0.082);
  }
  addBox(S.matte, 1.24, 0.025, 0.62, 2.1, 0.25, bzFront + 0.85, '#7c2f2a', { ao: false });
  addBox(S.matte, 1.04, 0.02, 0.08, 2.1, 0.275, bzFront + 0.66, '#d9b65a', { ao: false });

  // Protruding storefront frame: green signature pilasters (amber caps) at both
  // ends, white aluminium mullions between bays, stone sill and the green &
  // amber header rail running the full storefront width.
  for (const px of [-5.13, 5.13]) {
    addBox(S.matte, 0.2, 2.14, 0.24, px, 0.48, bzFront + 0.11, ejGreen);
    addBox(S.matte, 0.24, 0.07, 0.26, px, 0.48, bzFront + 0.12, ejAmber, { ao: false });
    addBox(S.matte, 0.24, 0.07, 0.26, px, 2.55, bzFront + 0.12, ejAmber, { ao: false });
  }
  for (const mx of [-3.05, -1.02, 1.02, 3.05]) {
    addBox(S.matte, 0.14, 1.6, 0.2, mx, 0.7, bzFront + 0.1, '#e4e2dc', { ao: false });
  }
  addBox(S.matte, 10.3, 0.16, 0.24, 0, 0.48, bzFront + 0.11, '#6f6e6a');
  addBox(S.matte, 10.34, 0.06, 0.26, 0, 0.64, bzFront + 0.12, '#b9b8b2', { ao: false });
  addBox(S.matte, 10.46, 0.18, 0.24, 0, 2.44, bzFront + 0.11, ejGreen);
  addBox(S.matte, 10.4, 0.032, 0.25, 0, 2.52, bzFront + 0.115, ejAmber, { ao: false });
  // EASY JOY sign band + sign plane + promo poster. The band is shifted left
  // of the west canopy column's sightline and sized to its 960×116 atlas slot
  // (7.2 × 0.87) so `EASY JOY 易捷便利店` reads 100 % intact from the street.
  addBox(S.matte, 7.44, 0.99, 0.12, -2.27, 2.62, bzFront + 0.06, '#efede7', { ao: false });
  S.signPlane('easyJoy', 7.2, 0.87, -2.27, 3.11, bzFront + 0.14);
  // Signature green & amber EasyJoy fascia frame around the sign band (top rail
  // + amber pinstripe + green end stiles with amber ticks; the green header
  // rail above the glass closes the bottom edge with a clean mounting seam).
  addBox(S.matte, 7.68, 0.075, 0.17, -2.27, 3.61, bzFront + 0.075, ejGreen);
  addBox(S.matte, 7.68, 0.03, 0.175, -2.27, 3.625, bzFront + 0.08, ejAmber, { ao: false });
  for (const ex of [-6.07, 1.53]) {
    addBox(S.matte, 0.16, 1.08, 0.17, ex, 2.62, bzFront + 0.075, ejGreen);
    addBox(S.matte, 0.165, 0.036, 0.175, ex, 3.2, bzFront + 0.08, ejAmber, { ao: false });
  }
  addBox(S.matte, 2.3, 0.8, 0.04, -3.65, 1.35, bzFront + 0.11, '#c12127', { ao: false });
  S.signPlane('sinopecPromo', 2.25, 0.72, -3.65, 1.75, bzFront + 0.135);
  // Vertical red banner stand near the entrance
  addCyl(S.matte, 0.03, 0.03, 2.1, 3.7, 0.16, bzFront + 0.5, '#585b5e', { seg: 6, ao: false });
  addBox(S.matte, 0.6, 1.95, 0.04, 3.7, 0.3, bzFront + 0.53, '#c12127');
  // A couple of side-wall windows on the east face (+X)
  for (const wz of [-9.6, -7.6]) {
    addBox(S.matte, 0.05, 1.0, 1.2, bw / 2 + 0.02, 2.0, wz, '#e4e2dc', { ao: false });
    addBox(S.gloss, 0.06, 0.86, 1.04, bw / 2 + 0.045, 2.07, wz, '#2c3d4a', { ao: false });
  }
  // East gable: EasyJoy lightbox sign, AC condenser + downpipe
  S.signPlane('easyJoy', 2.4, 0.29, bw / 2 + 0.05, 4.15, -5.4, Math.PI / 2);
  addBox(S.matte, 0.38, 0.6, 0.78, bw / 2 + 0.2, 2.6, -6.2, '#dcdad4');
  addCylC(S.matte, 0.22, 0.22, 0.06, bw / 2 + 0.42, 2.9, -6.2, '#6b6f72', { rz: Math.PI / 2, seg: 10 });
  addCyl(S.matte, 0.05, 0.05, 4.9, bw / 2 + 0.06, 0.16, -3.35, '#8a8e92', { seg: 8 });
  // Threshold step in front of the store
  addBox(S.matte, 12.4, 0.09, 1.6, 0, 0.16, bzFront + 0.82, '#95938c');
  // Chest freezer, potted plants & newspaper stand on the front step
  addBox(S.matte, 1.0, 0.72, 0.58, 4.6, 0.25, bzFront + 0.42, '#f0efe9');
  addBox(S.gloss, 0.9, 0.05, 0.48, 4.6, 0.97, bzFront + 0.42, '#9fc6da', { ao: false });
  addBox(S.matte, 0.9, 0.12, 0.02, 4.6, 0.62, bzFront + 0.72, '#2468a8', { ao: false });
  addBox(S.emissive, 0.8, 0.025, 0.04, 4.6, 0.99, bzFront + 0.68, '#dff3ff', { ao: false });
  S.rect(4.05, bzFront + 0.1, 5.15, bzFront + 0.78);
  addPlanter(S, 1.15, 0.25, bzFront + 0.55, 0.85);
  addPlanter(S, 3.05, 0.25, bzFront + 0.55, 0.85);
  addBox(S.matte, 0.7, 0.9, 0.3, -0.7, 0.25, bzFront + 0.45, '#5a5f63');
  for (let r = 0; r < 3; r += 1) {
    addBox(S.matte, 0.6, 0.06, 0.26, -0.7, 0.32 + r * 0.26, bzFront + 0.47, '#80868a', { ao: false });
    addBox(S.matte, 0.16, 0.2, 0.02, -0.86 + r * 0.16, 0.39 + r * 0.26, bzFront + 0.62, r % 2 === 0 ? '#d43c34' : '#e8c84a', { ao: false });
  }
  S.rect(-1.1, bzFront + 0.26, -0.3, bzFront + 0.66);

  /* ---- colliders ---- */
  S.rect(-6.3, -11.8, 6.3, -2.85); // service building
  S.rect(-5.95, 4.45, -4.85, 5.55); // west column
  S.rect(4.85, 4.45, 5.95, 5.55); // east column
  S.rect(-4.05, 3.98, -0.95, 5.42); // west pump island
  S.rect(0.95, 3.98, 4.05, 5.42); // east pump island
  S.rect(-4.85, 6.05, -0.25, 8.05); // white refueling sedan
  S.rect(0.45, 6.05, 5.05, 8.05); // blue refueling sedan
  S.rect(-1.72, 8.15, -1.08, 8.75); // station attendant
}

/* -------------------------------------------------------------------------- */
/* Scene 2 — 谷亭镇建设小学 gate archway (鱼新一路 south side)                  */
/* -------------------------------------------------------------------------- */

/**
 * Wave 11 — 4-storey cream-and-brick 谷亭镇建设小学 teaching building raised
 * behind the school gate (school local frame, footprint x -39.5…-21.5,
 * z -30…-23, base y 0.16) in the free backdrop pocket behind the annex
 * courtyard, clear of every IR building. Front face projects to Shot 18
 * px ≈ 1152…1280, from ~py 215 (roofline) down behind the annex wall — a
 * clear school backdrop where generic apartment towers used to sit.
 *
 * Craft: warm cream stucco floors over a grey stone plinth, five warm-brick
 * half-relief pilaster bays with stone bases / brick corbel caps, projecting
 * stone floor stringcourses, 16 arched arcade windows (4 bays × 4 storeys:
 * recessed dark glazing + semicircular arch heads, cream mullions + transom
 * + 3-bar fanlight, cream jambs/sills, brick-and-cream voussoir arch rings
 * with keystones; ground-floor arcade + scattered upper rooms warmly lit),
 * brick frieze + projecting cornice, and a grey-blue pitched tile roof with
 * standing ribs + ridge tiles. A cream-framed rooftop 好好学习 天天向上 motto
 * board (`schoolSlogan`, 6.2 × 1.34 m) stands on short steel posts above the
 * front roof slope (projects px ≈ 1197…1248, py ≈ 216…245 — clear of the HUD
 * minimap). Uses only matte / gloss / emissive / sign buckets → 0 draw calls,
 * 0 new colliders, all sign faces upright & un-mirrored.
 */
function addSchoolTeachingBlock(S: SceneLocal): void {
  const X0 = -39.5;
  const X1 = -21.5;
  const ZF = -23.0;
  const ZB = -30.0;
  const CX = (X0 + X1) / 2; // -30.5
  const CZ = (ZF + ZB) / 2; // -26.5
  const BW = X1 - X0; // 18
  const BD = ZF - ZB; // 7
  const G = 0.16;
  const SH = 3.5;
  const WALL_TOP = G + 4 * SH; // 14.16
  const cream = '#e9dfc4';
  const creamHi = '#f1e8d0';
  const creamLo = '#d9cfb4';
  const brick = '#a4664c';
  const brickHi = '#b3765a';
  const brickJoint = '#7d4a36';
  const stone = '#9c978c';
  const stoneHi = '#b6b1a5';
  const trim = '#f0e8d2';
  const glassDark = '#2b3c49';
  const glassLight = '#446172';
  const roofTile = '#4d5866';
  const roofTileDk = '#3d4753';

  /* ---- main cream stucco block over a grey stone plinth ---- */
  addBox(S.matte, BW, 14.0, BD, CX, G, CZ, (x, y) => {
    if (y < 0.95) return '#b9b2a3';
    const band = Math.floor((y - 0.95) / 0.42) % 2;
    return band === 0 ? cream : creamHi;
  });
  addBox(S.matte, BW + 0.16, 0.56, BD + 0.16, CX, G, CZ, stone);
  addBox(S.matte, BW + 0.2, 0.07, BD + 0.2, CX, G + 0.56, CZ, stoneHi, { ao: false });

  /* ---- projecting stone floor stringcourses (front + camera-side +X) ---- */
  for (let s = 1; s <= 3; s += 1) {
    const y = G + s * SH;
    addBox(S.matte, BW + 0.2, 0.16, 0.18, CX, y - 0.14, ZF + 0.09, creamHi);
    addBox(S.matte, BW + 0.26, 0.06, 0.24, CX, y + 0.02, ZF + 0.1, '#d6ccb2', { ao: false });
    addBox(S.matte, 0.18, 0.16, BD + 0.2, X1 + 0.09, y - 0.14, CZ, creamHi);
  }

  /* ---- five warm-brick half-relief pilaster bays on the front face ---- */
  const pilasterX = [-39.15, -34.65, -30.15, -25.65, -21.85];
  for (const px of pilasterX) {
    const w = 0.7;
    const y0 = G + 0.63;
    let y = y0;
    let course = 0;
    while (y < WALL_TOP - 0.01) {
      const h = Math.min(0.42, WALL_TOP - y);
      addBox(S.matte, w, h - 0.028, 0.2, px, y + 0.014, ZF + 0.1, course % 2 === 0 ? brick : brickHi, { ao: false });
      addBox(S.matte, w + 0.02, 0.024, 0.21, px, y + h - 0.012, ZF + 0.1, brickJoint, { ao: false });
      y += h;
      course += 1;
    }
    // stone base block + brick corbel capital
    addBox(S.matte, w + 0.16, 0.42, 0.26, px, G + 0.6, ZF + 0.11, '#b3ada0');
    addBox(S.matte, w + 0.18, 0.06, 0.3, px, G + 1.02, ZF + 0.12, stoneHi, { ao: false });
    addBox(S.matte, w + 0.16, 0.2, 0.26, px, WALL_TOP - 0.2, ZF + 0.11, brickHi, { ao: false });
  }

  /* ---- arched arcade window helper (glazing, fanlight, voussoir ring) ---- */
  const archedWindow = (cx: number, sillY: number, springY: number, r: number, lit: boolean): void => {
    const w = r * 2;
    const rectH = springY - sillY;
    // recessed dark glazing: rectangular body + semicircular arch head
    addBox(S.gloss, w + 0.06, rectH + 0.02, 0.05, cx, sillY - 0.01, ZF + 0.045, glassDark, { ao: false });
    addCylC(S.gloss, r + 0.03, r + 0.03, 0.05, cx, springY, ZF + 0.035, glassDark, { rx: Math.PI / 2, seg: 18, ao: false });
    // soft sky-reflection shapes
    addBox(S.gloss, w - 0.1, rectH * 0.4, 0.012, cx, sillY + rectH * 0.54, ZF + 0.076, glassLight, { ao: false });
    addCylC(S.gloss, r * 0.7, r * 0.7, 0.012, cx, springY - r * 0.16, ZF + 0.066, glassLight, { rx: Math.PI / 2, seg: 16, ao: false });
    if (lit) {
      // warm interior glow + drawn curtains behind the glass
      addBox(S.emissive, w - 0.22, rectH - 0.44, 0.02, cx, sillY + 0.2, ZF + 0.072, '#ffe2ae', { ao: false });
      addBox(S.emissive, w - 0.46, 0.28, 0.02, cx, springY + r * 0.22, ZF + 0.065, '#ffd899', { ao: false });
      addBox(S.matte, 0.2, rectH - 0.3, 0.02, cx - w / 2 + 0.2, sillY + 0.15, ZF + 0.08, '#d9c59b', { ao: false });
      addBox(S.matte, 0.2, rectH - 0.3, 0.02, cx + w / 2 - 0.2, sillY + 0.15, ZF + 0.08, '#d9c59b', { ao: false });
    }
    // cream mullions: centre stile + transom rail + spring rail + 3-bar fanlight
    addBox(S.matte, 0.085, rectH, 0.07, cx, sillY, ZF + 0.085, trim, { ao: false });
    addBox(S.matte, w, 0.085, 0.07, cx, springY - 0.38, ZF + 0.085, trim, { ao: false });
    addBox(S.matte, w, 0.06, 0.06, cx, springY - 0.03, ZF + 0.08, trim, { ao: false });
    for (const a of [Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4]) {
      const len = r * 0.92;
      addBoxC(S.matte, 0.07, len, 0.06, cx + Math.cos(a) * len * 0.5, springY + Math.sin(a) * len * 0.5, ZF + 0.08, trim, {
        rz: a - Math.PI / 2,
        ao: false,
      });
    }
    // cream jamb reveal strips + projecting sill with lit top edge
    addBox(S.matte, 0.16, rectH, 0.16, cx - r - 0.08, sillY, ZF + 0.09, trim, { ao: false });
    addBox(S.matte, 0.16, rectH, 0.16, cx + r + 0.08, sillY, ZF + 0.09, trim, { ao: false });
    addBox(S.matte, w + 0.56, 0.14, 0.26, cx, sillY - 0.14, ZF + 0.11, '#d8ceb5');
    addBox(S.matte, w + 0.6, 0.035, 0.28, cx, sillY - 0.02, ZF + 0.12, '#e9e0c8', { ao: false });
    // brick-and-cream voussoir arch ring (7 wedges) + projecting keystone
    const nv = 7;
    for (let i = 0; i < nv; i += 1) {
      const a = ((i + 0.5) / nv) * Math.PI;
      const vr = r + 0.13;
      addBoxC(S.matte, 0.44, 0.26, 0.2, cx + Math.cos(a) * vr, springY + Math.sin(a) * vr, ZF + 0.1, i % 2 === 0 ? trim : brick, {
        rz: a + Math.PI / 2,
        ao: false,
      });
    }
    addBox(S.matte, 0.26, 0.34, 0.28, cx, springY + r + 0.13, ZF + 0.13, '#d8ceb5');
  };

  /* ---- 4 window columns × 4 storeys ---- */
  const winCols = [-36.9, -32.4, -27.9, -23.75];
  for (let ci = 0; ci < winCols.length; ci += 1) {
    const wx = winCols[ci]!;
    // ground-floor arcade: taller elliptical-ish openings, warm-lit lobby
    archedWindow(wx, G + 0.26, 2.26, 0.8, true);
    // upper storeys: brick-and-cream arched classroom windows
    for (let s = 1; s <= 3; s += 1) {
      const sill = G + s * SH + 1.02;
      const lit = (s === 1 && ci === 1) || (s === 2 && ci === 2) || (s === 3 && ci === 0);
      archedWindow(wx, sill, sill + 1.12, 0.8, lit);
    }
  }

  /* ---- brick frieze + projecting cornice, grey-blue pitched tile roof ---- */
  addBox(S.matte, BW + 0.12, 0.3, BD + 0.12, CX, WALL_TOP, CZ, brick);
  for (let j = 0; j < 22; j += 1) {
    addBox(S.matte, 0.03, 0.3, 0.04, X0 + 0.45 + j * 0.8, WALL_TOP, ZF + 0.07, brickJoint, { ao: false });
  }
  addBox(S.matte, BW + 0.44, 0.14, BD + 0.44, CX, WALL_TOP + 0.3, CZ, creamHi);
  addBox(S.matte, BW + 0.5, 0.05, BD + 0.5, CX, WALL_TOP + 0.31, CZ, '#d6ccb2', { ao: false });
  // Cornice corbel brackets under the eave on the front face.
  for (let j = 0; j < 11; j += 1) {
    addBox(S.matte, 0.16, 0.18, 0.34, X0 + 0.6 + j * 1.78, WALL_TOP + 0.02, ZF + 0.16, creamLo, { ao: false });
  }
  const eaveY = 14.52;
  const ridgeY = 16.45;
  // Front slope (gently sloped, overhanging 0.5 m past the front wall).
  addBoxC(S.matte, 19.2, 0.12, 4.5, CX, (eaveY + ridgeY) / 2 + 0.03, (ZF + 0.5 + CZ) / 2, roofTile, { rx: 0.4534 });
  // Back slope.
  addBoxC(S.matte, 19.2, 0.12, 4.3, CX, (eaveY + ridgeY) / 2 + 0.03, (CZ + ZB - 0.3) / 2, roofTile, { rx: -0.474 });
  // Standing tile ribs (筒瓦垄) along the front slope + cream eave fascia.
  const ribN = 36;
  for (let i = 0; i < ribN; i += 1) {
    const rx0 = X0 - 0.55 + (i * (BW + 1.1)) / (ribN - 1);
    addBoxC(S.matte, 0.075, 0.05, 4.44, rx0, (eaveY + ridgeY) / 2 + 0.1, (ZF + 0.5 + CZ) / 2, roofTileDk, { rx: 0.4534, ao: false });
    addBoxC(S.matte, 0.075, 0.05, 4.22, rx0, (eaveY + ridgeY) / 2 + 0.1, (CZ + ZB - 0.3) / 2, roofTileDk, { rx: -0.474, ao: false });
  }
  addBox(S.matte, 19.24, 0.12, 0.1, CX, eaveY - 0.12, ZF + 0.47, '#e3d8bf');
  // Ridge tiles + raised ridge bumps.
  addBox(S.matte, 19.26, 0.14, 0.34, CX, ridgeY - 0.06, CZ, roofTileDk);
  for (let k = 0; k < 13; k += 1) {
    addBox(S.matte, 0.24, 0.1, 0.38, X0 - 0.35 + k * 1.54, ridgeY + 0.06, CZ, roofTileDk, { ao: false });
  }
  // Gable-end infill triangles at both ends of the pitched roof (cream).
  addTri(S.matte, [X1 + 0.01, eaveY - 0.02, ZF + 0.3], [X1 + 0.01, eaveY - 0.02, ZB - 0.1], [X1 + 0.01, ridgeY - 0.26, CZ], creamLo);
  addTri(S.matte, [X0 - 0.01, eaveY - 0.02, ZB - 0.1], [X0 - 0.01, eaveY - 0.02, ZF + 0.3], [X0 - 0.01, ridgeY - 0.26, CZ], creamLo);

  /* ---- rooftop 好好学习 天天向上 motto board on short steel posts ---- */
  const mY = 15.78;
  const mZ = -23.66;
  // cream backing board + warm-brick frame rails
  addBox(S.matte, 6.5, 1.44, 0.12, CX, mY - 0.72, mZ, '#efe9d8');
  addBox(S.matte, 6.54, 0.07, 0.15, CX, mY + 0.71, mZ, brick, { ao: false });
  addBox(S.matte, 6.54, 0.07, 0.15, CX, mY - 0.78, mZ, brick, { ao: false });
  for (const bx of [CX - 3.25, CX + 3.25]) addBox(S.matte, 0.07, 1.44, 0.15, bx, mY - 0.72, mZ, brick, { ao: false });
  S.signPlane('schoolSlogan', 6.2, 1.34, CX, mY, mZ + 0.066);
  // steel stand-off posts dropping onto the roof slope
  for (const px of [CX - 2.1, CX, CX + 2.1]) {
    addBox(S.matte, 0.09, 0.36, 0.09, px, mY - 0.94, mZ - 0.1, '#6b7075', { ao: false });
  }
}

/* ---- Wave 12: school-gate security & roadside traffic hardware ---------- */

/**
 * 黄黑防冲撞拒马 — A-frame yellow/black anti-ramming steel barrier (2.3 m ×
 * 0.7 m × 1.22 m) grounded on `yBase` (apron top = 0.17). Alternating yellow
 * / black chevron slats between a yellow kick rail, black mid rail and black
 * top rail, on steel skid feet with amber reflectors on both faces.
 */
function addAntiRamBarrier(S: SceneLocal, cx: number, cz: number, yBase: number): void {
  const yel = '#e3b229';
  const blk = '#22252a';
  const steel = '#3a3e44';
  // Skid feet (across the barrier so it cannot tip).
  for (const fx of [-1.02, 1.02]) {
    addBox(S.matte, 0.16, 0.07, 0.72, cx + fx, yBase, cz, steel);
    addBox(S.matte, 0.18, 0.03, 0.1, cx + fx, yBase + 0.07, cz, '#565b61', { ao: false });
  }
  // A-frame end legs (side view): top meets at the rail line, feet land on
  // the two ends of each skid (rx = -s·0.295 slopes outward toward the base).
  for (const fx of [-1.02, 1.02]) {
    for (const s of [-1, 1]) {
      addBoxC(S.matte, 0.07, 1.12, 0.07, cx + fx, yBase + 0.6, cz + s * 0.165, yel, { rx: -s * 0.295 });
    }
  }
  // Rails: yellow kick rail, black mid rail, black top rail.
  addBox(S.matte, 2.24, 0.09, 0.095, cx, yBase + 0.22, cz, yel);
  addBox(S.matte, 2.24, 0.07, 0.075, cx, yBase + 0.66, cz, blk, { ao: false });
  addBox(S.matte, 2.3, 0.1, 0.1, cx, yBase + 1.13, cz, blk);
  // Diagonal yellow / black chevron slats between the rails (both faces).
  for (let k = -2; k <= 2; k += 1) {
    const sx = cx + k * 0.37;
    addBoxC(S.matte, 0.085, 0.5, 0.07, sx, yBase + 0.495, cz + 0.02, k % 2 === 0 ? yel : blk, { rz: 0.72 });
    addBoxC(S.matte, 0.085, 0.56, 0.07, sx, yBase + 0.925, cz - 0.02, k % 2 === 0 ? blk : yel, { rz: -0.72 });
    addBoxC(S.matte, 0.085, 0.5, 0.07, sx, yBase + 0.495, cz - 0.03, k % 2 === 0 ? yel : blk, { rz: 0.72 });
    addBoxC(S.matte, 0.085, 0.56, 0.07, sx, yBase + 0.925, cz + 0.03, k % 2 === 0 ? blk : yel, { rz: -0.72 });
  }
  // End posts with black caps + amber reflectors on both faces.
  for (const ex of [-1.07, 1.07]) {
    addBox(S.matte, 0.095, 1.17, 0.095, cx + ex, yBase + 0.05, cz, yel);
    addBox(S.matte, 0.13, 0.07, 0.13, cx + ex, yBase + 1.22, cz, blk);
  }
  for (const s of [-1, 1]) {
    for (const rx of [-0.86, 0.86]) {
      addBox(S.emissive, 0.1, 0.1, 0.02, cx + rx, yBase + 1.02, cz + s * 0.065, '#ff8a3a', { ao: false });
    }
  }
}

/**
 * Roadside school warning sign (前方学校 减速慢行 + triangular children-crossing
 * icon): galvanized steel post on the sidewalk (base y 0.15), square yellow
 * board facing local +X (toward eastbound traffic approaching from the west).
 * Canonical signPlane ry = +π/2 → upright, un-mirrored text.
 */
function addSchoolWarningSign(S: SceneLocal, x: number, z: number): void {
  const baseY = 0.15;
  addCyl(S.matte, 0.12, 0.13, 0.05, x, baseY, z, '#7d8388', { seg: 10 });
  addCyl(S.matte, 0.045, 0.05, 2.75, x, baseY + 0.05, z, '#8e9499', { seg: 10 });
  addCyl(S.matte, 0.058, 0.058, 0.08, x, baseY + 2.8, z, '#5c6166', { seg: 10, ao: false });
  // Board backing (slightly larger dark rim) + clamp brackets onto the post.
  addBox(S.matte, 0.04, 0.99, 0.99, x + 0.075, 2.13, z, '#4e5357');
  addBox(S.matte, 0.05, 0.08, 0.2, x + 0.05, 2.36, z, '#6c7176', { ao: false });
  addBox(S.matte, 0.05, 0.08, 0.2, x + 0.05, 2.82, z, '#6c7176', { ao: false });
  S.signPlane('schoolWarnSign', 0.94, 0.94, x + 0.098, 2.625, z, Math.PI / 2);
}

function buildSchoolGateScene(S: SceneLocal): void {
  /* ---- lane paving & gateway apron (butt-jointed at z = -0.1 so the two
   *      y = 0.17 slabs never overlap coplanar and z-fight) ---- */
  addPrism(S.matte, [[-4.3, -17.5], [4.3, -17.5], [4.3, -0.1], [-4.3, -0.1]], 0.06, 0.17, '#88867f', '#908d86');
  addPrism(S.matte, [[-7.2, -0.1], [7.2, -0.1], [7.2, 2.1], [-7.2, 2.1]], 0.08, 0.17, '#99968d', '#a29f96');
  addBox(S.matte, 7.4, 0.025, 0.08, 0, 0.16, 1.95, '#74716b', { ao: false });
  addBox(S.matte, 7.6, 0.07, 0.22, 0, 0.16, -0.05, '#6b6862', { ao: false }); // threshold drain strip

  /* ---- weathered white-tile gate pillars ---- */
  for (const sx of [-1, 1]) {
    const px = sx * 4.1;
    const pz = 0.35;
    addBox(S.matte, 1.14, 0.3, 1.14, px, 0.16, pz, '#8d8a82');
    addBox(S.matte, 1.04, 3.25, 1.04, px, 0.46, pz, '#d2cfc5');
    // Stone plinth + grime band at the base
    addBox(S.matte, 1.12, 0.22, 1.12, px, 0.16, pz, '#7f7c75');
    addBox(S.matte, 1.062, 0.52, 1.062, px, 0.46, pz, '#a9a69d', { ao: false });
    // Horizontal tile grout bands
    for (let b = 0; b < 7; b += 1) {
      addBox(S.matte, 1.05, 0.034, 1.05, px, 0.74 + b * 0.44, pz, '#b4b1a6', { ao: false });
    }
    // Vertical tile joints
    for (const cxx of [-0.34, 0, 0.34]) {
      addBox(S.matte, 0.03, 3.1, 1.056, px + cxx, 0.5, pz, '#c0bdb2', { ao: false });
    }
    // Vertical corner edge tiles
    addBox(S.matte, 0.075, 3.2, 1.05, px - 0.5, 0.48, pz, '#c3c0b5', { ao: false });
    addBox(S.matte, 0.075, 3.2, 1.05, px + 0.5, 0.48, pz, '#c3c0b5', { ao: false });
    // Stepped concrete cap
    addBox(S.matte, 1.36, 0.2, 1.36, px, 3.71, pz, '#a5a299');
    addBox(S.matte, 1.12, 0.16, 1.12, px, 3.91, pz, '#b4b1a8');
    // Warm wall lantern on the pillar front + marble name plaque (right pillar)
    addBox(S.matte, 0.06, 0.06, 0.2, px, 3.34, pz + 0.56, '#4e4a44', { ao: false });
    addCyl(S.matte, 0.1, 0.04, 0.1, px, 3.38, pz + 0.62, '#4e4a44', { seg: 8, ao: false });
    addSphere(S.emissive, 0.11, px, 3.42, pz + 0.66, '#ffe9bd', { ws: 9, hs: 6, ao: false });
    if (sx === 1) {
      addBox(S.matte, 0.98, 0.47, 0.03, px, 2.385, pz + 0.528, '#c9c3b2', { ao: false });
      S.signPlane('schoolPlaque', 0.88, 0.37, px, 2.62, pz + 0.546);
    }
  }

  /* ---- elevated red steel-frame signboard ---- */
  const boardY0 = 4.07;
  const boardH = 1.42;
  const boardYc = boardY0 + boardH / 2;
  const bz = 0.35;
  const red = '#b02622';
  const redDark = '#8d1c19';
  addBox(S.matte, 9.6, 0.16, 0.46, 0, boardY0 + boardH - 0.08, bz, red);
  addBox(S.matte, 9.6, 0.16, 0.46, 0, boardY0, bz, red);
  // Vertical steel posts trimmed to 0.22 m depth so they stay behind the sign
  // faces (the x = -1.58 post used to slice the `亭` glyph out of the board).
  for (const vx of [-4.72, -1.58, 1.58, 4.72]) {
    addBox(S.matte, 0.16, boardH, 0.22, vx, boardY0, bz, red);
  }
  addBox(S.matte, 9.92, 0.09, 0.62, 0, boardY0 + boardH + 0.08, bz, redDark);
  // White backing panels + sign faces sit fully proud of every post / rail:
  // backing at bz ± 0.21 (depth 0.16), sign planes at bz ± 0.30.
  addBox(S.matte, 9.36, boardH - 0.24, 0.16, 0, boardY0 + 0.12, bz + 0.21, '#e4dfd1');
  addBox(S.matte, 9.36, boardH - 0.24, 0.16, 0, boardY0 + 0.12, bz - 0.21, '#e4dfd1');
  S.signPlane('schoolSign', 9.1, 1.14, 0, boardYc, bz + 0.30);
  S.signPlane('schoolSign', 9.1, 1.14, 0, boardYc, bz - 0.30, Math.PI);
  // Diagonal red braces from pillars + short posts onto the board
  for (const sx of [-1, 1]) {
    addBoxC(S.matte, 0.66, 0.14, 0.46, sx * 3.55, boardY0 - 0.2, bz, redDark, { rz: sx * 0.62 });
    addBox(S.matte, 0.22, 0.52, 0.48, sx * 4.1, boardY0 + boardH - 0.3, bz, red);
  }
  // Little gooseneck sign floodlights sitting just above the board top rail
  for (const lx of [-3.0, 0, 3.0]) {
    addBox(S.matte, 0.06, 0.06, 0.24, lx, boardY0 + boardH - 0.10, bz + 0.34, '#4c4a46', { ao: false });
    addBox(S.emissive, 0.14, 0.03, 0.1, lx, boardY0 + boardH - 0.11, bz + 0.46, '#fff0d0', { ao: false });
  }

  /* ---- Wave 12: 校门红色 LED 滚动电子横幅 (red LED gate banner) ----
   * Dark steel LED cabinet seated on the sign-board top rail (y 5.68–6.46),
   * 8.6 m × 0.645 m red dot-matrix readout with a front quad (+Z, facing the
   * street) and an un-mirrored back quad (-Z, facing the yard). Canonical
   * upright UVs — text reads left→right from both faces. */
  {
    const ledH = 8.6 * (72 / 960); // 0.645
    const ledYc = 6.055; // spans y 5.73–6.38
    const ledZ = bz; // 0.35 — same plane as the school sign board frame
    addBox(S.matte, 8.92, 0.78, 0.28, 0, 5.68, ledZ, '#212429'); // LED cabinet
    addBox(S.matte, 9.0, 0.06, 0.34, 0, 6.44, ledZ, '#3a3d42'); // top cap
    addBox(S.matte, 9.0, 0.05, 0.34, 0, 5.64, ledZ, '#3a3d42', { ao: false }); // bottom lip
    for (const ex of [-4.46, 4.46]) {
      addBox(S.matte, 0.12, 0.84, 0.32, ex, 5.65, ledZ, '#2b2e33'); // end caps
    }
    for (const mx of [-2.4, 2.4]) {
      addBox(S.matte, 0.14, 0.12, 0.2, mx, 5.56, ledZ, '#32353a'); // mounting feet on the rail
    }
    S.signPlane('schoolLedBanner', 8.6, ledH, 0, ledYc, ledZ + 0.152);
    S.signPlane('schoolLedBanner', 8.6, ledH, 0, ledYc, ledZ - 0.152, Math.PI);
  }

  /* ---- flanking whitewashed school walls ---- */
  for (const sx of [-1, 1]) {
    const wx = sx * 7.8;
    addBox(S.matte, 6.3, 0.42, 0.4, wx, 0.16, 0, '#9b9890');
    addBox(S.matte, 6.3, 1.62, 0.36, wx, 0.58, 0, (x, y) => (y > 1.42 ? '#c4c0b4' : '#d6d2c7'));
    addBox(S.matte, 6.44, 0.15, 0.48, wx, 2.2, 0, '#97948c');
    for (const off of [-2.85, 2.85]) {
      addBox(S.matte, 0.5, 2.15, 0.48, wx + off, 0.16, 0, '#cfcbc0');
      addBox(S.matte, 0.62, 0.12, 0.56, wx + off, 2.31, 0, '#9a978e');
    }
    // Wall bulletin boards (lower band) with pinned notices
    for (const off of [-1.15, 1.15]) {
      const bx = wx + off;
      addBox(S.matte, 1.2, 0.66, 0.04, bx, 0.66, 0.19, '#a8acab', { ao: false });
      addBox(S.matte, 0.92, 0.44, 0.04, bx, 0.76, 0.205, '#7b8a86', { ao: false });
      const paperCols = ['#e8c84a', '#e7e2d4', '#c95a4a', '#d7e2ea'];
      for (let pp = 0; pp < 2; pp += 1) {
        addBox(S.matte, 0.28, 0.34, 0.02, bx - 0.2 + pp * 0.4, 0.8, 0.228, paperCols[(pp + (off > 0 ? 1 : 0) + (sx > 0 ? 2 : 0)) % paperCols.length]!, { ao: false });
      }
      addBox(S.matte, 0.84, 0.06, 0.02, bx, 1.18, 0.228, '#b53b33', { ao: false });
    }
    // Red-lettered school motto panel above the boards
    addBox(S.matte, 3.46, 0.74, 0.03, wx, 1.42, 0.196, '#d8d3c4', { ao: false });
    S.signPlane('schoolSlogan', 3.4, 0.735, wx, 1.785, 0.214);
    // Foundation hedge along the wall base
    addBox(S.matte, 4.4, 0.36, 0.42, sx * 7.6, 0.16, 0.56, '#3f6b3a', { ao: false });
    for (let h = 0; h < 7; h += 1) {
      addSphere(S.matte, 0.26, sx * (5.5 + h * 0.7), 0.54, 0.56, h % 2 === 0 ? '#477a40' : '#386236', { ws: 7, hs: 5, sy: 0.78, ao: false });
    }
  }

  /* ---- gate apron bollards, sliding track & yard flagpole ---- */
  addBox(S.gloss, 6.2, 0.04, 0.08, 0, 0.17, -0.25, '#6d7275', { ao: false });
  // Wave 12: 升降防撞柱 (hydraulic retractable anti-ramming bollards) —
  // recessed steel foundation flange with yellow hazard collar, stainless
  // hydraulic shaft with black/yellow reflective bands, red LED status ring
  // and a domed steel cap. Sits on the apron top (y 0.17); identical
  // footprint to the Wave 11 bollards so the collider rects are unchanged.
  for (const bx of [-2.7, 2.7]) {
    addCyl(S.matte, 0.15, 0.16, 0.04, bx, 0.17, 1.72, '#3a3e44', { seg: 12 }); // recessed foundation flange
    addCyl(S.matte, 0.16, 0.16, 0.016, bx, 0.21, 1.72, '#e3b229', { seg: 12, ao: false }); // hazard collar
    addCyl(S.gloss, 0.095, 0.1, 0.58, bx, 0.22, 1.72, '#b7bdc4', { seg: 12 }); // stainless hydraulic shaft
    addCyl(S.matte, 0.102, 0.102, 0.08, bx, 0.32, 1.72, '#e3b229', { seg: 12, ao: false }); // reflective band
    addCyl(S.matte, 0.102, 0.102, 0.085, bx, 0.47, 1.72, '#25272b', { seg: 12, ao: false }); // black band
    addCyl(S.matte, 0.102, 0.102, 0.08, bx, 0.62, 1.72, '#e3b229', { seg: 12, ao: false }); // reflective band
    addCyl(S.emissive, 0.1, 0.1, 0.035, bx, 0.79, 1.72, '#ff4b3a', { seg: 12, ao: false }); // LED status ring
    addSphere(S.gloss, 0.098, bx, 0.84, 1.72, '#c4c9d0', { ws: 10, hs: 6, sy: 0.45, ao: false }); // domed cap
    // Slim dark hydraulic seam grooves on the street face of the shaft.
    addBox(S.matte, 0.014, 0.46, 0.014, bx - 0.07, 0.25, 1.72 + 0.07, '#7a8087', { ao: false });
    addBox(S.matte, 0.014, 0.46, 0.014, bx + 0.07, 0.25, 1.72 + 0.07, '#7a8087', { ao: false });
    S.rect(bx - 0.12, 1.6, bx + 0.12, 1.84);
  }
  // Wave 12: 黄黑防冲撞拒马 — two A-frame anti-ramming steel barriers flanking
  // the gate apron between the bollards and the flanking walls (decorative;
  // collider count stays at exactly 280 segments / 70 rects).
  addAntiRamBarrier(S, 6.02, 1.45, 0.17);
  addAntiRamBarrier(S, -6.02, 1.45, 0.17);
  addBox(S.matte, 0.56, 0.34, 0.56, 0.0, 0.16, -6.4, '#afa99c');
  addBox(S.matte, 0.42, 0.12, 0.42, 0.0, 0.5, -6.4, '#c9c3b4', { ao: false });
  addCyl(S.matte, 0.04, 0.06, 8.3, 0.0, 0.6, -6.4, '#b8bcc0', { seg: 8 });
  addSphere(S.matte, 0.09, 0.0, 8.98, -6.4, '#d9b13b', { ws: 8, hs: 6, ao: false });
  // Wave 11: 5-star national flag — 4 gently waving red strips with a gold
  // star cluster in the hoist canton (facing +Z toward the road).
  {
    const fx0 = 0.07;
    const fx1 = 1.82;
    const fsegs = 4;
    const flagPt = (fx: number, top: boolean): Vec3 => {
      const u = (fx - fx0) / (fx1 - fx0);
      const z = -6.4 + 0.1 * Math.sin(u * Math.PI * 1.35);
      const yTop = 8.95 - 0.07 * u;
      const yBot = 7.76 + 0.05 * u;
      return [fx, top ? yTop : yBot, z];
    };
    for (let i = 0; i < fsegs; i += 1) {
      const xa = fx0 + ((fx1 - fx0) * i) / fsegs;
      const xb = fx0 + ((fx1 - fx0) * (i + 1)) / fsegs;
      const bl = flagPt(xa, false);
      const br = flagPt(xb, false);
      const tr = flagPt(xb, true);
      const tl = flagPt(xa, true);
      const col = i % 2 === 0 ? '#c62a26' : '#b92420';
      addTri(S.matte, bl, br, tr, col);
      addTri(S.matte, bl, tr, tl, col);
    }
    const star = (sx: number, sy: number, r: number): void => {
      addBoxC(S.matte, r, r, 0.02, sx, sy, -6.318, '#f2d34a', { rz: Math.PI / 4, ao: false });
    };
    star(fx0 + 0.33, 8.58, 0.2);
    star(fx0 + 0.62, 8.8, 0.085);
    star(fx0 + 0.74, 8.66, 0.085);
    star(fx0 + 0.74, 8.48, 0.085);
    star(fx0 + 0.62, 8.34, 0.085);
  }
  S.rect(-0.32, -6.72, 0.32, -6.08);

  /* ---- folded sliding metal gate parked inside ---- */
  const gateZ = -0.25;
  for (let p = 0; p < 3; p += 1) {
    const gx = 1.7 + p * 0.52;
    for (let v = 0; v < 5; v += 1) {
      addBox(S.gloss, 0.045, 1.95, 0.045, gx + (v - 2) * 0.09, 0.17, gateZ, '#4c5a54', { ao: false });
    }
    for (const ry of [0.2, 1.12, 2.05]) {
      addBox(S.gloss, 0.5, 0.06, 0.05, gx, ry, gateZ, '#3c4742', { ao: false });
    }
  }

  /* ---- Wave 12: 值班保安亭 / 校园警务室 (security guard kiosk) ----
   * Same footprint inside the existing collider rect (-6.9,-2.4)-(-5.1,-0.6):
   * brick plinth, white upper walls with a police-blue dado + reflective waist
   * stripe and blue-white corner trims, police-blue roof fascia carrying
   * 校园警务室 lightbox signs on the street (+Z) and camera-side (+X) faces,
   * white roof slab, red/blue roof patrol light bar, camera & wall lamp. ---- */
  {
    const bx0 = -6.0;
    const bz0 = -1.5;
    // Brick plinth + body (blue dado below y 1.12, cool white above).
    addBox(S.matte, 1.8, 0.38, 1.7, bx0, 0.16, bz0, '#9d9a92');
    addBox(S.matte, 1.7, 2.46, 1.6, bx0, 0.16, bz0, (x, y) => (y < 1.12 ? '#24509c' : '#e2e4e7'));
    // Reflective white waist stripe + slim blue pinstripe.
    addBox(S.matte, 1.74, 0.06, 1.64, bx0, 1.12, bz0, '#eef0f2', { ao: false });
    addBox(S.matte, 1.75, 0.035, 1.65, bx0, 1.24, bz0, '#1f4f9c', { ao: false });
    // Blue-white corner trims (police patrol livery).
    for (const cx of [-0.83, 0.83]) {
      for (const cz of [-0.78, 0.78]) {
        addBox(S.matte, 0.07, 2.2, 0.07, bx0 + cx, 0.18, bz0 + cz, '#eef0f2', { ao: false });
      }
    }
    // Police-blue roof fascia band + white pinstripe along its base.
    addBox(S.matte, 1.86, 0.44, 1.76, bx0, 2.36, bz0, '#1c4b96');
    addBox(S.matte, 1.88, 0.04, 1.78, bx0, 2.36, bz0, '#eef0f2', { ao: false });
    // White roof slab + coping.
    addBox(S.matte, 2.0, 0.14, 1.9, bx0, 2.8, bz0, '#dfe1e4');
    addBox(S.matte, 1.92, 0.06, 1.82, bx0, 2.94, bz0, '#c3c7cc', { ao: false });
    // Roof patrol light bar: red + blue emissive lamps on a dark base.
    addBox(S.matte, 0.86, 0.07, 0.2, bx0, 3.0, bz0 + 0.25, '#26282c', { ao: false });
    addBox(S.emissive, 0.34, 0.14, 0.16, bx0 - 0.22, 3.07, bz0 + 0.25, '#ff3f33', { ao: false });
    addBox(S.emissive, 0.34, 0.14, 0.16, bx0 + 0.22, 3.07, bz0 + 0.25, '#2f7dff', { ao: false });
    addBox(S.matte, 0.06, 0.12, 0.14, bx0, 3.085, bz0 + 0.25, '#d9dde2', { ao: false });
    // Front window (glass + pale frames + projecting sill).
    addBox(S.gloss, 1.1, 0.78, 0.05, bx0, 1.5, -0.68, '#2a3a46', { ao: false });
    addBox(S.matte, 1.24, 0.08, 0.08, bx0, 2.26, -0.68, '#e3e5e8', { ao: false });
    addBox(S.matte, 1.24, 0.08, 0.08, bx0, 1.44, -0.68, '#e3e5e8', { ao: false });
    addBox(S.matte, 0.08, 0.86, 0.08, bx0 - 0.6, 1.46, -0.68, '#e3e5e8', { ao: false });
    addBox(S.matte, 0.08, 0.86, 0.08, bx0 + 0.6, 1.46, -0.68, '#e3e5e8', { ao: false });
    addBox(S.matte, 1.3, 0.06, 0.14, bx0, 1.4, -0.6, '#e3e5e8', { ao: false });
    // 校园警务室 lightbox signs: street (+Z) and camera-side (+X) fascia.
    addBoxC(S.matte, 1.56, 0.42, 0.05, bx0, 2.58, -0.6, '#143566', { ao: false });
    S.signPlane('policePost', 1.44, 0.36, bx0, 2.58, -0.565);
    addBoxC(S.matte, 0.05, 0.42, 1.56, -5.05, 2.58, bz0, '#143566', { ao: false });
    S.signPlane('policePost', 1.44, 0.36, -5.014, 2.58, bz0, Math.PI / 2);
    // Wall lamp under the sign + CCTV camera beside it.
    addBox(S.matte, 0.1, 0.08, 0.24, -6.62, 2.2, -0.68, '#4e4a44', { ao: false });
    addSphere(S.emissive, 0.1, -6.62, 2.2, -0.58, '#ffeac0', { ws: 8, hs: 6, ao: false });
    addBox(S.matte, 0.16, 0.24, 0.16, -5.19, 2.28, -0.56, '#dcdad4', { ao: false });
    addBox(S.gloss, 0.08, 0.08, 0.04, -5.19, 2.42, -0.46, '#242b31', { ao: false });
  }

  /* ---- freestanding notice board inside the gate (left of the lane) ---- */
  addBox(S.matte, 0.09, 1.9, 0.09, -3.75, 0.17, -1.15, '#5d6064');
  addBox(S.matte, 0.09, 1.9, 0.09, -2.15, 0.17, -1.15, '#5d6064');
  addBox(S.matte, 1.9, 1.1, 0.08, -2.95, 1.0, -1.15, '#2f4a66');
  addBox(S.matte, 1.72, 0.92, 0.04, -2.95, 1.09, -1.1, '#d9d6cc', { ao: false });
  for (let k = 0; k < 4; k += 1) {
    addBox(S.matte, 0.32, 0.4, 0.02, -3.56 + k * 0.41, 1.16, -1.075, ['#c95a4a', '#e8c84a', '#7ba6c9', '#d7e2ea'][k]!, { ao: false });
  }
  S.rect(-3.95, -1.28, -1.95, -1.02);

  /* ---- two-storey white-tile teaching wing set back behind the gate ---- */
  const wgx = 4.5;
  const wgz = -13.75;
  const wgw = 12.0;
  const wgd = 6.5;
  const wgh = 7.0;
  addBox(S.matte, wgw, wgh, wgd, wgx, 0.16, wgz, (x, y) => (y < 1.1 ? '#b6b3aa' : '#d9d5c9'));
  addBox(S.matte, wgw + 0.16, 0.26, wgd + 0.16, wgx, 3.82, wgz, '#b9b5aa'); // floor band
  addBox(S.matte, wgw + 0.24, 0.42, wgd + 0.24, wgx, wgh + 0.16, wgz, '#c6c2b7'); // parapet
  addBox(S.matte, wgw + 0.4, 0.12, wgd + 0.4, wgx, wgh + 0.58, wgz, '#97958d'); // coping
  // Vertical tile pilasters
  for (const px of [-1.4, 0.9, 3.2, 5.5, 7.8, 10.2]) {
    addBox(S.matte, 0.28, wgh, 0.12, wgx + (px - 4.5), 0.16, wgz + wgd / 2 + 0.04, '#cfcbc0', { ao: false });
  }
  const wzFront = wgz + wgd / 2; // -10.5
  for (const wx of [0.2, 2.8, 5.4, 8.0]) {
    // Upper windows
    addBox(S.matte, 1.7, 1.42, 0.06, wx, 5.02, wzFront + 0.03, '#e6e3da', { ao: false });
    addBox(S.gloss, 1.48, 1.2, 0.05, wx, 5.13, wzFront + 0.06, '#2b3c49', { ao: false });
    addBox(S.matte, 0.06, 1.2, 0.03, wx, 5.13, wzFront + 0.095, '#e6e3da', { ao: false });
    // Lower windows
    addBox(S.matte, 1.7, 1.42, 0.06, wx, 1.62, wzFront + 0.03, '#e6e3da', { ao: false });
    addBox(S.gloss, 1.48, 1.2, 0.05, wx, 1.73, wzFront + 0.06, '#2b3c49', { ao: false });
    addBox(S.matte, 0.06, 1.2, 0.03, wx, 1.73, wzFront + 0.095, '#e6e3da', { ao: false });
    // Security grille bars on upper windows
    for (let gb = -2; gb <= 2; gb += 1) {
      addBox(S.matte, 0.03, 1.2, 0.03, wx + gb * 0.3, 5.13, wzFront + 0.11, '#b9bcc0', { ao: false });
    }
  }
  // Evening classroom glow: a few lit windows with drawn curtains
  for (const wx of [2.8, 8.0]) {
    addBox(S.emissive, 1.3, 1.02, 0.02, wx, 5.22, wzFront + 0.09, '#ffe6b4', { ao: false });
    addBox(S.matte, 0.28, 1.06, 0.025, wx - 0.6, 5.2, wzFront + 0.096, '#c9b58a', { ao: false });
    addBox(S.matte, 0.28, 1.06, 0.025, wx + 0.6, 5.2, wzFront + 0.096, '#c9b58a', { ao: false });
  }
  addBox(S.emissive, 1.3, 1.02, 0.02, 5.4, 1.82, wzFront + 0.09, '#ffe6b4', { ao: false });
  addBox(S.matte, 0.28, 1.06, 0.025, 4.8, 1.8, wzFront + 0.096, '#c9b58a', { ao: false });
  addBox(S.matte, 0.28, 1.06, 0.025, 6.0, 1.8, wzFront + 0.096, '#c9b58a', { ao: false });
  // School motto on the teaching wing between the floors (mounted on a slim backing plate)
  addBox(S.matte, 2.62, 0.6, 0.1, 5.6, 4.26, wzFront + 0.05, '#e7e2d4', { ao: false });
  S.signPlane('schoolSlogan', 2.5, 0.54, 5.6, 4.56, wzFront + 0.12);
  // AC units under two upper windows
  for (const ax of [3.0, 8.2]) {
    addBox(S.matte, 0.78, 0.52, 0.34, ax, 4.06, wzFront + 0.2, '#e4e2dc');
    addBox(S.matte, 0.62, 0.08, 0.02, ax, 4.37, wzFront + 0.38, '#70757a', { ao: false });
  }
  // Rooftop water tank
  addCyl(S.matte, 0.6, 0.6, 1.0, 8.6, wgh + 0.7, -14.6, '#9aa0a4', { seg: 12 });

  /* ---- west gable end of the teaching wing (local +X face at x = 10.5 →
   *      world ≈ (450.7, 0.16–7.7, 645.5–652), the blank pale slab seen from
   *      鱼新一路 west of the school in Shot 17): warm brick dado + brick
   *      stringcourse, two storeys of recessed dark-glazed casement windows
   *      with pale projecting sills / lintels / jambs and mullions, an AC
   *      condenser, and a stepped dentil cornice + projecting parapet coping.
   *      Uses only the existing matte / gloss / emissive buckets. ---- */
  {
    const gx = wgx + wgw / 2; // 10.5 — the +X gable face
    const gz0 = wgz - wgd / 2; // -17.0
    const gz1 = wgz + wgd / 2; // -10.5
    const gcz = wgz; // -13.75
    const glen = gz1 - gz0; // 6.5
    // Stone plinth + warm brick dado with staggered mortar joints.
    addBox(S.matte, 0.1, 0.36, glen, gx + 0.05, 0.16, gcz, '#8f8577');
    addBox(S.matte, 0.06, 0.66, glen, gx + 0.03, 0.52, gcz, '#a4664c');
    addBox(S.matte, 0.075, 0.026, glen, gx + 0.0375, 0.83, gcz, '#7a4a36', { ao: false });
    for (let j = 0; j < 14; j += 1) {
      const jz = gz0 + 0.3 + j * 0.5;
      if (jz > gz1 - 0.16) break;
      addBox(S.matte, 0.07, 0.29, 0.028, gx + 0.035, 0.54, jz, '#7d4a36', { ao: false });
      if (jz + 0.25 < gz1 - 0.14) {
        addBox(S.matte, 0.07, 0.29, 0.028, gx + 0.035, 0.86, jz + 0.25, '#7d4a36', { ao: false });
      }
    }
    // Pale stringcourse cap above the brick dado (y 1.18–1.44).
    addBox(S.matte, 0.11, 0.2, glen + 0.04, gx + 0.055, 1.18, gcz, '#d7cdb8');
    addBox(S.matte, 0.15, 0.06, glen + 0.1, gx + 0.075, 1.38, gcz, '#c3b9a4', { ao: false });
    // Warm brick stringcourse tucked under the existing mid-floor band.
    addBox(S.matte, 0.06, 0.2, glen, gx + 0.03, 3.62, gcz, '#a4664c');
    addBox(S.matte, 0.075, 0.024, glen, gx + 0.0375, 3.71, gcz, '#7a4a36', { ao: false });

    // Recessed dark-glazed casement window: projecting pale sill / lintel /
    // jambs, centre mullion + mid rail + transom rail, glass recessed behind.
    const addCasement = (cz: number, wy0: number, ww: number, wh: number, lit: boolean): void => {
      // Reveal shadow + recessed dark-tinted glass.
      addBox(S.matte, 0.02, wh, ww, gx + 0.01, wy0, cz, '#5d5a53', { ao: false });
      addBox(S.gloss, 0.03, wh - 0.04, ww - 0.04, gx + 0.02, wy0 + 0.02, cz, '#2b3c49', { ao: false });
      if (lit) {
        // Warm classroom glow behind the glass, framed by drawn curtains.
        addBox(S.emissive, 0.012, wh - 0.26, ww - 0.24, gx + 0.038, wy0 + 0.13, cz, '#ffe6b4', { ao: false });
        addBox(S.matte, 0.014, wh - 0.22, 0.24, gx + 0.04, wy0 + 0.11, cz - ww / 2 + 0.22, '#c9b58a', { ao: false });
        addBox(S.matte, 0.014, wh - 0.22, 0.2, gx + 0.04, wy0 + 0.11, cz + ww / 2 - 0.2, '#c9b58a', { ao: false });
      }
      // Pale projecting surround.
      addBox(S.matte, 0.22, 0.14, ww + 0.52, gx + 0.11, wy0 - 0.16, cz, '#d9d5c9'); // sill
      addBox(S.matte, 0.16, 0.14, ww + 0.4, gx + 0.08, wy0 + wh, cz, '#e6e3da', { ao: false }); // lintel
      addBox(S.matte, 0.14, wh, 0.16, gx + 0.07, wy0, cz - ww / 2 - 0.08, '#e6e3da'); // jambs
      addBox(S.matte, 0.14, wh, 0.16, gx + 0.07, wy0, cz + ww / 2 + 0.08, '#e6e3da');
      // Casement mullions: centre stile, mid rail, transom rail.
      addBox(S.matte, 0.07, wh, 0.11, gx + 0.055, wy0, cz, '#e6e3da', { ao: false });
      addBox(S.matte, 0.065, 0.085, ww, gx + 0.052, wy0 + wh * 0.38, cz, '#e6e3da', { ao: false });
      const transomY = wy0 + wh * 0.7;
      addBox(S.matte, 0.065, 0.085, ww, gx + 0.052, transomY, cz, '#e6e3da', { ao: false });
      // Sash perimeter rails so each leaf reads as a casement.
      addBox(S.matte, 0.055, 0.06, ww - 0.04, gx + 0.047, wy0 + 0.03, cz, '#e6e3da', { ao: false });
      addBox(S.matte, 0.055, 0.06, ww - 0.04, gx + 0.047, transomY + 0.09, cz, '#e6e3da', { ao: false });
    };
    for (const cz of [-12.35, -15.15]) {
      addCasement(cz, 5.02, 1.76, 1.42, cz < -14); // upper storey (right bay lit warmly)
      addCasement(cz, 1.62, 1.76, 1.42, false); // lower storey
    }
    // Wall-mounted AC condenser under the right-hand upper window.
    addBox(S.matte, 0.3, 0.52, 0.78, gx + 0.19, 4.24, -15.15, '#e4e2dc');
    addBox(S.matte, 0.02, 0.08, 0.62, gx + 0.35, 4.56, -15.15, '#70757a', { ao: false });
    addBox(S.matte, 0.02, 0.22, 0.07, gx + 0.35, 4.3, -15.15, '#9aa0a4', { ao: false });

    // Stepped roofline cornice: dentil row → bed mould → projecting cornice →
    // brick parapet frieze → projecting tile coping lip + ridge.
    for (let dz = gz0 + 0.3; dz <= gz1 - 0.22; dz += 0.44) {
      addBox(S.matte, 0.15, 0.1, 0.2, gx + 0.075, 6.8, dz, '#ded9cc');
    }
    addBox(S.matte, 0.18, 0.1, glen + 0.06, gx + 0.09, 6.9, gcz, '#cfcbc0');
    addBox(S.matte, 0.28, 0.2, glen + 0.2, gx + 0.14, 7.0, gcz, '#bdb8ab');
    addBox(S.matte, 0.06, 0.26, glen - 0.24, gx + 0.15, 7.24, gcz, '#a4664c', { ao: false });
    addBox(S.matte, 0.07, 0.024, glen - 0.24, gx + 0.155, 7.36, gcz, '#7a4a36', { ao: false });
    addBox(S.matte, 0.2, 0.1, glen + 0.5, gx + 0.16, 7.6, gcz, '#a09e96');
    addBox(S.matte, 0.14, 0.06, glen + 0.58, gx + 0.13, 7.7, gcz, '#7f7d76', { ao: false });
  }

  /* ---- Wave 11: 4-storey cream-and-brick teaching building behind the gate ---- */
  addSchoolTeachingBlock(S);

  /* ---- Wave 12: roadside school warning sign on the south sidewalk ---- */
  // 0.6 m inside the 鱼新一路 curb (local z 8.2), facing +X (west) so eastbound
  // traffic approaching the school reads it head-on. Decorative, no collider.
  addSchoolWarningSign(S, 8.6, 8.2);

  /* ---- colliders ---- */
  S.rect(-4.72, -0.27, -3.48, 0.97);
  S.rect(3.48, -0.27, 4.72, 0.97);
  S.rect(-10.95, -0.3, -4.65, 0.3);
  S.rect(4.65, -0.3, 10.95, 0.3);
  S.rect(-6.9, -2.4, -5.1, -0.6);
  S.rect(-1.6, -17.1, 10.6, -10.05);
}

/* -------------------------------------------------------------------------- */
/* Organic leaf-card foliage (school-annex courtyard beds / shrubs / vines)    */
/* -------------------------------------------------------------------------- */

/** One vertex-shaded leaf-fan card (double-sided, no sphere blobs). */
function addFoliageCard(
  S: SceneLocal,
  cx: number,
  baseY: number,
  cz: number,
  width: number,
  height: number,
  yaw: number,
  lean: number,
  hex: string,
): void {
  const col = new THREE.Color(hex);
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  // Leaf-fan silhouette: narrow root, broad shoulders, soft pointed tip.
  const fan: Array<[number, number]> = [
    [-0.14 * width, 0],
    [0.14 * width, 0],
    [0.46 * width, 0.34 * height],
    [0.36 * width, 0.74 * height],
    [0, height],
    [-0.36 * width, 0.74 * height],
    [-0.46 * width, 0.34 * height],
  ];
  const point = (u: number, v: number): [number, number, number] => {
    const uu = u + (v / height) * lean * height;
    return [cx + uu * cosY, baseY + v, cz + uu * sinY];
  };
  const root = point(0, 0);
  const pos: number[] = [];
  for (let i = 0; i < fan.length; i += 1) {
    const a = fan[i]!;
    const b = fan[(i + 1) % fan.length]!;
    const pa = point(a[0], a[1]);
    const pb = point(b[0], b[1]);
    pos.push(...root, ...pa, ...pb);
    pos.push(...root, ...pb, ...pa);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  S.matte.push(
    geo,
    (x, y) => {
      const t = clamp((y - baseY) / Math.max(height, 1e-3), 0, 1);
      const k = 0.66 + 0.5 * t;
      return new THREE.Color(col.r * k, col.g * k, col.b * k);
    },
    { ao: false },
  );
}

/**
 * Low organic foliage clump: crossed leaf-fan cards scattered over a footprint.
 * Deterministic (seeded) so the merged micro-scene geometry is stable.
 */
function addFoliageClump(
  S: SceneLocal,
  cx: number,
  cz: number,
  baseY: number,
  spread: number,
  cardCount: number,
  cardW: number,
  cardH: number,
  palette: string[],
  seed: number,
): void {
  let state = seed >>> 0;
  const rnd = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < cardCount; i += 1) {
    const ang = rnd() * Math.PI * 2;
    const dist = Math.sqrt(rnd()) * spread;
    const px = cx + Math.cos(ang) * dist;
    const pz = cz + Math.sin(ang) * dist;
    const w = cardW * (0.75 + rnd() * 0.5);
    const h = cardH * (0.62 + rnd() * 0.62);
    const yaw = rnd() * Math.PI;
    const lean = (rnd() - 0.5) * 0.7;
    const col = palette[Math.floor(rnd() * palette.length)] ?? palette[0]!;
    addFoliageCard(S, px, baseY, pz, w, h, yaw, lean, col);
    if (rnd() < 0.72) {
      addFoliageCard(S, px + (rnd() - 0.5) * 0.12, baseY, pz + (rnd() - 0.5) * 0.12, w * 0.9, h * 0.92, yaw + Math.PI / 2, -lean, col);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Scene 2b — 建设小学东侧附属院落 (school-annex courtyard garden, Shot 18)      */
/* -------------------------------------------------------------------------- */

/**
 * Walled school-annex courtyard garden filling the open lot directly east of
 * 谷亭镇建设小学 (south of the street-front shop-house at 478.6–516, 634.8–644,
 * west of the old-town house at 500.6–525.8, 645.6–657.9). Local frame matches
 * the school gate (yaw = schoolYaw, +Z faces 鱼新一路): x ∈ [-16.4, 1.9] runs
 * east→west, z ∈ [-22.6, -11.3] runs north→south. The back (south) wall, its
 * brick gatehouse, a lattice window, the timber pergola, noticeboard and leafy
 * card shrubs all rise into the Shot 18 band above the school wall.
 * Strictly NO sphere-cluster trees; the Slot-4 leaf-card tree at world
 * (494.2, 659.6) (= annex local ≈ (-11.7, -27.4)) stays ≥ 4 m behind the rear
 * wall, and no geometry reaches past z = -22.9.
 */
function buildSchoolAnnexCourtyard(S: SceneLocal): void {
  const X0 = -16.4;
  const X1 = 1.9;
  const Z0 = -22.6;
  const Z1 = -11.3;
  const T = 0.26;
  const G = 0.16; // paved ground top
  const WALL_H = 1.78; // wall body above ground → coping ridge top ≈ 2.12
  const brick = '#a4664c';
  const brickJoint = '#7d4a36';
  const plaster = '#d9cdb4';
  const greyBrick = '#8c8e8f';
  const mortar = '#5c5d5c';
  const tile = '#5e5a54';
  const tileDark = '#46433e';
  const granite = '#98958d';
  const foliageBed = ['#3f6b3a', '#4f7f45', '#5c8f4c', '#37603a', '#6a9a52', '#7fa35a'];
  const foliageDeep = ['#345e37', '#3f6b3a', '#2f5533', '#4a7741', '#5a8647'];
  const vine = ['#497a3f', '#5c8f4c', '#3d6a38', '#6a9a52', '#79a85a'];

  type WallAxis = 'x' | 'z';
  /** Box laid along a wall axis: `fixed` is the wall centreline, `across` offsets the box across it. */
  const addRun = (
    axis: WallAxis,
    fixed: number,
    a0: number,
    a1: number,
    yBottom: number,
    h: number,
    depth: number,
    across: number,
    color: string,
    ao = true,
  ): void => {
    const len = a1 - a0;
    if (len <= 0.02) return;
    const mid = (a0 + a1) / 2;
    const c = fixed + across;
    if (axis === 'x') addBox(S.matte, len, h, depth, mid, yBottom, c, color, { ao });
    else addBox(S.matte, depth, h, len, c, yBottom, mid, color, { ao });
  };

  /** Layered low courtyard wall: stone plinth → warm brick → plaster → grey-brick band → grey-tile coping. */
  const wallRun = (axis: WallAxis, fixed: number, a0: number, a1: number): void => {
    const len = a1 - a0;
    if (len <= 0.05) return;
    // Stone plinth (slightly proud) + warm brick wainscot.
    addRun(axis, fixed, a0, a1, G, 0.34, T + 0.09, 0, '#8c877d');
    addRun(axis, fixed, a0, a1, G + 0.34, 0.42, T + 0.03, 0, brick);
    const joints = Math.max(1, Math.round(len / 0.56));
    for (let j = 1; j < joints; j += 1) {
      const jp = a0 + (len * j) / joints;
      if (axis === 'x') addBox(S.matte, 0.026, 0.42, T + 0.045, jp, G + 0.34, fixed, brickJoint, { ao: false });
      else addBox(S.matte, T + 0.045, 0.42, 0.026, fixed, G + 0.34, jp, brickJoint, { ao: false });
    }
    // Mortar bed + plaster body.
    addRun(axis, fixed, a0, a1, G + 0.76, 0.03, T + 0.045, 0, '#7a4a36', false);
    addRun(axis, fixed, a0, a1, G + 0.79, WALL_H - 0.79 - 0.34, T, 0, plaster);
    // Grey-brick band + mortar bed + upper grey-brick course.
    addRun(axis, fixed, a0, a1, G + WALL_H - 0.34, 0.17, T + 0.07, 0, greyBrick);
    addRun(axis, fixed, a0, a1, G + WALL_H - 0.17, 0.04, T + 0.085, 0, mortar, false);
    addRun(axis, fixed, a0, a1, G + WALL_H - 0.13, 0.13, T + 0.05, 0, greyBrick);
    // Overhanging grey-tile coping + raised ridge.
    addRun(axis, fixed, a0, a1, G + WALL_H, 0.11, T + 0.2, 0, tile);
    addRun(axis, fixed, a0, a1, G + WALL_H + 0.11, 0.07, 0.16, 0, tileDark, false);
  };

  /** Applied lattice window on a wall run (timber frame + bars + dark glass, proud of both faces). */
  const wallWindow = (axis: WallAxis, fixed: number, center: number, width: number): void => {
    const glassD = T + 0.08;
    const frameD = T + 0.12;
    const y0 = 1.12;
    const h = 0.72;
    if (axis === 'x') {
      addBox(S.gloss, width - 0.16, h - 0.04, glassD, center, y0 + 0.02, fixed, '#22303a', { ao: false });
      addBox(S.matte, width, 0.09, frameD, center, y0 - 0.09, fixed, '#5c4630');
      addBox(S.matte, width, 0.09, frameD, center, y0 + h, fixed, '#5c4630');
      for (const dx of [-width / 2 + 0.045, 0, width / 2 - 0.045]) {
        addBox(S.matte, 0.09, h, frameD, center + dx, y0, fixed, '#5c4630');
      }
      for (const bx of [-0.28, 0, 0.28]) {
        if (Math.abs(bx) > width / 2 - 0.14) continue;
        addBox(S.matte, 0.034, h - 0.06, T + 0.1, center + bx, y0 + 0.03, fixed, '#6e5a40', { ao: false });
      }
      for (const by of [0.24, 0.48]) {
        addBox(S.matte, width - 0.14, 0.034, T + 0.1, center, y0 + by, fixed, '#6e5a40', { ao: false });
      }
      addBox(S.matte, width + 0.22, 0.09, T + 0.18, center, y0 - 0.19, fixed, granite, { ao: false });
      addBox(S.matte, width + 0.22, 0.1, T + 0.14, center, y0 + h + 0.09, fixed, '#8d8a84', { ao: false });
    } else {
      addBox(S.gloss, glassD, h - 0.04, width - 0.16, fixed, y0 + 0.02, center, '#22303a', { ao: false });
      addBox(S.matte, frameD, 0.09, width, fixed, y0 - 0.09, center, '#5c4630');
      addBox(S.matte, frameD, 0.09, width, fixed, y0 + h, center, '#5c4630');
      for (const dz of [-width / 2 + 0.045, 0, width / 2 - 0.045]) {
        addBox(S.matte, frameD, h, 0.09, fixed, y0, center + dz, '#5c4630');
      }
      for (const bz of [-0.26, 0, 0.26]) {
        if (Math.abs(bz) > width / 2 - 0.14) continue;
        addBox(S.matte, T + 0.1, h - 0.06, 0.034, fixed, y0 + 0.03, center + bz, '#6e5a40', { ao: false });
      }
      for (const by of [0.24, 0.48]) {
        addBox(S.matte, T + 0.1, 0.034, width - 0.14, fixed, y0 + by, center, '#6e5a40', { ao: false });
      }
      addBox(S.matte, T + 0.18, 0.09, width + 0.22, fixed, y0 - 0.19, center, granite, { ao: false });
      addBox(S.matte, T + 0.14, 0.1, width + 0.22, fixed, y0 + h + 0.09, center, '#8d8a84', { ao: false });
    }
  };

  /* ---- paved courtyard slab + joint grid ---- */
  addPrism(
    S.matte,
    [
      [X0, Z0],
      [X1, Z0],
      [X1, Z1],
      [X0, Z1],
    ],
    0.06,
    G,
    '#8b8374',
    '#a89e8a',
  );
  for (const jx of [-14.2, -12.9, -10.4, -8.0, -5.2, -2.4, -0.4]) {
    addBox(S.matte, 0.035, 0.01, 10.5, jx, G, -16.9, '#8f8676', { ao: false });
  }
  for (const jz of [-21.2, -19.2, -16.8, -14.4, -12.9]) {
    addBox(S.matte, 17.8, 0.01, 0.035, -7.25, G, jz, '#8f8676', { ao: false });
  }

  /* ---- outer courtyard walls (front hidden behind the shop-house; the west wall faces Shot 18) ---- */
  wallRun('x', Z1, X0 + T / 2, X1 - T / 2);
  wallRun('z', X0, Z0 + T / 2, Z1 - T / 2);

  /* ---- west wall (local x = X1, the camera-facing side): gate at z -17.0 + two lattice windows ---- */
  const gateZ = -17.0;
  const gateHalf = 0.75;
  wallRun('z', X1, Z0 + T / 2, gateZ - gateHalf - 0.3);
  wallRun('z', X1, gateZ + gateHalf + 0.3, Z1 - T / 2);
  wallWindow('z', X1, -13.6, 1.1);
  wallWindow('z', X1, -19.2, 1.0);

  /* ---- back (south) wall: continuous, lattice window centred at lx -8.35 ---- */
  wallRun('x', Z0, X0 + T / 2, X1 - T / 2);
  wallWindow('x', Z0, -8.35, 1.3);
  // East-wall lattice window (hidden side, kept for completeness).
  wallWindow('z', X0, -20.9, 1.0);
  // Corner grey-brick piers with stone caps at the visible rear corners.
  for (const [px, pz] of [[X0, Z0], [X1, Z0]] as Array<[number, number]>) {
    addBox(S.matte, 0.38, WALL_H + 0.06, 0.38, px, G, pz, greyBrick);
    addBox(S.matte, 0.46, 0.1, 0.46, px, G + WALL_H + 0.06, pz, '#7f8183', { ao: false });
    addBox(S.matte, 0.5, 0.07, 0.5, px, G + WALL_H + 0.16, pz, tileDark, { ao: false });
  }

  /* ---- gated entrance in the west wall: brick piers, painted timber leaves, grey-tile gatehouse roof ---- */
  for (const sz of [-1, 1]) {
    const pz = gateZ + sz * (gateHalf + 0.16);
    addBox(S.matte, 0.4, 0.36, 0.32, X1, G, pz, '#8c877d');
    addBox(S.matte, 0.36, 1.92, 0.32, X1, G + 0.36, pz, '#9b5f47');
    addBox(S.matte, 0.42, 0.24, 0.36, X1, G + 2.2, pz, '#7f8183', { ao: false });
    addBox(S.matte, 0.48, 0.07, 0.42, X1, G + 2.44, pz, '#63615c', { ao: false });
  }
  // Threshold + closed dark-green timber double gate (details proud toward +X = camera side).
  addBox(S.matte, 0.46, 0.12, 1.62, X1, G, gateZ, '#9a958a');
  addBox(S.matte, 0.07, 1.96, gateHalf * 2, X1, G + 0.02, gateZ, '#3f5a4c');
  addBox(S.matte, 0.075, 1.92, 0.035, X1, G + 0.04, gateZ, '#2a3a32', { ao: false });
  for (const off of [-0.52, -0.3, 0.3, 0.52]) {
    addBox(S.matte, 0.08, 1.86, 0.026, X1, G + 0.07, gateZ + off, '#34493e', { ao: false });
  }
  for (const ry of [0.34, 1.02, 1.7]) {
    addBox(S.matte, 0.08, 0.05, gateHalf * 2 - 0.05, X1, G + ry, gateZ, '#34493e', { ao: false });
  }
  for (const hz of [-0.15, 0.15]) {
    addSphere(S.gloss, 0.06, X1 + 0.07, G + 1.16, gateZ + hz, '#c9a23c', { ws: 8, hs: 6, ao: false });
  }
  // Stone lintel + little grey-tile gatehouse roof (double-pitched, ridge along Z).
  addBox(S.matte, 0.36, 0.18, 2.3, X1, G + 2.29, gateZ, '#8b8072');
  addBoxC(S.matte, 0.34, 0.075, 2.44, X1 + 0.16, G + 2.5, gateZ, '#55514c', { rz: -0.42 });
  addBoxC(S.matte, 0.34, 0.075, 2.44, X1 - 0.16, G + 2.5, gateZ, '#55514c', { rz: 0.42 });
  addBox(S.matte, 0.14, 0.08, 2.48, X1, G + 2.58, gateZ, '#45423e', { ao: false });
  // Small red gate plaque under the lintel (camera side).
  addBox(S.matte, 0.04, 0.18, 0.62, X1 + 0.19, G + 2.06, gateZ, '#5c1d16');
  addBox(S.matte, 0.02, 0.1, 0.5, X1 + 0.215, G + 2.1, gateZ, '#d9b65a', { ao: false });

  /* ---- paved inner path from the gate: south leg → cross walk → north leg ---- */
  const addPath = (x: number, z: number, w: number, d: number, along: 'x' | 'z', joints: number): void => {
    addBox(S.matte, w, 0.035, d, x, G, z, '#bcb4a2');
    if (along === 'x') {
      for (let j = 1; j < joints; j += 1) {
        addBox(S.matte, 0.03, 0.012, d - 0.04, x - w / 2 + (w * j) / joints, G + 0.035, z, '#9a9384', { ao: false });
      }
      addBox(S.matte, w + 0.24, 0.06, 0.12, x, G, z - d / 2 - 0.06, granite);
      addBox(S.matte, w + 0.24, 0.06, 0.12, x, G, z + d / 2 + 0.06, granite);
    } else {
      for (let j = 1; j < joints; j += 1) {
        addBox(S.matte, w - 0.04, 0.012, 0.03, x, G + 0.035, z - d / 2 + (d * j) / joints, '#9a9384', { ao: false });
      }
      addBox(S.matte, 0.12, 0.06, d + 0.24, x - w / 2 - 0.06, G, z, granite);
      addBox(S.matte, 0.12, 0.06, d + 0.24, x + w / 2 + 0.06, G, z, granite);
    }
  };
  addPath(-2.145, -17.0, 7.79, 1.3, 'x', 6); // west-wall gate → cross walk (x -6.04..1.75)
  addPath(-10.88, -17.62, 9.64, 1.24, 'x', 8); // cross walk (x -15.7..-6.06, z -18.24..-17.0)
  addPath(-11.9, -15.18, 1.5, 3.64, 'z', 4); // cross walk → front lawn (z -17.0..-13.36)
  addPath(-9.47, -19.0, 1.2, 1.5, 'z', 1); // cross walk → pergola terrace (z -19.75..-18.25)

  /* ---- granite-bordered flower beds: kerb frame + dark soil ---- */
  const addBed = (x0: number, x1: number, z0: number, z1: number): void => {
    const w = x1 - x0;
    const d = z1 - z0;
    const cx = (x0 + x1) / 2;
    const cz = (z0 + z1) / 2;
    const kw = 0.13;
    const kh = 0.14;
    addBox(S.matte, w, kh, kw, cx, G, z0, granite);
    addBox(S.matte, w, kh, kw, cx, G, z1, granite);
    addBox(S.matte, kw, kh, d - kw * 2, x0, G, cz, granite);
    addBox(S.matte, kw, kh, d - kw * 2, x1, G, cz, granite);
    addBox(S.matte, w - kw * 2, 0.05, d - kw * 2, cx, G, cz, '#4b3d2e', { ao: false });
  };

  // Bed E: long bed down the east wall inner face.
  addBed(-16.05, -15.1, -21.9, -13.0);
  for (let i = 0; i < 9; i += 1) {
    addFoliageClump(S, -15.58, -21.3 + i * 0.96, G + 0.06, 0.36, 3, 0.74, 0.66, foliageBed, 0x101 + i * 17);
  }
  // Bed N: front-wall bed.
  addBed(-15.6, -3.2, -12.82, -11.82);
  for (let i = 0; i < 12; i += 1) {
    addFoliageClump(S, -15.0 + i * 0.98, -12.32, G + 0.06, 0.4, 3, 0.78, 0.7, foliageBed, 0x201 + i * 13);
  }
  // Bed W: west-wall beds split around the gate path (z -17.65..-16.35).
  addBed(0.42, 1.52, -21.5, -17.78);
  for (let i = 0; i < 4; i += 1) {
    addFoliageClump(S, 0.97, -21.0 + i * 0.95, G + 0.06, 0.34, 3, 0.74, 0.66, foliageBed, 0x301 + i * 19);
  }
  addBed(0.42, 1.52, -16.22, -13.0);
  for (let i = 0; i < 4; i += 1) {
    addFoliageClump(S, 0.97, -15.8 + i * 0.86, G + 0.06, 0.34, 3, 0.74, 0.66, foliageBed, 0x321 + i * 19);
  }
  // Bed C: quiet south-west bed beside the noticeboard.
  addBed(-15.7, -13.1, -21.5, -19.0);
  for (let i = 0; i < 6; i += 1) {
    addFoliageClump(S, -15.15 + (i % 3) * 0.86, -21.0 + Math.floor(i / 3) * 0.9, G + 0.06, 0.38, 3, 0.78, 0.7, foliageBed, 0x401 + i * 23);
  }
  // Bed D: central lawn bed between the north path and the west bed.
  addBed(-9.9, -6.15, -16.6, -13.2);
  for (let i = 0; i < 10; i += 1) {
    addFoliageClump(S, -9.3 + (i % 5) * 0.75, -15.9 + Math.floor(i / 5) * 1.6, G + 0.06, 0.42, 3, 0.82, 0.74, foliageBed, 0x501 + i * 29);
  }
  // Bed B: back-wall strip east of the lattice window (shrub tops peek over the coping).
  addBed(-6.9, -3.1, -22.32, -21.5);
  for (let i = 0; i < 5; i += 1) {
    addFoliageClump(S, -6.3 + i * 0.78, -21.94, G + 0.06, 0.28, 3, 0.78, 0.78, foliageBed, 0x601 + i * 31);
  }

  /* ---- taller wall-side shrubs (leaf cards only; tops 2.2–2.7 m peek over the grey-tile coping) ---- */
  const tallShrub = (x: number, z: number, h: number, seed: number): void => {
    addFoliageClump(S, x, z, G + 0.06, 0.28, 4, 0.98, h, foliageDeep, seed);
    addFoliageClump(S, x + 0.14, z + 0.1, G + 0.06, 0.24, 3, 0.86, h * 0.85, foliageDeep, seed + 7);
  };
  tallShrub(-15.6, -21.72, 2.15, 0x701);
  tallShrub(-15.7, -19.6, 1.85, 0x703);
  tallShrub(-4.2, -22.05, 2.2, 0x705);
  tallShrub(-5.9, -22.02, 1.95, 0x707);
  tallShrub(1.15, -21.2, 2.25, 0x709);
  tallShrub(1.2, -18.2, 1.9, 0x70b);
  tallShrub(1.02, -14.35, 2.2, 0x70f);
  tallShrub(-14.35, -16.35, 1.75, 0x70d); // beside the north path (inside corner)

  /* ---- timber pergola over the terrace east of the gate path ---- */
  {
    const pxs = [-10.95, -7.82];
    const pzs = [-22.18, -19.78];
    for (const px of pxs) {
      for (const pz of pzs) {
        addBox(S.matte, 0.2, 0.2, 0.2, px, G, pz, '#8f8b82');
        addBox(S.matte, 0.14, 2.46, 0.14, px, G, pz, '#6b4c30');
      }
    }
    // Main beams along X on both post rows.
    for (const pz of pzs) {
      addBox(S.matte, 3.54, 0.13, 0.17, -9.385, 2.62, pz, '#5d4129');
    }
    // Cross rafters along Z.
    for (let k = 0; k < 7; k += 1) {
      addBox(S.matte, 0.07, 0.11, 2.7, -10.95 + k * 0.522, 2.75, -20.98, '#75583a');
    }
    // Top slats along X.
    for (const sz of [-21.45, -20.98, -20.5]) {
      addBox(S.matte, 3.2, 0.05, 0.06, -9.385, 2.86, sz, '#866a48', { ao: false });
    }
    // Terrace paving under the pergola (clear of the gate path, x ≥ -11.12).
    addBox(S.matte, 3.26, 0.03, 2.46, -9.47, G, -20.98, '#b1a692');
    // Climbing vine leaf cards draped over the pergola top.
    for (let v = 0; v < 12; v += 1) {
      const vx = -10.95 + (v % 4) * 0.86 + ((v * 37) % 10) * 0.02;
      const vz = v % 3 === 0 ? -22.2 : v % 3 === 1 ? -19.76 : -21.3 + ((v * 53) % 100) * 0.012;
      addFoliageCard(S, vx, 2.86, vz, 0.58 + (v % 3) * 0.08, 0.42 + (v % 4) * 0.07, (v * 0.73) % Math.PI, (v % 2 === 0 ? 1 : -1) * 0.3, vine[v % vine.length]!);
    }
    // A few leaning cards on the north beam so the vine reads as a green canopy edge.
    for (let v = 0; v < 6; v += 1) {
      addFoliageCard(S, -10.7 + v * 0.52, 2.62, -19.78, 0.5, 0.5, v * 0.9, (v % 2 === 0 ? 1 : -1) * 0.35, vine[(v + 2) % vine.length]!);
    }
  }

  /* ---- timber noticeboard (inside, against the back wall west of the gate) ---- */
  {
    const nx = -14.1;
    const nz = -22.28;
    for (const px of [nx - 0.76, nx + 0.76]) {
      addBox(S.matte, 0.08, 2.32, 0.08, px, G, nz, '#5d6064');
    }
    addBox(S.matte, 1.64, 1.0, 0.07, nx, 1.42, nz, '#5d4630');
    addBox(S.matte, 1.48, 0.86, 0.03, nx, 1.49, nz + 0.05, '#d9d2bf', { ao: false });
    const paper = ['#c95a4a', '#e8c84a', '#7ba6c9', '#d7e2ea', '#e7e2d4'];
    for (let k = 0; k < 5; k += 1) {
      addBox(S.matte, 0.23, 0.3, 0.015, nx - 0.54 + k * 0.27, 1.58 + (k % 2) * 0.12, nz + 0.07, paper[k]!, { ao: false });
    }
    addBox(S.matte, 1.8, 0.07, 0.3, nx, 2.42, nz, '#62605b', { ao: false });
    addBox(S.matte, 1.86, 0.05, 0.1, nx, 2.49, nz, tileDark, { ao: false });
  }

  /* ---- colliders: closed courtyard perimeter ---- */
  S.rect(X0 - 0.2, Z0 - 0.2, X1 + 0.2, Z1 + 0.2);
}

/* -------------------------------------------------------------------------- */
/* Scene 3 — 西支河南岸临水彩楼 yellow-blue riverside pavilion                   */
/* -------------------------------------------------------------------------- */

function buildRiversidePavilionScene(S: SceneLocal): void {
  const blue = '#1c5ca6';
  const blueDark = '#13467f';
  const blueLight = '#2c72bf';
  const ochre = '#d7a03c';
  const ochreLight = '#e2b257';
  const ochreDark = '#b98325';

  /* ---- riverside terrace paving (toward water, +Z) ---- */
  addPrism(S.matte, [[-9.6, 3.4], [9.6, 3.4], [9.6, 8.4], [-9.6, 8.4]], 0.06, 0.18, '#a69f91', '#b4ad9e');
  for (const jx of [-4.8, 0, 4.8]) {
    addBox(S.matte, 0.06, 0.02, 4.9, jx, 0.175, 5.9, '#918b7e', { ao: false });
  }
  for (const jz of [5.15, 6.8]) {
    addBox(S.matte, 19.0, 0.02, 0.06, 0, 0.175, jz, '#918b7e', { ao: false });
  }
  // Blue kerb along the water edge of the terrace
  addBox(S.matte, 19.2, 0.22, 0.28, 0, 0.14, 8.48, '#1e5aa2');
  addBox(S.matte, 19.2, 0.05, 0.32, 0, 0.36, 8.48, '#2f6fba', { ao: false });

  /* ---- stone podium + front steps ---- */
  addPrism(S.matte, [[-8.9, -4.8], [8.9, -4.8], [8.9, 3.8], [-8.9, 3.8]], 0.14, 0.62, '#9d998f', '#aca79d');
  addBox(S.matte, 6.4, 0.48, 0.36, 0, 0.14, 3.98, '#a8a397');
  addBox(S.matte, 6.8, 0.34, 0.36, 0, 0.14, 4.34, '#b0ab9f');
  addBox(S.matte, 7.2, 0.2, 0.36, 0, 0.14, 4.7, '#b6b1a5');

  /* ---- ground floor: cobalt-blue colonnade over recessed shopfront ---- */
  addBox(S.matte, 16.6, 3.45, 0.32, 0, 0.62, 1.4, '#1a4e8e'); // z 1.24..1.56, y .62..4.07
  addBox(S.matte, 16.7, 0.48, 0.34, 0, 0.62, 1.41, blueDark, { ao: false }); // dado band
  for (const gx of [-5.8, -2.9, 0, 2.9, 5.8]) {
    addBox(S.matte, 2.3, 2.5, 0.08, gx, 1.0, 1.6, '#2868b2', { ao: false });
    addBox(S.gloss, 2.0, 2.2, 0.06, gx, 1.15, 1.65, '#223442', { ao: false });
    addBox(S.matte, 0.07, 2.2, 0.04, gx, 1.15, 1.69, '#2868b2', { ao: false });
    addBox(S.matte, 2.0, 0.07, 0.04, gx, 2.22, 1.69, '#2868b2', { ao: false });
  }
  // Warm lit interiors behind two windows
  addBox(S.emissive, 1.5, 0.5, 0.02, -2.9, 1.9, 1.705, '#ffedc8', { ao: false });
  addBox(S.emissive, 1.5, 0.5, 0.02, 2.9, 1.9, 1.705, '#ffedc8', { ao: false });
  // Tea-house window displays: warm ceiling strips, shelf line and tea jars
  for (const gx of [-5.8, -2.9, 0, 2.9, 5.8]) {
    addBox(S.emissive, 1.86, 0.14, 0.02, gx, 2.88, 1.705, '#ffe6b4', { ao: false });
    addBox(S.matte, 1.84, 0.045, 0.02, gx, 1.7, 1.71, '#6b5638', { ao: false });
    for (let k = -2; k <= 2; k += 1) {
      const jarH = 0.2 + ((k + 2) % 2) * 0.1;
      addBox(S.matte, 0.16, jarH, 0.03, gx + k * 0.34, 1.75, 1.715, k % 2 === 0 ? '#9c5a30' : '#c9b58a', { ao: false });
      addCyl(S.matte, 0.055, 0.06, 0.05, gx + k * 0.34, 1.75 + jarH, 1.72, '#7d2a20', { seg: 8, ao: false });
    }
  }

  // 6 blue columns
  const colXs = [-7.6, -4.6, -1.6, 1.6, 4.6, 7.6];
  for (const cx of colXs) {
    addBox(S.matte, 0.56, 0.22, 0.56, cx, 0.62, 3.3, blueLight);
    addBox(S.matte, 0.42, 2.95, 0.42, cx, 0.84, 3.3, blue);
    addBox(S.matte, 0.58, 0.24, 0.58, cx, 3.79, 3.3, blueLight);
  }
  // Blue balustrade between columns
  addBox(S.matte, 16.4, 0.12, 0.14, 0, 1.62, 3.45, blueLight);
  addBox(S.matte, 16.4, 0.1, 0.12, 0, 0.92, 3.45, blue);
  for (let bx = -7.9; bx <= 7.91; bx += 0.44) {
    if (colXs.some((c) => Math.abs(bx - c) < 0.34)) continue;
    addBox(S.matte, 0.06, 0.66, 0.06, bx, 0.96, 3.45, Math.abs(Math.round(bx * 2.27)) % 2 === 0 ? blueLight : '#2f78c4', { ao: false });
  }
  // Blue beam above the colonnade with horizontal tea-house sign
  addBox(S.matte, 16.9, 0.66, 0.52, 0, 3.72, 3.36, blue);
  addBox(S.matte, 16.9, 0.1, 0.6, 0, 4.28, 3.36, blueLight, { ao: false });
  S.signPlane('pavilionHoriz', 3.4, 0.64, 0, 4.05, 3.64);

  /* ---- upper floor balcony ---- */
  addBox(S.matte, 17.8, 0.2, 1.1, 0, 4.38, 3.62, '#c9c1b0'); // slab y 4.38..4.58
  addBox(S.matte, 17.8, 0.18, 0.14, 0, 4.38, 4.12, blue); // blue front fascia
  addBox(S.matte, 17.5, 0.1, 0.12, 0, 5.36, 4.1, blueLight); // top rail
  addBox(S.matte, 17.5, 0.08, 0.1, 0, 4.66, 4.1, blue);
  for (let bx = -8.6; bx <= 8.61; bx += 0.42) {
    if (Math.abs(Math.abs(bx) - 8.6) < 0.05) continue;
    addBox(S.matte, 0.055, 0.62, 0.055, bx, 4.7, 4.1, blueLight, { ao: false });
  }
  for (const px of [-8.75, -5.25, -1.75, 1.75, 5.25, 8.75]) {
    addBox(S.matte, 0.16, 0.86, 0.16, px, 4.58, 4.1, blue);
  }

  /* ---- ochre-yellow upper storey ---- */
  addBox(S.matte, 16.6, 3.15, 7.5, 0, 4.38, -0.55, (x, y) => (y > 6.92 ? ochreLight : y < 4.85 ? ochreDark : ochre)); // z -4.3..3.2, y 4.38..7.53
  for (const sx of [-1, 1]) {
    addBox(S.matte, 0.46, 3.3, 0.46, sx * 8.42, 4.38, 3.24, blue); // front corner pilasters
    addBox(S.matte, 0.52, 0.3, 0.52, sx * 8.42, 7.42, 3.24, blueLight);
    addBox(S.matte, 0.46, 3.3, 0.46, sx * 8.42, 4.38, -4.28, blue);
  }
  addBox(S.matte, 16.85, 0.18, 7.75, 0, 7.35, -0.55, ochreDark);
  addBox(S.matte, 17.15, 0.16, 8.0, 0, 7.5, -0.55, '#e8dcc4'); // white eave board

  // Front upper windows (front face z = 3.2)
  for (const wx of [-6.4, -3.2, 0, 3.2, 6.4]) {
    addBox(S.matte, 1.72, 2.12, 0.08, wx, 4.95, 3.22, '#efe8d7', { ao: false });
    addBox(S.gloss, 1.46, 1.86, 0.06, wx, 5.08, 3.26, '#2a3d4e', { ao: false });
    addBox(S.matte, 0.07, 1.86, 0.04, wx, 5.08, 3.3, '#efe8d7', { ao: false });
    addBox(S.matte, 1.46, 0.07, 0.04, wx, 5.98, 3.3, '#efe8d7', { ao: false });
    addBox(S.matte, 1.9, 0.18, 0.14, wx, 7.04, 3.25, blue, { ao: false }); // blue lintel
    addBox(S.matte, 1.86, 0.1, 0.26, wx, 4.86, 3.36, blueLight, { ao: false }); // pelmet
  }
  // Painted blue dado stripe, cream trim + cobalt diamond medallions
  addBox(S.matte, 16.5, 0.14, 0.04, 0, 4.68, 3.22, blue, { ao: false });
  addBox(S.matte, 16.5, 0.05, 0.045, 0, 4.86, 3.22, '#efe6cf', { ao: false });
  for (const dx of [-4.8, -1.6, 1.6, 4.8]) {
    addBoxC(S.matte, 0.42, 0.42, 0.04, dx, 5.86, 3.23, '#efe6cf', { rz: Math.PI / 4, ao: false });
    addBoxC(S.matte, 0.26, 0.26, 0.045, dx, 5.86, 3.24, blue, { rz: Math.PI / 4, ao: false });
  }
  // Red lanterns strung under the front eave
  for (const lx of [-6.4, -3.2, 0, 3.2, 6.4]) {
    addLantern(S, lx, 7.16, 4.42, 0.15, '#e2432c');
  }
  // Side windows (east side local -X faces the bridge; west side local +X)
  for (const wz of [-2.6, 0.4]) {
    addBox(S.matte, 0.08, 1.9, 1.5, -8.32, 5.05, wz, '#efe8d7', { ao: false });
    addBox(S.gloss, 0.06, 1.66, 1.26, -8.36, 5.17, wz, '#2a3d4e', { ao: false });
    addBox(S.matte, 0.08, 1.9, 1.5, 8.32, 5.05, wz, '#efe8d7', { ao: false });
    addBox(S.gloss, 0.06, 1.66, 1.26, 8.36, 5.17, wz, '#2a3d4e', { ao: false });
  }
  // Vertical yellow restaurant sign on the east gable wall facing the bridge
  addBox(S.matte, 0.1, 3.3, 0.94, -8.42, 4.1, -0.6, '#d9a425', { ao: false });
  S.signPlane('pavilionVert', 0.78, 3.12, -8.49, 5.75, -0.6, -Math.PI / 2);

  /* ---- red pitched tile roof ---- */
  const ridgeY = 10.45;
  const eaveRoofY = 7.72;
  const ridgeZ = -0.55;
  const eaveFrontZ = 4.55;
  const eaveBackZ = -5.65;
  const roofX = 18.2;
  const roofRun = eaveFrontZ - ridgeZ;
  const roofRise = ridgeY - eaveRoofY;
  const slopeLen = Math.hypot(roofRun, roofRise);
  const slopeAng = Math.atan2(roofRise, roofRun);
  const roofRed = '#a63d2c';
  const roofDark = '#8a2d20';
  const roofLight = '#b54a36';
  // Gable end triangles (ochre)
  for (const sx of [-1, 1]) {
    const x0 = sx * 8.32 - 0.09;
    extrudeZY(S.matte, [[eaveFrontZ - 0.2, 7.56], [eaveBackZ + 0.2, 7.56], [ridgeZ, ridgeY - 0.06]], x0, x0 + 0.18, ochre);
  }
  // Front & back slopes
  const midSlopeY = (ridgeY + eaveRoofY) / 2;
  addBoxC(S.matte, roofX, 0.2, slopeLen + 0.1, 0, midSlopeY + 0.05, (ridgeZ + eaveFrontZ) / 2, roofRed, { rx: slopeAng });
  addBoxC(S.matte, roofX, 0.2, slopeLen + 0.1, 0, midSlopeY + 0.05, (ridgeZ + eaveBackZ) / 2, roofRed, { rx: -slopeAng });
  // Tile rib battens down both slopes
  for (let i = -8; i <= 8; i += 1) {
    const rx0 = i * 1.06;
    addBoxC(S.matte, 0.09, 0.07, slopeLen - 0.15, rx0, midSlopeY + 0.2, (ridgeZ + eaveFrontZ) / 2, roofDark, { rx: slopeAng, ao: false });
    addBoxC(S.matte, 0.09, 0.07, slopeLen - 0.15, rx0, midSlopeY + 0.2, (ridgeZ + eaveBackZ) / 2, roofDark, { rx: -slopeAng, ao: false });
  }
  // Horizontal tile course steps
  for (const t of [0.25, 0.5, 0.75]) {
    const zf = ridgeZ + (eaveFrontZ - ridgeZ) * t;
    const yf = ridgeY - roofRise * t + 0.19;
    addBoxC(S.matte, roofX - 0.1, 0.06, 0.12, 0, yf, zf, roofLight, { rx: slopeAng, ao: false });
    const zb = ridgeZ + (eaveBackZ - ridgeZ) * t;
    addBoxC(S.matte, roofX - 0.1, 0.06, 0.12, 0, yf, zb, roofLight, { rx: -slopeAng, ao: false });
  }
  // Ridge cap + eave fascia boards
  addBoxC(S.matte, roofX + 0.2, 0.22, 0.46, 0, ridgeY + 0.16, ridgeZ, '#7c261d');
  addBox(S.matte, roofX + 0.1, 0.18, 0.12, 0, eaveRoofY - 0.02, eaveFrontZ + 0.06, '#e7dfcd');
  addBox(S.matte, roofX + 0.1, 0.18, 0.12, 0, eaveRoofY - 0.02, eaveBackZ - 0.06, '#e7dfcd');

  /* ---- terrace stone benches ---- */
  for (const sx of [-5.6, 5.6]) {
    addBox(S.matte, 0.5, 0.42, 1.5, sx, 0.18, 6.6, '#aea89a');
    addBox(S.matte, 0.62, 0.1, 1.62, sx, 0.6, 6.6, '#c2bcae');
  }

  /* ---- terrace tea tables, lantern posts, festoon bulbs & planters ---- */
  const addTeaSet = (tx: number, tz: number): void => {
    addCyl(S.matte, 0.12, 0.16, 0.62, tx, 0.18, tz, '#585b5e', { seg: 10 });
    addCyl(S.matte, 0.56, 0.56, 0.06, tx, 0.8, tz, '#b48a58', { seg: 16 });
    addCyl(S.matte, 0.5, 0.5, 0.02, tx, 0.86, tz, '#c49a64', { seg: 16, ao: false });
    addCyl(S.matte, 0.075, 0.095, 0.14, tx, 0.88, tz, '#d9d4c8', { seg: 10, ao: false });
    addCyl(S.matte, 0.03, 0.045, 0.05, tx, 1.02, tz, '#b23a2e', { seg: 8, ao: false });
    for (const [ox, oz] of [[-0.26, 0.14], [0.28, 0.1], [0.02, -0.28]] as Array<[number, number]>) {
      addCyl(S.matte, 0.045, 0.03, 0.06, tx + ox, 0.88, tz + oz, '#ecebe6', { seg: 8, ao: false });
    }
    for (const [ox, oz] of [[-0.5, 0.3], [0.52, 0.22], [-0.06, -0.52]] as Array<[number, number]>) {
      addCyl(S.matte, 0.17, 0.15, 0.4, tx + ox, 0.18, tz + oz, '#8c6a48', { seg: 10 });
    }
  };
  addTeaSet(-2.4, 6.3);
  addTeaSet(2.4, 6.3);
  for (const sx of [-1, 1]) {
    addBox(S.matte, 0.5, 0.12, 0.5, sx * 4.3, 0.14, 5.25, '#8a8378', { ao: false });
    addLampPost(S, sx * 4.3, 5.25, 0.18, 1.95, 0, 0, { poleColor: '#5a5147', bulbColor: '#ffd88a', lantern: true, lanternR: 0.15 });
    S.rect(sx * 4.3 - 0.12, 5.13, sx * 4.3 + 0.12, 5.37);
  }
  addBulbString(S, [-7.6, 3.62, 3.5], [7.6, 3.62, 3.5], 0.42, 12, '#ffd88a', 0.06);
  addBulbString(S, [-4.3, 2.23, 5.25], [4.3, 2.23, 5.25], 0.3, 8, '#ffd88a', 0.06);
  for (const sx of [-1, 1]) {
    addPlanter(S, sx * 3.75, 0.18, 4.15, 1.0);
    addPlanter(S, sx * 6.1, 0.18, 4.15, 1.0);
  }

  /* ---- neighbouring painted riverside house (west annex) ---- */
  {
    const ax0 = -17.2;
    const ax1 = -9.8;
    const aw = ax1 - ax0; // 7.4
    const acx = (ax0 + ax1) / 2; // -13.5
    const az0 = -4.2;
    const az1 = 2.8;
    const ad = az1 - az0; // 7.0
    const acz = (az0 + az1) / 2; // -0.7
    const ah = 6.2;
    const afz = az1; // front face
    addPrism(S.matte, [[ax0 - 0.2, az0 - 0.2], [ax1 + 0.2, az0 - 0.2], [ax1 + 0.2, az1 + 0.2], [ax0 - 0.2, az1 + 0.2]], 0.06, 0.42, '#a39e92', '#b2ada0');
    addBox(S.matte, aw, ah, ad, acx, 0.42, acz, (x, y) => (y < 1.1 ? '#9a9892' : y < 3.4 ? '#d8d5ca' : '#d9cfb6'));
    // cobalt painted dado + cream trim + white floor band
    addBox(S.matte, aw + 0.06, 0.52, ad + 0.06, acx, 1.28, acz, '#1c5ca6', { ao: false });
    addBox(S.matte, aw + 0.06, 0.06, ad + 0.06, acx, 1.82, acz, '#efe6cf', { ao: false });
    addBox(S.matte, aw + 0.14, 0.18, ad + 0.14, acx, 3.28, acz, '#b9b3a4');
    // eave cornice
    addBox(S.matte, aw + 0.34, 0.22, ad + 0.34, acx, ah + 0.42, acz, '#e8dcc4');
    // pitched red tile roof (ridge along X through the centre)
    const aRidgeY = ah + 1.55;
    const aEaveY = ah + 0.52;
    const aRun = ad / 2 + 0.65;
    const aRise = aRidgeY - aEaveY;
    const aSlopeLen = Math.hypot(aRun, aRise);
    const aSlopeAng = Math.atan2(aRise, aRun);
    addBoxC(S.matte, aw + 0.6, 0.16, aSlopeLen + 0.1, acx, (aRidgeY + aEaveY) / 2 + 0.1, acz + aRun / 2, '#a63d2c', { rx: aSlopeAng });
    addBoxC(S.matte, aw + 0.6, 0.16, aSlopeLen + 0.1, acx, (aRidgeY + aEaveY) / 2 + 0.1, acz - aRun / 2, '#a63d2c', { rx: -aSlopeAng });
    addBoxC(S.matte, aw + 0.76, 0.2, 0.34, acx, aRidgeY + 0.15, acz, '#7c261d');
    // tile rib battens
    for (let i = -3; i <= 3; i += 1) {
      const bxr = acx + i * 1.02;
      addBoxC(S.matte, 0.08, 0.06, aSlopeLen - 0.18, bxr, (aRidgeY + aEaveY) / 2 + 0.2, acz + aRun / 2, '#8a2d20', { rx: aSlopeAng, ao: false });
      addBoxC(S.matte, 0.08, 0.06, aSlopeLen - 0.18, bxr, (aRidgeY + aEaveY) / 2 + 0.2, acz - aRun / 2, '#8a2d20', { rx: -aSlopeAng, ao: false });
    }
    // gable ends (pale ochre triangles)
    for (const gx of [ax0 - 0.09, ax1 - 0.09]) {
      extrudeZY(S.matte, [[az0, ah + 0.4], [az1, ah + 0.4], [acz, aRidgeY - 0.02]], gx, gx + 0.18, '#d9cfb6');
    }
    // upper windows with blue lintels + lit left bay
    for (const wx of [acx - 1.75, acx + 1.75]) {
      addBox(S.matte, 1.4, 1.5, 0.07, wx, 4.1, afz + 0.02, '#efe8d7', { ao: false });
      addBox(S.gloss, 1.16, 1.26, 0.06, wx, 4.22, afz + 0.06, '#2a3d4e', { ao: false });
      addBox(S.matte, 0.07, 1.26, 0.04, wx, 4.22, afz + 0.1, '#efe8d7', { ao: false });
      addBox(S.matte, 1.16, 0.07, 0.04, wx, 4.82, afz + 0.1, '#efe8d7', { ao: false });
      addBox(S.matte, 1.56, 0.14, 0.12, wx, 5.62, afz + 0.03, '#1c5ca6', { ao: false });
    }
    addBox(S.emissive, 1.0, 1.12, 0.02, acx - 1.75, 4.29, afz + 0.095, '#ffdf9e', { ao: false });
    // ground-floor shop window with warm ceiling strip, shelf and jars
    addBox(S.matte, 2.2, 1.7, 0.08, acx + 1.6, 0.9, afz + 0.02, '#efe8d7', { ao: false });
    addBox(S.gloss, 1.94, 1.44, 0.06, acx + 1.6, 1.02, afz + 0.07, '#243847', { ao: false });
    addBox(S.emissive, 1.7, 0.16, 0.02, acx + 1.6, 2.2, afz + 0.105, '#ffe2a8', { ao: false });
    addBox(S.matte, 1.5, 0.06, 0.02, acx + 1.6, 1.7, afz + 0.105, '#6b5638', { ao: false });
    for (let k = -2; k <= 2; k += 1) {
      addBox(S.matte, 0.2, 0.28 + (k % 2 === 0 ? 0.06 : 0), 0.03, acx + 1.6 + k * 0.34, 1.76, afz + 0.11, k % 2 === 0 ? '#9c5a30' : '#c9b58a', { ao: false });
    }
    // blue framed door + striped blue/white awning
    addBox(S.matte, 1.14, 2.2, 0.1, acx - 1.7, 0.42, afz + 0.03, '#1c5ca6', { ao: false });
    addBox(S.gloss, 0.9, 1.96, 0.07, acx - 1.7, 0.54, afz + 0.08, '#2c3d4e', { ao: false });
    addBox(S.matte, 0.05, 1.9, 0.05, acx - 1.7, 0.56, afz + 0.12, '#efe8d7', { ao: false });
    for (let k = 0; k < 5; k += 1) {
      addBoxC(S.matte, 0.34, 0.05, 0.9, acx - 1.7 - 0.68 + k * 0.34, 2.78, afz + 0.42, k % 2 === 0 ? '#1c5ca6' : '#efe8d7', { rx: 0.25, ao: false });
    }
    // horizontal tea-house sign + vertical corner sign
    addBox(S.matte, 2.5, 0.5, 0.1, acx + 1.6, 2.74, afz + 0.05, '#1c5ca6', { ao: false });
    S.signPlane('pavilionHoriz', 2.34, 0.44, acx + 1.6, 2.99, afz + 0.11);
    addBox(S.matte, 0.4, 1.9, 0.1, ax1 - 0.35, 2.1, afz + 0.04, '#d9a425', { ao: false });
    S.signPlane('pavilionVert', 0.32, 1.78, ax1 - 0.35, 3.05, afz + 0.1);
    // brick chimney stack
    addBox(S.matte, 0.62, 1.5, 0.62, acx - 2.2, aRidgeY + 0.4, acz - 0.9, '#b9b2a4');
    addBox(S.matte, 0.78, 0.16, 0.78, acx - 2.2, aRidgeY + 1.9, acz - 0.9, '#8d8478', { ao: false });
    // planters + warm lamp by the door
    addPlanter(S, acx - 0.7, 0.16, afz + 0.55, 0.8);
    addPlanter(S, acx + 3.05, 0.16, afz + 0.55, 0.8);
    addLampPost(S, acx - 2.85, afz + 0.6, 0.16, 1.9, 0.25, 0, { poleColor: '#4a4f54', bulbColor: '#ffd88a' });
    S.rect(ax0 - 0.25, az0 - 0.25, ax1 + 0.25, az1 + 0.45);
  }

  /* ---- colliders ---- */
  S.rect(-8.9, -5.0, 8.9, 4.1);
}

/* -------------------------------------------------------------------------- */
/* Scene 4a — Watermelon & fruit stall (鱼新一路 south sidewalk)                */
/* -------------------------------------------------------------------------- */

function buildWatermelonStall(S: SceneLocal): void {
  const tx = 0;
  const tz = 0.15;
  // Wooden folding table (legs stop at the tabletop underside — no poke-through)
  addBox(S.matte, 1.9, 0.08, 0.86, tx, 0.76, tz, '#a98254');
  for (const lx of [-0.86, 0.86]) {
    for (const lz of [-0.34, 0.34]) addBox(S.matte, 0.08, 0.63, 0.08, tx + lx, 0.13, tz + lz, '#7c5e3c');
  }
  addBox(S.matte, 1.7, 0.05, 0.7, tx, 0.34, tz, '#8e6a42'); // lower shelf
  addBox(S.matte, 1.94, 0.02, 0.32, tx, 0.84, tz + 0.25, '#3e6d8f', { ao: false }); // cloth runner

  const melon = (x: number, y: number, z: number, r: number, striped: boolean): void => {
    addSphere(S.matte, r, x, y + r * 0.82, z, striped ? '#3c7d46' : '#2f6c3a', { ws: 10, hs: 6, sy: 0.86 });
    if (striped) addSphere(S.matte, r * 0.985, x, y + r * 0.82, z, '#245a30', { ws: 10, hs: 4, sy: 0.34 });
  };
  melon(-0.62, 0.84, tz - 0.12, 0.21, true);
  melon(-0.18, 0.84, tz + 0.12, 0.2, false);
  melon(0.26, 0.84, tz - 0.1, 0.22, true);
  melon(0.68, 0.84, tz - 0.09, 0.19, false);
  // Cut watermelon halves on the table front (seated on the 0.84 m tabletop)
  for (const hx of [-0.62, 0.68]) {
    addCyl(S.matte, 0.17, 0.14, 0.08, tx + hx, 0.84, tz + 0.27, '#2e6d3b', { seg: 12 });
    addCyl(S.matte, 0.145, 0.145, 0.03, tx + hx, 0.92, tz + 0.27, '#d63c3c', { seg: 12, ao: false });
    addSphere(S.gloss, 0.014, tx + hx - 0.05, 0.955, tz + 0.27, '#2a1c18', { ws: 5, hs: 4, ao: false });
    addSphere(S.gloss, 0.014, tx + hx + 0.04, 0.955, tz + 0.25, '#2a1c18', { ws: 5, hs: 4, ao: false });
  }
  // Red crates stacked on the left with apples / oranges
  addCrate(S, -1.45, 0.15, 0.2, '#c62e2c', ['#d9762b', '#e8a13d']);
  addCrate(S, -1.45, 0.49, 0.2, '#b82626');
  addCrate(S, -0.86, 0.15, -0.5, '#c62e2c', ['#a52a2a', '#c8372f']);
  // Crate of watermelons on the ground right
  addCrate(S, 1.62, 0.15, -0.25, '#c62e2c');
  melon(1.48, 0.4, -0.25, 0.15, false);
  melon(1.74, 0.4, -0.25, 0.15, true);
  // Red/white striped sun umbrella
  addUmbrella(S, 0.1, 0.25, 2.42, 1.62, '#c93130', '#efe8d7');
  // Folding stools
  addStool(S, 1.28, 0.72, '#3f6fa6');
  addStool(S, -0.4, 1.02, '#c9492f');
  // Chalkboard sign facing the road (+Z)
  addChalkboard(S, 'stallWatermelon', 1.38, 1.05, 0.1);
  // Warm festoon bulbs along the umbrella front + central hanging bulb
  addBulbString(S, [-1.2, 2.04, 1.05], [1.42, 2.04, 1.05], 0.26, 5, '#ffd88a', 0.052);
  addBulb(S, 0.1, 2.0, 0.25, '#ffe0a0', 0.07, 0.34);
  // Cutting board, knife, hanging spring scale, price cards & spare crates
  // (prep board + knife + tomato slices ride on the lower shelf, fully supported)
  addBox(S.matte, 0.62, 0.035, 0.42, -0.2, 0.39, 0.2, '#b98f5a');
  addBox(S.matte, 0.15, 0.02, 0.055, 0.06, 0.425, 0.2, '#c9ccd0', { ao: false });
  addBox(S.matte, 0.12, 0.028, 0.035, 0.18, 0.425, 0.2, '#3a2c22', { ao: false });
  addTri(S.matte, [-0.34, 0.425, 0.14], [-0.1, 0.425, 0.14], [-0.22, 0.455, 0.14], '#e45757');
  addTri(S.matte, [-0.34, 0.425, 0.14], [-0.22, 0.455, 0.14], [-0.1, 0.425, 0.14], '#e45757');
  // Spring scale cord reaches up into the umbrella canopy so it hangs from the frame
  addCyl(S.matte, 0.012, 0.012, 0.66, 0.72, 1.6, 0.86, '#5a5d60', { seg: 5, ao: false });
  addCyl(S.matte, 0.07, 0.08, 0.05, 0.72, 1.55, 0.86, '#e8e4da', { seg: 10, ao: false });
  addCyl(S.matte, 0.028, 0.028, 0.16, 0.72, 1.39, 0.86, '#4a4d50', { seg: 6, ao: false });
  addBox(S.matte, 0.2, 0.12, 0.015, -0.62, 1.12, 0.05, '#f3efe2', { ao: false, rx: -0.2 });
  addBox(S.matte, 0.16, 0.035, 0.018, -0.62, 1.2, 0.05, '#c62e2c', { ao: false, rx: -0.2 });
  addBox(S.matte, 0.2, 0.12, 0.015, 0.66, 1.12, 0.23, '#f3efe2', { ao: false });
  addBox(S.matte, 0.16, 0.035, 0.018, 0.66, 1.2, 0.23, '#c62e2c', { ao: false });
  addCrate(S, 1.32, 0.15, 0.56, '#2f6fb5', ['#d9762b', '#e8a13d']);
  addCrate(S, -1.45, 0.83, 0.2, '#b82626', ['#3c7d46']);
  // Plastic basin + stacked cardboard boxes beside the crates
  addCyl(S.matte, 0.24, 0.18, 0.14, 1.12, 0.15, -0.42, '#3f6fb2', { seg: 12 });
  addBox(S.matte, 0.46, 0.3, 0.36, -1.86, 0.15, -0.1, '#b79a6c');
  // Collider
  S.rect(-2.15, -0.62, 1.95, 0.9);
}

/* -------------------------------------------------------------------------- */
/* Scene 4b — 鱼台龙虾 + 现蒸小笼包 breakfast stall cluster (湖陵二路×鱼新一路)   */
/* -------------------------------------------------------------------------- */

function buildBreakfastStall(S: SceneLocal): void {
  const bx = -1.35;
  const bz = 0;
  /* ---- Steamed bun cart ---- */
  addBox(S.matte, 1.92, 0.78, 0.88, bx, 0.36, bz, '#b9bcc0');
  addBox(S.matte, 1.98, 0.07, 0.94, bx, 1.14, bz, '#cfd2d4');
  addBox(S.matte, 1.8, 0.05, 0.78, bx, 0.42, bz, '#8f9296', { ao: false });
  for (const wx of [-0.68, 0.68]) {
    addCylC(S.matte, 0.16, 0.16, 0.09, bx + wx, 0.31, bz - 0.44, '#26292b', { rx: Math.PI / 2, seg: 12 });
    addCylC(S.matte, 0.16, 0.16, 0.09, bx + wx, 0.31, bz + 0.44, '#26292b', { rx: Math.PI / 2, seg: 12 });
    addCylC(S.matte, 0.06, 0.06, 0.11, bx + wx, 0.31, bz + 0.44, '#9b9fa3', { rx: Math.PI / 2, seg: 8, ao: false });
  }
  // Push handle
  addBox(S.matte, 0.05, 0.05, 0.6, bx + 0.98, 1.12, bz, '#6d7175');
  addBox(S.matte, 0.05, 0.55, 0.05, bx + 1.04, 1.06, bz + 0.28, '#6d7175', { rz: 0.5 });
  addBox(S.matte, 0.05, 0.55, 0.05, bx + 1.04, 1.06, bz - 0.28, '#6d7175', { rz: 0.5 });
  // Bamboo steamer stacks
  const steamerStack = (sx: number, sz: number, layers: number, baseY = 1.21): void => {
    for (let L = 0; L < layers; L += 1) {
      const y = baseY + L * 0.15;
      addCyl(S.matte, 0.31, 0.31, 0.115, sx, y, sz, L % 2 === 0 ? '#c7a367' : '#b9935a', { seg: 14 });
      addCyl(S.matte, 0.335, 0.335, 0.035, sx, y + 0.115, sz, '#d9bd83', { seg: 14, ao: false });
    }
    const topY = baseY + layers * 0.15;
    addCyl(S.matte, 0.08, 0.33, 0.14, sx, topY, sz, '#b59058', { seg: 14 });
    addSphere(S.matte, 0.045, sx, topY + 0.16, sz, '#8f6f3f', { ws: 6, hs: 4, ao: false });
  };
  steamerStack(bx - 0.42, bz - 0.02, 3);
  steamerStack(bx + 0.35, bz + 0.06, 2);
  steamerStack(bx + 1.28, bz - 0.25, 2, 0.15); // spare stack seated on the pavement beside the cart

  /* ---- 鱼台龙虾 cart ---- */
  const cx = 1.35;
  const cz = 0.05;
  addBox(S.matte, 1.85, 0.72, 0.86, cx, 0.36, cz, '#3f5f7c');
  addBox(S.matte, 1.95, 0.06, 0.94, cx, 1.08, cz, '#6c7f90');
  for (const lx of [-0.8, 0.8]) {
    for (const lz of [-0.34, 0.34]) addBox(S.matte, 0.06, 0.36, 0.06, cx + lx, 0.14, cz + lz, '#2f4a63', { ao: false });
  }
  // Large enamel basin with crayfish heap
  addCyl(S.matte, 0.55, 0.46, 0.28, cx - 0.15, 1.14, cz, '#dfe3e4', { seg: 16 });
  addCyl(S.matte, 0.5, 0.5, 0.03, cx - 0.15, 1.415, cz, '#b8321f', { seg: 16, ao: false });
  for (let i = 0; i < 10; i += 1) {
    const ang = (i / 10) * Math.PI * 2;
    const rx = cx - 0.15 + Math.cos(ang) * (0.08 + (i % 3) * 0.09);
    const rz = cz + Math.sin(ang) * (0.07 + (i % 2) * 0.08);
    addSphere(S.matte, 0.075, rx, 1.455 + (i % 3) * 0.028, rz, i % 2 === 0 ? '#c8391f' : '#d9542a', { ws: 6, hs: 4, sy: 0.6, ry: ang, ao: false });
    addBoxC(S.matte, 0.09, 0.035, 0.035, rx + Math.cos(ang) * 0.09, 1.465, rz + Math.sin(ang) * 0.09, '#a92a17', { ry: -ang, ao: false });
  }
  // Second grey pot with lid
  addCyl(S.matte, 0.3, 0.26, 0.26, cx + 0.55, 1.14, cz + 0.05, '#9aa1a6', { seg: 14 });
  addCyl(S.matte, 0.32, 0.32, 0.04, cx + 0.55, 1.4, cz + 0.05, '#c7ccd0', { seg: 14 });
  addSphere(S.matte, 0.04, cx + 0.55, 1.46, cz + 0.05, '#3c4045', { ws: 5, hs: 4, ao: false });
  // Blue/white umbrella over crayfish cart
  addUmbrella(S, cx - 0.1, cz, 2.55, 1.55, '#2a69b0', '#eef0ee');
  // Red crate with greens beside
  addCrate(S, cx + 1.22, 0.15, cz + 0.02, '#c62e2c', ['#4f7d3a', '#5f8f45']);

  /* ---- Folding eating table + bowls + stools ---- */
  addBox(S.matte, 0.8, 0.05, 0.8, 0.15, 0.56, 1.15, '#b08a5c');
  for (const lx of [-0.33, 0.33]) {
    for (const lz of [0.83, 1.47]) addBox(S.matte, 0.06, 0.42, 0.06, 0.15 + lx, 0.14, lz, '#7c5e3c');
  }
  for (const [ox, oz] of [[-0.15, 1.0], [0.18, 1.1], [0.05, 1.35]]) {
    addCyl(S.matte, 0.085, 0.06, 0.06, 0.15 + ox, 0.62, oz, '#ecebe6', { seg: 10, ao: false });
  }
  addCyl(S.matte, 0.11, 0.09, 0.14, 0.36, 0.62, 1.28, '#c69b64', { seg: 10 }); // bamboo chopstick cup
  addStool(S, -0.45, 1.15, '#3f6fa6');
  addStool(S, 0.15, 1.72, '#c9492f');
  // Chalkboard facing the junction
  addChalkboard(S, 'stallCrayfish', 0.15, 2.35, 0.02);

  /* ---- stall dressing: bun tray, gas bottle, condiments, bottles ---- */
  addCyl(S.matte, 0.24, 0.24, 0.03, -0.62, 1.21, bz + 0.34, '#d9c695', { seg: 12, ao: false });
  for (let k = 0; k < 5; k += 1) {
    const ang = (k / 5) * Math.PI * 2;
    addSphere(S.matte, 0.055, -0.62 + Math.cos(ang) * 0.12, 1.27, bz + 0.34 + Math.sin(ang) * 0.12, '#f1ece0', { ws: 7, hs: 5, sy: 0.75, ao: false });
  }
  addSphere(S.matte, 0.06, -0.62, 1.28, bz + 0.34, '#f4efe4', { ws: 7, hs: 5, sy: 0.75, ao: false });
  addCyl(S.matte, 0.13, 0.13, 0.5, bx + 0.05, 0.14, bz - 0.36, '#9aa0a4', { seg: 10 });
  addCyl(S.matte, 0.03, 0.035, 0.08, bx + 0.05, 0.64, bz - 0.36, '#5c6165', { seg: 8, ao: false });
  addCyl(S.matte, 0.035, 0.04, 0.16, 0.02, 0.61, 1.02, '#3a2418', { seg: 8, ao: false });
  addCyl(S.matte, 0.02, 0.02, 0.05, 0.02, 0.77, 1.02, '#c12127', { seg: 6, ao: false });
  addCyl(S.matte, 0.035, 0.04, 0.14, 0.26, 0.61, 1.36, '#5a3a1e', { seg: 8, ao: false });
  addBox(S.matte, 0.22, 0.09, 0.12, -0.05, 0.61, 1.42, '#efece4', { ao: false });
  addBox(S.matte, 0.14, 0.04, 0.005, -0.05, 0.69, 1.48, '#c12127', { ao: false });
  for (let k = 0; k < 3; k += 1) {
    addCyl(S.matte, 0.04, 0.035, 0.05, 0.32 + k * 0.085, 0.61, 1.08, '#e8e6de', { seg: 8, ao: false });
  }
  for (const [ox, oz] of [[1.92, -0.3], [2.06, -0.22], [1.98, -0.44]] as Array<[number, number]>) {
    addCyl(S.matte, 0.035, 0.04, 0.24, ox, 0.15, oz, '#2e6b3f', { seg: 8 });
    addCyl(S.matte, 0.02, 0.025, 0.08, ox, 0.39, oz, '#2e6b3f', { seg: 6, ao: false });
  }
  addCyl(S.matte, 0.12, 0.14, 0.3, cx + 0.76, 1.14, cz + 0.22, '#c9ccd0', { seg: 10 });
  addCyl(S.matte, 0.13, 0.13, 0.03, cx + 0.76, 1.44, cz + 0.22, '#e4e6e8', { seg: 10, ao: false });

  /* ---- warm stall lighting: bulb post + festoon strings ---- */
  addLampPost(S, -2.55, -0.2, 0.15, 2.25, 0.55, 0.12, { poleColor: '#4a4f54', bulbColor: '#ffd88a' });
  addBulbString(S, [-2.0, 2.46, -0.06], [-0.1, 2.13, 0.05], 0.24, 4, '#ffd88a', 0.052);
  addBulbString(S, [-0.08, 2.13, 0.85], [2.58, 2.13, 0.85], 0.26, 5, '#ffd88a', 0.052);

  /* ---- colliders ---- */
  S.rect(-2.6, -0.66, 3.05, 0.68);
  S.rect(-0.38, 0.72, 0.68, 1.6);
}

/* -------------------------------------------------------------------------- */
/* Scene 4c — Bench + chess table corner on the 西支河 promenade               */
/* -------------------------------------------------------------------------- */

function buildChessCorner(S: SceneLocal): void {
  /* ---- promenade paving pad ---- */
  addPrism(S.matte, [[-3.9, -1.6], [2.6, -1.6], [2.6, 1.7], [-3.9, 1.7]], 0.04, 0.19, '#a5a096', '#b1aca1');
  for (const jx of [-1.7, 0.4]) addBox(S.matte, 0.05, 0.02, 3.2, jx, 0.185, 0.05, '#938e83', { ao: false });
  addBox(S.matte, 6.4, 0.02, 0.05, -0.65, 0.185, 0.05, '#938e83', { ao: false });

  /* ---- stone chess table ---- */
  addBox(S.matte, 0.62, 0.1, 0.62, 0, 0.19, 0, '#7b7870');
  addBox(S.matte, 0.38, 0.52, 0.38, 0, 0.29, 0, '#8e8a81');
  addBox(S.matte, 0.98, 0.09, 0.98, 0, 0.81, 0, '#c7c2b6');
  const tile = 0.092;
  const half = tile * 4;
  for (let i = 0; i < 8; i += 1) {
    for (let j = 0; j < 8; j += 1) {
      const c = (i + j) % 2 === 0 ? '#efe7d0' : '#5a4632';
      addBox(S.matte, tile, 0.014, tile, -half + tile * (i + 0.5), 0.9, -half + tile * (j + 0.5), c, { ao: false });
    }
  }
  const piece = (px: number, pz: number, col: string, tall: number): void => {
    addCyl(S.matte, 0.032, 0.036, 0.03, px, 0.915, pz, col, { seg: 8, ao: false });
    addCyl(S.matte, 0.022, 0.028, tall, px, 0.945, pz, col, { seg: 8, ao: false });
    addSphere(S.matte, 0.028, px, 0.945 + tall + 0.02, pz, col, { ws: 6, hs: 4, ao: false });
  };
  piece(-0.23, -0.14, '#a82c26', 0.1);
  piece(-0.05, -0.23, '#a82c26', 0.13);
  piece(0.04, 0.05, '#a82c26', 0.09);
  piece(0.14, -0.05, '#2c2824', 0.11);
  piece(0.23, 0.14, '#2c2824', 0.14);
  piece(-0.14, 0.14, '#2c2824', 0.1);
  // Thermos + cups
  addCyl(S.matte, 0.055, 0.06, 0.24, 0.38, 0.9, -0.32, '#b23a2e', { seg: 10, ao: false });
  addCyl(S.matte, 0.03, 0.035, 0.06, 0.38, 1.14, -0.32, '#d9d4c8', { seg: 8, ao: false });
  addCyl(S.matte, 0.045, 0.04, 0.08, 0.42, 0.9, -0.2, '#ece9e0', { seg: 8, ao: false });

  /* ---- 4 round stone stools ---- */
  for (const [ox, oz] of [[-0.82, -0.2], [0.82, -0.2], [-0.2, 0.82], [0.4, 0.8]] as Array<[number, number]>) {
    addCyl(S.matte, 0.2, 0.17, 0.42, ox, 0.19, oz, '#b1aca0', { seg: 12 });
    addCyl(S.matte, 0.21, 0.21, 0.05, ox, 0.61, oz, '#c2bdb0', { seg: 12, ao: false });
  }

  /* ---- wooden park bench facing the river (+Z) ---- */
  const benchX = -2.55;
  const benchZ = -0.25;
  for (const legX of [-0.85, 0.85]) {
    addBox(S.matte, 0.08, 0.46, 0.5, benchX + legX, 0.19, benchZ, '#3f4d46');
    addBox(S.matte, 0.08, 0.5, 0.08, benchX + legX, 0.62, benchZ - 0.24, '#3f4d46');
    addBox(S.matte, 0.08, 0.2, 0.48, benchX + legX, 0.65, benchZ, '#3f4d46');
  }
  for (let s = 0; s < 4; s += 1) {
    addBox(S.matte, 2.0, 0.05, 0.1, benchX, 0.65, benchZ - 0.18 + s * 0.12, '#9c7448');
  }
  for (let s = 0; s < 3; s += 1) {
    addBox(S.matte, 2.0, 0.1, 0.05, benchX, 0.8 + s * 0.15, benchZ - 0.27, '#967044');
  }

  /* ---- chalkboard label ---- */
  addChalkboard(S, 'chessLabel', 1.18, 0.65, -0.28);

  /* ---- extra chess pieces, teapot & newspaper on the bench ---- */
  piece(0.1, 0.22, '#a82c26', 0.08);
  piece(-0.18, 0.02, '#2c2824', 0.12);
  piece(0.22, -0.2, '#a82c26', 0.1);
  piece(0.0, 0.26, '#2c2824', 0.09);
  addCyl(S.matte, 0.07, 0.085, 0.11, -0.36, 0.9, 0.3, '#d9d4c8', { seg: 10, ao: false });
  addCyl(S.matte, 0.03, 0.04, 0.035, -0.36, 1.01, 0.3, '#c9a03a', { seg: 8, ao: false });
  addBoxC(S.matte, 0.14, 0.025, 0.03, -0.28, 0.96, 0.3, '#d9d4c8', { rz: 0.6, ao: false });
  addBox(S.matte, 0.42, 0.015, 0.28, benchX + 0.45, 0.705, benchZ + 0.06, '#e9e5d8', { ao: false });
  addBox(S.matte, 0.34, 0.012, 0.05, benchX + 0.45, 0.722, benchZ + 0.14, '#6b6e70', { ao: false });
  addStool(S, -0.98, 0.56, '#3f6fa6');

  /* ---- pair of garden lantern posts with a festoon string overhead ---- */
  for (const sx of [-1, 1]) {
    const lpx = sx < 0 ? -3.55 : 2.3;
    addBox(S.matte, 0.46, 0.12, 0.46, lpx, 0.17, -1.25, '#8a8378', { ao: false });
    addLampPost(S, lpx, -1.25, 0.19, 2.35, -sx * 0.35, 0, { poleColor: '#514a42', bulbColor: '#ffd88a', lantern: true, lanternR: 0.15 });
    S.rect(lpx - 0.12, -1.37, lpx + 0.12, -1.13);
  }
  addBulbString(S, [-3.2, 2.62, -1.25], [1.95, 2.62, -1.25], 0.32, 7, '#ffd88a', 0.055);
  addPlanter(S, -3.5, 0.19, 0.95, 1.0);
  addPlanter(S, 2.22, 0.19, 1.25, 0.9);
  S.rect(-3.7, 0.75, -3.3, 1.15);
  S.rect(2.04, 1.07, 2.4, 1.43);

  /* ---- colliders ---- */
  S.rect(-1.1, -1.1, 1.1, 1.1);
  S.rect(-3.7, -0.62, -1.4, 0.12);
}

/* -------------------------------------------------------------------------- */
/* Scene 4d — 鱼台大米 / 现磨豆浆 stall (湖陵二路 plaza apron by 孝贤广场)        */
/* -------------------------------------------------------------------------- */

function buildRiceSoyStall(S: SceneLocal): void {
  // Ground tarp / mat (rides on top of the +0.15 m sidewalk)
  addPrism(S.matte, [[-2.1, -1.1], [2.2, -1.1], [2.2, 1.3], [-2.1, 1.3]], 0.15, 0.19, '#78878f', '#93a0a6');
  // Long wooden table (legs stop at the tabletop underside)
  addBox(S.matte, 2.0, 0.08, 0.86, 0, 0.76, 0.05, '#ab8455');
  for (const lx of [-0.9, 0.9]) {
    for (const lz of [-0.34, 0.34]) addBox(S.matte, 0.08, 0.64, 0.08, lx, 0.12, 0.05 + lz, '#7c5e3c');
  }
  // Burlap rice sacks
  const sack = (sx: number, sz: number, col: string, r = 0.25): void => {
    addSphere(S.matte, r, sx, 0.84 + r * 0.62, sz, col, { ws: 10, hs: 7, sy: 0.8, sz: 0.9 });
    addCyl(S.matte, 0.07, 0.1, 0.12, sx, 0.84 + r * 1.25, sz, '#8f7751', { seg: 8, ao: false });
  };
  sack(-0.62, 0.05, '#cdb98e');
  sack(-0.12, 0.18, '#c4ae80', 0.22);
  // Steel rice bins with rice mounds
  for (const [bxp, bzp, c] of [[0.35, 0.02, '#b9bdc1'], [0.82, 0.06, '#a9aeb3']] as Array<[number, number, string]>) {
    addCyl(S.matte, 0.24, 0.2, 0.34, bxp, 0.84, bzp, c, { seg: 14 });
    addSphere(S.matte, 0.2, bxp, 1.17, bzp, '#f0ebe0', { ws: 10, hs: 5, sy: 0.35, ao: false });
  }
  // Soy milk dispenser on side table
  addBox(S.matte, 0.9, 0.045, 0.62, -1.5, 0.6, 0.35, '#a98254');
  for (const lx of [-0.38, 0.38]) {
    for (const lz of [-0.24, 0.24]) addBox(S.matte, 0.055, 0.47, 0.055, -1.5 + lx, 0.13, 0.35 + lz, '#6f5538');
  }
  addCyl(S.matte, 0.23, 0.23, 0.5, -1.55, 0.645, 0.35, '#c5c9cd', { seg: 14 });
  addCyl(S.matte, 0.24, 0.24, 0.06, -1.55, 1.13, 0.35, '#9ea3a8', { seg: 14 });
  addBox(S.matte, 0.08, 0.12, 0.08, -1.55, 0.56, 0.61, '#7a8086', { ao: false }); // tap
  for (let k = 0; k < 3; k += 1) {
    addCyl(S.matte, 0.04, 0.035, 0.09, -1.16 + k * 0.11, 0.645, 0.24, '#efede7', { seg: 8, ao: false });
  }
  // Blue/white umbrella
  addUmbrella(S, -0.1, 0.1, 2.5, 1.62, '#2b6cb3', '#eceee9');
  // Red crate with greens
  addCrate(S, 1.65, 0.13, 0.32, '#c62e2c', ['#527f3c', '#62924b']);
  // Stools
  addStool(S, 1.25, 0.95, '#c9492f');
  addStool(S, -0.9, 1.0, '#3f6fa6');
  // Chalkboard
  addChalkboard(S, 'stallRice', 1.75, 1.1, -0.12);
  // Warm stall lighting: lamp post + festoon over the umbrella front
  addLampPost(S, 2.15, 0.15, 0.11, 2.3, -0.45, 0.1, { poleColor: '#4a4f54', bulbColor: '#ffd88a' });
  addBulbString(S, [-1.4, 2.06, 1.0], [1.25, 2.06, 1.0], 0.24, 5, '#ffd88a', 0.052);
  // Glass jars of soy beans, stacked paper cups, scoop & price cards
  for (const [jx, jc] of [[-0.86, '#d9b14a'], [-0.56, '#6f9a58'], [-0.26, '#c9a26b']] as Array<[number, string]>) {
    addCyl(S.matte, 0.075, 0.08, 0.2, jx, 0.84, 0.44, '#c7d2d6', { seg: 10 });
    addCyl(S.matte, 0.062, 0.062, 0.05, jx, 0.9, 0.44, jc, { seg: 10, ao: false });
    addCyl(S.matte, 0.085, 0.085, 0.03, jx, 1.04, 0.44, '#8a6a45', { seg: 10, ao: false });
  }
  addCyl(S.matte, 0.045, 0.05, 0.26, -1.24, 0.645, 0.52, '#efece3', { seg: 10, ao: false });
  addCyl(S.matte, 0.03, 0.035, 0.18, 0.56, 1.17, 0.0, '#b79a6c', { seg: 8, ao: false });
  addBox(S.matte, 0.2, 0.12, 0.015, 0.35, 1.16, 0.2, '#f3efe2', { ao: false, rx: -0.2 });
  addBox(S.matte, 0.16, 0.03, 0.018, 0.35, 1.24, 0.2, '#c62e2c', { ao: false, rx: -0.2 });
  // Extra rice sack on the tarp
  addSphere(S.matte, 0.2, 1.52, 0.35, -0.42, '#cdb98e', { ws: 10, hs: 7, sy: 0.8, ao: false });
  addCyl(S.matte, 0.06, 0.09, 0.1, 1.52, 0.51, -0.42, '#8f7751', { seg: 8, ao: false });
  // Collider
  S.rect(-2.05, -0.68, 2.2, 0.72);
}

/* -------------------------------------------------------------------------- */
/* Scene 4e — Seasonal fruit stand (鱼新一路 south sidewalk toward 人民商场)    */
/* -------------------------------------------------------------------------- */

function buildFruitStand(S: SceneLocal): void {
  const rz = 0.15;
  // Display table (legs stop at the tabletop underside)
  addBox(S.matte, 2.2, 0.07, 0.8, 0, 0.74, rz, '#a98254');
  for (const lx of [-0.98, 0.98]) {
    for (const lz of [-0.22, 0.48]) addBox(S.matte, 0.08, 0.61, 0.08, lx, 0.13, rz + lz * 0.7, '#7c5e3c');
  }
  // Front row crates with fruit mounds
  const crateCols = ['#c62e2c', '#2f6fb5', '#c62e2c'];
  for (let i = 0; i < 3; i += 1) {
    const cx = -0.72 + i * 0.72;
    addBox(S.matte, 0.62, 0.24, 0.5, cx, 0.81, rz - 0.05, crateCols[i]!);
    const fc = i === 0 ? '#d98a2b' : i === 1 ? '#3c7d46' : '#b92f2f';
    for (let k = 0; k < 6; k += 1) {
      const fc2 = k % 2 === 0 ? fc : i === 0 ? '#e8a13d' : '#efd36b';
      addSphere(S.matte, 0.095, cx - 0.18 + (k % 3) * 0.18, 1.08 + Math.floor(k / 3) * 0.08, rz - 0.12 + Math.floor(k / 3) * 0.12, fc2, { ws: 7, hs: 5, ao: false });
    }
  }
  // Upper tier (supported on two riser posts seated in the crate gaps so it
  // never floats behind the tabletop)
  const tierZ = rz - 0.26;
  addBox(S.matte, 2.1, 0.06, 0.36, 0, 1.1, tierZ, '#96734a');
  for (const px of [-0.36, 0.36]) {
    addBox(S.matte, 0.07, 0.29, 0.1, px, 0.81, tierZ, '#7c5e3c');
  }
  for (let i = 0; i < 2; i += 1) {
    const cx = -0.5 + i * 1.0;
    addBox(S.matte, 0.86, 0.22, 0.32, cx, 1.16, tierZ, '#c62e2c');
    for (let k = 0; k < 4; k += 1) {
      addSphere(S.matte, 0.09, cx - 0.28 + k * 0.18, 1.4, tierZ, k % 2 === 0 ? '#e8c84a' : '#d9a13a', { ws: 7, hs: 5, ao: false });
    }
  }
  // Low bench with scales & paper bags
  addBox(S.matte, 0.8, 0.5, 0.5, 1.72, 0.13, 0.25, '#a98254');
  addBox(S.matte, 0.44, 0.22, 0.36, 1.75, 0.63, 0.25, '#3e5d7a');
  addCyl(S.matte, 0.16, 0.14, 0.05, 1.75, 0.85, 0.25, '#c7ccd0', { seg: 12 });
  // Ground crates with watermelons & melons
  addCrate(S, -1.35, 0.13, 0.52, '#c62e2c');
  addSphere(S.matte, 0.16, -1.45, 0.55, 0.52, '#2f6c3a', { ws: 8, hs: 5, sy: 0.85, ao: false });
  addSphere(S.matte, 0.16, -1.22, 0.55, 0.52, '#3c7d46', { ws: 8, hs: 5, sy: 0.85, ao: false });
  addCrate(S, -1.3, 0.13, 0.0, '#2f6fb5');
  // Green/white umbrella
  addUmbrella(S, 0, rz, 2.5, 1.66, '#3b7d4c', '#efe9d8');
  // Stools
  addStool(S, 1.25, 1.02, '#3f6fa6');
  addStool(S, -0.2, 1.18, '#c9492f');
  // Chalkboard
  addChalkboard(S, 'stallFruit', -1.55, 1.12, 0.15);
  // Warm stall lighting: festoon bulbs strung rim-to-rim under the umbrella front
  addBulbString(S, [-1.36, 2.08, 1.1], [1.36, 2.08, 1.1], 0.26, 5, '#ffd88a', 0.052);
  // Price cards clipped to the crates, paper-bag stack, apple basket & extra crate
  for (const [px, pc] of [[-0.72, '#c62e2c'], [0, '#b8871f'], [0.72, '#c62e2c']] as Array<[number, string]>) {
    addBox(S.matte, 0.22, 0.13, 0.015, px, 1.0, rz + 0.22, '#f3efe2', { ao: false });
    addBox(S.matte, 0.17, 0.035, 0.02, px, 1.08, rz + 0.22, pc, { ao: false });
  }
  for (let k = 0; k < 4; k += 1) {
    addBox(S.matte, 0.26, 0.02, 0.2, 1.4, 0.63 + k * 0.024, 0.42, '#e8dfc8', { ao: false });
  }
  addCyl(S.matte, 0.25, 0.2, 0.3, -0.82, 0.13, 0.65, '#b48a58', { seg: 12 });
  for (let k = 0; k < 6; k += 1) {
    const ang = (k / 6) * Math.PI * 2;
    addSphere(S.matte, 0.075, -0.82 + Math.cos(ang) * 0.11, 0.46, 0.65 + Math.sin(ang) * 0.11, k % 2 === 0 ? '#c8372f' : '#d9a13a', { ws: 7, hs: 5, ao: false });
  }
  addCrate(S, 1.45, 0.13, -0.36, '#2f6fb5', ['#e8a13d', '#d9762b']);
  // Collider
  S.rect(-1.72, -0.62, 2.15, 1.1);
}

/* -------------------------------------------------------------------------- */
/* Scene 5 — 谷亭老城街巷 (rd_0048) living-alley micro-scenes                   */
/* -------------------------------------------------------------------------- */

/* ---- Old-town architectural craft kit (Wave 10) ------------------------- */
/* Grey-brick half-relief courses, timber lattice windows (木格窗), red       */
/* paper-cut lozenges and grey-brick corbelled eave cornice — shared by the   */
/* Shot 13 wall-dressing extension and the corrugated depot dressing.         */

const BRICK_TONES = ['#8e9091', '#989a9b', '#858788', '#939596'] as const;

interface BrickOpts {
  rows?: number;
  unit?: number;
  mortar?: string;
  tones?: readonly string[];
}

/**
 * Grey-brick half-relief courses on a +Z-facing wall plane. `backZ` is the
 * recessed back plane (embedded into the host wall); brick faces sit at
 * `backZ + proud` while the mortar backing slab stays at 0.55·proud proud,
 * giving real brick-and-mortar relief with staggered perpend joints.
 */
function addBrickCourses(
  S: SceneLocal,
  cx: number,
  yBottom: number,
  height: number,
  width: number,
  backZ: number,
  proud: number,
  opts: BrickOpts = {},
): void {
  const rows = Math.max(1, opts.rows ?? Math.max(1, Math.round(height / 0.26)));
  const rh = height / rows;
  const unit = opts.unit ?? 0.25;
  const tones = opts.tones ?? BRICK_TONES;
  addBox(S.matte, width, height, proud * 0.55, cx, yBottom, backZ + proud * 0.275, opts.mortar ?? '#5b5c5b');
  const xLeft = cx - width / 2;
  const xRight = cx + width / 2;
  for (let r = 0; r < rows; r += 1) {
    const y = yBottom + r * rh;
    const h = rh - 0.024;
    let x = xLeft;
    let k = 0;
    if (r % 2 === 1) {
      const w = unit * 0.5 - 0.012;
      addBox(S.matte, w, h, proud, x + w / 2, y + 0.012, backZ + proud * 0.5, tones[(r + 1) % tones.length]!, {
        ao: false,
      });
      x += unit * 0.5;
      k = 1;
    }
    while (x < xRight - 0.02) {
      const w = Math.min(unit - 0.024, xRight - x - 0.006);
      if (w > 0.03) {
        addBox(S.matte, w, h, proud, x + w / 2, y + 0.012, backZ + proud * 0.5, tones[(r + k) % tones.length]!, {
          ao: false,
        });
      }
      x += unit;
      k += 1;
    }
  }
}

/** Same brick-course relief on a +X-facing plane (gable ends); courses run along Z. */
function addBrickCoursesX(
  S: SceneLocal,
  lzCenter: number,
  yBottom: number,
  height: number,
  depth: number,
  backX: number,
  proud: number,
  opts: BrickOpts = {},
): void {
  const rows = Math.max(1, opts.rows ?? Math.max(1, Math.round(height / 0.26)));
  const rh = height / rows;
  const unit = opts.unit ?? 0.25;
  const tones = opts.tones ?? BRICK_TONES;
  addBox(S.matte, proud * 0.55, height, depth, backX + proud * 0.275, yBottom, lzCenter, opts.mortar ?? '#5b5c5b');
  const zLeft = lzCenter - depth / 2;
  const zRight = lzCenter + depth / 2;
  for (let r = 0; r < rows; r += 1) {
    const y = yBottom + r * rh;
    const h = rh - 0.024;
    let z = zLeft;
    let k = 0;
    if (r % 2 === 1) {
      const w = unit * 0.5 - 0.012;
      addBox(S.matte, proud, h, w, backX + proud * 0.5, y + 0.012, z + w / 2, tones[(r + 1) % tones.length]!, {
        ao: false,
      });
      z += unit * 0.5;
      k = 1;
    }
    while (z < zRight - 0.02) {
      const w = Math.min(unit - 0.024, zRight - z - 0.006);
      if (w > 0.03) {
        addBox(S.matte, proud, h, w, backX + proud * 0.5, y + 0.012, z + w / 2, tones[(r + k) % tones.length]!, {
          ao: false,
        });
      }
      z += unit;
      k += 1;
    }
  }
}

interface LatticeOpts {
  cols?: number;
  rows?: number;
  timber?: string;
  glass?: string;
  glow?: string;
}

/**
 * Timber lattice window (木格窗) built from stacked layers: timber frame,
 * dark glazing, warm interior glow and a raised mullion grid + centre 方胜
 * diamond. `face: 'z'` builds on a +Z-facing wall at (cx, backZ); `face: 'x'`
 * builds on a +X-facing gable at (backX, cz). `w`/`h` are outer frame sizes.
 */
function addLatticeWindow(
  S: SceneLocal,
  cx: number,
  yBottom: number,
  w: number,
  h: number,
  back: number,
  face: 'z' | 'x',
  opts: LatticeOpts = {},
): void {
  const timber = opts.timber ?? '#4a3423';
  const cols = Math.max(1, opts.cols ?? 2);
  const rows = Math.max(1, opts.rows ?? 3);
  const boxAt = (
    bucket: GeometryBucket,
    bw: number,
    bh: number,
    bd: number,
    yb: number,
    along: number,
    deep: number,
    color: ColorSpec,
    ao = true,
  ): void => {
    if (face === 'z') addBox(bucket, bw, bh, bd, along, yb, deep, color, { ao });
    else addBox(bucket, bd, bh, bw, deep, yb, along, color, { ao });
  };
  const barAt = (
    bw: number,
    bh: number,
    bd: number,
    yc: number,
    along: number,
    deep: number,
    color: ColorSpec,
    angle: number,
  ): void => {
    if (face === 'z') addBoxC(S.matte, bw, bh, bd, along, yc, deep, color, { rz: angle, ao: false });
    else addBoxC(S.matte, bd, bh, bw, deep, yc, along, color, { rx: -angle, ao: false });
  };
  // Layer 1: outer timber frame.
  boxAt(S.matte, w, h, 0.10, yBottom, cx, back + 0.05, timber);
  // Layer 2: dark glazing + warm interior glow pane.
  const yIn = yBottom + 0.05;
  const wIn = w - 0.10;
  const hIn = h - 0.10;
  boxAt(S.gloss, wIn, hIn, 0.035, yIn, cx, back + 0.105, opts.glass ?? '#1f303c', false);
  boxAt(S.emissive, wIn - 0.10, hIn - 0.10, 0.02, yIn + 0.05, cx, back + 0.132, opts.glow ?? '#ffe2ae', false);
  // Layer 3: raised lattice mullions proud of the glow.
  const barD = 0.045;
  const barZ = back + 0.158;
  const barT = Math.max(0.026, Math.min(wIn, hIn) * 0.055);
  for (let i = 1; i < cols; i += 1) {
    const along = cx + (i / cols - 0.5) * wIn;
    boxAt(S.matte, barT, hIn, barD, yIn, along, barZ, timber, false);
  }
  for (let j = 1; j < rows; j += 1) {
    const yb = yIn + (hIn * j) / rows - barT / 2;
    boxAt(S.matte, wIn, barT, barD, yb, cx, barZ, timber, false);
  }
  // Centre 方胜 diamond: four mitred bars whose corners meet the cell grid.
  const dd = Math.min((wIn / cols) * 0.42, (hIn / rows) * 0.44, 0.14);
  const cyMid = yIn + hIn * 0.5;
  const hd = dd / 2;
  const dLen = dd * Math.SQRT2;
  const dT = barT * 0.82;
  barAt(dLen, dT, barD, cyMid - hd, cx + hd, barZ, timber, Math.PI / 4);
  barAt(dLen, dT, barD, cyMid + hd, cx - hd, barZ, timber, Math.PI / 4);
  barAt(dLen, dT, barD, cyMid + hd, cx + hd, barZ, timber, -Math.PI / 4);
  barAt(dLen, dT, barD, cyMid - hd, cx - hd, barZ, timber, -Math.PI / 4);
}

/**
 * Red paper-cut lozenge (剪纸菱花): layered red / gold / deep-red squares
 * rotated 45° with a gold centre dot. `face: 'z'` at (along=x, depth=z);
 * `face: 'x'` at (along=z, depth=x). `depth` is the host surface plane.
 */
function addPaperCutLozenge(
  S: SceneLocal,
  face: 'z' | 'x',
  along: number,
  y: number,
  depth: number,
  size: number,
): void {
  const layers: Array<[number, number, string]> = [
    [1.0, 0.008, '#c62b20'],
    [0.7, 0.02, '#e2bd6a'],
    [0.44, 0.03, '#a81f17'],
    [0.16, 0.039, '#e2bd6a'],
  ];
  for (const [k, off, color] of layers) {
    if (face === 'z') {
      addBoxC(S.matte, size * k, size * k, 0.014, along, y, depth + off, color, { rz: Math.PI / 4, ao: false });
    } else {
      addBoxC(S.matte, 0.014, size * k, size * k, depth + off, y, along, color, { rx: Math.PI / 4, ao: false });
    }
  }
}

/** Small gold diamond accent (couplet / plaque ornament). */
function addGoldLozenge(
  S: SceneLocal,
  along: number,
  y: number,
  z: number,
  size: number,
  color = '#d9b65a',
): void {
  addBoxC(S.matte, size, size, 0.014, along, y, z, color, { rz: Math.PI / 4, ao: false });
}

/**
 * Grey-brick corbelled eave cornice: two brick courses, a raised dentil /
 * corbel row, grey tile coping and a pale drip lip. Total height 0.83 m.
 */
function addBrickEaveCornice(
  S: SceneLocal,
  cx: number,
  yBottom: number,
  width: number,
  backZ: number,
  proud = 0.14,
): void {
  addBrickCourses(S, cx, yBottom, 0.5, width, backZ, proud, { rows: 2 });
  const n = Math.max(4, Math.round(width / 0.26));
  const step = width / n;
  const dentZ = backZ + proud + 0.08;
  for (let i = 0; i < n; i += 1) {
    const dx = cx - width / 2 + step * (i + 0.5);
    addBox(S.matte, step * 0.62, 0.14, 0.12, dx, yBottom + 0.5, dentZ, i % 2 === 0 ? '#96989a' : '#7f8183');
    addBox(S.matte, step * 0.62, 0.04, 0.13, dx, yBottom + 0.5, dentZ, '#a6a8a9', { ao: false });
  }
  const zc = backZ + proud * 0.5 + 0.05;
  addBox(S.matte, width + 0.14, 0.13, 0.42, cx, yBottom + 0.64, zc, '#57534c');
  addBox(S.matte, width + 0.18, 0.045, 0.46, cx, yBottom + 0.64, zc, '#6f6b63', { ao: false });
  addBox(S.matte, width + 0.1, 0.06, 0.18, cx, yBottom + 0.77, zc, '#45423d');
}

/* ---- Wave 11 old-town street-craft kit: tiled eaves, cloth shop flags, ---- */
/* ---- clay wine jars, bamboo steamer stacks -------------------------------- */

/**
 * Grey-tile overhanging eave (青瓦出檐): a pitched tile slab overhanging the
 * shopfront, standing 筒瓦 ribs, round eave-end tile caps (瓦当), a timber
 * front purlin + rafter tails under the slab, a straight drip fascia and a
 * 脊瓦 ridge row with raised ridge knobs. `backZ` is the high edge on the
 * wall plane, `backY` its height; the slope falls `run` metres toward the
 * street (+Z). In the matte bucket → casts crisp shadows (castShadow = true).
 */
function addTileEave(
  S: SceneLocal,
  cx: number,
  width: number,
  backZ: number,
  backY: number,
  opts: { run?: number; pitch?: number; tile?: string; tileDark?: string; timber?: string } = {},
): void {
  const run = opts.run ?? 0.86;
  const pitch = opts.pitch ?? 0.266;
  const A = Math.atan2(pitch, run);
  const slopeLen = Math.hypot(run, pitch);
  const tile = opts.tile ?? '#55514c';
  const tileDark = opts.tileDark ?? '#433f3a';
  const timber = opts.timber ?? '#5c432c';
  const cz = backZ + run / 2;
  const cy = backY - pitch / 2 + 0.035;
  // Sloped tile slab.
  addBoxC(S.matte, width, 0.07, slopeLen + 0.04, cx, cy, cz, tile, { rx: A });
  // Standing tile ribs + round eave-end tile caps (瓦当).
  const n = Math.max(5, Math.round(width / 0.28));
  const step = (width - 0.2) / (n - 1);
  for (let i = 0; i < n; i += 1) {
    const rx = cx - width / 2 + 0.1 + i * step;
    addBoxC(S.matte, 0.068, 0.038, slopeLen, rx, cy + 0.048, cz, tileDark, { rx: A, ao: false });
    addCylC(S.matte, 0.042, 0.042, 0.055, rx, backY - pitch + 0.015, backZ + run - 0.005, '#4b4742', {
      rx: Math.PI / 2,
      seg: 8,
      ao: false,
    });
  }
  // Front drip fascia board + timber purlin + rafter tails under the slab.
  addBox(S.matte, width + 0.02, 0.065, 0.075, cx, backY - pitch - 0.075, backZ + run + 0.01, '#45423d');
  addBox(S.matte, width - 0.12, 0.06, 0.075, cx, backY - pitch * 0.82 - 0.055, backZ + run * 0.86, timber, { ao: false });
  const nr = Math.max(4, Math.round(width / 0.42));
  for (let i = 0; i < nr; i += 1) {
    const rx = cx - width / 2 + 0.16 + (i * (width - 0.32)) / (nr - 1);
    addBoxC(S.matte, 0.055, 0.06, slopeLen - 0.08, rx, cy - 0.058, cz - 0.02, timber, { rx: A, ao: false });
  }
  // Ridge tiles (脊瓦) + raised ridge knobs along the high edge.
  addBox(S.matte, width + 0.04, 0.085, 0.15, cx, backY + 0.02, backZ + 0.04, '#45423d');
  const nk = Math.max(3, Math.round(width / 0.58));
  for (let i = 0; i < nk; i += 1) {
    const kx = cx - width / 2 + 0.2 + (i * (width - 0.4)) / Math.max(1, nk - 1);
    addBox(S.matte, 0.12, 0.07, 0.15, kx, backY + 0.1, backZ + 0.04, '#4b4742', { ao: false });
  }
}

/**
 * Old-town glazed clay wine jar (老酒坛): bulging dark-glazed belly, foot
 * ring, shoulder band, neck + lip, red cloth-sealed mouth tied with gold cord
 * and a red paper-cut 酒 lozenge on the street-facing (+Z) belly. Its lowest
 * point rests exactly on `yBase`.
 */
function addWineJar(S: SceneLocal, x: number, yBase: number, z: number, r: number, h: number, glaze = '#4a3b30'): void {
  addCyl(S.matte, r * 0.62, r * 0.56, Math.max(0.045, h * 0.12), x, yBase, z, '#3a2e26', { seg: 12 });
  const bellySy = (h * 0.86) / (2 * r);
  const bellyCy = yBase + r * bellySy; // sphere bottom exactly at yBase
  addSphere(S.matte, r, x, bellyCy, z, glaze, { ws: 12, hs: 8, sy: bellySy, ao: false });
  addCyl(S.matte, r * 0.5, r * 0.68, h * 0.08, x, yBase + h * 0.76, z, '#5c4a3c', { seg: 12, ao: false });
  addCyl(S.matte, r * 0.42, r * 0.52, h * 0.1, x, yBase + h * 0.84, z, '#3f3129', { seg: 12 });
  addCyl(S.matte, r * 0.5, r * 0.5, 0.035, x, yBase + h * 0.915, z, '#342821', { seg: 12, ao: false });
  // red cloth seal cap + gold cord tie + top knot
  addCyl(S.matte, r * 0.46, r * 0.54, 0.07, x, yBase + h * 0.925, z, '#b4291f', { seg: 12, ao: false });
  addSphere(S.matte, r * 0.42, x, yBase + h * 0.995, z, '#c23226', { ws: 10, hs: 6, sy: 0.55, ao: false });
  addCyl(S.matte, r * 0.56, r * 0.56, 0.028, x, yBase + h * 0.935, z, '#d9b65a', { seg: 12, ao: false });
  // red paper-cut 酒 label lozenge proud of the belly surface
  addPaperCutLozenge(S, 'z', x, yBase + h * 0.44, z + r * 0.97, Math.min(0.17, r * 0.82));
}

/** Stack of round bamboo steamers (竹蒸笼) — layered hoops + woven seams + lid. */
function addSteamerStack(S: SceneLocal, sx: number, sz: number, baseY: number, layers: number, r = 0.25): void {
  for (let L = 0; L < layers; L += 1) {
    const y = baseY + L * 0.14;
    addCyl(S.matte, r, r, 0.112, sx, y, sz, L % 2 === 0 ? '#c7a367' : '#b9935a', { seg: 14 });
    addCyl(S.matte, r * 1.08, r * 1.08, 0.035, sx, y + 0.112, sz, '#d9bd83', { seg: 14, ao: false });
    addCyl(S.matte, r * 1.02, r * 1.02, 0.018, sx, y + 0.075, sz, '#8f6f3f', { seg: 14, ao: false });
  }
  const topY = baseY + layers * 0.14;
  addCyl(S.matte, r * 0.32, r * 1.06, 0.13, sx, topY, sz, '#b59058', { seg: 14 });
  addSphere(S.matte, r * 0.16, sx, topY + 0.15, sz, '#8f6f3f', { ws: 6, hs: 4, ao: false });
}

/**
 * Hanging fabric shop flag (酒旗 / 茶旗) on a projecting timber pole: pole
 * from the wall/eave out over the walkway at `poleY`, cloth banner hanging
 * below from a top rod to a weighted bottom rod with red tassels. The banner
 * face is a canonical +Z sign plane (upright, un-mirrored) backed by a plain
 * cloth-coloured box so it reads from both sides. `wallZ` is the anchor plane
 * on the bay; `reach` keeps the pole tip behind z = -0.94.
 */
function addShopFlag(
  S: SceneLocal,
  key: 'flagWine' | 'flagTea',
  x: number,
  wallZ: number,
  poleY: number,
  opts: { reach?: number; cloth?: string } = {},
): void {
  const reach = opts.reach ?? 0.82;
  const cloth = opts.cloth ?? '#c9a45c';
  const poleColor = '#5c432c';
  const frontZ = wallZ + reach;
  // projecting timber pole + upturned iron tip + diagonal timber brace
  addBox(S.matte, 0.065, 0.065, reach + 0.24, x, poleY - 0.032, wallZ + (reach + 0.24) / 2, poleColor);
  addCylC(S.matte, 0.036, 0.036, 0.09, x, poleY - 0.032, wallZ + reach + 0.22, '#3f3a34', { seg: 8, ao: false });
  addSegmentBox(S.matte, [x, poleY - 0.36, wallZ + 0.02], [x, poleY - 0.03, wallZ + reach * 0.62], 0.036, poleColor, { ao: false });
  addBox(S.matte, 0.12, 0.22, 0.05, x, poleY - 0.11, wallZ + 0.03, '#4a4038', { ao: false });
  // banner: top rod, cloth backing, sign face, bottom rod + tassels
  const topY = poleY - 0.065;
  addBox(S.matte, 0.52, 0.045, 0.05, x, topY - 0.045, frontZ, '#4a3a2c', { ao: false });
  addBox(S.matte, 0.44, 0.856, 0.02, x, topY - 0.05 - 0.856, frontZ - 0.004, cloth, { ao: false });
  S.signPlane(key, 0.44, 0.856, x, topY - 0.05 - 0.428, frontZ + 0.012);
  addBox(S.matte, 0.5, 0.04, 0.045, x, topY - 0.05 - 0.856 - 0.03, frontZ - 0.002, '#4a3a2c', { ao: false });
  for (const tx of [-0.16, 0, 0.16]) {
    addCyl(S.matte, 0.012, 0.02, 0.12, x + tx, topY - 0.05 - 0.856 - 0.15, frontZ - 0.002, '#b4291f', { seg: 5, ao: false });
  }
}

/**
 * Smaller cloth banner hung from a pre-existing awning-edge pole / crossbar
 * at (x, topY, z) — used for the 老城茶铺 茶旗 hanging in front of the tea
 * house entrance (same canonical +Z upholstered sign plane, un-mirrored).
 */
function addHangingBanner(S: SceneLocal, key: 'flagWine' | 'flagTea', x: number, topY: number, z: number, cloth: string): void {
  addBox(S.matte, 0.52, 0.045, 0.05, x, topY - 0.045, z, '#4a3a2c', { ao: false });
  addBox(S.matte, 0.44, 0.856, 0.02, x, topY - 0.05 - 0.856, z - 0.004, cloth, { ao: false });
  S.signPlane(key, 0.44, 0.856, x, topY - 0.05 - 0.428, z + 0.012);
  addBox(S.matte, 0.5, 0.04, 0.045, x, topY - 0.05 - 0.856 - 0.03, z - 0.002, '#4a3a2c', { ao: false });
  for (const tx of [-0.16, 0, 0.16]) {
    addCyl(S.matte, 0.012, 0.02, 0.12, x + tx, topY - 0.05 - 0.856 - 0.15, z - 0.002, '#b4291f', { seg: 5, ao: false });
  }
}

/** Round woven bamboo basket with an optional produce mound. */
function addBasket(
  S: SceneLocal,
  x: number,
  yBottom: number,
  z: number,
  r: number,
  color = '#b58a52',
  fill?: string[],
): void {
  const h = r * 0.62;
  addCyl(S.matte, r, r * 0.82, h, x, yBottom, z, color, { seg: 12 });
  addCyl(S.matte, r * 1.06, r * 1.06, Math.max(0.035, h * 0.14), x, yBottom + h - 0.02, z, '#c9a366', { seg: 12, ao: false });
  if (fill && fill.length > 0) {
    for (let i = 0; i < 5; i += 1) {
      const a = (i / 5) * Math.PI * 2 + 0.4;
      const d = i === 0 ? 0 : r * 0.42;
      addSphere(
        S.matte,
        r * 0.3,
        x + Math.cos(a) * d,
        yBottom + h + r * 0.12,
        z + Math.sin(a) * d,
        fill[i % fill.length]!,
        { ws: 7, hs: 5, sy: 0.85, ao: false },
      );
    }
  }
}

/** Striped lean-to cloth awning sloping from a wall (z = wallZ) out to the street. */
function addClothAwning(
  S: SceneLocal,
  cx: number,
  wallZ: number,
  reach: number,
  yWall: number,
  yFront: number,
  width: number,
  colorA: string,
  colorB: string,
): void {
  const stripes = Math.max(4, Math.round(width / 0.42));
  const sw = width / stripes;
  const rise = yWall - yFront;
  const len = Math.hypot(reach, rise);
  const ang = Math.atan2(rise, reach);
  for (let i = 0; i < stripes; i += 1) {
    const sx = cx - width / 2 + sw * (i + 0.5);
    addBoxC(S.matte, sw + 0.012, 0.035, len, sx, (yWall + yFront) / 2, wallZ + reach / 2, i % 2 === 0 ? colorA : colorB, {
      rx: ang,
      ao: false,
    });
  }
  // Front scalloped valance + timber support poles.
  addBox(S.matte, width + 0.04, 0.15, 0.03, cx, yFront - 0.15, wallZ + reach, colorA, { ao: false });
  for (const sx of [cx - width / 2 + 0.06, cx + width / 2 - 0.06]) {
    addCyl(S.matte, 0.028, 0.034, yFront - 0.2, sx, 0.15, wallZ + reach, '#6b4f33', { seg: 7 });
  }
}

/** Sagging clothesline with draped laundry / cloths between two anchors. */
function addLaundryLine(S: SceneLocal, a: Vec3, b: Vec3, sag: number, cloths: string[]): void {
  const segs = 8;
  let prev: Vec3 = a;
  for (let i = 1; i <= segs; i += 1) {
    const t = i / segs;
    const p: Vec3 = [
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t - sag * 4 * t * (1 - t),
      a[2] + (b[2] - a[2]) * t,
    ];
    addSegmentBox(S.matte, prev, p, 0.012, '#3a3a38', { ao: false });
    prev = p;
  }
  const alongX = Math.abs(b[0] - a[0]) >= Math.abs(b[2] - a[2]);
  cloths.forEach((col, i) => {
    const t = (i + 0.8) / (cloths.length + 0.6);
    const x = a[0] + (b[0] - a[0]) * t;
    const y = a[1] + (b[1] - a[1]) * t - sag * 4 * t * (1 - t);
    const z = a[2] + (b[2] - a[2]) * t;
    const h = 0.5 + (i % 3) * 0.12;
    const w = 0.34 + (i % 2) * 0.14;
    addBox(S.matte, alongX ? w : 0.025, h, alongX ? 0.025 : w, x, y - h - 0.02, z, col, { ao: false });
  });
}

/**
 * Parked rural cargo tricycle (三轮车): rear cargo bed + single steer wheel.
 *
 * Wave 10 silhouette pass: segment-built body-coloured mudguard arcs over
 * all three wheels (with mud flaps), layered tyres / rims / hub caps, ribbed
 * cargo bed with top rails, corner stakes, tailgate hinges, latch rod,
 * tail lamps and rear step bar, twin fork tubes, rubber handlebar grips,
 * round headlamp (emissive lens), finned engine block, exhaust + muffler,
 * chain guard, contoured saddle and kickstand. Tyre contact is unchanged:
 * every wheel centre sits at 0.15 + r so minY === 0.15 (sidewalk top).
 */
function addCargoTrike(S: SceneLocal, x: number, z: number): void {
  const G = 0.15; // sidewalk top (tyre contact plane)
  const wheel = (wx: number, wz: number, r: number): void => {
    const cy = G + r;
    addCylC(S.matte, r, r, 0.075, wx, cy, wz, '#1f2226', { rx: Math.PI / 2, seg: 14 });
    addCylC(S.matte, r * 0.82, r * 0.82, 0.086, wx, cy, wz, '#2b3034', { rx: Math.PI / 2, seg: 14, ao: false });
    addCylC(S.matte, r * 0.5, r * 0.5, 0.094, wx, cy, wz, '#b6babe', { rx: Math.PI / 2, seg: 10, ao: false });
    addCylC(S.matte, r * 0.2, r * 0.2, 0.1, wx, cy, wz, '#5f6468', { rx: Math.PI / 2, seg: 8, ao: false });
    // 5-spoke alloy accents on both wheel faces (all within the tyre radius).
    for (const side of [-1, 1]) {
      for (let k = 0; k < 5; k += 1) {
        const a = (k / 5) * Math.PI * 2 + 0.3;
        addBoxC(S.gloss, r * 0.62, r * 0.16, 0.014, wx + Math.cos(a) * r * 0.42, cy + Math.sin(a) * r * 0.42, wz + side * 0.056, k % 2 === 0 ? '#dfe3e6' : '#c9ced2', {
          rz: a,
          ao: false,
        });
      }
    }
  };
  const arcFender = (
    wx: number,
    cy: number,
    wz: number,
    rm: number,
    radial: number,
    depth: number,
    a0: number,
    a1: number,
    segs: number,
    toneA: string,
    toneB: string,
  ): void => {
    for (let i = 0; i < segs; i += 1) {
      const a = a0 + ((a1 - a0) * (i + 0.5)) / segs;
      const len = 2 * rm * Math.sin((a1 - a0) / (2 * segs)) + 0.014;
      addBoxC(S.matte, len, radial, depth, wx + Math.cos(a) * rm, cy + Math.sin(a) * rm, wz, i % 2 === 0 ? toneA : toneB, {
        rz: a + Math.PI / 2,
        ao: false,
      });
    }
  };
  // Two rear wheels (cargo axle) + single front wheel — tyres touch y = G exactly.
  wheel(x - 0.55, z - 0.43, 0.28);
  wheel(x - 0.55, z + 0.43, 0.28);
  wheel(x + 0.78, z, 0.26);
  // Rear axle beam + wheel-arch mudguards + mud flaps.
  addCylC(S.matte, 0.035, 0.035, 0.82, x - 0.55, G + 0.28, z, '#2e3438', { rx: Math.PI / 2, seg: 8 });
  for (const dz of [-0.43, 0.43]) {
    arcFender(x - 0.55, G + 0.28, z + dz, 0.34, 0.058, 0.12, 0.2, Math.PI - 0.2, 6, '#3f5b74', '#4f6d86');
    addBox(S.matte, 0.035, 0.16, 0.11, x - 0.88, 0.42, z + dz, '#2c3842', { ao: false });
  }
  // Front fender + mud flap.
  arcFender(x + 0.78, G + 0.26, z, 0.315, 0.052, 0.13, 0.7, Math.PI - 0.7, 5, '#4f6d86', '#3f5b74');
  addBox(S.matte, 0.035, 0.14, 0.11, x + 0.48, 0.4, z, '#37424a', { ao: false });
  // Under-bed chassis frame (longitudinal rails + cross members).
  for (const dz of [-0.32, 0.32]) addBox(S.matte, 0.86, 0.075, 0.06, x - 0.5, 0.585, z + dz, '#333c42');
  for (const dxr of [-0.12, -0.88]) addBox(S.matte, 0.06, 0.075, 0.9, x + dxr, 0.585, z, '#333c42');
  // Rear cargo bed with painted boards, top rails, corner stakes & tailgate trim.
  addBox(S.matte, 0.98, 0.09, 0.92, x - 0.5, 0.66, z, '#4f6d86');
  addBox(S.matte, 0.98, 0.26, 0.04, x - 0.5, 0.75, z + 0.45, '#3f5b74');
  addBox(S.matte, 0.98, 0.26, 0.04, x - 0.5, 0.75, z - 0.45, '#3f5b74');
  addBox(S.matte, 0.04, 0.26, 0.92, x - 0.98, 0.75, z, '#3f5b74');
  addBox(S.matte, 0.04, 0.34, 0.92, x - 0.02, 0.75, z, '#3f5b74'); // front headboard
  for (const dz of [-0.45, 0.45]) {
    addBox(S.matte, 1.0, 0.045, 0.065, x - 0.5, 1.01, z + dz, '#6b8aa3', { ao: false });
    addBox(S.matte, 0.94, 0.05, 0.025, x - 0.5, 0.855, z + dz + Math.sign(dz) * 0.03, '#35506a', { ao: false });
  }
  addBox(S.matte, 0.06, 0.045, 0.96, x - 0.98, 1.01, z, '#6b8aa3', { ao: false });
  addBox(S.matte, 0.06, 0.045, 0.96, x - 0.02, 1.09, z, '#6b8aa3', { ao: false });
  for (const px of [x - 0.97, x - 0.03]) {
    for (const dz of [-0.455, 0.455]) {
      addBox(S.matte, 0.06, 0.38, 0.06, px, 0.75, z + dz, '#35506a');
      addBox(S.matte, 0.075, 0.03, 0.075, px, 1.13, z + dz, '#6b8aa3', { ao: false });
    }
  }
  // Tailgate hinges, latch rod, tail lamps and rear step bar.
  for (const dz of [-0.3, 0.3]) addBox(S.matte, 0.03, 0.06, 0.08, x - 1.005, 0.72, z + dz, '#2c343a', { ao: false });
  addBox(S.gloss, 0.025, 0.1, 0.035, x - 1.01, 0.88, z, '#b8bdc0', { ao: false });
  for (const dz of [-0.36, 0.36]) addBox(S.matte, 0.025, 0.07, 0.13, x - 1.02, 0.82, z + dz, '#c62828', { ao: false });
  addBox(S.matte, 0.055, 0.055, 0.9, x - 1.03, 0.6, z, '#37424a');
  // Rear 鲁H blue licence plate (bracket + blue plate + upright un-mirrored face).
  addBox(S.matte, 0.05, 0.16, 0.36, x - 1.015, 0.67, z, '#2a3540');
  addBox(S.matte, 0.02, 0.105, 0.32, x - 1.05, 0.6975, z, '#2f5a9c');
  S.signPlane('plateLuH', 0.3, 0.1, x - 1.062, 0.7525, z, -Math.PI / 2);
  // Chassis spine + twin front fork tubes + steering head.
  addSegmentBox(S.matte, [x - 0.2, 0.44, z], [x + 0.62, 0.52, z], 0.06, '#37424a');
  for (const fz of [-0.065, 0.065]) {
    addSegmentBox(S.matte, [x + 0.78, G + 0.26, z + fz], [x + 0.56, 0.98, z + fz], 0.036, '#37424a', { ao: false });
  }
  addBox(S.matte, 0.06, 0.16, 0.1, x + 0.57, 0.92, z, '#2f3438');
  // Handlebar with rubber grips + brake lever.
  addBox(S.matte, 0.05, 0.05, 0.62, x + 0.58, 1.0, z, '#2f3438', { ao: false });
  for (const gz of [-0.27, 0.27]) {
    addCylC(S.matte, 0.03, 0.03, 0.12, x + 0.58, 1.025, z + gz, '#1e2124', { rx: Math.PI / 2, seg: 8, ao: false });
  }
  addBox(S.matte, 0.02, 0.02, 0.16, x + 0.62, 0.995, z + 0.2, '#8f9498', { ao: false });
  // Round headlamp in a dark housing + warm emissive lens.
  addCylC(S.matte, 0.082, 0.075, 0.08, x + 0.65, 0.94, z, '#2c3034', { rz: Math.PI / 2, seg: 12 });
  addCylC(S.emissive, 0.062, 0.062, 0.022, x + 0.695, 0.94, z, '#fff0d0', { rz: Math.PI / 2, seg: 12, ao: false });
  // Finned engine block + side covers + exhaust pipe & muffler + chain guard.
  addBox(S.matte, 0.34, 0.26, 0.28, x + 0.22, 0.46, z, '#2b3136');
  for (const fx of [0.12, 0.2, 0.28]) addBox(S.matte, 0.03, 0.2, 0.3, x + fx, 0.51, z, '#4a5258', { ao: false });
  for (const dz of [-0.146, 0.146]) addBox(S.matte, 0.18, 0.12, 0.02, x + 0.22, 0.53, z + dz, '#596167', { ao: false });
  addCylC(S.gloss, 0.028, 0.028, 0.46, x + 0.5, 0.42, z + 0.17, '#6a7076', { rz: Math.PI / 2, seg: 8 });
  addCylC(S.gloss, 0.055, 0.055, 0.32, x + 0.16, 0.42, z + 0.18, '#8d9296', { rz: Math.PI / 2, seg: 10 });
  addBox(S.matte, 0.44, 0.07, 0.03, x + 0.06, 0.4, z - 0.15, '#3a434a', { ao: false });
  // Seat post + contoured saddle + kickstand.
  addCyl(S.matte, 0.03, 0.035, 0.32, x + 0.32, 0.52, z, '#37424a', { seg: 6 });
  addBox(S.matte, 0.3, 0.08, 0.24, x + 0.32, 0.82, z, '#2a2622', { ao: false });
  addBox(S.matte, 0.26, 0.045, 0.21, x + 0.34, 0.9, z, '#3a322a', { ao: false });
  addBox(S.matte, 0.07, 0.1, 0.22, x + 0.19, 0.86, z, '#2a2622', { ao: false });
  addSegmentBox(S.matte, [x + 0.08, 0.4, z - 0.15], [x - 0.02, 0.19, z - 0.34], 0.03, '#2f3438', { ao: false });
  // Cargo: a red crate of greens + two baskets of melons on the bed.
  addCrate(S, x - 0.72, 0.75, z, '#c62e2c', ['#4f7d3a', '#5f8f45']);
  addBasket(S, x - 0.3, 0.75, z - 0.18, 0.22, '#b08550', ['#3c7d46', '#2f6c3a']);
  addBasket(S, x - 0.3, 0.75, z + 0.22, 0.22, '#a97f48', ['#e8a13d', '#d9762b']);
}

interface AlleyShopOptions {
  sign: SignKey;
  awningA: string;
  awningB: string;
  wallColor: string;
  timber: string;
  produce: string[];
  /** Ground-floor grey-tile overhanging eave above the sign board (default true; disabled for the tea house which carries an upper-storey tile roof). */
  tileEave?: boolean;
}

/** Old-town shopfront bay: plastered wall panel + timber door & lattice window,
 *  striped cloth awning, hanging red lanterns, planters, baskets & crates. */
function buildAlleyShopfront(S: SceneLocal, opts: AlleyShopOptions): void {
  const { sign, awningA, awningB, wallColor, timber, produce } = opts;
  /* ---- faux timber shopfront bay against the building face (z ≈ -2.08) ---- */
  addBox(S.matte, 4.2, 2.75, 0.16, 0, 0.15, -2.08, wallColor);
  addBox(S.matte, 4.38, 0.2, 0.22, 0, 2.86, -2.08, '#8d8578');
  addBox(S.matte, 4.44, 0.14, 0.3, 0, 3.06, -2.08, '#6f675c');
  // Timber door frame + recessed dark plank door + threshold step.
  addBox(S.matte, 1.32, 2.1, 0.1, -0.72, 0.18, -1.96, timber);
  addBox(S.matte, 1.06, 1.92, 0.06, -0.72, 0.26, -1.9, '#3a2a1e');
  addBox(S.matte, 0.05, 1.9, 0.05, -0.72, 0.26, -1.86, '#5a3f2a', { ao: false });
  addBox(S.matte, 1.2, 0.08, 0.28, -0.72, 0.15, -1.74, '#9a958a');
  // Red spring couplets framing the door.
  addBox(S.matte, 0.16, 1.36, 0.02, -1.46, 0.6, -1.97, '#b4291f', { ao: false });
  addBox(S.matte, 0.16, 1.36, 0.02, 0.02, 0.6, -1.97, '#b4291f', { ao: false });
  addBox(S.matte, 1.1, 0.16, 0.02, -0.72, 2.06, -1.97, '#b4291f', { ao: false });
  for (const cxL of [-1.46, 0.02]) {
    for (const gy of [0.8, 1.28, 1.76]) addGoldLozenge(S, cxL, gy, -1.958, 0.075);
  }
  for (const gx of [-0.96, -0.72, -0.48]) addGoldLozenge(S, gx, 2.14, -1.958, 0.065);
  // Lattice window with a warm interior glow strip.
  addBox(S.matte, 1.5, 1.16, 0.08, 1.2, 1.08, -1.98, timber);
  addBox(S.gloss, 1.26, 0.92, 0.05, 1.2, 1.2, -1.92, '#253644', { ao: false });
  addBox(S.matte, 0.05, 0.94, 0.04, 1.2, 1.19, -1.88, timber, { ao: false });
  addBox(S.matte, 1.26, 0.05, 0.04, 1.2, 1.65, -1.88, timber, { ao: false });
  addBox(S.emissive, 1.05, 0.15, 0.02, 1.2, 1.82, -1.88, '#ffe0a8', { ao: false });
  // Wall-mounted AC condenser on steel brackets above the doorway corner.
  addBox(S.matte, 0.52, 0.44, 0.3, -1.76, 2.02, -1.86, '#dcdad4');
  addCylC(S.matte, 0.17, 0.17, 0.04, -1.76, 2.24, -1.7, '#6b6f72', { rx: Math.PI / 2, seg: 10, ao: false });
  addBox(S.matte, 0.06, 0.04, 0.34, -1.96, 1.98, -1.86, '#8a8e92', { ao: false });
  addBox(S.matte, 0.06, 0.04, 0.34, -1.56, 1.98, -1.86, '#8a8e92', { ao: false });
  // Horizontal shop sign board + atlas sign.
  addBox(S.matte, 3.02, 0.98, 0.1, 0, 2.96, -1.98, '#3d2414');
  S.signPlane(sign, 2.7, 0.9, 0, 3.43, -1.91);
  // Wave 11: carved wooden lattice transoms (木雕花格横披) above the doorway
  // and across the top of the lattice window, plus a grey-tile overhanging
  // eave (青瓦出檐 with timber rafters + ridge tiles) crowning the sign board.
  addLatticeWindow(S, -0.72, 2.28, 1.12, 0.48, -1.95, 'z', { cols: 4, rows: 1, glow: '#ffdca0' });
  addLatticeWindow(S, 1.2, 2.26, 1.5, 0.34, -1.96, 'z', { cols: 6, rows: 1, glow: '#ffdca0' });
  if (opts.tileEave !== false) addTileEave(S, 0, 4.44, -2.16, 4.2);
  // Striped cloth awning + front valance/poles.
  addClothAwning(S, 0, -1.94, 1.55, 2.88, 2.34, 4.0, awningA, awningB);
  // Row of red lanterns under the awning front edge.
  for (const lx of [-1.5, -0.5, 0.5, 1.5]) {
    addLantern(S, lx, 2.02, -0.55, 0.12, '#e2432c');
  }
  // Potted greenery.
  addPlanter(S, -1.98, 0.15, -1.3, 0.95);
  addPlanter(S, 0.42, 0.15, -1.38, 0.85);
  addPlanter(S, 2.05, 0.15, -1.2, 1.0);
  // Produce display bench with baskets + crates.
  addBox(S.matte, 1.55, 0.06, 0.55, 1.05, 0.52, -1.0, '#8a6842');
  for (const lx of [0.36, 1.74]) {
    for (const lz of [-1.23, -0.77]) addBox(S.matte, 0.06, 0.38, 0.06, lx, 0.15, lz, '#6d5236');
  }
  addBasket(S, 0.62, 0.58, -1.0, 0.27, '#b58a52', produce);
  addBasket(S, 1.18, 0.58, -0.97, 0.26, '#a97f48', [...produce].reverse());
  addBasket(S, 1.66, 0.58, -1.0, 0.22, '#b98f58', produce);
  addCrate(S, -0.06, 0.15, -1.12, '#c62e2c', produce);
  addCrate(S, -0.74, 0.15, -1.24, '#2f6fb5');
  addCrate(S, -0.74, 0.49, -1.24, '#c62e2c', produce);
  // Folding stools by the shopfront.
  addStool(S, 0.26, -0.36, '#3f6fa6');
  addStool(S, -1.14, -0.42, '#c9492f');
  // Colliders.
  S.rect(-2.16, -2.2, 2.16, -0.62);
  S.rect(0.08, -0.56, 0.44, -0.2);
  S.rect(-1.32, -0.6, -0.96, -0.24);
  S.rect(-2.04, -0.5, -1.84, -0.28);
  S.rect(1.84, -0.5, 2.04, -0.28);
}

/** Old-town alley breakfast cart: bamboo steamers, tea eggs, cloth canopy,
 *  dining table/stools, gas bottle, greens crate and festoon bulbs. */
function buildAlleySteamCart(S: SceneLocal): void {
  const bx = -0.25;
  // Steamed-bun hand cart.
  addBox(S.matte, 1.68, 0.74, 0.82, bx, 0.4, 0, '#b9bcc0');
  addBox(S.matte, 1.76, 0.07, 0.9, bx, 1.14, 0, '#cfd2d4');
  addBox(S.matte, 1.56, 0.05, 0.74, bx, 0.46, 0, '#8f9296', { ao: false });
  for (const wx of [-0.6, 0.6]) {
    addCylC(S.matte, 0.26, 0.26, 0.08, bx + wx, 0.41, -0.44, '#26292b', { rx: Math.PI / 2, seg: 12 });
    addCylC(S.matte, 0.26, 0.26, 0.08, bx + wx, 0.41, 0.44, '#26292b', { rx: Math.PI / 2, seg: 12 });
    addCylC(S.matte, 0.1, 0.1, 0.09, bx + wx, 0.41, 0.44, '#9b9fa3', { rx: Math.PI / 2, seg: 8, ao: false });
  }
  // Push handles.
  addBox(S.matte, 0.05, 0.05, 0.56, bx + 0.92, 1.12, 0, '#6d7175');
  addBox(S.matte, 0.05, 0.5, 0.05, bx + 0.98, 1.06, 0.26, '#6d7175', { rz: 0.5 });
  addBox(S.matte, 0.05, 0.5, 0.05, bx + 0.98, 1.06, -0.26, '#6d7175', { rz: 0.5 });
  // Bamboo steamer stacks + lid.
  const steamerStack = (sx: number, sz: number, layers: number, baseY = 1.21): void => {
    for (let L = 0; L < layers; L += 1) {
      const y = baseY + L * 0.15;
      addCyl(S.matte, 0.3, 0.3, 0.115, sx, y, sz, L % 2 === 0 ? '#c7a367' : '#b9935a', { seg: 14 });
      addCyl(S.matte, 0.325, 0.325, 0.035, sx, y + 0.115, sz, '#d9bd83', { seg: 14, ao: false });
    }
    const topY = baseY + layers * 0.15;
    addCyl(S.matte, 0.08, 0.32, 0.14, sx, topY, sz, '#b59058', { seg: 14 });
    addSphere(S.matte, 0.045, sx, topY + 0.16, sz, '#8f6f3f', { ws: 6, hs: 4, ao: false });
  };
  steamerStack(bx - 0.42, -0.02, 3);
  steamerStack(bx + 0.34, 0.05, 2);
  // Enamel basin of tea eggs.
  addCyl(S.matte, 0.26, 0.2, 0.16, bx - 0.05, 1.21, 0.24, '#dfe3e4', { seg: 14 });
  addCyl(S.matte, 0.22, 0.22, 0.025, bx - 0.05, 1.36, 0.24, '#b8874a', { seg: 14, ao: false });
  for (let k = 0; k < 5; k += 1) {
    const a = (k / 5) * Math.PI * 2;
    addSphere(S.matte, 0.045, bx - 0.05 + Math.cos(a) * 0.1, 1.405, 0.24 + Math.sin(a) * 0.1, '#c9a06a', { ws: 6, hs: 4, sy: 0.8, ao: false });
  }
  // Gas bottle behind the cart.
  addCyl(S.matte, 0.13, 0.13, 0.5, bx + 0.2, 0.15, -0.52, '#9aa0a4', { seg: 10 });
  addCyl(S.matte, 0.03, 0.035, 0.08, bx + 0.2, 0.65, -0.52, '#5c6165', { seg: 8, ao: false });
  // Small dining table + bowls + sauce bottle + stools.
  addBox(S.matte, 0.78, 0.05, 0.78, 0.95, 0.56, 0.95, '#b08a5c');
  for (const lx of [-0.32, 0.32]) {
    for (const lz of [0.64, 1.26]) addBox(S.matte, 0.06, 0.42, 0.06, 0.95 + lx, 0.14, lz, '#7c5e3c');
  }
  for (const [ox, oz] of [[-0.16, 0.86], [0.16, 0.94], [0.02, 1.14]] as Array<[number, number]>) {
    addCyl(S.matte, 0.08, 0.055, 0.055, 0.95 + ox, 0.61, oz, '#ecebe6', { seg: 9, ao: false });
  }
  addCyl(S.matte, 0.1, 0.085, 0.16, 1.12, 0.61, 0.82, '#3a2418', { seg: 8, ao: false });
  addStool(S, 0.18, 0.95, '#c9492f');
  addStool(S, 1.55, 1.05, '#3f6fa6');
  // Back poles + striped cloth canopy over the cart.
  for (const px of [-1.1, 0.62]) {
    addCyl(S.matte, 0.028, 0.034, 2.35, px, 0.15, -0.72, '#6b4f33', { seg: 7 });
  }
  addClothAwning(S, -0.24, -0.72, 1.28, 2.48, 2.08, 2.0, '#2a69b0', '#eef0ee');
  // Warm festoon bulbs + paper lantern.
  addBulbString(S, [-1.08, 2.06, 0.53], [0.6, 2.06, 0.53], 0.2, 4, '#ffd88a', 0.05);
  addLantern(S, 0.55, 2.03, -0.5, 0.13, '#e2432c');
  // Crate of greens + chalkboard by the cart.
  addCrate(S, 0.78, 0.15, -0.58, '#c62e2c', ['#4f7d3a', '#5f8f45']);
  addChalkboard(S, 'stallCrayfish', 1.16, 0.4, 0.1);
  // Wave 11: stacked bamboo steamers (竹蒸笼) outside the breakfast stall —
  // two floor stacks flanking the cart + a small stack on the dining table.
  addSteamerStack(S, -1.46, 0.02, 0.15, 3, 0.24);
  addSteamerStack(S, -1.42, 0.58, 0.15, 2, 0.2);
  addSteamerStack(S, 1.2, 1.2, 0.61, 2, 0.14);
  // Colliders.
  S.rect(-1.24, -0.62, 0.72, 0.6);
  S.rect(-0.02, 0.76, 0.36, 1.12);
  S.rect(0.48, 0.56, 1.46, 1.4);
}

/** Parked cargo tricycle tucked by the wall with clothesline, baskets & planters. */
function buildAlleyTrikeCorner(S: SceneLocal): void {
  addCargoTrike(S, 0.1, -1.25);
  // Two timber poles carrying a sagging laundry line above the wall base.
  for (const px of [-1.95, 1.95]) {
    addCyl(S.matte, 0.035, 0.045, 2.5, px, 0.15, -1.72, '#6b4f33', { seg: 7 });
  }
  addLaundryLine(S, [-1.95, 2.55, -1.72], [1.95, 2.55, -1.72], 0.32, ['#e7e2d4', '#7ba6c9', '#c95a4a', '#efe8d7', '#3f6fa6']);
  // Planters + stacked baskets + crates along the wall base.
  addPlanter(S, -1.85, 0.15, -0.52, 0.9);
  addPlanter(S, -1.35, 0.15, -0.52, 1.0);
  addPlanter(S, 1.78, 0.15, -0.55, 0.95);
  addBasket(S, 1.22, 0.15, -0.6, 0.26, '#b58a52', ['#d9762b', '#e8a13d']);
  addBasket(S, 0.78, 0.15, -0.55, 0.22, '#a97f48', ['#3c7d46', '#2f6c3a']);
  addCrate(S, 1.7, 0.15, -1.1, '#2f6fb5');
  addCrate(S, 1.7, 0.49, -1.1, '#c62e2c', ['#527f3c', '#62924b']);
  addStool(S, -0.98, -0.35, '#c9492f');
  // Wheelie bin tucked beside the wall.
  addCyl(S.matte, 0.22, 0.19, 0.62, -1.72, 0.15, -1.42, '#3f6f5a', { seg: 12 });
  addCyl(S.matte, 0.24, 0.24, 0.06, -1.72, 0.77, -1.42, '#2f5444', { seg: 12, ao: false });
  // Colliders.
  S.rect(-1.05, -1.82, 1.15, -0.72); // trike
  S.rect(-2.05, -0.7, -1.15, -0.34);
  S.rect(0.5, -0.86, 1.5, -0.28);
  S.rect(-1.95, -1.65, -1.49, -1.19);
}

/** Old-town doorway sitting corner: timber door with spring couplets, eave
 *  beam with bracket lanterns, stone bench, stools, thermos, planters & laundry. */
function buildAlleyDoorwayCorner(S: SceneLocal): void {
  // Plastered wall bay + timber doorway.
  addBox(S.matte, 3.6, 2.7, 0.16, 0, 0.15, -2.08, '#cfc7b6');
  addBox(S.matte, 3.76, 0.2, 0.24, 0, 2.82, -2.08, '#8d8578');
  addBox(S.matte, 1.36, 2.12, 0.1, 0.2, 0.18, -1.96, '#4a3524');
  addBox(S.matte, 1.1, 1.94, 0.06, 0.2, 0.26, -1.9, '#3a2a1e');
  addBox(S.matte, 0.05, 1.92, 0.05, 0.2, 0.26, -1.86, '#5a3f2a', { ao: false });
  addBox(S.matte, 0.16, 1.36, 0.02, -0.54, 0.6, -1.97, '#b4291f', { ao: false });
  addBox(S.matte, 0.16, 1.36, 0.02, 0.94, 0.6, -1.97, '#b4291f', { ao: false });
  addBox(S.matte, 1.1, 0.16, 0.02, 0.2, 2.06, -1.97, '#b4291f', { ao: false });
  for (const cxL of [-0.54, 0.94]) {
    for (const gy of [0.8, 1.28, 1.76]) addGoldLozenge(S, cxL, gy, -1.958, 0.075);
  }
  for (const gx of [-0.1, 0.2, 0.5]) addGoldLozenge(S, gx, 2.14, -1.958, 0.065);
  addBox(S.matte, 1.24, 0.08, 0.28, 0.2, 0.15, -1.74, '#9a958a');
  // Wall-mounted meter box.
  addBox(S.matte, 0.42, 0.5, 0.14, -1.28, 1.72, -1.94, '#8f9599');
  addBox(S.matte, 0.22, 0.16, 0.02, -1.28, 1.98, -1.86, '#2c3236', { ao: false });
  // Timber eave beam with three bracket lanterns.
  addBox(S.matte, 3.44, 0.1, 0.5, 0, 2.62, -1.85, '#6f5940');
  for (const lx of [-0.62, 0.2, 1.02]) addLantern(S, lx, 2.24, -1.78, 0.13, '#e2432c');
  // Stone bench + stools + thermos & cups.
  addBox(S.matte, 0.56, 0.4, 1.3, -1.35, 0.15, -0.95, '#aea89a');
  addBox(S.matte, 0.68, 0.09, 1.42, -1.35, 0.55, -0.95, '#c2bcae');
  addCyl(S.matte, 0.06, 0.065, 0.26, -1.35, 0.64, -0.55, '#b23a2e', { seg: 10, ao: false });
  addCyl(S.matte, 0.032, 0.036, 0.06, -1.35, 0.9, -0.55, '#d9d4c8', { seg: 8, ao: false });
  addCyl(S.matte, 0.045, 0.04, 0.08, -1.35, 0.64, -1.25, '#ece9e0', { seg: 8, ao: false });
  addStool(S, -0.62, -0.95, '#3f6fa6');
  addStool(S, 0.42, -0.72, '#c9492f');
  // Potted greenery + small crate of cabbages.
  addPlanter(S, 1.12, 0.15, -1.08, 1.0);
  addPlanter(S, 1.55, 0.15, -0.86, 0.85);
  addCrate(S, -0.8, 0.15, -1.35, '#c62e2c', ['#6fa04a', '#8fbf5f']);
  // Clothesline to a side pole.
  addCyl(S.matte, 0.035, 0.045, 2.4, 1.78, 0.15, -1.66, '#6b4f33', { seg: 7 });
  addLaundryLine(S, [-1.7, 2.45, -1.74], [1.78, 2.5, -1.66], 0.24, ['#e7e2d4', '#c95a4a', '#7ba6c9']);
  // Colliders.
  S.rect(-2.0, -2.2, 1.95, -0.7);
  S.rect(-1.72, -1.7, -0.98, -0.2);
  S.rect(0.2, -0.92, 0.64, -0.52);
}


/**
 * Wave 10 west-end continuation of the Shot 13 courtyard-wall dressing
 * (covers the previously blank dark-brown ground-floor bay of `bld_00944`
 * between the wall-dressing bay and the building's west corner, local
 * x 2.10..3.98): grey-brick half-relief plinth with stone plinth coping,
 * two grey-brick half-relief pilasters with stepped bases / corbel caps,
 * timber plank door with red spring couplets, gold paper-cut lozenges and a
 * red paper-cut 福 diamond, a timber lattice window (木格窗) with warm glow
 * on a grey-brick sill, a 古亭酒坊 wooden shop board and paired red eave
 * lanterns. Adds geometry only — 0 extra colliders, 0 extra draw calls.
 */
function buildAlleyWallWestExtension(S: SceneLocal): void {
  const cx = 3.04; // bay centre (local x 2.10..3.98)
  /* ---- plastered bay + grey-tile overhanging eave (青瓦出檐) ---- */
  addBox(S.matte, 1.88, 2.7, 0.16, cx, 0.15, -2.1, '#d8cfba');
  addBox(S.matte, 1.96, 0.26, 0.24, cx, 2.82, -2.02, '#6f6a60'); // wall-top frieze under the eave
  addTileEave(S, 3.06, 2.16, -2.12, 3.16);

  /* ---- grey-brick half-relief plinth + stone plinth coping ---- */
  addBrickCourses(S, cx, 0.15, 0.38, 1.88, -2.02, 0.075, { rows: 2 });
  addBox(S.matte, 1.86, 0.075, 0.2, cx, 0.53, -1.95, '#b0aca1'); // plinth coping
  addBox(S.matte, 1.86, 0.022, 0.21, cx, 0.605, -1.945, '#c6c2b6', { ao: false });
  /* ---- two grey-brick half-relief pilasters with base + corbel cap ---- */
  for (const px of [2.2, 3.88]) {
    addBrickCourses(S, px, 0.627, 2.02, 0.2, -2.02, 0.1, { rows: 8 });
    addBox(S.matte, 0.26, 0.2, 0.16, px, 0.627, -1.95, '#a5a29a');
    addBox(S.matte, 0.26, 0.03, 0.17, px, 0.827, -1.948, '#b7b3a9', { ao: false });
    addBox(S.matte, 0.28, 0.14, 0.16, px, 2.65, -1.95, '#a5a29a');
    addBox(S.matte, 0.28, 0.035, 0.17, px, 2.755, -1.948, '#b7b3a9', { ao: false });
    addBox(S.matte, 0.32, 0.055, 0.2, px, 2.79, -1.94, '#c0bcb1', { ao: false });
  }
  /* ---- timber posts framing the door and window ---- */
  addBox(S.matte, 0.11, 2.42, 0.1, 2.975, 0.627, -1.97, '#5c432c');
  addBox(S.matte, 0.09, 2.42, 0.1, 3.73, 0.627, -1.97, '#5c432c');

  /* ---- timber plank door + red couplets + paper-cut 福 ---- */
  addBox(S.matte, 0.62, 1.623, 0.1, 2.6, 0.627, -1.97, '#4a3423');
  addBox(S.matte, 0.5, 1.5, 0.045, 2.6, 0.687, -1.915, '#3a2a1e');
  for (const sx of [2.475, 2.6, 2.725]) {
    addBox(S.matte, 0.018, 1.46, 0.012, sx, 0.707, -1.888, '#241811', { ao: false });
  }
  addBox(S.matte, 0.5, 0.05, 0.014, 2.6, 0.78, -1.886, '#4f3824', { ao: false });
  addBox(S.matte, 0.5, 0.05, 0.014, 2.6, 1.6, -1.886, '#4f3824', { ao: false });
  addCylC(S.gloss, 0.05, 0.05, 0.024, 2.6, 1.02, -1.874, '#c9a23c', { rx: Math.PI / 2, seg: 10, ao: false });
  for (const sx of [2.32, 2.88]) {
    addBox(S.matte, 0.07, 1.26, 0.02, sx, 0.72, -1.925, '#b4291f', { ao: false });
    for (const gy of [0.86, 1.35, 1.85]) addGoldLozenge(S, sx, gy, -1.908, 0.055);
  }
  S.signPlane('alleyFu', 0.36, 0.36, 2.6, 1.4, -1.884);
  // Wave 11: carved lattice transom panel in the upper door (格扇花窗).
  addLatticeWindow(S, 2.6, 1.72, 0.44, 0.38, -1.915, 'z', { cols: 2, rows: 1, glow: '#ffdca0' });

  /* ---- timber lattice window (木格窗) on a grey-brick sill ---- */
  addBox(S.matte, 0.78, 0.085, 0.17, 3.36, 0.755, -1.935, '#8f8577'); // brick sill
  addBox(S.matte, 0.78, 0.022, 0.18, 3.36, 0.818, -1.932, '#a9a59c', { ao: false });
  addLatticeWindow(S, 3.36, 0.84, 0.64, 1.26, -2.02, 'z', { cols: 2, rows: 3 });
  addBox(S.matte, 0.82, 0.14, 0.13, 3.36, 2.1, -1.955, '#8c8e8f'); // brick lintel
  addBox(S.matte, 0.15, 0.15, 0.16, 3.36, 2.095, -1.945, '#a9a69c', { ao: false }); // keystone

  /* ---- traditional wooden shop board 古亭酒坊 + corbel brackets ---- */
  addBox(S.matte, 1.46, 0.5, 0.09, cx, 2.26, -1.965, '#3d2414');
  S.signPlane('alleyBoard', 1.26, 0.36, cx, 2.51, -1.915);
  for (const bx of [2.62, 3.46]) addBox(S.matte, 0.08, 0.1, 0.26, bx, 2.16, -1.86, '#5c432c');

  /* ---- paired red lanterns under timber bracket arms (below the board) ---- */
  for (const lx of [2.2, 3.9]) {
    addBox(S.matte, 0.06, 0.06, 0.5, lx, 2.44, -1.79, '#5c432c', { ao: false });
    addSegmentBox(S.matte, [lx, 2.18, -2.02], [lx, 2.44, -1.72], 0.038, '#5c432c', { ao: false });
    addLantern(S, lx, 2.12, -1.62, 0.12, '#e2432c');
  }
  /* ---- clustered clay wine jars (老酒坛) under the lattice window ---- */
  addWineJar(S, 3.12, 0.15, -1.66, 0.21, 0.56, '#4a3b30');
  addWineJar(S, 3.52, 0.15, -1.62, 0.185, 0.5, '#3f3229');
  addWineJar(S, 3.38, 0.15, -1.32, 0.14, 0.36, '#55433a');
  addWineJar(S, 2.82, 0.15, -1.44, 0.125, 0.34, '#3f3229');
  /* ---- 酒旗 wine-shop cloth flag on a projecting timber pole ---- */
  addShopFlag(S, 'flagWine', 3.94, -2.0, 3.6, { reach: 0.82, cloth: '#c9a45c' });
}

/**
 * Old-town courtyard-wall dressing (Shot 13 right foreground): plastered wall
 * bay with brick plinth + grey tile eave, timber double gate with brick piers,
 * gold ring knockers and red couplets, an ornate timber lattice window with
 * warm interior glow, a tall wall-mounted chalk menu board with red header,
 * striped cloth awning, glazed water jars, planters and eave lanterns.
 * Local +Z faces the alley; nothing projects past z = -0.95 into the walkway.
 */
function buildAlleyWallDressing(S: SceneLocal): void {
  /* ---- wall bay: plaster + brick plinth + grey tile eave ---- */
  addBox(S.matte, 4.2, 2.7, 0.16, 0, 0.15, -2.08, '#d7cdb8');
  addBox(S.matte, 4.26, 0.36, 0.22, 0, 0.15, -2.06, '#8f8577');
  addBox(S.matte, 4.34, 0.16, 0.34, 0, 2.82, -2.06, '#6f6a60');
  addBox(S.matte, 4.44, 0.08, 0.42, 0, 2.97, -2.06, '#57534c', { ao: false });
  // Refined grey-brick eave cornice finishing the upper-right half of the bay
  // (above the lattice window and chalk menu): two staggered grey-brick
  // courses with dark mortar beds, a stepped corbel/dentil row tucked under
  // the grey tile eave and a brick corbel capital over the right pilaster.
  {
    const cx0 = 0.12;
    const cx1 = 2.12;
    const cw = cx1 - cx0;
    const ccx = (cx0 + cx1) / 2;
    // Course 1 (lower) + mortar bed + course 2 (upper).
    addBox(S.matte, cw, 0.13, 0.075, ccx, 2.46, -1.975, '#8e9091');
    addBox(S.matte, cw, 0.024, 0.088, ccx, 2.585, -1.975, '#5b5c5b', { ao: false });
    addBox(S.matte, cw, 0.13, 0.075, ccx, 2.61, -1.975, '#939596');
    // Staggered vertical mortar joints.
    for (let j = 0; j < 9; j += 1) {
      const jx = cx0 + 0.11 + j * 0.22;
      if (jx > cx1 - 0.05) break;
      addBox(S.matte, 0.022, 0.13, 0.08, jx, 2.46, -1.973, '#5f6060', { ao: false });
    }
    for (let j = 0; j < 8; j += 1) {
      const jx = cx0 + 0.22 + j * 0.22;
      if (jx > cx1 - 0.05) break;
      addBox(S.matte, 0.022, 0.13, 0.08, jx, 2.61, -1.973, '#646565', { ao: false });
    }
    // Corbel / dentil row under the grey tile eave (stepped light cap).
    for (let d = 0; d < 9; d += 1) {
      const dx = cx0 + 0.1 + d * 0.22;
      if (dx + 0.07 > cx1) break;
      addBox(S.matte, 0.14, 0.11, 0.15, dx, 2.72, -1.93, '#7f8183');
      addBox(S.matte, 0.14, 0.045, 0.16, dx, 2.72, -1.927, '#999b9c', { ao: false });
    }
    // Brick corbel capital over the right pilaster.
    addBox(S.matte, 0.24, 0.2, 0.13, 2.0, 2.52, -1.95, '#87898b');
    addBox(S.matte, 0.28, 0.06, 0.18, 2.0, 2.72, -1.92, '#9a9c9d', { ao: false });
  }
  // Timber pilasters at the bay edges.
  for (const px of [-2.04, 2.04]) {
    addBox(S.matte, 0.14, 2.68, 0.22, px, 0.15, -2.02, '#5c432c');
  }

  /* ---- timber double gate in a brick-pier surround ---- */
  for (const px of [-1.9, -0.1]) {
    addBox(S.matte, 0.32, 2.24, 0.3, px, 0.15, -1.95, '#9a9084');
    addBox(S.matte, 0.4, 0.12, 0.38, px, 2.39, -1.95, '#6f6a60');
  }
  addBox(S.matte, 1.5, 2.12, 0.08, -1.0, 0.2, -1.92, '#4a3423');
  addBox(S.matte, 1.32, 2.0, 0.05, -1.0, 0.26, -1.87, '#35261a');
  addBox(S.matte, 0.04, 2.0, 0.04, -1.0, 0.26, -1.84, '#1f1711', { ao: false });
  for (const dx of [-0.24, 0.24]) {
    addSphere(S.gloss, 0.055, -1.0 + dx, 1.18, -1.82, '#c9a23c', { ws: 8, hs: 6, ao: false });
  }
  // Red spring couplets on the piers + horizontal plaque above the gate.
  addBox(S.matte, 0.14, 1.4, 0.02, -1.9, 0.58, -1.79, '#b4291f', { ao: false });
  addBox(S.matte, 0.14, 1.4, 0.02, -0.1, 0.58, -1.79, '#b4291f', { ao: false });
  for (const cxL of [-1.9, -0.1]) {
    for (const gy of [0.78, 1.28, 1.78]) addGoldLozenge(S, cxL, gy, -1.778, 0.07);
  }
  for (const gx of [-1.28, -1.0, -0.72]) addGoldLozenge(S, gx, 2.53, -1.818, 0.06);
  addBox(S.matte, 1.5, 0.18, 0.04, -1.0, 2.44, -1.86, '#5c1d16');
  addBox(S.matte, 1.24, 0.1, 0.02, -1.0, 2.48, -1.83, '#d9b65a', { ao: false });
  addBox(S.matte, 1.5, 0.12, 0.34, -1.0, 0.15, -1.72, '#9a958a');

  /* ---- tall timber lattice window with warm interior glow ---- */
  {
    const wx = 0.72;
    addBox(S.matte, 0.78, 1.42, 0.08, wx, 0.72, -1.96, '#4a3423');
    addBox(S.gloss, 0.62, 1.2, 0.05, wx, 0.83, -1.9, '#253644', { ao: false });
    addBox(S.emissive, 0.46, 0.9, 0.02, wx, 0.98, -1.87, '#ffe2ae', { ao: false });
    for (const bx of [-0.31, 0, 0.31]) addBox(S.matte, 0.035, 1.2, 0.05, wx + bx, 0.83, -1.86, '#4a3423', { ao: false });
    for (const by of [0.26, 0.52, 0.78, 1.04]) addBox(S.matte, 0.62, 0.035, 0.05, wx, 0.84 + by, -1.86, '#4a3423', { ao: false });
    addBox(S.matte, 0.92, 0.1, 0.16, wx, 2.14, -1.94, '#8f8577', { ao: false });
    addBox(S.matte, 0.92, 0.09, 0.18, wx, 0.63, -1.94, '#8f8577', { ao: false });
    // Wave 11: carved lattice transom row above the tall window (花格横披).
    addLatticeWindow(S, wx, 2.25, 0.92, 0.2, -1.96, 'z', { cols: 4, rows: 1, glow: '#ffdca0' });
  }

  /* ---- wall-mounted chalk menu board with red header ---- */
  // Timber frame + slate backing box, with the crisp chalk face (今日菜单 +
  // 羊肉泡馍 / 手擀面 / 卤味小菜, 224×480 atlas shelf) mapped proud of the slate.
  // When the sign atlas is disabled (headless build) the dark slate box shows.
  {
    const mx = 1.58;
    addBox(S.matte, 0.78, 1.62, 0.06, mx, 0.66, -1.95, '#4a3423');
    addBox(S.matte, 0.66, 1.44, 0.025, mx, 0.75, -1.912, '#27312c', { ao: false });
    S.signPlane('alleyMenu', 0.64, 1.38, mx, 1.47, -1.892);
    addBox(S.matte, 0.72, 0.08, 0.12, mx, 2.3, -1.95, '#6f675c', { ao: false });
  }

  /* ---- striped cloth awning over the window ---- */
  addClothAwning(S, 0.78, -1.92, 0.95, 2.66, 2.3, 1.16, '#b2292a', '#efe3c8');

  /* ---- glazed water jars, planters & eave lanterns ---- */
  // All floor props stay tucked against the bay (z <= -1.38) so the outer
  // sidewalk band (z -0.95..+0.5) stays clear for propAssembler's wall-side
  // shop vignette (~389.5, 243.8) and 3-bike commuter row (~392.7–394.3, 243.4).
  for (const [jx, jr, jc] of [[0.3, 0.27, '#4f4034'], [0.95, 0.23, '#5a4636']] as Array<[number, number, string]>) {
    addCyl(S.matte, jr, jr * 0.74, 0.56, jx, 0.15, -1.38, jc, { seg: 12 });
    addCyl(S.matte, jr * 0.82, jr * 0.82, 0.05, jx, 0.71, -1.38, '#8a6a4c', { seg: 12, ao: false });
    addSphere(S.matte, jr * 0.2, jx, 0.79, -1.38, '#6e5540', { ws: 7, hs: 5, sy: 0.7, ao: false });
  }
  addPlanter(S, -1.98, 0.15, -1.52, 0.95);
  addPlanter(S, 1.9, 0.15, -1.5, 0.9);
  addLantern(S, -1.36, 2.44, -1.8, 0.12, '#e2432c');
  addLantern(S, -0.64, 2.44, -1.8, 0.12, '#e2432c');
  // Wave 10: west-end bay dressing (dark-brown blank wall → 古亭酒坊 bay).
  buildAlleyWallWestExtension(S);
  // Colliders: bay block + the two awning front poles; the sidewalk beyond
  // z = -0.95 stays clear for Slot 1's street vignette / e-bike row.
  S.rect(-2.16, -2.2, 2.16, -0.95);
  S.rect(0.2, -1.03, 0.32, -0.91);
  S.rect(1.24, -1.03, 1.36, -0.91);
}

/**
 * Wave 10 corrugated-block dressing, built in the 老城茶铺 (alley tea shop)
 * scene frame so it shares the exact anchor / yaw / local axes (local +X =
 * west along the road, local +Z = toward the alley carriageway):
 *
 *  1. Upper storey of the grey corrugated-steel warehouse (`bld_00937`)
 *     rising behind the tea shop: grey-brick half-relief string course +
 *     stone ledge, two timber lattice windows (木格窗) with warm glow set in
 *     grey-brick surrounds, a grey-brick centre pilaster carrying a red
 *     paper-cut lozenge, paired red eave lanterns flanking the tea-house
 *     sign, and a grey-brick corbelled eave cornice with grey tile coping;
 *  2. The warehouse west gable end: a full grey-brick half-relief gable
 *     wall with stepped 马头墙 pediment + tile caps, a timber lattice window,
 *     a red paper-cut lozenge and a corner red lantern on a timber bracket;
 *  3. A new 古亭供销社 old-town co-op depot bay east of the tea shop (local
 *     x -2.10..-6.40, lateral 5.75 m like every other alley bay): grey-brick
 *     plinth + coping, half-relief brick pilasters, brick gate surround with
 *     timber double plank gates (iron studs, brass ring handles, red
 *     paper-cut 福 diamonds, spring couplets), two flanking 木格窗 windows,
 *     a 古亭供销社 wooden shop board with corbel brackets, paired red
 *     lanterns, plus its own dressed upper storey matching the tea shop's.
 *
 * Adds geometry only — 0 extra colliders, 0 extra draw calls.
 */
function buildAlleyTeaDepotDressing(S: SceneLocal): void {
  /* ---- 1. upper storey of the corrugated warehouse over the tea shop ---- */
  const tx = -0.15; // upper-run centre (local x +1.77..-2.07)
  addBrickCourses(S, tx, 3.26, 0.26, 3.84, -2.4, 0.14, { rows: 1 }); // string course
  addBox(S.matte, 3.84, 0.07, 0.22, tx, 3.52, -2.31, '#b0aca1'); // stone ledge
  addBox(S.matte, 3.84, 0.022, 0.23, tx, 3.59, -2.305, '#c6c2b6', { ao: false });
  for (const wx of [0.8, -1.02]) {
    // timber lattice window (木格窗) + grey-brick sill / lintel / side jambs
    addBrickCourses(S, wx, 3.6, 0.18, 1.5, -2.42, 0.16, { rows: 1 });
    addLatticeWindow(S, wx, 3.78, 1.24, 1.3, -2.36, 'z', { cols: 4, rows: 3 });
    addBrickCourses(S, wx, 5.08, 0.16, 1.52, -2.42, 0.16, { rows: 1 });
    for (const sx of [-1, 1]) {
      addBrickCourses(S, wx + sx * 0.69, 3.78, 1.3, 0.14, -2.42, 0.14, { rows: 5 });
    }
  }
  // Grey-brick centre pilaster between the two windows + red paper-cut lozenge.
  addBrickCourses(S, -0.11, 3.62, 1.6, 0.3, -2.42, 0.16, { rows: 6 });
  addBox(S.matte, 0.36, 0.1, 0.2, -0.11, 5.22, -2.2, '#9a9c9d');
  addBox(S.matte, 0.36, 0.035, 0.21, -0.11, 5.285, -2.198, '#b0b2b3', { ao: false });
  addPaperCutLozenge(S, 'z', -0.11, 4.45, -2.26, 0.3);
  // Grey-brick corbelled eave cornice + tile coping.
  addBrickEaveCornice(S, tx, 5.24, 3.84, -2.4, 0.14);
  // Paired red lanterns flanking the tea-house sign, on timber wall brackets.
  for (const lx of [1.62, -1.72]) {
    addBox(S.matte, 0.06, 0.06, 0.54, lx, 3.28, -2.06, '#5c432c', { ao: false });
    addBox(S.matte, 0.05, 0.14, 0.16, lx, 3.14, -2.21, '#5c432c', { ao: false });
    addLantern(S, lx, 2.94, -1.8, 0.14, '#e2432c');
  }

  /* ---- 2. warehouse west gable end: brick gable wall + 马头墙 pediment ---- */
  addBrickCoursesX(S, -3.0, 3.26, 2.74, 1.34, 1.78, 0.15, { rows: 11 });
  addLatticeWindow(S, -3.0, 3.86, 0.9, 1.06, 1.84, 'x', { cols: 2, rows: 3 });
  addPaperCutLozenge(S, 'x', -3.0, 5.52, 1.93, 0.38);
  // Stepped grey-brick gable pediment (马头墙) with grey tile caps + ridge.
  addBox(S.matte, 0.26, 0.3, 1.16, 1.89, 6.0, -3.01, '#8f9192');
  addBox(S.matte, 0.26, 0.32, 1.16, 1.89, 6.3, -3.01, '#97999a');
  addBox(S.matte, 0.34, 0.07, 1.26, 1.89, 6.62, -3.01, '#57534c');
  addBox(S.matte, 0.36, 0.04, 1.3, 1.89, 6.69, -3.01, '#6f6b63', { ao: false });
  addBox(S.matte, 0.24, 0.22, 0.74, 1.89, 6.7, -3.01, '#8e9091');
  addBox(S.matte, 0.24, 0.22, 0.74, 1.89, 6.92, -3.01, '#969899');
  addBox(S.matte, 0.32, 0.07, 0.84, 1.89, 7.14, -3.01, '#57534c');
  addBox(S.matte, 0.34, 0.04, 0.88, 1.89, 7.21, -3.01, '#6f6b63', { ao: false });
  addBox(S.matte, 0.18, 0.1, 0.32, 1.89, 7.25, -3.01, '#6f6b63');
  // Corner red lantern on a timber bracket at the gable.
  addBox(S.matte, 0.46, 0.06, 0.06, 2.12, 3.42, -2.6, '#5c432c', { ao: false });
  addSegmentBox(S.matte, [1.93, 3.12, -2.6], [2.2, 3.42, -2.6], 0.036, '#5c432c', { ao: false });
  addLantern(S, 2.24, 3.04, -2.6, 0.14, '#e2432c');

  /* ---- 3. 古亭供销社 old-town co-op depot bay (local x -6.40..-2.10) ---- */
  const dx = -4.25;
  addBox(S.matte, 4.3, 2.7, 0.16, dx, 0.15, -2.1, '#cfc6b2');
  addBox(S.matte, 4.34, 0.26, 0.24, dx, 2.82, -2.02, '#6f6a60'); // wall-top frieze under the eave
  addTileEave(S, dx, 4.3, -2.13, 3.18); // grey-tile overhanging eave (青瓦出檐)
  // grey-brick plinth + stone plinth coping
  addBrickCourses(S, dx, 0.15, 0.41, 4.3, -2.02, 0.08, { rows: 2 });
  addBox(S.matte, 4.28, 0.075, 0.2, dx, 0.56, -1.95, '#b0aca1');
  addBox(S.matte, 4.28, 0.022, 0.21, dx, 0.635, -1.945, '#c6c2b6', { ao: false });
  // half-relief grey-brick pilasters + stepped bases / corbel caps
  for (const px of [dx - 2.05, dx + 2.05]) {
    addBrickCourses(S, px, 0.66, 1.96, 0.2, -2.02, 0.1, { rows: 8 });
    addBox(S.matte, 0.26, 0.2, 0.16, px, 0.66, -1.95, '#a5a29a');
    addBox(S.matte, 0.26, 0.03, 0.17, px, 0.86, -1.948, '#b7b3a9', { ao: false });
    addBox(S.matte, 0.28, 0.14, 0.16, px, 2.62, -1.95, '#a5a29a');
    addBox(S.matte, 0.28, 0.035, 0.17, px, 2.725, -1.948, '#b7b3a9', { ao: false });
    addBox(S.matte, 0.32, 0.055, 0.2, px, 2.76, -1.94, '#c0bcb1', { ao: false });
  }
  // grey-brick gate surround piers + lintel course
  for (const px of [dx - 1.1, dx + 1.1]) {
    addBrickCourses(S, px, 0.66, 1.52, 0.26, -2.02, 0.085, { rows: 6 });
  }
  addBrickCourses(S, dx, 2.18, 0.3, 2.62, -2.02, 0.085, { rows: 1 });
  // timber double gate: frame, two plank leaves, seams, rails, iron studs,
  // brass ring handles, red paper-cut 福 diamonds, spring couplets.
  addBox(S.matte, 2.06, 1.52, 0.1, dx, 0.66, -1.97, '#4a3423');
  addBox(S.matte, 0.92, 1.44, 0.04, dx - 0.475, 0.71, -1.915, '#3a2a1e');
  addBox(S.matte, 0.92, 1.44, 0.04, dx + 0.475, 0.71, -1.915, '#35261a');
  for (const lc of [dx - 0.475, dx + 0.475]) {
    for (const off of [-0.31, -0.105, 0.105, 0.31]) {
      addBox(S.matte, 0.018, 1.4, 0.012, lc + off, 0.73, -1.888, '#241811', { ao: false });
    }
    addBox(S.matte, 0.92, 0.045, 0.014, lc, 0.8, -1.886, '#4f3824', { ao: false });
    addBox(S.matte, 0.92, 0.045, 0.014, lc, 2.06, -1.886, '#4f3824', { ao: false });
    for (const ox of [-0.3, 0, 0.3]) {
      for (const sy of [0.93, 1.98]) {
        addCylC(S.gloss, 0.022, 0.022, 0.02, lc + ox, sy, -1.884, '#3a4045', { rx: Math.PI / 2, seg: 6, ao: false });
      }
    }
  }
  addCylC(S.gloss, 0.05, 0.05, 0.024, dx - 0.17, 1.28, -1.876, '#c9a23c', { rx: Math.PI / 2, seg: 10, ao: false });
  addCylC(S.gloss, 0.05, 0.05, 0.024, dx + 0.17, 1.28, -1.876, '#c9a23c', { rx: Math.PI / 2, seg: 10, ao: false });
  S.signPlane('alleyFu', 0.34, 0.34, dx - 0.47, 1.64, -1.887);
  S.signPlane('alleyFu', 0.34, 0.34, dx + 0.47, 1.64, -1.887);
  // Wave 11: carved lattice transom panels in the upper gate leaves.
  addLatticeWindow(S, dx - 0.475, 1.84, 0.4, 0.24, -1.915, 'z', { cols: 2, rows: 1, glow: '#ffdca0' });
  addLatticeWindow(S, dx + 0.475, 1.84, 0.4, 0.24, -1.915, 'z', { cols: 2, rows: 1, glow: '#ffdca0' });
  for (const px of [dx - 1.1, dx + 1.1]) {
    addBox(S.matte, 0.1, 1.3, 0.02, px, 0.72, -1.925, '#b4291f', { ao: false });
    for (const gy of [0.88, 1.37, 1.86]) addGoldLozenge(S, px, gy, -1.908, 0.06);
  }
  // 古亭供销社 wooden shop board + corbel brackets.
  addBox(S.matte, 1.98, 0.6, 0.1, dx, 2.22, -1.955, '#3d2414');
  S.signPlane('alleyDepot', 1.82, 0.52, dx, 2.52, -1.898);
  for (const bx of [dx - 0.74, dx + 0.74]) addBox(S.matte, 0.09, 0.11, 0.26, bx, 2.11, -1.86, '#5c432c');
  // flanking timber lattice windows (木格窗) on grey-brick sills.
  for (const wx of [dx - 1.59, dx + 1.59]) {
    addBox(S.matte, 0.76, 0.085, 0.17, wx, 0.815, -1.935, '#8f8577');
    addBox(S.matte, 0.76, 0.022, 0.18, wx, 0.878, -1.932, '#a9a59c', { ao: false });
    addLatticeWindow(S, wx, 0.9, 0.62, 1.3, -2.02, 'z', { cols: 2, rows: 3 });
    addBox(S.matte, 0.8, 0.14, 0.13, wx, 2.2, -1.955, '#8c8e8f');
    addBox(S.matte, 0.15, 0.15, 0.16, wx, 2.195, -1.945, '#a9a69c', { ao: false });
  }
  // paired red lanterns on timber bracket arms at the pilasters.
  for (const lx of [dx - 2.02, dx + 2.02]) {
    addBox(S.matte, 0.06, 0.06, 0.5, lx, 2.56, -1.79, '#5c432c', { ao: false });
    addSegmentBox(S.matte, [lx, 2.3, -2.02], [lx, 2.56, -1.72], 0.038, '#5c432c', { ao: false });
    addLantern(S, lx, 2.24, -1.62, 0.12, '#e2432c');
  }
  // Wave 11: 茶旗 (tea-house cloth flag) hung from the tea shop awning front
  // pole (tea bay west pole at local x +1.94, z -0.39) — a small crossbar holds
  // the banner just proud of the striped valance, clear of the 老城茶铺 sign.
  addBox(S.matte, 0.045, 0.05, 0.16, 1.94, 2.225, -0.355, '#4a3a2c', { ao: false });
  addHangingBanner(S, 'flagTea', 1.94, 2.26, -0.275, '#2f6a5c');
  // depot upper storey (matches the tea-shop upper storey, stepping slightly
  // back onto the corrugated facade at local z -2.44..-2.28).
  const ux = -4.25;
  addBrickCourses(S, ux, 3.26, 0.26, 4.3, -2.44, 0.16, { rows: 1 });
  addBox(S.matte, 4.3, 0.07, 0.24, ux, 3.52, -2.305, '#b0aca1');
  addBox(S.matte, 4.3, 0.022, 0.25, ux, 3.59, -2.3, '#c6c2b6', { ao: false });
  for (const wx of [ux - 1.02, ux + 1.02]) {
    addBrickCourses(S, wx, 3.6, 0.18, 1.5, -2.44, 0.16, { rows: 1 });
    addLatticeWindow(S, wx, 3.78, 1.24, 1.3, -2.36, 'z', { cols: 4, rows: 3 });
    addBrickCourses(S, wx, 5.08, 0.16, 1.52, -2.44, 0.16, { rows: 1 });
    for (const sx of [-1, 1]) {
      addBrickCourses(S, wx + sx * 0.69, 3.78, 1.3, 0.14, -2.44, 0.16, { rows: 5 });
    }
  }
  addBrickCourses(S, ux, 3.62, 1.6, 0.5, -2.44, 0.16, { rows: 6 });
  addBox(S.matte, 0.56, 0.1, 0.2, ux, 5.22, -2.22, '#9a9c9d');
  addBox(S.matte, 0.56, 0.035, 0.21, ux, 5.285, -2.218, '#b0b2b3', { ao: false });
  addPaperCutLozenge(S, 'z', ux, 4.45, -2.28, 0.34);
  addBrickEaveCornice(S, ux, 5.24, 4.3, -2.44, 0.16);
  // Wave 11: grey-tile overhanging roofs (青瓦出檐) crowning both the tea-house
  // upper storey and the depot upper storey — tile slabs with standing ribs,
  // 瓦当 end caps, timber rafters + purlin and 脊瓦 ridge rows, sitting just
  // above the Wave-10 corbelled cornices (y ≈ 5.9–6.4) clear of the windows.
  addTileEave(S, tx, 3.84, -2.46, 6.2);
  addTileEave(S, ux, 4.31, -2.44, 6.2);
}

/* -------------------------------------------------------------------------- */
/* Main assembly                                                               */
/* -------------------------------------------------------------------------- */

export function buildYutaiMicroScenes(
  ir: CityIR,
  options: YutaiMicroScenesOptions = {},
): YutaiMicroScenesResult {
  const fog = options.fogUniforms ?? getDefaultFogUniforms();
  const includeSigns = options.includeSigns ?? true;
  const atlas = createSignAtlas(includeSigns);
  const world = {
    matte: new GeometryBucket(true),
    gloss: new GeometryBucket(true),
    emissive: new GeometryBucket(false),
    sign: new GeometryBucket(false),
  };
  const colliders: MicroSceneCollider[] = [];
  const placements: YutaiMicroScenePlacement[] = [];

  const yuxin = findRoad(ir, '鱼新一路');
  const huling = findRoad(ir, '湖陵二路');
  const yxHalf = roadHalfWidth(yuxin, 3.5);
  const yxWalk = roadSidewalkWidth(yuxin, 5);
  const hlHalf = roadHalfWidth(huling, 7.5);
  const hlWalk = roadSidewalkWidth(huling, 5);

  /* ---------------- 1. SINOPEC gas station (鱼新一路 north side) ---------------- */
  // Baidu pano 09016300011604121221108555H camera sits at ENU ~(468.41, 622.41);
  // the station is shifted 26 m west along the road and set back 4 m behind
  // the north sidewalk outer edge: anchor = centerline + northNormal * D.
  // Local canopy front is at z = +8.5, sidewalk outer edge at (half + sidewalk),
  // so D = half + sidewalk + 4.0 + 8.5.
  const sinopecFallbackFrame: RoadFrame = { x: 442.5, z: 623.22, tx: 0.9979, tz: -0.0649 };
  const sinopecFrame = frameAtX(yuxin, 442.5, sinopecFallbackFrame);
  // Eastward tangent -> left normal = (tz, -tx) = north side.
  const sinopecD = yxHalf + yxWalk + 4.0 + 8.5;
  const sinopecAnchor: [number, number] = [
    sinopecFrame.x + sinopecFrame.tz * sinopecD,
    sinopecFrame.z - sinopecFrame.tx * sinopecD,
  ];
  const sinopecYaw = yawFromDir(-sinopecFrame.tz, sinopecFrame.tx); // faces south (toward road)

  /* ---------------- 2. 谷亭镇建设小学 gate (鱼新一路 south side) ---------------- */
  const schoolFallbackFrame: RoadFrame = { x: 459.5, z: 622.11, tx: 0.9979, tz: -0.0649 };
  const schoolFrame = frameAtX(yuxin, 459.5, schoolFallbackFrame);
  // Eastward tangent -> right normal = (-tz, tx) = south side. Anchor sits 3.8 m
  // behind the south sidewalk outer edge.
  const schoolBack = yxHalf + yxWalk + 3.8;
  const schoolAnchor: [number, number] = [
    schoolFrame.x - schoolFrame.tz * schoolBack,
    schoolFrame.z + schoolFrame.tx * schoolBack,
  ];
  const schoolYaw = yawFromDir(schoolFrame.tz, -schoolFrame.tx); // faces north (toward road)
  // School-annex courtyard garden: same frontage orientation as the school
  // gate, shifted 20.5 m east along the school's local +X axis so its local
  // frame matches the school's (see buildSchoolAnnexCourtyard).
  const annexShift = -20.5;
  const annexAnchor: [number, number] = [
    schoolAnchor[0] + annexShift * Math.cos(schoolYaw),
    schoolAnchor[1] - annexShift * Math.sin(schoolYaw),
  ];

  /* ---------------- 3. Riverside pavilion (西支河南岸, west of 桥) ---------------- */
  // Nearest railing-chain point to (-54.9, 245.1); land side offset 9.0 m.
  const pavilionRailing = findRailingFrame(ir, -54.9, 245.1, {
    x: -54.9, z: 245.1, tx: 0.9206, tz: -0.3906, lx: 0.3906, lz: 0.9206,
  });
  const pavilionOffset = 9.0;
  const pavilionAnchor: [number, number] = [
    pavilionRailing.x + pavilionRailing.lx * pavilionOffset,
    pavilionRailing.z + pavilionRailing.lz * pavilionOffset,
  ];
  // Local +Z faces the water (opposite the land normal).
  const pavilionYaw = yawFromDir(-pavilionRailing.lx, -pavilionRailing.lz);

  /* ---------------- 4a. Watermelon stall (鱼新一路 south sidewalk near x=427) ---------------- */
  const wmFallback: RoadFrame = { x: 427, z: 624.23, tx: 0.9979, tz: -0.0649 };
  const wmFrame = frameAtX(yuxin, 427, wmFallback);
  const wmOffset = yxHalf + yxWalk + 2.1; // 10.6 m south of centerline
  const wmAnchor: [number, number] = [wmFrame.x - wmFrame.tz * wmOffset, wmFrame.z + wmFrame.tx * wmOffset];
  const wmYaw = yawFromDir(wmFrame.tz, -wmFrame.tx); // faces the road (north)

  /* ---------------- 4b. Breakfast stall cluster (湖陵二路×鱼新一路 SW corner) ---------------- */
  const bfFallback: RoadFrame = { x: 42.86, z: 667.5, tx: 0.068, tz: 0.998 };
  const bfFrame = frameAtZ(huling, 667.5, bfFallback);
  // Southward tangent -> right normal = (-tz, tx) = west side. Offset 17 m west.
  const bfOffset = 17.0;
  const bfAnchor: [number, number] = [bfFrame.x - bfFrame.tz * bfOffset, bfFrame.z + bfFrame.tx * bfOffset];
  const bfCorner = findIntersection(ir, ['湖陵二路', '鱼新一路']) ?? [42, 655.3];
  const bfYaw = yawFromDir(bfCorner[0] - bfAnchor[0], bfCorner[1] - bfAnchor[1]); // faces the junction

  /* ---------------- 4c. Chess corner (西支河 promenade beside the bridge) ---------------- */
  // Railing chain segment near the bridge: nearest point to (-13.8, 234.0),
  // 3.4 m landward.
  const chessRailing = findRailingFrame(ir, -13.8, 234.0, {
    x: -13.83, z: 233.95, tx: -0.974, tz: 0.2265, lx: 0.2265, lz: 0.974,
  });
  const chessOffset = 3.4;
  const chessAnchor: [number, number] = [
    chessRailing.x + chessRailing.lx * chessOffset,
    chessRailing.z + chessRailing.lz * chessOffset,
  ];
  const chessYaw = yawFromDir(-chessRailing.lx, -chessRailing.lz); // faces the water

  /* ---------------- 4d. Rice / soy-milk stall (湖陵二路 plaza apron by 孝贤广场) ---------------- */
  const riceFallback: RoadFrame = { x: -6.68, z: 70.5, tx: 0.072, tz: 0.9974 };
  const riceFrame = frameAtZ(huling, 70.5, riceFallback);
  // Southward tangent -> left normal = (tz, -tx) = east side. 4.2 m outside the sidewalk.
  const riceOffset = hlHalf + hlWalk + 4.2; // 16.7 m east of centerline
  const riceAnchor: [number, number] = [riceFrame.x + riceFrame.tz * riceOffset, riceFrame.z - riceFrame.tx * riceOffset];
  const riceYaw = yawFromDir(-riceFrame.tz, riceFrame.tx); // faces west (toward road)

  /* ---------------- 4e. Fruit stand (鱼新一路 south sidewalk toward 人民商场) ---------------- */
  const fruitFallback: RoadFrame = { x: 554.5, z: 615.94, tx: 0.9979, tz: -0.0649 };
  const fruitFrame = frameAtX(yuxin, 554.5, fruitFallback);
  const fruitOffset = yxHalf + yxWalk + 1.1; // 9.6 m south of centerline
  const fruitAnchor: [number, number] = [fruitFrame.x - fruitFrame.tz * fruitOffset, fruitFrame.z + fruitFrame.tx * fruitOffset];
  const fruitYaw = yawFromDir(fruitFrame.tz, -fruitFrame.tx); // faces the road (north)

  /* ---------------- 5. 谷亭老城街巷 alley vignettes (rd_0048) ---------------- */
  // Shot 13 rides east along rd_0048 (secondary_branch alley: 7 m carriageway
  // + 3 m sidewalks). Street lamps sit at lateral ±4.4 m every ~32 m, so every
  // vignette is planted at lateral ±5.75 m — tucked between lamps, back edges
  // at ≤ 7.9 m (clear of the old-town house fronts at ≈ 8.1 m).
  const alleyRoad = (ir.roads ?? []).find((r) => r.id === 'rd_0048') ?? null;
  const alleyFallback = (x: number): RoadFrame => {
    const tx = 0.9963;
    const tz = -0.0862;
    return { x, z: 247.42 + (x - 276.74) * (tz / tx), tx, tz };
  };
  const alleyLateral = 5.75;
  const alleyAnchorAt = (x: number, side: 'north' | 'south'): { anchor: [number, number]; yaw: number } => {
    const frame = frameAtX(alleyRoad, x, alleyFallback(x));
    const nx = side === 'north' ? frame.tz : -frame.tz;
    const nz = side === 'north' ? -frame.tx : frame.tx;
    return {
      anchor: [frame.x + nx * alleyLateral, frame.z + nz * alleyLateral],
      yaw: yawFromDir(-nx, -nz), // local +Z faces the alley carriageway
    };
  };
  const alleyShopN = alleyAnchorAt(397, 'north');
  const alleyTeaS = alleyAnchorAt(406, 'south');
  const alleyCartN = alleyAnchorAt(432, 'north');
  const alleyTrikeN = alleyAnchorAt(462, 'north');
  const alleyShopS = alleyAnchorAt(469, 'south');
  const alleyDoorS = alleyAnchorAt(497, 'south');
  // Shot 13 right-foreground wall (building 387.2–398.2, front lat −8.1):
  // wall dressing + noodle shopfront cover its ground floor between the lamps.
  const alleyWallS = alleyAnchorAt(390.5, 'south');
  const alleyNoodleS = alleyAnchorAt(396.5, 'south');

  /* ---------------- Build + commit every scene ---------------- */
  const addScene = (
    id: string,
    name: string,
    anchor: [number, number],
    yawRad: number,
    builder: (local: SceneLocal) => void,
  ): void => {
    const local = new SceneLocal(atlas);
    builder(local);
    const matrix = new THREE.Matrix4().makeRotationY(yawRad);
    matrix.setPosition(anchor[0], 0, anchor[1]);
    commitScene(local, matrix, world, colliders);
    placements.push({ id, name, anchor: [anchor[0], anchor[1]], yawRad });
  };

  addScene('sinopec-station', '中国石化 SINOPEC · EASY JOY 易捷加油站', sinopecAnchor, sinopecYaw, buildSinopecScene);
  addScene('jiangshen-school-gate', '谷亭镇建设小学 校门牌坊', schoolAnchor, schoolYaw, buildSchoolGateScene);
  addScene('school-annex-courtyard', '建设小学东侧附属院落 · 灰瓦院墙与花架', annexAnchor, schoolYaw, buildSchoolAnnexCourtyard);
  addScene('xizhi-riverside-pavilion', '西支河南岸临水彩楼', pavilionAnchor, pavilionYaw, buildRiversidePavilionScene);
  addScene('stall-watermelon', '本地西瓜 · 时令水果摊', wmAnchor, wmYaw, buildWatermelonStall);
  addScene('stall-breakfast', '鱼台龙虾 · 现蒸小笼包早点摊', bfAnchor, bfYaw, buildBreakfastStall);
  addScene('promenade-chess', '西支河棋牌角 · 长椅', chessAnchor, chessYaw, buildChessCorner);
  addScene('stall-rice-soymilk', '鱼台大米 · 现磨豆浆摊', riceAnchor, riceYaw, buildRiceSoyStall);
  addScene('stall-fruit', '时令水果 · 本地甜瓜摊', fruitAnchor, fruitYaw, buildFruitStand);

  /* ---------------- 5. 谷亭老城街巷 alley life ---------------- */
  addScene('alley-shop-north', '古亭杂货 · 老城街巷北侧杂货铺', alleyShopN.anchor, alleyShopN.yaw, (S) =>
    buildAlleyShopfront(S, {
      sign: 'alleyShop',
      awningA: '#b2292a',
      awningB: '#efe3c8',
      wallColor: '#d8d0be',
      timber: '#4a3524',
      produce: ['#e8a13d', '#d9762b', '#8fbf5f'],
    }),
  );
  addScene('alley-tea-south', '老城茶铺 · 老城街巷南侧茶馆', alleyTeaS.anchor, alleyTeaS.yaw, (S) => {
    buildAlleyShopfront(S, {
      sign: 'alleyTea',
      awningA: '#1c5ca6',
      awningB: '#efe8d7',
      wallColor: '#d8d2c4',
      timber: '#3f3a30',
      produce: ['#6f9a58', '#8fd07c', '#d9b14a'],
      tileEave: false, // the tea house carries its own tiled upper-storey roof instead
    });
    // Wave 10: dress the corrugated block behind the tea shop (upper storey,
    // west gable + the 古亭供销社 depot bay east of it) in the same frame.
    buildAlleyTeaDepotDressing(S);
  });
  addScene('alley-steam-cart', '现蒸小笼包早点推车 · 老城街巷', alleyCartN.anchor, alleyCartN.yaw, buildAlleySteamCart);
  addScene('alley-trike-corner', '老城三轮车 · 晾衣绳与绿植角', alleyTrikeN.anchor, alleyTrikeN.yaw, buildAlleyTrikeCorner);
  addScene('alley-shop-south', '古亭杂货 · 老城街巷南侧铺面', alleyShopS.anchor, alleyShopS.yaw, (S) =>
    buildAlleyShopfront(S, {
      sign: 'alleyShop',
      awningA: '#3b7d4c',
      awningB: '#efe9d8',
      wallColor: '#d2cabb',
      timber: '#4a3524',
      produce: ['#3c7d46', '#6f9a58', '#e8a13d'],
    }),
  );
  addScene('alley-doorway-south', '老城民居门廊 · 长凳与红灯笼', alleyDoorS.anchor, alleyDoorS.yaw, buildAlleyDoorwayCorner);
  addScene('alley-wall-south', '老城民居院墙 · 木门花窗与菜单墙', alleyWallS.anchor, alleyWallS.yaw, buildAlleyWallDressing);
  addScene('alley-noodle-south', '古亭面馆 · 老城街巷南侧面馆', alleyNoodleS.anchor, alleyNoodleS.yaw, (S) =>
    buildAlleyShopfront(S, {
      sign: 'alleyNoodle',
      awningA: '#d7a03c',
      awningB: '#efe3c8',
      wallColor: '#d6cebb',
      timber: '#4a3524',
      produce: ['#f1ece0', '#e8a13d', '#d9762b'],
    }),
  );

  /* ---------------- Materials + merged meshes (<= 4 draw calls) ---------------- */
  const group = new THREE.Group();
  group.name = 'yutai-micro-scenes';

  const makeMaterial = (kind: 'matte' | 'gloss' | 'emissive' | 'sign'): THREE.MeshStandardMaterial => {
    let mat: THREE.MeshStandardMaterial;
    if (kind === 'matte') {
      mat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.9, metalness: 0.02 });
    } else if (kind === 'gloss') {
      mat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.36, metalness: 0.38 });
    } else if (kind === 'emissive') {
      // Actual emissive radiance is injected in-shader (tinted by the baked
      // vertex colour and auto-ramped from the fog palette for dusk/golden).
      mat = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        vertexColors: true,
        roughness: 0.5,
        metalness: 0,
        emissive: new THREE.Color('#000000'),
        emissiveIntensity: 0,
      });
      applyMicroDuskGlow(mat, 'emissive');
    } else {
      mat = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        vertexColors: true,
        roughness: 0.72,
        metalness: 0,
        map: atlas?.texture ?? null,
        emissive: new THREE.Color('#ffffff'),
        emissiveIntensity: atlas?.emissiveTexture ? 1 : 0,
        emissiveMap: atlas?.emissiveTexture ?? null,
      });
      applyMicroDuskGlow(mat, 'sign');
    }
    // Chain the fog patch AFTER the dusk glow hook so its compile wrapper
    // installs the fog uniforms (uFogBackColor) the glow shader reads.
    applyDirectionalHeightFog(mat, fog);
    mat.needsUpdate = true;
    return mat;
  };

  const specs: Array<{ key: 'matte' | 'gloss' | 'emissive' | 'sign'; bucket: GeometryBucket; cast: boolean; receive: boolean }> = [
    { key: 'matte', bucket: world.matte, cast: true, receive: true },
    { key: 'gloss', bucket: world.gloss, cast: true, receive: true },
    { key: 'emissive', bucket: world.emissive, cast: false, receive: false },
    { key: 'sign', bucket: world.sign, cast: false, receive: true },
  ];

  let drawCalls = 0;
  let triangles = 0;
  for (const spec of specs) {
    const geo = spec.bucket.build();
    if (!geo) continue;
    const mesh = new THREE.Mesh(geo, makeMaterial(spec.key));
    mesh.name = `micro-scenes-${spec.key}`;
    mesh.castShadow = spec.cast;
    mesh.receiveShadow = spec.receive;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
    const pos = geo.getAttribute('position');
    triangles += pos ? Math.floor(pos.count / 3) : 0;
    drawCalls += 1;
  }

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const child of group.children) {
      const mesh = child as THREE.Mesh;
      mesh.geometry?.dispose();
      const mat = mesh.material;
      if (Array.isArray(mat)) {
        for (const m of mat) m.dispose();
      } else if (mat) {
        mat.dispose();
      }
    }
    atlas?.texture.dispose();
    atlas?.emissiveTexture?.dispose();
    group.clear();
    world.matte.clear();
    world.gloss.clear();
    world.emissive.clear();
    world.sign.clear();
  };

  return {
    group,
    colliders,
    stats: { drawCalls, triangles, sceneCount: placements.length },
    placements,
    dispose,
  };
}
