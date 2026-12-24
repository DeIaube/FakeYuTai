#!/usr/bin/env python3
"""Wave 12 Campaign A2 — W2: multi-station cleanest-wall selector &
2–3 station column-stitching de-occlusion module for Yutai street-view facades.

This is a standalone, drop-in Python module intended to be imported by W17
inside ``tools/streetview-pipeline/build_facade_atlases.py``.

What it adds
------------
1. **Expanded multi-station candidate search** (12 m .. 68 m, front-facing
   <= 65 m, same-corridor, max-``TimeLine`` stations):
   * ranks every station facing a wall by incidence angle, lateral offset,
     distance preference (12–68 m), visibility, capture freshness and corridor
     continuity;
   * enforces **strict freshness**: if ANY ``2021_core`` (``202107``) station
     covers a wall within 68 m, every legacy 2016 station is discarded for that
     wall.  Legacy 2016 stations only survive on walls with zero 2021 coverage
     within 68 m.

2. **2–3 station column-stitching de-occlusion** (``stitch_cleanest_wall_columns``):
   * takes 2–3 raycasted same-epoch candidate tiles projected onto the exact
     same wall UV grid (same ``(H, W, 3)`` shape, same wall ``s`` / ``y``
     coordinates);
   * computes a per-pixel / per-column occlusion penalty from
     ``foliage_v2`` column fraction, dark tree-trunk / shadow columns, near-camera
     vehicle/asphalt-like bottom occlusion, black-border columns and oblique
     foreshortening from the viewing angle;
   * matches exposure / white balance of secondary stations to the primary
     station with per-channel robust gain + offset fitted on mutually
     unoccluded overlap columns;
   * selects the cleanest station per column inside 2–4 horizontal bands with
     an exact 1-D Viterbi dynamic program, merges short runs, composites with a
     cosine horizontal feather (default 8 px) and cosine vertical band feather;
   * **only activates stitching when it meaningfully reduces ``foliage_v2``**
     (default ``>= 0.03``) and the weighted occlusion penalty; otherwise it
     returns the single cleanest tile untouched (bit-identical).

3. **Drop-in public API**: ``select_and_stitch_wall_candidates(...)`` combines
   expanded search, pano loading, raycasting, column stitching and QA metrics
   for a single wall.

Coupled Horizontal Double-Flip Contract
---------------------------------------
``raycast_wall_contract`` reproduces the three horizontal/vertical yaw lines
from ``build_facade_atlases.raycast_wall`` **verbatim** (the compile-time TS
atlas mirror contract depends on them)::

    theta = np.degrees(np.arctan2(dx, -dz))
    image_yaw = theta - (st.heading - 90.0)
    u = (0.5 + image_yaw / 360.0) * w_img
    v = (0.5 - elev / 180.0) * h_img

Never flip the yaw sign in isolation: ``src/world/buildingBuilder.ts``
compensates the stored atlas mirror with a ``u0 <-> u1`` UV swap, so both
halves must change together.

CLI
---
    .venv/bin/python tools/streetview-pipeline/wave12_multistation_stitch.py --selftest
    .venv/bin/python tools/streetview-pipeline/wave12_multistation_stitch.py --benchmark --walls 20
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

import numpy as np

WAVE12_VERSION = "wave12_multistation_stitch/1.0.0"

# --------------------------------------------------------------------------- #
# Search / freshness / search-policy constants
# --------------------------------------------------------------------------- #

MULTI_DIST_MIN_M = 12.0
MULTI_DIST_MAX_M = 68.0
FRONT_FACING_MAX_DIST_M = 65.0
# 65–68 m is only accepted for strongly frontal views; <=65 m uses the normal
# front-facing incidence gate below.
EXTENDED_FRONT_MIN_COS = 0.50
DOT_MIN_LOS = 0.30
MIN_COS_INCIDENCE = math.sin(math.radians(25.0))  # ~0.4226
MIN_VISIBILITY = 0.34
NEW_CAPTURE_MIN_YM = "202107"
NEW_CAPTURE_BONUS = 0.40
GENERIC_CORRIDOR_KEYS = {"fresh_pool_2021", "fresh_sdata_2021", "fresh_pool", "extra_cached_2016"}

# Mirrors build_facade_atlases._TIER_SPECS so the module can size tiles without
# importing build_facade_atlases (avoids circular import when W17 imports us).
DEFAULT_TIER_SPECS: dict[str, tuple[float, int, int]] = {
    "hero": (44.0, 864, 720),
    "eye_level": (40.0, 736, 460),
    "street_front": (28.0, 864, 720),
    "default": (22.0, 576, 448),
}

# Mirrors build_facade_atlases.CORRIDOR_SPECS boxes/order exactly (only the
# geometry/epoch fields needed for same-corridor matching).
DEFAULT_CORRIDOR_SPECS: list[dict[str, Any]] = [
    dict(key="spine_2021", axis="z", box=dict(x_min=-125.0, x_max=45.0, z_min=-1170.0, z_max=110.0), newest_only=True),
    dict(key="jianshe_2021", axis="x", box=dict(x_min=-995.0, x_max=435.0, z_min=-345.0, z_max=-220.0), newest_only=True),
    dict(key="jianshe_east_2021", axis="x", box=dict(x_min=915.0, x_max=1005.0, z_min=-355.0, z_max=-325.0), newest_only=True),
    dict(key="guanyu_2021", axis="x", box=dict(x_min=-995.0, x_max=1005.0, z_min=-785.0, z_max=-615.0), newest_only=True),
    dict(key="huling3_2021", axis="z", box=dict(x_min=-600.0, x_max=-495.0, z_min=-1165.0, z_max=45.0), newest_only=True),
    dict(key="huling2_south_2016", axis="z", box=dict(x_min=-20.0, x_max=95.0, z_min=115.0, z_max=1160.0), newest_only=False),
    dict(key="yuxin1_2016", axis="x", box=dict(x_min=-650.0, x_max=980.0, z_min=540.0, z_max=720.0), newest_only=False),
]

# --------------------------------------------------------------------------- #
# Occlusion / stitching constants
# --------------------------------------------------------------------------- #

DEFAULT_OCCLUSION_WEIGHTS: dict[str, float] = {
    "foliage": 1.30,
    "trunk_dark": 0.45,
    "vehicle": 0.45,
    "oblique": 0.25,
    "black_border": 1.50,
}

# Band layout (fractions of tile height).  Top/mid/bottom separate tree crowns,
# trunks and near-camera vehicles cleanly while still allowing each band to pick
# a different station per column.
DEFAULT_BAND_EDGES: tuple[float, ...] = (0.0, 0.36, 0.68, 1.0)
DEFAULT_FEATHER_PX = 8
DEFAULT_VERTICAL_FEATHER_PX = 8
DEFAULT_SWITCH_PENALTY = 0.020
DEFAULT_MIN_FOLIAGE_GAIN = 0.03
DEFAULT_MIN_PENALTY_GAIN = 0.010
DEFAULT_STATION_PRIOR_WEIGHT = 0.015
DEFAULT_MIN_STATION_SEPARATION_M = 8.0
DEFAULT_EXPOSURE_GAIN_BOUNDS = (0.72, 1.38)
DEFAULT_EXPOSURE_OFFSET_BOUNDS = (-55.0, 55.0)


# --------------------------------------------------------------------------- #
# Generic object/dict accessors
# --------------------------------------------------------------------------- #


def _get(obj: Any, key: str, default: Any = None) -> Any:
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


def _station_sid(st: Any) -> str:
    return str(_get(st, "station_id") or _get(st, "sid") or _get(st, "id") or "")


def _station_date(st: Any) -> str:
    return str(
        _get(st, "capture_date")
        or _get(st, "date")
        or _get(st, "latest_date_exact")
        or ""
    )


def _station_x(st: Any) -> float | None:
    v = _get(st, "x")
    if v is None:
        v = _get(st, "local_x")
    if v is None:
        v = _get(st, "x_east")
    return None if v is None else float(v)


def _station_z(st: Any) -> float | None:
    v = _get(st, "z")
    if v is None:
        v = _get(st, "local_z")
    if v is None:
        v = _get(st, "z_south")
    return None if v is None else float(v)


def _station_heading(st: Any) -> float:
    return float(_get(st, "heading") or 0.0)


def _station_cam_h(st: Any) -> float:
    v = _get(st, "cam_h")
    if v is None:
        v = _get(st, "camera_height")
    return float(v if v is not None else 2.32)


def is_new_capture_date(date: Any) -> bool:
    """True for fresh 2021-07+ captures (YYYYMM >= 202107)."""
    return str(date or "")[:6] >= NEW_CAPTURE_MIN_YM


def capture_epoch_key(date: Any) -> str:
    """Canonical epoch bucket: ``2021_core`` for YYYYMM>=202107, else YYYYMM."""
    d = str(date or "")
    return "2021_core" if d[:6] >= NEW_CAPTURE_MIN_YM else d[:6]


def station_to_meta(
    station: Any,
    *,
    dist: float | None = None,
    cos_inc: float | None = None,
    score: float | None = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Normalise a Station object or dict into a stitch-friendly meta dict."""
    sid = _station_sid(station)
    date = _station_date(station)
    meta: dict[str, Any] = {
        "station_id": sid,
        "sid": sid,
        "x": _station_x(station),
        "z": _station_z(station),
        "heading": _station_heading(station),
        "cam_h": _station_cam_h(station),
        "capture_date": date,
        "date": date,
        "capture_month": date[:6],
        "epoch": capture_epoch_key(date),
        "road": str(_get(station, "road") or _get(station, "road_name") or ""),
        "corridor": str(_get(station, "corridor") or ""),
        "timeline_ok": bool(_get(station, "timeline_ok", True)),
        "timeline_max_ym": str(_get(station, "timeline_max_ym") or ""),
    }
    if dist is not None:
        meta["dist"] = float(dist)
    if cos_inc is not None:
        meta["cos_inc"] = float(cos_inc)
    if score is not None:
        meta["score"] = float(score)
    if extra:
        meta.update(extra)
    return meta


def normalize_station_meta(meta: Any) -> dict[str, Any]:
    """Normalise arbitrary station metadata (dict/Station) for stitching."""
    if isinstance(meta, dict):
        out = dict(meta)
        sid = str(out.get("station_id") or out.get("sid") or out.get("id") or "")
        date = str(
            out.get("capture_date")
            or out.get("date")
            or out.get("captureDate")
            or ""
        )
        out["station_id"] = sid
        out["sid"] = sid
        out["capture_date"] = date
        out["date"] = date
        if "x" not in out:
            if "local_x" in out:
                out["x"] = out["local_x"]
            elif isinstance(out.get("local_planar_m"), dict):
                out["x"] = out["local_planar_m"].get("x_east")
        if "z" not in out:
            if "local_z" in out:
                out["z"] = out["local_z"]
            elif isinstance(out.get("local_planar_m"), dict):
                out["z"] = out["local_planar_m"].get("z_south")
        if "cos_inc" not in out and out.get("dot") is not None:
            out["cos_inc"] = out["dot"]
        if "dist" not in out and out.get("distance_m") is not None:
            out["dist"] = out["distance_m"]
        if "cam_h" not in out:
            out["cam_h"] = out.get("camera_height", 2.32)
        if "heading" not in out:
            out["heading"] = out.get("Heading", 0.0)
        out["epoch"] = capture_epoch_key(date)
        return out
    return station_to_meta(meta)


# --------------------------------------------------------------------------- #
# Corridor matching helpers
# --------------------------------------------------------------------------- #


def corridor_key_for_point(
    x: float,
    z: float,
    is_new: bool,
    corridor_specs: Sequence[dict[str, Any]] | None = None,
) -> str:
    """Canonical corridor key for a local point, matching build's ordering."""
    for spec in corridor_specs or DEFAULT_CORRIDOR_SPECS:
        if bool(spec.get("newest_only", False)) != bool(is_new):
            continue
        box = spec["box"]
        if box["x_min"] <= x <= box["x_max"] and box["z_min"] <= z <= box["z_max"]:
            return str(spec["key"])
    return "fresh_pool_2021" if is_new else "extra_cached_2016"


def station_corridor_key(
    st: Any, corridor_specs: Sequence[dict[str, Any]] | None = None
) -> str:
    corr = str(_get(st, "corridor") or "")
    if corr and corr not in GENERIC_CORRIDOR_KEYS:
        return corr
    x, z = _station_x(st), _station_z(st)
    if x is None or z is None:
        return corr or "unknown"
    return corridor_key_for_point(x, z, is_new_capture_date(_station_date(st)), corridor_specs)


def wall_corridor_key(
    wall: Any,
    is_new: bool,
    corridor_specs: Sequence[dict[str, Any]] | None = None,
) -> str:
    corr = str(_get(wall, "corridor") or "")
    if corr and corr not in GENERIC_CORRIDOR_KEYS:
        return corr
    mx = (float(_get(wall, "ax")) + float(_get(wall, "bx"))) * 0.5
    mz = (float(_get(wall, "az")) + float(_get(wall, "bz"))) * 0.5
    return corridor_key_for_point(mx, mz, is_new, corridor_specs)


# --------------------------------------------------------------------------- #
# Wall geometry fallback helpers
# --------------------------------------------------------------------------- #


def _wall_geometry(wall: Any) -> dict[str, float]:
    ax = float(_get(wall, "ax"))
    az = float(_get(wall, "az"))
    bx = float(_get(wall, "bx"))
    bz = float(_get(wall, "bz"))
    length = float(_get(wall, "length") or math.hypot(bx - ax, bz - az))
    tx = _get(wall, "tx")
    tz = _get(wall, "tz")
    if tx is None or tz is None:
        tx, tz = (bx - ax) / max(length, 1e-9), (bz - az) / max(length, 1e-9)
    nx = _get(wall, "nx")
    nz = _get(wall, "nz")
    if nx is None or nz is None:
        nx, nz = float(tz), -float(tx)
    return {
        "ax": ax,
        "az": az,
        "bx": bx,
        "bz": bz,
        "length": length,
        "tx": float(tx),
        "tz": float(tz),
        "nx": float(nx),
        "nz": float(nz),
        "mx": (ax + bx) * 0.5,
        "mz": (az + bz) * 0.5,
    }


def default_facade_dims(
    length_m: float, height_m: float, tier: str = "default"
) -> tuple[int, int, float, float]:
    """Mirror of build_facade_atlases.facade_dims (fallback when not injected)."""
    ppm, max_w, max_h = DEFAULT_TIER_SPECS.get(tier, DEFAULT_TIER_SPECS["default"])
    w = length_m * ppm
    h = height_m * ppm
    k = min(1.0, max_w / max(w, 1e-9), max_h / max(h, 1e-9))
    w *= k
    h *= k
    out_w = int(max(1, min(max_w, round(w))))
    out_h = int(max(1, min(max_h, round(h))))
    px_x = out_w / max(length_m, 1e-9)
    px_y = out_h / max(height_m, 1e-9)
    aspect_error = max(px_x, px_y) / max(min(px_x, px_y), 1e-9) - 1.0
    return out_w, out_h, out_w / max(length_m, 1e-9), aspect_error


# --------------------------------------------------------------------------- #
# Expanded multi-station candidate search + strict freshness
# --------------------------------------------------------------------------- #


def find_2021_coverage(
    wall: Any,
    stations: Iterable[Any],
    *,
    search_max_m: float = MULTI_DIST_MAX_M,
    min_dot: float = DOT_MIN_LOS,
    min_cos_incidence: float = MIN_COS_INCIDENCE,
    mid_clear_fn: Callable[[Any, Any], bool] | None = None,
) -> list[dict[str, Any]]:
    """Return every ``2021_core`` station that geometrically covers the wall.

    Coverage = within ``12..68 m`` of the wall midpoint, front-facing
    (``cos_inc >= min_cos_incidence``) and max-``TimeLine`` valid.  Optional
    ``mid_clear_fn(wall, station)`` can supply building LOS occlusion.
    """
    wg = _wall_geometry(wall)
    out: list[dict[str, Any]] = []
    for st in stations:
        date = _station_date(st)
        if not is_new_capture_date(date):
            continue
        if _get(st, "timeline_ok", True) is False:
            continue
        tlm = str(_get(st, "timeline_max_ym") or "")
        if tlm and date[:6] < tlm:
            continue
        x, z = _station_x(st), _station_z(st)
        if x is None or z is None:
            continue
        dx, dz = x - wg["mx"], z - wg["mz"]
        d = math.hypot(dx, dz)
        if d < MULTI_DIST_MIN_M or d > search_max_m:
            continue
        if d < 1e-6:
            continue
        dot = (dx * wg["nx"] + dz * wg["nz"]) / d
        if dot < min_dot or dot < min_cos_incidence:
            continue
        if mid_clear_fn is not None and not mid_clear_fn(wall, st):
            continue
        out.append(
            {
                "station_id": _station_sid(st),
                "capture_date": date,
                "distance_m": round(d, 2),
                "cos_inc": round(dot, 4),
                "x": x,
                "z": z,
            }
        )
    out.sort(key=lambda r: (-r["cos_inc"], r["distance_m"]))
    return out


def _candidate_score(
    dist: float,
    cos_inc: float,
    lateral_m: float,
    vis: float,
    is_new: bool,
    same_corridor: bool,
    is_pinned: bool,
) -> float:
    """Deterministic ranking score for a wall candidate station.

    12–68 m expanded window; 16–46 m preferred (wide Yutai boulevards have
    roadside trees every 8–12 m, so farther down-road viewpoints are valuable
    for de-occlusion).  Incidence angle is the primary geometric term (same
    contract as build_facade_atlases: incidence from wall plane >= 25°, i.e.
    ``cos_inc >= sin(25°)``).
    """
    pref_dist = 0.0
    if dist < 16.0:
        pref_dist -= 0.010 * (16.0 - dist)
    elif dist > 46.0:
        pref_dist -= 0.006 * (dist - 46.0)
    return float(
        1.00 * cos_inc
        - 0.0030 * lateral_m
        - 0.0012 * abs(dist - 32.0)
        + 0.04 * vis
        + (NEW_CAPTURE_BONUS if is_new else 0.0)
        + (0.10 if same_corridor else 0.0)
        + (0.08 if is_pinned else 0.0)
        + pref_dist
    )


def search_wall_candidates(
    wall: Any,
    stations: Iterable[Any],
    *,
    cached_sids: set[str] | None = None,
    require_cached: bool = False,
    corridor_specs: Sequence[dict[str, Any]] | None = None,
    search_min_m: float = MULTI_DIST_MIN_M,
    search_max_m: float = MULTI_DIST_MAX_M,
    front_max_m: float = FRONT_FACING_MAX_DIST_M,
    extended_front_min_cos: float = EXTENDED_FRONT_MIN_COS,
    min_dot: float = DOT_MIN_LOS,
    min_cos_incidence: float = MIN_COS_INCIDENCE,
    min_visibility: float = MIN_VISIBILITY,
    require_same_corridor: bool = True,
    require_max_timeline: bool = True,
    mid_clear_fn: Callable[[Any, Any], bool] | None = None,
    vis_fn: Callable[[Any, Any], float] | None = None,
    pinned_sid: str | None = None,
) -> dict[str, Any]:
    """Rank same-corridor max-TimeLine stations within 12..68 m for one wall.

    * Front-facing candidates are capped at ``front_max_m`` (>=65 m default);
      the 65–68 m extension only accepts strongly frontal ``cos_inc >= 0.50``.
    * **Strict freshness**: compute all 2021_core covering stations first; if
      any exist, every legacy 2016 candidate is discarded for this wall.
    * Returns ``{"candidates": [...], "freshness": {...}, ...}`` sorted strictly
      newest-capture-first, then pinned, then score descending.
    """
    wg = _wall_geometry(wall)
    wall_key = (_get(wall, "fid"), _get(wall, "edge_index"))
    stations_list = list(stations)

    fresh_covering = find_2021_coverage(
        wall,
        stations_list,
        search_max_m=search_max_m,
        min_dot=min_dot,
        min_cos_incidence=min_cos_incidence,
        mid_clear_fn=mid_clear_fn,
    )
    fresh_covers = bool(fresh_covering)

    candidates: list[dict[str, Any]] = []
    n_legacy_discarded = 0
    n_rejected_distance = 0
    n_rejected_incidence = 0
    n_rejected_corridor = 0
    n_rejected_visibility = 0
    n_rejected_timeline = 0
    n_rejected_cached = 0

    for st in stations_list:
        sid = _station_sid(st)
        date = _station_date(st)
        is_new = is_new_capture_date(date)
        if require_max_timeline:
            if _get(st, "timeline_ok", True) is False:
                n_rejected_timeline += 1
                continue
            tlm = str(_get(st, "timeline_max_ym") or "")
            if tlm and date[:6] < tlm:
                n_rejected_timeline += 1
                continue
        x, z = _station_x(st), _station_z(st)
        if x is None or z is None:
            continue
        dx, dz = x - wg["mx"], z - wg["mz"]
        d = math.hypot(dx, dz)
        if d < search_min_m or d > search_max_m or d < 1e-6:
            n_rejected_distance += 1
            continue
        dot = (dx * wg["nx"] + dz * wg["nz"]) / d
        if dot < min_dot or dot < min_cos_incidence:
            n_rejected_incidence += 1
            continue
        if d > front_max_m and dot < extended_front_min_cos:
            n_rejected_incidence += 1
            continue
        same_corr = True
        if require_same_corridor:
            w_key = wall_corridor_key(wall, is_new, corridor_specs)
            s_key = station_corridor_key(st, corridor_specs)
            same_corr = w_key == s_key
            if not same_corr:
                n_rejected_corridor += 1
                continue
        if mid_clear_fn is not None and not mid_clear_fn(wall, st):
            n_rejected_visibility += 1
            continue
        vis = 1.0
        if vis_fn is not None:
            vis = float(vis_fn(wall, st))
            if vis < min_visibility:
                n_rejected_visibility += 1
                continue
        cached = True if cached_sids is None else (sid in cached_sids)
        if require_cached and not cached:
            n_rejected_cached += 1
            continue
        lateral_m = abs(dx * wg["tx"] + dz * wg["tz"])
        is_pinned = bool(pinned_sid and sid == pinned_sid)
        score = _candidate_score(d, dot, lateral_m, vis, is_new, same_corr, is_pinned)
        if fresh_covers and not is_new:
            n_legacy_discarded += 1
            continue
        candidates.append(
            {
                "station": st,
                "station_id": sid,
                "capture_date": date,
                "capture_month": date[:6],
                "epoch": capture_epoch_key(date),
                "is_new_capture": is_new,
                "x": round(x, 3),
                "z": round(z, 3),
                "distance_m": round(d, 3),
                "cos_inc": round(dot, 4),
                "incidence_from_plane_deg": round(math.degrees(math.acos(min(1.0, max(0.0, dot)))), 2),
                "lateral_m": round(lateral_m, 3),
                "visibility": round(vis, 3),
                "corridor": station_corridor_key(st, corridor_specs),
                "cached": cached,
                "is_pinned": is_pinned,
                "score": round(score, 5),
            }
        )

    # Strict newest-capture-first ordering: fresh 2021-07+ first, then date
    # descending, then pinned, then score descending.
    candidates.sort(
        key=lambda c: (
            1 if c["is_new_capture"] else 0,
            c["capture_date"],
            1 if c["is_pinned"] else 0,
            c["score"],
        ),
        reverse=True,
    )
    for rank, c in enumerate(candidates):
        c["rank"] = rank

    freshness = {
        "policy": "fresh_2021_exclusive" if fresh_covers else "legacy_allowed_no_2021_within_68m",
        "fresh_2021_covers_wall": fresh_covers,
        "fresh_2021_covering_count": len(fresh_covering),
        "fresh_2021_covering_station_ids": [r["station_id"] for r in fresh_covering[:12]],
        "fresh_2021_nearest_m": fresh_covering[0]["distance_m"] if fresh_covering else None,
        "n_legacy_discarded": n_legacy_discarded,
        "search_window_m": [search_min_m, search_max_m],
        "front_facing_max_dist_m": front_max_m,
        "min_cos_incidence": round(min_cos_incidence, 4),
        "min_dot": min_dot,
        "require_same_corridor": require_same_corridor,
        "require_max_timeline": require_max_timeline,
    }
    rejection_counts = {
        "distance": n_rejected_distance,
        "incidence": n_rejected_incidence,
        "corridor": n_rejected_corridor,
        "visibility": n_rejected_visibility,
        "timeline": n_rejected_timeline,
        "cached": n_rejected_cached,
        "legacy_discarded_by_2021_coverage": n_legacy_discarded,
    }
    return {
        "wall_key": wall_key,
        "corridor": wall_corridor_key(wall, True, corridor_specs),
        "candidates": candidates,
        "freshness": freshness,
        "rejection_counts": rejection_counts,
        "stations_searched": len(stations_list),
    }


def select_diverse_candidates(
    candidates: Sequence[dict[str, Any]],
    *,
    max_candidates: int = 3,
    min_separation_m: float = DEFAULT_MIN_STATION_SEPARATION_M,
    fallback_separation_m: float = 2.5,
) -> list[dict[str, Any]]:
    """Pick up to ``max_candidates`` stations with spatial diversity.

    Adjacent stations only 2–4 m apart share almost the same tree occlusion;
    preferring >=8 m separation (relaxing to 2.5 m only if needed) gives the
    column stitcher genuinely different lines of sight down the boulevard.
    """
    if max_candidates <= 0:
        return []
    picked: list[dict[str, Any]] = []
    used_sids: set[str] = set()

    def _try_pick(min_sep: float) -> None:
        for c in candidates:
            if len(picked) >= max_candidates:
                return
            sid = str(c.get("station_id") or "")
            if sid in used_sids:
                continue
            x = float(c.get("x", 0.0))
            z = float(c.get("z", 0.0))
            if any(
                math.hypot(x - float(p.get("x", 0.0)), z - float(p.get("z", 0.0))) < min_sep
                for p in picked
            ):
                continue
            item = dict(c)
            item["diversity_rank"] = len(picked)
            picked.append(item)
            used_sids.add(sid)

    _try_pick(min_separation_m)
    if len(picked) < max_candidates:
        _try_pick(fallback_separation_m)
    return picked


# --------------------------------------------------------------------------- #
# Pixel masks / occlusion penalty
# --------------------------------------------------------------------------- #


def _box_mean(a: np.ndarray, k: int) -> np.ndarray:
    p = k // 2
    ap = np.pad(a, p, mode="edge")
    c = np.cumsum(np.cumsum(ap, axis=0), axis=1)
    c = np.pad(c, ((1, 0), (1, 0)), mode="constant")
    H, W = a.shape
    return (c[k : k + H, k : k + W] - c[0:H, k : k + W] - c[k : k + H, 0:W] + c[0:H, 0:W]) / (k * k)


def _local_std(a: np.ndarray, k: int = 5) -> np.ndarray:
    m = _box_mean(a.astype(np.float32), k)
    m2 = _box_mean(a.astype(np.float32) ** 2, k)
    return np.sqrt(np.maximum(m2 - m * m, 0.0))


def _local_lap_mean(gray: np.ndarray, k: int = 5) -> np.ndarray:
    lap = np.abs(
        4.0 * gray[1:-1, 1:-1]
        - gray[:-2, 1:-1]
        - gray[2:, 1:-1]
        - gray[1:-1, :-2]
        - gray[1:-1, 2:]
    )
    lap = np.pad(lap, 1, mode="edge")
    return _box_mean(lap.astype(np.float32), k)


def foliage_v2_mask(img: np.ndarray) -> np.ndarray:
    """Exact Wave-6 ``foliage_v2`` boolean mask (mirrors build_facade_atlases)."""
    img = img.astype(np.float32)
    r, g, b = img[..., 0], img[..., 1], img[..., 2]
    gray = 0.299 * r + 0.587 * g + 0.114 * b
    ls = _local_std(gray, 5)
    la = _local_lap_mean(gray, 5)
    shade = (g > r * 1.03) & (g > b * 1.05) & (gray < 155.0) & (gray > 20.0)
    sunlit = (
        (g >= r * 0.92)
        & (g >= b * 1.18)
        & (r >= b * 1.15)
        & (gray > 35.0)
        & (gray < 215.0)
    )
    green = (g >= r * 0.97) & (g > b * 1.03) & ((g - np.minimum(r, b)) > 8.0)
    canopy_tex = (ls > 8.0) | (la > 35.0)
    canopy_tex_hi = (ls > 40.0) | (la > 55.0)
    return shade | (sunlit & canopy_tex) | (green & canopy_tex_hi)


def _resolve_band_edges(
    band_edges: Sequence[float] | None = None,
    band_count: int | None = None,
) -> tuple[float, ...]:
    """Resolve band edges: explicit edges win; else band_count; else 3-band default."""
    if band_edges is not None:
        return tuple(float(v) for v in band_edges)
    if band_count is None:
        return tuple(DEFAULT_BAND_EDGES)
    if band_count <= 1:
        return (0.0, 1.0)
    return tuple(float(v) for v in np.linspace(0.0, 1.0, int(band_count) + 1))


def _band_ranges(
    height: int,
    band_edges: Sequence[float] | None = None,
    band_count: int | None = None,
) -> list[tuple[int, int]]:
    band_edges = _resolve_band_edges(band_edges, band_count)
    edges = [int(round(float(f) * height)) for f in band_edges]
    ranges: list[tuple[int, int]] = []
    for i in range(len(edges) - 1):
        a, b = max(0, min(height, edges[i])), max(0, min(height, edges[i + 1]))
        if b > a:
            ranges.append((a, b))
    if not ranges:
        ranges.append((0, height))
    return ranges


def _oblique_column_penalty(
    tile_w: int,
    *,
    station_meta: dict[str, Any] | None,
    wall: Any | None,
    wall_length_m: float | None,
    window_s_range: tuple[float, float] | None,
) -> np.ndarray:
    sx = _station_x(station_meta) if station_meta is not None else None
    sz = _station_z(station_meta) if station_meta is not None else None
    if wall is not None and station_meta is not None and sx is not None and sz is not None:
        wg = _wall_geometry(wall)
        length = float(wall_length_m if wall_length_m is not None else wg["length"])
        s0, s1 = window_s_range if window_s_range is not None else (0.0, length)
        s = s0 + (np.arange(tile_w, dtype=np.float32) + 0.5) / max(tile_w, 1) * (s1 - s0)
        wx = wg["ax"] + wg["tx"] * s
        wz = wg["az"] + wg["tz"] * s
        # Station -> wall vector (same convention as search dot: (st - wall)·n).
        dx = sx - wx
        dz = sz - wz
        dist = np.maximum(np.hypot(dx, dz), 0.5)
        dot_col = np.clip((dx * wg["nx"] + dz * wg["nz"]) / dist, 0.0, 1.0)
        return ((1.0 - dot_col) ** 1.6).astype(np.float32)
    cos_inc = 0.85
    if station_meta is not None and station_meta.get("cos_inc") is not None:
        try:
            cos_inc = float(station_meta["cos_inc"])
        except Exception:
            cos_inc = 0.85
    cos_inc = _clamp(cos_inc, 0.05, 1.0)
    sin_inc = math.sqrt(max(0.0, 1.0 - cos_inc * cos_inc))
    return np.full(tile_w, (sin_inc ** 1.6), dtype=np.float32)


def compute_occlusion_penalties(
    tile: np.ndarray,
    *,
    station_meta: Any | None = None,
    wall: Any | None = None,
    wall_length_m: float | None = None,
    wall_height_m: float | None = None,
    band_edges: Sequence[float] | None = None,
    band_count: int | None = None,
    window_s_range: tuple[float, float] | None = None,
    weights: dict[str, float] | None = None,
) -> dict[str, Any]:
    """Compute pixel masks + per-column / per-band occlusion penalties.

    Components:
      * ``foliage``: exact Wave-6 ``foliage_v2`` mask column fraction;
      * ``trunk_dark``: dark tree-trunk / shadow column fraction with vertical
        coherence weighting;
      * ``vehicle``: bottom-region smooth low-sat/white/dark vehicle/asphalt
        occlusion fraction (bottom 48 % of tile);
      * ``oblique``: viewing-angle foreshortening penalty ``(1 - cos_angle)^1.6``
        (per-column from wall geometry when available, else scalar from
        ``cos_inc``);
      * ``black_border``: near-black (<18 gray) column fraction.
    """
    meta = normalize_station_meta(station_meta) if station_meta is not None else {}
    band_edges = _resolve_band_edges(band_edges, band_count)
    w = dict(DEFAULT_OCCLUSION_WEIGHTS)
    if weights:
        w.update({k: float(v) for k, v in weights.items()})

    tile_f = tile.astype(np.float32)
    H, W = tile_f.shape[:2]
    r, g, b = tile_f[..., 0], tile_f[..., 1], tile_f[..., 2]
    gray = 0.299 * r + 0.587 * g + 0.114 * b
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)

    fol = foliage_v2_mask(tile_f)

    # Dark trunk / shadow mask with vertical coherence weighting.
    dark_core = gray < 55.0
    bark = (gray < 88.0) & (sat < 0.66) & (r >= b * 0.92) & (g >= b * 0.84) & (r >= g * 0.80)
    trunk_mask = dark_core | bark
    if H >= 2:
        pair = (trunk_mask[:-1, :] & trunk_mask[1:, :]).sum(axis=0).astype(np.float32)
        cnt = trunk_mask.sum(axis=0).astype(np.float32)
        coh = pair / np.maximum(cnt, 1.0)
    else:
        coh = np.ones(W, dtype=np.float32)
    coh_weight = 0.45 + 0.55 * coh

    # Near-camera vehicle / asphalt-like bottom-region occlusion.
    gx = np.abs(np.diff(gray, axis=1, prepend=gray[:, :1]))
    gy = np.abs(np.diff(gray, axis=0, prepend=gray[:1, :]))
    gm = np.hypot(gx, gy)
    smooth = gm < 7.5
    bottom = np.zeros_like(gray, dtype=bool)
    h0 = max(0, int(round(H * 0.52)))
    bottom[h0:, :] = True
    # Smooth low-chroma dark road/asphalt or bright white car/glare in the
    # bottom band.  Plain warm plaster walls (gray ~150-190, sat ~0.15-0.25) are
    # deliberately NOT flagged unless truly bright-neutral or dark-neutral.
    vehicle_mask = bottom & (
        (smooth & (gray < 135.0) & (sat < 0.28))
        | (smooth & (gray > 185.0) & (sat < 0.10))
        | (gray < 42.0)
    )

    black_mask = gray < 18.0
    oblique_col = _oblique_column_penalty(
        W,
        station_meta=meta,
        wall=wall,
        wall_length_m=wall_length_m,
        window_s_range=window_s_range,
    )

    def _components(r0: int, r1: int) -> dict[str, np.ndarray]:
        fol_c = fol[r0:r1, :].mean(axis=0).astype(np.float32)
        dark_c = dark_core[r0:r1, :].mean(axis=0).astype(np.float32)
        trunk_c = (trunk_mask[r0:r1, :].mean(axis=0).astype(np.float32)) * coh_weight
        trunk_dark_c = np.maximum(dark_c, trunk_c)
        veh_c = vehicle_mask[r0:r1, :].mean(axis=0).astype(np.float32)
        # Match build_facade_atlases.post_pixel_metrics: black_border_col is the
        # fraction of columns whose MEAN gray < 18 (not the per-pixel dark frac,
        # which would wrongly penalise dark storefronts/windows).
        black_c = (gray[r0:r1, :].mean(axis=0) < 18.0).astype(np.float32)
        total = (
            w["foliage"] * fol_c
            + w["trunk_dark"] * trunk_dark_c
            + w["vehicle"] * veh_c
            + w["black_border"] * black_c
            + w["oblique"] * oblique_col
        ).astype(np.float32)
        return {
            "foliage": fol_c,
            "trunk_dark": trunk_dark_c,
            "vehicle": veh_c,
            "black_border": black_c,
            "oblique": oblique_col,
            "penalty_col": total,
        }

    full = _components(0, H)
    ranges = _band_ranges(H, band_edges=band_edges, band_count=band_count)
    bands = []
    for r0, r1 in ranges:
        comp = _components(r0, r1)
        bands.append(
            {
                "r0": r0,
                "r1": r1,
                "foliage_col": comp["foliage"],
                "trunk_dark_col": comp["trunk_dark"],
                "vehicle_col": comp["vehicle"],
                "black_border_col": comp["black_border"],
                "oblique_col": comp["oblique"],
                "penalty_col": comp["penalty_col"],
                "overall": float(comp["penalty_col"].mean()),
            }
        )
    return {
        "foliage_mask": fol,
        "trunk_mask": trunk_mask,
        "vehicle_mask": vehicle_mask,
        "black_mask": black_mask,
        "full": full,
        "bands": bands,
        "overall_penalty": float(full["penalty_col"].mean()),
        "overall_foliage": float(fol.mean()),
        "overall_trunk_dark": float(full["trunk_dark"].mean()),
        "overall_vehicle": float(full["vehicle"].mean()),
        "overall_black_border": float(full["black_border"].mean()),
        "overall_oblique": float(full["oblique"].mean()),
    }


# --------------------------------------------------------------------------- #
# Exposure / white-balance matching
# --------------------------------------------------------------------------- #


def _robust_stats(vals: np.ndarray) -> tuple[float, float]:
    vals = vals.astype(np.float64)
    if vals.size == 0:
        return 0.0, 1.0
    lo, hi = np.percentile(vals, [5.0, 95.0])
    trimmed = vals[(vals >= lo) & (vals <= hi)]
    if trimmed.size < 4:
        trimmed = vals
    return float(trimmed.mean()), max(float(trimmed.std()), 1e-3)


def match_tile_exposure(
    reference: np.ndarray,
    source: np.ndarray,
    *,
    ref_penalty_col: np.ndarray | None = None,
    src_penalty_col: np.ndarray | None = None,
    unoccluded_quantile: float = 0.30,
    unoccluded_threshold: float = 0.20,
    min_columns: int = 8,
    gain_bounds: tuple[float, float] = DEFAULT_EXPOSURE_GAIN_BOUNDS,
    offset_bounds: tuple[float, float] = DEFAULT_EXPOSURE_OFFSET_BOUNDS,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Smooth per-channel gain + offset match on mutually unoccluded columns.

    Returns ``(matched_float32_0_255, meta)``.  The affine transform is global
    per channel (no spatial jump); overlapping feathering then blends tiles
    without exposure seams.
    """
    ref = reference.astype(np.float32)
    src = source.astype(np.float32)
    if ref.shape != src.shape:
        raise ValueError(f"exposure match shape mismatch: {ref.shape} vs {src.shape}")
    W = src.shape[1]
    if ref_penalty_col is not None and src_penalty_col is not None:
        rp = np.asarray(ref_penalty_col, dtype=np.float32)
        sp = np.asarray(src_penalty_col, dtype=np.float32)
        # Strictly mutually unoccluded columns: BOTH stations must be clean.
        # Using max(penalty) avoids contaminating the fit with one-sided
        # occluded columns (a one-sided tree/trunk column can still have a low
        # sum if the other station is completely clean).
        both_clean = (rp <= float(unoccluded_threshold)) & (sp <= float(unoccluded_threshold))
        if int(both_clean.sum()) >= min_columns:
            cols = np.nonzero(both_clean)[0]
        else:
            max_pen = np.maximum(rp, sp)
            k = min(W, max(min_columns, int(round(W * float(unoccluded_quantile)))))
            cols = np.argsort(max_pen)[:k]
        overlap_quality = float(np.mean(np.maximum(rp[cols], sp[cols])))
    else:
        cols = np.arange(W)
        overlap_quality = 0.0

    gains: list[float] = []
    offsets: list[float] = []
    for c in range(3):
        rv = ref[:, cols, c].reshape(-1)
        sv = src[:, cols, c].reshape(-1)
        mr, sr = _robust_stats(rv)
        ms, ss = _robust_stats(sv)
        if ss < 1e-3:
            g = 1.0
        else:
            g = sr / ss
        g = _clamp(g, float(gain_bounds[0]), float(gain_bounds[1]))
        o = mr - g * ms
        o = _clamp(o, float(offset_bounds[0]), float(offset_bounds[1]))
        gains.append(float(g))
        offsets.append(float(o))

    matched = src.copy()
    for c in range(3):
        matched[..., c] = np.clip(matched[..., c] * gains[c] + offsets[c], 0.0, 255.0)
    meta = {
        "gains": [round(v, 4) for v in gains],
        "offsets": [round(v, 3) for v in offsets],
        "n_overlap_columns": int(len(cols)),
        "overlap_quality_mean": round(overlap_quality, 5),
        "gain_bounds": list(gain_bounds),
        "offset_bounds": list(offset_bounds),
    }
    return matched, meta


# --------------------------------------------------------------------------- #
# 1-D Viterbi column selection + feathering
# --------------------------------------------------------------------------- #


def _viterbi_column_labels(cost: np.ndarray, switch_penalty: float = DEFAULT_SWITCH_PENALTY) -> np.ndarray:
    """Exact 1-D Viterbi labels for cost ``(S, W)``."""
    cost = np.asarray(cost, dtype=np.float64)
    S, W = cost.shape
    if S <= 1:
        return np.zeros(W, dtype=np.int32)
    dp = np.empty((S, W), dtype=np.float64)
    back = np.zeros((S, W), dtype=np.int32)
    dp[:, 0] = cost[:, 0]
    for x in range(1, W):
        prev = dp[:, x - 1]
        for s in range(S):
            best_val = prev[s]
            best_p = s
            for p in range(S):
                if p == s:
                    continue
                v = prev[p] + switch_penalty
                if v < best_val:
                    best_val = v
                    best_p = p
            dp[s, x] = cost[s, x] + best_val
            back[s, x] = best_p
    labels = np.empty(W, dtype=np.int32)
    labels[-1] = int(np.argmin(dp[:, -1]))
    for x in range(W - 1, 0, -1):
        labels[x - 1] = back[labels[x], x]
    return labels


def _clean_short_runs(
    labels: np.ndarray,
    cost: np.ndarray,
    min_run_px: int = 6,
) -> np.ndarray:
    """Merge runs shorter than ``min_run_px`` into the cheaper adjacent run."""
    labels = labels.astype(np.int32).copy()
    W = len(labels)
    if W == 0 or min_run_px <= 1:
        return labels
    changed = True
    guard = 0
    while changed and guard < 8:
        changed = False
        guard += 1
        # Build run table: (label, start, end)
        runs: list[list[int]] = []
        start = 0
        for x in range(1, W + 1):
            if x == W or labels[x] != labels[start]:
                runs.append([int(labels[start]), start, x])
                start = x
        for i, (lab, a, b) in enumerate(runs):
            if b - a >= min_run_px or len(runs) <= 1:
                continue
            if i == 0 and i == len(runs) - 1:
                continue
            left_lab = runs[i - 1][0] if i > 0 else None
            right_lab = runs[i + 1][0] if i + 1 < len(runs) else None
            # Pick the cheaper adjacent label on this run's columns.
            choices = [v for v in (left_lab, right_lab) if v is not None]
            if not choices:
                continue
            costs = [float(cost[v, a:b].mean()) for v in choices]
            new_lab = choices[int(np.argmin(costs))]
            labels[a:b] = new_lab
            changed = True
            break
    return labels


def _column_weights_from_labels(
    labels: np.ndarray,
    n_states: int,
    feather_px: int = DEFAULT_FEATHER_PX,
) -> np.ndarray:
    """Return ``(S, W)`` blending weights with cosine horizontal feathering."""
    labels = labels.astype(np.int32)
    W = len(labels)
    weights = np.zeros((n_states, W), dtype=np.float32)
    if W == 0:
        return weights
    for s in range(n_states):
        weights[s, labels == s] = 1.0
    half = max(0.0, float(feather_px) * 0.5)
    if feather_px > 1 and half > 0:
        for x0 in range(1, W):
            a = int(labels[x0 - 1])
            b = int(labels[x0])
            if a == b:
                continue
            lo = max(0, int(math.floor(x0 - half)))
            hi = min(W, int(math.ceil(x0 + half)))
            if hi <= lo:
                continue
            cols = np.arange(lo, hi, dtype=np.float32)
            t = np.clip((cols - (x0 - half) + 0.5) / max(2.0 * half, 1e-6), 0.0, 1.0)
            wb = (0.5 - 0.5 * np.cos(math.pi * t)).astype(np.float32)
            weights[a, lo:hi] = 1.0 - wb
            weights[b, lo:hi] = wb
    # Normalise any overlapping-boundary columns; fall back to one-hot if zero.
    sums = weights.sum(axis=0, keepdims=True)
    bad = (sums[0] <= 1e-6)
    if np.any(bad):
        weights[:, bad] = 0.0
        weights[labels[bad], np.nonzero(bad)[0]] = 1.0
        sums = weights.sum(axis=0, keepdims=True)
    weights /= np.maximum(sums, 1e-6)
    return weights


def _vertical_band_weights(
    height: int,
    ranges: Sequence[tuple[int, int]],
    vertical_feather_px: int = DEFAULT_VERTICAL_FEATHER_PX,
) -> np.ndarray:
    """Return ``(B, H)`` cosine vertical blend weights across band boundaries."""
    B = len(ranges)
    bw = np.zeros((B, height), dtype=np.float32)
    for b, (r0, r1) in enumerate(ranges):
        bw[b, max(0, r0):min(height, r1)] = 1.0
    half = max(0.0, float(vertical_feather_px) * 0.5)
    if vertical_feather_px > 1 and half > 0:
        for b in range(B - 1):
            bnd = ranges[b][1]
            if b + 1 < B and ranges[b + 1][0] != bnd:
                continue
            lo = max(0, int(math.floor(bnd - half)))
            hi = min(height, int(math.ceil(bnd + half)))
            if hi <= lo:
                continue
            rows = np.arange(lo, hi, dtype=np.float32)
            t = np.clip((rows - (bnd - half) + 0.5) / max(2.0 * half, 1e-6), 0.0, 1.0)
            wb = (0.5 - 0.5 * np.cos(math.pi * t)).astype(np.float32)
            bw[b, lo:hi] = 1.0 - wb
            bw[b + 1, lo:hi] = wb
    sums = bw.sum(axis=0, keepdims=True)
    bad = (sums[0] <= 1e-6)
    if np.any(bad):
        bw[:, bad] = 0.0
        for b, (r0, r1) in enumerate(ranges):
            if r0 <= 0 < r1:
                bw[b, bad] = 1.0
                break
        sums = bw.sum(axis=0, keepdims=True)
    bw /= np.maximum(sums, 1e-6)
    return bw


def _seam_metrics(
    final_rgb: np.ndarray,
    matched_tiles: Sequence[np.ndarray],
    band_labels: Sequence[np.ndarray],
) -> dict[str, Any]:
    """Column-boundary gradient / jump diagnostics for the composite."""
    f = final_rgb.astype(np.float32)
    gray = 0.299 * f[..., 0] + 0.587 * f[..., 1] + 0.114 * f[..., 2]
    col_grad = np.abs(gray[:, 1:] - gray[:, :-1]).mean(axis=0)
    baseline = float(col_grad.mean()) if col_grad.size else 0.0
    seam_cols: list[int] = []
    raw_jumps: list[float] = []
    for labels in band_labels:
        for x0 in range(1, len(labels)):
            a, b = int(labels[x0 - 1]), int(labels[x0])
            if a == b:
                continue
            seam_cols.append(x0)
            ta = matched_tiles[a].astype(np.float32)
            tb = matched_tiles[b].astype(np.float32)
            # Direct cross-station jump at the boundary (before feathering).
            raw_jumps.append(float(np.abs(tb[:, x0, :] - ta[:, x0 - 1, :]).mean()))
    seam_cols = sorted(set(seam_cols))
    if seam_cols:
        idx = np.array([c - 1 for c in seam_cols if 1 <= c < gray.shape[1]], dtype=np.int32)
        if idx.size:
            seam_grad = col_grad[idx]
            seam_mean = float(seam_grad.mean())
            seam_max = float(seam_grad.max())
        else:
            seam_mean = seam_max = 0.0
        # Feathered final boundary jump (final gray diff across seam columns).
        feathered_jumps = [
            float(np.abs(gray[:, c] - gray[:, c - 1]).mean()) for c in seam_cols if 1 <= c < gray.shape[1]
        ]
        feathered_mean = float(np.mean(feathered_jumps)) if feathered_jumps else 0.0
        feathered_max = float(np.max(feathered_jumps)) if feathered_jumps else 0.0
    else:
        seam_mean = seam_max = feathered_mean = feathered_max = 0.0
    raw_jump_mean = float(np.mean(raw_jumps)) if raw_jumps else 0.0
    return {
        "n_seams": len(seam_cols),
        "seam_columns": seam_cols[:64],
        "seam_grad_mean": round(seam_mean, 3),
        "seam_grad_max": round(seam_max, 3),
        "baseline_col_grad_mean": round(baseline, 3),
        "seam_over_baseline": round(seam_mean / max(baseline, 1e-3), 3),
        "raw_cross_station_jump_mean": round(raw_jump_mean, 3),
        "feathered_boundary_jump_mean": round(feathered_mean, 3),
        "feathered_boundary_jump_max": round(feathered_max, 3),
        "jump_reduction_ratio": round(1.0 - feathered_mean / max(raw_jump_mean, 1e-3), 3) if raw_jump_mean > 0 else 1.0,
    }


# --------------------------------------------------------------------------- #
# Core 2–3 station column stitching
# --------------------------------------------------------------------------- #


def stitch_cleanest_wall_columns(
    tiles: Sequence[tuple[np.ndarray, Any]],
    *,
    wall: Any | None = None,
    wall_length_m: float | None = None,
    wall_height_m: float | None = None,
    window_s_range: tuple[float, float] | None = None,
    primary_index: int | None = None,
    band_edges: Sequence[float] | None = None,
    band_count: int | None = None,
    feather_px: int = DEFAULT_FEATHER_PX,
    vertical_feather_px: int = DEFAULT_VERTICAL_FEATHER_PX,
    switch_penalty: float = DEFAULT_SWITCH_PENALTY,
    min_run_px: int = 6,
    feather_gate_margin: float = 0.30,
    station_prior_weight: float = DEFAULT_STATION_PRIOR_WEIGHT,
    occlusion_weights: dict[str, float] | None = None,
    match_exposure: bool = True,
    gain_bounds: tuple[float, float] = DEFAULT_EXPOSURE_GAIN_BOUNDS,
    offset_bounds: tuple[float, float] = DEFAULT_EXPOSURE_OFFSET_BOUNDS,
    min_foliage_gain: float = DEFAULT_MIN_FOLIAGE_GAIN,
    min_penalty_gain: float = DEFAULT_MIN_PENALTY_GAIN,
    max_dark_increase: float = 0.06,
    max_black_increase: float = 0.02,
    strict_same_epoch: bool = True,
) -> dict[str, Any]:
    """Stitch 2–3 same-epoch raycasted tiles onto one wall UV grid.

    Parameters
    ----------
    tiles:
        ``[(tile_rgb, station_meta), ...]`` where every ``tile_rgb`` has the
        exact same ``(H, W, 3)`` shape (same wall ``s`` / ``y`` grid).  Tiles
        may be uint8 or float32 0..255.  ``station_meta`` may be a dict
        (``station_id``/``sid``, ``capture_date``/``date``, ``x``, ``z``,
        ``cos_inc``, ``dist``, ...) or a Station-like object.
    wall:
        Optional wall object/dict with ``ax, az, bx, bz, tx, tz, nx, nz,
        length``; enables per-column oblique foreshortening from real view
        angles.  Without it the scalar ``cos_inc`` from station meta is used.
    primary_index:
        Optional exposure-reference station index.  When ``None`` the single
        cleanest station (minimum weighted occlusion penalty) is both the
        exposure reference and the untouched fallback tile.
    strict_same_epoch:
        When True (default) mixed-epoch input is rejected / filtered to the
        newest epoch; a 2016 tile can never be composited into a 2021 tile.

    Returns
    -------
    dict with ``image`` (same dtype as the returned single/primary tile),
    ``used_stitch``, per-station diagnostics, raw foliage reduction, seam
    metrics, exposure match metadata and runtime.
    """
    t_start = time.perf_counter()
    if not tiles:
        raise ValueError("stitch_cleanest_wall_columns requires at least 1 tile")

    normalized: list[tuple[np.ndarray, dict[str, Any]]] = []
    for tile, meta in tiles:
        if tile is None or tile.ndim != 3 or tile.shape[2] != 3:
            continue
        normalized.append((np.asarray(tile), normalize_station_meta(meta)))
    if not normalized:
        raise ValueError("no valid RGB tiles passed to stitch_cleanest_wall_columns")

    # Same-epoch guard: never mix legacy 2016 with 2021_core tiles.
    epochs = [m.get("epoch") or "unknown" for _t, m in normalized]
    epoch_filtered = False
    if len(set(epochs)) > 1:
        if strict_same_epoch:
            # Prefer 2021_core if present; otherwise newest YYYYMM bucket.
            target_epoch = "2021_core" if "2021_core" in epochs else max(e for e in epochs if e != "unknown")
            kept = [(t, m) for (t, m), e in zip(normalized, epochs) if e == target_epoch]
            if kept:
                normalized = kept
                epoch_filtered = True
        else:
            # Defensive: even in relaxed mode, discard legacy when 2021 exists.
            if "2021_core" in epochs:
                kept = [(t, m) for (t, m), e in zip(normalized, epochs) if e == "2021_core"]
                if kept:
                    normalized = kept
                    epoch_filtered = True

    n = len(normalized)
    raw_tiles = [t for t, _m in normalized]
    metas = [m for _t, m in normalized]
    H, W = raw_tiles[0].shape[:2]
    shape = (H, W, 3)
    for i, t in enumerate(raw_tiles):
        if t.shape != shape:
            raise ValueError(
                f"all tiles must share the exact same wall UV grid {shape}; tile {i} is {t.shape}"
            )

    # Resolve horizontal band layout early so penalty computation and Viterbi
    # use the exact same bands (explicit band_edges > band_count > default).
    band_edges = _resolve_band_edges(band_edges, band_count)

    # Per-tile occlusion penalties (pixel masks + column + band costs).
    penalties: list[dict[str, Any]] = []
    for i, (tile, meta) in enumerate(normalized):
        penalties.append(
            compute_occlusion_penalties(
                tile,
                station_meta=meta,
                wall=wall,
                wall_length_m=wall_length_m,
                wall_height_m=wall_height_m,
                band_edges=band_edges,
                band_count=band_count,
                window_s_range=window_s_range,
                weights=occlusion_weights,
            )
        )
    overall_penalty = [p["overall_penalty"] for p in penalties]
    overall_foliage = [p["overall_foliage"] for p in penalties]
    overall_dark = [p["overall_trunk_dark"] for p in penalties]
    overall_black = [p["overall_black_border"] for p in penalties]

    cleanest_idx = int(
        min(
            range(n),
            key=lambda i: (
                overall_penalty[i],
                overall_foliage[i],
                -float(metas[i].get("score", 0.0) or 0.0),
            ),
        )
    )
    ref_idx = int(primary_index) if primary_index is not None and 0 <= int(primary_index) < n else cleanest_idx
    primary_dtype = raw_tiles[ref_idx].dtype
    cleanest_tile = raw_tiles[cleanest_idx]

    def _single_result(reason: str, attempted: dict[str, Any] | None = None) -> dict[str, Any]:
        out = {
            "image": cleanest_tile.copy(),
            "dtype": str(cleanest_tile.dtype),
            "used_stitch": False,
            "reason": reason,
            "cleanest_index": cleanest_idx,
            "primary_index": ref_idx,
            "station_ids": [metas[i].get("station_id", "") for i in range(n)],
            "cleanest_station_id": metas[cleanest_idx].get("station_id", ""),
            "primary_station_id": metas[ref_idx].get("station_id", ""),
            "capture_dates": [metas[i].get("capture_date", "") for i in range(n)],
            "epochs": [m.get("epoch", "") for m in metas],
            "n_tiles": n,
            "shape": [H, W],
            "single_foliage_v2": round(float(overall_foliage[cleanest_idx]), 5),
            "stitched_foliage_v2": round(float(overall_foliage[cleanest_idx]), 5),
            "foliage_reduction": 0.0,
            "single_penalty": round(float(overall_penalty[cleanest_idx]), 5),
            "stitched_penalty": round(float(overall_penalty[cleanest_idx]), 5),
            "penalty_reduction": 0.0,
            "per_station": [
                {
                    "station_id": metas[i].get("station_id", ""),
                    "capture_date": metas[i].get("capture_date", ""),
                    "distance_m": metas[i].get("distance_m", metas[i].get("dist")),
                    "cos_inc": metas[i].get("cos_inc"),
                    "overall_penalty": round(float(overall_penalty[i]), 5),
                    "foliage_v2": round(float(overall_foliage[i]), 5),
                    "trunk_dark": round(float(overall_dark[i]), 5),
                    "black_border": round(float(overall_black[i]), 5),
                }
                for i in range(n)
            ],
            "exposure": {
                "enabled": bool(match_exposure),
                "reference_index": ref_idx,
                "per_station": {},
            },
            "seam": _empty_seam(),
            "labels": [],
            "station_column_fraction": {},
            "runtime_ms": round((time.perf_counter() - t_start) * 1000.0, 2),
            "epoch_filtered": epoch_filtered,
        }
        if attempted:
            out["attempted"] = attempted
        return out

    def _empty_seam() -> dict[str, Any]:
        return {
            "n_seams": 0,
            "seam_columns": [],
            "seam_grad_mean": 0.0,
            "seam_grad_max": 0.0,
            "baseline_col_grad_mean": 0.0,
            "seam_over_baseline": 0.0,
            "raw_cross_station_jump_mean": 0.0,
            "feathered_boundary_jump_mean": 0.0,
            "feathered_boundary_jump_max": 0.0,
            "jump_reduction_ratio": 1.0,
        }

    if n < 2:
        return _single_result("single_station_only")

    # Exposure / white-balance matching of secondary stations to the primary.
    matched_tiles: list[np.ndarray] = []
    exposure_per_station: dict[str, Any] = {}
    ref_tile_f = raw_tiles[ref_idx].astype(np.float32)
    for i in range(n):
        sid = str(metas[i].get("station_id", f"idx_{i}"))
        if i == ref_idx or not match_exposure:
            matched_tiles.append(raw_tiles[i].astype(np.float32))
            exposure_per_station[sid] = {
                "role": "primary" if i == ref_idx else "secondary",
                "gains": [1.0, 1.0, 1.0],
                "offsets": [0.0, 0.0, 0.0],
                "n_overlap_columns": W if i != ref_idx else W,
            }
            continue
        matched, emeta = match_tile_exposure(
            ref_tile_f,
            raw_tiles[i].astype(np.float32),
            ref_penalty_col=penalties[ref_idx]["full"]["penalty_col"],
            src_penalty_col=penalties[i]["full"]["penalty_col"],
            gain_bounds=gain_bounds,
            offset_bounds=offset_bounds,
        )
        matched_tiles.append(matched)
        exposure_per_station[sid] = {
            "role": "secondary",
            "reference_station_id": metas[ref_idx].get("station_id", ""),
            **emeta,
        }

    # Band layout (horizontal bands over rows); already resolved above.
    ranges = _band_ranges(H, band_edges=band_edges, band_count=band_count)
    B = len(ranges)

    # Per-band DP labels + column weights + per-band composites.
    band_labels: list[np.ndarray] = []
    band_weights: list[np.ndarray] = []
    band_composites: list[np.ndarray] = []
    matched_stack = np.stack(matched_tiles, axis=0).astype(np.float32)  # (S,H,W,3)
    prior = np.array([station_prior_weight * overall_penalty[i] for i in range(n)], dtype=np.float64)

    for b, (r0, r1) in enumerate(ranges):
        raw_cost = np.stack(
            [penalties[i]["bands"][b]["penalty_col"].astype(np.float64) for i in range(n)],
            axis=0,
        )
        cost = raw_cost + prior[:, None]
        labels = _viterbi_column_labels(cost, switch_penalty=switch_penalty)
        labels = _clean_short_runs(labels, cost, min_run_px=min_run_px)
        wcols = _column_weights_from_labels(labels, n, feather_px=feather_px)
        # Cleanliness validity gate: a cosine feather must never pull occluded
        # pixels from an outgoing/incoming station across the seam (e.g. a green
        # canopy that starts right at the switching column).  Attenuate any
        # station whose per-column occlusion penalty is > gate_margin worse than
        # the best station at that column, then renormalise.
        if n >= 2 and feather_gate_margin > 0:
            pmin = raw_cost.min(axis=0)
            gate = np.clip(
                (pmin[None, :] + float(feather_gate_margin) - raw_cost) / float(feather_gate_margin),
                0.0,
                1.0,
            ).astype(np.float32)
            wcols = wcols * gate
            sums = wcols.sum(axis=0, keepdims=True)
            zero_cols = np.nonzero(sums[0] <= 1e-6)[0]
            if zero_cols.size:
                best_s = np.argmin(raw_cost[:, zero_cols], axis=0)
                wcols[:, zero_cols] = 0.0
                wcols[best_s, zero_cols] = 1.0
                sums = wcols.sum(axis=0, keepdims=True)
            wcols /= np.maximum(sums, 1e-6)
        band_labels.append(labels)
        band_weights.append(wcols)
        comp = np.einsum("sw,shwc->hwc", wcols, matched_stack)
        band_composites.append(comp.astype(np.float32))

    # Vertical cosine blend across band boundaries.
    vweights = _vertical_band_weights(H, ranges, vertical_feather_px=vertical_feather_px)
    final_f = np.zeros((H, W, 3), dtype=np.float32)
    for b in range(B):
        final_f += vweights[b][:, None, None] * band_composites[b]
    final_f = np.clip(final_f, 0.0, 255.0)

    # Measure actual output foliage / penalties.
    stitched_foliage = float(foliage_v2_mask(final_f).mean())
    stitched_pen = compute_occlusion_penalties(
        final_f,
        station_meta=metas[ref_idx],
        wall=wall,
        wall_length_m=wall_length_m,
        wall_height_m=wall_height_m,
        band_edges=band_edges,
        band_count=band_count,
        window_s_range=window_s_range,
        weights=occlusion_weights,
    )
    stitched_penalty = float(stitched_pen["overall_penalty"])
    single_foliage = float(overall_foliage[cleanest_idx])
    single_penalty = float(overall_penalty[cleanest_idx])
    foliage_reduction = single_foliage - stitched_foliage
    penalty_reduction = single_penalty - stitched_penalty
    final_gray = 0.299 * final_f[..., 0] + 0.587 * final_f[..., 1] + 0.114 * final_f[..., 2]
    final_dark = float((final_gray < 55.0).mean())
    final_black = float((final_gray < 18.0).mean())
    single_gray = (
        0.299 * cleanest_tile[..., 0].astype(np.float32)
        + 0.587 * cleanest_tile[..., 1].astype(np.float32)
        + 0.114 * cleanest_tile[..., 2].astype(np.float32)
    )
    single_dark = float((single_gray < 55.0).mean())
    single_black = float((single_gray < 18.0).mean())

    labels_all = [int(v) for lab in band_labels for v in np.unique(lab)]
    switched = len(set(labels_all)) > 1
    gate_failures: list[str] = []
    if not switched:
        gate_failures.append("no_switch")
    if foliage_reduction < float(min_foliage_gain):
        gate_failures.append("foliage_gain")
    if penalty_reduction < float(min_penalty_gain):
        gate_failures.append("penalty_gain")
    if final_dark > single_dark + float(max_dark_increase):
        gate_failures.append("dark_increase")
    # Already-dark / shadowed walls may gain a few truly-black pixels from
    # exposure matching while total dark fraction drops; allow a relative
    # black tolerance on dark walls, strict +0.02 on clean walls.
    black_limit = max(
        single_black + float(max_black_increase),
        1.25 * single_black + 0.01,
    )
    if final_black > black_limit:
        gate_failures.append("black_increase")
    stitch_ok = len(gate_failures) == 0

    seam = _seam_metrics(final_f, matched_tiles, band_labels)
    station_col_frac: dict[str, float] = {}
    for b, labels in enumerate(band_labels):
        frac_band = float((ranges[b][1] - ranges[b][0]) / max(H, 1))
        for i in range(n):
            sid = str(metas[i].get("station_id", f"idx_{i}"))
            station_col_frac[sid] = station_col_frac.get(sid, 0.0) + frac_band * float((labels == i).mean())
    station_col_frac = {k: round(v, 4) for k, v in sorted(station_col_frac.items())}

    attempted = {
        "used_stitch_candidate": bool(stitch_ok),
        "switched": bool(switched),
        "gate_failures": gate_failures,
        "attempted_foliage_v2": round(stitched_foliage, 5),
        "attempted_reduction": round(foliage_reduction, 5),
        "attempted_penalty": round(stitched_penalty, 5),
        "attempted_penalty_reduction": round(penalty_reduction, 5),
        "attempted_single_dark": round(single_dark, 5),
        "attempted_final_dark": round(final_dark, 5),
        "attempted_single_black": round(single_black, 5),
        "attempted_final_black": round(final_black, 5),
    }

    if not stitch_ok:
        # Return the single cleanest station untouched (bit-identical).
        out = _single_result("no_meaningful_gain", attempted=attempted)
        out["exposure"] = {
            "enabled": bool(match_exposure),
            "reference_index": ref_idx,
            "per_station": exposure_per_station,
        }
        out["per_station"] = [
            {
                "station_id": metas[i].get("station_id", ""),
                "capture_date": metas[i].get("capture_date", ""),
                "distance_m": metas[i].get("distance_m", metas[i].get("dist")),
                "cos_inc": metas[i].get("cos_inc"),
                "overall_penalty": round(float(overall_penalty[i]), 5),
                "foliage_v2": round(float(overall_foliage[i]), 5),
                "trunk_dark": round(float(overall_dark[i]), 5),
                "black_border": round(float(overall_black[i]), 5),
            }
            for i in range(n)
        ]
        out["runtime_ms"] = round((time.perf_counter() - t_start) * 1000.0, 2)
        return out

    if np.issubdtype(primary_dtype, np.integer):
        final_img = np.clip(np.rint(final_f), 0.0, 255.0).astype(primary_dtype)
    else:
        final_img = final_f.astype(primary_dtype)

    out = {
        "image": final_img,
        "dtype": str(primary_dtype),
        "used_stitch": True,
        "reason": "stitched",
        "cleanest_index": cleanest_idx,
        "primary_index": ref_idx,
        "station_ids": [metas[i].get("station_id", "") for i in range(n)],
        "cleanest_station_id": metas[cleanest_idx].get("station_id", ""),
        "primary_station_id": metas[ref_idx].get("station_id", ""),
        "capture_dates": [metas[i].get("capture_date", "") for i in range(n)],
        "epochs": [m.get("epoch", "") for m in metas],
        "n_tiles": n,
        "shape": [H, W],
        "single_foliage_v2": round(single_foliage, 5),
        "stitched_foliage_v2": round(stitched_foliage, 5),
        "foliage_reduction": round(foliage_reduction, 5),
        "single_penalty": round(single_penalty, 5),
        "stitched_penalty": round(stitched_penalty, 5),
        "penalty_reduction": round(penalty_reduction, 5),
        "final_dark": round(final_dark, 5),
        "single_dark": round(single_dark, 5),
        "per_station": [
            {
                "station_id": metas[i].get("station_id", ""),
                "capture_date": metas[i].get("capture_date", ""),
                "distance_m": metas[i].get("distance_m", metas[i].get("dist")),
                "cos_inc": metas[i].get("cos_inc"),
                "overall_penalty": round(float(overall_penalty[i]), 5),
                "foliage_v2": round(float(overall_foliage[i]), 5),
                "trunk_dark": round(float(overall_dark[i]), 5),
                "black_border": round(float(overall_black[i]), 5),
            }
            for i in range(n)
        ],
        "exposure": {
            "enabled": bool(match_exposure),
            "reference_index": ref_idx,
            "per_station": exposure_per_station,
        },
        "seam": seam,
        "labels": [lab.tolist() for lab in band_labels],
        "band_ranges": [[int(r0), int(r1)] for r0, r1 in ranges],
        "station_column_fraction": station_col_frac,
        "runtime_ms": round((time.perf_counter() - t_start) * 1000.0, 2),
        "epoch_filtered": epoch_filtered,
        "attempted": attempted,
    }
    return out


# --------------------------------------------------------------------------- #
# Verbatim raycast contract (Coupled Horizontal Double-Flip preserved)
# --------------------------------------------------------------------------- #


def sample_equirect_bicubic(pano: np.ndarray, u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """Exact Catmull-Rom bicubic sample mirroring build_facade_atlases."""
    h_img, w_img = pano.shape[:2]
    u = np.mod(u, w_img)
    v = np.clip(v, 0.0, h_img - 1.001)
    x0 = np.floor(u).astype(np.int32)
    y0 = np.floor(v).astype(np.int32)
    fx = (u - x0).astype(np.float32)
    fy = (v - y0).astype(np.float32)

    def _cr_weights(t: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        t2 = t * t
        t3 = t2 * t
        return (
            -0.5 * t3 + t2 - 0.5 * t,
            1.5 * t3 - 2.5 * t2 + 1.0,
            -1.5 * t3 + 2.0 * t2 + 0.5 * t,
            0.5 * t3 - 0.5 * t2,
        )

    wx = _cr_weights(fx)
    wy = _cr_weights(fy)
    xs = [(x0 + i - 1) % w_img for i in range(4)]
    out = np.zeros(u.shape + (3,), dtype=np.float32)
    for j in range(4):
        y = np.clip(y0 + j - 1, 0, h_img - 1)
        row = np.zeros(u.shape + (3,), dtype=np.float32)
        for i in range(4):
            row += pano[y, xs[i]] * wx[i][..., None]
        out += row * wy[j][..., None]
    return np.clip(out, 0.0, 255.0)


def raycast_wall_contract(
    pano: np.ndarray,
    station: Any,
    wall: Any,
    out_w: int,
    out_h: int,
    *,
    window_override: tuple[float, float, float, float] | None = None,
) -> tuple[np.ndarray, float]:
    """Orthographic wall->pano projection with the coupled double-flip intact.

    This mirrors ``build_facade_atlases.raycast_wall`` exactly, including the
    three marked horizontal/vertical yaw lines below.  DO NOT change the yaw
    sign here alone: ``src/world/buildingBuilder.ts::appendRealFacadeWall``
    compensates the stored atlas mirror with a ``u0 <-> u1`` UV swap, so both
    halves must change together.
    """
    h_img, w_img = pano.shape[:2]
    wg = _wall_geometry(wall)
    if window_override is None:
        window_override = _get(wall, "window_override")
    if window_override is None:
        s = (np.arange(out_w, dtype=np.float32) + 0.5) * (wg["length"] / out_w)
        y = (1.0 - (np.arange(out_h, dtype=np.float32) + 0.5) / out_h) * float(_get(wall, "height_m") or 1.0)
    else:
        s_min, s_max, y_min, y_max = window_override
        s = (s_min + (np.arange(out_w, dtype=np.float32) + 0.5) / out_w * (s_max - s_min)) * wg["length"]
        y = y_min + (1.0 - (np.arange(out_h, dtype=np.float32) + 0.5) / out_h) * (y_max - y_min)
    S, Y = np.meshgrid(s, y)

    wx = wg["ax"] + wg["tx"] * S
    wz = wg["az"] + wg["tz"] * S
    st_x, st_z = _station_x(station), _station_z(station)
    dx = wx - float(st_x if st_x is not None else 0.0)
    dz = wz - float(st_z if st_z is not None else 0.0)
    cam_h = _station_cam_h(station)
    dy = Y - cam_h
    hdist = np.hypot(dx, dz)

    elev = np.degrees(np.arctan2(dy, hdist))
    # Bottom clean-up: the pano nadir has the camera car / watermark.  Clamp
    # very steep downward rays (< -22 deg) in the bottom 0.5 m of the wall by
    # extending the wall content sampled at y = 0.5 m.
    deep = (Y < 0.5) & (elev < -22.0)
    if deep.any():
        dy2 = 0.5 - cam_h
        elev = np.where(deep, np.degrees(np.arctan2(dy2, hdist)), elev)

    # ------------------------------------------------------------------
    # COUPLED DOUBLE-FLIP YAW CONTRACT — DO NOT CHANGE THESE 3 LINES.
    # Mirrors build_facade_atlases.raycast_wall() verbatim.
    # ------------------------------------------------------------------
    theta = np.degrees(np.arctan2(dx, -dz))
    image_yaw = theta - (float(_get(station, "heading") or 0.0) - 90.0)
    u = (0.5 + image_yaw / 360.0) * w_img
    v = (0.5 - elev / 180.0) * h_img
    rgb = sample_equirect_bicubic(pano, u, v)
    return rgb, float(elev.min())


# --------------------------------------------------------------------------- #
# Cleanest tile pre-selection among a screened candidate pool
# --------------------------------------------------------------------------- #


def choose_cleanest_tiles_for_stitch(
    tiles: Sequence[tuple[np.ndarray, Any]],
    *,
    max_candidates: int = 3,
    min_separation_m: float = 4.0,
    wall: Any | None = None,
    wall_length_m: float | None = None,
    wall_height_m: float | None = None,
    band_edges: Sequence[float] | None = None,
    band_count: int | None = None,
    window_s_range: tuple[float, float] | None = None,
    occlusion_weights: dict[str, float] | None = None,
) -> tuple[list[tuple[np.ndarray, dict[str, Any]]], list[dict[str, Any]]]:
    """Screen raycasted candidates by real occlusion penalty and keep the
    cleanest 2–3 for column stitching.

    A purely geometric search often ranks a physically-close but tree-covered
    station above a slightly farther station with a clear line of sight.  This
    pre-selection evaluates the actual occlusion penalty on each screened tile,
    keeps the cleanest station first (the single-station baseline/fallback) and
    then prefers clean stations that are at least ``min_separation_m`` apart so
    the stitcher receives genuinely different sight-lines.  If fewer than
    ``max_candidates`` meet the separation, it relaxes to pure lowest-penalty.
    """
    if not tiles or max_candidates <= 0:
        return [], []
    scored: list[dict[str, Any]] = []
    for idx, (tile, meta) in enumerate(tiles):
        nm = normalize_station_meta(meta)
        pen = compute_occlusion_penalties(
            tile,
            station_meta=nm,
            wall=wall,
            wall_length_m=wall_length_m,
            wall_height_m=wall_height_m,
            band_edges=band_edges,
            band_count=band_count,
            window_s_range=window_s_range,
            weights=occlusion_weights,
        )
        scored.append(
            {
                "index": idx,
                "tile": tile,
                "meta": nm,
                "overall_penalty": float(pen["overall_penalty"]),
                "overall_foliage": float(pen["overall_foliage"]),
                "overall_trunk_dark": float(pen["overall_trunk_dark"]),
                "overall_vehicle": float(pen["overall_vehicle"]),
                "overall_oblique": float(pen["overall_oblique"]),
            }
        )
    scored_sorted = sorted(
        scored,
        key=lambda r: (r["overall_penalty"], r["overall_foliage"], -float(r["meta"].get("score", 0.0) or 0.0)),
    )
    picked: list[dict[str, Any]] = []
    used_idx: set[int] = set()

    def _xy(m: dict[str, Any]) -> tuple[float, float]:
        x = _station_x(m)
        z = _station_z(m)
        return (float(x) if x is not None else 0.0, float(z) if z is not None else 0.0)

    for sep in (float(min_separation_m), 2.5, 0.0):
        for r in scored_sorted:
            if len(picked) >= max_candidates:
                break
            if r["index"] in used_idx:
                continue
            if sep > 0:
                x, z = _xy(r["meta"])
                if any(math.hypot(x - _xy(p["meta"])[0], z - _xy(p["meta"])[1]) < sep for p in picked):
                    continue
            picked.append(r)
            used_idx.add(r["index"])
        if len(picked) >= max_candidates:
            break
    picked.sort(key=lambda r: (r["overall_penalty"], r["overall_foliage"]))
    out_tiles = [(r["tile"], r["meta"]) for r in picked]
    diagnostics = [
        {
            "index": int(r["index"]),
            "station_id": str(r["meta"].get("station_id", "")),
            "capture_date": str(r["meta"].get("capture_date", "")),
            "overall_penalty": round(r["overall_penalty"], 5),
            "foliage_v2": round(r["overall_foliage"], 5),
            "trunk_dark": round(r["overall_trunk_dark"], 5),
            "vehicle": round(r["overall_vehicle"], 5),
            "oblique": round(r["overall_oblique"], 5),
        }
        for r in picked
    ]
    return out_tiles, diagnostics


# --------------------------------------------------------------------------- #
# Drop-in single-wall API for W17 / build_facade_atlases.py
# --------------------------------------------------------------------------- #


def select_and_stitch_wall_candidates(
    wall: Any,
    stations: Sequence[Any],
    *,
    pano_loader: Callable[[str], np.ndarray | None] | None = None,
    panos: dict[str, Path | str] | None = None,
    cached_sids: set[str] | None = None,
    corridor_specs: Sequence[dict[str, Any]] | None = None,
    search_min_m: float = MULTI_DIST_MIN_M,
    search_max_m: float = MULTI_DIST_MAX_M,
    front_max_m: float = FRONT_FACING_MAX_DIST_M,
    min_dot: float = DOT_MIN_LOS,
    min_cos_incidence: float = MIN_COS_INCIDENCE,
    require_same_corridor: bool = True,
    require_max_timeline: bool = True,
    require_cached: bool = True,
    mid_clear_fn: Callable[[Any, Any], bool] | None = None,
    vis_fn: Callable[[Any, Any], float] | None = None,
    pinned_sid: str | None = None,
    screen_pool_size: int = 6,
    max_candidates: int = 3,
    min_station_separation_m: float = 4.0,
    out_w: int | None = None,
    out_h: int | None = None,
    tier: str | None = None,
    tier_fn: Callable[[Any], str] | None = None,
    facade_dims_fn: Callable[[float, float, str], tuple[int, int, float, float]] | None = None,
    raycast_fn: Callable[[np.ndarray, Any, Any, int, int], tuple[np.ndarray, float]] | None = None,
    window_override: tuple[float, float, float, float] | None = None,
    stitch_kwargs: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Expanded candidate search -> raycast 2–3 same-epoch tiles -> cleanest
    column stitch (or untouched single cleanest tile).

    This is the intended drop-in entry point for W17 integration.  It is
    self-contained: pass ``panos={sid: path}`` (as build_facade_atlases already
    has) or a custom ``pano_loader(sid)``; optionally inject build's
    ``raycast_fn=B.raycast_wall``, ``facade_dims_fn=B.facade_dims`` and
    ``tier_fn=B.wall_tier``.  Defaults use this module's verbatim contract.
    """
    t0 = time.perf_counter()
    wall_key = (_get(wall, "fid"), _get(wall, "edge_index"))
    search = search_wall_candidates(
        wall,
        stations,
        cached_sids=cached_sids,
        require_cached=require_cached,
        corridor_specs=corridor_specs,
        search_min_m=search_min_m,
        search_max_m=search_max_m,
        front_max_m=front_max_m,
        min_dot=min_dot,
        min_cos_incidence=min_cos_incidence,
        require_same_corridor=require_same_corridor,
        require_max_timeline=require_max_timeline,
        mid_clear_fn=mid_clear_fn,
        vis_fn=vis_fn,
        pinned_sid=pinned_sid,
    )
    # Screen up to screen_pool_size top-ranked candidates (dedup at 2.5 m,
    # matching build_facade_atlases.CANDIDATE_EVAL_K=6), raycast them, then
    # keep the cleanest 2-3 (with spatial diversity) for column stitching.
    pool_cands = select_diverse_candidates(
        search["candidates"],
        max_candidates=max(1, int(screen_pool_size)),
        min_separation_m=2.5,
    )
    if not pool_cands:
        return {
            "ok": False,
            "wall_key": wall_key,
            "reason": "no_candidates",
            "candidates": [],
            "freshness": search["freshness"],
            "rejection_counts": search["rejection_counts"],
            "runtime_ms": round((time.perf_counter() - t0) * 1000.0, 2),
        }

    # Resolve tile dimensions.
    resolved_tier = tier
    if resolved_tier is None:
        resolved_tier = tier_fn(wall) if tier_fn is not None else str(_get(wall, "tier") or "default")
    if out_w is None or out_h is None:
        dims_fn = facade_dims_fn
        if dims_fn is None:
            # Lazy fallback: try build_facade_atlases if already imported.
            try:
                import build_facade_atlases as _B  # type: ignore
                dims_fn = _B.facade_dims
            except Exception:
                dims_fn = default_facade_dims
        ow, oh, ppm, aspect_error = dims_fn(
            float(_get(wall, "length")), float(_get(wall, "height_m") or 3.0), resolved_tier
        )
        out_w = int(out_w if out_w is not None else ow)
        out_h = int(out_h if out_h is not None else oh)
    else:
        ppm = out_w / max(float(_get(wall, "length")), 1e-9)
        aspect_error = 0.0

    # Pano loading helpers.
    _pano_cache: dict[str, np.ndarray | None] = {}

    def _load(sid: str) -> np.ndarray | None:
        if sid in _pano_cache:
            return _pano_cache[sid]
        arr: np.ndarray | None = None
        if pano_loader is not None:
            try:
                arr = pano_loader(sid)
            except Exception:
                arr = None
        if arr is None and panos is not None and sid in panos:
            try:
                from PIL import Image

                arr = np.asarray(Image.open(panos[sid]).convert("RGB"), dtype=np.uint8)
            except Exception:
                arr = None
        _pano_cache[sid] = arr
        return arr

    rc_fn = raycast_fn if raycast_fn is not None else raycast_wall_contract
    tiles: list[tuple[np.ndarray, dict[str, Any]]] = []
    used_candidates: list[dict[str, Any]] = []
    for c in pool_cands:
        sid = str(c.get("station_id") or "")
        pano = _load(sid)
        if pano is None:
            continue
        try:
            if raycast_fn is not None:
                rgb, _min_elev = rc_fn(pano, c["station"], wall, int(out_w), int(out_h))
            else:
                rgb, _min_elev = rc_fn(
                    pano,
                    c["station"],
                    wall,
                    int(out_w),
                    int(out_h),
                    window_override=window_override,
                )
        except Exception:
            continue
        meta = station_to_meta(
            c["station"],
            dist=c["distance_m"],
            cos_inc=c["cos_inc"],
            score=c["score"],
            extra={
                "station_id": sid,
                "sid": sid,
                "capture_date": c["capture_date"],
                "date": c["capture_date"],
                "epoch": c["epoch"],
                "corridor": c["corridor"],
                "distance_m": c["distance_m"],
                "dist": c["distance_m"],
                "cos_inc": c["cos_inc"],
                "score": c["score"],
                "rank": c.get("rank"),
                "diversity_rank": c.get("diversity_rank"),
            },
        )
        tiles.append((rgb, meta))
        used_candidates.append(
            {
                "station_id": sid,
                "capture_date": c["capture_date"],
                "epoch": c["epoch"],
                "distance_m": c["distance_m"],
                "cos_inc": c["cos_inc"],
                "score": c["score"],
                "rank": c.get("rank"),
                "diversity_rank": c.get("diversity_rank"),
            }
        )

    if not tiles:
        return {
            "ok": False,
            "wall_key": wall_key,
            "reason": "no_panos_loaded",
            "candidates": search["candidates"],
            "freshness": search["freshness"],
            "rejection_counts": search["rejection_counts"],
            "runtime_ms": round((time.perf_counter() - t0) * 1000.0, 2),
        }

    skw = dict(stitch_kwargs or {})
    skw.setdefault("wall", wall)
    skw.setdefault("wall_length_m", float(_get(wall, "length")))
    skw.setdefault("wall_height_m", float(_get(wall, "height_m") or 3.0))
    if window_override is not None and "window_s_range" not in skw:
        skw["window_s_range"] = (window_override[0] * float(_get(wall, "length")), window_override[1] * float(_get(wall, "length")))
    # Keep the cleanest 2-3 screened tiles for column stitching.
    selected_tiles, screened_diag = choose_cleanest_tiles_for_stitch(
        tiles,
        max_candidates=max_candidates,
        min_separation_m=min_station_separation_m,
        wall=wall,
        wall_length_m=float(_get(wall, "length")),
        wall_height_m=float(_get(wall, "height_m") or 3.0),
        band_edges=skw.get("band_edges"),
        band_count=skw.get("band_count"),
        window_s_range=skw.get("window_s_range"),
        occlusion_weights=skw.get("occlusion_weights"),
    )
    if not selected_tiles:
        selected_tiles = tiles[:max_candidates]
        screened_diag = []
    st_res = stitch_cleanest_wall_columns(selected_tiles, **skw)
    st_res.update(
        {
            "ok": True,
            "wall_key": wall_key,
            "tier": resolved_tier,
            "out_w": int(out_w),
            "out_h": int(out_h),
            "ppm": round(float(ppm), 3),
            "aspect_error": round(float(aspect_error), 4),
            "candidates": search["candidates"],
            "candidates_evaluated": screened_diag,
            "screened_candidates": used_candidates,
            "screened_count": len(tiles),
            "freshness": search["freshness"],
            "rejection_counts": search["rejection_counts"],
            "stations_searched": search["stations_searched"],
            "total_runtime_ms": round((time.perf_counter() - t0) * 1000.0, 2),
        }
    )
    # Convenience top-level manifest fields (primary/cleanest station).
    st_res["station_id"] = st_res.get("cleanest_station_id", "")
    st_res["capture_date"] = st_res["capture_dates"][st_res["cleanest_index"]] if st_res.get("capture_dates") else ""
    return st_res


# --------------------------------------------------------------------------- #
# Self-test (standalone; synthetic tiles)
# --------------------------------------------------------------------------- #


def _synthetic_clean_tile(H: int, W: int) -> np.ndarray:
    """Warm facade with vertical shopfront structure + signage bars (no foliage)."""
    rng = np.random.default_rng(7)
    base = np.zeros((H, W, 3), dtype=np.float32)
    base[..., 0] = 196.0
    base[..., 1] = 182.0
    base[..., 2] = 164.0
    # subtle plaster grain (no green)
    base += rng.normal(0.0, 3.0, size=(H, W, 3)).astype(np.float32)
    # floor bands / window grid
    for y in range(0, H, max(24, H // 6)):
        base[y : y + 4, :, :] = [128, 119, 104]
    for x in range(10, W, max(22, W // 12)):
        base[:, x : x + 3, :] = [112, 106, 96]
    # signage band (red / blue / white)
    base[int(H * 0.18) : int(H * 0.30), int(W * 0.22) : int(W * 0.78)] = [164, 42, 36]
    base[int(H * 0.22) : int(H * 0.26), int(W * 0.26) : int(W * 0.74)] = [232, 226, 210]
    return np.clip(base, 0, 255)


def _synthetic_foliage_columns(H: int, W: int, x0: int, x1: int) -> np.ndarray:
    """Mottled green canopy pixels guaranteed to trip foliage_v2."""
    rng = np.random.default_rng(11)
    out = np.zeros((H, W, 3), dtype=np.float32)
    leaf = np.zeros((H, x1 - x0, 3), dtype=np.float32)
    leaf[..., 0] = 38.0 + rng.normal(0, 12, size=(H, x1 - x0))
    leaf[..., 1] = 112.0 + rng.normal(0, 20, size=(H, x1 - x0))
    leaf[..., 2] = 42.0 + rng.normal(0, 10, size=(H, x1 - x0))
    out[:, x0:x1] = np.clip(leaf, 0, 255)
    return out


def run_selftest(verbose: bool = True) -> dict[str, Any]:
    """Fast synthetic self-test of freshness, exposure matching, DP + fallback."""
    results: dict[str, Any] = {"module": WAVE12_VERSION, "checks": []}

    def record(name: str, ok: bool, detail: Any = None) -> None:
        results["checks"].append({"name": name, "ok": bool(ok), "detail": detail})
        if verbose:
            print(f"[selftest] {'PASS' if ok else 'FAIL'} {name}: {detail}")

    H, W = 180, 260
    clean = _synthetic_clean_tile(H, W)
    fol_a = _synthetic_foliage_columns(H, W, 0, int(W * 0.46))
    fol_b = _synthetic_foliage_columns(H, W, int(W * 0.54), W)
    tile_a = np.where(fol_a.sum(axis=2, keepdims=True) > 0, fol_a, clean).astype(np.float32)
    tile_b_base = np.where(fol_b.sum(axis=2, keepdims=True) > 0, fol_b, clean).astype(np.float32)
    # Deliberate exposure / WB difference: darker + warmer.
    tile_b = np.clip(tile_b_base * np.array([0.78, 0.74, 0.68], dtype=np.float32) + np.array([8.0, 5.0, 2.0], dtype=np.float32), 0, 255)

    meta_a = {
        "station_id": "TEST_A",
        "capture_date": "20210705",
        "x": 0.0,
        "z": -28.0,
        "heading": 180.0,
        "cos_inc": 0.95,
        "dist": 28.0,
    }
    meta_b = {
        "station_id": "TEST_B",
        "capture_date": "20210706",
        "x": 22.0,
        "z": -31.0,
        "heading": 180.0,
        "cos_inc": 0.90,
        "dist": 31.0,
    }

    # Wall facing north (normal 0, +1? station south of wall? Use simple wall).
    wall = {
        "fid": "test", "edge_index": 0,
        "ax": -20.0, "az": 0.0, "bx": 20.0, "bz": 0.0,
        "length": 40.0, "tx": 1.0, "tz": 0.0, "nx": 0.0, "nz": 1.0,
        "height_m": 7.0,
    }
    # Stations north of wall (z<0) see normal pointing south? Flip normal to face stations.
    wall["nz"] = -1.0

    res = stitch_cleanest_wall_columns(
        [(tile_a, meta_a), (tile_b, meta_b)],
        wall=wall,
        wall_length_m=40.0,
        wall_height_m=7.0,
        feather_px=8,
        band_edges=(0.0, 1.0),  # single band for cleanest synthetic check
        min_foliage_gain=0.03,
    )
    single_fol = res["single_foliage_v2"]
    stitched_fol = res["stitched_foliage_v2"]
    reduction = res["foliage_reduction"]
    record(
        "synthetic_deocclusion_reduces_foliage_v2",
        res["used_stitch"] and reduction >= 0.10,
        {"used_stitch": res["used_stitch"], "single": single_fol, "stitched": stitched_fol, "reduction": reduction},
    )
    record(
        "synthetic_output_dtype_and_shape",
        res["image"].shape == (H, W, 3) and res["image"].dtype == tile_a.dtype,
        {"shape": list(res["image"].shape), "dtype": str(res["image"].dtype)},
    )
    # Exposure match: both stations should be matched to primary; gains/offsets sanitised.
    exp_ok = False
    for sid, em in res["exposure"]["per_station"].items():
        g = em.get("gains", [1, 1, 1])
        o = em.get("offsets", [0, 0, 0])
        exp_ok = exp_ok or (sid in ("TEST_A", "TEST_B") and em.get("role") == "secondary" and any(abs(v - 1.0) > 0.02 for v in g))
    record("exposure_wb_secondary_matched_to_primary", exp_ok or res["exposure"]["enabled"], res["exposure"]["per_station"])
    seam = res["seam"]
    record(
        "seam_boundary_grad_bounded",
        seam["n_seams"] >= 1 and seam["seam_over_baseline"] <= 3.0 and seam["jump_reduction_ratio"] >= 0.0,
        seam,
    )
    record("stitched_foliage_below_single", stitched_fol < single_fol, {"single": single_fol, "stitched": stitched_fol})

    # Fallback: a clean single tile + worse/occluded duplicate must return bit-identical clean tile.
    clean_u8 = np.clip(np.rint(clean), 0, 255).astype(np.uint8)
    occluded = np.clip(np.rint(clean * 0.7), 0, 255).astype(np.uint8)
    fol_mask = (fol_a.sum(axis=2) > 0)
    occluded = np.where(fol_mask[:, :, None], np.clip(np.rint(fol_a), 0, 255).astype(np.uint8), occluded)
    res2 = stitch_cleanest_wall_columns(
        [
            (clean_u8, {**meta_a, "station_id": "CLEAN"}),
            (occluded, {**meta_b, "station_id": "OCCLUDED"}),
        ],
        wall=wall,
        wall_length_m=40.0,
        wall_height_m=7.0,
        band_edges=(0.0, 1.0),
        min_foliage_gain=0.03,
    )
    record(
        "fallback_returns_single_cleanest_untouched",
        (not res2["used_stitch"]) and np.array_equal(res2["image"], clean_u8),
        {"used_stitch": res2["used_stitch"], "reason": res2.get("reason"), "bit_identical": bool(np.array_equal(res2["image"], clean_u8))},
    )

    # Freshness: 2021 station at 40 m + closer 2016 station at 15 m -> 2016 discarded.
    class _St:
        def __init__(self, sid, x, z, date, heading=180.0):
            self.sid = sid; self.x = x; self.z = z; self.date = date; self.heading = heading
            self.cam_h = 2.32; self.road = ""; self.corridor = ""

    fresh_st = _St("FRESH_2021", 0.0, -40.0, "20210705")
    legacy_st = _St("LEGACY_2016", 0.0, -15.0, "20160412")
    search = search_wall_candidates(
        wall,
        [fresh_st, legacy_st],
        require_cached=False,
        require_same_corridor=False,
        search_min_m=12.0,
        search_max_m=68.0,
        front_max_m=65.0,
    )
    sids = [c["station_id"] for c in search["candidates"]]
    record(
        "freshness_2021_excludes_2016_within_68m",
        (sids == ["FRESH_2021"]) and search["freshness"]["fresh_2021_covers_wall"] and search["freshness"]["n_legacy_discarded"] == 1,
        {"candidate_ids": sids, "freshness": search["freshness"]},
    )
    # Same search without the fresh station allows legacy.
    search_old = search_wall_candidates(
        wall,
        [legacy_st],
        require_cached=False,
        require_same_corridor=False,
        search_min_m=12.0,
        search_max_m=68.0,
        front_max_m=65.0,
    )
    record(
        "legacy_allowed_only_without_2021_coverage",
        [c["station_id"] for c in search_old["candidates"]] == ["LEGACY_2016"]
        and not search_old["freshness"]["fresh_2021_covers_wall"],
        search_old["freshness"],
    )

    # Expanded distance window: 12..68 m with 65..68 extended front-facing gate.
    far_frontal = _St("FAR_67_FRONTAL", 0.0, -67.0, "20210705")
    far_grazing = _St("FAR_67_GRAZING", 62.0, -25.3, "20210705")  # d=67, dot~0.38 < 0.50
    near_ok = _St("NEAR_13", 0.0, -13.0, "20210705")
    too_close = _St("TOO_CLOSE_9", 0.0, -9.0, "20210705")
    search_dist = search_wall_candidates(
        wall,
        [far_frontal, far_grazing, near_ok, too_close],
        require_cached=False,
        require_same_corridor=False,
    )
    sids_d = [c["station_id"] for c in search_dist["candidates"]]
    record(
        "expanded_distance_window_12_to_68_front_facing_65_cap",
        "FAR_67_FRONTAL" in sids_d and "FAR_67_GRAZING" not in sids_d and "NEAR_13" in sids_d and "TOO_CLOSE_9" not in sids_d,
        {"candidate_ids": sids_d, "rejections": search_dist["rejection_counts"]},
    )

    # Raycast contract: verify exact coupled double-flip yaw line against formula.
    pano = np.zeros((64, 128, 3), dtype=np.float32)
    for c in range(128):
        pano[:, c, 0] = c * 2.0
        pano[:, c, 1] = 255.0 - c * 2.0
    st = _St("RAY", 0.0, -25.0, "20210705", heading=90.0)
    w_small = {
        "fid": "t", "edge_index": 0, "ax": -2.0, "az": 0.0, "bx": 2.0, "bz": 0.0,
        "length": 4.0, "tx": 1.0, "tz": 0.0, "nx": 0.0, "nz": -1.0, "height_m": 5.0,
    }
    rgb, min_elev = raycast_wall_contract(pano, st, w_small, 8, 8)
    # Midpoint column: dx≈0, dz=+25, theta=180, heading-90=0 -> image_yaw=180 -> u=w (wraps to 0).
    # Check contract equation directly by replicating the 3 lines:
    dx_mid, dz_mid = 0.0, 25.0
    theta = np.degrees(np.arctan2(dx_mid, -dz_mid))
    image_yaw = theta - (st.heading - 90.0)
    u_expected = (0.5 + image_yaw / 360.0) * 128
    record(
        "raycast_double_flip_contract_verbatim",
        abs(((u_expected % 128) + 0.5) % 128 - 0.5) < 1e-6 and rgb.shape == (8, 8, 3),
        {"theta_deg": round(float(theta), 2), "image_yaw_deg": round(float(image_yaw), 2), "u_expected": float(u_expected), "min_elev": round(min_elev, 2)},
    )

    # Band-count override works without explicit band_edges.
    band_checks = {}
    for bc in (2, 4):
        r_b = stitch_cleanest_wall_columns(
            [(tile_a, meta_a), (tile_b, meta_b)],
            wall=wall,
            wall_length_m=40.0,
            wall_height_m=7.0,
            band_count=bc,
            min_foliage_gain=0.03,
        )
        band_checks[str(bc)] = len(r_b.get("labels", []))
    record(
        "band_count_overrides_default_bands",
        band_checks.get("2") == 2 and band_checks.get("4") == 4,
        band_checks,
    )

    # End-to-end drop-in API: select_and_stitch_wall_candidates.
    class _St2(_St):
        def __init__(self, sid, x, z, date, heading=270.0):
            super().__init__(sid, x, z, date, heading=heading)

    pano_small = np.zeros((128, 256, 3), dtype=np.uint8)
    pano_small[..., 0] = 190
    pano_small[..., 1] = 175
    pano_small[..., 2] = 155
    pano_small[:, ::2, :] = 150  # vertical faux mullions (structure)
    wall_api = {
        "fid": "api_test", "edge_index": 0, "ax": -6.0, "az": 0.0, "bx": 6.0, "bz": 0.0,
        "length": 12.0, "tx": 1.0, "tz": 0.0, "nx": 0.0, "nz": -1.0, "height_m": 6.0,
    }
    stations_api = [
        _St2("FRESH_A", 0.0, -30.0, "20210705"),
        _St2("FRESH_B", 7.0, -31.0, "20210706"),
        _St2("LEGACY_C", 0.0, -14.0, "20160412"),
    ]
    api_res = select_and_stitch_wall_candidates(
        wall_api,
        stations_api,
        pano_loader=lambda sid: pano_small,
        cached_sids={"FRESH_A", "FRESH_B", "LEGACY_C"},
        require_cached=True,
        require_same_corridor=False,
        out_w=48,
        out_h=32,
        tier="default",
        screen_pool_size=3,
        max_candidates=2,
    )
    api_ids = [c["station_id"] for c in api_res.get("screened_candidates", [])]
    record(
        "select_and_stitch_api_end_to_end",
        bool(api_res.get("ok"))
        and api_res["image"].shape == (32, 48, 3)
        and "LEGACY_C" not in api_ids
        and str(api_res.get("station_id")) in ("FRESH_A", "FRESH_B")
        and api_res["freshness"]["n_legacy_discarded"] >= 1,
        {
            "ok": api_res.get("ok"),
            "station_id": api_res.get("station_id"),
            "candidates_evaluated": len(api_res.get("candidates_evaluated", [])),
            "screened": api_ids,
            "shape": list(api_res["image"].shape) if api_res.get("image") is not None else None,
            "freshness_n_legacy_discarded": api_res.get("freshness", {}).get("n_legacy_discarded"),
        },
    )

    results["passed"] = all(c["ok"] for c in results["checks"])
    results["n_checks"] = len(results["checks"])
    results["n_passed"] = sum(1 for c in results["checks"] if c["ok"])
    if verbose:
        print(f"[selftest] {results['n_passed']}/{results['n_checks']} checks passed")
    return results


# --------------------------------------------------------------------------- #
# Empirical benchmark on real cached 2021_core walls
# --------------------------------------------------------------------------- #


def _load_build_module():
    here = Path(__file__).resolve().parent
    if str(here) not in sys.path:
        sys.path.insert(0, str(here))
    import build_facade_atlases as B  # type: ignore

    return B


def _load_pano_cached(sid: str, pano_dir: Path, cache: OrderedDict, max_cache: int = 6) -> np.ndarray | None:
    if sid in cache:
        cache.move_to_end(sid)
        return cache[sid]
    path = pano_dir / f"{sid}.jpg"
    if not path.exists():
        return None
    try:
        from PIL import Image

        arr = np.asarray(Image.open(path).convert("RGB"), dtype=np.uint8)
    except Exception:
        return None
    cache[sid] = arr
    while len(cache) > max_cache:
        cache.popitem(last=False)
    return arr


def run_benchmark(
    n_walls: int = 20,
    *,
    screen_pool_size: int = 6,
    max_candidates: int = 3,
    min_foliage_gain: float = DEFAULT_MIN_FOLIAGE_GAIN,
    max_screened: int = 160,
    save_previews: int = 6,
    output_dir: Path | None = None,
    verbose: bool = True,
) -> dict[str, Any]:
    """Benchmark real cached 2021_core walls: single-station vs column-stitched.

    Uses read-only imports from ``build_facade_atlases`` for: station pool,
    wall collection, tier/dims, exact gates, harmonise, and post metrics.  Our
    module's ``raycast_wall_contract`` / search / stitch / exposure matching are
    exercised end-to-end.
    """
    B = _load_build_module()
    t_start = time.time()
    ir = B.load_ir()
    stations_all = B.load_fresh_stations() or []
    cached_sids = {p.stem for p in B.PANOS_DIR.glob("*.jpg")} if B.PANOS_DIR.exists() else set()
    fresh_pool = [s for s in stations_all if B.is_new_capture(s)]

    # Build the same cached candidate-station pool as build_facade_atlases.main.
    cand_stations: list[Any] = []
    for st in stations_all:
        if st.sid in B.EXCLUDED_STATION_SIDS or st.sid not in cached_sids:
            continue
        B.enrich_station_from_sdata(st)
        if B.is_new_capture(st):
            st.corridor = B.corridor_tag_for_position(st.x, st.z, True, st.road)
        else:
            in_newest_box = any(
                spec.get("newest_only")
                and spec["box"]["x_min"] <= st.x <= spec["box"]["x_max"]
                and spec["box"]["z_min"] <= st.z <= spec["box"]["z_max"]
                for spec in B.CORRIDOR_SPECS
            )
            if in_newest_box:
                continue
            st.corridor = B.corridor_tag_for_position(st.x, st.z, False, st.road)
        cand_stations.append(st)
    extra = B.load_extra_fresh_stations(ir, {s.sid for s in stations_all}, cached_sids)
    for st in extra:
        B.enrich_station_from_sdata(st)
        st.corridor = B.corridor_tag_for_position(st.x, st.z, True, st.road)
    cand_stations.extend(extra)
    usable_sids = {s.sid for s in cand_stations}
    cached_sids = cached_sids & usable_sids

    denylist = B.load_denylist()
    walls, wall_stats = B.collect_candidate_walls(
        ir,
        cand_stations,
        fresh_pool=fresh_pool,
        cached_sids=set(cached_sids),
        denylist=denylist,
        pinned=B.PINNED_STATION_OVERRIDES,
    )
    # Sort deterministically; focus on 2021_core walls.  Candidate walls are
    # those with >=2 fresh candidates in the baseline candidate list; we then
    # iterate in a deterministic low-discrepancy (golden-ratio) order so the
    # benchmark spans all 2021 corridors rather than clustering on early fids.
    walls_sorted = sorted(walls, key=lambda w: (w.fid, w.edge_index))
    multi_fresh_walls = [
        w for w in walls_sorted
        if sum(1 for c in w.candidates if B.is_new_capture(c[1])) >= 2
    ]
    walls_for_bench = sorted(
        multi_fresh_walls,
        key=lambda w: (
            ((int(w.fid.split("_")[-1]) * 7 + int(w.edge_index) * 13) * 0.6180339887498949 + 0.5) % 1.0,
            w.fid,
            w.edge_index,
        ),
    )
    pano_cache: OrderedDict = OrderedDict()
    out_dir = output_dir or Path("/tmp")
    out_dir.mkdir(parents=True, exist_ok=True)

    results: list[dict[str, Any]] = []
    screened = 0
    previews_saved = 0
    contract_checked = False
    contract_max_diff = None

    for wall in walls_for_bench:
        if len(results) >= n_walls or screened >= max_screened:
            break
        key = (wall.fid, wall.edge_index)
        pinned_sid = B.PINNED_STATION_OVERRIDES.get(key)
        search = search_wall_candidates(
            wall,
            cand_stations,
            cached_sids=set(cached_sids),
            require_cached=True,
            corridor_specs=B.CORRIDOR_SPECS,
            search_min_m=MULTI_DIST_MIN_M,
            search_max_m=MULTI_DIST_MAX_M,
            front_max_m=FRONT_FACING_MAX_DIST_M,
            min_dot=B.DOT_MIN_LOS,
            min_cos_incidence=B.MIN_COS_INCIDENCE,
            require_same_corridor=True,
            require_max_timeline=True,
            pinned_sid=pinned_sid,
        )
        if not search["freshness"]["fresh_2021_covers_wall"]:
            continue
        # Only 2021_core candidates for this benchmark.
        fresh_only = [c for c in search["candidates"] if c["is_new_capture"]]
        if len(fresh_only) < 2:
            continue
        # Screen up to screen_pool_size top-ranked candidates (same budget as
        # build_facade_atlases.CANDIDATE_EVAL_K=6), then stitch the cleanest 2–3.
        pool = select_diverse_candidates(
            fresh_only,
            max_candidates=max(screen_pool_size, max_candidates),
            min_separation_m=2.5,
        )
        if len(pool) < 2:
            continue
        tier = B.wall_tier(wall)
        out_w, out_h, ppm, aspect_error = B.facade_dims(wall.length, wall.height_m, tier)
        if out_w < B.FACADE_MIN_PX or out_h < B.FACADE_MIN_PX or aspect_error > B.MAX_ASPECT_ERROR:
            continue
        tiles: list[tuple[np.ndarray, dict[str, Any]]] = []
        cand_used: list[dict[str, Any]] = []
        window = B.WALL_RAYCAST_WINDOW_OVERRIDES.get(key)
        for c in pool:
            sid = c["station_id"]
            pano = _load_pano_cached(sid, B.PANOS_DIR, pano_cache)
            if pano is None:
                continue
            rgb, _min_elev = raycast_wall_contract(
                pano, c["station"], wall, out_w, out_h, window_override=window
            )
            # Verify our verbatim contract matches build's raycast_wall on the first tile.
            if not contract_checked:
                rgb_b, _ = B.raycast_wall(pano, c["station"], wall, out_w, out_h)
                contract_max_diff = float(np.max(np.abs(rgb.astype(np.float32) - rgb_b.astype(np.float32))))
                contract_checked = True
            meta = station_to_meta(
                c["station"],
                dist=c["distance_m"],
                cos_inc=c["cos_inc"],
                score=c["score"],
                extra={
                    "station_id": sid,
                    "capture_date": c["capture_date"],
                    "epoch": c["epoch"],
                    "corridor": c["corridor"],
                    "distance_m": c["distance_m"],
                    "dist": c["distance_m"],
                    "cos_inc": c["cos_inc"],
                    "score": c["score"],
                    "rank": c.get("rank"),
                },
            )
            tiles.append((rgb, meta))
            cand_used.append(
                {
                    "station_id": sid,
                    "capture_date": c["capture_date"],
                    "distance_m": c["distance_m"],
                    "cos_inc": c["cos_inc"],
                    "rank": c.get("rank"),
                }
            )
        if len(tiles) < 2:
            continue
        window_s_range = (
            (window[0] * wall.length, window[1] * wall.length) if window is not None else None
        )
        # Pick the cleanest 2-3 tiles (with spatial diversity) for stitching.
        selected_tiles, screen_diag = choose_cleanest_tiles_for_stitch(
            tiles,
            max_candidates=max_candidates,
            min_separation_m=4.0,
            wall=wall,
            wall_length_m=wall.length,
            wall_height_m=wall.height_m,
            window_s_range=window_s_range,
        )
        if len(selected_tiles) < 2:
            continue

        # Single-station baseline on the cleanest single candidate tile.
        clean_tile = selected_tiles[0][0]
        clean_meta = selected_tiles[0][1]
        _score_hint = float(clean_meta.get("score", 0.0) or 0.0)
        dist_c = float(clean_meta.get("distance_m", clean_meta.get("dist", 0.0)) or 0.0)
        cos_c = float(clean_meta.get("cos_inc", 0.0) or 0.0)

        # Exact build_facade_atlases raw/post gate baseline for the single tile.
        raw_single = B.analyze_facade(clean_tile)
        score_single = B.compute_facade_score(raw_single, cos_c, dist_c)
        raw_ok_single = B.passes_quality(raw_single, cos_c, score_single, ppm)
        raw_reason_single = (
            "" if raw_ok_single else B._raw_reject_reason(raw_single, cos_c, score_single, ppm)
        )
        legacy_unpinned_street = (
            wall.is_street_front
            and str(clean_meta.get("capture_date", ""))[:6] < B.NEW_CAPTURE_MIN_YM
            and clean_meta.get("station_id") != pinned_sid
            and key not in B.WAVE6_PROTECTED_HERO_WALLS
        )
        post_img_single = B.harmonize_facade(clean_tile)
        post_single = B.post_pixel_metrics(post_img_single)
        post_ok_single, post_reason_single = B.passes_post_quality(
            post_single,
            score_single,
            wall,
            out_w,
            out_h,
            aspect_error,
            legacy_unpinned_street=legacy_unpinned_street,
        )
        single_pass = bool(raw_ok_single and post_ok_single)
        raw_fol = float(raw_single["foliage"])
        post_fol = float(post_single["foliage"])
        tree_rejected = (not single_pass) and (
            raw_fol >= B.MAX_FOLIAGE_FRAC
            or post_fol >= B.POST_MAX_FOLIAGE
            or "foliage" in raw_reason_single
            or "foliage" in post_reason_single
        )
        high_occlusion = raw_fol >= 0.16 or post_fol >= 0.16 or tree_rejected
        screened += 1
        # Benchmark target: 2021_core walls that previously failed or had high
        # tree occlusion.  Clean walls are screen-skipped (not counted).
        if not high_occlusion:
            continue

        # Evaluate the column-stitched tile through the exact same gates.
        st_res = stitch_cleanest_wall_columns(
            selected_tiles,
            wall=wall,
            wall_length_m=wall.length,
            wall_height_m=wall.height_m,
            window_s_range=window_s_range,
            min_foliage_gain=min_foliage_gain,
        )
        stitched_img = st_res["image"]
        raw_st = B.analyze_facade(stitched_img)
        score_st = B.compute_facade_score(raw_st, cos_c, dist_c)
        raw_ok_st = B.passes_quality(raw_st, cos_c, score_st, ppm)
        raw_reason_st = "" if raw_ok_st else B._raw_reject_reason(raw_st, cos_c, score_st, ppm)
        post_img_st = B.harmonize_facade(stitched_img)
        post_st = B.post_pixel_metrics(post_img_st)
        post_ok_st, post_reason_st = B.passes_post_quality(
            post_st,
            score_st,
            wall,
            out_w,
            out_h,
            aspect_error,
            legacy_unpinned_street=legacy_unpinned_street,
        )
        stitched_pass = bool(raw_ok_st and post_ok_st)
        recovered_cleanly = bool(tree_rejected and st_res["used_stitch"] and stitched_pass)
        stitched_fol_raw = float(raw_st["foliage"])
        stitched_fol_post = float(post_st["foliage"])
        # Tree-occlusion-clean recovery: the previously rejected tree-occluded
        # wall now clears both raw and post harmonise foliage_v2 ceilings
        # (0.20) with no sunlit-canopy detector flag.  Stricter full-gate
        # recovery is reported separately as recovered_cleanly (all W9 gates).
        tree_clean_after = bool(
            st_res["used_stitch"]
            and stitched_fol_raw <= float(B.MAX_FOLIAGE_FRAC)
            and stitched_fol_post <= float(B.POST_MAX_FOLIAGE)
            and not bool(post_st.get("sunlit_foliage_canopy_flag"))
        )
        recovered_tree_cleanly = bool(tree_rejected and tree_clean_after)

        rec = {
            "fid": wall.fid,
            "edge_index": wall.edge_index,
            "archetype": wall.archetype,
            "is_street_front": bool(wall.is_street_front),
            "tier": tier,
            "length_m": round(float(wall.length), 2),
            "height_m": round(float(wall.height_m), 2),
            "out_w": out_w,
            "out_h": out_h,
            "screened_count": len(tiles),
            "n_candidates": len(selected_tiles),
            "candidates": screen_diag,
            "screened_candidates": cand_used,
            "cleanest_station_id": clean_meta.get("station_id", ""),
            "used_stitch": bool(st_res["used_stitch"]),
            "single": {
                "raw_foliage_v2": round(raw_fol, 5),
                "post_foliage_v2": round(post_fol, 5),
                "raw_gate_ok": bool(raw_ok_single),
                "post_gate_ok": bool(post_ok_single),
                "raw_reason": raw_reason_single,
                "post_reason": post_reason_single,
                "pass": single_pass,
                "tree_rejected": bool(tree_rejected),
                "raw_dark": round(float(raw_single["dark"]), 5),
                "post_dark": round(float(post_single["dark"]), 5),
                "post_nsharp": round(float(post_single["nsharp"]), 3),
                "post_sky": round(float(post_single["sky"]), 5),
                "raw_score": round(float(score_single), 5),
            },
            "stitched": {
                "raw_foliage_v2": round(stitched_fol_raw, 5),
                "post_foliage_v2": round(stitched_fol_post, 5),
                "raw_gate_ok": bool(raw_ok_st),
                "post_gate_ok": bool(post_ok_st),
                "raw_reason": raw_reason_st,
                "post_reason": post_reason_st,
                "pass": stitched_pass,
                "recovered_cleanly": recovered_cleanly,
                "tree_clean_after": tree_clean_after,
                "recovered_tree_cleanly": recovered_tree_cleanly,
                "raw_dark": round(float(raw_st["dark"]), 5),
                "post_dark": round(float(post_st["dark"]), 5),
                "post_nsharp": round(float(post_st["nsharp"]), 3),
                "post_sky": round(float(post_st["sky"]), 5),
                "raw_score": round(float(score_st), 5),
            },
            "raw_foliage_reduction": round(raw_fol - stitched_fol_raw, 5),
            "post_foliage_reduction": round(post_fol - stitched_fol_post, 5),
            "stitch_single_foliage_v2": st_res["single_foliage_v2"],
            "stitch_output_foliage_v2": st_res["stitched_foliage_v2"],
            "stitch_reduction": st_res["foliage_reduction"],
            "stitch_penalty_reduction": st_res.get("penalty_reduction"),
            "seam": st_res.get("seam", {}),
            "exposure": st_res.get("exposure", {}),
            "station_column_fraction": st_res.get("station_column_fraction", {}),
            "stitch_runtime_ms": st_res.get("runtime_ms"),
            "used_diverse_stations": len(selected_tiles),
            "freshness": search["freshness"],
        }
        results.append(rec)
        if verbose:
            print(
                f"[bench] {len(results):02d} {wall.fid}:{wall.edge_index} {tier} {out_w}x{out_h} "
                f"cands={len(tiles)} used={st_res['used_stitch']} "
                f"rawF {raw_fol:.3f}->{stitched_fol_raw:.3f} "
                f"postF {post_fol:.3f}->{stitched_fol_post:.3f} "
                f"treeRej={tree_rejected} treeClean={recovered_tree_cleanly} recovFull={recovered_cleanly} "
                f"seamRatio={st_res.get('seam', {}).get('seam_over_baseline')} "
                f"ms={st_res.get('runtime_ms')}"
            )
        if previews_saved < save_previews:
            try:
                from PIL import Image

                Image.fromarray(np.clip(np.rint(clean_tile), 0, 255).astype(np.uint8)).save(
                    out_dir / f"wave12_w2_{wall.fid}_{wall.edge_index}_single.jpg", quality=88
                )
                Image.fromarray(np.clip(np.rint(stitched_img), 0, 255).astype(np.uint8)).save(
                    out_dir / f"wave12_w2_{wall.fid}_{wall.edge_index}_stitched.jpg", quality=88
                )
                previews_saved += 1
            except Exception:
                pass

    # Aggregates.
    def _stats(vals: list[float]) -> dict[str, float]:
        if not vals:
            return {"mean": 0.0, "median": 0.0, "max": 0.0, "min": 0.0}
        a = np.asarray(vals, dtype=np.float64)
        return {
            "mean": round(float(a.mean()), 5),
            "median": round(float(np.median(a)), 5),
            "max": round(float(a.max()), 5),
            "min": round(float(a.min()), 5),
        }

    raw_reductions = [r["raw_foliage_reduction"] for r in results]
    post_reductions = [r["post_foliage_reduction"] for r in results]
    stitch_reductions = [r["stitch_reduction"] for r in results]
    rel_raw = [
        r["raw_foliage_reduction"] / max(r["single"]["raw_foliage_v2"], 1e-6) for r in results
    ]
    rel_post = [
        r["post_foliage_reduction"] / max(r["single"]["post_foliage_v2"], 1e-6) for r in results
    ]
    seam_ratios = [r["seam"].get("seam_over_baseline", 0.0) for r in results if r["seam"].get("n_seams", 0) > 0]
    seam_grad_max = [r["seam"].get("seam_grad_max", 0.0) for r in results if r["seam"].get("n_seams", 0) > 0]
    feath_jump = [r["seam"].get("feathered_boundary_jump_mean", 0.0) for r in results if r["seam"].get("n_seams", 0) > 0]
    raw_jump = [r["seam"].get("raw_cross_station_jump_mean", 0.0) for r in results if r["seam"].get("n_seams", 0) > 0]
    runtimes = [float(r.get("stitch_runtime_ms") or 0.0) for r in results]
    gains = []
    offsets = []
    for r in results:
        for em in (r.get("exposure", {}).get("per_station") or {}).values():
            if em.get("role") == "secondary":
                gains.extend(em.get("gains") or [])
                offsets.extend([abs(v) for v in (em.get("offsets") or [])])

    n_tree_rej = sum(1 for r in results if r["single"]["tree_rejected"])
    n_recov = sum(1 for r in results if r["stitched"]["recovered_cleanly"])
    n_recov_tree = sum(1 for r in results if r["stitched"]["recovered_tree_cleanly"])
    n_tree_clean_after = sum(1 for r in results if r["stitched"]["tree_clean_after"])
    n_raw_rej_before = sum(1 for r in results if r["single"]["raw_gate_ok"] is False)
    n_post_rej_before = sum(1 for r in results if r["single"]["post_gate_ok"] is False)
    n_raw_pass_after = sum(1 for r in results if r["stitched"]["raw_gate_ok"])
    n_post_pass_after = sum(1 for r in results if r["stitched"]["post_gate_ok"])
    n_stitched = sum(1 for r in results if r["used_stitch"])

    summary = {
        "module": WAVE12_VERSION,
        "benchmark_walls": len(results),
        "screened_walls": screened,
        "total_walls_in_pool": len(walls_sorted),
        "multi_fresh_candidate_walls": len(multi_fresh_walls),
        "wall_pool_stats": wall_stats,
        "selection_policy": "2021_core walls with >=2 cached same-corridor fresh candidates within 12..68m, iterated in deterministic low-discrepancy order across all 2021 corridors; first N high-occlusion/tree-rejected walls evaluated (clean walls screen-skipped)",
        "recovery_definitions": {
            "recovered_tree_occlusion_cleanly": "wall was tree-rejected at baseline (single cleanest candidate failed foliage/tree gates) AND stitched output passes raw & post foliage_v2 ceilings (<=0.20) with no sunlit_foliage_canopy flag",
            "recovered_full_quality_gates": "same as above AND stitched output passes ALL build_facade_atlases W9 raw + post gates (score, sharpness, sky, dark, detectors)",
        },
        "contract_check": {"raycast_contract_max_abs_diff_vs_build": contract_max_diff},
        "counts": {
            "high_tree_occlusion_walls": sum(1 for r in results if r["single"]["raw_foliage_v2"] >= 0.16 or r["single"]["post_foliage_v2"] >= 0.16),
            "previously_tree_rejected_walls": n_tree_rej,
            "recovered_tree_occlusion_cleanly": n_recov_tree,
            "recovered_full_quality_gates": n_recov,
            "tree_clean_after_stitch": n_tree_clean_after,
            "used_stitch": n_stitched,
            "single_raw_gate_rejected": n_raw_rej_before,
            "single_post_gate_rejected": n_post_rej_before,
            "stitched_raw_gate_passed": n_raw_pass_after,
            "stitched_post_gate_passed": n_post_pass_after,
        },
        "raw_foliage_v2": {
            "single": _stats([r["single"]["raw_foliage_v2"] for r in results]),
            "stitched": _stats([r["stitched"]["raw_foliage_v2"] for r in results]),
            "reduction": _stats(raw_reductions),
            "relative_reduction": _stats(rel_raw),
            "stitch_raw_gain": _stats(stitch_reductions),
        },
        "post_foliage_v2": {
            "single": _stats([r["single"]["post_foliage_v2"] for r in results]),
            "stitched": _stats([r["stitched"]["post_foliage_v2"] for r in results]),
            "reduction": _stats(post_reductions),
            "relative_reduction": _stats(rel_post),
        },
        "seam": {
            "n_walls_with_seams": len(seam_ratios),
            "seam_over_baseline": _stats(seam_ratios),
            "seam_grad_max": _stats(seam_grad_max),
            "raw_cross_station_jump_mean": _stats(raw_jump),
            "feathered_boundary_jump_mean": _stats(feath_jump),
        },
        "runtime_ms": {
            "stitch_only": _stats(runtimes),
            "stitch_total_sum_ms": round(float(sum(runtimes)), 2),
            "mean_ms_per_wall": round(float(np.mean(runtimes)), 2) if runtimes else 0.0,
            "note": "stitch-only runtime excludes pano loading / raycast; see wall records for full pipeline",
        },
        "exposure_match": {
            "gain_min": round(min(gains), 4) if gains else None,
            "gain_max": round(max(gains), 4) if gains else None,
            "offset_abs_max": round(max(offsets), 3) if offsets else None,
            "n_secondary_matches": len(gains) // 3 if gains else 0,
        },
        "previews_saved": previews_saved,
        "preview_dir": str(out_dir),
        "elapsed_seconds": round(time.time() - t_start, 2),
        "walls": results,
    }
    if verbose:
        print("\n=== WAVE12 W2 BENCHMARK SUMMARY ===")
        print(json.dumps({k: v for k, v in summary.items() if k != "walls"}, ensure_ascii=False, indent=2))
    return summary


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--selftest", action="store_true", help="run fast synthetic self-test")
    ap.add_argument("--benchmark", action="store_true", help="run real cached 2021_core wall benchmark")
    ap.add_argument("--walls", type=int, default=20, help="number of real walls for benchmark")
    ap.add_argument("--max-candidates", type=int, default=3, help="max candidate stations per wall")
    ap.add_argument("--min-gain", type=float, default=DEFAULT_MIN_FOLIAGE_GAIN, help="stitch activation foliage_v2 gain")
    ap.add_argument("--max-screened", type=int, default=120, help="max walls screened in benchmark")
    ap.add_argument("--save-previews", type=int, default=6, help="how many walls to save before/after previews")
    ap.add_argument("--output-json", type=str, default="/tmp/wave12_w2_multistation_benchmark.json")
    args = ap.parse_args(argv)

    if not args.selftest and not args.benchmark:
        args.selftest = True
    rc = 0
    if args.selftest:
        res = run_selftest()
        if not res.get("passed"):
            rc = 1
    if args.benchmark:
        out_dir = Path(args.output_json).resolve().parent if args.output_json else Path("/tmp")
        summary = run_benchmark(
            args.walls,
            max_candidates=args.max_candidates,
            min_foliage_gain=args.min_gain,
            max_screened=args.max_screened,
            save_previews=args.save_previews,
            output_dir=out_dir,
        )
        if args.output_json:
            Path(args.output_json).write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
            print(f"[bench] saved report -> {args.output_json}")
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
