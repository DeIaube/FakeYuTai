#!/usr/bin/env node
/**
 * Bike Around Yutai · P0 WebGL2 无头冒烟脚本
 *
 * 1. 在随机空闲端口上以进程内方式拉起 Vite dev server（无额外常驻服务子进程，结束时 close）。
 * 2. 优先使用本机 Google Chrome（channel: 'chrome'），失败则回退 Playwright Chromium。
 * 3. 以 Apple Metal ANGLE 硬件参数打开 ?bot=audit，等待 ready 后校验：
 *    - UNMASKED_RENDERER_WEBGL 必须命中 Apple GPU，绝不接受 SwiftShader；
 *    - teleport + renderOnce 后执行 setTimeOfDay('dusk') -> setTimeOfDay('afternoon')
 *      快速时段切换，校验 getTimeOfDay / 渲染统计 / gl.getError()；
 *    - 若暴露 __YUTAI_APP__.getPlayerPose?.() 则校验 x/z/heading 为有限数值，
 *      并通过 getStats?.()（回退 stats 属性）记录 facadeAtlasCount / facadeAtlasesLoaded；
 *    - 零 console error、零 pageerror，且不得出现 Three.js shader 编译/链接错误；
 *    - 截取恢复 afternoon 后的画面到 /tmp/yutai-p0-smoke.png，并解码 PNG 检查像素方差。
 */

import { access, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCREENSHOT_PATH = '/tmp/yutai-p0-smoke.png';
const VIEWPORT = { width: 1280, height: 720 };
const DEVICE_SCALE_FACTOR = 1;
const HARDWARE_GPU_ARGS = ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'];
const SMOKE_VIEW = { x: 3, z: 18, yaw: 0.42 };
const READY_TIMEOUT_MS = 30_000;
const NAV_TIMEOUT_MS = 30_000;
/** Reserved preview port this smoke must never bind or collide with. */
const RESERVED_PORTS = new Set([4188]);

const HARDWARE_GPU_PATTERN = /Apple\s+M3|Apple\s+GPU|ANGLE Metal Renderer:\s*Apple/i;
const SOFTWARE_RENDERER_PATTERN =
  /SwiftShader|llvmpipe|softpipe|software\s+(?:rasterizer|renderer)|Microsoft Basic Render/i;
const SHADER_ERROR_PATTERN = /THREE\.WebGLProgram:\s*Shader Error|VALIDATE_STATUS/i;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function assertNode22() {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '', 10);
  if (!Number.isFinite(major) || major < 22) {
    throw new Error(
      `Node.js >= 22 is required (current: ${process.versions.node}). ` +
        '本机请先执行: export PATH="/opt/homebrew/bin:$PATH" 并确认 node -v 为 v22.x。',
    );
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') {
        probe.close();
        reject(new Error('无法获取随机空闲端口。'));
        return;
      }
      const { port } = address;
      probe.close((closeError) => {
        if (closeError) reject(closeError);
        else if (RESERVED_PORTS.has(port)) getFreePort().then(resolve, reject);
        else resolve(port);
      });
    });
  });
}

async function startViteServer() {
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const port = await getFreePort();
    const server = await createServer({
      root: ROOT_DIR,
      logLevel: 'error',
      clearScreen: false,
      server: {
        host: '127.0.0.1',
        port,
        strictPort: true,
      },
    });

    try {
      await server.listen();
      return {
        server,
        port,
        url: `http://127.0.0.1:${port}/`,
      };
    } catch (error) {
      lastError = error;
      await server.close().catch(() => {});
    }
  }
  throw new Error(`Vite dev server 启动失败: ${errorMessage(lastError)}`);
}

async function launchBrowser() {
  const baseOptions = { headless: true, args: HARDWARE_GPU_ARGS };
  const launchNotes = [];

  try {
    const browser = await chromium.launch({ ...baseOptions, channel: 'chrome' });
    return { browser, label: 'Google Chrome (channel: chrome)', launchNotes };
  } catch (error) {
    const note = `channel "chrome" 启动失败: ${errorMessage(error)}`;
    launchNotes.push(note);
    console.warn(`[warn] ${note.split('\n')[0]} — 回退 Playwright Chromium`);
  }

  try {
    const browser = await chromium.launch(baseOptions);
    return { browser, label: 'Playwright Chromium (bundled)', launchNotes };
  } catch (error) {
    launchNotes.push(`Playwright Chromium 启动失败: ${errorMessage(error)}`);
    throw new Error(
      '无法启动 Chrome 或 Playwright Chromium。若需要 bundled Chromium，请先执行: ' +
        `pnpm exec playwright install chromium\n${launchNotes.join('\n')}`,
    );
  }
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 最小 8-bit 非隔行 PNG 解码器（支持灰度 / RGB / 灰度+Alpha / RGBA），用于离线像素统计。 */
function decodePng(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('截图不是有效的 PNG 文件。');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let sawIhdr = false;
  const idatChunks = [];

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) {
      throw new Error(`PNG chunk "${type}" 被截断。`);
    }

    if (type === 'IHDR') {
      width = buffer.readUInt32BE(dataStart);
      height = buffer.readUInt32BE(dataStart + 4);
      bitDepth = buffer[dataStart + 8];
      colorType = buffer[dataStart + 9];
      const compression = buffer[dataStart + 10];
      const filter = buffer[dataStart + 11];
      const interlace = buffer[dataStart + 12];
      if (bitDepth !== 8) throw new Error(`不支持的 PNG bit depth: ${bitDepth}`);
      if (compression !== 0 || filter !== 0) throw new Error('不支持的 PNG 压缩或滤波方式。');
      if (interlace !== 0) throw new Error('不支持隔行 PNG。');
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idatChunks.push(buffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  if (!sawIhdr || width <= 0 || height <= 0 || idatChunks.length === 0) {
    throw new Error('PNG 缺少 IHDR 或 IDAT 数据。');
  }

  let channelsByType;
  switch (colorType) {
    case 0:
      channelsByType = 1;
      break;
    case 2:
      channelsByType = 3;
      break;
    case 4:
      channelsByType = 2;
      break;
    case 6:
      channelsByType = 4;
      break;
    default:
      throw new Error(`不支持的 PNG color type: ${colorType}`);
  }
  const channels = channelsByType;

  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * channels;
  const expectedLength = (stride + 1) * height;
  if (inflated.length < expectedLength) {
    throw new Error(`PNG 像素数据不足: 期望 ${expectedLength} 字节，实际 ${inflated.length} 字节。`);
  }

  const pixels = Buffer.alloc(stride * height);
  let sourceOffset = 0;

  for (let y = 0; y < height; y++) {
    const filterType = inflated[sourceOffset];
    sourceOffset += 1;
    const rowStart = y * stride;
    const previousRowStart = rowStart - stride;

    for (let x = 0; x < stride; x++) {
      const raw = inflated[sourceOffset + x];
      let value;

      switch (filterType) {
        case 0:
          value = raw;
          break;
        case 1: {
          const left = x >= channels ? pixels[rowStart + x - channels] : 0;
          value = raw + left;
          break;
        }
        case 2: {
          const up = y > 0 ? pixels[previousRowStart + x] : 0;
          value = raw + up;
          break;
        }
        case 3: {
          const left = x >= channels ? pixels[rowStart + x - channels] : 0;
          const up = y > 0 ? pixels[previousRowStart + x] : 0;
          value = raw + ((left + up) >> 1);
          break;
        }
        case 4: {
          const left = x >= channels ? pixels[rowStart + x - channels] : 0;
          const up = y > 0 ? pixels[previousRowStart + x] : 0;
          const upLeft = y > 0 && x >= channels ? pixels[previousRowStart + x - channels] : 0;
          value = raw + paethPredictor(left, up, upLeft);
          break;
        }
        default:
          throw new Error(`PNG 第 ${y} 行使用了不支持的滤波器: ${filterType}`);
      }

      pixels[rowStart + x] = value & 0xff;
    }
    sourceOffset += stride;
  }

  return { width, height, channels, colorType, pixels };
}

function analyzePng(png) {
  const { width, height, channels, colorType, pixels } = png;
  const pixelCount = width * height;
  let sumLuminance = 0;
  let sumLuminanceSq = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let minLuminance = 255;
  let maxLuminance = 0;
  let pureBlackPixels = 0;
  let pureWhitePixels = 0;

  for (let i = 0; i < pixelCount; i++) {
    const index = i * channels;
    let r;
    let g;
    let b;

    if (colorType === 0 || colorType === 4) {
      r = pixels[index];
      g = r;
      b = r;
    } else {
      r = pixels[index];
      g = pixels[index + 1];
      b = pixels[index + 2];
    }

    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sumLuminance += luminance;
    sumLuminanceSq += luminance * luminance;
    sumR += r;
    sumG += g;
    sumB += b;
    if (luminance < minLuminance) minLuminance = luminance;
    if (luminance > maxLuminance) maxLuminance = luminance;
    if (r === 0 && g === 0 && b === 0) pureBlackPixels += 1;
    if (r === 255 && g === 255 && b === 255) pureWhitePixels += 1;
  }

  const meanLuminance = sumLuminance / pixelCount;
  const variance = Math.max(0, sumLuminanceSq / pixelCount - meanLuminance * meanLuminance);

  return {
    width,
    height,
    pixelCount,
    meanLuminance,
    stdDevLuminance: Math.sqrt(variance),
    minLuminance,
    maxLuminance,
    meanR: sumR / pixelCount,
    meanG: sumG / pixelCount,
    meanB: sumB / pixelCount,
    pureBlackPixels,
    pureWhitePixels,
    pureBlackRatio: pureBlackPixels / pixelCount,
    pureWhiteRatio: pureWhitePixels / pixelCount,
  };
}

async function closeResource(label, resource) {
  if (!resource) return;
  try {
    await resource.close();
  } catch (error) {
    console.warn(`[warn] 清理 ${label} 时出错: ${errorMessage(error)}`);
  }
}

async function main() {
  assertNode22();

  console.log('=== Bike Around Yutai · P0 WebGL Smoke ===');
  console.log(`Node: ${process.version} (${process.platform}/${process.arch})`);

  const failures = [];
  const consoleErrors = [];
  const consoleWarnings = [];
  const pageErrors = [];

  let server = null;
  let browser = null;
  let context = null;
  let cleaningUp = false;

  const cleanup = async () => {
    if (cleaningUp) return;
    cleaningUp = true;
    await closeResource('page context', context);
    await closeResource('browser', browser);
    await closeResource('Vite dev server', server);
    context = null;
    browser = null;
    server = null;
  };

  const handleSignal = (signal) => {
    console.warn(`\n[warn] 收到 ${signal}，正在清理 Vite / Chromium 子进程…`);
    cleanup()
      .catch(() => {})
      .finally(() => {
        process.exit(signal === 'SIGINT' ? 130 : 143);
      });
  };
  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));

  try {
    const vite = await startViteServer();
    server = vite.server;
    console.log(`Vite dev server: ${vite.url} (随机空闲端口 ${vite.port}，进程内启动)`);

    const launched = await launchBrowser();
    browser = launched.browser;
    console.log(`Browser: ${launched.label} ${browser.version()}`);
    console.log(`GPU args: ${HARDWARE_GPU_ARGS.join(' ')}`);

    context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: DEVICE_SCALE_FACTOR,
    });
    const page = await context.newPage();

    page.on('console', (message) => {
      const type = message.type();
      if (type !== 'error' && type !== 'warning') return;
      const location = message.location();
      const locationSuffix = location.url ? ` (${location.url}:${location.lineNumber}:${location.columnNumber})` : '';
      const entry = `${message.text()}${locationSuffix}`;
      if (type === 'error') consoleErrors.push(entry);
      else consoleWarnings.push(entry);
    });
    page.on('pageerror', (error) => {
      pageErrors.push(error.stack ?? error.message);
    });

    const targetUrl = new URL('/?bot=audit', vite.url).toString();
    console.log(`Navigate: ${targetUrl} (waitUntil: domcontentloaded)`);
    const response = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    if (!response || !response.ok()) {
      throw new Error(`页面导航失败: HTTP ${response ? response.status() : 'no response'} ${targetUrl}`);
    }

    await page.waitForFunction(
      () =>
        window.__YUTAI_DEBUG__?.ready === true &&
        (!window.__YUTAI_APP__ || window.__YUTAI_APP__.ready === true),
      null,
      { timeout: READY_TIMEOUT_MS },
    );
    const appApiReady = await page.evaluate(() => window.__YUTAI_APP__?.ready === true);
    console.log(
      'Debug API ready: window.__YUTAI_DEBUG__.ready === true' +
        (appApiReady ? ', window.__YUTAI_APP__.ready === true' : ''),
    );

    const api = await page.evaluate(() => {
      const debug = window.__YUTAI_DEBUG__;
      const canvas = document.querySelector('#app canvas');
      return {
        hasDebug: Boolean(debug),
        ready: debug?.ready === true,
        hasGetRendererInfo: typeof debug?.getRendererInfo === 'function',
        hasTeleport: typeof debug?.teleport === 'function',
        hasRenderOnce: typeof debug?.renderOnce === 'function',
        hasCanvas: canvas instanceof HTMLCanvasElement,
        botMode: document.documentElement.dataset.bot ?? null,
      };
    });
    if (
      !api.hasDebug ||
      !api.ready ||
      !api.hasGetRendererInfo ||
      !api.hasTeleport ||
      !api.hasRenderOnce ||
      !api.hasCanvas
    ) {
      failures.push(`Debug API / canvas 不完整: ${JSON.stringify(api)}`);
    }
    if (api.botMode !== 'audit') {
      failures.push(`页面未进入 audit 模式 (data-bot=${String(api.botMode)})`);
    }

    const gpu = await page.evaluate(() => {
      const canvas = document.querySelector('#app canvas');
      if (!(canvas instanceof HTMLCanvasElement)) {
        return { error: '页面中未找到 WebGL canvas。' };
      }
      const gl = canvas.getContext('webgl2');
      if (!gl) {
        return { error: 'canvas 未使用 WebGL2 上下文。' };
      }
      const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
      return {
        webgl2: typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext,
        hasDebugExtension: Boolean(debugInfo),
        vendor: debugInfo
          ? String(gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL))
          : String(gl.getParameter(gl.VENDOR)),
        renderer: debugInfo
          ? String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL))
          : String(gl.getParameter(gl.RENDERER)),
      };
    });

    if (gpu.error) {
      failures.push(`WebGL 上下文检查失败: ${gpu.error}`);
    } else {
      console.log(`WebGL2: ${gpu.webgl2}`);
      console.log(`UNMASKED_VENDOR_WEBGL: ${gpu.vendor}`);
      console.log(`UNMASKED_RENDERER_WEBGL: ${gpu.renderer}`);

      if (!gpu.webgl2) {
        failures.push('渲染上下文不是 WebGL2。');
      }
      if (!gpu.hasDebugExtension) {
        failures.push('WEBGL_debug_renderer_info 扩展不可用，无法读取真实 GPU 字符串。');
      }
      if (SOFTWARE_RENDERER_PATTERN.test(gpu.renderer)) {
        failures.push(`GPU 回退到了软件渲染器（禁止 SwiftShader）: ${gpu.renderer}`);
      } else if (!HARDWARE_GPU_PATTERN.test(gpu.renderer)) {
        failures.push(`未命中 Apple M3 / Apple GPU 硬件 Metal 渲染器: ${gpu.renderer}`);
      }
    }

    const initialInfo = await page.evaluate(() => window.__YUTAI_DEBUG__.getRendererInfo());
    console.log(
      `Initial renderer info: calls=${initialInfo.calls}, triangles=${initialInfo.triangles}, ` +
        `geometries=${initialInfo.geometries}, textures=${initialInfo.textures}`,
    );
    if (initialInfo.calls <= 0 || initialInfo.triangles <= 0) {
      failures.push(
        `预热渲染后渲染统计异常: calls=${initialInfo.calls}, triangles=${initialInfo.triangles}`,
      );
    }
    if (gpu.renderer && initialInfo.renderer !== gpu.renderer) {
      console.warn('[warn] getRendererInfo().renderer 与 canvas 直接读取的 GPU 字符串不一致');
    }

    await rm(SCREENSHOT_PATH, { force: true });
    await page.evaluate(({ x, z, yaw }) => {
      const debug = window.__YUTAI_DEBUG__;
      if (!debug) throw new Error('window.__YUTAI_DEBUG__ is not available');
      debug.teleport(x, z, yaw);
      debug.renderOnce();
    }, SMOKE_VIEW);

    const postInfo = await page.evaluate(() => window.__YUTAI_DEBUG__.getRendererInfo());
    console.log(
      `After teleport + renderOnce: calls=${postInfo.calls}, triangles=${postInfo.triangles}, ` +
        `geometries=${postInfo.geometries}, textures=${postInfo.textures}`,
    );

    /* ------------------- Fast time-of-day transition check ----------------- */
    const appApi = await page.evaluate(() => {
      const app = window.__YUTAI_APP__;
      return {
        present: Boolean(app),
        ready: app?.ready === true,
        hasSetTimeOfDay: typeof app?.setTimeOfDay === 'function',
        hasGetTimeOfDay: typeof app?.getTimeOfDay === 'function',
      };
    });
    if (!appApi.hasSetTimeOfDay) {
      failures.push(`window.__YUTAI_APP__.setTimeOfDay 不可用: ${JSON.stringify(appApi)}`);
    }

    /* ---------------- Dynamic real-facade & atlas parity check ------------ */
    const facadeManifestPath = path.join(ROOT_DIR, 'public/assets/facades/facade-manifest.json');
    let facadeManifest = null;
    let facadeManifestError = null;
    try {
      facadeManifest = JSON.parse(await readFile(facadeManifestPath, 'utf8'));
    } catch (error) {
      facadeManifestError = errorMessage(error);
    }
    const manifestEntriesCount = Array.isArray(facadeManifest?.entries)
      ? facadeManifest.entries.length
      : null;
    const manifestAtlases = Array.isArray(facadeManifest?.atlases) ? facadeManifest.atlases : null;
    const manifestAtlasesCount = manifestAtlases ? manifestAtlases.length : null;
    const missingAtlases = [];
    let atlasFilesPresentCount = null;
    if (manifestAtlases) {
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
            await access(path.resolve(ROOT_DIR, 'public', rel));
            present = true;
          } catch {
            present = false;
          }
        }
        if (present) atlasFilesPresentCount += 1;
        else missingAtlases.push(atlasRef ?? String(atlasEntry));
      }
    }
    const facadeProbe = await page.evaluate(() => {
      const app = window.__YUTAI_APP__;
      let loaded = null;
      if (app && typeof app.getRealFacadeCount === 'function') {
        try {
          const value = app.getRealFacadeCount();
          if (typeof value === 'number' && Number.isFinite(value)) loaded = value;
        } catch {
          loaded = null;
        }
      }
      if (
        loaded === null &&
        typeof app?.stats?.realFacadeCount === 'number' &&
        Number.isFinite(app.stats.realFacadeCount)
      ) {
        loaded = app.stats.realFacadeCount;
      }
      const edgesRaw = app?.stats?.world?.buildings?.realFacadeEdgesCount;
      const boundEdges = typeof edgesRaw === 'number' && Number.isFinite(edgesRaw) ? edgesRaw : null;
      return { loaded, boundEdges };
    });
    const facadeParityPass =
      manifestEntriesCount !== null &&
      manifestEntriesCount > 0 &&
      facadeProbe.loaded === manifestEntriesCount &&
      facadeProbe.boundEdges === manifestEntriesCount &&
      (manifestAtlasesCount === null ||
        (manifestAtlasesCount > 0 && atlasFilesPresentCount === manifestAtlasesCount));
    console.log(
      `Real facade & atlas parity (dynamic): ${facadeParityPass ? 'PASS' : 'FAIL'} — ` +
        `manifest entries=${manifestEntriesCount ?? 'n/a'}, ` +
        `atlases=${manifestAtlasesCount ?? 'n/a'} ` +
        `(present=${atlasFilesPresentCount ?? 'n/a'}` +
        (missingAtlases.length > 0 ? `, missing=${JSON.stringify(missingAtlases)}` : '') +
        `), loaded=${facadeProbe.loaded ?? 'n/a'}, ` +
        `boundEdges=${facadeProbe.boundEdges ?? 'n/a'}`,
    );
    if (!facadeParityPass) {
      failures.push(
        `Real facade & atlas parity failed (dynamic): manifestEntriesCount=${manifestEntriesCount ?? 'n/a'}, ` +
          `loaded=${facadeProbe.loaded ?? 'n/a'}, realFacadeEdgesCount=${facadeProbe.boundEdges ?? 'n/a'}, ` +
          `manifestAtlasesCount=${manifestAtlasesCount ?? 'n/a'}, ` +
          `atlasFilesPresentCount=${atlasFilesPresentCount ?? 'n/a'}, ` +
          `missingAtlases=${JSON.stringify(missingAtlases)}` +
          (facadeManifestError ? `, manifestError=${facadeManifestError}` : ''),
      );
    }

    /* -------- Progressive facade atlas telemetry & player pose check ------ */
    const statsTelemetry = await page.evaluate(() => {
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
        facadeAtlasCount: finiteOrNull(stats?.facadeAtlasCount),
        facadeAtlasesLoaded: finiteOrNull(stats?.facadeAtlasesLoaded),
        anisotropyTexturesUpgraded: finiteOrNull(stats?.anisotropyTexturesUpgraded),
        bootMs: finiteOrNull(stats?.bootMs),
      };
    });
    console.log(
      `Facade atlases (getStats): count=${statsTelemetry?.facadeAtlasCount ?? 'n/a'}, ` +
        `loaded=${statsTelemetry?.facadeAtlasesLoaded ?? 'n/a'}, ` +
        `anisotropyTexturesUpgraded=${statsTelemetry?.anisotropyTexturesUpgraded ?? 'n/a'}, ` +
        `bootMs=${statsTelemetry?.bootMs ?? 'n/a'}`,
    );

    const poseProbe = await page.evaluate(() => {
      const app = window.__YUTAI_APP__;
      if (!app || typeof app.getPlayerPose !== 'function') {
        return { exposed: false, ok: null, pose: null, error: null };
      }
      const finite = (value) => typeof value === 'number' && Number.isFinite(value);
      try {
        const pose = app.getPlayerPose();
        const ok = Boolean(pose) && finite(pose?.x) && finite(pose?.z) && finite(pose?.heading);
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
    if (!poseProbe.exposed) {
      console.log('Player pose: getPlayerPose() not exposed — skipped.');
    } else {
      console.log(
        `Player pose: x=${poseProbe.pose?.x ?? 'n/a'}, z=${poseProbe.pose?.z ?? 'n/a'}, ` +
          `heading=${poseProbe.pose?.heading ?? 'n/a'}, ` +
          `roadName=${JSON.stringify(poseProbe.pose?.roadName ?? null)}`,
      );
      if (!poseProbe.ok) {
        failures.push(
          `getPlayerPose() 返回了非有限坐标/朝向: ${JSON.stringify(poseProbe.pose)}` +
            (poseProbe.error ? ` (error: ${poseProbe.error})` : ''),
        );
      } else if (
        typeof poseProbe.pose?.roadName !== 'string' ||
        poseProbe.pose.roadName.trim().length === 0
      ) {
        console.warn('[warn] getPlayerPose().roadName 为空字符串');
      }
    }

    const runTimeOfDayTransition = (preset) =>
      page.evaluate((nextPreset) => {
        const debug = window.__YUTAI_DEBUG__;
        const app = window.__YUTAI_APP__;
        if (!debug || !app) {
          throw new Error('window.__YUTAI_DEBUG__ / window.__YUTAI_APP__ 不可用');
        }
        const canvas = document.querySelector('#app canvas');
        const gl = canvas instanceof HTMLCanvasElement ? canvas.getContext('webgl2') : null;
        if (!gl) throw new Error('WebGL2 上下文不可用，无法校验时段切换。');
        app.setTimeOfDay(nextPreset);
        debug.renderOnce();
        const info = debug.getRendererInfo();
        return {
          preset: nextPreset,
          current: typeof app.getTimeOfDay === 'function' ? app.getTimeOfDay() : null,
          calls: info.calls,
          triangles: info.triangles,
          glError: gl.getError(),
          contextLost: typeof gl.isContextLost === 'function' ? gl.isContextLost() : false,
        };
      }, preset);

    const assertTimeOfDaySnapshot = (label, snapshot) => {
      if (snapshot.current !== null && snapshot.current !== label) {
        failures.push(
          `setTimeOfDay('${label}') 后 getTimeOfDay() 返回 ${JSON.stringify(snapshot.current)}`,
        );
      }
      if (snapshot.calls <= 0 || snapshot.triangles <= 0) {
        failures.push(
          `时段 ${label} 渲染统计异常: calls=${snapshot.calls}, triangles=${snapshot.triangles}`,
        );
      }
      if (snapshot.glError !== 0) {
        failures.push(`时段 ${label} 出现 WebGL 错误: gl.getError()=${snapshot.glError}`);
      }
      if (snapshot.contextLost) {
        failures.push(`时段 ${label} WebGL 上下文丢失。`);
      }
    };

    let duskStats = null;

    if (appApi.hasSetTimeOfDay) {
      const duskTransition = await runTimeOfDayTransition('dusk');
      assertTimeOfDaySnapshot('dusk', duskTransition);

      // 仅在内存中解码 dusk 帧用于亮度对比，不覆盖 daytime 冒烟截图。
      const duskPng = decodePng(await page.screenshot({ type: 'png' }));
      duskStats = analyzePng(duskPng);

      const afternoonTransition = await runTimeOfDayTransition('afternoon');
      assertTimeOfDaySnapshot('afternoon', afternoonTransition);

      console.log(
        `Time-of-day transition (dusk -> afternoon): ` +
          `dusk{calls=${duskTransition.calls}, triangles=${duskTransition.triangles}, glError=${duskTransition.glError}} -> ` +
          `afternoon{calls=${afternoonTransition.calls}, triangles=${afternoonTransition.triangles}, glError=${afternoonTransition.glError}}`,
      );
    }

    await page.screenshot({ path: SCREENSHOT_PATH, type: 'png' });
    const screenshotBytes = await readFile(SCREENSHOT_PATH);
    const png = decodePng(screenshotBytes);
    const stats = analyzePng(png);

    console.log(`Screenshot: ${SCREENSHOT_PATH} (${(screenshotBytes.length / 1024).toFixed(1)} KiB)`);
    console.log(
      `Pixels: ${stats.width}x${stats.height}, mean=${stats.meanLuminance.toFixed(2)}, ` +
        `stdDev=${stats.stdDevLuminance.toFixed(2)}, min=${stats.minLuminance.toFixed(1)}, ` +
        `max=${stats.maxLuminance.toFixed(1)}, meanRGB=(${stats.meanR.toFixed(1)}, ` +
        `${stats.meanG.toFixed(1)}, ${stats.meanB.toFixed(1)})`,
    );
    console.log(
      `Pure black pixels: ${stats.pureBlackPixels} (${(stats.pureBlackRatio * 100).toFixed(3)}%), ` +
        `pure white pixels: ${stats.pureWhitePixels} (${(stats.pureWhiteRatio * 100).toFixed(3)}%)`,
    );

    if (stats.width !== VIEWPORT.width || stats.height !== VIEWPORT.height) {
      failures.push(
        `截图尺寸不符: ${stats.width}x${stats.height}，期望 ${VIEWPORT.width}x${VIEWPORT.height}（DPR=1）。`,
      );
    }
    if (!(stats.meanLuminance > 8 && stats.meanLuminance < 247)) {
      failures.push(
        `截图疑似纯黑或纯白: meanLuminance=${stats.meanLuminance.toFixed(2)} (期望 8 < mean < 247)。`,
      );
    }
    if (!(stats.stdDevLuminance >= 8)) {
      failures.push(`截图缺少像素方差: stdDev=${stats.stdDevLuminance.toFixed(2)} (期望 >= 8)。`);
    }
    if (stats.pureBlackRatio > 0.95) {
      failures.push(`纯黑像素占比过高: ${(stats.pureBlackRatio * 100).toFixed(2)}%`);
    }
    if (stats.pureWhiteRatio > 0.95) {
      failures.push(`纯白像素占比过高: ${(stats.pureWhiteRatio * 100).toFixed(2)}%`);
    }

    if (duskStats) {
      const duskFinite =
        Number.isFinite(duskStats.meanLuminance) && Number.isFinite(duskStats.stdDevLuminance);
      const luminanceDelta = Math.abs(stats.meanLuminance - duskStats.meanLuminance);
      console.log(
        `Dusk frame pixels: mean=${duskStats.meanLuminance.toFixed(2)}, ` +
          `stdDev=${duskStats.stdDevLuminance.toFixed(2)}, deltaVsAfternoon=${luminanceDelta.toFixed(2)}`,
      );
      if (!duskFinite) {
        failures.push(
          `dusk 帧像素统计非有限值: mean=${String(duskStats.meanLuminance)}, stdDev=${String(duskStats.stdDevLuminance)}`,
        );
      }
      if (!(luminanceDelta >= 1)) {
        failures.push(
          `setTimeOfDay('dusk') 与 afternoon 画面亮度无明显差异: delta=${luminanceDelta.toFixed(2)}`,
        );
      }
    }

    const shaderErrors = [...consoleErrors, ...consoleWarnings].filter((entry) =>
      SHADER_ERROR_PATTERN.test(entry),
    );
    console.log(`Shader errors: ${shaderErrors.length}`);
    if (shaderErrors.length > 0) {
      failures.push(`检测到 Three.js WebGLProgram / shader 编译链接错误: ${shaderErrors.join(' | ')}`);
    }

    console.log(`Console errors: ${consoleErrors.length}`);
    if (consoleErrors.length > 0) {
      failures.push(`出现 console error: ${consoleErrors.join(' | ')}`);
    }
    console.log(`Page errors: ${pageErrors.length}`);
    if (pageErrors.length > 0) {
      failures.push(`出现 pageerror: ${pageErrors.join(' | ')}`);
    }
    if (consoleWarnings.length > 0) {
      console.log(`Console warnings (${consoleWarnings.length}): ${consoleWarnings.join(' | ')}`);
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
    await cleanup();
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
    console.log('Cleanup complete: browser closed, Vite dev server closed.');
  }

  if (consoleErrors.length > 0 && !failures.some((item) => item.includes('console error'))) {
    console.error(`Console errors:\n  - ${consoleErrors.join('\n  - ')}`);
  }
  if (pageErrors.length > 0 && !failures.some((item) => item.includes('pageerror'))) {
    console.error(`Page errors:\n  - ${pageErrors.join('\n  - ')}`);
  }

  if (failures.length > 0) {
    console.error('\nFAIL: P0 WebGL smoke 未通过');
    for (const failure of failures) {
      console.error(`  - ${failure}`);
    }
    process.exitCode = 1;
  } else {
    console.log('\nPASS: Apple Metal WebGL2 硬件通道、dusk -> afternoon 时段切换、零报错与截图像素校验全部通过。');
  }
}

await main();
