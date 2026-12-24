/**
 * Third-person cyclist + bicycle assembly for Bike Around Yutai — pure
 * procedural Three.js geometry (no external assets):
 *
 *   - Classic Chinese / Yutai sport-touring commuter bicycle: deep slate-cobalt
 *     / teal-blue enamel diamond frame, brushed-alloy fork / fenders / tubular
 *     rear luggage rack / swept commuter riser bar / wire front basket /
 *     chainring + chain guard, matte-rubber tires with spinning alloy rims,
 *     spoked hubs, 0.17 m crankset with counter-rotating pedal platforms.
 *   - Articulated ~1.72 m summer cyclist: warm-ivory / soft sky-blue
 *     color-blocked short-sleeve jersey + charcoal shorts, compact commuter
 *     daypack on the back, matte-white ventilated helmet with a rear reflective
 *     strip. Legs use an exact zero-allocation 2-bone analytical IK solve in
 *     the sagittal (Y, Z) plane so feet stay planted on the pedals; arms aim
 *     from the shoulders onto the steered handlebar grips.
 *   - Dusk lighting: emissive white front LED headlamp + red rear LED taillight
 *     boosted at dusk (or when `pose.headlight > 0.5`), plus a brake-light boost
 *     when `isBraking`; `setTimeOfDay()` scales `envMapIntensity` on every
 *     non-emissive material (1.0x afternoon, 0.68x golden, 0.24x dusk).
 *
 * Coordinate & pose convention (matches bikePhysics.ts / cameraRig.ts):
 *   - World: +X = East (rider's right at yaw 0), +Y = Up, -Z = North (forward).
 *   - Local origin (0, 0, 0) = ground contact directly below the wheelbase
 *     midpoint (tire bottoms touch y = 0). Local forward = -Z, right = +X.
 *   - Root `group.rotation.order = 'YXZ'`: yaw about Y, grade pitch about X
 *     (positive = nose up); a lean sub-pivot rolls about Z by `+leanAngle`
 *     (positive tilts +Y toward -X = left lean, matching BikeState.leanAngle).
 *
 *   - Grounding: every opaque mesh casts + receives directional shadows with
 *     `shadowSide: THREE.DoubleSide` on the standard materials (solid shadow
 *     depth for thin tubes, fenders and rims), backed by a two-layer unlit
 *     ground shadow system on the root group (outside the lean pivot):
 *       Layer A `cyclist-contact-ao` — symmetrical dark tire / under-frame
 *         contact AO ellipses (128x256 mask, renderOrder 2).
 *       Layer B `cyclist-cast-shadow` — dynamic sheared quad carrying a crisp
 *         512x512 side-elevation silhouette of the bicycle (spoked wheels,
 *         mudguards, rack, frame, basket) and rider, sheared each frame along
 *         the live world sun direction so the projected shadow lands on the
 *         correct side of the bike (renderOrder 1).
 *     Both layers scale their opacity with the time-of-day preset.
 *
 * Draw-call budget: static sub-geometry within each rigid pivot/bone is merged
 * with `mergeGeometries` into one mesh per material (19 opaque meshes across 5
 * shared vertex-coloured materials) plus two unlit ground-shadow layers on the
 * root group (21 meshes, 7 materials, 2 procedural alpha textures). `update()`
 * performs zero heap allocations.
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export type CyclistTimeOfDay = 'afternoon' | 'golden' | 'dusk';

export interface CyclistThirdPersonPose {
  x: number;
  y: number;
  z: number;
  /** Rider heading (rad), 0 = -Z, forward = (-sin(yaw), 0, -cos(yaw)). */
  yaw: number;
  /** Longitudinal grade pitch (rad, positive = nose up). Optional, default 0. */
  pitch?: number;
  /** Front fork steer angle (rad, positive = steer left). */
  steerAngle: number;
  /** Lean angle (rad, positive = lean left). */
  leanAngle: number;
  /** Signed forward speed (m/s). */
  speed: number;
  /** Crank angle (rad). */
  pedalPhase: number;
  /** Out-of-saddle standing sprint flag. Optional. */
  isSprinting?: boolean;
  /** Braking flag / amount (boolean or 0..1). Optional. */
  isBraking?: boolean | number;
  /** Curb suspension bump offset (m). Optional. */
  curbBump?: number;
  /** Optional explicit headlight / taillight glow level 0..1. */
  headlight?: number;
}

export interface CyclistThirdPerson {
  readonly group: THREE.Group;
  update(dt: number, pose: CyclistThirdPersonPose): void;
  setVisible(visible: boolean): void;
  setTimeOfDay(preset: CyclistTimeOfDay | null): void;
  dispose(): void;
}

/* ------------------------------------------------------------------ */
/* Geometry constants (bike-local metres)                              */
/* ------------------------------------------------------------------ */

const WHEEL_RADIUS = 0.34;
const TIRE_TUBE = 0.034;
const RIM_RADIUS = 0.29;
const FRONT_AXLE_Z = -0.53;
const REAR_AXLE_Z = 0.53;

const BB_Y = 0.3;
const BB_Z = 0.05;
const CRANK_LEN = 0.17;
const PEDAL_X = 0.105;
/** Right crank arm angle (rad from +Y toward +Z) at pedalPhase = 0: bottom-forward. */
const CRANK_BASE_ANGLE = (200 * Math.PI) / 180;

/** Head-tube / steering-axis inclination (~16.9°, close to the classic 18°). */
const HEAD_TILT = Math.atan2(0.07, 0.23);
const COS_H = Math.cos(HEAD_TILT);
const SIN_H = Math.sin(HEAD_TILT);
const STEER_PIVOT_X = 0;
const STEER_PIVOT_Y = 0.805;
const STEER_PIVOT_Z = -0.35;

/** Handlebar grip centres in bike-local coordinates at steerAngle = 0. */
const GRIP_X = 0.25;
const GRIP_Y = 1.02;
const GRIP_Z = -0.3;

const HIP_Y = 0.965;
const HIP_Z = 0.15;
const HIP_SOCKET_X = 0.1;
const HIP_SPRINT_LIFT = 0.045;
const HIP_SPRINT_FORWARD = 0.018;

const THIGH_LEN = 0.41;
const CALF_LEN = 0.4;

/** Torso rest pitch forward toward the stem (rad) + sprint / brake add-ons. */
const TORSO_BASE_PITCH = 0.384; // ~22°
const TORSO_SPRINT_PITCH = 0.075;
const TORSO_BRAKE_PITCH = 0.03;
const SHOULDER_LOCAL_X = 0.2;
const SHOULDER_LOCAL_Y = 0.405;
const SHOULDER_LOCAL_Z = -0.005;
const HEAD_PIVOT_LOCAL_Y = 0.46;
const HEAD_PIVOT_LOCAL_Z = -0.005;

/** Shoe ankle target offset from the pedal spindle (pedal stays horizontal). */
const ANKLE_UP = 0.095;
const ANKLE_BACK = 0.025;

/** Daylight reflection baselines for the non-emissive materials. */
const ENV_VEHICLE = 1.35;
const ENV_SOFT = 0.6;
const ENV_RIDER = 0.6;
const ENV_JERSEY = 0.6;
const ENV_TIRE = 0.55;

/** Procedural detail textures (tread + weave): small, tileable, power-of-two. */
const TIRE_TEX_W = 128;
const TIRE_TEX_H = 64;
const JERSEY_TEX_SIZE = 64;
const JERSEY_TEX_REPEAT = 5;
const TIRE_TORUS_SEGMENTS = 96;

/* Two-layer grounded shadow system (both layers on the root group, outside lean). */

// Layer A — `cyclist-contact-ao`: symmetrical tire / under-frame contact AO.
const CONTACT_AO_WIDTH = 0.74;
const CONTACT_AO_LENGTH = 2.15;
const CONTACT_AO_Y = 0.03;
const CONTACT_AO_TEX_WIDTH = 128;
const CONTACT_AO_TEX_HEIGHT = 256;
const CONTACT_OPACITY_AFTERNOON = 0.85;
const CONTACT_OPACITY_GOLDEN = 0.62;
const CONTACT_OPACITY_DUSK = 0.34;

// Layer B — `cyclist-cast-shadow`: dynamic sun-projected silhouette quad.
const CAST_SHADOW_Y = 0.027;
const CAST_TEX_SIZE = 512;
const CAST_OPACITY_AFTERNOON = 0.8;
const CAST_OPACITY_GOLDEN = 0.52;
const CAST_OPACITY_DUSK = 0.24;
/** Projected side-elevation silhouette domain in bike-local (z, height h) metres. */
const CAST_Z_MIN = -1.18;
const CAST_Z_MAX = 1.18;
const CAST_H_MIN = -0.05;
const CAST_H_MAX = 1.86;
/** Preset fallback sun directions (world space, pointing toward the sun). */
const SUN_DIR_AFTERNOON = new THREE.Vector3(-0.840314, 0.374607, 0.391845).normalize();
const SUN_DIR_GOLDEN = new THREE.Vector3(-0.928123, 0.156434, 0.337809).normalize();
const SUN_DIR_DUSK = new THREE.Vector3(-0.85, 0.62, 0.3).normalize();

/* ------------------------------------------------------------------ */
/* Palette (linearised through THREE.Color)                            */
/* ------------------------------------------------------------------ */

const COL = {
  frameTeal: 0x1d5a7e,
  alloy: 0xc4ced7,
  chrome: 0xdde5ea,
  graphite: 0x2a3037,
  /** Satin charcoal-slate mudguard enamel (narrow, never a bright white slab). */
  fender: 0x3d4d58,
  /** Bright ruby rear reflector / taillight housing accent. */
  tailRuby: 0xd62a20,

  // #16191e charcoal rubber (never pure black — avoids dusk crush).
  tire: 0x16191e,
  grip: 0x16191e,
  saddle: 0x181b20,
  chain: 0x2d3238,
  chainOuter: 0x3a414a,
  chainInner: 0x9aa4ad,
  chainGuard: 0x2b3138,
  cable: 0x272b30,
  pedal: 0x171a1f,
  pedalReflector: 0xe8a33a,
  shoe: 0x2b3138,
  sole: 0xf2eee4,
  sneakerTab: 0x4b96cc,
  outsole: 0x1b1f24,
  lace: 0xf3ecdc,
  glove: 0x262c35,
  glovePad: 0x4b96cc,

  // Wave 11 mechanical hardware.
  cncAlloy: 0xafbac3,
  rotorSteel: 0xa9b5bf,
  rotorCarrier: 0x5d6873,
  caliper: 0x3b434d,
  derailleur: 0x2c323a,
  cogAlloy: 0xb7c1ca,
  bidon: 0x3f7a7a,
  bidonCap: 0x1b1f24,
  bidonBand: 0xf0e9d8,

  skin: 0xd79f78,
  jerseyIvory: 0xf3ecdc,
  jerseySky: 0x4b96cc,
  jerseyPocket: 0xe8dfcb,
  jerseyTrim: 0x2f5f86,
  shorts: 0x262a31,
  helmet: 0xeceff1,
  helmetStripe: 0x4b96cc,
  helmetRib: 0xd8dfe5,
  helmetVisor: 0x2b333d,
  hair: 0x2e231c,
  hairDark: 0x211913,
  hairCradle: 0x15171b,
  vent: 0x23272c,
  reflective: 0xf7f6ee,
  /** Structured warm charcoal-slate urban commuter daypack. */
  pack: 0x3a404b,
  packLid: 0x333943,
  packPanel: 0x454c58,
  packSeam: 0x232830,
  packStrap: 0x252a32,
  packReflective: 0xe7c88b,
  packBuckle: 0x20252d,
  packBuckleMetal: 0xbfc6cc,
  packHighVis: 0xf7f6ef,
} as const;

/* ------------------------------------------------------------------ */
/* Small math helpers                                                  */
/* ------------------------------------------------------------------ */

const UP = new THREE.Vector3(0, 1, 0);
const X_AXIS = new THREE.Vector3(1, 0, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);
const ONE = new THREE.Vector3(1, 1, 1);
/** Arm-local direction from the shoulder socket to the palm centre (matches buildArm). */
const ARM_AIM_AXIS = new THREE.Vector3(0, -0.442, -0.03).normalize();
/** Rest shoulder-to-palm distance of the rigid bent arm mesh (m). */
const ARM_REST_LENGTH = Math.sqrt(0.442 * 0.442 + 0.03 * 0.03);

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Compose a T * R * S matrix (init-time only). */
function mat4(
  px: number,
  py: number,
  pz: number,
  rx = 0,
  ry = 0,
  rz = 0,
  sx = 1,
  sy = 1,
  sz = 1,
): THREE.Matrix4 {
  const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'XYZ'));
  return new THREE.Matrix4().compose(new THREE.Vector3(px, py, pz), quat, new THREE.Vector3(sx, sy, sz));
}

/* ------------------------------------------------------------------ */
/* Procedural detail textures (tire tread + jersey micro-weave)        */
/* ------------------------------------------------------------------ */

interface DetailTextures {
  tireAlbedo: THREE.Texture;
  tireData: THREE.Texture;
  jerseyAlbedo: THREE.Texture;
  jerseyData: THREE.Texture;
}

function packRgb(r: number, g: number, b: number): number {
  return (r << 16) | (g << 8) | b;
}

/**
 * Tire tread albedo (sRGB, 128x64). Torus UVs: x wraps around the wheel, y
 * wraps around the tube (y = 0 / 63 = outer tread crown, y ~ 16 & 47 = +X / -X
 * sidewalls, y = 32 = bead hidden against the rim).
 */
function tireAlbedoPixel(x: number, y: number): number {
  const d = y < 32 ? y : 63 - y;
  if (d <= 10) {
    const period = TIRE_TEX_W / 24;
    const u = (((x + (5 - y) * 1.1) % period) + period) % period;
    if (d <= 0) return packRgb(12, 14, 17); // circumferential centre groove
    if (u < 1.7) return packRgb(12, 14, 17); // chevron micro-groove
    if (u < 2.6) return packRgb(20, 23, 27); // groove shoulder
    if (d >= 5 && d <= 6) return packRgb(17, 20, 24); // lateral sipe
    return packRgb(26, 29, 34); // raised rubber tread block
  }
  if (d <= 13) {
    const period = TIRE_TEX_W / 24;
    const u = (((x + (d - 10) * 1.5) % period) + period) % period;
    return u < 3.4 ? packRgb(13, 15, 19) : packRgb(23, 26, 31);
  }
  if (d <= 17) {
    // Subtle light sidewall stripe + tiny lettering tick marks.
    const tick = x % 16 >= 5 && x % 16 <= 10 && d >= 15 && d <= 16;
    return tick ? packRgb(104, 112, 122) : packRgb(58, 64, 73);
  }
  return packRgb(17, 19, 23); // rim-side bead
}

/** Tire bump + roughness data (NoColorSpace; lighter = raised & rougher). */
function tireDataPixel(x: number, y: number): number {
  const d = y < 32 ? y : 63 - y;
  if (d <= 10) {
    const period = TIRE_TEX_W / 24;
    const u = (((x + (5 - y) * 1.1) % period) + period) % period;
    if (d <= 0) return packRgb(120, 120, 120);
    if (u < 1.7) return packRgb(120, 120, 120);
    if (u < 2.6) return packRgb(175, 175, 175);
    if (d >= 5 && d <= 6) return packRgb(170, 170, 170);
    return packRgb(232, 232, 232);
  }
  if (d <= 13) {
    const period = TIRE_TEX_W / 24;
    const u = (((x + (d - 10) * 1.5) % period) + period) % period;
    return u < 3.4 ? packRgb(150, 150, 150) : packRgb(215, 215, 215);
  }
  if (d <= 17) {
    const tick = x % 16 >= 5 && x % 16 <= 10 && d >= 15 && d <= 16;
    return tick ? packRgb(250, 250, 250) : packRgb(205, 205, 205);
  }
  return packRgb(180, 180, 180);
}

/** Jersey knit micro-weave albedo (sRGB near-white multiplier over vertex tints). */
function jerseyAlbedoPixel(x: number, y: number): number {
  const wale = x % 4 === 0;
  const row = y % 4 === 0;
  if (wale && row) return packRgb(238, 238, 238);
  if (wale) return packRgb(244, 244, 244);
  if (row) return packRgb(248, 248, 248);
  if (x % 4 === 2 && y % 4 === 2) return packRgb(240, 240, 240);
  return packRgb(255, 255, 255);
}

/** Jersey knit micro-weave bump + roughness data (NoColorSpace). */
function jerseyDataPixel(x: number, y: number): number {
  const wale = x % 4 === 0;
  const row = y % 4 === 0;
  if (wale && row) return packRgb(255, 255, 255);
  if (wale) return packRgb(245, 245, 245);
  if (row) return packRgb(225, 225, 225);
  if (x % 4 === 2 && y % 4 === 2) return packRgb(140, 140, 140);
  return packRgb(190, 190, 190);
}

/**
 * Small tileable RGB texture from a pure pixel function: CanvasTexture in the
 * browser (2D canvas, fast), DataTexture fallback for headless / SSR contexts.
 */
function createPatternTexture(
  width: number,
  height: number,
  name: string,
  colorSpace: THREE.ColorSpace,
  repeatX: number,
  repeatY: number,
  anisotropy: number,
  pixel: (x: number, y: number) => number,
): THREE.Texture {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const rgb = pixel(x, y);
      const o = (y * width + x) * 4;
      data[o] = (rgb >> 16) & 255;
      data[o + 1] = (rgb >> 8) & 255;
      data[o + 2] = rgb & 255;
      data[o + 3] = 255;
    }
  }
  let tex: THREE.Texture | null = null;
  if (typeof document !== 'undefined') {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const image = ctx.createImageData(width, height);
        image.data.set(data);
        ctx.putImageData(image, 0, 0);
        tex = new THREE.CanvasTexture(canvas);
      }
    } catch {
      tex = null;
    }
  }
  if (!tex) {
    const dt = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
    dt.flipY = false;
    tex = dt;
  }
  tex.name = name;
  tex.colorSpace = colorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = anisotropy;
  tex.needsUpdate = true;
  return tex;
}

function createDetailTextures(): DetailTextures {
  return {
    tireAlbedo: createPatternTexture(
      TIRE_TEX_W,
      TIRE_TEX_H,
      'cyclist-tire-tread-albedo',
      THREE.SRGBColorSpace,
      1,
      1,
      4,
      tireAlbedoPixel,
    ),
    tireData: createPatternTexture(
      TIRE_TEX_W,
      TIRE_TEX_H,
      'cyclist-tire-tread-data',
      THREE.NoColorSpace,
      1,
      1,
      4,
      tireDataPixel,
    ),
    jerseyAlbedo: createPatternTexture(
      JERSEY_TEX_SIZE,
      JERSEY_TEX_SIZE,
      'cyclist-jersey-weave-albedo',
      THREE.SRGBColorSpace,
      JERSEY_TEX_REPEAT,
      JERSEY_TEX_REPEAT,
      2,
      jerseyAlbedoPixel,
    ),
    jerseyData: createPatternTexture(
      JERSEY_TEX_SIZE,
      JERSEY_TEX_SIZE,
      'cyclist-jersey-weave-data',
      THREE.NoColorSpace,
      JERSEY_TEX_REPEAT,
      JERSEY_TEX_REPEAT,
      2,
      jerseyDataPixel,
    ),
  };
}

/* ------------------------------------------------------------------ */
/* Ground shadow / contact-AO decal texture                            */
/* ------------------------------------------------------------------ */

function smoothstep01(t: number): number {
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}

/** Compact, smoothly-supported elliptical shadow lobe (0 outside radius 1). */
function softEllipseAlpha(
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  rx: number,
  rz: number,
  strength: number,
): number {
  const dx = (bx - cx) / rx;
  const dz = (bz - cz) / rz;
  const t = Math.sqrt(dx * dx + dz * dz);
  if (t >= 1) return 0;
  return strength * smoothstep01(1 - t);
}

/** Compact, smoothly-supported capsule lobe along a Z segment at x = cx. */
function softCapsuleAlpha(
  bx: number,
  bz: number,
  cx: number,
  z0: number,
  z1: number,
  halfWidth: number,
  strength: number,
): number {
  const cz = bz < z0 ? z0 : bz > z1 ? z1 : bz;
  const dx = bx - cx;
  const dz = bz - cz;
  const t = Math.sqrt(dx * dx + dz * dz) / halfWidth;
  if (t >= 1) return 0;
  return strength * smoothstep01(1 - t);
}

/* ------------------- Layer A: tire / under-frame contact AO ------------ */

/** High-contrast tire-patch contact ellipse: flat peak core + crisp-soft rim. */
function contactPatchAlpha(
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  rx: number,
  rz: number,
  strength: number,
): number {
  const dx = (bx - cx) / rx;
  const dz = (bz - cz) / rz;
  const t = Math.sqrt(dx * dx + dz * dz);
  if (t >= 1) return 0;
  return strength * smoothstep01((1 - t) / 0.6);
}

/**
 * `cyclist-contact-ao` alpha (0..1) evaluated in bike-local metres from the
 * 0.74 x 2.15 m plane's (u, v) coordinates. Symmetrical about the centerline:
 *   - strong front/rear tire contact ellipses (rx 0.062/0.068 m, rz 0.23/0.25 m,
 *     peak 1.0) + soft halos (rx 0.13/0.14 m, rz 0.34/0.36 m, alpha 0.55/0.60),
 *   - a subtle centerline under-frame bridge (rx 0.13 m, alpha 0.38).
 */
function sampleContactAoAlpha(u: number, v: number): number {
  const bx = (u - 0.5) * CONTACT_AO_WIDTH;
  const bz = -(v - 0.5) * CONTACT_AO_LENGTH;

  const frontCore = contactPatchAlpha(bx, bz, 0, FRONT_AXLE_Z, 0.062, 0.23, 1.0);
  const frontHalo = softEllipseAlpha(bx, bz, 0, FRONT_AXLE_Z, 0.13, 0.34, 0.55);
  const rearCore = contactPatchAlpha(bx, bz, 0, REAR_AXLE_Z, 0.068, 0.25, 1.0);
  const rearHalo = softEllipseAlpha(bx, bz, 0, REAR_AXLE_Z, 0.14, 0.36, 0.6);
  const bridge = softCapsuleAlpha(bx, bz, 0, FRONT_AXLE_Z, REAR_AXLE_Z, 0.13, 0.38);

  const union =
    1 - (1 - frontCore) * (1 - frontHalo) * (1 - rearCore) * (1 - rearHalo) * (1 - bridge);
  const edge =
    smoothstep01(Math.min(u, 1 - u) / 0.04) * smoothstep01(Math.min(v, 1 - v) / 0.03);
  return clamp01(union) * edge;
}

/* ------------------- Layer B: projected cast shadow SDFs -------------- */

/** Smooth-edged capsule coverage in the (z, h) side-elevation plane. */
function capsuleCoverage(
  z: number,
  h: number,
  z0: number,
  h0: number,
  z1: number,
  h1: number,
  radius: number,
  feather: number,
): number {
  const reach = radius + feather;
  const minZ = (z0 < z1 ? z0 : z1) - reach;
  const maxZ = (z0 > z1 ? z0 : z1) + reach;
  if (z < minZ || z > maxZ) return 0;
  const minH = (h0 < h1 ? h0 : h1) - reach;
  const maxH = (h0 > h1 ? h0 : h1) + reach;
  if (h < minH || h > maxH) return 0;
  const dz = z1 - z0;
  const dh = h1 - h0;
  const len2 = dz * dz + dh * dh;
  let t = len2 > 1e-9 ? ((z - z0) * dz + (h - h0) * dh) / len2 : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const pz = z0 + dz * t - z;
  const ph = h0 + dh * t - h;
  const dist = Math.sqrt(pz * pz + ph * ph);
  return smoothstep01(0.5 + (radius - dist) / feather);
}

function circleCoverage(
  z: number,
  h: number,
  cz: number,
  ch: number,
  radius: number,
  feather: number,
): number {
  const dz = z - cz;
  const dh = h - ch;
  const reach = radius + feather;
  if (dz < -reach || dz > reach || dh < -reach || dh > reach) return 0;
  const dist = Math.sqrt(dz * dz + dh * dh);
  return smoothstep01(0.5 + (radius - dist) / feather);
}

function annulusCoverage(
  z: number,
  h: number,
  cz: number,
  ch: number,
  rInner: number,
  rOuter: number,
  feather: number,
): number {
  const dz = z - cz;
  const dh = h - ch;
  const reach = rOuter + feather;
  if (dz < -reach || dz > reach || dh < -reach || dh > reach) return 0;
  const dist = Math.sqrt(dz * dz + dh * dh);
  const outer = smoothstep01(0.5 + (rOuter - dist) / feather);
  const inner = smoothstep01(0.5 + (dist - rInner) / feather);
  return outer < inner ? outer : inner;
}

/** Crisp wheel silhouette: tire+rim annulus, hub, 10 radial spokes, mudguard arc. */
function wheelShadowCoverage(z: number, h: number, cz: number, feather: number, rear: boolean): number {
  const dz = z - cz;
  const dh = h - WHEEL_RADIUS;
  if (dz < -0.44 || dz > 0.44 || dh < -0.44 || dh > 0.44) return 0;
  const r = Math.sqrt(dz * dz + dh * dh);
  if (r > 0.44) return 0;

  // Tire + rim annulus (r in [0.275, 0.342]) at alpha 0.98.
  const tireOuter = smoothstep01(0.5 + (0.342 - r) / feather);
  const tireInner = smoothstep01(0.5 + (r - 0.275) / feather);
  const tire = (tireOuter < tireInner ? tireOuter : tireInner) * 0.98;

  // Hub disc (r <= 0.052) at alpha 0.97.
  const hub = smoothstep01(0.5 + (0.052 - r) / feather) * 0.97;

  // 10 distinct radial spokes (half-width 0.013 m, alpha 0.78).
  let spokes = 0;
  if (r > 0.03 && r < 0.3) {
    const ang = Math.atan2(dz, dh);
    const step = (Math.PI * 2) / 10;
    const dAng = ang - Math.round(ang / step) * step;
    const perp = Math.abs(r * Math.sin(dAng));
    const spokeWidth = smoothstep01(0.5 + (0.013 - perp) / feather);
    const spokeEnds = smoothstep01((r - 0.028) / 0.04) * smoothstep01((0.3 - r) / 0.04);
    spokes = spokeWidth * spokeEnds * 0.78;
  }

  let cov = 1 - (1 - tire) * (1 - hub) * (1 - spokes);

  // Curved mudguard arc hugging the tire (R = 0.362 +/- 0.014).
  const phi = Math.atan2(dz, dh);
  const phiStart = rear ? -0.7 : -1.8;
  const phiEnd = rear ? 2.05 : 0.3;
  if (phi >= phiStart - 0.08 && phi <= phiEnd + 0.08) {
    const bandOuter = smoothstep01(0.5 + (0.38 - r) / feather);
    const bandInner = smoothstep01(0.5 + (r - 0.352) / feather);
    const band = (bandOuter < bandInner ? bandOuter : bandInner) *
      smoothstep01((phi - phiStart) / 0.08) *
      smoothstep01((phiEnd - phi) / 0.08);
    cov = 1 - (1 - cov) * (1 - band * 0.95);
  }
  return cov;
}

/** Slim open-frame rear tubular luggage rack silhouette. */
function rackShadowCoverage(z: number, h: number, feather: number): number {
  if (z < 0.15 || z > 0.87 || h < 0.3 || h > 0.78) return 0;
  const topRail = capsuleCoverage(z, h, 0.25, 0.735, 0.82, 0.735, 0.014, feather) * 0.95;
  const strut = capsuleCoverage(z, h, 0.8, 0.735, 0.55, 0.36, 0.012, feather) * 0.92;
  const frontStrut = capsuleCoverage(z, h, 0.3, 0.735, 0.2, 0.79, 0.011, feather) * 0.92;
  const tickA = capsuleCoverage(z, h, 0.4, 0.69, 0.4, 0.735, 0.011, feather) * 0.9;
  const tickB = capsuleCoverage(z, h, 0.66, 0.69, 0.66, 0.735, 0.011, feather) * 0.9;
  return 1 - (1 - topRail) * (1 - strut) * (1 - frontStrut) * (1 - tickA) * (1 - tickB);
}

/** Diamond frame, fork, stem/bar, chainring and wire front basket silhouette. */
function frameShadowCoverage(z: number, h: number, feather: number): number {
  let cov = 0;
  if (z >= -0.6 && z <= 0.62 && h >= 0.2 && h <= 1.12) {
    const headTube = capsuleCoverage(z, h, -0.375, 0.66, -0.315, 0.93, 0.026, feather) * 0.97;
    const fork = capsuleCoverage(z, h, -0.38, 0.655, -0.53, 0.34, 0.024, feather) * 0.97;
    const topTube = capsuleCoverage(z, h, 0.2, 0.8, -0.33, 0.885, 0.022, feather) * 0.97;
    const downTube = capsuleCoverage(z, h, -0.378, 0.715, 0.05, 0.3, 0.026, feather) * 0.97;
    const seatTube = capsuleCoverage(z, h, 0.05, 0.29, 0.212, 0.815, 0.024, feather) * 0.97;
    const chainstay = capsuleCoverage(z, h, 0.05, 0.3, 0.53, 0.34, 0.02, feather) * 0.95;
    const seatstay = capsuleCoverage(z, h, 0.205, 0.79, 0.53, 0.34, 0.018, feather) * 0.95;
    const seatpost = capsuleCoverage(z, h, 0.214, 0.82, 0.185, 0.905, 0.018, feather) * 0.95;
    const stem = capsuleCoverage(z, h, -0.3, 0.93, -0.345, 1.0, 0.022, feather) * 0.97;
    const barStem = capsuleCoverage(z, h, -0.34, 0.94, -0.38, 1.04, 0.024, feather) * 0.97;
    const bar = capsuleCoverage(z, h, -0.38, 1.04, -0.28, 1.035, 0.022, feather) * 0.97;
    const chainring = annulusCoverage(z, h, 0.05, 0.3, 0.055, 0.095, feather) * 0.86;
    cov =
      1 -
      (1 - headTube) * (1 - fork) * (1 - topTube) * (1 - downTube) * (1 - seatTube) *
        (1 - chainstay) * (1 - seatstay) * (1 - seatpost) * (1 - stem) * (1 - barStem) *
        (1 - bar) * (1 - chainring);
  }

  // Front wire basket (z in [-0.775, -0.515], h in [0.74, 0.95]) — woven slats.
  if (z >= -0.8 && z <= -0.49 && h >= 0.72 && h <= 0.97) {
    const topRim = capsuleCoverage(z, h, -0.775, 0.945, -0.515, 0.945, 0.011, feather);
    const midRim = capsuleCoverage(z, h, -0.76, 0.845, -0.53, 0.845, 0.008, feather);
    const botRim = capsuleCoverage(z, h, -0.755, 0.75, -0.535, 0.75, 0.01, feather);
    let slats = 0;
    if (z >= -0.775 - feather && z <= -0.515 + feather && h >= 0.74 - feather && h <= 0.95 + feather) {
      const spacing = 0.043;
      const rel = z + 0.775;
      const phase = rel - Math.floor(rel / spacing) * spacing;
      const distToWire = phase < spacing - phase ? phase : spacing - phase;
      const wire = smoothstep01(0.5 + (0.007 - distToWire) / feather);
      const hGate = smoothstep01(0.5 + (h - 0.74) / feather) * smoothstep01(0.5 + (0.95 - h) / feather);
      slats = wire * hGate;
    }
    const basket = (1 - (1 - topRim) * (1 - midRim) * (1 - botRim) * (1 - slats)) * 0.88;
    cov = 1 - (1 - cov) * (1 - basket);
  }
  return cov;
}

/** Articulated rider silhouette: torso, daypack, helmet, arms and both legs. */
function riderShadowCoverage(z: number, h: number, feather: number): number {
  if (z < -0.46 || z > 0.4 || h < 0.1 || h > 1.82) return 0;

  // Saddle, pelvis, forward-leaning torso, shoulders, daypack hump.
  const saddle = capsuleCoverage(z, h, 0.1, 0.945, 0.31, 0.95, 0.055, feather) * 0.96;
  const pelvis = circleCoverage(z, h, 0.18, 0.98, 0.125, feather) * 0.99;
  const torso = capsuleCoverage(z, h, 0.14, 1.0, -0.06, 1.4, 0.135, feather) * 0.99;
  const shoulders = capsuleCoverage(z, h, 0.04, 1.36, -0.14, 1.4, 0.1, feather) * 0.98;
  const pack = capsuleCoverage(z, h, 0.11, 1.24, 0.04, 1.42, 0.095, feather) * 0.98;
  // Neck, helmet dome and visor.
  const neck = capsuleCoverage(z, h, -0.075, 1.43, -0.125, 1.54, 0.052, feather) * 0.98;
  const helmet = circleCoverage(z, h, -0.14, 1.63, 0.125, feather) * 1.0;
  const visor = capsuleCoverage(z, h, -0.2, 1.65, -0.31, 1.635, 0.032, feather) * 0.95;
  // Arms reaching to the grips.
  const upperArm = capsuleCoverage(z, h, -0.06, 1.4, -0.22, 1.16, 0.052, feather) * 0.98;
  const forearm = capsuleCoverage(z, h, -0.22, 1.16, -0.37, 1.0, 0.044, feather) * 0.98;
  const hand = circleCoverage(z, h, -0.37, 1.0, 0.05, feather) * 0.98;
  // Front / up pedaling leg: hip -> knee -> pedal.
  const thighFront = capsuleCoverage(z, h, 0.14, 0.94, -0.14, 0.68, 0.072, feather) * 0.98;
  const calfFront = capsuleCoverage(z, h, -0.14, 0.68, -0.08, 0.36, 0.052, feather) * 0.98;
  const shoeFront = capsuleCoverage(z, h, -0.17, 0.375, -0.02, 0.355, 0.045, feather) * 0.97;
  // Rear / down pedaling leg: hip -> knee -> pedal.
  const thighRear = capsuleCoverage(z, h, 0.16, 0.92, 0.04, 0.54, 0.072, feather) * 0.98;
  const calfRear = capsuleCoverage(z, h, 0.04, 0.54, 0.08, 0.16, 0.052, feather) * 0.98;
  const shoeRear = capsuleCoverage(z, h, -0.01, 0.175, 0.14, 0.155, 0.045, feather) * 0.97;

  return (
    1 -
    (1 - saddle) * (1 - pelvis) * (1 - torso) * (1 - shoulders) * (1 - pack) *
      (1 - neck) * (1 - helmet) * (1 - visor) *
      (1 - upperArm) * (1 - forearm) * (1 - hand) *
      (1 - thighFront) * (1 - calfFront) * (1 - shoeFront) *
      (1 - thighRear) * (1 - calfRear) * (1 - shoeRear)
  );
}

/**
 * `cyclist-cast-shadow` alpha (0..1) evaluated in the (z, h) side-elevation
 * domain from 512x512 texture (u, v). Solar penumbra feathering scales with
 * height (razor-crisp near wheels/ground, softer around torso/helmet), and
 * non-tire shapes blend smoothly into the contact-AO layer near h = 0.
 */
function sampleCastShadowAlpha(u: number, v: number): number {
  const z = CAST_Z_MIN + u * (CAST_Z_MAX - CAST_Z_MIN);
  const h = CAST_H_MIN + v * (CAST_H_MAX - CAST_H_MIN);
  if (z < -0.95 || z > 0.95 || h < -0.03 || h > 1.83) return 0;

  const feather = 0.008 + 0.015 * clamp01(h / 1.75);

  const frontWheel = wheelShadowCoverage(z, h, FRONT_AXLE_Z, feather, false);
  const rearWheel = wheelShadowCoverage(z, h, REAR_AXLE_Z, feather, true);
  const rack = rackShadowCoverage(z, h, feather);
  const frame = frameShadowCoverage(z, h, feather);
  const rider = riderShadowCoverage(z, h, feather);

  let alpha =
    1 -
    (1 - frontWheel) * (1 - rearWheel) * (1 - rack) * (1 - frame) * (1 - rider);

  // Blend seamlessly into the contact-AO layer right at the ground plane.
  alpha *= 0.45 + 0.55 * smoothstep01(clamp01(h / 0.09));

  // Clean fade to zero at the texture border.
  const edge = smoothstep01(Math.min(u, 1 - u) / 0.02) * smoothstep01(Math.min(v, 1 - v) / 0.022);
  return clamp01(alpha) * edge;
}

function configureMaskTexture(tex: THREE.Texture, name: string, anisotropy: number): THREE.Texture {
  tex.name = name;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.anisotropy = anisotropy;
  tex.needsUpdate = true;
  return tex;
}

/**
 * RGBA alpha-mask texture (RGB = white, alpha = sampler). Uses a crisp
 * CanvasTexture when a DOM canvas is available, with an identical pure-math
 * DataTexture fallback for headless / SSR contexts (opposite row order because
 * CanvasTexture defaults to flipY = true while DataTexture defaults to false).
 */
function createAlphaMaskTexture(
  width: number,
  height: number,
  name: string,
  anisotropy: number,
  sampler: (u: number, v: number) => number,
): THREE.Texture {
  if (typeof document !== 'undefined') {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const image = ctx.createImageData(width, height);
        const data = image.data;
        for (let y = 0; y < height; y++) {
          const v = 1 - (y + 0.5) / height;
          for (let x = 0; x < width; x++) {
            const u = (x + 0.5) / width;
            const o = (y * width + x) * 4;
            data[o] = 255;
            data[o + 1] = 255;
            data[o + 2] = 255;
            data[o + 3] = Math.round(clamp01(sampler(u, v)) * 255);
          }
        }
        ctx.putImageData(image, 0, 0);
        return configureMaskTexture(new THREE.CanvasTexture(canvas), name, anisotropy);
      }
    } catch {
      // Fall through to the pure-math DataTexture.
    }
  }
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const o = (y * width + x) * 4;
      data[o] = 255;
      data[o + 1] = 255;
      data[o + 2] = 255;
      data[o + 3] = Math.round(clamp01(sampler(u, v)) * 255);
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.flipY = false;
  return configureMaskTexture(tex, name, anisotropy);
}

/* ----------------------- Ground shadow layers ------------------------- */

interface ContactAoLayer {
  mesh: THREE.Mesh;
  material: THREE.MeshBasicMaterial;
  geometry: THREE.PlaneGeometry;
  texture: THREE.Texture;
}

function createContactAoLayer(): ContactAoLayer {
  const geometry = new THREE.PlaneGeometry(CONTACT_AO_WIDTH, CONTACT_AO_LENGTH);
  geometry.rotateX(-Math.PI / 2);
  const texture = createAlphaMaskTexture(
    CONTACT_AO_TEX_WIDTH,
    CONTACT_AO_TEX_HEIGHT,
    'cyclist-contact-ao-mask',
    2,
    sampleContactAoAlpha,
  );
  const material = new THREE.MeshBasicMaterial({
    color: 0x090e17,
    map: texture,
    transparent: true,
    opacity: CONTACT_OPACITY_AFTERNOON,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -7,
    polygonOffsetUnits: -7,
  });
  material.name = 'cyclist-contact-ao';
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'cyclist-contact-ao';
  mesh.position.set(0, CONTACT_AO_Y, 0);
  mesh.renderOrder = 2;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.frustumCulled = false;
  return { mesh, material, geometry, texture };
}

interface CastShadowLayer {
  mesh: THREE.Mesh;
  material: THREE.MeshBasicMaterial;
  geometry: THREE.BufferGeometry;
  positionAttr: THREE.BufferAttribute;
  texture: THREE.Texture;
}

/**
 * Dynamic 4-vertex / 2-triangle quad on the XZ plane whose corners are sheared
 * each frame along the live world sun direction:
 *   bx = h * skewX,  bz = z + h * skewZ   for (z, h) in the silhouette domain.
 * Because the affine shear of a rectangle is an exact parallelogram, barycentric
 * UV interpolation across both triangles has zero diagonal kink.
 */
function createCastShadowLayer(): CastShadowLayer {
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array(12);
  // Corner order (u, v): (0,0) = (zMin, hMin), (1,0) = (zMax, hMin),
  //                      (0,1) = (zMin, hMax), (1,1) = (zMax, hMax).
  positions[0] = 0;
  positions[1] = 0;
  positions[2] = CAST_Z_MIN;
  positions[3] = 0;
  positions[4] = 0;
  positions[5] = CAST_Z_MAX;
  positions[6] = 0;
  positions[7] = 0;
  positions[8] = CAST_Z_MIN;
  positions[9] = 0;
  positions[10] = 0;
  positions[11] = CAST_Z_MAX;
  const positionAttr = new THREE.BufferAttribute(positions, 3);
  positionAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('position', positionAttr);
  geometry.setAttribute(
    'uv',
    new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), 2),
  );
  geometry.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 2, 1, 3]), 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 8);

  const texture = createAlphaMaskTexture(
    CAST_TEX_SIZE,
    CAST_TEX_SIZE,
    'cyclist-cast-shadow-mask',
    4,
    sampleCastShadowAlpha,
  );
  const material = new THREE.MeshBasicMaterial({
    color: 0x101621,
    map: texture,
    transparent: true,
    opacity: CAST_OPACITY_AFTERNOON,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -6,
    polygonOffsetUnits: -6,
  });
  material.name = 'cyclist-cast-shadow';
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'cyclist-cast-shadow';
  mesh.position.set(0, CAST_SHADOW_Y, 0);
  mesh.renderOrder = 1;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.frustumCulled = false;
  return { mesh, material, geometry, positionAttr, texture };
}

/* ------------------------------------------------------------------ */
/* Vertex-tinted geometry batching                                     */
/* ------------------------------------------------------------------ */

const tintScratch = new THREE.Color();

function applyTint(geom: THREE.BufferGeometry, hex: number): void {
  tintScratch.setHex(hex);
  const r = tintScratch.r;
  const g = tintScratch.g;
  const b = tintScratch.b;
  const count = geom.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const o = i * 3;
    colors[o] = r;
    colors[o + 1] = g;
    colors[o + 2] = b;
  }
  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
}

/**
 * Collects geometry pieces for one rigid pivot/bone, grouped by material, then
 * merges each material's pieces into a single mesh (one draw call per material).
 */
class GeometryBucket {
  private readonly groups = new Map<THREE.Material, THREE.BufferGeometry[]>();

  add(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    color: number,
    matrix?: THREE.Matrix4 | null,
  ): void {
    let geom = geometry;
    if (geom.index) {
      const nonIndexed = geom.toNonIndexed();
      geom.dispose();
      geom = nonIndexed;
    }
    if (matrix) geom.applyMatrix4(matrix);
    if (!geom.getAttribute('normal')) geom.computeVertexNormals();
    if (!geom.getAttribute('uv')) {
      const count = geom.getAttribute('position').count;
      geom.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
    }
    for (const name of Object.keys(geom.attributes)) {
      if (name !== 'position' && name !== 'normal' && name !== 'uv' && name !== 'color') {
        geom.deleteAttribute(name);
      }
    }
    if ((material as THREE.MeshStandardMaterial).vertexColors) {
      applyTint(geom, color);
    } else if (geom.getAttribute('color')) {
      geom.deleteAttribute('color');
    }
    geom.clearGroups();
    let list = this.groups.get(material);
    if (!list) {
      list = [];
      this.groups.set(material, list);
    }
    list.push(geom);
  }

  build(parent: THREE.Object3D, name: string, geometriesOut: THREE.BufferGeometry[]): void {
    let index = 0;
    for (const [material, list] of this.groups) {
      const merged = mergeGeometries(list, false);
      for (const geom of list) geom.dispose();
      if (!merged) continue;
      merged.computeBoundingSphere();
      const mesh = new THREE.Mesh(merged, material);
      mesh.name = list.length > 1 || this.groups.size > 1 ? `${name}-${index++}` : name;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      parent.add(mesh);
      geometriesOut.push(merged);
    }
    this.groups.clear();
  }
}

/* ------------------------------------------------------------------ */
/* Primitive helpers (init-time only)                                  */
/* ------------------------------------------------------------------ */

type RGB = readonly [number, number, number];

function addEllipsoid(
  bucket: GeometryBucket,
  material: THREE.Material,
  color: number,
  cx: number,
  cy: number,
  cz: number,
  rx: number,
  ry: number,
  rz: number,
  rotX = 0,
  rotY = 0,
  rotZ = 0,
  widthSegments = 14,
  heightSegments = 10,
): void {
  const geom = new THREE.SphereGeometry(1, widthSegments, heightSegments);
  bucket.add(geom, material, color, mat4(cx, cy, cz, rotX, rotY, rotZ, rx, ry, rz));
}

function addBox(
  bucket: GeometryBucket,
  material: THREE.Material,
  color: number,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  rotX = 0,
  rotY = 0,
  rotZ = 0,
): void {
  const geom = new THREE.BoxGeometry(1, 1, 1);
  bucket.add(geom, material, color, mat4(cx, cy, cz, rotX, rotY, rotZ, sx, sy, sz));
}

function addRod(
  bucket: GeometryBucket,
  material: THREE.Material,
  color: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  radiusA: number,
  radiusB = radiusA,
  radialSegments = 6,
): void {
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (len < 1e-6) return;
  const geom = new THREE.CylinderGeometry(radiusB, radiusA, len, radialSegments, 1, false);
  const dir = new THREE.Vector3(dx / len, dy / len, dz / len);
  const quat = new THREE.Quaternion().setFromUnitVectors(UP, dir);
  const matrix = new THREE.Matrix4().compose(
    new THREE.Vector3((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5),
    quat,
    ONE,
  );
  bucket.add(geom, material, color, matrix);
}

function addTube(
  bucket: GeometryBucket,
  material: THREE.Material,
  color: number,
  points: readonly RGB[],
  radius: number,
  tubularSegments = 24,
  radialSegments = 6,
  closed = false,
): void {
  const pts: THREE.Vector3[] = [];
  for (const p of points) pts.push(new THREE.Vector3(p[0], p[1], p[2]));
  const curve = new THREE.CatmullRomCurve3(pts, closed, 'centripetal');
  bucket.add(
    new THREE.TubeGeometry(curve, tubularSegments, radius, radialSegments, closed),
    material,
    color,
    null,
  );
}

/** Torus ring lying in the YZ plane (axis along X), centred at (cx, cy, cz). */
function addTorusYZ(
  bucket: GeometryBucket,
  material: THREE.Material,
  color: number,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  tube: number,
  radialSegments = 6,
  tubularSegments = 28,
): void {
  const geom = new THREE.TorusGeometry(radius, tube, radialSegments, tubularSegments);
  geom.rotateY(Math.PI / 2);
  bucket.add(geom, material, color, mat4(cx, cy, cz));
}

/**
 * Curved band/fender arc around the X axis, centred at (cx, cy, cz) in the YZ
 * plane. Angles are measured from +Y (top) toward +Z (rear): point = center +
 * (0, R cos phi, R sin phi).
 */
function addArcBand(
  bucket: GeometryBucket,
  material: THREE.Material,
  color: number,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  radialHalfThickness: number,
  axialWidth: number,
  phiStart: number,
  phiEnd: number,
  tubularSegments = 28,
  radialSegments = 6,
): void {
  const span = phiEnd - phiStart;
  const geom = new THREE.TorusGeometry(radius, radialHalfThickness, radialSegments, tubularSegments, span);
  geom.scale(1, 1, axialWidth / (2 * radialHalfThickness));
  geom.rotateY(Math.PI / 2);
  geom.rotateX(phiStart + Math.PI / 2);
  bucket.add(geom, material, color, mat4(cx, cy, cz));
}

/** Torus ring centred at (cx, cy, cz) with its axis along (ax, ay, az). */
function addRingAlong(
  bucket: GeometryBucket,
  material: THREE.Material,
  color: number,
  cx: number,
  cy: number,
  cz: number,
  ax: number,
  ay: number,
  az: number,
  radius: number,
  tube: number,
  radialSegments = 5,
  tubularSegments = 18,
): void {
  const geom = new THREE.TorusGeometry(radius, tube, radialSegments, tubularSegments);
  const axis = new THREE.Vector3(ax, ay, az).normalize();
  const quat = new THREE.Quaternion().setFromUnitVectors(Z_AXIS, axis);
  const matrix = new THREE.Matrix4().compose(new THREE.Vector3(cx, cy, cz), quat, ONE);
  bucket.add(geom, material, color, matrix);
}

/**
 * Articulated bicycle chain run: alternating wide outer plates and narrower
 * inner links laid along the straight segment a -> b (bike-local, dx ~ 0),
 * giving a crisp linked-chain read in close-ups.
 */
function addChainRun(
  bucket: GeometryBucket,
  material: THREE.Material,
  outerColor: number,
  innerColor: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  linkLen = 0.026,
): void {
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (len < 1e-5) return;
  const count = Math.max(1, Math.round(len / linkLen));
  const stepLen = len / count;
  const rotX = Math.atan2(-dy, dz);
  for (let i = 0; i < count; i++) {
    const t = (i + 0.5) / count;
    const outer = i % 2 === 0;
    addBox(
      bucket,
      material,
      outer ? outerColor : innerColor,
      ax + dx * t,
      ay + dy * t,
      az + dz * t,
      outer ? 0.0092 : 0.0068,
      outer ? 0.0102 : 0.0082,
      stepLen * (outer ? 0.88 : 0.8),
      rotX,
    );
  }
}

/* ------------------------------------------------------------------ */
/* Wire front basket (alloy, matching the first-person handlebar)      */
/* ------------------------------------------------------------------ */

interface Point2 {
  x: number;
  z: number;
}

/** Point on a rounded-rectangle perimeter, s in [0, 1) starting at front edge. */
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
  out.z = halfD - rr + Math.sin(a) * rr;
}

/** Tapered vintage chrome/alloy wire basket centred at (cx, cy, cz). */
function addWireBasket(
  bucket: GeometryBucket,
  material: THREE.Material,
  color: number,
  cx: number,
  cy: number,
  cz: number,
): void {
  const halfW = 0.15;
  const halfD = 0.115;
  const corner = 0.05;
  const topY = 0.105;
  const botY = -0.105;
  const taper = 0.84;
  const samples = 32;
  const p: Point2 = { x: 0, z: 0 };

  const pt = (x: number, y: number, z: number): RGB => [cx + x, cy + y, cz + z];
  const addRing = (scale: number, y: number, tubeRadius: number): void => {
    const pts: RGB[] = [];
    for (let i = 0; i < samples; i++) {
      roundedRectPoint(halfW * scale, halfD * scale, corner * scale, i / samples, p);
      pts.push(pt(p.x, y, p.z));
    }
    addTube(bucket, material, color, pts, tubeRadius, 40, 5, true);
  };
  addRing(1, topY, 0.0046);
  addRing(0.94, topY * 0.32, 0.0028);
  addRing(0.87, botY * 0.42, 0.0028);
  addRing(taper, botY, 0.0038);

  const topP: Point2 = { x: 0, z: 0 };
  const botP: Point2 = { x: 0, z: 0 };
  const wireCount = 14;
  for (let i = 0; i < wireCount; i++) {
    const s = (i + 0.5) / wireCount;
    roundedRectPoint(halfW, halfD, corner, s, topP);
    roundedRectPoint(halfW * taper, halfD * taper, corner * taper, s, botP);
    addRod(
      bucket,
      material,
      color,
      cx + topP.x,
      cy + topY,
      cz + topP.z,
      cx + botP.x,
      cy + botY,
      cz + botP.z,
      0.0022,
      0.0022,
      4,
    );
  }
  const bw = halfW * taper - 0.022;
  const bd = halfD * taper - 0.018;
  for (let i = -1; i <= 1; i++) {
    const z = (i / 1.6) * bd;
    addRod(bucket, material, color, cx - bw, cy + botY, cz + z, cx + bw, cy + botY, cz + z, 0.0022, 0.0022, 4);
    const x = (i / 1.6) * bw;
    addRod(bucket, material, color, cx + x, cy + botY, cz - bd, cx + x, cy + botY, cz + bd, 0.0022, 0.0022, 4);
  }
}

/* ------------------------------------------------------------------ */
/* Material set                                                        */
/* ------------------------------------------------------------------ */

interface CyclistMaterials {
  vehicle: THREE.MeshStandardMaterial;
  soft: THREE.MeshStandardMaterial;
  rider: THREE.MeshStandardMaterial;
  jersey: THREE.MeshStandardMaterial;
  tire: THREE.MeshStandardMaterial;
  headlamp: THREE.MeshStandardMaterial;
  taillight: THREE.MeshStandardMaterial;
}

interface BuildContext {
  mats: CyclistMaterials;
  geometries: THREE.BufferGeometry[];
}

function createMaterials(textures: DetailTextures): {
  mats: CyclistMaterials;
  list: THREE.MeshStandardMaterial[];
} {
  // Vertex-coloured metallic vehicle paint: teal frame enamel, brushed alloy
  // hardware and graphite details all share one material instance.
  const vehicle = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    metalness: 0.52,
    roughness: 0.4,
    envMapIntensity: ENV_VEHICLE,
    shadowSide: THREE.DoubleSide,
  });
  vehicle.name = 'cyclist-vehicle';

  // Matte rubber / fabric dark parts (grips, saddle, pedals, bottle, shoes).
  const soft = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    metalness: 0.08,
    roughness: 0.84,
    envMapIntensity: ENV_SOFT,
    shadowSide: THREE.DoubleSide,
  });
  soft.name = 'cyclist-soft';

  // Rider skin / shorts / helmet / gloves / shoes (vertex-coloured).
  const rider = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    metalness: 0.0,
    roughness: 0.74,
    envMapIntensity: ENV_RIDER,
    shadowSide: THREE.DoubleSide,
  });
  rider.name = 'cyclist-rider';

  // Jersey / daypack / shorts torso: vertex-coloured with a tileable knit
  // micro-weave albedo + bump/roughness data map (near-white multiplier).
  const jersey = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    map: textures.jerseyAlbedo,
    bumpMap: textures.jerseyData,
    bumpScale: 0.007,
    roughness: 1.0,
    roughnessMap: textures.jerseyData,
    metalness: 0.0,
    envMapIntensity: ENV_JERSEY,
    shadowSide: THREE.DoubleSide,
  });
  jersey.name = 'cyclist-jersey';

  // Procedural tire tread albedo (sRGB) + bump/roughness data (NoColorSpace).
  const tire = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: textures.tireAlbedo,
    bumpMap: textures.tireData,
    bumpScale: 0.02,
    roughness: 1.0,
    roughnessMap: textures.tireData,
    metalness: 0.04,
    envMapIntensity: ENV_TIRE,
    shadowSide: THREE.DoubleSide,
  });
  tire.name = 'cyclist-tire';

  const headlamp = new THREE.MeshStandardMaterial({
    color: 0xfff4dc,
    emissive: new THREE.Color(0xfff0c8),
    emissiveIntensity: 0.3,
    metalness: 0.1,
    roughness: 0.22,
    envMapIntensity: 1.0,
    shadowSide: THREE.DoubleSide,
  });
  headlamp.name = 'cyclist-headlamp';

  const taillight = new THREE.MeshStandardMaterial({
    color: 0xd9261d,
    emissive: new THREE.Color(0xff2a1a),
    emissiveIntensity: 0.5,
    metalness: 0.1,
    roughness: 0.3,
    envMapIntensity: 1.0,
    shadowSide: THREE.DoubleSide,
  });
  taillight.name = 'cyclist-taillight';

  return {
    mats: { vehicle, soft, rider, jersey, tire, headlamp, taillight },
    list: [vehicle, soft, rider, jersey, tire, headlamp, taillight],
  };
}

/* ------------------------------------------------------------------ */
/* Bicycle builders                                                    */
/* ------------------------------------------------------------------ */

/** Static frame: diamond frame, seatpost/saddle, fenders, rack, drivetrain trim, taillight. */
function buildFrame(ctx: BuildContext, parent: THREE.Group): void {
  const { vehicle, soft, tire: tireMat, taillight } = ctx.mats;
  const b = new GeometryBucket();

  // Diamond frame (deep slate-cobalt / teal-blue enamel).
  addRod(b, vehicle, COL.frameTeal, 0, 0.69, -0.385, 0, 0.92, -0.315, 0.023, 0.021, 10); // head tube
  addRod(b, vehicle, COL.frameTeal, 0, 0.8, 0.2, 0, 0.885, -0.325, 0.017, 0.017, 8); // top tube
  addRod(b, vehicle, COL.frameTeal, 0, 0.715, -0.378, 0, BB_Y, BB_Z, 0.02, 0.02, 8); // down tube
  addRod(b, vehicle, COL.frameTeal, 0, 0.29, BB_Z, 0, 0.815, 0.212, 0.019, 0.017, 8); // seat tube
  addRod(b, vehicle, COL.frameTeal, 0.035, 0.3, 0.05, 0.055, 0.34, REAR_AXLE_Z, 0.011, 0.009, 7); // chainstay R
  addRod(b, vehicle, COL.frameTeal, -0.035, 0.3, 0.05, -0.055, 0.34, REAR_AXLE_Z, 0.011, 0.009, 7); // chainstay L
  addRod(b, vehicle, COL.frameTeal, 0.02, 0.79, 0.205, 0.05, 0.34, REAR_AXLE_Z, 0.01, 0.008, 7); // seatstay R
  addRod(b, vehicle, COL.frameTeal, -0.02, 0.79, 0.205, -0.05, 0.34, REAR_AXLE_Z, 0.01, 0.008, 7); // seatstay L

  // Alloy headset cups, seat cluster collar, bottom bracket shell, dropouts.
  addRod(b, vehicle, COL.alloy, 0, 0.675, -0.389, 0, 0.702, -0.381, 0.0275, 0.0275, 12);
  addRod(b, vehicle, COL.alloy, 0, 0.908, -0.318, 0, 0.932, -0.311, 0.0265, 0.0265, 12);
  addRod(b, vehicle, COL.alloy, 0, 0.805, 0.21, 0, 0.825, 0.216, 0.021, 0.021, 10);
  addRod(b, vehicle, COL.alloy, -0.04, BB_Y, BB_Z, 0.04, BB_Y, BB_Z, 0.031, 0.031, 12);
  addBox(b, vehicle, COL.alloy, 0.053, 0.34, REAR_AXLE_Z, 0.014, 0.05, 0.06);
  addBox(b, vehicle, COL.alloy, -0.056, 0.34, REAR_AXLE_Z, 0.02, 0.05, 0.06);

  // Seatpost, clamp, saddle rails and ergonomic saddle.
  addRod(b, vehicle, COL.alloy, 0, 0.82, 0.214, 0, 0.905, 0.185, 0.0125, 0.0125, 10);
  addBox(b, vehicle, COL.graphite, 0, 0.905, 0.185, 0.045, 0.022, 0.04);
  addRod(b, vehicle, COL.alloy, 0.032, 0.915, 0.15, 0.032, 0.925, 0.26, 0.004, 0.004, 5);
  addRod(b, vehicle, COL.alloy, -0.032, 0.915, 0.15, -0.032, 0.925, 0.26, 0.004, 0.004, 5);
  addEllipsoid(b, soft, COL.saddle, 0, 0.936, 0.235, 0.072, 0.024, 0.105, 0, 0, 0, 14, 8);
  addEllipsoid(b, soft, COL.saddle, 0, 0.932, 0.105, 0.034, 0.02, 0.095, 0, 0, 0, 12, 8);

  // Static rear tire (rotationally symmetric; procedural tread + sidewall map)
  // + sleek narrow satin-slate rear mudguard hugging the tire arc.
  const tire = new THREE.TorusGeometry(WHEEL_RADIUS - TIRE_TUBE, TIRE_TUBE, 10, TIRE_TORUS_SEGMENTS);
  tire.rotateY(Math.PI / 2);
  b.add(tire, tireMat, 0xffffff, mat4(0, WHEEL_RADIUS, REAR_AXLE_Z));
  const rearFenderR = WHEEL_RADIUS + 0.022; // 0.362 m — close hug over the 0.34 m tire
  addArcBand(b, vehicle, COL.fender, 0, WHEEL_RADIUS, REAR_AXLE_Z, rearFenderR, 0.008, 0.056, -0.7, 2.05, 32, 6);
  for (const side of [-1, 1]) {
    for (const phi of [1.95, -0.5]) {
      const fy = WHEEL_RADIUS + Math.cos(phi) * rearFenderR;
      const fz = REAR_AXLE_Z + Math.sin(phi) * rearFenderR;
      addRod(b, vehicle, COL.alloy, side * 0.056, WHEEL_RADIUS, REAR_AXLE_Z, side * 0.03, fy, fz, 0.003, 0.003, 5);
    }
  }
  // Bright ruby mudguard reflector with an alloy bezel, tucked low under the rack tail.
  addEllipsoid(b, vehicle, COL.alloy, 0, 0.202, 0.868, 0.027, 0.043, 0.008, 0.38, 0, 0, 10, 6);
  addEllipsoid(b, vehicle, COL.tailRuby, 0, 0.204, 0.879, 0.021, 0.036, 0.011, 0.38, 0, 0, 12, 7);

  // Slim open-frame tubular alloy luggage rack (thin rails, cross bars and
  // struts — no solid deck plate, so the spinning wheel and spokes stay visible)
  // with clean metallic axle stays and eyelet bolts.
  const rackY = 0.742;
  const rackHalfW = 0.05;
  for (const side of [-1, 1]) {
    addRod(b, vehicle, COL.alloy, side * rackHalfW, rackY, 0.3, side * rackHalfW, rackY, 0.9, 0.006, 0.006, 6);
    // Rear diagonal stay -> dropout eyelet.
    addRod(b, vehicle, COL.alloy, side * rackHalfW, rackY, 0.845, side * 0.057, 0.34, REAR_AXLE_Z, 0.005, 0.005, 6);
    addEllipsoid(b, vehicle, COL.chrome, side * 0.064, 0.34, REAR_AXLE_Z, 0.008, 0.017, 0.017, 0, 0, 0, 8, 6);
    // Front seat-cluster stay + bolt head.
    addRod(b, vehicle, COL.alloy, side * rackHalfW, rackY, 0.355, side * 0.026, 0.79, 0.237, 0.005, 0.005, 6);
    addEllipsoid(b, vehicle, COL.chrome, side * 0.026, 0.79, 0.237, 0.008, 0.009, 0.009, 0, 0, 0, 8, 6);
    // Rear rail end cap eyelets.
    addEllipsoid(b, vehicle, COL.chrome, side * rackHalfW, rackY, 0.9, 0.008, 0.008, 0.008, 0, 0, 0, 8, 6);
  }
  addRod(b, vehicle, COL.alloy, 0, rackY - 0.004, 0.31, 0, rackY - 0.004, 0.88, 0.005, 0.005, 5);
  for (const z of [0.34, 0.53, 0.72, 0.875]) {
    addRod(b, vehicle, COL.alloy, -rackHalfW, rackY, z, rackHalfW, rackY, z, 0.005, 0.005, 6);
  }

  // ---- Drivetrain: linked chain runs, chainstay guard, rear derailleur ----
  // Upper run: chainring top -> rear cassette top.
  addChainRun(b, vehicle, COL.chainOuter, COL.chainInner, 0.052, 0.397, 0.06, 0.07, 0.384, 0.49);
  // Lower run routed through the derailleur jockey pulleys.
  addChainRun(b, vehicle, COL.chainOuter, COL.chainInner, 0.052, 0.203, 0.06, 0.063, 0.232, 0.532);
  addChainRun(b, vehicle, COL.chainOuter, COL.chainInner, 0.063, 0.232, 0.532, 0.063, 0.276, 0.558);
  addChainRun(b, vehicle, COL.chainOuter, COL.chainInner, 0.063, 0.276, 0.558, 0.07, 0.304, 0.498);
  // Outer chain guard arc over the chainring.
  addArcBand(b, vehicle, COL.alloy, 0.076, BB_Y, BB_Z, 0.108, 0.025, 0.012, 0.4, 2.6, 16, 5);
  // Chainstay protector sleeve hugging the top of the drive-side chainstay.
  addRod(b, vehicle, COL.chainGuard, 0.05, 0.306, 0.11, 0.061, 0.339, 0.45, 0.0105, 0.0085, 8);

  // Compact rear derailleur silhouette: hanger bolt, knuckle body, cage plates
  // and two jockey pulleys with chrome bolts.
  addBox(b, vehicle, COL.derailleur, 0.06, 0.332, 0.537, 0.012, 0.042, 0.03, 0.3);
  addEllipsoid(b, vehicle, COL.chrome, 0.069, 0.336, 0.532, 0.007, 0.011, 0.011, 0, 0, 0, 8, 6);
  addBox(b, vehicle, COL.derailleur, 0.064, 0.306, 0.552, 0.018, 0.042, 0.03, 0.55);
  addBox(b, vehicle, COL.alloy, 0.074, 0.272, 0.565, 0.0042, 0.082, 0.032, 0.45);
  addBox(b, vehicle, COL.alloy, 0.053, 0.272, 0.565, 0.0042, 0.082, 0.032, 0.45);
  addRod(b, vehicle, COL.derailleur, 0.056, 0.298, 0.562, 0.071, 0.298, 0.562, 0.021, 0.021, 12);
  addRod(b, vehicle, COL.derailleur, 0.056, 0.25, 0.545, 0.071, 0.25, 0.545, 0.021, 0.021, 12);
  addEllipsoid(b, vehicle, COL.chrome, 0.0745, 0.298, 0.562, 0.005, 0.009, 0.009, 0, 0, 0, 8, 6);
  addEllipsoid(b, vehicle, COL.chrome, 0.0745, 0.25, 0.545, 0.005, 0.009, 0.009, 0, 0, 0, 8, 6);

  // Rear disc-brake caliper straddling the rotor edge + alloy mount stay.
  addBox(b, vehicle, COL.caliper, -0.05, 0.372, 0.572, 0.03, 0.028, 0.052, 0.95);
  addBox(b, vehicle, COL.alloy, -0.05, 0.372, 0.572, 0.036, 0.012, 0.056, 0.95);
  addRod(b, vehicle, COL.alloy, -0.049, 0.372, 0.566, -0.042, 0.47, 0.437, 0.006, 0.006, 6);
  addEllipsoid(b, vehicle, COL.chrome, -0.0605, 0.376, 0.556, 0.006, 0.009, 0.009, 0, 0, 0, 8, 6);

  // ---- Down-tube water bottle cage + matte cycling bidon -----------------
  // Bottle axis runs parallel to the down tube, tucked inside the main triangle.
  {
    const dy = 0.6962; // along down tube, toward head tube
    const dz = -0.718;
    const cy = 0.569;
    const cz = -0.105;
    const pt = (t: number, ox: number, ny: number, nz: number): RGB => [
      ox,
      cy + dy * t + ny,
      cz + dz * t + nz,
    ];
    // Bottle body, base cap, shoulder taper (matte sage-teal plastic).
    const base = pt(-0.1, 0, 0, 0);
    const shoulder = pt(0.07, 0, 0, 0);
    addRod(b, soft, COL.bidon, base[0], base[1], base[2], shoulder[0], shoulder[1], shoulder[2], 0.033, 0.034, 12);
    addEllipsoid(b, soft, COL.bidon, base[0], base[1] - 0.004, base[2] + 0.004, 0.032, 0.032, 0.032, 0, 0, 0, 12, 8);
    // Contrast grip band + groove ring around the upper-middle of the bidon.
    const bandLo = pt(0.012, 0, 0, 0);
    const bandHi = pt(0.048, 0, 0, 0);
    addRod(b, soft, COL.bidonBand, bandLo[0], bandLo[1], bandLo[2], bandHi[0], bandHi[1], bandHi[2], 0.0362, 0.0362, 12);
    const grooveLo = pt(-0.004, 0, 0, 0);
    const grooveHi = pt(0.006, 0, 0, 0);
    addRod(b, soft, COL.bidonCap, grooveLo[0], grooveLo[1], grooveLo[2], grooveHi[0], grooveHi[1], grooveHi[2], 0.0355, 0.0355, 12);
    // Shoulder taper + dark screw cap + pull nozzle.
    const top = pt(0.098, 0, 0, 0);
    addRod(b, soft, COL.bidon, shoulder[0], shoulder[1], shoulder[2], top[0], top[1], top[2], 0.034, 0.021, 12);
    const capTop = pt(0.126, 0, 0, 0);
    addRod(b, soft, COL.bidonCap, top[0], top[1], top[2], capTop[0], capTop[1], capTop[2], 0.0225, 0.021, 12);
    const nozzle = pt(0.144, 0, 0, 0);
    addRod(b, soft, COL.bidonCap, capTop[0], capTop[1], capTop[2], nozzle[0], nozzle[1], nozzle[2], 0.008, 0.006, 8);
    addEllipsoid(b, soft, COL.bidonBand, nozzle[0], nozzle[1], nozzle[2], 0.007, 0.007, 0.007, 0, 0, 0, 8, 6);
    // Wire alloy cage: two retaining hoops, twin side ribs and a down-tube mount.
    const ringA = pt(0.052, 0, 0, 0);
    const ringB = pt(-0.058, 0, 0, 0);
    addRingAlong(b, vehicle, COL.alloy, ringA[0], ringA[1], ringA[2], 0, dy, dz, 0.041, 0.0032, 5, 16);
    addRingAlong(b, vehicle, COL.alloy, ringB[0], ringB[1], ringB[2], 0, dy, dz, 0.041, 0.0032, 5, 16);
    const ribLo = pt(-0.07, 0, 0, 0);
    const ribHi = pt(0.065, 0, 0, 0);
    addRod(b, vehicle, COL.alloy, 0.039, ribLo[1], ribLo[2], 0.039, ribHi[1], ribHi[2], 0.003, 0.003, 5);
    addRod(b, vehicle, COL.alloy, -0.039, ribLo[1], ribLo[2], -0.039, ribHi[1], ribHi[2], 0.003, 0.003, 5);
    // Mount bracket from the down tube to the cage spine, with two bolts.
    addRod(b, vehicle, COL.alloy, 0, 0.5075, -0.164, 0, 0.53, -0.13, 0.006, 0.006, 6);
    addEllipsoid(b, vehicle, COL.chrome, 0, 0.512, -0.156, 0.009, 0.009, 0.009, 0, 0, 0, 8, 6);
    addEllipsoid(b, vehicle, COL.chrome, 0, 0.545, -0.116, 0.008, 0.008, 0.008, 0, 0, 0, 8, 6);
  }

  // Taillight housing: graphite bracket + bright ruby reflector housing with a
  // chrome bezel ring framing the emissive red LED lens.
  addBox(b, vehicle, COL.graphite, 0, 0.72, 0.891, 0.07, 0.038, 0.028);
  addRod(b, vehicle, COL.graphite, 0, 0.742, 0.872, 0, 0.726, 0.89, 0.006, 0.006, 5);
  addEllipsoid(b, vehicle, COL.chrome, 0, 0.72, 0.9, 0.04, 0.026, 0.014, 0, 0, 0, 12, 8);
  addEllipsoid(b, vehicle, COL.tailRuby, 0, 0.72, 0.905, 0.035, 0.022, 0.013, 0, 0, 0, 12, 8);

  b.build(parent, 'cyclist-frame', ctx.geometries);

  // Emissive red rear LED lens (boosted at dusk / while braking).
  const tailBucket = new GeometryBucket();
  addEllipsoid(tailBucket, taillight, 0xffffff, 0, 0.72, 0.917, 0.028, 0.016, 0.011, 0, 0, 0, 12, 8);
  tailBucket.build(parent, 'cyclist-taillight', ctx.geometries);
}

/** Spinning wheel mesh (rim, hub, crossed spokes, optional cog / rotor). Local origin = axle. */
function buildWheelMesh(parent: THREE.Object3D, name: string, ctx: BuildContext, isRear: boolean): void {
  const { vehicle } = ctx.mats;
  const b = new GeometryBucket();

  addTorusYZ(b, vehicle, COL.alloy, 0, 0, 0, RIM_RADIUS, 0.013, 6, 32);
  addTorusYZ(b, vehicle, COL.graphite, 0, 0, 0, RIM_RADIUS - 0.014, 0.006, 5, 28);

  // Hub shell + machined spoke flanges along the axle (X).
  addRod(b, vehicle, COL.alloy, -0.047, 0, 0, 0.047, 0, 0, 0.019, 0.019, 12);
  addRod(b, vehicle, COL.cncAlloy, -0.031, 0, 0, -0.022, 0, 0, 0.031, 0.031, 16);
  addRod(b, vehicle, COL.cncAlloy, 0.022, 0, 0, 0.031, 0, 0, 0.031, 0.031, 16);
  addRod(b, vehicle, COL.chrome, -0.013, 0, 0, -0.007, 0, 0, 0.0215, 0.0215, 12);
  addRod(b, vehicle, COL.chrome, 0.007, 0, 0, 0.013, 0, 0, 0.0215, 0.0215, 12);
  // Machined lightening holes on the outboard flange faces + axle end caps.
  for (const side of [-1, 1]) {
    const faceX = side * 0.0315;
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2 + 0.35;
      const hy = Math.cos(a) * 0.0245;
      const hz = Math.sin(a) * 0.0245;
      addRod(b, vehicle, COL.graphite, faceX, hy, hz, faceX + side * 0.0042, hy, hz, 0.0034, 0.0034, 6);
    }
    addEllipsoid(b, vehicle, COL.chrome, side * 0.048, 0, 0, 0.007, 0.014, 0.014, 0, 0, 0, 8, 6);
  }

  // Crossed spokes.
  const spokeCount = 14;
  const spokeR = RIM_RADIUS - 0.018;
  for (let i = 0; i < spokeCount; i++) {
    const a = (i / spokeCount) * Math.PI * 2;
    const flangeX = i % 2 === 0 ? 0.027 : -0.027;
    const hubAngle = a + (i % 2 === 0 ? 0.26 : -0.26);
    addRod(
      b,
      vehicle,
      COL.chrome,
      flangeX,
      Math.cos(hubAngle) * 0.026,
      Math.sin(hubAngle) * 0.026,
      0,
      Math.cos(a) * spokeR,
      Math.sin(a) * spokeR,
      0.0026,
      0.0022,
      4,
    );
  }

  if (isRear) {
    // Freehub body + multi-gear cassette stack (drive side = +X).
    addRod(b, vehicle, COL.derailleur, 0.045, 0, 0, 0.09, 0, 0, 0.0155, 0.0155, 12);
    const cogRadii = [0.053, 0.047, 0.041, 0.036, 0.031, 0.027];
    for (let i = 0; i < cogRadii.length; i++) {
      const x0 = 0.06 + i * 0.0046;
      const r = cogRadii[i]!;
      addRod(b, vehicle, i % 2 === 0 ? COL.cogAlloy : COL.alloy, x0, 0, 0, x0 + 0.0028, 0, 0, r, r, 18);
      // Dark spacer / tooth-valley ring between adjacent cogs.
      addRod(b, vehicle, COL.graphite, x0 + 0.0028, 0, 0, x0 + 0.0041, 0, 0, r - 0.0075, r - 0.0075, 14);
    }
    addRod(b, vehicle, COL.chrome, 0.088, 0, 0, 0.094, 0, 0, 0.019, 0.017, 12); // lockring
  }

  // Perforated disc-brake rotor on the non-drive side (x < 0): flat steel band
  // (r 0.034..0.058), 6-arm carrier, hub mount and 12 dark perforation holes.
  {
    const rotorX = -0.043;
    addArcBand(b, vehicle, COL.rotorSteel, rotorX, 0, 0, 0.046, 0.012, 0.0036, 0, Math.PI * 2, 24, 4);
    addRod(b, vehicle, COL.rotorCarrier, rotorX - 0.0026, 0, 0, rotorX + 0.0026, 0, 0, 0.017, 0.017, 14);
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2 + 0.2;
      addRod(
        b,
        vehicle,
        COL.rotorCarrier,
        rotorX,
        Math.cos(a) * 0.012,
        Math.sin(a) * 0.012,
        rotorX,
        Math.cos(a) * 0.042,
        Math.sin(a) * 0.042,
        0.0065,
        0.005,
        5,
      );
    }
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2 + 0.13;
      const hy = Math.cos(a) * 0.046;
      const hz = Math.sin(a) * 0.046;
      addRod(b, vehicle, COL.graphite, rotorX - 0.0028, hy, hz, rotorX + 0.0028, hy, hz, 0.0042, 0.0042, 6);
    }
  }

  b.build(parent, name, ctx.geometries);
}

/**
 * Steered front assembly, authored in bike-local coordinates inside
 * `steerContent`. Fork blades / crown / stem / swept riser bar / grips /
 * brake levers & cables / wire basket / front fender / static tire / headlamp.
 */
function buildSteering(ctx: BuildContext, parent: THREE.Group): void {
  const { vehicle, soft, tire: tireMat, headlamp } = ctx.mats;
  const b = new GeometryBucket();

  // Fork crown + twin blades sweeping to the front axle.
  addBox(b, vehicle, COL.alloy, 0, 0.655, -0.396, 0.118, 0.032, 0.042, HEAD_TILT);
  for (const side of [-1, 1]) {
    addTube(
      b,
      vehicle,
      COL.alloy,
      [
        [side * 0.05, 0.655, -0.398],
        [side * 0.053, 0.58, -0.435],
        [side * 0.055, 0.46, -0.475],
        [side * 0.055, WHEEL_RADIUS, FRONT_AXLE_Z],
      ],
      0.0115,
      14,
      7,
    );
    // Front fender stays (axle -> lower-front mudguard, hugging the 0.34 m tire).
    const phi = -1.35;
    const frontFenderR = WHEEL_RADIUS + 0.022;
    const fy = WHEEL_RADIUS + Math.cos(phi) * frontFenderR;
    const fz = FRONT_AXLE_Z + Math.sin(phi) * frontFenderR;
    addRod(b, vehicle, COL.alloy, side * 0.057, WHEEL_RADIUS, FRONT_AXLE_Z, side * 0.03, fy, fz, 0.003, 0.003, 5);
  }

  // Steerer tube through the head tube, alloy stem + clamp.
  addRod(b, vehicle, COL.alloy, 0, 0.7, -0.384, 0, 0.965, -0.307, 0.013, 0.013, 10);
  addRod(b, vehicle, COL.alloy, 0, 0.955, -0.31, 0, 0.999, -0.344, 0.016, 0.015, 8);
  addRod(b, vehicle, COL.alloy, -0.032, 0.999, -0.346, 0.032, 0.999, -0.346, 0.0215, 0.0215, 10);
  addEllipsoid(b, vehicle, COL.graphite, 0, 0.972, -0.303, 0.018, 0.012, 0.018, 0, 0, 0, 8, 6);

  // Swept commuter riser handlebar.
  addTube(
    b,
    vehicle,
    COL.alloy,
    [
      [-0.275, 1.035, -0.282],
      [-0.245, 1.02, -0.303],
      [-0.17, 1.006, -0.333],
      [-0.07, 0.999, -0.343],
      [0, 0.997, -0.345],
      [0.07, 0.999, -0.343],
      [0.17, 1.006, -0.333],
      [0.245, 1.02, -0.303],
      [0.275, 1.035, -0.282],
    ],
    0.0135,
    36,
    8,
  );

  // Grips, brake levers and brake cables.
  const gripDir = new THREE.Vector3(0.87, 0.25, 0.45).normalize();
  for (const side of [-1, 1]) {
    const cx = side * 0.248;
    const cy = 1.021;
    const cz = -0.301;
    const dx = gripDir.x * side;
    addRod(
      b,
      soft,
      COL.grip,
      cx - dx * 0.058,
      cy - gripDir.y * 0.058,
      cz - gripDir.z * 0.058,
      cx + dx * 0.058,
      cy + gripDir.y * 0.058,
      cz + gripDir.z * 0.058,
      0.0195,
      0.019,
      10,
    );
    // Brake lever blade + tip
    addRod(b, vehicle, COL.alloy, side * 0.195, 1.004, -0.336, side * 0.215, 0.975, -0.405, 0.005, 0.004, 6);
    addEllipsoid(b, vehicle, COL.alloy, side * 0.218, 0.971, -0.416, 0.007, 0.011, 0.013, 0, 0, 0, 6, 5);
    // Brake cable arcing back toward the head tube
    addTube(
      b,
      soft,
      COL.cable,
      [
        [side * 0.2, 0.99, -0.398],
        [side * 0.155, 0.95, -0.44],
        [side * 0.085, 0.87, -0.468],
        [side * 0.04, 0.75, -0.44],
        [side * 0.025, 0.66, -0.412],
      ],
      0.0036,
      20,
      5,
    );
  }

  // Vintage wire front basket + brackets to stem / fork crown.
  addWireBasket(b, vehicle, COL.alloy, 0, 0.845, -0.645);
  addRod(b, vehicle, COL.alloy, -0.105, 0.935, -0.535, -0.036, 0.955, -0.335, 0.0045, 0.0045, 5);
  addRod(b, vehicle, COL.alloy, 0.105, 0.935, -0.535, 0.036, 0.955, -0.335, 0.0045, 0.0045, 5);
  addRod(b, vehicle, COL.alloy, -0.075, 0.755, -0.55, -0.052, 0.64, -0.415, 0.0045, 0.0045, 5);
  addRod(b, vehicle, COL.alloy, 0.075, 0.755, -0.55, 0.052, 0.64, -0.415, 0.0045, 0.0045, 5);

  // Sleek narrow satin-slate front mudguard (matching the rear) + static tire
  // with procedural tread + sidewall map, and compact disc-brake caliper.
  addArcBand(b, vehicle, COL.fender, 0, WHEEL_RADIUS, FRONT_AXLE_Z, WHEEL_RADIUS + 0.022, 0.008, 0.056, -1.8, 0.3, 30, 6);
  const tire = new THREE.TorusGeometry(WHEEL_RADIUS - TIRE_TUBE, TIRE_TUBE, 10, TIRE_TORUS_SEGMENTS);
  tire.rotateY(Math.PI / 2);
  b.add(tire, tireMat, 0xffffff, mat4(0, WHEEL_RADIUS, FRONT_AXLE_Z));
  // Front disc-brake caliper straddling the rotor edge (left fork side) + mount.
  addBox(b, vehicle, COL.caliper, -0.05, 0.372, -0.487, 0.03, 0.028, 0.052, 0.95);
  addBox(b, vehicle, COL.alloy, -0.05, 0.372, -0.487, 0.036, 0.012, 0.056, 0.95);
  addRod(b, vehicle, COL.alloy, -0.052, 0.374, -0.48, -0.055, 0.46, -0.475, 0.006, 0.006, 6);
  addEllipsoid(b, vehicle, COL.chrome, -0.0605, 0.376, -0.5, 0.006, 0.009, 0.009, 0, 0, 0, 8, 6);

  // Basket-front LED headlamp body + bracket (lens is a separate emissive mesh).
  addRod(b, vehicle, COL.alloy, 0, 0.755, -0.745, 0, 0.755, -0.815, 0.029, 0.032, 12);
  addRod(b, vehicle, COL.graphite, 0, 0.755, -0.814, 0, 0.755, -0.824, 0.033, 0.03, 12);
  addRod(b, vehicle, COL.alloy, 0, 0.742, -0.735, 0, 0.75, -0.762, 0.008, 0.008, 6);

  b.build(parent, 'cyclist-steer', ctx.geometries);

  const lampBucket = new GeometryBucket();
  addEllipsoid(lampBucket, headlamp, 0xffffff, 0, 0.755, -0.826, 0.026, 0.026, 0.012, 0, 0, 0, 12, 8);
  lampBucket.build(parent, 'cyclist-headlamp', ctx.geometries);
}

/**
 * Rotating crankset: toothed outer chainring + inner ring, 5-arm spider with
 * machined bolts, BB axle, both crank arms, pedal bosses and spindle stubs.
 */
function buildCrank(ctx: BuildContext, parent: THREE.Group): void {
  const { vehicle } = ctx.mats;
  const b = new GeometryBucket();

  addRod(b, vehicle, COL.alloy, -0.11, 0, 0, 0.11, 0, 0, 0.013, 0.013, 10);

  // Outer chainring (drive side = +X) + inner ring.
  addTorusYZ(b, vehicle, COL.alloy, 0.052, 0, 0, 0.095, 0.0068, 6, 30);
  addTorusYZ(b, vehicle, COL.cncAlloy, 0.045, 0, 0, 0.073, 0.0052, 5, 26);
  addTorusYZ(b, vehicle, COL.graphite, 0.052, 0, 0, 0.07, 0.0045, 5, 24);

  // 36 crisp machined chainring teeth orbiting the outer ring.
  const toothCount = 36;
  for (let k = 0; k < toothCount; k++) {
    const a = (k / toothCount) * Math.PI * 2;
    addBox(
      b,
      vehicle,
      COL.chrome,
      0.052,
      Math.cos(a) * 0.0995,
      Math.sin(a) * 0.0995,
      0.0046,
      0.0105,
      0.0082,
      a,
    );
  }

  // 5-arm crank spider + machined chainring bolts.
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * Math.PI * 2 + 0.3;
    const cy = Math.cos(a);
    const sz = Math.sin(a);
    addRod(b, vehicle, COL.alloy, 0.052, cy * 0.018, sz * 0.018, 0.052, cy * 0.092, sz * 0.092, 0.0075, 0.0055, 6);
    addEllipsoid(b, vehicle, COL.chrome, 0.059, cy * 0.07, sz * 0.07, 0.005, 0.0075, 0.0075, 0, 0, 0, 8, 6);
  }

  // Crank arms at CRANK_BASE_ANGLE (right) and +PI (left), with pedal bosses
  // and machined crank bolts.
  const rc = Math.cos(CRANK_BASE_ANGLE);
  const rs = Math.sin(CRANK_BASE_ANGLE);
  const rpy = CRANK_LEN * rc;
  const rpz = CRANK_LEN * rs;
  addRod(b, vehicle, COL.alloy, 0.058, 0, 0, 0.096, rpy, rpz, 0.014, 0.011, 8);
  addRod(b, vehicle, COL.graphite, 0.096, rpy, rpz, 0.112, rpy, rpz, 0.009, 0.009, 8);
  addEllipsoid(b, vehicle, COL.cncAlloy, 0.098, rpy, rpz, 0.008, 0.013, 0.013, 0, 0, 0, 10, 7);
  addRod(b, vehicle, COL.alloy, -0.058, 0, 0, -0.096, -rpy, -rpz, 0.014, 0.011, 8);
  addRod(b, vehicle, COL.graphite, -0.096, -rpy, -rpz, -0.112, -rpy, -rpz, 0.009, 0.009, 8);
  addEllipsoid(b, vehicle, COL.cncAlloy, -0.098, -rpy, -rpz, 0.008, 0.013, 0.013, 0, 0, 0, 10, 7);
  addEllipsoid(b, vehicle, COL.graphite, 0.058, 0, 0, 0.024, 0.024, 0.024, 0, 0, 0, 10, 7);
  addEllipsoid(b, vehicle, COL.chrome, 0.068, 0, 0, 0.006, 0.015, 0.015, 0, 0, 0, 8, 6);
  addEllipsoid(b, vehicle, COL.chrome, -0.064, 0, 0, 0.006, 0.013, 0.013, 0, 0, 0, 8, 6);

  b.build(parent, 'cyclist-crank', ctx.geometries);
}

/** Horizontal counter-rotating pedal platform + shoe (soft vertex-coloured mesh). */
function buildPedalAndShoe(ctx: BuildContext, parent: THREE.Object3D, side: number): void {
  const { soft } = ctx.mats;
  const b = new GeometryBucket();

  // Platform pedal (matte dark) with an outer cage plate + warm amber reflectors.
  addBox(b, soft, COL.pedal, 0, 0, 0, 0.092, 0.02, 0.088);
  addBox(b, soft, COL.pedal, side * 0.048, 0, 0, 0.012, 0.026, 0.092);
  addBox(b, soft, COL.pedalReflector, 0, 0.002, -0.046, 0.062, 0.012, 0.008);
  addBox(b, soft, COL.pedalReflector, 0, 0.002, 0.046, 0.062, 0.012, 0.008);

  // Athletic sneaker with a bright white midsole trim; toe points forward (-Z).
  addBox(b, soft, COL.sole, 0, 0.021, -0.032, 0.086, 0.02, 0.242);
  addEllipsoid(b, soft, COL.sole, 0, 0.021, -0.15, 0.043, 0.014, 0.032, 0, 0, 0, 10, 6);
  addEllipsoid(b, soft, COL.sole, 0, 0.021, 0.055, 0.042, 0.014, 0.036, 0, 0, 0, 10, 6);
  addEllipsoid(b, soft, COL.shoe, 0, 0.056, -0.036, 0.04, 0.038, 0.112, 0, 0, 0, 12, 8);
  addEllipsoid(b, soft, COL.shoe, 0, 0.066, 0.032, 0.038, 0.042, 0.048, 0, 0, 0, 10, 7);
  addEllipsoid(b, soft, COL.shoe, 0, 0.046, -0.138, 0.038, 0.026, 0.036, 0, 0, 0, 10, 7);
  addEllipsoid(b, soft, COL.sole, 0, 0.084, -0.06, 0.02, 0.012, 0.055, 0, 0, 0, 8, 5);
  // Crisp white heel counter, midsole side flash and sky-blue sneaker heel tab.
  addEllipsoid(b, soft, COL.sole, 0, 0.06, 0.073, 0.035, 0.036, 0.015, 0, 0, 0, 10, 7);
  addEllipsoid(b, soft, COL.sole, side * 0.04, 0.03, 0.01, 0.006, 0.01, 0.075, 0, 0, 0, 8, 5);
  addEllipsoid(b, soft, COL.sneakerTab, 0, 0.101, 0.071, 0.017, 0.036, 0.011, 0, 0, 0, 10, 6);
  // Dark rubber outsole band + toe/heel bumpers + crisp edge tread lugs.
  addEllipsoid(b, soft, COL.outsole, 0, 0.012, -0.032, 0.047, 0.009, 0.121, 0, 0, 0, 14, 7);
  addEllipsoid(b, soft, COL.outsole, 0, 0.012, -0.15, 0.046, 0.009, 0.034, 0, 0, 0, 10, 6);
  addEllipsoid(b, soft, COL.outsole, 0, 0.012, 0.062, 0.045, 0.009, 0.033, 0, 0, 0, 10, 6);
  for (let t = 0; t < 5; t++) {
    addBox(b, soft, COL.outsole, 0, 0.008, -0.13 + t * 0.045, 0.09, 0.006, 0.02);
  }
  // Instep lace bars, tongue label and sky-blue hook-and-loop instep strap.
  addEllipsoid(b, soft, COL.lace, 0, 0.089, -0.104, 0.025, 0.007, 0.005, 0.25, 0, 0, 8, 5);
  addEllipsoid(b, soft, COL.lace, 0, 0.094, -0.074, 0.027, 0.007, 0.005, 0.12, 0, 0, 8, 5);
  addEllipsoid(b, soft, COL.lace, 0, 0.095, -0.044, 0.028, 0.007, 0.005, 0, 0, 0, 8, 5);
  addEllipsoid(b, soft, COL.sneakerTab, 0, 0.098, -0.059, 0.012, 0.007, 0.011, 0, 0, 0, 8, 5);
  addEllipsoid(b, soft, COL.sneakerTab, 0, 0.097, -0.018, 0.041, 0.01, 0.016, 0.06, 0, 0, 10, 6);

  b.build(parent, side > 0 ? 'cyclist-pedal-shoe-right' : 'cyclist-pedal-shoe-left', ctx.geometries);
}

/* ------------------------------------------------------------------ */
/* Rider builders                                                      */
/* ------------------------------------------------------------------ */

/** Torso + pelvis/shorts + color-blocked jersey + structured commuter daypack. */
function buildTorso(ctx: BuildContext, parent: THREE.Group): void {
  const { jersey } = ctx.mats;
  const b = new GeometryBucket();

  // Pelvis / dark charcoal cycling shorts smoothly bridging saddle to thighs.
  addEllipsoid(b, jersey, COL.shorts, 0, -0.025, 0.008, 0.17, 0.108, 0.132, 0, 0, 0, 16, 10);
  addEllipsoid(b, jersey, COL.shorts, 0, 0.02, 0, 0.158, 0.085, 0.118, 0, 0, 0, 14, 9);

  // Warm-ivory jersey torso (knit micro-weave via jerseyMat albedo + bump).
  addEllipsoid(b, jersey, COL.jerseyIvory, 0, 0.095, 0, 0.152, 0.155, 0.108, 0, 0, 0, 16, 10);
  addEllipsoid(b, jersey, COL.jerseyIvory, 0, 0.265, -0.005, 0.178, 0.175, 0.112, 0, 0, 0, 16, 10);

  // Soft sky-blue color-blocked shoulders, upper-back yoke and side panels.
  addEllipsoid(b, jersey, COL.jerseySky, 0, 0.395, -0.008, 0.208, 0.09, 0.108, 0, 0, 0, 16, 10);
  addEllipsoid(b, jersey, COL.jerseySky, 0, 0.345, 0.062, 0.168, 0.1, 0.06, 0, 0, 0, 14, 9);
  addEllipsoid(b, jersey, COL.jerseySky, 0.152, 0.215, 0.004, 0.034, 0.12, 0.086, 0, 0, 0, 10, 8);
  addEllipsoid(b, jersey, COL.jerseySky, -0.152, 0.215, 0.004, 0.034, 0.12, 0.086, 0, 0, 0, 10, 8);

  // Crisp jersey panel seam lines: deep-navy waist hem piping, side seams,
  // raglan shoulder seams and a sky-blue chest/back yoke seam.
  addEllipsoid(b, jersey, COL.jerseyTrim, 0, 0.065, 0, 0.162, 0.011, 0.117, 0, 0, 0, 18, 6);
  addEllipsoid(b, jersey, COL.jerseyTrim, 0.175, 0.27, 0.0, 0.007, 0.06, 0.06, 0, 0, 0, 6, 6);
  addEllipsoid(b, jersey, COL.jerseyTrim, -0.175, 0.27, 0.0, 0.007, 0.06, 0.06, 0, 0, 0, 6, 6);
  addEllipsoid(b, jersey, COL.jerseyTrim, 0.144, 0.13, 0.0, 0.007, 0.06, 0.07, 0, 0, 0, 6, 6);
  addEllipsoid(b, jersey, COL.jerseyTrim, -0.144, 0.13, 0.0, 0.007, 0.06, 0.07, 0, 0, 0, 6, 6);
  addRod(b, jersey, COL.jerseyTrim, 0.06, 0.482, -0.03, 0.17, 0.452, -0.035, 0.0045, 0.0045, 5);
  addRod(b, jersey, COL.jerseyTrim, -0.06, 0.482, -0.03, -0.17, 0.452, -0.035, 0.0045, 0.0045, 5);
  addEllipsoid(b, jersey, COL.jerseySky, 0, 0.3, -0.005, 0.181, 0.009, 0.116, 0, 0, 0, 18, 12);

  // Cycling-jersey collar trim ring wrapping the neck base.
  addEllipsoid(b, jersey, COL.jerseySky, 0, 0.458, -0.004, 0.068, 0.024, 0.064, 0, 0, 0, 12, 8);
  addEllipsoid(b, jersey, COL.jerseyIvory, 0, 0.472, -0.004, 0.06, 0.009, 0.057, 0, 0, 0, 12, 6);

  // Defined 3-compartment rear jersey pockets: pocket bags, contrast navy top
  // elastic trim, sky-blue compartment seams and a warm reflective pip.
  addEllipsoid(b, jersey, COL.jerseyPocket, -0.062, 0.1, 0.102, 0.036, 0.036, 0.014, 0, 0, 0, 10, 7);
  addEllipsoid(b, jersey, COL.jerseyPocket, 0.062, 0.1, 0.102, 0.036, 0.036, 0.014, 0, 0, 0, 10, 7);
  addEllipsoid(b, jersey, COL.jerseyPocket, 0, 0.095, 0.106, 0.038, 0.042, 0.015, 0, 0, 0, 10, 7);
  addEllipsoid(b, jersey, COL.jerseyTrim, -0.062, 0.132, 0.108, 0.034, 0.007, 0.011, 0, 0, 0, 8, 5);
  addEllipsoid(b, jersey, COL.jerseyTrim, 0.062, 0.132, 0.108, 0.034, 0.007, 0.011, 0, 0, 0, 8, 5);
  addEllipsoid(b, jersey, COL.jerseyTrim, 0, 0.136, 0.113, 0.037, 0.007, 0.011, 0, 0, 0, 8, 5);
  addEllipsoid(b, jersey, COL.jerseySky, -0.021, 0.098, 0.114, 0.0035, 0.039, 0.009, 0, 0, 0, 6, 5);
  addEllipsoid(b, jersey, COL.jerseySky, 0.021, 0.098, 0.114, 0.0035, 0.039, 0.009, 0, 0, 0, 6, 5);
  addEllipsoid(b, jersey, COL.packReflective, 0, 0.104, 0.122, 0.013, 0.008, 0.008, 0, 0, 0, 8, 5);

  // Structured charcoal-slate urban commuter daypack: contoured rounded-box
  // body, fold-over lid + zipper seam, lower exterior pocket, amber reflective
  // strip + high-vis band, compression buckles, webbing shoulder straps,
  // sternum strap and quick-release chest buckle.
  addEllipsoid(b, jersey, COL.pack, 0, 0.275, 0.15, 0.132, 0.135, 0.072, 0, 0, 0, 16, 11);
  addEllipsoid(b, jersey, COL.pack, 0.105, 0.275, 0.142, 0.042, 0.115, 0.062, 0, 0, 0, 10, 8);
  addEllipsoid(b, jersey, COL.pack, -0.105, 0.275, 0.142, 0.042, 0.115, 0.062, 0, 0, 0, 10, 8);
  // Fold-over top lid + dark zipper seam.
  addEllipsoid(b, jersey, COL.packLid, 0, 0.39, 0.128, 0.118, 0.04, 0.064, 0, 0, 0, 14, 8);
  addEllipsoid(b, jersey, COL.packSeam, 0, 0.356, 0.176, 0.112, 0.008, 0.036, 0, 0, 0, 14, 6);
  // Side compression webbing + amber side-release buckle accents.
  addEllipsoid(b, jersey, COL.packStrap, 0.138, 0.25, 0.14, 0.014, 0.095, 0.05, 0, 0, 0, 8, 6);
  addEllipsoid(b, jersey, COL.packStrap, -0.138, 0.25, 0.14, 0.014, 0.095, 0.05, 0, 0, 0, 8, 6);
  addEllipsoid(b, jersey, COL.packReflective, 0.148, 0.245, 0.14, 0.008, 0.017, 0.019, 0, 0, 0, 8, 5);
  addEllipsoid(b, jersey, COL.packReflective, -0.148, 0.245, 0.14, 0.008, 0.017, 0.019, 0, 0, 0, 8, 5);
  // Lower exterior pocket panel + zipper seam + vertical amber strip + high-vis band.
  addEllipsoid(b, jersey, COL.packPanel, 0, 0.215, 0.201, 0.098, 0.074, 0.03, 0, 0, 0, 14, 9);
  addEllipsoid(b, jersey, COL.packSeam, 0, 0.277, 0.201, 0.09, 0.007, 0.026, 0, 0, 0, 12, 6);
  addEllipsoid(b, jersey, COL.packReflective, 0, 0.212, 0.226, 0.0105, 0.088, 0.012, 0, 0, 0, 8, 6);
  addEllipsoid(b, jersey, COL.packHighVis, 0, 0.305, 0.219, 0.094, 0.011, 0.011, 0, 0, 0, 12, 6);
  addEllipsoid(b, jersey, COL.packReflective, 0, 0.332, 0.212, 0.034, 0.01, 0.012, 0, 0, 0, 8, 5);
  // Top carry handle + webbing shoulder-strap attachments at the pack corners.
  addEllipsoid(b, jersey, COL.packStrap, 0, 0.424, 0.112, 0.034, 0.014, 0.02, 0, 0, 0, 8, 5);
  addEllipsoid(b, jersey, COL.packStrap, 0.086, 0.405, 0.1, 0.02, 0.04, 0.055, -0.3, 0, 0, 8, 6);
  addEllipsoid(b, jersey, COL.packStrap, -0.086, 0.405, 0.1, 0.02, 0.04, 0.055, -0.3, 0, 0, 8, 6);
  // Shoulder straps wrapping over the shoulders and down the chest.
  addEllipsoid(b, jersey, COL.packStrap, 0.128, 0.418, 0, 0.025, 0.048, 0.105, 0.15, 0, 0, 8, 6);
  addEllipsoid(b, jersey, COL.packStrap, -0.128, 0.418, 0, 0.025, 0.048, 0.105, 0.15, 0, 0, 8, 6);
  addEllipsoid(b, jersey, COL.packStrap, 0.133, 0.32, -0.07, 0.024, 0.08, 0.022, 0.1, 0, 0, 8, 6);
  addEllipsoid(b, jersey, COL.packStrap, -0.133, 0.32, -0.07, 0.024, 0.08, 0.022, 0.1, 0, 0, 8, 6);
  // Sternum strap hugging the chest + quick-release buckle and metal pull tab.
  addTube(
    b,
    jersey,
    COL.packStrap,
    [
      [-0.13, 0.335, -0.062],
      [-0.07, 0.338, -0.088],
      [0, 0.34, -0.108],
      [0.07, 0.338, -0.088],
      [0.13, 0.335, -0.062],
    ],
    0.0075,
    12,
    5,
  );
  addEllipsoid(b, jersey, COL.packBuckle, 0, 0.34, -0.114, 0.022, 0.018, 0.012, 0, 0, 0, 10, 6);
  addEllipsoid(b, jersey, COL.packBuckleMetal, 0, 0.34, -0.125, 0.011, 0.008, 0.005, 0, 0, 0, 8, 5);

  b.build(parent, 'cyclist-torso', ctx.geometries);
}

/** Neck, head, hair, matte-white ventilated helmet with sky stripe + reflective strip. */
function buildHead(ctx: BuildContext, parent: THREE.Group): void {
  const { rider } = ctx.mats;
  const b = new GeometryBucket();

  // Neck + head + ears + nose hint.
  addRod(b, rider, COL.skin, 0, -0.01, 0.006, 0, 0.085, 0, 0.052, 0.048, 10);
  addEllipsoid(b, rider, COL.skin, 0, 0.18, -0.015, 0.09, 0.108, 0.102, 0, 0, 0, 16, 12);
  addEllipsoid(b, rider, COL.skin, 0.088, 0.175, -0.004, 0.018, 0.03, 0.022, 0, 0, 0, 8, 6);
  addEllipsoid(b, rider, COL.skin, -0.088, 0.175, -0.004, 0.018, 0.03, 0.022, 0, 0, 0, 8, 6);
  addEllipsoid(b, rider, COL.skin, 0, 0.162, -0.114, 0.018, 0.026, 0.02, 0, 0, 0, 8, 6);

  // Dark-brown hair: upper crown under the helmet, nape contour and sideburns.
  addEllipsoid(b, rider, COL.hair, 0, 0.165, 0.04, 0.091, 0.09, 0.08, 0, 0, 0, 16, 10);
  addEllipsoid(b, rider, COL.hair, 0, 0.128, 0.068, 0.075, 0.06, 0.056, 0, 0, 0, 12, 8);
  addEllipsoid(b, rider, COL.hairDark, 0, 0.095, 0.07, 0.052, 0.035, 0.036, 0, 0, 0, 10, 7);
  addEllipsoid(b, rider, COL.hair, 0.087, 0.152, 0.014, 0.016, 0.04, 0.045, 0, 0, 0, 8, 6);
  addEllipsoid(b, rider, COL.hair, -0.087, 0.152, 0.014, 0.016, 0.04, 0.045, 0, 0, 0, 8, 6);

  // Matte-white helmet shell + rear aero tail + sky-blue center stripe.
  addEllipsoid(b, rider, COL.helmet, 0, 0.215, -0.005, 0.116, 0.09, 0.135, 0, 0, 0, 18, 12);
  addEllipsoid(b, rider, COL.helmet, 0, 0.195, 0.1, 0.072, 0.052, 0.075, 0, 0, 0, 12, 8);
  addEllipsoid(b, rider, COL.helmetStripe, 0, 0.222, -0.005, 0.024, 0.086, 0.139, 0, 0, 0, 12, 9);

  // Dark ventilation slots poking through the shell top.
  for (const side of [-1, 1]) {
    addEllipsoid(b, rider, COL.vent, side * 0.05, 0.29, -0.055, 0.014, 0.012, 0.05, 0, 0, 0, 8, 5);
    addEllipsoid(b, rider, COL.vent, side * 0.05, 0.29, 0.03, 0.016, 0.013, 0.046, 0, 0, 0, 8, 5);
    addEllipsoid(b, rider, COL.vent, side * 0.085, 0.272, 0.005, 0.012, 0.011, 0.044, 0, 0, 0, 8, 5);
  }
  // Crisp dark aero rear exhaust vents across the helmet tail + rear-facing slots.
  addEllipsoid(b, rider, COL.vent, 0, 0.238, 0.148, 0.013, 0.011, 0.032, 0.35, 0, 0, 8, 5);
  addEllipsoid(b, rider, COL.vent, 0.042, 0.226, 0.142, 0.011, 0.01, 0.03, 0.35, 0, 0, 8, 5);
  addEllipsoid(b, rider, COL.vent, -0.042, 0.226, 0.142, 0.011, 0.01, 0.03, 0.35, 0, 0, 8, 5);
  addEllipsoid(b, rider, COL.vent, 0.044, 0.194, 0.164, 0.011, 0.018, 0.011, 0.2, 0, 0, 8, 5);
  addEllipsoid(b, rider, COL.vent, -0.044, 0.194, 0.164, 0.011, 0.018, 0.011, 0.2, 0, 0, 8, 5);

  // Slim rear reflective strip across the helmet tail.
  addEllipsoid(b, rider, COL.reflective, 0, 0.222, 0.166, 0.026, 0.01, 0.01, 0, 0, 0, 10, 6);

  // Black occipital fit-dial cradle + adjustment dial knob under the helmet tail.
  addEllipsoid(b, rider, COL.hairCradle, 0, 0.137, 0.104, 0.062, 0.024, 0.036, 0.25, 0, 0, 10, 7);
  addEllipsoid(b, rider, COL.hairCradle, 0, 0.125, 0.128, 0.021, 0.021, 0.014, 0, 0, 0, 10, 7);
  addEllipsoid(b, rider, COL.packReflective, 0, 0.125, 0.14, 0.008, 0.008, 0.005, 0, 0, 0, 6, 5);

  // Sculpted longitudinal air-channel ribs flanking the center stripe (subtle
  // raised slate-white crests hugging the shell crown and tail).
  for (const side of [-1, 1]) {
    addEllipsoid(b, rider, COL.helmetRib, side * 0.042, 0.296, -0.01, 0.013, 0.012, 0.058, 0, 0, 0, 10, 7);
    addEllipsoid(b, rider, COL.helmetRib, side * 0.078, 0.279, -0.005, 0.011, 0.011, 0.045, 0, 0, 0, 8, 6);
    addEllipsoid(b, rider, COL.helmetRib, side * 0.036, 0.283, 0.062, 0.012, 0.011, 0.05, 0.35, 0, 0, 8, 6);
  }
  // Contrast dark-slate aerodynamic visor lip + light trim ridge at the front.
  addEllipsoid(b, rider, COL.helmetVisor, 0, 0.216, -0.134, 0.103, 0.015, 0.042, -0.18, 0, 0, 12, 6);
  addEllipsoid(b, rider, COL.helmetRib, 0, 0.226, -0.116, 0.092, 0.01, 0.022, -0.15, 0, 0, 10, 5);
  // Chinstrap hints: dark Y-straps from the helmet rim to jaw splitters and a
  // chin buckle below the chin (hugging outside the cheek / jawline).
  for (const side of [-1, 1]) {
    addRod(b, rider, COL.packSeam, side * 0.086, 0.163, -0.05, side * 0.078, 0.12, -0.046, 0.0052, 0.0048, 5);
    addRod(b, rider, COL.packSeam, side * 0.086, 0.163, 0.026, side * 0.078, 0.12, -0.046, 0.0052, 0.0048, 5);
    addEllipsoid(b, rider, COL.packSeam, side * 0.079, 0.118, -0.045, 0.008, 0.011, 0.01, 0, 0, 0, 6, 5);
    addRod(b, rider, COL.packSeam, side * 0.078, 0.12, -0.046, side * 0.048, 0.078, -0.04, 0.0048, 0.0042, 5);
    addRod(b, rider, COL.packSeam, side * 0.048, 0.078, -0.04, 0, 0.068, -0.056, 0.0044, 0.004, 5);
  }
  addEllipsoid(b, rider, COL.packBuckle, 0, 0.068, -0.058, 0.011, 0.009, 0.008, 0, 0, 0, 8, 5);

  b.build(parent, 'cyclist-head', ctx.geometries);
}

/** Single rigid bent arm (origin = shoulder, extends along local -Y to the hand). */
function buildArm(ctx: BuildContext, parent: THREE.Group, side: number): void {
  const { rider } = ctx.mats;
  const b = new GeometryBucket();

  // Soft sky-blue short sleeve + shoulder cap + crisp ivory sleeve cuff band.
  addEllipsoid(b, rider, COL.jerseySky, 0, -0.015, 0, 0.064, 0.085, 0.064, 0, 0, 0, 12, 9);
  addRod(b, rider, COL.jerseySky, 0, -0.05, 0, 0, -0.152, 0, 0.058, 0.052, 10);
  addRod(b, rider, COL.jerseyIvory, 0, -0.146, 0, 0, -0.168, 0, 0.056, 0.054, 10);
  // Bare upper arm, elbow, forearm with a slight forward bend, hand.
  addRod(b, rider, COL.skin, 0, -0.14, 0, 0, -0.258, 0, 0.05, 0.043, 9);
  addEllipsoid(b, rider, COL.skin, 0, -0.264, -0.004, 0.045, 0.046, 0.047, 0, 0, 0, 9, 7);
  addRod(b, rider, COL.skin, 0, -0.264, -0.004, 0, -0.412, -0.026, 0.043, 0.034, 9);
  addEllipsoid(b, rider, COL.skin, 0, -0.442, -0.03, 0.036, 0.05, 0.045, 0, 0, 0, 10, 7);
  // Fingerless cycling gloves: dark glove back/palm, wrist cuff, thumb wrap
  // and sky-blue knuckle pad — the lower 2 cm of fingers stay bare skin.
  addEllipsoid(b, rider, COL.glove, 0, -0.432, -0.03, 0.041, 0.04, 0.051, 0, 0, 0, 10, 7);
  addRod(b, rider, COL.glove, 0, -0.396, -0.018, 0, -0.42, -0.024, 0.036, 0.042, 10);
  addEllipsoid(b, rider, COL.glove, side * -0.022, -0.43, -0.046, 0.018, 0.022, 0.022, 0, 0, 0, 7, 5);
  addEllipsoid(b, rider, COL.skin, side * -0.024, -0.448, -0.058, 0.014, 0.024, 0.018, 0, 0, 0, 7, 5);
  addEllipsoid(b, rider, COL.glovePad, 0, -0.44, -0.079, 0.022, 0.016, 0.011, 0, 0, 0, 8, 5);

  b.build(parent, side > 0 ? 'cyclist-arm-right' : 'cyclist-arm-left', ctx.geometries);
}

/** Thigh: shorts hem + hip fill ball + bare thigh from hip (origin) to knee (-Y). */
function buildThigh(ctx: BuildContext, parent: THREE.Group, side: number): void {
  const { rider } = ctx.mats;
  const b = new GeometryBucket();

  addEllipsoid(b, rider, COL.shorts, 0, -0.005, 0, 0.088, 0.085, 0.095, 0, 0, 0, 12, 9);
  addRod(b, rider, COL.shorts, 0, -0.01, 0, 0, -0.185, 0, 0.086, 0.077, 12);
  addRod(b, rider, COL.skin, 0, -0.17, 0, 0, -THIGH_LEN, 0, 0.068, 0.058, 10);
  addEllipsoid(b, rider, COL.skin, 0, -0.3, 0, 0.062, 0.12, 0.066, 0, 0, 0, 10, 8);

  b.build(parent, side > 0 ? 'cyclist-thigh-right' : 'cyclist-thigh-left', ctx.geometries);
}

/** Calf: knee ball, calf muscle, shin taper and ankle from knee (origin) to -CALF_LEN. */
function buildCalf(ctx: BuildContext, parent: THREE.Group, side: number): void {
  const { rider } = ctx.mats;
  const b = new GeometryBucket();

  addEllipsoid(b, rider, COL.skin, 0, -0.005, 0, 0.057, 0.062, 0.06, 0, 0, 0, 10, 8);
  addEllipsoid(b, rider, COL.skin, 0, -0.145, 0.012, 0.053, 0.115, 0.062, 0, 0, 0, 10, 8);
  addRod(b, rider, COL.skin, 0, -0.08, 0, 0, -0.385, 0, 0.05, 0.034, 9);
  addEllipsoid(b, rider, COL.skin, 0, -0.392, 0, 0.036, 0.042, 0.04, 0, 0, 0, 8, 6);

  b.build(parent, side > 0 ? 'cyclist-calf-right' : 'cyclist-calf-left', ctx.geometries);
}

/* ------------------------------------------------------------------ */
/* Rig                                                                 */
/* ------------------------------------------------------------------ */

class CyclistThirdPersonRig implements CyclistThirdPerson {
  readonly group = new THREE.Group();

  private readonly leanPivot = new THREE.Group();
  private readonly frameGroup = new THREE.Group();
  private readonly rearWheelPivot = new THREE.Group();
  private readonly steerPivot = new THREE.Group();
  private readonly steerContent = new THREE.Group();
  private readonly frontWheelPivot = new THREE.Group();
  private readonly crankPivot = new THREE.Group();
  private readonly pedalRightPivot = new THREE.Group();
  private readonly pedalLeftPivot = new THREE.Group();
  private readonly torsoPivot = new THREE.Group();
  private readonly headPivot = new THREE.Group();
  private readonly armLeft = new THREE.Group();
  private readonly armRight = new THREE.Group();
  private readonly thighLeft = new THREE.Group();
  private readonly thighRight = new THREE.Group();
  private readonly calfLeft = new THREE.Group();
  private readonly calfRight = new THREE.Group();

  private readonly vehicleMat: THREE.MeshStandardMaterial;
  private readonly softMat: THREE.MeshStandardMaterial;
  private readonly riderMat: THREE.MeshStandardMaterial;
  private readonly jerseyMat: THREE.MeshStandardMaterial;
  private readonly tireMat: THREE.MeshStandardMaterial;
  private readonly headlampMat: THREE.MeshStandardMaterial;
  private readonly taillightMat: THREE.MeshStandardMaterial;
  private readonly contactAoMesh: THREE.Mesh;
  private readonly contactAoMat: THREE.MeshBasicMaterial;
  private readonly castShadowMesh: THREE.Mesh;
  private readonly castShadowMat: THREE.MeshBasicMaterial;
  private readonly castShadowPosAttr: THREE.BufferAttribute;
  private readonly materials: THREE.MeshStandardMaterial[] = [];
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly textures: THREE.Texture[] = [];

  // Steering quaternions (Q maps local +Y onto the inclined steering axis).
  private readonly steerBaseQuat = new THREE.Quaternion();
  private readonly steerStepQuat = new THREE.Quaternion();
  private readonly steerInvQuat = new THREE.Quaternion();

  // Handlebar grip offsets in steer-space (relative to the steering pivot,
  // inverse-rotated by Q), indexed 0 = left, 1 = right.
  private readonly gripSteerX = [0, 0];
  private readonly gripSteerY = [0, 0];
  private readonly gripSteerZ = [0, 0];

  // Zero-allocation scratch objects.
  private readonly armDirScratch = new THREE.Vector3();
  private readonly armQuatScratch = new THREE.Quaternion();
  private readonly sunDirScratch = new THREE.Vector3();

  // Runtime state.
  private wheelAngle = 0;
  private sprintBlend = 0;
  private brakeBlend = 0;
  private lightLevel = 0;
  private presetLight = 0;
  private timeOfDayPreset: CyclistTimeOfDay = 'afternoon';
  private contactAoBaseOpacity = CONTACT_OPACITY_AFTERNOON;
  private castShadowBaseOpacity = CAST_OPACITY_AFTERNOON;
  private frameInit = false;
  private lightInit = false;

  constructor() {
    this.group.name = 'CyclistThirdPerson';
    this.group.rotation.order = 'YXZ';

    const detailTextures = createDetailTextures();
    this.textures.push(
      detailTextures.tireAlbedo,
      detailTextures.tireData,
      detailTextures.jerseyAlbedo,
      detailTextures.jerseyData,
    );
    const created = createMaterials(detailTextures);
    this.vehicleMat = created.mats.vehicle;
    this.softMat = created.mats.soft;
    this.riderMat = created.mats.rider;
    this.jerseyMat = created.mats.jersey;
    this.tireMat = created.mats.tire;
    this.headlampMat = created.mats.headlamp;
    this.taillightMat = created.mats.taillight;
    this.materials.push(...created.list);

    /* ------------------------- pivot hierarchy ------------------------- */

    this.leanPivot.name = 'cyclist-lean';
    this.group.add(this.leanPivot);

    this.frameGroup.name = 'cyclist-frame-group';
    this.leanPivot.add(this.frameGroup);

    this.rearWheelPivot.name = 'cyclist-rear-wheel';
    this.rearWheelPivot.position.set(0, WHEEL_RADIUS, REAR_AXLE_Z);
    this.leanPivot.add(this.rearWheelPivot);

    // Inclined steering axis through the head-tube midpoint.
    this.steerBaseQuat.setFromAxisAngle(X_AXIS, HEAD_TILT);
    this.steerInvQuat.setFromAxisAngle(X_AXIS, -HEAD_TILT);
    this.steerPivot.name = 'cyclist-steer-pivot';
    this.steerPivot.position.set(STEER_PIVOT_X, STEER_PIVOT_Y, STEER_PIVOT_Z);
    this.steerPivot.quaternion.copy(this.steerBaseQuat);
    this.leanPivot.add(this.steerPivot);

    // Content frame counter-transformed so all steering geometry can be
    // authored directly in bike-local coordinates.
    this.steerContent.name = 'cyclist-steer-content';
    this.steerContent.quaternion.copy(this.steerInvQuat);
    this.steerContent.position
      .set(-STEER_PIVOT_X, -STEER_PIVOT_Y, -STEER_PIVOT_Z)
      .applyQuaternion(this.steerInvQuat);
    this.steerPivot.add(this.steerContent);

    this.frontWheelPivot.name = 'cyclist-front-wheel';
    this.frontWheelPivot.position.set(0, WHEEL_RADIUS, FRONT_AXLE_Z);
    this.steerContent.add(this.frontWheelPivot);

    // Crankset + counter-rotating horizontal pedal pivots.
    this.crankPivot.name = 'cyclist-crank-pivot';
    this.crankPivot.position.set(0, BB_Y, BB_Z);
    this.leanPivot.add(this.crankPivot);
    const crankC = Math.cos(CRANK_BASE_ANGLE);
    const crankS = Math.sin(CRANK_BASE_ANGLE);
    this.pedalRightPivot.name = 'cyclist-pedal-right';
    this.pedalRightPivot.position.set(PEDAL_X, CRANK_LEN * crankC, CRANK_LEN * crankS);
    this.pedalLeftPivot.name = 'cyclist-pedal-left';
    this.pedalLeftPivot.position.set(-PEDAL_X, -CRANK_LEN * crankC, -CRANK_LEN * crankS);
    this.crankPivot.add(this.pedalRightPivot, this.pedalLeftPivot);

    // Rider rig.
    this.torsoPivot.name = 'cyclist-torso-pivot';
    this.torsoPivot.position.set(0, HIP_Y, HIP_Z);
    this.leanPivot.add(this.torsoPivot);

    this.headPivot.name = 'cyclist-head-pivot';
    this.headPivot.position.set(0, HEAD_PIVOT_LOCAL_Y, HEAD_PIVOT_LOCAL_Z);
    this.torsoPivot.add(this.headPivot);

    this.armLeft.name = 'cyclist-arm-left';
    this.armRight.name = 'cyclist-arm-right';
    this.leanPivot.add(this.armLeft, this.armRight);

    for (const side of [-1, 1]) {
      const thigh = side > 0 ? this.thighRight : this.thighLeft;
      const calf = side > 0 ? this.calfRight : this.calfLeft;
      thigh.name = side > 0 ? 'cyclist-thigh-right' : 'cyclist-thigh-left';
      calf.name = side > 0 ? 'cyclist-calf-right' : 'cyclist-calf-left';
      thigh.position.set(side * HIP_SOCKET_X, HIP_Y, HIP_Z);
      calf.position.set(0, -THIGH_LEN, 0);
      thigh.add(calf);
      this.leanPivot.add(thigh);
    }

    // Precompute handlebar grip positions in steer space (zero per-frame alloc).
    for (let idx = 0; idx < 2; idx++) {
      const side = idx === 0 ? -1 : 1;
      const relX = side * GRIP_X - STEER_PIVOT_X;
      const relY = GRIP_Y - STEER_PIVOT_Y;
      const relZ = GRIP_Z - STEER_PIVOT_Z;
      this.gripSteerX[idx] = relX;
      this.gripSteerY[idx] = relY * COS_H + relZ * SIN_H;
      this.gripSteerZ[idx] = -relY * SIN_H + relZ * COS_H;
    }

    /* --------------------------- geometry ---------------------------- */

    const ctx: BuildContext = { mats: created.mats, geometries: this.geometries };

    buildFrame(ctx, this.frameGroup);
    buildWheelMesh(this.rearWheelPivot, 'cyclist-rear-wheel-rim', ctx, true);
    buildSteering(ctx, this.steerContent);
    buildWheelMesh(this.frontWheelPivot, 'cyclist-front-wheel-rim', ctx, false);
    buildCrank(ctx, this.crankPivot);
    buildPedalAndShoe(ctx, this.pedalRightPivot, 1);
    buildPedalAndShoe(ctx, this.pedalLeftPivot, -1);

    buildTorso(ctx, this.torsoPivot);
    buildHead(ctx, this.headPivot);
    buildArm(ctx, this.armLeft, -1);
    buildArm(ctx, this.armRight, 1);
    buildThigh(ctx, this.thighLeft, -1);
    buildThigh(ctx, this.thighRight, 1);
    buildCalf(ctx, this.calfLeft, -1);
    buildCalf(ctx, this.calfRight, 1);

    // Two-layer grounded shadow system on the ROOT group (outside leanPivot so
    // both layers stay flat on the road when the bicycle leans in turns):
    //   Layer A — `cyclist-contact-ao`: symmetrical tire / under-frame contact AO.
    //   Layer B — `cyclist-cast-shadow`: dynamic sun-projected silhouette quad.
    const contactAo = createContactAoLayer();
    this.contactAoMesh = contactAo.mesh;
    this.contactAoMat = contactAo.material;
    this.group.add(this.contactAoMesh);
    this.geometries.push(contactAo.geometry);
    this.textures.push(contactAo.texture);

    const castShadow = createCastShadowLayer();
    this.castShadowMesh = castShadow.mesh;
    this.castShadowMat = castShadow.material;
    this.castShadowPosAttr = castShadow.positionAttr;
    this.group.add(this.castShadowMesh);
    this.geometries.push(castShadow.geometry);
    this.textures.push(castShadow.texture);

    // Establish a valid assembled pose before the first update().
    this.setTimeOfDay('afternoon');
    this.update(0, {
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      steerAngle: 0,
      leanAngle: 0,
      speed: 0,
      pedalPhase: 0,
    });
  }

  /* ----------------------------- pose ------------------------------ */

  update(dt: number, pose: CyclistThirdPersonPose): void {
    const d = dt > 0 ? Math.min(dt, 0.05) : 0;

    const px = Number.isFinite(pose.x) ? pose.x : 0;
    const py = Number.isFinite(pose.y) ? pose.y : 0;
    const pz = Number.isFinite(pose.z) ? pose.z : 0;
    const yaw = Number.isFinite(pose.yaw) ? pose.yaw : 0;
    const pitch = pose.pitch !== undefined && Number.isFinite(pose.pitch) ? pose.pitch : 0;
    const steerRaw = Number.isFinite(pose.steerAngle) ? pose.steerAngle : 0;
    const leanRaw = Number.isFinite(pose.leanAngle) ? pose.leanAngle : 0;
    const speed = Number.isFinite(pose.speed) ? pose.speed : 0;
    const phase = Number.isFinite(pose.pedalPhase) ? pose.pedalPhase : 0;
    const bump = pose.curbBump !== undefined && Number.isFinite(pose.curbBump) ? pose.curbBump : 0;
    let brakeTarget = 0;
    if (typeof pose.isBraking === 'number') {
      brakeTarget = Number.isFinite(pose.isBraking) ? clamp(pose.isBraking, 0, 1) : 0;
    } else if (pose.isBraking) {
      brakeTarget = 1;
    }
    const sprintTarget = pose.isSprinting ? 1 : 0;

    // 1. Root placement + lean. Origin = ground contact under the wheelbase.
    this.group.position.set(px, py + bump * 0.35, pz);
    this.group.rotation.x = pitch;
    this.group.rotation.y = yaw;
    this.leanPivot.rotation.z = clamp(leanRaw, -0.65, 0.65);

    // Keep both ground-shadow layers pinned to the road surface while curbBump
    // lifts the frame (contact AO at +0.030 m, cast shadow at +0.027 m),
    // attenuating slightly at bump peaks.
    const bumpOffset = bump * 0.35;
    const bumpFade = 1 - Math.min(0.25, Math.abs(bump) * 1.5);
    this.contactAoMesh.position.y = CONTACT_AO_Y - bumpOffset;
    this.contactAoMat.opacity = this.contactAoBaseOpacity * bumpFade;
    this.castShadowMesh.position.y = CAST_SHADOW_Y - bumpOffset;
    this.castShadowMat.opacity = this.castShadowBaseOpacity * bumpFade;
    // Shear the cast-shadow quad along the live world sun direction (bike-local).
    this.updateCastShadowQuad(yaw);

    // 2. Smoothed sprint / brake envelopes (snap on first frame).
    if (!this.frameInit) {
      this.sprintBlend = sprintTarget;
      this.brakeBlend = brakeTarget;
      this.frameInit = true;
    } else if (d > 0) {
      this.sprintBlend += (sprintTarget - this.sprintBlend) * (1 - Math.exp(-7 * d));
      if (Math.abs(sprintTarget - this.sprintBlend) < 1e-4) this.sprintBlend = sprintTarget;
      this.brakeBlend += (brakeTarget - this.brakeBlend) * (1 - Math.exp(-12 * d));
      if (Math.abs(brakeTarget - this.brakeBlend) < 1e-4) this.brakeBlend = brakeTarget;
    } else {
      // Zero-dt calls (audit snapshots / teleports) apply the pose flags exactly.
      this.sprintBlend = sprintTarget;
      this.brakeBlend = brakeTarget;
    }
    const sprint = this.sprintBlend;

    // 3. Spinning wheels: rolling forward along -Z moves the top toward -Z.
    this.wheelAngle -= (speed / WHEEL_RADIUS) * d;
    while (this.wheelAngle > Math.PI) this.wheelAngle -= Math.PI * 2;
    while (this.wheelAngle < -Math.PI) this.wheelAngle += Math.PI * 2;
    this.rearWheelPivot.rotation.x = this.wheelAngle;
    this.frontWheelPivot.rotation.x = this.wheelAngle;

    // 4. Crankset + counter-rotating horizontal pedals.
    this.crankPivot.rotation.x = -phase;
    this.pedalRightPivot.rotation.x = phase;
    this.pedalLeftPivot.rotation.x = phase;

    // 5. Inclined steering pivot: quat = Q * R_y(steerVisual).
    const steerVis = clamp(steerRaw, -0.62, 0.62);
    this.steerStepQuat.setFromAxisAngle(UP, steerVis);
    this.steerPivot.quaternion.copy(this.steerBaseQuat).multiply(this.steerStepQuat);

    // 6. Torso, hips and head (sprint rises out of the saddle + cadence sway).
    const pedalSin = Math.sin(phase);
    const swayX = pedalSin * 0.014 * sprint;
    const hipY = HIP_Y + HIP_SPRINT_LIFT * sprint + 0.006 * Math.sin(phase * 2) * sprint;
    const hipZ = HIP_Z - HIP_SPRINT_FORWARD * sprint;
    const torsoPitch = -(TORSO_BASE_PITCH + TORSO_SPRINT_PITCH * sprint + TORSO_BRAKE_PITCH * this.brakeBlend);
    const torsoRoll = pedalSin * 0.055 * sprint;
    const torsoTwist = pedalSin * 0.035 * sprint;

    this.torsoPivot.position.set(swayX, hipY, hipZ);
    this.torsoPivot.rotation.x = torsoPitch;
    this.torsoPivot.rotation.y = torsoTwist;
    this.torsoPivot.rotation.z = torsoRoll;

    this.headPivot.rotation.x = -torsoPitch * 0.85 - 0.02;
    this.headPivot.rotation.y = steerVis * 0.22;
    this.headPivot.rotation.z = -torsoRoll * 0.65;

    // 7. Arms aim from the shoulders onto the steered handlebar grips.
    const cosP = Math.cos(torsoPitch);
    const sinP = Math.sin(torsoPitch);
    const shOffY = SHOULDER_LOCAL_Y * cosP - SHOULDER_LOCAL_Z * sinP;
    const shOffZ = SHOULDER_LOCAL_Y * sinP + SHOULDER_LOCAL_Z * cosP;
    const shBaseY = hipY + shOffY;
    const shBaseZ = hipZ + shOffZ;
    const rollShiftX = -SHOULDER_LOCAL_Y * Math.sin(torsoRoll);

    const cosSteer = Math.cos(steerVis);
    const sinSteer = Math.sin(steerVis);

    // Right grip (index 1): steer-space -> rotate about Y -> Q -> pivot.
    let gsx = this.gripSteerX[1];
    let gsy = this.gripSteerY[1];
    let gsz = this.gripSteerZ[1];
    let rx = gsx * cosSteer + gsz * sinSteer;
    let rz = -gsx * sinSteer + gsz * cosSteer;
    const gripRX = STEER_PIVOT_X + rx;
    const gripRY = STEER_PIVOT_Y + gsy * COS_H - rz * SIN_H;
    const gripRZ = STEER_PIVOT_Z + gsy * SIN_H + rz * COS_H;
    this.aimArm(
      this.armRight,
      swayX + rollShiftX + SHOULDER_LOCAL_X,
      shBaseY,
      shBaseZ,
      gripRX,
      gripRY,
      gripRZ,
    );

    // Left grip (index 0).
    gsx = this.gripSteerX[0];
    gsy = this.gripSteerY[0];
    gsz = this.gripSteerZ[0];
    rx = gsx * cosSteer + gsz * sinSteer;
    rz = -gsx * sinSteer + gsz * cosSteer;
    const gripLX = STEER_PIVOT_X + rx;
    const gripLY = STEER_PIVOT_Y + gsy * COS_H - rz * SIN_H;
    const gripLZ = STEER_PIVOT_Z + gsy * SIN_H + rz * COS_H;
    this.aimArm(
      this.armLeft,
      swayX + rollShiftX - SHOULDER_LOCAL_X,
      shBaseY,
      shBaseZ,
      gripLX,
      gripLY,
      gripLZ,
    );

    // 8. Legs: exact 2-bone analytical IK planted on the current pedals.
    const crankPhase = CRANK_BASE_ANGLE - phase;
    const crankC = Math.cos(crankPhase);
    const crankS = Math.sin(crankPhase);
    const pedalRY = BB_Y + CRANK_LEN * crankC;
    const pedalRZ = BB_Z + CRANK_LEN * crankS;
    const pedalLY = BB_Y - CRANK_LEN * crankC;
    const pedalLZ = BB_Z - CRANK_LEN * crankS;

    this.solveLeg(
      this.thighRight,
      this.calfRight,
      HIP_SOCKET_X + swayX,
      hipY,
      hipZ,
      pedalRY + ANKLE_UP,
      pedalRZ + ANKLE_BACK,
    );
    this.solveLeg(
      this.thighLeft,
      this.calfLeft,
      -HIP_SOCKET_X + swayX,
      hipY,
      hipZ,
      pedalLY + ANKLE_UP,
      pedalLZ + ANKLE_BACK,
    );

    // 9. Dusk / brake LED emissives.
    let lightTarget: number;
    if (pose.headlight !== undefined && Number.isFinite(pose.headlight)) {
      lightTarget = clamp01(pose.headlight);
    } else {
      lightTarget = this.presetLight;
    }
    if (!this.lightInit || Math.abs(lightTarget - this.lightLevel) > 0.4) {
      this.lightLevel = lightTarget;
      this.lightInit = true;
    } else if (d > 0) {
      this.lightLevel += (lightTarget - this.lightLevel) * (1 - Math.exp(-9 * d));
    }
    this.applyLightState();
  }

  /**
   * Resolve the world-space direction toward the sun (zero allocations). Scans
   * the scene root for the brightest DirectionalLight (`normalize(position -
   * target)`); falls back to clean preset sun directions when no lit sun is
   * present or at dusk (intensity < 0.35, where the streetlamps take over).
   */
  private resolveSunDirection(out: THREE.Vector3): void {
    let root: THREE.Object3D | null = this.group.parent;
    while (root && root.parent) root = root.parent;
    let bestIntensity = -1;
    let found = false;
    if (root) {
      const children = root.children;
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        if ((child as THREE.DirectionalLight).isDirectionalLight) {
          const light = child as THREE.DirectionalLight;
          if (light.intensity > bestIntensity) {
            bestIntensity = light.intensity;
            out.subVectors(light.position, light.target.position);
            found = true;
          }
        }
      }
    }
    if (found && bestIntensity >= 0.35 && out.lengthSq() > 1e-8) {
      out.normalize();
      return;
    }
    const preset = this.timeOfDayPreset;
    if (preset === 'dusk') out.copy(SUN_DIR_DUSK);
    else if (preset === 'golden') out.copy(SUN_DIR_GOLDEN);
    else out.copy(SUN_DIR_AFTERNOON);
  }

  /**
   * Shear the 4-vertex cast-shadow quad along the sun direction rotated into
   * bike-local space by R_y(-yaw). Planar ground projection per metre of height:
   *   bx = h * skewX,  bz = z + h * skewZ.
   * Throw length is clamped to [1.15, 2.25] m per metre of height, and a minimum
   * lateral skew of 0.52 keeps the silhouette readable when riding with or
   * against the sun. Zero heap allocations.
   */
  private updateCastShadowQuad(yaw: number): void {
    const sun = this.sunDirScratch;
    this.resolveSunDirection(sun);
    const wx = sun.x;
    const wy = sun.y;
    const wz = sun.z;

    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    // Rotate world sun direction into bike-local space by R_y(-yaw).
    const sx = wx * cosY - wz * sinY;
    const sy = wy;
    const sz = wx * sinY + wz * cosY;

    const hLen = Math.sqrt(sx * sx + sz * sz);
    const hLenSafe = hLen > 1e-4 ? hLen : 1e-4;
    const throwScale = clamp(hLen / Math.max(sy, 0.25), 1.15, 2.38);
    let skewX = -(sx / hLenSafe) * throwScale;
    const skewZ = -(sz / hLenSafe) * throwScale;
    // Minimum lateral visibility guard (never collapse to a thin slit).
    if (Math.abs(skewX) < 0.52) skewX = (skewX < 0 ? -1 : 1) * 0.52;

    const pos = this.castShadowPosAttr.array as Float32Array;
    const xLow = CAST_H_MIN * skewX;
    const zLow = CAST_H_MIN * skewZ;
    const xHigh = CAST_H_MAX * skewX;
    const zHigh = CAST_H_MAX * skewZ;
    // Corner order: (zMin,hMin), (zMax,hMin), (zMin,hMax), (zMax,hMax).
    pos[0] = xLow;
    pos[1] = 0;
    pos[2] = CAST_Z_MIN + zLow;
    pos[3] = xLow;
    pos[4] = 0;
    pos[5] = CAST_Z_MAX + zLow;
    pos[6] = xHigh;
    pos[7] = 0;
    pos[8] = CAST_Z_MIN + zHigh;
    pos[9] = xHigh;
    pos[10] = 0;
    pos[11] = CAST_Z_MAX + zHigh;
    this.castShadowPosAttr.needsUpdate = true;
  }

  /** Aim a rigid arm from its shoulder toward a grip (zero allocations). */
  private aimArm(
    arm: THREE.Group,
    sx: number,
    sy: number,
    sz: number,
    gx: number,
    gy: number,
    gz: number,
  ): void {
    arm.position.set(sx, sy, sz);
    const dir = this.armDirScratch;
    dir.set(gx - sx, gy - sy, gz - sz);
    const lenSq = dir.lengthSq();
    if (lenSq < 1e-8) {
      arm.quaternion.identity();
      arm.scale.setScalar(1);
      return;
    }
    const dist = Math.sqrt(lenSq);
    dir.multiplyScalar(1 / dist);
    this.armQuatScratch.setFromUnitVectors(ARM_AIM_AXIS, dir);
    arm.quaternion.copy(this.armQuatScratch);
    // Uniform scale keeps the palm planted on the grip as steering / sprinting
    // subtly changes the shoulder-to-grip reach (clamped to ±12%).
    arm.scale.setScalar(clamp(dist / ARM_REST_LENGTH, 0.88, 1.12));
  }

  /**
   * Analytical two-bone IK in the sagittal (Y, Z) plane. The distal target is
   * the ankle above the horizontal pedal; the knee always bends forward (-Z).
   * Reach is clamped so knees never invert or pop at full extension.
   */
  private solveLeg(
    thigh: THREE.Group,
    calf: THREE.Group,
    hipX: number,
    hipY: number,
    hipZ: number,
    targetY: number,
    targetZ: number,
  ): void {
    thigh.position.set(hipX, hipY, hipZ);

    const dy = targetY - hipY;
    const dz = targetZ - hipZ;
    const rawD = Math.sqrt(dy * dy + dz * dz);
    let uy = -1;
    let uz = 0;
    let dist = 1e-4;
    if (rawD > 1e-4) {
      const inv = 1 / rawD;
      uy = dy * inv;
      uz = dz * inv;
      dist = rawD;
    }
    const maxD = (THIGH_LEN + CALF_LEN) * 0.997;
    const minD = Math.abs(THIGH_LEN - CALF_LEN) + 0.02;
    if (dist > maxD) dist = maxD;
    else if (dist < minD) dist = minD;

    // Angle at the hip between hip->ankle and hip->knee.
    const cosA = clamp(
      (THIGH_LEN * THIGH_LEN + dist * dist - CALF_LEN * CALF_LEN) / (2 * THIGH_LEN * dist),
      -1,
      1,
    );
    const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));

    // Knee lies forward (-Z) of the hip->ankle line: perpendicular (-uz, uy).
    const kneeY = hipY + uy * (THIGH_LEN * cosA) - uz * (THIGH_LEN * sinA);
    const kneeZ = hipZ + uz * (THIGH_LEN * cosA) + uy * (THIGH_LEN * sinA);
    const ankleY = hipY + uy * dist;
    const ankleZ = hipZ + uz * dist;

    // Rotation about +X maps (0, -1, 0) onto a YZ-plane direction (dy, dz) at
    // angle atan2(-dz, -dy).
    const thighAngle = Math.atan2(-(kneeZ - hipZ), -(kneeY - hipY));
    const calfAngle = Math.atan2(-(ankleZ - kneeZ), -(ankleY - kneeY));
    thigh.rotation.x = thighAngle;
    calf.rotation.x = calfAngle - thighAngle;
  }

  private applyLightState(): void {
    const light = this.lightLevel;
    const brake = this.brakeBlend;
    this.headlampMat.emissiveIntensity = 0.3 + light * 2.3;
    this.taillightMat.emissiveIntensity = 0.5 + light * 2.1 + brake * 1.2;
  }

  /* -------------------------- public API --------------------------- */

  setTimeOfDay(preset: CyclistTimeOfDay | null): void {
    const envScale = preset === 'dusk' ? 0.24 : preset === 'golden' ? 0.68 : 1.0;
    this.vehicleMat.envMapIntensity = ENV_VEHICLE * envScale;
    this.softMat.envMapIntensity = ENV_SOFT * envScale;
    this.riderMat.envMapIntensity = ENV_RIDER * envScale;
    this.jerseyMat.envMapIntensity = ENV_JERSEY * envScale;
    this.tireMat.envMapIntensity = ENV_TIRE * envScale;
    this.presetLight = preset === 'dusk' ? 1 : preset === 'golden' ? 0.25 : 0;
    this.timeOfDayPreset = preset ?? 'afternoon';
    this.contactAoBaseOpacity =
      preset === 'dusk'
        ? CONTACT_OPACITY_DUSK
        : preset === 'golden'
          ? CONTACT_OPACITY_GOLDEN
          : CONTACT_OPACITY_AFTERNOON;
    this.contactAoMat.opacity = this.contactAoBaseOpacity;
    this.castShadowBaseOpacity =
      preset === 'dusk'
        ? CAST_OPACITY_DUSK
        : preset === 'golden'
          ? CAST_OPACITY_GOLDEN
          : CAST_OPACITY_AFTERNOON;
    this.castShadowMat.opacity = this.castShadowBaseOpacity;
    this.lightLevel = this.presetLight;
    this.lightInit = true;
    this.applyLightState();
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  dispose(): void {
    for (const geom of this.geometries) geom.dispose();
    this.geometries.length = 0;
    for (const tex of this.textures) tex.dispose();
    this.textures.length = 0;
    for (const material of this.materials) material.dispose();
    this.materials.length = 0;
    this.contactAoMat.dispose();
    this.castShadowMat.dispose();
    this.group.removeFromParent();
    this.group.clear();
  }
}

export function createCyclistThirdPerson(): CyclistThirdPerson {
  return new CyclistThirdPersonRig();
}
