#!/usr/bin/env node
/**
 * Bike Around Yutai · Robot Cyclist — 全量视觉审计 + 60 FPS 自动巡航基准
 *
 * Phase A (`?bot=audit&dpr=1`):
 *   - 22 张 1280×720 DPR=1 关键视角截图（16 张原始核心 + 6 张 V2 特写/时段/鸟瞰）→ dist/audit-shots/*.png
 *   - V2 新钩子（setTimeOfDay / setAerialMode / getRealFacadeCount）均以可选链调用；
 *     缺失时优雅跳过并记录警告，不会中断审计
 *   - 逐张记录 calls / triangles / roadName / timeOfDay / aerial / x,y,z 等，
 *     并把 realFacadeCount 记入 dist/audit-shots/audit-report.json
 *   - 逐张像素健康分析（RGB 均值/标准差、精确纯白/纯黑占比、>8% 过曝 / >40% 死黑标记）
 *     → shot.pixelStats + 顶层 pixelHealth 汇总
 *   - 校验 __YUTAI_APP__.getLandmarks() 中 6 个地标传送目标（缺失或字段非法则审计失败）
 *     → 顶层 landmarksVerification
 *   - 在首帧就绪记录 bootMs 之后、22 张截图之前，以 ≤ 6000 ms 有界轮询
 *     window.__YUTAI_APP__?.getStats?.()（回退 stats 属性）等待渐进式多图集立面
 *     （facadeAtlasesLoaded >= facadeAtlasCount），再用数次 renderOnce() 排空
 *     每帧预算 2 张的 16× 各向异性纹理升级队列；记录 facadeAtlasCount /
 *     facadeAtlasesLoaded / playerPoseOk 到 audit-report.json
 *   - 使用 .venv/bin/python + PIL 合成 4 列自适应行数的带标签总览图（22 张 → 4×6 = 2560×2160）
 *     → contact-sheet.png
 *
 * Phase B (`?bot=bench&dpr=1`):
 *   - 纯纯视觉/物理真实 RAF 帧节奏下，按 getSliceRoute() 纯追踪自动骑行（无冲刺，~6.7 m/s）
 *   - 沿湖陵二路→西支河主桥→鱼新一路方向巡航至 ≥ 400 m / 路线完成 / 超时 90 s
 *   - 逐帧记录 rAF 时间戳、FPS 分位、draw calls、triangles、海拔、卡死事件 → bench-report.json
 *
 * 注意：不修改 src/ 任何文件。dist/ 由 `pnpm build` 生成；静态服务器只以 ephemeral 端口
 * 本地提供 dist/，且对 `.json.gz` 返回原始 gzip 字节（application/octet-stream，不加
 * Content-Encoding: gzip），与 `vite preview` 行为一致，让 irLoader.ts 走 fflate gunzip。
 */

import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, statSync } from 'node:fs';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const OUT_DIR = path.join(DIST_DIR, 'audit-shots');
const PYTHON_BIN = path.join(ROOT_DIR, '.venv', 'bin', 'python');

const VIEWPORT = { width: 1280, height: 720 };
const DEVICE_SCALE_FACTOR = 1;
const CONTACT_SHEET_COLUMNS = 4;
const CONTACT_SHEET_TILE = { width: 640, height: 360 };
const AERIAL_ALTITUDE_M = 170;
const AERIAL_BACK_OFFSET_M = 115;
const HARDWARE_GPU_ARGS = ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'];
const HARDWARE_GPU_PATTERN = /Apple\s+M3|Apple\s+GPU|ANGLE Metal Renderer:\s*Apple/i;
const SOFTWARE_RENDERER_PATTERN =
  /SwiftShader|llvmpipe|softpipe|software\s+(?:rasterizer|renderer)|Microsoft Basic Render/i;

const READY_TIMEOUT_MS = 90_000;
const NAV_TIMEOUT_MS = 60_000;

/** Reserved preview port this script must never bind or collide with. */
const RESERVED_PORTS = new Set([4188]);
/** Bounded settle wait (ms) for progressive multi-atlas facade streaming before QA shots. */
const FACADE_ATLAS_WAIT_CAP_MS = 6_000;
const FACADE_ATLAS_POLL_INTERVAL_MS = 100;
/** Minimum / stable / maximum `renderOnce()` ticks used to drain the 16× anisotropy queue. */
const FACADE_UPGRADE_MIN_RENDER_TICKS = 4;
const FACADE_UPGRADE_STABLE_TICKS = 4;
const FACADE_UPGRADE_MAX_RENDER_TICKS = 48;

const EXPECTED_LANDMARK_IDS = [
  'xiaoxian_square',
  'huling2_xizhi_bridge',
  'renmin_plaza_feiyue_era',
  'yutai_county_government',
  'yutai_civic_center',
  'yuxin_sinopec',
];
const LANDMARK_NUMERIC_FIELDS = ['x', 'z', 'spawnX', 'spawnZ', 'spawnYaw'];

const SKIP_BUILD = process.argv.includes('--skip-build');

function readArgNumber(name, fallback) {
  const prefix = `--${name}=`;
  const raw = process.argv.find((arg) => arg.startsWith(prefix));
  if (!raw) return fallback;
  const value = Number.parseFloat(raw.slice(prefix.length));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const BENCH_TARGET_DISTANCE_M = readArgNumber('bench-target-m', 400);
const BENCH_MAX_DURATION_SEC = readArgNumber('bench-max-s', 90);

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function assertNode22() {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '', 10);
  if (!Number.isFinite(major) || major < 22) {
    throw new Error(`Node.js >= 22 is required (current: ${process.versions.node}).`);
  }
}

/* -------------------------------------------------------------------------- */
/*  Build & local dist static server                                          */
/* -------------------------------------------------------------------------- */

function runBuild() {
  console.log('\n=== Step 0 · pnpm build ===');
  const env = { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH ?? ''}` };
  return new Promise((resolve, reject) => {
    const child = spawn('pnpm', ['build'], { cwd: ROOT_DIR, env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`pnpm build exited with code ${code}`));
    });
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.hdr': 'application/octet-stream',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.txt': 'text/plain; charset=utf-8',
};

function contentTypeFor(filePath) {
  // Raw gzip bytes for the IR bundle: no Content-Encoding header, so fetch() hands
  // the gzip bytes to irLoader.ts which detects magic bytes and gunzips via fflate.
  if (filePath.endsWith('.json.gz')) return 'application/octet-stream';
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

function startStaticServer() {
  const server = http.createServer((req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end('Method Not Allowed');
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/' || pathname === '') pathname = '/index.html';
      const filePath = path.normalize(path.join(DIST_DIR, pathname));
      if (filePath !== DIST_DIR && !filePath.startsWith(DIST_DIR + path.sep)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      let stat;
      try {
        stat = statSync(filePath);
      } catch {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      if (stat.isDirectory()) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const headers = {
        'Content-Type': contentTypeFor(filePath),
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
      };
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      createReadStream(filePath)
        .once('error', () => res.destroy())
        .pipe(res);
    } catch (error) {
      res.writeHead(500);
      res.end(String(error));
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Unable to obtain ephemeral static server port.'));
        return;
      }
      if (RESERVED_PORTS.has(address.port)) {
        // Never bind the reserved preview port (4188): release and re-bind on
        // a fresh ephemeral port instead.
        server.close(() => {
          startStaticServer().then(resolve, reject);
        });
        return;
      }
      resolve({
        server,
        port: address.port,
        url: `http://127.0.0.1:${address.port}/`,
      });
    });
  });
}

async function closeServer(server) {
  if (!server) return;
  await new Promise((resolve) => server.close(() => resolve()));
}

/* -------------------------------------------------------------------------- */
/*  Browser & diagnostics                                                     */
/* -------------------------------------------------------------------------- */

async function launchBrowser() {
  const baseOptions = { headless: true, args: HARDWARE_GPU_ARGS };
  try {
    const browser = await chromium.launch({ ...baseOptions, channel: 'chrome' });
    return { browser, label: 'Google Chrome (channel: chrome)' };
  } catch (error) {
    console.warn(`[warn] channel "chrome" launch failed: ${errorMessage(error)} — falling back to bundled Chromium`);
  }
  const browser = await chromium.launch(baseOptions);
  return { browser, label: 'Playwright Chromium (bundled)' };
}

function createDiagnosticsBucket() {
  return {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    requestFailures: [],
    httpErrors: [],
  };
}

function attachDiagnostics(page, bucket, label) {
  page.on('console', (message) => {
    const type = message.type();
    if (type !== 'error' && type !== 'warning') return;
    const location = message.location();
    const locationSuffix = location.url ? ` (${location.url}:${location.lineNumber}:${location.columnNumber})` : '';
    const entry = `[${label}] ${message.text()}${locationSuffix}`;
    if (type === 'error') bucket.consoleErrors.push(entry);
    else bucket.consoleWarnings.push(entry);
  });
  page.on('pageerror', (error) => {
    bucket.pageErrors.push(`[${label}] ${error.stack ?? error.message}`);
  });
  page.on('requestfailed', (request) => {
    const failure = request.failure();
    bucket.requestFailures.push(`[${label}] ${request.method()} ${request.url()} — ${failure?.errorText ?? 'failed'}`);
  });
  page.on('response', (response) => {
    const status = response.status();
    if (status < 400) return;
    const url = response.url();
    if (url.endsWith('/favicon.ico')) return;
    bucket.httpErrors.push(`[${label}] HTTP ${status} ${url}`);
  });
}

async function readRendererInfo(page) {
  return page.evaluate(() => {
    const debug = window.__YUTAI_DEBUG__;
    if (!debug || typeof debug.getRendererInfo !== 'function') {
      throw new Error('window.__YUTAI_DEBUG__.getRendererInfo() is unavailable.');
    }
    const info = debug.getRendererInfo();
    const canvas = document.querySelector('#app canvas');
    let gpu = null;
    if (canvas instanceof HTMLCanvasElement) {
      const gl = canvas.getContext('webgl2');
      if (gl) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        gpu = {
          webgl2: typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext,
          vendor: ext ? String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)) : String(gl.getParameter(gl.VENDOR)),
          renderer: ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER)),
        };
      }
    }
    return { info, gpu };
  });
}

function validateRenderer(gpu, info) {
  const renderer = gpu?.renderer ?? info.renderer;
  if (SOFTWARE_RENDERER_PATTERN.test(renderer)) {
    throw new Error(`GPU fell back to a software renderer (forbidden): ${renderer}`);
  }
  if (!HARDWARE_GPU_PATTERN.test(renderer)) {
    throw new Error(`Expected Apple M3 / Apple GPU Metal renderer, got: ${renderer}`);
  }
}

async function waitForAppReady(page, expectedBot) {
  await page.waitForFunction(() => window.__YUTAI_APP__?.ready === true, null, {
    timeout: READY_TIMEOUT_MS,
  });
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
  });
  const mode = await page.evaluate(() => ({
    bot: document.documentElement.dataset.bot ?? null,
    hasApp: Boolean(window.__YUTAI_APP__),
    hasDebug: Boolean(window.__YUTAI_DEBUG__),
    debugReady: window.__YUTAI_DEBUG__?.ready === true,
  }));
  if (mode.bot !== expectedBot) {
    throw new Error(`Page did not enter bot=${expectedBot} mode (data-bot=${String(mode.bot)})`);
  }
  if (!mode.hasApp || !mode.hasDebug || !mode.debugReady) {
    throw new Error(`Yutai debug API incomplete: ${JSON.stringify(mode)}`);
  }
}

function parsePngSize(buffer) {
  if (buffer.length < 24 || buffer.toString('ascii', 1, 4) !== 'PNG') return { width: 0, height: 0 };
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function waitRafTwice(page) {
  return page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

/**
 * Read app telemetry through the optional `getStats?.()` hook, falling back to
 * the live `app.stats` object when no getter is exposed. Never throws.
 */
async function readAppTelemetry(page) {
  return page.evaluate(() => {
    const app = window.__YUTAI_APP__;
    if (!app) return null;
    let stats = null;
    try {
      stats = typeof app.getStats === 'function' ? app.getStats() : app.stats;
    } catch {
      stats = null;
    }
    const finiteOrNull = (value) =>
      typeof value === 'number' && Number.isFinite(value) ? value : null;
    return {
      bootMs: finiteOrNull(stats?.bootMs),
      facadeAtlasCount: finiteOrNull(stats?.facadeAtlasCount),
      facadeAtlasesLoaded: finiteOrNull(stats?.facadeAtlasesLoaded),
      anisotropyTexturesUpgraded: finiteOrNull(stats?.anisotropyTexturesUpgraded),
      realFacadeCount: finiteOrNull(stats?.realFacadeCount),
    };
  });
}

/** True when every streamed facade atlas is loaded (or streaming is inactive / unavailable). */
function facadeAtlasesReady(telemetry) {
  if (!telemetry) return true;
  const total = telemetry.facadeAtlasCount;
  const loaded = telemetry.facadeAtlasesLoaded;
  if (total === null || total <= 0) return true;
  if (loaded === null) return true;
  return loaded >= total;
}

/**
 * Bounded settle wait for Slot 18's progressive multi-atlas streaming.
 *
 * Runs AFTER `bootMs` is recorded at first-paint readiness and BEFORE the 22
 * visual QA screenshots are snapped: polls up to FACADE_ATLAS_WAIT_CAP_MS for
 * `facadeAtlasesLoaded >= facadeAtlasCount` (when `facadeAtlasCount > 0`),
 * then drives a few `renderOnce()` ticks so the budgeted 16× anisotropy
 * upgrade queue (FACADE_UPGRADE_BUDGET_PER_FRAME = 2 textures / frame) drains
 * completely before capture.
 */
async function waitForProgressiveFacadeAtlases(page) {
  const startedAt = Date.now();
  const deadline = startedAt + FACADE_ATLAS_WAIT_CAP_MS;
  let telemetry = await readAppTelemetry(page);
  const initial = telemetry;

  while (!facadeAtlasesReady(telemetry) && Date.now() < deadline) {
    await sleep(FACADE_ATLAS_POLL_INTERVAL_MS);
    telemetry = await readAppTelemetry(page);
  }
  const timedOut = !facadeAtlasesReady(telemetry);
  const waitedMs = Date.now() - startedAt;

  const upgradedBefore =
    telemetry?.anisotropyTexturesUpgraded ?? initial?.anisotropyTexturesUpgraded ?? null;
  let lastUpgraded = upgradedBefore;
  let stableTicks = 0;
  let renderTicks = 0;
  while (renderTicks < FACADE_UPGRADE_MAX_RENDER_TICKS) {
    const tick = await page.evaluate(() => {
      const debug = window.__YUTAI_DEBUG__;
      if (!debug || typeof debug.renderOnce !== 'function') return null;
      debug.renderOnce();
      const app = window.__YUTAI_APP__;
      let stats = null;
      try {
        stats = app ? (typeof app.getStats === 'function' ? app.getStats() : app.stats) : null;
      } catch {
        stats = null;
      }
      const value = stats?.anisotropyTexturesUpgraded;
      return { upgraded: typeof value === 'number' && Number.isFinite(value) ? value : null };
    });
    if (!tick) break;
    renderTicks += 1;
    if (tick.upgraded === null) {
      // No anisotropy telemetry: run a small fixed number of ticks instead.
      if (renderTicks >= FACADE_UPGRADE_MIN_RENDER_TICKS) break;
      continue;
    }
    if (tick.upgraded === lastUpgraded) {
      stableTicks += 1;
      if (stableTicks >= FACADE_UPGRADE_STABLE_TICKS) break;
    } else {
      lastUpgraded = tick.upgraded;
      stableTicks = 0;
    }
  }

  const after = await readAppTelemetry(page);
  const finalTelemetry = after ?? telemetry;
  const summary = {
    capMs: FACADE_ATLAS_WAIT_CAP_MS,
    waitedMs,
    timedOut,
    facadeAtlasCountBefore: initial?.facadeAtlasCount ?? null,
    facadeAtlasesLoadedBefore: initial?.facadeAtlasesLoaded ?? null,
    facadeAtlasCount: finalTelemetry?.facadeAtlasCount ?? null,
    facadeAtlasesLoaded: finalTelemetry?.facadeAtlasesLoaded ?? null,
    anisotropyTexturesUpgradedBefore: upgradedBefore,
    anisotropyTexturesUpgradedAfter: finalTelemetry?.anisotropyTexturesUpgraded ?? null,
    renderTicks,
  };
  console.log(
    `Progressive facade atlas settle: ${summary.facadeAtlasesLoaded ?? 'n/a'}/${summary.facadeAtlasCount ?? 'n/a'} loaded ` +
      `(first-paint ${summary.facadeAtlasesLoadedBefore ?? 'n/a'}/${summary.facadeAtlasCountBefore ?? 'n/a'}, ` +
      `waited ${waitedMs} ms${timedOut ? ` — cap ${FACADE_ATLAS_WAIT_CAP_MS} ms reached` : ''}) · ` +
      `anisotropy 16× drain: ${renderTicks} renderOnce tick(s) ` +
      `(upgraded ${summary.anisotropyTexturesUpgradedBefore ?? 'n/a'} -> ${summary.anisotropyTexturesUpgradedAfter ?? 'n/a'})`,
  );
  if (timedOut) {
    console.warn(
      `[warn] Progressive facade atlas settle timed out after ${FACADE_ATLAS_WAIT_CAP_MS} ms — ` +
        `continuing audit with ${summary.facadeAtlasesLoaded ?? 'n/a'}/${summary.facadeAtlasCount ?? 'n/a'} atlases loaded.`,
    );
  }
  return summary;
}

/** Verify `getPlayerPose?.()` returns finite x/z/heading + non-empty roadName when exposed. */
async function verifyPlayerPose(page) {
  return page.evaluate(() => {
    const app = window.__YUTAI_APP__;
    if (!app || typeof app.getPlayerPose !== 'function') {
      return { exposed: false, ok: null, pose: null, error: null };
    }
    const finite = (value) => typeof value === 'number' && Number.isFinite(value);
    try {
      const pose = app.getPlayerPose();
      const roadName = typeof pose?.roadName === 'string' ? pose.roadName : '';
      const ok =
        Boolean(pose) &&
        finite(pose?.x) &&
        finite(pose?.z) &&
        finite(pose?.heading) &&
        roadName.trim().length > 0;
      return {
        exposed: true,
        ok,
        pose: {
          x: finite(pose?.x) ? pose.x : null,
          z: finite(pose?.z) ? pose.z : null,
          heading: finite(pose?.heading) ? pose.heading : null,
          roadName: typeof pose?.roadName === 'string' ? pose.roadName : null,
        },
        error: null,
      };
    } catch (error) {
      return {
        exposed: true,
        ok: false,
        pose: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

/* -------------------------------------------------------------------------- */
/*  Phase A · Visual audit shot list                                          */
/* -------------------------------------------------------------------------- */

const AUDIT_SHOTS = [
  {
    file: '01_spawn_first_person.png',
    title: '湖陵二路出生点 · 孝贤广场旁 · 第一人称',
    kind: 'spawn',
  },
  {
    file: '02_spawn_third_person.png',
    title: '湖陵二路出生点 · 第三人称追尾视角',
    kind: 'third',
  },
  {
    file: '03_xiaoxian_plaza_hero.png',
    title: '孝贤广场 & 孝贤阁 · 英雄机位',
    // Wave-7 surgical reframe (FOV 72°, 1280×720):
    // pos [23.4,14.2,33.8] → lookAt [53.5,2.7,14.6]. Nudged east/south so the
    // foreground magnolia lamp world(22, 11.5) sits cleanly outside left
    // (pxX <= -26.6) and world(20, 24) is behind the camera — zero edge-clipped
    // lamp globes. Zero bottom-cropped or left-sliced walkers: plaza#37 is
    // grounded head-to-toe inside (feetY = 698.9, 21 px margin above bottom) and
    // plaza#28 sits cleanly below bottom (headY = 738.1). The 6.0 m 「孝」 hero
    // medallion (pxX 349..495, pxY 534..636), inner x=28 medallion (pxX >= 78.2),
    // 闵子骞 statue & tablet, all 8 wall steles (pxX 220..1115), and 孝贤阁
    // plaque (pxX 538) + roof finial (pxY 112, 112 px sky headroom) all sit
    // cleanly inside safe margins with zero lamp/planter occlusion.
    kind: 'free',
    pos: [23.4, 14.2, 33.8],
    lookAt: [53.5, 2.7, 14.6],
    riderLandmark: 'xiaoxian_square',
    roadName: '湖陵二路',
    place: '孝贤广场 & 孝贤阁',
  },
  {
    file: '04_huling2_streetscape.png',
    title: '湖陵二路商业街景 · 南行',
    kind: 'ride',
    x: 27.17,
    z: 475,
    yaw: -3.0596,
  },
  {
    file: '05_xizhi_bridge_approach.png',
    title: '湖陵二路西支河主桥 · 北引坡与桥头石柱',
    kind: 'ride',
    x: 7.34,
    z: 136,
    yaw: -2.9105,
  },
  {
    file: '06_xizhi_bridge_crest.png',
    title: '西支河主桥桥顶 · 东望河面与垂柳',
    // Elevated free-camera sightline on the east sidewalk between the picket fence
    // (x ≈ 21.2) and the carved stone balustrade (x ≈ 25.0), in the lamp bay between
    // the bridge lamp stations at z ≈ 185.5 and z ≈ 197.3 (deckTop 1.5 + 2.6 m).
    // Looking 9° south of east / 13° down at the 西支河 water surface (y = -1.8):
    // zero bridge/double-arm lamp poles or fence pickets in the frustum; lotus relief
    // panels + balustrade fill the lower third, river + willow banks fill mid-frame.
    kind: 'free',
    pos: [22.2, 4.1, 190.5],
    lookAt: [47.44, -1.8, 194.5],
    riderTeleport: [13.1, 197.51, -1.4],
    roadName: '湖陵二路',
    place: '西支河主桥桥顶',
  },
  {
    file: '07_xizhi_bridge_side_hero.png',
    title: '西支河主桥 · 河面斜侧英雄机位',
    // Wave-4 precision reframe from the WEST bank over open river water at
    // (-40, 12, 221), looking east-southeast 15.5° / down 14.5°. The east-bank
    // pose could never show the NW boat dock (world ≈ -18,193) because the bridge
    // deck occluded it; from mid-river west the dock sits foreground-left of the
    // bridge with zero deck/plaque occlusion. Bridge deck spans pxX 110–1177
    // (83.4% width) and pxY 291–418 (127 px tall, ~2× Wave-3), full silhouette
    // with pylons pxY 257–423; both battered ashlar banks enter symmetrically,
    // and the dark apartment slab is completely behind the camera.
    kind: 'free',
    pos: [-40, 12, 221],
    lookAt: [11.31, -1.77, 206.77],
    riderLandmark: 'huling2_xizhi_bridge',
    roadName: '湖陵二路',
    place: '湖陵二路西支河主桥',
  },
  {
    file: '08_yuxin1_intersection.png',
    title: '湖陵二路 × 鱼新一路 · 信号灯路口',
    kind: 'ride',
    x: 39.96,
    z: 630,
    yaw: -3.0592,
  },
  {
    file: '09_yuxin1_commercial_signs.png',
    title: '鱼新一路东行 · 沿街店招与骑楼立面',
    kind: 'ride',
    x: 120,
    z: 648.63,
    yaw: -1.4847,
  },
  {
    file: '10_feiyue_renmin_hub.png',
    title: '人民商场 / 飞跃时代广场商圈 · 英雄机位',
    // Wave-4 precision tighten: moved 12 m closer along the SE sightline and 4.5 m
    // lower than Wave-3 (pos [540,28,802] → [530,23.5,791], yaw -132° → -134.5°,
    // pitch -22° → -22.5°). SE distance to hub centre drops ~18%, enlarging the
    // 人民商场 fascia (46×34 → 51×45 px), 周大福 (17×12 → 16×14), curved SE LED
    // (231×113 → 344×165), roof billboards (405×153 → 535×218) and east 2F
    // 运动服饰二楼 bay (12×13 → 12×17) while the full 82 m podium + billboards +
    // LED + entrance pylon + forecourt remain unclipped inside NDC x[-0.62,+0.65],
    // top billboard at py 73, podium bottom at py 586, zero IR tree/building occlusion.
    kind: 'free',
    pos: [530, 23.5, 791],
    lookAt: [491.15, 0.54, 751.46],
    riderLandmark: 'renmin_plaza_feiyue_era',
    roadName: '鱼新二路',
    place: '人民商场 / 飞跃时代广场商圈',
  },
  {
    file: '11_county_government.png',
    title: '鱼台县人民政府 · 英雄机位',
    kind: 'free',
    pos: [28.6, 22, -815],
    lookAt: [28.6, 7, -876.63],
    riderLandmark: 'yutai_county_government',
    roadName: '北环路',
    place: '鱼台县人民政府',
  },
  {
    file: '12_civic_center.png',
    title: '鱼台市民中心·博物馆·图书馆 · 英雄机位',
    // Wave-4 precision pullback: +2.5 m south (z -1092 → -1089.5) with +0.5 m
    // camera height and lookAt y lowered 8 → 7.5 (pitch -14.24° → -14.54°) so the
    // full row of white-ball forecourt bollards clears the bottom edge at py 679
    // (~41 px margin above y=720). Roof sign board pxX 502–778 / pxY 231–258,
    // 12×1.6 m bronze canopy fascia pxX 576–704 / pxY 410–426, 博物馆/图书馆 wing
    // signs pxX 293–338 & 942–986 / pxY 323–332, and 孝贤之光 sculpture pxX 577–703
    // / pxY 539–677 stay centred, bold and unclipped with no IR occlusion.
    kind: 'free',
    pos: [30.5, 24.5, -1089.5],
    lookAt: [30.5, 7.5, -1155.04],
    riderLandmark: 'yutai_civic_center',
    roadName: '湖陵二路',
    place: '鱼台市民中心·博物馆·图书馆',
  },
  {
    file: '13_old_town_alley.png',
    title: '老城民居街巷 · 古亭老街片区',
    kind: 'ride',
    x: 380,
    z: 238.47,
    yaw: -1.4847,
  },
  {
    file: '14_aerial_core_south.png',
    title: '高空俯瞰 · 孝贤广场—湖陵二路—西支河',
    kind: 'free',
    pos: [-20, 220, -160],
    lookAt: [25, 0, 420],
    riderLandmark: 'xiaoxian_square',
    roadName: '湖陵二路',
    place: '全城俯瞰（北 → 南）',
  },
  {
    file: '15_aerial_bridge_river.png',
    title: '高空俯瞰 · 西支河弯道与主桥',
    kind: 'free',
    pos: [90, 95, 110],
    lookAt: [13, 1.5, 197.5],
    riderLandmark: 'huling2_xizhi_bridge',
    roadName: '古亭老街',
    place: '西支河弯道与主桥俯瞰',
  },
  {
    file: '16_horizon_edge.png',
    title: '北缘地平线 · 白杨林带 / 远景剪影 / 高度雾',
    kind: 'free',
    pos: [-96, 14, -1190],
    lookAt: [-110, 10, -2300],
    riderTeleport: [-101.99, -1190, 0.04],
    roadName: '湖陵二路',
    place: '城市北缘地平线',
  },
  {
    file: '17_yuxin1_real_shopfronts.png',
    title: '鱼新一路实景商铺 · 百度街景立面 / 电线杆 / 三轮车',
    // Shifted 5.3 m out of the south-edge utility-pole / colonnade shadow
    // (x 360.2 → 364.0, z 631.7 → 628.0, north half of the 鱼新一路 carriageway,
    // 0.5 m north of the road centerline) and panned 4° toward the shopfront row.
    // The foreground utility pole at (362.60, 632.78) is now behind-right and 100%
    // outside the frustum (incl. plinth + crossarms); the real north-side shopfronts
    // (bld_01591/bld_01587/bld_01585/bld_01571) fill the view.
    kind: 'ride',
    x: 364.0,
    z: 628.0,
    yaw: -1.05,
  },
  {
    file: '18_sinopec_school_gate.png',
    title: '中石化易捷加油站 & 谷亭镇建设小学门楼',
    // Open-carriageway sightline on 鱼新一路 (north half-lane, camera y = 4.0 m)
    // aimed east-northeast so the north-side SINOPEC canopy / price totem / Easy
    // Joy store and the south-side 谷亭镇建设小学 gate archway + signboard both fit.
    kind: 'free',
    pos: [427, 4, 623.73],
    lookAt: [463.75, 3.65, 607.94],
    riderLandmark: 'yuxin_sinopec',
    roadName: '鱼新一路',
    place: '鱼新一路 · 中石化易捷 & 建设小学',
  },
  {
    file: '19_huling2_2021_streetscape.png',
    title: '孝贤大道 / 湖陵二路北段 · 2021-07 实景立面 / 法桐绿篱盲道',
    kind: 'ride',
    x: -18.66,
    z: -175.39,
    yaw: 0.0713,
  },
  {
    file: '20_golden_hour_river.png',
    title: '黄金时刻 · 西支河落日 / 主桥剪影',
    kind: 'free',
    timeOfDay: 'golden',
    pos: [42, 7.5, 190],
    lookAt: [-80, 1.0, 248],
    riderLandmark: 'huling2_xizhi_bridge',
    roadName: '湖陵二路',
    place: '西支河落日 · 黄金时刻',
  },
  {
    file: '21_dusk_huling2_lights.png',
    title: '黄昏华灯 · 湖陵二路店招 / 路灯 / 泛光窗户',
    kind: 'ride',
    timeOfDay: 'dusk',
    x: -23.93,
    z: -94.67,
    yaw: -3.0714,
  },
  {
    file: '22_aerial_city_map_170m.png',
    title: '170 m 高空鸟瞰大地图 · 孝贤广场—湖陵二路—西支河',
    kind: 'aerial',
    x: -4.82,
    z: 105.71,
    yaw: -3.0133,
    roadName: '湖陵二路',
    place: '170 m 高空鸟瞰大地图',
  },
];

const CONTACT_SHEET_PY = `
import json
import os
import sys
from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageStat

MAX_PURE_WHITE_PCT = 8
MAX_PURE_BLACK_PCT = 40
WHITE_LUT = [1 if value == 255 else 0 for value in range(256)]
BLACK_LUT = [1 if value == 0 else 0 for value in range(256)]


def count_pure_pixels(r_band, g_band, b_band, lut):
    mask = ImageChops.darker(
        ImageChops.darker(r_band.point(lut), g_band.point(lut)),
        b_band.point(lut),
    )
    return mask.histogram()[1]


shots_dir = sys.argv[1]
report_path = sys.argv[2]

with open(report_path, "r", encoding="utf-8") as f:
    report = json.load(f)

shots = report.get("shots", [])
cols = 4
rows = max(1, (len(shots) + cols - 1) // cols)
tile_w, tile_h = 640, 360
sheet = Image.new("RGB", (cols * tile_w, rows * tile_h), (16, 18, 22))
draw = ImageDraw.Draw(sheet, "RGBA")

font_candidates = [
    ("/System/Library/Fonts/Hiragino Sans GB.ttc", 1),
    ("/System/Library/Fonts/Hiragino Sans GB.ttc", 0),
    ("/System/Library/Fonts/STHeiti Medium.ttc", 0),
    ("/System/Library/Fonts/Supplemental/Arial Unicode.ttf", 0),
]
title_font = None
small_font = None
for font_path, font_index in font_candidates:
    try:
        title_font = ImageFont.truetype(font_path, 18, index=font_index)
        small_font = ImageFont.truetype(font_path, 12, index=font_index)
        break
    except Exception:
        continue
if title_font is None:
    title_font = ImageFont.load_default()
    small_font = ImageFont.load_default()

for index, shot in enumerate(shots[: cols * rows]):
    path = os.path.join(shots_dir, shot["file"])
    img = Image.open(path).convert("RGB")
    width, height = img.size

    lum = img.convert("L")
    lum_stat = ImageStat.Stat(lum)
    rgb_stat = ImageStat.Stat(img)
    r_band, g_band, b_band = img.split()
    pure_white_pixels = count_pure_pixels(r_band, g_band, b_band, WHITE_LUT)
    pure_black_pixels = count_pure_pixels(r_band, g_band, b_band, BLACK_LUT)
    total = max(1, width * height)

    mean_r = round(rgb_stat.mean[0], 2)
    mean_g = round(rgb_stat.mean[1], 2)
    mean_b = round(rgb_stat.mean[2], 2)
    std_r = round(rgb_stat.stddev[0], 2)
    std_g = round(rgb_stat.stddev[1], 2)
    std_b = round(rgb_stat.stddev[2], 2)
    std_lum = round(lum_stat.stddev[0], 2)
    pure_white_ratio = round(pure_white_pixels / total, 6)
    pure_black_ratio = round(pure_black_pixels / total, 6)
    pure_white_pct = round((pure_white_pixels / total) * 100.0, 4)
    pure_black_pct = round((pure_black_pixels / total) * 100.0, 4)

    white_blowout = pure_white_pct > MAX_PURE_WHITE_PCT
    black_crush = pure_black_pct > MAX_PURE_BLACK_PCT
    flags = []
    if white_blowout:
        flags.append("pure_white_blowout_gt_8pct")
    if black_crush:
        flags.append("pure_black_crush_gt_40pct")

    shot["pixelStats"] = {
        "meanLuminance": round(lum_stat.mean[0], 2),
        "stdDevLuminance": std_lum,
        "pureBlackRatio": pure_black_ratio,
        "pureWhiteRatio": pure_white_ratio,
        "meanRGB": [mean_r, mean_g, mean_b],
        "meanR": mean_r,
        "meanG": mean_g,
        "meanB": mean_b,
        "stdDevRGB": [std_r, std_g, std_b],
        "stdDev": std_lum,
        "pureWhitePct": pure_white_pct,
        "pureBlackPct": pure_black_pct,
        "whiteBlowout": white_blowout,
        "blackCrush": black_crush,
        "flags": flags,
        "healthy": len(flags) == 0,
    }

    tile = img.resize((tile_w, tile_h), Image.LANCZOS)
    col = index % cols
    row = index // cols
    ox = col * tile_w
    oy = row * tile_h
    sheet.paste(tile, (ox, oy))

    overlay_h = 58
    draw.rectangle((ox, oy + tile_h - overlay_h, ox + tile_w - 1, oy + tile_h - 1), fill=(8, 10, 14, 192))
    title = f'{index + 1:02d}  {shot.get("title", shot["file"])}'
    tris = shot.get("triangles", 0)
    calls = shot.get("calls", 0)
    elev = shot.get("y", 0.0)
    road = shot.get("roadName", "") or "-"
    meta = f'calls {calls}  ·  tris {tris / 1000.0:.1f}k  ·  y {elev:.2f}m  ·  {road}'
    draw.text((ox + 12, oy + tile_h - overlay_h + 8), title, font=title_font, fill=(255, 255, 255, 255))
    draw.text((ox + 12, oy + tile_h - overlay_h + 34), meta, font=small_font, fill=(205, 214, 226, 240))
    draw.rectangle((ox, oy, ox + tile_w - 1, oy + tile_h - 1), outline=(255, 255, 255, 36), width=1)

sheet_path = os.path.join(shots_dir, "contact-sheet.png")
tmp_path = sheet_path + ".tmp.png"
sheet.save(tmp_path, format="PNG", optimize=True)
os.replace(tmp_path, sheet_path)

report["contactSheet"] = {
    "path": sheet_path,
    "width": cols * tile_w,
    "height": rows * tile_h,
    "columns": cols,
    "rows": rows,
    "tileWidth": tile_w,
    "tileHeight": tile_h,
    "tiles": len(shots),
}

white_blowout_shots = []
black_crush_shots = []
flagged_shots = []
healthy_shots = 0
for shot in shots:
    stats = shot.get("pixelStats") or {}
    file_name = shot.get("file", "")
    pure_white_pct = stats.get("pureWhitePct", 0.0)
    pure_black_pct = stats.get("pureBlackPct", 0.0)
    flags = stats.get("flags", [])
    if stats.get("healthy", len(flags) == 0):
        healthy_shots += 1
    if pure_white_pct > MAX_PURE_WHITE_PCT:
        white_blowout_shots.append({"file": file_name, "pureWhitePct": pure_white_pct})
    if pure_black_pct > MAX_PURE_BLACK_PCT:
        black_crush_shots.append({"file": file_name, "pureBlackPct": pure_black_pct})
    if flags:
        flagged_shots.append({
            "file": file_name,
            "pureWhitePct": pure_white_pct,
            "pureBlackPct": pure_black_pct,
            "flags": flags,
        })

report["pixelHealth"] = {
    "thresholds": {"maxPureWhitePct": MAX_PURE_WHITE_PCT, "maxPureBlackPct": MAX_PURE_BLACK_PCT},
    "totalShots": len(shots),
    "healthyShots": healthy_shots,
    "allHealthy": len(flagged_shots) == 0 and healthy_shots == len(shots),
    "whiteBlowoutShots": white_blowout_shots,
    "blackCrushShots": black_crush_shots,
    "flaggedShots": flagged_shots,
}

with open(report_path, "w", encoding="utf-8") as f:
    json.dump(report, f, ensure_ascii=False, indent=2)
    f.write("\\n")

print(json.dumps({
    "contactSheet": sheet_path,
    "width": cols * tile_w,
    "height": rows * tile_h,
    "tiles": len(shots),
    "pixelHealth": report["pixelHealth"],
}, ensure_ascii=False))
`;

async function verifyLandmarks(page) {
  const rawResult = await page.evaluate(() => {
    const app = window.__YUTAI_APP__;
    if (!app || typeof app.getLandmarks !== 'function') {
      return { available: false, landmarks: [] };
    }
    const landmarks = app.getLandmarks();
    if (!Array.isArray(landmarks)) {
      return { available: false, landmarks: [] };
    }
    return { available: true, landmarks };
  });

  const byId = new Map();
  const actualIds = [];
  for (const entry of rawResult.landmarks) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') continue;
    if (byId.has(entry.id)) continue;
    byId.set(entry.id, entry);
    actualIds.push(entry.id);
  }

  const missingIds = [];
  const invalidEntries = [];
  const items = [];
  for (const id of EXPECTED_LANDMARK_IDS) {
    const entry = byId.get(id);
    if (!entry) {
      missingIds.push(id);
      items.push({
        id,
        found: false,
        valid: false,
        name: null,
        x: null,
        z: null,
        spawnX: null,
        spawnZ: null,
        spawnYaw: null,
        problems: ['missing'],
      });
      continue;
    }
    const problems = [];
    if (typeof entry.name !== 'string' || entry.name.trim().length === 0) problems.push('name');
    for (const field of LANDMARK_NUMERIC_FIELDS) {
      if (typeof entry[field] !== 'number' || !Number.isFinite(entry[field])) problems.push(field);
    }
    const valid = problems.length === 0;
    if (!valid) invalidEntries.push({ id, problems });
    const finiteOrNull = (value) =>
      typeof value === 'number' && Number.isFinite(value) ? value : null;
    items.push({
      id,
      found: true,
      valid,
      name: typeof entry.name === 'string' ? entry.name : null,
      x: finiteOrNull(entry.x),
      z: finiteOrNull(entry.z),
      spawnX: finiteOrNull(entry.spawnX),
      spawnZ: finiteOrNull(entry.spawnZ),
      spawnYaw: finiteOrNull(entry.spawnYaw),
      problems,
    });
  }

  const passed = missingIds.length === 0 && invalidEntries.length === 0;
  return {
    available: rawResult.available,
    expectedIds: [...EXPECTED_LANDMARK_IDS],
    actualIds,
    count: actualIds.length,
    missingIds,
    invalidEntries,
    passed,
    items,
  };
}

async function readFacadeManifestEntriesCount(rootDir) {
  const candidates = [
    path.join(rootDir, 'public/assets/facades/facade-manifest.json'),
    path.join(rootDir, 'dist/assets/facades/facade-manifest.json'),
  ];
  let lastError = null;
  for (const candidate of candidates) {
    try {
      const manifest = JSON.parse(await readFile(candidate, 'utf8'));
      if (!Array.isArray(manifest?.entries)) {
        lastError = `${candidate}: manifest.entries is not an array`;
        continue;
      }
      const manifestRoot = path.resolve(path.dirname(candidate), '..', '..');
      const manifestAtlases = Array.isArray(manifest.atlases) ? manifest.atlases : null;
      let manifestAtlasesCount = null;
      let atlasFilesPresentCount = null;
      const missingAtlases = [];
      if (manifestAtlases) {
        manifestAtlasesCount = manifestAtlases.length;
        atlasFilesPresentCount = 0;
        for (const atlasEntry of manifestAtlases) {
          const atlasRef =
            typeof atlasEntry === 'string'
              ? atlasEntry
              : atlasEntry && typeof atlasEntry === 'object'
                ? atlasEntry.file ?? atlasEntry.path ?? atlasEntry.url ?? null
                : null;
          let present = false;
          if (typeof atlasRef === 'string' && atlasRef.trim().length > 0) {
            const rel = atlasRef.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
            try {
              await access(path.resolve(manifestRoot, rel));
              present = true;
            } catch {
              present = false;
            }
          }
          if (present) atlasFilesPresentCount += 1;
          else missingAtlases.push(atlasRef ?? String(atlasEntry));
        }
      }
      return {
        manifestEntriesCount: manifest.entries.length,
        manifestAtlasesCount,
        atlasFilesPresentCount,
        missingAtlases,
        manifestPath: candidate,
        manifestRoot,
        manifestError: null,
      };
    } catch (error) {
      lastError = `${candidate}: ${errorMessage(error)}`;
    }
  }
  return {
    manifestEntriesCount: null,
    manifestAtlasesCount: null,
    atlasFilesPresentCount: null,
    missingAtlases: [],
    manifestPath: null,
    manifestRoot: null,
    manifestError: lastError,
  };
}

async function verifyRealFacades(page, rootDir = ROOT_DIR) {
  const manifestInfo = await readFacadeManifestEntriesCount(rootDir);
  const probe = await page.evaluate(() => {
    const app = window.__YUTAI_APP__;
    if (!app) {
      return {
        realFacadeCount: null,
        realFacadeCountSource: 'unavailable',
        realFacadeEdgesCount: null,
        realFacadeEdgesSource: 'unavailable',
        error: null,
      };
    }

    let realFacadeCount = null;
    let realFacadeCountSource = 'unavailable';
    let error = null;
    if (typeof app.getRealFacadeCount === 'function') {
      try {
        const value = app.getRealFacadeCount();
        if (typeof value === 'number' && Number.isFinite(value)) {
          realFacadeCount = value;
          realFacadeCountSource = 'getRealFacadeCount';
        } else {
          realFacadeCountSource = 'getRealFacadeCount-invalid';
        }
      } catch (probeError) {
        realFacadeCountSource = 'getRealFacadeCount-error';
        error = probeError instanceof Error ? probeError.message : String(probeError);
      }
    }
    if (realFacadeCount === null) {
      const fallback = app.stats?.realFacadeCount;
      if (typeof fallback === 'number' && Number.isFinite(fallback)) {
        realFacadeCount = fallback;
        realFacadeCountSource = 'stats.realFacadeCount';
      }
    }

    const edgesRaw = app.stats?.world?.buildings?.realFacadeEdgesCount;
    const realFacadeEdgesCount =
      typeof edgesRaw === 'number' && Number.isFinite(edgesRaw) ? edgesRaw : null;
    return {
      realFacadeCount,
      realFacadeCountSource,
      realFacadeEdgesCount,
      realFacadeEdgesSource:
        realFacadeEdgesCount !== null ? 'stats.world.buildings.realFacadeEdgesCount' : 'unavailable',
      error,
    };
  });

  const manifestEntriesCount = manifestInfo.manifestEntriesCount;
  const manifestAtlasesCount = manifestInfo.manifestAtlasesCount;
  const atlasFilesPresentCount = manifestInfo.atlasFilesPresentCount;
  const missingAtlases = manifestInfo.missingAtlases;
  const realFacadeCount = probe.realFacadeCount;
  const realFacadeEdgesCount = probe.realFacadeEdgesCount;
  const unmappedCount =
    manifestEntriesCount !== null && realFacadeEdgesCount !== null
      ? Math.max(0, manifestEntriesCount - realFacadeEdgesCount)
      : null;
  const pass =
    manifestEntriesCount !== null &&
    manifestEntriesCount > 0 &&
    realFacadeCount === manifestEntriesCount &&
    realFacadeEdgesCount === manifestEntriesCount &&
    (manifestAtlasesCount === null ||
      (manifestAtlasesCount > 0 && atlasFilesPresentCount === manifestAtlasesCount));

  return {
    pass,
    manifestEntriesCount,
    manifestAtlasesCount,
    atlasFilesPresentCount,
    missingAtlases,
    realFacadeCount,
    realFacadeEdgesCount,
    unmappedCount,
    realFacadeCountSource: probe.realFacadeCountSource,
    realFacadeEdgesSource: probe.realFacadeEdgesSource,
    manifestPath: manifestInfo.manifestPath,
    manifestError: manifestInfo.manifestError,
    error: probe.error ?? null,
  };
}

function logPixelHealthSummary(pixelHealth) {
  if (!pixelHealth) return;
  const thresholds = pixelHealth.thresholds ?? { maxPureWhitePct: 8, maxPureBlackPct: 40 };
  const whiteBlowoutShots = pixelHealth.whiteBlowoutShots ?? [];
  const blackCrushShots = pixelHealth.blackCrushShots ?? [];
  const flaggedShots = pixelHealth.flaggedShots ?? [];
  console.log(
    `Pixel health: ${pixelHealth.healthyShots}/${pixelHealth.totalShots} healthy · ` +
      `allHealthy=${pixelHealth.allHealthy} · ` +
      `whiteBlowout(>${thresholds.maxPureWhitePct}%)=${whiteBlowoutShots.length} · ` +
      `blackCrush(>${thresholds.maxPureBlackPct}%)=${blackCrushShots.length}`,
  );
  if (whiteBlowoutShots.length > 0) {
    console.warn(
      `[warn] Pure-white blowout detected (> ${thresholds.maxPureWhitePct}%): ` +
        whiteBlowoutShots.map((item) => `${item.file}=${item.pureWhitePct}%`).join(', '),
    );
  }
  if (blackCrushShots.length > 0) {
    console.warn(
      `[warn] Pure-black crush detected (> ${thresholds.maxPureBlackPct}%): ` +
        blackCrushShots.map((item) => `${item.file}=${item.pureBlackPct}%`).join(', '),
    );
  }
  if (flaggedShots.length > 0) {
    console.warn(`[warn] Flagged shots: ${JSON.stringify(flaggedShots)}`);
  }
}

async function captureAuditShots(page) {
  console.log(`\n=== Phase A · ?bot=audit&dpr=1 ${AUDIT_SHOTS.length}-shot visual audit ===`);

  // Record bootMs strictly at first-paint readiness BEFORE the progressive
  // facade-atlas settle wait so the audit wait never inflates bootMs.
  const bootTelemetry = await readAppTelemetry(page);
  console.log(
    `First-paint telemetry: bootMs=${bootTelemetry?.bootMs ?? 'n/a'} ms · ` +
      `facadeAtlasCount=${bootTelemetry?.facadeAtlasCount ?? 'n/a'} · ` +
      `facadeAtlasesLoaded=${bootTelemetry?.facadeAtlasesLoaded ?? 'n/a'} · ` +
      `anisotropyTexturesUpgraded=${bootTelemetry?.anisotropyTexturesUpgraded ?? 'n/a'}`,
  );

  // Bounded settle: stream in every progressive facade atlas and drain the
  // budgeted 16× anisotropy upgrade queue before any QA screenshot is snapped.
  const facadeAtlasWait = await waitForProgressiveFacadeAtlases(page);
  const settledTelemetry = await readAppTelemetry(page);

  const poseProbe = await verifyPlayerPose(page);
  if (!poseProbe.exposed) {
    console.log('Player pose (getPlayerPose): not exposed — playerPoseOk=null');
  } else if (poseProbe.ok) {
    const pose = poseProbe.pose ?? {};
    const fmt = (value, digits) =>
      typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : 'n/a';
    console.log(
      `Player pose (getPlayerPose): OK — x=${fmt(pose.x, 2)} z=${fmt(pose.z, 2)} ` +
        `heading=${fmt(pose.heading, 3)} road="${pose.roadName ?? ''}"`,
    );
  } else {
    console.warn(
      `[warn] getPlayerPose() returned non-finite or empty fields — ` +
        `pose=${JSON.stringify(poseProbe.pose)} error=${poseProbe.error ?? 'none'}`,
    );
  }

  const landmarksVerification = await verifyLandmarks(page);
  console.log(
    `Landmarks verification: ${landmarksVerification.passed ? 'PASS' : 'FAIL'} — ` +
      `${landmarksVerification.count} returned, expected ${landmarksVerification.expectedIds.length}, ` +
      `missing=${landmarksVerification.missingIds.length}, invalid=${landmarksVerification.invalidEntries.length}`,
  );
  if (!landmarksVerification.passed) {
    console.warn(
      `[warn] Landmark teleport target verification FAILED — ` +
        `missing=${JSON.stringify(landmarksVerification.missingIds)} ` +
        `invalid=${JSON.stringify(landmarksVerification.invalidEntries)}`,
    );
  }

  // Probe V2 hooks once up front. Every hook below is invoked through a safe
  // `typeof ... === 'function'` / optional-chaining guard so the audit still
  // completes (with clear warnings) if an older bundle lacks a hook.
  const hookAvailability = await page.evaluate(() => {
    const app = window.__YUTAI_APP__;
    return {
      setTimeOfDay: typeof app?.setTimeOfDay === 'function',
      getTimeOfDay: typeof app?.getTimeOfDay === 'function',
      setAerialMode: typeof app?.setAerialMode === 'function',
      getRealFacadeCount: typeof app?.getRealFacadeCount === 'function',
    };
  });
  console.log(`V2 hooks: ${JSON.stringify(hookAvailability)}`);
  if (!hookAvailability.setTimeOfDay) {
    console.warn('[warn] __YUTAI_APP__.setTimeOfDay() is unavailable — golden/dusk shots will keep default lighting.');
  }
  if (!hookAvailability.setAerialMode) {
    console.warn('[warn] __YUTAI_APP__.setAerialMode() is unavailable — aerial shot will use the 170 m free-camera fallback.');
  }
  if (!hookAvailability.getRealFacadeCount) {
    console.warn('[warn] __YUTAI_APP__.getRealFacadeCount() is unavailable — realFacadeCount will fall back to stats.realFacadeCount.');
  }

  const realFacadeVerification = await verifyRealFacades(page, ROOT_DIR);
  const realFacade = {
    count: realFacadeVerification.realFacadeCount,
    edgesCount: realFacadeVerification.realFacadeEdgesCount,
    source: realFacadeVerification.realFacadeCountSource,
    error: realFacadeVerification.error,
  };
  console.log(`realFacadeCount: ${realFacade.count ?? 'n/a'} (source: ${realFacade.source})`);
  console.log(
    `Real facade verification: ${realFacadeVerification.pass ? 'PASS' : 'FAIL'} — ` +
      `manifest=${realFacadeVerification.manifestEntriesCount ?? 'n/a'} entries · ` +
      `atlases=${realFacadeVerification.manifestAtlasesCount ?? 'n/a'} ` +
      `(present=${realFacadeVerification.atlasFilesPresentCount ?? 'n/a'}) · ` +
      `loaded=${realFacadeVerification.realFacadeCount ?? 'n/a'} · ` +
      `boundEdges=${realFacadeVerification.realFacadeEdgesCount ?? 'n/a'} · ` +
      `unmapped=${realFacadeVerification.unmappedCount ?? 'n/a'}` +
      (realFacadeVerification.missingAtlases && realFacadeVerification.missingAtlases.length > 0
        ? ` · missingAtlases=${JSON.stringify(realFacadeVerification.missingAtlases)}`
        : '') +
      (realFacadeVerification.manifestError
        ? ` · manifestError=${realFacadeVerification.manifestError}`
        : ''),
  );
  if (realFacade.count === null) {
    console.warn('[warn] realFacadeCount is unavailable — recording null in audit-report.json.');
  }
  if (realFacade.edgesCount === null) {
    console.warn('[warn] realFacadeEdgesCount is unavailable — recording null in audit-report.json.');
  }
  if (!realFacadeVerification.pass) {
    console.warn(
      `[warn] Real facade parity FAILED — manifest=${realFacadeVerification.manifestEntriesCount ?? 'n/a'}, ` +
        `atlases=${realFacadeVerification.manifestAtlasesCount ?? 'n/a'}, ` +
        `atlasFilesPresent=${realFacadeVerification.atlasFilesPresentCount ?? 'n/a'}, ` +
        `loaded=${realFacadeVerification.realFacadeCount ?? 'n/a'}, ` +
        `boundEdges=${realFacadeVerification.realFacadeEdgesCount ?? 'n/a'}, ` +
        `unmapped=${realFacadeVerification.unmappedCount ?? 'n/a'}.`,
    );
  }

  const shots = [];
  for (let i = 0; i < AUDIT_SHOTS.length; i++) {
    const spec = AUDIT_SHOTS[i];
    const outPath = path.join(OUT_DIR, spec.file);
    await rm(outPath, { force: true });

    const hookInfo = await page.evaluate((shot) => {
      const app = window.__YUTAI_APP__;
      if (!app) throw new Error('window.__YUTAI_APP__ is unavailable');
      const hooks = { timeOfDay: null, aerial: null };

      if (shot.kind === 'spawn') {
        app.resumeBikeCamera();
        app.setCameraMode('first');
      } else if (shot.kind === 'third') {
        app.setCameraMode('third');
      } else if (shot.kind === 'free') {
        // Park the rider at a sensible landmark spawn first so the HUD /
        // minimap stay contextually relevant while the free camera frames the hero shot.
        app.setCameraMode('first');
        if (shot.riderLandmark) {
          const lm = app.getLandmarks().find((item) => item.id === shot.riderLandmark);
          if (lm) app.teleport(lm.spawnX, lm.spawnZ, lm.spawnYaw);
        } else if (shot.riderTeleport) {
          app.teleport(shot.riderTeleport[0], shot.riderTeleport[1], shot.riderTeleport[2]);
        }
        app.setFreeCamera(shot.pos, shot.lookAt);
      } else if (shot.kind === 'ride') {
        app.setCameraMode('first');
        app.teleport(shot.x, shot.z, shot.yaw);
      } else if (shot.kind === 'aerial') {
        // 170 m 高空鸟瞰大地图（setAerialMode 真实预设，非自由相机）。
        if (typeof app.resumeBikeCamera === 'function') app.resumeBikeCamera();
        app.setCameraMode('first');
        if (typeof shot.x === 'number' && typeof shot.z === 'number') {
          app.teleport(shot.x, shot.z, shot.yaw);
        }
        const hasSetAerialMode = typeof app.setAerialMode === 'function';
        let aerialApplied = false;
        let aerialError = null;
        if (hasSetAerialMode) {
          try {
            app.setAerialMode(true);
            // Audit mode is externally stepped; advance 18 × 0.1 s = 1.8 s to
            // fully settle the 1.4 s aerial fly-up transition even if the app
            // does not auto-settle it in audit mode.
            for (let step = 0; step < 18; step += 1) app.stepFrame(0.1);
            aerialApplied = true;
          } catch (error) {
            aerialError = error instanceof Error ? error.message : String(error);
          }
        }
        if (!aerialApplied) {
          // Graceful fallback: the same iconic 170 m altitude / +115 m south
          // tilt used by the aerial city-map rig, forced via the free camera.
          const st = app.getState();
          app.setFreeCamera([st.x, st.y + 170, st.z + 115], [st.x, st.y, st.z]);
        }
        hooks.aerial = {
          requested: true,
          available: hasSetAerialMode,
          applied: aerialApplied,
          fallback: aerialApplied ? null : 'free-camera-170m',
          error: aerialError,
        };
      } else {
        throw new Error(`Unknown shot kind: ${shot.kind}`);
      }

      if (shot.timeOfDay) {
        const hasSetTimeOfDay = typeof app.setTimeOfDay === 'function';
        let applied = null;
        let error = null;
        if (hasSetTimeOfDay) {
          try {
            app.setTimeOfDay(shot.timeOfDay);
            applied = typeof app.getTimeOfDay === 'function' ? app.getTimeOfDay() : shot.timeOfDay;
          } catch (err) {
            error = err instanceof Error ? err.message : String(err);
          }
        }
        hooks.timeOfDay = {
          requested: shot.timeOfDay,
          available: hasSetTimeOfDay,
          applied,
          error,
        };
      }
      return hooks;
    }, spec);

    if (hookInfo.timeOfDay) {
      if (!hookInfo.timeOfDay.available) {
        console.warn(`  [warn] setTimeOfDay hook unavailable — ${spec.file} keeps current time of day.`);
      } else if (hookInfo.timeOfDay.error) {
        console.warn(`  [warn] setTimeOfDay('${spec.timeOfDay}') failed: ${hookInfo.timeOfDay.error} — ${spec.file} keeps current time of day.`);
      } else if (hookInfo.timeOfDay.applied && hookInfo.timeOfDay.applied !== spec.timeOfDay) {
        console.warn(`  [warn] setTimeOfDay('${spec.timeOfDay}') reported '${hookInfo.timeOfDay.applied}' — check TOD hook.`);
      }
    }
    if (hookInfo.aerial) {
      if (!hookInfo.aerial.available) {
        console.warn(`  [warn] setAerialMode hook unavailable — ${spec.file} used the 170 m free-camera fallback.`);
      } else if (!hookInfo.aerial.applied) {
        console.warn(`  [warn] setAerialMode(true) failed (${hookInfo.aerial.error ?? 'unknown'}) — ${spec.file} used the 170 m free-camera fallback.`);
      }
    }

    // Let shadows, fog and LOD settle for two animation frames, then step & render.
    await waitRafTwice(page);
    const snapshot = await page.evaluate(() => {
      const app = window.__YUTAI_APP__;
      if (!app) throw new Error('window.__YUTAI_APP__ is unavailable');
      app.stepFrame();
      const state = app.getState();
      const debug = window.__YUTAI_DEBUG__;
      const info = debug && typeof debug.getRendererInfo === 'function' ? debug.getRendererInfo() : null;
      let timeOfDay = null;
      if (typeof app.getTimeOfDay === 'function') {
        try {
          timeOfDay = app.getTimeOfDay();
        } catch {
          timeOfDay = null;
        }
      }
      // Live DOM HUD road readout (top-left card, e.g. "湖陵二路 · 向南") recorded
      // additively as `hudRoadName`; `roadName` / `stateRoadName` stay unchanged for
      // schema compatibility.
      let hudRoadName = null;
      try {
        const hudRoadEl = document.querySelector('.hud-root .hud-road') ?? document.querySelector('.hud-road');
        const hudText = hudRoadEl && typeof hudRoadEl.textContent === 'string' ? hudRoadEl.textContent.trim() : '';
        if (hudText.length > 0) hudRoadName = hudText;
      } catch {
        hudRoadName = null;
      }
      return { state, info, timeOfDay, hudRoadName };
    });

    await page.screenshot({ path: outPath, type: 'png' });

    // Restore the baseline environment so subsequent shots start cleanly.
    if (spec.timeOfDay && spec.timeOfDay !== 'afternoon') {
      await page.evaluate(() => {
        const app = window.__YUTAI_APP__;
        if (!app || typeof app.setTimeOfDay !== 'function') return;
        try {
          app.setTimeOfDay('afternoon');
        } catch {
          /* restoration is best-effort */
        }
      });
    }
    if (spec.kind === 'aerial') {
      await page.evaluate(() => {
        const app = window.__YUTAI_APP__;
        if (!app) return;
        if (typeof app.setAerialMode === 'function') {
          try {
            app.setAerialMode(false);
            for (let step = 0; step < 18; step += 1) app.stepFrame(0.1);
          } catch {
            /* fall through to camera-mode reset */
          }
        }
        if (typeof app.resumeBikeCamera === 'function') app.resumeBikeCamera();
        if (typeof app.setCameraMode === 'function') app.setCameraMode('first');
      });
    }

    const buffer = await readFile(outPath);
    const pngSize = parsePngSize(buffer);
    const state = snapshot.state;
    const render = state.render;
    const isFree = spec.kind === 'free';
    const isAerial = spec.kind === 'aerial';
    const viewX = isFree ? spec.pos[0] : state.x;
    const viewY = isFree ? spec.pos[1] : isAerial ? state.y + AERIAL_ALTITUDE_M : state.y;
    const viewZ = isFree ? spec.pos[2] : isAerial ? state.z + AERIAL_BACK_OFFSET_M : state.z;
    // Truth-align `roadName` with the live rendered HUD (QA-10 P2). Keep the
    // authored spec value in `specRoadName` and the pure state/HUD values in their
    // additive fields so consumers can still recover each layer.
    const hudRoadName = typeof snapshot.hudRoadName === 'string' && snapshot.hudRoadName.length > 0 ? snapshot.hudRoadName : null;
    const roadName = hudRoadName || state.roadName || spec.roadName || '';
    const lookAt = isFree ? spec.lookAt : isAerial ? [state.x, state.y, state.z] : null;
    const cameraMode = isAerial
      ? hookInfo.aerial?.applied
        ? 'aerial'
        : 'free-aerial-fallback'
      : isFree
        ? 'free'
        : state.cameraMode;
    const cameraY = isFree
      ? spec.pos[1]
      : isAerial
        ? state.y + AERIAL_ALTITUDE_M
        : spec.kind === 'third'
          ? null
          : state.y + 1.52;

    const entry = {
      index: i + 1,
      file: spec.file,
      path: outPath,
      title: spec.title,
      kind: spec.kind,
      calls: render.calls,
      triangles: render.triangles,
      geometries: render.geometries,
      textures: render.textures,
      roadName,
      specRoadName: spec.roadName ?? null,
      hudRoadName,
      x: viewX,
      y: viewY,
      z: viewZ,
      groundY: state.y,
      cameraY,
      place: spec.place ?? null,
      lookAt,
      timeOfDay: snapshot.timeOfDay ?? hookInfo.timeOfDay?.applied ?? 'afternoon',
      timeOfDayHook: hookInfo.timeOfDay,
      aerial: isAerial ? hookInfo.aerial : null,
      stateRoadName: state.roadName,
      bikeX: state.x,
      bikeY: state.y,
      bikeZ: state.z,
      yaw: state.yaw,
      pitch: state.pitch,
      speed: state.speed,
      speedKmh: state.speedKmh,
      onBridge: state.onBridge,
      nearWater: state.nearWater,
      cameraMode,
      screenshotWidth: pngSize.width,
      screenshotHeight: pngSize.height,
      screenshotBytes: buffer.length,
    };
    shots.push(entry);
    console.log(
      `  [${String(i + 1).padStart(2, '0')}/${String(AUDIT_SHOTS.length).padStart(2, '0')}] ${spec.file} — ` +
        `calls=${entry.calls} triangles=${entry.triangles} road="${entry.roadName}" ` +
        `pos=(${entry.x.toFixed(2)}, ${entry.y.toFixed(2)}, ${entry.z.toFixed(2)}) ` +
        `groundY=${entry.groundY.toFixed(2)} mode=${entry.cameraMode} tod=${entry.timeOfDay} ` +
        `(${(entry.screenshotBytes / 1024).toFixed(0)} KiB)`,
    );
  }
  return {
    shots,
    hooks: hookAvailability,
    realFacadeCount: realFacade.count,
    realFacadeEdgesCount: realFacade.edgesCount,
    realFacadeCountSource: realFacade.source,
    realFacadeError: realFacade.error ?? null,
    realFacadeVerification: {
      pass: realFacadeVerification.pass,
      manifestEntriesCount: realFacadeVerification.manifestEntriesCount,
      manifestAtlasesCount: realFacadeVerification.manifestAtlasesCount,
      atlasFilesPresentCount: realFacadeVerification.atlasFilesPresentCount,
      missingAtlases: realFacadeVerification.missingAtlases,
      realFacadeCount: realFacadeVerification.realFacadeCount,
      realFacadeEdgesCount: realFacadeVerification.realFacadeEdgesCount,
      unmappedCount: realFacadeVerification.unmappedCount,
    },
    landmarksVerification,
    bootMs: bootTelemetry?.bootMs ?? null,
    facadeAtlasCount:
      settledTelemetry?.facadeAtlasCount ?? facadeAtlasWait.facadeAtlasCount ?? null,
    facadeAtlasesLoaded:
      settledTelemetry?.facadeAtlasesLoaded ?? facadeAtlasWait.facadeAtlasesLoaded ?? null,
    anisotropyTexturesUpgraded:
      settledTelemetry?.anisotropyTexturesUpgraded ??
      facadeAtlasWait.anisotropyTexturesUpgradedAfter ??
      null,
    facadeAtlasWait,
    playerPoseOk: poseProbe.exposed ? poseProbe.ok : null,
    playerPose: poseProbe.pose,
  };
}

function runContactSheet(reportPath) {
  const rows = Math.max(1, Math.ceil(AUDIT_SHOTS.length / CONTACT_SHEET_COLUMNS));
  const width = CONTACT_SHEET_COLUMNS * CONTACT_SHEET_TILE.width;
  const height = rows * CONTACT_SHEET_TILE.height;
  console.log(`\n=== Contact sheet (Python PIL, ${width}×${height} ${CONTACT_SHEET_COLUMNS}×${rows}) ===`);
  const result = spawnSync(PYTHON_BIN, ['-c', CONTACT_SHEET_PY, OUT_DIR, reportPath], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Contact sheet generation failed (exit ${result.status}): ${result.stderr || result.stdout}`);
  }
  const line = (result.stdout || '').trim().split('\n').pop();
  console.log(`Contact sheet: ${line}`);
}

/* -------------------------------------------------------------------------- */
/*  Phase B · Automated cruise benchmark                                      */
/* -------------------------------------------------------------------------- */

const BENCH_BOOTSTRAP = `
(function ({ targetDistanceM, maxDurationSec }) {
  const app = window.__YUTAI_APP__;
  if (!app) throw new Error('window.__YUTAI_APP__ is unavailable');

  const ROUTE_PTS = app.getSliceRoute().map(function (p) { return { x: p[0], z: p[1] }; });
  const cum = [0];
  for (let i = 1; i < ROUTE_PTS.length; i++) {
    const a = ROUTE_PTS[i - 1];
    const b = ROUTE_PTS[i];
    cum.push(cum[i - 1] + Math.hypot(b.x - a.x, b.z - a.z));
  }
  const totalLength = cum.length ? cum[cum.length - 1] : 0;

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function smoothstep01(t) { const c = clamp(t, 0, 1); return c * c * (3 - 2 * c); }
  function wrapAngle(a) {
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
  }
  function maxSteerAngleAtSpeed(speedAbs) {
    const t = smoothstep01((speedAbs - 0.6) / (8.5 - 0.6));
    return (32 * Math.PI / 180) + ((9 * Math.PI / 180) - (32 * Math.PI / 180)) * t;
  }
  function pointAtS(s) {
    const cs = clamp(s, 0, totalLength);
    let lo = 0, hi = cum.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= cs) lo = mid; else hi = mid;
    }
    const segLen = cum[hi] - cum[lo] || 1e-6;
    const t = (cs - cum[lo]) / segLen;
    const a = ROUTE_PTS[lo];
    const b = ROUTE_PTS[hi];
    return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
  }
  function projectRoute(x, z) {
    let bestS = 0, bestDist = Infinity;
    for (let i = 0; i < ROUTE_PTS.length - 1; i++) {
      const a = ROUTE_PTS[i];
      const b = ROUTE_PTS[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const l2 = dx * dx + dz * dz;
      let t = l2 > 1e-9 ? ((x - a.x) * dx + (z - a.z) * dz) / l2 : 0;
      t = clamp(t, 0, 1);
      const px = a.x + dx * t, pz = a.z + dz * t;
      const d = Math.hypot(x - px, z - pz);
      if (d < bestDist) {
        bestDist = d;
        bestS = cum[i] + t * (cum[i + 1] - cum[i]);
      }
    }
    return { s: bestS, dist: bestDist };
  }

  const bench = {
    done: false,
    error: null,
    targetDistanceM: targetDistanceM,
    maxDurationSec: maxDurationSec,
    routeLengthM: totalLength,
    routeWaypoints: ROUTE_PTS.length,
    frames: [],
    samples: [],
    stuckEvents: [],
    stuckActive: null,
    roadTransitions: [],
    startState: null,
    startTime: 0,
    lastTime: 0,
    lastX: 0,
    lastZ: 0,
    distanceM: 0,
    progressS: 0,
    maxLateralM: 0,
    maxLateralAt: null,
    lastRoad: null,
    lastSecond: -1,
    onBridgeFrames: 0,
    onBridgeSec: 0,
    minY: Infinity,
    maxY: -Infinity,
    maxBridgeY: -Infinity,
    maxOnBridgeY: -Infinity,
    maxSpeed: -Infinity,
    minSpeed: Infinity,
    bridgeEnteredAtSec: null,
    bridgeExitedAtSec: null,
    bridgeCrest: null,
    lastControl: { throttle: 0, brake: 0, steer: 0 },
    frameIndex: 0,
    accelDist: 0,
    sprintFrameCount: 0,
    finishedReason: null,
  };

  const controlObj = { throttle: 0, brake: 0, steer: 0, sprint: false };
  // Deterministic sprint exercise window on the straight, unobstructed
  // 湖陵二路 mid-block corridor (far from start/finish and bridge ramps).
  const SPRINT_WINDOW_START_SEC = 12.0;
  const SPRINT_WINDOW_END_SEC = 15.5;
  const WARMUP_FRAMES = 60;

  function computeControl(state, dtSec, out, elapsedSec) {
    const speed = Math.abs(state.speed);
    const proj = projectRoute(state.x, state.z);
    if (proj.s > bench.progressS) bench.progressS = proj.s;
    if (proj.dist > bench.maxLateralM) {
      bench.maxLateralM = proj.dist;
      bench.maxLateralAt = { x: state.x, z: state.z, s: bench.progressS };
    }
    const remaining = Math.max(0, totalLength - bench.progressS);
    const lookahead = Math.min(remaining, clamp(5.0 + speed * 0.8, 4.5, 11.0));
    const target = pointAtS(bench.progressS + lookahead);
    const dx = target.x - state.x;
    const dz = target.z - state.z;
    const dist = Math.hypot(dx, dz);
    const desiredYaw = Math.atan2(-dx, -dz);
    const alpha = wrapAngle(desiredYaw - state.yaw);
    const ld = Math.max(1.5, dist);
    const curvature = 2 * Math.sin(alpha) / ld;
    const maxSteer = maxSteerAngleAtSpeed(speed);
    const desiredSteerAngle = Math.atan(curvature * 1.05 / 0.85);
    let steer = clamp(desiredSteerAngle / maxSteer, -1, 1);
    if (Math.abs(steer) < 0.015) steer = 0;

    let throttle = 1;
    let brake = 0;
    if (remaining < 2.0) {
      throttle = 0;
      brake = 0.8;
    } else if (Math.abs(alpha) > 0.6 && speed > 4.0) {
      throttle = 0.15;
      brake = 0.22;
    } else if (Math.abs(alpha) > 0.35 && speed > 6.0) {
      throttle = 0.5;
    }
    out.throttle = throttle;
    out.brake = brake;
    out.steer = steer;
    out.sprint = elapsedSec >= SPRINT_WINDOW_START_SEC && elapsedSec < SPRINT_WINDOW_END_SEC;
    return out;
  }

  function finish(reason) {
    if (bench.done) return;
    bench.done = true;
    bench.finishedReason = reason;
    controlObj.throttle = 0;
    controlObj.brake = 0;
    controlObj.steer = 0;
    controlObj.sprint = false;
    if (window.__YUTAI_APP__) window.__YUTAI_APP__.setBotInput(null);
    if (bench.stuckActive) {
      if (bench.stuckActive.durationSec > 2.0) {
        bench.stuckActive.durationSec = Math.round(bench.stuckActive.durationSec * 1000) / 1000;
        bench.stuckEvents.push(bench.stuckActive);
      }
      bench.stuckActive = null;
    }
  }

  function tick(now) {
    if (bench.done) return;
    try {
      const app = window.__YUTAI_APP__;
      const state = app.getState();
      if (!bench.startTime) {
        bench.startTime = now;
        bench.lastTime = now;
        bench.lastX = state.x;
        bench.lastZ = state.z;
        bench.startState = state;
        const proj0 = projectRoute(state.x, state.z);
        bench.progressS = proj0.s;
        bench.lastRoad = state.roadName;
      }
      const rawDtMs = bench.frameIndex === 0 ? 0 : now - bench.lastTime;
      const dtMs = rawDtMs > 0 ? rawDtMs : 0;
      const dtSec = clamp((now - bench.lastTime) / 1000, 0, 0.5);
      const elapsedSec = (now - bench.startTime) / 1000;

      const control = computeControl(state, dtSec, controlObj, elapsedSec);
      app.setBotInput(control);
      bench.lastControl = control;
      const isSprinting = Boolean(state.isSprinting);
      if (isSprinting) bench.sprintFrameCount += 1;

      // Distance actually travelled (horizontal XZ path length between frames).
      if (bench.frameIndex > 0) {
        const stepDist = Math.hypot(state.x - bench.lastX, state.z - bench.lastZ);
        bench.distanceM += stepDist;
        bench.accelDist += stepDist;
      }
      bench.lastX = state.x;
      bench.lastZ = state.z;
      bench.lastTime = now;

      const absSpeed = Math.abs(state.speed);
      if (absSpeed > bench.maxSpeed) bench.maxSpeed = absSpeed;
      if (absSpeed < bench.minSpeed) bench.minSpeed = absSpeed;
      if (state.y < bench.minY) bench.minY = state.y;
      if (state.y > bench.maxY) bench.maxY = state.y;
      if (state.y > bench.maxBridgeY) bench.maxBridgeY = state.y;
      if (state.onBridge) {
        bench.onBridgeFrames += 1;
        bench.onBridgeSec += dtSec;
        if (state.y > bench.maxOnBridgeY) bench.maxOnBridgeY = state.y;
        if (bench.bridgeEnteredAtSec === null) bench.bridgeEnteredAtSec = elapsedSec;
        if (state.y >= (bench.bridgeCrest ? bench.bridgeCrest.y : -Infinity)) {
          bench.bridgeCrest = { x: state.x, y: state.y, z: state.z, atSec: elapsedSec };
        }
      } else if (bench.bridgeEnteredAtSec !== null && bench.bridgeExitedAtSec === null) {
        bench.bridgeExitedAtSec = elapsedSec;
      }

      if (state.roadName !== bench.lastRoad) {
        bench.roadTransitions.push({
          atSec: round(elapsedSec, 2),
          from: bench.lastRoad,
          to: state.roadName,
          x: round(state.x, 2),
          y: round(state.y, 2),
          z: round(state.z, 2),
        });
        bench.lastRoad = state.roadName;
      }

      // Stuck detector: throttle > 0.5 while speed < 0.5 m/s for > 2.0 s.
      const isStuckFrame = control.throttle > 0.5 && absSpeed < 0.5;
      if (isStuckFrame) {
        if (!bench.stuckActive) {
          bench.stuckActive = {
            atSec: round(elapsedSec, 2),
            x: round(state.x, 2),
            y: round(state.y, 2),
            z: round(state.z, 2),
            roadName: state.roadName,
            durationSec: 0,
            minSpeed: absSpeed,
          };
        }
        bench.stuckActive.durationSec += dtSec;
        bench.stuckActive.minSpeed = Math.min(bench.stuckActive.minSpeed, absSpeed);
        if (bench.stuckActive.durationSec > 2.0 && !bench.stuckActive.flagged) {
          bench.stuckActive.flagged = true;
        }
      } else if (bench.stuckActive) {
        if (bench.stuckActive.durationSec > 2.0) {
          bench.stuckActive.durationSec = round(bench.stuckActive.durationSec, 3);
          bench.stuckEvents.push(bench.stuckActive);
        }
        bench.stuckActive = null;
      }

      const frame = {
        t: now,
        elapsedSec: elapsedSec,
        dtMs: dtMs,
        x: state.x,
        y: state.y,
        z: state.z,
        yaw: state.yaw,
        speed: state.speed,
        speedKmh: state.speedKmh,
        roadName: state.roadName,
        onBridge: state.onBridge,
        nearWater: state.nearWater,
        calls: state.render.calls,
        triangles: state.render.triangles,
        throttle: control.throttle,
        brake: control.brake,
        steer: control.steer,
        isSprinting: isSprinting,
      };
      bench.frames.push(frame);

      const sec = Math.floor(elapsedSec);
      if (sec !== bench.lastSecond) {
        bench.lastSecond = sec;
        bench.samples.push({
          sec: sec,
          x: round(state.x, 2),
          y: round(state.y, 2),
          z: round(state.z, 2),
          speed: round(state.speed, 2),
          speedKmh: round(state.speedKmh, 1),
          roadName: state.roadName,
          onBridge: state.onBridge,
          calls: state.render.calls,
          triangles: state.render.triangles,
          distanceM: round(bench.distanceM, 1),
        });
      }

      bench.frameIndex += 1;

      const remaining = Math.max(0, totalLength - bench.progressS);
      if (bench.distanceM >= targetDistanceM) finish('target-distance');
      else if (remaining < 1.5) finish('route-complete');
      else if (elapsedSec >= maxDurationSec) finish('max-duration');
      else requestAnimationFrame(tick);
    } catch (error) {
      bench.error = error && error.stack ? error.stack : String(error);
      finish('error');
    }
  }

  function round(v, digits) {
    const p = Math.pow(10, digits);
    return Math.round(v * p) / p;
  }

  function percentile(sorted, p) {
    if (!sorted.length) return 0;
    const pos = (sorted.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    const frac = pos - lo;
    return sorted[lo] + (sorted[hi] - sorted[lo]) * frac;
  }

  function summarize() {
    const frames = bench.frames;
    const dts = [];
    for (let i = 1; i < frames.length; i++) {
      const dt = frames[i].t - frames[i - 1].t;
      if (dt > 0) dts.push(dt);
    }
    const sortedDt = dts.slice().sort(function (a, b) { return a - b; });
    const elapsedSec = frames.length > 1 ? (frames[frames.length - 1].t - frames[0].t) / 1000 : 0;
    const avgFrameMs = dts.length ? dts.reduce(function (s, v) { return s + v; }, 0) / dts.length : 0;
    const p50FrameMs = percentile(sortedDt, 0.5);
    const p95FrameMs = percentile(sortedDt, 0.95);
    const p99FrameMs = percentile(sortedDt, 0.99);
    const maxFrameMs = sortedDt.length ? sortedDt[sortedDt.length - 1] : 0;
    const minFrameMs = sortedDt.length ? sortedDt[0] : 0;

    const calls = frames.map(function (f) { return f.calls; }).sort(function (a, b) { return a - b; });
    const tris = frames.map(function (f) { return f.triangles; }).sort(function (a, b) { return a - b; });
    function sum(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i]; return s; }

    const histogram = {
      le_16_7ms: 0,
      le_17ms: 0,
      le_20ms: 0,
      le_25ms: 0,
      le_33_3ms: 0,
      le_50ms: 0,
      gt_50ms: 0,
    };
    let outlierFrames = [];
    for (let i = 0; i < dts.length; i++) {
      const dt = dts[i];
      if (dt <= 16.7) histogram.le_16_7ms += 1;
      else if (dt <= 17) histogram.le_17ms += 1;
      else if (dt <= 20) histogram.le_20ms += 1;
      else if (dt <= 25) histogram.le_25ms += 1;
      else if (dt <= 33.3) histogram.le_33_3ms += 1;
      else if (dt <= 50) histogram.le_50ms += 1;
      else histogram.gt_50ms += 1;
      if (dt > 50 && outlierFrames.length < 20) {
        const f = frames[i + 1];
        outlierFrames.push({
          atSec: round((f.t - frames[0].t) / 1000, 2),
          dtMs: round(dt, 1),
          x: round(f.x, 1),
          z: round(f.z, 1),
          roadName: f.roadName,
          calls: f.calls,
          triangles: f.triangles,
        });
      }
    }

    const first = frames[0] || null;
    const last = frames[frames.length - 1] || null;
    const startState = bench.startState || {};
    const displacementM = first && last ? Math.hypot(last.x - startState.x, last.z - startState.z) : 0;

    let maxSpeedKmh = 0;
    let minSpeed = Infinity;
    let sprintFrameCount = 0;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].speedKmh > maxSpeedKmh) maxSpeedKmh = frames[i].speedKmh;
      if (Math.abs(frames[i].speed) < minSpeed) minSpeed = Math.abs(frames[i].speed);
      if (frames[i].isSprinting) sprintFrameCount += 1;
    }

    const anomalies = [];
    if (bench.error) anomalies.push('controller error: ' + bench.error);
    if (bench.stuckEvents.length > 0) anomalies.push('stuck events: ' + bench.stuckEvents.length);
    if (bench.maxLateralM > 6.0) {
      anomalies.push(
        'lateral deviation ' + round(bench.maxLateralM, 2) + ' m at ' + JSON.stringify(bench.maxLateralAt),
      );
    }
    if (!Number.isFinite(bench.maxBridgeY) || bench.maxBridgeY < 1.0) {
      anomalies.push('did not climb bridge crest (maxBridgeY=' + bench.maxBridgeY + ')');
    } else if (bench.maxBridgeY < 1.4 || bench.maxBridgeY > 1.6) {
      anomalies.push('maxBridgeY outside expected 1.4-1.6 m: ' + bench.maxBridgeY);
    }
    if (bench.onBridgeFrames === 0) anomalies.push('onBridge never became true');
    if (bench.finishedReason === 'max-duration' && bench.distanceM < targetDistanceM) {
      anomalies.push('ended at max duration before reaching target distance');
    }
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (!Number.isFinite(f.x) || !Number.isFinite(f.y) || !Number.isFinite(f.z) || !Number.isFinite(f.speed)) {
        anomalies.push('non-finite state at frame ' + i);
        break;
      }
      if (Math.abs(f.speed) > 16 || Math.abs(f.y) > 6) {
        anomalies.push('implausible state at sec ' + round(f.elapsedSec, 2) + ': speed=' + f.speed + ' y=' + f.y);
        break;
      }
    }
    if (bench.stuckActive) anomalies.push('stuck detected at end of run');

    const statsCopy = window.__YUTAI_APP__.stats
      ? JSON.parse(JSON.stringify(window.__YUTAI_APP__.stats))
      : null;

    return {
      targetDistanceM: bench.targetDistanceM,
      maxDurationSec: bench.maxDurationSec,
      finishedReason: bench.finishedReason,
      elapsedSec: round(elapsedSec, 3),
      frameCount: frames.length,
      intervalCount: dts.length,
      distanceM: round(bench.distanceM, 2),
      displacementM: round(displacementM, 2),
      route: {
        waypointCount: bench.routeWaypoints,
        lengthM: round(totalLength, 2),
        endProgressM: round(bench.progressS, 2),
        remainingM: round(Math.max(0, totalLength - bench.progressS), 2),
        maxLateralM: round(bench.maxLateralM, 3),
        maxLateralAt: bench.maxLateralAt,
      },
      fps: {
        avg: round(dts.length ? 1000 / avgFrameMs : 0, 2),
        avgFramesOverElapsed: round(elapsedSec > 0 ? (frames.length - 1) / elapsedSec : 0, 2),
        p50: round(p50FrameMs > 0 ? 1000 / p50FrameMs : 0, 2),
        p95: round(p95FrameMs > 0 ? 1000 / p95FrameMs : 0, 2),
        p99: round(p99FrameMs > 0 ? 1000 / p99FrameMs : 0, 2),
        min: round(maxFrameMs > 0 ? 1000 / maxFrameMs : 0, 2),
        max: round(minFrameMs > 0 ? 1000 / minFrameMs : 0, 2),
      },
      frameTimeMs: {
        avg: round(avgFrameMs, 3),
        min: round(minFrameMs, 3),
        p50: round(p50FrameMs, 3),
        p95: round(p95FrameMs, 3),
        p99: round(p99FrameMs, 3),
        max: round(maxFrameMs, 3),
        histogram: histogram,
        outlierFramesOver50ms: outlierFrames,
      },
      render: {
        calls: {
          min: calls[0] || 0,
          median: percentile(calls, 0.5),
          max: calls[calls.length - 1] || 0,
          avg: round(calls.length ? sum(calls) / calls.length : 0, 2),
          p95: percentile(calls, 0.95),
        },
        triangles: {
          min: tris[0] || 0,
          median: percentile(tris, 0.5),
          max: tris[tris.length - 1] || 0,
          avg: round(tris.length ? sum(tris) / tris.length : 0, 2),
          p95: percentile(tris, 0.95),
        },
        geometries: window.__YUTAI_APP__.getState().render.geometries,
        textures: window.__YUTAI_APP__.getState().render.textures,
      },
      callsMin: calls[0] || 0,
      callsMedian: percentile(calls, 0.5),
      callsMax: calls[calls.length - 1] || 0,
      callsAvg: round(calls.length ? sum(calls) / calls.length : 0, 2),
      trianglesMin: tris[0] || 0,
      trianglesMedian: percentile(tris, 0.5),
      trianglesMax: tris[tris.length - 1] || 0,
      trianglesAvg: round(tris.length ? sum(tris) / tris.length : 0, 2),
      speed: {
        maxMps: round(bench.maxSpeed === -Infinity ? 0 : bench.maxSpeed, 3),
        maxKmh: round(maxSpeedKmh, 2),
        minMps: round(minSpeed === Infinity ? 0 : minSpeed, 3),
      },
      elevation: {
        minY: round(bench.minY === Infinity ? 0 : bench.minY, 3),
        maxY: round(bench.maxY === -Infinity ? 0 : bench.maxY, 3),
        maxBridgeY: round(bench.maxBridgeY === -Infinity ? 0 : bench.maxBridgeY, 3),
        maxOnBridgeY: round(bench.maxOnBridgeY === -Infinity ? 0 : bench.maxOnBridgeY, 3),
        onBridgeFrames: bench.onBridgeFrames,
        onBridgeSec: round(bench.onBridgeSec, 3),
        bridgeEnteredAtSec: bench.bridgeEnteredAtSec === null ? null : round(bench.bridgeEnteredAtSec, 2),
        bridgeExitedAtSec: bench.bridgeExitedAtSec === null ? null : round(bench.bridgeExitedAtSec, 2),
        bridgeCrest: bench.bridgeCrest
          ? {
              x: round(bench.bridgeCrest.x, 2),
              y: round(bench.bridgeCrest.y, 3),
              z: round(bench.bridgeCrest.z, 2),
              atSec: round(bench.bridgeCrest.atSec, 2),
            }
          : null,
      },
      stuckDetected: bench.stuckEvents.length > 0,
      stuckEvents: bench.stuckEvents,
      sprintFrameCount: sprintFrameCount,
      sprintExercised: sprintFrameCount > 0,
      roadTransitions: bench.roadTransitions,
      anomalies: anomalies,
      samples: bench.samples,
      appStats: statsCopy,
      startState: {
        x: startState.x,
        y: startState.y,
        z: startState.z,
        yaw: startState.yaw,
        roadName: startState.roadName,
      },
    };
  }

  bench.progress = function () {
    if (bench.done) {
      return {
        done: true,
        error: bench.error,
        reason: bench.finishedReason,
        elapsedSec: bench.frames.length > 1
          ? round((bench.frames[bench.frames.length - 1].t - bench.frames[0].t) / 1000, 2)
          : 0,
        distanceM: round(bench.distanceM, 1),
        frames: bench.frames.length,
      };
    }
    const elapsedSec = bench.startTime ? (bench.lastTime - bench.startTime) / 1000 : 0;
    const app = window.__YUTAI_APP__;
    const st = app ? app.getState() : null;
    return {
      done: false,
      elapsedSec: round(elapsedSec, 2),
      distanceM: round(bench.distanceM, 1),
      speedMps: st ? round(st.speed, 2) : 0,
      speedKmh: st ? round(st.speedKmh, 1) : 0,
      x: st ? round(st.x, 1) : 0,
      y: st ? round(st.y, 2) : 0,
      z: st ? round(st.z, 1) : 0,
      roadName: st ? st.roadName : '',
      onBridge: st ? st.onBridge : false,
      calls: st ? st.render.calls : 0,
      triangles: st ? st.render.triangles : 0,
      frames: bench.frames.length,
    };
  };

  bench.summary = function () {
    return summarize();
  };

  function resetBenchForMeasuredCruise() {
    bench.done = false;
    bench.error = null;
    bench.frames.length = 0;
    bench.samples.length = 0;
    bench.stuckEvents.length = 0;
    bench.roadTransitions.length = 0;
    bench.stuckActive = null;
    bench.startState = null;
    bench.startTime = 0;
    bench.lastTime = 0;
    bench.lastX = 0;
    bench.lastZ = 0;
    bench.distanceM = 0;
    bench.progressS = 0;
    bench.maxLateralM = 0;
    bench.maxLateralAt = null;
    bench.lastRoad = null;
    bench.lastSecond = -1;
    bench.onBridgeFrames = 0;
    bench.onBridgeSec = 0;
    bench.minY = Infinity;
    bench.maxY = -Infinity;
    bench.maxBridgeY = -Infinity;
    bench.maxOnBridgeY = -Infinity;
    bench.maxSpeed = -Infinity;
    bench.minSpeed = Infinity;
    bench.bridgeEnteredAtSec = null;
    bench.bridgeExitedAtSec = null;
    bench.bridgeCrest = null;
    bench.lastControl = { throttle: 0, brake: 0, steer: 0 };
    bench.frameIndex = 0;
    bench.accelDist = 0;
    bench.sprintFrameCount = 0;
    bench.finishedReason = null;
    controlObj.throttle = 0;
    controlObj.brake = 0;
    controlObj.steer = 0;
    controlObj.sprint = false;
  }

  window.__BENCH__ = bench;
  const initialStartState = app.getState();
  // 60-frame unrecorded warmup sweep: gently drive forward to settle Metal PSO
  // compilation / shadow maps / V8 JIT+GC, then teleport back to the exact cruise
  // start pose, clear every measured counter/timestamp, and start the timed run.
  let warmupFramesRun = 0;
  const warmupControl = { throttle: 0.4, brake: 0, steer: 0, sprint: false };
  function warmupTick() {
    if (warmupFramesRun >= WARMUP_FRAMES) {
      app.setBotInput(null);
      warmupControl.throttle = 0;
      warmupControl.brake = 0;
      warmupControl.steer = 0;
      warmupControl.sprint = false;
      app.teleport(initialStartState.x, initialStartState.z, initialStartState.yaw);
      resetBenchForMeasuredCruise();
      requestAnimationFrame(tick);
      return;
    }
    warmupFramesRun += 1;
    app.setBotInput(warmupControl);
    requestAnimationFrame(warmupTick);
  }
  requestAnimationFrame(warmupTick);
  return {
    routeLengthM: totalLength,
    routeWaypoints: ROUTE_PTS.length,
    start: initialStartState,
    stats: app.stats
      ? {
          bootMs: app.stats.bootMs,
          landmarks: app.stats.landmarks?.count ?? null,
          horizonCount: app.stats.horizonCount ?? null,
        }
      : null,
  };
})(${JSON.stringify({ targetDistanceM: BENCH_TARGET_DISTANCE_M, maxDurationSec: BENCH_MAX_DURATION_SEC })});
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runBenchmark(browser, baseUrl) {
  console.log('\n=== Phase B · ?bot=bench&dpr=1 automated cruise benchmark ===');
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  });
  const bucket = createDiagnosticsBucket();
  const page = await context.newPage();
  attachDiagnostics(page, bucket, 'bench');

  const targetUrl = new URL('/?bot=bench&dpr=1', baseUrl).toString();
  console.log(`Navigate: ${targetUrl}`);
  const response = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
  if (!response || !response.ok()) {
    throw new Error(`Bench navigation failed: HTTP ${response ? response.status() : 'no response'} ${targetUrl}`);
  }
  await waitForAppReady(page, 'bench');

  const rendererInfo = await readRendererInfo(page);
  validateRenderer(rendererInfo.gpu, rendererInfo.info);
  console.log(`Bench GPU: ${rendererInfo.gpu?.renderer ?? rendererInfo.info.renderer}`);

  // Let the app's own first live frames settle (no recording yet).
  await waitRafTwice(page);
  await sleep(500);

  const initial = await page.evaluate(BENCH_BOOTSTRAP);
  console.log(
    `Route: ${initial.routeWaypoints} waypoints, ${initial.routeLengthM.toFixed(1)} m — ` +
      `target ${BENCH_TARGET_DISTANCE_M} m / cap ${BENCH_MAX_DURATION_SEC} s`,
  );
  console.log(
    `Start: road="${initial.start.roadName}" pos=(${initial.start.x.toFixed(2)}, ${initial.start.y.toFixed(2)}, ` +
      `${initial.start.z.toFixed(2)}) yaw=${initial.start.yaw.toFixed(3)}`,
  );

  let lastProgressPrint = 0;
  let progress = null;
  let summary = null;
  let finalRenderer = null;
  const hardDeadline = Date.now() + (BENCH_MAX_DURATION_SEC + 30) * 1000;
  try {
    while (true) {
      await sleep(2000);
      progress = await page.evaluate(() => window.__BENCH__?.progress() ?? null);
      if (!progress) throw new Error('Bench controller disappeared from page context.');
      if (progress.done) break;
      console.log(
        `  t=${progress.elapsedSec.toFixed(1)}s dist=${progress.distanceM.toFixed(1)}m ` +
          `speed=${progress.speedMps.toFixed(2)}m/s (${progress.speedKmh.toFixed(1)}km/h) ` +
          `pos=(${progress.x.toFixed(0)}, ${progress.y.toFixed(2)}, ${progress.z.toFixed(0)}) ` +
          `road="${progress.roadName}"${progress.onBridge ? ' [BRIDGE]' : ''} ` +
          `calls=${progress.calls} tris=${progress.triangles}`,
      );
      lastProgressPrint = Date.now();
      if (Date.now() > hardDeadline) {
        await page.evaluate(() => {
          if (window.__YUTAI_APP__) window.__YUTAI_APP__.setBotInput(null);
        });
        throw new Error('Benchmark exceeded hard deadline without completing.');
      }
    }
    if (progress && progress.error) {
      throw new Error(`Bench controller error: ${progress.error}`);
    }

    summary = await page.evaluate(() => window.__BENCH__.summary());
    finalRenderer = await readRendererInfo(page);
  } finally {
    // Always release sprint / bot control even if the benchmark loop throws.
    try {
      if (!page.isClosed()) {
        await page.evaluate(() => {
          if (window.__YUTAI_APP__) window.__YUTAI_APP__.setBotInput(null);
        });
      }
    } catch {
      /* best-effort cleanup */
    }
  }

  await page.close();
  await context.close();

  return {
    baseUrl,
    renderer: finalRenderer.gpu ?? rendererInfo.gpu,
    prevRendererInfo: rendererInfo.info,
    summary,
    diagnostics: bucket,
  };
}

/* -------------------------------------------------------------------------- */
/*  Main                                                                      */
/* -------------------------------------------------------------------------- */

async function closeBrowser(browser) {
  if (!browser) return;
  try {
    await browser.close();
  } catch (error) {
    console.warn(`[warn] browser close: ${errorMessage(error)}`);
  }
}

async function main() {
  assertNode22();
  console.log('=== Bike Around Yutai · Robot Cyclist Audit + Cruise Benchmark ===');
  console.log(`Node: ${process.version} (${process.platform}/${process.arch})`);
  console.log(
    `Viewport: ${VIEWPORT.width}×${VIEWPORT.height} @ DPR ${DEVICE_SCALE_FACTOR} · ` +
      `flags: ${HARDWARE_GPU_ARGS.join(' ')}`,
  );

  if (!SKIP_BUILD) {
    await runBuild();
  } else {
    console.log('\n=== Step 0 · pnpm build skipped (--skip-build) ===');
  }

  await mkdir(OUT_DIR, { recursive: true });

  let server = null;
  let browser = null;
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    await closeBrowser(browser);
    await closeServer(server);
    server = null;
    browser = null;
  };

  const onSignal = (signal) => {
    console.warn(`\n[warn] received ${signal}, cleaning up browser/server…`);
    cleanup().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let auditReport = null;
  let benchReport = null;
  let fatalError = null;

  try {
    const staticServer = await startStaticServer();
    server = staticServer.server;
    console.log(`\nStatic dist server: ${staticServer.url} (ephemeral port ${staticServer.port})`);

    const launched = await launchBrowser();
    browser = launched.browser;
    console.log(`Browser: ${launched.label} ${browser.version()}`);

    /* ------------------------------ Phase A ------------------------------ */
    const auditContext = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: DEVICE_SCALE_FACTOR,
    });
    const auditBucket = createDiagnosticsBucket();
    const auditPage = await auditContext.newPage();
    attachDiagnostics(auditPage, auditBucket, 'audit');

    const auditUrl = new URL('/?bot=audit&dpr=1', staticServer.url).toString();
    console.log(`\nNavigate: ${auditUrl}`);
    const navResponse = await auditPage.goto(auditUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    if (!navResponse || !navResponse.ok()) {
      throw new Error(`Audit navigation failed: HTTP ${navResponse ? navResponse.status() : 'no response'}`);
    }
    await waitForAppReady(auditPage, 'audit');
    await waitRafTwice(auditPage);

    const rendererInfo = await readRendererInfo(auditPage);
    validateRenderer(rendererInfo.gpu, rendererInfo.info);
    console.log(`WebGL2: ${rendererInfo.gpu?.webgl2}`);
    console.log(`UNMASKED_VENDOR_WEBGL: ${rendererInfo.gpu?.vendor}`);
    console.log(`UNMASKED_RENDERER_WEBGL: ${rendererInfo.gpu?.renderer ?? rendererInfo.info.renderer}`);
    console.log(`Initial renderer info: ${JSON.stringify(rendererInfo.info)}`);

    const auditCapture = await captureAuditShots(auditPage);
    const shots = auditCapture.shots;
    const appStatsBrief = await auditPage.evaluate(() => {
      const app = window.__YUTAI_APP__;
      let stats = null;
      try {
        stats = app ? (typeof app.getStats === 'function' ? app.getStats() : app.stats) : null;
      } catch {
        stats = null;
      }
      const finiteOrNull = (value) =>
        typeof value === 'number' && Number.isFinite(value) ? value : null;
      let realFacadeCount = null;
      if (app && typeof app.getRealFacadeCount === 'function') {
        try {
          const value = app.getRealFacadeCount();
          if (typeof value === 'number' && Number.isFinite(value)) realFacadeCount = value;
        } catch {
          realFacadeCount = null;
        }
      }
      if (
        realFacadeCount === null &&
        typeof stats?.realFacadeCount === 'number' &&
        Number.isFinite(stats.realFacadeCount)
      ) {
        realFacadeCount = stats.realFacadeCount;
      }
      return {
        bootMs: finiteOrNull(stats?.bootMs),
        landmarks: stats?.landmarks?.count ?? null,
        horizonCount: stats?.horizonCount ?? null,
        realFacadeCount,
        realFacadeEdgesCount: stats?.world?.buildings?.realFacadeEdgesCount ?? null,
        facadeAtlasCount: finiteOrNull(stats?.facadeAtlasCount),
        facadeAtlasesLoaded: finiteOrNull(stats?.facadeAtlasesLoaded),
        anisotropyTexturesUpgraded: finiteOrNull(stats?.anisotropyTexturesUpgraded),
      };
    });
    const contactRows = Math.max(1, Math.ceil(shots.length / CONTACT_SHEET_COLUMNS));
    const contactWidth = CONTACT_SHEET_COLUMNS * CONTACT_SHEET_TILE.width;
    const contactHeight = contactRows * CONTACT_SHEET_TILE.height;

    auditReport = {
      generatedAt: new Date().toISOString(),
      url: auditUrl,
      viewport: { ...VIEWPORT, deviceScaleFactor: DEVICE_SCALE_FACTOR },
      browser: `${launched.label} ${browser.version()}`,
      gpuArgs: HARDWARE_GPU_ARGS,
      renderer: {
        webgl2: rendererInfo.gpu?.webgl2 ?? null,
        vendor: rendererInfo.gpu?.vendor ?? rendererInfo.info.vendor,
        renderer: rendererInfo.gpu?.renderer ?? rendererInfo.info.renderer,
        initial: rendererInfo.info,
      },
      realFacadeCount: auditCapture.realFacadeCount ?? appStatsBrief.realFacadeCount ?? null,
      realFacadeEdgesCount:
        auditCapture.realFacadeEdgesCount ?? appStatsBrief.realFacadeEdgesCount ?? null,
      realFacadeCountSource: auditCapture.realFacadeCountSource,
      realFacadeVerification: auditCapture.realFacadeVerification,
      auditHooks: auditCapture.hooks,
      landmarksVerification: auditCapture.landmarksVerification,
      bootMs: auditCapture.bootMs ?? appStatsBrief.bootMs ?? null,
      facadeAtlasCount:
        auditCapture.facadeAtlasCount ?? appStatsBrief.facadeAtlasCount ?? null,
      facadeAtlasesLoaded:
        auditCapture.facadeAtlasesLoaded ?? appStatsBrief.facadeAtlasesLoaded ?? null,
      anisotropyTexturesUpgraded:
        auditCapture.anisotropyTexturesUpgraded ??
        appStatsBrief.anisotropyTexturesUpgraded ??
        null,
      facadeAtlasWait: auditCapture.facadeAtlasWait ?? null,
      playerPoseOk: auditCapture.playerPoseOk ?? null,
      playerPose: auditCapture.playerPose ?? null,
      appStats: appStatsBrief,
      contactSheet: {
        path: path.join(OUT_DIR, 'contact-sheet.png'),
        width: contactWidth,
        height: contactHeight,
        columns: CONTACT_SHEET_COLUMNS,
        rows: contactRows,
        tileWidth: CONTACT_SHEET_TILE.width,
        tileHeight: CONTACT_SHEET_TILE.height,
        tiles: shots.length,
      },
      shots,
      console: {
        counts: {
          consoleErrors: auditBucket.consoleErrors.length,
          consoleWarnings: auditBucket.consoleWarnings.length,
          pageErrors: auditBucket.pageErrors.length,
          requestFailures: auditBucket.requestFailures.length,
          httpErrors: auditBucket.httpErrors.length,
        },
        consoleErrors: auditBucket.consoleErrors,
        consoleWarnings: auditBucket.consoleWarnings,
        pageErrors: auditBucket.pageErrors,
        requestFailures: auditBucket.requestFailures,
        httpErrors: auditBucket.httpErrors,
      },
    };
    const auditReportPath = path.join(OUT_DIR, 'audit-report.json');
    await writeFile(auditReportPath, `${JSON.stringify(auditReport, null, 2)}\n`, 'utf8');
    runContactSheet(auditReportPath);
    // Re-read so any pixelStats / contactSheet updates from Python are reflected in logs.
    auditReport = JSON.parse(await readFile(auditReportPath, 'utf8'));
    console.log(`Audit report: ${auditReportPath}`);
    logPixelHealthSummary(auditReport.pixelHealth);

    if (!auditReport.landmarksVerification?.passed) {
      throw new Error(
        `Landmark teleport target verification failed: ` +
          `missing=${JSON.stringify(auditReport.landmarksVerification?.missingIds ?? [])} ` +
          `invalid=${JSON.stringify(auditReport.landmarksVerification?.invalidEntries ?? [])}`,
      );
    }

    if (!auditReport.realFacadeVerification?.pass) {
      const facadeCheck = auditReport.realFacadeVerification ?? {};
      throw new Error(
        `Real facade parity verification failed: manifestEntriesCount=${facadeCheck.manifestEntriesCount ?? 'n/a'}, ` +
          `manifestAtlasesCount=${facadeCheck.manifestAtlasesCount ?? 'n/a'}, ` +
          `atlasFilesPresentCount=${facadeCheck.atlasFilesPresentCount ?? 'n/a'}, ` +
          `missingAtlases=${JSON.stringify(facadeCheck.missingAtlases ?? [])}, ` +
          `realFacadeCount=${facadeCheck.realFacadeCount ?? 'n/a'}, ` +
          `realFacadeEdgesCount=${facadeCheck.realFacadeEdgesCount ?? 'n/a'}, ` +
          `unmappedCount=${facadeCheck.unmappedCount ?? 'n/a'} — ` +
          `expected loaded realFacadeCount and rendered realFacadeEdgesCount to both equal ` +
          `the facade-manifest entries count (${facadeCheck.manifestEntriesCount ?? 'n/a'}) and every ` +
          `referenced atlas to exist under the manifest root. ` +
          `Check facadeAtlasLoader loading, buildingBuilder realFacadeEdgesCount wiring, and any ` +
          `pruned or wing-split real-facade buildings.`,
      );
    }

    await auditPage.close();
    await auditContext.close();

    /* ------------------------------ Phase B ------------------------------ */
    const bench = await runBenchmark(browser, staticServer.url);
    const benchSummary = bench.summary;

    benchReport = {
      generatedAt: new Date().toISOString(),
      url: `${bench.baseUrl}?bot=bench&dpr=1`,
      viewport: { ...VIEWPORT, deviceScaleFactor: DEVICE_SCALE_FACTOR },
      browser: `${launched.label} ${browser.version()}`,
      gpuArgs: HARDWARE_GPU_ARGS,
      renderer: bench.renderer,
      controller: {
        mode: 'pure-pursuit on getSliceRoute() waypoints',
        sprint: true,
        sprintWindowSec: [12.0, 15.5],
        warmupFrames: 60,
        targetDistanceM: BENCH_TARGET_DISTANCE_M,
        maxDurationSec: BENCH_MAX_DURATION_SEC,
      },
      ...benchSummary,
      console: {
        counts: {
          consoleErrors: bench.diagnostics.consoleErrors.length,
          consoleWarnings: bench.diagnostics.consoleWarnings.length,
          pageErrors: bench.diagnostics.pageErrors.length,
          requestFailures: bench.diagnostics.requestFailures.length,
          httpErrors: bench.diagnostics.httpErrors.length,
        },
        consoleErrors: bench.diagnostics.consoleErrors,
        consoleWarnings: bench.diagnostics.consoleWarnings,
        pageErrors: bench.diagnostics.pageErrors,
        requestFailures: bench.diagnostics.requestFailures,
        httpErrors: bench.diagnostics.httpErrors,
      },
    };

    const benchReportPath = path.join(OUT_DIR, 'bench-report.json');
    await writeFile(benchReportPath, `${JSON.stringify(benchReport, null, 2)}\n`, 'utf8');
    console.log(`Bench report: ${benchReportPath}`);
  } catch (error) {
    fatalError = error;
  } finally {
    await cleanup();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }

  if (fatalError) {
    console.error('\nFAIL: robot-cyclist encountered an error');
    console.error(fatalError instanceof Error ? fatalError.stack ?? fatalError.message : String(fatalError));
    process.exitCode = 1;
    return;
  }

  const auditConsole = auditReport?.console?.counts ?? {};
  const benchConsole = benchReport?.console?.counts ?? {};
  const calls = benchReport?.render?.calls ?? {};
  const tris = benchReport?.render?.triangles ?? {};
  console.log('\n=== SUMMARY ===');
  console.log(`Renderer: ${auditReport.renderer.renderer}`);
  console.log(
    `Console (audit): errors=${auditConsole.consoleErrors ?? 0} warnings=${auditConsole.consoleWarnings ?? 0} ` +
      `pageErrors=${auditConsole.pageErrors ?? 0} requestFailures=${auditConsole.requestFailures ?? 0} ` +
      `httpErrors=${auditConsole.httpErrors ?? 0}`,
  );
  console.log(
    `Console (bench): errors=${benchConsole.consoleErrors ?? 0} warnings=${benchConsole.consoleWarnings ?? 0} ` +
      `pageErrors=${benchConsole.pageErrors ?? 0} requestFailures=${benchConsole.requestFailures ?? 0} ` +
      `httpErrors=${benchConsole.httpErrors ?? 0}`,
  );
  console.log(
    `Audit shots: ${auditReport.shots.length} · contact sheet: ${auditReport.contactSheet.path} ` +
      `(${auditReport.contactSheet.width}×${auditReport.contactSheet.height})`,
  );
  console.log(
    `Real facades: loaded=${auditReport.realFacadeCount ?? 'n/a'} · ` +
      `boundEdges=${auditReport.realFacadeEdgesCount ?? 'n/a'} · ` +
      `manifest=${auditReport.realFacadeVerification?.manifestEntriesCount ?? 'n/a'} entries · ` +
      `atlases=${auditReport.realFacadeVerification?.manifestAtlasesCount ?? 'n/a'} ` +
      `(present=${auditReport.realFacadeVerification?.atlasFilesPresentCount ?? 'n/a'}) · ` +
      `unmapped=${auditReport.realFacadeVerification?.unmappedCount ?? 'n/a'} · ` +
      `verification=${auditReport.realFacadeVerification?.pass ? 'PASS' : 'FAIL'} ` +
      `(source: ${auditReport.realFacadeCountSource ?? 'unavailable'})`,
  );
  console.log(
    `Facade atlases (progressive): loaded=${auditReport.facadeAtlasesLoaded ?? 'n/a'}/` +
      `${auditReport.facadeAtlasCount ?? 'n/a'} · bootMs=${auditReport.bootMs ?? 'n/a'} ms · ` +
      `anisotropyTexturesUpgraded=${auditReport.anisotropyTexturesUpgraded ?? 'n/a'} · ` +
      `playerPoseOk=${auditReport.playerPoseOk === null || auditReport.playerPoseOk === undefined ? 'not-exposed' : auditReport.playerPoseOk}`,
  );
  if (auditReport.realFacadeVerification && !auditReport.realFacadeVerification.pass) {
    console.warn(
      `[warn] Real facade parity failed — manifest=${auditReport.realFacadeVerification.manifestEntriesCount ?? 'n/a'} ` +
        `atlases=${auditReport.realFacadeVerification.manifestAtlasesCount ?? 'n/a'} ` +
        `atlasFilesPresent=${auditReport.realFacadeVerification.atlasFilesPresentCount ?? 'n/a'} ` +
        `loaded=${auditReport.realFacadeVerification.realFacadeCount ?? 'n/a'} ` +
        `boundEdges=${auditReport.realFacadeVerification.realFacadeEdgesCount ?? 'n/a'} ` +
        `unmapped=${auditReport.realFacadeVerification.unmappedCount ?? 'n/a'}`,
    );
  }
  const landmarksVerification = auditReport.landmarksVerification;
  console.log(
    `Landmarks verification: ${landmarksVerification?.passed ? 'PASS' : 'FAIL'} · ` +
      `${landmarksVerification?.count ?? 0} returned · expected ${landmarksVerification?.expectedIds?.length ?? 0} · ` +
      `missing=${(landmarksVerification?.missingIds ?? []).length} · ` +
      `invalid=${(landmarksVerification?.invalidEntries ?? []).length}`,
  );
  if (landmarksVerification && !landmarksVerification.passed) {
    console.warn(
      `[warn] Landmarks verification failed — missing=${JSON.stringify(landmarksVerification.missingIds)} ` +
        `invalid=${JSON.stringify(landmarksVerification.invalidEntries)}`,
    );
  }
  logPixelHealthSummary(auditReport.pixelHealth);
  console.log(
    `Bench: ${benchReport.elapsedSec}s · ${benchReport.frameCount} frames · avg ${benchReport.fps.avg} FPS · ` +
      `p50 ${benchReport.fps.p50} FPS · p95 frame ${benchReport.frameTimeMs.p95} ms · ` +
      `p99 frame ${benchReport.frameTimeMs.p99} ms`,
  );
  console.log(
    `Render: calls min/median/max = ${calls.min}/${calls.median}/${calls.max} (avg ${calls.avg}) · ` +
      `triangles min/median/max = ${tris.min}/${tris.median}/${tris.max} (avg ${tris.avg})`,
  );
  console.log(
    `Cruise: distance ${benchReport.distanceM} m · maxSpeed ${benchReport.speed.maxMps} m/s ` +
      `(${benchReport.speed.maxKmh} km/h) · maxBridgeY ${benchReport.elevation.maxBridgeY} m · ` +
      `stuckEvents=${benchReport.stuckEvents.length} · anomalies=${benchReport.anomalies.length}`,
  );
  if (benchReport.anomalies.length > 0) {
    console.log(`Anomalies: ${JSON.stringify(benchReport.anomalies)}`);
  }
  console.log('PASS: audit + benchmark completed.');
}

await main();
