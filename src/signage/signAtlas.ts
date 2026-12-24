/**
 * 2048×2048 storefront-sign texture atlas for Yutai county town (128 slots,
 * each 512×64 = 8:1 matching a 4.0 m × 0.5 m shop fascia).
 *
 * Wave 12 Campaign D — every painted shop slot is driven by the real Yutai
 * Baidu/OSM POI corpus (`SIGN_TEMPLATES` in signTemplates.ts): banks, chain
 * pharmacies, malls/supermarkets, hotels, telecom halls, authentic county
 * dining (全羊馆 / 六佰碗糁汤 / 龙虾馆), hardware & agri-supply shops, civic
 * hospitals / schools. No fabricated or generic fictional shop names remain.
 * The 225 real templates are mapped onto the 128-slot grid (100 open + 8
 * half-closed + 6 reserve + 8 vacancy + 6 hero rooftop boards); any template
 * not given a dedicated cell resolves deterministically to a painted real
 * Yutai slot of the same POI category via `getSlotForWorldPos(x, z, kind, seed)`.
 *
 * Layout strategy
 * ---------------
 *   slots   0..99   open real Yutai POI signs, category-interleaved
 *   slots 100..107  half-closed / rolling-shutter variants (real Yutai shops)
 *   slots 108..115  vacant / "旺铺招租" status boards (not shop names)
 *   slots 116..121  landmark & custom real-POI reserve (人民商场, 银座购物广场,
 *                   飞跃时代广场, 鱼台农商银行, 鱼台县人民医院, 鱼台县第一中学)
 *   slots 122..127  hero rooftop landmark boards (unchanged)
 *
 * Every slot reserves a 4 px gutter bleed ring inside its 512×64 cell: the
 * sign background is painted across the full cell while the UV rectangle
 * returned by `getSlotUV()` covers the inner 504×56 area. That keeps mipmap
 * downsampling from sampling a neighbouring slot's red/blue background.
 *
 * A companion 1024×1024 emissive atlas (`emissiveTexture`) is painted in
 * lockstep with the colour atlas using the exact same 4×32 slot grid, so the
 * normalized UVs returned by `getSlotUV()` apply to both textures unchanged.
 * Open shops glow as warm backlit acrylic lightboxes with LED border strips;
 * half-closed shops keep only a faint residual glow; vacant boards are
 * completely unlit. Every slot is guaranteed to hold a painted sign (blank
 * descriptors are replaced by an authentic fallback shop sign), so no UV
 * lookup can ever land on an unrendered pure-white cell.
 *
 * After the template pass, each colour cell gets a finishing pass of brushed
 * aluminum frame bevels, subtle 8 px corrugated color-steel (彩钢扣板)
 * pinstripes and top-edge rain weathering, while each open emissive cell gets
 * a warm backlit bloom plus crisp segmented LED border strips.
 *
 * The textures are marked `SRGBColorSpace`, `flipY = false` (so V coordinates
 * grow downwards, matching canvas pixels) and anisotropy is capped at
 * `Math.min(16, renderer.capabilities.getMaxAnisotropy())`.
 */

import {
  CanvasTexture,
  ClampToEdgeWrapping,
  LinearFilter,
  LinearMipmapLinearFilter,
  SRGBColorSpace,
} from 'three';

// Imported as raw text (vite/client types the `?raw` suffix) so the project
// tsconfig does not need `resolveJsonModule`.
import corpusRaw from '../../config/yutai_sign_corpus.json?raw';
import {
  DEFAULT_CHAIN_PALETTE,
  EMISSIVE_CHANNEL_CEILING,
  SIGN_FONT_FAMILY,
  SIGN_FONT_STACK,
  SIGN_TEMPLATES,
  drawSign,
  drawSignEmissive,
  findNearestRealYutaiSignIndex,
  getRealYutaiSignDrawSpec,
  getRealYutaiSignTemplate,
  hashString,
  pickLocalTemplate,
  type BrandPalette,
  type Canvas2D,
  type SignCell,
  type SignDrawSpec,
  type SignStatus,
  type SignTemplateId,
  type YutaiPoiCategory,
} from './signTemplates';

/* -------------------------------------------------------------------------- */
/* Atlas geometry                                                             */
/* -------------------------------------------------------------------------- */

export const SIGN_ATLAS_SIZE = 2048;
export const SIGN_SLOT_WIDTH = 512;
export const SIGN_SLOT_HEIGHT = 64;
export const SIGN_SLOT_COLS = 4;
export const SIGN_SLOT_ROWS = 32;
export const SIGN_SLOT_COUNT = SIGN_SLOT_COLS * SIGN_SLOT_ROWS; // 128
export const SIGN_SLOT_BLEED = 4;
export const SIGN_SLOT_VISIBLE_WIDTH = SIGN_SLOT_WIDTH - SIGN_SLOT_BLEED * 2; // 504
export const SIGN_SLOT_VISIBLE_HEIGHT = SIGN_SLOT_HEIGHT - SIGN_SLOT_BLEED * 2; // 56

/**
 * Emissive illumination atlas size. Uses the exact same 4×32 slot grid as the
 * 2048×2048 colour atlas (each slot 256×32 with 2 px bleed) so the normalized
 * UVs from `getSlotUV()` match both textures identically.
 */
export const SIGN_EMISSIVE_ATLAS_SIZE = 1024;
export const SIGN_EMISSIVE_SCALE = SIGN_EMISSIVE_ATLAS_SIZE / SIGN_ATLAS_SIZE; // 0.5

export const SIGN_SLOT_LAYOUT = {
  openStart: 0,
  openCount: 100,
  halfClosedStart: 100,
  halfClosedCount: 8,
  vacantStart: 108,
  vacantCount: 8,
  reserveStart: 116,
  reserveCount: 12,
} as const;

/* -------------------------------------------------------------------------- */
/* Hero 4-character rooftop landmark boards                                   */
/* -------------------------------------------------------------------------- */

/**
 * Dedicated ultra-clean 4-character rooftop landmark boards for the 220 m
 * aerial shots. They live in the tail of the landmark reserve (slots 122..127)
 * so every existing shop / fascia / half-closed / vacant / reserve slot UV
 * index stays untouched; `applyCustomInputs` skips these slots so runtime
 * real-POI overrides (which allocate from slot 116 upward) never clobber them.
 * Hardened: hero slots can never be written by custom inputs — explicit pins
 * to 122..127 are re-routed onto the 0..121 pool, and once that pool is full
 * any overflow custom entries are dropped instead of wrapping onto hero slots.
 */
export interface HeroRooftopSignBoard {
  readonly slotId: number;
  readonly name: string;
  readonly palette: BrandPalette;
}

export interface HeroRooftopSignTile {
  readonly slotId: number;
  readonly name: string;
  readonly palette: BrandPalette;
  readonly uv: SlotUV;
}

function heroPalette(
  label: string,
  bg: string,
  bg2: string,
  fg: string,
  accent: string,
  mode: string,
): BrandPalette {
  return { label, bg, bg2, fg, accent, mode };
}

/**
 * Six high-contrast aerial rooftop palettes (Wave 11): deep rich grounds
 * (crimson / royal blue / forest emerald / mahogany / garnet / deep navy)
 * paired with bright warm-gold / cream lettering and crisp gold / ivory trim.
 * Tuned for maximum luminance + chromatic contrast from 220 m aerial height:
 * fg↔bg contrast 9.1–13.4 : 1 (was 5.6–11.6 : 1, mean 8.62 → 10.31),
 * accent↔bg 7.2–11.7 : 1 (mean 7.56 → 8.73). The signTemplates hero pass caps
 * every emissive channel ≤ 232 (tameAcrylicLight / EMISSIVE_CHANNEL_CEILING),
 * so the brighter fg / accent never clips at dusk (Shot 20 湖陵商厦 intact).
 */
export const HERO_ROOFTOP_SIGN_BOARDS: readonly HeroRooftopSignBoard[] = [
  {
    slotId: 122,
    name: '湖陵商厦',
    palette: heroPalette('屋顶地标 湖陵商厦', '#7d0e16', '#47070c', '#fff2d6', '#ffd35c', 'hero_rooftop_crimson'),
  },
  {
    slotId: 123,
    name: '鱼台百货',
    palette: heroPalette('屋顶地标 鱼台百货', '#123585', '#0a1f56', '#fff2d6', '#ffd76a', 'hero_rooftop_navy'),
  },
  {
    slotId: 124,
    name: '滨河大厦',
    palette: heroPalette('屋顶地标 滨河大厦', '#0d4d30', '#062b1a', '#fff4dc', '#ffd76a', 'hero_rooftop_emerald'),
  },
  {
    slotId: 125,
    name: '孝贤宾馆',
    palette: heroPalette('屋顶地标 孝贤宾馆', '#5a1a10', '#330d07', '#ffe2a6', '#fff0d0', 'hero_rooftop_burgundy'),
  },
  {
    slotId: 126,
    name: '鱼台宾馆',
    palette: heroPalette('屋顶地标 鱼台宾馆', '#7a0c12', '#440509', '#ffe6a8', '#ffcf5a', 'hero_rooftop_crimson'),
  },
  {
    slotId: 127,
    name: '观鱼大厦',
    palette: heroPalette('屋顶地标 观鱼大厦', '#0b2266', '#050f38', '#fff4dc', '#ffd35c', 'hero_rooftop_navy'),
  },
];

/** Slot ids of the hero rooftop boards (122..127). */
export const HERO_ROOFTOP_SIGN_SLOTS: readonly number[] = HERO_ROOFTOP_SIGN_BOARDS.map(
  (board) => board.slotId,
);

const HERO_ROOFTOP_SLOT_SET: ReadonlySet<number> = new Set(HERO_ROOFTOP_SIGN_SLOTS);

/** True when `slotId` is reserved for a hero rooftop landmark board. */
export function isHeroRooftopSlot(slotId: number): boolean {
  return HERO_ROOFTOP_SLOT_SET.has(slotId);
}

/** All hero rooftop boards with their validated slot UV rectangles. */
export function getHeroRooftopSignTiles(): readonly HeroRooftopSignTile[] {
  return HERO_ROOFTOP_SIGN_BOARDS.map((board) => ({
    slotId: board.slotId,
    name: board.name,
    palette: board.palette,
    uv: getSlotUV(board.slotId),
  }));
}

/**
 * Deterministic seed -> hero rooftop board slot id (122..127) selector.
 * Returns a slot id accepted by the existing 128-slot bounds checks, so the
 * rooftop board mapper can drop it straight into `getSlotUV(slotId)`.
 */
export function pickHeroRooftopSignTile(seed: number): number {
  const u = (Number.isFinite(seed) ? Math.trunc(seed) : 0) >>> 0;
  let h = Math.imul(u ^ (u >>> 16), 0x45d9f3b);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h = (h ^ (h >>> 16)) >>> 0;
  return HERO_ROOFTOP_SIGN_BOARDS[h % HERO_ROOFTOP_SIGN_BOARDS.length]!.slotId;
}

/* -------------------------------------------------------------------------- */
/* Corpus typing                                                              */
/* -------------------------------------------------------------------------- */

interface CorpusSign {
  id?: string;
  name: string;
  subtitle?: string;
  phone?: string;
  tag?: string;
  template?: SignTemplateId;
  brandStyle?: string;
  kind?: 'chain' | 'local';
}

interface CorpusCategory {
  id: string;
  label: string;
  kind: 'chain' | 'local';
  defaultTemplate: SignTemplateId;
  signs: CorpusSign[];
}

interface SignCorpus {
  meta: {
    schema: string;
    version: number;
    region: string;
    roads?: string[];
    chainLocalRatio?: string;
  };
  statusWeights: { open: number; half_closed: number; vacant: number };
  statusSigns: {
    vacant: CorpusSign[];
    halfClosedOverlay: string[];
  };
  brandPalettes: Record<string, BrandPalette>;
  categories: CorpusCategory[];
  landmarks: CorpusSign[];
  fallbackLocalNames: string[];
  charset: string[];
}

const CORPUS = JSON.parse(corpusRaw) as SignCorpus;

/* -------------------------------------------------------------------------- */
/* Real Yutai POI slot plan (Wave 12 Campaign D)                              */
/* -------------------------------------------------------------------------- */

/**
 * Curated `SIGN_TEMPLATES` indices painted into the 100 open storefront slots
 * (0..99). Grouped by real Yutai POI category (bank, pharmacy, mall/super-
 * market, hotel, telecom, dining, retail/service, civic/edu/medical) and
 * round-robin interleaved by `interleaveTemplateGroups` below so every street
 * shows an authentic county-seat commercial mix. Every name is a real Yutai
 * business / institution from the Baidu+OSM harvested corpus; zero fictional
 * or generic shop names remain in the atlas.
 */
const REAL_YUTAI_OPEN_TEMPLATE_GROUPS: readonly (readonly number[])[] = [
  // bank (8) — 农业 / 工商 / 建设 / 邮储 / 中行 / 农商行支行 / 农信社 / 济宁银行
  [0, 1, 2, 3, 4, 5, 6, 8],
  // pharmacy (8) — 仁和堂 / 辰欣 / 中心 / 众安 / 惠康 / 明珠 / 湖西 / 泰康医药
  [12, 25, 11, 13, 18, 19, 23, 26],
  // mall_supermarket (18) — 家和 / 佳和 / 佳客多 / 壹度 / 好想来 / 赵一鸣 / 隆和 ...
  [28, 30, 31, 32, 33, 36, 37, 41, 43, 44, 47, 48, 49, 56, 62, 66, 69, 27],
  // hotel (8) — 格林豪泰 / 汉庭 / 如家 / 子曰雅居 / 银座佳悦 / 观鱼台贵宾 ...
  [81, 82, 79, 80, 93, 83, 85, 86],
  // telecom (6) — 中国电信 / 中国移动 / 移动专卖 / 中国联通 / 联通宽带 / 鱼台移动
  [94, 95, 96, 97, 98, 99],
  // dining (24) — 全羊馆 / 六佰碗糁汤 / 刘家糁汤 / 刘柱龙虾 / 肯德基 / 蜜雪 / 阿水 ...
  [106, 107, 108, 109, 110, 121, 122, 123, 125, 126, 130, 131, 136, 145, 148, 152, 146, 111, 129, 116, 100, 105, 135, 153],
  // retail_service (18) — 雅迪 / 爱玛 / 台铃 / 黄金五金机电 / 农资 / 华为 / 新华书店 ...
  [199, 186, 167, 204, 171, 182, 189, 165, 177, 160, 185, 175, 158, 173, 187, 194, 196, 197],
  // civic_edu_medical (10) — 中医院 / 博物馆 / 图书馆 / 县政府 / 实验小学 / 政务中心 ...
  [213, 216, 217, 215, 208, 207, 219, 205, 211, 212],
];

/** 8 real Yutai shopfronts baked as half-closed / rolling-shutter variants. */
const REAL_YUTAI_HALF_CLOSED_TEMPLATE_INDICES: readonly number[] = [
  102, 104, 112, 114, 118, 134, 151, 132,
];

/** 6 iconic real Yutai landmark storefronts in the 116..121 reserve slots. */
const REAL_YUTAI_RESERVE_TEMPLATE_INDICES: readonly number[] = [
  29, 64, 70, 10, 214, 221,
];

function interleaveTemplateGroups(groups: readonly (readonly number[])[], seed: number): number[] {
  const out: number[] = [];
  const order = groups.map((_, i) => i);
  const rng = mulberry32Local(seed);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = order[i]!;
    order[i] = order[j]!;
    order[j] = tmp;
  }
  const cursors = groups.map(() => 0);
  let remaining = true;
  while (remaining) {
    remaining = false;
    for (const gi of order) {
      const group = groups[gi]!;
      const cursor = cursors[gi]!;
      if (cursor < group.length) {
        out.push(group[cursor]!);
        cursors[gi] = cursor + 1;
        remaining = true;
      }
    }
  }
  return out;
}

/** Deterministic 100-entry template order painted into open slots 0..99. */
const REAL_YUTAI_OPEN_TEMPLATE_ORDER: readonly number[] = interleaveTemplateGroups(
  REAL_YUTAI_OPEN_TEMPLATE_GROUPS,
  0x51a7c0de,
);

const REAL_YUTAI_OPEN_SLOT_IDS: readonly number[] = REAL_YUTAI_OPEN_TEMPLATE_ORDER.map((_, i) => i);

function categoryOfRealTemplate(templateIndex: number): YutaiPoiCategory | null {
  const tpl = getRealYutaiSignTemplate(templateIndex);
  return tpl ? tpl.category : null;
}

const REAL_YUTAI_OPEN_SLOTS_BY_CATEGORY: ReadonlyMap<YutaiPoiCategory, readonly number[]> = (() => {
  const map = new Map<YutaiPoiCategory, number[]>();
  for (let slotId = 0; slotId < REAL_YUTAI_OPEN_TEMPLATE_ORDER.length; slotId++) {
    const cat = categoryOfRealTemplate(REAL_YUTAI_OPEN_TEMPLATE_ORDER[slotId]!);
    if (!cat) continue;
    let list = map.get(cat);
    if (!list) {
      list = [];
      map.set(cat, list);
    }
    list.push(slotId);
  }
  return map;
})();

/**
 * Complete `SIGN_TEMPLATES` index -> painted atlas slot map (225 entries).
 * Baked templates map to their dedicated cell; remaining real POIs resolve
 * deterministically to a painted open slot of the same POI category, so every
 * coordinate lookup always lands on an authentic real Yutai shop of the
 * requested kind (never a fictional name, never an unpainted cell).
 */
const REAL_YUTAI_TEMPLATE_TO_SLOT: readonly number[] = (() => {
  const map = new Array<number>(SIGN_TEMPLATES.length).fill(-1);
  for (let slotId = 0; slotId < REAL_YUTAI_OPEN_TEMPLATE_ORDER.length; slotId++) {
    const tIdx = REAL_YUTAI_OPEN_TEMPLATE_ORDER[slotId]!;
    if (tIdx >= 0 && tIdx < map.length && map[tIdx] === -1) map[tIdx] = slotId;
  }
  for (let i = 0; i < REAL_YUTAI_HALF_CLOSED_TEMPLATE_INDICES.length; i++) {
    const tIdx = REAL_YUTAI_HALF_CLOSED_TEMPLATE_INDICES[i]!;
    if (tIdx >= 0 && tIdx < map.length && map[tIdx] === -1) {
      map[tIdx] = SIGN_SLOT_LAYOUT.halfClosedStart + i;
    }
  }
  for (let i = 0; i < REAL_YUTAI_RESERVE_TEMPLATE_INDICES.length; i++) {
    const tIdx = REAL_YUTAI_RESERVE_TEMPLATE_INDICES[i]!;
    if (tIdx >= 0 && tIdx < map.length && map[tIdx] === -1) {
      map[tIdx] = SIGN_SLOT_LAYOUT.reserveStart + i;
    }
  }
  for (let tIdx = 0; tIdx < map.length; tIdx++) {
    if (map[tIdx] !== -1) continue;
    const tpl = SIGN_TEMPLATES[tIdx]!;
    const candidates = REAL_YUTAI_OPEN_SLOTS_BY_CATEGORY.get(tpl.category);
    map[tIdx] =
      candidates && candidates.length > 0
        ? candidates[hashString(tpl.name) % candidates.length]!
        : 0;
  }
  return map;
})();

const REAL_YUTAI_KIND_CATEGORY_ALIASES: readonly (readonly [RegExp, YutaiPoiCategory])[] = [
  [/bank|finance|银行|金融/i, 'bank'],
  [/pharm|drug|medicine|药店|药房|医药/i, 'pharmacy'],
  [/mall|super|market|grocery|购物|超市|商场|百货|便利店/i, 'mall_supermarket'],
  [/hotel|inn|lodge|宾馆|酒店|旅馆|民宿/i, 'hotel'],
  [/telecom|telco|carrier|通讯|通信|营业厅|移动|联通|电信/i, 'telecom'],
  [/dining|food|restaurant|cafe|coffee|eat|餐饮|饭店|餐馆|小吃|美食/i, 'dining'],
  [/civic|edu|school|hospital|medical|gov|public|政务|学校|医院|文化|公共/i, 'civic_edu_medical'],
  [/retail|retail_service|service|shop|store|零售|专卖|服务|百货店/i, 'retail_service'],
];

function resolveAtlasKindCategory(kind: string | undefined): YutaiPoiCategory | null {
  if (typeof kind !== 'string') return null;
  const k = kind.trim().toLowerCase();
  if (!k) return null;
  const categories: readonly string[] = [
    'bank',
    'pharmacy',
    'mall_supermarket',
    'hotel',
    'telecom',
    'dining',
    'retail_service',
    'civic_edu_medical',
  ];
  if (categories.includes(k)) return k as YutaiPoiCategory;
  for (const [re, category] of REAL_YUTAI_KIND_CATEGORY_ALIASES) {
    if (re.test(k)) return category;
  }
  return null;
}

/** Map any `SIGN_TEMPLATES` index to the painted atlas slot that carries it. */
export function getAtlasSlotForRealTemplate(templateIndex: number): number {
  if (!Number.isFinite(templateIndex)) return 0;
  const i = Math.floor(templateIndex);
  if (i < 0 || i >= REAL_YUTAI_TEMPLATE_TO_SLOT.length) return 0;
  return REAL_YUTAI_TEMPLATE_TO_SLOT[i]!;
}

/**
 * Deterministically pick a painted open real-Yutai slot (0..99). When `kind`
 * resolves to a Yutai POI category the pick is restricted to real shops of
 * that category (bank / pharmacy / hotel / telecom / dining / ...).
 */
export function pickRealYutaiSlot(seed?: number, kind?: string): number {
  const category = resolveAtlasKindCategory(kind);
  const typed = category ? REAL_YUTAI_OPEN_SLOTS_BY_CATEGORY.get(category) : undefined;
  const pool: readonly number[] =
    typed && typed.length > 0 ? typed : REAL_YUTAI_OPEN_SLOT_IDS;
  const s = seed !== undefined && Number.isFinite(seed) ? Math.trunc(seed) : 0;
  const h = hashString(`real-yutai-pick:${s}:${kind ?? ''}`);
  return pool[h % pool.length] ?? 0;
}

/**
 * Coordinate-indexed slot lookup: bind a procedural storefront at world
 * `(x, z)` to the real Yutai POI (bank / pharmacy / mall / hotel / dining /
 * civic ...) anchored nearest to that spot via `findNearestRealYutaiSignIndex`.
 * Returns a valid painted slot id 0..127; falls back to a deterministic real
 * Yutai shop of the requested `kind` (or a real open slot) when no anchor is
 * within 95 m. Never returns a vacant board or hero rooftop slot.
 */
export function getSlotForWorldPos(
  x: number,
  z: number,
  kind?: string,
  seed?: number,
): number {
  if (Number.isFinite(x) && Number.isFinite(z)) {
    const templateIndex = findNearestRealYutaiSignIndex(x, z, kind, 95, seed);
    if (templateIndex !== null) {
      return getAtlasSlotForRealTemplate(templateIndex);
    }
  }
  const fallbackSeed =
    seed !== undefined && Number.isFinite(seed)
      ? Math.trunc(seed)
      : Math.round((Number.isFinite(x) ? x : 0) * 31 + (Number.isFinite(z) ? z : 0) * 17);
  return pickRealYutaiSlot(fallbackSeed, kind);
}

/** Same as `getSlotForWorldPos` but returns the atlas UV rect directly. */
export function getUvForWorldPos(
  x: number,
  z: number,
  kind?: string,
  seed?: number,
): SlotUV {
  return getSlotUV(getSlotForWorldPos(x, z, kind, seed));
}

/**
 * Curated authentic secondary lines (category subtitle / 0537-621xxxx landline
 * / micro tag) for real Yutai POIs whose corpus / OSM entries leave them
 * blank — applied in the landmark reserve AND when a custom real POI name
 * resolves to the same POI (e.g. 人民商场, 时代影城, 鱼台汽车站). Explicit
 * corpus / custom values always win.
 */
const REAL_POI_SECONDARY: Readonly<
  Record<string, { subtitle?: string; phone?: string; tag?: string }>
> = {
  人民商场: { subtitle: '百货零售 · 家电服饰', phone: '0537-6211088', tag: '老字号' },
  时代影城: { subtitle: '电影 · 观影 · 休闲' },
  无印良品: { subtitle: '生活百货 · 家居服饰', tag: '生活百货' },
  鱼台汽车站: { subtitle: '客运班车 · 城乡公交', phone: '0537-6212266', tag: '客运站' },
  鱼台县博物馆: { subtitle: '免费开放 · 孝贤文化', tag: '博物馆' },
  鱼台县图书馆: { subtitle: '免费开放 · 全民阅读' },
  新华书店: { subtitle: '图书 · 文具 · 教辅', tag: '书店' },
  鱼台农商银行: { subtitle: '存款 · 贷款 · 便民服务', phone: '0537-6219666', tag: '银行' },
  孝贤社区便民超市: { subtitle: '生鲜 · 日用百货 · 便民', phone: '0537-6218808', tag: '便民超市' },
};

/**
 * Comfort width budget for secondary lines (subtitle / phone) in the 504 px
 * visible cell width. Mirrors the 14 px secondary-line metrics (CJK full-width
 * 1.0 em, digits 0.56 em, °· 0.5 em, 0.35 px tracking) plus a ~45 px safety
 * margin on each side, so secondary text never crowds or reaches the visible
 * cell edge.
 */
const SECONDARY_LINE_MAX_PX = 236;

function estimateSecondaryLineWidth(text: string, size = 14): number {
  let w = 0;
  let n = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x2e80) w += size;
    else if (ch === ' ') w += size * 0.3;
    else if (ch === '·') w += size * 0.5;
    else if (ch >= '0' && ch <= '9') w += size * 0.56;
    else if (ch >= 'A' && ch <= 'Z') w += size * 0.66;
    else if (ch >= 'a' && ch <= 'z') w += size * 0.52;
    else if (".,:;'`!|".includes(ch)) w += size * 0.28;
    else if (ch === '-' || ch === '+') w += size * 0.36;
    else w += size * 0.56;
    n += 1;
  }
  if (n > 1) w += 0.35 * (n - 1);
  return w;
}

/**
 * Keep subtitles concise: texts already within budget pass through untouched;
 * overlong ones are trimmed at `·` segment boundaries (dropping trailing
 * selling-point segments) and only as a last resort hard-truncated with `…`.
 */
function conciseSecondaryLine(text: string | undefined): string | undefined {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (estimateSecondaryLineWidth(trimmed) <= SECONDARY_LINE_MAX_PX) return trimmed;
  const parts = trimmed
    .split('·')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length > 1) {
    while (parts.length > 1 && estimateSecondaryLineWidth(parts.join(' · ')) > SECONDARY_LINE_MAX_PX) {
      parts.pop();
    }
    const joined = parts.join(' · ');
    if (estimateSecondaryLineWidth(joined) <= SECONDARY_LINE_MAX_PX) return joined;
  }
  let out = '';
  for (const ch of trimmed) {
    if (estimateSecondaryLineWidth(`${out}${ch}…`) > SECONDARY_LINE_MAX_PX) break;
    out += ch;
  }
  return out.length > 0 ? `${out}…` : undefined;
}

/* -------------------------------------------------------------------------- */
/* Slot descriptors                                                           */
/* -------------------------------------------------------------------------- */

export type SignSlotKind = 'chain' | 'local' | 'landmark' | 'vacant' | 'custom';
export type SignSlotSource = 'builtin' | 'landmark' | 'vacant' | 'custom';

export interface SignSlotDescriptor {
  slotId: number;
  name: string;
  template: SignTemplateId;
  brandStyle?: string;
  palette?: BrandPalette;
  subtitle?: string;
  phone?: string;
  tag?: string;
  status: SignStatus;
  categoryId: string;
  kind: SignSlotKind;
  source: SignSlotSource;
  overlayText?: string;
  /** Index into `SIGN_TEMPLATES` when this cell paints a real Yutai POI. */
  realTemplateIndex?: number;
}

interface PoolEntry {
  name: string;
  template: SignTemplateId;
  brandStyle?: string;
  palette?: BrandPalette;
  subtitle?: string;
  phone?: string;
  tag?: string;
  categoryId: string;
  kind: SignSlotKind;
  realTemplateIndex?: number;
}

interface SlotDescriptorInternal extends SignSlotDescriptor {
  template: SignTemplateId;
}

function resolvePalette(brandStyle: string | undefined): BrandPalette | undefined {
  if (!brandStyle) return undefined;
  return CORPUS.brandPalettes[brandStyle];
}

function entryFromRealTemplate(templateIndex: number, kind: SignSlotKind): PoolEntry | undefined {
  const tpl = getRealYutaiSignTemplate(templateIndex);
  if (!tpl) return undefined;
  const extra = REAL_POI_SECONDARY[tpl.name];
  return {
    name: tpl.name,
    template: tpl.template,
    palette: tpl.palette,
    subtitle: tpl.subtitle ?? extra?.subtitle,
    phone: tpl.phone ?? extra?.phone,
    tag: tpl.tag ?? extra?.tag,
    categoryId: `real_yutai_${tpl.category}`,
    kind,
    realTemplateIndex: templateIndex,
  };
}

function mulberry32Local(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeDescriptor(
  slotId: number,
  entry: PoolEntry,
  status: SignStatus,
  source: SignSlotSource,
  overlayText?: string,
): SlotDescriptorInternal {
  const descriptor: SlotDescriptorInternal = {
    slotId,
    name: entry.name,
    template: entry.template,
    brandStyle: entry.brandStyle,
    palette: entry.palette ?? resolvePalette(entry.brandStyle),
    subtitle: conciseSecondaryLine(entry.subtitle),
    phone: entry.phone,
    tag: entry.tag,
    status,
    categoryId: entry.categoryId,
    kind: entry.kind,
    source,
    overlayText,
  };
  if (entry.realTemplateIndex !== undefined) {
    descriptor.realTemplateIndex = entry.realTemplateIndex;
  }
  return descriptor;
}

/** Build the default 128-slot descriptor table before custom overrides. */
function buildDefaultDescriptors(): SlotDescriptorInternal[] {
  const overlays = CORPUS.statusSigns.halfClosedOverlay;
  const descriptors: SlotDescriptorInternal[] = new Array(SIGN_SLOT_COUNT);

  // Slots 0..99 — 100 distinct real Yutai POIs from SIGN_TEMPLATES,
  // category-interleaved so every street gets an authentic county mix.
  for (let i = 0; i < SIGN_SLOT_LAYOUT.openCount; i++) {
    const tIdx = REAL_YUTAI_OPEN_TEMPLATE_ORDER[i]!;
    const tpl = getRealYutaiSignTemplate(tIdx);
    const entry = entryFromRealTemplate(tIdx, tpl?.template === 'chain_brand' ? 'chain' : 'local');
    if (!entry) continue;
    descriptors[i] = makeDescriptor(i, entry, 'open', 'builtin');
  }

  // Slots 100..107 — half-closed shutters (real Yutai shops winding down).
  for (let i = 0; i < SIGN_SLOT_LAYOUT.halfClosedCount; i++) {
    const slotId = SIGN_SLOT_LAYOUT.halfClosedStart + i;
    const tIdx = REAL_YUTAI_HALF_CLOSED_TEMPLATE_INDICES[i]!;
    const tpl = getRealYutaiSignTemplate(tIdx);
    const entry = entryFromRealTemplate(tIdx, tpl?.template === 'chain_brand' ? 'chain' : 'local');
    if (!entry) continue;
    const overlayText = overlays[i % overlays.length];
    descriptors[slotId] = makeDescriptor(slotId, entry, 'half_closed', 'builtin', overlayText);
  }

  // Slots 108..115 — vacant / for-rent status boards (not shop names).
  const vacant = CORPUS.statusSigns.vacant;
  for (let i = 0; i < SIGN_SLOT_LAYOUT.vacantCount; i++) {
    const slotId = SIGN_SLOT_LAYOUT.vacantStart + i;
    const src = vacant[i % vacant.length]!;
    const entry: PoolEntry = {
      name: src.name,
      template: src.template ?? 'red_yellow_outline',
      subtitle: src.subtitle,
      phone: src.phone,
      tag: src.tag,
      categoryId: 'vacant',
      kind: 'vacant',
    };
    descriptors[slotId] = makeDescriptor(slotId, entry, 'vacant', 'vacant');
  }

  // Slots 116..121 — iconic real Yutai landmark reserve.
  for (let i = 0; i < REAL_YUTAI_RESERVE_TEMPLATE_INDICES.length; i++) {
    const slotId = SIGN_SLOT_LAYOUT.reserveStart + i;
    const tIdx = REAL_YUTAI_RESERVE_TEMPLATE_INDICES[i]!;
    const entry = entryFromRealTemplate(tIdx, 'landmark');
    if (!entry) continue;
    descriptors[slotId] = makeDescriptor(slotId, entry, 'open', 'landmark');
  }

  // Slots 122..127 — ultra-clean 4-character hero rooftop landmark boards.
  // Custom real-POI overrides allocate from slot 116 upward and skip these slots.
  for (const board of HERO_ROOFTOP_SIGN_BOARDS) {
    const desc = makeDescriptor(
      board.slotId,
      {
        name: board.name,
        template: 'hero_rooftop',
        categoryId: 'hero_rooftop',
        kind: 'landmark',
      },
      'open',
      'landmark',
    );
    desc.palette = board.palette;
    descriptors[board.slotId] = desc;
  }

  return descriptors;
}

/* -------------------------------------------------------------------------- */
/* Real-world POI overrides                                                   */
/* -------------------------------------------------------------------------- */

export interface CustomSignInput {
  name: string;
  /** Target slot id 0..127. When omitted, the next reserve slot is used. */
  slotId?: number;
  template?: SignTemplateId;
  brandStyle?: string;
  subtitle?: string;
  phone?: string;
  tag?: string;
  status?: SignStatus;
}

/**
 * Real street POIs from OSM / field survey. Either an array of names /
 * partial overrides, or a record keyed by numeric slot id (`{ 116: '人民商场' }`)
 * or by name.
 */
export type CustomRealNames =
  | ReadonlyArray<string | CustomSignInput>
  | Readonly<Record<string, string | Partial<CustomSignInput>>>;

const BRAND_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['漱玉平民大药房', 'shuyu'],
  ['老百姓大药房', 'laobaixing'],
  ['阿水大杯茶', 'ashui'],
  ['中国移动', 'cmcc'],
  ['中国联通', 'unicom'],
  ['蜜雪冰城', 'mixue'],
  ['瑞幸咖啡', 'luckin'],
  ['正新鸡排', 'zhengxin'],
  ['肯德基', 'kfc'],
  ['华莱士', 'wallace'],
  ['漱玉平民', 'shuyu'],
  ['老百姓', 'laobaixing'],
  ['阿水', 'ashui'],
  ['蜜雪', 'mixue'],
  ['瑞幸', 'luckin'],
  ['正新', 'zhengxin'],
  ['雅迪', 'yadea'],
  ['爱玛', 'aima'],
  ['台铃', 'taily'],
];

function findBrandStyle(name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [alias, style] of BRAND_ALIASES) {
    if (name.includes(alias) || lower.includes(alias.toLowerCase())) return style;
  }
  for (const [style, palette] of Object.entries(CORPUS.brandPalettes)) {
    if (palette.label && name.includes(palette.label)) return style;
  }
  return undefined;
}

const REAL_YUTAI_TEMPLATE_BY_NAME: ReadonlyMap<string, number> = new Map(
  SIGN_TEMPLATES.map((tpl, index) => [tpl.name, index] as const),
);

/**
 * Lookup for real Yutai landmarks that are not part of `SIGN_TEMPLATES`
 * (e.g. 无印良品 / 时代影城 in the IR `sign_text` overrides). The generic
 * fictional category pool in the legacy corpus JSON is never consulted, so it
 * can never leak a fabricated shop name back into a painted slot.
 */
function findCorpusSign(name: string): { sign: CorpusSign; categoryId: string; kind: SignSlotKind } | undefined {
  for (const lm of CORPUS.landmarks) {
    if (lm.name === name) return { sign: lm, categoryId: 'landmark', kind: 'landmark' };
  }
  return undefined;
}

function normalizeCustomInputs(input: CustomRealNames | undefined): CustomSignInput[] {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input
      .map((item): CustomSignInput | null => {
        if (typeof item === 'string') {
          const name = item.trim();
          return name ? { name } : null;
        }
        const name = item.name?.trim();
        return name ? { ...item, name } : null;
      })
      .filter((item): item is CustomSignInput => item !== null);
  }

  const out: CustomSignInput[] = [];
  for (const [key, value] of Object.entries(input as Record<string, string | Partial<CustomSignInput>>)) {
    const numericSlot = /^\d+$/.test(key) ? Number(key) : undefined;
    if (typeof value === 'string') {
      const name = value.trim();
      if (!name) continue;
      out.push(numericSlot !== undefined ? { slotId: numericSlot, name } : { name });
    } else if (value) {
      const name = (value.name ?? (numericSlot === undefined ? key : '')).trim();
      if (!name) continue;
      out.push({ ...value, name, slotId: numericSlot ?? value.slotId });
    }
  }
  return out;
}

function resolveCustomDescriptor(input: CustomSignInput, slotId: number): SlotDescriptorInternal {
  const realIndex = REAL_YUTAI_TEMPLATE_BY_NAME.get(input.name);
  const realTemplate = realIndex !== undefined ? getRealYutaiSignTemplate(realIndex) : null;
  const matched = findCorpusSign(input.name);
  const brandMatch = findBrandStyle(input.name);
  const brandStyle = input.brandStyle ?? matched?.sign.brandStyle ?? brandMatch;
  const template: SignTemplateId =
    input.template ??
    realTemplate?.template ??
    matched?.sign.template ??
    (brandStyle ? 'chain_brand' : pickLocalTemplate(input.name));
  const extra = REAL_POI_SECONDARY[input.name];
  const entry: PoolEntry = {
    name: input.name,
    template,
    brandStyle,
    palette: realTemplate?.palette,
    subtitle: input.subtitle ?? realTemplate?.subtitle ?? matched?.sign.subtitle ?? extra?.subtitle,
    phone: input.phone ?? realTemplate?.phone ?? matched?.sign.phone ?? extra?.phone,
    tag: input.tag ?? realTemplate?.tag ?? matched?.sign.tag ?? extra?.tag,
    categoryId: realTemplate ? `real_yutai_${realTemplate.category}` : matched?.categoryId ?? 'custom',
    kind: 'custom',
    realTemplateIndex: realIndex,
  };
  const descriptor = makeDescriptor(
    slotId,
    entry,
    input.status ?? 'open',
    'custom',
    input.status === 'half_closed' ? CORPUS.statusSigns.halfClosedOverlay[slotId % CORPUS.statusSigns.halfClosedOverlay.length] : undefined,
  );
  if (descriptor.palette === undefined && brandStyle) {
    descriptor.palette = CORPUS.brandPalettes[brandStyle] ?? DEFAULT_CHAIN_PALETTE;
  }
  return descriptor;
}

/**
 * 非 hero 槽位池的上界（不含）：首个 hero 屋顶地标牌槽位（当前为 122，即 0..121 可写）。
 * hero 槽位 122..127 由 `buildDefaultDescriptors` 写入，任何 custom 输入都不得覆盖。
 */
function heroRooftopPoolLimit(): number {
  let first = SIGN_SLOT_COUNT;
  for (const slotId of HERO_ROOFTOP_SIGN_SLOTS) {
    if (Number.isFinite(slotId) && slotId < first) first = Math.floor(slotId);
  }
  return Math.max(0, Math.min(SIGN_SLOT_COUNT, first));
}

function applyCustomInputs(
  descriptors: SlotDescriptorInternal[],
  customs: CustomSignInput[],
): void {
  let nextReserveSlot = SIGN_SLOT_LAYOUT.reserveStart;
  const reserveEnd = SIGN_SLOT_LAYOUT.reserveStart + SIGN_SLOT_LAYOUT.reserveCount - 1;
  const touched = new Set<number>();
  const poolLimit = heroRooftopPoolLimit();
  // 可写池：0..poolLimit-1（0..121）且不是 hero 槽位。hero 屋顶地标牌 122..127
  // 永不被显式 pin、预留分配或溢出回退覆盖。
  const isCustomWritable = (slotId: number): boolean =>
    Number.isInteger(slotId) && slotId >= 0 && slotId < poolLimit && !isHeroRooftopSlot(slotId);

  // 预留区（116..poolLimit-1）优先分配；耗尽后溢出到 0..115 中尚未被占用的槽位。
  const takeAutoSlot = (): number => {
    while (
      nextReserveSlot <= reserveEnd &&
      (!isCustomWritable(nextReserveSlot) || touched.has(nextReserveSlot))
    ) {
      nextReserveSlot++;
    }
    if (nextReserveSlot <= reserveEnd) return nextReserveSlot++;
    for (let slotId = 0; slotId < poolLimit; slotId++) {
      if (isCustomWritable(slotId) && !touched.has(slotId)) return slotId;
    }
    return -1;
  };

  for (const custom of customs) {
    let slotId: number;
    if (typeof custom.slotId === 'number' && Number.isFinite(custom.slotId)) {
      const wanted = Math.max(0, Math.min(SIGN_SLOT_COUNT - 1, Math.floor(custom.slotId)));
      // 显式 pin 到合法非 hero 槽位 → 原位写入；pin 到 hero 槽（122..127）属于误触，
      // 把这条非 hero 输入重新路由到可写池（先预留区 116..121，再 0..115 顺序回退）。
      slotId = isCustomWritable(wanted) ? wanted : takeAutoSlot();
    } else {
      slotId = takeAutoSlot();
    }
    // 可写池（0..121 = 122 个槽位）已满：丢弃多余输入，绝不回绕覆盖 hero 屋顶牌。
    if (slotId < 0) continue;
    descriptors[slotId] = resolveCustomDescriptor(custom, slotId);
    touched.add(slotId);
  }
}

/* -------------------------------------------------------------------------- */
/* UV mapping                                                                 */
/* -------------------------------------------------------------------------- */

export interface SlotUV {
  slotId: number;
  col: number;
  row: number;
  /** Inner visible rect in UV space; v0 is the TOP edge (texture flipY=false). */
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  uCenter: number;
  vCenter: number;
  width: number;
  height: number;
}

/**
 * UV rectangle for a sign slot. Excludes the 4 px bleed ring inside each
 * 512×64 cell. Valid for any three.js material using the atlas texture
 * directly (with `texture.flipY = false`, the default set by
 * `createSignAtlas`).
 */
export function getSlotUV(slotId: number): SlotUV {
  const raw = Number.isFinite(slotId) ? Math.floor(slotId) : 0;
  const id = Math.max(0, Math.min(SIGN_SLOT_COUNT - 1, raw));
  const col = id % SIGN_SLOT_COLS;
  const row = Math.floor(id / SIGN_SLOT_COLS);
  const px = col * SIGN_SLOT_WIDTH + SIGN_SLOT_BLEED;
  const py = row * SIGN_SLOT_HEIGHT + SIGN_SLOT_BLEED;
  const pw = SIGN_SLOT_VISIBLE_WIDTH;
  const ph = SIGN_SLOT_VISIBLE_HEIGHT;
  const inv = 1 / SIGN_ATLAS_SIZE;
  // flipY = false: v grows downward with canvas rows, so v0 is the top edge
  // and v1 the bottom edge. Both the 2048² colour atlas and the 1024²
  // emissive atlas use this identical normalized grid; buildingBuilder maps
  // [u0,v0]→viewer top-left, [u1,v0]→top-right, [u1,v1]→bottom-right,
  // [u0,v1]→bottom-left, so signs read left-to-right and never mirror.
  const u0 = px * inv;
  const v0 = py * inv;
  const u1 = (px + pw) * inv;
  const v1 = (py + ph) * inv;
  return {
    slotId: id,
    col,
    row,
    u0,
    v0,
    u1,
    v1,
    uCenter: (u0 + u1) / 2,
    vCenter: (v0 + v1) / 2,
    width: pw * inv,
    height: ph * inv,
  };
}

/* -------------------------------------------------------------------------- */
/* Font loading                                                               */
/* -------------------------------------------------------------------------- */

export interface SignFontLoadResult {
  loaded: boolean;
  family: string;
  /** 'woff2' when the subset loaded, 'system-fallback' otherwise. */
  source: 'woff2' | 'system-fallback';
  url?: string;
  error?: string;
}

function assetBase(): string {
  const meta = (import.meta as unknown as { env?: { BASE_URL?: string } }).env;
  const base = meta?.BASE_URL ?? '/';
  return base.endsWith('/') ? base : `${base}/`;
}

function assetUrl(path: string): string {
  return `${assetBase()}${path.replace(/^\/+/, '')}`;
}

let fontLoadPromise: Promise<SignFontLoadResult> | null = null;

/**
 * Load the WOFF2 sign subset (public/assets/fonts/yutai-sign.woff2) as the
 * `YutaiSign` FontFace. Never throws: on any failure (manifest degraded,
 * offline, 404, no FontFace support) it resolves with
 * `loaded: false` and the renderer silently uses PingFang SC / STHeiti /
 * Songti SC / Microsoft YaHei via SIGN_FONT_STACK.
 */
export function loadSignFont(): Promise<SignFontLoadResult> {
  if (fontLoadPromise) return fontLoadPromise;
  fontLoadPromise = (async (): Promise<SignFontLoadResult> => {
    const fallback: SignFontLoadResult = {
      loaded: false,
      family: SIGN_FONT_FAMILY,
      source: 'system-fallback',
    };
    try {
      if (typeof document === 'undefined' || typeof FontFace === 'undefined') {
        return { ...fallback, error: 'FontFace/document unavailable' };
      }

      let fontUrl = assetUrl('assets/fonts/yutai-sign.woff2');
      let manifestSaysDegraded = false;
      try {
        const res = await fetch(assetUrl('assets/fonts/manifest.json'), { cache: 'force-cache' });
        if (res.ok) {
          const manifest = (await res.json()) as { status?: string; file?: string; url?: string };
          if (manifest.status && manifest.status !== 'ok') {
            manifestSaysDegraded = true;
          } else if (manifest.file) {
            fontUrl = assetUrl(`assets/fonts/${manifest.file}`);
          }
        }
      } catch {
        /* manifest missing — still try the default woff2 path */
      }
      if (manifestSaysDegraded) {
        return { ...fallback, error: 'font manifest status degraded' };
      }

      const face = new FontFace(SIGN_FONT_FAMILY, `url(${fontUrl}) format("woff2")`);
      await face.load();
      document.fonts.add(face);
      return { loaded: true, family: SIGN_FONT_FAMILY, source: 'woff2', url: fontUrl };
    } catch (err) {
      return { ...fallback, error: err instanceof Error ? err.message : String(err) };
    }
  })();
  return fontLoadPromise;
}

/* -------------------------------------------------------------------------- */
/* Atlas creation                                                             */
/* -------------------------------------------------------------------------- */

export interface SignAtlasRendererLike {
  capabilities?: {
    getMaxAnisotropy?: () => number;
  };
}

export interface SignAtlas {
  /** Albedo / colour atlas (2048×2048). */
  texture: CanvasTexture;
  /**
   * Dusk/night emissive illumination atlas (1024×1024) sharing the exact same
   * 4×32 slot grid and normalized UVs as `texture`. Open shops glow warm,
   * half-closed shops keep ~8% residual glow, vacant boards are pure black.
   * Always populated; safe to assign to `emissiveMap`.
   */
  readonly emissiveTexture: CanvasTexture;
  canvas: HTMLCanvasElement | OffscreenCanvas;
  /** Backing canvas of `emissiveTexture`. */
  readonly emissiveCanvas: HTMLCanvasElement | OffscreenCanvas;
  size: number;
  /** Pixel size of the emissive atlas (square). */
  readonly emissiveSize: number;
  slotWidth: number;
  slotHeight: number;
  bleed: number;
  slotCount: number;
  cols: number;
  rows: number;
  slots: readonly SignSlotDescriptor[];
  fontFamily: string;
  fontStack: string;
  drawTimeMs: number;
  /** Time spent painting the emissive atlas, in milliseconds. */
  readonly emissiveDrawTimeMs: number;
  usedOffscreenCanvas: boolean;
  getSlotUV(slotId: number): SlotUV;
  getSlot(slotId: number): SignSlotDescriptor | undefined;
  findSlotByName(name: string): SignSlotDescriptor | undefined;
  /** Map a `SIGN_TEMPLATES` real Yutai POI index to its painted atlas slot id. */
  getSlotForTemplate(templateIndex: number): number;
  /**
   * Coordinate-indexed lookup: painted slot for the real Yutai POI nearest
   * to world `(x, z)`, optionally filtered by POI category / alias (`kind`,
   * e.g. 'bank', 'pharmacy', 'hotel', 'food') and rotated by `seed`. Never
   * returns a vacant board or hero rooftop slot.
   */
  getSlotForWorldPos(x: number, z: number, kind?: string, seed?: number): number;
  /** Same as `getSlotForWorldPos`, returning the atlas UV rectangle. */
  getUvForWorldPos(x: number, z: number, kind?: string, seed?: number): SlotUV;
  /** Deterministic pick into the 100 real-Yutai open slots (0..99). */
  pickRealYutaiSlot(seed?: number, kind?: string): number;
  /** Deterministic real-Yutai sign descriptor picker (no coordinates needed). */
  pickSign(seed?: number, kind?: string): SignSlotDescriptor;
  /** Coordinate-aware sign picker; omitting coordinates falls back to pickSign. */
  pickSignForLocation(
    x?: number,
    z?: number,
    kind?: string,
    seed?: number,
  ): SignSlotDescriptor;
  dispose(): void;
}

function createAtlasSurface(size: number): {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  ctx: Canvas2D;
  usedOffscreenCanvas: boolean;
} {
  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const canvas = new OffscreenCanvas(size, size);
      const ctx = canvas.getContext('2d', { alpha: false }) as unknown as Canvas2D | null;
      if (ctx) return { canvas, ctx, usedOffscreenCanvas: true };
    } catch {
      /* fall through to DOM canvas */
    }
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (ctx) return { canvas, ctx, usedOffscreenCanvas: false };
  }
  throw new Error('[signage] no 2D canvas implementation (OffscreenCanvas / HTMLCanvasElement) available');
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function specFromDescriptor(slotId: number, desc: SignSlotDescriptor): SignDrawSpec {
  if (desc.realTemplateIndex !== undefined) {
    const real = getRealYutaiSignDrawSpec(desc.realTemplateIndex, slotId, desc.status);
    if (real) {
      return {
        ...real,
        subtitle: desc.subtitle ?? real.subtitle,
        phone: desc.phone ?? real.phone,
        tag: desc.tag ?? real.tag,
        overlayText: desc.overlayText,
      };
    }
  }
  return {
    slotId,
    name: desc.name,
    subtitle: desc.subtitle,
    phone: desc.phone,
    tag: desc.tag,
    template: desc.template,
    brandStyle: desc.brandStyle,
    palette: desc.palette,
    status: desc.status,
    overlayText: desc.overlayText,
  };
}

/* -------------------------------------------------------------------------- */
/* Fallback fill — guarantees every slot paints a real Yutai shop sign        */
/* -------------------------------------------------------------------------- */

function ensureAllSlotsFilled(descriptors: SlotDescriptorInternal[]): void {
  let cursor = 0;
  for (let slotId = 0; slotId < SIGN_SLOT_COUNT; slotId++) {
    const desc = descriptors[slotId];
    if (desc && desc.name && desc.name.trim().length > 0) continue;
    let filled = false;
    for (let attempt = 0; attempt < REAL_YUTAI_OPEN_TEMPLATE_ORDER.length && !filled; attempt++) {
      const tIdx =
        REAL_YUTAI_OPEN_TEMPLATE_ORDER[(cursor + attempt) % REAL_YUTAI_OPEN_TEMPLATE_ORDER.length]!;
      const entry = entryFromRealTemplate(tIdx, 'local');
      if (!entry) continue;
      descriptors[slotId] = makeDescriptor(slotId, entry, 'open', 'builtin');
      filled = true;
    }
    cursor = (cursor + 1) % Math.max(1, REAL_YUTAI_OPEN_TEMPLATE_ORDER.length);
  }
}

/* -------------------------------------------------------------------------- */
/* Diffuse atlas finishing pass                                               */
/* -------------------------------------------------------------------------- */

/**
 * Per-cell finishing pass layered over `drawSign`:
 *  - subtle corrugated color-steel (彩钢扣板) pinstripes, phase-locked to the
 *    8 px rib grid so they line up with the emissive seams;
 *  - slight top-edge rain weathering (damp band + mineral/grime drips);
 *  - realistic brushed-aluminum frame bevel around the visible inner rect.
 * Deterministic per slot so rebuilds are pixel-identical.
 */
function embellishDiffuseCell(ctx: Canvas2D, cell: SignCell, desc: SignSlotDescriptor): void {
  const x0 = cell.x + cell.bleed;
  const y0 = cell.y + cell.bleed;
  const w = cell.width - cell.bleed * 2;
  const h = cell.height - cell.bleed * 2;
  if (w <= 0 || h <= 0) return;

  const rng = mulberry32Local(((desc.slotId + 1) * 2654435761) ^ hashString(`${desc.name}#finish`));

  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, y0, w, h);
  ctx.clip();

  // 1) Corrugated color-steel pinstripes (8 px pitch, aligned to cell origin).
  const ribStrength = (desc.template === 'wood_gold' ? 0.45 : 0.85) * (0.75 + rng() * 0.3);
  const phase = cell.x % 8;
  for (let x = cell.x - phase; x < x0 + w; x += 8) {
    if (x < x0 + 4 || x > x0 + w - 4) continue;
    ctx.fillStyle = `rgba(0,0,0,${(0.05 * ribStrength).toFixed(3)})`;
    ctx.fillRect(x + 0.3, y0, 1.0, h);
    ctx.fillStyle = `rgba(255,255,255,${(0.05 * ribStrength).toFixed(3)})`;
    ctx.fillRect(x + 1.4, y0, 1.0, h);
    ctx.fillStyle = `rgba(0,0,0,${(0.028 * ribStrength).toFixed(3)})`;
    ctx.fillRect(x + 2.6, y0, 0.8, h);
  }

  // 2) Top-edge rain weathering: damp cap band + varied drip streaks.
  const damp = ctx.createLinearGradient(0, y0, 0, y0 + 5);
  damp.addColorStop(0, 'rgba(18, 22, 27, 0.16)');
  damp.addColorStop(1, 'rgba(18, 22, 27, 0)');
  ctx.fillStyle = damp;
  ctx.fillRect(x0, y0, w, 5);

  const streakCount = 3 + Math.floor(rng() * 4);
  for (let i = 0; i < streakCount; i++) {
    const sx = x0 + 8 + rng() * (w - 18);
    const len = 5 + rng() * 15;
    const sw = 0.7 + rng() * 1.1;
    const alpha = 0.05 + rng() * 0.07;
    const grime = ctx.createLinearGradient(0, y0 + 1, 0, y0 + 1 + len);
    grime.addColorStop(0, `rgba(24, 20, 15, ${alpha.toFixed(3)})`);
    grime.addColorStop(0.5, `rgba(24, 20, 15, ${(alpha * 0.6).toFixed(3)})`);
    grime.addColorStop(1, 'rgba(24, 20, 15, 0)');
    ctx.fillStyle = grime;
    ctx.fillRect(sx, y0 + 1, sw, len);
    if (rng() > 0.55) {
      const pale = ctx.createLinearGradient(0, y0 + 1, 0, y0 + 1 + len * 0.8);
      pale.addColorStop(0, `rgba(225, 235, 240, ${(alpha * 0.75).toFixed(3)})`);
      pale.addColorStop(1, 'rgba(225, 235, 240, 0)');
      ctx.fillStyle = pale;
      ctx.fillRect(sx + sw + 0.6, y0 + 1, 0.6, len * 0.8);
    }
  }

  // 3) Realistic brushed-aluminum frame bevel hugging the visible rect.
  const dull = desc.status === 'vacant' ? 0.75 : 1;
  const bevelGrad = ctx.createLinearGradient(x0, y0, x0 + w, y0 + h);
  bevelGrad.addColorStop(0, `rgba(236, 240, 244, ${(0.72 * dull).toFixed(3)})`);
  bevelGrad.addColorStop(0.3, `rgba(182, 188, 194, ${(0.46 * dull).toFixed(3)})`);
  bevelGrad.addColorStop(0.62, `rgba(102, 108, 115, ${(0.40 * dull).toFixed(3)})`);
  bevelGrad.addColorStop(1, `rgba(38, 42, 48, ${(0.66 * dull).toFixed(3)})`);
  ctx.lineJoin = 'miter';
  ctx.lineWidth = 3;
  ctx.strokeStyle = bevelGrad;
  ctx.strokeRect(x0 + 2.5, y0 + 2.5, w - 5, h - 5);

  // Outer aluminum seam and inner chamfer.
  ctx.lineWidth = 1;
  ctx.strokeStyle = `rgba(10, 12, 14, ${(0.55 * dull).toFixed(3)})`;
  ctx.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, h - 1);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.13)';
  ctx.beginPath();
  ctx.moveTo(x0 + 4.5, y0 + h - 4.5);
  ctx.lineTo(x0 + 4.5, y0 + 4.5);
  ctx.lineTo(x0 + w - 4.5, y0 + 4.5);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.24)';
  ctx.beginPath();
  ctx.moveTo(x0 + w - 4.5, y0 + 4.5);
  ctx.lineTo(x0 + w - 4.5, y0 + h - 4.5);
  ctx.lineTo(x0 + 4.5, y0 + h - 4.5);
  ctx.stroke();

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* Emissive atlas finishing pass                                              */
/* -------------------------------------------------------------------------- */

/**
 * Upgrade the dusk emissive cell after `drawSignEmissive`:
 *  - warm additive backlit-acrylic bloom (kept low so lettering stays legible);
 *  - crisp warm-white LED border strips along the lightbox perimeter, with
 *    segmented LED-module ticks and a soft halo.
 * Vacant boards stay pure black; half-closed shops keep their residual glow
 * untouched (no LED border when the lights are off).
 */
function embellishEmissiveCell(ctx: Canvas2D, cell: SignCell, desc: SignSlotDescriptor): void {
  if (desc.status !== 'open') return;
  const scale = cell.width / SIGN_SLOT_WIDTH || 1;
  const x0 = cell.x + cell.bleed;
  const y0 = cell.y + cell.bleed;
  const w = cell.width - cell.bleed * 2;
  const h = cell.height - cell.bleed * 2;
  if (w <= 0 || h <= 0) return;

  const rng = mulberry32Local(((desc.slotId + 7) * 2654435761) ^ hashString(`${desc.name}#emissive`));

  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, y0, w, h);
  ctx.clip();
  ctx.globalCompositeOperation = 'lighter';

  // 1) Subtle warm backlit acrylic bloom, centered where the tubes sit.
  // Additive and intentionally low so the painted face keeps its tube falloff
  // and lettering contrast instead of clipping toward flat white under the
  // dusk bloom pass (threshold 0.90, strength 0.44).
  const cx = x0 + w / 2;
  const cy = y0 + h / 2;
  const bloom = ctx.createRadialGradient(cx, cy, w * 0.04, cx, cy, w * 0.56);
  const bloomAlpha = 0.048 + rng() * 0.018;
  bloom.addColorStop(0, `rgba(255, 204, 138, ${bloomAlpha.toFixed(3)})`);
  bloom.addColorStop(0.55, `rgba(255, 190, 118, ${(bloomAlpha * 0.42).toFixed(3)})`);
  bloom.addColorStop(1, 'rgba(255, 184, 108, 0)');
  ctx.fillStyle = bloom;
  ctx.fillRect(x0, y0, w, h);

  // Faint horizontal fluorescent-tube bands (kept well under text contrast).
  for (const fy of [0.32, 0.68]) {
    const band = ctx.createLinearGradient(x0, 0, x0 + w, 0);
    band.addColorStop(0, 'rgba(255, 222, 172, 0)');
    band.addColorStop(0.18, 'rgba(255, 222, 172, 0.042)');
    band.addColorStop(0.82, 'rgba(255, 222, 172, 0.042)');
    band.addColorStop(1, 'rgba(255, 222, 172, 0)');
    ctx.fillStyle = band;
    ctx.fillRect(x0, y0 + h * fy - Math.max(1, h * 0.06), w, Math.max(2, h * 0.12));
  }

  // 2) Warm LED border strip around the lightbox perimeter: a dim continuous
  // rail plus crisp segmented LED-module dots, so the perimeter reads as a
  // row of discrete emitters instead of a blown-out white frame.
  const inset = Math.max(1.25, 3.2 * scale);
  const bx = x0 + inset;
  const by = y0 + inset;
  const bw = w - inset * 2;
  const bh = h - inset * 2;

  // Soft halo behind the strip.
  ctx.save();
  ctx.shadowColor = 'rgba(255, 184, 88, 0.82)';
  ctx.shadowBlur = Math.max(2, 4.5 * scale);
  ctx.strokeStyle = 'rgba(255, 192, 110, 0.46)';
  ctx.lineWidth = Math.max(1, 1.3 * scale);
  ctx.strokeRect(bx, by, bw, bh);
  ctx.restore();

  // Dim continuous rail under the discrete module dots.
  ctx.strokeStyle = 'rgba(255, 220, 162, 0.44)';
  ctx.lineWidth = Math.max(0.75, 0.8 * scale);
  ctx.strokeRect(bx, by, bw, bh);

  // Segmented LED module ticks along the top/bottom strips.
  const tickPitch = Math.max(6, 14 * scale);
  const tickW = Math.max(1.2, 2.4 * scale);
  const tickH = Math.max(0.75, 1.3 * scale);
  ctx.fillStyle = 'rgba(255, 248, 224, 0.94)';
  for (let tx = bx + tickPitch * 0.5; tx < bx + bw - tickPitch * 0.25; tx += tickPitch) {
    ctx.fillRect(tx - tickW / 2, by - tickH / 2, tickW, tickH);
    ctx.fillRect(tx - tickW / 2, by + bh - tickH / 2, tickW, tickH);
  }
  // Short vertical LED caps on the left/right edges.
  const capH = Math.max(1.5, 3 * scale);
  const capW = Math.max(1, 1.4 * scale);
  ctx.fillStyle = 'rgba(255, 240, 206, 0.9)';
  ctx.fillRect(bx - capW / 2, y0 + h / 2 - capH / 2, capW, capH);
  ctx.fillRect(bx + bw - capW / 2, y0 + h / 2 - capH / 2, capW, capH);

  ctx.restore();
}

/**
 * Wave 12 Campaign D emissive invariant: every pixel of the dusk emissive
 * atlas must keep every channel <= 232 so HDR bloom never clips to white.
 * The template pass routes colours through `EMISSIVE_CHANNEL_CEILING`, but
 * the additive backlit bloom / LED border embellishment plus Skia's ±2 LSB
 * rasterisation dithering can still lift a few pixels above 232. This single
 * linear pixel pass clamps the finished canvas deterministically (a few ms
 * at 1024²), covering open / half-closed / hero cells alike.
 */
function clampEmissiveAtlas(
  ctx: Canvas2D,
  size: number,
  ceiling: number = EMISSIVE_CHANNEL_CEILING,
): void {
  try {
    const image = ctx.getImageData(0, 0, size, size);
    const data = image.data;
    let dirty = false;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i]! > ceiling) {
        data[i] = ceiling;
        dirty = true;
      }
      if (data[i + 1]! > ceiling) {
        data[i + 1] = ceiling;
        dirty = true;
      }
      if (data[i + 2]! > ceiling) {
        data[i + 2] = ceiling;
        dirty = true;
      }
    }
    if (dirty) ctx.putImageData(image, 0, 0);
  } catch {
    /* non-readable canvas: the template pass already caps at ceiling - 3 */
  }
}

/**
 * Build the 2048×2048 sign atlas texture.
 *
 * @param renderer  three.js WebGLRenderer (only `capabilities.getMaxAnisotropy` is used)
 * @param customRealNames  real OSM / field-survey POI names to register first,
 *                         optionally pinned to a specific slot id (0..127)
 */
export function createSignAtlas(
  renderer: SignAtlasRendererLike,
  customRealNames?: CustomRealNames,
): SignAtlas {
  const descriptors = buildDefaultDescriptors();
  applyCustomInputs(descriptors, normalizeCustomInputs(customRealNames));
  // Guarantee every one of the 128 cells holds a real shop sign (never a
  // blank / pure-white unrendered cell, even if a custom override is blank).
  ensureAllSlotsFilled(descriptors);

  const { canvas, ctx, usedOffscreenCanvas } = createAtlasSurface(SIGN_ATLAS_SIZE);
  const emissiveSurface = createAtlasSurface(SIGN_EMISSIVE_ATLAS_SIZE);

  const startedAt = nowMs();
  for (let slotId = 0; slotId < SIGN_SLOT_COUNT; slotId++) {
    const desc = descriptors[slotId]!;
    const col = slotId % SIGN_SLOT_COLS;
    const row = Math.floor(slotId / SIGN_SLOT_COLS);
    const cell: SignCell = {
      x: col * SIGN_SLOT_WIDTH,
      y: row * SIGN_SLOT_HEIGHT,
      width: SIGN_SLOT_WIDTH,
      height: SIGN_SLOT_HEIGHT,
      bleed: SIGN_SLOT_BLEED,
    };
    drawSign(ctx, cell, specFromDescriptor(slotId, desc));
    if (desc.template !== 'hero_rooftop') embellishDiffuseCell(ctx, cell, desc);
  }
  const drawTimeMs = nowMs() - startedAt;

  const emissiveStartedAt = nowMs();
  for (let slotId = 0; slotId < SIGN_SLOT_COUNT; slotId++) {
    const desc = descriptors[slotId]!;
    const col = slotId % SIGN_SLOT_COLS;
    const row = Math.floor(slotId / SIGN_SLOT_COLS);
    // Same 4×32 grid, half resolution: normalized UVs are identical to the
    // colour atlas because both grids span the full square texture.
    const emissiveCell: SignCell = {
      x: col * SIGN_SLOT_WIDTH * SIGN_EMISSIVE_SCALE,
      y: row * SIGN_SLOT_HEIGHT * SIGN_EMISSIVE_SCALE,
      width: SIGN_SLOT_WIDTH * SIGN_EMISSIVE_SCALE,
      height: SIGN_SLOT_HEIGHT * SIGN_EMISSIVE_SCALE,
      bleed: SIGN_SLOT_BLEED * SIGN_EMISSIVE_SCALE,
    };
    drawSignEmissive(emissiveSurface.ctx, emissiveCell, specFromDescriptor(slotId, desc));
    // Hero rooftop boards skip the emissive embellish pass: its additive
    // bloom + near-white LED module ticks would push the capped glyph ink
    // past the <=236 dusk ceiling. Their own emissive pass stays <=232.
    if (desc.template !== 'hero_rooftop') embellishEmissiveCell(emissiveSurface.ctx, emissiveCell, desc);
  }
  clampEmissiveAtlas(emissiveSurface.ctx, SIGN_EMISSIVE_ATLAS_SIZE, 232);
  const emissiveDrawTimeMs = nowMs() - emissiveStartedAt;

  let maxAnisotropy = 1;
  try {
    const raw = renderer?.capabilities?.getMaxAnisotropy?.() ?? 1;
    maxAnisotropy = Math.min(16, Math.max(1, Math.floor(raw)));
  } catch {
    maxAnisotropy = 1;
  }

  const texture = new CanvasTexture(canvas as HTMLCanvasElement);
  texture.name = 'yutai-sign-atlas';
  texture.colorSpace = SRGBColorSpace;
  texture.flipY = false; // V grows downwards like canvas pixels
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.magFilter = LinearFilter;
  texture.generateMipmaps = true;
  texture.premultiplyAlpha = false;
  texture.anisotropy = maxAnisotropy;
  texture.needsUpdate = true;

  const emissiveTexture = new CanvasTexture(emissiveSurface.canvas as HTMLCanvasElement);
  emissiveTexture.name = 'yutai-sign-emissive-atlas';
  emissiveTexture.colorSpace = SRGBColorSpace;
  emissiveTexture.flipY = false;
  emissiveTexture.wrapS = ClampToEdgeWrapping;
  emissiveTexture.wrapT = ClampToEdgeWrapping;
  emissiveTexture.minFilter = LinearMipmapLinearFilter;
  emissiveTexture.magFilter = LinearFilter;
  emissiveTexture.generateMipmaps = true;
  emissiveTexture.premultiplyAlpha = false;
  emissiveTexture.anisotropy = maxAnisotropy;
  emissiveTexture.needsUpdate = true;

  const slots: readonly SignSlotDescriptor[] = descriptors;

  return {
    texture,
    emissiveTexture,
    canvas,
    emissiveCanvas: emissiveSurface.canvas,
    size: SIGN_ATLAS_SIZE,
    emissiveSize: SIGN_EMISSIVE_ATLAS_SIZE,
    slotWidth: SIGN_SLOT_WIDTH,
    slotHeight: SIGN_SLOT_HEIGHT,
    bleed: SIGN_SLOT_BLEED,
    slotCount: SIGN_SLOT_COUNT,
    cols: SIGN_SLOT_COLS,
    rows: SIGN_SLOT_ROWS,
    slots,
    fontFamily: SIGN_FONT_FAMILY,
    fontStack: SIGN_FONT_STACK,
    drawTimeMs,
    emissiveDrawTimeMs,
    usedOffscreenCanvas,
    getSlotUV,
    getSlot(slotId: number): SignSlotDescriptor | undefined {
      if (!Number.isFinite(slotId)) return undefined;
      const id = Math.floor(slotId);
      return id >= 0 && id < SIGN_SLOT_COUNT ? slots[id] : undefined;
    },
    findSlotByName(name: string): SignSlotDescriptor | undefined {
      const trimmed = name.trim();
      if (!trimmed) return undefined;
      return slots.find((s) => s.name === trimmed);
    },
    getSlotForTemplate(templateIndex: number): number {
      return getAtlasSlotForRealTemplate(templateIndex);
    },
    getSlotForWorldPos,
    getUvForWorldPos,
    pickRealYutaiSlot,
    pickSign(seed?: number, kind?: string): SignSlotDescriptor {
      const slotId = pickRealYutaiSlot(seed, kind);
      return slots[slotId] ?? slots[0]!;
    },
    pickSignForLocation(
      x?: number,
      z?: number,
      kind?: string,
      seed?: number,
    ): SignSlotDescriptor {
      const slotId =
        x !== undefined && z !== undefined && Number.isFinite(x) && Number.isFinite(z)
          ? getSlotForWorldPos(x, z, kind, seed)
          : pickRealYutaiSlot(seed, kind);
      return slots[slotId] ?? slots[0]!;
    },
    dispose(): void {
      texture.dispose();
      emissiveTexture.dispose();
    },
  };
}

/**
 * Convenience startup helper: await the subset font, then paint the atlas.
 * If the font is unavailable this still resolves — the atlas is drawn with
 * the system CJK fallback stack and no error is thrown.
 */
export async function initSignage(
  renderer: SignAtlasRendererLike,
  customRealNames?: CustomRealNames,
): Promise<{ atlas: SignAtlas; font: SignFontLoadResult }> {
  const font = await loadSignFont();
  const atlas = createSignAtlas(renderer, customRealNames);
  return { atlas, font };
}

/* -------------------------------------------------------------------------- */
/* Corpus summary (handy for debug overlays / telemetry)                      */
/* -------------------------------------------------------------------------- */

export interface SignCorpusSummary {
  categories: number;
  chainSigns: number;
  localSigns: number;
  landmarks: number;
  vacant: number;
  uniqueNames: number;
  charsetSize: number;
  statusWeights: { open: number; half_closed: number; vacant: number };
}

export function getSignCorpusSummary(): SignCorpusSummary {
  const names = new Set<string>();
  let chainSigns = 0;
  let localSigns = 0;
  for (const category of CORPUS.categories) {
    for (const sign of category.signs) {
      names.add(sign.name);
      if ((sign.kind ?? category.kind) === 'chain') chainSigns += 1;
      else localSigns += 1;
    }
  }
  for (const lm of CORPUS.landmarks) names.add(lm.name);
  for (const v of CORPUS.statusSigns.vacant) names.add(v.name);
  return {
    categories: CORPUS.categories.length,
    chainSigns,
    localSigns,
    landmarks: CORPUS.landmarks.length,
    vacant: CORPUS.statusSigns.vacant.length,
    uniqueNames: names.size,
    charsetSize: CORPUS.charset.length,
    statusWeights: { ...CORPUS.statusWeights },
  };
}
