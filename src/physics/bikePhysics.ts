/**
 * Fixed-step 2.5D analytic bicycle physics for Bike Around Yutai.
 *
 * Coordinate convention: Three.js right-handed Local ENU, metres.
 *   +X = East, +Y = Up, -Z = North.
 *   yaw = 0 faces North (-Z); positive yaw turns left (counter-clockwise around +Y).
 *   forward = (-sin(yaw), 0, -cos(yaw)); right = (cos(yaw), 0, -sin(yaw)).
 *
 * Model overview:
 *   - Fixed 120 Hz solver (`FIXED_DT = 1/120`) with an accumulator in `update()`.
 *   - Speed-adaptive steering: max front-wheel angle eases from 32° at walking
 *     pace down to 9° at ~8.5 m/s, then yaw rate follows a bicycle model.
 *   - Pedalling: smooth throttle envelope + subtle zero-mean two-stroke crank
 *     cadence pulse (cycle-averaged torque & terminal speed unchanged).
 *   - Standing sprint: `sprintBlend` eases in/out, adding an out-of-saddle
 *     mid-cadence torque plateau, brisker crank cadence and livelier lean.
 *   - Bridge grade: longitudinal grade sampled across the bike wheelbase at
 *     the front/rear contact patches (soft-clamped against curb steps); scaled
 *     `g * sin(grade)` acts along the heading, so 西支河大桥 climbs trim cruise
 *     speed naturally and descents freewheel with a soft ceiling under 13 m/s.
 *   - Walls & guardrails: rider disc radius 0.45 m, 3-round projection
 *     relaxation over nearby grid cells; tangential velocity is preserved,
 *     heading eases toward the forward wall tangent at oblique grazes, a
 *     low-speed creep scrub settles parallel drift, and a gentle slide floor
 *     keeps pedalling riders gliding past corners/gates.
 *   - Curbs: crossing a 0.15 m curb never blocks; base_y transitions smoothly
 *     through a damped spring and a `curbBump` / `curbImpulse` pulse is emitted
 *     for the handlebar and camera.
 *   - Core boundary: inside the last 25 m, only the outward normal velocity
 *     component is damped while heading is gently deflected along the boundary
 *     edge and low-speed tangential drift is scrubbed; the outer edge remains
 *     a hard stop.
 */

import {
  CURB_HEIGHT,
  DEFAULT_SOFT_MARGIN,
  ElevationField,
  RIDER_RADIUS,
  WALL_SLIDE_ROUNDS,
  resolveCircleCollisions,
  testCurbCrossing,
  type CircleCollisionResult,
  type CurbCrossing,
  type ElevationSample,
  type PhysicsWorldData,
  type RideableBounds,
} from './spatialCollision';

/* ------------------------------------------------------------------ */
/* Tunable physics constants                                           */
/* ------------------------------------------------------------------ */

export const FIXED_DT = 1 / 120;
export const MAX_FRAME_DT = 0.1;
export const MAX_SUBSTEPS = 12;

/** Rider collision disc radius (m). */
export const RIDER_COLLISION_RADIUS = RIDER_RADIUS;
export const RIDER_WHEELBASE = 1.05; // m
export const STEER_YAW_GAIN = 0.85;

/** Speed-adaptive front wheel angle limits. */
export const MAX_STEER_ANGLE = (32 * Math.PI) / 180; // 0.5585 rad
export const MIN_STEER_ANGLE = (9 * Math.PI) / 180; // 0.1571 rad
/** Below this speed steering is fully at 32°. */
export const STEER_LOW_SPEED = 0.6; // m/s
/** At and above this speed steering stays at 9°. */
export const STEER_HIGH_SPEED = 8.5; // m/s
export const STEER_RESPONSE = 12; // 1/s exponential response for steerAngle

/** Longitudinal pedal / drag model. */
export const PEDAL_ACCEL = 2.6; // m/s² at standstill
export const SPRINT_ACCEL = 3.8; // m/s² with Shift
export const CRUISE_SPEED_LIMIT = 8.0; // m/s pedal cut-off (~22–23 km/h terminal)
export const SPRINT_SPEED_LIMIT = 11.5; // m/s pedal cut-off (~30–31 km/h terminal)
export const ROLLING_RESISTANCE = 0.06; // m/s²
export const AERO_DRAG = 0.008; // m/s² per (m/s)²
export const COAST_EXTRA_DRAG = 0.01; // m/s² while coasting
export const BRAKE_DECEL = 4.6; // m/s²
export const REVERSE_ACCEL = 1.8; // m/s²
export const MAX_REVERSE_SPEED = 1.8; // m/s
export const HARD_SPEED_CAP = 13; // m/s safety cap (steep descent)

/** Grade gravity. */
export const GRAVITY = 9.81; // m/s²
export const SLOPE_GRAVITY_FACTOR = 0.45;
export const PITCH_LOOKAHEAD = 1.15; // m (sampled ± lookahead)
export const PITCH_SMOOTHING = 10; // 1/s

/** Vertical smoothing / curb suspension. */
export const BASE_Y_STIFFNESS = 140; // (rad/s)²
export const BASE_Y_DAMPING = 18; // 2ζω → underdamped, soft
export const CURB_BUMP_STIFFNESS = 220;
export const CURB_BUMP_DAMPING = 16;
export const CURB_BUMP_IMPULSE = 0.85; // m/s vertical kick per unit strength
export const CURB_IMPULSE_DECAY = 5; // 1/s
export const CURB_COOLDOWN = 0.22; // s between ground-step triggers

/** Handling feel. */
export const MAX_LEAN_ANGLE = 0.42; // rad (~24°)
export const LEAN_SMOOTHING = 8; // 1/s
export const WHEEL_RADIUS = 0.34; // m
export const CRANK_RATIO = 0.42; // crank rad per wheel rad
export const PEDAL_MIN_CADENCE = 3.2; // rad/s so cranks turn from standstill

/** Core boundary soft damping. */
export const BOUNDARY_SOFT_DECEL = 5.0; // m/s² at full warning
export const BOUNDARY_LINEAR_DAMP = 0.8; // m/s² at full warning (always gentle)

/** Bell state window (s) used by camera / HUD. */
export const BELL_RING_DURATION = 0.9;

/* ------------------------------------------------------------------ */
/* Internal feel / anti-snag tunables (not part of the public API)     */
/* ------------------------------------------------------------------ */

/** Smooth throttle envelope (s): ~96% effort after 0.16 s on press. */
const THROTTLE_RISE_TAU = 0.05;
const THROTTLE_RELEASE_TAU = 0.075;

/** Two-stroke crank cadence pulse amplitude: low-speed launch → cruise. */
const CADENCE_PULSE_AMP_LOW = 0.14;
const CADENCE_PULSE_AMP_HIGH = 0.04;

/** Standing-sprint blend rates (1/s) and out-of-saddle torque shape. */
const SPRINT_ENGAGE_LAMBDA = 10;
const SPRINT_RELEASE_LAMBDA = 7;
const SPRINT_MID_PLATEAU_BOOST = 0.55; // m/s² extra mid-cadence torque
const SPRINT_PLATEAU_START = 2.5; // m/s
const SPRINT_PLATEAU_END = 9.5; // m/s
const SPRINT_PLATEAU_RAMP_IN = 0.6; // m/s shoulder before START
const SPRINT_PLATEAU_RAMP_WIDTH = 1.2; // m/s smoothstep span
const SPRINT_CADENCE_BOOST = 0.25; // +25% minimum crank cadence
const SPRINT_LEAN_RESPONSE_BOOST = 0.35; // +35% lean smoothing rate
const SPRINT_LEAN_ANGLE_BOOST = 0.08; // +8% visual lean target

/** Longitudinal grade gravity + smooth ceiling below HARD_SPEED_CAP. */
const GRADE_GRAVITY_SCALE = 1.5; // +3.1% climb trims cruise ~1.2–1.3 m/s, still >5 m/s
const GRADE_LOOKAHEAD = RIDER_WHEELBASE * 0.5; // m (wheelbase contact patch half-span)
const GRADE_LINEAR_LIMIT = 0.06; // slopes up to 6% pass through untouched
const GRADE_MAX_SLOPE = 0.09; // C1 soft ceiling against curb/ground steps
const GRADE_SMOOTHING = 18; // 1/s low-pass on sampled longitudinal grade
const SOFT_SPEED_CAP_START = 10.5; // m/s progressive downhill/sprint ceiling
const SOFT_SPEED_CAP_GAIN = 1.2; // m/s² barrier strength

/** Wall / railing grazing & rideable boundary slide recovery. */
const WALL_GRAZE_FRICTION = 0.06; // tangential friction per unit inward velocity
const WALL_SLIDE_DOT_MIN = 0.12; // ~7° off tangent: below this no yaw assist needed
const WALL_SLIDE_DOT_MAX = 0.88; // ~62° off tangent: beyond this is a head-on hit
const WALL_SLIDE_YAW_RATE = 3.2; // rad/s max yaw-slide alignment rate
const WALL_SLIDE_MEMORY = 0.2; // s sustained-contact window
const WALL_SLIDE_CREEP_SPEED = 1.4; // m/s slide floor at full throttle
const BOUNDARY_SLIDE_STEER_RATE = 2.6; // rad/s heading deflection along boundary

/** Low-speed parallel wall/boundary creep scrub (damps tangential micro-drift). */
const WALL_CREEP_DAMP_SPEED = 5.0; // m/s: scrub fades to zero at/above this speed
const WALL_CREEP_DAMP_DECEL = 6.5; // m/s² tangential scrub at full wall press
const BOUNDARY_CREEP_DAMP_SPEED = 3.2; // m/s: scrub fades to zero above this
const BOUNDARY_CREEP_DAMP_DECEL = 2.6; // m/s² scrub at full boundary weight
/** Pedalling wall scrub: glancing contacts keep clean corner slide, while
 *  genuinely pressing into the wall still scrubs tangential creep. */
const PEDAL_SCRUB_DOT_MIN = 0.28; // |heading·normal| below: no pedal scrub
const PEDAL_SCRUB_DOT_MAX = 0.65; // at/above: full pedal scrub
const BOUNDARY_PEDAL_SCRUB_SCALE = 0.2; // light scrub while pedalling near edge

/** Max distance (m) a named road may be inherited / queried off-carriageway. */
const NAMED_ROAD_INHERIT_RADIUS = 28;

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

export interface BikeControl {
  /** 0..1 pedal (W / ↑). */
  throttle: number;
  /** 0..1 brake — also low-speed reverse (S / ↓). */
  brake: number;
  /** -1..1 steering, positive = left (A / ←). */
  steer: number;
  /** Shift sprint. */
  sprint: boolean;
  /** Space bell (rising edge triggers once). */
  bell: boolean;
}

export const NEUTRAL_CONTROL: Readonly<BikeControl> = Object.freeze({
  throttle: 0,
  brake: 0,
  steer: 0,
  sprint: false,
  bell: false,
});

/** Real-time bike state consumed by rendering, camera, HUD and Web Audio. */
export interface BikeState {
  /** World position (metres). `y` is the smoothed ground contact elevation (base_y). */
  x: number;
  y: number;
  z: number;
  /** Heading (rad), 0 = North (-Z), positive = left/CCW. */
  yaw: number;
  /** Slope pitch along heading (rad), positive = climbing. */
  pitch: number;
  /** Signed forward speed (m/s), negative when rolling backwards. */
  speed: number;
  /** |speed| in km/h (convenience for HUD). */
  speedKmh: number;
  /** Actual front wheel angle (rad), positive = left. */
  steerAngle: number;
  /** Visual lean (rad), positive = lean left. */
  leanAngle: number;
  isCoasting: boolean;
  isBraking: boolean;
  isPedaling: boolean;
  /** True while actively sprint-pedalling (Shift held, pedalling forward, moving). */
  isSprinting: boolean;
  /** Crank angle (rad), advances while pedalling / reversing. */
  pedalPhase: number;
  /** Signed spring displacement (m) from curb / ground-step bumps. */
  curbBump: number;
  /** Decaying 0..1 strength of the most recent curb impulse. */
  curbImpulse: number;
  /** Road name at the current position (from IR query). */
  roadName: string;
  /** Nearest elevated road-curve name (e.g. bridge name), or ''. */
  roadCurveName: string;
  /** True while riding on a bridge-deck curve. */
  onBridge: boolean;
  nearWater: boolean;
  /** 0..1 proximity to the soft rideable boundary. */
  boundaryWarning: number;
  /** True for a short window after a bell ring (camera / audio hint). */
  bellRinging: boolean;
  /** Monotonic bell ring counter — consumers edge-detect on change. */
  bellCount: number;
}

export interface BikeEvents {
  bellRung: boolean;
  curbCrossed: boolean;
  /** 0..1 strength of the strongest curb hit this frame. */
  curbStrength: number;
  /** Highest boundary warning seen this frame. */
  boundaryWarning: number;
  /** Number of wall contact resolutions this frame. */
  wallHits: number;
}

export interface BikeStartPose {
  x?: number;
  z?: number;
  yaw?: number;
  speed?: number;
}

export interface BikePhysicsOptions {
  start?: BikeStartPose;
  /** Called once per bell press (Space rising edge). */
  onBell?: () => void;
  /** Collision disc radius override (default 0.45 m). */
  radius?: number;
  /** Wall slide relaxation rounds (default 3). */
  wallRounds?: number;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep01(t: number): number {
  const c = clamp01(t);
  return c * c * (3 - 2 * c);
}

function wrapAngle(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

/**
 * Maximum front-wheel steering angle (rad) at a given speed magnitude.
 * Smoothly converges from 32° (low speed, agile U-turns) to 9° (high speed, stable).
 */
export function maxSteerAngleAtSpeed(speedAbs: number): number {
  const t = smoothstep01((Math.abs(speedAbs) - STEER_LOW_SPEED) / (STEER_HIGH_SPEED - STEER_LOW_SPEED));
  return MAX_STEER_ANGLE + (MIN_STEER_ANGLE - MAX_STEER_ANGLE) * t;
}

/* ------------------------------------------------------------------ */
/* BikePhysics                                                         */
/* ------------------------------------------------------------------ */

export class BikePhysics {
  static readonly FIXED_DT = FIXED_DT;
  static readonly COLLISION_RADIUS = RIDER_COLLISION_RADIUS;

  readonly world: PhysicsWorldData;
  /** Live state object, mutated in place each fixed step. */
  readonly state: BikeState;

  private readonly field: ElevationField;
  private readonly radius: number;
  private readonly wallRounds: number;
  private readonly onBell: (() => void) | undefined;

  private accumulator = 0;
  private baseY = 0;
  private baseYVel = 0;
  private curbBumpVelocity = 0;
  private curbCooldown = 0;
  private targetGroundY = 0;
  private bellRingTime = 0;
  private prevBellInput = false;

  /** Smoothed 0..1 throttle envelope (organic press / release torque ramp). */
  private throttleSmooth = 0;
  /** Smoothed 0..1 standing-sprint blend (engage λ≈10, release λ≈7). */
  private sprintBlend = 0;
  /** Smoothed longitudinal grade (tan of slope angle, + uphill). */
  private gradeSmooth = 0;
  /** Wall-slide memory: last wall normal + remaining sustained-contact time. */
  private wallSlideTimer = 0;
  private wallSlideNx = 0;
  private wallSlideNz = 0;
  /** Last directly matched named road + where it was matched (28 m cap). */
  private lastNamedRoad = '';
  private lastNamedRoadX = 0;
  private lastNamedRoadZ = 0;

  private readonly collisionResult: CircleCollisionResult = {
    x: 0,
    z: 0,
    hit: false,
    contacts: 0,
    normals: [],
    maxPush: 0,
  };
  private readonly curbQueryScratch: number[] = [];
  private readonly boundaryNormals: number[] = [];
  private readonly slideScratch = { speed: 0, yaw: 0, changed: false };
  private readonly curbCrossingScratch: CurbCrossing = { t: 0, direction: 0, nx: 0, nz: 0 };
  private readonly elevationSample: ElevationSample = {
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

  constructor(world: PhysicsWorldData, options: BikePhysicsOptions = {}) {
    this.world = world;
    this.field = new ElevationField(world.roadCurves, world.baseElevation ?? 0);
    this.radius = options.radius ?? RIDER_COLLISION_RADIUS;
    this.wallRounds = options.wallRounds ?? WALL_SLIDE_ROUNDS;
    this.onBell = options.onBell;

    this.state = {
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      pitch: 0,
      speed: 0,
      speedKmh: 0,
      steerAngle: 0,
      leanAngle: 0,
      isCoasting: false,
      isBraking: false,
      isPedaling: false,
      isSprinting: false,
      pedalPhase: 0,
      curbBump: 0,
      curbImpulse: 0,
      roadName: '',
      roadCurveName: '',
      onBridge: false,
      nearWater: false,
      boundaryWarning: 0,
      bellRinging: false,
      bellCount: 0,
    };

    const b = world.bounds;
    const start = options.start ?? {};
    const startX = start.x ?? (b.minX + b.maxX) * 0.5;
    const startZ = start.z ?? (b.minZ + b.maxZ) * 0.5;
    this.reset(startX, startZ, start.yaw ?? 0, start.speed ?? 0);
  }

  /** Reset position / heading / speed and snap elevation state to the ground. */
  reset(x: number, z: number, yaw = 0, speed = 0): void {
    const s = this.state;
    const b = this.world.bounds;
    s.x = clamp(x, b.minX + this.radius, b.maxX - this.radius);
    s.z = clamp(z, b.minZ + this.radius, b.maxZ - this.radius);
    s.yaw = wrapAngle(yaw);
    s.pitch = 0;
    s.speed = clamp(speed, -MAX_REVERSE_SPEED, HARD_SPEED_CAP);
    s.speedKmh = Math.abs(s.speed) * 3.6;
    s.steerAngle = 0;
    s.leanAngle = 0;
    s.isCoasting = false;
    s.isBraking = false;
    s.isPedaling = false;
    s.isSprinting = false;
    s.pedalPhase = 0;
    s.curbBump = 0;
    s.curbImpulse = 0;
    s.boundaryWarning = 0;
    s.bellRinging = false;

    this.accumulator = 0;
    this.baseYVel = 0;
    this.curbBumpVelocity = 0;
    this.curbCooldown = 0;
    this.prevBellInput = false;
    this.bellRingTime = 0;
    this.throttleSmooth = 0;
    this.sprintBlend = 0;
    this.wallSlideTimer = 0;
    this.wallSlideNx = 0;
    this.wallSlideNz = 0;
    this.lastNamedRoad = '';
    this.lastNamedRoadX = s.x;
    this.lastNamedRoadZ = s.z;
    s.roadName = '';

    // Snap vertical state + elevation-derived fields.
    const ground = this.groundAt(s.x, s.z, this.elevationSample);
    const floorY = Math.max(0, ground);
    this.baseY = floorY;
    this.targetGroundY = ground;
    const fx = -Math.sin(s.yaw);
    const fz = -Math.cos(s.yaw);
    this.gradeSmooth = this.sampleGrade(s.x, s.z, fx, fz);
    s.pitch = this.samplePitch(s.x, s.z, fx, fz);
    s.y = floorY;
    this.applyLocationState(s.x, s.z, this.elevationSample);
  }

  /** Teleport (landmark capsules, audit bot). Keeps the world and resets motion. */
  teleport(x: number, z: number, yaw?: number, speed = 0): void {
    this.reset(x, z, yaw ?? this.state.yaw, speed);
  }

  /**
   * Blended terrain elevation at any world point (bridge deck curve + optional
   * extra ground). Useful for camera teleports and orbit ground clearance.
   */
  groundElevationAt(x: number, z: number): number {
    let y = this.field.heightAt(x, z);
    if (this.world.groundHeightAt) y += this.world.groundHeightAt(x, z);
    return y;
  }

  /** Read a partial control object into a complete clamped BikeControl. */
  private normalizeControl(input: Partial<BikeControl> | undefined, out: BikeControl): void {
    out.throttle = clamp01(input?.throttle ?? 0);
    out.brake = clamp01(input?.brake ?? 0);
    out.steer = clamp(input?.steer ?? 0, -1, 1);
    out.sprint = !!input?.sprint;
    out.bell = !!input?.bell;
  }

  /**
   * Advance simulation by a frame delta. Internally subdivides into fixed
   * 1/120 s steps. Returns per-frame events (bell, curb, boundary, wall hits).
   */
  update(frameDt: number, input: Partial<BikeControl> = NEUTRAL_CONTROL): BikeEvents {
    const events: BikeEvents = {
      bellRung: false,
      curbCrossed: false,
      curbStrength: 0,
      boundaryWarning: 0,
      wallHits: 0,
    };
    const dt = clamp(Number.isFinite(frameDt) ? frameDt : 0, 0, MAX_FRAME_DT);
    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= FIXED_DT && steps < MAX_SUBSTEPS) {
      this.accumulator -= FIXED_DT;
      this.stepFixed(FIXED_DT, input, events);
      steps++;
    }
    if (steps >= MAX_SUBSTEPS) this.accumulator = 0;
    if (steps === 0) events.boundaryWarning = this.state.boundaryWarning;
    return events;
  }

  /** One deterministic fixed step (exposed for tests and audit stepping). */
  stepFixed(dt: number = FIXED_DT, input: Partial<BikeControl> = NEUTRAL_CONTROL, outEvents?: BikeEvents): void {
    const h = clamp(Number.isFinite(dt) ? dt : FIXED_DT, 1e-5, 0.05);
    const s = this.state;
    const world = this.world;

    const throttle = clamp01(input?.throttle ?? 0);
    const brake = clamp01(input?.brake ?? 0);
    const steerInput = clamp(input?.steer ?? 0, -1, 1);
    const sprint = !!input?.sprint;
    const bellInput = !!input?.bell;

    // --- Bell edge ---
    if (bellInput && !this.prevBellInput) {
      s.bellCount += 1;
      this.bellRingTime = BELL_RING_DURATION;
      if (outEvents) outEvents.bellRung = true;
      this.onBell?.();
    }
    this.prevBellInput = bellInput;
    if (this.bellRingTime > 0) {
      this.bellRingTime = Math.max(0, this.bellRingTime - h);
    }
    s.bellRinging = this.bellRingTime > 0;

    // Wall-slide memory decays with time since the last resolved contact.
    if (this.wallSlideTimer > 0) {
      this.wallSlideTimer = Math.max(0, this.wallSlideTimer - h);
    }

    // --- Steering: speed-adaptive target + smooth response ---
    let speed = s.speed;
    const absSpeed = Math.abs(speed);
    const maxSteer = maxSteerAngleAtSpeed(absSpeed);
    const targetSteer = steerInput * maxSteer;
    const steerBlend = 1 - Math.exp(-STEER_RESPONSE * h);
    s.steerAngle += (targetSteer - s.steerAngle) * steerBlend;

    // --- Longitudinal dynamics ---
    // Smooth throttle envelope: organic torque ramp on press / release.
    const throttleTau = throttle > this.throttleSmooth ? THROTTLE_RISE_TAU : THROTTLE_RELEASE_TAU;
    this.throttleSmooth += (throttle - this.throttleSmooth) * (1 - Math.exp(-h / throttleTau));
    if (throttle <= 0.001 && this.throttleSmooth < 0.001) this.throttleSmooth = 0;
    // Torque envelope still trails smoothly to zero, while state flags
    // (`isPedaling` / `isCoasting`) switch at 25% so throttle run-out does not
    // keep reporting pedalling/sprinting for ~0.3 s after W is released.
    const throttleActive = throttle > 0.01 || this.throttleSmooth > 0.01;
    const pedalStateActive = throttle > 0.01 || this.throttleSmooth > 0.25;

    // Smooth standing-sprint blend (engage λ=10 / release λ=7), only while
    // forward pedalling is active.
    const sprintActive = sprint && throttle > 0.01 && speed >= -0.05 && brake <= 0.01;
    const sprintTarget = sprintActive ? 1 : 0;
    const sprintLambda = sprintTarget > this.sprintBlend ? SPRINT_ENGAGE_LAMBDA : SPRINT_RELEASE_LAMBDA;
    this.sprintBlend += (sprintTarget - this.sprintBlend) * (1 - Math.exp(-sprintLambda * h));
    if (sprintTarget === 0 && this.sprintBlend < 1e-4) this.sprintBlend = 0;
    else if (sprintTarget === 1 && this.sprintBlend > 0.9999) this.sprintBlend = 1;

    // Longitudinal grade sampled across the bicycle wheelbase (soft-clamped
    // against curb steps), lightly smoothed for piecewise-linear deck joints.
    const gradeFx = -Math.sin(s.yaw);
    const gradeFz = -Math.cos(s.yaw);
    const rawGrade = this.sampleGrade(s.x, s.z, gradeFx, gradeFz);
    this.gradeSmooth += (rawGrade - this.gradeSmooth) * (1 - Math.exp(-GRADE_SMOOTHING * h));
    if (Math.abs(this.gradeSmooth) < 1e-6) this.gradeSmooth = 0;
    const gradeSin = this.gradeSmooth / Math.sqrt(1 + this.gradeSmooth * this.gradeSmooth);
    let accel = -GRAVITY * gradeSin * GRADE_GRAVITY_SCALE;
    let isPedaling = false;
    let isSprinting = false;
    let isBraking = false;
    let isReversing = false;
    let pedalTorqueActive = false;

    if (speed < -0.05) {
      // Pedalling while rolling backwards: stop the reverse first.
      if (throttle > 0.01) accel += BRAKE_DECEL * 0.6 * throttle;
    } else if (throttleActive && (throttle > 0.01 || brake <= 0.01)) {
      pedalTorqueActive = true;
      isPedaling = pedalStateActive;
      isSprinting = isPedaling && sprint && this.sprintBlend > 0.25;
      const cruiseDrive = PEDAL_ACCEL * Math.max(0, 1 - speed / CRUISE_SPEED_LIMIT);
      let sprintDrive = 0;
      if (speed < SPRINT_SPEED_LIMIT) {
        sprintDrive = SPRINT_ACCEL * (1 - speed / SPRINT_SPEED_LIMIT);
        // Extra out-of-saddle mid-cadence plateau across 2.5–9.5 m/s,
        // tapering smoothly into SPRINT_SPEED_LIMIT.
        const plateauIn = smoothstep01(
          (speed - (SPRINT_PLATEAU_START - SPRINT_PLATEAU_RAMP_IN)) / SPRINT_PLATEAU_RAMP_WIDTH,
        );
        const plateauOut =
          1 - smoothstep01((speed - SPRINT_PLATEAU_END) / (SPRINT_SPEED_LIMIT - SPRINT_PLATEAU_END));
        sprintDrive += SPRINT_MID_PLATEAU_BOOST * plateauIn * plateauOut;
      }
      const driveCurve = cruiseDrive + (sprintDrive - cruiseDrive) * this.sprintBlend;
      // Two-stroke crank cadence pulse: zero-mean (sin²φ − 0.5) * 2 so the
      // cycle-averaged acceleration and terminal cruise speed stay identical.
      const cadenceT = smoothstep01(speed / CRUISE_SPEED_LIMIT);
      const cadenceAmp =
        CADENCE_PULSE_AMP_LOW + (CADENCE_PULSE_AMP_HIGH - CADENCE_PULSE_AMP_LOW) * cadenceT;
      const sinPhase = Math.sin(s.pedalPhase);
      const cadencePulse = 1 + cadenceAmp * (sinPhase * sinPhase - 0.5) * 2;
      accel += driveCurve * this.throttleSmooth * cadencePulse;
    }

    if (brake > 0.01) {
      if (speed > 0.05) {
        isBraking = true;
        accel -= BRAKE_DECEL * brake;
      } else if (throttle <= 0.01) {
        // Low speed / standstill: S rolls backwards gently.
        isReversing = true;
        const revFactor = Math.max(0, 1 - absSpeed / MAX_REVERSE_SPEED);
        accel -= REVERSE_ACCEL * brake * revFactor;
      }
    }

    // Rolling resistance + aero drag (+ extra drivetrain drag while coasting).
    const coasting = !isPedaling && !isBraking && !isReversing && absSpeed > 0.2;
    const dragMag = ROLLING_RESISTANCE + AERO_DRAG * speed * speed + (coasting ? COAST_EXTRA_DRAG : 0);
    if (absSpeed > 0.001) {
      accel -= Math.sign(speed) * dragMag;
    } else if (!isPedaling && !isBraking && !isReversing) {
      // Rider puts a foot down / holds brakes: stay planted on slopes.
      accel = 0;
    }

    let nextSpeed = speed + accel * h;
    if (isBraking && speed > 0 && nextSpeed < 0) nextSpeed = 0;
    if (isReversing && nextSpeed < -MAX_REVERSE_SPEED) nextSpeed = -MAX_REVERSE_SPEED;
    if (isReversing && nextSpeed < 0 && speed > 0) nextSpeed = 0;
    if (isPedaling && speed < -0.05 && nextSpeed > 0) nextSpeed = 0;
    if (pedalTorqueActive && speed >= -0.05 && nextSpeed < 0) nextSpeed = 0;
    // Drag must never reverse the sign of motion when no reverse input is held.
    if (!isReversing && speed > 0 && nextSpeed < 0) nextSpeed = 0;
    if (!isReversing && speed < 0 && nextSpeed > 0) nextSpeed = 0;
    // Progressive barrier well above cruise/sprint speeds: descents freewheel
    // smoothly toward — and never abruptly clip against — HARD_SPEED_CAP.
    const nextAbs = Math.abs(nextSpeed);
    if (nextAbs > SOFT_SPEED_CAP_START) {
      const u = (nextAbs - SOFT_SPEED_CAP_START) / (HARD_SPEED_CAP - SOFT_SPEED_CAP_START);
      const barrier = SOFT_SPEED_CAP_GAIN * (u / Math.max(0.02, 1 - Math.min(u, 0.98)));
      const cappedAbs = Math.max(0, nextAbs - barrier * h);
      nextSpeed = nextSpeed >= 0 ? cappedAbs : -cappedAbs;
    }
    speed = clamp(nextSpeed, -MAX_REVERSE_SPEED, HARD_SPEED_CAP);

    // --- Heading integration (bicycle model) ---
    const yawRate = (speed / RIDER_WHEELBASE) * Math.tan(s.steerAngle) * STEER_YAW_GAIN;
    let yaw = wrapAngle(s.yaw + yawRate * h);
    let fx = -Math.sin(yaw);
    let fz = -Math.cos(yaw);

    // --- Position integration ---
    const prevX = s.x;
    const prevZ = s.z;
    let nx = prevX + fx * speed * h;
    let nz = prevZ + fz * speed * h;

    // --- Guardrail / wall collision: 3-round projection relaxation ---
    const collision = resolveCircleCollisions(
      world.grid,
      nx,
      nz,
      this.radius,
      this.baseY,
      this.wallRounds,
      this.collisionResult,
    );
    if (collision.hit) {
      nx = collision.x;
      nz = collision.z;

      // Combine contact normals (outward obstacle → rider) into one
      // representative wall normal with zero allocations. Opposite normals
      // (pinched in a narrow gap) cancel and fall back to sequential projection.
      const normals = collision.normals;
      let sumNx = 0;
      let sumNz = 0;
      for (let i = 0; i + 1 < normals.length; i += 2) {
        sumNx += normals[i]!;
        sumNz += normals[i + 1]!;
      }
      const normalLen = Math.hypot(sumNx, sumNz);
      if (normalLen < 1e-4) {
        this.computeSlide(fx, fz, speed, normals);
        const slide = this.slideScratch;
        speed = slide.speed;
        if (slide.changed) {
          yaw = wrapAngle(slide.yaw);
          fx = -Math.sin(yaw);
          fz = -Math.cos(yaw);
        }
        this.wallSlideTimer = 0;
      } else {
        const wallNx = sumNx / normalLen;
        const wallNz = sumNz / normalLen;
        // Forward wall tangent, oriented with the current heading.
        let tangentX = -wallNz;
        let tangentZ = wallNx;
        if (fx * tangentX + fz * tangentZ < 0) {
          tangentX = -tangentX;
          tangentZ = -tangentZ;
        }
        const headingDotN = fx * wallNx + fz * wallNz;
        const inwardDot = -headingDotN; // > 0 while heading pushes into wall
        const absDot = Math.abs(headingDotN);
        const sameWall =
          this.wallSlideTimer > 0 && wallNx * this.wallSlideNx + wallNz * this.wallSlideNz > 0.85;

        if (speed > 0.3 || (speed > 0.05 && absDot < WALL_SLIDE_DOT_MAX)) {
          if (inwardDot > 0) {
            if (absDot < WALL_SLIDE_DOT_MAX) {
              // Oblique / shallow graze: preserve tangential velocity (vx·tx +
              // vz·tz), stripping only the inward normal component with a tiny
              // grazing friction factor.
              if (sameWall) {
                // Already sliding along this wall: do not re-project the cosine
                // each step (that would decay speed exponentially); apply only
                // negligible continuous grazing drag while the heading catches up.
                speed *= 1 - WALL_GRAZE_FRICTION * 0.4 * absDot * h;
              } else {
                const headingTanDot = Math.max(0, fx * tangentX + fz * tangentZ);
                const tangentSpeed = speed * headingTanDot;
                speed = tangentSpeed * (1 - WALL_GRAZE_FRICTION * absDot);
              }

              // Gently rotate heading toward the forward wall tangent:
              // ~2.2–3.8 rad/s * penetrationFactor, proportional to how
              // squarely the heading pushes into the wall.
              const targetYaw = Math.atan2(-tangentX, -tangentZ);
              const deltaYaw = wrapAngle(targetYaw - yaw);
              // Steering that opposes tangent alignment is pushing into the
              // wall (manual steering wants the bike planted, not creeping).
              const steeringIntoWall = steerInput !== 0 && yawRate * deltaYaw < 0;

              // Parallel wall-slide creep scrub: damp low-speed tangential
              // drift / micro-drift while pressing into or brushing along the
              // wall. Fades to zero at cruising speed so fast corner slides
              // stay buttery; glancing contacts while pedalling get no scrub so
              // corner recovery stays clean, while actively steering into the
              // wall gets full scrub so manual input feels planted and crisp.
              const creepSpeedFactor = clamp01(1 - speed / WALL_CREEP_DAMP_SPEED);
              const pedalPress = smoothstep01(
                (absDot - PEDAL_SCRUB_DOT_MIN) / (PEDAL_SCRUB_DOT_MAX - PEDAL_SCRUB_DOT_MIN),
              );
              const pedalScrub = steeringIntoWall ? 1 : pedalPress;
              const scrubWeight = creepSpeedFactor * (isPedaling ? pedalScrub : 1);
              if (scrubWeight > 0) {
                const pressFactor = 0.55 + 0.45 * clamp01(absDot);
                const scrubDecel = WALL_CREEP_DAMP_DECEL * scrubWeight * pressFactor;
                speed = Math.max(0, speed - scrubDecel * h);
              }

              if (absDot > WALL_SLIDE_DOT_MIN) {
                const penetrationFactor = clamp01(absDot);
                const maxTurn = WALL_SLIDE_YAW_RATE * penetrationFactor * h;
                yaw = wrapAngle(yaw + clamp(deltaYaw, -maxTurn, maxTurn));
                fx = -Math.sin(yaw);
                fz = -Math.cos(yaw);
              }

              // Creep / slide floor while pedalling so riders glide past
              // building corners, compound gates and bridge railings. Skipped
              // while braking or actively steering into the wall, and faded out
              // as the heading presses squarely into the wall.
              if (throttle > 0.3 && brake <= 0.01 && !steeringIntoWall) {
                const floorAngle =
                  1 -
                  smoothstep01(
                    (absDot - WALL_SLIDE_DOT_MIN) / (WALL_SLIDE_DOT_MAX - WALL_SLIDE_DOT_MIN),
                  );
                const slideFloor = WALL_SLIDE_CREEP_SPEED * clamp01(throttle) * floorAngle;
                if (speed < slideFloor) speed = slideFloor;
              }
            } else {
              // Head-on (>~62° from tangent): strip the inward normal component.
              // No yaw assist or creep floor here — a head-on hit stops.
              const headingTanDot = Math.max(0, fx * tangentX + fz * tangentZ);
              speed = speed * headingTanDot * (1 - WALL_GRAZE_FRICTION);
            }

            this.wallSlideNx = wallNx;
            this.wallSlideNz = wallNz;
            this.wallSlideTimer = WALL_SLIDE_MEMORY;
          }
          // Heading already points along/away from the wall: preserve speed.
        } else {
          // Stopped or rolling backwards: legacy projection keeps reverse
          // rolling cleanly off walls and snaps yaw to the slide direction.
          this.computeSlide(fx, fz, speed, normals);
          const slide = this.slideScratch;
          speed = slide.speed;
          if (slide.changed) {
            yaw = wrapAngle(slide.yaw);
            fx = -Math.sin(yaw);
            fz = -Math.cos(yaw);
          }
        }
      }
      if (outEvents) outEvents.wallHits += collision.contacts;
    }

    // --- Core boundary: soft damping in the last `softMargin` metres ---
    // Only the outward normal velocity component is damped while heading is
    // gently deflected along the boundary edge, so riders curve around the
    // perimeter instead of bogging to a stop.
    const bounds: RideableBounds = world.bounds;
    const softMargin = Math.max(0, world.softMargin ?? DEFAULT_SOFT_MARGIN);
    const inset = this.radius;
    let rawWarning = 0;
    for (let edge = 0; edge < 4; edge++) {
      let edgeDist: number;
      let ox: number;
      let oz: number;
      if (edge === 0) {
        edgeDist = nx - (bounds.minX + inset);
        ox = -1;
        oz = 0;
      } else if (edge === 1) {
        edgeDist = bounds.maxX - inset - nx;
        ox = 1;
        oz = 0;
      } else if (edge === 2) {
        edgeDist = nz - (bounds.minZ + inset);
        ox = 0;
        oz = -1;
      } else {
        edgeDist = bounds.maxZ - inset - nz;
        ox = 0;
        oz = 1;
      }
      if (edgeDist >= softMargin) continue;
      const w = clamp01(1 - Math.max(0, edgeDist) / Math.max(1e-3, softMargin));
      if (w > rawWarning) rawWarning = w;

      const fOut = fx * ox + fz * oz;
      const dir = speed >= 0 ? 1 : -1;
      const outwardMotion = fOut * dir;
      if (outwardMotion > 0) {
        // Damp only the outward normal velocity component; tangential speed is
        // preserved cleanly instead of subtracting from the full scalar speed.
        const decel = BOUNDARY_SOFT_DECEL * w * w + BOUNDARY_LINEAR_DAMP * w;
        const vAbs = Math.abs(speed);
        const outClamped = Math.min(1, outwardMotion);
        const vNormal = vAbs * outClamped;
        const vTangent = vAbs * Math.sqrt(Math.max(0, 1 - outwardMotion * outwardMotion));
        const vNormalAfter = Math.max(0, vNormal - decel * h);
        speed = dir * Math.sqrt(vTangent * vTangent + vNormalAfter * vNormalAfter);

        // Gently steer/deflect heading tangentially along the boundary edge.
        let tangentX = -oz;
        let tangentZ = ox;
        if (fx * tangentX + fz * tangentZ < 0) {
          tangentX = -tangentX;
          tangentZ = -tangentZ;
        }
        const targetYaw = Math.atan2(-tangentX, -tangentZ);
        const deltaYaw = wrapAngle(targetYaw - yaw);
        const maxTurn = BOUNDARY_SLIDE_STEER_RATE * w * outClamped * h;
        if (maxTurn > 1e-6 && Math.abs(speed) > 0.15) {
          yaw = wrapAngle(yaw + clamp(deltaYaw, -maxTurn, maxTurn));
          fx = -Math.sin(yaw);
          fz = -Math.cos(yaw);
        }
      }

      // Low-speed parallel boundary creep scrub: settle tangential drift near
      // the soft margin (fades out at cruising speed, skipped when heading
      // back inward so leaving the boundary stays crisp).
      if (outwardMotion > -0.05) {
        const vAbsNow = Math.abs(speed);
        const creepWeight =
          clamp01(1 - vAbsNow / BOUNDARY_CREEP_DAMP_SPEED) *
          (isPedaling ? BOUNDARY_PEDAL_SCRUB_SCALE : 1);
        if (creepWeight > 0) {
          const scrubDecel = BOUNDARY_CREEP_DAMP_DECEL * w * creepWeight;
          speed = dir * Math.max(0, vAbsNow - scrubDecel * h);
        }
      }
    }

    // Hard stop at the outer edge, clearing outward velocity like a wall.
    this.boundaryNormals.length = 0;
    if (nx < bounds.minX + inset) {
      nx = bounds.minX + inset;
      this.boundaryNormals.push(1, 0);
    }
    if (nx > bounds.maxX - inset) {
      nx = bounds.maxX - inset;
      this.boundaryNormals.push(-1, 0);
    }
    if (nz < bounds.minZ + inset) {
      nz = bounds.minZ + inset;
      this.boundaryNormals.push(0, 1);
    }
    if (nz > bounds.maxZ - inset) {
      nz = bounds.maxZ - inset;
      this.boundaryNormals.push(0, -1);
    }
    if (this.boundaryNormals.length > 0) {
      this.computeSlide(fx, fz, speed, this.boundaryNormals);
      const slide = this.slideScratch;
      speed = slide.speed;
      if (slide.changed) {
        yaw = wrapAngle(slide.yaw);
        fx = -Math.sin(yaw);
        fz = -Math.cos(yaw);
      }
    }
    if (rawWarning > 0) {
      s.boundaryWarning += (rawWarning - s.boundaryWarning) * (1 - Math.exp(-10 * h));
    } else {
      s.boundaryWarning *= Math.exp(-6 * h);
      if (s.boundaryWarning < 0.002) s.boundaryWarning = 0;
    }
    if (outEvents && s.boundaryWarning > outEvents.boundaryWarning) {
      outEvents.boundaryWarning = s.boundaryWarning;
    }

    // --- Elevation, base_y spring, curbs & suspension bump ---
    if (this.curbCooldown > 0) this.curbCooldown = Math.max(0, this.curbCooldown - h);

    const prevTargetGround = this.targetGroundY;
    const targetGround = this.groundAt(nx, nz, this.elevationSample);
    this.targetGroundY = targetGround;

    // Smooth base_y (damped spring so 0.15 m curb steps never snap).
    this.baseYVel += ((targetGround - this.baseY) * BASE_Y_STIFFNESS - this.baseYVel * BASE_Y_DAMPING) * h;
    this.baseY += this.baseYVel * h;
    const maxOffset = 0.35;
    if (this.baseY - targetGround > maxOffset) {
      this.baseY = targetGround + maxOffset;
      if (this.baseYVel > 0) this.baseYVel *= 0.4;
    } else if (targetGround - this.baseY > maxOffset) {
      this.baseY = targetGround - maxOffset;
      if (this.baseYVel < 0) this.baseYVel *= 0.4;
    }

    // The underdamped spring must never sink below the ground (or below world
    // 0): unilateral ground contact keeps the strict minY === 0.0000 invariant
    // across flat road, curbs and bridge descents.
    const floorY = Math.max(0, targetGround);
    if (this.baseY < floorY) {
      this.baseY = floorY;
      if (this.baseYVel < 0) this.baseYVel = 0;
    }

    // Curb edges crossed during this step → soft bump impulse.
    const movedX = nx - prevX;
    const movedZ = nz - prevZ;
    const moved = Math.hypot(movedX, movedZ);
    if (moved > 1e-5 && Math.abs(speed) > 0.15) {
      const indices = world.grid.queryCurbIndices(
        (nx + prevX) * 0.5,
        (nz + prevZ) * 0.5,
        moved * 0.5 + 0.4,
        this.curbQueryScratch,
      );
      for (let k = 0; k < indices.length; k++) {
        const edge = world.grid.curbs[indices[k]!]!;
        const crossing = testCurbCrossing(prevX, prevZ, nx, nz, edge, this.curbCrossingScratch);
        if (!crossing) continue;
        const curbH = edge.height ?? CURB_HEIGHT;
        const strength =
          clamp(Math.abs(speed) / 5.5, 0.25, 1) * clamp(Math.abs(curbH) / CURB_HEIGHT, 0.4, 1.6);
        const upSign = (crossing.direction * (curbH >= 0 ? 1 : -1)) as 1 | -1;
        this.triggerCurbBump(upSign, strength);
        if (outEvents) {
          outEvents.curbCrossed = true;
          if (strength > outEvents.curbStrength) outEvents.curbStrength = strength;
        }
      }
    }

    // Discontinuous ground height (curb ramp in groundHeightAt) → soft bump too.
    const groundStep = targetGround - prevTargetGround;
    if (Math.abs(groundStep) > 0.055 && Math.abs(speed) > 0.4 && this.curbCooldown <= 0) {
      const strength = clamp(Math.abs(groundStep) / CURB_HEIGHT, 0.3, 1.2) * clamp(Math.abs(speed) / 5.5, 0.35, 1);
      this.triggerCurbBump(groundStep > 0 ? 1 : -1, strength);
      this.curbCooldown = CURB_COOLDOWN;
      if (outEvents) {
        outEvents.curbCrossed = true;
        if (strength > outEvents.curbStrength) outEvents.curbStrength = strength;
      }
    }

    // Suspension bump oscillator (drives handlebar / camera jitter).
    this.curbBumpVelocity +=
      (-s.curbBump * CURB_BUMP_STIFFNESS - this.curbBumpVelocity * CURB_BUMP_DAMPING) * h;
    s.curbBump += this.curbBumpVelocity * h;
    if (s.curbBump > 0.12) {
      s.curbBump = 0.12;
      if (this.curbBumpVelocity > 0) this.curbBumpVelocity = 0;
    } else if (s.curbBump < -0.12) {
      s.curbBump = -0.12;
      if (this.curbBumpVelocity < 0) this.curbBumpVelocity = 0;
    }
    if (s.curbImpulse > 0) {
      s.curbImpulse *= Math.exp(-CURB_IMPULSE_DECAY * h);
      if (s.curbImpulse < 0.002) s.curbImpulse = 0;
    }

    // Pitch follows terrain slope along heading (symmetric lookahead keeps it smooth).
    const rawPitch = this.samplePitch(nx, nz, fx, fz);
    s.pitch += (rawPitch - s.pitch) * (1 - Math.exp(-PITCH_SMOOTHING * h));

    // --- Lean angle (standing sprint responds a touch more eagerly) ---
    const leanResponse = LEAN_SMOOTHING * (1 + SPRINT_LEAN_RESPONSE_BOOST * this.sprintBlend);
    const leanLimit = MAX_LEAN_ANGLE * (1 + SPRINT_LEAN_ANGLE_BOOST * this.sprintBlend);
    const leanDrive = speed * yawRate * (1 + SPRINT_LEAN_ANGLE_BOOST * this.sprintBlend);
    const targetLean = clamp(Math.atan2(leanDrive, GRAVITY), -leanLimit, leanLimit);
    s.leanAngle += (targetLean - s.leanAngle) * (1 - Math.exp(-leanResponse * h));

    // --- Pedal phase (brisker minimum cadence while standing sprinting) ---
    if (isPedaling) {
      const minCadence = PEDAL_MIN_CADENCE * (1 + SPRINT_CADENCE_BOOST * this.sprintBlend);
      const cadence = Math.max(
        minCadence,
        (Math.abs(speed) / WHEEL_RADIUS) * CRANK_RATIO,
      );
      s.pedalPhase = wrapAngle(s.pedalPhase + cadence * h);
    } else if (isReversing && brake > 0.01) {
      s.pedalPhase = wrapAngle(s.pedalPhase - PEDAL_MIN_CADENCE * 0.7 * brake * h);
    }

    // --- Commit state ---
    s.x = nx;
    s.z = nz;
    // Never commit state.y below the non-negative ground floor on any frame.
    s.y = this.baseY < floorY ? floorY : this.baseY;
    s.yaw = yaw;
    s.speed = speed;
    s.speedKmh = Math.abs(speed) * 3.6;
    s.isPedaling = isPedaling;
    // Only report sprinting while genuinely moving forward under pedal torque
    // (not throttle run-out, braking, or pinned at standstill against a wall).
    s.isSprinting = isSprinting && !isBraking && speed > 0.3;
    s.isBraking = isBraking;
    s.isCoasting = coasting && Math.abs(speed) > 0.2;

    this.applyLocationState(nx, nz, this.elevationSample);
  }

  /**
   * Wall / boundary slide: clear the inward velocity component for every
   * contact normal, then redirect the heading along the remaining tangential
   * velocity. Steep grazing hits keep cos(angle) of the speed and slide along
   * the surface; head-on hits stop. Result is written to `slideScratch`.
   */
  private computeSlide(fx: number, fz: number, speed: number, normals: readonly number[]): void {
    let vx = fx * speed;
    let vz = fz * speed;
    for (let i = 0; i + 1 < normals.length; i += 2) {
      const nx = normals[i]!;
      const nz = normals[i + 1]!;
      const vn = vx * nx + vz * nz;
      if (vn < 0) {
        vx -= nx * vn;
        vz -= nz * vn;
      }
    }
    const mag = Math.hypot(vx, vz);
    const out = this.slideScratch;
    out.changed = true;
    if (mag < 1e-4) {
      out.speed = 0;
      out.yaw = Math.atan2(-fx, -fz);
      return;
    }
    if (speed >= 0) {
      // Motion continues forward along the slide direction.
      out.yaw = Math.atan2(-vx / mag, -vz / mag);
      out.speed = mag;
    } else {
      // Rolling backwards: heading is opposite to the motion direction.
      out.yaw = Math.atan2(vx / mag, vz / mag);
      out.speed = -mag;
    }
  }

  private triggerCurbBump(sign: number, strength: number): void {
    this.curbBumpVelocity += sign * CURB_BUMP_IMPULSE * strength;
    if (strength > this.state.curbImpulse) this.state.curbImpulse = strength;
  }

  /** Blended curve elevation + optional extra ground at (x, z). */
  private groundAt(x: number, z: number, sampleOut: ElevationSample): number {
    const base = this.field.sample(x, z, sampleOut).y;
    const extra = this.world.groundHeightAt ? this.world.groundHeightAt(x, z) : 0;
    return base + extra;
  }

  /** Terrain slope pitch along (fx, fz) from symmetric ±PITCH_LOOKAHEAD samples. */
  private samplePitch(x: number, z: number, fx: number, fz: number): number {
    const look = PITCH_LOOKAHEAD;
    const ax = x + fx * look;
    const az = z + fz * look;
    const bx = x - fx * look;
    const bz = z - fz * look;
    let yA = this.field.heightAt(ax, az);
    let yB = this.field.heightAt(bx, bz);
    if (this.world.groundHeightAt) {
      yA += this.world.groundHeightAt(ax, az);
      yB += this.world.groundHeightAt(bx, bz);
    }
    return clamp(Math.atan2(yA - yB, 2 * look), -0.35, 0.35);
  }

  /**
   * Longitudinal road/bridge grade (tan of slope angle, positive = uphill)
   * sampled across the bicycle wheelbase at the front and rear contact patches
   * (`± RIDER_WHEELBASE * 0.5` along the heading).
   *
   * Abrupt curb / ground-height steps produce huge finite differences over a
   * short wheelbase, so the slope is passed through a C1 soft saturation:
   * real bridge grades (up to ~6%) are untouched while step spikes are bounded.
   */
  private sampleGrade(x: number, z: number, fx: number, fz: number): number {
    const half = GRADE_LOOKAHEAD;
    const ax = x + fx * half;
    const az = z + fz * half;
    const bx = x - fx * half;
    const bz = z - fz * half;
    let yA = this.field.heightAt(ax, az);
    let yB = this.field.heightAt(bx, bz);
    if (this.world.groundHeightAt) {
      yA += this.world.groundHeightAt(ax, az);
      yB += this.world.groundHeightAt(bx, bz);
    }
    const raw = (yA - yB) / (2 * half);
    const mag = Math.abs(raw);
    if (mag <= GRADE_LINEAR_LIMIT) return raw;
    const span = GRADE_MAX_SLOPE - GRADE_LINEAR_LIMIT;
    const saturated = GRADE_LINEAR_LIMIT + span * Math.tanh((mag - GRADE_LINEAR_LIMIT) / span);
    return raw < 0 ? -saturated : saturated;
  }

  /**
   * Closest named road-curve segment within `maxDist` metres (scalar math,
   * zero allocations). Used when the bike leaves named carriageways so
   * nearby arterials/bridges can still be attributed within the 28 m cap.
   */
  private findNearbyCurveRoadName(x: number, z: number, maxDist: number): string {
    const curves = this.world.roadCurves;
    const maxDistSq = maxDist * maxDist;
    let bestDistSq = maxDistSq;
    let bestName = '';
    for (let ci = 0; ci < curves.length; ci++) {
      const curve = curves[ci]!;
      const rawName = curve.name;
      if (!rawName) continue;
      const name = rawName.trim();
      if (!name) continue;
      const pts = curve.points;
      const n = pts.length;
      if (n === 0) continue;
      if (n === 1) {
        const p = pts[0]!;
        const dx = x - p.x;
        const dz = z - p.z;
        const d2 = dx * dx + dz * dz;
        if (d2 <= maxDistSq && d2 <= bestDistSq) {
          bestDistSq = d2;
          bestName = name;
        }
        continue;
      }
      for (let i = 0; i < n - 1; i++) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const len2 = dx * dx + dz * dz;
        let t = len2 > 1e-12 ? ((x - a.x) * dx + (z - a.z) * dz) / len2 : 0;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const ox = x - (a.x + dx * t);
        const oz = z - (a.z + dz * t);
        const d2 = ox * ox + oz * oz;
        if (d2 <= maxDistSq && d2 <= bestDistSq) {
          bestDistSq = d2;
          bestName = name;
          if (d2 === 0) return bestName;
        }
      }
    }
    return bestName;
  }

  private applyLocationState(x: number, z: number, sample: ElevationSample): void {
    const s = this.state;
    const nearWater = this.world.isNearWater ? this.world.isNearWater(x, z) : false;
    const queried = this.world.roadNameAt(x, z).trim();
    const sampleCurveName =
      sample.curveName && sample.distance <= NAMED_ROAD_INHERIT_RADIUS ? sample.curveName.trim() : '';

    if (queried || sampleCurveName) {
      const direct = queried || sampleCurveName;
      this.lastNamedRoad = direct;
      this.lastNamedRoadX = x;
      this.lastNamedRoadZ = z;
      s.roadName = direct;
    } else {
      const nearbyCurve = this.findNearbyCurveRoadName(x, z, NAMED_ROAD_INHERIT_RADIUS);
      if (nearbyCurve) {
        s.roadName = nearbyCurve;
      } else if (this.lastNamedRoad) {
        const dx = x - this.lastNamedRoadX;
        const dz = z - this.lastNamedRoadZ;
        if (dx * dx + dz * dz <= NAMED_ROAD_INHERIT_RADIUS * NAMED_ROAD_INHERIT_RADIUS) {
          s.roadName = this.lastNamedRoad;
        } else {
          // Beyond the 28 m inheritance cap on an unnamed branch/alley.
          s.roadName = nearWater ? '滨河支巷' : '谷亭老城街巷';
        }
      } else {
        s.roadName = nearWater ? '滨河支巷' : '谷亭老城街巷';
      }
    }

    s.roadCurveName = sample.curveName ?? '';
    s.onBridge = sample.isBridge && sample.weight > 0.35;
    s.nearWater = nearWater;
  }
}

/* ------------------------------------------------------------------ */
/* Keyboard input adapter                                              */
/* ------------------------------------------------------------------ */

export interface BikeKeyboardOptions {
  /** Event target, default window. */
  target?: Window | HTMLElement;
  /** Call preventDefault for game keys (arrows / Space). Default true. */
  preventDefault?: boolean;
  /** Attach immediately in constructor. Default true. */
  autoAttach?: boolean;
}

const GAME_KEYS = new Set([
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'ShiftLeft',
  'ShiftRight',
  'Space',
]);

/** True when the keyboard event originates from a text field / editable region. */
export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

/**
 * Keyboard → BikeControl adapter.
 *   W / ↑ throttle · S / ↓ brake & reverse · A/D or ←/→ steer · Shift sprint · Space bell.
 * `sample()` returns the current control state and consumes the bell edge once.
 */
export class BikeKeyboardInput {
  private readonly target: Window | HTMLElement;
  private readonly preventDefault: boolean;
  private readonly pressed = new Set<string>();
  private bellQueued = false;
  private attached = false;

  constructor(options: BikeKeyboardOptions = {}) {
    this.target = options.target ?? window;
    this.preventDefault = options.preventDefault ?? true;
    if (options.autoAttach ?? true) this.attach();
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    this.target.addEventListener('keydown', this.handleKeyDown as EventListener);
    this.target.addEventListener('keyup', this.handleKeyUp as EventListener);
    window.addEventListener('blur', this.handleBlur);
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.target.removeEventListener('keydown', this.handleKeyDown as EventListener);
    this.target.removeEventListener('keyup', this.handleKeyUp as EventListener);
    window.removeEventListener('blur', this.handleBlur);
    this.pressed.clear();
    this.bellQueued = false;
  }

  /** Release all held keys (e.g. when the window loses focus). */
  clear(): void {
    this.pressed.clear();
    this.bellQueued = false;
  }

  /** Current frame input; `bell` is true only for the first sample after a Space press. */
  sample(): BikeControl {
    const has = (code: string): boolean => this.pressed.has(code);
    const bell = this.bellQueued;
    this.bellQueued = false;
    return {
      throttle: has('KeyW') || has('ArrowUp') ? 1 : 0,
      brake: has('KeyS') || has('ArrowDown') ? 1 : 0,
      steer: (has('KeyA') || has('ArrowLeft') ? 1 : 0) - (has('KeyD') || has('ArrowRight') ? 1 : 0),
      sprint: has('ShiftLeft') || has('ShiftRight'),
      bell,
    };
  }

  dispose(): void {
    this.detach();
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    // Never swallow browser shortcuts (⌘W/⌘A/⌘S/⌘D/⌘R, Ctrl+W, Alt+←, …).
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (isEditableEventTarget(event.target)) return;
    const code = event.code;
    if (!GAME_KEYS.has(code)) return;
    // Let Space activate a focused HUD button instead of ringing the bell.
    const target = event.target;
    if (code === 'Space' && target instanceof HTMLElement && target.tagName === 'BUTTON') return;
    if (this.preventDefault) event.preventDefault();
    if (code === 'Space') {
      if (!event.repeat) this.bellQueued = true;
    }
    this.pressed.add(code);
  };

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    const code = event.code;
    if (!GAME_KEYS.has(code)) return;
    // Always clear the key state (even while ⌘/Ctrl/Alt is held), but only
    // preventDefault for plain game-key releases.
    if (
      this.preventDefault &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !isEditableEventTarget(event.target)
    ) {
      event.preventDefault();
    }
    this.pressed.delete(code);
  };

  private readonly handleBlur = (): void => {
    this.clear();
  };
}
