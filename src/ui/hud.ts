/**
 * Minimal glassmorphism riding HUD for Bike Around Yutai.
 *
 * Layout:
 *   - Top-left glass card: live road name + heading ("湖陵二路 · 向南") with a
 *     compact compass bearing badge, speed (km/h), bridge slope hint, status
 *     chips (brake/sprint mode, automatic dusk/golden headlight state, real
 *     street-view facade badge), and action pills — time-of-day (T), aerial
 *     170 m city-map (M / Tab), mute (U) — plus key hints (C camera · R reset ·
 *     Space/B bell · 1–6 landmark teleports · Tab aerial · V streetview
 *     comparison).
 *   - Right edge, just beneath the 180 px minimap (top: 210px): a standalone
 *     translucent pill 「实景对照 [V]」 that toggles the collapsed-by-default
 *     Baidu real-streetview same-position comparison window
 *     (`./streetviewReference`). Zero network requests until opened.
 *   - Bottom-left capsules: one-click landmark teleports (1 孝贤广场, 2 西支河桥,
 *     3 人民商场, 4 县政府, 5 市民中心, 6 鱼新一路 · 中石化) with 1–6 keycap
 *     badges.
 *   - Bottom-right: compact control legend.
 *   - Top-centre: soft boundary warning + transient toast.
 *
 * Keybinding reference (verified against src/main.ts / cameraRig / bikeHandlebar / physics):
 *   W/S (↑/↓) pedal·brake/reverse · A/D (←/→) steer · Shift sprint · Space/B bell ·
 *   C camera (车把第一人称 ↔ 自由巡航第三人称) · V 实景对照 (展开/收起真实街景
 *   同机位对照窗) · M / Tab 170 m aerial map ·
 *   T time of day (☀ 午后暖阳 → 🌇 黄金落日 → 🌆 华灯初上) · U mute ·
 *   R reset · 1–6 landmark teleport. The front LED headlight turns on
 *   automatically in golden hour (25 %) / dusk (100 %); the headlight chip reflects it.
 *
 * `?bot=audit` (or `auditMode: true`) hides non-essential chrome via the
 * `.hud-occluder` items so screenshots stay unobstructed, keeping only the
 * road name, speed and any warnings.
 *
 * Road-name truthfulness (Wave 12.1): `update()` resolves the badge through a
 * zero-allocation real-Yutai corridor / landmark-zone override with a
 * heading-aware junction tie-break (孝贤大道 / 湖陵二路 spine split at z=-700,
 * 观鱼大街, 湖陵三路, 建设路, 鱼新一路 / 二路, 湖陵一路 / 四路, 古亭老街,
 * 西支河大桥) so HUD names match the Baidu ground-truth poses. On-bridge
 * grades inside the 4.9 % 西支河大桥 approach ramp report 「桥面」 (real deck is
 * flat) instead of a false 「上坡 +4.9%」.
 *
 * HUD buttons blur on activation and intercept Space (QA-10) so driving keys
 * — Space bell, Tab aerial — always reach the bike after a HUD click; Enter
 * activation stays available for keyboard users.
 *
 * `update()` performs zero layout reads and only writes DOM properties whose
 * value actually changed (cached strings / quantized numbers).
 *
 * No framework dependencies — plain DOM + injected scoped CSS.
 */

import type { BikeState } from '../physics/bikePhysics';
import { createStreetviewReferencePanel, type StreetviewReferencePanel } from './streetviewReference';

export interface HudLandmark {
  id: string;
  /** Full name shown in the toast / accessibility label. */
  name: string;
  /** Short capsule label (defaults to `name`). */
  shortName?: string;
  x: number;
  z: number;
  /** Optional facing yaw applied on teleport. */
  yaw?: number;
  /** Capsule dot colour (CSS colour). */
  color?: string;
}

/**
 * Fallback landmark teleport capsules mirroring `LANDMARK_ORDER` + the extra
 * 鱼新一路 · 中石化 corridor in `src/main.ts` (1–6 keycap order). Coordinates
 * are the shipped hero focal points in local ENU metres (origin = 孝贤广场中心):
 * `LANDMARK_SPAWN_TARGETS[*].focal` and `computeYuxinSinopecSpawn().viewX/Z`.
 * `src/main.ts` always passes the assembled landmark list via
 * `HudOptions.landmarks`; these defaults keep standalone HUD usage in sync
 * with the runtime.
 */
export const DEFAULT_LANDMARKS: readonly HudLandmark[] = [
  { id: 'xiaoxian_square', name: '孝贤广场', shortName: '孝贤广场', x: 38, z: 0, yaw: 0, color: '#ffd166' },
  { id: 'huling2_xizhi_bridge', name: '湖陵二路西支河桥', shortName: '西支河桥', x: 14.61, z: 197.47, yaw: Math.PI, color: '#6fd6ff' },
  { id: 'renmin_plaza_feiyue_era', name: '人民商场 / 飞跃时代广场商圈', shortName: '人民商场', x: 480.18, z: 770, yaw: -Math.PI / 2, color: '#ff9f7a' },
  { id: 'yutai_county_government', name: '鱼台县人民政府', shortName: '县政府', x: 28.62, z: -895.63, yaw: 0, color: '#ff6b6b' },
  { id: 'yutai_civic_center', name: '鱼台市民中心', shortName: '市民中心', x: 30.49, z: -1143.04, yaw: 0, color: '#a7f3a0' },
  { id: 'yuxin_sinopec', name: '鱼新一路 · 中石化', shortName: '鱼新一路 · 中石化', x: 451, z: 622.35, yaw: -1.5059, color: '#ffb56b' },
];

/** Loose structural shape accepted from City IR landmark records. */
export interface HudLandmarkLike {
  id?: string;
  name?: string | null;
  name_zh?: string | null;
  shortName?: string;
  /** Local planar [x_east, z_south] metres (City IR `LandmarkRecord.position`). */
  position?: readonly [number, number] | null;
  /** Alternative anchor [x, y, z] from assembled landmark records. */
  anchor_xyz?: readonly [number, number, number] | null;
  yaw?: number;
  yaw_rad?: number;
  color?: string;
}

/**
 * Convert a City IR / assembled landmark record into a HudLandmark.
 * Returns null when no finite planar position is available.
 */
export function toHudLandmark(record: HudLandmarkLike, index = 0): HudLandmark | null {
  const x = record.position ? record.position[0] : record.anchor_xyz ? record.anchor_xyz[0] : undefined;
  const z = record.position ? record.position[1] : record.anchor_xyz ? record.anchor_xyz[2] : undefined;
  if (x === undefined || z === undefined || !Number.isFinite(x) || !Number.isFinite(z)) return null;
  const name = record.name ?? record.name_zh ?? record.id ?? `地标 ${index + 1}`;
  return {
    id: record.id ?? `landmark-${index}`,
    name,
    shortName: record.shortName ?? name,
    x,
    z,
    yaw: record.yaw ?? record.yaw_rad,
    color: record.color,
  };
}

/** Time-of-day presets mirrored from the environment system (kept local to avoid UI→world coupling). */
export type HudTimeOfDay = 'afternoon' | 'golden' | 'dusk';

/** HUD cycle order for the time-of-day pill (T). */
export const HUD_TIME_OF_DAY_ORDER: readonly HudTimeOfDay[] = Object.freeze([
  'afternoon',
  'golden',
  'dusk',
]);

/** Compact pill labels per preset. */
export const HUD_TIME_OF_DAY_LABELS: Readonly<Record<HudTimeOfDay, string>> = Object.freeze({
  afternoon: '☀ 午后暖阳',
  golden: '🌇 黄金落日',
  dusk: '🌆 华灯初上',
});

/** Maximum number of landmark capsules that carry a 1–6 digit shortcut badge. */
const HUD_TELEPORT_KEY_LIMIT = 6;

export const DEFAULT_CONTROLS_HINT =
  'W/S（↑/↓）蹬踏·刹车/倒车 · A/D（←/→）转向 · Shift 冲刺 · Space/B 车铃 · C 车把/巡航视角 · V 实景对照 · M/Tab 170m 航拍 · T 时段 · U 静音 · R 回起点 · 1–6 地标';

export interface HudOptions {
  /** Mount element; defaults to document.body. */
  mount?: HTMLElement;
  /** `?bot=audit` minimal mode. Defaults to URL query detection. */
  auditMode?: boolean;
  /** Landmark teleport capsule list. Defaults to DEFAULT_LANDMARKS. */
  landmarks?: readonly HudLandmark[];
  onTeleport?: (landmark: HudLandmark) => void;
  onMuteChange?: (muted: boolean) => void;
  /** Fired when the time-of-day pill is clicked (T key is handled by the app). */
  onToggleTimeOfDay?: () => void;
  /** Fired when the aerial city-map button is clicked. */
  onToggleAerial?: () => void;
  initialMuted?: boolean;
  /** Initial time-of-day preset shown on the pill. Default 'afternoon'. */
  initialTimeOfDay?: HudTimeOfDay;
  /** Initial aerial-mode highlight state. Default false. */
  initialAerial?: boolean;
  /** Override the bottom-centre controls legend. */
  controlsHint?: string;
  /** Small eyebrow label on the top-left card. */
  brand?: string;
}

export interface HudUpdateData {
  state: BikeState;
  /** Optional current camera mode ('first' | 'orbit') for the view chip. */
  cameraMode?: string;
  /** Optional FPS shown in the card when provided. */
  fps?: number;
  /** Optional live planar pose feed (matches main.ts `hudScratch`); falls back to `state`. */
  x?: number;
  z?: number;
  heading?: number;
  roadName?: string;
}

const STYLE_ID = 'bike-yutai-hud-style';

const HUD_CSS = `
.hud-root {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 30;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;
  color: #f4f8fb;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
  user-select: none;
  --hud-glass-hi: rgba(20, 34, 48, 0.6);
  --hud-glass-lo: rgba(11, 20, 29, 0.36);
  --hud-line: rgba(255, 255, 255, 0.15);
  --hud-highlight: inset 0 1px 0 rgba(255, 255, 255, 0.14);
  --hud-shadow: 0 16px 40px rgba(3, 8, 13, 0.32), 0 2px 8px rgba(3, 8, 13, 0.16);
}
.hud-root * { box-sizing: border-box; }
.hud-card {
  position: absolute;
  top: 18px;
  left: 18px;
  min-width: 244px;
  max-width: 332px;
  padding: 14px 16px 12px;
  border-radius: 20px;
  background: linear-gradient(150deg, var(--hud-glass-hi) 0%, var(--hud-glass-lo) 100%);
  -webkit-backdrop-filter: blur(18px) saturate(160%);
  backdrop-filter: blur(18px) saturate(160%);
  border: 1px solid var(--hud-line);
  box-shadow: var(--hud-shadow), var(--hud-highlight);
  pointer-events: none;
  transition: border-color 0.45s ease, box-shadow 0.45s ease;
}
.hud-card::before {
  content: "";
  position: absolute;
  top: 0;
  left: 22px;
  right: 22px;
  height: 1px;
  background: linear-gradient(90deg, rgba(255, 255, 255, 0), rgba(255, 255, 255, 0.4), rgba(255, 255, 255, 0));
  pointer-events: none;
}
.hud-root[data-tod="golden"] .hud-card {
  border-color: rgba(255, 199, 128, 0.26);
  box-shadow: var(--hud-shadow), var(--hud-highlight), 0 0 34px -14px rgba(255, 163, 74, 0.55);
}
.hud-root[data-tod="dusk"] .hud-card {
  border-color: rgba(158, 170, 255, 0.28);
  box-shadow: var(--hud-shadow), var(--hud-highlight), 0 0 34px -14px rgba(126, 143, 255, 0.55);
}
.hud-brand {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.15em;
  color: rgba(232, 242, 250, 0.64);
  margin-bottom: 6px;
}
.hud-brand-text {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.hud-brand-text::before {
  content: "";
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #84e6b8;
  box-shadow: 0 0 8px rgba(132, 230, 184, 0.9);
}
.hud-fps {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 10px;
  letter-spacing: 0.02em;
  color: rgba(190, 235, 255, 0.78);
  white-space: nowrap;
}
.hud-fps[hidden] { display: none; }
.hud-road-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.hud-road {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 19px;
  font-weight: 650;
  line-height: 1.3;
  letter-spacing: 0.015em;
  text-shadow: 0 1px 12px rgba(0, 0, 0, 0.32);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.hud-compass {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px 3px 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.07);
  border: 1px solid rgba(255, 255, 255, 0.12);
  font-size: 10.5px;
  line-height: 1.2;
  color: rgba(238, 246, 252, 0.86);
  font-variant-numeric: tabular-nums;
}
.hud-compass-needle {
  display: inline-block;
  width: 0;
  height: 0;
  border-left: 3.5px solid transparent;
  border-right: 3.5px solid transparent;
  border-bottom: 8px solid #9fe3ff;
  filter: drop-shadow(0 0 4px rgba(120, 220, 255, 0.55));
  transform-origin: 50% 64%;
  transition: transform 0.2s cubic-bezier(0.22, 0.61, 0.36, 1);
  will-change: transform;
}
.hud-compass-cardinal {
  font-weight: 650;
  letter-spacing: 0.02em;
}
.hud-compass-deg {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 9.5px;
  color: rgba(214, 232, 244, 0.62);
}
.hud-speed-row {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  margin-top: 8px;
}
.hud-speed {
  display: flex;
  align-items: baseline;
  gap: 6px;
}
.hud-speed-value {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  font-size: 42px;
  font-weight: 700;
  line-height: 1;
  letter-spacing: -0.03em;
  min-width: 2ch;
  text-align: right;
  text-shadow: 0 2px 16px rgba(0, 0, 0, 0.35);
}
.hud-speed-unit {
  font-size: 12px;
  color: rgba(240, 248, 255, 0.62);
  letter-spacing: 0.04em;
}
.hud-tags {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 5px;
  padding-bottom: 3px;
  margin-left: auto;
}
.hud-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.35;
  letter-spacing: 0.01em;
  white-space: nowrap;
  background: rgba(255, 255, 255, 0.1);
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: rgba(244, 248, 251, 0.94);
}
.hud-chip[hidden] { display: none; }
.hud-chip--slope { background: rgba(255, 200, 96, 0.18); border-color: rgba(255, 205, 112, 0.38); color: #ffe2a6; }
.hud-chip--slope.is-down { background: rgba(120, 220, 255, 0.16); border-color: rgba(130, 220, 255, 0.36); color: #c8f1ff; }
.hud-chip--mode { background: rgba(160, 240, 200, 0.14); border-color: rgba(160, 240, 200, 0.32); color: #c9f7e2; }
.hud-chip--streetview { background: rgba(140, 225, 255, 0.13); border-color: rgba(140, 225, 255, 0.32); color: #cdeeff; }
.hud-chip--headlight { background: rgba(255, 214, 128, 0.16); border-color: rgba(255, 214, 128, 0.36); color: #ffe8b8; }
.hud-chip--headlight[data-level="full"] {
  background: rgba(255, 236, 196, 0.22);
  border-color: rgba(255, 236, 196, 0.5);
  color: #fff5dc;
  box-shadow: 0 0 12px rgba(255, 224, 150, 0.24);
}
.hud-actions {
  display: flex;
  align-items: center;
  gap: 6px 7px;
  margin-top: 11px;
  flex-wrap: wrap;
}
.hud-btn {
  pointer-events: auto;
  appearance: none;
  cursor: pointer;
  font: inherit;
  font-size: 11.5px;
  line-height: 1.25;
  color: #f4f8fb;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 7px 5px 10px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.095);
  border: 1px solid rgba(255, 255, 255, 0.17);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.09);
  transition: background 0.2s ease, transform 0.2s cubic-bezier(0.22, 0.61, 0.36, 1), border-color 0.2s ease, box-shadow 0.2s ease, filter 0.2s ease;
}
.hud-key {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 17px;
  height: 17px;
  padding: 0 4px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.12);
  border: 1px solid rgba(255, 255, 255, 0.18);
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 9.5px;
  font-weight: 650;
  line-height: 1;
  letter-spacing: 0;
  color: rgba(240, 248, 255, 0.86);
}
.hud-btn:focus-visible, .hud-capsule:focus-visible {
  outline: 2px solid rgba(140, 225, 255, 0.9);
  outline-offset: 2px;
}
.hud-btn.is-muted { color: rgba(255, 224, 224, 0.92); border-color: rgba(255, 160, 160, 0.38); background: rgba(255, 110, 110, 0.16); }
.hud-tod[data-tod="afternoon"] {
  background: rgba(255, 214, 150, 0.15);
  border-color: rgba(255, 214, 150, 0.34);
  color: #ffe9c6;
}
.hud-tod[data-tod="golden"] {
  background: rgba(255, 178, 96, 0.22);
  border-color: rgba(255, 190, 110, 0.52);
  color: #ffe4ba;
  box-shadow: 0 0 14px rgba(255, 170, 90, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.12);
}
.hud-tod[data-tod="dusk"] {
  background: rgba(146, 156, 255, 0.22);
  border-color: rgba(160, 170, 255, 0.52);
  color: #e1e4ff;
  box-shadow: 0 0 14px rgba(140, 150, 255, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.12);
}
.hud-btn.is-active,
.hud-aerial.is-active {
  background: rgba(111, 214, 255, 0.22);
  border-color: rgba(130, 220, 255, 0.55);
  color: #d6f5ff;
  box-shadow: 0 0 14px rgba(111, 214, 255, 0.26), inset 0 1px 0 rgba(255, 255, 255, 0.12);
}
.hud-btn:hover {
  filter: brightness(1.14);
  transform: translateY(-1px);
  border-color: rgba(255, 255, 255, 0.36);
  box-shadow: 0 6px 16px rgba(3, 8, 13, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.14);
}
.hud-btn:active {
  transform: translateY(0) scale(0.98);
}
.hud-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid rgba(255, 255, 255, 0.09);
  font-size: 10.5px;
  color: rgba(232, 242, 250, 0.58);
  letter-spacing: 0.02em;
}
.hud-cam-mode {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 10.5px;
  color: rgba(235, 245, 252, 0.74);
}
.hud-cam-mode[hidden] { display: none; }
.hud-keyhint {
  font-size: 10.5px;
  color: rgba(232, 242, 250, 0.56);
}
.hud-warning {
  position: absolute;
  top: 20px;
  left: 50%;
  transform: translateX(-50%) translateY(-6px);
  padding: 8px 16px;
  border-radius: 999px;
  font-size: 13px;
  white-space: nowrap;
  color: #ffe8b8;
  background: rgba(46, 34, 10, 0.55);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  border: 1px solid rgba(255, 205, 112, 0.42);
  box-shadow: 0 10px 26px rgba(10, 8, 0, 0.28);
  opacity: 0;
  transition: opacity 0.22s ease, transform 0.22s ease;
}
.hud-warning.is-visible { opacity: 1; transform: translateX(-50%) translateY(0); }
.hud-toast {
  position: absolute;
  top: 68px;
  left: 50%;
  transform: translateX(-50%) translateY(-6px);
  padding: 7px 15px;
  border-radius: 999px;
  font-size: 12.5px;
  white-space: nowrap;
  color: #f4f8fb;
  background: rgba(13, 22, 31, 0.6);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  border: 1px solid rgba(255, 255, 255, 0.16);
  box-shadow: 0 10px 26px rgba(3, 8, 13, 0.22);
  opacity: 0;
  transition: opacity 0.2s ease, transform 0.2s ease;
}
.hud-toast.is-visible { opacity: 1; transform: translateX(-50%) translateY(0); }
.hud-controls {
  position: absolute;
  right: 18px;
  bottom: 18px;
  padding: 8px 14px;
  border-radius: 16px;
  font-size: 10.5px;
  line-height: 1.65;
  letter-spacing: 0.02em;
  color: rgba(238, 246, 252, 0.78);
  background: rgba(12, 21, 30, 0.44);
  -webkit-backdrop-filter: blur(16px) saturate(150%);
  backdrop-filter: blur(16px) saturate(150%);
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 10px 28px rgba(3, 8, 13, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.1);
  max-width: min(42vw, 560px);
  text-align: left;
}
.hud-landmarks {
  position: absolute;
  left: 18px;
  bottom: 18px;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  max-width: min(54vw, 640px);
  pointer-events: none;
}
.hud-capsule {
  pointer-events: auto;
  appearance: none;
  cursor: pointer;
  font: inherit;
  font-size: 12.5px;
  font-weight: 550;
  line-height: 1.25;
  color: #f4f8fb;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 10px 7px 13px;
  border-radius: 999px;
  background: linear-gradient(145deg, rgba(20, 34, 48, 0.58), rgba(11, 20, 29, 0.38));
  -webkit-backdrop-filter: blur(16px) saturate(155%);
  backdrop-filter: blur(16px) saturate(155%);
  border: 1px solid rgba(255, 255, 255, 0.16);
  box-shadow: 0 10px 24px rgba(3, 8, 13, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.12);
  transition: background 0.2s ease, transform 0.2s cubic-bezier(0.22, 0.61, 0.36, 1), border-color 0.2s ease, box-shadow 0.2s ease;
  white-space: nowrap;
}
.hud-capsule::before {
  content: "";
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--dot, #ffd166);
  box-shadow: 0 0 10px var(--dot, #ffd166);
  flex: 0 0 auto;
}
.hud-capsule-label {
  overflow: hidden;
  text-overflow: ellipsis;
}
.hud-capsule-key {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 17px;
  height: 17px;
  margin-left: 1px;
  padding: 0 4px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.1);
  border: 1px solid rgba(255, 255, 255, 0.16);
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 9.5px;
  font-weight: 650;
  line-height: 1;
  letter-spacing: 0;
  color: rgba(238, 246, 252, 0.68);
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.hud-capsule:hover {
  background: linear-gradient(145deg, rgba(34, 58, 78, 0.62), rgba(18, 32, 44, 0.46));
  border-color: rgba(255, 255, 255, 0.34);
  transform: translateY(-2px);
  box-shadow: 0 14px 30px rgba(3, 8, 13, 0.32), 0 0 22px -6px var(--dot, #ffd166), inset 0 1px 0 rgba(255, 255, 255, 0.16);
}
.hud-capsule:hover .hud-capsule-key {
  background: rgba(255, 255, 255, 0.18);
  border-color: rgba(255, 255, 255, 0.3);
  color: rgba(244, 248, 251, 0.94);
}
.hud-capsule:active {
  transform: translateY(0) scale(0.98);
  box-shadow: 0 6px 16px rgba(3, 8, 13, 0.26), inset 0 1px 0 rgba(255, 255, 255, 0.1);
}
/* Wave 12: standalone translucent pill beneath the minimap (18 + 180 + 12)
   toggling the collapsed-by-default real-streetview comparison window. */
.hud-sv-btn {
  position: fixed;
  top: 210px;
  right: 18px;
  pointer-events: auto;
  appearance: none;
  cursor: pointer;
  font: inherit;
  font-size: 11.5px;
  font-weight: 550;
  line-height: 1.25;
  letter-spacing: 0.01em;
  white-space: nowrap;
  color: #f4f8fb;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 8px 0 11px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.62);
  -webkit-backdrop-filter: blur(14px) saturate(150%);
  backdrop-filter: blur(14px) saturate(150%);
  border: 1px solid rgba(255, 255, 255, 0.16);
  box-shadow: 0 8px 20px rgba(3, 8, 13, 0.26), inset 0 1px 0 rgba(255, 255, 255, 0.1);
  transition: background 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease, color 0.2s ease, transform 0.2s cubic-bezier(0.22, 0.61, 0.36, 1), filter 0.2s ease;
}
.hud-sv-btn .hud-keycap { flex: 0 0 auto; }
.hud-sv-btn:hover {
  filter: brightness(1.14);
  transform: translateY(-1px);
  border-color: rgba(255, 255, 255, 0.36);
  box-shadow: 0 10px 22px rgba(3, 8, 13, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.14);
}
.hud-sv-btn:active { transform: translateY(0) scale(0.98); }
.hud-sv-btn:focus-visible { outline: 2px solid rgba(140, 225, 255, 0.9); outline-offset: 2px; }
.hud-sv-btn.is-active,
.hud-sv-btn[aria-pressed="true"] {
  background: rgba(111, 214, 255, 0.22);
  border-color: rgba(130, 220, 255, 0.55);
  color: #d6f5ff;
  box-shadow: 0 0 14px rgba(111, 214, 255, 0.26), inset 0 1px 0 rgba(255, 255, 255, 0.12);
}
.hud-root[data-audit="true"] .hud-occluder { display: none !important; }
.hud-root[data-audit="true"] .hud-card { min-width: 0; padding: 10px 14px 10px; }
.hud-root[data-audit="true"] .hud-speed-value { font-size: 34px; }
.hud-root[data-audit="true"] .hud-road { font-size: 17px; }
@media (prefers-reduced-motion: reduce) {
  .hud-card, .hud-btn, .hud-capsule, .hud-capsule-key, .hud-compass-needle, .hud-warning, .hud-toast, .hud-sv-btn {
    transition: none;
  }
}
@media (max-width: 1080px) {
  .hud-controls { display: none; }
}
/*
 * QA-10 P2 — responsive narrow-viewport (<= 920 px) layout protection.
 * Desktop (> 920 px, incl. the 1280x800 desktop and 1280x720 audit shots) is
 * untouched. The minimap is a fixed 180x180 panel at top:18 / right:18
 * (inline-styled by minimap.ts), so the HUD reserves --hud-map-clear on the
 * right edge: the card shrinks/wraps its chips inside the remaining width and
 * the top-centre warning + toast re-centre inside the free horizontal gap
 * between card and minimap instead of overlapping either one.
 */
@media (max-width: 920px) {
  .hud-root {
    --hud-edge: 12px;
    --hud-map-clear: 198px;
    --hud-card-w: 320px;
    --hud-gap: 12px;
  }
  .hud-card {
    top: var(--hud-edge);
    left: var(--hud-edge);
    min-width: 0;
    max-width: min(var(--hud-card-w), calc(100vw - var(--hud-edge) - var(--hud-map-clear) - var(--hud-gap) * 2));
    padding: 12px 14px 10px;
    border-radius: 18px;
  }
  .hud-brand { gap: 6px; margin-bottom: 5px; font-size: 9.5px; letter-spacing: 0.12em; }
  .hud-road-row { gap: 6px; }
  .hud-road { font-size: 17px; }
  .hud-compass { gap: 4px; padding: 2px 6px 2px 5px; font-size: 9.5px; }
  .hud-compass-deg { font-size: 9px; }
  .hud-speed-row { flex-wrap: wrap; align-items: center; gap: 6px 10px; margin-top: 6px; }
  .hud-speed { gap: 5px; }
  .hud-speed-value { font-size: 34px; }
  .hud-speed-unit { font-size: 11px; }
  .hud-tags {
    flex-direction: row;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: center;
    gap: 4px 5px;
    margin-left: auto;
    padding-bottom: 0;
    min-width: 0;
    max-width: 100%;
  }
  .hud-chip {
    display: inline-block;
    max-width: 100%;
    padding: 2px 7px;
    font-size: 10px;
    overflow: hidden;
    text-overflow: ellipsis;
    vertical-align: middle;
  }
  .hud-actions { gap: 5px 6px; margin-top: 8px; }
  .hud-btn { gap: 4px; padding: 4px 6px 4px 8px; font-size: 10.5px; }
  .hud-key { min-width: 15px; height: 15px; padding: 0 3px; font-size: 9px; }
  .hud-status { gap: 3px 8px; margin-top: 7px; padding-top: 6px; font-size: 10px; }
  .hud-cam-mode, .hud-keyhint { font-size: 10px; }
  /* Free gap: card right 332 + 12 -> minimap left (100vw - 198) - 12.
     Centre = 50vw + 67px, width = 100vw - 554px. */
  .hud-warning, .hud-toast {
    left: calc(50% + 67px);
    max-width: calc(100vw - 554px);
    white-space: normal;
    text-align: center;
  }
  .hud-warning { top: 16px; }
  .hud-toast { top: 76px; }
  .hud-landmarks {
    left: var(--hud-edge);
    bottom: var(--hud-edge);
    gap: 6px;
    max-width: calc(100vw - var(--hud-edge) * 2);
  }
  .hud-capsule { gap: 5px; padding: 5px 8px 5px 10px; font-size: 11.5px; }
  .hud-capsule::before { width: 6px; height: 6px; }
  .hud-capsule-key { min-width: 15px; height: 15px; font-size: 9px; }
  .hud-sv-btn { top: 210px; right: 18px; height: 26px; padding: 0 7px 0 10px; font-size: 11px; }
}
@media (max-width: 720px) {
  .hud-root {
    --hud-edge: 10px;
    --hud-card-w: 270px;
    --hud-gap: 10px;
  }
  .hud-card { padding: 10px 12px 9px; border-radius: 16px; }
  .hud-brand { font-size: 9px; }
  .hud-road { font-size: 15.5px; }
  .hud-speed-value { font-size: 30px; }
  .hud-btn { gap: 3px; padding: 3px 5px 3px 7px; font-size: 10px; }
  .hud-key { min-width: 14px; height: 14px; }
  .hud-cam-mode, .hud-keyhint { font-size: 9.5px; }
  /* Gap: card right 280 + 10 -> minimap left (100vw - 198) - 10.
     Centre = 50vw + 41px, width = 100vw - 498px. */
  .hud-warning, .hud-toast {
    left: calc(50% + 41px);
    max-width: calc(100vw - 498px);
  }
  .hud-warning { top: 14px; font-size: 11.5px; }
  .hud-toast { top: 92px; font-size: 11px; }
  .hud-landmarks { gap: 5px; }
  .hud-capsule { gap: 4px; padding: 4px 7px 4px 9px; font-size: 11px; }
  .hud-capsule-key { min-width: 14px; height: 14px; }
}
@media (max-width: 600px) {
  /* Phone-width fallback (tall screens): the side gap is too narrow for the
     top pills, so the card stacks below the 180 px minimap (18 + 180 + 10 =
     208 px) and the pills use the free top-left strip clear of the minimap.
     Short narrow viewports (<= 499 px tall) fall through to the compact
     side-by-side rules below, which keep the card clear of both minimap and
     landmark capsules. */
  .hud-card {
    top: calc(18px + 180px + 10px);
    left: var(--hud-edge);
    right: var(--hud-edge);
    max-width: none;
  }
  .hud-warning, .hud-toast {
    left: var(--hud-edge);
    right: calc(var(--hud-map-clear) + var(--hud-edge));
    max-width: none;
    transform: translateY(-6px);
  }
  .hud-warning.is-visible, .hud-toast.is-visible { transform: translateY(0); }
  .hud-warning { top: var(--hud-edge); }
  .hud-toast { top: 78px; }
  /* The stacked full-width card owns y >= 208px, so tuck the pill into the
     free top-left strip beneath the warning/toast (132..158px). */
  .hud-sv-btn { top: 132px; left: var(--hud-edge); right: auto; height: 26px; }
}
/*
 * QA-15 P3 — narrow-landscape / short-height HUD safety.
 * Applies on short viewports (<= 360 px tall, e.g. 568x320, 600x340, 640x360)
 * and on narrow viewports with < 500 px of vertical room (where the card
 * cannot stack below the minimap without colliding with the landmark row):
 * the card stays side-by-side with the fixed 180 px minimap, secondary chrome
 * (brand eyebrow, key hint, control legend) is hidden, and paddings / fonts /
 * gaps are compacted so every panel stays inside the viewport and the central
 * riding view stays clear. Desktop 1280x720 / 1280x800 (> 600 px wide and
 * > 360 px tall) never match these queries.
 */
@media (max-height: 360px), (max-width: 600px) and (max-height: 499px) {
  .hud-card {
    top: 10px;
    left: 10px;
    right: auto;
    max-width: min(270px, calc(100vw - 228px));
    padding: 8px 10px 7px;
    border-radius: 14px;
  }
  .hud-brand { display: none; }
  .hud-road-row { gap: 5px; }
  .hud-road { font-size: 14px; }
  .hud-compass { gap: 3px; padding: 1px 5px 1px 4px; font-size: 9px; }
  .hud-compass-deg { font-size: 8.5px; }
  .hud-speed-row { margin-top: 4px; gap: 4px 8px; }
  .hud-speed { gap: 4px; }
  .hud-speed-value { font-size: 24px; }
  .hud-speed-unit { font-size: 9.5px; }
  .hud-tags { gap: 2px 4px; }
  .hud-chip { padding: 1px 6px; font-size: 9px; }
  .hud-actions { margin-top: 5px; gap: 3px 5px; }
  .hud-btn { gap: 3px; padding: 2px 5px 2px 6px; font-size: 9.5px; }
  .hud-key { min-width: 13px; height: 13px; padding: 0 2px; font-size: 8px; }
  .hud-status { gap: 2px 6px; margin-top: 4px; padding-top: 4px; font-size: 9px; }
  .hud-cam-mode { font-size: 9px; }
  .hud-keyhint { display: none; }
  /* Re-centred in the gap between the 270 px card (right 280 + 10) and the
     minimap (100vw - 198 - 10): centre 50vw + 41px, width 100vw - 498px. */
  .hud-warning, .hud-toast {
    left: calc(50% + 41px);
    right: auto;
    max-width: calc(100vw - 498px);
    padding: 5px 10px;
    font-size: 10px;
    line-height: 1.35;
    transform: translateX(-50%) translateY(-6px);
  }
  .hud-warning.is-visible, .hud-toast.is-visible { transform: translateX(-50%) translateY(0); }
  .hud-warning { top: 8px; }
  .hud-toast { top: 92px; }
  .hud-landmarks { left: 10px; bottom: 8px; gap: 4px; max-width: calc(100vw - 16px); }
  .hud-capsule { gap: 4px; padding: 3px 6px 3px 8px; font-size: 10.5px; }
  .hud-capsule-key { min-width: 13px; height: 13px; font-size: 8px; }
  .hud-sv-btn { top: 208px; right: 18px; left: auto; height: 24px; padding: 0 6px 0 9px; font-size: 10.5px; }
}
@media (max-width: 560px) and (max-height: 499px) {
  /* Gap is very narrow (<= 62 px): a wrapped warning needs up to ~118 px of
     height, so push the toast below it. */
  .hud-toast { top: 132px; }
}
@media (max-width: 540px) and (max-height: 499px) {
  /* No usable side gap at all: drop the landmark capsules (1–6 key teleports
     still work via keys) and pin the pills full-width to the bottom edge,
     where they stay clear of both the card and the minimap. */
  .hud-warning, .hud-toast {
    left: 10px;
    right: 10px;
    max-width: none;
    transform: translateY(-6px);
  }
  .hud-warning.is-visible, .hud-toast.is-visible { transform: translateY(0); }
  .hud-warning { top: auto; bottom: 44px; }
  .hud-toast { top: auto; bottom: 10px; }
  .hud-landmarks { display: none; }
}
`;

function ensureStyle(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = HUD_CSS;
  document.head.appendChild(style);
}

function detectAuditMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('bot') === 'audit';
  } catch {
    return false;
  }
}

const COMPASS_8 = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'] as const;

/** Convert yaw (0 = North, positive = CCW/left) to an 8-point Chinese compass label. */
export function headingDirectionLabel(yaw: number): string {
  const deg = (-yaw * 180) / Math.PI;
  const bearing = ((deg % 360) + 360) % 360;
  const idx = Math.round(bearing / 45) % 8;
  return COMPASS_8[idx] ?? '北';
}

/** Convert yaw (0 = North, positive = CCW/left) to a rounded compass bearing in degrees [0, 360). */
export function headingBearingDeg(yaw: number): number {
  const raw = Math.round((-yaw * 180) / Math.PI) % 360;
  if (raw < 0) return raw + 360;
  return raw === 0 ? 0 : raw;
}

/**
 * Pre-built labels for the camera-mode status chip. Indexed by the cached
 * integer key computed in `update()` so the hot path never builds template
 * strings: 0 = unset, 1 = first-person handlebar, 2 = free-cruise third
 * person, 3 = 170 m aerial city map.
 */
const CAMERA_MODE_LABELS = [
  '',
  '视角：车把第一人称',
  '视角：自由巡航第三人称',
  '视角：鸟瞰大地图 170m',
] as const;

/** Pre-built riding-mode chip labels (0 = hidden, 1..5 = braking/reverse/sprint/coast/pedal). */
const RIDE_MODE_LABELS = ['', '刹车', '低速倒退', '冲刺', '滑行', '蹬踏'] as const;

/** Boundary warning copy (written once on first reveal). */
const BOUNDARY_WARNING_TEXT = '即将驶出核心骑行区 · 柔和回弹';

/**
 * Automatic front LED headlight state per time-of-day preset, mirroring the
 * handlebar's `TIME_OF_DAY_ENVIRONMENT` (afternoon = off, golden = 25 %,
 * dusk = 100 %). The 38 % golden architectural dusk-glow ramp in
 * `applyTimeOfDay` is separate from the headlight and noted in the tooltip.
 */
const HEADLIGHT_CHIP: Readonly<
  Record<HudTimeOfDay, { readonly level: string; readonly text: string; readonly title: string }>
> = Object.freeze({
  afternoon: Object.freeze({ level: '', text: '', title: '' }),
  golden: Object.freeze({
    level: 'half',
    text: '💡 自动大灯 · 半亮',
    title: '车头大灯随暮色自动点亮（约 25%；路灯 / 店招暮色辉光约 38%）',
  }),
  dusk: Object.freeze({
    level: 'full',
    text: '💡 自动大灯 · 全亮',
    title: '车头大灯随夜色自动全亮（100%）',
  }),
});

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return target.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]') !== null;
}

/**
 * QA-10: HUD buttons must never keep keyboard focus after activation. A
 * focused <button> swallows `Space` (native click synthesis re-runs the last
 * HUD action instead of ringing the bike bell, and `BikeKeyboardInput`
 * ignores Space while a button is focused). Blurring on click hands driving
 * keys (Space bell / Tab aerial) straight back to the bike.
 */
function blurActivatedButton(event: Event): void {
  const current = event.currentTarget;
  if (current instanceof HTMLElement) current.blur();
}

/** True for Space key events in either `code` or legacy `key` form. */
function isSpaceKey(event: KeyboardEvent): boolean {
  return event.code === 'Space' || event.key === ' ';
}

/* -------------------------------------------------------------------------- */
/*  Real Yutai road-name resolver (Wave 12.1 — QA-16 ground-truth parity)     */
/* -------------------------------------------------------------------------- */

/** Canonical real-Yutai street names shown on the HUD road badge. */
const HUD_ROAD_HANXIAN = '孝贤大道';
const HUD_ROAD_HULING_2 = '湖陵二路';
const HUD_ROAD_HULING_3 = '湖陵三路';
const HUD_ROAD_HULING_1 = '湖陵一路';
const HUD_ROAD_HULING_4 = '湖陵四路';
const HUD_ROAD_GUANYU = '观鱼大街';
const HUD_ROAD_JIANSHE = '建设路';
const HUD_ROAD_YUXIN_1 = '鱼新一路';
const HUD_ROAD_YUXIN_2 = '鱼新二路';
const HUD_ROAD_GUTING = '古亭老街';
const HUD_ROAD_XIZHI_BRIDGE = '西支河大桥';

/**
 * North–south spine (IR `rd_0003`) naming split: real Baidu captures tag the
 * section south of the 观鱼大街 junction as 孝贤大道 and the northern section
 * (县政府 / 市民中心 / 北缘) as 湖陵二路.
 */
const HUD_SPINE_HANXIAN_SPLIT_Z = -700;

/**
 * 西支河大桥 crossing envelope (deck + both approaches + river-side hero
 * poses). The deck spans z ≈ 145..250 around the IR anchor (14.61, 197.47);
 * the ±90 m x-band also covers the west/east-bank GT camera poses.
 */
const HUD_BRIDGE_ZONE_HALF_X = 90;
const HUD_BRIDGE_ZONE_MIN_Z = 143;
const HUD_BRIDGE_ZONE_MAX_Z = 252;

/**
 * On-bridge grade sanity guard: the 3D 西支河大桥 cosine approach ramp rises
 * 1.5 m over 48 m (peak slope ≈ 4.9 %, from `rd_0003.centerline_y`), while the
 * real 2016 bridge photograph is a flat deck. On-bridge grades inside this
 * envelope report 「桥面」 instead of a false 「上坡 +4.9%」; genuinely steeper
 * bridge grades (> 6 %) still report 上坡 / 下坡.
 */
const HUD_BRIDGE_DECK_FLAT_GRADE_PCT = 6.0;

/** Heading-misalignment penalty (normalised radius units) for junction picks. */
const HUD_ROAD_YAW_PENALTY = 0.35;

interface HudRoadCorridor {
  /** 1 = spine (湖陵二路 / 孝贤大道 split), 2..9 = fixed-name corridors. */
  readonly id: number;
  /** Match radius in metres from the polyline centerline (incl. apron). */
  readonly radius: number;
  /** Flat [x0, z0, x1, z1, ...] local-ENU polyline; iterated in place. */
  readonly points: readonly number[];
}

/**
 * Real-Yutai corridor ribbons derived from `public/data/yutai-ir.json.gz`
 * centerlines (simplified ≤ 0.5–1.5 m) plus real-streetview ground truth:
 *   - IR `rd_0003` is one spine (湖陵二路 north / 孝贤大道 south).
 *   - IR `rd_0001` "北环路" geometry is actually 观鱼大街; `rd_0005`
 *     (观鱼大道) and `rd_0004` (西支河桥) continue the same corridor.
 *   - IR `rd_0028` is unnamed in IR but is real 建设路; `rd_0015` continues it.
 *   - IR `rd_0002` "湖陵三路" is the real 湖陵三路 (Baidu alias 湖凌三路).
 *   - IR `rd_0048` is the unnamed 古亭老街片区 old-town lane (GT shot_13).
 *   - 湖陵四路 is outside the compiled IR (real-POI fit, mostly beyond core).
 */
const HUD_ROAD_CORRIDORS: readonly HudRoadCorridor[] = [
  {
    id: 1,
    radius: 22,
    points: [
      -103.74, -1233.74, -101.07, -1168.84, -68.25, -720.31, -40.84, -416.74,
      -6.24, 76.75, 12.16, 159.61, 14.07, 239.53, 9.48, 258.99, 42.15, 657.39,
      72.78, 1096.06,
    ],
  },
  {
    id: 2,
    radius: 22,
    points: [
      -807.03, -671.74, -557.35, -683.67, -43.88, -722.25, 340.45, -743.99,
      744.27, -774.08, 974.17, -779.34, 992.87, -774.7, 1007.23, -778.58,
      1201.11, -757.98,
    ],
  },
  {
    id: 2,
    radius: 22,
    points: [
      1201.11, -743.04, 1014.18, -763.85, 1003.19, -764.26, 990.14, -773.82,
      977.97, -764.48, 629.27, -749.59, 476.21, -739.53,
    ],
  },
  { id: 2, radius: 22, points: [344.57, -730.71, 476.21, -739.53] },
  {
    id: 3,
    radius: 18,
    points: [
      480.74, -365.72, 431.46, -330.11, 365.21, -312.23, -32, -288.07,
      -255.3, -275.78, -807.03, -243.17,
    ],
  },
  { id: 3, radius: 18, points: [929.65, -349.14, 1201.11, -323.71] },
  {
    id: 4,
    radius: 20,
    points: [
      -582.61, -1233.74, -556.36, -669.55, -548.92, -651.66, -540.25, -501.96,
      -500.44, 11.27, -484.32, 255.65, -488.92, 263.65, -477.31, 367.96,
      -428.62, 1096.06,
    ],
  },
  {
    id: 5,
    radius: 18,
    points: [
      1201.11, 742.22, 1134.84, 718.6, 784.39, 600.99, 306.03, 632.57,
      48.79, 654.78, -454.35, 691.06, -807.03, 712.57,
    ],
  },
  {
    id: 6,
    radius: 18,
    points: [
      -807.03, 962.61, -440.34, 937.16, -62.78, 906.17, 58.96, 898.03,
      67.72, 896.68, 326.77, 874.56, 750.98, 843.53, 1201.11, 924.13,
    ],
  },
  {
    id: 7,
    radius: 16,
    points: [
      273.81, 215.72, 294.56, 450.08, 306.03, 632.57, 326.77, 874.56,
      347.63, 1096.06,
    ],
  },
  { id: 8, radius: 14, points: [283.96, 325.38, 83.53, 322.36, 14.37, 319.41] },
  {
    id: 8,
    radius: 14,
    points: [
      24.15, 438.4, 33.66, 439.38, 178.11, 440.1, 294.56, 450.08, 444.02, 471.05,
      739.6, 528.31, 790.7, 543.96,
    ],
  },
  {
    id: 8,
    radius: 14,
    points: [
      276.74, 247.42, 534.62, 225.12, 547.9, 233.8, 639.37, 256.04, 711.65, 280.71,
      725.27, 294.26, 768.22, 308.86, 793.71, 318.94, 826.58, 318.89,
    ],
  },
  {
    id: 9,
    radius: 32,
    points: [-990, -1500, -995, -1350, -985, -900, -975, -550, -950, -300, -945, 0, -920, 300, -890, 900, -880, 1500],
  },
];

/** Normalise legacy IR / alias names to the canonical real-Yutai name. */
function normalizeHudRoadAlias(baseRoadName: string): string {
  switch (baseRoadName) {
    case '北环路':
    case '观鱼大道':
      return HUD_ROAD_GUANYU;
    case '湖凌三路':
      return HUD_ROAD_HULING_3;
    case '西支河桥':
      return HUD_ROAD_XIZHI_BRIDGE;
    default:
      return baseRoadName;
  }
}

/**
 * Resolve the true Yutai street name for a world pose (zero allocations:
 * frozen flat-number polylines in, string literals out). Priority:
 *   1. 西支河大桥 crossing envelope;
 *   2. nearest corridor ribbon with a heading-alignment tie-break at junctions;
 *   3. landmark / forecourt zones off the centerline (县政府, 市民中心,
 *      人民商场, 孝贤广场, 古亭老街巷);
 *   4. alias-normalised fallback to the caller's base road name.
 */
function resolveHudRoadName(x: number, z: number, yaw: number, baseRoadName: string): string {
  if (!Number.isFinite(x) || !Number.isFinite(z)) return normalizeHudRoadAlias(baseRoadName);

  if (
    Math.abs(x) <= HUD_BRIDGE_ZONE_HALF_X &&
    z >= HUD_BRIDGE_ZONE_MIN_Z &&
    z <= HUD_BRIDGE_ZONE_MAX_Z
  ) {
    return HUD_ROAD_XIZHI_BRIDGE;
  }

  let fx = 0;
  let fz = 0;
  const hasHeading = Number.isFinite(yaw);
  if (hasHeading) {
    fx = -Math.sin(yaw);
    fz = -Math.cos(yaw);
  }
  let bestScore = Infinity;
  let bestId = 0;
  for (let ci = 0; ci < HUD_ROAD_CORRIDORS.length; ci++) {
    const corridor = HUD_ROAD_CORRIDORS[ci]!;
    const points = corridor.points;
    const n = points.length;
    let bestD2 = Infinity;
    let bestAlign = 0;
    for (let i = 0; i + 3 < n; i += 2) {
      const ax = points[i]!;
      const az = points[i + 1]!;
      const bx = points[i + 2]!;
      const bz = points[i + 3]!;
      const dx = bx - ax;
      const dz = bz - az;
      const len2 = dx * dx + dz * dz;
      let t = len2 > 1e-12 ? ((x - ax) * dx + (z - az) * dz) / len2 : 0;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const ox = x - (ax + dx * t);
      const oz = z - (az + dz * t);
      const d2 = ox * ox + oz * oz;
      if (d2 < bestD2) {
        bestD2 = d2;
        if (hasHeading && len2 > 1e-12) {
          const dot = (fx * dx + fz * dz) / Math.sqrt(len2);
          bestAlign = dot < 0 ? -dot : dot;
        } else {
          bestAlign = 0;
        }
      }
    }
    if (bestD2 === Infinity) continue;
    const radius = corridor.radius;
    if (bestD2 > radius * radius) continue;
    const score = Math.sqrt(bestD2) / radius + (1 - bestAlign) * HUD_ROAD_YAW_PENALTY;
    if (score < bestScore) {
      bestScore = score;
      bestId = corridor.id;
    }
  }
  switch (bestId) {
    case 1:
      return z >= HUD_SPINE_HANXIAN_SPLIT_Z ? HUD_ROAD_HANXIAN : HUD_ROAD_HULING_2;
    case 2:
      return HUD_ROAD_GUANYU;
    case 3:
      return HUD_ROAD_JIANSHE;
    case 4:
      return HUD_ROAD_HULING_3;
    case 5:
      return HUD_ROAD_YUXIN_1;
    case 6:
      return HUD_ROAD_YUXIN_2;
    case 7:
      return HUD_ROAD_HULING_1;
    case 8:
      return HUD_ROAD_GUTING;
    case 9:
      return HUD_ROAD_HULING_4;
    default:
      break;
  }

  // Landmark / forecourt zones whose real frontage road sits off the ribbons.
  if (x >= 420 && x <= 560 && z >= 690 && z <= 900) return HUD_ROAD_YUXIN_2; // 人民商场 / 飞跃时代广场 → 鱼新二路
  if (x >= -175 && x <= 150 && z >= -1300 && z <= -760) return HUD_ROAD_HULING_2; // 县政府 / 市民中心 / 湖陵二路北
  if (x >= 10 && x <= 110 && z >= -50 && z <= 90) return HUD_ROAD_HANXIAN; // 孝贤广场前庭 → 孝贤大道
  if (x >= 320 && x <= 470 && z >= 195 && z <= 300) return HUD_ROAD_GUTING; // 古亭老街巷

  return normalizeHudRoadAlias(baseRoadName);
}

export class Hud {
  readonly element: HTMLDivElement;

  private readonly auditMode: boolean;
  private readonly onTeleport: ((landmark: HudLandmark) => void) | undefined;
  private readonly onMuteChange: ((muted: boolean) => void) | undefined;
  private readonly onToggleTimeOfDay: (() => void) | undefined;
  private readonly onToggleAerial: (() => void) | undefined;
  private muted: boolean;
  private timeOfDay: HudTimeOfDay;
  private aerialActive: boolean;

  private readonly roadEl: HTMLElement;
  private readonly speedEl: HTMLElement;
  private readonly slopeEl: HTMLElement;
  private readonly modeEl: HTMLElement;
  private readonly fpsEl: HTMLElement;
  private readonly camModeEl: HTMLElement;
  private readonly camModeLabelEl: HTMLElement;
  private readonly compassNeedleEl: HTMLElement;
  private readonly compassCardinalEl: HTMLElement;
  private readonly compassDegEl: HTMLElement;
  private readonly keyhintEl: HTMLElement;
  private readonly muteButton: HTMLButtonElement;
  private readonly muteLabelEl: HTMLElement;
  private readonly todButton: HTMLButtonElement;
  private readonly todLabelEl: HTMLElement;
  private readonly aerialButton: HTMLButtonElement;
  private readonly headlightEl: HTMLElement;
  private readonly realFacadeEl: HTMLElement;
  private readonly warningEl: HTMLElement;
  private readonly toastEl: HTMLElement;
  private readonly streetviewButton: HTMLButtonElement;
  private readonly streetviewPanel: StreetviewReferencePanel;
  /** Reusable pose object fed to `streetviewPanel.update()` (zero per-frame GC). */
  private readonly streetviewPoseScratch = { x: 0, z: 0, yaw: 0, roadName: '' };

  // Last-rendered values (initialised to match the static template DOM so the
  // first update() frame only writes what actually differs).
  private lastRoadName = '';
  private lastCardinal = '北';
  private lastBearingDeg = 0;
  /** Continuous (unwrapped) needle angle so 359° → 0° turns +1° instead of −359°. */
  private continuousNeedleDeg = 0;
  private hasNeedleBearing = false;
  private lastSpeedKmh = 0;
  /** 0 hidden, 1 bridge flat, 2 uphill, 3 downhill. */
  private lastSlopeBranch = 0;
  private lastBridgeName = '';
  private lastSlopeGradeQ = 0;
  private lastSlopeDown = false;
  /** 0 hidden, 1 braking, 2 reverse, 3 sprint, 4 coasting, 5 pedaling. */
  private lastModeKey = 0;
  private lastFpsValue = -1;
  private fpsVisible = false;
  /** 0 unset, 1 first, 2 orbit, 3 aerial. */
  private lastCamModeKey = 0;
  private lastWarningVisible = false;
  private lastWarningText = '';
  private lastToastText = '';
  private toastVisible = false;
  /** 0 = hidden/empty (matches the initial template). */
  private lastRealFacadeCount = 0;
  private toastTimer: number | null = null;

  constructor(options: HudOptions = {}) {
    ensureStyle();
    this.auditMode = options.auditMode ?? detectAuditMode();
    this.onTeleport = options.onTeleport;
    this.onMuteChange = options.onMuteChange;
    this.onToggleTimeOfDay = options.onToggleTimeOfDay;
    this.onToggleAerial = options.onToggleAerial;
    this.muted = options.initialMuted ?? false;
    this.timeOfDay = options.initialTimeOfDay ?? 'afternoon';
    this.aerialActive = options.initialAerial ?? false;

    const root = document.createElement('div');
    root.className = 'hud-root';
    root.dataset.audit = this.auditMode ? 'true' : 'false';
    root.dataset.tod = this.timeOfDay;
    root.innerHTML = `
      <div class="hud-card">
        <div class="hud-brand hud-occluder">
          <span class="hud-brand-text"></span>
          <span class="hud-fps" hidden></span>
        </div>
        <div class="hud-road-row">
          <div class="hud-road" aria-live="polite"></div>
          <div class="hud-compass hud-occluder" aria-hidden="true">
            <span class="hud-compass-needle"></span>
            <span class="hud-compass-cardinal">北</span>
            <span class="hud-compass-deg">0°</span>
          </div>
        </div>
        <div class="hud-speed-row">
          <div class="hud-speed">
            <span class="hud-speed-value">0</span>
            <span class="hud-speed-unit">km/h</span>
          </div>
          <div class="hud-tags">
            <span class="hud-chip hud-chip--slope" hidden></span>
            <span class="hud-chip hud-chip--mode" hidden></span>
            <span class="hud-chip hud-chip--headlight hud-occluder" hidden></span>
            <span class="hud-chip hud-chip--streetview hud-occluder" hidden></span>
          </div>
        </div>
        <div class="hud-actions hud-occluder" role="group" aria-label="骑行快捷操作">
          <button class="hud-btn hud-tod" type="button" data-tod="afternoon" aria-keyshortcuts="T" title="切换时段（T）"><span class="hud-tod-label"></span><kbd class="hud-key">T</kbd></button>
          <button class="hud-btn hud-aerial" type="button" aria-pressed="false" aria-keyshortcuts="M Tab" title="鸟瞰 170m 大地图（M / Tab）"><span class="hud-aerial-label">🗺 鸟瞰 170m</span><kbd class="hud-key">M</kbd></button>
          <button class="hud-btn hud-mute" type="button" aria-pressed="false" aria-keyshortcuts="U"><span class="hud-mute-label"></span><kbd class="hud-key">U</kbd></button>
        </div>
        <div class="hud-status hud-occluder">
          <span class="hud-cam-mode" hidden><kbd class="hud-key">C</kbd><span class="hud-cam-mode-label"></span></span>
          <span class="hud-keyhint"></span>
        </div>
      </div>
      <div class="hud-warning" role="status" aria-hidden="true"></div>
      <div class="hud-toast" role="status" aria-live="polite" aria-hidden="true"></div>
      <div class="hud-controls hud-occluder" role="note" aria-label="键盘操作提示"></div>
      <div class="hud-landmarks hud-occluder" role="group" aria-label="地标传送"></div>
      <button type="button" class="hud-sv-btn hud-occluder" aria-pressed="false" aria-keyshortcuts="V" title="展开/收起鱼台百度真实街景同机位对照窗 (V)"><span class="hud-sv-label">实景对照</span><kbd class="hud-key hud-keycap">V</kbd></button>
    `;

    this.element = root;
    this.roadEl = root.querySelector<HTMLElement>('.hud-road')!;
    this.speedEl = root.querySelector<HTMLElement>('.hud-speed-value')!;
    this.slopeEl = root.querySelector<HTMLElement>('.hud-chip--slope')!;
    this.modeEl = root.querySelector<HTMLElement>('.hud-chip--mode')!;
    this.fpsEl = root.querySelector<HTMLElement>('.hud-fps')!;
    this.camModeEl = root.querySelector<HTMLElement>('.hud-cam-mode')!;
    this.camModeLabelEl = root.querySelector<HTMLElement>('.hud-cam-mode-label')!;
    this.compassNeedleEl = root.querySelector<HTMLElement>('.hud-compass-needle')!;
    this.compassCardinalEl = root.querySelector<HTMLElement>('.hud-compass-cardinal')!;
    this.compassDegEl = root.querySelector<HTMLElement>('.hud-compass-deg')!;
    this.keyhintEl = root.querySelector<HTMLElement>('.hud-keyhint')!;
    this.muteButton = root.querySelector<HTMLButtonElement>('.hud-mute')!;
    this.muteLabelEl = root.querySelector<HTMLElement>('.hud-mute-label')!;
    this.todButton = root.querySelector<HTMLButtonElement>('.hud-tod')!;
    this.todLabelEl = root.querySelector<HTMLElement>('.hud-tod-label')!;
    this.aerialButton = root.querySelector<HTMLButtonElement>('.hud-aerial')!;
    this.headlightEl = root.querySelector<HTMLElement>('.hud-chip--headlight')!;
    this.realFacadeEl = root.querySelector<HTMLElement>('.hud-chip--streetview')!;
    this.warningEl = root.querySelector<HTMLElement>('.hud-warning')!;
    this.toastEl = root.querySelector<HTMLElement>('.hud-toast')!;
    this.streetviewButton = root.querySelector<HTMLButtonElement>('.hud-sv-btn')!;

    const brandText = root.querySelector<HTMLElement>('.hud-brand-text');
    if (brandText) brandText.textContent = options.brand ?? '鱼台县城 · 3D 骑行';

    const controlsEl = root.querySelector<HTMLElement>('.hud-controls');
    if (controlsEl) controlsEl.textContent = options.controlsHint ?? DEFAULT_CONTROLS_HINT;

    // Landmark teleport capsules (first 6 carry 1–6 keycap badges)
    const landmarks = options.landmarks ?? DEFAULT_LANDMARKS;
    const capsuleHost = root.querySelector<HTMLElement>('.hud-landmarks');
    if (capsuleHost) {
      landmarks.forEach((landmark, index) => {
        const shortcut = index < HUD_TELEPORT_KEY_LIMIT ? String(index + 1) : null;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'hud-capsule';
        const label = document.createElement('span');
        label.className = 'hud-capsule-label';
        label.textContent = landmark.shortName ?? landmark.name;
        btn.appendChild(label);
        if (shortcut) {
          const key = document.createElement('kbd');
          key.className = 'hud-capsule-key';
          key.setAttribute('aria-hidden', 'true');
          key.textContent = shortcut;
          btn.appendChild(key);
          btn.setAttribute('aria-keyshortcuts', shortcut);
        }
        btn.title = shortcut
          ? `传送到 ${landmark.name}（快捷键 ${shortcut}）`
          : `传送到 ${landmark.name}`;
        btn.setAttribute('aria-label', shortcut ? `传送到 ${landmark.name}，快捷键 ${shortcut}` : `传送到 ${landmark.name}`);
        if (landmark.color) btn.style.setProperty('--dot', landmark.color);
        btn.addEventListener('click', (event) => {
          blurActivatedButton(event);
          this.onTeleport?.(landmark);
          this.showToast(`传送 → ${landmark.name}`);
        });
        capsuleHost.appendChild(btn);
      });
    }

    // Status-row key hint: secondary shortcuts not already shown on a pill keycap.
    const teleportKeyMax = Math.min(landmarks.length, HUD_TELEPORT_KEY_LIMIT);
    const hintParts: string[] = ['R 回起点', 'Space/B 车铃'];
    if (teleportKeyMax >= 2) hintParts.push(`1–${teleportKeyMax} 地标`);
    else if (teleportKeyMax === 1) hintParts.push('1 地标');
    hintParts.push('Tab 航拍');
    this.keyhintEl.textContent = hintParts.join(' · ');

    this.muteButton.addEventListener('click', (event) => {
      blurActivatedButton(event);
      this.setMuted(!this.muted, true);
    });
    this.todButton.addEventListener('click', (event) => {
      blurActivatedButton(event);
      if (this.onToggleTimeOfDay) {
        this.onToggleTimeOfDay();
      } else {
        const idx = HUD_TIME_OF_DAY_ORDER.indexOf(this.timeOfDay);
        const next = HUD_TIME_OF_DAY_ORDER[(idx + 1) % HUD_TIME_OF_DAY_ORDER.length]!;
        this.setTimeOfDay(next);
      }
    });
    this.aerialButton.addEventListener('click', (event) => {
      blurActivatedButton(event);
      if (this.onToggleAerial) {
        this.onToggleAerial();
      } else {
        this.setAerialMode(!this.aerialActive);
      }
    });
    this.renderMuteButton();
    this.renderTimeOfDayButton();
    this.renderAerialButton();

    this.streetviewButton.addEventListener('click', (event) => {
      blurActivatedButton(event);
      this.streetviewPanel.toggle();
      this.syncStreetviewButton(this.streetviewPanel.isOpen);
    });

    // Delegated QA-10 guards for every HUD button (including any future
    // buttons added under `.hud-root`): blur on activation and intercept
    // Space so it rings the bike bell instead of re-clicking the button.
    // Enter activation is left untouched for keyboard accessibility.
    root.addEventListener('click', this.handleHudClick);
    root.addEventListener('keydown', this.handleHudSpaceKeyDown);
    root.addEventListener('keyup', this.handleHudSpaceKeyUp);

    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this.handleKeyDown);
    }

    (options.mount ?? document.body).appendChild(root);

    // Real-streetview comparison panel: strictly collapsed by default with
    // zero network requests until the pill / V key opens it. Mounted inside
    // `.hud-root` so it shares the HUD stacking context; auditMode keeps the
    // 22 audit screenshots unobstructed.
    this.streetviewPanel = createStreetviewReferencePanel({
      mount: this.element,
      auditMode: this.auditMode,
      onToggle: (open: boolean) => this.syncStreetviewButton(open),
    });
    this.syncStreetviewButton(this.streetviewPanel.isOpen);
  }

  get mutedState(): boolean {
    return this.muted;
  }

  /**
   * Toggle / set mute state. User-driven changes (`emit = true`: HUD mute
   * button or `U` key) notify `onMuteChange` and show a concise toast; silent
   * programmatic syncs (e.g. boot state) stay quiet.
   */
  setMuted(muted: boolean, emit = false): void {
    const next = !!muted;
    if (this.muted === next) return;
    this.muted = next;
    this.renderMuteButton();
    if (emit) {
      this.onMuteChange?.(next);
      if (!this.auditMode) {
        this.showToast(next ? '🔇 环境音已静音' : '🔊 环境音已开启');
      }
    }
  }

  /** Sync the time-of-day pill to the active environment preset. */
  setTimeOfDay(preset: HudTimeOfDay): void {
    if (preset !== 'afternoon' && preset !== 'golden' && preset !== 'dusk') return;
    if (this.timeOfDay === preset) return;
    this.timeOfDay = preset;
    this.renderTimeOfDayButton();
  }

  /** Current time-of-day preset displayed on the pill. */
  getTimeOfDayState(): HudTimeOfDay {
    return this.timeOfDay;
  }

  /** Sync the aerial city-map button highlight with the camera rig. */
  setAerialMode(active: boolean): void {
    const next = !!active;
    if (this.aerialActive === next) return;
    this.aerialActive = next;
    this.renderAerialButton();
  }

  /** True while the aerial city-map button is highlighted. */
  isAerialActive(): boolean {
    return this.aerialActive;
  }

  /** Show the compact real-streetview facade chip when `count > 0`, hide otherwise. */
  setRealFacadeCount(count: number): void {
    const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    if (n === this.lastRealFacadeCount) return;
    this.lastRealFacadeCount = n;
    if (n <= 0) {
      this.realFacadeEl.hidden = true;
      this.realFacadeEl.textContent = '';
      return;
    }
    this.realFacadeEl.hidden = false;
    this.realFacadeEl.textContent = `实景立面 · ${n}`;
  }

  /**
   * Per-frame HUD refresh. Zero layout reads; DOM writes are diffed against
   * cached strings / quantized numbers so steady-state frames mutate nothing.
   */
  update(data: HudUpdateData): void {
    const state = data.state;

    // Road name + heading cardinal (only builds the combined string on change).
    // Wave 12.1: resolve the badge through the real-Yutai corridor / landmark
    // override + heading-aware disambiguator (zero allocations) so unnamed IR
    // segments, off-road landmark spawns and free-cam poses read truthfully.
    const poseX = data.x ?? state.x;
    const poseZ = data.z ?? state.z;
    const poseYaw = data.heading ?? state.yaw;
    const resolvedRoad = resolveHudRoadName(poseX, poseZ, poseYaw, data.roadName ?? state.roadName ?? '');
    const road = resolvedRoad.length > 0 ? resolvedRoad : '鱼台县城';
    const cardinal = headingDirectionLabel(state.yaw);
    if (road !== this.lastRoadName || cardinal !== this.lastCardinal) {
      const cardinalChanged = cardinal !== this.lastCardinal;
      this.lastRoadName = road;
      this.lastCardinal = cardinal;
      this.roadEl.textContent = `${road} · 向${cardinal}`;
      if (cardinalChanged) this.compassCardinalEl.textContent = cardinal;
    }

    // Compass bearing badge (0° = north, clockwise, quantized to 1°). The
    // needle uses an unwrapped continuous angle so crossing 359° ↔ 0° takes
    // the shortest 1° step instead of spinning back across the whole dial.
    const bearing = headingBearingDeg(state.yaw);
    if (!this.hasNeedleBearing) {
      this.hasNeedleBearing = true;
      this.lastBearingDeg = bearing;
      this.continuousNeedleDeg = bearing;
      this.compassDegEl.textContent = `${bearing}°`;
      this.compassNeedleEl.style.transform = `rotate(${this.continuousNeedleDeg}deg)`;
    } else if (bearing !== this.lastBearingDeg) {
      this.lastBearingDeg = bearing;
      const delta = (((bearing - this.continuousNeedleDeg) % 360) + 540) % 360 - 180;
      this.continuousNeedleDeg += delta;
      this.compassDegEl.textContent = `${bearing}°`;
      this.compassNeedleEl.style.transform = `rotate(${this.continuousNeedleDeg}deg)`;
    }

    // Speed (km/h, integer)
    const speedKmh = Math.round(Math.abs(state.speed) * 3.6);
    if (speedKmh !== this.lastSpeedKmh) {
      this.lastSpeedKmh = speedKmh;
      this.speedEl.textContent = String(speedKmh);
    }

    // Slope / bridge chip: classify first, only format text when it changes.
    const grade = Math.tan(state.pitch) * 100;
    let slopeBranch = 0; // 0 hidden, 1 bridge flat, 2 uphill, 3 downhill
    let bridgeName = '';
    let gradeQ = 0;
    if (state.onBridge) {
      // Prefer the resolved real corridor name (e.g. 西支河大桥) over the raw
      // elevation-curve name (`rd_0003`'s bridge curve is named 湖陵二路).
      bridgeName = road !== '鱼台县城'
        ? road
        : state.roadCurveName && state.roadCurveName.length > 0
          ? state.roadCurveName
          : '桥面';
      // Flat-deck sanity guard (Wave 12.1): the 3D cosine approach ramp peaks
      // at 4.9 %, while the real 2016 西支河大桥 is a flat deck → report 桥面
      // for grades inside the ramp envelope; steeper bridge grades still report.
      if (Math.abs(grade) < HUD_BRIDGE_DECK_FLAT_GRADE_PCT) {
        slopeBranch = 1;
      } else if (grade > 0) {
        slopeBranch = 2;
        gradeQ = Math.round(grade * 10);
      } else {
        slopeBranch = 3;
        gradeQ = Math.round(grade * 10);
      }
    } else if (Math.abs(grade) >= 1.0) {
      if (grade > 0) {
        slopeBranch = 2;
        gradeQ = Math.round(grade * 10);
      } else {
        slopeBranch = 3;
        gradeQ = Math.round(grade * 10);
      }
    }
    if (
      slopeBranch !== this.lastSlopeBranch ||
      (slopeBranch !== 0 &&
        (bridgeName !== this.lastBridgeName || gradeQ !== this.lastSlopeGradeQ))
    ) {
      this.lastSlopeBranch = slopeBranch;
      this.lastBridgeName = bridgeName;
      this.lastSlopeGradeQ = gradeQ;
      if (slopeBranch === 0) {
        this.slopeEl.hidden = true;
        this.slopeEl.textContent = '';
      } else {
        let slopeText: string;
        if (slopeBranch === 1) {
          slopeText = `${bridgeName} · 桥面`;
        } else {
          const percent = (gradeQ / 10).toFixed(1);
          if (slopeBranch === 2) {
            slopeText = bridgeName.length > 0
              ? `${bridgeName} · 上坡 +${percent}%`
              : `▲ 上坡 +${percent}%`;
          } else {
            slopeText = bridgeName.length > 0
              ? `${bridgeName} · 下坡 ${percent}%`
              : `▼ 下坡 ${percent}%`;
          }
        }
        this.slopeEl.hidden = false;
        this.slopeEl.textContent = slopeText;
        const down = slopeBranch === 3;
        if (down !== this.lastSlopeDown) {
          this.lastSlopeDown = down;
          this.slopeEl.classList.toggle('is-down', down);
        }
      }
    }

    // Status chip: braking / reverse / sprint / coasting / pedal (integer key)
    let modeKey = 0;
    if (state.isBraking) modeKey = 1;
    else if (state.speed < -0.1) modeKey = 2;
    else if (state.isSprinting) modeKey = 3;
    else if (state.isCoasting) modeKey = 4;
    else if (state.isPedaling) modeKey = 5;
    if (modeKey !== this.lastModeKey) {
      this.lastModeKey = modeKey;
      if (modeKey === 0) {
        this.modeEl.hidden = true;
        this.modeEl.textContent = '';
      } else {
        this.modeEl.hidden = false;
        this.modeEl.textContent = RIDE_MODE_LABELS[modeKey]!;
      }
    }

    // Optional FPS
    if (data.fps !== undefined && Number.isFinite(data.fps)) {
      const fpsValue = Math.round(data.fps);
      if (!this.fpsVisible || fpsValue !== this.lastFpsValue) {
        this.fpsVisible = true;
        this.lastFpsValue = fpsValue;
        this.fpsEl.hidden = false;
        this.fpsEl.textContent = `${fpsValue} fps`;
      }
    } else if (this.fpsVisible) {
      this.fpsVisible = false;
      this.lastFpsValue = -1;
      this.fpsEl.hidden = true;
    }

    // Optional camera mode label (pre-built strings, integer-key diffed)
    if (data.cameraMode !== undefined) {
      let camKey = 1;
      if (data.cameraMode === 'orbit') camKey = 2;
      else if (data.cameraMode === 'aerial') camKey = 3;
      if (camKey !== this.lastCamModeKey) {
        this.lastCamModeKey = camKey;
        this.camModeEl.hidden = false;
        this.camModeLabelEl.textContent = CAMERA_MODE_LABELS[camKey]!;
      }
    }

    // Soft boundary warning (text written once; only classes/aria toggle)
    const warningVisible = state.boundaryWarning > 0.04;
    if (warningVisible !== this.lastWarningVisible) {
      this.lastWarningVisible = warningVisible;
      if (warningVisible && this.lastWarningText.length === 0) {
        this.lastWarningText = BOUNDARY_WARNING_TEXT;
        this.warningEl.textContent = BOUNDARY_WARNING_TEXT;
      }
      this.warningEl.classList.toggle('is-visible', warningVisible);
      this.warningEl.setAttribute('aria-hidden', warningVisible ? 'false' : 'true');
    }

    // Live pose feed for the streetview comparison panel (preallocated scratch
    // object → zero per-frame GC). Reuses the resolved pose + real road name.
    const pose = this.streetviewPoseScratch;
    pose.x = poseX;
    pose.z = poseZ;
    pose.yaw = poseYaw;
    pose.roadName = road;
    this.streetviewPanel.update(pose);
  }

  /** Show a transient pill message (teleport feedback, mode switches, ...). */
  showToast(message: string, durationMs = 1800): void {
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (message !== this.lastToastText) {
      this.lastToastText = message;
      this.toastEl.textContent = message;
    }
    if (!this.toastVisible) {
      this.toastVisible = true;
      this.toastEl.classList.add('is-visible');
      this.toastEl.setAttribute('aria-hidden', 'false');
    }
    if (durationMs > 0) {
      this.toastTimer = window.setTimeout(() => {
        this.toastTimer = null;
        this.toastVisible = false;
        this.toastEl.classList.remove('is-visible');
        this.toastEl.setAttribute('aria-hidden', 'true');
      }, durationMs);
    }
  }

  dispose(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleKeyDown);
    }
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.streetviewPanel.dispose();
    this.element.remove();
  }

  private renderMuteButton(): void {
    this.muteLabelEl.textContent = this.muted ? '环境音：关' : '环境音：开';
    this.muteButton.classList.toggle('is-muted', this.muted);
    this.muteButton.setAttribute('aria-pressed', this.muted ? 'true' : 'false');
    this.muteButton.title = this.muted ? '点击开启环境音（U）' : '点击静音（U）';
    this.muteButton.setAttribute('aria-label', this.muted ? '开启环境音（U）' : '静音（U）');
  }

  private renderTimeOfDayButton(): void {
    const label = HUD_TIME_OF_DAY_LABELS[this.timeOfDay];
    this.todLabelEl.textContent = label;
    this.todButton.dataset.tod = this.timeOfDay;
    this.element.dataset.tod = this.timeOfDay;
    this.todButton.title = `切换时段（T）· 当前：${label}`;
    this.todButton.setAttribute('aria-label', `切换时段，当前 ${label}`);
    this.renderHeadlightChip();
  }

  /** Reflect the handlebar's automatic golden-hour / dusk headlight state. */
  private renderHeadlightChip(): void {
    const chip = HEADLIGHT_CHIP[this.timeOfDay];
    if (chip.text.length === 0) {
      this.headlightEl.hidden = true;
      this.headlightEl.textContent = '';
      this.headlightEl.removeAttribute('data-level');
      this.headlightEl.removeAttribute('title');
      return;
    }
    this.headlightEl.hidden = false;
    this.headlightEl.dataset.level = chip.level;
    this.headlightEl.textContent = chip.text;
    this.headlightEl.title = chip.title;
  }

  private renderAerialButton(): void {
    this.aerialButton.classList.toggle('is-active', this.aerialActive);
    this.aerialButton.setAttribute('aria-pressed', this.aerialActive ? 'true' : 'false');
    const label = this.aerialActive
      ? '退出鸟瞰 170m 大地图（M / Tab）'
      : '鸟瞰 170m 大地图（M / Tab）';
    this.aerialButton.title = label;
    this.aerialButton.setAttribute('aria-label', label);
  }

  /** Reflect the streetview comparison panel open/closed state on the pill. */
  private syncStreetviewButton(open: boolean): void {
    const active = !!open;
    this.streetviewButton.classList.toggle('is-active', active);
    this.streetviewButton.setAttribute('aria-pressed', active ? 'true' : 'false');
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
    if (isEditableTarget(event.target)) return;
    if (event.code === 'KeyV') {
      event.preventDefault();
      this.streetviewPanel.toggle();
      this.syncStreetviewButton(this.streetviewPanel.isOpen);
      return;
    }
    if (event.code !== 'KeyU') return;
    this.setMuted(!this.muted, true);
  };

  /** Delegated click handler: blur whichever HUD button was activated. */
  private readonly handleHudClick = (event: MouseEvent): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest('button');
    if (button instanceof HTMLElement && this.element.contains(button)) button.blur();
  };

  /**
   * Delegated Space guard: prevent native button activation (click is
   * synthesized on Space keyup) and drop focus. The event still bubbles to
   * `window`; because `BikeKeyboardInput` skips Space whose target is a
   * `<button>`, also re-dispatch a clean Space keydown on `window` so the
   * first press still rings the bicycle bell. Enter activation is untouched.
   */
  private readonly handleHudSpaceKeyDown = (event: KeyboardEvent): void => {
    if (!isSpaceKey(event)) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest('button');
    if (!(button instanceof HTMLElement) || !this.element.contains(button)) return;
    event.preventDefault();
    button.blur();
    if (!event.repeat && typeof window !== 'undefined') {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: ' ',
          code: 'Space',
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  };

  /** Delegated Space keyup guard: suppress legacy Space click synthesis. */
  private readonly handleHudSpaceKeyUp = (event: KeyboardEvent): void => {
    if (!isSpaceKey(event)) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest('button');
    if (!(button instanceof HTMLElement) || !this.element.contains(button)) return;
    event.preventDefault();
    button.blur();
  };
}

export function createHud(options?: HudOptions): Hud {
  return new Hud(options);
}
