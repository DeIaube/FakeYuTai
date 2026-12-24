/**
 * Real-world Baidu street-view comparison picture-in-picture (PiP) for
 * Bike Around Yutai — "同机位对照": while riding the 3D city, this panel
 * shows the actual Baidu panoramic street view captured at the nearest real
 * sample station, rotated to the rider's live compass bearing.
 *
 * Design constraints:
 *   - **Zero network / zero overhead while collapsed.** The panel starts
 *     closed (`isOpen === false`, `display: none`). Neither the station JSON
 *     nor any Baidu panorama tile is requested until `open()` is called
 *     (an explicit user action — including in `auditMode`). While closed,
 *     `update(pose)` only stores scalar pose fields: no allocations, no DOM
 *     writes, no timers.
 *   - **Embedded 54 verified Yutai stations** (local ENU metres: +X east,
 *     +Z south) are used immediately; on first open the panel asynchronously
 *     fetches `stationsUrl` (default `./assets/streetview-stations.json`) and
 *     silently keeps the embedded list on 404 / network errors or when the
 *     payload contains zero valid stations. Flexible schema normalization
 *     accepts a top-level array or `{ stations: [...] }` (extra metadata keys
 *     ignored) plus common field aliases.
 *   - **Streetview Data Freshness Rule**: every embedded station carries its
 *     verified maximum-`TimeLine` `sid` / `captureDate` (2021-07-05/06 core
 *     ceiling; 2016-03/04 only where no newer capture exists, e.g. 西支河大桥,
 *     鱼新一路, 古亭老街 — matching `/tmp/yutai-real-streetview-gt/manifest.json`,
 *     0 freshness violations across all 40 GT targets). Nearest-station
 *     matching additionally prefers a newer `captureDate` among candidates
 *     within a 20 m freshness window, so a loaded 1,120-station list cannot
 *     pin a rider to a stale 2016 station when a 2021 capture is right there.
 *     The 54 built-ins comprise 32 exact GT checkpoint stations covering
 *     孝贤大道 / 孝贤广场 / 观鱼大街 / 湖陵二路 / 湖凌三路 / 建设路 / 鱼新一路 /
 *     西支河大桥 / 古亭老街 / 县政府 / 市民中心 / north edge, plus 22
 *     supplementary verified corridor stations that fill the gaps between
 *     checkpoints.
 *   - **Baidu pano tile grid** (verified live against `mapsv0.bdimg.com`):
 *       z=3 → 2 rows × 4 cols of 512×512 tiles → 2048×1024
 *             equirect, horizon at y = 512 (row 0/1 seam).
 *       z=2 → 1 row × 2 cols of 512×512 tiles → 1024×512 equirect,
 *             horizon at y = 256 (fallback when any z=3 tile errors —
 *             `pos=1_x&z=2` returns 404).
 *     Only the 2–3 tile columns covering the ~96° horizontal FOV crop are
 *     fetched, cached in a small LRU `Map<string, HTMLImageElement>` (≤ 48
 *     tiles) so rotating or revisiting stations is instant. Images are loaded
 *     without `crossOrigin` (the CDN omits CORS headers) and drawn straight
 *     onto the `<canvas>` with `ctx.drawImage` — no pixel readback.
 *   - **Exact heading math**:
 *       thetaDeg    = (((-pose.yaw * 180) / Math.PI) % 360 + 360) % 360
 *       imageYawDeg = thetaDeg - (station.moveDir - 90)
 *       uCenter     = ((0.5 + imageYawDeg / 360) % 1 + 1) % 1
 *     The crop is level-horizon (no pitch roll with the bike), 96° HFOV and
 *     aspect-matched to the 360×228 viewport, biased +4 % upward toward the
 *     horizon/buildings and horizontally wrap-aware across the u = 0/1 seam.
 *   - **Throttled updates**: re-render / tile-load only when (a) the panel
 *     just opened, (b) the nearest station `sid` changed (with 3 m
 *     hysteresis), or (c) the compass bearing moved > 12° since the last
 *     actual canvas render.
 *   - **Glassmorphic PiP UI** matching `hud.ts`: translucent dark-glass
 *     frame fixed bottom-right above the controls legend, compact header
 *     (title + live bearing badge + close `×`), retina-scaled canvas
 *     (360×228 CSS, backing scaled by `min(devicePixelRatio, 2)`), loading
 *     shimmer / offline fallback, and a footer naming the real road +
 *     capture month + distance to the sample station.
 *
 * No framework dependencies — plain DOM + injected scoped CSS (singleton id
 * `yutai-sv-ref-style`) + pure exported math helpers.
 */

export interface StreetviewStation {
  sid: string;
  x: number;
  z: number;
  roadName: string;
  captureDate: string;
  moveDir: number;
}

export interface StreetviewReferenceOptions {
  mount?: HTMLElement;
  auditMode?: boolean;
  onToggle?: (open: boolean) => void;
  stationsUrl?: string;
}

export interface StreetviewPose {
  x: number;
  z: number;
  /** BikeState yaw in radians (0 = North -Z, positive = CCW/left). */
  yaw: number;
  roadName?: string;
}

/** Singleton `<style>` element id for the injected scoped CSS. */
export const STREETVIEW_STYLE_ID = 'yutai-sv-ref-style';
/** Default remote station list; failing/404/empty keeps the built-in 54 stations. */
export const STREETVIEW_STATIONS_URL = './assets/streetview-stations.json';
/** CSS viewport of the PiP canvas. */
export const STREETVIEW_VIEW_WIDTH = 360;
export const STREETVIEW_VIEW_HEIGHT = 228;
/** Horizontal field of view cropped from the equirect (degrees). */
export const STREETVIEW_HFOV_DEG = 96;
/** Fractional vertical centre of the crop (0.5 = horizon; 0.48 = +4 % upward). */
export const STREETVIEW_HORIZON_BIAS = 0.48;
/** Nearest-station switch requires the new station to be closer by ≥ 3 m. */
export const STREETVIEW_SWITCH_HYSTERESIS_M = 3;
/**
 * Freshness window: among stations within `nearestDist + 20 m`, a newer
 * `captureDate` wins over a stale capture (2016 → 2021 upgrade in place).
 */
export const STREETVIEW_FRESHNESS_WINDOW_M = 20;
/** Only re-render after the compass bearing moves by more than 12°. */
export const STREETVIEW_HEADING_THROTTLE_DEG = 12;
/** Baidu pano tile edge in px. */
export const STREETVIEW_TILE_SIZE = 512;
/** Maximum loaded tiles held in the in-memory LRU cache. */
export const STREETVIEW_TILE_CACHE_MAX = 48;

export type StreetviewTileZoom = 2 | 3;

/**
 * Section A — 32 exact ground-truth checkpoint stations from
 * `/tmp/yutai-real-streetview-gt/manifest.json` (+ per-target meta): every
 * `sid` / `captureDate` / `moveDir` / `stationWorldX` / `stationWorldZ` is
 * the verified maximum-`TimeLine` record (`freshnessViolation: false` for
 * all 40 targets). `roadName` is the manifest `stationRoadName`; where that
 * is empty or mis-tagged it uses the manifest corridor/target label
 * (观鱼大街, 西支河大桥·湖陵二路, 古亭老街, 市民中心,
 * 人民商场·飞跃时代广场).
 *
 * Corridor coverage:
 *   孝贤大道 + 孝贤广场 (z −184 → +625, 2021-07 + 2016-03 bridge/south zones)
 *   西支河大桥·湖陵二路 (z 138–214, 2016-03 sole epoch)
 *   观鱼大街 (x −700 / −48 / +689, 2021-07)
 *   湖陵二路 (z −1191 → −777 incl. 县政府 & north edge, 2021-07)
 *   市民中心 (2021-07)
 *   建设路 (x −700 / −251 / +344, 2021-07)
 *   湖凌三路 (2021-07)
 *   鱼新一路 (x 123 / 371 / 420, 2016-04 sole epoch)
 *   人民商场·飞跃时代广场 / 古亭老街 (2016-04 sole epoch)
 */
const GT_CHECKPOINT_STATIONS: readonly StreetviewStation[] = [
  // 孝贤大道 / 孝贤广场 spine (north → south, 2021-07)
  { sid: '0901630012210706175336459HM', x: -16, z: -183.95, roadName: '孝贤大道', captureDate: '20210706', moveDir: 175.34 },
  { sid: '0901630012210706175342616HM', x: -9.76, z: -102.26, roadName: '孝贤大道', captureDate: '20210706', moveDir: 175.75 },
  { sid: '0901630012210706175349008HM', x: -3.21, z: -20.97, roadName: '孝贤大道', captureDate: '20210706', moveDir: 175.17 },
  { sid: '0901630012210706175415210HM', x: 8.35, z: 40.16, roadName: '孝贤大道', captureDate: '20210706', moveDir: 355.48 },
  { sid: '0901630012210706175359774HM', x: 6.23, z: 102.15, roadName: '孝贤大道', captureDate: '20210706', moveDir: 174.91 },
  // 西支河大桥·湖陵二路 (2016-03 sole epoch in this zone)
  { sid: '09016300011603291118003535H', x: 9.22, z: 138.13, roadName: '西支河大桥·湖陵二路', captureDate: '20160329', moveDir: 172.9 },
  { sid: '09016300011603291301043825H', x: 15.47, z: 186.43, roadName: '西支河大桥·湖陵二路', captureDate: '20160329', moveDir: 353.31 },
  { sid: '09016300011603291118075995H', x: 13.39, z: 195.22, roadName: '西支河大桥·湖陵二路', captureDate: '20160329', moveDir: 175.35 },
  { sid: '09016300011603291301027595H', x: 16.88, z: 196.63, roadName: '西支河大桥·湖陵二路', captureDate: '20160329', moveDir: 354.13 },
  { sid: '09016300011603291118114735H', x: 14.78, z: 213.61, roadName: '西支河大桥·湖陵二路', captureDate: '20160329', moveDir: 176.27 },
  // 孝贤大道 south of the river (2016-03 sole epoch)
  { sid: '09016300011603291118377765H', x: 26.61, z: 421.74, roadName: '孝贤大道', captureDate: '20160329', moveDir: 174.66 },
  { sid: '09016300011603291118477295H', x: 32.9, z: 473.07, roadName: '孝贤大道', captureDate: '20160329', moveDir: 173.26 },
  { sid: '09016300011603291119169735H', x: 41.95, z: 624.9, roadName: '孝贤大道', captureDate: '20160329', moveDir: 174.2 },
  // 观鱼大街 (2021-07)
  { sid: '0901630012210705175807866HM', x: -699.77, z: -674.06, roadName: '观鱼大街', captureDate: '20210705', moveDir: 266.76 },
  { sid: '0901630012210706175616718HM', x: -47.91, z: -713.48, roadName: '观鱼大街', captureDate: '20210706', moveDir: 356.23 },
  { sid: '0901630012210705175600639HM', x: 689.47, z: -765.01, roadName: '观鱼大街', captureDate: '20210705', moveDir: 267.13 },
  // 湖陵二路 incl. north edge & 县政府 (2021-07)
  { sid: '0901630012210706170246626HM', x: -95.23, z: -1190.62, roadName: '湖陵二路', captureDate: '20210706', moveDir: 172.84 },
  { sid: '0901630012210706175134626HM', x: -88.6, z: -1102.46, roadName: '湖陵二路', captureDate: '20210706', moveDir: 175.78 },
  { sid: '0901630012210706175149501HM', x: -76.38, z: -935.1, roadName: '湖陵二路', captureDate: '20210706', moveDir: 175.95 },
  { sid: '0901630012210706175630635HM', x: -61.05, z: -877.87, roadName: '湖陵二路', captureDate: '20210706', moveDir: 355.88 },
  { sid: '0901630012210705181257327HM', x: -67.57, z: -777.33, roadName: '湖陵二路', captureDate: '20210705', moveDir: 176.94 },
  // 市民中心 (2021-07)
  { sid: '0901630012210706165407684HM', x: -23.02, z: -1251.28, roadName: '市民中心', captureDate: '20210706', moveDir: 88.15 },
  // 建设路 (2021-07)
  { sid: '0901630012210705140212052HM', x: -699.73, z: -252.97, roadName: '建设路', captureDate: '20210705', moveDir: 267.7 },
  { sid: '0901630012210705135518792HM', x: -251.13, z: -271.82, roadName: '建设路', captureDate: '20210705', moveDir: 88.26 },
  { sid: '0901630012210705135658452HM', x: 343.84, z: -309.35, roadName: '建设路', captureDate: '20210705', moveDir: 84.01 },
  // 湖凌三路 (2021-07)
  { sid: '0901630012210705181405466HM', x: -556.38, z: -778.69, roadName: '湖凌三路', captureDate: '20210705', moveDir: 357.76 },
  { sid: '0901630012210705140025557HM', x: -500.86, z: -16.31, roadName: '湖凌三路', captureDate: '20210705', moveDir: 352.76 },
  // 鱼新一路 (2016-04 sole epoch)
  { sid: '09016300011604121220224925H', x: 123.38, z: 648.18, roadName: '鱼新一路', captureDate: '20160412', moveDir: 84.62 },
  { sid: '09016300011604121221026315H', x: 371.15, z: 626.66, roadName: '鱼新一路', captureDate: '20160412', moveDir: 85.46 },
  { sid: '09016300011604121221068965H', x: 420.49, z: 624.16, roadName: '鱼新一路', captureDate: '20160412', moveDir: 85.24 },
  // 人民商场·飞跃时代广场 / 古亭老街 (2016-04 sole epoch)
  { sid: '09016300011604121422400485H', x: 591.64, z: 758.27, roadName: '人民商场·飞跃时代广场', captureDate: '20160412', moveDir: 193.16 },
  { sid: '09016300011604121258321775H', x: 380.16, z: 236.61, roadName: '古亭老街', captureDate: '20160412', moveDir: 84.17 },
];

/**
 * Section B — 22 supplementary verified corridor stations (same local
 * 2021-07-05/06 & 2016-03-29 sdata sweep, all max-`TimeLine`) that fill the
 * gaps between GT checkpoints along 孝贤大道 (z −633/−474/−247), 观鱼大街
 * (x −986/−557/+420/+999), 建设路 (x −946/−479/+402), 湖凌三路
 * (z −1160/−802/+5), 湖陵二路 (z −1167/−1042/−837/−755), 孝贤广场 and 西支河大桥.
 * Sids overlapping Section A are omitted (2) → 32 + 22 = 54 built-ins.
 */
const SUPPLEMENTARY_CORRIDOR_STATIONS: readonly StreetviewStation[] = [
  // 孝贤广场·孝贤大道 (2021-07)
  { sid: '0901630012210706175419525HM', x: 4.85, z: -6.67, roadName: '孝贤广场·孝贤大道', captureDate: '20210706', moveDir: 355.22 },
  { sid: '0901630012210706175350648HM', x: -1.59, z: 0.42, roadName: '孝贤广场·孝贤大道', captureDate: '20210706', moveDir: 175.78 },
  // 孝贤大道 mid-corridor (2021-07)
  { sid: '0901630012210706175444997HM', x: -13.14, z: -246.87, roadName: '孝贤大道', captureDate: '20210706', moveDir: 354.35 },
  { sid: '0901630012210706175512709HM', x: -30.34, z: -473.63, roadName: '孝贤大道', captureDate: '20210706', moveDir: 355.27 },
  { sid: '0901630012210706175527745HM', x: -42.63, z: -632.89, roadName: '孝贤大道', captureDate: '20210706', moveDir: 356.93 },
  // 湖陵二路 (2021-07)
  { sid: '0901630012210706175651553HM', x: -82.15, z: -1167.12, roadName: '湖陵二路', captureDate: '20210706', moveDir: 355.6 },
  { sid: '0901630012210706175641789HM', x: -75.3, z: -1042.02, roadName: '湖陵二路', captureDate: '20210706', moveDir: 354.85 },
  { sid: '0901630012210706175627603HM', x: -58.06, z: -836.75, roadName: '湖陵二路', captureDate: '20210706', moveDir: 355.91 },
  { sid: '0901630012210706175620906HM', x: -51.14, z: -755.09, roadName: '湖陵二路', captureDate: '20210706', moveDir: 355.29 },
  // 观鱼大街 (2021-07)
  { sid: '0901630012210705175915451HM', x: -985.53, z: -654.24, roadName: '观鱼大街', captureDate: '20210705', moveDir: 268.39 },
  { sid: '0901630012210705175754702HM', x: -557.3, z: -680.31, roadName: '观鱼大街', captureDate: '20210705', moveDir: 269.49 },
  { sid: '0901630012210705175708971HM', x: -64.52, z: -712.27, roadName: '观鱼大街', captureDate: '20210705', moveDir: 268.9 },
  { sid: '0901630012210705130710050HM', x: 419.91, z: -740.19, roadName: '观鱼大街', captureDate: '20210705', moveDir: 88.12 },
  { sid: '0901630012210705130755935HM', x: 998.81, z: -762.64, roadName: '观鱼大街', captureDate: '20210705', moveDir: 91.38 },
  // 建设路 (2021-07)
  { sid: '0901630012210705140332388HM', x: -946.28, z: -236.34, roadName: '建设路', captureDate: '20210705', moveDir: 267.2 },
  { sid: '0901630012210705140144349HM', x: -478.81, z: -266.92, roadName: '建设路', captureDate: '20210705', moveDir: 266.67 },
  { sid: '0901630012210705135707190HM', x: 402.36, z: -308.77, roadName: '建设路', captureDate: '20210705', moveDir: 87.17 },
  // 湖凌三路 (2021-07)
  { sid: '0901630012210706171558842HM', x: -574.75, z: -1159.96, roadName: '湖凌三路', captureDate: '20210706', moveDir: 358.22 },
  { sid: '0901630012210705181408451HM', x: -558.37, z: -802.46, roadName: '湖凌三路', captureDate: '20210705', moveDir: 350.51 },
  { sid: '0901630012210705140016619HM', x: -507.32, z: 4.54, roadName: '湖凌三路', captureDate: '20210705', moveDir: 169.04 },
  // 西支河大桥·湖陵二路 (2016-03 sole epoch)
  { sid: '09016300011603291301072055H', x: 14.78, z: 166.09, roadName: '西支河大桥·湖陵二路', captureDate: '20160329', moveDir: 359.47 },
  { sid: '09016300011603291118090395H', x: 14.08, z: 204.03, roadName: '西支河大桥·湖陵二路', captureDate: '20160329', moveDir: 175.67 },
];

/**
 * Built-in fallback station list (54 = 32 GT checkpoints + 22 supplementary
 * corridor stations), local ENU metres (+X east, +Z south; origin = 孝贤广场
 * centre), all verified maximum-`TimeLine` captures.
 */
export const EMBEDDED_STREETVIEW_STATIONS: readonly StreetviewStation[] = Object.freeze([
  ...GT_CHECKPOINT_STATIONS,
  ...SUPPLEMENTARY_CORRIDOR_STATIONS,
]);

/* -------------------------------------------------------------------------- */
/*  Pure math / parsing helpers (exported for tests & reuse)                  */
/* -------------------------------------------------------------------------- */

const COMPASS_8 = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'] as const;

/**
 * Convert BikeState yaw (radians, 0 = North -Z, positive CCW/left) to a
 * compass bearing in degrees [0, 360) (0 = N, 90 = E, 180 = S, 270 = W).
 */
export function yawToCompassBearingDeg(yaw: number): number {
  return (((-yaw * 180) / Math.PI) % 360 + 360) % 360;
}

/** Compass bearing (degrees) to an 8-point Chinese cardinal label. */
export function bearingToCardinalLabel(thetaDeg: number): string {
  const rounded = ((Math.round(thetaDeg) % 360) + 360) % 360;
  return COMPASS_8[Math.round(rounded / 45) % 8] ?? '北';
}

/** Format a compass bearing as e.g. `000° 北`, `090° 东`, `270° 西`. */
export function formatBearingLabel(thetaDeg: number): string {
  const rounded = ((Math.round(thetaDeg) % 360) + 360) % 360;
  return `${String(rounded).padStart(3, '0')}° ${COMPASS_8[Math.round(rounded / 45) % 8] ?? '北'}`;
}

/** Smallest absolute angular difference between two bearings (degrees, 0–180). */
export function angularDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Image yaw relative to the panorama center:
 * `imageYawDeg = thetaDeg - (station.moveDir - 90)`.
 */
export function computeStreetviewImageYawDeg(thetaDeg: number, moveDir: number): number {
  return thetaDeg - (moveDir - 90);
}

/** Horizontal texture coordinate [0, 1) for a given image yaw. */
export function computeStreetviewUCenter(imageYawDeg: number): number {
  return (((0.5 + imageYawDeg / 360) % 1) + 1) % 1;
}

/** Format `20210706` → `2021-07`, `20160329` → `2016-03`. */
export function formatStreetviewCaptureDate(raw: string): string {
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length >= 6) return `${digits.slice(0, 4)}-${digits.slice(4, 6)}`;
  return raw;
}

/** Baidu panorama tile URL (`pos=${row}_${col}&z=${z}`). */
export function buildBaiduStreetviewTileUrl(
  sid: string,
  row: number,
  col: number,
  z: StreetviewTileZoom,
): string {
  return `https://mapsv0.bdimg.com/?qt=pdata&sid=${encodeURIComponent(sid)}&pos=${row}_${col}&z=${z}`;
}

/** Planar distance from a point to a station (metres). */
export function distanceToStreetviewStation(
  station: Pick<StreetviewStation, 'x' | 'z'>,
  x: number,
  z: number,
): number {
  const dx = station.x - x;
  const dz = station.z - z;
  return Math.sqrt(dx * dx + dz * dz);
}

/**
 * Hysteresis rule for switching stations: pick the first match, never switch
 * to another `sid` unless it is closer by at least 3 m — or the candidate is
 * a newer capture (`captureDate` strictly greater, Streetview Data Freshness
 * Rule) within `STREETVIEW_FRESHNESS_WINDOW_M` of the current distance.
 */
export function shouldSwitchStreetviewStation(
  currentSid: string,
  currentDist: number,
  candidateSid: string,
  candidateDist: number,
  currentCaptureDate = '',
  candidateCaptureDate = '',
): boolean {
  if (!currentSid) return true;
  if (candidateSid === currentSid) return false;
  if (
    candidateCaptureDate > currentCaptureDate &&
    candidateDist <= currentDist + STREETVIEW_FRESHNESS_WINDOW_M
  ) {
    return true;
  }
  return currentDist - candidateDist >= STREETVIEW_SWITCH_HYSTERESIS_M;
}

/**
 * Nearest station (and distance) to a planar pose, or null when list empty.
 *
 * Applies the Streetview Data Freshness Rule: among every station within
 * `nearestDist + STREETVIEW_FRESHNESS_WINDOW_M` (20 m), the newest
 * `captureDate` (YYYYMMDD string compare) wins; distance breaks ties. This
 * upgrades a 2016 capture in place when a 2021 capture exists nearby, while
 * still selecting 2016-only zones (西支河大桥, 鱼新一路, 古亭老街) unchanged.
 */
export function findNearestStreetviewStation(
  stations: readonly StreetviewStation[],
  x: number,
  z: number,
): { station: StreetviewStation; dist: number } | null {
  let nearest: StreetviewStation | null = null;
  let nearestDist = Infinity;
  for (let i = 0; i < stations.length; i += 1) {
    const station = stations[i]!;
    const dx = station.x - x;
    const dz = station.z - z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearest = station;
    }
  }
  if (!nearest) return null;

  let best = nearest;
  let bestDist = nearestDist;
  const windowLimit = nearestDist + STREETVIEW_FRESHNESS_WINDOW_M;
  for (let i = 0; i < stations.length; i += 1) {
    const station = stations[i]!;
    const dx = station.x - x;
    const dz = station.z - z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    if (dist > windowLimit) continue;
    if (
      station.captureDate > best.captureDate ||
      (station.captureDate === best.captureDate && dist < bestDist)
    ) {
      best = station;
      bestDist = dist;
    }
  }
  return { station: best, dist: bestDist };
}

function pickString(rec: Record<string, unknown>, keys: readonly string[], fallback = ''): string {
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === 'string' && value.length > 0) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return fallback;
}

function pickNumber(rec: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

/**
 * Flexible station-list parser. Accepts either:
 *   - a flat top-level array: `[{ sid, x, z, ... }, ...]`, or
 *   - a wrapped object: `{ stations: [...], generatedAt?, schema?, ... }`
 *     (also `items` / `data` arrays; any extra metadata keys are ignored).
 *
 * Alias normalization:
 *   sid        ← sid ?? panoId ?? stationSid ?? stationId ?? ID
 *   x          ← x ?? local_x ?? worldX
 *   z          ← z ?? local_z ?? worldZ
 *   roadName   ← roadName ?? road_name ?? road ?? ''
 *   captureDate← captureDate ?? capture_date ?? latest_date_exact ?? latest_date ?? date ?? ''
 *   moveDir    ← moveDir ?? move_dir ?? heading ?? headingDeg ?? 0
 * Invalid records (missing sid / non-finite x or z) are skipped. Evaluated
 * against `public/assets/streetview-stations.json` (`{ stations: [...] }`,
 * 1,120 rows with `sid,x,z,lon,lat,roadName,captureDate,moveDir,headingDeg`)
 * as well as minimal `{ panoId, worldX, worldZ }` / flat-array payloads.
 */
export function normalizeStreetviewStations(input: unknown): StreetviewStation[] {
  let rawList: unknown = input;
  if (rawList && !Array.isArray(rawList) && typeof rawList === 'object') {
    const wrapper = rawList as Record<string, unknown>;
    if (Array.isArray(wrapper.stations)) rawList = wrapper.stations;
    else if (Array.isArray(wrapper.items)) rawList = wrapper.items;
    else if (Array.isArray(wrapper.data)) rawList = wrapper.data;
    else return [];
  }
  if (!Array.isArray(rawList)) return [];

  const out: StreetviewStation[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const sid = pickString(rec, ['sid', 'panoId', 'stationSid', 'stationId', 'ID']);
    const x = pickNumber(rec, ['x', 'local_x', 'worldX']);
    const z = pickNumber(rec, ['z', 'local_z', 'worldZ']);
    if (!sid || x === undefined || z === undefined) continue;
    const roadName = pickString(rec, ['roadName', 'road_name', 'road']);
    const captureDate = pickString(rec, [
      'captureDate',
      'capture_date',
      'latest_date_exact',
      'latest_date',
      'date',
    ]);
    const moveDir = pickNumber(rec, ['moveDir', 'move_dir', 'heading', 'headingDeg']) ?? 0;
    out.push({ sid, x, z, roadName, captureDate, moveDir });
  }
  return out;
}

export interface StreetviewTileRef {
  row: number;
  col: number;
  /** Stitched (possibly wrapped) column index; `col === colIndex mod tileCols`. */
  colIndex: number;
}

export interface StreetviewCropGeometry {
  z: StreetviewTileZoom;
  equirectWidth: number;
  equirectHeight: number;
  tileSize: number;
  tileCols: number;
  tileRows: number;
  bearingDeg: number;
  imageYawDeg: number;
  uCenter: number;
  cropLeft: number;
  cropTop: number;
  cropWidth: number;
  cropHeight: number;
  tiles: StreetviewTileRef[];
}

/**
 * Compute the level-horizon 96° HFOV crop window and the exact set of Baidu
 * tiles required to paint it into a 360×228 canvas.
 *
 * `z = 3`: 4 cols × 2 rows of 512 px tiles (2048×1024 equirect, horizon 512).
 * `z = 2`: 2 cols × 1 row of 512 px tiles (1024×512 equirect, horizon 256).
 */
export function computeStreetviewCropGeometry(
  station: Pick<StreetviewStation, 'moveDir'>,
  thetaDeg: number,
  z: StreetviewTileZoom = 3,
): StreetviewCropGeometry {
  const tileSize = STREETVIEW_TILE_SIZE;
  const tileCols = z === 3 ? 4 : 2;
  const tileRows = z === 3 ? 2 : 1;
  const equirectWidth = tileSize * tileCols;
  const equirectHeight = tileSize * tileRows;

  const bearingDeg = ((thetaDeg % 360) + 360) % 360;
  const imageYawDeg = computeStreetviewImageYawDeg(bearingDeg, station.moveDir);
  const uCenter = computeStreetviewUCenter(imageYawDeg);

  const cropWidth = equirectWidth * (STREETVIEW_HFOV_DEG / 360);
  const cropHeight = cropWidth * (STREETVIEW_VIEW_HEIGHT / STREETVIEW_VIEW_WIDTH);
  const cropLeft = uCenter * equirectWidth - cropWidth / 2;
  const desiredTop = equirectHeight * STREETVIEW_HORIZON_BIAS - cropHeight / 2;
  const cropTop = Math.min(Math.max(desiredTop, 0), equirectHeight - cropHeight);

  const startCol = Math.floor(cropLeft / tileSize);
  const endCol = Math.floor((cropLeft + cropWidth - 1e-6) / tileSize);
  const startRow = Math.max(0, Math.floor(cropTop / tileSize));
  const endRow = Math.min(
    tileRows - 1,
    Math.floor((cropTop + cropHeight - 1e-6) / tileSize),
  );

  const tiles: StreetviewTileRef[] = [];
  const seen = new Set<string>();
  for (let ci = startCol; ci <= endCol; ci += 1) {
    const col = ((ci % tileCols) + tileCols) % tileCols;
    for (let row = startRow; row <= endRow; row += 1) {
      const key = `${row}_${col}`;
      if (seen.has(key)) continue;
      seen.add(key);
      tiles.push({ row, col, colIndex: ci });
    }
  }

  return {
    z,
    equirectWidth,
    equirectHeight,
    tileSize,
    tileCols,
    tileRows,
    bearingDeg,
    imageYawDeg,
    uCenter,
    cropLeft,
    cropTop,
    cropWidth,
    cropHeight,
    tiles,
  };
}

/* -------------------------------------------------------------------------- */
/*  Styles                                                                    */
/* -------------------------------------------------------------------------- */

const STREETVIEW_SHEET = `
.sv-ref {
  position: fixed;
  right: 18px;
  bottom: 72px;
  z-index: 35;
  box-sizing: border-box;
  width: min(362px, calc(100vw - 16px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 14px;
  border: 1px solid rgba(148, 163, 184, 0.3);
  background: rgba(15, 23, 42, 0.84);
  -webkit-backdrop-filter: blur(12px) saturate(150%);
  backdrop-filter: blur(12px) saturate(150%);
  box-shadow: 0 14px 34px rgba(2, 6, 23, 0.48), inset 0 1px 0 rgba(255, 255, 255, 0.07);
  color: #e2e8f0;
  font-family: 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, -apple-system, 'Segoe UI', sans-serif;
  font-size: 12px;
  line-height: 1.35;
  text-align: left;
  pointer-events: auto;
  user-select: none;
  -webkit-user-select: none;
}
.sv-ref[hidden] { display: none !important; }
.sv-ref-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 8px 7px 12px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(2, 6, 23, 0.28);
}
.sv-ref-title-wrap {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1 1 auto;
}
.sv-ref-dot {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #38bdf8;
  box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.18), 0 0 8px rgba(56, 189, 248, 0.75);
  animation: sv-ref-pulse 2.4s ease-in-out infinite;
}
.sv-ref-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: #f1f5f9;
}
.sv-ref-head-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
.sv-ref-bearing {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 62px;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid rgba(56, 189, 248, 0.34);
  background: rgba(56, 189, 248, 0.14);
  color: #bae6fd;
  font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.02em;
  white-space: nowrap;
}
.sv-ref-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: #94a3b8;
  font: 600 16px/1 system-ui, sans-serif;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.sv-ref-close:hover {
  background: rgba(148, 163, 184, 0.2);
  color: #f8fafc;
}
.sv-ref-close:focus-visible {
  outline: 2px solid #38bdf8;
  outline-offset: 1px;
}
.sv-ref-stage {
  position: relative;
  width: 100%;
  background: #0b1220;
  overflow: hidden;
}
.sv-ref-canvas {
  display: block;
  width: 100%;
  max-width: 360px;
  height: auto;
  aspect-ratio: 360 / 228;
  background: radial-gradient(circle at 50% 42%, #1e293b 0%, #0b1220 72%);
}
.sv-ref-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 14px;
  pointer-events: none;
  text-align: center;
  color: #cbd5e1;
  font-size: 11px;
  letter-spacing: 0.04em;
  text-shadow: 0 1px 3px rgba(2, 6, 23, 0.85);
  background: linear-gradient(110deg, rgba(15, 23, 42, 0.78) 22%, rgba(30, 41, 59, 0.52) 42%, rgba(15, 23, 42, 0.78) 62%);
  background-size: 220% 100%;
  animation: sv-ref-shimmer 1.5s linear infinite;
}
.sv-ref-overlay[hidden] { display: none !important; }
.sv-ref-overlay[data-mode='offline'] {
  animation: none;
  background: rgba(15, 23, 42, 0.84);
  color: #fca5a5;
}
.sv-ref-foot {
  padding: 6px 12px 7px;
  border-top: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(2, 6, 23, 0.34);
  color: #cbd5e1;
  font-size: 11px;
  letter-spacing: 0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
@keyframes sv-ref-pulse {
  0%, 100% { opacity: 0.7; }
  50% { opacity: 1; }
}
@keyframes sv-ref-shimmer {
  0% { background-position: 120% 0; }
  100% { background-position: -120% 0; }
}
@media (max-width: 440px) {
  .sv-ref {
    right: 8px;
    left: 8px;
    bottom: 58px;
    width: auto;
    max-width: 362px;
    margin-left: auto;
  }
}
@media (prefers-reduced-motion: reduce) {
  .sv-ref-dot { animation: none; }
  .sv-ref-overlay { animation: none; }
  .sv-ref-close { transition: none; }
}
`;

function ensureStreetviewReferenceStyle(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STREETVIEW_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STREETVIEW_STYLE_ID;
  style.textContent = STREETVIEW_SHEET;
  document.head.appendChild(style);
}

/* -------------------------------------------------------------------------- */
/*  Panel                                                                     */
/* -------------------------------------------------------------------------- */

type TileStatus = 'ready' | 'pending' | 'failed';
type OverlayMode = 'hidden' | 'loading' | 'offline';

function tileKey(sid: string, z: StreetviewTileZoom, row: number, col: number): string {
  return `${sid}|${z}|${row}_${col}`;
}

export class StreetviewReferencePanel {
  readonly element: HTMLDivElement;

  private readonly mount: HTMLElement | null;
  private readonly auditMode: boolean;
  private readonly onToggle: ((open: boolean) => void) | undefined;
  private readonly stationsUrl: string;

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly canvasScale: number;
  private readonly bearingEl: HTMLElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly overlayEl: HTMLElement;
  private readonly overlayTextEl: HTMLElement;
  private readonly footerEl: HTMLElement;

  private openState = false;
  private disposed = false;
  private rafId = 0;

  private stations: readonly StreetviewStation[] = EMBEDDED_STREETVIEW_STATIONS;
  private stationsRequested = false;

  /** Latest pose — scalar fields only so collapsed `update()` is allocation-free. */
  private hasPose = false;
  private poseX = 0;
  private poseZ = 0;
  private poseYaw = 0;
  private poseRoadName = '';

  private currentStation: StreetviewStation | null = null;
  private currentDist = 0;

  private renderedStationSid = '';
  private renderedHeadingDeg = 0;
  private hasRendered = false;

  private lastBearingLabel = '';
  private footerStation: StreetviewStation | null = null;
  private lastFooterDist = -1;

  private overlayMode: OverlayMode = 'hidden';
  private offline = false;

  /** Loaded tile images, LRU by insertion order (max 48). */
  private readonly tileCache = new Map<string, HTMLImageElement>();
  /** In-flight tile images keyed like `tileCache`. */
  private readonly pendingTiles = new Map<string, HTMLImageElement>();
  /** Tile keys that errored — never re-requested until an offline retry. */
  private readonly failedTiles = new Set<string>();
  /** Stations whose z=3 tiles errored — fall back to z=2 (1024×512). */
  private readonly forceZ2 = new Set<string>();

  private readonly handleCloseClick = (): void => {
    this.close();
    this.closeButton.blur();
  };

  private readonly handleCloseKeyDown = (event: KeyboardEvent): void => {
    // Keep Space from reaching the bike bell while the close button is focused.
    if (event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      this.close();
    }
  };

  private readonly handleWindowKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && this.openState) this.close();
  };

  constructor(options: StreetviewReferenceOptions = {}) {
    this.auditMode = options.auditMode ?? false;
    this.onToggle = options.onToggle;
    this.stationsUrl = options.stationsUrl ?? STREETVIEW_STATIONS_URL;
    ensureStreetviewReferenceStyle();

    const root = document.createElement('div');
    root.className = 'sv-ref';
    root.hidden = true;
    root.style.display = 'none';
    root.dataset.open = 'false';
    root.dataset.audit = this.auditMode ? 'true' : 'false';
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', '百度街景同机位对照');
    root.innerHTML = `
      <div class="sv-ref-head">
        <div class="sv-ref-title-wrap">
          <span class="sv-ref-dot" aria-hidden="true"></span>
          <span class="sv-ref-title">鱼台真实百度街景 · 同机位对照</span>
        </div>
        <div class="sv-ref-head-right">
          <span class="sv-ref-bearing" aria-label="当前朝向">000° 北</span>
          <button class="sv-ref-close" type="button" aria-label="关闭实景对照" title="关闭实景对照（Esc）">×</button>
        </div>
      </div>
      <div class="sv-ref-stage">
        <canvas class="sv-ref-canvas" role="img" aria-label="百度街景同机位实景画面"></canvas>
        <div class="sv-ref-overlay" data-mode="hidden" hidden>
          <span class="sv-ref-overlay-text">正在加载百度实景…</span>
        </div>
      </div>
      <div class="sv-ref-foot">百度实景 · 等待定位…</div>
    `;

    this.element = root;
    this.canvas = root.querySelector<HTMLCanvasElement>('.sv-ref-canvas')!;
    this.ctx = this.canvas.getContext('2d');
    this.bearingEl = root.querySelector<HTMLElement>('.sv-ref-bearing')!;
    this.closeButton = root.querySelector<HTMLButtonElement>('.sv-ref-close')!;
    this.overlayEl = root.querySelector<HTMLElement>('.sv-ref-overlay')!;
    this.overlayTextEl = root.querySelector<HTMLElement>('.sv-ref-overlay-text')!;
    this.footerEl = root.querySelector<HTMLElement>('.sv-ref-foot')!;

    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    this.canvasScale = Math.max(1, Math.min(dpr, 2));
    this.canvas.width = Math.round(STREETVIEW_VIEW_WIDTH * this.canvasScale);
    this.canvas.height = Math.round(STREETVIEW_VIEW_HEIGHT * this.canvasScale);
    this.paintBackdrop();

    this.closeButton.addEventListener('click', this.handleCloseClick);
    this.closeButton.addEventListener('keydown', this.handleCloseKeyDown);
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this.handleWindowKeyDown);
    }

    this.mount = options.mount ?? (typeof document !== 'undefined' ? document.body : null);
    if (this.mount) this.mount.appendChild(root);
  }

  get isOpen(): boolean {
    return this.openState;
  }

  open(): void {
    if (this.disposed || this.openState) return;
    this.openState = true;
    if (this.offline) {
      // Retry all tiles after a previous offline failure.
      this.offline = false;
      this.failedTiles.clear();
      this.forceZ2.clear();
      this.hasRendered = false;
    }
    this.element.hidden = false;
    this.element.style.display = '';
    this.element.dataset.open = 'true';
    this.ensureStationsLoaded();
    if (this.hasPose) {
      this.syncPose(true);
    } else {
      this.updateFooter();
    }
    this.onToggle?.(true);
  }

  close(): void {
    if (this.disposed || !this.openState) return;
    this.openState = false;
    this.element.hidden = true;
    this.element.style.display = 'none';
    this.element.dataset.open = 'false';
    if (this.rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
    }
    this.rafId = 0;
    this.onToggle?.(false);
  }

  toggle(): boolean {
    if (this.openState) {
      this.close();
      return false;
    }
    this.open();
    return true;
  }

  update(pose: StreetviewPose): void {
    if (this.disposed) return;
    // Collapsed hot path: store scalars/references only — no allocations,
    // no DOM reads/writes, no network.
    this.poseX = pose.x;
    this.poseZ = pose.z;
    this.poseYaw = pose.yaw;
    this.poseRoadName = pose.roadName ?? '';
    this.hasPose = true;
    if (!this.openState) return;
    this.syncPose(false);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.openState = false;
    if (this.rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
    }
    this.rafId = 0;
    this.closeButton.removeEventListener('click', this.handleCloseClick);
    this.closeButton.removeEventListener('keydown', this.handleCloseKeyDown);
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleWindowKeyDown);
    }
    for (const img of this.pendingTiles.values()) {
      img.onload = null;
      img.onerror = null;
    }
    this.pendingTiles.clear();
    this.tileCache.clear();
    this.failedTiles.clear();
    this.forceZ2.clear();
    this.element.remove();
  }

  /* ---------------------------------------------------------------------- */
  /*  Station list (lazy async load + fallback)                             */
  /* ---------------------------------------------------------------------- */

  private ensureStationsLoaded(): void {
    if (this.stationsRequested) return;
    this.stationsRequested = true;
    const url = this.stationsUrl;
    if (!url || typeof fetch !== 'function') return;
    let request: Promise<Response>;
    try {
      request = fetch(url);
    } catch {
      return;
    }
    request
      .then((response) => (response && response.ok ? response.json() : null))
      .then((data: unknown) => {
        if (this.disposed || data == null) return;
        const parsed = normalizeStreetviewStations(data);
        if (parsed.length === 0) return;
        if (this.sameStationList(parsed)) return;
        this.stations = parsed;
        if (this.openState && this.hasPose) this.syncPose(true);
      })
      .catch(() => {
        /* Network/404/parse failure — keep the built-in 54 stations. */
      });
  }

  private sameStationList(next: readonly StreetviewStation[]): boolean {
    if (next.length !== this.stations.length) return false;
    for (let i = 0; i < next.length; i += 1) {
      const a = this.stations[i]!;
      const b = next[i]!;
      if (
        a.sid !== b.sid ||
        a.x !== b.x ||
        a.z !== b.z ||
        a.roadName !== b.roadName ||
        a.captureDate !== b.captureDate ||
        a.moveDir !== b.moveDir
      ) {
        return false;
      }
    }
    return true;
  }

  private hasStationSid(sid: string): boolean {
    for (let i = 0; i < this.stations.length; i += 1) {
      if (this.stations[i]!.sid === sid) return true;
    }
    return false;
  }

  /* ---------------------------------------------------------------------- */
  /*  Pose sync + throttle                                                  */
  /* ---------------------------------------------------------------------- */

  private syncPose(force: boolean): void {
    if (!this.hasPose) return;
    const thetaDeg = yawToCompassBearingDeg(this.poseYaw);
    this.updateBearingBadge(thetaDeg);

    let cur = this.currentStation;
    if (cur && !this.hasStationSid(cur.sid)) cur = null;

    const nearest = findNearestStreetviewStation(this.stations, this.poseX, this.poseZ);
    let stationChanged = false;

    if (!nearest) {
      stationChanged = cur !== null;
      cur = null;
      this.currentDist = 0;
    } else if (!cur) {
      cur = nearest.station;
      this.currentDist = nearest.dist;
      stationChanged = true;
    } else if (cur.sid === nearest.station.sid) {
      this.currentDist = nearest.dist;
    } else {
      const curDist = distanceToStreetviewStation(cur, this.poseX, this.poseZ);
      if (
        shouldSwitchStreetviewStation(
          cur.sid,
          curDist,
          nearest.station.sid,
          nearest.dist,
          cur.captureDate,
          nearest.station.captureDate,
        )
      ) {
        // Switch when closer by ≥ 3 m, or when a newer capture wins within 20 m.
        cur = nearest.station;
        this.currentDist = nearest.dist;
        stationChanged = true;
      } else {
        this.currentDist = curDist;
      }
    }
    this.currentStation = cur;
    this.updateFooter();

    if (!cur) return;
    const renderNeeded =
      force ||
      !this.hasRendered ||
      stationChanged ||
      this.renderedStationSid !== cur.sid ||
      angularDiffDeg(thetaDeg, this.renderedHeadingDeg) > STREETVIEW_HEADING_THROTTLE_DEG;
    if (renderNeeded) this.renderNow(thetaDeg);
  }

  private updateBearingBadge(thetaDeg: number): void {
    const label = formatBearingLabel(thetaDeg);
    if (label === this.lastBearingLabel) return;
    this.lastBearingLabel = label;
    this.bearingEl.textContent = label;
  }

  private updateFooter(): void {
    const station = this.hasPose ? this.currentStation : null;
    const distRounded = station ? Math.round(this.currentDist) : -1;
    if (station === this.footerStation && distRounded === this.lastFooterDist) return;
    this.footerStation = station;
    this.lastFooterDist = distRounded;
    let text: string;
    if (!this.hasPose) {
      text = '百度实景 · 等待定位…';
    } else if (!station) {
      text = '百度实景 · 附近暂无实景采样点';
    } else {
      const road = station.roadName || this.poseRoadName || '鱼台道路';
      const date = formatStreetviewCaptureDate(station.captureDate);
      const dateLabel = date ? ` (${date})` : '';
      text = `百度实景 · ${road}${dateLabel} · 距采样点 ${distRounded}m`;
    }
    this.footerEl.textContent = text;
  }

  /* ---------------------------------------------------------------------- */
  /*  Rendering + tile loading                                              */
  /* ---------------------------------------------------------------------- */

  private paintBackdrop(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.setTransform(this.canvasScale, 0, 0, this.canvasScale, 0, 0);
    ctx.fillStyle = '#0b1220';
    ctx.fillRect(0, 0, STREETVIEW_VIEW_WIDTH, STREETVIEW_VIEW_HEIGHT);
  }

  private renderNow(thetaDeg: number): void {
    const station = this.currentStation;
    if (!station || !this.openState || !this.ctx || this.disposed) return;
    this.renderedStationSid = station.sid;
    this.renderedHeadingDeg = thetaDeg;
    this.hasRendered = true;
    this.drawFrame(station, thetaDeg, false);
  }

  private scheduleRender(): void {
    if (!this.openState || !this.hasPose || this.disposed) return;
    if (this.rafId) return;
    if (typeof requestAnimationFrame === 'function') {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = 0;
        if (this.openState && this.hasPose && !this.disposed && this.currentStation) {
          this.renderNow(yawToCompassBearingDeg(this.poseYaw));
        }
      });
    } else {
      this.renderNow(yawToCompassBearingDeg(this.poseYaw));
    }
  }

  private drawFrame(
    station: StreetviewStation,
    thetaDeg: number,
    fallbackTried: boolean,
  ): void {
    if (!this.ctx) return;
    const z: StreetviewTileZoom = fallbackTried || this.forceZ2.has(station.sid) ? 2 : 3;
    const geom = computeStreetviewCropGeometry(station, thetaDeg, z);

    let pending = 0;
    let failed = 0;
    for (const tile of geom.tiles) {
      const status = this.requestTile(station.sid, z, tile.row, tile.col);
      if (status === 'pending') pending += 1;
      else if (status === 'failed') failed += 1;
    }

    if (failed > 0 && z === 3) {
      // Any z=3 tile error → degrade this station to z=2 (1024×512) once.
      this.forceZ2.add(station.sid);
      this.drawFrame(station, thetaDeg, true);
      return;
    }

    this.paintGeometry(station.sid, z, geom);

    if (z === 2 && failed > 0 && failed >= geom.tiles.length) {
      this.offline = true;
      this.setOverlay('offline');
    } else if (pending > 0) {
      this.setOverlay('loading');
    } else {
      this.setOverlay('hidden');
    }
  }

  private paintGeometry(
    sid: string,
    z: StreetviewTileZoom,
    geom: StreetviewCropGeometry,
  ): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const cssW = STREETVIEW_VIEW_WIDTH;
    const cssH = STREETVIEW_VIEW_HEIGHT;
    ctx.setTransform(this.canvasScale, 0, 0, this.canvasScale, 0, 0);
    ctx.fillStyle = '#0b1220';
    ctx.fillRect(0, 0, cssW, cssH);

    const {
      cropLeft,
      cropTop,
      cropWidth,
      cropHeight,
      tileSize,
      tileCols,
      tileRows,
    } = geom;
    const startCol = Math.floor(cropLeft / tileSize);
    const endCol = Math.floor((cropLeft + cropWidth - 1e-6) / tileSize);
    const startRow = Math.max(0, Math.floor(cropTop / tileSize));
    const endRow = Math.min(
      tileRows - 1,
      Math.floor((cropTop + cropHeight - 1e-6) / tileSize),
    );
    // Tiny overdraw hides sub-pixel seams between adjacent 512 px tiles.
    const seamOverlap = 0.6;

    for (let ci = startCol; ci <= endCol; ci += 1) {
      const stitchX0 = ci * tileSize;
      const ix0 = Math.max(cropLeft, stitchX0);
      const ix1 = Math.min(cropLeft + cropWidth, stitchX0 + tileSize);
      if (ix1 <= ix0) continue;
      const col = ((ci % tileCols) + tileCols) % tileCols;
      const dx = ((ix0 - cropLeft) / cropWidth) * cssW;
      const dw = ((ix1 - ix0) / cropWidth) * cssW;

      for (let row = startRow; row <= endRow; row += 1) {
        const img = this.touchCachedTile(tileKey(sid, z, row, col));
        if (!img) continue;
        const stitchY0 = row * tileSize;
        const iy0 = Math.max(cropTop, stitchY0);
        const iy1 = Math.min(cropTop + cropHeight, stitchY0 + tileSize);
        if (iy1 <= iy0) continue;
        const dy = ((iy0 - cropTop) / cropHeight) * cssH;
        const dh = ((iy1 - iy0) / cropHeight) * cssH;
        ctx.drawImage(
          img,
          ix0 - stitchX0,
          iy0 - stitchY0,
          ix1 - ix0,
          iy1 - iy0,
          dx,
          dy,
          dw + seamOverlap,
          dh + seamOverlap,
        );
      }
    }
  }

  private setOverlay(mode: OverlayMode): void {
    if (this.overlayMode === mode) return;
    this.overlayMode = mode;
    this.overlayEl.dataset.mode = mode;
    if (mode === 'hidden') {
      this.overlayEl.hidden = true;
      return;
    }
    this.overlayEl.hidden = false;
    this.overlayTextEl.textContent =
      mode === 'loading' ? '正在加载百度实景…' : '百度实景暂不可用（离线）';
  }

  private touchCachedTile(key: string): HTMLImageElement | undefined {
    const img = this.tileCache.get(key);
    if (!img) return undefined;
    // Refresh LRU order.
    this.tileCache.delete(key);
    this.tileCache.set(key, img);
    return img;
  }

  private storeCachedTile(key: string, img: HTMLImageElement): void {
    this.tileCache.delete(key);
    this.tileCache.set(key, img);
    while (this.tileCache.size > STREETVIEW_TILE_CACHE_MAX) {
      const oldest = this.tileCache.keys().next().value;
      if (oldest === undefined) break;
      this.tileCache.delete(oldest);
    }
  }

  private requestTile(
    sid: string,
    z: StreetviewTileZoom,
    row: number,
    col: number,
  ): TileStatus {
    const key = tileKey(sid, z, row, col);
    if (this.tileCache.has(key)) return 'ready';
    if (this.failedTiles.has(key)) return 'failed';
    if (this.pendingTiles.has(key)) return 'pending';
    if (typeof Image === 'undefined') {
      this.failedTiles.add(key);
      return 'failed';
    }
    const img = new Image();
    // Baidu CDN omits CORS headers — never set crossOrigin; we only draw to
    // canvas and never read pixels back, so untainted drawing is unnecessary.
    img.decoding = 'async';
    this.pendingTiles.set(key, img);
    img.onload = () => {
      this.pendingTiles.delete(key);
      if (this.disposed) return;
      this.storeCachedTile(key, img);
      this.scheduleRender();
    };
    img.onerror = () => {
      this.pendingTiles.delete(key);
      if (this.disposed) return;
      this.failedTiles.add(key);
      if (z === 3) this.forceZ2.add(sid);
      this.scheduleRender();
    };
    img.src = buildBaiduStreetviewTileUrl(sid, row, col, z);
    return 'pending';
  }
}

export function createStreetviewReferencePanel(
  options?: StreetviewReferenceOptions,
): StreetviewReferencePanel {
  return new StreetviewReferencePanel(options);
}
