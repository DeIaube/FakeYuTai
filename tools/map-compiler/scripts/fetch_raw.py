#!/usr/bin/env python3
"""Fetch and freeze raw geodata snapshots into ``data/raw/`` (gitignored).

Data sources
------------
1. OpenStreetMap (Overpass API) — full horizon bbox: roads, waterways, bridges,
   landuse/residential AOI, buildings, POIs -> ``data/raw/osm_horizon.json``.
   Retries with exponential backoff and rotates across public mirrors.
   Skips when the file already exists and is non-empty (pass ``--force`` to refetch).
2. Overture Maps — latest release discovered dynamically from the STAC catalog
   (https://stac.overturemaps.org/catalog.json). Candidate Parquet shards are
   selected from the release ``collections.parquet`` STAC item index (bbox
   intersection) so DuckDB only reads shards covering the horizon bbox, with
   ``bbox`` predicate push-down + ``SET geometry_always_xy = true;``.
   Outputs: ``overture_buildings.parquet``, ``overture_water.parquet``,
   ``overture_roads.parquet`` + ``manifest.json``.
3. Esri World Imagery z18 — multithreaded tile download for the core bbox,
   stitched to ``data/raw/esri_z18_core.jpg`` with exact bounds in
   ``data/raw/esri_z18_core.json``. z19 is intentionally NOT fetched (z18 is
   the highest usable clarity for Yutai).

Usage
-----
    .venv/bin/python tools/map-compiler/scripts/fetch_raw.py
    .venv/bin/python tools/map-compiler/scripts/fetch_raw.py --force
    .venv/bin/python tools/map-compiler/scripts/fetch_raw.py --only osm esri
"""

from __future__ import annotations

import argparse
import json
import math
import random
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests

SCRIPT_DIR = Path(__file__).resolve().parent
COMPILER_ROOT = SCRIPT_DIR.parent
REPO_ROOT = SCRIPT_DIR.parents[2]
if str(COMPILER_ROOT) not in sys.path:
    sys.path.insert(0, str(COMPILER_ROOT))

from yutai_compiler.region import load_region, overpass_bbox  # noqa: E402

RAW_DIR = REPO_ROOT / "data" / "raw"
USER_AGENT = "bike-around-yutai/0.1 (map-compiler data pipeline)"

OVERPASS_MIRRORS = [
    "https://overpass-api.de/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]

OVERTURE_STAC_ROOT = "https://stac.overturemaps.org/catalog.json"

# Overture collection -> (local output filename, columns to project)
OVERTURE_DATASETS: dict[str, dict[str, str]] = {
    "building": {
        "out": "overture_buildings.parquet",
        "key": "buildings",
        "columns": """
            id,
            names.primary AS name,
            level,
            height,
            min_height,
            num_floors,
            num_floors_underground,
            subtype,
            class,
            facade_color,
            facade_material,
            roof_shape,
            roof_color,
            roof_height,
            has_parts,
            geometry,
            bbox,
            version
        """,
    },
    "water": {
        "out": "overture_water.parquet",
        "key": "water",
        "columns": """
            id,
            names.primary AS name,
            subtype,
            class,
            is_intermittent,
            is_salt,
            source_tags,
            geometry,
            bbox,
            version
        """,
    },
    "segment": {
        "out": "overture_roads.parquet",
        "key": "roads",
        "columns": """
            id,
            names.primary AS name,
            subtype,
            class,
            subclass,
            road_surface,
            road_flags,
            width_rules,
            routes,
            connectors,
            geometry,
            bbox,
            version
        """,
    },
}


# --------------------------------------------------------------------------- #
# Small shared helpers
# --------------------------------------------------------------------------- #
def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def rel(path: Path) -> str:
    try:
        return str(path.relative_to(REPO_ROOT))
    except ValueError:
        return str(path)


def file_info(path: Path) -> dict[str, Any]:
    return {"path": rel(path), "bytes": path.stat().st_size if path.exists() else 0}


def atomic_write_json(path: Path, obj: Any) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def load_manifest() -> dict[str, Any]:
    path = RAW_DIR / "manifest.json"
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"schema_version": "1.0.0"}


def save_manifest(manifest: dict[str, Any]) -> None:
    manifest["updated_at"] = now_iso()
    atomic_write_json(RAW_DIR / "manifest.json", manifest)


def log(msg: str) -> None:
    print(msg, flush=True)


# --------------------------------------------------------------------------- #
# 1. OSM Overpass
# --------------------------------------------------------------------------- #
def build_overpass_query(box: dict[str, float]) -> str:
    b = overpass_bbox(box)
    return f"""[out:json][timeout:180];
(
  way["highway"]({b});
  way["waterway"]({b});
  relation["waterway"]({b});
  way["natural"="water"]({b});
  relation["natural"="water"]({b});
  way["landuse"]({b});
  relation["landuse"]({b});
  way["leisure"~"park|garden|pitch|square|nature_reserve"]({b});
  relation["leisure"~"park|garden|pitch|square|nature_reserve"]({b});
  way["building"]({b});
  relation["building"]({b});
  way["bridge"]({b});
  way["man_made"="bridge"]({b});
  way["amenity"]({b});
  way["shop"]({b});
  way["tourism"]({b});
  way["historic"]({b});
  way["office"]({b});
  way["healthcare"]({b});
  way["public_transport"]({b});
  node["amenity"]({b});
  node["shop"]({b});
  node["tourism"]({b});
  node["leisure"]({b});
  node["office"]({b});
  node["healthcare"]({b});
  node["historic"]({b});
  node["place"]({b});
  node["highway"]({b});
  node["railway"]({b});
  node["public_transport"]({b});
);
out body;
>;
out skel qt;
"""


def fetch_osm(region: dict[str, Any], force: bool = False) -> dict[str, Any]:
    out = RAW_DIR / "osm_horizon.json"
    if out.exists() and out.stat().st_size > 1024 and not force:
        size_mb = out.stat().st_size / 1e6
        log(f"[osm] skip existing {rel(out)} ({size_mb:.2f} MB); use --force to refetch")
        try:
            data = json.loads(out.read_text(encoding="utf-8"))
        except Exception:
            data = {"elements": []}
        counts = _osm_counts(data)
        info = load_manifest().get("osm", {})
        info.update({**file_info(out), "counts": counts, "mirrors_configured": OVERPASS_MIRRORS})
        info.setdefault("fetched_at", datetime.fromtimestamp(out.stat().st_mtime, timezone.utc).astimezone().isoformat(timespec="seconds"))
        return info

    box = region["horizon"]
    query = build_overpass_query(box)
    log(f"[osm] querying Overpass for horizon bbox {box}")

    max_attempts = 8
    delay = 6.0
    last_err: str | None = None
    endpoint_used: str | None = None
    data: dict[str, Any] | None = None

    for attempt in range(max_attempts):
        endpoint = OVERPASS_MIRRORS[attempt % len(OVERPASS_MIRRORS)]
        try:
            log(f"[osm] attempt {attempt + 1}/{max_attempts} -> {endpoint}")
            resp = requests.post(
                endpoint,
                data={"data": query},
                headers={"User-Agent": USER_AGENT},
                timeout=(15, 300),
            )
            if resp.status_code != 200:
                raise RuntimeError(f"HTTP {resp.status_code}: {resp.text[:160]!r}")
            payload = resp.json()
            if not isinstance(payload, dict) or "elements" not in payload:
                raise RuntimeError("unexpected response shape (no 'elements')")
            remark = str(payload.get("remark", ""))
            if "error" in remark.lower():
                raise RuntimeError(f"overpass remark: {remark}")
            data = payload
            endpoint_used = endpoint
            break
        except Exception as exc:  # noqa: BLE001 - retry on any fetch/parse failure
            last_err = f"{type(exc).__name__}: {exc}"
            log(f"[osm] attempt {attempt + 1} failed: {last_err}")
            if attempt + 1 < max_attempts:
                sleep_s = min(delay * (1 + random.random() * 0.2), 120.0)
                log(f"[osm] backing off {sleep_s:.1f}s")
                time.sleep(sleep_s)
                delay = min(delay * 2, 120.0)

    if data is None:
        raise RuntimeError(f"[osm] all {max_attempts} attempts failed; last error: {last_err}")

    tmp = out.with_name(out.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    tmp.replace(out)

    counts = _osm_counts(data)
    info = {
        **file_info(out),
        "source": "OpenStreetMap Overpass API",
        "mirror": endpoint_used,
        "mirrors_configured": OVERPASS_MIRRORS,
        "fetched_at": now_iso(),
        "osm_base_timestamp": data.get("osm3s", {}).get("timestamp_osm_base"),
        "generator": data.get("generator"),
        "query_bbox": box,
        "counts": counts,
    }
    log(f"[osm] saved {rel(out)} ({info['bytes'] / 1e6:.2f} MB): {counts}")
    return info


def _osm_counts(data: dict[str, Any]) -> dict[str, int]:
    elements = data.get("elements", [])
    counts = {"elements": len(elements), "nodes": 0, "ways": 0, "relations": 0}
    for el in elements:
        t = el.get("type")
        if t == "node":
            counts["nodes"] += 1
        elif t == "way":
            counts["ways"] += 1
        elif t == "relation":
            counts["relations"] += 1
    return counts


# --------------------------------------------------------------------------- #
# 2. Overture Maps via STAC index + DuckDB
# --------------------------------------------------------------------------- #
def discover_overture_release() -> tuple[str, str]:
    """Return (release_id, release_catalog_url) for the newest release."""
    resp = requests.get(OVERTURE_STAC_ROOT, headers={"User-Agent": USER_AGENT}, timeout=30)
    resp.raise_for_status()
    catalog = resp.json()
    releases: list[tuple[tuple[int, ...], str, str]] = []
    for link in catalog.get("links", []):
        if link.get("rel") != "child":
            continue
        href = str(link.get("href", ""))
        title = str(link.get("title", "")).strip()
        m = re.search(r"(\d{4})-(\d{2})-(\d{2})\.(\d+)", title) or re.search(
            r"(\d{4})-(\d{2})-(\d{2})\.(\d+)", href
        )
        if m:
            releases.append((tuple(int(x) for x in m.groups()), m.group(0), href))
    if not releases:
        raise RuntimeError("[overture] could not discover any release in STAC catalog")
    releases.sort(key=lambda r: r[0])
    _, release_id, href = releases[-1]
    log(f"[overture] latest release discovered: {release_id}")
    return release_id, href


def _duckdb_connect():
    import duckdb

    con = duckdb.connect()
    con.execute("SET threads = 4")
    con.execute("INSTALL httpfs; LOAD httpfs;")
    con.execute("INSTALL spatial; LOAD spatial;")
    con.execute("SET geometry_always_xy = true;")
    return con


def _download_stac_index(release_id: str) -> Path:
    cache_dir = RAW_DIR / "_stac"
    cache_dir.mkdir(parents=True, exist_ok=True)
    index_path = cache_dir / f"{release_id}_collections.parquet"
    url = f"https://stac.overturemaps.org/{release_id}/collections.parquet"
    if index_path.exists() and index_path.stat().st_size > 1024:
        return index_path
    log(f"[overture] downloading STAC shard index {url}")
    resp = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=(15, 120))
    resp.raise_for_status()
    tmp = index_path.with_name(index_path.name + ".tmp")
    tmp.write_bytes(resp.content)
    tmp.replace(index_path)
    return index_path


def fetch_overture(region: dict[str, Any], force: bool = False) -> dict[str, Any]:
    release_id, release_href = discover_overture_release()
    index_path = _download_stac_index(release_id)
    box = region["horizon"]
    min_lon, min_lat, max_lon, max_lat = box["min_lon"], box["min_lat"], box["max_lon"], box["max_lat"]

    con = _duckdb_connect()
    datasets_manifest: dict[str, Any] = {}
    existing_manifest = load_manifest().get("overture", {}).get("datasets", {})

    for collection, spec in OVERTURE_DATASETS.items():
        out_path = RAW_DIR / spec["out"]
        key = spec["key"]
        if out_path.exists() and out_path.stat().st_size > 1024 and not force:
            rows = con.execute(f"SELECT count(*) FROM read_parquet('{out_path.as_posix()}')").fetchone()[0]
            log(f"[overture] skip existing {rel(out_path)} ({rows} rows); use --force to refetch")
            info = dict(existing_manifest.get(key, {}))
            info.update({**file_info(out_path), "rows": rows})
            datasets_manifest[key] = info
            continue

        # 1) shard selection from the STAC item index (bbox intersection)
        shards = con.execute(
            f"""
            SELECT id, num_rows, assets.aws.href AS href
            FROM read_parquet('{index_path.as_posix()}')
            WHERE collection = ?
              AND bbox.xmax >= ? AND bbox.xmin <= ?
              AND bbox.ymax >= ? AND bbox.ymin <= ?
            ORDER BY id
            """,
            [collection, min_lon, max_lon, min_lat, max_lat],
        ).fetchall()
        if not shards:
            raise RuntimeError(f"[overture] no {collection} shards found covering horizon bbox")
        hrefs = [row[2] for row in shards]
        log(
            f"[overture] {key}: {len(hrefs)} shard(s) selected from STAC index "
            f"({sum(int(r[1]) for r in shards):,} candidate rows in shards)"
        )
        for row in shards:
            log(f"[overture]   shard {row[0]}: {row[2].split('/')[-1]}")

        # 2) bbox predicate push-down + exact spatial intersection, write local Parquet
        file_list_sql = ", ".join("'" + h + "'" for h in hrefs)
        tmp_path = out_path.with_name(out_path.stem + ".tmp.parquet")
        sql = f"""
            COPY (
                SELECT {spec['columns']}
                FROM read_parquet([{file_list_sql}])
                WHERE bbox.xmax >= {min_lon} AND bbox.xmin <= {max_lon}
                  AND bbox.ymax >= {min_lat} AND bbox.ymin <= {max_lat}
                  AND ST_Intersects(
                        geometry,
                        ST_MakeEnvelope({min_lon}, {min_lat}, {max_lon}, {max_lat})
                      )
            ) TO '{tmp_path.as_posix()}' (FORMAT PARQUET, COMPRESSION ZSTD)
        """
        t0 = time.time()
        log(f"[overture] {key}: querying {len(hrefs)} remote shard(s) with bbox push-down…")
        con.execute(sql)
        tmp_path.replace(out_path)
        rows = con.execute(f"SELECT count(*) FROM read_parquet('{out_path.as_posix()}')").fetchone()[0]
        log(f"[overture] {key}: saved {rel(out_path)} ({rows} rows) in {time.time() - t0:.1f}s")

        datasets_manifest[key] = {
            **file_info(out_path),
            "collection": collection,
            "rows": int(rows),
            "source_shards": hrefs,
            "fetched_at": now_iso(),
        }

    info = {
        "release": release_id,
        "catalog_url": release_href,
        "index_url": f"https://stac.overturemaps.org/{release_id}/collections.parquet",
        "geometry_always_xy": True,
        "query_bbox": box,
        "datasets": datasets_manifest,
        "fetched_at": now_iso(),
    }
    log(f"[overture] done: { {k: v.get('rows') for k, v in datasets_manifest.items()} }")
    return info


# --------------------------------------------------------------------------- #
# 3. Esri World Imagery z18
# --------------------------------------------------------------------------- #
def lonlat_to_tile_xy(lon: float, lat: float, z: int) -> tuple[float, float]:
    """Fractional Web-Mercator tile coordinates (slippy map scheme)."""
    n = 2**z
    x = (lon + 180.0) / 360.0 * n
    lat_rad = math.radians(lat)
    y = (1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * n
    return x, y


def tile_xy_to_lonlat(x: float, y: float, z: int) -> tuple[float, float]:
    n = 2**z
    lon = x / n * 360.0 - 180.0
    lat = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * y / n))))
    return lon, lat


_thread_local = threading.local()


def _session() -> requests.Session:
    s = getattr(_thread_local, "session", None)
    if s is None:
        s = requests.Session()
        s.headers.update({"User-Agent": USER_AGENT})
        _thread_local.session = s
    return s


def _download_tile(url: str, dst: Path, retries: int = 5) -> str:
    from PIL import Image

    if dst.exists() and dst.stat().st_size > 512:
        try:
            with Image.open(dst) as im:
                im.verify()
            return "cached"
        except Exception:
            dst.unlink(missing_ok=True)

    last_err: Exception | None = None
    for attempt in range(retries):
        try:
            resp = _session().get(url, timeout=(10, 45))
            if resp.status_code != 200:
                raise RuntimeError(f"HTTP {resp.status_code}")
            if len(resp.content) < 100:
                raise RuntimeError("empty tile body")
            tmp = dst.with_name(dst.name + ".tmp")
            tmp.write_bytes(resp.content)
            with Image.open(tmp) as im:
                im.verify()
            tmp.replace(dst)
            return "downloaded"
        except Exception as exc:  # noqa: BLE001
            last_err = exc
            if attempt + 1 < retries:
                time.sleep(min(1.5 * (2**attempt) + random.random(), 20.0))
    raise RuntimeError(f"tile download failed for {url}: {last_err}")


def fetch_esri(region: dict[str, Any], force: bool = False) -> dict[str, Any]:
    from PIL import Image

    out_jpg = RAW_DIR / "esri_z18_core.jpg"
    out_json = RAW_DIR / "esri_z18_core.json"
    if out_jpg.exists() and out_json.exists() and out_jpg.stat().st_size > 1024 and not force:
        log(f"[esri] skip existing {rel(out_jpg)}; use --force to refetch")
        info = load_manifest().get("esri", {})
        info.update({**file_info(out_jpg), "metadata_path": rel(out_json)})
        return info

    box = region["core"]
    z = int(region["imagery"]["max_zoom"])
    template = str(region["imagery"]["tile_url"])
    min_lon, min_lat, max_lon, max_lat = box["min_lon"], box["min_lat"], box["max_lon"], box["max_lat"]

    xf0, yf0 = lonlat_to_tile_xy(min_lon, max_lat, z)  # north-west fractional
    xf1, yf1 = lonlat_to_tile_xy(max_lon, min_lat, z)  # south-east fractional
    x0, y0 = math.floor(xf0), math.floor(yf0)
    x1, y1 = math.floor(xf1), math.floor(yf1)

    tile_dir = RAW_DIR / "esri_tiles" / f"z{z}"
    tile_dir.mkdir(parents=True, exist_ok=True)

    tiles: list[tuple[int, int]] = [
        (x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)
    ]
    log(
        f"[esri] z{z} tiles x={x0}..{x1} y={y0}..{y1} -> {len(tiles)} tiles "
        f"({(x1 - x0 + 1) * 256}×{(y1 - y0 + 1) * 256} px)"
    )

    def job(xy: tuple[int, int]) -> tuple[tuple[int, int], str]:
        x, y = xy
        url = template.format(z=z, x=x, y=y)
        return xy, _download_tile(url, tile_dir / f"{x}_{y}.jpg")

    t0 = time.time()
    results: dict[tuple[int, int], str] = {}
    failures: list[tuple[tuple[int, int], str]] = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = {pool.submit(job, xy): xy for xy in tiles}
        for i, fut in enumerate(as_completed(futures), 1):
            xy = futures[fut]
            try:
                results[xy] = fut.result()[1]
            except Exception as exc:  # noqa: BLE001
                failures.append((xy, str(exc)))
            if i % 50 == 0 or i == len(tiles):
                log(f"[esri] {i}/{len(tiles)} tiles processed ({time.time() - t0:.1f}s)")
    if failures:
        raise RuntimeError(f"[esri] {len(failures)} tile(s) failed, e.g. {failures[0]}")

    # stitch in tile order
    width = (x1 - x0 + 1) * 256
    height = (y1 - y0 + 1) * 256
    canvas = Image.new("RGB", (width, height), (18, 22, 26))
    for (x, y) in tiles:
        with Image.open(tile_dir / f"{x}_{y}.jpg") as tile:
            canvas.paste(tile.convert("RGB"), ((x - x0) * 256, (y - y0) * 256))
    tmp_jpg = out_jpg.with_name(out_jpg.stem + ".tmp.jpg")
    canvas.save(tmp_jpg, "JPEG", quality=92, optimize=True, subsampling=0)
    tmp_jpg.replace(out_jpg)

    west, north = tile_xy_to_lonlat(x0, y0, z)
    east, south = tile_xy_to_lonlat(x1 + 1, y1 + 1, z)

    def clamp(v: float, lo: float, hi: float) -> float:
        return max(lo, min(hi, v))

    crop = {
        "left": round(clamp((xf0 - x0) * 256, 0, width), 2),
        "top": round(clamp((yf0 - y0) * 256, 0, height), 2),
        "right": round(clamp((xf1 - x0) * 256, 0, width), 2),
        "bottom": round(clamp((yf1 - y0) * 256, 0, height), 2),
    }

    meta = {
        "schema_version": "1.0.0",
        "provider": region["imagery"]["provider"],
        "attribution": region["imagery"]["attribution"],
        "zoom": z,
        "tile_url_template": template,
        "requested_core_bbox": box,
        "stitched_bbox_wgs84": {
            "min_lon": round(west, 8),
            "min_lat": round(south, 8),
            "max_lon": round(east, 8),
            "max_lat": round(north, 8),
        },
        "tile_range": {"x_min": x0, "x_max": x1, "y_min": y0, "y_max": y1},
        "tile_count": len(tiles),
        "tile_size_px": 256,
        "image_px": {"width": width, "height": height},
        "core_crop_px": crop,
        "fetched_at": now_iso(),
        "image_file": rel(out_jpg),
        "bytes": out_jpg.stat().st_size,
        "note": "z18 only; z19 is not fetched because z18 is the highest usable clarity for Yutai.",
    }
    atomic_write_json(out_json, meta)

    info = {
        **file_info(out_jpg),
        "metadata_path": rel(out_json),
        "fetched_at": meta["fetched_at"],
        "zoom": z,
        "tile_count": len(tiles),
        "tile_range": meta["tile_range"],
        "stitched_bbox_wgs84": meta["stitched_bbox_wgs84"],
        "image_px": meta["image_px"],
        "tiles_cached": sum(1 for v in results.values() if v == "cached"),
        "tiles_downloaded": sum(1 for v in results.values() if v == "downloaded"),
        "duration_s": round(time.time() - t0, 1),
    }
    log(f"[esri] saved {rel(out_jpg)} ({info['bytes'] / 1e6:.2f} MB) + {rel(out_json)}")
    return info


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Fetch raw geodata snapshots into data/raw/")
    parser.add_argument("--force", action="store_true", help="refetch even if output files already exist")
    parser.add_argument(
        "--only",
        nargs="+",
        choices=["osm", "overture", "esri"],
        default=["osm", "overture", "esri"],
        help="limit run to selected sources",
    )
    args = parser.parse_args(argv)

    RAW_DIR.mkdir(parents=True, exist_ok=True)
    region = load_region()
    manifest = load_manifest()
    manifest["schema_version"] = "1.0.0"
    manifest["region_config"] = "config/region.toml"
    manifest["core_bbox"] = region["core"]
    manifest["horizon_bbox"] = region["horizon"]
    manifest["updated_at"] = now_iso()

    if "osm" in args.only:
        manifest["osm"] = fetch_osm(region, force=args.force)
        save_manifest(manifest)
    if "overture" in args.only:
        manifest["overture"] = fetch_overture(region, force=args.force)
        save_manifest(manifest)
    if "esri" in args.only:
        manifest["esri"] = fetch_esri(region, force=args.force)
        save_manifest(manifest)

    save_manifest(manifest)
    log(f"[done] manifest -> {rel(RAW_DIR / 'manifest.json')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
