/**
 * First-person handlebar assembly for Bike Around Yutai — pure procedural
 * Three.js geometry (no external assets):
 *   - brushed anodized-aluminum riser handlebar (TubeGeometry) + graphite stem / head tube
 *   - ergonomic ribbed matte-rubber grips with cross-hatch diamond knurling
 *     (albedo + tangent-space normal + roughness maps) and CNC lock-on collars
 *   - left / right sculpted two-finger brake levers (squeeze on brake) with
 *     braided brake + shift cable housings and barrel adjusters
 *   - polished brass thumb bell on the right with a Space-triggered ring animation
 *   - vintage chrome-steel wire front basket with wrapped rim + fine woven mesh
 *   - front fork crown, curved fender + peeking spoked front wheel with a
 *     speed-proportional `wheelPivot` spin
 *   - stem bike computer mount with a 1024×512 high-DPI sRGB CanvasTexture
 *     (live world-heading compass, speed, cadence, route progress)
 *   - compact front LED headlight on the left bar with an emissive lens, LED ring,
 *     silky additive air-glow quad / halo and a warm SpotLight road pool that turns
 *     on automatically in dim / golden-hour scenes (or via `setHeadlight`).
 *
 * The root `group` is positioned/oriented in world space by CameraRig each
 * frame (camera-local offset `localOffset` = x right, y up, -z forward).
 * Motion: steering pivot, lean micro-tilt, cadence sway/bob and damped curb
 * jitter driven by `curbBump` / `curbImpulse`.
 *
 * All static sub-meshes are batched per material (≤ 14 draw calls total).
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export interface HandlebarFrame {
  /** Front wheel angle (rad), positive = left. */
  steerAngle: number;
  /** Lean angle (rad), positive = lean left. */
  leanAngle: number;
  /** Crank angle (rad). */
  pedalPhase: number;
  /** Bump spring displacement from BikePhysics (m). */
  curbBump: number;
  /** 0..1 decaying curb impulse strength. */
  curbImpulse?: number;
  /** Signed speed (m/s). */
  speed: number;
  /** 0..1 brake squeeze amount; values ≤ 0.1 release the levers. Default 0. */
  brake?: number;
  /**
   * Fallback rider heading (rad, 0 = North, positive = left/CCW). Only used
   * when the handlebar group is detached/hidden — the live cockpit compass
   * derives its bearing from the group's true world forward (-Z) direction.
   */
  heading?: number;
  /** Optional route progress 0..1 for the computer's route mini-bar. */
  routeProgress?: number;
  /**
   * Optional per-frame headlight level override (0 = off, 1 = full).
   * When omitted, the lamp auto-detects dusk / golden-hour scenes from the
   * scene lighting (or uses the last `setHeadlight()` override).
   */
  headlight?: number;
}

export interface BikeHandlebarOptions {
  /** Root offset in camera-local space (x right, y up, -z forward). */
  position?: [number, number, number];
  /** Uniform scale of the assembly. Default 1. */
  scale?: number;
  metalColor?: number;
  rubberColor?: number;
  brassColor?: number;
  /** Whether the front LED headlight is installed and allowed to light. Default true. */
  headlight?: boolean;
}

export type HandlebarTimeOfDay = 'afternoon' | 'golden' | 'dusk';

interface TimeOfDayEnvironmentPreset {
  /** Multiplier applied to each reflective material's daylight `envMapIntensity`. */
  envScale: number;
  /** Multiplier applied to each `MeshPhysicalMaterial`'s daylight `clearcoat`. */
  clearcoatScale: number;
  /** Headlight level snapped when `setTimeOfDay()` pins this preset. */
  headlight: number;
}

const TIME_OF_DAY_ENVIRONMENT: Readonly<Record<HandlebarTimeOfDay, TimeOfDayEnvironmentPreset>> = {
  afternoon: { envScale: 1.0, clearcoatScale: 1.0, headlight: 0.0 },
  golden: { envScale: 0.68, clearcoatScale: 0.78, headlight: 0.25 },
  dusk: { envScale: 0.24, clearcoatScale: 0.3, headlight: 1.0 },
};

interface ReflectiveMaterialEntry {
  material: THREE.MeshStandardMaterial;
  baseEnvMapIntensity: number;
  physical: THREE.MeshPhysicalMaterial | null;
  baseClearcoat: number;
}

const UP = new THREE.Vector3(0, 1, 0);
const HEAD_TILT = (18 * Math.PI) / 180;
const STEER_VISUAL_GAIN = 0.65;
const STEER_AXIS = new THREE.Vector3(0, Math.cos(HEAD_TILT), Math.sin(HEAD_TILT)).normalize();

/** Peeking front wheel geometry (steerPivot local space). */
const WHEEL_RADIUS = 0.104;
const WHEEL_TIRE_TUBE = 0.0105;
const WHEEL_CENTER = new THREE.Vector3(0, -0.395, -0.4);
const BRAKE_LEVER_MAX_ROTATION = 0.2;
/**
 * Backing canvas resolution: 4× the 256×128 logical UI (2× the old 512×256
 * backing) at the exact 2:1 screen-quad aspect (0.084×0.042 m) — zero
 * distortion, razor-sharp micro-type at 1280×720 / 1280×800.
 */
const SCREEN_CANVAS_WIDTH = 1024;
const SCREEN_CANVAS_HEIGHT = 512;
const SCREEN_LOGICAL_WIDTH = 256;
const SCREEN_LOGICAL_HEIGHT = 128;
const SCREEN_REDRAW_INTERVAL = 0.08;
/** Redraw the screen immediately when the live compass bearing moves ≥ 0.5°. */
const SCREEN_BEARING_REDRAW_RAD = (0.5 * Math.PI) / 180;
/** Nominal route stage length (m) for the automatic route-progress mini-bar. */
const ROUTE_STAGE_M = 1200;

/** Front LED headlight placement in steerPivot local space (sleek low mount). */
const HEADLIGHT_X = -0.118;
const HEADLIGHT_Y = 0.041;
const HEADLIGHT_Z = -0.024;
const HEADLIGHT_TILT = -0.1;

/**
 * Fixed optical emitter origin for the dusk road beam + SpotLight. Kept
 * decoupled from the cosmetic lamp mount so the shot-21 calibration
 * (beam cone + 110 cd SpotLight pool) is unchanged.
 */
const HEADLIGHT_OPTIC_X = -0.128;
const HEADLIGHT_OPTIC_Y = 0.058;

/**
 * Volumetric air-beam origin (steerPivot z) pushed ahead of the front wire
 * basket and front tire outer edge so no additive beam pixels can overlap the
 * near-camera handlebar, bike computer or basket.
 */
const HEADLIGHT_BEAM_Z = -0.56;
const HEADLIGHT_BEAM_LENGTH = 3.6;
const HEADLIGHT_BEAM_RADIUS = 0.58;
/** Beam cone downward pitch in the steering frame (follows the SpotLight aim). */
const HEADLIGHT_BEAM_TILT = 0.1;

const HANDLEBAR_CURVE_POINTS: readonly [number, number, number][] = [
  [-0.325, 0.006, 0.042],
  [-0.3, 0.01, 0.038],
  [-0.22, 0.018, 0.022],
  [-0.11, 0.031, 0.008],
  [0, 0.036, 0],
  [0.11, 0.031, 0.008],
  [0.22, 0.018, 0.022],
  [0.3, 0.01, 0.038],
  [0.325, 0.006, 0.042],
];

/** Ergonomic grip silhouette: flared collars, finger ribs, palm swell. */
const GRIP_PROFILE: readonly [number, number][] = [
  [0.0148, -0.062],
  [0.019, -0.06],
  [0.0198, -0.055],
  [0.0183, -0.049],
  [0.0174, -0.044],
  [0.0189, -0.038],
  [0.0176, -0.032],
  [0.018, -0.025],
  [0.0191, -0.017],
  [0.0199, -0.008],
  [0.0202, 0.003],
  [0.0198, 0.015],
  [0.0189, 0.025],
  [0.0178, 0.033],
  [0.0186, 0.04],
  [0.0172, 0.047],
  [0.0183, 0.053],
  [0.0195, 0.057],
  [0.019, 0.06],
  [0.0148, 0.062],
];

/** Classic bike-bell dome with flared skirt lip and stepped crown. */
const BELL_DOME_PROFILE: readonly [number, number][] = [
  [0.001, 0.046],
  [0.006, 0.0455],
  [0.013, 0.0435],
  [0.02, 0.0395],
  [0.026, 0.033],
  [0.0305, 0.025],
  [0.0335, 0.017],
  [0.0352, 0.010],
  [0.0362, 0.006],
  [0.0378, 0.0035],
  [0.0388, 0],
  [0.038, -0.003],
  [0.0355, -0.004],
  [0.0338, -0.001],
];

/* ------------------------------------------------------------------ */
/* Geometry helpers                                                    */
/* ------------------------------------------------------------------ */

interface Point2 {
  x: number;
  z: number;
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Shortest signed angular delta a − b wrapped to [−π, π] (zero allocation). */
function shortestAngleDelta(a: number, b: number): number {
  let d = (a - b) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  else if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/** Rounded-rect sub-path for crisp canvas HUD chrome (avoids ctx.roundRect support gaps). */
function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

/** Oriented cylinder helper for collars, ferrules, lamp bodies and clamp bands. */
function addOrientedCylinder(
  center: THREE.Vector3,
  axis: THREE.Vector3,
  radiusTop: number,
  radiusBottom: number,
  height: number,
  radialSegments: number,
  material: THREE.Material,
  geometries: THREE.BufferGeometry[],
  target: THREE.Object3D,
): THREE.Mesh {
  const geo = new THREE.CylinderGeometry(radiusTop, radiusBottom, height, radialSegments);
  geometries.push(geo);
  const mesh = new THREE.Mesh(geo, material);
  mesh.position.copy(center);
  mesh.quaternion.setFromUnitVectors(UP, axis.clone().normalize());
  target.add(mesh);
  return mesh;
}

/** Point on a rounded rectangle perimeter, s ∈ [0, 1) starting at front edge (z = -halfD). */
function roundedRectPoint(halfW: number, halfD: number, r: number, s: number, out: Point2): void {
  const rr = Math.min(r, halfW, halfD);
  const straightX = Math.max(0, 2 * (halfW - rr));
  const straightZ = Math.max(0, 2 * (halfD - rr));
  const arc = Math.PI * 0.5 * rr;
  const total = 2 * straightX + 2 * straightZ + 4 * arc;
  if (total < 1e-9) {
    out.x = 0;
    out.z = 0;
    return;
  }
  let d = (((s % 1) + 1) % 1) * total;
  if (d < straightX) {
    out.x = -halfW + rr + d;
    out.z = -halfD;
    return;
  }
  d -= straightX;
  if (d < arc) {
    const a = -Math.PI / 2 + (d / arc) * (Math.PI / 2);
    out.x = halfW - rr + Math.cos(a) * rr;
    out.z = -halfD + rr + Math.sin(a) * rr;
    return;
  }
  d -= arc;
  if (d < straightZ) {
    out.x = halfW;
    out.z = -halfD + rr + d;
    return;
  }
  d -= straightZ;
  if (d < arc) {
    const a = (d / arc) * (Math.PI / 2);
    out.x = halfW - rr + Math.cos(a) * rr;
    out.z = halfD - rr + Math.sin(a) * rr;
    return;
  }
  d -= arc;
  if (d < straightX) {
    out.x = halfW - rr - d;
    out.z = halfD;
    return;
  }
  d -= straightX;
  if (d < arc) {
    const a = Math.PI / 2 + (d / arc) * (Math.PI / 2);
    out.x = -halfW + rr + Math.cos(a) * rr;
    out.z = halfD - rr + Math.sin(a) * rr;
    return;
  }
  d -= arc;
  if (d < straightZ) {
    out.x = -halfW;
    out.z = halfD - rr - d;
    return;
  }
  d -= straightZ;
  const a = Math.PI + (Math.min(d, arc) / arc) * (Math.PI / 2);
  out.x = -halfW + rr + Math.cos(a) * rr;
  out.z = -halfD + rr + Math.sin(a) * rr;
}

/** Cylinder between two points (thin wire / rod). */
function makeRod(
  a: THREE.Vector3,
  b: THREE.Vector3,
  radius: number,
  material: THREE.Material,
  geometries: THREE.BufferGeometry[],
  radialSegments = 6,
): THREE.Mesh {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = Math.max(1e-5, dir.length());
  const geo = new THREE.CylinderGeometry(radius, radius, len, radialSegments, 1, false);
  geometries.push(geo);
  const mesh = new THREE.Mesh(geo, material);
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(UP, dir.normalize());
  return mesh;
}

/** Tube along a Catmull-Rom curve through points. */
function makeCurveTube(
  points: readonly THREE.Vector3[],
  radius: number,
  material: THREE.Material,
  geometries: THREE.BufferGeometry[],
  tubularSegments = 28,
  closed = false,
  radialSegments = 6,
): THREE.Mesh {
  const curve = new THREE.CatmullRomCurve3(points as THREE.Vector3[], closed, 'centripetal');
  const geo = new THREE.TubeGeometry(curve, tubularSegments, radius, radialSegments, closed);
  geometries.push(geo);
  return new THREE.Mesh(geo, material);
}

function latheGeometry(profile: readonly [number, number][], segments = 20): THREE.LatheGeometry {
  const pts = profile.map(([r, y]) => new THREE.Vector2(r, y));
  return new THREE.LatheGeometry(pts, segments);
}

/** Rounded-rectangle THREE.Shape centered on the origin (for ExtrudeGeometry). */
function makeRoundedRectShape(width: number, height: number, radius: number): THREE.Shape {
  const hw = width / 2;
  const hh = height / 2;
  const r = Math.min(radius, hw, hh);
  const shape = new THREE.Shape();
  shape.moveTo(-hw + r, -hh);
  shape.lineTo(hw - r, -hh);
  shape.absarc(hw - r, -hh + r, r, -Math.PI / 2, 0, false);
  shape.lineTo(hw, hh - r);
  shape.absarc(hw - r, hh - r, r, 0, Math.PI / 2, false);
  shape.lineTo(-hw + r, hh);
  shape.absarc(-hw + r, hh - r, r, Math.PI / 2, Math.PI, false);
  shape.lineTo(-hw, -hh + r);
  shape.absarc(-hw + r, -hh + r, r, Math.PI, Math.PI * 1.5, false);
  return shape;
}

/**
 * Beveled rounded-rectangle prism centered on the origin in X/Y and depth in
 * Z — used for the aero cycling-computer casing and brushed bezel plate.
 */
function makeRoundedRectPrism(
  width: number,
  height: number,
  radius: number,
  depth: number,
  bevel: number,
): THREE.ExtrudeGeometry {
  const geo = new THREE.ExtrudeGeometry(makeRoundedRectShape(width, height, radius), {
    depth,
    bevelEnabled: bevel > 0,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments: 6,
  });
  // ExtrudeGeometry spans z = -bevel .. depth + bevel; center around z = 0.
  geo.translate(0, 0, -depth / 2);
  return geo;
}

function buildWireBasket(
  chrome: THREE.Material,
  geometries: THREE.BufferGeometry[],
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'wire-basket';
  const halfW = 0.155;
  const halfD = 0.105;
  const corner = 0.05;
  const topY = 0.095;
  const botY = -0.095;
  const taper = 0.82;
  const samples = 56;

  const addRing = (scale: number, y: number, tubeRadius: number): void => {
    const pts: THREE.Vector3[] = [];
    const p: Point2 = { x: 0, z: 0 };
    for (let i = 0; i < samples; i++) {
      roundedRectPoint(halfW * scale, halfD * scale, corner * scale, i / samples, p);
      pts.push(new THREE.Vector3(p.x, y, p.z));
    }
    group.add(makeCurveTube(pts, tubeRadius, chrome, geometries, 72, true, 6));
  };

  // Rolled double top rim + fine intermediate weave rings.
  addRing(1, topY, 0.0042);
  addRing(1.006, topY - 0.0055, 0.002);
  addRing(0.965, topY * 0.66, 0.0015);
  addRing(0.93, topY * 0.34, 0.0022);
  addRing(0.895, topY * 0.08, 0.0014);
  addRing(0.86, botY * 0.42, 0.0022);
  addRing(0.84, botY * 0.72, 0.0014);
  addRing(0.83, botY * 0.2, 0.0013);
  addRing(taper, botY, 0.0032);

  // Braided binding wraps around the rolled top rim.
  const wrapSamples = 12;
  const wrapA: Point2 = { x: 0, z: 0 };
  const wrapB: Point2 = { x: 0, z: 0 };
  for (let i = 0; i < wrapSamples; i++) {
    const s = (i + 0.5) / wrapSamples;
    roundedRectPoint(halfW, halfD, corner, s, wrapA);
    roundedRectPoint(halfW, halfD, corner, (s + 0.004) % 1, wrapB);
    const wrapGeo = new THREE.CylinderGeometry(0.0054, 0.0054, 0.008, 8);
    geometries.push(wrapGeo);
    const wrap = new THREE.Mesh(wrapGeo, chrome);
    wrap.position.set(wrapA.x, topY, wrapA.z);
    wrap.quaternion.setFromUnitVectors(
      UP,
      new THREE.Vector3(wrapB.x - wrapA.x, 0, wrapB.z - wrapA.z).normalize(),
    );
    group.add(wrap);
  }

  // Fine vertical woven wires (28 thin strands around the perimeter).
  const wireCount = 28;
  const topP: Point2 = { x: 0, z: 0 };
  const botP: Point2 = { x: 0, z: 0 };
  for (let i = 0; i < wireCount; i++) {
    const s = (i + 0.5) / wireCount;
    roundedRectPoint(halfW, halfD, corner, s, topP);
    roundedRectPoint(halfW * taper, halfD * taper, corner * taper, s, botP);
    const a = new THREE.Vector3(topP.x, topY, topP.z);
    const b = new THREE.Vector3(botP.x, botY, botP.z);
    group.add(makeRod(a, b, 0.0015, chrome, geometries, 5));
  }

  // Bottom lattice
  const bw = halfW * taper - 0.02;
  const bd = halfD * taper - 0.02;
  for (let i = -2; i <= 2; i++) {
    const z = (i / 2.5) * bd;
    group.add(
      makeRod(new THREE.Vector3(-bw, botY, z), new THREE.Vector3(bw, botY, z), 0.0017, chrome, geometries, 5),
    );
    const x = (i / 2.5) * bw;
    group.add(
      makeRod(new THREE.Vector3(x, botY, -bd), new THREE.Vector3(x, botY, bd), 0.0017, chrome, geometries, 5),
    );
  }

  return group;
}

/* ------------------------------------------------------------------ */
/* Procedural material textures                                        */
/* ------------------------------------------------------------------ */

interface Canvas2D {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

interface MaterialTexturePair {
  /** Albedo / colour map — always tagged sRGB. */
  color: THREE.CanvasTexture;
  /** Linear data map (roughness or bump) — tagged NoColorSpace. */
  data: THREE.CanvasTexture;
}

function makeCanvas(width: number, height: number): Canvas2D | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  return { canvas, ctx };
}

interface TextureOptions {
  colorSpace: THREE.ColorSpace;
  repeatX?: number;
  repeatY?: number;
  anisotropy?: number;
  mipmaps?: boolean;
  clamp?: boolean;
}

function createCanvasTexture(
  canvas: HTMLCanvasElement,
  name: string,
  options: TextureOptions,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.name = name;
  tex.colorSpace = options.colorSpace;
  if (options.clamp) {
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
  } else {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
  }
  tex.repeat.set(options.repeatX ?? 1, options.repeatY ?? 1);
  tex.anisotropy = options.anisotropy ?? 4;
  if (options.mipmaps === false) {
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
  } else {
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
  }
  tex.needsUpdate = true;
  return tex;
}

/** Brushed anodized aluminum: sRGB streak albedo + linear roughness streaks. */
function createBrushedAluminumTextures(): MaterialTexturePair | null {
  const S = 256;
  const colorSurface = makeCanvas(S, S);
  const roughSurface = makeCanvas(S, S);
  if (!colorSurface || !roughSurface) return null;

  // Deterministic pseudo-random fine streaks running along the tube length (u).
  let seed = 1337;
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };

  const c = colorSurface.ctx;
  c.fillStyle = '#d6d6d6';
  c.fillRect(0, 0, S, S);
  for (let y = 0; y < S; y++) {
    const shade = 204 + Math.floor(rand() * 44); // 204..247
    c.fillStyle = `rgb(${shade},${shade},${shade})`;
    c.fillRect(0, y, S, 1);
    const roll = rand();
    if (roll > 0.78) {
      c.fillStyle = `rgba(255,255,255,${0.18 + rand() * 0.34})`;
      const x = Math.floor(rand() * S);
      const w = 18 + Math.floor(rand() * 84);
      c.fillRect(x, y, w, 1);
      if (x + w > S) c.fillRect(0, y, x + w - S, 1);
    } else if (roll < 0.22) {
      c.fillStyle = `rgba(66,76,86,${0.12 + rand() * 0.22})`;
      const x = Math.floor(rand() * S);
      const w = 14 + Math.floor(rand() * 70);
      c.fillRect(x, y, w, 1);
      if (x + w > S) c.fillRect(0, y, x + w - S, 1);
    }
  }

  const r = roughSurface.ctx;
  r.fillStyle = 'rgb(110,110,110)';
  r.fillRect(0, 0, S, S);
  for (let y = 0; y < S; y++) {
    const v = 68 + Math.floor(rand() * 74); // roughness 0.27..0.56
    r.fillStyle = `rgb(${v},${v},${v})`;
    r.fillRect(0, y, S, 1);
    if (rand() > 0.82) {
      const hv = 150 + Math.floor(rand() * 30);
      r.fillStyle = `rgb(${hv},${hv},${hv})`;
      const x = Math.floor(rand() * S);
      const w = 24 + Math.floor(rand() * 90);
      r.fillRect(x, y, w, 1);
      if (x + w > S) r.fillRect(0, y, x + w - S, 1);
    }
  }

  return {
    color: createCanvasTexture(colorSurface.canvas, 'brushed-aluminum-color', {
      colorSpace: THREE.SRGBColorSpace,
      anisotropy: 8,
    }),
    data: createCanvasTexture(roughSurface.canvas, 'brushed-aluminum-roughness', {
      colorSpace: THREE.NoColorSpace,
      anisotropy: 8,
    }),
  };
}

interface RubberTextureSet {
  color: THREE.CanvasTexture;
  normal: THREE.CanvasTexture;
  roughness: THREE.CanvasTexture;
}

/**
 * Ergonomic rubber grips: crisp 2× cross-hatch diamond knurling + finger ribs
 * in sRGB albedo, tangent-space normal map (from the height canvas) and a
 * linear roughness map. Palette extremes are preserved (#b4b8bc base,
 * #7e848a rib shadow) so the Wave 10 #121417 emissive floor + #33363a colour
 * still yield the #14171b darkest effective albedo and zero exact-black
 * pixels at dusk.
 */
function createRubberTextures(): RubberTextureSet | null {
  const W = 512;
  const H = 256;
  const colorSurface = makeCanvas(W, H);
  const heightSurface = makeCanvas(W, H);
  const roughSurface = makeCanvas(W, H);
  const normalSurface = makeCanvas(W, H);
  if (!colorSurface || !heightSurface || !roughSurface || !normalSurface) return null;

  const knurl = (
    ctx: CanvasRenderingContext2D,
    pitch: number,
    lineWidth: number,
    light: string,
    dark: string,
    offset = 0,
  ): void => {
    ctx.lineWidth = lineWidth;
    for (let i = -H - pitch * 2 + offset; i < W + H + pitch * 2; i += pitch) {
      ctx.strokeStyle = light;
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + H, H);
      ctx.stroke();
      ctx.strokeStyle = dark;
      ctx.beginPath();
      ctx.moveTo(i + H, 0);
      ctx.lineTo(i, H);
      ctx.stroke();
    }
  };

  const ribs = (ctx: CanvasRenderingContext2D, light: string, dark: string): void => {
    for (let y = 0; y < H; y += 32) {
      ctx.fillStyle = light;
      ctx.fillRect(0, y, W, 6);
      ctx.fillStyle = dark;
      ctx.fillRect(0, y + 6, W, 6);
    }
  };

  // Albedo: crisp main diamond cross-hatch + fine micro-weave + finger ribs.
  const c = colorSurface.ctx;
  c.fillStyle = '#b4b8bc';
  c.fillRect(0, 0, W, H);
  knurl(c, 16, 2.8, 'rgba(255,255,255,0.30)', 'rgba(56,62,68,0.34)');
  knurl(c, 5, 1, 'rgba(255,255,255,0.10)', 'rgba(48,54,60,0.12)', 1.5);
  ribs(c, '#f4f6f8', '#7e848a');

  // Height map for normal derivation: crisp ridges/grooves + ribs.
  const hctx = heightSurface.ctx;
  hctx.fillStyle = '#3c3c3c';
  hctx.fillRect(0, 0, W, H);
  knurl(hctx, 16, 2.8, '#e8e8e8', '#101010');
  knurl(hctx, 5, 1, '#8a8a8a', '#222222', 1.5);
  ribs(hctx, '#f0f0f0', '#141414');

  // Roughness map (linear, multiplied by material roughness 0.82):
  // knurl peaks satin ~0.56, grooves matte ~0.79, rubber base ~0.67.
  const rctx = roughSurface.ctx;
  rctx.fillStyle = 'rgb(210,210,210)';
  rctx.fillRect(0, 0, W, H);
  knurl(rctx, 16, 2.8, 'rgb(176,176,176)', 'rgb(244,244,244)');
  knurl(rctx, 5, 1, 'rgb(196,196,196)', 'rgb(232,232,232)', 1.5);
  ribs(rctx, 'rgb(186,186,186)', 'rgb(236,236,236)');

  // Tangent-space normal map from the height canvas (central differences).
  const heightData = hctx.getImageData(0, 0, W, H).data;
  const normalImg = normalSurface.ctx.createImageData(W, H);
  const nd = normalImg.data;
  const strength = 2.4;
  for (let y = 0; y < H; y++) {
    const yPrev = y === 0 ? H - 1 : y - 1;
    const yNext = y === H - 1 ? 0 : y + 1;
    for (let x = 0; x < W; x++) {
      const xPrev = x === 0 ? W - 1 : x - 1;
      const xNext = x === W - 1 ? 0 : x + 1;
      const hL = heightData[(y * W + xPrev) * 4]!;
      const hR = heightData[(y * W + xNext) * 4]!;
      const hU = heightData[(yPrev * W + x) * 4]!;
      const hD = heightData[(yNext * W + x) * 4]!;
      // Canvas y grows downward (= −V), so +V derivative = hU − hD.
      const nx = -((hR - hL) / 255) * strength;
      const ny = -((hU - hD) / 255) * strength;
      const nz = 1;
      const inv = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
      const idx = (y * W + x) * 4;
      nd[idx] = Math.round((nx * inv * 0.5 + 0.5) * 255);
      nd[idx + 1] = Math.round((ny * inv * 0.5 + 0.5) * 255);
      nd[idx + 2] = Math.round((nz * inv * 0.5 + 0.5) * 255);
      nd[idx + 3] = 255;
    }
  }
  normalSurface.ctx.putImageData(normalImg, 0, 0);

  return {
    color: createCanvasTexture(colorSurface.canvas, 'ergonomic-rubber-color', {
      colorSpace: THREE.SRGBColorSpace,
      anisotropy: 8,
    }),
    normal: createCanvasTexture(normalSurface.canvas, 'ergonomic-rubber-normal', {
      colorSpace: THREE.NoColorSpace,
      anisotropy: 8,
    }),
    roughness: createCanvasTexture(roughSurface.canvas, 'ergonomic-rubber-roughness', {
      colorSpace: THREE.NoColorSpace,
      anisotropy: 8,
    }),
  };
}

/** Satin-brushed lathe-turned brass: warm sheen bands + micro-grain roughness. */
function createBrassTextures(): MaterialTexturePair | null {
  const S = 128;
  const colorSurface = makeCanvas(S, S);
  const roughSurface = makeCanvas(S, S);
  if (!colorSurface || !roughSurface) return null;

  let seed = 4242;
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };

  const c = colorSurface.ctx;
  c.fillStyle = '#f0e5cd';
  c.fillRect(0, 0, S, S);
  for (let y = 0; y < S; y++) {
    const roll = rand();
    let tone = 232 + Math.floor(rand() * 21); // light warm neutral (tinted by material colour)
    if (roll > 0.86) tone = 250;
    else if (roll < 0.16) tone = 206;
    c.fillStyle = `rgb(${tone},${Math.min(255, tone - 8)},${Math.max(0, tone - 42)})`;
    c.fillRect(0, y, S, 1);
  }

  const r = roughSurface.ctx;
  r.fillStyle = 'rgb(52,52,52)';
  r.fillRect(0, 0, S, S);
  for (let y = 0; y < S; y++) {
    // Satin brushed brass: roughness 0.11..0.34 (+0.05 over the old mirror
    // polish) so warm golden speculars still read without looking like plastic.
    const v = Math.floor(28 + rand() * 58);
    r.fillStyle = `rgb(${v},${v},${v})`;
    r.fillRect(0, y, S, 1);
  }
  // Fine brushed micro-grain lines.
  r.fillStyle = 'rgba(118,118,118,0.58)';
  for (let y = 0; y < S; y += 4) r.fillRect(0, y, S, 1);

  return {
    color: createCanvasTexture(colorSurface.canvas, 'polished-brass-color', {
      colorSpace: THREE.SRGBColorSpace,
      anisotropy: 4,
    }),
    data: createCanvasTexture(roughSurface.canvas, 'polished-brass-roughness', {
      colorSpace: THREE.NoColorSpace,
      anisotropy: 4,
    }),
  };
}

/** Braided brake / shift cable housing: woven sRGB strands + linear bump weave. */
function createCableTextures(): MaterialTexturePair | null {
  const S = 128;
  const colorSurface = makeCanvas(S, S);
  const bumpSurface = makeCanvas(S, S);
  if (!colorSurface || !bumpSurface) return null;

  const weave = (ctx: CanvasRenderingContext2D, base: string, light: string, shadow: string, hi: string): void => {
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, S, S);
    // Under-layer diagonal strands (both directions) → shadowed braid grooves.
    ctx.lineWidth = 5;
    for (let i = -S; i < S * 2; i += 16) {
      ctx.strokeStyle = shadow;
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + S, S);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(i + S, 0);
      ctx.lineTo(i, S);
      ctx.stroke();
    }
    // Over-layer braid highlights offset half a pitch → woven diamond relief.
    ctx.lineWidth = 2.2;
    for (let i = -S; i < S * 2; i += 16) {
      ctx.strokeStyle = light;
      ctx.beginPath();
      ctx.moveTo(i + 8, 0);
      ctx.lineTo(i + 8 + S, S);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(i + 8 + S, 0);
      ctx.lineTo(i + 8, S);
      ctx.stroke();
    }
    // Center strand glints for crisp specular breakup.
    ctx.lineWidth = 0.9;
    for (let i = -S; i < S * 2; i += 16) {
      ctx.strokeStyle = hi;
      ctx.beginPath();
      ctx.moveTo(i + 8, 0);
      ctx.lineTo(i + 8 + S, S);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(i + 8 + S, 0);
      ctx.lineTo(i + 8, S);
      ctx.stroke();
    }
  };

  weave(colorSurface.ctx, '#23282e', '#3a424b', '#12161a', 'rgba(120,132,144,0.55)');
  weave(bumpSurface.ctx, '#3c3c3c', '#d6d6d6', '#161616', '#f0f0f0');

  return {
    color: createCanvasTexture(colorSurface.canvas, 'brake-cable-color', {
      colorSpace: THREE.SRGBColorSpace,
      repeatX: 8,
      repeatY: 1,
      anisotropy: 8,
    }),
    data: createCanvasTexture(bumpSurface.canvas, 'brake-cable-bump', {
      colorSpace: THREE.NoColorSpace,
      repeatX: 8,
      repeatY: 1,
      anisotropy: 8,
    }),
  };
}

const BEAM_TEXTURE_WIDTH = 128;
const BEAM_TEXTURE_HEIGHT = 96;
/** Normalized |2u−1| radial cutoff: alpha is exactly 0 for r ≥ 0.85. */
const BEAM_RADIAL_ZERO = 0.85;
/** Longitudinal window: alpha is exactly 0 for v ≤ 0.08 and v ≥ 0.92. */
const BEAM_LONGITUDINAL_MIN = 0.08;
const BEAM_LONGITUDINAL_MAX = 0.92;
const BEAM_PEAK_ALPHA = 0.85;

/**
 * Silky 2D headlight air-glow falloff: cosine-cubed radial profile (exact
 * 0.000 for r ≥ 0.85) × smooth dual-Gaussian longitudinal window (exact
 * 0.000 for v ≤ 0.08 and v ≥ 0.92). Every point on the UV quad border is
 * 0.000, so the additive quad shows zero polygon edge, zero circular rim and
 * zero horizontal far bar.
 */
function sampleBeamAlpha(u: number, v: number): number {
  const r = Math.abs(u * 2 - 1);
  if (r >= BEAM_RADIAL_ZERO) return 0;
  if (v <= BEAM_LONGITUDINAL_MIN || v >= BEAM_LONGITUDINAL_MAX) return 0;
  const radial = Math.pow(Math.cos((r / BEAM_RADIAL_ZERO) * Math.PI * 0.5), 3);
  const span = BEAM_LONGITUDINAL_MAX - BEAM_LONGITUDINAL_MIN;
  const t = (v - BEAM_LONGITUDINAL_MIN) / span;
  const window = Math.sin(Math.PI * t);
  const longitudinal = window * window;
  const gaussian = Math.exp(-Math.pow((v - 0.46) / 0.26, 2));
  return BEAM_PEAK_ALPHA * radial * longitudinal * gaussian;
}

/**
 * Warm amber-gold 2D air-glow texture with radial + longitudinal falloff.
 * Always returns a valid texture: CanvasTexture in the browser, or an
 * equivalent RGBA DataTexture in headless / Node runs.
 */
function createBeamTexture(): THREE.Texture {
  const width = BEAM_TEXTURE_WIDTH;
  const height = BEAM_TEXTURE_HEIGHT;
  const surface = makeCanvas(width, height);
  if (surface) {
    const img = surface.ctx.createImageData(width, height);
    const data = img.data;
    for (let y = 0; y < height; y++) {
      // Canvas row 0 = quad top; CanvasTexture flipY maps it to v = 1.
      const v = 1 - (y + 0.5) / height;
      const colorT = clamp01(
        (v - BEAM_LONGITUDINAL_MIN) / (BEAM_LONGITUDINAL_MAX - BEAM_LONGITUDINAL_MIN),
      );
      const cr = 255;
      const cg = Math.round(220 - 28 * colorT);
      const cb = Math.round(168 - 42 * colorT);
      for (let x = 0; x < width; x++) {
        const u = (x + 0.5) / width;
        const alpha = Math.round(sampleBeamAlpha(u, v) * 255);
        const idx = (y * width + x) * 4;
        data[idx] = cr;
        data[idx + 1] = cg;
        data[idx + 2] = cb;
        data[idx + 3] = alpha;
      }
    }
    surface.ctx.putImageData(img, 0, 0);
    return createCanvasTexture(surface.canvas, 'headlight-beam', {
      colorSpace: THREE.SRGBColorSpace,
      clamp: true,
      mipmaps: true,
      anisotropy: 8,
    });
  }

  // Headless fallback: same 2D falloff in an RGBA DataTexture. DataTexture
  // flipY=false maps row 0 to v≈0, so v uses (y + 0.5) / height here.
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const colorT = clamp01(
      (v - BEAM_LONGITUDINAL_MIN) / (BEAM_LONGITUDINAL_MAX - BEAM_LONGITUDINAL_MIN),
    );
    const cr = 255;
    const cg = Math.round(220 - 28 * colorT);
    const cb = Math.round(168 - 42 * colorT);
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const alpha = Math.round(sampleBeamAlpha(u, v) * 255);
      const idx = (y * width + x) * 4;
      data[idx] = cr;
      data[idx + 1] = cg;
      data[idx + 2] = cb;
      data[idx + 3] = alpha;
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  tex.name = 'headlight-beam';
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/** Radial warm amber-gold glow sprite for the lit headlight lens. */
function createHaloTexture(): THREE.CanvasTexture | null {
  const S = 128;
  const surface = makeCanvas(S, S);
  if (!surface) return null;
  const { ctx } = surface;
  const grad = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  grad.addColorStop(0, 'rgba(255,220,168,1)');
  grad.addColorStop(0.12, 'rgba(255,214,158,0.78)');
  grad.addColorStop(0.28, 'rgba(255,206,146,0.46)');
  grad.addColorStop(0.46, 'rgba(255,198,134,0.2)');
  grad.addColorStop(0.64, 'rgba(255,190,124,0.065)');
  grad.addColorStop(0.82, 'rgba(255,184,116,0.015)');
  grad.addColorStop(1, 'rgba(255,180,108,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, S, S);
  return createCanvasTexture(surface.canvas, 'headlight-halo', {
    colorSpace: THREE.SRGBColorSpace,
    clamp: true,
    mipmaps: false,
  });
}

/* ------------------------------------------------------------------ */
/* BikeHandlebar                                                       */
/* ------------------------------------------------------------------ */

export class BikeHandlebar {
  /** Root group — world transform is driven by CameraRig each frame. */
  readonly group = new THREE.Group();
  /** Camera-local offset of the handlebar clamp centre. */
  readonly localOffset: THREE.Vector3;

  private readonly assembly = new THREE.Group();
  private readonly steerPivot = new THREE.Group();
  private readonly bellPivot = new THREE.Group();
  private readonly bellDome = new THREE.Group();
  private readonly bellLeverPivot = new THREE.Group();
  private readonly wheelPivot = new THREE.Group();
  private readonly brakeLeverPivot = new THREE.Group();

  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly textures: THREE.Texture[] = [];

  private screenTexture: THREE.CanvasTexture | null = null;
  private screenContext: CanvasRenderingContext2D | null = null;
  private screenTimer = 0;
  private screenLampLevel = 0;
  /** Last drawn live compass bearing (rad, 0 = North, positive clockwise). */
  private screenBearingRad = Number.NaN;
  private routeDistanceM = 0;
  private routeProgressOverride: number | null = null;
  private wheelAngle = 0;
  private brakeSmooth = 0;

  // Front LED headlight (emissive lens / LED ring / beam cone / halo / warm road pool).
  private headlightLensMaterial: THREE.MeshStandardMaterial | null = null;
  private headlightRingMaterial: THREE.MeshStandardMaterial | null = null;
  private headlightBeamMaterial: THREE.MeshBasicMaterial | null = null;
  private headlightHaloMaterial: THREE.MeshBasicMaterial | null = null;
  private headlightLight: THREE.SpotLight | null = null;
  private headlightTarget: THREE.Object3D | null = null;
  private headlightEnabled = true;
  private headlightBeamHasMap = false;
  private headlightLevel = 0;
  private headlightOverride: number | null = null;
  private autoHeadlight = 0;
  private headlightSmoothInit = false;

  // Time-of-day environment reflection scaling (prevents metal / basket /
  // brass bell from reflecting a midday HDR sky against a dusk street).
  private timeOfDayOverride: HandlebarTimeOfDay | null = null;
  private currentEnvScale = 1;
  private currentClearcoatScale = 1;
  private appliedEnvScale = 1;
  private appliedClearcoatScale = 1;
  private envScaleInit = false;
  private readonly reflectiveMaterials: ReflectiveMaterialEntry[] = [];
  private readonly lightingScratch = { dark: 0, golden: 0 };

  private time = 0;
  private bellActive = false;
  private bellTime = 0;
  private lastPedalPhase = 0;
  private pedalEnergy = 0;
  private lastCurbImpulse = 0;
  private rollKickFlip = 1;
  private jitterY = 0;
  private jitterYVel = 0;
  private jitterRoll = 0;
  private jitterRollVel = 0;
  private readonly axisScratch = new THREE.Vector3();

  constructor(options: BikeHandlebarOptions = {}) {
    const offset = options.position ?? [0, -0.31, -0.52];
    this.localOffset = new THREE.Vector3(offset[0], offset[1], offset[2]);
    this.group.name = 'BikeHandlebar';
    this.group.position.copy(this.localOffset);
    this.group.scale.setScalar(options.scale ?? 1);

    const aluTex = createBrushedAluminumTextures();
    const rubberTex = createRubberTextures();
    const brassTex = createBrassTextures();
    const cableTex = createCableTextures();
    const beamTex = createBeamTexture();
    const haloTex = createHaloTexture();
    for (const tex of [
      aluTex?.color,
      aluTex?.data,
      rubberTex?.color,
      rubberTex?.normal,
      rubberTex?.roughness,
      brassTex?.color,
      brassTex?.data,
      cableTex?.color,
      cableTex?.data,
      beamTex,
      haloTex,
    ]) {
      if (tex) this.textures.push(tex);
    }

    this.headlightEnabled = options.headlight ?? true;

    // Brushed anodized aluminum riser bar / fork / fender / levers.
    const metal = new THREE.MeshPhysicalMaterial({
      color: options.metalColor ?? 0xd3dae1,
      map: aluTex?.color ?? null,
      metalness: 0.92,
      roughness: aluTex ? 1.0 : 0.34,
      roughnessMap: aluTex?.data ?? null,
      bumpMap: aluTex?.data ?? null,
      bumpScale: 0.008,
      clearcoat: 0.34,
      clearcoatRoughness: 0.26,
      envMapIntensity: 1.55,
    });
    metal.name = 'brushed-anodized-aluminum';

    // Chrome-steel wire basket — full metalness picks up sky/environment sheen
    // instead of reading as flat white.
    const basketMetal = new THREE.MeshPhysicalMaterial({
      color: 0xa7b6c6,
      metalness: 1.0,
      roughness: aluTex ? 0.7 : 0.24,
      roughnessMap: aluTex?.data ?? null,
      clearcoat: 0.55,
      clearcoatRoughness: 0.16,
      envMapIntensity: 2.05,
    });
    basketMetal.name = 'chrome-wire-steel';

    // Dark graphite anodized metal: lifted from near-black #23292f to
    // #2b323a, with a faint #121417 emissive floor so collars / clamps / the
    // stem never quantize to exact (0,0,0) under the dusk ACES curve.
    const darkMetal = new THREE.MeshStandardMaterial({
      color: 0x2b323a,
      metalness: 0.82,
      roughness: 0.36,
      envMapIntensity: 1.25,
      emissive: new THREE.Color(0x121417),
      emissiveIntensity: 1,
    });
    darkMetal.name = 'graphite-metal';

    // Ergonomic knurled matte rubber grips + front tire. Base colour lifted
    // from #272b30 to #33363a: multiplied by the #7e848a rib-shadow map texel
    // the effective darkest albedo lands at #14171b (from #0e1115, near-zero
    // black) and the base map at #212529; the faint #121417 emissive floor
    // guarantees the dusk ACES curve never quantizes the grip band to exact
    // (0,0,0).
    const rubber = new THREE.MeshStandardMaterial({
      color: options.rubberColor ?? 0x33363a,
      map: rubberTex?.color ?? null,
      normalMap: rubberTex?.normal ?? null,
      normalScale: new THREE.Vector2(0.9, 0.9),
      roughnessMap: rubberTex?.roughness ?? null,
      metalness: 0.0,
      roughness: 0.82,
      envMapIntensity: 0.35,
      emissive: new THREE.Color(0x121417),
      emissiveIntensity: 1,
    });
    rubber.name = 'ergonomic-rubber';

    // Warm satin-brushed brass bell dome / lever with crisp golden highlights.
    const brass = new THREE.MeshPhysicalMaterial({
      color: options.brassColor ?? 0xf0bd5a,
      map: brassTex?.color ?? null,
      metalness: 1.0,
      roughness: brassTex ? 1.0 : 0.19,
      roughnessMap: brassTex?.data ?? null,
      bumpMap: brassTex?.data ?? null,
      bumpScale: 0.012,
      clearcoat: 0.6,
      clearcoatRoughness: 0.08,
      envMapIntensity: 2.4,
    });
    brass.name = 'polished-brass';

    // Coiled brake-cable housing.
    const cable = new THREE.MeshStandardMaterial({
      color: cableTex ? 0xffffff : 0x30353c,
      map: cableTex?.color ?? null,
      metalness: 0.3,
      roughness: 0.5,
      bumpMap: cableTex?.data ?? null,
      bumpScale: 0.035,
      envMapIntensity: 1.1,
    });
    cable.name = 'brake-cable-housing';

    const brassDouble = brass.clone();
    brassDouble.side = THREE.DoubleSide;
    brassDouble.name = 'polished-brass-double';

    // Front LED headlight materials (intensities driven each frame from the
    // auto-detected night level or a manual override). The warm amber-gold
    // lens and cyan LED ring stay below the 0.90 dusk bloom threshold so the
    // lens core glows without nuclear bloom.
    const headlightLens = new THREE.MeshStandardMaterial({
      color: 0x1a2026,
      metalness: 0.15,
      roughness: 0.1,
      emissive: new THREE.Color(0xffd699),
      emissiveIntensity: 0.06,
      envMapIntensity: 1.5,
    });
    headlightLens.name = 'headlight-lens';

    const headlightRing = new THREE.MeshStandardMaterial({
      color: 0x2c3339,
      metalness: 0.4,
      roughness: 0.28,
      emissive: new THREE.Color(0xc4f3ff),
      emissiveIntensity: 0.18,
      envMapIntensity: 1.0,
    });
    headlightRing.name = 'headlight-led-ring';

    // Capture the daylight reflection / clearcoat baselines of every
    // non-emissive handlebar material so time-of-day presets can scale them
    // without recreating materials.
    const trackReflective = (
      material: THREE.MeshStandardMaterial,
      physical: THREE.MeshPhysicalMaterial | null,
    ): void => {
      this.reflectiveMaterials.push({
        material,
        baseEnvMapIntensity: material.envMapIntensity,
        physical,
        baseClearcoat: physical ? physical.clearcoat : 0,
      });
    };
    trackReflective(metal, metal);
    trackReflective(basketMetal, basketMetal);
    trackReflective(darkMetal, null);
    trackReflective(rubber, null);
    trackReflective(brass, brass);
    trackReflective(brassDouble, brassDouble);
    trackReflective(cable, null);
    trackReflective(headlightLens, null);
    trackReflective(headlightRing, null);

    const headlightBeam = new THREE.MeshBasicMaterial({
      map: beamTex,
      color: 0xffdca8,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: true,
      fog: false,
    });
    headlightBeam.name = 'headlight-beam';
    headlightBeam.visible = false;

    const headlightHalo = new THREE.MeshBasicMaterial({
      map: haloTex,
      color: 0xffdca8,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: true,
      fog: false,
    });
    headlightHalo.name = 'headlight-halo';
    headlightHalo.visible = false;

    this.headlightLensMaterial = headlightLens;
    this.headlightRingMaterial = headlightRing;
    this.headlightBeamMaterial = headlightBeam;
    this.headlightHaloMaterial = headlightHalo;
    this.headlightBeamHasMap = true;

    this.materials.push(
      metal,
      basketMetal,
      darkMetal,
      rubber,
      brass,
      cable,
      brassDouble,
      headlightLens,
      headlightRing,
      headlightBeam,
      headlightHalo,
    );

    const screenMaterial = this.createScreenMaterial(darkMetal);

    this.group.add(this.assembly);
    this.assembly.add(this.steerPivot);

    this.buildFrame(darkMetal, metal);
    this.buildHandlebar(metal, rubber, cable, darkMetal);
    this.buildBasket(metal, basketMetal);
    this.buildBell(darkMetal, metal, brassDouble, brass);
    this.buildWheel(metal, darkMetal, rubber);
    this.buildPhone(darkMetal, metal, screenMaterial, headlightRing);
    this.buildHeadlight(
      darkMetal,
      metal,
      headlightLens,
      headlightRing,
      headlightBeam,
      headlightHalo,
    );

    // Collapse static sub-meshes into one mesh per material, baking each
    // child's transform into its cloned geometry. Animated pivots (steering,
    // bell dome, bell lever, brake levers, spinning wheel rim) stay as
    // independent groups.
    this.mergeStaticSubtree(this.assembly, [this.steerPivot], 'handlebar-frame');
    this.mergeStaticSubtree(this.bellDome, [], 'handlebar-bell-dome');
    this.mergeStaticSubtree(this.bellLeverPivot, [], 'handlebar-bell-lever');
    this.mergeStaticSubtree(this.brakeLeverPivot, [], 'handlebar-brake-levers');
    this.mergeStaticSubtree(this.wheelPivot, [], 'handlebar-wheel');
    this.mergeStaticSubtree(
      this.steerPivot,
      [this.bellDome, this.bellLeverPivot, this.brakeLeverPivot, this.wheelPivot],
      'handlebar-steer',
    );

    // Warm SpotLight road pool: added *after* static merging so the prune pass
    // keeps the light + its target attached to the steering subtree.
    this.installHeadlightLight();

    this.group.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (mesh.isMesh) {
        mesh.frustumCulled = false;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
      }
    });
  }

  private buildFrame(darkMetal: THREE.Material, metal: THREE.Material): void {
    // Stem + head tube along a line tilted back ~18° toward the rider.
    const stem = makeCurveTube(
      [
        new THREE.Vector3(0, 0.03, 0.004),
        new THREE.Vector3(0, -0.015, 0.045),
        new THREE.Vector3(0, -0.1, 0.082),
        new THREE.Vector3(0, -0.3, 0.148),
      ],
      0.018,
      darkMetal,
      this.geometries,
      18,
      false,
      10,
    );
    stem.name = 'stem';
    this.assembly.add(stem);

    const headTube = makeCurveTube(
      [
        new THREE.Vector3(0, -0.11, 0.086),
        new THREE.Vector3(0, -0.2, 0.118),
        new THREE.Vector3(0, -0.32, 0.156),
      ],
      0.027,
      darkMetal,
      this.geometries,
      10,
      false,
      12,
    );
    headTube.name = 'head-tube';
    this.assembly.add(headTube);

    // Headset spacer rings
    for (const [y, z] of [
      [-0.1, 0.08],
      [-0.115, 0.086],
      [-0.305, 0.148],
    ] as const) {
      const geo = new THREE.CylinderGeometry(0.032, 0.032, 0.012, 16);
      this.geometries.push(geo);
      const ring = new THREE.Mesh(geo, metal);
      ring.position.set(0, y, z);
      ring.quaternion.setFromUnitVectors(UP, STEER_AXIS);
      this.assembly.add(ring);
    }

    // Forged stem clamp: a dark anodized cylindrical collar wrapped around the
    // bar centre, plus a machined rider-facing faceplate with four small
    // silver hex-bolt heads (replaces the old raw box clamp).
    addOrientedCylinder(
      new THREE.Vector3(0, 0.036, 0),
      new THREE.Vector3(1, 0, 0),
      0.0225,
      0.0225,
      0.046,
      24,
      darkMetal,
      this.geometries,
      this.steerPivot,
    );

    const faceplateGeo = new THREE.CylinderGeometry(0.0205, 0.0225, 0.012, 24);
    faceplateGeo.rotateX(Math.PI / 2);
    this.geometries.push(faceplateGeo);
    const faceplate = new THREE.Mesh(faceplateGeo, darkMetal);
    faceplate.name = 'stem-faceplate';
    faceplate.position.set(0, 0.0415, 0.012);
    this.steerPivot.add(faceplate);

    for (const bx of [-0.0118, 0.0118] as const) {
      for (const by of [-0.0108, 0.0108] as const) {
        const boltGeo = new THREE.CylinderGeometry(0.0032, 0.0032, 0.004, 6);
        boltGeo.rotateX(Math.PI / 2);
        this.geometries.push(boltGeo);
        const bolt = new THREE.Mesh(boltGeo, metal);
        bolt.name = 'stem-faceplate-bolt';
        bolt.position.set(bx, 0.0415 + by, 0.0192);
        this.steerPivot.add(bolt);
      }
    }

    const topCapGeo = new THREE.CylinderGeometry(0.0105, 0.0105, 0.006, 18);
    this.geometries.push(topCapGeo);
    const topCap = new THREE.Mesh(topCapGeo, metal);
    topCap.name = 'stem-top-cap';
    topCap.position.set(0, 0.0595, 0);
    this.steerPivot.add(topCap);
  }

  private buildHandlebar(
    metal: THREE.Material,
    rubber: THREE.Material,
    cable: THREE.Material,
    darkMetal: THREE.Material,
  ): void {
    // Metal riser bar
    const barPoints = HANDLEBAR_CURVE_POINTS.map(([x, y, z]) => new THREE.Vector3(x, y, z));
    const bar = makeCurveTube(barPoints, 0.0125, metal, this.geometries, 48, false, 14);
    bar.name = 'riser-bar';
    this.steerPivot.add(bar);

    // Bar end caps
    for (const side of [-1, 1] as const) {
      const endGeo = new THREE.SphereGeometry(0.0128, 12, 10);
      this.geometries.push(endGeo);
      const end = new THREE.Mesh(endGeo, metal);
      end.position.set(side * 0.326, 0.006, 0.042);
      this.steerPivot.add(end);
    }

    // Shared brake-lever hinge pivot (both levers share the same hinge line
    // along the bar axis, so one pivot squeezes them symmetrically).
    this.brakeLeverPivot.name = 'brake-levers';
    this.brakeLeverPivot.position.set(0, 0.014, -0.004);
    this.steerPivot.add(this.brakeLeverPivot);

    // Ergonomic ribbed rubber grips (LatheGeometry aligned to the bar ends)
    const dirRight = new THREE.Vector3(0.105, -0.012, 0.02).normalize();
    for (const side of [-1, 1] as const) {
      const gripGroup = new THREE.Group();
      gripGroup.name = side > 0 ? 'grip-right' : 'grip-left';
      gripGroup.position.set(side * 0.272, 0.0125, 0.0315);
      const dir = dirRight.clone();
      if (side < 0) dir.x = -dir.x;
      gripGroup.quaternion.setFromUnitVectors(UP, dir);

      const lathe = latheGeometry(GRIP_PROFILE, 32);
      this.geometries.push(lathe);
      const gripMesh = new THREE.Mesh(lathe, rubber);
      gripGroup.add(gripMesh);

      // Close both grip ends with rubber end rings
      for (const capY of [-0.06, 0.06]) {
        const capGeo = new THREE.CylinderGeometry(0.0172, 0.0172, 0.0055, 16);
        this.geometries.push(capGeo);
        const cap = new THREE.Mesh(capGeo, rubber);
        cap.position.y = capY;
        gripGroup.add(cap);
      }
      this.steerPivot.add(gripGroup);

      // CNC anodized lock-on collar at the inner grip end: dark alloy band,
      // machined silver chamfer rings at both edges, three tiny silver hex
      // bolts around the upper arc and a matching machined outer end plug.
      const collarCenter = gripGroup.position.clone().addScaledVector(dir, -0.066);
      addOrientedCylinder(
        collarCenter,
        dir,
        0.0212,
        0.0212,
        0.011,
        28,
        darkMetal,
        this.geometries,
        this.steerPivot,
      );
      for (const ringOffset of [-0.0052, 0.0052] as const) {
        addOrientedCylinder(
          collarCenter.clone().addScaledVector(dir, ringOffset),
          dir,
          0.0217,
          0.0217,
          0.0024,
          28,
          metal,
          this.geometries,
          this.steerPivot,
        );
      }
      const perpA = new THREE.Vector3(0, 1, 0).cross(dir).normalize();
      const perpB = dir.clone().cross(perpA).normalize();
      for (const boltAngle of [0.25 * Math.PI, 0.5 * Math.PI, 0.75 * Math.PI] as const) {
        const radial = new THREE.Vector3()
          .copy(perpA)
          .multiplyScalar(Math.cos(boltAngle))
          .addScaledVector(perpB, Math.sin(boltAngle))
          .normalize();
        const boltCenter = collarCenter.clone().addScaledVector(radial, 0.0212);
        addOrientedCylinder(
          boltCenter,
          radial,
          0.0022,
          0.0022,
          0.003,
          6,
          metal,
          this.geometries,
          this.steerPivot,
        );
      }
      // Machined outer grip end plug.
      addOrientedCylinder(
        gripGroup.position.clone().addScaledVector(dir, 0.0625),
        dir,
        0.0178,
        0.0178,
        0.005,
        20,
        metal,
        this.geometries,
        this.steerPivot,
      );

      // Sleek dark-graphite anodized split clamp wrapped around the bar just
      // inboard of the grip collar, with a compact forged master-hood body.
      const barAxis = new THREE.Vector3(side * 0.11, -0.013, 0.014).normalize();
      const clampCenter = new THREE.Vector3(side * 0.198, 0.0206, 0.0192);
      addOrientedCylinder(
        clampCenter,
        barAxis,
        0.0186,
        0.0186,
        0.01,
        20,
        darkMetal,
        this.geometries,
        this.steerPivot,
      );
      {
        // Split-clamp pinch bolt head (small silver hex).
        const boltGeo = new THREE.CylinderGeometry(0.0033, 0.0033, 0.005, 6);
        this.geometries.push(boltGeo);
        const bolt = new THREE.Mesh(boltGeo, metal);
        bolt.name = side > 0 ? 'brake-clamp-bolt-right' : 'brake-clamp-bolt-left';
        bolt.position.set(side * 0.198, 0.0378, 0.0155);
        bolt.rotation.x = 0.35;
        this.steerPivot.add(bolt);
      }

      // Compact forged master-hood body (overlaps the clamp and houses the
      // lever hinge + cable exit).
      const hoodGeo = new THREE.SphereGeometry(1, 16, 12);
      hoodGeo.scale(0.0085, 0.0108, 0.021);
      this.geometries.push(hoodGeo);
      const hood = new THREE.Mesh(hoodGeo, darkMetal);
      hood.name = side > 0 ? 'brake-hood-right' : 'brake-hood-left';
      hood.position.set(side * 0.199, 0.019, 0.0005);
      this.steerPivot.add(hood);

      const pivotCapGeo = new THREE.SphereGeometry(0.0034, 10, 8);
      this.geometries.push(pivotCapGeo);
      const pivotCap = new THREE.Mesh(pivotCapGeo, metal);
      pivotCap.name = side > 0 ? 'brake-pivot-cap-right' : 'brake-pivot-cap-left';
      pivotCap.position.set(side * 0.199, 0.0298, -0.004);
      this.steerPivot.add(pivotCap);

      // Sculpted forged brushed-aluminum two-finger brake lever blade,
      // re-profiled so it projects forward (-z) and sits above the grip
      // silhouette from the cockpit camera (clearly visible in front of the
      // dark rubber grips) and ends in a smooth curled ball tip. The blade
      // lives in the animated brakeLeverPivot and squeezes with brakeSmooth.
      const bladePoints = [
        new THREE.Vector3(side * 0.204, 0.001, 0.002),
        new THREE.Vector3(side * 0.219, 0.0, -0.021),
        new THREE.Vector3(side * 0.239, -0.002, -0.041),
        new THREE.Vector3(side * 0.260, -0.004, -0.056),
        new THREE.Vector3(side * 0.276, -0.001, -0.0625),
      ];
      const blade = makeCurveTube(bladePoints, 0.0054, metal, this.geometries, 22, false, 8);
      blade.name = side > 0 ? 'brake-lever-right' : 'brake-lever-left';
      this.brakeLeverPivot.add(blade);

      const tipGeo = new THREE.SphereGeometry(0.0062, 10, 8);
      this.geometries.push(tipGeo);
      const tip = new THREE.Mesh(tipGeo, metal);
      tip.name = side > 0 ? 'brake-lever-tip-right' : 'brake-lever-tip-left';
      tip.position.set(side * 0.280, -0.001, -0.063);
      this.brakeLeverPivot.add(tip);

      // Braided brake + shift cable housings curving cleanly downward toward
      // the head tube. The brake housing exits through a silver barrel adjuster
      // backed by a dark hex lock-nut; a thinner shift housing runs just
      // inboard with its own ferrule.
      const cablePoints = [
        new THREE.Vector3(side * 0.202, 0.01, 0.004),
        new THREE.Vector3(side * 0.176, -0.04, -0.03),
        new THREE.Vector3(side * 0.11, -0.1, -0.026),
        new THREE.Vector3(side * 0.05, -0.165, 0.024),
        new THREE.Vector3(side * 0.026, -0.262, 0.092),
      ];
      const cableMesh = makeCurveTube(cablePoints, 0.0032, cable, this.geometries, 40, false, 8);
      cableMesh.name = side > 0 ? 'brake-cable-right' : 'brake-cable-left';
      this.steerPivot.add(cableMesh);

      const startDir = new THREE.Vector3()
        .subVectors(cablePoints[1]!, cablePoints[0]!)
        .normalize();
      // Dark hex lock-nut against the hood exit.
      addOrientedCylinder(
        cablePoints[0]!.clone().addScaledVector(startDir, 0.001),
        startDir,
        0.0062,
        0.0064,
        0.004,
        6,
        darkMetal,
        this.geometries,
        this.steerPivot,
      );
      // Silver knurled barrel adjuster.
      addOrientedCylinder(
        cablePoints[0]!.clone().addScaledVector(startDir, 0.006),
        startDir,
        0.0048,
        0.0056,
        0.012,
        12,
        metal,
        this.geometries,
        this.steerPivot,
      );
      const endDir = new THREE.Vector3()
        .subVectors(cablePoints[4]!, cablePoints[3]!)
        .normalize();
      const endFerruleCenter = cablePoints[4]!.clone().addScaledVector(endDir, -0.01);
      addOrientedCylinder(
        endFerruleCenter,
        endDir,
        0.0056,
        0.0048,
        0.022,
        10,
        metal,
        this.geometries,
        this.steerPivot,
      );

      // Braided shift housing (thinner companion strand).
      const shiftPoints = [
        new THREE.Vector3(side * 0.191, 0.017, 0.014),
        new THREE.Vector3(side * 0.163, -0.03, -0.004),
        new THREE.Vector3(side * 0.104, -0.092, -0.006),
        new THREE.Vector3(side * 0.062, -0.155, 0.036),
        new THREE.Vector3(side * 0.036, -0.238, 0.088),
      ];
      const shiftMesh = makeCurveTube(shiftPoints, 0.0026, cable, this.geometries, 34, false, 8);
      shiftMesh.name = side > 0 ? 'shift-cable-right' : 'shift-cable-left';
      this.steerPivot.add(shiftMesh);
      const shiftDir = new THREE.Vector3()
        .subVectors(shiftPoints[1]!, shiftPoints[0]!)
        .normalize();
      addOrientedCylinder(
        shiftPoints[0]!.clone().addScaledVector(shiftDir, 0.003),
        shiftDir,
        0.0036,
        0.0042,
        0.01,
        8,
        darkMetal,
        this.geometries,
        this.steerPivot,
      );
    }

    // Machined cylindrical band clamp seating the brass bell on the bar
    // (replaces the old bright boxy bracket).
    const bellBarCenter = new THREE.Vector3(0.168, 0.0242, 0.0155);
    const bellBarAxis = new THREE.Vector3(0.11, -0.013, 0.014).normalize();
    addOrientedCylinder(
      bellBarCenter,
      bellBarAxis,
      0.0162,
      0.0162,
      0.014,
      20,
      metal,
      this.geometries,
      this.steerPivot,
    );
  }

  private buildBasket(metal: THREE.Material, basketMetal: THREE.Material): void {
    const basket = buildWireBasket(basketMetal, this.geometries);
    basket.position.set(0, -0.17, -0.3);
    this.steerPivot.add(basket);

    // Mounting brackets from the back rim to the stem / bar clamp
    const bracketPairs: readonly [THREE.Vector3, THREE.Vector3][] = [
      [new THREE.Vector3(0.09, -0.075, -0.195), new THREE.Vector3(0.048, 0.0, 0.002)],
      [new THREE.Vector3(-0.09, -0.075, -0.195), new THREE.Vector3(-0.048, 0.0, 0.002)],
      [new THREE.Vector3(0.07, -0.25, -0.2), new THREE.Vector3(0.026, -0.17, 0.07)],
      [new THREE.Vector3(-0.07, -0.25, -0.2), new THREE.Vector3(-0.026, -0.17, 0.07)],
    ];
    for (const [a, b] of bracketPairs) {
      this.steerPivot.add(makeRod(a, b, 0.0038, metal, this.geometries, 6));
    }
  }

  /**
   * Proportionate Crane Suzu-style commuter brass thumb bell (0.62 scale →
   * ~4.8 cm dome), seated on the right bar with a machined band clamp, crisp
   * inner striker spring + thumb lever, and satin-brushed brass highlights.
   */
  private buildBell(
    darkMetal: THREE.Material,
    metal: THREE.Material,
    brassDouble: THREE.Material,
    brass: THREE.Material,
  ): void {
    this.bellPivot.position.set(0.168, 0.030, 0.011);
    this.bellPivot.scale.setScalar(0.62);
    this.bellPivot.name = 'bell';

    // Base plate
    const baseGeo = new THREE.CylinderGeometry(0.032, 0.034, 0.006, 20);
    this.geometries.push(baseGeo);
    const base = new THREE.Mesh(baseGeo, darkMetal);
    base.position.y = 0.001;
    this.bellPivot.add(base);

    // Dome (rings around its base) — flared skirt lip catches warm speculars.
    const domeGeo = latheGeometry(BELL_DOME_PROFILE, 32);
    this.geometries.push(domeGeo);
    const domeMesh = new THREE.Mesh(domeGeo, brassDouble);
    this.bellDome.add(domeMesh);

    // Decorative bead ring around the shoulder for a crisp highlight line.
    const beadGeo = new THREE.TorusGeometry(0.0344, 0.0013, 6, 30);
    beadGeo.rotateX(Math.PI / 2);
    this.geometries.push(beadGeo);
    const bead = new THREE.Mesh(beadGeo, brass);
    bead.position.y = 0.013;
    this.bellDome.add(bead);

    const knobGeo = new THREE.SphereGeometry(0.0058, 12, 9);
    this.geometries.push(knobGeo);
    const knob = new THREE.Mesh(knobGeo, brassDouble);
    knob.position.y = 0.0515;
    this.bellDome.add(knob);
    this.bellPivot.add(this.bellDome);

    // Crisp striker spring + thumb lever on the inner side.
    this.bellLeverPivot.position.set(-0.03, 0.008, 0.01);
    const leverPts = [
      new THREE.Vector3(-0.002, 0, 0.002),
      new THREE.Vector3(-0.012, 0.001, 0.005),
      new THREE.Vector3(-0.024, 0.001, 0.01),
    ];
    const lever = makeCurveTube(leverPts, 0.0022, brass, this.geometries, 10, false, 6);
    lever.name = 'bell-thumb-lever';
    this.bellLeverPivot.add(lever);

    const padGeo = new THREE.SphereGeometry(0.0065, 10, 8);
    padGeo.scale(0.9, 0.45, 1.25);
    this.geometries.push(padGeo);
    const pad = new THREE.Mesh(padGeo, brass);
    pad.name = 'bell-thumb-pad';
    pad.position.set(-0.025, 0.001, 0.0105);
    this.bellLeverPivot.add(pad);

    // Small helically wound steel striker spring nestled under the lever.
    const coilPts: THREE.Vector3[] = [];
    const coils = 5;
    const coilSamples = coils * 8;
    for (let i = 0; i <= coilSamples; i++) {
      const t = i / coilSamples;
      const ang = t * coils * Math.PI * 2;
      coilPts.push(
        new THREE.Vector3(
          -0.004 - t * 0.016,
          Math.cos(ang) * 0.0037,
          0.004 + Math.sin(ang) * 0.0037,
        ),
      );
    }
    const spring = makeCurveTube(coilPts, 0.00095, metal, this.geometries, coilSamples, false, 5);
    spring.name = 'bell-striker-spring';
    this.bellLeverPivot.add(spring);

    // Crisp steel striker arm + ball tapping the brass dome on ring.
    const strikerPts = [
      new THREE.Vector3(-0.004, 0.003, 0.004),
      new THREE.Vector3(-0.011, 0.005, 0.008),
      new THREE.Vector3(-0.016, 0.006, 0.01),
    ];
    const strikerArm = makeCurveTube(strikerPts, 0.0012, metal, this.geometries, 8, false, 5);
    strikerArm.name = 'bell-striker-arm';
    this.bellLeverPivot.add(strikerArm);
    const strikerBallGeo = new THREE.SphereGeometry(0.0022, 8, 6);
    this.geometries.push(strikerBallGeo);
    const strikerBall = new THREE.Mesh(strikerBallGeo, metal);
    strikerBall.name = 'bell-striker-ball';
    strikerBall.position.set(-0.0165, 0.0062, 0.0102);
    this.bellLeverPivot.add(strikerBall);

    this.bellPivot.add(this.bellLeverPivot);

    this.steerPivot.add(this.bellPivot);
  }

  private buildWheel(metal: THREE.Material, darkMetal: THREE.Material, rubber: THREE.Material): void {
    const center = WHEEL_CENTER;

    // Front fork crown tucked beneath the head tube.
    const crownGeo = new THREE.BoxGeometry(0.092, 0.022, 0.034);
    this.geometries.push(crownGeo);
    const crown = new THREE.Mesh(crownGeo, darkMetal);
    crown.name = 'fork-crown';
    crown.position.set(0, -0.332, 0.146);
    crown.rotation.x = HEAD_TILT;
    this.steerPivot.add(crown);

    // Twin fork legs sweeping forward to the front axle.
    for (const side of [-1, 1] as const) {
      const legPts = [
        new THREE.Vector3(side * 0.039, -0.338, 0.138),
        new THREE.Vector3(side * 0.041, -0.352, -0.08),
        new THREE.Vector3(side * 0.036, -0.37, -0.29),
        new THREE.Vector3(side * 0.029, center.y, center.z),
      ];
      const leg = makeCurveTube(legPts, 0.0075, metal, this.geometries, 22, false, 8);
      leg.name = side > 0 ? 'fork-leg-right' : 'fork-leg-left';
      this.steerPivot.add(leg);
    }

    // Curved front fender peeking below the wire basket.
    const fenderRadius = WHEEL_RADIUS + 0.021;
    const fenderPts: THREE.Vector3[] = [];
    const fenderSamples = 12;
    const fenderStart = -0.85;
    const fenderSpan = 2.35;
    for (let i = 0; i <= fenderSamples; i++) {
      const a = fenderStart + (i / fenderSamples) * fenderSpan;
      fenderPts.push(
        new THREE.Vector3(
          0,
          center.y + Math.cos(a) * fenderRadius,
          center.z - Math.sin(a) * fenderRadius,
        ),
      );
    }
    const fender = makeCurveTube(fenderPts, 0.0065, metal, this.geometries, 30, false, 6);
    fender.name = 'front-fender';
    this.steerPivot.add(fender);

    // Fender stays from the axle ends to the fender tips.
    for (const side of [-1, 1] as const) {
      const a = side > 0 ? fenderStart : fenderStart + fenderSpan;
      const stayTip = new THREE.Vector3(
        0,
        center.y + Math.cos(a) * fenderRadius,
        center.z - Math.sin(a) * fenderRadius,
      );
      const hubEnd = new THREE.Vector3(side * 0.033, center.y, center.z);
      this.steerPivot.add(makeRod(hubEnd, stayTip, 0.002, metal, this.geometries, 5));
    }

    // Static tire torus (rotationally symmetric; spinning rim/spokes sit inside).
    const tireGeo = new THREE.TorusGeometry(WHEEL_RADIUS, WHEEL_TIRE_TUBE, 10, 36);
    tireGeo.rotateY(Math.PI / 2);
    this.geometries.push(tireGeo);
    const tire = new THREE.Mesh(tireGeo, rubber);
    tire.name = 'front-tire';
    tire.position.copy(center);
    this.steerPivot.add(tire);

    // Animated rotating spoked rim — `wheelPivot` spins with `speed`.
    this.wheelPivot.name = 'front-wheel-rim';
    this.wheelPivot.position.copy(center);

    const rimGeo = new THREE.TorusGeometry(WHEEL_RADIUS - 0.016, 0.0048, 8, 30);
    rimGeo.rotateY(Math.PI / 2);
    this.geometries.push(rimGeo);
    const rim = new THREE.Mesh(rimGeo, metal);
    rim.name = 'front-rim';
    this.wheelPivot.add(rim);

    const hubGeo = new THREE.CylinderGeometry(0.013, 0.013, 0.052, 12);
    hubGeo.rotateZ(Math.PI / 2);
    this.geometries.push(hubGeo);
    const hub = new THREE.Mesh(hubGeo, metal);
    hub.name = 'front-hub';
    this.wheelPivot.add(hub);

    const spokeCount = 10;
    const spokeRadius = WHEEL_RADIUS - 0.02;
    for (let i = 0; i < spokeCount; i++) {
      const a = (i / spokeCount) * Math.PI * 2;
      const flangeX = (i % 2 === 0 ? 1 : -1) * 0.008;
      const hubPt = new THREE.Vector3(flangeX, 0, 0);
      const rimPt = new THREE.Vector3(0, Math.cos(a) * spokeRadius, Math.sin(a) * spokeRadius);
      this.wheelPivot.add(makeRod(hubPt, rimPt, 0.0012, metal, this.geometries, 4));
    }

    this.steerPivot.add(this.wheelPivot);
  }

  private buildPhone(
    darkMetal: THREE.Material,
    metal: THREE.Material,
    screenMaterial: THREE.Material,
    accentMaterial: THREE.Material,
  ): void {
    // Sleek tubular out-front aluminum mount arm sweeping forward from the
    // stem faceplate to a compact cradle under the computer.
    const armPts = [
      new THREE.Vector3(0, 0.043, 0.0),
      new THREE.Vector3(0, 0.046, -0.018),
      new THREE.Vector3(0, 0.056, -0.032),
      new THREE.Vector3(0, 0.071, -0.03),
      new THREE.Vector3(0, 0.079, -0.016),
    ];
    const arm = makeCurveTube(armPts, 0.0048, metal, this.geometries, 24, false, 8);
    arm.name = 'phone-mount-arm';
    this.steerPivot.add(arm);

    const armCollarGeo = new THREE.CylinderGeometry(0.0082, 0.0092, 0.012, 16);
    armCollarGeo.rotateX(Math.PI / 2);
    this.geometries.push(armCollarGeo);
    const armCollar = new THREE.Mesh(armCollarGeo, darkMetal);
    armCollar.name = 'phone-mount-clamp';
    armCollar.position.set(0, 0.043, -0.002);
    this.steerPivot.add(armCollar);

    const cradleGeo = new THREE.CylinderGeometry(0.0062, 0.0062, 0.024, 14);
    cradleGeo.rotateZ(Math.PI / 2);
    this.geometries.push(cradleGeo);
    const cradle = new THREE.Mesh(cradleGeo, darkMetal);
    cradle.name = 'phone-mount-cradle';
    cradle.position.set(0, 0.079, -0.016);
    this.steerPivot.add(cradle);

    const phone = new THREE.Group();
    phone.name = 'phone-mount';
    phone.position.set(0, 0.082, -0.012);
    phone.rotation.x = -0.68; // screen normal points up & back toward the rider

    // Chamfered, rounded-corner aero casing (beveled extruded rounded rect).
    const bodyGeo = makeRoundedRectPrism(0.102, 0.059, 0.013, 0.006, 0.001);
    this.geometries.push(bodyGeo);
    const body = new THREE.Mesh(bodyGeo, darkMetal);
    body.name = 'phone-body';
    phone.add(body);

    // Thin brushed-aluminum perimeter bezel framing the display.
    const bezelGeo = makeRoundedRectPrism(0.096, 0.053, 0.0105, 0.0014, 0.0005);
    this.geometries.push(bezelGeo);
    const bezel = new THREE.Mesh(bezelGeo, metal);
    bezel.name = 'phone-bezel';
    bezel.position.set(0, 0, 0.0044);
    phone.add(bezel);

    const screenGeo = new THREE.PlaneGeometry(0.084, 0.042);
    this.geometries.push(screenGeo);
    const screen = new THREE.Mesh(screenGeo, screenMaterial);
    screen.name = 'phone-screen';
    screen.position.set(0, 0.0015, 0.0059);
    phone.add(screen);

    // Emissive LED accent bar in the chin of the bezel (shares the headlight
    // ring material so it brightens together with the lamp at/after dusk).
    const ledGeo = new THREE.BoxGeometry(0.06, 0.0024, 0.0012);
    this.geometries.push(ledGeo);
    const led = new THREE.Mesh(ledGeo, accentMaterial);
    led.name = 'bike-computer-led';
    led.position.set(0, -0.0232, 0.0059);
    phone.add(led);

    this.steerPivot.add(phone);
  }

  /**
   * Sleek low-profile commuter LED headlight tucked just ahead/above the left
   * bar: a dark collar strap + low cylindrical mount stub, a tapered aero
   * graphite barrel with fine brushed-aluminum cooling ribs, a brushed bezel,
   * a multi-ring optic reflector around the warm lens, a cyan LED ring, a
   * silky additive air-glow quad (fixed at the shot-21 optical origin) and a
   * compact lens glint — all sharing the steering pivot.
   */
  private buildHeadlight(
    darkMetal: THREE.Material,
    metal: THREE.Material,
    lensMaterial: THREE.Material,
    ringMaterial: THREE.Material,
    beamMaterial: THREE.Material,
    haloMaterial: THREE.Material,
  ): void {
    const slim = 0.66;

    // Sleek low cylindrical collar strap around the bar + slim aluminum accent
    // band (replaces the old boxy mounting tower).
    const barPoint = new THREE.Vector3(HEADLIGHT_X, 0.0301, 0.009);
    const barTangent = new THREE.Vector3(-0.11, -0.013, 0.014).normalize();
    addOrientedCylinder(
      barPoint,
      barTangent,
      0.0168,
      0.0168,
      0.018,
      20,
      darkMetal,
      this.geometries,
      this.steerPivot,
    );
    addOrientedCylinder(
      barPoint,
      barTangent,
      0.0173,
      0.0173,
      0.005,
      20,
      metal,
      this.geometries,
      this.steerPivot,
    );

    // Low cylindrical mount stub joining the collar to the lamp tail.
    addOrientedCylinder(
      new THREE.Vector3(HEADLIGHT_X, 0.039, -0.002),
      new THREE.Vector3(0, 0, 1),
      0.0074,
      0.0082,
      0.016,
      16,
      darkMetal,
      this.geometries,
      this.steerPivot,
    );

    // Lamp assembly, tucked low and tilted slightly down toward the road.
    const lamp = new THREE.Group();
    lamp.name = 'headlight-lamp';
    lamp.position.set(HEADLIGHT_X, HEADLIGHT_Y, HEADLIGHT_Z);
    lamp.rotation.x = HEADLIGHT_TILT;

    // Tapered aero graphite tail cap (rear, toward the rider).
    const tailGeo = new THREE.CylinderGeometry(
      0.0078 * slim,
      0.0122 * slim,
      0.014 * slim,
      22,
      1,
    );
    tailGeo.rotateX(Math.PI / 2);
    this.geometries.push(tailGeo);
    const tail = new THREE.Mesh(tailGeo, darkMetal);
    tail.name = 'headlight-tail';
    tail.position.z = 0.014 * slim;
    lamp.add(tail);

    // Tapered graphite main barrel.
    const bodyGeo = new THREE.CylinderGeometry(
      0.0122 * slim,
      0.0138 * slim,
      0.02 * slim,
      24,
      1,
    );
    bodyGeo.rotateX(Math.PI / 2);
    this.geometries.push(bodyGeo);
    const body = new THREE.Mesh(bodyGeo, darkMetal);
    body.name = 'headlight-body';
    body.position.z = -0.003 * slim;
    lamp.add(body);

    // Tapered brushed-aluminum front housing (aero nose).
    const noseGeo = new THREE.CylinderGeometry(
      0.0138 * slim,
      0.015 * slim,
      0.009 * slim,
      24,
      1,
    );
    noseGeo.rotateX(Math.PI / 2);
    this.geometries.push(noseGeo);
    const nose = new THREE.Mesh(noseGeo, metal);
    nose.name = 'headlight-nose';
    nose.position.z = -0.0175 * slim;
    lamp.add(nose);

    // Fine brushed-aluminum cooling ribs over the main barrel.
    for (const [ribZ, ribR] of [
      [0.004, 0.0134],
      [0.001, 0.0136],
      [-0.002, 0.0139],
      [-0.005, 0.0141],
      [-0.008, 0.0143],
    ] as const) {
      const ribGeo = new THREE.CylinderGeometry(
        ribR * slim,
        ribR * slim,
        0.0014 * slim,
        24,
        1,
      );
      ribGeo.rotateX(Math.PI / 2);
      this.geometries.push(ribGeo);
      const rib = new THREE.Mesh(ribGeo, metal);
      rib.name = 'headlight-rib';
      rib.position.z = ribZ * slim;
      lamp.add(rib);
    }

    // Brushed-aluminum front bezel ring.
    const bezelGeo = new THREE.TorusGeometry(0.0165 * slim, 0.0018 * slim, 8, 32);
    this.geometries.push(bezelGeo);
    const bezel = new THREE.Mesh(bezelGeo, metal);
    bezel.name = 'headlight-bezel';
    bezel.position.z = -0.0225 * slim;
    lamp.add(bezel);

    // Multi-ring optic reflector detail on the nose face, behind the lens.
    for (const ringR of [0.00835, 0.00885, 0.00932] as const) {
      const opticGeo = new THREE.TorusGeometry(ringR, 0.0003, 5, 26);
      this.geometries.push(opticGeo);
      const opticRing = new THREE.Mesh(opticGeo, metal);
      opticRing.name = 'headlight-optic-ring';
      opticRing.position.z = -0.0215 * slim;
      lamp.add(opticRing);
    }

    // Convex warm amber LED lens.
    const lensGeo = new THREE.SphereGeometry(0.0102 * slim, 20, 12);
    lensGeo.scale(1, 1, 0.42);
    this.geometries.push(lensGeo);
    const lens = new THREE.Mesh(lensGeo, lensMaterial);
    lens.name = 'headlight-lens';
    lens.position.z = -0.0225 * slim;
    lamp.add(lens);

    // Clean emissive LED ring around the lens.
    const ringGeo = new THREE.TorusGeometry(0.0112 * slim, 0.00085 * slim, 6, 28);
    this.geometries.push(ringGeo);
    const ring = new THREE.Mesh(ringGeo, ringMaterial);
    ring.name = 'headlight-led-ring';
    ring.position.z = -0.0252 * slim;
    lamp.add(ring);

    // Compact additive lens glint: its warm radial gradient dies out inside
    // the small bezel silhouette so it never spills onto the bar or screen.
    const haloGeo = new THREE.PlaneGeometry(0.046, 0.046);
    this.geometries.push(haloGeo);
    const halo = new THREE.Mesh(haloGeo, haloMaterial);
    halo.name = 'headlight-halo';
    halo.position.set(0, 0, -0.0295 * slim);
    lamp.add(halo);

    this.steerPivot.add(lamp);

    // Silky additive air-glow quad (replaces the old open cone shell): a
    // camera-aligned plane in steerPivot space centred along the beam axis
    // ahead of the basket. Its 2D cosine-cubed radial × dual-Gaussian
    // longitudinal falloff reaches exact alpha 0.000 well inside every UV
    // border (r ≥ 0.85, v ≤ 0.08 / v ≥ 0.92) — zero visible polygon edge,
    // zero circular far-rim seam, zero horizontal far light bar.
    const beamGeo = new THREE.PlaneGeometry(HEADLIGHT_BEAM_RADIUS * 1.6, 0.6, 1, 1);
    this.geometries.push(beamGeo);
    const beam = new THREE.Mesh(beamGeo, beamMaterial);
    beam.name = 'headlight-beam';
    beam.position.set(
      HEADLIGHT_OPTIC_X,
      HEADLIGHT_OPTIC_Y - HEADLIGHT_BEAM_LENGTH * 0.5 * Math.sin(HEADLIGHT_BEAM_TILT) - 0.04,
      HEADLIGHT_BEAM_Z - HEADLIGHT_BEAM_LENGTH * 0.5,
    );
    this.steerPivot.add(beam);
  }

  /** Warm amber SpotLight road pool mounted ahead of the basket (after static merge). */
  private installHeadlightLight(): void {
    const light = new THREE.SpotLight(0xffd494, 0, 34, 0.48, 0.72, 2.0);
    light.name = 'headlight-spot';
    // Mounted ahead of the basket/wheel (z = -0.56 in steerPivot space) at the
    // fixed optical origin so the shot-21 calibration is unchanged: near-field
    // 1–2 m of asphalt isn't over-exposed; 110 cd with soft penumbra 0.72
    // throws a warm amber pool down the lane instead of a hard wedge.
    light.position.set(HEADLIGHT_OPTIC_X, HEADLIGHT_OPTIC_Y, HEADLIGHT_BEAM_Z);
    light.castShadow = false;
    light.visible = false;
    const target = new THREE.Object3D();
    target.name = 'headlight-spot-target';
    // Aim ~13–15 m ahead down the lane (group origin sits 0.52 m in front of
    // the camera / 0.31 m below it).
    target.position.set(HEADLIGHT_OPTIC_X + 0.12, -1.22, -14.0);
    light.target = target;
    this.steerPivot.add(light);
    this.steerPivot.add(target);
    this.headlightLight = light;
    this.headlightTarget = target;
  }

  /**
   * Zero-allocation scene lighting snapshot written into `lightingScratch`:
   * `dark` 0..1 (dusk collapses sun + environment) and `golden` 0..1 (warm
   * rose hemisphere with a strong low sun). Shared by the auto headlight
   * fallback and the auto environment-reflection scale.
   */
  private sampleSceneLighting(): void {
    const sample = this.lightingScratch;
    sample.dark = 0;
    sample.golden = 0;
    const parent = this.group.parent;
    if (!parent) return;
    let sunIntensity = 0;
    let hasSun = false;
    let hemi: THREE.HemisphereLight | null = null;
    let envIntensity = 1;
    const maybeScene = parent as THREE.Scene;
    if (typeof maybeScene.environmentIntensity === 'number') {
      envIntensity = maybeScene.environmentIntensity;
    }
    const children = parent.children;
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      const directional = child as THREE.DirectionalLight;
      if (directional.isDirectionalLight) {
        if (!hasSun || directional.intensity > sunIntensity) {
          sunIntensity = directional.intensity;
          hasSun = true;
        }
        continue;
      }
      const hemisphere = child as THREE.HemisphereLight;
      if (hemisphere.isHemisphereLight) hemi = hemisphere;
    }
    const sunDark = hasSun ? clamp01((1.1 - sunIntensity) / 0.7) : 0;
    const envDark = clamp01((0.5 - envIntensity) / 0.28);
    const dark = Math.max(sunDark, envDark);
    let golden = 0;
    if (hemi && dark < 0.5) {
      const c = hemi.color;
      const blueDominance = c.b / Math.max(c.r, 1e-4);
      golden = clamp01((1.5 - blueDominance) / 0.45);
    }
    sample.dark = dark;
    sample.golden = golden;
  }

  /**
   * Auto headlight level from the scene lighting sample: strictly 0 in clear
   * afternoon daylight, ~0.25 in golden hour, 1.0 at dusk.
   */
  private autoHeadlightFromSample(dark: number, golden: number): number {
    if (dark < 0.08 && golden < 0.15) return 0;
    return clamp01(Math.max(dark, golden * 0.25));
  }

  /** Continuous envMapIntensity multiplier: afternoon 1.0 → golden 0.68 → dusk 0.24. */
  private autoEnvScaleFromSample(dark: number, golden: number): number {
    return clamp01(1 - 0.76 * dark - 0.32 * golden);
  }

  /** Clearcoat multiplier matched to the env scale: afternoon 1.0 → golden 0.78 → dusk 0.30. */
  private autoClearcoatScaleFromSample(dark: number, golden: number): number {
    return clamp01(1 - 0.7 * dark - 0.22 * golden);
  }

  /**
   * Push the tracked environment reflection / clearcoat scales onto the
   * handlebar materials. No-ops when neither scale changed meaningfully so
   * steady-state frames do zero material work (and zero allocations).
   */
  private applyEnvironmentScale(): void {
    const envScale = this.currentEnvScale;
    const clearcoatScale = this.currentClearcoatScale;
    if (
      Math.abs(envScale - this.appliedEnvScale) <= 1e-3 &&
      Math.abs(clearcoatScale - this.appliedClearcoatScale) <= 1e-3
    ) {
      return;
    }
    this.appliedEnvScale = envScale;
    this.appliedClearcoatScale = clearcoatScale;
    const entries = this.reflectiveMaterials;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      entry.material.envMapIntensity = entry.baseEnvMapIntensity * envScale;
      if (entry.physical) entry.physical.clearcoat = entry.baseClearcoat * clearcoatScale;
    }
  }

  /** Push the smoothed headlight level onto materials + SpotLight. */
  private applyHeadlightState(): void {
    const level = this.headlightLevel;
    const active = level > 0.005;
    if (this.headlightLensMaterial) {
      this.headlightLensMaterial.emissiveIntensity = 0.06 + level * 1.04;
    }
    if (this.headlightRingMaterial) {
      this.headlightRingMaterial.emissiveIntensity = 0.18 + level * 0.62;
    }
    const beam = this.headlightBeamMaterial;
    if (beam) {
      // Wave 11: soft 2D radial × longitudinal glow quad (peak texture alpha
      // 0.831 → max additive linear ≈ 0.058 R / 0.026 G / 0.007 B, far below
      // ACES white — strictly 0 pure-white pixels, exact 0 alpha at borders).
      beam.opacity = active ? level * 0.07 : 0;
      beam.visible = active;
    }
    const halo = this.headlightHaloMaterial;
    if (halo) {
      halo.opacity = active ? level * 0.1 : 0;
      halo.visible = active;
    }
    if (this.headlightLight) {
      this.headlightLight.intensity = level * 110;
      this.headlightLight.visible = active;
    }
  }

  /**
   * Manually set the front LED headlight level (0 = off, 1 = full) or pass
   * `null` to return to automatic dusk / golden-hour detection.
   */
  setHeadlight(level: number | null): void {
    this.headlightOverride = level === null || !Number.isFinite(level) ? null : clamp01(level);
  }

  /**
   * Pin the handlebar's environment reflection / clearcoat (and, unless a
   * headlight override is active, its lamp level) to a time-of-day preset, or
   * pass `null` to return to automatic scene-lighting detection. Applies
   * immediately so even a zero-dt static render reflects the preset.
   */
  setTimeOfDay(preset: HandlebarTimeOfDay | null): void {
    const resolved: HandlebarTimeOfDay | null =
      preset === 'afternoon' || preset === 'golden' || preset === 'dusk' ? preset : null;
    this.timeOfDayOverride = resolved;

    if (resolved !== null) {
      const config = TIME_OF_DAY_ENVIRONMENT[resolved];
      this.currentEnvScale = config.envScale;
      this.currentClearcoatScale = config.clearcoatScale;
      this.envScaleInit = true;
      this.applyEnvironmentScale();

      if (this.headlightOverride === null) {
        this.headlightLevel = this.headlightEnabled ? config.headlight : 0;
        this.headlightSmoothInit = true;
        this.applyHeadlightState();
        if (Math.abs(this.headlightLevel - this.screenLampLevel) > 0.2) {
          this.screenTimer = SCREEN_REDRAW_INTERVAL;
        }
      }
      return;
    }

    // Auto mode: resample the scene immediately so a static render settles on
    // the live lighting without waiting for a positive-dt update.
    this.sampleSceneLighting();
    const sample = this.lightingScratch;
    this.currentEnvScale = this.autoEnvScaleFromSample(sample.dark, sample.golden);
    this.currentClearcoatScale = this.autoClearcoatScaleFromSample(sample.dark, sample.golden);
    this.envScaleInit = true;
    this.applyEnvironmentScale();

    if (this.headlightOverride === null) {
      const autoLevel = this.headlightEnabled
        ? this.autoHeadlightFromSample(sample.dark, sample.golden)
        : 0;
      this.headlightLevel = autoLevel;
      this.headlightSmoothInit = true;
      this.applyHeadlightState();
      if (Math.abs(this.headlightLevel - this.screenLampLevel) > 0.2) {
        this.screenTimer = SCREEN_REDRAW_INTERVAL;
      }
    }
  }

  /** Currently pinned time-of-day preset, or `null` for automatic detection. */
  getTimeOfDay(): HandlebarTimeOfDay | null {
    return this.timeOfDayOverride;
  }

  /**
   * Pin the route-progress mini-bar (0..1), or pass `null` to return to the
   * automatic distance-based stage progress.
   */
  setRouteProgress(progress: number | null): void {
    this.routeProgressOverride =
      progress === null || !Number.isFinite(progress) ? null : clamp01(progress);
  }

  /**
   * Live compass bearing (rad, 0 = North/−Z, +π/2 = East/+X, π = South/+Z,
   * −π/2 = West/−X) derived from the handlebar group's true world forward
   * (−Z) direction. CameraRig copies the camera world quaternion onto `group`,
   * so this tracks the live view heading; when detached or hidden it falls
   * back to the BikeState yaw convention (`-yaw`, identical to hud.ts
   * headingBearingDeg).
   */
  private resolveLiveBearingRad(fallbackHeading: number): number {
    if (this.group.parent !== null && this.group.visible) {
      this.group.updateWorldMatrix(true, false);
      const e = this.group.matrixWorld.elements;
      // Group world forward is local −Z (matching Camera.getWorldDirection;
      // Object3D.getWorldDirection itself returns +Z for non-camera objects).
      const dx = -e[8]!;
      const dz = -e[10]!;
      if (Number.isFinite(dx) && Number.isFinite(dz) && dx * dx + dz * dz > 1e-10) {
        return Math.atan2(dx, -dz);
      }
    }
    if (Number.isFinite(fallbackHeading)) return -fallbackHeading;
    return 0;
  }

  /** Resolve route-progress mini-bar value: per-frame > manual override > auto. */
  private resolveRouteProgress(frameProgress: number | undefined): number {
    if (frameProgress !== undefined && Number.isFinite(frameProgress)) {
      return clamp01(frameProgress);
    }
    if (this.routeProgressOverride !== null) return this.routeProgressOverride;
    const cycle = this.routeDistanceM % ROUTE_STAGE_M;
    return cycle < 0 ? 0 : cycle / ROUTE_STAGE_M;
  }

  /** Create the crisp, high-contrast bike-computer screen material (sRGB CanvasTexture). */
  private createScreenMaterial(fallback: THREE.Material): THREE.Material {
    if (typeof document === 'undefined') return fallback;
    const canvas = document.createElement('canvas');
    canvas.width = SCREEN_CANVAS_WIDTH;
    canvas.height = SCREEN_CANVAS_HEIGHT;
    const ctx = canvas.getContext('2d');
    if (!ctx) return fallback;

    this.screenContext = ctx;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = true;
    // Three.js clamps to the renderer's max anisotropy; 16 keeps the oblique
    // cockpit screen razor-sharp at 1280×720 / 1280×800.
    tex.anisotropy = 16;
    tex.name = 'handlebar-bike-computer-screen';
    this.screenTexture = tex;
    this.textures.push(tex);

    const material = new THREE.MeshBasicMaterial({
      map: tex,
      color: 0xffffff,
      toneMapped: false,
      fog: false,
      side: THREE.FrontSide,
    });
    material.name = 'bike-computer-screen';
    this.materials.push(material);

    this.drawPhoneScreen(0, 0, 0, 0, 0);
    tex.needsUpdate = true;
    return material;
  }

  /**
   * Draw the razor-sharp anti-aliased cockpit UI on the 1024×512 backing
   * canvas (logical 256×128, exact 2:1 screen-quad aspect):
   * - live compass rose + bold bearing readout ("000° N" / "090° E" / ...)
   * - bold speed numeral + KM/H + rounded speed bar
   * - lamp icon + CAD label + 5 chunky cadence bars
   * - clean route-progress mini-bar with marker
   */
  private drawPhoneScreen(
    speedKmh: number,
    bearingRad: number,
    cadence = 0,
    headlight = 0,
    routeProgress = 0,
  ): void {
    const ctx = this.screenContext;
    if (!ctx) return;
    const w = SCREEN_CANVAS_WIDTH;
    const h = SCREEN_CANVAS_HEIGHT;
    const lw = SCREEN_LOGICAL_WIDTH;
    const lh = SCREEN_LOGICAL_HEIGHT;
    const safeSpeed = Number.isFinite(speedKmh) ? Math.max(0, speedKmh) : 0;
    const safeBearing = Number.isFinite(bearingRad) ? bearingRad : 0;
    const safeCadence = clamp01(Number.isFinite(cadence) ? cadence : 0);
    const safeLamp = clamp01(Number.isFinite(headlight) ? headlight : 0);
    const safeRoute = clamp01(Number.isFinite(routeProgress) ? routeProgress : 0);

    ctx.save();
    ctx.setTransform(w / lw, 0, 0, h / lh, 0, 0);
    ctx.clearRect(0, 0, lw, lh);
    ctx.lineJoin = 'round';

    // Deep slate glass background for maximum readout contrast.
    const bg = ctx.createLinearGradient(0, 0, lw, lh);
    bg.addColorStop(0, '#020a12');
    bg.addColorStop(0.55, '#071826');
    bg.addColorStop(1, '#0b2032');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, lw, lh);

    // Subtle glass highlight band across the top for depth.
    const glass = ctx.createLinearGradient(0, 6, 0, 60);
    glass.addColorStop(0, 'rgba(120, 220, 255, 0.10)');
    glass.addColorStop(1, 'rgba(120, 220, 255, 0)');
    ctx.fillStyle = glass;
    traceRoundedRect(ctx, 6.5, 6.5, lw - 13, 54, 7);
    ctx.fill();

    // Clean emissive LED ring framing the display.
    const ringGrad = ctx.createLinearGradient(0, 0, lw, lh);
    ringGrad.addColorStop(0, '#5fe6ff');
    ringGrad.addColorStop(0.5, '#c9fbff');
    ringGrad.addColorStop(1, '#4fd2ff');
    ctx.shadowColor = 'rgba(95, 230, 255, 0.85)';
    ctx.shadowBlur = 5;
    ctx.strokeStyle = ringGrad;
    ctx.lineWidth = 2.6;
    traceRoundedRect(ctx, 4.5, 4.5, lw - 9, lh - 9, 9);
    ctx.stroke();
    ctx.shadowBlur = 0;

    // ---- Compass rose (left): cx = 56, cy = 56, r = 28 ----
    const cx = 56;
    const cy = 56;
    const r = 28;
    ctx.strokeStyle = 'rgba(110, 226, 255, 0.28)';
    ctx.lineWidth = 4.6;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = '#7fe9ff';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    // 12 crisp ticks (majors at N / E / S / W).
    ctx.strokeStyle = 'rgba(208, 247, 255, 0.95)';
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      const major = i % 3 === 0;
      const inner = major ? r - 7 : r - 4;
      ctx.lineWidth = major ? 2.6 : 1.7;
      ctx.beginPath();
      ctx.moveTo(cx + Math.sin(a) * inner, cy - Math.cos(a) * inner);
      ctx.lineTo(cx + Math.sin(a) * r, cy - Math.cos(a) * r);
      ctx.stroke();
    }

    // Live compass needle: rotates clockwise from North by the live bearing
    // (0 = North / −Z, +π/2 = East / +X, π = South / +Z, −π/2 = West / −X).
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(safeBearing);
    ctx.shadowColor = 'rgba(255, 196, 90, 0.8)';
    ctx.shadowBlur = 4;
    ctx.fillStyle = '#ffd166';
    ctx.beginPath();
    ctx.moveTo(0, -r * 0.72);
    ctx.lineTo(6.2, 0);
    ctx.lineTo(-6.2, 0);
    ctx.closePath();
    ctx.fill();

    ctx.shadowColor = 'rgba(110, 230, 255, 0.7)';
    ctx.fillStyle = '#8fecff';
    ctx.beginPath();
    ctx.moveTo(0, r * 0.62);
    ctx.lineTo(5.2, 0);
    ctx.lineTo(-5.2, 0);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    ctx.shadowBlur = 0;
    ctx.fillStyle = '#f6fdff';
    ctx.beginPath();
    ctx.arc(cx, cy, 3.1, 0, Math.PI * 2);
    ctx.fill();

    // Gold N badge pinned at the top of the rose.
    ctx.fillStyle = '#ffd166';
    traceRoundedRect(ctx, cx - 10, 8, 20, 15, 5);
    ctx.fill();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '800 15px ui-monospace, Menlo, monospace';
    ctx.fillStyle = '#07141f';
    ctx.fillText('N', cx, 15.6);

    // Bearing computation — identical convention to hud.ts headingBearingDeg:
    // 0° = North (−Z), 90° = East (+X), 180° = South (+Z), 270° = West (−X).
    let bearingDeg = Math.round(((safeBearing * 180) / Math.PI) % 360);
    if (bearingDeg < 0) bearingDeg += 360;
    if (bearingDeg >= 360) bearingDeg -= 360;
    const cardIdx = Math.round(bearingDeg / 90) % 4;
    const cardinal = cardIdx === 0 ? 'N' : cardIdx === 1 ? 'E' : cardIdx === 2 ? 'S' : 'W';
    const bearingText = `${String(bearingDeg).padStart(3, '0')}° ${cardinal}`;

    // Bold bearing pill cleanly below the compass rose.
    ctx.fillStyle = 'rgba(8, 28, 42, 0.94)';
    traceRoundedRect(ctx, 9, 88, 94, 24, 7);
    ctx.fill();
    ctx.strokeStyle = 'rgba(110, 226, 255, 0.68)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.font = '800 22px ui-monospace, Menlo, monospace';
    ctx.strokeStyle = '#02101a';
    ctx.lineWidth = 4;
    ctx.strokeText(bearingText, cx, 100);
    ctx.fillStyle = '#e8fbff';
    ctx.fillText(bearingText, cx, 100);

    // ---- Speed readout (right side) ----
    const kmh = Math.round(safeSpeed);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#daf4ff';
    ctx.font = '800 58px ui-monospace, Menlo, monospace';
    ctx.fillText(String(kmh), 245, 36);

    // KM/H sub-label with crisp dark outline.
    ctx.font = '800 21px ui-monospace, Menlo, monospace';
    ctx.strokeStyle = '#02101a';
    ctx.lineWidth = 4.5;
    ctx.strokeText('KM/H', 245, 70);
    ctx.fillStyle = '#9beeff';
    ctx.fillText('KM/H', 245, 70);

    // Thick rounded speed progress bar.
    const barX = 108;
    const barY = 84;
    const barW = 137;
    const barH = 7;
    ctx.fillStyle = 'rgba(120, 220, 255, 0.22)';
    traceRoundedRect(ctx, barX, barY, barW, barH, barH / 2);
    ctx.fill();
    const barFill = Math.min(1, safeSpeed / 32);
    if (barFill > 0.01) {
      const speedGrad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
      speedGrad.addColorStop(0, '#6fe7ff');
      speedGrad.addColorStop(1, '#ffd166');
      ctx.fillStyle = speedGrad;
      traceRoundedRect(ctx, barX, barY, Math.max(barH, barW * barFill), barH, barH / 2);
      ctx.fill();
    }

    // Lamp indicator icon + bold CAD label + 5 chunky cadence bars.
    const lampActive = safeLamp > 0.05;
    const lampColor = lampActive ? '#ffd48a' : 'rgba(140, 182, 202, 0.4)';
    ctx.shadowColor = 'rgba(255, 200, 110, 0.85)';
    ctx.shadowBlur = lampActive ? 4 : 0;
    ctx.fillStyle = lampColor;
    ctx.beginPath();
    ctx.arc(109, 102, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = lampColor;
    ctx.lineWidth = 1.8;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(114.2, 99.4);
    ctx.lineTo(118.2, 97.4);
    ctx.moveTo(114.2, 102);
    ctx.lineTo(119.4, 102);
    ctx.moveTo(114.2, 104.6);
    ctx.lineTo(118.2, 106.6);
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.lineCap = 'butt';

    ctx.textAlign = 'left';
    ctx.font = '800 16px ui-monospace, Menlo, monospace';
    ctx.strokeStyle = '#02101a';
    ctx.lineWidth = 3.6;
    ctx.strokeText('CAD', 124, 102);
    ctx.fillStyle = '#c7f6ff';
    ctx.fillText('CAD', 124, 102);

    const pipCount = 5;
    const pipX = 158;
    const pipW = 15;
    const pipGap = 3;
    const pipY = 96.5;
    const pipH = 11;
    const litPips = Math.round(safeCadence * pipCount);
    for (let i = 0; i < pipCount; i++) {
      ctx.fillStyle = i < litPips ? '#8ff0ff' : 'rgba(120, 220, 255, 0.22)';
      traceRoundedRect(ctx, pipX + i * (pipW + pipGap), pipY, pipW, pipH, 2.75);
      ctx.fill();
    }

    // Route-progress mini-bar: clean full-width track + glowing marker.
    const routeX = 14;
    const routeY = 115.5;
    const routeW = 228;
    const routeH = 4;
    ctx.fillStyle = 'rgba(120, 220, 255, 0.16)';
    traceRoundedRect(ctx, routeX, routeY, routeW, routeH, routeH / 2);
    ctx.fill();
    const routeFillW = routeW * safeRoute;
    if (routeFillW > 0.5) {
      const routeGrad = ctx.createLinearGradient(routeX, 0, routeX + routeW, 0);
      routeGrad.addColorStop(0, '#5fe6ff');
      routeGrad.addColorStop(1, '#ffd166');
      ctx.fillStyle = routeGrad;
      traceRoundedRect(
        ctx,
        routeX,
        routeY,
        Math.max(routeH, routeFillW),
        routeH,
        routeH / 2,
      );
      ctx.fill();
    }
    const markerX = routeX + 1.5 + (routeW - 3) * safeRoute;
    const markerY = routeY + routeH / 2;
    ctx.fillStyle = '#03121c';
    ctx.beginPath();
    ctx.arc(markerX, markerY, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = safeRoute > 0.001 ? '#ffd166' : '#8ff0ff';
    ctx.beginPath();
    ctx.arc(markerX, markerY, 2.1, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  /**
   * Merges all static meshes under `anchor` (ignoring the animated subtrees
   * rooted at `excludedRoots`) into one mesh per material. Each source mesh's
   * transform relative to `anchor` is baked into a normalized (non-indexed,
   * position/normal/uv only) geometry clone before merging.
   */
  private mergeStaticSubtree(
    anchor: THREE.Group,
    excludedRoots: readonly THREE.Object3D[],
    label: string,
  ): void {
    const excluded = new Set<THREE.Object3D>(excludedRoots);
    interface MergeBucket {
      material: THREE.Material;
      geometries: THREE.BufferGeometry[];
      sources: THREE.BufferGeometry[];
    }
    const buckets = new Map<THREE.Material, MergeBucket>();
    const meshes: THREE.Mesh[] = [];

    const visit = (node: THREE.Object3D): void => {
      for (const child of [...node.children]) {
        if (excluded.has(child)) continue;
        const mesh = child as THREE.Mesh;
        if (!mesh.isMesh) {
          visit(child);
          continue;
        }
        const source = mesh.geometry;
        const relative = new THREE.Matrix4();
        let cursor: THREE.Object3D | null = mesh;
        while (cursor && cursor !== anchor) {
          cursor.updateMatrix();
          relative.premultiply(cursor.matrix);
          cursor = cursor.parent;
        }
        const geom = source.index ? source.toNonIndexed() : source.clone();
        geom.applyMatrix4(relative);
        const position = geom.getAttribute('position');
        if (!position || position.count === 0) {
          geom.dispose();
          continue;
        }
        if (!geom.getAttribute('normal')) geom.computeVertexNormals();
        if (!geom.getAttribute('uv')) {
          geom.setAttribute(
            'uv',
            new THREE.Float32BufferAttribute(new Float32Array(position.count * 2), 2),
          );
        }
        for (const name of Object.keys(geom.attributes)) {
          if (name !== 'position' && name !== 'normal' && name !== 'uv') geom.deleteAttribute(name);
        }
        geom.clearGroups();
        const material = mesh.material as THREE.Material;
        let bucket = buckets.get(material);
        if (!bucket) {
          bucket = { material, geometries: [], sources: [] };
          buckets.set(material, bucket);
        }
        bucket.geometries.push(geom);
        bucket.sources.push(source);
        meshes.push(mesh);
      }
    };
    visit(anchor);
    if (buckets.size === 0) return;

    const merged: Array<{
      material: THREE.Material;
      geometry: THREE.BufferGeometry;
      sources: THREE.BufferGeometry[];
    }> = [];
    for (const bucket of buckets.values()) {
      const geometry = mergeGeometries(bucket.geometries, false);
      for (const geom of bucket.geometries) geom.dispose();
      if (!geometry) {
        for (const entry of merged) entry.geometry.dispose();
        return;
      }
      geometry.computeBoundingSphere();
      merged.push({ material: bucket.material, geometry, sources: bucket.sources });
    }

    const consumed = new Set<THREE.BufferGeometry>();
    for (const mesh of meshes) {
      consumed.add(mesh.geometry);
      mesh.removeFromParent();
    }
    const pruneEmptyGroups = (node: THREE.Object3D): void => {
      for (const child of [...node.children]) {
        if (excluded.has(child) || (child as THREE.Mesh).isMesh) continue;
        pruneEmptyGroups(child);
        if (child.children.length === 0) child.removeFromParent();
      }
    };
    pruneEmptyGroups(anchor);

    let index = 0;
    for (const entry of merged) {
      const mesh = new THREE.Mesh(entry.geometry, entry.material);
      mesh.name = `${label}-${index++}`;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      anchor.add(mesh);
      this.geometries.push(entry.geometry);
    }
    for (let i = this.geometries.length - 1; i >= 0; i--) {
      const geom = this.geometries[i]!;
      if (consumed.has(geom)) {
        geom.dispose();
        this.geometries.splice(i, 1);
      }
    }
  }

  /** Trigger the bell ring animation (Space / bell callback). */
  ringBell(): void {
    this.bellActive = true;
    this.bellTime = 0;
  }

  /** Per-frame animation driven by physics state. */
  update(dt: number, frame: HandlebarFrame): void {
    const d = dt > 0 ? Math.min(dt, 0.05) : 0;
    this.time += d;

    // Pedalling energy (crank speed normalized) → cadence sway / bob.
    let dPhase = frame.pedalPhase - this.lastPedalPhase;
    if (dPhase > Math.PI) dPhase -= Math.PI * 2;
    else if (dPhase < -Math.PI) dPhase += Math.PI * 2;
    this.lastPedalPhase = frame.pedalPhase;
    const phaseRate = d > 1e-5 ? Math.abs(dPhase) / d : 0;
    const energyTarget = Number.isFinite(phaseRate) ? Math.max(0, Math.min(1, phaseRate / 6)) : 0;
    this.pedalEnergy += (energyTarget - this.pedalEnergy) * (1 - Math.exp(-6 * d));

    const speed = Number.isFinite(frame.speed) ? frame.speed : 0;
    const speedAbs = Math.abs(speed);
    const speedNorm = Math.max(0, Math.min(1, speedAbs / 9));

    // Steering pivot (visual gain — first-person full lock would look excessive).
    const steerVisual = Math.max(-0.6, Math.min(0.6, frame.steerAngle)) * STEER_VISUAL_GAIN;
    this.steerPivot.quaternion.setFromAxisAngle(this.axisScratch.copy(STEER_AXIS), steerVisual);

    // Front wheel spin — rotates proportionally to forward speed.
    this.wheelAngle -= (speed / WHEEL_RADIUS) * d;
    if (this.wheelAngle > Math.PI) this.wheelAngle -= Math.PI * 2;
    else if (this.wheelAngle < -Math.PI) this.wheelAngle += Math.PI * 2;
    this.wheelPivot.rotation.x = this.wheelAngle;

    // Brake levers: squeeze gently whenever brake > 0.1 (defaults safely to 0).
    const rawBrake = frame.brake ?? 0;
    const brakeInput = Number.isFinite(rawBrake) ? Math.max(0, Math.min(1, rawBrake)) : 0;
    const brakeTarget = brakeInput > 0.1 ? Math.min(1, (brakeInput - 0.1) / 0.9) : 0;
    this.brakeSmooth += (brakeTarget - this.brakeSmooth) * (1 - Math.exp(-18 * d));
    if (brakeTarget === 0 && this.brakeSmooth < 1e-4) this.brakeSmooth = 0;
    this.brakeLeverPivot.rotation.x = this.brakeSmooth * BRAKE_LEVER_MAX_ROTATION;

    // Scene lighting snapshot (single zero-allocation pass): drives the auto
    // headlight fallback and, when no preset is pinned, the continuous
    // environment reflection / clearcoat scale.
    this.sampleSceneLighting();
    const sampleDark = this.lightingScratch.dark;
    const sampleGolden = this.lightingScratch.golden;

    // Front LED headlight: per-frame override > manual override > pinned
    // time-of-day preset > auto scene darkness (dusk = 1, golden ≈ 0.25,
    // afternoon = 0). Snap on large preset jumps or zero-dt renders so
    // time-of-day switches read immediately; otherwise ease.
    let headlightTarget = 0;
    if (!this.headlightEnabled) {
      this.autoHeadlight = 0;
      headlightTarget = 0;
    } else {
      this.autoHeadlight = this.autoHeadlightFromSample(sampleDark, sampleGolden);
      if (frame.headlight !== undefined && Number.isFinite(frame.headlight)) {
        headlightTarget = clamp01(frame.headlight);
      } else if (this.headlightOverride !== null) {
        headlightTarget = this.headlightOverride;
      } else if (this.timeOfDayOverride !== null) {
        headlightTarget = TIME_OF_DAY_ENVIRONMENT[this.timeOfDayOverride].headlight;
      } else {
        headlightTarget = this.autoHeadlight;
      }
    }
    const headlightDelta = headlightTarget - this.headlightLevel;
    if (!this.headlightSmoothInit || Math.abs(headlightDelta) > 0.3 || d === 0) {
      this.headlightLevel = headlightTarget;
      this.headlightSmoothInit = true;
    } else {
      this.headlightLevel += headlightDelta * (1 - Math.exp(-8 * d));
    }
    if (this.headlightLevel < 1e-4) this.headlightLevel = 0;
    this.applyHeadlightState();
    // Make sure the display's lamp indicator refreshes promptly on a dusk/golden jump.
    if (Math.abs(this.headlightLevel - this.screenLampLevel) > 0.2) {
      this.screenTimer = SCREEN_REDRAW_INTERVAL;
    }

    // Environment reflection / clearcoat scale: pinned preset or live scene
    // lighting (afternoon 1.0 → golden 0.68 → dusk 0.24) so the metal, wire
    // basket and brass bell stop reflecting a midday HDR sky against a dusk
    // street. Snap on init, large jumps or zero-dt renders; otherwise ease.
    let envTarget: number;
    let clearcoatTarget: number;
    if (this.timeOfDayOverride !== null) {
      const preset = TIME_OF_DAY_ENVIRONMENT[this.timeOfDayOverride];
      envTarget = preset.envScale;
      clearcoatTarget = preset.clearcoatScale;
    } else {
      envTarget = this.autoEnvScaleFromSample(sampleDark, sampleGolden);
      clearcoatTarget = this.autoClearcoatScaleFromSample(sampleDark, sampleGolden);
    }
    const envDelta = envTarget - this.currentEnvScale;
    if (!this.envScaleInit || Math.abs(envDelta) > 0.18 || d === 0) {
      this.currentEnvScale = envTarget;
      this.currentClearcoatScale = clearcoatTarget;
      this.envScaleInit = true;
    } else {
      const envBlend = 1 - Math.exp(-8 * d);
      this.currentEnvScale += envDelta * envBlend;
      this.currentClearcoatScale += (clearcoatTarget - this.currentClearcoatScale) * envBlend;
    }
    this.applyEnvironmentScale();

    // Bike computer screen: live compass bearing + speed + cadence + lamp +
    // route progress. Redraw every 80 ms while riding, immediately when the
    // live bearing drifts ≥ 0.5°, and on every zero-dt / static audit frame so
    // teleported poses and time-of-day presets never show a stale readout.
    this.routeDistanceM += speedAbs * d;
    const rawHeading = frame.heading ?? 0;
    const liveBearing = this.resolveLiveBearingRad(rawHeading);
    const routeProgress = this.resolveRouteProgress(frame.routeProgress);
    const bearingDelta = Number.isFinite(this.screenBearingRad)
      ? shortestAngleDelta(liveBearing, this.screenBearingRad)
      : Math.PI;
    const bearingChanged = Math.abs(bearingDelta) >= SCREEN_BEARING_REDRAW_RAD;
    this.screenTimer += d;
    const staticFrame = d === 0;
    if (
      this.screenContext &&
      this.screenTexture &&
      this.group.visible &&
      (this.screenTimer >= SCREEN_REDRAW_INTERVAL || bearingChanged || staticFrame)
    ) {
      this.screenTimer = 0;
      this.screenLampLevel = this.headlightLevel;
      this.drawPhoneScreen(
        speedAbs * 3.6,
        liveBearing,
        this.pedalEnergy,
        this.headlightLevel,
        routeProgress,
      );
      this.screenTexture.needsUpdate = true;
      this.screenBearingRad = liveBearing;
    }

    // Curb jitter: driven spring following physics `curbBump`, plus roll kick on impulses.
    const bumpTarget = Math.max(-0.12, Math.min(0.12, frame.curbBump)) * 0.85;
    this.jitterYVel += ((bumpTarget - this.jitterY) * 260 - this.jitterYVel * 17) * d;
    this.jitterY += this.jitterYVel * d;
    if (this.jitterY > 0.07) {
      this.jitterY = 0.07;
      if (this.jitterYVel > 0) this.jitterYVel = 0;
    } else if (this.jitterY < -0.07) {
      this.jitterY = -0.07;
      if (this.jitterYVel < 0) this.jitterYVel = 0;
    }

    const curbImpulse = frame.curbImpulse ?? 0;
    const deltaImpulse = Math.max(0, curbImpulse - this.lastCurbImpulse);
    if (deltaImpulse > 0.01) {
      this.rollKickFlip = -this.rollKickFlip;
      this.jitterRollVel += deltaImpulse * 0.3 * this.rollKickFlip;
    }
    this.lastCurbImpulse = curbImpulse;
    this.jitterRollVel += (-this.jitterRoll * 220 - this.jitterRollVel * 14) * d;
    this.jitterRoll += this.jitterRollVel * d;
    if (this.jitterRoll > 0.06) {
      this.jitterRoll = 0.06;
      if (this.jitterRollVel > 0) this.jitterRollVel = 0;
    } else if (this.jitterRoll < -0.06) {
      this.jitterRoll = -0.06;
      if (this.jitterRollVel < 0) this.jitterRollVel = 0;
    }

    // Cadence breathing + road buzz + lean micro-tilt.
    const swayX = Math.sin(frame.pedalPhase) * 0.006 * this.pedalEnergy;
    const bobY = Math.sin(frame.pedalPhase * 2) * 0.0045 * this.pedalEnergy;
    const buzz = Math.sin(this.time * 51) * 0.0006 * speedNorm;
    const swayRoll = Math.sin(frame.pedalPhase) * 0.017 * this.pedalEnergy;
    const leanTilt = Math.max(-0.5, Math.min(0.5, frame.leanAngle)) * 0.24;
    const buzzRoll = Math.sin(this.time * 43 + 1.1) * 0.0016 * speedNorm;

    this.assembly.position.set(swayX, bobY + this.jitterY + buzz, 0);
    this.assembly.rotation.z = leanTilt + swayRoll + this.jitterRoll + buzzRoll;
    this.assembly.rotation.x = -0.015 * speedNorm + this.jitterRoll * 0.35;

    // Bell ring animation.
    if (this.bellActive) {
      this.bellTime += d;
      const t = this.bellTime;
      const env = Math.exp(-4.5 * t);
      this.bellDome.rotation.y = Math.sin(t * 64) * 0.3 * env;
      this.bellDome.rotation.z = Math.sin(t * 81) * 0.12 * env;
      this.bellLeverPivot.rotation.x = -Math.max(0, Math.sin(t * 30)) * 0.55 * env;
      if (t > 1.05) {
        this.bellActive = false;
        this.bellDome.rotation.set(0, 0, 0);
        this.bellLeverPivot.rotation.x = 0;
      }
    }
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  dispose(): void {
    if (this.headlightLight) {
      this.headlightLight.dispose();
      this.headlightLight = null;
    }
    if (this.headlightTarget) {
      this.headlightTarget.removeFromParent();
      this.headlightTarget = null;
    }
    for (const geo of this.geometries) geo.dispose();
    this.geometries.length = 0;
    for (const tex of this.textures) tex.dispose();
    this.textures.length = 0;
    for (const material of this.materials) material.dispose();
    this.materials.length = 0;
    this.reflectiveMaterials.length = 0;
    this.group.removeFromParent();
    this.group.clear();
  }
}

export function createBikeHandlebar(options?: BikeHandlebarOptions): BikeHandlebar {
  return new BikeHandlebar(options);
}
