#!/usr/bin/env python3
"""Fetch real Baidu Streetview ground-truth pinhole perspective photos.

Usage
-----
    .venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py \
        --targets shot_01,shot_02 --slot 01

    .venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py \
        --targets corridor_09 --slot qa16

What it does (per target in targets.json)
-----------------------------------------
1. Converts the target (worldX, worldZ) local-ENU anchor to BD09MC and probes
   Baidu Panorama (`mapsv0.bdimg.com`) with `qt=qsdata` (center probe + a small
   multi-offset ring when needed), merged with the verified read-only station
   index at /tmp/yutai-sv-freshness/latest_yutai_stations.json.
2. ALWAYS inspects `sdata.TimeLine` of every candidate spot and STRICTLY picks
   the sid with the maximum TimeLine / Date (YYYYMM / YYYYMMDD).  On 2021-07
   main corridors the nearest 2021-07 station within ~120 m is preferred over
   a closer 2016 station; 2016-03/04 sole zones (south of 西支河 / 鱼新一路)
   use the nearest station.
3. Reuses verified 4096x2048 `z=4` panos from the read-only
   /tmp/yutai-sv-cache/panos/<sid>.jpg when present; otherwise downloads the
   highest-zoom tile grid (`?qt=pdata&sid=..&pos=r_c&z=4`, 8 cols x 4 rows of
   512 px = 4096x2048 equirect) and falls back z=4 -> z=3 (4x2 = 2048x1024) ->
   z=2 (2x1 = 1024x512) only when the higher zoom errors.  `zoomLevel` and
   `tileGrid` are always logged in stdout and metadata.
   (Empirical Baidu pdata layout: z=2 2x1, z=3 4x2, z=4 8x4, z=5 16x8 tiles
   of 512 px; the 4096x2048 "8x4" equirect is z=4, matching the repo pipeline
   constant TILE_Z=4.)
4. Aligns `MoveDir` to world north using the verified calibration
       bearing = MoveDir - 90 deg + image_yaw   (image_yaw 0 = equirect centre,
       positive = right; bearing 0=N, 90=E, 180=S, 270=W)
   and renders a crisp, un-mirrored 1280x720 pinhole perspective PNG via a
   vectorised Catmull-Rom bicubic remap of the equirect panorama.
5. Writes the PNG + per-target/metadata JSON to
   /tmp/yutai-real-streetview-gt/meta/slot-<slot>.json (and
   meta/target-<targetId>.json).

Thread/process safety: every cache file is per-sid / per-probe and written
atomically (unique tmp name + os.replace); no shared locks.  The repository
and dist/ are NEVER modified; sys.dont_write_bytecode is set so importing
sv_coords does not leave .pyc files in the repo.
"""

from __future__ import annotations

import sys

sys.dont_write_bytecode = True  # never drop __pycache__ into the repo

import argparse
import io
import json
import math
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

REPO = Path("/Users/bytedance/project/bike-around-yutai")
OUT_ROOT = Path("/tmp/yutai-real-streetview-gt")
TARGETS_PATH = OUT_ROOT / "targets.json"
META_DIR = OUT_ROOT / "meta"
CACHE_ROOT = OUT_ROOT / "cache"
QSDATA_CACHE_DIR = CACHE_ROOT / "qsdata"
SDATA_CACHE_DIR = CACHE_ROOT / "sdata"
TILE_CACHE_DIR = CACHE_ROOT / "tiles"
PANO_CACHE_DIR = CACHE_ROOT / "panos"
STATION_INDEX_CACHE = CACHE_ROOT / "station_index.json"

# Read-only verified caches produced by earlier repo audits
FRESH_STATIONS_PATH = Path("/tmp/yutai-sv-freshness/latest_yutai_stations.json")
FRESH_SDATA_DIR = Path("/tmp/yutai-sv-freshness/sdata")
REPO_PANOS_DIR = Path("/tmp/yutai-sv-cache/panos")

sys.path.insert(0, str(REPO / "tools" / "streetview-pipeline"))
import sv_coords as SC  # noqa: E402

HTTP_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Referer": "https://map.baidu.com/",
}
QSDATA_URL = "https://mapsv0.bdimg.com/?qt=qsdata&x={x}&y={y}"
SDATA_URL = "https://mapsv0.bdimg.com/?qt=sdata&sid={sid}"
PDATA_URL = "https://mapsv0.bdimg.com/?qt=pdata&sid={sid}&pos={r}_{c}&z={z}"

# Baidu pdata zoom pyramid (empirically verified): z -> (rows, cols) of 512 px tiles.
ZOOM_GRIDS: dict[int, tuple[int, int]] = {
    5: (8, 16),   # 8192 x 4096
    4: (4, 8),    # 4096 x 2048  <- preferred (8 cols x 4 rows, full 360x180)
    3: (2, 4),    # 2048 x 1024  <- fallback 1
    2: (1, 2),    # 1024 x 512   <- fallback 2
}
PREFERRED_ZOOMS = (4, 3, 2)
TILE_PX = 512
FULL_PANO_SIZE = (4096, 2048)

OUT_W, OUT_H = 1280, 720
NEW_EPOCH_MIN_YM = "202107"  # newest capture anywhere in Yutai is 2021-07

TOPLEVEL_KEYS = (
    "targetId", "outputPath", "sid", "captureDate", "timelineDates",
    "zoomLevel", "stationDistM", "worldX", "worldZ", "yawDeg", "pitchDeg",
    "fovDeg", "moveDir", "width", "height", "freshnessViolation",
)


# --------------------------------------------------------------------------- #
# Small IO helpers (atomic, no shared locks)
# --------------------------------------------------------------------------- #

def atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def atomic_write_json(path: Path, obj: Any) -> None:
    atomic_write_bytes(
        path,
        (json.dumps(obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
    )


def is_jpeg_bytes(data: bytes) -> bool:
    return len(data) > 256 and data[:2] == b"\xff\xd8"


def load_json_file(path: Path) -> Any | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def http_get(url: str, timeout: float = 20.0, tries: int = 3) -> bytes | None:
    """GET with small exponential backoff; returns bytes or None on failure."""
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers=HTTP_HEADERS)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if resp.status == 200:
                    return resp.read()
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return None  # definitive miss (tile/zoom does not exist)
        except Exception:
            pass
        time.sleep(0.3 + 0.45 * attempt)
    return None


# --------------------------------------------------------------------------- #
# Station index (read-only reuse of /tmp/yutai-sv-freshness)
# --------------------------------------------------------------------------- #

_SDAT_JSON = re.compile(r"^\d{8}$")


def sid_date_from_id(sid: str) -> str:
    """Baidu pano sids embed the capture date: prefix(8) + '01' + YYYYMMDD + ..."""
    if len(sid) >= 18 and sid[10:18].isdigit() and _SDAT_JSON.match(sid[10:18]):
        y, m, d = int(sid[10:14]), int(sid[14:16]), int(sid[16:18])
        if 2000 <= y <= 2099 and 1 <= m <= 12 and 1 <= d <= 31:
            return sid[10:18]
    return ""


def _read_cached_sdata_content(sid: str) -> dict[str, Any] | None:
    """Read raw qt=sdata content[0] from the read-only freshness cache only."""
    p = FRESH_SDATA_DIR / f"{sid}.json"
    if not p.exists():
        return None
    j = load_json_file(p)
    if not isinstance(j, dict):
        return None
    c = j.get("content")
    if isinstance(c, list) and c and isinstance(c[0], dict):
        return c[0]
    if isinstance(c, dict):
        return c
    return None


def build_station_index(force: bool = False) -> list[dict[str, Any]]:
    """Compact verified station index: one row per physical spot (latest)."""
    st = FRESH_STATIONS_PATH.stat()
    sig = {"mtime_ns": st.st_mtime_ns, "size": st.st_size, "v": 1}
    if not force:
        cached = load_json_file(STATION_INDEX_CACHE)
        if isinstance(cached, dict) and cached.get("sig") == sig and cached.get("stations"):
            return cached["stations"]

    raw = load_json_file(FRESH_STATIONS_PATH)
    if not isinstance(raw, list):
        raise RuntimeError(f"cannot read station index {FRESH_STATIONS_PATH}")
    rows: list[dict[str, Any]] = []
    for x in raw:
        sid = str(x.get("sid") or "")
        if not sid:
            continue
        s = _read_cached_sdata_content(sid) or {}
        date = str(x.get("latest_date_exact") or x.get("latest_date") or "")
        rows.append({
            "sid": sid,
            "x": float(x.get("local_x")),
            "z": float(x.get("local_z")),
            "bd09mc_x": float(x.get("bd09mc_x") or 0.0),
            "bd09mc_y": float(x.get("bd09mc_y") or 0.0),
            "date": date,
            "ym": date[:6],
            "road": str(s.get("Rname") or x.get("road_name") or ""),
            "moveDir": s.get("MoveDir"),
            "heading": s.get("Heading"),
            "timeline": [t.get("TimeLine") for t in (s.get("TimeLine") or [])],
        })
    atomic_write_json(STATION_INDEX_CACHE, {"sig": sig, "stations": rows})
    return rows


# --------------------------------------------------------------------------- #
# Live qsdata probes (cached on disk per rounded BD09MC query point)
# --------------------------------------------------------------------------- #

def qsdata_probe(mx: float, my: float) -> dict[str, Any] | None:
    """qt=qsdata near BD09MC (metres).  Cached per rounded query coordinate."""
    qx, qy = int(round(mx)), int(round(my))
    cp = QSDATA_CACHE_DIR / f"qs_{qx}_{qy}.json"
    cached = load_json_file(cp)
    if isinstance(cached, dict):
        return cached
    data = http_get(QSDATA_URL.format(x=qx, y=qy), timeout=15.0, tries=2)
    if data is None:
        return None
    try:
        resp = json.loads(data.decode("utf-8", "replace"))
    except Exception:
        return None
    if isinstance(resp, dict) and isinstance(resp.get("content"), dict):
        atomic_write_json(cp, resp)
        return resp
    # Cache negative results too (short-lived? keep simple: do not cache errors)
    return None


# --------------------------------------------------------------------------- #
# sdata / spot resolution with STRICT TimeLine max-date selection
# --------------------------------------------------------------------------- #

def get_sdata_content(sid: str) -> dict[str, Any] | None:
    """Return raw sdata content[0] for sid (freshness cache -> own cache -> HTTP)."""
    c = _read_cached_sdata_content(sid)
    if c is not None:
        return c
    cp = SDATA_CACHE_DIR / f"{sid}.json"
    j = load_json_file(cp)
    if isinstance(j, dict):
        c = j.get("content")
        if isinstance(c, list) and c and isinstance(c[0], dict):
            return c[0]
        if isinstance(c, dict) and c.get("ID") is not None:
            return c
    data = http_get(SDATA_URL.format(sid=urllib.parse.quote(sid)), timeout=15.0, tries=2)
    if data is None:
        return None
    try:
        resp = json.loads(data.decode("utf-8", "replace"))
    except Exception:
        return None
    content = resp.get("content") if isinstance(resp, dict) else None
    if isinstance(content, list) and content and isinstance(content[0], dict):
        atomic_write_json(cp, resp)
        return content[0]
    return None


def _timeline_entries(sid: str, raw: dict[str, Any]) -> list[dict[str, Any]]:
    """Normalise sdata.TimeLine (always include the sid's own capture)."""
    entries: list[dict[str, Any]] = []
    seen: set[str] = set()
    tl = raw.get("TimeLine")
    if isinstance(tl, list):
        for t in tl:
            if not isinstance(t, dict):
                continue
            tid = str(t.get("ID") or "")
            if not tid or tid in seen:
                continue
            seen.add(tid)
            date = str(t.get("Date") or "")
            id_date = sid_date_from_id(tid)
            ym = str(t.get("TimeLine") or id_date[:6] or "")
            if not date and tid == sid:
                date = str(raw.get("Date") or "")
            if not date and id_date:
                date = id_date  # derived from the sid-embedded capture date
            entries.append({
                "id": tid,
                "timeLine": ym,
                "date": date,
                "dateDerivedFromSid": bool(id_date and not t.get("Date")),
                "year": str(t.get("Year") or (ym[:4] if ym else "")),
                "isCurrent": bool(t.get("IsCurrent")),
            })
    if sid not in seen:
        own_date = str(raw.get("Date") or "")
        own_ym = str(raw.get("Time") or own_date[:6] or "")
        entries.append({
            "id": sid,
            "timeLine": own_ym,
            "date": own_date or sid_date_from_id(sid),
            "dateDerivedFromSid": not own_date,
            "year": str(raw.get("Year") or own_ym[:4]),
            "isCurrent": True,
        })
    return entries


def _entry_sort_key(e: dict[str, Any]) -> tuple[str, str, str]:
    ym = e.get("timeLine") or (e.get("date") or "")[:6]
    date = e.get("date") or ""
    return (ym, date, e["id"])


def resolve_spot(requested_sid: str, known_pos: tuple[float, float] | None = None) -> dict[str, Any] | None:
    """Resolve a spot to its STRICT maximum-TimeLine sid and full metadata."""
    raw = get_sdata_content(requested_sid)
    if raw is None and known_pos is not None:
        # qsdata gave us x/y but sdata is unavailable: cannot inspect TimeLine.
        return None
    if raw is None:
        return None

    entries = _timeline_entries(requested_sid, raw)
    entries.sort(key=_entry_sort_key, reverse=True)
    newest = entries[0]
    newest_id = newest["id"]

    eff_raw = raw
    if newest_id != requested_sid:
        alt = get_sdata_content(newest_id)
        if alt is not None:
            eff_raw = alt
    eff_sid = newest_id

    # Position from effective raw (fall back to original raw)
    def _pos_of(r: dict[str, Any]) -> tuple[float, float, float, float]:
        X, Y = r.get("X"), r.get("Y")
        if X is None or Y is None:
            return (float("nan"), float("nan"), float("nan"), float("nan"))
        mx, my = float(X) / 100.0, float(Y) / 100.0
        lx, lz = SC.bd09mc_to_local(mx, my)
        return (lx, lz, mx, my)

    lx, lz, mx, my = _pos_of(eff_raw)
    if math.isnan(lx):
        lx, lz, mx, my = _pos_of(raw)
    if math.isnan(lx) and known_pos is not None:
        lx, lz = known_pos

    capture_date = str(eff_raw.get("Date") or newest.get("date") or "")
    cap_ym = capture_date[:6] or newest.get("timeLine") or ""
    if not capture_date and cap_ym:
        capture_date = str(newest.get("date") or "")
    move_dir_raw = eff_raw.get("MoveDir")
    if move_dir_raw is None:
        move_dir_raw = eff_raw.get("Heading")
    heading_raw = eff_raw.get("Heading")
    if heading_raw is None:
        heading_raw = move_dir_raw

    timeline_dates: list[str] = []
    for e in entries:
        ym = str(e.get("timeLine") or "")
        if ym and ym not in timeline_dates:
            timeline_dates.append(ym)

    max_ym = str(newest.get("timeLine") or (newest.get("date") or "")[:6] or "")
    freshness_violation = not (
        eff_sid == newest_id
        and (not max_ym or cap_ym >= max_ym)
    )

    return {
        "effSid": eff_sid,
        "requestedSid": requested_sid,
        "chainSids": [requested_sid] + ([newest_id] if newest_id != requested_sid else []),
        "x": float(lx),
        "z": float(lz),
        "bd09mcX": float(mx),
        "bd09mcY": float(my),
        "captureDate": capture_date,
        "captureYM": cap_ym,
        "road": str(eff_raw.get("Rname") or ""),
        "moveDir": float(move_dir_raw) if move_dir_raw is not None else 0.0,
        "heading": float(heading_raw) if heading_raw is not None else 0.0,
        "deviceHeight": float(eff_raw.get("DeviceHeight") or 2.32),
        "pitch": float(eff_raw.get("Pitch") or 0.0),
        "roll": float(eff_raw.get("Roll") or 0.0),
        "timelineEntries": entries,
        "timelineDates": timeline_dates,
        "timelineMaxId": newest_id,
        "timelineMaxYM": max_ym,
        "timelineMaxDate": str(newest.get("date") or ""),
        "freshnessViolation": bool(freshness_violation),
    }


# --------------------------------------------------------------------------- #
# Candidate discovery + selection
# --------------------------------------------------------------------------- #

def discover_spot_sids(
    target: dict[str, Any],
    index: list[dict[str, Any]],
    max_radius: float,
    ring_threshold: float = 35.0,
) -> tuple[list[str], dict[str, Any]]:
    """Find candidate station sids near the target anchor.

    Returns (ordered unique sids, probe_log).
    Sources: cached verified station index within max_radius + live qsdata
    probes (center, plus a 50 m / 100 m ring when the center hit is far).
    """
    ax, az = float(target["worldX"]), float(target["worldZ"])
    amx, amy = SC.local_to_bd09mc(ax, az)

    cands: list[tuple[float, str, str]] = []  # (dist, sid, source)
    seen: set[str] = set()
    for row in index:
        d = math.hypot(row["x"] - ax, row["z"] - az)
        if d <= max_radius:
            sid = row["sid"]
            if sid not in seen:
                seen.add(sid)
                cands.append((d, sid, "index"))

    probe_log: dict[str, Any] = {
        "anchorBd09mc": [round(amx, 2), round(amy, 2)],
        "centerProbe": None,
        "ringProbes": 0,
        "qsdataSids": [],
    }

    def _qs_add(mx: float, my: float) -> tuple[float, str] | None:
        resp = qsdata_probe(mx, my)
        if not resp:
            return None
        c = resp.get("content")
        if not isinstance(c, dict):
            return None
        sid = str(c.get("id") or "")
        if not sid:
            return None
        try:
            qx, qy = float(c.get("x")) / 100.0, float(c.get("y")) / 100.0
            lx, lz = SC.bd09mc_to_local(qx, qy)
        except Exception:
            return None
        d = math.hypot(lx - ax, lz - az)
        return (d, sid)

    center = _qs_add(amx, amy)
    if center:
        d, sid = center
        probe_log["centerProbe"] = {
            "sid": sid, "distM": round(d, 2), "road": "",
        }
        probe_log["qsdataSids"].append(sid)
        if sid not in seen:
            seen.add(sid)
            cands.append((d, sid, "qsdata_center"))
    else:
        probe_log["centerProbe"] = None

    # Multi-offset ring probes only when the best known station is far.
    best_known = min((c[0] for c in cands), default=float("inf"))
    if best_known > ring_threshold:
        for radius in (50.0, 100.0):
            for k in range(8):
                bearing = math.radians(k * 45.0)
                dx = radius * math.sin(bearing)
                dz = -radius * math.cos(bearing)
                px, pz = ax + dx, az + dz
                pmx, pmy = SC.local_to_bd09mc(px, pz)
                res = _qs_add(pmx, pmy)
                probe_log["ringProbes"] += 1
                if not res:
                    continue
                d, sid = res
                if d <= max_radius + 1e-6 and sid not in seen:
                    seen.add(sid)
                    cands.append((d, sid, f"qsdata_ring{int(radius)}"))
                    probe_log["qsdataSids"].append(sid)

    cands.sort(key=lambda t: t[0])
    probe_log["qsdataSids"] = sorted(set(probe_log["qsdataSids"]))
    return [sid for _, sid, _ in cands], probe_log


def select_spot(
    target: dict[str, Any],
    index: list[dict[str, Any]],
    max_radius: float = 160.0,
    prefer2021_radius: float = 120.0,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Resolve candidates and pick the station for this target."""
    ax, az = float(target["worldX"]), float(target["worldZ"])
    sids, probe_log = discover_spot_sids(target, index, max_radius=max_radius)

    spots: dict[str, dict[str, Any]] = {}
    for sid in sids:
        sp = resolve_spot(sid)
        if sp is None:
            continue
        sp["distM"] = math.hypot(sp["x"] - ax, sp["z"] - az)
        spots[sp["effSid"]] = sp  # dedupe by effective (max-TimeLine) sid

    if not spots:
        raise RuntimeError(f"no Baidu streetview station found within {max_radius} m")

    # If the multi-offset probes found a closer spot that wasn't resolvable
    # from the index, re-check by distance ordering (already merged above).
    ordered = sorted(
        spots.values(),
        key=lambda s: (s["distM"], -int((s["captureDate"] or "0")[:8] or "0")),
    )
    expected = str(target.get("expectedEpoch") or "")
    want_new = expected.startswith("2021")

    chosen: dict[str, Any] | None = None
    policy = ""
    epoch_fallback = False
    if want_new:
        fresh120 = [
            s for s in ordered
            if s["captureDate"][:6] >= NEW_EPOCH_MIN_YM and s["distM"] <= prefer2021_radius
        ]
        fresh_any = [
            s for s in ordered
            if s["captureDate"][:6] >= NEW_EPOCH_MIN_YM and s["distM"] <= max_radius
        ]
        if fresh120:
            chosen = fresh120[0]
            policy = "nearest_2021_within_120m"
        elif fresh_any:
            chosen = fresh_any[0]
            policy = "nearest_2021_within_max_radius"
        else:
            chosen = ordered[0]
            policy = "nearest_any_epoch_fallback"
            epoch_fallback = True
    else:
        chosen = ordered[0]
        policy = "nearest_any_epoch_2016_sole_zone"

    assert chosen is not None
    chosen["epochPolicy"] = policy
    chosen["epochFallback"] = epoch_fallback
    chosen["candidateCount"] = len(ordered)
    chosen["candidatesSummary"] = [
        {
            "sid": s["effSid"],
            "distM": round(s["distM"], 2),
            "captureDate": s["captureDate"],
            "road": s["road"],
        }
        for s in ordered[:8]
    ]
    return chosen, probe_log


# --------------------------------------------------------------------------- #
# Panorama acquisition: read-only repo cache -> z=4 -> z=3 -> z=2 tiles
# --------------------------------------------------------------------------- #

def _valid_image(path: Path, size: tuple[int, int] | None = None) -> bool:
    if not path.exists() or path.stat().st_size < 1024:
        return False
    try:
        with Image.open(path) as im:
            im.verify()
        if size is not None:
            with Image.open(path) as im:
                return im.size == size
        return True
    except Exception:
        return False


def _tile_path(sid: str, z: int, r: int, c: int) -> Path:
    return TILE_CACHE_DIR / sid / f"z{z}" / f"{r}_{c}.jpg"


def _fetch_tile(sid: str, z: int, r: int, c: int, attempts: int = 3) -> bool:
    dest = _tile_path(sid, z, r, c)
    if dest.exists() and dest.stat().st_size > 256:
        try:
            if dest.read_bytes()[:2] == b"\xff\xd8":
                return True
        except Exception:
            pass
    url = PDATA_URL.format(sid=sid, r=r, c=c, z=z)
    for attempt in range(attempts):
        data = http_get(url, timeout=20.0, tries=1)
        if data is not None and is_jpeg_bytes(data):
            atomic_write_bytes(dest, data)
            return True
        if attempt + 1 < attempts:
            time.sleep(0.25 + 0.4 * attempt)
    return False


def _download_grid(sid: str, z: int, rows: int, cols: int, workers: int) -> bool:
    # Probe tile 0_0 first so a missing zoom level fails fast.
    if not _fetch_tile(sid, z, 0, 0):
        return False
    todo = [
        (r, c) for r in range(rows) for c in range(cols) if not (r == 0 and c == 0)
    ]
    ok = True
    if todo:
        with ThreadPoolExecutor(max_workers=max(1, workers)) as ex:
            futs = {ex.submit(_fetch_tile, sid, z, r, c): (r, c) for r, c in todo}
            for fut in as_completed(futs):
                if not fut.result():
                    ok = False
    return ok


def _stitch_grid(sid: str, z: int, rows: int, cols: int) -> Path:
    out = PANO_CACHE_DIR / f"{sid}_z{z}.jpg"
    canvas = Image.new("RGB", (cols * TILE_PX, rows * TILE_PX))
    for r in range(rows):
        for c in range(cols):
            tp = _tile_path(sid, z, r, c)
            tile = Image.open(tp).convert("RGB")
            if tile.size != (TILE_PX, TILE_PX):
                tile = tile.resize((TILE_PX, TILE_PX), Image.LANCZOS)
            canvas.paste(tile, (c * TILE_PX, r * TILE_PX))
    buf = io.BytesIO()
    canvas.save(buf, "JPEG", quality=92, optimize=True)
    atomic_write_bytes(out, buf.getvalue())
    return out


def ensure_pano(sid: str, workers: int = 8) -> dict[str, Any]:
    """Return a stitched equirect pano for sid, preferring highest zoom."""
    # 1) verified read-only repo cache (z=4, 4096x2048)
    rp = REPO_PANOS_DIR / f"{sid}.jpg"
    if _valid_image(rp, FULL_PANO_SIZE):
        return {
            "path": rp, "zoomLevel": 4, "tileGrid": "8x4",
            "width": FULL_PANO_SIZE[0], "height": FULL_PANO_SIZE[1],
            "source": "repo_cache_z4", "fallback": False,
        }
    # 2) own stitched caches
    for z in PREFERRED_ZOOMS:
        rows, cols = ZOOM_GRIDS[z]
        cp = PANO_CACHE_DIR / f"{sid}_z{z}.jpg"
        if _valid_image(cp):
            with Image.open(cp) as im:
                w, h = im.size
            return {
                "path": cp, "zoomLevel": z, "tileGrid": f"{cols}x{rows}",
                "width": w, "height": h,
                "source": f"own_cache_z{z}", "fallback": z != PREFERRED_ZOOMS[0],
            }
    # 3) download highest zoom that succeeds
    for zi, z in enumerate(PREFERRED_ZOOMS):
        rows, cols = ZOOM_GRIDS[z]
        t0 = time.time()
        ok = _download_grid(sid, z, rows, cols, workers=workers)
        if ok:
            p = _stitch_grid(sid, z, rows, cols)
            with Image.open(p) as im:
                w, h = im.size
            print(
                f"[pano] {sid}: zoomLevel=z{z} tileGrid={cols}x{rows} "
                f"size={w}x{h} source=downloaded ({time.time() - t0:.1f}s)"
                + ("" if zi == 0 else f" [fallback from z{PREFERRED_ZOOMS[0]}]"),
                flush=True,
            )
            return {
                "path": p, "zoomLevel": z, "tileGrid": f"{cols}x{rows}",
                "width": w, "height": h,
                "source": f"downloaded_z{z}", "fallback": zi != 0,
            }
        print(
            f"[warn] pano {sid}: zoomLevel=z{z} unavailable/failed "
            f"({cols}x{rows} tiles) -> trying lower zoom",
            flush=True,
        )
    raise RuntimeError(f"all Baidu pano zoom levels failed for sid {sid}")


# --------------------------------------------------------------------------- #
# Equirect -> pinhole perspective projection (un-mirrored, MoveDir-aligned)
# --------------------------------------------------------------------------- #

def _catmull_rom_weights(t: np.ndarray):
    t2 = t * t
    t3 = t2 * t
    return (
        -0.5 * t3 + t2 - 0.5 * t,
        1.5 * t3 - 2.5 * t2 + 1.0,
        -1.5 * t3 + 2.0 * t2 + 0.5 * t,
        0.5 * t3 - 0.5 * t2,
    )


def sample_equirect_bicubic(pano: np.ndarray, u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """Catmull-Rom bicubic sample of an equirect image (u wraps, v clamps)."""
    h_img, w_img = pano.shape[:2]
    u = np.mod(u, w_img)
    v = np.clip(v, 0.0, h_img - 1.001)
    x0 = np.floor(u).astype(np.int32)
    y0 = np.floor(v).astype(np.int32)
    fx = (u - x0).astype(np.float32)
    fy = (v - y0).astype(np.float32)
    wx = _catmull_rom_weights(fx)
    wy = _catmull_rom_weights(fy)
    xs = [(x0 + i - 1) % w_img for i in range(4)]
    out = np.zeros(u.shape + (3,), dtype=np.float32)
    for j in range(4):
        y = np.clip(y0 + j - 1, 0, h_img - 1)
        row = np.zeros(u.shape + (3,), dtype=np.float32)
        for i in range(4):
            row += pano[y, xs[i]] * wx[i][..., None]
        out += row * wy[j][..., None]
    return np.clip(out, 0.0, 255.0)


def render_perspective(
    pano_path: Path,
    yaw_deg: float,
    pitch_deg: float,
    fov_deg: float,
    move_dir: float,
    out_w: int = OUT_W,
    out_h: int = OUT_H,
) -> tuple[Image.Image, dict[str, Any]]:
    """Render an un-mirrored pinhole perspective image from a Baidu equirect.

    * yaw_deg: app/Three.js yaw (0 = north/-Z, -90 = east/+X, +90 = west/-X)
    * pitch_deg: + = up
    * fov_deg: vertical FOV
    * move_dir: station MoveDir / Heading (Baidu compass deg, 0=N, 90=E)
    Calibration (verified): bearing = MoveDir - 90 + image_yaw, image_yaw 0 =
    equirect centre, + = right; v = (0.5 - elevation/180) * H.
    """
    img = Image.open(pano_path).convert("RGB")
    W, H = img.size
    pano = np.asarray(img, dtype=np.float32)

    # Camera basis in local ENU (x east, y up, z south).
    yaw = math.radians(yaw_deg)
    pitch = math.radians(pitch_deg)
    fh = np.array([-math.sin(yaw), 0.0, -math.cos(yaw)], dtype=np.float64)
    fwd = np.array(
        [math.cos(pitch) * fh[0], math.sin(pitch), math.cos(pitch) * fh[2]],
        dtype=np.float64,
    )
    up_world = np.array([0.0, 1.0, 0.0], dtype=np.float64)
    right = np.cross(fwd, up_world)
    right /= np.linalg.norm(right)
    up_cam = np.cross(right, fwd)

    tan_half = math.tan(math.radians(fov_deg) / 2.0)
    # x: ((px - W/2)/(W/2)) * (W/H) * tan(fov/2) == ((px - W/2)/(H/2)) * tan(fov/2)
    xs = ((np.arange(out_w, dtype=np.float64) + 0.5 - out_w / 2.0) / (out_h / 2.0)) * tan_half
    ys = -((np.arange(out_h, dtype=np.float64) + 0.5 - out_h / 2.0) / (out_h / 2.0)) * tan_half
    X, Y = np.meshgrid(xs, ys)
    D = (
        fwd[None, None, :]
        + X[..., None] * right[None, None, :]
        + Y[..., None] * up_cam[None, None, :]
    )
    D /= np.linalg.norm(D, axis=-1, keepdims=True)
    dx, dy, dz = D[..., 0], D[..., 1], D[..., 2]

    bearing = np.degrees(np.arctan2(dx, -dz))          # 0=N, 90=E
    elev = np.degrees(np.arcsin(np.clip(dy, -1.0, 1.0)))
    image_yaw = bearing - (move_dir - 90.0)
    uu = (0.5 + image_yaw / 360.0) * W
    vv = (0.5 - elev / 180.0) * H

    rgb = sample_equirect_bicubic(pano, uu.astype(np.float32), vv.astype(np.float32))
    out_img = Image.fromarray(np.clip(rgb + 0.5, 0, 255).astype(np.uint8), "RGB")

    arr = np.asarray(out_img, dtype=np.float32)
    lum = 0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]
    stats = {
        "meanLum": round(float(lum.mean()), 2),
        "nonBlackFrac": round(float((lum > 8.0).mean()), 4),
        "nonWhiteFrac": round(float((lum < 248.0).mean()), 4),
        "panoSize": [W, H],
    }
    return out_img, stats


# --------------------------------------------------------------------------- #
# Per-target pipeline
# --------------------------------------------------------------------------- #

def process_target(
    target: dict[str, Any],
    index: list[dict[str, Any]],
    max_radius: float,
    prefer2021_radius: float,
    workers: int,
) -> dict[str, Any]:
    tid = target["targetId"]
    world_x = float(target["worldX"])
    world_z = float(target["worldZ"])
    yaw_deg = float(target["yawDeg"])
    pitch_deg = float(target["pitchDeg"])
    fov_deg = float(target["fovDeg"])
    out_path = Path(target["outputPath"])

    spot, probe_log = select_spot(
        target, index, max_radius=max_radius, prefer2021_radius=prefer2021_radius
    )
    sid = spot["effSid"]
    pano = ensure_pano(sid, workers=workers)

    move_dir = spot["moveDir"]
    out_img, render_stats = render_perspective(
        pano["path"], yaw_deg, pitch_deg, fov_deg, move_dir,
        out_w=int(target.get("width") or OUT_W),
        out_h=int(target.get("height") or OUT_H),
    )
    buf = io.BytesIO()
    out_img.save(buf, "PNG", optimize=True)
    atomic_write_bytes(out_path, buf.getvalue())

    result: dict[str, Any] = {
        "targetId": tid,
        "category": target.get("category"),
        "corridorName": target.get("corridorName"),
        "title": target.get("title"),
        "expectedEpoch": target.get("expectedEpoch"),
        "cameraType": target.get("cameraType"),
        "auditShotPng": target.get("auditShotPng") or target.get("nearestAuditShotPng"),
        "outputPath": str(out_path),
        "width": out_img.size[0],
        "height": out_img.size[1],
        # --- requested pose ---
        "worldX": world_x,
        "worldZ": world_z,
        "yawDeg": yaw_deg,
        "pitchDeg": pitch_deg,
        "fovDeg": fov_deg,
        # --- station / capture ---
        "sid": sid,
        "captureDate": spot["captureDate"],
        "timelineDates": spot["timelineDates"],
        "timelineEntries": spot["timelineEntries"],
        "timelineMaxId": spot["timelineMaxId"],
        "timelineMaxYM": spot["timelineMaxYM"],
        "timelineMaxDate": spot["timelineMaxDate"],
        "freshnessViolation": bool(spot["freshnessViolation"]),
        "moveDir": round(float(move_dir), 3),
        "heading": round(float(spot["heading"]), 3),
        "stationRoadName": spot["road"],
        "stationDistM": round(float(spot["distM"]), 2),
        "stationWorldX": round(float(spot["x"]), 2),
        "stationWorldZ": round(float(spot["z"]), 2),
        "stationBd09mc": [round(spot["bd09mcX"], 2), round(spot["bd09mcY"], 2)],
        "stationDeviceHeightM": round(float(spot["deviceHeight"]), 2),
        "stationPitchDeg": round(float(spot["pitch"]), 2),
        "stationRollDeg": round(float(spot["roll"]), 2),
        "requestedSid": spot["requestedSid"],
        "epochPolicy": spot["epochPolicy"],
        "epochFallback": bool(spot["epochFallback"]),
        "candidateCount": spot["candidateCount"],
        "candidates": spot["candidatesSummary"],
        # --- pano / zoom ---
        "zoomLevel": pano["zoomLevel"],
        "tileGrid": pano["tileGrid"],
        "panoSize": [pano["width"], pano["height"]],
        "panoSource": pano["source"],
        "zoomFallback": bool(pano["fallback"]),
        "panoPath": str(pano["path"]),
        # --- probes / diagnostics ---
        "probeLog": probe_log,
        "renderStats": render_stats,
    }
    # per-target meta file
    atomic_write_json(META_DIR / f"target-{tid}.json", result)

    print(
        f"[gt] {tid} -> {out_path} | sid={sid} date={result['captureDate']} "
        f"timeline={result['timelineDates']} zoom=z{result['zoomLevel']}({result['tileGrid']}) "
        f"size={result['width']}x{result['height']} stationDist={result['stationDistM']}m "
        f"moveDir={result['moveDir']} policy={result['epochPolicy']} "
        f"freshViolation={result['freshnessViolation']} "
        f"lum={render_stats['meanLum']} nonBlack={render_stats['nonBlackFrac']}",
        flush=True,
    )
    return result


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--targets", required=True,
                    help="comma-separated target ids, or 'all'")
    ap.add_argument("--slot", default="default", help="slot name for meta/slot-<slot>.json")
    ap.add_argument("--targets-file", default=str(TARGETS_PATH))
    ap.add_argument("--max-radius", type=float, default=160.0,
                    help="max station search radius (m), default 160")
    ap.add_argument("--prefer2021-radius", type=float, default=120.0,
                    help="prefer 2021-07 station within this radius (m), default 120")
    ap.add_argument("--workers", type=int, default=8, help="tile download threads")
    args = ap.parse_args(argv)

    doc = load_json_file(Path(args.targets_file))
    if not isinstance(doc, dict) or not isinstance(doc.get("targets"), list):
        print(f"[error] cannot read targets file {args.targets_file}", file=sys.stderr)
        return 2
    all_targets = {t["targetId"]: t for t in doc["targets"]}
    if args.targets.strip().lower() == "all":
        ids = list(all_targets.keys())
    else:
        ids = [s.strip() for s in args.targets.split(",") if s.strip()]
    missing = [i for i in ids if i not in all_targets]
    if missing:
        print(f"[error] unknown target ids: {missing}", file=sys.stderr)
        return 2

    index = build_station_index()
    results: list[dict[str, Any]] = []
    failed: list[dict[str, str]] = []
    for tid in ids:
        try:
            results.append(process_target(
                all_targets[tid], index,
                max_radius=args.max_radius,
                prefer2021_radius=args.prefer2021_radius,
                workers=args.workers,
            ))
        except Exception as exc:  # continue with remaining targets
            print(f"[error] {tid}: {exc}", file=sys.stderr, flush=True)
            failed.append({"targetId": tid, "error": str(exc)})

    slot_doc: dict[str, Any] = {
        "schema": "yutai-real-streetview-gt-slot/v1",
        "slot": args.slot,
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "count": len(results),
        "results": results,
        "failed": failed,
    }
    if len(results) == 1:
        # convenience: mirror single-target fields at the top level
        for k in TOPLEVEL_KEYS:
            if k in results[0]:
                slot_doc[k] = results[0][k]
    atomic_write_json(META_DIR / f"slot-{args.slot}.json", slot_doc)
    print(
        f"[slot {args.slot}] wrote {META_DIR / f'slot-{args.slot}.json'} "
        f"({len(results)} ok, {len(failed)} failed)",
        flush=True,
    )
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
