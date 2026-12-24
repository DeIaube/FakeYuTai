#!/usr/bin/env node
/**
 * Fetch lightweight CC0 PBR textures + a 1K clear-sky HDR from Poly Haven.
 *
 * Usage: node scripts/fetch-pbr.mjs [--force]
 *
 * Only Node 22 built-ins (fetch / fs / path / crypto) are used.
 * Downloads are idempotent: files that already exist with the expected size
 * are skipped, and the manifest is rewritten from the on-disk state.
 */
import { access, mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'public', 'assets', 'pbr');
const MANIFEST_PATH = path.join(OUT_DIR, 'manifest.json');
const API = 'https://api.polyhaven.com';
const FORCE = process.argv.includes('--force');
const TIMEOUT_MS = 60_000;

/**
 * Categories tuned for a southwest-Shandong county town (鲁西南县城).
 * `keywords` is used to auto-match a replacement asset when all `ids` fail.
 */
const TEXTURE_CATEGORIES = [
  {
    key: 'asphalt',
    label: '沥青路面',
    ids: ['worn_asphalt', 'asphalt_02'],
    keywords: ['asphalt', 'road', 'tarmac'],
  },
  {
    key: 'sidewalk',
    label: '人行道/广场砖',
    ids: ['large_floor_tiles_02', 'concrete_pavers'],
    keywords: ['pavers', 'paving', 'sidewalk', 'floor_tiles', 'plaza'],
  },
  {
    key: 'plaster',
    label: '真石漆外墙',
    ids: ['painted_plaster_wall', 'white_stucco'],
    keywords: ['plaster', 'stucco', 'painted'],
  },
  {
    key: 'old_tiles',
    label: '老瓷砖外墙',
    ids: ['floor_tiles_08', 'tiles'],
    keywords: ['floor_tiles', 'wall_tiles', 'tiles'],
  },
  {
    key: 'corrugated_iron',
    label: '蓝彩钢瓦',
    ids: ['corrugated_iron'],
    keywords: ['corrugated', 'iron', 'metal_sheet'],
  },
  {
    key: 'roof_tiles',
    label: '坡屋顶瓦片',
    ids: ['roof_tiles', 'roof_slates_03'],
    keywords: ['roof_tiles', 'roof_slates', 'roof'],
  },
  {
    key: 'stone_wall',
    label: '西支河驳岸块石',
    ids: ['stone_wall'],
    keywords: ['stone_wall', 'rock', 'stone'],
  },
];

const HDRI_CATEGORY = {
  key: 'sky',
  label: '晴空环境天光 HDR',
  ids: ['kloofendal_43d_clear_puresky'],
  keywords: ['clear_puresky', 'puresky', 'clear', 'sky'],
};

/** Map logical slot -> candidate keys in the Poly Haven /files response. */
const TEXTURE_MAPS = [
  { slot: 'diffuse', keys: ['Diffuse', 'diffuse', 'DiffuseColor', 'col', 'Color'], format: 'jpg' },
  { slot: 'normal', keys: ['nor_gl', 'Normal', 'normal'], format: 'jpg' },
  { slot: 'arm', keys: ['arm', 'ARM'], format: 'jpg' },
];

let assetsListCache = null;

async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'bike-around-yutai-pbr-fetch/1.0' },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    console.warn(`[pbr] request failed ${url}: ${err.message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function getAssetFiles(id) {
  const data = await fetchJson(`${API}/files/${encodeURIComponent(id)}`);
  return data && typeof data === 'object' ? data : null;
}

async function getAssetsList() {
  if (assetsListCache) return assetsListCache;
  const data = await fetchJson(`${API}/assets?t=textures`);
  assetsListCache = data && typeof data === 'object' ? data : {};
  return assetsListCache;
}

async function getHdriAssetsList() {
  if (hdriListCache) return hdriListCache;
  const data = await fetchJson(`${API}/assets?t=hdris`);
  hdriListCache = data && typeof data === 'object' ? data : {};
  return hdriListCache;
}
let hdriListCache = null;

/**
 * Pick a matching 1K jpg url from the Poly Haven /files payload.
 * Handles both { "1k": { jpg: { url, size } } } and direct { url, size } shapes.
 */
function pickFile(filesPayload, candidateKeys, resolution, formatPrefs) {
  for (const key of candidateKeys) {
    const entry = filesPayload?.[key];
    if (!entry) continue;
    const resEntry = entry[resolution] ?? entry;
    if (!resEntry || typeof resEntry !== 'object') continue;
    for (const fmt of formatPrefs) {
      const f = resEntry[fmt];
      if (f?.url) {
        return { url: f.url, size: f.size ?? null, md5: f.md5 ?? null, key, format: fmt };
      }
    }
  }
  return null;
}

function extensionFromUrl(url, fallback) {
  try {
    const p = new URL(url).pathname;
    const ext = path.extname(p);
    if (ext) return ext;
  } catch {
    /* ignore */
  }
  return fallback;
}

async function fileAlreadyPresent(filePath, expectedSize) {
  try {
    const st = await stat(filePath);
    if (!st.isFile() || st.size <= 0) return false;
    if (expectedSize && st.size !== expectedSize) return false;
    return true;
  } catch {
    return false;
  }
}

async function downloadToFile(url, destPath, expectedSize) {
  if (!FORCE && (await fileAlreadyPresent(destPath, expectedSize))) {
    return { skipped: true, size: (await stat(destPath)).size };
  }
  await mkdir(path.dirname(destPath), { recursive: true });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const tmpPath = `${destPath}.part`;
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'bike-around-yutai-pbr-fetch/1.0' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) throw new Error('empty response');
    await writeFile(tmpPath, buf);
    await rename(tmpPath, destPath);
    return { skipped: false, size: buf.length };
  } finally {
    clearTimeout(timer);
  }
}

/** Score candidate asset ids by keyword hits and downloads count (popularity proxy). */
function scoreAsset(id, keywords) {
  const lower = id.toLowerCase();
  let score = 0;
  for (const kw of keywords) {
    if (lower === kw) score += 12;
    else if (lower.includes(kw)) score += 6;
  }
  const meta = assetsListCache?.[id];
  if (meta?.download_count) score += Math.min(3, Math.log10(meta.download_count + 1));
  return score;
}

async function resolveAssetCandidates(category, isHdri) {
  const tried = [];
  for (const id of category.ids) {
    const files = await getAssetFiles(id);
    if (files) return { chosenId: id, files, tried };
    tried.push(id);
  }
  // Fallback: auto-match from the asset catalogue.
  const catalogue = isHdri ? await getHdriAssetsList() : await getAssetsList();
  const ranked = Object.keys(catalogue)
    .map((id) => ({ id, score: scoreAsset(id, category.keywords) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);
  for (const { id } of ranked) {
    if (tried.includes(id)) continue;
    tried.push(id);
    const files = await getAssetFiles(id);
    if (files) return { chosenId: id, files, tried };
  }
  return { chosenId: null, files: null, tried };
}

async function processTextureCategory(category) {
  const { chosenId, files, tried } = await resolveAssetCandidates(category, false);
  if (!chosenId || !files) {
    console.warn(`[pbr] ${category.key}: no usable asset found (tried ${tried.join(', ')})`);
    return null;
  }

  const catDir = path.join(OUT_DIR, category.key);
  const mapInfo = {};
  let skippedCount = 0;
  let downloadedCount = 0;
  let bytes = 0;

  for (const map of TEXTURE_MAPS) {
    const picked = pickFile(files, map.keys, '1k', [map.format, 'png', 'jpg']);
    if (!picked) continue;
    const ext = extensionFromUrl(picked.url, `.${map.format}`);
    const fileName = `${category.key}_${map.slot}_1k${ext}`;
    const destPath = path.join(catDir, fileName);
    try {
      const result = await downloadToFile(picked.url, destPath, picked.size);
      if (result.skipped) skippedCount++;
      else downloadedCount++;
      bytes += result.size;
      mapInfo[map.slot] = {
        file: path.relative(OUT_DIR, destPath).split(path.sep).join('/'),
        url: picked.url,
        size: result.size,
        ...(picked.md5 ? { md5: picked.md5 } : {}),
      };
    } catch (err) {
      console.warn(`[pbr] ${category.key}/${map.slot} failed: ${err.message}`);
    }
  }

  // Derive fallback Rough/AO only if the packed ARM file is missing.
  if (!mapInfo.arm) {
    const roughPicked = pickFile(files, ['Rough', 'rough'], '1k', ['jpg', 'png']);
    if (roughPicked) {
      const ext = extensionFromUrl(roughPicked.url, '.jpg');
      const destPath = path.join(catDir, `${category.key}_rough_1k${ext}`);
      try {
        const result = await downloadToFile(roughPicked.url, destPath, roughPicked.size);
        if (result.skipped) skippedCount++;
        else downloadedCount++;
        bytes += result.size;
        mapInfo.rough = {
          file: path.relative(OUT_DIR, destPath).split(path.sep).join('/'),
          url: roughPicked.url,
          size: result.size,
        };
      } catch (err) {
        console.warn(`[pbr] ${category.key}/rough failed: ${err.message}`);
      }
    }
  }
  if (!mapInfo.arm) {
    const aoPicked = pickFile(files, ['AO', 'ao'], '1k', ['jpg', 'png']);
    if (aoPicked) {
      const ext = extensionFromUrl(aoPicked.url, '.jpg');
      const destPath = path.join(catDir, `${category.key}_ao_1k${ext}`);
      try {
        const result = await downloadToFile(aoPicked.url, destPath, aoPicked.size);
        if (result.skipped) skippedCount++;
        else downloadedCount++;
        bytes += result.size;
        mapInfo.ao = {
          file: path.relative(OUT_DIR, destPath).split(path.sep).join('/'),
          url: aoPicked.url,
          size: result.size,
        };
      } catch (err) {
        console.warn(`[pbr] ${category.key}/ao failed: ${err.message}`);
      }
    }
  }

  if (!mapInfo.diffuse) {
    console.warn(`[pbr] ${category.key}: diffuse map unavailable for ${chosenId}`);
    return null;
  }

  const status = downloadedCount > 0 ? (skippedCount > 0 ? 'updated' : 'downloaded') : 'cached';
  console.log(
    `[pbr] ${category.key.padEnd(17)} <- ${chosenId.padEnd(28)} ${status} (${Object.keys(mapInfo).join('+')}, ${(bytes / 1024).toFixed(0)} KB)`,
  );
  return {
    key: category.key,
    label: category.label,
    assetId: chosenId,
    license: 'CC0',
    source: `https://polyhaven.com/a/${chosenId}`,
    maps: mapInfo,
    bytes,
    status,
  };
}

async function processHdriCategory(category) {
  const { chosenId, files, tried } = await resolveAssetCandidates(category, true);
  if (!chosenId || !files) {
    console.warn(`[pbr] ${category.key}: no usable HDRI found (tried ${tried.join(', ')})`);
    return null;
  }
  const picked = pickFile(files, ['hdri', 'HDRI'], '1k', ['hdr']);
  if (!picked) {
    console.warn(`[pbr] ${category.key}: HDRI 1k .hdr missing for ${chosenId}`);
    return null;
  }
  const catDir = path.join(OUT_DIR, 'sky');
  const fileName = `${chosenId}_1k.hdr`;
  const destPath = path.join(catDir, fileName);
  try {
    const result = await downloadToFile(picked.url, destPath, picked.size);
    const status = result.skipped ? 'cached' : 'downloaded';
    console.log(
      `[pbr] ${category.key.padEnd(17)} <- ${chosenId.padEnd(28)} ${status} (hdr, ${(result.size / 1024).toFixed(0)} KB)`,
    );
    return {
      key: category.key,
      label: category.label,
      assetId: chosenId,
      license: 'CC0',
      source: `https://polyhaven.com/a/${chosenId}`,
      hdri: {
        file: path.relative(OUT_DIR, destPath).split(path.sep).join('/'),
        url: picked.url,
        size: result.size,
        ...(picked.md5 ? { md5: picked.md5 } : {}),
      },
      bytes: result.size,
      status,
    };
  } catch (err) {
    console.warn(`[pbr] ${category.key} failed: ${err.message}`);
    return null;
  }
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  console.log(`[pbr] output dir: ${OUT_DIR}`);

  const manifest = {
    generatedBy: 'scripts/fetch-pbr.mjs',
    provider: 'Poly Haven',
    license: 'CC0',
    resolution: '1k',
    basePath: '/assets/pbr/',
    textures: {},
    sky: null,
    totalBytes: 0,
  };

  for (const category of TEXTURE_CATEGORIES) {
    const result = await processTextureCategory(category);
    if (result) manifest.textures[category.key] = result;
  }

  const sky = await processHdriCategory(HDRI_CATEGORY);
  if (sky) manifest.sky = sky;

  const allEntries = [...Object.values(manifest.textures), ...(manifest.sky ? [manifest.sky] : [])];
  manifest.totalBytes = allEntries.reduce((sum, e) => sum + (e.bytes ?? 0), 0);

  await writeFile(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(
    `[pbr] manifest written: ${path.relative(ROOT, MANIFEST_PATH)} (${Object.keys(manifest.textures).length} textures + ${manifest.sky ? 1 : 0} HDRI, ${(manifest.totalBytes / 1024 / 1024).toFixed(2)} MB)`,
  );
}

main().catch(async (err) => {
  console.error('[pbr] fatal:', err);
  try {
    await access(OUT_DIR, FS.F_OK);
  } catch {
    /* ignore */
  }
  process.exitCode = 1;
});
