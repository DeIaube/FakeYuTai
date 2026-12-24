/**
 * 180×180 2D Canvas minimap (top-right glass panel) for Bike Around Yutai.
 *
 * Rider-centred, north-up by default (optional heading-up). Draws:
 *   - real road network polylines (tiered casing + rim + fill: warm gold-rimmed
 *     white boulevards over quiet secondary streets and alleys)
 *   - soft green park / plaza lawn zones around civic landmarks
 *   - jade Xizhi River canal ribbon (crisp double shoreline, shallow bank band,
 *     flow sheen) plus bridge span symbols (deck, abutment brackets, and pier
 *     ticks that split the 西支河 crossing into its three stone-arch spans)
 *   - compact 2-char landmark POI micro-dots (`广场 / 大桥 / 飞跃 / 县府 /
 *     市民`) with halo-stroked labels, rim-clamped at their true bearing when
 *     off-view, plus the Sinopec fuel-badge pin with pill-backed labels
 *   - warm amber breadcrumb trail, feathered heading view cone + arrow, compass
 *     ring with an `N` badge and a compact scale bar
 *
 * The canvas backs at ≥ 2× device resolution (even at DPR 1 headless captures)
 * for crisp supersampled type and vectors. The static map is pre-rendered into
 * a rider-centred tile at 1:1 backing-canvas device pixels and only rebuilt
 * after meaningful travel; the backdrop, vignette, compass chrome, rider
 * cone/arrow, pin sprites and POI sprites are also baked into DPR-aware
 * offscreen canvases whenever the data, size or DPR changes. Each frame only
 * blits those caches plus a handful of overlays using preallocated scratch
 * buffers, so updating at 60 fps does zero heap allocations and no
 * gradient/measureText work.
 *
 * Data is structurally compatible with City IR records: a route's `points`
 * only needs `{ x, z }` (extra fields like `y` are ignored).
 */

export interface MinimapPoint {
  x: number;
  z: number;
}

export interface MinimapRoute {
  points: readonly MinimapPoint[];
  /** Visual width in metres (optional; defaults derive from `kind`). */
  width?: number;
  kind?: string;
  name?: string;
}

export interface MinimapArea {
  points: readonly MinimapPoint[];
  kind?: string;
}

export interface MinimapLandmark {
  id?: string;
  name: string;
  x: number;
  z: number;
  color?: string;
}

export interface MinimapBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface MinimapData {
  roads: readonly MinimapRoute[];
  /** Filled water bodies (river polygons, ponds). */
  waterPolygons?: readonly MinimapArea[];
  /** Water channel centerlines (drawn as wide blue lines). */
  waterLines?: readonly MinimapRoute[];
  landmarks?: readonly MinimapLandmark[];
  /** Optional rideable bounds drawn as a dashed outline. */
  bounds?: MinimapBounds;
}

export interface MinimapOptions {
  data?: MinimapData;
  /** Mount element; defaults to document.body. */
  mount?: HTMLElement;
  /** Logical canvas size in CSS pixels. Default 180. */
  size?: number;
  /** Half-extent of the visible window around the rider (metres). Default 80. */
  viewRadius?: number;
  /** Rotate the map so the rider's heading points up. Default false (north-up). */
  headingUp?: boolean;
  /** Draw landmark labels. Default true. */
  showLabels?: boolean;
  /** ?bot=audit flag (stored on the root data attribute). */
  auditMode?: boolean;
  /** Cap for the rider-centred static map tile cache (pixels). Default 2048. */
  maxCachePixels?: number;
}

const EMPTY_DATA: MinimapData = { roads: [], waterPolygons: [], waterLines: [], landmarks: [] };
const TRAIL_MAX_POINTS = 25;
const TRAIL_MIN_STEP = 1.4;
const FONT_SANS = '-apple-system, "PingFang SC", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif';
const LABEL_FONT = `600 10px ${FONT_SANS}`;
const NORTH_FONT = '700 9px -apple-system, "Helvetica Neue", Arial, sans-serif';
const SCALE_FONT = '700 8px -apple-system, "Helvetica Neue", Arial, sans-serif';

const TWO_PI = Math.PI * 2;

/* Compass chrome geometry (logical px inset from the panel edge).
 * The panel + canvas clip to a 22px rounded rect, so the `N` badge rides the
 * ring centre line at RING_INSET but is pulled a further 4px inward
 * (NORTH_BADGE_INSET = 15): outer badge edge = 7.8 + 0.5 stroke → 8.3px, giving
 * ≥ 6.7px clearance from every flat edge (and clear of the 21px inner corner
 * arcs) at every heading angle and at both DPR 1 and DPR 2. */
const RING_INSET = 11;
const NORTH_BADGE_INSET = 15;
const NORTH_BADGE_RADIUS = 7.8;
const NORTH_BADGE_STROKE = 1;
/** Collision reservation half-extent for the N badge (radius + stroke + 2px pad). */
const NORTH_BADGE_RESERVE_HALF = NORTH_BADGE_RADIUS + NORTH_BADGE_STROKE * 0.5 + 2.2;

/** Snap a logical length to the device pixel grid (DPR 2 → 0.5px). */
function snapToDevicePixel(value: number, dpr: number): number {
  return Math.round(value * dpr) / dpr;
}

/**
 * Backing-canvas DPR: always at least 2× so even headless DPR 1 captures
 * (1280×800 audit shots) render 2× supersampled lines, sprites and type
 * instead of CSS-upscaled softness. Native DPR is capped at 2 to bound cost.
 */
function resolveBackingDpr(): number {
  const native = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  return Math.max(2, Math.min(native, 2));
}

/* Rider-centred static map tile cache. Tile pixels are 1:1 with backing-canvas
 * device pixels (screen px/m × backing DPR) while the tile is centred on the
 * rider, and the tile only rebuilds after the rider travels beyond the
 * threshold below, so road/river strokes stay razor sharp without per-frame
 * world rendering. */
const TILE_REBUILD_FACTOR = 0.35;
const TILE_EXTRA_PAD_M = 8;
const TILE_CULL_PAD_M = 34;

/* Compact 2-character POI layer for the five core Yutai landmarks. */
const POI_LABELS: Readonly<Record<string, string>> = {
  xiaoxian_square: '广场',
  huling2_xizhi_bridge: '大桥',
  renmin_plaza_feiyue_era: '飞跃',
  yutai_county_government: '县府',
  yutai_civic_center: '市民',
};
const POI_LABEL_FONT = `700 10px ${FONT_SANS}`;
const POI_LABEL_FILL = 'rgba(248, 252, 255, 0.98)';
const POI_LABEL_HALO = 'rgba(3, 9, 15, 0.92)';
const POI_LABEL_STROKE_W = 2.8;
const POI_LABEL_PAD = 4;
const POI_LABEL_H = 12;
const POI_SAFE_EDGE = 5;
const POI_PANEL_RADIUS = 22;
const POI_DOT_SPRITE_HALF = 8;
/** Halo-inclusive marker reservation half-extent for collision tests. */
const POI_MARKER_HALF = 4.8;
/** Rim-clamped markers ride this far inside the panel edge (half - 20). */
const POI_RIM_INSET = 20;
const POI_RIM_STEP = (2 * Math.PI) / 180;
const POI_RIM_MAX_SWEEP = Math.PI * 0.6;
const POI_TICK_INNER = 4.4;
const POI_TICK_OUTER = 7.2;
const POI_TICK_DARK = 'rgba(3, 9, 15, 0.85)';
/** Centred rider chevron reservation half-extent for label avoidance. */
const POI_ARROW_RESERVE_HALF = 11;
/** Label anchor candidates: [ax, ay, gap] triplets — near ring first, then
 * progressively farther rings (with a thin leader line) for dense clusters. */
const POI_CANDIDATES = new Float32Array([
  1, 0, 7,
  -1, 0, 7,
  0, -1, 7,
  0, 1, 7,
  1, -1, 7,
  -1, -1, 7,
  1, 1, 7,
  -1, 1, 7,
  1, 0, 16,
  -1, 0, 16,
  0, -1, 16,
  0, 1, 16,
  1, -1, 16,
  -1, -1, 16,
  1, 1, 16,
  -1, 1, 16,
  1, 0, 26,
  -1, 0, 26,
  0, -1, 26,
  0, 1, 26,
  1, -1, 26,
  -1, -1, 26,
  1, 1, 26,
  -1, 1, 26,
]);
const POI_CANDIDATE_COUNT = POI_CANDIDATES.length / 3;
/** Distance (px) beyond which a thin leader connects dot → far POI label. */
const POI_LEADER_DIST_SQ = 11 * 11;

/* Label pill layout (logical px). Text widths are measured once per data/size
 * change in rebuildLandmarkMeta — never per frame. */
const LABEL_PILL_H = 16;
const LABEL_PAD_X = 6;
const LABEL_DOT_R = 1.9;
const LABEL_DOT_GAP = 4;
const LABEL_GAP = 9;
const LABEL_EDGE = 5;
/** X offset of text inside a pill: padX + dot diameter + gap. */
const LABEL_TEXT_OFFSET = LABEL_PAD_X + LABEL_DOT_R * 2 + LABEL_DOT_GAP;
/** Distance (px) beyond which a thin leader line connects pin → pill. */
const LEADER_DIST_SQ = 11 * 11;

/* Pin geometry. Sprites are PIN_SPRITE_HALF*2 logical px square, baked at
 * device resolution so DPR 1 & DPR 2 both blit 1:1 device pixels. */
const PIN_SPRITE_HALF = 14;
const PIN_RECT_HALF = 6.5;

/* Heading smoothing: shortest-angle exponential ease for small riding jitter,
 * with an instant snap on first frame / teleports / large direction jumps. */
const YAW_SMOOTH_FACTOR = 0.42;
const YAW_SNAP_ANGLE = 0.85;
const YAW_SNAP_DIST_FACTOR = 0.25;

/* Label anchor candidates: [ax, ay, gap] triplets. ax ∈ {-1,0,1} picks
 * left/centre/right, ay ∈ {-1,0,1} picks top/middle/bottom. Near ring first
 * (no leader), then a far ring (thin leader line) for dense clusters. */
const LABEL_CANDIDATES = new Float32Array([
  1, 0, LABEL_GAP,
  -1, 0, LABEL_GAP,
  1, -1, LABEL_GAP,
  -1, -1, LABEL_GAP,
  1, 1, LABEL_GAP,
  -1, 1, LABEL_GAP,
  0, -1, LABEL_GAP,
  0, 1, LABEL_GAP,
  1, 0, 22,
  -1, 0, 22,
  1, -1, 20,
  -1, -1, 20,
  1, 1, 20,
  -1, 1, 20,
  0, -1, 16,
  0, 1, 16,
]);
const LABEL_CANDIDATE_COUNT = LABEL_CANDIDATES.length / 3;

const SCALE_STEPS: readonly number[] = [2, 5, 10, 20, 25, 50, 100, 200, 500, 1000];

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/** Wrap an angle delta into (-π, π] so smoothing always takes the short way. */
function wrapAngle(a: number): number {
  let w = (a + Math.PI) % TWO_PI;
  if (w < 0) w += TWO_PI;
  return w - Math.PI;
}

function detectAuditMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('bot') === 'audit';
  } catch {
    return false;
  }
}

function traceRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.min(r, w * 0.5, h * 0.5);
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

/** Pick a round scale-bar distance (metres) whose on-screen bar is ~16% of the map. */
function niceScaleMeters(viewRadius: number, size: number): number {
  const s = size / (2 * viewRadius);
  const target = (size * 0.16) / Math.max(0.0001, s);
  let best = SCALE_STEPS[0]!;
  for (let i = 0; i < SCALE_STEPS.length; i++) {
    const step = SCALE_STEPS[i]!;
    if (step <= target) best = step;
    else break;
  }
  return best;
}

/** Module-level offscreen 2D context used only for setup-time text measurement. */
let measureCanvasCtx: CanvasRenderingContext2D | null = null;
function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (measureCanvasCtx) return measureCanvasCtx;
  if (typeof document === 'undefined') return null;
  measureCanvasCtx = document.createElement('canvas').getContext('2d');
  return measureCanvasCtx;
}

type RoadTier = 'alley' | 'street' | 'collector' | 'arterial' | 'bridge';
const ROAD_TIERS: readonly RoadTier[] = ['alley', 'street', 'collector', 'arterial', 'bridge'];

interface RoadStyle {
  tier: RoadTier;
  screenWidth: number;
  fill: string;
  casing: string;
  casingExtra: number;
  /** Warm gold rim drawn between the dark casing and the fill (hero roads). */
  rim?: string;
  rimExtra?: number;
  /** Thin dashed centre marking for primary boulevards. */
  centerDash?: string;
  /** Subtle warm under-glow for hero roads (arterials / bridges). */
  glow?: string;
}

function roadStyle(route: MinimapRoute): RoadStyle {
  const kind = route.kind ?? 'street';
  const w =
    route.width !== undefined && Number.isFinite(route.width) && route.width > 0 ? route.width : undefined;

  let tier: RoadTier;
  if (kind === 'bridge') {
    tier = 'bridge';
  } else if (
    kind === 'arterial' ||
    kind === 'primary' ||
    kind === 'trunk' ||
    kind === 'motorway' ||
    kind === 'major'
  ) {
    tier = 'arterial';
  } else if (kind === 'secondary') {
    tier = 'collector';
  } else if (
    kind === 'path' ||
    kind === 'cycleway' ||
    kind === 'footway' ||
    kind === 'alley' ||
    kind === 'service' ||
    kind === 'pedestrian' ||
    kind === 'steps' ||
    kind === 'track'
  ) {
    tier = 'alley';
  } else {
    tier = 'street';
  }

  switch (tier) {
    case 'bridge':
      // Bridge spans: warm gold rim, bright white deck — reads as a hero crossing.
      return {
        tier,
        screenWidth: w !== undefined ? clamp(w * 0.4, 5.4, 7.2) : 6.2,
        fill: 'rgba(255, 250, 236, 0.98)',
        casing: 'rgba(8, 13, 18, 0.94)',
        casingExtra: 3.4,
        rim: 'rgba(255, 194, 86, 0.98)',
        rimExtra: 2.3,
        glow: 'rgba(255, 206, 110, 0.2)',
      };
    case 'arterial':
      // Primary boulevards: warm gold-rimmed white ribbon with a gold centre dash.
      return {
        tier,
        screenWidth: w !== undefined ? clamp(w * 0.54, 6.4, 9) : 7.2,
        fill: 'rgba(255, 248, 228, 0.98)',
        casing: 'rgba(6, 11, 17, 0.9)',
        casingExtra: 3,
        rim: 'rgba(255, 186, 78, 0.94)',
        rimExtra: 2,
        centerDash: 'rgba(226, 158, 50, 0.9)',
        glow: 'rgba(255, 224, 160, 0.14)',
      };
    case 'collector':
      // Secondary streets stay cool and quiet behind the gold boulevards.
      return {
        tier,
        screenWidth: w !== undefined ? clamp(w * 0.4, 3, 4.8) : 4,
        fill: 'rgba(168, 192, 208, 0.76)',
        casing: 'rgba(5, 11, 18, 0.78)',
        casingExtra: 2,
      };
    case 'street':
      return {
        tier,
        screenWidth: w !== undefined ? clamp(w * 0.32, 2.2, 3) : 2.7,
        fill: 'rgba(124, 150, 168, 0.56)',
        casing: 'rgba(5, 11, 18, 0.5)',
        casingExtra: 1.5,
      };
    case 'alley':
    default:
      return {
        tier: 'alley',
        screenWidth: 1.25,
        fill: 'rgba(112, 138, 156, 0.34)',
        casing: 'rgba(5, 11, 18, 0.3)',
        casingExtra: 1,
      };
  }
}

/** Approximate half-extent (metres) of soft park / plaza green zones around civic landmarks. */
const PARK_ZONE_SIZE: Record<string, number> = {
  xiaoxian_square: 48,
  yutai_civic_center: 38,
  yutai_county_government: 32,
};
const NON_PARK_ID_RE = /bridge|sinopec|renmin_plaza|commercial/;
const PARK_NAME_RE = /广场|公园|园林|绿地|游园|市民中心|park|plaza|square|garden|civic/i;

function parkZoneRadius(lm: MinimapLandmark): number {
  const id = lm.id ?? '';
  if (id) {
    const known = PARK_ZONE_SIZE[id];
    if (known !== undefined) return known;
    if (NON_PARK_ID_RE.test(id)) return 0;
  }
  if (lm.name && PARK_NAME_RE.test(lm.name)) {
    if (/商场|商圈|石化/.test(lm.name)) return 0;
    return 28;
  }
  return 0;
}

/** Small deterministic hash so park tree specks stay stable between rebuilds. */
function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/* --------------------------- Pin glyph sprites ---------------------------- */

type LandmarkKind = 'default' | 'sinopec' | 'bridge' | 'civic' | 'government' | 'commercial' | 'plaza';

function landmarkKind(id: string, name: string): LandmarkKind {
  const probe = `${id} ${name}`;
  if (/sinopec|中石化|石化/i.test(probe)) return 'sinopec';
  if (/bridge|桥/i.test(probe)) return 'bridge';
  if (/government|政府/i.test(probe)) return 'government';
  if (/civic|市民中心|文化中心/i.test(probe)) return 'civic';
  if (/renmin_plaza|commercial|商场|商圈|商厦|shopping|mall/i.test(probe)) return 'commercial';
  if (/plaza|square|广场|公园|park/i.test(probe)) return 'plaza';
  return 'default';
}

/** Relative luminance of a #rrggbb colour (falls back to mid-light). */
function relativeLuminance(color: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return 0.55;
  const v = parseInt(m[1]!, 16);
  const toLin = (c: number): number => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const r = toLin((v >> 16) & 0xff);
  const g = toLin((v >> 8) & 0xff);
  const b = toLin(v & 0xff);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Distinct white-on-red fuel droplet for the Sinopec badge. */
function drawSinopecDroplet(ctx: CanvasRenderingContext2D): void {
  ctx.fillStyle = '#fffdf8';
  ctx.beginPath();
  ctx.arc(0, 1.2, 2.45, 0, TWO_PI);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(0, -3.6);
  ctx.lineTo(2.25, 0.65);
  ctx.lineTo(-2.25, 0.65);
  ctx.closePath();
  ctx.fill();
}

/** Small glyph centred in a ~±3.6px box; ink chosen for contrast on `color`. */
function drawPinGlyph(ctx: CanvasRenderingContext2D, kind: LandmarkKind, ink: string): void {
  ctx.fillStyle = ink;
  ctx.strokeStyle = ink;
  switch (kind) {
    case 'bridge': {
      // Three-arch stone bridge (西支河大桥): deck line, three arched spans
      // and two cutwater piers — matches the 3D landmark's three stone arches
      // (central main arch + two flanking side arches). Baked into the DPR
      // pin sprite so it stays crisp at 1× and 2× device pixels.
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      // Gently cambered deck line across the top.
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(-3.55, -1.15);
      ctx.quadraticCurveTo(0, -2.25, 3.55, -1.15);
      ctx.stroke();
      // Three arched spans springing from y = 2.55; the central arch is the
      // tall main span, flanked by two lower side arches.
      ctx.lineWidth = 1.0;
      ctx.beginPath();
      ctx.ellipse(0, 2.55, 1.3, 2.7, 0, Math.PI, TWO_PI);
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(-2.5, 2.55, 0.85, 1.85, 0, Math.PI, TWO_PI);
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(2.5, 2.55, 0.85, 1.85, 0, Math.PI, TWO_PI);
      ctx.stroke();
      // Two cutwater piers standing in the gaps between the three arches,
      // extending below the springing line as pier feet.
      ctx.lineWidth = 1.15;
      ctx.beginPath();
      ctx.moveTo(-1.475, 1.55);
      ctx.lineTo(-1.475, 3.35);
      ctx.moveTo(1.475, 1.55);
      ctx.lineTo(1.475, 3.35);
      ctx.stroke();
      break;
    }
    case 'civic': {
      // Classical civic hall: pediment, three columns, base.
      ctx.beginPath();
      ctx.moveTo(0, -3.5);
      ctx.lineTo(3.5, -1.0);
      ctx.lineTo(-3.5, -1.0);
      ctx.closePath();
      ctx.fill();
      ctx.fillRect(-2.5, -0.4, 1.1, 2.5);
      ctx.fillRect(-0.55, -0.4, 1.1, 2.5);
      ctx.fillRect(1.4, -0.4, 1.1, 2.5);
      ctx.fillRect(-3.2, 2.6, 6.4, 1.0);
      break;
    }
    case 'government': {
      // Five-point star.
      ctx.beginPath();
      for (let i = 0; i < 10; i++) {
        const r = i % 2 === 0 ? 3.7 : 1.65;
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const gx = Math.cos(a) * r;
        const gy = Math.sin(a) * r;
        if (i === 0) ctx.moveTo(gx, gy);
        else ctx.lineTo(gx, gy);
      }
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'commercial': {
      // Shopping bag: rounded body + arched handle.
      ctx.lineWidth = 1.15;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(0, -0.9, 1.75, Math.PI, 0);
      ctx.stroke();
      traceRoundRect(ctx, -2.9, -0.7, 5.8, 4.0, 0.9);
      ctx.fill();
      break;
    }
    case 'plaza': {
      // Four-point plaza star.
      ctx.beginPath();
      ctx.moveTo(0, -3.6);
      ctx.lineTo(1.35, -1.35);
      ctx.lineTo(3.6, 0);
      ctx.lineTo(1.35, 1.35);
      ctx.lineTo(0, 3.6);
      ctx.lineTo(-1.35, 1.35);
      ctx.lineTo(-3.6, 0);
      ctx.lineTo(-1.35, -1.35);
      ctx.closePath();
      ctx.fill();
      break;
    }
    default: {
      ctx.beginPath();
      ctx.arc(0, 0, 1.6, 0, TWO_PI);
      ctx.fill();
      break;
    }
  }
}

/** Bake a pin sprite at device resolution around its centre (origin at 0,0). */
function buildPinSprite(kind: LandmarkKind, color: string, dpr: number): HTMLCanvasElement {
  const logical = PIN_SPRITE_HALF * 2;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(logical * dpr));
  canvas.height = canvas.width;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.scale(dpr, dpr);
  ctx.translate(PIN_SPRITE_HALF, PIN_SPRITE_HALF);

  if (kind === 'sinopec') {
    // Sinopec: orange-red rounded badge, white rim and a crisp fuel droplet.
    const halo = ctx.createRadialGradient(0, 0, 1, 0, 0, 11.5);
    halo.addColorStop(0, 'rgba(255, 138, 76, 0.46)');
    halo.addColorStop(1, 'rgba(255, 138, 76, 0)');
    ctx.beginPath();
    ctx.arc(0, 0, 11.5, 0, TWO_PI);
    ctx.fillStyle = halo;
    ctx.fill();
    const half = 6.0;
    ctx.save();
    ctx.shadowColor = 'rgba(2, 8, 14, 0.55)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 1;
    traceRoundRect(ctx, -half, -half, half * 2, half * 2, half * 0.42);
    const badge = ctx.createLinearGradient(0, -half, 0, half);
    badge.addColorStop(0, '#ff8a4d');
    badge.addColorStop(1, '#e8482c');
    ctx.fillStyle = badge;
    ctx.fill();
    ctx.restore();
    traceRoundRect(ctx, -half, -half, half * 2, half * 2, half * 0.42);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = 'rgba(255, 250, 244, 0.96)';
    ctx.stroke();
    drawSinopecDroplet(ctx);
    return canvas;
  }

  // Standard pin: soft white halo, translucent collar, dark contrast ring,
  // coloured core disc with inner rim highlight, kind glyph and specular dot.
  const halo = ctx.createRadialGradient(0, 0, 1, 0, 0, 11);
  halo.addColorStop(0, 'rgba(255, 255, 255, 0.22)');
  halo.addColorStop(0.55, 'rgba(255, 255, 255, 0.08)');
  halo.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.beginPath();
  ctx.arc(0, 0, 11, 0, TWO_PI);
  ctx.fillStyle = halo;
  ctx.fill();

  ctx.globalAlpha = 0.26;
  ctx.beginPath();
  ctx.arc(0, 0, 8.2, 0, TWO_PI);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.globalAlpha = 1;

  ctx.beginPath();
  ctx.arc(0, 0, 6.3, 0, TWO_PI);
  ctx.fillStyle = 'rgba(5, 11, 18, 0.92)';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(0, 0, 5.2, 0, TWO_PI);
  ctx.fillStyle = color;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(0, 0, 4.35, 0, TWO_PI);
  ctx.lineWidth = 0.75;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.32)';
  ctx.stroke();

  // Every built-in landmark colour is a light pastel; dark ink reads far more
  // crisply on them, while genuinely dark custom colours still get white ink.
  const ink = relativeLuminance(color) < 0.3 ? '#fffdf8' : 'rgba(8, 17, 26, 0.94)';
  drawPinGlyph(ctx, kind, ink);

  ctx.beginPath();
  ctx.arc(-2.1, -2.3, 0.85, 0, TWO_PI);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.75)';
  ctx.fill();
  return canvas;
}

/** Convert a #rrggbb colour to rgba() with the given alpha (fallback: warm gold). */
function cssColorWithAlpha(color: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return `rgba(255, 209, 102, ${alpha})`;
  const v = parseInt(m[1]!, 16);
  return `rgba(${(v >> 16) & 0xff}, ${(v >> 8) & 0xff}, ${v & 0xff}, ${alpha})`;
}

/** Bake a compact coloured POI micro-dot sprite at device resolution. */
function buildPoiDotSprite(color: string, dpr: number): HTMLCanvasElement {
  const logical = POI_DOT_SPRITE_HALF * 2;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(logical * dpr));
  canvas.height = canvas.width;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.scale(dpr, dpr);
  ctx.translate(POI_DOT_SPRITE_HALF, POI_DOT_SPRITE_HALF);

  // Soft tinted halo so the dot reads over bright roads and dark water alike.
  const halo = ctx.createRadialGradient(0, 0, 1.2, 0, 0, 5.4);
  halo.addColorStop(0, cssColorWithAlpha(color, 0.34));
  halo.addColorStop(0.55, cssColorWithAlpha(color, 0.14));
  halo.addColorStop(1, cssColorWithAlpha(color, 0));
  ctx.beginPath();
  ctx.arc(0, 0, 5.4, 0, TWO_PI);
  ctx.fillStyle = halo;
  ctx.fill();

  // Dark contrast ring + coloured core disc + inner rim highlight.
  ctx.beginPath();
  ctx.arc(0, 0, 3.35, 0, TWO_PI);
  ctx.fillStyle = 'rgba(4, 10, 16, 0.94)';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(0, 0, 2.3, 0, TWO_PI);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(0, 0, 1.95, 0, TWO_PI);
  ctx.lineWidth = 0.6;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(-0.75, -0.85, 0.55, 0, TWO_PI);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.86)';
  ctx.fill();
  return canvas;
}

interface PoiLabelSprite {
  canvas: HTMLCanvasElement;
  /** Sprite dimensions in logical (CSS) pixels incl. halo padding. */
  cssWidth: number;
  cssHeight: number;
  /** Tight text collider box in logical pixels (sprite minus halo padding). */
  boxW: number;
  boxH: number;
}

/** Bake a 2-char POI label with a dark halo stroke + crisp light fill. */
function buildPoiLabelSprite(label: string, dpr: number): PoiLabelSprite {
  const measure = getMeasureCtx();
  let textW = label.length * 9.6;
  if (measure) {
    measure.font = POI_LABEL_FONT;
    textW = measure.measureText(label).width;
  }
  const boxW = Math.max(1, Math.ceil(textW) + 2);
  const boxH = POI_LABEL_H;
  const cssWidth = boxW + POI_LABEL_PAD * 2;
  const cssHeight = boxH + POI_LABEL_PAD * 2;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(cssWidth * dpr));
  canvas.height = Math.max(1, Math.round(cssHeight * dpr));
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.scale(dpr, dpr);
    ctx.font = POI_LABEL_FONT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const tx = cssWidth * 0.5;
    const ty = cssHeight * 0.5 + 0.5;
    ctx.strokeStyle = POI_LABEL_HALO;
    ctx.lineWidth = POI_LABEL_STROKE_W;
    ctx.strokeText(label, tx, ty);
    ctx.fillStyle = POI_LABEL_FILL;
    ctx.fillText(label, tx, ty);
  }
  return { canvas, cssWidth, cssHeight, boxW, boxH };
}

/** Axis-aligned rect vs packed rect array (Float32Array [x, y, w, h] × n). */
function rectHitsRects(
  rects: Float32Array,
  count: number,
  x: number,
  y: number,
  w: number,
  h: number,
  pad: number,
): boolean {
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    if (
      x < rects[o]! + rects[o + 2]! + pad &&
      x + w + pad > rects[o]! &&
      y < rects[o + 1]! + rects[o + 3]! + pad &&
      y + h + pad > rects[o + 1]!
    ) {
      return true;
    }
  }
  return false;
}

/** True when one logical-px point stays inside the panel's rounded clip rect. */
function pointInsideRoundedPanel(
  px: number,
  py: number,
  size: number,
  radius: number,
  innerR2: number,
): boolean {
  let qx = 0;
  let qy = 0;
  if (px < radius) qx = radius - px;
  else if (px > size - radius) qx = px - (size - radius);
  if (py < radius) qy = radius - py;
  else if (py > size - radius) qy = py - (size - radius);
  return qx === 0 || qy === 0 || qx * qx + qy * qy <= innerR2;
}

/** True when a logical-px rect stays inside the panel's rounded clip rect. */
function rectInsideRoundedPanel(
  x: number,
  y: number,
  w: number,
  h: number,
  size: number,
  radius: number,
  margin: number,
): boolean {
  if (x < margin || y < margin || x + w > size - margin || y + h > size - margin) return false;
  const innerR = radius - margin;
  if (innerR <= 0) return true;
  const innerR2 = innerR * innerR;
  const x1 = x + w;
  const y1 = y + h;
  return (
    pointInsideRoundedPanel(x, y, size, radius, innerR2) &&
    pointInsideRoundedPanel(x1, y, size, radius, innerR2) &&
    pointInsideRoundedPanel(x, y1, size, radius, innerR2) &&
    pointInsideRoundedPanel(x1, y1, size, radius, innerR2)
  );
}

/** Precomputed per-landmark metadata (rebuilt only on data / size / DPR change). */
interface LandmarkMeta {
  color: string;
  label: string;
  pillW: number;
  sprite: HTMLCanvasElement | null;
  /** True when rendered by the compact 2-char POI layer instead of a pin. */
  isPoi: boolean;
}

/** Precomputed metadata for one compact landmark POI. */
interface PoiMeta {
  label: string;
  color: string;
  x: number;
  z: number;
  dotSprite: HTMLCanvasElement | null;
  labelSprite: HTMLCanvasElement | null;
  labelW: number;
  labelH: number;
  labelPad: number;
  labelSpriteW: number;
  labelSpriteH: number;
}

/** Reusable pre-frame POI placement scratch slot. */
interface PoiSlot {
  meta: PoiMeta;
  mx: number;
  my: number;
  rim: boolean;
  ux: number;
  uy: number;
}

/** Reusable per-frame visible-landmark scratch slot. */
interface LandmarkSlot {
  meta: LandmarkMeta;
  px: number;
  py: number;
  /** Squared screen distance from rider centre (for nearest-first ordering). */
  dist: number;
}

export class Minimap {
  readonly element: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;

  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly auditMode: boolean;
  private readonly headingUp: boolean;
  private readonly showLabels: boolean;
  private viewRadius: number;
  private readonly maxCachePixels: number;

  private data: MinimapData;
  private size: number;
  private dpr: number;

  private cacheCanvas: HTMLCanvasElement;
  private cacheMinX = -125;
  private cacheMinZ = -125;
  private cacheWorldW = 250;
  private cacheWorldH = 250;
  private cacheScale = 1;

  /* DPR-aware screen-space overlay caches (rebuilt on resize / DPR change). */
  private bgCanvas!: HTMLCanvasElement;
  private shadeCanvas!: HTMLCanvasElement;
  private chromeCanvas!: HTMLCanvasElement;
  private coneCanvas!: HTMLCanvasElement;
  private coneHalf = 0;
  private scalePillX = 9;
  private scalePillY = 0;
  private scalePillW = 40;
  private scalePillH = 14;

  /* Landmark + label metadata and pin sprite cache. */
  private landmarkMeta: LandmarkMeta[] = [];
  private readonly pinSprites: Map<string, HTMLCanvasElement> = new Map();

  /* Compact core-landmark POI layer (metadata + baked micro-dot/label sprites). */
  private poiMetas: PoiMeta[] = [];
  private readonly dotSprites: Map<string, HTMLCanvasElement> = new Map();
  private readonly labelSprites: Map<string, PoiLabelSprite> = new Map();

  /* Preallocated per-frame scratch (no allocations inside draw()). */
  private readonly visibleSlots: LandmarkSlot[] = [];
  private readonly poiSlots: PoiSlot[] = [];
  private placedRects: Float32Array = new Float32Array(128);
  /** Blocker rects for POI markers: chrome (N badge, scale pill) + placed markers. */
  private readonly markerRects: Float32Array = new Float32Array(16 * 4);

  /* Ring-buffer breadcrumb trail (world x,z pairs). */
  private readonly trailBuf: Float64Array = new Float64Array(TRAIL_MAX_POINTS * 2);
  private trailHead = 0;
  private trailCount = 0;
  private readonly trailScreen: Float32Array = new Float32Array((TRAIL_MAX_POINTS + 1) * 2);

  private hasPose = false;
  private lastX = 0;
  private lastZ = 0;
  private lastYaw = 0;
  private smoothedYaw = 0;

  constructor(options: MinimapOptions = {}) {
    this.size = Math.max(64, options.size ?? 180);
    this.viewRadius = Math.max(10, options.viewRadius ?? 80);
    this.headingUp = options.headingUp ?? false;
    this.showLabels = options.showLabels ?? true;
    this.auditMode = options.auditMode ?? detectAuditMode();
    this.maxCachePixels = Math.max(256, options.maxCachePixels ?? 2048);
    this.data = options.data ?? EMPTY_DATA;
    this.dpr = resolveBackingDpr();

    const wrap = document.createElement('div');
    wrap.className = 'yutai-minimap';
    wrap.dataset.audit = this.auditMode ? 'true' : 'false';
    wrap.setAttribute('aria-label', '实时小地图');
    wrap.style.cssText = [
      'position:fixed',
      'top:18px',
      'right:18px',
      'z-index:25',
      `width:${this.size}px`,
      `height:${this.size}px`,
      'border-radius:22px',
      'overflow:hidden',
      'pointer-events:none',
      'border:1px solid rgba(190,232,248,0.2)',
      'box-shadow:0 14px 36px rgba(4,10,16,0.34), inset 0 1px 0 rgba(255,255,255,0.14)',
      '-webkit-backdrop-filter:blur(14px) saturate(140%)',
      'backdrop-filter:blur(14px) saturate(140%)',
      'background:linear-gradient(145deg, rgba(13,22,31,0.5), rgba(13,22,31,0.3))',
    ].join(';');

    const canvas = document.createElement('canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', '鱼台县城骑行小地图');
    canvas.style.cssText = 'display:block;width:100%;height:100%;border-radius:22px;';
    wrap.appendChild(canvas);

    this.element = wrap;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.cacheCanvas = document.createElement('canvas');

    this.applyCanvasSize();
    this.rebuildCache();

    (options.mount ?? document.body).appendChild(wrap);
  }

  /** Replace map data and rebuild the offscreen cache. */
  setData(data: MinimapData): void {
    this.data = data;
    this.resetTrail();
    this.rebuildCache();
    this.rebuildLandmarkMeta();
    if (this.hasPose) this.draw();
  }

  /** Per-frame update from the rider pose. */
  update(x: number, z: number, yaw: number): void {
    const hadPose = this.hasPose;
    // Identical stationary frame with a fully converged heading: the map is
    // pixel-for-pixel unchanged, so skip the trail/draw work entirely (zero
    // allocations, zero canvas ops). External rebuilds (setData / resize /
    // setViewRadius) always redraw explicitly, so the canvas stays current.
    if (
      hadPose &&
      x === this.lastX &&
      z === this.lastZ &&
      yaw === this.lastYaw &&
      this.smoothedYaw === yaw &&
      this.trailCount > 0
    ) {
      return;
    }
    const moved = hadPose ? Math.hypot(x - this.lastX, z - this.lastZ) : 0;
    const yawDelta = hadPose ? wrapAngle(yaw - this.smoothedYaw) : 0;
    if (
      !hadPose ||
      moved > this.viewRadius * YAW_SNAP_DIST_FACTOR ||
      Math.abs(yawDelta) > YAW_SNAP_ANGLE
    ) {
      // First frame, teleport / respawn (?bot=audit included) or large heading
      // jump: snap instantly so the arrow never lags behind the map.
      this.smoothedYaw = yaw;
    } else {
      // Small riding jitter: shortest-angle exponential ease.
      this.smoothedYaw += yawDelta * YAW_SMOOTH_FACTOR;
    }
    this.lastX = x;
    this.lastZ = z;
    this.lastYaw = yaw;
    this.hasPose = true;

    if (!hadPose || this.trailCount === 0) {
      this.resetTrail();
      this.pushTrail(x, z);
    } else {
      const tailIdx = ((this.trailHead + this.trailCount - 1) % TRAIL_MAX_POINTS) * 2;
      const d = Math.hypot(x - this.trailBuf[tailIdx]!, z - this.trailBuf[tailIdx + 1]!);
      if (d > this.viewRadius * 0.75) {
        // Teleport / respawn: don't streak the trail across the map.
        this.resetTrail();
        this.pushTrail(x, z);
      } else if (d >= TRAIL_MIN_STEP) {
        this.pushTrail(x, z);
      }
    }

    // Re-centre the high-res static map tile only after meaningful travel
    // (or on first frame / teleport) so linework stays 1:1 sharp.
    if (!hadPose || moved > this.tileRebuildDist()) this.rebuildCache();

    this.draw();
  }

  setVisible(visible: boolean): void {
    this.element.style.display = visible ? 'block' : 'none';
  }

  /** Resize the logical canvas (CSS pixels) and rebuild the caches. */
  resize(size: number): void {
    const next = Math.max(64, size);
    if (next === this.size) return;
    this.size = next;
    this.element.style.width = `${next}px`;
    this.element.style.height = `${next}px`;
    this.applyCanvasSize();
    this.rebuildCache();
    if (this.hasPose) this.draw();
  }

  /** Change the visible half-extent (metres) and rebuild scale bar + map cache. */
  setViewRadius(viewRadius: number): void {
    const next = Math.max(10, Number.isFinite(viewRadius) ? viewRadius : this.viewRadius);
    if (next === this.viewRadius) return;
    this.viewRadius = next;
    // Scale bar / chrome and cache pixel widths both derive from viewRadius.
    this.rebuildScreenOverlays();
    this.rebuildCache();
    if (this.hasPose) this.draw();
  }

  dispose(): void {
    this.element.remove();
    this.resetTrail();
    this.pinSprites.clear();
    this.dotSprites.clear();
    this.labelSprites.clear();
    this.landmarkMeta = [];
    this.poiMetas = [];
    this.visibleSlots.length = 0;
    this.poiSlots.length = 0;
    this.cacheCanvas.width = 0;
    this.cacheCanvas.height = 0;
    this.bgCanvas.width = 0;
    this.bgCanvas.height = 0;
    this.shadeCanvas.width = 0;
    this.shadeCanvas.height = 0;
    this.chromeCanvas.width = 0;
    this.chromeCanvas.height = 0;
    this.coneCanvas.width = 0;
    this.coneCanvas.height = 0;
  }

  /* ----------------------------- internals ---------------------------- */

  private resetTrail(): void {
    this.trailHead = 0;
    this.trailCount = 0;
  }

  private pushTrail(x: number, z: number): void {
    if (this.trailCount === TRAIL_MAX_POINTS) {
      const idx = this.trailHead * 2;
      this.trailBuf[idx] = x;
      this.trailBuf[idx + 1] = z;
      this.trailHead = (this.trailHead + 1) % TRAIL_MAX_POINTS;
    } else {
      const idx = ((this.trailHead + this.trailCount) % TRAIL_MAX_POINTS) * 2;
      this.trailBuf[idx] = x;
      this.trailBuf[idx + 1] = z;
      this.trailCount++;
    }
  }

  private applyCanvasSize(): void {
    this.dpr = resolveBackingDpr();
    this.canvas.width = Math.max(1, Math.round(this.size * this.dpr));
    this.canvas.height = Math.max(1, Math.round(this.size * this.dpr));
    // Bake all DPR-aware screen-space overlays and re-measure labels/sprites.
    this.rebuildScreenOverlays();
    this.rebuildLandmarkMeta();
  }

  /** Rider travel (m) since the tile centre before the static tile rebuilds. */
  private tileRebuildDist(): number {
    return Math.max(8, this.viewRadius * TILE_REBUILD_FACTOR);
  }

  /**
   * Pre-render backdrop, vignette, compass chrome (ring + ticks + scale bar)
   * and the rider view-cone/arrow sprite at device resolution so draw() never
   * creates gradients and DPR 1 / DPR 2 both blit 1:1 device pixels.
   */
  private rebuildScreenOverlays(): void {
    const size = this.size;
    const dpr = this.dpr;
    const pixelSize = Math.max(1, Math.round(size * dpr));

    // 1) Glassy radar backdrop.
    const bg = document.createElement('canvas');
    bg.width = pixelSize;
    bg.height = pixelSize;
    const bgCtx = bg.getContext('2d');
    if (bgCtx) {
      bgCtx.scale(dpr, dpr);
      const grad = bgCtx.createRadialGradient(
        size * 0.5,
        size * 0.5,
        size * 0.06,
        size * 0.5,
        size * 0.5,
        size * 0.76,
      );
      grad.addColorStop(0, 'rgba(18, 34, 46, 0.6)');
      grad.addColorStop(0.7, 'rgba(11, 22, 33, 0.72)');
      grad.addColorStop(1, 'rgba(6, 13, 20, 0.84)');
      bgCtx.fillStyle = grad;
      bgCtx.fillRect(0, 0, size, size);
    }
    this.bgCanvas = bg;

    // 2) Soft focus vignette toward the edges.
    const shade = document.createElement('canvas');
    shade.width = pixelSize;
    shade.height = pixelSize;
    const shadeCtx = shade.getContext('2d');
    if (shadeCtx) {
      shadeCtx.scale(dpr, dpr);
      const grad = shadeCtx.createRadialGradient(
        size * 0.5,
        size * 0.5,
        size * 0.42,
        size * 0.5,
        size * 0.5,
        size * 0.78,
      );
      grad.addColorStop(0, 'rgba(4, 10, 16, 0)');
      grad.addColorStop(1, 'rgba(4, 10, 16, 0.3)');
      shadeCtx.fillStyle = grad;
      shadeCtx.fillRect(0, 0, size, size);
    }
    this.shadeCanvas = shade;

    // Scale-bar geometry (measured once; also reserved against labels).
    // px-per-metre matches the world→screen projection in draw(): size/(2·viewRadius).
    const basePxPerM = size / (2 * this.viewRadius);
    const scaleM = niceScaleMeters(this.viewRadius, size);
    // Snap bar length and pill width to the device pixel grid so 1px/1.2px end
    // ticks and pill border stay crisp (integer px at DPR 1, 0.5px at DPR 2).
    const barW = Math.max(8, snapToDevicePixel(scaleM * basePxPerM, dpr));
    const scaleLabel = `${scaleM} m`;
    const measure = getMeasureCtx();
    let labelW = scaleLabel.length * 5.2;
    if (measure) {
      measure.font = SCALE_FONT;
      labelW = measure.measureText(scaleLabel).width;
    }
    const pillW = Math.ceil((8 + barW + 5 + labelW + 7) * dpr) / dpr;
    const pillH = 14;
    const bx = 9;
    const by = size - pillH - 9;
    this.scalePillX = bx;
    this.scalePillY = by;
    this.scalePillW = pillW;
    this.scalePillH = pillH;

    // 3) Compass ring + tick marks + scale bar.
    const chrome = document.createElement('canvas');
    chrome.width = pixelSize;
    chrome.height = pixelSize;
    const chromeCtx = chrome.getContext('2d');
    if (chromeCtx) {
      const c = chromeCtx;
      c.scale(dpr, dpr);
      const half = size * 0.5;
      const ringR = half - RING_INSET;
      c.save();
      c.beginPath();
      c.arc(half, half, ringR, 0, TWO_PI);
      c.strokeStyle = 'rgba(198, 232, 244, 0.16)';
      c.lineWidth = 1;
      c.stroke();
      c.lineCap = 'round';
      for (let deg = 0; deg < 360; deg += 15) {
        const a = (deg * Math.PI) / 180 - Math.PI / 2;
        const major = deg % 45 === 0;
        const inner = ringR - (major ? 4.4 : 2.2);
        const outer = ringR - 0.8;
        c.beginPath();
        c.moveTo(half + Math.cos(a) * inner, half + Math.sin(a) * inner);
        c.lineTo(half + Math.cos(a) * outer, half + Math.sin(a) * outer);
        c.strokeStyle = major ? 'rgba(206, 236, 248, 0.3)' : 'rgba(206, 236, 248, 0.14)';
        c.lineWidth = major ? 1.2 : 0.8;
        c.stroke();
      }
      c.restore();

      const cy = by + pillH * 0.5;
      const bx0 = bx + 8;
      c.save();
      traceRoundRect(c, bx, by, pillW, pillH, pillH * 0.5);
      c.fillStyle = 'rgba(6, 13, 21, 0.66)';
      c.fill();
      c.lineWidth = 1;
      c.strokeStyle = 'rgba(255, 255, 255, 0.12)';
      c.stroke();
      c.strokeStyle = 'rgba(232, 244, 250, 0.88)';
      c.lineWidth = 1.2;
      c.lineCap = 'square';
      c.beginPath();
      c.moveTo(bx0, cy - 2.5);
      c.lineTo(bx0, cy + 2.5);
      c.moveTo(bx0, cy);
      c.lineTo(bx0 + barW, cy);
      c.moveTo(bx0 + barW, cy - 2.5);
      c.lineTo(bx0 + barW, cy + 2.5);
      c.stroke();
      c.fillStyle = 'rgba(232, 244, 250, 0.86)';
      c.font = SCALE_FONT;
      c.textAlign = 'left';
      c.textBaseline = 'middle';
      c.fillText(scaleLabel, bx0 + barW + 5, cy + 0.5);
      c.restore();
    }
    this.chromeCanvas = chrome;

    // 4) Rider feathered view cone + core glow + heading arrow, pointing up.
    const coneR = Math.min(37, size * 0.215);
    const coneHalf = Math.ceil(coneR + 7);
    this.coneHalf = coneHalf;
    const cone = document.createElement('canvas');
    cone.width = Math.max(1, Math.round(coneHalf * 2 * dpr));
    cone.height = cone.width;
    const coneCtx = cone.getContext('2d');
    if (coneCtx) {
      const c = coneCtx;
      c.scale(dpr, dpr);
      c.translate(coneHalf, coneHalf);

      // Stacked radial-gradient wedges fading angularly and radially.
      const coneHalfAngle = 0.68;
      const coneLayers = 7;
      for (let i = 0; i < coneLayers; i++) {
        const t = i / (coneLayers - 1);
        const halfAngle = coneHalfAngle * (1 - t * 0.9);
        const alpha = 0.052 + t * 0.055;
        const g = c.createRadialGradient(0, 0, 1.5, 0, 0, coneR);
        g.addColorStop(0, `rgba(134, 232, 255, ${(alpha * 1.4).toFixed(3)})`);
        g.addColorStop(0.5, `rgba(134, 232, 255, ${(alpha * 0.72).toFixed(3)})`);
        g.addColorStop(1, 'rgba(134, 232, 255, 0)');
        c.beginPath();
        c.moveTo(0, 0);
        c.arc(0, 0, coneR, -Math.PI / 2 - halfAngle, -Math.PI / 2 + halfAngle);
        c.closePath();
        c.fillStyle = g;
        c.fill();
      }
      // Fine outer rim arc for definition against busy roads.
      c.beginPath();
      c.arc(0, 0, coneR - 0.5, -Math.PI / 2 - coneHalfAngle + 0.12, -Math.PI / 2 + coneHalfAngle - 0.12);
      const rimGrad = c.createLinearGradient(-coneR, 0, coneR, 0);
      rimGrad.addColorStop(0, 'rgba(150, 236, 255, 0)');
      rimGrad.addColorStop(0.5, 'rgba(150, 236, 255, 0.34)');
      rimGrad.addColorStop(1, 'rgba(150, 236, 255, 0)');
      c.strokeStyle = rimGrad;
      c.lineWidth = 1.1;
      c.stroke();

      // Soft core glow under the arrow.
      const core = c.createRadialGradient(0, 0, 0.5, 0, 0, 12.5);
      core.addColorStop(0, 'rgba(140, 238, 255, 0.4)');
      core.addColorStop(0.55, 'rgba(140, 238, 255, 0.12)');
      core.addColorStop(1, 'rgba(140, 238, 255, 0)');
      c.beginPath();
      c.arc(0, 0, 12.5, 0, TWO_PI);
      c.fillStyle = core;
      c.fill();

      // Heading arrow: gradient body, dark outline, white facet, bright nose.
      c.save();
      c.shadowColor = 'rgba(0, 6, 12, 0.55)';
      c.shadowBlur = 5;
      c.shadowOffsetY = 1.5;
      c.beginPath();
      c.moveTo(0, -10.2);
      c.lineTo(6.9, 7.2);
      c.lineTo(0, 3.8);
      c.lineTo(-6.9, 7.2);
      c.closePath();
      const arrowFill = c.createLinearGradient(0, -10, 0, 7);
      arrowFill.addColorStop(0, '#c2f6ff');
      arrowFill.addColorStop(0.45, '#84e9ff');
      arrowFill.addColorStop(1, '#52cdf1');
      c.fillStyle = arrowFill;
      c.fill();
      c.restore();
      c.beginPath();
      c.moveTo(0, -10.2);
      c.lineTo(6.9, 7.2);
      c.lineTo(0, 3.8);
      c.lineTo(-6.9, 7.2);
      c.closePath();
      c.strokeStyle = 'rgba(4, 14, 24, 0.96)';
      c.lineWidth = 1.6;
      c.lineJoin = 'round';
      c.stroke();
      c.beginPath();
      c.moveTo(0, -6.7);
      c.lineTo(3.2, 3.4);
      c.lineTo(0, 1.7);
      c.lineTo(-3.2, 3.4);
      c.closePath();
      c.fillStyle = 'rgba(244, 253, 255, 0.8)';
      c.fill();
      c.beginPath();
      c.arc(0, -8.4, 1.1, 0, TWO_PI);
      c.fillStyle = 'rgba(255, 255, 255, 0.95)';
      c.fill();
    }
    this.coneCanvas = cone;
  }

  /**
   * Pre-measure every landmark label once (font metrics + truncation) and bake
   * its pin sprite per (kind, colour) so draw() only blits and fillText()s.
   */
  private rebuildLandmarkMeta(): void {
    const landmarks = this.data.landmarks;
    this.pinSprites.clear();
    this.dotSprites.clear();
    this.labelSprites.clear();
    this.visibleSlots.length = 0;
    this.poiMetas = [];
    if (!landmarks || landmarks.length === 0) {
      this.landmarkMeta = [];
      this.poiSlots.length = 0;
      return;
    }
    const measure = getMeasureCtx();
    // Leave room for pill chrome (dot + paddings) and border margins so a
    // clamped pill always fits inside the minimap.
    const maxTextW = Math.max(24, Math.min(this.size * 0.52, this.size - 31));
    const dpr = this.dpr;
    const metas: LandmarkMeta[] = [];
    for (let i = 0; i < landmarks.length; i++) {
      const lm = landmarks[i]!;
      const id = lm.id ?? '';
      const name = lm.name ?? '';
      const poiLabel = id ? POI_LABELS[id] : undefined;
      if (poiLabel !== undefined) {
        // Five core Yutai landmarks render as compact micro-dot + 2-char POI.
        const color = lm.color ?? '#ffd166';
        let dotSprite = this.dotSprites.get(color);
        if (!dotSprite) {
          dotSprite = buildPoiDotSprite(color, dpr);
          this.dotSprites.set(color, dotSprite);
        }
        let labelSprite = this.labelSprites.get(poiLabel);
        if (!labelSprite) {
          labelSprite = buildPoiLabelSprite(poiLabel, dpr);
          this.labelSprites.set(poiLabel, labelSprite);
        }
        this.poiMetas.push({
          label: poiLabel,
          color,
          x: lm.x,
          z: lm.z,
          dotSprite,
          labelSprite: labelSprite.canvas,
          labelW: labelSprite.boxW,
          labelH: labelSprite.boxH,
          labelPad: POI_LABEL_PAD,
          labelSpriteW: labelSprite.cssWidth,
          labelSpriteH: labelSprite.cssHeight,
        });
        metas.push({ color, label: '', pillW: 0, sprite: null, isPoi: true });
        continue;
      }
      const kind = landmarkKind(id, name);
      const color = lm.color ?? '#ffd166';
      const key = `${kind}:${color}`;
      let sprite = this.pinSprites.get(key);
      if (!sprite) {
        sprite = buildPinSprite(kind, color, dpr);
        this.pinSprites.set(key, sprite);
      }

      let label = '';
      let pillW = 0;
      if (name.length > 0) {
        label = name.replace(/\s*·\s*/g, '·');
        if (measure) {
          measure.font = LABEL_FONT;
          if (measure.measureText(label).width > maxTextW) {
            while (label.length > 2 && measure.measureText(`${label}…`).width > maxTextW) {
              label = label.slice(0, -1);
            }
            label = `${label}…`;
          }
          const textW = measure.measureText(label).width;
          pillW = Math.ceil(LABEL_PAD_X * 2 + LABEL_DOT_R * 2 + LABEL_DOT_GAP + textW);
        } else {
          pillW = Math.ceil(LABEL_PAD_X * 2 + LABEL_DOT_R * 2 + LABEL_DOT_GAP + label.length * 9.6);
        }
      }
      const meta: LandmarkMeta = { color, label, pillW, sprite, isPoi: false };
      metas.push(meta);
      this.visibleSlots.push({ meta, px: 0, py: 0, dist: 0 });
    }
    this.landmarkMeta = metas;
    // Keep scratch POI slots aligned with the POI meta list (alloc once).
    if (this.poiSlots.length > this.poiMetas.length) {
      this.poiSlots.length = this.poiMetas.length;
    }
    while (this.poiSlots.length < this.poiMetas.length) {
      const meta = this.poiMetas[this.poiSlots.length]!;
      this.poiSlots.push({ meta, mx: 0, my: 0, rim: false, ux: 0, uy: 0 });
    }
    // Chrome (3) + legacy pins + POI markers + POI labels + legacy labels.
    const capacity = (landmarks.length * 3 + 24) * 4;
    if (this.placedRects.length < capacity) this.placedRects = new Float32Array(capacity);
  }

  private rebuildCache(): void {
    // Rider-centred local tile: covers the full viewport square at any heading
    // plus travel margin between rebuilds, at 1:1 backing-canvas device pixels.
    const cx = this.hasPose ? this.lastX : 0;
    const cz = this.hasPose ? this.lastZ : 0;
    const basePxPerM = this.size / (2 * this.viewRadius);
    const halfExtent = this.viewRadius * Math.SQRT2 + this.tileRebuildDist() + TILE_EXTRA_PAD_M;
    const worldSpan = halfExtent * 2;
    let pxPerM = basePxPerM * this.dpr;
    let pixelSize = Math.ceil(worldSpan * pxPerM);
    // Even pixel size keeps the centred 1:1 blit on integer device pixels.
    if (pixelSize % 2 !== 0) pixelSize += 1;
    if (pixelSize > this.maxCachePixels) {
      pixelSize = Math.max(2, this.maxCachePixels - (this.maxCachePixels % 2));
      pxPerM = pixelSize / worldSpan;
    }
    const halfWorld = pixelSize / (2 * pxPerM);
    this.cacheMinX = cx - halfWorld;
    this.cacheMinZ = cz - halfWorld;
    this.cacheWorldW = pixelSize / pxPerM;
    this.cacheWorldH = this.cacheWorldW;
    this.cacheScale = pxPerM;

    const cw = pixelSize;
    const ch = pixelSize;
    const canvas = this.cacheCanvas;
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, cw, ch);

    /** Screen-pixel width → cache-pixel width. */
    const cpx = (screenPx: number): number => (screenPx * this.cacheScale) / basePxPerM;
    const sx = (v: number): number => (v - this.cacheMinX) * this.cacheScale;
    const sy = (v: number): number => (v - this.cacheMinZ) * this.cacheScale;
    const cacheMaxX = this.cacheMinX + this.cacheWorldW;
    const cacheMaxZ = this.cacheMinZ + this.cacheWorldH;
    const overlapsTile = (minX: number, maxX: number, minZ: number, maxZ: number): boolean =>
      maxX >= this.cacheMinX - TILE_CULL_PAD_M &&
      minX <= cacheMaxX + TILE_CULL_PAD_M &&
      maxZ >= this.cacheMinZ - TILE_CULL_PAD_M &&
      minZ <= cacheMaxZ + TILE_CULL_PAD_M;

    const tracePath = (points: readonly MinimapPoint[]): boolean => {
      if (points.length < 2) return false;
      ctx.beginPath();
      ctx.moveTo(sx(points[0]!.x), sy(points[0]!.z));
      for (let i = 1; i < points.length; i++) {
        const p = points[i]!;
        ctx.lineTo(sx(p.x), sy(p.z));
      }
      return true;
    };

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const tracePoly = (points: readonly MinimapPoint[]): boolean => {
      if (points.length < 3) return false;
      ctx.beginPath();
      ctx.moveTo(sx(points[0]!.x), sy(points[0]!.z));
      for (let i = 1; i < points.length; i++) {
        const p = points[i]!;
        ctx.lineTo(sx(p.x), sy(p.z));
      }
      ctx.closePath();
      return true;
    };

    // Subtle world-space grid under everything else.
    ctx.save();
    ctx.lineCap = 'butt';
    const gridStep = this.viewRadius >= 120 ? 50 : 25;
    ctx.strokeStyle = 'rgba(190, 224, 236, 0.045)';
    ctx.lineWidth = Math.max(1, cpx(0.7));
    const maxX = this.cacheMinX + this.cacheWorldW;
    const maxZ = this.cacheMinZ + this.cacheWorldH;
    for (let gx = Math.ceil(this.cacheMinX / gridStep) * gridStep; gx <= maxX; gx += gridStep) {
      const px = sx(gx);
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, ch);
      ctx.stroke();
    }
    for (let gz = Math.ceil(this.cacheMinZ / gridStep) * gridStep; gz <= maxZ; gz += gridStep) {
      const py = sy(gz);
      ctx.beginPath();
      ctx.moveTo(0, py);
      ctx.lineTo(cw, py);
      ctx.stroke();
    }
    ctx.restore();

    // Park / plaza green zones — soft lawn tint with sparse tree specks, under
    // the water and roads so both stay crisp on top of the tint.
    const landmarks = this.data.landmarks ?? [];
    for (const lm of landmarks) {
      const zoneR = parkZoneRadius(lm);
      if (zoneR <= 0) continue;
      if (!overlapsTile(lm.x - zoneR, lm.x + zoneR, lm.z - zoneR, lm.z + zoneR)) continue;
      const zx = sx(lm.x);
      const zy = sy(lm.z);
      const zPx = zoneR * 2 * this.cacheScale;
      if (zPx < 3) continue;
      traceRoundRect(ctx, sx(lm.x - zoneR), sy(lm.z - zoneR), zPx, zPx, zPx * 0.22);
      const lawn = ctx.createRadialGradient(zx, zy, Math.max(1, zPx * 0.06), zx, zy, zPx * 0.74);
      lawn.addColorStop(0, 'rgba(108, 202, 146, 0.2)');
      lawn.addColorStop(0.62, 'rgba(88, 180, 130, 0.13)');
      lawn.addColorStop(1, 'rgba(68, 158, 114, 0.07)');
      ctx.fillStyle = lawn;
      ctx.fill();
      ctx.strokeStyle = 'rgba(154, 228, 178, 0.28)';
      ctx.lineWidth = Math.max(1, cpx(1));
      ctx.stroke();
      // Deterministic tree specks inside the lawn.
      const seed = hashString(lm.id ?? lm.name);
      ctx.fillStyle = 'rgba(164, 234, 186, 0.22)';
      for (let i = 0; i < 7; i++) {
        const ang = (((seed >>> (i * 3)) & 0xff) / 255) * Math.PI * 2;
        const rr = (0.3 + (((seed >>> (i * 5 + 1)) & 0x7f) / 127) * 0.46) * zoneR;
        ctx.beginPath();
        ctx.arc(sx(lm.x + Math.cos(ang) * rr), sy(lm.z + Math.sin(ang) * rr), Math.max(1, cpx(1.5)), 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Water polygons — jade canal ribbon with crisp double shoreline and an
    // inner shallow band + flow sheen; ponds stay quieter than the river.
    const waterPolys = this.data.waterPolygons ?? [];
    for (const area of waterPolys) {
      if (area.points.length < 3) continue;
      let pMinX = Infinity;
      let pMaxX = -Infinity;
      let pMinZ = Infinity;
      let pMaxZ = -Infinity;
      for (const p of area.points) {
        if (p.x < pMinX) pMinX = p.x;
        if (p.x > pMaxX) pMaxX = p.x;
        if (p.z < pMinZ) pMinZ = p.z;
        if (p.z > pMaxZ) pMaxZ = p.z;
      }
      if (!overlapsTile(pMinX, pMaxX, pMinZ, pMaxZ)) continue;
      const isRiver = area.kind === 'river';

      // Soft embankment halo spilling outside the shoreline.
      tracePoly(area.points);
      ctx.strokeStyle = isRiver ? 'rgba(118, 218, 212, 0.16)' : 'rgba(92, 190, 210, 0.1)';
      ctx.lineWidth = cpx(isRiver ? 7.5 : 4);
      ctx.stroke();

      // Base water fill.
      tracePoly(area.points);
      ctx.fillStyle = isRiver ? 'rgba(22, 112, 136, 0.64)' : 'rgba(38, 124, 148, 0.4)';
      ctx.fill();

      if (isRiver) {
        // Inner shallow band: brighter jade hugging the banks, clipped to water.
        ctx.save();
        tracePoly(area.points);
        ctx.clip();
        tracePoly(area.points);
        ctx.strokeStyle = 'rgba(92, 216, 218, 0.2)';
        ctx.lineWidth = cpx(9);
        ctx.stroke();
        tracePoly(area.points);
        ctx.strokeStyle = 'rgba(128, 232, 228, 0.14)';
        ctx.lineWidth = cpx(4.5);
        ctx.stroke();

        // Flow sheen: dashed lines parallel to the canal's principal axis.
        let cx = 0;
        let cz = 0;
        for (const p of area.points) {
          cx += p.x;
          cz += p.z;
        }
        cx /= area.points.length;
        cz /= area.points.length;
        let sxx = 0;
        let szz = 0;
        let sxz = 0;
        for (const p of area.points) {
          const dx = p.x - cx;
          const dz = p.z - cz;
          sxx += dx * dx;
          szz += dz * dz;
          sxz += dx * dz;
        }
        const theta = 0.5 * Math.atan2(2 * sxz, sxx - szz);
        const ux = Math.cos(theta);
        const uz = Math.sin(theta);
        const nx = -uz;
        const nz = ux;
        let minU = Infinity;
        let maxU = -Infinity;
        let minN = Infinity;
        let maxN = -Infinity;
        for (const p of area.points) {
          const qx = sx(p.x);
          const qy = sy(p.z);
          const u = qx * ux + qy * uz;
          const n = qx * nx + qy * nz;
          if (u < minU) minU = u;
          if (u > maxU) maxU = u;
          if (n < minN) minN = n;
          if (n > maxN) maxN = n;
        }
        const spacing = Math.max(3, cpx(13));
        ctx.save();
        ctx.lineCap = 'butt';
        ctx.setLineDash([cpx(11), cpx(15)]);
        ctx.strokeStyle = 'rgba(196, 246, 240, 0.1)';
        ctx.lineWidth = Math.max(1, cpx(0.95));
        for (let nPos = minN + spacing * 0.5; nPos < maxN; nPos += spacing) {
          const ax = minU * ux + nPos * nx;
          const ay = minU * uz + nPos * nz;
          const bx = maxU * ux + nPos * nx;
          const by = maxU * uz + nPos * nz;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.stroke();
        }
        ctx.restore();
        ctx.restore();
      }

      // Crisp shoreline: dark water-edge under-line + bright aqua bank.
      tracePoly(area.points);
      ctx.strokeStyle = isRiver ? 'rgba(4, 18, 27, 0.62)' : 'rgba(4, 18, 27, 0.4)';
      ctx.lineWidth = Math.max(1, cpx(isRiver ? 1.8 : 1.3));
      ctx.stroke();
      tracePoly(area.points);
      ctx.strokeStyle = isRiver ? 'rgba(174, 244, 238, 0.68)' : 'rgba(140, 214, 224, 0.46)';
      ctx.lineWidth = Math.max(1, cpx(isRiver ? 0.95 : 0.8));
      ctx.stroke();
    }

    // Water channel lines (soft bank + dark edge + jade core + pale shimmer).
    const waterLines = this.data.waterLines ?? [];
    for (const line of waterLines) {
      if (line.points.length < 2) continue;
      let lMinX = Infinity;
      let lMaxX = -Infinity;
      let lMinZ = Infinity;
      let lMaxZ = -Infinity;
      for (const p of line.points) {
        if (p.x < lMinX) lMinX = p.x;
        if (p.x > lMaxX) lMaxX = p.x;
        if (p.z < lMinZ) lMinZ = p.z;
        if (p.z > lMaxZ) lMaxZ = p.z;
      }
      if (!overlapsTile(lMinX, lMaxX, lMinZ, lMaxZ)) continue;
      if (!tracePath(line.points)) continue;
      const isRiver = line.kind === 'river' || (line.name?.includes('河') ?? false);
      const wPx = clamp((line.width ?? 10) * (isRiver ? 0.34 : 0.28), 3, 8.5);
      ctx.strokeStyle = 'rgba(110, 214, 210, 0.16)';
      ctx.lineWidth = cpx(wPx * 1.9);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(4, 18, 27, 0.58)';
      ctx.lineWidth = cpx(wPx + 1.5);
      ctx.stroke();
      ctx.strokeStyle = isRiver ? 'rgba(46, 164, 184, 0.86)' : 'rgba(54, 156, 180, 0.7)';
      ctx.lineWidth = cpx(wPx);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(168, 238, 228, 0.42)';
      ctx.lineWidth = Math.max(1, cpx(wPx * 0.28));
      ctx.stroke();
    }

    // Rideable bounds (dashed).
    const b = this.data.bounds;
    if (b) {
      ctx.save();
      ctx.setLineDash([cpx(4), cpx(4)]);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
      ctx.lineWidth = Math.max(1, cpx(1));
      ctx.strokeRect(sx(b.minX), sy(b.minZ), (b.maxX - b.minX) * this.cacheScale, (b.maxZ - b.minZ) * this.cacheScale);
      ctx.restore();
    }

    // Roads — tiered passes (glow → per-tier casing → gold rim → fill → centre
    // dash) so junctions merge cleanly and gold boulevards read above the
    // subtle secondary/street network.
    const styled = this.data.roads.map((route) => {
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of route.points) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      return {
        route,
        style: roadStyle(route),
        visible: overlapsTile(minX, maxX, minZ, maxZ),
      };
    });

    for (const entry of styled) {
      if (!entry.visible || !entry.style.glow) continue;
      if (!tracePath(entry.route.points)) continue;
      ctx.strokeStyle = entry.style.glow;
      ctx.lineWidth = cpx(entry.style.screenWidth + 8);
      ctx.stroke();
    }
    for (const tier of ROAD_TIERS) {
      const tierRoads = styled.filter((entry) => entry.visible && entry.style.tier === tier);
      for (const { route, style } of tierRoads) {
        if (!tracePath(route.points)) continue;
        ctx.strokeStyle = style.casing;
        ctx.lineWidth = cpx(style.screenWidth + style.casingExtra);
        ctx.stroke();
      }
      for (const { route, style } of tierRoads) {
        if (!style.rim) continue;
        if (!tracePath(route.points)) continue;
        ctx.strokeStyle = style.rim;
        ctx.lineWidth = cpx(style.screenWidth + (style.rimExtra ?? 1.6));
        ctx.stroke();
      }
      for (const { route, style } of tierRoads) {
        if (!tracePath(route.points)) continue;
        ctx.strokeStyle = style.fill;
        ctx.lineWidth = cpx(style.screenWidth);
        ctx.stroke();
      }
      for (const { route, style } of tierRoads) {
        if (!style.centerDash) continue;
        if (!tracePath(route.points)) continue;
        ctx.save();
        ctx.setLineDash([cpx(5), cpx(4.5)]);
        ctx.strokeStyle = style.centerDash;
        ctx.lineWidth = Math.max(1, cpx(1.05));
        ctx.stroke();
        ctx.restore();
      }
    }

    // Bridge span symbols — abutment brackets at both ends + pier ticks across
    // the deck so river crossings read as bridges, not just golden roads; the
    // 西支河 crossing splits into three spans at its two interior piers.
    const strokeBar = (
      px: number,
      py: number,
      nx: number,
      ny: number,
      half: number,
      color: string,
      width: number,
      cap: CanvasLineCap,
    ): void => {
      ctx.save();
      ctx.lineCap = cap;
      ctx.beginPath();
      ctx.moveTo(px - nx * half, py - ny * half);
      ctx.lineTo(px + nx * half, py + ny * half);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
      ctx.restore();
    };

    // Draw one bridge span symbol over cache-space points: optional bright
    // deck overlay (for implicit road-over-water crossings), abutment brackets
    // at both ends and evenly spaced pier ticks (two interior piers split the
    // ~53 m 西支河 three-arch stone bridge crossing into three spans at the
    // default zoom).
    const drawSpan = (pts: readonly { x: number; y: number }[], style: RoadStyle, overlayDeck: boolean): void => {
      if (pts.length < 2) return;
      const segLen: number[] = [];
      let total = 0;
      for (let i = 1; i < pts.length; i++) {
        const len = Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
        segLen.push(len);
        total += len;
      }
      if (total < 1) return;
      if (overlayDeck && total > cpx(110)) return;
      if (!overlayDeck && total < cpx(4)) return;

      if (overlayDeck) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(pts[0]!.x, pts[0]!.y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i]!.x, pts[i]!.y);
        ctx.strokeStyle = 'rgba(255, 252, 242, 0.98)';
        ctx.lineWidth = cpx(style.screenWidth * 0.94);
        ctx.stroke();
        ctx.restore();
      }

      // Abutment brackets (dark under-stroke + bright gold bar).
      const first = pts[0]!;
      const second = pts[1]!;
      const last = pts[pts.length - 1]!;
      const beforeLast = pts[pts.length - 2]!;
      const startDx = second.x - first.x;
      const startDy = second.y - first.y;
      const startL = Math.hypot(startDx, startDy) || 1;
      const endDx = last.x - beforeLast.x;
      const endDy = last.y - beforeLast.y;
      const endL = Math.hypot(endDx, endDy) || 1;
      const halfBar = cpx(style.screenWidth * 0.5 + 3.2);
      const ends: Array<{ x: number; y: number; nx: number; ny: number }> = [
        { x: first.x, y: first.y, nx: -startDy / startL, ny: startDx / startL },
        { x: last.x, y: last.y, nx: -endDy / endL, ny: endDx / endL },
      ];
      for (const e of ends) {
        strokeBar(e.x, e.y, e.nx, e.ny, halfBar + cpx(1.1), 'rgba(8, 13, 18, 0.95)', cpx(3.6), 'round');
        strokeBar(e.x, e.y, e.nx, e.ny, halfBar, 'rgba(255, 240, 196, 0.98)', cpx(1.8), 'round');
      }

      // Pier ticks divide the deck into equal spans: at the default zoom the
      // ~53 m 西支河 river crossing yields two interior piers (three spans),
      // short bridges keep a single centred tick, and bays stay ~20 screen px
      // wide (capped at 8 ticks) on long spans so the deck never reads as a
      // dashed road.
      const halfDeck = cpx(style.screenWidth * 0.34);
      const tickColor = 'rgba(150, 102, 40, 0.6)';
      const tickW = Math.max(1, cpx(0.95));
      const totalScreenPx = (total * basePxPerM) / this.cacheScale;
      const tickCount = clamp(Math.round(totalScreenPx / 20) - 1, 1, 8);
      for (let ti = 1; ti <= tickCount; ti++) {
        const target = (total * ti) / (tickCount + 1);
        let acc = 0;
        for (let i = 0; i < segLen.length; i++) {
          const len = segLen[i]!;
          if (len <= 0.001) continue;
          if (acc + len >= target || i === segLen.length - 1) {
            const t = Math.max(0, Math.min(len, target - acc));
            const a = pts[i]!;
            const bpt = pts[i + 1]!;
            const dx = (bpt.x - a.x) / len;
            const dy = (bpt.y - a.y) / len;
            strokeBar(a.x + dx * t, a.y + dy * t, -dy, dx, halfDeck, tickColor, tickW, 'butt');
            break;
          }
          acc += len;
        }
      }
    };

    // Explicit bridge-kind routes.
    for (const entry of styled) {
      if (!entry.visible || entry.style.tier !== 'bridge' || entry.route.points.length < 2) continue;
      drawSpan(
        entry.route.points.map((p) => ({ x: sx(p.x), y: sy(p.z) })),
        entry.style,
        false,
      );
    }

    // Implicit road-over-water spans: any arterial / collector route crossing a
    // river polygon gets a bright deck overlay + brackets + pier ticks, so the
    // 湖陵二路 × 西支河 crossing reads as a bridge even when the IR road record
    // isn't flagged `bridge`.
    const pointInPoly = (px: number, pz: number, poly: readonly MinimapPoint[]): boolean => {
      let inside = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i]!;
        const b = poly[j]!;
        if (a.z > pz !== b.z > pz && px < ((b.x - a.x) * (pz - a.z)) / (b.z - a.z) + a.x) inside = !inside;
      }
      return inside;
    };
    const riverPolys = waterPolys
      .filter((area) => area.kind === 'river' && area.points.length >= 3)
      .map((area) => area.points);
    if (riverPolys.length > 0) {
      for (const entry of styled) {
        if (!entry.visible) continue;
        const { route, style } = entry;
        if (style.tier !== 'arterial' && style.tier !== 'collector') continue;
        if (route.kind === 'bridge') continue;
        const pts = route.points;
        if (pts.length < 2) continue;
        for (const poly of riverPolys) {
          let pMinX = Infinity;
          let pMaxX = -Infinity;
          let pMinZ = Infinity;
          let pMaxZ = -Infinity;
          for (const p of poly) {
            if (p.x < pMinX) pMinX = p.x;
            if (p.x > pMaxX) pMaxX = p.x;
            if (p.z < pMinZ) pMinZ = p.z;
            if (p.z > pMaxZ) pMaxZ = p.z;
          }
          let run: MinimapPoint[] | null = null;
          let runFromBoundary = false;
          let prevPt = pts[0]!;
          let prevIn = pointInPoly(prevPt.x, prevPt.z, poly);
          if (prevIn) run = [{ x: prevPt.x, z: prevPt.z }];
          for (let i = 1; i < pts.length; i++) {
            const cur = pts[i]!;
            const segX = cur.x - prevPt.x;
            const segZ = cur.z - prevPt.z;
            const segLenW = Math.hypot(segX, segZ);
            if (segLenW < 1e-6) continue;
            // Quick bbox reject while outside the river.
            if (
              run === null &&
              (Math.max(prevPt.x, cur.x) < pMinX ||
                Math.min(prevPt.x, cur.x) > pMaxX ||
                Math.max(prevPt.z, cur.z) < pMinZ ||
                Math.min(prevPt.z, cur.z) > pMaxZ)
            ) {
              prevPt = cur;
              prevIn = false;
              continue;
            }
            const steps = Math.max(1, Math.ceil(segLenW / 1.2));
            let lastInside = prevIn;
            let lastX = prevPt.x;
            let lastZ = prevPt.z;
            for (let s = 1; s <= steps; s++) {
              const t = s / steps;
              const px = prevPt.x + segX * t;
              const pz = prevPt.z + segZ * t;
              const inside = pointInPoly(px, pz, poly);
              if (inside !== lastInside) {
                // Bisect the shoreline crossing between the two samples.
                let lo = 0;
                let hi = 1;
                for (let k = 0; k < 8; k++) {
                  const mid = (lo + hi) * 0.5;
                  if (pointInPoly(lastX + (px - lastX) * mid, lastZ + (pz - lastZ) * mid, poly) === lastInside) {
                    lo = mid;
                  } else {
                    hi = mid;
                  }
                }
                const crossT = (lo + hi) * 0.5;
                const bp = { x: lastX + (px - lastX) * crossT, z: lastZ + (pz - lastZ) * crossT };
                if (inside) {
                  run = [bp];
                  runFromBoundary = true;
                } else if (run) {
                  run.push(bp);
                  if (runFromBoundary && run.length >= 2) {
                    drawSpan(
                      run.map((q) => ({ x: sx(q.x), y: sy(q.z) })),
                      style,
                      true,
                    );
                  }
                  run = null;
                  runFromBoundary = false;
                }
              }
              if (inside && run) run.push({ x: px, z: pz });
              lastInside = inside;
              lastX = px;
              lastZ = pz;
            }
            prevPt = cur;
            prevIn = lastInside;
          }
          if (run && runFromBoundary && run.length >= 2) {
            drawSpan(
              run.map((q) => ({ x: sx(q.x), y: sy(q.z) })),
              style,
              true,
            );
          }
        }
      }
    }
  }

  private draw(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const size = this.size;
    const dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, size, size);

    // Pre-rendered glassy backdrop (never re-creates its radial gradient).
    ctx.drawImage(this.bgCanvas, 0, 0, size, size);

    const x = this.lastX;
    const z = this.lastZ;
    const yaw = this.smoothedYaw;
    const s = size / (2 * this.viewRadius);
    const half = size * 0.5;
    const headingUp = this.headingUp;
    const cosY = headingUp ? Math.cos(yaw) : 1;
    const sinY = headingUp ? Math.sin(yaw) : 0;

    // Pre-rendered map, rider-centred (optionally heading-up).
    ctx.save();
    ctx.translate(half, half);
    if (headingUp) ctx.rotate(yaw);
    ctx.scale(s, s);
    ctx.translate(-x, -z);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.cacheCanvas, this.cacheMinX, this.cacheMinZ, this.cacheWorldW, this.cacheWorldH);
    ctx.restore();

    // Pre-rendered soft focus vignette toward the edges.
    ctx.drawImage(this.shadeCanvas, 0, 0, size, size);

    // Warm amber breadcrumb trail behind the rider (ring buffer → scratch
    // screen buffer; alpha varies via globalAlpha so no colour strings alloc).
    const trailCount = this.trailCount;
    if (trailCount >= 1) {
      const trailBuf = this.trailBuf;
      const trailScreen = this.trailScreen;
      let n = 0;
      for (let i = 0; i < trailCount; i++) {
        const idx = ((this.trailHead + i) % TRAIL_MAX_POINTS) * 2;
        let dx = (trailBuf[idx]! - x) * s;
        let dy = (trailBuf[idx + 1]! - z) * s;
        if (headingUp) {
          const rx = cosY * dx - sinY * dy;
          dy = sinY * dx + cosY * dy;
          dx = rx;
        }
        trailScreen[n * 2] = half + dx;
        trailScreen[n * 2 + 1] = half + dy;
        n++;
      }
      const tailIdx = ((this.trailHead + trailCount - 1) % TRAIL_MAX_POINTS) * 2;
      if (Math.hypot(x - trailBuf[tailIdx]!, z - trailBuf[tailIdx + 1]!) > 0.2) {
        trailScreen[n * 2] = half;
        trailScreen[n * 2 + 1] = half;
        n++;
      }
      if (n >= 2) {
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        // Dark shelf + soft warm under-glow so the trail stays readable on light roads.
        ctx.beginPath();
        ctx.moveTo(trailScreen[0]!, trailScreen[1]!);
        for (let i = 1; i < n; i++) ctx.lineTo(trailScreen[i * 2]!, trailScreen[i * 2 + 1]!);
        ctx.strokeStyle = 'rgba(4, 10, 16, 0.5)';
        ctx.lineWidth = 4.6;
        ctx.stroke();
        ctx.strokeStyle = 'rgba(255, 190, 96, 0.12)';
        ctx.lineWidth = 7.5;
        ctx.stroke();
        // Fading segments: older faint + thin, newer brighter + thicker.
        ctx.strokeStyle = 'rgb(255, 198, 104)';
        ctx.fillStyle = 'rgb(255, 206, 122)';
        for (let i = 1; i < n; i++) {
          const t = i / (n - 1);
          const ax = trailScreen[(i - 1) * 2]!;
          const ay = trailScreen[(i - 1) * 2 + 1]!;
          const bx = trailScreen[i * 2]!;
          const by = trailScreen[i * 2 + 1]!;
          ctx.globalAlpha = 0.12 + 0.52 * t * t;
          ctx.lineWidth = 1.2 + 1.8 * t;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.stroke();
          // Sparse breadcrumb dots along the older trail.
          if (i < n - 1 && i % 5 === 0) {
            ctx.globalAlpha = 0.22 + 0.3 * t;
            ctx.beginPath();
            ctx.arc(bx, by, 1.25, 0, TWO_PI);
            ctx.fill();
          }
        }
        ctx.restore();
      }
    }

    // Compass ring radius + north-badge position (computed early so landmark
    // labels reserve the actual, inward-inset badge rect wherever it sits).
    // The badge centre uses northR (half - 15), 4px further inward than the
    // ring (half - 11), so its circle + stroke + glyph stay 100% unclipped by
    // the panel's 22px rounded corners at every heading angle / DPR.
    const northR = half - NORTH_BADGE_INSET;
    const northDx = headingUp ? Math.sin(yaw) : 0;
    const northDy = headingUp ? -Math.cos(yaw) : -1;
    const nx = half + northDx * northR;
    const ny = half + northDy * northR;

    // Landmark markers: compact 2-char POIs for the five core landmarks + the
    // Sinopec fuel pin, then collision-avoiding labels (all markers first so
    // labels never cover dots, pins, the rider chevron or compass chrome).
    const landmarks = this.data.landmarks;
    if (landmarks && landmarks.length > 0) {
      if (this.landmarkMeta.length !== landmarks.length) this.rebuildLandmarkMeta();
      const metas = this.landmarkMeta;
      const slots = this.visibleSlots;
      let vc = 0;
      for (let i = 0; i < landmarks.length; i++) {
        const meta = metas[i]!;
        if (meta.isPoi) continue; // rendered by the compact POI micro-dot layer
        const lm = landmarks[i]!;
        let dx = (lm.x - x) * s;
        let dy = (lm.z - z) * s;
        if (headingUp) {
          const rx = cosY * dx - sinY * dy;
          dy = sinY * dx + cosY * dy;
          dx = rx;
        }
        const px = half + dx;
        const py = half + dy;
        // Clean viewport bounds: drop markers fully outside the map (including
        // visible corners — no radial pre-cull that would hide them).
        if (px < -2 || px > size + 2 || py < -2 || py > size + 2) continue;
        let slot = slots[vc];
        if (!slot) {
          slot = { meta, px: 0, py: 0, dist: 0 };
          slots.push(slot);
        }
        slot.meta = meta;
        slot.px = px;
        slot.py = py;
        slot.dist = dx * dx + dy * dy;
        vc++;
      }
      // Insertion sort nearest-first, in place (allocation-free; n is tiny).
      for (let i = 1; i < vc; i++) {
        const cur = slots[i]!;
        let j = i - 1;
        while (j >= 0 && slots[j]!.dist > cur.dist) {
          slots[j + 1] = slots[j]!;
          j--;
        }
        slots[j + 1] = cur;
      }

      // Shared placed-rect scratch: screen chrome → legacy pins → POI markers
      // → POI labels → legacy pill labels.
      const placed = this.placedRects;
      let placedCount = 0;
      placed[0] = nx - NORTH_BADGE_RESERVE_HALF;
      placed[1] = ny - NORTH_BADGE_RESERVE_HALF;
      placed[2] = NORTH_BADGE_RESERVE_HALF * 2;
      placed[3] = NORTH_BADGE_RESERVE_HALF * 2;
      placed[4] = this.scalePillX - 3;
      placed[5] = this.scalePillY - 3;
      placed[6] = this.scalePillW + 6;
      placed[7] = this.scalePillH + 6;
      placed[8] = half - POI_ARROW_RESERVE_HALF;
      placed[9] = half - POI_ARROW_RESERVE_HALF;
      placed[10] = POI_ARROW_RESERVE_HALF * 2;
      placed[11] = POI_ARROW_RESERVE_HALF * 2;
      placedCount = 3;

      ctx.save();
      // Phase 1: legacy pin sprites (Sinopec fuel badge); reserve their discs.
      for (let i = 0; i < vc; i++) {
        const slot = slots[i]!;
        const sprite = slot.meta.sprite;
        if (sprite) {
          ctx.drawImage(
            sprite,
            slot.px - PIN_SPRITE_HALF,
            slot.py - PIN_SPRITE_HALF,
            PIN_SPRITE_HALF * 2,
            PIN_SPRITE_HALF * 2,
          );
        } else {
          ctx.beginPath();
          ctx.arc(slot.px, slot.py, 4.2, 0, TWO_PI);
          ctx.fillStyle = slot.meta.color;
          ctx.fill();
        }
        const o = placedCount * 4;
        if (o + 3 < placed.length) {
          placed[o] = slot.px - PIN_RECT_HALF;
          placed[o + 1] = slot.py - PIN_RECT_HALF;
          placed[o + 2] = PIN_RECT_HALF * 2;
          placed[o + 3] = PIN_RECT_HALF * 2;
          placedCount++;
        }
      }

      // Phase 2: compact landmark POI markers (micro-dots). Points outside the
      // safe map disc clamp to its rim at their true bearing and slide along
      // the rim (minimal angular offset) so dots never stack on each other,
      // the N badge or the scale-bar pill.
      const poiMetas = this.poiMetas;
      const poiSlots = this.poiSlots;
      const rimR = half - POI_RIM_INSET;
      const mr = this.markerRects;
      mr[0] = nx - NORTH_BADGE_RESERVE_HALF;
      mr[1] = ny - NORTH_BADGE_RESERVE_HALF;
      mr[2] = NORTH_BADGE_RESERVE_HALF * 2;
      mr[3] = NORTH_BADGE_RESERVE_HALF * 2;
      mr[4] = this.scalePillX - 3;
      mr[5] = this.scalePillY - 3;
      mr[6] = this.scalePillW + 6;
      mr[7] = this.scalePillH + 6;
      let mrCount = 2;
      const markerSize = POI_MARKER_HALF * 2;
      for (let pi = 0; pi < poiMetas.length; pi++) {
        const meta = poiMetas[pi]!;
        let slot = poiSlots[pi];
        if (!slot) {
          slot = { meta, mx: 0, my: 0, rim: false, ux: 0, uy: 0 };
          poiSlots.push(slot);
        }
        slot.meta = meta;
        let dx = (meta.x - x) * s;
        let dy = (meta.z - z) * s;
        if (headingUp) {
          const rx = cosY * dx - sinY * dy;
          dy = sinY * dx + cosY * dy;
          dx = rx;
        }
        const dist = Math.hypot(dx, dy);
        let mx = 0;
        let my = 0;
        let ux = 0;
        let uy = -1;
        let rim = false;
        let settled = false;
        if (dist <= rimR && dist > 1e-4) {
          const ax = half + dx;
          const ay = half + dy;
          if (
            !rectHitsRects(mr, mrCount, ax - POI_MARKER_HALF, ay - POI_MARKER_HALF, markerSize, markerSize, 2.4)
          ) {
            mx = ax;
            my = ay;
            ux = dx / dist;
            uy = dy / dist;
            settled = true;
          }
        }
        if (!settled) {
          rim = true;
          const baseAng = dist > 1e-4 ? Math.atan2(dy, dx) : -Math.PI / 2;
          let found = false;
          for (let stepIdx = 0; stepIdx * POI_RIM_STEP <= POI_RIM_MAX_SWEEP; stepIdx++) {
            const off = stepIdx * POI_RIM_STEP;
            const tries = stepIdx === 0 ? 1 : 2;
            for (let ti = 0; ti < tries; ti++) {
              const ang = baseAng + (ti === 0 ? off : -off);
              const ax = half + Math.cos(ang) * rimR;
              const ay = half + Math.sin(ang) * rimR;
              if (
                rectHitsRects(mr, mrCount, ax - POI_MARKER_HALF, ay - POI_MARKER_HALF, markerSize, markerSize, 2.4)
              ) {
                continue;
              }
              mx = ax;
              my = ay;
              ux = Math.cos(ang);
              uy = Math.sin(ang);
              found = true;
              break;
            }
            if (found) break;
          }
          if (!found) {
            mx = half + Math.cos(baseAng) * rimR;
            my = half + Math.sin(baseAng) * rimR;
            ux = Math.cos(baseAng);
            uy = Math.sin(baseAng);
          }
        }
        slot.mx = mx;
        slot.my = my;
        slot.rim = rim;
        slot.ux = ux;
        slot.uy = uy;
        const mo = mrCount * 4;
        if (mo + 3 < mr.length) {
          mr[mo] = mx - POI_MARKER_HALF;
          mr[mo + 1] = my - POI_MARKER_HALF;
          mr[mo + 2] = markerSize;
          mr[mo + 3] = markerSize;
          mrCount++;
        }
        const po = placedCount * 4;
        if (po + 3 < placed.length) {
          placed[po] = mx - POI_MARKER_HALF;
          placed[po + 1] = my - POI_MARKER_HALF;
          placed[po + 2] = markerSize;
          placed[po + 3] = markerSize;
          placedCount++;
        }
      }
      // Draw POI micro-dots (rim-clamped markers also get an outward bearing tick).
      for (let pi = 0; pi < poiMetas.length; pi++) {
        const slot = poiSlots[pi]!;
        const meta = slot.meta;
        if (slot.rim) {
          ctx.save();
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(slot.mx + slot.ux * POI_TICK_INNER, slot.my + slot.uy * POI_TICK_INNER);
          ctx.lineTo(slot.mx + slot.ux * POI_TICK_OUTER, slot.my + slot.uy * POI_TICK_OUTER);
          ctx.strokeStyle = POI_TICK_DARK;
          ctx.lineWidth = 2.2;
          ctx.stroke();
          ctx.strokeStyle = meta.color;
          ctx.lineWidth = 1.1;
          ctx.stroke();
          ctx.restore();
        }
        if (meta.dotSprite) {
          ctx.drawImage(
            meta.dotSprite,
            slot.mx - POI_DOT_SPRITE_HALF,
            slot.my - POI_DOT_SPRITE_HALF,
            POI_DOT_SPRITE_HALF * 2,
            POI_DOT_SPRITE_HALF * 2,
          );
        }
      }

      if (this.showLabels) {
        // Phase 3: compact 2-char POI labels (halo-stroked sprites, no pill).
        // Candidates fan around the dot; each label is clamped inside the safe
        // rounded panel inset and rejected if it touches any placed rect.
        for (let pi = 0; pi < poiMetas.length; pi++) {
          const slot = poiSlots[pi]!;
          const meta = slot.meta;
          const labelSprite = meta.labelSprite;
          if (!labelSprite) continue;
          const lw = meta.labelW;
          const lh = meta.labelH;
          const maxLx = size - POI_SAFE_EDGE - lw;
          const maxLy = size - POI_SAFE_EDGE - lh;
          if (maxLx < POI_SAFE_EDGE || maxLy < POI_SAFE_EDGE) continue;
          let lx = -1;
          let ly = -1;
          for (let ci = 0; ci < POI_CANDIDATE_COUNT; ci++) {
            const c = ci * 3;
            const ax = POI_CANDIDATES[c]!;
            const ay = POI_CANDIDATES[c + 1]!;
            const g = POI_CANDIDATES[c + 2]!;
            const ox = ax > 0 ? slot.mx + g : ax < 0 ? slot.mx - g - lw : slot.mx - lw * 0.5;
            const oy = ay > 0 ? slot.my + g : ay < 0 ? slot.my - g - lh : slot.my - lh * 0.5;
            const cx = ox < POI_SAFE_EDGE ? POI_SAFE_EDGE : ox > maxLx ? maxLx : ox;
            const cy = oy < POI_SAFE_EDGE ? POI_SAFE_EDGE : oy > maxLy ? maxLy : oy;
            if (!rectInsideRoundedPanel(cx, cy, lw, lh, size, POI_PANEL_RADIUS, POI_SAFE_EDGE)) continue;
            if (rectHitsRects(placed, placedCount, cx, cy, lw, lh, 2)) continue;
            lx = cx;
            ly = cy;
            break;
          }
          if (lx < 0) continue; // no collision-free spot
          const po = placedCount * 4;
          if (po + 3 < placed.length) {
            placed[po] = lx;
            placed[po + 1] = ly;
            placed[po + 2] = lw;
            placed[po + 3] = lh;
            placedCount++;
          }
          // Thin leader when the label sits on a farther ring (dense cluster).
          const nearestX = slot.mx < lx ? lx : slot.mx > lx + lw ? lx + lw : slot.mx;
          const nearestY = slot.my < ly ? ly : slot.my > ly + lh ? ly + lh : slot.my;
          let ldx = nearestX - slot.mx;
          let ldy = nearestY - slot.my;
          const ld2 = ldx * ldx + ldy * ldy;
          if (ld2 > POI_LEADER_DIST_SQ) {
            const ld = Math.sqrt(ld2);
            ldx /= ld;
            ldy /= ld;
            ctx.beginPath();
            ctx.moveTo(slot.mx + ldx * (POI_MARKER_HALF + 0.5), slot.my + ldy * (POI_MARKER_HALF + 0.5));
            ctx.lineTo(nearestX, nearestY);
            ctx.strokeStyle = 'rgba(4, 10, 16, 0.55)';
            ctx.lineWidth = 2.2;
            ctx.stroke();
            ctx.strokeStyle = 'rgba(226, 242, 252, 0.42)';
            ctx.lineWidth = 1;
            ctx.stroke();
          }
          ctx.drawImage(
            labelSprite,
            lx - meta.labelPad,
            ly - meta.labelPad,
            meta.labelSpriteW,
            meta.labelSpriteH,
          );
        }

        // Phase 4: legacy pill-backed labels (nearest-first, collision-free).
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        ctx.font = LABEL_FONT;
        const pillH = LABEL_PILL_H;
        for (let vi = 0; vi < vc; vi++) {
          const slot = slots[vi]!;
          const meta = slot.meta;
          if (meta.pillW <= 0 || meta.label.length === 0) continue;
          const px = slot.px;
          const py = slot.py;
          const pillW = meta.pillW;
          const maxLx = size - LABEL_EDGE - pillW;
          if (maxLx < LABEL_EDGE) continue;
          const maxLy = size - LABEL_EDGE - pillH;

          let lx = -1;
          let ly = 0;
          for (let ci = 0; ci < LABEL_CANDIDATE_COUNT; ci++) {
            const c = ci * 3;
            const ax = LABEL_CANDIDATES[c]!;
            const ay = LABEL_CANDIDATES[c + 1]!;
            const g = LABEL_CANDIDATES[c + 2]!;
            const ox = ax > 0 ? px + g : ax < 0 ? px - g - pillW : px - pillW * 0.5;
            const oy = ay > 0 ? py + g : ay < 0 ? py - g - pillH : py - pillH * 0.5;
            // Clamp inside the viewport border so pills are never clipped.
            const cx = ox < LABEL_EDGE ? LABEL_EDGE : ox > maxLx ? maxLx : ox;
            const cy = oy < LABEL_EDGE ? LABEL_EDGE : oy > maxLy ? maxLy : oy;
            if (!rectInsideRoundedPanel(cx, cy, pillW, pillH, size, POI_PANEL_RADIUS, LABEL_EDGE)) continue;
            if (rectHitsRects(placed, placedCount, cx, cy, pillW, pillH, 2)) continue;
            lx = cx;
            ly = cy;
            break;
          }
          if (lx < 0) continue; // no collision-free spot for this label

          const po = placedCount * 4;
          if (po + 3 < placed.length) {
            placed[po] = lx;
            placed[po + 1] = ly;
            placed[po + 2] = pillW;
            placed[po + 3] = pillH;
            placedCount++;
          }

          // Thin leader when the pill was pushed away from its pin.
          const nearestX = px < lx ? lx : px > lx + pillW ? lx + pillW : px;
          const nearestY = py < ly ? ly : py > ly + pillH ? ly + pillH : py;
          const ldx = nearestX - px;
          const ldy = nearestY - py;
          if (ldx * ldx + ldy * ldy > LEADER_DIST_SQ) {
            ctx.beginPath();
            ctx.moveTo(px, py);
            ctx.lineTo(nearestX, nearestY);
            ctx.strokeStyle = 'rgba(226, 242, 252, 0.42)';
            ctx.lineWidth = 1;
            ctx.stroke();
          }

          const cy = ly + pillH * 0.5;
          // Pill body with subtle drop shadow + hairline border.
          ctx.save();
          ctx.shadowColor = 'rgba(2, 8, 14, 0.6)';
          ctx.shadowBlur = 5;
          ctx.shadowOffsetY = 1.5;
          traceRoundRect(ctx, lx, ly, pillW, pillH, pillH * 0.5);
          ctx.fillStyle = 'rgba(6, 15, 24, 0.88)';
          ctx.fill();
          ctx.restore();
          traceRoundRect(ctx, lx, ly, pillW, pillH, pillH * 0.5);
          ctx.lineWidth = 1;
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
          ctx.stroke();
          // Colour accent dot matching the pin.
          ctx.beginPath();
          ctx.arc(lx + LABEL_PAD_X + LABEL_DOT_R, cy, LABEL_DOT_R, 0, TWO_PI);
          ctx.fillStyle = meta.color;
          ctx.fill();
          ctx.lineWidth = 0.9;
          ctx.strokeStyle = 'rgba(5, 11, 18, 0.8)';
          ctx.stroke();
          ctx.fillStyle = 'rgba(247, 251, 255, 0.97)';
          ctx.fillText(meta.label, lx + LABEL_TEXT_OFFSET, cy + 0.5);
        }
      }
      ctx.restore();
    }

    // Rider view cone + heading arrow (always centred; baked sprite rotated
    // by the smoothed heading so tiny jitter eases while teleports snap).
    const arrowAngle = headingUp ? 0 : -yaw;
    ctx.save();
    ctx.translate(half, half);
    ctx.rotate(arrowAngle);
    ctx.drawImage(
      this.coneCanvas,
      -this.coneHalf,
      -this.coneHalf,
      this.coneHalf * 2,
      this.coneHalf * 2,
    );
    ctx.restore();

    // Static compass ring + ticks + scale bar (pre-rendered chrome).
    ctx.drawImage(this.chromeCanvas, 0, 0, size, size);

    // North indicator badge, inset 4px inside the compass ring so it never
    // touches the rounded panel edge.
    ctx.save();
    ctx.beginPath();
    ctx.arc(nx, ny, NORTH_BADGE_RADIUS, 0, TWO_PI);
    ctx.fillStyle = 'rgba(7, 14, 22, 0.9)';
    ctx.fill();
    ctx.lineWidth = NORTH_BADGE_STROKE;
    ctx.strokeStyle = 'rgba(255, 212, 121, 0.6)';
    ctx.stroke();
    ctx.fillStyle = '#ffd479';
    ctx.font = NORTH_FONT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', nx, ny + 0.6);
    ctx.restore();
  }
}

export function createMinimap(options?: MinimapOptions): Minimap {
  return new Minimap(options);
}
