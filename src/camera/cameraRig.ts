/**
 * Camera rig for Bike Around Yutai.
 *
 * Modes:
 *   - 'first'  : first-person handlebar view (camera at rider eye height, lean
 *                roll, cadence bob, curb bump, procedural handlebar visible).
 *   - 'orbit'  : third-person / top-down free-cruise camera. Drag to orbit,
 *                mouse wheel to zoom; follows the rider while keeping the
 *                user's yaw / pitch / distance offsets.
 *   - 'aerial' : smooth city-map fly-up overview. Eases the camera up from the
 *                rider's current pose to a tilted 170 m aerial view (offset
 *                [0, 170, 115] looking at the rider) like the iconic M-key
 *                city map. Drag to orbit, wheel to zoom (80 m..320 m altitude).
 *                The handlebar fades away smoothly during ascent and returns
 *                on descent into the previous mode.
 * Press C to switch first ↔ orbit; press M or Tab (or call
 * toggleAerialMap() / setAerialMode()) to toggle the aerial city map.
 *
 * Polish:
 *   - C2 smootherstep transitions with a gentle vertical arc lift for aerial
 *     fly-ups / swoops and damped FOV blending.
 *   - Subtle speed-linked FOV widening (up to +4.5° at sprint) in first/orbit.
 *   - Out-of-saddle sprint cadence micro-roll + head bob/counter-sway.
 *   - Bridge expansion-joint micro-suspension impulses on the Xizhi River bridge.
 *   - Building-aware third-person orbit distance clamping via a lazy 2D spatial
 *     wall-segment index (16 m cells, zero per-frame GC).
 *
 * Audit mode (?bot=audit): `teleport(x, z, yaw, { pitch })` places the camera
 * at an exact world pose and holds it there, bypassing smoothing and physics
 * following. Call `clearTeleport()` to release.
 *
 * Coordinate convention: yaw = 0 faces North (-Z); positive yaw turns left.
 */

import * as THREE from 'three';
import type { BikeState } from '../physics/bikePhysics';
import { BikeHandlebar, type HandlebarTimeOfDay } from './bikeHandlebar';
import {
  createCyclistThirdPerson,
  type CyclistThirdPerson,
  type CyclistThirdPersonPose,
} from './cyclistThirdPerson';

export type CameraMode = 'first' | 'orbit' | 'aerial';
export type BaseCameraMode = Exclude<CameraMode, 'aerial'>;

/** Eye height above the bike's smoothed ground contact (m). */
export const EYE_HEIGHT = 1.52;
export const FIRST_PERSON_FOV = 72;
export const ORBIT_FOV = 58;
export const AERIAL_FOV = 54;
export const FIRST_PERSON_PITCH = -0.06; // slight downward glance (~-3.4°)
export const MODE_TRANSITION_DURATION = 0.6;
export const AERIAL_TRANSITION_DURATION = 1.4;
export const DEFAULT_ORBIT_DISTANCE = 5.25;
export const DEFAULT_ORBIT_PITCH = 0.23; // ~13.2° elevation
export const DEFAULT_ORBIT_YAW_OFFSET = 0.175; // ~10.0° hero 3/4 shoulder angle
export const MIN_ORBIT_DISTANCE = 3.5;
export const MAX_ORBIT_DISTANCE = 40;
export const MIN_ORBIT_PITCH = 0.06;
export const MAX_ORBIT_PITCH = 1.38;

/** Default aerial city-map altitude above the rider (m). */
export const DEFAULT_AERIAL_ALTITUDE = 170;
/** Default aerial city-map offset behind the rider along +Z (m). */
export const DEFAULT_AERIAL_OFFSET_Z = 115;
/** Default aerial elevation angle: atan2(170, 115) ≈ 55.9°. */
export const DEFAULT_AERIAL_PITCH = Math.atan2(DEFAULT_AERIAL_ALTITUDE, DEFAULT_AERIAL_OFFSET_Z);
export const MIN_AERIAL_ALTITUDE = 80;
export const MAX_AERIAL_ALTITUDE = 320;
export const MIN_AERIAL_PITCH = 0.35;
export const MAX_AERIAL_PITCH = 1.35;

const UP = new THREE.Vector3(0, 1, 0);

/* ----------------------- Camera feel refinements ---------------------- */

/** Gentle vertical arc lift (m) at the midpoint of aerial transitions. */
const AERIAL_TRANSITION_ARC_LIFT = 12;
/** Exponential damping rate (1/s) for target FOV. */
const FOV_DAMP_LAMBDA = 8;
/** Sprint sway envelope ramp rate (1/s). */
const SPRINT_SWAY_RAMP_LAMBDA = 8;
/** Minimum speed (m/s) for standing-sprint feedback (FOV boost + cadence lean). */
const SPRINT_FEEDBACK_SPEED_MIN = 4.0;
/** Damped standing-sprint FOV boost (degrees) and its exponential ramp rate (1/s). */
const SPRINT_FOV_BOOST_DEG = 1.6;
const SPRINT_FOV_RAMP_LAMBDA = 6;
/** Standing-sprint cadence micro-roll (rad) and head sway amplitudes (m). */
const SPRINT_ROLL_AMP = 0.025; // ~1.43°
const SPRINT_LATERAL_AMP = 0.014;
const SPRINT_BOB_AMP = 0.010;
/** Orbit uses a very subtle 25% hint of the first-person sprint sway. */
const SPRINT_ORBIT_HINT = 0.25;

/** Bridge expansion-joint spacing along the deck (m). */
const BRIDGE_JOINT_SPACING = 16.0;
/** Minimum speed (m/s) to accumulate bridge travel / trigger joints. */
const BRIDGE_JOINT_SPEED_MIN = 1.2;
/**
 * Under-damped scalar micro-spring (vertical & pitch): ω ≈ 32 rad/s (~5.1 Hz),
 * ζ = 0.72 → ~0.18 s tactile dip/rebound without shaking the horizon.
 */
const BRIDGE_SPRING_OMEGA = 32;
const BRIDGE_SPRING_ZETA = 0.72;
const BRIDGE_SPRING_DECAY = BRIDGE_SPRING_ZETA * BRIDGE_SPRING_OMEGA;
const BRIDGE_SPRING_OMEGA_D =
  BRIDGE_SPRING_OMEGA * Math.sqrt(1 - BRIDGE_SPRING_ZETA * BRIDGE_SPRING_ZETA);
/** Per-joint impulse velocities (m/s vertical, rad/s pitch) at cruise speed. */
const BRIDGE_JOINT_VERTICAL_IMPULSE = 0.85;
const BRIDGE_JOINT_PITCH_IMPULSE = 0.25;

/** Orbit wall-clamping spatial index tuning. */
const WALL_INDEX_CELL_SIZE = 16;
const WALL_INDEX_MIN_SEG_LEN_SQ = 0.35 * 0.35;
const WALL_INDEX_MAX_NORMAL_Y_SQ = 0.45 * 0.45;
const WALL_INDEX_MIN_HEIGHT = 1.2;
const WALL_RAY_Y_MARGIN = 0.15;
const WALL_CLAMP_MIN_DISTANCE = 1.5;
const WALL_CLAMP_PADDING = 0.38;
const WALL_INWARD_LAMBDA = 20;
const WALL_OUTWARD_LAMBDA = 4.5;
const WALL_INDEX_RETRY_DELAY = 0.25;

export interface CameraTeleportOptions {
  /** Camera pitch (rad), positive looks up. Default 0 (level). */
  pitch?: number;
  /** Eye height above ground (m). Default EYE_HEIGHT. */
  height?: number;
  /** Hold the exact pose on subsequent update() calls. Default = auditMode. */
  hold?: boolean;
  /** Force a camera mode while teleporting. */
  mode?: CameraMode;
}

export interface CameraRigOptions {
  camera: THREE.PerspectiveCamera;
  /** Canvas / element used for orbit drag + wheel zoom. */
  domElement?: HTMLElement | null;
  /** Ground elevation lookup for teleport + orbit ground clearance. */
  getElevation?: (x: number, z: number) => number;
  /** ?bot=audit behaviour. Defaults to URL query detection. */
  auditMode?: boolean;
  initialMode?: CameraMode;
  /** Bind C key to toggle first-person / orbit. Default true. */
  bindKeys?: boolean;
  keyTarget?: Window;
  onModeChange?: (mode: CameraMode) => void;
  /** Provide an existing handlebar instance instead of creating one. */
  handlebar?: BikeHandlebar;
  /** Parent (usually the THREE.Scene) to add the handlebar mesh group to. */
  scene?: THREE.Object3D;
  /** First-person downward pitch offset (rad). Default -0.06. */
  firstPersonPitch?: number;
  orbitDistance?: number;
  orbitPitch?: number;
  orbitYawOffset?: number;
}

interface ModeTransition {
  t: number;
  duration: number;
  fromPos: THREE.Vector3;
  fromQuat: THREE.Quaternion;
  fromMode: CameraMode;
  /** Effective handlebar visibility weight (0..1) when the transition began. */
  fromWeight: number;
  /** FOV when the transition began, blended in sync with the C2 curve. */
  fromFov: number;
  /** Mid-transition vertical arc lift (m), 0 for non-aerial transitions. */
  arcLift: number;
  toMode: CameraMode;
}

interface AuditPose {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
}

/**
 * Compact 2D spatial wall-segment index (16 m grid cells, CSR layout).
 * Segments are stored flat as [ax, az, bx, bz, minY, maxY] per segment;
 * `segGen` is a per-segment generation stamp used to dedupe across cells
 * during a ray walk without allocating.
 */
interface WallSegmentIndex {
  cellSize: number;
  originX: number;
  originZ: number;
  cols: number;
  rows: number;
  /** CSR offsets into `cellSegments` for cell (cz * cols + cx). */
  cellOffsets: Int32Array;
  /** Segment indices per cell. */
  cellSegments: Int32Array;
  /** Flat [ax, az, bx, bz, minY, maxY] * segmentCount. */
  segments: Float32Array;
  /** Per-segment ray-walk generation stamps. */
  segGen: Int32Array;
  /** Monotonic generation counter (wraps safely). */
  generation: number;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function dampAngle(current: number, target: number, lambda: number, dt: number): number {
  let delta = target - current;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  return current + delta * (1 - Math.exp(-lambda * dt));
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as HTMLElement;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true) return true;
  if (typeof el.getAttribute === 'function') {
    const contentEditable = el.getAttribute('contenteditable');
    if (contentEditable !== null) {
      const normalized = contentEditable.toLowerCase();
      if (normalized === 'true' || normalized === '') return true;
    }
  }
  if (typeof el.closest === 'function') {
    try {
      if (el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
        return true;
      }
    } catch {
      // Ignore selector errors in minimal DOM environments.
    }
  }
  return false;
}

/** True when the page query string contains `?bot=audit`. */
export function isAuditModeEnabled(search?: string): boolean {
  const s = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  try {
    return new URLSearchParams(s).get('bot') === 'audit';
  } catch {
    return false;
  }
}

export class CameraRig {
  readonly camera: THREE.PerspectiveCamera;
  readonly handlebar: BikeHandlebar;
  readonly cyclist: CyclistThirdPerson;
  readonly auditMode: boolean;

  mode: CameraMode;

  private readonly domElement: HTMLElement | null;
  private readonly getElevation?: (x: number, z: number) => number;
  private readonly keyTarget: Window | null;
  private readonly bindKeys: boolean;
  private readonly onModeChange?: (mode: CameraMode) => void;
  private readonly firstPersonPitch: number;
  private readonly ownsHandlebar: boolean;
  private readonly sceneRoot: THREE.Object3D | null;

  // First-person smoothing
  private firstInitialized = false;
  private smoothYaw = 0;
  private smoothPitch = 0;
  private smoothRoll = 0;
  private bobEnergy = 0;

  // Standing-sprint feedback: cadence sway (first + 25% orbit hint) and +1.6° FOV boost
  private sprintSwayEnvelope = 0;
  private sprintFovEnvelope = 0;

  // Bridge expansion-joint micro-suspension (scalar vertical + pitch springs)
  private bridgeJointDistance = 0;
  private bridgeJointOffset = 0;
  private bridgeJointVelocity = 0;
  private bridgeJointPitch = 0;
  private bridgeJointPitchVelocity = 0;

  // Orbit controls
  private orbitYawOffset: number;
  private readonly defaultOrbitYawOffset: number;
  private orbitUserDragged = false;
  private orbitPitch: number;
  private orbitDistance: number;
  /** Smoothed orbit distance, pulled in by walls (fast) / released slowly. */
  private orbitEffectiveDistance = DEFAULT_ORBIT_DISTANCE;
  private dragging = false;
  private pointerId = -1;
  private lastPointerX = 0;
  private lastPointerY = 0;

  // Lazy building-aware orbit wall-clamp index
  private wallIndex: WallSegmentIndex | null = null;
  private wallIndexBuilt = false;
  private wallIndexRetryTimer = 0;

  // Aerial city-map controls
  private modeBeforeAerial: BaseCameraMode;
  private aerialYawOffset = 0;
  private aerialPitch: number = DEFAULT_AERIAL_PITCH;
  private aerialAltitude: number = DEFAULT_AERIAL_ALTITUDE;
  private aerialTarget = new THREE.Vector3();

  // Mode transition
  private transition: ModeTransition | null = null;
  private auditPose: AuditPose | null = null;
  private fovCurrent = FIRST_PERSON_FOV;
  private baseNear: number;
  private handlebarWeight = 1;
  private lastBellCount = 0;

  // Scene time-of-day sync (manual pin + cached last applied preset)
  private manualTimeOfDay: HandlebarTimeOfDay | null = null;
  private appliedTimeOfDay: HandlebarTimeOfDay | null = null;

  // Reusable third-person cyclist pose scratch (zero per-frame allocations)
  private readonly cyclistPose: CyclistThirdPersonPose = {
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    pitch: 0,
    steerAngle: 0,
    leanAngle: 0,
    speed: 0,
    pedalPhase: 0,
    isSprinting: false,
    isBraking: false,
    curbBump: 0,
  };

  // Scratch objects
  private readonly desiredPos = new THREE.Vector3();
  private readonly desiredQuat = new THREE.Quaternion();
  private readonly orbitTarget = new THREE.Vector3();
  private readonly lookMatrix = new THREE.Matrix4();
  private readonly euler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly rollQuat = new THREE.Quaternion();

  constructor(options: CameraRigOptions) {
    this.camera = options.camera;
    this.domElement = options.domElement ?? null;
    this.getElevation = options.getElevation;
    this.auditMode = options.auditMode ?? isAuditModeEnabled();
    this.sceneRoot = options.scene ?? null;
    const initialMode: CameraMode = options.initialMode ?? 'first';
    this.mode = initialMode;
    this.modeBeforeAerial = initialMode === 'orbit' ? 'orbit' : 'first';
    this.handlebarWeight = initialMode === 'first' ? 1 : 0;
    this.firstPersonPitch = options.firstPersonPitch ?? FIRST_PERSON_PITCH;
    this.orbitDistance = clamp(options.orbitDistance ?? DEFAULT_ORBIT_DISTANCE, MIN_ORBIT_DISTANCE, MAX_ORBIT_DISTANCE);
    this.orbitPitch = clamp(options.orbitPitch ?? DEFAULT_ORBIT_PITCH, MIN_ORBIT_PITCH, MAX_ORBIT_PITCH);
    this.defaultOrbitYawOffset = options.orbitYawOffset ?? DEFAULT_ORBIT_YAW_OFFSET;
    this.orbitYawOffset = this.defaultOrbitYawOffset;
    this.orbitEffectiveDistance = this.orbitDistance;
    this.onModeChange = options.onModeChange;
    this.bindKeys = options.bindKeys ?? true;
    this.keyTarget = options.keyTarget ?? (typeof window !== 'undefined' ? window : null);

    this.ownsHandlebar = !options.handlebar;
    this.handlebar = options.handlebar ?? new BikeHandlebar();
    this.cyclist = createCyclistThirdPerson();
    if (options.scene) {
      options.scene.add(this.handlebar.group);
      options.scene.add(this.cyclist.group);
    }
    this.cyclist.setVisible(this.mode === 'orbit');

    const camera = this.camera;
    camera.near = Math.min(camera.near, 0.08);
    this.baseNear = camera.near;
    camera.far = Math.max(camera.far, 1500);
    camera.rotation.order = 'YXZ';
    camera.fov =
      this.mode === 'orbit'
        ? ORBIT_FOV
        : this.mode === 'aerial'
          ? AERIAL_FOV
          : FIRST_PERSON_FOV;
    this.fovCurrent = camera.fov;
    camera.updateProjectionMatrix();

    if (this.mode !== 'first') this.handlebar.setVisible(false);

    if (this.bindKeys && this.keyTarget) this.keyTarget.addEventListener('keydown', this.handleKeyDown);
    if (this.domElement) {
      this.domElement.addEventListener('pointerdown', this.handlePointerDown);
      this.domElement.addEventListener('pointermove', this.handlePointerMove);
      this.domElement.addEventListener('pointerup', this.handlePointerUp);
      this.domElement.addEventListener('pointercancel', this.handlePointerUp);
      this.domElement.addEventListener('wheel', this.handleWheel, { passive: false });
    }
  }

  /** Switch camera mode with a smooth transition (0.6 s, or 1.4 s for aerial). */
  setMode(mode: CameraMode): void {
    if (mode === this.mode) return;
    this.auditPose = null;
    const fromMode = this.mode;
    const involvesAerial = fromMode === 'aerial' || mode === 'aerial';
    if (mode === 'aerial') {
      if (fromMode !== 'aerial') this.modeBeforeAerial = fromMode;
    } else if (fromMode === 'aerial') {
      // Leaving aerial: the destination becomes the new "previous" mode.
      this.modeBeforeAerial = mode;
    }
    this.transition = {
      t: 0,
      duration: involvesAerial ? AERIAL_TRANSITION_DURATION : MODE_TRANSITION_DURATION,
      fromPos: this.camera.position.clone(),
      fromQuat: this.camera.quaternion.clone(),
      fromFov: this.fovCurrent,
      fromMode,
      fromWeight: this.handlebarWeight,
      arcLift: involvesAerial ? AERIAL_TRANSITION_ARC_LIFT : 0,
      toMode: mode,
    };
    this.mode = mode;
    if (fromMode !== 'orbit' && mode !== 'orbit') {
      this.cyclist.setVisible(false);
    }
    if (mode === 'first') {
      this.firstInitialized = false;
    } else if (mode === 'orbit') {
      // Entering orbit: start with the subtle 3/4 hero shoulder angle (preserve
      // a user-dragged orbit angle when returning from the aerial overview).
      if (fromMode !== 'aerial' || !this.orbitUserDragged) {
        this.orbitYawOffset = this.defaultOrbitYawOffset;
      }
      this.orbitEffectiveDistance = this.orbitDistance;
    } else {
      // Entering aerial: start with the iconic tilted 170 m city-map framing.
      if (fromMode !== 'aerial') {
        this.aerialYawOffset = 0;
        this.aerialPitch = DEFAULT_AERIAL_PITCH;
        this.aerialAltitude = DEFAULT_AERIAL_ALTITUDE;
      }
    }
    this.onModeChange?.(mode);
  }

  toggleMode(): CameraMode {
    this.setMode(this.mode === 'first' ? 'orbit' : 'first');
    return this.mode;
  }

  /**
   * Enable / disable the aerial city-map fly-up mode. Disabling returns to
   * the camera mode active before the aerial fly-up ('first' or 'orbit').
   */
  setAerialMode(enabled: boolean): CameraMode {
    if (enabled) {
      if (this.mode !== 'aerial') this.setMode('aerial');
    } else if (this.mode === 'aerial') {
      this.setMode(this.modeBeforeAerial);
    }
    return this.mode;
  }

  /** Toggle the aerial city-map fly-up (M / Tab). Returns the new mode. */
  toggleAerialMap(): CameraMode {
    if (this.mode === 'aerial') this.setMode(this.modeBeforeAerial);
    else this.setMode('aerial');
    return this.mode;
  }

  /** True while the aerial city-map mode is active (including ascent/descent). */
  isAerialMode(): boolean {
    return this.mode === 'aerial';
  }

  /** Current camera mode ('first' | 'orbit' | 'aerial'). */
  getCameraMode(): CameraMode {
    return this.mode;
  }

  /**
   * Optional manual time-of-day pin for handlebar + third-person cyclist
   * lighting. Pass null to resume automatic detection from the scene lights.
   */
  setTimeOfDay(preset: HandlebarTimeOfDay | null): void {
    this.manualTimeOfDay =
      preset === 'afternoon' || preset === 'golden' || preset === 'dusk' ? preset : null;
    this.syncTimeOfDayFromScene();
  }

  /**
   * Place the camera at an exact world pose.
   * In audit mode (or with `hold: true`) the pose is locked until
   * clearTeleport() is called; otherwise normal following resumes next frame.
   */
  teleport(x: number, z: number, yaw: number, options: CameraTeleportOptions = {}): void {
    const ground = this.getElevation ? this.getElevation(x, z) : 0;
    const height = options.height ?? EYE_HEIGHT;
    const pitch = options.pitch ?? 0;
    const hold = options.hold ?? this.auditMode;
    const targetMode = options.mode ?? (hold ? 'first' : this.mode);
    if (targetMode !== this.mode) {
      this.mode = targetMode;
      if (targetMode === 'first') this.firstInitialized = false;
      this.onModeChange?.(targetMode);
    }
    this.transition = null;
    this.tmpPos.set(x, ground + height, z);
    this.euler.set(pitch, yaw, 0, 'YXZ');
    this.tmpQuat.setFromEuler(this.euler);

    const camera = this.camera;
    camera.position.copy(this.tmpPos);
    camera.quaternion.copy(this.tmpQuat);
    this.fovCurrent = FIRST_PERSON_FOV;
    camera.fov = FIRST_PERSON_FOV;
    camera.near = this.baseNear;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);

    this.smoothYaw = yaw;
    this.smoothPitch = pitch;
    this.smoothRoll = 0;
    this.firstInitialized = true;
    this.sprintSwayEnvelope = 0;
    this.sprintFovEnvelope = 0;
    this.bridgeJointDistance = 0;
    this.bridgeJointOffset = 0;
    this.bridgeJointVelocity = 0;
    this.bridgeJointPitch = 0;
    this.bridgeJointPitchVelocity = 0;
    this.orbitEffectiveDistance = this.orbitDistance;

    this.auditPose = hold
      ? { position: this.tmpPos.clone(), quaternion: this.tmpQuat.clone() }
      : null;

    const showBar = this.mode === 'first';
    this.handlebarWeight = showBar ? 1 : 0;
    this.handlebar.setVisible(showBar);
    if (showBar) this.syncHandlebarToCamera(1);

    if (this.mode === 'orbit' && !hold) {
      const torsoX = x;
      const torsoY = ground + 1.0;
      const torsoZ = z;
      const dx = camera.position.x - torsoX;
      const dy = camera.position.y - torsoY;
      const dz = camera.position.z - torsoZ;
      if (dx * dx + dy * dy + dz * dz <= 2.2 * 2.2) {
        this.cyclist.setVisible(false);
      } else {
        const pose = this.cyclistPose;
        pose.x = x;
        pose.y = ground;
        pose.z = z;
        pose.yaw = yaw;
        pose.pitch = 0;
        pose.steerAngle = 0;
        pose.leanAngle = 0;
        pose.speed = 0;
        pose.pedalPhase = 0;
        pose.isSprinting = false;
        pose.isBraking = false;
        pose.curbBump = 0;
        this.cyclist.update(0, pose);
        this.cyclist.setVisible(true);
      }
    } else {
      this.cyclist.setVisible(false);
    }
  }

  /** Release an audit / held teleport pose and resume normal camera following. */
  clearTeleport(): void {
    this.auditPose = null;
    this.firstInitialized = false;
    this.orbitEffectiveDistance = this.orbitDistance;
  }

  /** True while a held teleport pose is active. */
  get hasHeldTeleport(): boolean {
    return this.auditPose !== null;
  }

  update(dt: number, state: BikeState): void {
    const d = clamp(dt > 0 ? dt : 0, 0, 0.1);
    // Sync handlebar/cyclist lighting from the scene's time-of-day state first
    // so audit updates (dt === 0, held auditPose) reflect preset changes.
    this.syncTimeOfDayFromScene();
    const camera = this.camera;
    const absSpeed = Math.abs(state.speed);

    // Bell ringing edge → handlebar animation.
    if (state.bellCount !== this.lastBellCount) {
      if (state.bellCount > this.lastBellCount) this.handlebar.ringBell();
      this.lastBellCount = state.bellCount;
    }

    // Audit / scripted teleport hold: keep the exact pose.
    if (this.auditPose) {
      camera.position.copy(this.auditPose.position);
      camera.quaternion.copy(this.auditPose.quaternion);
      if (camera.fov !== FIRST_PERSON_FOV || camera.near !== this.baseNear) {
        camera.fov = FIRST_PERSON_FOV;
        camera.near = this.baseNear;
        camera.updateProjectionMatrix();
      }
      camera.updateMatrixWorld(true);
      let showCyclist = false;
      if (this.mode === 'orbit') {
        const dx = camera.position.x - state.x;
        const dy = camera.position.y - (state.y + 1.0);
        const dz = camera.position.z - state.z;
        showCyclist = dx * dx + dy * dy + dz * dz > 2.2 * 2.2;
      }
      this.cyclist.setVisible(showCyclist);
      if (showCyclist) this.updateCyclistPose(d, state);
      this.sprintSwayEnvelope = 0;
      this.sprintFovEnvelope = 0;
      this.bridgeJointDistance = 0;
      this.bridgeJointOffset = 0;
      this.bridgeJointVelocity = 0;
      this.bridgeJointPitch = 0;
      this.bridgeJointPitchVelocity = 0;
      const showBar = this.mode === 'first';
      this.handlebarWeight = showBar ? 1 : 0;
      this.handlebar.setVisible(showBar);
      if (showBar) this.syncHandlebarToCamera(1);
      this.handlebar.update(d, {
        steerAngle: state.steerAngle,
        leanAngle: state.leanAngle,
        pedalPhase: state.pedalPhase,
        curbBump: state.curbBump,
        curbImpulse: state.curbImpulse,
        speed: state.speed,
        brake: state.isBraking ? 1 : 0,
        heading: state.yaw,
      });
      return;
    }

    // Standing-sprint feedback (cadence sway + damped FOV boost) is wired to
    // `state.isSprinting` and only engages above SPRINT_FEEDBACK_SPEED_MIN
    // (4.0 m/s). Disabled in audit mode and aerial overview so stationary,
    // non-sprint and audit/bench states stay at exactly 0.
    const sprintActive =
      !this.auditMode &&
      this.mode !== 'aerial' &&
      state.isSprinting &&
      absSpeed > SPRINT_FEEDBACK_SPEED_MIN;
    const sprintTarget = sprintActive ? 1 : 0;
    if (this.sprintSwayEnvelope !== sprintTarget) {
      this.sprintSwayEnvelope +=
        (sprintTarget - this.sprintSwayEnvelope) * (1 - Math.exp(-SPRINT_SWAY_RAMP_LAMBDA * d));
      if (Math.abs(this.sprintSwayEnvelope - sprintTarget) < 1e-4) {
        this.sprintSwayEnvelope = sprintTarget;
      }
    }
    if (this.sprintFovEnvelope !== sprintTarget) {
      this.sprintFovEnvelope +=
        (sprintTarget - this.sprintFovEnvelope) * (1 - Math.exp(-SPRINT_FOV_RAMP_LAMBDA * d));
      if (Math.abs(this.sprintFovEnvelope - sprintTarget) < 1e-4) {
        this.sprintFovEnvelope = sprintTarget;
      }
    }

    // Bridge expansion-joint micro-suspension (disabled in audit mode).
    if (!this.auditMode && state.onBridge && absSpeed > BRIDGE_JOINT_SPEED_MIN) {
      this.bridgeJointDistance += absSpeed * d;
      if (this.bridgeJointDistance >= BRIDGE_JOINT_SPACING) {
        this.bridgeJointDistance -= BRIDGE_JOINT_SPACING;
        const strength = clamp(absSpeed / 8, 0.65, 1.1);
        this.bridgeJointVelocity -= BRIDGE_JOINT_VERTICAL_IMPULSE * strength;
        this.bridgeJointPitchVelocity -= BRIDGE_JOINT_PITCH_IMPULSE * strength;
      }
    } else if (!state.onBridge) {
      this.bridgeJointDistance = 0;
    }
    if (
      d > 0 &&
      (this.bridgeJointOffset !== 0 ||
        this.bridgeJointVelocity !== 0 ||
        this.bridgeJointPitch !== 0 ||
        this.bridgeJointPitchVelocity !== 0)
    ) {
      // Exact analytic under-damped spring integration (stable at any dt).
      const decay = Math.exp(-BRIDGE_SPRING_DECAY * d);
      const cos = Math.cos(BRIDGE_SPRING_OMEGA_D * d);
      const sin = Math.sin(BRIDGE_SPRING_OMEGA_D * d);

      let x = this.bridgeJointOffset;
      let v = this.bridgeJointVelocity;
      let c2 = (v + BRIDGE_SPRING_DECAY * x) / BRIDGE_SPRING_OMEGA_D;
      let pos = x * cos + c2 * sin;
      let vel = -BRIDGE_SPRING_DECAY * pos + BRIDGE_SPRING_OMEGA_D * (c2 * cos - x * sin);
      let xNew = decay * pos;
      let vNew = decay * vel;
      if (Math.abs(xNew) < 1e-5 && Math.abs(vNew) < 1e-3) {
        xNew = 0;
        vNew = 0;
      }
      this.bridgeJointOffset = xNew;
      this.bridgeJointVelocity = vNew;

      x = this.bridgeJointPitch;
      v = this.bridgeJointPitchVelocity;
      c2 = (v + BRIDGE_SPRING_DECAY * x) / BRIDGE_SPRING_OMEGA_D;
      pos = x * cos + c2 * sin;
      vel = -BRIDGE_SPRING_DECAY * pos + BRIDGE_SPRING_OMEGA_D * (c2 * cos - x * sin);
      let pNew = decay * pos;
      let pvNew = decay * vel;
      if (Math.abs(pNew) < 1e-5 && Math.abs(pvNew) < 1e-3) {
        pNew = 0;
        pvNew = 0;
      }
      this.bridgeJointPitch = pNew;
      this.bridgeJointPitchVelocity = pvNew;
    }

    const desiredPos = this.desiredPos;
    const desiredQuat = this.desiredQuat;
    let desiredFov: number;

    if (this.mode === 'first') {
      const basePitch = state.pitch + this.firstPersonPitch;
      if (!this.firstInitialized) {
        this.firstInitialized = true;
        this.smoothYaw = state.yaw;
        this.smoothPitch = basePitch;
        this.smoothRoll = state.leanAngle * 0.55;
        this.bobEnergy = state.isPedaling ? 1 : 0;
      }
      this.smoothYaw = dampAngle(this.smoothYaw, state.yaw, 24, d);
      this.smoothPitch += (basePitch - this.smoothPitch) * (1 - Math.exp(-16 * d));
      const rollTarget = state.leanAngle * 0.55 - state.steerAngle * 0.05;
      this.smoothRoll += (rollTarget - this.smoothRoll) * (1 - Math.exp(-14 * d));
      this.bobEnergy += ((state.isPedaling ? 1 : 0) - this.bobEnergy) * (1 - Math.exp(-5 * d));

      const rx = Math.cos(state.yaw);
      const rz = -Math.sin(state.yaw);
      const pedalSin = Math.sin(state.pedalPhase);
      const pedalSin2 = Math.sin(state.pedalPhase * 2);
      const sprintEnv = this.sprintSwayEnvelope;
      const sway = pedalSin * 0.007 * this.bobEnergy;
      const bob = pedalSin2 * 0.009 * this.bobEnergy;
      const sprintRoll = pedalSin * SPRINT_ROLL_AMP * sprintEnv;
      const sprintLateral = pedalSin2 * SPRINT_LATERAL_AMP * sprintEnv;
      const sprintBob = pedalSin2 * SPRINT_BOB_AMP * sprintEnv;
      const lateral = sway + sprintLateral;
      desiredPos.set(
        state.x + rx * lateral,
        state.y + EYE_HEIGHT + bob + sprintBob + state.curbBump * 0.28 + this.bridgeJointOffset,
        state.z + rz * lateral,
      );
      const pitch = this.smoothPitch - state.curbBump * 0.22 + this.bridgeJointPitch;
      this.euler.set(pitch, this.smoothYaw, this.smoothRoll + sprintRoll, 'YXZ');
      desiredQuat.setFromEuler(this.euler);
      desiredFov = FIRST_PERSON_FOV;
    } else if (this.mode === 'aerial') {
      // City-map fly-up overview: north-up tilt by default (offset [0, 170, 115]).
      const target = this.aerialTarget.set(state.x, state.y, state.z);
      const altitude = clamp(this.aerialAltitude, MIN_AERIAL_ALTITUDE, MAX_AERIAL_ALTITUDE);
      const sp = Math.max(0.15, Math.sin(this.aerialPitch));
      const cp = Math.cos(this.aerialPitch);
      const slant = altitude / sp;
      const az = this.aerialYawOffset;
      desiredPos.set(
        target.x + Math.sin(az) * cp * slant,
        target.y + altitude,
        target.z + Math.cos(az) * cp * slant,
      );
      this.lookMatrix.lookAt(desiredPos, target, UP);
      desiredQuat.setFromRotationMatrix(this.lookMatrix);
      desiredFov = AERIAL_FOV;
    } else {
      // Target at rider torso height + very subtle (25%) sprint cadence hint.
      const sprintEnv = this.sprintSwayEnvelope * SPRINT_ORBIT_HINT;
      const pedalSin = Math.sin(state.pedalPhase);
      const pedalSin2 = Math.sin(state.pedalPhase * 2);
      const rx = Math.cos(state.yaw);
      const rz = -Math.sin(state.yaw);
      const lateralHint = pedalSin2 * SPRINT_LATERAL_AMP * sprintEnv;
      const verticalHint = pedalSin2 * SPRINT_BOB_AMP * sprintEnv;
      const cadenceRollHint = pedalSin * SPRINT_ROLL_AMP * sprintEnv;
      const target = this.orbitTarget.set(
        state.x + rx * lateralHint,
        state.y + 1.24 + verticalHint,
        state.z + rz * lateralHint,
      );
      const az = state.yaw + this.orbitYawOffset;
      const cp = Math.cos(this.orbitPitch);
      const sp = Math.sin(this.orbitPitch);
      const dirX = Math.sin(az) * cp;
      const dirZ = Math.cos(az) * cp;
      const userDist = this.orbitDistance;
      // Full-distance desired camera position (also the wall-ray target).
      desiredPos.set(
        target.x + dirX * userDist,
        target.y + sp * userDist,
        target.z + dirZ * userDist,
      );
      // Building-aware orbit distance clamping: lazy 2D spatial wall index,
      // zero per-frame allocations (only touched grid cells are visited).
      this.ensureWallIndex(d);
      let targetDist = userDist;
      if (this.wallIndex) {
        const hitT = this.castOrbitWallRay(
          target.x,
          target.y,
          target.z,
          desiredPos.x,
          desiredPos.y,
          desiredPos.z,
        );
        if (hitT < 1) {
          const hitDist = hitT * userDist;
          targetDist = Math.min(
            userDist,
            Math.max(WALL_CLAMP_MIN_DISTANCE, hitDist - WALL_CLAMP_PADDING),
          );
        }
      }
      if (targetDist < this.orbitEffectiveDistance) {
        this.orbitEffectiveDistance +=
          (targetDist - this.orbitEffectiveDistance) * (1 - Math.exp(-WALL_INWARD_LAMBDA * d));
      } else if (targetDist > this.orbitEffectiveDistance) {
        this.orbitEffectiveDistance +=
          (targetDist - this.orbitEffectiveDistance) * (1 - Math.exp(-WALL_OUTWARD_LAMBDA * d));
      }
      const effectiveDist = Math.min(this.orbitEffectiveDistance, userDist);
      desiredPos.set(
        target.x + dirX * effectiveDist,
        target.y + sp * effectiveDist,
        target.z + dirZ * effectiveDist,
      );
      const ground = this.getElevation ? this.getElevation(desiredPos.x, desiredPos.z) : state.y;
      const minY = ground + 0.55;
      if (desiredPos.y < minY) desiredPos.y = minY;
      this.lookMatrix.lookAt(desiredPos, target, UP);
      desiredQuat.setFromRotationMatrix(this.lookMatrix);
      if (cadenceRollHint !== 0) {
        this.euler.set(0, 0, cadenceRollHint, 'YXZ');
        this.rollQuat.setFromEuler(this.euler);
        desiredQuat.multiply(this.rollQuat);
      }
      desiredFov = ORBIT_FOV;
    }

    // Subtle speed-linked FOV widening in first/orbit: speed curve (+0..2.7°)
    // is independent of isSprinting; standing-sprint adds a damped +1.6° on
    // top (strictly 0 at <=4.0 m/s), total capped at a comfortable +4.5°.
    if (this.mode !== 'aerial' && !this.auditMode && !this.auditPose && absSpeed >= 0.2) {
      const cruiseT = clamp((absSpeed - 2.2) / (8.0 - 2.2), 0, 1);
      const cruiseS = cruiseT * cruiseT * (3 - 2 * cruiseT);
      const overCruiseT = clamp((absSpeed - 8.0) / (11.5 - 8.0), 0, 1);
      const overCruiseS = overCruiseT * overCruiseT * (3 - 2 * overCruiseT);
      const speedBoost = cruiseS * 2.0 + overCruiseS * 0.7;
      const sprintBoost = this.sprintFovEnvelope * SPRINT_FOV_BOOST_DEG;
      desiredFov += clamp(speedBoost + sprintBoost, 0, 4.5);
    }

    let targetFov = desiredFov;
    let snapFov = false;
    let firstWeight: number;
    if (this.transition) {
      this.transition.t += d;
      const u = clamp(this.transition.t / this.transition.duration, 0, 1);
      // C2 quintic smootherstep.
      const k = u * u * u * (u * (u * 6 - 15) + 10);
      camera.position.lerpVectors(this.transition.fromPos, desiredPos, k);
      if (this.transition.arcLift > 0) {
        // Gentle vertical arc lift so aerial fly-ups/swoops clear mid-scene geometry.
        camera.position.y += Math.sin(Math.PI * k) * this.transition.arcLift;
      }
      camera.quaternion.copy(this.transition.fromQuat).slerp(desiredQuat, k);
      targetFov = this.transition.fromFov + (desiredFov - this.transition.fromFov) * k;
      const targetWeight = this.transition.toMode === 'first' ? 1 : 0;
      firstWeight = this.transition.fromWeight + (targetWeight - this.transition.fromWeight) * k;
      if (u >= 1) {
        // Settle exactly on the target pose + FOV on the completion frame.
        this.transition = null;
        firstWeight = targetWeight;
        targetFov = desiredFov;
        snapFov = true;
      }
    } else {
      camera.position.copy(desiredPos);
      camera.quaternion.copy(desiredQuat);
      firstWeight = this.mode === 'first' ? 1 : 0;
    }

    // Exponentially damp FOV; skip projection-matrix work while settled.
    if (snapFov) {
      this.fovCurrent = targetFov;
    } else {
      this.fovCurrent += (targetFov - this.fovCurrent) * (1 - Math.exp(-FOV_DAMP_LAMBDA * d));
    }
    let projectionDirty = false;
    if (Math.abs(this.fovCurrent - camera.fov) > 1e-3) {
      camera.fov = this.fovCurrent;
      projectionDirty = true;
    }

    // Aerial altitude uses a raised near plane for depth precision; blend back
    // to the close first-person near plane as the camera swoops down.
    const aerialInvolved =
      this.mode === 'aerial' ||
      (this.transition !== null &&
        (this.transition.toMode === 'aerial' || this.transition.fromMode === 'aerial'));
    let desiredNear = this.baseNear;
    if (aerialInvolved) {
      const ground = this.getElevation
        ? this.getElevation(camera.position.x, camera.position.z)
        : state.y;
      const altitude = Math.max(0, camera.position.y - ground);
      const altBlend = clamp((altitude - 10) / 50, 0, 1);
      desiredNear = this.baseNear + altBlend * (1.0 - this.baseNear);
    }
    if (Math.abs(camera.near - desiredNear) > 1e-3) {
      camera.near = desiredNear;
      projectionDirty = true;
    }
    if (projectionDirty) camera.updateProjectionMatrix();

    camera.updateMatrixWorld(true);

    // Third-person cyclist: only visible in orbit mode and only once the
    // camera clears the rider torso (never clips the 1st-person lens).
    const torsoDx = camera.position.x - state.x;
    const torsoDy = camera.position.y - (state.y + 1.0);
    const torsoDz = camera.position.z - state.z;
    const distSq = torsoDx * torsoDx + torsoDy * torsoDy + torsoDz * torsoDz;
    let showCyclist: boolean;
    if (this.transition === null && this.mode === 'orbit') {
      showCyclist = distSq > 1.35 * 1.35;
    } else if (
      this.transition !== null &&
      (this.transition.fromMode === 'orbit' || this.transition.toMode === 'orbit')
    ) {
      showCyclist = distSq > 2.2 * 2.2;
    } else {
      showCyclist = false;
    }
    this.cyclist.setVisible(showCyclist);
    if (showCyclist) this.updateCyclistPose(d, state);

    this.handlebarWeight = firstWeight;
    const showBar = firstWeight > 0.02;
    this.handlebar.setVisible(showBar);
    if (showBar) this.syncHandlebarToCamera(firstWeight);
    this.handlebar.update(d, {
      steerAngle: state.steerAngle,
      leanAngle: state.leanAngle,
      pedalPhase: state.pedalPhase,
      curbBump: state.curbBump,
      curbImpulse: state.curbImpulse,
      speed: state.speed,
      brake: state.isBraking ? 1 : 0,
      heading: state.yaw,
    });
  }

  /** Project the handlebar root into world space using the camera's world matrix. */
  private syncHandlebarToCamera(weight = 1): void {
    const camera = this.camera;
    const w = clamp(weight, 0, 1);
    // Slide the handlebar down/out of frame smoothly while fading to hidden.
    const drop = (1 - w) * 0.45;
    this.tmpPos.copy(this.handlebar.localOffset);
    this.tmpPos.y -= drop;
    this.tmpPos.applyMatrix4(camera.matrixWorld);
    camera.getWorldQuaternion(this.tmpQuat);
    this.handlebar.group.position.copy(this.tmpPos);
    this.handlebar.group.quaternion.copy(this.tmpQuat);
    this.handlebar.group.updateMatrixWorld(true);
  }

  /** Copy live bike state into the reusable pose scratch and update the cyclist. */
  private updateCyclistPose(d: number, state: BikeState): void {
    const pose = this.cyclistPose;
    pose.x = state.x;
    pose.y = state.y;
    pose.z = state.z;
    pose.yaw = state.yaw;
    pose.pitch = state.pitch;
    pose.steerAngle = state.steerAngle;
    pose.leanAngle = state.leanAngle;
    pose.speed = state.speed;
    pose.pedalPhase = state.pedalPhase;
    pose.isSprinting = state.isSprinting;
    pose.isBraking = state.isBraking;
    pose.curbBump = state.curbBump;
    this.cyclist.update(d, pose);
  }

  /**
   * Zero-allocation scene time-of-day detection + handlebar/cyclist sync.
   * Reads properties already applied by atmosphere.setTimeOfDay() (called
   * before cameraRig.update()), so dusk/golden lighting lands on the first
   * render even when dt === 0 and a teleport pose is held.
   */
  private syncTimeOfDayFromScene(): void {
    let resolved: HandlebarTimeOfDay;
    if (this.manualTimeOfDay !== null) {
      resolved = this.manualTimeOfDay;
    } else {
      resolved = 'afternoon';
      const scene = (this.sceneRoot ?? this.handlebar.group.parent) as THREE.Scene | null;
      if (scene) {
        let isDusk =
          typeof scene.environmentIntensity === 'number' && scene.environmentIntensity < 0.45;
        if (!isDusk) {
          // Fallback: dusk collapses the sun light (~0.217 < 0.35).
          const children = scene.children;
          for (let i = 0; i < children.length; i++) {
            const directional = children[i]! as THREE.DirectionalLight;
            if (directional.isDirectionalLight && directional.intensity < 0.35) {
              isDusk = true;
              break;
            }
          }
        }
        if (isDusk) {
          resolved = 'dusk';
        } else {
          let isGolden = false;
          const fog = scene.fog;
          if (fog && fog.color && fog.color.r > fog.color.b + 0.04) {
            isGolden = true;
          }
          if (!isGolden) {
            // Fallback: warm rose hemisphere light vs afternoon blue sky.
            const children = scene.children;
            for (let i = 0; i < children.length; i++) {
              const hemi = children[i]! as THREE.HemisphereLight;
              if (hemi.isHemisphereLight && hemi.color.r > hemi.color.b * 0.88) {
                isGolden = true;
                break;
              }
            }
          }
          if (isGolden) resolved = 'golden';
        }
      }
    }
    if (resolved !== this.appliedTimeOfDay) {
      this.appliedTimeOfDay = resolved;
      this.handlebar.setTimeOfDay(resolved);
      this.cyclist.setTimeOfDay(resolved);
    }
  }

  /* -------------------- building-aware orbit clamping ------------------ */

  /**
   * Lazily build the 2D wall-segment index once, on the first orbit update.
   * If `yutai-buildings` is not in the scene yet, retry cheaply every
   * WALL_INDEX_RETRY_DELAY seconds; an empty scene root disables the index.
   */
  private ensureWallIndex(d: number): void {
    if (this.wallIndexBuilt) return;
    const root = this.sceneRoot;
    if (!root) {
      this.wallIndexBuilt = true;
      return;
    }
    if (this.wallIndexRetryTimer > 0) {
      this.wallIndexRetryTimer -= d;
      if (this.wallIndexRetryTimer > 0) return;
    }
    const buildings = root.getObjectByName('yutai-buildings');
    if (!buildings) {
      if (root.children.length === 0) {
        this.wallIndexBuilt = true;
        return;
      }
      this.wallIndexRetryTimer = WALL_INDEX_RETRY_DELAY;
      return;
    }
    this.wallIndex = this.buildWallSegmentIndex(buildings, root);
    this.wallIndexBuilt = true;
  }

  /**
   * Extract compact near-vertical wall segments from castShadow building meshes
   * (walls / roofs / realFacade — signs, windows, trim skipped) plus the
   * compound wall meshes under `yutai-blocks`, bucketed into 16 m grid cells.
   * One-time build; allocation-heavy structures are temporary.
   */
  private buildWallSegmentIndex(
    buildings: THREE.Object3D,
    root: THREE.Object3D,
  ): WallSegmentIndex | null {
    const meshes: THREE.Mesh[] = [];
    buildings.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (mesh.isMesh && mesh.castShadow === true) meshes.push(mesh);
    });
    const blocks = root.getObjectByName('yutai-blocks');
    if (blocks) {
      blocks.traverse((object) => {
        const mesh = object as THREE.Mesh;
        if (
          mesh.isMesh &&
          (mesh.name === 'compound-wall-brick' || mesh.name === 'compound-wall-iron')
        ) {
          meshes.push(mesh);
        }
      });
    }
    if (meshes.length === 0) return null;

    // Flat [ax, az, bx, bz, minY, maxY] * segmentCount.
    const segData: number[] = [];

    for (let mi = 0; mi < meshes.length; mi++) {
      const mesh = meshes[mi]!;
      const geometry = mesh.geometry as THREE.BufferGeometry | undefined;
      if (!geometry) continue;
      const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
      if (!posAttr || !posAttr.array) continue;
      const stride = posAttr.itemSize;
      if (stride < 3) continue;
      const pos = posAttr.array;
      const indexAttr = geometry.getIndex();
      const index = indexAttr && indexAttr.array ? indexAttr.array : null;
      const triCount = index
        ? Math.floor(index.length / 3)
        : Math.floor(posAttr.count / 3);

      mesh.updateWorldMatrix(true, false);
      const m = mesh.matrixWorld.elements;
      const identity =
        m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 0 &&
        m[4] === 0 && m[5] === 1 && m[6] === 0 && m[7] === 0 &&
        m[8] === 0 && m[9] === 0 && m[10] === 1 && m[11] === 0 &&
        m[12] === 0 && m[13] === 0 && m[14] === 0 && m[15] === 1;

      for (let t = 0; t < triCount; t++) {
        const i0 = index ? index[t * 3]! : t * 3;
        const i1 = index ? index[t * 3 + 1]! : t * 3 + 1;
        const i2 = index ? index[t * 3 + 2]! : t * 3 + 2;
        const p0 = i0 * stride;
        const p1 = i1 * stride;
        const p2 = i2 * stride;
        let x0 = pos[p0]!;
        let y0 = pos[p0 + 1]!;
        let z0 = pos[p0 + 2]!;
        let x1 = pos[p1]!;
        let y1 = pos[p1 + 1]!;
        let z1 = pos[p1 + 2]!;
        let x2 = pos[p2]!;
        let y2 = pos[p2 + 1]!;
        let z2 = pos[p2 + 2]!;
        if (!identity) {
          let tx = m[0]! * x0 + m[4]! * y0 + m[8]! * z0 + m[12]!;
          let ty = m[1]! * x0 + m[5]! * y0 + m[9]! * z0 + m[13]!;
          let tz = m[2]! * x0 + m[6]! * y0 + m[10]! * z0 + m[14]!;
          x0 = tx;
          y0 = ty;
          z0 = tz;
          tx = m[0]! * x1 + m[4]! * y1 + m[8]! * z1 + m[12]!;
          ty = m[1]! * x1 + m[5]! * y1 + m[9]! * z1 + m[13]!;
          tz = m[2]! * x1 + m[6]! * y1 + m[10]! * z1 + m[14]!;
          x1 = tx;
          y1 = ty;
          z1 = tz;
          tx = m[0]! * x2 + m[4]! * y2 + m[8]! * z2 + m[12]!;
          ty = m[1]! * x2 + m[5]! * y2 + m[9]! * z2 + m[13]!;
          tz = m[2]! * x2 + m[6]! * y2 + m[10]! * z2 + m[14]!;
          x2 = tx;
          y2 = ty;
          z2 = tz;
        }

        // Cheap vertical-span pre-check (walls / realFacade > 1.2 m).
        let minY = y0 < y1 ? y0 : y1;
        if (y2 < minY) minY = y2;
        let maxY = y0 > y1 ? y0 : y1;
        if (y2 > maxY) maxY = y2;
        if (maxY - minY <= WALL_INDEX_MIN_HEIGHT) continue;

        // Face normal (unnormalised): skip floors/roofs (|ny| >= 0.45).
        const ux = x1 - x0;
        const uy = y1 - y0;
        const uz = z1 - z0;
        const vx = x2 - x0;
        const vy = y2 - y0;
        const vz = z2 - z0;
        const nx = uy * vz - uz * vy;
        const ny = uz * vx - ux * vz;
        const nz = ux * vy - uy * vx;
        const lenSq = nx * nx + ny * ny + nz * nz;
        if (lenSq <= 1e-9) continue;
        if (ny * ny >= WALL_INDEX_MAX_NORMAL_Y_SQ * lenSq) continue;

        // Horizontal projection: pick the widest pair of xz corners.
        const dx01 = x1 - x0;
        const dz01 = z1 - z0;
        const dx12 = x2 - x1;
        const dz12 = z2 - z1;
        const dx20 = x0 - x2;
        const dz20 = z0 - z2;
        const d01 = dx01 * dx01 + dz01 * dz01;
        const d12 = dx12 * dx12 + dz12 * dz12;
        const d20 = dx20 * dx20 + dz20 * dz20;
        let ax: number;
        let az: number;
        let bx: number;
        let bz: number;
        let segLenSq: number;
        if (d01 >= d12 && d01 >= d20) {
          ax = x0;
          az = z0;
          bx = x1;
          bz = z1;
          segLenSq = d01;
        } else if (d12 >= d20) {
          ax = x1;
          az = z1;
          bx = x2;
          bz = z2;
          segLenSq = d12;
        } else {
          ax = x2;
          az = z2;
          bx = x0;
          bz = z0;
          segLenSq = d20;
        }
        // Skip micro-segments (< 0.35 m) to keep the index small and fast.
        if (segLenSq < WALL_INDEX_MIN_SEG_LEN_SQ) continue;

        if (ax > bx || (ax === bx && az > bz)) {
          const sx = ax;
          ax = bx;
          bx = sx;
          const sz = az;
          az = bz;
          bz = sz;
        }

        // Merge consecutive quads (same horizontal edge, touching/overlapping
        // y bands): collapses the duplicate quad triangles and joins the AO +
        // upper wall bands in place with zero allocations.
        const last = segData.length - 6;
        if (
          last >= 0 &&
          Math.abs(segData[last]! - ax) < 1e-3 &&
          Math.abs(segData[last + 1]! - az) < 1e-3 &&
          Math.abs(segData[last + 2]! - bx) < 1e-3 &&
          Math.abs(segData[last + 3]! - bz) < 1e-3 &&
          minY <= segData[last + 5]! + 0.06 &&
          maxY >= segData[last + 4]! - 0.06
        ) {
          if (minY < segData[last + 4]!) segData[last + 4] = minY;
          if (maxY > segData[last + 5]!) segData[last + 5] = maxY;
          continue;
        }
        segData.push(ax, az, bx, bz, minY, maxY);
      }
    }

    const segCount = Math.floor(segData.length / 6);
    if (segCount === 0) return null;

    // World bounds of extracted segments (grid origin aligned to 16 m).
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < segData.length; i += 6) {
      const ax = segData[i]!;
      const az = segData[i + 1]!;
      const bx = segData[i + 2]!;
      const bz = segData[i + 3]!;
      if (ax < minX) minX = ax;
      if (bx < minX) minX = bx;
      if (ax > maxX) maxX = ax;
      if (bx > maxX) maxX = bx;
      if (az < minZ) minZ = az;
      if (bz < minZ) minZ = bz;
      if (az > maxZ) maxZ = az;
      if (bz > maxZ) maxZ = bz;
    }
    const cellSize = WALL_INDEX_CELL_SIZE;
    const originX = Math.floor(minX / cellSize) * cellSize;
    const originZ = Math.floor(minZ / cellSize) * cellSize;
    const cols = Math.max(1, Math.floor((maxX - originX) / cellSize) + 1);
    const rows = Math.max(1, Math.floor((maxZ - originZ) / cellSize) + 1);
    const cellCount = cols * rows;

    // Pass 1: count segment entries per grid cell.
    const cellCounts = new Int32Array(cellCount);
    for (let s = 0; s < segCount; s++) {
      const base = s * 6;
      const ax = segData[base]!;
      const az = segData[base + 1]!;
      const bx = segData[base + 2]!;
      const bz = segData[base + 3]!;
      let c0 = Math.floor((Math.min(ax, bx) - originX) / cellSize);
      let c1 = Math.floor((Math.max(ax, bx) - originX) / cellSize);
      let r0 = Math.floor((Math.min(az, bz) - originZ) / cellSize);
      let r1 = Math.floor((Math.max(az, bz) - originZ) / cellSize);
      if (c0 < 0) c0 = 0;
      if (r0 < 0) r0 = 0;
      if (c1 >= cols) c1 = cols - 1;
      if (r1 >= rows) r1 = rows - 1;
      for (let r = r0; r <= r1; r++) {
        const rowBase = r * cols;
        for (let c = c0; c <= c1; c++) cellCounts[rowBase + c]!++;
      }
    }

    // CSR prefix sums.
    const cellOffsets = new Int32Array(cellCount + 1);
    let total = 0;
    for (let i = 0; i < cellCount; i++) {
      cellOffsets[i] = total;
      total += cellCounts[i]!;
    }
    cellOffsets[cellCount] = total;

    // Pass 2: scatter segment indices into CSR storage (reuse cellCounts as cursors).
    const cellSegments = new Int32Array(total);
    cellCounts.fill(0);
    for (let s = 0; s < segCount; s++) {
      const base = s * 6;
      const ax = segData[base]!;
      const az = segData[base + 1]!;
      const bx = segData[base + 2]!;
      const bz = segData[base + 3]!;
      let c0 = Math.floor((Math.min(ax, bx) - originX) / cellSize);
      let c1 = Math.floor((Math.max(ax, bx) - originX) / cellSize);
      let r0 = Math.floor((Math.min(az, bz) - originZ) / cellSize);
      let r1 = Math.floor((Math.max(az, bz) - originZ) / cellSize);
      if (c0 < 0) c0 = 0;
      if (r0 < 0) r0 = 0;
      if (c1 >= cols) c1 = cols - 1;
      if (r1 >= rows) r1 = rows - 1;
      for (let r = r0; r <= r1; r++) {
        const rowBase = r * cols;
        for (let c = c0; c <= c1; c++) {
          const cell = rowBase + c;
          const cursor = cellCounts[cell]!;
          cellSegments[cellOffsets[cell]! + cursor] = s;
          cellCounts[cell] = cursor + 1;
        }
      }
    }

    return {
      cellSize,
      originX,
      originZ,
      cols,
      rows,
      cellOffsets,
      cellSegments,
      segments: new Float32Array(segData),
      segGen: new Int32Array(segCount),
      generation: 0,
    };
  }

  /**
   * Walk only the grid cells touched by the 2D ray from the rider target to
   * the desired orbit camera position, testing near-vertical wall segments
   * whose [minY - 0.15, maxY + 0.15] band overlaps the ray's y(t) height.
   * Returns the nearest hit fraction in (0, 1), or 1 when unobstructed.
   * Zero allocations; per-segment generation stamps dedupe across cells.
   */
  private castOrbitWallRay(
    ox: number,
    oy: number,
    oz: number,
    ex: number,
    ey: number,
    ez: number,
  ): number {
    const idx = this.wallIndex;
    if (!idx) return 1;
    const rx = ex - ox;
    const rz = ez - oz;
    if (rx * rx + rz * rz < 1e-8) return 1;
    const cellSize = idx.cellSize;
    const originX = idx.originX;
    const originZ = idx.originZ;
    const cols = idx.cols;
    const rows = idx.rows;
    const cellOffsets = idx.cellOffsets;
    const cellSegments = idx.cellSegments;
    const segments = idx.segments;
    const segGen = idx.segGen;

    let gen = idx.generation + 1;
    if (gen >= 0x7fffffff) {
      segGen.fill(0);
      gen = 1;
    }
    idx.generation = gen;

    let cx = Math.floor((ox - originX) / cellSize);
    let cz = Math.floor((oz - originZ) / cellSize);
    let stepX = 0;
    let stepZ = 0;
    let tMaxX: number;
    let tMaxZ: number;
    let tDeltaX = Infinity;
    let tDeltaZ = Infinity;
    if (rx > 0) {
      stepX = 1;
      tMaxX = (originX + (cx + 1) * cellSize - ox) / rx;
      tDeltaX = cellSize / rx;
    } else if (rx < 0) {
      stepX = -1;
      tMaxX = (originX + cx * cellSize - ox) / rx;
      tDeltaX = -cellSize / rx;
    } else {
      tMaxX = Infinity;
    }
    if (rz > 0) {
      stepZ = 1;
      tMaxZ = (originZ + (cz + 1) * cellSize - oz) / rz;
      tDeltaZ = cellSize / rz;
    } else if (rz < 0) {
      stepZ = -1;
      tMaxZ = (originZ + cz * cellSize - oz) / rz;
      tDeltaZ = -cellSize / rz;
    } else {
      tMaxZ = Infinity;
    }

    const dy = ey - oy;
    let bestT = 1;
    const maxSteps = cols + rows + 8;
    for (let iter = 0; iter < maxSteps; iter++) {
      if (cx >= 0 && cx < cols && cz >= 0 && cz < rows) {
        const cell = cz * cols + cx;
        const start = cellOffsets[cell]!;
        const end = cellOffsets[cell + 1]!;
        for (let k = start; k < end; k++) {
          const segIdx = cellSegments[k]!;
          if (segGen[segIdx] === gen) continue;
          segGen[segIdx] = gen;
          const base = segIdx * 6;
          const ax = segments[base]!;
          const az = segments[base + 1]!;
          const bx = segments[base + 2]!;
          const bz = segments[base + 3]!;
          const sx = bx - ax;
          const sz = bz - az;
          const denom = rx * sz - rz * sx;
          if (denom > -1e-9 && denom < 1e-9) continue;
          const qx = ax - ox;
          const qz = az - oz;
          const t = (qx * sz - qz * sx) / denom;
          if (t <= 0 || t >= bestT) continue;
          const u = (qx * rz - qz * rx) / denom;
          if (u < 0 || u > 1) continue;
          const rayY = oy + dy * t;
          if (rayY < segments[base + 4]! - WALL_RAY_Y_MARGIN) continue;
          if (rayY > segments[base + 5]! + WALL_RAY_Y_MARGIN) continue;
          bestT = t;
        }
      }
      if (tMaxX < tMaxZ) {
        if (tMaxX >= bestT) break;
        cx += stepX;
        tMaxX += tDeltaX;
      } else {
        if (tMaxZ >= bestT) break;
        cz += stepZ;
        tMaxZ += tDeltaZ;
      }
    }
    return bestT;
  }

  dispose(): void {
    if (this.bindKeys && this.keyTarget) this.keyTarget.removeEventListener('keydown', this.handleKeyDown);
    if (this.domElement) {
      this.domElement.removeEventListener('pointerdown', this.handlePointerDown);
      this.domElement.removeEventListener('pointermove', this.handlePointerMove);
      this.domElement.removeEventListener('pointerup', this.handlePointerUp);
      this.domElement.removeEventListener('pointercancel', this.handlePointerUp);
      this.domElement.removeEventListener('wheel', this.handleWheel);
    }
    this.wallIndex = null;
    this.wallIndexBuilt = true;
    if (this.cyclist.group.parent) this.cyclist.group.parent.remove(this.cyclist.group);
    this.cyclist.dispose();
    if (this.ownsHandlebar) this.handlebar.dispose();
    else this.handlebar.setVisible(false);
  }

  /* ----------------------------- events ---------------------------- */

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat) return;
    if (isTypingTarget(event.target)) return;
    if (typeof document !== 'undefined' && isTypingTarget(document.activeElement)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.code === 'KeyC') {
      this.toggleMode();
      return;
    }
    // Leave Shift+Tab to the browser for reverse keyboard focus navigation.
    if (event.code === 'Tab' && event.shiftKey) return;
    if (event.code === 'KeyM' || event.code === 'Tab') {
      // Tab toggles the aerial city-map fly-up instead of moving focus.
      event.preventDefault();
      this.toggleAerialMap();
    }
  };

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (this.mode !== 'orbit' && this.mode !== 'aerial') return;
    if (!this.domElement || event.button !== 0) return;
    this.dragging = true;
    this.pointerId = event.pointerId;
    this.lastPointerX = event.clientX;
    this.lastPointerY = event.clientY;
    try {
      this.domElement.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort (e.g. synthetic events in tests).
    }
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (!this.dragging || event.pointerId !== this.pointerId) return;
    const dx = event.clientX - this.lastPointerX;
    const dy = event.clientY - this.lastPointerY;
    this.lastPointerX = event.clientX;
    this.lastPointerY = event.clientY;
    if (this.mode === 'aerial') {
      this.aerialYawOffset -= dx * 0.005;
      this.aerialPitch = clamp(this.aerialPitch + dy * 0.004, MIN_AERIAL_PITCH, MAX_AERIAL_PITCH);
      return;
    }
    this.orbitUserDragged = true;
    this.orbitYawOffset -= dx * 0.006;
    this.orbitPitch = clamp(this.orbitPitch + dy * 0.004, MIN_ORBIT_PITCH, MAX_ORBIT_PITCH);
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (!this.dragging || event.pointerId !== this.pointerId) return;
    this.dragging = false;
    this.pointerId = -1;
    if (this.domElement) {
      try {
        this.domElement.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore if capture was never granted.
      }
    }
  };

  private readonly handleWheel = (event: WheelEvent): void => {
    if (this.mode === 'aerial') {
      event.preventDefault();
      this.aerialAltitude = clamp(
        this.aerialAltitude * Math.exp(event.deltaY * 0.0012),
        MIN_AERIAL_ALTITUDE,
        MAX_AERIAL_ALTITUDE,
      );
      return;
    }
    if (this.mode !== 'orbit') return;
    event.preventDefault();
    this.orbitDistance = clamp(
      this.orbitDistance * Math.exp(event.deltaY * 0.0012),
      MIN_ORBIT_DISTANCE,
      MAX_ORBIT_DISTANCE,
    );
  };
}

export function createCameraRig(options: CameraRigOptions): CameraRig {
  return new CameraRig(options);
}
