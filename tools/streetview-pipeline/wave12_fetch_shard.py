#!/usr/bin/env python3
"""Wave 12 Campaign B — concurrent, atomic Baidu Panorama shard fetcher.

Pipeline parity (inspected from ``tools/streetview-pipeline/build_facade_atlases.py``):

* Cache file format: ``/tmp/yutai-sv-cache/panos/<sid>.jpg`` (JPEG, RGB).
* Tile URL: ``https://mapsv0.bdimg.com/?qt=pdata&sid=<sid>&pos=<r>_<c>&z=<z>``.
* ``build_facade_atlases.py`` sets ``TILE_Z = 4`` -> 4 rows x 8 cols of
  512x512 tiles, pasted row-major at ``(c * 512, r * 512)`` into a
  4096x2048 equirectangular RGB canvas and saved as
  ``JPEG quality=90, optimize=True``.
* Baidu ``z=3`` serves a 2 rows x 4 cols grid of 512x512 tiles
  (2048x1024 stitched).  It is accepted via ``--tile-z 3`` but upscaled with
  LANCZOS to the canonical 4096x2048 canvas so cached files stay byte-format
  and dimension compatible with the pipeline.  Default is ``--tile-z 4``
  for full native 4096x2048 resolution parity with existing cache files.

Concurrency / reliability:

* Outer ``--workers`` thread pool processes SIDs concurrently; each SID
  fetches its tiles with ``--tile-workers`` inner threads (default 4) over
  thread-local keep-alive ``requests.Session`` connections.
* Every tile request gets up to ``--retries`` attempts (default 3,
  timeout ``--timeout`` = 12 s) with exponential backoff.  HTTP 404s, empty
  bodies and non-JPEG payloads are treated as retryable failures; a SID
  fails cleanly if any tile is missing.
* Final panoramas are validated with PIL, written to
  ``<target>.tmp.<pid>.<tid>`` and atomically moved with ``os.replace``.
* Already-cached valid panos (> 20 KB and PIL-decodable) are skipped
  immediately as ``already_cached``.

Manifest formats accepted for ``--shard`` (all cleanly):

* ``{"shards": {"shard_01": ["sid1", ...], ...}}``
* ``{"shards": {"shard_01": [{"sid": "sid1"}, ...]}}``
* ``{"shards": [{"shard_id": "shard_01", "sids": ["sid1", ...]}, ...]}``
* a top-level list of the same shard dicts
* a top-level mapping ``{"shard_01": ["sid1", ...]}``
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any
from urllib.parse import quote

import requests
from PIL import Image
from requests.adapters import HTTPAdapter

# --------------------------------------------------------------------------- #
# Pipeline-parity constants
# --------------------------------------------------------------------------- #
HTTP_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Referer": "https://map.baidu.com/",
}
PDATA_URL = "https://mapsv0.bdimg.com/?qt=pdata&sid={sid}&pos={r}_{c}&z={z}"

TILE_PX = 512
# Baidu pdata zoom -> (rows, cols) of 512 px tiles.
Z_GRIDS: dict[int, tuple[int, int]] = {
    3: (2, 4),  # 2048 x 1024 stitched (upscaled to canonical output below)
    4: (4, 8),  # 4096 x 2048 stitched — build_facade_atlases.py TILE_Z
}
PANO_W = 4096
PANO_H = 2048
JPEG_QUALITY = 90

MIN_CACHE_BYTES = 20 * 1024  # existing valid pano must be strictly > 20 KB
MIN_TILE_BYTES = 256
DEFAULT_TIMEOUT = 12.0
DEFAULT_RETRIES = 3
BACKOFF_BASE = 0.5
MAX_BACKOFF = 4.0

DEFAULT_MANIFEST = "/tmp/yutai-sv-cache/wave12_shard_manifest.json"
DEFAULT_CACHE_DIR = "/tmp/yutai-sv-cache/panos"
DEFAULT_REPORT_TEMPLATE = "/tmp/yutai-sv-cache/wave12_fetch_{shard_id}.json"
TILE_TMP_ROOT = Path("/tmp/wave12_fetch_shard_tiles")

_SID_RE = re.compile(r"^[A-Za-z0-9_\-]{1,128}$")
_THREAD_LOCAL = threading.local()


def _session() -> requests.Session:
    """Return a thread-local keep-alive requests session."""
    sess = getattr(_THREAD_LOCAL, "session", None)
    if sess is None:
        sess = requests.Session()
        sess.headers.update(HTTP_HEADERS)
        adapter = HTTPAdapter(pool_connections=8, pool_maxsize=16, max_retries=0)
        sess.mount("https://", adapter)
        sess.mount("http://", adapter)
        _THREAD_LOCAL.session = sess
    return sess


# --------------------------------------------------------------------------- #
# Manifest parsing (robust across dict / list-of-dicts shard layouts)
# --------------------------------------------------------------------------- #
_SHARD_ID_KEYS = ("shard_id", "shardId", "id", "shard", "name", "key", "label")
_SID_LIST_KEYS = (
    "sids",
    "station_sids",
    "stationSids",
    "stations",
    "items",
    "ids",
    "entries",
    "members",
    "rows",
    "list",
)
_SID_VALUE_KEYS = ("sid", "station_id", "stationId", "station_sid", "stationSid", "SID", "id")


def _extract_sids(value: Any) -> list[str]:
    """Extract SID strings from an arbitrarily nested shard payload."""
    out: list[str] = []
    if value is None:
        return out
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        for k in _SID_LIST_KEYS:
            if k in value:
                out.extend(_extract_sids(value[k]))
                return out
        for k in _SID_VALUE_KEYS:
            if isinstance(value.get(k), str):
                return [value[k]]
        # Mapping sid -> metadata: accept keys that look like real SIDs.
        keys = [str(k) for k in value.keys()]
        if keys and all(_SID_RE.match(k) and len(k) >= 8 for k in keys):
            return keys
        return out
    if isinstance(value, (list, tuple, set)):
        for item in value:
            if isinstance(item, str):
                out.append(item)
            elif isinstance(item, dict):
                sid = None
                for k in _SID_VALUE_KEYS:
                    if isinstance(item.get(k), str):
                        sid = item[k]
                        break
                if sid is not None:
                    out.append(sid)
                else:
                    out.extend(_extract_sids(item))
            elif isinstance(item, (int, float)):
                out.append(str(item))
        return out
    return out


def _shard_matches(item: dict[str, Any], shard_id: str) -> bool:
    for k in _SHARD_ID_KEYS:
        if k in item and item[k] is not None and str(item[k]) == shard_id:
            return True
    return False


def load_shard_sids(manifest_path: Path, shard_id: str) -> list[str]:
    """Load only ``shard_id``'s SID list from the shard manifest.

    Supports dict-style ``shards[shard_id]`` and list-of-dicts shard entries.
    SIDs are deduplicated while preserving manifest order.
    """
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ValueError(f"manifest not found: {manifest_path}") from exc
    except Exception as exc:
        raise ValueError(f"cannot parse manifest {manifest_path}: {exc}") from exc

    available: list[str] = []
    entry: Any = None

    if isinstance(raw, dict) and "shards" in raw:
        container = raw["shards"]
    elif isinstance(raw, (dict, list)):
        container = raw
    else:
        raise ValueError(f"unsupported manifest top-level type: {type(raw).__name__}")

    if isinstance(container, dict):
        if shard_id in container:
            entry = container[shard_id]
        elif isinstance(container.get("shard_id"), str) and container["shard_id"] == shard_id:
            entry = container
        else:
            available = [str(k) for k in container.keys() if not k.startswith("_")]
    elif isinstance(container, list):
        for item in container:
            if isinstance(item, dict):
                label = next(
                    (str(item[k]) for k in _SHARD_ID_KEYS if item.get(k) is not None),
                    "",
                )
                if label:
                    available.append(label)
                if entry is None and _shard_matches(item, shard_id):
                    entry = item
            elif isinstance(item, str):
                available.append(item)
    else:
        raise ValueError(f"unsupported 'shards' container type: {type(container).__name__}")

    if entry is None:
        hint = ", ".join(available[:20]) if available else "(none)"
        raise ValueError(f"shard {shard_id!r} not found in {manifest_path}; available: {hint}")

    sids_raw = _extract_sids(entry)
    seen: set[str] = set()
    sids: list[str] = []
    for s in sids_raw:
        s2 = str(s).strip()
        if not s2 or s2 in seen:
            continue
        seen.add(s2)
        sids.append(s2)
    return sids


# --------------------------------------------------------------------------- #
# Cache validation / tile fetch / stitch
# --------------------------------------------------------------------------- #
def _is_valid_cached_pano(path: Path) -> bool:
    """True when ``path`` is a non-empty (> 20 KB) PIL-decodable JPEG."""
    try:
        if not path.is_file():
            return False
        if path.stat().st_size <= MIN_CACHE_BYTES:
            return False
        with Image.open(path) as im:
            if im.format != "JPEG":
                return False
            im.load()
        return True
    except Exception:
        return False


def _tile_content_ok(content: bytes) -> bool:
    if len(content) <= MIN_TILE_BYTES or content[:2] != b"\xff\xd8":
        return False
    try:
        with Image.open(io.BytesIO(content)) as im:
            im.verify()
        return True
    except Exception:
        return False


def _fetch_tile(
    sid: str,
    r: int,
    c: int,
    tile_z: int,
    dest: Path,
    *,
    timeout: float,
    retries: int,
) -> tuple[bool, str]:
    """Fetch one tile with exponential-backoff retries; write atomically."""
    if dest.exists() and dest.stat().st_size > MIN_TILE_BYTES:
        return True, ""

    url = PDATA_URL.format(sid=quote(sid, safe=""), r=r, c=c, z=tile_z)
    sess = _session()
    last_err = "unknown"
    for attempt in range(max(1, retries)):
        try:
            resp = sess.get(url, timeout=timeout)
            content = resp.content
            if resp.status_code == 200 and _tile_content_ok(content):
                tmp = dest.with_name(dest.name + f".part.{os.getpid()}.{threading.get_ident()}")
                tmp.write_bytes(content)
                os.replace(tmp, dest)
                return True, ""
            if resp.status_code == 404 or not content:
                last_err = "http404/empty"
            elif resp.status_code != 200:
                last_err = f"http{resp.status_code}"
            elif len(content) <= MIN_TILE_BYTES:
                last_err = "empty/short body"
            else:
                last_err = "non-JPEG payload"
        except requests.RequestException as exc:
            last_err = type(exc).__name__
        except Exception as exc:  # pragma: no cover - defensive
            last_err = str(exc)[:80] or type(exc).__name__
        if attempt < retries - 1:
            time.sleep(min(MAX_BACKOFF, BACKOFF_BASE * (2**attempt)))
    return False, f"tile {r}_{c}: {last_err}"


def _stitch_pano(
    tdir: Path,
    target: Path,
    rows: int,
    cols: int,
) -> tuple[bool, str]:
    """Stitch tiles row-major into canonical 4096x2048 JPEG and atomic-replace."""
    tile_files: list[list[Path]] = []
    for r in range(rows):
        row_paths: list[Path] = []
        for c in range(cols):
            fp = tdir / f"{r}_{c}.jpg"
            if not (fp.is_file() and fp.stat().st_size > MIN_TILE_BYTES):
                return False, f"missing tile {r}_{c}"
            row_paths.append(fp)
        tile_files.append(row_paths)

    tmp_path = target.with_name(f"{target.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    try:
        canvas = Image.new("RGB", (cols * TILE_PX, rows * TILE_PX))
        for r, row_paths in enumerate(tile_files):
            for c, fp in enumerate(row_paths):
                with Image.open(fp) as tile_im:
                    tile = tile_im.convert("RGB")
                    if tile.size != (TILE_PX, TILE_PX):
                        tile = tile.resize((TILE_PX, TILE_PX), Image.Resampling.LANCZOS)
                    canvas.paste(tile, (c * TILE_PX, r * TILE_PX))
        if canvas.size != (PANO_W, PANO_H):
            # z=3 (2048x1024) -> canonical pipeline dimensions (4096x2048).
            canvas = canvas.resize((PANO_W, PANO_H), Image.Resampling.LANCZOS)
        target.parent.mkdir(parents=True, exist_ok=True)
        canvas.save(tmp_path, "JPEG", quality=JPEG_QUALITY, optimize=True)
        # Verify the temp file fully decodes at canonical dimensions before replace.
        with Image.open(tmp_path) as chk:
            chk.load()
            if chk.format != "JPEG" or chk.size != (PANO_W, PANO_H):
                raise ValueError(f"bad stitched JPEG format={chk.format} size={chk.size}")
        os.replace(tmp_path, target)
        return True, ""
    except Exception as exc:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        return False, f"stitch: {type(exc).__name__}: {str(exc)[:120]}"


def _fetch_sid(
    sid: str,
    *,
    cache_dir: Path,
    tile_z: int,
    rows: int,
    cols: int,
    tile_workers: int,
    timeout: float,
    retries: int,
) -> tuple[bool, str, float]:
    """Fetch + stitch one SID.  Returns (ok, error, elapsed_s)."""
    t0 = time.time()
    if not _SID_RE.match(sid):
        return False, f"invalid sid {sid!r}", time.time() - t0

    target = cache_dir / f"{sid}.jpg"
    tile_tmp_root = TILE_TMP_ROOT
    tile_tmp_root.mkdir(parents=True, exist_ok=True)
    tdir = Path(tempfile.mkdtemp(prefix=f"{sid}_", dir=str(tile_tmp_root)))
    try:
        jobs = [(r, c, tdir / f"{r}_{c}.jpg") for r in range(rows) for c in range(cols)]
        errors: list[str] = []
        if tile_workers <= 1 or len(jobs) <= 1:
            for r, c, dest in jobs:
                ok, err = _fetch_tile(sid, r, c, tile_z, dest, timeout=timeout, retries=retries)
                if not ok:
                    errors.append(err)
        else:
            with ThreadPoolExecutor(max_workers=min(tile_workers, len(jobs))) as ex:
                futs = [
                    ex.submit(_fetch_tile, sid, r, c, tile_z, dest, timeout=timeout, retries=retries)
                    for r, c, dest in jobs
                ]
                for fut in as_completed(futs):
                    try:
                        ok, err = fut.result()
                    except Exception as exc:  # pragma: no cover - defensive
                        ok, err = False, str(exc)[:80]
                    if not ok:
                        errors.append(err)
        if errors:
            return False, f"{len(errors)} tile(s) failed ({errors[0]})", time.time() - t0
        ok, err = _stitch_pano(tdir, target, rows, cols)
        if not ok:
            return False, err, time.time() - t0
        return True, "", time.time() - t0
    except Exception as exc:
        return False, f"unexpected: {type(exc).__name__}: {str(exc)[:120]}", time.time() - t0
    finally:
        shutil.rmtree(tdir, ignore_errors=True)


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description=(
            "Fetch + stitch Baidu Panorama tiles for a single Wave-12 shard, "
            "writing atomic <sid>.jpg files into the shared pano cache."
        ),
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    p.add_argument(
        "--manifest",
        default=DEFAULT_MANIFEST,
        help="path to wave12_shard_manifest.json",
    )
    p.add_argument(
        "--shard",
        required=True,
        help="shard id to process (e.g. W5 / shard_01); only its SID list is loaded",
    )
    p.add_argument(
        "--workers",
        type=int,
        default=6,
        help="concurrent SIDs processed within this shard",
    )
    p.add_argument(
        "--cache-dir",
        default=DEFAULT_CACHE_DIR,
        help="directory for stitched <sid>.jpg panoramas",
    )
    p.add_argument(
        "--limit",
        type=int,
        default=0,
        help="0 = all missing SIDs in shard; >0 = process at most N missing SIDs (dry-run)",
    )
    p.add_argument(
        "--report",
        default=None,
        help=f"JSON report path (default: {DEFAULT_REPORT_TEMPLATE})",
    )
    p.add_argument(
        "--tile-z",
        type=int,
        default=4,
        choices=sorted(Z_GRIDS.keys()),
        help=(
            "Baidu pdata tile zoom. 4 = pipeline parity (4x8x512 -> 4096x2048); "
            "3 = 2x4x512 -> 2048x1024 upscaled to canonical 4096x2048"
        ),
    )
    p.add_argument(
        "--tile-workers",
        type=int,
        default=4,
        help="per-SID concurrent tile downloads (1 = sequential)",
    )
    p.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT,
        help="per-request timeout seconds",
    )
    p.add_argument(
        "--retries",
        type=int,
        default=DEFAULT_RETRIES,
        help="attempts per tile (exponential backoff between attempts)",
    )
    return p


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    t_start = time.time()

    shard_id = str(args.shard)
    manifest_path = Path(args.manifest)
    cache_dir = Path(args.cache_dir)
    report_path = (
        Path(args.report)
        if args.report
        else Path(DEFAULT_REPORT_TEMPLATE.format(shard_id=shard_id))
    )
    workers = max(1, int(args.workers))
    tile_workers = max(1, int(args.tile_workers))
    limit = max(0, int(args.limit))
    tile_z = int(args.tile_z)
    rows, cols = Z_GRIDS[tile_z]
    timeout = max(1.0, float(args.timeout))
    retries = max(1, int(args.retries))

    try:
        sids = load_shard_sids(manifest_path, shard_id)
    except ValueError as exc:
        print(f"[wave12_fetch_shard] ERROR: {exc}", file=sys.stderr, flush=True)
        return 2

    cache_dir.mkdir(parents=True, exist_ok=True)
    already_cached = 0
    pending: list[str] = []
    for sid in sids:
        target = cache_dir / f"{sid}.jpg"
        if _is_valid_cached_pano(target):
            already_cached += 1
        else:
            pending.append(sid)

    total = len(sids)
    if limit > 0:
        to_fetch = pending[:limit]
    else:
        to_fetch = pending

    print(
        f"[wave12_fetch_shard] shard={shard_id} total={total} already_cached={already_cached} "
        f"pending={len(pending)} fetching={len(to_fetch)} (limit={limit}) "
        f"tile_z={tile_z} grid={rows}x{cols}x{TILE_PX} -> {PANO_W}x{PANO_H} JPEG q{JPEG_QUALITY}",
        flush=True,
    )
    print(
        f"[wave12_fetch_shard] workers={workers} tile_workers={tile_workers} "
        f"timeout={timeout}s retries={retries} cache={cache_dir}",
        flush=True,
    )

    fetched_ok = 0
    failed_sids: list[str] = []
    print_lock = threading.Lock()
    done_count = 0

    def _progress(msg: str) -> None:
        with print_lock:
            print(msg, flush=True)

    if to_fetch:
        with ThreadPoolExecutor(max_workers=min(workers, len(to_fetch))) as ex:
            fut_map = {
                ex.submit(
                    _fetch_sid,
                    sid,
                    cache_dir=cache_dir,
                    tile_z=tile_z,
                    rows=rows,
                    cols=cols,
                    tile_workers=tile_workers,
                    timeout=timeout,
                    retries=retries,
                ): sid
                for sid in to_fetch
            }
            try:
                for fut in as_completed(fut_map):
                    sid = fut_map[fut]
                    try:
                        ok, err, dt = fut.result()
                    except Exception as exc:  # pragma: no cover - defensive
                        ok, err, dt = False, f"{type(exc).__name__}: {exc}", 0.0
                    done_count += 1
                    if ok:
                        fetched_ok += 1
                        _progress(
                            f"[{shard_id}] ok {sid} {dt:.1f}s "
                            f"({done_count}/{len(to_fetch)}, ok={fetched_ok}, failed={len(failed_sids)})"
                        )
                    else:
                        failed_sids.append(sid)
                        _progress(
                            f"[{shard_id}] FAIL {sid} {dt:.1f}s: {err} "
                            f"({done_count}/{len(to_fetch)}, ok={fetched_ok}, failed={len(failed_sids)})"
                        )
            except KeyboardInterrupt:
                _progress(f"[{shard_id}] interrupted; cancelling pending fetches…")
                for fut in fut_map:
                    fut.cancel()
                for sid in to_fetch:
                    if sid not in failed_sids and not _is_valid_cached_pano(cache_dir / f"{sid}.jpg"):
                        failed_sids.append(sid)
                ex.shutdown(wait=False, cancel_futures=True)

    elapsed = round(time.time() - t_start, 2)
    report = {
        "shard_id": shard_id,
        "total": total,
        "already_cached": already_cached,
        "fetched_ok": fetched_ok,
        "failed": len(failed_sids),
        "failed_sids": failed_sids,
        "elapsed_s": elapsed,
    }
    try:
        report_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_report = report_path.with_name(f"{report_path.name}.tmp.{os.getpid()}")
        tmp_report.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp_report, report_path)
    except Exception as exc:  # pragma: no cover - defensive
        print(f"[wave12_fetch_shard] WARN: could not write report {report_path}: {exc}", file=sys.stderr, flush=True)

    print(
        f"[wave12_fetch_shard] done shard={shard_id}: total={total} already_cached={already_cached} "
        f"fetched_ok={fetched_ok} failed={len(failed_sids)} elapsed_s={elapsed} report={report_path}",
        flush=True,
    )
    return 0 if not failed_sids else 1


if __name__ == "__main__":
    raise SystemExit(main())
