#!/usr/bin/env python3
"""Wave 4 Batch 1 — Hero shots (09, 17 & all 5 audit shots) pixel & station audit.

Worker W1 (Streetview & Geo-Calibration Division, Wave 4, Ordinal 3).

What this script does
---------------------
1.  Reconstructs the current camera poses of audit Shots 04, 09, 17, 18, 19
    from scripts/robot-cyclist.mjs (including the Wave-3 Shot 17 re-camp at
    x=364.0, z=628.0, yaw=-1.05) and maps every currently visible manifest
    real-facade wall in each shot.
2.  Extracts readable (horizontally un-mirrored) manifest/atlas crops and emits
    ``protected_crisp_walls`` with exact ``fid:edgeIndex``, ``stationId`` and
    manifest QA metrics so W7 can pin/protect 100% of crisp, un-mirrored hero
    storefronts (including all right-side Shot 09 storefronts and the HUAWEI
    tile ``bld_01586 e4``, plus the named crisp walls).
3.  Deep station-by-station + visual crop audit at rectified hero resolution
    for:
      * ``bld_01616 e3`` (过桥米线 / 炸鸡王 wall, Shot 09) — every cached
        2016-04/2016-03 pano within 65 m (plus a freshness check of every
        nearby sdata record; AGENTS.md §2 max TimeLine).
      * Shot 17 defect walls: ``bld_01587 e0``, ``bld_01587 e1``,
        ``bld_01591 e2``, ``bld_01617 e5``, and ``bld_01585 e0/e1/e2/e3``.
    For every candidate station a rectified PNG crop (display-flipped so text
    reads normally) is written to /tmp/yutai-sv-cache/wave4_hero_crops/deep/
    and annotated contact sheets are built for visual inspection.
4.  Writes crisp per-wall verdicts (``PIN_STATION`` with exact stationId, or
    ``DENYLIST`` with reason + visual proof crop paths) to
    /tmp/yutai-sv-cache/wave4_hero_audit.json.

Write scope (strictly enforced):
  * this script
  * /tmp/yutai-sv-cache/wave4_hero_audit.json
  * /tmp/yutai-sv-cache/wave4_hero_crops/
All repo files, manifests, atlases, panos and sdata are read-only.

Usage
-----
    .venv/bin/python tools/streetview-pipeline/audit_wave4_hero_shots.py
"""

from __future__ import annotations

import json
import math
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
for p in (str(HERE), str(REPO_ROOT / "tools" / "map-compiler")):
    if p not in sys.path:
        sys.path.insert(0, p)

import build_facade_atlases as B  # noqa: E402

# --------------------------------------------------------------------------- #
# Paths
# --------------------------------------------------------------------------- #

FRESH_LATEST_PATH = Path("/tmp/yutai-sv-freshness/latest_yutai_stations.json")
FRESH_SDATA_DIR = Path("/tmp/yutai-sv-freshness/sdata")
CACHE_SDATA_DIR = Path("/tmp/yutai-sv-cache/sdata")
PANOS_DIR = Path("/tmp/yutai-sv-cache/panos")
MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
ATLAS_DIR = REPO_ROOT / "public" / "assets" / "facades"
ROBOT_SCRIPT_PATH = REPO_ROOT / "scripts" / "robot-cyclist.mjs"
REPORT_PATH = Path("/tmp/yutai-sv-cache/wave4_hero_audit.json")
CROPS_DIR = Path("/tmp/yutai-sv-cache/wave4_hero_crops")

# --------------------------------------------------------------------------- #
# Current shot camera poses (scripts/robot-cyclist.mjs, verified)
# Local ENU: x east, z south, y up.  Ride = first-person eye height 1.52 m,
# pitch 0 at snapshot stepFrame(0), vertical FOV 72 deg, aspect 1280x720.
# --------------------------------------------------------------------------- #

ASPECT = 1280.0 / 720.0
VFOV_DEG = 72.0
HFOV_DEG = math.degrees(2.0 * math.atan(math.tan(math.radians(VFOV_DEG / 2.0)) * ASPECT))
EYE_HEIGHT = 1.52

SHOTS: dict[str, dict[str, Any]] = {
    "04": dict(
        file="04_huling2_streetscape.png",
        title="湖陵二路商业街景 · 南行",
        kind="ride",
        x=27.17,
        z=475.0,
        yaw=-3.0596,
    ),
    "09": dict(
        file="09_yuxin1_commercial_signs.png",
        title="鱼新一路东行 · 沿街店招与骑楼立面",
        kind="ride",
        x=120.0,
        z=648.63,
        yaw=-1.4847,
    ),
    "17": dict(
        file="17_yuxin1_real_shopfronts.png",
        title="鱼新一路实景商铺 · 百度街景立面",
        kind="ride",
        x=364.0,
        z=628.0,
        yaw=-1.05,
    ),
    "18": dict(
        file="18_sinopec_school_gate.png",
        title="中石化易捷加油站 & 谷亭镇建设小学门楼",
        kind="free",
        pos=(427.0, 4.0, 623.73),
        lookAt=(463.75, 3.65, 607.94),
    ),
    "19": dict(
        file="19_huling2_2021_streetscape.png",
        title="孝贤大道 / 湖陵二路北段 · 2021-07 实景立面",
        kind="ride",
        x=-18.66,
        z=-175.39,
        yaw=0.0713,
    ),
}
SHOT_ORDER = ["04", "09", "17", "18", "19"]

# --------------------------------------------------------------------------- #
# Protected crisp hero walls (current manifest station/metrics read live).
# Labels come from visual inspection of the atlas crops in Wave 3 / Wave 4.
# --------------------------------------------------------------------------- #

PROTECTED_META: dict[tuple[str, int], dict[str, Any]] = {
    ("bld_01591", 3): dict(label="看戏机批发 / 电话 13562745845 (Shot 17 hero)", priority="hero"),
    ("bld_01557", 1): dict(label="晨光文具", priority="hero"),
    ("bld_01557", 5): dict(label="上海凤凰 全棚电动", priority="hero"),
    ("bld_01397", 5): dict(label="六六大顺酒楼", priority="hero"),
    ("bld_01397", 3): dict(label="六六大顺酒楼相邻店面", priority="protected"),
    ("bld_01610", 0): dict(
        label="OPPO / vivo / China Mobile",
        priority="hero",
        note=(
            "Brief labels bld_01610 e0 as 晨光文具, but the actual crop is "
            "OPPO / vivo / China Mobile; 晨光文具 is bld_01557 e1 (also protected)."
        ),
    ),
    ("bld_01605", 0): dict(label="鱼新一路高层店面", priority="hero"),
    ("bld_01607", 0): dict(
        label="hero crisp storefront (explicit Wave-4 protection)",
        priority="hero",
        note=(
            "Not inside current Shot 09 frustum (~77.6 deg left of forward axis, "
            "outside 52.2 deg half-FOV); protected because explicitly named crisp."
        ),
    ),
    ("bld_01586", 4): dict(
        label="HUAWEI / 华为体验店",
        priority="hero",
        note=(
            "HUAWEI tile = atlas1 manifest entry bld_01586 e4 (11.52x15.2 m, 27.35 px/m, "
            "score 0.95); ~135 m down Shot 04 corridor, beyond the 120 m hero cutoff; protected."
        ),
    ),
    ("bld_01640", 5): dict(
        label="京壳手机商城 / 时尚手机 / 手机配件 / 耳机充电 / 老年机专卖 / OPPO / vivo",
        priority="hero",
        note="ALL right-side Shot 09 storefronts live on this single 14.28x18.3 m wall.",
    ),
    ("bld_01645", 0): dict(label="手机维修 / SAMSUNG / vivo / 金谷", priority="protected"),
    ("bld_01645", 3): dict(label="金谷 旺铺出租", priority="protected"),
    ("bld_01647", 1): dict(label="金谷 旺铺出租", priority="protected"),
    ("bld_01608", 2): dict(label="手机维修 / 配件 (鱼新一路)", priority="protected"),
    ("bld_01509", 2): dict(label="手机维修 / 贴膜 / 配件", priority="protected"),
    ("bld_01550", 1): dict(label="咬一口 / 禾生茶庄 / 提拉米苏", priority="protected"),
    ("bld_01550", 2): dict(label="咬一口相邻沿街店面", priority="protected"),
    ("bld_01521", 3): dict(label="通广告 (tall narrow)", priority="protected"),
    ("bld_01586", 0): dict(label="江南… 沿街店面", priority="protected"),
    ("bld_01586", 2): dict(label="26 沿街店面", priority="protected"),
}

# Known visible / manifest walls that must NOT be in the protected crisp list.
NON_PROTECTED_VISIBLE_NOTES: dict[tuple[str, int], str] = {
    ("bld_01616", 3): "Shot 09 过桥米线/炸鸡王 wall: baked tree trunk/branches across sign — deep audit recommends DENYLIST.",
    ("bld_01587", 0): "Shot 17 tarp/umbrella dominated crop — deep audit recommends DENYLIST.",
    ("bld_01587", 1): "Shot 17 洛阳轴承 wall: baked utility pole + black interior band (QA P2-h); deep audit keeps current sharp station 21026315H.",
    ("bld_01625", 1): "Shot 18/17 backdrop: white box-truck fills ~70% of photo (QA-8 P2-o); not protected.",
    ("bld_01663", 0): "Shot 09 distant wide strip, 18.56 px/m low detail (QA-8 P2-1); not hero crisp.",
    ("bld_01606", 2): "Shot 09 mid-ground 43.9 px/m storefront partly behind tree canopy; not hero crisp.",
    ("bld_01591", 2): "Adjacent bay of hero building: all 4 facing stations show market tents/tarps/dark clutter — deep audit recommends DENYLIST.",
    ("bld_01617", 5): "Tarp/tent roof + old grey-brick houses, no storefront — deep audit recommends DENYLIST (QA-8 tile 149).",
    ("bld_01585", 2): "CLEAN storefront (鸿丰羊汤馆 / 老北京炸酱面) — deep audit PIN_STATION 09016300011604121221082125H; not in current 5-shot frustum; manifest bakes it at default 22 px/m (promote to 40/44 px/m if rendered).",
}

# --------------------------------------------------------------------------- #
# Deep-audit walls & verdict metadata
# --------------------------------------------------------------------------- #

DEEP_WALLS: list[tuple[str, int]] = [
    ("bld_01616", 3),
    ("bld_01587", 0),
    ("bld_01587", 1),
    ("bld_01591", 2),
    ("bld_01617", 5),
    ("bld_01585", 0),
    ("bld_01585", 1),
    ("bld_01585", 2),
    ("bld_01585", 3),
]

DEEP_VERDICTS: dict[str, dict[str, Any]] = {
    "bld_01616:3": dict(
        verdict="DENYLIST",
        stationId=None,
        current_manifest_station_id="09016300011604121220240035H",
        reason=(
            "All 11 cached 2016-04/2016-03 stations within 65 m (100% audited) bake the sidewalk "
            "spring tree trunk/branches across the yellow 过桥米线 sign and/or heavy tree/clutter "
            "across the wall; no station gives a clean view past the tree. Current 20240035H still "
            "shows a pale trunk crossing the yellow sign plus base clutter/pink figure. DENYLIST "
            "bld_01616:3 so the upgraded mullioned-glass procedural storefront + crisp procedural "
            "signage renders in Shot 09 with ZERO baked tree trunk."
        ),
    ),
    "bld_01587:0": dict(
        verdict="DENYLIST",
        stationId=None,
        current_manifest_station_id="09016300011604121221040245H",
        reason=(
            "All 8 cached stations within 65 m inspected: current 21040245H is ~55% striped market "
            "tarp + grey umbrella; 21053755H is dominated by a huge striped tarp + beige tent; "
            "21026315H (closest non-tarp crop) is a tree-trunk/wooden-board close-up failing post "
            "score (0.652<0.66); all others are blurred/dark/shutter/person. No clean storefront "
            "exists — DENYLIST to let procedural render."
        ),
    ),
    "bld_01587:1": dict(
        verdict="PIN_STATION",
        stationId="09016300011604121221026315H",
        current_manifest_station_id="09016300011604121221026315H",
        reason=(
            "Keep current sharp station 09016300011604121221026315H: crisp 洛阳轴承/6212733 wall "
            "(post nsharp 27.1 >=18.5, post_dark 0.26 <=0.33, score 0.782) and the only candidate "
            "passing post-harmony gates. Baked brown utility pole splitting the blue sign + black "
            "interior band at left edge (QA-5 P2-h) are intrinsic to this station; adjacent "
            "21013105H has cleaner composition/no pole across sign but is soft (post nsharp 16.5 "
            "<18.5 fail) and 20597385H is blurred (post nsharp 8.9 fail); 21040245H is dark/raw-fail."
        ),
    ),
    "bld_01591:2": dict(
        verdict="DENYLIST",
        stationId=None,
        current_manifest_station_id="09016300011604121221053755H",
        reason=(
            "All 4 facing cached stations inspected: current 21053755H is ~90% beige market-tent "
            "pyramid + red/white/blue striped tarp (tile 199 in QA-8); 21040245H is a dark red "
            "tricycle/vehicle, 21068965H and 21082125H are dark obstructed pedestrians/street "
            "clutter and fail raw gates. No storefront visible — DENYLIST."
        ),
    ),
    "bld_01617:5": dict(
        verdict="DENYLIST",
        stationId=None,
        current_manifest_station_id="09016300011604121254046315H",
        reason=(
            "All 14 facing cached stations inspected: every crop shows old grey-brick houses with "
            "white/striped market-tarp roofs covering the lower ~45% (current 54046315H; 54013295H, "
            "54092525H, 54133675H pass numeric gates only because the tarp detector misses them; "
            "remaining stations are oblique/blurred). No storefront exists — DENYLIST (QA-8 tile 149)."
        ),
    ),
    "bld_01585:0": dict(
        verdict="DENYLIST",
        stationId=None,
        current_manifest_station_id=None,
        reason=(
            "Wall faces away from 鱼新一路 (normal points north-west); 0 facing cached stations "
            "within 65 m exist. No usable road-facing panorama — keep procedural."
        ),
    ),
    "bld_01585:1": dict(
        verdict="DENYLIST",
        stationId=None,
        current_manifest_station_id=None,
        reason=(
            "All 3 facing cached stations inspected: 21094635H = orange sign + black car blocking "
            "lower half; 21108555H = clutter shop interior with tanks/crates, soft; 21122275H = "
            "blue truck filling the frame. All fail post gates — no clean storefront, keep procedural."
        ),
    ),
    "bld_01585:2": dict(
        verdict="PIN_STATION",
        stationId="09016300011604121221082125H",
        current_manifest_station_id="09016300011604121221082125H",
        reason=(
            "CLEAN: station 09016300011604121221082125H shows the full 鸿丰羊汤馆 / 老北京炸酱面 "
            "storefront with crisp legible signage, no tarp/tree/truck occlusion (only minor red "
            "vehicle roof at bottom edge); score 0.957, raw sharp 87.5 @22px/m, post nsharp 140.7, "
            "post_dark 0.23, passes all gates. 21068965H/21094635H show the same shops but with a "
            "passing white car across the bottom; keep 21082125H. Note manifest currently bakes e2 "
            "at default 22 px/m because is_street_front=false — promote to eye-level 40 px/m (or "
            "hero 44) if this wall is ever shown at eye level."
        ),
    ),
    "bld_01585:3": dict(
        verdict="DENYLIST",
        stationId=None,
        current_manifest_station_id=None,
        reason=(
            "All 4 facing cached stations inspected: 21026315H = yellow shop sign + two beige market "
            "tents (post nsharp 13.7 fail); 21068965H = blurry blue/yellow sign; 21040245H = dark "
            "shutter/occluded; 21053755H = blue tarp/tree trunk/dark interior. No clean storefront "
            "— keep procedural."
        ),
    ),
}

VISUAL_NOTES: dict[tuple[str, int], dict[str, str]] = {
    ("bld_01616", 3): {
        "09016300011604121220240035H": "Current manifest. Sharp storefront (过桥米线/炸鸡王) but baked spring tree: pale trunk crosses yellow 过桥米线 sign left-centre, branches/leaves shroud upper floors; base bikes/pink figure clutter.",
        "09016300011604121220257355H": "Sharp, heavy foliage (0.251) across upper wall; tree trunk at left edge crosses yellow sign; red 炸鸡王 readable; base clutter.",
        "09016300011604121220271765H": "Heavy tree canopy (foliage 0.313) over wall, branches cross signs; post score fail (0.644).",
        "09016300011604121220224925H": "Tree branches/leaves over facade, trunk/base clutter; post score fail (0.612).",
        "09016300011604121220210605H": "Sparse thin tree but blurred/occluded; raw gate fail.",
        "09016300011604121220285695H": "Tree/leaves covering upper wall; raw gate fail.",
        "09016300011604121220192185H": "Red sign close-up, motion blur; raw gate fail.",
        "09016300011604121220178475H": "Heavy horizontal motion blur; raw gate fail.",
        "09016300011604121220300205H": "Distant oblique view with tree; blurry; raw gate fail.",
        "09016300011604121220315145H": "Distant oblique view with trees; blurry; raw gate fail.",
        "09016300011604121220164735H": "Foreground occlusion/streaked blur; raw gate fail.",
    },
    ("bld_01587", 0): {
        "09016300011604121221040245H": "Current manifest. ~55% striped market tarp + grey market umbrella fills right/lower crop; shop signs only upper-left.",
        "09016300011604121221053755H": "Huge striped tarp + beige tent/white tarps; blue sign sliver only.",
        "09016300011604121221026315H": "Closest non-tarp crop: tree trunk fills left third, only wooden board close-up; post score fail; no storefront.",
        "09016300011604121221068965H": "Shutter/door + person, no storefront; raw gate fail.",
        "09016300011604121221082125H": "Dark doorway/shutter; raw gate fail.",
        "09016300011604121221094635H": "Blurred blue/silver sign; raw gate fail.",
        "09016300011604121221013105H": "Blurred blue signboards; raw gate fail.",
        "09016300011604121220597385H": "Heavy motion blur; raw gate fail.",
    },
    ("bld_01587", 1): {
        "09016300011604121221026315H": "Current manifest / recommended PIN. Crisp 洛阳轴承 + 6212733 blue sign wall; baked brown utility pole splits blue phone sign, black interior band at left edge (QA P2-h); only candidate passing post-harmony gates.",
        "09016300011604121221013105H": "Cleaner storefront composition (red/blue signs + lanterns, no large pole across sign) but soft at 40.6 m: post nsharp 16.5 <18.5 fail.",
        "09016300011604121220597385H": "Oblique blurred/dark; post nsharp 8.9 fail.",
        "09016300011604121221040245H": "Very dark (raw dark 0.78), tarp flag, cos 0.27; raw gate fail.",
    },
    ("bld_01591", 2): {
        "09016300011604121221053755H": "Current manifest. ~90% beige market-tent pyramid + red/white/blue striped tarp; no storefront.",
        "09016300011604121221040245H": "Dark red tricycle/vehicle filling crop; raw gate fail.",
        "09016300011604121221068965H": "Dark obstructed pedestrians/street; raw gate fail.",
        "09016300011604121221082125H": "Dark obstructed storefront/person; raw gate fail.",
    },
    ("bld_01617", 5): {
        "09016300011604121254046315H": "Current manifest. Striped tarp + white tarp roof cover lower half; upper half old grey-brick houses, no storefront (numeric gates pass, tarp detector misses).",
        "09016300011604121254013295H": "Old grey-brick houses with white tarp canopy; numeric pass but no storefront.",
        "09016300011604121254092525H": "Old grey-brick houses with white tarp roof; numeric pass but no storefront.",
        "09016300011604121254133675H": "Old houses + white tarp roof/truck; numeric pass but no storefront.",
        "09016300011604121221350835H": "Close-up utility pole/AC + old house; raw gate fail.",
        "09016300011604121221336695H": "Old grey-brick houses + passing white van; raw gate fail.",
        "09016300011604121253592675H": "Old houses + blue tarp lower; post score fail.",
        "09016300011604121221364765H": "Utility pole + old houses; post score fail.",
    },
    ("bld_01585", 1): {
        "09016300011604121221094635H": "Orange sign 汤 + black car blocking bottom; raw gate fail.",
        "09016300011604121221108555H": "Cluttered shop interior with orange tank/blue crates; soft; post nsharp 49.6 but non-streetfront ns_score fail.",
        "09016300011604121221122275H": "Blue truck filling frame; post ns_score fail.",
    },
    ("bld_01585", 2): {
        "09016300011604121221082125H": "Current manifest / recommended PIN. Clean 鸿丰羊汤馆 + 老北京炸酱面 storefront, crisp signage, no tarp/tree/truck; minor red vehicle roof bottom edge; post nsharp 140.7, score 0.957.",
        "09016300011604121221068965H": "Same clean storefront but white SUV crosses lower crop; post nsharp 123.8, score 0.823.",
        "09016300011604121221094635H": "Same storefront with passing white car across bottom; post nsharp 98.1, score 0.826.",
        "09016300011604121221108555H": "Same storefront, oblique; post ns_score fail.",
        "09016300011604121221122275H": "Blurry blue truck/view; post score fail.",
        "09016300011604121221053755H": "Diagonal vehicle/occluder; raw gate fail.",
        "09016300011604121221040245H": "Streaked foreground blur; raw gate fail.",
    },
    ("bld_01585", 3): {
        "09016300011604121221026315H": "Yellow shop sign + two beige market tents; post nsharp 13.7 fail.",
        "09016300011604121221068965H": "Blurry blue/yellow shop sign close-up; raw gate fail.",
        "09016300011604121221040245H": "Dark shutter/occluded entrance; raw gate fail.",
        "09016300011604121221053755H": "Blue tarp/dark interior + tree trunk; raw gate fail.",
    },
}


# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def camera_pose(shot: dict[str, Any]) -> dict[str, Any]:
    if shot["kind"] == "ride":
        yaw = float(shot["yaw"])
        pos = (float(shot["x"]), EYE_HEIGHT, float(shot["z"]))
        fwd = (-math.sin(yaw), 0.0, -math.cos(yaw))
        right = (math.cos(yaw), 0.0, -math.sin(yaw))
        up = (0.0, 1.0, 0.0)
        look_at = None
    else:
        pos = tuple(float(v) for v in shot["pos"])
        look_at = tuple(float(v) for v in shot["lookAt"])
        fx, fy, fz = (look_at[0] - pos[0], look_at[1] - pos[1], look_at[2] - pos[2])
        L = math.sqrt(fx * fx + fy * fy + fz * fz)
        fwd = (fx / L, fy / L, fz / L)
        rx, ry, rz = -fz, 0.0, fx
        RL = math.hypot(rx, rz)
        right = (rx / RL, ry / RL, rz / RL)
        up = (
            right[1] * fwd[2] - right[2] * fwd[1],
            right[2] * fwd[0] - right[0] * fwd[2],
            right[0] * fwd[1] - right[1] * fwd[0],
        )
    return dict(
        kind=shot["kind"],
        pos=[round(v, 3) for v in pos],
        lookAt=list(look_at) if look_at else None,
        yaw=round(float(shot.get("yaw", 0.0)), 4),
        forward=[round(v, 6) for v in fwd],
        right=[round(v, 6) for v in right],
        up=[round(v, 6) for v in up],
        fov_v_deg=VFOV_DEG,
        fov_h_deg=round(HFOV_DEG, 2),
        aspect=ASPECT,
    )


def validate_pano_file(path: Path) -> bool:
    if not path.exists() or path.stat().st_size < 100_000:
        return False
    try:
        with Image.open(path) as im:
            if im.format != "JPEG" or im.size != (B.PANO_W, B.PANO_H):
                return False
        return True
    except Exception:
        return False


def load_cache_sdata(sid: str) -> dict[str, Any] | None:
    for base in (FRESH_SDATA_DIR, CACHE_SDATA_DIR):
        p = base / f"{sid}.json"
        if not p.exists():
            continue
        try:
            j = _read_json(p)
            c = j.get("content")
            if isinstance(c, list) and c and isinstance(c[0], dict):
                return c[0]
            if isinstance(c, dict):
                return c
        except Exception:
            pass
    return None


def load_station_pool(ir: dict[str, Any]) -> list[B.Station]:
    """All cached cached stations (latest spots + extra 2021 sdata + cached extras)."""
    cached = {p.stem for p in PANOS_DIR.glob("*.jpg") if validate_pano_file(p)}
    latest = B.load_fresh_stations() or []
    latest_sids = {s.sid for s in latest}
    extra = B.load_extra_fresh_stations(ir, latest_sids)
    pool: dict[str, B.Station] = {}
    for st in latest + extra:
        if st.sid in cached and st.sid not in pool:
            B.enrich_station_from_sdata(st)
            if st.timeline_ok:
                pool[st.sid] = st
    for sid in sorted(cached - set(pool)):
        raw = load_cache_sdata(sid)
        if raw is None:
            continue
        try:
            st = B.make_station(sid, raw, "cached_extra")
            B.enrich_station_from_sdata(st)
            if st.timeline_ok:
                pool[sid] = st
        except Exception:
            pass
    return list(pool.values())


def build_all_walls(ir: dict[str, Any]) -> dict[tuple[str, int], B.Wall]:
    walls: dict[tuple[str, int], B.Wall] = {}
    for b in ir["buildings"]:
        if b.get("landmark_override_id"):
            continue
        fp = b.get("footprint") or []
        n = len(fp)
        if n < 3:
            continue
        area2 = 0.5 * sum(
            fp[i][0] * fp[(i + 1) % n][1] - fp[(i + 1) % n][0] * fp[i][1] for i in range(n)
        )
        sfe_by_idx = {int(e["edge_index"]): e for e in (b.get("street_front_edges") or [])}
        for i in range(n):
            ax, az = fp[i]
            bx, bz = fp[(i + 1) % n]
            L = math.hypot(bx - ax, bz - az)
            if L < B.MIN_WALL_LEN or L > B.MAX_WALL_LEN:
                continue
            tx, tz = (bx - ax) / L, (bz - az) / L
            nx, nz = (tz, -tx) if area2 > 0 else (-tz, tx)
            sfe = sfe_by_idx.get(i)
            walls[(b["fid"], i)] = B.Wall(
                fid=b["fid"],
                edge_index=i,
                ax=float(ax),
                az=float(az),
                bx=float(bx),
                bz=float(bz),
                length=float(L),
                tx=float(tx),
                tz=float(tz),
                nx=float(nx),
                nz=float(nz),
                facing_deg=math.degrees(math.atan2(nx, -nz)) % 360.0,
                height_m=float(b.get("height_m") or 3.0),
                archetype=str(b.get("archetype") or ""),
                road_name=str(sfe.get("road_name") or "") if sfe else "",
                is_street_front=sfe is not None,
            )
    return walls


def wall_visible_in_shot(
    wall: B.Wall,
    pose: dict[str, Any],
    polys: list[Any],
    fids: list[str],
    tree: Any,
    max_dist: float = 120.0,
) -> dict[str, Any] | None:
    pos = pose["pos"]
    fwd = pose["forward"]
    right = pose["right"]
    up = pose["up"]
    tanh = math.tan(math.radians(HFOV_DEG / 2.0))
    tanv = math.tan(math.radians(VFOV_DEG / 2.0))
    mx, mz = (wall.ax + wall.bx) * 0.5, (wall.az + wall.bz) * 0.5
    if (pos[0] - mx) * wall.nx + (pos[2] - mz) * wall.nz <= 0.05:
        return None
    n_vis = 0
    xs: list[float] = []
    ys: list[float] = []
    d_min = 1e9
    for sf in (0.08, 0.25, 0.42, 0.58, 0.75, 0.92):
        for hf in (0.1, 0.28, 0.5, 0.72, 0.9):
            y = wall.height_m * hf
            wx = wall.ax + wall.tx * wall.length * sf
            wz = wall.az + wall.tz * wall.length * sf
            rx, ry, rz = wx - pos[0], y - pos[1], wz - pos[2]
            d = math.hypot(rx, rz)
            if d > max_dist:
                continue
            cz = rx * fwd[0] + ry * fwd[1] + rz * fwd[2]
            if cz <= 0.5:
                continue
            cx = rx * right[0] + ry * right[1] + rz * right[2]
            cy = rx * up[0] + ry * up[1] + rz * up[2]
            ndcx = cx / (cz * tanh)
            ndcy = cy / (cz * tanv)
            if abs(ndcx) > 1.04 or abs(ndcy) > 1.04:
                continue
            if B.line_blocked(pos[0], pos[2], wx, wz, wall.fid, polys, fids, tree):
                continue
            n_vis += 1
            d_min = min(d_min, d)
            xs.append((ndcx + 1.0) * 640.0)
            ys.append((1.0 - ndcy) * 360.0)
    if n_vis < 1:
        return None
    x0, x1 = max(0.0, min(xs)), min(1280.0, max(xs))
    y0, y1 = max(0.0, min(ys)), min(720.0, max(ys))
    return dict(
        visible_samples=n_vis,
        min_dist_m=round(d_min, 2),
        bbox_px=[round(x0, 1), round(y0, 1), round(x1, 1), round(y1, 1)],
        bbox_area_px2=round(max(0.0, x1 - x0) * max(0.0, y1 - y0), 1),
    )


def extract_manifest_crop(entry: dict[str, Any], atlas_cache: dict[int, Image.Image]) -> Image.Image:
    ai = int(entry["atlasIndex"])
    if ai not in atlas_cache:
        atlas_cache[ai] = Image.open(ATLAS_DIR / f"facade-atlas-{ai}.webp").convert("RGB")
    x0, y0, x1, y1 = entry["pixels"]
    im = atlas_cache[ai].crop((int(x0), int(y0), int(x1), int(y1)))
    # Atlas storage is viewer-mirrored; flip horizontally so human inspection reads normally.
    return im.transpose(Image.FLIP_LEFT_RIGHT)


def _font(size: int = 13):
    try:
        return ImageFont.load_default(size=size)
    except Exception:
        return ImageFont.load_default()


def make_contact_sheet(
    rows: list[tuple[str, Image.Image]], path: Path, cols: int = 3, cell_w: int = 420, cell_h: int = 320
) -> None:
    if not rows:
        return
    n = len(rows)
    rr = (n + cols - 1) // cols
    W = cols * cell_w
    H = rr * (cell_h + 26) + 6
    sheet = Image.new("RGB", (W, H), (28, 30, 34))
    draw = ImageDraw.Draw(sheet)
    font = _font(13)
    for i, (label, im) in enumerate(rows):
        im2 = im.copy()
        im2.thumbnail((cell_w - 8, cell_h - 8), Image.LANCZOS)
        cx = (i % cols) * cell_w
        cy = (i // cols) * (cell_h + 26) + 20
        sheet.paste(im2, (cx + (cell_w - im2.width) // 2, cy + (cell_h - im2.height) // 2))
        draw.text((cx + 3, cy - 18), label[:72], fill=(238, 240, 244), font=font)
    path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(path, "JPEG", quality=86)


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #


def main() -> int:
    t_start = datetime.now(timezone.utc)
    CROPS_DIR.mkdir(parents=True, exist_ok=True)
    (CROPS_DIR / "manifest").mkdir(parents=True, exist_ok=True)
    (CROPS_DIR / "deep").mkdir(parents=True, exist_ok=True)

    print("[wave4] loading IR, stations, manifest, shots", flush=True)
    ir = B.load_ir()
    manifest = _read_json(MANIFEST_PATH)
    entries = manifest.get("entries", [])
    mby: dict[tuple[str, int], dict[str, Any]] = {
        (str(e["fid"]), int(e["edgeIndex"])): e for e in entries
    }
    wall_by = build_all_walls(ir)
    polys, fids, tree = B.build_building_index(ir)
    poses = {k: camera_pose(v) for k, v in SHOTS.items()}

    # Validate cached panos + build full station pool.
    pano_paths = sorted(PANOS_DIR.glob("*.jpg")) if PANOS_DIR.exists() else []
    with ThreadPoolExecutor(max_workers=16) as ex:
        ok_flags = list(ex.map(validate_pano_file, pano_paths))
    valid_pano_sids = {p.stem for p, ok in zip(pano_paths, ok_flags) if ok}
    print(
        f"[cache] panos dir={len(pano_paths)} valid_4096x2048={len(valid_pano_sids)}",
        flush=True,
    )
    pool = load_station_pool(ir)
    print(
        f"[stations] station pool={len(pool)} cached stations "
        f"(latest={sum(1 for s in pool if s.source == 'freshness_latest')}, "
        f"extra_2021={sum(1 for s in pool if s.source == 'freshness_sdata')}, "
        f"other={sum(1 for s in pool if s.source not in ('freshness_latest', 'freshness_sdata'))})",
        flush=True,
    )

    # ------------------------------------------------------------------ #
    # 1. Shot visibility mapping for all shots (current poses)
    # ------------------------------------------------------------------ #
    shot_reports: dict[str, Any] = {}
    visible_key_to_shots: dict[tuple[str, int], dict[str, Any]] = {}
    for shot_key in SHOT_ORDER:
        pose = poses[shot_key]
        vis_rows: list[dict[str, Any]] = []
        for key, w in wall_by.items():
            v = wall_visible_in_shot(w, pose, polys, fids, tree)
            if v is None:
                continue
            me = mby.get(key)
            vis_rows.append(
                dict(
                    fid=key[0],
                    edgeIndex=key[1],
                    length_m=round(w.length, 2),
                    height_m=round(w.height_m, 2),
                    facing_deg=round(w.facing_deg, 1),
                    road=w.road_name or None,
                    isStreetFront=w.is_street_front,
                    in_manifest=me is not None,
                    manifest_station_id=me.get("stationId") if me else None,
                    manifest_score=me.get("score") if me else None,
                    manifest_px_per_m=me.get("pxPerM") if me else None,
                    **v,
                )
            )
            visible_key_to_shots.setdefault(key, {})[shot_key] = v
        vis_rows.sort(key=lambda r: (not r["in_manifest"], r["min_dist_m"], -r["bbox_area_px2"]))
        shot_reports[shot_key] = dict(
            file=SHOTS[shot_key]["file"],
            title=SHOTS[shot_key]["title"],
            kind=SHOTS[shot_key]["kind"],
            camera=pose,
            visible_wall_count=len(vis_rows),
            visible_manifest_count=sum(1 for r in vis_rows if r["in_manifest"]),
            visible_walls=vis_rows,
        )
        print(
            f"[shots] Shot {shot_key}: visible walls={len(vis_rows)} "
            f"(manifest={shot_reports[shot_key]['visible_manifest_count']})",
            flush=True,
        )

    # ------------------------------------------------------------------ #
    # 2. Protected crisp walls + manifest crop extraction
    # ------------------------------------------------------------------ #
    atlas_cache: dict[int, Image.Image] = {}
    protected: list[dict[str, Any]] = []
    manifest_crop_paths: dict[str, str] = {}
    for key, meta in PROTECTED_META.items():
        me = mby.get(key)
        if me is None:
            print(f"[warn] protected wall {key} missing from manifest", flush=True)
            continue
        im = extract_manifest_crop(me, atlas_cache)
        crop_rel = f"manifest/{key[0]}_e{key[1]}_a{me.get('atlasIndex')}.png"
        crop_path = CROPS_DIR / crop_rel
        im.save(crop_path, "PNG")
        manifest_crop_paths[f"{key[0]}:{key[1]}"] = str(crop_path)
        shots_info = visible_key_to_shots.get(key, {})
        protected.append(
            dict(
                key=f"{key[0]}:{key[1]}",
                fid=key[0],
                edgeIndex=key[1],
                label=meta["label"],
                priority=meta["priority"],
                note=meta.get("note"),
                stationId=me.get("stationId"),
                captureDate=me.get("captureDate"),
                atlasIndex=me.get("atlasIndex"),
                pixels=me.get("pixels"),
                widthM=me.get("widthM"),
                heightM=me.get("heightM"),
                pxPerM=me.get("pxPerM"),
                score=me.get("score"),
                qaStats=me.get("qaStats"),
                road=me.get("road"),
                corridor=me.get("corridor"),
                isStreetFront=me.get("isStreetFront"),
                freshnessZone=me.get("freshnessZone"),
                shots_visible=sorted(shots_info.keys()),
                in_current_shot_frustum=bool(shots_info),
                per_shot_bbox_px={
                    sk: dict(min_dist_m=v["min_dist_m"], bbox_px=v["bbox_px"], bbox_area_px2=v["bbox_area_px2"])
                    for sk, v in sorted(shots_info.items())
                },
                crop_png=str(crop_path),
                manifest_station_id=me.get("stationId"),
                protection_reason=(
                    "Currently visible crisp & un-mirrored hero real facade (extract crop + QA-8/QA-5 verified)."
                    if shots_info
                    else "QA-praised crisp manifest tile / explicitly named architecture wall; protect independently of current shot frustum."
                ),
            )
        )
    print(f"[protected] {len(protected)} protected crisp walls", flush=True)

    # Manifest crops for every visible manifest wall (so non-protected defects are inspectable too).
    non_protected_visible: list[dict[str, Any]] = []
    seen_visible_manifest: set[tuple[str, int]] = set()
    for shot_key in SHOT_ORDER:
        for row in shot_reports[shot_key]["visible_walls"]:
            if not row["in_manifest"]:
                continue
            key = (row["fid"], row["edgeIndex"])
            if key in seen_visible_manifest:
                continue
            seen_visible_manifest.add(key)
            if key in PROTECTED_META:
                continue
            me = mby[key]
            im = extract_manifest_crop(me, atlas_cache)
            crop_path = CROPS_DIR / "manifest" / f"{key[0]}_e{key[1]}_a{me.get('atlasIndex')}.png"
            im.save(crop_path, "PNG")
            manifest_crop_paths[f"{key[0]}:{key[1]}"] = str(crop_path)
            non_protected_visible.append(
                dict(
                    key=f"{key[0]}:{key[1]}",
                    fid=key[0],
                    edgeIndex=key[1],
                    stationId=me.get("stationId"),
                    captureDate=me.get("captureDate"),
                    score=me.get("score"),
                    pxPerM=me.get("pxPerM"),
                    pixels=me.get("pixels"),
                    widthM=me.get("widthM"),
                    heightM=me.get("heightM"),
                    qaStats=me.get("qaStats"),
                    shots_visible=sorted(visible_key_to_shots.get(key, {}).keys()),
                    crop_png=str(crop_path),
                    reason=NON_PROTECTED_VISIBLE_NOTES.get(key, "Not protected (weak / defect / backdrop wall)."),
                )
            )
    # Include defect walls that are in manifest but outside current shot frustum / still important.
    for key in [("bld_01587", 0), ("bld_01587", 1), ("bld_01616", 3), ("bld_01591", 2), ("bld_01617", 5), ("bld_01585", 2), ("bld_01625", 1)]:
        if key not in mby or key in PROTECTED_META:
            continue
        if any(r["fid"] == key[0] and r["edgeIndex"] == key[1] for r in non_protected_visible):
            continue
        me = mby[key]
        im = extract_manifest_crop(me, atlas_cache)
        crop_path = CROPS_DIR / "manifest" / f"{key[0]}_e{key[1]}_a{me.get('atlasIndex')}.png"
        im.save(crop_path, "PNG")
        manifest_crop_paths[f"{key[0]}:{key[1]}"] = str(crop_path)
        non_protected_visible.append(
            dict(
                key=f"{key[0]}:{key[1]}",
                fid=key[0],
                edgeIndex=key[1],
                stationId=me.get("stationId"),
                captureDate=me.get("captureDate"),
                score=me.get("score"),
                pxPerM=me.get("pxPerM"),
                pixels=me.get("pixels"),
                widthM=me.get("widthM"),
                heightM=me.get("heightM"),
                qaStats=me.get("qaStats"),
                shots_visible=sorted(visible_key_to_shots.get(key, {}).keys()),
                crop_png=str(crop_path),
                reason=NON_PROTECTED_VISIBLE_NOTES.get(key, "Not protected (defect / occluder)."),
            )
        )

    # ------------------------------------------------------------------ #
    # 3. Nearby sdata freshness audit for bld_01616 e3
    # ------------------------------------------------------------------ #
    w1616 = wall_by[("bld_01616", 3)]
    mx16, mz16 = (w1616.ax + w1616.bx) * 0.5, (w1616.az + w1616.bz) * 0.5
    nearby_sdata_rows: list[dict[str, Any]] = []
    for p in sorted(FRESH_SDATA_DIR.glob("*.json")):
        sid = p.stem
        c = load_cache_sdata(sid)
        if c is None:
            continue
        try:
            X, Y = c.get("X"), c.get("Y")
            x, z = B.SC.bd09mc_to_local(float(X) / 100.0, float(Y) / 100.0)
        except Exception:
            continue
        d = math.hypot(x - mx16, z - mz16)
        if d > 65.0:
            continue
        time_ym = str(c.get("Time") or str(c.get("Date") or "")[:6])
        date = str(c.get("Date") or "")
        tl = [str(t.get("TimeLine")) for t in (c.get("TimeLine") or []) if isinstance(t, dict) and t.get("TimeLine")]
        tl_max = max([time_ym] + tl)
        newest_tl = max(
            (t for t in (c.get("TimeLine") or []) if isinstance(t, dict) and str(t.get("TimeLine")) == tl_max),
            key=lambda t: str(t.get("ID") or ""),
            default=None,
        )
        nearby_sdata_rows.append(
            dict(
                sid=sid,
                date=date,
                time_ym=time_ym,
                timeline_max_ym=tl_max,
                newest_timeline_id=(newest_tl or {}).get("ID"),
                timeline_ok=tl_max <= time_ym,
                road=str(c.get("Rname") or ""),
                x=round(x, 2),
                z=round(z, 2),
                dist_to_wall_mid_m=round(d, 2),
                pano_cached=sid in valid_pano_sids,
                pano_path=str(PANOS_DIR / f"{sid}.jpg") if sid in valid_pano_sids else None,
            )
        )
    missing_nearby = [r for r in nearby_sdata_rows if not r["pano_cached"]]
    stale_nearby = [r for r in nearby_sdata_rows if not r["timeline_ok"]]
    bld1616_sdata_audit = dict(
        wall="bld_01616:3",
        wall_midpoint=[round(mx16, 2), round(mz16, 2)],
        radius_m=65.0,
        sdata_records_within_65m=len(nearby_sdata_rows),
        cached_panos_within_65m=sum(1 for r in nearby_sdata_rows if r["pano_cached"]),
        missing_panos=list(r["sid"] for r in missing_nearby),
        prefetch_needed=len(missing_nearby),
        prefetch_executed=False,
        prefetch_note=(
            "All nearby sdata records are already cached at 4096x2048 z=4; 0 downloads required. "
            "AGENTS.md §2 max-TimeLine verified on every record."
            if not missing_nearby
            else "Missing nearby panos detected — run Wave-3 corridor prefetch before re-audit."
        ),
        timeline_violations=[r["sid"] for r in stale_nearby],
        timeline_upgrade_needed_count=len(stale_nearby),
        stations=nearby_sdata_rows,
    )
    print(
        f"[sdata] bld_01616 e3 nearby records={len(nearby_sdata_rows)} "
        f"cached={sum(1 for r in nearby_sdata_rows if r['pano_cached'])} "
        f"timeline_violations={len(stale_nearby)}",
        flush=True,
    )

    # ------------------------------------------------------------------ #
    # 4. Deep station-by-station + rectified crop audit
    # ------------------------------------------------------------------ #
    deep_audits: dict[str, Any] = {}
    deep_verdicts_out: dict[str, Any] = {}
    t_deep = datetime.now(timezone.utc)
    for fid, ei in DEEP_WALLS:
        key = f"{fid}:{ei}"
        w = wall_by[(fid, ei)]
        tier = B.wall_tier(w)
        pw, ph, ppm, aspect = B.facade_dims(w.length, w.height_m, tier)
        # Visual crops are rendered at hero 44 px/m (capped 864x720) for legible inspection.
        vw, vh, vppm, _vaspect = B.facade_dims(w.length, w.height_m, "hero")
        mx, mz = (w.ax + w.bx) * 0.5, (w.az + w.bz) * 0.5
        wdir = CROPS_DIR / "deep" / f"{fid}_e{ei}"
        wdir.mkdir(parents=True, exist_ok=True)
        candidates: list[dict[str, Any]] = []
        sheet_rows: list[tuple[str, Image.Image]] = []
        for st in pool:
            d = math.hypot(st.x - mx, st.z - mz)
            if d > 65.0:
                continue
            dot = ((st.x - mx) * w.nx + (st.z - mz) * w.nz) / d
            if dot <= 0.05:
                continue
            mid_clear = not B.line_blocked(st.x, st.z, mx, mz, w.fid, polys, fids, tree)
            vis = B.wall_vis_fraction(w, st, polys, fids, tree) if mid_clear else 0.0
            pano = np.asarray(Image.open(PANOS_DIR / f"{st.sid}.jpg").convert("RGB"), dtype=np.float32)
            # Pipeline-tier metrics (actual builder resolution/gates).
            rgb_p, _ = B.raycast_wall(pano, st, w, pw, ph)
            raw = B.analyze_facade(rgb_p)
            score = B.compute_facade_score(raw, dot, d)
            geom_ok = dot > B.DOT_MIN_LOS and mid_clear and vis >= 0.34
            passes_raw = bool(geom_ok and B.passes_quality(raw, dot, score, ppm))
            img_p = B.harmonize_facade(rgb_p)
            post = B.post_pixel_metrics(img_p)
            if passes_raw:
                passes_post, post_reason = B.passes_post_quality(post, score, w, pw, ph, aspect)
            else:
                passes_post, post_reason = False, "raw_gate_or_geometry"
            # Visual inspection crop at hero 44 px/m (un-mirrored for reading).
            rgb_v, _ = B.raycast_wall(pano, st, w, vw, vh)
            raw_v = B.analyze_facade(rgb_v)
            img_v = B.harmonize_facade(rgb_v)
            post_v = B.post_pixel_metrics(img_v)
            im = Image.fromarray(np.clip(rgb_v, 0, 255).astype(np.uint8)).transpose(Image.FLIP_LEFT_RIGHT)
            crop_path = wdir / f"{st.sid}.png"
            im.save(crop_path, "PNG")
            label = (
                f"{st.sid} d={d:.1f} cos={dot:.2f} vis={vis:.2f} "
                f"raw={'Y' if passes_raw else 'N'} post={'Y' if passes_post else 'N'} "
                f"sh={raw['sharp']:.1f} fol={raw['foliage']:.2f} dark={raw['dark']:.2f}"
            )
            sheet_rows.append((label, im))
            note = VISUAL_NOTES.get((fid, ei), {}).get(
                st.sid,
                "Blurred/oblique/occluded — fails raw gate or geometry." if not passes_raw else "",
            )
            candidates.append(
                dict(
                    stationId=st.sid,
                    captureDate=st.date,
                    road=st.road,
                    station_x=round(st.x, 2),
                    station_z=round(st.z, 2),
                    distance_m=round(d, 2),
                    cos_incidence=round(dot, 4),
                    view_angle_deg=round(math.degrees(math.acos(max(-1.0, min(1.0, dot)))), 1),
                    mid_clear=mid_clear,
                    vis_fraction=round(vis, 3),
                    is_pipeline_candidate=geom_ok,
                    pipeline_tier=tier,
                    pipeline_dims=[pw, ph],
                    pipeline_px_per_m=round(ppm, 2),
                    pipeline_aspect_error=round(aspect, 4),
                    raw_stats={
                        k: round(float(v), 4)
                        for k, v in raw.items()
                    },
                    score=round(score, 3),
                    passes_raw_gate=passes_raw,
                    post_stats={k: (bool(v) if isinstance(v, bool) else round(float(v), 4) if isinstance(v, (int, float)) else v) for k, v in post.items()},
                    passes_post_gate=bool(passes_post),
                    post_gate_reason=str(post_reason),
                    hero_visual_dims=[vw, vh],
                    hero_visual_px_per_m=round(vppm, 2),
                    hero_visual_raw_sharp=round(raw_v["sharp"], 2),
                    hero_visual_foliage=round(raw_v["foliage"], 4),
                    hero_visual_post_nsharp=round(post_v["nsharp"], 2),
                    hero_visual_post_dark=round(post_v["dark"], 4),
                    hero_visual_tarp_flag=bool(post_v["tarp_canopy_flag"]),
                    crop_png=str(crop_path),
                    visual_note=note,
                )
            )
        candidates.sort(key=lambda r: (r["distance_m"], -r["cos_incidence"]))
        sheet_path = CROPS_DIR / "deep" / f"sheet_{fid}_e{ei}.jpg"
        make_contact_sheet(
            sheet_rows,
            sheet_path,
            cols=3 if len(sheet_rows) > 6 else 2,
            cell_w=420,
            cell_h=520 if (fid == "bld_01616" and ei == 3) else 320,
        )
        verdict = DEEP_VERDICTS[key]
        me = mby.get((fid, ei))
        deep_audits[key] = dict(
            fid=fid,
            edgeIndex=ei,
            length_m=round(w.length, 2),
            height_m=round(w.height_m, 2),
            facing_deg=round(w.facing_deg, 1),
            road=w.road_name or None,
            archetype=w.archetype,
            isStreetFront=w.is_street_front,
            midpoint=[round(mx, 2), round(mz, 2)],
            normal=[round(w.nx, 4), round(w.nz, 4)],
            pipeline_tier=tier,
            pipeline_dims=[pw, ph],
            pipeline_px_per_m=round(ppm, 2),
            hero_visual_dims=[vw, vh],
            current_manifest_entry=(
                dict(
                    stationId=me.get("stationId"),
                    captureDate=me.get("captureDate"),
                    atlasIndex=me.get("atlasIndex"),
                    pixels=me.get("pixels"),
                    widthM=me.get("widthM"),
                    heightM=me.get("heightM"),
                    pxPerM=me.get("pxPerM"),
                    score=me.get("score"),
                    qaStats=me.get("qaStats"),
                )
                if me
                else None
            ),
            candidate_count=len(candidates),
            pipeline_candidate_count=sum(1 for c in candidates if c["is_pipeline_candidate"]),
            passes_raw_count=sum(1 for c in candidates if c["passes_raw_gate"]),
            passes_post_count=sum(1 for c in candidates if c["passes_post_gate"]),
            candidates=candidates,
            contact_sheet=str(sheet_path),
            crops_dir=str(wdir),
            visual_inspection_summary=verdict["reason"],
            verified_visually=True,
        )
        # Verdict summary with exact stationId & proof crops.
        proof_crops = [str(CROPS_DIR / "deep" / f"{fid}_e{ei}" / f"{c['stationId']}.png") for c in candidates[:6]]
        if verdict.get("stationId"):
            proof_crops = sorted(
                proof_crops,
                key=lambda p: 0 if verdict["stationId"] in p else 1,
            )
        deep_verdicts_out[key] = dict(
            fid=fid,
            edgeIndex=ei,
            verdict=verdict["verdict"],
            stationId=verdict.get("stationId"),
            current_manifest_station_id=verdict.get("current_manifest_station_id"),
            reason=verdict["reason"],
            candidate_count=len(candidates),
            pipeline_candidate_count=sum(1 for c in candidates if c["is_pipeline_candidate"]),
            passes_post_count=sum(1 for c in candidates if c["passes_post_gate"]),
            proof_crops=proof_crops,
            contact_sheet=str(sheet_path),
            verified_visually=True,
        )
        print(
            f"[deep] {key}: verdict={verdict['verdict']} station={verdict.get('stationId')} "
            f"cands={len(candidates)} (raw_pass={deep_audits[key]['passes_raw_count']}, "
            f"post_pass={deep_audits[key]['passes_post_count']})",
            flush=True,
        )

    # Explicit recommendation object requested for bld_01616 e3.
    bld1616_rec = dict(
        wall="bld_01616:3",
        recommendation="DENYLIST",
        stationId=None,
        current_manifest_station_id=mby.get(("bld_01616", 3), {}).get("stationId"),
        reason=DEEP_VERDICTS["bld_01616:3"]["reason"],
        candidates_inspected=deep_audits["bld_01616:3"]["candidate_count"],
        date_distribution=dict(
            sorted(
                {
                    d: sum(1 for c in deep_audits["bld_01616:3"]["candidates"] if c["captureDate"] == d)
                    for d in sorted({c["captureDate"] for c in deep_audits["bld_01616:3"]["candidates"]})
                }.items()
            )
        ),
        clean_view_exists=False,
        crop_dir=deep_audits["bld_01616:3"]["crops_dir"],
        contact_sheet=deep_audits["bld_01616:3"]["contact_sheet"],
        proof_crops=deep_verdicts_out["bld_01616:3"]["proof_crops"],
        nearby_sdata_audit={
            "records_within_65m": bld1616_sdata_audit["sdata_records_within_65m"],
            "cached_panos": bld1616_sdata_audit["cached_panos_within_65m"],
            "prefetch_needed": bld1616_sdata_audit["prefetch_needed"],
            "timeline_upgrade_needed_count": bld1616_sdata_audit["timeline_upgrade_needed_count"],
        },
        rationale=(
            "Every cached 2016-04/2016-03 pano within 65 m (11/11) axes rectified at 44 px/m "
            "and visually inspected. All bake the sidewalk spring tree / branches across the wall "
            "or heavy foreground clutter; no clean tree-free view exists. Denylist so Wave-4 "
            "mullioned-glass procedural storefront + crisp procedural signage renders in Shot 09."
        ),
    )

    # ------------------------------------------------------------------ #
    # 5. Compose report
    # ------------------------------------------------------------------ #
    recommended_station_pins: dict[str, str] = {
        p["key"]: p["stationId"] for p in protected if p.get("stationId")
    }
    for key, d in deep_verdicts_out.items():
        if d["verdict"] == "PIN_STATION" and d.get("stationId"):
            recommended_station_pins.setdefault(key, d["stationId"])

    report = dict(
        generated_at=datetime.now(timezone.utc).isoformat(),
        worker="W1-Wave4-Batch1-HeroShots-Pixel-And-Station-Audit",
        repo_root=str(REPO_ROOT),
        inputs=dict(
            freshness_latest=str(FRESH_LATEST_PATH),
            freshness_sdata_dir=str(FRESH_SDATA_DIR),
            cache_sdata_dir=str(CACHE_SDATA_DIR),
            panos_dir=str(PANOS_DIR),
            manifest=str(MANIFEST_PATH),
            robot_cyclist_script=str(ROBOT_SCRIPT_PATH),
            qa_reports=["/tmp/qa-wave3-slot-5.md", "/tmp/qa-wave3-slot-8.md"],
            qa_crop_dirs=["/tmp/qa5w3/", "/tmp/qa8w3/"],
        ),
        audit_method=dict(
            shots="scripts/robot-cyclist.mjs current poses (Shot 17 re-camped to x=364.0,z=628.0,yaw=-1.05)",
            ride_camera="first-person eye height 1.52 m, pitch 0, vertical FOV 72 deg, aspect 1280x720 => horizontal FOV 104.4 deg",
            visible_wall_rule="camera on outward-normal side; >=1 unoccluded footprint sample in frustum within 120 m",
            deep_crop="raycast_wall exact (yaw contract untouched) at hero 44 px/m capped 864x720, harmonize_facade, horizontally flipped for human reading",
            deep_metrics="pipeline-tier facade_dims + analyze_facade + compute_facade_score + passes_quality(ppm) + harmonize + post_pixel_metrics + passes_post_quality",
            mirroring="atlas crops stored viewer-mirrored; buildingBuilder UV swap un-mirrors in 3D; extracted PNG crops flipped for inspection only",
        ),
        cache_state=dict(
            total_panos=len(pano_paths),
            valid_4096x2048=len(valid_pano_sids),
            station_pool_size=len(pool),
            prefetch_executed=False,
            prefetch_needed_for_bld1616_e3=len(missing_nearby),
        ),
        shots=shot_reports,
        protected_crisp_walls=protected,
        recommended_station_pins=recommended_station_pins,
        non_protected_visible_manifest_walls=non_protected_visible,
        bld_01616_e3_sdata_audit=bld1616_sdata_audit,
        bld_01616_e3_recommendation=bld1616_rec,
        deep_audits=deep_audits,
        deep_audit_verdicts=deep_verdicts_out,
        crops_dir=str(CROPS_DIR),
        manifest_crop_paths=manifest_crop_paths,
        summary=dict(
            protected_crisp_wall_count=len(protected),
            protected_hero_count=sum(1 for p in protected if p["priority"] == "hero"),
            visible_manifest_walls_by_shot={
                k: shot_reports[k]["visible_manifest_count"] for k in SHOT_ORDER
            },
            deep_audit_wall_count=len(deep_audits),
            deep_verdict_counts={
                "PIN_STATION": sum(1 for d in deep_verdicts_out.values() if d["verdict"] == "PIN_STATION"),
                "DENYLIST": sum(1 for d in deep_verdicts_out.values() if d["verdict"] == "DENYLIST"),
            },
            bld_01616_e3_recommendation="DENYLIST",
            bld_01616_e3_nearby_records=bld1616_sdata_audit["sdata_records_within_65m"],
            bld_01616_e3_prefetch_needed=bld1616_sdata_audit["prefetch_needed"],
            elapsed_s=round((datetime.now(timezone.utc) - t_start).total_seconds(), 1),
        ),
    )
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[done] report -> {REPORT_PATH} ({report['summary']['elapsed_s']}s)", flush=True)

    # Concise terminal summary.
    print("\n=== Wave 4 Batch 1 hero audit summary ===")
    print(
        f"protected crisp walls: {report['summary']['protected_crisp_wall_count']} "
        f"(hero={report['summary']['protected_hero_count']})"
    )
    for sk in SHOT_ORDER:
        print(
            f"  Shot {sk}: visible walls={shot_reports[sk]['visible_wall_count']} "
            f"manifest={shot_reports[sk]['visible_manifest_count']}"
        )
    print(
        f"bld_01616 e3: recommendation={bld1616_rec['recommendation']} "
        f"candidates={bld1616_rec['candidates_inspected']} "
        f"nearby_sdata={bld1616_rec['nearby_sdata_audit']['records_within_65m']} "
        f"cached={bld1616_rec['nearby_sdata_audit']['cached_panos']} "
        f"prefetch_needed={bld1616_rec['nearby_sdata_audit']['prefetch_needed']}"
    )
    for key, d in deep_verdicts_out.items():
        print(f"  {key}: {d['verdict']} station={d['stationId']} (cands={d['candidate_count']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
