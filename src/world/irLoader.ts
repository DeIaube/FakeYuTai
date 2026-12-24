/**
 * City IR + horizon footprint loaders.
 *
 * - `loadCityIR(url)` fetches the compiled City IR bundle (gzip `.json.gz` in
 *   production, optionally a plain `.json` in development). Compression is
 *   detected by magic bytes, and a `.json.gz` URL that 404s transparently
 *   retries the same path without the `.gz` suffix.
 * - `loadHorizonData(url)` reads outer-ring building footprints for
 *   `src/environment/horizonRing.ts`. Any failure resolves to `[]` so the
 *   core city never fails to boot because the horizon buffer is missing.
 */

import { gunzipSync } from 'fflate';
import type { CityIRBundle, PlanarXY } from '../ir/schema';
import type { HorizonFootprint, HorizonPoint2D } from '../environment/horizonRing';

export interface LoadCityIROptions {
  /** Override the default URL (`./data/yutai-ir.json.gz`). */
  url?: string;
  signal?: AbortSignal;
  /** Skip the `.json` fallback when a `.json.gz` request fails (default false). */
  disableUncompressedFallback?: boolean;
}

export interface LoadHorizonOptions {
  signal?: AbortSignal;
}

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
const UTF8_DECODER = new TextDecoder('utf-8');

function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === GZIP_MAGIC_0 && bytes[1] === GZIP_MAGIC_1;
}

/**
 * Inflate gzip bytes without blocking the main thread when the platform offers
 * `DecompressionStream` (Chrome/Edge/Firefox/Safari 16.4+ and Node 18+). Falls
 * back to fflate's synchronous `gunzipSync` on older runtimes or if the native
 * stream fails for any reason.
 */
async function decompressGzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'function') {
    try {
      const stream = new DecompressionStream('gzip');
      const writer = stream.writable.getWriter();
      // Do not await the write before draining the readable side: for larger
      // payloads the writer applies backpressure until the reader consumes.
      const writeDone = writer.write(bytes as unknown as Uint8Array<ArrayBuffer>).then(() => writer.close());
      writeDone.catch(() => undefined);
      const reader = stream.readable.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          chunks.push(value);
          total += value.byteLength;
        }
      }
      await writeDone;
      if (chunks.length === 1) return chunks[0]!;
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out;
    } catch {
      // fall through to fflate
    }
  }
  return gunzipSync(bytes);
}

async function fetchBytes(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  if (typeof fetch !== 'function') {
    throw new Error('[world/irLoader] fetch() is unavailable in this environment');
  }
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`[world/irLoader] failed to fetch ${url}: HTTP ${response.status}`);
  }
  const buffer = await response.arrayBuffer();
  return new Uint8Array(buffer);
}

/**
 * Load the City IR bundle. Accepts gzip-compressed `.json.gz` or plain JSON.
 *
 * @example
 *   const ir = await loadCityIR(); // ./data/yutai-ir.json.gz
 */
export async function loadCityIR(
  url = './data/yutai-ir.json.gz',
  options: LoadCityIROptions = {},
): Promise<CityIRBundle> {
  const targetUrl = options.url ?? url;
  let bytes: Uint8Array;
  let usedUrl = targetUrl;
  try {
    bytes = await fetchBytes(targetUrl, options.signal);
  } catch (primaryError) {
    if (options.signal?.aborted) throw primaryError;
    if (!options.disableUncompressedFallback && targetUrl.endsWith('.json.gz')) {
      const fallbackUrl = targetUrl.slice(0, -3); // strip '.gz'
      try {
        bytes = await fetchBytes(fallbackUrl, options.signal);
        usedUrl = fallbackUrl;
      } catch {
        throw primaryError;
      }
    } else {
      throw primaryError;
    }
  }

  const payloadBytes = isGzip(bytes) ? await decompressGzip(bytes) : bytes;

  const text = UTF8_DECODER.decode(payloadBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `[world/irLoader] ${usedUrl} did not contain valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  validateCityIRBundle(parsed, usedUrl);
  return parsed as CityIRBundle;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validateBBox(value: unknown, field: string, usedUrl: string): void {
  if (!isPlainRecord(value)) {
    throw new Error(`[world/irLoader] ${usedUrl} header.${field} must be an object`);
  }
  for (const key of ['min_x', 'min_z', 'max_x', 'max_z']) {
    if (typeof value[key] !== 'number' || !Number.isFinite(value[key] as number)) {
      throw new Error(`[world/irLoader] ${usedUrl} header.${field}.${key} must be a finite number`);
    }
  }
}

const CITY_IR_COLLECTION_FIELDS = [
  'grid_cells',
  'roads',
  'intersections',
  'water',
  'blocks',
  'buildings',
  'landmarks',
  'prop_batches',
] as const;

/** Runtime-validate the minimal City IR bundle contract before handing it off. */
function validateCityIRBundle(parsed: unknown, usedUrl: string): asserts parsed is CityIRBundle {
  if (!isPlainRecord(parsed)) {
    throw new Error(`[world/irLoader] ${usedUrl} is not a City IR bundle object`);
  }
  const header = parsed.header;
  if (!isPlainRecord(header)) {
    throw new Error(`[world/irLoader] ${usedUrl} is missing the required "header" field`);
  }
  if (header.schema_version !== undefined && header.schema_version !== '1.0.0') {
    throw new Error(
      `[world/irLoader] ${usedUrl} has unsupported schema_version ${JSON.stringify(header.schema_version)}`,
    );
  }
  for (const key of ['ir_id', 'city', 'generated_at', 'generator'] as const) {
    if (!isNonEmptyString(header[key])) {
      throw new Error(`[world/irLoader] ${usedUrl} header.${key} must be a non-empty string`);
    }
  }
  for (const key of ['origin_wgs84', 'projection'] as const) {
    if (!isPlainRecord(header[key])) {
      throw new Error(`[world/irLoader] ${usedUrl} header.${key} must be an object`);
    }
  }
  validateBBox(header.core_bounds_local, 'core_bounds_local', usedUrl);
  validateBBox(header.horizon_bounds_local, 'horizon_bounds_local', usedUrl);
  for (const key of CITY_IR_COLLECTION_FIELDS) {
    const value = parsed[key];
    if (value !== undefined && value !== null && !Array.isArray(value)) {
      throw new Error(`[world/irLoader] ${usedUrl} field "${key}" must be an array when present`);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Horizon footprint normalization                                              */
/* -------------------------------------------------------------------------- */

function toFiniteCoord(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function parseHorizonPoint(raw: unknown): PlanarXY | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const x = toFiniteCoord(raw[0]);
    const z = toFiniteCoord(raw[1]);
    if (x === null || z === null) return null;
    return [x, z];
  }
  if (typeof raw === 'object') {
    const obj = raw as { x?: unknown; z?: unknown };
    const x = toFiniteCoord(obj.x);
    const z = toFiniteCoord(obj.z);
    if (x === null || z === null) return null;
    return [x, z];
  }
  return null;
}

function normalizeRing(raw: unknown): PlanarXY[] {
  if (!Array.isArray(raw)) return [];
  const out: PlanarXY[] = [];
  for (const item of raw) {
    const pt = parseHorizonPoint(item);
    if (!pt) continue;
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev[0] - pt[0]) < 1e-4 && Math.abs(prev[1] - pt[1]) < 1e-4) continue;
    out.push(pt);
  }
  if (out.length > 1) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.abs(first[0] - last[0]) < 1e-4 && Math.abs(first[1] - last[1]) < 1e-4) out.pop();
  }
  return out.length >= 3 ? out : [];
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const num = Number(value);
    return Number.isFinite(num) ? num : undefined;
  }
  return undefined;
}

function readFiniteNumber(...values: unknown[]): number | undefined {
  for (let i = 0; i < values.length; i++) {
    const num = toFiniteNumber(values[i]);
    if (num !== undefined) return num;
  }
  return undefined;
}

/**
 * Normalize a wide range of footprint payload shapes (plain points arrays,
 * GeoJSON Polygon / MultiPolygon features, `{ footprints: [...] }` wrappers)
 * into the `HorizonFootprint[]` accepted by `horizonRing.ts`.
 */
function normalizeHorizonFootprints(raw: unknown): HorizonFootprint[] {
  const out: HorizonFootprint[] = [];
  if (!raw) return out;

  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.footprints)) list = obj.footprints;
    else if (Array.isArray(obj.buildings)) list = obj.buildings;
    else if (Array.isArray(obj.features)) list = obj.features;
    else if (Array.isArray(obj.items)) list = obj.items;
  }

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const props = (rec.properties && typeof rec.properties === 'object'
      ? (rec.properties as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const height =
      readFiniteNumber(rec.height, rec.height_m, props.height, props.height_m) ??
      (props.levels !== undefined && props.levels !== null
        ? (() => {
            const levels = toFiniteNumber(props.levels);
            return levels !== undefined ? levels * 3.1 : undefined;
          })()
        : undefined);
    const baseHeight = readFiniteNumber(rec.baseHeight, rec.base_height, props.baseHeight, props.base_height, rec.min_height_m, props.min_height_m);
    const color = (typeof rec.color === 'string' ? rec.color : typeof props.color === 'string' ? props.color : undefined) as
      | string
      | undefined;

    const pushRing = (ring: PlanarXY[]): void => {
      if (ring.length < 3) return;
      const fp: HorizonFootprint = { points: ring };
      if (height !== undefined) fp.height = height;
      if (baseHeight !== undefined) fp.baseHeight = baseHeight;
      if (color !== undefined) fp.color = color;
      out.push(fp);
    };

    const direct = rec.points ?? rec.footprint ?? rec.polygon ?? rec.ring;
    if (direct !== undefined) {
      pushRing(normalizeRing(direct));
      continue;
    }

    const geometry = rec.geometry as { type?: string; coordinates?: unknown } | undefined;
    if (geometry && typeof geometry === 'object' && geometry.coordinates !== undefined) {
      const coords = geometry.coordinates;
      const type = geometry.type;
      if (type === 'Polygon' && Array.isArray(coords)) {
        pushRing(normalizeRing(coords[0]));
      } else if (type === 'MultiPolygon' && Array.isArray(coords)) {
        for (const poly of coords) {
          if (Array.isArray(poly)) pushRing(normalizeRing(poly[0]));
        }
      }
    }
  }

  return out;
}

/**
 * Load outer-ring building footprints for the horizon silhouette layer.
 * Never rejects — returns `[]` (with a console warning) if the file is absent.
 */
export async function loadHorizonData(
  url = './data/yutai-horizon.json',
  options: LoadHorizonOptions = {},
): Promise<HorizonFootprint[]> {
  try {
    const bytes = await fetchBytes(url, options.signal);
    const raw = isGzip(bytes) ? await decompressGzip(bytes) : bytes;
    const text = UTF8_DECODER.decode(raw);
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`[world/irLoader] ${url} is not a horizon footprint object`);
    }
    return normalizeHorizonFootprints(parsed);
  } catch (err) {
    console.warn('[world/irLoader] horizon data unavailable, continuing without silhouettes:', err);
    return [];
  }
}

/** Alias kept for callers that prefer an explicit return shape. */
export type { HorizonFootprint, HorizonPoint2D };
