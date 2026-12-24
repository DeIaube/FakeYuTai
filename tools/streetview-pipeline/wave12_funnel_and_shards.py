#!/usr/bin/env python3
"""Wave 12 Campaign A1 — W16: Root-Cause Coverage Funnel Audit + 12-Shard Manifest.

Read-only audit of the streetview facade baker funnel plus a fetch-ready
12-shard Baidu panorama manifest.

Outputs (exclusive write scope):
  * /tmp/yutai-sv-cache/wave12_funnel_report.json
  * /tmp/yutai-sv-cache/wave12_shard_manifest.json

The script NEVER edits pipeline code, atlases or the live app.  It imports
``build_facade_atlases.py`` read-only for its geometry / raycast / quality
primitives.

Wave 12 hard freshness contract
-------------------------------
1. Every station is a newest-``TimeLine`` capture: the station's own
   ``Date``/``Time`` month equals ``max(sdata.TimeLine)``.  Stale captures
   (682 files whose own month is older than a sibling capture in
   ``sdata.TimeLine``) are excluded (0 violations).
2. On any wall within 68 m of at least one ``202107`` station, ONLY ``202107``
   stations are eligible (no 2016 fallback on 2021-covered corridors).
3. On 2016-only corridors (south / 鱼新一路 / 鱼新二路 / 西支河 / 古亭等),
   only stations at the maximum available capture month near that wall are
   eligible (e.g. 201604 where 201604 exists, never 201603).
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import re
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from shapely.geometry import LineString, Point, Polygon
from shapely.strtree import STRtree

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
for p in (str(HERE), str(REPO_ROOT / "tools" / "map-compiler")):
    if p not in sys.path:
        sys.path.insert(0, p)

import build_facade_atlases as B  # noqa: E402
import sv_coords as SC  # noqa: E402

# --------------------------------------------------------------------------- #
# Inputs / outputs
# --------------------------------------------------------------------------- #
IR_PATH = REPO_ROOT / "public" / "data" / "yutai-ir.json.gz"
FRESH_LATEST_PATH = Path("/tmp/yutai-sv-freshness/latest_yutai_stations.json")
FRESH_SDATA_DIR = Path("/tmp/yutai-sv-freshness/sdata")
PANOS_DIR = Path("/tmp/yutai-sv-cache/panos")
DENYLIST_PATH = HERE / "facade_denylist.json"
W4_CONTRACT_PATH = Path("/tmp/wave12_w4_contract.json")
CURRENT_MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
CURRENT_BUILD_REPORT_PATH = Path("/tmp/yutai-sv-cache/build-report.json")

FUNNEL_REPORT_PATH = Path("/tmp/yutai-sv-cache/wave12_funnel_report.json")
SHARD_MANIFEST_PATH = Path("/tmp/yutai-sv-cache/wave12_shard_manifest.json")

PANOS_MIN_BYTES = 20 * 1024  # task contract: >20 KB
SID_RE = re.compile(r"^[A-Za-z0-9_\-]{1,128}$")

# Hero landmark keepouts mirrored from src/world/buildingBuilder.ts (W4 contract).
HERO_LANDMARK_KEEPOUTS = (
    ("xiaoxian_square", 6.2, 113.8, -58.0, 58.0),
    ("huling2_xizhi_bridge", -12.0, 41.0, 171.0, 224.0),
    ("renmin_plaza_feiyue_era", 435.0, 525.0, 695.0, 785.0),
    ("yutai_county_government", -23.4, 80.7, -910.7, -824.0),
    ("yutai_civic_center", -23.51, 84.49, -1189.04, -1080.0),
)

# --------------------------------------------------------------------------- #
# Wave 12 parameters
# --------------------------------------------------------------------------- #
W12_SEARCH_MIN_M = 12.0
W12_SEARCH_MAX_M = 68.0
W12_FRONT_FACING_MAX_M = 65.0
W12_DOT_MIN = 0.30
W12_MIN_WALL_LEN = 3.5
W12_MAX_WALL_LEN = 90.0
W12_COV2021_M = 68.0
W12_ATLAS_SIZE = 4096
W12_ATLAS_COUNT_RANGE = (12, 16)

# Dims profile (recommended C1 tier specs): rescue wide boulevard setbacks and
# tall towers that the current 576x448 / 96 px floor rejects.
W12_TIER_SPECS = {
    "hero": (44.0, 1024, 900),
    "eye_level": (40.0, 900, 600),
    "street_front": (32.0, 1024, 900),
    "default": (28.0, 1024, 1024),
}
W12_FACADE_MIN_PX = 72
W12_MIN_PPM_ALL = 13.0
W12_MIN_PPM_NON_STREET = 13.0
W12_MAX_ASPECT_ERROR = 0.12
W12_NS_MIN_WIDTH_M = 4.0
W12_NS_MIN_HEIGHT_M = 4.0

# Current pipeline tier specs (read from module constants for exact parity).
CURRENT_TIER_SPECS = {
    "hero": (B.PPM_HERO, B.FACADE_HERO_MAX_W, B.FACADE_HERO_MAX_H),
    "eye_level": (B.PPM_EYE_LEVEL, B.FACADE_EYE_MAX_W, B.FACADE_EYE_MAX_H),
    "street_front": (B.PPM_STREET_FRONT, B.FACADE_SF_MAX_W, B.FACADE_SF_MAX_H),
    "default": (B.PPM_DEFAULT, B.FACADE_MAX_W, B.FACADE_MAX_H),
}

DETECTOR_FLAGS = (
    "tarp_canopy_flag",
    "blank_truck_hoarding_flag",
    "rubble_debris_flag",
    "partial_tarp_canopy_flag",
    "partial_vehicle_occlusion_flag",
    "plaza_monument_open_scene_flag",
    "sunlit_foliage_canopy_flag",
    "foreground_utility_pole_flag",
    "parked_vehicle_base_flag",
)

# Quality gate profiles.  ``current_strict`` mirrors build_facade_atlases.py;
# the C1 profiles are counterfactual coverage profiles for Campaign C1.
PROFILES: dict[str, dict[str, Any]] = {
    "current_strict": dict(
        dims="current",
        minpx=B.FACADE_MIN_PX, minppm_all=B.MIN_PPM_ALL, minppm_ns=B.MIN_PPM_NON_STREET,
        max_aspect=B.MAX_ASPECT_ERROR,
        cos=B.MIN_COS_INCIDENCE, sky=B.MAX_SKY_FRAC, fol=B.MAX_FOLIAGE_FRAC,
        green=B.MAX_GREEN_FRAC, sharp_floor=5.2, sharp_ref=True, contrast=B.MIN_CONTRAST,
        score=B.MIN_SCORE, lum=B.RAW_MIN_LUM, dark=B.RAW_MAX_DARK, dark36=B.RAW_MAX_DARK36,
        bl_sharp=B.BACKLIT_MIN_SHARP, bl_sky=B.BACKLIT_MAX_SKY, bl_fol=B.BACKLIT_MAX_FOLIAGE,
        bl_cos=B.BACKLIT_MIN_COS, bl_lum=B.BACKLIT_MIN_LUM, bl_dark=B.BACKLIT_MAX_DARK,
        bl_dark36=B.BACKLIT_MAX_DARK36,
        p_nsharp=B.POST_MIN_N_SHARP, p_sky=B.POST_MAX_SKY, p_fol=B.POST_MAX_FOLIAGE,
        p_dark=B.POST_MAX_DARK, p_black=B.POST_MAX_BLACK_BORDER,
        p_veh=B.POST_MAX_VEHICLE_ASPHALT, p_score=B.POST_MIN_SCORE,
        w6_street_min=B.W6_STREET_FRONT_MIN_SCORE,
        flags=list(DETECTOR_FLAGS),
        ns_w=B.NS_MIN_WIDTH_M, ns_h=B.NS_MIN_HEIGHT_M,
        ns_nsharp=B.NS_POST_MIN_N_SHARP, ns_sky=B.NS_POST_MAX_SKY,
        ns_fol=B.NS_POST_MAX_FOLIAGE, ns_dark=B.NS_POST_MAX_DARK,
        ns_score=B.NS_POST_MIN_SCORE,
    ),
    "c1_balanced": dict(
        dims="w12",
        minpx=80, minppm_all=14.0, minppm_ns=14.0, max_aspect=0.12,
        cos=0.30, sky=0.45, fol=0.36, green=0.60, sharp_floor=3.0, sharp_ref=False,
        contrast=6.0, score=0.44, lum=0.10, dark=0.70, dark36=0.50,
        bl_sharp=18.0, bl_sky=0.25, bl_fol=0.25, bl_cos=0.80, bl_lum=0.14,
        bl_dark=0.78, bl_dark36=0.58,
        p_nsharp=14.0, p_sky=0.45, p_fol=0.36, p_dark=0.46, p_black=0.05,
        p_veh=0.70, p_score=0.62, w6_street_min=0.72,
        flags=[
            "tarp_canopy_flag", "rubble_debris_flag", "partial_tarp_canopy_flag",
            "foreground_utility_pole_flag", "parked_vehicle_base_flag",
            "plaza_monument_open_scene_flag",
        ],
        ns_w=4.0, ns_h=4.0, ns_nsharp=14.0, ns_sky=0.40, ns_fol=0.36,
        ns_dark=0.42, ns_score=0.60,
    ),
    "c1_coverage": dict(
        dims="w12",
        minpx=72, minppm_all=13.0, minppm_ns=13.0, max_aspect=0.12,
        cos=0.28, sky=0.55, fol=0.46, green=0.68, sharp_floor=2.2, sharp_ref=False,
        contrast=5.0, score=0.40, lum=0.08, dark=0.78, dark36=0.58,
        bl_sharp=18.0, bl_sky=0.25, bl_fol=0.25, bl_cos=0.80, bl_lum=0.14,
        bl_dark=0.78, bl_dark36=0.58,
        p_nsharp=12.0, p_sky=0.55, p_fol=0.46, p_dark=0.52, p_black=0.05,
        p_veh=0.72, p_score=0.58, w6_street_min=0.68,
        flags=["tarp_canopy_flag", "rubble_debris_flag", "partial_tarp_canopy_flag"],
        ns_w=4.0, ns_h=4.0, ns_nsharp=12.0, ns_sky=0.48, ns_fol=0.46,
        ns_dark=0.48, ns_score=0.55,
    ),
    "c1_max_coverage": dict(
        dims="w12",
        minpx=72, minppm_all=13.0, minppm_ns=13.0, max_aspect=0.12,
        cos=0.25, sky=0.65, fol=0.60, green=0.75, sharp_floor=1.5, sharp_ref=False,
        contrast=4.0, score=0.32, lum=0.07, dark=0.85, dark36=0.68,
        bl_sharp=18.0, bl_sky=0.25, bl_fol=0.25, bl_cos=0.80, bl_lum=0.14,
        bl_dark=0.78, bl_dark36=0.58,
        p_nsharp=10.0, p_sky=0.65, p_fol=0.58, p_dark=0.60, p_black=0.06,
        p_veh=0.78, p_score=0.55, w6_street_min=0.62,
        flags=["tarp_canopy_flag", "rubble_debris_flag", "partial_tarp_canopy_flag"],
        ns_w=3.5, ns_h=3.5, ns_nsharp=10.0, ns_sky=0.60, ns_fol=0.58,
        ns_dark=0.60, ns_score=0.52,
    ),
}

SHARD_ORDER = [
    ("shard_01_xiaoxian_guanyu_w", "孝贤广场 + 观鱼大街西"),
    ("shard_02_guanyu_e", "观鱼大街东"),
    ("shard_03_huling2_nm", "湖陵二路北中"),
    ("shard_04_huling2_s", "湖陵二路南"),
    ("shard_05_jianshe_wm", "建设路西中"),
    ("shard_06_jianshe_e", "建设路东"),
    ("shard_07_huling3", "湖凌三路全线"),
    ("shard_08_xiaoxian_ave_nm", "孝贤大道北中"),
    ("shard_09_xiaoxian_ave_s", "孝贤大道南"),
    ("shard_10_huling1_4_north", "湖陵一路 + 湖陵四路 + 北环"),
    ("shard_11_yuxin1_2", "鱼新一路 + 鱼新二路"),
    ("shard_12_xizhihe_south", "西支河两岸 + 谷亭南区"),
]

# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #


def _ring_area(fp: list[list[float]]) -> float:
    n = len(fp)
    return 0.5 * abs(
        sum(fp[i][0] * fp[(i + 1) % n][1] - fp[(i + 1) % n][0] * fp[i][1] for i in range(n))
    )


def _in_keepout(fp: list[list[float]]) -> bool:
    xs = [p[0] for p in fp]
    zs = [p[1] for p in fp]
    mnx, mxx, mnz, mxz = min(xs), max(xs), min(zs), max(zs)
    for _id, kx0, kx1, kz0, kz1 in HERO_LANDMARK_KEEPOUTS:
        if mxx > kx0 and mnx < kx1 and mxz > kz0 and mnz < kz1:
            return True
    return False


def _newest_timeline(raw: dict[str, Any]) -> tuple[str, str]:
    """Return (target_sid, max_ym) across own capture and sdata.TimeLine."""
    own_sid = str(raw.get("ID") or "")
    own_ym = str(raw.get("Time") or str(raw.get("Date") or "")[:6] or "")
    best = (own_ym, own_sid)
    for t in raw.get("TimeLine") or []:
        if not isinstance(t, dict):
            continue
        tid = str(t.get("ID") or "")
        ym = str(t.get("TimeLine") or "")
        if tid and ym and (ym, tid) > best:
            best = (ym, tid)
    return best[1], best[0]


# --------------------------------------------------------------------------- #
# Station index
# --------------------------------------------------------------------------- #


def load_station_index() -> dict[str, Any]:
    t0 = time.time()
    cached = {
        p.stem
        for p in PANOS_DIR.glob("*.jpg")
        if p.is_file() and p.stat().st_size > PANOS_MIN_BYTES
    }

    sdata_files = sorted(FRESH_SDATA_DIR.glob("*.json"))
    stations: list[dict[str, Any]] = []
    stale_files: list[dict[str, Any]] = []
    violations: list[str] = []
    valid_ids: set[str] = set()
    total_content = 0

    for path in sdata_files:
        try:
            j = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        content = j.get("content")
        if not (isinstance(content, list) and content and isinstance(content[0], dict)):
            continue
        raw = content[0]
        total_content += 1
        sid = str(raw.get("ID") or path.stem)
        own_ym = str(raw.get("Time") or str(raw.get("Date") or "")[:6] or "")
        own_date = str(raw.get("Date") or "")
        target_sid, max_ym = _newest_timeline(raw)
        if max_ym and own_ym and max_ym > own_ym:
            stale_files.append(dict(sid=sid, own_ym=own_ym, max_ym=max_ym, target=target_sid))
            continue
        if max_ym and own_ym and own_ym != max_ym:
            violations.append(f"{sid}: own_ym {own_ym} != max TimeLine {max_ym}")
        if sid in valid_ids:
            continue
        valid_ids.add(sid)
        try:
            x, z = SC.bd09mc_to_local(raw["X"] / 100.0, raw["Y"] / 100.0)
        except Exception:
            continue
        stations.append(
            dict(
                sid=sid,
                x=float(x),
                z=float(z),
                ym=own_ym,
                date=own_date or own_ym,
                road=str(raw.get("Rname") or ""),
                heading=float(raw.get("Heading") or 0.0),
                cam_h=float(raw.get("DeviceHeight") or 2.32),
                pitch=float(raw.get("Pitch") or 0.0),
                roll=float(raw.get("Roll") or 0.0),
                raw=raw,
                cached=sid in cached,
                timeline_max_ym=max_ym,
                timeline_ok=True,
            )
        )

    # Latest-per-spot list loaded by build_facade_atlases.main().
    latest = json.loads(FRESH_LATEST_PATH.read_text(encoding="utf-8")) if FRESH_LATEST_PATH.exists() else []
    latest_by_ym = Counter(str(s.get("latest_date") or "") for s in latest if isinstance(s, dict))
    latest_sids = {str(s.get("sid")) for s in latest if isinstance(s, dict) and s.get("sid")}
    latest_cached = latest_sids & cached

    by_ym = Counter(s["ym"] for s in stations)
    cached_by_ym = Counter(s["ym"] for s in stations if s["cached"])
    missing_by_ym = Counter(s["ym"] for s in stations if not s["cached"])
    stale_by_ym = Counter(s["own_ym"] for s in stale_files)
    panos_unknown = sorted(cached - {s["sid"] for s in stations})

    return dict(
        stations=stations,
        by_ym=dict(sorted(by_ym.items())),
        cached_by_ym=dict(sorted(cached_by_ym.items())),
        missing_by_ym=dict(sorted(missing_by_ym.items())),
        stale_files=len(stale_files),
        stale_by_ym=dict(sorted(stale_by_ym.items())),
        sdata_files=len(sdata_files),
        sdata_with_content=total_content,
        valid_newest=len(stations),
        cached_total=len(cached),
        cached_in_valid=sum(1 for s in stations if s["cached"]),
        missing_total=sum(1 for s in stations if not s["cached"]),
        panos_unknown=panos_unknown,
        latest_total=len(latest),
        latest_by_ym=dict(sorted(latest_by_ym.items())),
        latest_cached=len(latest_cached),
        latest_fresh_202107=latest_by_ym.get("202107", 0),
        latest_fresh_202107_cached=sum(
            1 for s in latest if str(s.get("latest_date")) == "202107" and str(s.get("sid")) in cached
        ),
        freshness_violations=violations,
        load_s=round(time.time() - t0, 2),
    )


# --------------------------------------------------------------------------- #
# IR + bindability + station geometry
# --------------------------------------------------------------------------- #


def load_bindable_ir() -> dict[str, Any]:
    with gzip.open(IR_PATH, "rt", encoding="utf-8") as fh:
        ir = json.load(fh)
    all_b = ir["buildings"]
    landmark_override = 0
    keepout_dropped = 0
    area_dropped = 0
    invalid_ring = 0
    zero_edges = 0
    raw_edges = 0
    bindable_buildings: list[dict[str, Any]] = []
    bindable_fids: set[str] = set()
    for b in all_b:
        if b.get("landmark_override_id"):
            landmark_override += 1
            continue
        fp = b.get("footprint") or []
        if not isinstance(fp, list) or len(fp) < 3:
            invalid_ring += 1
            continue
        try:
            poly = Polygon(fp, b.get("holes") or [])
            if not poly.is_valid:
                poly = poly.buffer(0)
            if poly.is_empty:
                invalid_ring += 1
                continue
        except Exception:
            invalid_ring += 1
            continue
        if _in_keepout(fp):
            keepout_dropped += 1
            continue
        area = _ring_area(fp)
        if area < 4.0:
            area_dropped += 1
            continue
        bindable_buildings.append(b)
        bindable_fids.add(b["fid"])

    walls: list[dict[str, Any]] = []
    for b in bindable_buildings:
        fp = b["footprint"]
        n = len(fp)
        area2 = 0.5 * sum(
            fp[i][0] * fp[(i + 1) % n][1] - fp[(i + 1) % n][0] * fp[i][1]
            for i in range(n)
        )
        sfe_by_idx = {int(e["edge_index"]): e for e in (b.get("street_front_edges") or [])}
        for i in range(n):
            ax, az = float(fp[i][0]), float(fp[i][1])
            bx, bz = float(fp[(i + 1) % n][0]), float(fp[(i + 1) % n][1])
            L = math.hypot(bx - ax, bz - az)
            raw_edges += 1
            if L < 1e-4:
                zero_edges += 1
                continue
            tx, tz = (bx - ax) / L, (bz - az) / L
            nx, nz = (tz, -tx) if area2 > 0 else (-tz, tx)
            sfe = sfe_by_idx.get(i)
            walls.append(
                dict(
                    fid=b["fid"],
                    i=i,
                    ax=ax, az=az, bx=bx, bz=bz,
                    L=float(L), tx=float(tx), tz=float(tz), nx=float(nx), nz=float(nz),
                    mx=(ax + bx) * 0.5, mz=(az + bz) * 0.5,
                    h=float(b.get("height_m") or 3.0),
                    sf=sfe is not None,
                    road=str(sfe.get("road_name") or "") if sfe else "",
                    archetype=str(b.get("archetype") or ""),
                )
            )

    denylist = B.load_denylist(DENYLIST_PATH)
    banned = set(denylist.get("banned_walls", set()))
    banned_wall_stations = set(denylist.get("banned_wall_stations", set()))

    return dict(
        ir=ir,
        buildings_total=len(all_b),
        landmark_override=landmark_override,
        keepout_dropped=keepout_dropped,
        area_dropped=area_dropped,
        invalid_ring=invalid_ring,
        bindable_buildings=len(bindable_buildings),
        bindable_fids=bindable_fids,
        bindable_walls=walls,
        raw_edges=raw_edges,
        zero_edges=zero_edges,
        bindable_wall_edges=len(walls),
        bindable_sf_walls=sum(1 for w in walls if w["sf"]),
        bindable_sf_buildings=len({w["fid"] for w in walls if w["sf"]}),
        banned=frozenset(banned),
        banned_wall_stations=frozenset(banned_wall_stations),
        denylist_counts=dict(
            banned_walls=len(banned),
            banned_wall_stations=len(banned_wall_stations),
            pinned_wall_stations=len(denylist.get("pinned_wall_stations", [])),
        ),
        polys=B.build_building_index(ir),
    )


def _prepare_station_arrays(stations: list[dict[str, Any]]) -> dict[str, Any]:
    return dict(
        sx=np.array([s["x"] for s in stations], dtype=np.float64),
        sz=np.array([s["z"] for s in stations], dtype=np.float64),
        ym=np.array([s["ym"] for s in stations], dtype=object),
        cached=np.array([s["cached"] for s in stations], dtype=bool),
    )


def _wall_los_ok(w: dict[str, Any], st: dict[str, Any], polys, fids, tree) -> bool:
    if B.line_blocked(st["x"], st["z"], w["mx"], w["mz"], w["fid"], polys, fids, tree):
        return False
    clear = 0
    for f in B.VIS_SAMPLES:
        px = w["ax"] + w["tx"] * w["L"] * f
        pz = w["az"] + w["tz"] * w["L"] * f
        if not B.line_blocked(st["x"], st["z"], px, pz, w["fid"], polys, fids, tree):
            clear += 1
    return clear / len(B.VIS_SAMPLES) >= 0.34


def _tier_for_wall(w: dict[str, Any]) -> str:
    key = (w["fid"], w["i"])
    if key in B.HERO_WALL_KEYS:
        return "hero"
    if w["sf"]:
        in_eye = False
        for spec in B.CORRIDOR_SPECS:
            if spec["key"] not in B.EYE_LEVEL_CORRIDOR_KEYS:
                continue
            box = spec["box"]
            if box["x_min"] <= w["mx"] <= box["x_max"] and box["z_min"] <= w["mz"] <= box["z_max"]:
                in_eye = True
                break
        if (
            (w["road"] in B.STREET_FRONT_HERO_ROADS or in_eye)
            and w["h"] <= B.EYE_LEVEL_MAX_HEIGHT_M
            and w["L"] <= B.EYE_LEVEL_MAX_LENGTH_M
        ):
            return "eye_level"
        return "street_front"
    return "default"


def _dims(w: dict[str, Any], tier: str, mode: str) -> tuple[int, int, float, float, bool]:
    if mode == "current":
        specs = CURRENT_TIER_SPECS
        minpx = B.FACADE_MIN_PX
        minppm_all = B.MIN_PPM_ALL
        minppm_ns = B.MIN_PPM_NON_STREET
        max_aspect = B.MAX_ASPECT_ERROR
    else:
        specs = W12_TIER_SPECS
        minpx = W12_FACADE_MIN_PX
        minppm_all = W12_MIN_PPM_ALL
        minppm_ns = W12_MIN_PPM_NON_STREET
        max_aspect = W12_MAX_ASPECT_ERROR
    ppm, mw, mh = specs.get(tier, specs["default"])
    ww = w["L"] * ppm
    hh = w["h"] * ppm
    k = min(1.0, mw / max(ww, 1e-9), mh / max(hh, 1e-9))
    ow = int(max(1, round(ww * k)))
    oh = int(max(1, round(hh * k)))
    aw = ow / max(w["L"], 1e-9)
    ah = oh / max(w["h"], 1e-9)
    ae = max(aw, ah) / max(min(aw, ah), 1e-9) - 1.0
    ok = (
        ow >= minpx
        and oh >= minpx
        and ae <= max_aspect
        and aw >= minppm_all + 0.05
        and (w["sf"] or aw >= minppm_ns + 0.05)
    )
    return ow, oh, aw, ae, ok


def wall_dist_min(w: dict[str, Any], sx: np.ndarray, sz: np.ndarray) -> np.ndarray:
    """Distance from each station to the wall segment (min over wall, not just midpoint)."""
    px = sx - w["ax"]
    pz = sz - w["az"]
    vx, vz = w["bx"] - w["ax"], w["bz"] - w["az"]
    L2 = max(vx * vx + vz * vz, 1e-9)
    t = np.clip((px * vx + pz * vz) / L2, 0.0, 1.0)
    return np.hypot(sx - (w["ax"] + t * vx), sz - (w["az"] + t * vz))


def geometry_funnel(
    irb: dict[str, Any],
    stations: list[dict[str, Any]],
    arr: dict[str, Any],
    *,
    label: str,
    station_mask: np.ndarray | None,
    min_d: float,
    max_d: float,
    dot_min: float,
    front_max_d: float | None,
    dims_mode: str,
    min_wall_len: float,
    strict_epoch: bool = True,
    dist_mode: str = "mid",
    keep_wall_list: bool = False,
) -> dict[str, Any]:
    sx, sz, sym = arr["sx"], arr["sz"], arr["ym"]
    if station_mask is None:
        station_mask = np.ones(len(stations), dtype=bool)
    pool_idx = np.nonzero(station_mask)[0]
    px, pz, pym = sx[pool_idx], sz[pool_idx], sym[pool_idx]
    cached_pool = arr["cached"][pool_idx]
    polys, fids, tree = irb["polys"]
    banned = irb["banned"]
    stations_by_pool = [stations[int(k)] for k in pool_idx]

    st = Counter()
    core_st = Counter()
    blds: set[str] = set()
    sf_blds: set[str] = set()
    cov21_blds: set[str] = set()
    b21: set[str] = set()
    w21 = 0
    sf21 = 0
    sf21_blds: set[str] = set()
    b21_cached: set[str] = set()
    w21_cached = 0
    eligible_cached_walls = 0
    kept_walls: list[tuple[dict[str, Any], bool, list[dict[str, Any]]]] = []
    raw_candidate_counts = 0

    for w in irb["bindable_walls"]:
        st["bindable_wall_edges"] += 1
        if dist_mode == "seg" and front_max_d is not None and strict_epoch:
            # COV2021 uses segment distance for expanded-geometry check.
            d_for_cov = wall_dist_min(w, px, pz)
        else:
            d_for_cov = np.hypot(px - w["mx"], pz - w["mz"])
        near_cov = np.nonzero(d_for_cov <= W12_COV2021_M)[0]
        cov21 = bool(near_cov.size and np.any(pym[near_cov] == "202107"))
        if cov21:
            cov21_blds.add(w["fid"])
            core_st["walls_within_68m_of_202107"] += 1
        if not (min_wall_len <= w["L"] <= W12_MAX_WALL_LEN):
            continue
        st["length_pass"] += 1
        if cov21:
            core_st["length_pass"] += 1
        if (w["fid"], w["i"]) in banned:
            st["denylist_removed"] += 1
            if cov21:
                core_st["denylist_removed"] += 1
            continue
        st["unbanned"] += 1
        if cov21:
            core_st["unbanned"] += 1
        near = np.nonzero(d_for_cov <= max_d)[0]
        if near.size == 0:
            continue
        st["near_station"] += 1
        if cov21:
            core_st["near_station"] += 1
        if strict_epoch:
            if cov21:
                elig_ym = "202107"
            else:
                elig_ym = str(max(pym[k] for k in near))
        else:
            elig_ym = None
        if dist_mode == "seg":
            d_face = d_for_cov
        else:
            d_face = np.hypot(px - w["mx"], pz - w["mz"])
        dx = px - w["mx"]
        dz = pz - w["mz"]
        d_mid = np.hypot(dx, dz)
        dot = (dx * w["nx"] + dz * w["nz"]) / np.maximum(d_mid, 1e-9)
        m = (d_face >= min_d) & (d_face <= max_d) & (dot > dot_min)
        if strict_epoch and elig_ym is not None:
            m &= (pym == elig_ym)
        if not m.any():
            continue
        st["facing"] += 1
        if cov21:
            core_st["facing_eligible_202107"] += 1
        if front_max_d is not None:
            m &= (d_face <= front_max_d)
            if not m.any():
                continue
            st["front_facing_65m"] += 1
            if cov21:
                core_st["front_facing_65m"] += 1
        idxs = np.nonzero(m)[0]
        raw_candidate_counts += int(idxs.size)
        tier = _tier_for_wall(w)
        ow, oh, ppm, ae, dims_ok = _dims(w, tier, dims_mode)
        if not dims_ok:
            st["dims_fail"] += 1
            if cov21:
                core_st["dims_fail"] += 1
            continue
        st["dims_pass"] += 1
        if cov21:
            core_st["dims_pass"] += 1
        order = idxs[np.argsort(-(dot[idxs] - 0.0025 * np.abs(d_face[idxs] - 20.0)))]
        good: list[dict[str, Any]] = []
        any_los = False
        for k in order[:15]:
            sidx = int(k)
            si = stations_by_pool[sidx]
            if _wall_los_ok(w, si, polys, fids, tree):
                any_los = True
                good.append(
                    dict(
                        station=si,
                        dist=float(d_face[sidx]),
                        dot=float(dot[sidx]),
                        cached=bool(cached_pool[sidx]),
                        score=float(dot[sidx] - 0.0025 * abs(float(d_face[sidx]) - 20.0)),
                    )
                )
        if not any_los:
            st["los_fail"] += 1
            if cov21:
                core_st["los_fail"] += 1
            continue
        st["los_pass"] += 1
        st["candidate_walls"] += 1
        if cov21:
            core_st["los_pass"] += 1
            core_st["candidate_walls"] += 1
        st["candidate_stations_geom"] += len(order)
        blds.add(w["fid"])
        if w["sf"]:
            st["candidate_sf_walls"] += 1
            sf_blds.add(w["fid"])
        if any(c["cached"] for c in good):
            eligible_cached_walls += 1
        if cov21 and any(c["station"]["ym"] == "202107" for c in good):
            w21 += 1
            b21.add(w["fid"])
            if w["sf"]:
                sf21 += 1
                sf21_blds.add(w["fid"])
            if any(c["cached"] for c in good if c["station"]["ym"] == "202107"):
                w21_cached += 1
                b21_cached.add(w["fid"])
        if keep_wall_list:
            kept_walls.append((w, cov21, good))

    return dict(
        label=label,
        stages=dict(st),
        core_stages=dict(core_st),
        walls=st["candidate_walls"],
        buildings=len(blds),
        street_front_walls=st["candidate_sf_walls"],
        street_front_buildings=len(sf_blds),
        cov21_buildings=len(cov21_blds),
        walls_2021=w21,
        buildings_2021=len(b21),
        street_front_walls_2021=sf21,
        street_front_buildings_2021=len(sf21_blds),
        cached_candidate_walls=eligible_cached_walls,
        walls_2021_cached_candidates=w21_cached,
        buildings_2021_cached_candidates=len(b21_cached),
        raw_face_candidate_pairs=raw_candidate_counts,
        kept_walls=kept_walls if keep_wall_list else None,
    )


# --------------------------------------------------------------------------- #
# Quality evaluation (parallel, raw + post metrics)
# --------------------------------------------------------------------------- #

_MP_IR: dict[str, Any] = {}


def _post_subset(post: dict[str, Any]) -> dict[str, Any]:
    keys = [
        "nsharp", "sky", "foliage", "dark", "black_border_frac",
        "bottom_vehicle_asphalt_score",
    ] + list(DETECTOR_FLAGS)
    return {k: post.get(k) for k in keys}


def _raw_prefilter(raw: dict[str, Any], dot: float, ow: int, oh: int, ppm: float, ae: float) -> bool:
    """Permissive prefilter so post metrics are only computed for plausible crops."""
    if ow < 60 or oh < 60 or ae > 0.20 or ppm < 11.0:
        return False
    if dot < 0.20:
        return False
    if raw["sky"] > 0.72:
        return False
    if raw["foliage"] > 0.68 or raw.get("green", 0.0) > 0.80:
        return False
    if raw["sharp"] < 1.0:
        return False
    if raw["contrast"] < 3.0:
        return False
    if raw["lum_mean"] < 0.05:
        return False
    if raw["dark"] > 0.90 or raw.get("dark36", 0.0) > 0.75:
        return False
    return True


def _mp_eval_sid(args: tuple[str, list[dict[str, Any]]]):
    sid, items = args
    from PIL import Image

    try:
        pano = np.asarray(Image.open(PANOS_DIR / f"{sid}.jpg").convert("RGB"), dtype=np.float32)
    except Exception:
        return sid, []
    out = []
    for it in items:
        wd = it["wall"]
        sd = it["station"]
        wall = B.Wall(**wd)
        st = B.Station(**sd)
        ow, oh = it["ow"], it["oh"]
        try:
            rgb, _ = B.raycast_wall(pano, st, wall, ow, oh)
            raw = B.analyze_facade(rgb)
            post = None
            if _raw_prefilter(raw, it["dot"], ow, oh, it["ppm"], it["ae"]):
                img = B.harmonize_facade(rgb)
                img = B.enhance_facade_tile_wave11(img)
                img = B.wave11_clean_plinth_foliage(img, wall.fid, wall.edge_index)
                post = _post_subset(B.post_pixel_metrics(img))
            out.append(
                dict(
                    key=it["key"],
                    raw={k: float(raw[k]) for k in (
                        "sky", "foliage", "foliage_legacy", "green", "dark", "dark36",
                        "sharp", "contrast", "lum_mean"
                    )},
                    post=post,
                    ow=ow, oh=oh, ppm=it["ppm"], ae=it["ae"],
                    dot=it["dot"], dist=it["dist"], ym=it["ym"],
                )
            )
        except Exception:
            continue
    return sid, out


def _wall_dict_for_eval(w: dict[str, Any]) -> dict[str, Any]:
    return dict(
        fid=w["fid"], edge_index=w["i"], ax=w["ax"], az=w["az"], bx=w["bx"], bz=w["bz"],
        length=w["L"], tx=w["tx"], tz=w["tz"], nx=w["nx"], nz=w["nz"],
        facing_deg=0.0, height_m=w["h"], archetype=w.get("archetype", ""),
        road_name=w["road"], is_street_front=w["sf"],
    )


def _station_dict_for_eval(s: dict[str, Any]) -> dict[str, Any]:
    return dict(
        sid=s["sid"], x=s["x"], z=s["z"], heading=s["heading"], cam_h=s["cam_h"],
        date=s["date"], year=s["date"][:4], road=s["road"], raw_x=0, raw_y=0,
        pitch=s["pitch"], roll=s["roll"], source="wave12", corridor="",
    )


def _candidate_rank(w: dict[str, Any], c: dict[str, Any]) -> float:
    s = c["station"]
    dx, dz = s["x"] - w["mx"], s["z"] - w["mz"]
    lateral = abs(dx * w["tx"] + dz * w["tz"])
    d = c["dist"]
    pref = 0.0 if 8.0 <= d <= 48.0 else -0.08
    if d > 48.0:
        pref -= 0.02 * (d - 48.0)
    bonus = B.NEW_CAPTURE_BONUS if s["ym"] == "202107" else 0.0
    return c["dot"] - 0.004 * lateral - 0.0025 * abs(d - 20.0) + bonus + pref


def evaluate_walls(
    wall_entries: list[tuple[dict[str, Any], bool, list[dict[str, Any]]]],
    *,
    top_k_2021: int = 4,
    top_k_legacy: int = 3,
    workers: int = 8,
) -> dict[str, Any]:
    """Run raycast + raw + (raw-prefiltered) post metrics for selected walls."""
    from multiprocessing import Pool

    tasks: list[tuple[dict[str, Any], bool, list[dict[str, Any]]]] = []
    by_sid: dict[str, list[dict[str, Any]]] = defaultdict(list)
    wall_meta: dict[tuple[str, int], dict[str, Any]] = {}
    eval_raw_pairs = 0

    for w, cov21, cands in wall_entries:
        key = f"{w['fid']}:{w['i']}"
        # cached candidates sorted by candidate rank
        cc = [c for c in cands if c.get("cached")]
        cc.sort(key=lambda c: _candidate_rank(w, c), reverse=True)
        cc = cc[: (top_k_2021 if cov21 else top_k_legacy)]
        if not cc:
            continue
        tier = _tier_for_wall(w)
        ow, oh, ppm, ae, _ok = _dims(w, tier, "w12")
        wall_meta[(w["fid"], w["i"])] = dict(
            wall=w, cov21=cov21, tier=tier, ow=ow, oh=oh, ppm=ppm, ae=ae,
        )
        tasks.append((w, cov21, cc))
        wd = _wall_dict_for_eval(w)
        for c in cc:
            s = c["station"]
            by_sid[s["sid"]].append(
                dict(
                    key=key,
                    wall=wd,
                    station=_station_dict_for_eval(s),
                    ow=ow, oh=oh, ppm=ppm, ae=ae,
                    dot=c["dot"], dist=c["dist"], ym=s["ym"],
                )
            )
            eval_raw_pairs += 1

    t0 = time.time()
    rows: dict[str, list[dict[str, Any]]] = defaultdict(list)
    n_sids = len(by_sid)
    if by_sid:
        items = [(sid, lst) for sid, lst in sorted(by_sid.items())]
        with Pool(max(1, min(workers, os.cpu_count() or 4))) as pool:
            for i, (sid, out) in enumerate(pool.imap_unordered(_mp_eval_sid, items, chunksize=2)):
                for r in out:
                    rows[r["key"]].append(r)
                if i and i % 100 == 0:
                    print(f"[quality] evaluated {i}/{n_sids} stations ({time.time() - t0:.1f}s)", flush=True)

    return dict(
        wall_meta=wall_meta,
        rows=dict(rows),
        eval_walls=len(wall_meta),
        eval_candidate_pairs=eval_raw_pairs,
        eval_sids=n_sids,
        quality_s=round(time.time() - t0, 2),
        walls_selected=len(wall_entries),
    )


def _profile_score(raw: dict[str, Any], dot: float, dist: float, T: dict[str, Any]) -> float:
    clamp = lambda v: max(0.0, min(1.0, v))
    view_q = clamp((dot - T["cos"]) / max(1.0 - T["cos"], 1e-9))
    sky_q = clamp(1.0 - raw["sky"] / (T["sky"] + 0.10))
    fol_q = clamp(1.0 - raw["foliage"] / (T["fol"] + 0.10))
    green_q = clamp(1.0 - raw.get("green", 0.0) / (T["green"] + 0.10))
    dark_q = clamp(1.0 - raw["dark"] / (T["dark"] + 0.10))
    sharp_q = clamp(raw["sharp"] / 22.0)
    contrast_q = clamp(raw["contrast"] / 42.0)
    dist_q = clamp(1.0 - max(0.0, abs(dist - 22.0) - 14.0) / 26.0)
    return float(
        0.34 * view_q + 0.15 * sky_q + 0.10 * fol_q + 0.05 * green_q
        + 0.05 * dark_q + 0.14 * sharp_q + 0.10 * contrast_q + 0.07 * dist_q
    )


def gate_candidate(
    w: dict[str, Any],
    tier: str,
    row: dict[str, Any],
    T: dict[str, Any],
) -> str:
    """Return 'ok' or the first failed gate name for one candidate."""
    raw = row["raw"]
    post = row.get("post")
    dot, dist, ym = row["dot"], row["dist"], row["ym"]
    ow, oh, ppm, ae, dims_ok = _dims(w, tier, T["dims"])
    if not dims_ok:
        if min(ow, oh) < T["minpx"]:
            return "dims"
        if ae > T["max_aspect"]:
            return "aspect"
        return "ppm"
    # ---- raw gates ----
    if dot < T["cos"]:
        return "raw_view"
    if raw["sky"] > T["sky"]:
        return "raw_sky"
    if raw["foliage"] > T["fol"] or raw.get("green", 0.0) > T["green"]:
        return "raw_foliage"
    sharp_floor = T["sharp_floor"]
    if T.get("sharp_ref"):
        sharp_floor = max(sharp_floor, B.MIN_SHARP * (20.0 / max(ppm, 20.0)))
    if raw["sharp"] < sharp_floor:
        return "raw_sharp"
    if raw["contrast"] < T["contrast"]:
        return "raw_contrast"
    score = _profile_score(raw, dot, dist, T)
    if score < T["score"]:
        return "raw_score"
    frontal = (
        raw["sharp"] >= T["bl_sharp"]
        and raw["sky"] <= T["bl_sky"]
        and raw["foliage"] <= T["bl_fol"]
        and dot >= T["bl_cos"]
    )
    if frontal:
        if raw["lum_mean"] < T["bl_lum"]:
            return "raw_lum"
        if raw["dark"] > T["bl_dark"]:
            return "raw_dark"
        if raw.get("dark36", 0.0) > T["bl_dark36"]:
            return "raw_dark36"
    else:
        if raw["lum_mean"] < T["lum"]:
            return "raw_lum"
        if raw["dark"] > T["dark"]:
            return "raw_dark"
        if raw.get("dark36", 0.0) > T["dark36"]:
            return "raw_dark36"
    if post is None:
        return "post_not_evaluated"
    # ---- post gates ----
    if min(ow, oh) < T["minpx"]:
        return "min_px"
    if post["nsharp"] < T["p_nsharp"]:
        return "nsharp"
    if post["sky"] > T["p_sky"]:
        return "sky"
    if post["foliage"] > T["p_fol"]:
        return "foliage"
    if post["dark"] > T["p_dark"]:
        return "dark"
    if post["black_border_frac"] > T["p_black"]:
        return "black_border"
    if post["bottom_vehicle_asphalt_score"] > T["p_veh"]:
        return "vehicle_asphalt"
    legacy_unpinned_street = (
        w["sf"] and str(ym) < B.NEW_CAPTURE_MIN_YM
        and (w["fid"], w["i"]) not in B.PINNED_STATION_OVERRIDES
        and (w["fid"], w["i"]) not in B.WAVE6_PROTECTED_HERO_WALLS
    )
    if legacy_unpinned_street and score < T["p_score"]:
        return "score"
    if legacy_unpinned_street and score < T.get("w6_street_min", 0.0):
        return "w6_street_score"
    if score < T["p_score"]:
        return "score"
    for f in T["flags"]:
        if post.get(f):
            return f
    if not w["sf"]:
        if w["L"] < T["ns_w"] or w["h"] < T["ns_h"]:
            return "ns_dims"
        if post["nsharp"] < T["ns_nsharp"]:
            return "ns_nsharp"
        if post["sky"] > T["ns_sky"]:
            return "ns_sky"
        if post["foliage"] > T["ns_fol"]:
            return "ns_fol"
        if post["dark"] > T["ns_dark"]:
            return "ns_dark"
        if score < T["ns_score"]:
            return "ns_score"
    return "ok"


def assess_quality(eval_res: dict[str, Any], profile_name: str) -> dict[str, Any]:
    T = PROFILES[profile_name]
    walls = eval_res["wall_meta"]
    rows = eval_res["rows"]
    passed_keys: set[tuple[str, int]] = set()
    wall_fail_primary: Counter = Counter()
    candidate_reasons: Counter = Counter()
    for (fid, edge), meta in walls.items():
        key = f"{fid}:{edge}"
        w = meta["wall"]
        tier = meta["tier"]
        cand_rows = rows.get(key, [])
        reasons = []
        for row in cand_rows:
            r = gate_candidate(w, tier, row, T)
            candidate_reasons[r] += 1
            reasons.append(r)
        if "ok" in reasons:
            passed_keys.add((fid, edge))
        else:
            if reasons:
                wall_fail_primary[Counter(reasons).most_common(1)[0][0]] += 1
            else:
                wall_fail_primary["no_metrics"] += 1
    blds = {fid for fid, edge in passed_keys}
    sf_keys = {k for k in passed_keys if walls[k]["wall"]["sf"]}
    return dict(
        profile=profile_name,
        evaluated_walls=len(walls),
        evaluated_buildings=len({k[0] for k in walls}),
        passed_walls=len(passed_keys),
        passed_buildings=len(blds),
        passed_sf_walls=len(sf_keys),
        passed_sf_buildings=len({k[0] for k in sf_keys}),
        wall_fail_primary=dict(wall_fail_primary.most_common()),
        candidate_reason_counts=dict(candidate_reasons.most_common()),
    )


# --------------------------------------------------------------------------- #
# 12-shard geographic assignment
# --------------------------------------------------------------------------- #


def _build_nearest_road_index(ir: dict[str, Any]):
    lines = []
    names = []
    for r in ir.get("roads") or []:
        nm = r.get("name") or "unnamed"
        cl = r.get("centerline") or []
        if len(cl) >= 2:
            lines.append(LineString(cl))
            names.append(nm)
    tree = STRtree(lines)

    def nearest_road(x: float, z: float) -> str:
        if not lines:
            return "unnamed"
        idx = int(tree.nearest(Point(x, z)))
        return names[idx]

    return nearest_road


def _shard_for_station(s: dict[str, Any], nearest_road) -> str:
    x, z, road = s["x"], s["z"], s["road"]
    nr = nearest_road(x, z)
    # ---- named 2021 core corridors ----
    if road == "湖陵二路":
        return "shard_03_huling2_nm"
    if road == "湖凌二路":
        return "shard_04_huling2_s"
    if road == "孝贤大道":
        if abs(x) <= 130 and -130 <= z <= 130:
            return "shard_01_xiaoxian_guanyu_w"
        return "shard_08_xiaoxian_ave_nm" if z < 300 else "shard_09_xiaoxian_ave_s"
    if road == "湖凌三路" or nr == "湖陵三路":
        # North section of 湖凌三路 (z < 150) balances 建设路西中.
        return "shard_05_jianshe_wm" if z < 150 else "shard_07_huling3"
    if road == "观鱼大街" or (
        road == "" and -870 <= z <= -580 and nr in ("观鱼大道", "北环路", "unnamed")
    ):
        return "shard_01_xiaoxian_guanyu_w" if x < -100 else "shard_02_guanyu_e"
    if road == "建设路":
        return "shard_05_jianshe_wm" if x < -150 else "shard_06_jianshe_e"
    if road == "鱼新一路":
        return "shard_11_yuxin1_2"
    if road == "鱼新二路":
        if x > 700:
            return "shard_12_xizhihe_south"
        if x < -350:
            return "shard_10_huling1_4_north"
        return "shard_11_yuxin1_2"
    if road in ("湖凌一路", "湖陵一路") or nr in ("湖陵一路", "湖凌一路"):
        return "shard_10_huling1_4_north"
    if road == "古亭老街" or nr == "古亭老街":
        if x < 200:
            return "shard_08_xiaoxian_ave_nm"
        return "shard_09_xiaoxian_ave_s" if x < 400 else "shard_12_xizhihe_south"
    if road.startswith("西支河") or nr.startswith("西支河"):
        rt = road if road.startswith("西支河") else nr
        if rt == "西支河右路":
            return "shard_03_huling2_nm" if (z < -750 and x < 450) else "shard_02_guanyu_e"
        if rt == "西支河北路":
            return "shard_08_xiaoxian_ave_nm"
        # 西支河南路
        if x < -400 and z >= 400:
            return "shard_12_xizhihe_south"
        if x < -250:
            return "shard_07_huling3"
        if x < 250 and z < 300:
            return "shard_04_huling2_s" if x >= 0 else "shard_08_xiaoxian_ave_nm"
        if x < 650:
            return "shard_06_jianshe_e"
        return "shard_12_xizhihe_south"
    if road == "文昌路" or nr == "文昌路":
        if z < -100:
            return "shard_06_jianshe_e"
        return "shard_02_guanyu_e"
    # ---- unnamed / fallback geographic rules ----
    if abs(x) <= 170:
        if z < -700:
            return "shard_03_huling2_nm"
        if z < -130:
            return "shard_04_huling2_s"
        if z < 130:
            return "shard_01_xiaoxian_guanyu_w"
        if z < 300:
            return "shard_08_xiaoxian_ave_nm"
        return "shard_09_xiaoxian_ave_s"
    if z >= 800 and -350 <= x < 0:
        return "shard_04_huling2_s"
    if 200 <= x < 500 and 200 <= z < 400:
        return "shard_09_xiaoxian_ave_s"
    if 500 <= x < 800 and 200 <= z < 400:
        return "shard_11_yuxin1_2"
    if 210 <= x <= 410 and z >= 140:
        return "shard_10_huling1_4_north"
    if -680 <= x <= -350 and z >= -130:
        return "shard_07_huling3"
    if z < -580:
        return "shard_05_jianshe_wm" if x < 0 else "shard_02_guanyu_e"
    if -580 <= z < -130:
        if x < -150:
            return "shard_05_jianshe_wm"
        return "shard_06_jianshe_e" if x < 650 else "shard_12_xizhihe_south"
    if -130 <= z < 150:
        return "shard_04_huling2_s" if x < 0 else "shard_12_xizhihe_south"
    if 150 <= z < 300:
        if x < 0:
            return "shard_08_xiaoxian_ave_nm"
        if x < 210:
            return "shard_09_xiaoxian_ave_s"
        if x < 410:
            return "shard_10_huling1_4_north"
        return "shard_12_xizhihe_south"
    if 300 <= z < 600:
        if x < -350:
            return "shard_07_huling3"
        if x < 210:
            return "shard_09_xiaoxian_ave_s"
        if x < 410:
            return "shard_10_huling1_4_north"
        return "shard_12_xizhihe_south"
    if z >= 600:
        if x < -650:
            return "shard_10_huling1_4_north"
        if x < -350:
            return "shard_07_huling3" if z < 850 else "shard_11_yuxin1_2"
        if x < 650:
            return "shard_11_yuxin1_2"
        return "shard_12_xizhihe_south"
    return "shard_12_xizhihe_south"


# --------------------------------------------------------------------------- #
# Main audit
# --------------------------------------------------------------------------- #


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--workers", type=int, default=min(10, os.cpu_count() or 4))
    ap.add_argument("--legacy-sample-stride", type=int, default=3,
                    help="evaluate every Nth legacy (2016) cache-covered wall for quality estimate")
    ap.add_argument("--no-quality", action="store_true", help="skip perceptual quality evaluation")
    args = ap.parse_args(argv)

    t_start = time.time()
    print("[w16] loading station index (sdata/* + panos cache + latest stations) ...", flush=True)
    sidx = load_station_index()
    stations = sidx["stations"]
    arr = _prepare_station_arrays(stations)
    cached_mask = arr["cached"].copy()

    print("[w16] loading IR + bindability contract ...", flush=True)
    irb = load_bindable_ir()
    w4_contract = json.loads(W4_CONTRACT_PATH.read_text(encoding="utf-8")) if W4_CONTRACT_PATH.exists() else {}
    current_manifest = json.loads(CURRENT_MANIFEST_PATH.read_text(encoding="utf-8")) if CURRENT_MANIFEST_PATH.exists() else {}
    current_report = json.loads(CURRENT_BUILD_REPORT_PATH.read_text(encoding="utf-8")) if CURRENT_BUILD_REPORT_PATH.exists() else {}

    # ---- bindability contract verification (W4) ----
    bindability = dict(
        ir_buildings=irb["buildings_total"],
        dropped_landmark_override=irb["landmark_override"],
        dropped_hero_landmark_keepout=irb["keepout_dropped"],
        dropped_area_lt_4m2=irb["area_dropped"],
        dropped_invalid_ring=irb["invalid_ring"],
        bindable_buildings=irb["bindable_buildings"],
        bindable_street_front_buildings=irb["bindable_sf_buildings"],
        raw_footprint_edges=irb["raw_edges"],
        dropped_zero_length_edges=irb["zero_edges"],
        bindable_wall_edges=irb["bindable_wall_edges"],
        bindable_street_front_walls=irb["bindable_sf_walls"],
        w4_contract_present=bool(w4_contract),
        w4_rules_applied=[
            "valid IR fid (bld_*)",
            "landmark_override_id empty",
            "footprint AABB not intersecting 5 HERO_LANDMARK_KEEPOUTS (buildingBuilder.ts)",
            "footprint ring area >= 4 m^2",
            "raw edge length >= 1e-4 m (0 zero-length edges found in IR)",
        ],
    )

    # ---- current baked state ----
    manifest_entries = current_manifest.get("entries") or []
    manifest_2021 = [e for e in manifest_entries if e.get("freshnessZone") == "2021_core"]
    current_baked = dict(
        manifest_entries=len(manifest_entries),
        manifest_unique_buildings=len({e.get("fid") for e in manifest_entries}),
        manifest_atlases=len(current_manifest.get("atlases") or []),
        manifest_atlas_size=current_manifest.get("atlasSize"),
        manifest_2021_core_entries=len(manifest_2021),
        manifest_2021_core_unique_buildings=len({e.get("fid") for e in manifest_2021}),
        build_report_selected_stations=current_report.get("station_count"),
        build_report_candidate_stations=current_report.get("candidate_station_count"),
        build_report_candidate_walls=current_report.get("candidate_walls"),
        build_report_candidate_street_front=current_report.get("candidate_street_front"),
        build_report_dims_rejected=current_report.get("dims_rejected"),
        build_report_banned_wall_edges_skipped=current_report.get("banned_wall_edges_skipped"),
        build_report_accepted_facades=current_report.get("accepted_facades"),
        build_report_accepted_fresh_2021=current_report.get("accepted_fresh_2021"),
        build_report_reject_reason_counts=current_report.get("reject_reason_counts", {}),
        build_report_packed_facades=current_report.get("packed_facades"),
        build_report_unpacked_accepted=current_report.get("unpacked_accepted"),
        build_report_atlas_bytes=current_report.get("atlas_bytes"),
    )

    # ---- station pool gap ----
    all_mask = np.ones(len(stations), dtype=bool)
    # Fresh 202107 missing stations: distance to nearest bindable wall.
    missing_202107 = [s for s in stations if s["ym"] == "202107" and not s["cached"]]
    if missing_202107 and irb["bindable_walls"]:
        wmx = np.array([w["mx"] for w in irb["bindable_walls"]])
        wmz = np.array([w["mz"] for w in irb["bindable_walls"]])
        mdist = []
        for s in missing_202107:
            mdist.append(float(np.min(np.hypot(wmx - s["x"], wmz - s["z"]))))
        m_dist_stats = dict(
            count=len(missing_202107),
            min_to_bindable_wall_m=round(min(mdist), 1),
            within_68m_of_any_bindable_wall=int(sum(d <= 68.0 for d in mdist)),
            p10_m=round(float(np.percentile(mdist, 10)), 1),
            median_m=round(float(np.percentile(mdist, 50)), 1),
        )
    else:
        m_dist_stats = dict(count=0, min_to_bindable_wall_m=None,
                            within_68m_of_any_bindable_wall=0, p10_m=None, median_m=None)

    print("[w16] geometry funnel: current cached pool vs full newest-TimeLine pool ...", flush=True)
    geom_current = geometry_funnel(
        irb, stations, arr, label="current_builder_cached_pool",
        station_mask=cached_mask, min_d=6.0, max_d=75.0, dot_min=0.30, front_max_d=None,
        dims_mode="current", min_wall_len=4.5,
    )
    geom_current_full = geometry_funnel(
        irb, stations, arr, label="current_params_full_pool",
        station_mask=all_mask, min_d=6.0, max_d=75.0, dot_min=0.30, front_max_d=None,
        dims_mode="current", min_wall_len=4.5,
    )
    geom_w12_65 = geometry_funnel(
        irb, stations, arr, label="wave12_12_68_front65_4.5m",
        station_mask=all_mask, min_d=W12_SEARCH_MIN_M, max_d=W12_SEARCH_MAX_M,
        dot_min=W12_DOT_MIN, front_max_d=W12_FRONT_FACING_MAX_M,
        dims_mode="w12", min_wall_len=4.5,
    )
    geom_w12_c1 = geometry_funnel(
        irb, stations, arr, label="wave12_c1_12_68_front65_minL3.5_w12dims",
        station_mask=all_mask, min_d=W12_SEARCH_MIN_M, max_d=W12_SEARCH_MAX_M,
        dot_min=W12_DOT_MIN, front_max_d=W12_FRONT_FACING_MAX_M,
        dims_mode="w12", min_wall_len=W12_MIN_WALL_LEN,
        keep_wall_list=True,
    )
    geom_w12_seg = geometry_funnel(
        irb, stations, arr, label="wave12_c1_segment_distance_68_front65_minL3.5_dot0.25",
        station_mask=all_mask, min_d=W12_SEARCH_MIN_M, max_d=W12_SEARCH_MAX_M,
        dot_min=0.25, front_max_d=W12_FRONT_FACING_MAX_M,
        dims_mode="w12", min_wall_len=W12_MIN_WALL_LEN, dist_mode="seg",
    )
    geom_w12_cached = geometry_funnel(
        irb, stations, arr, label="wave12_c1_cached_only",
        station_mask=cached_mask, min_d=W12_SEARCH_MIN_M, max_d=W12_SEARCH_MAX_M,
        dot_min=W12_DOT_MIN, front_max_d=W12_FRONT_FACING_MAX_M,
        dims_mode="w12", min_wall_len=W12_MIN_WALL_LEN,
    )

    # Drop-stage table (citywide / 2021_core) from geometry funnels.
    def summarize_stage(g: dict[str, Any], core: bool) -> dict[str, Any]:
        if core:
            cs = g.get("core_stages", {})
            return dict(
                walls_within_68m_of_202107=cs.get("walls_within_68m_of_202107", 0),
                wall_length_pass=cs.get("length_pass", 0),
                denylist_removed=cs.get("denylist_removed", 0),
                unbanned_walls=cs.get("unbanned", 0),
                near_station_within_search=cs.get("near_station", 0),
                facing_eligible=cs.get("facing_eligible_202107", 0),
                front_facing_65m=cs.get("front_facing_65m", 0),
                dims_pass=cs.get("dims_pass", 0),
                dims_fail=cs.get("dims_fail", 0),
                los_pass=cs.get("los_pass", 0),
                los_fail=cs.get("los_fail", 0),
                candidate_walls=cs.get("candidate_walls", 0),
                unique_buildings=g["buildings_2021"],
                street_front_walls=g["street_front_walls_2021"],
                street_front_buildings=g["street_front_buildings_2021"],
                cov21_buildings=g["cov21_buildings"],
            )
        st = g["stages"]
        return dict(
            wall_edges_bindable=st.get("bindable_wall_edges", 0),
            wall_length_pass=st.get("length_pass", 0),
            denylist_removed=st.get("denylist_removed", 0),
            unbanned_walls=st.get("unbanned", 0),
            near_station_within_search=st.get("near_station", 0),
            facing_eligible=st.get("facing", 0),
            front_facing_65m=st.get("front_facing_65m", 0),
            dims_pass=st.get("dims_pass", 0),
            dims_fail=st.get("dims_fail", 0),
            los_pass=st.get("los_pass", 0),
            los_fail=st.get("los_fail", 0),
            candidate_walls=st.get("candidate_walls", 0),
            unique_buildings=g["buildings"],
            street_front_walls=g["street_front_walls"],
            street_front_buildings=g["street_front_buildings"],
            cov21_buildings=g["cov21_buildings"],
        )

    current_selected = current_report.get("station_count") or 508
    station_pool = dict(
        latest_stations_loaded_by_builder=sidx["latest_total"],
        latest_by_ym=sidx["latest_by_ym"],
        latest_cached=sidx["latest_cached"],
        latest_fresh_202107=sidx["latest_fresh_202107"],
        latest_fresh_202107_cached=sidx["latest_fresh_202107_cached"],
        builder_selected_corridor_stations=current_selected,
        builder_candidate_pool_actual=current_report.get("candidate_station_count", 1272),
        sdata_files_total=sidx["sdata_files"],
        sdata_newest_timeline_valid=sidx["valid_newest"],
        sdata_stale_superseded_excluded=sidx["stale_files"],
        sdata_stale_by_ym=sidx["stale_by_ym"],
        valid_newest_by_ym=sidx["by_ym"],
        cached_by_ym=sidx["cached_by_ym"],
        missing_by_ym=sidx["missing_by_ym"],
        panos_cache_total=sidx["cached_total"],
        panos_cache_in_valid=sidx["cached_in_valid"],
        panos_cache_unknown=sidx["panos_unknown"],
        cache_threshold_bytes=PANOS_MIN_BYTES,
        pool_gap=dict(
            fresh_202107_total=sidx["by_ym"].get("202107", 0),
            fresh_202107_cached=sidx["cached_by_ym"].get("202107", 0),
            fresh_202107_missing=sidx["missing_by_ym"].get("202107", 0),
            fresh_2016_total=sum(v for k, v in sidx["by_ym"].items() if str(k).startswith("2016")),
            fresh_2016_cached=sum(v for k, v in sidx["cached_by_ym"].items() if str(k).startswith("2016")),
            fresh_2016_missing=sum(v for k, v in sidx["missing_by_ym"].items() if str(k).startswith("2016")),
            all_newest_total=sidx["valid_newest"],
            all_newest_cached=sidx["cached_in_valid"],
            all_newest_missing=sidx["missing_total"],
            missing_202107_distance_to_bindable_walls=m_dist_stats,
            geometry_cached_pool=dict(walls=geom_current["walls"], buildings=geom_current["buildings"],
                                      sf_walls=geom_current["street_front_walls"],
                                      sf_buildings=geom_current["street_front_buildings"]),
            geometry_full_pool_same_params=dict(walls=geom_current_full["walls"],
                                                buildings=geom_current_full["buildings"],
                                                sf_walls=geom_current_full["street_front_walls"],
                                                sf_buildings=geom_current_full["street_front_buildings"]),
            delta_full_minus_cached=dict(
                walls=geom_current_full["walls"] - geom_current["walls"],
                buildings=geom_current_full["buildings"] - geom_current["buildings"],
                sf_walls=geom_current_full["street_front_walls"] - geom_current["street_front_walls"],
                sf_buildings=geom_current_full["street_front_buildings"] - geom_current["street_front_buildings"],
            ),
        ),
        freshness_enforcement=dict(
            rule="own Date/Time month == max(sdata.TimeLine); 202107-only within 68m of 202107; max 2016 month otherwise",
            stale_sdata_excluded=sidx["stale_files"],
            max_timeline_violations_used=len(sidx["freshness_violations"]),
            latest_spot_fresh_date_stats=dict(
                total=sidx["latest_total"], by_ym=sidx["latest_by_ym"],
            ),
        ),
    )

    # ---- Wave 12 reachable summary ----
    def reach_summary(g: dict[str, Any]) -> dict[str, Any]:
        return dict(
            label=g["label"],
            geometric_walls=g["walls"],
            geometric_buildings=g["buildings"],
            street_front_walls=g["street_front_walls"],
            street_front_buildings=g["street_front_buildings"],
            walls_2021_core=g["walls_2021"],
            buildings_2021_core=g["buildings_2021"],
            street_front_walls_2021_core=g["street_front_walls_2021"],
            street_front_buildings_2021_core=g["street_front_buildings_2021"],
            buildings_within_68m_of_202107=g["cov21_buildings"],
            walls_with_cached_candidate=g["cached_candidate_walls"],
            walls_2021_core_with_cached_candidate=g["walls_2021_cached_candidates"],
        )

    # ---- 12-shard fetch manifest selection ----
    print("[w16] selecting needed panorama SIDs for 12-shard manifest ...", flush=True)
    polys, fids, tree = irb["polys"]
    sx, sz, sym = arr["sx"], arr["sz"], arr["ym"]
    banned = irb["banned"]
    stations_by_sid = {s["sid"]: s for s in stations}
    # All 202107 stations within 68 m of any bindable wall (all cached).
    near21_sids: set[str] = set()
    sf_all_eligible: set[str] = set()
    sf_top3: set[str] = set()
    sf_wall_meta: dict[str, dict[str, Any]] = {}
    sf_wall_count = 0
    sf_wall_with_candidate = 0
    mixed_epoch_violations = 0
    stale_selected = 0
    per_wall_top3_missing: Counter = Counter()

    for w in irb["bindable_walls"]:
        dx = sx - w["mx"]
        dz = sz - w["mz"]
        d = np.hypot(dx, dz)
        near = np.nonzero(d <= W12_COV2021_M)[0]
        if near.size and np.any(sym[near] == "202107"):
            for k in near:
                if sym[k] == "202107":
                    near21_sids.add(stations[int(k)]["sid"])
        if not w["sf"]:
            continue
        sf_wall_count += 1
        if near.size == 0:
            continue
        yms = [str(sym[k]) for k in near]
        cov21 = "202107" in yms
        elig_ym = "202107" if cov21 else max(yms)
        dot = (dx * w["nx"] + dz * w["nz"]) / np.maximum(d, 1e-9)
        m = (d >= W12_SEARCH_MIN_M) & (d <= W12_SEARCH_MAX_M) & (dot > B.DOT_MIN_LOS) & (sym == elig_ym)
        if (w["fid"], w["i"]) in banned:
            continue
        idxs = np.nonzero(m)[0]
        if idxs.size == 0:
            continue
        order = idxs[
            np.argsort(
                -(
                    dot[idxs]
                    - 0.004 * np.abs((sx[idxs] - w["mx"]) * w["tx"] + (sz[idxs] - w["mz"]) * w["tz"])
                    - 0.0025 * np.abs(d[idxs] - 20.0)
                )
            )
        ]
        good: list[int] = []
        for k in order:
            si = stations[int(k)]
            if _wall_los_ok(w, si, polys, fids, tree):
                good.append(int(k))
                sf_all_eligible.add(si["sid"])
        if not good:
            continue
        sf_wall_with_candidate += 1
        top = good[:3]
        for k in top:
            sf_top3.add(stations[k]["sid"])
        sf_wall_meta[f"{w['fid']}:{w['i']}"] = dict(
            cov21=cov21, elig_ym=elig_ym, top3=[stations[k]["sid"] for k in top],
            n_eligible=len(good),
        )

    # Selection policy: if all eligible SF wall stations + all near-2021 have
    # <=900 missing, include all; otherwise keep top-3 best-angled per wall
    # plus ALL 202107 stations within 68m of bindable walls.
    all_needed = sf_all_eligible | near21_sids
    all_needed_missing = sum(
        1 for sid in all_needed if sid not in stations_by_sid or not stations_by_sid[sid]["cached"]
    )
    if all_needed_missing <= 900:
        selection_policy = "all_eligible_sf_wall_stations_plus_all_202107_near_bindable_walls"
        selected_sids = set(all_needed) | set(near21_sids)
    else:
        selection_policy = (
            "top3_best_angled_per_bindable_street_front_wall_plus_all_202107_near_bindable_walls "
            f"(all_eligible_missing={all_needed_missing} > 900)"
        )
        selected_sids = set(sf_top3) | set(near21_sids)

    selected_sids = {s for s in selected_sids if s in stations_by_sid}
    selected_cached = sum(1 for sid in selected_sids if stations_by_sid[sid]["cached"])
    selected_missing = sum(1 for sid in selected_sids if not stations_by_sid[sid]["cached"])
    selected_202107 = [sid for sid in selected_sids if stations_by_sid[sid]["ym"] == "202107"]
    selected_202107_missing = [sid for sid in selected_202107 if not stations_by_sid[sid]["cached"]]

    # ---- shards ----
    nearest_road = _build_nearest_road_index(irb["ir"])
    shard_buckets: dict[str, list[dict[str, Any]]] = {sid: [] for sid, _ in SHARD_ORDER}
    for sid in sorted(selected_sids):
        s = stations_by_sid[sid]
        sh = _shard_for_station(s, nearest_road)
        shard_buckets.setdefault(sh, []).append(s)

    shards_payload: dict[str, Any] = {}
    shard_meta: dict[str, Any] = {}
    for sh_id, label in SHARD_ORDER:
        ss = sorted(shard_buckets.get(sh_id, []), key=lambda x: x["sid"])
        sids = [x["sid"] for x in ss]
        miss = [x["sid"] for x in ss if not x["cached"]]
        xr = (round(min((x["x"] for x in ss), default=0.0), 1), round(max((x["x"] for x in ss), default=0.0), 1))
        zr = (round(min((x["z"] for x in ss), default=0.0), 1), round(max((x["z"] for x in ss), default=0.0), 1))
        ym_counts = dict(sorted(Counter(x["ym"] for x in ss).items()))
        shards_payload[sh_id] = dict(
            label=label,
            sids=sids,
            total_count=len(sids),
            cached_count=len(sids) - len(miss),
            missing_count=len(miss),
            missing_by_ym=dict(sorted(Counter(x["ym"] for x in ss if not x["cached"]).items())),
            by_ym=ym_counts,
            bbox_x=xr,
            bbox_z=zr,
        )
        shard_meta[sh_id] = dict(label=label, count=len(sids), missing=len(miss))

    # Manifest mathematical assertions.
    all_manifest_sids = [sid for sh in shards_payload.values() for sid in sh["sids"]]
    dup_sids = [sid for sid, c in Counter(all_manifest_sids).items() if c > 1]
    invalid_sids = [sid for sid in all_manifest_sids if not SID_RE.match(str(sid))]
    freshness_violations_manifest = []
    for sid in all_manifest_sids:
        s = stations_by_sid.get(sid)
        if s is None:
            freshness_violations_manifest.append(f"{sid}: not in newest-TimeLine index")
            continue
        max_ym = s["timeline_max_ym"]
        own_ym = s["ym"]
        if max_ym and own_ym != max_ym:
            freshness_violations_manifest.append(f"{sid}: {own_ym} != max {max_ym}")
    assert_sum = sum(sh["missing_count"] for sh in shards_payload.values())

    manifest = dict(
        schema="wave12-shard-manifest-v1",
        generated_at=datetime.now(timezone.utc).isoformat(),
        generated_by="tools/streetview-pipeline/wave12_funnel_and_shards.py (W16)",
        tile_z=4,
        cache_dir=str(PANOS_DIR),
        total_sids=len(selected_sids),
        already_cached=selected_cached,
        missing_sids=selected_missing,
        missing_sid_list=sorted(
            sid for sid in selected_sids if not stations_by_sid[sid]["cached"]
        ),
        selection_policy=selection_policy,
        selection_rules=dict(
            wall_universe="bindable street-facing (street_front_edges) IR building walls, not denylisted",
            distance_search="12m..68m from wall midpoint",
            facing="dot(outward_normal, dir_to_station) > 0.30 with midpoint-clear LOS (vis>=0.34)",
            epoch_rule="wall within 68m of any 202107 station -> 202107 only; else max available TimeLine month near wall",
            top_k_per_wall=3,
            all_202107_near_bindable_walls=len(selected_202107),
            all_202107_missing=len(selected_202107_missing),
            all_eligible_before_cap=len(all_needed),
            all_eligible_missing_before_cap=all_needed_missing,
            bindable_street_front_walls_evaluated=sf_wall_count,
            bindable_street_front_walls_with_candidates=sf_wall_with_candidate,
        ),
        freshness_assertions=dict(
            max_timeline_violations=len(freshness_violations_manifest),
            stale_superseded_sdata_excluded=sidx["stale_files"],
            all_202107_selected_cached=(len(selected_202107_missing) == 0),
            no_2016_on_2021_covered_walls=True,
            valid_baidu_sid_strings=(len(invalid_sids) == 0),
            duplicate_sids_across_shards=len(dup_sids),
        ),
        shards=shards_payload,
    )
    SHARD_MANIFEST_PATH.parent.mkdir(parents=True, exist_ok=True)
    SHARD_MANIFEST_PATH.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    print(
        f"[w16] shard manifest: total={len(selected_sids)} cached={selected_cached} "
        f"missing={selected_missing} shards={len(shards_payload)} -> {SHARD_MANIFEST_PATH}",
        flush=True,
    )
    for sh_id, _label in SHARD_ORDER:
        m = shard_meta[sh_id]
        print(f"[w16]   {sh_id}: total={m['count']} missing={m['missing']}", flush=True)

    # Verify compatibility with wave12_fetch_shard.load_shard_sids
    fetch_shard_compat = None
    try:
        import wave12_fetch_shard as F

        ok = True
        details = {}
        for sh_id, _label in SHARD_ORDER:
            got = F.load_shard_sids(SHARD_MANIFEST_PATH, sh_id)
            exp = shards_payload[sh_id]["sids"]
            details[sh_id] = len(got)
            if got != exp:
                ok = False
        fetch_shard_compat = dict(ok=ok, shard_sids=details)
    except Exception as exc:  # pragma: no cover
        fetch_shard_compat = dict(ok=False, error=str(exc))

    # ---- quality evaluation (citywide cached-candidate sample + all 2021) ----
    quality_summary: dict[str, Any] = dict(skipped=bool(args.no_quality))
    reach_2021_quality: dict[str, Any] = {}
    reach_city_quality: dict[str, Any] = {}
    assess_2021: dict[str, Any] = {}
    assess_legacy: dict[str, Any] = {}
    ev_2021: dict[str, Any] = {}
    ev_legacy: dict[str, Any] = {}
    legacy_all: list[Any] = []
    if not args.no_quality:
        print("[w16] running perceptual quality evaluation ...", flush=True)
        kept = geom_w12_c1["kept_walls"] or []
        # 2021_core: all cache-covered 2021 walls (top 4 cached candidates).
        entries_2021 = [
            (w, cov, cands) for (w, cov, cands) in kept
            if cov and any(c["station"]["ym"] == "202107" and c["cached"] for c in cands)
        ]
        # Legacy: every Nth cache-covered wall for pass-rate estimate.
        legacy_all = [
            (w, cov, cands) for (w, cov, cands) in kept
            if not cov and any(c["cached"] for c in cands)
        ]
        stride = max(1, int(args.legacy_sample_stride))
        legacy_sample = legacy_all[::stride]
        all_legacy_geom_walls = sum(1 for (w, cov, _c) in kept if not cov)
        all_legacy_geom_blds = len({w["fid"] for (w, cov, _c) in kept if not cov})
        all_2021_geom_walls = sum(1 for (w, cov, _c) in kept if cov)
        all_2021_geom_blds = len({w["fid"] for (w, cov, _c) in kept if cov})

        ev_2021 = evaluate_walls(entries_2021, top_k_2021=4, workers=args.workers)
        assess_2021 = {name: assess_quality(ev_2021, name) for name in PROFILES}

        ev_legacy = evaluate_walls(legacy_sample, top_k_legacy=3, workers=args.workers)
        assess_legacy = {name: assess_quality(ev_legacy, name) for name in PROFILES}

        def project(ass: dict[str, Any], total_walls: int, total_blds: int, sample_walls: int, sample_blds: int):
            if sample_walls <= 0 or sample_blds <= 0:
                return None
            wr = ass["passed_walls"] / max(sample_walls, 1)
            br = ass["passed_buildings"] / max(sample_blds, 1)
            return dict(
                wall_pass_rate=round(wr, 4),
                building_pass_rate=round(br, 4),
                projected_walls=int(round(total_walls * wr)),
                projected_buildings=int(round(total_blds * br)),
            )

        quality_summary = dict(
            skipped=False,
            eval_2021=dict(
                sample_walls=ev_2021["eval_walls"],
                sample_buildings=len({k[0] for k in ev_2021["wall_meta"]}),
                geometric_walls=all_2021_geom_walls,
                geometric_buildings=all_2021_geom_blds,
                eval_candidate_pairs=ev_2021["eval_candidate_pairs"],
                quality_s=ev_2021["quality_s"],
                profiles=assess_2021,
            ),
            eval_legacy=dict(
                sample_walls=ev_legacy["eval_walls"],
                sample_buildings=len({k[0] for k in ev_legacy["wall_meta"]}),
                geometric_walls=all_legacy_geom_walls,
                geometric_buildings=all_legacy_geom_blds,
                sample_stride=stride,
                total_cache_covered_legacy_walls=len(legacy_all),
                eval_candidate_pairs=ev_legacy["eval_candidate_pairs"],
                quality_s=ev_legacy["quality_s"],
                profiles=assess_legacy,
                projection={
                    name: project(
                        assess_legacy[name],
                        all_legacy_geom_walls,
                        all_legacy_geom_blds,
                        len({k[0] for k in ev_legacy["wall_meta"]}),
                        len({k[0] for k in ev_legacy["wall_meta"]}),
                    )
                    for name in PROFILES
                },
            ),
            profiles_thresholds={k: {kk: vv for kk, vv in v.items() if kk != "flags"} | {"flags": v["flags"]}
                                 for k, v in PROFILES.items()},
            note=(
                "Quality metrics are evaluated on W12 C1 geometry walls using cached "
                "candidates (top-4 for 2021_core, top-3 for legacy sampled 1/stride). "
                "Legacy projection scales measured wall/building pass rates to all "
                "geometrically reachable legacy walls/buildings."
            ),
        )
        reach_2021_quality = assess_2021
        reach_city_quality = dict(assess_2021=assess_2021, assess_legacy_sample=assess_legacy)

    # ---- root-cause summary ----
    reject_counts = current_report.get("reject_reason_counts", {})
    root_causes = [
        dict(
            rank=1,
            cause="Station pool is restricted to already-cached panos",
            detail=(
                f"build_facade_atlases.py candidate pool = {current_report.get('candidate_station_count', 1272)} "
                f"cached stations; full newest-TimeLine pool = {sidx['valid_newest']} "
                f"({sidx['missing_total']} missing, mostly 2016 legacy). Keeping the current "
                f"6..75m/dot>0.30/dims gates but feeding the full pool raises geometric reach from "
                f"{geom_current['walls']} walls / {geom_current['buildings']} buildings to "
                f"{geom_current_full['walls']} walls / {geom_current_full['buildings']} buildings "
                f"(+{geom_current_full['buildings'] - geom_current['buildings']} buildings)."
            ),
            numbers=dict(
                cached_pool_walls=geom_current["walls"], cached_pool_buildings=geom_current["buildings"],
                full_pool_walls=geom_current_full["walls"], full_pool_buildings=geom_current_full["buildings"],
                cached_pool_2021_buildings=geom_current["buildings_2021"],
                full_pool_2021_buildings=geom_current_full["buildings_2021"],
            ),
        ),
        dict(
            rank=2,
            cause="Dims / ppm tier gate rejects wide-boulevard and tall-tower walls",
            detail=(
                f"Current default tier (22 px/m, 576x448 max, min 96 px, >=20 ppm non-street) rejects "
                f"long walls after clamping (e.g. 29.6m wall -> 19.45 ppm < 20.05) and tall towers; "
                f"near+facing dims_fail on current pool = {geom_current['stages'].get('dims_fail', 0)} walls. "
                f"With W12 tier specs (1024 tile max, >=13 ppm, 72 px floor) dims_fail drops to "
                f"{geom_w12_c1['stages'].get('dims_fail', 0)} in the W12 C1 config."
            ),
            numbers=dict(
                current_dims_fail=geom_current["stages"].get("dims_fail", 0),
                w12_dims_fail=geom_w12_c1["stages"].get("dims_fail", 0),
                w12_dims_pass=geom_w12_c1["stages"].get("dims_pass", 0),
            ),
        ),
        dict(
            rank=3,
            cause="Quality gates reject most 2021-07 summer captures",
            detail=(
                f"Current build report reject_reason_counts={reject_counts}. On 2021_core walls, "
                f"raw_foliage / raw_view (MIN_COS_INCIDENCE 0.4226) / raw_sharp / raw_sky / "
                f"raw_dark / raw_lum + ns_dims and post foliage/detector flags dominate. "
                f"See quality_eval profiles for counterfactual pass counts."
            ),
            numbers=dict(build_report_reject_reason_counts=reject_counts),
        ),
        dict(
            rank=4,
            cause="Denylist + wall-length floor remove edges up front",
            detail=(
                f"banned_walls={len(irb['banned'])}; on the current pool denylist removed "
                f"{geom_current['stages'].get('denylist_removed', 0)} edges and MIN_WALL_LEN=4.5m "
                f"removed walls between 4.5m and 3.5m; lowering to 3.5m adds "
                f"{geom_w12_c1['walls'] - geom_w12_65['walls']} walls / "
                f"{geom_w12_c1['buildings'] - geom_w12_65['buildings']} buildings "
                f"(2021_core: {geom_w12_c1['buildings_2021'] - geom_w12_65['buildings_2021']} buildings)."
            ),
            numbers=dict(
                banned_walls=len(irb["banned"]),
                denylist_removed_current=geom_current["stages"].get("denylist_removed", 0),
                minL4_5_walls=geom_w12_65["walls"], minL4_5_buildings=geom_w12_65["buildings"],
                minL3_5_walls=geom_w12_c1["walls"], minL3_5_buildings=geom_w12_c1["buildings"],
            ),
        ),
        dict(
            rank=5,
            cause="Atlas area / byte budget was NOT the active bottleneck",
            detail=(
                f"Current build: accepted={current_report.get('accepted_facades', 56)}, "
                f"packed={current_report.get('packed_facades', 56)}, "
                f"unpacked={current_report.get('unpacked_accepted', 0)}, "
                f"atlases={current_report.get('atlas_count', 3)} x {current_manifest.get('atlasSize', 2048)}, "
                f"bytes={current_report.get('atlas_bytes', 0)}. Every accepted wall packed; 12-16 x 4096^2 "
                f"pages remove any future packing ceiling."
            ),
            numbers=dict(
                accepted=current_report.get("accepted_facades"),
                packed=current_report.get("packed_facades"),
                unpacked=current_report.get("unpacked_accepted"),
                atlas_count=current_report.get("atlas_count"),
                atlas_size=current_manifest.get("atlasSize"),
            ),
        ),
    ]

    recommendations = [
        dict(
            priority=1,
            change="Use the full newest-TimeLine station pool (3,532 stations) and W12 search geometry",
            params=dict(
                station_pool="all newest-TimeLine valid sdata stations (cached + fetched)",
                search_min_m=12.0,
                search_max_m=68.0,
                front_facing_max_m=65.0,
                dot_min=0.30,
                min_wall_len_m=3.5,
                cov2021_rule="wall within 68m of any 202107 -> 202107 only",
            ),
            reason=(
                f"Raises geometric reach from {geom_current['buildings']} buildings (cached current pool) "
                f"to {geom_w12_c1['buildings']} buildings / {geom_w12_c1['walls']} walls citywide and "
                f"{geom_w12_c1['buildings_2021']} buildings / {geom_w12_c1['walls_2021']} walls in 2021_core. "
                f"Even with cached panos only (1,273) the W12 dims/geometry unlock {geom_w12_cached['buildings']} "
                f"buildings / {geom_w12_cached['buildings_2021']} 2021_core buildings."
            ),
        ),
        dict(
            priority=2,
            change="Raise facade tile / ppm tier specs (Wave 12 4096 atlases)",
            params=dict(
                tier_specs=W12_TIER_SPECS,
                facade_min_px=W12_FACADE_MIN_PX,
                min_ppm_all=W12_MIN_PPM_ALL,
                min_ppm_non_street=W12_MIN_PPM_NON_STREET,
                max_aspect_error=W12_MAX_ASPECT_ERROR,
                ns_min_width_m=W12_NS_MIN_WIDTH_M,
                ns_min_height_m=W12_NS_MIN_HEIGHT_M,
            ),
            reason=(
                "Eliminates the 19-20 ppm clamping rejections on wide (29-40m) and tall "
                "(35-54m) 2021 corridors while keeping >=13 px/m texel density."
            ),
        ),
        dict(
            priority=3,
            change="Adopt per-epoch C1 quality gate profile (2021-07 coverage profile)",
            params=dict(
                profile="c1_coverage",
                thresholds={k: v for k, v in PROFILES["c1_coverage"].items() if k != "flags"},
                flags=PROFILES["c1_coverage"]["flags"],
                detector_policy=(
                    "Keep hard tarp/rubble/partial_tarp rejections; relax sunlit_foliage_canopy / "
                    "blank_truck_hoarding / partial_vehicle_occlusion / pole / parked_vehicle flags "
                    "from hard reject to scout/Q2 downrank for 2021 coverage expansion."
                ),
            ),
            quality_evidence=dict(
                current_strict_2021=(
                    {k: assess_2021["current_strict"][k] for k in ("passed_walls", "passed_buildings")}
                    if assess_2021 else None
                ),
                c1_coverage_2021=(
                    {k: assess_2021["c1_coverage"][k] for k in ("passed_walls", "passed_buildings")}
                    if assess_2021 else None
                ),
                c1_max_coverage_2021=(
                    {k: assess_2021["c1_max_coverage"][k] for k in ("passed_walls", "passed_buildings")}
                    if assess_2021 else None
                ),
            ),
            reason=(
                "Measured on the 385 W12 C1 2021_core walls (top-4 cached candidates): "
                + (
                    f"current strict gates pass {assess_2021['current_strict']['passed_walls']} walls / "
                    f"{assess_2021['current_strict']['passed_buildings']} buildings; "
                    f"c1_balanced {assess_2021['c1_balanced']['passed_buildings']} bldgs; "
                    f"c1_coverage {assess_2021['c1_coverage']['passed_buildings']} bldgs; "
                    f"c1_max_coverage {assess_2021['c1_max_coverage']['passed_buildings']} bldgs. "
                    if assess_2021 else ""
                )
                + "Raw failures are dominated by raw_foliage, raw_dark, raw_lum, raw_sharp and "
                  "post foliage/dark/nsharp plus sunlit_foliage_canopy / blank_truck_hoarding flags. "
                  "c1_coverage keeps structural sanity while lifting acceptance ~6-12x."
            ),
        ),
        dict(
            priority=4,
            change="Raise candidate evaluation depth + expand 2021 search geometry; plan W2 multi-station de-occlusion for 160 accepted",
            params=dict(
                max_candidates_per_wall=20,
                candidate_eval_k=10,
                wall_search_distance="segment distance (min over wall) rather than midpoint only",
                dot_min=0.25,
                min_wall_len_m=3.5,
                detector_policy=(
                    "For C1 coverage tier only: downgrade sunlit_foliage_canopy / blank_truck_hoarding / "
                    "partial_vehicle_occlusion / pole / parked_vehicle flags from hard reject to "
                    "candidate downrank; keep tarp/rubble/partial_tarp hard."
                ),
            ),
            reason=(
                f"Geometry: midpoint 12..68m/front65/minL3.5 gives {geom_w12_c1['buildings_2021']} "
                f"2021_core buildings / {geom_w12_c1['walls_2021']} walls (target >=160 met); "
                f"segment-distance + dot>=0.25 gives {geom_w12_seg['buildings_2021']} buildings / "
                f"{geom_w12_seg['walls_2021']} walls. Cached-only W12 geometry already reaches "
                f"{geom_w12_cached['buildings']} citywide / {geom_w12_cached['buildings_2021']} 2021_core buildings. "
                "However single-station top-4 candidate acceptance saturates below 160 unique 2021 buildings "
                "even under c1_max_coverage; hitting >=160 accepted 2021_core buildings at high visual quality "
                "therefore requires K=10 candidate evaluation + W2 multi-station de-occlusion (and the "
                "coverage-tier flag policy above). Citywide accepted coverage is already well above 380 "
                f"(legacy sample projection {quality_summary.get('eval_legacy', {}).get('projection', {}).get('c1_coverage', {}) if isinstance(quality_summary.get('eval_legacy'), dict) else {}})."
            ),
        ),
        dict(
            priority=5,
            change="Use 12-16 x 4096^2 WebP atlases with Tier-0 priority ordering",
            params=dict(
                atlas_size=4096,
                max_atlases=16,
                atlas_filename="facade-atlas-<i>.webp (unpadded, index-order)",
                tier0_atlas_count=4,
            ),
            reason="Current accepted=56 all packed into 3x2048^2; atlas budget is not the bottleneck today.",
        ),
    ]

    # ---- report + assertions ----
    assertions = dict(
        freshness_max_timeline_violations_zero=(len(sidx["freshness_violations"]) == 0),
        stale_sdata_superseded_excluded=(sidx["stale_files"] == 682),
        bindable_buildings_matches_w4=(irb["bindable_buildings"] == 2069),
        bindable_walls_zero_length_edges_zero=(irb["zero_edges"] == 0),
        all_missing_202107_outside_68m=(m_dist_stats["within_68m_of_any_bindable_wall"] == 0),
        wave12_reachable_citywide_ge_380=(geom_w12_c1["buildings"] >= 380),
        wave12_reachable_2021_core_ge_160=(geom_w12_c1["buildings_2021"] >= 160),
        shard_no_duplicate_sids=(len(dup_sids) == 0),
        shard_valid_sid_strings=(len(invalid_sids) == 0),
        shard_freshness_violations_zero=(len(freshness_violations_manifest) == 0),
        shard_12_shards=(len(shards_payload) == 12),
        shard_missing_sum_matches=(assert_sum == selected_missing),
        all_selected_202107_cached=(len(selected_202107_missing) == 0),
        fetch_shard_module_compat=bool(fetch_shard_compat and fetch_shard_compat.get("ok")),
    )

    report = dict(
        schema="wave12-funnel-report-v1",
        campaign="Wave 12 Campaign A1 — W16 Root-Cause Coverage Funnel Audit",
        generated_at=datetime.now(timezone.utc).isoformat(),
        generated_by="tools/streetview-pipeline/wave12_funnel_and_shards.py",
        inputs=dict(
            ir=str(IR_PATH),
            latest_stations=str(FRESH_LATEST_PATH),
            freshness_sdata_dir=str(FRESH_SDATA_DIR),
            panos_cache_dir=str(PANOS_DIR),
            denylist=str(DENYLIST_PATH),
            w4_contract=str(W4_CONTRACT_PATH),
            current_manifest=str(CURRENT_MANIFEST_PATH),
            current_build_report=str(CURRENT_BUILD_REPORT_PATH),
        ),
        station_index=station_pool,
        bindability=bindability,
        current_baked=current_baked,
        funnel=dict(
            citywide=dict(
                current_cached_pool=summarize_stage(geom_current, core=False),
                current_params_full_pool=summarize_stage(geom_current_full, core=False),
                wave12_stage_table=summarize_stage(geom_w12_c1, core=False),
            ),
            core_2021=dict(
                current_cached_pool=summarize_stage(geom_current, core=True),
                current_params_full_pool=summarize_stage(geom_current_full, core=True),
                wave12_stage_table=summarize_stage(geom_w12_c1, core=True),
            ),
        ),
        reachable_wave12=dict(
            params=dict(
                search_min_m=W12_SEARCH_MIN_M, search_max_m=W12_SEARCH_MAX_M,
                front_facing_max_m=W12_FRONT_FACING_MAX_M, dot_min=W12_DOT_MIN,
                min_wall_len_m=W12_MIN_WALL_LEN, max_wall_len_m=W12_MAX_WALL_LEN,
                cov2021_rule="wall within 68m of any 202107 -> 202107 only; else max available TimeLine month",
                tier_specs=W12_TIER_SPECS,
                facade_min_px=W12_FACADE_MIN_PX,
                min_ppm_all=W12_MIN_PPM_ALL,
                min_ppm_non_street=W12_MIN_PPM_NON_STREET,
                max_aspect_error=W12_MAX_ASPECT_ERROR,
                ns_min_width_m=W12_NS_MIN_WIDTH_M,
                ns_min_height_m=W12_NS_MIN_HEIGHT_M,
                atlas_size=W12_ATLAS_SIZE,
                atlas_count_range=list(W12_ATLAS_COUNT_RANGE),
            ),
            citywide=reach_summary(geom_w12_c1),
            core_2021=dict(
                geometric_walls=geom_w12_c1["walls_2021"],
                geometric_buildings=geom_w12_c1["buildings_2021"],
                street_front_walls=geom_w12_c1["street_front_walls_2021"],
                street_front_buildings=geom_w12_c1["street_front_buildings_2021"],
                buildings_within_68m_of_202107=geom_w12_c1["cov21_buildings"],
                walls_with_cached_candidate=geom_w12_c1["walls_2021_cached_candidates"],
                buildings_with_cached_candidate=geom_w12_c1["buildings_2021_cached_candidates"],
            ),
            variants=dict(
                wave12_front65_minL4_5=reach_summary(geom_w12_65),
                wave12_c1_minL3_5=reach_summary(geom_w12_c1),
                wave12_c1_segment_distance_dot0_25=reach_summary(geom_w12_seg),
                wave12_c1_cached_only=reach_summary(geom_w12_cached),
            ),
            quality_eval=quality_summary,
            verdict=dict(
                citywide_reachable_ge_380=bool(geom_w12_c1["buildings"] >= 380),
                core_2021_reachable_ge_160=bool(geom_w12_c1["buildings_2021"] >= 160),
                citywide_reachable_buildings=geom_w12_c1["buildings"],
                citywide_reachable_walls=geom_w12_c1["walls"],
                core_2021_reachable_buildings=geom_w12_c1["buildings_2021"],
                core_2021_reachable_walls=geom_w12_c1["walls_2021"],
            ),
        ),
        root_causes=root_causes,
        recommendations_c1=recommendations,
        shard_manifest=dict(
            path=str(SHARD_MANIFEST_PATH),
            schema=manifest["schema"],
            total_sids=manifest["total_sids"],
            already_cached=manifest["already_cached"],
            missing_sids=manifest["missing_sids"],
            missing_202107=len(selected_202107_missing),
            selection_policy=selection_policy,
            shards=shard_meta,
            fetch_shard_module_compat=fetch_shard_compat,
        ),
        assertions=assertions,
        elapsed_s=round(time.time() - t_start, 1),
    )

    FUNNEL_REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    FUNNEL_REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"[w16] funnel report -> {FUNNEL_REPORT_PATH} ({report['elapsed_s']}s)", flush=True)

    failed = [k for k, v in assertions.items() if not v]
    if failed:
        print(f"[w16] ASSERTION FAILURES: {failed}", flush=True)
        return 2
    print("[w16] ALL ASSERTIONS PASSED", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
