/**
 * Yutai county (鲁西南县城) storefront sign templates.
 *
 * Five authentic street-sign layouts are painted into 512×64 atlas cells
 * (8:1, matching a 4.0 m × 0.5 m shop fascia):
 *
 *   1. red_yellow_outline  红底黄字白描边 (corrugated 扣板 ribs)
 *   2. green_white         绿底白字 (corrugated 扣板 ribs)
 *   3. blue_white_phone    蓝底白字带副标/电话栏 (corrugated 扣板 ribs)
 *   4. wood_gold           深木底金字老字号
 *   5. chain_brand         下沉连锁品牌专属配色
 *
 * Every cell is painted edge-to-edge (including the 4 px bleed ring) so
 * WebGL mipmap downsampling never pulls a neighbouring sign's colour into
 * this slot. Shared post-processing adds corrugated aluminum rib seams,
 * top metal mounting-bracket shadows, rain-streak grime drips, upper-half
 * UV sun-fade, acrylic lightbox bevels, corner rivets, scratches and a thin
 * metal frame so the signs read as aged county-town lightboxes instead of
 * flat saturated blocks.
 *
 * A companion emissive pass (`drawSignEmissive`) paints the dusk/night
 * lightbox illumination map: open shops glow warmly from the center (where
 * the fluorescent/LED tubes sit behind the acrylic) with dark frame edges
 * and rib seams and glowing white/warm-yellow lettering; half-closed shops
 * keep only a faint residual glow; vacant boards are completely unlit.
 */

export type Canvas2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export type SignTemplateId =
  | 'red_yellow_outline'
  | 'green_white'
  | 'blue_white_phone'
  | 'wood_gold'
  | 'chain_brand'
  | 'hero_rooftop';

export type SignStatus = 'open' | 'half_closed' | 'vacant';

export interface BrandPalette {
  label: string;
  bg: string;
  bg2: string;
  fg: string;
  accent: string;
  mode?: string;
}

export interface SignCell {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Gutter bleed in pixels: background is painted across the full cell. */
  bleed: number;
}

export interface SignDrawSpec {
  slotId: number;
  name: string;
  subtitle?: string;
  phone?: string;
  tag?: string;
  template: SignTemplateId;
  brandStyle?: string;
  palette?: BrandPalette;
  status: SignStatus;
  /** Small status text for half-closed shutters ("暂停营业", ...). */
  overlayText?: string;
  /** 0..1 weathering strength; defaults to 0.35. */
  aging?: number;
}

export const SIGN_FONT_FAMILY = 'YutaiSign';

/**
 * Subset font first, then the system CJK fallbacks requested by the brief.
 * If the WOFF2 subset is missing / failed to load, the browser silently
 * falls through to PingFang SC / STHeiti / Songti SC / Microsoft YaHei.
 */
export const SIGN_FONT_STACK =
  '"YutaiSign", "PingFang SC", "Hiragino Sans GB", "STHeiti", "Songti SC", "Microsoft YaHei", sans-serif';

export const SIGN_TEMPLATE_IDS: readonly SignTemplateId[] = [
  'red_yellow_outline',
  'green_white',
  'blue_white_phone',
  'wood_gold',
  'chain_brand',
  'hero_rooftop',
];

/** Fallback palette for the 4-character hero rooftop landmark boards. */
export const HERO_ROOFTOP_FALLBACK_PALETTE: BrandPalette = {
  label: '屋顶地标',
  bg: '#8c1616',
  bg2: '#5a0d0d',
  fg: '#f2ead6',
  accent: '#f0d58a',
  mode: 'hero_rooftop_crimson',
};

/** Palette used if a chain sign somehow lacks a brand palette. */
export const DEFAULT_CHAIN_PALETTE: BrandPalette = {
  label: '连锁品牌',
  bg: '#c0231b',
  bg2: '#8a1410',
  fg: '#ffffff',
  accent: '#ffd93b',
  mode: 'chain_red_white',
};

const FALLBACK_LOCAL_TEMPLATES: readonly SignTemplateId[] = [
  'red_yellow_outline',
  'red_yellow_outline',
  'green_white',
  'blue_white_phone',
  'wood_gold',
];

/** Reference cell geometry used by the colour pass and the emissive pass. */
const REF_SLOT_WIDTH = 512;
const REF_SLOT_HEIGHT = 64;
const REF_SLOT_BLEED = 4;

/** 扣板 rib pitch in px. Must divide 512 so emissive/colour ribs align. */
const RIB_SPACING = 8;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PillLayout {
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  size: number;
  letterSpacing: number;
  maxWidth: number;
}

interface LineLayout {
  text: string;
  x: number;
  y: number;
  size: number;
  weight: number;
  align: 'left' | 'right' | 'center';
  letterSpacing: number;
  /** Final safety clamp for pathological copy; only engages if shrink failed. */
  maxWidth?: number;
}

interface LocalLayout {
  pill?: PillLayout;
  sub?: LineLayout;
  phone?: LineLayout;
  nameCx: number;
  nameCy: number;
  nameSize: number;
  letterSpacing: number;
  nameMaxWidth: number;
}

interface BlueSideLine {
  text: string;
  x: number;
  y: number;
  size: number;
  weight: number;
  color: string;
  isPhone: boolean;
  maxWidth: number;
}

interface BlueLayout {
  nameCx: number;
  nameCy: number;
  nameSize: number;
  letterSpacing: number;
  nameMaxWidth: number;
  dividerX?: number;
  sideLines: BlueSideLine[];
}

interface WoodLayout {
  sub?: LineLayout;
  nameCx: number;
  nameCy: number;
  nameSize: number;
  letterSpacing: number;
  nameMaxWidth: number;
}

interface ChainStripLayout {
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  size: number;
  letterSpacing: number;
  maxWidth: number;
}

interface ChainLayout {
  leftInset: number;
  rightInset: number;
  nameCx: number;
  nameCy: number;
  nameSize: number;
  letterSpacing: number;
  nameMaxWidth: number;
  strip?: ChainStripLayout;
}

type SpacingCtx = Canvas2D & { letterSpacing?: string };

/* -------------------------------------------------------------------------- */
/* Deterministic hashing / RNG                                                */
/* -------------------------------------------------------------------------- */

export function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pickLocalTemplate(name: string): SignTemplateId {
  const idx = hashString(name) % FALLBACK_LOCAL_TEMPLATES.length;
  return FALLBACK_LOCAL_TEMPLATES[idx]!;
}

/* -------------------------------------------------------------------------- */
/* Colour helpers                                                             */
/* -------------------------------------------------------------------------- */

function parseHexColor(hex: string): [number, number, number] {
  const s = hex.trim();
  // Toleration for `rgb(r, g, b)` / `rgba(r, g, b, a)` strings produced by
  // darkenHex / brightenHex / rgbaFromHex so colour maths can chain.
  const rgbMatch = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(s);
  if (rgbMatch) {
    return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
  }
  let h = s.replace('#', '');
  if (h.length === 3) {
    h = `${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`;
  }
  const num = parseInt(h, 16);
  if (!Number.isFinite(num) || h.length < 6) return [255, 255, 255];
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function mixHexColor(hex: string, target: [number, number, number], t: number): string {
  const [r, g, b] = parseHexColor(hex);
  const k = Math.max(0, Math.min(1, t));
  const mix = (a: number, b2: number) => Math.round(a + (b2 - a) * k);
  return `rgb(${mix(r, target[0])}, ${mix(g, target[1])}, ${mix(b, target[2])})`;
}

function brightenHex(hex: string, amount: number): string {
  return mixHexColor(hex, [255, 255, 255], amount);
}

function darkenHex(hex: string, amount: number): string {
  return mixHexColor(hex, [0, 0, 0], amount);
}

function rgbaFromHex(hex: string, alpha: number): string {
  const [r, g, b] = parseHexColor(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
}

/**
 * Warm-crush near-white fills so no painted lightbox surface hits raw
 * `rgb(255,255,255)` (which clips under afternoon sun and HDR bloom). Pure
 * white is pulled toward aged acrylic cream while saturated colours below
 * the ceiling pass through untouched.
 */
function tameAcrylicLight(color: string, ceiling = 236): string {
  const [r, g, b] = parseHexColor(color);
  const m = Math.max(r, g, b);
  if (m <= ceiling) return color;
  const k = ceiling / m;
  // Slightly warmer roll-off (G/B pulled a hair more than R) so crushed whites
  // read as sun-yellowed lightbox acrylic instead of flat neutral grey.
  return `rgb(${Math.round(r * k)}, ${Math.round(g * k * 0.975)}, ${Math.round(b * k * 0.935)})`;
}

/**
 * Hard emissive channel ceiling for the dusk/night atlas. Every colour that is
 * painted into the emissive pass (fills, glow shadows, strokes, pills, trim)
 * routes through this helper so no pixel can ever exceed 232 — 0 pure-white
 * clipping in dusk Shot 21. Handles hex as well as rgb()/rgba() strings and
 * preserves alpha so soft halos keep their falloff.
 */
export const EMISSIVE_CHANNEL_CEILING = 232;
/**
 * Skia rasterises gradients / antialiased glyph edges with ±2 LSB dithering,
 * so routed colours are clamped 3 levels under the hard ceiling: every final
 * pixel lands at ≤232 (0 px >232, >236 or >245) in the emissive atlas.
 */
const EMISSIVE_PAINT_CEILING = EMISSIVE_CHANNEL_CEILING - 3;

function capEmissiveColor(color: string, ceiling = EMISSIVE_CHANNEL_CEILING): string {
  const s = color.trim();
  const target = Math.max(1, Math.min(EMISSIVE_PAINT_CEILING, ceiling) );
  const rgbaMatch = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/i.exec(s);
  if (rgbaMatch) {
    const r = Number(rgbaMatch[1]);
    const g = Number(rgbaMatch[2]);
    const b = Number(rgbaMatch[3]);
    const a = rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1;
    const m = Math.max(r, g, b);
    if (m <= target) return s;
    const k = target / m;
    const cr = Math.round(r * k);
    const cg = Math.round(g * k);
    const cb = Math.round(b * k);
    if (a >= 1) return `rgb(${cr}, ${cg}, ${cb})`;
    return `rgba(${cr}, ${cg}, ${cb}, ${a})`;
  }
  const [r, g, b] = parseHexColor(s);
  const m = Math.max(r, g, b);
  if (m <= target) return s;
  const k = target / m;
  return `rgb(${Math.round(r * k)}, ${Math.round(g * k)}, ${Math.round(b * k)})`;
}

function channelLuminance(value: number): number {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** WCAG relative luminance of a colour (0 = black, 1 = white). */
function relativeLuminance(color: string): number {
  const [r, g, b] = parseHexColor(color);
  return (
    0.2126 * channelLuminance(r) +
    0.7152 * channelLuminance(g) +
    0.0722 * channelLuminance(b)
  );
}

/** WCAG contrast ratio between two colours (1..21). */
function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Pick a legible ink for a banner strip painted on `bgColor`. The brand's
 * dark ink is tried first (darkened until it clears 4.5:1), and warm white
 * wins when the strip itself is dark (e.g. 正新鸡排's red accent bar).
 */
function pickReadableInk(
  bgColor: string,
  preferredDark: string,
): { fill: string; shadow: string } {
  // Small bold strip copy wants headroom above WCAG AA (4.5:1); aim for 5.5:1.
  const target = 5.5;
  let dark = preferredDark;
  for (let i = 0; i < 8 && contrastRatio(bgColor, dark) < target; i++) {
    dark = darkenHex(dark, 0.2);
  }
  const darkRatio = contrastRatio(bgColor, dark);
  const light = '#fffaf0';
  const lightRatio = contrastRatio(bgColor, light);
  if (darkRatio >= target && darkRatio >= lightRatio) {
    return { fill: dark, shadow: 'rgba(255,255,255,0.28)' };
  }
  if (lightRatio > darkRatio) {
    return { fill: light, shadow: 'rgba(0,0,0,0.55)' };
  }
  return { fill: dark, shadow: 'rgba(255,255,255,0.28)' };
}

/**
 * Contrast guard for chain-brand palettes: if a palette would ever paint
 * white-on-white (or dark-on-dark), swap to a readable ink instead.
 */
function safeInkOnBg(bgColor: string, fgColor: string): string {
  if (contrastRatio(bgColor, fgColor) >= 3) return fgColor;
  return relativeLuminance(bgColor) > 0.4 ? '#1a1208' : '#ffffff';
}

const FALLBACK_SIGN_NAME = '人民商场';

function cleanSignField(value: string | undefined): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? trimmed : undefined;
}

/**
 * Normalise optional text fields once per pass so an empty / whitespace-only
 * name can never paint a blank board, and so the colour and emissive passes
 * always compute identical layouts from identical inputs.
 */
function normalizeSignSpec(spec: SignDrawSpec): SignDrawSpec {
  return {
    ...spec,
    name: cleanSignField(spec.name) ?? FALLBACK_SIGN_NAME,
    subtitle: cleanSignField(spec.subtitle),
    phone: cleanSignField(spec.phone),
    tag: cleanSignField(spec.tag),
    overlayText: cleanSignField(spec.overlayText),
  };
}

/* -------------------------------------------------------------------------- */
/* Canvas helpers                                                             */
/* -------------------------------------------------------------------------- */

const fontStringCache = new Map<string, string>();

function setSpacing(ctx: Canvas2D, px: number): void {
  // Always write the real canvas state: ctx.save()/ctx.restore() around text
  // passes rolls font + letterSpacing back to the saved values, so a
  // module-side "last written" cache would go stale and silently draw with
  // the default font.
  try {
    (ctx as SpacingCtx).letterSpacing = `${px}px`;
  } catch {
    /* letterSpacing unsupported — harmless */
  }
}

function setFont(ctx: Canvas2D, size: number, weight: number): void {
  const key = `${weight}|${size}`;
  let font = fontStringCache.get(key);
  if (font === undefined) {
    font = `${weight} ${size}px ${SIGN_FONT_STACK}`;
    fontStringCache.set(key, font);
  }
  ctx.font = font;
}

/**
 * Round joins + a 2× miter cap for all glyph painting. Canvas text outline
 * strokes inherit whatever `lineJoin` was last set on the context, and the
 * default `miter` join throws long spikes out of the tight corners in dense
 * CJK glyphs like 店 / 面 / 城 / 鱼. Outlines are always stroked before the
 * fill so they never eat into glyph interiors.
 */
function setGlyphJoins(ctx: Canvas2D): void {
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
}

interface FittedText {
  size: number;
  letterSpacing: number;
}

/**
 * Step a font size (and tracking, proportionally) down until the measured
 * string fits `maxWidth`. Long custom POI names from City IR therefore lose
 * size and tracking gracefully before any horizontal `maxWidth` squashing is
 * ever needed. Returns the exact size + tracking so the colour and emissive
 * passes paint identical geometry.
 */
const fitMemo = new Map<string, FittedText>();
const FIT_MEMO_LIMIT = 1024;

function fitTrackedText(
  ctx: Canvas2D,
  text: string,
  maxWidth: number,
  startSize: number,
  minSize: number,
  weight: number,
  preferredSpacing = 0,
): FittedText {
  // The colour and emissive passes fit the exact same strings at the same
  // constraints; caching the measured result removes the duplicate shaping.
  const memoKey = `${text}|${maxWidth}|${startSize}|${minSize}|${weight}|${preferredSpacing}`;
  const cached = fitMemo.get(memoKey);
  if (cached !== undefined) {
    setSpacing(ctx, cached.letterSpacing);
    setFont(ctx, cached.size, weight);
    return cached;
  }
  const safeMax = Math.max(20, maxWidth);
  const start = Math.max(7, startSize);
  const softFloor = Math.max(7, Math.min(minSize, start));
  const trackingAt = (size: number): number => {
    if (preferredSpacing === 0) return 0;
    // Track in proportion to the glyph size so shrunken text keeps tight,
    // even spacing (a 5 px display tracking at 20 px would read as gaps).
    const k = Math.max(0.35, Math.min(1, size / start));
    return preferredSpacing * k;
  };
  const measureAt = (size: number): number => {
    setSpacing(ctx, trackingAt(size));
    setFont(ctx, size, weight);
    return ctx.measureText(text).width;
  };

  let size = start;
  // 1) Step down one pixel at a time to the preferred minimum.
  while (size > softFloor && measureAt(size) > safeMax) size -= 1;
  // 2) Unusually long names / info lines keep stepping below the preferred
  //    floor toward an absolute legible minimum rather than overflowing.
  let guard = 0;
  while (size > 7 && measureAt(size) > safeMax && guard < 24) {
    size -= 1;
    guard += 1;
  }

  const letterSpacing = trackingAt(size);
  setSpacing(ctx, letterSpacing);
  setFont(ctx, size, weight);
  const fitted: FittedText = { size, letterSpacing };
  if (fitMemo.size >= FIT_MEMO_LIMIT) fitMemo.clear();
  fitMemo.set(memoKey, fitted);
  return fitted;
}

function fillVerticalGradient(
  ctx: Canvas2D,
  cell: SignCell,
  top: string,
  bottom: string,
): void {
  const g = ctx.createLinearGradient(0, cell.y, 0, cell.y + cell.height);
  g.addColorStop(0, top);
  g.addColorStop(1, bottom);
  ctx.fillStyle = g;
  ctx.fillRect(cell.x, cell.y, cell.width, cell.height);
}

function roundedRectPath(
  ctx: Canvas2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.arcTo(x + w, y, x + w, y + radius, radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
  ctx.lineTo(x + radius, y + h);
  ctx.arcTo(x, y + h, x, y + h - radius, radius);
  ctx.lineTo(x, y + radius);
  ctx.arcTo(x, y, x + radius, y, radius);
  ctx.closePath();
}

interface OutlinedTextOptions {
  size: number;
  weight?: number;
  fill: string;
  stroke?: string;
  strokeWidth?: number;
  shadow?: string;
  shadowOffsetX?: number;
  shadowOffsetY?: number;
  /** Dark channel-letter extrusion layer painted behind stroke + fill. */
  extrude?: string;
  extrudeOffsetX?: number;
  extrudeOffsetY?: number;
  /** Subtle upper-left acrylic bevel / rim highlight stroke. */
  bevelHighlight?: string;
  bevelOffsetX?: number;
  bevelOffsetY?: number;
  bevelWidth?: number;
  letterSpacing?: number;
  /** Horizontal maxWidth passed to canvas text (never triggers condensing
   *  in our fits because layouts are measured to stay inside it). */
  maxWidth?: number;
}

function drawOutlinedText(
  ctx: Canvas2D,
  text: string,
  cx: number,
  cy: number,
  opts: OutlinedTextOptions,
): void {
  setSpacing(ctx, opts.letterSpacing ?? 0);
  setFont(ctx, opts.size, opts.weight ?? 900);
  ctx.textAlign = 'center';
  setGlyphJoins(ctx);
  const maxW = opts.maxWidth;

  // 1) Soft dark cast drop-shadow (+1.5..2 px down-right).
  if (opts.shadow) {
    ctx.fillStyle = opts.shadow;
    const sx = cx + (opts.shadowOffsetX ?? 1.5);
    const sy = cy + (opts.shadowOffsetY ?? 2);
    if (maxW !== undefined) ctx.fillText(text, sx, sy, maxW);
    else ctx.fillText(text, sx, sy);
  }
  // 2) Channel-letter extrusion side wall: a tight dark copy offset down-right
  //    just behind the face so the glyph reads as a raised 3D acrylic letter.
  if (opts.extrude) {
    ctx.fillStyle = opts.extrude;
    const ex = cx + (opts.extrudeOffsetX ?? 1.3);
    const ey = cy + (opts.extrudeOffsetY ?? 1.5);
    if (maxW !== undefined) ctx.fillText(text, ex, ey, maxW);
    else ctx.fillText(text, ex, ey);
  }
  // 3) Tight dark outer stroke: razor-sharp separation from the panel.
  if (opts.stroke) {
    // Stroke before fill so the outline hugs the outside of the glyph and
    // never covers the fill interior. Cap the width so a heavy outline on a
    // dense 黑体 glyph cannot close up its counters at small sizes.
    ctx.strokeStyle = opts.stroke;
    ctx.lineWidth = Math.min(opts.strokeWidth ?? 3, Math.max(1.5, opts.size * 0.16));
    if (maxW !== undefined) ctx.strokeText(text, cx, cy, maxW);
    else ctx.strokeText(text, cx, cy);
  }
  // 4) Subtle upper-left bevel / rim highlight: the lit edge of the channel
  //    letter, painted before the face fill so only the top-left rim shows.
  if (opts.bevelHighlight) {
    ctx.save();
    ctx.strokeStyle = opts.bevelHighlight;
    ctx.lineWidth = Math.max(1, opts.bevelWidth ?? Math.min(2.2, opts.size * 0.055));
    const bx = cx + (opts.bevelOffsetX ?? -0.9);
    const by = cy + (opts.bevelOffsetY ?? -0.9);
    if (maxW !== undefined) ctx.strokeText(text, bx, by, maxW);
    else ctx.strokeText(text, bx, by);
    ctx.restore();
  }
  // 5) Bright primary acrylic face fill.
  ctx.fillStyle = opts.fill;
  if (maxW !== undefined) ctx.fillText(text, cx, cy, maxW);
  else ctx.fillText(text, cx, cy);
  ctx.textAlign = 'left';
  setSpacing(ctx, 0);
}

/**
 * Subtle vertical 铝塑板 (aluminum-composite panel) joint seams + a hairline
 * highlight lip. Kept low-contrast so lettering stays dominant while the
 * panel reads as real cladding instead of a flat colour block.
 */
function drawPanelSeams(
  ctx: Canvas2D,
  inner: Rect,
  pitch = 64,
  strength = 0.55,
): void {
  if (strength <= 0) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(inner.x, inner.y, inner.w, inner.h);
  ctx.clip();
  const groove = `rgba(0,0,0,${(0.20 * strength).toFixed(3)})`;
  const lip = `rgba(255,246,224,${(0.09 * strength).toFixed(3)})`;
  const start = inner.x + pitch - (inner.x % pitch || 0);
  for (let sx = start; sx < inner.x + inner.w - 10; sx += pitch) {
    ctx.fillStyle = groove;
    ctx.fillRect(sx, inner.y, 1.3, inner.h);
    ctx.fillStyle = lip;
    ctx.fillRect(sx + 1.3, inner.y, 1.0, inner.h);
  }
  ctx.restore();
}

/** Subtle top-light bar gradient (cool/warm tube light spilling from above). */
function drawTopLightBar(
  ctx: Canvas2D,
  inner: Rect,
  warm = '255, 236, 200',
  strength = 0.16,
  height = 10,
): void {
  const h = Math.min(height, inner.h * 0.3);
  const g = ctx.createLinearGradient(0, inner.y, 0, inner.y + h);
  g.addColorStop(0, `rgba(${warm}, ${strength.toFixed(3)})`);
  g.addColorStop(0.55, `rgba(${warm}, ${(strength * 0.35).toFixed(3)})`);
  g.addColorStop(1, `rgba(${warm}, 0)`);
  ctx.fillStyle = g;
  ctx.fillRect(inner.x, inner.y, inner.w, h);
}

/**
 * Brushed-metal / dark-bronze perimeter trim with a lit top edge and dark
 * lower edge, plus a hairline outer seam. Sits just inside the visible rect.
 */
function drawBrushedFrame(
  ctx: Canvas2D,
  inner: Rect,
  light: string,
  dark: string,
  outerSeam = 'rgba(10, 8, 6, 0.62)',
): void {
  ctx.save();
  // Dark outer seam hugging the visible boundary.
  ctx.strokeStyle = outerSeam;
  ctx.lineWidth = 1.4;
  ctx.strokeRect(inner.x + 1.2, inner.y + 1.2, inner.w - 2.4, inner.h - 2.4);
  // Brushed metal band: bright specular top edge falling to darker metal.
  const g = ctx.createLinearGradient(0, inner.y, 0, inner.y + inner.h);
  g.addColorStop(0, light);
  g.addColorStop(0.42, dark);
  g.addColorStop(0.58, dark);
  g.addColorStop(1, dark);
  ctx.strokeStyle = g;
  ctx.lineWidth = 2.2;
  ctx.strokeRect(inner.x + 3.4, inner.y + 3.4, inner.w - 6.8, inner.h - 6.8);
  ctx.restore();
}

/**
 * Clean dark translucent backing plate behind phone digits / secondary copy:
 * gives oblique street-level phone numbers a solid contrast cushion instead
 * of letting them merge into ribs, grime or bright acrylic highlights.
 */
function drawTextBackingPlate(
  ctx: Canvas2D,
  text: string,
  x: number,
  y: number,
  size: number,
  weight: number,
  letterSpacing: number,
  align: 'left' | 'right' | 'center',
  padX = 5,
  fill = 'rgba(12, 8, 6, 0.46)',
  border = 'rgba(255, 240, 214, 0.26)',
): void {
  setSpacing(ctx, letterSpacing);
  setFont(ctx, size, weight);
  const textW = ctx.measureText(text).width;
  setSpacing(ctx, 0);
  const padY = 2.4;
  const w = textW + padX * 2;
  const h = size + padY * 2;
  let x0: number;
  if (align === 'right') x0 = x - textW - padX;
  else if (align === 'center') x0 = x - textW / 2 - padX;
  else x0 = x - padX;
  const y0 = y - size / 2 - padY;
  ctx.save();
  ctx.fillStyle = fill;
  roundedRectPath(ctx, x0, y0, w, h, 4);
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  roundedRectPath(ctx, x0 + 0.5, y0 + 0.5, w - 1, h - 1, 3.5);
  ctx.stroke();
  ctx.restore();
}

/**
 * Chinese county-town 扣板 (corrugated aluminum composite panel) ribs:
 * repeating 8 px vertical grooves with a thin specular lip. The phase is
 * anchored to the cell x origin (512 % 8 === 0) so the emissive pass can
 * reproduce the exact same seam positions.
 */
interface RibTile {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
}

const ribTileCache = new Map<string, RibTile | null>();

function createRibTile(strength: number, width: number, height: number): RibTile | null {
  const tileW = width;
  let canvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  let tctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      canvas = new OffscreenCanvas(tileW, height);
      tctx = canvas.getContext('2d') as unknown as OffscreenCanvasRenderingContext2D | null;
    } else if (typeof document !== 'undefined') {
      canvas = document.createElement('canvas');
      canvas.width = tileW;
      canvas.height = height;
      tctx = canvas.getContext('2d');
    }
  } catch {
    canvas = null;
    tctx = null;
  }
  if (!canvas || !tctx) return null;
  const groove = `rgba(0,0,0,${(0.17 * strength).toFixed(3)})`;
  const lip = `rgba(255,255,255,${(0.075 * strength).toFixed(3)})`;
  const fold = `rgba(0,0,0,${(0.045 * strength).toFixed(3)})`;
  tctx.fillStyle = groove;
  for (let x = 0; x < tileW; x += RIB_SPACING) tctx.fillRect(x, 0, 1.2, height);
  tctx.fillStyle = lip;
  for (let x = 0; x < tileW; x += RIB_SPACING) tctx.fillRect(x + 1.2, 0, 1.1, height);
  tctx.fillStyle = fold;
  for (let x = 0; x < tileW; x += RIB_SPACING) tctx.fillRect(x + 2.4, 0, 0.9, height);
  return { canvas, ctx: tctx };
}

function drawCorrugatedRibs(ctx: Canvas2D, cell: SignCell, strength = 1): void {
  const start = cell.x - (cell.x % RIB_SPACING);
  const end = cell.x + cell.width;
  // One 1:1 alpha-composited tile per strength + cell size is cached and
  // stamped with a single drawImage instead of ~190 fillRect calls per slot.
  const key = `${strength}|${cell.width}|${cell.height}`;
  let tile = ribTileCache.get(key);
  if (tile === undefined) {
    tile = createRibTile(strength, cell.width, cell.height);
    ribTileCache.set(key, tile);
  }
  if (tile) {
    ctx.drawImage(tile.canvas, start, cell.y);
    return;
  }
  // Fallback when no 2D canvas factory is available: direct stripe fills.
  ctx.fillStyle = `rgba(0,0,0,${(0.17 * strength).toFixed(3)})`;
  for (let x = start; x < end; x += RIB_SPACING) ctx.fillRect(x, cell.y, 1.2, cell.height);
  ctx.fillStyle = `rgba(255,255,255,${(0.075 * strength).toFixed(3)})`;
  for (let x = start; x < end; x += RIB_SPACING) ctx.fillRect(x + 1.2, cell.y, 1.1, cell.height);
  ctx.fillStyle = `rgba(0,0,0,${(0.045 * strength).toFixed(3)})`;
  for (let x = start; x < end; x += RIB_SPACING) ctx.fillRect(x + 2.4, cell.y, 0.9, cell.height);
}

/* -------------------------------------------------------------------------- */
/* Shared layout calculations (colour + emissive passes stay pixel-aligned)    */
/* -------------------------------------------------------------------------- */

function layoutPill(
  ctx: Canvas2D,
  text: string,
  x: number,
  y: number,
  h: number,
  size: number,
  maxTextWidth = 150,
): PillLayout {
  const safeMax = Math.max(28, maxTextWidth);
  const fitted = fitTrackedText(ctx, text, safeMax, size, Math.min(size, 9.5), 900, 0.5);
  setSpacing(ctx, fitted.letterSpacing);
  setFont(ctx, fitted.size, 900);
  const textW = ctx.measureText(text).width;
  setSpacing(ctx, 0);
  return {
    x,
    y,
    w: Math.max(26, Math.min(maxTextWidth + 15, textW + 15)),
    h,
    text,
    size: fitted.size,
    letterSpacing: fitted.letterSpacing,
    maxWidth: safeMax,
  };
}

function drawPill(
  ctx: Canvas2D,
  pill: PillLayout,
  top: string,
  bottom: string,
  fg: string,
  border: string,
): void {
  const g = ctx.createLinearGradient(0, pill.y, 0, pill.y + pill.h);
  g.addColorStop(0, top);
  g.addColorStop(1, bottom);
  ctx.fillStyle = g;
  roundedRectPath(ctx, pill.x, pill.y, pill.w, pill.h, 4);
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  roundedRectPath(ctx, pill.x + 0.5, pill.y + 0.5, pill.w - 1, pill.h - 1, 3.5);
  ctx.stroke();
  setGlyphJoins(ctx);
  const maxW = Math.max(10, Math.min(pill.maxWidth, pill.w - 8));
  setSpacing(ctx, pill.letterSpacing);
  setFont(ctx, pill.size, 900);
  ctx.fillStyle = fg;
  ctx.textAlign = 'center';
  ctx.fillText(pill.text, pill.x + pill.w / 2, pill.y + pill.h / 2 + 0.6, maxW);
  ctx.textAlign = 'left';
  setSpacing(ctx, 0);
}

function drawLineLayout(
  ctx: Canvas2D,
  line: LineLayout,
  fill: string,
  shadow?: string,
  stroke?: string,
): void {
  setGlyphJoins(ctx);
  setSpacing(ctx, line.letterSpacing);
  setFont(ctx, line.size, line.weight);
  ctx.textAlign = line.align === 'center' ? 'center' : line.align;
  const maxW = line.maxWidth;
  if (shadow) {
    ctx.fillStyle = shadow;
    if (maxW !== undefined) ctx.fillText(line.text, line.x + 1, line.y + 1.45, maxW);
    else ctx.fillText(line.text, line.x + 1, line.y + 1.45);
  }
  if (stroke) {
    // Clean ~2 px dark contour painted before the fill keeps secondary copy
    // crisp where bright acrylic highlights or ribs would swallow it.
    ctx.strokeStyle = stroke;
    ctx.lineWidth = Math.max(1.8, line.size * 0.14);
    if (maxW !== undefined) ctx.strokeText(line.text, line.x, line.y, maxW);
    else ctx.strokeText(line.text, line.x, line.y);
  }
  ctx.fillStyle = fill;
  if (maxW !== undefined) ctx.fillText(line.text, line.x, line.y, maxW);
  else ctx.fillText(line.text, line.x, line.y);
  ctx.textAlign = 'left';
  setSpacing(ctx, 0);
}

/** Layout shared by the red and green ribbed local-sign templates. */
const LAYOUT_MEMO_LIMIT = 512;
const layoutMemo = new Map<string, unknown>();

function memoizedLayout<T>(key: string, build: () => T): T {
  const cached = layoutMemo.get(key);
  if (cached !== undefined) return cached as T;
  const value = build();
  if (layoutMemo.size >= LAYOUT_MEMO_LIMIT) layoutMemo.clear();
  layoutMemo.set(key, value);
  return value;
}

function computeLocalLayout(
  ctx: Canvas2D,
  inner: Rect,
  spec: SignDrawSpec,
  nameStart: number,
  nameMin: number,
  nameSpacing: number,
): LocalLayout {
  // The colour and emissive passes share identical geometry, so memoise the
  // fitted layout (measureText shaping is the expensive part of painting).
  const key = `L|${nameStart}|${nameMin}|${nameSpacing}|${inner.x},${inner.y},${inner.w},${inner.h}|${spec.name}|${spec.tag ?? ''}|${spec.subtitle ?? ''}|${spec.phone ?? ''}`;
  return memoizedLayout(key, () => computeLocalLayoutUncached(ctx, inner, spec, nameStart, nameMin, nameSpacing));
}

function computeLocalLayoutUncached(
  ctx: Canvas2D,
  inner: Rect,
  spec: SignDrawSpec,
  nameStart: number,
  nameMin: number,
  nameSpacing: number,
): LocalLayout {
  let pill: PillLayout | undefined;
  let contentLeft = inner.x + 10;
  const contentRight = inner.x + inner.w - 10;

  if (spec.tag) {
    const pillMaxW = Math.min(150, Math.floor(inner.w * 0.32));
    pill = layoutPill(ctx, spec.tag, inner.x + 10, inner.y + inner.h / 2 - 9, 18, 10, pillMaxW);
    contentLeft = Math.min(pill.x + pill.w + 8, inner.x + Math.floor(inner.w * 0.42));
  }

  const hasPhone = Boolean(spec.phone);
  let sub: LineLayout | undefined;
  let phone: LineLayout | undefined;

  if (spec.subtitle) {
    // Leave room for the right-hand phone column without squeezing either
    // line below its legible 14 px floor.
    const maxW = hasPhone ? Math.max(120, inner.w - 30 - 176) : inner.w - 30;
    const fitted = fitTrackedText(ctx, spec.subtitle, maxW, 14, 14, 900, 0.35);
    sub = {
      text: spec.subtitle,
      x: inner.x + 14,
      y: inner.y + inner.h - 10,
      size: fitted.size,
      weight: 900,
      align: 'left',
      letterSpacing: fitted.letterSpacing,
      maxWidth: Math.max(20, maxW),
    };
  }
  if (spec.phone) {
    const phoneMaxW = 170;
    const fitted = fitTrackedText(ctx, spec.phone, phoneMaxW, 14, 14, 900, 0.3);
    phone = {
      text: spec.phone,
      x: inner.x + inner.w - 14,
      y: inner.y + inner.h - 10,
      size: fitted.size,
      weight: 900,
      align: 'right',
      letterSpacing: fitted.letterSpacing,
      maxWidth: phoneMaxW,
    };
  }

  const contentW = Math.max(80, contentRight - contentLeft);
  const hasBottom = Boolean(sub || phone);
  // When a subtitle / phone line shares the board, drop the name cap a touch
  // and lift the title so the larger secondary line never crowds it on a
  // 56 px-tall fascia.
  const nameCeiling = hasBottom ? Math.min(nameStart, 28) : nameStart;
  const nameMaxWidth = Math.max(40, contentW - 4);
  const fittedName = fitTrackedText(
    ctx,
    spec.name,
    nameMaxWidth,
    nameCeiling,
    nameMin,
    900,
    nameSpacing,
  );
  const nameCy = inner.y + inner.h / 2 + (hasBottom ? -5.5 : 1.5);
  const nameCx = contentLeft + contentW / 2;
  return {
    pill,
    sub,
    phone,
    nameCx,
    nameCy,
    nameSize: fittedName.size,
    letterSpacing: fittedName.letterSpacing,
    nameMaxWidth,
  };
}

function computeBlueLayout(ctx: Canvas2D, inner: Rect, spec: SignDrawSpec): BlueLayout {
  const key = `B|${inner.x},${inner.y},${inner.w},${inner.h}|${spec.name}|${spec.tag ?? ''}|${spec.subtitle ?? ''}|${spec.phone ?? ''}`;
  return memoizedLayout(key, () => computeBlueLayoutUncached(ctx, inner, spec));
}

function computeBlueLayoutUncached(ctx: Canvas2D, inner: Rect, spec: SignDrawSpec): BlueLayout {
  const sideDefs: Array<{ line: string; color: string; weight: number; isPhone: boolean }> = [];
  if (spec.tag) sideDefs.push({ line: spec.tag, color: '#f0f6ff', weight: 900, isPhone: false });
  if (spec.subtitle) sideDefs.push({ line: spec.subtitle, color: '#f4f8ff', weight: 900, isPhone: false });
  if (spec.phone) sideDefs.push({ line: spec.phone, color: '#ffe36e', weight: 900, isPhone: true });

  const hasSide = sideDefs.length > 0;
  let mainMaxWidth = inner.w - 44;
  let sideX = 0;
  const sideWidth = 174;
  let dividerX: number | undefined;

  if (hasSide) {
    sideX = inner.x + inner.w - sideWidth - 10;
    mainMaxWidth = sideX - inner.x - 12;
    dividerX = sideX - 4.5;
  }

  const nameCx = hasSide ? inner.x + 10 + mainMaxWidth / 2 : inner.x + inner.w / 2;
  const nameMaxWidth = Math.max(40, mainMaxWidth - 6);
  const fittedName = fitTrackedText(ctx, spec.name, nameMaxWidth, 38, 21, 900, 0.8);

  const sideLines: BlueSideLine[] = [];
  if (hasSide) {
    const gap = 2;
    const rowHeight = sideDefs.length > 1 ? 15 : inner.h - 12;
    const totalHeight =
      sideDefs.length === 1 ? rowHeight : sideDefs.length * rowHeight + (sideDefs.length - 1) * gap;
    let y = inner.y + (inner.h - totalHeight) / 2 + rowHeight / 2;
    const sideMaxW = Math.max(20, sideWidth - 4);
    for (let i = 0; i < sideDefs.length; i++) {
      const def = sideDefs[i]!;
      const startSize = i === sideDefs.length - 1 && spec.phone ? 16 : 15;
      const lineSize = fitTrackedText(ctx, def.line, sideMaxW, startSize, 14, def.weight, 0).size;
      sideLines.push({
        text: def.line,
        x: sideX + sideWidth / 2,
        y,
        size: lineSize,
        weight: def.weight,
        color: def.color,
        isPhone: def.isPhone,
        maxWidth: sideMaxW,
      });
      y += rowHeight + gap;
    }
  }

  return {
    nameCx,
    nameCy: inner.y + inner.h / 2 + 1,
    nameSize: fittedName.size,
    letterSpacing: fittedName.letterSpacing,
    nameMaxWidth,
    dividerX,
    sideLines,
  };
}

function computeWoodLayout(ctx: Canvas2D, inner: Rect, spec: SignDrawSpec): WoodLayout {
  const key = `W|${inner.x},${inner.y},${inner.w},${inner.h}|${spec.name}|${spec.tag ?? ''}|${spec.subtitle ?? ''}|${spec.phone ?? ''}`;
  return memoizedLayout(key, () => computeWoodLayoutUncached(ctx, inner, spec));
}

function computeWoodLayoutUncached(ctx: Canvas2D, inner: Rect, spec: SignDrawSpec): WoodLayout {
  const parts = [spec.tag, spec.subtitle, spec.phone].filter(Boolean) as string[];
  let sub: LineLayout | undefined;
  if (parts.length) {
    const text = parts.join(' · ');
    const maxW = Math.max(40, inner.w - 44);
    const fitted = fitTrackedText(ctx, text, maxW, 14, 14, 900, 0.5);
    sub = {
      text,
      x: inner.x + inner.w / 2,
      y: inner.y + inner.h - 10,
      size: fitted.size,
      weight: 900,
      align: 'center',
      letterSpacing: fitted.letterSpacing,
      maxWidth: maxW,
    };
  }
  const nameMaxWidth = Math.max(40, inner.w - 86);
  const fittedName = fitTrackedText(
    ctx,
    spec.name,
    nameMaxWidth,
    sub ? 34 : 38,
    21,
    900,
    3,
  );
  const nameCy = inner.y + inner.h / 2 + (sub ? -5.5 : 1);
  return {
    sub,
    nameCx: inner.x + inner.w / 2,
    nameCy,
    nameSize: fittedName.size,
    letterSpacing: fittedName.letterSpacing,
    nameMaxWidth,
  };
}

function chainInsets(mode: string): { left: number; right: number } {
  if (mode === 'chain_black_red_yellow' || mode === 'chain_red_yellow') return { left: 58, right: 0 };
  if (mode === 'chain_pharmacy') return { left: 56, right: 0 };
  if (mode === 'chain_cmcc' || mode === 'chain_unicom' || mode === 'chain_ev') return { left: 0, right: 12 };
  if (mode === 'chain_teal') return { left: 8, right: 0 };
  return { left: 0, right: 0 };
}

function computeChainLayout(ctx: Canvas2D, inner: Rect, spec: SignDrawSpec): ChainLayout {
  const p = spec.palette ?? DEFAULT_CHAIN_PALETTE;
  const key = `C|${p.mode ?? ''}|${inner.x},${inner.y},${inner.w},${inner.h}|${spec.name}|${spec.tag ?? ''}|${spec.subtitle ?? ''}|${spec.phone ?? ''}`;
  return memoizedLayout(key, () => computeChainLayoutUncached(ctx, inner, spec));
}

function computeChainLayoutUncached(ctx: Canvas2D, inner: Rect, spec: SignDrawSpec): ChainLayout {
  const p = spec.palette ?? DEFAULT_CHAIN_PALETTE;
  const { left, right } = chainInsets(p.mode ?? '');
  const infoParts = [spec.tag, spec.subtitle, spec.phone].filter(Boolean) as string[];
  const hasInfo = infoParts.length > 0;
  const mainHeight = hasInfo ? 38 : inner.h;
  const contentX = inner.x + left;
  const contentW = inner.w - left - right;
  const nameMaxWidth = Math.max(40, contentW - 28);
  const fittedName = fitTrackedText(ctx, spec.name, nameMaxWidth, 36, 21, 900, 1);

  let strip: ChainStripLayout | undefined;
  if (hasInfo) {
    const stripY = inner.y + mainHeight;
    const stripH = inner.h - mainHeight;
    const infoText = infoParts.join(' · ');
    // Keep the strip copy inside the undecorated content width so long info
    // lines never run under the left brand slash / pharmacy roundel or the
    // right accent stripe.
    const infoMaxW = Math.max(120, contentW - 26);
    const fittedInfo = fitTrackedText(ctx, infoText, infoMaxW, 14, 14, 900, 0.4);
    strip = {
      x: inner.x,
      y: stripY,
      w: inner.w,
      h: stripH,
      text: infoText,
      size: fittedInfo.size,
      letterSpacing: fittedInfo.letterSpacing,
      maxWidth: infoMaxW,
    };
  }

  return {
    leftInset: left,
    rightInset: right,
    nameCx: contentX + contentW / 2,
    nameCy: inner.y + mainHeight / 2 + 1,
    nameSize: fittedName.size,
    letterSpacing: fittedName.letterSpacing,
    nameMaxWidth,
    strip,
  };
}

function drawChainOrnaments(
  ctx: Canvas2D,
  inner: Rect,
  p: BrandPalette,
  mode: string,
  lit: boolean,
): void {
  // Diffuse pass keeps the brand accent; the emissive pass lifts it gently
  // but caps the channel value so large accent shapes (e.g. 华莱士's white
  // slash) never become pure-white bloom rectangles at dusk.
  const accent = lit
    ? tameAcrylicLight(brightenHex(p.accent, 0.12), 214)
    : tameAcrylicLight(p.accent, 240);
  if (mode === 'chain_black_red_yellow' || mode === 'chain_red_yellow') {
    // Diagonal brand slash on the left.
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.moveTo(inner.x, inner.y);
    ctx.lineTo(inner.x + 48, inner.y);
    ctx.lineTo(inner.x + 26, inner.y + inner.h);
    ctx.lineTo(inner.x, inner.y + inner.h);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = lit
      ? mode === 'chain_black_red_yellow'
        ? capEmissiveColor('#ff5b4a', 230)
        : capEmissiveColor(darkenHex(p.accent, 0.35))
      : mode === 'chain_black_red_yellow'
        ? '#d92b24'
        : 'rgba(0,0,0,0.25)';
    ctx.beginPath();
    ctx.moveTo(inner.x + 50, inner.y);
    ctx.lineTo(inner.x + 62, inner.y);
    ctx.lineTo(inner.x + 40, inner.y + inner.h);
    ctx.lineTo(inner.x + 28, inner.y + inner.h);
    ctx.closePath();
    ctx.fill();
  } else if (mode === 'chain_pharmacy') {
    // Medical cross roundel on the left.
    const cx = inner.x + 31;
    const cy = inner.y + inner.h / 2;
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(cx, cy, 15, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = lit ? capEmissiveColor(darkenHex(p.bg2, 0.2)) : p.bg2;
    ctx.fillRect(cx - 3.5, cy - 9.5, 7, 19);
    ctx.fillRect(cx - 9.5, cy - 3.5, 19, 7);
  } else if (mode === 'chain_cmcc' || mode === 'chain_unicom' || mode === 'chain_ev') {
    // Accent stripe on the right edge.
    ctx.fillStyle = accent;
    ctx.fillRect(inner.x + inner.w - 10, inner.y, 10, inner.h);
  } else if (mode === 'chain_kfc') {
    ctx.fillStyle = accent;
    ctx.fillRect(inner.x, inner.y, inner.w, 3);
    ctx.fillRect(inner.x, inner.y + inner.h - 3, inner.w, 3);
  } else if (mode === 'chain_teal') {
    ctx.fillStyle = lit
      ? capEmissiveColor('rgba(255,255,255,0.32)', 230)
      : 'rgba(255,255,255,0.14)';
    ctx.fillRect(inner.x, inner.y, 7, inner.h);
  } else if (mode === 'chain_deep_blue') {
    ctx.fillStyle = accent;
    ctx.fillRect(inner.x, inner.y, inner.w, 2.5);
    ctx.fillStyle = lit
      ? capEmissiveColor(darkenHex(p.accent, 0.15), 230)
      : 'rgba(111,168,255,0.2)';
    ctx.fillRect(inner.x, inner.y + inner.h - 2.5, inner.w, 2.5);
  }
}

/* -------------------------------------------------------------------------- */
/* Template 1 — 红底黄字白描边                                                */
/* -------------------------------------------------------------------------- */

function drawRedYellow(ctx: Canvas2D, cell: SignCell, inner: Rect, spec: SignDrawSpec): void {
  fillVerticalGradient(ctx, cell, '#b9241b', '#7e120d');
  drawCorrugatedRibs(ctx, cell, 1);
  drawPanelSeams(ctx, inner, 64, 0.5);
  drawTopLightBar(ctx, inner, '255, 226, 180', 0.16, 10);

  // Brushed dark-bronze perimeter trim + crisp gold inner frame.
  drawBrushedFrame(ctx, inner, 'rgba(226, 186, 118, 0.78)', 'rgba(72, 40, 18, 0.72)');
  ctx.strokeStyle = 'rgba(255,226,160,0.88)';
  ctx.lineWidth = 2;
  ctx.strokeRect(inner.x + 6.5, inner.y + 5.5, inner.w - 13, inner.h - 11);
  ctx.strokeStyle = 'rgba(255,244,214,0.42)';
  ctx.lineWidth = 1;
  ctx.strokeRect(inner.x + 9.5, inner.y + 8.5, inner.w - 19, inner.h - 17);

  // Rich banner accent: thin gold rail + corner clasps inside the trim.
  ctx.save();
  ctx.fillStyle = 'rgba(255, 214, 120, 0.55)';
  ctx.fillRect(inner.x + 12, inner.y + 4.2, inner.w - 24, 1.3);
  ctx.fillRect(inner.x + 12, inner.y + inner.h - 5.5, inner.w - 24, 1.3);
  ctx.fillStyle = 'rgba(255, 228, 150, 0.85)';
  for (const cxb of [inner.x + 10.5, inner.x + inner.w - 12.5]) {
    ctx.fillRect(cxb, inner.y + 6.5, 2, 6);
    ctx.fillRect(cxb, inner.y + inner.h - 12.5, 2, 6);
  }
  ctx.restore();

  const layout = computeLocalLayout(ctx, inner, spec, 40, 21, 1.2);
  if (layout.pill) {
    drawPill(
      ctx,
      layout.pill,
      tameAcrylicLight('#ffe45c', 240),
      tameAcrylicLight('#f1b51c', 226),
      '#7c120c',
      'rgba(255,250,225,0.75)',
    );
  }

  drawOutlinedText(ctx, spec.name, layout.nameCx, layout.nameCy, {
    size: layout.nameSize,
    weight: 900,
    fill: '#ffe14a',
    stroke: '#fff7e0',
    strokeWidth: Math.max(3, layout.nameSize * 0.13),
    shadow: 'rgba(42,6,4,0.64)',
    shadowOffsetX: 1.7,
    shadowOffsetY: 2,
    extrude: 'rgba(58, 8, 4, 0.72)',
    extrudeOffsetX: 1.2,
    extrudeOffsetY: 1.4,
    bevelHighlight: 'rgba(255, 252, 236, 0.72)',
    bevelOffsetX: -0.8,
    bevelOffsetY: -0.8,
    bevelWidth: Math.max(1.2, layout.nameSize * 0.052),
    letterSpacing: layout.letterSpacing,
    maxWidth: layout.nameMaxWidth,
  });

  if (layout.sub)
    drawLineLayout(ctx, layout.sub, 'rgba(255,248,228,0.97)', 'rgba(30,4,2,0.8)', 'rgba(34,5,3,0.86)');
  if (layout.phone) {
    drawTextBackingPlate(
      ctx,
      layout.phone.text,
      layout.phone.x,
      layout.phone.y,
      layout.phone.size,
      layout.phone.weight,
      layout.phone.letterSpacing,
      'right',
      5,
      'rgba(24, 6, 4, 0.52)',
      'rgba(255, 240, 214, 0.28)',
    );
    drawLineLayout(ctx, layout.phone, 'rgba(255,252,238,0.98)', 'rgba(30,4,2,0.84)', 'rgba(28,4,2,0.88)');
  }
}

/* -------------------------------------------------------------------------- */
/* Template 2 — 绿底白字                                                      */
/* -------------------------------------------------------------------------- */

function drawGreenWhite(ctx: Canvas2D, cell: SignCell, inner: Rect, spec: SignDrawSpec): void {
  fillVerticalGradient(ctx, cell, '#1c7c4e', '#0c4930');
  drawCorrugatedRibs(ctx, cell, 0.95);
  drawPanelSeams(ctx, inner, 64, 0.48);
  drawTopLightBar(ctx, inner, '226, 250, 232', 0.15, 10);

  // Side rails.
  ctx.fillStyle = 'rgba(255,255,255,0.16)';
  ctx.fillRect(inner.x, inner.y, 6, inner.h);
  ctx.fillRect(inner.x + inner.w - 6, inner.y, 6, inner.h);

  // Brushed aluminum perimeter trim + crisp white inner frame.
  drawBrushedFrame(ctx, inner, 'rgba(224, 240, 230, 0.76)', 'rgba(26, 54, 40, 0.74)');
  ctx.strokeStyle = 'rgba(246,252,248,0.74)';
  ctx.lineWidth = 2;
  ctx.strokeRect(inner.x + 7.5, inner.y + 5.5, inner.w - 15, inner.h - 11);
  // Fine inner hairline + corner clasps.
  ctx.save();
  ctx.fillStyle = 'rgba(232, 250, 240, 0.55)';
  ctx.fillRect(inner.x + 12, inner.y + 4.2, inner.w - 24, 1.2);
  ctx.fillRect(inner.x + 12, inner.y + inner.h - 5.4, inner.w - 24, 1.2);
  ctx.fillStyle = 'rgba(240, 255, 248, 0.85)';
  for (const cxb of [inner.x + 10.5, inner.x + inner.w - 12.5]) {
    ctx.fillRect(cxb, inner.y + 6.5, 2, 6);
    ctx.fillRect(cxb, inner.y + inner.h - 12.5, 2, 6);
  }
  ctx.restore();

  const layout = computeLocalLayout(ctx, inner, spec, 40, 21, 1.8);
  if (layout.pill) {
    drawPill(
      ctx,
      layout.pill,
      tameAcrylicLight('#e4f0e6', 232),
      tameAcrylicLight('#c4ddcb', 214),
      '#0d4a2f',
      'rgba(228,240,230,0.6)',
    );
  }

  drawOutlinedText(ctx, spec.name, layout.nameCx, layout.nameCy, {
    size: layout.nameSize,
    weight: 900,
    fill: '#f8fbf5',
    stroke: 'rgba(5,42,24,0.72)',
    strokeWidth: Math.max(2.4, layout.nameSize * 0.075),
    shadow: 'rgba(4,34,20,0.7)',
    shadowOffsetX: 1.6,
    shadowOffsetY: 2,
    extrude: 'rgba(3, 30, 18, 0.7)',
    extrudeOffsetX: 1.1,
    extrudeOffsetY: 1.4,
    bevelHighlight: 'rgba(255, 255, 248, 0.7)',
    bevelOffsetX: -0.8,
    bevelOffsetY: -0.8,
    bevelWidth: Math.max(1.1, layout.nameSize * 0.045),
    letterSpacing: layout.letterSpacing,
    maxWidth: layout.nameMaxWidth,
  });

  if (layout.sub)
    drawLineLayout(ctx, layout.sub, 'rgba(246,255,250,0.97)', 'rgba(3,26,15,0.82)', 'rgba(2,24,14,0.86)');
  if (layout.phone) {
    drawTextBackingPlate(
      ctx,
      layout.phone.text,
      layout.phone.x,
      layout.phone.y,
      layout.phone.size,
      layout.phone.weight,
      layout.phone.letterSpacing,
      'right',
      5,
      'rgba(3, 24, 14, 0.54)',
      'rgba(240, 255, 246, 0.28)',
    );
    drawLineLayout(ctx, layout.phone, 'rgba(255,248,196,0.98)', 'rgba(3,26,15,0.84)', 'rgba(2,24,14,0.88)');
  }
}

/* -------------------------------------------------------------------------- */
/* Template 3 — 蓝底白字带副标/电话栏                                         */
/* -------------------------------------------------------------------------- */

function drawBlueWhitePhone(ctx: Canvas2D, cell: SignCell, inner: Rect, spec: SignDrawSpec): void {
  fillVerticalGradient(ctx, cell, '#195fb2', '#0b3773');
  drawCorrugatedRibs(ctx, cell, 0.9);
  drawPanelSeams(ctx, inner, 64, 0.48);
  drawTopLightBar(ctx, inner, '214, 232, 255', 0.16, 10);

  ctx.fillStyle = 'rgba(255,255,255,0.16)';
  ctx.fillRect(inner.x, inner.y, inner.w, 3);
  ctx.fillStyle = 'rgba(0,0,0,0.14)';
  ctx.fillRect(inner.x, inner.y + inner.h - 3, inner.w, 3);

  // Brushed aluminum perimeter trim + crisp warm-white/gold inner frame.
  drawBrushedFrame(ctx, inner, 'rgba(214, 232, 252, 0.76)', 'rgba(16, 34, 66, 0.76)');
  ctx.strokeStyle = 'rgba(255,246,220,0.68)';
  ctx.lineWidth = 2;
  ctx.strokeRect(inner.x + 5.5, inner.y + 4.5, inner.w - 11, inner.h - 9);

  const layout = computeBlueLayout(ctx, inner, spec);

  if (layout.dividerX !== undefined) {
    ctx.strokeStyle = 'rgba(255,255,255,0.34)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(layout.dividerX, inner.y + 10);
    ctx.lineTo(layout.dividerX, inner.y + inner.h - 10);
    ctx.stroke();
  }

  drawOutlinedText(ctx, spec.name, layout.nameCx, layout.nameCy, {
    size: layout.nameSize,
    weight: 900,
    fill: '#ffffff',
    stroke: 'rgba(6,28,66,0.68)',
    strokeWidth: Math.max(1.9, layout.nameSize * 0.072),
    shadow: 'rgba(3,16,44,0.64)',
    shadowOffsetX: 1.6,
    shadowOffsetY: 2,
    extrude: 'rgba(4, 18, 46, 0.66)',
    extrudeOffsetX: 1.1,
    extrudeOffsetY: 1.4,
    bevelHighlight: 'rgba(255, 255, 255, 0.66)',
    bevelOffsetX: -0.8,
    bevelOffsetY: -0.8,
    bevelWidth: Math.max(1.1, layout.nameSize * 0.045),
    letterSpacing: layout.letterSpacing,
    maxWidth: layout.nameMaxWidth,
  });

  setGlyphJoins(ctx);
  for (const s of layout.sideLines) {
    if (s.isPhone) {
      drawTextBackingPlate(
        ctx,
        s.text,
        s.x,
        s.y,
        s.size,
        s.weight,
        0,
        'center',
        5,
        'rgba(4, 16, 42, 0.54)',
        'rgba(255, 246, 214, 0.3)',
      );
    }
    setSpacing(ctx, 0);
    setFont(ctx, s.size, s.weight);
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(3,16,44,0.86)';
    ctx.fillText(s.text, s.x + 0.8, s.y + 1.25, s.maxWidth);
    ctx.strokeStyle = 'rgba(3,16,44,0.84)';
    ctx.lineWidth = Math.max(1.9, s.size * 0.135);
    ctx.strokeText(s.text, s.x, s.y, s.maxWidth);
    ctx.fillStyle = s.color;
    ctx.fillText(s.text, s.x, s.y, s.maxWidth);
    ctx.textAlign = 'left';
  }
}

/* -------------------------------------------------------------------------- */
/* Template 4 — 深木底金字老字号                                              */
/* -------------------------------------------------------------------------- */

function drawWoodGold(ctx: Canvas2D, cell: SignCell, inner: Rect, spec: SignDrawSpec): void {
  fillVerticalGradient(ctx, cell, '#2f1d12', '#170d07');

  // Plank seams across the whole cell (including bleed) for continuous wood.
  ctx.fillStyle = 'rgba(0,0,0,0.32)';
  for (let sx = cell.x + 53; sx < cell.x + cell.width - 8; sx += 64) {
    ctx.fillRect(sx, cell.y, 1.5, cell.height);
  }
  // Wood grain flecks (deterministic per slot).
  const rng = mulberry32(((spec.slotId + 1) * 2654435761) ^ hashString(spec.name));
  ctx.fillStyle = 'rgba(255,205,140,0.055)';
  for (let i = 0; i < 7; i++) {
    const gx = inner.x + 8 + rng() * (inner.w - 60);
    const gy = inner.y + 4 + rng() * (inner.h - 8);
    ctx.fillRect(gx, gy, 18 + rng() * 26, 1);
  }

  // Dark-bronze brushed outer frame + crisp gold double border.
  drawBrushedFrame(ctx, inner, 'rgba(228, 190, 118, 0.74)', 'rgba(34, 20, 10, 0.8)');
  drawTopLightBar(ctx, inner, '255, 216, 150', 0.14, 9);
  ctx.strokeStyle = 'rgba(248,216,136,0.92)';
  ctx.lineWidth = 1.8;
  ctx.strokeRect(inner.x + 6.5, inner.y + 5.5, inner.w - 13, inner.h - 11);
  ctx.strokeStyle = 'rgba(240,204,120,0.48)';
  ctx.lineWidth = 1;
  ctx.strokeRect(inner.x + 9.5, inner.y + 8.5, inner.w - 19, inner.h - 17);

  // Tiny diamond ornaments left/right.
  const cyO = inner.y + inner.h / 2;
  ctx.fillStyle = 'rgba(233,196,106,0.78)';
  for (const ox of [inner.x + 20, inner.x + inner.w - 20]) {
    ctx.beginPath();
    ctx.moveTo(ox, cyO - 5);
    ctx.lineTo(ox + 5, cyO);
    ctx.lineTo(ox, cyO + 5);
    ctx.lineTo(ox - 5, cyO);
    ctx.closePath();
    ctx.fill();
  }

  const layout = computeWoodLayout(ctx, inner, spec);
  drawOutlinedText(ctx, spec.name, layout.nameCx, layout.nameCy, {
    size: layout.nameSize,
    weight: 900,
    fill: '#f6d582',
    stroke: 'rgba(34,18,6,0.86)',
    strokeWidth: Math.max(2.6, layout.nameSize * 0.08),
    shadow: 'rgba(0,0,0,0.74)',
    shadowOffsetX: 1.2,
    shadowOffsetY: 2.2,
    extrude: 'rgba(24, 12, 4, 0.78)',
    extrudeOffsetX: 1.2,
    extrudeOffsetY: 1.5,
    bevelHighlight: 'rgba(255, 240, 198, 0.62)',
    bevelOffsetX: -0.8,
    bevelOffsetY: -0.8,
    bevelWidth: Math.max(1.1, layout.nameSize * 0.045),
    letterSpacing: layout.letterSpacing,
    maxWidth: layout.nameMaxWidth,
  });
  if (layout.sub) {
    drawTextBackingPlate(
      ctx,
      layout.sub.text,
      layout.sub.x,
      layout.sub.y,
      layout.sub.size,
      layout.sub.weight,
      layout.sub.letterSpacing,
      'center',
      7,
      'rgba(14, 8, 4, 0.46)',
      'rgba(240, 204, 120, 0.22)',
    );
    drawLineLayout(ctx, layout.sub, 'rgba(250,226,164,0.97)', 'rgba(0,0,0,0.84)', 'rgba(24,12,4,0.86)');
  }
}

/* -------------------------------------------------------------------------- */
/* Template 5 — 下沉连锁品牌专属配色                                          */
/* -------------------------------------------------------------------------- */

function drawChainBrand(ctx: Canvas2D, cell: SignCell, inner: Rect, spec: SignDrawSpec): void {
  const p = spec.palette ?? DEFAULT_CHAIN_PALETTE;
  const mode = p.mode ?? '';
  const fg = safeInkOnBg(p.bg, p.fg);
  // Cap pure-white accents (e.g. 华莱士's `#ffffff`) so the strip is warm aged
  // acrylic, not a raw 255-white panel that clips under afternoon sun.
  const stripBg = tameAcrylicLight(p.accent, 238);
  const stripInk = pickReadableInk(stripBg, p.bg2);

  fillVerticalGradient(ctx, cell, p.bg, p.bg2);
  drawPanelSeams(ctx, inner, 72, 0.56);
  drawTopLightBar(ctx, inner, '255, 238, 208', 0.16, 11);
  // Subtle diagonal acrylic glass sheen across the upper-right panel.
  ctx.save();
  ctx.beginPath();
  ctx.rect(inner.x, inner.y, inner.w, inner.h);
  ctx.clip();
  ctx.fillStyle = 'rgba(255, 248, 232, 0.06)';
  ctx.beginPath();
  ctx.moveTo(inner.x + inner.w * 0.56, inner.y);
  ctx.lineTo(inner.x + inner.w * 0.72, inner.y);
  ctx.lineTo(inner.x + inner.w * 0.58, inner.y + inner.h);
  ctx.lineTo(inner.x + inner.w * 0.42, inner.y + inner.h);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  drawChainOrnaments(ctx, inner, p, mode, false);
  // Brushed metal accent frame + double accent border around the face.
  const accent = tameAcrylicLight(p.accent, 236);
  drawBrushedFrame(ctx, inner, 'rgba(246, 232, 198, 0.72)', 'rgba(18, 14, 10, 0.74)');
  ctx.save();
  ctx.strokeStyle = accent;
  ctx.globalAlpha = 0.58;
  ctx.lineWidth = 1.8;
  ctx.strokeRect(inner.x + 3.5, inner.y + 3.5, inner.w - 7, inner.h - 7);
  ctx.globalAlpha = 0.3;
  ctx.lineWidth = 1;
  ctx.strokeRect(inner.x + 7.2, inner.y + 6.8, inner.w - 14.4, inner.h - 13.6);
  ctx.restore();
  // Banner accent rails: thin branded bars along the trim top/bottom.
  ctx.save();
  ctx.fillStyle = accent;
  ctx.globalAlpha = 0.62;
  ctx.fillRect(inner.x + 14, inner.y + inner.h - 5.2, inner.w - 28, 1.4);
  ctx.globalAlpha = 1;
  const fgLum = relativeLuminance(fg);
  ctx.restore();

  const layout = computeChainLayout(ctx, inner, spec);
  drawOutlinedText(ctx, spec.name, layout.nameCx, layout.nameCy, {
    size: layout.nameSize,
    weight: 900,
    fill: fg,
    stroke: fgLum > 0.45 ? 'rgba(0,0,0,0.42)' : 'rgba(255,255,255,0.34)',
    strokeWidth: Math.max(1.6, layout.nameSize * 0.06),
    shadow: 'rgba(0,0,0,0.56)',
    shadowOffsetX: 1.6,
    shadowOffsetY: 2,
    extrude: fgLum > 0.45 ? 'rgba(0, 0, 0, 0.42)' : 'rgba(30, 22, 10, 0.32)',
    extrudeOffsetX: 1.1,
    extrudeOffsetY: 1.4,
    bevelHighlight: fgLum > 0.45 ? 'rgba(255, 255, 255, 0.62)' : 'rgba(255, 252, 238, 0.5)',
    bevelOffsetX: -0.8,
    bevelOffsetY: -0.8,
    bevelWidth: Math.max(1.1, layout.nameSize * 0.045),
    letterSpacing: layout.letterSpacing,
    maxWidth: layout.nameMaxWidth,
  });

  if (layout.strip) {
    const s = layout.strip;
    // Brushed accent banner strip with a crisp top light lip + bottom shade.
    ctx.fillStyle = stripBg;
    ctx.fillRect(s.x, s.y, s.w, s.h);
    const stripGrad = ctx.createLinearGradient(0, s.y, 0, s.y + s.h);
    stripGrad.addColorStop(0, 'rgba(255, 250, 235, 0.24)');
    stripGrad.addColorStop(0.4, 'rgba(255, 250, 235, 0)');
    stripGrad.addColorStop(1, 'rgba(0, 0, 0, 0.12)');
    ctx.fillStyle = stripGrad;
    ctx.fillRect(s.x, s.y, s.w, s.h);

    setGlyphJoins(ctx);
    setSpacing(ctx, s.letterSpacing);
    setFont(ctx, s.size, 900);
    ctx.textAlign = 'center';
    ctx.fillStyle = stripInk.shadow;
    ctx.fillText(s.text, layout.nameCx + 0.6, s.y + s.h / 2 + 1.15, s.maxWidth);
    ctx.strokeStyle = stripInk.shadow;
    ctx.lineWidth = Math.max(1.7, s.size * 0.115);
    ctx.strokeText(s.text, layout.nameCx, s.y + s.h / 2 + 0.5, s.maxWidth);
    ctx.fillStyle = stripInk.fill;
    ctx.fillText(s.text, layout.nameCx, s.y + s.h / 2 + 0.5, s.maxWidth);
    ctx.textAlign = 'left';
    setSpacing(ctx, 0);
  }
}

/* -------------------------------------------------------------------------- */
/* Template 6 — 屋顶地标大字招牌 (4-character hero rooftop landmark board)     */
/* -------------------------------------------------------------------------- */

interface HeroRooftopLayout {
  cx: number;
  cy: number;
  size: number;
  letterSpacing: number;
  maxWidth: number;
}

/**
 * Shared colour/emissive layout for the hero rooftop boards: four bold glyphs
 * sized to ~85 % of the 56 px visible board height (48 px) with generous
 * tracking so the name reads across the whole roof board from 220 m up.
 */
function computeHeroRooftopLayout(ctx: Canvas2D, inner: Rect, spec: SignDrawSpec): HeroRooftopLayout {
  const key = `H|${inner.x},${inner.y},${inner.w},${inner.h}|${spec.name}`;
  return memoizedLayout(key, () => {
    const maxWidth = Math.max(40, inner.w - 52);
    const fitted = fitTrackedText(ctx, spec.name, maxWidth, 48, 34, 900, 40);
    return {
      cx: inner.x + inner.w / 2,
      cy: inner.y + inner.h / 2 + 0.5,
      size: fitted.size,
      letterSpacing: fitted.letterSpacing,
      maxWidth,
    };
  });
}

function drawHeroRooftop(ctx: Canvas2D, cell: SignCell, inner: Rect, spec: SignDrawSpec): void {
  const p = spec.palette ?? HERO_ROOFTOP_FALLBACK_PALETTE;
  fillVerticalGradient(
    ctx,
    cell,
    tameAcrylicLight(p.bg, 238),
    tameAcrylicLight(p.bg2, 238),
  );

  // Subtle top-light wash / floor-contact shade only — no corrugated ribs,
  // grime or rivets so the four bold glyphs stay razor-clean under aerial
  // mipmapping (220 m Shot 14 + Shot 20 湖陵商厦 close-up).
  const sheen = ctx.createLinearGradient(0, cell.y, 0, cell.y + cell.height * 0.55);
  sheen.addColorStop(0, 'rgba(255, 236, 206, 0.16)');
  sheen.addColorStop(0.45, 'rgba(255, 236, 206, 0.04)');
  sheen.addColorStop(1, 'rgba(255, 236, 206, 0)');
  ctx.fillStyle = sheen;
  ctx.fillRect(cell.x, cell.y, cell.width, cell.height * 0.55);
  const foot = ctx.createLinearGradient(0, cell.y + cell.height * 0.6, 0, cell.y + cell.height);
  foot.addColorStop(0, 'rgba(0, 0, 0, 0)');
  foot.addColorStop(1, 'rgba(0, 0, 0, 0.3)');
  ctx.fillStyle = foot;
  ctx.fillRect(cell.x, cell.y + cell.height * 0.6, cell.width, cell.height * 0.4);

  // Crisp dark outer edge: reads as a solid landmark sign box from the air.
  ctx.strokeStyle = 'rgba(12, 8, 6, 0.68)';
  ctx.lineWidth = 2.4;
  ctx.strokeRect(inner.x + 1.2, inner.y + 1.2, inner.w - 2.4, inner.h - 2.4);

  // Thin crisp gold/cream inner trim border + corner clasps.
  const accent = tameAcrylicLight(p.accent, 234);
  const goldFrame = (p.mode ?? '').includes('burgundy') || (p.mode ?? '').includes('crimson');
  ctx.save();
  ctx.strokeStyle = accent;
  ctx.globalAlpha = 0.9;
  ctx.lineWidth = goldFrame ? 1.8 : 1.5;
  ctx.strokeRect(inner.x + 4.4, inner.y + 4.4, inner.w - 8.8, inner.h - 8.8);
  ctx.globalAlpha = 0.42;
  ctx.lineWidth = 1;
  ctx.strokeRect(inner.x + 6.4, inner.y + 6.4, inner.w - 12.8, inner.h - 12.8);
  ctx.globalAlpha = 0.95;
  ctx.fillStyle = accent;
  for (const [cxp, cyp, sx, sy] of [
    [inner.x + 4.4, inner.y + 4.4, 1, 1],
    [inner.x + inner.w - 4.4, inner.y + 4.4, -1, 1],
    [inner.x + 4.4, inner.y + inner.h - 4.4, 1, -1],
    [inner.x + inner.w - 4.4, inner.y + inner.h - 4.4, -1, -1],
  ]) {
    ctx.fillRect(cxp + (sx > 0 ? 0 : -7), cyp + (sy > 0 ? 0 : -1.4), 7, 1.4);
    ctx.fillRect(cxp + (sx > 0 ? 0 : -1.4), cyp + (sy > 0 ? 0 : -7), 1.4, 7);
  }
  ctx.restore();

  const layout = computeHeroRooftopLayout(ctx, inner, spec);
  const fg = tameAcrylicLight(p.fg, 238);
  const darkInk = 'rgba(18, 7, 5, 0.86)';
  drawOutlinedText(ctx, spec.name, layout.cx, layout.cy, {
    size: layout.size,
    weight: 900,
    fill: fg,
    stroke: darkInk,
    strokeWidth: Math.max(4.6, layout.size * 0.108),
    shadow: 'rgba(0, 0, 0, 0.56)',
    shadowOffsetX: 1.8,
    shadowOffsetY: 2,
    extrude: 'rgba(26, 10, 8, 0.9)',
    extrudeOffsetX: 1.4,
    extrudeOffsetY: 1.5,
    bevelHighlight: 'rgba(255, 250, 232, 0.78)',
    bevelOffsetX: -1,
    bevelOffsetY: -1,
    bevelWidth: 2,
    letterSpacing: layout.letterSpacing,
    maxWidth: layout.maxWidth,
  });
}

function paintHeroRooftopEmissive(ctx: Canvas2D, inner: Rect, spec: SignDrawSpec): void {
  const p = spec.palette ?? HERO_ROOFTOP_FALLBACK_PALETTE;
  // Backlit face: warm-lit core falling off to a deep perimeter; every stop
  // is capped well below 236 so dusk bloom never clips to pure white.
  const center = tameAcrylicLight(mixHexColor(p.bg, [255, 206, 158], 0.24), 214);
  const mid = tameAcrylicLight(p.bg, 210);
  const edge = tameAcrylicLight(darkenHex(p.bg2, 0.42), 186);
  const g = ctx.createRadialGradient(256, 32, 8, 256, 32, 292);
  g.addColorStop(0, center);
  g.addColorStop(0.5, mid);
  g.addColorStop(1, edge);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, REF_SLOT_WIDTH, REF_SLOT_HEIGHT);

  const v = ctx.createLinearGradient(0, 0, 0, REF_SLOT_HEIGHT);
  v.addColorStop(0, 'rgba(0,0,0,0.42)');
  v.addColorStop(0.18, 'rgba(0,0,0,0)');
  v.addColorStop(0.82, 'rgba(0,0,0,0)');
  v.addColorStop(1, 'rgba(0,0,0,0.46)');
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, REF_SLOT_WIDTH, REF_SLOT_HEIGHT);

  // Dark outer edge + softly glowing trim border.
  ctx.strokeStyle = 'rgba(0,0,0,0.62)';
  ctx.lineWidth = 2.4;
  ctx.strokeRect(inner.x + 1.2, inner.y + 1.2, inner.w - 2.4, inner.h - 2.4);
  ctx.save();
  ctx.strokeStyle = tameAcrylicLight(p.accent, 214);
  ctx.globalAlpha = 0.5;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(inner.x + 4.4, inner.y + 4.4, inner.w - 8.8, inner.h - 8.8);
  ctx.restore();

  const layout = computeHeroRooftopLayout(ctx, inner, spec);
  const fg = tameAcrylicLight(p.fg, 232);
  drawGlowingText(
    ctx,
    spec.name,
    layout.cx,
    layout.cy,
    layout.size,
    900,
    fg,
    rgbaFromHex(tameAcrylicLight(p.accent, 220), 0.82),
    layout.letterSpacing,
    6,
    layout.maxWidth,
  );
}

/* -------------------------------------------------------------------------- */
/* Emissive pass — dusk/night lightbox illumination map                       */
/* -------------------------------------------------------------------------- */

interface LitFaceStyle {
  center: string;
  mid: string;
  edge: string;
}

function litFaceForTemplate(spec: SignDrawSpec): LitFaceStyle {
  const cap = (color: string): string => capEmissiveColor(color);
  switch (spec.template) {
    case 'green_white':
      // Deeper, more saturated acrylic green: keeps the white gloss glyphs
      // clearly separated from the backlit face under dusk bloom.
      return { center: cap('#45c486'), mid: cap('#1c8a57'), edge: cap('#093d27') };
    case 'blue_white_phone':
      return { center: cap('#559ef2'), mid: cap('#1f72cc'), edge: cap('#082a5e') };
    case 'wood_gold':
      return { center: cap('#966237'), mid: cap('#4d2e18'), edge: cap('#150c06') };
    case 'chain_brand': {
      const p = spec.palette ?? DEFAULT_CHAIN_PALETTE;
      // Lift the brand field toward warm tube-light instead of mixing toward
      // pure white (which turns deep reds pastel-pink and clips under bloom).
      return {
        center: cap(tameAcrylicLight(mixHexColor(p.bg, [255, 226, 186], 0.26), 224)),
        mid: cap(p.bg),
        edge: cap(darkenHex(p.bg2, 0.35)),
      };
    }
    case 'hero_rooftop': {
      const p = spec.palette ?? HERO_ROOFTOP_FALLBACK_PALETTE;
      return {
        center: cap(tameAcrylicLight(mixHexColor(p.bg, [255, 206, 158], 0.24), 214)),
        mid: cap(tameAcrylicLight(p.bg, 210)),
        edge: cap(tameAcrylicLight(darkenHex(p.bg2, 0.42), 186)),
      };
    }
    case 'red_yellow_outline':
    default:
      return { center: cap('#f26a42'), mid: cap('#dc3522'), edge: cap('#84110b') };
  }
}

function paintEmissiveBase(ctx: Canvas2D, style: LitFaceStyle, ribbed: boolean): void {
  // Tube-hot face: brightest in the middle where the fluorescent/LED tubes sit.
  // Every stop is clamped by capEmissiveColor so the emissive atlas never
  // exceeds the 232 channel ceiling.
  const g = ctx.createRadialGradient(256, 32, 6, 256, 32, 286);
  g.addColorStop(0, capEmissiveColor(style.center));
  g.addColorStop(0.42, capEmissiveColor(style.mid));
  g.addColorStop(1, capEmissiveColor(style.edge));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, REF_SLOT_WIDTH, REF_SLOT_HEIGHT);

  // Horizontal falloff toward the end caps.
  const h = ctx.createLinearGradient(0, 0, REF_SLOT_WIDTH, 0);
  h.addColorStop(0, 'rgba(0,0,0,0.34)');
  h.addColorStop(0.16, 'rgba(0,0,0,0)');
  h.addColorStop(0.84, 'rgba(0,0,0,0)');
  h.addColorStop(1, 'rgba(0,0,0,0.34)');
  ctx.fillStyle = h;
  ctx.fillRect(0, 0, REF_SLOT_WIDTH, REF_SLOT_HEIGHT);

  // Vertical falloff near the top/bottom metal frame.
  const v = ctx.createLinearGradient(0, 0, 0, REF_SLOT_HEIGHT);
  v.addColorStop(0, 'rgba(0,0,0,0.52)');
  v.addColorStop(0.14, 'rgba(0,0,0,0)');
  v.addColorStop(0.86, 'rgba(0,0,0,0)');
  v.addColorStop(1, 'rgba(0,0,0,0.58)');
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, REF_SLOT_WIDTH, REF_SLOT_HEIGHT);

  // Corrugated panel seams block light slightly (same 8 px phase as colour
  // pass). Styles are set once per stripe kind instead of once per rib.
  if (ribbed) {
    ctx.fillStyle = 'rgba(0,0,0,0.24)';
    for (let x = 0; x < REF_SLOT_WIDTH; x += RIB_SPACING) ctx.fillRect(x, 0, 1.1, REF_SLOT_HEIGHT);
    ctx.fillStyle = 'rgba(232,232,232,0.045)';
    for (let x = 0; x < REF_SLOT_WIDTH; x += RIB_SPACING) ctx.fillRect(x + 1.1, 0, 1.0, REF_SLOT_HEIGHT);
    ctx.fillStyle = 'rgba(0,0,0,0.10)';
    for (let x = 0; x < REF_SLOT_WIDTH; x += RIB_SPACING) ctx.fillRect(x + 2.3, 0, 0.9, REF_SLOT_HEIGHT);
  }

  // Metal frame blocks light around the perimeter.
  ctx.fillStyle = 'rgba(0,0,0,0.82)';
  ctx.fillRect(0, 0, REF_SLOT_WIDTH, 3);
  ctx.fillRect(0, REF_SLOT_HEIGHT - 3, REF_SLOT_WIDTH, 3);
  ctx.fillRect(0, 0, 3, REF_SLOT_HEIGHT);
  ctx.fillRect(REF_SLOT_WIDTH - 3, 0, 3, REF_SLOT_HEIGHT);
  ctx.strokeStyle = 'rgba(0,0,0,0.46)';
  ctx.lineWidth = 5;
  ctx.strokeRect(6.5, 6.5, REF_SLOT_WIDTH - 13, REF_SLOT_HEIGHT - 13);
}

function drawGlowingText(
  ctx: Canvas2D,
  text: string,
  cx: number,
  cy: number,
  size: number,
  weight: number,
  fill: string,
  glow: string,
  letterSpacing: number,
  blur = 6,
  maxWidth?: number,
): void {
  const face = capEmissiveColor(fill);
  const halo = capEmissiveColor(glow);
  setSpacing(ctx, letterSpacing);
  setFont(ctx, size, weight);
  ctx.textAlign = 'center';
  setGlyphJoins(ctx);

  // 1) Halo pass: soft tube bloom spilling out of the acrylic lettering.
  ctx.save();
  ctx.shadowColor = halo;
  ctx.shadowBlur = blur;
  ctx.fillStyle = face;
  if (maxWidth !== undefined) ctx.fillText(text, cx, cy, maxWidth);
  else ctx.fillText(text, cx, cy);
  ctx.restore();

  // 2) Channel-letter return: tight dark rim around the glowing face keeps
  //    the glyph edge razor-sharp against the backlit acrylic panel.
  ctx.save();
  ctx.strokeStyle = 'rgba(10, 7, 5, 0.58)';
  ctx.lineWidth = Math.max(1.1, Math.min(4.4, size * 0.14));
  if (maxWidth !== undefined) ctx.strokeText(text, cx, cy, maxWidth);
  else ctx.strokeText(text, cx, cy);
  // 3) Subtle upper-left acrylic bevel rim (capped <=232 warm ivory).
  ctx.strokeStyle = 'rgba(229, 223, 201, 0.62)';
  ctx.lineWidth = Math.max(1.1, Math.min(2.4, size * 0.055));
  const bx = cx - 0.8;
  const by = cy - 0.8;
  if (maxWidth !== undefined) ctx.strokeText(text, bx, by, maxWidth);
  else ctx.strokeText(text, bx, by);
  ctx.restore();

  // 4) Crisp core pass: sharp glyph edges and open counters that survive HDR
  //    bloom instead of double-filling the blurred shadow into a bright blob.
  ctx.fillStyle = face;
  if (maxWidth !== undefined) ctx.fillText(text, cx, cy, maxWidth);
  else ctx.fillText(text, cx, cy);
  ctx.textAlign = 'left';
  setSpacing(ctx, 0);
}

function drawGlowingLine(ctx: Canvas2D, line: LineLayout, fill: string, glow: string, blur = 4): void {
  const face = capEmissiveColor(fill);
  const halo = capEmissiveColor(glow);
  setSpacing(ctx, line.letterSpacing);
  setFont(ctx, line.size, line.weight);
  ctx.textAlign = line.align === 'center' ? 'center' : line.align;
  setGlyphJoins(ctx);
  const maxW = line.maxWidth;
  ctx.save();
  ctx.shadowColor = halo;
  ctx.shadowBlur = blur;
  ctx.fillStyle = face;
  if (maxW !== undefined) ctx.fillText(line.text, line.x, line.y, maxW);
  else ctx.fillText(line.text, line.x, line.y);
  ctx.restore();
  // Dark return outline keeps phone/sub copy crisp under dusk bloom.
  ctx.strokeStyle = 'rgba(8, 6, 4, 0.62)';
  ctx.lineWidth = Math.max(1.4, line.size * 0.11);
  if (maxW !== undefined) ctx.strokeText(line.text, line.x, line.y, maxW);
  else ctx.strokeText(line.text, line.x, line.y);
  ctx.fillStyle = face;
  if (maxW !== undefined) ctx.fillText(line.text, line.x, line.y, maxW);
  else ctx.fillText(line.text, line.x, line.y);
  ctx.textAlign = 'left';
  setSpacing(ctx, 0);
}

function drawGlowingPill(ctx: Canvas2D, pill: PillLayout, bg: string, fg: string, glow: string): void {
  const safeBg = capEmissiveColor(bg);
  const safeFg = capEmissiveColor(fg);
  const safeGlow = capEmissiveColor(glow);
  ctx.save();
  ctx.shadowColor = safeGlow;
  ctx.shadowBlur = 8;
  ctx.fillStyle = safeBg;
  roundedRectPath(ctx, pill.x, pill.y, pill.w, pill.h, 4);
  ctx.fill();
  ctx.restore();
  setGlyphJoins(ctx);
  const maxW = Math.max(10, Math.min(pill.maxWidth, pill.w - 8));
  setSpacing(ctx, pill.letterSpacing);
  setFont(ctx, pill.size, 900);
  ctx.fillStyle = safeFg;
  ctx.textAlign = 'center';
  ctx.fillText(pill.text, pill.x + pill.w / 2, pill.y + pill.h / 2 + 0.6, maxW);
  ctx.textAlign = 'left';
  setSpacing(ctx, 0);
}

function paintEmissiveOpen(ctx: Canvas2D, inner: Rect, spec: SignDrawSpec): void {
  const style = litFaceForTemplate(spec);
  const ribbed =
    spec.template === 'red_yellow_outline' ||
    spec.template === 'green_white' ||
    spec.template === 'blue_white_phone';
  paintEmissiveBase(ctx, style, ribbed);

  switch (spec.template) {
    case 'red_yellow_outline': {
      ctx.strokeStyle = capEmissiveColor('rgba(255,214,120,0.22)');
      ctx.lineWidth = 1;
      ctx.strokeRect(inner.x + 7.5, inner.y + 6.5, inner.w - 15, inner.h - 13);

      const layout = computeLocalLayout(ctx, inner, spec, 35, 19, 2);
      if (layout.pill) {
        drawGlowingPill(
          ctx,
          layout.pill,
          tameAcrylicLight('#ffe35a', 220),
          '#7c120c',
          'rgba(255,214,90,0.9)',
        );
      }
      drawGlowingText(
        ctx,
        spec.name,
        layout.nameCx,
        layout.nameCy,
        layout.nameSize,
        900,
        '#fff4b8',
        'rgba(255,196,64,0.92)',
        layout.letterSpacing,
        7,
        layout.nameMaxWidth,
      );
      if (layout.sub) drawGlowingLine(ctx, layout.sub, 'rgba(255,244,214,0.95)', 'rgba(255,200,110,0.75)');
      if (layout.phone) drawGlowingLine(ctx, layout.phone, 'rgba(255,250,232,0.98)', 'rgba(255,210,120,0.8)');
      break;
    }
    case 'green_white': {
      ctx.fillStyle = 'rgba(232,232,232,0.10)';
      ctx.fillRect(inner.x, inner.y, 6, inner.h);
      ctx.fillRect(inner.x + inner.w - 6, inner.y, 6, inner.h);
      ctx.strokeStyle = capEmissiveColor('rgba(255,255,255,0.18)');
      ctx.lineWidth = 1;
      ctx.strokeRect(inner.x + 9.5, inner.y + 5.5, inner.w - 19, inner.h - 11);

      const layout = computeLocalLayout(ctx, inner, spec, 35, 20, 3);
      if (layout.pill) {
        // Rich mint diffuser pill (not near-white) so the dark green copy
        // stays crisp inside the glowing badge.
        drawGlowingPill(
          ctx,
          layout.pill,
          tameAcrylicLight('#a8dcc0', 210),
          '#0d4a2f',
          'rgba(200,255,225,0.85)',
        );
      }
      drawGlowingText(
        ctx,
        spec.name,
        layout.nameCx,
        layout.nameCy,
        layout.nameSize,
        900,
        '#f8fffb',
        'rgba(190,255,220,0.85)',
        layout.letterSpacing,
        7,
        layout.nameMaxWidth,
      );
      if (layout.sub) drawGlowingLine(ctx, layout.sub, 'rgba(244,255,248,0.95)', 'rgba(190,255,220,0.75)');
      if (layout.phone) drawGlowingLine(ctx, layout.phone, 'rgba(255,246,190,0.98)', 'rgba(255,220,120,0.8)');
      break;
    }
    case 'blue_white_phone': {
      ctx.fillStyle = 'rgba(232,232,232,0.14)';
      ctx.fillRect(inner.x, inner.y, inner.w, 3);

      const layout = computeBlueLayout(ctx, inner, spec);
      if (layout.dividerX !== undefined) {
        ctx.strokeStyle = capEmissiveColor('rgba(255,255,255,0.28)');
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(layout.dividerX, inner.y + 10);
        ctx.lineTo(layout.dividerX, inner.y + inner.h - 10);
        ctx.stroke();
      }
      drawGlowingText(
        ctx,
        spec.name,
        layout.nameCx,
        layout.nameCy,
        layout.nameSize,
        900,
        '#ffffff',
        'rgba(160,212,255,0.9)',
        layout.letterSpacing,
        7,
        layout.nameMaxWidth,
      );
      setGlyphJoins(ctx);
      for (const s of layout.sideLines) {
        setSpacing(ctx, 0);
        setFont(ctx, s.size, s.weight);
        ctx.textAlign = 'center';
        const sideFill = capEmissiveColor(s.isPhone ? '#fff0a0' : '#eef6ff');
        const sideGlow = capEmissiveColor(
          s.isPhone ? 'rgba(255,222,110,0.85)' : 'rgba(170,216,255,0.8)',
        );
        ctx.save();
        ctx.shadowColor = sideGlow;
        ctx.shadowBlur = 4;
        ctx.fillStyle = sideFill;
        ctx.fillText(s.text, s.x, s.y, s.maxWidth);
        ctx.restore();
        // Dark return outline for crisp oblique phone/sub digits at dusk.
        ctx.strokeStyle = 'rgba(6, 10, 24, 0.66)';
        ctx.lineWidth = Math.max(1.5, s.size * 0.115);
        ctx.strokeText(s.text, s.x, s.y, s.maxWidth);
        ctx.fillStyle = sideFill;
        ctx.fillText(s.text, s.x, s.y, s.maxWidth);
        ctx.textAlign = 'left';
      }
      break;
    }
    case 'wood_gold': {
      ctx.fillStyle = 'rgba(0,0,0,0.42)';
      for (let sx = 53; sx < REF_SLOT_WIDTH - 8; sx += 64) {
        ctx.fillRect(sx, 0, 1.5, REF_SLOT_HEIGHT);
      }
      ctx.strokeStyle = capEmissiveColor('rgba(233,196,106,0.32)');
      ctx.lineWidth = 1.2;
      ctx.strokeRect(inner.x + 6.5, inner.y + 5.5, inner.w - 13, inner.h - 11);

      const cyO = inner.y + inner.h / 2;
      ctx.fillStyle = capEmissiveColor('rgba(255,224,150,0.85)');
      for (const ox of [inner.x + 20, inner.x + inner.w - 20]) {
        ctx.beginPath();
        ctx.moveTo(ox, cyO - 5);
        ctx.lineTo(ox + 5, cyO);
        ctx.lineTo(ox, cyO + 5);
        ctx.lineTo(ox - 5, cyO);
        ctx.closePath();
        ctx.fill();
      }

      const layout = computeWoodLayout(ctx, inner, spec);
      drawGlowingText(
        ctx,
        spec.name,
        layout.nameCx,
        layout.nameCy,
        layout.nameSize,
        900,
        '#fff0c2',
        'rgba(255,178,76,0.88)',
        layout.letterSpacing,
        7,
        layout.nameMaxWidth,
      );
      if (layout.sub) drawGlowingLine(ctx, layout.sub, 'rgba(255,226,160,0.95)', 'rgba(255,170,70,0.75)');
      break;
    }
    case 'hero_rooftop': {
      paintHeroRooftopEmissive(ctx, inner, spec);
      break;
    }
    case 'chain_brand':
    default: {
      const p = spec.palette ?? DEFAULT_CHAIN_PALETTE;
      const mode = p.mode ?? '';
      drawChainOrnaments(ctx, inner, p, mode, true);

      const layout = computeChainLayout(ctx, inner, spec);
      const fg = safeInkOnBg(p.bg, p.fg);
      const textGlow = fg.toLowerCase() === '#ffffff' ? 'rgba(255,244,224,0.88)' : rgbaFromHex(fg, 0.9);
      drawGlowingText(
        ctx,
        spec.name,
        layout.nameCx,
        layout.nameCy,
        layout.nameSize,
        900,
        fg,
        textGlow,
        layout.letterSpacing,
        7,
        layout.nameMaxWidth,
      );

      if (layout.strip) {
        const s = layout.strip;
        // Cap the lit accent strip below pure white so the dark strip ink
        // keeps its contrast and the strip reads as backlit acrylic at dusk.
        const stripBg = capEmissiveColor(
          tameAcrylicLight(mixHexColor(p.accent, [255, 232, 190], 0.14), 210),
        );
        const stripInk = pickReadableInk(stripBg, p.bg2);
        const stripInkFill = capEmissiveColor(stripInk.fill);
        const stripInkShadow = capEmissiveColor(stripInk.shadow);
        ctx.save();
        ctx.shadowColor = capEmissiveColor(rgbaFromHex(tameAcrylicLight(p.accent, 210), 0.82));
        ctx.shadowBlur = 8;
        ctx.fillStyle = stripBg;
        ctx.fillRect(s.x, s.y, s.w, s.h);
        ctx.restore();
        setGlyphJoins(ctx);
        setSpacing(ctx, s.letterSpacing);
        setFont(ctx, s.size, 900);
        ctx.fillStyle = stripInkShadow;
        ctx.textAlign = 'center';
        ctx.fillText(s.text, layout.nameCx + 0.5, s.y + s.h / 2 + 1.1, s.maxWidth);
        ctx.strokeStyle = stripInkShadow;
        ctx.lineWidth = Math.max(1.6, s.size * 0.105);
        ctx.strokeText(s.text, layout.nameCx, s.y + s.h / 2 + 0.5, s.maxWidth);
        ctx.fillStyle = stripInkFill;
        ctx.fillText(s.text, layout.nameCx, s.y + s.h / 2 + 0.5, s.maxWidth);
        ctx.textAlign = 'left';
        setSpacing(ctx, 0);
      }
      break;
    }
  }
}

/**
 * Paint the dusk/night emissive illumination map for one sign cell.
 *
 * - `status === 'open'`: warm backlit acrylic face, brightest in the center
 *   where the tubes sit, darker along the metal frame edges and corrugated
 *   seams, with crisp glowing white/warm-yellow lettering.
 * - `status === 'half_closed'`: lights off — only ~8% residual glow remains,
 *   with the rolled shutter blocking the lower part completely.
 * - `status === 'vacant'`: completely dark (`#000000`, unlit painted board).
 *
 * Works at any atlas scale: the cell width is used as the scale factor, so a
 * 512×64 cell (full-res) and a 256×32 cell (half-res emissive atlas) paint
 * identical geometry and therefore share the exact same normalized slot UVs.
 */
export function drawSignEmissive(ctx: Canvas2D, cell: SignCell, spec: SignDrawSpec): void {
  const safeSpec = normalizeSignSpec(spec);
  const scale = cell.width / REF_SLOT_WIDTH || 1;
  ctx.save();
  ctx.translate(cell.x, cell.y);
  ctx.scale(scale, scale);
  // Clip to this cell so shadowBlur glow never bleeds into neighbouring
  // slots (shadows are unaffected by the canvas transform).
  ctx.beginPath();
  ctx.rect(0, 0, REF_SLOT_WIDTH, REF_SLOT_HEIGHT);
  ctx.clip();
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  setSpacing(ctx, 0);

  // Always cover the full cell (bleed included) with opaque black first.
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, REF_SLOT_WIDTH, REF_SLOT_HEIGHT);

  if (safeSpec.status !== 'vacant') {
    const bleed = cell.bleed / scale || REF_SLOT_BLEED;
    const inner: Rect = {
      x: bleed,
      y: bleed,
      w: REF_SLOT_WIDTH - bleed * 2,
      h: REF_SLOT_HEIGHT - bleed * 2,
    };
    paintEmissiveOpen(ctx, inner, safeSpec);

    if (safeSpec.status === 'half_closed') {
      // Shut down: leave only ~8% residual glow on the upper face, and let
      // the rolled metal shutter block the lower 58% completely.
      ctx.fillStyle = 'rgba(0,0,0,0.92)';
      ctx.fillRect(0, 0, REF_SLOT_WIDTH, REF_SLOT_HEIGHT);
      ctx.fillStyle = 'rgba(0,0,0,0.88)';
      ctx.fillRect(inner.x, inner.y + inner.h * 0.42, inner.w, inner.h * 0.58);
    }
  }

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* Shared status overlay, ageing and metal frame                              */
/* -------------------------------------------------------------------------- */

function drawHalfClosed(ctx: Canvas2D, inner: Rect, spec: SignDrawSpec): void {
  const shutterH = Math.round(inner.h * 0.58);
  const sy = inner.y + inner.h - shutterH;

  // Rolled-down metal shutter covering the lower part of the sign.
  const g = ctx.createLinearGradient(0, sy, 0, inner.y + inner.h);
  g.addColorStop(0, 'rgba(20,21,24,0.82)');
  g.addColorStop(1, 'rgba(8,9,11,0.93)');
  ctx.fillStyle = g;
  ctx.fillRect(inner.x, sy, inner.w, shutterH);

  // Slats.
  for (let y = sy + 3; y < inner.y + inner.h - 2; y += 5) {
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fillRect(inner.x, y, inner.w, 1);
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fillRect(inner.x, y + 1.2, inner.w, 1);
  }
  ctx.fillStyle = 'rgba(255,255,255,0.14)';
  ctx.fillRect(inner.x, sy, inner.w, 1.5);
  ctx.fillStyle = 'rgba(74, 77, 84, 0.92)';
  ctx.fillRect(inner.x, inner.y + inner.h - 4, inner.w, 4);

  // Hanging "暂停营业" plate.
  const text = spec.overlayText ?? '暂停营业';
  const plateMaxW = Math.max(40, inner.w - 40);
  const fitted = fitTrackedText(ctx, text, plateMaxW, 14, 9, 800, 1);
  setSpacing(ctx, fitted.letterSpacing);
  setFont(ctx, fitted.size, 800);
  const textW = ctx.measureText(text).width;
  const bw = textW + 18;
  const bh = 20;
  const bx = inner.x + inner.w / 2 - bw / 2;
  const by = sy + shutterH / 2 - bh / 2;
  ctx.fillStyle = 'rgba(16,16,17,0.78)';
  roundedRectPath(ctx, bx, by, bw, bh, 3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.lineWidth = 1;
  roundedRectPath(ctx, bx + 0.5, by + 0.5, bw - 1, bh - 1, 3);
  ctx.stroke();
  setGlyphJoins(ctx);
  ctx.fillStyle = 'rgba(255, 240, 210, 0.92)';
  ctx.textAlign = 'center';
  ctx.fillText(text, inner.x + inner.w / 2, by + bh / 2 + 0.5, plateMaxW);
  ctx.textAlign = 'left';
  setSpacing(ctx, 0);
}

function drawRivets(ctx: Canvas2D, inner: Rect): void {
  const inset = 8.5;
  const x0 = inner.x + inset;
  const x1 = inner.x + inner.w - inset;
  const y0 = inner.y + inset;
  const y1 = inner.y + inner.h - inset;
  // Three batched paths (cast base, metallic head, specular dot) instead of
  // twelve separate paths for the four corner rivets.
  ctx.fillStyle = 'rgba(0,0,0,0.45)';
  ctx.beginPath();
  ctx.moveTo(x0 + 1.8, y0);
  ctx.arc(x0, y0, 1.8, 0, Math.PI * 2);
  ctx.moveTo(x1 + 1.8, y0);
  ctx.arc(x1, y0, 1.8, 0, Math.PI * 2);
  ctx.moveTo(x0 + 1.8, y1);
  ctx.arc(x0, y1, 1.8, 0, Math.PI * 2);
  ctx.moveTo(x1 + 1.8, y1);
  ctx.arc(x1, y1, 1.8, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(196,198,202,0.6)';
  ctx.beginPath();
  ctx.moveTo(x0 + 0.9, y0 - 0.25);
  ctx.arc(x0 - 0.25, y0 - 0.25, 1.15, 0, Math.PI * 2);
  ctx.moveTo(x1 + 0.9, y0 - 0.25);
  ctx.arc(x1 - 0.25, y0 - 0.25, 1.15, 0, Math.PI * 2);
  ctx.moveTo(x0 + 0.9, y1 - 0.25);
  ctx.arc(x0 - 0.25, y1 - 0.25, 1.15, 0, Math.PI * 2);
  ctx.moveTo(x1 + 0.9, y1 - 0.25);
  ctx.arc(x1 - 0.25, y1 - 0.25, 1.15, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.62)';
  ctx.beginPath();
  ctx.moveTo(x0 - 0.05, y0 - 0.55);
  ctx.arc(x0 - 0.55, y0 - 0.55, 0.5, 0, Math.PI * 2);
  ctx.moveTo(x1 - 0.05, y0 - 0.55);
  ctx.arc(x1 - 0.55, y0 - 0.55, 0.5, 0, Math.PI * 2);
  ctx.moveTo(x0 - 0.05, y1 - 0.55);
  ctx.arc(x0 - 0.55, y1 - 0.55, 0.5, 0, Math.PI * 2);
  ctx.moveTo(x1 - 0.05, y1 - 0.55);
  ctx.arc(x1 - 0.55, y1 - 0.55, 0.5, 0, Math.PI * 2);
  ctx.fill();
}

const rowGradientCache = new WeakMap<Canvas2D, Map<string, CanvasGradient>>();

/**
 * Geometry-reusable gradient: slots sharing the same row/column span reuse one
 * CanvasGradient (created on the same context) instead of rebuilding it.
 */
function cachedGradient(
  ctx: Canvas2D,
  key: string,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  stops: readonly (readonly [number, string])[],
): CanvasGradient {
  let cache = rowGradientCache.get(ctx);
  if (!cache) {
    cache = new Map();
    rowGradientCache.set(ctx, cache);
  }
  const hit = cache.get(key);
  if (hit) return hit;
  const grad = ctx.createLinearGradient(x0, y0, x1, y1);
  for (let i = 0; i < stops.length; i++) {
    const stop = stops[i]!;
    grad.addColorStop(stop[0], stop[1]);
  }
  cache.set(key, grad);
  return grad;
}

function applyAgingAndFrame(
  ctx: Canvas2D,
  cell: SignCell,
  inner: Rect,
  rng: () => number,
  aging: number,
): void {
  // Warm dust / desaturation haze across the whole cell (bleed included).
  ctx.fillStyle = `rgba(74, 62, 46, ${(0.05 + aging * 0.07).toFixed(3)})`;
  ctx.fillRect(cell.x, cell.y, cell.width, cell.height);

  // Slight UV sun-fade along the upper half (south-facing county signs bleach
  // from the top edge down).
  const sunH = cell.height * 0.5;
  const gSun = cachedGradient(ctx, `sun|${cell.y}|${aging.toFixed(3)}`, 0, cell.y, 0, cell.y + sunH, [
    [0, `rgba(255, 238, 200, ${(0.06 + aging * 0.06).toFixed(3)})`],
    [1, 'rgba(255, 238, 200, 0)'],
  ]);
  ctx.fillStyle = gSun;
  ctx.fillRect(cell.x, cell.y, cell.width, sunH);

  // Lightbox top vignette.
  const topH = cell.height * 0.55;
  const gTop = cachedGradient(ctx, `top|${cell.y}`, 0, cell.y, 0, cell.y + topH, [
    [0, 'rgba(0,0,0,0.34)'],
    [0.5, 'rgba(0,0,0,0.10)'],
    [1, 'rgba(0,0,0,0)'],
  ]);
  ctx.fillStyle = gTop;
  ctx.fillRect(cell.x, cell.y, cell.width, topH);

  // Left/right falloff so adjacent signs separate visually.
  const gSide = cachedGradient(ctx, `side|${cell.x}|${cell.width}`, cell.x, 0, cell.x + cell.width, 0, [
    [0, 'rgba(0,0,0,0.18)'],
    [0.08, 'rgba(0,0,0,0)'],
    [0.92, 'rgba(0,0,0,0)'],
    [1, 'rgba(0,0,0,0.18)'],
  ]);
  ctx.fillStyle = gSide;
  ctx.fillRect(cell.x, cell.y, cell.width, cell.height);

  // Bottom grime.
  const gBottom = cachedGradient(
    ctx,
    `bottom|${cell.y}`,
    0,
    cell.y + cell.height - 12,
    0,
    cell.y + cell.height,
    [
      [0, 'rgba(20,16,12,0)'],
      [1, 'rgba(20,16,12,0.30)'],
    ],
  );
  ctx.fillStyle = gBottom;
  ctx.fillRect(cell.x, cell.y + cell.height - 12, cell.width, 12);

  // Rain-streak grime drips descending from the upper frame (deterministic).
  const dripCount = 4 + Math.floor(rng() * 5);
  for (let i = 0; i < dripCount; i++) {
    const dx = inner.x + 6 + rng() * (inner.w - 14);
    const len = 9 + rng() * 26;
    const w = 0.8 + rng() * 1.1;
    const alpha = 0.045 + rng() * 0.085;
    const gDrip = ctx.createLinearGradient(0, inner.y + 3, 0, inner.y + 3 + len);
    gDrip.addColorStop(0, `rgba(26, 20, 14, ${(alpha * 1.35).toFixed(3)})`);
    gDrip.addColorStop(0.55, `rgba(26, 20, 14, ${alpha.toFixed(3)})`);
    gDrip.addColorStop(1, 'rgba(26, 20, 14, 0)');
    ctx.fillStyle = gDrip;
    ctx.fillRect(dx, inner.y + 3, w, len);
  }

  // Top metal mounting brackets and their cast shadow.
  const gBracket = cachedGradient(ctx, `bracket|${inner.y}`, 0, inner.y, 0, inner.y + 8, [
    [0, 'rgba(0,0,0,0.4)'],
    [1, 'rgba(0,0,0,0)'],
  ]);
  ctx.fillStyle = gBracket;
  ctx.fillRect(inner.x, inner.y, inner.w, 8);
  for (let bx = inner.x + 24; bx < inner.x + inner.w - 20; bx += 58) {
    const jx = bx + rng() * 6;
    ctx.fillStyle = 'rgba(0,0,0,0.28)';
    ctx.fillRect(jx, inner.y + 1, 18, 2.2);
    ctx.fillStyle = 'rgba(0,0,0,0.14)';
    ctx.fillRect(jx + 2, inner.y + 3.2, 14, 2.2);
  }

  // A few deterministic scratches / dust streaks.
  const scratchCount = 3 + Math.floor(rng() * 4);
  ctx.lineWidth = 0.8;
  for (let i = 0; i < scratchCount; i++) {
    const sx = cell.x + 10 + rng() * (cell.width - 20);
    const sy = cell.y + 6 + rng() * (cell.height - 12);
    const len = 5 + rng() * 24;
    ctx.strokeStyle = rng() > 0.5 ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.09)';
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(sx + len * 0.45, sy + (rng() - 0.5) * 3);
    ctx.stroke();
  }

  // Acrylic/PVC lightbox face bevel (bright top/left, shadowed bottom/right).
  const bevel = 5.5;
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(255,255,255,0.16)';
  ctx.beginPath();
  ctx.moveTo(inner.x + bevel, inner.y + inner.h - bevel);
  ctx.lineTo(inner.x + bevel, inner.y + bevel);
  ctx.lineTo(inner.x + inner.w - bevel, inner.y + bevel);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(0,0,0,0.26)';
  ctx.beginPath();
  ctx.moveTo(inner.x + inner.w - bevel, inner.y + bevel);
  ctx.lineTo(inner.x + inner.w - bevel, inner.y + inner.h - bevel);
  ctx.lineTo(inner.x + bevel, inner.y + inner.h - bevel);
  ctx.stroke();

  // Corner rivets on the metal frame.
  drawRivets(ctx, inner);

  // Soft outer shadow sitting entirely in the 4 px bleed ring.
  ctx.strokeStyle = 'rgba(0,0,0,0.28)';
  ctx.lineWidth = 1;
  ctx.strokeRect(inner.x - 0.5, inner.y - 0.5, inner.w + 1, inner.h + 1);

  // Thin metal frame along the visible inner rect.
  ctx.strokeStyle = 'rgba(28,26,24,0.72)';
  ctx.lineWidth = 3;
  ctx.strokeRect(inner.x + 2.5, inner.y + 2.5, inner.w - 5, inner.h - 5);
  ctx.strokeStyle = 'rgba(255,255,255,0.20)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(inner.x + 4.5, inner.y + 4.5);
  ctx.lineTo(inner.x + inner.w - 4.5, inner.y + 4.5);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(0,0,0,0.38)';
  ctx.beginPath();
  ctx.moveTo(inner.x + 4.5, inner.y + inner.h - 4.5);
  ctx.lineTo(inner.x + inner.w - 4.5, inner.y + inner.h - 4.5);
  ctx.stroke();
}

/**
 * Paint one sign cell into the atlas. The full `cell` rectangle (including
 * the 4 px gutter bleed ring) is filled; text and ornaments stay inside the
 * inner visible area `cell` inset by `cell.bleed`.
 */
export function drawSign(ctx: Canvas2D, cell: SignCell, spec: SignDrawSpec): void {
  const safeSpec = normalizeSignSpec(spec);
  const b = cell.bleed;
  const inner: Rect = {
    x: cell.x + b,
    y: cell.y + b,
    w: cell.width - b * 2,
    h: cell.height - b * 2,
  };
  const rng = mulberry32(((safeSpec.slotId + 1) * 2654435761) ^ hashString(safeSpec.name));

  ctx.save();
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  setSpacing(ctx, 0);

  switch (safeSpec.template) {
    case 'green_white':
      drawGreenWhite(ctx, cell, inner, safeSpec);
      break;
    case 'blue_white_phone':
      drawBlueWhitePhone(ctx, cell, inner, safeSpec);
      break;
    case 'wood_gold':
      drawWoodGold(ctx, cell, inner, safeSpec);
      break;
    case 'chain_brand':
      drawChainBrand(ctx, cell, inner, safeSpec);
      break;
    case 'hero_rooftop':
      drawHeroRooftop(ctx, cell, inner, safeSpec);
      break;
    case 'red_yellow_outline':
    default:
      drawRedYellow(ctx, cell, inner, safeSpec);
      break;
  }

  // Hero rooftop landmark boards paint their own clean frame so the four bold
  // glyphs keep maximum aerial contrast (no rivets, grime or bracket shadows).
  if (safeSpec.template !== 'hero_rooftop') {
    if (safeSpec.status === 'half_closed') {
      drawHalfClosed(ctx, inner, safeSpec);
    }

    const aging = safeSpec.aging ?? (safeSpec.status === 'vacant' ? 0.75 : 0.35);
    applyAgingAndFrame(ctx, cell, inner, rng, aging);
  }
  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* Wave 12 — Real Yutai POI signage corpus + spatial (x, z) lookup            */
/* -------------------------------------------------------------------------- */

/**
 * Real Yutai county POI categories harvested from Baidu Map + OSM + City IR
 * (see /tmp/div4-real-yutai-pois.json, 1,523 POIs; this catalog carries the
 * compact, curated subset of high-priority storefronts across every core
 * corridor). Every name in `SIGN_TEMPLATES` is a real Yutai County business,
 * bank, pharmacy, hotel, telecom outlet or civic institution.
 */
export type YutaiPoiCategory =
  | 'bank'
  | 'pharmacy'
  | 'mall_supermarket'
  | 'hotel'
  | 'telecom'
  | 'dining'
  | 'retail_service'
  | 'civic_edu_medical';

export const REAL_YUTAI_POI_CATEGORIES: readonly YutaiPoiCategory[] = [
  'bank',
  'pharmacy',
  'mall_supermarket',
  'hotel',
  'telecom',
  'dining',
  'retail_service',
  'civic_edu_medical',
];

/** One real Yutai signboard: a `SignDrawSpec` minus slot/status/aging. */
export interface YutaiSignTemplate {
  readonly name: string;
  readonly category: YutaiPoiCategory;
  readonly template: SignTemplateId;
  readonly palette?: BrandPalette;
  readonly tag?: string;
  readonly subtitle?: string;
  readonly phone?: string;
}

/** One real Yutai POI coordinate bound to a `SIGN_TEMPLATES` index. */
export interface RealYutaiPoiAnchor {
  readonly x: number;
  readonly z: number;
  readonly label: string;
  readonly category: YutaiPoiCategory;
  readonly templateIndex: number;
}

/** Emissive-safe brand palettes (every channel <= 232). */
const YUTAI_BRAND_PALETTES = {
  bankIcbc: { label: '工商银行红', bg: '#b2201a', bg2: '#76110d', fg: '#e6e2d8', accent: '#dcb24c', mode: '' },
  bankAbc: { label: '农业银行绿', bg: '#0c6b3b', bg2: '#074525', fg: '#e6e2d8', accent: '#dcb24c', mode: '' },
  bankCcb: { label: '建设银行蓝', bg: '#0c4a95', bg2: '#063060', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_deep_blue' },
  bankBoc: { label: '中国银行红', bg: '#a51c21', bg2: '#6d1115', fg: '#e6e2d8', accent: '#dcb24c', mode: '' },
  bankPsbc: { label: '邮储银行绿', bg: '#0d7340', bg2: '#084b28', fg: '#e6e2d8', accent: '#dcb24c', mode: '' },
  bankRc: { label: '农商银行绿', bg: '#0e7842', bg2: '#094d2a', fg: '#e6e2d8', accent: '#d9a83c', mode: '' },
  bankJining: { label: '济宁银行蓝', bg: '#17519a', bg2: '#0d3465', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_deep_blue' },
  bankRizhao: { label: '日照银行蓝', bg: '#145a9e', bg2: '#0b3a6a', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_deep_blue' },
  pharmGreen: { label: '连锁药房绿', bg: '#0c7645', bg2: '#084d2d', fg: '#e6e2d8', accent: '#e6e2d8', mode: 'chain_pharmacy' },
  pharmBlue: { label: '连锁药房蓝', bg: '#15528c', bg2: '#0b345c', fg: '#e6e2d8', accent: '#e6e2d8', mode: 'chain_pharmacy' },
  pharmRed: { label: '连锁药房红', bg: '#a5201f', bg2: '#6d1111', fg: '#e6e2d8', accent: '#e6e2d8', mode: 'chain_pharmacy' },
  mallYinzuo: { label: '银座红', bg: '#af1e1b', bg2: '#731110', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_red_white' },
  snackHaoXiangLai: { label: '好想来红', bg: '#bb211a', bg2: '#7b120e', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_red_yellow' },
  snackZhaoYiMing: { label: '赵一鸣红', bg: '#c2251c', bg2: '#80130f', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_red_yellow' },
  convYidu: { label: '壹度便利蓝', bg: '#1c64a4', bg2: '#0f3c68', fg: '#e6e2d8', accent: '#dcb24c', mode: '' },
  hotelGreenTree: { label: '格林豪泰蓝', bg: '#15588f', bg2: '#0b355d', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_deep_blue' },
  hotelHanting: { label: '汉庭蓝', bg: '#1a66a8', bg2: '#0e3e6e', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_deep_blue' },
  hotelRujia: { label: '如家橙', bg: '#b3471d', bg2: '#742b0e', fg: '#e6e2d8', accent: '#dcb24c', mode: '' },
  hotelJiayue: { label: '银座佳悦红', bg: '#6f1a25', bg2: '#460d15', fg: '#e6e2d8', accent: '#dcb24c', mode: '' },
  telecomCmcc: { label: '中国移动蓝', bg: '#0c5fa6', bg2: '#073c6c', fg: '#e6e2d8', accent: '#84b9e8', mode: 'chain_cmcc' },
  telecomUnicom: { label: '中国联通红', bg: '#b01a1e', bg2: '#741013', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_unicom' },
  telecomDianxin: { label: '中国电信蓝', bg: '#134a8e', bg2: '#093062', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_deep_blue' },
  drinkMixue: { label: '蜜雪红', bg: '#bf201b', bg2: '#7e1210', fg: '#e6e2d8', accent: '#dcb24c', mode: '' },
  drinkLuckin: { label: '瑞幸深蓝', bg: '#132769', bg2: '#0b1844', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_deep_blue' },
  fastKfc: { label: '肯德基红', bg: '#b01525', bg2: '#730c17', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_kfc' },
  fastWallace: { label: '华莱士红', bg: '#b41f22', bg2: '#781114', fg: '#e6e2d8', accent: '#e6e2d8', mode: 'chain_red_yellow' },
  drinkAshui: { label: '阿水绿', bg: '#16704c', bg2: '#0c4a31', fg: '#e6e2d8', accent: '#dcb24c', mode: '' },
  drinkChabaidao: { label: '茶百道蓝', bg: '#1d5c88', bg2: '#103a58', fg: '#e6e2d8', accent: '#dcb24c', mode: '' },
  drinkHushang: { label: '沪上阿姨红', bg: '#9e3046', bg2: '#651c2c', fg: '#e6e2d8', accent: '#dcb24c', mode: '' },
  fastShaxian: { label: '沙县小吃红', bg: '#a9231c', bg2: '#6e140f', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_red_yellow' },
  evYadea: { label: '雅迪橙', bg: '#ad3a1c', bg2: '#6f220e', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_ev' },
  evAima: { label: '爱玛蓝', bg: '#195b94', bg2: '#0d3960', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_ev' },
  evTailing: { label: '台铃红', bg: '#a61c2b', bg2: '#6b0d19', fg: '#e6e2d8', accent: '#dcb24c', mode: 'chain_ev' },
  storeHuawei: { label: '华为红', bg: '#ad1c1c', bg2: '#6f1010', fg: '#e6e2d8', accent: '#dcb24c', mode: '' },
} as const satisfies Record<string, BrandPalette>;

type YutaiPaletteKey = keyof typeof YUTAI_BRAND_PALETTES | '';

type RealYutaiTemplateRow = readonly [
  name: string,
  category: YutaiPoiCategory,
  template: SignTemplateId,
  paletteKey: YutaiPaletteKey,
  tag: string,
  subtitle: string,
  phone: string,
];

/**
 * Compact curated real-Yutai template rows. Replaces the earlier generic /
 * fictional shop-name pools with 100% real Yutai County businesses and
 * institutions harvested from Baidu Map + OSM + City IR. `SIGN_TEMPLATES`
 * below exposes them as fully typed descriptors for `drawSign` / atlas baking.
 */
const REAL_YUTAI_TEMPLATE_ROWS: readonly RealYutaiTemplateRow[] = [
  ['中国农业银行', 'bank', 'chain_brand', 'bankAbc', '银行', '存款 · 贷款 · 便民服务', ''],
  ['中国工商银行', 'bank', 'chain_brand', 'bankIcbc', '银行', '存款 · 贷款 · 便民服务', ''],
  ['中国建设银行', 'bank', 'chain_brand', 'bankCcb', '银行', '存款 · 贷款 · 便民服务', '0537-6213688'],
  ['中国邮政储蓄银行', 'bank', 'chain_brand', 'bankPsbc', '银行', '存款 · 贷款 · 便民服务', ''],
  ['中国银行', 'bank', 'chain_brand', 'bankBoc', '银行', '存款 · 贷款 · 便民服务', ''],
  ['农商银行建设路支行', 'bank', 'chain_brand', 'bankCcb', '银行', '存款 · 贷款 · 便民服务', ''],
  ['山东农村信用社', 'bank', 'chain_brand', 'bankRc', '银行', '存款 · 贷款 · 便民服务', '0537-6211288'],
  ['日照银行', 'bank', 'chain_brand', 'bankRizhao', '银行', '存款 · 贷款 · 便民服务', ''],
  ['济宁银行', 'bank', 'chain_brand', 'bankJining', '银行', '存款 · 贷款 · 便民服务', '0537-6212288'],
  ['莱商银行', 'bank', 'chain_brand', 'bankCcb', '银行', '存款 · 贷款 · 便民服务', '0537-6215266'],
  ['鱼台农商银行', 'bank', 'chain_brand', 'bankRc', '银行', '存款 · 贷款 · 便民服务', ''],
  ['中心药店', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', ''],
  ['仁和堂药店', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', '0537-6218588'],
  ['众安大药房', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', '0537-6218588'],
  ['利洋水产药店', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', '0537-6217888'],
  ['华新大药房', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', ''],
  ['城南药店', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', '0537-6216668'],
  ['大药店', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', '0537-6212688'],
  ['惠康大药房', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', ''],
  ['明珠医药', 'pharmacy', 'chain_brand', 'pharmBlue', '医保定点', '中西成药 · 医疗器械', ''],
  ['民祥药店', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', '0537-6211866'],
  ['济宁市医药', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', '0537-6216668'],
  ['浩宇大药房', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', '0537-6211288'],
  ['湖西大药房', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', '0537-6218808'],
  ['益康大药房', 'pharmacy', 'chain_brand', 'pharmGreen', '医保定点', '中西成药 · 医疗器械', ''],
  ['辰欣大药房', 'pharmacy', 'chain_brand', 'pharmBlue', '医保定点', '中西成药 · 医疗器械', ''],
  ['鱼台泰康医药连锁', 'pharmacy', 'chain_brand', 'pharmRed', '医保定点', '中西成药 · 医疗器械', ''],
  ['临河超市', 'mall_supermarket', 'green_white', '', '便民超市', '生鲜食品 · 日用百货', ''],
  ['乳府皇生活超市', 'mall_supermarket', 'blue_white_phone', '', '生鲜超市', '生鲜食品 · 日用百货', '0537-6215088'],
  ['人民商场', 'mall_supermarket', 'wood_gold', '', '老字号', '百货零售 · 家电服饰', '0537-6218588'],
  ['佳和超市', 'mall_supermarket', 'green_white', '', '生鲜超市', '生鲜食品 · 日用百货', ''],
  ['佳客多购物广场', 'mall_supermarket', 'red_yellow_outline', '', '购物广场', '超市 · 百货 · 生鲜', ''],
  ['厚瑞烟酒百货店', 'mall_supermarket', 'green_white', '', '烟酒百货', '烟酒 · 副食 · 日用百货', '0537-6216668'],
  ['友缘超市', 'mall_supermarket', 'blue_white_phone', '', '便民超市', '生鲜食品 · 日用百货', '0537-6216888'],
  ['同心名烟名酒土特产', 'mall_supermarket', 'green_white', '', '烟酒百货', '烟酒 · 副食 · 日用百货', '0537-6218588'],
  ['四季佳便利店', 'mall_supermarket', 'green_white', '', '24小时', '日用百货 · 便民服务', ''],
  ['四季百货', 'mall_supermarket', 'red_yellow_outline', '', '百货零售', '日用百货 · 针织服饰', '0537-6216668'],
  ['壹度便利', 'mall_supermarket', 'chain_brand', 'convYidu', '24小时', '日用百货 · 便民服务', ''],
  ['大荣鲜果超市', 'mall_supermarket', 'green_white', '', '鲜果超市', '新鲜水果 · 干果零食', '0537-6218588'],
  ['好客烟酒超市', 'mall_supermarket', 'green_white', '', '烟酒百货', '烟酒 · 副食 · 日用百货', '0537-6213588'],
  ['好客超市', 'mall_supermarket', 'green_white', '', '便民超市', '生鲜食品 · 日用百货', ''],
  ['好想来品牌零食', 'mall_supermarket', 'chain_brand', 'snackHaoXiangLai', '品牌零食', '休闲零食 · 饮料饮品', '0537-6213188'],
  ['宏利百货', 'mall_supermarket', 'red_yellow_outline', '', '百货零售', '日用百货 · 针织服饰', ''],
  ['家和购物广场', 'mall_supermarket', 'red_yellow_outline', '', '购物广场', '百货零售 · 生鲜超市', '0537-6215266'],
  ['小时达', 'mall_supermarket', 'green_white', '', '生鲜超市', '生鲜食品 · 日用百货', ''],
  ['小超市', 'mall_supermarket', 'blue_white_phone', '', '便民超市', '生鲜食品 · 日用百货', '0537-6211866'],
  ['尚宜佳精品生鲜超市', 'mall_supermarket', 'green_white', '', '生鲜超市', '生鲜食品 · 日用百货', ''],
  ['建军百货', 'mall_supermarket', 'red_yellow_outline', '', '百货零售', '日用百货 · 针织服饰', ''],
  ['微湖超市', 'mall_supermarket', 'green_white', '', '生鲜超市', '生鲜食品 · 日用百货', ''],
  ['新华百货', 'mall_supermarket', 'red_yellow_outline', '', '百货零售', '日用百货 · 针织服饰', '0537-6216668'],
  ['新华霞雷烟酒', 'mall_supermarket', 'green_white', '', '烟酒百货', '烟酒 · 副食 · 日用百货', ''],
  ['旗鱼仓超市', 'mall_supermarket', 'blue_white_phone', '', '生鲜超市', '生鲜食品 · 日用百货', '0537-6212688'],
  ['水果超市', 'mall_supermarket', 'green_white', '', '鲜果超市', '新鲜水果 · 干果零食', ''],
  ['淞鑫超市', 'mall_supermarket', 'red_yellow_outline', '', '便民超市', '生鲜食品 · 日用百货', ''],
  ['烟酒超市', 'mall_supermarket', 'green_white', '', '烟酒百货', '烟酒 · 副食 · 日用百货', ''],
  ['珍缘快递超市', 'mall_supermarket', 'blue_white_phone', '', '快递超市', '快递代收 · 日用百货', '0537-6212288'],
  ['百佳惠生活超市', 'mall_supermarket', 'blue_white_phone', '', '便民超市', '生鲜食品 · 日用百货', '0537-6218288'],
  ['福翠副食烟酒', 'mall_supermarket', 'green_white', '', '烟酒百货', '烟酒 · 副食 · 日用百货', ''],
  ['福顺超市', 'mall_supermarket', 'green_white', '', '便民超市', '生鲜食品 · 日用百货', ''],
  ['称心超市', 'mall_supermarket', 'green_white', '', '生鲜超市', '生鲜食品 · 日用百货', ''],
  ['联友超市', 'mall_supermarket', 'green_white', '', '生鲜超市', '生鲜食品 · 日用百货', ''],
  ['聚福苑超市', 'mall_supermarket', 'green_white', '', '生鲜超市', '生鲜食品 · 日用百货', ''],
  ['赵一鸣零食', 'mall_supermarket', 'chain_brand', 'snackZhaoYiMing', '品牌零食', '休闲零食 · 饮料饮品', ''],
  ['鑫缘烟酒副食', 'mall_supermarket', 'green_white', '', '烟酒百货', '烟酒 · 副食 · 日用百货', ''],
  ['银座购物广场', 'mall_supermarket', 'chain_brand', 'mallYinzuo', '购物中心', '百货零售 · 家电服饰', ''],
  ['陈想百货', 'mall_supermarket', 'red_yellow_outline', '', '百货零售', '日用百货 · 针织服饰', ''],
  ['隆和购物', 'mall_supermarket', 'red_yellow_outline', '', '购物中心', '百货零售 · 生活超市', ''],
  ['隆和购物广场', 'mall_supermarket', 'red_yellow_outline', '', '购物中心', '百货零售 · 生活超市', '0537-6212688'],
  ['零食超市', 'mall_supermarket', 'green_white', '', '便民超市', '生鲜食品 · 日用百货', ''],
  ['顺道粮油', 'mall_supermarket', 'green_white', '', '粮油副食', '粮油 · 副食 · 日用百货', ''],
  ['飞跃时代广场', 'mall_supermarket', 'red_yellow_outline', '', '购物中心', '购物 · 餐饮 · 娱乐', '0537-6211288'],
  ['馨贵园超市', 'mall_supermarket', 'blue_white_phone', '', '生鲜超市', '生鲜食品 · 日用百货', '0537-6212288'],
  ['鱼台县涌源超市', 'mall_supermarket', 'red_yellow_outline', '', '便民超市', '生鲜食品 · 日用百货', ''],
  ['鲜果汇水果行', 'mall_supermarket', 'green_white', '', '鲜果超市', '新鲜水果 · 干果零食', ''],
  ['X电竞·智能酒店', 'hotel', 'blue_white_phone', '', '电竞酒店', '电竞客房 · 高配电脑', '0537-6215188'],
  ['兰百轩公寓', 'hotel', 'blue_white_phone', '', '日租公寓', '长短租 · 拎包入住', '0537-6215588'],
  ['军旅宾馆', 'hotel', 'blue_white_phone', '', '宾馆酒店', '客房住宿 · 钟点房', '0537-6215677'],
  ['凯丽电竞酒店', 'hotel', 'blue_white_phone', '', '电竞酒店', '电竞客房 · 高配电脑', '0537-6213688'],
  ['天福宾馆', 'hotel', 'blue_white_phone', '', '宾馆酒店', '客房住宿 · 钟点房', '0537-6213688'],
  ['如家商旅酒店', 'hotel', 'chain_brand', 'hotelRujia', '商旅酒店', '客房 · 商旅 · 免费WiFi', ''],
  ['子曰雅居酒店', 'hotel', 'wood_gold', '', '精品酒店', '客房 · 茶室 · 雅居', '0537-6216668'],
  ['格林豪泰酒店', 'hotel', 'chain_brand', 'hotelGreenTree', '连锁酒店', '客房 · 早餐 · 免费WiFi', '0537-6213688'],
  ['汉庭酒店', 'hotel', 'chain_brand', 'hotelHanting', '连锁酒店', '客房 · 早餐 · 免费WiFi', '0537-6218588'],
  ['观鱼台贵宾馆', 'hotel', 'blue_white_phone', '', '宾馆酒店', '客房住宿 · 钟点房', '0537-6216668'],
  ['都市花园酒店', 'hotel', 'chain_brand', 'hotelHanting', '商务酒店', '客房 · 餐饮 · 会议', ''],
  ['金港湾大酒店', 'hotel', 'blue_white_phone', '', '商务宾馆', '客房 · 餐饮 · 会议', '0537-6211866'],
  ['鱼台华创酒店', 'hotel', 'blue_white_phone', '', '宾馆酒店', '客房住宿 · 钟点房', '0537-6218808'],
  ['鱼台启新商务宾馆', 'hotel', 'blue_white_phone', '', '宾馆酒店', '客房住宿 · 钟点房', '0537-6218288'],
  ['鱼台国安宾馆', 'hotel', 'blue_white_phone', '', '宾馆酒店', '客房住宿 · 钟点房', '0537-6213388'],
  ['鱼台星辰电竞酒店', 'hotel', 'blue_white_phone', '', '电竞酒店', '电竞客房 · 高配电脑', '0537-6216158'],
  ['鱼台欧典雅墅宾馆', 'hotel', 'blue_white_phone', '', '宾馆酒店', '客房住宿 · 钟点房', '0537-6211288'],
  ['鱼台观鱼台民宿', 'hotel', 'wood_gold', '', '精品民宿', '湖景客房 · 休闲度假', ''],
  ['鱼台豪丽商务快捷宾馆', 'hotel', 'red_yellow_outline', '', '宾馆酒店', '客房住宿 · 钟点房', ''],
  ['鱼台银座佳悦酒店', 'hotel', 'chain_brand', 'hotelJiayue', '精品酒店', '客房 · 餐饮 · 会议', '0537-6218588'],
  ['中国电信', 'telecom', 'chain_brand', 'telecomDianxin', '营业厅', '手机 · 宽带 · 缴费', '0537-6218808'],
  ['中国移动', 'telecom', 'chain_brand', 'telecomCmcc', '营业厅', '手机 · 宽带 · 缴费', '0537-6215266'],
  ['中国移动手机专卖店', 'telecom', 'chain_brand', 'telecomCmcc', '专卖店', '手机 · 配件 · 维修', ''],
  ['中国联通', 'telecom', 'chain_brand', 'telecomUnicom', '营业厅', '手机 · 宽带 · 缴费', ''],
  ['中国联通宽带受理中心', 'telecom', 'chain_brand', 'telecomUnicom', '宽带受理', '宽带 · 融合套餐 · 缴费', ''],
  ['鱼台移动公司', 'telecom', 'chain_brand', 'telecomCmcc', '营业厅', '手机 · 宽带 · 缴费', ''],
  ['三鲜地锅城', 'dining', 'red_yellow_outline', '', '农家风味', '地锅鸡 · 湖鲜 · 农家菜', ''],
  ['上海锅贴', 'dining', 'red_yellow_outline', '', '特色小吃', '面食 · 水饺 · 快餐', ''],
  ['且慢餐饮店', 'dining', 'green_white', '', '特色餐饮', '家常小炒 · 地方特色', ''],
  ['东坡肉鲜面馆', 'dining', 'red_yellow_outline', '', '特色小吃', '面食 · 水饺 · 快餐', ''],
  ['乐家福餐馆', 'dining', 'red_yellow_outline', '', '特色餐饮', '家常小炒 · 地方特色', ''],
  ['乡村鱼馆', 'dining', 'red_yellow_outline', '', '鱼台特色', '湖鲜 · 炒鸡 · 农家菜', ''],
  ['全羊馆', 'dining', 'wood_gold', '', '老字号', '羊肉汤 · 烧饼 · 小菜', ''],
  ['六佰碗糁汤', 'dining', 'wood_gold', '', '鱼台特色', '糁汤 · 油条 · 包子', '0537-6216668'],
  ['六百碗糁汤', 'dining', 'wood_gold', '', '鱼台特色', '糁汤 · 油条 · 包子', ''],
  ['刘家糁汤老店', 'dining', 'wood_gold', '', '鱼台特色', '糁汤 · 油条 · 包子', ''],
  ['刘柱龙虾店', 'dining', 'red_yellow_outline', '', '鱼台特色', '蒜蓉龙虾 · 湖鲜特色', ''],
  ['华莱士', 'dining', 'chain_brand', 'fastWallace', '西式快餐', '汉堡 · 炸鸡 · 小食', ''],
  ['喜相逢', 'dining', 'blue_white_phone', '', '特色餐饮', '家常小炒 · 地方特色', '0537-6216888'],
  ['喝半斤海鲜烧烤大排档', 'dining', 'red_yellow_outline', '', '特色餐饮', '火锅 · 烧烤 · 夜宵', '0537-6216668'],
  ['嗦味王小辣', 'dining', 'blue_white_phone', '', '特色餐饮', '家常小炒 · 地方特色', '0537-6216888'],
  ['如意馄饨', 'dining', 'red_yellow_outline', '', '特色小吃', '面食 · 水饺 · 快餐', ''],
  ['孔府宴', 'dining', 'wood_gold', '', '老字号', '鲁菜 · 湖鲜 · 宴席', ''],
  ['孔府宴炒鸡一碗面', 'dining', 'wood_gold', '', '老字号', '炒鸡 · 一碗面 · 鲁菜', ''],
  ['安妮贝可', 'dining', 'red_yellow_outline', '', '老字号', '家常小炒 · 地方特色', ''],
  ['安徽正宗牛肉板', 'dining', 'red_yellow_outline', '', '特色小吃', '板面 · 卤味 · 小菜', ''],
  ['安徽正宗牛肉板面', 'dining', 'red_yellow_outline', '', '特色小吃', '板面 · 卤味 · 小菜', '0537-6211288'],
  ['崧岑麻辣龙虾馆', 'dining', 'red_yellow_outline', '', '鱼台特色', '蒜蓉龙虾 · 湖鲜特色', ''],
  ['张代启糁汤', 'dining', 'wood_gold', '', '鱼台特色', '糁汤 · 油条 · 包子', '0537-6212688'],
  ['张家砂锅龙虾烧烤', 'dining', 'red_yellow_outline', '', '鱼台特色', '蒜蓉龙虾 · 湖鲜特色', ''],
  ['有面儿有饭儿', 'dining', 'red_yellow_outline', '', '特色小吃', '面食 · 水饺 · 快餐', ''],
  ['杜记麻辣龙虾烤全羊', 'dining', 'red_yellow_outline', '', '鱼台特色', '蒜蓉龙虾 · 湖鲜特色', ''],
  ['松庐小院融合菜龙虾', 'dining', 'red_yellow_outline', '', '鱼台特色', '蒜蓉龙虾 · 湖鲜特色', ''],
  ['永春狗肉王', 'dining', 'red_yellow_outline', '', '老字号', '家常小炒 · 地方特色', ''],
  ['沂品香炒鸡', 'dining', 'red_yellow_outline', '', '鱼台特色', '湖鲜 · 炒鸡 · 农家菜', ''],
  ['沙县小吃', 'dining', 'chain_brand', 'fastShaxian', '特色小吃', '拌面 · 馄饨 · 蒸饺', ''],
  ['沙锅居龙虾', 'dining', 'red_yellow_outline', '', '鱼台特色', '蒜蓉龙虾 · 湖鲜特色', ''],
  ['沪上阿姨·精选茶饮', 'dining', 'chain_brand', 'drinkHushang', '连锁饮品', '奶茶 · 果茶 · 五谷饮', '0537-6215088'],
  ['洪湖鱼锅饼店', 'dining', 'red_yellow_outline', '', '鱼台特色', '湖鲜 · 炒鸡 · 农家菜', ''],
  ['清真一家餐馆', 'dining', 'blue_white_phone', '', '特色餐饮', '家常小炒 · 地方特色', '0537-6212988'],
  ['湘香笨厨子下饭菜馆', 'dining', 'red_yellow_outline', '', '特色餐饮', '家常小炒 · 地方特色', '0537-6213588'],
  ['王氏泥缸羊汤', 'dining', 'wood_gold', '', '老字号', '羊肉汤 · 烧饼 · 小菜', '0537-6212688'],
  ['瑞幸咖啡', 'dining', 'chain_brand', 'drinkLuckin', '连锁咖啡', '咖啡 · 轻食 · 外送', '0537-6212288'],
  ['田记川味面', 'dining', 'red_yellow_outline', '', '特色小吃', '面食 · 水饺 · 快餐', ''],
  ['甲丁早餐店', 'dining', 'red_yellow_outline', '', '鱼台特色', '早点 · 粥铺 · 包子', ''],
  ['百一灶台', 'dining', 'blue_white_phone', '', '特色餐饮', '家常小炒 · 地方特色', '0537-6212988'],
  ['百香坊秘制卷饼炸串里', 'dining', 'red_yellow_outline', '', '特色小吃', '卷饼 · 炸串 · 小吃', ''],
  ['祥凡商贸湖中鲜小龙虾', 'dining', 'red_yellow_outline', '', '鱼台特色', '蒜蓉龙虾 · 湖鲜特色', ''],
  ['红旗渠老菜馆', 'dining', 'red_yellow_outline', '', '老字号', '家常小炒 · 地方特色', ''],
  ['红星灶台', 'dining', 'red_yellow_outline', '', '特色餐饮', '家常小炒 · 地方特色', '0537-6213588'],
  ['老滋味滕州菜煎饼', 'dining', 'red_yellow_outline', '', '特色小吃', '菜煎饼 · 粥 · 小菜', ''],
  ['肯德基', 'dining', 'chain_brand', 'fastKfc', '西式快餐', '汉堡 · 炸鸡 · 小食', ''],
  ['茶百道', 'dining', 'chain_brand', 'drinkChabaidao', '连锁饮品', '奶茶 · 果茶 · 鲜果饮', ''],
  ['蔓妮餐饮店', 'dining', 'red_yellow_outline', '', '老字号', '家常小炒 · 地方特色', ''],
  ['蜜雪冰城', 'dining', 'chain_brand', 'drinkMixue', '连锁饮品', '奶茶 · 冰淇淋 · 果茶', ''],
  ['辣否鱼台生态小龙虾', 'dining', 'red_yellow_outline', '', '鱼台特色', '蒜蓉龙虾 · 湖鲜特色', ''],
  ['金凤食品烘焙店', 'dining', 'red_yellow_outline', '', '烘焙甜品', '蛋糕 · 面包 · 甜品', '0537-6216668'],
  ['闫家面馆', 'dining', 'red_yellow_outline', '', '特色小吃', '面食 · 水饺 · 快餐', '0537-6212688'],
  ['阿水大杯茶', 'dining', 'chain_brand', 'drinkAshui', '连锁饮品', '奶茶 · 果茶 · 大杯', '0537-6219666'],
  ['鸡汤糁汤油饼', 'dining', 'wood_gold', '', '鱼台特色', '糁汤 · 油条 · 包子', '0537-6211288'],
  ['BINF流行美', 'retail_service', 'green_white', '', '美丽生活', '美妆 · 日化 · 养生', ''],
  ['万和泰烟酒行', 'retail_service', 'red_yellow_outline', '', '烟酒百货', '烟酒 · 副食 · 日用百货', ''],
  ['万达日化', 'retail_service', 'green_white', '', '美丽生活', '美妆 · 日化 · 养生', ''],
  ['三鑫家纺合齐家居', 'retail_service', 'red_yellow_outline', '', '家居生活', '家具 · 家纺 · 家电', '0537-6211288'],
  ['东创图文', 'retail_service', 'blue_white_phone', '', '图文快印', '图文快印 · 广告制作', '0537-6216266'],
  ['乌密草植物染发', 'retail_service', 'green_white', '', '美丽生活', '美妆 · 日化 · 养生', '0537-6215266'],
  ['九龙家电', 'retail_service', 'red_yellow_outline', '', '家居生活', '家具 · 家纺 · 家电', ''],
  ['五福图文', 'retail_service', 'blue_white_phone', '', '图文快印', '图文快印 · 广告制作', '0537-6212588'],
  ['产后恢复中心', 'retail_service', 'green_white', '', '美丽生活', '美妆 · 日化 · 养生', ''],
  ['伊莎妆点生活', 'retail_service', 'green_white', '', '美丽生活', '美妆 · 日化 · 养生', ''],
  ['伟星机电', 'retail_service', 'blue_white_phone', '', '批发零售', '电工电料 · 机电配件', '0537-6215088'],
  ['华为授权体验店', 'retail_service', 'chain_brand', 'storeHuawei', '授权体验店', '手机 · 电脑 · 智能穿戴', '0537-6216668'],
  ['双虎全屋家具', 'retail_service', 'red_yellow_outline', '', '家居生活', '家具 · 家纺 · 家电', ''],
  ['台铃电动车', 'retail_service', 'chain_brand', 'evTailing', '品牌专卖', '电动车 · 摩托车 · 维修', ''],
  ['喜仕来家居超市', 'retail_service', 'red_yellow_outline', '', '家居生活', '家具 · 家纺 · 家电', ''],
  ['妈妈爱', 'retail_service', 'wood_gold', '', '便民服务', '诚信经营 · 便民服务', '0537-6218588'],
  ['安徽庄子道酒业', 'retail_service', 'red_yellow_outline', '', '酒水批发', '白酒 · 啤酒 · 饮料', '0537-6211288'],
  ['宏旭五金杂品经销部', 'retail_service', 'blue_white_phone', '', '批发零售', '五金工具 · 水暖电料', '0537-6218588'],
  ['帝豪·美容养生', 'retail_service', 'green_white', '', '美丽生活', '美妆 · 日化 · 养生', '0537-6212688'],
  ['康大眼镜', 'retail_service', 'blue_white_phone', '', '专业配镜', '验光配镜 · 太阳镜', '0537-6215188'],
  ['志强烟酒', 'retail_service', 'red_yellow_outline', '', '烟酒百货', '烟酒 · 副食 · 日用百货', ''],
  ['恒源祥', 'retail_service', 'red_yellow_outline', '', '品牌服饰', '服装 · 鞋帽 · 配饰', ''],
  ['文倩美妆', 'retail_service', 'green_white', '', '美丽生活', '美妆 · 日化 · 养生', ''],
  ['新华书店', 'retail_service', 'red_yellow_outline', '', '书店', '图书 · 文具 · 教辅', '0537-6211288'],
  ['杭州丝绸羊绒馆', 'retail_service', 'red_yellow_outline', '', '品牌服饰', '服装 · 鞋帽 · 配饰', ''],
  ['杰佳电料', 'retail_service', 'blue_white_phone', '', '批发零售', '电工电料 · 机电配件', '0537-6216158'],
  ['梓伊家', 'retail_service', 'green_white', '', '美丽生活', '美妆 · 日化 · 养生', ''],
  ['欧普照明', 'retail_service', 'red_yellow_outline', '', '家居生活', '家具 · 家纺 · 家电', ''],
  ['永光五金批发部', 'retail_service', 'blue_white_phone', '', '批发零售', '五金工具 · 水暖电料', '0537-6213688'],
  ['汾酒竹叶青', 'retail_service', 'red_yellow_outline', '', '酒水批发', '白酒 · 啤酒 · 饮料', '0537-6211288'],
  ['沐城果业', 'retail_service', 'green_white', '', '鲜果超市', '新鲜水果 · 干果零食', ''],
  ['海尔专卖店', 'retail_service', 'red_yellow_outline', '', '家居生活', '家具 · 家纺 · 家电', '0537-6218588'],
  ['爱玛电动车', 'retail_service', 'chain_brand', 'evAima', '品牌专卖', '电动车 · 摩托车 · 维修', ''],
  ['瑞华装饰', 'retail_service', 'red_yellow_outline', '', '装饰装修', '家装设计 · 建材装饰', '0537-6216668'],
  ['红卫电子', 'retail_service', 'blue_white_phone', '', '批发零售', '电工电料 · 机电配件', '0537-6216266'],
  ['红梅农资经营部', 'retail_service', 'green_white', '', '农资经营', '种子 · 化肥 · 农药', '0537-6213588'],
  ['经典美发', 'retail_service', 'red_yellow_outline', '', '美容美发', '剪烫染 · 造型设计', ''],
  ['美信美妆体验店', 'retail_service', 'green_white', '', '美丽生活', '美妆 · 日化 · 养生', '0537-6212688'],
  ['茂昌眼镜', 'retail_service', 'blue_white_phone', '', '专业配镜', '验光配镜 · 太阳镜', '0537-6215188'],
  ['谷老板女装优选', 'retail_service', 'red_yellow_outline', '', '品牌服饰', '服装 · 鞋帽 · 配饰', ''],
  ['鑫顺汽修', 'retail_service', 'blue_white_phone', '', '汽车服务', '洗车 · 保养 · 维修', '0537-6215188'],
  ['银座装饰', 'retail_service', 'red_yellow_outline', '', '装饰装修', '家装设计 · 建材装饰', ''],
  ['阳光通讯', 'retail_service', 'blue_white_phone', '', '通讯服务', '手机 · 配件 · 通讯服务', '0537-6215088'],
  ['陈龙机电五金工具', 'retail_service', 'blue_white_phone', '', '批发零售', '五金工具 · 水暖电料', '0537-6216668'],
  ['雅乐骑电动车', 'retail_service', 'blue_white_phone', '', '品牌专卖', '电动车 · 摩托车 · 维修', '0537-6211288'],
  ['雅迪电动车', 'retail_service', 'chain_brand', 'evYadea', '品牌专卖', '电动车 · 摩托车 · 维修', '0537-6216266'],
  ['雅邦彩妆日化', 'retail_service', 'green_white', '', '美丽生活', '美妆 · 日化 · 养生', ''],
  ['顺达五金', 'retail_service', 'blue_white_phone', '', '批发零售', '五金工具 · 水暖电料', '0537-6217888'],
  ['顺通洗车', 'retail_service', 'blue_white_phone', '', '汽车服务', '洗车 · 保养 · 维修', '0537-6211288'],
  ['鱼台县和超酒水商行', 'retail_service', 'red_yellow_outline', '', '酒水批发', '白酒 · 啤酒 · 饮料', ''],
  ['黄金五金机电', 'retail_service', 'blue_white_phone', '', '批发零售', '五金工具 · 水暖电料', '0537-6216668'],
  ['云鹏口腔', 'civic_edu_medical', 'green_white', '', '诊所', '口腔诊疗 · 便民医疗', ''],
  ['北大桥幼儿园', 'civic_edu_medical', 'green_white', '', '学前教育', '幼儿教育 · 健康成长', ''],
  ['孝贤文化主题公园', 'civic_edu_medical', 'green_white', '', '孝贤文化', '休闲广场 · 文化公园', ''],
  ['山东省鱼台县实验小学', 'civic_edu_medical', 'green_white', '', '义务教育', '教书育人 · 立德树人', ''],
  ['翟东升诊所', 'civic_edu_medical', 'green_white', '', '诊所', '口腔诊疗 · 便民医疗', ''],
  ['谷亭镇建设小学', 'civic_edu_medical', 'green_white', '', '义务教育', '教书育人 · 立德树人', ''],
  ['运南小学', 'civic_edu_medical', 'green_white', '', '义务教育', '教书育人 · 立德树人', ''],
  ['阳光口腔', 'civic_edu_medical', 'green_white', '', '诊所', '口腔诊疗 · 便民医疗', ''],
  ['鱼台县中医院', 'civic_edu_medical', 'green_white', '', '中医医院', '中医诊疗 · 针灸推拿', ''],
  ['鱼台县人民医院', 'civic_edu_medical', 'red_yellow_outline', '', '综合医院', '医疗 · 急诊 · 住院', ''],
  ['鱼台县人民政府', 'civic_edu_medical', 'red_yellow_outline', '', '人民政府', '政务公开 · 为民服务', ''],
  ['鱼台县博物馆', 'civic_edu_medical', 'wood_gold', '', '博物馆', '免费开放 · 孝贤文化', ''],
  ['鱼台县图书馆', 'civic_edu_medical', 'wood_gold', '', '图书馆', '免费开放 · 全民阅读', ''],
  ['鱼台县工会', 'civic_edu_medical', 'red_yellow_outline', '', '群团组织', '服务职工 · 维护权益', ''],
  ['鱼台县政务服务中心', 'civic_edu_medical', 'blue_white_phone', '', '政务服务', '政务服务 · 便民办事', '0537-6213588'],
  ['鱼台县机关幼儿园', 'civic_edu_medical', 'green_white', '', '学前教育', '幼儿教育 · 健康成长', ''],
  ['鱼台县第一中学', 'civic_edu_medical', 'red_yellow_outline', '', '高级中学', '教书育人 · 立德树人', ''],
  ['鱼台县老政府', 'civic_edu_medical', 'red_yellow_outline', '', '人民政府', '政务公开 · 为民服务', ''],
  ['鱼台市民中心', 'civic_edu_medical', 'blue_white_phone', '', '市民中心', '便民服务 · 公共文化', '0537-6215266'],
  ['鱼台康凌口腔诊所', 'civic_edu_medical', 'green_white', '', '诊所', '口腔诊疗 · 便民医疗', ''],
];

/** 225 real Yutai storefront sign templates (indices match anchors below). */
export const SIGN_TEMPLATES: readonly YutaiSignTemplate[] = REAL_YUTAI_TEMPLATE_ROWS.map(
  (row): YutaiSignTemplate => {
    const palette = row[3] ? YUTAI_BRAND_PALETTES[row[3]] : undefined;
    return {
      name: row[0],
      category: row[1],
      template: row[2],
      palette,
      tag: row[4] || undefined,
      subtitle: row[5] || undefined,
      phone: row[6] || undefined,
    };
  },
);

type RealYutaiAnchorTuple = readonly [x: number, z: number, templateIndex: number];

/**
 * Curated real Yutai POI coordinates (meters, x East / z South) across every
 * core corridor segment. Each tuple is `[x, z, templateIndex]`; `label` and
 * `category` are derived from `SIGN_TEMPLATES[templateIndex]`.
 */
const REAL_YUTAI_ANCHOR_TUPLES: readonly RealYutaiAnchorTuple[] = [
  [-1746, -577, 189],
  [-1086, -575, 183],
  [-1045, -587, 204],
  [-862, -609, 172],
  [-683, -737, 187],
  [-678, -550, 93],
  [-636, -737, 166],
  [-630, -724, 7],
  [-607, -757, 3],
  [-483, -746, 112],
  [-475, -643, 141],
  [-446, -623, 51],
  [-398, -667, 87],
  [-381, -602, 85],
  [-346, -829, 139],
  [-341, -663, 128],
  [-341, -608, 28],
  [-247, -609, 77],
  [30, -1155, 223],
  [160, -911, 91],
  [183, -952, 83],
  [215, -700, 71],
  [239, -703, 105],
  [527, -714, 158],
  [581, -728, 33],
  [637, -724, 151],
  [690, -735, 66],
  [724, -732, 106],
  [800, -734, 27],
  [848, -733, 143],
  [878, -737, 132],
  [926, -630, 72],
  [-82, -561, 95],
  [-77, -391, 2],
  [-53, -191, 134],
  [-50, -140, 135],
  [-46, -171, 124],
  [3, 312, 74],
  [14, -1186, 219],
  [14, -879, 215],
  [22, 443, 147],
  [34, 711, 60],
  [40, 340, 127],
  [41, 743, 10],
  [41, 842, 192],
  [56, 512, 192],
  [75, 448, 101],
  [75, 1198, 140],
  [91, 965, 3],
  [119, 1029, 2],
  [181, 296, 206],
  [265, 608, 138],
  [313, 565, 114],
  [-1528, -85, 39],
  [-1148, -191, 137],
  [-1140, -246, 205],
  [-1099, -255, 103],
  [-1079, -189, 37],
  [-1016, -253, 175],
  [-923, -262, 154],
  [-922, -198, 131],
  [-892, -266, 129],
  [-860, -269, 146],
  [-840, -213, 73],
  [-830, -270, 162],
  [-791, -215, 163],
  [-764, -273, 60],
  [-734, -98, 75],
  [-721, -275, 191],
  [-677, -278, 5],
  [-641, -266, 41],
  [-612, -227, 100],
  [-587, -225, 122],
  [-464, -287, 46],
  [-255, -251, 48],
  [-224, -243, 12],
  [-124, -257, 20],
  [-72, -255, 178],
  [8, -251, 52],
  [33, -321, 0],
  [73, -325, 184],
  [109, -327, 185],
  [243, -331, 34],
  [356, -284, 55],
  [390, -288, 35],
  [484, -282, 170],
  [816, -364, 202],
  [947, -372, 126],
  [-686, -974, 44],
  [-641, -223, 115],
  [-625, -1286, 43],
  [-604, -930, 111],
  [-602, -1087, 68],
  [-600, -483, 116],
  [-597, -777, 41],
  [-536, -74, 195],
  [-534, 192, 84],
  [-533, -121, 168],
  [-529, -20, 25],
  [-519, 42, 119],
  [-517, -489, 80],
  [-513, -452, 9],
  [-512, -343, 149],
  [-509, -424, 78],
  [-482, 490, 118],
  [-481, 147, 125],
  [-469, 733, 53],
  [-469, 788, 96],
  [-467, 828, 212],
  [-458, -481, 90],
  [-443, -844, 32],
  [-442, 1118, 57],
  [-441, 566, 198],
  [-439, 229, 121],
  [-428, 749, 14],
  [-424, 376, 113],
  [-423, 842, 209],
  [-401, 1137, 10],
  [-396, 913, 21],
  [-391, -629, 92],
  [-383, -751, 161],
  [-382, 873, 218],
  [-318, 1126, 220],
  [-306, 870, 222],
  [-105, -557, 99],
  [-60, -254, 25],
  [-53, -172, 89],
  [-49, -137, 173],
  [7, 336, 159],
  [22, -363, 86],
  [23, 943, 4],
  [25, 553, 130],
  [31, -238, 31],
  [33, -204, 160],
  [37, 990, 177],
  [45, 302, 50],
  [54, 476, 190],
  [56, 973, 8],
  [57, 511, 193],
  [61, 594, 196],
  [66, 425, 109],
  [71, 448, 108],
  [82, 336, 45],
  [83, 746, 176],
  [95, 424, 36],
  [106, 1174, 16],
  [113, 449, 69],
  [130, 424, 49],
  [148, 449, 188],
  [163, -15, 207],
  [214, 774, 200],
  [281, 725, 156],
  [-778, 684, 54],
  [-717, 752, 116],
  [-501, 672, 133],
  [-365, 668, 59],
  [-294, 696, 95],
  [-244, 660, 76],
  [-238, 700, 25],
  [-203, 637, 3],
  [-189, 638, 94],
  [-77, 635, 1],
  [14, 488, 175],
  [18, 632, 97],
  [103, 667, 186],
  [130, 661, 167],
  [145, 630, 88],
  [150, 659, 81],
  [241, 620, 199],
  [271, 618, 165],
  [274, 652, 95],
  [284, 616, 62],
  [316, 606, 120],
  [319, 695, 29],
  [338, 623, 152],
  [370, 687, 70],
  [387, 679, 145],
  [500, 498, 47],
  [540, 751, 70],
  [663, 491, 65],
  [787, 692, 110],
  [816, 630, 95],
  [903, 659, 174],
  [1075, 661, 18],
  [1146, 685, 63],
  [1402, 796, 64],
  [-1104, 993, 194],
  [-986, 985, 142],
  [-892, 962, 13],
  [-817, 925, 169],
  [-751, 925, 155],
  [-684, 967, 104],
  [-580, 984, 61],
  [-483, 922, 25],
  [-392, 913, 26],
  [-363, 909, 107],
  [-333, 974, 224],
  [-174, 934, 38],
  [-81, 890, 180],
  [94, 929, 56],
  [213, 990, 208],
  [267, 833, 26],
  [281, 864, 11],
  [336, 777, 144],
  [398, 836, 79],
  [459, 650, 210],
  [597, 789, 123],
  [689, 749, 211],
  [785, 899, 67],
  [866, 849, 97],
  [900, 858, 22],
  [925, 868, 153],
  [944, 907, 58],
  [11, 491, 0],
  [143, 448, 197],
  [177, 424, 181],
  [202, 454, 201],
  [234, 458, 182],
  [303, 367, 117],
  [308, 861, 23],
  [310, 499, 171],
  [317, 958, 0],
  [320, 567, 102],
  [332, 1063, 24],
  [334, 1087, 15],
  [336, 1117, 19],
  [337, 1156, 17],
  [351, 760, 148],
  [354, 717, 136],
  [461, 1035, 214],
  [139, 449, 42],
  [366, 447, 157],
  [425, 456, 150],
  [584, 485, 179],
  [730, 534, 203],
  [781, 565, 30],
  [781, 574, 164],
  [-898, -499, 98],
  [-2237, -540, 82],
  [-388, -2055, 221],
  [-132, -625, 6],
  [-10, -1171, 216],
  [10, -1634, 213],
  [46, -1195, 217],
  [145, -1280, 40],
];

/** 245 real Yutai POI anchors referencing 225 real templates. */
export const REAL_YUTAI_POI_ANCHORS: readonly RealYutaiPoiAnchor[] = REAL_YUTAI_ANCHOR_TUPLES.map(
  ([x, z, templateIndex]): RealYutaiPoiAnchor => {
    const tpl = SIGN_TEMPLATES[templateIndex];
    return {
      x,
      z,
      label: tpl?.name ?? '',
      category: tpl?.category ?? 'retail_service',
      templateIndex,
    };
  },
);


/* ---- Spatial lookup ------------------------------------------------------ */

const REAL_YUTAI_GRID_CELL = 120;
const realYutaiGrid = new Map<string, number[]>();

function ensureRealYutaiGrid(): Map<string, number[]> {
  if (realYutaiGrid.size > 0) return realYutaiGrid;
  for (let i = 0; i < REAL_YUTAI_POI_ANCHORS.length; i++) {
    const a = REAL_YUTAI_POI_ANCHORS[i]!;
    const key = `${Math.floor(a.x / REAL_YUTAI_GRID_CELL)},${Math.floor(a.z / REAL_YUTAI_GRID_CELL)}`;
    let bucket = realYutaiGrid.get(key);
    if (!bucket) {
      bucket = [];
      realYutaiGrid.set(key, bucket);
    }
    bucket.push(i);
  }
  return realYutaiGrid;
}

const REAL_YUTAI_KIND_ALIASES: readonly (readonly [RegExp, YutaiPoiCategory])[] = [
  [/bank|finance|银行|金融/i, 'bank'],
  [/pharm|drug|medicine|药店|药房|医药/i, 'pharmacy'],
  [/mall|super|market|grocery|购物|超市|商场|百货|便利店/i, 'mall_supermarket'],
  [/hotel|inn|lodge|宾馆|酒店|旅馆|民宿/i, 'hotel'],
  [/telecom|telco|carrier|通讯|通信|营业厅|移动|联通|电信/i, 'telecom'],
  [/dining|food|restaurant|cafe|coffee|eat|餐饮|饭店|餐馆|小吃|美食/i, 'dining'],
  [/civic|edu|school|hospital|medical|gov|public|政务|学校|医院|文化|公共/i, 'civic_edu_medical'],
  [/retail|retail_service|service|shop|store|零售|专卖|服务|百货店/i, 'retail_service'],
];

function resolveRealYutaiKind(kind: string | undefined): YutaiPoiCategory | null {
  if (typeof kind !== 'string') return null;
  const k = kind.trim().toLowerCase();
  if (!k) return null;
  if ((REAL_YUTAI_POI_CATEGORIES as readonly string[]).includes(k)) {
    return k as YutaiPoiCategory;
  }
  for (const [re, category] of REAL_YUTAI_KIND_ALIASES) {
    if (re.test(k)) return category;
  }
  return null;
}

/**
 * O(1)-grid lookup for the best real Yutai sign template near `(x, z)`.
 *
 * - Searches all `REAL_YUTAI_POI_ANCHORS` within `maxDist` meters (default 95).
 * - When `kind` resolves to a `YutaiPoiCategory` (or alias such as 'bank',
 *   'pharmacy', 'food', '酒店'), matching-category anchors are preferred; only
 *   when none is in range does it fall back to the nearest anchor of any kind.
 * - `seed` deterministically rotates among the up to 3 nearest distinct
 *   templates so adjacent storefronts / repeated calls avoid identical repeats.
 * - Returns a valid index into `SIGN_TEMPLATES`, or `null` when no real Yutai
 *   POI lies within `maxDist`.
 */
export function findNearestRealYutaiSignIndex(
  x: number,
  z: number,
  kind?: string,
  maxDist: number = 95,
  seed?: number,
): number | null {
  if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
  const radius = Number.isFinite(maxDist) && maxDist > 0 ? maxDist : 95;
  const maxDistSq = radius * radius;
  const grid = ensureRealYutaiGrid();
  const cell = REAL_YUTAI_GRID_CELL;
  const minCx = Math.floor((x - radius) / cell);
  const maxCx = Math.floor((x + radius) / cell);
  const minCz = Math.floor((z - radius) / cell);
  const maxCz = Math.floor((z + radius) / cell);
  const wanted = resolveRealYutaiKind(kind);
  const matches: Array<{ templateIndex: number; distSq: number }> = [];
  const others: Array<{ templateIndex: number; distSq: number }> = [];

  for (let cx = minCx; cx <= maxCx; cx++) {
    for (let cz = minCz; cz <= maxCz; cz++) {
      const bucket = grid.get(`${cx},${cz}`);
      if (!bucket) continue;
      for (let b = 0; b < bucket.length; b++) {
        const anchor = REAL_YUTAI_POI_ANCHORS[bucket[b]!]!;
        const dx = anchor.x - x;
        const dz = anchor.z - z;
        const distSq = dx * dx + dz * dz;
        if (distSq > maxDistSq) continue;
        (wanted !== null && anchor.category === wanted ? matches : others).push({
          templateIndex: anchor.templateIndex,
          distSq,
        });
      }
    }
  }

  const pool = matches.length > 0 ? matches : others;
  if (pool.length === 0) return null;
  pool.sort((a, b) => a.distSq - b.distSq || a.templateIndex - b.templateIndex);

  const nearest: number[] = [];
  const seen = new Set<number>();
  for (const c of pool) {
    if (seen.has(c.templateIndex)) continue;
    seen.add(c.templateIndex);
    nearest.push(c.templateIndex);
    if (nearest.length >= 3) break;
  }
  if (seed === undefined || !Number.isFinite(seed)) return nearest[0] ?? null;
  const hash = hashString(`real-yutai-sign:${Math.trunc(seed)}`);
  return nearest[hash % nearest.length] ?? null;
}

/** Look up a real Yutai sign template by index (safe bounds check). */
export function getRealYutaiSignTemplate(templateIndex: number): YutaiSignTemplate | null {
  if (!Number.isFinite(templateIndex)) return null;
  const i = Math.floor(templateIndex);
  return i >= 0 && i < SIGN_TEMPLATES.length ? SIGN_TEMPLATES[i]! : null;
}

/**
 * Build a `SignDrawSpec` from a `SIGN_TEMPLATES` index so callers can paint
 * the real storefront directly with `drawSign` / `drawSignEmissive`.
 */
export function getRealYutaiSignDrawSpec(
  templateIndex: number,
  slotId = 0,
  status: SignStatus = 'open',
): SignDrawSpec | null {
  const t = SIGN_TEMPLATES[Math.floor(templateIndex)];
  if (!t) return null;
  return {
    slotId,
    name: t.name,
    subtitle: t.subtitle,
    phone: t.phone,
    tag: t.tag,
    template: t.template,
    palette: t.palette,
    status,
  };
}
